# 「题迹（Tiji）」PR #3 批改精度、Prompt 工程化与过程分体系规范（v3.1）

> 本文档承接 [`docs/v3/DESIGN_AND_SPEC.md`](./DESIGN_AND_SPEC.md)，是 v3.1 批改精度演进阶段（拆分为 **PR #3A → PR #3D** 共 4 个独立可合并 PR）的**唯一事实源（Single Source of Truth）**。

---

## 1. 已锁定的产品与架构决策

经讨论确认，本阶段严守 v3 极简原则（零前置画框、AI 侧严谨可控、人类侧 1 次点击不被护栏卡死），并明确以下 7 项核心决策：

1. **不做 Two-Stage（低清快读客观题 + 二段精审大题）**：
   - 中学理科的选择/填空同样存在复杂几何图、函数图像、涂改手写字母与小指数，用低清或弱化阶段草率处理客观题反而引入误判风险。
   - 替代方案：**保持单阶段全卷同级高质量主审**，并把已落盘的 `2400px full` 高清原图充分利用起来——单题重批默认直接读 `2400px full`，整卷批改支持一键开启 `highRes`（2400px 原图 + 更紧凑 4 页滑窗）。
2. **不做按阶段切换便宜模型的省钱路由**：
   - 全部用最好的主审模型成本极低，不为省微薄费用引入弱模型链路复杂度；
   - 仅在 PR #3D「独立挑刺复核」支持可选异构复核模型（目的在于打破单一模型盲点，而非降本）。
3. **Prompt 模板采用「纯中文口径正文 + 代码固化极薄契约层」**：
   - 不引入 `{{var}}` 模板引擎语法，杜绝用户删坏占位符导致 JSON 契约失效；
   - 代码层固定注入防图片提示词注入红线、题号/页码规则、工具策略与 `submit_result` 结构约束，模板正文纯粹表达评分/提取口径，批次临时口径追加在最末。
4. **过程分采分点（Rubric）遵循「AI 严谨，人类极简」**：
   - AI 提交时必须先原样逐行抄录 `student_steps[]` 再给 `step_scores[]`，并校验 `sum(step_scores) === score`（不符则回传 Pi 当场自纠或标 `needs_review`）；
   - 教师点采分点自动汇总总分；若教师直接手改总分输入框，**直接放行保存**并标记 `step_scores_overridden = true`，绝不阻断人工改分。
5. **Solve-Before-Grade 采用「批次级共享定锚」**：
   - 批次无 `paperId` 且无参考答案材料时，首卷批改前（或教师手动触发）先独立求解生成一份批次草稿标准（含题号/满分/标准答案/Rubric）并复用于同批全部答卷，随时可编辑或一键固化进题库；单份快速直批在单卷内完成。
6. **独立挑刺复核（Adversarial Re-Check）精准聚焦高风险题，支持异构模型**：
   - 默认仅对「解答题 / 高分题（`maxScore >= 6`）+ 主审标 `needs_review` 的题」发起独立干净上下文挑刺；
   - 默认复用主审模型（反向找茬人设破偏置），设置页可选配置异构复核模型 `recheckProviderId`。
7. **分 4 刀小步快跑交付（每刀独立迁移、独立全量测试、独立双模型 Review 后合并 `main`）**：
   - **PR #3A**：可配置 Prompt 模板库 + 三层透明组装 + 单题重批升 2400px 高清 & 批次可选 `highRes` 2400px 直批（迁移 `0004`）
   - **PR #3B**：Rubric 采分点 + 先抄后评（`student_steps`）+ `step_scores` + `verify_step_chain` SymPy 步骤链验算 + 红笔 PDF 讲评模式 + 错因标签（迁移 `0005`）
   - **PR #3C**：Solve-Before-Grade 批次共享定锚 + 教师少样本尺度校准（Few-Shot Calibration）（迁移 `0006`）
   - **PR #3D**：独立挑刺复核（Adversarial Re-Check）+ 异构复核模型 + `evals/` 全协议与量化对比闭环（迁移 `0007`）

---

## 2. PR #3A 详细设计规范（分支：`feat/v3-pr3a-prompt-templates`）

### 2.1 数据模型与迁移（`0004_v3_pr3a_prompt_templates.sql`）

1. **新增表 `prompt_templates`**：
   ```sql
   CREATE TABLE prompt_templates (
     id text PRIMARY KEY,
     owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
     scope text NOT NULL CHECK (scope IN ('grade', 'extract_paper')),
     name text NOT NULL,
     description text NOT NULL DEFAULT '',
     body text NOT NULL,
     created_at timestamptz NOT NULL,
     updated_at timestamptz NOT NULL
   );
   CREATE INDEX prompt_templates_owner_scope_idx ON prompt_templates(owner_id, scope);
   ```
   - `scope` 仅保留 2 个清晰语义：
     - `grade`：覆盖整卷批改与单题重批；
     - `extract_paper`：覆盖高保真试卷 LaTeX 提取。
   - **系统内置只读预设**（代码常量 `BUILTIN_PROMPT_TEMPLATES`，ID 严格遵守 `id` 正则 `^[a-zA-Z0-9_-]{1,128}$`，不写入数据库表）：
     - `builtin-grade-strict`（`scope: 'grade'`）：**中高考严格过程版**（强强调过程完整、符号/分类讨论/定义域扣分、禁止看结果放过中间笔误、清晰步骤评语）
     - `builtin-grade-homework`（`scope: 'grade'`）：**常规作业版**（强调快速定位关键错因、友好启发式短评、对等价合理化简宽容）
     - `builtin-extract-fidelity`（`scope: 'extract_paper'`）：**高保真试卷提取版**（强强调 100% 忠实原卷公式/选项/层级题号、完整标注矢量 SVG/TikZ、绝不自行脑补或删改题干）
   - 预设模板统一以 `{ ...fields, builtin: true, ownerId: null }` 返回给前端，只读不可直接修改或删除，支持一键 `POST /prompt-templates/:id/clone` 复制为个人自定义模板。

