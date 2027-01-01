# 签名批准、验签与预算余额

## 新片开拍与成片

BUILD 用 `gate request --gate g0 --video-model <首选> --fallback-models <备选> --pack <预览包>` 确认画风、角色、模型和外传白名单。成片用 g3。新 g0 签名含 production，旧八种签名仍按原文件及副本核验。改定稿须重新确认。

中间由主控运行 `scope --film <目录> --decision scope --actor <主控> --basis <依据>`，决定可选 scope、shotmodel、repair、image。lead-decisions.jsonl 记录决定人、时间、依据、开拍批准和当前范围，不替代签名。真人照片只能发给白名单中唯一的 Mivo，新增外部服务一律拒绝。

## 迁入片新版 g0 与旧批准的关系

经 `adopt --legacy-migrate` 接入新流程的旧片（存在有效的 `legacy-migration.json`），在不重签旧 `g1`、`budget`、`scope`、`egress` 的前提下，可申请并签署带 `production` 的新版 `g0`：

- **请求与覆盖清单**：`gate request --film <片子目录> --gate g0 --pack <定稿材料目录> [--file <材料> ...] [--video-model <已批模型>]` 会自动把原 `film.json`、`legacy-migration.json` 连同定稿材料一起纳入 `files` 指纹清单，在 `production` 中写入 `legacy_migrate: true`、`film_sha256` 与 `marker_sha256`，并显式记录已批视频模型（优先取 `--video-model`，未传时仅读取 `film.json.video.approved_model`，不回退到 `default_model`；两者均无或冲突时拒绝）。
- **签名不改 `film.json`**：`gate sign` 校验请求包含 `production.legacy_migrate`、覆盖 `film.json`、`legacy-migration.json` 及定稿材料且未漂移，仅在 `approvals/` 与外部副本目录写入新版本 `g0-v<N>.json`，绝不修改原 `film.json`。
- **与旧批准的关系**：新版 `g0` 生效后，原有 `g1`、`budget`、`scope`、`egress` 签名与外部副本继续按原规则验签通过；旧升档名额凭证（`scope-v*.json` 覆盖的 `scope.json` `upgrade_slot_adjustments`）、外传限制与既有双路验片约定（`qc/policy.json`、`qc-vision` 双路要求，以及 `dispatch` 同时派发并接受 `video-qc` 与 `video-qc-b` 两路回执；不带迁入标记的新片照旧只派并只收 `video-qc-b`）均不被新版 `g0` 替代或放宽，超出旧名额的升档仍被拒绝。修改原 `film.json`、删改 `legacy-migration.json` 或改动定稿材料均会导致新版 `g0` 验签报 `FINGERPRINT_MISMATCH`。

## 开拍后补登角色参考图

已有带 `production` 的开拍批准时，导演按角色 id 选择本角色的定稿图或已签分镜图，避开像本人考卷的考题来源。现有图都是考题来源时，可用定角色单一用途分组出本人确认过的单图定稿，再按原入口补登。先试跑核对前后指纹，再去掉 `--dry-run` 执行。每次只追加一张，不会改名、替换或删除原图。

```sh
node scripts/vs.mjs adopt character-refs --project "$FILM" --character E --ref cast/E/sheet.png --label 正面设定 --derived-from 定角色定稿 --reason 补齐特写对照图 --dry-run --json
```

图片须为片内可解码的静态图，不接受软链、`refs/photos/` 或本角色已有图的副本。新片只追加 `film.json` 中该角色的 `refs`。迁入片在同一把锁内追加 `character-refs` 修订，记录角色、图片指纹、原片内容和前后文件指纹，供逐条重放核对。

镜头契约保留开拍时已有的角色参考图。补登图供验片包和像本人考卷作对照，补登和重签本身不会改变已有镜头的契约指纹，已有本机渲染记录可继续用于分段预览。角色设定文字和镜头内容仍按当前版本核对。

