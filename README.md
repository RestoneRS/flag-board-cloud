# flag-board-cloud

5v5 腰旗橄榄球战术板的小圈子统一存储版。

- 前端：纯静态 `index.html`，可以放在 GitHub Pages，也可以直接由 Netlify 托管。
- 后端：`netlify/functions/api.mjs`（推荐），或可选的 Cloudflare Worker（`worker/`）。
- 数据：私有 GitHub 仓库中的单个 JSON 文件，通过 GitHub Contents API 读写。
- 鉴权：共享口令换取 HMAC Token，前端用 `Authorization: Bearer <token>` 调用。
- 并发：`revision` 乐观锁 + GitHub 文件 `sha`；409 时前端提供“拉取最新 / 先导出 JSON 再拉取 / 强制覆盖”。

```
浏览器（GitHub Pages 或 Netlify 静态站）
        │  Bearer Token + JSON
        ▼
Netlify Function  /api/*
        │  GitHub Contents API
        ▼
私有仓库 / data/board.json
        │  每次保存一条 commit
        ▼
revision + updatedAt + board
```

为什么默认用 Netlify：`workers.dev` 和部分 Cloudflare 边缘 IP 在国内网络可能被 DNS 污染或重置，而 `netlify.app` 在这个环境可直连。Cloudflare Worker 代码仍保留，网络允许时可以切换。

---

## 目录

```
index.html                    前端
netlify.toml                  Netlify 静态站 + Functions 配置
netlify/functions/api.mjs     Netlify Function 后端
worker/                       可选的 Cloudflare Worker 版本
README.md
```

---

## 一、人工准备（账号与密钥）

### 1. 私有数据仓库

1. GitHub → New repository。
2. 名称例如 `hhu_flag`，可见性 **Private**。
3. 勾选 **Add a README file**，确保有 `main` 分支的初始提交。
4. 不需要手动创建 `data/board.json`；第一次云端保存会自动创建。

### 2. Fine-grained PAT

1. GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token。
2. Repository access：**Only select repositories**，只选数据仓库（如 `hhu_flag`）。
3. Repository permissions → **Contents: Read and write**，其他保持 No access。
4. 复制 `github_pat_...`，即 `GH_TOKEN`。

### 3. Netlify 账号

在 https://app.netlify.com 注册/登录即可，免费计划足够小圈子使用。

---

## 二、部署 Netlify（推荐）

### 1. 把项目推到 GitHub

先在 GitHub 新建一个仓库（公开或私有都可以，代码里不含密钥），例如 `flag-board-cloud`。然后：

```bat
cd /d C:\Users\ycy_b\Desktop\flag-board-cloud
git remote add origin https://github.com/RestoneRS/flag-board-cloud.git
git branch -M main
git push -u origin main
```

如果仓库已有 README，先 `git pull --rebase origin main` 再推。

### 2. Netlify 导入仓库

1. Netlify → Add new site → **Import an existing project**。
2. 选择 GitHub，授权并选中刚推送的仓库。
3. Netlify 会读取根目录的 `netlify.toml`：
   - Build command：`node netlify/build.mjs`
   - Publish directory：`dist`
   - Functions directory：`netlify/functions`
   构建脚本只把 `index.html` 复制到 `dist`。即使代码仓库里同时存在 `data/board.json`，它也不会被当作静态文件公开。
4. 点击 Deploy。

### 3. 设置环境变量

Netlify 站点 → Site configuration → Environment variables，添加：

| 变量 | 值 |
|---|---|
| `TEAM_PASSCODE` | 小圈子共享口令（必填） |
| `SESSION_SECRET` | 32 位以上随机字符串（必填） |
| `GH_TOKEN` | Fine-grained PAT（必填） |
| `GH_OWNER` | 你的 GitHub 用户名，例如 `RestoneRS` |
| `GH_REPO` | 私有数据仓库名，例如 `hhu_flag` |
| `GH_PATH` | `data/board.json` |
| `GH_BRANCH` | `main` |
| `ALLOWED_ORIGINS` | 可选，前端 Origin，逗号分隔 |
| `SESSION_TTL_SECONDS` | 可选，默认 `604800`（7 天） |

