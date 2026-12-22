---
name: midjourney
description: 用户要用 Midjourney、MJ、Niji、Project Iris 查风格、sref、套装或提示词，要给网页垫图、风格图、角色、Omni、编辑图分配用途与权重，或要预检、出图、做视频时触发。也适用于明确指定 Mivo 的 MJ 任务。
---

# Midjourney（对接 Project Iris）

使用 Midjourney / Niji 出图、出视频、检索风格码或校验提示词时，按下面 6 步执行；用户要给项目建风格套装时，按文末「建一套风格套装」执行。所有参数规则以资源库 `docs/spec/` 为准，命令和参数以资源库 `AGENTS.md` 为准，不凭记忆编造。

## 基本事实与红线

- **默认按网页版准备**。未指定版本用 V9，用户指定 Niji 8 用 `--niji 8`。视频按 Video V1 处理。只查卡或准备配方时不打开网站、不上传图片、不调用 Mivo。
- **用户明确指定 Mivo 时**才走第 5a 步。版本以第 5a 步同一实例的实时能力为准。Mivo 和网页不能互相自动回退。
- **网页模型与张数**见资源库 `docs/spec/`。
    - V9 不支持 `--q`、`--quality`、`--cref`、`--cw`、`--oref`、`--ow`、`--stop`、`--turbo` 和正文中的 `::` 多重权重。要保持人物或物体一致，使用网页 Edit Model，不能与 `--tile` 共用。
    - **单次任务产出张数（官方文档基准，网页 Draft 开关可持续生效）**：
      - 常规出图（关闭 Draft）：每提交 1 次固定产出 **1 组 4 张图**。
      - Draft 模式（`--draft` 或网页开启 Draft 开关）：V7 产出 **4 张**；V8.X 与 V9 一次产出 **24 张**小图（依据 2026-12-15 官方快照）。
      - Video V1 视频：默认每提交 1 次产出 **4 段视频**，可用 `--bs 1` 或 `--bs 2` 设为 1 段或 2 段。
- **提交需要当次授权**。默认交付通过预检的提示词、选图步骤和待核对设置。用户当次明确要求网页代点时，才用 `ego-browser` 操作已登录的网页。查资料、预检和“以网页为准”均不授权上传或付费提交。
- **一次请求最多提交一单**。不批量、不循环、不重试。提交前必须通过 `preflight.mjs` 的单任务检查，禁止 `--repeat`、`--r` 和 `{a,b}` 排列组合。网页路径不调用 `aigc_run`。
- **伙伴和定时任务永不出图**：定时任务与维护伙伴严禁经 Mivo 或网页提交出图；资源库脚本、定时任务与维护伙伴也一律不抓取或访问 `midjourney.com`、`*.midjourney.com`、`*.mj.run` 与 Discord MJ（唯一例外为官方纯文字文档快照），`mj_job_url` 只作文字链接供用户自己点开。
- **用户指定 Mivo 但能力缺失或版本未开放时**，按第 5a 步说明限制。网页配方无需查询 Mivo 能力。
- **Mivo 参考图与风格码红线**：
  - 参考图会把图里的人物与画面内容一起带进新图，**不能当纯风格参考**。
  - **不要把图片绑到 sref**（`/modelFormat/sref`），实测插件照常出图但不生效。
  - 已知残余风险：`aigc_poll` 不回显最终提示词，无法证明 `payload.smarted=false` 已被底层严格执行（如被润色，`--chaos` 等非受管参数可能被改写）。预检返回退出码 `2` 时立即停下，不猜默认值、不手拼请求。

## 改图先划定范围

沿用上轮已选原图和指定渠道。标注图只用于定位，保留干净底图。提交前按下列范围选方法，取回后对照原图验收。

