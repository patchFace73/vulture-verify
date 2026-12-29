# V Verify

> 面向单一所有者的验证信息聚合与业务 2FA 管理工作台。
> Single-owner verification code aggregator and TOTP/HOTP vault, built on Cloudflare Workers or self-hosted with Node.js / Docker.

仓库地址：<https://github.com/patchFace73/vulture-verify>

V Verify 统一汇聚四类相互隔离的收件渠道——**域名邮箱（Cloudflare Email Routing）**、**Outlook Graph**、**Outlook IMAP** 与**受控公网 URL 单响应映射**——确定性提取新鲜度窗口内的验证码与验证链接，同时托管业务 TOTP/HOTP 动态码。它既是同源托管的 Web 工作台，也是面向自动化脚本的受限 API 服务。

本项目基于 `dreamhunter2333/cloudflare_temp_email` 深度改造，产品边界与技术契约已与上游临时邮箱项目不同。

## 特性一览

- **四源隔离，只读取件**：域名邮件经 Cloudflare Email Routing 被动推入；Outlook Graph 与 Outlook IMAP（XOAUTH2，只读 `EXAMINE` / `BODY.PEEK`）按需有界拉取；URL 源按 HTTPS 单响应（JSON / `.eml` / HTML / 纯文本）映射。四个来源严格独立，**严禁跨协议自动探测或失败互回退**；不发信、不回复、不删除或改动上游邮件已读状态。
- **确定性提取与时间诚实**：内置 RE2 线性时间正则引擎（RE2JS）与多语言关键词规则，剥离隐藏节点、引用块和历史回复；同层候选歧义如实返回 `ambiguous`，绝不随机猜码。验证码有效期只绑定邮件**首次可信收件时间**（默认 180–300 秒窗口），重拉、重解析或改已读绝不“续命”；过期、歧义或无可靠时间的邮件仅保留历史查阅，不冒充有效码。
- **取码 API 与长轮询**：`GET /api/v1/code?address=…&wait=0..30` 支持长轮询等待新件，保留前导零字符串；受限 API Key 支持 6 类作用域（`mail:read`、`mail:manage`、`otp:read`、`otp:manage`、`otp:advance`、`credentials:export`）、邮箱范围、过期时间与 RPM 限额。
- **业务 2FA 保险库**：支持 TOTP 与 HOTP（HOTP 仅在显式幂等请求下推进一次计数器，读取与刷新零消耗）；支持 `otpauth://`（含 Ente）、2FAuth schema 1、Aegis / Bitwarden / 2FAS **明文** JSON、Google 迁移二维码（浏览器本地解码，原图不出端）导入与导出。拒绝导入破解第三方加密备份。
- **单所有者与纵深安全**：
  - 无默认账号、无公开注册；唯一所有者离线初始化，可选登录 TOTP 与一次性恢复码。
  - 查看 2FA 密钥、导出凭据、创建 API Key、修改安全设置等敏感操作要求 **5 分钟内独立重新验证**（登录本身不算重验）。
  - 凭据、2FA 密钥与外部账号令牌均以 `MASTER_KEY` 经 AES-GCM 加密落库，支持双密钥轮换与密文重加密；密钥查重使用域分离 HMAC 盲索引。
  - HTML 邮件经 DOMPurify 清洗并在沙箱 iframe 与严格 CSP 中渲染，默认阻断外部资源；URL 源逐跳经 DoH 校验公网地址防 SSRF，跨源重定向强制清除凭据头。
  - 服务图标仅按发件域名识别防冒充；单封/批量删信提供 60 秒撤销窗口，删除地址与邮件保留墓碑防止重拉或 Catch-All 复活；日志只记录脱敏事件码与计数。

## 明确不做什么（Non-Goals）

- 不做多租户、公开注册、匿名公共临时邮箱、套餐配额或营销落地页。
- 不做 AI 大模型提取验证码，不做外发 Webhook 推送。
- 不做发件、回复、转发，不做通用任意 IMAP（IMAP 仅支持 Outlook 官方只读连接）。
- 不做规则页“预置 / 自定义”分区拆分；邮件中的验证链接只展示、不预取、不代点击。

## 架构与目录

