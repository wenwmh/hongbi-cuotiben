# 红笔错题本 v2 重构架构文档（历史归档）

> **文档状态**：历史归档（Superseded by v3）。本文记录了 v2 阶段设计，现已被 [**`docs/v3/DESIGN_AND_SPEC.md`**](../v3/DESIGN_AND_SPEC.md) 与 [**`docs/v3/RUNBOOK.md`**](../v3/RUNBOOK.md) 取代，请勿再以本文作为当前实现依据。
> **历史路线**：Route A —— TypeScript 全栈 + 确定性 Workflow 骨架 + `@earendil-works/pi-coding-agent`（Pi SDK）受控智能节点 + Grading MCP 工具箱 + 轻量 Python 数学/PDF 沙箱

---

## 1. 重构背景与设计铁律

v1 版本以“零 npm 依赖、无构建、前端直连流式编排”快速验证了教学场景，但继续演进面临四个结构性瓶颈：

1. **许愿式 Mega-Prompt + 脆弱正则补丁**：在浏览器端通过超长提示词要求 VLM 一次性完成定位、识字、解题、判分、画框，并通过狭窄正则（如单题型一次函数校验、特定句式几何证明检查）不断“打地鼠”。
2. **定位模糊的本地 OCR**：主批改链路并未使用 OCR，仓库中唯一的 `native/local-search.swift`（macOS Apple Vision）仅用于错题本搜图，既跨不了平台，也无法处理数学公式、涂改手写和几何图形语义。
3. **重逻辑滞留在浏览器**：27 个共享全局变量的 `<script>` 承载了 PDF 渲染、裁图、并发重试和 IndexedDB 草稿，后端仅做代理和 `db.json` 整库落盘，无法可靠执行全班长任务与审计追踪。
4. **缺少评测基线（Evals）**：现有 215 个测试全部为 Mock 状态机，无真实试卷准确率、成本、延迟基线，无法判断任意改动是正向收益还是负向退化。

### v2 六条不可违背的工程铁律

1. **放弃“零依赖”，拒绝“重型 OCR”**：拥抱成熟的 TypeScript/Web/队列/数据库生态以换取工程质量与迭代效率；**不引入**数 GB 权重、重 CUDA/PyTorch 依赖的传统本地 OCR 引擎，感知上限交给通用强 VLM + 主动视觉工具（Active Vision）。
2. **确定性骨架必须用代码固化**：拆页、并发与限流、幂等重试、断点续跑、同卷标准版本锁、计费审计、总分聚合、原卷 PDF 合成与数据入库，100% 由确定性代码控制，**绝不把系统级流程控制交给自由 Agent**。
3. **复杂判题交给受控 Pi SDK Agent 节点**：不手搓脆弱的多轮 VLM 循环与正则 JSON 修复器，复用 `@earendil-works/pi-coding-agent` SDK 作为 Workflow 内的受控智能节点，通过 MCP 注入视觉裁切、盲读门控与 SymPy 数学验算工具。
4. **严格分级路由，按需升级**：清晰客观题与常规短答案走低成本结构化快通道或符号验算，仅将复杂解答/证明、图文作图、低置信度或分歧样本路由到完整 Pi Agent 节点。
5. **盲读隔离与安全沙箱**：批改 Agent 在锁定学生实际作答前**绝对不可见**教师参考答案；严禁向批改 Agent 暴露宿主机 `bash`/`read`/`write`/`edit` 工具，防止卷面文字触发 Prompt Injection。
6. **Eval-First（基线驱动）**：没有跑通真实试卷 Eval 基线对比的 Prompt、工具、模型路由或阈值改动，**禁止合入主干**。

---

## 2. 目标技术栈（Route A）