- “只改这里”“其他不变”优先用局部遮罩。只调高光或反光时限制在目标材质，保留造型、笔触和其余光色。精确局改跳过全图风格重配，不能用整图重绘代替。按原尺寸对齐检查遮罩外像素，差异为零才能说圈外完全不变。越界就停止并说明差异，保留原图，不自动重试。再次提交须另获当次授权。无法验证要说明。
- 只换画风时绑定原构图与角色参考，逐项比对五官、轮廓、镜头和背景位置。自由探索另存候选，保留选定版。
- 指定渠道无法满足精确编辑时，提交前说明限制和可选方案，等用户同意再放宽范围或换渠道。

## 执行步骤（6 步）

### 1. 定位本机 Project Iris 克隆（或明确远端只读边界）

优先使用当前任务指定的 Iris 工作树。否则检查 `~/AI-Agent/Claude/projects/Project Iris`。以下命令都在所选 Iris 根目录执行。网页图片流程需要 `scripts/web-recipe.mjs`，缺失时报告版本未同步，不改走 Mivo。

- **有本机克隆**：按下方第 2–6 步完整执行。
- **本机缺少克隆（远端只读降级边界）**：
  - 仅允许用 `gh api repos/PraiseZhu/project-iris/contents/<path>` 只读 `AGENTS.md` 与 `docs/spec/*.md`，回答 MJ 用法问题或提供**未经预检的提示词草稿**（必须注明「本机无 Project Iris 克隆，未运行 `query.mjs` / `preflight.mjs`，仅供人工核对」）。
  - **硬停止**：缺少本机克隆或运行环境时，**不要继续执行第 3–6 步**，不得宣称通过预检，**禁止调用 Mivo `aigc_run` 或 `ego-browser` 代点生成**，也不写入 `inbox/`。停下并给出两个选项：
    1. 请用户在终端补克隆后再继续：
       ```sh
       git clone https://github.com/PraiseZhu/project-iris.git "$HOME/AI-Agent/Claude/projects/Project Iris"
       ```
    2. 或切换到已有本地 `Project Iris` 克隆的设备/会话执行。

### 2. 先读入口与官方总览规范

进入资源库后先读两份文件：
- `AGENTS.md`（检索、校验、入箱与红线）
- `docs/spec/00-overview.md`（总览、创作流程索引与 `mj-rules` 机器可读规则块）

涉及上传图片、参考图、权重、角色一致性或编辑时，再读 `docs/spec/07-web-references.md`。按用户提供的图片顺序从 1 编号，先确认每张图要借构图、借画风，还是保留主体。用途不清且会影响结果时再问。

按任务需要补读对应专题卡：`docs/spec/01-image-params.md`、`02-style-reference.md`、`03-video.md`、`04-niji.md`、`05-editor.md`、`06-removed-and-pitfalls.md`。用到风格套装时补读 `docs/guide/kits.md`；选用建议见 `docs/guide/tips.md`（经验参考，不是官方规则）。

### 3. 先查风格套装，没有套装再用 `query.mjs` 挑风格码

#### 3a. 先查风格套装

用户点名项目，或说「按某某风格出」时，先查有没有这个项目的风格套装：套装文件在 `data/kits/<编号>.json`，看各文件的 `name`、`project` 字段对上用户说的项目或风格。

**有套装**：用 `--kit` 查配方骨架，`--use` 填本次用途（如 `首屏`、`社媒`），`--target` 填本次通道与版本：

```sh
node scripts/query.mjs --kit "<编号>" --use 首屏 --target mj-web-9 --json
```

- 套装通道严格匹配：Mivo 填 `mivo-<版本>`，网页填 `mj-web-<版本>`，网页不写 `--v` 时按默认版本 `mj-web-9`。套装没有这个通道时命令报错并列出可用通道，此时停下来告诉用户，让用户选：改用套装已有的通道，或这次不按套装出。不借用别的通道或版本的风格码。
- 按配方骨架写 prompt：`sref`（含权重）、`params`、`ar` 原样照用，正文按 `template` 填，优先用 `good_words`，避开 `avoid_words`。有套装时不另挑风格码。
- 用户没说用途时先问用途；用户不指定用途时省略 `--use`，预检按套装允许的画幅核对。

