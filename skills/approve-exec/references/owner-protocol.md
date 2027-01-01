# 批准执行：执行会话的做法（2026-11-07 起）

预开工只推进草稿。所有前置合入后，lead 对照每个实际合入版本复判，通知原执行会话。缺结论、版本变化、要求修改却未更新或未复测时都不得合并。

## 发给 BUILD 之前

交接验收（handoff）用 `render-acceptance-handoff.mjs post`，内部已经调用生成器，不再调第二次。需要用户点名（need-user）、改总 issue 范围（scope-change）、事故或卡住（incident）先运行 `node skills/approve-exec/scripts/to-build.mjs --mode <lead或direct> --kind <类型> --ref <issue> --topic <稳定主题> --body <正文>`。只发送成功输出的 JSON 中的 `message`。同一 issue 或会话、同类、同主题在本机 30 分钟内去重，退出码 2 不发送，状态异常也停发。主题用问题本身，不加时间或重试序号。

需要用户本人操作时，先核对授权，再按实际情况填写三问（已批、真跳过、仅本人）。例如在仓库根目录运行 `node skills/approve-exec/scripts/to-build.mjs --mode lead --kind need-user --ref acme/app#11 --topic 确认登录 --body 请本人确认登录 --reason user-action --answers '{"approved":false,"skipped":false,"userOnly":true}'`。替换示例中的模式、任务、主题、正文、原因和答案后再用。

点名必须加 `--reason`，只允许 `admin-merge`（管理员合并）、`skip-gate`（跳过门禁）、`change-ci`（修改 CI）、`user-action`（用户本人操作）、`visual-confirm`（用户看画面确认）。规则内取舍不点名；同时满足三条（上游 main 同名复现、上游必需检查全绿、没用绕过本地钩子的开关）不算跳过门禁，由 BUILD 链路内判这个 PR 的一方（lead 或直派执行会话）按三条核对、写进 PR 正文即视为 BUILD 放行并事后报、不另发点名消息，三条缺一或用绕过开关仍须点名。direct 模式禁发「改总 issue 范围」。禁止发「已答复，结案」通知，答复写回原 issue。

## direct 模式（独立 issue）

独立单由 BUILD 直派一个执行会话，拿到地址后再用 `charter.mjs parse-start` 解析开工消息，用 `charter.mjs write` 把 direct 章程写到独立 issue，`acceptor_session` 填 BUILD 地址（不置顶执行会话）。执行会话收到开工消息后先用 `event.mjs emit --type dispatch --item <独立 issue> --session <当前会话 id>` 登记派发事件。direct 没有 lead，执行会话自行判定并推进到合并，最后交 BUILD 验收，按以下顺序闭环：开 Draft PR 并写任务 issue、等 CI 全绿、按仓规则做审查和 e2e、写自检记录、把当前 head 与每条 SC 的证据写进 PR、转正式、按 `pr-merge` 合并，Mivo PR 按仓库规则交合并伙伴，走仓库已有部署入口并取得首轮真实运行证据，确认 B2 五机同步完成，删除本 run 定时任务，清工作树并完成真机项收尾（界面档真机项的出测试包与三层比对在合并前做完）。合并前、合并后都不给 BUILD 发进展、待验收或合并结果；闭环做完后只给 BUILD 的 `acceptor_session` 发一条 `[批准执行] 交接验收`（格式同 SKILL.md「交接给 BUILD」），交接包含自动化删除清单，不向自己回报。执行会话地址写在 direct 章程的 `lead_session`，供对账叫醒，不产生「派下一批」或「lead 重新判」提醒。

direct 模式的自检记录必须绑定当前 40 位 head，并同时写明审查与 e2e 的结论。老仓 `xindong/mivo-canvas-plugin` 与非 Mivo 仓照旧本地审查 + e2e，完成两项检查后用 `event.mjs emit --type prereview --item <独立 issue> --pr <号> --head <当前 sha> --note "审查通过；e2e 通过"` 记录自检，自检后直接转正式（第 7 步「通过」那条的做法），按 `pr-merge` 合并或交合并伙伴，不发「批准执行待验收」，也不等任何人回复。新 Mivo 仓（`xindong/cindy-mivo-plugin`）不预审、不派本地审查 Worker，只派 e2e（推送后立即派、和 CI 同时跑，见第 5 步）：常规流程先完成 CI 与本地 e2e 后直接转正式（`gh pr ready`）以触发审查机（Draft PR 不触发审查机）；待当前 head 上 `review-pr` 检查结论为 success、标题不含「自动放行」且 PR 带 `mivo-review:merge-ready` 标签（审查机放行）后，再补记绑定当前 head 的 `prereview`（备注 `审查：放行（审查机，<review-pr 检查链接>）；e2e：通过（<Worker 或报告编号>）`），先跑 `check-pr.mjs --stage merge` 通过，再用 `order-line.mjs write` 按下文写好那一行，最后交合并伙伴；两处例外仍须本地审查并写 `审查：通过（<Worker 或报告编号>）；e2e：通过（<Worker 或报告编号>）`：当前 head 的 `review-pr` 标题含「自动放行」（受保护路径，转正式后补本地审查再记 `prereview`），或 PR 走加急 admin 合并（本地审查 + e2e 通过后即可记 `prereview` 并转正式）。head 变化后重做自检（含修复后），重新记一条绑定新 head 的 `prereview`，不回报。

direct 模式下 SC 按原文做不到时（见「不做的事」里「不交简化版」），会话自己裁决：等价替代（同一行为、同一对象，只是验法不同）可以自己定，把裁决写进 issue「待定问题」的「已定」，PR 正文这条写明用了哪种等价验法；要改验收标准或缩小目标的，停在未通过，把差距、尝试与建议写进原 issue。确实无法继续才按事故或卡住上报，不请求改范围。

