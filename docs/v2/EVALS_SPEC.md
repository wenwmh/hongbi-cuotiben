# 红笔错题本 v2 评测基线规范（Evals Spec）

> **文档状态**：权威评测规范（Source of Truth）  
> **配套文档**：[ARCHITECTURE.md](./ARCHITECTURE.md)、[PI_AGENT_AND_MCP_SPEC.md](./PI_AGENT_AND_MCP_SPEC.md)  
> **隐私红线**：遵守项目根 `AGENTS.md`，真实学生试卷、标注数据集（`eval-data/`）及评测输出（`eval-runs/`）**严禁提交到 Git 仓库或上传 GitHub**。

---

## 1. 什么是 Evals？它和单元测试（`tests/`）的区别

| 维度 | 传统单元测试（`tests/`） | AI 评测（`evals/`） |
|---|---|---|
| **回答的问题** | “代码逻辑有没有写崩？”（Mock 输入 → 确定输出） | “真实试卷丢进去，批得准不准、快不快、贵不贵？” |
| **输入数据** | 人工构造的假 JSON、假图片 | 真实拍摄/扫描的脱敏试卷 + 人工核准的 Ground Truth |
| **调用模型** | 否（全 Mock） | 是（调用真实 VLM / Pi Agent / MCP 工具链） |
| **结果形态** | Pass / Fail（二值） | 量化计分卡（准确率、FNR/FPR、MAE、覆盖率、费用、耗时）+ 历史趋势对比 |
| **工程角色** | 防止代码回归崩溃 | **终结“许愿式改 Prompt”**，让每一次模型切换、工具新增、路由调参都有数据铁证 |

v1 拥有 215 个全部通过的单元测试，却依然无法证明“加了某个规则后真实批改准确率到底升了还是降了”。v2 确立 **Eval-First** 研发纪律：**任何影响批改质量的变更，必须以 Eval 计分卡的客观提升为依据。**

---

## 2. Golden Dataset 设计与分层

### 2.1 目录组织（本地私密目录，已被 `.gitignore` 忽略）

```text
eval-data/
├── manifest.json                      # 数据集版本、统计分布与切分标签（dev / holdout）
└── exams/
    └── math-g8-midterm-01/
        ├── meta.json                  # 科目、年级、拍摄条件标签（scan / phone_skew / shadow）
        ├── template.json              # 教师标准答案、采分点 Rubric、各小问满分
        ├── reference/                 # 教师答案原件/标准作图（可选）
        └── submissions/
            └── stu-01/
                ├── source.pdf         # 或 pages/01.jpg, 02.jpg ...
                └── ground_truth.json  # 人工核准的逐题真值
```

清单 `dataset_kind` 必须显式标为 `real` 才可作为真实验收；省略按 `synthetic` 处理。

### 2.2 `ground_truth.json` 最小 Schema

```json
{
  "submission_id": "math-g8-midterm-01__stu-01",
  "split": "dev",
  "tags": ["phone_photo", "has_crossing_out", "has_geometry_drawing"],
  "questions": [
    {
      "no": "14",
      "group": "14",
      "section": "填空题",
      "pages": [2],
      "expected_bbox": { "page": 2, "box": [120, 410, 490, 470] },
      "student_answer_truth": "-\\frac{\\sqrt{2}}{2}",
      "answer_kind": "text",
      "verdict_truth": "wrong",
      "earned_truth": 0,
      "max_score": 3,
      "must_review": false,
      "difficulty_tags": ["sign_error", "handwriting_messy"]
    }
  ]
}
```

- **`split` 必须区分 `dev` 与 `holdout`**：平时调 Prompt、调工具和看 Bad-Case 只看 `dev` 集；`holdout`（留出测试集）只在里程碑验收时跑，防止针对某几张卷子过拟合。
- **`must_review` 标记**：由人类老师标注“哪怕真人看也模糊/涂改存在争议、系统**应该**交给人工核对”的样本，用来评测拒答校准质量。

### 2.3 首批最小可用样本规模（Phase 0 目标）

无需一开始就准备几千份卷子，Phase 0 先建立 **小而硬的核心集**：
- **15~20 份真实试卷（约 200~300 道小问）**，按 7:3 划为 `dev` 与 `holdout`。
- 强制覆盖 7 类高危切片（Slice）：
  1. 清晰扫描件 vs 手机斜拍/阴影/反光；
  2. 符号陷阱（正负号、指数、根号、小数点、等价不同写法）；
  3. 手写涂改/划掉重写/草稿紧贴终答；
  4. 图形选择题（一次/二次函数图像、几何图）；
  5. 学生手绘作图题（坐标系画图、尺规/辅助线、补全统计图）；
  6. 跨页大题与多小问嵌套；
  7. 真实空白题（检验 blank 误判率）与已有红笔批注旧卷。

---

## 3. 五层核心评测指标与准入门槛

每次运行 `pnpm eval --suite dev --config <profile>` 必须输出以下 5 层结构化指标，严禁只看一个笼统的“总正确率”：

### L1：定位与题号对齐层
- **题号召回率（Question Recall）**：漏题率、多切/重复切题率。
- **跨页归属准确率**：跨页题是否挂到正确的小问上。

