# 隔离复制品自测（replica）

用于视频工具单在片子所在电脑上对真实片子做只读隔离自测：**不再需要整片停写窗口**。`replica run` 先在禁止根目录之外为真实片子、批准库、素材库和状态目录建立只读隔离快照（优先 APFS/reflink 写时复制克隆），复制品从快照复制，在复制品片子根下按步骤文件逐条跑 `vs.mjs` 子命令，全程断网、替身 `gh` 与 `agent-secret`、运行期真实目录写保护（拦截并记录步骤对真实目录和快照的越界写入）、可选一次性测试钥重签复制品批准；跑前跑后只对快照做逐文件 SHA-256 清单比对并输出带快照清单 SHA-256 与报告 SHA-256 的报告，跑完自动删除快照、复制品和测试钥。合入并同步后，执行会话在片子照常制作时直接用 `replica run` 自测并把报告路径和 SHA-256 作为首轮运行证据；BUILD 验收先用 `replica verify` 复核，按需再抽跑一步。

## 命令用法

### 1. 执行复制品自测

```sh
node skills/video-studio/scripts/vs.mjs replica run \
  --film <真实片子目录> \
  --plan <步骤文件.json> \
  [--input <片外输入文件>]... \
  [--test-key] \
  [--session-id <当前会话号>] \
  [--report <报告路径>] \
  [--repo-root <仓库目录>] \
  [--json]
```

- **`--input <片外输入文件>`（可选，可传多次）**：在跑第一步之前，将指定的片外普通文件逐个复制到复制品片子根目录内的专用输入目录 `.replica-inputs/<文件名>`，并在报告 `inputs` 数组中逐个记录原路径（`source_path`）、复制品内相对路径（`replica_path`，即 `.replica-inputs/<文件名>`）、字节数（`bytes`）和 SHA-256（`sha256`），复制品跑完后随复制品一并删除，真实目录零写入。步骤中**只能用相对路径 `.replica-inputs/<文件名>` 引用**，步骤参数的路径检查（`STEP_PATH_FORBIDDEN`）不放宽，仍禁止片外绝对路径和用 `..` 越出复制品的相对路径。若 `--input` 指向不存在的文件、目录或符号链接、出现两个同名输入文件，或输入会覆盖复制品里片子原有的 `.replica-inputs` / 同名文件，都在跑第一步之前退出非 `0`（`INVALID_INPUT` / `INPUT_NOT_FOUND` / `INPUT_NOT_FILE` / `DUPLICATE_INPUT_NAME` / `INPUT_SYMLINK_FORBIDDEN` / `INPUT_COLLISION`），复制品清净且真实目录零改动。