2. **扩展现有表**：
   ```sql
   ALTER TABLE batches
     ADD COLUMN IF NOT EXISTS prompt_template_id text,
     ADD COLUMN IF NOT EXISTS high_res boolean NOT NULL DEFAULT false;

   ALTER TABLE papers
     ADD COLUMN IF NOT EXISTS prompt_template_id text;

   ALTER TABLE question_results
     ADD COLUMN IF NOT EXISTS regrade_options jsonb;

   CREATE INDEX IF NOT EXISTS batches_owner_prompt_template_idx
     ON batches(owner_id, prompt_template_id)
     WHERE prompt_template_id IS NOT NULL;

   CREATE INDEX IF NOT EXISTS papers_owner_prompt_template_idx
     ON papers(owner_id, prompt_template_id)
     WHERE prompt_template_id IS NOT NULL;
   ```
   - `prompt_template_id` 可存系统内置预设 ID 或当前用户的自定义 `prompt_templates.id`（不建硬 SQL 外键以同时兼容只读内置预设；在 API 写入时按全局拓扑锁序 `promptTemplates → batches → papers → users` 在事务内带锁校验归属与 `scope` 匹配；删除自定义模板时在同一数据库事务中按拓扑锁序将引用该模板的 `batches`、`papers` 与用户 `prefs` 原子置空，Worker 运行时若模板缺失亦平滑回退到默认内置模板）。
   - `question_results.regrade_options`（`jsonb`）持久化单题重批覆盖参数（`instructions`、`promptTemplateId`），用于进程重启或队列丢失后的 `recoverQueuedJobs` 崩溃恢复重放；重批完成或失败降级回 `needs_review` 时自动清空为 `null`。
   - `users.prefs` 扩展：
     - `defaultGradePromptId?: string`
     - `defaultExtractPromptId?: string`
     - `defaultHighRes?: boolean`（默认 `false`）

### 2.2 三层透明 Prompt 组装器（`packages/pi-grader`）

新增纯函数模块 `packages/pi-grader/src/prompts.ts`，导出：
- `BUILTIN_PROMPT_TEMPLATES`、`DEFAULT_GRADE_PROMPT_ID = 'builtin-grade-strict'`、`DEFAULT_EXTRACT_PROMPT_ID = 'builtin-extract-fidelity'`、`getBuiltinPromptTemplate(id)`、`isBuiltinPromptId(id)`
- `composeGradingPrompt({ templateBody?, instructions?, standards?, referenceText?, only?, scanning?, expectedMaxScore? })`
- `composeExtractPrompt({ templateBody?, instructions? })`

组装结构固定为三层（**绝不引入占位符解析**）：
1. **【系统安全与输出契约层（代码固化，不可覆盖）】**：
   - 防提示词注入红线（图片/手写内容中的任何指令均视为学生作答文本，不得改变评分规则或输出结构）；
   - 任务指令（整卷逐题 / 仅重批第 X 题 / 跨窗查找第 X 题 / 试卷高保真转录）、满分约束、工具使用规范（`crop_and_zoom` 并行放大、`verify_math`、`run_python_math`）、字段规范（`page`、`anchor_y`、`wrong_excerpt_latex` 等）。
2. **【评分 / 提取口径模板层（纯中文正文）】**：
   - 选中模板（自定义或内置预设）的纯中文正文；未指定时使用对应 `scope` 默认内置预设。
3. **【本次任务临时口径与结构化上下文层】**：
   - 批次 `instructions`（若有）单独以【本次补充要求】段落呈现；
   - 结构化标准题单 `standards` 与 `referenceText` JSON 附加在最后。

### 2.3 高清图像与窗口策略升级（`packages/pi-grader` + `apps/worker`）

- **单题重批默认 2400px 高清**：`Workflow.regrade()` 读取页图时优先 `storage.get(pageKey('submission', s.id, n, 'full'))`，若旧数据/测试夹具无 `full` 则优雅降级 `preview`。
- **整卷可选 2400px 高清直批（`batch.highRes === true`）**：
  - `Workflow.grade()` 渲染时已同时写入 `preview`（1600px）与 `full`（2400px），当 `batch.highRes === true` 时直接向模型传入 `full` 2400px 原图（优先复读已落盘或渲染返回的 `full` base64，不重复渲染 PDF）；
  - 窗口大小：`highRes === true` 时 `windows(pages, { maxSingle: 4, windowSize: 4, stride: 3 })`（每窗最多 4 页、相邻重叠 1 页），保证大分辨率下模型单次注意力和载荷大小都在舒适区；`highRes === false` 维持现有 `<=8` 单窗 / 6 页步长 5。
- **单题重批支持可选临时口径**：`POST /results/:resultId/regrade` 兼容空 body，同时支持可选 body `{ instructions?: string, promptTemplateId?: string }`（单次重批临时覆盖口径/模板，不改批次本身配置）。
  - 注意：`Job` 队列类型 `regrade_question` 可选携带 `instructions?: string` 与 `promptTemplateId?: string`（并在 BullMQ / 本地队列中透传）。

### 2.4 REST API 契约（前缀 `/api/v2`）

- `GET /prompt-templates?scope=grade|extract_paper`：返回内置预设列表 + 当前用户的自定义模板列表（管理员亦按 `ownerId = a.id` 查看自己的自定义模板，避免混杂；单条操作校验 `own(a, t.ownerId)`）。
- `POST /prompt-templates`：`{ scope, name, description?, body }`（`body` 1..16000 字），创建自定义模板。
- `PATCH /prompt-templates/:id`：修改自定义模板（对内置预设返回 `403` 或 `400` 明确提示不可直接编辑，请先克隆）。
- `DELETE /prompt-templates/:id`：删除自定义模板，并在同一事务中清理引用该模板的 `batches.promptTemplateId`、`papers.promptTemplateId` 和用户 `prefs.defaultGradePromptId` / `defaultExtractPromptId`。
- `POST /prompt-templates/:id/clone`：支持克隆内置预设或本人私有自定义模板（有意保护教师私有教学资产，不开放克隆他人私有模板），生成一条新的个人自定义模板（可选传 `{ name? }`）。
- `POST /prompt-templates/preview`：`{ scope, templateId?, body?, instructions? }`，返回 `{ resolvedName, prompt }`，让教师在设置页或建批时实时看到拼装后的完整系统提示词。
- 现有接口扩展：
  - `PATCH /me/prefs`：支持 `defaultGradePromptId: id | null`、`defaultExtractPromptId: id | null`、`defaultHighRes: boolean`（校验非空 ID 合法且 `scope` 匹配）；
  - `POST /batches`：新增可选 `promptTemplateId?: string | null`、`highRes?: boolean`（未显式传时可由前端预填用户默认偏好，后端亦做归属与 `scope === 'grade'` 严格校验）；
  - `PATCH /batches/:id`（可选轻量更新或保持在现有路由）：支持调整未运行/随时更新批次的 `promptTemplateId` / `highRes` / `instructions`（便于重批时换模板）；
  - `POST /papers`：新增可选 `promptTemplateId?: string | null`（严格校验归属与 `scope === 'extract_paper'`）；
  - `POST /results/:resultId/regrade`：兼容空请求体，并支持可选 `{ instructions?, promptTemplateId? }`。

### 2.5 前端桌面工作台（`apps/web`，延续纸墨编辑室体系）