```text
域名邮件 → Cloudflare Email Routing ─┐
Graph / IMAP / URL（按需只读拉取）  ─┼→ worker/ (Hono: fetch / email / cron)
                                   │    ├─ D1：元数据、盲索引、密文、限流与提取结果
Web 工作台 / 脚本 API ──────────────┘    └─ R2：原始 MIME、附件与大正文
前端 frontend/dist 由 Static Assets 同源托管

离线逃生形态：bridge/ (独立 Email Worker + D1/R2 outbox) → HTTPS /internal/ingest → runtime/ (Node + SQLite + 本地桶)
```

| 目录 | 说明 |
| --- | --- |
| `worker/` | 唯一业务核心（Hono HTTP、`email` 收件、定时清理、D1/R2、认证与提取规则） |
| `frontend/` | Vue 3 单页工作台与内置 API 文档页（由 Worker 同源托管） |
| `runtime/` | Node.js / Docker 运行时适配（复用 `worker/src` 业务代码，SQLite WAL + 文件桶 + CLI） |
| `bridge/` | 可选收件桥接 Worker（Node 部署时接收 Email Routing 并经 HTTPS 投递到自建实例） |
| `db/migrations/` | 主库迁移（只增不改，配合 `worker/src/schema.ts` 版本门禁） |
| `scripts/` | 所有者初始化、远端文件导入迁移、`.vvbk` 加密备份/恢复、主密钥轮换与验收脚本 |
| `e2e/` | Playwright 黑盒、核心不变量与 A17 无障碍验收 |

## 运行要求

- Node.js `>= 24.24.0`，pnpm `10.30.3`（推荐 `corepack enable` 自动对齐版本）。
- 本地 D1 迁移与离线备份校验需要 `sqlite3`（支持 `-safe` 参数）与 OpenSSL。
- 自建 Docker 形态需要 Docker Engine 与 Compose v2。

## 快速开始（本地开发）

1. 安装依赖：

   ```sh
   pnpm install --frozen-lockfile
   ```

2. 生成本地主密钥 `worker/.dev.vars`（该文件已被 `.gitignore` 忽略，切勿提交）：

   ```sh
   (umask 077; printf 'MASTER_KEY=%s\n' "$(openssl rand -hex 32)" > worker/.dev.vars)
   ```

3. 构建前端、应用本地 D1 迁移并离线初始化唯一所有者（密码 ≥12 位，经 stdin 输入不进入 shell 历史）：

   ```sh
   pnpm build
   pnpm db:migrate
   mkdir -p artifacts/private
   read -rsp "Owner password (>=12 chars): " OWNER_PW; echo
   printf '%s\n' "$OWNER_PW" | node scripts/init-owner.mjs artifacts/private/owner-local.sql
   unset OWNER_PW
   pnpm --dir worker exec wrangler d1 execute v-verify --local --file "$PWD/artifacts/private/owner-local.sql"
   ```

   > `scripts/init-owner.mjs` 不会覆盖已有所有者，也不会覆盖已存在的输出文件；重复生成请换新文件名。

4. 启动本地服务：

   ```sh
   pnpm dev
   ```

   默认访问 `http://localhost:8787`。若修改端口或域名，必须同步将 `worker/wrangler.toml`（或 `worker/.dev.vars`）中的 `APP_ORIGIN` 改为浏览器实际访问的完整 Origin，否则 Cookie / Origin 校验会拒绝登录。本地收件域默认是 `DOMAINS = ["example.test"]`，可在配置中调整。

## 部署

### 方式一：Cloudflare Workers（推荐主形态）

1. **准备资源**：在 Cloudflare 账户创建 D1 数据库与 R2 存储桶，并确保已开通 Email Routing（绑定你的收件域名）。
2. **编写配置**：复制 `worker/wrangler.toml` 为本地私有配置 `worker/wrangler.remote.toml`（请勿把含个人资源 ID 的配置提交到公开仓库），修改：
   - `database_id`、`database_name` 与你的 D1 一致；
   - `bucket_name` 与你的 R2 桶名一致；
   - `APP_ORIGIN` 为最终 HTTPS Origin（如 `https://verify.example.com`），`DOMAINS` 为你的收件域名数组；
   - 绑定自定义域路由（`workers_dev` / `preview_urls` 建议关闭，仅保留受控入口）。
