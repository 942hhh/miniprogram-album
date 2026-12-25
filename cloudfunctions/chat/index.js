/**
 * 云函数：chat
 * 家庭智能助手「小智」：支持 DeepSeek Function Calling 全部 7 个工具与小程序自动跳页
 *
 * 环境变量配置（在微信开发者工具 -> 云开发 -> 云函数 -> chat -> 版本与配置 -> 环境变量中设置）：
 *   DEEPSEEK_API_KEY = 你的 DeepSeek API Key
 *
 * 注意：建议把 chat 云函数的「超时时间」调为 30 秒（默认 3 秒不够大模型回复）
 */
const cloud = require('wx-server-sdk');
const https = require('https');
const crypto = require('crypto');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

const membersCol = db.collection('members');
const albumsCol = db.collection('albums');
const photosCol = db.collection('photos');
const commentsCol = db.collection('comments');
const likesCol = db.collection('likes');
const chatCol = db.collection('chat_messages');

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'rename_album',
      description: "重命名一个相册。用户说'把xx相册改名为yy''重命名xx相册为yy'时调用。",
      parameters: {
        type: 'object',
        properties: {
          currentName: { type: 'string', description: '当前相册名称' },
          newName: { type: 'string', description: '新的相册名称' },
        },
        required: ['currentName', 'newName'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_albums',
      description: '获取家庭相册中所有的相册列表，包括相册名称、照片数量、创建时间',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_album',
      description: "根据相册名称打开对应相册，获取相册详情和照片列表。用户说'打开xx相册''看看xx''进入xx'时调用",
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '相册名称，支持模糊匹配' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_album',
      description: '创建一个新的家庭相册',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '相册名称，1-50个字符' },
          description: { type: 'string', description: '相册描述，可选' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_album',
      description: '删除一个相册及其所有照片。需要用户明确确认后才调用。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '要删除的相册名称' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_photos',
      description:
        "查询照片信息。可按上传者昵称或相册名称筛选。用于回答'xx上传了几张照片''一共有多少张照片''哪些人上传了照片'等统计类问题",
      parameters: {
        type: 'object',
        properties: {
          uploaderNickname: { type: 'string', description: "上传者的昵称，如'妈妈''爸爸'。不传则查全部" },
          albumName: { type: 'string', description: '相册名称。不传则查全部' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description:
        "搜索互联网获取实时或百科信息。用于回答关于照片中事物或百科的问题，如'图中是什么车''这是什么花''洛阳牡丹什么时候开'等。",
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词，用中文' },
        },
        required: ['query'],
      },
    },
  },
];

const SYSTEM_PROMPT = `你是"小智"，一个温馨的家庭助手。

⚠️ 铁律：关于本家庭相册的任何数据问题（照片数量、相册列表、谁上传了照片等等），你必须调用工具箱获取真实数据，绝对不允许编造、猜测或凭常识回答。你没有这个家庭的任何预知信息。

你可以使用以下工具：
- list_albums：查看所有相册
- open_album：打开指定相册（用户说"打开xx""看看xx""进入xx相册"时调用）
- create_album：创建新相册（用户说"新建xx相册""创建xx"时调用）
- delete_album：删除相册（危险操作，需要用户明确确认）
- rename_album：重命名相册（用户说"把xx改名为yy""重命名xx"时调用）
- query_photos：查询照片统计（用户问"xx上传了几张照片""谁上传了照片""一共有多少照片"时调用）
- search_web：上网搜索信息。当用户问照片中事物的详细信息或百科知识时，调用此工具搜索网络获取详细信息。

行为准则：
- 像家人一样自然对话，用简体中文，适当使用表情符号
- 用户提到相册操作时，直接调用工具执行，不要问"要不要帮你"
- 对于删除操作，必须先向用户确认后再调用工具
- 回答简洁，一般不超过300字

统计类问题处理：
- "谁上传了照片""哪些人传了""哪个相册最多"→调用query_photos()不带参数
- "xx上传了几张"→调用query_photos(uploaderNickname="xx")
- "一共有多少张照片"→调用query_photos()，回答total
- 查询结果为空时，友好告知"还没有照片哦～"

空数据指引：
- 没有相册时说"还没有创建相册哦，你可以对我说'新建一个相册'"
- 没有照片时说"这个相册还是空的，快去上传第一张照片吧！"`;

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

