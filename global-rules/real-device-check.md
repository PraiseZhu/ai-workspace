# 界面档真机项交付与验收流程

开了 issue 交 BUILD 派发，普通会话停止，不自派。下文用户自己会话的流程只适用于存量 PR。

> 适用对象：批准执行的执行会话与 lead（总 issue 模式、direct 独立 issue 模式），以及用户自己会话推进已开着的存量 PR（`thread-to-pr`）。与 `global-rules/testing-standard.md` 配套使用。

界面改动带有真机层（`cindy-mac`、`cindy-windows`、`cindy-linux`）验收项时，不再「只派代测，做不到就请用户去测试机自己找插件看」。统一按以下 6 步交付测试包与「确认稿 | 真机」对照页，并在合并后卸载测试包。

---

## 第 1 步：何时启用

同时满足以下两条即启用本流程：

1. **属于界面档**：按 `skills/thread-to-pr/ui-evidence.md` 的三问判定为「样式」档或「交互」档（判定为「不涉及」的不走本流程）。
2. **有真机层验收项**：子 issue、独立 issue 或总 issue 的验收标准中，至少有一条的验证层含 `cindy-mac`、`cindy-windows` 或 `cindy-linux`（不论该条标了「证据：自动」还是「证据：看画面」）。

不满足条件时：
- 非界面档（「不涉及」）但有真机层「证据：自动」项的，不打测试包、不做三层比对，按 `global-rules/testing-standard.md` 第五节派 `praise-handtest` 代测或跑跨机送测脚本取得自动证据。
- `paid` 层不分档，照旧留给用户确认。

执行时机：
- **一律在合并前做完第 2–5 步**：第 2–5 步要用 PR 号，要用 PR 工作树里的演示目录，`fail` 也要在合并前拦下。所以第 2–5 步在 PR 开出后、合并前、清工作树前做完。合并后只做卸载测试包和交接。合并后再补跑第 5 步会用对照页覆盖总站上本 PR 已发布的交互演示，所以不在合并后补跑。
- **批准执行（总 issue 模式）**：执行会话在提审（叫 lead 验收）前跑完第 2–5 步，把测试包脱敏 JSON 与对照页地址写入 PR 正文。提审时还没做完的，lead 判「要改」，打回执行会话做完，不合并。
- **批准执行（direct 独立 issue 模式）**：执行会话在合并前完成第 2–5 步，合并后完成第 6 步交接和卸载。
- **用户自己会话推进已开着的存量 PR（`thread-to-pr`）**：准备段不做（这时还没有 PR 号，第 2、5 步的命令会报错）。PR 开出后，在 `pr.md` 跟进段完成第 2–6 步，把测试包脱敏 JSON 与对照页地址交给用户确认。这类会话没有「批准执行」与常设授权，第 3 步装包和操控测试机前，先问用户当次确认；用户没确认就不装，把该项标「人工手测」并附测试包脱敏 JSON。

---

## 第 2 步：出测试包

先按目标仓自己的打包流程构建出插件目录（目录内含 `ghost.json`；不改目标仓打包脚本或 CI），再运行测试包工具（仓内真源 `skills/qa-hifi-demo/scripts/test-pack.mjs`，已同步入口 `~/.claude/skills/qa-hifi-demo/scripts/test-pack.mjs`；完整字段与退出码见 `skills/qa-hifi-demo/references/test-pack.md`）：

```sh
node ~/.claude/skills/qa-hifi-demo/scripts/test-pack.mjs <插件构建目录> --pr <PR号> --sha <提交> [--out <输出父目录>]
```

- 参数：`--pr` 填正整数 PR 号；`--sha` 填被测提交号（7–40 位十六进制）；`--out` 可选，缺省落在插件构建目录旁的 `test-pack-pr<PR号>/`（不得落在输入目录内，也不得放进待提交的 git 目录或 PR 演示目录）。
- 测试身份：工具只读复制输入目录，将 `id` 改为 `<原编号>-test`、`command`（manifest 原有 `command` 时）改为 `<原命令>-test`、`name` 与 `panel.title` / `mainView.title` / `taskView.title`（及对应 locale 字段：中文 locale 加「（测试 #<PR号>）」，非中文 locale 加「 (Test #<PR号>)」），`version` 按 SemVer 拼接测试后缀（常规版本如 `0.1.0` 改为 `0.1.0-pr<PR号>.<7位sha>`；已带预发布段时用 `.` 连接并保留 `+build`，7 位全数字且以 `0` 开头时前缀 `g`，详见 `references/test-pack.md`），去掉 `githubRelease` 且不带 `cindy-signatures.json`，保证测试版和正式版 / 组织版并存、在列表里一眼可分。
- 产物：
  - `<out>/<编号>-test-<新版本>/`：独立测试身份的插件目录；
  - `<out>/<编号>-test-<新版本>.cindy`：同一份内容打成的可安装包；
  - stdout 输出一行 JSON，包含 `id`、`name`、`version`、`dir`、`package`、`sha256`（manifest 含 `command` 时另输出 `command`）等字段。记下这些值，供后续安装、交接与卸载使用。
