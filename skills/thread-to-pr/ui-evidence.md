# 界面证据：三档

改完代码、做验证之前读本文件。判定结果和理由写进 `.pr-prep/ui-evidence.md`，汇报里一句话说明是哪一档、为什么。

## 判定

看 diff 和需求，按顺序判：

1. 用户看不到、也操作不到任何变化 → **不涉及**。PR 模板界面一节第一行写「不涉及」，再用一句话说明为什么看不出变化。
2. 否则问三个问题，**任一为是**就是**交互**（`interaction`），三个都否才是**样式**（`style`）：
   1. 有没有部件出现、消失，或换了样子（选中、禁用、隐藏、出错、加载中、空状态等）？
   2. 用户要不要进到另一层界面再回来（面板、弹窗、子页面、返回）？
   3. 用户要不要连着做几步才看得到结果？
3. 拿不准 → 按交互。

| 档位 | 证据 |
|---|---|
| 不涉及 | 「不涉及：<原因>」 |
| 样式（只改静态外观：颜色、间距、字号、图标、文案、固定布局） | 「改前 \| 改后」并排截图 |
| 交互（三问任一为是） | 改前/改后对比截图 **+** 完整流程 demo |

例子（xindong/mivo-canvas-plugin）：
- 样式：#3012——只看静态画面就能对比出改动，贴截图。
- 交互：#3065、#3059——有部件换样子或要连做几步，要 demo。
- 反例：#3087 的旧 demo 是「测试台式」——在产品画面里摆一排 demo 自己加的测试按钮直接切状态，文案不在产品源码里，用户在真实产品里不是这样走的。这样的 demo 不合格，要按下面的标准重做。

任务 issue 的「界面与交互预期」一节写着档位、**形态清单**（每个部件的每种样子）和**流程清单**（每条流程从入口到结果）。issue 里有就照着做；没写或判得不对，按上面三问重新判，把档位和两张清单补回 issue，再往下做。

## 对照确认稿（两档都要）

样式或交互档的 issue 开工前出过界面稿、用户确认过某一版（issue「界面稿」段和「确认 v<N>」评论，做法见 `spec` 第 2 节）。PR 正文界面证据段开头写：

`对照确认稿：v<N>（<该版链接>）`

`v<N>` 取用户确认的那一版（看「确认 v<N>」评论和决策表那一行），不一定是最新版。下一行写「与稿不同：」，逐条列出实现和稿子不一样的地方和原因；完全一致写「与稿不同：无」。样式档拿「改前 \| 改后」截图里的改后图对照稿子，交互档拿本 PR 的 demo 对照稿子。issue 没有界面稿（机制上线前建的 issue）写「对照确认稿：无（issue 没有界面稿）」；有稿但用户还没确认写「对照确认稿：未确认（最新 v<N> 链接）」，并在汇报里说明。

样式档例子：

```
对照确认稿：v2（https://<demo-site-host>/#/PraiseZhu/example-app/issue-12/v2）
与稿不同：
- 设置页标题字号稿上是 18px，实现用 17px：仓库字号表没有 18px，取最近的 `--font-size-lg`。
（下面是改前 | 改后并排截图）
```

交互档例子：

```
对照确认稿：v3（https://<demo-site-host>/#/PraiseZhu/example-app/issue-34/v3）
与稿不同：
- 稿上删除后直接消失，实现多了 5 秒「撤销」提示：PR 评审时用户补的要求（评论链接）。
（下面是改前 | 改后并排截图，截图下附本 PR 的 demo 页 https://<demo-site-host>/#/PraiseZhu/example-app/pr-56）
```

交互档的 demo 页还会自动显示「对照确认稿 v<N>」并链到那一版：`pr-demos.mjs add` 读 PR 关闭的 issue，取最新一条有效确认。演示站靠 PR 正文的 `Closes <owner>/<repo>#<号>` 认出 issue，目标仓不随合并关 issue、正文没写这一行时 demo 页不显示，以 PR 正文「对照确认稿」那一行为准。用户确认晚于登记时重跑一次 `add` 补上。

## 对比截图（两档都要）

按仓库文件的截图命令出图，改前、改后成对。合格标准：
- 每个改到的界面都有一对图：改前取 `origin/main`（或截图命令的对比模式），改后取本分支；同一对图用同样的主题、语言、平台和窗口尺寸。
- 浅色、深色和仓库要求的全部语言都有图；每张图注明平台（桌面 / iOS / Android）。
- 截图先存 `.pr-prep/evidence/`；需要上传到 GitHub 的命令（如 cindy 的 `pnpm ui:check:publish`）放到进入提交段（`pr.md`）开 PR 时再跑。
- **放哪**：对比截图直接贴进 PR 正文的界面证据段，改前 | 改后并排，不进 demo 总站；总站只放交互档的 demo，和带真机层验收项的界面档 PR 的「确认稿 | 真机」对照页（见 `global-rules/real-device-check.md` 第 5 步）。交互档的对比截图同样贴在 PR 正文里，demo 链接附在截图下面。

## 流程 demo（只交互档要）

