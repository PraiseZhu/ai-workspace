# 界面档真机项交付与验收流程

> 适用对象：批准执行的执行会话与 lead（总 issue 模式、direct 独立 issue 模式），以及用户自己会话推进 PR（`thread-to-pr`）。与 `global-rules/testing-standard.md` 配套使用。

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
- **批准执行（总 issue 模式）**：执行会话在提审（叫 lead 验收）前优先跑完第 2–5 步，把测试包路径与对照页地址写入 PR 正文；提审前未完成的真机项，由 lead 在交接给 BUILD 前按本流程补齐再交接。
- **批准执行（direct 独立 issue 模式）**：执行会话在交接给 BUILD 前自己完成第 2–6 步。
- **用户自己会话推进 PR（`thread-to-pr`）**：在 PR 准备/跟进阶段完成第 2–6 步，把测试包与对照页交给用户确认。

---

## 第 2 步：出测试包

先按目标仓自己的打包流程构建出插件目录（目录内含 `ghost.json`；不改目标仓打包脚本或 CI），再运行测试包工具（仓内真源 `skills/qa-hifi-demo/scripts/test-pack.mjs`，已同步入口 `~/.claude/skills/qa-hifi-demo/scripts/test-pack.mjs`；完整字段与退出码见 `skills/qa-hifi-demo/references/test-pack.md`）：

```sh
node ~/.claude/skills/qa-hifi-demo/scripts/test-pack.mjs <插件构建目录> --pr <PR号> --sha <提交> [--out <输出父目录>]
```

- 参数：`--pr` 填正整数 PR 号；`--sha` 填被测提交号（7–40 位十六进制）；`--out` 可选，缺省落在插件构建目录旁的 `test-pack-pr<PR号>/`（不得落在输入目录内，也不得放进待提交的 git 目录或 PR 演示目录）。
- 测试身份：工具只读复制输入目录，将 `id` 改为 `<原编号>-test`、`command` 改为 `<原命令>-test`、`name` 与 `panel.title` / `mainView.title` / `taskView.title`（及对应 locale 字段）加「（测试 #<PR号>）」后缀、`version` 改为 `<原版本>-pr<PR号>.<7位sha>`，去掉 `githubRelease` 且不带 `cindy-signatures.json`，保证测试版和正式版 / 组织版并存、在列表里一眼可分。
- 产物：
  - `<out>/<编号>-test-<新版本>/`：独立测试身份的插件目录；
  - `<out>/<编号>-test-<新版本>.cindy`：同一份内容打成的可安装包；
  - stdout 输出一行 JSON，包含 `id`、`name`、`version`、`command`、`dir`、`package`、`sha256` 等字段。记下这些值，供后续安装、交接与卸载使用。
- 退出码：`0` 成功；`2` 参数或输入不合格（未写入任何文件，按报错修后重跑）；`1` 运行错误（已清理半成品）。
- **改编号后插件不能用时**：如果插件内部写死了原编号导致改名后打不开或异常，不改目标仓打包脚本凑合；留存实测截图与报错交给 lead，按总 issue 决策在目标仓另开关联项等维护者确认。

---

## 第 3 步：安装到测试机

按验收层选有所需数据的测试机，遵循 `global-rules/testing-standard.md` 第五节护栏：

1. **选机与空置核对**：
   - 设备对应：Mac `m3max` / `m4-pro` → `cindy-mac`；Windows `praise-playstation` → `cindy-windows`；Linux `cindy-cloud` `:99` → `cindy-linux`（Linux 经 `~/.claude/scripts/fleet/handtest-cindy-cloud.sh` 送测）。不在合盖或离线的笔记本上跑任务。
   - 派 `praise-handtest` 代测。操控前必须调用 `list_machines` 确认目标测试机 `idleSeconds >= 1800`（闲置 ≥ 1800 秒）且不是用户当前所在电脑。
   - 同一块屏幕一次只派一个手测；单次屏幕操作限时 15 分钟（超时直接结束被测程序）；不发起计费生成。
2. **预检与安装**：
   - 安装前可先调用 `ghost_forge_pack({ dir: "<测试输出目录>", intent: "check" })` 做只读预检。
   - 推荐在测试机 Cindy 会话中调用 `ghost_forge_install({ dir: "<测试输出目录的绝对路径>" })` 装成本地副本（`namespace: "local"`），记下回执里的 `instanceId` / `instance_id` 和版本号；备选方式是把 `.cindy` 包拷到测试机后在 Cindy 里导入本地插件包。