3. **首次远端迁移（文件导入）**：远端 D1 含触发器的迁移批次不能走 `wrangler d1 migrations apply --remote` 的 query 通道（会截断报错），必须使用本仓文件导入脚本。在已被忽略的 `artifacts/private/` 下写入资源描述文件 `source.json`：

   ```json
   {
     "database": "v-verify",
     "bucket": "v-verify-mail",
     "origin": "https://verify.example.com",
     "config": "worker/wrangler.remote.toml"
   }
   ```

   首次初始化（Worker 尚未对外服务）执行：

   ```sh
   pnpm build
   node scripts/cloudflare-migrate.mjs --source artifacts/private/source.json --skip-maintenance-check
   ```

   > **后续带迁移的线上升级**严禁加 `--skip-maintenance-check`：须先部署 `MAINTENANCE_MODE="true"` 版本，待 `/health` 返回维护状态并排空 ≥120 秒，用 `scripts/cloudflare-backup.mjs` 生成 `.vvbk` 加密备份（退出码必须为 0），再通过 `scripts/guarded-migration.mjs` 文件导入迁移，只读核对表结构后退出维护并跑 `scripts/validate-deployment.mjs` 与 `scripts/verify-deployed-assets.mjs`。严禁直接使用 `wrangler d1 migrations apply --remote` 绕过该流程。

4. **设置主密钥**：生成并**离线妥善备份** 32 字节十六进制主密钥（丢失后已加密凭据与 2FA 密钥无法恢复）：

   ```sh
   pnpm --dir worker exec wrangler secret put MASTER_KEY --config wrangler.remote.toml
   ```

5. **初始化所有者并部署**：本地生成密码哈希 SQL 并以文件方式写入远端 D1（远端库**严禁批量灌数或压测**，Cloudflare 全账户共享每日写入配额，删除同样计写入）：

   ```sh
   read -rsp "Owner password (>=12 chars): " OWNER_PW; echo
   printf '%s\n' "$OWNER_PW" | node scripts/init-owner.mjs artifacts/private/owner-remote.sql
   unset OWNER_PW
   pnpm --dir worker exec wrangler d1 execute <你的D1名称> --remote --config wrangler.remote.toml --file "$PWD/artifacts/private/owner-remote.sql" --yes
   pnpm --dir worker exec wrangler deploy --config wrangler.remote.toml --minify
   ```

6. **接通收件与核验**：在 Cloudflare Email Routing 中将收件域名的 Catch-All 或指定地址路由到该 Worker（同一收件路由不要同时指向主 Worker 和 Bridge）；检查 `https://<你的域名>/health` 返回正常后登录 Web 工作台。

### 方式二：Node / Docker 自建

容器内直接复用 `worker/src` 业务代码，数据落在 SQLite（WAL）与本地文件桶中，非 root 运行且根文件系统只读。

1. **生成密钥与私有配置**（`.secrets/` 与 `.env` 均已 gitignore）：

   ```sh
   mkdir -p .secrets backups
   chmod 700 .secrets
   openssl rand -hex 32 > .secrets/master_key
   openssl rand -hex 32 > .secrets/ingest_token
   openssl rand -hex 24 > .secrets/owner_password
   chmod 600 .secrets/*

   cat > .env <<'EOF'
   APP_ORIGIN=http://127.0.0.1:3000
   DOMAINS=["example.test"]
   CATCH_ALL=reject
   EOF
   ```

   公网部署时把 `APP_ORIGIN` 改为浏览器访问的 `https://` Origin，将 `DOMAINS` 改为收件域数组，并在反向代理后按需配置 `TRUSTED_PROXIES`。首次启动 `runtime` 会自动执行数据库迁移，`OWNER_PASSWORD_FILE` 中密码长度须为 12–1024 字符。

2. **构建、初始化所有者并启动**：

   ```sh
   docker compose build
   docker compose run --rm --no-deps verify node runtime/dist/cli.mjs init
   docker compose up -d
   ```

   默认映射到宿主机 `127.0.0.1:3000`（仅回环监听，公网请经 HTTPS 反向代理接入）。所有者密码即 `.secrets/owner_password` 中的值；初始化完成后建议离线备份该密码或立即在界面中修改，并妥善备份 `.secrets/master_key`。

3. **自建收件桥接（可选）**：若自建主机不直接接收 Cloudflare Email Routing，可部署 `bridge/`：复制 `bridge/wrangler.toml` 为本地私有配置，填入独立 D1/R2、Node 实例的公网 HTTPS `/internal/ingest` 地址与 `DOMAINS`，执行 `bridge/migrations` 迁移后设置与 Node 相同的 `INGEST_TOKEN`（`wrangler secret put INGEST_TOKEN`）并部署。

