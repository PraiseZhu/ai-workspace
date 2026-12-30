# 逐帧程序检查、颗粒分数与合成

模块文件：

- `scripts/lib/frames.mjs`：FFmpeg 媒体探测、逐帧 RGB 解码（固定 `-fps_mode passthrough`）、16 位灰度解码与音频起点检测
- `scripts/lib/qc-program.mjs`：10 项程序检查与 `program.json` 输出
- `scripts/lib/assemble.mjs`：按剪辑表拼接 ProRes 422 HQ 母版与 H.264 交付版
- `scripts/commands/qc-program.mjs` / `scripts/commands/assemble.mjs`：CLI 子命令
- `config/thresholds.default.json`：未校准初值配置

## 适用边界

- **只查原始片段**：`qc-program` 仅用于每段生成片的原始视频和关键帧图片；母版、交付版和原片录屏禁止跑逐帧检查（传入 `--role master|delivery|screenrec` 或片子 `edit/`、`delivery/` 下路径时以退出码 `3` `RAW_CLIP_ONLY` 拒绝；路径判断会同时检查词法路径与软链解析后的真实路径，经软链指向 `edit/`、`delivery/` 一律拒绝）。
- **母版只抽交接窗口**：`assemble` 拼完母版后不跑逐帧检查；如需给看图验片提供镜头交接检查素材，传入 `--transitions-dir <目录>` 抽取每个剪辑点前后各 0.5 秒的帧。交接目录名会对镜头号做安全字符过滤并校验最终真实路径严格位于 `--transitions-dir` 之内（防止 `../` 或软链越界），且通过切换工作目录仅传文件名模板避免目录中的 `%` 被 FFmpeg 误展开。

## 静帧端点与整段参考

静帧用 `qc-program --image last.png --endpoint last`。仅静帧接受 `--endpoint first|last`。双端镜头须有明确依据，参数、同一文件指纹的收取或导入记录、文件名主干（精确的 `first` 或 `last`）须一致。无依据报 `ENDPOINT_UNKNOWN`，冲突报 `ENDPOINT_MISMATCH`。单端省略时取首帧，指定尾帧报 `NO_LAST_REFERENCE`。

首端取 `targets.hero_image`，尾端只用 `targets.last_image` 现算。程序报告顶层和 `checks.ref_stats` 记录端点和参考原图 SHA-256。分镜有 `approved.json` 时核对所属镜头、文件和摘要，迁入记录有清单摘要时一并核对。

跨场景双端视频按 `dual_endpoint_range` 记录两端参考。整段平均亮度取两端亮度区间，向下、向上分别按对应边界的原相对容差扩展。冷暖比区间两边各扩展原绝对容差。越界仍出看图确认题。

## 逐帧解码约定

- 解码固定使用 `ffmpeg -v error -xerror -i <file> -fps_mode passthrough -vf scale=160:-2 -f rawvideo -pix_fmt rgb24 -`。
- 保留原始帧数与时间戳，不做固定帧率补帧或丢帧。
- FFmpeg/FFprobe 任意一步返回非零退出码、被信号中断或输出字节数无法对齐帧尺寸，一律抛错退出，不吞错。

## 检查项与初值规则

