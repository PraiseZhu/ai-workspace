---
name: video-studio
description: 视频工坊终版技能：用镜头契约、贵步骤输入门禁、来路审计、外传白名单与视频专用路由（video-*）管理 2D/3D 短视频片子项目。覆盖片子初始化与接管、镜头契约生成、付费下单门禁、回执通道漂移检测与手工片段登记，供导演 lead、执行会话与 BUILD 按统一契约协作。
---

# video-studio — 视频工坊

按 `rules-lib/visual-creative.md` 的只读入口取本轮依据。制作走 video-studio，独立验片走 qc 且不收推荐，仍须原派发与付费门禁。未启用沿用原流程，拒绝即停。

目标见 [PROJECT_GOAL.md](PROJECT_GOAL.md)，目录结构与下单说明见 [README.md](README.md)。模块细节见 [docs/film.md](docs/film.md)、[docs/contract.md](docs/contract.md)、[docs/orders.md](docs/orders.md)。

## 开工、恢复与局部返修

原负责人承接时用 `vs.mjs learn close --input <登记文件> --commit --json` 登记 open 与预期镜头，回报时按原作品族、镜头和修订登记终态，关闭时核对 missing。恢复先用 `vs.mjs learn reconcile --json` 比对，确认缺项再加 `--commit`。缺口不阻断交付，不唤醒已关闭任务。制作前用 `vs.mjs learn recall --input <条件文件> --json` 核对，提交包时再次核验。默认关闭，独立验片不读。授权与撤销见 [返修说明](docs/repair.md)。

- 开工沿用原派工消息。导演登记并协调，制作按镜头契约在下单前核对门禁，验片员独立按 questions.json 输出 vision.json。每个收件人只用一个派工入口。用 `--prompt` 或兼容的 `--message` 补充任务，同文只送一次，冲突由原派单方合并后重试。任务文本不增加授权。
- 恢复沿用派工回执和订单记录，不重复派工、不重复下单。授权和签名仍有效就不重复询问。范围指纹不符、签名失效或用户叫停时按原规则暂停，不能以局部返修绕过整片暂停。
- 主控按同一镜头、同一版本一次汇总反馈，已结项无新证据不重开。局部返修只复核受影响镜头和前后衔接，其他获准且独立的镜头继续。保留开拍和成片两次方向验收、原签名与全片必验项。复用已有记录，不另发消息、调用模型、付费或上传。

## 用户叫停和恢复

收到明确叫停，先在原片目录登记，再停止相关会话。只有用户明确恢复才登记恢复。把下面的变量换成实际片子目录、记录人和用户原话。

```sh
node scripts/vs.mjs pause --film "$film" --by "$actor" --quote "$stop_words"
node scripts/vs.mjs resume --film "$film" --by "$actor" --quote "$resume_words"
```

两次操作分别向片子目录的 `pauses.jsonl` 追加时间、记录人和原话。不要改签批引用的 `film.json`。暂停期间不叫醒、接手、上报、派检查或转交该片消息。恢复后对账扣除暂停时间，待转交消息继续按原回执去重。不要根据沉默或会话异常自行推断暂停或恢复。

## 退出码约定

- `0`：成功
- `1`：程序错误或参数缺失
- `2`：校验或检查不通过（如 `validate`、来路扫描发现未知文件、验签不通过）
- `3`：被规则门禁拒绝（如 `order add` 拒绝、重复下单、外传被拒、`ALREADY_FILM`）

## 命令总表

入口为 `node scripts/vs.mjs <命令> [参数]`，从 `scripts/commands/*.mjs` 自动注册子命令（文件名即命令名）。

