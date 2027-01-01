# 批准执行的专项操作

以下步骤沿用入口文档的授权范围和编号。

## 派单前检查

对总单、独立单及每张待派子单运行 `node skills/build-accept/scripts/accept-preflight.mjs --before-dispatch --issue <仓库#号>`，非零先补齐再派。标「要等真实使用」时同一行写「演练步骤：操作和通过判据」。派单前检查，验收当天演练并记录，关单后继续后台观察，仅异常通知。

## 新会话上限

主控或执行会话新建会话收到 `RATE_LIMITED`，先核对回执与会话列表，确认未创建。若已有会话就复用，结果不明时按原流程对账，不能重复派发。

确认未创建后，读取 `breakerRejection.reason`（工具回执为 `data.breaker_reason`）。三种情况都继续推进已有会话，不换路由、不降档、不循环重试。

- **本机并发已满**（`concurrency_limit`）。按设备分工改在另一台主力电脑新建，M3 MAX 满了转 M4 PRO，反之亦然。保持同路由、同归属、同一份开工消息，核实新会话实际来源。两台都满才等，按下文到点续派，不报事故。
- **发起方额度已满**（`caller_*` 或 `host_*`）。只换目标电脑不能解决额度满。被拒的会话请主控代建，先改由另一台主力电脑上的会话发起新建。若主控所在电脑也满，由主控协调下一台电脑上本链路已有的会话代建。M3 MAX、M4 PRO、PC 三台发起方都满了才记恢复时间、到点续派，不报事故。
- **委派层数超限**（`delegation_depth_limit`）。停止新建，按「事故或卡住」上报原主控，不分流、不绕过，也不设置续派定时。

换发起方时一次只交给一个已有会话，保持同路由、同归属、同一份开工消息和原汇报对象。只传 `model_group`，执行会话仍按设备分工落在 M3 MAX 或 M4 PRO。每次交接前核实上次未创建，成功后把唯一会话地址交回原主控登记。只看拒绝回执，不读宿主内部计数，不绕过每台电脑的总上限，不新建常驻中转会话。只有错误码、没有原因时先核实原因，不猜分流条件。

等待时按宿主回执中的 `receipt.retryAfterSeconds`（工具回执为 `data.retry_after_seconds`）算出恢复时间，在原 issue 评论写明等待额度、恢复时间和时区，不贴宿主原文。缺少秒数时在下一轮巡检复核。先查重，再建一个一次性定时任务（`recurring: false`），到点唤醒原派发方。续派前复核任务仍待派、仍无重复会话，按原授权和路由续派一次。若再次限额，按新回执重新分类。定时对账脚本自身新建本机检查员或修复员时由原巡检到点续办，无需另建定时任务。

## 阶段同步

