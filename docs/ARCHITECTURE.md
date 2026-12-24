# 系统架构与技术规范（ARCHITECTURE）

本文档记录 `hongbi-cuotiben`（红笔错题本，默认交付品牌「唯智学鉴工坊」）完成 Go 后端全面迁移与 4 容器拓扑收敛后的当前系统架构、三角色隔离模型、SSOT 数据设计、HTTP/OpenAPI 契约与安全基线。

---

## 1. 整体架构与 4 容器生产拓扑

系统已全面收敛为 **4 个生产容器**（正式下线旧 Node.js `api`/`worker`/`migrate` 容器与 `redis` 容器及 `redis_data` 卷）：

```text
Browser / H5
     │ HTTPS (Caddyfile.prod: 76MB limit, zero-buffer SSE)
     ▼
┌──────────────────────────────┐
│ web (Nginx 1.27 + React 19)  │  127.0.0.1:8080 -> /api/* -> hongbi-core:8083
└──────────────┬───────────────┘
               │ internal edge network (172.30.0.0/24)
               ▼
┌──────────────────────────────────────────────────────────┐
│ hongbi-core (Go 1.24 Scratch Binary, 256m RAM, RO FS)    │
│  • Chi v5 HTTP Router (186 routes, OpenAPI 3.1 verified) │
│  • Embedded SQL Migrator (0000..0017) & River Migrator   │
│  • Embedded River Workers (default=3, anchor=2)          │
│  • PG LISTEN/NOTIFY Real-Time SSE Hub (papers & batches) │
└──────────────┬───────────────────────────┬───────────────┘
               │                           │ UDS /run/py-tools/py.sock
               │ pgx/v5 + sqlc             │ + shared work dir (internal tools net)
               ▼                           ▼
┌──────────────────────────────┐  ┌────────────────────────────────┐
│ postgres (pgvector/pg16)     │  │ py-tools (FastAPI, 1g, RO FS)  │
│  • Business Tables + HNSW    │  │  • PyMuPDF Render / Annotate   │
│  • River Job Queue Tables    │  │  • Pillow Crop / Scan          │
│  • LISTEN/NOTIFY Event Bus   │  │  • Diagram SVG+TikZ / SymPy    │
└──────────────────────────────┘  └────────────────────────────────┘
```

### 代码仓库分层

```text
hongbi-cuotiben/
├── backend-go/
│   ├── cmd/hongbi-core/     # 单体服务入口（内置迁移器、-migrate-only、-healthcheck、River、HTTP）
│   ├── internal/
│   │   ├── db/              # 嵌入迁移器（migrations/0000..0017）与事务工具
│   │   ├── queue/           # River 队列管理、NotifyBus（PG LISTEN/NOTIFY）与心跳
│   │   ├── httpx/           # 统一 HTTP 服务器装配、认证会话、安全头与 OpenAPI 双向校验
│   │   ├── assets/ figures/ exports/   # 资产鉴权、配图裁剪/空间溯源、HTML/MD/LaTeX/XeLaTeX/ZIP 导出
│   │   ├── extract/ pool/ papers/ mistakes/ # 试卷提取/Docx 导入、题池与混合检索、试卷工作台、错题中心
│   │   ├── grader/ grading/ classroom/ # AI 批改核、教师阅卷台与 Batch SSE、班级作业与学生端 H5
│   │   └── agent/ crypto/ netguard/ prompts/ providers/ pytools/ storage/
│   ├── sql/schema/          # 供 sqlc 校验的最新全量 DDL（0017_schema.sql）
│   ├── api/openapi.yaml     # OpenAPI 3.1.0 全量 HTTP 契约
│   └── deploy/Caddyfile.prod# 生产级 Caddy 配置（100% /api/* -> hongbi-core:8083）
├── apps/web/                # React 19 + Vite + Tailwind v4 SPA + Nginx 1.27 配置
├── packages/schema/         # 前端共享 Zod 契约与默认品牌配置
├── services/py-tools/       # Python 3.12 PDF/图像/矢量/SymPy 隔离沙箱工具服务
├── docker-compose.yml       # 4 容器生产编排
└── docker-compose.override.example.yml # 历史 hongbi-v3_* 外部卷零迁移接管示例
```

