# 签名批准、验签与预算余额

模块文件：`scripts/lib/approvals.mjs`、`scripts/lib/budget.mjs`、`scripts/commands/gate.mjs`、`scripts/lib/orders.mjs`。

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
   - 当 `decision === "pass"` 且批准包含 `video_model`（且 `film.json` 未被锁定在 `files` 清单中）时，经 `O_NOFOLLOW` 校验后同步把签批结果写定到 `film.json.video.approved_model`。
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
- **`MODEL_NOT_APPROVED`**：视频单（及携带 `--video-model` 或视频通道的伪装 `render` 单）必须存在已验签批准中写定的 `video_model`，且 `--video-model`（以及 `film.json.video.approved_model` 若已设置）均必须与之严格一致。工坊默认值 `film.json.video.default_model`（`minimax-h3`）或未签名的手改 `film.json.video` 绝不当作本片批准。
- **`INVALID_RENDER_ORDER`**：不满足本地免费做法 C 条件的 `--step render` 禁止通过 `order add` 伪装本地渲染下单。