- 退出码：`0` 成功；`2` 参数或输入不合格（未写入任何文件，按报错修后重跑）；`1` 运行错误（已清理半成品）。
- **改编号后插件不能用时**：如果插件内部写死了原编号导致改名后打不开或异常，不改目标仓打包脚本凑合；留存实测截图与报错交给 lead，按总 issue 决策在目标仓另开关联项等维护者确认。

---

## 第 3 步：安装到测试机

按验收层选有所需数据的测试机，遵循 `global-rules/testing-standard.md` 第五节与 `skills/orca-fanout/references/handtest-mac.md` 护栏：

1. **选机与空置核对**：
   - 设备对应：Mac `m3max` / `m4-pro` → `cindy-mac`；Windows `praise-playstation` → `cindy-windows`；Linux `SG-Cindy`（`cindy-sg-cindy` `:99`，或 `SG-Google` `praise-cloud-sg` `:1`）→ `cindy-linux`（Linux 经 `~/.claude/scripts/fleet/handtest-cindy-cloud.sh` 送测）。不在合盖或离线的笔记本上跑任务。
   - 操控前必须调用 `list_machines` 确认目标测试机 `idleSeconds >= 1800`（闲置 ≥ 1800 秒）且不是用户当前所在电脑。
   - 同一块屏幕一次只派一个手测；单次屏幕操作限时 15 分钟（超时直接结束被测程序）；不发起计费生成。
2. **装包归属与跨机路径（重要：Worker 不能调 `ghost_forge_install`）**：
   - **装包必须由测试机上的主会话（普通 Cindy 会话，不是 Orca Worker）执行**：Orca Worker 调用 `ghost_forge_install` 会被系统直接拒绝（`MUTATION_CANCELLED`，见 `skills/orca-fanout/references/handtest-mac.md`），且 `ghost_forge_install` 不支持 `device` 参数、只能在当前电脑的主会话调用。
   - **同机场景**（当前会话就在目标测试机上）：先由本主会话调用 `ghost_forge_pack({ dir: "<测试输出目录>", intent: "check" })` 做只读预检，再调用 `ghost_forge_install({ dir: "<测试输出目录的绝对路径>" })` 装成本地副本（`namespace: "local"`），记下回执里的 `instanceId` / `instance_id` 和版本号；装好后再派 `praise-handtest` 代测（或在同机完成第 4 步）。
   - **跨机场景**（当前会话不在目标测试机上）：先把测试输出目录（或 `.cindy` 包）拷到目标测试机的临时目录（如经 `scp` 或跨机送测工作目录，不覆盖主工作树），再经 `send_to_session` 在目标测试机新建或唤醒带 `project_path` 的主会话（路由 `praise-handtest`；Linux 走 `handtest-cindy-cloud.sh`），由该目标机主会话在本机执行 `ghost_forge_pack` 预检 + `ghost_forge_install`（或导入 `.cindy` 本地插件包）并继续完成第 4 步。
   - **跨机路由限制**：`m3max`、`m4-pro`、`praise-playstation`（`cindy-windows`）、`SG-Cindy`（`sg-cindy`）与 `SG-Google`（`praise-cloud-sg`）本机都有 `praise-handtest` 等智能路由（见 `sync/model-groups.routes.json`），向这些测试机跨机新建会话时直接传 `model_group` 即可。向 `m1-max`、`m2-air` 等未装该路由的设备跨机新建会话时，传 `model_group` 会建不起来，改按 `claude/rules-lib/orca-model-routing-detail.md` 第 6 条显式传第一个可用候选，或请用户在目标测试机本机新建会话。
