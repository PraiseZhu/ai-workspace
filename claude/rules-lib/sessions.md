# 委派与独立会话

- 共享状态、连续决策和简单任务由当前 Agent 完成；独立任务确实受益时才委派。例外：Codex 会话按 `codex/codex-only.md`「Codex 执行习惯」里的「效率优先、主动并行」执行（2026-11-12 用户定）。委派写清输入、输出、范围和完成标准；视觉创作任务的转派写法见 `rules-lib/visual-creative.md`。独立只读查询可批量；写操作和有依赖的步骤不抢同一工作树。派发不等于完成，责任 Agent 按实际执行渠道核实结果后汇总。
- 通道按任务类型定，三种通道不互相代替；派这三类不再回来问用户（2026-10-28 用户定）。用户点名的模型优先。
- lead 盘点多个 issue、PR、会话的进展或完成度时，默认派子代理只读查，主线程只汇总（用户多次说「派 sub 查」）。
- 派给 Worker、子代理、执行会话的任务默认带这组禁做，除非任务本身就是它：不在主检出跑 `git clean`、`git reset --hard`、`git stash`、`git checkout -- .`；不删未入库文件（`.cindy-worktrees/`、`_tmp/` 曾被 `git clean -ffd` 误删）；只写分配给它的工作树和目标仓 `_tmp/`，不往 `/tmp` 写交付物；`kill`/`pkill` 只针对自己启动的进程。
- 额度用完或换网关时 lead 不换人（2026-11-01 用户在 3 个会话里纠正）：lead 继续当 lead，只把用不了的执行会话换成备选网关上的新会话，新会话确认接上进度后再归档旧执行会话。只有用户明确说「你来接替 lead」时，新会话才接任，确认接上后归档旧 lead。置顶的会话不归档。
- 异步回执：拿到成功回执才算派出或送达。给忙碌的会话发消息，回执是 queued 就已送达，不重发；要改内容用排队消息的 update 或 steer。
- Lead 模型路由见 `rules/orca-model-routing.md`；跨机派工及模型位置见 `global-rules/fleet-topology.md` 与 `rules-lib/orca-model-routing-detail.md`。
- 派执行会话或实机手测前，按 `rules-lib/env-pitfalls.md` 预检目标设备。

## 独立会话的命名、分栏与归档

凡是用 `send_to_session` 新建的独立会话（BUILD 开 lead、批准执行、`open-issue` §6、临时派一个会话推进某件事）都按这一套；Orca Worker 的标题由宿主生成，不在此列。

- **执行会话**：标题写 `#<PR号>-<人话任务名>丨<MMDD>`，例 `#1789-动画跑道与守护丨1104`。日期取派发当天（Asia/Shanghai），`丨` 前后不加空格，不写项目名。人话任务名是说清做什么的中文短名，不超过 14 个字，不抄 issue 标题里的 `[子1/3]`、`[回归]` 这类标签和括号补充。
- **执行会话（尚无 PR / 不开 PR）**：派发时还没有 PR 就先写 `<人话任务名>丨<MMDD>`，并在指令里写明：开出 PR 后马上用 cindy_helper 的 `set_current_session_title` 补上 `#<PR号>-`。接手已有 PR 的会话派发时就带 PR 号；不开 PR 的其他独立会话一直不带前缀。
- **lead 会话（2026-12-08 用户定）**：标题写 `lead-<总 issue 功能名>丨<MMDD>`，例 `lead-画布丢失彻底修复丨1208`。与执行会话用 `#<PR号>-` 区分：日期取开 lead 当天（Asia/Shanghai），`丨` 前后不加空格，不写项目名；功能名去掉 `[总]` 等标签，中文、不超过 14 个字。由 BUILD 用 `build-accept` 的 `start.mjs` 生成并在新建时传入；lead 开工时若自己标题不是 `lead-` 开头，用 cindy_helper 的 `set_current_session_title` 改成这个格式。**lead 自动置顶（2026-12-08 用户定）**：BUILD 新建 lead 后，调 `pin_sessions` 置顶并用 `get_task_digest` 回读 `pinned=true`（跨电脑传 `deviceId::sessionId`，本机传裸 `sessionId`、不拼本机 `deviceId::`）；换 lead 时先 `unpin_sessions` 旧 lead 再置顶新 lead；关总 issue 后先 `unpin_sessions` lead 再归档（否则归档流程会跳过置顶会话）。
- **自动新建的会话与 Worker 必须归到目标仓项目（2026-12-08 用户定）**：用户自己手动建的会话不动；任何 agent 自动新建的独立会话或 Orca Worker 一律归到目标仓在执行电脑上已登记且未隐藏的 Cindy 项目（先在目标电脑用 `list_projects` 查，没有或 `hidden:true` 就先 `create_project` 登记或恢复；项目置顶由用户在侧栏项目菜单操作，工具不能置顶）。
  - **独立会话（`send_to_session`）**：包括 BUILD 开 lead、批准执行的执行/接手/修复/同步解冲突/重派、`open-issue` §6 或任意 agent 临时新建的会话。新建时必须显式传 `project_path`（批准执行里 `brief` 不适用的场景走 `batch.mjs session-request`），建好后核对回执里的 `project_path` 与请求一致；缺失、为 `null` 或不符一律按派发失败处理（先归档再重派，会话建好后改不了所属项目）。
  - **Orca Worker（`create_worker` / `create_workers`）**：无论同电脑还是跨电脑（`execution_device_id`），也无论 lead 自己是否在项目里（含对话态 lead），建 Worker 时必须显式传 `working_dir` 为目标仓在 Worker 所在电脑上已登记的项目目录（或该项目目录内的 worktree；跨电脑先查 `list_projects({ device: execution_device_id })`），确保 Worker 归入 `workspaceKind="project"` 而非「对话」。
