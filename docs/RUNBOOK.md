# 部署、开发与运维手册（RUNBOOK）

本文档面向本地开发、4 容器 Docker Compose 生产部署、Caddy HTTPS 反向代理配置、存量 `hongbi-v3_*` 数据卷零迁移接管及备份恢复。系统架构与 OpenAPI 契约见 [`ARCHITECTURE.md`](./ARCHITECTURE.md)。

---

## 1. 环境要求

- **Docker 部署（生产推荐）**：Docker Engine + Docker Compose v2
- **本地开发**：
  - **Go**：`>= 1.24`（`backend-go` 单体内核）
  - **Node.js**：`>= 22.19.0` + `pnpm@12.17.0`（仅前端 `apps/web` 与 `packages/schema`）
  - **Python（本地不走 Docker 运行 `py-tools` 时）**：Python `3.12+` 与 `uv`
  - **数据库**：PostgreSQL 16（含 `pgvector` 扩展，镜像 `pgvector/pgvector:pg16`；**不再需要 Redis**）

---

## 2. 环境变量配置（`.env`）

复制示例模板并生成高强度随机密钥（**严禁将 `.env`、真实密钥、`data/` 或学生作业提交到 Git**）：

```bash
cp .env.example .env
openssl rand -hex 32   # 填入 KEY_ENCRYPTION_KEY
```

核心环境变量说明：

| 变量 | 说明 | 示例 / 建议 |
|---|---|---|
| `POSTGRES_PASSWORD` | Compose 启动 PostgreSQL 的密码 | 强随机密码 |
| `DATABASE_URL` | 非 Compose 部署可直接提供完整连接串（Compose 使用 `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`） | `postgres://hongbi:pass@127.0.0.1:5432/hongbi` |
| `VNEXT_DATABASE_URL` | 必需的独立 PostgreSQL 库。Compose 对缺省值和旧 `.env` 的空值都使用右侧默认值，密码来自 `PGPASSWORD` | `postgres://hongbi@postgres:5432/hongbi_vnext?sslmode=disable` |
| `KEY_ENCRYPTION_KEY` | **64 位 hex（32 字节）**，AES-256-GCM 加密落库模型密钥（升级时必须保持不变） | `openssl rand -hex 32` |
| `BOOTSTRAP_ADMIN_USERNAME` / `BOOTSTRAP_ADMIN_PASSWORD` | 首次启动自动引导管理员（密码 12–256 位）；已有可用管理员时自动忽略 | `admin` / 强随机密码 |
| `GO_PORT` / `WEB_PORT` | `hongbi-core` 与 `web` 在宿主机回环网卡暴露端口 | 默认 `8083` / `8080` |
| `PY_TOOLS_UDS` / `PY_TOOLS_URL` | 留空 `PY_TOOLS_UDS` 时直连 `PY_TOOLS_URL`（本地开发推荐）；非空时强制走 UDS（不自动回退 HTTP，Compose 默认注入 `/run/py-tools/py.sock`） | 本机：`PY_TOOLS_URL=http://127.0.0.1:8010`；Compose：`/run/py-tools/py.sock` |
| `RIVER_WORKERS_ENABLED` / `RIVER_DEFAULT_CONCURRENCY` / `RIVER_ANCHOR_CONCURRENCY` | 内置 River 队列开关与并发槽位（默认启用，`default=3`、`anchor=2`） | `true` / `3` / `2` |
| `STORAGE_DRIVER` / `STORAGE_ROOT` | 存储驱动（`local` 或 `s3`；留空且设置 `S3_BUCKET` 时自动启用 `s3`）与本地存储根目录 | 本地：`local` + `/app/data` |
| `S3_BUCKET` / `S3_ENDPOINT` / `S3_REGION` / `S3_PATH_STYLE` / `S3_PREFIX` | 纯 Go AWS SigV4 对象存储配置（兼容 AWS S3 / MinIO / Cloudflare R2，同时兼容 `STORAGE_S3_*` 与 `AWS_REGION` 别名；缺参时启动前快速失败且零密钥泄漏） | R2：`S3_REGION=auto`、`S3_ENDPOINT=https://<acct>.r2.cloudflarestorage.com`；MinIO：`S3_PATH_STYLE=true` |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` / `S3_SESSION_TOKEN` | S3 访问凭证与可选临时会话令牌（兼容 `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`） | 仅存入 `.env`，严禁提交 Git |
| `STUDENT_AI_GLOBAL_DAILY_LIMIT` / `STUDENT_AI_GLOBAL_DAILY_BUDGET_USD` | 学生端调用共享 AI 模型的全校单日总次数与总美元预算上限（PG16 `ai_usage_quotas` 跨实例原子并发控制） | 默认 `2000` 次 / `$10` |
| `STUDENT_AI_DAILY_LIMIT` / `STUDENT_AI_DAILY_BUDGET_USD` | 已入班学生单账号单日共享 AI 请求次数与美元限额（超限返回 `429`，不影响错题查看与手动订正） | 默认 `40` 次 / `$1` |
| `STUDENT_AI_UNENROLLED_ENABLED` / `STUDENT_AI_UNENROLLED_DAILY_LIMIT` / `STUDENT_AI_UNENROLLED_DAILY_BUDGET_USD` | 无班级自助注册学生共享 AI 独立开关与低体验配额 | 默认 `true` / `5` 次 / `$0.15` |
| `PUBLIC_ORIGIN` | 浏览器访问的精确 Origin（严格同源校验） | 本地：`http://localhost:8080`；生产：`https://your-domain.example` |
| `COOKIE_SECURE` | 会话 Cookie 是否强制 HTTPS（`HttpOnly` + `SameSite=Strict` 始终启用） | 本机 HTTP 设 `false`，生产 HTTPS 必设 `true` |
| `TRUST_PROXY` | 可信反向代理 IP/CIDR（Compose 内 `edge` 网段自动设为 `172.30.0.0/24`） | 直连设 `false` |
| `APP_BRAND_NAME` / `APP_BRAND_MARK` / `APP_BRAND_SLOGAN` / `APP_BRAND_SUBTITLE` | 可选运行时品牌覆盖（修改后重启 `hongbi-core` 生效） | 留空使用默认品牌「唯智学鉴工坊」 |

