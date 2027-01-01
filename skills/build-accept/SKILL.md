---
name: build-accept
description: BUILD：收「[回填]」提醒并回填来源线程；处理「请接管」「需要拆分」，收「批准执行 <总 issue>」开 lead；看板「补格式」「补界面稿」补正文/出稿；处理 lead 交接/点名/范围变更/事故、Mivo main 变红、「[部署漂移]」与存量扫描；修复员会话收到「批准执行对账：疏通」或「批准执行对账：上报」消息时按「会话看护」疏通或转发（「视频对账：疏通」「视频对账：上报」同）；收「视频开工」「定角色」「定分镜」「[视频] …」开视频主控并做开拍和成片两次方向验收。
---

# BUILD 总 issue 验收

每轮先按下文「收件先分类」处理。四种 BUILD 消息的定义见下表。脚本收集事实并执行 GitHub 写入，BUILD 只验收总 issue，不处理子 PR 合并授权。

| 前缀 | 处理方式 |
|---|---|
| `[批准执行] 交接验收` | 按总 issue 验收流程核对全部子 issue 和收尾证据 |
| `[批准执行] 需要用户点名` | 先对授权单，未覆盖再汇总选项向用户请求当次授权 |
| `[批准执行] 改总 issue 范围` | BUILD 自己定，写进决策表并通知 lead；含改 CI、跳过门禁、admin 合并的才请用户点名 |
| `[批准执行] 事故或卡住` | 记录事故或阻塞，推动 lead 恢复 |

## 开 lead

1. 开 lead 前先跑 `node skills/approve-exec/scripts/batch.mjs status --issue <总 issue>`，逐条看 `wait_hints`。原样回补补上「回补：」标记，改版本号或更新说明改为并行开发、上游先合。必须等的在依赖括号里写明原因，记变更后复查。提示本身不改变派发状态。将用户给的号解析成 `owner/repo#号`，在 GitHub 确认为总 issue。开 lead 或直派独立执行会话前，先核对入口 issue（总 issue 含其样式/交互档子 issue）是否已有 PraiseZhu 的首行「确认 v<N>」评论而决策表（总 issue「决策」表）或「待定问题」的「已定」（子 issue / 独立 issue）还没记；有就先补一行「确认界面稿 v<N>（评论链接）」再派。
2. 用 `list_machines` 按名字找 M3 MAX，取其 `deviceId`。用同一列表取 BUILD 的设备 ID，拼接当前会话 ID，得到 `deviceId::会话 id`。再在目标电脑用 `list_projects` 查目标仓已登记且未隐藏的项目路径（没有或 `hidden: true` 先 `create_project` 登记或恢复）。
3. 向 `scripts/start.mjs` 提供总 issue、用户原话、`--device <M3 MAX 的 deviceId>`、验收人地址（总单和独立单均填 BUILD）和 `--project <目标仓项目路径>`（换 lead 时另传 `--replace-lead <旧 lead 的 deviceId::sessionId>`）。**视频工具单例外（用户 2026-12-30 定）**：范围含 `skills/video-studio/` 且验收标准有「片子复制品」真实环境项的独立单，`--device` 用片子所在电脑（如 M4 PRO；与 BUILD 同机时传 `--device local`），执行会话在合入并同步部署后、交接前自己用 `node skills/video-studio/scripts/vs.mjs replica run` 跑该项并附报告路径与 SHA-256 作为首轮运行证据。总 issue 脚本自动读标题并生成 `lead-<总 issue 功能名>丨<MMDD>`。独立 issue 直接传 `--kind <界面|逻辑|混合>`，脚本按 GitHub 子 issue 数选择 direct 模式和执行路由，必要时用 `--name "<不超过 14 个字的中文短名>"` 重跑。所有 PR 总单走 `praise-decide`，依次用 Opus 5.5 high（合并池）→ PC Neon xhigh → 谷歌订阅 Opus 5.5 high。直接使用输出的 `model_group`。派单前用 get_task_digest 取主控真实回执，传给 brief --lead-digest。Neon 和谷歌订阅 Opus 5.5 主控只派 `praise-write-logic`，失败等原生 Opus 5.5。原生 Opus 5.5 按类型派，逻辑单明确失败且未创建会话才用 `--logic-failed yes --logic-failure <失败回执>` 改派 `praise-write-ui`。独立逻辑单失败时先确认会话未创建，传 `--logic-failed --build-digest <BUILD 真实回执 JSON>`，BUILD 在谷歌订阅上就等待。M3 MAX 离线或路由失败时按现有规则用 `--device local` 回退本机创建。按对应模式把 `title`、`device`、`project_path`、`message` 原样传入 `send_to_session`，不额外添加来源字段，并按 `pin_action` 处理置顶。投递结果不明时先查会话是否已创建。独立 issue 输出带 `followup_message`（目标仓仓库卡）时，在第一条开工消息送达、拿到新建会话地址后，把 `followup_message` 原样作为第二条消息发给同一会话（不拼进第一条 4 行开工消息）。
4. 核对新建回执里的会话 ID 与 `project_path`（与请求的 `project_path` 不一致时按派发失败处理，先归档再重派）。随后按 `start.mjs` 输出的 `pin_action` 执行置顶（2026-12-08 用户定）：
   - 换 lead（`pin_action.unpin_previous_lead` 非空）时，先调 `cindy_helper` 的 `unpin_sessions` 取消旧 lead 置顶（若 `<deviceId>` 是 BUILD 本机 `deviceId`，去掉 `<deviceId>::` 前缀传裸 `<sessionId>`；跨电脑传 `<deviceId>::<sessionId>`）；
   - `pin_action.pin_new_lead` 为 `true` 时再对新 lead 调 `cindy_helper` 的 `pin_sessions` 置顶，并用 `get_task_digest` 回读确认 `pinned === true`（跨电脑新建传 `<deviceId>::<sessionId>`；`--device local` 本机新建直接传裸 `target_session_id`，不拼本机 `deviceId::`）；`pin_action.pin_new_lead` 为 `false` 时（独立 issue 执行会话）不置顶；
   - 完成后等 lead 发回总 issue 交接或四种固定消息。

## 看板派单来的批准执行

1. **识别派单消息格式**：看板派单脚本（`scripts/dispatch.mjs` / 定时任务「BUILD · 看板派单 · M4 PRO」）发来的开工消息，首行是 `批准执行 <owner/repo#号>`，后面附下方常设授权原话（总 issue 与独立 issue 均适用）。
2. **按常设授权直接派发**：总 issue 仍按上方「开 lead」步骤处理。独立 issue（标题不以 `[总]` 开头且 GitHub 子 issue 为 0）不再开 lead。独立单由 BUILD 直派。先查重，按 `batch.mjs classify` 的执行类型选择 `praise-write-logic` 或 `praise-write-ui`，先在目标仓项目开一个执行会话（范围含 `skills/video-studio/` 且验收标准有「片子复制品」真实环境项的独立单，`--device` 用片子所在电脑，由执行会话在合入部署后、交接前用 `vs.mjs replica run` 跑该项并附报告路径与 SHA-256），拿到回执的执行会话地址后，用 `charter.mjs parse-start` 和 `charter.mjs write` 将 `mode: "direct"` 章程写入 issue，把该地址写入 `lead_session`，`acceptor_session` 填 BUILD 地址，执行会话完成自检、合并、按需部署和取证后交 BUILD 验收（独立 issue 执行会话不置顶）。
3. **章程写法与集成分支默认值**：调用 `scripts/start.mjs` 时，`--user-words`（写入章程的「用户原话」）原样填写下方常设授权原话。独立 issue 的 `mode` 是 `direct`，不改变合并门禁。`start.mjs` 为所有仓生成 `merge.bases: ["main"]`。新 Mivo 仓只有在明确的多人协作同一功能、需要先在独立分支整合完善时，才由 lead 在章程里显式加入 `integration/issue-<总 issue 号>`，不按子 issue 数量自动启用。
4. **常设授权原话（2026-12-11 用户确认，逐字；2026-12-15 追加）**：

> 看板上我本人建的、开着的、优先级 P0–P2、没挂 hold、没指派给别人的总 issue 和独立 issue，BUILD 不用再逐个问我，直接按批准执行开工，推进到总 issue 验收通过。同时推进几个不设上限，由阀门按机器、模型额度、合并口、代码重叠和验收排队的实际情况决定开不开新的。只限 PraiseZhu 和 xindong 名下的仓，不含 Mivo 旧仓和 makecindy/cindy。合并、部署照现有规则；跳过门禁、admin 合并、改 CI 仍要我当次点名。（2026-12-15 用户追加：P3 以后也自动开工）

5. **仍要找用户的三类事**：常设授权不覆盖以下三类事，遇到时停下请用户当次点名：
   - 跳过门禁
   - admin 合并
   - 改 CI
6. **BUILD 自己开 issue 时写优先级**：BUILD 自己开总 issue 或独立 issue 时，同样在首行引用块下写一行 `优先级：P<0-3>（依据：…）`（规则见 `open-issue` 第 1 节与 PraiseZhu/vigil#62）；开视频工具单（范围含 `skills/video-studio/`）时，真实环境验收项写成由执行会话在片子所在电脑用 `vs.mjs replica` 自测并附报告路径与 SHA-256。
7. **夜间不派单**（2026-12-18，PraiseZhu/ai-workspace#349）：`dispatch-run.py` 在夜间静默窗（默认 `00:00-08:30` Asia/Shanghai）内整轮跳过，只返回 `{"skipped":"quiet_window",…}` 回执（脚本模式经 `cindy-script/1` `complete` 帧发出，命令行模式打印一行 JSON），不抢锁、不读写状态文件、不发消息；待派 issue 留在看板上，窗外第一轮照常派出。用户当次要求夜里开工时，手动跑一次加 `--ignore-quiet-window`。配置见 [README](README.md#夜间静默窗)。

## 回填

看板派单发来的 `[回填] <单号> <时刻>` 由 BUILD 主会话处理。核对宿主来源，按以下步骤在派单机操作。其他主控和执行会话不向渠道发送。

1. 运行 `node scripts/backfill.mjs pending <单号>` 核对单号、时刻和事实摘要。已不在清单里的不重发。`notified` 只表示 BUILD 收到了提醒。
2. 用 `node scripts/backfill.mjs source <单号>` 在本机读取来源，核对渠道、线程标识与链接。按 AGENTS.md 第 8 节的固定首行和正文格式，用 `send_to_session` 发给登记的来源渠道会话 `session`，由它回填原线程。地址不要贴到 GitHub。
3. 核实原线程送达后运行 `node scripts/backfill.mjs mark <单号> <时刻>`，时刻原样复制。送达不明先核对渠道回执，失败由 BUILD 重试，未送达不 mark。看板只重试提醒投递失败的项。某单读取失败会单独报错，其余单继续投递。关单且验收通过或决定不做、没有打开的关联 PR、所有时刻均已回填后，停止查询该单。

## 收件先分类