生成 `SESSION_SECRET`：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

设置完环境变量后，触发一次重新部署：Deploys → Trigger deploy → Clear cache and deploy site。

### 4. 自检

Netlify 会给你一个地址，例如：

```
https://your-site.netlify.app
```

先测：

```text
https://your-site.netlify.app/api/ping
```

应返回：

```json
{"ok":true,"app":"flag-board"}
```

再测登录（PowerShell）：

```powershell
curl.exe -X POST "https://your-site.netlify.app/api/login" -H "Content-Type: application/json" -d '{"password":"你的TEAM_PASSCODE"}'
```

成功会返回 `token` 和 `expiresAt`。

### 5. 前端用哪个地址

**方式 A：直接用 Netlify 托管的前端（最省事，推荐）**

打开 `https://your-site.netlify.app/`。`index.html` 里的 `FLAG_CLOUD_API_BASE` 保持为空，请求同源 `/api/*`，由 Netlify 重写到 Function，不需要 CORS。

**方式 B：前端继续放 GitHub Pages**

把 `index.html` 放到 GitHub Pages 仓库，并在顶部填写：

```html
window.FLAG_CLOUD_API_BASE = 'https://your-site.netlify.app';
```

或者在 Pages 地址后加参数：

```
https://restoners.github.io/<仓库>/?api=https://your-site.netlify.app
```

如果使用方式 B，建议把 Netlify 的 `ALLOWED_ORIGINS` 设置为：

```text
https://restoners.github.io
```

只写 Origin，不写仓库路径，必须小写。要同时允许本地调试可写：

```text
https://restoners.github.io,http://localhost:8888
```

### 6. 本地调试

```bash
npm install -g netlify-cli
# 或在项目根目录直接 npx netlify-cli ...
netlify login
netlify link       # 关联刚创建的站点
netlify dev        # 默认 http://localhost:8888
```

`netlify dev` 会同时启动静态站和 Functions。环境变量可以先在 Netlify 站点里配置好，再用 `netlify dev` 拉取；也可以在项目根目录创建 `.env`（已加入 `.gitignore`），内容参考 `.env.example`。

本地打开 `http://localhost:8888/` 即可，前端与 `/api` 同源。

---

## 三、接口契约

Netlify 通过 `netlify.toml` 把 `/api/*` 重写到 `/.netlify/functions/api/:splat`，所以前端仍调用 `/api/*`。

| 方法/路径 | 鉴权 | 请求 | 成功响应 | 失败 |
|---|---|---|---|---|
| `GET /api/ping` | 否 | — | `{ok:true, app:"flag-board"}` | — |
| `POST /api/login` | 否 | `{password}` | `{ok:true, token, expiresAt}` | `401 {error:"口令不正确"}` |
| `GET /api/session` | 可选 | — | 未登录 `{authenticated:false,...}`；已登录 `{authenticated:true, revision, updatedAt}` | — |
| `POST /api/logout` | 否 | — | `{ok:true}` | — |
| `GET /api/board` | 是 | — | `{revision, updatedAt, board}`；无文件时 `board:null` | `401`、`502` |
| `PUT /api/board` | 是 | `{baseRevision, board, force?}` | `{ok:true, revision, updatedAt}` | `400`、`401`、`409`、`413`、`502`、`504` |

鉴权头：

```text
Authorization: Bearer <token>
```

409 响应：

```json
{
  "error": "版本冲突",
  "revision": 12,
  "updatedAt": "2026-12-07T00:00:00.000Z"
}
```

保存规则：

1. Function 读取 GitHub 当前文件的 `revision` 和 `sha`。
2. `baseRevision === revision` 或 `force === true` 才写入。
3. 写入携带当前 `sha`；GitHub sha 冲突时，普通保存返回 409，`force` 会重新读取后重试一次。
4. 成功后 `revision + 1`，更新 `updatedAt`，GitHub 生成一条 commit。

数据文件：

```json
{
  "revision": 12,
  "updatedAt": "2026-12-07T00:00:00.000Z",
  "board": {
    "version": 2,
    "savedAt": "2026-12-07T00:00:00.000Z",
    "activePage": 0,
    "pages": [
      { "id": "....", "layoutKey": "small53", "routes": {}, "positions": {} }
    ]
  }
}
```

