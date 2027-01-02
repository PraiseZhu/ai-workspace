# 对症修、修手流程、风险分与配方指标

本说明对应 `skills/video-studio` 的对症修与学习闭环模块，覆盖以下命令与脚本：

- `vs.mjs repair plan`：`config/defects.json`、`scripts/lib/repair.mjs`、`scripts/commands/repair.mjs`
- 修手脚本：`scripts/repair/hands/{register,patch_opaque,patch_alpha,warpdiff,crops}.py`
- `vs.mjs plan`：`config/plan-weights.json`、`scripts/lib/plan.mjs`、`scripts/commands/plan.mjs`
- `vs.mjs learn record`：`scripts/lib/learn.mjs`、`scripts/commands/learn.mjs`
- `vs.mjs metrics`：`scripts/lib/metrics.mjs`、`scripts/commands/metrics.mjs`

## 1. 缺陷表（`config/defects.json`）

缺陷表固定维护 11 类缺陷（含第 11 类「服饰道具连续性」），每类定义：

- `detect`：查法（程序检查或看图核对）
- `fix_1` / `fix_2`：第 1 次与第 2 次的对症修法
- `max_attempts`：返修上限（`null` 表示不花积分、不限次数，如 `av_sync` 音画差）
- `video_ladder`：是否走视频类固定返修顺序
- `aliases` / `rule_prefixes`：别名与 `qc-vision` 规则码前缀映射

### 规则码映射规则

`resolveDefect` 先按完整 `id` / `name` / `aliases` 精确匹配，未命中再按 `rule_prefixes` 做最长前缀匹配（前缀后必须有非空子段，裸前缀如 `bible.`、`film.` 不匹配）：

- `brightness_drift` → `style_drift`（亮度、冷暖、调色与参考不一致，和画风跑偏合并计次）
- `typography`（字卡排印异常）、`spatial`（空间关系异常）分别按同名专项返修，各限一次。
- `style.painterly_volume`、`style.flat_cel`、`style.*` → `style_drift`（画风跑偏）
- `bible.*`（如 `bible.face_shape`）、`film.char.*` → `character_drift`（角色走样）
- `film.*`（如 `film.warmth`、`film.iron_rule.*`，`film.char.*` 优先归 `character_drift`）→ `style_drift`（画风跑偏）
- `action_incomplete` → `motion_distortion`（远近变形、转场破绽、手被切；走视频固定返修阶梯）
- 未登记的规则码（如 `foo.bar`）不静默映射，一律返回退出码 `3` 与 `NEW_DEFECT_TYPE`

### 核心纪律

1. **每次返修只改一样**：每次只动一个提示词片段、一张参考图、一个模型或一个构图参数，并记录改动内容，避免整张重出把原来对的地方改坏。
2. **用满上限停下给换方法选项**：同一契约下同一缺陷超过 `max_attempts` 时，`vs.mjs repair plan` 返回退出码 `3` 与规则码 `REPAIR_EXHAUSTED`，在错误消息与 `method_options` 中给出 4 个换方法选项（`换做法`、`换模型`、`拆镜`、`改构图`），同时附带 `contract_counts` 供追溯，不再盲目重出。
3. **遇到未知缺陷停下确认**：验片报告里出现缺陷表之外的类型时，`vs.mjs repair plan` 返回退出码 `3` 与规则码 `NEW_DEFECT_TYPE`，由导演请用户确认并提议后续经 PR 新增到 `config/defects.json`。

### 返修次数怎么算

运行 `vs.mjs repair plan --film <目录> --shot <镜头号> --json` 时，只统计目标报告之前、同一镜头且契约指纹（`contract_sha256`）相同的有效报告。没有指纹的旧报告只与同样没有指纹的目标匹配。目标指定了阶段（`kind`）时，历史报告也须处于同一阶段。关键帧的首帧（`first`，含未标端点的旧报告）与尾帧（`last`）分开计次。

`valid: false` 或 `result: "invalid"` 的报告不计入。每份入选报告中，同一缺陷 ID 最多计一次。中途通过（`pass`）不会清零。规划只读历史报告和订单账本，所有 `max_attempts` 上限保持不变。

