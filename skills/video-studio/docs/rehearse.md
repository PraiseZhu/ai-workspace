# 开拍前制作段演练（rehearse）

签正式开拍（`g0`）前，主控在片子的隔离复制品上离线跑完一段完整制作流程，产出带逐步骤退出码与产物 SHA-256 指纹的演练报告；BUILD 签 `g0` 前用 `rehearse verify` 核验报告，全部走通且指纹、脚本版本都对得上才签。演练不改 `gate sign` 的签名与验签逻辑，不向真实片子目录、真实账本或真实资料库写入任何内容，也不访问真实生成服务或外部网络。

## 何时必须演练

满足以下任一条件时，签 `g0` 前必须先完成演练并通过 `rehearse verify`：

1. **旧片迁入新流程**：片子目录带有旧片迁入标记（`legacy-migration.json` 或 `film.json` 中的迁入标记字段）。每部迁入旧片在签 `g0` 前都必须针对当前 `film.json` 跑通一次演练。
2. **新流程上线 / 制作脚本有改动**：状态目录里尚无通过的演练报告，或 `skills/video-studio/scripts` 自最近一份通过的演练报告记录的提交以来有新提交或工作树改动。

若既不是迁入旧片，且 `skills/video-studio/scripts` 自最近一份通过的演练报告以来也没有任何改动，则不要求新片重复演练：`vs.mjs rehearse verify --film <目录>` 直接退出 `0` 并说明不需要演练。

## 命令用法

### 1. 主控执行演练

```sh
node skills/video-studio/scripts/vs.mjs rehearse run --film <片子目录> [--segment <段号>] [--board <分镜目录>] [--report <报告路径>] [--json]
```

- `--board` 指向 `v1`、`v8` 等分镜版本目录。复制时保留版本目录名，预览前照常核对分镜和批准记录。
- 无分镜时生成临时分镜，前序段用独立色卡定位，不下单。受临时分镜渲染输入数量限制，支持第 1 至 256 段。草稿单、派生记录和预览回执仍按原片段号核对。
- 按 `film.json` 与分镜分段表（默认选第 1 段，也可用 `--segment <段号>` 指定）选取一段，在复制品上依次执行 7 步。
- 退出码：`0` 全部通过且真实片子目录零改动；`2` 任一步失败或隔离校验未通过（后续步骤不再执行）；`1` 参数或程序错误；`3` 复制品路径落入禁止目录等规则拒绝。
- 发送 `[视频] 开拍交定稿 <片子代号>` 给 BUILD 时，主控在正文附上输出的本机报告路径和报告 SHA-256。

### 2. BUILD 签 g0 前核验

```sh
node skills/video-studio/scripts/vs.mjs rehearse verify --film <片子目录> [--report <报告路径>] [--json]
```

- 退出码 `0`：演练报告存在、7 步全过、`film.json` 指纹一致、`skills/video-studio/scripts` 自报告提交以来无改动、真实片子目录前后一致、复制品已清理且网络调用为 `0`；或既非迁入旧片且脚本未改动（不需要演练）。
- 退出码 `2`：以下任一情况一律拒签并写明原因，由 BUILD 退回主控重演：
  - 需要演练但找不到报告；
  - 报告 `passed !== true`、任一步失败或缺少命令/产物指纹；
  - 报告里的 `film.json` SHA-256 与当前片子不符；
  - `skills/video-studio/scripts` 在报告记录的提交之后有改动（新提交或工作树变更）；
  - 报告记录的真实片子目录前后不一致、复制品未隔离/未清理，或 `network_calls > 0`。

## 七步顺序与各自通过判据

演练按固定顺序串行跑完 7 步；任一步失败即停止，报告记该步失败、整体 `passed: false`，后续步骤不执行。

| 序号 | 步骤标识 | 名称 | 执行内容与通过判据 |
|---|---|---|---|
| 1 | `fake_generate` | 假生成服务出图 | 本地离线假生成服务生成目标镜头首帧 PNG、尾帧 PNG、首尾帧对齐的可解码 MP4 片段与回执 JSON；退出码 `0`，所有产物非空且带 64 位 SHA-256，`network_calls === 0`。 |
| 2 | `import` | 导入 | 在复制品上调用 `vs.mjs import` 依次登记首帧（`--step gen`）、尾帧（`--step gen`）与视频片段（`--step video`）；全部退出码 `0`，来路积分记 `0`，产物与复制品 `orders.jsonl` 指纹入报告。 |
| 3 | `endpoint_qc` | 首尾帧验片 | 在复制品 `shots.json` 绑定首尾帧参考，依次调用 `vs.mjs qc-program`、`vs.mjs qc pack --kind video` 与 `vs.mjs qc record`；要求退出码 `0`，`endpoints.first` 与 `endpoints.last` 均 `status === "measured"` 且 `within === true`，验片包产出 `reference-endpoint-first.png` 与 `reference-endpoint-last.png`，且记录有效、最终结论为 `pass`。沙盒用默认数值模拟校准，按镜头需要模拟验片员资格并记入 `simulated_prerequisites`，按镜头类别为第三、四步提供对照题和双路模拟资格，第五步开始前移除模拟成绩，`fail`、`needs_human` 和其他未通过状态均立即停止。 |
| 4 | `repair` | 返修 | 对复制品关键帧走 `vs.mjs qc-program` → `qc pack --kind keyframe` → `qc record` 生成带已知缺陷的失败报告，调用 `vs.mjs repair plan --report <report.json>` 产出非空对症返修方案（退出码 `0`），再用假生成服务产出修补帧并经 `vs.mjs import --step polish` 导入。 |
| 5 | `likeness_exam` | 像本人考试 | 在隔离资料库沙盒中加载同系列 `likeness-<系列>` 考卷（优先只读复制本机资料库已有同系列卷，逐题比对原始 SHA-256，清单损坏、缺题或指纹不符时停止，仅确无同系列卷时在复制品中登记模拟角色，逐题指定该角色，并单独生成与三张题图不同的对照图，不写本机资料库），调用 `vs.mjs exam pack --role qc --suite <卷名> --film <复制品>`、`vs.mjs exam grade`（双路）与 `vs.mjs exam status`；要求全部退出码 `0` 且考卷状态 `trusted`（`recall === 1`、`false_positive <= 1`）。`exam_source` 区分资料库卷与种子卷，`simulated_answers: true` 表示模拟答题，成绩只用于验证流程，不能证明正式验片员通过考试。 |
| 6 | `segment_preview` | 分段预览 | 在复制品中补齐本段本机渲染或草稿来路后调用 `vs.mjs assemble --film <复制品> --board <分镜> --segment <段号>`；退出码 `0`，产出 `preview-<card>.mp4` 且文件 SHA-256 与返回一致。回执段号必须与选段一致；`details.derives` 记录派生镜头、源订单和输出摘要。 |
| 7 | `assemble` | 合成 | 为本段生成演练剪辑表 `edl.json` 与合成配乐轨，调用 `vs.mjs assemble --film <复制品> --edl <edl.json> --master <母版.mov> --delivery <交付版.mp4>`；退出码 `0`，母版、交付版与 `assemble-check.json` 全部落盘且指纹入报告。 |