---

## 3. 4 容器 Docker Compose 部署（推荐）

仓库根目录的 `docker-compose.yml` 收敛为 **4 个常驻容器**（正式下线旧 `api`、`worker`、`migrate`、`redis` 与 `redis_data`）：

- `postgres`（`pgvector/pgvector:pg16`，数据卷 `postgres_data`）
- `py-tools`（只读根文件系统、`cap_drop: [ALL]`、`mem_limit: 1g`、`pids_limit: 64`，挂载 `assets_data:ro`、`py_tools_work`、`py_tools_uds`）
- `hongbi-core`（Go Scratch 镜像、只读根文件系统、`cap_drop: [ALL]`、`mem_limit: 512m`、`GOMEMLIMIT: 420MiB`、`pids_limit: 128`、`stop_grace_period: 30s`，启动自动运行 legacy、vNext 和 River 迁移与 `-healthcheck`）
- `web`（Nginx 1.27 反代 `/api/` 与 `/api/(batches|papers)/:id/events` SSE 至 `http://hongbi-core:8083`，最大请求体 `76m`，SSE `proxy_read_timeout 3600s`）

```bash
# 1. 校验 Compose 配置语法
docker compose config -q

# 2. 构建并后台启动 4 容器全栈
docker compose up -d --build

# 3. 检查服务存活（Liveness）与关键依赖就绪状态（Readiness）
docker compose ps
curl -s http://127.0.0.1:8080/api/health   # 轻量存活探针（别名 /api/livez，不因下游短暂抖动重启容器）
curl -s http://127.0.0.1:8080/api/ready    # 2s 有界超时就绪探针（别名 /api/readyz，校验 legacy PG + vNext + py-tools + River，异常返回 503 脱敏组件状态）
```

> **存活探针 vs 就绪探针约定**：
> - `GET /api/health`（及 `GET /api/livez`、`hongbi-core -healthcheck`）仅验证 `hongbi-core` 进程与 HTTP 服务存活，供容器存活检查使用，避免下游短暂抖动引发级联重启风暴；
> - `GET /api/ready`（及 `GET /api/readyz`、`hongbi-core -readycheck`）在 `2s` 有界超时内并发检查 legacy PG（`SELECT 1`）、vNext（实际路由连接池、迁移清单与关键表及视图的读取权限）、`py-tools`（`/health`）与 River 队列状态，任一不可用时返回 `503 Service Unavailable` 与 `{"ok":false,"status":"degraded","components":{...}}`，依赖恢复后自动恢复 `200 OK`。

### Wave 4-B 发布与回退