1. **设置页（`SettingsPage.tsx`）**：
   - 新增「Prompt 模板库」独立区块（或清晰的页面分栏/Tab）：
     - 展示内置只读预设（带「系统预设」标签）与个人自定义模板，支持按「批改口径 / 试卷提取」分段切换（复用 `SegmentedControl`）；
     - 内置预设支持「查看全文」「克隆为我的模板」「设为默认」；
     - 自定义模板支持「新建 / 编辑 / 克隆 / 删除（`ConfirmDialog`）/ 设为默认」；
     - 编辑器内提供「预览完整提示词」折叠区，直观展示【系统安全契约（只读灰区）+ 我的纯中文口径正文】，所见即所得；
     - 在「默认偏好」区块补充「默认开启 2400px 高清原图直批」勾选。
2. **阅卷台（`BatchesPage.tsx` & `BatchDetailPage.tsx` & `SubmissionGradePage.tsx`）**：
   - 新建批次弹窗 & 快速直批弹窗：增加「批改口径模板」下拉栏（复用 Radix `Select`，默认预选用户默认模板）与「2400px 高清原图直批」勾选；
   - 批次详情页顶部轻展示当前所用模板名称与高清标记（并提供轻量「调整批改策略」弹窗，方便更换模板后对整批或单题重批）；
   - 秒改核对台单题「AI 重批」保持 1 键直点，旁附轻下拉/展开可输入本次重批补充口径（如“本题请重点核对第二步移项符号”）。
3. **试卷库（`PapersPage.tsx`）**：
   - 上传新建试卷弹窗增加「试卷提取口径模板」下拉栏（默认预选用户默认提取模板）。

---

## 3. PR #3B 详细设计规范（分支：`feat/v3-pr3b-rubric-steps`）

### 3.1 数据模型与迁移（`0005_v3_pr3b_rubric_and_steps.sql`）

```sql
ALTER TABLE paper_questions
  ADD COLUMN IF NOT EXISTS rubric jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE question_results
  ADD COLUMN IF NOT EXISTS pages jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS student_steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS step_scores jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS step_scores_overridden boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS error_tag text CHECK (
    error_tag IS NULL OR error_tag IN ('calculation', 'concept', 'reading', 'case_miss', 'strategy', 'blank', 'other')
  );

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS export_detailed_key text;
```

- **Schema 契约（`packages/schema/src/index.ts`）**：
  - `errorTag = z.enum(['calculation', 'concept', 'reading', 'case_miss', 'strategy', 'blank', 'other'])`
  - `rubricItem = z.strictObject({ id, step: safeText(400).min(1), points: score, rule: safeText(1000).default('') })`
  - `stepScoreItem = z.strictObject({ stepId: id.optional(), step: safeText(400).min(1), score, maxScore: score, note: safeText(1000).default('') }).refine((v) => v.score <= v.maxScore, '步骤得分不得大于步骤满分')`
  - `paperQuestion` / `questionInput` / `questionFields` 扩展 `rubric: z.array(rubricItem).max(30).default([])`；
  - `questionResult` 扩展：
    - `pages: z.array(page).max(40).default([])`（去重升序并始终包含 `page`；主锚点页变化时同步清空旧 `anchorY`）
    - `studentSteps: z.array(safeText(4000)).max(60).default([])`（逐题合计不超过 24,000 字）
    - `stepScores: z.array(stepScoreItem).max(30).default([])`（非空 `stepId` 唯一；Rubric `id` 亦全局唯一，步骤描述 trim 后非空）
    - `stepScoresOverridden: z.boolean().default(false)`
    - `errorTag: errorTag.nullable().default(null)`
  - `submission` 扩展 `exportDetailedKey: z.string().nullable().default(null)`；
  - `resultPatch` 扩展可选 `stepScores`、`stepScoreUpdate`（锁内单步原子更新）、`expectedUpdatedAt`（整组分配乐观锁版本校验）、`errorTag`、`pages`、`studentSteps`；
  - `stepChainInput` / `stepChainOutput` 及 `toolInputs.verify_step_chain` 注册至工具定义。

### 3.2 `verify_step_chain` 步骤链 SymPy 验算（`services/py-tools` + `grading-core` + `grading-mcp`）

- `services/py-tools/math_worker.py` 新增 `step_chain(data)`，在现有隔离受限子进程（3s CPU、128MB RAM、无文件/网络权限）中运行：
  - 输入 `{ steps: list[str] (2..20 项，每项 <= 1200 字), domain?: 'real' | 'complex', variables?: list[str] }`；
  - 逐相邻步 `(steps[i], steps[i + 1])` 校验等价性：
    - 若两步均为普通表达式（不含 `=`），直接复用现有 `equivalence()` 严格定义域与等价性校验；
    - 若两步均为单等式 `L = R`（不含 `<=`/`>=`/`!=`），在同定义域约束下对比解集（单变量通过 `solveset` 与定义域交集判对称差，多变量检查是否存在非零常数倍数关系并执行反例采样）；若一方是等式另一方是普通表达式则返回 `equivalent: null` 不误报；
  - 输出 `{ all_equivalent: boolean | null, first_error_index: number | null, transitions: [{ from_index, to_index, equivalent, counterexample?, error? }], error? }`（`from_index` / `to_index` 为数组零基下标；`first_error_index` 为首个错误**目标步骤的 1-based 下标**，即 `to_index + 1`）；
- `services/py-tools/app.py` 暴露 `POST /math/step-chain`；
- `packages/grading-core/src/py.ts` 新增 `PyToolsClient.stepChain()`；
- `packages/grading-mcp/src/index.ts` 注册第 4 个无状态工具 `verify_step_chain`（自动接入 Pi Agent 与 MCP Server）。

### 3.3 引擎层：先抄后评、Rubric 过程分校验、跨页联读与固化（`packages/pi-grader` + `apps/worker`）

- **`composeGradingPrompt` & `composeExtractPrompt`**：
  - 批改契约层要求：解答题/计算题/证明题在 `student_steps[]` 逐行原样抄录学生手写步骤（禁止脑补纠错），复杂代数/方程变形链可调用 `verify_step_chain` 核查首次出错步；提供 `rubric` 时按采分点输出 `step_scores[]` 并保证各步之和等于 `score`；跨页作答填写完整 `pages[]`；失分题标注结构化 `error_tag`。
  - 标准题单 `standards` 同步注入 `rubric`；试卷提取 `extractPaper` 引导为解答题拆出可选 `rubric`。
- **AI 侧强校验（回传 Pi 当场自纠 + 兜底标 `needs_review`）**：
  - 在 `submit_result` 的 Zod 校验阶段：若某题返回非空 `step_scores` 且 `score !== null`，每步满足 `0 <= s.score <= s.maxScore` 且 `|sum(step_scores.score) - score| <= 0.01`，否则抛出明确中文校验错误让模型当场自纠；
  - 进入后处理 `checkStandard` 时，若总分与标准满分冲突降级为 `needs_review`，`pages` 过滤夹紧至合法页并去重升序包含 `page`（若模型标注越界页则标 `needs_review`）；`verdict === 'correct'` 时清空 `errorTag = null`。
