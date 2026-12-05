# Orca 智能路由与执行会话细则

> 2026-12-02 用户定（PraiseZhu/ai-workspace#52）：派 Worker 和执行会话一律用 Cindy 智能路由（`praise-*`），同步脚本只把整套路由写入主控所在的 M3 MAX、M4 PRO（2026-12-03 用户定，PraiseZhu/ai-workspace#61）：Orca 派 Worker 的 `model_group` 只认本机路由；其他电脑本机不放副本，要用时在 Cindy 模型选择器「其他电脑」一栏选这两台的（同账号可远程用）。路由的唯一定义在 `Project ClaudeHome` 仓的 `sync/model-groups.routes.json`（候选模型、顺序、强度都在里面，本文件不复述）；任务类型怎么判 → `~/.claude/skills/orca-fanout/references/task-kinds.md`。

Worker 的四条硬约束及角色表见 `~/.claude/rules/orca-model-routing.md`。

1. **触发**：任何 `mcp__cindy_orca__create_worker` / `create_workers` 派工都适用，无需触发词；`send_to_session` 新建执行会话同样适用。

4. **用户点名第 0 优先**：用户点名路由 id 就用它；点名具体模型时改传 `agent` + `model`（同模型多来源带 `provider_id`）+ `effort`，不传 `model_group`。点名的模型 id 先用 `list_available_models` 核对。

5. **切换与停止**：路由按候选顺序自己选路，撞配额或故障时自动接替同一 Worker，主控不手动降级。`list_available_models` 的 `model_groups` 里找不到要用的 `praise-*` 路由，或派工报错 → 停下报告（路由 id、错误原文），不自找替代模型，也不改用子代理顶替。M3 MAX、M4 PRO 缺路由时在该电脑跑一次 `node sync/apply-model-groups.mjs` 补齐；其他电脑本来就没有，主控不开在那里。

6. **执行会话**：主控和执行会话开在 M3 MAX（满了分流 M4 PRO，见 `global-rules/fleet-topology.md`）。`send_to_session` 新建会话传 `model_group`，不与 `agent_kind`、`model`、`provider_id`、`provider_device_id` 同传。本机新建都支持。跨电脑（`device`）新建按目标电脑本机的路由定义选源，要目标电脑的 Cindy 支持（发起方版本旧也可能失败）、目标电脑本机有这条路由（M3 MAX、M4 PRO 有整套，`cindy-cloud` 只有 `praise-handtest`）；2026-12-05 实测 0.1.161 的 CindyCloud 成功，0.1.159 的 M3 MAX、0.1.160 的 M4 PRO 返回 `REMOTE_UNSUPPORTED`、不建任务。做不到时按路由定义里该路由的第一个候选显式传 `agent_kind`、`model`、`provider_id`、`provider_device_id`、`effort`，并在派发说明里写明；跨电脑新建只有 `acp` 引擎能传 `provider_id`（2026-12-05 实测 `codex` 返回 `INVALID_ARGS`），第一个候选不是 `acp` 时按候选顺序用第一个 `acp` 候选，或改在目标电脑本机新建。主控（lead）会话用 `praise-decide`（2026-12-05 用户定，PraiseZhu/ai-workspace#85）：只用用户自己订阅的 Opus 5.5 与 Gemini 4 Neon，不含 Cindy AI 和 Devin；BUILD 开 lead 时由脚本传（M3 MAX 不能带路由时 BUILD 改在本机 M4 PRO 新建），用户自己开主控会话时在 Cindy 模型选择器选「Decide」。

8. **改派工模型**：改 `sync/model-groups.routes.json`（走 PR；Cindy AI `xd` 来源只能是国模，`sync/apply-model-groups.test.mjs` 会拦），合入后由工作台同步管家经 `apply-harness-live.mjs` 分发（CindyCloud 只写 `praise-handtest`，其他无本机路由的电脑删掉旧副本）；要立即生效就在该电脑的 `Project ClaudeHome` 里跑 `node sync/apply-model-groups.mjs`。不在 Cindy 设置里手改 `praise-*` 路由，下一轮同步会被覆盖。「换审核」按时效判断：长期换就改路由定义，只换这一次就按第 4 条点名；分不清先问。「拉满」＝ max 还是 ultra，必须问。

9. **可见性**：派 worker 不询问、直接派；派发说明括号标注路由 id（如 `(praise-review)`），多 worker 贴紧凑台账。

11. **模型网关与执行机分离**（细则见 `global-rules/fleet-topology.md`）：路由候选已写明模型跑在哪台电脑的网关，派工时不另传网关位置。本机工作树审查、测试不传 `execution_device_id`；需要跨设备推进 PR 或跑跨平台测试时改用 `send_to_session` 或确定性测试脚本；`bwh-la` 不作执行机，不往其派工作树、重型构建、浏览器或非授权业务任务。

12. **门禁**：`~/.claude/scripts/hooks/orca-worker-model-gate.js` 在 `model_group`、`model`、`effort` 都没传时拦下派工，拦截原因列出可用的 `praise-*` 路由。

多 worker 并行、派工包模板、汇收纪律 → `orca-fanout/SKILL.md`。
