# 题迹（Tiji）

面向教师与教研管理者的 **AI 可核验阅卷与错题管理工作台**（v2 架构）。

核心设计理念：**确定性工作流代码固化 + 受控 Pi SDK 智能节点（Blind-Read Tool Gate + Grading MCP） + 轻量 SymPy/PyMuPDF 工具服务 + Eval-First 基线驱动**。

---

## 权威文档

- **视觉与交互设计规范**：[`DESIGN.md`](./DESIGN.md)
- **前端产品与工程规范**：[`docs/v2/FRONTEND_SPEC.md`](./docs/v2/FRONTEND_SPEC.md)
- **后端与总架构规范**：[`docs/v2/ARCHITECTURE.md`](./docs/v2/ARCHITECTURE.md)
- **Pi SDK 与 Grading MCP 规范**：[`docs/v2/PI_AGENT_AND_MCP_SPEC.md`](./docs/v2/PI_AGENT_AND_MCP_SPEC.md)
- **评测基线规范（Evals）**：[`docs/v2/EVALS_SPEC.md`](./docs/v2/EVALS_SPEC.md)
- **后端运行与验证手册**：[`docs/v2/BACKEND_RUNBOOK.md`](./docs/v2/BACKEND_RUNBOOK.md)

---

## 仓库结构

| 路径 | 职责 |
|---|---|
| `apps/api` | Fastify `/api/v2` HTTP + SSE + OpenAPI 服务端 |
| `apps/worker` | BullMQ + Redis 确定性 5 阶段阅卷工作流 Worker |
| `apps/web` | （规划中，见 `FRONTEND_SPEC.md`）桌面端教师与管理员工作台 |
| `packages/schema` | 前后端与内部共享 Zod 契约 |
| `packages/db` | Drizzle ORM + PostgreSQL 16（`pgvector`）+ SQL 迁移与内存仓储 |
| `packages/grading-core` | 安全/SSRF、对象存储（本地/S3）、三级路由、盲读门控与分值汇总 |
| `packages/grading-mcp` | Grading MCP Server（主动视觉裁切/增强/对比 + SymPy 代理） |
| `packages/pi-grader` | `@earendil-works/pi-coding-agent`（Pi SDK）受控阅卷执行节点 |
| `services/py-tools` | 轻量 Python 服务（SymPy 实数域等价与沙箱、PyMuPDF 渲染/中文批注导出、Pillow 图像增强） |
| `evals` | 离线评测框架（L1–L5 指标、冻结 `v1-baseline/` 对照适配器、HTML Bad-Case 报告与严格闸门） |

---

## 快速启动与验证

环境要求：**Node.js ≥ 22.19.0**、`pnpm`、Python 3.12+（`uv`）、Docker（PostgreSQL 16 + `pgvector`、Redis 7）。

```bash
# 安装依赖
pnpm install --frozen-lockfile

# 复制环境变量模板（严禁提交 .env 或真实密钥）
cp .env.example .env

# 启动完整后端服务栈
docker compose -f docker-compose.v2.yml up -d --build

# 类型检查、构建与测试
pnpm typecheck
pnpm build
pnpm test
(cd services/py-tools && uv run pytest)
```

详细运维语义、数据库迁移、真实集成测试和离线 Evals 用法见 [`docs/v2/BACKEND_RUNBOOK.md`](./docs/v2/BACKEND_RUNBOOK.md)。