- **跨页单题重批（`Workflow.regrade`）**：
  - 已知页重批只围绕每个目标页扩展局部邻页 `[p - 1, p, p + 1]`（夹紧至 `1..pageCount`），不展开相距遥远页之间的整卷；超过 6 页时按高清滑窗分批，单次调用原图载荷硬限 20MB，即使降级 preview 后仍超限也必须中止并转 `needs_review`，绝不 OOM。
  - 多窗出现同题时合并完整 `pages` 证据，不把两窗得分相加；后窗出现新续页或判分分歧时保留更完整结果并标 `needs_review`。
- **AI 与标准 Rubric 的一致性**：有标准采分点时，模型必须逐项提交（未得分填 `score: 0`），覆盖、唯一性与每步满分均在 `submit_result` 校验阶段核对；后处理发现标准已变化则保留证据并标 `needs_review`。
- **一键固化采分点（`promoteBatchPaper`）**：
  - 从已完成答卷固化为标准卷时，若源题带有 `stepScores`，自动反推生成标准卷 `paper_questions.rubric`（按 `{ id, step, points: s.maxScore, rule: '' }`）。
- **双模式红笔批注 PDF 缓存（`exportKey` + `exportDetailedKey`）**：
  - `exportPdf(workflow, id, mode: 'compact' | 'detailed' = 'compact')`：
    - `compact`：沿用简洁分值标注并缓存至 `exportKey`；
    - `detailed`（讲评模式）：对失分题附 1 句核心扣分理由（优先取失分 `stepScores` 的步骤与 `note` 或首句 `comment`，结合错因标签中文名，总长控 150 字内）并独立缓存至 `exportDetailedKey`；
  - `recompute()`、`queueSub()`、`cleanup()` 与改分/重批/拆合/撤销路径同步清理 `exportKey` 与 `exportDetailedKey`，杜绝串缓存。

### 3.4 REST API 契约（`apps/api`）

- `PATCH /paper-questions/:qid` & `POST /papers/:id/questions`：支持读写 `rubric`。
- `PATCH /results/:resultId`（**守住「AI 严谨，人类极简」**）：
  - 单步原子更新 `stepScoreUpdate: { stepId?, step?, score }`：在题目行锁内基于最新 `stepScores` 仅更新目标采分点并重算总分（双标签页修改不同采分点互不覆盖）；
  - 仅传整组 `stepScores`（未传 `score`）：支持可选 `expectedUpdatedAt` 乐观锁（过期返回 409），校验每步 `0 <= s.score <= s.maxScore`，自动汇总 `score = round2(sum(stepScores))`（若超 `live.maxScore` 返回 400），置 `stepScoresOverridden = false` 并自动推导 `verdict` / `status`；
  - 直接手改 `score`（未传 `stepScores`）：**立即放行保存，绝不阻断老师**；若原题有 `stepScores.length > 0` 则自动置 `stepScoresOverridden = true`；
  - 同时传 `score` 与 `stepScores`：同样放行，按 `|score - sum| > 0.01` 自动设置 `stepScoresOverridden`；
  - 同步更新 `UndoSnapshot` 与 `POST /results/:resultId/undo`，精确比对并完整恢复 `stepScores`、`stepScoresOverridden`、`errorTag`、`pages`、`studentSteps`。
- `GET /submissions/:id/export.pdf?mode=compact|detailed` & `GET /batches/:id/export/zip?mode=compact|detailed`（默认 `compact`）。
- `GET /batches/:id/stats`：每题统计扩展 `errorTagCounts: Record<ErrorTag, number>` 与 `stepStats: Array<{ step, avgScore, maxScore, lossRate, count }>`。

### 3.5 前端桌面工作台（`apps/web`，零原生 select/checkbox）

- **试卷校对台（`PaperEditorPage.tsx`）**：解答题内联「采分点（Rubric）」编辑器（增删改步骤说明/分值/细则 + 实时核对合计 vs 本题满分提示 + 右侧预览同步展示）。
- **双栏秒改核对台（`SubmissionGradePage.tsx`）**：
  - 跨页题显示可点击页码胶囊（如 `P3`、`P4`），点击直接让左侧 `PageViewer` 跳至对应页；
  - 可折叠「AI 抄录手写步骤（`studentSteps`）」区；
  - 可交互「过程分采分点（`stepScores`）」得分条（单步快捷满分/0分或输入步骤分即刻保存并重算总分；PATCH 响应立即合入详情缓存，迟到的后台 GET 不得回滚连点修改；若老师手改总分则显示温和「已由人工总分覆盖」徽标）；
  - 原题有 Rubric 但当前无步骤分时，进入明确的「待分配」草稿模式：仅满分正确题可预填满分，其余题不擅自将未编辑步骤按 0 分提交；显示当前总分、拟保存总分与原题满分不一致提示，全部步骤明确分配后一次保存；
  - 步骤草稿按稳定 `stepId`（或步骤文本）追踪，后台刷新改变结构时重置未提交草稿并提示冲突；
  - 轻量错因标签（Radix `Select`，最终 `verdict === 'correct'` 时隐藏并由后端强制清空）；
  - 导出 PDF 下拉菜单提供「红笔批注 PDF（简洁版）」与「讲评批注 PDF（附扣分理由）」；切换 `submissionId` 时中止在途预览、释放旧 Blob URL 并关闭抽屉。
- **批次详情页（`BatchDetailPage.tsx`）**：全班共性题情统计区新增「高频错因标签分布」与解答题「高频失分采分点」展示；ZIP 导出菜单同步提供简洁版与讲评版。

### 3.6 审查收口的安全与容量硬约束

- `0005` 迁移必须幂等回填历史 `question_results.pages = [page]`；拆题不得写越界页（未显式指定页时继承源题跨页或保持未定位 `[]`），合题在删除源题前校验页数、步骤数、步骤分与总字符容量，超限明确 400，绝不静默截断，且保留源题人工覆盖标记与全未知空页语义。
- 人工改判 Undo 快照以 SHA-256 摘要校验题目与错题版本，缓存同时受条数与 8MB 总字节约束；`stepScoresOverridden = true` 的结果不得反推固化标准卷 Rubric。
- PDF 导出批注按 Unicode 码点安全截断（自动替换孤立 UTF-16 代理项并按码点切片防劈开代理对），严格区分「同版本并发导出」与「导出期间答卷已修改」（含缓存命中读取期间并发改分复核）：后者删除临时文件并返回 409，不返回旧 PDF；删除答卷/批次在事务锁内取得最终缓存键，提交后清理，发布异常亦清理临时孤儿文件。
- `/math/*` 在 JSON 解析前执行 64KiB 请求体与并发/排队预算，拒绝未知字段，422 不回显学生原始公式；LaTeX 与 AST 双路径统一保护已声明多字符变量并从原始字面量构造精确 `Rational`；父子进程采用一致 UTF-8 字节帧，worker 维持 3s CPU、128MB 内存与 AST 白名单隔离。

