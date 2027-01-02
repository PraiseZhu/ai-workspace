# 下单门禁、只追加账本与来路审计

## MJ 网页静态图

网页局部编辑沿用套装中的同版本出图入口。套装含 `mj-web-9` 时，用 `standing check --channel mj-web-9-edit --assets "$ref" --tasks 1` 预检，下单时用 `order add --service mj-web --capability mj-web-9-edit --refs "$ref"`，其余参数见下例。每张原图仍须通过已签外传白名单检查。

`mj-web-<版本>-edit` 中的版本指网页入口。订单的 `engine` 由 `config/mj-web-edit-engines.json` 按入口版本填写，调用方不能覆盖。根据 MJ 网页编辑器说明，V9 编辑使用 `8.2`，不授予 `mj-web-8.2` 出图权限。未登记的编辑版本退出 3，不写订单。

`mj-web` 只登记静态图，支持 `gen`、`keyframe`、`polish`、`polish_sunburst`、`upscale` 和 `upscale_4k`。视频仍只走 Mivo。以下命令只检查和记账，不向平台发请求。

片子必须有有效的按片授权、允许该通道的画风套装和与当前白名单一致的外传签批。纯文字单也要满足这些条件并通过范围和预算检查。参考图还须在设定卡中登记。`--refs` 和 `--input` 使用片内文件路径，不能传裸指纹、软链或真人照片。逐个核对要外传的素材，确认白名单中要求的关卡已签批。

```sh
node scripts/vs.mjs standing check --film "$film" --channel mj-web
node scripts/vs.mjs egress check --film "$film" --service mj-web --asset "$ref"
node scripts/vs.mjs order add --film "$film" --service mj-web --shot S06 --step keyframe --maker-model "$model" --order frame-a --slot first --refs "$ref"
node scripts/vs.mjs order list --film "$film" --service mj-web --pending --json
```

同镜同版首尾帧使用不同单号和 `--slot first`、`--slot last`。帧位只用小写字母、数字、短横线或下划线。未传时保留 `shot|version|step|inputSha`，传入后追加 `|slot`。同键在途报 `CHECK_ORDER_FIRST`，先查原单，不能换槽重投。已收取报 `DUPLICATE_ORDER`，复用单号报 `DUPLICATE_ORDER_ID`。

成功后执行 `order collect --film "$film" --order frame-a --platform-id "$platformId" --file "$output"`，用 `audit --film "$film" --sha "$sha"` 追溯来路。关键帧验片通过后才可作为视频输入。只有确认失败才执行 `order fail --film "$film" --order frame-a --reason "$reason"`，随后可换新单号重试。

`order list` 只读原账本，可按 `--order`、`--shot`、`--service` 组合筛选。JSON 的 `orders` 列表显示 `pending`、`unknown_acceptance`、`collected` 或 `failed`，保留帧位、平台单号、文件指纹与时间。旧单缺服务名时按 `mivo` 读取。

### 受理未知（`unknown_acceptance`）

外部订单（非本机 `render`）未收取也未失败，且没有开始生成（`progress` 未进入 `running`/`started`/`generating`/`done` 且进度不为正），若下单满 2 小时（扣除 `pauses.jsonl` 中已登记的暂停区间）仍没有非空平台单号（原单行和 `progress` 行均无 `platform_order_id`），`order list` 读回状态为 `unknown_acceptance`；该状态仅在只读回查时计算，不改写 `orders.jsonl`，且仍包含在 `--pending` 列表中。已有非空平台单号、已开始生成、已收取或已失败的单状态不变。

标为 `unknown_acceptance` 后**只查不重下**：不会自动重下或自动催收，也不放宽重复下单和付费额度检查；同去重键再次下单仍报 `CHECK_ORDER_FIRST`，复用单号仍报 `DUPLICATE_ORDER_ID`。核实平台历史与素材库后，有结果则执行 `order collect`，确认未受理或失败则执行 `order fail`。

## 外部出图通道画风套装门禁

`vs.mjs order add` 对所有会付费或外传的外部**出图**通道（包括 `mj-web`、`mivo` 等）在下单前都会按对应通道核对片子的画风套装与按片授权（`standing`），不只核 `mj-web`；**视频单（`--step video`）照旧由已签视频模型、预算和范围门禁把关**，不按静态图画风套装拦下。

- **套装外通道拒收**：片子已绑定画风套装但本次外部出图通道不在套装允许列表内（例如套装只有 `mj-web-9` 时执行 `order add --service mivo` 静图单），以退出码 `3`、`CHANNEL_NOT_IN_KIT` 拒收，不向 `orders.jsonl` 写任何行（即使尚未建 `standing/ledger.jsonl` 也不被缺依据错误掩盖，传入 `--supersedes` 也不能绕过）。
- **套装与授权异常拒收**：套装冲突或损坏（`KIT_CONFLICT` / `INVALID_KIT`）时外部出图下单拒收；已建 `standing/ledger.jsonl` 但授权已撤回、意图改口或账本损坏时，外部出图单与视频单均拒收不写账。
- **不误拦范围**：套装包含对应通道（如含 `mivo-9` / `mivo-edit`）时照常下单；本机做法 C 渲染（`--step render --service local|local-render`）不走外部通道套装门禁；未绑定画风套装且未建 `standing/ledger.jsonl` 的旧片子与测试夹具照原样放行；带 `--supersedes` 的合法补单不被 `standing` 的在途单未知状态（`UNKNOWN_ORDER`）误拦；`mj-web` 原有外传门禁与错误码（`EGRESS_DENIED` / `CHECK_ORDER_FIRST`）保持不变。

## 用户暂停期间

付费下单前用 `order check` 提交本次预计用量，遇到 `FILM_PAUSED` 立即停下，核对错误中的记录人和叫停时间。暂停期间禁止付费下单和升档，可继续查单、收取已有结果。只有用户明确恢复并登记 `resume` 后才能继续下单。

### 旧流程停拍、按新流程重开开拍前

用户明确要求重开开拍前工作时，由主控引用用户当次原话，注明记录人。仅凭旧签批或重新登记按片授权不能恢复。

```sh
node scripts/vs.mjs resume --film "$film" --scope preproduction --by "$recorder" --quote "$quote"
```

此时只有开拍前静态出图可通过 `standing check`，仍须满足按片授权与外传白名单，只用开拍前余量。旧签批预算和不限额模式均不生效。订单核对（带预计用量）、付费下单、升档、视频和音频仍暂停。再次登记 `pause` 会连静态出图一起停下。新流程通过开拍关卡、用户明确同意完整恢复后，才按原话登记不带 `--scope` 的 `resume`。

## 开拍后按单记账

迁入旧片仍须核验旧签批的签名和副本。film.json、bible.json 或 shots.json 的指纹变化时，只有迁入标记有效、修订记录能从签批指纹逐条连到当前文件，且晚于旧签批的有效新 g0 在 `production` 中锁定了当前迁入标记指纹，才能承接。rebase 必须提供写入前的 `previous_files` 和写入后的 `updated_files` 指纹。换导演只按 `from_film_sha256` 和 `to_film_sha256` 承接 `film.json`，夹带其他文件更新时整条链不予承接。缺少任一条件，仍按原错误拒绝。新 g0 后只允许签 g0 和 g3。

