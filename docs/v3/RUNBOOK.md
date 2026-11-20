# 题迹（Tiji）v3 运行、迁移与验证手册

本文档面向本地开发、Docker Compose 部署与真实全栈验证。架构与 API 契约以 [`DESIGN_AND_SPEC.md`](./DESIGN_AND_SPEC.md) 为准。

---

## 1. 环境要求

- **Node.js**：`≥ 22.19.0`
- **包管理器**：`pnpm@12.17.0`（建议使用 `corepack enable`）
- **Python（仅本地运行 `py-tools` 或测试时需要）**：Python `3.12+` 与 `uv`
- **基础服务**：PostgreSQL 16（含 `pgvector` 扩展，镜像 `pgvector/pgvector:pg16`）、Redis 7

---

## 2. 环境变量配置（`.env`）

复制模板并填入本机唯一密钥（**严禁将 `.env` 或真实密钥提交到 Git**）：

```bash
cp .env.example .env
```

关键配置项说明：

| 变量 | 说明 | 示例 / 建议 |
|---|---|---|
| `POSTGRES_PASSWORD` | Compose 启动 PostgreSQL 的密码 | 强随机密码 |
| `DATABASE_URL` | 非 Compose 部署可直接给完整连接串（Compose 使用 `PGHOST`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`） | `postgres://user:pass@127.0.0.1:5432/hongbi` |
| `REDIS_URL` | Redis 连接地址（BullMQ 队列与 SSE 事件总线） | `redis://127.0.0.1:6379` |
| `KEY_ENCRYPTION_KEY` | **64 位 hex（32 字节）**，用于 AES-256-GCM 加密模型 API Key | `openssl rand -hex 32` |
| `BOOTSTRAP_ADMIN_USERNAME` / `BOOTSTRAP_ADMIN_PASSWORD` | 首次启动自动创建管理员（密码需 12–256 位）；已有可用管理员时忽略 | `admin` / 强随机密码 |
| `STORAGE_ROOT` | 本地文件存储目录（未设置 `STORAGE_S3_BUCKET` 时生效） | `data/v3` |
| `STORAGE_S3_BUCKET` 等 | 可选 S3 / MinIO / R2 对象存储配置（需配置同目录/同桶给 API 与 Worker） | 留空使用本地存储 |
| `PUBLIC_ORIGIN` | 浏览器访问的精确 Origin（严格同源校验） | Compose：`http://localhost:8080`；生产：`https://your-domain` |
| `COOKIE_SECURE` | 会话 Cookie 是否强制 HTTPS（`SameSite=Strict` + `HttpOnly` 始终开启） | 本机 HTTP 设 `false`，生产 HTTPS 必设 `true` |
| `TRUST_PROXY` | 反向代理可信 IP/CIDR（Compose 内部 `edge` 网段自动设为 `172.30.0.0/24`） | 直连设 `false` |

---

## 3. Docker Compose 一键启动（推荐）

`docker-compose.v2.yml` 已收敛为独立的 **`hongbi-v3`** 工程与隔离数据卷（`postgres_v3`、`redis_v3`、`assets_v3`），包含：
`postgres` (`pgvector:pg16`)、`redis` (`7-alpine`)、`py-tools`（只读根文件系统 + 最小权限沙箱）、`migrate`（一次性迁移任务）、`api`、`worker`、`web`（Nginx 反代，46 MB 请求体上限、`/events` 关闭代理缓冲）。

```bash
# 校验配置
docker compose -f docker-compose.v2.yml config -q

# 构建并启动全栈
docker compose -f docker-compose.v2.yml up -d --build

# 查看探活与状态
docker compose -f docker-compose.v2.yml ps
curl -s http://127.0.0.1:8080/api/v2/health
```

---

## 4. 本地开发启动（无容器代码热迭代）

先启动 PostgreSQL 16 (`pgvector`)、Redis 7 与 `py-tools`：

```bash
# 启动 Python 数学/渲染工具服务（默认 8010 端口）
(cd services/py-tools && uv sync && uv run uvicorn app:app --host 127.0.0.1 --port 8010)
```

在仓库根目录执行依赖安装、数据库迁移与三端启动：

```bash
pnpm install --frozen-lockfile
pnpm build:backend
pnpm db:migrate

# 分别在 3 个终端运行：
pnpm dev:api      # http://127.0.0.1:8082
pnpm dev:worker   # 后台 BullMQ 队列消费者 + 启动自动恢复 queued/regrading 任务
pnpm dev:web      # http://127.0.0.1:5173（自动将 /api/v2 代理至 API_ORIGIN）
```

> 本地 Vite 开发时，`PUBLIC_ORIGIN` 请设为 `http://127.0.0.1:5173`（或留空以自动匹配请求 `Host`），并设 `COOKIE_SECURE=false`。

---

## 5. 数据库迁移机制（`packages/db`）

v3 使用全新且严格隔离的迁移序列（记录在 `hongbi_migrations` 表，事务级 `pg_advisory_xact_lock` 防并发重入）：
- `0000_v3`：启用 `vector` 扩展，创建 12 张核心业务表与 2 个 `pgvector` HNSW 余弦索引；
- `0001_v3_provider_apis`：确保 `providers.api` 约束覆盖全部 4 种协议；
- `0002_v3_provider_thinking`：为 `providers` 幂等补齐 `thinking` 6 档推理强度列与约束。

> 若目标数据库中存在旧版 v2 迁移记录，v3 迁移会自动拒绝执行且不修改原库，请为 v3 准备全新数据库或卷。

---

## 6. 向量化索引 CLI

如果已有存量未向量化的题库或错题，且已在设置页配置了兼容 OpenAI 接口的 `embeddingModel`（1536 维）：

```bash
# 仅补充尚无向量的 paper_questions 和 mistakes
pnpm index:vectors

# 强制全量重建向量
pnpm index:vectors -- --all
```

---

## 7. 测试与质量验证

### 7.1 标准全量检查（无需外部服务）

```bash
pnpm typecheck
pnpm build
pnpm test
(cd services/py-tools && uv run pytest)
```

### 7.2 零跳过（0 skipped）真实全栈集成测试

当同时提供以下 3 个环境变量时，`packages/db`、`apps/worker` 与 `apps/api/src/integration.test.ts` 会自动启用真实 PostgreSQL 16（含 HNSW 索引与增量迁移）、真实 Redis 7 / BullMQ 与真实 PyMuPDF 渲染端到端测试：

```bash
# 确保 PG16 (pgvector)、Redis 7 与 py-tools 已在对应端口运行
TEST_DATABASE_URL="postgres://..." \
TEST_REDIS_URL="redis://127.0.0.1:6379/1" \
TEST_PY_URL="http://127.0.0.1:8010" \
pnpm exec vitest run
```

---

## 8. 安全与隐私运维基线

- **密钥与数据隔离**：不得向仓库提交 `.env`、`data/`、`eval-data/`、`eval-runs/`、真实学生答卷或任何 API Key。
- **SSRF 防护**：模型接口地址经 `createSafeFetch` DNS 解析与公网 IP 校验并固定连接解析 IP，拒绝重定向；非 `https://` 或内网/回环地址仅允许可信 `admin` 账号配置。
- **会话吊销**：修改密码、变更角色或禁用账号会自动递增 `auth_version` 并清除该用户全部历史会话；SSE 长连接每 5 分钟及每次推事件前复核鉴权。
