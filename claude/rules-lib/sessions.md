# 委派与独立会话

- 共享状态、连续决策和简单任务由当前 Agent 完成；独立任务确实受益时才委派。例外：Codex 会话按 `codex-AGENTS.md` 第 8 条「效率优先、主动并行」执行（2026-11-12 用户定）。委派写清输入、输出、范围和完成标准。独立只读查询可批量；写操作和有依赖的步骤不抢同一工作树。派发不等于完成，责任 Agent 按实际执行渠道核实结果后汇总。
- 通道按任务类型定，三种通道不互相代替；派这三类不再回来问用户（2026-10-28 用户定）。用户点名的模型优先。
- lead 盘点多个 issue、PR、会话的进展或完成度时，默认派子代理只读查，主线程只汇总（用户多次说「派 sub 查」）。
- 派给 Worker、子代理、执行会话的任务默认带这组禁做，除非任务本身就是它：不在主检出跑 `git clean`、`git reset --hard`、`git stash`、`git checkout -- .`；不删未入库文件（`.cindy-worktrees/`、`_tmp/` 曾被 `git clean -ffd` 误删）；只写分配给它的工作树和目标仓 `_tmp/`，不往 `/tmp` 写交付物；`kill`/`pkill` 只针对自己启动的进程。
- 额度用完或换网关时 lead 不换人（2026-11-01 用户在 3 个会话里纠正）：lead 继续当 lead，只把用不了的执行会话换成备选网关上的新会话，新会话确认接上进度后再归档旧执行会话。只有用户明确说「你来接替 lead」时，新会话才接任，确认接上后归档旧 lead。置顶的会话不归档。
- 异步回执：拿到成功回执才算派出或送达。给忙碌的会话发消息，回执是 queued 就已送达，不重发；要改内容用排队消息的 update 或 steer。
- Lead 模型用智能路由 `praise-decide`（2026-12-05 用户定，PraiseZhu/ai-workspace#85；旧的模型组「Lead Agent」不再是 lead 模型来源）。跨机派工及模型位置先查 `global-rules/fleet-topology.md` 与 `rules-lib/orca-model-routing-detail.md`。
- 派执行会话或实机手测前，按 `rules-lib/env-pitfalls.md` 预检目标设备。

## 独立会话的命名、分栏与归档

凡是用 `send_to_session` 新建的独立会话（批准执行、`open-issue` §6、临时派一个会话推进某件事）都按这一套；Orca Worker 的标题由宿主生成，不在此列。

- 标题写 `#<PR号>-<人话任务名>丨<MMDD>`，例 `#1789-动画跑道与守护丨1104`。日期取派发当天（Asia/Shanghai），`丨` 前后不加空格，不写项目名。人话任务名是说清做什么的中文短名，不超过 14 个字，不抄 issue 标题里的 `[子1/3]`、`[回归]` 这类标签和括号补充。
- 派发时还没有 PR 就先写 `<人话任务名>丨<MMDD>`，并在指令里写明：开出 PR 后马上用 cindy_helper 的 `set_current_session_title` 补上 `#<PR号>-`。接手已有 PR 的会话派发时就带 PR 号；不开 PR 的任务一直不带前缀。
- 显式传 `project_path`，取目标仓主目录对应的 Cindy 项目，让会话进这个项目的分栏。先 `list_projects` 查，没有或 `hidden:true` 就先 `create_project` 登记或恢复。项目置顶由用户在侧栏项目菜单操作，工具不能置顶。
- 归档：PR 合并前不归档派出的会话，派发方验收通过也不归档（2026-11-07 用户定）。PR 合并后，批准执行的 lead 按 `to_archive` 归档；漏掉的和其他派发会话由扫地僧归档（Cindy 连带归档它的 worker）。被接替的旧会话按本文件开头的接力规则处理。
- 扫地僧：全设备只有一个，跑在 `m4-pro` 上，经 SSH 清理每台电脑的会话、分支和工作树，只在 PR 合并后清；其他电脑不再各跑一份（2026-12-03 用户定）。往 `m3max` 派活前仍先看剩余磁盘，低于 `50 GB` 时先回收已合并的工作树。PR 已合并：会话归档，本地分支和工作树存证后全部清掉，未提交内容也清；远端分支不在清理范围，要删按「删除远程分支」的授权单独处理。PR 还开着、正在运行、置顶的不动。工具：`capabilities/source/tools/worktree-patrol/scripts/fleet-sweeper.mjs`（全设备入口）、`merged-cleanup.mjs`（同目录）、`capabilities/source/scripts/dispatched-sessions.mjs`。
