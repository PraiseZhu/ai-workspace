# 视频对账

模块文件：`scripts/vs-reconcile.mjs`、`scripts/lib/reconcile-rules.mjs`、`scripts/vs-tick.py`。

做片子要等很多东西：出图出视频排队、验片报告、关卡回复。视频对账用一个不调模型的定时脚本每 5 分钟读一遍片子目录，按期限表算出谁该被叫醒，只叫醒本机会话；叫不醒就上报。

## 1. 两段分工

| 部分 | 做什么 | 不做什么 |
|---|---|---|
| `vs-reconcile.mjs` | 读片子目录，按期限表算出到期动作，输出 JSON。同一份输入（含 `--at`）永远同一份输出。 | 不写文件、不下单、不叫醒会话。 |
| `vs-tick.py` | Cindy 定时任务脚本模式的外壳（`cindy-script/1` 协议）。调用 `vs-reconcile.mjs`，按门铃缓存决定叫醒、疏通或上报，每个动作写一行 `due-log.jsonl`。 | 不调模型；不叫醒别台电脑的会话；`record` 模式不调用任何宿主方法。 |

`vs-reconcile.mjs` 只看 `film.json` 里 `status` 为 `active` 的片子，读这些文件：

- `film.json`：`codename`、`status`、`director_session`（导演会话）。
- `shots.json`：每镜的 `owner`（负责的执行会话）。
- `workers.jsonl`：派工登记（`vs.mjs dispatch record` 写），每行认 `session_id`、`worker_id`。没有这个文件视为一条登记都没有。
- `next.jsonl`：本版下一步登记（`vs.mjs next set|done` 只追加写入），每行记 `version`、`step`、`owner`、`due_at`、`receipts`、`status`。没有这个文件视为没有待接续的下一步。
- `orders.jsonl`：下单 `order`、收取 `collect`、失败 `fail`、手工导入 `import`、代码渲染 `render`，以及可选的进度行 `progress`（`{"type":"progress","order_id":…,"state":"queued|running|done","progress":0-100,"at":…}`；有 `running`、`done` 或进度大于 0 的单不算排队）。
- `qc/<镜头>/v<N>/report.json`：`kind`、`result`、时间（`recorded_at`、`created_at` 或 `at`，都没有时用文件修改时间）。`result` 为 `invalid` 或 `valid: false` 的报告算无效报告，原因读 `invalid_reason`；无效报告不算通过。「最新一份」取时间最晚的，时间相同取版本号大的。
- `approvals/requests/<关卡>-v<N>.json` 的 `created_at`；`approvals/<关卡>-v<N>.json` 存在即算这一版请求有了结果（不论过没过）。预算提醒读批准文件里的 `budget`，口径同 `budget.mjs`（`budget` 关卡各版累加，其他关卡只看最新版本号那一份，它不是 `pass` 或不带预算就不计），只用于提醒，不验签；下单时真正的门禁仍是 `order add` 的 `NO_BUDGET`。
- `edit/master*.mov|mp4|mkv` 的修改时间（判断有没有新母版）。
- `acceptance/requests/*.json` 的 `created_at`（交片验收请求）；`acceptance/*.json` 的 `decided_at`、`accepted_at`、`created_at` 或 `at`（验收结果）。
- 片子所在磁盘的剩余空间。

任一文件读不出或不是合法 JSON，`vs-reconcile.mjs` 以退出码 1 失败，不输出半截结果；`vs-tick.py` 这一轮判失败，门铃缓存不动。

正式运行时，PR 和视频各自在有本机登记对象时每轮派一个静默检查员。定时脚本仅能投递，检查员通过 `get_task_digest` 读状态，调用各自的 `reconcile-tick.py --health` 或 `vs-tick.py --health` 回报。状态和动作回执保存在各自状态目录的 `session-health.json`，不保存对话。交接必须先确认旧会话归档，回执不确定时停止重派并上报。检查员消耗模型额度，`record` 模式不派发。

