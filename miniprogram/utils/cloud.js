/**
 * 微信云开发统一调用封装
 */

const tempUrlCache = new Map();

/**
 * 调用云函数（统一错误处理）
 * @param {string} name 云函数名称
 * @param {object} data 请求参数
 */
async function callCloud(name, data = {}) {
  try {
    const res = await wx.cloud.callFunction({ name, data });
    const result = res.result;
    if (!result) {
      throw new Error('云端返回为空');
    }
    if (result.success === false) {
      throw new Error(result.error || '操作失败');
    }
    return result.data;
  } catch (err) {
    console.error(`[云函数 ${name}] 调用失败:`, err);
    const msg =
      (err && err.message) ||
      (err && err.errMsg) ||
      '网络异常，请稍后重试';
    throw new Error(msg);
  }
}

/**
 * 上传本地文件到微信云存储
 * @param {string} cloudPath 云端存储路径（如 albums/xxx/thumbs/yyy.jpg）
 * @param {string} filePath 本地临时文件路径
 * @returns {Promise<string>} 云存储 fileID
 */
async function uploadToCloud(cloudPath, filePath) {
  const res = await wx.cloud.uploadFile({
    cloudPath,
    filePath,
  });
  if (!res.fileID) {
    throw new Error('上传云存储失败');
  }
  return res.fileID;
}

/**
 * 批量将 cloud:// fileID 转为临时 HTTPS URL（带内存缓存，用于 wx.previewImage 等）
 * @param {string[]} fileIds
 * @returns {Promise<Record<string, string>>}
 */
async function getTempUrls(fileIds) {
  const result = {};
  const needFetch = [];

  for (const id of fileIds) {
    if (!id) continue;
    if (!id.startsWith('cloud://')) {
      result[id] = id;
      continue;
    }
    const cached = tempUrlCache.get(id);
    // 临时链接默认 2 小时有效，这里缓存 90 分钟
    if (cached && cached.expireAt > Date.now()) {
      result[id] = cached.url;
    } else {
      needFetch.push(id);
    }
  }

  if (needFetch.length > 0) {
    // 微信单次最多换取 50 个临时链接
    for (let i = 0; i < needFetch.length; i += 50) {
      const batch = needFetch.slice(i, i + 50);
      const res = await wx.cloud.getTempFileURL({ fileList: batch });
      const list = res.fileList || [];
      const expireAt = Date.now() + 90 * 60 * 1000;
      for (const item of list) {
        if (item.tempFileURL) {
          tempUrlCache.set(item.fileID, { url: item.tempFileURL, expireAt });
          result[item.fileID] = item.tempFileURL;
        }
      }
    }
  }

  return result;
}

/**
 * 限制并发执行任务（如 3 并发照片上传）
 * @param {Array} items 待处理列表
 * @param {number} concurrency 最大并发数
 * @param {Function} worker 异步处理函数 (item, index) => Promise
 */
async function runWithConcurrency(items, concurrency, worker) {
  const queue = items.map((item, index) => ({ item, index }));
  const workers = [];
  const limit = Math.max(1, Math.min(concurrency, items.length));

  for (let i = 0; i < limit; i++) {
    workers.push(
      (async () => {
        while (queue.length > 0) {
          const next = queue.shift();
          if (!next) break;
          await worker(next.item, next.index);
        }
      })()
    );
  }

  await Promise.all(workers);
}

module.exports = {
  callCloud,
  uploadToCloud,
  getTempUrls,
  runWithConcurrency,
};