旧 g1 或 scope 覆盖的 `edit/edl.json` 改动后，仍须有上述有效迁入标记、修订记录和晚于旧签批且锁定标记的新 g0。剪辑表另由晚于旧签批的有效 g3，或新 g0 之后签的更高版本 g0，直接覆盖当前文件指纹。验签结果列出承接的签批文件。没有符合条件的签批时，预算检查仍报 `FINGERPRINT_MISMATCH`，返修下单也不例外。

迁入片需要补拍或重新下单时，先完成下单和收取，再改写剪辑表。改写后才发现需要补拍，先签出覆盖当前剪辑表的 g3，或把剪辑表恢复到旧签批覆盖的版本，再下单。

批准对账无误且已核验的 g0 含 `production` 时，`unlimited` 才为 `true`，`remaining` 中的图片数、视频数和视频秒数均为 `null`。对账出错时，`unlimited` 为 `false`，批准额度按零计。不限额时仍记录用量并核对批准副本和模型。下单前查同一单号和去重键。返修用 `order add --defect <问题> --method <做法>`，同一镜头同一问题连续两次未解决须改做法或换模型。以下有限额度规则仅用于旧批准。

模块文件：`scripts/lib/orders.mjs`、`scripts/lib/audit.mjs`、`scripts/commands/{order,audit,import}.mjs`。

## `orders.jsonl` 只追加协议

所有下单、收取、失败、手工导入与代码渲染记录统一按行追加到片子根目录的 `orders.jsonl`；任何命令都不得修改或删除历史行。

合法产物来路 `source` 仅认四种：

- `collect`：由 `vs.mjs order collect` 收取的外部生成产物
- `import`：由 `vs.mjs import --source flow|manual` 登记的手工或外部导入产物（`credits: 0`）
- `import_void`：用 `import_line` 标记原始行号，`import_index` 标记跳过空行后的记录序号，均从 1 开始。另存 `shot`、`path`、`sha256`、`reason` 和 `voided_at`。
- `render`：由做法 C 代码渲染登记的本机渲染产物（`credits: 0`）
- `trim`：由 `vs.mjs order trim` 从视频单交回的片段按契约帧数裁出的派生片段（`credits: 0`，记在原视频单号下，`input_sha` 指向原片段，见下文「短镜头裁帧」）

其他任意 `source` 值在来路索引中均不被认可。

### 误登记和审阅图副本

主控确认误登记后手动运行 `vs.mjs import-void --film <目录> --shot <镜头号> --sha256 <文件摘要> --reason <原因>`。每次只追加一条，按账本顺序处理该镜头、该摘要的第一条有效导入。文件已删除也能作废。全部作废后重跑返回 0 并提示已作废过。没有匹配导入时返回 3。原始行保留，来路、剪辑、进度、统计和对账忽略已作废导入。

`import` 和 `egress check` 按大小初筛，再比较 SHA-256。与 `review/` 内文件相同时返回 3，提示 `REVIEW_COPY_FORBIDDEN` 和命中路径。以下情况可继续原检查。

- 账本已有该摘要的出图回执或本机渲染记录。
- 验签通过的批准清单明确列出目标文件的同一路径、同一摘要，且目标在 `review/` 外。只批准审阅包、证据包或原图不能放行副本。目标文件本身已有逐文件签批时，外传仍按原白名单匹配，包括通配规则。
- 仅在向 Mivo 外传 `characters/` 下的角色设定图时，验签通过的开拍批准若绑定了片子指纹，且签批时与当前的白名单都按同一精确路径允许 Mivo，则视为该角色路径已获批准。迁入片后续增补规则仍须通过原签批承接校验。通配规则、仅在开拍后增补的路径、没有片子指纹的旧开拍卡不能单凭此项放行。该例外不适用于 `import`、镜头文件或其他服务。
- 仅在 `egress check` 外传片子已登记的角色定稿原件时，同时满足以下全部条件才继续原有白名单检查：同一路径和同一 SHA-256 登记在 `film.json` 某角色的 `refs` 中，且验签通过的开拍批准（含按修订链承接的版本）覆盖这条登记；文件直接位于定角色工具的 `final-*` 目录内，同目录 `manifest.json` 的 `kind` 为「角色」、`phase` 为「已定稿」、`final` 与目录名一致、带本人确认原话 `acceptance.reply`（有预览总图时总图指纹与确认一致，无预览总图时确认摘要等于该图摘要），且 `images` 以同一文件名和 SHA-256 记录它；白名单存在逐字等于该路径且包含本次服务的精确规则，且外传签批验签通过。任一条不满足均继续报 `REVIEW_COPY_FORBIDDEN`。该例外不适用于 `import`，不放行任何同字节副本（含复制到 `characters/`、`shots/` 的文件及定稿取材的分镜原图），也不适用于通配规则或未签外传。

外传白名单、真人照片限制和关卡仍照常执行。

## 下单必填字段与去重

- 所有 `order add` 必须携带 `--maker-model`（缺省返回退出码 `3`、`MISSING_MAKER_MODEL`）。
- 视频单（`--step video`）必须携带 `--video-model`（缺省返回退出码 `3`、`MISSING_VIDEO_MODEL`）。
- 去重键为 `<shot>|<version>|<step>|<input_sha>`：同键已收取返回 `DUPLICATE_ORDER`（退出码 `3`），同键在途状态未知返回 `CHECK_ORDER_FIRST`（退出码 `3`）；超时补单须显式传 `--supersedes <原单号>`。

### 明确选用 Kling 4.5 Preview

在签批和下单时均使用 `--video-model kling-4.5-preview`。正式服务的能力名是 `--capability video.kling-4.5-preview`。该模型不改变既有项目的默认选择或预算。每次请求须按实际生成时长记账，传入 `--duration`（3 至 45 的整数秒）。剪辑时长如为 6.5 秒，可在批准额度内请求 7 秒，剪辑时再截取所需片段。

沿用工坊的首帧来路和质检检查。服务支持可选尾帧，不能单独传尾帧。此入口不指定音轨、不接收音频输入、已有视频编辑、续写或对口型。原声和成片帧率在后期核对。

## 首尾帧喂法

分镜用 `frames: first_last` 定了起点和落点。只看出片无法确定下单时有没有带尾图，所以要在实际请求和本地账本中逐镜核对。