判为交互档就主动调用 `qa-hifi-demo` skill，不等用户说「qa 测试」，按它的 P0–P4 做。demo 目录先放在 worktree 的 `_tmp/<slug>-hifi/`，`init.mjs` 带 `--tier interaction`。合格标准：
- **先读两张清单**：开工先按 qa-hifi-demo 的 P0.5，读 issue「界面与交互预期」里的形态清单和流程清单，抄进 `spec.json`（`meta.forms` + `forms`、`meta.scope` + `flows`）；issue 没写就按 diff 推出来，先写回 issue 再抄。流程清单里每一条用户看得见的变化，对应一串从正常入口开始的操作（入口 → 步骤 → 组件状态 → 动效 → 异常分支 → 结束）和一个看得见的结果；只覆盖本 PR 改到的分支。要演到用户说的那个结果为止，例：「筛选菜单记住选择」必须演到「关掉再打开，选择还在」。
- **照真实界面做**：产品画面里只放产品真有的样式、部件和文案（从产品源码提取，带出处）；每条流程从产品里真实的入口点起，在画面旁边或里面摆一排测试按钮不算；版本、开关、冷启动、面板宽度这类环境条件放在产品画面外的顶栏（标 `data-qa-env`）；每个部件的每种样子单独一页。
- **演全**：`verify.mjs` 全量跑（不能是 partial），阻断门全过；门 G 证明形态清单每种样子都演到、流程清单每一条都能从真实入口点到结果，状态面板直跳不算。门 G 红了会在终端和 report.json 里写明缺哪一项、期望什么、实际是什么，照着补。有像素基准时 `pixel-compare.mjs` 无未裁决警告。
- **组件样式**：文案、颜色、尺寸由 `extract.mjs` 从产品源码提取，不手抄。
- **适配**：矩阵覆盖浅色和深色、仓库要求的全部语言、涉及的平台；有拉伸适配的要能拖。
- **PR 写的和 demo 演的一致**：`node <qa-hifi-demo>/scripts/flows.mjs --demo <demo 目录>` 打印「用户能看到的变化」，原样放进 PR 正文界面一节的开头；附贴块里的「演示了这几条流程」出自同一份清单。
- 手机端 RN 组件不能用组件模式，按 qa-hifi-demo 的说明用经典模式。

### 存进 PR demo 总站

demo 存进 PR demo 总站（`PraiseZhu/pr-demos`，站点 `pr-demos`，内网、无需登录）。存放位置和地址全自动，只用总站的一个命令：

1. 在 PR 的 worktree 里跑（自动识别目标仓和 PR 号）：
   `node "$HOME/AI-Agent/Claude/projects/Project PR Demos/bin/pr-demos.mjs" add --demo <demo 目录> --task "<任务名>" --tier interaction [--pr <号>] [--repo <owner/repo>] [--draft]`
   准备阶段还没有 PR，加 `--draft` 存成草稿（`--draft` 与 `--pr` 不能同时给）；提交段开出 PR 后不带 `--draft` 再跑一次，自动转正。cindy 这类从 fork 推、PR 开在上游的，加 `--repo makecindy/cindy`；给了 `--repo` 却查不到 PR 会报错、不写入，所以准备阶段要同时带 `--draft`。它会打印下一步的 XD Sites 发布参数和本 PR 的 demo 页地址。
   整站发布目录默认生成到「当前仓库根/_tmp/pr-demos-site/」，并打印可直接填的 `proposed.dir`（通常 `_tmp/pr-demos-site`）。XD Sites 只收相对会话工作目录的发布目录，不收绝对路径或 `..`；会话工作目录不是这个仓库时，加 `--out <会话工作目录里的目录>`。`--out` 按真实路径判断，不能指出当前工作目录，也不能指到非空且没有 `.pr-demos-site` 标记的目录（用新目录或之前生成过的发布目录）。
2. 发布：xd-sites 的 `sites_publish_plan`（`intent: update_existing`，`name: pr-demos`，`publishNow: true`，`proposed: { dir: "<add 打印的 proposed.dir>" }`）→ 输出返回的 `summaryMarkdown` → 按 `execution.steps` 调 `sites_static_deploy`，ghost_call 顶层 `dir` 传发布目录的绝对路径。配置不变时是 `direct_ready`，直接部署；计划要求确认时，把摘要和确认卡发给用户，等确认。计划 30 分钟过期，过期就重新规划。
3. 确认已上线：`node "$HOME/AI-Agent/Claude/projects/Project PR Demos/bin/pr-demos.mjs" check <owner/repo> <号>`，通过才把地址写进汇报或 PR。
4. 地址：本 PR 自己的 demo 页 `https://<demo-site-host>/#/<owner>/<repo>/pr-<号>`，不是总站首页。准备阶段（草稿）用 `add` 打印的草稿地址。

### 提交段放进 PR

- demo 目录移到目标仓 `docs/design-previews/<slug>/`，跟本次提交一起提交。单个文件大于 1MB 会被本机 pre-commit 拦下，demo 里的大图先压缩（或转 webp）到 1MB 以内。
- PR 开出后按上面第 1–3 步再跑一次 `add`（不带 `--draft`，草稿转正）、发布、`check`。
- 用 qa-hifi-demo 的 `pr-block.mjs --url <本 PR 的 demo 页>` 生成附贴块，贴进 PR 正文的界面一节（cindy：「UI 变化」；Mivo：「效果展示」），放在改前 | 改后并排的对比截图下面。附贴块先写大白话：「点这里体验」+ 演示了哪几条流程，技术检查结果在折叠区里；第一行写明「HTML 模拟，非实机截图」。issue 要求实机截图的，另附实机截图，demo 不能代替。
- 本机模式用户说「开 pr」，或 BUILD 分派执行会话开 PR，均算作 qa-hifi-demo 要的定稿确认和贴进 PR 的确认。