| 检查项 | 规则说明 | 默认初值（`config/thresholds.default.json`） | 是否算缺陷 |
|---|---|---|---|
| `flash` | 单帧平均亮度与前后两帧差值同号且均超过阈值（白闪 / 黑闪） | `luma_diff = 20.0` | 是 |
| `hold` | 与前一帧差值小于局部滑窗（±24 帧）较大一半差值中位数 × `hold_ratio`，或小于重复帧阈值 `dup_diff`，视为停帧，不参与突变比较（兼容 2D「一拍二」） | `hold_ratio = 0.35`，`dup_diff = 0.05` | 否（统计项） |
| `spike` | 换画帧与前一帧差值大于 `max(floor, ratio × 局部换画帧中位数)`；单帧异常后立刻恢复到原序列的下一帧不重复记第二处 | `ratio = 6.0`，`floor = 1.0`，`win = 24` | 是 |
| `jump` | 满足突变条件且与前 `2–12` 帧中某帧的平均差 `< back_ratio × d1[t]`，细分为回跳 | `back_min_k = 2`，`back_max_k = 12`，`back_ratio = 0.35` | 是 |
| `cut` | 换画帧差值大于 `max(floor, ratio × 局部换画帧中位数)` 且持续切换为新画面；位于已知剪辑点 ±1 帧内的记为 `edit_cut` | `ratio = 6.0`，`floor = 18.0`，`win = 24` | 是（`edit_cut` 除外） |
| `event` | 与前后 ±12 帧（不跨剪辑点）逐像素中位数偏差超过 `pix_diff` 的像素占比，同时大于 `frac_floor` 且大于本段滚动中位数 × `rel_ratio`，且连续时长 ≤ `max_len_sec` | `win = 12`，`pix_diff = 40.0`，`frac_floor = 0.004`，`rel_ratio = 2.5`，`max_len_sec = 0.5` | 视 `edge` 与 `expected_events` 而定 |
| `edge` | 落在片头/片尾 6 帧内或剪辑点旁的短时事件单列为 `edge` | `edge_frames = 6` | 否 |
| `expected` | 契约 `expected_events` 范围内的短时事件记为 `expected`，不计入 `defects` 与 `suspicious_frames` | 取自镜头契约或 `--expected-events` | 否 |
| `av` | 用 `silencedetect` 测音轨起点，与期望起点（默认 `0s`）比较；偏差超过 `max_offset_frames` 报音画差 | `silence_db = -45`，`silence_min_duration_sec = 0.2`，`max_offset_frames = 1` | 是 |
| `grain` | 16 位灰度 Lanczos 缩放到宽 2048；7×7 局部标准差低于第 25 百分位的平坦区像素上计算 3×3 拉普拉斯组合核均值再乘 `sqrt(pi/2)/6` | `target_width = 2048`，`flat_window_radius = 3`，`flat_percentile = 25`，`threshold = null`（未校准） | 校准后超阈值算缺陷 |
| `ref_stats` | 对比平均亮度与冷暖比（`mean(R) / mean(B)`）和参考目标；超出容差不直接判不过，向 `vision_questions` 写入看图确认题。冷暖只在目标值也是比值时比较：契约 `targets.warmth_rb_unit` 写了 `diff`，或没写单位但数值为负、大于 4（只能是 R − B 差值），就不算 `warmth_rb_diff`、不出冷暖的看图题，`warmth_compare` 记 `UNIT_MISMATCH`「单位不符、未比较」；目标为空时用参考帧现算的比值 | `luma_rel_tolerance = 0.15`，`warmth_rb_abs_tolerance = 0.1` | 否（加看图题） |
| `spec` | 对比原始片段解码帧数与契约帧数（镜头 `duration_sec` × 片子 `fps` 四舍五入，或 `--expected-frames`）：允许比契约多 1 帧（标 `needs_trim: true`），超出容差报 `FRAME_COUNT_MISMATCH`。视频单交回的片段比契约长 2 帧及以上时，先用 `order trim` 带来路裁到契约帧数，再拿派生片段跑本检查（见下文「短镜头裁帧」）；输入是派生片段时 `program.json` 的 `input.trimmed_from` 记原视频单号、原片段、裁剪起止帧和原片段 sha256 | `max_extra_frames = 1`，`max_missing_frames = 0` | 是 |

## 阈值来源与 `uncalibrated` 保护

1. 优先读取资料库目录下的 `data/thresholds.json`（资料库目录取自 `VIDEO_STUDIO_LIB_DIR` 或本机配置 `paths.video_library`）。
2. 当资料库目录未配置，或资料库中不存在 `data/thresholds.json` 时，自动回退到 `config/thresholds.default.json`。
3. 凡使用默认初值、单项 `calibrated === false`，或数值阈值（如 `grain.threshold`）为空串 / `null` / 非有限数字的项目，均按未校准处理：该检查项标 `calibration: "uncalibrated"`、`uncalibrated: true`、`auto_pass: false`，并计入 `uncalibrated_items`，顶层 `calibration` 为 `"uncalibrated"`、`auto_pass` 为 `false`，未校准项一律不自动放行。
4. 仅查视频（未传 `--image`）时，颗粒检查（`grain`）不适用且未执行，`checks.grain` 标 `status: "not_run"`、`skipped: true`、`applicable: false`、`calibration: "not_applicable"`、`uncalibrated: false`、`auto_pass: null`，不计入 `uncalibrated_items`。顶层 `auto_pass` 严格要求：所有实际运行的检查项全部 `pass === true`、`uncalibrated === false` 且 `auto_pass === true`，且没有任何未校准检查项或 `vision_questions`。

