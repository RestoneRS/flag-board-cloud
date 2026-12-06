/**
 * Netlify Function：flag-board 统一战术板 API
 *
 * 与 Cloudflare Worker 版保持同一套接口和语义：
 *   GET  /api/ping
 *   POST /api/login       { password } -> { token, expiresAt }
 *   GET  /api/session     -> { authenticated, revision, updatedAt }
 *   POST /api/logout
 *   GET  /api/board       -> { revision, updatedAt, board }
 *   PUT  /api/board       { baseRevision, board, force? }
 *
 * 数据存私有 GitHub 仓库的单个 JSON 文件，使用 Contents API 读写。
 * 必需环境变量（Netlify Site settings → Environment variables）：
 *   TEAM_PASSCODE / SESSION_SECRET / GH_TOKEN / GH_OWNER / GH_REPO
 * 可选：
 *   GH_PATH（默认 data/board.json）、GH_BRANCH（默认 main）
 *   SESSION_TTL_SECONDS（默认 604800）、ALLOWED_ORIGINS（逗号分隔）
 */

import crypto from 'node:crypto';

const DEFAULT_PATH = 'data/board.json';
const DEFAULT_BRANCH = 'main';
const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_BOARD_BYTES = 900 * 1024;
const MAX_LOGIN_BYTES = 64 * 1024;
const LAYOUT_KEYS = ['large', 'small43', 'small53'];
const GITHUB_TIMEOUT_MS = 4000; // Netlify 免费计划同步函数约 10 秒上限，留出余量

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || null;
  }
}

/* ---------------- CORS ---------------- */

function corsHeaders(event) {
  const headers = event.headers || {};
  const origin = headers.origin || headers.Origin || '';
  const allowed = String(process.env.ALLOWED_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  let allowOrigin = '*';
  if (origin) {
    allowOrigin = (!allowed.length || allowed.includes(origin)) ? origin : '';
  }
  const out = {
    'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  if (allowOrigin) out['Access-Control-Allow-Origin'] = allowOrigin;
  if (allowOrigin && allowOrigin !== '*') {
    out['Access-Control-Allow-Credentials'] = 'true';
  }
  return out;
}

function respond(event, statusCode, data) {
  return {
    statusCode,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }, corsHeaders(event)),
    body: JSON.stringify(data)
  };
}

/* ---------------- Token ---------------- */

function sessionTtl() {
  const n = Number(process.env.SESSION_TTL_SECONDS);
  return Number.isFinite(n) && n >= 60 ? Math.floor(n) : DEFAULT_TTL_SECONDS;
}

function hmacSecret() {
  const secret = process.env.SESSION_SECRET;
  if (!secret || String(secret).length < 16) {
    throw new HttpError(500, '服务端未配置 SESSION_SECRET（至少 16 位）');
  }
  return String(secret);
}

function mintToken() {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + sessionTtl();
  const payload = Buffer.from(JSON.stringify({ v: 1, iat: now, exp: expiresAt }))
    .toString('base64url');
  const sig = crypto.createHmac('sha256', hmacSecret()).update(payload).digest('base64url');
  return { token: payload + '.' + sig, expiresAt };
}

function verifyToken(token) {
  if (!process.env.SESSION_SECRET || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  let given;
  try {
    given = Buffer.from(parts[1], 'base64url');
  } catch (_) {
    return false;
  }
  const expected = crypto.createHmac('sha256', String(process.env.SESSION_SECRET))
    .update(parts[0]).digest();
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return false;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return Number.isFinite(payload.exp) && payload.exp > Math.floor(Date.now() / 1000);
  } catch (_) {
    return false;
  }
}

