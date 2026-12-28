# 交片终验与交付包归档

模块文件：`scripts/lib/accept.mjs`、`scripts/lib/cloud.mjs`、`scripts/commands/{accept,cloud}.mjs`。BUILD 怎么用（关卡卡片、签名、何时跑）见 `build-accept` 技能的「视频」一节。

## 1. 终验（`accept`）

```text
vs.mjs accept --film <目录> [--sessions-closed] [--dry-run] [--json]
vs.mjs accept files --film <目录> [--csv] [--json]
vs.mjs accept waive --film <目录> --shot <镜头号> --attempt <N> --words "<用户原话>"
```

11 项全部从片子目录、批准副本目录和云端记录现算，不读任何缓存状态：

| 项 | 检查 | 不满足时 |
|---|---|---|
| 1 | 关卡 3 批准 `gate verify --check-scope` 通过（签名、副本、指纹、批准范围指纹：签后改 `shots.json`、外传白名单、预算都算没批），且签名覆盖 `accept files` 列出的全部文件：母版 `edit/master.mov`、剪辑表 `edit/edl.json`、交付包、全部 `qc/<镜头>/v<N>/report.json`、全部免检记录 `waiver.json` | 不通过 |
| 2 | 母版交接处验片：至少有一份 `kind: transition` 的 `report.json` 的输入指纹等于当前母版，且这些报告都是 `pass`（或 `needs_human` 有有效免检记录） | 不通过 |
| 3 | `shots.json` 里每一镜最新一份视频验片报告（`kind: video`；做法 A 的关键帧报告不算）是 `pass`，且不是 `valid: false`；`needs_human` 要有有效免检记录；`shots.json` 没有镜头也算不过 | 不通过 |
| 4 | 已签批预算没有超用（`budget.mjs` 同一份余额），批准副本对账无误 | 不通过 |
| 5 | `orders.jsonl` 里没有既没收取也没失败的下单 | 未就绪 |
| 6 | 没有在跑的代码渲染（`tmp/render/<镜头>/chrome-profile-<pid>-*` 目录在、且 pid 还活着） | 未就绪 |
| 7 | 执行会话都已写【已收尾】并归档：命令行查不到会话状态，由 BUILD 用 `get_task_digest` 核对后加 `--sessions-closed` | 未就绪 |
| 8 | 母版、剪辑表、交付版（`edit/delivery*`）都在；sha256（交付包另算 md5）写进终验记录 | 不通过 |
| 9 | 片子 `approvals/` 下每份批准文件和批准副本目录 `<代号>/` 下的同名文件逐字节相同，两边没有多出或缺少的 | 不通过 |
| 10 | 按关卡 3 签名逐个核对交付文件。只留本机时核对 `acceptance/local.jsonl` 最新一批的路径与当前 md5。上云时交付包每个文件在 `acceptance/cloud.jsonl` 都有记录，记录里读回的 md5 等于本机当前 md5 | 没有记录：未就绪；md5 不一致：不通过（`CLOUD_MISMATCH`） |
| 11 | [意图核对](intent.md) g3 逐条重验最新答复、证据指纹或用户改口原话和消息号 | 无清单时未就绪，用 intent add 补登。其他缺项不通过 |

结论：任一项不通过 → 退出码 `2`（`ACCEPT_FAIL`）；否则有未就绪 → 退出码 `3`（`ACCEPT_NOT_READY`）；全部通过 → 退出码 `0`（`ACCEPT_PASS`）。通过或不通过都写 `acceptance/accept-<N>.json`（带 `decided_at`、每项结论和交付物指纹，视频对账据此认为交片验收已有结果）；未就绪不写，`--dry-run` 不写。

**免检记录**（`accept waive`）：只有结论为 `needs_human` 的报告能免检。记录写在 `qc/<镜头>/v<N>/waiver.json`，绑定当前 `report.json` 的 sha256、覆盖它的全部 `needs_human` 项，并记下用户原话。免检记录必须随关卡 3 一起签名（`accept files` 会把它列进去）才算「签名免检记录」；报告重算后旧记录作废，重写时旧的改名为 `waiver-stale-<n>.json` 留底。

**关卡 3 请求**要覆盖第 1 项的全部文件：

```sh
node scripts/vs.mjs gate request --film "$F" --gate g3 --pack <预览包> \
  --file "$(node scripts/vs.mjs accept files --film "$F" --csv)"
```

## 2. 只留本机

用户明确选择只留本机时，BUILD 在关卡 3 的 `gate sign` 命令加 `--archive local`。已有云端签名须新建一版请求再签。签好后运行 `vs.mjs cloud local --film <目录>`，再跑终验。此命令只在原地记录交付包，不复制、不上传。每次追加一行，包含签名版本和每个交付文件的路径、md5。重签后须重新记录。缺记录为未就绪，文件变动或记录不符为不通过。