`counting_scope.counted_attempts` 列出范围内的历史报告号，包括无缺陷的通过报告。`excluded_attempts` 逐条说明排除原因。输出另附 `contract_counts` 数组，按契约指纹（`contract_sha256`，缺失时为 `null`）逐契约列出 `is_current`、`report_count`、`valid_report_count`、`invalid_report_count`、`repair_count`、`attempts` 与 `defect_counts`，保留全部跨契约历史供追溯且不删不改旧报告；其中 `repair_count` 仅统计至少包含一项计入返修（`counts_as_repair: true`）缺陷的有效报告，不限次且不计返修的 `av_sync` 只记入 `defect_counts` 而不增加 `repair_count`。超限时仍以退出码 `3` 报 `REPAIR_EXHAUSTED`，错误详情同时包含 `contract_sha256`、`counted_attempts`、`contract_counts` 与 4 个换方法选项 `method_options`（`change_approach` 换做法、`change_model` 换模型、`split_shot` 拆镜、`change_composition` 改构图）。

### 视频类缺陷固定顺序

凡 `video_ladder: true` 的视频类缺陷（远近变形/转场破绽/手被切、白闪/黑闪、回跳、动作里角色走样/手出错），修法顺序固定为：

1. **调剪辑表入出点避开问题帧**（不花积分）
2. **用本片批准的模型重出一次**（按 `film.json.video.approved_model`，每次只改一样）
3. **用备用模型重出一次**（按 `film.json.video.fallback_model`，默认 `seedance-2.5`）
4. **用满上限退出码 `3`（`REPAIR_EXHAUSTED`）找人**

**例外（H3 明确失败）**：当 `orders.jsonl` 中本镜最新视频单为 `minimax-h3` 且记录了明确的 `type: "fail"`（服务报错或拒绝生成，而非状态不明），`repair plan` 直接建议改用 `seedance-2.5` 下单，**不算返修次数**；状态不明时应先查单，不直接重下。

## 2. 修手流程（关键帧）

当 `repair plan` 对「手指数不对」（或第 11 类「服饰道具连续性」的局部贴回）给出修法 1「只重画手，对齐后只贴回手」时，按以下 5 步执行（全部脚本仅依赖 Pillow，不调用外部生图接口）：

1. **只重画手**：导演按修法说明在 Mivo 中对原图只修改手部区域（本工具不直接调 Mivo 改图）。
2. **对齐坐标**（`register.py`）：排除手部修改圆域，求仿射参数 `(s, tx, ty)` 使 `orig(x, y) ≈ edited(s*x + tx, s*y + ty)`：
   ```sh
   python3 scripts/repair/hands/register.py orig.png edited.png '[[cx,cy,r]]'
   ```
   纯色背景抠图可追加 `fg` 参数，只在前景像素上对齐。
3. **查看对齐差异**（`warpdiff.py`）：生成摆正后的图 `<name>_warp.png` 与「原图 | 摆正 | 放大差异+坐标网格」三联图 `<name>_wd.jpg`，确认除手部外无错位：
   ```sh
   python3 scripts/repair/hands/warpdiff.py shot_hand orig.png edited.png <s> <tx> <ty>
   ```
4. **只贴回手部区域**：
   - 不透明关键帧用 `patch_opaque.py`：
     ```sh
     python3 scripts/repair/hands/patch_opaque.py orig.png shot_hand_warp.png fixed.png '[[cx,cy,r]]'
     ```
   - 透明底角色图用 `patch_alpha.py`（自动按需左右对称补透明边，不改变人物居中与高度）：
     ```sh
     python3 scripts/repair/hands/patch_alpha.py shot_hand orig_alpha.png cutout.png <s> <tx> <ty> '[[cx,cy,rx,ry]]'
     ```
   两个贴回脚本均保证**手部遮罩以外的每个像素与原图逐像素一致**，绝不悄悄改坏画面其余区域。
5. **放大核验**（`crops.py`）并重跑手部验片：
   ```sh
   python3 scripts/repair/hands/crops.py hands_check.jpg '[["orig.png",cx,cy,180],["fixed.png",cx,cy,180]]'
   ```

## 3. 风险分与样片选择（`vs.mjs plan`）

```sh
node scripts/vs.mjs plan --film <片子目录> [--lib <资料库目录>] [--json]
```

权重由 `config/plan-weights.json` 定义：

- 看得见手在动（`hands_visible`）：`+2`
- 主角脸部特写（`face_closeup`）：`+2`
- 有镜头运动或远近变化（`camera_move`）：`+2`
- 每多 1 个角色（`max(0, 角色数 - 1)`）：`+1`
- 时长超过 8 秒（`duration_sec > 8`）：`+1`
- 同类镜头在配方库记录满 5 条且一次通过率低于 50%：`+1`

