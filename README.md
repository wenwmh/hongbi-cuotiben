<div align="center">

# 题迹 · Tiji

**面向教师与教研管理者的可核验 AI 整卷阅卷、高保真试卷数字化与错题管理桌面工作台**

`TypeScript 全栈` · `Pi SDK 多协议 Agent` · `PostgreSQL 16 + pgvector` · `PyMuPDF & SymPy` · `React + KaTeX`

[核心理念](#核心理念) · [系统架构](#系统架构) · [核心能力](#核心能力) · [快速开始](#快速开始) · [仓库结构](#仓库结构) · [文档索引](#权威文档) · [迭代路线图](#下一轮迭代路线图)

</div>

---

## 核心理念

题迹 v3 彻底砍掉了传统 AI 阅卷中低效的前置框题分割（Alignment）与过度防御流程，将「**整卷直批**」与「**高保真试卷数字化**」解耦为两条独立引擎，并通过题号与向量相似度实现渐进关联。

| 维度 | 传统前置分割方案 | 题迹 v3 |
|---|---|---|
| **上传与启动** | 上传后须人工逐页画题框、校验断档再二次启动 | 拖拽整套答卷照片或 PDF，自动合并多页整卷，**1 步直达批改台** |
| **批改执行** | 按单题切图孤立批改，跨页题断链、上下文割裂 | **≤ 8 页单窗一次交由 Pi Agent**，> 8 页 6 页滑窗重叠归并，按需放大与 SymPy 验算 |
| **人工复核** | 重型画框编辑、改分须填必填证据与二次解锁 | 轻量原生高清阅读器，**1 键改判即存**；单题重批仅锁本题，绝不阻断整卷 |
| **试卷与配图** | 强绑定批改流程，直接抠取低清扫描脏图 | 空白试卷独立提取结构化 LaTeX，模型重绘干净 **SVG + TikZ** 矢量配图 |
| **错题与题库** | 必须先建题库才能入错题本 | 先抽后批直接绑定原题；自由批改即时摘录错题，支持事后一键回绑与 `pgvector` 归并 |

---

## 系统架构

```text
                    +---------------------------------------------------+
                    |  apps/web · 桌面端工作台 (React + Vite + KaTeX)    |
                    |  快速整卷直批 · 双栏秒改台 · 三栏 LaTeX 校对台      |
                    +-------------------------+-------------------------+
                                              | HTTP / SSE (/api/v2)
                                              v
                    +---------------------------------------------------+
                    |  apps/api · Fastify 服务端                         |
                    |  SameSite=Strict · Origin 校验 · 限流 · 导出 PDF   |
                    +------------+-------------------------+------------+
                                 |                         |
                    enqueue jobs |                         | pub/sub SSE
                                 v                         v
                    +---------------------------------------------------+
                    |  Redis 7 · BullMQ 队列 & 实时进度事件总线          |
                    +-------------------------+-------------------------+
                                              |
                                              v
                    +---------------------------------------------------+
                    |  apps/worker · 4 任务异步引擎                      |
                    |  整卷批改 · 单题重批 · 试卷提取 · pgvector 向量化   |
                    +------------+-------------------------+------------+
                                 |                         |
                                 v                         v
      +----------------------------------------+  +----------------------------------+
      |  packages/pi-grader (Native Pi SDK)    |  |  services/py-tools (FastAPI)     |
      |  OpenAI Completions / Responses        |  |  PyMuPDF 渲染 & 中文红笔批注导出  |
      |  Anthropic Messages / Google GenAI     |  |  SymPy 实数域等价与受限验算沙箱   |
      |  Tools: crop_and_zoom / verify_math /  |  +----------------------------------+
      |         run_python_math / submit_result|
      +-------------------+--------------------+
                          |
                          v
      +-------------------------------------------------------------------------+
      |  PostgreSQL 16 (pgvector HNSW) · 12 张核心表 + 本地 / S3 对象存储        |
      +-------------------------------------------------------------------------+
```

---

## 核心能力

### 1. 整卷直批与「纸墨编辑室」秒改台
- **1 步快速整卷直批**：阅卷台首页顶部支持直接拖入多张手机试卷照片或 PDF，自动合并为 1 份多页整卷，内置多页缩略图条支持调整页序与剔除错页，提交后直接进入批改台。
- **智能班级批改**：关联班级名册时，同名学生的多张照片自动归并为同一份多页答卷；强制合卷场景逐文件校验归属，杜绝跨学生误绑；部分上传失败保留文件级失败清单一键重试。
- **无 Konva 原生高清阅读器**：支持指针滚轮缩放、拖拽平移、90 度旋转、高对比度增强与右侧纵坐标锚点（`anchorY`）联动。
- **秒级人工改判与独立单题重批**：1 键点击即可改分并同步总分与错题本；单题 AI 重批仅将该题置为 `regrading`，整卷保持 `done` 不影响其他题操作。

### 2. 原生 Pi SDK 多协议 Agent 运行时
- **四大协议原生接入**：基于 `@earendil-works/pi-coding-agent`（`createAgentSession`），统一支持 `openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`。
- **6 档推理强度与 32K 预算**：支持在设置页配置 `off / minimal / low / medium / high / xhigh` 推理强度；应用级 **32K（`32768`）输出预算**与每窗独立 **600 秒**超时，并依据 `baseUrl` 与第一方官方提供商自动匹配内置模型目录上限与推理档位。
- **动态回合软收口与活体进度**：工具模式按页数动态分配 `18–36` 轮预算，接近上限时引导模型汇总调用 `submit_result` 优雅收口；工具调用过程经 SSE 实时推送当前步骤，异常时在抛错前强制凭据脱敏并透传结构化状态码。
- **3 个无状态工具**：按需调用 `crop_and_zoom`（高清局部放大）、`verify_math`（SymPy 等价性校验）与 `run_python_math`（受限数学沙箱，无文件系统与网络权限）。

### 3. 独立高保真试卷 LaTeX 提取与向量题库
- **高保真转录与矢量重绘**：空白试卷（及可选参考答案）独立提取为结构化 LaTeX，几何图、函数图像与坐标系由模型重绘为干净无损的 **SVG + TikZ**（后端 `saxes` + 前端 `DOMParser` 双重 XML 白名单清洗）。
- **三栏 LaTeX 校对台与多格式导出**：左原卷图、中 LaTeX/SVG 源码编辑、右 KaTeX + SVG 实时预览；支持一键导出 `.tex`、`.md`、`.json`。
- **混合语义检索与渐进关联**：基于 PostgreSQL 16 `pgvector` HNSW 余弦索引与关键词 RRF 混合排序，支持以题搜题、事后 `link-paper` 按题号一键回绑，以及错题 Top-3 相似原题归并。

### 4. 默认开启的安全与隐私基线
- **鉴权与同源防线**：HttpOnly + `SameSite=Strict` 会话 Cookie、非安全方法 `Origin` / `Sec-Fetch-Site` 严格同源校验、改密/改角色自动递增 `auth_version` 吊销历史会话。
- **密钥与出站防护**：模型 API Key 采用 **AES-256-GCM** 加密落库永不明文回传；所有模型出站请求（含 Google SSE 适配器）经 `createSafeFetch` 固定解析 IP、阻断私网 SSRF 与重定向；上游错误正文严格脱敏。

---

## 快速开始

### 环境要求
- **Node.js** `>= 22.19.0`、`pnpm@12.17.0`
- **Docker & Docker Compose**（一键启动 PostgreSQL 16 `pgvector`、Redis 7 与全套服务）
- **Python 3.12+ & `uv`**（仅本地源码调试 `services/py-tools` 或运行 Python 测试时需要）

### 方式一：Docker Compose 一键部署（推荐）

```bash
# 1. 复制环境变量模板，填入本机唯一数据库密码、管理员密码与 64 位 hex 加密密钥
cp .env.example .env

# 2. 构建并启动完整 v3 服务栈（postgres_v3 / redis_v3 / assets_v3 独立隔离卷）
docker compose -f docker-compose.v2.yml up -d --build

# 3. 验证服务健康状态（默认 Web 入口 http://localhost:8080）
curl -s http://127.0.0.1:8080/api/v2/health
```

### 方式二：本地源码开发与验证

```bash
# 安装依赖并构建后端包
pnpm install --frozen-lockfile
pnpm build:backend

# 启动 Python 渲染与 SymPy 沙箱服务（默认端口 8010）
(cd services/py-tools && uv sync && uv run uvicorn app:app --host 127.0.0.1 --port 8010)

# 执行 v3 数据库迁移（自动拒绝误连旧版 v2 库）
pnpm db:migrate

# 分别启动 API、Worker 与前端开发服务器
pnpm dev:api       # http://127.0.0.1:8082
pnpm dev:worker    # BullMQ 队列消费者 + 启动自动恢复任务
pnpm dev:web       # http://127.0.0.1:5173
```

### 常用工程命令

| 命令 | 说明 |
|---|---|
| `pnpm typecheck` | 全仓库 TypeScript 严格类型检查（含后端、测试与 Web） |
| `pnpm build` | 构建所有 Workspace 包与前端生产产物 |
| `pnpm test` | 运行后端与前端 Vitest 单元测试 |
| `(cd services/py-tools && uv run pytest)` | 运行 PyMuPDF / SymPy 工具服务测试套件 |
| `pnpm index:vectors` | 为尚无向量的题库与错题生成 1536 维 `pgvector` 向量 |
| `pnpm index:vectors -- --all` | 强制全量重建全部题库与错题向量 |

> 零跳过真实全栈集成测试（真实 PostgreSQL 16 + Redis 7 + PyMuPDF）、生产 HTTPS 代理配置与故障排查请见 [`docs/v3/RUNBOOK.md`](./docs/v3/RUNBOOK.md)。

---

## 仓库结构

```text
hongbi-cuotiben/
├── apps/
│   ├── api/                 # Fastify /api/v2 HTTP、SSE 与 PDF/CSV/ZIP 导出服务
│   ├── worker/              # BullMQ 4 任务 Worker、队列恢复与向量索引 CLI
│   └── web/                 # React + Vite + Tailwind 桌面端教师/管理员工作台
├── packages/
│   ├── schema/              # 前后端共享 Zod 契约与题号规范化
│   ├── db/                  # PostgreSQL 16 (pgvector HNSW) 12 表仓储与增量迁移
│   ├── grading-core/        # SSRF 安全传输、AES-256-GCM、对象存储、SVG 清洗与 RRF
│   ├── grading-mcp/         # 3 个无状态阅卷工具与 MCP 适配层
│   └── pi-grader/           # 原生 Pi SDK 多模态整卷批改与试卷提取引擎
├── services/
│   └── py-tools/            # 轻量 Python FastAPI（PyMuPDF 渲染批注 + SymPy 沙箱）
├── evals/                   # 离线评测框架与冻结 v1-baseline 对照适配器
└── docs/
    ├── v3/                  # 当前 v3 权威架构契约与运维验证手册
    └── v2/                  # 历史重构演进归档（已由 v3 取代）
```

---

## 权威文档

| 文档 | 内容定位 |
|---|---|
| [`docs/v3/DESIGN_AND_SPEC.md`](./docs/v3/DESIGN_AND_SPEC.md) | **唯一事实源**：v3 架构原则、极简状态机、12 表模型、API 契约与后续路线图 |
| [`docs/v3/RUNBOOK.md`](./docs/v3/RUNBOOK.md) | 部署、环境变量、数据库迁移、向量 CLI 与零跳过真实全栈集成测试手册 |
| [`DESIGN.md`](./DESIGN.md) | 桌面端「纸墨编辑室」视觉 Token、排版、矢量图安全与核心交互规范 |
| `docs/v2/` | 历史演进归档文档（已标注归档，仅供参考） |

---

## 下一轮迭代路线图

基于真实中学数学多页试卷的端到端实测，下一轮迭代（v3.1 / v4）将聚焦真实考卷的**可控性、过程分尺度与批改稳定性**，规划详见 [`docs/v3/DESIGN_AND_SPEC.md#8-下一轮迭代计划next-iteration-roadmap`](./docs/v3/DESIGN_AND_SPEC.md#8-下一轮迭代计划next-iteration-roadmap)：

| 规划模块 | 目标与核心思路 |
|---|---|
| **可配置 Prompt 模板库** | 设置页内置与自定义批改/提取模板，批次级一键选模板并叠加本次考试临时口径 |
| **过程分结构化 Rubric** | 为解答题拆解步骤采分点与 `step_scores` 明细，支持自由批改一键固化为本批标准答案 |
| **两阶段高清并发精审** | 整卷统筹题号与客观题 + 解答/作图题按 2400px 单页高清图并发精审，强制先原样抄录步骤再逐行验错 |
| **独立挑刺复核（可选）** | 针对高风险大题由独立审稿 Agent 专门找茬，存在分歧时自动标黄并排呈现给教师一键拍板 |

---

## 隐私与协作约定

- 严禁向仓库提交 `.env`、`data/`、`eval-data/`、`eval-runs/`、真实学生作业、API 密钥或临时测评结果。
- 协作推送规则遵循根目录 [`AGENTS.md`](./AGENTS.md)。
