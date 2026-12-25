/**
 * 云函数：interaction
 * 处理照片点赞、评论点赞、嵌套评论新增与级联删除
 */
const cloud = require('wx-server-sdk');
const crypto = require('crypto');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const photosCol = db.collection('photos');
const commentsCol = db.collection('comments');
const likesCol = db.collection('likes');
const membersCol = db.collection('members');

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
  while (true) {
    const res = await query.skip(skip).limit(MAX_LIMIT).get();
    const batch = res.data || [];
    list.push(...batch);
    if (batch.length < MAX_LIMIT) break;
    skip += MAX_LIMIT;
  }
  return list;
}

async function resolveMemberId(event, openid) {
  if (event.memberId) return String(event.memberId);
  if (!openid) return '';
  const res = await membersCol.where({ openid }).limit(1).get();
  return (res.data[0] && res.data[0]._id) || '';
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { action } = event || {};

  try {
    switch (action) {
      case 'getComments': {
        const photoId = String(event.photoId || '');
        if (!photoId) return { success: false, error: '照片ID不能为空' };

        const memberId = await resolveMemberId(event, OPENID);
        const [allComments, members] = await Promise.all([
          fetchAll(commentsCol.where({ photoId }).orderBy('createdAt', 'asc')),
          fetchAll(membersCol),
        ]);

        const memberMap = new Map();
        for (const m of members) memberMap.set(m._id, m.nickname);

        const enriched = allComments.map((c) => ({
          ...c,
          nickname: memberMap.get(c.memberId) || '匿名',
        }));

        const commentById = new Map();
        for (const c of enriched) commentById.set(c._id, c);

        const topLevel = enriched.filter((c) => !c.parentId);
        const replies = enriched.filter((c) => !!c.parentId);

        const tree = topLevel.map((top) => ({
          ...top,
          replies: replies
            .filter((r) => r.parentId === top._id)
            .map((r) => {
              const parent = commentById.get(r.parentId);
              return {
                ...r,
                replyToNickname: parent ? parent.nickname : null,
              };
            }),
        }));

        const likedCommentIds = [];
        if (memberId && enriched.length > 0) {
          const commentIds = enriched.map((c) => c._id);
          for (let i = 0; i < commentIds.length; i += 50) {
            const res = await likesCol
              .where({
                memberId,
                commentId: _.in(commentIds.slice(i, i + 50)),
              })
              .get();
            for (const l of res.data || []) {
              if (l.commentId) likedCommentIds.push(l.commentId);
            }
          }
        }

        return {
          success: true,
          data: { comments: tree, likedCommentIds },
        };
      }

      case 'addComment': {
        const photoId = String(event.photoId || '');
        const parentId = event.parentId ? String(event.parentId) : null;
        const content = String(event.content || '').trim();
        const memberId = await resolveMemberId(event, OPENID);

        if (!photoId || !memberId) {
          return { success: false, error: '缺少照片或成员信息' };
        }
        if (!content || content.length > 500) {
          return { success: false, error: '评论长度应为 1-500 个字符' };
        }

        // 校验照片存在
        try {
          await photosCol.doc(photoId).get();
        } catch (e) {
          return { success: false, error: '照片不存在' };
        }

        // 若是回复，校验父评论存在且属于同照片
        if (parentId) {
          let parent = null;
          try {
            const pRes = await commentsCol.doc(parentId).get();
            parent = pRes.data;
          } catch (e) {
            return { success: false, error: '父评论不存在' };
          }
          if (parent.photoId !== photoId) {
            return { success: false, error: '父评论不属于该照片' };
          }
        }

        const comment = {
          _id: genId(),
          photoId,
          memberId,
          parentId,
          content,
          likeCount: 0,
          createdAt: new Date().toISOString(),
        };

        await commentsCol.add({ data: comment });
        await photosCol.doc(photoId).update({
          data: { commentCount: _.inc(1) },
        });

        return { success: true, data: comment };
      }

      case 'deleteComment': {
        const commentId = String(event.commentId || '');
        if (!commentId) return { success: false, error: '评论ID不能为空' };

        let comment = null;
        try {
          const cRes = await commentsCol.doc(commentId).get();
          comment = cRes.data;
        } catch (e) {
          return { success: false, error: '评论不存在' };
        }

        // 查出所有子回复
        const childReplies = await fetchAll(commentsCol.where({ parentId: commentId }));
        const allDeleteIds = [commentId, ...childReplies.map((r) => r._id)];

        // 清理相关评论的点赞
        for (let i = 0; i < allDeleteIds.length; i += 50) {
          const batch = allDeleteIds.slice(i, i + 50);
          await likesCol.where({ commentId: _.in(batch) }).remove();
          await commentsCol.where({ _id: _.in(batch) }).remove();
        }

        // 重新校准照片评论总数，避免负数
        const remainCountRes = await commentsCol.where({ photoId: comment.photoId }).count();
        await photosCol.doc(comment.photoId).update({
          data: { commentCount: remainCountRes.total || 0 },
        });

        return {
          success: true,
          data: { deletedCount: allDeleteIds.length, commentCount: remainCountRes.total || 0 },
        };
      }

      case 'toggleLike': {
        const photoId = event.photoId ? String(event.photoId) : '';
        const commentId = event.commentId ? String(event.commentId) : '';
        const memberId = await resolveMemberId(event, OPENID);

        if (!memberId) return { success: false, error: '请先加入家庭相册' };
        if (!photoId && !commentId) {
          return { success: false, error: '照片ID和评论ID不能同时为空' };
        }

        // 评论点赞切换
        if (commentId) {
          const existRes = await likesCol.where({ commentId, memberId }).limit(1).get();
          const existing = existRes.data[0];

          if (existing) {
            await likesCol.doc(existing._id).remove();
          } else {
            await likesCol.add({
              data: {
                _id: genId(),
                photoId: null,
                commentId,
                memberId,
                createdAt: new Date().toISOString(),
              },
            });
          }

          const countRes = await likesCol.where({ commentId }).count();
          const newCount = countRes.total || 0;
          await commentsCol.doc(commentId).update({
            data: { likeCount: newCount },
          });

          return {
            success: true,
            data: { liked: !existing, likeCount: newCount },
          };
        }

        // 照片点赞切换
        const existRes = await likesCol.where({ photoId, memberId }).limit(1).get();
        const existing = existRes.data[0];

        if (existing) {
          await likesCol.doc(existing._id).remove();
        } else {
          await likesCol.add({
            data: {
              _id: genId(),
              photoId,
              commentId: null,
              memberId,
              createdAt: new Date().toISOString(),
            },
          });
        }

        const countRes = await likesCol.where({ photoId }).count();
        const newCount = countRes.total || 0;
        await photosCol.doc(photoId).update({
          data: { likeCount: newCount },
        });

        return {
          success: true,
          data: { liked: !existing, likeCount: newCount },
        };
      }

      default:
        return { success: false, error: `未知操作: ${action}` };
    }
  } catch (err) {
    console.error('[interaction] 执行失败:', err);
    return { success: false, error: err.message || '互动服务异常' };
  }
};
