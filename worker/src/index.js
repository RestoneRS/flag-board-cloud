/**
 * flag-board Cloudflare Worker
 * 统一战术板数据存于私有 GitHub 仓库的单个 JSON 文件，通过 Contents API 读写。
 *
 * 必需环境变量 / Secrets：
 *   TEAM_PASSCODE     共享口令（Secret）
 *   SESSION_SECRET    登录 Token 的 HMAC 密钥（Secret，建议 32+ 位随机字符串）
 *   GH_TOKEN          GitHub Fine-grained PAT，Contents: Read and write（Secret）
 *   GH_OWNER          GitHub 用户名 / 组织名
 *   GH_REPO           私有数据仓库名
 * 可选：
 *   GH_PATH           数据文件路径，默认 data/board.json
 *   GH_BRANCH         分支，默认 main
 *   SESSION_TTL_SECONDS Token 有效期，默认 7 天
 *   ALLOWED_ORIGINS   允许的前端 Origin，逗号分隔；留空则回显任意 Origin
 *
 * 文件中保存的结构：
 *   { revision, updatedAt, board }
 * 其中 board 为前端的 currentBoardPayload()：{ version, savedAt, activePage, pages }。
 */

const DEFAULT_PATH = 'data/board.json';
const DEFAULT_BRANCH = 'main';
const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_BOARD_BYTES = 900 * 1024; // GitHub Contents API 单文件建议控制在 1 MB 内
const MAX_LOGIN_BYTES = 64 * 1024;
const LAYOUT_KEYS = ['large', 'small43', 'small53'];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || null;
  }
}

/* ---------------- CORS ---------------- */

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  let allowOrigin = '*';
  if (origin) {
    allowOrigin = (!allowed.length || allowed.includes(origin)) ? origin : '';
  }
  const headers = {
    'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  if (allowOrigin) headers['Access-Control-Allow-Origin'] = allowOrigin;
  if (allowOrigin && allowOrigin !== '*') {
    headers['Access-Control-Allow-Credentials'] = 'true';
  }
  return headers;
}

function json(request, env, status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }, corsHeaders(request, env))
  });
}

/* ---------------- Base64 / UTF-8 ---------------- */

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value) {
  const str = String(value || '');
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(String(value || ''));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/* ---------------- 登录 Token（HMAC-SHA256） ---------------- */

function sessionTtl(env) {
  const n = Number(env.SESSION_TTL_SECONDS);
  return Number.isFinite(n) && n >= 60 ? Math.floor(n) : DEFAULT_TTL_SECONDS;
}

async function hmacKey(env) {
  if (!env.SESSION_SECRET || String(env.SESSION_SECRET).length < 16) {
    throw new HttpError(500, '服务端未配置 SESSION_SECRET（至少 16 位）');
  }
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(String(env.SESSION_SECRET)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function mintToken(env) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { v: 1, iat: now, exp: now + sessionTtl(env) };
  const body = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await hmacKey(env);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
  return {
    token: body + '.' + bytesToBase64Url(new Uint8Array(sig)),
    expiresAt: payload.exp
  };
}

async function verifyToken(env, token) {
  if (!env.SESSION_SECRET || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  let valid = false;
  try {
    const key = await hmacKey(env);
    valid = await crypto.subtle.verify(
      'HMAC', key, base64UrlToBytes(parts[1]), encoder.encode(parts[0])
    );
  } catch (_) {
    return false;
  }
  if (!valid) return false;
  try {
    const payload = JSON.parse(decoder.decode(base64UrlToBytes(parts[0])));
    return Number.isFinite(payload.exp) && payload.exp > Math.floor(Date.now() / 1000);
  } catch (_) {
    return false;
  }
}

async function isAuthed(request, env) {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return !!match && await verifyToken(env, match[1].trim());
}

async function requireAuth(request, env) {
  if (!(await isAuthed(request, env))) {
    throw new HttpError(401, '登录已失效，请重新输入共享口令');
  }
}

async function passwordMatches(env, given) {
  const expected = env.TEAM_PASSCODE;
  if (!expected) throw new HttpError(500, '服务端未配置 TEAM_PASSCODE');
  const a = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(String(given))));
  const b = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(String(expected))));
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/* ---------------- GitHub Contents API ---------------- */

function githubConfig(env) {
  if (!env.GH_TOKEN || !env.GH_OWNER || !env.GH_REPO) {
    throw new HttpError(500, '服务端未配置 GH_TOKEN / GH_OWNER / GH_REPO');
  }
  return {
    token: String(env.GH_TOKEN),
    owner: String(env.GH_OWNER),
    repo: String(env.GH_REPO),
    path: String(env.GH_PATH || DEFAULT_PATH).replace(/^\/+/, ''),
    branch: String(env.GH_BRANCH || DEFAULT_BRANCH)
  };
}