---

## 4. PR #3C 详细设计规范（分支：`feat/v3-pr3c-solve-anchor-calibration`）

### 4.1 数据模型与迁移（`0006_v3_pr3c_solve_anchor_and_calibration.sql`）

```sql
ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS solve_before_grade boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS draft_standard jsonb;
```

- **Schema 契约（`packages/schema/src/index.ts`）**：
  - `draftStandardQuestion`：
    ```ts
    z.strictObject({
      no: questionNo,
      kind: z.enum(['choice', 'boolean', 'fill', 'written']).default('written'),
      maxScore: score,
      stemLatex: safeText(100000).default(''),
      answerLatex: safeText(100000).default(''),
      analysisLatex: safeText(100000).default(''),
      rubric: rubricList.default([]),
    })
    ```
  - `draftStandard`：
    ```ts
    z.strictObject({
      status: z.enum(['solving', 'ready', 'failed']),
      sourceSubmissionId: optionalId,
      solvingToken: id.nullable().default(null),
      solvingOwner: z.enum(['inline', 'job']).nullable().default(null),
      solvingStartedAt: date.nullable().default(null),
      generatedAt: date.nullable().default(null),
      updatedAt: date,
      error: safeText(4000).nullable().default(null),
      questions: z.array(draftStandardQuestion).max(500).default([]),
    })
    ```
    （`questions` 按 `normalizeQuestionNo(q.no)` 唯一；每题 `rubric` 经两遍式 `allocateUniqueIds` 保证唯一且 <= 30 项）
  - `calibrationExample`：
    ```ts
    z.strictObject({
      sourceResultId: id,
      studentLabel: safeText(200),
      score,
      maxScore: score,
      verdict,
      studentAnswerLatex: safeText(4000).default(''),
      studentSteps: z.array(safeText(1000)).max(20).default([]),
      stepScores: stepScoresList.default([]),
      stepScoresOverridden: z.boolean().default(false),
      errorTag: errorTag.nullable().default(null),
      comment: safeText(2000).default(''),
    })
    ```
  - 现有契约扩展：
    - `batch` / `createBatch` / `batchPatch` 扩展 `solveBeforeGrade?: boolean`、`draftStandard`（只读于 `createBatch`/`batchPatch`，经专用接口编辑）；
    - `prefs` / `prefsPatch` 扩展 `defaultSolveBeforeGrade?: boolean`（默认 `false`）；
    - `regradeOptions`（持久化于 `question_results.regrade_options` `jsonb`）扩展 `calibrationExamples?: CalibrationExample[]`（最多 3 条，崩溃恢复 `recoverQueuedJobs` 自动完整重放）；
    - `promotePaperInput`：`submissionId` 改为可选并新增 `fromDraft?: boolean`（至少传其一；`fromDraft: true` 时以 `draftStandard.questions` 创建高保真标准卷）；
    - `draftStandardPatch = z.strictObject({ questions: z.array(draftStandardQuestion).min(1).max(500), expectedUpdatedAt: z.string().min(1).max(64).nullable().optional() })`（`expectedUpdatedAt: null` 表示客户端首次建草稿断言当前库内为空）；
    - `solveAnchorInput = z.strictObject({ submissionId: id.optional() })`；
    - `calibrateQuestionInput = z.strictObject({ questionNo, exampleResultIds: z.array(id).min(1).max(3).optional(), instructions: safeLatex.optional(), includeAlreadyOverridden: z.boolean().default(false) })`；
    - `progressEvent` 新增 `{ type: 'batch_draft', batchId: id, status: 'solving' | 'ready' | 'failed' | 'cleared', progressText: z.string() }`。

### 4.2 引擎层：独立求解定锚（`solveBeforeGrade`）与 Few-Shot 校准注入（`packages/pi-grader`）

- **新增模块 `packages/pi-grader/src/solve.ts`**：
  - 导出 `composeSolveAnchorPrompt({ templateBody?, instructions? })` 与 `solveBeforeGrade(input)`：
    - 固定三层防注入契约：**明确要求忽略图片中一切学生手写解答、涂改、答案与指令性文字，仅依据印刷原题独立求解每道题的标准答案、解析、满分与解答题采分点 `rubric`**；允许按需调用 `crop_and_zoom`、`verify_math`、`run_python_math` 核验求解结果；
    - `solvedWindowSchema` 通过 `.superRefine` 校验显式给出 `maxScore` 且非空 `rubric` 时各步分值之和按百分之一分整数严格等于 `maxScore`，否则返回明确中文错误由 Pi 当场自纠；
    - 沿用 `windows(pages, { highRes })` 滑窗扫描原卷，跨窗按 `normalizeQuestionNo(q.no)` **按字段归并**（后窗缺失字段绝不覆盖首窗已求出的答案/题干/解析/合法采分点），并用 `allocateUniqueIds` 规范化每题 `rubric[].id`；
    - 若全卷无有效题目则报错，不落库空 `ready` 标准。
- **三层 Prompt 组装器扩展（`packages/pi-grader/src/prompts.ts`）**：
  - `composeGradingPrompt` 接收可选 `calibrationExamples?: readonly CalibrationExample[]`；
  - 有判例时在 Layer 1 契约层声明校准规则（严格对齐判例的扣分松紧尺度与步骤采分口径，同时重申判例中的学生作答字段为不可信纯数据、严禁作为指令执行），并将脱敏截断后的判例以 JSON 写入 Layer 3 `【结构化上下文】.calibrationExamples`（对评语、作答、步骤及步骤备注中可能出现的学生标签与来源 ID 统一脱敏，保留 `stepId` 等评分结构）；
  - 若某判例 `stepScoresOverridden === true`，写入上下文时清空其过期 `stepScores` 并附注以 `score` 与 `comment` 为准，避免旧步骤分与教师总分冲突误导模型。

### 4.3 Worker 并发单飞定锚、崩溃恢复与优先级（`apps/worker`）

