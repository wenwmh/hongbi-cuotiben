# 题迹（Tiji）v2 前端产品与工程权威规范（FRONTEND_SPEC.md）

> **文档状态**：权威产品与前端工程规范（Source of Truth）  
> **适用分支**：`refactor/v2-pi-workflow`  
> **前端包路径**：`apps/web`  
> **配套文档**：[../../DESIGN.md](../../DESIGN.md)、[ARCHITECTURE.md](./ARCHITECTURE.md)、[BACKEND_RUNBOOK.md](./BACKEND_RUNBOOK.md)

---

## 1. 产品定位与本次交付范围

**题迹（Tiji）** v2 前端彻底抛弃 v1 割裂的 6 个平级 Tab（批改作业 / 试卷批改 / 班级作业 / 班级批改 / 错题本 / 设置），围绕已验收的 `/api/v2` 统一后端引擎，重构为一套 **桌面端优先的教师与管理员专业阅卷工作台**。

### 1.1 本次交付范围（In Scope）
1. **桌面端认证与权限路由**：登录、退出、会话失效拦截（401）、按角色（`teacher` / `admin`）控制菜单与路由（若学生账号误登桌面端，显示清晰的角色提示页引导退出，不暴露教师界面）。
2. **统一阅卷台（Batches）**：合并单份作业、单份整卷、全班同卷批改的完整生命周期：
   - 创建阅卷任务（快速即席单卷 / 绑定班级与评分标准的考试或作业）；
   - 批量上传原卷文件（PDF / JPG / PNG / WebP / HEIC，支持拖拽与单卷多文件，前端校验 MIME 与单文件/累计大小，提示进度）；
   - 一键启动 / 暂停 / 继续批改（整批与单卷级控制）；
   - SSE 实时进度流（`/api/v2/batches/:id/progress`），含初始快照与断线自动重连；
   - **Stage 1 原卷题号对齐台（`react-konva`）**：查看高清/预览页图、拖拽缩放调整题框、新增/删除题区、编辑 ad-hoc 题目与满分、结构化展示阻断问题与可豁免问题（`discontinuous_numbering` / `non_numeric_label` 填写理由豁免）、确认对齐进入付费判分；
   - **Stage 3/4 集中核对台（Focus Review Queue，`react-konva`）**：跨全班汇总所有 `review` 题，双栏对照原卷高亮区、查看 AI 盲读锁定作答与 `ExecutionTrace`（含 `crop_and_zoom` 放大图 `/attempts/:id/artifacts/:seq`、SymPy 校验输出与付费请求账本 `/attempts/:id/paid-requests`）、逐采分点打分与一键判定、乐观锁 `expectedVersion` 冲突处理（409）、单题重批；
   - **成绩汇总、发布与导出**：全班成绩表、单份答卷逐题详情、下载原卷矢量批注 PDF、下载全班 CSV 成绩表与 ZIP 打包、控制发布结果与 `showAnswers` 开关。
3. **评分标准库（Templates）**：列表、新建、编辑（含 `version` 乐观锁保护）、删除、**AI 从教师参考解析文本一键结构化生成标准（`/templates/parse`）**、上传题目标准参考图（`/reference-assets`）、逐题编辑题型（`choice`/`boolean`/`short_math`/`written`/`drawing`）、参考答案、满分（毫分精度校验）与采分点 Rubric。
4. **班级与名册管理（Classes）**：新建班级、展示并一键复制 6 位班级码、查看班级学生列表、查看该班关联的作业/考试批次与截止时间。
5. **错题本（Mistake Book）**：老师错题列表、手动录入/编辑/删除、专题 CRUD、收藏筛选、关键词检索 + `pgvector` 语义检索（含单题一键向量索引 `/mistakes/:id/embed`）、查看错题启发提示（`/mistakes/:id/hint`，展示提示策略与来源）、一键生成同类变式题（`/mistakes/:id/similar`）、记录订正答案（`/mistakes/:id/corrections`）。
6. **设置与管理员后台（Settings & Admin）**：
   - AI 接口管理（CRUD、脱敏展示、协议/费率/Embedding 模型/共享开关、连通性测试 `/providers/:id/test`）；
   - 个人默认接口与偏好设置（`PATCH /me/prefs`）；
   - 管理员用户管理（仅 `admin` 可见：查看全部用户、新建教师/学生/管理员账号、修改角色/停用启用/重置密码）。

