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

- `style.painterly_volume`、`style.flat_cel`、`style.*` → `style_drift`（画风跑偏）
- `bible.*`（如 `bible.face_shape`）、`film.char.*` → `character_drift`（角色走样）
- `film.*`（如 `film.warmth`、`film.iron_rule.*`，`film.char.*` 优先归 `character_drift`）→ `style_drift`（画风跑偏）
- `action_incomplete` → `motion_distortion`（远近变形、转场破绽、手被切；走视频固定返修阶梯）
- 未登记的规则码（如 `foo.bar`）不静默映射，一律返回退出码 `3` 与 `NEW_DEFECT_TYPE`

### 核心纪律

1. **每次返修只改一样**：每次只动一个提示词片段、一张参考图、一个模型或一个构图参数，并记录改动内容，避免整张重出把原来对的地方改坏。
2. **用满上限停下找人**：同一缺陷超过 `max_attempts` 时，`vs.mjs repair plan` 返回退出码 `3` 与规则码 `REPAIR_EXHAUSTED`，交由导演上报用户决定，不再盲目重出。
3. **遇到未知缺陷停下确认**：验片报告里出现缺陷表之外的类型时，`vs.mjs repair plan` 返回退出码 `3` 与规则码 `NEW_DEFECT_TYPE`，由导演请用户确认并提议后续经 PR 新增到 `config/defects.json`。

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
- 用 `vs.mjs metrics --film <片子目录> --json` 现算 5 项指标：
  - `first_pass_rate_keyframe`（并附 `first_pass_rate_video`）
  - `attempts_per_shot`
  - `credits_per_sec`：能从 Mivo 收取记录读到完整数字积分时输出数字，读不到一律输出 `{"value": null, "reason": "UNKNOWN"}`，不按 `0` 记
  - `escapes`：读取资料库 `data/escapes.jsonl` 的非空行数（文件不存在算 `0`）
  - `user_touches`：关卡卡片数（`approvals/requests/*.json`）与例外消息数之和

### 私有结算与终版漏检

负责人承接时登记原任务、作品族、版本与预期镜头。交付照常进行，结算缺口单独列出。恢复时先比对原回执，仅补合法缺项，不重新生成。未登记且没有回执时覆盖情况未知。

发现反例、终版否定、授权变化或来源不可核时，立即暂停相关方法。撤销用新记录指向原事件，保留受影响的引用供局部复核。已有交片保持原样，只复核受影响镜头及相邻接缝。制作前重新读取授权和依据，离线或冲突时去掉建议。拒用建议不计失败。