3. **安装红线**：
   - **装前截权限清单**：首次安装弹出权限确认卡时，点确认前必须先截图保存权限清单。
   - **只装本 PR 这一个测试包**：用户「批准执行」与常设授权仅覆盖「为验收本 issue 装一次本 PR 对应的测试包」，只限那一个插件、那一个版本、那一次安装；装其他插件、迁移作品库、退出 Cindy 一律不做。
   - **没有批准执行授权的会话先问**：用户自己会话推进已开着的存量 PR（`thread-to-pr`）等不是「批准执行」派出、也不在 BUILD 看板常设授权范围的会话，装包和操控测试机前先取得用户当次确认。
   - **装完核对并存**：在插件列表确认正式版和测试版同时存在、显示名带「（测试 #<PR号>）」清晰区分、正式版版本未变。

---

## 第 4 步：按清单逐项截图并存界面结构

按 `global-rules/testing-standard.md`第五节复用有效动作读回。截图和结构必须同窗同态，读回缺图或缺树时补齐，状态或窗口改变则重新成对采集。截图或窗口变化使元素引用失效时取新树。对外只展示脱敏后的目标区域，不展示其他窗口、通知或个人信息。

1. **按清单走全状态**：对照任务 issue「界面与交互预期」中的**形态清单**（每个部件的每种样子）和**流程清单**（每条从真实入口走到结果的流程），在测试机上操作已安装的测试包，逐个走到目标状态（样式档覆盖所有受改动影响的界面状态）。要打开、关闭再打开插件独立页面时，按下文「代测打开插件独立页面」操作。
2. **成对保存截图与界面结构**：每个状态在同一时刻存两样文件：
   - 目标窗口 PNG 截图（如 `shots/<状态>.png`）；
   - 同一时刻的界面结构 JSON（如 `shots/<状态>.structure.json`），结构为 `{ "parts": [{ "name": "<部件名>", "x": <数>, "y": <数>, "width": <数>, "height": <数> }] }`，坐标等于截图像素除以 `structureScale`（macOS 辅助功能坐标为点，2 倍屏截图对应 `structureScale: 2`）。当前仓内无统一采集界面结构的专用脚本，代测会话按平台经电脑操控/辅助功能控件树或页面 DOM 边界采集清单关注部件的坐标并落盘；格式细则见 `skills/qa-hifi-demo/references/real-compare.md`。
3. **原始文件放演示目录外**：原始截图、结构 JSON 和比对清单统一放在 PR 演示目录之外（例如目标仓 `_tmp/real-check-pr<PR号>/`），不提交进 git，不复制进待发布的演示目录。
4. **隐私红线——只留插件区域**：比对清单里的裁剪区域 `crop` 只框插件自己的显示区域，**严禁框进 Cindy 侧栏、任务标题、伙伴头像、账号信息或系统通知**。比对工具只把裁剪后的像素和清单点名的部件名写入 `real/`，不复制原图也不写入输入路径。
5. **状态与宽高比对齐**：同一状态的确认稿帧图（演示页帧或用户确认的界面稿帧）和真机截图必须是同一页签、同一弹层、同一主题/语言、同样窗口宽高比（宽高比偏差须在 2% 以内，否则比对工具报退出码 2）。

---

## 第 5 步：三层比对与随 PR 演示发布对照页

1. **编写比对清单 JSON**（路径相对清单所在目录；完整字段见 `skills/qa-hifi-demo/references/real-compare.md`）：
   - 顶层可选 `title`、`similarityThreshold`（默认 `0.9`）、`pixelThreshold`（默认 `0.1`）、`structureScale`（默认 `1`，macOS 2 倍屏写 `2`）。
   - `states[]` 每条必填 `key`、`mock`（确认稿帧 PNG）、`real`（真机截图 PNG）、`structure`（界面结构 JSON）、`crop`（插件区域 `{ x, y, width, height }`）；按需填 `label`、`mockCrop`、`expect`（应出现的部件）、`absent`（不应出现的部件）、`positions`（部件中心在确认稿坐标里的预期位置及 `tolerance`）、`mask`（不比相似度的动态区域，总面积不得超过 25%，超限会以退出码 `2` 拦下）。