### 核心设计原则

1. **零 Redis 依赖（PG16 统一底座）**：异步任务调度全面由嵌入式 **River**（PostgreSQL 事务级队列）承接，主队列 `default`（默认并发 3）与定锚队列 `anchor`（默认并发 2）隔离防死锁；实时进度通过 PostgreSQL `LISTEN/NOTIFY`（`hongbi_paper_events` / `hongbi_batch_events`）由进程内 `NotifyBus` 扇出至浏览器 SSE，附带 15 秒心跳与首帧重放。
2. **数据单一事实源（SSOT，`0017` 瘦身）**：
   - `questions` 承载母题权威题干、选项、小问、答案、解析、配图、采分点、向量与指纹；`paper_items` 承载试卷槽位顺序、题号、分值及槽位级覆写（`rubric_override`、`part_scores_override`）。
   - 迁移 `0017_retire_paper_questions_mirror.sql` 零丢失回填孤儿行并改挂外键至 `paper_items(id) ON DELETE SET NULL`，安全退役冗余物理表 `paper_questions` 及其 6 个重复 HNSW/GIN 索引，保留只读兼容视图 `VIEW paper_questions`。
   - 删除冗余列 `papers.full_latex`，`GET /api/papers/:id` 单卷详情实时动态渲染 `fullLatex`（列表返回 `""`），100% 保持前端契约兼容。
   - **历史错题快照保护**：完整保留 `mistakes.{stem_latex,analysis_latex,figure_svg,figure_image_key,figure_mode}`，保障历史作答与手工错题不受母题后续变式修改污染。
3. **共享卷 + UDS 零拷贝通信**：`hongbi-core` 与 `py-tools` 共享 `/run/py-tools/py.sock`（UDS）、`/app/data`（`py-tools` 只读挂载）与 `/var/lib/hongbi-work` 工作目录，规避大文件经 HTTP 重复序列化拷贝。
4. **品牌运行时解耦**：界面品牌信息由 `GET /api/brand` 统一提供，可通过 `APP_BRAND_*` 环境变量覆写，无需重新构建前端。

---

## 2. 三角色隔离与前端路由分流

系统严格区分三种角色，服务端按角色与资源归属实施强制鉴权，前端通过独立门禁与三套壳层隔离：

| 角色 | 默认首页 | 前端壳层与路由 | 核心职责 |
|---|---|---|---|
| **管理员（`admin`）** | `/admin/overview` | `AdminShell`：`/admin/overview`、`/admin/engines`、`/admin/users`、`/admin/classes`、`/admin/system` | 全局运营概览、AI 引擎与模型路由配置、用户与配额治理、全校班级监管、系统诊断与工具 |
| **教师（`teacher`）** | `/batches` | `AppShell`：`/batches`、`/batches/:batchId`、`/batches/:batchId/submissions/:submissionId`、`/papers`、`/papers/:paperId`、`/classes`、`/mistakes`、`/settings` | 阅卷批次与逐题核分、电子试卷与 Rubric 管理、班级与作业收发/批改/返还、教师错题本与练习卷打印、个人偏好与 Prompt 模板 |
| **学生（`student`）** | `/student/assignments` | `StudentShell`（手机竖屏优先 H5）：`/student/assignments`、`/student/assignments/:assignmentId`、`/student/mistakes`、`/student/profile` | 查看作业与附件、拍照/上传提交、查看已返还批改与标注 PDF、个人错题订正与苏格拉底式 AI 辅导、6 位班级码自由进退班 |