## 3. 云端归档（`cloud`）

关卡 3 默认签 `--archive cloud`。旧签名没有归档字段也走本节。只留本机的签名不授权上传。

```text
vs.mjs cloud plan --film <目录> [--json]
vs.mjs cloud record --film <目录> --file <交付文件> --drive-id <云端文件 id> --md5 <读回 md5> [--size <读回字节数>] [--json]
```

- **交付包**：默认模式 `edit/delivery*`、`delivery/**`，加上片子外传白名单里「发往 `google-drive` 且 `requires_gate: g3`」的规则匹配到的文件（跳过 `.` 开头的隐藏文件，遇到软链直接报错）。母版、剪辑表和过程文件不上传。`film.json` 没签名，改它只能扩大交付包、不能缩小；交付包发往云端硬盘一律验关卡 3，白名单里的 `requires_gate` 降不下来。`acceptance/cloud.jsonl` 不能是软链或硬链接（`HARDLINK_FORBIDDEN`）。
- **关卡 3 先验签**：`plan` 和 `record` 对每个文件都走 `egress check`（`google-drive`）：关卡 3 没有验签通过的批准（含范围指纹）、这个文件不在关卡 3 签名覆盖的文件里（`reason: NOT_COVERED`）、或路径经过软链（`reason: SYMLINK_FORBIDDEN`），都退出码 `3`（`EGRESS_DENIED`）。
- **不写到片子外**：`acceptance/` 和 `cloud.jsonl` 是软链（含悬空软链）时拒绝写入（`SYMLINK_FORBIDDEN`）；`edit/` 里不进交付包的软链（如预览）不影响，交付包里的软链报 `DELIVERY_UNSAFE`。
- `plan` 列出每个文件的大小、本机 md5、sha256、目标目录 `VideoStudio/片子/<代号>/交付/`，以及是否已有一致的云端记录。
- `record` 比对读回的 md5（和可选的大小）：不一致退出码 `2`（`CLOUD_MISMATCH`），不写记录；一致时向 `acceptance/cloud.jsonl` 追加一行（文件、大小、md5、sha256、`drive_id`、读回 md5、目标目录、时间）。文件不在交付包里退出码 `3`（`NOT_IN_DELIVERY`）；md5 不是 32 位十六进制退出码 `1`（`BAD_MD5`）。

归档步骤：

1. `cloud plan` 列清单。
2. 用 Cindy 的 Google Drive 插件上传到目标目录，再读回 `id,size,md5Checksum`。
3. `cloud record` 逐个比对写入。
4. 上传结果不明时绝不直接重传：先列目标目录查是否已在，在就读回 md5 再 `record`。
5. 全部写完后重跑 `accept`，第 10 项通过。

本模块不连任何外部服务；上传和读回由 BUILD 或导演用插件完成。

## 4. 工程素材归档、留存策略、安全回收与恢复（`storage`）

模块文件：`scripts/lib/storage-preflight.mjs`、`scripts/lib/archive-verify.mjs`、`scripts/lib/storage-reclaim.mjs`、`scripts/commands/storage.mjs`。

### 4.1 可归档内容与授权边界

- **交付包（`kind: delivery`）**：沿用第 3 节规则，发往 `VideoStudio/片子/<代号>/交付/`，须验关卡 3（`g3`）签名且非 `archive: local`。
- **工程素材（`kind: project`）**：包含源图、镜头、渲染、母版、配乐与剪辑工程，目标目录为 `VideoStudio/片子/<代号>/工程/`。**关卡 3 交片签名不扩大到工程素材**，也不得借分卷打包绕过外传白名单；每个文件须有针对 `google-drive` 的独立外传签名（如 `egress` 签批）。真人照片（`refs/photos/**`）、`archive: local`、缺授权或软硬链接一律留在本地并报缺口。
- **复用与不明上传**：`vs.mjs storage archive-plan --film <目录> --kind delivery|project` 优先复用远端已有的同摘要合规对象（`reuse_existing`）；遇到上传结果不明的对象标为 `query_existing_first`，先查原对象，绝不盲目重传。

### 4.2 留存策略与独立恢复验证

- 持久素材以获授权且**经独立回读与安全隔离恢复证实**的 Google Drive 归档为准，本地工作副本仅在制作和验收期间临时保留。
- 清单、文件名、大小、云端占位文件（`.icloud` / `.gdoc` 等）与自填回执均不足以证明可恢复。回收前必须运行：

```text
vs.mjs storage archive-verify --film <目录> --manifest <清单.json> --readback-dir <独立回读目录> --remote-state <远端状态.json> [--json]
```

