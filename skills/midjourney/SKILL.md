---
name: midjourney
description: 用户要用 Midjourney、MJ、niji 出图或出视频，或经 Mivo 插件出 MJ 图，要找 MJ 风格、sref、提示词，要按项目风格出图或建风格套装，或要校验 MJ 提示词时触发。统一对接私有资源库 Project Iris，按实时能力与官方规范查资源、做预检并记录实测。
---

# Midjourney（对接 Project Iris）

使用 Midjourney / Niji 出图、出视频、检索风格码或校验提示词时，按下面 6 步执行；用户要给项目建风格套装时，按文末「建一套风格套装」执行。所有参数规则以资源库 `docs/spec/` 为准，命令和参数以资源库 `AGENTS.md` 为准，不凭记忆编造。

## 基本事实与红线

- **两个出图通道对照**：
  - **Mivo 通道**：用户当次要出 MJ 图时的**默认通道**。当前电脑是否支持以及开放哪些版本，一律以 `aigc_ability get mivo.image.midjourney` 的实时结果为准，不写死版本号或设备。
  - **网页通道**：默认 **V9**（二次元 `--niji 8`；视频 Video V1）。具体参数规范见资源库 `docs/spec/`。
    - **V9 已移除 / 不支持参数**：`--q` / `--quality`（仅 V7 及更早可用）、`--cref`、`--cw`、`--oref`、`--ow`、`--stop`、`--turbo`，以及 `::` 多重提示词权重语法。人物/物体一致性改用 Edit Model（网页 Add 上传参考图或 `--edit`，注意 `--edit` 不兼容 `--tile`）；提质改用 `--hd` / `--thinking` + 4K Upscaler。
    - **单次任务产出张数（官方文档基准，网页 Draft 开关可持续生效）**：
      - 常规出图（关闭 Draft）：每提交 1 次固定产出 **1 组 4 张图**。
      - Draft 模式（`--draft` 或网页开启 Draft 开关）：V7 产出 **4 张**；V8.X 与 V9 一次产出 **24 张**小图（依据 2026-12-15 官方快照）。
      - Video V1 视频：默认每提交 1 次产出 **4 段视频**，可用 `--bs 1` 或 `--bs 2` 设为 1 段或 2 段。
- **只在用户当次要求时出图**：用户当次要出图时默认走 Mivo；网页代点只在**用户当次明确要求**时才用 `ego-browser` 操作用户已登录的 `midjourney.com`。未要求出图时，只交付通过预检的 prompt 与候选风格样图路径 / `mj_job_url`。
- **一次请求只调一次 `aigc_run`，不重试**：Mivo 与网页代点两个通道都只做一次提交，不批量、不循环、不重试；提交前必须通过 `preflight.mjs` 拦截 `--repeat`/`--r`、`{a,b}` 排列组合与不兼容参数。
- **伙伴和定时任务永不出图**：定时任务与维护伙伴严禁经 Mivo 或网页提交出图；资源库脚本、定时任务与维护伙伴也一律不抓取或访问 `midjourney.com`、`*.midjourney.com`、`*.mj.run` 与 Discord MJ（唯一例外为官方纯文字文档快照），`mj_job_url` 只作文字链接供用户自己点开。
- **能力缺失或版本未开放时停下来问用户**：当前电脑的 Mivo 没有 `mivo.image.midjourney` 能力，或用户要的版本在 Mivo 没开放时，立刻停下来说明情况并让用户做决定（见第 5a 步）。
- **Mivo 参考图与风格码红线**：
  - 参考图会把图里的人物与画面内容一起带进新图，**不能当纯风格参考**。
  - **不要把图片绑到 sref**（`/modelFormat/sref`），实测插件照常出图但不生效。
  - 已知残余风险：`aigc_poll` 不回显最终提示词，无法证明 `payload.smarted=false` 已被底层严格执行（如被润色，`--chaos` 等非受管参数可能被改写）。预检返回退出码 `2` 时立即停下，不猜默认值、不手拼请求。

## 执行步骤（6 步）

### 1. 定位本机 Project Iris 克隆（或明确远端只读边界）

优先检查本机克隆是否存在：`~/AI-Agent/Claude/projects/Project Iris`。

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

按任务需要补读对应专题卡：`docs/spec/01-image-params.md`、`02-style-reference.md`、`03-video.md`、`04-niji.md`、`05-editor.md`、`06-removed-and-pitfalls.md`。用到风格套装时补读 `docs/guide/kits.md`；选用建议见 `docs/guide/tips.md`（经验参考，不是官方规则）。

### 3. 先查风格套装，没有套装再用 `query.mjs` 挑风格码

#### 3a. 先查风格套装

