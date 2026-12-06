# flag-board-cloud

5v5 腰旗橄榄球战术板的小圈子统一存储版：

- 前端：纯静态 `index.html`，可直接托管在 GitHub Pages。
- 后端：Cloudflare Worker（`worker/`），通过 GitHub Contents API 读写私有仓库中的单个 JSON 文件。
- 鉴权：共享口令换取 HMAC 签名 Token，前端用 `Authorization: Bearer <token>` 调用。
- 并发：`revision` 乐观锁；保存带 `baseRevision`，不一致返回 409，前端提供“拉取最新 / 先导出 JSON 再拉取 / 强制覆盖”。

```
GitHub Pages (index.html)
        │  Bearer Token + JSON
        ▼
Cloudflare Worker (worker/src/index.js)
        │  GitHub Contents API
        ▼
私有仓库 flag-board-data / data/board.json
        │  每次保存产生一条 commit
        ▼
revision + updatedAt + board
```

当前目录只包含前端和 Worker，不含任何口令、Token 或数据文件。

---

## 一、你需要人工完成的准备

以下步骤涉及账号、密钥和控制台操作，无法由脚本代办。

### 1. 创建私有数据仓库

1. GitHub → New repository。
2. 名称例如 `flag-board-data`，可见性选 **Private**。
3. 建议勾选 **Add a README file** 或用任意初始提交创建 `main` 分支（Worker 首次写入需要分支已存在）。
4. 不需要手动创建 `data/board.json`；第一次云端保存会自动创建 `data/board.json`，也可以手动建一个空文件。

### 2. 创建 Fine-grained PAT（仅数据仓库）

1. GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token。
2. Resource owner：你的账号。
3. Repository access：**Only select repositories**，只勾选 `flag-board-data`。
4. Permissions → Repository permissions → **Contents: Read and write**；其他保持 No access。
5. 生成后立即复制 `github_pat_...`，它只会显示一次。这个值就是 `GH_TOKEN`。

### 3. 创建公开前端仓库

1. 新建一个 **Public** 仓库，例如 `flag-board-pages`。
2. 把本项目根目录的 `index.html` 放到仓库根目录（`README.md` 可选）。
3. Settings → Pages → Build and deployment → Source 选 **Deploy from a branch**，Branch 选 `main` / `(root)`，保存。
4. 等待部署完成，地址形如 `https://<你的用户名>.github.io/flag-board-pages/`。
   这个地址的 **Origin**（协议 + 域名，不含路径）后面会用于 CORS。

### 4. 创建 Cloudflare Worker

1. 注册/登录 Cloudflare → Compute (Workers) → Workers & Pages → Create → Worker。
2. 可以先创建一个占位 Worker，得到 `https://<worker-name>.<你的子域>.workers.dev`。
3. 代码和变量用下面的命令行方式配置即可，不需要在网页编辑器里粘贴大段代码。

---

## 二、配置并部署 Worker

### 1. 安装依赖

需要 Node.js 20+（Wrangler 4 的要求）。

```bash
cd worker
npm install
```

### 2. 修改 `worker/wrangler.toml` 的非密钥变量

```toml
[vars]
GH_OWNER = "你的 GitHub 用户名"
GH_REPO = "flag-board-data"
GH_PATH = "data/board.json"
GH_BRANCH = "main"

# 推荐限制允许的前端 Origin（只写协议+域名，不要路径）
ALLOWED_ORIGINS = "https://<你的用户名>.github.io"
```

`ALLOWED_ORIGINS` 可以留空：留空时会回显任意 Origin，仍需要有效 Bearer Token 才能读写。多人小圈子建议填上 Pages 的 Origin。

### 3. 登录 Cloudflare 并首次部署

```bash
npx wrangler login      # 会打开浏览器授权，成功后回到终端
npx wrangler deploy     # 首次部署，记下输出的 https://...workers.dev
```

此时 Worker 代码已经上线，但还没有设置 Secrets，登录接口会报 500，这是预期现象。

### 4. 设置 Secrets

逐条执行下面命令。每条命令回车后会提示 `Enter a secret value:`，输入内容时终端不回显，输入完按回车：

```bash
npx wrangler secret put TEAM_PASSCODE     # 给小圈子用的共享口令
npx wrangler secret put SESSION_SECRET    # 32 位以上随机字符串
npx wrangler secret put GH_TOKEN          # 第 1 步的 github_pat_...
```

看到 `Success! Uploaded secret TEAM_PASSCODE` 之类即成功。
如果提示 `Worker not found`，说明首次部署还没完成，先执行第 3 步的 `npx wrangler deploy`。

`SESSION_SECRET` 可以用下面任一方式生成：

```bash
# macOS / Linux / Git Bash
openssl rand -hex 32
# 或 Node
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

可选变量：

- `SESSION_TTL_SECONDS`：Token 有效期，默认 `604800`（7 天）。
- `ALLOWED_ORIGINS`：逗号分隔的允许 Origin 列表。

### 5. 快速自检

```bash
curl https://flag-board-api.<你的子域>.workers.dev/api/ping
# {"ok":true,"app":"flag-board"}
```

---

## 三、配置前端并发布到 GitHub Pages

1. 打开项目根目录的 `index.html`，找到最前面的配置脚本：

```html
<script>
  window.FLAG_CLOUD_API_BASE = '';
</script>
```

2. 填入 Worker 地址（不要以 `/` 结尾）：

```html
<script>
  window.FLAG_CLOUD_API_BASE = 'https://flag-board-api.<你的子域>.workers.dev';