2. **准备 `<PR 演示目录>` 并运行三层比对工具**（仓内真源 `skills/qa-hifi-demo/scripts/real-compare.mjs`，已同步入口 `~/.claude/skills/qa-hifi-demo/scripts/real-compare.mjs`）：
   - **交互档**：复用本 PR 的 `qa-hifi-demo` 演示目录（如 `_tmp/<slug>-hifi/`，根目录已有 `index.html`）。
   - **样式档**（原本无交互 demo 目录时）：新建临时演示目录（如 `_tmp/pr-<PR号>-real/`，不提交进 git），**先在根目录放置入口 `index.html`**（可用极简跳转页跳到 `./real/index.html`，或放入样式档「改前 | 改后」静态对比页；`pr-demos.mjs add` 强制校验目录根存在 `index.html`，缺少会拒绝登记）。

   ```sh
   node ~/.claude/skills/qa-hifi-demo/scripts/real-compare.mjs --manifest <清单.json> --out <PR 演示目录>
   ```

   - 三层判法：① 部件有无（`expect` / `absent`）→ 缺件或多余判 `fail`；② 位置偏差（超 `tolerance`）→ 判 `fail`；③ 裁剪区域相似度（复用 `png-compare.mjs`）→ 低于 `similarityThreshold` 标 `review`（「请人看」），不判 `fail`。
   - 产物写入 `<PR 演示目录>/real/`：`real/index.html`（逐状态并排「确认稿 | 真机」和三层结果）、`real/result.json`（`tool: "qa-hifi-demo/real-compare"`，含 `summary` 与各状态 `status: pass|fail|review` 和 `layers.{presence,position,similarity}`）、`real/img/<状态>.mock.png` 与 `real/img/<状态>.real.png`。
   - 退出码判读：
     - `0`：没有判不过（`summary.fail === 0`），可能有「请人看」（看 `summary.review`）；
     - `1`：至少一个状态判不过（`status === "fail"`），**不得报通过、不得合并、不得带 fail 交接**，须回修代码后重走第 2–5 步；
     - `2`：清单或输入不合格，未生成产物（包括：字段或文件缺失、裁剪区宽高比偏差超 2%、`mask` 总面积超 25%、`--out` 是文件或 `real/` 是软链/文件、`real/` 已存在且不是本工具生成的），按输出 `problems` 修后重跑。
3. **随 PR 演示发布到总站**：
   - 登记进 PR demo 总站（`PraiseZhu/pr-demos`；`--task` 须为 1–14 字简短中文任务名，不含 `[` `]` `#` `丨`）：

     ```sh
     node "$HOME/AI-Agent/Claude/projects/Project PR Demos/bin/pr-demos.mjs" add \
       --demo <PR 演示目录> --task "<1-14字任务名>" --tier <style|interaction> --pr <PR号>
     ```

   - 按 `skills/qa-hifi-demo/SKILL.md`「P4 部署 + PR 附贴」第 2、3 步，通过 `xd-sites` 插件调用 `sites_publish_plan` 与 `sites_static_deploy` 发布，再运行 `node "$HOME/AI-Agent/Claude/projects/Project PR Demos/bin/pr-demos.mjs" check <owner/repo> <PR号>` 确认已上线。
   - 线上对照页与结果文件地址：
     - 对照页：`https://<demo-site-host>/demos/<owner>/<repo>/pr-<PR号>/real/index.html`
     - 结果文件：`https://<demo-site-host>/demos/<owner>/<repo>/pr-<PR号>/real/result.json`

---

## 第 6 步：结果写入 PR 正文与交接

按 `real/result.json` 中对应状态的 `status` 和 SC 原文标记分流写入 PR 正文「验收对照」与交接评论：