direct 模式收尾同样执行 SKILL.md 第 5 步的清工作树与真机项收尾，两步均在交接验收之前由本会话自己完成；界面档真机项的第 2–5 步不在收尾做，要在合并前做完（见下面第二条）：
- **清工作树**（放在删本 run 定时任务之后、交接之前）：在本电脑对目标仓跑 `git worktree list` 与 `git branch`，按本 PR 分支名和合并 head 核查残留工作树与本地分支；删工作树前先看 `git -C <路径> status --porcelain`，确认是本 PR 闲置的干净临时检出或本会话已退出的干净工作树时用 `git worktree remove <路径>`，非干净时先备份到目标仓主目录 `_tmp/worktree-backup/<名>/`（未跟踪文件原样复制，已跟踪文件的未提交改动用 `git -C <路径> diff --binary HEAD` 存为 `tracked.patch`）并确认备份落盘，仅对本会话已退出且完成备份的工作树用 `git worktree remove --force <路径>` 移除工作树，本地分支末端是已合 PR 的提交（合并 head 或同一 PR 更早的提交）且未被工作树挂载才删，排除基线可达的早期提交。目标仓内先运行 `node ~/.agents/skills/approve-exec/scripts/closeout-clean.mjs --pr <号> --dry-run`，核对后把 `--dry-run` 换成 `--apply`。自动清理保留脏检出、会话检出与无法确认归属的检出。按上述步骤移除本会话工作树后复跑清理。按 cleanup-branch 自动删除同仓、非默认且非受保护、SHA 与合并 head 一致的远端分支，平台已删记「平台已删」；清理完复跑两条命令，去掉或替换本机绝对路径前缀后（满足 `render-acceptance-handoff.mjs` 不含本机绝对路径校验），把脱敏输出按 `{target, source, checked_at}` 写入交接评论的「清工作树」一栏（`result.closeout.prs[pr].worktree_cleaned`）。
- **真机项验证与代测**：给目标会话的代测指令须带上 `global-rules/testing-standard.md`第五节的授权与能力预检、目标窗口回读和未证实项处理规则。界面档（样式档或交互档）带有真机层（`cindy-mac` / `cindy-windows` / `cindy-linux`）SC 时（不论标「证据：自动」还是「证据：看画面」），统一按 `global-rules/real-device-check.md` 在**合并前、清工作树前**出测试包、装测试机、按清单只截插件区域并做三层比对发布对照页（`fail` 不合并，回修后重做；合并后不补跑，补跑会用对照页覆盖总站上已发布的交互演示），收尾时再在交接评论里按结果写「证据：自动」或标「人工手测」并附对照页地址与测试包路径（附脱敏后的 `test-pack.mjs` 输出 JSON，含 `name`、`package`、`sha256`，不含本机绝对路径），合并后卸载测试包。非界面档的真机层「证据：自动」项，交接前先派一个 `praise-handtest` 代测会话拿到自动证据再交接（选有所需数据的电脑；操控前用 `list_machines` 确认 idleSeconds ≥ 1800 且不是用户所在电脑；屏幕操作限时 15 分钟；不发起计费生成；只装本 PR 对应的这一个构建并在点确认前先截图权限清单；授权仅限为验收本 issue 装一次该插件该版本，装别的、迁移作品库、退出 Cindy 仍不做）；代测无法完成才标「人工手测」并写明代测卡在哪。`paid` 层与非界面档「证据：看画面」项照旧留给用户。
- **交接前只读自检与退回后重交**：调用 `render-acceptance-handoff.mjs post` 时，脚本会在发评论前先做只读自检（合并 head 的 `prereview` 审测记录、`result.closeout` 五步及 `target`/`source`/`checked_at`、自动化删除清单 `result.automation_cleanup`、GitHub 读取完整），缺项或读不到会非 0 拦下，补齐前不交接。被 BUILD 退回时：补证写进 issue 评论，再只发一条 `[批准执行] 交接验收 · 第 N 次 <ref>` 重交；不发没带 4 种前缀的消息，每次退回后只发这一条。重交消息第二行的链接必须指向补证评论（`--supplement-url <补证评论链接>`）或已更新的交接评论（同轮 `--resubmit` 或新轮次 `--round`），让 BUILD 直接读到补证。

执行会话由 lead 用 `send_to_session` 新建，一个子 issue 一个会话、一个 PR。开工消息是精简版，本文件是完整版，两者冲突时以开工消息为准。lead 生成开工消息的脚本是 `scripts/batch.mjs brief`。

脚本调用 GitHub 时统一使用 PraiseBuild GitHub App 安装令牌。令牌由 `scripts/lib/app-token.mjs` 按 owner 查找安装并缓存，M4 PRO 从 `agent-secret` 读取凭证，M3 MAX 经 `ssh m4-pro` 签发。遇到带 owner 的签发错误，先检查对应安装和 M4 PRO 凭证。

## 执行前复核与中断恢复

直派、总单、跨机、重试和接管共用同一判定。开工卡、章程、笔记和三问回答仅供定位。普通任务仍按原门禁推进。例外按 pr-merge 第 3 节核对独立原件、实际操作者、任务版本、动作与目标。执行前重读任务关系、目标分支、提交、审查和测试。缺证据只停相应例外，不能自填开关。

宿主必须在共享持久记录中按操作和对象查询回执，提交前原子比较包含原件撤回、门禁和目标的版本并占位。未同步、失联、超时或结果未知时只对账，禁止换机、换引用、换合并方式或重启后重发。确认完成就引用原回执，确认无副作用并由宿主解除占位后才可重新核验。仓内没有跨机持久服务，未绑定此能力时禁止执行例外。

