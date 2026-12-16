# 片子模板、校验、接管与外传白名单

模块文件：`scripts/lib/film.mjs`、`scripts/commands/{init,validate,status,scope,adopt,egress}.mjs`、`templates/film/**`。

## `film.json`（`schema: 1`）

关键字段：

- `title` / `codename` / `series`：片名、代号、系列名（对应资料库 `data/series/<series>/bible.json`）
- `duration_sec` / `aspect` / `fps` / `resolution`：总时长、目标画幅（如 `16:9`、`4:3`、`9:16`）、帧率与分辨率
- `required_chain`：出视频前关键帧必须走完的后期步骤数组（例如 `["polish_sunburst", "upscale_4k"]`）
- `video`：`approved_model`（关卡 1 签批写定）、`default_model`（`minimax-h3`）、`fallback_model`（`seedance-2.5`）、`resolution`
- `style`：风格锚图、提示词与片子铁律 `iron_rules`
- `budget`：仅保留 `mivo` 一本账（按件数与秒数计，去掉历史多账本）
- `egress_allowlist`：外传白名单规则数组，每项含 `pattern`、`services` 与可选 `requires_gate`
- `status`：`draft | active | delivered | closed`

## `shots.json`（`schema: 1`）

每镜支持字段：

- 时间与基础信息：`id`、`act`、`scene`、`start_sec`、`end_sec`、`duration_sec`、`title`、`shot_type`、`camera`
- 制作方式与验片标记：`mode`（仅允许 `A` AI 出片或 `C` three.js 代码渲染）、`frames`（`first` 或 `first_last`）、`hands_visible`、`face_closeup`、`camera_move`
- 契约补充：`action_by_sec`、`props`、`must_keep`、`never`、`intentional`、`expected_events`（做法 C 镜头）、`targets`（`hero_image`、`avg_luma`、`warmth_rb`、`palette`）

## 校验与接管

- `validate`：校验必填字段、`mode ∈ {A, C}`（`BAD_MODE`）、镜头时间不重叠（`SHOT_OVERLAP`）、镜头总时长与 `film.json.duration_sec` 偏差不超过 ±1 帧（`DURATION_MISMATCH`）以及外传白名单合法性（`BAD_EGRESS`），任一不通过返回退出码 `2`。
- `adopt`：把已有项目接管为片子。只新增缺失文件与子目录 `.gitignore`，绝不修改已有文件。目标已存在 `film.json` 时返回退出码 `3` 与规则码 `ALREADY_FILM`。
- `scope`：仅对镜头顺序/时长/模式、画幅、预算与外传白名单计算 `scope_sha256`，修改提示词或重做镜头不会改变范围指纹。
- `status`：纯只读，从 `shots.json`、`orders.jsonl` 与 `qc/` 现算各镜头阶段。

## 外传白名单（`egress check`）

- 真人照片路径（`refs/photos/**`）硬编码仅允许发往 `mivo`，发往任何其他服务均返回退出码 `3`（`EGRESS_DENIED`）。
- 发往 `google-drive` 的交付包（`edit/delivery*`、`delivery/**`）必须存在关卡 3 批准文件（`approvals/g3*.json`），缺失时返回退出码 `3`（`EGRESS_DENIED`）。