</script>
```

3. 也可以不改文件，用 URL 参数临时覆盖：

```
https://<你的用户名>.github.io/flag-board-pages/?api=https://flag-board-api.<你的子域>.workers.dev
```

优先级：URL 参数 `?api=` > `window.FLAG_CLOUD_API_BASE` > `<meta name="flag-cloud-api">` > 同源 `/api`。

4. 把 `index.html` 提交到公开前端仓库并推送，等待 GitHub Pages 更新。
5. 打开 Pages 地址，输入 `TEAM_PASSCODE` 设置的口令即可。

同源场景：如果以后把前端和 API 放在同一个域名下（例如自托管 Node 服务），把 `window.FLAG_CLOUD_API_BASE` 留空即可继续使用 `/api`。

---

## 四、本地联调

在 `worker/` 下：

```bash
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars，填入 TEAM_PASSCODE / SESSION_SECRET / GH_TOKEN
npm run dev
# 默认 http://127.0.0.1:8787
```

前端可以用 `file://` 打开（会进入本机模式，不连云端），或启动一个静态服务器，再用 `?api=http://127.0.0.1:8787` 指向本地 Worker：

```bash
# 例如
npx serve ..        # 或任意静态服务器
# 打开 http://localhost:3000/?api=http://127.0.0.1:8787
```

`.dev.vars` 已被 `.gitignore` 忽略，不会提交。

---

## 五、接口契约

所有接口返回 JSON；跨域响应包含 CORS 头，并处理 `OPTIONS` 预检。

| 方法/路径 | 鉴权 | 请求 | 成功响应 | 失败 |
|---|---|---|---|---|
| `GET /api/ping` | 否 | — | `{ok:true, app:"flag-board"}` | — |
| `POST /api/login` | 否 | `{password}` | `{ok:true, token, expiresAt}` | `401 {error:"口令不正确"}` |
| `GET /api/session` | 可选 | — | 未登录 `{authenticated:false, revision:null, updatedAt:null}`；已登录 `{authenticated:true, revision, updatedAt}` | — |
| `POST /api/logout` | 否 | — | `{ok:true}` | — |
| `GET /api/board` | 是 | — | `{revision, updatedAt, board}`；文件不存在时 `{revision:0, updatedAt:null, board:null}` | `401`；`502` GitHub 错误 |
| `PUT /api/board` | 是 | `{baseRevision, board, force?}` | `{ok:true, revision, updatedAt}` | `400` 数据非法；`401`；`409 {error, revision, updatedAt}`；`413` 超过约 900KB；`502` |

鉴权头：

```
Authorization: Bearer <token>
```

`PUT /api/board` 的并发规则：

1. 读取私有仓库当前文件的 `revision` 与 `sha`。
2. `baseRevision === revision` 或 `force === true` 才写入。
3. 写入时携带当前 `sha`；若 GitHub 返回 sha 冲突：
   - 普通保存 → 返回 409（附带最新 `revision`、`updatedAt`）。
   - `force:true` → 重新读取最新 sha 后重试，最多 3 次。
4. 写入成功后 `revision + 1`，`updatedAt` 更新，GitHub 生成一条 commit。

数据文件结构：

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

Worker 会校验 `board.version === 2`、`pages` 数量 1–10、页面 id、版式、`activePage` 等基本结构。

---

## 六、前端行为

- 首次打开：`GET /api/ping` 确认后端；有本地 Token 则 `GET /api/session` 校验，无 Token 或失效则弹口令框。
- 登录成功：`POST /api/login` 拿到 Token，存入 `localStorage` 的 `flag-board-cloud-token`，之后所有请求自动带 `Authorization: Bearer`。
- 读取/保存：顶部“刷新最新”“保存到云端”，状态显示 `云端 rN · 时间`。
- 401：清除本地 Token、隐藏云端按钮、重新弹口令框。
- 409：弹窗提供：
  1. 先导出本地 JSON，再拉取最新；
  2. 拉取最新（放弃未保存修改）；
  3. 强制覆盖保存（`force:true`）。
- 本地 `localStorage` 保存/载入、JSON 导入/导出、全部绘制与 PDF/PNG 导出保持不变。

---

## 七、常见问题

**`401 登录已失效`**
Token 过期或 `SESSION_SECRET` 改过。重新输入口令即可。修改 `SESSION_SECRET` 会让所有已发 Token 失效。

**`502 GitHub 读取失败：401/403`**
`GH_TOKEN` 无效、过期，或 Fine-grained PAT 没有该私有仓库的 Contents 读写权限。检查 repo 名、owner、分支和 PAT 的仓库选择。

**`502 GitHub 返回的文件格式异常`**
`GH_PATH` 指向的文件超过 1MB 或不是文本；检查路径是否正确。

**首次保存失败 / 404**
私有仓库必须至少有一个初始提交以创建 `main` 分支；或在仓库中手动创建 `data/board.json`。

**浏览器 CORS 报错**
在 Worker 变量中设置 `ALLOWED_ORIGINS` 为 Pages 的 Origin（例如 `https://name.github.io`，不要带仓库路径），重新部署。

**409 很频繁**
说明多人几乎同时保存；这是预期保护。先“刷新最新”核对再保存，或确认后用“强制覆盖”。

**想查看/回滚历史**
每次保存都是数据仓库的一次 commit。直接在 GitHub 的 `data/board.json` 提交历史中查看或回滚。

---

## 八、推送到 GitHub

项目根目录已初始化为 Git 仓库并完成一次提交。你需要把它推送到自己的公开前端仓库：

```bash
cd flag-board-cloud
git remote add origin https://github.com/<你的用户名>/flag-board-pages.git
git branch -M main
git push -u origin main
```

如果你希望 Worker 代码也单独放在一个仓库，可以复制 `worker/` 到新仓库后按同样方式推送；放在同一个公开仓库的 `worker/` 子目录也完全可行（代码中不含密钥）。

私有数据仓库 `flag-board-data` 只放 `data/board.json`，不要和前端仓库混用。
