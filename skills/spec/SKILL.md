---
name: spec
description: 触发词“spec”（消息以 spec 开头，或敲 /spec）。聊需求：一轮轮追问，直到要开 PR 的想法里每个决定都定下来，并备好“开 issue”拆分要用的信息。修 bug、普通问答不用。/spec1、/spec2、/spec3 是另外的命令，不走本 skill。
---

# spec：聊清需求

先读 `~/AI-Agent/Claude/capabilities/source/global-rules/task-issue-detail.md` 的任务 issue 范式。

本 skill 是 fork 里 `grill-with-docs` 的本地入口：那个 skill 只能手敲，模型调不到。追问的做法以 fork 的 `grilling`、`domain-modeling` 为准，这里只补本地约定。fork 位置：`~/AI-Agent/Claude/capabilities/source/tools/matt-pocock-skills/`。

## 1. 选模式

看当前目录的 `git remote get-url origin`，不问用户：

- owner 是 `PraiseZhu`：用 `grilling` 和 `domain-modeling` 两个 skill。术语定下来就写进仓库的 `GLOSSARY.md`；难回退的决定满足 `domain-modeling` 的三条标准才写 ADR。这些文件改动先留在工作树、不单独提交；`open-issue` 会把它们放进第一个子 issue 的范围，随那个 PR 提交。
- 组织仓、别人的仓、或不在 git 仓里：只用 `grilling`，不往仓库写文件。术语和决定留在对话里，开 issue 时写进总 issue。

## 2. 追问

先划清硬约束与可自主取舍的部分。目标、不做、禁项和验收标准照原要求写。授权内可自行决定的实现细节留给执行者，涉及扩权、付费或改变已确认方案时仍先确认。

本人任务的目标仓配置了 `product_rules` 时，开工前先答产品三问。

1. 用户在哪个场景下，能看到或做到什么变化？
2. 哪条生效规则约束这次变化？与既有决定冲突时，保留还是取代哪一条？
3. 哪个可复现的操作和结果能验证这个决定？

行为有变就记为产品决策，在同一 PR 更新对应规则、来源和验收依据。仅改实现或协作流程时分别记为技术或流程。

按 `grilling` 的格式一轮轮问，每题附推荐答案，用户回“是”即采纳。只问用户才能定的（要什么效果、看得见的样子、花钱、改 CI 或跳过门禁、不可逆的取舍），技术做法、拆分、顺序和验证办法自己定，写进决策表，结束时一并告诉用户；本条覆盖 `grilling` 里「每个决定都交给用户」的写法。能从代码、文档、命令查到的事实自己查，不问用户。派 sub-agent 查事实时，按当前宿主的派工规则显式指定低档模型（Claude：`code-explorer`，或 `Explore` 加 `model: haiku`）。
只有涉及数据、权限、跨仓协议或不可逆的决定，才在推荐答案旁同时写最强的替代做法和为什么不选它。

看得见的决定先出模拟稿：凡是改变用户看到或操作到的东西（界面、画布观感、提示、边界与空态这类「画不画、显不显示」），定之前先按档位出稿给用户看过再定。决定「不做某个视觉提示」也一样要先看稿，不能只凭「某某产品也没做」定下（用户实际用起来可能觉得是缺陷，上线前推翻要重做）。档位和三问口径同 `thread-to-pr/ui-evidence.md`，拿不准按交互档：

| 档位 | 出什么 |
|---|---|
| 不涉及 | 不出稿 |
| 样式 | 一页静态 HTML：改前 \| 改后并排，亮、暗两版，颜色和文案取目标仓代码里的真实值并注明出处，写明「HTML 模拟，非实机截图」 |
| 交互 | 用 `qa-hifi-demo` 按 issue 的形态清单、流程清单出可交互 demo（它的「issue 阶段」一节） |

开单、预览、存稿和定稿沿用同一个工作台检出。按 `tools/pr-demos/README.md` 核实模块检测已就绪、`PR_DEMOS_HOME` 独立存储、`PR_DEMOS_ORIGIN` 唯一来源和 `PR_DEMOS_SITE_URL` 站点根。关联确认稿时核对 `PR_DEMOS_CONFIRM_AUTHOR`。在调用方工作树执行：

