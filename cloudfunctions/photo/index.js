/**
 * 云函数：photo
 * 负责照片列表分页、详情聚合（含 prevId/nextId、点赞态、嵌套评论与评论点赞态）、入库、单删与批量删除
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

async function deleteCloudFiles(fileIds) {
  const unique = Array.from(new Set(fileIds.filter((id) => id && id.startsWith('cloud://'))));
  for (let i = 0; i < unique.length; i += 50) {
    try {
      await cloud.deleteFile({ fileList: unique.slice(i, i + 50) });
    } catch (err) {
      console.warn('[photo] 删除云文件失败:', err);
    }
  }
}

async function getMemberMap() {
  const members = await fetchAll(membersCol);
  const map = new Map();
  for (const m of members) {
    map.set(m._id, m);
  }
  return map;
}

/**
 * 组装单张照片的树形评论和当前用户点赞状态
 */
async function buildCommentsWithLikes(photoId, memberId, memberMap) {
  const allComments = await fetchAll(
    commentsCol.where({ photoId }).orderBy('createdAt', 'asc')
  );

  const enriched = allComments.map((c) => ({
    ...c,
    nickname: (memberMap.get(c.memberId) && memberMap.get(c.memberId).nickname) || '匿名',
  }));

  const commentById = new Map();
  for (const c of enriched) {
    commentById.set(c._id, c);
  }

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

  // 查询当前用户点赞过的评论 ID（解决刷新后点赞红心丢失问题）
  let likedCommentIds = [];
  if (memberId && enriched.length > 0) {
    const commentIds = enriched.map((c) => c._id);
    const likedList = [];
    for (let i = 0; i < commentIds.length; i += 50) {
      const res = await likesCol
        .where({
          memberId,
          commentId: _.in(commentIds.slice(i, i + 50)),
        })
        .get();
      for (const l of res.data || []) {
        if (l.commentId) likedList.push(l.commentId);
      }
    }
    likedCommentIds = likedList;
  }

  return { comments: tree, likedCommentIds };
}

/**
 * 重新校准相册的 photoCount 与 coverFileId
 */