- 管理员可按需切换到教师工作台路由开展教学操作，学生账号严格锁定在 `/student/*`；未发还或 `showAnswers=false` 的批次/作业在所有读接口、搜索接口、资产接口与 AI 辅导 Prompt 均实施防泄题屏蔽。
- 登录态使用 `HttpOnly` + `SameSite=Strict` 会话 Cookie（`hongbi_session`），密码修改、角色变更或账号禁用会递增 `auth_version` 并即时吊销历史会话。

---

## 3. HTTP API 路由与 OpenAPI 3.1 契约

全部 **186 条** HTTP 路由（含全部 `HEAD` 端点）挂载在 `/api` 前缀下，由 `backend-go/api/openapi.yaml`（OpenAPI `3.1.0`）完整声明，并通过 `backend-go/internal/httpx/openapi_contract_test.go` 在 CI/单测中以 `chi.Walk` 执行**双向零漂移校验**（0 未文档化路由、0 文档幻觉路由）：

| 模块 | 代表端点 | 说明 |
|---|---|---|
| **公开、认证与管理** | `/api/health`、`/api/brand`、`/api/auth/*`、`/api/me/*`、`/api/admin/*` | 探活、品牌、登录/学生注册、会话、管理员用户与全局概览 |
| **AI 引擎与 Prompt** | `/api/providers/*`、`/api/model-catalog`、`/api/prompt-templates/*` | 引擎加密管理、模型发现/探测、价格同步、Prompt 模板库 |
| **资产、配图与空间溯源** | `/api/assets/*`、`/api/papers/:id/pages/:page`、`/api/questions/:id/figure`、`/api/*/spatial-provenance` | 三角色资产鉴权、文档扫描、配图裁剪/矢量重绘、空间区域告警 |
| **流式导出** | `/api/papers/:id/export`、`/api/papers/:id/export-preflight`、`/api/exports/worksheet`、`/api/batches/:id/export-mistakes.zip`、`/api/student/mistakes/export` | 离线 HTML、Markdown、LaTeX/ZIP、XeLaTeX PDF（带防注入清洗） |
| **试卷、题池与检索** | `/api/papers/*`、`/api/paper-questions/*`、`/api/questions/*`、`/api/topics/*`、`/api/search` | 试卷提取、Docx 导入、题池 CRUD、语义/关键词混合检索、变式重绑 |
| **阅卷批改与核分** | `/api/batches/*`、`/api/submissions/*`、`/api/results/*`、`/api/tools/sort-pages` | 整卷批改、先做定锚、异构挑刺复核、改分撤销、单题重批、CSV/ZIP/PDF 导出 |
| **班级、作业与学生端 H5** | `/api/classes/*`、`/api/assignments/*`、`/api/student/*` | 6 位码班级体系、作业布置/提交/批改/返还、学生端错题订正与 AI 辅导 |
| **实时事件流（SSE）** | `GET /api/papers/:id/events`、`GET /api/batches/:id/events` | PG `LISTEN/NOTIFY` 零缓冲实时推送（Nginx/Caddy 均禁用缓冲） |

---

## 4. 数据存储与安全基线

- **内置不可变迁移器**：`backend-go/internal/db/migrations/` 嵌入 `0000_v3.sql`..`0017_retire_paper_questions_mirror.sql`，使用与历史 TS 迁移器完全一致的 `hongbi_migrations` 表与 `pg_advisory_xact_lock(44221922)`，100% 无损兼容存量 `hongbi-v3_postgres_data`。
- **对象存储**：支持本地文件系统（默认 `/app/data`）及 S3/MinIO/R2 兼容对象存储，所有路径键经 `storage.ValidateKey` 严格拦截路径穿越。
- **密钥与隔离基线**：AI 引擎密钥经 `KEY_ENCRYPTION_KEY`（32 字节 hex）以 AES-256-GCM 加密落库；外部模型请求经 `netguard` 校验 DNS 与目标 IP 防范 SSRF；`hongbi-core`（256m / Scratch）与 `py-tools`（1g / Python）均启用 `read_only: true`、`cap_drop: [ALL]`、`no-new-privileges:true` 与 `pids_limit`。
