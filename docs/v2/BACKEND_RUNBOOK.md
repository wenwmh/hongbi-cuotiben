# v2 后端运行与验证（历史归档）

> **文档状态**：历史归档（Superseded by v3）。当前 v3 启动、迁移与验证请以 [**`docs/v3/RUNBOOK.md`**](../v3/RUNBOOK.md) 为准。

## 启动

1. 使用 Node.js **≥ 22.19.0** 与锁定的 pnpm；运行 `pnpm install --frozen-lockfile`。复制 `.env.example` 到被忽略的 `.env`，使用不同的 PostgreSQL 密码、管理员密码和 32 字节 hex 加密密钥。严禁提交填好的文件。
2. `docker compose -f docker-compose.v2.yml up --build`，或在依赖就绪后运行 `pnpm db:migrate`、`pnpm dev:api`、`pnpm dev:worker`。Compose 使用 `PGHOST`、`PGPORT`、`PGUSER`、`PGPASSWORD`、`PGDATABASE`，不会将密码裸拼在 URI 中；非 Compose 部署也可用 `DATABASE_URL`。无可用管理员且未设置 `BOOTSTRAP_ADMIN_PASSWORD` 的启动会失败。
3. 迁移 `0000_v2`、`0001_review_feedback`、`0002_execution_safety`、`0003_provider_cooldown` 由 `hongbi_migrations` 串行防重；业务事务不使用全局锁。`0002` 会使旧的无版本会话失效、创建付费请求表及运行态提交/题目最新修订索引。
4. `/api/v2/health` 用于探活，`/api/v2/openapi.json` 提供 HTTP 契约。生产用 HTTPS、`COOKIE_SECURE=true`、明确的 `PUBLIC_ORIGIN`，不暴露 py-tools。本地 HTTPS 之外的模型地址仅允许可信管理员配置。运行镜像不带项目源码或开发依赖。

默认用私有本地目录存放资源。`STORAGE_S3_BUCKET` 可启用 S3，MinIO 等可配置 `STORAGE_S3_ENDPOINT`、`STORAGE_S3_PATH_STYLE=true`。API/Worker 须使用相同目录或 bucket/prefix、Redis DB。单个源文件上限 21 MB，整份提交的源文件、PDF 合并输入及 PDF 输出各限 32 MB（十进制）；超预算失败，不尝试返回原卷。导出重新构建页面，移除原 PDF 交互对象，在显示坐标绘制可提取的中文批注。

## 工作流、核对与计费

- 模板版本、评分规则与教师 `instructions` 在创建批次时锁定；Pi 只经 Phase B `get_question_rubric` 获得教师指令。ad-hoc 对齐可豁免的问题在 `waivableIssues` 返回。老师可提交旧格式 `waivedIssues: [{"issue":"题号不连续","reason":"…"}]`，或按 `discontinuous_numbering` + `group`（如 `1` 对应 `1(1), 1(3)`，`root` 对应主编号）、`non_numeric_label` + `questionId` 精确确认；仍须提供理由。硬校验不可豁免。标准和判分最多三位小数。
- Pi 1.5.2 使用 `noTools: 'builtin'`，保留九个业务工具。宿主记录真实发送的首图区域及已进入后续模型轮次的视觉工具图片，模型自报 `checked_pages` 不足以锁定空白。短公式题即使升级 Pi，也只有在实数定义域和表达式等价性同时得到校验时才自动给满分。Token 用量缺失/非法会标记为未知并停止继续付费；题目 deadline 在快通道与 Pi 间共用。
- 暂停、换代及失去租约停止**新**付费调用，不取消已发请求（单题 deadline 仍允许主动超时）。Redis 续租失败触发本地失租信号；数据库持久化执行者、租约代次和过期时间，只在过期后接管。新请求先写独立 `requestId`（`reserved`），即将交给传输时标记 `dispatched`；已确认发出前中止记 `cancelled_before_send`，可恢复待执行题目。无法确认的收费转人工且不自动重发。迟到证据仍保留在 `requests`/`traces`，不会覆盖人工改判。老师可查 `GET /api/v2/attempts/:id/paid-requests` 和 `/trace`。
- BullMQ 恢复以运行态索引分页，保留正常 waiting/active job。失败投递可升级一次持久化 `deliverySeq`（不改业务 `generation`），再耗尽进入 `failed`；老师可显式恢复。Redis SSE 只用于实时通知，重新连接先读数据库快照。
- API 和 Worker 按 Provider ID 共用 Redis 并发槽和 429 cooldown；保留完整 Retry-After。最终发送准入与冷却写入通过同 Provider 的 PostgreSQL 锁串行，锁不跨 HTTP 响应等待。Redis 不可用时不发起新调用。Redis cooldown 写入失败时抛错；PostgreSQL 的共享截止时间仍会阻断两侧新请求，故障进程也保留本地阻断。已发结果仍保存。
- 改密、禁用和角色变更同步升高 `authVersion`、清除旧会话。改判提交必须带最新 `reviewVersion` 作为 `expectedVersion`，冲突返回 409。待核对 PDF 显示原始分值 `暂计 earned/rawMax`，不会混用换算满分。预生成 PDF 失败可从导出接口重试。
- 错题提示 API 返回 `source: generated | rubric | fallback`；AI 只能选择预设启发策略，不能发布任意模型文本，输出仍检查参考答案泄漏。