1. 切换前暂停写入，备份现有两库和附件（见第 7 节），记录当前镜像版本、配置和卷名。首次引入 vNext 时只需备份已有数据。若使用站点自备的 `docker-compose.prod.yml`，所有 Compose 命令均带上 `-f docker-compose.yml -f docker-compose.prod.yml`，先用 `config -q` 校验合并结果。
2. 新卷通过 `deploy/postgres-init/10-vnext.sql` 创建独立库。已有卷启动时 PostgreSQL 会跳过初始化目录，Compose 通过一次性任务 `vnext-init` 重放同一脚本，只补建缺失的 `hongbi_vnext`。任务成功退出后 core 才启动。可用 `docker compose logs vnext-init hongbi-core` 排查。自定义 `VNEXT_DATABASE_URL` 指向外部库时需预先创建专用空库并授权建表。
3. 启动与 `-migrate-only` 在迁移前检查两个 DSN 和实际连接的 `current_database()`、`pg_control_system().system_identifier`。同实例同库、身份无法确认、连接或迁移失败均会退出。受限账号需由 DBA 在各自目标库授予 `EXECUTE ON FUNCTION pg_catalog.pg_control_system()` 权限。遇到迁移历史冲突时核对目标库与备份。
4. 默认租户自动同步账号、班级和成员关系。旧作业、题库、错题和订正保留在 legacy 库，历史内容的迁移需另行安排并核对。恢复写入前检查 `/api/ready` 返回 200 且 `components.vnext` 为 `ok`，用教师账号验收作业、题库和班级错题，用学生账号验收错题本。vNext 未挂载、数据库断连或迁移异常时，探针返回 503 和 `components.vnext=unavailable`。
5. 回退时先暂停写入并保存切换后的两库和附件，成对恢复切换前的 web、core 和配置。若旧版与迁移后结构不兼容，从同一停写窗口的备份恢复到独立卷并核对数据。保留切换期间的 vNext 新增记录供后续对账。

### 3.1 存量 `hongbi-v3_*` 生产数据卷零迁移接管（含 Redis 退役）

若生产机此前运行旧版 TS 栈（如卷名 `hongbi-v3_postgres_data`、`hongbi-v3_assets_data`、`hongbi-v3_redis_data`），请按以下步骤**零数据拷贝**平滑切换，**切勿新建空卷覆盖线上数据**：

1. **升级前强制备份数据库与附件卷**（见第 7 节 `pg_dump` 命令），并确认 `.env` 中 `KEY_ENCRYPTION_KEY` 与旧环境完全一致。
2. 查看宿主机已有卷名：
   ```bash
   docker volume ls
   ```
3. 复制外部卷接管模板（`docker-compose.override.yml` 已被 `.gitignore` 忽略，严禁提交至 Git）：
   ```bash
   cp docker-compose.override.example.yml docker-compose.override.yml
   ```
   模板内容将 `postgres_data` 映射至 `hongbi-v3_postgres_data`、`assets_data` 映射至 `hongbi-v3_assets_data`（无需再挂载旧 `redis_data`）。
4. 停用旧栈容器（`api` / `worker` / `migrate` / `redis`）后启动 4 容器新栈：
   ```bash
   docker compose config -q
   docker compose up -d --build
   ```
5. 验证自动迁移日志与健康检查：
   - `hongbi-core` 启动时自动识别 `hongbi_migrations` 中已有的 `0000`..`0015` 记录并跳过，单事务幂等执行 `0016`（批改/班级索引）与 `0017`（零丢失回填孤儿 `paper_questions`、改挂外键至 `paper_items(id)`、退役重复 HNSW/GIN 索引并创建只读兼容视图、删除 `papers.full_latex`）。
   - 如需仅运行数据库迁移后退出，可执行：
     ```bash
     docker compose run --rm hongbi-core -migrate-only
     ```
6. 观察运行稳定后，可手动确认并清理已退役的旧 `hongbi-v3_redis_data` 卷（仅含临时队列状态，不含持久业务数据）。

---

## 4. Caddy HTTPS 反向代理配置

生产级模板位于 [`backend-go/deploy/Caddyfile.prod`](../backend-go/deploy/Caddyfile.prod)，将 100% `/api/*` 流量路由至 `hongbi-core:8083`（最大上传 `76MB`，并为 `/api/(papers|batches)/[^/]+/events` 配置独立零缓冲 SSE 通道 `flush_interval -1` 与 `read_timeout 0`），静态资源转发至 `web:8080`。

校验与热重载：

```bash
docker run --rm -v "$PWD/backend-go/deploy/Caddyfile.prod:/etc/caddy/Caddyfile:ro" \
  caddy:2-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
```

上线前务必确认 `.env` 中：
- `PUBLIC_ORIGIN=https://your-domain.example`
- `COOKIE_SECURE=true`

---

## 5. 本地开发启动

本地热迭代仅需 PostgreSQL 16（含 `pgvector`）与 `py-tools`（无需 Redis）。请先复制 `.env.example` 为 `.env`，保持 `PY_TOOLS_UDS` 与 `HONGBI_WORK_DIR` 处于注释状态（让本地直连 `127.0.0.1:8010` 并使用系统临时目录）。

创建单独的 `hongbi_vnext` 库，将 `DATABASE_URL` 和 `VNEXT_DATABASE_URL` 分别指向本地 legacy 和 vNext 库（例如 `postgres://hongbi@127.0.0.1:5432/hongbi_vnext`，通过 `PGPASSWORD` 传入密码），再将 `PUBLIC_ORIGIN` 设为 `http://127.0.0.1:5173`、`COOKIE_SECURE=false`：

