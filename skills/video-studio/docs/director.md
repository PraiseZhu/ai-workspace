# 从定稿到首偏差

导演只改片内的底稿。分镜到粗片为止，film-roll 只核对定稿、范围和开拍批准并交接。没有获准制作就停在这里。准备包和派发模板都不执行订单。原来的带声难镜试片、本人确认、签名、暂停和返修次数限制继续生效，见 [试片与成片](studio.md) 和 [返修](repair.md)。

## 一份底稿

以 [合成雨夜样例](../tests/fixtures/director/shot.json) 为例，输入文件只需 direction、draft 和 capability。把 draft.base_digest 设为 director-shot.mjs 的 baseDigest(导出镜头)，取完整的 shots.json 镜头，连同 shot、正整数 revision 一起绑定。CLI 以片内实际导出为准。改意图递增 revision，换构图重新核对摘要。明确允许自由发挥的内容列入 free，没有可放开的内容用空数组。未知项待补，不填成自由发挥。

从 video-studio 目录运行，第二条只在需要保存时执行。

```sh
node scripts/vs.mjs learn prepare --film ./film --shot rain --input ./intent.json --json
node scripts/vs.mjs learn prepare --film ./film --shot rain --input ./intent.json --commit --json
```

默认只预览。能力版本未核实留空，needs_evidence 时不发布。只有显式提交才写 director/packages/<版本摘要>.json。同版只核对。director.direction 是全片方向快照，intent 是底稿快照，lock 记录方法、输入、风格、策略、代次和可用引用。make、review、settlement 以同一个 version 串联。结算只给回查键，不声明制作成功。改派生内容无效，重建只读底稿和当前导出。

## 主法按最容易丢失的信息选

|风险|主法|雨夜检查点|
|---|---|---|
|构图|精确分镜|鞋和水面在首尾帧的位置|
|时序|节拍|追赶、停顿、转身的重拍|
|主体|极简|只突出落脚|
|接触|物性|触地后才溅水|
|声画|声音|脚步声与接触点的关系|
|空间连续|连续长镜|镜头绕过路灯后追逐方向不反转|

可按 risk 自动选，也可在 method 明定一项，reason 记录取舍。最多一条 supplement。JSON 只传递数据。同构图 A/C 只共用意图，C 取导出相机和四段事件，不生成模型提示词。新题材或 decline 拒用推荐可照常走原流程，不加试片，不记失败。

### 逐镜验收首尾构图