## 合成回归验收

- `pnpm typecheck`、`pnpm build`、`pnpm test`、`cd services/py-tools && uv run pytest`。
- 用一次性 PostgreSQL **pgvector/pgvector:pg16**、Redis 7、真实 py-tools 提供 `TEST_DATABASE_URL`、`TEST_REDIS_URL`、`TEST_PY_URL`，并用相同 `DATABASE_URL` 连跑两次 `pnpm db:migrate`。无测试服务时对应集成覆盖会跳过或用替身。Pi 测试走实际 SDK、MCP 和合成 HTTP 模型端点，不依赖真实模型密钥。用完删除测试容器和进程。

## Eval-First 与真实样本验收

- 数据目录默认 `eval-data`；清单用 `dataset_kind: "real"` 明确标识真实脱敏数据。其余合成 smoke 用 `"synthetic"`。输出默认 `eval-runs`；`--output` 必须在仓库外或仓库根私有 `eval-runs/` 下，不得提交任何图片/报告/密钥。
- `pnpm eval --suite dev --data /private/golden --config /private/v0.json --output /private/reports`：`v0.json` 设置 `mode: "v1-baseline-v0"`、`pyUrl`、`baseUrl`（OpenAI 兼容 v1 路径）、`model`、`apiKeyEnv`、`inputCost`、`outputCost`。Runner 复用冻结在 `evals/v1-baseline/` 的 v1 定位、独立盲读、客观题比对及判分 Prompt/输出守卫；它是可重跑的对照适配器。仅合成数据允许 `synthetic: true` 访问本地 mock 端点，或用 `fixture` 指定 JSON 回放：`{submission_id: {"scan:1": {data,usage}, "read:题号":{data,usage}, "grade:题号":{data,usage}}}`（需要比对时加 `compare:题号`）。
- 以 `mode: "live"` 跑 v2；传 `--baseline /private/reports/<v0-run>/scorecard.json --strict-gate`。发布门槛按 [EVALS_SPEC.md](./EVALS_SPEC.md)，未测到分母不会当作通过。严格模式不通过时仍写报告并以 2 退出。只有真实 holdout（显式 `--suite holdout --allow-holdout`）可用于真实质量验收；合成样本只证实工具链工作。
- `mode: "predictions"` 可导入 `predictions.json`（非严格模式可导入旧裸预测数组，但其来源标记为未验证）。选配 `assetRoot` 将原图和裁切以安全相对 JPEG 路径回填报告。基线必须同 `dataset_fingerprint`、`split`、`metrics_version` 和题键集合；指纹覆盖选中 split 的真值、输入及教师标准/参考资产。含私密图片的输出不得分享至公共站点。