迁入片还要核对设定卡和镜头清单。若与前序修订中的指纹不符，补登会拒绝写入。若上次开拍批准及其锁定的修订均没有留下相应指纹，申请仍需用户确认。

补登后旧开拍批准不能放行。导演用上次的模型和定稿材料重发 `gate request --gate g0`。若迁入片在补登前增补过外传白名单，系统会先按顺序重放外传规则，核对外传批准的签名、材料、适用范围及当时的迁入标记。未签或超出已签范围的规则仍需用户确认。只有核对后剩下的变化全是补登参考图，申请才标记 `needs_user: false`。BUILD 核对来源、角色、指纹和考题独立性后签新 g0，无需发用户卡。其他变更仍走原审批，修订链异常先修复。签后复核原批准、下单检查和特写验片包，不能借此重签中间关卡。

## 旧版签字与存量片兼容说明

模块文件：`scripts/lib/approvals.mjs`、`scripts/lib/budget.mjs`、`scripts/commands/gate.mjs`、`scripts/lib/orders.mjs`、`config/budget.default.json`。

## 0. 用户只在看得到画面时拍板（#338）

一部片子最多发 3 张卡给用户，每张都带画面：

| 关卡 | 卡片 | 必带画面 |
|---|---|---|
| `g0` 定画风 | 2–3 张候选设定图 + 逐条核对表，选一张或说要改 | 候选设定图 |
| `g2` 看样 | 关键帧总览图、3 段样片视频、视频预算，逐镜选「过 / 要改」 | 总览图与样片视频 |
| `g3` 交片 | 成片视频 + 归档清单，选「收 / 要改」 | 成片（母版或交付版） |
| `budget` 加预算（唯一的例外卡） | 为什么要加（例如返修前后对比图）、加多少、批 / 不批 | 说明为什么要加的画面 |

这四类请求（`USER_GATES`）在 `gate request` 时必须带图片或视频：`--file` 或 `--pack` 覆盖的文件里至少有一个按扩展名和文件头认得出的图片（png、jpg、webp、gif）或视频（mp4、mov、m4v、webm、mkv），否则退出码 `2`、规则码 `NO_MEDIA`，不写请求文件。改了扩展名的文本文件不算画面。请求文件写 `media`（每条 `path`、`sha256`、`kind`）和 `needs_user: true`；`gate status` 现算每条媒体是否还在、是否变了。

其余确认不发给用户：

- **关卡 1**（镜头契约、出图预算、视频模型）：`gate request --gate g1` 按 `config/budget.default.json` 算默认上限，请求文件和输出都带 `needs_user`、`needs_user_reasons`、`default_limits`。上限内（`needs_user: false`）由 BUILD 直接签；任一项超上限为 `true`，原因逐条写明，BUILD 发卡请用户定。默认上限：
  - 出图张数 = 镜头数 ×（`g1.images_per_shot` + `film.json` 的 `required_chain` 步数）：每镜给几次关键帧出图，必做后期链每步每镜 1 张；
  - 视频段数、秒数：`g1.videos`、`g1.video_sec`（关卡 1 顺带签的样片额度；量产视频预算在关卡 2 由用户定）；
  - 视频模型：主模型默认 `minimax-h3`，默认备用名单为空。主模型或备用名单超出配置时要用户定。
  - 还没有镜头（`shots.json` 0 镜）时算不出上限，按 `needs_user: true` 处理。
- **关卡 0 的设定矛盾**（以前的「裁定卡」，没有画面）：导演按已有设定和系列库自己定，写进片子决策记录；导演定不了的交 BUILD 定，不发给用户。`g0` 请求只用于定画风卡。
- **外传**（`egress`）：模板已放行本片 AI 资产发 Mivo，只有要用新外部服务时才发卡。
- **改范围**（`scope`）：不增加花费的由 BUILD 定；增加花费的并进「加预算」。
- **「待你看」的镜头**：不单独发卡，放大裁图并进下一张「看样」或「交片」卡。