```bash
PR_DEMOS_BIN="$(node "$HOME/.claude/skills/qa-hifi-demo/scripts/pr-block.mjs" --print-pr-demos-bin)" || exit 1
export PR_DEMOS_BIN
```

显式回退只用验证过的绝对路径，检查失败即停。预览用 `node "$PR_DEMOS_BIN" build`，核对发布目录 `version.json` 的程序提交 `toolSha`、内容提交 `sha` 和模板树 `templateSha`。同一次发布前后比对这三项，结果未知先查存稿，避免重复新增。

稿子先在目标仓 `_tmp/<slug>/` 做，目录里必须有 `index.html`。截图不进演示站：只有截图的目录会被拒收，聊天里给用户看的截图也不代替存稿。issue 建好后（还在追问时 issue 已存在就立刻）用演示站命令存进 issue 名下，每次改稿都存新一版，不覆盖旧版：

```bash
node "$PR_DEMOS_BIN" add --issue <owner/repo#号> --demo <demo目录> --task "<任务名>" [--tier style|interaction] [--note "<这版改了什么>"]
```

`--tier` 样式档填 `style`、交互档填 `interaction`；`--demo` 每次都要给，`--task` 第二版起可省。`add --issue` 每跑一次多一版，推送成功后生成发布目录失败时改跑 `build`，不重跑 `add --issue`。然后按 qa-hifi-demo P4 用 XD Sites 发布，再核对已上线：

```bash
node "$PR_DEMOS_BIN" check --issue <owner/repo#号> --version <N>
```

核对通过后，在 issue 正文「界面与交互预期」后面写「界面稿」段（`gh issue edit --body-file`）。样式或交互档必填，不涉及档可以不写；每存一版就把「当前版本」改成新版，旧版挪进「历史版本」：

```
## 界面稿

当前版本：v<N> · https://<demo-site-host>/#/<owner>/<repo>/issue-<号>/v<N>
请确认：
- <要点，1–5 条>
历史版本：v<M> <链接>（<一句话改了什么>）
```

确认：issue 评论首行恰好是「确认 v<N>」，作者是 PraiseZhu，且 N 等于「界面稿」段的当前版本才算。用户在 Cindy 或微信里确认时，BUILD 代贴：首行「确认 v<N>」，第二行「由 BUILD 代贴：用户 <YYYY-MM-DD HH:MM> 在 <渠道> 说「<原话>」」。确认后在决策表（总 issue）或「待定问题」的「已定」（子 issue）记一行「确认界面稿 v<N>（评论链接）」。

代贴用 PraiseZhu 本人登录的 `gh` 发评论，不用 GitHub App 令牌：App 发的评论作者是 praisebuild，演示站和派单都不认。用户确认的是旧版、或确认后又改了稿，都要对当前版本重新确认。

除了产品决定，还要问到下面四项，“开 issue”拆分要用。它们依赖产品决定，等相关决定定下后按 `grilling` 的前沿规则放进问题，不单独占一轮：

1. 要改哪些仓，每个仓大致改哪些模块。
2. 各部分之间的依赖：要用另一部分新写的代码，还是只是上线有先后。
3. 每项怎么算做完，验到哪一层：static / unit / contract / browser-fixture / cindy-mac / cindy-windows / cindy-linux / paid / github-live（上线后才能验的用 github-live；真机层 cindy-mac / cindy-windows / cindy-linux 的 SC 在验证层后写明「证据：自动（来源）」或「证据：看画面」，有自动化运行证据的按证据判，只有判据要人看画面的真机项、界面档三层比对结果「请人看」的项和 paid 层才找用户，见 `global-rules/real-device-check.md`）。
4. 哪些只能上线后验证、谁来验；上线时有没有先后操作（例如先上线配置再打开开关）。

## 3. 结束

结束条件：每个分支的决定都已定下，或用户明确说先不定。用 5 行以内列出已定的决定和待定的事，最后说一句：“要开 issue 就说『开 issue』。”

本 skill 不开 issue、不写代码、不开 PR。

聊需求时就按 open-issue 的「一张开工卡」跑七项预查，把做完什么样、确认稿、授权单和需用户当场办的事一起定下来。沿用已确认的卡，不重复询问。