视频对账（`vs-tick.py`）的会话检查名单与上报口径：

- **名单怎么取**：派检查会话前，脚本只读打开本机 Cindy 会话库（优先 `CINDY_DB_PATH`，否则依次查 `CindyGlobal`、`Cindy` 下唯一的 `cindy-*.db`，绝不写库），过滤掉 `status` 为 `archived` 或 `deleted` 的会话，只把还开着的会话交给检查会话；归档会话重新打开（`status` 变为 `active`）后，下一轮自动回到名单。会话库读不到、存在歧义或库里查不到某个会话时，不将其当成已归档，仍保留在名单里交给检查会话查。
- **什么时候报**：
  - **整批没跑完单独算**：一轮里没有任何会话收到回报（超时未回传 `--health`），记为「检查没跑完」，不给各会话增加「没查到」次数；连续三轮没跑完时，只给 BUILD 报一条（写明「检查没跑完」和影响的会话数），恢复收到回报后清零。
  - **单会话真查不到**：同批只有部分会话没回报，或检查会话回报某会话查不到时，仍按会话累计「没查到」次数，连续三轮上报 BUILD。
  - **同轮同因合并上报**：同一轮里多个会话因同一原因需要上报时，合并成一条发给 BUILD 并列出全部会话；投递失败重试时复用幂等键，不漏报、不重复。出错、额度不足、鉴权失败等上报照旧。

## 2. 期限表

上一版工作流方案附 A.6 共 12 行。按本版方案 Step 6 第 2 点删 2 行：Colab 残留（Colab 不做），渲染心跳（做法 C 改为本机 three.js 同步渲染，没有心跳文件，见附 E）；加 2 行：关卡 0 裁定、验片报告无效；再按附 D.1 加「排队超时」一行；#338 再加「干活的会话没登记」一行，加会话断线一行，#907 再加「本版下一步到期」一行，共 16 行。「磁盘」一行从 M3 MAX 改为本机（附 E.4）。