**阶段 PR 收口授权。** 开阶段时，lead 一次说清并取得以下授权。需要用户当次授权时发 `[批准执行] 需要用户点名 <owner/repo#号>` 给 BUILD；入口或本任务中已给出的授权直接沿用。把本阶段、同步方向和目标分支写进总 issue「已定决策」，授权原话原样存进章程 `user_words`；本授权只覆盖列明的阶段同步 PR，派发同步会话时用 `--user-words` 带上相关原话：
- 同步 PR 把 main 合进 `integration/*` 或本阶段已授权的其他目标分支。由阶段 PR 验收的 SC 在正文状态列写「在 owner/repo#PR号 上验收」，填写实际阶段 PR 号；开阶段时尚无 PR 号就先记验收归属，开出阶段 PR 后、同步 PR 转 Ready 前补齐引用。具体状态格式以共享 `templates/pr-body.md` 和 `check-pr-body.sh` 为准。
- 同步 PR：新 Mivo 仓（`xindong/cindy-mivo-plugin`）不预审、不派本地审查 Worker，本地只做 e2e、审查取审查机放行（当前 head 的 `review-pr` / `review-pr (integration)` 检查结论为 success、标题不含「自动放行」，且 PR 带 `mivo-review:merge-ready` 标签），先在当前 head 用 `node scripts/event.mjs emit --type prereview --item <子 issue> --pr <号> --head <审过的 head> --note "审查：放行（审查机，<review-pr 检查链接>）；e2e：通过（<Worker 或报告编号>）"` 记一条事件并跑 `node scripts/check-pr.mjs --item <子 issue> --pr <号> --stage merge` 通过（两处例外——当前 head 的 `review-pr` 标题含「自动放行」或 PR 走加急 admin 合并——以及老仓 `xindong/mivo-canvas-plugin` 同步 PR 仍须本地单审和 e2e 通过后写 `审查：通过（<Worker 或报告编号>）；e2e：通过（<Worker 或报告编号>）`），lead 再按 `pr-merge` 逐个手动发送 `praise-merge/request@1` 给 Mivo 合并伙伴，每个请求仅含这一个同步 PR。请求的 `authorization_text` 写明「阶段收口授权」、所属阶段、该同步 PR 的完整引用（`owner/repo#号`）和用户授权原话，附当前 head 的验证证据和通知地址；伙伴继续核对真实 CI、审查和分支保护。普通子 PR 继续按原规则合并，其他仓仍由 lead 按既有合并分工处理。
- 同步发生冲突时，执行会话在任务工作树里按两侧意图合并，保留目标分支的阶段改动并验证受影响行为，事后报告冲突文件、处理依据和验证结果。确实无法判断两侧意图或需改范围、验收标准时，按「卡住」处理。

## 交接验收

   **交接给 BUILD。** 对照 GitHub 上已合入的子 PR、lead 裁决和总 issue 的整体验收项，写交接证据文件（须填完整 `result.closeout` 五步与 `result.automation_cleanup` 自动化删除清单）。轮次第一次填 1，修复后取对应修复要求的轮次加 1。用 `node scripts/render-acceptance-handoff.mjs post --root <总 issue> --round <轮次> --json <交接证据文件>` 发布交接评论：脚本发评论前会先跑一次只读自检（核对全部已合并子 PR 在合并 head 上有带「审查：通过」「e2e：通过」的 `verdict_pass` 或新 Mivo 审查机放行 + e2e 记录、`result.closeout` 五步及 `target`/`source`/`checked_at` 和白名单齐全、自动化删除清单与运行报告齐全、GitHub 读取无失败），任一项缺漏或读不到都会非 0 拦下且不发评论、不输出 `message`，补齐后再重跑。自检通过后把脚本输出的 `message`（第一行是 `[批准执行] 交接验收 · 第 n 次 <owner/repo#总号>`，第二行是评论链接，第三行起是 `自动化删除清单：…`）通过 `send_to_session` 发送给 `target_session_id`（章程的 `acceptor_session`）。被 BUILD 退回时（无论是自动化残留、缺自动化删除清单、收尾清单不全退回，还是验收不通过要求补证）：补证写进 issue 评论，再只发一条 `[批准执行] 交接验收 · 第 N 次 <ref>` 重交；不发没带 4 种前缀的消息，每次退回后只发这一条。重交消息第二行的链接必须能让 BUILD 读到补证，指向补证评论或已更新的交接评论（同轮退回补证用 `--resubmit` 更新该轮交接评论，或先贴补证评论再传 `--supplement-url <补证评论链接>`；新轮次则用下一轮 `--round` 发布新交接评论）。交接后若 BUILD 的验收结论是「待上线后核」，BUILD 会当场取消置顶并归档 lead，后续上线后核不过时由 BUILD 新建 lead；lead 不要让用户别归档或保留本会话等上线后核。

   证据文件写 `check.rows`（每个子 issue 一行，带 `ref`、`pr`、`merged`、`accepted_head`、`current_head`、`head_moved`、`lane`、`pushed_after_ready`；计划时已关闭的写 `state: "closed"`）和 `result`。`result` 含 `conclusion`、全量 `sc`（每项 `id`、`result`、`evidence`，可加 `hint`）、`closeout`（`residual_schedules` 与按 `owner/repo#PR号` 分的五步 `deploy`/`first_run`/`schedules_deleted`/`worktree_cleaned`/`archived`）与 `automation_cleanup`（自动化删除清单），可加字符串数组 `focus`、`not_verified`、`post_launch`、`scope`。未跑的人工作业按「勾选子 issue 验收项」标记。发消息前确认评论链接有效；已贴评论时重复运行会复用同轮链接（补证重交加 `--resubmit`）。投递回执为 `DELIVERY_UNKNOWN` 时先查收件会话；确实未送达时记录错误和评论链接，告知用户。

