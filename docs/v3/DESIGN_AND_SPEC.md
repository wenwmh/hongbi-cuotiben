# 「题迹（Tiji）」v3 极简重构架构与接口契约规范

> 本文档是「题迹」瘦身重构的**唯一事实源（Single Source of Truth）**。目标是彻底消除前期过度工程与返工，砍掉低效的前置题号/题框分割流程，建立「整套试卷直批 + 独立试卷 LaTeX 高保真提取与向量化索引」双解耦引擎。

---

## 1. 核心设计原则与“明确砍掉”清单

### 1.1 必须坚持的 5 条原则
1. **彻底取消前置分割（Alignment）**：上传学生整套答卷后直接渲染并整卷直批，零前置人工画框、零二次启动。
2. **结构化抽取与阅卷解耦，通过“渐进关联”打通错题与题库**：
   - 先抽卷再批改（Batch 绑定 `paperId`）：每道题结果和错题直接外键绑定 `paperQuestionId`，共享高保真 LaTeX 原题、重绘矢量图与全班错误率统计。
   - 不抽卷直接批（自由拍作业或临时传参考答案）：批改时仅对判错/存疑题顺带输出 `wrongExcerptLatex`，错题本立即可用并可独立建向量索引。
   - 先批后抽 / 查重归并：支持 `POST /batches/:id/link-paper` 按题号事后一键回绑，或通过 `pgvector` 相似度将错题归并到题库原题。
3. **AI 严谨，人类极简**：AI 侧允许按需调用无状态验算/放大工具并经 JSON Schema 校验；老师人工改判只需传 `{ score, verdict?, comment? }`，1 次点击即刻保存，绝不把 AI 护栏套在老师头上。
4. **单题独立重批，绝不锁整卷**：重批单题只把该题 `status` 标为 `regrading`，整卷保持 `done`，其余题目可继续改分。
5. **不抠脏图，矢量重绘**：试卷提取遇到几何图/函数图像/坐标系/表格等配图，不从扫描件硬抠脏图，而是由模型生成干净完整的矢量图（`SVG` 供网页无损渲染，`TikZ` 嵌入 `.tex` 导出）。

### 1.2 明确砍掉的过度设计（禁止在新实现中复活）
- ❌ `alignment` 状态、Stage 1 强制人工停顿、Layout VLM 逐页框题、`inspectAlignment` 重叠/连续性阻断、`waivedIssues` 豁免系统。
- ❌ `BlindReadLock` 强制两阶段门控、`VisualDelivery` 强制送达检查、对人类教师改判的 `evidence` 必填与毫分严格求和阻断。
- ❌ `9 状态 × 5 Stage`、`/start` 与 `/resume` 动词分裂、`generation` / `deliverySeq` / `leaseEpoch` / `withSubmissionHandoff` / `paid_requests` 复杂事后对账机与 `lateTraceIds`。
- ❌ 前端 `konva` / `react-konva` 拖拽画框编辑器（替换为轻量只读高清原卷阅读器）。
- ❌ 学生端自助交卷 `hand-in` 与学生专属裁切视图（当前阶段专注桌面教师/管理员工作台，保留班级与学生花名册表用于成绩归属和未来扩展）。

---

## 2. 极简状态机

### 2.1 答卷状态机（Submission，仅 4 态）
```
上传完成 ──► queued ──► grading ──► done    (needsReviewCount > 0 仅为计算属性/角标，不拆互斥态)
               ▲           │
               │           ▼
               └─── POST /run ◄── failed
```
- `queued`：已上传至少 1 份原卷，排队等待后台渲染与批改。
- `grading`：后台正在执行渲染与整卷直批（`progressText` 实时描述阶段，如「正在渲染原卷」「正在批改第 1–6 页」）。
- `done`：已出全部题目结果，可随时人工改分、单题重批、导出 PDF/CSV、同步错题。
- `failed`：发生不可恢复错误（记录 `error`），调用统一 `POST /submissions/:id/run` 即可一键重试。