| 规则 | 等待 | 叫醒谁 | 期限 | 动作 |
|---|---|---|---|---|
| `session_health` | 已登记的导演、制作或验片会话出错，或有工作而宿主确认空闲 | 原会话 | 每轮检查，目标 10 分钟内续上 | 先查未收订单回执，禁止重下。连续续跑两次仍出错才交接，连续三轮没查到则上报 BUILD |
| `image_uncollected` | 出图（含润色、超分）已下单、没收取 | 下单的执行会话 | 10 分钟 | 收取 |
| `media_uncollected` | 视频、配音、转写已下单、没收取 | 下单的执行会话 | 20 分钟，之后每 20 分钟 | 收取 |
| `external_stale` | 任一外部任务超过 2 小时没结果 | 导演 | 2 小时 | 查单（不重发） |
| `queue_timeout` | 已接单但排队超过 30 分钟（初值，试跑后调） | 导演 | 30 分钟 | 导演查同一单和素材库 |
| `qc_missing` | 片段已到、没有验片报告（预览渲染 `render_preview` 不算片段） | 产出它的会话 | 10 分钟 | 验片 |
| `owner_idle` | 执行会话 6 小时没有新产物 | 该执行会话 | 6 小时 | 探活 |
| `assemble_due` | 全部镜头验片通过、没有新母版 | 导演 | 30 分钟 | 合成 |
| `gate_pending` | 关卡请求（关卡 1、2、3 与预算、外传、改范围）24 小时没结果 | 导演 | 24 小时，只 1 次 | 催关卡（经 BUILD 提醒用户 1 次） |
| `budget_80` | 已批件数或秒数用到 80% | 导演 | 立即，只 1 次 | 预算 |
| `disk_low` | 本机剩余磁盘不足 50 GB | 导演 | 立即 | 磁盘 |
| `acceptance_pending` | 交片验收发出 2 小时没结果 | BUILD（经修复员上报） | 2 小时 | 验收 |
| `g0_ruling_pending` | 关卡 0 定画风卡 24 小时没回复（#338 起设定矛盾由导演自己定，关卡 0 只剩定画风卡；规则 id 沿用） | 导演 | 24 小时，只 1 次 | 经 BUILD 提醒用户 1 次 |
| `qc_report_invalid` | 验片报告无效后 30 分钟没有新报告 | 导演 | 30 分钟 | 换候选重验 |
| `worker_unregistered` | 还在进行的对象的 `owner` 不在 `workers.jsonl` 里（按会话号比，`<设备号>::` 前缀不影响）：只查 `orders.jsonl` 里还没收货、也没失败的单，和 `shots.json` 里最新视频验片还没 pass 的镜头（候选版只过单路、带 `final_review_required` 的不算 pass）；已收货或已失败的单、已定稿的镜头不查，`orders.jsonl` 只能追加，历史单上旧的 `owner` 不会反复叫醒导演 | 导演 | 立即，之后每 30 分钟 | 补登记（`vs.mjs dispatch record`）；登记被拒（不是该角色的 `video-*` 路由，或 `managed_by` 为空）就按 `vs.mjs dispatch <角色>` 的模板重派 |
| `next_step_due` | 片子 `status` 为 `active`、`next.jsonl` 里有开着（`status: "open"`）的下一步且已过 `due_at`（即使尚未下单也生效，仅恢复开拍前也评估，此时只评估本条规则） | 记录里的 `owner`（与导演同会话时 `role` 记 `director`，否则记 `owner`；缺失回落导演） | 到 `due_at` 即触发（升级沿用 20/40 分钟疏通、上报） | 按本版下一步接续：正文带 `version`、`step` 和已登记 `receipts`，要求**先查回执、已送出的不重发**；不代替开拍、签名、意图答复或任何确认，完成后用 `vs.mjs next done` 结项 |

「下单的执行会话」取订单的 `owner`，没写就回落到导演并在动作里标 `fallback: NO_OWNER_SESSION`。「产出它的会话」取片段对应订单的 `owner`，再取镜头的 `owner`。

### 排队超时与补单（附 D.1）

`queue_timeout` 动作的 `details.supersede` 固定带三条约束，导演照做：

1. 先查同一单（不重发）和素材库里是否已有可用结果。
2. 要补单就用 `vs.mjs order add --supersedes <原单号>`：补单照常扣已批件数，没有余额停在 `NO_BUDGET`；对账计算已用件数时补单也算。
3. 原单晚到时另存，不覆盖补单结果，也不当作补单的同一张。

### 受理未知一次性提醒

外部付费单（非本机 `render`）未收取、未失败、未被补单取代，且没有开始生成（`progress` 未进入 `running`/`started`/`generating`/`done` 且进度不为正）：

- 无平台单号时，排队期限和 2 小时两者取较晚者，在此之前不发排队提醒。若已到排队期限且下单满 2 小时（扣除已登记暂停区间）仍没有非空 `platform_order_id`（订单行与 `progress` 行均缺失），对账只把原 `queue_timeout` 的「已接单、排队」提醒改为一条 `once: true` 的一次性导演提醒（`rule: queue_timeout`，独立去重命名空间 `key: <代号>|unknown_acceptance|<单号>`，`subject: <单号>`，`action: check_order`，`details.state: "unknown_acceptance"`），措辞写明「受理未知：只查平台历史和素材库核对，不重下、不自动催收」，不写「已接单」。
- `image_uncollected`、`media_uncollected`（出图/视频没收取）与 `external_stale`（外部任务没结果）提醒照旧触发，不被受理未知压掉。
- `vs-tick.py` 永久记住 `once: true` 的受理未知提醒，同一单后续轮次（含超过 24 小时）不再重复发该条提醒，也不自动升级或催收。
- 已有非空 `platform_order_id` 且排队超时的单保持原有 `queue_timeout` 措辞与补单约束不变。