function bearerToken(event) {
  const headers = event.headers || {};
  const header = headers.authorization || headers.Authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function isAuthed(event) {
  return verifyToken(bearerToken(event));
}

function requireAuth(event) {
  if (!isAuthed(event)) {
    throw new HttpError(401, '登录已失效，请重新输入共享口令');
  }
}

function passwordMatches(given) {
  const expected = process.env.TEAM_PASSCODE;
  if (!expected) throw new HttpError(500, '服务端未配置 TEAM_PASSCODE');
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

/* ---------------- GitHub Contents API ---------------- */

function githubConfig() {
  const token = process.env.GH_TOKEN;
  const owner = process.env.GH_OWNER;
  const repo = process.env.GH_REPO;
  if (!token || !owner || !repo) {
    throw new HttpError(500, '服务端未配置 GH_TOKEN / GH_OWNER / GH_REPO');
  }
  return {
    token: String(token),
    owner: String(owner),
    repo: String(repo),
    path: String(process.env.GH_PATH || DEFAULT_PATH).replace(/^\/+/, ''),
    branch: String(process.env.GH_BRANCH || DEFAULT_BRANCH)
  };
}

function githubHeaders(token) {
  return {
    'Authorization': 'Bearer ' + token,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'flag-board-netlify'
  };
}

function githubContentsUrl(cfg) {
  const path = cfg.path.split('/').map(encodeURIComponent).join('/');
  return 'https://api.github.com/repos/' +
    encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo) +
    '/contents/' + path;
}

async function fetchGitHub(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_TIMEOUT_MS);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new HttpError(504, 'GitHub 请求超时，请重试');
    }
    throw new HttpError(502, 'GitHub 连接失败：' + (err && err.message ? err.message : '网络错误'));
  } finally {
    clearTimeout(timer);
  }
}

function githubErrorMessage(status, detail) {
  if (status === 401) return 'GitHub Token 无效（401）';
  if (status === 403) return 'GitHub 权限不足或触发限流（403）' + (detail ? '：' + detail : '');
  return 'HTTP ' + status + (detail ? '：' + detail : '');
}

async function githubRead() {
  const cfg = githubConfig();
  const url = githubContentsUrl(cfg) + '?ref=' + encodeURIComponent(cfg.branch);
  const res = await fetchGitHub(url, { headers: githubHeaders(cfg.token) });
  if (res.status === 404) {
    return { exists: false, sha: null, revision: 0, updatedAt: null, board: null };
  }
  if (!res.ok) {
    let detail = '';
    try { const body = await res.json(); detail = body && body.message ? body.message : ''; } catch (_) {}
    throw new HttpError(502, 'GitHub 读取失败：' + githubErrorMessage(res.status, detail));
  }
  const data = await res.json();
  if (!data || data.type !== 'file' || typeof data.content !== 'string' || !data.content) {
    throw new HttpError(502, 'GitHub 返回的文件格式异常（需为小于 1MB 的文本文件）');
  }
  let parsed;
  try {
    const text = Buffer.from(String(data.content).replace(/\s+/g, ''), 'base64').toString('utf8');
    parsed = JSON.parse(text);
  } catch (_) {
    throw new HttpError(502, '云端 board.json 不是合法 JSON');
  }
  return {
    exists: true,
    sha: data.sha || null,
    revision: Number.isInteger(parsed && parsed.revision) && parsed.revision >= 0
      ? parsed.revision : 0,
    updatedAt: parsed && typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    board: parsed && parsed.board !== undefined ? parsed.board : null
  };
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validateBoard(board) {
  if (!isPlainObject(board)) throw new HttpError(400, 'board 必须是对象');
  if (board.version !== 2) throw new HttpError(400, 'board.version 必须为 2');
  if (!Array.isArray(board.pages) || board.pages.length < 1 || board.pages.length > 10) {
    throw new HttpError(400, 'pages 数量必须为 1–10');
  }
  for (const page of board.pages) {
    if (!isPlainObject(page)) throw new HttpError(400, '页面格式不合法');
    if (typeof page.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(page.id)) {
      throw new HttpError(400, '页面 id 不合法');
    }
    if (!LAYOUT_KEYS.includes(page.layoutKey)) throw new HttpError(400, '页面版式不合法');
    if (!isPlainObject(page.routes) || !isPlainObject(page.positions)) {
      throw new HttpError(400, '页面 routes / positions 必须是对象');
    }
  }
  if (!Number.isInteger(board.activePage) ||
      board.activePage < 0 || board.activePage >= board.pages.length) {
    throw new HttpError(400, 'activePage 不合法');
  }
}

async function githubWrite(inputBoard, baseRevision, force) {
  const cfg = githubConfig();
  validateBoard(inputBoard);
  const attempts = force ? 2 : 1; // Netlify 函数有执行时限，force 最多重试一次
  let last = null;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const current = await githubRead();
    last = current;
    if (!force && baseRevision !== current.revision) {
      throw new HttpError(409, '版本冲突', {
        revision: current.revision,
        updatedAt: current.updatedAt
      });
    }

    const next = {
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
      board: inputBoard
    };
    const text = JSON.stringify(next);
    if (Buffer.byteLength(text, 'utf8') > MAX_BOARD_BYTES) {
      throw new HttpError(413, '战术板数据超过 GitHub 单文件限制（约 900KB）');
    }

    const body = {
      message: 'flag-board: r' + next.revision + ' ' + next.updatedAt,
      content: Buffer.from(text, 'utf8').toString('base64'),
      branch: cfg.branch
    };
    if (current.exists && current.sha) body.sha = current.sha;

    const res = await fetchGitHub(githubContentsUrl(cfg), {
      method: 'PUT',
      headers: Object.assign({ 'Content-Type': 'application/json' }, githubHeaders(cfg.token)),
      body: JSON.stringify(body)
    });

    if (res.ok) {
      return { revision: next.revision, updatedAt: next.updatedAt };
    }

    let detail = '';
    try { const data = await res.json(); detail = data && data.message ? data.message : ''; } catch (_) {}
    const shaConflict = res.status === 409 ||
      (res.status === 422 && /sha|match|conflict|already exists/i.test(detail));
    if (shaConflict && force && attempt < attempts - 1) {
      continue;
    }
    if (shaConflict) {
      let latest = current;
      try { latest = await githubRead(); } catch (_) {}
      throw new HttpError(409, '版本冲突', {
        revision: latest.revision,
        updatedAt: latest.updatedAt
      });
    }
    throw new HttpError(502, 'GitHub 写入失败：' + githubErrorMessage(res.status, detail));
  }

  throw new HttpError(409, '版本冲突', {
    revision: last ? last.revision : null,
    updatedAt: last ? last.updatedAt : null
  });
}