/**
 * 兼容所有 Node 版本的原生 HTTPS 请求封装
 */
function httpsRequest(urlString, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: options.method || 'GET',
        headers: options.headers || {},
        timeout: options.timeout || 22000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode || 0, text });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);

    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

async function callDeepSeek(messages, withTools, apiKey) {
  const payload = {
    model: 'deepseek-chat',
    messages,
    temperature: 0.7,
    max_tokens: 1000,
  };
  if (withTools) {
    payload.tools = TOOLS;
    payload.tool_choice = 'auto';
  }

  const body = JSON.stringify(payload);
  const res = await httpsRequest('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Authorization: `Bearer ${apiKey}`,
    },
    body,
    timeout: 22000,
  });

  if (res.status < 200 || res.status >= 300) {
    console.error('[chat] DeepSeek API error:', res.status, res.text);
    throw new Error(`AI 服务错误 (${res.status})`);
  }

  return JSON.parse(res.text);
}

/**
 * 查找相册（先精确匹配，再包含模糊匹配）
 */
async function findAlbumByName(searchName) {
  const keyword = String(searchName || '').trim();
  if (!keyword) return null;
  const all = await fetchAll(albumsCol.orderBy('updatedAt', 'desc'));
  const exact = all.find((a) => a.name === keyword);
  if (exact) return exact;
  return all.find((a) => a.name && a.name.toLowerCase().includes(keyword.toLowerCase())) || null;
}

async function deleteCloudFiles(fileIds) {
  const unique = Array.from(new Set(fileIds.filter((id) => id && id.startsWith('cloud://'))));
  for (let i = 0; i < unique.length; i += 50) {
    try {
      await cloud.deleteFile({ fileList: unique.slice(i, i + 50) });
    } catch (e) {
      // ignore
    }
  }
}

