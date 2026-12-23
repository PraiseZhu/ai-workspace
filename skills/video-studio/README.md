# video-studio（视频工坊）

`video-studio` 把短视频制作的标准、来路、门禁与验片收拢到片子目录和命令行工具 `scripts/vs.mjs` 中，避免标准散落在聊天记录里、漏做必做后期步骤或把不合格关键帧送进高成本视频步骤。

## 片子目录结构

通过 `vs.mjs init` 或 `vs.mjs adopt` 初始化后，片子项目包含以下结构：

```text
<片子项目>/
├── film.json              片子总表（画幅、帧率、必做链路、视频模型、铁律、预算、外传白名单）
├── shots.json             镜头表（时间区间、做法 A/C、手部/特写标记、道具、参考目标）
├── orders.jsonl           只追加的下单、收取、失败、手工导入与代码渲染来路记录
├── workers.jsonl          只追加的派工登记（vs.mjs dispatch record 写，对账用它查谁没登记）
├── approvals/             关卡批准文件（由 BUILD 签名落盘）
│   └── requests/          关卡请求包清单
├── prompts/<镜头>/        分镜与出图提示词
├── refs/                  参考图；refs/photos/ 下的真人照片仅允许发往 mivo 且不进 git
├── characters/            角色设定图
├── shots/<镜头>/v<N>/     关键帧、润色/超分图、片段与中间片（不进 git）
├── renders/<任务>/        代码渲染输出与帧校验记录（帧目录不进 git）
├── audio/                 配乐与音频轨
├── edit/edl.json          剪辑表（母版 .mov 与交付版 .mp4 不进 git）
├── qc/<镜头>/v<N>/        程序检查与看图验片报告（report.json）
├── review/                关卡预览包（不进 git）
├── acceptance/            终验记录
└── tmp/                   片子专属临时目录（不进 git）
```

> 使用 `vs.mjs adopt` 接管已有项目时，不会修改任何原有文件，只新增上述缺失目录与各目录内部的 `.gitignore`。

## 一次下单怎么走

1. **生成并核对镜头契约**：
   ```sh
   node scripts/vs.mjs contract --film <片子目录> --shot S06 --json
   ```
   输出的 `items` 与 `contract_sha256` 同时作为出图/出视频与验片的唯一准绳。

2. **外传与预算预检**：
   ```sh
   node scripts/vs.mjs egress check --film <片子目录> --asset refs/photos/ref.png --service mivo
   node scripts/vs.mjs order check --film <片子目录> --ledger mivo --est 1
   ```

3. **下单门禁与登记（只追加 `orders.jsonl`）**：
   ```sh
   node scripts/vs.mjs order add \
     --film <片子目录> \
     --order ord-001 \
     --shot S06 \
     --step video \
     --maker-model <制作模型> \
     --video-model minimax-h3 \
     --capability mivo.video.minimax-h3 \
     --input shots/S06/v1/keyframe_4k.png \
     --ref <设定卡已登记的参考图>
   ```
   `order add --step video` 会检查 8 类门禁（验片通过、必做后期链路完整、契约未变、来路可追溯、模型能力边界、画幅误差 ≤ 1%、参考图 ≤ 4 张、参考图在设定卡白名单中）以及必填模型字段和去重键；不合规一律返回退出码 `3`。

4. **收取产物并核对通道漂移**：
   ```sh
   node scripts/vs.mjs order collect \
     --film <片子目录> \
     --order ord-001 \
     --files shots/S06/v1/clip.mp4 \
     --route mivo.video.minimax-h3
   ```
   若回执实际通道与下单声明不一致，`orders.jsonl` 会记录 `route_drift: true`。

5. **来路审计与手工片段登记**：
   ```sh
   node scripts/vs.mjs audit --film <片子目录>
   node scripts/vs.mjs audit --film <片子目录> --sha shots/S06/v1/keyframe_4k.png
   node scripts/vs.mjs import --film <片子目录> --shot S06 --file shots/S06/v1/manual.mp4 --source manual --note "手工导入"
   ```

## 派工与关卡（#338）

- **派工只走模板**：`node scripts/vs.mjs dispatch <director|story|art|make|qc|qc-b|tweak> --film <片子目录>` 输出该角色的 `send_to_session` / `create_worker` 参数，只带 `video-*` 的 `model_group`，不带 `model`、`agent`、模型所在电脑和 `effort`（导演也不另设档位，以路由为准）。
- **派完登记**：对新会话或 Worker 跑 `get_session_runtime`，把读回存成 JSON，`node scripts/vs.mjs dispatch record --film <片子目录> --role <角色> --receipt <读回文件>`。读回的 `model_group` 不是该角色的 `video-*` 路由，或 `managed_by` 为空（模型或电脑被写死）、不是 `model-group`，退出码 `2`，不登记；这时按模板重派。`create_worker` 的返回没有 `managed_by`，不能直接拿来登记。
- **对账查登记**：`shots.json`、`orders.jsonl` 里的 `owner` 不在 `workers.jsonl` 里，视频对账按 `worker_unregistered` 叫醒导演（见 [docs/reconcile.md](docs/reconcile.md)）。
- **用户只在看得到画面时拍板**：定画风（`g0`）、看样（`g2`）、交片（`g3`）、加预算（`budget`）的请求必须带图片或视频；关卡 1 在 `config/budget.default.json` 的默认上限内由 BUILD 直接签（见 [docs/approvals.md](docs/approvals.md)）。
- **双人验片只看定稿那一版**：`qc pack --stage candidate|final|sample`，候选版只过 `video-qc`（见 [docs/qc-vision.md](docs/qc-vision.md)）。

## 本机配置与环境变量

公开仓不存放真实路径、设备编号或密钥条目名。运行时按「环境变量优先，其次本机配置」读取：

- 本机配置文件：`~/.config/ai-workspace/local-values.json`（可用 `AI_WORKSPACE_LOCAL_VALUES` 指定路径）
- 资料库目录：`VIDEO_STUDIO_LIB_DIR` > `paths.video_library`
- 批准副本目录：`VIDEO_STUDIO_APPROVALS_DIR` > `paths.video_approvals`
- 导演设备标识：`device_ids["m4-pro"]`
- 运行状态目录：`VIDEO_STUDIO_STATE_DIR` > `~/.local/state/video-studio`

## 运行测试

```sh
node scripts/run-tests.mjs
```

测试脚本自动发现 `tests/*.test.mjs`（全部使用合成夹具、不连网、状态隔离在临时目录），全部通过输出 `ALL PASS` 并返回退出码 `0`。

## 模块文档

- [docs/film.md](docs/film.md)：片子模板、`film.json`、`shots.json`、校验、接管与外传白名单
- [docs/contract.md](docs/contract.md)：镜头契约结构、`contract_sha256` 与做法 C 的 `expected_events`
- [docs/orders.md](docs/orders.md)：`orders.jsonl` 只追加协议、下单门禁、通道漂移与来路审计

### 视频仓与视频任务

私有仓骨架和钩子安装见 [视频仓说明](templates/repo/README.md)。从 [总单](templates/task/film-parent.md) 拆出并行的 [分段单](templates/task/film-segment.md) 和依赖各段的 [合成单](templates/task/film-cut.md)，按 [视频 PR](templates/task/pr-film.md) 填写验收证据。替换双花括号字段，按段数复制行，按实际 SC 逐条填表。视频执行类型由开拍流程放行。