### 2.2 单题状态机（QuestionResult，独立 3 态）
- `ok`：已定分（AI 自信出分或教师已人工确认/改判）。
- `needs_review`：AI 存疑（如字迹模糊、题意歧义、分值不稳），前端置顶/标黄提醒教师确认。
- `regrading`：正在后台单独重批这一题，完成后更新为 `ok` 或 `needs_review` 并重算答卷总分与错题，**期间不修改 `submission.status`，不影响该卷其他题改分**。

### 2.3 独立试卷提取状态机（Paper，仅 4 态）
```
上传试卷 ──► queued ──► extracting ──► done   (可随时三栏校对、导出 .tex/.md、建向量索引)
               ▲             │
               │             ▼
               └── POST /run ◄── failed
```

---

## 3. 精简数据模型（PostgreSQL 16 + pgvector，迁移 `0000_v3` → `0002_v3_provider_thinking`）

仅保留 **12 张极简核心表**（统一 `uuid` 或文本主键，所有时间 `timestamptz` ISO 字符串；启动由 `packages/db/src/migrate.ts` 按序幂等执行 `0000_v3`、`0001_v3_provider_apis`、`0002_v3_provider_thinking`，并拒绝误连旧版 v2 数据库）：

1. **`users`**: `id, username (unique, lower 3..64), role ('admin'|'teacher'|'student'), password_hash, auth_version (int default 1), disabled (bool default false), prefs (jsonb: { locale, providerId? }), created_at`
2. **`sessions`**: `id (sha256 token), user_id, auth_version, expires_at`
3. **`providers`**: `id, owner_id, name, api ('openai-completions'|'openai-responses'|'anthropic-messages'|'google-generative-ai'), base_url, model, thinking ('off'|'minimal'|'low'|'medium'|'high'|'xhigh', default 'off'), embedding_model (nullable), encrypted_key, shared (bool), input_cost (double), output_cost (double), created_at`
4. **`classes`**: `id, owner_id, name, code (6 digits unique), created_at`
5. **`memberships`**: `id, class_id, student_id, joined_at` (unique `(class_id, student_id)`)
6. **`papers`**（独立试卷库）:
   `id, owner_id, title, subject (default ''), source_files (jsonb: [{key, mime, name, bytes}]), answer_files (jsonb), page_count (int default 0), status ('queued'|'extracting'|'done'|'failed'), progress_text (default ''), error (nullable), full_latex (text default ''), created_at, updated_at`
7. **`paper_questions`**（高保真结构化单题 + 向量索引）:
   `id, paper_id (FK cascade), owner_id, order_index (int), no (text), kind ('choice'|'boolean'|'fill'|'written'), max_score (double default 5), stem_latex (text), options_json (jsonb: string[]), answer_latex (text default ''), analysis_latex (text default ''), figure_svg (text nullable), figure_tikz (text nullable), figure_caption (text nullable), knowledge_points (jsonb: string[]), normalized_text (text default ''), embedding (vector(1536) nullable), created_at, updated_at`
   - 建 HNSW 余弦索引：`CREATE INDEX ... USING hnsw (embedding vector_cosine_ops)`。
8. **`batches`**（阅卷任务）:
   `id, owner_id, title, class_id (nullable), paper_id (nullable FK papers set null), provider_id (nullable), reference_text (text default ''), reference_files (jsonb: [{key, mime, name, bytes}]), instructions (text default ''), published (bool default false), show_answers (bool default false), created_at`
9. **`submissions`**（学生答卷，4 状态）:
   `id, batch_id (FK cascade), student_id (nullable), label, source_files (jsonb: [{key, mime, name, bytes}]), page_count (int default 0), status ('queued'|'grading'|'done'|'failed'), progress_text (default ''), error (nullable), total_score (double nullable), max_score (double nullable), needs_review_count (int default 0), export_key (text nullable), created_at, updated_at`
10. **`question_results`**（逐题批改结果，替代旧 attempts/traces/paid_requests）:
    `id, submission_id (FK cascade), paper_question_id (nullable FK paper_questions set null), order_index (int), question_no (text), page (int default 1), anchor_y (double nullable, 0..1000 粗略纵坐标用于红笔侧标), verdict ('correct'|'partial'|'wrong'|'blank'|'review'), score (double nullable), max_score (double), status ('ok'|'needs_review'|'regrading'), student_answer_latex (text default ''), comment (text default ''), wrong_excerpt_latex (text nullable), teacher_overridden (bool default false), ai_meta (jsonb nullable: { model, durationMs, inputTokens, outputTokens, costUsd?, toolCalls?: [{tool, summary, durationMs}] }), updated_at`