## 1. 签名批准机制（Ed25519）

所有关卡（`g0 | g1 | g2 | g3 | budget | egress | scope`）采用「请求 → BUILD 签名 → 验签」三段流程，普通执行会话无法伪造批准文件：

1. **发起请求（`gate request`）**：
   - 递归计算预览包（`--pack`）及附加文件（`--file`）的 SHA-256 清单与 `manifest_sha256`，同时记录当前 `scope_sha256`、可选预算（`--images` / `--videos` / `--video-sec`）、视频模型（`--video-model`）、样片清单（`--samples`）与动态分镜路径（`--animatic`）。
   - 若将 `film.json` 锁进签名清单且 `film.json.video.approved_model` 已有值并与请求的 `--video-model` 不一致，立即拒绝（退出码 `3`、`FILM_MODEL_CONFLICT`），提示先同步 `film.json` 或将其移出清单，避免签出无法下单的死锁批准。
   - 写入片子目录 `approvals/requests/<gate>-v<N>.json`。
2. **BUILD 签名（`gate sign`）**：
   - 私钥条目名不写进代码，运行时从本机配置 `~/.config/ai-workspace/local-values.json` 的 `secret_names.video_studio_approval_key` 读取条目名，再从同名环境变量读取 Ed25519 PEM 私钥（通过 `agent-secret run <条目名> -- node scripts/vs.mjs gate sign …` 注入）。
   - 本机配置缺少条目名或环境变量未提供有效 Ed25519 私钥时，立即返回退出码 `3`、规则码 `NO_SIGNING_KEY`。私钥全程只在内存中读取，不落盘、不输出到 `stdout` 或 `stderr`。
   - 签名前核对请求覆盖的文件与预览包是否仍在原位且指纹未变（过期返回退出码 `3`、`STALE_REQUEST`）；当 `decision === "pass"` 且 `film.json` 被锁进签名清单、同时其 `video.approved_model` 与本次签批 `video_model` 冲突时，同样拒绝（`FILM_MODEL_CONFLICT`）。
   - 写入防护与版本防覆盖：
     - 目标路径（片子 `approvals/<gate>-v<N>.json`、副本 `<video_approvals>/<codename>/<gate>-v<N>.json`、`film.json`）及父目录均经 `lstat` 校验：符号链接（含悬空链）一律拒绝（`SYMLINK_FORBIDDEN`），硬链接（`nlink > 1`）一律拒绝（`HARDLINK_FORBIDDEN`）。
     - 不信任 `request.version` 覆盖或回退版本号：副本目录或片子目录已有同版本或更高版本记录时拒绝签发（`APPROVAL_VERSION_EXISTS`）；写入批准与副本文件使用 `O_CREAT | O_EXCL | O_NOFOLLOW` 独占创建。
   - 签名使用 Node 内置 `crypto.sign(null, Buffer.from("video-studio-approval-v1\n" + canonicalJson(payload)), privateKey)`，并把完全一致的批准文件同时写入：
     - 片子目录：`approvals/<gate>-v<N>.json`
     - 批准副本目录（来自本机配置 `paths.video_approvals`）：`<video_approvals>/<codename>/<gate>-v<N>.json`
   - 当 `decision === "pass"` 且全片批准包含 `video_model`（且 `film.json` 未被锁定在 `files` 清单中）时，经 `O_NOFOLLOW` 校验后同步把签批结果写定到 `film.json.video.approved_model`。