逐镜打开同一版 `program.json` 的 `endpoints`，对照验片包的首尾三联图和 `report.json` 的 `endpoints` 两路回答。按[首尾帧起步线](qc-program.md#首尾帧对照)核对每个有参考图的端点。数值在线内且回答一致才算达标。缺证据先补齐，回答有分歧就回看实际画面。线外按 `defects.json` 的 `fix_2` 改首尾构图、缩短运动后重出；用户有意要求的偏差写进契约 `intentional` 并附用户原话。用 `order trim` 时参考最佳帧号定入出点，裁完再量一次。

## 按角色重建

受信宿主每片每轮调用一次 createDirector(loadDirection)，将返回的 compile 连同 input、host 放在 buildFilmDispatchTemplate 的 shot 选项里。未提供 shot 沿用原模板。host 由宿主绑定，不能从底稿恢复权限。只经 visual-context.resolve 核对同轮授权，方向或策略变化重建快照。公开引用只发给本轮制作员，不附工程摘要或整库。失效、撤回、无库就移除推荐。宿主可提供 advice(version) 当场核准一条私有建议，失效返回空，不从文件加载回调。模板只供交接，恢复先查原回执和订单，禁止重复派工、下单或换通道。

- 制作员拿本镜动作、边界和适用引用。
- 独立验片传 original，含 revision、version、picture 和 mix。先正常速度看同版带声片，复述所见所闻，再报第一处偏差及帧号。不给历史方法、候选标签、私有引用或工程台账。
- 原制作席位返修用 repair=true，传同版 first（version、frame、observed）和 original，只交首偏差和原件。

## 先查剪辑再查源

落脚前溅水先查剪辑点。locateDeviation 在 seamChecked 后用入剪区间 [cut,end)、源入点 source、成片 fps、源 sourceFps 和变速倍率 speed 重算源帧。裁剪、变速或变帧率后按当前片段重新映射，缺映射就停。源片正确只修接缝，拼接失败不提升为终版。已确认的故意跳切、静默和错位保留。

invalidate 比较两版按入剪顺序排列的镜头。dialogue 只影响对应口型与指令，mix 只复核声音，anchor 沿 depends_on 重核依赖画面。删镜、换序核新接缝和终版。以上范围不免除全片必验项。

### 逐个验收剪辑点

按 `edit/assemble-check.json` 的 `cut_points` 顺序，逐个看 `seam` 的判线依据、数值和 `within`。同场时打开交接窗口包的 `reference-cut-<序号>.png`，按同一序号对照 `report.json` 的 `seams` 各路答案，检查左右两帧主体位置、朝向和动作能否接上。数值在线内但答案说不连续，或缺少数值时，回看前后各半秒核实。换景别或换场只按色差判线，结合导演表核对光线变化是否有意。

同场同景别的切点在线外，若是有意跳切，写明导演表里的设计依据。说不出有意安排的理由，就返修下一镜的首帧图，重出下一镜、重拼并复查该切点。同场连续动作可选「下一镜首帧取上一镜实出末帧」，需等上一镜定稿，会影响并行制作，默认不用。

## 《等一下》镜 03 的制作交接

主控先看 02 的袖口。观众可能以为父亲会接手，转折必须在结果未知时发生。孩子重新捏住鞋带才是刺激，等结系好再收手就读不出这次选择。以下片段补入 draft，另按实际导出镜头填 shot、revision 和 base_digest。reason 留给主控，goal 只写能拍出来的目标。派验片时原指令也保持中性，不附剧本、片名寓意或这个例子。

```json
{
  "goal": "同框看清两双手之间的空隙和大手的新落点",
  "before": "父亲蹲着，大手伸向鞋带",
  "trigger": "孩子重新捏住鞋带再试",
  "response": "大手减速，接触前停住，松指，撤回",
  "after": "掌根落在自己膝上，肩随后下沉，仍蹲着",
  "must": ["孩子再试后才撤手，全程不碰鞋带", "掌根落膝后肩才承重"],
  "free": ["呼吸", "衣褶"],
  "avoid": ["代系", "催促"],
  "risk": "时序",
  "method": "节拍",
  "reason": "让观众在结局未知时看出父亲选择等待",
  "depends_on": ["S02"],
  "supplement": "固定侧前中近景，父左孩右，鞋带、指尖、膝盖分离，手与裤子有明度差"
}
```

先摆出伸手、停手、落膝三个姿势。缩小后两手重叠，就先改构图，别延长停顿。能看见手却在孩子再试前撤回，就改时序。再排节拍，最后润色呼吸和衣褶。此例全片 24 fps，F166 再试、178 减速、196 停、212 松指、218 撤回、252 掌根落膝、268 肩承重。镜内从 F132 起算。只用这些帧定位草图，模型不支持精控时按先后验，不承诺逐帧命中。既有试片、手脸检查和终验照常执行。

### 制作员查落膝动作

拿到本镜后，若难点是落膝后如何承重，在摆姿势前用本轮已授权的 creator 宿主调用 visual-context 的 resolve。请求用 schema=1、task=video-method、stage=video、intent=consult、terms=["表现承重"]、constraints=[]、need=[]。由宿主在 facts 放入已确认的“支撑接触”，有“失重”或“刻意悬空”也如实带上，不为命中补条件。已拒用就不查。

只在命中时用同一宿主和原请求、refs、view 调 expand，核对 weight-settle 的版本与动作，按本镜 must 先稳住掌根再移重心。无命中、关闭或库不可用沿用原制作包。撤回、换版或过期就弃用旧引用，拒绝即停止取用。只在本席位核对姿势，不把正文或引用写回底稿、发给盲验或另派一次任务。原 video-studio 的 video_prompt 仍按原路径查询。

### 一次表演，多处入剪

签名前把候选镜交给 film-board 的 `planPerformances(shots,{fps,model,maxFrames})`，用返回的镜表继续原 preview 和确认。只有同场同段、同 performance、同 model、同 cast（人物约束标识）、同听者、轴线及首尾状态连续才连演。模型能力未知、复杂接触、等待实出尾帧或已有签名就单拍。先排镜再定图与整句时码，确认合镜后的首尾图和原镜号来源。未合镜的新计划可在首镜标 performancePlan:true 导出段号。旧片不重排。

导演在片内保存工作快照，用 `vs.mjs dispatch make --film <片目录> --plan <工作快照.json> --prompt <本次指令> --json`。目录、版本、原声和分镜先按原流程核准。快照含以下内容。

- codename、pilot（原 pilot 输入，沿用已确认镜表的 id、segment、beats 和 performanceInput 内字段，时码为全片帧）、tasks、receipts、seats（最多 4）和 occupied（其他在途制作段号字符串数组）。每项任务含 id、shot、kind、orderId（准备工作用稳定关联号）、inputSha 和 dependsOn（任务号数组）。同镜同类只排一次。依赖实出尾帧的制作镜在 pilot 的 dependsOn 写前镜号，requiresTail 设为 true。
- 每轮串行核对原登记和订单，再按 templates 每段发给唯一制作会话，已有会话续派。不同段同时开工；同段独立工作在同一份指令并行做。prepare、dialogue、ambience、music、edit 只准本地备料，不付费、不升档。video 还需试片通过，模板本身不代表授权。沿用定稿、意图、分段确认、预算、签批、订单去重、收单和终验。暂停不派。blocked 说明等待原因。
- 派出后立刻登记，下一轮带回任务的 id、shot、version、orderId、inputSha 与 status（unknown 先查、received 已收、failed 已失败），核实后才记 verified:true。失败先查原单再局部重排。视频实收还需原账本 collect 对应的 sha256、frames 和逐拍实测源边界 cuts。核对动作后才填，不能复制计划。completed 和 clips 只供恢复及剪辑，不写订单。源帧 sourceStart/sourceEnd 和全片帧 start/end 均左闭右开，speed 为源长除以成片长。按句号去重 cues，声音可跨画面切点，保留说话人、嘴型和整句时码。