**没有套装**：按 3b 挑风格码。用户想把这个项目的风格固定下来时，按文末「建一套风格套装」执行。

#### 3b. 没有套装时检索风格与模板

网页检索传 `--target mj-web-9`、`mj-web-8.2`、`mj-web-7` 或 `mj-web-niji8`。只有指定 Mivo 时才查实时能力并传 `mivo-<版本>`。优先使用同一通道、同一版本的实测卡。区分 `已实测`、`同版本样图` 与 `未验证`，勿把旧样图当作 V9 实测。

```sh
node scripts/query.mjs "赛博朋克 冷色 人像" --type sref --target mj-web-9 --limit 10 --json
node scripts/query.mjs "转场" --type keyframe
node scripts/query.mjs "写实 摄影" --version v9 --has-preview
node scripts/query.mjs "液态金属" --type lexicon
```

### 4. 默认生成网页配方

图片优先运行 `web-recipe.mjs`。它在本机调用 `preflightPrompt` 做单任务预检。输入图号对应用户本次给出的图片，命令不会读取或上传图片。下列示例各自独立。

```sh
# 图 1 借构图，图 2 和图 3 借画风，混合占比 2 比 1
node scripts/web-recipe.mjs --prompt "A fishing port at dawn" --inspiration 1 --iw 1.5 --style 2:2 --style 3:1 --sw 180 --ratio 16:9
# 按编号使用库内 V9 风格卡
node scripts/web-recipe.mjs --prompt "A red lighthouse in the fog" --card sue-mj-v9-sref-3958461332
# Niji 8 用两张编辑图保留服装和角色特征
node scripts/web-recipe.mjs --version niji8 --prompt "Keep the coat and face, change the background to a snowy station" --edit 1 --edit 2
# V7 仅一张全方位参考，可另配风格图
node scripts/web-recipe.mjs --version 7 --prompt "A silver tram in a mountain town" --omni 1 --ow 200 --style 2
```

1. 选风格卡用 `--card`。有项目套装时改用 `--kit "<编号>" --use "<用途>"`，按模板填正文，不额外加 `--style` 风格图。配方会补上风格码、相对权重、参数和用途画幅，不手贴上游卡片原文。
2. `--inspiration` 是垫图，在 Attachments 切换到 Use for inspiration。`--style` 的图片放入 Styles。两者的整组强度分别是 `--iw` 和 `--sw`。风格项的 `share` 是左侧滑杆相对占比。用情绪板时带 `--moodboard`，不要同时设 `--sw` 或 `--sv`。
3. `--edit`、`--omni`、`--character` 是本地命令的选图选项。不要把图片路径、网址或媒体标识贴到网页提示词。V6 和 Niji 6 仅供旧角色参考核对。退出非零、`ok=false` 或 `prompt=null` 时停止，不提交、不换版。
4. 交付一段可粘贴的 `prompt`、按图号列出的 `references`、`settings` 和 `checks`。标明 `card.compat` 和未验证项。提醒用户按 `preflight.hints` 选用建议。正文里的数字码和已写入的整组权重只设一次。对加权套装保留原配方，网页文字和滑杆一起构成完整结果。

### 4a. 单独检查草稿、视频或指定的 Mivo 通道

第 4 步的网页图片配方已包含单任务预检。加权套装的相对比例在网页滑杆中，不能用粘贴文本单独复检。输入有变时重跑原配方命令。下列命令仅用于独立检查完整草稿、视频或用户指定的 Mivo 请求。