### 提前准备真机测试

子 issue 或独立 issue 有 `cindy-mac`、`cindy-windows`、`cindy-linux` 任一验收项时，执行会话在 Draft PR 推送第一个能打包的提交后立即派一个 `praise-handtest` 准备任务。派工包须写明按 `global-rules/testing-standard.md`第五节预检并回读目标窗口，只在闲置时操作，同屏一次一个任务，限时 15 分钟，不退出、不重启 Cindy，不碰正式数据。条件不满足时先做不占屏幕的部分，标出待补项。按平台在 issue 评论逐项记录脱敏结果和受阻原因。

1. 代码送到测试机并核对提交号一致。
2. 测试包能安装、看得到、打得开。
3. 隔离的测试作品库或测试数据可用，需要保护的数据已备份。
4. 素材已备好，记录数量和校验值。
5. 用小样本走通一次。

准备结果不算通过。正式实测只认最终提交，按原验收分工和时机重新打包验证。

**勾选子 issue 验收项。**

lead 判通过时，把当前 head 有证据的子 issue SC 编号交给 `node scripts/batch.mjs mark-sc --issue <子 issue> --sc 1,3`。没有可勾项时跳过命令；脚本报错就先核对正文和裁决再继续。未实测的 `cindy-mac`、`cindy-windows`、`cindy-linux`、`paid` 项留空，交接前按以下流程分流：
- **界面档真机项**（样式档或交互档且有 `cindy-mac` / `cindy-windows` / `cindy-linux` SC，不论标「证据：自动」还是「证据：看画面」）：执行会话在提审前、合并前按 `global-rules/real-device-check.md` 做完；提审时没做完的，lead 判「要改」打回；交接时 lead 只核对证据在不在，缺了打回执行会话补齐，不自己补跑，也不在合并或清工作树后补跑（补跑会用对照页覆盖总站上已发布的交互演示，`fail` 也拦不住已合入的 PR）。流程是：出测试包、装到测试机、按形态清单和流程清单只截插件区域并存界面结构、跑三层比对并随 PR 演示发布对照页；「证据：自动」且三层全过写「证据：自动」与对照页地址，「请人看」或「证据：看画面」交接时逐项写明 SC、状态与对应并排图，供 BUILD 双人代看。用户明确自看或代测卡住未能完成的项，在交接评论里标「人工手测」，写明谁测、何时测、怎么测（卡住时写明代测卡在哪），并附**对照页地址**（`.../real/index.html` 与 `.../real/result.json`）和**测试包路径**（附脱敏后的 `test-pack.mjs` 输出 JSON，含 `name`、`package`、`sha256`，`package` 把家目录前缀替换为 `~/` 或相对路径，不含本机绝对路径）；合并后卸载测试包。
- **非界面档真机「证据：自动」项**：先派一个 `praise-handtest` 代测会话拿到自动证据再交接，派工包须带上 `global-rules/testing-standard.md`第五节的操作限制与结果判据——选有所需数据的电脑，操控前用 `list_machines` 确认 idleSeconds ≥ 1800（闲置 ≥ 1800 秒）且不是用户所在电脑，屏幕操作限时 15 分钟，不发起计费生成，装插件只装本 PR 对应的这一个构建（界面档用测试包）并在点确认前先截图权限清单（用户「批准执行」与常设授权覆盖「为验收本 issue 装一次本 PR 对应构建」，只限那一个插件、那一个版本、那一次安装；装别的、迁移作品库、退出 Cindy 仍不做）；拿到自动证据后按实测结果填交接，代测无法完成时在交接评论里标「人工手测」，并写明代测卡在哪以及谁测、何时测、怎么测。
- 「看画面」和三层比对「请人看」由 原生 Opus 5.5 与 Muse 独立代看同一组确认稿与真机并排图，双方逐图一致仍须人工确认，校准前不得自动通过。用户注明「我自己看」或涉及 paid 时保留人工手测。 交接只交题面、图片和证据，作者回执通过私下渠道传给 BUILD。