3. **安装红线**：
   - **装前截权限清单**：首次安装弹出权限确认卡时，点确认前必须先截图保存权限清单。
   - **只装本 PR 这一个测试包**：用户「批准执行」与常设授权仅覆盖「为验收本 issue 装一次本 PR 对应的测试包」，只限那一个插件、那一个版本、那一次安装；装其他插件、迁移作品库、退出 Cindy 一律不做。
   - **装完核对并存**：在插件列表确认正式版和测试版同时存在、显示名带「（测试 #<PR号>）」清晰区分、正式版版本未变。

---

## 第 4 步：按清单逐项截图并存界面结构

1. **按清单走全状态**：对照任务 issue「界面与交互预期」中的**形态清单**（每个部件的每种样子）和**流程清单**（每条从真实入口走到结果的流程），在测试机上操作已安装的测试包，逐个走到目标状态（样式档覆盖所有受改动影响的界面状态）。
2. **成对保存截图与界面结构**：每个状态在同一时刻存两样文件：
   - 整屏或窗口 PNG 截图（如 `shots/<状态>.png`）；
   - 同一时刻的界面结构 JSON（如 `shots/<状态>.structure.json`），结构为 `{ "parts": [{ "name": "<部件名>", "x": <数>, "y": <数>, "width": <数>, "height": <数> }] }`，坐标等于截图像素除以 `structureScale`（macOS 辅助功能坐标为点，2 倍屏截图对应 `structureScale: 2`）。格式细则见 `skills/qa-hifi-demo/references/real-compare.md`。
3. **原始文件放演示目录外**：原始截图、结构 JSON 和比对清单统一放在 PR 演示目录之外（例如目标仓 `_tmp/real-check-pr<PR号>/`），不提交进 git，不复制进待发布的演示目录。
4. **隐私红线——只留插件区域**：比对清单里的裁剪区域 `crop` 只框插件自己的显示区域，**严禁框进 Cindy 侧栏、任务标题、伙伴头像、账号信息或系统通知**。比对工具只把裁剪后的像素和清单点名的部件名写入 `real/`，不复制原图也不写入输入路径。
5. **状态与宽高比对齐**：同一状态的确认稿帧图（演示页帧或用户确认的界面稿帧）和真机截图必须是同一页签、同一弹层、同一主题/语言、同样窗口宽高比（宽高比偏差须在 2% 以内，否则比对工具报退出码 2）。

---

## 第 5 步：三层比对与随 PR 演示发布对照页

1. **编写比对清单 JSON**（路径相对清单所在目录；完整字段见 `skills/qa-hifi-demo/references/real-compare.md`）：
   - 顶层可选 `title`、`similarityThreshold`（默认 `0.9`）、`pixelThreshold`（默认 `0.1`）、`structureScale`（默认 `1`，macOS 2 倍屏写 `2`）。
   - `states[]` 每条必填 `key`、`mock`（确认稿帧 PNG）、`real`（真机截图 PNG）、`structure`（界面结构 JSON）、`crop`（插件区域 `{ x, y, width, height }`）；按需填 `label`、`mockCrop`、`expect`（应出现的部件）、`absent`（不应出现的部件）、`positions`（部件中心在确认稿坐标里的预期位置及 `tolerance`）、`mask`（不比相似度的动态区域，总面积不得超过 25%）。