11. **`topics`**: `id, owner_id, title, created_at`
12. **`mistakes`**（错题本，渐进关联 + 向量索引）:
    `id, owner_id, question_result_id (nullable FK question_results set null), paper_question_id (nullable FK paper_questions set null), title, stem_latex (text), student_wrong_latex (text default ''), analysis_latex (text default ''), figure_svg (text nullable), topic_ids (jsonb: string[]), favorite (bool default false), corrections (jsonb: [{createdAt, answer, note?}]), normalized_text (text default ''), embedding (vector(1536) nullable), created_at, updated_at`
    - 建 HNSW 余弦索引。

> 原卷渲染页图统一按确定路径存对象/本地存储：`pages/{ownerType}/{entityId}/p-{page}-preview.jpg` 与 `p-{page}-full.jpg`（`ownerType` 为 `submission` 或 `paper`），无需单独建冗余 `pages` 表（仅记录 `page_count`）。

---

## 4. 两大后台引擎与 3 个无状态工具

### 4.1 Pi SDK 运行时与 3 个无状态工具（`packages/pi-grader` & `packages/grading-mcp`）
- **原生 Pi Agent 运行时**：`packages/pi-grader` 直接使用 `@earendil-works/pi-coding-agent`（`createAgentSession`，纯内存 `InMemoryCredentialStore` + `InMemoryModelsStore`，`noTools: 'builtin'`）原生驱动 OpenAI Completions / OpenAI Responses / Anthropic Messages / Google Generative AI 四大协议（Google 流式适配器通过 `streamSafeGoogle` 同样强制走 `createSafeFetch` SSRF 校验并完整透传 `systemInstruction`、`parametersJsonSchema`、`thinkingConfig` 与多轮 `thoughtSignature`）。
- **充裕预算与 6 档推理强度**：支持 `thinking: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'`，默认 **`maxTokens = 32768`（32K）**、上下文窗口 `256000`、单窗超时 `600s`；工具模式按页数动态分配 `18–36` 轮预算，并在倒数 2 轮触发**软上限收口**（拦截额外裁图/验算，引导模型立即调用 `submit_result`），彻底避免硬斩首和上游错误被吞。
- **工具化结构提交 + 活体进度**：统一通过 `submit_result` 自定义工具提交结果；宽容剥离多余字段（去 `strictObject`），校验失败时把错误文本回传给 Pi 让模型当场自纠；每次工具调用实时通过 `onProgress` 推送 SSE 活体状态，异常时透传真实上游错误/截断原因。
- **3 个按需无状态工具**（工具报错回传 Pi 自纠，无盲读状态门控）：
  1. **`crop_and_zoom({ page, bbox, scale? })`**：从指定页高清图裁切放大区域返回 JPEG（限制合法页码与像素上限；Prompt 引导多区域同轮并行裁切）。
  2. **`verify_math({ student_latex, reference_latex, domain?, variables? })`**：调用 `py-tools /math/verify` 用 SymPy 验证数学等价性。
  3. **`run_python_math({ script })`**：调用 `py-tools /math/script` 在受限 SymPy/Python 沙箱里执行极端复杂的代数/微积分/数值验证（替代通用 bash，零文件系统和网络权限）。

### 4.2 引擎 A：整卷直批（`gradeSubmission` & `regradeSingleQuestion`）
- **参考标准组装（支持 A / B / C 三种输入）**：
  - 若 `batch.paperId` 存在：加载 `paper_questions`，把标准题单（`no, maxScore, stemLatex, answerLatex, analysisLatex`）注入系统上下文。
  - 若 `batch.referenceFiles` 存在：渲染为图片一并附作参考答案材料。
  - 若 `batch.referenceText` / `batch.instructions` 存在：附入文本上下文。
  - 若三者均空：模型先在内部自行求解再批改学生作答。
