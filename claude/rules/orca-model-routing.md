# Orca 派工模型路由规则（入口）

> 本文件是压缩索引。细则全文（fail-closed 四类表、点名覆盖表、术语、GPT 通路表、`model-route` 用法、「换审核」辨析、权限细则）→ Read `~/.claude/skills/orca-fanout/references/routing-detail.md`（2026-11-15 起随 skill 三机同步）；任务类型与派工路径 → `~/.claude/skills/orca-fanout/references/task-kinds.md`。遇到下面没写到的情况、派工报错、或要改配置时必须先读它；两者冲突以 detail 为准。

## 硬约束

1. **触发**：任何 `mcp__cindy_orca__create_worker` / `create_workers` 派工都适用，无需触发词。
2. **先读配置**：派工前必须 `Read` `/Users/praise/AI-Agent/Claude/capabilities/source/skills/claude-active/orca-fanout/routing.json`，禁止凭记忆填。取 agent+model+effort+`agent_device_id`（有则带 `provider_id`），条目里的 `agent_device_id` 原样传给 create_worker；同模型多来源必须带 `provider_id`，否则静默落到 `xd`。
3. **role → 路由档**：developer→`execute`，reviewer→`review`，tester→`e2e`，合并不派 Orca（交合并伙伴或按全局规则「合并」处理，2026-11-18 用户定砍掉合并档），arbiter（裁决：修复会话与审查意见各执一词时的只读裁决 Worker）→`adjudicate`，同样按 lead agent 取 `adjudicate.when_lead.<agent>`，没有覆盖就取顶层。审核档按 **lead agent** 解析条件覆盖：lead 是 `claude-code` 且存在 `review.when_lead.claude-code` 时取该对象整套三元组和 fallbacks；lead 是 `codex` / 其他已知 agent 取顶层 `review`（若存在 `review.when_lead.<agent>` 则取该覆盖）。审查 Worker 的 harness 与 lead 不同（Claude lead→codex，Codex / Pi lead→pi；用户 2026-11-15 定）。不按作者换审查模型。无法确认 lead agent 就先问。禁止再按 lead 模型 `gpt-` 前缀切换。
4. **用户点名第 0 优先**：先按路由档取整套基线，再只覆盖用户点名的字段；`agent` 永不为空。点名路由档优先于 role 映射。点名的模型 id 先用 `list_available_models` 核对。
5. **降级与停止**：primary 报 `NO_PROVIDER_FOR_AGENT` / `PROVIDER_ROUTE_UNAVAILABLE` / `BUDGET_MODEL_REQUIRES_API_MODE` 时，按该档 `fallbacks` 顺序降级，并在派发说明里写明原因。配置读不到或畸形、fallbacks 用尽、未知错误、Orca 通道不可用 → fail-closed 停下报告（报告里写明路由档、已试候选、错误原文），不得自找替代，也不得改用子代理顶替。分类与解除方式见 detail。
6. **GPT 通路**：gpt 系主模型走 `provider_id=art-cindy`（裸 `gpt-*`），备选走 `xd`（`openai/gpt-*`）。`codex/` 前缀已退役、`chatgpt/` 前缀禁用。降级只换通路、不换代次；主备看 `provider_id`，不看 `tier`。GPT 系模型不配在 claude-code 上（用户 2026-11-15：Luna 在 Claude Code 上跑不了，model-route 会拒绝）。
7. **Worker 权限**：一律 `bypassPermissions`，禁止默认 `auto`。改默认必须 `start_team({ worker_permission_mode: "bypassPermissions" })` 显式传（已是 Lead 也要传）。
8. **歧义必问**：「拉满」＝ max 还是 ultra，必须问。「换审核」按时效语义判断：持久语义才改配置，一次性语义只覆盖本次，两种都没有就先问。改 routing.json 只能用 `model-route set …`，禁止手改 JSON。
9. **可见性**：派 worker 不询问、直接派；派发说明括号标注 `(model/effort)`，多 worker 贴紧凑台账。
10. **静默降档禁令**：没有 fallbacks 预授权、也没有用户本次点名，就不得换 model / agent / 路由档，不得调低 effort，不得改走 Orca 以外的通道。
11. **模型网关与执行机分离**（2026-11-22 用户定，细则见 `global-rules/fleet-topology.md`）：`agent_device_id` 选择模型网关：Claude（`MAX / PRO`）由 `Praise-Cloud` 主供，`bwh-la`（`Praise-Linux`）作 2 号兜底（并发 ≤5）；Devin 主备走 `Praise-Cloud` 与 `Praise-Playstation`；GPT 主走 `M4PRO` 的 `Art Cindy`。`execution_device_id` 选择工作树、文件与命令所在的执行机。本机工作树审查/测试不传 `execution_device_id`；需要跨设备推进 PR（如分流 `m3max`）或跑跨平台测试（`praise-cloud` / `praise-playstation`）时改用 `send_to_session` 或确定性测试脚本，`bwh-la` 不作执行机，不往其派工作树、重型构建、浏览器或非授权业务任务。

多 worker 并行、派工包模板、汇收纪律 → `orca-fanout/SKILL.md`。

**加载路径说明**：本文件位于 `~/.claude/rules/`，该目录下所有 `.md` 文件作为全局规则自动注入所有会话。