| 层级 | 技术选型 | 选型理由 |
|---|---|---|
| **仓库结构** | `pnpm` Workspace Monorepo（TypeScript 5.x） | 前后端、Workflow、MCP Server、Eval 共享同一套 `Zod` 类型契约，零接口漂移。 |
| **前端应用** | `Vite` + `React 19` + `TypeScript` + `Tailwind CSS` + `shadcn/ui` | 告别全局脚本拼接；高效构建老师端高密度审阅台与学生端移动端页面。 |
| **前端状态与画布** | `TanStack Query` + `Zustand` + **`react-konva`** + `KaTeX` | `react-konva` 专业承接原卷缩放、题框拖拽修正、勾叉坐标微调；SSE 实时推送批改进度。 |
| **后端 API 服务** | `Node.js 22+` + **`Fastify`**（或 `Hono`）+ `Zod` | 高性能、原生 Schema 校验与 OpenAPI 导出、流式 SSE 友好。 |
| **数据库与 ORM** | **`PostgreSQL 16`** + **`Drizzle ORM`**（含 `pgvector` 扩展） | 替代 `db.json` 与浏览器 IndexedDB；支持事务、并发锁、JSONB 存 Trace、`pgvector` 支撑错题语义检索。 |
| **任务队列与工作流** | **`BullMQ` + `Redis`**（演进可选 `Temporal`） | 固化 DAG 状态机、按 Provider 维度限流退避（429 降速）、重启恢复且绝不自动重发已付费节点。 |
| **文件/对象存储** | 统一 `StorageAdapter`（本地目录 / `MinIO` / S3/R2） | 原卷 PDF、预处理页图、裁切局部图、导出批注 PDF 全部服务端持久化，支持跨设备恢复。 |
| **Tier 1/2 VLM 调用** | **`@earendil-works/pi-ai`**（或 `Vercel AI SDK`） | 与 Pi SDK 共享模型与凭据体系，强约束 Structured Outputs，精确记录每次调用 Token 用量。 |
| **Tier 3 Agent 节点** | **`@earendil-works/pi-coding-agent`（Pi SDK）** | 嵌入进程内运行，通过 `DefaultResourceLoader` + `createMcpExtension()` 挂载受控工具与扩展钩子。 |
| **Grading MCP Server** | `@modelcontextprotocol/sdk`（TS）+ `sharp` | 提供视觉主动裁切/对比/增强、盲读状态门控、Rubric 检索与结构化提交工具。 |
| **轻量 Python 工具子服务** | `Python 3.12`（仅 `FastAPI/stdio` + `SymPy` + `latex2sympy2` + `PyMuPDF` + `Pillow`） | 极轻量（无 PyTorch/CUDA/OCR 权重），专职两件 Python 最擅长的事：**数学符号等价验算**与**高精度 PDF 渲染/中文矢量批注导出**。 |

---

## 3. 核心架构：Workflow 骨架 + 三级智能路由

### 3.1 整卷 / 全班批改确定性 DAG

```text
[Stage 0: Ingest & Render]（确定性代码）
  上传 PDF/图片/HEIC → 对象存储落盘 → PyMuPDF 渲染标准整页图（2400px 归档 + 1600px 预览）
  → 写入 pages 表（幂等）

[Stage 1: Layout & Question Alignment]（确定性校验 + 轻量 VLM）
  按页并行定位题号、大题归属、初始区域 bbox 与跨页续题标记
  → 代码校验题号连续性与同卷标准（ExamTemplate）对齐
  → 缺页/重叠/题号异常直接标记待老师确认，未确认前不进入批改付费阶段

[Stage 2: Question-Level Routing & Grading]（核心批改节点，单题独立幂等任务）
  按「题型 + 是否有教师标准答案 + 预估复杂度」分流到 Tier 1 / Tier 2 / Tier 3：
  ├─ Tier 1（快通道）：清晰选择题/判断题，单次盲读 + 代码比对答案字母
  ├─ Tier 2（符号验算）：填空/直接计算题，单次盲读 + Python SymPy 等价性校验
  │         └─ 若读不清 / 无法解析 / 答案极度接近（差负号或编辑距离≤2）→ 自动升级 Tier 3
  └─ Tier 3（Pi SDK Agent 节点）：
            多步解答题、几何/函数图文题、学生手绘作图题、Tier 1/2 升级的疑难/冲突题
            → 启动受控 Pi AgentSession + Grading MCP 工具箱（详见 PI_AGENT_AND_MCP_SPEC.md）

[Stage 3: Deterministic Guard & Review Queue]（确定性代码）
  强制校验：采分点之和 == 小问得分、0 <= 得分 <= 满分、必需证据非空、置信度达标
  → 任一条件不满足或 Agent 主动声明 review_needed=true → 进入「待核对队列」
  → 自动放行题直接落库并异步同步错题本

[Stage 4: Human Review & Export]（确定性代码）
  老师在 Konva 原卷工作台集中处理「待核对队列」
  → 老师修改记录作为回流样本写入 review_feedback 表（持续扩充 Eval 集）
  → 聚合全卷/全班成绩 → Python PyMuPDF 生成原卷矢量批注 PDF 与 CSV/ZIP 导出
```

### 3.2 为什么把旧版模块收拢为统一领域模型

v1 存在三套割裂的批改逻辑：`grade.js`（日常作业）、`exam*.js`（单份试卷）、`lib/exam-class.js`（班级批改）以及 `hw.js`（班级作业），每改一条规则要同步三四个文件。

v2 统一抽象为**一套批改引擎 + 四层领域模型**：
- **`Template`（公共题目与评分标准）**：含逐小问标准答案、采分点 Rubric、满分与乐观锁 `version`。日常零散作业可视为“无预设 Template 的即席任务（ad-hoc）”。
- **`ExamBatch`（批次/作业任务）**：关联班级（可选）、绑定的 Template 快照、作业要求、发布策略（是否对学生公开答案）。单份作业 = 只有 1 份 Submission 的 Batch。
- **`Submission`（单份学生提交）**：原文件、渲染页图、题号定位清单、各题批改状态与最终成绩。
- **`QuestionAttempt`（单题批改记录）**：盲读锁定作答、判定、采分点得分、Agent Execution Trace（工具调用与 Token 明细）、人工核对覆盖记录。