async function syncAlbumMeta(albumId) {
  if (!albumId) return;
  const remaining = await fetchAll(
    photosCol.where({ albumId }).orderBy('createdAt', 'asc')
  );
  const newCount = remaining.length;
  let coverFileId = '';
  let latestPhotoAt = null;

  if (newCount > 0) {
    // 优先保持已有封面（若还在相册中），否则取第一张照片缩略图
    let currentCover = '';
    try {
      const aRes = await albumsCol.doc(albumId).get();
      currentCover = (aRes.data && aRes.data.coverFileId) || '';
    } catch (e) {
      // ignore
    }
    const stillExists = currentCover && remaining.some((p) => p.thumbFileId === currentCover);
    coverFileId = stillExists
      ? currentCover
      : remaining[0].thumbFileId || remaining[0].displayFileId || remaining[0].originalFileId || '';
    latestPhotoAt = remaining[remaining.length - 1].createdAt;
  }

  try {
    await albumsCol.doc(albumId).update({
      data: {
        photoCount: newCount,
        coverFileId,
        latestPhotoAt,
        updatedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.warn('[photo] 更新相册元数据失败:', err);
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { action } = event || {};

  try {
    switch (action) {
      case 'list': {
        const albumId = String(event.albumId || '');
        const pageSize = Math.min(Math.max(Number(event.pageSize) || 30, 1), 60);
        const skip = Math.max(Number(event.skip) || 0, 0);

        let query = albumId ? photosCol.where({ albumId }) : photosCol;
        const res = await query
          .orderBy('createdAt', 'asc')
          .skip(skip)
          .limit(pageSize + 1)
          .get();

        const rows = res.data || [];
        const hasMore = rows.length > pageSize;
        const items = hasMore ? rows.slice(0, pageSize) : rows;

        const memberMap = await getMemberMap();
        const photos = items.map((p) => ({
          ...p,
          uploaderNickname:
            (p.uploadedBy && memberMap.get(p.uploadedBy) && memberMap.get(p.uploadedBy).nickname) ||
            '匿名',
        }));

        return {
          success: true,
          data: {
            photos,
            hasMore,
            nextSkip: hasMore ? skip + pageSize : null,
          },
        };
      }

      case 'detail': {
        const photoId = String(event.photoId || '');
        if (!photoId) return { success: false, error: '照片ID不能为空' };

        let photo = null;
        try {
          const res = await photosCol.doc(photoId).get();
          photo = res.data;
        } catch (e) {
          return { success: false, error: '照片不存在' };
        }

        // 解析当前成员 ID
        let memberId = event.memberId || '';
        if (!memberId && OPENID) {
          const mRes = await membersCol.where({ openid: OPENID }).limit(1).get();
          if (mRes.data[0]) memberId = mRes.data[0]._id;
        }

        // 获取同相册内所有照片的有序轻量列表，同时算出 prevId / nextId / 全相册预览图列表
        const [albumPhotos, memberMap, likeRes] = await Promise.all([
          fetchAll(
            photosCol
              .where({ albumId: photo.albumId })
              .orderBy('createdAt', 'asc')
              .field({ _id: true, displayFileId: true, originalFileId: true, thumbFileId: true, createdAt: true })
          ),
          getMemberMap(),
          memberId
            ? likesCol.where({ photoId, memberId }).limit(1).get()
            : Promise.resolve({ data: [] }),
        ]);

        const currentIndex = albumPhotos.findIndex((p) => p._id === photoId);
        const prevId = currentIndex > 0 ? albumPhotos[currentIndex - 1]._id : null;
        const nextId =
          currentIndex >= 0 && currentIndex < albumPhotos.length - 1
            ? albumPhotos[currentIndex + 1]._id
            : null;

        const { comments, likedCommentIds } = await buildCommentsWithLikes(
          photoId,
          memberId,
          memberMap
        );

        const uploader = photo.uploadedBy ? memberMap.get(photo.uploadedBy) : null;

        return {
          success: true,
          data: {
            photo: {
              ...photo,
              uploaderNickname: (uploader && uploader.nickname) || '匿名',
              prevId,
              nextId,
              indexInAlbum: currentIndex >= 0 ? currentIndex : 0,
              totalInAlbum: albumPhotos.length,
            },
            liked: (likeRes.data || []).length > 0,
            comments,
            likedCommentIds,
            albumPreviewList: albumPhotos.map((p) => ({
              _id: p._id,
              displayFileId: p.displayFileId || p.originalFileId,
            })),
          },
        };
      }

      case 'create': {
        const albumId = String(event.albumId || '');
        const originalFileId = String(event.originalFileId || '');
        const displayFileId = String(event.displayFileId || originalFileId);
        const thumbFileId = String(event.thumbFileId || displayFileId);
        const description = String(event.description || '').trim();

        if (!albumId || !originalFileId) {
          return { success: false, error: '相册ID和图片文件不能为空' };
        }

        let album = null;
        try {
          const aRes = await albumsCol.doc(albumId).get();
          album = aRes.data;
        } catch (e) {
          return { success: false, error: '相册不存在' };
        }

        let uploadedBy = event.memberId || null;
        if (!uploadedBy && OPENID) {
          const mRes = await membersCol.where({ openid: OPENID }).limit(1).get();
          if (mRes.data[0]) uploadedBy = mRes.data[0]._id;
        }

        const now = new Date().toISOString();
        const photo = {
          _id: genId(),
          albumId,
          uploadedBy,
          originalFileId,
          displayFileId,
          thumbFileId,
          width: Number(event.width) || 0,
          height: Number(event.height) || 0,
          fileSize: Number(event.fileSize) || 0,
          contentType: String(event.contentType || 'image/jpeg'),
          description,
          likeCount: 0,
          commentCount: 0,
          createdAt: now,
        };

        await photosCol.add({ data: photo });

        // 更新相册计数、封面与最新时间
        await albumsCol.doc(albumId).update({
          data: {
            photoCount: _.inc(1),
            coverFileId: album.coverFileId || thumbFileId,
            latestPhotoAt: now,
            updatedAt: now,
          },
        });

        return { success: true, data: photo };
      }

      case 'delete':
      case 'batchDelete': {
        const ids =
          action === 'batchDelete'
            ? Array.isArray(event.photoIds)
              ? event.photoIds.filter(Boolean)
              : []
            : [event.photoId].filter(Boolean);

        if (ids.length === 0) {
          return { success: false, error: '请选择要删除的照片' };
        }

        // 查询要删除的照片信息
        const targetPhotos = [];
        for (let i = 0; i < ids.length; i += 50) {
          const res = await photosCol.where({ _id: _.in(ids.slice(i, i + 50)) }).get();
          targetPhotos.push(...(res.data || []));
        }

        if (targetPhotos.length === 0) {
          return { success: false, error: '照片不存在或已被删除' };
        }

        const affectedAlbumIds = new Set();
        const fileIdsToDelete = [];
        const validIds = [];

        for (const p of targetPhotos) {
          validIds.push(p._id);
          if (p.albumId) affectedAlbumIds.add(p.albumId);
          if (p.originalFileId) fileIdsToDelete.push(p.originalFileId);
          if (p.displayFileId) fileIdsToDelete.push(p.displayFileId);
          if (p.thumbFileId) fileIdsToDelete.push(p.thumbFileId);
        }

        // 级联删除评论、评论点赞、照片点赞和照片文档
        for (let i = 0; i < validIds.length; i += 50) {
          const batchIds = validIds.slice(i, i + 50);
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

        // 清理云存储文件
        await deleteCloudFiles(fileIdsToDelete);

        // 重新校准相关相册的照片数和封面
        for (const albumId of affectedAlbumIds) {
          await syncAlbumMeta(albumId);
        }

        return {
          success: true,
          data: { deletedCount: validIds.length },
        };
      }

      default:
        return { success: false, error: `未知操作: ${action}` };
    }
  } catch (err) {
    console.error('[photo] 执行失败:', err);
    return { success: false, error: err.message || '照片服务异常' };
  }
};
