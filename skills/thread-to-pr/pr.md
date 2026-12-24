# 提交段：本机模式与执行会话提交、开 PR 与跟进

Claude Code、Codex、Pi、Antigravity 和伙伴都可以讨论、调研、写方案、查重开单并回传链接。请求执行或直接开 PR 时先查根任务的 BUILD 章程和派发记录。普通会话把链接和已有授权交给 BUILD 后停止，开单不授予开工权限。只有 BUILD 已派的执行链可继续。

## 本机模式（本机对话里用户说「提交 pr」或「开 pr」）

本机请求先交 BUILD 查根任务归属。以下步骤仅供已派出的执行会话使用。
1. 仓库：按 `SKILL.md` 第 1 步的远端映射找仓库文件（`repos/cindy.md`、`repos/mivo-plugin.md` 或 `repos/cindy-mivo-plugin.md`）；不在表内，就按该仓自己的 AGENTS.md / PR 模板和用户全局的任务 issue 范式做，没有仓库文件里的专属步骤。
2. 改动必须在非 main 分支上；在 main 上就先 `git switch -c <slug>` 再继续。
3. 当前 worktree 没有完整 `.pr-prep/` 时，按 `SKILL.md` 准备段第 2、4、5、6 步补齐（需求来自本对话），任何一步不过就停下说明，不提交。
4. 然后从下面「通用步骤」第 1 节往下做。跟进任务的 `notify` 用 `{desktop:true, feishu:false}`。

## 执行会话模式（BUILD 分派到目标仓项目的执行会话）

Slack `@Cindy` 需求经线程会话转交 BUILD 后，由 BUILD 判断是否开 PR 并分派执行会话到目标仓项目；不再等用户在 Slack 线程里说「开 pr」。
1. 先按 `SKILL.md` 准备段第 1–6 步完成改动、验证与 `.pr-prep/`（若派工已明确来源链接，写进 issue 的背景/现场证据）。
2. 第 6 步齐全后直接从下面「通用步骤」第 1 节往下做。
3. 跟进任务的 `notify` 用 `{desktop:false, feishu:false}`；开出 PR、推进完成、卡住需拍板、PR 合并或关闭时，用 `send_to_session` 回报 BUILD 主会话，由 BUILD 统一回填原 Slack 线程。

## 通用步骤

进入本段前须满足准备段第 6 步的 `.pr-prep/` 齐全；不齐就先补齐再提交，不跳过门禁。
本段不再扩大范围、不加新功能。仓库差异（推到哪、开草稿还是正式、跟进到哪）以仓库文件为准。

脚本目录：`S=~/AI-Agent/Claude/capabilities/source/scripts`

## 1. 主干检查

`git fetch origin`。`origin/main` 比准备时新：`git rebase origin/main`，重跑受影响的验证。
- 冲突能按原意解决：解决后重验。
- 冲突需要取舍，或重验失败修不好：向用户（或 BUILD）说明卡在哪，停住，不提交。

## 2. 建 issue

用 `.pr-prep/issue.md` 在目标仓建 issue：`gh issue create -R <owner/repo> --title "$(cat <worktree 绝对路径>/.pr-prep/pr-title.txt)" --body-file <worktree 绝对路径>/.pr-prep/issue.md`。`--body-file` 写绝对路径的字面值：gh 正文守卫按会话目录解析相对路径，`cd` 进 worktree 后写相对路径会被拦。
把 `pr-body.md` 顶部两行的 `<待填>` 换成 `<owner/repo>#<号>`，然后跑：

```bash
bash "$S/check-pr-issue.sh" <owner/repo>#<号>
bash "$S/check-pr-body.sh" --stage open .pr-prep/pr-body.md <owner/repo>#<号>
```

两个都输出 ok 才继续；不过就按提示改 issue 或正文再跑。

## 3. 提交并推送

`git add` 本次改动的文件（不加 `.pr-prep/`），`git commit -F .pr-prep/commit-msg.txt`（仓库要求签名的加 `-s`），推送到仓库文件指定的远端。

## 4. 开 PR

按仓库文件开 PR（正式或草稿、base、head、要附的文件）。开好后向用户（或经 `send_to_session` 向 BUILD）汇报：PR 链接、issue 链接、本 PR 的 demo 页地址（如有），以及「开始跟进 CI 和审查，有结果第一时间通知」。

## 5. 挂跟进任务

跟进不设时间上限，靠绑定本会话的 Cindy 定时任务完成，不在这一轮里原地等。