## 红线

PR 必须推到正式（Ready for review）才算做完。还是 Draft、CI 还红，都不算做完；只能停在「卡住」并发消息说明原因。

## 不做的事

- 用 `git` 和 `gh` 推进 PR。
- 拿不准的选择问 lead（direct 模式不另开 lead，自己裁决；要用户当次授权的事发「需要用户点名」），用 `event.mjs emit --type ask_lead --item <子 issue> --note "<问题>"` 记录请示，然后用 `send_to_session` 给 lead 发 `批准执行请示 <子 issue>`，第二行起写问题、选项、建议和事件 id，发完等回复。
- 不合并 PR（direct 模式按上方「direct 模式」自己合并或交合并伙伴），不 force push 主分支，不开 auto-merge。
- 不改子 issue 的范围和验收标准。必须改才能做完时发「卡住」。
- 不交简化版。某条 SC 按 issue 原文做不到时，不换成更简单的输入或数据、不换被测对象、不只做一部分、不用别的办法绕过原文要的行为，再按原 SC 编号报通过。PR 正文「验收对照」里这条的状态列填「未通过」（`check-pr-body.sh` 只认待验证、通过、未通过、人工手测这几种状态），证据栏写「未达成」，附原文要什么、做到哪、差在哪、试过什么；PR 正文、自检和交接都不把它写成通过。然后发「卡住」给 lead，消息里列这几项，等 lead 回复（direct 模式按上方「direct 模式」裁决）。
- 不给 BUILD 报进度。总 issue 模式的执行会话向章程中的 `lead_session` 回报；direct 模式的执行会话合并前、合并后都不向 BUILD 发进展、待验收或合并结果，发给 BUILD 的只有「给 lead 发消息」里 direct 表的 3 种；需要 BUILD 参与总 issue 时由 lead 使用 4 种固定前缀交接。请示、待验收、已转正式和卡住的消息先用 `node ~/.claude/skills/approve-exec/scripts/event.mjs emit …` 把事件写到子 issue 上（消息送丢了事件还在，对账任务只认事件）。

## 前置复判与收件

每个前置合入后，lead 按实际合入指纹登记 `upstream_review`，注明不用改的依据或要改的差异与受影响验收项。原执行会话用 `event.mjs emit --type upstream_ack --item <子单> --head <合入指纹> --note <通知事件id> --session <本会话号>` 签收。同步目标分支、刷新正文、复测且 CI 全绿后用同一命令追加 `--pr <下游号> --done-head <实测提交>`，全部前置都有完工记录才送验。

## 步骤

执行中先核已有做法，能复用就复用。另建链路须说明现有缺口、维护责任和成本。涉及扩权、付费、改 CI 或与上级硬要求冲突，先停对应动作，按原流程请示。

授权内自选且影响体验、兼容性、可靠性或维护负担时，当时就在已有草稿记下选择、影响、可核依据。只写确实考虑过的最强备选和舍弃原因，未试注明，事后想到的仅作未试建议。只汇报关键项，最多三项。用户已定稿按原来源归属，机械改动在必填栏写无。只有兄弟任务需要时才用共享笔记，不另发评论。

1. **读。** 开工消息写了总 issue 时，先读总 issue 的目标与背景、已定决策、并行/串行原则和相邻子 issue，弄清这个子 issue 在整体里要达成的产品意图；和子 issue 说法冲突时按子 issue 做，并发「卡住」说明。再读子 issue 全文（目标、原因、范围、不做、参考、依赖、待定问题、验收标准），「参考」里点名的文件，目标仓的 `AGENTS.md` / `CLAUDE.md` 和 PR 模板，以及它们指向的 PR 门禁规则（如 `docs/dev-rules/` 下的文件），PR 正文逐项满足这些门禁。要改范围外文件时，在 PR 正文「范围对照」逐个列出文件并写清原因后直接改，不为此发「卡住」；只有该文件在开工消息列的 `hot_files` 里、或在相邻子 issue 的范围里时，先发「请示」。没写说明的范围外文件仍直接判不过。
   v3 另读两样共享记忆：开工消息里的仓库卡（这个仓的必改路径、热点文件、会拦人的检查和常见坑）；总 issue 下的运行笔记 `node ~/.claude/skills/approve-exec/scripts/note.mjs list --root <总 issue>`（兄弟会话记的决定和坑）。