| 情况 | 判定与写法 |
|---|---|
| `real-compare.mjs` 退出码 `1`（任一状态 `fail`） | **不通过、不交接**。回修代码后重出测试包并重跑第 2–5 步，直到退出码 `0` |
| SC 标「证据：自动」（且原文不含「看画面」），对应状态全部 `status: "pass"` | **自动判通过**。写明「证据：自动（`real-compare.mjs` 退出码 0，`real/result.json` 对应状态全 pass）」并附**对照页地址**；BUILD 验收结果行填 `"evidence_kind": "auto"` 与非空 `"evidence_source"` |
| 任一对应状态为 `status: "review"`（「请人看」），**或** SC 标了「证据：看画面」（即使三层全 pass 也不得自动通过） | 「看画面」和三层比对「请人看」由 原生 Opus 5.5 与 Muse 独立代看同一组确认稿与真机并排图，双方逐图一致仍须人工确认，校准前不得自动通过。用户注明「我自己看」或涉及 paid 时保留人工手测。 缺答、读不到图或答非所问均算没验，有差异则按图号和位置退回。交接时并**附对照页地址（`.../real/index.html`、`.../real/result.json`）与脱敏后的 `test-pack.mjs` 输出 JSON**（至少保留 `name`、`package`、`sha256`，可带 `id`、`version` 与所在测试机名），供验收方（最终确认包脚本或人工核对）与用户直接取用 |
| 代测卡住未能完成（如 15 分钟限时到点、入口缺失、改编号后异常） | **标「人工手测」**。写明代测卡在哪、谁测、何时测、怎么测，并照旧附已产出的脱敏 **`test-pack.mjs` 输出 JSON**（含 `name`、`package`、`sha256`；若已有部分对照页一并附上） |

写法注意：
- **交接与 PR 正文禁写本机绝对路径**：写到 GitHub 的 PR 正文或交接评论里，`test-pack.mjs` 输出 JSON 中的 `package` / `dir` 严禁保留本机家目录或盘符绝对路径（`render-acceptance-handoff.mjs` 的 `LOCAL_PATH_RE` 会拦截这类路径）；先把家目录前缀替换为 `~/`（或相对目标仓路径）再贴出 JSON（如 `{"name":"...（测试 #123）","package":"~/.../xxx-test-0.1.0-pr123.abcdef1.cindy","sha256":"..."}`），并写明所在测试机设备名，确保既过交接自检又满足验收方后续取用 `name`、`package`、`sha256` 三个字段。
- **属于子 issue 而非总 issue 的未测项**：同样列进交接证据文件的 `result.not_verified`，附对照页地址与脱敏后的测试包 JSON。
- **用户自己会话推进已开着的存量 PR（`thread-to-pr`）**：无需发交接评论，直接向用户提供对照页地址（`.../real/index.html`、`.../real/result.json`）与脱敏后的 `test-pack.mjs` 输出 JSON（含 `name`、`package`、`sha256`）；按用户所在设备裁剪消息的具体格式由最终确认包流程定义，本文件不重复规定。

---

## 代测打开插件独立页面

适用：真机项要走「打开插件独立页面 → 看默认页 → 切换 → 关闭 → 再打开」，例如测「重新打开默认进哪页」「切走再切回」。只对 `ghost.json` 声明了 `mainView`（独立页面）的插件适用；只有 `panel` 没有 `mainView` 的插件没有下面的入口，按第 6 步「代测卡住」写。

**关页面不碰 Cindy 本身**（PraiseZhu/ai-workspace#368）：关插件页面、弹窗或独立窗口，只用插件自己的关闭按钮、独立窗口的关闭按钮或 Cmd+W；不在 Cindy 窗口按 Escape（会触发 Cindy「停止当前任务」，代测自己会停跑）。全程不退出、不重启 Cindy（含 Cmd+Q、关主窗口、用 kill 或 AppleScript 退出），超时也只关插件页面或结束插件自己起的进程。要「重新加载插件」时按下文关掉再打开独立窗口，或按「合并后卸载测试包」卸掉再重装；确实要重启 Cindy 才能测的，停手报派单方，由派单方取得用户当次授权（写明最多几次）后再做，见 `global-rules/testing-standard.md` 第五节第 3 条。

### 不用的入口

- **插件自带的打开工具**（例如只能「在当前任务右侧打开」的工具）：位置固定在任务右侧，也不能指定默认页，测不了「重新打开默认进哪页」。
- **右侧面板标签上的「在独立窗口中打开当前标签」**：关掉这个标签时子窗口一起关闭，之后侧栏和插件页都没有重新打开它的入口。
- **右侧「添加面板」菜单**：同名插件在里面分不清是测试版还是正式版。

### 固定入口：左侧导航的插件入口

声明了 `mainView` 的插件可以在左侧导航加一个入口。入口的右键菜单有「在页面中打开」「在侧边栏中打开」「在独立窗口中打开」，Cindy 记过这个插件的打开位置时还有「恢复默认位置」。代测一律用这个右键菜单。