1. 向视频服务同时提交首图和尾图，在本地 `order add` 用 `--input 首图.png --last 尾图.png` 记录同一对图。Kling 类服务首帧必填，不能只传尾帧。两图画幅要一致，按 `|尾图宽高比 / 首图宽高比 − 1|` 算，偏差 ≤ 1%（**起步线，待校准**；仅作核对参考，不作拦单或退出码条件）。
2. 在 `orders.jsonl` 的下单行核对尾图 SHA-256（`last_sha`）和来路（`last_lineage`）。只有未配置尾图参考的双端镜头可在查不到来路时记 `false` 继续。视频单 `--input` 只接受首端，兼容没有端点字段的历史首帧报告。有 `targets.last_image` 时，`--last` 必须可读、有来路，最新尾端报告须通过且无需最终复核。两端按各自槽位核对账本、契约与参考图摘要，错端或参考图变化时拒收，不追加下单行。这些字段只记录本地申报，无法证明服务端收到了尾图。
3. 没带尾图时给 `order add` 加 `--last-skip-reason "模型不支持尾帧"`，按实际情况填写。账本记 `last: null` 和原文 `last_skipped_reason`。两样都没填时记 `last_reason_missing: true`，`--json` 的 `warnings` 提示 `LAST_FRAME_REASON_MISSING`，不拦单。漏写原因就在首次 `order collect` 时用同一参数补记，保留原下单行。
4. 验收时按单号对照下单行和收取行。每张 `first_last` 视频单要么有与分镜尾图相符的 `last_sha`，要么有非空 `last_skipped_reason`，才算达标。`frames: first` 不要求尾图，也不记这些字段。

下一部片子验完后，按实际下单的画幅偏差分布定线；校准口径同 `docs/qc-program.md`「首尾帧对照」，把片子、样本数、分位值、决定人、日期和出处写进资料库 `data/thresholds.json` 的说明（顶层 `notes`，不新增阈值字段）。

## 视频单 8 类输入门禁（均返回退出码 `3`）

| 规则码 | 拦截条件 |
|---|---|
| `INPUT_NOT_PASSED` | 输入图最新关键帧验片 `report.json` 缺失，或既非 `result === "pass"` 也不满足「仅因 `likeness` 待你看且已由片子主控登记有效观察项」（含 `final_review_required: true`、`hands`/`same_verifier`/`program`/`route_drift` 等非 `likeness` 待你看项、`fail` 结论，或观察项报告/裁图指纹不符） |
| `CHAIN_INCOMPLETE` | 输入图来路链缺少 `film.json.required_chain` 中任一步骤 |
| `CONTRACT_CHANGED` | 验片报告记录的 `contract_sha256` 与当前 `vs.mjs contract` 不一致 |
| `NO_LINEAGE` | 输入图在 `orders.jsonl` 中查不到合法来路 |
| `MODEL_LIMIT` | 所选模型不支持当前参数（例如 `minimax-h3` 要求带声音、超过 15 秒或编辑已有视频） |
| `ASPECT_MISMATCH` | 输入关键帧像素画幅与 `film.json` 目标画幅相差超过 1% |
| `REF_LIMIT` | 参考图超过 4 张 |
| `REF_NOT_IN_BIBLE` | 参考图 sha256 不在设定卡 `bible.json` 登记白名单中 |

视频单先查预算余额（不足报 `NO_BUDGET`），再核对关卡 1 签过的主模型和备用名单。名单之外，只有镜头编号和模型都与单镜头批准一致才能下单。例如只为 S17 批了 `kling-3`，S18 使用它仍报 `MODEL_NOT_APPROVED`。单镜头批准不增加预算。

## 范围门（所有 `order add`，退出码 `2`）

`order add` 在其余门禁都过了之后，核对当前范围指纹（镜头、时长、做法、画幅、预算、外传白名单）有没有被有效批准覆盖（最新的带范围批准验签通过、签的就是当前指纹），规则同 `docs/approvals.md`「范围核对」。签后改了 `shots.json` 又没有重签，或片子还没有任何带范围的签名批准，就拒绝下单（`NOT_APPROVED`，`reason: SCOPE_MISMATCH`），不写账本。本地免费的代码渲染单也要过这道门；关卡 1 签名后外传关卡合法重签改了范围，外传批准是最新的、签的是当前指纹，照常下单；退回更早批准签过的范围不行。

## 静图收取与更正

`order collect` 对出图步骤及图片扩展名的文件逐张完整解码（常规 PNG 校验区块后用验片解码器还原像素，隔行 PNG 等不支持的格式以及其他图片由 FFmpeg 解码），并核对指纹。任一张失败，整批退出 3，列出失败路径和原因，不追加收取记录。视频仍按原流程核对实出帧数和时长。

已有收取记录误收坏图时，从同一平台任务重新下载整批原图到片内新路径，保留旧文件。先预检，核对原单、平台任务和文件列表后去掉 `--dry-run` 执行。示例为原单两张图的情况。

```sh
node scripts/vs.mjs order recollect --film "$film" --order "$order" \
  --platform-order "$platformId" --file shots/S06/v1/retry-a.png \
  --file shots/S06/v1/retry-b.png --reason "原下载损坏，同任务重新取回" \
  --evidence review/download-proof.json --dry-run --json
```

每张图各传一次 `--file`。张数须与原收取相同，路径未登记且互不重复，不能是链接，指纹不能与本单当前或已作废的图相同。镜头、版本、槽位和出图步骤沿用原单。可选的 `--evidence` 指向片内证据，制作方负责核对原平台任务和下载内容。

正式执行只追加一条 `collect_correction`，记录 `order_id`、`platform_order_id`、原单身份、`replaced_files` 和 `files` 中的路径与 SHA-256、`reason`、可选的 `evidence` 路径与指纹及 `corrected_at`。重复相同更正不追加。再次更正以当前有效文件为准，不新增订单或占用额度。`audit --json` 的 `voided` 列出作废文件，新图仍追溯到原单。旧指纹不能再用于验片、下单输入、参考图或分段预览。

## 通道漂移检测（`order collect`）

`order collect` 从 `--route` 或 `--receipt` 读取回执实际通道，并与 `order add` 声明的通道对比：

- 两者不同（例如声明 `mivo.video.seedance-2.5`、回执 `cindy.video.seedance-2.5`）：在 `orders.jsonl` 该收取行写入 `route_drift: true`，退出码 `0`。
- 两者相同：不写 `route_drift` 字段。

## 实出时长与预算记账（`order collect`）

视频生成服务最短出片常比短镜头契约长（实测请求 3 秒、实出 4.04 秒即 97 帧 24fps），账本按实际出片记：

- `order collect` 收视频单（`step: video`）时逐个解码交回的片段，精确计帧（`-fps_mode passthrough`）÷ 帧率，在收取行登记 `actual_frames`、`actual_duration_sec`（多个片段相加）和每个文件的明细 `actual_files`。
- 任一片段找不到或解码失败，以退出码 `2`（`ACTUAL_DURATION_UNREADABLE`）拒绝，不写收取行；不回退成按请求时长记。
- 预算已用秒数每张视频单按「请求时长 `duration_sec` 与实出时长 `actual_duration_sec` 取大」计；还没收取、或旧收取行没有实出时长时按请求时长计。实出比请求短时仍按请求计，改口径只会让已用秒数变多、余额不会变多。
- 同一口径用于 `order add` 的余额检查（`NO_BUDGET`）、`order check` 的余额输出，以及视频对账的预算提醒（`reconcile-rules.mjs` 的 `budgetUsage`）；计算在 `reconcile-rules.mjs` 的 `billedVideoSec` 一处。