- **快照与免停写**：运行前先在 `collectForbiddenRoots` 与四个真实目录之外的临时目录为真实片子、批准库、素材库、状态目录建立只读快照（macOS 同卷优先用系统 APFS 克隆，跨卷或不支持克隆时回退普通复制；不留指向原目录的符号链接）。复制品一律从快照复制，跑前跑后逐文件清单比对只对快照执行，因此**真实片子及其他真实目录同时在写时不再需要申请整片停写窗口**，复制品自测照样通过。若因权限、空间或目录异常无法创建快照，命令立即清理残余并退出非 `0`（错误码 `SNAPSHOT_FAILED`）且写明原因，不静默回退为要求停写。
- **复制与计数**：macOS 通过系统 Python 3 标准库批量调用 `fclonefileat`，快照和复制品都使用这个入口。只有跨卷或文件系统明确不支持克隆才普通复制。调用失败、权限不足或空间耗尽时报错。`snapshot.method` 和 `cloned_files`、`copied_files` 只统计从源目录创建快照的文件，排除第二次从快照创建复制品的文件。
- **物理写保护**：复制品位于四个真实目录与快照之外。步骤中的片子、批准库、素材库和状态目录均指向复制品。macOS 的 `sandbox-exec` 拒绝本步进程及其子进程写入四个真实目录和快照。系统屏障不可用时，`replica run` 报 `WRITE_BARRIER_UNAVAILABLE` 并退出非零。Linux 单元测试可注入替身，替身报告不能通过正式 `replica verify`。
- **越界记录**：每步及其派生的 Node 进程都在加载业务代码前安装记录器。同步、回调、Promise 和写入流操作命中受保护路径时，先同步追加到复制品里的本步记录，再拒绝写入。主进程读取记录，遇到越界时列出全部相对路径，即使子进程吞错返回 `0`，整体也退出 `2`。记录缺失、损坏或未确认记录器加载时同样拒绝通过。判定不依赖可能丢失的系统日志。
- **非 Node 子进程**：只要启动参数、工作目录或环境变量里出现受保护路径，即使是只读命令也拒绝启动并记为越界。报告列出 Node 实际启动的非 Node 程序和所属步骤，不记录环境值或命令正文。若非 Node 程序在内部才拼出目标路径，系统屏障仍拒写，但运行器可能拿不到文件名，也无法仅凭该程序返回 `0` 判断是否发生过这种尝试。
- **断网与外部命令替身**：通过 `rehearse-offline.mjs` 预加载拦截子进程联网并计数（`network_calls > 0` 整体不通过）；`PATH` 前置替身 `gh` 与 `agent-secret`，任何调用都被拦截并记进报告。
- **`--test-key`（可选）**：仅在复制品内生成一次性 Ed25519 密钥对，用测试公钥替换复制品临时沙盒里的 `config/approval.pub`，重签复制品里的现有批准文件（片子侧与批准库副本侧同步重签），测试私钥仅注入复制品子进程环境、不调 `agent-secret`、不碰真实批准库；跑完 `finally` 删除整个复制品临时目录、快照目录与测试钥。
- **`--session-id`（可选）**：显式传入本次复制品运行所在会话号；未传时也会自动读取环境中的 `CINDY_SESSION_ID`、`XDT_SESSION_ID`、`VIDEO_STUDIO_SESSION_ID`、`CLAUDE_CODE_SESSION_ID`、`CLAUDE_SESSION_ID`、`CODEX_THREAD_ID`、`PI_SESSION_ID`、`AGY_SESSION_ID`，用于拒绝将本次运行所在会话自身的保存点归入 `host_savepoint_diffs`。若未传 `--session-id` 且环境中无任何可识别会话号，无法证明保存点非本会话写入，将不启用保存点单列豁免（全部差异照旧计入 `real_dir_diffs` 并退出 `2`）。
- **退出码**：`0` 全部步骤符合期望、无联网与 `agent-secret` 调用、无步骤越界写真实目录、快照与复制品及测试钥均已清理、快照前后清单一致且真实片子 `.git` 无非保存点差异（若真实片子 `.git` 仅有符合下述判据的 Cindy 宿主保存点变化，单列进 `host_savepoint_diffs`，`real_dir_diffs` 为空）；`2` 无法创建快照、任一步与期望退出码不符、有联网或 `agent-secret` 调用、步骤尝试写入任一真实目录或快照、或存在未归入 `host_savepoint_diffs` 的快照或 `.git` 差异；`1` 参数或步骤文件错误；`3` 复制品路径或步骤参数越界落入禁止根目录。

### 2. 复核报告（BUILD 验收与自检）

```sh
node skills/video-studio/scripts/vs.mjs replica verify \
  [--film <真实片子目录>] \
  [--report <报告路径>] \
  [--sha256 <期望报告 SHA-256>] \
  [--repo-root <仓库目录>] \
  [--json]
```