```sh
# Mivo 通道提交前必跑（能力文件来自第 5a 步）
node scripts/preflight.mjs --target mivo --ability _tmp/mivo-ability.json --json "<prompt>"

# 常规草稿预检（交付给用户自己使用）
node scripts/preflight.mjs "<prompt>"
node scripts/preflight.mjs --video "<video prompt>"

# 单独检查完整草稿或视频的单任务限制
node scripts/preflight.mjs --submit "<prompt>"
node scripts/preflight.mjs --video --submit "<video prompt>"

# 有风格套装时（第 3a 步）加 --kit 与 --use；Mivo 通道必须同时带 --target mivo 与能力文件
node scripts/preflight.mjs --kit "<编号>" --use 社媒 "<含风格权重的完整草稿>"
node scripts/preflight.mjs --target mivo --ability _tmp/mivo-ability.json --kit "<编号>" --use 社媒 --json "<prompt>"
```

**带 `--kit` 的预检**：所有路径都按「模式 + 版本」严格匹配套装通道（网页草稿与 `--submit` 匹配 `mj-web-<版本>`，没写 `--v` 时按默认版本 `mj-web-9`；Mivo 匹配 `mivo-<版本>`），`--json` 输出实际匹配的 `kit_channel`。退出码 `1` 包括：套装缺这个通道（输出列出可用通道）、风格码组合或权重与套装不一致、画幅与用途不一致（未写 `--ar` 按默认 `1:1` 核对）。按报错改回套装配方；套装缺通道时按第 3a 步停下来问用户。不去掉 `--kit` 来绕过拦截。

**建议提示原样转述给用户**：预检输出里的「💡 建议」行（`--json` 里的 `hints` 数组，每项含 `id`、`text`、`status`）逐条原样转述给用户，带上编号和状态；命中套装 `avoid_words` 的提醒（编号形如 `kit:<编号>:avoid`）也一样转述。建议只是提醒，不改变退出码：不当成错误，不因此停下，不自行改写 prompt；照不照做由用户定。记下本次给出的建议编号，第 6 步入箱时用。

Mivo 预检退出码判读：
- `0`：通过；直接采用输出 JSON 里的 `mivo_call.args`（版本与比例已移入 `extra` 并附 `payload.smarted=false`）。
- `1`：不通过（如 sv4 风格码、Mivo 未开放版本、资源库未收录该版本规则、禁用参数、非法比例、图片 URL 风格参考、`--repeat`/`{a,b}` 等）；按错误修正，绝不提交；若为「资源库未收录该版本规则」，按第 5a 步停下来问用户。
- `2`：能力文件缺失、解析失败、结构缺失或能力编号与所选协议不符；立即停下报告，不猜默认值、不手拼请求。

### 5. 出图与出视频（仅在用户当次要求时执行）

#### 5a. Mivo 通道（仅用户明确指定时使用）

按顺序做五件事：
1. 在指定的同一插件实例核对工具。正式版用 `mivo_ability_search` 查询 `image.midjourney` 的 get 详情，保留完整的 `ok → result → capability` 返回。旧版用 `aigc_ability get` 查询 `mivo.image.midjourney`。把返回的 JSON 原样存到 `Project Iris/_tmp/mivo-ability.json`。不要手改编号、裁剪结构或切换实例。
2. 用查到的版本跑 `node scripts/query.mjs ... --target mivo-<版本>` 挑兼容资源；有风格套装时改跑 `node scripts/query.mjs --kit <编号> --use <用途> --target mivo-<版本>`（第 3a 步）。
3. 跑 `node scripts/preflight.mjs --target mivo --ability _tmp/mivo-ability.json --json "<prompt>"`（有套装时加 `--kit <编号> --use <用途>`），确认退出码为 `0`，并把 `hints` 原样转述给用户（第 4 步）。
4. 只在已有本次授权且目标与协议一致时，用预检的 `mivo_call.args` 提交**一次**。正式入口仅适用 V9 常规文字生图，可选一个数字风格码和权重，须核对工具为 `mivo_generate`、`abilityId` 为 `image.midjourney`、`body.payload.smarted` 为 false。旧版仍用 `aigc_run`，`originNeed` 填用户原话。输出缺失、预检不兼容或参数不符即停，不重试、不手拼。
5. 交给任务卡跟踪结果，不主动轮询。

