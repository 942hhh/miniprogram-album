/**
 * 云函数：member
 * 管理家庭成员身份，利用微信天然 OPENID 识别家人，并支持自动认领旧版迁移的成员身份
 */
const cloud = require('wx-server-sdk');
const crypto = require('crypto');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const membersCol = db.collection('members');

const COLOR_NAMES = ['red', 'blue', 'green', 'yellow', 'purple', 'pink', 'teal', 'orange'];

function pickAvatarColor(nickname) {
  const code = (nickname || '家').charCodeAt(0) || 0;
  return COLOR_NAMES[code % COLOR_NAMES.length];
}

function genId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { action } = event || {};

  try {
    switch (action) {
      case 'getCurrent': {
        if (!OPENID) {
          return { success: true, data: null };
        }
        const res = await membersCol.where({ openid: OPENID }).limit(1).get();
        return { success: true, data: res.data[0] || null };
      }

      case 'join': {
        const nickname = String(event.nickname || '').trim();
        if (!nickname || nickname.length > 20) {
          return { success: false, error: '昵称需要 1-20 个字符' };
        }

        // 1. 若当前微信已绑定成员，直接更新昵称返回
        const existingRes = await membersCol.where({ openid: OPENID }).limit(1).get();
        if (existingRes.data.length > 0) {
          const current = existingRes.data[0];
          const avatarColor = pickAvatarColor(nickname);
          await membersCol.doc(current._id).update({
            data: { nickname, avatarColor },
          });
          return {
            success: true,
            data: { ...current, nickname, avatarColor },
          };
        }

        // 2. 智能认领：检查旧版迁移过来的同昵称且未绑定 openid 的成员
        const legacyRes = await membersCol
          .where({ nickname, openid: '' })
          .limit(1)
          .get();
        if (legacyRes.data.length > 0) {
          const legacy = legacyRes.data[0];
          await membersCol.doc(legacy._id).update({
            data: { openid: OPENID },
          });
          return {
            success: true,
            data: { ...legacy, openid: OPENID, claimed: true },
          };
        }

        // 3. 创建新家庭成员
        const member = {
          _id: genId(),
          openid: OPENID,
          nickname,
          avatarColor: pickAvatarColor(nickname),
          createdAt: new Date().toISOString(),
        };
        await membersCol.add({ data: member });
        return { success: true, data: member };
      }

      case 'updateNickname': {
        const nickname = String(event.nickname || '').trim();
        if (!nickname || nickname.length > 20) {
          return { success: false, error: '昵称需要 1-20 个字符' };
        }
        const res = await membersCol.where({ openid: OPENID }).limit(1).get();
        if (res.data.length === 0) {
          return { success: false, error: '尚未加入家庭相册' };
        }
        const member = res.data[0];
        const avatarColor = pickAvatarColor(nickname);
        await membersCol.doc(member._id).update({
          data: { nickname, avatarColor },
        });
        return {
          success: true,
          data: { ...member, nickname, avatarColor },
        };
      }

      case 'logout': {
        // 解除当前微信与成员记录的绑定（保留成员历史上传的照片与评论，下次输入同昵称可再次认领）
        const res = await membersCol.where({ openid: OPENID }).limit(1).get();
        if (res.data.length > 0) {
          await membersCol.doc(res.data[0]._id).update({
            data: { openid: '' },
          });
        }
        return { success: true, data: { ok: true } };
      }

      default:
        return { success: false, error: `未知操作: ${action}` };
    }
  } catch (err) {
    console.error('[member] 执行失败:', err);
    return { success: false, error: err.message || '成员服务异常' };
  }
};