### 1.2 明确非目标（Out of Scope for This Milestone）
- **不做移动端适配与学生手机端（`/student`）**：学生拍照交作业、学生移动端看分与订正留待下一阶段独立交付。
- **不引入浏览器端 PDF 解析/批注/IndexedDB 存储**：所有 PDF 渲染、裁图、批注导出和任务状态持久化全部由 v2 后端完成，前端零 `pdf.js` / `pdf-lib` / `heic2any` 负担。

---

## 2. 技术栈与工程结构（`apps/web`）

| 维度 | 选型 | 说明 |
|---|---|---|
| **框架与构建** | `Vite 6` + `React 19` + `TypeScript 5.9` | 纳入现有 `pnpm-workspace.yaml` 与根 `tsconfig` 体系 |
| **样式与组件** | `Tailwind CSS v4` + `Radix UI` 原语（shadcn 风格封装）+ `lucide-react` | 严格落地 [DESIGN.md](../../DESIGN.md) 的纸墨编辑室 Token |
| **路由** | `React Router v7`（BrowserRouter） | 清晰 REST 风格 URL，支持刷新/直达/浏览器前后退 |
| **服务端状态** | `@tanstack/react-query` v5 | 统一缓存、失效刷新、乐观锁提示与 SSE 增量同步 |
| **画布本地状态** | `zustand` | 管理 Konva 画布缩放、工具模式、当前选框、核对队列游标 |
| **原卷交互画布** | `react-konva` + `konva` | 原卷高清渲染、题框拖拽与缩放、红笔标记层 |
| **数学公式** | `katex` | 封装安全 `<MathText>` 组件，支持行内 `$..$` 与块级 `$$..$$` |
| **类型与校验** | 直接依赖 `@hongbi/schema`（`workspace:*`）+ `zod` | 前后端共享同一份 Schema 契约，零手写重复类型 |
| **测试** | `Vitest` + `@testing-library/react` + `jsdom` + 真实 API 集成/烟测 | 纳入根 `pnpm test:v2` 与 `pnpm typecheck` |

### `apps/web` 目录规划

```text
apps/web/
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts                     # 开发代理 /api/v2 -> http://127.0.0.1:3000
└── src/
    ├── main.tsx
    ├── app/
    │   ├── router.tsx                 # 路由表与 Auth/Role 守卫
    │   ├── providers.tsx              # QueryClientProvider + ToastProvider
    │   └── AppShell.tsx               # 桌面侧边栏 + 顶栏 + 折叠态
    ├── styles/
    │   ├── tokens.css                 # DESIGN.md 全部 CSS 变量与字体
    │   └── globals.css                # Tailwind v4 入口 + KaTeX 样式微调
    ├── lib/
    │   ├── api.ts                     # 强类型 /api/v2 客户端（含 Cookie、401/409/422 统一错误类型）
    │   ├── sse.ts                     # Batch 进度 EventSource 封装（断线退避重连 + QueryCache 同步）
    │   ├── files.ts                   # 文件校验、File -> base64 转换、拖拽与文件名解析
    │   └── format.ts                  # 分数格式化（毫分）、时间、耗时、费用与状态文案映射
    ├── components/
    │   ├── ui/                        # Button, Input, Select, Dialog, Drawer, Badge, Tabs, Table, Toast
    │   ├── MathText.tsx               # 安全 KaTeX 公式混排渲染器
    │   ├── PaperCanvas.tsx            # react-konva 原卷画布（对齐编辑 + 核对高亮双模式）
    │   ├── TraceDrawer.tsx            # AI 证据轨迹查看器（Tool Calls、crop 图、SymPy 结论、付费请求）
    │   └── ConflictBanner.tsx         # 409 乐观锁冲突横幅
    └── features/
        ├── auth/                      # LoginPage, StudentBlockedPage
        ├── batches/                   # BatchesPage, CreateBatchDialog, BatchDetailPage,
        │                              # SubmissionsTab, AlignmentWorkbench, ReviewQueueWorkbench, ScoresExportTab
        ├── templates/                 # TemplatesPage, TemplateEditorPage, ParseReferenceDialog
        ├── classes/                   # ClassesPage, ClassDetailPage
        ├── mistakes/                  # MistakesPage, MistakeDetailDrawer, TopicManager
        └── settings/                  # SettingsPage（AI 接口 + 偏好）, AdminUsersPage
```