```bash
# 终端 1：启动 Python 工具服务（默认 8010）
(cd services/py-tools && uv sync && uv run uvicorn app:app --host 127.0.0.1 --port 8010)

# 终端 2：显式导入 .env 后启动 Go 后端核心（hongbi-core 仅读取进程环境变量，不自动加载 .env）
(set -a && source .env && set +a && cd backend-go && go run ./cmd/hongbi-core)

# 终端 3：启动前端热重载（默认 5173，自动代理 /api -> http://127.0.0.1:8083）
pnpm install --frozen-lockfile
pnpm dev:web
```

---

## 6. 数据库迁移、契约校验与全量测试

### 6.1 仅执行数据库迁移

```bash
(cd backend-go && go run ./cmd/hongbi-core -migrate-only)
```

vNext 迁移记录与校验和存入独立库的 `hongbi_vnext_migrations`。legacy 迁移记录持久化在 `hongbi_migrations` 表中，通过事务级 `pg_advisory_xact_lock(44221922)` 防止多实例并发竞争；若检测到未知历史迁移名将自动中止以保护数据库。

### 6.2 全栈构建与测试门禁

```bash
# Go 后端（含真实 PG16 + 0017 升级回放 + OpenAPI 3.1 双向路由校验 + -race）
(cd backend-go && go vet ./... && \
  TEST_DATABASE_URL="postgres://hongbi:pass@127.0.0.1:5432/postgres?sslmode=disable" \
  REQUIRE_PG_TESTS=1 go test -race -count=1 -timeout 360s ./...)

# 前端与 Schema
pnpm --filter @hongbi/schema build
pnpm typecheck && pnpm test && pnpm build

# Python 工具服务
(cd services/py-tools && uv run pytest)
```

### 6.3 GitHub Actions 全栈自动化 CI 合并门（`.github/workflows/ci.yml`）

仓库内置 `.github/workflows/ci.yml`，在每次 `push` 与 `pull_request` 自动触发 4 个独立检查任务：

1. **`backend-go`**：Go 1.24 + `pgvector/pgvector:pg16` 服务容器，顺序执行 `gofmt` 格式检查、全仓 13 处 `sqlc diff` 零漂移校验、`go vet ./...`、`CGO_ENABLED=0 go build ./cmd/hongbi-core`、`TestOpenAPI31ContractBidirectionalParity` OpenAPI 3.1 双向路由契约校验与 `REQUIRE_PG_TESTS=1 go test -race -count=1 ./...`（禁止静默跳过 PG 测试）。
2. **`py-tools`**：`uv sync --frozen` + `uv run pytest -v`（覆盖只读数学沙箱、PDF 渲染/批注与 SceneGraph IR）。
3. **`web-and-schema`**：`pnpm install --frozen-lockfile` + `@hongbi/schema` 构建、`pnpm typecheck`、`pnpm test`（Vitest）与 `pnpm build`。
4. **`cross-service-e2e`**：启动真实 `pgvector/pgvector:pg16`、`py-tools` 与编译后的 `hongbi-core` 静态二进制，通过真实 HTTP + Cookie + CSRF 校验 `/api/health`、`/api/ready`、缺配置和同库拒启、教师与学生重新登录后的四个 vNext 入口、教师建班/刷新班级码/批量导入学生签发一次性激活码 → 学生激活入班/交卷 → 教师发还与 `showAnswers=false` 防泄题/PDF 批注导出闭环（全程零付费大模型调用）。

---

## 7. 备份与恢复

建议每日定时备份 PostgreSQL 数据库与附件卷（本地存储时为 `assets_data`，使用对象存储时启用存储桶版本控制与跨区复制）：

```bash
# 备份数据库（自定义格式，支持按表恢复）
docker compose exec -T postgres pg_dump -U hongbi -Fc hongbi > "hongbi-$(date +%F).dump"
docker compose exec -T postgres pg_dump -U hongbi -Fc hongbi_vnext > "hongbi_vnext-$(date +%F).dump"

# 恢复数据库到干净目标库
docker compose exec -T postgres pg_restore -U hongbi -d hongbi --clean --if-exists < hongbi-2026-01-01.dump
docker compose exec -T postgres pg_restore -U hongbi -d hongbi_vnext --clean --if-exists < hongbi_vnext-2026-01-01.dump

# 备份本地附件卷（若接管了 hongbi-v3_assets_data，请替换为对应卷名）
docker run --rm -v hongbi_assets_data:/src:ro -v "$PWD:/backup" alpine \
  tar czf "/backup/assets-$(date +%F).tar.gz" -C /src .
```