若未实测项属于子 issue 而非总 issue 的 SC，把子 issue 与编号列进 `result.not_verified`（界面档真机项同样附对照页地址和测试包路径）。

**收到修复要求。**

1. 收到以 `总 issue 修复要求 <owner/repo#总号> · 第 n 次` 开头的消息，或 BUILD 重开 lead 时附带的 `repair`，按原轮次处理。单独收到时用 `node scripts/charter.mjs parse-repair --message <消息文件>` 取 `root`、`round` 和各 SC 的问题、证据。核对这是本会话负责的总 issue，且 GitHub 上有对应轮次的 BUILD「不通过」评论和同样的修复要求。
2. 按任务 issue 范式在同一总 issue 下开修复子 issue，把有证据的问题、受影响 SC、复现办法写入验收标准。给修复子 issue 回链 BUILD 评论并记录其轮次和所覆盖的 SC。重试时先查已有子 issue，对同一轮同一问题补挂或接续已有记录。挂好后更新总 issue 清单，回到第 1、2 步查依赖并派出。
3. 本轮修复子 PR 全部合入且对应子 issue 关闭后，按第 5 步交接第 n+1 次。用该轮的新证据；旧轮次的重复消息沿用已登记的修复和交接。

## 合并通知

**合并通知。** 只有 Mivo PR 有伙伴通知。转正式且 `check-pr.mjs --stage ready` 通过后，运行 `node scripts/batch.mjs notify --pr <owner/repo#号> --lead-address <lead 的跨电脑地址>`，将输出消息发给合并伙伴；合入后伙伴发 `praise-merge 已合并 <owner/repo>#<号>`。

- 老仓 `xindong/mivo-canvas-plugin` 使用 `review:merge-ready` 作为审查放行标签，目标分支可为 `main` 或 `integration/*`。PraiseZhu 的 PR 须有 `order-line.mjs` 写入的有效「合并顺序」，praise-qa[bot] 和伙伴白名单内的其他作者沿用免顺序规则。
- 新仓 `xindong/cindy-mivo-plugin` 只自动接 PraiseZhu 开的、指向 `main`、正文有有效「合并顺序」的 PR（只由 `order-line.mjs` 写入）。审查放行标签是 `mivo-review:merge-ready`，须由 PraiseBuild 在当前提交推送后打上。`review:merge-ready` 是 github-actions[bot] 写的批准标签，用于伙伴核对非 admin 作者的批准。新仓不预审（`start.mjs` 默认章程 `prereview: off`）、不派本地审查 Worker，本地只派 e2e、审查取审查机放行（当前 head 的 `review-pr` 检查结论为 success、标题不含「自动放行」，且 PR 带 `mivo-review:merge-ready` 标签），通过记录写 `prereview` 备注 `审查：放行（审查机，<review-pr 检查链接>）；e2e：通过（<Worker 或报告编号>）`；两处例外仍须本地审查（记录写 `审查：通过（<Worker 或报告编号>）`）：当前 head 的 `review-pr` 标题含「自动放行」（受保护路径），或 PR 走加急 admin 合并。老仓 `xindong/mivo-canvas-plugin` 审查机已停，照旧本地单审 + e2e。
- Mivo PR 按既有顺序规则分流；两仓均需本仓的审查放行标签才进入合并伙伴路径。
- 「合并顺序」行只由 `node scripts/order-line.mjs write --item <子 issue> --root <总 issue> --pr <号> --order <无|等 #N 合入后>` 写入（direct 模式 `--root` 填独立 issue 本身）：脚本按 `merge-request` 同一口径核对当前 40 位 head 上的判定——总 issue 章程是 direct 且总 issue 就是这个 issue 时，认写明审查与 e2e 都通过的 `prereview`；其余一律须有 lead 记在该子 issue 上、本 PR 当前 head 的最新裁决 `verdict_pass`（执行会话自己的 `prereview` 不能替代 `verdict_pass`），目标仓为新 Mivo 仓（`xindong/cindy-mivo-plugin`）时还须在当前 40 位 head 的 `verdict_pass` 或 `prereview` 中有写明 e2e 通过的记录（口径同 `check-pr.mjs --stage merge` 的 `review_e2e_record`），才写成 `合并顺序：无（自检 <40 位 head>）` 或 `合并顺序：等 #N 合入后（自检 <40 位 head>）`；判定缺失、head 对不上或证据读不到时退出码 2，正文不动。lead、执行会话都不手写这一行。PR 再推提交后不用手删旧行（版本号对不上，合并伙伴不接单），新 head 判定通过后重跑脚本即可。