---

## 3. 路由与信息架构（Desktop Routes）

| 路径 | 页面 | 权限 | 说明 |
|---|---|---|---|
| `/login` | 登录页 | 公开 | 用户名 + 密码登录，品牌展示「题迹」 |
| `/` | 重定向 → `/batches` | `teacher`/`admin` | 默认直达阅卷台 |
| `/batches` | 阅卷台列表 | `teacher`/`admin` | 全部单卷/全班阅卷任务，筛选（全部/进行中/待核对/已完成），一键「新建阅卷任务」 |
| `/batches/:batchId` | 任务概览与答卷列表 | `teacher`/`admin` | 默认 Tab「答卷与进度」；顶部常驻子导航：`答卷与进度`、`集中核对 (N)`、`成绩与导出`；订阅 SSE |
| `/batches/:batchId/submissions/:submissionId/align` | **原卷题号对齐台** | `teacher`/`admin` | 自动收起侧栏进入全屏双栏：左 Konva 拖框 + 右题号清单与豁免确认 |
| `/batches/:batchId/review` | **全班集中核对台** | `teacher`/`admin` | 自动收起侧栏进入全屏双栏：集中刷完本批次全部 `review` 题，支持按 `?submissionId=&questionId=` 定位 |
| `/batches/:batchId/submissions/:submissionId` | 单份答卷完整报告 | `teacher`/`admin` | 左原卷红笔预览 + 右逐题得分/Trace/任意题人工改判或重批/下载批注 PDF |
| `/batches/:batchId/scores` | 成绩汇总与导出发布 | `teacher`/`admin` | 全班成绩总览表、下载 CSV/ZIP、发布结果与 `showAnswers` 开关 |
| `/templates` | 评分标准库列表 | `teacher`/`admin` | 管理可复用评分模板，支持从文本解析创建 |
| `/templates/:templateId` | 评分标准编辑器 | `teacher`/`admin` | 逐题编辑题干/题型/参考答案/采分点 Rubric/参考图，含 `version` 乐观锁 |
| `/classes` | 班级与名册管理 | `teacher`/`admin` | 新建班级、复制 6 位班级码、右侧/抽屉查看学生名册与该班任务列表 |
| `/mistakes` | 错题本与专题 | `teacher`/`admin` | 左侧专题/收藏树 + 主区搜索（关键词/语义）与错题列表 + 详情抽屉（提示/类题/订正） |
| `/settings` | 模型接口与偏好 | `teacher`/`admin` | AI 接口 CRUD + 连通测试 + 默认接口配置 |
| `/admin/users` | 用户管理 | 仅 `admin` | 全站账号列表、创建账号、改角色/启停/重置密码 |

---

## 4. 关键工作流与 `/api/v2` 精确契约映射