function githubHeaders(token) {
  return {
    'Authorization': 'Bearer ' + token,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'flag-board-worker'
  };
}

function githubContentsUrl(cfg) {
  const path = cfg.path.split('/').map(encodeURIComponent).join('/');
  return 'https://api.github.com/repos/' +
    encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo) +
    '/contents/' + path;
}

function githubErrorMessage(status, detail) {
  if (status === 401) return 'GitHub Token 无效（401）';
  if (status === 403) return 'GitHub 权限不足或触发限流（403）' + (detail ? '：' + detail : '');
  return 'HTTP ' + status + (detail ? '：' + detail : '');
}

async function githubRead(env) {
  const cfg = githubConfig(env);
  const url = githubContentsUrl(cfg) + '?ref=' + encodeURIComponent(cfg.branch);
  const res = await fetch(url, { headers: githubHeaders(cfg.token) });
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
    const text = decoder.decode(base64ToBytes(data.content.replace(/\s+/g, '')));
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

async function githubWrite(env, inputBoard, baseRevision, force) {
  const cfg = githubConfig(env);
  validateBoard(inputBoard);
  const attempts = force ? 3 : 1;
  let last = null;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const current = await githubRead(env);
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
    if (encoder.encode(text).length > MAX_BOARD_BYTES) {
      throw new HttpError(413, '战术板数据超过 GitHub 单文件限制（约 900KB）');
    }

    const body = {
      message: 'flag-board: r' + next.revision + ' ' + next.updatedAt,
      content: bytesToBase64(encoder.encode(text)),
      branch: cfg.branch
    };
    if (current.exists && current.sha) body.sha = current.sha;

    const res = await fetch(githubContentsUrl(cfg), {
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
      continue; // force：重新读取最新 sha 后再写
    }
    if (shaConflict) {
      let latest = current;
      try { latest = await githubRead(env); } catch (_) {}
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

/* ---------------- 请求体 ---------------- */

async function readJson(request, maxBytes) {
  const length = Number(request.headers.get('Content-Length') || 0);
  if (length > maxBytes) throw new HttpError(413, '请求体过大');
  const text = await request.text();
  if (encoder.encode(text).length > maxBytes) throw new HttpError(413, '请求体过大');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new HttpError(400, 'JSON 格式错误');
  }
}

/* ---------------- 路由 ---------------- */

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/ping' && method === 'GET') {
    return json(request, env, 200, { ok: true, app: 'flag-board' });
  }

  if (path === '/api/login' && method === 'POST') {
    const body = await readJson(request, MAX_LOGIN_BYTES);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!password) throw new HttpError(400, '请输入共享口令');
    if (!(await passwordMatches(env, password))) {
      throw new HttpError(401, '口令不正确');
    }
    const minted = await mintToken(env);
    return json(request, env, 200, {
      ok: true,
      token: minted.token,
      expiresAt: minted.expiresAt
    });
  }

  if (path === '/api/logout' && method === 'POST') {
    // Token 为无状态 HMAC，服务端无需保存；前端清除本地 Token 即可
    return json(request, env, 200, { ok: true });
  }

  if (path === '/api/session' && method === 'GET') {
    if (!(await isAuthed(request, env))) {
      return json(request, env, 200, {
        authenticated: false,
        revision: null,
        updatedAt: null
      });
    }
    let revision = null;
    let updatedAt = null;
    try {
      const current = await githubRead(env);
      revision = current.revision;
      updatedAt = current.updatedAt;
    } catch (_) {
      // GitHub 暂时不可用时仍允许进入应用；读取失败会在 /api/board 明确提示
    }
    return json(request, env, 200, {
      authenticated: true,
      revision,
      updatedAt
    });
  }

  if (path === '/api/board' && method === 'GET') {
    await requireAuth(request, env);
    const current = await githubRead(env);
    return json(request, env, 200, {
      revision: current.revision,
      updatedAt: current.updatedAt,
      board: current.board
    });
  }

  if (path === '/api/board' && method === 'PUT') {
    await requireAuth(request, env);
    const body = await readJson(request, MAX_BOARD_BYTES + 64 * 1024);
    const baseRevision = Number(body.baseRevision);
    if (!Number.isInteger(baseRevision) || baseRevision < 0) {
      throw new HttpError(400, 'baseRevision 不合法');
    }
    const result = await githubWrite(env, body.board, baseRevision, body.force === true);
    return json(request, env, 200, {
      ok: true,
      revision: result.revision,
      updatedAt: result.updatedAt
    });
  }

  return json(request, env, 404, { error: '接口不存在' });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    try {
      return await handle(request, env);
    } catch (err) {
      if (err instanceof HttpError) {
        return json(request, env, err.status,
          Object.assign({ error: err.message }, err.extra || {}));
      }
      console.error(err && err.stack || err);
      return json(request, env, 500, { error: '服务器内部错误' });
    }
  }
};