## 短镜头裁帧（`order trim`）

程序初筛 `spec` 只容许比契约多 1 帧，`assemble` 多 2 帧及以上直接拒绝（见 `docs/qc-program.md`）。视频单交回的片段比契约长时，先用 `order trim` 带来路裁到契约帧数，再拿裁出的派生片段走程序初筛、看图验片和合成：

```bash
vs.mjs order collect --film <片> --order <视频单号> --files shots/S02/v1/clip.mp4   # 登记回执和实出时长
vs.mjs order trim --film <片> --order <视频单号> [--file shots/S02/v1/clip.mp4] --start 0 [--end 49] [--out shots/S02/v1/clip.trim-f0-f49.mp4]
vs.mjs qc-program --film <片> --shot S02 --video shots/S02/v1/clip.trim-f0-f49.mp4   # spec 按契约帧数比，不另传 --expected-frames
```

- 帧号从 0 起，`--start` 默认 `0`，`--end`（含）默认 `start + 契约帧数 − 1`；契约帧数 = 镜头 `duration_sec` × 片子 `fps` 四舍五入，与 `qc-program` 的 `spec` 同一算法。从哪一段裁由导演按画面定（缺陷落在后段时取前段）。
- 输出默认放在原片段同目录、名为 `<原名>.trim-f<起>-f<止>.mp4`，必须在片子 `shots/` 下（来路审计只扫这里），已存在就拒绝、不覆盖任何文件。
- 先写同目录临时文件，自检帧数等于契约帧数、原片段 sha256 没变，才改名落盘；原片段只读不动。
- 账本追加一行 `{"type":"trim","source":"trim","order_id":"<原视频单号>","step":"trim","input_sha":"<原片段 sha256>","trim":{"from_order","source_file","source_sha256","source_frames","start_frame","end_frame","frames","contract_frames","fps"},"files":[{"path","sha256"}],"credits":0}`；不算一张新单，不占预算。同单、同原片段、同区间重跑且文件还在时直接返回 `already_trimmed: true`，不重复登记。
- 以下情况都拒绝，不写账本、不动原片段：

| 规则码 | 退出码 | 拦截条件 |
|---|---|---|
| `NOT_VIDEO_ORDER` | `3` | 订单不是视频单 |
| `NOT_SHOT_ORDER` | `3` | 传了 `--shot`，但视频单属于别的镜头 |
| `NOT_COLLECTED` | `3` | 视频单还没有收取回执 |
| `NOT_ORDER_OUTPUT` | `3` | 片段不是这张视频单回执登记的产物（别的单、手工 `import` 的片段、未登记文件都算） |
| `SOURCE_SHA_MISMATCH` | `3` | 片段路径是回执登记的，但 sha256 与回执不符（交回后被改过） |
| `TRIM_OUT_OF_RANGE` | `3` | 起点或终点越界（负数、起点大于终点、终点超出原片段最后一帧） |
| `TRIM_FRAME_COUNT` | `3` | 裁出帧数不等于契约帧数 |
| `TRIM_OUT_PATH` / `OUTPUT_EXISTS` | `3` | 输出不在 `shots/` 下，或目标文件已存在 |
| `TRIM_VERIFY_FAILED` | `2` | 裁出后自检帧数不对（临时文件已删） |

- 手工 `import --source manual` 的片段不经裁帧入口，来路规则不变，照旧在关卡 3 走免检。

## 来路审计（`audit`）

- `vs.mjs audit --film <目录>`：扫描 `shots/` 目录并列出所有查不到合法来路的文件；存在未知来路文件时返回退出码 `2`。
- `vs.mjs audit --film <目录> --sha <sha256或文件>`：沿 `input_sha` 回溯完整来路链并打印（例如 `gen → polish_sunburst → upscale_4k`）；查不到时返回退出码 `3`（`NO_LINEAGE`）。裁出的派生片段打印为 `… → upscale_4k → video → trim`，`--json` 的 `chain` 里 `trim` 节点带原视频单号和 `trim` 明细（裁剪起止帧、原片段 sha256），上一节点就是原视频单交回的片段。

## 分段草稿与升档

以下命令在 vs.mjs 后使用，均带 `--film <目录>`。使用当前片子唯一的共享账本。下单前锁定单号，先登记，确认本次登记成功才调用平台一次。下单号作为幂等标识，平台另返任务号时保留映射。网络超时先按原号查单，禁止直接重投。

下单、升档、记失败和收取共用片子目录的 `.video-order-lock`。锁内记录主机指纹、进程号、加锁时间和随机标记。同机持锁进程已退出时，下一条命令自动接管，不会改写账本或自动重投。进程仍在运行时，提示进程号和持锁秒数，请等它结束。遇到旧版空锁、其他主机的锁或无法核实的进程，请稍后重试。若仍被锁定，须先确认所有机器均无命令运行并核对在途订单，再人工解除锁。

1. 新片视频按前述门禁 `order add --step video --segment 1 --resolution 480p`，提交平台也指定草稿 480P。帧率跟模型。收取用 order collect，短镜头先按契约裁帧。
2. `assemble --board <定稿版本目录> --segment 1` 按定稿镜头顺序生成预览。按 accept.md 直接发一张卡。主控从本人私聊实际回复提取 role=user、message_id、segment（字符串）、card、decision（通过或要改），用 `order reply --film <片子目录> --reply <回复.json>` 登记。要改时 redo 仅列指出的本段镜头号，未点名先明确镜头，不整段重做。使用新版本和缺陷、做法重出这些镜头，其他草稿复用，重新拼段送卡。
   - 本人一条消息明确确认多个段时，按段分别登记，复用原 `message_id`，每次绑定该段最新的不同卡。每张卡只能回复一次。同段换卡后不得复用同一消息。已通过的段返工时，重出草稿并生成新卡后，可用新消息登记「通过」或「要改」。新草稿须在新卡通过后才能再次升档。
   - 从原消息读取 `sent_at`，使用带时区的 ISO 8601 时间戳（如 `2026-12-23T11:00:55.089Z`）。首次登记可省略，提供时校验并保存原文。有制卡时间 `created_at` 时，发送时间不得早于制卡时间。
   - 同一消息从第二段起必须提供 `sent_at`，与该消息已记录的发送时间必须是同一时刻。按卡号逐一核对当前卡和该消息此前确认的所有卡，包括首次登记省略发送时间的卡。每张卡都必须有有效的 `created_at`，且 `sent_at >= created_at`。缺卡、缺时间、时间非法或消息早于任一卡均拒收，不得用登记时刻补填。

3. 对账用 `order remind --draft <草稿号>`（草稿到期前提醒）或 `order remind --film <目录> [--order <升档单号>]`（按升档单 `owner` 列出到期应收取的叫醒对象，不再一律给主控），非空时发送一次提醒。到期重出。确认后由主控或该镜所属分段的已登记制作会话执行 `order upgrade --draft <草稿号> --order <新单号> [--owner <会话>]`，按下表转换平台参数。升档收取后再独立验片。

### 全片 480P 粗剪一次确认