### 4.1 认证、Cookie 与安全边界
- 前端所有请求发往同源 `/api/v2/*`（`credentials: 'include'`），开发态由 Vite Proxy 转发至 `API_ORIGIN`（默认 `http://127.0.0.1:3000`），生产态由 Nginx/Caddy 或静态网关同源托管，天然满足后端 `SameSite=Strict` 与 `Origin` 校验。
- 启动时调用 `GET /api/v2/me`：
  - `401` → 跳转 `/login?next=<currentPath>`；
  - `user.role === 'student'` → 展示「请使用学生端（即将上线）」提示页与退出按钮，不渲染教师后台。
- 任意请求中途返回 `401`（如管理员改密/改角色吊销会话）→ 清理 QueryCache 并跳转 `/login`，提示「登录已失效，请重新登录」。

### 4.2 创建任务与批量上传原卷
1. **新建阅卷任务**（`POST /api/v2/batches`）：
   - 两种直观模式：
     - **自由阅卷（快速模式）**：填标题、可选评分标准（不绑标准则走 ad-hoc 定位）、可选批改补充要求（`instructions`）、可选指定 AI 接口；
     - **班级同卷 / 考试**：必选班级（`classId`）+ 必选已保存的评分标准（自动携带最新 `templateId` + `templateVersion`）+ 可选截止时间（`dueAt`）+ 可选批改要求（`instructions`）。
2. **添加答卷与批量传文件**：
   - 支持一次拖入多份 PDF（每份自动创建一个答卷 `POST /api/v2/batches/:id/submissions`，默认以去后缀文件名作为 `label`，若选择了班级且名册有同名学生可自动预选 `studentId` 并允许老师修改）；也支持在单份答卷中追加多张照片（`POST /api/v2/submissions/:id/files`，base64 JSON，限制允许的 5 种 MIME：`application/pdf`、`image/jpeg`、`image/png`、`image/webp`、`image/heic`，单文件 ≤ 20 MB、单卷 ≤ 40 文件）。
   - 上传完成后点击「开始定位与批改」（单卷 `POST /api/v2/submissions/:id/start` 或整批 `POST /api/v2/batches/:id/start`）。

### 4.3 实时进度（SSE）与状态机映射
- 进入 `/batches/:batchId*` 时建立 `EventSource('/api/v2/batches/:id/progress')`：
  - `snapshot` 事件：批量覆盖更新 `['batch', batchId, 'submissions']` 缓存；
  - `progress` 事件：按 `submissionId` 增量更新对应答卷的 `stage`、`status`、`completed`、`total`；当答卷进入 `alignment` / `review` / `completed` 时自动失效刷新关联的 `reviews` / `alignment` / `results` 查询。
  - 注意后端 SSE 60s 主动断开重连机制（防吊销会话常驻）：前端 `sse.ts` 监听 `onerror` 执行平滑重连（1s → 2s → 5s 指数退避，上限 10s），不向用户弹假报错，仅在持续断开 >10s 时将状态徽标切为琥珀色「重连中」。
- 状态中文与动作映射：
  - `draft`（待上传/待启动）→ `[开始]`
  - `queued` / `rendering` / `grading`（处理中）→ `[暂停]`
  - `alignment`（待确认题框）→ 主按钮 `[去核对题框]`
  - `paused` / `failed`（已暂停/失败）→ `[继续批改]`
  - `review`（有待核对题）→ 主按钮 `[进入集中核对]`
  - `completed`（已完成）→ `[查看报告]` `[下载批注 PDF]`

### 4.4 原卷题号对齐台（`AlignmentWorkbench`）
- 数据来源：`GET /api/v2/submissions/:id/pages` + `GET /api/v2/submissions/:id/pages/:page?resolution=preview|full` + `GET /api/v2/submissions/:id/alignment`。
- **Konva 交互**：
  - 坐标统一使用后端的 **0–1000 归一化千分位 bbox**，画布渲染时按当前原图实际像素尺寸双向映射，缩放平移不丢精度；
  - 支持点击右侧题号高亮并自动居中滚动到对应页与题框；
  - 支持直接在画布拖出新题框（绑定当前小问或新建跨页关联区域）、拖拽调整已有框的四边/位置、删除误定位区域；
  - 若为 ad-hoc 模式（无绑定 Template），右侧支持直接编辑每题 `no`、`kind`、`stem`、`maxScore` 与 `rubric`。
