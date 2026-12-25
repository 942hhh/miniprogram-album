/**
 * 小程序端图片处理工具
 * 利用离屏 Canvas 2D 在手机本地生成：
 * 1. 400px 缩略图（相册网格用，约 30-50KB）
 * 2. 1200px 展示图（详情页与大图预览用，约 120-250KB）
 * 3. 可选 1920px 高清省空间原图（节省云存储空间）
 *
 * 全程零后端算力消耗，不依赖额外付费图片处理插件；
 * 若遇到老设备不支持离屏 Canvas，自动降级为 wx.compressImage 或原图，保证永不失败。
 */

const config = require('../config');
const { generateId } = require('./format');

const fs = wx.getFileSystemManager();

/**
 * 获取图片宽高和文件大小
 */
function getImageMeta(filePath) {
  return new Promise((resolve) => {
    wx.getImageInfo({
      src: filePath,
      success: (info) => {
        let size = 0;
        try {
          const stat = fs.statSync(filePath);
          size = stat.size || 0;
        } catch (e) {
          size = 0;
        }
        resolve({
          width: info.width || 0,
          height: info.height || 0,
          type: info.type || 'jpeg',
          size,
        });
      },
      fail: () => {
        resolve({ width: 0, height: 0, type: 'jpeg', size: 0 });
      },
    });
  });
}

/**
 * 使用离屏 Canvas 按最大边长等比缩放图片并输出本地临时文件路径
 */
async function resizeImageWithCanvas(srcPath, srcWidth, srcHeight, maxSize, quality = 0.82) {
  // 如果原图已经小于目标尺寸且不是极大文件，直接复用原图
  if (!srcWidth || !srcHeight) return null;
  const maxDim = Math.max(srcWidth, srcHeight);
  let targetW = srcWidth;
  let targetH = srcHeight;
  if (maxDim > maxSize) {
    const ratio = maxSize / maxDim;
    targetW = Math.max(1, Math.round(srcWidth * ratio));
    targetH = Math.max(1, Math.round(srcHeight * ratio));
  }

  if (typeof wx.createOffscreenCanvas !== 'function') {
    return null;
  }

  try {
    const canvas = wx.createOffscreenCanvas({
      type: '2d',
      width: targetW,
      height: targetH,
    });
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const img = canvas.createImage();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = srcPath;
    });

    ctx.clearRect(0, 0, targetW, targetH);
    ctx.drawImage(img, 0, 0, targetW, targetH);

    // 导出为 JPEG DataURL 并写入本地用户临时目录
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    if (!dataUrl || !dataUrl.startsWith('data:image/')) {
      return null;
    }

    const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '');
    const outPath = `${wx.env.USER_DATA_PATH}/tmp_${generateId()}.jpg`;
    fs.writeFileSync(outPath, base64, 'base64');

    let size = 0;
    try {
      size = fs.statSync(outPath).size || 0;
    } catch (e) {
      size = 0;
    }

    return {
      path: outPath,
      width: targetW,
      height: targetH,
      size,
      isTemp: true,
    };
  } catch (err) {
    console.warn('[image] 离屏 Canvas 缩放失败，将使用降级方案:', err);
    return null;
  }
}

/**
 * 微信原生压缩降级方案
 */
function compressFallback(srcPath, quality = 60) {
  return new Promise((resolve) => {
    wx.compressImage({
      src: srcPath,
      quality,
      success: (res) => resolve({ path: res.tempFilePath, isTemp: false }),
      fail: () => resolve({ path: srcPath, isTemp: false }),
    });
  });
}

/**
 * 安全清理本地临时生成的文件，防止占用小程序存储上限
 */
function cleanupTempFiles(paths) {
  for (const p of paths) {
    if (!p || !p.startsWith(wx.env.USER_DATA_PATH)) continue;
    try {
      fs.unlinkSync(p);
    } catch (e) {
      // 忽略清理失败
    }
  }
}

/**
 * 为单张待上传照片生成三级尺寸：缩略图(400px)、展示图(1200px)、原图(或1920px省空间版)
 * @param {string} srcPath 本地选中的图片路径
 * @param {boolean} compactMode 是否开启「高清省空间」模式（true 则原图限制在 1920px）
 */
async function preparePhotoVariants(srcPath, compactMode = false) {
  const meta = await getImageMeta(srcPath);
  const createdTemps = [];

  // 1. 生成 400px 缩略图
  let thumb = await resizeImageWithCanvas(
    srcPath,
    meta.width,
    meta.height,
    config.THUMB_MAX_SIZE,
    0.78
  );
  if (thumb) {
    createdTemps.push(thumb.path);
  } else {
    const fb = await compressFallback(srcPath, 45);
    thumb = { path: fb.path, isTemp: false };
  }

  // 2. 生成 1200px 展示图（原图本来就 <= 1200px 且文件 < 350KB 时，直接复用原图省一次上传）
  let display = null;
  const maxDim = Math.max(meta.width, meta.height);
  if (maxDim > config.DISPLAY_MAX_SIZE || meta.size > 350 * 1024) {
    display = await resizeImageWithCanvas(
      srcPath,
      meta.width,
      meta.height,
      config.DISPLAY_MAX_SIZE,
      0.82
    );
    if (display) {
      createdTemps.push(display.path);
    }
  }

  // 3. 原图处理（省空间模式压缩至 1920px 高清图；原图模式直接传原始文件）
  let originalPath = srcPath;
  let finalWidth = meta.width;
  let finalHeight = meta.height;
  let finalSize = meta.size;

  if (compactMode && (maxDim > config.COMPACT_ORIGINAL_MAX_SIZE || meta.size > 800 * 1024)) {
    const compact = await resizeImageWithCanvas(
      srcPath,
      meta.width,
      meta.height,
      config.COMPACT_ORIGINAL_MAX_SIZE,
      0.86
    );
    if (compact) {
      originalPath = compact.path;
      finalWidth = compact.width;
      finalHeight = compact.height;
      finalSize = compact.size || meta.size;
      createdTemps.push(compact.path);
    }
  }

  const ext = originalPath === srcPath && meta.type === 'png' ? 'png' : 'jpg';

  return {
    originalPath,
    displayPath: display ? display.path : originalPath,
    displaySameAsOriginal: !display,
    thumbPath: thumb.path,
    width: finalWidth,
    height: finalHeight,
    fileSize: finalSize,
    contentType: ext === 'png' ? 'image/png' : 'image/jpeg',
    ext,
    cleanup: () => cleanupTempFiles(createdTemps),
  };
}

/**
 * 为意见箱截图生成展示级压缩图（最大边 1200px，省空间且文字清晰）
 */
async function prepareFeedbackImage(srcPath) {
  const meta = await getImageMeta(srcPath);
  const createdTemps = [];
  const maxDim = Math.max(meta.width, meta.height);

  let uploadPath = srcPath;
  if (maxDim > config.DISPLAY_MAX_SIZE || meta.size > 400 * 1024) {
    const resized = await resizeImageWithCanvas(
      srcPath,
      meta.width,
      meta.height,
      config.DISPLAY_MAX_SIZE,
      0.82
    );
    if (resized) {
      uploadPath = resized.path;
      createdTemps.push(resized.path);
    }
  }

  return {
    path: uploadPath,
    cleanup: () => cleanupTempFiles(createdTemps),
  };
}

module.exports = {
  getImageMeta,
  preparePhotoVariants,
  prepareFeedbackImage,
  cleanupTempFiles,
};