1. 读 `scripts/pr-watch-check.mjs`，把开头三个占位换成真实值：`__REPO__`（如 `makecindy/cindy`）、`__PR__`（PR 号）、`__STATE__`（`<worktree 绝对路径>/.pr-prep/watch-state.json`）。
2. 用 Cindy 定时任务工具（`cindy_scheduler`）：
   - `schedule_create`：`name` = `PR 跟进 <owner/repo>#<号>`，`kind` = `cron`，`cronExpr` = `* * * * *`，`timezone` = `Asia/Shanghai`，`recurring` = true，`agentKind` = 当前引擎（如 `pi`），`useWorktree` = false，`notify` 按入口模式设置，`bindToCurrentSession` = true，`silentWhenIdle` = true，`prompt` = `thread-to-pr 跟进轮：按 pr.md 第 6 节处理 <owner/repo>#<号>`。不传 `workingDir`、`model`（沿用本会话）。
   - `schedule_set_pre_run_hook`：传刚建的 `scheduleId` 和改好的脚本全文（`script`）。看返回的自测结果：PR 无变化时应跳过（exit 2），首次运行应放行（exit 0）。不符合就修脚本再装。
3. 把 `scheduleId` 写进 `.pr-prep/watch-schedule.txt`。

完成标准：`schedule_get` 能查到该任务，状态 active，前置检查已挂上且自测通过。

## 6. 跟进轮（定时任务叫醒本会话时）

前置脚本只在 PR 有变化、或有未结束的检查/审查且已过 30 分钟时放行。被叫醒后：

1. `gh pr view <号> -R <owner/repo> --json state,mergeStateStatus,headRefOid,statusCheckRollup,reviews,comments,reviewDecision` 读现状。
2. 按情况处理：
   - CI 失败：读失败日志，修代码，本地重验，提交推送。
   - 审查（AI 或人）提出问题：核实真实性，按 P0–P3 定级；P0/P1/P2 修完重验后推送，P3 不改。
   - 和主干冲突：rebase 后重验再推。
   - 界面档真机项（样式档或交互档且有 `cindy-mac` / `cindy-windows` / `cindy-linux` 验收项）：在合并前按 `global-rules/real-device-check.md` 执行（出测试包 → 装到测试机 → 按清单只截插件区域并存界面结构 → 跑三层比对并随 PR 演示发布对照页）。本机模式没有「批准执行」授权：装包和操控测试机前先问用户当次确认，作为「需要拍板」通知；用户没确认就不装，该项标「人工手测」并附脱敏后的测试包 JSON。BUILD 分派的执行会话默认不得装包或操控测试机：只有派单明确带「批准执行」或覆盖该仓的看板常设授权时才装包、操控测试机；否则须经 BUILD 作为「需要拍板」请用户当次确认，未确认不装、不操控，该项标「人工手测」并附脱敏后的测试包 JSON。「证据：自动」且三层全过记为自动通过并附对照页地址，「请人看」和「证据：看画面」项把对照页地址（`.../real/index.html`、`.../real/result.json`）与脱敏后的 `test-pack.mjs` 输出 JSON（含 `name`、`package`、`sha256`）交给用户确认。
   - 仓库文件里写的其他跟进动作（如 cindy 的 Codex 重请）。
3. 决定要不要通知。只在下列时刻通知，每种情况对同一个提交只通知一次（记在 `.pr-prep/notified.json`）：
   - **推进完成**：完成条件见仓库文件；界面档真机项一并附上对照页地址与脱敏后的 `test-pack.mjs` 输出 JSON（含 `name`、`package`、`sha256`）。
   - **需要拍板**：修不好，或审查意见涉及取舍。写清卡在哪、有哪些选项。
   - **PR 已合并或已关闭**。
   要通知时：本机模式直接把通知内容作为这一轮的最终回复输出；BUILD 分派的执行会话用 `send_to_session` 发给 BUILD（由 BUILD 统一回填原线程）。不通知时调用 `schedule_silence_current_run`，最终回复只写一句内部进展。
4. 结束跟进：PR 已合并或已关闭（包括 Cindy 和 Mivo）。先通知，再用 `schedule_delete` 删掉 `watch-schedule.txt` 里的那条定时任务，装过测试包的按 `global-rules/real-device-check.md`「合并后卸载测试包」卸载测试版，并说明跟进已结束。

## 硬规则

- 不合并 PR，不 Approve，不改 PR 的 base，不 force push 到别人的分支。
- 跟进期间推送只推本 PR 的分支。
- 定时任务只删本 PR 自己建的那一条。