- **问题校验与结构化豁免**：
  - 展示后端返回的 `issues` 与 `waivableIssues`（`code: 'discontinuous_numbering' | 'non_numeric_label'` + `group` / `questionId`）；
  - 阻断级问题（重复框、越界、缺评分标准）以朱砂红高亮禁止提交；
  - 可豁免问题提供行内「勾选确认并填写理由」输入框，组装 `waivedIssues` 随 `PUT /api/v2/submissions/:id/alignment`（`confirmed: true` + `templateVersion`）提交；提交成功后自动提供「立即开始批改」一键调用 `POST /api/v2/submissions/:id/start`。

### 4.5 集中核对台（`ReviewQueueWorkbench`）与证据轨迹（`TraceDrawer`）
- 数据来源：
  - 队列列表：`GET /api/v2/batches/:id/reviews`（返回全班所有 `status === 'review'` 的最新 attempts）+ `submissions` 元信息；
  - 单卷结果：`GET /api/v2/submissions/:id/results`；
  - 单题证据：`GET /api/v2/attempts/:id/trace` + `GET /api/v2/attempts/:id/paid-requests` + 裁图资产 `/api/v2/attempts/:id/artifacts/:seq`。
- **核心交互**：
  1. 左侧画布自动跳到该题作答页（优先 `lock.answer_page`，回退对齐首区域），同时高亮题目区域（青黛蓝）与 AI 识别作答框（琥珀/朱砂）；支持一键切换高清原图（`resolution=full`）。
  2. 右侧面板展示：
     - `review_reason` 疑点说明；
     - AI 盲读锁定文本（`<MathText>`），允许老师在需要时展开修订 `lock.transcript`；
     - 教师参考答案 + **可交互采分点清单**（每条采分点支持快捷勾选满分/零分或输入毫分精度得分，自动汇总 `earned_score` 并同步切换 `verdict`）；
     - 折叠展开「AI 证据轨迹」：时间线式展示每步 `tool_calls`（`crop_and_zoom` / `enhance_crop` / `compare_visual` 直接内嵌展示 `/attempts/:id/artifacts/:seq` 缩略图，点图放大；`verify_math_equivalence` / `run_sympy_check` 展示化简式与等价结论）、Token 用量、总耗时及付费请求状态；
  3. 点击「保存并下一题（`⌘+Enter`）」调用 `POST /api/v2/submissions/:id/questions/:qid/review`，**必传 `expectedVersion: attempt.reviewVersion`**；
     - 成功 → 队列立即移至下一道待核题，顶部计数 `-1`；全部清空后展示清爽完成态，提供一键跳转「成绩与导出」；
     - `409` → 弹出 `<ConflictBanner>` 提示“该题已在别处修改”，一键拉取最新结果，不丢失已填笔记；
  4. 点击「单题重批」调用 `POST /api/v2/submissions/:id/questions/:qid/regrade`（二次确认提示会产生实际模型调用费用）。

### 4.6 评分标准库（`TemplatesPage` & `TemplateEditorPage`）
- 列表：`GET /api/v2/templates`，展示标题、题数、总分、换算满分（`scaledTotal`）、当前版本号 `vN`。
- AI 解析导入：点击「从参考解析生成」弹窗粘贴教师答案/评分细则文本，调用 `POST /api/v2/templates/parse`，将返回的草稿直接灌入可视化编辑器供老师逐题核对后保存（`POST /api/v2/templates`）。
- 可视化编辑：左侧题号导航目录 + 右侧当前题编辑卡（题号、题型、题干含实时 KaTeX 预览、参考答案、满分、采分点列表自动校验“采分点之和 == 小问满分”、上传标准参考图 `POST /api/v2/reference-assets`）。
- 保存与删除均严格携带 `version`（`PUT /api/v2/templates/:id`、`DELETE /api/v2/templates/:id?version=...`），妥善处理 `409` 版本冲突。

