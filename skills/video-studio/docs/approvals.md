# 签名批准、验签与预算余额

模块文件：`scripts/lib/approvals.mjs`、`scripts/lib/budget.mjs`、`scripts/commands/gate.mjs`、`scripts/lib/orders.mjs`。

## 1. 签名批准机制（Ed25519）

所有关卡（`g0 | g1 | g2 | g3 | budget | egress | scope`）采用「请求 → BUILD 签名 → 验签」三段流程，普通执行会话无法伪造批准文件：

1. **发起请求（`gate request`）**：
   - 递归计算预览包（`--pack`）及附加文件（`--file`）的 SHA-256 清单与 `manifest_sha256`，同时记录当前 `scope_sha256`、可选预算（`--images` / `--videos` / `--video-sec`）、视频模型（`--video-model`）、样片清单（`--samples`）与动态分镜路径（`--animatic`）。
   - 写入片子目录 `approvals/requests/<gate>-v<N>.json`。
2. **BUILD 签名（`gate sign`）**：
   - 私钥条目名不写进代码，运行时从本机配置 `~/.config/ai-workspace/local-values.json` 的 `secret_names.video_studio_approval_key` 读取条目名，再从同名环境变量读取 Ed25519 PEM 私钥（通过 `agent-secret run <条目名> -- node scripts/vs.mjs gate sign …` 注入）。
   - 本机配置缺少条目名或环境变量未提供有效 Ed25519 私钥时，立即返回退出码 `3`、规则码 `NO_SIGNING_KEY`。私钥全程只在内存中读取，不落盘、不输出到 `stdout` 或 `stderr`。
   - 签名前会核对请求覆盖的文件与预览包是否仍在原位且指纹未变（过期返回退出码 `3`、`STALE_REQUEST`）。
   - 签名使用 Node 内置 `crypto.sign(null, Buffer.from("video-studio-approval-v1\n" + canonicalJson(payload)), privateKey)`，并把完全一致的批准文件同时写入：
     - 片子目录：`approvals/<gate>-v<N>.json`
     - 批准副本目录（来自本机配置 `paths.video_approvals`）：`<video_approvals>/<codename>/<gate>-v<N>.json`
   - 当 `decision === "pass"` 且批准包含 `video_model`（且 `film.json` 未被锁定在 `files` 清单中）时，同步把签批结果写定到 `film.json.video.approved_model`。
3. **验签（`gate verify`）**：
   - 默认读取 `skills/video-studio/config/approval.pub`（测试可通过 `--pub` 或环境变量 `VIDEO_STUDIO_APPROVAL_PUB` 指定临时公钥）。
   - 以下任一情况均返回退出码 `2`、规则码 `NOT_APPROVED`，并携带互不相同的 `reason`：
     - `MISSING_PUBLIC_KEY`：`config/approval.pub` 不存在（按未批准处理）
     - `APPROVAL_FILE_MISSING`：片子目录缺少该关卡批准文件
     - `MISSING_SIGNATURE`：批准文件缺少 `signature.value`
     - `APPROVAL_TAMPERED`：批准文件任意 1 字节被改动（JSON 损坏、`schema` 异常、`payload_sha256` 不匹配或非规范字节）
     - `INVALID_SIGNATURE`：签名算法、公钥指纹或 `crypto.verify` 校验失败
     - `DECISION_NOT_PASS`：批准决定不是 `pass`
     - `APPROVAL_MISMATCH`：批准文件的关卡名或片子代号不匹配
     - `REPLICA_MISMATCH`：批准目录/文件为符号链接或硬链接、批准文件位于 `approvals/` 之外、批准副本目录 `<codename>/` 缺少对应副本、字节不一致，或副本目录存在更高版本的同关卡记录（防回滚）
     - `FINGERPRINT_MISMATCH`：签名覆盖的文件或预览包内容与磁盘当前 SHA-256 不一致

## 2. 关卡现状现算（`gate status`）

`vs.mjs gate status --film <目录> --gate <关卡> --json` 严格只读，不信任缓存状态，直接从磁盘现算：

- 当前最新请求、最新批准与实时 `verifyGate` 结论。
- 关卡 2（`g2`）从请求与磁盘现算 `request.samples`（每条含 `shot`、`attempt`、`qc`、`report`、`evidence_total`、`evidence_missing`、`missing_evidence`）以及 `request.animatic`（文件存在时返回 `{ path, exists: true, sha256 }`，缺失时返回 `null`）。
- 删除任意 1 个证据文件后再次运行，`evidence_missing` 立即加 1。

## 3. 预算余额与视频模型门禁（`budget.mjs` / `orders.mjs`）

### 预算余额算法

- **已签批总额（`approved`）**：只统计通过完整验签（含公钥、Ed25519 签名、字节完整性、副本一致与覆盖指纹）且 `decision === "pass"` 的批准文件，绝不信任未签名文件或仅手改的 `film.json.budget`：
  - `g0 | g1 | g2 | g3 | egress | scope` 各取最新版本号的批准；
  - `budget` 增补批准按版本累加。
  - 按件数与秒数统计：`images`（张）、`videos`（段）、`video_sec`（秒）。
- **已占用/已消耗（`used`）**：扫描 `orders.jsonl` 中所有付费下单记录（`type === "order"` 且 `step !== "render"`；已明确 `order fail` 且未收取的订单不占余额）：
  - 出图、润色、超分及对应补单（`--supersedes`）每单扣 `images: 1`；
  - 视频单及视频补单每单扣 `videos: 1` 与 `video_sec: duration_sec`。
  - 做法 C 本地渲染（`step === "render"`）不扣 Mivo 付费预算。
- **剩余余额（`remaining`）**：`remaining = approved - used`。

### `order add` 门禁规则（退出码 `3`）

- **`NO_BUDGET`**：出图（`gen` / `keyframe`）、润色（`polish` / `polish_sunburst` 等）、超分（`upscale` / `upscale_4k`）、视频（`video`）以及补单（`--supersedes`）5 类付费单下单前先查对应余额；无签批预算或余额不足（含视频件数或视频秒数任一不足）一律拒绝。
- **`MODEL_NOT_APPROVED`**：视频单（`--step video`）必须存在已验签批准中写定的 `video_model`，且 `--video-model`（以及 `film.json.video.approved_model` 若已设置）均必须与之严格一致。工坊默认值 `film.json.video.default_model`（`minimax-h3`）或未签名的手改 `film.json.video` 绝不当作本片批准。
