# 题迹（Tiji）v3 · PR #2 架构与交互升级规范

> **状态**：实施规范（分支 `feat/v3-pr2-workbench-ux`）
> **前置基线**：PR #1（`cb655b9`，v3 核心整卷直批与独立 LaTeX 试卷库）
> **核心主题**：统一组件库与克制微动效、阅卷工作台 5 态闭环、题卡原地拆合与自动排页序、零配置多级检索引擎、v1 高价值能力回流。

---

## 1. 唯一统一视觉语言与组件库底座

为了消除手写基础原语碎片，确保全站严格遵循 [`DESIGN.md`](../../DESIGN.md) 的「纸墨编辑室（Editorial Grading Desk）」美学，前端统一收口到一套成熟的无障碍组件体系：

- **UI 原语底座**：`shadcn/ui` 模式（`@radix-ui/react-dialog` / `alert-dialog` / `select` / `dropdown-menu` / `popover` / `tabs` / `tooltip` / `checkbox` / `switch` / `separator` / `scroll-area` + `class-variance-authority` + `tailwind-merge` + `clsx`），全部消费 `tokens.css` 语义变量。
- **高频专业组件**：
  - `react-resizable-panels`：双栏阅卷台、三栏 LaTeX 校对台可流畅拖拽调宽并持久化比例。
  - `sonner`：全局通知与**乐观更新 3 秒撤销（Undo）**动作条。
  - `cmdk`：`Cmd/Ctrl + K` 全局命令面板（跨页跳转、快速建批、检索入口、快捷键面板）。
- **克制精致的过渡微动效（`framer-motion`）**：
  - 全局包裹 `<MotionConfig reducedMotion="user">`，严格尊重系统减弱动态效果偏好。
  - 统一曲线 `cubic-bezier(0.22, 1, 0.36, 1)`，时长严格控制在 `160ms–240ms`：
    - 视图切换轻淡入位移（`y: 6 -> 0`）；
    - 多页缩略图**自动排页序**、**题卡原地拆/合**使用 `layout` 平滑重排动画；
    - 切题高亮边框与左侧页码锚点平滑联动；
    - 存疑清零时顶栏呈现克制确认徽章弹出。

---

## 2. 阅卷工作台 5 态闭环交互状态机

解决此前从「1 步快速整卷直批」进入答卷页后缺少实时 SSE 监听、以及改判与拆合题割裂的问题：

```text
[1] INGEST（待上传 / 排页序 / 分组拆合）
      │ 提交并自动入队
      ▼
[2] LIVE_GRADING（答卷页内实时 SSE 直播态）
      │ 左栏：已渲染原卷页可提前翻阅
      │ 右栏：实时展示 SSE 工具步骤流（渲染 / 读页 / 裁图 / SymPy 验算 / 汇总）
      ├── 失败 ──► [2b] FAILED（明确归因 + 一键重试，保留原卷页）──► [2]
      │
      │ 完成（SSE 自动切换，无需手动刷新）
      ▼
[3] REVIEW_TRIAGE（清疑与秒改主态）
      │ 默认定位第 1 道「存疑/失分」题，左图自动跳页与锚点对齐
      ├── [4a] INLINE_EDIT：一键 满分/零分/改分，乐观更新 + 3s Undo Toast，可选自动跳下一存疑题
      ├── [4b] STRUCT_EDIT：题卡原地「拆分小问 / 合并相邻题 / 补录漏题 / 删除幽灵题」
      │        单题重批仅锁本题（regrading），绝不阻塞整卷其他操作
      ▼ （needsReviewCount === 0）
[5] VERIFIED（核清与导出闭环）
      · 顶栏展示「本卷已核清」与「下一份待核答卷 (])」直达钮
      · 侧抽屉在线预览红笔批注 PDF / 一键下载
      · 自由批改卷支持「一键固化为本批标准试卷」
```

