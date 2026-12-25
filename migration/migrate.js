/**
 * 本地旧数据 -> 微信云开发 一键迁移脚本（兼容新版 PG 集合 + 多存储桶架构）
 *
 * 特点：
 * 1. 直接复用 wechat-photo-album 已安装的 better-sqlite3 和 sharp，无需额外 npm install
 * 2. 图片通过微信官方 /tcb/uploadfile 上传至指定存储桶（如 home-album/albums/...）
 * 3. 数据库通过 /tcb/invokecloudfunction 调用已部署的 initDb 云函数写入，100% 兼容新版 PG 集合环境
 * 4. 幂等支持断点续传（记录已上传文件和已写入文档，断网重跑不会重复导入）
 *
 * 用法：
 *   node migrate.js --dry-run   # 仅预检本地数据，不上传不写入
 *   node migrate.js             # 正式执行全量迁移
 */

const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const MIGRATION_DIR = __dirname;
const LEGACY_ROOT = path.resolve(MIGRATION_DIR, '..', '..', 'wechat-photo-album');
const LEGACY_DB_PATH = path.join(LEGACY_ROOT, 'data', 'album.db');
const LEGACY_UPLOADS_DIR = path.join(LEGACY_ROOT, 'data', 'uploads');
const CACHE_FILE = path.join(MIGRATION_DIR, '.migration-cache.json');
const DRY_RUN = process.argv.includes('--dry-run');

// 加载本地 .env 配置
function loadEnv() {
  const envPath = path.join(MIGRATION_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (!process.env[key]) process.env[key] = val;
  }
}

// 优先从旧项目 node_modules 加载 better-sqlite3 和 sharp
const legacyRequire = createRequire(path.join(LEGACY_ROOT, 'package.json'));
const Database = legacyRequire('better-sqlite3');
const sharp = legacyRequire('sharp');

// 读取/保存本地上传缓存（实现断点续传）
function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    }
  } catch (e) {
    // ignore
  }
  return { uploadedFiles: {} };
}

function saveCache(cache) {
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8');
}

/**
 * 微信云开发 HTTP API 客户端
 */
class WeChatCloudClient {
  constructor(appId, appSecret, envId) {
    this.appId = appId;
    this.appSecret = appSecret;
    this.envId = envId;
    this.token = '';
    this.tokenExpireAt = 0;
  }

  async getAccessToken() {
    if (this.token && Date.now() < this.tokenExpireAt) {
      return this.token;
    }
    const url =
      `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential` +
      `&appid=${encodeURIComponent(this.appId)}&secret=${encodeURIComponent(this.appSecret)}`;
    const res = await fetch(url);
    const json = await res.json();
    if (!json.access_token) {
      throw new Error(`获取微信 access_token 失败: ${JSON.stringify(json)}`);
    }
    this.token = json.access_token;
    this.tokenExpireAt = Date.now() + (json.expires_in - 300) * 1000;
    return this.token;
  }

