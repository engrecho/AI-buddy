import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import cookieParser from 'cookie-parser';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import multer from 'multer';
import sharp from 'sharp';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import {
  pool, TABLE_COLUMNS, JSON_COLUMNS, DATETIME_COLUMNS, BOOLEAN_COLUMNS, PUBLIC_TABLES
} from './db.js';
import {
  authMiddleware, optionalAuthMiddleware, generateToken,
  setAuthCookie, clearAuthCookie, registerUser, loginUser, getCurrentUser,
  updateUserProfile, changePassword,
  createApiKeyForUser, listApiKeysForUser, revokeApiKey, revealApiKey, getUserByApiKey,
  superAdminMiddleware, authOrApiKeyMiddleware,
  encryptVault, decryptVault, generateVaultToken, vaultAuthMiddleware
} from './auth.js';
import { parseShare, parseAndDownload, listOfflineFiles, resolveOfflinePath, redownload, deleteOfflineFiles, extractUrl, downloadFromParsedData } from './extract.js';
import { getUserSetting, updateUserSetting } from './user-settings.js';
import { fetchFeed, refreshSource, refreshAllSources, startRssScheduler } from './rss.js';
import { ensureVisitSharesTable, registerVisitSharing } from './visit-sharing.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '../.env') });

const app = express();
const PORT = process.env.PORT || 3000;

// ── CORS 配置 ───────────────────────────────────────────────
// 生产环境明确允许同源 + 常见本地开发地址
const CORS_ORIGIN = process.env.NODE_ENV === 'production'
  ? ['https://buddy.bajiaolu.cn', 'http://localhost:5173', 'http://127.0.0.1:5173']
  : true;
app.use(cors({
  origin: CORS_ORIGIN,
  credentials: true, // 允许发送 Cookie
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  maxAge: 86400, // 预检缓存 24 小时，减少 OPTIONS 请求
}));
// 显式处理 OPTIONS 预检，记录延迟
app.options('*', (req, res) => {
  res.sendStatus(204);
});
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());
registerVisitSharing(app, { pool, authMiddleware, transformRow });

// ── 头像静态服务（免鉴权，文件名含随机串不可枚举；低敏感资源） ──────────
const AVATARS_DIR = path.join(__dirname, '..', 'uploads', 'avatars');
fs.mkdirSync(AVATARS_DIR, { recursive: true });
app.use('/api/avatars', express.static(AVATARS_DIR, {
  maxAge: '7d',
  setHeaders: (res) => { res.setHeader('Cache-Control', 'public, max-age=604800'); },
}));

// ── 健康图片静态服务（药物照片、就诊附件等） ──────────────────────
const HEALTH_IMG_DIR = path.join(__dirname, '..', 'uploads', 'health');
const HEALTH_IMG_CACHE_DIR = path.join(HEALTH_IMG_DIR, '_cache');
fs.mkdirSync(HEALTH_IMG_DIR, { recursive: true });
fs.mkdirSync(HEALTH_IMG_CACHE_DIR, { recursive: true });
app.use('/api/health/images', express.static(HEALTH_IMG_DIR, {
  maxAge: '7d',
  setHeaders: (res) => { res.setHeader('Cache-Control', 'public, max-age=604800'); },
}));

// 动态缩略图路由：/api/health/thumb/:filename?w=300 — 用 sharp 实时压缩并缓存到 _cache/
app.get('/api/health/thumb/:filename', async (req, res) => {
  const { filename } = req.params;
  const width = Math.min(parseInt(req.query.w, 10) || 300, 800);
  const srcPath = path.join(HEALTH_IMG_DIR, filename);
  const cacheKey = `${width}_${filename.replace(/\.(jpe?g|png|webp|gif)$/i, '.webp')}`;
  const cachePath = path.join(HEALTH_IMG_CACHE_DIR, cacheKey);

  try {
    // 安全检查：防止路径穿越
    if (!fs.existsSync(srcPath) || filename.includes('..') || filename.includes('/')) {
      return res.status(404).send('Not found');
    }
    // 缓存命中直接返回
    if (fs.existsSync(cachePath)) {
      res.set('Content-Type', 'image/webp');
      res.set('Cache-Control', 'public, max-age=2592000');
      return res.sendFile(cachePath);
    }
    // 实时压缩（rotate() 按 EXIF 方向自动矫正，解决 iPhone 竖拍照片旋转 90° 问题）
    await sharp(srcPath)
      .rotate()
      .resize(width, null, { withoutEnlargement: true })
      .webp({ quality: 75 })
      .toFile(cachePath);
    res.set('Content-Type', 'image/webp');
    res.set('Cache-Control', 'public, max-age=2592000');
    return res.sendFile(cachePath);
  } catch (err) {
    console.error('thumb error:', err.message);
    return res.status(500).send('Error');
  }
});

// ── 头像上传 multer 配置 ──────────────────────────────────────────
const avatarUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, AVATARS_DIR),
    filename: (req, file, cb) => {
      const ext = (file.originalname.split('.').pop() || 'png').toLowerCase();
      const safeExt = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext) ? ext : 'png';
      const rand = crypto.randomBytes(8).toString('hex');
      cb(null, `${req.user.id}_${Date.now()}_${rand}.${safeExt}`);
    },
  }),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB
  fileFilter: (req, file, cb) => {
    const ok = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.mimetype);
    cb(ok ? null : new Error('仅支持 jpg/png/webp/gif 图片'), ok);
  },
});

// ── 健康图片上传 multer 配置（药物照片、就诊附件等，5MB） ──────────
const healthImgUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, HEALTH_IMG_DIR),
    filename: (req, file, cb) => {
      const ext = (file.originalname.split('.').pop() || 'jpg').toLowerCase();
      const safeExt = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext) ? ext : 'jpg';
      const rand = crypto.randomBytes(8).toString('hex');
      cb(null, `health_${req.user.id}_${Date.now()}_${rand}.${safeExt}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const ok = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.mimetype);
    cb(ok ? null : new Error('仅支持 jpg/png/webp/gif 图片'), ok);
  },
});

// ── 公开端点（不需要登录）──────────────────────────────────

// 健康检查
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ══════════════════════════════════════════════════════════════
// 社媒内容解析（抖音/B站/小红书/公众号等分享文本一键识别）
// ══════════════════════════════════════════════════════════════

// 仅解析（不下载）：返回 title / platform / cover_url / summary 等
app.post('/api/extract', authMiddleware, async (req, res) => {
  const input = (req.body?.input || req.body?.text || '').toString();
  if (!input) {
    return res.json({ data: null, error: { message: '缺少 input 字段' } });
  }
  try {
    const result = await parseShare(input);
    if (result.code !== 200) {
      return res.json({ data: result, error: { message: result.message || '解析失败' } });
    }
    return res.json({ data: result, error: null });
  } catch (err) {
    console.error('extract error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ── 已废弃：/api/extract/download 和 /api/extract/redownload ──
// 离线下载现在由 reading 的创建/更新接口自动处理：
//   - POST /api/v1/reading 传 is_offline=true → 创建后后台自动下载
//   - PATCH /api/reading/:id 传 is_offline=true → 开始离线下载
//   - PATCH /api/reading/:id 传 is_offline=false → 删除离线文件
//   - 不传 is_offline → 不处理离线状态
app.post('/api/extract/download', authMiddleware, async (req, res) => {
  return res.json({
    data: null,
    error: { message: '此接口已废弃，请直接在创建/更新阅读项时传 is_offline=true，由后端自动处理离线下载' }
  });
});

app.post('/api/extract/redownload', authMiddleware, async (req, res) => {
  return res.json({
    data: null,
    error: { message: '此接口已废弃，请通过 PATCH /api/reading/:id 传 is_offline=true 重新离线' }
  });
});

// ── 后台异步离线下载工具 ──────────────────────────────────
// 下载可能耗时较长（几十秒），创建/更新接口立即返回，后台异步执行。
// 下载成功后自动更新 is_offline=true 和 offline_path；失败则回滚。
function triggerOfflineDownloadAsync(userId, readingId, url, parsedData) {
  // fire-and-forget：不阻塞响应
  (async () => {
    try {
      console.log(`[offline] 开始后台下载: reading_id=${readingId}, url=${url?.slice(0, 80)}, has_parsed_data=${!!parsedData}`);
      let result;
      if (parsedData) {
        // 用传入的解析结果直接下载，不再重新解析（避免 IP 限流）
        result = await downloadFromParsedData(parsedData, url);
      } else {
        const input = String(url || '');
        if (!input) {
          console.error(`[offline] reading_id=${readingId} 无 url，跳过下载`);
          return;
        }
        result = await parseAndDownload(input);
      }
      if (result.code === 200 && result.offline_path) {
        await pool.query(
          'UPDATE reading_items SET is_offline = 1, offline_path = ? WHERE id = ? AND user_id = ?',
          [result.offline_path, readingId, userId]
        );
        console.log(`[offline] 下载成功: reading_id=${readingId}, offline_path=${result.offline_path}`);
      } else {
        console.error(`[offline] 下载失败: reading_id=${readingId}, message=${result.message}`);
        await pool.query(
          'UPDATE reading_items SET is_offline = 0, offline_path = NULL WHERE id = ? AND user_id = ?',
          [readingId, userId]
        );
      }
    } catch (err) {
      console.error(`[offline] 异常: reading_id=${readingId}, err=`, err);
      try {
        await pool.query(
          'UPDATE reading_items SET is_offline = 0, offline_path = NULL WHERE id = ? AND user_id = ?',
          [readingId, userId]
        );
      } catch (_) {}
    }
  })();
}

// 后台异步自动解析补全（不阻塞响应）
function triggerAutoParseAsync(userId, readingId, url) {
  (async () => {
    try {
      console.log(`[auto_parse] 后台开始解析: reading_id=${readingId}, url=${url?.slice(0, 80)}`);
      const parsed = await parseShare(url);
      if (parsed.code === 200) {
        const updates = {};
        if (parsed.title) updates.title = parsed.title;
        if (parsed.cover_url) updates.cover_url = parsed.cover_url;
        if (parsed.platform) updates.platform = parsed.platform;
        if (parsed.summary) updates.summary = parsed.summary;
        if (Object.keys(updates).length > 0) {
          const sets = Object.keys(updates).map(k => `${k} = ?`).join(', ');
          const vals = Object.values(updates);
          vals.push(readingId, userId);
          await pool.query(`UPDATE reading_items SET ${sets} WHERE id = ? AND user_id = ?`, vals);
          console.log(`[auto_parse] 解析完成并更新: reading_id=${readingId}, fields=${Object.keys(updates).join(',')}`);
        }
      } else {
        console.error(`[auto_parse] 解析失败: reading_id=${readingId}, code=${parsed.code}`);
      }
    } catch (err) {
      console.error(`[auto_parse] 异常: reading_id=${readingId}, err=`, err.message);
    }
  })();
}

// ── 从 parsed_data 提取元信息 ──────────────────────────────────
// 输入：用户传入的完整 API 返回格式 { code, data: { vid, host, displayTitle, videoItemVoList: [...] } }
// 输出：{ title, cover_url, platform, summary, has_video, has_markdown }
// 跟 parseShare 返回的字段对齐，方便复用
function extractMetaFromParsedData(parsed) {
  if (!parsed) return null;
  const data = parsed.data || {};
  const rawItems = data.videoItemVoList || parsed.items || [];

  // 标题
  let title = data.displayTitle || data.title || parsed.title || '';
  // 清洗 HTML（公众号标题可能带 span 标签）
  title = title
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      try { return String.fromCodePoint(Number(n)); } catch { return ''; }
    })
    .replace(/\s+/g, ' ').trim();

  // 封面
  let cover_url = null;
  for (const v of rawItems) {
    const qa = (v.qualityAlias || v.quality || '').toLowerCase();
    if (qa.includes('封面') || qa.includes('cover')) {
      cover_url = v.baseUrl;
      break;
    }
  }
  if (!cover_url) {
    for (const v of rawItems) {
      if (v.fileType === 'image') {
        cover_url = v.baseUrl;
        break;
      }
    }
  }

  // 平台
  const platform = (function normalizePlatform(host) {
    if (!host) return 'other';
    const h = String(host).toLowerCase();
    if (h.includes('douyin')) return 'douyin';
    if (h.includes('kuaishou') || h.includes('ksapp')) return 'kuaishou';
    if (h.includes('bilibili') || h === 'b23.tv' || h === 'bili2233.cn') return 'bilibili';
    if (h.includes('xiaohongshu') || h.includes('xhscdn') || h.includes('xhs')) return 'xiaohongshu';
    if (h.includes('weixin') || h.includes('mp.weixin') || h.includes('wechat') || h.includes('weixinpub')) return 'wechat';
    if (h.includes('youtube') || h.includes('youtu.be') || h.includes('yt')) return 'youtube';
    if (h.includes('tiktok')) return 'tiktok';
    if (h.includes('weibo')) return 'weibo';
    if (h.includes('ixigua')) return 'xigua';
    if (h.includes('zhihu')) return 'zhihu';
    return 'other';
  })(data.host || parsed.host || '');

  // markdown / summary
  let summary = '';
  let has_markdown = false;
  for (const v of rawItems) {
    const qa = (v.qualityAlias || v.quality || '').toLowerCase();
    if (v.fileType === 'video' && qa.includes('markdown')) {
      const t = String(v.baseUrl || '');
      const isRealMd = /(^|\n)#{1,6}\s|^!\[|]\(http/m.test(t);
      if (isRealMd) {
        has_markdown = true;
        summary = t.slice(0, 1000);
        break;
      }
    }
  }

  const has_video = rawItems.some(i =>
    i.fileType === 'video' && !/markdown/i.test(i.quality || i.qualityAlias || '')
  );

  return { title, cover_url, platform, summary, has_video, has_markdown };
}

// 列出某条 reading 的离线文件
app.get('/api/reading/:id/files', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 必须是数字' } });
  }
  try {
    const [rows] = await pool.query(
      'SELECT id, offline_path, is_offline FROM reading_items WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    const row = rows[0];
    if (!row) {
      return res.json({ data: null, error: { message: '记录不存在或无权限' } });
    }
    if (!row.is_offline || !row.offline_path) {
      return res.json({ data: { ok: true, dir: null, files: [], message: '该文章未离线' } });
    }
    const result = await listOfflineFiles(row.offline_path);
    if (!result.ok) {
      return res.json({ data: result, error: { message: result.message } });
    }
    return res.json({ data: result, error: null });
  } catch (err) {
    console.error('reading/files error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 重新解析某个阅读链接（单个 id 或批量 ids）。把 title/cover_url/platform/summary 用最新解析结果覆盖。
app.post('/api/reading/reparse', authMiddleware, async (req, res) => {
  const { id, ids } = req.body || {};
  let idList = [];
  if (ids !== undefined && ids !== null) {
    // 批量：接受 id 数组，或逗号分隔字符串
    const raw = Array.isArray(ids) ? ids : String(ids).split(',').map((s) => s.trim());
    idList = raw.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  } else if (id !== undefined && id !== null) {
    idList = [Number(id)];
  }
  idList = [...new Set(idList)];
  if (idList.length === 0) {
    return res.json({ data: null, error: { message: '缺少 id 或 ids 参数' } });
  }

  try {
    const results = [];
    const placeholders = idList.map(() => '?').join(',');
    const [rows] = await pool.query(
      `SELECT id, url FROM reading_items WHERE id IN (${placeholders}) AND user_id = ?`,
      [...idList, req.user.id]
    );
    const rowById = new Map(rows.map((r) => [r.id, r]));

    for (const rid of idList) {
      const row = rowById.get(rid);
      if (!row) {
        results.push({ id: rid, ok: false, message: '记录不存在或无权限' });
        continue;
      }
      if (!row.url || !String(row.url).trim()) {
        results.push({ id: rid, ok: false, message: '该阅读项没有链接，无法解析' });
        continue;
      }
      try {
        const parsed = await parseShare(row.url);
        if (parsed.code !== 200) {
          results.push({ id: rid, ok: false, message: parsed.message || '解析失败' });
          continue;
        }
        const updates = {};
        if (parsed.title) updates.title = parsed.title;
        if (parsed.cover_url) updates.cover_url = parsed.cover_url;
        if (parsed.platform) updates.platform = parsed.platform;
        if (parsed.summary) updates.summary = parsed.summary;
        if (Object.keys(updates).length > 0) {
          const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
          const vals = Object.values(updates);
          vals.push(rid, req.user.id);
          await pool.query(`UPDATE reading_items SET ${sets} WHERE id = ? AND user_id = ?`, vals);
          results.push({ id: rid, ok: true, updated: updates, message: '解析成功' });
        } else {
          results.push({ id: rid, ok: true, updated: {}, message: '解析成功（无可更新字段）' });
        }
      } catch (e) {
        results.push({ id: rid, ok: false, message: e.message });
      }
    }
    return res.json({ data: results, error: null });
  } catch (err) {
    console.error('reading/reparse error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 下载/预览某个离线文件（路径 /api/reading-files/:dirName/:fileName）
// 鉴权：必须能查到属于该用户，且 offline_path 等于 dirName
app.get('/api/reading-files/:dirName/:fileName', authMiddleware, async (req, res) => {
  const { dirName, fileName } = req.params;
  // dirName 形如 "<host>-<vid>-<标题>"，防穿越
  if (!dirName || !fileName || /[/\\]/.test(dirName) || /[/\\]/.test(fileName)) {
    return res.status(400).json({ data: null, error: { message: '非法路径' } });
  }
  try {
    // 查 user_id 关联的 reading_items，看是否存在 offline_path 包含 dirName
    const [rows] = await pool.query(
      'SELECT id, offline_path FROM reading_items WHERE user_id = ? AND is_offline = 1 AND offline_path LIKE ?',
      [req.user.id, `%${dirName}`]
    );
    if (rows.length === 0) {
      return res.status(404).json({ data: null, error: { message: '未找到对应离线目录' } });
    }
    // 找到匹配的 reading_item，用它真正的 offline_path 拼文件
    const matched = rows[0];
    const safePath = resolveOfflinePath(matched.offline_path);
    if (!safePath) {
      return res.status(400).json({ data: null, error: { message: '路径越界' } });
    }
    const filePath = path.join(safePath, fileName);
    // 再次校验 filePath 仍然在 safePath 内
    if (!filePath.startsWith(safePath + path.sep)) {
      return res.status(400).json({ data: null, error: { message: '非法文件路径' } });
    }
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ data: null, error: { message: '文件不存在' } });
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return res.status(400).json({ data: null, error: { message: '不是文件' } });
    }
    const wantDownload = req.query.download !== '0';
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Last-Modified', stat.mtime.toUTCString());
    if (wantDownload) {
      // 下载：Content-Disposition: attachment
      const encoded = encodeURIComponent(fileName);
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encoded}`);
    } else {
      // 预览：按 mime type 发送
      const ext = path.extname(fileName).toLowerCase();
      const mime = {
        '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
        '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
        '.gif': 'image/gif', '.webp': 'image/webp',
        '.md': 'text/markdown; charset=utf-8',
        '.json': 'application/json',
      }[ext] || 'application/octet-stream';
      res.setHeader('Content-Type', mime);
    }
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error('reading-files error:', err);
    res.status(500).json({ data: null, error: { message: err.message } });
  }
});