分最高的 3 个镜头自动标为样片（`is_sample: true`）。做法推荐：

- 配方库中同类 `shot_type` 记录满 5 条后，按各做法（`A` / `C`）的一次通过率择优推荐。
- 不满 5 条时，车辆镜头与场景转场镜头默认推荐做法 `C`（three.js），其余角色表演镜头默认推荐做法 `A`。

## 4. 配方记录与指标（`learn record` / `metrics`）

- 每镜通过或卡住时，用 `vs.mjs learn record --film <片子目录> --shot <镜头号>` 往资料库 `data/recipes.jsonl` 追加一行（记录系列、镜头类型、做法、出图和视频模型、尝试次数、是否一次过、件数与积分、出过的缺陷）。
- 用 `vs.mjs metrics --film <片子目录> [--since <ISO>] [--until <ISO>] [--events <事件文件>] [--lib <资料库目录>] [--write] [--json]` 现算 5 项既有核心指标与整改基线指标（只读片子目录，绝不直连 Cindy 会话库）：
  - 既有 5 项核心指标（口径保持不变，不受时间窗口影响）：
    - `first_pass_rate_keyframe`（并附 `first_pass_rate_video`）
    - `attempts_per_shot`
    - `credits_per_sec`：能从 Mivo 收取记录读到完整数字积分时输出数字，读不到一律输出 `{"value": null, "reason": "UNKNOWN"}`，不按 `0` 记
    - `escapes`：读取资料库 `data/escapes.jsonl` 的非空行数（文件不存在算 `0`）
    - `user_touches`：关卡卡片数（`approvals/requests/*.json`）与例外消息数之和
  - 整改基线指标（按 `--since` 至 `--until` 半开区间 `[since, until)` 现算，挂起时长与受理未知按 `as_of` 时刻结算；不传时间窗口时统计全片记录）：
    - `passed_sec_per_day`（明细在 `baseline.passed`）：统计窗口内每镜首次 `kind="video"`、`stage="final"`、`result="pass"` 的 `report.json`（旧报告缺少 `stage` 时按 `final`），按 `shots.json` 对应 `duration_sec` 汇总除以窗口天数。未指定起止时间时，按订单、验片报告和收卷记录覆盖的首末 UTC 日期计算天数，含首尾和中间的空白日，同日计一天。只传 `--until` 时，从最早记录所在 UTC 日算到截止时刻前一毫秒所在的 UTC 日，含空白日，窗口内无记录计零天。导入会话事件不改变天数。传入 `--since` 时按起点到截止时间（默认当前时间）的实际时长除以 24 小时折算天数。同时输出按 UTC 日期汇总 `by_day` 及镜头开工到通过时长中位 `baseline.shot_start_to_pass_hours`。窗口按通过时间筛选，开工时间取通过前最早的下单或渲染记录，可早于窗口起点。
    - `qc_first_invalid_rate`（明细在 `baseline.qc_first_invalid`）：按验片报告的有效、无效登记（优先读 `qc/<镜头>/v<N>/vision-records.jsonl`，缺失时回退 `report.json` 的 `vision` 登记或顶层 `valid` 字段）先去掉验片会话标识中的设备前缀，再按 `(镜头, 尝试, pack_id, 答卷 SHA-256, 验片会话)` 取首次收卷去重后算无效率，缺少答卷指纹时回退到文件名或记录序号，兼容新（编号选项）旧（文字依据）两种答卷格式，不重算原答卷正文，并细分 `canary_only`、`format_only`、`both`。
    - `qc_sessions_per_image` 与 `qc_sessions_per_shot`：基于上述窗口内首次收卷记录提取验片会话（`verifier_session` 或 `crew` 非 `make` 角色 `session_id`），前者按同一输入素材（`shot` + `inputs[].sha256`）去重统计中位与最大值（另附 `by_keyframe_only`），后者按镜头去重统计中位与最大值。缺少会话标识时，每份去重后的答卷估作一个匿名会话，不按路由合并。`baseline.qc_first_invalid.anonymous_papers` 列出这类答卷数。
    - `program_prompt_pending`：按 `(镜头, kind, endpoint)` 取窗口内最新有效结论。重收卷时，临时报告若保留未解决的程序提示，就沿用提示原有期限，否则继续沿用上一份有效报告。对正式结论，筛选 `result` 为 `needs_human` 或 `fail` 且 `needs_human` 含 `"program"` 且仍有未处置程序提示的报告。逐项核对 `program_prompts` 与截至 `as_of` 的处置记录，同一报告只计一次。缺少程序检查文件等没有待处置提示的情况不计入。到达 `due_at` 即超期，未指定时按发现时间加 24 小时判定，展示时长的舍入不影响判定。输出挂起报告数量、`over_24h_count`、`max_hours`、`median_hours` 与明细 `items`。
    - `order_errors`：从 `orders.jsonl`（及 `pauses.jsonl`）按窗口统计 `import_void`（误登记作废）、`collect_correction`（收图更正）、`unknown_acceptance`（下单满 2 小时仍无平台单号与进展/回执）、`quarantined`（隔离订单）及 `total`（前四项之和），另单列 `failed`。
    - `--events <事件文件>`（明细在 `baseline.events`）：由外部脱敏导出文件输入会话轮次（`turn`）、叫醒次数（`wake`，可选 `noop: true` 算空转占比）、本人催问（`user_nudge`）与主控介入（`lead_intervention`），输出总数及每通过 1 秒的对应比值。本人催问次数除以通过片长秒数得到 `user_nudges_per_passed_sec`。未导入事件或通过片长为零时，比值为 `null`。支持 JSONL、JSON 数组或 `{ "schema": 1, "events": [...] }`；每条记录仅允许白名单字段 `at`（ISO-8601）、`kind`、`role`（`lead`/`segment`/`qc_worker`/`other`）、`count`（正整数，默认 `1`）、`noop`（布尔，默认 `false`），凡含未列明字段（如正文、消息、提示词或会话编号）一律以 `EVENTS_FORBIDDEN_FIELD` 拒收。