- `--film` 和 `--report` 至少传一个；只传 `--film` 时默认校验 `<VIDEO_STUDIO_STATE_DIR>/replica/films/<代号>/latest.json`。
- **退出码 `0`**：报告通过、原始字节与 `content_sha256` 及 `.sha256` 校验文件一致（指定 `--sha256` 时亦一致）、快照与复制品及测试钥均已清理且磁盘无残留、快照清单 SHA-256（`snapshot.manifest_sha256` 与 `snapshot.after_manifest_sha256`）及各目录清单核对一致、输入清单 `inputs` 每项字段（`source_path`、`replica_path`、`bytes`、`sha256`）完整有效、网络调用/`agent-secret` 调用/步骤越界写均为 `0`、快照前后一致或所有差异均按判据完整归入 `host_savepoint_diffs`（`real_dir_diffs` 为空），且 `skills/video-studio/scripts` 自报告提交以来无新提交也无工作树改动。
- **退出码 `2`**：报告缺失、未通过、改动哪怕一个字节、缺少或篡改快照清单、输入记录 `inputs` 缺路径/字节数/SHA-256 或越界、快照或复制品仍有残留、存在步骤越界写真实目录或非保存点差异、`host_savepoint_diffs` 校验不通过，或 `skills/video-studio/scripts` 在报告记录的提交之后有改动，均退出 `2` 并写明全部原因。

## Cindy 保存点单列判据（`host_savepoint_diffs`）

仅针对真实片子目录（`film`）的 Git 仓（`.git` 为普通目录），且已明确识别本次运行所在会话号（`runner_session_ids` 非空）；在跑前记录已有 `HEAD`、本地分支（`refs/heads/*`）、远端跟踪分支（`refs/remotes/*`）与标签（`refs/tags/*`）基线，跑后仅把同时满足以下三类条件的差异单列进 `host_savepoint_diffs`，不计入 `real_dir_diffs`：

1. **保存点引用**：`.git/refs/cindy/savepoints/<会话号>` 的新增（`added`）或更新（`changed`），非符号链接，`<会话号>` 不等于本次复制品运行所在会话，文件内容严格为 40 位小写十六进制提交哈希（不含前导/尾随空白）且 `git rev-parse --verify refs/cindy/savepoints/<会话号>^{commit}` 可直接解析到同一可读提交。
2. **对应保存点日志**：`.git/logs/refs/cindy/savepoints/<会话号>` 的新增或更新，非符号链接，且 `<会话号>` 必须对应本轮已通过第 1 类核验的保存点引用。
3. **保存点独占松散对象**：`.git/objects/<2位>/<38位>` 的新增（`added`）普通文件，zlib 完整消耗全文件字节无尾随垃圾、解压后 SHA-1 与头部有效、Git 可读、能从上述已核验保存点引用到达，且不能从运行前（及运行后）已有的任何 `HEAD`、分支或标签到达。

每条 `host_savepoint_diffs` 记录包含：`root`（固定 `film`）、`category`（`savepoint_ref` / `savepoint_log` / `savepoint_object`）、`kind`（`added` / `changed`）、`path`、`before`（新增为 `null`，更新为跑前文件 SHA-256）、`after`（跑后文件 SHA-256）、`session_id`（对象若可从多个保存点到达，另附 `session_ids`）、`reason`（人类可读判定依据）和 `basis`（结构化引用目标与可达性依据）。

**一律照旧计入 `real_dir_diffs` 且退出 2 的情况**（绝不放过）：
- 快照内四个目录的任意变化，或步骤对真实片子工作区、`approvals`、`library`、`state` 的任意越界写入（外部并发制作写入真实目录普通文件已被快照隔离，不计入差异）；
- 未提供且环境无法识别本次运行所在会话号（无法排除同会话保存点）；
- 本次运行所在会话自己的保存点引用、日志及其对象；
- 能从已有 `HEAD`、分支或标签到达的对象，或无法从已确认保存点引用到达的松散对象；
- 保存点之外的任何 `.git` 变化（如 `HEAD`、分支、标签、索引 `index`、`packed-refs`、打包文件或删除保存点引用）；
- 引用内容含异常空白/无法被 Git 解析、对象文件损坏/尾部含多余字节/无法解压读取、SHA-1 不符或 Git 校验失败（读不到对象或 Git 出错一律按差异计入 `real_dir_diffs`）。

## 步骤文件格式（`--plan`）

