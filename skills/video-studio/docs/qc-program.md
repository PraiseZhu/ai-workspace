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
| `spec` | 对比原始片段解码帧数与契约帧数：允许比契约多 1 帧（标 `needs_trim: true`），超出容差报 `FRAME_COUNT_MISMATCH` | `max_extra_frames = 1`，`max_missing_frames = 0` | 是 |

## 阈值来源与 `uncalibrated` 保护

1. 优先读取资料库目录下的 `data/thresholds.json`（资料库目录取自 `VIDEO_STUDIO_LIB_DIR` 或本机配置 `paths.video_library`）。
2. 当资料库目录未配置，或资料库中不存在 `data/thresholds.json` 时，自动回退到 `config/thresholds.default.json`。
3. 凡使用默认初值、单项 `calibrated === false`，或数值阈值（如 `grain.threshold`）为空串 / `null` / 非有限数字的项目，均按未校准处理：该检查项标 `calibration: "uncalibrated"`、`uncalibrated: true`、`auto_pass: false`，并计入 `uncalibrated_items`，顶层 `calibration` 为 `"uncalibrated"`、`auto_pass` 为 `false`，未校准项一律不自动放行。
4. 仅查视频（未传 `--image`）时，颗粒检查（`grain`）不适用且未执行，`checks.grain` 标 `status: "not_run"`、`skipped: true`、`applicable: false`、`calibration: "not_applicable"`、`uncalibrated: false`、`auto_pass: null`，不计入 `uncalibrated_items`。顶层 `auto_pass` 严格要求：所有实际运行的检查项全部 `pass === true`、`uncalibrated === false` 且 `auto_pass === true`，且没有任何未校准检查项或 `vision_questions`。

## 合成规则（`vs.mjs assemble`）

- **单配乐音轨**：必须指定有效的片子配乐（`edl.audio_track` 或 `--audio`）；所有输入片段自带音轨全部丢弃（`concat=v=1:a=0`），母版与交付版仅映射这 1 条配乐轨。
- **规格与裁帧**：按 `-fps_mode passthrough` 精确计帧；比契约多 1 帧（如 121 帧对 120 帧）在入剪辑前统一裁到契约帧数；多 2 帧及以上（如 122 帧）或少于契约帧数直接以退出码 `2`（`SPEC_FRAME_COUNT`）拒绝。
- **输出格式**：母版为 ProRes 422 HQ（`prores_ks -profile:v 3 -pix_fmt yuv422p10le` + `pcm_s16le`，`.mov`）；交付版为 H.264（`libx264 -pix_fmt yuv420p` + `aac`，`.mp4`）。
- **防误覆盖与原子替换**：
  - 母版或交付版输出路径与任一输入文件（片段、配乐、`edl.json`）相同，或母版与交付版输出路径相同时，无论是否传 `--overwrite`，一律以退出码 `3`（`OUTPUT_CONFLICTS_INPUT`）拒绝且不改动任何文件。
  - 目标母版或交付版文件已存在时，默认以退出码 `3`（`OUTPUT_EXISTS`）拒绝；确认覆盖时显式传 `--overwrite`。
  - 合成始终先写入同目录隐藏临时文件，待母版/交付版帧数与音轨自检（以及交接窗口抽帧）全部通过后再原子改名替换目标；任意步骤失败时自动清理临时文件，原有母版与交付版保持原样。
