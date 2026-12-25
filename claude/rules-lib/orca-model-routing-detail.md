# Orca 智能路由与执行会话细则

> 角色表与硬约束见 `rules/orca-model-routing.md`，路由定义见 `sync/model-groups.routes.json`，任务类型判定见 `~/.claude/skills/orca-fanout/references/task-kinds.md`。同步脚本只把整套路由写入主控所在的 M3 MAX、M4 PRO；Orca 派 Worker 的 `model_group` 只认本机路由，其他电脑在 Cindy 模型选择器「其他电脑」一栏选这两台的。

1. **触发**：任何 `mcp__cindy_orca__create_worker` / `create_workers` 派工都适用，无需触发词；`send_to_session` 新建执行会话同样适用。

4. **用户点名第 0 优先**：用户点名路由 id 就用它；点名具体模型时改传 `agent` + `model`（同模型多来源带 `provider_id`）+ `effort`，不传 `model_group`。点名的模型 id 先用 `list_available_models` 核对。

5. **切换与停止**：路由按候选顺序自己选路，撞配额或故障时自动接替同一 Worker，主控不手动降级。`list_available_models` 的 `model_groups` 里找不到要用的 `praise-*` 或 `video-*` 路由，或派工报错 → 停下报告（路由 id、错误原文），不自找替代模型，也不改用子代理顶替。M3 MAX、M4 PRO 缺路由时在该电脑跑一次 `node sync/apply-model-groups.mjs` 补齐；其他电脑本来就没有，主控不开在那里。

6. **执行会话**：主控和执行会话开在 M3 MAX（满了分流 M4 PRO，见 `global-rules/fleet-topology.md`）。`send_to_session` 新建会话传 `model_group`，不与 `agent_kind`、`model`、`provider_id`、`provider_device_id` 同传。本机新建都支持。跨电脑（`device`）新建按目标电脑本机的路由定义选源，要目标电脑的 Cindy 支持（发起方版本旧也可能失败）、目标电脑本机有这条路由（M3 MAX、M4 PRO 有整套，`SG-Cindy`（`cindy-sg-cindy`，走 `domesticOnly` 国模白名单）与 `SG-Google`（`praise-cloud-sg`）只放 `praise-handtest`）；2026-12-05 历史实测（原测于旧 CindyCloud，2026-12-15 离线退役后现已由 `SG-Cindy` 接替）0.1.161 成功，0.1.159 的 M3 MAX、0.1.160 的 M4 PRO 返回 `REMOTE_UNSUPPORTED`、不建任务。目标机不支持时停止并核查版本与实际来源，不自行改走直连。

8. **改派工模型**：「换审核」按时效判断——长期换走 PR 改 `sync/model-groups.routes.json`（合入同步后没手调过的电脑自动更新；手调过的保持不动并在同步报告告警，用 `node sync/apply-model-groups.mjs --dry-run` 检查），只换这一次就按第 4 条点名；分不清先问。「拉满」＝ max 还是 ultra，必须问。

9. **可见性**：派 worker 不询问、直接派；派发说明括号标注路由 id（如 `(praise-review)`），多 worker 贴紧凑台账。
