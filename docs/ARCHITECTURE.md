# 系统架构与技术规范（ARCHITECTURE）

本文档记录 `hongbi-cuotiben`（红笔错题本，默认交付品牌「唯智学鉴工坊」）的当前系统架构、三角色隔离模型、核心业务闭环、HTTP API 路由约定与安全基线。

---

## 1. 整体架构与 Monorepo 分层

项目采用 `pnpm` Workspace Monorepo 组织前后端与 Python 数学/渲染工具服务：

```text
hongbi-cuotiben/
├── apps/
│   ├── api/                 # Fastify HTTP 服务（/api/*、鉴权、SSE、导出、管理与业务端点）
│   ├── worker/              # BullMQ 异步任务消费者（批改、单题重批、定锚、试卷提取、向量索引）
│   └── web/                 # React 19 + Vite + Tailwind v4 SPA（三端壳层 + Nginx 反代）
├── packages/
│   ├── schema/              # 共享 Zod 模型、类型定义与默认品牌配置
│   ├── db/                  # PostgreSQL 16 + pgvector 仓储层与 12 份不可变 SQL 迁移
│   ├── grading-core/        # 文件存储（本地 FS / S3）、加密盒、SSRF 防护、CSV/ZIP/PyTools 客户端
│   ├── grading-mcp/         # 无状态数学/图像辅助工具（crop_region、check_step_chain、run_python_math）
│   └── pi-grader/           # 整卷直批、试卷提取、先做定锚、异构挑刺复核、苏格拉底错题辅导引擎
├── services/
│   └── py-tools/            # FastAPI + PyMuPDF + Pillow + SymPy 隔离沙箱工具服务
├── evals/                   # 离线评测框架与量化计分卡（live / predictions 模式）
├── Dockerfile               # 后端 API / Worker / Migrate 多阶段镜像
├── docker-compose.yml       # 全栈编排（postgres / redis / py-tools / migrate / api / worker / web）
├── DESIGN.md                # 视觉与交互设计规范
└── docs/
    ├── ARCHITECTURE.md      # 本文档
    └── RUNBOOK.md           # 部署、本地开发、运维与迁移手册
```

### 核心设计原则

1. **双引擎解耦**：将「整卷直批（`batches` / `submissions`）」与「高保真试卷数字化（`papers` / `paper_questions`）」解耦，砍掉低效的前置框题分割流程，通过题号归一化与 1536 维语义向量实现渐进关联。
2. **异步编排与防死锁**：BullMQ 将主任务队列（`hongbi`）与定锚队列（`hongbi-anchor`）隔离，避免并发整卷批改占满工作槽而无法调度 `solve_anchor`。进度事件通过 Redis Pub/Sub（前缀 `hongbi:progress:<db>:`）推送至浏览器 SSE 通道。
3. **品牌运行时解耦**：界面品牌信息由服务端 `GET /api/brand` 统一提供，默认值为「唯智学鉴工坊」，可通过 `APP_BRAND_NAME`、`APP_BRAND_MARK`、`APP_BRAND_SLOGAN`、`APP_BRAND_SUBTITLE` 环境变量按部署实例覆写，无需重新构建前端。

---

## 2. 三角色隔离与前端路由分流

系统严格区分三种角色，服务端按角色与资源归属实施强制鉴权，前端通过独立门禁与三套壳层隔离：

| 角色 | 默认首页 | 前端壳层与路由 | 核心职责 |
|---|---|---|---|
| **管理员（`admin`）** | `/admin/overview` | `AdminShell`：`/admin/overview`、`/admin/engines`、`/admin/users`、`/admin/classes`、`/admin/system` | 全局运营概览、AI 引擎与模型路由配置、用户与配额治理、全校班级监管、系统诊断与工具 |
| **教师（`teacher`）** | `/batches` | `AppShell`：`/batches`、`/batches/:batchId`、`/batches/:batchId/submissions/:submissionId`、`/papers`、`/papers/:paperId`、`/classes`、`/mistakes`、`/settings` | 阅卷批次与逐题核分、电子试卷与 Rubric 管理、班级与作业收发/批改/返还、教师错题本与练习卷打印、个人偏好与 Prompt 模板 |
| **学生（`student`）** | `/student/assignments` | `StudentShell`（手机竖屏优先 H5）：`/student/assignments`、`/student/assignments/:assignmentId`、`/student/mistakes`、`/student/profile` | 查看作业与附件、拍照/上传提交、查看已返还批改与标注 PDF、个人错题订正与苏格拉底式 AI 辅导、6 位班级码自由进退班 |

- 管理员可按需切换到教师工作台路由开展教学操作，但学生账号严格锁定在 `/student/*`，任何跨角色访问在前端门禁与后端路由均会被拦截。
- 登录态使用 `HttpOnly` + `SameSite=Strict` 会话 Cookie（`hongbi_session`），支持多标签页会话同步；密码修改、角色变更或账号禁用会递增 `auth_version` 并即时吊销历史会话。

---

## 3. 核心业务闭环

### 3.1 班级 6 位码自由进退与作业收发闭环

