# 视觉与交互设计规范（DESIGN.md）

> **适用范围**：红笔错题本（默认交付品牌「唯智学鉴工坊」）全站三端界面（`apps/web`：管理员端 `/admin/*`、教师工作台、学生端 H5 `/student/*` 与登录注册页 `/login`）。
>
> **配套文档**：[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)、[`docs/RUNBOOK.md`](./docs/RUNBOOK.md)

---

## 1. 设计哲学与美学方向

系统采用 **方向 A「青瓷研墨 · 学术工坊」（Porcelain Blue & Academic Ink）** 作为全站统一视觉语言：

- **克制、明晰、可长时阅读**：画布使用冷白青瓷底（`#F5F7FA`）与淡灰蓝导航底（`#EDF1F7`），卡片使用纯白（`#FFFFFF`）与 1px 清晰冷灰边线（`#DCE3EE`），兼顾白纸阅卷的秩序感与高密度数据表格的辨识度。
- **主品牌蓝与批改朱红严格解耦**：主导航、主按钮、焦点环与激活态统一使用**钴青蓝**（`#1D4ED8`）；**朱红**（`#C83E2B`）仅保留给错题标记、批改扣分、得分印章与危险删除操作，彻底避免主色与报错语义混淆。
- **去嵌套与低噪声**：拒绝多层卡片套卡片、无意义渐变光晕与臃肿装饰徽章；通过细线、间距与排版字重建立层级。

---

## 2. 色彩系统（Design Tokens）

所有色值统一定义于 `apps/web/src/styles/tokens.css`：

### 2.1 中性底色与墨色

| Token | 色值 | 用途 |
|---|---|---|
| `--bg-canvas` | `#F5F7FA` | 全站主画布背景 |
| `--bg-sidebar` | `#EDF1F7` | 左侧导航栏与辅助区底色 |
| `--bg-surface` | `#FFFFFF` | 卡片、表单、弹窗与主内容表面 |
| `--bg-subtle` | `#F8FAFD` | 表头、次级面板与弱强调区 |
| `--bg-stage` | `#1E293B` | 原卷图像阅览器深色舞台背景 |
| `--border-default` | `#DCE3EE` | 默认 1px 细线边框与分割线 |
| `--border-strong` | `#C2CEE0` | 输入框边框与强分隔线 |
| `--ink-primary` | `#0F172A` | 主标题、正文与关键数据 |
| `--ink-secondary` | `#475569` | 次级说明、标签与导航未激活态 |
| `--ink-muted` | `#516075` | 辅助元信息、时间戳与占位提示 |

### 2.2 品牌色与批改语义色

| Token | 色值 | 浅底 / 边框 | 用途 |
|---|---|---|---|
| `--brand` / `--action-primary` | `#1D4ED8`（悬停 `#1E40AF`） | `#EFF5FF` / `#BFDBFE` | 主按钮、激活导航、键盘焦点环、品牌印记 |
| `--verdict-correct` | `#15803D` | `#ECFDF3` / `#BBF7D0` | 判定正确、已完成、已掌握 |
| `--verdict-wrong` | `#C83E2B` | `#FEF2F2` / `#FECACA` | 判定错误、错题标记、危险操作 |
| `--verdict-review` | `#B45309` | `#FEF7E8` / `#FDE68A` | 存疑待复核、挑刺分歧、警示提醒 |
| `--verdict-info` | `#1D4ED8` | `#EFF5FF` / `#BFDBFE` | 进行中状态、中性提示 |

---

## 3. 克制微圆角尺度体系（3 / 4 / 6 / 8px）

全站严禁使用夸张的大圆角泡泡（如无节制的 `rounded-2xl` / `rounded-3xl`），统一遵循四档精准微圆角尺度：

| Token | 数值 | 适用元素 |
|---|---|---|
| `--radius-seal` / `--radius-tag` | `3px` | 品牌方印、状态标签、题号徽标、步骤胶囊 |
| `--radius-control` | `4px` | 按钮、输入框、下拉选择器、分段切换控件 |
| `--radius-card` | `6px` | 列表卡片、数据面板、题目编辑块、作业卡片 |
| `--radius-modal` | `8px` | 对话框、确认弹窗、命令面板、下拉浮层 |

