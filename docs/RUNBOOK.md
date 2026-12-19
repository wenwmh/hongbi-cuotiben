# 部署、开发与运维手册（RUNBOOK）

本文档面向本地开发、Docker Compose 生产部署、反向代理配置、备份恢复与存量环境平滑升级。系统架构与路由规范见 [`ARCHITECTURE.md`](./ARCHITECTURE.md)。

---

## 1. 环境要求

- **Node.js**：`>= 22.19.0`
- **包管理器**：`pnpm@12.17.0`（建议开启 `corepack enable`）
- **Python（仅本地不走 Docker 运行 `py-tools` 时需要）**：Python `3.12+` 与 `uv`
- **基础依赖**：PostgreSQL 16（含 `pgvector` 扩展，镜像 `pgvector/pgvector:pg16`）、Redis 7、Docker Compose v2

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
| `REDIS_URL` | Redis 连接地址（BullMQ 队列与 SSE 事件总线） | `redis://127.0.0.1:6379` |
| `KEY_ENCRYPTION_KEY` | **64 位 hex（32 字节）**，AES-256-GCM 加密落库模型密钥 | `openssl rand -hex 32` |
| `BOOTSTRAP_ADMIN_USERNAME` / `BOOTSTRAP_ADMIN_PASSWORD` | 首次启动自动引导管理员（密码 12–256 位）；已有可用管理员时自动忽略 | `admin` / 强随机密码 |
| `STORAGE_ROOT` | 本地文件存储根目录（未配置 `STORAGE_S3_BUCKET` 时生效） | 默认 `data`（Compose 内挂载 `/app/data`） |
| `STORAGE_S3_BUCKET` 等 | 可选 S3 / MinIO / R2 对象存储（API 与 Worker 须指向同一存储） | 留空使用本地存储 |
| `PUBLIC_ORIGIN` | 浏览器访问的精确 Origin（严格同源校验） | 本地 Compose：`http://localhost:8080`；生产：`https://your-domain.example` |
| `COOKIE_SECURE` | 会话 Cookie 是否强制 HTTPS（`HttpOnly` + `SameSite=Strict` 始终启用） | 本机 HTTP 设 `false`，生产 HTTPS 必设 `true` |
| `TRUST_PROXY` | 可信反向代理 IP/CIDR（Compose 内 `edge` 网段自动设为 `172.30.0.0/24`） | 直连设 `false` |
| `APP_BRAND_NAME` / `APP_BRAND_MARK` / `APP_BRAND_SLOGAN` / `APP_BRAND_SUBTITLE` | 可选运行时品牌覆盖（修改后重启 `api` 生效） | 留空使用默认品牌「唯智学鉴工坊」 |

---

## 3. Docker Compose 部署（推荐）

仓库根目录的 `docker-compose.yml` 与 `Dockerfile` 编排了完整服务栈（工程名 `hongbi`，数据卷 `postgres_data`、`redis_data`、`assets_data`）：
- `postgres`（`pgvector/pgvector:pg16`）与 `redis`（`redis:7-alpine` + AOF）
- `py-tools`（只读根文件系统、`cap_drop: [ALL]`、`mem_limit: 1g`、`pids_limit: 64` 的内部工具网络沙箱）
- `migrate`（启动前自动执行 `packages/db/dist/migrate.js`）
- `api`（默认绑定 `127.0.0.1:8082`）与 `worker`（后台队列消费者）
- `web`（Nginx 反代 `/api/` 与 `/api/(batches|papers)/:id/events` SSE 通道，默认绑定 `127.0.0.1:8080`）

```bash
# 1. 校验 Compose 配置语法
docker compose -f docker-compose.yml config -q

# 2. 构建并后台启动全栈
docker compose -f docker-compose.yml up -d --build

# 3. 检查服务状态与健康检查
docker compose -f docker-compose.yml ps
curl -s http://127.0.0.1:8080/api/health
```

### 3.1 存量生产环境平滑接管已有数据卷

若线上服务器此前使用旧版 Compose 工程名或自定义卷名运行，升级到当前 `docker-compose.yml` 时**切勿直接新建空卷覆盖业务数据**。请按以下步骤零迁移接管：

1. 查看宿主机上现有的 Docker 数据卷全名：
   ```bash
   docker volume ls
   ```
2. 在部署目录新建未提交至 Git 的 `docker-compose.override.yml`，通过 `external: true` 将 `postgres_data`、`redis_data`、`assets_data` 映射至宿主机已有卷名：
   ```yaml
   volumes:
     postgres_data:
       external: true
       name: <宿主机原有_postgres_卷全名>
     redis_data:
       external: true
       name: <宿主机原有_redis_卷全名>
     assets_data:
       external: true
       name: <宿主机原有_assets_卷全名>
   ```