| 命令 | 用途 | 状态 |
|---|---|---|
| `init --project <目录> --title <片名>` | 在已有 git 项目铺片子目录模板 | 已实现（子 1） |
| `validate --film <目录>` | 校验 `film.json` 与 `shots.json` 字段、重叠、总时长（±1 帧）、模式（`A`/`C`）与外传白名单 | 已实现（子 1） |
| `status --film <目录> [--json]` | 从片子文件现算各镜头阶段与在途单数（只读，不写状态文件） | 已实现（子 1） |
| `scope --film <目录> [--check] [--json]` | 计算批准范围指纹 `scope_sha256`；`--check` 核对当前指纹是否被最新一版带范围的已签批准覆盖，不覆盖退出码 `2`（`SCOPE_MISMATCH`） | 已实现（子 1；`--check` 子 12） |
| `adopt character-refs --project <目录> --character <id> --ref <片内图> --label <说明> [--derived-from <来源>] --reason <原因> [--dry-run]` | 开拍后给已有角色补登一张参考图，重发 g0 后由 BUILD 核对签发，见 [批准说明](docs/approvals.md) | 已实现 |
| `adopt --project <目录> --asset-list <清单> [--warmth-unit ratio\|diff]` | 接管已有项目为片子，只新增文件不改已有文件；`--warmth-unit` 声明资产清单冷暖值的单位 | 已实现（子 1；`--warmth-unit` 子 12） |
| `contract --film <目录> --shot <镜头> [--json]` | 合并设定卡、片子铁律与镜头字段，输出镜头契约与 `contract_sha256` | 已实现（子 1） |
| `order check --film <目录> --ledger mivo [--shot <镜号>] [--est <张>] [--est-videos <段>] [--est-sec <秒>]` | 输出已验签余额（和 `order add` 同一份计算，不读 `film.json` 未签名预算），预计用量超出余额时拒绝；新签带 `shot_fingerprints` 的批准支持 `--shot` 按镜头契约指纹核对，单镜升版只影响被改镜头，见 [docs/approvals.md](docs/approvals.md#开拍后按镜头契约指纹核对) | 已实现（子 1；子 9 改走验签；`--shot` #1048） |
| `order add --service mj-web --film <目录> --order <号> --shot <镜> --step keyframe --maker-model <模型> [--slot first或last] [--refs <片内路径>]` | 已绑套装、按片授权与外传签批核验后登记静态图占位。视频仍只走 Mivo | 已实现 |
| `order list --film <目录> [--order <号>] [--shot <镜>] [--service <服务>] [--pending] [--json]` | 只读查询在途单、收取回执和失败记录 | 已实现 |
| `order add --film <目录> --order <号> --shot <镜> --step <步> --maker-model <模型> …` | 经输入门禁与范围门（同 `scope --check`，含本地 render 单）校验后追加下单记录到 `orders.jsonl` | 已实现（子 1；范围门子 12） |
| `order recollect --film <目录> --order <原单号> --platform-order <原平台任务号> --file <新图> ... --reason <原因> [--evidence <片内证据>] [--dry-run] [--json]` | 从同一任务重新取回整批原图后，只追加更正，旧图作废，不重计额度。见 [收图更正](docs/orders.md#静图收取与更正) | 已实现 |
| `order collect --film <目录> --order <号> --files <路径,…> [--route <实际通道>]` | 静图逐张完整解码通过后整批入账，收取产物计算 sha256，实际通道与声明不同时写 `route_drift: true`；视频单逐个解码记实出帧数与 `actual_duration_sec`，预算已用秒数按请求与实出取大 | 已实现（子 1；实出记账子 14），见 [docs/orders.md](docs/orders.md) |
| `order fail --film <目录> --order <号> --reason <原因>` | 外部服务明确失败时记录失败 | 已实现（子 1） |
| `order trim --film <目录> --order <视频单号> [--file <原片段>] [--shot <镜>] [--start <帧>] [--end <帧>] [--out <shots/ 下路径>]` | 把视频单交回的片段带来路裁到契约帧数（帧号从 0 起，`--end` 默认按契约帧数算），派生片段记在原单号下、`credits: 0`，原片段只读不动；之后用派生片段跑 `qc-program`、验片和合成 | 已实现（子 14），见 [docs/orders.md](docs/orders.md) |
| `order upgrade --film <目录> --draft <草稿单号> --order <升档单号> [--owner <会话>] [--json]` | 主控或该镜所属分段的已登记制作会话经文件锁自登记升档（`owner` 记发起会话），须先有全片粗剪确认或对应段确认回复，见 [docs/orders.md](docs/orders.md#升档归属与到期叫醒) | 已实现（#1045；全片确认门 #1047） |
| `order remind --film <目录> [--draft <草稿单号>\|--order <升档单号>] [--json]` | 汇总到期应收取的在途升档单并按升档单 `owner` 列出叫醒对象，或检查草稿到期提醒，见 [docs/orders.md](docs/orders.md#升档归属与到期叫醒) | 已实现（#1045） |
| `order reply --film <目录> --reply <回复.json> [--json]` | 登记本人对全片 480P 粗剪确认卡（`segment: "all"`，通过或点名 `redo_segments` 要改）或既有分段卡的回复，见 [docs/orders.md](docs/orders.md#全片-480p-粗剪一次确认) | 已实现（#1047） |
| `audit --film <目录> [--sha <sha或文件>]` | 列出镜头目录查不到来路的文件，或打印完整来路链 | 已实现（子 1） |
| `import --film <目录> --shot <镜> --file <文件> --source flow\|manual` | 登记手工片段，来路记 `import`、积分记 `0`（只归主控） | 已实现（子 1） |
| `import-void --film <目录> --shot <镜> --sha256 <摘要> --reason <原因>` | 主控手动作废误登记的导入，保留原行（只归主控） | 已实现 |
| `egress allowlist-add --film <目录> --pattern <单文件> --services <服务列表> --reason <原因> [--requires-gate egress] [--insert-before <已有规则>] [--request <片内申请>] [--dry-run] [--json]` | 开拍后增补白名单。迁入片必须附申请。增补后暂停外传，按 [签批流程](docs/approvals.md#开拍后增补外传白名单) 由 BUILD 签发新版 `egress` 并验签 | 已实现 |
| `egress check --film <目录> --asset <路径> --service <服务> [--shot <镜号>]` | 检查素材是否允许发往目标服务；要求的关卡批准走 `gate verify` 同一套验签，新签带 `shot_fingerprints` 的批准支持 `--shot`（或按 `shots/<镜号>/` 推断）按镜头核对，单镜升版不影响未改镜头 | 已实现（子 1；子 9 改走验签；`--shot` #1048） |
| `gate request\|sign\|verify\|status` | 关卡请求、BUILD Ed25519 签名、验签与关卡状态现算；`g0`/`g2`/`g3`/`budget` 请求的 `--file` 或 `--pack` 覆盖的文件里必须有图片或视频（请求记 `media`，签名时按文件重算，对不上报 `MEDIA_MISMATCH`，没有报 `NO_MEDIA`）；新签带 `production` 的 `g0` 与带 `egress_revision` 的 `egress` 写入 `shot_fingerprints` 按镜头核对；关卡 1 在 `config/budget.default.json` 默认上限内由 BUILD 直接签 | 已实现（子 3；画面与关卡 1 上限子 13；按镜头指纹 #1048），见 [docs/approvals.md](docs/approvals.md) |
| `qc-program --film <目录> --shot <镜> [--video <片段>\|--image <图>] [--endpoint first\|last] [--attempt <N>]` | 逐帧程序检查（帧数、闪白、突变/回跳、停帧、短时事件、音画差、颗粒分数、参考帧统计）；输入是 `order trim` 派生片段时记 `input.trimmed_from`；参考帧统计超容差写看图确认题 `vision_questions` | 已实现（子 4；裁帧与看图题子 14），见 [docs/qc-program.md](docs/qc-program.md) |
| `assemble --film <目录> --edl <剪辑表>` | 按剪辑表拼出母版（ProRes 422 HQ）与交付版（H.264），仅用配乐轨 | 已实现（子 4） |
| `repair plan --film <目录> --shot <镜>` | 读取验片报告并按缺陷表给出下一步对症修法 | 已实现（子 5），见 [docs/repair.md](docs/repair.md) |
| `plan --film <目录> [--json]` | 计算每镜风险分、标出 3 个样片镜头与推荐做法（A/C） | 已实现（子 5） |
| `learn record --film <目录> --shot <镜>` | 向资料库追加配方记录 | 已实现（子 5） |
| `metrics --film <目录> [--json]` | 现算 5 项过程指标 | 已实现（子 5） |
| `render --film <目录> --shot <镜> [--frames <帧号,…>]` | 做法 C：本机 three.js + 无头 Chrome 确定性逐帧渲染 | 已实现（子 6），见 [docs/render.md](docs/render.md) |
| `vs-reconcile.mjs` / `vs-tick.py` | 视频对账纯计算与 M4 本机脚本模式定时叫醒 | 已实现（子 7），见 [docs/reconcile.md](docs/reconcile.md) |
| `qc pack\|record\|report` | 静帧用 `qc pack --kind keyframe --endpoint first\|last` 与程序检查指定同一端；生成看图验片包（白边编号、2×2 放大、对照图）与校验验片报告；`qc pack --stage candidate\|final\|sample`（默认 `final`）定验片阶段，新片只要 `video-qc-b`，旧片候选版只要 `video-qc`，旧片脸部特写的定稿版和样片还要 `video-qc-b`，只过候选版的脸部特写不能下视频单；段内制作会话用 `qc record --self-qc` 自收卷，同包同路首卷唯一，双路分歧、作废请求（`--void-request`）与待人工结果写明交主控（`hand_to_lead: true`）；与 `qc-program` 用同一个 `--attempt` 时，程序检查的看图确认题进包，必需路由都答过就不再记 `needs_human: ["program"]` | 已实现（子 8；`--stage` 子 13；看图题进包子 14；段内自收 #1046），见 [docs/qc-vision.md](docs/qc-vision.md) 与 [docs/reconcile.md](docs/reconcile.md) |
| `exam add --suite likeness-<系列> --film <目录> --file <图> --has-defect true\|false --id <题号> --basis <依据> [--crop x,y,w,h]` | 导演签完 g0 后，只能经 add、retire、pack、grade 维护本系列。禁止手改库内 JSON、在片内另设库、改其他考卷或自行提交资料库 | [建卷与重考](docs/qc-vision.md) |
| `exam retire --suite likeness-<系列> --item <题号> --reason <原因> --basis <依据文件> [--json]` | 撤下 `likeness-<系列>` 指定考题（保留原题并追加时间、原因、依据路径与指纹，置考卷待重考）；撤下后不再出包、不计入可信核对，也不再剔除原本只因该题被排除的角色已登记参考图 | [建卷与重考](docs/qc-vision.md) |
| `exam run\|pack\|grade\|status` | 考卷运行、出卷、判分与可信表 `trust.json`；`exam pack --suite likeness-<系列>` 必须带 `--film <同系列片子目录>`，角色设定从片子设定卡读、和正式验片同源 | 已实现（子 8；`--film` 子 12），见 [docs/qc-vision.md](docs/qc-vision.md) |
| `escape add --film <目录> --shot <镜> --file <文件> --defect <类> --words "<原话>"` | 漏检回灌：把用户发现的漏检收入考卷并标记待重考 | 已实现（子 8），见 [docs/qc-vision.md](docs/qc-vision.md) |
| `accept --film <目录> [--sessions-closed]`、`accept files\|waive` | BUILD 交片终验 11 项（含意图核对 g3）、关卡 3 覆盖清单、签名免检记录 | 已实现（子 9；意图项 #749），见 [docs/accept.md](docs/accept.md) |
| `deliver prepare\|verify` | 按最近输入设备准备确认卡并核验送达；传 `film_wide: true` 拼全片 480P 粗剪一次确认卡（点名要改段局部再确认可加 `segments`） | 已实现（全片粗剪 #1047），见 [docs/orders.md](docs/orders.md#全片-480p-粗剪一次确认) 与 [docs/accept.md](docs/accept.md#从本人当前对话送达) |
| `intent add\|answer\|list\|check --film <目录> [--gate g0\|g3] [--json]` | 只追加意图清单（`intent/ledger.jsonl`）；`check` 按 `g0`/`g3` 逐条复核答复、片内证据 SHA-256 或用户改口原话与消息号，不通过退出码 `2` | 已实现，见 [docs/intent.md](docs/intent.md) |
| `ready --film <目录> --gate g0 [--json]` | 开拍前全片就绪只读检查：特写角色独立对照图、所需考卷在要派验片路由上可信、开拍前出图额度；退出码 `0` 才签 `g0`，任一不过退出码 `2` | 已实现（#1043），见 [docs/ready.md](docs/ready.md) |
| `budget pre --film <目录> [--json]` | 统计开拍前各版本目录 `receipts.jsonl` 已用生成任务次数（同一任务号去重、明确未受理不计），对比默认上限 60 次加验签加额，超上限退出码 `2` | 已实现 |
| `standing check\|record\|revoke --film <目录> …` | 按片授权核对与依据登记/撤回：联合核对画风套装通道、已签外传白名单、开拍前额度或已签预算、暂停与撤回、意图清单授权原话及未知在途单，`check` 支持 `[--shot <镜号>]` 按镜头契约指纹核对，授权内退出码 `0`、授权外退出码 `2` 并写原因类别 | 已实现（`--shot` #1048） |
| `cloud plan\|record` | 关卡 3 批准后云端归档清单与回读 md5 校验 | 已实现（子 9），见 [docs/accept.md](docs/accept.md) |
| `storage check\|reserve\|release\|status\|archive-plan\|archive-verify\|restore\|reclaim-preview\|reclaim-exec` | 工作卷空间峰值预检与并发原子预留、交付包与工程归档区分、独立回读与脱离工作目录恢复索引、验收后工作副本预览与幂等回收 | 已实现（#752），见 [docs/accept.md](docs/accept.md) |
| `dispatch <lead\|make\|qc\|qc-b> --film <目录> [--shot <镜> --attempt <N> --digests <回执>] [--prompt <任务正文>] [--json]`、`dispatch record --film <目录> --role <角色> --receipt <回执> [--dispatcher <制作会话> --shot <镜> --attempt <N> --prompt-file <文件> --digests <回执>]` | 输出该角色的派工模板（只带 `video-*` 的 `model_group`，不带 `model`、`agent`、模型所在电脑和 `effort`）；段内制作会话对 `qc`/`qc-b` 传 `--shot` 与 `--attempt` 取固定验片派单正文与 `prompt_sha256`；派完用会话读回登记到 `workers.jsonl`，路由不符、`managed_by` 为空或验片员与制作同模型/同运行框架退出码 `2`，没登记的执行者被视频对账报 `worker_unregistered` | 已实现（子 13；段内自派 #1046），见 [README.md](README.md) 与 [docs/reconcile.md](docs/reconcile.md) |
| `director replace --film <目录> --from <旧主控地址> --to <新主控地址> --to-digest <新主控回执文件> [--dry-run]` | 迁入片开拍前更换导演，核对会话回执，追加迁入修订和派工登记。先用 `--dry-run` 预览 | 新导演回执取自 `get_task_digest`。在册制作方缺型号时，在同一 JSON 顶层附 `maker_digests` 数组，每项为对应制作会话的 `get_task_digest` 回执 |
| `next set\|done\|list --film <目录>` | 在片子目录只追加 `next.jsonl`，登记/完结/查看本版下一步（`version`、`step`、`owner`、`due_at`、`receipts`、`status`），同版同 step 重复 `set` 幂等；到期由视频对账 `next_step_due` 叫醒 `owner` 接续并要求先查回执、已送出的不重发，不代替开拍、签名或任何确认 | 已实现（#907），见 [docs/reconcile.md](docs/reconcile.md) |

## 工作卷空间预检与验收后回收

### 检查顺序

实际写入入口（`init`、`adopt`、`order add|collect|trim|upgrade`、`render`、`assemble`）在写盘或登记付费单前统一执行同一套工作卷预检：

1. **探测实际工作卷与共享容量池**：取卷可用配额与共享容量池（如 APFS 容器）可用空间中的较小者。
2. **核对并发预留与保底**：扣除其他在途任务未落盘预留和策略保底（`storage-policy.json`、`local-values.json` `storage` 段或 `--min-free-gb` 可配），核对当前峰值写入（素材、并行帧、编码、分卷、校验和恢复临时峰值）是否放得下。
3. **原子预留与重查**：通过后原子写入预留记录；重试复用同一 `task_key` 但仍重查，阶段扩量前先重查，异常退出须确认写入者已停止才释放。

### 暂停条件

出现以下任一情况立即拦截当前新增写入或下单（退出码 `2` 或 `3`），不中断其他已运行任务、不破坏已有产物：

- 可用空间扣除并发预留与预计峰值后低于保底（`STORAGE_INSUFFICIENT`）
- 峰值估算缺失或无效（`STORAGE_ESTIMATE_MISSING`）
- 读盘失败或工作卷/挂载漂移（`STORAGE_PROBE_FAILED`、`STORAGE_VOLUME_DRIFT`）
- 预留记录损坏或锁忙（`STORAGE_RESERVATION_CORRUPT`、`STORAGE_LOCK_BUSY`）

### 恢复步骤

1. **继续制作**：清理无关大文件、等待在途任务释放预留，或切换到空间足够的工作卷后重跑对应入口命令；已有产物保持原样。
2. **验收后安全回收**：须先通过 `accept`（`acceptance/accept-<N>.json` `verdict: pass` 且非 `archive: local`），经 `storage archive-verify` 独立回读验证并生成工作目录外的恢复索引，再跑 `storage reclaim-preview` 核对清单，获准后运行 `storage reclaim-exec --approve-reclaim`。中断后重跑自动续接，完成后再跑回收为零。
3. **从恢复索引回填**：需要取回已回收的素材时，按工作目录外保存的恢复索引运行 `vs.mjs storage restore --index <索引.json> --target <目录> --readback-dir <独立回读目录>`，逐件核对摘要、剪辑表引用与远端未变。

## 角色与路由约定

视频工坊只用 `video-*`（不与 PR 路由混用；定义在 `sync/video-routes.json`，仅装 M4 PRO），未列活停下问，不借 `praise-*`：

- 新片由 `video-lead`（仅 GPT-6.3 Astra xhigh，禁用 Opus 5.6 与 Claude，不可用就等）主控，`video-make`（Neon medium）制作，`video-qc-b`（Muse xhigh）验片。制作或验片不可用就等。逐次核实真实回执与 allowed_readbacks，型号和运行框架都要独立。
- 没有新流程定稿的旧片沿用非冲突原阵容（主控仅限 GPT-6.3 Astra 或与制作不同框架的 Neon，同样禁用 Opus 5.6 主控与验片）和双人验片；可在片子目录放经最新改范围批准签名覆盖的 `qc/policy.json`（声明必须两路镜头、同型号主控裁定镜头与手部更正镜头，详见 [docs/qc-vision.md](docs/qc-vision.md)），并支持 `vs.mjs dispatch record --role qc-b` 登记 `video-qc-b` 派工回执。
- Opus 5.6 严禁担任新旧片导演、备用主控、调度、验片员或终验，且不得接触工作台代码或改写任何已有 Skill（详见 `rules/restricted-executor.md`）。
- 旧账本中的 `video-director` 对应主控，`video-story`、`video-art`、`video-tweak` 并入制作。旧名称中只有 `video-qc-b` 仍可派工，兼做在制旧片脸部特写的定稿版和样片复核。`video-qc-b` 与 `video-qc` 均过才算过。默认第二位只用 Muse。旧片（含迁入双路片）可用 `dispatch qc --qwen` 或 `dispatch qc-b --qwen` 显式改派单席到 `video-qc-q`。Qwen4 35B 须先通过 hands 考试。单卷题库用两个新会话各答一份重新出包的全卷，当前题库下每份都须及格。成对题库仍须两集都过。验片按原席位登记。新片不变。
- **段内自派自收验片**：开拍后各段制作会话（`video-make`）跑完 `vs.mjs qc-program` 与 `vs.mjs qc pack` 后，直接调用 `vs.mjs dispatch qc` / `vs.mjs dispatch qc-b`（传 `--film`、`--shot`、`--attempt`、`--digests`）取得固定派单正文并自行派给新建验片 Worker，派完立即用 `vs.mjs dispatch record`（传 `--dispatcher`、`--shot`、`--attempt`、`--prompt-file`、`--digests`）登记派单方、验片员与实际正文指纹，严禁改动派单正文、读取验片包内容或自己答卷；收到答卷后由本段制作会话用 `vs.mjs qc record --self-qc` 收卷合成报告，验片员须与本段制作会话模型和运行框架均不同，同包同路只认第一份有效答卷；`pass` 继续、`fail` 按 `vs.mjs repair plan` 返修，仅双路分歧、作废请求（`--void-request`）与待人工交主控裁定（详见 [docs/reconcile.md](docs/reconcile.md)）。

### 受限创作制作与独立交付流程

**受限制作的真实派工和交付接收目前关闭。** 可信宿主还需绑定实际执行会话与隔离启动凭证，并提供同一会话的派工拒绝记录。只有这些证据和操作系统隔离自检均经独立主控核验，才可开放。

`restricted-make` 仅供检查清单、身份字段与本机隔离条件。模板返回停用状态，不提供启动命令。缺少条件时交回主控，不得换用普通高权限 Worker。身份夹具和外部进程拒绝记录仅用于本地测试。详见 `rules-lib/restricted-executor.md`。

视频工坊自身代码改走 PR；片子操作另开 `video-lead`，代码执行会话不兼任。开会话、派 Worker 一律照 `vs.mjs dispatch <角色> --film <片子目录>` 模板只传 `model_group`，派完用 `vs.mjs dispatch record` 登记。派活模板由 `scripts/lib/dispatch.mjs` 生成，运行前从本机配置 `~/.config/ai-workspace/local-values.json`（可用 `AI_WORKSPACE_LOCAL_VALUES` 覆盖）读取真实路径与设备标识，缺键直接报错，不使用默认值兜底。

## 三方协作规矩

### 导演 lead

1. 用户说「视频开工」「定角色」「定分镜」任一句时即由 BUILD 开出该片视频主控；开拍前由主控推进定角色（`film-cast`）和定分镜（`film-board`），确认卡按 [docs/accept.md](docs/accept.md#从本人当前对话送达) 在用户本人私聊送出并按用户原话登记意图清单（`node scripts/vs.mjs intent add` / `intent answer`）。
2. 开拍前每次出图前先跑 `node scripts/vs.mjs budget pre --film <目录>`（默认上限每片 60 次生成任务，超上限退出码 `2`）；超上限或余量为零时在下一次出图前停下，在用户本人私聊发带画面的加预算卡，用户批准后向 BUILD 发 `[视频] 改范围签字 <片子代号>` 请 BUILD 签名加额（`gate sign --pre-tasks <次数>`）。
3. 每次被叫醒先处理消息点名的事项。进度从片子目录文件现算，不另建进度台账文件。一项阻塞不挂起其他项，继续推进不受影响的任务。
   - 授权内的模型参数、选稿返修和镜头取舍由主控自己定，不报 BUILD。单镜、单图、提示词、补图和分镜衔接也由主控负责。授权内不向 BUILD 请示。
   - **按片授权**：已授权片子内，主控用 `node scripts/vs.mjs standing record --film <目录> --intent <意图编号>` 登记用户的授权原话依据；按片授权仅限出图与网页图片编辑，视频生成仍须用户当次授权。仅受理、未明确终态或缺键无法排除同单时先查原单。常规制作（含 Mivo 出图与 MJ 网页带图编辑）前先跑 `node scripts/vs.mjs standing check --film <目录> --channel <mivo|mj-web> --assets <文件…> --tasks <次数>`（有未闭合在途单需区分不同单据时附 `--request-key <单据键>`），核对通过（退出码 `0`）由主控自主执行，不再逐单问本人、不向 BUILD 转批。核对不通过（退出码 `2`）时按原因类别停下，属新平台、新外传对象或素材、超额的按 `[视频] 改范围签字 <片子代号>` 走；技术判停照旧走修复、不放宽校验；伙伴和定时任务永不出图。
   - 派出和入队不算完成，以回执和验收证据为准。主控对照每项任务的验收标准逐项核验证据，不达标就返修并复验。只把需要用户本人看的新版成果送到本人私聊。
4. 每次开工或恢复量产前先比对 `vs.mjs scope` 批准范围指纹，不符时先停。主控用 scope --decision 记录调整依据，变动定稿才请用户确认。
5. 不亲手批量出图或出视频，开拍后按段数放开并行上限（视频总单最高 40 段，等待本人确认或未过期登记等待中的分段不占名额）派发 `video-make` 执行会话；段内验片由各段制作会话按固定派单正文自派 `video-qc-b`（旧片双路含 `video-qc`）Worker 并自收卷，主控负责分歧裁定、跨段一致性、分段验收与合成。
6. 涉及 Mivo 出图与视频时只用正式版插件，参考图通过显式绑定传入且不超过 4 张、全部须在设定卡 `bible.json` 登记。

### 执行会话

1. 下单前必须通过 `vs.mjs order check` 与 `vs.mjs egress check`（开拍后单镜升版只影响被改镜头，未改镜头带 `--shot <镜号>` 照常放行）；调用 `vs.mjs order add` 通过门禁并登记后立即结束本轮，不挂轮询。
2. 收到「收取」叫醒后再执行 `vs.mjs order collect`；全片 480P 粗剪确认通过（或未被点名要改）后，由所属分段的已登记制作会话用 `vs.mjs order upgrade --owner <本会话>` 经文件锁自登记升档，到期由 `vs.mjs order remind` 按升档单 `owner` 列出提醒对象、并由视频对账（`vs-reconcile.mjs` / `vs-tick.py`）叫醒对应制作会话收取（`import` 与 `import-void` 仍只归主控）；若同一去重键存在状态不明的在途单，先查单不重发。
3. 段内验片由本段制作会话按 `vs.mjs qc-program`、`vs.mjs qc pack`、`vs.mjs dispatch qc` / `dispatch qc-b`、`vs.mjs dispatch record` 与 `vs.mjs qc record --self-qc` 自派自收；仅双路分歧、作废请求和待人工交主控裁定。
4. 同一镜头同一种缺陷自动返修最多 2 次，再改必须换做法或模型。
5. 场次完成后回复最后一行写 `【已收尾】`。

### BUILD 伙伴

1. 用户说「视频开工」「定角色」「定分镜」任一句时，BUILD 只开该片视频主控（`video-lead`）、置顶并登记（开拍前无制作方），不亲手推进开拍前工作，不转发分段卡。
2. BUILD 只在开拍（g0）和成片（g3）两处做方向验收：分别按意图核对 `node scripts/vs.mjs intent check --film <目录> --gate g0`（签 g0 前并运行 `node scripts/vs.mjs ready --film <目录> --gate g0` 做开拍前全片就绪检查，退出码 0 才签）与 `node scripts/vs.mjs intent check --film <目录> --gate g3`（不通过退出码 `2`）逐条核对用户原话要求有答复和证据，不判单镜、单图和执行细节。新签带 `production` 的 `g0` 与开拍后外传增补 `egress` 按镜头契约指纹 `shot_fingerprints` 核对，单镜升版只影响本镜。开拍后按段验收交主控，预算不设上限、逐单记账；开拍前加预算按用户批准签名加额。
3. 开视频主控、关卡卡片、签名、交片终验与云端归档的操作见 `build-accept` 技能的「视频」一节。

## 状态目录与本机配置

- 默认运行状态目录：`~/.local/state/video-studio`（可用环境变量 `VIDEO_STUDIO_STATE_DIR` 覆盖）；绝不写入 `~/.claude/`。
- 本机配置 `~/.config/ai-workspace/local-values.json`（可用 `AI_WORKSPACE_LOCAL_VALUES` 覆盖）提供：
  - `paths.video_library`（环境变量 `VIDEO_STUDIO_LIB_DIR` 优先）
  - `paths.video_approvals`（环境变量 `VIDEO_STUDIO_APPROVALS_DIR` 优先）
  - `device_ids["m4-pro"]`（导演会话所在设备）

## 带声试片与私有候选复验

用 `node scripts/vs.mjs studio --input <隔离证据.json> --json` 核对试片、分段和成片三阶段。按[离线复验说明](docs/studio.md)处理缺件和超时。先核带声难镜与本人回复，再按依赖滚动合剪，未获段批准的候选仅供私审。内容终检通过后才核送达、本人确认、正式批准和归档回读。此命令不下单、不写账、不代签，模拟通过不能启动生产。

## 开拍分段

新片从 film-roll 交接。各段制作会话按 [下单](docs/orders.md#分段草稿与升档) 登记 480P 草稿并自派自收段内验片；全部分段草稿收齐后，主控按 [全片 480P 粗剪一次确认](docs/orders.md#全片-480p-粗剪一次确认) 与 [送达](docs/accept.md#从本人当前对话送达) 拼全片粗剪并在本人私聊发一张确认卡。本人通过后全片各段制作会话同时按草稿号用 `order upgrade --owner <本会话>` 升 1080P；本人点名要改的段改好后只对这些段单独再确认，其余未点名段直接升档（既有每段旧卡兼容有效）。分段由主控验收，成片由 BUILD 终验。

### 新片验片对照题

初始化写入 `canary_version: 1`，接管旧片不写。可见手、角色、字卡、无手道具、纯空间依次锁定 hands、likeness-系列、typography、props、spatial。错类拒绝，缺合格题转人工。按 [专项对照题](docs/qc-vision.md#新片专项对照题canary_version-1) 生成原创建模的成对题，校准与留出集分别双路考试。复标分歧或无法数指根的题隔离封存，不修改历史成绩。

## 冻结版本保护、独立验片与交付说明

事后说明影响方向的关键取舍时，只在原普通交付可承载处附带（每个根任务 0–3 项），依托现有图稿或同版带时码片段，分列已定部分、授权内自主选择与事后未试建议；无适合位置就不加，用户追问时先核实依据再解释。

- **只补解释不改冻结底稿与版本**：底稿 `reason` 参与 `director-shot.mjs` 版本摘要计算，单为补写解释严禁改动已冻结底稿（含 `reason`）、`shots.json`、版本摘要、已发布制作包（`director/packages/<version>.json`）或验片输入，避免触发无谓重签或版本漂移。
- **真实改动走新修订，旧确认不复用**：本人明确要求调整镜头节奏或方向且在获准范围内时，按原流程递增 `revision` 修订相关底稿并核对 `base_digest` 与范围签名，按 `invalidate` 识别受影响依赖与失效项后重走制作与复验；严禁借「只补解释」沿用旧确认。
- **独立验片保持盲评**：独立验片（`video-qc` / `video-qc-b`）按既有验片入口保留各自输入——逐镜带声交接仅传同版原件（`original`）与既定判据，看图验片（`qc pack`，含关键帧、视频、转场）仅传整份脱敏验片包（编号图片、放大图、对照图与 `questions.json`）；两类场景均严禁传给验片员制作方偏爱、推荐结论、弃选理由、候选标签、历史成败、私有引用或工程台账，避免泄漏答案或影响独立判断。
- **原送达卡与回填保持不变**：全片粗剪确认卡（含点名段再确认卡）、既有每段旧卡、成片卡及原样回填（含确认包）严格沿用 `vs.mjs deliver prepare` / `verify` 与 [docs/accept.md](docs/accept.md#从本人当前对话送达) 原流程——`cindy_ui` 正文、按钮（`通过` / `要改` 及 `send` 原文）、签名、来源归属与回读校验逐字不变，不塞入附加字段、不改按钮、不发第二张卡，也不为解释新增投递、试片、制作或真实订单。
- **受众隔离**：同时涉及公开事项与私有作品、片子记录或私有标记的判断，只在对等权限定向交付，不跨范围转述或复制到总单、公开仓及无权会话，私有标记在无权接收端零出现。

## 主控给 BUILD 发消息

执行层的逐镜判读、验片争议、答卷有效性、分段验收直接找独立验收主控。主控不得下单、出图或收片。单个镜头、单只手这类画面判断由主控自己收口，不报 BUILD：与旁读不一致时先放大重核一次；仍不一致就走 `video-qc-b` 路由另请一位没看过该图的独立验片员复看（与制作错开型号与运行框架，仅单型号可用时用全新会话并在裁定里写明；制作会话不参与、复看者不得看到前两份结论），只问看得见的事实（如哪件东西在前、边缘是否断开），不问结论；事实支持旁读的不能推翻，不用「三份取两份一致」；仍说不清的按正常大小看，看不出问题记观察、看得出改图，结论写进裁定文件（详见 [docs/reconcile.md](docs/reconcile.md#主控单镜画面收口办法与退回主控)）。仅明确写明「复看后仍说不清，且影响范围或名额」时留给 BUILD，其余单镜画面判断发到 BUILD 会自动退回主控。

主控只向 BUILD 发 4 种消息，首行固定为以下格式之一，其余消息由收件箱退回主控并附四种格式：

- `[视频] 改范围签字 <片子代号>`（含加预算、外传；对应 `video-scope`，同批合成一份，正文附 `approvals/requests/` 下的 JSON 路径和 64 位十六进制指纹）
- `[视频] 开拍交定稿 <片子代号>`（定角色、定分镜定稿并过 `vs.mjs intent check --film <目录> --gate g0` 后交 BUILD 核对并签 g0）
- `[视频] 成片终验 <片子代号>`（对应 `video-final`，正文附 `acceptance/requests/` 下的 JSON 路径）
- `[视频] 事故或卡住 <片子代号>`（对应 `video-incident`）

改范围签字、成片终验、事故或卡住三类发 BUILD 只用以下入口，在工作台仓根运行。仅发送成功返回的 message，退出码 2 不发。演练不用判读，不改登记。

```sh
node skills/approve-exec/scripts/to-build.mjs --mode video --kind video-scope --ref "$FILM_CODE" --lead "$LEAD" --batch "$BATCH" --topic "$TOPIC" --body "$BODY"
```

### 制作中滚动粗剪

导演用带声分镜预演定戏。收片人核实每份动态稿的版本、用途、实出动作和切点后，剪辑人按[私有粗剪](docs/studio.md#收到一镜就更新私有粗剪)运行 `vs.mjs assemble --film <片目录> --candidate input.json --json`。缺件看局部，齐套后导演在原看样节点用本版 review 原速连看带声全片，先修剪点与混音。候选仅供私审，不写段批准、最终签批或送达。精修版仍走原母版、交付、全片复核和独立终验。