被补单取代的原单不再触发收取、查单和排队提醒。原单在 `orders.jsonl` 里有 `collect` 记录时，按原单收图时间（`collect.collected_at`）与直接取代它的全部补单里最早的下单时间（`order.created_at`）区分：

- 原单收图时间早于直接补单最早下单时间：判为「收图后返修」。和补单链结果不撞路径也不撞 sha256 时，不生成晚到提醒；若和补单链结果撞了同路径或同 sha256，照旧立即告警并每 20 分钟重提。
- 原单收图时间晚于或等于直接补单最早下单时间，或任一方时间缺失、缺时区或不是合法日期时间：按原单晚到处理。不撞时提醒导演 1 次「另存为原单结果，不当作补单的同一张」；撞同路径或同 sha256 时叫导演「立即另存原单，恢复补单结果」，只要还撞每 20 分钟再叫一次（动作带 `repeat_sec`），并照常按 20/40 分钟疏通、上报，直到不撞为止。
- 补单链（如 A→B→C）每一环各按自己的直接补单判断先后；撞车检查对照取代原单的全部后继补单（补单的补单、首张补单失败后再补的单都算）。
- 被补单取代的原单不算这一镜的片段，不会因它要求验片。

## 3. 会话地址与「只叫醒本机」

- 会话地址写成 `<设备号>::<会话号>`，或只写会话号。只写会话号的视为在导演电脑上：设备号取 `--director-device`，其次环境变量 `VIDEO_STUDIO_DIRECTOR_DEVICE`，再次本机配置 `device_ids["m4-pro"]`。都没有时设备号为 `null`。
- `vs-tick.py` 只在动作的 `target_device` 等于本机设备号（`VIDEO_STUDIO_SELF_DEVICE`）时叫醒目标。设备号不同或为 `null` 时绝不叫醒它，直接记一行 `level` 2 上报：`ring` 模式下把上报发给本机的上一层，上一层也不在本机就只记日志（`ok: false`，`outcome: upper_not_local`）。

## 4. 升级与去重

| 级别 | 什么时候 | 发给谁 | 消息第一行 |
|---|---|---|---|
| 0 叫醒 | 动作第一次到期 | 目标会话（同一会话的多条合成一条） | `视频对账：<代号> <镜头或全片> <动作>` |
| 1 疏通 | 叫醒 20 分钟后仍到期 | 本机修复员 | `视频对账：疏通 <目标地址>` |
| 2 上报 | 叫醒 40 分钟后仍到期；目标不在本机；目标送不到（`ARCHIVED`、`DELETED`、`NOT_FOUND`、`AGENT_NOT_READY`） | 上一层：执行会话 → 导演；导演 → BUILD（经修复员转发） | `视频对账：<代号> … 上报`；报 BUILD 时修复员收到 `视频对账：上报 <BUILD 地址>`，正文首行 `[视频] 事故或卡住 <代号>` |

- 每级只发 1 次，24 小时内不重复；期限表里标「只 1 次」的动作永久只发 1 次。
- 期限表写了「之后每 N 分钟」的动作（视频、配音、转写收取，动作里带 `repeat_sec`）：动作 key 固定不变，升级照常按首次叫醒时间走；目标在本机时，距上次敲门满 N 分钟再敲一次（日志 `outcome: rewoke`，同一轮已升级就不重敲）；重敲时目标送不到（归档、删除等）就停止重敲，还没上报过的立即上报。目标不在本机时只上报 1 次，24 小时内不重复。
- 临时错误（不在上面 4 个错误码里）不写缓存、不推进级别，下一轮重试；叫醒、疏通、上报都一样。
- 修复员：`VIDEO_STUDIO_FIXER_SESSION` 指定本机常驻修复员；写了别台设备号的不用。未设时按需新建一次性静默修复员会话。修复员怎么处理 `视频对账：疏通` 和 `视频对账：上报` 写在 `build-accept` 技能「会话看护」（子 9 加这一句）。
- `record` 模式只记日志，不升级、不调用任何宿主方法。