3. **验签（`gate verify`）与公钥信任根**：
   - 正式 CLI 入口（`vs.mjs`）**只认 `skills/video-studio/config/approval.pub`**，不提供 `--pub` 参数（传入即以退出码 `3`、`PUB_OVERRIDE_FORBIDDEN` 拒绝），也不读取 `VIDEO_STUDIO_APPROVAL_PUB` 等环境变量，防止执行会话在下单或验签时自换公钥绕过信任根。
   - 自动化测试通过把技能脚本与临时生成的测试公钥 `config/approval.pub` 装配到独立临时沙盒目录后执行真实 `vs.mjs` 来隔离测试（不修改仓库、不开放任何生产 CLI 覆盖通道）。
   - `gate verify --file` 只接受直接位于 `<片子目录>/approvals/` 顶层的非软链、非硬链普通文件，禁止指向 `approvals/` 下子目录或外部路径，且文件名必须严格等于 `<gate>-v<version>.json`（小写关卡名、无前导零正整数版本号）。
   - 所有关卡（**含 `budget`**）均受批准副本目录 `<codename>/` 防回滚约束：副本中存在更高版本记录时禁止验证或回退到旧版本。
   - 以下任一情况均返回退出码 `2`、规则码 `NOT_APPROVED`，并携带互不相同的 `reason`：
     - `MISSING_PUBLIC_KEY`：`config/approval.pub` 不存在（按未批准处理）
     - `APPROVAL_FILE_MISSING`：片子目录缺少该关卡批准文件（且副本目录亦无记录）
     - `MISSING_SIGNATURE`：批准文件缺少 `signature.value`
     - `APPROVAL_TAMPERED`：批准文件任意 1 字节被改动（JSON 损坏、`schema` 异常、`payload_sha256` 不匹配或非规范字节）
     - `INVALID_SIGNATURE`：签名算法、公钥指纹或 `crypto.verify` 校验失败
     - `DECISION_NOT_PASS`：批准决定不是 `pass`
     - `APPROVAL_MISMATCH`：批准文件名不匹配 `<gate>-v<version>.json`，或关卡名、版本号、片子代号不匹配
     - `REPLICA_MISMATCH`：批准目录/文件为符号链接或硬链接、批准文件不在 `approvals/` 顶层、批准副本目录 `<codename>/` 缺少对应副本、字节不一致，或副本目录存在更新版本的记录（含 `budget` 防回滚）
     - `FINGERPRINT_MISMATCH`：签名覆盖的文件或预览包内容与磁盘当前 SHA-256 不一致
     - `SCOPE_MISMATCH`：带 `--check-scope`（或验 `scope` 关卡、关卡 3 外传与终验）时，当前范围指纹没有被有效批准覆盖（见下文「范围核对」）
   - **范围核对**：每份批准记的是签名那一刻的 `scope_sha256`。`--check-scope` 不只比本批准自己的旧指纹，而是看当前 `vs.mjs scope` 算出的指纹有没有被有效批准覆盖：各关卡（`g0..g3`、`budget`、`egress`、`scope`）先取**当前有效的一版**：从最新一版往回看，跳过签名有效、决定是 `change` 的版本，第一份 `pass` 就是；这些有效版本里带范围的，按签名时间（`signed_at`）取最新的一份，它必须验签通过（签名、副本、决定 `pass`、覆盖文件都对得上），并且签的正是当前指纹。例如关卡 1 签名后外传白名单改了、外传关卡合法重签，外传批准是最新的、签的是当前指纹，`gate verify --gate g1 --check-scope` 退出码 `0`，输出 `scope_covered_by` 写明是哪份批准；之后再改 `shots.json`、预算或白名单，或者退回到更早批准签过的范围（已被后来的批准取代），所有 `--check-scope` 都退出码 `2`（`SCOPE_MISMATCH`，`checked` 列出查过的批准）。挡住的情况：往回看到有效版本为止，任一版签名或副本对不上（`change` 批准也要先核签名和副本；只有「覆盖文件变了」的 `pass` 仍可信，参与比较但不算覆盖）、副本里有片子侧缺的版本、读不出签名时间。签名有效但决定是 `change` 的批准不算覆盖，也不挡：这一关仍按上一份 `pass` 和它的签名时间算，更早关卡签过的旧范围不会因此顶上来。片子还没有 `shots.json` 且批准没记范围时不查。`vs.mjs scope --film <目录> --check` 单独做这一道核对；`order add` 也做（见 `docs/orders.md`）。