1. **建班与进退班**：教师在 `/classes` 创建班级并生成 6 位数字班级码（支持刷新班级码）。学生既可在 `/login?mode=register`（或带 `?code=XXXXXX` 邀请链接）无班直接注册或携码注册，也可登录后在 `/student/profile` 凭 6 位码自由加入或退出班级，并支持加入多个班级。
2. **布置作业**：教师选择班级、填写作业标题/截止时间/说明、可关联电子试卷或上传题目附件，发布后自动为班级生成作业条目。
3. **学生提交与防重**：学生在手机端 H5 上传多张作业照片或 PDF，支持幂等 `requestId` 与截止前重新提交。
4. **一键批改与返还**：教师在班级作业详情页一键将已提交答卷导入或关联至阅卷批次执行 AI 批改与人工复核；复核确认后点击「返还成绩」，学生端立即可见逐题得分、过程分明细、批注 PDF，错题自动沉淀至学生个人错题本。
5. **个人错题订正闭环**：学生可在 `/student/mistakes` 拍照上传订正图、标记掌握状态，并通过多模态苏格拉底对话获得启发式提示（不直接泄露完整答案）。

### 3.2 整卷直批、试卷 LaTeX 提取与语义检索

- **整卷直批与高精度选项**：支持多页 PDF/图片直接渲染（预览图 + 2400px 高清原图），支持纯中文 Prompt 模板库、Rubric 步骤分（先抄写步骤再逐项评分）、无标准答案时的批次级先做定锚（`solve_anchor`），以及可选异构模型独立挑刺复核（`recheckMode: 'smart'`）。
- **试卷数字化**：独立引擎将扫描件/PDF 提取为结构化 LaTeX 题干、参考答案、解析与分步评分标准，支持编辑、拆题/合题/补题、配图裁剪与打印导出。
- **静默 1536 维语义索引**：配置嵌入模型后，题库题目（`paper_questions`）与错题（`mistakes`）在写入时于后台静默计算 1536 维向量并写入 `pgvector` HNSW 余弦索引；无向量配置时自动无缝降级为 PostgreSQL 关键词/题号检索，前端零报错干扰。存量数据可通过 `pnpm index:vectors` 批量补齐或重建。

---

## 4. HTTP API 路由与 SSE 事件流

所有后端 HTTP 端点统一挂载在 `/api` 前缀下，由 Vite 开发代理与 Nginx 反向代理转发至 Fastify（默认端口 `8082`）：

| 模块 | 路由前缀 / 代表端点 | 说明 |
|---|---|---|
| **公开与认证** | `GET /api/health`、`GET /api/brand`、`POST /api/auth/login`、`POST /api/auth/register-student`、`POST /api/auth/logout`、`GET /api/me`、`PATCH /api/me/prefs`、`PATCH /api/me/password` | 探活、运行时品牌配置、登录/学生注册、会话与个人设置 |
| **阅卷与导出** | `/api/batches/*`、`/api/submissions/*`、`/api/results/*` | 批次管理、答卷上传与排页序、整卷批改/单题重批/挑刺裁决、人工改分与撤销、PDF/CSV/ZIP 导出 |
| **试卷与题库** | `/api/papers/*`、`/api/questions/*`、`/api/search` | 试卷上传提取、题目 CRUD 与配图、跨题库与错题多级语义/关键词检索 |
| **班级与作业** | `/api/classes/*`、`/api/assignments/*` | 教师端班级/成员/6 位码管理、作业布置、附件读取、收卷与成绩返还 |
| **学生端 H5** | `/api/student/classes/*`、`/api/student/assignments/*`、`/api/student/mistakes/*` | 学生自由进退班、作业提交与退回查看、个人错题订正与启发式辅导 |
| **错题与 Prompt** | `/api/mistakes/*`、`/api/topics/*`、`/api/prompt-templates/*` | 教师错题归集/练习卷导出/AI 提示对话、知识点标签、Prompt 模板库 |
| **管理员治理** | `/api/admin/overview`、`/api/admin/users/*`、`/api/admin/classes/*`、`/api/providers/*` | 全局统计、用户配额与角色管理、班级监管、AI 引擎与模型通道配置（支持 4 类协议与思考强度） |
| **实时事件流（SSE）** | `GET /api/batches/:id/events`、`GET /api/papers/:id/events` | 实时推送批改/提取进度；Nginx 与上游反向代理必须关闭缓冲（`proxy_buffering off` / `flush_interval -1`） |

---

## 5. 数据存储与安全基线

- **数据库迁移**：`packages/db/migrations/` 内维护 12 份按序执行的 SQL 迁移文件，通过 `hongbi_migrations` 表与 `pg_advisory_xact_lock` 保障幂等与并发安全。已落库的迁移文件名与内容视为不可变历史契约，后续变更只能追加新编号迁移。
- **对象存储**：支持本地文件系统（默认 `STORAGE_ROOT=data`，容器内挂载为 `/app/data`）及 S3/MinIO/R2 兼容对象存储。PDF 导出缓存按 `exports/<submissionId>/<mode>-<uuid>.pdf` 存储并在改分/重批时自动失效清理。
- **密钥与网络安全**：AI 引擎密钥经 `KEY_ENCRYPTION_KEY`（32 字节 hex）以 AES-256-GCM 落库加密；模型服务端点经 DNS 解析校验与 IP 固定防止 SSRF，非 `https://` 或内网地址仅允许管理员配置；`py-tools` 容器以只读根文件系统、丢弃全部 Linux Capability、限制内存与进程数的方式隔离运行。