- **整卷输入与分段**：
  - 页数 `<= 8` 页：全部页图（预览分辨率 1600px）一次传入模型；模型可按需调用 3 个无状态工具（动态 `18–36` 轮软上限收口，32K 输出上限，单窗超时 600s），最后提交整卷结构化 JSON（每题含 `question_no, page, anchor_y?, verdict, score, max_score, needs_review, student_answer_latex, comment, wrong_excerpt_latex?`）。
  - 页数 `> 8` 页：按每段 6 页、相邻重叠 1 页的滑窗分批调用，按原始题号合并并在写入事务内依据最新标准卷统一归并（去「第/题」唯一匹配，避免写入前修改标准卷导致错绑或重复算满分）；漏题重批自动跨窗全卷扫描。
- **后处理与错题同步**：
  - 若关联了 `paperId`，按标准化题号（NFKC 去空格）自动填充 `paper_question_id`。
  - 计算 `total_score`、`max_score`、`needs_review_count`。
  - 对 `verdict` 为 `partial | wrong | blank` 的题目自动同步 `mistakes`：
    - 若已有对应 `question_result_id` 的错题则更新，不再重复创建；若老师改判为 `correct` 则自动移除自动生成的错题（保留手动录入错题）。
    - 有 `paper_question_id` 时同步其 `stem_latex`、`figure_svg` 并保留外键；无 `paper_question_id` 时采用 `wrong_excerpt_latex` 作为 `stem_latex`。

### 4.3 引擎 B：高保真试卷 LaTeX 提取与向量化（`extractPaper` & `indexEmbeddings`）
- **高保真提取**：
  - 将空白试卷（及可选参考答案文件）渲染页图后整套（或滑窗）输入多模态模型。
  - 要求输出严格保真的结构化题单：保留 LaTeX 数学环境、题号层级（如 `19(1)`）、选项、标准答案、解析、分值、知识点标签。
  - **配图矢量重绘**：提示模型识别几何图/坐标系/函数图/表格，直接生成完整干净、无中文乱码、带明确标签与 `viewBox` 的内联 `<svg>`（经安全清洗去除 `<script>`、`on*` 事件与外链）及对应 `TikZ` 代码片段；纯文本无图题留空。
  - 后端自动拼装整卷可编译 `full_latex`（标准 `\documentclass{article}` + `amsmath/amssymb/tikz` 模板），同时支持按需导出 `.tex`、`.md`、`.json`。
- **LaTeX 规范化与 `pgvector` 混合检索**：
  - `normalizeLatexForSearch(latex, knowledgePoints)`: 剥离纯排版宏（`\left`, `\right`, `\displaystyle`, `\quad`, `\,`）、规整常见符号（`\times`→`*`, `\div`→`/`, 全角转半角），保留数学语义词与知识点。
  - `embedText`: 调用已配置的 `embeddingModel`（若未配独立 embedding 模型则返回明确提示，不静默失败）。
  - **混合检索（RRF）**：同时执行 `pgvector` 余弦距离 Top-K 与 PostgreSQL `ILIKE`/关键词匹配 Top-K，通过 Reciprocal Rank Fusion (`1/(60+rank)`) 合并排序，统一支持**题库搜相似题/查重**与**错题本混合检索**。
  - 提供独立 CLI 工具入口：`pnpm index:vectors`（支持对未建索引的 `paper_questions` 与 `mistakes` 批量生成向量）。

---

## 5. 极简 REST API 契约（前缀 `/api/v2`，严格同源鉴权）

安全底线保持不变：HttpOnly + `SameSite=Strict` Cookie、非安全方法 `Origin` 与 `Sec-Fetch-Site` 校验、AES-256-GCM 密钥加密、SSRF 校验（管理员可放宽内网）、`trustProxy` 仅信明确代理网段、登录/AI 限流、`authVersion` 实时吊销会话。

