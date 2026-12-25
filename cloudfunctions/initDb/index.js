/**
 * 云函数：initDb
 * 1. 一键初始化家庭相册所需的 6 个云数据库集合
 * 2. 为本地迁移脚本提供数据库查重与批量写入通道（完整兼容新版 PostgreSQL 集合模式）
 */
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const COLLECTIONS = [
  'members',
  'albums',
  'photos',
  'comments',
  'likes',
  'chat_messages',
  'feedbacks',
];

async function fetchExistingIds(collectionName) {
  const MAX_LIMIT = 100;
  const ids = [];
  let skip = 0;
  try {
    while (true) {
      const res = await db
        .collection(collectionName)
        .field({ _id: true })
        .skip(skip)
        .limit(MAX_LIMIT)
        .get();
      const batch = res.data || [];
      for (const item of batch) {
        if (item && item._id) ids.push(item._id);
      }
      if (batch.length < MAX_LIMIT) break;
      skip += MAX_LIMIT;
    }
  } catch (err) {
    // 集合尚未创建或为空时返回空数组
    console.warn(`[initDb] 查询 ${collectionName} 已有 ID 跳过:`, err.message);
  }
  return ids;
}

exports.main = async (event) => {
  const { action = 'initCollections' } = event || {};

  try {
    switch (action) {
      case 'initCollections': {
        const results = [];
        for (const name of COLLECTIONS) {
          try {
            await db.createCollection(name);
            results.push({ name, status: 'created' });
          } catch (err) {
            const msg = (err && (err.errMsg || err.message)) || '';
            if (msg.includes('exist') || msg.includes('already') || msg.includes('已存在')) {
              results.push({ name, status: 'exists' });
            } else {
              results.push({ name, status: 'note', detail: msg });
            }
          }
        }
        return { success: true, data: { results } };
      }

      case 'getExistingIds': {
        const collection = String(event.collection || '');
        if (!COLLECTIONS.includes(collection)) {
          return { success: false, error: `非法集合名: ${collection}` };
        }
        const ids = await fetchExistingIds(collection);
        return { success: true, data: { ids } };
      }

      case 'importBatch': {
        const collection = String(event.collection || '');
        const docs = Array.isArray(event.docs) ? event.docs : [];
        if (!COLLECTIONS.includes(collection)) {
          return { success: false, error: `非法集合名: ${collection}` };
        }

        const col = db.collection(collection);
        let inserted = 0;
        let skipped = 0;
        const errors = [];

        for (const doc of docs) {
          try {
            await col.add({ data: doc });
            inserted++;
          } catch (err) {
            const msg = (err && (err.errMsg || err.message)) || String(err);
            if (
              msg.includes('duplicate') ||
              msg.includes('already exists') ||
              msg.includes('唯一') ||
              msg.includes('已存在')
            ) {
              skipped++;
            } else {
              errors.push({ id: doc && doc._id, error: msg });
            }
          }
        }

        if (errors.length > 0 && inserted === 0 && skipped === 0) {
          return {
            success: false,
            error: `写入 ${collection} 失败: ${errors[0].error}`,
            data: { inserted, skipped, errors },
          };
        }

        return {
          success: true,
          data: { inserted, skipped, errors },
        };
      }

      default:
        return { success: false, error: `未知操作: ${action}` };
    }
  } catch (err) {
    console.error('[initDb] 执行失败:', err);
    return { success: false, error: err.message || 'initDb 执行异常' };
  }
};