// 更新 reading_items（编辑用）
app.patch('/api/reading/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 必须是数字' } });
  }
  const body = req.body || {};
  // is_offline 三态：
  //   - 传 true  → 需要开启离线（触发下载）
  //   - 传 false → 需要关闭离线（删除离线文件）
  //   - 不传     → 不处理离线状态
  const offlineKey = Object.keys(body).includes('is_offline') ? 'is_offline' : (Object.keys(body).includes('isOffline') ? 'isOffline' : null);
  const wantOfflineTrue = offlineKey && (body[offlineKey] === true || body[offlineKey] === 1 || body[offlineKey] === 'true');
  const wantOfflineFalse = offlineKey && (body[offlineKey] === false || body[offlineKey] === 0 || body[offlineKey] === 'false');

  const ALLOWED_FIELDS = [
    'url', 'title', 'summary', 'cover_url', 'platform',
    'category', 'is_read', 'is_starred', 'is_offline', 'offline_path',
    'tags',
  ];
  const updates = {};
  for (const [k, v] of Object.entries(body)) {
    if (ALLOWED_FIELDS.includes(k)) {
      // is_offline 特殊处理：true 时先置 false（后台下载完再更新），false 时同步删文件
      if (k === 'is_offline' || k === 'isOffline') {
        if (wantOfflineTrue) {
          updates.is_offline = false;
          updates.offline_path = null;
        } else if (wantOfflineFalse) {
          updates.is_offline = false;
          updates.offline_path = null;
        } else {
          continue; // 不传或非法值，不更新
        }
      } else {
        updates[k] = v;
      }
    }
  }
  // 先查出当前记录（需要 url 用于下载，需要 offline_path 用于删除）
  const [rows] = await pool.query(
    'SELECT id, url, offline_path, is_offline FROM reading_items WHERE id = ? AND user_id = ?',
    [id, req.user.id]
  );
  const current = rows[0];
  if (!current) {
    return res.json({ data: null, error: { message: '记录不存在或无权限' } });
  }
  try {
    if (Object.keys(updates).length > 0) {
      const setClause = Object.keys(updates).map((c) => `\`${c}\` = ?`).join(', ');
      const preparedValues = Object.keys(updates).map((c) => prepareValue('reading_items', c, updates[c]));
      const sql = `UPDATE reading_items SET ${setClause} WHERE id = ? AND user_id = ?`;
      await pool.query(sql, [...preparedValues, id, req.user.id]);
    }
    // 返回成功
    res.json({ data: { success: true, is_offline: wantOfflineTrue ? true : (wantOfflineFalse ? false : !!current.is_offline) }, error: null });
    // 后台异步处理离线操作
    if (wantOfflineTrue) {
      // 开启离线：触发后台下载
      triggerOfflineDownloadAsync(req.user.id, id, body.url || current.url);
    } else if (wantOfflineFalse && current.offline_path) {
      // 关闭离线：删除本地文件（同步即可，很快）
      const del = deleteOfflineFiles(current.offline_path);
      if (!del.ok) {
        console.error(`[offline] 删除失败: reading_id=${id}, err=${del.message}`);
      } else {
        console.log(`[offline] 已删除离线文件: reading_id=${id}, path=${current.offline_path}`);
      }
    }
  } catch (err) {
    console.error('reading PATCH error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ── 用户设置(当前主要是离线保存地址)───────────────────────

app.get('/api/user-settings', authMiddleware, async (req, res) => {
  try {
    const settings = await getUserSetting(req.user.id);
    return res.json({ data: settings, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

app.put('/api/user-settings', authMiddleware, async (req, res) => {
  try {
    const settings = await updateUserSetting(req.user.id, req.body || {});
    return res.json({ data: settings, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ══════════════════════════════════════════════════════════════════════
// RSS 订阅阅读
// - GET    /api/rss/sources           列出当前用户的订阅源
// - POST   /api/rss/sources           新建订阅源（创建后立即后台抓取一次）
// - PATCH  /api/rss/sources/:id       更新订阅源（name/url/color/description）
// - DELETE /api/rss/sources/:id       删除订阅源（级联删除文章）
// - POST   /api/rss/sources/:id/refresh 手动触发抓取
// - GET    /api/rss/articles          列出文章（支持 source_id/is_read/is_starred/q 过滤，published_at|created_at 排序）
// - GET    /api/rss/articles/grouped   按订阅源分组返回
// - PATCH  /api/rss/articles/:id       更新文章（is_read/is_starred）
// - DELETE /api/rss/articles/:id       删除文章
// ══════════════════════════════════════════════════════════════════════

// 列出订阅源
app.get('/api/rss/sources', authMiddleware, async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT id, user_id, name, url, description, site_url, color,
              last_fetched_at, last_status, last_error, article_count,
              created_at, updated_at
       FROM rss_sources
       WHERE user_id = ?
       ORDER BY created_at ASC`,
      [req.user.id]
    );
    return res.json({ data: rows.map(r => transformRow('rss_sources', r)), error: null });
  } catch (err) {
    console.error('rss/sources GET error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 新建订阅源
app.post('/api/rss/sources', authMiddleware, async (req, res) => {
  const { url, name, color, description } = req.body || {};
  if (!url || typeof url !== 'string') {
    return res.json({ data: null, error: { message: '缺少 url' } });
  }
  // 简单 URL 校验
  try { new URL(url); } catch { return res.json({ data: null, error: { message: 'url 不合法' } }); }
  try {
    // 先创建（status=pending），随后后台抓取
    const [result] = await pool.query(
      `INSERT INTO rss_sources (user_id, name, url, color, description, last_status)
       VALUES (?, ?, ?, ?, ?, 'pending')`,
      [req.user.id, (name || '').slice(0, 255) || '', url, color || '#6b7280', (description || '').slice(0, 65535) || null]
    );
    const sourceId = result.insertId;
    const [rows] = await pool.query(
      `SELECT id, user_id, name, url, description, site_url, color,
              last_fetched_at, last_status, last_error, article_count,
              created_at, updated_at
       FROM rss_sources WHERE id = ?`,
      [sourceId]
    );
    const source = rows[0];
    // 立即返回，后台抓取
    refreshSource({ id: sourceId, user_id: req.user.id, name: source.name, url: source.url }).catch(() => {});
    return res.json({ data: transformRow('rss_sources', source), error: null });
  } catch (err) {
    console.error('rss/sources POST error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 更新订阅源
app.patch('/api/rss/sources/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 不合法' } });
  }
  const body = req.body || {};
  const ALLOWED = ['name', 'url', 'color', 'description'];
  const sets = [];
  const params = [];
  for (const k of ALLOWED) {
    if (Object.prototype.hasOwnProperty.call(body, k)) {
      if (k === 'url') {
        try { new URL(body.url); } catch { return res.json({ data: null, error: { message: 'url 不合法' } }); }
      }
      sets.push(`\`${k}\` = ?`);
      params.push(body[k]);
    }
  }
  // 如果 url 改了，触发重新抓取
  const urlChanged = Object.prototype.hasOwnProperty.call(body, 'url');
  try {
    const [rows] = await pool.query('SELECT id, user_id, name, url FROM rss_sources WHERE id = ? AND user_id = ?', [id, req.user.id]);
    if (rows.length === 0) {
      return res.json({ data: null, error: { message: '订阅源不存在或无权限' } });
    }
    if (sets.length > 0) {
      sets.push('`updated_at` = CURRENT_TIMESTAMP');
      params.push(id, req.user.id);
      await pool.query(`UPDATE rss_sources SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, params);
    }
    const [updated] = await pool.query(
      `SELECT id, user_id, name, url, description, site_url, color,
              last_fetched_at, last_status, last_error, article_count,
              created_at, updated_at
       FROM rss_sources WHERE id = ?`,
      [id]
    );
    // url 变了：触发抓取（用新 url）
    if (urlChanged) {
      const newUrl = body.url;
      refreshSource({ id, user_id: req.user.id, name: updated[0].name, url: newUrl }).catch(() => {});
    }
    return res.json({ data: transformRow('rss_sources', updated[0]), error: null });
  } catch (err) {
    console.error('rss/sources PATCH error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 删除订阅源（级联删除文章）
app.delete('/api/rss/sources/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 不合法' } });
  }
  try {
    const [result] = await pool.query('DELETE FROM rss_sources WHERE id = ? AND user_id = ?', [id, req.user.id]);
    if (result.affectedRows === 0) {
      return res.json({ data: null, error: { message: '订阅源不存在或无权限' } });
    }
    // 文章由外键 ON DELETE CASCADE 自动删除
    return res.json({ data: { success: true }, error: null });
  } catch (err) {
    console.error('rss/sources DELETE error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 手动触发抓取
app.post('/api/rss/sources/:id/refresh', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 不合法' } });
  }
  try {
    const [rows] = await pool.query(
      'SELECT id, user_id, name, url FROM rss_sources WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    if (rows.length === 0) {
      return res.json({ data: null, error: { message: '订阅源不存在或无权限' } });
    }
    const src = rows[0];
    // 异步触发，立即返回（前端轮询）
    refreshSource(src).catch(() => {});
    return res.json({ data: { success: true, message: '已在后台开始抓取' }, error: null });
  } catch (err) {
    console.error('rss/sources/refresh error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 列出文章
// query: source_id, is_read, is_starred, q, order=published_at|created_at, dir=desc|asc, limit, offset
app.get('/api/rss/articles', authMiddleware, async (req, res) => {
  try {
    const { source_id, is_read, is_starred, q } = req.query;
    const orderCol = (req.query.order === 'created_at') ? 'created_at' : 'published_at';
    const dir = (req.query.dir === 'asc') ? 'ASC' : 'DESC';
    const limit = Math.min(parseInt(req.query.limit || '100', 10) || 100, 500);
    const offset = Math.max(parseInt(req.query.offset || '0', 10) || 0, 0);

    const where = ['a.user_id = ?'];
    const params = [req.user.id];
    if (source_id) {
      where.push('a.source_id = ?');
      params.push(parseInt(source_id, 10));
    }
    if (is_read === 'true' || is_read === '1') where.push('a.is_read = 1');
    else if (is_read === 'false' || is_read === '0') where.push('a.is_read = 0');
    if (is_starred === 'true' || is_starred === '1') where.push('a.is_starred = 1');

    if (q) {
      where.push('(a.title LIKE ? OR a.summary LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }

    const sql = `
      SELECT a.id, a.user_id, a.source_id, a.guid, a.url, a.title, a.summary,
             a.cover_url, a.author, a.categories, a.published_at, a.is_read, a.is_starred,
             a.created_at, a.updated_at,
             s.name AS source_name, s.color AS source_color
      FROM rss_articles a
      LEFT JOIN rss_sources s ON s.id = a.source_id
      WHERE ${where.join(' AND ')}
      ORDER BY a.${orderCol} IS NULL ${dir === 'DESC' ? 'DESC' : 'ASC'}, a.${orderCol} ${dir}, a.id ${dir}
      LIMIT ? OFFSET ?
    `;
    params.push(limit, offset);

    const [rows] = await pool.query(sql, params);
    const data = rows.map(r => {
      const { source_name, source_color, ...rest } = r;
      const transformed = transformRow('rss_articles', rest);
      return { ...transformed, source_name, source_color };
    });
    return res.json({ data, error: null });
  } catch (err) {
    console.error('rss/articles GET error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 按订阅源分组返回
app.get('/api/rss/articles/grouped', authMiddleware, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit || '20', 10) || 20, 100);
    const isReadFilter = req.query.is_read;
    const isStarredFilter = req.query.is_starred;

    // 先拉所有订阅源（按 created_at 升序，保持用户添加顺序）
    const [sources] = await pool.query(
      `SELECT id, name, color, site_url, article_count, last_fetched_at, last_status
       FROM rss_sources WHERE user_id = ? ORDER BY created_at ASC`,
      [req.user.id]
    );

    // 每个源取最新 N 条
    const where = ['a.user_id = ?'];
    const params = [req.user.id];
    if (isReadFilter === 'false' || isReadFilter === '0') {
      where.push('a.is_read = 0');
    } else if (isReadFilter === 'true' || isReadFilter === '1') {
      where.push('a.is_read = 1');
    }
    if (isStarredFilter === 'true' || isStarredFilter === '1') {
      where.push('a.is_starred = 1');
    }
    const sql = `
      SELECT a.id, a.source_id, a.url, a.title, a.summary, a.cover_url, a.author,
             a.categories, a.published_at, a.is_read, a.is_starred, a.created_at
      FROM rss_articles a
      WHERE ${where.join(' AND ')}
      ORDER BY a.published_at IS NULL DESC, a.published_at DESC, a.id DESC
      LIMIT 1000
    `;
    const [articles] = await pool.query(sql, params);

    // 按 source_id 分组
    const groupMap = new Map();
    for (const a of articles) {
      if (!groupMap.has(a.source_id)) groupMap.set(a.source_id, []);
      groupMap.get(a.source_id).push(transformRow('rss_articles', a));
    }

    const data = sources.map(s => ({
      source: { id: s.id, name: s.name, color: s.color, site_url: s.site_url, article_count: s.article_count, last_fetched_at: s.last_fetched_at, last_status: s.last_status },
      articles: (groupMap.get(s.id) || []).slice(0, limit),
    }));
    return res.json({ data, error: null });
  } catch (err) {
    console.error('rss/articles/grouped error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 更新文章
app.patch('/api/rss/articles/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 不合法' } });
  }
  const body = req.body || {};
  const sets = [];
  const params = [];
  if (Object.prototype.hasOwnProperty.call(body, 'is_read')) {
    sets.push('`is_read` = ?');
    params.push(body.is_read ? 1 : 0);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'is_starred')) {
    sets.push('`is_starred` = ?');
    params.push(body.is_starred ? 1 : 0);
  }
  if (sets.length === 0) {
    return res.json({ data: null, error: { message: '没有可更新字段' } });
  }
  try {
    const [result] = await pool.query(
      `UPDATE rss_articles SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?`,
      [...params, id, req.user.id]
    );
    if (result.affectedRows === 0) {
      return res.json({ data: null, error: { message: '文章不存在或无权限' } });
    }
    return res.json({ data: { success: true }, error: null });
  } catch (err) {
    console.error('rss/articles PATCH error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 删除文章
app.delete('/api/rss/articles/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 不合法' } });
  }
  try {
    // 先取出 source_id 用于更新计数
    const [rows] = await pool.query(
      'SELECT source_id FROM rss_articles WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    if (rows.length === 0) {
      return res.json({ data: null, error: { message: '文章不存在或无权限' } });
    }
    const sourceId = rows[0].source_id;
    await pool.query('DELETE FROM rss_articles WHERE id = ? AND user_id = ?', [id, req.user.id]);
    // 重新统计源的文章数
    await pool.query(
      'UPDATE rss_sources SET article_count = (SELECT COUNT(*) FROM rss_articles WHERE source_id = ?) WHERE id = ?',
      [sourceId, sourceId]
    ).catch(() => {});
    return res.json({ data: { success: true }, error: null });
  } catch (err) {
    console.error('rss/articles DELETE error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 预览 RSS 源（不落库，用于添加前确认源可用并预读源信息）
app.post('/api/rss/preview', authMiddleware, async (req, res) => {
  const { url } = req.body || {};
  if (!url) {
    return res.json({ data: null, error: { message: '缺少 url' } });
  }
  try { new URL(url); } catch { return res.json({ data: null, error: { message: 'url 不合法' } }); }
  try {
    const feed = await fetchFeed(url);
    return res.json({
      data: {
        title: feed.title,
        link: feed.link,
        description: feed.description,
        sample_count: feed.items.length,
        sample_items: feed.items.slice(0, 3).map(it => ({ title: it.title, link: it.link, published_at: it.published_at })),
      },
      error: null,
    });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ── 认证路由 ────────────────────────────────────────────────

// 注册
app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, password, nickname } = req.body;
    const user = await registerUser({ username, password, nickname });
    const token = generateToken(user);
    setAuthCookie(res, token);
    return res.json({
      data: { user, token },
      error: null,
    });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ══════════════════════════════════════════════════════════════
// API Key 管理（用户在网页上创建，供外部工具使用）
// ══════════════════════════════════════════════════════════════

// 创建新的 API Key
app.post('/api/auth/api-keys', authMiddleware, async (req, res) => {
  try {
    const { name, expires_in_days } = req.body;
    const result = await createApiKeyForUser(req.user.id, {
      name: name || 'Default',
      expiresInDays: expires_in_days,
    });
    return res.json({ data: result, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 列出当前用户的所有 API Key
app.get('/api/auth/api-keys', authMiddleware, async (req, res) => {
  try {
    const keys = await listApiKeysForUser(req.user.id);
    return res.json({ data: keys, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 撤销 API Key
app.delete('/api/auth/api-keys/:id', authMiddleware, async (req, res) => {
  try {
    const success = await revokeApiKey(req.user.id, parseInt(req.params.id, 10));
    return res.json({ data: { success }, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 反查 API Key 明文（仅新建格式可反查，旧格式 is_legacy 提示重建）
app.get('/api/auth/api-keys/:id/reveal', authMiddleware, async (req, res) => {
  try {
    const result = await revealApiKey(req.user.id, parseInt(req.params.id, 10));
    if (!result.ok) {
      return res.json({ data: null, error: { message: result.message, code: result.code } });
    }
    return res.json({ data: { api_key: result.api_key, key_prefix: result.key_prefix }, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 登录
app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.json({ data: null, error: { message: '请输入用户名和密码' } });
    }
    const user = await loginUser({ username, password });
    const token = generateToken(user);
    setAuthCookie(res, token);
    return res.json({
      data: { user, token },
      error: null,
    });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 登出
app.post('/api/auth/logout', (req, res) => {
  clearAuthCookie(res);
  return res.json({ data: { success: true }, error: null });
});

// 获取当前用户（需要登录）
app.get('/api/auth/me', authMiddleware, async (req, res) => {
  try {
    const user = await getCurrentUser(req.user.id);
    if (!user) {
      return res.json({ data: null, error: { message: '用户不存在' } });
    }
    return res.json({ data: user, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 更新用户资料（需要登录）
app.patch('/api/auth/profile', authMiddleware, async (req, res) => {
  try {
    const { nickname, avatar_url } = req.body;
    const user = await updateUserProfile(req.user.id, { nickname, avatar_url });
    return res.json({ data: user, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 上传头像（需要登录）—— 文件存 uploads/avatars/，avatar_url 存为 /api/avatars/<filename>
app.post('/api/auth/avatar', authMiddleware, (req, res, next) => {
  avatarUpload.single('avatar')(req, res, (err) => {
    if (err) return res.json({ data: null, error: { message: err.message || '上传失败' } });
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) return res.json({ data: null, error: { message: '未收到文件' } });
    const avatarUrl = `/api/avatars/${req.file.filename}`;
    const user = await updateUserProfile(req.user.id, { avatar_url: avatarUrl });
    return res.json({ data: { ...user, avatar_url: avatarUrl }, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 上传健康图片（药物照片、就诊附件等）—— 上传后用 sharp 压缩
app.post('/api/health/upload', authMiddleware, (req, res, next) => {
  healthImgUpload.single('file')(req, res, (err) => {
    if (err) return res.json({ data: null, error: { message: err.message || '上传失败' } });
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) return res.json({ data: null, error: { message: '未收到文件' } });
    // 用 sharp 压缩原图（max 1200px, webp quality 80），替换原文件
    // rotate() 按 EXIF 方向自动矫正后再压缩，否则 iPhone 竖拍照片会旋转 90°
    const originalPath = req.file.path;
    const compressedPath = originalPath.replace(/\.(jpe?g|png|webp|gif)$/i, '.webp');
    await sharp(originalPath)
      .rotate()
      .resize(1200, null, { withoutEnlargement: true })
      .webp({ quality: 80 })
      .toFile(compressedPath);
    // 删除原始大文件（如果扩展名不同）
    if (originalPath !== compressedPath) fs.unlinkSync(originalPath);
    const filename = path.basename(compressedPath);
    const url = `/api/health/images/${filename}`;
    return res.json({ data: { url, filename }, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 旋转健康图片 90°（修正历史上传方向错误的照片）
// 旋转后写入新文件名（旧缓存 URL 全部失效），同步更新数据库引用，删除旧文件与缩略图缓存
app.post('/api/health/rotate', authMiddleware, async (req, res) => {
  try {
    const { url } = req.body || {};
    const m = String(url || '').match(/\/api\/health\/images\/(.+)$/);
    if (!m) return res.json({ data: null, error: { message: '无效的图片地址' } });
    const filename = path.basename(m[1]);
    if (filename.includes('..') || filename.includes('/')) {
      return res.json({ data: null, error: { message: '无效的文件名' } });
    }
    const srcPath = path.join(HEALTH_IMG_DIR, filename);
    if (!fs.existsSync(srcPath)) {
      return res.json({ data: null, error: { message: '文件不存在' } });
    }
    const base = filename.replace(/\.[^.]+$/, '');
    const newFilename = `${base}_r${Date.now()}.webp`;
    const newPath = path.join(HEALTH_IMG_DIR, newFilename);
    await sharp(srcPath).rotate(90).toFile(newPath);
    fs.unlinkSync(srcPath);
    // 清理旧文件的缩略图缓存（缓存名格式：{width}_{base}.webp）
    if (fs.existsSync(HEALTH_IMG_CACHE_DIR)) {
      for (const f of fs.readdirSync(HEALTH_IMG_CACHE_DIR)) {
        if (f.includes(base)) fs.unlinkSync(path.join(HEALTH_IMG_CACHE_DIR, f));
      }
    }
    const oldUrl = `/api/health/images/${filename}`;
    const newUrl = `/api/health/images/${newFilename}`;
    // 同步数据库引用：药物照片 + 就诊附件（JSON 列做字符串替换）
    await pool.query(
      'UPDATE health_medications SET photo_url = ? WHERE user_id = ? AND photo_url = ?',
      [newUrl, req.user.id, oldUrl]
    );
    await pool.query(
      'UPDATE health_visits SET attachment_urls = REPLACE(CAST(attachment_urls AS CHAR), ?, ?) WHERE user_id = ? AND CAST(attachment_urls AS CHAR) LIKE ?',
      [oldUrl, newUrl, req.user.id, `%${filename}%`]
    );
    return res.json({ data: { url: newUrl }, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 修改密码（需要登录）
app.post('/api/auth/change-password', authMiddleware, async (req, res) => {
  try {
    const { old_password, new_password } = req.body;
    if (!old_password || !new_password) {
      return res.json({ data: null, error: { message: '请输入原密码和新密码' } });
    }
    const result = await changePassword(req.user.id, old_password, new_password);
    return res.json({ data: result, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ── 工具函数 ────────────────────────────────────────────────

const ALLOWED_TABLES = new Set(Object.keys(TABLE_COLUMNS));
const TABLES_WITH_USER_ID = new Set([
  'tasks', 'task_groups', 'task_members', 'task_tags', 'task_comments',
  'memos', 'task_notes', 'reading_items', 'quick_notes',
  'rss_sources', 'rss_articles',
  'health_profiles', 'health_visits', 'health_medications',
  'vault_items',
  'loans', 'loan_payments', 'health_insurances'
]);

function validateColumn(table, column) {
  return TABLE_COLUMNS[table]?.includes(column);
}

function escapeId(name) {
  return '`' + String(name).replace(/`/g, '``') + '`';
}

function isoToMysqlDatetime(value) {
  if (typeof value !== 'string') return value;
  const isoMatch = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(\.\d+)?Z?$/);
  if (isoMatch) return `${isoMatch[1]} ${isoMatch[2]}`;
  const dateOnlyMatch = value.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (dateOnlyMatch) return `${dateOnlyMatch[1]} 00:00:00`;
  return value;
}

// 纯日期型业务列（存的是「哪天」，无时分秒意义）：
// 读取时按服务器本地墙钟还原为 YYYY-MM-DD，不做 UTC 偏移，避免跨时区变成前一天。
const DATE_ONLY_COLUMNS = new Set([
  'birth_date', 'due_date', 'plan_date', 'visit_date', 'next_visit_date',
  'next_visit_date_end', 'start_date', 'end_date', 'effective_date',
  'expiry_date', 'paid_date', 'next_payment_date',
]);

function mysqlDatetimeToIso(value, column = '') {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) {
    // mysql2 默认把 DATE/DATETIME 解析成「服务器本地时间」的 Date
    if (DATE_ONLY_COLUMNS.has(column)) {
      const p = n => String(n).padStart(2, '0');
      return `${value.getFullYear()}-${p(value.getMonth() + 1)}-${p(value.getDate())}`;
    }
    return value.toISOString();
  }
  if (typeof value !== 'string') return value;
  const dtMatch = value.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?$/);
  if (dtMatch) return `${dtMatch[1]}T${dtMatch[2]}.000Z`;
  const dateOnlyMatch = value.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (dateOnlyMatch) return `${dateOnlyMatch[1]}T00:00:00.000Z`;
  return value;
}

function prepareValue(table, column, value) {
  if (value === undefined) return null;
  if (value === null) return null;
  if (BOOLEAN_COLUMNS[table]?.includes(column)) {
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number') return value ? 1 : 0;
  }
  if (DATETIME_COLUMNS[table]?.includes(column)) {
    return isoToMysqlDatetime(value);
  }
  if (JSON_COLUMNS[table]?.includes(column) && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return value;
}

function transformRow(table, row) {
  if (!row) return row;
  for (const col of (JSON_COLUMNS[table] || [])) {
    if (row[col] !== null && typeof row[col] === 'string') {
      try { row[col] = JSON.parse(row[col]); } catch {}
    }
  }
  for (const col of (DATETIME_COLUMNS[table] || [])) {
    if (row[col] !== null && row[col] !== undefined) {
      row[col] = mysqlDatetimeToIso(row[col], col);
    }
  }
  for (const col of (BOOLEAN_COLUMNS[table] || [])) {
    if (row[col] !== null && row[col] !== undefined) {
      row[col] = row[col] === 1 || row[col] === true;
    }
  }
  return row;
}

function parseFilters(filterArray, table, userId) {
  const conditions = [];
  const params = [];

  // 自动注入 user_id 过滤（仅对需要登录的表）
  if (TABLES_WITH_USER_ID.has(table) && userId != null) {
    conditions.push('`user_id` = ?');
    params.push(userId);
  }

  for (const f of filterArray) {
    const parts = f.split(':');
    if (parts.length < 3) continue;
    const type = parts[0];
    const column = parts[1];
    const valueStr = parts.slice(2).join(':');

    if (!validateColumn(table, column)) continue;
    // 禁止客户端覆盖 user_id 过滤
    if (column === 'user_id') continue;

    let value;
    try { value = JSON.parse(valueStr); } catch { value = valueStr; }

    const col = escapeId(column);
    switch (type) {
      case 'eq':
        if (value === null) conditions.push(`${col} IS NULL`);
        else if (typeof value === 'boolean') {
          conditions.push(`${col} = ?`);
          params.push(value ? 1 : 0);
        } else {
          conditions.push(`${col} = ?`);
          params.push(DATETIME_COLUMNS[table]?.includes(column) ? isoToMysqlDatetime(value) : value);
        }
        break;
      case 'neq':
        if (value === null) conditions.push(`${col} IS NOT NULL`);
        else { conditions.push(`${col} != ?`); params.push(value); }
        break;
      case 'is':
        if (value === null) conditions.push(`${col} IS NULL`);
        else if (value === true) conditions.push(`${col} = 1`);
        else if (value === false) conditions.push(`${col} = 0`);
        break;
      case 'in':
        if (Array.isArray(value) && value.length > 0) {
          conditions.push(`${col} IN (${value.map(() => '?').join(', ')})`);
          params.push(...value);
        }
        break;
      case 'gt':
        conditions.push(`${col} > ?`);
        params.push(DATETIME_COLUMNS[table]?.includes(column) ? isoToMysqlDatetime(value) : value);
        break;
      case 'gte':
        conditions.push(`${col} >= ?`);
        params.push(DATETIME_COLUMNS[table]?.includes(column) ? isoToMysqlDatetime(value) : value);
        break;
      case 'lt':
        conditions.push(`${col} < ?`);
        params.push(DATETIME_COLUMNS[table]?.includes(column) ? isoToMysqlDatetime(value) : value);
        break;
      case 'lte':
        conditions.push(`${col} <= ?`);
        params.push(DATETIME_COLUMNS[table]?.includes(column) ? isoToMysqlDatetime(value) : value);
        break;
      case 'like':
        conditions.push(`${col} LIKE ?`);
        params.push(value);
        break;
    }
  }

  return { conditions, params };
}

function parseOrder(orderArray, table) {
  const orderClauses = [];
  for (const o of orderArray) {
    const [column, direction] = o.split(':');
    if (!validateColumn(table, column)) continue;
    if (column === 'user_id') continue; // 禁止按 user_id 排序
    const dir = direction === 'desc' ? 'DESC' : 'ASC';
    orderClauses.push(`${escapeId(column)} ${dir}`);
  }
  return orderClauses;
}

function parseSelect(selectStr, table) {
  if (!selectStr || selectStr === '*') return '*';
  const columns = selectStr.split(',').map(c => c.trim()).filter(Boolean);
  const valid = columns.filter(c => validateColumn(table, c));
  if (valid.length === 0) return '*';
  return valid.map(c => escapeId(c)).join(', ');
}

// ── 通用 CRUD 中间件 ────────────────────────────────────────
// 业务表需要登录后才能访问
function requireAuthForBusinessTable(req, res, next) {
  const { table } = req.params;
  // users 表走专门路由，不在这里处理
  if (table === 'users') {
    return res.json({ data: null, error: { message: 'Forbidden' } });
  }
  if (PUBLIC_TABLES.has(table)) return next();
  if (TABLES_WITH_USER_ID.has(table)) return authMiddleware(req, res, next);
  return next();
}

// ════════════════════════════════════════════════════════════
// 部署状态查询接口（必须在通用 CRUD 路由之前注册）
// 读取 deploy/.last-deploy.json 返回最近一次部署执行情况
// ════════════════════════════════════════════════════════════

app.get('/api/deploy/status', authOrApiKeyMiddleware, superAdminMiddleware, async (req, res) => {
  const deployDir = path.join(__dirname, '..', 'deploy');
  const statusFile = path.join(deployDir, '.last-deploy.json');
  const onceLogDir = path.join(deployDir, 'once', '.logs');

  try {
    // 1. 最近一次部署状态
    let lastDeploy = null;
    try {
      lastDeploy = JSON.parse(fs.readFileSync(statusFile, 'utf-8'));
    } catch {}

    // 2. once 任务已执行记录
    const doneFile = path.join(deployDir, 'once', '.done');
    let doneTasks = [];
    try { doneTasks = fs.readFileSync(doneFile, 'utf-8').trim().split('\n').filter(Boolean); }
    catch {}

    // 3. once 任务目录下的所有脚本
    let pendingTasks = [];
    try {
      pendingTasks = fs.readdirSync(path.join(deployDir, 'once'))
        .filter(f => f.endsWith('.sh'))
        .map(f => ({
          name: f,
          executed: doneTasks.includes(f),
        }));
    } catch {}

    // 4. once 日志列表（按修改时间倒序）
    let onceLogs = [];
    try {
      onceLogs = fs.readdirSync(onceLogDir)
        .filter(f => f.endsWith('.log'))
        .map(f => {
          const stat = fs.statSync(path.join(onceLogDir, f));
          return { name: f.replace('.log', ''), size: stat.size, mtime: stat.mtime.toISOString() };
        })
        .sort((a, b) => new Date(b.mtime) - new Date(a.mtime))
        .slice(0, 10);
    } catch {}

    // 5. 历史部署记录（最近 10 份）
    const historyDir = path.join(deployDir, '.deploys');
    let history = [];
    try {
      history = fs.readdirSync(historyDir)
        .filter(f => f.endsWith('.json'))
        .map(f => {
          const stat = fs.statSync(path.join(historyDir, f));
          return { file: f, mtime: stat.mtime.toISOString() };
        })
        .sort((a, b) => new Date(b.mtime) - new Date(a.mtime))
        .slice(0, 10);
    } catch {}

    // 6. 实时 git HEAD
    let gitHead = null;
    try {
      const { execSync } = await import('child_process');
      const projectDir = path.join(__dirname, '..');
      gitHead = {
        commit: execSync('git rev-parse --short HEAD', { cwd: projectDir, encoding: 'utf-8' }).trim(),
        message: execSync('git log -1 --format=%s', { cwd: projectDir, encoding: 'utf-8' }).trim(),
        author: execSync('git log -1 --format=%an', { cwd: projectDir, encoding: 'utf-8' }).trim(),
        time: execSync('git log -1 --format=%ci', { cwd: projectDir, encoding: 'utf-8' }).trim(),
      };
    } catch {}

    return res.json({
      data: {
        last_deploy: lastDeploy,
        git_head: gitHead,
        once_tasks: pendingTasks,
        once_logs: onceLogs,
        history,
      },
      error: null,
    });
  } catch (err) {
    console.error('deploy/status error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 获取某个 once 任务的完整日志
app.get('/api/deploy/once-log/:name', authOrApiKeyMiddleware, superAdminMiddleware, async (req, res) => {
  const logFile = path.join(__dirname, '..', 'deploy', 'once', '.logs', `${req.params.name}.log`);
  // 防路径穿越
  if (!logFile.startsWith(path.join(__dirname, '..', 'deploy', 'once', '.logs'))) {
    return res.json({ data: null, error: { message: '非法路径' } });
  }
  try {
    if (!fs.existsSync(logFile)) {
      return res.json({ data: null, error: { message: '日志不存在' } });
    }
    const content = fs.readFileSync(logFile, 'utf-8');
    return res.json({ data: { name: req.params.name, content }, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 获取历史部署详情
app.get('/api/deploy/history/:file', authOrApiKeyMiddleware, superAdminMiddleware, async (req, res) => {
  const historyDir = path.join(__dirname, '..', 'deploy', '.deploys');
  const filePath = path.join(historyDir, req.params.file);
  // 防路径穿越：只允许 .json 文件名
  if (!/^[\w.-]+\.json$/.test(req.params.file) || !filePath.startsWith(historyDir)) {
    return res.json({ data: null, error: { message: '非法路径' } });
  }
  try {
    if (!fs.existsSync(filePath)) {
      return res.json({ data: null, error: { message: '历史记录不存在' } });
    }
    const content = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return res.json({ data: content, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});



app.post('/api/batch', authMiddleware, async (req, res) => {
  const t0 = Date.now();
  const queries = req.body?.queries || [];
  if (!Array.isArray(queries) || queries.length === 0) {
    return res.json({ data: null, error: { message: 'queries 必须是非空数组' } });
  }
  if (queries.length > 10) {
    return res.json({ data: null, error: { message: '单次最多 10 条查询' } });
  }
  try {
    const results = await Promise.all(
      queries.map(async (q, idx) => {
        const t1 = Date.now();
        const { table, select, filter, order, limit } = q;
        if (!ALLOWED_TABLES.has(table)) {
          return { error: `Table "${table}" not found` };
        }
        try {
          const filters = Array.isArray(filter) ? filter : filter ? [filter] : [];
          const orders = Array.isArray(order) ? order : order ? [order] : [];
          const userId = TABLES_WITH_USER_ID.has(table) ? req.user?.id : null;
          const { conditions, params } = parseFilters(filters, table, userId);
          const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
          const selectClause = parseSelect(select, table);
          const orderClauses = parseOrder(orders, table);
          const orderClause = orderClauses.length > 0 ? `ORDER BY ${orderClauses.join(', ')}` : '';
          const limitClause = limit ? `LIMIT ${parseInt(limit, 10)}` : '';
          const sql = `SELECT ${selectClause} FROM ${escapeId(table)} ${whereClause} ${orderClause} ${limitClause}`;
          const t2 = Date.now();
          const [rows] = await pool.query(sql, params);
          const t3 = Date.now();
          const mapped = rows.map(row => transformRow(table, row));
          const t4 = Date.now();
          console.log(`[batch][${idx}] ${table}: build=${t2 - t1}ms, query=${t3 - t2}ms, map=${t4 - t3}ms, rows=${rows.length}`);
          return { data: mapped };
        } catch (err) {
          return { error: err.message };
        }
      })
    );
    const total = Date.now() - t0;
    console.log(`[batch] total=${total}ms queries=${queries.length}`);
    return res.json({ data: results, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ════════════════════════════════════════════════════════════════════
// 密码保险箱（Vault）—— 加密存储敏感信息
// ════════════════════════════════════════════════════════════════════

// 解锁保险箱：用登录密码验证，签发 1 小时有效的 vault_token
app.post('/api/vault/unlock', authMiddleware, async (req, res) => {
  const { password } = req.body || {};
  if (!password) {
    return res.json({ data: null, error: { message: '请输入登录密码' } });
  }
  try {
    const [rows] = await pool.query(
      'SELECT password_hash FROM users WHERE id = ? LIMIT 1',
      [req.user.id]
    );
    if (rows.length === 0) {
      return res.json({ data: null, error: { message: '用户不存在' } });
    }
    const bcrypt = (await import('bcryptjs')).default;
    const valid = await bcrypt.compare(password, rows[0].password_hash);
    if (!valid) {
      return res.json({ data: null, error: { message: '密码错误' } });
    }
    const vaultToken = generateVaultToken(req.user);
    return res.json({
      data: { vault_token: vaultToken, expires_in: 3600 },
      error: null,
    });
  } catch (err) {
    console.error('vault unlock error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 列出保险箱条目（返回元数据，不含明文密码）
app.get('/api/vault/items', authMiddleware, async (req, res) => {
  try {
    const { category, keyword, is_active } = req.query;
    const conditions = ['user_id = ? AND deleted_at IS NULL'];
    const params = [req.user.id];
    if (category && category !== 'all') {
      conditions.push('category = ?');
      params.push(category);
    }
    if (is_active !== undefined && is_active !== 'all') {
      conditions.push('is_active = ?');
      params.push(is_active === 'true' ? 1 : 0);
    }
    if (keyword) {
      conditions.push('(title LIKE ? OR username LIKE ? OR phone LIKE ? OR email LIKE ?)');
      params.push(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`, `%${keyword}%`);
    }
    const sql = `SELECT id, category, title, username, phone, email, login_methods, url, is_active, tags, created_at, updated_at
                  FROM vault_items WHERE ${conditions.join(' AND ')}
                  ORDER BY updated_at DESC`;
    const [rows] = await pool.query(sql, params);
    return res.json({ data: rows, error: null });
  } catch (err) {
    console.error('vault list error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 获取单个条目明文（需 vault_token）
app.get('/api/vault/items/:id', authMiddleware, vaultAuthMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 无效' } });
  }
  try {
    const [rows] = await pool.query(
      'SELECT * FROM vault_items WHERE id = ? AND user_id = ? AND deleted_at IS NULL LIMIT 1',
      [id, req.user.id]
    );
    if (rows.length === 0) {
      return res.json({ data: null, error: { message: '条目不存在' } });
    }
    const item = rows[0];
    let secret = '';
    let notes = '';
    try { secret = decryptVault(item.cipher_secret); } catch (e) { secret = '[解密失败]'; }
    try { notes = item.cipher_notes ? decryptVault(item.cipher_notes) : ''; } catch (e) { notes = '[解密失败]'; }
    return res.json({
      data: {
        ...item,
        secret,
        notes,
        cipher_secret: undefined,
        cipher_notes: undefined,
      },
      error: null,
    });
  } catch (err) {
    console.error('vault get error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 创建条目（前端传明文，后端加密存储）
app.post('/api/vault/items', authMiddleware, async (req, res) => {
  const { category = 'password', title, username, phone, email, login_methods, secret, url, notes, tags, is_active = true } = req.body || {};
  if (!title) {
    return res.json({ data: null, error: { message: '标题不能为空' } });
  }
  if (!secret) {
    return res.json({ data: null, error: { message: '密码/密钥不能为空' } });
  }
  try {
    const cipherSecret = encryptVault(secret);
    const cipherNotes = notes ? encryptVault(notes) : null;
    const [result] = await pool.query(
      `INSERT INTO vault_items (user_id, category, title, username, phone, email, login_methods, cipher_secret, url, cipher_notes, is_active, tags)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, category, title, username || null, phone || null, email || null,
       JSON.stringify(login_methods || []), cipherSecret, url || null, cipherNotes, is_active ? 1 : 0, JSON.stringify(tags || [])]
    );
    return res.json({ data: { id: result.insertId }, error: null });
  } catch (err) {
    console.error('vault create error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 更新条目
app.patch('/api/vault/items/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 无效' } });
  }
  const { category, title, username, phone, email, login_methods, secret, url, notes, tags, is_active } = req.body || {};
  const updates = [];
  const params = [];
  if (category !== undefined) { updates.push('category = ?'); params.push(category); }
  if (title !== undefined) { updates.push('title = ?'); params.push(title); }
  if (username !== undefined) { updates.push('username = ?'); params.push(username); }
  if (phone !== undefined) { updates.push('phone = ?'); params.push(phone); }
  if (email !== undefined) { updates.push('email = ?'); params.push(email); }
  if (login_methods !== undefined) { updates.push('login_methods = ?'); params.push(JSON.stringify(login_methods || [])); }
  if (secret !== undefined) { updates.push('cipher_secret = ?'); params.push(encryptVault(secret)); }
  if (url !== undefined) { updates.push('url = ?'); params.push(url); }
  if (notes !== undefined) { updates.push('cipher_notes = ?'); params.push(notes ? encryptVault(notes) : null); }
  if (tags !== undefined) { updates.push('tags = ?'); params.push(JSON.stringify(tags || [])); }
  if (is_active !== undefined) { updates.push('is_active = ?'); params.push(is_active ? 1 : 0); }
  if (updates.length === 0) {
    return res.json({ data: null, error: { message: '没有需要更新的字段' } });
  }
  updates.push('updated_at = CURRENT_TIMESTAMP');
  params.push(id, req.user.id);
  try {
    const [result] = await pool.query(
      `UPDATE vault_items SET ${updates.join(', ')} WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      params
    );
    if (result.affectedRows === 0) {
      return res.json({ data: null, error: { message: '条目不存在或无权限' } });
    }
    return res.json({ data: { ok: true }, error: null });
  } catch (err) {
    console.error('vault update error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 软删除条目
app.delete('/api/vault/items/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 无效' } });
  }
  try {
    const [result] = await pool.query(
      'UPDATE vault_items SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    if (result.affectedRows === 0) {
      return res.json({ data: null, error: { message: '条目不存在或无权限' } });
    }
    return res.json({ data: { ok: true }, error: null });
  } catch (err) {
    console.error('vault delete error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ════════════════════════════════════════════════════════════════════
// 健康档案模块 —— 专用查询接口（基础 CRUD 走通用路由）
// ════════════════════════════════════════════════════════════════════

// 获取档案列表（含最近就诊 + 当前用药 + 下次就诊倒计时）
app.get('/api/health/profiles/with-stats', authMiddleware, async (req, res) => {
  try {
    const [profiles] = await pool.query(
      `SELECT * FROM health_profiles WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC`,
      [req.user.id]
    );
    for (const p of profiles) {
      const tp = transformRow('health_profiles', p);
      Object.assign(p, tp);
      // 最近一次就诊
      const [lastVisit] = await pool.query(
        `SELECT id, visit_date, hospital, diagnosis FROM health_visits
         WHERE profile_id = ? ORDER BY visit_date DESC LIMIT 1`,
        [p.id]
      );
      p.last_visit = lastVisit[0] ? transformRow('health_visits', lastVisit[0]) : null;
      // 下次就诊
      const [nextVisit] = await pool.query(
        `SELECT id, next_visit_date, hospital FROM health_visits
         WHERE profile_id = ? AND next_visit_date IS NOT NULL AND next_visit_date >= CURDATE()
         ORDER BY next_visit_date ASC LIMIT 1`,
        [p.id]
      );
      p.next_visit = nextVisit[0] ? transformRow('health_visits', nextVisit[0]) : null;
      // 当前用药数量
      const [[medCount]] = await pool.query(
        `SELECT COUNT(*) as count FROM health_medications
         WHERE profile_id = ? AND status = 'active'`,
        [p.id]
      );
      p.active_medication_count = medCount.count;
      // 就诊总次数
      const [[visitCount]] = await pool.query(
        `SELECT COUNT(*) as count FROM health_visits WHERE profile_id = ?`,
        [p.id]
      );
      p.visit_count = visitCount.count;
    }
    return res.json({ data: profiles, error: null });
  } catch (err) {
    console.error('health profiles stats error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 获取档案详情（含就诊记录 + 用药清单）
app.get('/api/health/profiles/:id/detail', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 无效' } });
  }
  try {
    const [profiles] = await pool.query(
      'SELECT * FROM health_profiles WHERE id = ? AND user_id = ? AND deleted_at IS NULL LIMIT 1',
      [id, req.user.id]
    );
    if (profiles.length === 0) {
      return res.json({ data: null, error: { message: '档案不存在' } });
    }
    const profile = transformRow('health_profiles', profiles[0]);
    const [visits] = await pool.query(
      `SELECT * FROM health_visits WHERE profile_id = ? ORDER BY visit_date DESC`,
      [id]
    );
    const [medications] = await pool.query(
      `SELECT * FROM health_medications WHERE profile_id = ? ORDER BY status DESC, created_at DESC`,
      [id]
    );
    // 药物与就诊是多对多（visit_medications 关联表）：
    // 一个药物可关联多个就诊记录，未关联任何就诊的归到顶层 medications
    const [links] = await pool.query(
      `SELECT vm.visit_id, vm.medication_id FROM visit_medications vm
       JOIN health_visits v ON v.id = vm.visit_id
       WHERE v.profile_id = ?`,
      [id]
    );
    const medVisitMap = {}; // medication_id -> [visit_id]
    const visitsMedMap = {}; // visit_id -> [medication]
    const medSet = new Set();
    for (const l of links) {
      (medVisitMap[l.medication_id] = medVisitMap[l.medication_id] || []).push(l.visit_id);
      medSet.add(l.medication_id);
    }
    for (const m of medications) {
      const tm = transformRow('health_medications', m);
      tm.visit_ids = medVisitMap[m.id] || [];
      for (const vid of tm.visit_ids) {
        (visitsMedMap[vid] = visitsMedMap[vid] || []).push(tm);
      }
    }
    const topMeds = medications
      .filter(m => !medSet.has(m.id))
      .map(m => {
        const tm = transformRow('health_medications', m);
        tm.visit_ids = [];
        return tm;
      });
    const visitsOut = visits.map(v => {
      const tv = transformRow('health_visits', v);
      tv.medications = visitsMedMap[v.id] || [];
      return tv;
    });
    return res.json({
      data: {
        ...profile,
        visits: visitsOut,
        medications: topMeds,
      },
      error: null,
    });
  } catch (err) {
    console.error('health profile detail error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ════════════════════════════════════════════════════════════
// 药物 ↔ 就诊记录 多对多关联管理（visit_medications）
// ════════════════════════════════════════════════════════════

// 校验 visit/medication 都属于当前用户，返回 [visit, medication]
async function loadVisitAndMed(userId, visitId, medId) {
  const [rows] = await pool.query(
    `SELECT v.id AS visit_id, m.id AS medication_id
     FROM health_visits v, health_medications m
     WHERE v.id = ? AND m.id = ?
       AND v.user_id = ? AND m.user_id = ?
       AND v.profile_id = m.profile_id`,
    [visitId, medId, userId, userId]
  );
  return rows.length > 0;
}

// 批量把已有药物加入就诊记录（就诊编辑弹窗"从药物库选择加入"）
// POST { visit_id, medication_ids: [1,2,3] }
app.post('/api/health/visit-medications', authMiddleware, async (req, res) => {
  try {
    const { visit_id, medication_ids } = req.body || {};
    const ids = (Array.isArray(medication_ids) ? medication_ids : [])
      .map(Number).filter(Number.isFinite);
    if (!Number.isFinite(Number(visit_id)) || ids.length === 0) {
      return res.json({ data: null, error: { message: '参数无效' } });
    }
    // 校验就诊记录归属
    const [visits] = await pool.query(
      'SELECT id, profile_id FROM health_visits WHERE id = ? AND user_id = ?', [visit_id, req.user.id]
    );
    if (visits.length === 0) return res.json({ data: null, error: { message: '就诊记录不存在' } });
    // 只允许加入本档案自己的药物
    const [valid] = await pool.query(
      `SELECT id FROM health_medications WHERE user_id = ? AND profile_id = ? AND id IN (?)`,
      [req.user.id, visits[0].profile_id, ids]
    );
    const validIds = valid.map(r => r.id);
    if (validIds.length === 0) return res.json({ data: null, error: { message: '药物不存在' } });
    const values = validIds.map(mid => `(${Number(visit_id)}, ${mid})`).join(', ');
    await pool.query(`INSERT IGNORE INTO visit_medications (visit_id, medication_id) VALUES ${values}`);
    return res.json({ data: { visit_id: Number(visit_id), medication_ids: validIds }, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 从就诊记录移除药物（仅解除关联，药物本身保留在药物库）
// DELETE /api/health/visit-medications?visit_id=1&medication_id=2
app.delete('/api/health/visit-medications', authMiddleware, async (req, res) => {
  try {
    const { visit_id, medication_id } = req.query;
    if (!visit_id || !medication_id) {
      return res.json({ data: null, error: { message: '参数无效' } });
    }
    const ok = await loadVisitAndMed(req.user.id, Number(visit_id), Number(medication_id));
    if (!ok) return res.json({ data: null, error: { message: '记录不存在' } });
    await pool.query(
      'DELETE FROM visit_medications WHERE visit_id = ? AND medication_id = ?',
      [Number(visit_id), Number(medication_id)]
    );
    return res.json({ data: { removed: true }, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 全量覆盖某药物的就诊关联（药物编辑弹窗"关联就诊记录"多选保存）
// POST { medication_id, visit_ids: [1,2,3] }
app.post('/api/health/medication-visits', authMiddleware, async (req, res) => {
  try {
    const { medication_id, visit_ids } = req.body || {};
    if (!Number.isFinite(Number(medication_id))) {
      return res.json({ data: null, error: { message: '参数无效' } });
    }
    const [meds] = await pool.query(
      'SELECT id, profile_id FROM health_medications WHERE id = ? AND user_id = ?',
      [medication_id, req.user.id]
    );
    if (meds.length === 0) return res.json({ data: null, error: { message: '药物不存在' } });
    const vids = (Array.isArray(visit_ids) ? visit_ids : [])
      .map(Number).filter(Number.isFinite);
    // 只允许关联本档案的就诊记录
    let finalIds = [];
    if (vids.length > 0) {
      const [valid] = await pool.query(
        'SELECT id FROM health_visits WHERE profile_id = ? AND user_id = ? AND id IN (?)',
        [meds[0].profile_id, req.user.id, vids]
      );
      finalIds = valid.map(r => r.id);
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM visit_medications WHERE medication_id = ?', [Number(medication_id)]);
      if (finalIds.length > 0) {
        const values = finalIds.map(vid => `(${vid}, ${Number(medication_id)})`).join(', ');
        await conn.query(`INSERT IGNORE INTO visit_medications (visit_id, medication_id) VALUES ${values}`);
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
    return res.json({ data: { medication_id: Number(medication_id), visit_ids: finalIds }, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ════════════════════════════════════════════════════════════
// 版本信息（设置页展示，用于确认部署是否成功）
// ════════════════════════════════════════════════════════════
app.get('/api/version', async (req, res) => {
  try {
    const projectRoot = path.join(__dirname, '..');
    let version = 'unknown';
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
      version = pkg.version || version;
    } catch {}
    let commit = null;
    let commitDate = null;
    try {
      commit = execSync('git rev-parse --short HEAD', { cwd: projectRoot, encoding: 'utf8' }).trim();
      commitDate = execSync('git log -1 --format=%cI', { cwd: projectRoot, encoding: 'utf8' }).trim();
    } catch {}
    return res.json({
      data: {
        version,
        commit,
        commit_date: commitDate,
        server_time: new Date().toISOString(),
        skill: readSkillMeta(),
      },
      error: null,
    });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ════════════════════════════════════════════════════════════
// buddy-skill 下载中心（SKILL 包随产品仓库同步更新，设置中心提供下载）
// ════════════════════════════════════════════════════════════
const SKILL_DIR = path.join(__dirname, '..', 'buddy-skill');

function readSkillMeta() {
  let version = 'unknown';
  let description = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(SKILL_DIR, 'package.json'), 'utf8'));
    version = pkg.version || version;
    description = pkg.description || '';
  } catch {}
  let updated_at = null;
  try {
    updated_at = execSync('git log -1 --format=%cI -- buddy-skill', {
      cwd: path.join(__dirname, '..'), encoding: 'utf8',
    }).trim() || null;
  } catch {}
  // SKILL.md 正文简介（# buddy-skill 标题后的第一个非空行）
  let summary = '';
  try {
    const md = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const after = md.split('# buddy-skill')[1] || '';
    summary = after.split('\n').map((s) => s.trim()).find(Boolean) || '';
  } catch {}
  return { name: 'buddy-skill', version, description, updated_at, summary };
}

// SKILL 版本信息（设置中心「AI SKILL」板块 + 首页 SKILL 卡展示）
app.get('/api/skill/info', authMiddleware, async (req, res) => {
  return res.json({ data: readSkillMeta(), error: null });
});

// SKILL 下载鉴权：优先用 API Key（?api_key= 查询参数 或 X-API-Key 请求头），否则退回登录态(JWT Cookie)
async function skillDownloadAuth(req, res, next) {
  const apiKey = req.query.api_key || req.headers['x-api-key'];
  if (apiKey) {
    const result = await getUserByApiKey(apiKey);
    if (result) {
      req.user = result.user;
      req.apiKeyId = result.api_key_id;
      return next();
    }
    return res.status(401).json({ data: null, error: { message: 'API Key 无效或已过期' } });
  }
  return authMiddleware(req, res, next);
}

// SKILL 包下载（zip 动态打包，支持登录态或 API Key 鉴权；按版本缓存于系统临时目录）
app.get('/api/skill/download', skillDownloadAuth, async (req, res) => {
  try {
    if (!fs.existsSync(path.join(SKILL_DIR, 'SKILL.md'))) {
      return res.status(404).json({ data: null, error: { message: 'SKILL 包不存在' } });
    }
    const meta = readSkillMeta();
    const cacheFile = path.join(os.tmpdir(), `buddy-skill-${meta.version}.zip`);
    if (!fs.existsSync(cacheFile)) {
      execSync(
        `cd "${SKILL_DIR}" && zip -r -q -X "${cacheFile}" . -x "node_modules/*" -x "*.zip" -x "downloads/*" -x "data/*"`,
        { timeout: 30000 }
      );
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="buddy-skill-${meta.version}.zip"`);
    fs.createReadStream(cacheFile).pipe(res);
  } catch (err) {
    return res.status(500).json({ data: null, error: { message: 'SKILL 打包失败：' + err.message } });
  }
});

// ════════════════════════════════════════════════════════════
// 通用 CRUD 路由
// ════════════════════════════════════════════════════════════

// ── 还款计划计算工具 ─────────────────────────────────────
const LOAN_MAX_TERM = 600; // 单笔贷款期数上限，防止超大期数拖垮事件循环

function validateLoanInputs({ principal, annual_rate, term_months, repayment_day, method, monthly_payment }) {
  const p = parseFloat(principal);
  const r = annual_rate === '' || annual_rate == null ? 0 : parseFloat(annual_rate);
  const n = parseInt(term_months, 10);
  const day = parseInt(repayment_day, 10);
  const errs = [];
  if (!Number.isFinite(p) || p <= 0) errs.push('本金必须为正数');
  if (!Number.isFinite(r) || r < 0 || r > 100) errs.push('年利率须在 0~100 之间');
  if (!Number.isInteger(n) || n <= 0 || n > LOAN_MAX_TERM) errs.push(`期数须为 1~${LOAN_MAX_TERM} 的整数`);
  if (!Number.isInteger(day) || day < 1 || day > 31) errs.push('每月还款日须为 1~31');
  if (method && !['equal_payment', 'equal_principal', 'fixed_payment'].includes(method)) errs.push('还款方式无效');
  let mp = 0;
  if (method === 'fixed_payment') {
    mp = parseFloat(monthly_payment);
    if (!Number.isFinite(mp) || mp <= 0) errs.push('固定月供应为正数');
  }
  return { p, r, n, day, mp, errs };
}

function validateCustomSchedule(amounts, termMonths) {
  if (!Array.isArray(amounts) || amounts.length === 0) return '还款计划不能为空';
  if (amounts.length > LOAN_MAX_TERM) return `期数不能超过 ${LOAN_MAX_TERM}`;
  if (Number.isInteger(termMonths) && amounts.length !== termMonths) {
    return `每期金额数量(${amounts.length})与期数(${termMonths})不一致`;
  }
  for (const a of amounts) {
    const v = parseFloat(a);
    if (!Number.isFinite(v) || v <= 0) return '每期金额必须为正数';
  }
  return null;
}

// 批量插入还款计划（多行 VALUES，避免逐条往返）
async function batchInsertPayments(conn, userId, loanId, schedule) {
  const BATCH = 100;
  for (let i = 0; i < schedule.length; i += BATCH) {
    const chunk = schedule.slice(i, i + BATCH);
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, 0, 'pending')").join(', ');
    await conn.query(
      `INSERT INTO loan_payments (user_id, loan_id, installment, due_date, due_amount,
        principal_amount, interest_amount, paid_amount, status)
       VALUES ${placeholders}`,
      chunk.flatMap(p => [userId, loanId, p.installment, p.due_date, p.due_amount,
        p.principal_amount, p.interest_amount])
    );
  }
}

// O(n) 计算还款计划：滚动维护剩余本金，末期吸收累计舍入误差，保证本金合计恰等于本金
// 本地日期格式化（YYYY-MM-DD）。不能用 toISOString()：它按 UTC 输出，
// 在 CST 等正时区服务器上会把本地零点日期整体偏移一天（2026-09-20 修复）
function fmtLocalDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function calculatePaymentSchedule(principal, annualRate, termMonths, method, startDate, repaymentDay, fixedMonthly) {
  const monthlyRate = annualRate / 12 / 100;
  const baseDate = new Date(startDate);
  const isEqualPayment = method === 'equal_payment' && monthlyRate > 0;
  const isFixedPayment = method === 'fixed_payment' && fixedMonthly > 0;
  const factor = isEqualPayment ? Math.pow(1 + monthlyRate, termMonths) : 0;
  const dueAmountFull = isEqualPayment ? (principal * monthlyRate * factor) / (factor - 1) : 0;
  const perPeriodPrincipal = principal / termMonths;
  const round2 = (v) => Math.round(v * 100) / 100;
  const schedule = [];
  let remaining = principal;   // 未舍入的剩余本金，用于计算利息
  let storedPrincipal = 0;     // 已入表（四舍五入后）的本金合计，末期据此校准

  for (let i = 1; i <= termMonths; i++) {
    // 还款日落在目标月内（29~31 号自动钳制到当月最后一天，如 2 月 30 日 → 2 月 28/29 日）
    const monthAnchor = new Date(baseDate.getFullYear(), baseDate.getMonth() + i, 1);
    const daysInMonth = new Date(monthAnchor.getFullYear(), monthAnchor.getMonth() + 1, 0).getDate();
    const dueDate = new Date(monthAnchor.getFullYear(), monthAnchor.getMonth(), Math.min(repaymentDay, daysInMonth));
    const isLast = i === termMonths;
    let principalAmount, interestAmount, dueAmount;
    const interest = remaining * monthlyRate;

    if (isEqualPayment) {
      // 等额本息：每期金额固定，本金 = 每期金额 - 当期利息
      interestAmount = interest;
      principalAmount = dueAmountFull - interestAmount;
      dueAmount = dueAmountFull;
    } else if (isFixedPayment) {
      // 自由还款（固定月供）：每期还款额固定，本金 = 月供 - 当期利息；末期结清剩余本金
      if (isLast) {
        principalAmount = remaining;
        interestAmount = interest;
        dueAmount = principalAmount + interest;
      } else {
        interestAmount = interest;
        principalAmount = fixedMonthly - interestAmount;
        dueAmount = fixedMonthly;
      }
    } else {
      // 等额本金 / 零利率：本金按期均摊
      principalAmount = perPeriodPrincipal;
      interestAmount = interest;
      dueAmount = principalAmount + interest;
    }
    remaining -= principalAmount;

    if (isLast) {
      // 末期校准：把累计舍入误差全部吸收进末期本金，确保 本金合计 === 本金
      principalAmount = round2(principal - storedPrincipal);
      interestAmount = round2(interestAmount);
    } else {
      principalAmount = round2(principalAmount);
      interestAmount = round2(interestAmount);
    }
    storedPrincipal += principalAmount;

    schedule.push({
      installment: i,
      due_date: fmtLocalDate(dueDate),
      due_amount: round2(dueAmount),
      principal_amount: principalAmount,
      interest_amount: interestAmount,
      paid_amount: 0,
      paid_date: null,
      status: 'pending',
    });
  }
  return schedule;
}

// 计算贷款的实际年化利率（XIRR，现金流精确到日）
// 现金流：放款日 +本金，各期还款日 -应还金额；返回百分比数值（如 5.66），无法计算时返回 null
function computeEffectiveRate(loan, payments) {
  try {
    const principal = parseFloat(loan.principal);
    const start = new Date(loan.start_date);
    if (!Number.isFinite(principal) || principal <= 0 || isNaN(start.getTime())) return null;
    if (!Array.isArray(payments) || payments.length === 0) return null;

    const cfs = [[start.getTime(), principal]];
    for (const p of payments) {
      const amt = parseFloat(p.due_amount);
      const d = new Date(p.due_date);
      if (!Number.isFinite(amt) || amt <= 0 || isNaN(d.getTime())) continue;
      cfs.push([d.getTime(), -amt]);
    }
    if (cfs.length < 2) return null;

    // 还款总额 ≤ 本金 → 无息贷款，IRR = 0
    const totalOut = cfs.reduce((s, c) => s + c[1], 0);
    if (totalOut >= 0) return 0;

    const t0 = cfs[0][0];
    // NPV(r) = Σ c / (1+r)^(t/365)，随 r 单调递增
    const npv = (r) => {
      let s = 0;
      for (const [t, c] of cfs) s += c / Math.pow(1 + r, (t - t0) / 86400000 / 365);
      return s;
    };

    let lo = -0.9999, hi = 10;
    for (let i = 0; i < 300; i++) {
      const mid = (lo + hi) / 2;
      if (npv(mid) > 0) hi = mid; else lo = mid;
    }
    const rate = (lo + hi) / 2;
    if (!Number.isFinite(rate)) return null;
    return Math.round(rate * 10000) / 100; // 百分比数值，保留 2 位小数
  } catch {
    return null;
  }
}

// ── 贷款专用接口 ─────────────────────────────────────────

// 创建贷款 + 生成还款计划（支持自定义 schedule）
app.post('/api/loans/create', authMiddleware, async (req, res) => {
  const { name, loan_type, institution, principal, annual_rate, term_months,
          repayment_method, start_date, repayment_day, notes, custom_schedule } = req.body;

  if (!name || !String(name).trim()) {
    return res.json({ data: null, error: { message: '缺少必填字段: name' } });
  }
  if (!start_date) {
    return res.json({ data: null, error: { message: '缺少必填字段: start_date' } });
  }
  const v = validateLoanInputs({ principal, annual_rate, term_months, repayment_day, method: repayment_method, monthly_payment: req.body.monthly_payment });
  if (v.errs.length > 0) {
    return res.json({ data: null, error: { message: v.errs.join('；') } });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.query(
      `INSERT INTO loans (user_id, name, loan_type, institution, principal, annual_rate,
        term_months, repayment_method, start_date, repayment_day, monthly_payment, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, String(name).trim(), loan_type || 'other', institution || null, v.p,
       v.r, v.n, repayment_method || 'equal_payment', start_date, v.day, monthly_payment || null, notes || null]
    );

    const loanId = result.insertId;

    // 生成还款计划
    let schedule;
    if (Array.isArray(custom_schedule) && custom_schedule.length > 0) {
      const err = validateCustomSchedule(custom_schedule, v.n);
      if (err) {
        await conn.rollback();
        return res.json({ data: null, error: { message: err } });
      }
      // 自定义 schedule：前端已算好每期 due_amount
      schedule = buildCustomSchedule(custom_schedule, start_date, v.day);
    } else {
      // 自动计算
      schedule = calculatePaymentSchedule(v.p, v.r, v.n, repayment_method || 'equal_payment', start_date, v.day, v.mp);
    }

    await batchInsertPayments(conn, req.user.id, loanId, schedule);
    await conn.commit();
    return res.json({ data: { id: loanId, schedule }, error: null });
  } catch (err) {
    await conn.rollback();
    console.error('create loan error:', err);
    return res.json({ data: null, error: { message: err.message } });
  } finally {
    conn.release();
  }
});

// 根据用户传的每期金额数组构建完整 schedule
// amounts 可以是：纯金额数字数组 [1500, 1500, 2000] → 自动算 due_date
//                对象数组 [{ amount, due_date }, ...] → 用传的日期
function buildCustomSchedule(amounts, startDate, repaymentDay) {
  const baseDate = new Date(startDate);
  return amounts.map((item, i) => {
    let dueDateStr, dueAmount;
    if (item && typeof item === 'object') {
      dueAmount = parseFloat(item.amount) || 0;
      dueDateStr = item.due_date;
    } else {
      dueAmount = parseFloat(item) || 0;
      const anchor = new Date(baseDate.getFullYear(), baseDate.getMonth() + i + 1, 1);
      const dim = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate();
      dueDateStr = fmtLocalDate(new Date(anchor.getFullYear(), anchor.getMonth(), Math.min(repaymentDay, dim)));
    }
    return {
      installment: i + 1,
      due_date: dueDateStr,
      due_amount: Math.round(dueAmount * 100) / 100,
      principal_amount: 0,
      interest_amount: 0,
      paid_amount: 0,
      status: 'pending',
    };
  });
}

// 重建还款计划（编辑贷款时用，仅限全部未还款的情况）
app.post('/api/loans/:id/rebuild-schedule', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.json({ data: null, error: { message: 'id 无效' } });

  try {
    const [loans] = await pool.query('SELECT * FROM loans WHERE id = ? AND user_id = ? LIMIT 1', [id, req.user.id]);
    if (loans.length === 0) return res.json({ data: null, error: { message: '贷款不存在' } });

    // 检查是否已有已还款期数
    const [existing] = await pool.query(
      "SELECT COUNT(*) as cnt FROM loan_payments WHERE loan_id = ? AND status = 'paid'", [id]
    );
    if (existing[0].cnt > 0) {
      return res.json({ data: null, error: { message: `已有 ${existing[0].cnt} 期还款记录，无法重建还款计划` } });
    }

    const loan = loans[0];
    const { custom_schedule } = req.body || {};

    // 重建还款计划
    let schedule;
    if (Array.isArray(custom_schedule) && custom_schedule.length > 0) {
      const err = validateCustomSchedule(custom_schedule, loan.term_months);
      if (err) return res.json({ data: null, error: { message: err } });
      schedule = buildCustomSchedule(custom_schedule, loan.start_date, loan.repayment_day);
    } else {
      const v = validateLoanInputs({
        principal: loan.principal, annual_rate: loan.annual_rate,
        term_months: loan.term_months, repayment_day: loan.repayment_day,
        method: loan.repayment_method, monthly_payment: loan.monthly_payment,
      });
      if (v.errs.length > 0) {
        return res.json({ data: null, error: { message: '贷款数据无效：' + v.errs.join('；') } });
      }
      schedule = calculatePaymentSchedule(v.p, v.r, v.n, loan.repayment_method || 'equal_payment', loan.start_date, v.day, loan.monthly_payment || 0);
    }

    // 删除旧计划，插入新计划（同一事务，失败不留脏数据）
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM loan_payments WHERE loan_id = ?', [id]);
      await batchInsertPayments(conn, req.user.id, id, schedule);
      await conn.commit();
      return res.json({ data: { id, schedule }, error: null });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error('rebuild schedule error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 更新贷款元数据（仅元数据，不改还款计划；改还款计划用 rebuild-schedule）
app.patch('/api/loans/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.json({ data: null, error: { message: 'id 无效' } });
  try {
    const [loans] = await pool.query('SELECT * FROM loans WHERE id = ? AND user_id = ? LIMIT 1', [id, req.user.id]);
    if (loans.length === 0) return res.json({ data: null, error: { message: '贷款不存在' } });

    const ALLOWED = ['name', 'loan_type', 'institution', 'annual_rate', 'repayment_day', 'notes', 'status'];
    const fields = {};
    for (const k of ALLOWED) {
      if (req.body[k] !== undefined) {
        fields[k] = req.body[k];
      }
    }
    if (Object.keys(fields).length === 0) {
      return res.json({ data: null, error: { message: '没有可更新的字段' } });
    }

    const sets = Object.keys(fields).map(k => `${k} = ?`).join(', ');
    const vals = Object.values(fields);
    vals.push(id, req.user.id);
    await pool.query(`UPDATE loans SET ${sets} WHERE id = ? AND user_id = ?`, vals);

    const [rows] = await pool.query('SELECT * FROM loans WHERE id = ? AND user_id = ? LIMIT 1', [id, req.user.id]);
    return res.json({ data: transformRow('loans', rows[0]), error: null });
  } catch (err) {
    console.error('update loan error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 贷款详情（含还款计划）
// ── 自动结转过期未标记的还款期次 ─────────────────────────────
// 约定：应还日已过仍为 pending 的期次，默认视为"准时归还"（自动入账），
// 无需用户手动标记；真实逾期的期次由用户手动标记为 overdue。
async function autoSettleOverdue(userId) {
  try {
    await pool.query(
      `UPDATE loan_payments
       SET status = 'paid', paid_amount = due_amount, paid_date = due_date, updated_at = NOW()
       WHERE user_id = ? AND status = 'pending' AND due_date < CURDATE()`,
      [userId]
    );
  } catch (err) {
    console.error('autoSettleOverdue error:', err.message);
  }
}

app.get('/api/loans/:id/detail', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 无效' } });
  }
  try {
    await autoSettleOverdue(req.user.id);
    const [loans] = await pool.query(
      'SELECT * FROM loans WHERE id = ? AND user_id = ? LIMIT 1', [id, req.user.id]
    );
    if (loans.length === 0) {
      return res.json({ data: null, error: { message: '贷款不存在' } });
    }
    const loan = transformRow('loans', loans[0]);

    const [payments] = await pool.query(
      'SELECT * FROM loan_payments WHERE loan_id = ? ORDER BY installment ASC', [id]
    );
    loan.payments = payments.map(p => transformRow('loan_payments', p));

    // 汇总
    const paidCount = loan.payments.filter(p => p.status === 'paid').length;
    const totalPaid = loan.payments.reduce((sum, p) => sum + parseFloat(p.paid_amount || 0), 0);
    const totalInterest = loan.payments.reduce((sum, p) => sum + parseFloat(p.interest_amount || 0), 0);
    // 已还本金：优先取逐期本金；自定义计划本金为 0 时退回实付金额
    const principalPaid = loan.payments
      .filter(p => p.status === 'paid')
      .reduce((sum, p) => sum + (parseFloat(p.principal_amount) > 0 ? parseFloat(p.principal_amount) : parseFloat(p.paid_amount) || 0), 0);
    const remainingPrincipal = Math.max(0, Math.round((parseFloat(loan.principal) - principalPaid) * 100) / 100);
    const nextPayment = loan.payments.find(p => p.status === 'pending') || null;
    loan.summary = {
      total_installments: loan.payments.length,
      paid_installments: paidCount,
      remaining_installments: loan.payments.length - paidCount,
      total_paid: Math.round(totalPaid * 100) / 100,
      total_interest: Math.round(totalInterest * 100) / 100,
      remaining_principal: remainingPrincipal,
      next_due_amount: nextPayment ? Math.round(parseFloat(nextPayment.due_amount) * 100) / 100 : 0,
      next_due_date: nextPayment ? nextPayment.due_date : null,
      effective_rate: computeEffectiveRate(loan, loan.payments),
    };

    return res.json({ data: loan, error: null });
  } catch (err) {
    console.error('loan detail error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 标记还款
app.patch('/api/loan-payments/:id/mark', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { status, paid_amount, paid_date } = req.body;

  try {
    const [rows] = await pool.query(
      'SELECT * FROM loan_payments WHERE id = ? AND user_id = ? LIMIT 1', [id, req.user.id]
    );
    if (rows.length === 0) {
      return res.json({ data: null, error: { message: '还款记录不存在' } });
    }

    const updates = [];
    const params = [];
    if (status) { updates.push('status = ?'); params.push(status); }
    if (paid_amount != null) { updates.push('paid_amount = ?'); params.push(paid_amount); }
    if (paid_date != null) { updates.push('paid_date = ?'); params.push(paid_date); }
    updates.push('updated_at = NOW()');
    params.push(id, req.user.id);

    await pool.query(`UPDATE loan_payments SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`, params);

    return res.json({ data: { id, updated: true }, error: null });
  } catch (err) {
    console.error('mark payment error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 贷款汇总（本月待还、临近提醒）
app.get('/api/loans/summary', authMiddleware, async (req, res) => {
  try {
    await autoSettleOverdue(req.user.id);

    // 本月待还
    const [monthPayments] = await pool.query(
      `SELECT lp.*, l.name as loan_name FROM loan_payments lp
       JOIN loans l ON lp.loan_id = l.id
       WHERE lp.user_id = ? AND lp.status = 'pending'
       AND DATE_FORMAT(lp.due_date, '%Y-%m') = DATE_FORMAT(CURDATE(), '%Y-%m')
       ORDER BY lp.due_date ASC`,
      [req.user.id]
    );

    // 本月应还合计（全部状态）与本月已还合计
    const [monthAgg] = await pool.query(
      `SELECT COUNT(*) AS due_count,
              COALESCE(SUM(due_amount), 0) AS due_total,
              COALESCE(SUM(CASE WHEN status = 'paid'
                THEN COALESCE(NULLIF(paid_amount, 0), due_amount) ELSE 0 END), 0) AS paid_total
       FROM loan_payments
       WHERE user_id = ? AND DATE_FORMAT(due_date, '%Y-%m') = DATE_FORMAT(CURDATE(), '%Y-%m')`,
      [req.user.id]
    );

    // 各贷款最近一次应还（下一期待还日 + 金额）
    const [pendings] = await pool.query(
      `SELECT lp.loan_id, l.name AS loan_name, lp.due_date, lp.due_amount
       FROM loan_payments lp
       JOIN loans l ON lp.loan_id = l.id
       WHERE lp.user_id = ? AND lp.status = 'pending'
       ORDER BY lp.due_date ASC`,
      [req.user.id]
    );
    const nextByLoanMap = new Map();
    for (const p of pendings) {
      if (!nextByLoanMap.has(p.loan_id)) {
        nextByLoanMap.set(p.loan_id, {
          loan_id: p.loan_id,
          loan_name: p.loan_name,
          next_due_date: p.due_date,
          next_due_amount: Math.round(parseFloat(p.due_amount || 0) * 100) / 100,
        });
      }
    }
    const nextByLoan = Array.from(nextByLoanMap.values());

    // 3 天内到期未还
    const [upcoming] = await pool.query(
      `SELECT lp.*, l.name as loan_name FROM loan_payments lp
       JOIN loans l ON lp.loan_id = l.id
       WHERE lp.user_id = ? AND lp.status = 'pending'
       AND lp.due_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 3 DAY)
       ORDER BY lp.due_date ASC`,
      [req.user.id]
    );

    // 已逾期（真实逾期状态，或应还日在今天之前仍为 pending 的兜底）
    const [overdue] = await pool.query(
      `SELECT lp.*, l.name as loan_name FROM loan_payments lp
       JOIN loans l ON lp.loan_id = l.id
       WHERE lp.user_id = ? AND lp.status IN ('pending', 'overdue')
       AND lp.due_date < CURDATE()
       ORDER BY lp.due_date ASC`,
      [req.user.id]
    );

    const monthTotal = monthPayments.reduce((s, p) => s + parseFloat(p.due_amount || 0), 0);
    const overdueTotal = overdue.reduce((s, p) => s + parseFloat(p.due_amount || 0), 0);

    // 各贷款的还款进度（已还期数 / 剩余期数），供列表页直接展示剩余期数
    const [progressRows] = await pool.query(
      `SELECT loan_id,
              COUNT(*) AS total,
              SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paid
       FROM loan_payments
       WHERE user_id = ?
       GROUP BY loan_id`,
      [req.user.id]
    );
    const progressByLoan = progressRows.map(r => {
      const total = Number(r.total) || 0;
      const paid = Number(r.paid) || 0;
      return {
        loan_id: r.loan_id,
        total_installments: total,
        paid_installments: paid,
        remaining_installments: Math.max(0, total - paid),
      };
    });

    return res.json({
      data: {
        month_payments: monthPayments.map(p => transformRow('loan_payments', p)),
        upcoming_payments: upcoming.map(p => transformRow('loan_payments', p)),
        overdue_payments: overdue.map(p => transformRow('loan_payments', p)),
        month_total: Math.round(monthTotal * 100) / 100,
        month_count: monthPayments.length,
        overdue_total: Math.round(overdueTotal * 100) / 100,
        overdue_count: overdue.length,
        // 本月应还/已还（全部状态口径，供列表页汇总条展示）
        month_due_total: Math.round(parseFloat(monthAgg[0].due_total) * 100) / 100,
        month_paid_total: Math.round(parseFloat(monthAgg[0].paid_total) * 100) / 100,
        month_due_count: monthAgg[0].due_count || 0,
        // 各贷款最近一次应还日期与金额
        next_by_loan: nextByLoan,
        // 各贷款还款进度（剩余期数）
        progress_by_loan: progressByLoan,
      },
      error: null,
    });
  } catch (err) {
    console.error('loans summary error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 保单 PDF 只读预览（本地归档件；支持 ?token= 以便 iframe/新窗口打开）
const POLICIES_DIR = path.join(__dirname, '..', 'data', 'policies');
app.get('/api/policy_file', authMiddleware, async (req, res) => {
  try {
    const name = path.basename(String(req.query.name || ''));
    if (!name || !name.toLowerCase().endsWith('.pdf')) {
      return res.status(400).json({ error: 'invalid file' });
    }
    const fp = path.join(POLICIES_DIR, name);
    if (!fp.startsWith(POLICIES_DIR + path.sep) || !fs.existsSync(fp)) {
      return res.status(404).json({ error: 'not found' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="policy.pdf"`);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    fs.createReadStream(fp).pipe(res);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 保险汇总（本月待缴、临近续保）
app.get('/api/insurances/summary', authMiddleware, async (req, res) => {
  try {
    // 7 天内到期
    const [upcoming] = await pool.query(
      `SELECT * FROM health_insurances
       WHERE user_id = ? AND status = 'active'
       AND expiry_date IS NOT NULL
       AND expiry_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 7 DAY)
       ORDER BY expiry_date ASC`,
      [req.user.id]
    );

    // 本月需缴费（到期日在本月或年缴保费的生效日月份在本月）
    const [monthDue] = await pool.query(
      `SELECT * FROM health_insurances
       WHERE user_id = ? AND status = 'active'
       AND expiry_date IS NOT NULL
       AND DATE_FORMAT(expiry_date, '%Y-%m') = DATE_FORMAT(CURDATE(), '%Y-%m')
       ORDER BY expiry_date ASC`,
      [req.user.id]
    );

    const monthTotal = monthDue.reduce((s, p) => s + parseFloat(p.annual_premium || 0), 0);

    return res.json({
      data: {
        upcoming_expirations: upcoming.map(p => transformRow('health_insurances', p)),
        month_due: monthDue.map(p => transformRow('health_insurances', p)),
        month_total: Math.round(monthTotal * 100) / 100,
        month_count: monthDue.length,
      },
      error: null,
    });
  } catch (err) {
    console.error('insurances summary error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ════════════════════════════════════════════════════════════
// 阅读分类（reading_categories）
// 分类是独立实体；reading_items.category 仍保存分类名字符串，改名时级联更新
// ════════════════════════════════════════════════════════════
const READING_CATEGORY_PALETTE = ['#6366f1', '#0891b2', '#7c3aed', '#db2777', '#ea580c', '#16a34a', '#0ea5e9', '#9333ea'];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function normalizeCategoryName(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 100);
}

// 把条目上出现过、但还没登记的分类名自动补登（兼容 buddy-skill / API 直接写 category）
async function syncReadingCategoriesFromItems(userId) {
  const [rows] = await pool.query(
    `SELECT TRIM(category) AS name FROM reading_items
      WHERE user_id = ? AND deleted_at IS NULL AND category IS NOT NULL AND TRIM(category) <> ''
      GROUP BY TRIM(category)`,
    [userId]
  );
  if (rows.length === 0) return;
  const [existing] = await pool.query('SELECT name FROM reading_categories WHERE user_id = ?', [userId]);
  const known = new Set(existing.map((r) => r.name));
  const missing = rows.map((r) => r.name).filter((n) => n && !known.has(n));
  if (missing.length === 0) return;
  const [[maxRow]] = await pool.query(
    'SELECT COALESCE(MAX(sort_order), 0) AS m FROM reading_categories WHERE user_id = ?',
    [userId]
  );
  const base = Number(maxRow?.m || 0);
  const values = missing.map((name, i) => [
    userId, name,
    READING_CATEGORY_PALETTE[(base + i) % READING_CATEGORY_PALETTE.length],
    base + i + 1,
  ]);
  await pool.query('INSERT IGNORE INTO reading_categories (user_id, name, color, sort_order) VALUES ?', [values]);
}

async function listReadingCategories(userId) {
  const [rows] = await pool.query(
    `SELECT c.id, c.name, c.color, c.sort_order, c.created_at,
            (SELECT COUNT(*) FROM reading_items i
              WHERE i.user_id = c.user_id AND i.deleted_at IS NULL AND TRIM(i.category) = c.name) AS item_count
       FROM reading_categories c
      WHERE c.user_id = ?
      ORDER BY c.sort_order ASC, c.id ASC`,
    [userId]
  );
  const [[noneRow]] = await pool.query(
    `SELECT COUNT(*) AS n FROM reading_items
      WHERE user_id = ? AND deleted_at IS NULL AND (category IS NULL OR TRIM(category) = '')`,
    [userId]
  );
  return {
    categories: rows.map((r) => ({
      id: Number(r.id),
      name: r.name,
      color: r.color,
      sort_order: Number(r.sort_order || 0),
      item_count: Number(r.item_count || 0),
      created_at: r.created_at,
    })),
    uncategorized: Number(noneRow?.n || 0),
  };
}

// 分类列表（含条目数、未分类条目数）
app.get('/api/reading/categories', authMiddleware, async (req, res) => {
  try {
    await syncReadingCategoriesFromItems(req.user.id);
    const data = await listReadingCategories(req.user.id);
    return res.json({ data, error: null });
  } catch (err) {
    console.error('reading categories GET error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 新建分类（允许空分类）
app.post('/api/reading/categories', authMiddleware, async (req, res) => {
  try {
    const name = normalizeCategoryName(req.body?.name);
    if (!name) return res.json({ data: null, error: { message: '分类名称不能为空' } });
    const [dup] = await pool.query(
      'SELECT id FROM reading_categories WHERE user_id = ? AND name = ?',
      [req.user.id, name]
    );
    if (dup.length > 0) return res.json({ data: null, error: { message: '同名分类已存在' } });
    const color = HEX_COLOR_RE.test(String(req.body?.color || '')) ? String(req.body.color) : null;
    const [[maxRow]] = await pool.query(
      'SELECT COALESCE(MAX(sort_order), 0) AS m FROM reading_categories WHERE user_id = ?',
      [req.user.id]
    );
    const nextOrder = Number(maxRow?.m || 0) + 1;
    const finalColor = color || READING_CATEGORY_PALETTE[nextOrder % READING_CATEGORY_PALETTE.length];
    const [ins] = await pool.query(
      'INSERT INTO reading_categories (user_id, name, color, sort_order) VALUES (?, ?, ?, ?)',
      [req.user.id, name, finalColor, nextOrder]
    );
    const data = await listReadingCategories(req.user.id);
    return res.json({
      data: {
        category: { id: Number(ins.insertId), name, color: finalColor, sort_order: nextOrder, item_count: 0 },
        ...data,
      },
      error: null,
    });
  } catch (err) {
    console.error('reading categories POST error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 改分类：名称（级联更新条目）/ 颜色 / 排序
app.patch('/api/reading/categories/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.json({ data: null, error: { message: 'id 必须是数字' } });
  try {
    const [rows] = await pool.query(
      'SELECT id, name, color, sort_order FROM reading_categories WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    const current = rows[0];
    if (!current) return res.json({ data: null, error: { message: '分类不存在或无权限' } });

    const body = req.body || {};
    const hasName = Object.prototype.hasOwnProperty.call(body, 'name');
    const nextName = hasName ? normalizeCategoryName(body.name) : current.name;
    if (!nextName) return res.json({ data: null, error: { message: '分类名称不能为空' } });
    if (nextName !== current.name) {
      const [dup] = await pool.query(
        'SELECT id FROM reading_categories WHERE user_id = ? AND name = ? AND id <> ?',
        [req.user.id, nextName, id]
      );
      if (dup.length > 0) {
        return res.json({ data: null, error: { message: '同名分类已存在，可用「合并」' } });
      }
    }
    const nextColor = HEX_COLOR_RE.test(String(body.color || '')) ? String(body.color) : current.color;
    const nextOrder = Number.isFinite(Number(body.sort_order)) && body.sort_order !== undefined && body.sort_order !== null
      ? Number(body.sort_order)
      : Number(current.sort_order || 0);

    let movedItems = 0;
    if (nextName !== current.name) {
      const [upd] = await pool.query(
        'UPDATE reading_items SET category = ? WHERE user_id = ? AND TRIM(category) = ?',
        [nextName, req.user.id, current.name]
      );
      movedItems = upd.affectedRows || 0;
    }
    await pool.query(
      'UPDATE reading_categories SET name = ?, color = ?, sort_order = ? WHERE id = ? AND user_id = ?',
      [nextName, nextColor, nextOrder, id, req.user.id]
    );
    const data = await listReadingCategories(req.user.id);
    return res.json({ data: { moved_items: movedItems, ...data }, error: null });
  } catch (err) {
    console.error('reading categories PATCH error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 删除分类：?to=<分类名或id> 时把条目并入目标分类，否则条目改为未分类
app.delete('/api/reading/categories/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.json({ data: null, error: { message: 'id 必须是数字' } });
  try {
    const [rows] = await pool.query(
      'SELECT id, name FROM reading_categories WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    const current = rows[0];
    if (!current) return res.json({ data: null, error: { message: '分类不存在或无权限' } });

    const rawTarget = req.query.to ? String(req.query.to).trim() : '';
    let toName = '';
    if (rawTarget) {
      if (/^\d+$/.test(rawTarget)) {
        const [targets] = await pool.query(
          'SELECT name FROM reading_categories WHERE id = ? AND user_id = ?',
          [Number(rawTarget), req.user.id]
        );
        if (targets.length === 0) return res.json({ data: null, error: { message: '目标分类不存在' } });
        toName = targets[0].name;
      } else {
        toName = normalizeCategoryName(rawTarget);
      }
      if (toName === current.name) return res.json({ data: null, error: { message: '不能合并到自己' } });
      // 目标分类不存在则创建，避免条目落到野字符串上
      const [exists] = await pool.query(
        'SELECT id FROM reading_categories WHERE user_id = ? AND name = ?',
        [req.user.id, toName]
      );
      if (exists.length === 0) {
        const [[maxRow]] = await pool.query(
          'SELECT COALESCE(MAX(sort_order), 0) AS m FROM reading_categories WHERE user_id = ?',
          [req.user.id]
        );
        const nextOrder = Number(maxRow?.m || 0) + 1;
        await pool.query(
          'INSERT INTO reading_categories (user_id, name, color, sort_order) VALUES (?, ?, ?, ?)',
          [req.user.id, toName, READING_CATEGORY_PALETTE[nextOrder % READING_CATEGORY_PALETTE.length], nextOrder]
        );
      }
    }

    const [upd] = await pool.query(
      'UPDATE reading_items SET category = ? WHERE user_id = ? AND TRIM(category) = ?',
      [toName, req.user.id, current.name]
    );
    await pool.query('DELETE FROM reading_categories WHERE id = ? AND user_id = ?', [id, req.user.id]);
    const data = await listReadingCategories(req.user.id);
    return res.json({
      data: { moved_items: upd.affectedRows || 0, merged_to: toName || null, ...data },
      error: null,
    });
  } catch (err) {
    console.error('reading categories DELETE error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 分类排序：body { ids: [按新顺序排列的分类 id] }
app.post('/api/reading/categories/reorder', authMiddleware, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((v) => parseInt(v, 10)).filter(Number.isFinite) : [];
    if (ids.length === 0) return res.json({ data: null, error: { message: 'ids 不能为空' } });
    for (let i = 0; i < ids.length; i += 1) {
      await pool.query(
        'UPDATE reading_categories SET sort_order = ? WHERE id = ? AND user_id = ?',
        [i + 1, ids[i], req.user.id]
      );
    }
    const data = await listReadingCategories(req.user.id);
    return res.json({ data, error: null });
  } catch (err) {
    console.error('reading categories reorder error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ════════════════════════════════════════════════════════════
// 阅读标签（复用 task_tags 表，和任务/备忘共用同一套标签）
// 阅读条目 reading_items.tags 存标签 id 数组
// ════════════════════════════════════════════════════════════
const READING_TAG_PALETTE = ['#6b7280', '#3b82f6', '#8b5cf6', '#ec4899', '#ef4444', '#f59e0b', '#10b981', '#14b8a6', '#0ea5e9', '#f97316'];

function normalizeTagName(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 50);
}

function newTagId() {
  return Math.floor(1000000000 + Math.random() * 9000000000);
}

// 把条目上以「标签名」形式存的老数据换算成标签 id（幂等，读列表前兜底执行）
async function normalizeReadingItemTags(userId) {
  const [tags] = await pool.query('SELECT id, name, sort_order FROM task_tags WHERE user_id = ?', [userId]);
  const byName = new Map(tags.map((t) => [String(t.name).trim().toLowerCase(), Number(t.id)]));
  let nextOrder = tags.reduce((m, t) => Math.max(m, Number(t.sort_order) || 0), 0) + 1;
  // 老数据里出现、但标签表里还没有的名字：自动补登为标签，避免历史标签被丢弃
  const ensureTagByName = async (name) => {
    const key = name.trim().toLowerCase();
    if (byName.has(key)) return byName.get(key);
    const id = newTagId();
    const color = READING_TAG_PALETTE[nextOrder % READING_TAG_PALETTE.length];
    try {
      await pool.query(
        'INSERT INTO task_tags (id, user_id, name, color, sort_order) VALUES (?, ?, ?, ?, ?)',
        [id, userId, name.trim().slice(0, 50), color, nextOrder]
      );
    } catch (e) {
      const [again] = await pool.query(
        'SELECT id FROM task_tags WHERE user_id = ? AND LOWER(name) = LOWER(?) LIMIT 1',
        [userId, name.trim()]
      );
      if (again.length > 0) {
        byName.set(key, Number(again[0].id));
        return Number(again[0].id);
      }
      return null;
    }
    nextOrder += 1;
    byName.set(key, id);
    return id;
  };
  let changedRows = 0;
  const [rows] = await pool.query(
    `SELECT id, tags FROM reading_items
      WHERE user_id = ? AND deleted_at IS NULL AND tags IS NOT NULL AND JSON_LENGTH(tags) > 0`,
    [userId]
  );
  for (const row of rows) {
    let arr = row.tags;
    if (typeof arr === 'string') {
      try { arr = JSON.parse(arr); } catch { continue; }
    }
    if (!Array.isArray(arr)) continue;
    const out = [];
    let changed = false;
    for (const el of arr) {
      if (typeof el === 'string' && !/^\d+$/.test(el.trim())) {
        const id = await ensureTagByName(el);
        if (id) out.push(id);
        changed = true;
      } else {
        const num = Number(el);
        if (Number.isFinite(num)) {
          out.push(num);
        } else {
          changed = true;
        }
      }
    }
    const deduped = [...new Set(out)];
    if (!changed && deduped.length === arr.length) continue;
    await pool.query('UPDATE reading_items SET tags = ? WHERE id = ? AND user_id = ?', [
      JSON.stringify(deduped), row.id, userId,
    ]);
    changedRows += 1;
  }
  return changedRows;
}

async function listReadingTags(userId) {
  const [rows] = await pool.query(
    `SELECT t.id, t.name, t.color, COALESCE(t.sort_order, 0) AS sort_order,
            (SELECT COUNT(*) FROM reading_items i
              WHERE i.user_id = t.user_id AND i.deleted_at IS NULL
                AND JSON_CONTAINS(i.tags, JSON_ARRAY(t.id))) AS item_count
       FROM task_tags t
      WHERE t.user_id = ?
      ORDER BY COALESCE(t.sort_order, 0) ASC, t.id ASC`,
    [userId]
  );
  const [[noneRow]] = await pool.query(
    `SELECT COUNT(*) AS n FROM reading_items
      WHERE user_id = ? AND deleted_at IS NULL AND (tags IS NULL OR JSON_LENGTH(tags) = 0)`,
    [userId]
  );
  return {
    tags: rows.map((r) => ({
      id: Number(r.id),
      name: r.name,
      color: r.color || '#6b7280',
      sort_order: Number(r.sort_order || 0),
      item_count: Number(r.item_count || 0),
    })),
    untagged: Number(noneRow?.n || 0),
  };
}

// 把某个标签 id 从所有引用它的 JSON 数组里替换/移除
async function rewriteTagReferences(userId, fromId, toId) {
  const tables = [
    { table: 'tasks', column: 'tag_ids' },
    { table: 'memos', column: 'tag_ids' },
    { table: 'reading_items', column: 'tags' },
  ];
  let touched = 0;
  for (const { table, column } of tables) {
    const [rows] = await pool.query(
      `SELECT id, \`${column}\` AS refs FROM \`${table}\`
        WHERE user_id = ? AND \`${column}\` IS NOT NULL AND JSON_CONTAINS(\`${column}\`, JSON_ARRAY(?))`,
      [userId, Number(fromId)]
    );
    for (const row of rows) {
      let arr = row.refs;
      if (typeof arr === 'string') {
        try { arr = JSON.parse(arr); } catch { continue; }
      }
      if (!Array.isArray(arr)) continue;
      const next = [];
      for (const el of arr) {
        const num = Number(el);
        if (num === Number(fromId)) {
          if (toId) next.push(Number(toId));
        } else if (Number.isFinite(num)) {
          next.push(num);
        }
      }
      const deduped = [...new Set(next)];
      await pool.query(`UPDATE \`${table}\` SET \`${column}\` = ? WHERE id = ? AND user_id = ?`, [
        JSON.stringify(deduped), row.id, userId,
      ]);
      touched += 1;
    }
  }
  return touched;
}

// 标签列表（含每个标签的阅读条目数、未打标签条目数）
app.get('/api/reading/tags', authMiddleware, async (req, res) => {
  try {
    const normalized = await normalizeReadingItemTags(req.user.id);
    const data = await listReadingTags(req.user.id);
    return res.json({ data: { ...data, normalized }, error: null });
  } catch (err) {
    console.error('reading tags GET error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 新建标签（同时可用于任务/备忘）
app.post('/api/reading/tags', authMiddleware, async (req, res) => {
  try {
    const name = normalizeTagName(req.body?.name);
    if (!name) return res.json({ data: null, error: { message: '标签名称不能为空' } });
    const [dup] = await pool.query(
      'SELECT id FROM task_tags WHERE user_id = ? AND LOWER(name) = LOWER(?)',
      [req.user.id, name]
    );
    if (dup.length > 0) return res.json({ data: null, error: { message: '同名标签已存在' } });
    const color = HEX_COLOR_RE.test(String(req.body?.color || '')) ? String(req.body.color) : null;
    const [[maxRow]] = await pool.query(
      'SELECT COALESCE(MAX(sort_order), 0) AS m FROM task_tags WHERE user_id = ?',
      [req.user.id]
    );
    const nextOrder = Number(maxRow?.m || 0) + 1;
    const finalColor = color || READING_TAG_PALETTE[nextOrder % READING_TAG_PALETTE.length];
    const id = newTagId();
    await pool.query('INSERT INTO task_tags (id, user_id, name, color, sort_order) VALUES (?, ?, ?, ?, ?)', [
      id, req.user.id, name, finalColor, nextOrder,
    ]);
    const data = await listReadingTags(req.user.id);
    return res.json({ data, error: null });
  } catch (err) {
    console.error('reading tags POST error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 改标签：名称 / 颜色 / 排序（标签是 id 引用，改名不需级联）
app.patch('/api/reading/tags/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.json({ data: null, error: { message: 'id 必须是数字' } });
  try {
    const [rows] = await pool.query(
      'SELECT id, name, color, COALESCE(sort_order, 0) AS sort_order FROM task_tags WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    const current = rows[0];
    if (!current) return res.json({ data: null, error: { message: '标签不存在或无权限' } });
    const body = req.body || {};
    const hasName = Object.prototype.hasOwnProperty.call(body, 'name');
    const nextName = hasName ? normalizeTagName(body.name) : current.name;
    if (!nextName) return res.json({ data: null, error: { message: '标签名称不能为空' } });
    if (nextName.toLowerCase() !== String(current.name).toLowerCase()) {
      const [dup] = await pool.query(
        'SELECT id FROM task_tags WHERE user_id = ? AND LOWER(name) = LOWER(?) AND id <> ?',
        [req.user.id, nextName, id]
      );
      if (dup.length > 0) return res.json({ data: null, error: { message: '同名标签已存在，可用「合并」' } });
    }
    const nextColor = HEX_COLOR_RE.test(String(body.color || '')) ? String(body.color) : (current.color || '#6b7280');
    const nextOrder = Number.isFinite(Number(body.sort_order)) && body.sort_order !== undefined && body.sort_order !== null
      ? Number(body.sort_order)
      : Number(current.sort_order || 0);
    await pool.query(
      'UPDATE task_tags SET name = ?, color = ?, sort_order = ? WHERE id = ? AND user_id = ?',
      [nextName, nextColor, nextOrder, id, req.user.id]
    );
    const data = await listReadingTags(req.user.id);
    return res.json({ data, error: null });
  } catch (err) {
    console.error('reading tags PATCH error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 删除标签：?to=<标签id> 时把引用合并到目标标签，否则从所有内容上摘掉后删除
app.delete('/api/reading/tags/:id', authMiddleware, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.json({ data: null, error: { message: 'id 必须是数字' } });
  try {
    const [rows] = await pool.query('SELECT id, name FROM task_tags WHERE id = ? AND user_id = ?', [id, req.user.id]);
    const current = rows[0];
    if (!current) return res.json({ data: null, error: { message: '标签不存在或无权限' } });

    const rawTarget = req.query.to ? String(req.query.to).trim() : '';
    let toId = null;
    if (rawTarget) {
      const targetId = /^\d+$/.test(rawTarget) ? Number(rawTarget) : null;
      if (!targetId) return res.json({ data: null, error: { message: '目标标签 id 非法' } });
      if (targetId === id) return res.json({ data: null, error: { message: '不能合并到自己' } });
      const [targets] = await pool.query('SELECT id FROM task_tags WHERE id = ? AND user_id = ?', [targetId, req.user.id]);
      if (targets.length === 0) return res.json({ data: null, error: { message: '目标标签不存在' } });
      toId = targetId;
    }

    const touched = await rewriteTagReferences(req.user.id, id, toId);
    await pool.query('DELETE FROM task_tags WHERE id = ? AND user_id = ?', [id, req.user.id]);
    const data = await listReadingTags(req.user.id);
    return res.json({ data: { touched_rows: touched, merged_to: toId, ...data }, error: null });
  } catch (err) {
    console.error('reading tags DELETE error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// 标签排序：body { ids: [按新顺序排列的标签 id] }
app.post('/api/reading/tags/reorder', authMiddleware, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((v) => parseInt(v, 10)).filter(Number.isFinite) : [];
    if (ids.length === 0) return res.json({ data: null, error: { message: 'ids 不能为空' } });
    for (let i = 0; i < ids.length; i += 1) {
      await pool.query('UPDATE task_tags SET sort_order = ? WHERE id = ? AND user_id = ?', [i + 1, ids[i], req.user.id]);
    }
    const data = await listReadingTags(req.user.id);
    return res.json({ data, error: null });
  } catch (err) {
    console.error('reading tags reorder error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// SELECT
app.get('/api/:table', requireAuthForBusinessTable, async (req, res) => {
  const { table } = req.params;
  if (!ALLOWED_TABLES.has(table)) {
    return res.json({ data: null, error: { message: `Table "${table}" not found` } });
  }

  try {
    const { select, filter, order, limit, single, count } = req.query;
    const filters = Array.isArray(filter) ? filter : filter ? [filter] : [];
    const orders = Array.isArray(order) ? order : order ? [order] : [];

    const userId = TABLES_WITH_USER_ID.has(table) ? req.user?.id : null;
    const { conditions, params } = parseFilters(filters, table, userId);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const selectClause = parseSelect(select, table);
    const orderClauses = parseOrder(orders, table);
    const orderClause = orderClauses.length > 0 ? `ORDER BY ${orderClauses.join(', ')}` : '';
    const limitClause = limit ? `LIMIT ${parseInt(limit, 10)}` : '';

    let countResult = null;
    if (count === 'exact') {
      const countSql = `SELECT COUNT(*) as total FROM ${escapeId(table)} ${whereClause}`;
      const [countRows] = await pool.query(countSql, params);
      countResult = countRows[0]?.total ?? 0;
    }

    const sql = `SELECT ${selectClause} FROM ${escapeId(table)} ${whereClause} ${orderClause} ${limitClause}`;
    const [rows] = await pool.query(sql, params);
    const data = rows.map(row => transformRow(table, row));

    // loans 列表附加实际年化利率（IRR），供前端直接展示
    if (table === 'loans' && data.length > 0) {
      const ids = data.map(r => r.id);
      const [allPayments] = await pool.query(
        `SELECT loan_id, due_date, due_amount FROM loan_payments
         WHERE loan_id IN (?) AND user_id = ? ORDER BY installment ASC`, [ids, userId]
      );
      const byLoan = {};
      for (const p of allPayments) {
        (byLoan[p.loan_id] = byLoan[p.loan_id] || []).push(transformRow('loan_payments', p));
      }
      for (const loan of data) {
        loan.effective_rate = computeEffectiveRate(loan, byLoan[loan.id] || []);
      }
    }

    if (single === '1') {
      return res.json({ data: data[0] || null, error: null, count: countResult });
    }
    return res.json({ data, error: null, count: countResult });
  } catch (err) {
    console.error('SELECT error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// INSERT
app.post('/api/:table', requireAuthForBusinessTable, async (req, res) => {
  const { table } = req.params;
  if (!ALLOWED_TABLES.has(table)) {
    return res.json({ data: null, error: { message: `Table "${table}" not found` } });
  }

  try {
    const rows = Array.isArray(req.body) ? req.body : [req.body];
    if (rows.length === 0) {
      return res.json({ data: null, error: { message: 'No data provided' } });
    }

    // reading_items: 收集需要后台离线下载的行 / 后台异步解析的行
    const offlinePending = []; // { id, url, parsedData }
    const autoParsePending = []; // { rowIdx, url }

    const validCols = TABLE_COLUMNS[table];
    const columns = [];
    const valueRows = [];

    // 自动注入 user_id
    const autoUserId = TABLES_WITH_USER_ID.has(table) ? req.user.id : null;

    for (const row of rows) {
      // reading_items 特殊处理
      if (table === 'reading_items') {
        // 1) url 兼容分享文本：自动提取真实 URL
        if (row.url) {
          const extracted = extractUrl(row.url);
          if (extracted && extracted !== row.url) {
            row.url = extracted;
          }
        }
        // 2) parsed_data: 直接使用传入的解析结果（跳过服务端解析，避免 IP 限流）
        const parsedData = row.parsed_data || row.parsedData;
        if (parsedData && typeof parsedData === 'object') {
          const meta = extractMetaFromParsedData(parsedData);
          if (meta) {
            if (!row.title && meta.title) row.title = meta.title;
            if (!row.cover_url && meta.cover_url) row.cover_url = meta.cover_url;
            if (!row.platform && meta.platform) row.platform = meta.platform;
            if (!row.summary && meta.summary) row.summary = meta.summary;
          }
        }
        // 3) auto_parse: 服务端自动解析（仅当没有 parsed_data 时才调用）
        //    async_parse=true 时立即返回，后台异步解析补全；否则同步等待解析完成
        const wantAutoParse = row.auto_parse === true || row.autoParse === true || row.auto_parse === 'true';
        const asyncParse = row.async_parse === true || row.asyncParse === true || row.async_parse === 'true';
        const hasParsedData = !!(parsedData && typeof parsedData === 'object');
        if (wantAutoParse && row.url && !hasParsedData) {
          if (asyncParse) {
            // 异步模式：先记录一下，存库后触发后台解析
            autoParsePending.push({ rowIdx: valueRows.length, url: row.url });
          } else {
            // 同步模式（默认）：等待解析完成
            try {
              const parsed = await parseShare(row.url);
              if (parsed.code === 200) {
                if (!row.title && parsed.title) row.title = parsed.title;
                if (!row.cover_url && parsed.cover_url) row.cover_url = parsed.cover_url;
                if (!row.platform && parsed.platform) row.platform = parsed.platform;
                if (!row.summary && parsed.summary) row.summary = parsed.summary;
              }
            } catch (parseErr) {
              console.error('[auto_parse] 解析失败:', parseErr.message);
            }
          }
        }
      }

      // reading_items is_offline=true 特殊处理：先存 false，后台下载完再更新
      const wantOffline = table === 'reading_items' && (row.is_offline === true || row.is_offline === 1 || row.is_offline === 'true');
      if (table === 'reading_items' && wantOffline) {
        row.is_offline = false;
        row.offline_path = null;
      }

      const allKeys = new Set();
      for (const key of Object.keys(row)) {
        if (validCols.includes(key) && key !== 'user_id') allKeys.add(key);
      }
      if (autoUserId !== null) {
        allKeys.add('user_id');
      }
      if (columns.length === 0) {
        columns.push(...allKeys);
      }

      const values = columns.map(col => {
        if (col === 'user_id') return autoUserId;
        return prepareValue(table, col, row[col]);
      });
      valueRows.push(values);

      // 记录需要离线的行（用行在数组中的索引，后面拿到 insertId 再补）
      if (wantOffline) {
        const pd = row.parsed_data || row.parsedData;
        offlinePending.push({
          rowIdx: valueRows.length - 1,
          url: row.url,
          parsedData: pd && typeof pd === 'object' ? pd : null,
        });
      }
    }

    const placeholders = valueRows.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ');
    const allValues = valueRows.flat();
    const columnList = columns.map(c => escapeId(c)).join(', ');
    const sql = `INSERT INTO ${escapeId(table)} (${columnList}) VALUES ${placeholders}`;

    const [result] = await pool.query(sql, allValues);

    let data = null;
    if (rows.length === 1) {
      const firstWantOffline = offlinePending.some(p => p.rowIdx === 0);
      const firstWantAutoParse = autoParsePending.some(p => p.rowIdx === 0);
      data = { ...rows[0], user_id: autoUserId, is_offline: firstWantOffline ? true : (rows[0].is_offline ?? false) };
      if (result.insertId) data.id = result.insertId;
      // 触发后台离线下载
      if (firstWantOffline && result.insertId) {
        const p = offlinePending.find(p => p.rowIdx === 0);
        triggerOfflineDownloadAsync(req.user.id, result.insertId, p?.url || rows[0].url, p?.parsedData || null);
      }
      // 触发后台自动解析
      if (firstWantAutoParse && result.insertId) {
        const p = autoParsePending.find(p => p.rowIdx === 0);
        triggerAutoParseAsync(req.user.id, result.insertId, p.url);
      }
    } else {
      data = rows.map((r, i) => {
        const insertedId = result.insertId ? result.insertId + i : r.id;
        const wantOffline = offlinePending.some(p => p.rowIdx === i);
        const wantAutoParse = autoParsePending.some(p => p.rowIdx === i);
        const item = { ...r, user_id: autoUserId, is_offline: wantOffline ? true : (r.is_offline ?? false) };
        if (insertedId) item.id = insertedId;
        if (wantOffline && insertedId) {
          const p = offlinePending.find(p => p.rowIdx === i);
          triggerOfflineDownloadAsync(req.user.id, insertedId, p?.url || r.url, p?.parsedData || null);
        }
        if (wantAutoParse && insertedId) {
          const p = autoParsePending.find(p => p.rowIdx === i);
          triggerAutoParseAsync(req.user.id, insertedId, p.url);
        }
        return item;
      });
    }

    return res.json({ data, error: null });
  } catch (err) {
    console.error('INSERT error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// UPDATE
app.patch('/api/:table', requireAuthForBusinessTable, async (req, res) => {
  const { table } = req.params;
  if (!ALLOWED_TABLES.has(table)) {
    return res.json({ data: null, error: { message: `Table "${table}" not found` } });
  }

  try {
    const { filter, order, limit, single, return: returnData, select } = req.query;
    const filters = Array.isArray(filter) ? filter : filter ? [filter] : [];
    const orders = Array.isArray(order) ? order : order ? [order] : [];

    const userId = TABLES_WITH_USER_ID.has(table) ? req.user?.id : null;
    const { conditions, params } = parseFilters(filters, table, userId);
    if (conditions.length === 0) {
      return res.json({ data: null, error: { message: 'UPDATE requires filter' } });
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const patch = req.body;
    const validCols = TABLE_COLUMNS[table];
    const setColumns = [];
    const setParams = [];

    // reading_items is_offline 三态处理
    const isReadingTable = table === 'reading_items';
    let wantOfflineTrue = false;
    let wantOfflineFalse = false;
    let affectedRows = [];
    let overridePatch = { ...patch };

    if (isReadingTable) {
      const offlineKey = Object.keys(patch).includes('is_offline') ? 'is_offline' : (Object.keys(patch).includes('isOffline') ? 'isOffline' : null);
      if (offlineKey) {
        const v = patch[offlineKey];
        if (v === true || v === 1 || v === 'true') {
          wantOfflineTrue = true;
          overridePatch.is_offline = false;
          overridePatch.offline_path = null;
        } else if (v === false || v === 0 || v === 'false') {
          wantOfflineFalse = true;
          overridePatch.is_offline = false;
          overridePatch.offline_path = null;
        }
      }
      // 更新前先查出受影响的行（用于后续离线文件删除/下载）
      if (wantOfflineTrue || wantOfflineFalse) {
        const selectSql = `SELECT id, url, offline_path, is_offline FROM ${escapeId(table)} ${whereClause}`;
        const [rows] = await pool.query(selectSql, params);
        affectedRows = rows;
      }
    }

    for (const [key, value] of Object.entries(overridePatch)) {
      // 禁止客户端修改主键、user_id 和 password_hash（防止主键冲突）
      if (key === 'id' || key === 'user_id' || key === 'password_hash') continue;
      if (validCols.includes(key)) {
        setColumns.push(`${escapeId(key)} = ?`);
        setParams.push(prepareValue(table, key, value));
      }
    }

    // 自动更新 updated_at
    const TABLES_WITH_UPDATED_AT = ['tasks', 'task_groups', 'memos', 'task_notes', 'health_profiles', 'health_medications', 'vault_items'];
    if (TABLES_WITH_UPDATED_AT.includes(table) && !overridePatch.updated_at) {
      setColumns.push('`updated_at` = CURRENT_TIMESTAMP');
    }

    if (setColumns.length === 0 && !(isReadingTable && (wantOfflineTrue || wantOfflineFalse))) {
      return res.json({ data: null, error: { message: 'No valid columns to update' } });
    }

    const orderClauses = parseOrder(orders, table);
    const orderClause = orderClauses.length > 0 ? `ORDER BY ${orderClauses.join(', ')}` : '';
    const limitClause = limit ? `LIMIT ${parseInt(limit, 10)}` : '';

    if (setColumns.length > 0) {
      const sql = `UPDATE ${escapeId(table)} SET ${setColumns.join(', ')} ${whereClause} ${orderClause} ${limitClause}`;
      const allParams = [...setParams, ...params];
      await pool.query(sql, allParams);
    }

    // 后台处理离线操作
    if (isReadingTable && affectedRows.length > 0) {
      for (const row of affectedRows) {
        if (wantOfflineTrue) {
          triggerOfflineDownloadAsync(req.user.id, row.id, overridePatch.url || row.url);
        } else if (wantOfflineFalse && row.offline_path) {
          const del = deleteOfflineFiles(row.offline_path);
          if (!del.ok) {
            console.error(`[offline] 删除失败: reading_id=${row.id}, err=${del.message}`);
          } else {
            console.log(`[offline] 已删除离线文件: reading_id=${row.id}, path=${row.offline_path}`);
          }
        }
      }
    }

    if (returnData === '1') {
      const selectClause = parseSelect(select, table);
      const selectSql = `SELECT ${selectClause} FROM ${escapeId(table)} ${whereClause}`;
      const [rows] = await pool.query(selectSql, params);
      const data = rows.map(row => transformRow(table, row));
      if (single === '1') return res.json({ data: data[0] || null, error: null });
      return res.json({ data, error: null });
    }

    return res.json({ data: null, error: null });
  } catch (err) {
    console.error('UPDATE error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// DELETE
app.delete('/api/:table', requireAuthForBusinessTable, async (req, res) => {
  const { table } = req.params;
  if (!ALLOWED_TABLES.has(table)) {
    return res.json({ data: null, error: { message: `Table "${table}" not found` } });
  }

  try {
    const { filter, order, limit } = req.query;
    const filters = Array.isArray(filter) ? filter : filter ? [filter] : [];
    const orders = Array.isArray(order) ? order : order ? [order] : [];

    const userId = TABLES_WITH_USER_ID.has(table) ? req.user?.id : null;
    const { conditions, params } = parseFilters(filters, table, userId);
    if (conditions.length === 0) {
      return res.json({ data: null, error: { message: 'DELETE requires filter' } });
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const orderClauses = parseOrder(orders, table);
    const orderClause = orderClauses.length > 0 ? `ORDER BY ${orderClauses.join(', ')}` : '';
    const limitClause = limit ? `LIMIT ${parseInt(limit, 10)}` : '';

    const sql = `DELETE FROM ${escapeId(table)} ${whereClause} ${orderClause} ${limitClause}`;
    await pool.query(sql, params);

    // 清理 visit_medications 孤儿关联（就诊/药物被删除后，关联行已无意义）
    if (table === 'health_visits') {
      await pool.query(
        `DELETE vm FROM visit_medications vm
         LEFT JOIN health_visits v ON v.id = vm.visit_id WHERE v.id IS NULL`
      );
    } else if (table === 'health_medications') {
      await pool.query(
        `DELETE vm FROM visit_medications vm
         LEFT JOIN health_medications m ON m.id = vm.medication_id WHERE m.id IS NULL`
      );
    }

    return res.json({ data: null, error: null });
  } catch (err) {
    console.error('DELETE error:', err);
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ══════════════════════════════════════════════════════════════
// SKILL API v1（供 buddy-skill 工具使用，使用 API Key 认证）
// ══════════════════════════════════════════════════════════════

const API_KEY_TABLES = new Set(['tasks', 'task_groups', 'memos', 'task_notes', 'reading_items', 'quick_notes']);

// API Key 认证中间件
async function apiKeyAuth(req, res, next) {
  const apiKey = req.headers['x-api-key'];
  if (!apiKey) {
    return res.status(401).json({
      data: null,
      error: { message: '缺少 X-API-Key 请求头' },
    });
  }
  const result = await getUserByApiKey(apiKey);
  if (!result) {
    return res.status(401).json({
      data: null,
      error: { message: 'API Key 无效或已过期' },
    });
  }
  req.user = result.user;
  req.apiKeyId = result.api_key_id;
  next();
}

// 列出任务
app.get('/api/v1/tasks', apiKeyAuth, async (req, res) => {
  const filters = parseApiFilters(req.query, 'tasks');
  const userId = req.user.id;
  const { sql, params } = buildSelectSql('tasks', userId, filters, {
    order: req.query.order,
    limit: req.query.limit,
  });
  const [rows] = await pool.query(sql, params);
  res.json({ data: rows.map(r => transformRow('tasks', r)), error: null });
});

// 获取单条任务
app.get('/api/v1/tasks/:id', apiKeyAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 必须是数字' } });
  }
  try {
    const [rows] = await pool.query(
      'SELECT * FROM tasks WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );
    const row = rows[0];
    if (!row) {
      return res.json({ data: null, error: { message: '任务不存在或无权限' } });
    }
    res.json({ data: transformRow('tasks', row), error: null });
  } catch (err) {
    res.json({ data: null, error: { message: err.message } });
  }
});

// 创建任务
app.post('/api/v1/tasks', apiKeyAuth, async (req, res) => {
  try {
    const row = { ...req.body, user_id: req.user.id };
    const { sql, params } = buildInsertSql('tasks', [row]);
    const [result] = await pool.query(sql, params);
    res.status(201).json({ data: { ...row, id: result.insertId || row.id }, error: null });
  } catch (err) {
    res.json({ data: null, error: { message: err.message } });
  }
});

// 更新任务
app.patch('/api/v1/tasks/:id', apiKeyAuth, async (req, res) => {
  try {
    const { sql, params } = buildUpdateSql('tasks', req.user.id, parseInt(req.params.id, 10), req.body);
    if (!sql) {
      return res.json({ data: null, error: { message: '没有可更新的字段' } });
    }
    await pool.query(sql, params);
    res.json({ data: { success: true }, error: null });
  } catch (err) {
    res.json({ data: null, error: { message: err.message } });
  }
});

// 删除任务（必须 confirm=true）
app.delete('/api/v1/tasks/:id', apiKeyAuth, async (req, res) => {
  if (req.query.confirm !== 'true') {
    return res.json({
      data: null,
      error: {
        message: '删除任务需要 confirm=true。SKILL 必须先向用户列出计划并取得确认。',
        code: 'CONFIRMATION_REQUIRED',
      },
    });
  }
  try {
    await pool.query(
      'DELETE FROM tasks WHERE id = ? AND user_id = ?',
      [parseInt(req.params.id, 10), req.user.id]
    );
    res.json({ data: { success: true }, error: null });
  } catch (err) {
    res.json({ data: null, error: { message: err.message } });
  }
});

// 批量整理任务（dry_run=true 时只列计划不执行）
app.post('/api/v1/tasks/organize', apiKeyAuth, async (req, res) => {
  try {
    const { plan, dry_run = true } = req.body;

    if (!plan || !Array.isArray(plan) || plan.length === 0) {
      return res.json({ data: null, error: { message: 'plan 必须是包含操作的数组' } });
    }

    // 校验 plan 格式
    for (const op of plan) {
      if (!op.action || !['update', 'delete', 'create'].includes(op.action)) {
        return res.json({
          data: null,
          error: { message: `不支持的操作：${op.action}（仅支持 create/update/delete）` },
        });
      }
    }

    if (dry_run) {
      // dry_run 模式只返回计划预览，不实际执行
      return res.json({
        data: {
          dry_run: true,
          plan,
          affected_tasks: plan.filter(o => o.id).map(o => o.id),
          summary: plan.map(op => describePlanOp(op)),
        },
        error: null,
      });
    }

    // 实际执行：用事务确保原子性
    const conn = await pool.getConnection();
    await conn.beginTransaction();
    try {
      const results = [];
      for (const op of plan) {
        if (op.action === 'update') {
          const { sql, params } = buildUpdateSql('tasks', req.user.id, op.id, op.changes || {});
          if (sql) {
            const [r] = await conn.query(sql, params);
            results.push({ id: op.id, action: 'update', affected: r.affectedRows });
          }
        } else if (op.action === 'delete') {
          const [r] = await conn.query(
            'DELETE FROM tasks WHERE id = ? AND user_id = ?',
            [op.id, req.user.id]
          );
          results.push({ id: op.id, action: 'delete', affected: r.affectedRows });
        } else if (op.action === 'create') {
          const row = { ...op.data, user_id: req.user.id };
          const { sql, params } = buildInsertSql('tasks', [row]);
          const [r] = await conn.query(sql, params);
          results.push({ id: r.insertId || row.id, action: 'create' });
        }
      }
      await conn.commit();
      res.json({ data: { dry_run: false, results }, error: null });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (err) {
    res.json({ data: null, error: { message: err.message } });
  }
});

// v1 GET /reading/meta - 聚合分类与标签（供 iPhone 快捷方式等 API Key 调用方选择用）
// 注意：必须注册在 /reading/:id 之前，否则 meta 会被当成 :id 拦截
// tags 返回对象数组（含 id/name/color）；快捷指令里 name 可直接用于提交
app.get('/api/v1/reading/meta', apiKeyAuth, async (req, res) => {
  try {
    // 分类以 reading_categories 表为准（含空分类），先把条目上的野分类补登进来
    await syncReadingCategoriesFromItems(req.user.id);
    const [catRows] = await pool.query(
      'SELECT name FROM reading_categories WHERE user_id = ? ORDER BY sort_order ASC, id ASC',
      [req.user.id]
    );
    const [tagRows] = await pool.query(
      'SELECT id, name, color FROM task_tags WHERE user_id = ? ORDER BY name',
      [req.user.id]
    );
    res.json({
      data: {
        categories: catRows.map(r => r.name),
        tags: tagRows.map(r => ({ id: Number(r.id), name: r.name, color: r.color })),
      },
      error: null,
    });
  } catch (err) {
    res.json({ data: null, error: { message: err.message } });
  }
});

// 通用列表接口（备忘/阅读/随记）
for (const table of ['memos', 'reading_items', 'quick_notes']) {
  app.get(`/api/v1/${table === 'reading_items' ? 'reading' : table === 'memos' ? 'memos' : 'quick-notes'}`, apiKeyAuth, async (req, res) => {
    const filters = parseApiFilters(req.query, table);
    // 标签过滤：tag/tags=标签名（或 ID），匹配 reading_items.tags JSON 数组
    const tagQ = req.query.tag ?? req.query.tags;
    if (tagQ != null && String(tagQ).trim() !== '' && JSON_COLUMNS[table]?.includes('tags')) {
      const tagIds = await resolveReadingTags(req.user.id, tagQ);
      if (tagIds.length > 0) {
        filters.push({ type: 'json_contains', column: 'tags', value: tagIds });
      } else {
        // 没有匹配的标签 → 结果为空
        return res.json({ data: [], error: null });
      }
    }
    const { sql, params } = buildSelectSql(table, req.user.id, filters, {
      order: req.query.order,
      limit: req.query.limit,
    });
    const [rows] = await pool.query(sql, params);
    res.json({ data: rows.map(r => transformRow(table, r)), error: null });
  });

  app.get(`/api/v1/${table === 'reading_items' ? 'reading' : table === 'memos' ? 'memos' : 'quick-notes'}/:id`, apiKeyAuth, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      return res.json({ data: null, error: { message: 'id 必须是数字' } });
    }
    try {
      const [rows] = await pool.query(
        `SELECT * FROM ${escapeId(table)} WHERE id = ? AND user_id = ?`,
        [id, req.user.id]
      );
      const row = rows[0];
      if (!row) {
        return res.json({ data: null, error: { message: '记录不存在或无权限' } });
      }
      res.json({ data: transformRow(table, row), error: null });
    } catch (err) {
      res.json({ data: null, error: { message: err.message } });
    }
  });

  app.post(`/api/v1/${table === 'reading_items' ? 'reading' : table === 'memos' ? 'memos' : 'quick-notes'}`, apiKeyAuth, async (req, res) => {
    let needAsyncParse = false; // 声明在 try 外层作用域，避免块级作用域引用报错
    try {
      const body = req.body || {};
      let row = { ...body, user_id: req.user.id };

      // ── reading_items 特殊处理 ──────────────────────────────────
      if (table === 'reading_items') {
        // 1) url 兼容分享文本：自动提取真实 URL
        if (row.url) {
          const extracted = extractUrl(row.url);
          if (extracted && extracted !== row.url) {
            row.url = extracted;
          }
        }

        // 2) parsed_data: 直接使用传入的解析结果（跳过服务端解析，避免 IP 限流）
        //    用户传的字段优先级最高，parsed_data 只补空字段
        const parsedData = body.parsed_data || body.parsedData;
        if (parsedData && typeof parsedData === 'object') {
          const meta = extractMetaFromParsedData(parsedData);
          if (meta) {
            if (!row.title && meta.title) row.title = meta.title;
            if (!row.cover_url && meta.cover_url) row.cover_url = meta.cover_url;
            if (!row.platform && meta.platform) row.platform = meta.platform;
            if (!row.summary && meta.summary) row.summary = meta.summary;
          }
        }

        // 3) auto_parse: 服务端自动解析补全（仅当没有 parsed_data 且用户明确要求时才调用）
        //    async_parse=true 时立即返回，后台异步解析补全；否则同步等待解析完成
        const wantAutoParse = body.auto_parse === true || body.autoParse === true || body.auto_parse === 'true';
        const asyncParse = body.async_parse === true || body.asyncParse === true || body.async_parse === 'true';
        const hasParsedData = !!(parsedData && typeof parsedData === 'object');
        if (wantAutoParse && row.url && !hasParsedData) {
          if (asyncParse) {
            needAsyncParse = true;
          } else {
            try {
              const parsed = await parseShare(row.url);
              if (parsed.code === 200) {
                if (!row.title && parsed.title) row.title = parsed.title;
                if (!row.cover_url && parsed.cover_url) row.cover_url = parsed.cover_url;
                if (!row.platform && parsed.platform) row.platform = parsed.platform;
                if (!row.summary && parsed.summary) row.summary = parsed.summary;
              }
            } catch (parseErr) {
              // 解析失败不影响保存，只打日志
              console.error('[auto_parse] 解析失败:', parseErr.message);
            }
          }
        }

        // 4) tags/category：接口可直接传标签名（数组或逗号分隔字符串），自动解析/创建 task_tags 并转成 ID 数组
        if (row.tags != null && (Array.isArray(row.tags) || typeof row.tags === 'string')) {
          row.tags = await resolveReadingTags(req.user.id, row.tags);
        }
        if (typeof row.category === 'string') {
          row.category = row.category.trim();
        }
      }

      // reading_items: is_offline=true 时先置 false，返回后后台异步下载再更新
      const wantOffline = table === 'reading_items' && (row.is_offline === true || row.is_offline === 1 || row.is_offline === 'true');
      if (table === 'reading_items' && wantOffline) {
        row.is_offline = false;
        row.offline_path = null;
      }
      const { sql, params } = buildInsertSql(table, [row]);
      const [result] = await pool.query(sql, params);
      const insertId = result.insertId || row.id;
      res.status(201).json({ data: { ...row, id: insertId, is_offline: wantOffline }, error: null });
      // reading_items: 后台异步触发离线下载
      if (table === 'reading_items' && wantOffline) {
        const pd = body.parsed_data || body.parsedData;
        triggerOfflineDownloadAsync(req.user.id, insertId, row.url, pd && typeof pd === 'object' ? pd : null);
      }
      // reading_items: 后台异步自动解析
      if (table === 'reading_items' && needAsyncParse) {
        triggerAutoParseAsync(req.user.id, insertId, row.url);
      }
    } catch (err) {
      console.error(`[${table}] POST 处理异常:`, err.message);
      if (!res.headersSent) {
        res.json({ data: null, error: { message: err.message } });
      }
    }
  });
}

// v1 PATCH /reading/:id - 更新阅读项（供 Skill/API Key 调用，支持 is_offline 三态）
app.patch('/api/v1/reading/:id', apiKeyAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) {
    return res.json({ data: null, error: { message: 'id 必须是数字' } });
  }
  const body = req.body || {};
  const ALLOWED_FIELDS = [
    'url', 'title', 'summary', 'cover_url', 'platform',
    'category', 'is_read', 'is_starred', 'is_offline', 'tags',
  ];
  // is_offline 三态：传 true→下载、传 false→删文件、不传→不处理
  const hasOfflineKey = Object.keys(body).includes('is_offline') || Object.keys(body).includes('isOffline');
  const offlineKey = Object.keys(body).includes('is_offline') ? 'is_offline' : 'isOffline';
  const wantOfflineTrue = hasOfflineKey && (body[offlineKey] === true || body[offlineKey] === 1 || body[offlineKey] === 'true');
  const wantOfflineFalse = hasOfflineKey && (body[offlineKey] === false || body[offlineKey] === 0 || body[offlineKey] === 'false');

  // 查当前行
  const [rows] = await pool.query(
    'SELECT id, url, offline_path, is_offline FROM reading_items WHERE id = ? AND user_id = ?',
    [id, req.user.id]
  );
  const current = rows[0];
  if (!current) {
    return res.json({ data: null, error: { message: '记录不存在或无权限' } });
  }

  const patch = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === 'isOffline') {
      // isOffline 别名 → is_offline
      if (wantOfflineTrue) { patch.is_offline = false; patch.offline_path = null; }
      else if (wantOfflineFalse) { patch.is_offline = false; patch.offline_path = null; }
      continue;
    }
    if (k === 'is_offline') {
      if (wantOfflineTrue) { patch.is_offline = false; patch.offline_path = null; }
      else if (wantOfflineFalse) { patch.is_offline = false; patch.offline_path = null; }
      continue;
    }
    // tags 支持标签名（数组或逗号分隔字符串）：自动解析/创建 task_tags 后转成 ID 数组
    if (k === 'tags' && (Array.isArray(v) || typeof v === 'string')) {
      const tagIds = await resolveReadingTags(req.user.id, v);
      patch.tags = tagIds;
      continue;
    }
    if (k === 'category' && typeof v === 'string') {
      patch.category = v.trim();
      continue;
    }
    if (ALLOWED_FIELDS.includes(k)) patch[k] = v;
  }

  try {
    if (Object.keys(patch).length > 0) {
      const { sql, params } = buildUpdateSql('reading_items', req.user.id, id, patch);
      if (sql) await pool.query(sql, params);
    }
    res.json({
      data: { success: true, id, is_offline: wantOfflineTrue ? true : (wantOfflineFalse ? false : !!current.is_offline) },
      error: null,
    });
    // 后台异步处理离线
    if (wantOfflineTrue) {
      triggerOfflineDownloadAsync(req.user.id, id, body.url || current.url);
    } else if (wantOfflineFalse && current.offline_path) {
      const del = deleteOfflineFiles(current.offline_path);
      if (!del.ok) {
        console.error(`[offline] 删除失败: reading_id=${id}, err=${del.message}`);
      } else {
        console.log(`[offline] 已删除离线文件: reading_id=${id}, path=${current.offline_path}`);
      }
    }
  } catch (err) {
    console.error('v1 reading PATCH error:', err);
    res.json({ data: null, error: { message: err.message } });
  }
});

// 获取任务分组
app.get('/api/v1/task-groups', apiKeyAuth, async (req, res) => {
  const { sql, params } = buildSelectSql('task_groups', req.user.id, [], { order: 'sort_order:asc' });
  const [rows] = await pool.query(sql, params);
  res.json({ data: rows.map(r => transformRow('task_groups', r)), error: null });
});

// 获取当前用户信息（验证 API Key 用）
app.get('/api/v1/me', apiKeyAuth, async (req, res) => {
  res.json({ data: req.user, error: null });
});

// ══════════════════════════════════════════════════════════════
// SKILL API：加密备忘追加（油猴脚本 / 外部工具调用）
// 客户端 AES-256-CBC 加密 → 服务端解密 → 追加到指定标题的备忘
// ══════════════════════════════════════════════════════════════

const MEMO_ENCRYPTION_KEY = process.env.MEMO_ENCRYPTION_KEY || 'ai-buddy-memo-secret-2026';

// AES-256-CBC 解密
// 密文格式：base64(IV[16字节] + ciphertext)
function decryptMemo(encryptedBase64) {
  const raw = Buffer.from(encryptedBase64, 'base64');
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  const key = crypto.createHash('sha256').update(MEMO_ENCRYPTION_KEY).digest();
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  let decrypted = decipher.update(ciphertext);
  decrypted = Buffer.concat([decrypted, decipher.final()]);
  return decrypted.toString('utf8');
}

app.post('/api/v1/memos/append-encrypted', apiKeyAuth, async (req, res) => {
  const { encrypted, target_title } = req.body || {};
  if (!encrypted) {
    return res.json({ data: null, error: { message: '缺少 encrypted 字段' } });
  }

  let plaintext;
  try {
    plaintext = decryptMemo(encrypted);
  } catch (err) {
    return res.json({ data: null, error: { message: '解密失败：' + err.message } });
  }

  if (!plaintext.trim()) {
    return res.json({ data: null, error: { message: '解密后内容为空' } });
  }

  const memoTitle = (target_title || '未准入加盟商').trim();

  try {
    // 查找同名备忘（未删除）
    const [rows] = await pool.query(
      'SELECT * FROM memos WHERE user_id = ? AND title = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1',
      [req.user.id, memoTitle]
    );

    const now = new Date();
    const ts = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const appendBlock = `\n\n--- ${ts} ---\n${plaintext.trim()}\n`;

    if (rows.length > 0) {
      // 追加到现有备忘
      const memo = rows[0];
      const newContent = (memo.content || '') + appendBlock;
      await pool.query(
        'UPDATE memos SET content = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?',
        [newContent, memo.id, req.user.id]
      );
      res.json({
        data: { id: memo.id, title: memoTitle, action: 'appended', length: newContent.length },
        error: null,
      });
    } else {
      // 创建新备忘
      const [result] = await pool.query(
        'INSERT INTO memos (user_id, title, content, memo_type) VALUES (?, ?, ?, ?)',
        [req.user.id, memoTitle, appendBlock.trimStart(), 'note']
      );
      res.json({
        data: { id: result.insertId, title: memoTitle, action: 'created', length: appendBlock.length },
        error: null,
      });
    }
  } catch (err) {
    res.json({ data: null, error: { message: err.message } });
  }
});

// ══════════════════════════════════════════════════════════════
// SKILL API：社媒内容解析（供 buddy-skill / 外部工具调用）
// ══════════════════════════════════════════════════════════════

app.post('/api/v1/extract', apiKeyAuth, async (req, res) => {
  const input = (req.body?.input || req.body?.text || '').toString();
  if (!input) {
    return res.json({ data: null, error: { message: '缺少 input 字段' } });
  }
  try {
    const result = await parseShare(input);
    if (result.code !== 200) {
      return res.json({ data: result, error: { message: result.message || '解析失败' } });
    }
    return res.json({ data: result, error: null });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

app.post('/api/v1/extract/download', apiKeyAuth, async (req, res) => {
  const input = (req.body?.input || req.body?.text || '').toString();
  if (!input) {
    return res.json({ data: null, error: { message: '缺少 input 字段' } });
  }
  try {
    const result = await parseAndDownload(input);
    return res.json({ data: result, error: result.code === 200 ? null : { message: result.message } });
  } catch (err) {
    return res.json({ data: null, error: { message: err.message } });
  }
});

// ── 工具函数：SKILL API 用的 SQL 构建 ─────────────────────

function parseApiFilters(query, table) {
  const filters = [];
  for (const key of Object.keys(query)) {
    if (key.startsWith('filter_')) {
      const col = key.slice(7);
      if (!validateColumn(table, col)) continue;
      const value = query[key];
      // 数组形式（多个值）= in 查询
      if (Array.isArray(value)) {
        filters.push({ type: 'in', column: col, value });
      } else {
        filters.push({ type: 'eq', column: col, value });
      }
    } else if (key === 'q' && typeof query[key] === 'string') {
      // 简单模糊查询（title 包含关键字）
      filters.push({ type: 'like', column: 'title', value: `%${query[key]}%` });
    } else if (key === 'status' || key === 'priority' || key === 'is_project' || key === 'is_read' || key === 'is_starred' || key === 'category' || key === 'platform') {
      // 常用字段直接作为过滤
      const value = query[key];
      if (Array.isArray(value)) {
        filters.push({ type: 'in', column: key, value });
      } else {
        filters.push({ type: 'eq', column: key, value: value === 'true' ? true : value === 'false' ? false : value });
      }
    }
  }
  return filters;
}

// ── 阅读标签解析 ──────────────────────────────────────────────
// 接口调用方传的 tags 是"标签名"（如 ["抖音","视频"]），而 reading_items.tags
// 存的是 task_tags 表的 ID 数组（网页端渲染依赖 tagMap[tid]）。
// 这里把标签名解析成 ID：已存在则复用，不存在则自动创建（与网页端一致的 10 位随机 ID）。
const READING_TAG_COLORS = ['#6b7280', '#3b82f6', '#8b5cf6', '#ec4899', '#ef4444', '#f59e0b', '#10b981', '#14b8a6', '#0ea5e9', '#f97316'];

async function resolveReadingTags(userId, tags) {
  const list = Array.isArray(tags)
    ? tags
    : String(tags).split(',').map((s) => s.trim()).filter(Boolean);
  const ids = [];
  for (const t of list) {
    if (t === null || t === undefined) continue;
    const name = String(t).trim();
    if (!name) continue;
    // 纯数字且是该用户已有标签 ID → 直接使用
    if (/^\d+$/.test(name)) {
      const [exRows] = await pool.query('SELECT id FROM task_tags WHERE user_id = ? AND id = ?', [userId, name]);
      if (exRows.length > 0) {
        ids.push(Number(name));
        continue;
      }
    }
    // 按名称查找（大小写不敏感）
    const [rows] = await pool.query(
      'SELECT id FROM task_tags WHERE user_id = ? AND LOWER(name) = LOWER(?) LIMIT 1',
      [userId, name]
    );
    if (rows.length > 0) {
      ids.push(Number(rows[0].id));
      continue;
    }
    // 不存在 → 自动创建
    const newId = Math.floor(1000000000 + Math.random() * 9000000000);
    const color = READING_TAG_COLORS[Math.floor(Math.random() * READING_TAG_COLORS.length)];
    try {
      await pool.query(
        'INSERT INTO task_tags (id, user_id, name, color) VALUES (?, ?, ?, ?)',
        [newId, userId, name, color]
      );
      ids.push(newId);
    } catch (e) {
      // 并发撞名 → 再查一次拿已有 ID
      const [again] = await pool.query(
        'SELECT id FROM task_tags WHERE user_id = ? AND LOWER(name) = LOWER(?) LIMIT 1',
        [userId, name]
      );
      if (again.length > 0) ids.push(Number(again[0].id));
    }
  }
  return ids;
}

function buildSelectSql(table, userId, filters, { order, limit } = {}) {
  const conditions = ['`user_id` = ?'];
  const params = [userId];

  for (const f of filters) {
    if (!validateColumn(table, f.column)) continue;
    if (f.column === 'user_id') continue;
    const col = escapeId(f.column);
    if (f.type === 'eq') {
      conditions.push(`${col} = ?`);
      params.push(prepareValue(table, f.column, f.value));
    } else if (f.type === 'in' && Array.isArray(f.value) && f.value.length) {
      const placeholders = f.value.map(() => '?').join(', ');
      conditions.push(`${col} IN (${placeholders})`);
      params.push(...f.value);
    } else if (f.type === 'like') {
      conditions.push(`${col} LIKE ?`);
      params.push(f.value);
    } else if (f.type === 'json_contains' && Array.isArray(f.value) && f.value.length) {
      // JSON 数组列包含任一值（如按标签 ID 过滤 reading_items.tags）
      const parts = f.value.map(() => `JSON_CONTAINS(${col}, ?)`);
      conditions.push(`(${parts.join(' OR ')})`);
      params.push(...f.value.map((v) => JSON.stringify(v)));
    }
  }

  let orderClause = '';
  if (order) {
    const orderClauses = parseOrder([order], table);
    if (orderClauses.length > 0) orderClause = `ORDER BY ${orderClauses.join(', ')}`;
  }
  const limitClause = limit ? `LIMIT ${parseInt(limit, 10)}` : '';

  const sql = `SELECT * FROM ${escapeId(table)} WHERE ${conditions.join(' AND ')} ${orderClause} ${limitClause}`;
  return { sql, params };
}

function buildInsertSql(table, rows) {
  const validCols = TABLE_COLUMNS[table];
  const allKeys = new Set();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (validCols.includes(key)) allKeys.add(key);
    }
  }
  const columns = [...allKeys];
  const valueRows = rows.map(row => columns.map(col => prepareValue(table, col, row[col])));
  const placeholders = valueRows.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ');
  const sql = `INSERT INTO ${escapeId(table)} (${columns.map(c => escapeId(c)).join(', ')}) VALUES ${placeholders}`;
  return { sql, params: valueRows.flat() };
}

function buildUpdateSql(table, userId, id, patch) {
  const validCols = TABLE_COLUMNS[table];
  const setColumns = [];
  const setParams = [];
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'user_id' || key === 'id') continue;
    if (validCols.includes(key)) {
      setColumns.push(`${escapeId(key)} = ?`);
      setParams.push(prepareValue(table, key, value));
    }
  }
  if (['tasks', 'task_groups', 'memos', 'task_notes', 'health_profiles', 'health_medications', 'vault_items'].includes(table) && !patch.updated_at) {
    setColumns.push('`updated_at` = CURRENT_TIMESTAMP');
  }
  if (setColumns.length === 0) return { sql: null, params: [] };
  const sql = `UPDATE ${escapeId(table)} SET ${setColumns.join(', ')} WHERE id = ? AND user_id = ?`;
  return { sql, params: [...setParams, id, userId] };
}

function describePlanOp(op) {
  if (op.action === 'update') {
    const changes = Object.entries(op.changes || {}).map(([k, v]) => `${k}=${v}`).join(', ');
    return `更新任务 ${op.id}: ${changes}`;
  }
  if (op.action === 'delete') {
    return `删除任务 ${op.id}`;
  }
  if (op.action === 'create') {
    return `创建任务: ${op.data?.title || '(无标题)'}`;
  }
  return JSON.stringify(op);
}

// ── visit_medications 表初始化 + 存量数据迁移（幂等，启动时执行一次） ──
async function ensureVisitMedicationsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS visit_medications (
      id BIGINT NOT NULL AUTO_INCREMENT,
      visit_id BIGINT NOT NULL,
      medication_id BIGINT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_visit_med (visit_id, medication_id),
      KEY idx_vm_medication (medication_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // 迁移存量一对一数据：health_medications.visit_id → visit_medications
  await pool.query(`
    INSERT IGNORE INTO visit_medications (visit_id, medication_id)
    SELECT m.visit_id, m.id FROM health_medications m
    WHERE m.visit_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM health_visits v WHERE v.id = m.visit_id)
  `);
}

// ── health_profiles.member_id 自愈迁移（幂等，启动时执行一次） ──
// 健康档案「关联家庭成员」依赖该列。生产库可能因历史环境缺少，这里先查
// information_schema 再加列 + 索引，防止重复 ALTER。
async function ensureHealthProfileMemberColumn() {
  const [[{ cnt }]] = await pool.query(
    `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'health_profiles'
       AND COLUMN_NAME = 'member_id'`
  );
  if (cnt > 0) return;
  await pool.query(`
    ALTER TABLE \`health_profiles\`
      ADD COLUMN \`member_id\` bigint(20) DEFAULT NULL
        COMMENT '关联的家庭成员ID(health_profiles.id 自关联)' AFTER \`relationship\`,
      ADD KEY \`idx_health_profiles_member\` (\`member_id\`)
  `);
  console.log('health_profiles.member_id column ensured');
}

// 标签排序字段（阅读/任务共用 task_tags，排序仅在阅读侧栏使用）
async function ensureTaskTagSortOrder() {
  const [[{ cnt }]] = await pool.query(
    `SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'task_tags'
       AND COLUMN_NAME = 'sort_order'`
  );
  if (cnt > 0) return;
  await pool.query('ALTER TABLE `task_tags` ADD COLUMN `sort_order` int(11) NOT NULL DEFAULT 0');
  console.log('task_tags.sort_order column ensured');
}

// ── 启动服务器 ──────────────────────────────────────────────
Promise.all([
  ensureVisitMedicationsTable(),
  ensureHealthProfileMemberColumn(),
  ensureVisitSharesTable(pool),
  ensureTaskTagSortOrder(),
])
  .then(() => console.log('db schema ready'))
  .catch(err => console.error('db init failed:', err.message))
  .finally(() => {
    app.listen(PORT, '127.0.0.1', () => {
      console.log(`AI-Buddy API server running on http://127.0.0.1:${PORT}`);
      // 启动 RSS 定时抓取（每 30 分钟）
      startRssScheduler(30 * 60 * 1000);
    });
  });