**键盘效率流**：
- `Alt + ↑ / ↓`：切换上/下一题
- `C` / `W`（未聚焦输入框时）：当前题一键判满分 / 判 0 分（支持 3 秒 Undo）
- `[` / `]`：切换同批次上/下一份答卷
- `?`：呼出快捷键速查卡片
- `Cmd / Ctrl + K`：全局命令面板

---

## 3. 自动排页序与一体化拆合题交互

### 3.1 多页试卷自动排页序（上传阶段 + 题号整理）
针对拍照多选或反序扫描导致的页序错乱，在 `<FileThumbStrip>` 中提供两级自动排序并支持一键撤销：
1. **自然序整理（本地零延迟）**：按文件名自然数字与页码模式（`第1页` / `p2` / `_03` / `IMG_0010`）瞬间排序。
2. **AI 智能排页序（`POST /api/v2/tools/sort-pages`）**：
   - 前端将各页压缩为轻量 JPEG（最长边 `<= 768px`），一次多图发送至用户辅助/默认视觉模型；
   - 模型识别每页的卷头信息、页脚页码与题号区间（如「首页 · 卷头与 1–8 题」「第 2 页 · 9–16 题」），返回建议排序 `order[]`、每页标签 `pageLabel`、`questionRange`、`rotationDeg` 与置信度；
   - `<FileThumbStrip>` 通过 `layout` 动画平滑重排并展示每页识别角标，同时保留「撤销排序」按钮。

### 3.2 一体化拆合题（消除“看卷”与“拆题”分离）
- **答卷批改台原地拆合补**：
  - `POST /results/:resultId/split`：将 1 题拆为 2+ 小问（如 `19` → `19(1)`, `19(2)`），自动分配满分、重排 `orderIndex`、同步总分与错题，可选对新拆小问直接触发单题 AI 重批。
  - `POST /submissions/:id/results/merge`：将误拆的 2+ 题合并为 1 题，累加满分并保留合并作答与评语。
  - `POST /submissions/:id/results`：原地补录漏题（绑定当前页码与 `anchorY`，可选立即 AI 定向批改）。
  - `DELETE /results/:resultId`：删除多余幽灵题并清理对应自动错题。
- **试卷校对台原地拆合与排序**：
  - `POST /paper-questions/:qid/split`：原地按小问拆题。
  - `POST /papers/:id/questions/merge`：原地合并两道误拆原题。
  - 一键按题号自然顺序重排（`1, 2, ..., 10, 19(1), 19(2)`）。
- **自由批改一键固化为标准试卷**：
  - `POST /batches/:id/promote-paper`：基于自由批改的任意已完成答卷，一键生成结构化 `Paper` + `paper_questions` 并自动关联当前批次全部答卷，彻底打通“先批后拆”与“先拆后批”。
- **上传分组卡自由拆合**：
  - 在批次多卷上传弹窗中，支持对单张缩略图执行「移出为独立新卷」或「并入指定答卷」，不再局限于全局全合/全拆。

---

## 4. 零配置多级检索引擎（彻底解决 Embedding 门槛问题）

### 4.1 痛点消除
- 不再强迫用户必须拥有 `1536` 维 OpenAI 兼容 `/embeddings` 接口；
- 不再把 Embedding 强绑定在聊天/阅卷 Provider 上；
- 解决原 `ILIKE` 按空格分词对中文题干失效的问题。

### 4.2 四级渐进检索架构
1. **底座层（始终生效，零 API 依赖）**：PostgreSQL `pg_trgm` 扩展 + `GIN (normalized_text gin_trgm_ops)` 索引 + 增强版 `normalizeLatexForSearch`（保留数学公式关键符号与知识点），中文无空格子串与模糊匹配毫秒级命中。
2. **本地向量层（默认免配置，`py-tools /embed/local`）**：
   - `services/py-tools` 提供 `/embed/local`，零额外下载即可基于中文 2/3-gram + LaTeX 数学词元生成 L2 归一化 **1536 维确定性语义投影向量**（若宿主机通过环境变量启用可选 ONNX `fastembed`，自动无缝升级并零填充对齐 1536 维），直接写入既有 `pgvector` HNSW 索引。
   - **数学严格性**：对任意维度 $d \le 1536$ 的外部或本地向量，采用 L2 归一化后零填充至 1536 维，余弦相似度严格保序不变；同时在向量元数据/策略切换时提供一键全量重建。
