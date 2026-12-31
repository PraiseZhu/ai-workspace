---
name: film-roll
description: 用户独立发出「开拍」或整句确认开拍肯定指令时，核对本人原件与定稿并向 BUILD 交视频总单。单纯确认、开拍前、什么时候开拍、反问或引述等不触发。
---

# 开拍

按 `rules-lib/visual-creative.md` 的只读入口取本轮依据。仅本人独立发出的明确开拍指令走 film-roll：保留按钮与独立动词「开拍」（含原有可选句末标点 `！`/`!`/`。`），另识别本人独立发送、整句仅由「确认」与水平空格（无间隔、半角空格、全角空格等）及「开拍」动词和可选句末标点组成的肯定命令。核对必须使用未经改写的原文，严禁截取关键词、改写原话冒充按钮或用模型猜意图；单纯确认、否定、疑问与反问、引述、条件句、提及开拍的讨论、混杂其他句子、系统提醒与定时唤醒均立即拒绝，仍须核对定稿并交接。未启用沿用原流程，拒绝即停。

先核对故事脚本、台词、关键分镜、角色图、道具和场景图、规格、分段表与意图清单（`node skills/video-studio/scripts/vs.mjs intent check --film <目录> --gate g0`，清单为空、有未答复项、缺证据或偏离缺用户原话时退出码 2）。新画风或新模型还要动态试片。一次列齐缺项，缺一项都不开单。

只在已核对的私有视频仓按模板开单。一段一单，提交给 BUILD 的只有总单。主控收齐全部 480P 草稿后拼成全片粗剪直接向用户送一张确认卡，BUILD 只做开拍（g0）和成片（g3）两次方向验收，终验后送成片。禁止把未回复算成通过。

## 私有原件核验、保留复用与边界

- **私有原件核验**：新增组合肯定命令（及带原件绑定的开拍指令）须在输入 JSON 附带 `command`（`message_id` 及目标版本绑定），并通过独立可信通道（CLI `--source` 与 `--owner`、环境变量 `FILM_ROLL_SOURCE` / `FILM_ROLL_OWNER` 或本机配置 `~/.config/ai-workspace/local-values.json` 的 `paths.roll_private_source` / `video.owner`）提供本人标识与独立私有原件文件，禁止输入 JSON 指向自身或自填身份与消息。`roll.mjs` 只读回查私有原件（且在锁内对外写入前再次复核），核对本人发送（`role: "user"`、`private: true`、`sender === owner`）、直接消息或原口令按钮类型（`kind: "direct" | "button"`，按钮仅允许严格原文 `开拍`）、原文逐字一致、未撤回，以及原件记录的目标片子代号（`code`）、分镜版本（`revision`）与已确认内容摘要（`content_sha256`，对应 `approved.json` 的规范化摘要；如有明确采纳的修订文件亦核对 `adopted_revision` 摘要）。不认自填标志、引文、转述、系统提醒、仅确认或定时唤醒。原始消息、消息号与片内资料仅留私有原权限域，不写入公开仓、公开单据或日志。
- **保留与复用时机（受阻后仅在同片同版生效一次）**：同片同版因缺资料、待补定稿或意图未齐受阻时，`check` 与 `open` 进入材料核对并明确报缺项，**不写账本、不建单、不消耗原指令**。主控补齐缺项（或落实本人已明确采纳的同一份修订）后，直接凭同一条未撤回原件在同片同版接续一次，不再向本人重复索要重发或要求再点按钮；**不能追认其他未确认改动**，同消息换版（如 `v1` 换 `v2`）或同版换掉已确认内容均不可复用。
- **撤回优先**：复核私有原件时只要原消息已标记撤回/删除，或原件记录中存在指向该 `message_id` 的撤回/取消事件，不论材料是否补齐或是否已进入查重阶段，均以撤回优先并立即停止，禁止继续接续或开单。后续追问（如反问进度）不算新命令。
- **查重、并发与中断恢复**：所有 `open` 入口（含独立口令与带原件绑定）共用片子目录内覆盖查重到完成的原子锁 `.roll-ledger.lock`（带进程持有者校验与已死进程安全回收）；带原件绑定时另维护只追加账本 `roll-ledger.jsonl` 并写入脱敏绑定指纹。同一消息重复投递、并发调用或中断再试只产生一组总子单；已有回执先核实远端总子单标题、绑定标签与实际父子挂载关系再返回，挂载失败亦以远端父子关系核实为准，提交写入结果不明且远端未确认时立即停止、禁止盲目重试；同片同版一旦已由原消息触发开单，换用其他消息或去掉原件也不得重开同版。
- **开单与签字边界**：`preflight` 与 `check` 始终保持只读；补齐材料、私有只读回放与复验均不构成正式开拍交接，不授予新签字、加预算、解除暂停、外传或下单权限；正式建单与交接仍只在核验通过后执行一次 `open` 并按规定交 BUILD 验 g0 签字。