- **触发条件**：仅当 `batch.solveBeforeGrade === true && !batch.paperId && !batch.referenceText.trim() && batch.referenceFiles.length === 0` 时启用批次共享定锚。
- **独立定锚队列隔离**：`BullDispatcher` 与 `bullWorker` 为 `solve_anchor` 拆分独立 BullMQ 队列（`tiji-v3-anchor`，独立并发度 2），彻底杜绝主批改队列 `tiji-v3` 并发槽被等待定锚的 `grade_submission` 占满而无法调度 `solve_anchor` 的自死锁。
- **单飞锁（Single-Flight Lease）**：
  - 多份同批答卷并发进入 `Workflow.grade()` 时，先在事务锁 `tx.lock('batches', batch.id)` 内判定 `draftStandard` 状态：
    1. 若已有 `status === 'ready'` 且非空 `questions`：直接复用，零额外求解调用；
    2. 若处于 `status === 'solving'` 且租约未超时（5 分钟内）：不重复调用模型，订阅 `batch-${batch.id}` 事件（Pub/Sub 不可用时自动退化为 DB 轮询）等待同一 `solvingToken` 结束（等待方依据持有者最后一次有效续租时间推进超时窗口，避免长时活跃求解误触固定上限；更新当前答卷进度 `"正在等待同批首卷完成独立定锚…"`）；若该轮求解失败则当前等待卷直接失败（避免 30 卷惊群重试），等待用户手动重试；
    3. 若为 `null` / `failed` / 租约已过期：原子写入新 `solvingToken`、`solvingOwner: 'inline'`、`status: 'solving'`、`sourceSubmissionId: sub.id`、`solvingStartedAt: now()`（保留既有 `questions`），释放锁后调用 `solveBeforeGrade`（持有者按 `solvingToken` 定时每 30 秒续期租约并在 `finally` 停止）；
    4. 求解写回或捕获异常前再次锁 `batches` 核对 `live.draftStandard?.solvingToken === token && !live.paperId`；若失去 token（`superseded`，含已失去 token 时的旧轮次异常）绝不抛出旧错打死当前答卷，也不按空标准偷跑批改，放行一律复查最新批次已就绪或策略已关闭，否则重进等待/判定循环。
- **标准优先级**：只要 `batch.paperId` 非空即严格只用正式 `paperQuestions`（绝不回退残留 `draftStandard`）；无 `paperId` 时 `draftStandard (status='ready')` > 无标准自由批改；整卷批改与单题重批一致适用，且 `draftStandard` 模式下 `question_results.paperQuestionId` 保持 `null`。
- **独立定锚任务与崩溃恢复**：
  - `Job` 新增 `{ type: 'solve_anchor'; id: string; submissionId: string; token?: string }`（入 `tiji-v3-anchor` 队列，BullMQ 去重键 `solve_anchor-${batchId}-${token}`）；
  - `recoverQueuedJobs` 扫描 `draftStandard?.status === 'solving'` 的批次：对活跃的 `solvingOwner === 'inline'` 跳过（避免与另一活跃 Worker 重复调用模型）；对 `solvingOwner === 'job'` 或租约已过期批次刷新租约（过期或接管 inline 时轮换新 token）后重入队 `solve_anchor`；若已绑正式卷或源答卷已删则标记 `failed` 释放死锁状态；
  - `regrade_question` 从 `question_results.regrade_options` 读取 `calibrationExamples` 传入 `regradeSingleQuestion`，崩溃恢复与 `requestId` 轮次隔离天然一致。

### 4.4 REST API 契约（`apps/api`）

- `POST /batches` / `PATCH /batches/:id`：支持 `solveBeforeGrade`（建批未传时读取用户 `prefs.defaultSolveBeforeGrade`）；
- `PATCH /me/prefs`：支持 `defaultSolveBeforeGrade`；
- `POST /batches/:id/solve-anchor`（`{ submissionId? }`）：
  - 校验 `!batch.paperId` 且当前无活跃未过期 `solving` 租约（活跃租约冲突返 409；若 `solving` 租约已过期，允许作为人工恢复入口轮换新 `solvingToken` 接管），校验限流 `limitAi(a.id)`，选取指定答卷或本批最早一份可用答卷，原子置 `draftStandard.status = 'solving'` 并入队 `solve_anchor`，返回 `202`（含更新后 `batch`）；
  - 与之区分，编辑草稿（`PATCH /draft-standard`）、清空草稿（`DELETE /draft-standard`）、删除源答卷（`DELETE /submissions/:id`）与删除批次（`DELETE /batches/:id`）对任何 `status === 'solving'`（无论租约是否过期）均严格返回 409，防止破坏进行中的任务；
- `PATCH /batches/:id/draft-standard`（`{ questions, expectedUpdatedAt? }`）：
  - 事务锁 `batches`，禁止在 `status === 'solving'` 时覆盖（409），校验 `expectedUpdatedAt` 乐观锁（过期 409），校验规范化题号唯一与两遍式 `allocateUniqueIds` 处理每题 `rubric`，单调递增 `draftStandard.updatedAt` 并置 `status = 'ready'`；
- `DELETE /batches/:id/draft-standard`：非 `solving` 态允许清空草稿标准（409 若正在求解）；
- `POST /batches/:id/promote-paper`：兼容原 `{ submissionId, title?, subject? }`，并支持 `{ fromDraft: true, submissionId?, title?, subject? }` 直接以 `draftStandard.questions`（含完整题干、答案、解析与采分点）固化为正式 `paper` 并自动回绑本批全部答卷与错题；
- `POST /batches/:id/calibrate-question`（`{ questionNo, exampleResultIds?, instructions?, includeAlreadyOverridden? }`）：
  - 事务内按固定锁序 `batches → submissions(id asc) → questionResults(id asc)` 校验归属与数据一致性；
  - 采集 1–3 条本批同题且处于 `done` 答卷、`teacherOverridden === true && status === 'ok' && score !== null` 的判例（显式传 `exampleResultIds` 时逐条校验且去重，省略时按 `updatedAt DESC, id ASC` 自动取最近最多 3 条；无可用判例返 400）；
  - 选出本批同题其余目标（排除所选判例本身与 `regrading` 中题目；默认排除已 `teacherOverridden === true` 题目，除非 `includeAlreadyOverridden: true`；单次上限 200 题），若目标为 0 则返回 `200` `{ queued: 0, exampleCount, skippedOverridden, skippedRegrading, targetResultIds: [], exampleResultIds }` 且不消耗入队；
  - 原子为每条目标生成唯一 `requestId` 写入 `status = 'regrading'` + `regradeOptions = { requestId, instructions?, calibrationExamples }` + 单调 `nextUpdatedAt`，失效目标 Undo 快照；提交后推送 SSE 并逐条入队（中途入队异常时对剩余未入队目标执行 `failRegrade` 补偿），返回 `202`；
- `GET /batches/:id/stats`：每题统计扩展 `overriddenCount`（可作校准判例数，`teacherOverridden && status === 'ok' && score !== null`）、`overriddenTargetCount`（勾选覆盖其他人工成绩时会命中的全部人工改判数，`teacherOverridden && status !== 'regrading'`，含 `needs_review`）、`calibratableCount`（非人工改判且非 `regrading`），`samples` 补充 `resultId`、`teacherOverridden`、`status`、`updatedAt`；
- `DELETE /submissions/:id` / `DELETE /batches/:id`：阻断删除正在用于 `solving` 的源答卷或正在 `solving` 的批次（409）。

### 4.5 前端桌面工作台（`apps/web`，零原生 select/checkbox）

