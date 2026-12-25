/**
 * 云函数：album
 * 相册的增删改查，删除时手动级联清理照片、评论、点赞及云存储文件
 */
const cloud = require('wx-server-sdk');
const crypto = require('crypto');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const albumsCol = db.collection('albums');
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

/**
 * 循环分页拉取某查询下的全部记录（突破单次 100 条上限）
 */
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

/**
 * 分批删除云存储文件（微信单次上限 50 个）
 */
async function deleteCloudFiles(fileIds) {
  const unique = Array.from(new Set(fileIds.filter((id) => id && id.startsWith('cloud://'))));
  for (let i = 0; i < unique.length; i += 50) {
    const batch = unique.slice(i, i + 50);
    try {
      await cloud.deleteFile({ fileList: batch });
    } catch (err) {
      console.warn('[album] 删除部分云文件失败（可忽略）:', err);
    }
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { action } = event || {};

  try {
    switch (action) {
      case 'list': {
        const list = await fetchAll(albumsCol.orderBy('updatedAt', 'desc'));
        return { success: true, data: list };
      }

      case 'detail': {
        const albumId = String(event.albumId || '');
        if (!albumId) return { success: false, error: '相册ID不能为空' };

        let album = null;
        try {
          const res = await albumsCol.doc(albumId).get();
          album = res.data;
        } catch (e) {
          return { success: false, error: '相册不存在' };
        }

        const latestRes = await photosCol
          .where({ albumId })
          .orderBy('createdAt', 'desc')
          .limit(3)
          .get();

        return {
          success: true,
          data: {
            ...album,
            latestPhotos: latestRes.data || [],
          },
        };
      }

      case 'create': {
        const name = String(event.name || '').trim();
        const description = String(event.description || '').trim();
        if (!name || name.length > 50) {
          return { success: false, error: '相册名称需要 1-50 个字符' };
        }
        if (description.length > 200) {
          return { success: false, error: '相册描述不能超过 200 个字符' };
        }

        // 查找当前成员作为创建者
        let createdBy = event.memberId || null;
        if (!createdBy && OPENID) {
          const mRes = await membersCol.where({ openid: OPENID }).limit(1).get();
          if (mRes.data[0]) createdBy = mRes.data[0]._id;
        }

        const now = new Date().toISOString();
        const album = {
          _id: genId(),
          name,
          description,
          coverFileId: '',
          createdBy,
          photoCount: 0,
          latestPhotoAt: null,
          createdAt: now,
          updatedAt: now,
        };
        await albumsCol.add({ data: album });
        return { success: true, data: album };
      }

      case 'rename': {
        const albumId = String(event.albumId || '');
        const name = String(event.name || '').trim();
        if (!albumId) return { success: false, error: '相册ID不能为空' };
        if (!name || name.length > 50) {
          return { success: false, error: '相册名称需要 1-50 个字符' };
        }

        await albumsCol.doc(albumId).update({
          data: {
            name,
            updatedAt: new Date().toISOString(),
          },
        });
        return { success: true, data: { _id: albumId, name } };
      }

      case 'delete': {
        const albumId = String(event.albumId || '');
        if (!albumId) return { success: false, error: '相册ID不能为空' };

        // 1. 查出相册下所有照片
        const albumPhotos = await fetchAll(photosCol.where({ albumId }));
        const photoIds = albumPhotos.map((p) => p._id);

        // 2. 查出这些照片下的所有评论（以便顺带清理评论的点赞）
        const fileIdsToDelete = [];
        for (const p of albumPhotos) {
          if (p.originalFileId) fileIdsToDelete.push(p.originalFileId);
          if (p.displayFileId) fileIdsToDelete.push(p.displayFileId);
          if (p.thumbFileId) fileIdsToDelete.push(p.thumbFileId);
        }

        // 3. 批量清理评论、点赞和照片记录
        for (let i = 0; i < photoIds.length; i += 50) {
          const batchIds = photoIds.slice(i, i + 50);
          const relatedComments = await fetchAll(
            commentsCol.where({ photoId: _.in(batchIds) })
          );
          const commentIds = relatedComments.map((c) => c._id);

          if (commentIds.length > 0) {
            for (let j = 0; j < commentIds.length; j += 50) {
              await likesCol
                .where({ commentId: _.in(commentIds.slice(j, j + 50)) })
                .remove();
            }
          }
          await commentsCol.where({ photoId: _.in(batchIds) }).remove();
          await likesCol.where({ photoId: _.in(batchIds) }).remove();
          await photosCol.where({ _id: _.in(batchIds) }).remove();
        }

        // 4. 删除相册文档
        await albumsCol.doc(albumId).remove();

        // 5. 删除云存储图片文件
        await deleteCloudFiles(fileIdsToDelete);

        return { success: true, data: { deleted: true, deletedPhotos: photoIds.length } };
      }

      default:
        return { success: false, error: `未知操作: ${action}` };
    }
  } catch (err) {
    console.error('[album] 执行失败:', err);
    return { success: false, error: err.message || '相册服务异常' };
  }
};