### 5.1 认证、用户与模型接口
- `GET /health`
- `POST /auth/login` / `POST /auth/logout` / `GET /me` / `PATCH /me/prefs`（支持 `{ locale?, providerId?: string | null }`）
- `GET /admin/users` / `POST /admin/users` / `PATCH /admin/users/:id`
- `GET /providers` / `GET /providers/:id` / `POST /providers` / `PATCH /providers/:id`（支持 `api` 四协议、`thinking` 6 档推理强度、`embeddingModel?: string | null`）/ `DELETE /providers/:id` / `POST /providers/:id/test`

### 5.2 班级管理
- `GET /classes` / `POST /classes` / `GET /classes/:id/students` / `POST /classes/:id/students`（教师/管理员批量或单个添加花名册学生）

### 5.3 独立试卷提取与题库（`/papers`）
- `GET /papers` / `POST /papers`（创建试卷，支持上传 `sourceFiles` + 可选 `answerFiles`，创建后自动入队 `extract_paper`）
- `GET /papers/:id`（返回试卷元数据 + 按 `orderIndex` 排序的 `questions[]`）
- `POST /papers/:id/run`（失败或重新提取时一键重新入队）
- `PATCH /papers/:id`（修改标题/学科） / `DELETE /papers/:id`
- `POST /papers/:id/questions` / `PATCH /paper-questions/:qid`（校对编辑单题 `no, maxScore, stemLatex, answerLatex, analysisLatex, figureSvg, figureTikz, knowledgePoints`）/ `DELETE /paper-questions/:qid`
- `POST /papers/:id/index`（为该卷所有未索引或全部题目生成 `pgvector` 向量）
- `GET /papers/:id/pages/:page?resolution=preview|full`（获取原试卷页面图）
- `GET /papers/:id/export?format=tex|md|json`（导出整卷结构化 LaTeX / Markdown / JSON）
- `GET /papers/:id/events`（SSE 实时推送提取进度）
- `POST /questions/search`（`{ q, mode: 'keyword'|'hybrid', paperId?, limit? }`：题库混合语义/关键词检索与查重）

### 5.4 阅卷批次、答卷与秒改（`/batches`）
- `GET /batches`（附带每个批次的 `counts: { total, running, done, failed, needsReview }` 摘要，避免前端 N+1 请求！）
- `POST /batches`（`{ title, classId?, paperId?, providerId?, referenceText?, instructions?, referenceFiles? }`）
- `GET /batches/:id`（含关联 `paper` 概要 + 答卷列表） / `DELETE /batches/:id`
- `PATCH /batches/:id/publish`（`{ published?, showAnswers? }`）
- `POST /batches/:id/link-paper`（`{ paperId }`：事后按题号一键回绑高保真试卷到该批所有答卷结果与错题）
- `POST /batches/:id/submissions`（**一步到位接口**：`{ label, studentId?, files: [{ mime, name, data }] }`，创建答卷、校验并保存文件后**立即自动入队 `queued` 开始批改**！）
- `POST /batches/:id/run`（对该批所有 `failed` 答卷一键批量重试）
- `GET /batches/:id/events`（SSE 实时推送整批答卷与单题重批状态变化）
- `GET /batches/:id/stats`（按题号/关联 `paperQuestionId` 聚合全班平均分与错误率，直接支撑共性错题分析）
- `GET /batches/:id/export/csv` / `GET /batches/:id/export/zip`
- `GET /submissions/:id`（返回答卷详情 + 按 `orderIndex` 排序的 `results[]` + 若关联 `paper` 则附带对应原题信息）
- `POST /submissions/:id/run`（统一重试入口：重新批改整份答卷）
- `DELETE /submissions/:id`
- `GET /submissions/:id/pages/:page?resolution=preview|full`
- `GET /submissions/:id/export.pdf`（按需生成并缓存红笔批注 PDF）
- `PATCH /results/:resultId`（**极简人工改判**：`{ score?, verdict?, comment?, status? }`，1 次点击即刻落库、同步总分/存疑数/错题并清 PDF 缓存）
- `POST /results/:resultId/regrade`（**单题独立重批**：只置该题为 `regrading` 并入队，不锁整卷）