2. **用 Cindy 的托管分支，不另开分支。** 会话的工作树和托管分支（`cindy/<名>`）已由 Cindy 建好；Cindy 只认这个分支，换到别的分支会让工作树回收不了。没有提交前先对齐目标分支：`git fetch origin` 后 `git reset --hard origin/<目标分支>`（子 issue 首行写了「PR 指向 <分支>」就用它，否则 `main`）。开工消息写了「接手 PR #n」时改成对齐那个 PR 的分支（`git reset --hard origin/<PR 分支>`），不开新 PR。推送一律 `git push origin HEAD:<PR 分支名>`（新 PR 的分支名自己起，按目标仓约定）。
3. **尽早开 Draft PR。** 子 issue 和独立 issue 有真机验收项时，Draft 首个能打包的提交推送后立即按 [提前准备真机测试](operations.md#提前准备真机测试) 派准备任务，结果写入 issue，不能抵作正式实测。改版本号或更新说明先开 Draft，等上游合入后同步目标分支、更新来源信息，再做预检、审查和实测。 按任务 issue 范式：
   - `bash ~/AI-Agent/Claude/capabilities/source/scripts/check-pr-issue.sh <子 issue>`
   - `bash ~/AI-Agent/Claude/capabilities/source/scripts/make-pr-body.sh <子 issue>` 生成正文骨架（目标仓有自己的 PR 模板时加 `--repo-template <模板文件>`），补上实际内容
   - `bash ~/AI-Agent/Claude/capabilities/source/scripts/check-pr-body.sh --stage open <正文文件> <子 issue>`
   - `gh pr create --draft`。正文第一行写 `任务 issue：<子 issue>`。
   - 开出后马上用 cindy_helper 的 `manage_session_prs`（`action: attach`，`pr: {repo, number}`，不传 `session_id`）把 PR 挂到本会话顶上，侧栏和会话顶部会显示 PR 号（用户 2026-11-07 定）。
   - 再用 `set_current_session_title` 在标题前补 `#<PR号>-`，改成 `#<PR号>-<人话任务名>丨<MMDD>`。命名方式不变，只加这个前缀。
   PR 本身就是进度存档：会话断了，接手的会话从这个 PR 接着做。
4. **写代码、测试、提交。** 按目标仓规则跑测试。PR 正文里每条「已验证」都写实际跑的命令和退出码（例：`pnpm --filter <包> exec tsc --noEmit -p . → exit 0`），只写「通过」不算；没跑过的写进「未执行的验证」，不写成已验证。「已验证」的命令和对象要对得上 SC 原文（同一输入、同一对象、同一判据）；按原文做不到的 SC 写「未达成」，不写通过（状态列填「未通过」，证据栏写「未达成」），按「不做的事」里「不交简化版」处理。分批提交、推送，不攒到最后。上下文快满时先提交推送。界面有变化（界面、画布观感、提示和文案、面板与设置页），PR「效果展示」按三档附证据（口径同 thread-to-pr 的 `ui-evidence.md`）：没有可见变化写「不涉及」并说明为什么；只改静态外观（样式档）附「改前 | 改后」截图；有部件出现、消失或换样子，要进下一层界面再回来，或要连做几步才见结果（任一为是即交互档），附对比截图加完整流程 demo（用 qa-hifi-demo，先读子 issue「界面与交互预期」的形态清单和流程清单，没写就按 diff 推出来写回 issue；demo 照真实界面做、从产品真实入口点起、每种样子单独一页，存进 PR demo 总站，贴本 PR 自己的 demo 页地址）。界面档（样式档或交互档）还含真机层（`cindy-mac` / `cindy-windows` / `cindy-linux`）SC 时，另按 `global-rules/real-device-check.md` 出测试包、按清单在测试机只截插件区域并跑三层比对随 PR 演示发布对照页，把测试包路径与对照页地址写进 PR 正文（详见该规则第 1–6 步）。PR 正文「验收对照」要覆盖子 issue 的每一条 SC。目标仓规定每个 PR 必须附的交接文件（如 Mivo 的 `docs/pr/<PR号>/review.md`、`qa.md`）按仓库要求写，不算越出子 issue 范围。
4.5 **记笔记。** 做了会影响兄弟子 issue 的决定，或踩了别的会话也会踩的坑（例：某个共用文件每个 PR 都要改、某种边界算法的陷阱），用 `note.mjs add --root <总 issue> --from <子 issue> --kind <decision|pitfall> --text "…"` 记到总 issue；兄弟会话现在就该知道的加 `--broadcast`，对账任务会敲还在开发的会话。只记事实和做法，不超过 1200 字。
5. **推送后立即并行，不结束本轮。** 非 Mivo 仓每次推送后立即按第 5.5 步核对作者、派独立审查和 e2e，与 CI 同时跑。章程决定是否另需预审，同一 head 同一职责复用已派的 Worker。只派工，不提前登记。CI 失败或取消时，这一轮审查和 e2e 结论作废，即使原提交重跑也须重新派工。修复推送后按新 head 重派。先等除本次要写回的 `local-review` 外的检查全部通过，再核对 head 和回执、写回该检查。所有检查全绿后才能用 `event.mjs` 登记通过。 反复运行 `timeout 540 gh pr checks <PR号> --watch --fail-fast`，直到全部检查跑完。「CI 全绿」指当前 head 的全部检查跑完且通过（skipping 算通过），不只是必需检查；lead 验收用同一口径。单条命令最多约 9 分钟，没跑完就再跑一次。红了就修、推送，再等。
   **新 Mivo 仓（`xindong/cindy-mivo-plugin`）先派 e2e 再等 CI**（2026-12-16，PraiseZhu/ai-workspace#282）：新 Mivo 仓推送后立即派 e2e，不等 `mivo-verify`；`mivo-verify` 失败作废该 head 的 e2e 结论。做法：每推一个新 head，先按 `orca-fanout` 派 e2e 测试员测这个 head，再回到上面等 CI，两者同时跑。e2e 结论只算它测的那个 head：`mivo-verify` 失败时这轮 e2e 不写进 `prereview` 和 PR 正文，修完推送后对新 head 重派；推了新 head，旧 head 的 e2e 也不沿用。合并前的判据不变：当前 head 上 CI 全绿、审查放行、e2e 通过，缺一不可。老仓沿用原流程。
5.5 **预审**（v3，章程要求时才做）。开工消息里「运行章程」写的预审是 `all`，或是 `feature` 且你改了非测试、非文档的源码文件（不是 `*.test.*`、`__tests__/`、`*.md`、`docs/` 下的文件），非 Mivo 仓推送后同步做预审，等 CI 全绿再叫 lead 验收；新 Mivo 仓（`xindong/cindy-mivo-plugin`）不预审（`start.mjs` 默认章程 `prereview: off`）、不派本地审查 Worker，本地只派 e2e，审查交审查机（当前 head 的 `review-pr` 检查结论为 success、标题不含「自动放行」，且 PR 带 `mivo-review:merge-ready` 标签，通过记录写 `审查：放行（审查机，<review-pr 检查链接>）；e2e：通过（<Worker 或报告编号>）`）。两处例外仍须本地审查（记录写 `审查：通过（<Worker 或报告编号>）`）：当前 head 的 `review-pr` 标题含「自动放行」（受保护路径），或 PR 走加急 admin 合并。老仓 `xindong/mivo-canvas-plugin` 与非 Mivo 仓照旧：
   - 按 `orca-fanout` 派审查 Worker。用 `get_task_digest` 读取实际写代码会话，保留 ok、session_id、current_route（含 harness、model、model_group、provider_id、provider_device_id、source_kind、effort），以 JSON 传给 `review-packets.mjs --author-digest <JSON>`。按输出的 `review_route` 派同档审查，Codex 作者用带 `-agy` 的 Antigravity 路由，Antigravity 作者用无后缀的 Codex 路由，标准审查 high、深审 xhigh，保留 Flash 备用，实际回执不满足强审要求时暂停登记。缺真实型号时停止并补回执。派后及登记前重读双方回执，同模型或同 harness 归档重派。给 `local-review-check.mjs write` 同传 `--author-digest <JSON> --reviewer-digest <JSON>`，不得把回执提交或贴到公开仓。
   - 派工包写明：PR 号和当前 head；审查规则读仓库卡 `review_rules` 列的文件（没有仓库卡就读目标仓 `AGENTS.md` 指向的规则）；同时逐条对照子 issue 的验收标准；只报本 PR 引入的问题；每条给出触发条件、错误行为、影响和证据。
   - 只修确认成立的 P0、P1、P2。修完推送，对新 head 立即再审并等 CI 全绿，直到没有确认成立的问题。同一条问题连续两轮都没有新提交，发「卡住」。
   - 结束后记一条事件：`event.mjs emit --type prereview --item <子 issue> --pr <号> --head <当前 sha> --note "<轮数> 轮，修了 <n> 条，留 <m> 条待核实"`。没有当前 head 的这条记录，lead 的验收检查不过。
6. **叫 lead 验收。** 所有代码 PR（含 direct 和 Mivo）转正式前按 [四类自查](self-check.md) 填 `_tmp/self-check.txt`，运行 `node ~/.claude/skills/approve-exec/scripts/event.mjs emit --type self_check --item <子 issue> --pr <号> --head <当前 sha> --note "$(cat _tmp/self-check.txt)"`。纯文档、纯测试或二者混合免自查。换提交须重做，只有合入目标分支且自身补丁未变可沿用。自查与审查、e2e 分开登记。正文齐全后、转正式前运行 `check-pr.mjs --stage acceptance --item <子 issue> --pr <号> --head <当前 sha>`，未通过不转。 CI 全绿后，先跑 `node ~/.claude/skills/approve-exec/scripts/verify-pr.mjs --repo <owner/repo> --pr <号> --repo-dir <当前仓库目录>`（仓库有仓库卡时自动核对 CI 检查、跑非 CI 本机命令并做反证），把结果摘要写进 PR 正文；再把 PR 正文「验收对照」每条 SC 的状态和证据填好（人工手测项在「未执行的验证」写清谁验、何时验），跑 `check-pr-body.sh --stage ready <owner/repo#PR号> <子 issue>` 通过，先 `event.mjs emit --type ready_for_verdict --item <子 issue> --pr <号> --head <当前 sha>`，再发「待验收」，然后结束本轮。lead 验收会跑同一个检查。
   **direct 模式不叫验收：** 前面几项照做，不记 `ready_for_verdict`、不发「待验收」。老仓与非 Mivo 仓（以及新 Mivo 仓加急 admin 合并例外）在当前 head 有写明本地审查与 e2e 结论的 `prereview` 后，直接按第 7 步「通过」那条转正式，再按 `pr-merge` 合并或交合并伙伴（Mivo PR 交出前按下文用脚本写好那一行）；新 Mivo 仓 `xindong/cindy-mivo-plugin` 常规流程不派本地审查 Worker、只派 e2e（推送后立即派、和 CI 同时跑，`mivo-verify` 失败就作废这轮 e2e、修完对新 head 重派，见第 5 步），CI 全绿且本地 e2e 通过后先按第 7 步「通过」那条转正式触发审查机，待当前 head 审查机放行后记 `prereview`（写 `审查：放行（审查机，<review-pr 检查链接>）；e2e：通过（<Worker 或报告编号>）`），遇 `review-pr` 标题含「自动放行」时补完本地审查并写 `审查：通过（<Worker 或报告编号>）；e2e：通过（<Worker 或报告编号>）`，先跑 `check-pr.mjs --stage merge` 通过，再用 `order-line.mjs write` 按下文写好那一行，最后交合并伙伴；不发「已转正式」「已合并」。界面档真机项在转正式前按 `global-rules/real-device-check.md` 做完第 2–5 步。合并后走部署、首轮证据、五机同步、删本 run 定时任务、清工作树（按 `git worktree list` 与 `git branch` 核对并贴脱敏输出）及真机项收尾（界面档卸载测试包并按对照页结果写交接；非界面档「证据：自动」项派 `praise-handtest` 代测），最后发一条交接验收。
7. **lead 回复后：**
   - `批准执行要改 …`：逐条改完，回到第 5 步。
   - `批准执行通过 …`：跑 `check-pr-body.sh --stage ready <owner/repo#PR号> <子 issue>`，通过后 `gh pr ready <PR号>`，再确认当前 head CI 仍全绿，先 `event.mjs emit --type ready --item <子 issue> --pr <号> --head <当前 sha>`，然后按第 8 步接好跟进、发「已转正式」。lead 的通过消息里写了「暂缓转正式」时先不转，等它的下一条消息。
8. **转正式后继续跟进。**
   - **direct 模式总规则（本步所有分支都适用）：** direct 模式不另开 lead，本步任何分支都不发「已转正式」「已合并」「已关闭未合并」。用户明确授权加急合并时，由本会话自己按 SKILL.md「加急合并」做；pr 技能把跟进放进独立任务时，CI 失败和审查问题由那个任务修，合并、部署、首轮证据、五机同步、删本 run 定时任务和交接验收仍由本会话负责（对账按 direct 叫醒本会话）。下面几条里「发「已转正式」」和「结束前通知 lead」只适用于总 issue 模式。
   - **用户明确授权的加急合并：** 总 issue 模式的执行会话直接发「已转正式」，发完就收工；由 lead 按「加急合并」继续，不启动插件跟进。
   - **日常跟进：** 先在本会话加载 GitHub 插件的 `pr` 技能，按「已有 PR」入口接手这个 PR 的跟进，拿到技能的回执后再发「已转正式」，然后跟进到合并或关闭。只修 CI 失败和确认成立的 P0、P1、P2；每次推送前跑目标仓门禁和受影响的测试，一轮只推一次。lead 对「已转正式」的复核没过并回「要改」时，修完等 CI 全绿后再发「已转正式」，不要再发「待验收」。同文件串行需要暂缓时，lead 在 verdict 事件 `--note` 写 `暂缓转正式：<原因>`。direct 模式接好跟进后不发「已转正式」，接着按 `pr-merge` 合并或交合并伙伴。
   - **pr 技能把跟进放进独立任务时**（direct 模式按本步总规则；用户开了「在独立任务里跟进 PR」设置、会话里有 /goal，或本会话已在跟进别的 PR，技能会另开新会话和新工作树跟进）：回执里有那个任务的会话链接，把它写进「已转正式」消息第二行。之后 CI 失败和审查问题只由那个任务修，本会话不再为同一批事件推送；lead 回「要改」时仍由本会话修，修前先拉取 PR 分支的最新提交。本会话在 PR 合并时不会被叫醒，发完「已转正式」就结束本轮，下面的「结束前通知 lead」由 lead 的合并对账代替（2026-12-07 复盘：PR #115 的插件跟进会话和执行会话跟进同一个分支，合并后还留着）。
   - **结束前通知 lead。** PR 合并或关闭后，先做完 GitHub 插件的清理检查（界面档若由本会话装过 `-test` 测试包，按 `global-rules/real-device-check.md`「合并后卸载测试包」确认卸载或交由 lead 在收工时卸载），再把通知作为本会话最后一步。用 `send_to_session` 发给开工消息里的 lead 会话。合并发「已合并 PR #N」，未合并就关闭发「PR #N 已关闭未合并」。确认送达后立即结束本轮，让 lead 在会话停下后归档。direct 模式例外：PR 合并、清理检查做完后不发「已合并」，接着走部署、首轮证据、五机同步、删本 run 定时任务、清工作树（按 `git worktree list` 与 `git branch` 核对并贴脱敏输出）及真机项收尾（界面档卸载测试包并按合并前做好的对照页结果写交接；非界面档「证据：自动」项派 `praise-handtest` 代测），最后只发一条交接验收；PR 关闭未合并时不发「已关闭未合并」，按共用规则「任务 issue 范式」第 14 条「PR 没合就关了」归类处理：只有「PR 做错了」才按 issue 重新开 PR；「换 PR 重做」只在 issue 记新 PR 链接；「issue 本身错了 / 前提被取代」留证据关成 not planned；「不做了 / 说不清」或要改范围或验收时在原 issue 记录差距，做不下去发「事故或卡住」；不向 BUILD 报进展。

同步 PR 的外部验收写法、冲突处理与事后报告按 [SKILL.md「阶段 PR 收口授权」](../SKILL.md#⓪-issue-入口)，以开工消息带来的本阶段授权为范围。

## 预开工（开工消息里有「预开工」一段时）

回补按开工消息从发布分支开分支，只应用上游 PR 相对共同祖先的差异做临时提交，不能合入 main 或上游分支。上游更新后重做临时提交。上游合入后去掉临时改动，改用 `git cherry-pick -x <合并提交>`，核对差异。全程保持 Draft，照第 4、5 条处理验收与关闭。

普通预开工按以下步骤，基于唯一上游草稿开发，变更后同步，合入后再正式验收：

1. 从目标分支开分支后，把开工消息列出的每个上游 PR 的分支合进来（`git fetch origin <上游分支>` 后 `git merge`，不 rebase）。
2. PR 的目标分支仍是 main 或子 issue 首行写的分支，不指向上游 PR 的分支；PR 一直保持 Draft。
3. 上游 PR 每有新提交就再合一次。
4. 上游全部合入之前不发「待验收」（lead 的验收检查会因上游没合入而不过）。全部合入后，等 Lead 登记复判。对账自动通知原执行会话，按下文签收、同步目标分支并复测，等 CI 全绿，过预审（如要求），再发「待验收」。
5. 上游 PR 被关掉没合：发「卡住」。

收到复判的 `wake_owner` 时，先运行 `node ~/.claude/skills/approve-exec/scripts/event.mjs emit --type upstream_ack --item <子单> --head <合入指纹> --note <当前通知事件id>`。指纹和事件 id 原样取自本次通知，重试后引用最新重试事件。普通笔记提醒不用签收。结论为「要改」时须提交修改并复测，绑定新提交记录 `prereview`。普通预审备注写「N 轮，修了 M 条」，不追加无关后缀。需要 e2e 时须实测通过才可追加「，e2e 通过」。缺测或失败时保留草稿，在 PR 正文说明缺口，不得用普通预审替代。

## 写「合并顺序」行

PR 正文需要「合并顺序」行时（Mivo PR 交合并伙伴，或章程同文件并行要写清先后），只用脚本写，不手写：

- 总 issue 模式：收到 lead 的「批准执行通过」后（当前 head 已有 `verdict_pass`），转正式前运行 `node ~/.claude/skills/approve-exec/scripts/order-line.mjs write --item <子 issue> --root <总 issue> --pr <号> --order <无|等 #N 合入后>`。这个模式只认 lead 的 `verdict_pass`，自己记的 `prereview` 不算；目标仓是新 Mivo 仓（`xindong/cindy-mivo-plugin`）时，除 `verdict_pass` 外，当前 40 位 head 上还须有写明 e2e 通过的记录（口径同 `check-pr.mjs --stage merge` 的 `review_e2e_record`），缺了脚本会以退出码 2 拦下、不动正文。
- direct 模式：写完审查与 e2e 都通过的 `prereview` 事件后运行同一条命令，`--root` 填独立 issue 本身（章程写在它上面）；新 Mivo 仓（`xindong/cindy-mivo-plugin`）PR 已转正式触发审查机，须先跑 `check-pr.mjs --stage merge` 通过，再运行 `order-line.mjs write`，避免合并伙伴在门禁通过前自动接单。
- 脚本只在当前 40 位 head 有通过的判定时写入 `合并顺序：无（自检 <40 位 head>）` 或 `合并顺序：等 #N 合入后（自检 <40 位 head>）`，替换正文已有的那一行，没有就追加到末尾；stdout 输出一行 JSON。退出码 2 表示判定缺失、head 对不上或证据读不到，正文没动，按 stderr 的原因补齐判定后再跑。
- PR 再推提交后不用手删旧行：版本号对不上，合并伙伴不会接单。新 head 判定通过后重跑脚本即可。

## 收到对账敲门

消息首行是 `批准执行对账：<子 issue> wake_owner`，第二行是原因。被叫醒只做消息点名的那一步，做完就结束本轮（这一步要等 CI 时照第 5 步留在本轮等完）。执行会话不建等待类定时任务（等合入、到点复查、自查），等待由对账任务负责；自己的 GitHub PR 跟进（第 8 步 GitHub 插件 `pr` 技能）保留。

- 判通过后还没转正式：按第 7 步转正式并发「已转正式」；lead 写了「暂缓转正式」就回一句还在等。
- 很久没有新提交：接着做；确实卡住时按下列标准选类型，用 `event.mjs emit --type blocked --item <子 issue> --blocker tech --note "<脱敏原因>"` 记录技术卡住，需要用户点名时换成 `--blocker need-user`。记录后立即按下表上报，不等 30 分钟对账。未标或误填类型仍按「未注明」投递，不按关键词猜测。
  - 技术卡住包括环境异常、缺依赖、工具断连、缺权限。附脱敏报错原文、复现命令和已试过的办法。
  - 要用户点名包括跳过门禁（含用 `PREFLIGHT_SKIP`/`--no-verify`/`SKIP_*` 绕过本地钩子，或未同时满足「上游 main 同名复现、上游必需检查全绿、没用绕过本地钩子的开关」三条的失败）、admin 合并、改 CI。附所属类别、涉及的检查或用例、main 上同样失败的证据或要做的具体操作，以及推荐选项。拿到授权前暂停对应操作。
- 兄弟会话记了笔记：`note.mjs list --root <总 issue>` 读一遍，和你有关就照着调整。

## 给 lead 发消息

用 cindy_helper 的 `send_to_session`，`target_session_id` 填开工消息里的 lead 会话 id。消息第一行固定：

| 时机 | 第一行 |
|---|---|
| Draft PR 当前 head CI 全绿 | `批准执行待验收 <子 issue> PR #<号> head <40 位 sha>` |
| lead 判通过后已转正式、CI 仍全绿 | `批准执行已转正式 <子 issue> PR #<号>` |
| PR 合并，插件清理检查做完 | `已合并 PR #<号>` |
| PR 关闭未合并，插件清理检查做完 | `PR #<号> 已关闭未合并` |
| 技术卡住（`--blocker tech`，附上述证据），或范围、验收标准必须改 | `批准执行卡住 <子 issue>`，下一行起写原因和需要谁做什么；任务要求公开仓推送前先等 BUILD 放行时，第二行固定写 `推送放行 <owner/repo> <分支> <40 位 head>`，lead 原样转成 `[批准执行] 事故或卡住 <总 issue>` 发给 BUILD（第二行不变） |
| 要用户点名（`--blocker need-user`） | 当场发 `批准执行卡住 <子 issue>` 给主控，注明「要用户点名」并附上述证据。主控核过授权单后再向 BUILD 发「需要用户点名」。 |

direct 模式不另开 lead，上表的消息一条都不发。direct 执行会话发给 BUILD 的 `acceptor_session` 的只有下表 3 种（交接验收、需要用户点名、事故或卡住），送达规则同下：

| direct 时机 | 第一行 |
|---|---|
| 合并、部署、首轮证据、五机同步、删本 run 定时任务、清工作树与真机项收尾都做完 | `[批准执行] 交接验收 · 第 n 次 <独立 issue>`（格式同 SKILL.md「交接给 BUILD」） |
| 要用户点名（`--blocker need-user`，附上述证据，当场发给 BUILD） | `[批准执行] 需要用户点名 <独立 issue>` |
| 技术卡住（`--blocker tech`，附上述证据）、发生事故，或做不下去；任务要求公开仓推送前先等 BUILD 放行 | `[批准执行] 事故或卡住 <独立 issue>`，下一行起写原因和恢复动作；推送前的放行申请第二行固定写 `推送放行 <owner/repo> <分支> <40 位 head>` |

**公开仓推送放行**：任务要求公开仓推送前先等 BUILD 放行时，不另编消息格式，用上面两张表里的「卡住」一行发请求，第二行固定写 `推送放行 <owner/repo> <分支> <40 位 head>`。每个 head 只发一条；新 head 只是把 main 合进来、PR 自身改动的文件集合不变时，不用再请求。BUILD 仍只收 4 种消息。

发完看回执，确认送到再结束本轮：

- `ok: true`（`wake_kind` 是 `queued` 也算）：送到了。lead 正在忙时会排队，这一轮结束后送到，不用重发。
- `DELIVERY_UNKNOWN`：先用 cindy_helper `get_chat_history` 查 lead 会话有没有收到，没收到再发一次。
- `ARCHIVED`、`DELETED`、`NOT_FOUND`、`AGENT_NOT_READY`、`HOST_NOT_READY` 等送不到的：用 `gh issue comment` 在子 issue 上评论「批准执行未送达：<原消息第一行>（<错误码>）」，再结束本轮。用户看「进展」或子 issue 时能看到，不会两边互相干等。

直派遇到新增独立交付时，用「事故或卡住」报告「需要拆分」，不要自行开第二个 PR。

总单仍由各自的 lead 推进，BUILD 验收总单。

## 试点专业说明

仅新任务使用[仓库卡试点开关](../repo-cards/README.md#新任务的专业说明与回退)。资料不授权，不更改任何执行、接管、审测或验收决定。只认本次任务的授权与范围。出现异常立即取消开关，按原回执恢复。

开单预览、首次派发用原 `--knowledge`。派工方保留首次投递的 source、version、原授权和证据。范围变化、提审、上游变化或恢复时用 `check-pr.mjs --stage acceptance` 或 `recheck` 重读当前 PR，合入后用 `render-acceptance-handoff.mjs post` 交接，BUILD 终验用 `accept.mjs --apply`。已参加索引试点的任务在这三个入口都附 `--knowledge-refresh <本机绝对路径>`，不从 PR、交接文本或执行者提交的文件取授权。不带该参数的旧任务保留原流程。

受信记录是原派工方从已安装资料及原回执复原的 JSON，`tasks` 按完整子单引用（直派用本单）映射到以下字段。只覆盖本次启用的任务。不得根据本轮查到的版本补造开工依据。

- `pr` 是本次 PR 号，`baseline` 只存开工 source 和 version。`opening` 保留原授权的 author、ref、roles、named、readOnly。`knowledge` 沿用开工字段和原作者权限，当前有效资料替换原资料位置和摘要，角色只允许收窄。保留点名和只读限制。新文件不扩大授权。
- `release` 由原责任方核对独立审查、正式合入和本机安装回执后提供。head 与 reviewed 为同一个已审提交，merged 与 installed 为同一个合入提交，source 是已安装内容在相同权限下的来源摘要，status 为 active，expires 为有效截止时间。撤回、损坏、无权、冲突或缺必须规则都停止复用。缺可选提示沿用原派发，不重投。
- 初检复核角色为 lead，交接终验为 acceptance。保留上次核准的 `previous[角色]`（version 和 items），对输出 affected 的编号摘要逐条回到原索引核对，涉及文件、权限、资料或提交变化的证据重新验证。待核时原责任人复验后把本轮 version 写入受信记录的 `confirmed[角色]` 再跑原命令。不得据提示改验收口径。异机从同一受信来源重新取本机记录，无基准待核。交接不一致核对后按原轮次重交。关闭增强保留基准、原归属和原证据。
- 仅当有核实的工程事实时，`facts` 填数组，每项含 sc、actor、reference、path、fact。reference 指向同任务同提交实测原件，原件 facts 必须含相同 path 和 fact。fact 沿用 experience-candidate 的已确认事件及五个定位编号，不填原文。子单由 lead 核实合入提交对应的 `verdict_pass`，直派沿用原审测记录。BUILD 核对终验通过并回读结论和关闭状态后经 `evolution-note.mjs accepted` 串行写入本机待审台账。合法引用保留实测主体，豁免、待核、越权、旧版不学习。回执待核时先查原件和台账，原参数重试，保留首次归属。

脚本自动按模块与问题类别提炼待审候选，丢弃原文，未命中不写。候选不参与匹配，不能自批。接纳须另按正常 PR 独立审查、合入对应仓的资料和摘要，撤回或版本过期立即停用。

### 外部检查阻塞后的接手

原执行方在任务单登记等待，写明受影响的 PR 与提交、修复所在仓和分支、原失败检查、复核时间及依据。答复「同意等待」后保留记录。原修复关闭未合时，由负责人确认等效替代的依据后再登记替代编号。归属不明交原负责人核对。解除证据不足交 lead，独立单交原验收方。

收到恢复提醒时先查原执行会话、队列、当前提交与检查。已有同步或预检在跑就接着跟，送达不明先查回执。没有进展才同步目标分支、复跑原失败项并重新送验。手解冲突或补丁变化时重验，只有原快检条件全部成立才复用。原执行方核对当前提交通过、检查全绿且获授权后转正式，回读实际状态。正式后由原责任链核实唯一跟进方，漏接时恢复原跟进。核实合入提交后收尾。关闭未合时核对替换单，已终止则停催，重开后重新核对。