- 清单的 `project_version` 使用当前关卡 3 签名版本（如 `g3-v2`）。按片子代号分别核对交付和工程目录，清单与远端填写相同的错误目录也会被拒绝。
- 校验核对远端存在、可读、未进回收站、目标目录与版本一致；多卷分卷须齐全并经纯 Node 安全解包（拒绝路径穿越、软硬链接与覆盖碰撞），逐件核对字节长度、`sha256` 与 `md5`。
- 校验通过后在工作目录外（`$VIDEO_STUDIO_STATE_DIR/recovery-indexes/<代号>/<manifest_id>.json`）写入**脱离工作目录的恢复索引**，回收工作副本后仍可独立读取。断网、缺授权、回读不符、缺卷或终验未通过时一律保留本地副本并给出具体原因。

### 4.3 工作副本安全回收前置条件与幂等执行

回收工作副本与交片终验共用同一份核验结果（`acceptance/accept-<N>.json` 的 `verdict: pass` 与 `archive_verification`）：

1. **前置条件缺一不可**：最新 `accept-<N>.json` 通过且绑定当前关卡 3 版本；关卡 3 非 `archive: local`；脱离工作目录的恢复索引 `restore_verified: true`；获得显式回收批准（`--approve-reclaim`）；工作目录不是同步盘、镜像、串流、占位或未知根。
2. **先预览再执行**：
   - 仅用本次从获准远端独立下载的目录和状态快照，原件、链接和手填索引均不可用。预览和执行时都要重新读回并比对内容。旧索引缺少核验记录时先重跑归档核验。
   - `vs.mjs storage reclaim-preview --film <目录> --index <恢复索引.json> [--other-films <目录,...>] --readback-dir <独立回读目录> --remote-state <远端状态.json> [--json]`：只读列出待回收清单与跳过原因。
   - `vs.mjs storage reclaim-exec --film <目录> --plan <预览.json> --index <恢复索引.json> --approve-reclaim [--other-films <目录,...>] --readback-dir <独立回读目录> --remote-state <远端状态.json> [--json]`：持独占锁逐项复查路径链、挂载设备号、`inode`、内容 `sha256`、Git 受跟踪状态、在制/排队/渲染/编辑占用、跨项目引用与远端实时状态后再删除。
3. **自动跳过项**：Git 受跟踪文件、软硬链接、路径替换、云端占位、未知文件、未在已证实归档清单内的文件、在制或跨项目引用素材、受保护控制文件（`film.json`、`approvals/`、`acceptance/`、`assets.json` 等）。绝不删云端对象，也不靠重建 `assets.json` 掩盖缺失。
4. **中断重试与双口径报告**：每回收一件即追加进度日志，中断后重跑重查未完成项，完成后再跑回收数量恒为 `0`。报告**分开输出** `logical_bytes_reclaimed`（文件逻辑长度合计）与 `volume_free_before_bytes` / `volume_free_after_bytes` / `volume_free_delta_bytes`（同卷实测可用量差值；APFS 共享块、快照或并发写入可能使实测差值为零或为负）。

### 4.4 恢复方式

仅凭脱离工作目录的恢复索引即可把归档内容恢复到干净目标目录并逐件核对摘要、剪辑工程引用及远端未变：

```text
vs.mjs storage restore --index <恢复索引.json> --target <目标目录> --readback-dir <独立回读目录> --remote-state <远端状态.json> [--json]
```

撤销代码无法找回已删除的本地文件；需要恢复时一律按恢复索引执行 `storage restore` 并复核摘要。

## 从本人当前对话送达

发卡前回读本人私聊，按时间从旧到新整理 messages，每条保留 role、sender、private、device、platform（phone、mac 或 windows）。user 取本人身份，segment 为段号字符串，成片则用 BUILD 终验返回的 final。来源不明就停止，禁止猜设备。

运行 `vs.mjs deliver prepare <片子目录> <来源.json>`。默认用手机版视频和参考图的本地路径。若已导入受管媒体，可在来源中提供 `media.video` 和按原顺序等长的 `media.images`（如 `cindy-media://` 引用）。地址必须是非空字符串，禁止内嵌 `data:` 数据。映射仅改变卡片显示地址，保留本地文件和校验字段。

再次核对最新输入设备未变。草稿卡由主控发，成片卡由 BUILD 发。两者都必须在原私聊原样发出 `deliver prepare` 返回的 `cindy_ui` 字符串内容（含起止围栏），禁止回落成纯文字按钮行。发完回读已发消息，确认有「通过」「要改」两个 `button` 节点，逐个核对 `props.send` 与对应 `card.buttons` 的 `send` 原文完全一致，才算发卡成功。无法回读、缺按钮或文字不符都要停止并说明原因。