后端会校验 `board.version === 2`、`pages` 1–10、页面 id、版式、`activePage`。

---

## 四、前端行为

- 首次打开：`GET /api/ping` 确认后端；有本地 Token 则 `GET /api/session` 校验，否则弹口令框。
- 登录成功：`POST /api/login` 拿到 Token，存入 `localStorage` 的 `flag-board-cloud-token`，之后请求自动带 `Authorization: Bearer`。
- 顶部显示 `云端 rN · 时间`，提供“刷新最新”“保存到云端”。
- 401：清除 Token、隐藏云端按钮、重新弹口令框。
- 409：三选一——先导出 JSON 再拉取 / 拉取最新（放弃本地）/ 强制覆盖。
- 本地 `localStorage` 备份、JSON 导入导出、全部绘制与 PDF/PNG 导出保持不变；单格批注保持移除。

---

## 五、常见问题

**`/api/ping` 返回 404**
检查 `netlify.toml` 是否在仓库根目录、Functions 目录是否为 `netlify/functions`，以及部署日志里是否识别到 `api` 函数。

**`502 GitHub 读取失败：401/403`**
`GH_TOKEN` 无效/过期，或 Fine-grained PAT 没有 `hhu_flag` 的 Contents 读写权限。检查 owner、repo、branch、PAT 的仓库选择。

**登录返回 500**
检查 `TEAM_PASSCODE`、`SESSION_SECRET` 是否已在 Netlify 环境变量中设置，并重新部署。

**CORS 报错（前端在 GitHub Pages）**
把 `ALLOWED_ORIGINS` 设置为 `https://restoners.github.io`（小写、无路径），或在 URL 后用 `?api=` 临时调试。方式 A（Netlify 自己托管前端）没有跨域问题。

**504 超时**
Netlify 免费计划同步 Function 约 10 秒上限。GitHub 请求单次超时为 5 秒；网络很慢时重试即可。战术板 JSON 通常远小于限制。

**409 很频繁**
多人几乎同时保存，属于预期保护。先刷新核对再保存，或确认后强制覆盖。

**想回滚数据**
每次保存都是数据仓库的一次 commit，直接在 GitHub 的 `data/board.json` 历史里查看或回滚。

**想限制访问来源**
设置 `ALLOWED_ORIGINS` 后重新部署。注意：如果只允许 GitHub Pages，而你又用 Netlify 托管前端同源访问，同源请求不受 CORS 限制，仍可正常使用。

---

## 六、可选：Cloudflare Worker

`worker/` 保留了同一套接口的实现。只有在访问网络允许 `workers.dev`/Cloudflare 时才建议使用：

```bash
cd worker
npm install
npx wrangler login
npx wrangler deploy
npx wrangler secret put TEAM_PASSCODE
npx wrangler secret put SESSION_SECRET
npx wrangler secret put GH_TOKEN
```

`worker/wrangler.toml` 中配置 `GH_OWNER`/`GH_REPO`/`GH_PATH`/`GH_BRANCH`，可选 `ALLOWED_ORIGINS`。

Worker 版接口与 Netlify 版完全一致。切换时只需把前端的 `CLOUD_API_BASE` 改成 Worker 地址，或使用 `?api=`。如果 `workers.dev` 在当前网络被污染，浏览器会提示“云端接口不可达”，此时继续使用 Netlify 方案即可。

---

## 七、数据仓库与密钥边界

- `GH_TOKEN`、`TEAM_PASSCODE`、`SESSION_SECRET` 只放在 Netlify 环境变量（或 Cloudflare Secrets）中，绝不写进前端或公开仓库。
- 推荐把代码和数据分成两个仓库：前端/代码仓库可以公开，私有仓库只放 `data/board.json`。
- 如果代码和数据放在同一个私有仓库（例如都叫 `hhu_flag`），`netlify/build.mjs` 只把 `index.html` 复制到 `dist` 发布，`data/board.json` 不会被 Netlify 当静态文件公开。
- Token 是无状态 HMAC，`/api/logout` 只让前端清除本地 Token；修改 `SESSION_SECRET` 会让所有已发 Token 失效。