遇到以下三种情况，**立刻停下来问用户**（绝不绕过预检提交）：
- **当前电脑的 Mivo 没有这个能力**：停下来告诉用户当前电脑的 Mivo 没有 MJ 能力，并提出可以在装有企业版 Mivo 的电脑上开会话代跑（不写死设备名）。
- **用户要的版本 Mivo 没开放（例如 V9）**：说明当前 Mivo 开放的版本，让用户在两条路里选：
  1. 改用 Mivo 上预检能通过的版本（提示风格可能不同）；
  2. 明确要求走网页代点（第 5b 步）。
- **Mivo 已开放但资源库未收录该版本规则**（预检返回退出码 `1` 报「资源库未收录该版本规则」）：停下来向用户说明情况，给两个选项：
  1. 改用 Mivo 上预检能通过的版本（提示风格可能不同）；
  2. 在用户明确要求时，走网页代点 Niji 8（第 5b 步）。

#### 5b. 网页代点（仅用户当次明确要求时使用）

1. 仅在用户本次明确要求网页代点时，使用第 4 步返回的完整成功配方。检查 `preflight.submit=true` 和 `preflight.ok=true`。这是单任务校验结果，不代表已经提交。输入变动后重新预检。
2. 用 `ego-browser` 打开用户已登录的网页。先核对上传范围和图片顺序，再按配方逐项放置。检查是否有上次锁定的图、风格、个性化、速度或 Draft 设置。核对预期模型、画幅、相对占比、强度、张数和可见性。调整与本次任务无关的设置前先停下。
3. 网页不支持所需设置、附件无法唯一识别或实际张数不符时停止。确认一致后仅提交一次。接单或结果不明时不重试，不切换到 Mivo。记录网页实际结果和用户选用的作品。

#### 5c. 出视频（两条路线）

**Mivo 的 MJ 视频当前不可用**（实测仅返回预览四宫格，对预览点 U1 报错），出视频走两条路线：
1. **Midjourney Video V1**：图生视频，只用白名单参数（`--motion low|high`、`--raw`、`--loop`、`--end`、`--bs 1|2|4`、`--video`），默认 5 秒可延展至 21 秒、默认每次出 **4 段视频**（可用 `--bs 1` 或 `--bs 2` 控量）；仅当**用户当次明确要求代点**时先跑 `preflight.mjs --video --submit`（缺 `--submit` 支持则停止代点），在网页提交前核对 `--bs` 批量设置，再用 `ego-browser` 代点。
2. **MJ 出首帧 + Mivo 视频模型（如 Seedance）**：先用 MJ 出高质感首帧，再调用 Mivo 视频模型生成镜头与动作；可参考库内 `farawayai-craft` 的 Seedance 写法。

### 6. 取回结果并用 `intake.mjs` 写入本机 `inbox/`

出图或出视频且用户确认选用结果后，登记到本机 `inbox/`（不入 git，由维护伙伴每日自动收取并整理到 `data/mine/` 与 README「我的实测」）：

- **Mivo 出图（三步）**：
  1. 任务卡显示完成、用户确认要入箱以后，调用**一次** `aigc_poll`（传 `task_id`，`waitSeconds: 0`），读取已完成的结果，获取 `cindy-media://` 地址与 `assetId`（仍不在提交后主动轮询）；
  2. 用 Cindy `media` 工具的 `resolve_local_path` 换成本机文件路径；
  3. 跑 `intake.mjs` 入箱（`--channel mivo` 时 `--engine` 与 `--mivo-task` 必填；`--engine` 填纯版本号，与预检输出里的 `version` 字段一致，例如 `8.2`，不要写 `v8.2`，也不要写 `--v 8.2`；`--mivo-asset` 可选；`--card` 可选，传入时必须是库内存在的卡片 ID，否则退出码 `1`）：