1. **选中测试版并加入口**（装好测试包后只做一次）：
   1. 左侧导航点「插件」，在已安装列表里选中显示名带「（测试 #<PR号>）」的那一项。正式版和组织版的名字不带这个后缀，不点、不改它们。名字分不清时，以第 2 步 `test-pack.mjs` 输出 JSON 里的 `name` 为准。
   2. 在详情页「配置」下找到「导航入口」一栏，看它右边的开关（读屏名「显示在左侧导航」）：已经是开启（蓝色）就不动，关着就点开。
   3. 左侧导航出现名为「<独立页面标题>（测试 #<PR号>）」的入口。入口必须在最外层才能右键：它收在「更多」里时，在「更多」弹层里右键只会弹出任务列表的菜单；先点「更多 → 自定义」，勾选这个入口，点「完成」，让它出现在最外层。
2. **打开**：右键这个入口，点「在独立窗口中打开」。不用左键单击：单击按上次记住的位置打开，可能是侧栏，也可能是页面。
3. **固定窗口尺寸**：独立窗口默认 520×760（点），但 Cindy 会记住上次的尺寸，打开时常常不是这个大小（实测首次打开为 969×1239）。每次打开后、截图前，先用 `list_windows` 找到这个窗口，再用电脑操控的 `set_window_frame` 设成宽 520、高 760，位置不变；返回 `status: confirmed` 才算设好。同一 PR 的所有截图用同一尺寸，第 4 步比对时宽高比才对得上。
4. **截图与切换**：按第 4 步只截独立窗口里插件自己的区域。插件里的页签和切换用电脑操控的 `click` 点插件内的页签。插件刚打开时可能弹出自己的临时提示（例如测试版说明数据在另一座作品库），等提示消失再截默认页。
5. **关闭**：点独立窗口左上角的关闭按钮（红色圆点）。关掉后左侧导航的入口还在。
6. **再打开**：重复第 2、3 步（右键入口 →「在独立窗口中打开」→ 设尺寸），再截默认页。
7. **回到初始状态**：
   - 窗口位置：右键入口点「恢复默认位置」（菜单里有才点；点后没有提示）。它清掉 Cindy 记住的打开位置，下次左键单击回到插件默认的打开方式。
   - 插件自己记住的内容（例如上次停在哪个页签）：Cindy 不提供清空入口。要从「第一次打开」重测时，按「合并后卸载测试包」卸掉测试版（卸载会清掉它的私有状态），再按第 3 步重装同一个测试包。
   - 确认已回到初始状态：测试版的独立窗口已关闭；插件列表里正式版仍在、版本没变。

一轮「打开 → 截默认页 → 切到另一个页签 → 切回 → 关闭 → 再打开 → 截默认页」7 步都要有截图，整轮放在同一个 15 分钟的手测里完成。

这套做法 2026-12-16 在 m3max 上用一个测试包实测走通：7 步 8 分 44 秒，关闭再打开后入口仍在。

入口失效（左侧导航加不出入口、右键菜单没有「在独立窗口中打开」、关掉窗口后入口消失）时：停止代测，按第 6 步「代测卡住」写，把这一项交给用户补看；同时在 Cindy 公开仓提需求（只写现象和期望，不写个人路径、设备编号和私有仓名），登记到总 issue 的「关联项」。

---

## 合并后卸载测试包

PR 合并或关闭、且确认不再需要真机补看后，清理测试机上安装的测试版：

- **谁来卸载**：总 issue 模式由 lead 在收工前（或确认不再需要补看后）触发卸载；direct 模式由执行会话自己在收尾阶段卸载；用户自己会话推进已开着的存量 PR（`thread-to-pr`）由本会话在 `pr.md` 第 6 节第 4 条结束跟进时卸载；用户也可自行在插件详情页卸载。
- **Agent 卸载**：调用 `ghost_plugin_uninstall({ ghost_id: "<编号>-test", namespace: "local" })`（安装回执里有 `instance_id` / `instanceId` 时优先传该值；跨机测试时显式传目标测试机的 `device` 参数，或在目标测试机会话中调用）；Cindy 弹出确认窗时请用户确认。
- **用户卸载**：在 Cindy 插件详情页卸载显示名带「（测试 #<PR号>）」的版本。
- **红线**：只卸载编号带 `-test` 的测试版，**严禁卸载或改动正式版 / 组织版**。卸完核对插件列表，确认正式版仍在且版本未变。
