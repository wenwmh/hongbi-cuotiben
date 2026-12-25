# 红笔错题本 · Hongbi

> 默认交付品牌：**唯智学鉴工坊**（可通过环境变量运行时定制）
>
> 面向教师、学生与教研管理者的 AI 整卷阅卷、试卷数字化、班级作业与错题管理平台。

---

## 核心特性

- **整卷直批与高精度核分**：直接读取多页 PDF/图片答卷，无需繁琐的前置切题画框；支持 2400px 高清原图直批、纯中文 Prompt 模板库、Rubric 分步给分、无参考答案时的批次级先做定锚（Solve-Before-Grade）以及可选异构模型独立挑刺复核。
- **高保真试卷数字化与静默语义检索**：独立提取引擎将纸质试卷与 Word（`.docx`）转为可编辑 LaTeX 题库，采用 `questions` + `paper_items` 单一事实源（SSOT），支持配图裁剪、程序化矢量重绘（SVG+TikZ）、空间溯源、拆合补题与评分标准维护；后台通过 River 队列静默构建 1536 维 `pgvector` HNSW 语义索引，未配置嵌入模型时自动降级为关键词检索。
- **三角色独立工作台**：
  - **管理员端（`/admin/*`）**：全局运营概览、AI 引擎与模型路由配置、用户与配额治理、全校班级监管与系统工具。
  - **教师端（`/batches`、`/papers`、`/classes`、`/mistakes`、`/settings`）**：阅卷批次与逐题核分、电子题库、班级 6 位码与作业收发/批改/返还、错题整理与练习卷打印（HTML / Markdown / LaTeX / XeLaTeX PDF / ZIP）。
  - **学生端 H5（`/student/*`）**：手机竖屏优先体验，支持无班注册与 6 位码自由进退班、拍照交作业、查看返还成绩与批注 PDF、个人错题订正及多模态苏格拉底式 AI 启发辅导。
- **极简 4 容器生产拓扑**：Go 单体核心 `hongbi-core`（内置 SQL 迁移器 + River PG16 任务队列 + `PG LISTEN/NOTIFY` 实时 SSE，零 Redis 依赖）+ PostgreSQL 16 (`pgvector`) + `py-tools` UDS 只读沙箱 + React Nginx 前端。
- **运行时品牌解耦**：通过 `APP_BRAND_NAME`、`APP_BRAND_MARK`、`APP_BRAND_SLOGAN`、`APP_BRAND_SUBTITLE` 即可按部署环境定制品牌展示，无需重新打包前端。

---

## 技术栈与目录结构

- **前端**：React 19、TypeScript、Vite、Tailwind CSS v4、Radix UI、TanStack Query、Zustand、KaTeX、Framer Motion
- **后端核心（`backend-go`）**：Go 1.24、Chi v5、pgx/v5 + sqlc、River 队列（PostgreSQL 16 原生事务队列，正式退役 Redis）、`PG LISTEN/NOTIFY` SSE、OpenAPI 3.1 契约
- **数据库**：PostgreSQL 16 (`pgvector`)，由 `hongbi-core` 内置嵌入迁移器（`0000`..`0017`）在启动时自动幂等执行
- **数学与渲染服务**：Python 3.12、FastAPI、PyMuPDF、Pillow、SymPy（通过共享 Unix Domain Socket `/run/py-tools/py.sock` 通信的独立只读沙箱容器）

```text
hongbi-cuotiben/
├── backend-go/
│   ├── cmd/hongbi-core/     # Go 单体二进制入口（内置迁移器 / River Worker / HTTP+SSE）
│   ├── internal/            # 领域模块（auth/admin/providers/prompts/assets/figures/exports/extract/pool/papers/mistakes/grader/grading/classroom/queue/db）
│   ├── api/openapi.yaml     # OpenAPI 3.1.0 全量 HTTP 契约（186 条路由双向自动化校验）
│   ├── deploy/Caddyfile.prod# 生产级 Caddy 反代模板（100% /api/* -> hongbi-core:8083 + 零缓冲 SSE）
│   └── Dockerfile           # Scratch 静态二进制镜像（~15MB，内置 -healthcheck）
├── apps/
│   └── web/                 # 三角色前端应用与 Nginx 反代配置（上游 hongbi-core:8083）
├── packages/
│   └── schema/              # 共享前端 Zod 契约与默认品牌配置
├── services/py-tools/       # Python PDF 渲染、裁图、矢量重绘、批注与 SymPy 验证服务
├── docker-compose.yml       # 4 容器生产编排（postgres / py-tools / hongbi-core / web）
├── docker-compose.override.example.yml # 存量 hongbi-v3_* 外部卷零迁移接管示例
├── DESIGN.md                # 视觉与交互设计规范
└── docs/
    ├── ARCHITECTURE.md      # 系统架构、4 容器拓扑、SSOT 与 OpenAPI 契约说明
    └── RUNBOOK.md           # 部署、本地开发、Caddy HTTPS、存量卷接管与运维手册
```