用户点名项目，或说「按某某风格出」时，先查有没有这个项目的风格套装：套装文件在 `data/kits/<编号>.json`，看各文件的 `name`、`project` 字段对上用户说的项目或风格。

**有套装**：用 `--kit` 查配方骨架，`--use` 填本次用途（如 `首屏`、`社媒`），`--target` 填本次通道与版本：

```sh
cd "$HOME/AI-Agent/Claude/projects/Project Iris"
# Mivo 通道（版本取自第 5a.1 步 aigc_ability 实时结果，如 8.2）
node scripts/query.mjs --kit <编号> --use 首屏 --target mivo-8.2
# 网页通道（用户没写版本时按默认版本 9）
node scripts/query.mjs --kit <编号> --use 首屏 --target mj-web-9 --json
```

- 套装通道严格匹配：Mivo 填 `mivo-<版本>`，网页填 `mj-web-<版本>`，网页不写 `--v` 时按默认版本 `mj-web-9`。套装没有这个通道时命令报错并列出可用通道，此时停下来告诉用户，让用户选：改用套装已有的通道，或这次不按套装出。不借用别的通道或版本的风格码。
- 按配方骨架写 prompt：`sref`（含权重）、`params`、`ar` 原样照用，正文按 `template` 填，优先用 `good_words`，避开 `avoid_words`。有套装时不另挑风格码。
- 用户没说用途时先问用途；用户不指定用途时省略 `--use`，预检按套装允许的画幅核对。

**没有套装**：按 3b 挑风格码。用户想把这个项目的风格固定下来时，按文末「建一套风格套装」执行。

#### 3b. 没有套装时检索风格与模板

走 Mivo 通道时，先完成第 5a.1 步实时能力查询拿到目标版本（如 `8.2`），再传 `--target mivo-<版本>`：默认过滤 Mivo 不可用的旧版风格码（sv4），并为每条结果标出 `compat`（`已实测` / `同版本样图` / `未验证`；需排查被拦卡片可加 `--include-blocked`，程序读取加 `--json`）。网页通道或通用检索不传 `--target`。

```sh
cd "$HOME/AI-Agent/Claude/projects/Project Iris"
# Mivo 通道（版本取自 aigc_ability 实时结果，如 8.2）
node scripts/query.mjs "赛博朋克 冷色 人像" --type sref --target mivo-8.2 --limit 10

# 网页通道 / 通用检索
node scripts/query.mjs "赛博朋克 冷色 人像" --type sref --limit 10
node scripts/query.mjs "转场" --type keyframe
node scripts/query.mjs "写实 摄影" --version v9 --has-preview
node scripts/query.mjs "液态金属" --type lexicon
```

### 4. 编写 Prompt 并用 `preflight.mjs` 预检

每次输出或提交 prompt 前必须跑预检（规则唯一来源为 `docs/spec/00-overview.md` 的 `mj-rules` 块）：

```sh
# Mivo 通道提交前必跑（能力文件来自第 5a 步）
node scripts/preflight.mjs --target mivo --ability _tmp/mivo-ability.json --json "<prompt>"

# 常规草稿预检（交付给用户自己使用）
node scripts/preflight.mjs "<prompt>"
node scripts/preflight.mjs --video "<video prompt>"

# 网页代点提交前必跑（仅用户当次明确要求网页代点）
node scripts/preflight.mjs --submit "<prompt>"
node scripts/preflight.mjs --video --submit "<video prompt>"

# 有风格套装时（第 3a 步）加 --kit 与 --use；Mivo 通道必须同时带 --target mivo 与能力文件
node scripts/preflight.mjs --kit <编号> --use 社媒 "<prompt>"
node scripts/preflight.mjs --target mivo --ability _tmp/mivo-ability.json --kit <编号> --use 社媒 --json "<prompt>"
node scripts/preflight.mjs --submit --kit <编号> --use 社媒 "<prompt>"
```

**带 `--kit` 的预检**：所有路径都按「模式 + 版本」严格匹配套装通道（网页草稿与 `--submit` 匹配 `mj-web-<版本>`，没写 `--v` 时按默认版本 `mj-web-9`；Mivo 匹配 `mivo-<版本>`），`--json` 输出实际匹配的 `kit_channel`。退出码 `1` 包括：套装缺这个通道（输出列出可用通道）、风格码组合或权重与套装不一致、画幅与用途不一致（未写 `--ar` 按默认 `1:1` 核对）。按报错改回套装配方；套装缺通道时按第 3a 步停下来问用户。不去掉 `--kit` 来绕过拦截。