手机只送压缩版，电脑还将 original 复制到 target.device 的本人目录，禁止换设备。收件侧读回 SHA-256，保存 ok、device、user、sha256 和电脑 original_sha256，运行 `vs.mjs deliver verify <计划.json> <回执.json>`。失败说明原因，仅在同一私聊提供可播放的压缩版，不能记送达。

## 实际交付件的同版回读

基础 assemble 只铺配乐。先逐件播放母版和每份压缩件，核对声音、剪辑、混音与导出效果。新带声交付的剪辑表使用 `schema: 2`。BUILD 在创建关卡 3 请求前用 `accept.mjs` 的 `nextStudioVersion(片子目录)` 只读取得下一版本，把各自的内容终检记录放入 `edit/edl.json` 的 `studio` 对象，以片内相对路径为键（如 `edit/master.mov`、`edit/delivery.mp4`）。每条记录使用 role 为 BUILD、usage 为 delivery、result 为 pass、version 为本次 g3 版本、at 为终检毫秒时间戳、sha256 为该文件摘要、edit 为去掉 studio 后剪辑表的 `sha256Json`、mix 为对该文件调用 `decodeMix` 得到的 PCM 摘要。写完再创建请求，核对分配版本与预读一致才签。并发占号时停止，重读下一版本并重新出请求，不回填已发出的请求。证据须来自审过的版本，不能在终验时从待验件补填。

新片按实际视频流识别交付包中的附加版本，不能只看后缀。即使主交付版合规，另附的 TS 视频也要有自己的终检记录和解码摘要。字幕、说明文档等非视频附件仍验签和归档，无需混音记录。

原第 8 项核对签批覆盖、实际文件和剪辑版本，逐件解码比对，缺轨、解码失败、换混音或错版须回到对应导出或复核步骤。摘要仅验证与所看版本相同，不能判断听感或把有意静默判成故障。无 schema 或 schema 为 1 且没有 studio 的旧片（包括带源路径的剪辑表）沿用原检查，不声称已做混音回读。11 项及 g3 签批不减。内容通过后仍要逐项核对送达卡、本人回复、批准和独立的归档回读，模拟回执不能证明真实送达。

## 三版复核

新流程在 edit/edl.json 用 schema 3。第 8 项同时重读三版，旧版沿用原检查。cross.preview 指定片内版本目录 folder 和 approved.json 文件摘要 approved。cross.candidate 及 cross.finals[文件路径] 各存复核计划路径 plan、原对照 comparison 和 qc report 结果的 sha256Json 摘要 digest。candidate.current 指向 assemble 生成的 candidates/current.json，终验重新读取其完整性、用途、版本、媒体、解码混音及 edl.json，核对每条入剪来源与帧区间。候选 versions.candidate.edl 使用该剪辑表的文件摘要。计划写入同一 approved，精修另带 cut（实际 clips 的 sha256Json）。观察方法见 [跨场验片](qc-vision.md#跨场验片与首看首听)。

母版与各交付版的 studio 回执分别记录 versions（preview、candidate、delivery），每版用自身的 picture、mix 和 version。预演带 approved，后两版用各自验片的 original。必须写 fullReplay=true 和空 pending，复核所有锁定事实及原片台词。任何核心未决项先退原导演。整片复看不能代替 g3，g3 不能代替送达或归档，离线夹具只证明演练链路。

把 mapPerformanceCuts 输出逐拍保留在 clips，一拍一行。另填实际入剪的 file 及 expected_frames，先按源起止帧与速度准备好对应片段，再让 assemble 读取成片混音 audio_track 和这份剪辑表。复核 rows 逐行带入 id（制作镜 shot，可重复）、sourceShot（该拍对应的原镜）、start、end、sha256（原素材），连演组也核对镜内切点。装配后才补 cross 与逐文件 studio 回执，签批覆盖最终剪辑表。完整演练见 tests/film-director-cut.test.mjs。

修订时，把本次拟采用的锁定事实与对白清单放入 cross.revision.locks，和分镜定稿的 script.data.selection.locks 对照。原导演可自行处理不改变锁定内容的剪点、表演或混音。拟更换已确认的结局或台词时，第 8 项拒绝交付，confirmation 返回 film-board，回原分镜确认流程，不额外加卡。只发现成片有偏差时先由导演按定稿返修。

离线回执沿用 simulated=true，片子、cross 或任一 studio 回执带此标记，整次终验只算演练。通过时返回 REHEARSAL_PASS、rehearsal_pass 和 production=false。仍运行原 11 项，结果不写入正式 accept-<N>.json，不证明真实送达，也不提供回收资格。