- 归档
  - **获取完整 ID。** 归档前先用 history 的 `list_sessions` 取完整 session id（跨电脑是 `deviceId::sessionId`），不要用截断的短 id 调 `archive_sessions`。
  - **保护条件。** 保留正在运行的会话、置顶会话、伙伴主会话和任何定时任务绑定的会话，包括已暂停任务的绑定会话。扫地僧始终保留用户自行开启的会话。被接替的旧会话按本文件开头的接力规则处理。
  - **有 PR 的派发会话。** 等该会话的 PR 全部合并或关闭后再归档。派发方验收通过也须等 PR 结束（2026-11-07 用户定）。PR 合并后，批准执行的 lead 按 `to_archive` 归档。扫地僧在 PR 全部结束且会话空闲满 10 分钟后，归档 lead 漏掉的会话和其他派发会话。任一 PR 还开着或状态读不到时，保留会话。扫地僧只从 `#<PR号>-` 开头的标题取 PR 号（`dispatched-sessions.mjs` 的 `toTitlePr`），`lead-` 标题不会被当成某个 PR 的执行会话；lead 会话按挂在会话上的子 PR 判归档，与其它有 PR 的派发会话同一套。
  - **批准执行 lead 收工先删本 run 定时任务（2026-12-07 用户定）。** 批准执行的 lead 在归档自己和派出的执行会话前，先按本 run 会话 ID 与 PR 链接清掉绑定的定时任务并回查为零（不删共用的「PR 推进 · 批准执行对账」与 BUILD 自己的任务；等待类一次性任务一律 `recurring: false`），具体步骤见 `approve-exec` 技能。
  - **不开 PR 的派发会话。** 派工消息必须写明「做完时，最后一条回复的最后一行单独写 `【已收尾】`」。执行会话把 `【已收尾】` 写成最后一条助手消息的最后一个非空行。扫地僧只认这一行的完整标记，且要求标记之后没有用户消息。中间行、引用和代码块里的标记一律无效。派发方读完回报即可归档。派发方漏掉时，扫地僧在标记有效且会话空闲满 10 分钟后归档。
  - **Orca Worker。** lead 复验通过或判定 Worker 无需继续执行后，立即调用 `archive_worker`。有 PR 的 Worker 须等 PR 全部结束，并遵守上面的 PR 状态保护条件。全部 Worker 做完后，lead 调用 `end_team`。跨电脑 Worker（`execution_device_id`）做完 `archive_worker` / `end_team` 后，远端电脑上的会话仍可能为 `active`，收工时须在 Worker 所在电脑上调 `archive_sessions`（传 `<execution_device_id>::<远端会话 id>`）归档，并回读确认 `status="archived"`。Cindy 归档 lead 时会连带归档它的 Worker。
- **扫地僧。** 全设备只有一个，跑在 `m4-pro` 上；定时会话归档、分支/工作树回收与磁盘阈值实现见工作台仓 `projects/Project ClaudeHome/tools/lethe/scripts/fleet-sweeper.mjs`、`merged-cleanup.mjs` 与 `capabilities/source/scripts/dispatched-sessions.mjs`。离线扫地僧只清本地。合并或收尾时自动删除同仓、非受保护且 SHA 与已合 PR head 一致的远端分支，平台已删则记「平台已删」。

## 创作交接

创作交接按事实区分「已生成、已自检、待用户确认、用户定稿」。回传版本、资产标识、替代关系。只有用户明确确认的版本才能标为定稿。新候选保留原定稿，收到旧回执时先核对版本。多图交付须执行 `explain` 第 4 节的多图检查。

独立单由 BUILD 直派一个执行会话。BUILD 在 direct 章程中把 `lead_session` 填为执行会话地址，`acceptor_session` 填为 BUILD 地址。执行会话自检、合并、按需部署并取证后交 BUILD 验收。总单仍由各自的 lead 推进，BUILD 验收总单。