默认不再按段逐张找本人看画面，改为全部分段 480P 草稿收齐后拼成一条可从头播放的全片粗剪，只发一张全片确认卡，本人一次回复覆盖全部分段；已登记的旧每段确认卡与回复继续可读、不作废。

1. **拼粗剪并准备全片确认卡（`vs.mjs deliver prepare`）**：
   - 输入来源 JSON 传 `film_wide: true`（或 `scope: "film"`；局部再确认时可加 `segments: ["2"]`）。程序调用 `candidate-cut.mjs` 的 `buildRoughCut` 按剪辑顺序收集全部分段 480P 草稿（含做法 C 本机渲染镜、单稿派生镜与旧片映射草稿）：若已有覆盖相同镜头、分段与源片指纹的完整候选粗剪（`candidates/current.json`）则直接复用，否则按顺序拼接生成连续可播的整片粗剪，并计算每段 64 位 SHA-256 指纹。
   - 在订单锁（`withOrderLock`）下向 `orders.jsonl` 追加 `type: "preview"`、`scope: "film"`、`segment: "all"`、`segments: [{ segment, shots, drafts, sha256 }]` 的全片确认卡（同内容未回复时幂等复用原卡号，不重复写账本）。
   - 转码压缩版视频并生成带整片视频、每段指纹和点名要改按钮的确认卡及 `cindy-ui`；`vs.mjs deliver verify` 同步核对收件人、设备、整片校验码，以及回执中的卡号和每段指纹（如有）。
2. **登记本人回复（`vs.mjs order reply --film <目录> --reply <回复.json>`）**：
   - 本人回复通过：`{ role: "user", card: "<卡号>", segment: "all", message_id: "<消息号>", sent_at: "<ISO 时间>", decision: "通过" }`，覆盖卡上全部分段（`approved_segments` 为卡上全部段号）。
   - 本人回复要改并点名段号：`{ role: "user", card: "<卡号>", segment: "all", message_id: "<消息号>", sent_at: "<ISO 时间>", decision: "要改", redo_segments: ["2"] }`（未传 `redo_segments` 时兼容 `redo: ["2"]`）。卡上其余分段记入 `approved_segments`，被点名分段记入 `redo_segments`。
   - 拒收条件：回复早于确认卡 `created_at`、回复指向卡上没有的段（`redo_segments` / `segments` / `segment` 越界）、同一卡重复回复、非本人角色、`通过` 同时带要改段号或 `要改` 未点名段号，均退出 2 且不改账本。
3. **升档门与点名段再确认（`vs.mjs order upgrade`）**：
   - 没有本人回复时，任一段调用 `order upgrade` 均被拒。
   - 本人回复「通过」后，卡上全部分段均可直接 `order upgrade`（并由各段已登记制作会话或主控并发登记，不放宽升档次数、额度、签批与有效期校验）。
   - 本人回复「要改」并点名某些段（如第 2 段）后：未被点名的段（如第 1、3、4 段）可直接 `order upgrade`（即使被点名段已开始返工出新草稿也不受阻断）；被点名段在返工前与返工后未再确认前均被拒。改好后只对被点名段单独出卡（单段预览卡或 `segments: ["2"]` 全片再确认卡）并登记本人「通过」，该段才可 `order upgrade`。
   - 兼容旧记录：已登记的每段旧卡（`legacy: true`）与普通每段新卡及其回复继续有效，仍支撑对应分段原有升档。

### 升档归属与到期叫醒

- **发起权限与 `owner` 记账**：
  - 主控（`film.json` 的 `director_session`）照旧可发起升档：省略 `--owner` 或显式传 `--owner <主控会话>` 均可，升档单 `owner` 记该主控会话。
  - 该镜所属分段的已登记制作会话（`workers.jsonl` 中在册且未停用的 `make` 类角色，且从片子目录可离线核实归属本镜/本制作段：优先核对 `workers.jsonl` 的 `segment`/`segments`/`shots`，未显式写范围时核对 `shots.json` 的镜头 `owner`，再其次核对本草稿原单 `owner`）可传 `--owner <本会话>` 自行发起升档，升档单 `owner` 记该发起会话。
  - 别段制作会话、未在 `workers.jsonl` 登记的会话、已停用/归档会话、非制作角色（如 `qc`）或无归属依据的会话均以退出码 `2` 拒绝，不改账本。
  - `import` 与 `import-void` 仍只归主控。
  - 多分段同时升档共用现有 `.video-order-lock`（`withOrderLock`）；遇瞬时持锁提示“请稍后重试”时等待短暂间隔后原单号重试，不改锁实现、不丢行不重号。
- **到期提醒与收取叫醒**：
  - `order remind --film <目录> --json`（不传 `--draft` / `--order`）只读汇总全部已到预计收取时间（默认 `expect_min` 或 20 分钟）的在途升档单，按每张升档单的 `owner` 在 `reminders[]` 与 `targets[]` 中列出叫醒对象（仅旧单缺 `owner` 时回退到 `director_session`）；已收取或已记失败的升档单不再提醒。
  - `order remind --film <目录> --draft <草稿号>` 或 `--order <升档单号>`：若该草稿已有在途升档单，按升档单 `owner` 记录并返回一次 `kind: "upgrade_collect"` 的收取提醒（`owner`、`target`、`role` 指向该发起会话）；若尚未升档，仍按草稿第 10 天或截止前 24 小时记录到期提醒，并在 `owner`/`target` 优先写本段已登记制作会话、缺省回退主控。
  - 视频对账（`vs-reconcile.mjs`）同样按升档单的 `owner` 叫醒对应制作会话收取 1080P 成片，主控不再逐单转手。

### 收取与判档

首次收取用 `order collect --order <账本单号> --file <片段> --platform-id <平台单号>`，也可用 `--receipt <回执.json>` 提供映射。账本 `orders.jsonl` 的 `collect` 记录保留原 `order_id`，将平台返回值另存为 `platform_order_id`。优先取显式参数，其次依次查回执的 `platform_order_id`、`platform_message_id`、`messageId`、`message_id`、`task_id`、`taskId`。取首个非空字符串并去掉首尾空白。没有可用值时省略该字段，重复收取返回原记录。

草稿和升档都要求宽高为有限正数，长边与短边之比不超过 3。以档位标称短边 T 为基准，满足以下任一条件即可通过分辨率检查。

- 实际短边相对 T 的误差 ≤5%，如 856×478 可按 480p 收取。
- 总像素相对该档 16:9 标准像素 `T² × 16 / 9` 的误差 ≤5%，如 640×640 可按 480p 收取。

### 升档参数与帧数

`order upgrade` 的 `payload` 包含账本草稿号 `draft_id`、`draft: false`、`resolution: "1080p"`。已登记映射时另含 `platform_draft_id`，取自草稿原始收取记录的 `platform_order_id`。缺映射时先核实平台草稿号，不能默认用账本号代替。