```sh
node scripts/intake.mjs \
  --channel mivo \
  --engine "<纯版本号，如 8.2>" \
  --mivo-task "<task_id>" \
  --mivo-asset "<assetId>" \
  --card "<卡片ID>" \
  --kit "<套装编号>" \
  --prompt "<完整 prompt>" \
  --params "<参数段>" \
  --image "<本地成图路径>" \
  --rating 5 \
  --note "<简短实测评价>" \
  --tags "<中文标签,english-tag>"
```

- **网页通道出图 / 出视频**。用实际模型填 `--engine`，例如 `9`、`8.2`、`niji8`。选卡时用 `--card` 替代套装选项。将实际参考用途、相对占比和用户反馈写入备注，不记录私密图片地址。

```sh
node scripts/intake.mjs \
  --channel mj-web --engine "<实际版本>" \
  --kit "<套装编号>" \
  --prompt "<完整 prompt>" \
  --params "<参数段>" \
  --image "<本地成图路径>" \
  --rating 5 \
  --note "<简短实测评价>" \
  --tags "<中文标签,english-tag>"
```

两个通道都按下面规则补字段：

- **`--kit <编号>`**：这张图按风格套装出的就带上（须为 `data/kits/` 下已存在套装编号，入箱记录写入 `kit` 字段）；没用套装就去掉这一行。
- **`--tip <编号>` 与 `--verdict 有效|无效`**：只在用户亲口说了第 4 步转述的某条建议有效或无效时才带，两个必须同时提供且编号须存在于 `docs/guide/tips.md` 的 `mj-tips` 中。用户没评价就不带，不替用户下结论。一条入箱记录只记一条建议；用户同时评价了多条时，告诉用户这一点并问记哪条。实测统计用 `node scripts/tips.mjs report` 查看。

## 建一套风格套装

用户要给某个项目固定一套风格时，按资源库 `docs/guide/kits.md` 第 4 节分五步走。出图红线贯穿全程：每一步都只在用户当次要求时才出图，一次一单；不批量出图、不循环试码、不重试，定时任务与维护伙伴永远不出图。

1. **筛候选**（不出图；出图只在用户当次要求时、一次一单）：按项目风格方向和目标通道，从组合卡和兼容风格码里挑 4–6 个候选，把本地样图和参数对比给用户看：
   ```sh
   node scripts/query.mjs "<关键词>" --type combo
   node scripts/query.mjs "<关键词>" --type sref --target mj-web-9 --has-preview
   ```
2. **用户挑方向**（不出图；出图只在用户当次要求时、一次一单）：用户从候选里选出 1–2 个方向，并确认通道、常见用途和对应画幅（如首屏 `16:9`、社媒 `3:4`）。
3. **用户要求代点时只提交一单**。用第 4 步准备完整配方，再按第 5 步核对网页。用户确认选用并给出评价后按第 6 步记录实际引擎、风格比例和评价。没有代点授权时仅交付配方。
4. **用户说够了，写套装草稿**（不出图；出图只在用户当次要求时、一次一单）：在 Project Iris 的独立分支里写 `data/kits/<编号>.json`（`data/kits/` 不在日更白名单，只走 PR 修改；不在主检出的 `main` 上改），`status` 先标 `草稿`；字段按 `docs/guide/kits.md` 第 3 节，好图坏图只引用入箱记录编号（`mine-...`）或 Mivo 任务号，不放外部图片链接。写完跑 `node scripts/kits.mjs validate` 和 `npm test`，全绿再往下。
5. **提 PR 锁定**（不出图；出图只在用户当次要求时、一次一单）：用户确认后，把套装草稿提 PR 到 Project Iris 的 `main`。之后用户在当次出图中确认风格稳定，再经 PR 把 `status` 改成 `已实测` 或 `锁定`。