### 私有结算与终版漏检

负责人承接时登记原任务、作品族、版本与预期镜头。交付照常进行，结算缺口单独列出。恢复时先比对原回执，仅补合法缺项，不重新生成。未登记且没有回执时覆盖情况未知。

发现反例、终版否定、授权变化或来源不可核时，立即暂停相关方法。撤销用新记录指向原事件，保留受影响的引用供局部复核。已有交片保持原样，只复核受影响镜头及相邻接缝。制作前重新读取授权和依据，离线或冲突时去掉建议。拒用建议不计失败。

图片入口为 `node scripts/visual-feedback.mjs preview --stdin --json`（工作台根目录），record 和 reconcile 仅加 --commit 才写。输入示例见 tests/fixtures/director/replay.json 的 event。open 改用 shot=all、expected 镜头数组、outcome=unknown。撤销用 phase=superseded、outcome=withdrawn，supersedes 填被撤事件编号。只允许标识符，不传路径或提示词。

负责人进程用 VISUAL_FEEDBACK_AUTHORITY 指向本人独占可读的授权 JSON。仅从受信宿主提供 scope、task、family、revision、origin、role=coordinator、intent=execute、allowed、online、expires（毫秒）、view 和 current（audience 为项目，version 为授权版本）。local 指向获准项目或影片根目录，静态仅用 visual/close，影片仅用 director/close。library 指向已核验的私库根目录，事件仅写入 data/director/v1/events。两者是分开的专用绝对目录，禁止放进工程、公开索引或镜头输出。仅确认单写端和文件系统支持排他发布后开启 writer、atomic。私库另需 privateScope 和 migrationVerified。只读比对仅需 read，提交另需 write、writer、atomic。mode 默认 off，shadow 只比较，suggest 才允许建议。

负责人召回结果含 status、method_id、method_version、reason、limits、evidence_refs，引用指向结算事件，未命中时方法编号为空。召回输入含 view、version（本包指纹）和 conditions（见 replay.json）。宿主按包绑定 packageVersion，按结算 event_id 在 sources 提供当前 verified、task、family、revision、origin、method、conditions、receipts 与单变量复核 singleVerified。origin 保持原片身份，拆镜、改名和改画幅不得另编号。由宿主实时重读授权文件，图片走 feedback.target 与 loadAuthority，视频走 shot.recall 与 loadAuthority。禁止缓存上次建议。仅支持接触、连续性、声画和对比度四种检查，未知方法保留观察，不输出参数。

导演附录回归映射（tests 下）：
- director-evidence.test.mjs、learn.test.mjs、plan.test.mjs 覆盖 01–06、08、13、15、26。
- director-shot.test.mjs 覆盖 07、09–11、18、22–24、27、29。
- director-close.test.mjs、director-recall.test.mjs 及工作台 scripts/visual-feedback.test.mjs 覆盖 12–14、16–25、28–30。
