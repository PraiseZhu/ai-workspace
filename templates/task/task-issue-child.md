<!-- 子 issue 模板（task-issue/v1，2026-11-29 改成人读顺序）。标题「[子N/M] <一句话>」，标签「子issue」；独立 issue 把首行换成「> 独立 issue · …」。五个检查标题（目标、范围、不做、依赖、验收标准）不改名、不删；其余段没有内容写「无」。填好的样子见 examples/task-issue-example.md。
填写要点：执行类型写 界面 / 逻辑 / 混合，用 approve-exec 的 `batch.mjs classify` 判；目标仓规定阶段集成分支的（如老 Mivo 仓 `xindong/mivo-canvas-plugin`），首行写「PR 指向 integration/<阶段>」；新 Mivo 仓 `xindong/cindy-mivo-plugin` 的子 PR 默认各自直接指向 main；只有多人协作同一功能、需要先在独立分支整合完善时，才可选阶段集成分支 `integration/issue-<总 issue 号>`，此时首行写「PR 指向 integration/issue-<总 issue 号>」，最后用 1 个阶段 PR 把集成分支合进 main，不按子 PR 数量强制启用（2026-12-12 maintainer-a 决定，xindong/cindy-mivo-plugin#166）。独立 issue 在首行下写「优先级」一行（四档 P0 马上做 / P1 本周 / P2 排期 / P3 最后做（也会自动开工），依据不够写 P2，见 global-rules/task-issue-detail.md 第 1、10 条）；子 issue 删掉这一行，优先级跟总 issue 走。「范围」每个 - 行都要有反引号包住的路径或 glob，不进 PR diff 的改动写成编号列表（1.）；引用了被改模块、要调夹具的既有测试也列进来（用 `git grep -l <模块名>` 找全，只调夹具，不删断言）；做检查脚本类任务，把要做的检查全部列出来。性能、提速类任务在「原因」里加一行「收益依据」，数要来自正式版用户的库或数据。验收标准每条写到能判对错，由 lead 合并子 PR 后勾选验证过的项。真机层（cindy-mac / cindy-windows / cindy-linux）的 SC 在验证层后接「，证据：自动（<来源>）」或「，证据：看画面」：判据能由程序或测试 Worker 按写明条件判对错的（退出码、字段值、计数、日志行、界面元素是否出现及其文字）写「自动」并写出证据来源（同步管家报告、送测脚本的命令与退出码、local-review 的 e2e 证据等），验收方按证据判、不找用户（但界面档真机项按 global-rules/real-device-check.md 三层比对，结果有「请人看」的仍留给用户确认）；要人眼判断外观、观感、是否符合设计稿的写「看画面」，留给用户确认。判据见 global-rules/testing-standard.md 第二节。样式或交互档的 issue 在「界面与交互预期」后写「界面稿」段（当前版本和链接、请确认要点、历史版本），用户确认最新版前不派单；不涉及档写「不涉及」，规则见 global-rules/task-issue-detail.md 第 4 条。「真实环境」段写在「验收标准」前：碰到外部服务（模型接口、GitHub、第三方服务）、Windows 专有行为或线上已部署服务状态算「涉及」，须在「验收标准」至少写 1 条真实环境 SC（验证层为 cindy-mac / cindy-windows / cindy-linux / paid / github-live 之一；涉及 Windows 必须有 cindy-windows）；不碰写「不涉及：<原因>」；2026-12-18T00:00:00+08:00 前创建的旧 issue 不要求，规则见 global-rules/task-issue-detail.md 第 15 条。 -->
> 子 issue · 总 issue <owner/repo>#<号> · 并行组 <A> · 执行类型 <界面 / 逻辑 / 混合> · 对应 1 个 PR（PR 指向 main）

优先级：P<0-3>（依据：<…>）<!-- 只有独立 issue 写这一行；子 issue 删掉 -->

## 目标

<用户现在遇到什么问题，一两句。>

<这个 PR 合入后，用户或系统能做到什么。>

## 原因

<为什么现在做、后面谁依赖它。执行中遇到本 issue 没写到的选择，按这里的意图选。>

现场证据：<报错原文、截图、对应代码 `文件:行`；没有写「无」。>

## 范围（可改）

- `<文件路径或 glob>`：<改什么>
- `<测试文件 glob，如 tests/**/*.test.mjs>`：相关测试