| 通道 | 提交字段 |
|---|---|
| Mivo `video.seedance-2.5` | `draft: false`、`resolution: "1080P"`，将平台草稿号填入 `draft_message_id`。 |
| 方舟直通 `cindy.video.seedance-2.5` | `draft: false`、`resolution: "1080p"`，在 `content` 中放入 `{ type: "draft_task", draft_task: { id } }`，其中 `id` 为平台草稿号，并补齐网关计费必填字段。 |

两条通道都不重传提示词、时长或参考素材。升档按草稿原始未裁的 `type: "collect"` 回执核对，允许 ±1 帧。比如 24 fps 草稿实出 241 帧，经 `order trim` 裁至契约 240 帧后，同帧率升档仍以 241 帧为准，241、242 帧通过，243 帧拒收。

### 没有定稿分镜的旧片

只在没有定稿分镜、也没有普通预览记录的旧片上执行。核对已发给本人的预览卡清单和独立保存的 SHA-256。清单和回复文件路径相对当前目录，清单里的视频和草稿文件路径相对片子目录。

```sh
node scripts/vs.mjs order legacy-preview --film "$film" --manifest "$cards" --manifest-sha "$sha" --json
node scripts/vs.mjs order reply --film "$film" --reply "$reply" --json
node scripts/vs.mjs order upgrade --film "$film" --draft "$draft" --order "$new_order" --json
```

清单的 `cards[]` 每段提供字符串 `segment`、按顺序排列的 `shots`、`video`、`sha256` 和对应的 `items[]`。每项写 `shot` 与 `mivo_drafts[]`，纯本地镜头可留空数组。每条草稿写平台号 `message_id` 和文件 `source_draft`，已有 `expires_utc` 时同时核对。整份校验成功才追加。没有单独平台号的早期回执按账本单号匹配。返回的 `drafts` 是升档用的账本单号。

每段按上文格式登记本人回复，另用 `text` 原样保存消息，必须包含视频指纹前 12 位的卡号。旧卡缺少 `created_at` 时只免去该卡的时间先后比较。只有当前卡通过后才能升档，允许选用非最新草稿。每镜默认一次。第二次需要当前签批覆盖同版本的 `scope.json`，其中 `upgrade_slot_adjustments.adjustments[]` 对应的 `shot` 必须写明 `upgrades_after: 2` 和两个准确的 `drafts[].message_id`。只有平台明确失败、已用 `order fail` 登记且没有收取回执的升档才不占次数。此时可用原草稿号和新单号手动重试，仍须通过确认卡、有效期、次数、签批、预算及模型检查。在途、已收取或失败后又收到迟到回执的升档均占次数，同一草稿不可再升。收取缺实测数据时，保留原回执和原片段供重新解码核对。

### 旧片迁入新流程

已在旧流程拍到 480p 预览卡、随后迁入新视频流程并带有 `approved.json` 定稿分镜的旧片，不重出画面、不按制作段重拼预览卡，也不改动 `orders.jsonl` 已有行，而是通过一次性迁入映射登记旧卡与制作段的对应关系：

```sh
# 1. 只读干跑：核对映射、原卡清单、账本、到期与覆盖情况，不改任何文件
node scripts/vs.mjs order legacy-map --film "$film" --check --json

# 2. 正式登记：核对全部通过后，只向 orders.jsonl 追加一行 type: "legacy_map"
node scripts/vs.mjs order legacy-map --film "$film" --map "$map_csv" --manifest "$cards" --manifest-sha "$sha" --board-version v1 --json
```

#### 映射字段与自动发现

- 映射文件支持 CSV（UTF-8，兼容 BOM 与中英文表头）或 JSON。省略 `--map`、`--manifest`、`--board-version` 时，默认按 `review/film-roll/v1/check/upgrade-map.csv`、`review/film-roll/v1/archive/preview-cards.json` 以及 `approved.json` / `board.json` / `readiness.json` 自动发现。
- 映射行包含以下字段：
  - `预览卡`（`card_segment`）、`卡号`（`card`，原卡视频 SHA-256 前 12 位）
  - `制作段`（`prod_segment`）、`镜号`（`shot`）
  - `入剪文件`（`cut_file`）、`入剪SHA256`（`cut_sha256`）
  - 平台草稿行另含 `账本单号`（`order_id`）、`平台草稿号`（`platform_draft_id`）、`原稿路径`（`source_draft`）、`原稿SHA256`（`source_sha256`）、`保守截止北京时间`（`expires_utc`，带时区 ISO 8601）
  - 本机渲染镜无平台草稿号（`账本单号` 为 `本机渲染`/`local`/`render` 或留空），仍须核对入剪文件与 `入剪SHA256`，且原卡清单中对应镜头的 `mivo_drafts` 必须为空数组。
- 正式登记记录一次性写入分镜版本（`board_version`）、原卡清单哈希（`manifest_sha256`）、映射文件哈希（`map_sha256`）、各原卡与制作段覆盖关系以及每条镜头的源单号与入剪指纹。已登记过 `legacy_map` 的片子禁止重复登记。

#### 放行、换版失效与跨卡规则

- **有映射才放行**：未登记 `legacy_map` 的片子只要存在 `approved.json`（含任意子目录如 `node_modules/` 与软链）或 `film.board*`，`legacy-preview`、`reply`、`upgrade` 照旧全部拒绝，原卡视频路径回退也仅对已登记映射的片生效。登记 `legacy_map` 前会执行完整原卡清单校验、定稿 `segments.data[].ids` 分段对照以及源单号与原稿/入剪片段的 `collect`/`trim` 同源核对，任一项不符均拒绝登记且不占用一次性机会。
- **换版即失效**：`approved.json` 分镜换版（如 `v1` 升 `v2`）或分段变更、原卡清单文件被修改（运行时按保存路径复核当前 SHA-256）、原卡视频文件字节变化、或确认卡在账本中被新卡替换时，映射立即失效并拒绝登记、回复和升档。映射 JSON 声明的 `board_version` 独立校验，不会自动套用新分镜版本。
- **按卡号核回复与有效期**：本人回复的卡号必须在映射中且与当前未换版的确认卡一致，回复原文仍须包含 12 位卡号；接收旧卡「通过」回复时即刻校验该卡全部草稿尚未超过保守截止时间与 14 天有效期。
- **跨卡制作段与新卡返工共存**：当一个制作段跨多张原卡时，必须该制作段覆盖的全部原卡都已登记且各有本人「通过」回复，才算该制作段通过；只有部分原卡通过时，该制作段内任一镜头的升档都会被拒绝。迁入后某段若进入新流程返工并生成新确认卡（非 `legacy`），新卡照常走原有新流程回复与升档，不能拿旧卡回复批新卡，同时该段的旧卡升档自动失效，其余未返工制作段仍可按旧映射继续升档。
- **双源、非最新选稿与去重**：按映射精确取指定源单号与平台草稿号（允许非最新草稿与双源两稿），到期、去重与双源第二次升档的 `scope.json` 签批照常核对。

#### 本机拼接稿来路补齐（`audit`）