子 PR 的合并授权由 lead 按运行章程、当前 head 的裁决和 `pr-merge` 门禁处理；BUILD 不接收子 PR 合并前验收请求。需要 BUILD 参与时只使用消息表中的 4 种固定前缀。

用户在 lead 会话里说「合并」时（例如非 BUILD 开出的 lead 或用户主动授权），按 `pr-merge` 分两路（用户 2026-11-08 定）：
- Mivo 仓（`xindong/mivo-canvas-plugin`、`xindong/cindy-mivo-plugin`）的 PR 交给合并伙伴，输入里带 `notify_session`（lead 的跨电脑地址），交出前先用 `node scripts/event.mjs emit --type merge_requested --item <子 issue> --pr <号> --head <sha>` 记下已交合并请求；伙伴合入后给 lead 发 `praise-merge 已合并 <owner/repo>#<号>`，lead 按第 4 步处理。只有 Mivo PR 有这条伙伴通知。
- 其他仓的 PR 不交伙伴，由 lead 按 `pr-merge` 的标准自己合：读当前 head 的 `local-review` 档位，补齐所需审查并写回结论；没有该检查仍需单审和 e2e。单审和 e2e 通过后、合并前，先在当前 head 用 `node scripts/event.mjs emit --type prereview --item <子 issue> --pr <号> --head <审过的 head> --note "审查：通过（Worker 或报告编号）；e2e：通过（Worker 或报告编号）"` 记一条事件并跑 `node scripts/check-pr.mjs --item <子 issue> --pr <号> --stage merge` 通过后再合并。其余合并门禁与派工模型也以 `pr-merge` 为准。lead 合进去后直接按第 4 步归档会话、派下一批。


## 会话失联


**会话失联。** lead 发给执行会话的消息 30 分钟内还没开始处理时，先确认任务所在电脑并读工具当前 schema。`get_session_runtime` 和 `list_session_queue` 只能查询本机会话，按以下分支取证。任一查询返回 `NOT_FOUND`、`HOST_NOT_READY`、其他错误或查不到时，停下并报告（发 `[批准执行] 事故或卡住 <owner/repo#号>` 给 BUILD），写明查询对象与缺少的证据；不判定为失联，也不接手。
- 本机：用 cindy_helper 的 `get_session_runtime` 和 `list_session_queue` 核对运行状态、消息入队时间及是否正在投递。运行轮已结束、该消息仍未被消费且 `consuming=false`，就判定消息卡住：用 `cancel_session_queued_message` 撤回自己发出的卡住消息，确认撤回成功，再归档旧会话、`node scripts/batch.mjs release --item <子 issue> --reason "<运行态、队列和撤回回执的依据>"`，回第 2 步按共享 session 路线新开执行会话接手原 PR，交接时带上撤回消息中的未完成要求。撤回失败或消息已在投递时重新核实，确认处理归属后再派；正在运行或正常等待的会话保留原负责人。
- 另一台电脑：用 `get_chat_history`，`session_ids` 仅含一个 `deviceId::sessionId`，以少量最新记录核对最后活动时间。历史时间不能证明运行已结束或队列未消费；保留原负责人，报告需要在目标电脑补运行态和队列证据，在取得证据前不撤回、不释放认领、不重派。