  async postJson(apiPath, body) {
    const token = await this.getAccessToken();
    const res = await fetch(`https://api.weixin.qq.com${apiPath}?access_token=${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ env: this.envId, ...body }),
    });
    const json = await res.json();
    if (json.errcode && json.errcode !== 0) {
      throw new Error(`微信接口 ${apiPath} 失败 (${json.errcode}): ${json.errmsg}`);
    }
    return json;
  }

  /**
   * 通过官方 /tcb/invokecloudfunction 调用云函数（100% 兼容新版 PG 集合环境）
   */
  async callCloudFunction(name, payload = {}) {
    const token = await this.getAccessToken();
    const url =
      `https://api.weixin.qq.com/tcb/invokecloudfunction` +
      `?access_token=${encodeURIComponent(token)}` +
      `&env=${encodeURIComponent(this.envId)}` +
      `&name=${encodeURIComponent(name)}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (json.errcode && json.errcode !== 0) {
      throw new Error(`调用云函数 ${name} 失败 (${json.errcode}): ${json.errmsg}`);
    }

    let parsed = {};
    try {
      parsed = json.resp_data ? JSON.parse(json.resp_data) : {};
    } catch (e) {
      throw new Error(`解析云函数 ${name} 返回失败: ${json.resp_data}`);
    }

    if (parsed.success === false) {
      throw new Error(parsed.error || `云函数 ${name} 返回失败`);
    }
    return parsed.data;
  }

  async initAllCollections() {
    const data = await this.callCloudFunction('initDb', { action: 'initCollections' });
    const results = (data && data.results) || [];
    for (const r of results) {
      if (r.status === 'created') console.log(`  [+] 已创建集合: ${r.name}`);
      else if (r.status === 'exists') console.log(`  [=] 集合已存在: ${r.name}`);
      else console.log(`  [!] 集合 ${r.name}: ${r.detail || r.status}`);
    }
  }

  async getExistingIds(collectionName) {
    const data = await this.callCloudFunction('initDb', {
      action: 'getExistingIds',
      collection: collectionName,
    });
    return new Set((data && data.ids) || []);
  }

  async insertDocs(collectionName, docs) {
    if (docs.length === 0) return 0;
    let totalInserted = 0;
    for (let i = 0; i < docs.length; i += 20) {
      const batch = docs.slice(i, i + 20);
      const res = await this.callCloudFunction('initDb', {
        action: 'importBatch',
        collection: collectionName,
        docs: batch,
      });
      totalInserted += (res && res.inserted) || 0;
      if (res && res.errors && res.errors.length > 0) {
        console.warn(`  [警告] ${collectionName} 部分文档写入异常:`, res.errors[0]);
      }
    }
    return totalInserted;
  }

  async uploadBuffer(cloudPath, buffer, contentType = 'image/jpeg') {
    const meta = await this.postJson('/tcb/uploadfile', { path: cloudPath });

    const form = new FormData();
    form.append('key', cloudPath);
    form.append('Signature', meta.authorization);
    form.append('x-cos-security-token', meta.token);
    form.append('x-cos-meta-fileid', meta.cos_file_id);
    form.append('file', new Blob([buffer], { type: contentType }), path.basename(cloudPath));

    const uploadRes = await fetch(meta.url, {
      method: 'POST',
      body: form,
    });

    if (!uploadRes.ok) {
      const text = await uploadRes.text();
      throw new Error(`上传文件 ${cloudPath} 到 COS 失败 (${uploadRes.status}): ${text}`);
    }

    return meta.file_id;
  }
}

/**
 * 把旧 URL（如 /api/uploads/albums/xxx/originals/yyy.jpg）解析为本地绝对路径
 */
function resolveLocalUploadPath(urlPath) {
  if (!urlPath) return '';
  const rel = urlPath.replace(/^\/api\/uploads\//, '').replace(/^\//, '');
  return path.join(LEGACY_UPLOADS_DIR, ...rel.split('/'));
}

async function main() {
  loadEnv();

  console.log('=====================================================');
  console.log(` 家庭相册旧数据迁移工具 ${DRY_RUN ? '[预演模式 --dry-run]' : '[正式迁移]'}`);
  console.log('=====================================================');

  if (!fs.existsSync(LEGACY_DB_PATH)) {
    throw new Error(`未找到旧数据库文件: ${LEGACY_DB_PATH}`);
  }

  const db = new Database(LEGACY_DB_PATH, { readonly: true });

  const members = db.prepare('SELECT * FROM members').all();
  const albums = db.prepare('SELECT * FROM albums').all();
  const photos = db.prepare('SELECT * FROM photos ORDER BY created_at ASC').all();
  const comments = db.prepare('SELECT * FROM comments ORDER BY created_at ASC').all();
  const likes = db.prepare('SELECT * FROM likes ORDER BY created_at ASC').all();
  const chatMessages = db.prepare('SELECT * FROM chat_messages ORDER BY created_at ASC').all();

  console.log(`本地数据统计：`);
  console.log(`  - 家庭成员 (members):      ${members.length} 条`);
  console.log(`  - 相册 (albums):           ${albums.length} 个`);
  console.log(`  - 照片 (photos):           ${photos.length} 张`);
  console.log(`  - 评论与回复 (comments):   ${comments.length} 条`);
  console.log(`  - 点赞记录 (likes):        ${likes.length} 条`);
  console.log(`  - 小智聊天 (chat_messages): ${chatMessages.length} 条`);

  // 校验本地图片文件是否存在
  let missingFiles = 0;
  for (const p of photos) {
    const origPath = resolveLocalUploadPath(p.original_url);
    if (!fs.existsSync(origPath)) {
      console.warn(`  [警告] 缺失原图文件: ${origPath}`);
      missingFiles++;
    }
  }
  if (missingFiles > 0) {
    console.warn(`共有 ${missingFiles} 张照片原图缺失，迁移时将自动跳过缺失项。`);
  }

  if (DRY_RUN) {
    console.log('\n[预演完成] 本地数据库与照片文件校验完毕，未对云端做任何修改。');
    console.log('确认配置好 migration/.env 后，运行 `node migrate.js` 即可开始正式迁移。');
    return;
  }

  const appId = process.env.WX_APPID;
  const appSecret = process.env.WX_APPSECRET;
  const envId = process.env.CLOUD_ENV_ID;
  // 新版 PG 环境存储桶前缀，默认 home-album（如为旧版无桶环境可在 .env 中设为 STORAGE_BUCKET=）
  const storageBucket =
    process.env.STORAGE_BUCKET !== undefined ? process.env.STORAGE_BUCKET.trim() : 'home-album';
  const bucketPrefix = storageBucket ? `${storageBucket}/` : '';
  const compactOriginal = String(process.env.COMPACT_ORIGINAL || 'false').toLowerCase() === 'true';

  if (!appId || !appSecret || !envId || appId.includes('请填写') || envId.includes('请填写')) {
    throw new Error(
      '请先复制 migration/.env.example 为 migration/.env，并填入正确的 WX_APPID、WX_APPSECRET 和 CLOUD_ENV_ID'
    );
  }

  console.log(`\n目标云环境: ${envId}`);
  console.log(`目标存储桶: ${storageBucket || '(默认存储)'}`);

  const client = new WeChatCloudClient(appId, appSecret, envId);
  const cache = loadCache();

  // 1. 通过 initDb 云函数初始化 6 个云数据库集合
  console.log('\n[1/7] 通过 initDb 云函数初始化 6 个云数据库集合...');
  await client.initAllCollections();

  // 2. 迁移照片文件（自动补生成 400px 缩略图 + 1200px 展示图 + 原图）
  console.log('\n[2/7] 上传照片到微信云存储（自动生成 400px 缩略图 + 1200px 展示图）...');
  const photoFileMap = new Map();
  const thumbUrlToFileId = new Map();

  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    const origPath = resolveLocalUploadPath(p.original_url);
    if (!fs.existsSync(origPath)) {
      console.log(`  [${i + 1}/${photos.length}] 跳过缺失原图: ${p.id}`);
      continue;
    }

    const cacheKey = `${envId}:${storageBucket}:${p.id}`;
    if (cache.uploadedFiles[cacheKey]) {
      const cached = cache.uploadedFiles[cacheKey];
      photoFileMap.set(p.id, cached);
      if (p.thumbnail_url) thumbUrlToFileId.set(p.thumbnail_url, cached.thumbFileId);
      console.log(`  [${i + 1}/${photos.length}] 命中缓存跳过上传: ${p.id}`);
      continue;
    }

    console.log(`  [${i + 1}/${photos.length}] 处理并上传照片: ${p.id} ...`);
    const rawBuffer = fs.readFileSync(origPath);
    const meta = await sharp(rawBuffer).metadata();

    let originalBuffer = rawBuffer;
    let origExt = p.content_type === 'image/png' ? 'png' : 'jpg';
    let origContentType = p.content_type || 'image/jpeg';
    let finalWidth = meta.width || p.width || 0;
    let finalHeight = meta.height || p.height || 0;

    if (compactOriginal && Math.max(finalWidth, finalHeight) > 1920) {
      const resized = await sharp(rawBuffer)
        .rotate()
        .resize(1920, 1920, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 86 })
        .toBuffer({ resolveWithObject: true });
      originalBuffer = resized.data;
      finalWidth = resized.info.width;
      finalHeight = resized.info.height;
      origExt = 'jpg';
      origContentType = 'image/jpeg';
    }

    const displayBuffer = await sharp(rawBuffer)
      .rotate()
      .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer();

    const thumbBuffer = await sharp(rawBuffer)
      .rotate()
      .resize(400, 400, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78 })
      .toBuffer();

    const baseCloud = `${bucketPrefix}albums/${p.album_id}`;
    const [originalFileId, displayFileId, thumbFileId] = await Promise.all([
      client.uploadBuffer(`${baseCloud}/originals/${p.id}.${origExt}`, originalBuffer, origContentType),
      client.uploadBuffer(`${baseCloud}/display/${p.id}.jpg`, displayBuffer, 'image/jpeg'),
      client.uploadBuffer(`${baseCloud}/thumbnails/${p.id}.jpg`, thumbBuffer, 'image/jpeg'),
    ]);

    const uploadedInfo = {
      originalFileId,
      displayFileId,
      thumbFileId,
      width: finalWidth,
      height: finalHeight,
      fileSize: originalBuffer.length,
    };

    photoFileMap.set(p.id, uploadedInfo);
    if (p.thumbnail_url) thumbUrlToFileId.set(p.thumbnail_url, thumbFileId);
    cache.uploadedFiles[cacheKey] = uploadedInfo;
    saveCache(cache);
  }

  // 3. 迁移 members
  console.log('\n[3/7] 迁移家庭成员 (members)...');
  const existingMembers = await client.getExistingIds('members');
  const memberDocs = members
    .filter((m) => !existingMembers.has(m.id))
    .map((m) => ({
      _id: m.id,
      openid: '',
      nickname: m.nickname,
      avatarColor: m.avatar_color || 'stone',
      createdAt: m.created_at,
    }));
  const insMembers = await client.insertDocs('members', memberDocs);
  console.log(`  写入 ${insMembers} 条（跳过已存在 ${members.length - insMembers} 条）`);

  // 4. 迁移 albums
  console.log('\n[4/7] 迁移相册 (albums)...');
  const existingAlbums = await client.getExistingIds('albums');
  const albumDocs = albums
    .filter((a) => !existingAlbums.has(a.id))
    .map((a) => {
      let coverFileId = (a.cover_photo_url && thumbUrlToFileId.get(a.cover_photo_url)) || '';
      if (!coverFileId) {
        const firstPhoto = photos.find((p) => p.album_id === a.id && photoFileMap.has(p.id));
        if (firstPhoto) coverFileId = photoFileMap.get(firstPhoto.id).thumbFileId;
      }
      return {
        _id: a.id,
        name: a.name,
        description: a.description || '',
        coverFileId,
        createdBy: a.created_by || null,
        photoCount: a.photo_count || 0,
        latestPhotoAt: a.latest_photo_at || null,
        createdAt: a.created_at,
        updatedAt: a.updated_at || a.created_at,
      };
    });
  const insAlbums = await client.insertDocs('albums', albumDocs);
  console.log(`  写入 ${insAlbums} 条（跳过已存在 ${albums.length - insAlbums} 条）`);

  // 5. 迁移 photos
  console.log('\n[5/7] 迁移照片记录 (photos)...');
  const existingPhotos = await client.getExistingIds('photos');
  const photoDocs = photos
    .filter((p) => !existingPhotos.has(p.id) && photoFileMap.has(p.id))
    .map((p) => {
      const files = photoFileMap.get(p.id);
      return {
        _id: p.id,
        albumId: p.album_id,
        uploadedBy: p.uploaded_by || null,
        originalFileId: files.originalFileId,
        displayFileId: files.displayFileId,
        thumbFileId: files.thumbFileId,
        width: files.width,
        height: files.height,
        fileSize: files.fileSize,
        contentType: p.content_type || 'image/jpeg',
        description: p.description || '',
        likeCount: p.like_count || 0,
        commentCount: p.comment_count || 0,
        createdAt: p.created_at,
      };
    });
  const insPhotos = await client.insertDocs('photos', photoDocs);
  console.log(`  写入 ${insPhotos} 条（跳过已存在/缺失 ${photos.length - insPhotos} 条）`);

  // 6. 迁移 comments & likes
  console.log('\n[6/7] 迁移评论与点赞 (comments, likes)...');
  const existingComments = await client.getExistingIds('comments');
  const commentDocs = comments
    .filter((c) => !existingComments.has(c.id))
    .map((c) => ({
      _id: c.id,
      photoId: c.photo_id,
      memberId: c.member_id,
      parentId: c.parent_id || null,
      content: c.content,
      likeCount: c.like_count || 0,
      createdAt: c.created_at,
    }));
  const insComments = await client.insertDocs('comments', commentDocs);
  console.log(`  comments 写入 ${insComments} 条（跳过已存在 ${comments.length - insComments} 条）`);

  const existingLikes = await client.getExistingIds('likes');
  const likeDocs = likes
    .filter((l) => !existingLikes.has(l.id))
    .map((l) => ({
      _id: l.id,
      photoId: l.photo_id || null,
      commentId: l.comment_id || null,
      memberId: l.member_id,
      createdAt: l.created_at,
    }));
  const insLikes = await client.insertDocs('likes', likeDocs);
  console.log(`  likes 写入 ${insLikes} 条（跳过已存在 ${likes.length - insLikes} 条）`);

  // 7. 迁移 chat_messages
  console.log('\n[7/7] 迁移小智聊天记录 (chat_messages)...');
  const existingChats = await client.getExistingIds('chat_messages');
  const chatDocs = chatMessages
    .filter((m) => !existingChats.has(m.id))
    .map((m) => ({
      _id: m.id,
      memberId: m.member_id,
      role: m.role,
      content: m.content,
      createdAt: m.created_at,
    }));
  const insChats = await client.insertDocs('chat_messages', chatDocs);
  console.log(`  chat_messages 写入 ${insChats} 条（跳过已存在 ${chatMessages.length - insChats} 条）`);

  console.log('\n=====================================================');
  console.log(' 🎉 全部迁移完成！');
  console.log(' 提示：家人首次打开小程序输入原来的昵称，即可自动认领历史上传的照片和评论！');
  console.log('=====================================================');
}

main().catch((err) => {
  console.error('\n[迁移中断] 发生错误:', err.message);
  console.error('提示：请先确认已在微信开发者工具中将最新版 initDb 云函数「上传并部署：云端安装依赖」。');
  console.error('已上传的照片已保存在 .migration-cache.json，解决问题后直接重跑 node migrate.js 即可断点续传。');
  process.exit(1);
});