## 定稿后预检（不用等开拍）

本人确认粗片、剧本、台词、分镜四项定稿后，视频主控不等「开拍」，先用只读预检列出全部开拍前条件的现状：

```sh
node scripts/roll.mjs preflight 输入.json
```

- 输入 JSON 字段与 `check` 相同，但不要求 `text` 为「开拍」。命令只读核对分镜四份、三组设定（角色图、道具图、场景图）、规格、动态试片条件、意图核对 g0 和片子暂停范围，每项归入 `confirmed`（已确认）、`convert`（待转档）、`need_user`（缺本人选择）或 `missing`（缺资料），并汇总 `ready`（全部为 `confirmed` 时为 `true`）。不开单、不写任何文件、不调用 `gh`。
- 跑完预检后，主控自行做完获准范围内无副作用的准备（如补齐可核资料、旧片只读干跑转档核对、补登意图证据），只把仍需本人拍板的 `need_user` 项一次集中交本人确认，不把四项确认当成终点停下。
- 若暂停状态仅为「恢复开拍前」（`resume --scope preproduction`），预检记为 `confirmed` 并注明「正式下单待开拍后完整恢复」，不挡开拍前准备；由 BUILD 在签正式开拍关卡同轮，按本人明确同意完整恢复的开拍原消息登记完整恢复（`resume` 不带 `--scope`）。
- 预检通过（`ready: true`）也不自动开拍或开单。正式开单仍只在本人独立发出明确开拍指令（按钮/独立「开拍」或整句确认开拍肯定命令，并经私有原件与同版核验）后，走下文「交给 BUILD」第 2 步的 `check` 与 `open`。

## 交给 BUILD