对账任务仍在执行会话 6 小时没有新提交、没有在跑的检查、也没发「卡住」时敲门探活，送不到会改成叫醒 lead。被这样叫醒、用户问进度（「进展」）或看到某个子 issue 很久没动时，也按上述本机/跨机分支与查询失败规则核实。只有活跃会话确实需要提醒时才 `send_to_session` 催一次；成功排队的消息沿用原回执，未消费超时按本节处理。新会话的开工消息会写明接着已开的 PR 做。

## 对账运维

**有意等待先登记**

等用户决定、等上游合入或约好稍后再核时，由等待方在对应的子单、独立单或总单登记。总单登记用于交接验收，子单各自登记。先设好提醒或取得可核对的链接，再用实际时间和凭据替换示例。

```sh
node scripts/event.mjs emit --type waiting --item acme/app#11 --what '等上游合入' --until '2026-12-28T11:00:00+08:00' --evidence 'reminder-42'
```

时间须带时区，晚于登记时间且最多等 7 天。以最近一次登记为准。子单和独立单有新提交或推进到下一阶段后，旧等待失效。独立单合入或关闭后仍需等待交接时，重新登记。到点前暂停因停留过久发出的叫醒和升级，冲突、检查失败、卡住和请示照常处理。到点后沿用原期限，仍无进展且已超期时，叫醒原因附上事由、截止时间和凭据。登记本身不会安排定时提醒。

**叫醒没回音逐级升级**：第 0 分钟叫醒目标；同一动作第 20 分钟仍到期，默认按需新建一个一次性静默修复员会话（`sessions.dispatch` 不传 `target_session_id` 和 `idempotency_key`，`title` 为「修复员 · 疏通 <ref>丨<MMDD>」，`silent: true`，从对账任务继承模型和目录；本轮正常结束后由宿主按静默派发自动归档），发送首行 `批准执行对账：疏通 <目标地址>` 的消息（记 `escalated_fixer`；仅在部署过渡期显式设了 `APPROVE_EXEC_FIXER_SESSION` 时照旧发给该常驻会话，此时送修复员返回 `ARCHIVED` 先调 `sessions.unarchive` 取消归档并重送一次——宿主支持该接口且重送成功记 `fixer_restored`，宿主不支持、取消归档失败或重送仍失败时把同一条疏通消息当场送上一层、记 `fixer_unreachable_upper`、不取消第 40 分钟的第 2 级上报，无可用本机上级时记 `fixer_unreachable`）；第 40 分钟仍到期往上报一层——执行会话报给 lead，lead 和 direct 执行会话按 `[批准执行] 事故或卡住` 发给章程的 `acceptor_session`（上一层在本机时直接发，上一层在别的电脑且未设 `APPROVE_EXEC_FIXER_SESSION` 时同样按需新建一次性静默修复员「修复员 · 上报 <ref>丨<MMDD>」发送 `批准执行对账：上报 <上一层地址>` 转发；章程缺 `acceptor_session` 时只记 `no_upper`）。每一级只发 1 次（防重靠本地缓存已记级别），报过上一层后同一动作 24 小时内不再重复；任何一级之前不再到期即清缓存停止升级。

每轮先查 GitHub REST 的 `core` 额度。剩余低于 500 时跳过本轮，在 `due-log.jsonl` 写一条 `rate_limit`，记录剩余额度、阈值和重置时间。开跑后结合单次响应头里的余额和本轮调用计数，余额估计到 200 时停读。GitHub 读取最多用 520 秒。某个总 issue 读取失败时，本轮摘要的 `skipped_roots` 列出总 issue 和原因，其余读取成功的照常处理。`calls` 记录实际尝试的 `gh` 调用，按仓统计，账号、搜索和额度查询归入 `other`。