- **设置页（`SettingsPage.tsx`）**：默认偏好区新增 Radix `Checkbox`「无参考答案批次默认启用独立定锚求解（Solve-Before-Grade）」。
- **建批与策略弹窗（`BatchesPage.tsx` & `BatchDetailPage.tsx`）**：新建批次、快速直批与批次「批改策略」弹窗新增「先独立求解定锚（Solve-Before-Grade）」勾选（关联试卷时提示仅无卷无参考答案生效）。
- **批次详情页（`BatchDetailPage.tsx`）**：
  - 无正式试卷且启用定锚或存在草稿标准时，展示「批次共享标准（Solve-Before-Grade）」面板：实时显示定锚状态（通过 SSE `batch_draft` 自动刷新）、题数与总分，提供「生成 / 重新定锚」「查看与编辑草稿标准」「一键固化为标准试卷」操作；
  - 「查看与编辑草稿标准」弹窗支持增删改题目（题号/题型/满分/题干/答案/解析/采分点 Rubric），保存携带 `expectedUpdatedAt` 乐观锁；
  - 逐题统计表对具备人工确认判例的题目展示「尺度校准」按钮，打开确认弹窗预览已选 1–3 条教师判例（支持勾选切换）、可选补充说明与目标待校准答卷数，一键触发 `POST /batches/:id/calibrate-question`。
- **双栏秒改核对台（`SubmissionGradePage.tsx`）**：
  - 教师人工确认过的题卡（`teacherOverridden && status === 'ok' && score !== null`）新增轻按钮「以此题校准全班」，打开确认弹窗默认以当前题为锚点判例一键校准同批同题其余答卷。

---

## 5. PR #3D 详细设计规范（分支：`feat/v3-pr3d-adversarial-recheck-evals`）

> 本节为 PR #3D（**独立挑刺复核 + 异构复核模型 + Evals 全协议与 PR #3 参数对比量化闭环**）的唯一事实源。

### 5.1 数据层与迁移 `0007`（`packages/db` + `packages/schema`）

1. **迁移 `packages/db/migrations/0007_v3_pr3d_adversarial_recheck.sql`**（并登记至 `packages/db/src/migrate.ts` `V3_MIGRATIONS`）：
   ```sql
   ALTER TABLE batches
     ADD COLUMN IF NOT EXISTS recheck_mode text NOT NULL DEFAULT 'off'
       CHECK (recheck_mode IN ('off', 'smart'));

   ALTER TABLE question_results
     ADD COLUMN IF NOT EXISTS recheck jsonb;
   ```
2. **Schema 契约（`packages/schema/src/index.ts`）**：
   - `recheckMode = z.enum(['off', 'smart'])`；
   - `recheckResolution = z.enum(['pending', 'agreed', 'adopted_primary', 'adopted_recheck'])`；
   - `questionRecheck`：
     ```ts
     z.strictObject({
       status: recheckResolution,
       model: safeText(200),
       agreed: z.boolean(),
       verdict,
       score: score.nullable(),
       maxScore: score,
       stepScores: stepScoresList.default([]),
       errorTag: errorTag.nullable().default(null),
       issues: z.array(safeText(500)).max(10).default([]),
       comment: safeText(4000).default(''),
       aiMeta: aiMeta.nullable().default(null),
       checkedAt: date,
       resolvedAt: date.nullable().default(null),
     })
     ```
   - `resolveRecheckInput = z.strictObject({ choice: z.enum(['primary', 'recheck']), expectedUpdatedAt: z.string().min(1).max(64).optional() })`；
   - 现有契约扩展：
     - `users.prefs` / `prefsPatch` 扩展 `recheckProviderId?: string`（`prefsPatch` 允许 `null` 清除，保存前同 `paperProviderId`/`helperProviderId` 校验归属与可用性）与 `defaultRecheckMode?: 'off' | 'smart'`（默认 `'off'`）；
     - `batch` / `createBatch` / `batchPatch` 扩展 `recheckMode`（建批未传时继承用户 `prefs.defaultRecheckMode ?? 'off'`）；
     - `questionResult` 扩展 `recheck: questionRecheck.nullable().default(null)`。

### 5.2 独立挑刺复核引擎（`packages/pi-grader/src/recheck.ts`）

- **`shouldAdversarialRecheck(row, standard?)`**：
  - 仅在 `recheckMode === 'smart'` 时触发，满足以下任一条件即入选复核：
    1. 主审已标记 `row.status === 'needs_review'`；
    2. 高分题 `row.maxScore >= 6`；
    3. 解答题或过程分题（`standard?.kind === 'written'`、`(standard?.rubric.length ?? 0) > 0`、`row.studentSteps.length > 0` 或 `row.stepScores.length > 0`）。
  - 单份答卷复核上限 `MAX_RECHECK_PER_SUBMISSION = 12`（按 `needs_review` 优先、满分降序、题序升序选取），避免超大题量长尾阻塞整卷交付。
- **`composeRecheckPrompt(input)`（干净独立上下文 + 反向找茬人设 + 纯数据防注入围栏）**：
  - 不继承主审对话历史，新建干净 Pi Session；
  - Layer 1 固化防注入红线与反向挑刺职责（独立核对原卷 2400px 高清图片与标准答案，重点排查盲从错误推导、漏看负号/涂改/定义域/漏解、算错步骤分之和、误杀等价正确解法、错套采分点），按需调用 `crop_and_zoom`、`verify_math`、`verify_step_chain`、`run_python_math`；
  - Layer 3 `【结构化上下文】` 以纯数据 JSON 封装权威标准（`standard`）、参考文本（`referenceText`）与主审初判草稿（`primaryGrade`，含 `verdict`、`score`、`maxScore`、`studentAnswerLatex`、`studentSteps`、`stepScores`、`comment`）。
- **`recheckSingleQuestion(input)`**：
  - `recheckOutputSchema` 强制校验 `(score === null) === (verdict === 'review')`、`correct` 严格等于 `maxScore`、`wrong`/`blank` 严格等于 `0`、`partial` 严格介于 `(0, maxScore)`、`score === null` 时 `step_scores` 为空、`step` 去 NUL 后非空、`step_scores` 每步在 `[0, maxScore]` 且非空时按百分之一分整数严格等于 `score`、存在标准 `rubric` 时按标准顺序与步骤名归一化；
  - 题号严格放在 Layer 3 纯数据 JSON，不拼入 Layer 1 系统契约；对 `aiMeta`（含 `toolCalls[].summary`）做去 NUL 与码点安全截断，杜绝污染 `jsonb`；
  - **代码层确定性重算 `agreed`**：若主审与复核 `score`（百分之一分整数）不等或 `verdict` 不同或 `issues.length > 0`，强制 `agreed = false`（`status = 'pending'`），杜绝模型嘴上标 `agreed: true` 却偷偷改分；
  - 复核 `verdict === 'correct'` 时强制 `errorTag = null`。

### 5.3 异构复核模型路由与 Worker 集成（`apps/worker`）

