# 带声试片到成片回读的离线复验

在仓库根运行 `node skills/video-studio/scripts/vs.mjs studio --input <隔离证据.json> --json`。只接受模拟证据。退出码 0 仅指给定记录完整，2 表示阻断。查看 `stage`、`blocked` 及 `progress.reports` 定位缺件。命令只读输入，不收取原件、不上传或写入账本。生产仍需既有 scope、egress、gate、order、accept 和 BUILD 终验，禁止把模拟结果写成签批、订单或关单凭证。

## 准备与恢复

完整输入见 [隔离夹具](../tests/studio-flow.test.mjs) 的 `fixture()`。使用虚构设备、订单和媒体摘要，时钟单位为毫秒，帧区间左闭右开。

1. `pilot` 采用 pilot 命令的分镜、音轨和时钟。镜头另带连续的字符串段号、台词原文和可选镜内切点。单一主控按实际席位回执调度。授权只覆盖本人、私有服务、连接、能力和逐项订单实例。按官方通道完成一件即上传并回读一件，个人端只取私有对象引用。缺接收器、回执不齐或过期时按原单补查，不下载到本地或重新下单。
2. 分别提供 `pilotView.review.mix`、`continuity.mix`、`final.review.mix` 的实际解码混音摘要。原声仅作台词和时码依据。试片的 `pilotView.sources` 按风险镜组顺序列出每镜的源、后期摘要、制作人和实测切点，使用全片帧坐标，复核时统一移至试片起点。`pilotView` 的带声难镜必须可播放、独立复核、本人确认。暂停或两小时内没有可播放试片时查看时钟报告，不推进量产。独立镜组可先备料。按 `clips` 逐镜恢复，`candidate.ready` 列出依赖齐备的缺镜。有效时长只累计已验存、带声可播放的帧，缺件后面的独立镜头保留原坐标。
3. 先看私有候选剪辑表，再核 `continuity` 和各段卡。替换镜头后传上次复核结果到 `previous`，重验受影响的镜头与剪点。段摘要包含入剪源和后期版本，重剪段需要新卡。保留未变段的证据。分段确认不等成片送达，也不能授权交付。
4. `final` 单独复核交付用途。BUILD 内容终检绑定剪辑表和成片摘要，随后核本人私聊的最新设备、送达卡、回复、定稿批准、归档与回读。换机后重新定向送达。只补缺失阶段，禁止用预授权、其他用途的报告或旧回复替代。

## 重放与反证

在仓库根运行 `node --test skills/video-studio/tests/studio-flow.test.mjs`。任何断言失败、输入被改写或出现生产授权都判失败。

- SC1（契约）运行前两项。四镜各十秒，难镜三十秒。每镜模拟备料 10 毫秒、制作 20 毫秒。单主控串行与独立备料首次可播放均为 90 毫秒，总计分别为 120 和 110 毫秒。仅作确定性模拟，不能推断真实提速。删除第二镜后只剩首尾共二十秒，第三镜等依赖。替换第二镜后旧复核不能用。
- SC2（单元）运行 pilot-regression。逐项删除音轨、回执、授权，注入暂停、超时、换机、过期回复、错版本及归档不符。每项须给对应原因且输入保持原样。撤掉私有回读校验会误放行错字节数。
- SC3（入口）最后一项从真实命令读取隔离文件，预期完整输入退出 0，撤掉归档退出 2，目录中仍只有输入文件。回归用 `node skills/video-studio/scripts/run-tests.mjs` 和 `node --test skills/film-roll/tests/*.test.mjs skills/build-accept/tests/*.test.mjs` 验证旧入口。

## 《等一下》的剪辑回放

先按 [带声首看](qc-vision.md) 留下未提示原话。主控用 `blindView(底稿包, 同版原件, false)` 只发原件和三个开放问题。复述保存后才标注是否接触、是否收手、是否早于成功。这个教学样例在 `pilot.choice` 放原底稿包，`final.review.first` 放 `original`（version、picture、mix）、seenAnswer、words 和主控对照结果 contact、withdrew、beforeSuccess、openMeaning。picture 与 mix 对应实际交付的 digest 和解码混音。旧片不补造记录，其他题材不套用系鞋的判断。