JSON 对象（包含 `steps` 数组）或直接为步骤数组：

```json
{
  "name": "SC5 在制迁入片复制品自测",
  "steps": [
    {
      "id": "rehearse-run",
      "name": "演练单段",
      "argv": ["rehearse", "run", "--film", ".", "--segment", "1", "--json"],
      "expect_exit": 0
    },
    {
      "id": "rehearse-verify",
      "name": "核验演练报告",
      "argv": ["rehearse", "verify", "--film", ".", "--json"],
      "expect_exit": 0
    },
    {
      "id": "adopt-dry-run",
      "name": "角色参考图预检",
      "argv": ["adopt", "character-refs", "--project", ".", "--character", "<角色ID>", "--ref", "<片内相对图路径>", "--label", "replica-check", "--reason", "replica自测", "--dry-run", "--json"],
      "expect_exit": 0
    },
    {
      "id": "gate-verify-g0",
      "name": "核验 g0 批准",
      "argv": ["gate", "verify", "--film", ".", "--gate", "g0", "--json"],
      "expect_exit": 0
    },
    {
      "id": "order-check",
      "name": "下单前检查",
      "argv": ["order", "check", "--film", ".", "--ledger", "mivo", "--json"],
      "expect_exit": 0
    }
  ]
}
```

每步字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `argv` | 是 | 传给 `vs.mjs` 的参数数组；子进程以复制品片子根为当前工作目录（`cwd`）执行 |
| `expect_exit` | 否 | 期望退出码（0–255 整数，默认 `0`，也兼容别名 `expected_exit_code`） |
| `id` | 否 | 步骤标识（默认 `step-<序号>`） |
| `name` | 否 | 步骤名称（默认取 `argv` 前两项） |
| `timeout_ms` | 否 | 单步超时毫秒（1000–1800000，默认 `300000`） |

## 报告位置与字段

- **默认存放路径**：`<VIDEO_STUDIO_STATE_DIR>/replica/films/<片子代号>/latest.json`（默认 `~/.local/state/video-studio/replica/films/<代号>/latest.json`），同目录保存历史副本 `run-<run_id>.json` 与校验文件 `*.sha256`；禁止写入真实片子目录、批准库或素材库。
- **核心字段**：
  - `schema`（`video-studio/replica-report@1`）、`run_id`、`created_at`、`completed_at`、`passed`、`failure_reasons`、`runner_session_ids`
  - `film`：`codename`、`film_dir`、`film_json_sha256`、`legacy_migrated`、`orders_before_lines`、`orders_after_lines`、`orders_added_lines`
  - `scripts`：`path`（`skills/video-studio/scripts`）、`commit`（40 位提交哈希）、`tree_sha256`、`file_count`
  - `plan`：`name`、`path`、`sha256`、`step_count`
  - `inputs[]`：通过 `--input` 复制进复制品 `.replica-inputs/<文件名>` 的片外输入清单（未传 `--input` 时为空数组 `[]`）；每项含 `source_path`（原文件路径）、`replica_path`（复制品内相对路径 `.replica-inputs/<文件名>`）、`bytes`（字节数）与 `sha256`（64 位小写 SHA-256 指纹），`replica verify` 会核对每项字段完整与格式有效
  - `snapshot`：`path`、`method`（`cow-clone` / `cow-clone+copy` / `copy` / `empty`）、`outside_forbidden_roots`、`cleaned_up`、`manifest_sha256`、`after_manifest_sha256`、`cloned_files`、`copied_files`、`roots`（`film`、`approvals`、`library`、`state` 各快照目录的源路径、快照路径、存在性、文件数与清单 SHA-256）
  - `copy`：`path`、`source`（`snapshot`）、`outside_forbidden_roots`、`forbidden_roots_checked`、`cleaned_up`
  - `test_key`：`enabled`、`key_fingerprint`、`pub_path`、`resigned_count`、`resigned_files`、`cleaned_up`
  - `isolation`：`network_calls`、`blocked_network_attempts`、`gh_calls`、`gh_invocations`、`agent_secret_calls`、`real_dir_write_attempts`、`denial_audit`（`node-write-guard-v1`）、`os_sandbox`（正式报告为 `seatbelt`）、`non_node_children`
  - `real_snapshots`：`film`、`approvals`、`library`、`state` 四个快照目录跑前跑后的文件数、清单 SHA-256、`compared_target`（`snapshot`）、`identical` 与逐文件 `diff`（`added`、`removed`、`changed`）；其中 `film` 另记录 `host_savepoint_diff_count` 与 `identical_excluding_host_savepoints`
  - `host_savepoint_diffs`：经上述判据核验通过的 Cindy 宿主保存点差异逐条清单（含 `root`、`category`、`kind`、`path`、`before`、`after`、`session_id`、`reason`、`basis`）
  - `real_dir_diffs`：扣除 `host_savepoint_diffs` 后快照目录其余差异与步骤尝试越界写真实目录记录（`kind: "step_write"`）的扁平逐条清单
  - `steps[]`：每步含 `index`、`id`、`name`、`argv`、`cwd`、`expected_exit_code`、`exit_code`、`passed`、`duration_ms`、`stdout_bytes`、`stdout_sha256`、`stderr_bytes`、`stderr_sha256`、`json_summary`、`network_calls`、`gh_calls`、`agent_secret_calls`、`real_dir_writes`
  - `content_sha256`：报告正文规范 JSON 的 SHA-256，与原始文件字节格式校验配合，检出任何 1 字节改动

