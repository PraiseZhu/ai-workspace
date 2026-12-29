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
- 契约帧数：`duration_sec` × `film.json.fps` 四舍五入。程序初筛 `qc-program` 的 `spec`、`assemble` 和短镜头裁帧 `order trim` 用同一算法；视频单交回的片段比它长时用 `order trim` 带来路裁到这个帧数（见 `docs/orders.md`「短镜头裁帧」）
- 制作方式与验片标记：`mode`（仅允许 `A` AI 出片或 `C` three.js 代码渲染）、`frames`（`first` 或 `first_last`）、`hands_visible`、`face_closeup`、`camera_move`
- 契约补充：`action_by_sec`、`props`、`must_keep`、`never`、`intentional`、`expected_events`（做法 C 镜头）、`targets`（`hero_image`、可选 `last_image`、`avg_luma`、`warmth_rb`（冷暖 R/B 比值）、可选 `warmth_rb_unit`、`warmth_r_minus_b`（拆解清单的 R − B 差值，只作记录）、`palette`）

## 校验与接管

- `validate`：校验必填字段、`mode ∈ {A, C}`（`BAD_MODE`）、镜头时间不重叠（`SHOT_OVERLAP`）、镜头总时长与 `film.json.duration_sec` 偏差不超过 ±1 帧（`DURATION_MISMATCH`）以及外传白名单合法性（`BAD_EGRESS`），任一不通过返回退出码 `2`。
- `adopt`：把已有项目接管为片子。只新增缺失文件与子目录 `.gitignore`，绝不修改已有文件。目标已存在 `film.json` 时返回退出码 `3` 与规则码 `ALREADY_FILM`。
  - `frames: first_last` 下单时把 `targets.last_image` 作为尾图喂给模型（见 [下单](orders.md)），验片时量尾帧。单图旧契约省略此键。
  - 冷暖口径：契约和 `qc-program` 的 `warmth_rb` 是比值 `mean(R) / mean(B)`。拆解清单的 `warmth_rb` 是 R − B 差值时，`adopt` 把它写进 `targets.warmth_r_minus_b`，`targets.warmth_rb` 留空（`qc-program` 改用参考帧现算的比值）。口径按这个顺序定：每镜的 `warmth_rb_unit`、命令行 `--warmth-unit ratio|diff`、清单顶层的 `warmth_rb_unit`；都没写时只要有一镜的值为负或大于 4，整份按差值，否则按比值。输出 `warmth_unit` 写明这次按哪种口径。

### 旧片迁入接入（`adopt --legacy-migrate`）

对已有 `film.json` 的在制旧片，不走重建接管，改用旧片迁入模式接入新流程：

- 只读检查：`vs.mjs adopt --project <片子目录> --legacy-migrate --check [--json]`。校验 `film.json` 存在且非软链，列出缺失目录（`missing_dirs`）与 `legacy-migration.json` 状态，不创建目录、不写入任何文件，`film.json` 与 `approvals/` 前后字节不变。
- 正式迁入：`vs.mjs adopt --project <片子目录> --legacy-migrate [--json]`。仅创建缺失的新流程目录（含 `board`、`cast` 等）并写入 `legacy-migration.json` 迁入标记（记录 `codename` 与原 `film.json` 的 SHA-256），绝不改写已有 `film.json`、已有目录或 `approvals/`，也不写入 `canary_version`。
- 不带 `--legacy-migrate` 对已有 `film.json` 的目录执行 `adopt`，仍按原规则返回退出码 `3`（`ALREADY_FILM`）；`--check` 仅配合 `--legacy-migrate` 使用。

### 迁入片开拍前按新定稿更新（`adopt rebase`）

- **时机**：仅用于已迁入新流程（已有有效 `legacy-migration.json`）且**尚未签出有效新版 `g0` 开拍批准**的旧片。片根尚无 `legacy-migration.json` 时退出码 `2` 并提示先跑 `vs.mjs adopt --legacy-migrate`（本子命令不创建迁入标记）；已有有效新版 `g0` 时拒绝运行（退出码 `2`，`ACTIVE_PRODUCTION_G0`），避免开拍后篡改锁定定稿。
- **依据**：
  - 定角色定稿目录（`--cast <[角色ID=]定稿目录>`，可重复）：校验 `manifest.json`（`kind: "角色"`、`phase: "已定稿"`、本人确认 `acceptance.reply`）、预览总图与逐张原图 SHA-256，以及角色编号与 `film.json` / `bible.json` 一致且不变。
  - 显式角色对应表（`--character-map <对应表.json>`）：当定稿清单只含 `images` / `label` / `sha` / `derivedFrom` / `acceptance`（无结构化角色字段或角色编号）时，由主控提供显式对应表写明角色编号到清单图片条目及指纹、`board_images` 分镜图片指纹和可选的本人确认后设定变更记录文件（`change_record`）。若设定变更记录为 `changes: [{ group, number, id, before, after, range }]` 且无顶层 `images`，对应表按 `group` 与 `number` 定位原条目（不接受手填 `before`/`after`），工具实读并核对 `before`（旧图指纹）、`after`（分镜 `approved.json` 新图指纹）和变更记录文件指纹，三项都对上才只替换该角色条目，未改动角色逐字段不变；任一不符、找不到或命中多条返回退出码 `2` 且不写文件。绝不改动定稿清单与变更记录文件，也不补造批准字段。
  - 更新旧设定文字：在对应表的角色条目中填写 `"fields": {"name": "新版角色甲", "design": "长发，红围巾"}`。只有 `film.json` 与 `bible.json` 中同一编号的角色都已有字符串 `design`，才可用字符串替换。任一处缺失、类型错误，或在 `fields` 中直接填写参考图或批准字段，均返回退出码 `2`，不写文件。
  - 迁入后分镜版本目录（`--board <分镜版本目录>`）：校验 `approved.json` 的 `script` / `frames` / `segments` 确认状态、镜头集合与 `shots.json` 一致（缺镜或多镜均拒绝，退出码 `2`）；若同级存在 `board/` 目录则一并核对分镜素材指纹。镜头角色列表优先读顶层 `characters`/`cast`，剧本提供 `shots[].direction.characters` 数组时，跳过顶层空数组和空白字符串，两个顶层字段均缺失或为空时使用剧本列表。非空顶层列表与剧本列表冲突时拒绝写入。