---

## 4. 排版与公式渲染

- **无衬线正文字体（`--font-sans`）**：`Inter` + 中文系统黑体回退（`PingFang SC` / `Hiragino Sans GB` / `Microsoft YaHei`），基准字号 `14px`，行高 `1.55`。
- **学术衬线强调（`--font-serif`）**：`Source Han Serif SC` / `Noto Serif CJK SC` / `Songti SC`，用于登录页大标题、品牌标语与印刷感标题。
- **等宽数据字体（`--font-mono`）**：`JetBrains Mono` + `tabular-nums`，用于分数、题号、6 位班级码、Token 统计与耗时数据，确保纵向严格对齐。
- **数学公式（`.math-text`）**：基于 KaTeX 混排，行高放宽至 `1.75` 且块级公式支持横向滚动，防止上下分式与根号被裁切。

---

## 5. 登录页规范（方向 3「瑞士活版 · 细线通栏纸面」）

登录与学生注册页（`/login`）采用 **瑞士活版印刷网格** 布局：

- 顶部与底部以 1px 细线通栏界定报头（品牌印记 + 访问入口标识）与功能索引（`01 整卷阅卷` / `02 电子题库` / `03 班级作业` / `04 个人错题`）。
- 桌面端左右非对称双栏：左侧展示品牌标语、副标题与克制留白；右侧承载「登录 / 学生注册」双态表单。
- 输入框统一使用 `4px` 微圆角与底部焦点细线（`focus:shadow-[inset_0_-1px_0_0_var(--brand)]`），杜绝花哨悬浮卡片与多余装饰图形。
- 学生注册支持无班级码直接注册，也支持通过 `?code=XXXXXX` 自动回填 6 位班级码。

---

## 6. 三端统一壳层与响应式布局

- **教师端（`AppShell`）**：固定左侧边栏（`#EDF1F7`）+ 顶部操作栏 + 主工作区；核心阅卷页与试卷编辑页采用可拖拽分栏（持久化键 `hb-grade-split`、`hb-paper-editor-split`），左看高清原卷（支持缩放锁定与旋转）、右改分与题干。
- **管理员端（`AdminShell`）**：沿用同一青瓷侧边栏与细线表格体系，聚焦概览指标、AI 引擎管理、用户配额、班级监管与系统工具，并保留快捷切换回教师工作台的入口。
- **学生端 H5（`StudentShell`）**：手机竖屏优先单列流式布局 + 底部固定导航（作业 / 错题本 / 我的），保留统一青瓷色板与 `3/4/6/8px` 微圆角，兼顾大指触控区与窄屏阅读舒适度。

---

## 7. 动效、打印与文案规范

### 7.1 克制微动效（`.hb-*`）

- 统一缓动曲线 `--ease-editorial: cubic-bezier(0.22, 1, 0.36, 1)`，时长严格控制在 `150ms`–`220ms`，无弹跳效果。
- 弹层与反馈类统一使用 `.hb-*` 前缀（`.hb-overlay-in`、`.hb-dialog-in`、`.hb-command-in`、`.hb-sheet-right`、`.hb-pop-in`、`.hb-indeterminate`、`.hb-progress-shimmer`、`.hb-score-flash`、`.hb-resize-handle`）。
- 全面支持 `prefers-reduced-motion: reduce`，在用户开启减少动态效果时自动停用非必要位移动画与微光特效。

### 7.2 错题练习卷打印（`.hb-printing-worksheet`）

- 打开练习卷打印抽屉时由 `MistakesPage` 为 `document.body` 挂载 `.hb-printing-worksheet` 类，在 `@media print` 下仅输出练习卷主体；常规页面打印时保留 `.print-flow` 解除限高裁剪，确保内容完整分页。

### 7.3 用户可见文案规范（去工程词）

- 全站用户可见文案（按钮、标签、弹窗提示、空状态、错误说明）**禁止出现「接口」等后端工程词**，以及任何内部代码代号或历史版本编号。
- 涉及 AI 模型服务配置时，统一使用「AI 引擎」「AI 服务」「服务地址」「模型通道」等自然教学产品语言。