## 2. 关卡现状现算（`gate status`）

`vs.mjs gate status --film <目录> --gate <关卡> --json` 严格只读，不信任缓存状态，直接从磁盘现算：

- 当前最新请求、最新批准与实时 `verifyGate` 结论。
- 关卡 2（`g2`）从请求与磁盘现算 `request.samples`（每条含 `shot`、`attempt`、`qc`、`report`、`evidence_total`、`evidence_missing`、`missing_evidence`）以及 `request.animatic`（文件存在时返回 `{ path, exists: true, sha256 }`，缺失时返回 `null`）。
- 删除任意 1 个证据文件后再次运行，`evidence_missing` 立即加 1。

## 3. 预算余额与视频模型门禁（`budget.mjs` / `orders.mjs`）

### 副本全量对账与预算余额算法

- **以批准副本目录 `<codename>/` 为准全量对账**：
  - 每次计算余额或下单验权时，以 `<video_approvals>/<codename>/` 中的全部批准文件为准逐一核对片子侧 `approvals/<gate>-v<N>.json`。
  - 副本里存在、但片子侧缺失、被改动（哪怕 1 字节）、为软硬链或验签失败的任何版本（含 `g0..g3`、`budget`、`egress`、`scope`），一律记为对账失败并直接拒绝下单（退出码 `3`、`REPLICA_MISMATCH`），绝不静默跳过而回退到旧版本批准。
- **已签批总额（`approved`）**：只统计对账无错、通过完整验签且 `decision === "pass"` 的批准文件，按 `(gate, version)` 去重（同一批准只计一次），绝不信任未签名文件或仅手改的 `film.json.budget`：
  - `g0 | g1 | g2 | g3 | egress | scope` 各取最新版本号的批准；
  - `budget` 增补批准按 `(budget, version)` 去重累加。
  - 按件数与秒数统计：`images`（张）、`videos`（段）、`video_sec`（秒）。
- **已占用/已消耗（`used`）与本地免费渲染豁免（单一判定函数 `classifyOrderBilling`）**：
  - 扫描 `orders.jsonl` 中所有 `type === "order"` 记录（已明确 `order fail` 且未收取的订单不占余额；PR #301 的做法 C 渲染记录为 `type: "render"`、`source: "render"`、`credits: 0`，经 `appendOrderRecord` 追加，不经 `order add` 也不计入付费消耗）。
  - 下单门禁与余额统计共用同一套 `classifyOrderBilling` 判定：**仅当同时满足** `step === "render"`、`service` 显式为本地服务（`local` / `local-render`，默认 `mivo` 不豁免）、`capability` 与 `route` 为空或 `local.*`、未传 `--video-model` / `--supersedes` / 视频专用参数、未记正积分/费用、且 `shots.json` 中对应镜头 `mode === "C"` 时，才豁免付费预算。
  - 其余不满足本地免费做法 C 条件的 `--step render` 均按付费单处理：进入完整预算/视频模型门禁（无预算报 `NO_BUDGET`，模型未签批报 `MODEL_NOT_APPROVED`），且即使已有预算仍拒绝用 `--step render` 下付费单（`INVALID_RENDER_ORDER`）；余额统计亦按同一判定计入对应图片或视频消耗。
- **剩余余额（`remaining`）**：`remaining = approved - used`。

### `order add` 门禁规则（退出码 `3`）

- **`REPLICA_MISMATCH`**：批准副本目录 `<codename>/` 与片子侧 `approvals/` 全量对账不通过（任一副本版本在片子侧缺失、被篡改或验签失败），拒绝下单以防回滚。
- **`NO_BUDGET`**：出图（`gen` / `keyframe`）、润色（`polish` / `polish_sunburst` 等）、超分（`upscale` / `upscale_4k`）、视频（`video`）以及补单（`--supersedes`）5 类付费单（以及不满足本地免费做法 C 条件的 `--step render`）下单前先查对应余额；无签批预算或余额不足（含视频件数或视频秒数任一不足）一律拒绝。
- **`MODEL_NOT_APPROVED`**：全片主模型取最近一次有效的全片模型签批（含关卡 2 或预算关卡切换），备用名单取关卡 1 的有效签批，若设置了 `film.json.video.approved_model`，它必须与签过的主模型一致。下单可选主模型、签过的备用模型或本镜头单独批准的模型。手改配置不能新增权限。