/* ---------------- 请求体 / 路由 ---------------- */

function readJson(event, maxBytes) {
  let text = event.body || '';
  if (event.isBase64Encoded) {
    text = Buffer.from(text, 'base64').toString('utf8');
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new HttpError(413, '请求体过大');
  }
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new HttpError(400, 'JSON 格式错误');
  }
}

function normalizePath(rawPath) {
  let path = String(rawPath || '/');
  path = path.replace(/^\/\.netlify\/functions\/api/, '').replace(/^\/api/, '');
  return path || '/';
}

async function route(event) {
  const method = event.httpMethod;
  const path = normalizePath(event.path);

  if (method === 'GET' && path === '/ping') {
    return respond(event, 200, { ok: true, app: 'flag-board' });
  }

  if (method === 'POST' && path === '/login') {
    const body = readJson(event, MAX_LOGIN_BYTES);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!password) throw new HttpError(400, '请输入共享口令');
    if (!passwordMatches(password)) throw new HttpError(401, '口令不正确');
    const minted = mintToken();
    return respond(event, 200, {
      ok: true,
      token: minted.token,
      expiresAt: minted.expiresAt
    });
  }

  if (method === 'POST' && path === '/logout') {
    return respond(event, 200, { ok: true });
  }

  if (method === 'GET' && path === '/session') {
    if (!isAuthed(event)) {
      return respond(event, 200, {
        authenticated: false,
        revision: null,
        updatedAt: null
      });
    }
    let revision = null;
    let updatedAt = null;
    try {
      const current = await githubRead();
      revision = current.revision;
      updatedAt = current.updatedAt;
    } catch (_) {
      // GitHub 暂时不可用时不阻塞进入应用，/api/board 会给出明确错误
    }
    return respond(event, 200, {
      authenticated: true,
      revision,
      updatedAt
    });
  }

  if (method === 'GET' && path === '/board') {
    requireAuth(event);
    const current = await githubRead();
    return respond(event, 200, {
      revision: current.revision,
      updatedAt: current.updatedAt,
      board: current.board
    });
  }

  if (method === 'PUT' && path === '/board') {
    requireAuth(event);
    const body = readJson(event, MAX_BOARD_BYTES + 64 * 1024);
    const baseRevision = Number(body.baseRevision);
    if (!Number.isInteger(baseRevision) || baseRevision < 0) {
      throw new HttpError(400, 'baseRevision 不合法');
    }
    const result = await githubWrite(body.board, baseRevision, body.force === true);
    return respond(event, 200, {
      ok: true,
      revision: result.revision,
      updatedAt: result.updatedAt
    });
  }

  return respond(event, 404, { error: '接口不存在' });
}

export async function handler(event) {
  const method = event.httpMethod || '';
  if (method === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: corsHeaders(event),
      body: ''
    };
  }
  try {
    return await route(event);
  } catch (err) {
    if (err instanceof HttpError) {
      return respond(event, err.status,
        Object.assign({ error: err.message }, err.extra || {}));
    }
    console.error(err && err.stack || err);
    return respond(event, 500, { error: '服务器内部错误' });
  }
}