也可以在新目录用脚本一键生成密钥与 `.env` 模板（不会覆盖已有目录）：

```sh
node scripts/prepare-node.mjs --directory /path/to/new-private-dir \
  --origin https://verify.example.com --domains example.com
```

注意该脚本生成的 `.env` 使用单引号供宿主机 shell 使用，**不要原样作为 Compose `env_file`**。

### 备份、恢复与主密钥轮换

- **Docker / Node**：先 `docker compose stop verify`，再用 `docker compose run --rm --no-deps verify node runtime/dist/cli.mjs backup /backup/snapshot-001` 生成校验过的备份；恢复仅限全新空数据卷（`cli.mjs restore`）。
- **Cloudflare**：`scripts/cloudflare-backup.mjs` 生成 `VVBKE2` 头加密的 `.vvbk` 快照（使用独立备份密钥，绝不写入 `MASTER_KEY` 明文）；空实例恢复通过 `scripts/cloudflare-restore.mjs` 离线验签后导入并逐表/逐对象复核 SHA256。主密钥轮换使用 `MASTER_KEY_PREVIOUS` + `scripts/rotate-master-key.mjs` 游标重加密直至无旧钥密文。

## 脚本 API 速览

在 Web 界面「API Key」页创建受限密钥（创建后明文仅展示一次，部分写操作需 5 分钟内重验），然后：

```sh
# 按地址取当前新鲜窗口内的唯一验证码（wait 为 0–30 秒长轮询）
curl -H "Authorization: Bearer $VV_KEY" \
  "https://verify.example.com/api/v1/code?address=you@example.com&wait=30"

# 同一地址存在多个来源时显式指定 source：domain | outlook_graph | imap | url
curl -H "Authorization: Bearer $VV_KEY" \
  "https://verify.example.com/api/v1/code?address=you@example.com&source=domain"
```

返回状态包含 `ok`（唯一有效码）、`not_found`、`ambiguous`（多候选歧义）、`time_unknown` / `time_future` / `time_invalid`（时间不可信）等。Web 界面的「API」页面内置了完整端点说明与示例。

## 开发与测试

CI（`.github/workflows/ci.yml`）在每次推送与 PR 时执行类型检查、构建与全部单元/集成测试：

```sh
pnpm install --frozen-lockfile
pnpm check          # 五端严格 TypeScript 类型检查
pnpm check:recovery # 恢复工具类型检查
pnpm build          # 前端 + Worker 构建
pnpm build:node     # 前端 + Node 运行时构建
pnpm build:bridge   # 收件桥接构建
pnpm test:all       # Worker / 前端 / Node 运行时 / Bridge / 备份格式 / 运维脚本测试
node --test scripts/guarded-migration.test.mjs
```

浏览器黑盒与无障碍验收（`pnpm test:browser`）在本地运行，独占 `127.0.0.1:8788` 并通过 `scripts/browser-suite.mjs` 分批重置合成夹具以避开登录限流，禁止开启重试掩盖失败。

## 安全提示

- 本项目面向**单所有者自用**，请妥善保护 `MASTER_KEY`、`.env`、`worker/.dev.vars` 与 `.secrets/`（权限建议 `0600`），它们均不得提交进 Git。
- 请勿将测试脚本或压测流量指向远端生产 D1；Cloudflare D1 的写行配额按全账户共享计算，删除操作同样计入写入。
- 若发现安全漏洞，请通过 GitHub 仓库的 Security Advisory 报告，不要在公开 Issue 中附带真实密钥、邮件内容或线上凭据。

## 许可证与致谢

- 本仓库代码采用 **MITNC-1.1**（SPDX: `LicenseRef-MITNC-1.1`）许可，全文见 [`LICENSE`](LICENSE)。这是**源码可见（Source-Available）许可证，非 OSI 认可的开源许可证**：允许一般主体使用、修改与再分发，但保留 CMI/署名完整性要求，并对第 2 节定义的 `Excluded Party`（特定 AI 模型训练与不对称限制主体）设有 **No Capture** 使用与训练排除。使用前请阅读并确认接受完整条款。
- 衍生自上游 `dreamhunter2333/cloudflare_temp_email` 的原始部分仍受上游 **MIT License**（Copyright (c) 2023 Dream Hunter）约束，上游许可文本另存于 [`LICENSE.upstream-MIT`](LICENSE.upstream-MIT)。
- 第三方依赖许可文本见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