### 演练与正式验片的区别

- 复制品模拟签开拍前的状态。只从复制品移除既有开拍记录，数量记入 `selection.excluded_g0_count`。原片的批准文件、外部副本与签名验证规则保持不变。
- 主镜优先选无对白的视频镜头。合成片段没有真人对白，若主镜有对白，只在复制品中清空该镜的 `lines`，第三步记录 `dialogue_excluded: true`。正式成片仍需逐句视听和口型复核。
- 没有指定角色的合成特写在复制品内登记模拟角色及独立参考图，第三步记录 `simulated_character`。已有目标角色的镜头保留绑定，缺少参考图时仍然失败。
- 第五步的 `bible_source` 记录设定卡来源。优先用片内设定卡（`film`），其次只读复制资料库里的同系列设定卡（`series`）。没有系列的空模板使用片内角色信息生成临时设定卡（`sandbox_seeded`）。模拟成绩只证明制作流程可执行。

## 复制品隔离与清理

- **禁止目录**：演练开始前收集所有禁止路径——真实片子目录及其父目录、`VIDEO_STUDIO_FILMS_ROOT` 中全部路径、默认视频根目录（`~/Movies`、`~/Videos` 及本机配置里的片子根目录）——确保临时复制品根目录 `vs-rehearse-*` 位于全部禁止目录之外，避免与真实片子同代号双登记。
- **离线沙盒**：所有子命令的 `VIDEO_STUDIO_LIB_DIR`、`VIDEO_STUDIO_STATE_DIR`、`VIDEO_STUDIO_APPROVALS_DIR` 与 `AI_WORKSPACE_LOCAL_VALUES` 全部指向临时目录内部，并剥离代理与 API 凭据环境变量，绝不写真实资料库或产生付费单。
- 演练开始前逐个检查镜头号。报告、归档与索引禁止写入真实片子、资料库、批准目录及其链接别名。写入时用同目录临时文件原子替换。
- **自动清理**：整个演练包在 `try / finally` 中执行，无论通过还是失败都会删除复制品临时目录，并在报告中记录 `copy.cleaned_up: true`；同时在演练前后对真实片子目录逐文件求 SHA-256，确认 `real_film_snapshot.identical === true`。

## 报告位置与字段

- **默认存放路径**：`<VIDEO_STUDIO_STATE_DIR>/rehearse/films/<片子代号>/latest.json`（默认 `~/.local/state/video-studio/rehearse/films/<片子代号>/latest.json`），同目录保留 `run-<run_id>.json` 历史副本；不写入真实片子目录。
- **全局最近通过索引**：`<VIDEO_STUDIO_STATE_DIR>/rehearse/last-passed.json`，用于判定新片开拍前 `skills/video-studio/scripts` 是否有新改动。索引缺少脚本树指纹时需要演练。需要核验的报告缺少该指纹时退出 `2`。
- **核心字段**：
  - `schema`、`run_id`、`created_at`、`completed_at`、`passed`、`failed_step`、`failure_reason`
  - `film`：`codename`、`series`、`film_dir`、`film_json_sha256`、`legacy_migrated`、`migration_source`
  - `scripts`：`path`（`skills/video-studio/scripts`）、`commit`（40 位提交哈希）、`tree_sha256`、`file_count`
  - `selection`：`segment`、`shots`、`primary_shot`、`board_source`、`has_mode_c`
  - `copy`：`path`、`outside_films_root`、`forbidden_roots_checked`、`cleaned_up`
  - `network_calls`：生成器上报的调用与被拦截的联网尝试合计，必须为 `0`。`blocked_network_attempts` 单列演练进程和 Node 子命令中被拦截的连接、DNS 查询、UDP 发送和 fetch 请求。该计数不观测 Git、FFmpeg 等外部程序的系统调用。
  - `real_film_snapshot`：`before_file_count`、`after_file_count`、`before_manifest_sha256`、`after_manifest_sha256`、`identical`、`diff`、`files_before`、`files_after`
  - `steps[]`：每步含 `index`、`id`、`name`、`status`、`command`、`exit_code`、`duration_ms`、`artifacts[]`（`role`、`path`、`sha256`）、`details`（失败时含 `error`）