2. **运行三层比对工具**（仓内真源 `skills/qa-hifi-demo/scripts/real-compare.mjs`，已同步入口 `~/.claude/skills/qa-hifi-demo/scripts/real-compare.mjs`）：

   ```sh
   node ~/.claude/skills/qa-hifi-demo/scripts/real-compare.mjs --manifest <清单.json> --out <PR 演示目录>
   ```

   - `<PR 演示目录>`：交互档复用本 PR 的 `qa-hifi-demo` 演示目录（如 `_tmp/<slug>-hifi/`）；样式档若原本无交互 demo 目录，新建临时演示目录（如 `_tmp/pr-<PR号>-real/`，不提交进 git）。
   - 三层判法：① 部件有无（`expect` / `absent`）→ 缺件或多余判 `fail`；② 位置偏差（超 `tolerance`）→ 判 `fail`；③ 裁剪区域相似度（复用 `png-compare.mjs`）→ 低于 `similarityThreshold` 标 `review`（「请人看」），不判 `fail`。
   - 产物写入 `<PR 演示目录>/real/`：`real/index.html`（逐状态并排「确认稿 | 真机」和三层结果）、`real/result.json`（`tool: "qa-hifi-demo/real-compare"`，含 `summary` 与各状态 `status: pass|fail|review` 和 `layers.{presence,position,similarity}`）、`real/img/<状态>.mock.png` 与 `real/img/<状态>.real.png`。
   - 退出码判读：
     - `0`：没有判不过（`summary.fail === 0`），可能有「请人看」（看 `summary.review`）；
     - `1`：至少一个状态判不过（`status === "fail"`），**不得报通过或带 fail 交接**，须回修代码后重走第 2–5 步；
     - `2`：清单或输入有错（看输出 `problems`），未生成产物，修清单后重跑。
3. **随 PR 演示发布到总站**：
   - 登记进 PR demo 总站（`PraiseZhu/pr-demos`）：

     ```sh
     node "$HOME/AI-Agent/Claude/projects/Project PR Demos/bin/pr-demos.mjs" add \
       --demo <PR 演示目录> --task "<任务名>" --tier <style|interaction> --pr <PR号>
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
| 任一对应状态为 `status: "review"`（「请人看」），**或** SC 标了「证据：看画面」（即使三层全 pass 也不得自动通过） | **标「人工手测」**。在 PR 正文「未执行的验证」和交接评论写明谁测、何时测、怎么测，并**附对照页地址（`.../real/index.html`、`.../real/result.json`）与脱敏后的 `test-pack.mjs` 输出 JSON**（至少保留 `name`、`package`、`sha256`，可带 `id`、`version` 与所在测试机名），供验收方直接传给最终确认包工具（`--pack`、`--real`）或由用户确认 |
| 代测卡住未能完成（如 15 分钟限时到点、入口缺失、改编号后异常） | **标「人工手测」**。写明代测卡在哪、谁测、何时测、怎么测，并照旧附已产出的脱敏 **`test-pack.mjs` 输出 JSON**（含 `name`、`package`、`sha256`；若已有部分对照页一并附上） |

写法注意：
- **交接与 PR 正文禁写本机绝对路径**：写到 GitHub 的 PR 正文或交接评论里，`test-pack.mjs` 输出 JSON 中的 `package` / `dir` 严禁保留本机家目录或盘符绝对路径（`render-acceptance-handoff.mjs` 的 `LOCAL_PATH_RE` 会拦截这类路径）；先把家目录前缀替换为 `~/`（或相对目标仓路径）再贴出 JSON（如 `{"name":"...（测试 #123）","package":"~/.../xxx-test-0.1.0-pr123.abcdef1.cindy","sha256":"..."}`），并写明所在测试机设备名，确保既过交接自检又满足最终确认包 `--pack` 所需的 `name`、`package`、`sha256` 字段。
- **属于子 issue 而非总 issue 的未测项**：同样列进交接证据文件的 `result.not_verified`，附对照页地址与测试包路径。
- **用户自己会话推进 PR（`thread-to-pr`）**：无需发交接评论，把对照页地址与测试包信息（含 `.cindy` 路径和 `sha256`）直接交给用户确认；具体按设备发消息的格式由最终确认包工具定义，本文件不重复规定。

---

## 合并后卸载测试包

PR 合并或关闭、且确认不再需要真机补看后，清理测试机上安装的测试版：

- **Agent 卸载**：在安装过测试包的测试机上调用 `ghost_plugin_uninstall({ ghost_id: "<编号>-test", namespace: "local" })`（安装回执里有 `instance_id` / `instanceId` 时优先传该值）；Cindy 弹出确认窗时请用户确认。
- **用户卸载**：在 Cindy 插件详情页卸载显示名带「（测试 #<PR号>）」的版本。
- **红线**：只卸载编号带 `-test` 的测试版，**严禁卸载或改动正式版 / 组织版**。卸完核对插件列表，确认正式版仍在且版本未变。