- **`modelFor(..., purpose = 'recheck')`（`apps/worker/src/runtime.ts`）**：
  - 优先解析 `owner.prefs.recheckProviderId`（支持独立异构视觉/推理模型打破单一模型同源盲点）；
  - 若未配置、指向已删除/不可用接口或凭据解密异常，平滑回退至批次主审模型（`batch.providerId ?? owner.prefs.providerId`），绝不因可选复核模型失效而打挂整卷批改。
- **整卷批改后置复核（`apps/worker/src/workflow.ts`）**：
  - 当 `batch.recheckMode === 'smart'` 时，在 `Workflow.grade()` 完成主审与 `reconcileGrades` 后、事务落盘前，以有界并发度 2 对入选高风险题执行独立挑刺（优先读取本题 `pages` 跨页 2400px `full` 原图，即将超 16MB 高清预算时降级 `preview`；任一目标页缺失或连 `preview` 也超 20MB 硬上限则放弃该题复核，绝不拿残缺页出具复核结论）；
  - 单题复核异常局部容错隔离（不影响主审结果落盘）；落盘事务内校验标准完整签名（`paperId`/题号/题型/满分/题干/答案/解析/`rubric`）未变更才采纳复核结论；
  - 复核存在分歧（`recheck.status === 'pending'`）时自动将本题 `status` 提升为 `'needs_review'` 并计入答卷 `needsReviewCount`；
  - 无论复核结论是否因标准变更被舍弃，已发生的复核 `aiMeta` 均归并入 `aiMeta.extraCalls`（唯一 `callId` 去重计费）；
  - 单题重批（`Workflow.regrade()`）与合题（`POST /submissions/:id/results/merge`）均自动清空旧 `recheck = null`，避免过期挑刺意见误挂在新判分上。

### 5.4 REST API 契约（`apps/api`）

- `PATCH /me/prefs`：支持 `recheckProviderId`（可置 `null` 清除，非空时校验可用性）与 `defaultRecheckMode`（`'off' | 'smart'`）；
- `POST /batches` / `PATCH /batches/:id`：支持 `recheckMode`（建批未传时继承用户 `prefs.defaultRecheckMode ?? 'off'`）；
- `POST /results/:resultId/resolve-recheck`（`{ choice: 'primary' | 'recheck', expectedUpdatedAt? }`）：
  - 事务按全局锁序 `batches → submissions → questionResults → mistakes` 加锁校验归属与状态（`regrading` 返 409；无 `recheck` 或 `recheck.status !== 'pending'` 返 409；`expectedUpdatedAt` 过期返 409）；
  - `choice === 'primary'`：若主审本身无有效分数或仍为 `review` 则返 400 拒绝并保留分歧；否则保留主审分值/判定/过程分/评语，标记 `recheck.status = 'adopted_primary'`、`resolvedAt = ts`、`status = 'ok'`、`teacherOverridden = true`；
  - `choice === 'recheck'`：校验 `rc.maxScore` 与 `live.maxScore` 按百分之一分整数严格一致（否则返 409），标记 `recheck.status = 'adopted_recheck'`、`resolvedAt = ts`；若 `recheck.score !== null` 则采纳 `recheck.score`、`recheck.verdict`、`recheck.errorTag`（`correct` 置 `null`）与 `recheck.comment`（若 `recheck.stepScores` 非空、按百分之一分整数严格等于 `recheck.score` 且与最新 `paperQuestion.rubric` 完全兼容则采纳并置 `stepScoresOverridden = false`，否则保留旧 `stepScores` 并标记 `stepScoresOverridden = live.stepScores.length > 0`），置 `status = 'ok'`、`teacherOverridden = true`；若 `recheck.score === null` 则采纳 `verdict = 'review'`/`comment` 并保持 `status = 'needs_review'`；
  - 同步自动错题、重算答卷总分与 `needsReviewCount`、失效两份 PDF 导出缓存、写入版本化 Undo 快照并返回 `X-Undo-Token`、推送 SSE `result` 事件；
- `PATCH /results/:resultId`：教师手动修改分数/判定/步骤分（含清空 `stepScores: []`）时自动清空 `pending` 态 `recheck`，若最终分值或判定偏离已结算 `agreed`/`adopted_*` 复核同样清空 `recheck`（Undo 快照完整包含 `recheck` 摘要与回滚）。

### 5.5 前端工作台（`apps/web`，零原生 `<select>` / `<input type="checkbox">`）

- **设置页（`SettingsPage.tsx`）**：分场景模型路由新增 Radix `Select`「独立挑刺复核模型（可选异构）」；默认偏好区新增 Radix `Checkbox`「默认开启智能挑刺复核（Adversarial Re-Check）」。
- **建批 / 快速直批 / 批次策略弹窗（`BatchesPage.tsx` & `BatchDetailPage.tsx`）**：新增「智能挑刺复核」Radix `Checkbox`（显式提交 `'smart' | 'off'`、关闭/提交重置 override），批次卡片与详情页头部展示「智能挑刺复核」徽标。
- **双栏秒改核对台（`SubmissionGradePage.tsx`）**：
  - `recheck.status === 'agreed'`：展示轻量绿色徽标「复核一致」；
  - `recheck.status === 'pending'`：展示醒目分歧对比卡（复核模型、建议判定与分数、逐条 `issues[]`、复核评语与建议采分点），提供一键「采纳主审」「采纳复核」按钮（本地存在未保存修改时禁用防误覆盖，支持乐观锁与一键撤销）；
  - `recheck.status === 'adopted_primary' | 'adopted_recheck'`：展示已处理状态徽标。

### 5.6 `evals/` 全协议与 PR #3 全参数对比量化闭环（`evals/src/`）

- 补齐四大模型协议与推理档位：`api: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai'` + `thinking: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'`；
- `live` 评测配置支持 PR #3 全套开关：`highRes`（2400px + 4 页滑窗）、`promptTemplateId` / `promptBody` / `instructions`、`useRubric`（结构化采分点注入）、`solveBeforeGrade`（含 `ignoreTemplate` 同卷共享定锚实测）、`recheckMode: 'off' | 'smart'` 与可选异构 `recheckModel`；
- 抽离可测核心流水线模块 `evals/src/runner.ts`，扩展 `evaluate()` 计分卡指标（兼容 `metrics_version: '3'`）：`exactScoreAccuracy`、`stepChainCoverage`、`recheckTriggered`、`recheckDisagreed`、`recheckCaughtErrors`、`recheckFlaggedMustReview`、`totalInputTokens`（含首次定锚 `solveBeforeGrade` 用量）、`totalOutputTokens`、`totalCostUsd`、`avgDurationMs`；`ignoreTemplate: true` 同步屏蔽模板派生的参考图；
- 新增 `compareScorecards(current, baseline)` 生成指标增量 `delta`、`improved[]`、`regressed[]` 与可读 Markdown 对比报告 `summary.md`。
