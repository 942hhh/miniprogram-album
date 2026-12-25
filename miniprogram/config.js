/**
 * 家庭相册小程序全局配置
 * 仅需在开通「微信云开发」后，把下方的 CLOUD_ENV_ID 改成你的云环境 ID
 */
module.exports = {
  // 微信云开发环境 ID（在微信开发者工具 -> 云开发 -> 设置 中查看）
  // 留空时默认使用账号下的第一个云环境
  CLOUD_ENV_ID: 'cloud1-xxxxxxxxx',

  // 新版 PG 云开发存储桶名称（留空则兼容旧版默认存储）
  STORAGE_BUCKET: 'home-album',

  // 上传并发数（解决旧版串行上传慢的问题）
  UPLOAD_CONCURRENCY: 3,

  // 单张照片最大体积（20MB）
  MAX_FILE_SIZE: 20 * 1024 * 1024,

  // 缩略图最大边长（网格列表用，约 30-50KB）
  THUMB_MAX_SIZE: 400,

  // 展示图最大边长（详情页与预览用，约 120-250KB）
  DISPLAY_MAX_SIZE: 1200,

  // 省空间模式原图最大边长（约 300-500KB，大幅节省云存储容量）
  COMPACT_ORIGINAL_MAX_SIZE: 1920,
};