5. 看图确认题（`vision_questions`）不让程序检查自动放行，但会进这一次的验片包：`qc pack --attempt <N>` 与本次 `qc-program` 用同一个 `<N>` 时，每道题变成验片题，所有必需路由都答「过」、程序检查又没有未校准项、判不过或缺陷时，`qc report` 不再因此记 `needs_human: ["program"]`；任一路答「不过」记缺陷。细节见 `docs/qc-vision.md`「程序检查的看图确认题」。

### `ref_stats` 的手工校准

`ref_stats`（亮度冷暖）没有考卷校准路径（`exam run` 只校 `grain` 和逐帧动作各项）。不校准时这一项永远 `uncalibrated`，没有一镜能 `auto_pass`，视频单的输入门禁会以 `INPUT_NOT_PASSED` 拦住所有样片。按片子实测手工校准，做法：

1. 只改资料库 `$LIB/data/thresholds.json` 的 `ref_stats` 一节，写数值和 `calibrated: true`，例如 `"ref_stats": { "luma_rel_tolerance": 0.35, "warmth_rb_abs_tolerance": 0.1, "calibrated": true }`。节里只放数值和 `calibrated`：放进说明文字、日期一类非数值键，这一项会被当成坏阈值判未校准。
2. 来历写在顶层 `exam_calibration.ref_stats`（和考卷写的 `grain`、`motion` 并列），写明是手工校准、依据的实测（片子、镜头数、相对差的中位数和分位）、谁定的、出处（决策表或请示编号）和日期，例如 `"exam_calibration": { "ref_stats": { "status": "manual", "by": "lead", "basis": "<片子代号> 22 镜已验实测：中位 0.12，第 21 名 0.332", "source": "<总 issue 决策表行>", "tested_at": "2026-12-18" } }`。
3. 不改工具自带的 `config/thresholds.default.json`：新资料库默认仍是未校准。容差定得越宽，出看图确认题的镜头越少；超出容差的镜头照样出题、由看图验片判，所以容差按已验镜头的实测分布定，不凭感觉放宽。


## 首尾帧对照

整段平均色调相近，人物仍可能站错位置。解码会改变像素，模型也可能在目标尾图前一帧停下。因此对照实际画面，给导演保留时间位置和构图证据。

参考图等比铺满片子画幅、居中裁切后按 160 像素宽比较。首图搜前 12 帧（从 0 到 11），尾图搜最后 12 帧，短片取现有帧。按 8×8 灰度窗口算结构相似度（SSIM），最高分同分时选离该端最近的一帧。亮度相对差取亮度均值之差的绝对值除以参考亮度（分母最小 0.000001），冷暖差取两图 mean(R)/mean(B) 的绝对差。

**起步线，待校准**。四项同时满足才记 `within: true`。补帧片段用 `--role interpolate` 标明。

|做法|SSIM 下限|亮度相对差上限|冷暖差上限|最佳帧位置|
|---|---:|---:|---:|---|
|A 首帧|0.80|0.15|0.10|帧号 ≤ 2|
|A 尾帧|0.70|0.15|0.10|最后 6 帧内|
|C 或补帧的首帧|0.98|0.15|0.10|第 0 帧|
|C 或补帧的尾帧|0.98|0.15|0.10|最后一帧|

在 `qc/<镜头>/v<N>/program.json` 顶层查 `endpoints.first` 和 `last`。核对图名、SHA-256、最佳帧号 `best_frame`、离末帧距离 `from_end`（末帧为 0）、三项数值及实际使用的阈值和来源。只锁首帧或缺尾图记 `no_reference`，参考文件不可读记 `reference_unavailable`。这些记录不参与放行或校准状态计算。三联图和记录题见 [看图验片](qc-vision.md)。

下一部片验完后，按上表分组取已通过镜头 SSIM 分数的第 10 百分位定线。参照 `ref_stats` 手工校准，在资料库 `data/thresholds.json` 的 `endpoints` 填阈值和 `calibrated: true`，把片子、样本数、分位值、决定人、日期和出处写进 `exam_calibration.endpoints`。

## 合成规则（`vs.mjs assemble`）