## 不做

- <明确不碰的东西；属于别的子 issue 的写上编号。>

## 依赖

<无，随时可开工 / 等 #X 合进 main 再开工（要用它新写的 …） / 与 #X 并行开发，#X 先合（只是上线有先后）>

## 界面与交互预期

<!-- 写 issue 的一方开工前定好这一段：执行方照单交付，验收方逐项对照。第一行行首只写档位（make-pr-body.sh 照抄这一行）。做完发现档位不对，先改这里，再改 PR。规则见 rules-lib/pr-discipline.md「PR 按三档附界面证据」。 -->
<档位，三选一：不涉及：<原因> / 样式 / 交互>

三问（任一「是」就是交互档；都「否」是样式档；拿不准按交互档）：1. 有没有部件多了、少了，或换了一种样子（选中、禁用、隐藏、出错、加载中、空白等）？<是 / 否> 2. 有没有从一个界面进到另一个界面再回来（面板、弹窗、子页、返回）？<是 / 否> 3. 用户要连续操作几步才能看到改动结果？<是 / 否>

- 形态清单：<交互档：每个部件要出现的每种样子，一行一个，例「保存按钮：可点 / 禁用 / 保存中」。样式档：要截图对比的位置。不涉及：无>
- 流程清单：<交互档：每条流程从真实入口走到结束，一行一条，例「打开素材库 → 选筛选 → 关掉再开 → 仍是原筛选」。其他档：无>

## 界面稿

<!-- 样式或交互档必填；不涉及档只写一行「不涉及」。样式档出一页静态 HTML，交互档出可交互 demo，都用演示站的 `pr-demos.mjs add --issue <owner/repo#号>` 存成新一版，不覆盖旧版；截图不进演示站。用户在 issue 评论首行回「确认 v<N>」（N 等于下面的当前版本）才算确认，确认后在「待定问题」记「已定 YYYY-MM-DD：确认界面稿 v<N>（评论链接）」。改稿后当前版本加 1，旧版挪进「历史版本」，要重新确认。规则见 global-rules/task-issue-detail.md 第 4 条。 -->
当前版本：v<N> · https://<demo-site-host>/#/<owner>/<repo>/issue-<号>/v<N>
请确认：
- <要点，1–5 条>
历史版本：<无 / v<M> <链接>（<一句话改了什么>）>

## 绝不能发生的事

<!-- 「目标」或「范围」提到存档、同步、删除、迁移、写锁（persist / sync / delete / migrat）时必填，至少 1 条，check-pr-issue.sh 会查；不涉及就删掉整段。每条写一种出了错也绝不能留下的结果，验收时逐条找证据。 -->
- <例：读取失败时，绝不能把画布当成空的存回去>

## 真实环境

<!-- 2026-12-18T00:00:00+08:00 起必填。碰到外部服务（模型接口、GitHub、第三方服务）、Windows 专有行为或线上已部署服务状态算「涉及」，须在「验收标准」至少写 1 条真实环境 SC（验证层为 cindy-mac / cindy-windows / cindy-linux / paid / github-live 之一；涉及 Windows 必须有 cindy-windows）；不碰写「不涉及：<原因>」。规则见 global-rules/task-issue-detail.md 第 15 条。 -->
<二选一：涉及：<外部服务 / Windows / 线上状态，可多选>（<一句话说明>） / 不涉及：<原因>>

## 验收标准

- [ ] SC1 <用户场景：在哪里做什么，看到什么结果；写清数值或边界>。验证：<static / unit / contract / browser-fixture / cindy-mac / cindy-windows / cindy-linux / paid / github-live>（测试点：<哪个接口或入口>）
- [ ] SC2 <真机层的项：…>。验证：<cindy-mac / cindy-windows / cindy-linux>，证据：<自动（<来源，如同步管家 last_sync_report.json、送测脚本命令与退出码>） / 看画面>（测试点：<…>）
- [ ] SC3 <…>。验证：<…>（测试点：<…>）
- [ ] SCn 目标仓测试与 CI 全绿。验证：static

## 参考

- `<文件路径>` <章节或条款>：<开工前要读它的原因>

## 待定问题

<无 / - <还没定的决定>。开工后一次问用户一个；定了在这一行写「已定 YYYY-MM-DD：结论」。>
