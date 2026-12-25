/**
 * 云函数：feedback
 * 家庭相册「意见箱」：提交意见（分类 + 正文 + 最多3张截图）、获取家庭意见列表、删除意见（同步清理云存储截图）
 */
const cloud = require('wx-server-sdk');
const crypto = require('crypto');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const feedbacksCol = db.collection('feedbacks');
const membersCol = db.collection('members');

const VALID_CATEGORIES = ['功能建议', '发现问题', '界面体验', '其他'];

// 管理员 openid 列表：优先读取云函数环境变量 ADMIN_OPENIDS（逗号分隔），并默认包含维护者在本小程序下的 openid
const DEFAULT_ADMIN_OPENIDS = ['osgM7xqjKIoAz6K38et0x6atiXcs'];

function isAdminOpenId(openid) {
  if (!openid) return false;
  const envRaw = String(process.env.ADMIN_OPENIDS || '').trim();
  const envList = envRaw
    ? envRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const allowSet = new Set([...DEFAULT_ADMIN_OPENIDS, ...envList]);
  return allowSet.has(openid);
}

function genId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function fetchAll(query) {
  const MAX_LIMIT = 100;
  const list = [];
  let skip = 0;
  try {
    while (true) {
      const res = await query.skip(skip).limit(MAX_LIMIT).get();
      const batch = res.data || [];
      list.push(...batch);
      if (batch.length < MAX_LIMIT) break;
      skip += MAX_LIMIT;
    }
  } catch (err) {
    // 首次集合尚未创建或为空时返回空列表
    console.warn('[feedback] fetchAll 跳过:', err.message);
  }
  return list;
}

async function deleteCloudFiles(fileIds) {
  const unique = Array.from(
    new Set((fileIds || []).filter((id) => typeof id === 'string' && id.startsWith('cloud://')))
  );
  if (unique.length === 0) return;
  for (let i = 0; i < unique.length; i += 50) {
    try {
      await cloud.deleteFile({ fileList: unique.slice(i, i + 50) });
    } catch (err) {
      console.warn('[feedback] 删除云存储截图失败（可忽略）:', err);
    }
  }
}

async function ensureFeedbacksCollection() {
  try {
    await db.createCollection('feedbacks');
  } catch (err) {
    // 已存在或自动建集合，忽略
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { action } = event || {};
  const isAdmin = isAdminOpenId(OPENID);

  try {
    // 解析当前微信对应的成员记录
    let currentMember = null;
    if (OPENID) {
      const mRes = await membersCol.where({ openid: OPENID }).limit(1).get();
      currentMember = (mRes.data && mRes.data[0]) || null;
    }

    switch (action) {
      case 'list': {
        const [items, members] = await Promise.all([
          fetchAll(feedbacksCol.orderBy('createdAt', 'desc')),
          fetchAll(membersCol),
        ]);

        const memberMap = new Map();
        for (const m of members) memberMap.set(m._id, m.nickname);

        const currentMemberId = (currentMember && currentMember._id) || String(event.memberId || '');

        const list = items.map((item) => {
          const latestNick =
            (item.memberId && memberMap.get(item.memberId)) || item.nickname || '家人';
          const isOwner =
            (OPENID && item.openid === OPENID) ||
            (currentMemberId && item.memberId === currentMemberId);
          return {
            _id: item._id,
            memberId: item.memberId || '',
            nickname: latestNick,
            category: item.category || '功能建议',
            content: item.content || '',
            imageFileIds: Array.isArray(item.imageFileIds) ? item.imageFileIds : [],
            createdAt: item.createdAt,
            canDelete: !!(isAdmin || isOwner),
          };
        });

        return {
          success: true,
          data: {
            list,
            isAdmin,
          },
        };
      }

      case 'create': {
        const content = String(event.content || '').trim();
        if (!content || content.length > 300) {
          return { success: false, error: '意见内容需要 1-300 个字符' };
        }

        const rawCategory = String(event.category || '').trim();
        const category = VALID_CATEGORIES.includes(rawCategory) ? rawCategory : '功能建议';

        const imageFileIds = Array.isArray(event.imageFileIds)
          ? event.imageFileIds
              .filter((id) => typeof id === 'string' && id.startsWith('cloud://'))
              .slice(0, 3)
          : [];

        const memberId = (currentMember && currentMember._id) || String(event.memberId || '');
        const nickname =
          (currentMember && currentMember.nickname) ||
          String(event.nickname || '').trim() ||
          '家人';

        const doc = {
          _id: genId(),
          openid: OPENID || '',
          memberId,
          nickname,
          category,
          content,
          imageFileIds,
          createdAt: new Date().toISOString(),
        };

        try {
          await feedbacksCol.add({ data: doc });
        } catch (addErr) {
          // 首次集合尚未建立时，自动建集合后重试一次
          await ensureFeedbacksCollection();
          await feedbacksCol.add({ data: doc });
        }

        return {
          success: true,
          data: {
            ...doc,
            canDelete: true,
          },
        };
      }

      case 'delete': {
        const feedbackId = String(event.feedbackId || '');
        if (!feedbackId) {
          return { success: false, error: '意见ID不能为空' };
        }

        let target = null;
        try {
          const res = await feedbacksCol.doc(feedbackId).get();
          target = res.data;
        } catch (e) {
          return { success: false, error: '该条意见不存在或已被删除' };
        }

        const currentMemberId = (currentMember && currentMember._id) || String(event.memberId || '');
        const isOwner =
          (OPENID && target.openid === OPENID) ||
          (currentMemberId && target.memberId === currentMemberId);

        if (!isAdmin && !isOwner) {
          return { success: false, error: '只能删除自己提交的意见' };
        }

        await feedbacksCol.doc(feedbackId).remove();

        if (Array.isArray(target.imageFileIds) && target.imageFileIds.length > 0) {
          await deleteCloudFiles(target.imageFileIds);
        }

        return {
          success: true,
          data: { deleted: true },
        };
      }

      default:
        return { success: false, error: `未知操作: ${action}` };
    }
  } catch (err) {
    console.error('[feedback] 执行失败:', err);
    return { success: false, error: err.message || '意见箱服务异常' };
  }
};