3. 停用旧栈容器后启动新栈，验证 `migrate` 顺利通过且既有数据完整可读：
   ```bash
   docker compose config -q
   docker compose up -d --build
   ```

> **提示**：由于本次清理已将 HTTP 路由统一收敛为 `/api/*`，同步更新外部反向代理配置后再切换流量；同时清理或重启旧 Worker 进程，避免新旧队列名并存。

---

## 4. Caddy HTTPS 反向代理示例

生产环境建议在宿主机前端部署 Caddy 自动签发 HTTPS 证书，将流量转发至 `web` 容器（`127.0.0.1:8080`）。为确保批改与试卷提取的 SSE 实时事件流不被缓冲，需单独为事件端点配置 `flush_interval -1`：

```caddyfile
your-domain.example {
  encode zstd gzip

  # 批改与试卷提取 SSE 实时流：禁用响应缓冲
  @sse path_regexp sse ^/api/(batches|papers)/[^/]+/events$
  handle @sse {
    reverse_proxy 127.0.0.1:8080 {
      flush_interval -1
    }
  }

  # 其余前端静态资源与 /api/* 请求
  handle {
    reverse_proxy 127.0.0.1:8080
  }
}
```

配置完成后确认 `.env` 中：
- `PUBLIC_ORIGIN=https://your-domain.example`
- `COOKIE_SECURE=true`

> **提示**：若宿主机 Caddy 配置了 `request_body { max_size ... }`，请确保其上限不低于 `72MB`，以覆盖单文件 50 MiB PDF 及单次总计 64 MiB 的 `multipart/form-data` 流式上传。

---

## 5. 本地开发启动

本地热迭代时需先启动 PostgreSQL 16（含 `pgvector`）、Redis 7 以及 `py-tools`：

```bash
# 启动 Python 数学与 PDF 渲染服务（默认 8010 端口）
(cd services/py-tools && uv sync && uv run uvicorn app:app --host 127.0.0.1 --port 8010)
```

在仓库根目录安装依赖、执行迁移并分别启动三个服务：

```bash
pnpm install --frozen-lockfile
pnpm db:migrate

# 分别在三个终端运行：
pnpm dev:api      # http://127.0.0.1:8082
pnpm dev:worker   # BullMQ 队列消费者（启动时自动恢复未完成任务）
pnpm dev:web      # http://127.0.0.1:5173（自动将 /api 代理至 API_ORIGIN）
```

> 本地 Vite 开发模式请将 `.env` 中的 `PUBLIC_ORIGIN` 设为 `http://127.0.0.1:5173`，`COOKIE_SECURE=false`。

---

## 6. 数据库迁移、向量索引与日常测试

### 6.1 数据库迁移

```bash
pnpm db:migrate
```

迁移记录持久化在 `hongbi_migrations` 表中，使用事务级 `pg_advisory_xact_lock` 防止多实例并发执行。若检测到未知历史迁移记录，迁移器将自动中止以保护原有数据库不被误改。

### 6.2 存量题库与错题向量补建

在管理员端配置兼容 OpenAI 的 1536 维嵌入模型后，可离线补齐或重建向量索引：

```bash
# 仅补齐尚无向量的 paper_questions 与 mistakes
pnpm index:vectors

# 强制全量重建全部向量
pnpm index:vectors -- --all
```

### 6.3 构建与全量测试

```bash
pnpm typecheck
pnpm build
pnpm test
(cd services/py-tools && uv run pytest)
```

如需运行零跳过的真实数据库 + Redis + PyMuPDF 集成测试：

```bash
TEST_DATABASE_URL="postgres://hongbi:pass@127.0.0.1:5432/hongbi_test" \
TEST_REDIS_URL="redis://127.0.0.1:6379/1" \
TEST_PY_URL="http://127.0.0.1:8010" \
pnpm exec vitest run
```

---

## 7. 备份与恢复

建议每日定时备份 PostgreSQL 数据库与附件卷（本地存储时为 `assets_data`，使用对象存储时启用存储桶版本控制与跨区复制）：

```bash
# 备份数据库（自定义格式，支持按表恢复）
docker compose exec -T postgres pg_dump -U hongbi -Fc hongbi > "hongbi-$(date +%F).dump"

# 恢复数据库到干净目标库
docker compose exec -T postgres pg_restore -U hongbi -d hongbi --clean --if-exists < hongbi-2026-01-01.dump

# 备份本地附件卷
docker run --rm -v hongbi_assets_data:/src:ro -v "$PWD:/backup" alpine \
  tar czf "/backup/assets-$(date +%F).tar.gz" -C /src .
```