按 24 fps 原速、正常尺寸看完 432 帧，再回到 F72 拉带、F132 袖口入画、F288 撤离、F348 起步。切前的力和切后的方向是否接得上？同光下比肤色，调色后仍能看清鞋带。底噪连续，衣料跟着撤手响，孩子脚步在先。先看剪法产生的效果，自动边界只作线索。故意的静默、跳切和声画错位按意图保留。

在 `studio-review.mjs` 用 `firstRepair` 从首处偏差回查。F204 手消失，先查插入特写有无遮住动作，再听脚步和检查源片。镜 03 的成片区间为 [132,288)，源入点 12，同帧率原速落到源 F84。按源入点加上向下取整的「成片帧差 × 倍速 × 源帧率 ÷ 成片帧率」重算，缺映射停止。遮挡只修剪点，画面和剪点正确但脚步抢先只修混音，源片缺动作才修 03。交给返修人的只有同版原件和首偏差。用 `recheck` 比较前后剪辑表，复核改变的镜头、依赖及相邻接缝。局部复核不抵全片原速带声复看和终验。结算留适用条件、反例与证据，合成回放不代表观众实测。

## 收到一镜就更新私有粗剪

在片目录准备相对路径 `input.json`，运行 `node scripts/vs.mjs assemble --film <片目录> --candidate input.json --json`。每次用当前全量时间线和累计已收回执重建。禁止把候选参数与段卡、覆盖、母版或交付输出参数混用。

- `usage` 固定为 `candidate`。填入制作版本 `version`、整数帧率 `fps`、全片帧数 `frames`、偶数画幅 `width,height`。`timeline` 沿用制作计划的完整镜序，每镜含 id、version、fps、segment（正整数字符串）、start、end、dependsOn、cues 和分镜已有的 beats。时间为全片左闭右开帧，beats 相对镜头起点。对照片内 film.json 和 shots.json；批准的静帧或黑场在分镜标 kind 为 still 或 black，仍须有同帧率、足长的实收视频。
- `receipts` 只放已获准私审的草稿。每项为实测切点回执，例如 `{"usage":"candidate","version":1,"shot":"S1","orderId":"O1","frames":240,"cuts":[0,72,168,240],"verified":true,"sha256":"实收文件的完整摘要"}`。由收片人核实动作和用途，剪辑侧重查 orders.jsonl 最新草稿订单及收取或裁切文件。引用段卡时带 card，旧卡不能代替新稿。未齐不填占位。
- `tracks` 放从零起、48 kHz、全片等长的对齐声轨，每项含 kind、片内相对 path、sha256。默认 dialogue、ambience、foley、music 各一条。按创作意图可用 requiredTracks 明列所需种类，有对白必须含 dialogue。整句只放一次，声音先入后出靠轨内位置。每轨等权，预先调平相对电平。也可只给 kind 为 mix 的获准混音，附 approved 为 true、version、usage 和按意图排序的 includes，并以 approvedMix 指定获准文件摘要。已知预混 PCM 摘要可填 expectedMix。silence 数组用 start、end 指定全片静默窗。剪辑人仍须听辨内容和表演，标记和摘要只核技术事实。

读取 `candidates/current.json`。先看 blocked 与 gaps，parts 的 video 和带声 preview 相对 candidates，按 start 定位，不跨缺口挤片。缺声只看画面。只有 complete 为真时才有相对片目录的 file 和 review。版本目录保存逐段 segment-N.json、全片 edl.json、audio.json、mix.wav（有混音时）及读回结果 result.json。完整 MP4 用 H.264 与无损 ALAC，按实解帧数、帧率、时长、一条声轨及解码 PCM 摘要回读。重复运行同一命令可复核，保留旧版本目录供未变镜头复用。changed 标出帧区间，checks 给出接缝、声音和下游复核项。先看剪点，再听混音，最后才考虑重做源片。原速整片复看与独立终验仍按交付流程执行。