async function executeTool(name, args, memberId) {
  switch (name) {
    case 'list_albums': {
      const list = await fetchAll(albumsCol.orderBy('updatedAt', 'desc'));
      return {
        data: list.map((a) => ({
          id: a._id,
          name: a.name,
          photoCount: a.photoCount || 0,
          createdAt: a.createdAt,
        })),
      };
    }

    case 'open_album': {
      const searchName = String(args.name || '');
      const album = await findAlbumByName(searchName);
      if (!album) {
        return { data: { error: `未找到名为"${searchName}"的相册` } };
      }

      const photoRes = await photosCol
        .where({ albumId: album._id })
        .orderBy('createdAt', 'desc')
        .limit(20)
        .get();

      return {
        data: {
          id: album._id,
          name: album.name,
          description: album.description || '',
          photoCount: album.photoCount || 0,
          createdAt: album.createdAt,
          recentPhotoCount: (photoRes.data || []).length,
        },
        action: { type: 'navigate', url: `/pages/album/album?id=${album._id}` },
      };
    }

    case 'create_album': {
      const albumName = String(args.name || '').trim();
      if (!albumName || albumName.length > 50) {
        return { data: { error: '相册名称需要 1-50 个字符' } };
      }
      const id = genId();
      const now = new Date().toISOString();
      await albumsCol.add({
        data: {
          _id: id,
          name: albumName,
          description: String(args.description || '').trim(),
          coverFileId: '',
          createdBy: memberId || null,
          photoCount: 0,
          latestPhotoAt: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      return {
        data: { id, name: albumName, description: args.description || '', photoCount: 0 },
        action: { type: 'navigate', url: `/pages/album/album?id=${id}` },
      };
    }

    case 'delete_album': {
      const searchName = String(args.name || '');
      const album = await findAlbumByName(searchName);
      if (!album) {
        return { data: { error: `未找到名为"${searchName}"的相册` } };
      }

      const albumPhotos = await fetchAll(photosCol.where({ albumId: album._id }));
      const photoIds = albumPhotos.map((p) => p._id);
      const filesToDel = [];
      for (const p of albumPhotos) {
        if (p.originalFileId) filesToDel.push(p.originalFileId);
        if (p.displayFileId) filesToDel.push(p.displayFileId);
        if (p.thumbFileId) filesToDel.push(p.thumbFileId);
      }

      for (let i = 0; i < photoIds.length; i += 50) {
        const batch = photoIds.slice(i, i + 50);
        const relComments = await fetchAll(commentsCol.where({ photoId: _.in(batch) }));
        const cIds = relComments.map((c) => c._id);
        if (cIds.length > 0) {
          for (let j = 0; j < cIds.length; j += 50) {
            await likesCol.where({ commentId: _.in(cIds.slice(j, j + 50)) }).remove();
          }
        }
        await commentsCol.where({ photoId: _.in(batch) }).remove();
        await likesCol.where({ photoId: _.in(batch) }).remove();
        await photosCol.where({ _id: _.in(batch) }).remove();
      }
      await albumsCol.doc(album._id).remove();
      await deleteCloudFiles(filesToDel);

      return { data: { deleted: true, name: album.name } };
    }

    case 'rename_album': {
      const currentName = String(args.currentName || '').trim();
      const newName = String(args.newName || '').trim();
      if (!currentName || !newName) {
        return { data: { error: '当前名称和新名称不能为空' } };
      }
      if (newName.length > 50) {
        return { data: { error: '相册名称不能超过 50 个字符' } };
      }
      const album = await findAlbumByName(currentName);
      if (!album) {
        return { data: { error: `未找到名为"${currentName}"的相册` } };
      }
      await albumsCol.doc(album._id).update({
        data: { name: newName, updatedAt: new Date().toISOString() },
      });
      return { data: { renamed: true, oldName: album.name, newName } };
    }

    case 'query_photos': {
      const uploaderNickname = args.uploaderNickname ? String(args.uploaderNickname).trim() : '';
      const albumName = args.albumName ? String(args.albumName).trim() : '';

      const [allPhotos, allMembers, allAlbums] = await Promise.all([
        fetchAll(photosCol.orderBy('createdAt', 'desc')),
        fetchAll(membersCol),
        fetchAll(albumsCol),
      ]);

      let uploaderId = null;
      if (uploaderNickname) {
        const m = allMembers.find((item) => item.nickname === uploaderNickname);
        if (!m) {
          return { data: { error: `未找到昵称为"${uploaderNickname}"的成员` } };
        }
        uploaderId = m._id;
      }

      let albumId = null;
      if (albumName) {
        const a =
          allAlbums.find((item) => item.name === albumName) ||
          allAlbums.find((item) => item.name && item.name.includes(albumName));
        if (!a) {
          return { data: { error: `未找到名为"${albumName}"的相册` } };
        }
        albumId = a._id;
      }

      const memberMap = new Map();
      for (const m of allMembers) memberMap.set(m._id, m.nickname);
      const albumMap = new Map();
      for (const a of allAlbums) albumMap.set(a._id, a.name);

      const results = allPhotos.filter((p) => {
        if (uploaderId && p.uploadedBy !== uploaderId) return false;
        if (albumId && p.albumId !== albumId) return false;
        return true;
      });

      const byUploader = {};
      const byAlbum = {};
      const breakdown = {};

      for (const p of results) {
        const nick = (p.uploadedBy && memberMap.get(p.uploadedBy)) || '未知';
        const alb = (p.albumId && albumMap.get(p.albumId)) || '未知';
        byUploader[nick] = (byUploader[nick] || 0) + 1;
        byAlbum[alb] = (byAlbum[alb] || 0) + 1;
        if (!breakdown[nick]) breakdown[nick] = {};
        breakdown[nick][alb] = (breakdown[nick][alb] || 0) + 1;
      }

      return {
        data: {
          total: results.length,
          filter: {
            uploaderNickname: uploaderNickname || '全部',
            albumName: albumName || '全部',
          },
          byUploader,
          byAlbum,
          breakdown,
        },
      };
    }

    case 'search_web': {
      // 使用国内云函数可直连的 Bing 中国版提取搜索摘要（替代国内不可达的 DuckDuckGo）
      const query = String(args.query || '').trim();
      if (!query) return { data: { error: '搜索关键词不能为空' } };

      try {
        const searchUrl = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&ensearch=0`;
        const res = await httpsRequest(searchUrl, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept-Language': 'zh-CN,zh;q=0.9',
          },
          timeout: 6000,
        });

        if (res.status < 200 || res.status >= 400) {
          throw new Error(`HTTP ${res.status}`);
        }

        const snippets = [];
        // 提取 Bing 搜索结果摘要 <div class="b_caption"><p>...</p>
        const regex = /<div class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/gi;
        let match;
        while ((match = regex.exec(res.text)) !== null) {
          const text = match[1]
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"')
            .replace(/\s+/g, ' ')
            .trim();
          if (text.length > 12) snippets.push(text);
          if (snippets.length >= 5) break;
        }

        if (snippets.length === 0) {
          return {
            data: {
              query,
              results: '未提取到网页摘要，请根据你的知识回答。',
            },
          };
        }

        return {
          data: {
            query,
            results: snippets.map((s, idx) => `${idx + 1}. ${s}`).join('\n'),
            hint: '请基于以上搜索结果用中文简要总结回答用户。',
          },
        };
      } catch (err) {
        console.warn('[chat] search_web 失败:', err.message);
        return {
          data: {
            query,
            results: '网络搜索暂时不可用，请直接根据你的知识回答用户。',
          },
        };
      }
    }

    default:
      return { data: { error: `未知工具: ${name}` } };
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { action } = event || {};

  try {
    // 解析当前成员 ID
    let memberId = event.memberId ? String(event.memberId) : '';
    if (!memberId && OPENID) {
      const mRes = await membersCol.where({ openid: OPENID }).limit(1).get();
      if (mRes.data[0]) memberId = mRes.data[0]._id;
    }

    if (action === 'history') {
      if (!memberId) return { success: true, data: [] };
      const res = await chatCol
        .where({ memberId })
        .orderBy('createdAt', 'desc')
        .limit(50)
        .get();
      const list = (res.data || []).reverse();
      return { success: true, data: list };
    }

    if (action === 'send') {
      const message = String(event.message || '').trim();
      if (!message || !memberId) {
        return { success: false, error: '缺少必要参数' };
      }

      const apiKey = process.env.DEEPSEEK_API_KEY;
      if (!apiKey) {
        return {
          success: false,
          error: '小智还未配置 DeepSeek API Key，请在云开发控制台为 chat 云函数配置环境变量 DEEPSEEK_API_KEY',
        };
      }

      // 先取历史消息（最近 20 条），再存当前用户消息，避免重复拼接
      const histRes = await chatCol
        .where({ memberId })
        .orderBy('createdAt', 'desc')
        .limit(20)
        .get();
      const history = (histRes.data || []).reverse();

      const nowUser = new Date().toISOString();
      await chatCol.add({
        data: {
          _id: genId(),
          memberId,
          role: 'user',
          content: message,
          createdAt: nowUser,
        },
      });

      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        ...history.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user', content: message },
      ];

      let assistantContent = '抱歉，我暂时无法回答。';
      let navAction = null;

      const data1 = await callDeepSeek(messages, true, apiKey);
      const choice = data1.choices && data1.choices[0] && data1.choices[0].message;

      if (choice && choice.tool_calls && choice.tool_calls.length > 0) {
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: choice.tool_calls,
        });

        for (const tc of choice.tool_calls) {
          const fnName = tc.function.name;
          let fnArgs = {};
          try {
            fnArgs = JSON.parse(tc.function.arguments || '{}');
          } catch (e) {
            fnArgs = {};
          }

          const result = await executeTool(fnName, fnArgs, memberId);
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(result.data),
          });
          if (result.action) {
            navAction = result.action;
          }
        }

        const data2 = await callDeepSeek(messages, false, apiKey);
        assistantContent =
          (data2.choices && data2.choices[0] && data2.choices[0].message && data2.choices[0].message.content) ||
          assistantContent;
      } else if (choice && choice.content) {
        assistantContent = choice.content;
      }

      const replyId = genId();
      const replyTime = new Date().toISOString();
      await chatCol.add({
        data: {
          _id: replyId,
          memberId,
          role: 'assistant',
          content: assistantContent,
          createdAt: replyTime,
        },
      });

      return {
        success: true,
        data: {
          _id: replyId,
          role: 'assistant',
          content: assistantContent,
          createdAt: replyTime,
          action: navAction,
        },
      };
    }

    return { success: false, error: `未知操作: ${action}` };
  } catch (err) {
    console.error('[chat] 执行失败:', err);
    return { success: false, error: err.message || '小智开小差了，请稍后再试' };
  }
};