- **差异核对与写入**：
  - 先跑 `vs.mjs adopt rebase --project <片子目录> --cast <定稿目录> [--character-map <对应表.json>] --board <分镜版本目录> --dry-run [--json]`：逐项输出角色字段差异、每镜顺序/首尾帧做法/时长差异、镜头角色列表的改名与新增出镜人物、镜头对角色（含旧设定）的引用位置以及无法从 `approved.json` 推出的保留字段，不写任何文件。
  - 正式运行去掉 `--dry-run`（可附 `--reason "<原因>"`）：仅更新 `film.json` 的 `characters`、`bible.json` 对应角色（若存在 `bible.json`）、`shots.json` 镜头契约，并在 `legacy-migration.json` 的 `revisions` 数组末尾追加一条修订记录（含旧/新 `film.json` 指纹、依据文件指纹、原因与时间）。从 `approved.json` 推出的镜头顺序、时长（`duration_sec`）、首尾帧做法（`frames`）及镜头角色列表（含 `shots[].direction.characters`）逐位照抄、不做取整；此外从分镜 `script.data.shots[].direction` 照抄 `title`、`shot_type`、`camera`、`hands_visible`、`face_closeup`、`camera_move`、`props`、`must_keep`、`intentional`、`never`、`beat_offsets` 共 11 个镜头契约字段（分镜里缺失的保留原值并在差异中列为保留，`never` 取分镜原文并在末尾按原顺序追加旧值里分镜没有的条目、只增不减，字段类型无效时拒绝并退出码 `2`、不写文件）；其余推不出的字段保留原值。
  - 更新后 `readLegacyMigration` 沿 `film_sha256 -> revisions[0] -> ... -> revisions[n-1]` 逐条校验修订链并认最新 `film.json` 指纹，随后的 `gate request --gate g0` 自动在 `production` 中锁入更新后的 `characters` 与最新 `film.json` / 标记指纹；旧标记无修订记录时行为与改动前完全一致。
- **不做**：不手改或重写原始 `film_sha256`；不删标记重迁；不修改角色编号；不改写定稿清单或变更记录、不补造批准字段；不改动 `approvals/` 下任何已有签字文件；不放宽 `preserve_legacy_rules`（旧名额、旧外传、双路验片保护不变）；不用于非迁入新片。

- `scope --check`：核对当前范围指纹有没有被有效批准覆盖（最新的带范围批准验签通过、签的就是当前指纹）（规则见 `docs/approvals.md`「范围核对」），没被覆盖返回退出码 `2`（`SCOPE_MISMATCH`）。
- `scope`：仅对镜头顺序/时长/模式、画幅、预算与外传白名单计算 `scope_sha256`，修改提示词或重做镜头不会改变范围指纹。
- `status`：纯只读，从 `shots.json`、`orders.jsonl` 与 `qc/` 现算各镜头阶段。`order trim` 裁出的派生片段记在原视频单下、不算新单，镜头阶段仍按视频单的收取和视频验片结论算。

## 外传白名单（`egress check`）

- 模板（`init`、`adopt` 新建的 `film.json`）默认放行 AI 生成的设定图、关键帧和静帧发往 `mivo`：`characters/**`、`shots/**`、`renders/**`。真人照片只放在 `refs/photos/`，不放进这几个目录。
- 真人照片路径（`refs/photos/**`）硬编码仅允许发往 `mivo`，发往任何其他服务均返回退出码 `3`（`EGRESS_DENIED`）。
- 发往 `google-drive` 的交付包（`edit/delivery*`、`edit/delivery/` 子目录、`delivery/**`、母版 `edit/master*`）必须存在关卡 3 批准文件（`approvals/g3*.json`），缺失时返回退出码 `3`（`EGRESS_DENIED`）。
- 大小写：macOS 默认磁盘不分大小写，`EDIT/Delivery.mp4` 就是 `edit/delivery.mp4`。真人照片和交付包的判定、服务名（`Google-Drive` 即 `google-drive`）一律不分大小写，只会更严；白名单 `pattern` 本身仍按原样匹配，关卡 3 覆盖清单也按签名时的原路径核对。

## 多片仓

从 [仓库骨架](../templates/repo/README.md) 初始化后，`init --project <仓库> --codename <代号> --title <标题>` 在 films 下独占新建代号目录，代号以英文字母或数字开头，后续可加下划线或短横线。旧单片 Git 项目仍可直接初始化。已有片子继续用原路径传给 --film，无需重签。

`assets record --project <仓库>` 完整重建清单，覆盖 films 下媒体、照片目录及 lab 副本。先用 `assets check` 检查 missing、changed、extra，异常退出非零。清单只说明本机有哪些文件。不要为了消除缺失而重新登记。

`pr-check --project <仓库> --repo <owner/repo> --pr <号>` 校验检出版本、索引、清单及各片配置。检查失败或无法完成时给原提交写失败。无法确定 PR、无写权限或回执异常时命令报错，不得据此认定通过。