### L2：盲读识别层
- **客观/公式作答等价匹配率**：按 `kind`（真值、模板或可识别的题型标题）分派；判断题转布尔值，选择题比较选项，公式保留变量大小写并在配置 `pyUrl` 时使用 SymPy。没有 SymPy 时只比较保留大小写的规范文本。
- **空白误判率**：把有作答（尤其作图题）错判为 `blank`，或把真空白脑补出答案的比例。

### L3：判分推理层（核心质量）
- **对判错率（False Negative Rate, FNR）**：学生实际做对却被判错的比例——**业务惩罚权重最高**（极大伤害老师与学生信任）。
- **错判对率（False Positive Rate, FPR）**：学生做错却被判对的比例（导致漏收错题）。
- **解答题得分误差（Score MAE）**：仅自动给分的解答题计入 `score_mae`；`all_score_mae` 面向所有自动给分题，另计采分点归因准确率。

### L4：拒答校准层（Human-in-the-Loop 核心价值）
- **自动放行覆盖率（Coverage）**：系统未标 `review`、直接给出最终判定的题目占比。
- **自动放行准确率（Selective Accuracy）**：在**自动放行的子集**上，判定完全正确的比例。
- **必核召回率（Must-Review Recall）**：`must_review=true` 的模糊/争议题中，被系统成功拦截进 `review` 的比例。

### L5：工程与成本层
- **单卷 P50 / P95 耗时**；
- **单卷平均费用（USD / CNY）** 及各 Tier（Tier 1 / Tier 2 / Tier 3）触发占比；
- **平均工具调用步数**、熔断率与 Schema 校验失败率。Schema 分母为有工具调用/模型轮次等可观测结构化输出活动的题目执行，分子为至少有一个明确校验失败事件的题目执行。没有判分、模型错误与超时不自动算成 Schema 错误。另输出首次路由、升级率、最终路由、用量未知数和 `difficulty_tags` 切片指标。

### 参考发版门槛（Phase 1 验收目标，待 Baseline v0 实测后微调）

| 指标 | Phase 1 目标参考线 | 说明 |
|---|---|---|
| 自动放行子集 FNR（对判错） | **≤ 1.5%** | 宁可进 `review`，绝不乱冤枉学生 |
| 自动放行子集 FPR（错判对） | **≤ 3.0%** | 保证错题本收录可靠性 |
| 自动放行准确率（Selective Acc） | **≥ 96%**（在 Coverage ≥ 80% 时） | 同时兼顾省力与可信 |
| 必核样本拦截率（Must-Review Recall） | **≥ 85%** | 看不清时要诚实拒答 |
| Schema 解析崩溃率 | **0%** | 工具参数强校验兜底 |

---

CLI 输出 `gate: {passed, checks}`。自动判分缺 Trace、缺有效用量/费用证据，或模型回报 `0/0` token，均计入 `L5.cost_unknown`；明示且未调用模型的本地规则可计零费用。严格闸门拒绝核心指标缺失或为 `null`、未知费用及未验证来源；对照基线时已通过题不得回归。`--strict-gate` 未达标返回退出码 2。单独使用 `--baseline` 也要求双方来源已验证且数据指纹、split、指标版本及全体题键一致，否则不生成 Diff 并返回非零。严格导入或比较时还须匹配完整提交集合。

导出的预测和计分卡保存上游 `provenance`：适配器、模型、端点主机及去密配置/fixture 摘要。旧裸数组只供非严格评测，并标记 `unverified_provenance`。输出目录必须位于仓库外，或仓库根下的私有 `eval-runs/`；不允许写入 Web 静态目录。

## 4. 评测工作流与持续飞轮

### 4.1 离线开发循环

```text
跑 Baseline v0（旧系统） → 记录 eval-runs/v0-baseline.json + HTML 报告
  ↓
分析 Top 3 Bad-Case 根因（是没看清图？SymPy 没覆盖？Prompt 歧义？还是路由漏了？）
  ↓
针对性改一个变量（工具 / 路由 / Prompt / 模型）
  ↓
重跑 Eval Runner → 自动生成 Diff 对比表（对比上个基线每一项指标 + 回归/修复题列表）
  ↓
仅当核心切片提升且无显著成本/FNR 退化时合入代码
```

### 4.2 静态 HTML Bad-Case 审阅报告

Eval Runner 每次跑完在 `eval-runs/<run-id>/report.html` 生成一份离线可视报告，聚焦所有**翻车题**，每条翻车题直接并排展示：
1. 原卷题图 + Agent 在 Trace 中调用 `crop_and_zoom` 切出的所有放大图；
2. 盲读锁定文本 vs `student_answer_truth`；
3. 模型判定/得分 vs `ground_truth`；
4. 完整工具调用链（含 SymPy 输入输出）与该题耗时/费用。

### 4.3 线上数据飞轮（Phase 3+）

系统上线后，老师在 Konva 核对台每次修改 AI 的判定或作答识别，后端将脱敏引用记录进 `review_feedback` 表；定期（如每周）把高频错判案例一键导出为新的脱敏 Eval Case 加入回归集，形成 **“线上纠偏 → 扩充评测集 → 优化路由/工具/Prompt → 验证无回归再发布”** 的长期正循环。
