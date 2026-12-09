# 红笔错题本 · Hongbi

> 默认交付品牌：**唯智学鉴工坊**（可通过环境变量运行时定制）
>
> 面向教师、学生与教研管理者的 AI 整卷阅卷、试卷数字化、班级作业与错题管理平台。

---

## 核心特性

- **整卷直批与高精度核分**：直接读取多页 PDF/图片答卷，无需繁琐的前置切题画框；支持 2400px 高清原图直批、纯中文 Prompt 模板库、Rubric 分步给分、无参考答案时的批次级先做定锚（Solve-Before-Grade）以及可选异构模型独立挑刺复核。
- **高保真试卷数字化与静默语义检索**：独立提取引擎将纸质试卷转为可编辑 LaTeX 题库，支持配图裁剪、拆合补题与评分标准维护；后台静默构建 1536 维 `pgvector` HNSW 语义索引，未配置嵌入模型时自动平滑降级为关键词检索。
- **三角色独立工作台**：
  - **管理员端（`/admin/*`）**：全局运营概览、AI 引擎与模型路由配置、用户与配额治理、全校班级监管与系统工具。
  - **教师端（`/batches`、`/papers`、`/classes`、`/mistakes`、`/settings`）**：阅卷批次与逐题核分、电子题库、班级 6 位码与作业收发/批改/返还、错题整理与练习卷打印。
  - **学生端 H5（`/student/*`）**：手机竖屏优先体验，支持无班注册与 6 位码自由进退班、拍照交作业、查看返还成绩与批注 PDF、个人错题订正及多模态苏格拉底式 AI 启发辅导。
- **运行时品牌解耦**：通过 `APP_BRAND_NAME`、`APP_BRAND_MARK`、`APP_BRAND_SLOGAN`、`APP_BRAND_SUBTITLE` 即可按部署环境定制品牌展示，无需重新打包前端。

---

## 技术栈与目录结构

- **前端**：React 19、TypeScript、Vite、Tailwind CSS v4、Radix UI、TanStack Query、Zustand、KaTeX、Framer Motion
- **后端**：Node.js 22+、Fastify、Zod、BullMQ、PostgreSQL 16 (`pgvector`)、Redis 7
- **数学与渲染服务**：Python 3.12、FastAPI、PyMuPDF、Pillow、SymPy（独立只读沙箱容器）

```text
hongbi-cuotiben/
├── apps/
│   ├── api/                 # Fastify HTTP 服务（/api/* 与 SSE 事件流）
│   ├── worker/              # BullMQ 队列消费者与向量索引 CLI
│   └── web/                 # 三角色前端应用与 Nginx 反代配置
├── packages/
│   ├── schema/              # 共享 Zod 契约与默认品牌配置
│   ├── db/                  # PostgreSQL + pgvector 仓储与 12 份数据库迁移
│   ├── grading-core/        # 存储适配、密钥加密、SSRF 防护与导出工具
│   ├── grading-mcp/         # 裁图与 SymPy 数学验算工具集
│   └── pi-grader/           # 批改、定锚、复核、提取与错题辅导引擎
├── services/py-tools/       # Python PDF 渲染、批注与 SymPy 验证服务
├── evals/                   # 离线评测框架与量化计分卡
├── Dockerfile               # 后端多阶段构建镜像
├── docker-compose.yml       # 全栈编排文件
├── DESIGN.md                # 视觉与交互设计规范
└── docs/
    ├── ARCHITECTURE.md      # 系统架构、三角色隔离与 API 说明
    └── RUNBOOK.md           # 部署、本地开发、Caddy HTTPS 反代与运维手册
```

---

## 快速开始

### 1. Docker Compose 一键部署（推荐）

```bash
# 1. 复制并配置环境变量（务必填入 POSTGRES_PASSWORD、KEY_ENCRYPTION_KEY 与 BOOTSTRAP_ADMIN_PASSWORD）
cp .env.example .env

# 2. 构建并启动全栈（postgres / redis / py-tools / migrate / api / worker / web）
docker compose -f docker-compose.yml up -d --build

# 3. 验证服务探活
curl -s http://127.0.0.1:8080/api/health
```

打开浏览器访问 `http://localhost:8080` 即可使用。

### 2. 本地开发与测试

```bash
# 安装依赖并执行数据库迁移
pnpm install --frozen-lockfile
pnpm db:migrate

# 启动 Python 工具服务（默认 8010）
(cd services/py-tools && uv sync && uv run uvicorn app:app --host 127.0.0.1 --port 8010)

# 分别在三个终端启动后端、Worker 与前端热重载
pnpm dev:api
pnpm dev:worker
pnpm dev:web

# 运行类型检查、全量构建与测试套件
pnpm typecheck
pnpm build
pnpm test
```

---

## 权威文档

| 文档 | 内容 |
|---|---|
| [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) | 三角色隔离、班级作业与错题闭环、双解耦 AI 引擎、`/api/*` 路由与 SSE 架构 |
| [`docs/RUNBOOK.md`](./docs/RUNBOOK.md) | 环境变量、Docker Compose 部署、Caddy HTTPS 配置、向量 CLI、备份恢复与存量卷接管 |
| [`DESIGN.md`](./DESIGN.md) | 「青瓷研墨 · 学术工坊」色彩体系、瑞士活版登录页、微圆角尺度与三端交互规范 |

---

## 安全与隐私提醒

- 严禁向 Git 仓库提交 `.env`、`data/`、`eval-data/`、`eval-runs/`、学生真实答卷、API 密钥或临时评测结果。
- 生产环境务必启用 HTTPS（配置 `PUBLIC_ORIGIN=https://...` 与 `COOKIE_SECURE=true`），并为 `/api/(batches|papers)/:id/events` 关闭反向代理缓冲。