### 单镜头换模型

关卡 1 请求可传 `--video-model seedance-2.5 --fallback-models minimax-h3`。多个备用项以逗号分隔，省略时读取 `video.fallback_models`。旧签名没有名单时按空名单处理。

名单外为现有镜头请求 `gate request --film <目录> --gate shotmodel --shot S17 --video-model kling-3`。沿用 `gate sign --request <请求文件> --decision pass --words "<批准原话>"` 和 `gate verify --film <目录> --gate shotmodel`。每份通过的批准只增加一个镜头与模型的组合，不改主模型、不批预算、不覆盖全片范围。其他镜头仍按各自权限下单。

### 外传规则

新 `egress` 请求即使指定 `--file film.json`，也只提取有序的 `egress_allowlist`（含路径、服务与关卡要求）计算指纹。其他显式附件仍逐文件验签。换导演和修改视频配置不影响外传。规则变动后，待签请求的 `gate status` 会列出 `film.json`，须重新请求与签名，已有外传批准的片子在 `egress check` 时也核对此指纹。旧签名仍核对原清单，重新申请后使用新口径。真人照片仍只允许发往 Mivo。
- **`INVALID_RENDER_ORDER`**：不满足本地免费做法 C 条件的 `--step render` 禁止通过 `order add` 伪装本地渲染下单。

## 开拍后增补外传白名单

### 同服务补传片内 AI 图

片子主控在自己的会话中执行以下命令。将 `$intent` 换成当前整片授权的意图编号，`$image` 换成片内收图回执中的相对路径。

```sh
node scripts/vs.mjs egress allowlist-add --film "$film" --pattern "$image" --services mivo --standing-intent "$intent" --reason "补传首帧"
node scripts/vs.mjs egress check --film "$film" --asset "$image" --service mivo
```

目标服务必须已在签批白名单内。收图回执证明图片来自片内 AI 生成任务，生成服务可以与补传目标不同。无关卡的通配规则只覆盖其他服务时，仍可逐图登记。已有同服务规则和关卡限制保持不变。工具核对收图回执、图像指纹、主控会话和授权条款，登记时间、服务与依据，保留原批准版本。暂停、撤回、换图或授权变化后重新检查。审阅图副本照旧拦截。

新服务、真人照片、原片和原声仍须找 BUILD 签批，原有禁传限制继续生效。

### 需要修改白名单时

已签带 `production` 的 `g0` 后，修改白名单仍由 BUILD 单独签署 `egress`。原开拍卡仍锁定画风、角色、模型和定稿材料。其他中间关卡（`g1`、`g2`、`budget`、`scope`、`shotmodel`）仍由主控记录决定。

1. 准备片内申请，注明文件、服务和原因。先试算，核对返回的 `before`、`after` 三项指纹及插入位置。以下路径和已有规则按片子实际情况替换。

   ```sh
   node scripts/vs.mjs egress allowlist-add --film "$film" --pattern shots/S01/v1/frame.png \
     --services mj-web --insert-before 'shots/**' --request requests/S01.txt \
     --reason '单镜局部编辑' --dry-run --json
   ```