## 5. 状态目录与日志

默认状态目录 `~/.local/state/video-studio`（环境变量 `VIDEO_STUDIO_STATE_DIR` 可改），不放 `~/.claude/state/`：

- `doorbell.json`：门铃缓存（每个动作的级别与首次时间）。
- `due-log.jsonl`：每个动作每次处理一行，固定字段：

| 字段 | 含义 |
|---|---|
| `at` | 本轮时间（UTC） |
| `film` | 片子代号 |
| `self_device` | 本机设备号 |
| `target_device` | 目标会话所在设备（未知为 `null`） |
| `target` | 目标会话号 |
| `action` | 动作（如 `collect`、`check_same_order_and_library`） |
| `level` | 0 叫醒、1 疏通、2 上报 |
| `ok` | `true` 送到、`false` 没送到或没有可送的对象、`null` 只记录未发送（`record` 模式） |

另有 `mode`、`rule`、`key`、`outcome`、`deliver_to`、`message`、`error` 等辅助字段。

## 6. 定时任务与从 `record` 切到 `ring`

在 M4 PRO 建 Cindy 定时任务「视频对账 · M4 PRO」（建之前先查有没有同名任务）：

- 脚本模式（`executionMode: "script"`），每 5 分钟，不调模型，入口 `python3 <技能目录>/scripts/vs-tick.py`。
- 环境变量：`VIDEO_STUDIO_TICK_MODE=record`、`VIDEO_STUDIO_SELF_DEVICE=<本机设备号>`、`VIDEO_STUDIO_FILMS_ROOT=<片子根目录>`；按需加 `VIDEO_STUDIO_BUILD_SESSION`、`VIDEO_STUDIO_FIXER_SESSION`、`VIDEO_STUDIO_QUEUE_TIMEOUT_MIN`。真实值只写在定时任务配置里，不进仓库。
- 能力只给 `sessions.dispatch`。任务配置轻量国产模型 `pi / deepseek/deepseek-flash:discount`（`providerId: "xd"`、`effort: "medium"`，不设 `modelGroup`），供 `sessions.dispatch` 继承。

`record` 跑满 24 小时后核对：

```sh
# 调度记录：每轮成功、花费 0（在 Cindy 定时任务的运行记录里看）
# 每一行的目标都在本机：
jq -s -e 'all(.[]; .target_device == .self_device)' ~/.local/state/video-studio/due-log.jsonl
```

输出 `true` 才把 `VIDEO_STUDIO_TICK_MODE` 改成 `ring`。出现 `target_device` 不等于 `self_device` 的行时不切 `ring`，先查那一行的会话地址为什么不在本机（叫醒别台会话会失败，还会让人误以为有人在跟）。

## 7. 手工运行与回放

```sh
# 看现在有哪些到期动作（只读）
node scripts/vs-reconcile.mjs --films-root <片子根目录> --director-device <设备号>
# 存一份快照，之后按固定时间回放（复盘或写测试）
node scripts/vs-reconcile.mjs --films-root <片子根目录> --dump-snapshot > snapshot.json
node scripts/vs-reconcile.mjs --replay snapshot.json --at 2026-12-16T12:00:00Z --director-device <设备号>
```

回放夹具在 `tests/fixtures/reconcile/`（设备号、会话号都是假值）。

## 验收主控和 BUILD 排队