---

## 快速开始

### 1. Docker Compose 一键部署（4 容器，推荐）

```bash
# 1. 复制并配置环境变量（务必填入 POSTGRES_PASSWORD、KEY_ENCRYPTION_KEY 与 BOOTSTRAP_ADMIN_PASSWORD）
cp .env.example .env

# 2. 构建并启动 4 容器全栈（postgres / py-tools / hongbi-core / web）
docker compose up -d --build

# 3. 验证服务探活
curl -s http://127.0.0.1:8080/api/health
```

> `hongbi-core` 启动时自动执行内置 SQL 迁移（`0000`..`0017`）与 River 队列迁移；若需接管历史 `hongbi-v3_postgres_data` 与 `hongbi-v3_assets_data` 数据卷，请参考 [`docker-compose.override.example.yml`](./docker-compose.override.example.yml) 与 [`docs/RUNBOOK.md`](./docs/RUNBOOK.md)。

打开浏览器访问 `http://localhost:8080` 即可使用。

### 2. 本地开发与测试

```bash
# 1. 复制环境变量并填写本地配置（PUBLIC_ORIGIN=http://127.0.0.1:5173，保持 PY_TOOLS_UDS 注释走本地 HTTP）
cp .env.example .env

# 2. 启动 Python 工具服务（默认监听 127.0.0.1:8010）
(cd services/py-tools && uv sync && uv run uvicorn app:app --host 127.0.0.1 --port 8010)

# 3. 导出 .env 后启动 Go 后端核心（hongbi-core 不自动读取 .env；启动内置迁移 + River 队列 + HTTP/SSE，默认 8083）
(set -a && source .env && set +a && cd backend-go && go run ./cmd/hongbi-core)

# 4. 启动前端热重载（默认 5173，自动代理 /api -> http://127.0.0.1:8083）
pnpm install --frozen-lockfile
pnpm dev:web

# 运行全栈验证（真实 PG16 零跳过 -race + 离线 OpenAPI 契约 + 前端/Schema + py-tools）
(cd backend-go && go vet ./... && go test ./internal/httpx -run TestOpenAPI && \
  TEST_DATABASE_URL="postgres://hongbi:pass@127.0.0.1:5432/postgres?sslmode=disable" \
  REQUIRE_PG_TESTS=1 go test -race -count=1 -timeout 300s ./...)
pnpm typecheck && pnpm test && pnpm build
(cd services/py-tools && uv run pytest)
```

---

## 权威文档

| 文档 | 内容 |
|---|---|
| [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) | 4 容器 Go+River+PG16 架构、三角色隔离、SSOT 数据模型、OpenAPI 3.1 契约与 SSE 架构 |
| [`docs/RUNBOOK.md`](./docs/RUNBOOK.md) | 环境变量、4 容器 Compose 部署、Caddy HTTPS 配置、存量 `hongbi-v3_*` 卷接管、备份恢复 |
| [`backend-go/api/openapi.yaml`](./backend-go/api/openapi.yaml) | 完整 OpenAPI 3.1.0 HTTP 路由契约（与 `chi.Walk` 双向回归校验） |
| [`DESIGN.md`](./DESIGN.md) | 「青瓷研墨 · 学术工坊」色彩体系、瑞士活版登录页、微圆角尺度与三端交互规范 |

---

## 安全与隐私提醒

- 严禁向 Git 仓库提交 `.env`、`data/`、学生真实答卷、API 密钥或临时评测结果。
- 生产环境务必启用 HTTPS（配置 `PUBLIC_ORIGIN=https://...` 与 `COOKIE_SECURE=true`），并为 `/api/(batches|papers)/:id/events` 关闭反向代理缓冲。