- **单配乐音轨**：必须指定有效的片子配乐（`edl.audio_track` 或 `--audio`）；所有输入片段自带音轨全部丢弃（`concat=v=1:a=0`），母版与交付版仅映射这 1 条配乐轨。
- **规格与裁帧**：按 `-fps_mode passthrough` 精确计帧；比契约多 1 帧（如 121 帧对 120 帧）在入剪辑前统一裁到契约帧数；多 2 帧及以上（如 122 帧）或少于契约帧数直接以退出码 `2`（`SPEC_FRAME_COUNT`）拒绝。剪辑表里填 `order trim` 裁出的派生片段（已正好等于契约帧数），不填视频单交回的原片段；合成不放宽这条。
- **输出格式**：母版为 ProRes 422 HQ（`prores_ks -profile:v 3 -pix_fmt yuv422p10le` + `pcm_s16le`，`.mov`）；交付版为 H.264（`libx264 -pix_fmt yuv420p` + `aac`，`.mp4`）。
- **防误覆盖与原子替换**：
  - 母版或交付版输出路径与任一输入文件（片段、配乐、`edl.json`）相同，或母版与交付版输出路径相同时，无论是否传 `--overwrite`，一律以退出码 `3`（`OUTPUT_CONFLICTS_INPUT`）拒绝且不改动任何文件。
  - 目标母版或交付版文件已存在时，默认以退出码 `3`（`OUTPUT_EXISTS`）拒绝；确认覆盖时显式传 `--overwrite`。
  - 合成始终先写入同目录隐藏临时文件，待母版/交付版帧数与音轨自检（以及交接窗口抽帧）全部通过后再原子改名替换目标；任意步骤失败时自动清理临时文件，原有母版与交付版保持原样。

### 剪辑点接缝

相邻镜头各自合格，硬切时主体仍可能跳位或突然变色。拼片后按母版实际帧号量，不搜索附近更像的画面。对每个从 0 起算的切点 `frame`，取 `frame - 1` 和 `frame`，等比缩到 160 像素宽，按首尾帧对照的灰度算法算 SSIM。亮度相对差取两帧平均亮度之差的绝对值除以上镜平均亮度（分母至少 0.000001），冷暖差取两帧各自平均红值与平均蓝值之比的绝对差。

**起步线，待校准**（`thresholds.default.json` 的 `seams.calibrated: false`）。按 `shots.json` 的 `scene` 和 `shot_type` 比较，未标明的字段不算相同。

| 切点 | 结构相似度 | 亮度相对差 | 冷暖差 |
|---|---|---|---|
| 同场同景别 | ≥ 0.80 | ≤ 0.15 | ≤ 0.1 |
| 同场换景别、换场或信息不足 | 只记数 | ≤ 0.15 | ≤ 0.1 |

在 `edit/assemble-check.json` 查 `cut_points[].seam`。逐点记录 `ssim`、`luma_rel_diff`、`warmth_diff`、`same_scene` 和 `same_shot_type`。`rule`、`source` 和 `thresholds` 给出判法、来源和用值，适用项全部在线内才记 `within: true`。抽帧失败记 `status: unavailable` 和原因，`within: null` 表示未测。以上均不改变 `checks`、`pass` 或退出码，也不对硬切加淡化。

## 短镜头裁帧

视频生成服务最短出片常比短镜头契约长（实测请求 3 秒、实出 97 帧 24fps，而契约只要 50 帧）。不放宽 `spec` 容差，改成带来路裁帧：

1. `vs.mjs order collect` 收视频单，回执登记实出帧数和时长（预算按请求与实出取大记，见 `docs/orders.md`）。
2. `vs.mjs order trim --film <片> --order <视频单号> --start <起始帧> [--end <结束帧>]` 裁出正好等于契约帧数的派生片段，记在原视频单下（原视频单号、裁剪起止帧、原片段 sha256）；裁出帧数不等于契约、越界、原片段被改过、不是这一镜这张视频单的产物都拒绝，原片段不动。
3. 派生片段跑 `qc-program`（`spec` 按契约帧数比，不需要 `--expected-frames`）、出看图验片包，剪辑表里也填派生片段；`audit` 能从它追到原视频单和关键帧。
4. 手工裁剪后 `import --source manual` 登记的片段来路断在 `import`，关卡 3 照旧走免检；能用 `order trim` 的不要走这条路。
