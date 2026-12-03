# Orca 派工模型路由规则（智能路由）

> 2026-12-02 用户定（PraiseZhu/ai-workspace#52）：派 Worker 和执行会话一律用 Cindy 智能路由（`praise-*`），同步脚本只把整套路由写入主控所在的 M3 MAX、M4 PRO（2026-12-03 用户定，PraiseZhu/ai-workspace#61）：Orca 派 Worker 的 `model_group` 只认本机路由；其他电脑本机不放副本，要用时在 Cindy 模型选择器「其他电脑」一栏选这两台的（同账号可远程用）。路由的唯一定义在 `Project ClaudeHome` 仓的 `sync/model-groups.routes.json`（候选模型、顺序、强度都在里面，本文件不复述）；任务类型怎么判 → `~/.claude/skills/orca-fanout/references/task-kinds.md`。

## 硬约束

1. **触发**：任何 `mcp__cindy_orca__create_worker` / `create_workers` 派工都适用，无需触发词；`send_to_session` 新建执行会话同样适用。
2. **一律传 `model_group`**：每个 Worker 传 `model_group: "<路由 id>"`。宿主不允许它和 `agent`、`model`、`provider_id`、`agent_device_id`、`execution_device_id` 同传，这几项都不传；强度已写在路由里，不另传 `effort`（用户点名强度时除外）。
3. **角色 → 路由**：

   | 角色 / 任务 | 路由 id |
   |---|---|
   | developer：写界面或混合 | `praise-write-ui` |
   | developer：写逻辑 | `praise-write-logic` |
   | developer：小改动（单文件、几行、无新逻辑） | `praise-small-ui` / `praise-small-logic`（按界面 / 逻辑分） |
   | reviewer：日常审查 | `praise-review` |
   | reviewer：高风险审查（安全、权限、数据迁移、发布与合并流程、跨仓大改） | `praise-review-deep` |
   | tester：e2e | `praise-e2e` |
   | 电脑操控手测（Mac、Windows、Linux 三平台） | `praise-handtest`（同一块屏幕一次只派一个，限时 15 分钟，细则见 `global-rules/testing-standard.md`） |

   合并不派 Orca（交合并伙伴或按全局规则「合并」处理）。没有裁决档：修复会话与审查意见各执一词时由主控自己判，拿不准问 Jev。不按主控用的引擎、也不按作者换审查路由。
4. **用户点名第 0 优先**：用户点名路由 id 就用它；点名具体模型时改传 `agent` + `model`（同模型多来源带 `provider_id`）+ `effort`，不传 `model_group`。点名的模型 id 先用 `list_available_models` 核对。
5. **切换与停止**：路由按候选顺序自己选路，撞配额或故障时自动接替同一 Worker，主控不手动降级。`list_available_models` 的 `model_groups` 里找不到要用的 `praise-*` 路由，或派工报错 → 停下报告（路由 id、错误原文），不自找替代模型，也不改用子代理顶替。M3 MAX、M4 PRO 缺路由时在该电脑跑一次 `node sync/apply-model-groups.mjs` 补齐；其他电脑本来就没有，主控不开在那里。
6. **执行会话**：主控和执行会话开在 M3 MAX（满了分流 M4 PRO，见 `global-rules/fleet-topology.md`）。`send_to_session` 只有本机新建支持 `model_group`：本机新建时传 `model_group`；跨电脑新建带不了智能路由，按路由定义里该路由的第一个候选显式传 `agent_kind`、`model`、`provider_id`、`provider_device_id`、`effort`，并在派发说明里写明。
7. **Worker 权限**：一律 `bypassPermissions`，禁止默认 `auto`。改默认必须 `start_team({ worker_permission_mode: "bypassPermissions" })` 显式传（已是 Lead 也要传）。
8. **改派工模型**：改 `sync/model-groups.routes.json`（走 PR），合入后由工作台同步管家经 `apply-harness-live.mjs` 写到 M3 MAX、M4 PRO（CindyCloud 只写 `praise-handtest`，其他电脑删掉旧副本）；要立即生效就在该电脑的 `Project ClaudeHome` 里跑 `node sync/apply-model-groups.mjs`。不在 Cindy 设置里手改 `praise-*` 路由，下一轮同步会被覆盖。「换审核」按时效判断：长期换就改路由定义，只换这一次就按第 4 条点名；分不清先问。「拉满」＝ max 还是 ultra，必须问。
9. **可见性**：派 worker 不询问、直接派；派发说明括号标注路由 id（如 `(praise-review)`），多 worker 贴紧凑台账。
10. **静默降档禁令**：没有用户本次点名，就不得换路由、不得调低强度、不得改走 Orca 以外的通道。
11. **模型网关与执行机分离**（细则见 `global-rules/fleet-topology.md`）：路由候选已写明模型跑在哪台电脑的网关，派工时不另传网关位置。本机工作树审查、测试不传 `execution_device_id`；需要跨设备推进 PR 或跑跨平台测试时改用 `send_to_session` 或确定性测试脚本；`bwh-la` 不作执行机，不往其派工作树、重型构建、浏览器或非授权业务任务。
12. **门禁**：`~/.claude/scripts/hooks/orca-worker-model-gate.js` 在 `model_group`、`model`、`effort` 都没传时拦下派工，拦截原因列出可用的 `praise-*` 路由。

多 worker 并行、派工包模板、汇收纪律 → `orca-fanout/SKILL.md`。

**加载路径说明**：本文件位于 `~/.claude/rules/`，该目录下所有 `.md` 文件作为全局规则自动注入所有会话。