**建议提示原样转述给用户**：预检输出里的「💡 建议」行（`--json` 里的 `hints` 数组，每项含 `id`、`text`、`status`）逐条原样转述给用户，带上编号和状态；命中套装 `avoid_words` 的提醒（编号形如 `kit:<编号>:avoid`）也一样转述。建议只是提醒，不改变退出码：不当成错误，不因此停下，不自行改写 prompt；照不照做由用户定。记下本次给出的建议编号，第 6 步入箱时用。

Mivo 预检退出码判读：
- `0`：通过；直接采用输出 JSON 里的 `mivo_call.args`（版本与比例已移入 `extra` 并附 `payload.smarted=false`）。
- `1`：不通过（如 sv4 风格码、Mivo 未开放版本、资源库未收录该版本规则、禁用参数、非法比例、图片 URL 风格参考、`--repeat`/`{a,b}` 等）；按错误修正，绝不提交；若为「资源库未收录该版本规则」，按第 5a 步停下来问用户。
- `2`：能力文件缺失、解析失败、结构缺失或 `id` 不是 `mivo.image.midjourney`；立即停下报告，不猜默认值、不手拼请求。

### 5. 出图与出视频（仅在用户当次要求时执行）

#### 5a. Mivo 通道（用户当次要出图时的默认通道）

按顺序做五件事：
1. 调 `aigc_ability get` 查询 `mivo.image.midjourney`，将返回 JSON 原样存到 `Project Iris/_tmp/mivo-ability.json`（预检能识别插件返回的外壳，包含裸 schema、`{id, schema}` 与 `{ok, result:{id, schema}}`）。
2. 用查到的版本跑 `node scripts/query.mjs ... --target mivo-<版本>` 挑兼容资源；有风格套装时改跑 `node scripts/query.mjs --kit <编号> --use <用途> --target mivo-<版本>`（第 3a 步）。
3. 跑 `node scripts/preflight.mjs --target mivo --ability _tmp/mivo-ability.json --json "<prompt>"`（有套装时加 `--kit <编号> --use <用途>`），确认退出码为 `0`，并把 `hints` 原样转述给用户（第 4 步）。
4. 用预检输出里的 `mivo_call.args` 调**一次** `aigc_run`，`originNeed` 填用户原话（不重试、不改写 `mivo_call.args`）。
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

仅当**用户当次明确要求网页代点**时，先用 `node scripts/preflight.mjs --submit "<prompt>"` 校验通过（有风格套装时加 `--kit <编号> --use <用途>`；本机 Iris 尚不支持 `--submit` 则立即停止代点），再用 `ego-browser` 打开用户已登录的 `midjourney.com`。**提交前必须核对网页当前模型版本与 Draft 开关状态**（网页 Draft 开关可持续生效）：关闭 Draft 常规任务每次出 **1 组 4 张图**；开启 Draft 时 V7 出 4 张、V8.X 与 V9 一次出 **24 张**（依据 2026-12-15 官方快照；用户只要常规 4 张须先关闭网页 Draft）。按用户需要的组数逐次单任务提交，禁止 `--repeat`/`--r`、禁止 `{a,b}` 排列组合、不批量循环、不重试。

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

- **网页通道出图 / 出视频**（`--channel` 默认 `mj-web`）：

```sh
node scripts/intake.mjs \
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
   node scripts/query.mjs "<关键词>" --type sref --target mivo-8.2 --has-preview
   ```
2. **用户挑方向**（不出图；出图只在用户当次要求时、一次一单）：用户从候选里选出 1–2 个方向，并确认通道、常见用途和对应画幅（如首屏 `16:9`、社媒 `3:4`）。
3. **用户要才出一张，用户打分**（出图只在用户当次要求时、一次一单）：用户当次说要测一张时，才按第 4、5 步预检并提交一单；出完先等用户打分点评，用户再要才出下一张。每张按第 6 步入箱，写明评语、评分和 Mivo 任务号；本机 `data/kits/` 里已有这个套装时带上 `--kit <编号>`。从用户的评价里积累好图坏图编号、好用词和要避开的词。
4. **用户说够了，写套装草稿**（不出图；出图只在用户当次要求时、一次一单）：在 Project Iris 的独立分支里写 `data/kits/<编号>.json`（`data/kits/` 不在日更白名单，只走 PR 修改；不在主检出的 `main` 上改），`status` 先标 `草稿`；字段按 `docs/guide/kits.md` 第 3 节，好图坏图只引用入箱记录编号（`mine-...`）或 Mivo 任务号，不放外部图片链接。写完跑 `node scripts/kits.mjs validate` 和 `npm test`，全绿再往下。
5. **提 PR 锁定**（不出图；出图只在用户当次要求时、一次一单）：用户确认后，把套装草稿提 PR 到 Project Iris 的 `main`。之后用户在当次出图中确认风格稳定，再经 PR 把 `status` 改成 `已实测` 或 `锁定`。