### 5.5 错题本与专题（`/mistakes` & `/topics`）
- `GET /topics` / `POST /topics` / `PATCH /topics/:id` / `DELETE /topics/:id`
- `GET /mistakes`（支持 `topicId`, `favorite`, `q` 关键词筛选）
- `POST /mistakes/search`（`{ q, topicId?, favorite?, mode: 'keyword'|'hybrid' }`：显式触发混合语义检索，避免误烧 Embedding）
- `POST /mistakes` / `PATCH /mistakes/:id`（支持编辑标题/LaTeX/错解/解析/收藏/专题/手动绑定 `paperQuestionId`）/ `DELETE /mistakes/:id`
- `POST /mistakes/:id/index`（为单条错题生成/刷新向量，同时返回题库中最相似的 Top-3 候选原题供一键归并）
- `POST /mistakes/:id/corrections`（新增订正记录）
- `POST /mistakes/:id/hint`（防泄题启发提示）
- `POST /mistakes/:id/similar`（基于原题生成同型变式练习）

---

## 6. 前端桌面端 UI/UX 操作状态机（纸墨编辑室风格延续）

保留 `DESIGN.md` 的「纸墨编辑室」高对比纸面视觉体系（`#F6F5F1` 纸面底、`#EFECE6` 侧栏、`#23252A` 深炭阅读台、语义色严格克制），导航收敛为清晰 4 组：
1. **阅卷台（`/batches` → `/batches/:id` → `/batches/:id/submissions/:sid`）**：
   - 列表页顶部提供**「1 步快速整卷直批」**拖放区（多图默认合并为 1 份多页整卷、缩略图预览调页序、1 步建批并直达答卷批改台），下方自带后端返回的批次摘要，支持零延迟筛选。
   - 批次页支持智能整卷合并（自由批改多图默认合为 1 份整卷；班级模式同名学生多图自动归入 1 份；支持 `合并为 1 份整卷 ↔ 逐文件拆分` 一键切换与多页缩略图调序）、严格学生边界匹配、失败草稿保留重试、SSE 实时活体工具进度与防竞态刷新；自由批改自动隐藏班级专属发布卡片。
   - **双栏秒改核对台**：左侧为**轻量原生高清原卷阅读器**（无 Konva，支持滚轮指针缩放、拖拽平移、旋转、高对比度增强、翻页与纵坐标锚点）；右侧为平铺得分卡，支持一键筛选「全部 / 仅存疑 / 仅错题」、`↑/↓` 切题、1 键点击 `✓/△/×` 或直接改分即存、单题「AI 重批」不阻断其他题。
2. **试卷与题库（`/papers` → `/papers/:id`）**：
   - 上传空白试卷（+可选答案）后 SSE 追踪提取进度；支持题库混合语义搜索（以题搜题 / 查重）。
   - **三栏 LaTeX 校对台**：左原卷图 · 中每题 LaTeX & SVG 源码编辑器 · 右 KaTeX + SVG 实时无损预览；支持增删题、一键建向量索引、导出 `.tex` / `.md` / `.json`、一键「用此卷发起阅卷」。
3. **错题本（`/mistakes`）**：
   - 按 `mistakeId` 强隔离详情，渲染高保真 LaTeX 与重绘 SVG 配图，展示是否已绑定题库原题（未绑定可一键向量匹配相似原题归并），支持显式混合语义检索、防泄题提示、变式题与订正历程。
4. **班级管理（`/classes`）与模型设置（`/settings`, `/admin/users`）**：支持 4 大协议与 6 档推理强度配置、连通测试与密钥加密管理。

---

## 7. 运行与质量基线

- 详细启动、Docker Compose 部署、数据库迁移、向量索引 CLI 与零跳过全栈测试见 [`docs/v3/RUNBOOK.md`](./RUNBOOK.md)。
- PR #2 增量升级规范（统一 `shadcn/ui` 组件库与微动效、阅卷工作台 5 态闭环、自动排页序、原地拆合补题、零配置多级检索引擎与 v1 精华回流）见 [`docs/v3/PR2_WORKBENCH_AND_UX_SPEC.md`](./PR2_WORKBENCH_AND_UX_SPEC.md)。
- **隐私与协作红线**：遵循根 [`AGENTS.md`](../../AGENTS.md)，严禁提交或推送 `data/`、`.env`、`eval-data/`、`eval-runs/`、真实学生作业或 API 密钥。