3. **独立外接 Embedding 通道（进阶可选）**：
   - `users.prefs` 支持单独指定 `embeddingProviderId`（与阅卷模型彻底解耦，可对接硅基流动、百炼、本机 Ollama、OpenAI、Gemini）；
   - `embedText` 调用外部接口时先尝试 `dimensions: 1536`，遇不兼容参数自动降级无 `dimensions` 重试并归一化补零至 1536 维。
4. **复用聊天模型智能精排（`mode: 'rerank'`）**：
   - 先用本地 `pg_trgm` + 本地向量毫秒粗筛 Top-25，再交由用户已有辅助/默认聊天模型做极短文本 JSON 精排返回最相关 Top-N，零额外 Embedding 接口即可获得高精度语义检索。

---

## 5. v1 高价值能力回流与数据模型增量（迁移 `0003_v3_pr2_ux_and_search.sql`）

### 5.1 数据库增量迁移（幂等追加，完全向后兼容）
- `CREATE EXTENSION IF NOT EXISTS pg_trgm;`
- `paper_questions` 与 `mistakes` 增建 `gin_trgm_ops` 索引；
- `mistakes` 新增：
  - `mastered boolean NOT NULL DEFAULT false`（待攻克 / 已掌握闭环）
  - `similar_items jsonb NOT NULL DEFAULT '[]'`（AI 生成变式题持久化，刷新不丢）
- `batches` 新增：
  - `ai_summary jsonb`（缓存一键「AI 全班讲评总结」）
- `users.prefs` JSONB 扩展（零表结构破坏）：
  - `paperProviderId?: string | null`（试卷提取默认模型）
  - `helperProviderId?: string | null`（排页序/讲评/变式题/精排默认辅助模型）
  - `embeddingMode?: 'auto' | 'local' | 'provider' | 'rerank' | 'off'`（默认 `'auto'`）
  - `embeddingProviderId?: string | null`（独立 Embedding 接口）

### 5.2 回流功能清单
- **主流模型服务商一键预设**：设置页内置 10 组预设（DeepSeek、通义千问、智谱 GLM、豆包火山方舟、硅基流动、Kimi、OpenAI、Anthropic Claude、Google Gemini、本机 Ollama），选中自动填充地址、协议与推荐模型提示。
- **分场景默认模型与账户自主改密**：支持阅卷 / 试卷提取 / 辅助工具独立指定模型；新增 `PATCH /api/v2/me/password`（验证旧密码、递增 `auth_version` 吊销旧会话并刷新当前 Cookie）；管理员用户列表补充各账号批次/答卷/错题与 Token/估算费用概览。
- **多格式高效录入**：上传区支持 **`Ctrl+V` 剪贴板直接贴图**；`py-tools` 新增轻量零依赖 `/docx/extract`（`POST /api/v2/tools/parse-docx`），支持将 `.docx` 试卷或参考答案一键导入为结构化文本。
- **错题本闭环与练习卷打印导出**：支持「待攻克 / 已掌握」状态与统计、多选批量移专题/标掌握、变式题持久化，以及**错题练习卷导出与打印视图**（可切换「纯题留白版」与「含错解解析版」，利用 KaTeX + 矢量 SVG 实现印刷级排版，并支持导出 `.tex` / `.md`）。
- **批次学情可视化与 AI 讲评总结**：学情页新增分数段分布条形图、按题点击横向对比全班作答、一键生成与复制 **AI 全班讲评总结**（`POST /api/v2/batches/:id/summary`）。
- **首次引导**：新账号尚未配置模型时，工作台顶部呈现温和可关闭的直达设置引导横幅。