---

## 4. 推荐 Monorepo 目录结构

```text
hongbi-cuotiben/
├── docs/
│   └── v2/
│       ├── ARCHITECTURE.md            # 本文件：权威总架构
│       ├── PI_AGENT_AND_MCP_SPEC.md   # Pi SDK 节点与 Grading MCP 工具规范
│       └── EVALS_SPEC.md              # 评测基线与数据集规范
├── apps/
│   ├── web/                           # Vite + React 19 + TS（老师工作台 + 学生端）
│   ├── api/                           # Fastify HTTP/SSE 服务 + 业务接口
│   └── worker/                        # BullMQ 确定性工作流 Worker（调度 Pi SDK 节点）
├── packages/
│   ├── schema/                        # 共享 Zod Schema（API、Rubric、GradeResult、Event）
│   ├── db/                            # Drizzle Schema、PostgreSQL 迁移与仓储层
│   ├── grading-core/                  # 确定性路由、算分规则、盲读门控状态机、Prompt 模板
│   ├── pi-grader/                     # 基于 @earendil-works/pi-coding-agent 的受控节点封装
│   └── grading-mcp/                   # Grading MCP Server（视觉裁切/增强 + 数学验算代理）
├── services/
│   └── py-tools/                      # 轻量 Python 服务（SymPy 验算 + PyMuPDF 渲染/导出）
├── evals/                             # 离线评测框架、Runner、指标计算与 HTML 报告生成
├── eval-data/                         # （.gitignore 忽略）私密真实试卷与 Golden Truth
├── eval-runs/                         # （.gitignore 忽略）每次评测产出的原始日志与报告
└── legacy/                            # （迁移期）保留 v1 代码作参照与 Baseline v0 对照
```

---

## 5. 分阶段演进路线与兼容策略

> **原则**：不一次性重写全部功能后才验证效果；先验证最核心的批改内核，再逐层套上服务和界面。

| 阶段 | 核心交付 | 退出门槛（Exit Gate） |
|---|---|---|
| **Phase 0：立基线** | 搭建 `evals/` 脚手架；整理首批脱敏真实试卷 Golden Dataset（≥15 份卷 / 200 题）；封装 v1 逻辑跑出 `Baseline v0` 计分卡。 | 产出可一键复现的 `Baseline v0` 指标与 Bad-Case HTML 报告，明确现状错误归因占比。 |
| **Phase 1：Pi + MCP 批改内核** | 实现 `packages/schema`、`services/py-tools`（SymPy + 裁图）、`packages/grading-mcp`、`packages/pi-grader` 与三级路由，仅用 CLI 驱动跑评测。 | 在同一 Golden Dataset 上，自动放行准确率（Selective Accuracy）与 FNR/FPR 显著优于 `Baseline v0`，且单卷成本/耗时在预算内。 |
| **Phase 2：服务端工作流与存储** | 搭建 `apps/api`、`apps/worker`、`packages/db`（Postgres + BullMQ + 对象存储），实现全班/单卷断点续跑、SSE 进度推送、PyMuPDF 原卷批注 PDF 导出与 Trace 留存。 | 支持 50 份卷并发批改，任意中止/重启后不重复扣费、不丢失已完成题。 |
| **Phase 3：前端工作台重构** | 搭建 `apps/web`（React + TS + `react-konva`），优先交付：试卷/班级批改、公共标准编辑、原卷 Konva 核对台（集中处理 `needs_review`）、PDF/CSV 导出。 | 老师完整走通“建标准 → 传卷 → 批改 → 核对疑点 → 导出批注 PDF”闭环。 |
| **Phase 4：错题本与学生端打通** | 迁移错题本（`pgvector` 语义搜题替代 Mac-only Swift OCR）、启发式订正、班级作业学生端，并打通“班级批改结果 → 学生个人错题本”。 | 完整替代 v1 全部核心场景，归档移除 `legacy/`。 |

---

## 6. 非目标（Explicit Non-Goals）

为防止架构蔓延，v2 明确**不做**以下事项：
- **不维持“零 npm 依赖 / 无构建步骤”约束**；优先使用标准 Docker Compose 一键部署。
- **不维护 macOS 专属 Swift Vision 本地搜索组件**（`native/local-search.swift` 将在 Phase 4 随 `pgvector` + 视觉摘要完全替代）。
- **不承诺在浏览器 IndexedDB 中长期存储整套学生原卷**；所有原卷与任务状态以服务端为唯一真源。
- **不把“自动全判 100% 无需老师看”作为目标**；核心目标是把**高置信题准确自动放行**，把**低置信/涂改/分歧题精准、紧凑地聚拢给老师在几分钟内核对完**。