---

## 8. 下一轮迭代计划（Next Iteration Roadmap）

> **最新权威规范见 [`docs/v3/PR3_GRADING_ACCURACY_SPEC.md`](./PR3_GRADING_ACCURACY_SPEC.md)**：经进一步评审确认，v3.1 取消了可能损伤复杂客观题读图的 Two-Stage 低清快读与阶段降级模型路由，改为 **单阶段同级强模型 + 2400px 高清原图直批/单题重批 + 纯中文 Prompt 模板库 + Rubric 过程分与先抄后评 + 批次级 Solve-Before-Grade + 可选异构独立挑刺复核**，并拆分为 **PR #3A → PR #3D** 分阶段交付。

在完成 v3 核心架构瘦身与真实中学数学多页整卷实测后，系统暴露出三个影响大规模真实考卷批改准确率的共性挑战：（1）批改与提取 Prompt 不可配置；（2）解答题过程分缺少统一采分尺度，导致自由批改时小问满分与扣分尺度波动；（3）单次超长上下文同时读 6–8 页压缩图并批 30+ 题时，易出现视觉漏看选项/网格坐标、以及“结果对即跳过中间移项笔误”的结果偏置。

下一轮迭代（v3.1 / v4）按高性价比分阶段规划以下 4 项架构升级（保持 v3 轻盈无画框原则，绝不复活旧版过度防御机制）：

### 8.1 可配置 Prompt 模板库（三层透明继承）
- **模板管理（设置页 + 轻量表/配置）**：内置「严格过程版（中高考口径）」「常规作业版」「高保真试卷提取版」预设模板，支持教师查看原文、编辑、克隆与新建，覆盖整卷批改、单题重批与试卷提取。
- **批次级选择 + 临时追加**：创建批次或快速直批时可切换模板并叠加本次考试临时口径。
- **极薄契约层**：代码层仅固化防图片提示词注入与 `submit_result` 结构约束，其余审题、扣分与工具策略完全开放配置。

### 8.2 结构化过程分采分点（Rubric-First）与步骤明细
- **题库与批次级采分点**：为解答题增加可选 `rubric: [{ step, points, rule }]`；试卷提取时自动拆解采分点供教师快速确认，自由批改支持批完首份（或批前先生成草稿标准）后**一键固化为本批次标准答案与采分点**，彻底锁死小问满分与扣分口径。
- **步骤得分明细 + 自动求和校验**：解答题结果扩展 `step_scores`，后端校验各步骤得分和与总分一致；前端允许点击单个采分点直接微调过程分并自动重算总分。

### 8.3 两阶段「整卷统筹 + 大题高清并发精审」与先抄后评
- **Solve-Before-Grade（无标准答案先定锚）**：批次无参考答案时，可先独立求解并生成本卷题号、分值、答案与采分点并复用于全班，消除学生错误思路的锚定干扰。
- **Two-Stage Split**：
  - **Stage 1（整卷快读与客观题直出）**：一次读入整卷理清跨页题号与页码归属，完成简单客观题初判并标记解答题/作图题/涂改存疑题；
  - **Stage 2（大题/作图题高清并发精审）**：针对每道大题或对应单页，携带 **2400px 高清原图 + 锁定 Rubric** 并发启动轻上下文精审，大幅提升视觉与逻辑专注度。
- **Transcribe-Before-Judge（先原样抄录，再逐行验错）**：解答题 Schema 拆分 `student_steps: string[]`（强制如实逐行抄录手写步骤，禁止自动替学生纠错）与逐行 SymPy/逻辑核查，显著提升中间移项/符号笔误检出率。

### 8.4 可选「独立挑刺复核（Adversarial Re-Check）」
- 提供批次/高分大题级可选开关：主审完成后由无历史偏置的独立审稿 Agent 对照高清原页与 Rubric 专职找茬（核对选项字母、作图网格点、中间过程笔误与扣分尺度）；
- 结论一致直接标记高置信 `ok`，出现分歧自动标为 `needs_review` 并将主审与挑刺意见并排展示给教师 1 键拍板。
