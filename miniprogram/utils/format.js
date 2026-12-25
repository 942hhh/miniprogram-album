/**
 * 通用格式化与工具函数
 */

// 8 种柔和的家庭成员头像背景色（与原 H5 版本保持一致风格）
const AVATAR_COLORS = [
  '#f87171', // red-400
  '#60a5fa', // blue-400
  '#4ade80', // green-400
  '#facc15', // yellow-400
  '#c084fc', // purple-400
  '#f472b6', // pink-400
  '#2dd4bf', // teal-400
  '#fb923c', // orange-400
];

/**
 * 根据昵称首字符生成稳定头像颜色
 */
function getAvatarColor(nickname) {
  const name = (nickname || '家').trim();
  const code = name.charCodeAt(0) || 0;
  return AVATAR_COLORS[code % AVATAR_COLORS.length];
}

/**
 * 获取昵称首字（大写）
 */
function getAvatarChar(nickname) {
  const name = (nickname || '匿').trim();
  return name ? name[0].toUpperCase() : '匿';
}

/**
 * 格式化文件大小
 */
function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 格式化日期 YYYY/MM/DD
 */
function formatDateShort(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}/${m}/${day}`;
}

/**
 * 格式化日期时间 YYYY/MM/DD HH:mm
 */
function formatDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${y}/${m}/${day} ${h}:${min}`;
}

/**
 * 格式化时间 HH:mm（用于聊天消息气泡）
 */
function formatTimeHM(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${h}:${min}`;
}

/**
 * 生成随机 ID（用于客户端临时文件和图片文件名）
 */
function generateId() {
  const s4 = () =>
    Math.floor((1 + Math.random()) * 0x10000)
      .toString(16)
      .substring(1);
  return `${s4()}${s4()}-${s4()}-4${s4().slice(1)}-${s4()}-${s4()}${s4()}${s4()}`;
}

module.exports = {
  AVATAR_COLORS,
  getAvatarColor,
  getAvatarChar,
  formatFileSize,
  formatDateShort,
  formatDateTime,
  formatTimeHM,
  generateId,
};