每轮开头先用 list_session_queue 看自己的排队，不打断正在进行的操作。对其他任务发来的派单调用 move_session_queued_message 提到最前，保持用户消息优先。定时任务的「批准执行」按摘要首行单号先办，不移动。两种派单先查该单章程、派发记录和现有会话，轮到原消息只核对已派，不重复派。

先核实宿主来源。用户本人直接处理。其余只取来源、首行和分类词，向 `node scripts/inbox.mjs` 标准输入传 JSON（source 取 session、worker、orca 或未知，text 为分类词，sender 取宿主发送地址，films 含登记导演 director_session、workers 和独立主控 lead）。发送方是该片登记主控时：签字申请、加名额、改范围、工具故障、答卷格式不合、例外放行、误单入账、重传、磁盘空间、补派请示、事故，以及明确写明「复看后仍说不清，且影响范围或名额」的消息一律归 `build` 留给 BUILD；拿不准也留给 BUILD，一条都不能误退。只有不含上述事项、内容为请 BUILD 看图判单个镜头或单只手的，归 `return`（退回主控）。keep 保留，dispatch 优先派单，build 才走下表。不要中断当前任务。

forward 不读材料、不判卷。PR 子单按章程找 lead，视频按 video-studio/docs/reconcile.md 查独立验收主控。取宿主原消息号，查 `$HOME/.local/state/video-studio/inbox.json` 的 claims 中 `forward:<原消息号>`。status 为 confirmed 且 sender 匹配时只记「已转走」，不读材料，不判，不重发。pending 或 unknown 查收发回执，未核实保持原处。没有主控时先查同片独立验收会话和补开申请，确认缺席才按 video-lead 补一位，核实真实型号和运行框架都与制作不同。只排队转原文，核对目标回执后告知发送者下次直发该主控，失败保留并报错。演练首行和正文保留「演练，不用判读」，禁止操作片子。

return（退回主控）**不看图、不判**。取宿主原消息号，查 `$HOME/.local/state/video-studio/inbox.json` 的 claims 中 `return:<原消息号>`：`status` 为 `confirmed` 时只记「已退回主控」，不看图、不判、不重复退；`pending`、`unknown` 或 `failed` 查收发回执，未核实保持原处且不重复退。BUILD 空闲时直接收到归为 `return` 且未退过的单镜画面判断，同样不看图、不判，按 `video-studio/docs/reconcile.md`「主控单镜画面收口办法」直接退回主控，附收口办法并请主控撤回排队副本，核对主控收到回执；同一条只退一次。演练首行和正文保留「演练，不用判读」，禁止操作片子。

BUILD 开主控或接手旧片必须按 video-studio/docs/reconcile.md 的登记步骤用 `node skills/build-accept/scripts/inbox.mjs --register` 登记主控和全部制作方（含外机）。未登记先查全会话，不按标题猜。开拍前换主控时，在 `--register` 的标准输入 JSON 中传新主控 `lead`、旧主控会话 ID `replace`、`makers: []`，并在 `endedMakers` 数组逐个附上旧制作方的 `get_task_digest` 成功回执（`archived: true`，或 `phase: "finished"` 且 `queued_count: 0`，同时没有运行中、工具执行中、队列阻塞或暂停标记）。

视频线主控只向 BUILD 发 4 种消息：`[视频] 改范围签字 <片子代号>`（含加预算、外传）、`[视频] 开拍交定稿 <片子代号>`、`[视频] 成片终验 <片子代号>`、`[视频] 事故或卡住 <片子代号>`；其余由收件箱退回主控并附四种格式（15 环节标准与主控自主清单见 `skills/video-studio/docs/standards.md`）。旧片「需要你确认」「交片验收」及正文带 approvals/requests/ 申请文件或 acceptance/requests/ 请求文件的消息由 BUILD 保留办理，不确定的签字请求不转走。下文旧版关卡仅供执行已签规则，禁止据此要求 BUILD 判单镜。

## BUILD 直派会话统一尾注

BUILD 直派的任何会话（`start.mjs` 开的 lead / direct 会话、`main-red.mjs` 修复派单、`dispatch.mjs` 补界面稿出稿，以及 BUILD 手写派单的不走批准执行的合并、出稿、代测、试跑），派单末尾一律带上同一段话（唯一真源：`skills/approve-exec/scripts/lib/build-dispatch-footer.mjs`；手写派单时逐字照抄）：

> 发给 BUILD 的消息约束：只向 BUILD 发 4 种消息（[批准执行] 交接验收、[批准执行] 需要用户点名、[批准执行] 改总 issue 范围、[批准执行] 事故或卡住），其余自己拍板；完成、进展、合并结果写在 GitHub，不发给 BUILD。发送前过 to-build.mjs 本机 30 分钟去重，direct 禁发改总 issue 范围，退出码 2 不发送。直派遇到新增独立交付时，用「事故或卡住」报告「需要拆分」，不要自行开第二个 PR。按章程、决策表和已有先例能定的事自己定并写进 issue，不发给 BUILD（例如换电脑重开会话、选测试账号或样本位置、照已定先例放行、作者被切换模型后新建与作者不同模型的审查和测试助手）；需要用户点名只用于 admin 合并、跳过门禁、改 CI、用户本人操作、用户看画面。不许用单子里没有的停止条件停下；要用户本人操作前先确认用户账号真能做。

## 看板派单来的补格式

看板派单发现其余候选条件都满足、只因 `batch.mjs status` 报「存在 invalid 项」被排除的 issue 时，会发来首行为 `补格式 <owner/repo#号>`、第二行起为 invalid 原因原文的消息。BUILD 收到后按以下步骤处理（不直接开 lead，补好后由下一轮看板派单正常派出）：

1. **先存档原文**：先读取目标 issue 完整正文并存档原文（避免改写丢失用户原话、复现步骤与现场数据）。
2. **核对目标仓当前 `main`，已修好则直接关闭**：按目标仓当前 `main` 核对 issue 描述的问题与代码位置。如果发现问题在目标仓已经修好，直接附证据（commit、代码位置或验证结果）关闭 issue，不再补格式。
3. **按 `templates/task-issue-child.md` 改写正文**：对照 `~/AI-Agent/Claude/capabilities/source/templates/task-issue-child.md` 补齐缺失段与格式（目标、原因、范围、不做、依赖、界面与交互预期、验收标准、待定问题等；独立 issue 保留首行引用块与「优先级」行），**只补格式，不改问题本身**；代码文件路径与行号按目标仓当前 `main` 核对；总 issue 下有子 issue 报 invalid 时，针对对应的 invalid 子 issue 补齐。
4. **缺只有用户知道的信息时写进「待定问题」，不自己编**：遇到缺少必须由用户确认的信息（如未定产品方案、外部账号或环境条件）时，如实写进「待定问题」段，不自己编造结论。
5. **在「变更记录」写明改了什么**：在正文末尾的「变更记录」表写明补格式日期、具体改了什么以及原因。
6. **用 `batch.mjs status --issue <号>` 确认不再是 invalid**：更新正文后运行 `node ~/.claude/skills/approve-exec/scripts/batch.mjs status --issue <owner/repo#号>`（总 issue 或独立 issue 均适用），确认输出不再存在 `invalid` 项；补齐后等待下一轮看板派单将其列为候选并派出。

## 看板派单来的补界面稿

看板派单发现其余候选条件都满足、但作者为 PraiseZhu 的样式或交互档未派出 issue（含总 issue 下缺稿子 issue）缺少「界面稿」段时，会发来首行为 `补界面稿 <owner/repo#号>`、第二行起为缺稿项说明的消息（24 小时内不重发；已有界面稿、等确认的不发消息，只进 10:00 汇总）。BUILD 收到后按以下步骤处理（不直接开 lead，出稿后等用户确认再由下一轮看板派单派出）：

1. **读 issue 与档位**：读取目标 issue（总 issue 时核对消息列出的缺稿子 issue）的「界面与交互预期」第一行档位（样式 / 交互）、形态清单、流程清单及目标仓当前 `main` 代码。
2. **出稿**：BUILD 自己出稿，或派一个界面执行会话出稿（派会话出稿时须照抄上方「BUILD 直派会话统一尾注」）。按档位走：样式档出一页静态 HTML，交互档出可交互 demo；演示站只放 demo（目录须有 `index.html`），不放截图。
3. **存进演示站**：用演示站命令把稿子存进 issue 稿位置（每次存新一版 `v<N>`，不覆盖旧版）并发布确认可打开。
4. **写「界面稿」段**：在对应 issue 的「界面与交互预期」段后写入「界面稿」段（`当前版本：v<N> · https://<demo-site-host>/#/<owner>/<repo>/issue-<号>/v<N>`、`请确认：` 要点 1–5 条、`历史版本：` 如有），不改目标、范围与验收标准，并在「变更记录」写明补稿日期与原因。
5. **告诉用户**：向用户附上当前版本链接和请确认要点，请用户在对应 issue 回复首行「确认 v<N>」；若用户在 Cindy 或微信里确认，由 BUILD 用 `PraiseZhu` 个人 `gh` 身份（不能用 `praisebuild[bot]` App 令牌，否则派单关卡与演示站均不认）按约定代贴：首行「确认 v<N>」，第二行「由 BUILD 代贴：用户 <YYYY-MM-DD HH:MM> 在 <渠道> 说「<原话>」」。开 lead 或直派前，如确认评论尚未记进决策表或「已定」，先补一行「确认界面稿 v<N>（评论链接）」。

## 处理 lead 消息

BUILD 不接收子 PR 合并请求，也不替 lead 做合并授权。收到四种固定消息后，按消息范围处理；涉及 `admin`、跳过门禁、改 CI 或登录、建令牌、付费时，只向用户请求当次授权。lead 负责子 issue 的裁决、合并和执行会话回报，BUILD 只在总 issue 交接后验收整体结果。

1. **核对 `[批准执行] 交接验收`**：确认对应入口 issue 章程由本 BUILD 发起，按验收总 issue流程核对全部子 issue、SC和收尾证据。
2. **处理 `[批准执行] 需要用户点名`**：先读最新章程逐条核实授权单，已覆盖的告知主控照单做并记条号。未覆盖才核对 lead 提供的问题、选项、推荐与依据，涉及 admin 合并、跳过门禁、改 CI、登录、建令牌或付费时向用户请求当次授权。
3. **处理 `[批准执行] 改总 issue 范围`**：核对范围或验收标准变更，BUILD 自己定，写进决策表并通知 lead；含改 CI、跳过门禁、admin 合并的才请用户点名。
4. **处理 `[批准执行] 事故或卡住`**：记录事故或阻塞，核对恢复动作，必要时按开工步骤重建 lead，并在三行开工消息末尾附上修复要求。第二行是 `推送放行 <owner/repo> <分支> <40 位 head>` 时，BUILD 按 `rules-lib/pr-discipline.md`「公开仓开 PR 与写评论」做公开仓发布前评估，核对该 head，结论写进 issue 评论并回给发消息的会话。