- 对由两份账本内原稿在本机拼接而成的片段，若 `edit/` 下存在对应的拼接记录（含 `part_a`/`part_b`，或文件名含 `splice` 且带 `parts`/`sources`/`output` 对象；不含普通 `edit/edl.json`），`vs.mjs audit` 会核验两份原稿文件哈希、输出文件哈希以及两份原稿在 `orders.jsonl` 中的合法来路。
- 三处哈希全部相符且两份原稿均有合法来路时，`audit` 自动补齐该拼接稿的来路链；任一哈希不符、文件缺失、越界或原稿无来路时，`audit` 以退出码 `2`（`SPLICE_MISMATCH`）报错。

#### 本机派生记录（单稿派生、多源合成、无脚本手修）

新制镜修订同一份草稿时，另存输出和单稿派生记录，在新记录中增加 `"supersedes": {"path": "edit/P19-derive.json", "sha256": "<前一份记录文件的实测 SHA-256>" }`。路径从片子根目录算起，摘要取记录文件本身的 64 位小写十六进制值。保留每一版记录和输出，下一版指向紧邻的前一版。

分段预览逐份核验 edit/ 内的普通文件、处理方式、源稿与输出。前后必须同镜、同段、主源稿路径和摘要一致，输出路径不同。只使用唯一链尾，预览卡的 `derives` 同时保留链尾记录和它的 `supersedes`，旧卡需重新出卡。缺少声明导致多份独立记录、分叉、成环、前件缺失或损坏、摘要不符及其他核验失败均报 `INVALID_PREVIEW`，不回退，不按名称、版本号或时间挑选。


当单源镜头的入剪文件是由账本内草稿（收取或裁帧产物）在本机二次处理（如排字合成、画面修补、多源合成、无脚本手修）得到的产物时，不修改账本也不修改映射入剪指纹，而是在片子目录 `edit/` 下放置一份 JSON 派生记录（建议命名为 `edit/<镜号>-derive.json`，并写 `"type": "derive"`）。

基础必需字段：

| 字段 | 说明 |
|---|---|
| `type` | 建议显式写 `"derive"`（文件名含 `derive` 且不含 `splice` 时也会按派生记录识别；普通 `edit/edl.json` 与 `edit/assemble-check.json` 不参与识别） |
| `shot` | 本镜编号（必填，须与主源草稿账本镜头及映射行镜头一致） |
| `source`（或 `primary_source`） | 唯一一份主源草稿：`{ "path": "<片子内相对路径>", "sha256": "<64 位 hex>" }`（亦支持字符串 `source` + `source_sha256`；`source` 与 `primary_source` 二选一，不能同时填写） |
| `auxiliary_sources` | **多源合成可选字段**：非空数组，逐项写 `{ "path": "<片子内相对路径>", "sha256": "<64 位 hex>" }`（可选附加 `shot` / `order_id` 用于一致性校验）。单稿派生省略此字段；禁止使用 `part_a`/`part_b`、`sources` 等扁平多源写法 |
| `output` | 本机派生输出（入剪文件）：`{ "path": "<片子内相对路径>", "sha256": "<64 位 hex>" }`（亦支持字符串 `output` + `output_sha256`） |
| `process` | 非空处理方式，支持两种互斥写法：① 可复现写法：本机处理脚本的相对路径与哈希 `{ "script": "<片子内相对路径>", "sha256": "<64 位 hex>" }` 或完整命令行原文 `{ "command": "<完整命令>" }`（亦可两者同写；脚本在片子目录内存在时核对实际 SHA-256，不存在则仅核对相对路径与 64 位哈希格式）；② 无脚本手修写法：见下方「无脚本手修字段与标记含义」 |

**多源合成规则**：

- 主源稿（`source` / `primary_source`）必须属于本镜映射单号的收取（`collect`）或裁帧（`trim`）来路，且镜头与 `shot` 一致。
- 每份辅助源稿（`auxiliary_sources`）必须在 `orders.jsonl` 中各有合法来路，且文件路径均在片子目录内、实测 SHA-256 与记录一致、不与主源稿/其他辅助源稿/输出文件重复。
- 升档只取主源稿的映射单号与平台草稿号；辅助源稿不占本镜名额、不触发任何下单，也不进入本镜双源名额审批。
- **两份源稿都属于本镜单号时仍走拼接记录**：任一辅助源稿属于本镜单号（或本镜在映射中为双源镜）时，多源派生记录一律拒绝，不能顶替双源拼接记录。
- `vs.mjs audit` 会核对主源稿、全部辅助源稿与输出哈希，并补齐每份源稿到派生稿的来路链（`trace` 输出附 `primary_input`、`auxiliary_inputs` 与 `derive_inputs`）。

**无脚本手修字段与标记含义**：

当镜头当年只留下源草稿、参数文件与蒙版目录，没有保留处理脚本或完整命令行时，不得补造脚本或命令，而是在 `process` 中如实填写：

| 字段 | 说明 |
|---|---|
| `manual_no_script` | 必填布尔值 `true`（也可在 `process.mode` / `process.label` 显式写 `"无脚本手修"`，但 `manual_no_script: false` 一律拒绝），表示该镜头为**无脚本手修、不可复现**；不得同时填写 `script` 或 `command` |
| `params_file` | 必填参数文件：`{ "path": "<片子内相对路径>", "sha256": "<64 位 hex>" }`，文件必须真实存在于片子目录内且实测 SHA-256 与记录一致 |
| `masks` | 必填蒙版目录清单：`{ "dir": "<片子内蒙版目录相对路径>", "files": [{ "path": "<片子内相对路径或目录内相对路径>", "sha256": "<64 位 hex>" }, ...], "count": <可选正整数> }`。目录必须非空、逐个文件实测 SHA-256 与清单一致，且清单与磁盘目录文件严格一一对应（缺文件、多文件、重复文件、越界路径或悬空软链均拒绝） |

- 手修标记的含义：明确声明该入剪产物虽已核实源稿、参数文件与全量蒙版指纹，但缺少可重跑的处理脚本或命令，属于「手修、不可复现」。`vs.mjs audit` 扫描输出将其单列在 `manual_non_reproducible`（`category: "手修、不可复现"`、`reproducible: false`），不混入 `traced` 与 `reproducible_derives` 统计；单文件追踪 `chain_display` 亦标明 `（手修、不可复现）`。

核验与放行口径：