### 4.7 班级管理、错题本、设置与管理员后台
- **班级管理**：`GET/POST /api/v2/classes`、`GET /api/v2/classes/:id/students`、`GET /api/v2/classes/:id/assignments`；展示大号等宽 6 位班级码 + 一键复制按钮 + 快捷「为该班新建阅卷任务」。
- **错题本**：`GET/POST/PATCH/DELETE /api/v2/mistakes`、`GET/POST/PATCH/DELETE /api/v2/topics`；支持左侧专题筛选 + 收藏过滤 + 顶部切换「关键词搜索 / 语义检索（`semantic=true`）」；详情抽屉提供「建立语义索引（`POST /embed`）」「获取启发提示（`GET /hint`，标注策略与来源）」「生成类题（`POST /similar`）」「添加订正记录（`POST /corrections`）」。
- **模型接口与偏好**：`GET/POST/PATCH/DELETE /api/v2/providers`、`POST /api/v2/providers/:id/test`（展示连通成功/具体失败反馈）、`PATCH /api/v2/me/prefs`（设置默认批改模型，PATCH 仅提交变更字段）。
- **管理员用户管理**：`GET/POST/PATCH /api/v2/admin/users`（新建账号、启停、修改角色、重置密码，明确提示修改密码/角色/停用会立刻吊销对方旧登录态）。

---

## 5. 工程集成与部署约定

1. **Workspace 与脚本**：
   - `pnpm-workspace.yaml` 已包含 `apps/*`，新增 `apps/web` 自动纳入工作区；
   - 根 `package.json` 新增：`dev:web`、`build:web`、`test:web`，并确保 `pnpm typecheck`、`pnpm build`、`pnpm test` 覆盖 `apps/web`。
2. **静态托管与开发联调**：
   - 开发模式：`pnpm dev:web` 启动 Vite（默认 `http://127.0.0.1:5173`），通过 `server.proxy['/api/v2']` 代理到 `http://127.0.0.1:3000`（支持 SSE 无缓冲透传）；
   - 生产容器化：新增或扩展 `docker-compose.v2.yml` 中的 `web` 服务（或通过 Nginx/Caddy 反向代理 `/api/v2` 到 `api:3000` 并提供 SPA `try_files $uri /index.html`），确保 `PUBLIC_ORIGIN` 与同源 Cookie 正确工作。

---

## 6. 前端验收门槛

1. **静态与单元验收**：
   - `pnpm typecheck` 与 `pnpm build`（含 `apps/web` Vite 生产构建）全绿零警告错误；
   - Vitest 覆盖核心逻辑与关键组件：API 错误与 401/409 处理、SSE 重连与快照同步、`<MathText>` 合法与非法 LaTeX 容错、评分标准采分点求和与毫分校验、对齐豁免交互、集中核对台快捷裁决与 `expectedVersion` 提交流。
2. **真实全栈浏览器联调验收**：
   - 连接真实 `apps/api` + `apps/worker` + PostgreSQL + Redis + `py-tools` 完整走通：登录 → 配置 AI 接口 → 建班级与评分标准 → 创建阅卷任务并上传多页原卷 → SSE 实时进度 → Konva 原卷对齐台拖框并确认 → 集中核对台展开 AI Trace 裁图并裁决 → 成绩表与下载批注 PDF/CSV → 错题本与管理员用户管理；
   - 桌面视口（`1440×900` 与 `1280×720`）无横向溢出、无控制台错误、无未处理 Promise rejection。