## 实测避坑（三个坑）

1. **相对路径按当前目录解析**：很多 `vs.mjs` 子命令里的相对路径（如 `--film .`、镜头或参考图相对路径）依赖当前工作目录。`replica run` 固定以复制品片子根作为每步子进程的 `cwd`，步骤文件里传相对路径都会落到复制品片子根，不会落到仓库根目录或真实片子目录。
2. **`qc pack` 需要同一 attempt 的 `qc-program`**：在步骤文件里测验片链路时，必须先对目标镜头与同一 attempt 跑 `qc-program`，再紧接着跑 `qc pack`；不要跳过 `qc-program` 或复用不同 attempt 的程序文件，否则会因 attempt 不一致失败。
3. **首轮证据要晚于部署核对且版本是本 PR 合并提交**：执行会话必须在 PR 合入 `main` 且五机同步部署完成后，再在片子所在电脑用已部署版本直接跑 `replica run`（无需申请片子停写窗口）。报告里的 `scripts.commit` 必须与当前部署提交一致，报告生成时间晚于部署核对时间，这样 `replica verify` 才会通过且可作为 PR 首轮运行证据。

## 和 `rehearse` 的区别

| 维度 | `vs.mjs rehearse` | `vs.mjs replica` |
|---|---|---|
| 用途 | 开拍前（签 `g0` 前）制作段 7 步标准演练 | 视频工具单合入部署后的隔离复制品通用自测与复核 |
| 执行步骤 | 固定 7 步制作流程（出图、导入、首尾帧验片、返修、考试、预览、合成） | 由 `--plan` 步骤文件按本次改动自由组合任意 `vs.mjs` 子命令与期望退出码 |
| 隔离与复制范围 | 复制片子与所需系列资料，状态/批准目录为空沙盒 | 先对真实片子、批准库、素材库、状态目录建立只读快照，再从快照复制四份环境，并支持 `--test-key` 重签复制品批准 |
| 目录比对 | 比对真实片子目录前后清单 | 跑前跑后逐文件比对四份快照清单并拦截记录步骤对真实目录的越界写入，片子在制期间无需停写窗口 |
| 报告存放 | `<STATE_DIR>/rehearse/films/<代号>/` | `<STATE_DIR>/replica/films/<代号>/` |
| 关系 | 互不替代；`replica` 的步骤文件里可以直接调用 `rehearse run` 与 `rehearse verify` | BUILD 验收视频工具单时先跑 `replica verify`，不改 `rehearse` 行为 |