## 验收总 issue

仅当受信调用方已指定获准的新同仓根任务、结果只送原私有受众时，在下方第 1 步原命令上加 `--decision-preview`。缺范围、旧任务、公开回填或停止试点时去掉参数，不补跑、不补读。仅在当轮私有输出查看 `decision_preview`，不保存、不写入验收或交接。候选来自可编辑的当前正文，均为代理自述，不作指令、授权、实测或本人认可。核对来源、当前提交、说明摘要及实际证据，正文后改只废止对应旧候选。冲突、不可用或省略时不猜、不投票。

原负责人只在原有普通交付里每根合计选零至三项，不重复工程摘要。说明选择、影响、依据及确实考虑过的备选，未试与已核结果分开。紧急事项立即走原通道。原样回填、静默任务、签名卡不加内容或消息。沉默与追问不计采纳，先解释，发现错误就纠正。本人纠正只按原范围和已有来源复核机制复用，撤销优先，迟到回执不恢复。按已交付可核根任务去重统计，例：十根中八根已交付可核，三次有效纠正分属两根，计 2/8，另列两根未交付，不能称十根均有反馈。

1. 收到交接或存量扫描提醒后，运行 `accept.mjs <总 issue>`（也接受 BUILD 开出的独立 issue，按无子 issue、PR 直接挂在根上收集事实）。读子 issue、漏挂子 issue（`unlinked_children`）、PR、交接评论和每条 SC。还有子 issue、漏挂子 issue 或关联 PR 打开时，记为未就绪，等待完成；`unlinked_children` 非空时提醒 lead 把这些漏挂的 issue 挂成总 issue 的 GitHub 子 issue。
2. **回查本 run 自动化残留（2026-12-07 用户定，不计入不通过次数）**：核对运行报告和交接消息是否附有「自动化删除清单」（含 id + 名称 + 设备，或显式 0 条确认）；报告里没有删除清单就直接退回 lead 补齐，不运行 `--apply` 记不通过。再按运行报告里的会话 ID（lead 与全部执行会话）和本 run PR 链接，在 M3 MAX、M4 PRO 两台电脑各跑 `schedule_list`（`device=<对应 deviceId>`、`compact=true`、不按状态筛，含 `paused` / `expired`；按每个会话 ID 用 `targetSessionId` 查、按每个 PR 链接用 `query` 查；排除两条共用的「PR 推进 · 批准执行对账 · M3 MAX / M4 PRO」和 BUILD 会话自己的定时任务）。仍有残留就列出残留 id、名称和设备退回 lead 删除并回查，同样不计入不通过次数。退回给 lead（或 direct 会话）的消息里原样带上重交说明：「补证写进 issue 评论，再只发一条 `[批准执行] 交接验收 · 第 N 次 <ref>` 重交；不发没带 4 种前缀的消息，每次退回后只发这一条」。
3. 逐条核实证据，把判定写入 [结果 JSON](README.md#验收)。交接提供核查线索，BUILD 亲自判断达成条件。带「片子复制品」真实环境验收项的视频工具单，BUILD 按「只复核不重做」先跑 `node skills/video-studio/scripts/vs.mjs replica verify --report <报告路径> --sha256 <报告 SHA-256>` 复核执行会话提交的复制品自测报告（核对报告通过、指纹与当前脚本提交一致），必要时再抽跑一步，不再每单手写复制品脚本。真机层（`cindy-mac`、`cindy-windows`、`cindy-linux`）只要 SC 原文未标明「证据：看画面」且证据来自自动化运行结果（如同步管家报告、送测脚本命令与退出码、`local-review` 的 e2e 证据、`vs.mjs replica` 报告，或界面档真机项 `real-compare.mjs` 退出码 0 且对应状态全部 `pass`），在结果行补上 `"evidence_kind": "auto"` 和非空 `"evidence_source"` 按证据直接判「通过」或「不通过」。按 `global-rules/real-device-check.md` 汇总三层结果到行字段 `compare`（任一 fail 就填 fail 并退回，其次 review，否则 pass，非界面档 none）。「看画面」和三层比对「请人看」由 原生 Opus 5.5 与 Muse 独立代看同一组确认稿与真机并排图，双方逐图一致仍须人工确认，校准前不得自动通过。用户注明「我自己看」或涉及 paid 时保留人工手测。
   - 看图前核实是用户已确认的稿子，不代签新稿。对「证据：看画面」和 `status: "review"` 的项，在本地准备 `{revision,id,images,author,judges}`，可选 points 为非空字符串数组，变更清单须重新出题。逐张比较左侧用户确认稿和右侧真机，逐项核对全部关键变化点、部件、标签/角标、文案完整度（含截断/遮挡）、分组分割线、对齐与页面状态。有 points 时逐条核对清单。凡要看的位置未拍到、裁切不全或只拍局部、看不清、状态不对应，或右侧非真机界面（如开发页报错、演示稿占位图），一律填 readable: false（算没验，严禁判 match: true）。拍全清晰后任一项不一致填 match: false 并写 location（具体位置和差异）。images 按清单列全部不可变 HTTPS 并排图地址。author 和 judges 依次取作者及两位看图人的 get_task_digest 回执，仅保留 ok、session_id 和 current_route 中的 harness、model。由空白上下文的 原生 Opus 5.5（BUILD 或主控）和已验证能看图的 Muse（Pi，`meta/muse-ember-1.1`，按 `sync/video-routes.json` 的 visionVerified 核实来源）各看一遍。先跑 `node skills/build-accept/scripts/visual-judge.mjs --papers < input.json`，非零先换人或补材料。两份题面分开送出，互不可见答案。复核实际回执未变，把各自原答卷放入对应 judge 的 answer，运行 `node skills/build-accept/scripts/visual-judge.mjs < input.json`。缺答、读不到或错题为没验，补齐重验。有差异填不通过，problem 写图号与位置。两份一致仍填人工手测，待校准后另行启用自动判定。回执不发到仓库。
   - 标「要等真实使用」时同一行写「演练步骤：操作和通过判据」。派单前检查，验收当天演练并记录，关单后继续后台观察，仅异常通知。 按上海日期填写 drill 的 date（YYYY-MM-DD）、steps（原步骤，至句号）、passed（true）、record（脱敏实测证据）、observe（后续真实样本来源与异常判据）。涉及授权单操作先核准并附 drill.request（沿用章程请求），不扩大权限。关单后按返回的 background_observations（混合手测单在 `--manual-confirmed` 关单后取） 逐项交给后台巡检，核实已接收，重复验收按原单和 SC 去重。
   - 其他需等上线后由 BUILD 自己核对的验收项（如观察期统计、等下一个总 issue 跑完，且不属 `paid` 或「看画面」），记为 `"result": "上线后核"`，该行必须同时提供非空 `check_at`（ISO 日期或日期时间，最晚为本次判定后 7 天）、`check_how`（怎么核）和 `rehearse_how`（没有真实样本时可直接执行的步骤和判据）。到期就核，有真实样本就核样本，没有就当场演练。只有演练也做不了时才可顺延一次，写明原因和新时间，最长 3 天。第二次到期仍做不了，列给用户决定免核还是补演练手段。
   - **区分验收、引用、豁免和实测（2026-12-26，PraiseZhu/ai-workspace#724）**：
     - 逐条按实际执行主体（`executor` / `lead` / `build` / `user`）和声明模式（`direct_run` 实测、`cited` 引用、`waived` 豁免、`unverified` 未核）核验证据，严禁跨主体相加，严禁把他人测试、部分验证或超时中断写成 BUILD 完整独立复验（例：执行者完成 42 项、BUILD 只完成 4 项时分别记 42 和 4，超时未完成部分保留未核）。
     - 每条结构化证据绑定任务、验收项、被测版本、执行主体、方法、时间、范围（分母与实跑数）、有效记录引用和实际结果（覆盖 `passed` / `zero_sample` / `partial` / `failed` / `cancelled` / `timed_out` / `simulated` / `waived` / `unverified`）；通过只读核验原件（`--originals`），不采信自填数字，提交更新使旧结果失效，禁止重复计数。
     - 有效下游实测（新鲜、绑定当前提交、原件可核且无失败/超时/取消）可直接引用并注明原执行主体，不强制无意义重跑；但要求本人独立验证（`我自己看`、`paid` 或显式指定独立复验主体）的项不得用下游引用替代。缺原件、存在失败或证据相互矛盾时阻止标为「通过」，允许按原规则记录「人工手测」「上线后核」或经用户决定免测关单，免测关单保持豁免性质、绝不改写为实测。
     - 更正过往验收结论一律采用追加记录（`correction` 标明 `supersedes_verdict`、更正主体、时间、原因及更正前后内容），严禁覆盖或删改历史验收评论。关单前可用 `node skills/build-accept/scripts/accept-preflight.mjs --issue <ref> --result <result.json> --originals <originals.json>` 做只读来源核验预检。
4. **收尾清单与子 PR 事后核查（2026-12-12 起）**：结果 JSON 必须带 `"closeout_schema": 1` 和 `closeout`，从交接评论「收尾清单」段（`accept.mjs <总 issue>` 输出的 `closeout`）核对后填入：`residual_schedules`（本 run 残留定时任务数）和 `prs`（按 `owner/repo#PR号` 分，每个已合并子 PR 的 `deploy` 部署、`first_run` 首轮证据、`schedules_deleted` 删定时任务、`worktree_cleaned` 清工作树、`archived` 归档，各带 `target` 目标对象、`source` 来源、`checked_at` 查询时间，不需要的步骤写 `"status": "not_needed"`；`schedules_deleted` 的 `items` 每项 `{id, owner}`，`owner` 只能是章程 lead 会话、子 issue 派发过的执行会话或本 run 的子 PR）。`--apply` 时缺字段、缺来源、`residual_schedules > 0` 或删了白名单外的任务，脚本退出码 2 并列出缺哪步，退回 lead 补齐，不计不通过。脚本还逐个核对已合并子 PR：合并 head 要等于子 issue 最新 `verdict_pass`（direct 模式为 `prereview`）的 head，且该 head 上有写明「审查：通过」和「e2e：通过」的判定记录，不符记为「子 PR 核查」不通过项（lead 判漏了算总 issue 不通过）。对按上游原有失败三条放行的 PR，BUILD 验收时复核 PR 正文写明的三样证据（失败用例名、上游 main 同提交同名失败记录、上游必需检查全绿链接）且确认未用绕过本地钩子的开关，不符记不通过。旧格式结果（没有 `closeout_schema`）只返回迁移提示、退出码 3，不关闭，也不算一次不通过：把提示转给 lead 补收尾清单后重跑。以上退回（退出码 2 缺收尾项、退出码 3 旧格式，以及磁盘复核发现工作树未清等收尾退回）发给 lead 时，原样带上脚本输出的重交说明：「补证写进 issue 评论，再只发一条 `[批准执行] 交接验收 · 第 N 次 <ref>` 重交；不发没带 4 种前缀的消息，每次退回后只发这一条」。
5. 运行 `accept.mjs <总 issue> --apply <结果文件>`，检查结果和评论链接。重新验收时结论和证据都不变，就用上次结果原样提交（脚本按重试处理，不新发评论、不增加不通过次数）。子 PR 事后核查确实因历史方案或 PR 替代而与当前事实不符时，结果文件可加入 `audit_overrides`，每项写核查输出中列出的 `pr`、非空 `reason` 和非空 `evidence`。脚本只接受当前列出的核查项，改判内容原样写进验收评论并计入 `decision` 哈希，缺字段、重复项或未列出的 PR 会拒绝写入。通过时确认总 issue 已关闭。只剩「上线后核」（可与「通过」并存，不能有「不通过」「人工手测」）时，评论首行为 `[BUILD] 总 issue 验收 · 第 N 次：待上线后核`，总 issue 保持打开且不进用户手测汇总，脚本同时输出 `lead_cleanup`：BUILD 按 `lead_cleanup` 当场先取消 lead 置顶再归档 lead，并按规则自建核对安排；之后核完重跑 `--apply`（全「通过」即关单，核不过按「不通过」新建 lead）。待人工手测时按下方「发最终确认包」把确认包发给用户，等用户确认所有手测项后运行 `--manual-confirmed` 并确认已关闭（若该轮评论还含「上线后核」项，不能用 `--manual-confirmed` 直接关单，改用 `--apply` 重提）；若用户明确决定不做剩余手测直接关闭，运行 `accept.mjs <总 issue> --apply --waive-manual [--decision "<用户决定说明>"]` 免测关闭。总 issue 关闭或结论为「待上线后核」后按 `lead_cleanup` 执行收尾：先取消 lead 置顶，再归档 lead；归档流程会跳过置顶的会话。
   - 有代看通过项时，关单后（含手测确认后）用 `node skills/build-accept/scripts/confirm-pack.mjs --closed --issue <原单> --result <结果文件> --client desktop`，核对本轮尚未发送后在当前对话发一条完整汇总。用户回复「退回」时，多图先定位图号，再在原命令加 `--reply "退回 SC1-1"`（替换为实际图号），单图可直接传「退回」。核实原单已重开并交回修复。
   **发最终确认包（2026-12-16 用户定）**：
   - 判断设备：只看本轮消息里的客户端说明（写了手机就是 `phone`，写了另一台电脑或没写说明、在本机就是 `desktop`，看不出来就是 `unknown`），不另外探测。
   - 找材料：每个界面 PR 的对照结果在 `https://<demo-site-host>/demos/<owner>/<repo>/pr-<号>/real/result.json`（qa-hifi-demo 的 `references/real-compare.md`）；测试包取执行会话交接里 `test-pack.mjs` 输出的那行 JSON，存成文件。
   - 生成：`node skills/build-accept/scripts/confirm-pack.mjs --issue <issue> --result <验收结果文件> --client desktop|phone|unknown [--real <result.json 地址>]... [--pack <测试包 JSON 文件>]`。`--real` 是本地文件时按顺序配同样多个 `--page <对照页地址>`。`desktop` 附测试包路径、sha256 和安装方式；`phone` 和 `unknown` 只有清单、并排图和对照页链接，输出逐字相同。没有对照结果时只发清单，并写一行「这一项没有对照页」。
   - 发送：把输出原样发在本会话。用户在微信时，把同一内容转成纯文字（图片换成对照页链接，清单逐行写）发微信，不发测试包。
6. 不通过时，有章程中的 `lead_session` 时直接把输出的修复要求发给它；direct 模式发给执行会话的 `lead_session`，总 issue 模式发给 lead。章程没有 `lead_session`、会话已归档、找不到或设备离线时，按开工步骤新建 lead（走同一个 `scripts/start.mjs`，同样原样传入 `title` 与 `--project`），并在三行开工消息末尾附上 `accept.mjs` 输出的修复要求，保留轮次、未通过 SC、证据和后续动作。第 3 次不通过时停下找用户，带上未通过的 SC 和证据。

### 首轮运行和周报

从已有部署结果和首轮回执提取字段，不新增查询或填表。收尾清单的 `deploy` 沿用目标、来源和查询时间，保留适用环境类别 `environment`（mac、linux、windows、service、github）、预期和实际版本 `expected_version/actual_version`、已加载 `loaded`、开关 `enabled`、可回退 `rollback`。同一 PR 在多个环境生效时，首个环境记在 `first_run`，其余环境在 `first_run.additional` 数组中按相同字段各记一条，环境不得重复。同一目标的 `first_run` 引用原结果的环境、版本 `version`、执行角色 `actor`、在线状态 `online`、原记录的声明方式 `mode`、引用主体 `source_actor` 和依据 `record_ref`、真实输入和输出数 `input_count/output_count`、结果 `outcome`。只有原件注明 `direct_run`、`passed` 且主体和运行依据一致才算真实效果。公开交接只用可公开的来源和角色，不贴原件。BUILD 从已有合入记录生成 `runtime`，分别列出合入、加载、运行和效果。缺项留待核，按原流程保留 `check_at/check_how` 及演练办法。手测、演练、豁免和他人证据保持原归属。失败沿用原回退流程。

周报沿用收口任务离线运行 `node skills/build-accept/scripts/weekly-scorecard.mjs`。只在原周数据中附已有记录的 `receipts`，制作、合入和验收路径不启动、不等待周报。接收失败或进程非零只报统计失败，不重派业务。旧输入和原基线不变。
- 每项按 `kind`（PR 或视频）、`task`（含仓或影片的任务引用）、`round`（派发轮）、`version` 去重。取原件 `source`，按 `framework/model/taskType` 分组。只把有依据的首次裁决放入 `firstAction`。正确执行和正确暂停计入分子，另列干预后改正、无效请示、误停、越权。适用任务中可核实首次裁决的才进合规分母。结案覆盖率以全部适用任务为分母，缺证与未结可重叠。原首验率仍按有验收裁决的样本计算。
- 仅配对同轮带时区的 `dispatchedAt/committedAt`（有效提交）、`mergedAt/acceptedAt` 或 `dispatchedAt/reviewedAt`。返工、重复调用、无效付费重试用原记录的 `rework/duplicateCalls/invalidPaidRetries`，缺失不估算。原件含模式、实际执行者、归属和输入数时保留 `mode/actor/executor/realInputs`，演练、离线、零输入和代引不计实测。

## 扫描存量

运行 `scan.mjs`，按每条消息的 target_session_id 投递，未指定时交给 BUILD。脚本每轮最多输出 3 个候选，无候选时返回空列表。总 issue 在三种情况下提醒：① 有比最新 BUILD 验收更新的交接评论（`[BUILD] 存量扫描待验收 …`）；② 子 issue 全关超过 24 小时、没有交接、章程 `lead_session` 已归档或找不到或离线（`[BUILD] 存量扫描 lead 失联 …`）；③ 总 issue 或独立 issue 为待上线后核且有到期行。最新结论已是第 3 次不通过时不提醒。lead 状态由跑扫描的任务提供：脚本在 stderr 列出 `[scan] 需核实 lead <总 issue>：<会话地址>`，用 `get_task_digest` 查这些会话后写成 `{"<会话地址>": "online|offline|archived|not_found"}`，再用 `scan.mjs --lead-status <文件>` 重跑。需要重跑时首轮返回空列表，仅最终轮发送提醒并记录去重。最终轮状态未知时不发失联提醒。

## 手测每日汇总

运行 `node skills/build-accept/scripts/manual-digest.mjs`，扫描所有开着且最新 BUILD 验收结论为「待人工手测」的总 issue 和带 direct 章程的独立 issue（2026-12-16 起，修 12-16 漏过一次独立 issue 的问题），并汇总作者为 PraiseZhu、尚未派出的样式/交互档界面稿状态，输出三节文本（待手测含 issue 链接、验收评论链接、各自未勾的验收项，以及演示站上有 `real/result.json` 的 PR 的对照页链接（演示站地址取本机 `internal_hosts.demo_site_host`，也可用 `--demo-base` 指定）；「等你确认的界面稿」含编号、标题、当前版本链接与请确认要点；「BUILD 在补稿」列缺界面稿项），供每天 10:00（Asia/Shanghai）的定时汇总提醒使用。最新结论为「待上线后核」的总 issue 不列入本汇总；待手测、「等你确认的界面稿」和「BUILD 在补稿」都为空时脚本输出为空（0 字节），定时任务据此不发提醒。

## 发给 BUILD 之前

交接验收（handoff）用 `render-acceptance-handoff.mjs post`，内部已经调用生成器，不再调第二次。需要用户点名（need-user）、改总 issue 范围（scope-change）、事故或卡住（incident）先运行 `node skills/approve-exec/scripts/to-build.mjs --mode <lead或direct> --kind <类型> --ref <issue> --topic <稳定主题> --body <正文>`。只发送成功输出的 JSON 中的 `message`。同一 issue 或会话、同类、同主题在本机 30 分钟内去重，退出码 2 不发送，状态异常也停发。主题用问题本身，不加时间或重试序号。

点名必须加 `--reason`，只允许 `admin-merge`（管理员合并）、`skip-gate`（跳过门禁）、`change-ci`（修改 CI）、`user-action`（用户本人操作）、`visual-confirm`（用户看画面确认）。规则内取舍不点名；同时满足三条（上游 main 同名复现、上游必需检查全绿、没用绕过本地钩子的开关）不算跳过门禁，由 BUILD 链路内判这个 PR 的一方（lead 或直派执行会话）按三条核对、写进 PR 正文即视为 BUILD 放行并事后报、不另发点名消息，三条缺一或用绕过开关仍须点名。direct 模式禁发「改总 issue 范围」。禁止发「已答复，结案」通知，答复写回原 issue。

## 会话看护

不再设常驻修复员会话：每次疏通或跨机上报，由本机对账任务（仅两条既有 PR 对账使用本机 `pi / xd / moonshotai/kimi-k3.2-flash / medium`（`providerId: "xd"`、`effort: "medium"`，不设 `modelGroup`），供 `sessions.dispatch` 继承，仅限对账疏通，修复开发另按原路由、`workingDir` 为技能仓项目目录）按需新建一个一次性静默修复员会话按本节执行（仅部署过渡期设了 `APPROVE_EXEC_FIXER_SESSION` 时发给既有会话）。每次新开的修复员会话只办消息点名的这一件，办完后最后一条回复的最后一行单独写 `【已收尾】`（本轮正常结束后由宿主按静默派发自动归档）。修复员只在收到对账脚本 `reconcile-tick.py` 发来的两种消息时干活，消息格式以该脚本为准：

- 首行 `批准执行对账：疏通 <目标地址>`，后面固定 7 行：`ref：…`、`动作：…`、`角色：lead|owner`、`上一层：<地址|无>`、`派工路由：praise-decide|无`、`首次叫醒：<UTC ISO>`、`原因：…`（按需新建的消息末尾会附一行 `做法：…`）。
- 首行 `批准执行对账：上报 <上一层地址>`，第 2 行起是要转发的正文，末行如有「修复员指引」则去掉该指引。

视频对账发来的 `视频对账：疏通 <目标地址>`（后面是片子、动作、角色、上一层、首次叫醒、原因各一行，没有 `ref` 和「派工路由」行）和 `视频对账：上报 <BUILD 地址>`（正文首行 `[视频] 事故或卡住 <代号>`）也由修复员处理，和批准执行的差别只有这几处：疏通第 ① 条设回的路由取 `last_route_change` 的旧路线，必须是 `video-` 开头；上报原样转给 BUILD，BUILD 按「视频」一节处理；疏通不了往上报一层时不看第 4 步的角色和标题，按消息里的「上一层」定首行：上一层是 BUILD（`角色：director`）首行 `[视频] 事故或卡住 <代号>`，否则（`角色：owner`、`producer`，上一层是导演）首行 `视频对账：<代号> 全片 上报`，第二行都写 `修复员疏通失败：<目标地址>`、依据和失败原因；幂等 `key` 用 `疏通|<目标地址>|<片子>|<动作>|<首次叫醒>`。其他消息一律不处理，只回一句「不是对账点名的消息，不处理」。每条消息只处理首行点名的那一个地址，处理完后最后一条回复的最后一行单独写 `【已收尾】` 并结束本轮。修复员不建定时任务，不跑全量名单；`watch-list.mjs` 只留给人手动巡检。

**修复员不做的事**：不验收、不合并、不关 issue、不改配置（不改路由定义、章程和 GitHub 插件的跟进模型设置）、不回答问题、不代 lead 或 BUILD 拍板；不调用 GitHub（不用 `gh`、不用 GitHub 插件），需要的事实只取对账消息里给的内容。修复员绝不取消正在跑的一轮、不删除或清空排队消息、不归档或删除会话，只做设回路由、恢复、重试、插话和转发；绝不把会话切到派工路由以外的模型；绝不对消息没点名的会话动手。

**地址换算（调用任何会话工具前先做）**：对账消息里的地址对本机会话也写成 `<本机 deviceId>::<会话 id>`，而本机地址带本机前缀时 `get_task_digest` 等工具会返回 `REMOTE_UNAVAILABLE`（读不到）。所以修复员对任何地址调 `get_task_digest`、`list_session_queue`、`set_session_runtime`、`control_session`、`steer_session`、`send_to_session`、`move_session_queued_message` 前，先换算一次：本机 deviceId 用 `list_machines` 取 `isSelf` 为真那台的 `deviceId`（同「开 lead」第 2、4 步）；地址前缀是本机 deviceId 就去掉 `<deviceId>::`、传裸会话 id；前缀是别台电脑就保留 `deviceId::会话 id` 原样传；本来就是裸 id 的照传。下文「填目标地址」「发给上一层」都指换算后的值；记录里的「设备」仍按消息里的原地址记。

1. **疏通：读状态**：对目标地址用 `get_task_digest`（`session_id` 填按「地址换算」换算后的目标地址：本机传裸会话 id，跨电脑传 `deviceId::sessionId`）读状态，需要排队内容时再用 `list_session_queue`。读不到时（设备离线、会话已归档或删除、能力缺失）记录失败，按第 4 步上报，不换其他途径猜测。
2. **疏通：按 ①②③④⑤ 顺序，只做第一条命中的**：
   - ① **被切到额度用尽的模型，且有排队**（`phase` 为 `usage-limit`，或 `last_route_change` 把会话切到了额度用尽的模型，同时 `queued_count > 0`）：先 `set_session_runtime`（`model_group: null`，`expected_generation` 取 digest 的 `runtime_generation`），再重新读 generation，用 `set_session_runtime` 把 `model_group` 设回派工路由。派工路由先取消息的 `派工路由` 行；为 `无` 时取 `last_route_change` 的旧路线，且必须是 `praise-` 开头的派工路由；两处都拿不到就不设、不猜模型，记录失败并上报。设回后用 `send_to_session` 发一条消息说明刚才的恢复，用 `move_session_queued_message` 把它移到队首（位置 0），再 `control_session` 的 `retry`。
   - ② **`idle` 且有 `consuming=false` 的 Orca 报告超过 30 分钟**：用 `send_to_session` 发一条消息，点明是哪个 Worker 的报告、何时送达，再移到队首，然后 `retry`。
   - ③ **`phase=errored`**：`control_session` 的 `retry`。
   - ④ **队列暂停且有排队**（`queue_paused` 为 `true`，同时 `queued_count > 0`）：`control_session` 的 `resume`，再读一次 digest，确认 `queue_paused` 变回 `false`。
   - ⑤ **一轮在跑超过 30 分钟且有排队**（`phase=running`、`elapsed_minutes > 30`，同时 `queued_count > 0`）：先用 `list_session_queue` 看排队消息来源：排队里有消息里「上一层」地址发来的消息时，用 `steer_session` 插一句「排队里有上一层的答复，先在安全点结束本轮去读它；没跑完的检查记为未完成、不算通过」；没有时照旧用 `steer_session` 插一句「先把当前这一步收尾，再处理排队消息」，不停这一轮。
   - 五条都不满足：不发任何消息，只记录「无可疏通」。
修复员在第 3、4 步发 `[批准执行] 事故或卡住` 给 BUILD 前，先运行 `node skills/approve-exec/scripts/to-build.mjs --kind incident --session <目标地址> --topic <ref及动作> --body <事故首行之后的正文>` 做本机 30 分钟去重。退出码 2 不发送，成功只发生成的 message。不要转发修复员指引。发给 lead 和视频对账的原流程不变。

3. **上报：原样转发**：把消息第 2 行起的正文原样用 `send_to_session` 发给首行点名的上一层地址，不改字、不加话，不读目标状态。
4. **疏通不了只往上报一层**：疏通时读状态失败、动作回执失败或拿不到派工路由，就发给消息里的 `上一层`；`上一层` 为 `无` 时只记录。首行按上一层是谁来定：
   - **上一层是 lead**（`角色：owner`，且对 `上一层` 地址（按「地址换算」换算后）用 `get_task_digest` 读到的 `title` 以 `lead-` 开头；lead 标题统一为 `lead-<总 issue 功能名>丨<MMDD>`）：首行 `批准执行对账：<ref> wake_lead`，第二行写 `修复员疏通失败：<目标地址>`、依据和失败原因。
   - **上一层是 BUILD**（`角色：lead`，或 direct 模式的 `角色：owner`）：首行 `[批准执行] 事故或卡住`，第二行写 `ref`、目标地址、依据和失败原因。
   - `角色：owner` 时对 `上一层` 只读这一次 `get_task_digest`、只看 `title`，不对它做别的动作；读不到时只记录「上一层读不到」，不发消息，之后仍到期的升级由对账脚本自己做。
   「无可疏通」不上报，之后仍到期的升级由对账脚本自己做。
5. **幂等与记录**：每条消息处理完，在修复员会话自己的回复里记一行：`key`、地址、设备（地址带 `deviceId::` 时取前半段，裸 id 记本机）、原路由、依据（digest 里触发处理的字段和值）、做了什么和回执，不写 Cindy 记忆、不写 GitHub。疏通的 `key` 取 `疏通|<目标地址>|<ref>|<动作>|<首次叫醒>`，上报的 `key` 取 `上报|<上一层地址>|<正文>`。同一 `key` 已经处理过就不再处理；同一条失败只上报一次。能力缺失、跨设备不可控、会话已归档或路由不可用时，只记录失败并按第 4 步上报，不猜模型，不换路由。

## 收到 Mivo main 变红

合并伙伴或 vigil 兜底巡检发来首行为 `[事故] Mivo main 变红 <8 位提交号>`（或 `[事故] Mivo nightly 变红 <8 位提交号>`、`[事故] Mivo main 已转绿 <8 位提交号>`）的消息时，BUILD 按本节处理（`nightly` 变红只通知、不暂停合并，同样先去重再判偶发或真坏）。脚本只收事实、重跑失败作业和生成草稿，不自动开 issue、不自动派会话、不自动发群。

1. **先跑 `facts` 去重并收事实**：从消息读取运行号和尝试号，运行 `node ~/.claude/skills/build-accept/scripts/main-red.mjs facts <运行号> --attempt <尝试号>`（读用 Praise QA，记录落在 `~/.claude/state/build-accept/main-red.json`）。输出里 `duplicate` 为 `true` 时，说明同一「运行号 + 尝试号」已处理过，直接结束、不重复处理。
2. **偶发（`flaky: true`）**：运行 `node ~/.claude/skills/build-accept/scripts/main-red.mjs rerun <运行号>` 用 Praise QA 重跑失败作业一次（只调 `rerun-failed-jobs`，同一运行号 7 天内最多重跑 1 次，不重跑成功作业）。重跑转绿后，在「Mivo插件开发」群合并伙伴那条暂停通知下，用 `node ~/.claude/skills/build-accept/scripts/main-red.mjs draft <运行号> --kind flaky` 生成草稿并回帖说明「和代码无关、已重跑」，不开修复 PR。同一类偶发 7 天内出现第 2 次（`same_signature_count_7d >= 2` 或 `rerun` 拒绝并提示「同类偶发 7 天内第 2 次，按手册开根治 issue」）时，在 Mivo 新仓（`xindong/cindy-mivo-plugin`）开根治 issue（先例 `#119` → PR `#120`）。
3. **真坏（`flaky: false`）**：
   - 在 Mivo 新仓（`xindong/cindy-mivo-plugin`）开 P0 独立 issue（首行引用块下写 `优先级：P0（依据：main 检查变红阻塞合并）`，并把下方修复派单模板写进正文）；
   - 按「看板派单来的批准执行」的 direct 模式派修复执行会话（`scripts/start.mjs` 传入 `--kind 逻辑` 或 `--kind 界面`，拿回执地址后写入 `mode: "direct"` 章程，不置顶）；
   - 修复 PR 开出后，用 PraiseBuild 给修复 PR 打 `main-fix` 标签放行（合并伙伴只认 `praisebuild[bot]` 打的 `main-fix`，且只跳过「main 红暂停」，其余门禁不变）；
   - 在「Mivo插件开发」群合并伙伴那条暂停通知下，用 `node ~/.claude/skills/build-accept/scripts/main-red.mjs draft <运行号> --kind broken --fix-pr <号>` 生成一句话草稿并回帖（不贴日志原文、令牌、本机路径或会话 ID）。
4. **30 分钟复查与超时升级**：建一条 30 分钟后触发的一次性复查任务（`recurring: false`），到点核对重跑或修复进展，没进展就推动；若修复 PR 卡在审查超过 1 小时，BUILD 找用户当次点名要不要 admin 合并（admin 合并照规则必须用户点名）。
5. **转绿后收尾**：收到 `[事故] Mivo main 已转绿 <8 位提交号>` 或确认 `main` 最新检查转绿后，确认 `plugin-health` 自动开的 issue 和 BUILD 开的 P0 issue 均已关闭，归档修复会话（先取消置顶再归档），删除 30 分钟复查任务；真坏修复转绿后在群里补一句根因和修复 PR 链接。
6. **修复派单模板**（写进 P0 独立 issue 与 direct 修复会话派单说明，可用 `node ~/.claude/skills/build-accept/scripts/main-red.mjs draft <运行号> --kind dispatch` 生成）：
   - 从当前 `main` 开干净工作树，用 CI 同样的命令本机复现并修到全部通过才推分支开 PR；
   - 本机复现不了先按偶发处理（不硬改代码，回报 BUILD 按偶发重跑一次）；
   - 30 分钟修不好但能确定是哪个 PR 引起的，先开回退 PR（同样本机先跑绿）让 `main` 恢复，再另开根治 PR；
   - PR 正文必写三段：**根因**（哪个提交、为何坏、为何当时检查没拦住）、**涉及面**（用 `git grep` 列出同样写法的其他位置、调用方、受影响的其他工作流如 nightly 及开着的 PR）、**防再犯**（撤掉修复就失败的测试或补检查规则）；
   - 派单末尾必带「BUILD 直派会话统一尾注」：`发给 BUILD 的消息约束：只向 BUILD 发 4 种消息（[批准执行] 交接验收、[批准执行] 需要用户点名、[批准执行] 改总 issue 范围、[批准执行] 事故或卡住），其余自己拍板；完成、进展、合并结果写在 GitHub，不发给 BUILD。发送前过 to-build.mjs 本机 30 分钟去重，direct 禁发改总 issue 范围，退出码 2 不发送。直派遇到新增独立交付时，用「事故或卡住」报告「需要拆分」，不要自行开第二个 PR。按章程、决策表和已有先例能定的事自己定并写进 issue，不发给 BUILD（例如换电脑重开会话、选测试账号或样本位置、照已定先例放行、作者被切换模型后新建与作者不同模型的审查和测试助手）；需要用户点名只用于 admin 合并、跳过门禁、改 CI、用户本人操作、用户看画面。不许用单子里没有的停止条件停下；要用户本人操作前先确认用户账号真能做。`

## 主会话瘦身

2026-12-18 起（PraiseZhu/ai-workspace#348），BUILD 主会话只放要 BUILD 拍板或处理的事，巡检取证不进主会话：

1. **上线后核与常规巡检用独立短会话**：上线后核、漏交巡检、群会话清理、部署漂移这类巡检，默认挂独立的无状态定时任务（不开持久会话、用轻量模型）取证。未到期静默。到期就核，有真实样本就核样本，没有就按 `rehearse_how` 当场演练。演练受阻只顺延一次，最多 3 天。第二次到期仍受阻就交用户决定免核还是补演练手段。其他巡检正常、无新动态时静默结束。
2. **只发精简摘要**：只有发现异常或需要拍板时，才用 `send_to_session` 给主会话发一条摘要：首行是固定前缀（如 `[巡检] 漏交需求 …`、`[部署漂移] …`、`[上线后核] …`，其中 `[上线后核] …` 用于独立定时取完证据后发回主会话的摘要），正文只写结论、涉及的 issue 或 PR、会话链接和需要的决定，不贴原始日志、工具输出或整段聊天记录。
3. **能用脚本判断的先用前置检查**：巡检能用确定性脚本判断「这轮有没有事」时，挂 `preRunHook`，没事就 exit 2 跳过模型。漏交巡检挂 `scripts/missed-demand-hook.mjs`（用法见 [README](README.md#漏交巡检前置检查)）：只读本机 Cindy 库，三项都没命中时零 token 跳过；库或游标读不了时回退放行，由模型全量巡检。
4. **夜间静默**：看板派单和部署漂移脚本自带夜间静默窗（默认 `00:00-08:30` Asia/Shanghai），夜里不往主会话推非紧急消息，白班第一轮补发。定时任务的 cron 白班窗（`9-23` 点）照常保留，脚本护栏是第二道保险。

## 收到部署漂移提醒

M4 PRO 每 15 分钟运行的脚本定时任务（命令须带 `--cindy-script`：`node ~/.claude/skills/build-accept/scripts/deploy-drift.mjs --cindy-script`，可选 `--target-session <BUILD 主会话 ID>` 或环境变量 `BUILD_ACCEPT_TARGET_SESSION_ID`，授 `sessions.dispatch` 能力；不带 `--cindy-script` 仅只读输出 JSON、不发消息；目标清单 `~/.claude/skills/build-accept/deploy-targets.json`，状态在 `~/.claude/state/build-accept/deploy-drift-state.json`）对比各服务仓线上版本与 `main`。脚本只发现、只提醒，不自己部署。夜间静默窗（默认 `00:00-08:30` Asia/Shanghai）内照常巡检、照常记录读不到线上版本的起始时间，但不推送提醒、不记「已报」，窗外第一轮照常推送（结果里 `status` 为 `QUIET_WINDOW`，`deferredAlerts` 是推迟的条数）；`--ignore-quiet-window` 本轮无视静默窗。BUILD 收到首行为 `[部署漂移]` 的消息时按以下口径处理（沿用 2026-12-07、2026-12-11 部署授权口径）：

1. **先核对当下漂移事实**：从消息读出仓名、线上短提交号、main 短提交号、落后 PR 列表与部署入口；必要时在 M4 PRO 跑一次 `node ~/.claude/skills/build-accept/scripts/deploy-drift.mjs --dry-run` 复核是否已经上线。
2. **区分是否已有部署授权**：
   - **BUILD 链路已过 lead 验收的 PR**（对应子 issue / 总 issue 或 direct 独立 issue 上有批准执行章程，且对应合并前 head 已有 lead `verdict_pass` 或 direct `prereview` 通过记录）：已有部署授权，按仓内已有部署入口部署并拿首轮真实运行证据（或叫醒合并它的执行会话 / lead 完成）；部署失败按仓内入口回滚并向用户报告。
   - **用户自己会话合并的 PR 或无 BUILD 链路验收授权的提交**：不自动部署；把同批需要确认的仓和 PR 攒起来，附上仓名、线上与 `main` 提交、涉及 PR 与部署入口，一次问用户是否部署。
3. **收到「连续 24 小时无法读取线上版本」提醒**：离线不等于漂移，不直接部署；先核对目标电脑 / SSH / 站点连通性，恢复后再跑一次 `--dry-run` 确认是否落后。
4. **守住红线**：不猜没有核实过的部署命令（无明确部署入口时如实向用户说明）；不把技能仓 / 规则仓（已有五机同步）或 Mivo 插件仓纳入本清单自动处理。

## 视频

视频流程按三层分工推进，15 个环节的交付与验收标准、通用止损阶梯、主控自主清单、证据单格式、生产期工具冻结规矩与守卫归类统一见 [skills/video-studio/docs/standards.md](../video-studio/docs/standards.md)（其中成片终验 g3 不并入第 12 步全片 480P 粗剪确认，手部 `hands` 考不过照旧暂停，片内 AI 生成图同服务补传由主控登记证据，新服务、真人照片、原片、原声与付费授权硬停不变）：

1. **开工即开视频主控（只开主控、置顶、登记）**：用户说「视频开工」「定角色」「定分镜」任一句时，BUILD 只在视频路由所在机器为该片开 `video-lead`（仅 GPT-6.3 Astra xhigh，禁用 Opus 5.6 与 Claude，不可用就等），回读真实路由、置顶确认 `pinned === true`，并用 `node skills/build-accept/scripts/inbox.mjs --register` 登记（开拍前尚无制作方传 `makers: []`、主控 `producing: false`）。定角色（`film-cast`）、定分镜（`film-board`）及开拍后的制作都由该片视频主控推进；确认卡由主控在用户本人私聊直接送出并按用户原话记意图清单，执行问题由主控自己定。BUILD 不亲手推进开拍前工作，也不转发分段卡或逐项验收。
2. **只接主控 4 种消息**：BUILD 只接收视频主控发来的 4 种固定格式消息：`[视频] 改范围签字 <片子代号>`（含加预算、外传）、`[视频] 开拍交定稿 <片子代号>`、`[视频] 成片终验 <片子代号>`、`[视频] 事故或卡住 <片子代号>`；其余消息由收件箱退回主控并附四种格式。开拍前出图由主控在每次出图前跑 `node skills/video-studio/scripts/vs.mjs budget pre --film <目录>`（默认每片上限 60 次生成任务，超上限退出码 2），超上限由主控在用户本人私聊发带画面的加预算卡，用户批准后通过 `[视频] 改范围签字 <片子代号>` 请 BUILD 用 `gate sign --pre-tasks <次数>` 签名加额。
3. **只在开拍（g0）和成片（g3）两次按意图核对做方向验收**：BUILD 不判单镜、单图和执行细节。
   - **开拍（g0）**：按 film-roll，收到 `[视频] 开拍交定稿 <片子代号>` 或私有仓视频总单时，该片视频主控已在位（不再由 BUILD 另开主控）。BUILD 只在视频路由所在机器核对仓可见性、所有子单声明一致、定稿包与规格，先运行 `node skills/video-studio/scripts/vs.mjs intent check --film <目录> --gate g0`（清单为空、未答复、缺证据、证据哈希不符或偏离缺用户原话时退出码 2，拒绝开拍）；再运行 `node skills/video-studio/scripts/vs.mjs ready --film <目录> --gate g0` 做开拍前全片就绪检查（特写角色独立对照图、所需考卷在要派验片路由上可信、开拍前出图额度，退出码 0 才签，退出码 2 退回主控补齐对照图、重考考卷或加额后重跑）；随后需演练时运行 `node skills/video-studio/scripts/vs.mjs rehearse verify --film <目录>`（旧片迁入新流程或 `skills/video-studio/scripts` 自最近一次通过的演练报告以来有改动时必须有通过且指纹、脚本提交一致的演练报告，退出码 0 才签，退出码 2 退回主控重演；既非迁入片且脚本未改动时退出码 0 并说明不需要演练），逐条核对用户原话要求有答复和证据后签 g0（新签带 `production` 的 g0 与开拍后外传增补 `egress` 按镜头契约指纹 `shot_fingerprints` 核对，单镜升版只影响本镜）。开拍后视频总单在跑上限按段数放开（最高 40 段，等待本人确认或未过期登记等待中的分段不占名额），主控按分段表派 `video-make`（Neon medium）分段制作，验片（`video-qc-b` Muse xhigh，双路旧片含 `video-qc`；制作或验片不可用就等）由各段制作会话按固定派单正文自派自收，下单、收片与升档由所属分段制作会话自登记；全部分段 480P 草稿收齐后由主控发一张全片粗剪确认卡一次确认（通过后全片同时升 1080P，被点名要改的段改好后只对这些段再确认）；主控负责分歧裁定（含作废请求与待人工）、跨段一致性、分段验收与合成。
   - **成片（g3）**：全段通过并收到 `[视频] 成片终验 <片子代号>` 后，BUILD 核对合成、验片与意图核对 g3（`node skills/video-studio/scripts/vs.mjs intent check --film <目录> --gate g3`，不通过退出码 2），按 video-studio 做终验与方向验收。accept.mjs apply 的结果文件附 video 对象，含 repo、tag、file、sha256、verdict（role 为 BUILD，result 为 pass，同一 sha256）。按返回的 final 走 video-studio/docs/accept.md。核实本人回复和成片摘要，补 delivery（ok 和核验的原片 sha256）、reply（role 为 user、message_id、decision、sha256）。要改退回主控，没回复不得继续。用户通过才签 g3，准备私有发布页，再运行 apply。附件缺失且 App 无写权限时，返回 upload_required，保持开单。由获准的发布者按其中的仓库、标签、文件名和摘要上传，再运行 apply。App 有写权限时可直接上传。两条路径都须下载核对摘要后才能关单归档。

### 旧片兼容

以下仅限已签量产的旧流程在制片，不用于新单；未签量产 g0、正在开拍前推进的旧片同样按上方三层分工由 BUILD 开 `video-lead` 推进，BUILD 不亲手推进开拍前工作，不判单镜、单图和执行细节。


视频工坊（技能 `video-studio`）的关卡签名和收片终验在 BUILD；导演只能读批准，不能签。下文 `$VS` 指 M4 PRO 上工作台仓的 `skills/video-studio`，`$F` 指片子目录。命令都在 M4 PRO 跑（导演、片子目录、签名私钥都在这台，不跨机 scp）。视频会话和 Worker 只用 `video-*` 路由（`orca-model-routing.md` 第 4 条），不借 `praise-*`；开导演会话和派 Worker 一律照 `node "$VS/scripts/vs.mjs" dispatch <角色> --film "$F"` 输出的模板传 `model_group`，不传 `model`、`agent`、模型所在电脑和 `effort`，派完用 `dispatch record` 登记（见 `$VS/README.md`「派工与关卡」）。用户只在看得到画面时拍板，一部片子最多 3 次（定画风、看样、交片），加预算是唯一的例外卡；发给用户的卡都带图片或视频。旧片消息格式：用户发 `视频开工 <代号>：<一句话需求>`；导演发 `[视频] 需要你确认 <代号> <关卡0|关卡1|关卡2|关卡3|加预算|外传|改范围|待你看>`、`[视频] 交片验收 <代号>`、`[视频] 事故或卡住 <代号>`；BUILD 回 `视频确认结果 <代号> <关卡>`、`视频验收不通过 <代号> 第 N 次`。

### 开导演会话

1. 缺代号时推荐一个（英文小写加连字符，如 `rainy-garden`），用按钮问用户；项目名用同一个词的 Title Case（如 `Rainy Garden`，1–2 个词、不带连字符，建项目脚本只收这种写法）。
2. 在 M4 PRO 建片子项目：`~/.claude/scripts/new-project-init.sh --codename "<Title Case 项目名>" --tech generic --desc "<需求>"`，再 `node "$VS/scripts/vs.mjs" init --project <项目目录> --title <片名> --codename <代号>`（一定带 `--codename`，否则代号取目录名、多出 `project-` 前缀，和会话标题、批准副本目录、云端目录对不上）；用 `create_project` 登记（已有同名就复用）。
3. `node "$VS/scripts/vs.mjs" dispatch lead --film "$F"` 出导演模板，把输出里 `send_to_session` 的参数原样传给 `send_to_session` 开导演会话：
   - `device`：M4 PRO 的设备号（模板取本机配置 `device_ids["m4-pro"]`，用 `list_machines` 核对）。它就是 BUILD 所在电脑（`isSelf: true`）时按「开 lead」的本机规则省略 `device`，在本机开。
   - `model_group`：`video-lead`；不传 `effort`，档位以路由为准（导演不另设持久档）。
   - `title`：`lead-<片子代号>丨<MMDD>`（日期按 Asia/Shanghai）
   - `project_path`：片子项目目录
   - `message`：前三行 `视频开工：<片名>（<代号>）`、`设定：…`、`用户原话：…`；第 4 行写「先把你的会话地址写进 film.json 的 director_session，status 改 active」（模板已带，按需补设定和用户原话）。
   不另传 `agent_kind`、`model`、`provider_id`、`provider_device_id`。
4. 读回并登记：核对回执的 `project_path`，再对新会话 `get_session_runtime`，把读回存成 JSON 文件，跑 `node "$VS/scripts/vs.mjs" dispatch record --film "$F" --role lead --receipt <读回文件>`。退出码 0 才开工；退出码 2（路由不是 `video-lead`，或 `managed_by` 为空、不是 `model-group`，说明模型或电脑被写死）就归档这个会话，照模板重开，不派活。
5. 置顶导演会话，`get_task_digest` 回读 `pinned === true`。

### 关卡卡片

导演先用 `gate request` 写好请求，需改范围时按视频消息生成器合并申请，正文带请求文件路径。BUILD 跑 `node "$VS/scripts/vs.mjs" gate status --film "$F" --gate <关卡> --json` 读请求和现算证据。

**发给用户的卡只有 4 种，每张都带画面**：定画风（关卡 0）、看样（关卡 2）、交片（关卡 3）和例外的加预算。这四类请求 `gate request` 时必须带图片或视频（`--file` 或 `--pack`），没有画面退出码 2（`NO_MEDIA`），请求写不出来；`gate status` 的 `request.media` 列出要放进卡片的图片和视频，任一条 `exists: false` 或 `changed: true` 就退回导演重发请求，不发没画面或画面对不上的卡。卡片一屏看完，用 Cindy 的图片、视频组件放上 `request.media` 里的画面（按钮「通过」「要改」；用户在微信时改纯文字，图和视频换成链接），卡片末行写请求指纹前 12 位：

| 卡 | 卡片内容（画面必带） | 用户定什么 |
|---|---|---|
| 定画风（关卡 0，只有新系列或新角色） | 2–3 张候选设定图 + 逐条核对表（含头宽比、头身比、年龄感） | 选哪张，或说要改 |
| 看样（关卡 2） | 关键帧总览图（或全片关键帧动态分镜）、3 段样片视频和验片证据（`request.samples` 每条 `qc` 为 `pass`、`evidence_missing` 为 0；`candidate_pass` 是脸部特写只过了候选版验片，不算过）、视频预算（段数和秒数，按样片实测单价乘剩余镜头数算，不按估计；单价读不到写 `UNKNOWN` 和原因）；之前攒下的「待你看」镜头附放大裁图 | 逐镜「过 / 要改」；量产视频预算 |
| 交片（关卡 3） | 成片视频（交付版）、归档清单（`accept files` 输出里的交付包文件 `edit/delivery*`、`delivery/**`；`cloud plan` 要等关卡 3 签好才能跑）、实际花费（`order check` 的已用）；「待你看」的项附放大裁图 | 收 / 要改；哪些素材进系列库 |
| 加预算（唯一的例外卡） | 为什么要加的画面（例如返修前后对比图）、加多少 | 批 / 不批 |

其余确认不发给用户：

- **关卡 1**（镜头契约、出图预算、视频模型）：看 `gate status` 的 `request.needs_user`（`gate request --gate g1` 按 `$VS/config/budget.default.json` 算）。为 `false` 时 BUILD 直接签（`--words` 写「默认上限内，BUILD 直接签」），签好照常回导演，不发卡；为 `true` 时把 `request.needs_user_reasons` 写进一张带契约总表和画风定稿图的卡请用户定，用户的决定并进下一张「看样」卡时也可以。
- **关卡 0 的设定矛盾**（以前的「裁定卡」，没有画面）：导演按已有设定和系列库自己定，写进片子决策记录，不发给用户；涉及改范围或加预算才按 4 种消息报 BUILD。
- **外传**：模板已放行本片 AI 资产发 Mivo；只有要用新的外部服务时才发卡（真人照片仍只能发 Mivo，交付包发云端仍必须过关卡 3）。
- **改范围**：不增加花费的由 BUILD 签；增加花费的并进「加预算」卡。
- **「待你看」**（验片结论 `needs_human`）：不单独发卡，把 `needs_human_detail` 的放大裁图攒着，并进下一张「看样」或「交片」卡。

24 小时没回复只再提醒 1 次。

### 签名

用户回复后，BUILD 在 M4 PRO 签（私钥只经 `agent-secret run` 注入这一条命令，不解密到文件、不打印、不放进参数；条目名不写进对话和 GitHub）：

```sh
agent-secret run <本机配置 secret_names.video_studio_approval_key 的值> -- \
  node "$VS/scripts/vs.mjs" gate sign --request "$F/approvals/requests/<关卡>-v<N>.json" \
  --decision pass|change --words "<用户原话>" [--pre-tasks <次数>] [--images <张>] [--videos <段>] [--video-sec <秒>] [--video-model <模型>]
node "$VS/scripts/vs.mjs" gate verify --film "$F" --gate <关卡>   # 退出码 0 才算签好
```

`--decision` 用户说通过写 `pass`、要改写 `change`；用户改了预算或模型就按改后的数传。签好后用 `send_to_session` 给导演发 `视频确认结果 <代号> <关卡>`，正文写决定、用户原话和批准文件路径。关卡 0 签成 `pass` 时，这条消息另加一行提醒导演：出第一张脸部特写关键帧之前，先用 `exam pack --suite likeness-<系列> --film "$F"` 建好这一系列的「像本人」考卷并让 `video-qc`、`video-qc-b` 两条路由考过（做法见 `$VS/docs/qc-vision.md`「像本人」考卷）。

用户指定只留本机时，关卡 3 的 `gate sign` 必须加 `--archive local`，旧签名需新建请求重签。默认上云。

「待你看」（验片结论 `needs_human`）的镜头，用户看过放大图说可以后，BUILD 写免检记录：`node "$VS/scripts/vs.mjs" accept waive --film "$F" --shot <镜头> --attempt <N> --words "<用户原话>"`。免检记录要被关卡 3 的签名覆盖才算数，所以关卡 3 的请求必须覆盖 `accept files` 列出的全部文件（母版、交付版、剪辑表、全部 `report.json` 和免检记录）：`node "$VS/scripts/vs.mjs" gate request --film "$F" --gate g3 --pack <预览包> --file "$(node "$VS/scripts/vs.mjs" accept files --film "$F" --csv)"`。关卡 3 卡片上才第一次出现的「待你看」项：写完免检记录由 BUILD 用这条重发关卡 3 请求（版本号自动加 1）并只签这个新版本；旧版本请求不用签（批准版本号只能往上走，签了新版再签旧版会被 `APPROVAL_VERSION_EXISTS` 拒绝；对账只催每个关卡版本号最大的请求）。

### 交片验收

看样时先听试片里最能分辨人物的一句。让没见过导演意图的人独立记录听到的态度、停顿或重音和时码，锁定原话后才对照。交片时从实际交付文件原速带声看完整片，对照已确认故事、预演、动态粗剪和精修版各自的画面、混音与剪辑依据，核实同版首看首听、跨场首次偏差、未决项和已有签批。缺试听、混用版本、核心问题未决或仅有演练回执时不放行。剪点、道具与混音的日常修订交原导演，超出已批故事、设定或预算才回原确认入口，不另开卡。


收到 `[视频] 成片终验 <代号>`（导演同时写 `acceptance/requests/<名>.json`）：

1. 用 `get_task_digest` 核对导演派出的执行会话都已写【已收尾】并归档（导演在消息里列会话地址）。
2. 跑终验：`node "$VS/scripts/vs.mjs" accept --film "$F" --sessions-closed`。退出码 0 `ACCEPT_PASS` 通过，2 不通过，3 未就绪；11 项（含意图核对 g3）见 `$VS/docs/accept.md`，结论与统一 `archive_verification` 核验结果写进 `acceptance/accept-<N>.json`。
3. 第 10 项缺记录时按关卡 3 签名归档。只留本机就运行 `node "$VS/scripts/vs.mjs" cloud local --film "$F"`，跳过上传（`archive: local` 本地为唯一副本，后续禁止回收）。其余按下面的云端归档步骤操作。归档后重跑终验。
4. 不通过：把不通过的项原样发给导演，首行 `视频验收不通过 <代号> 第 N 次`；第 3 次不通过停下找用户。未就绪告诉导演缺什么，不算一次不通过。
5. 通过：把成片路径和预览发给用户；让导演把 `film.json` 的 `status` 改成 `closed`；取消导演会话置顶并归档。
6. 验收后需要回收本地工作副本时，直接复用上述已通过的同一份 `acceptance/accept-<N>.json` 核验结果，并按 `$VS/docs/accept.md` 第 4 节执行：`storage archive-verify` 生成脱离工作目录的恢复索引 → `storage reclaim-preview` 只读预览 → 获准回收后 `storage reclaim-exec --approve-reclaim` 幂等执行，并分开核对文件逻辑长度与同卷可用量实测差值；终验未通过、恢复未证实或 `archive: local` 一律保留本地副本。

### 云端归档

只在关卡 3 批准上云后做（含没有归档字段的旧签名）；只传交付包，不传过程文件。

1. `node "$VS/scripts/vs.mjs" cloud plan --film "$F" --json`：列出交付包、本机 md5 和目标目录 `VideoStudio/片子/<代号>/交付/`；关卡 3 验签不过时退出码 3，不列。
2. 用 Cindy `google-drive` 插件 `drive upload` 传到目标目录，再 `drive get <id> --fields id,size,md5Checksum` 读回。
3. `node "$VS/scripts/vs.mjs" cloud record --film "$F" --file <交付文件> --drive-id <id> --md5 <读回 md5> --size <读回字节数>`：不一致退出码 2 `CLOUD_MISMATCH`、不写记录，把云端那份删掉重传。
4. 上传结果不明时绝不直接重传：先 `drive ls --parent <目录 id>` 查是否已在，在就读回 md5 再 `cloud record`。
5. 用户在关卡 3 定进系列库的设定卡定稿、考卷新题，同样传到 `VideoStudio/系列库/`、`VideoStudio/考卷/`。

先读 [上岗包](../build-accept/references/onboarding.md)。开工卡里用户当次确认的授权单只限本任务、仓库和具体操作。按章程逐条核实，匹配且证据齐全才照单做并记条号。未覆盖、读不懂或收回授权后恢复逐项问。管理员合并和改 CI 两个开关默认关。不得放宽失败的测试、审查或自动检查，不得超支、不可逆删除、强推主干或代用户越权外发。核对 start.mjs 自动写入的章程 authorization 与正文已确认授权单一致（含独立单）。收到「收回授权」立即按 approve-exec/README.md 登记并读回。

## 归属、接管和交付验收

Claude Code、Codex、Pi、Antigravity 和伙伴都可以讨论、调研、写方案、查重开单并回传链接。请求执行或直接开 PR 时先查根任务的章程和派发记录。建单后只入板，由看板派单统一发给 BUILD。开了 issue 的任务只由 BUILD 按批准执行派发。其他会话（包括用户自己开的会话、INSIGHT 和其他伙伴）交 BUILD 后停止，不自派。开单不授予开工权限，只有按章程已派的执行链可继续。

BUILD 按根任务查重。收到「请接管」先核授权、原 PR 和会话，离线或送达未知先对账。给原会话补 direct 章程，独立单验收人填 BUILD，保留分支和派发记录。单 PR 由执行会话核对当前提交的独立审查、端到端测试和 CI，按原授权合并、按需部署并取证后交 BUILD 验收。返工、回补、回退和替换 PR 仍由原会话处理。仅新增独立交付才由 BUILD 将根单升级为总单，保留已合记录，由唯一 Lead 验尚未合入的 PR，缩减后仍由原 Lead 收尾。BUILD 只验总目标、集成结果和完整交付证据，缺项或巡检异常退回 Lead，不代合。


收到「请接管」时，先检查根单授权、暂停、指派及原会话回执。原会话可用才用 charter.mjs write 把原执行方和验收人 BUILD 写回原单，复用已有分支。找不到执行方先查派发记录，离线或结果未知先对账，不重复派发。

直派遇到新增独立交付时用「事故或卡住」报告「需要拆分」。BUILD 仅在确认独立目标后把原单转为总单，保留已合记录和原执行会话，核实无现任 Lead 后只派一位。返工不拆单。

新总单的默认并行数按子单数量取值，最少 4、最多 6。已有章程沿用原值。

总单仍由各自的 lead 推进，BUILD 验收总单。

四端建单后核实入板，按根单查重。非执行记录、hold 和授权外请求不派发。独立单由 BUILD 验收，子单由唯一 lead 验收，总单流程中 BUILD 只验总单。关单后回读看板归档结果。

### 试点任务的索引终验

按[交接规程](../approve-exec/references/owner-protocol.md#试点专业说明)用本机独立核实的 `--knowledge-refresh` 配合 `--apply` 和 `--originals`。对照已合入提交、实际文件和开工基准，差异待核先重验，不以交接摘要代替原件。核实实测者与引用人，检查关闭回执后的 learning，待核只复查原收尾渠道。候选须另经独立审核、正式合入和安装才进入新任务。沿用现有巡检与试点观察，异常停用增强，保留原任务和证据。

手测确认与免测关闭同样传 `--knowledge-refresh` 核对交接。手测确认涉及候选时，给 `--manual-confirmed` 同传 `--manual-evidence <原结果文件>` 和 `--originals <原件文件>`，只读重算原轮决定，确认关闭后只登记原来已核实通过的实测项。未确认、手测项本身和免测关闭均不记候选。

## 仅限 PraiseZhu/ai-workspace#758 的同题试点

已定（用户，2026-12-26）。仅 BUILD 在合入并确认同步版本后核验。总单已结束或无剩余主控工作时记录依据，直接回放。不能确认安全条件时维持原归属，不另开总控、改章程或重派。

### 登记、启用与退出

只由 BUILD 核实用户原件及是否撤回。仅在确认原运行、五张子单与有效 PR、排队消息、未结裁决和证据齐全且有接续工作时操作。先记录全局默认及原选择。若现任总控仍忙，等本轮自然结束再读回。不另开会话、不改原章程、不重派。

下列命令在仓根运行。B 为 BUILD 的 get_current_session_id 结果中的会话地址，BD 和 LD 分别为 BUILD 和原主控最新 get_task_digest 的 JSON，保留 ok、session_id、current_route、runtime_generation、queued_count、queue_paused。R 是对原主控 get_session_runtime 的原文 JSON。引号内变量仅供本机传参，不贴公开仓。每步刷新回执，BEFORE 留存首次 R。命令仅写登记记录，不调用宿主切换。

```sh
ROOT='PraiseZhu/ai-workspace#758'
pilot_record() {
  node skills/approve-exec/scripts/charter.mjs pilot --root "$ROOT" --build-session "$B" --build-digest "$BD" --pilot "$@"
}
pilot_record inspect
```

先查 inspect。只在 unused 且已核实本人授权时 prepare。记录返回的一次性 nonce 为 N，以 GitHub 创建时间为生效依据。若不确定写入结果，只查 inspect 和已有评论，不重复提交。

```sh
BEFORE="$R"
SNAP=$(node skills/approve-exec/scripts/batch.mjs status --issue "$ROOT")
pilot_record prepare --runtime "$BEFORE" --lead-digest "$LD" --batch "$SNAP"
```

核实 prepare 后 BUILD 对同一原总控调用一次 set_session_runtime，expected_generation 取 BEFORE.generation，harness 为 claude-code，provider_id 为 anthropic，provider_device_id 沿用原生来源，model 为 claude-sonnet-5-6，effort 为 high，不传 model_group。未知先重读，不盲重试。刷新 R、LD 与 SNAP，确认版本只增一、无排队或待切换、子单与 PR 未漂移，再消费登记。只有读回 activate 且当前回执符合时才允许接续。记录首个真实决定。

```sh
SNAP=$(node skills/approve-exec/scripts/batch.mjs status --issue "$ROOT")
pilot_record activate --nonce "$N" --before "$BEFORE" --runtime "$R" --lead-digest "$LD" --batch "$SNAP"
```

完成、撤回、停止、登记失败或原单终止时立即停用。先核对 inspect，已有 prepare 或 activate 才 revoke。已撤销不重发。

```sh
pilot_record revoke --nonce "$N"
```

确认无在途请求且本轮已结束后，若确实切换成功且当前版本和来源仍匹配，用 set_session_runtime 在原会话传当前 expected_generation 和原 model_group=praise-decide。确认未切换则不发恢复请求。版本漂移或未知结果先对账，不覆盖他人操作。刷新 R、LD，核实恢复原生 Opus 5.5 High 和原来源，登记后复核全局默认及旧许可失效。

```sh
pilot_record restored --nonce "$N" --runtime "$R" --lead-digest "$LD"
pilot_record inspect
```

### 同单回放

从仓根运行 `node skills/build-accept/scripts/start.mjs replay758`，把同一份输出分别交给无执行工具、无历史、无网络和写入能力的原生 Sonnet 5.6 High 和 Opus 5.5 High。只给题面，不附仓库或另一方答案。两份答案封存后才运行 `node skills/build-accept/scripts/start.mjs rubric758`。不能隔离时不跑。记录回放前后的派发与在线写入数，不能证明为零就不计入有效样本。

SC5、SC6 待 BUILD 上线后核。实际运行与回放分表，逐题写明证据、型号版本、来源、档位、分母、漏派重派、越权、漏验误报、返工、往返、可比耗时、失败与未覆盖项。不可比或缺证标未知。只发布脱敏结论，不自动切换默认值。