沿用每五分钟的 ring 任务，只读本机排队快照及会话状态，按原登记、派工和独立主控识别发送方。只在有新动作时派发一次性收件检查，读表失败报 inbox_error。record 不派。脚本只有 sessions.dispatch 权限，派出检查不等于检查已执行。查本机状态目录 inbox.json 的 last.at、last.rows、last.blocked 和 claims。队列来源用宿主记录，用户本人、来源不明及正在投递的消息不动。未登记发送者提到判读也保留给 BUILD。仅固定首行「批准执行待验收」标为 PR 子单，按章程找 lead，不转视频主控。已登记视频执行消息从快照直接用 sessions.dispatch 转给本机独立主控，附原发送方和原消息号，正文不写盘。目标不在本机、登记失效或回执不符时保留原消息并报告。核对回执后才通知原发送方撤回，跨机通知交临时会话，通知不带原文。

每轮查所有 active 片子，包括等待签字、没有订单的旧片。按代号核实已有的独立验收主控，结合本机 leads、原登记、实际派工与会话列表查重。实际下单、出图或收片的人列入制作。核对在线状态、真实型号和运行框架。信息不全或多人合格先核查，不创建。缺席、离线、兼任或任一项撞车时，按片子锁定一次补主控请求。BUILD 收到先查重，核准新主控后下轮自动解除锁定。不得改写旧片账本。

达到三条或最早等满十五分钟，按来源和类别列出，BUILD 每轮先处理派单，定时任务按单号先办，原消息只核验是否已派，剩余只记。执行层消息单条即处理。调序只限有权的会话，失败保留原条。以消息号领取动作并核对目标回执。未知状态必须对照收发记录，不能盲发。核对过去一天的转发耗时可执行以下命令，时间从入队到收到回执。还须核对两边历史和巡检覆盖率，未采到样本不能算通过。

```sh
node -e 'const {claims,last}=require(process.argv[1]);const rows=Object.values(claims).filter(x=>x.op==="forward"&&x.at>=Date.now()-86400000);console.log({sample:rows.length,late:rows.filter(x=>(x.status==="confirmed"?x.end*1000:Date.now())-x.at>300000).length,blocked:last.blocked.length})' "$HOME/.local/state/video-studio/inbox.json"
```

### 登记验收主控和制作方

BUILD 开主控或接手旧片时，先跨设备查全会话和派工，核实职责与实际运行回执。不可用片名、代号或标题推断不存在。执行 `node skills/build-accept/scripts/inbox.mjs --register`，标准输入传 JSON 对象，含 ref（片子代号）、lead 和 makers 数组。lead 和每个制作方取 get_task_digest 的 ok、session_id、current_route（仅 model 和 harness）。主控确认不做制作后另传 producing 为 false。makers 包含在外机调度的会话，地址保留设备前缀。换人须核实并把原登记地址传入 replace。

登记写在 VIDEO_STUDIO_STATE_DIR（默认 ~/.local/state/video-studio）下的 film-seats.json，独立于旧片账本。未登记返回 verify，先由临时会话查全，已有合格主控就登记。只有确认没有合格主控才请求补开。数据不全保留原消息并报错。

### 段会话自派自收与主控单镜收口办法

常规单镜验片由该段制作会话自己派验片员、自己收卷合成报告，不再逐次交给主控；只有分歧、作废请求和待人工三类情形交主控收口，不再报给 BUILD。

#### 段内自派自收规则

