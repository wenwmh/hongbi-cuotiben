# 题迹（Tiji）v3

面向教师与教研管理者的 **AI 可核验整卷阅卷、高保真试卷数字化与错题管理桌面工作台**。

核心设计理念：**砍掉低效前置框题分割，整套答卷一次性交由原生 Pi SDK Agent 批改（按需局部高清放大 + SymPy 符号验算）；试卷提取独立解耦，自动重绘干净矢量配图（SVG / TikZ）并构建 `pgvector` 混合语义题库；人工 1 键改分、单题重批不锁整卷。**

---

## 核心特性

1. **整卷直批，拒绝前置画框**：
   - 上传学生整套答卷（PDF 或多张手机照片）自动合并为多页整卷并支持缩略图调页序，**≤ 8 页单窗一次读完，> 8 页 6 页滑窗（重叠 1 页）**；
   - 阅卷台首页支持**「1 步快速整卷直批」**，也可按班级名册批量上传（同名多页自动归组）。
2. **原生 Pi SDK 多协议 Agent 运行时（`packages/pi-grader`）**：
   - 基于 `@earendil-works/pi-coding-agent`（`createAgentSession`），支持 **OpenAI Completions、OpenAI Responses、Anthropic Messages、Google Generative AI** 四大协议与 **6 档推理强度（`off / minimal / low / medium / high / xhigh`）**；
   - 默认 **32K 输出上限（`32768`）**、动态回合与软上限优雅收口、SSE 实时推送工具进度；按需挂载 3 个无状态工具（`crop_and_zoom`、`verify_math`、`run_python_math`），通过 `submit_result` 宽容校验与自纠闭环。
3. **双栏秒改台与单题独立重批**：
   - 轻量原生高清阅读器（无 Konva，支持指针滚轮缩放、平移、旋转、对比度增强、纵坐标锚点）；
   - 1 键点击改判/改分即存，重批单题仅将该题置为 `regrading`，整卷保持 `done` 不锁其他题。
4. **独立高保真试卷 LaTeX 提取与 `pgvector` 混合检索**：
   - 空白试卷（+ 可选参考答案）独立提取为结构化 LaTeX，几何图/函数图由模型重绘为干净矢量 **SVG + TikZ**（前后端双重 XML 白名单清洗）；
   - 三栏 LaTeX 校对台，支持导出 `.tex` / `.md` / `.json`，基于 PostgreSQL 16 `pgvector` HNSW + RRF 混合检索实现题库查重与错题渐进归并。

---

## 权威文档

- **v3 架构、接口契约与后续路线图（唯一事实源）**：[`docs/v3/DESIGN_AND_SPEC.md`](./docs/v3/DESIGN_AND_SPEC.md)
- **v3 运行、迁移与验证手册**：[`docs/v3/RUNBOOK.md`](./docs/v3/RUNBOOK.md)
- **桌面端视觉与交互设计规范**：[`DESIGN.md`](./DESIGN.md)
- *历史演进归档（已由 v3 取代）*：`docs/v2/`

---

## 仓库结构

| 路径 | 职责 |
|---|---|
| `apps/api` | Fastify `/api/v2` HTTP + SSE 服务端（严格同源鉴权、`SameSite=Strict`、限流、PDF/CSV/ZIP 导出） |
| `apps/worker` | BullMQ + Redis 4 任务 Worker（整卷批改、单题重批、试卷提取、向量索引）与启动队列恢复 |
| `apps/web` | React + Vite + Tailwind 桌面端教师/管理员工作台（「纸墨编辑室」风格、KaTeX、安全 SVG 渲染） |
| `packages/schema` | 前后端共享 Zod 契约与题号规范化 |
| `packages/db` | PostgreSQL 16（`pgvector` HNSW）12 张核心表仓储、增量 SQL 迁移与内存测试仓储 |
| `packages/grading-core` | 安全/SSRF（`createSafeFetch`）、AES-256-GCM 密钥封装、本地/S3 存储、SVG 清洗、LaTeX 规范化与 RRF |
| `packages/grading-mcp` | 3 个无状态阅卷工具（`crop_and_zoom`、`verify_math`、`run_python_math`）与 MCP 适配 |
| `packages/pi-grader` | 原生 `@earendil-works/pi-coding-agent` 多模态批改与高保真试卷提取引擎 |
| `services/py-tools` | 轻量 Python FastAPI 服务（PyMuPDF 渲染与中文红笔批注导出、SymPy 实数域等价与受限沙箱） |
| `evals` | 离线评测工具与冻结 `v1-baseline/` 对比适配器 |

---

## 快速启动

环境要求：**Node.js ≥ 22.19.0**、`pnpm`、Python 3.12+（`uv`）、Docker（PostgreSQL 16 + `pgvector`、Redis 7）。

```bash
# 1. 安装依赖
pnpm install --frozen-lockfile

# 2. 复制环境变量模板并填入本机唯一密码/密钥（严禁提交 .env）
cp .env.example .env

# 3. 启动完整 v3 服务栈（Postgres 16 pgvector + Redis 7 + py-tools + migrate + API + Worker + Web）
docker compose -f docker-compose.v2.yml up -d --build
# 默认访问地址：http://localhost:8080（由 .env 中 WEB_PORT / PUBLIC_ORIGIN 控制）
```

### 常用开发与验证命令

```bash
# 类型检查 & 全量构建
pnpm typecheck
pnpm build

# 后端 + 前端单元测试（无外部依赖快速跑）
pnpm test

# Python 工具服务测试
(cd services/py-tools && uv run pytest)

# 本地分别启动后端 / Worker / 前端开发服务器
pnpm db:migrate
pnpm dev:api
pnpm dev:worker
pnpm dev:web

# 为未建索引的试卷题库与错题批量生成 1536 维 pgvector 向量
pnpm index:vectors
```

完整部署安全项、真实 PostgreSQL / Redis / PyMuPDF 集成测试与故障排查请见 [`docs/v3/RUNBOOK.md`](./docs/v3/RUNBOOK.md)。

---

## 下一轮迭代计划（Roadmap）

基于真实中学数学多页试卷的端到端实测，以下 4 项高杠杆能力已规划至下一轮迭代（详见 [`docs/v3/DESIGN_AND_SPEC.md#8-下一轮迭代计划next-iteration-roadmap`](./docs/v3/DESIGN_AND_SPEC.md#8-下一轮迭代计划next-iteration-roadmap)）：

- **可配置 Prompt 模板库**：支持在设置页查看/编辑/克隆批改与提取 Prompt，批次级一键选模板并叠加临时要求；
- **过程分结构化采分点（Rubric-First）**：为解答题拆解步骤采分点与 `step_scores` 明细，支持自由批改 1 键固化为本批标准答案；
- **两阶段「整卷统筹 + 大题高清并发精审」**：保留整卷上下文优势的同时，对解答题/作图题按单页 2400px 高清原图并发精审，并采用「先原样抄录手写过程，再逐行验错」降低漏检；
- **可选独立挑刺复核（Adversarial Re-Check）**：高风险大题/边界题由独立审稿 Agent 找茬，有分歧自动标黄推送人工拍板。
