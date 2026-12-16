# Orca 派工模型路由细则

## 派工与回执

1. 按 [任务类型](task-kinds.md) 与 [Worker 路由表](../SKILL.md#模型路由) 确定 `model_group`。用 `list_available_models` 检查执行宿主的目录中确实有该路由。
2. 用 `start_team({ worker_permission_mode: "bypassPermissions" })` 确认 Worker 权限。单个 Worker 用 `create_worker`，同批两个及以上用 `create_workers`。`working_dir` 必须显式传目标仓在 Worker 所在电脑上已登记、未隐藏的 Cindy 项目目录（或该项目内的 worktree；先在该电脑用 `list_projects` 查，没有或 `hidden: true` 先 `create_project`），确保同电脑、跨电脑及对话态 lead 建出的 Worker 都归入目标仓项目（`workspaceKind="project"`），不落入「对话」。
3. 用 `model_group` 交给 Cindy 选路和切换。宿主当前的 Worker 接口要求模型组与 `agent`、`model`、`provider_id`、`agent_device_id` 互斥。`model_group` 可以和 `execution_device_id` 一起传，把 Worker 放到别的电脑：路由由成员所在电脑解析，那台电脑没有这条路由会报错，不回退。
4. 派工后检查回执。记录路由 id、实际模型、来源和已确认的任务位置。首条任务状态按工具回执记录，`unknown` 时先核对原投递。跨电脑 Worker（`execution_device_id`）收工做完 `archive_worker` / `end_team` 后，在 Worker 所在电脑上用 `archive_sessions` 归档其 `<execution_device_id>::<远端会话 id>`，并回读确认 `status="archived"`。

## 能力缺口与点名覆盖

- 查不到路由、权限模式不符或宿主不支持 `model_group` 时暂停派发，报出设备、请求路由和具体缺项。路由不可用时按原回执核对配置，路由内的备选由 Cindy 管理。
- 用户为本次派工明确指定路由 id 时，先在实时目录核对该路由。用户点名具体模型或来源时，核对实时目录中的 `agent`、`model`、`provider_id`、位置和支持的 `effort`，走宿主的精确参数入口。值不全或同名来源不唯一时先核实，保留用户指定的推理档。
- 遇到评审分歧由 lead 依据当前 head 和证据裁定。

## 修改持久配置

用户要求修改默认路线时，在 `PraiseZhu/ai-workspace` 的 `sync/model-groups.routes.json` 更新对应路由。核对模型、来源、位置和推理档，再按授权跑 `node sync/apply-model-groups.mjs --device <设备名> --dry-run`。预演通过后按部署权限应用，再读各目标设备的 `model_groups` 核对。临时点名只影响本次请求。