2. 核对后去掉 `--dry-run` 执行。只允许片内已有普通文件，禁止通配、链接、真人照片、交付包和批准目录。服务仅限 `mivo`、`mj-web`。后者要求画风套装已授权或已有对应服务规则，并强制使用 `egress`。首条匹配规则生效。迁入片必须提供申请，工具同步追加含申请指纹的 `egress-allowlist` 修订。
3. 暂停相关下单和外传。用 `gate request --film "$film" --gate egress --file shots/S01/v1/frame.png` 申请，重复传入 `--file` 列全需延续的材料。BUILD 核对申请、原开拍批准与当前指纹后，用 `gate sign --request "$request" --decision pass --words "$approval"` 签署。每次修改白名单都须重新申请。签前材料漂移应重新核对，禁止手改迁入标记。
4. 分别运行 `gate verify --film "$film" --gate g0` 和 `gate verify --film "$film" --gate egress`，再核对按片授权、外传和下单检查。只有晚于开拍批准的有效签名、外部副本、覆盖材料与修订链都匹配才承接。退回、缺失批准或定稿漂移时保持暂停。旧片的双路验片要求继续有效。

旧格式新片的开拍批准如果既没有片子指纹，也没有在覆盖清单中签入 `film.json`，原批准仍按原规则验签。因无法证明仅变更了白名单，增补命令在写入前拒绝，手工修改后也不能申请或签发外传。此时须先由用户确认完整材料并签发带片子指纹的开拍批准。已有片子指纹的开拍批准无需重签。

迁入片的原开拍卡若从未授权真人照片外传，普通素材增补后仍禁止把真人照片发往任何服务。已有的 `refs/photos/**` 规则须唯一且仅允许 `mivo`，增补不能新增、删除或改写该规则。

新片的 `g3` 通过签批若合法更新主模型，核对开拍卡与已有外传批准时，会先验签、核对副本和换模所依据的文件，再仅将 `video.approved_model` 还原到对应签批时的值比对。退回、手改模型、改动备用模型或其他片子字段都不能作为换模依据。

## 开拍后按镜头契约指纹核对

新签的开拍批准（带 `production` 的 `g0`）与开拍后外传增补（带 `egress_revision` 的 `egress`）在 `gate request` 时会一并记录每镜契约指纹 `shot_fingerprints`（含每个镜头完整契约对象的规范化 SHA-256、`shots.json` 顶层元信息指纹 `meta_sha256`、`bible.json` 存在性与字节指纹 `bible_sha256`、镜头顺序 `order` 及全片范围指纹 `film_scope_sha256`），并在 `gate sign` 时核对未漂移后纳入签名载荷。签名算法与既有已签字段保持不变。

- **按镜头核对覆盖**：验签核对 `shots.json` 时按镜头逐个比对并返回变更镜头清单 `changed_shots`。仅某个镜头升版（`adopt shot-version`）或改契约时：
  - 被改镜头（及未出现在签名指纹中的新增镜头）判未覆盖，须重新签批：`order check --shot <被改镜头>` 与 `egress check --shot <被改镜头>`（或 `--asset shots/<被改镜头>/…`）退出码 `3` 并写明须重签，`standing check --shot <被改镜头>` 退出码 `2`。
  - 未改镜头继续视为已覆盖：`order check --shot <未改镜头>`、`order add --shot <未改镜头>`、`egress check --shot <未改镜头>`（或 `--asset shots/<未改镜头>/…`）与 `standing check --shot <未改镜头>`（或全部素材均属于该未改镜头）照常放行，余额不变。禁止传未改镜头的 `--shot` 冒充被改镜头目录内的素材。
  - 未传 `--shot` 且素材不在单镜目录下的整片检查照旧在任一镜头变更时拒绝。
- **全片共用条件不放宽**：改动 `bible.json` 任一字节、改动 `film.json`、改动外传白名单任一条、改动预算或改动 `shots.json` 顶层元信息/镜头顺序时，全片（含未改镜头）照旧失效。
- **旧格式批准与迁入修订链兼容**：没有 `shot_fingerprints` 的旧格式批准照旧按整份文件核对，一镜升版全片失效；迁入片修订链规则不变，未经 `adopt shot-version` 手改 `shots.json` 仍直接拒绝。
