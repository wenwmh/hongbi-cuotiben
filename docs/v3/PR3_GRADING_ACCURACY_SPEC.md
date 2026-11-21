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

## 3. 后续 3 刀高阶契约预览（供前后对齐，PR #3A 不提前越界实现）

### PR #3B（迁移 `0005`）：Rubric 采分点 + 先抄后评 + `verify_step_chain` + 讲评红笔 PDF
- `paper_questions.rubric`: `[{ id, step, points, rule }]`
- `question_results`: `student_steps: string[]`, `step_scores: [{ stepId?, step, score, maxScore, note? }]`, `step_scores_overridden: boolean`, `pages: number[]`, `error_tag: string | null`
- `services/py-tools` 新增 `POST /math/step-chain` & MCP 新增 `verify_step_chain`
- `PATCH /results/:id` 接受 `stepScores`（自动重算总分）或手改 `score`（直接放行并置 `stepScoresOverridden = true`）
- `GET /submissions/:id/export.pdf?mode=compact|detailed`

### PR #3C（迁移 `0006`）：Solve-Before-Grade 批次共享定锚 + 教师少样本校准
- `batches.solve_before_grade: boolean`, `batches.draft_standard: jsonb | null`（首卷原子加锁求解并缓存，复用于全班，可编辑并一键固化为 `paper`）
- 批次单题 Few-Shot 校准接口：`POST /batches/:id/calibrate-question`（采集最多 3 条 `teacherOverridden = true` 判例重批本批同题其余答卷）

### PR #3D（迁移 `0007`）：独立挑刺复核 + 异构复核模型 + Evals 全协议量化闭环
- `users.prefs.recheckProviderId?: string`
- `batches.recheck_mode: 'off' | 'smart'`（默认对解答题 / `maxScore >= 6` / 主审 `needs_review` 触发干净上下文独立挑刺）
- `question_results.recheck: jsonb | null` + `POST /results/:id/resolve-recheck`（一键采纳主审或挑刺）
- `evals/src/cli.ts` 补齐四协议与 PR #3 全参数对比计分卡