- `vs.mjs audit`：核验 `shot` 非空、源稿/辅助源稿/参数文件/蒙版/输出路径均为片子内相对路径、全部文件实际 SHA-256 与记录一致、主源稿与全部辅助源稿在 `orders.jsonl` 有合法来路且辅助源稿不属本镜单号、`process` 满足上述可复现或无脚本手修要求；全部通过后补齐每份源稿到派生稿的来路链，手修镜单独列出；任一不符或重复声明同一输出文件时以退出码 `2`（`DERIVE_MISMATCH`）报错。
- `order legacy-map`、`reply` 与 `upgrade`：单源镜入剪文件不在映射单号直接收取/裁帧来路中时，仅当命中上述有效派生记录、输出路径绑定到当前入剪文件、`shot` 与本镜一致、主源稿属于本镜映射单号的收取或裁帧来路、辅助源稿各有合法来路且不属于本镜单号（手修记录标记与清单齐全）时放行；升档只按主源稿单号与平台草稿号走。任一不符（主源稿/辅助源稿/输出/脚本/参数文件/任一蒙版哈希不符、主源稿不属于本镜映射单号、辅助源稿无账本来路或属于本镜单号、蒙版清单缺文件或多文件、手修标记缺失、处理方式为空、写 `part_a`/`part_b` 或 `sources`、记录被删或损坏）照旧报 `CUT_ORDER_MISMATCH` 并给出原因。
- 两份原稿的拼接记录与派生记录互不顶替：派生记录写 `part_a`/`part_b`、`sources` 等扁平多源写法，或用辅助源稿指向本镜另一单号时一律拒绝；双源镜不能用派生记录（含多源派生记录）放行，单源镜也不能用双源拼接记录放行。
- 迁入片返工时，只有本镜本段在映射登记后有新草稿，且收取文件或优先使用的裁片实测指纹相符，预览才会从新稿候选中排除已核实的旧派生。旧派生必须能追溯到原映射的唯一草稿单，源稿与合成片的路径、指纹及派生来路须逐项一致。旧记录保留供 `audit` 追溯。新稿自己的派生仍须独立通过下述校验。
- 新制镜分段预览（`vs.mjs assemble --segment`）：对非映射、非本机渲染的新制镜，优先查找 `edit/` 下本镜的单稿派生记录（如 `edit/<镜号>-derive.json`），沿用 `orders.mjs` 既有单稿派生校验核对主源稿属于本镜本段某笔草稿单的收取（`collect`）或裁帧（`trim`）产物、输出位于片子目录内且实测指纹相符、实测帧数严格等于契约帧数（`Math.round(duration_sec × fps)`）。通过后采用派生输出并在 `orders.jsonl` 的 `preview` 记录 `derives` 中写明 `derive_record`、源稿单号（`source_order_id`）、源稿路径与指纹（`source_path` / `source_sha256`）、输出路径与指纹、帧数及手修不可复现标记（`manual_no_script` / `reproducible`，手修时附 `category: "手修、不可复现"`）；`preview.drafts` 记源稿草稿单号，全程零新增订单、不扣额度。派生记录存在但不合法（指向他镜、他段或账本外源稿、输出指纹不符、实测帧数不等于契约、记录损坏、多份冲突、手修材料缺失或非普通文件等）时以退出码 `2`（`INVALID_PREVIEW`）拒绝出预览并写明原因，不回退到旧草稿，片子目录不留预览文件；无派生记录的新制镜、映射入剪镜与本机渲染镜行为不变。
- 验片程序（`vs.mjs qc-program` / `qc pack`）：以合法单稿派生记录的输出作为 `--video` 输入时，`program.json` 的 `input.derived_from` 写明派生记录路径（`derive_record`）、源稿单号（`order_id`）、源稿路径与指纹（`source_file` / `source_sha256`）及是否手修（`manual_no_script` / `reproducible`，手修时附 `category: "手修、不可复现"`）；以裁帧片段为输入时仍写 `input.trimmed_from`；非法或损坏的派生记录不写 `derived_from`。

#### 不能做的事

- 不改 `orders.jsonl` 已有行，不往账本补造收取记录；`--check` 为纯布尔开关（禁止传 `--check=` 形式），干跑不写任何文件，不产生新订单（`new_orders: 0`，账本前后 SHA-256 一致）。
- 不改已登记或待登记映射的入剪指纹，不改 `SHA256SUMS`；派生记录只能按片子侧已有依据（本机处理脚本、旧主控记录、实有参数文件与蒙版）编写，找不到依据的镜头不写，照旧拒绝；无脚本手修不得补写当时没有留下的脚本或命令。
- 不在未登记映射的片子上放行带 `approved.json` 的旧卡升档；不把旧卡通过当成新流程确认卡通过。
- 不放宽双源拼接记录与单稿派生记录的现有校验，不让多源派生记录顶替拼接校验，不让辅助源稿占本镜名额或触发任何下单，不把手修镜统计成可复现，也不自动重做本机合成、修补或 1080P 后期。
- 不修改 `lib/assemble.mjs`，不按制作段重拼旧预览卡。
- 不向公开仓写入真实片子的订单号、平台草稿号、素材文件或本机绝对路径。

## 做法 C 本机渲染镜进分段预览、分段卡确认与升档

镜头契约（`shots.json`）里 `mode` 为 `C` 的本机代码渲染镜在分段流程里与视频镜同等进入，不要求为其创建视频订单、草稿或升档记录；视频镜（做法 A）的下单、480P 草稿、付费门禁和升档规则不变。

### 分段预览（`vs.mjs assemble --segment`）

- 对分段内 `mode === "C"` 的镜头，取 `orders.jsonl` 中该镜最新一条非预览的 `type: "render"` 记录（自动跳过 `preview: true` / `step: "render_preview"` 的预览图记录），逐项核对：
  1. 存在有效渲染记录且产物路径位于片子目录内（拒绝符号链接与路径穿越）；
  2. 记录 `version` 与 `shots.json` 镜头契约当前版本一致；
  3. 产物文件实测 SHA-256 与记录一致；
  4. 实测视频帧数与记录 `frame_count` 一致。
  任一项不符均以退出码 `2` 报错并指出镜号，不生成预览。
- 核对通过后，做法 C 镜与同段视频镜的 480P 草稿（或裁帧产物）按分镜原顺序拼接出分段预览；只含本机渲染镜的分段同样可直接生成预览，不向账本新增任何 `type: "order"` 行。
- 写入 `orders.jsonl` 的 `preview` 记录分别列出：
  - `drafts`：本段视频镜草稿订单号列表（纯本机渲染段为 `[]`）；
  - `renders`：本段做法 C 镜头的渲染记录引用列表（含 `shot`、`version`、`path`、`sha256`、`frame_count`、`rendered_at`；不含做法 C 镜的纯视频段保持原结构不写该字段）。

### 分段卡确认与升档（`vs.mjs order reply` / `vs.mjs order upgrade`）

- **本人确认（`order reply`）**：混合段与纯本机渲染段的分段预览卡均可按卡号登记本人确认（`通过` 或 `要改`）。登记前同时核对 `drafts` 为最新已收取草稿、`renders` 仍对应各镜最新一条有效渲染记录；`要改` 时的 `redo` 可点名本段内任意视频镜或本机渲染镜，双路验片、分段卡与本人确认不放宽。
- **升档（`order upgrade`）**：升档仅针对视频镜草稿。混合段只为同段视频镜生成 1080P 升档单，不对做法 C 镜产生升档单；纯本机渲染段（`drafts` 为空）不产生升档单，对做法 C 镜或纯本机渲染段调用 `order upgrade` 均以退出码 `2` 拒绝。
- **候选粗剪与整片合成**：`vs.mjs assemble --candidate` 同样按上述口径从最新有效 `type: "render"` 记录取做法 C 镜并按原顺序入剪；品牌尾卡仍只在整片合成时追加，不混入分段预览。