M3 MAX 和 M4 PRO 各保留一条「PR 推进」任务，独立运行，不绑会话。任务名分别为「PR 推进 · 批准执行对账 · M3 MAX」和「PR 推进 · 批准执行对账 · M4 PRO」。定时任务配 仅两条既有 PR 对账使用本机 `pi / xd / moonshotai/kimi-k3.2-flash / medium`（`providerId: "xd"`、`effort: "medium"`，不设 `modelGroup`），供 `sessions.dispatch` 继承，仅限对账疏通，修复开发另按原路由、`workingDir` 为技能仓项目目录，供按需新建的修复员会话继承；命令用 `APPROVE_EXEC_SELF_DEVICE` 传入本机设备号，`APPROVE_EXEC_RECONCILE_DEVICES` 传入逗号分隔的对账设备号集合（不再设 `APPROVE_EXEC_FIXER_SESSION`，仅部署过渡期可选）；敲门模式只叫醒本机会话。批准执行的入口是 M4 PRO 上的 BUILD 伙伴；主控和执行会话只开在这两台（新建时显式传 `device`），两条任务合起来全覆盖。会话开在其他电脑上时提醒送不到，原因是 Cindy 定时脚本的 `sessions.dispatch` 只查本机数据库、不能跨机叫醒（见 Cindy 源码 `apps/desktop/src/main/scheduler-host/script-capability-broker.ts:499-572` 与 `apps/desktop/src/main/maker-ipc/register.ts:14517-14529`）。

第 0 分钟叫醒目标在另一台电脑上时，未设 `APPROVE_EXEC_FIXER_SESSION` 时目标在对账集合的另一台电脑上记为 `OTHER_DEVICE`，不在 `APPROVE_EXEC_RECONCILE_DEVICES` 集合中时由集合里排序第一的设备记 `device_unreachable`（错误码 `UNRECONCILED_DEVICE`，同时计入本轮摘要计数与 `unreachable_targets`），其余对账设备仍记 `OTHER_DEVICE`；未设 `APPROVE_EXEC_RECONCILE_DEVICES` 时所有异机目标均记 `OTHER_DEVICE`。第 40 分钟上一层在另一台电脑上时，未设 `APPROVE_EXEC_FIXER_SESSION` 同样按需新建一次性静默修复员发送 `批准执行对账：上报 <上一层地址>` 转发（过渡期设了 `APPROVE_EXEC_FIXER_SESSION` 时，异机目标与异机上一层照旧交给该会话转发）。日志用 `deliver_to` 保留完整会话地址，用 `deliver_message` 保留原样正文。默认只记录到期动作，核对无误后切到敲门模式。建任务、切模式和停止的步骤见 README「对账任务」。没有章程的 run 不归它管。

独立单由 BUILD 直派一个执行会话。BUILD 在 direct 章程中把 `lead_session` 填为执行会话地址，`acceptor_session` 填为 BUILD 地址。执行会话自检、合并、按需部署并取证后交 BUILD 验收。总单仍由各自的 lead 推进，BUILD 验收总单。

### 登记可复核的外部等待

沿用 waiting。把例中的变量换成任务、当前提交和未来七天内带时区的复核时间。检查名取自原失败记录。只有在核实等效修复并给出依据后才填 replacement，否则省略该字段。

```sh
node scripts/event.mjs emit --type waiting --item "$ITEM" --pr 15 --head "$HEAD_SHA" \
  --what '等待主干设备列表修复' --until "$UNTIL" --evidence "$EVIDENCE_URL" \
  --external '{"repo":"team/code","base":"main","fix":21,"replacement":22,"checks":["devices","summary"],"owner":"dispatch"}'
```

每轮核对合入提交是否仍在目标分支及其同名检查。失败继续等待，到期复判。缺反链、候选不唯一、读取不全或检查缺失时查原始时间线和对应提交，不凭关闭或评论恢复。原草稿残留的旧失败需要同步和复验。分别记录解除证据可见、识别、唤醒和实际推进时间。没有自然样本的环节保留待核。
