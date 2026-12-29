---
name: film-roll
description: 用户独立发出「开拍」指令时，核对定稿并向 BUILD 交视频总单。开拍前、什么时候开拍等讨论不触发。
---

# 开拍

按 `rules-lib/visual-creative.md` 的只读入口取本轮依据。仅独立开拍指令走 film-roll，讨论即停，仍须核对定稿并交接。未启用沿用原流程，拒绝即停。

先核对故事脚本、台词、关键分镜、角色图、道具和场景图、规格、分段表与意图清单（`node skills/video-studio/scripts/vs.mjs intent check --film <目录> --gate g0`，清单为空、有未答复项、缺证据或偏离缺用户原话时退出码 2）。新画风或新模型还要动态试片。一次列齐缺项，缺一项都不开单。

只在已核对的私有视频仓按模板开单。一段一单，提交给 BUILD 的只有总单。主控直接向用户送每段草稿，BUILD 只做开拍（g0）和成片（g3）两次方向验收，终验后送成片。禁止把未回复算成通过。

## 定稿后预检（不用等开拍）

本人确认粗片、剧本、台词、分镜四项定稿后，视频主控不等「开拍」，先用只读预检列出全部开拍前条件的现状：

```sh
node scripts/roll.mjs preflight 输入.json
```

- 输入 JSON 字段与 `check` 相同，但不要求 `text` 为「开拍」。命令只读核对分镜四份、三组设定（角色图、道具图、场景图）、规格、动态试片条件、意图核对 g0 和片子暂停范围，每项归入 `confirmed`（已确认）、`convert`（待转档）、`need_user`（缺本人选择）或 `missing`（缺资料），并汇总 `ready`（全部为 `confirmed` 时为 `true`）。不开单、不写任何文件、不调用 `gh`。
- 跑完预检后，主控自行做完获准范围内无副作用的准备（如补齐可核资料、旧片只读干跑转档核对、补登意图证据），只把仍需本人拍板的 `need_user` 项一次集中交本人确认，不把四项确认当成终点停下。
- 若暂停状态仅为「恢复开拍前」（`resume --scope preproduction`），预检记为 `confirmed` 并注明「正式下单待开拍后完整恢复」，不挡开拍前准备；完整恢复随正式开拍关卡走。
- 预检通过（`ready: true`）也不自动开拍或开单。正式开单仍只在本人独立发出「开拍」后，走下文「交给 BUILD」第 2 步的 `check` 与 `open`。

## 交给 BUILD

1. 在本机私有目录整理输入 JSON。text 为用户原话，repo、code 为已指定的私有仓和代号，board 是定分镜选定的版本目录，character、props、scene 是定角色分别交付的定稿目录。spec 写 model 和 aspect（如 16:9），按历史核对 newStyle、newModel 两个布尔值，任一为真填 sample 试片文件。
2. 运行 `node scripts/roll.mjs check 输入.json`（内部同步执行意图核对 g0，不通过退出码 2 并拒绝开单），查重后执行一次 `node scripts/roll.mjs open 输入.json`。中断先查已建单，按原编号补挂，不重复开单。主控按 `[视频] 开拍交定稿 <片子代号>` 首行把返回的 message、定稿包与原始对话来源交 BUILD，私有目录的路径只在本机使用。
3. 该片视频主控已在开工、定角色或定分镜阶段就位，不再由 BUILD 另开主控。BUILD 核对仓可见性、定稿包与规格，并运行 `node skills/video-studio/scripts/vs.mjs intent check --film <目录> --gate g0`（不通过退出码 2），按意图清单逐条核对用户原话要求有答复和证据后，按 video-studio 完成新片初始化、镜头契约并签 g0。新片由 `video-lead`（仅 GPT-6.3 Astra xhigh，禁用 Opus 5.6 与 Claude，不可用就等）主控，`video-make`（Neon medium）制作，`video-qc-b`（Muse xhigh）验片。制作或验片不可用就等。主控核对分段表和子单，使用 approve-exec 的 status、brief、register。一次派最多四个 video-make，每段唯一会话并行推进。登记前用 get_task_digest 回读，按 video-studio 的 dispatch record 登记真实路由，执行与验片的模型和执行器必须均不同。
4. 主控统一保管只追加账本。分段会话提交下单请求，由主控串行登记和去重，按订单号收取。工作树只交本段改动，合并时串行汇入账本。草稿按 video-studio/docs/orders.md 制作，在当前本人私聊直接送卡。发卡后在子单单独一行评论「视频等待确认」，继续派其他段。收到明确回复后评论「视频恢复制作」，唤醒原会话。无回复不升档，每次对账检查到期提醒。
5. 主控按 pr-merge 的视频条件验收每段。所有分段通过后按定稿顺序合成，发 `[视频] 成片终验 <片子代号>` 交 BUILD 按意图核对 g3（`node skills/video-studio/scripts/vs.mjs intent check --film <目录> --gate g3`）做方向验收。用户只需确认分段草稿和成片。

## 主控给 BUILD 发消息

执行层的逐镜判读、验片争议、答卷有效性、分段验收直接找独立验收主控。主控不得下单、出图或收片。主控只向 BUILD 发 4 种消息：`[视频] 改范围签字 <片子代号>`（含加预算、外传）、`[视频] 开拍交定稿 <片子代号>`、`[视频] 成片终验 <片子代号>`、`[视频] 事故或卡住 <片子代号>`；其余由收件箱退回主控并附四种格式。其中开拍交定稿按上文第 2 步发送；改范围签字（video-scope，同批合成一份）、成片终验（video-final）和事故或卡住（video-incident）在工作台仓根走以下入口。改范围正文附 approvals/requests/ 下的 JSON 路径和 64 位十六进制指纹，终验附 acceptance/requests/ 下的 JSON 路径。仅发送成功返回的 message，退出码 2 不发。演练不用判读，不改登记。

```sh
node skills/approve-exec/scripts/to-build.mjs --mode video --kind video-scope --ref "$FILM_CODE" --lead "$LEAD" --batch "$BATCH" --topic "$TOPIC" --body "$BODY"
```