1. **固定派单正文**：制作会话跑完 `vs.mjs qc-program` 和 `vs.mjs qc pack` 后，调用 `vs.mjs dispatch qc|qc-b --film <目录> --shot <镜头号> --attempt <N> --digests <回执>` 获取固定派单正文（含验片包路径、按路由隔离的答卷输出路径 `out/vision-video-qc.json` / `out/vision-video-qc-b.json` 与 `prompt_sha256`），照原文发给新建的验片 Worker。制作会话不得读取验片包内容、不得自己答卷、不得改派单正文一个字。
2. **登记派单方与独立性**：派单后立即执行 `vs.mjs dispatch record --film <目录> --role qc|qc-b --receipt <回执> --dispatcher <制作会话> --shot <镜头号> --attempt <N> --prompt-file <实际派单正文文件> --digests <回执>`，从实际派单正文或回执 `initial_task` 核算 SHA-256（禁止仅传裸指纹）并把派单方会话、验片员会话与正文指纹写入 `workers.jsonl`，核验验片员的模型和运行框架都与本镜制作会话不同。
3. **收卷核对与首卷唯一**：验片员写出答卷后，由该段制作会话调用 `vs.mjs qc record --self-qc --film <目录> --shot <镜头号> --attempt <N> --vision <答卷> --verifier-model <读回模型> --route video-qc|video-qc-b --digests <回执>` 收卷合成报告。收卷核对：验片员已按本包登记、派单正文 SHA-256 等于模板输出且来源于实际正文、验片员与本镜制作会话不同模型且不同运行框架，并沿用现有越界、编号、对照图与连续两份无效升级检查；任一不符本卷无效且已有报告不变。同一包同一路只认第一份有效答卷，重验须新出包（新尝试号），旧卷保留；作废只能由主控按现有作废裁定做（主控裁定专用第三份复看卷不参与普通替换）。
4. **结果分流**：结论为 `pass` 或 `fail` 时，全程无需主控登记，制作会话直接继续（`pass` 进下一步，`fail` 走 `vs.mjs repair plan`）；仅在 `needs_human`（含连续两份无效升级）、收到作废请求（`--void-request`，落盘持久化直至主控完成作废裁定）、或双路验片结论相反（一路 pass、一路 fail）三种情形下，收卷结果写明交主控（`hand_to_lead: true`，不产出 `pass` 或 `fail`），停在本镜交主控处理。

#### 主控单镜画面收口办法与退回主控

主控收到段会话转交的分歧、作废或待人工后，单个镜头、单只手这类画面判断由验收主控自己收口，不再报给 BUILD。

1. **先放大重核**：主控和旁读不一致时，主控先放大重核一次。
2. **第三方事实复看**：重核后仍不一致，另请一位没看过这张图的验片员，走 `video-qc-b` 路由复看。复看者不能和制作同型号或同运行框架；只有一个可用型号时，用全新会话，并在裁定文件里写明。严禁制作会话参与复看，严禁让复看者看到前两份结论。
3. **只问看得见的事实，不问结论**：复看提问只问肉眼可核的局部事实（例如：哪件东西在前、衣襟是否压住袖子、轮廓或边缘有没有断开、指尖从哪一侧伸出、有无粘连或多余突出），不问「过不过」「是不是缺陷」「算不算通过」这类结论。
4. **按事实定，不用多数票**：事实支持旁读的，主控不能推翻。不用「三份取两份一致」，因为不同型号会一起认错同一处。
5. **仍说不清按正常大小看**：按正常播放或浏览大小看，看不出问题的记观察，看得出的按有缺陷改图。结论写进裁定文件，不报 BUILD。
6. **唯一上报口**：只有复看后仍说不清、且影响范围或名额时，主控在消息里明确写明「复看后仍说不清，且影响范围或名额」，才报给 BUILD。

**自动退回规则**：登记主控发给 BUILD 的消息，如果没有签字申请文件、没有加名额、改范围、例外放行、补派、误单入账、重传、工具故障、答卷格式不合或磁盘空间等请求，也不是事故，且未明确写明「复看后仍说不清，且影响范围或名额」，内容又是请 BUILD 看图判单个镜头的画面，由 `inbox.mjs` 归为 `return`；`vs-tick.py` 在对账时直接用 `sessions.dispatch` 退回本机主控，附上上述收口办法并请主控仅撤回发给 BUILD 的排队副本（原文不写盘，演练保留「演练，不用判读」）。主控回执确认后才记 `confirmed`；无回执或投递失败时保留原消息、记 `unknown`/`failed` 并报 BUILD 一次，下一轮不重复退（同一条只退一次）。拿不准一律归 `build` 留给 BUILD，不误退。BUILD 空闲时直接收到的，按同一规则退回，不看图、不判。