1. 在本机私有目录整理输入 JSON。text 为未经改写的本人原话（新增组合指令或需消息级去重时同时提供 `command`，指向本机私有原件路径、消息号、本人标识与目标版本绑定），repo、code 为已指定的私有仓和代号，board 是定分镜选定的版本目录，character、props、scene 是定角色分别交付的定稿目录。spec 写 model 和 aspect（如 16:9），按历史核对 newStyle、newModel 两个布尔值，任一为真填 sample 试片文件。
2. 运行 `node scripts/roll.mjs check 输入.json`（内部同步核验原件绑定、材料完整性与意图核对 g0，全程只读，不通过退出码 2 并拒绝开单），通过后执行一次 `node scripts/roll.mjs open 输入.json`。已有回执先核实远端，中断按同消息原件核对已建单补挂，结果不明不盲重试，同片同版不重复开单。发送 `[视频] 开拍交定稿 <片子代号>` 给 BUILD 前，若属于旧片迁入新流程或 `skills/video-studio/scripts` 自最近一次通过的演练报告以来有改动（见 `skills/video-studio/docs/rehearse.md`），先在片子复制品上运行 `node skills/video-studio/scripts/vs.mjs rehearse run --film <目录>` 跑通制作段七步演练；主控按 `[视频] 开拍交定稿 <片子代号>` 首行把返回的 message、定稿包与原始对话来源交 BUILD，需演练时在正文附上本机演练报告路径和报告 SHA-256（私有目录路径只在本机使用）。
3. 该片视频主控已在开工、定角色或定分镜阶段就位，不再由 BUILD 另开主控。BUILD 核对仓可见性、定稿包与规格，先运行 `node skills/video-studio/scripts/vs.mjs intent check --film <目录> --gate g0`（不通过退出码 2），再运行 `node skills/video-studio/scripts/vs.mjs ready --film <目录> --gate g0` 做开拍前全片就绪检查（特写角色独立对照图、所需考卷在要派验片路由上可信、开拍前出图额度，退出码 0 才签，不通过退出码 2 先补齐再复跑），并按需运行 `node skills/video-studio/scripts/vs.mjs rehearse verify --film <目录>` 核验演练报告，逐条核对用户原话要求有答复和证据后，按 video-studio 完成新片初始化、镜头契约并签 g0（新签带 `production` 的 g0 与开拍后外传增补 `egress` 写入每镜契约指纹 `shot_fingerprints`，开拍后单镜升版只影响本镜，未改镜头下单与外传检查照常，详见 `video-studio/docs/approvals.md`）。新片由 `video-lead`（仅 GPT-6.3 Astra xhigh，禁用 Opus 5.6 与 Claude，不可用就等）主控，`video-make`（Neon medium）制作，`video-qc-b`（Muse xhigh）验片。制作或验片不可用就等。主控核对分段表和子单，使用 approve-exec 的 status、brief、register；视频总单在跑上限按段数放开（最高 40 段），等待本人确认或未过期登记等待中的分段不占名额，每段唯一会话并行推进。登记前用 get_task_digest 回读，按 `vs.mjs dispatch record` 登记真实路由；段内验片由各段制作会话按分段模板自派自收（跑 `vs.mjs qc-program` 与 `vs.mjs qc pack` 出包，调用 `vs.mjs dispatch qc` / `dispatch qc-b` 取固定派单正文派验片 Worker 并用 `vs.mjs dispatch record` 登记派单方与正文指纹，收到答卷后用 `vs.mjs qc record --self-qc` 收卷），执行与验片的模型和运行框架必须均不同，只有双路分歧、作废请求和待人工才交主控裁定。
4. 下单、收片和升档均由所属分段的已登记制作会话按 `video-studio/docs/orders.md` 通过 `vs.mjs order add`、`vs.mjs order collect`、`vs.mjs order upgrade --owner <本会话>` 经文件锁（`withOrderLock`）向只追加账本自登记并按订单号收取（`import` 与 `import-void` 仍只归主控）；工作树只交本段改动，合并时串行汇入账本；到期检查（`vs.mjs order remind`）按升档单 `owner` 列出到期应收取的提醒对象，由视频对账（`vs-reconcile.mjs` / `vs-tick.py`）执行叫醒对应制作会话收取。全部分段 480P 草稿收齐后，主控用 `vs.mjs deliver prepare`（`film_wide: true`）拼成一条全片粗剪，在当前本人私聊发一张全片确认卡一次确认（发卡后在等待确认的子单单独一行评论「视频等待确认」，等待中的段不占名额；没有本人回复禁止升档），并用 `vs.mjs order reply` 登记本人回复。收到「通过」或「要改」任一有效回复后，均须先在应继续推进的对应子单单独一行评论「视频恢复制作」并唤醒原会话：本人「通过」后恢复全部分段，全片同时升 1080P；本人「要改」并点名段号时，未被点名的段恢复后直接升 1080P，被点名的段恢复后先返工，改好后只对这些段单独发再确认卡（仅在这些待再确认子单重新评论「视频等待确认」），收到再确认「通过」后再次评论「视频恢复制作」唤醒才升档（已登记的每段旧卡与回复继续有效兼容）。
5. 主控负责分歧裁定、跨段一致性，并按 pr-merge 的视频条件验收每段。所有分段通过后按定稿顺序合成，发 `[视频] 成片终验 <片子代号>` 交 BUILD 按意图核对 g3（`node skills/video-studio/scripts/vs.mjs intent check --film <目录> --gate g3`）做方向验收。用户只需确认全片 480P 粗剪和成片。

## 主控给 BUILD 发消息

执行层的逐镜判读、验片争议、答卷有效性、分段验收直接找独立验收主控。主控不得下单、出图或收片。主控只向 BUILD 发 4 种消息：`[视频] 改范围签字 <片子代号>`（含加预算、外传）、`[视频] 开拍交定稿 <片子代号>`、`[视频] 成片终验 <片子代号>`、`[视频] 事故或卡住 <片子代号>`；其余由收件箱退回主控并附四种格式。其中开拍交定稿按上文第 2 步发送；改范围签字（video-scope，同批合成一份）、成片终验（video-final）和事故或卡住（video-incident）在工作台仓根走以下入口。改范围正文附 approvals/requests/ 下的 JSON 路径和 64 位十六进制指纹，终验附 acceptance/requests/ 下的 JSON 路径。仅发送成功返回的 message，退出码 2 不发。演练不用判读，不改登记。

```sh
node skills/approve-exec/scripts/to-build.mjs --mode video --kind video-scope --ref "$FILM_CODE" --lead "$LEAD" --batch "$BATCH" --topic "$TOPIC" --body "$BODY"
```
