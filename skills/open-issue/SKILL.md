---
name: open-issue
description: 触发词“开 issue”。把聊清楚的需求（通常来自 spec）拆成 1 个总 issue + 若干子 issue（一个子 issue 对应一个 PR），写清依赖、并行组和合并顺序；用户已听过方案再说「开 issue」或「开工」时直接建并事后报拆分结果（缺决定或未讲过方案时先一次问清），并给出每个子 issue 的开工指令。只给单个问题开 issue 时降级为普通 issue。用户让推进已建好的 issue 时，按 §6 给每个子 issue 开一个独立会话自主推进。
---

# open-issue：开总 issue 和子 issue

先读 `~/AI-Agent/Claude/capabilities/source/global-rules/task-issue-detail.md` 的任务 issue 范式，按 §6 派会话前再读 `~/.claude/rules-lib/sessions.md`。正文模板：

- 总 issue：`~/AI-Agent/Claude/capabilities/source/templates/task-issue-parent.md`
- 子 issue：`~/AI-Agent/Claude/capabilities/source/templates/task-issue-child.md`

## 0. 看要开什么

- 本次对话里有聊清的需求：走下面全流程。
- 只是给一个具体问题开一个 issue（例如审查留下的 P2 跟进）：在问题所在的仓（通常是当前仓或相关 PR 所在的仓，不确定就问）按该仓自己的 issue 模板开一个普通 issue，不建总 issue。组织仓或别人的仓也直接建，不再先问（全局任务 issue 范式第 9 条）。开完到此结束。
- 需求里还有没定的决定（包括验收标准和验证层）：先用 `grilling` 的格式把缺的几项问完，再往下走。
- 有改变用户看到或操作到的东西的决定（含「不做某个视觉提示」），却还没给用户看过稿：先按 `spec` 第 2 节「看得见的决定先出模拟稿」按档位出稿给用户看，再拆 issue。不涉及档不出稿；样式档出静态 HTML 页；交互档用 `qa-hifi-demo` 出可交互 demo；截图不进演示站；每次改稿存新一版。
- 建样式或交互档的 issue（子 issue、独立 issue）时一起出稿：issue 建好拿到编号后，按 `spec` 第 2 节用 `pr-demos.mjs add --issue <owner/repo#号>` 存稿、发布、`check --issue` 核对，在「界面与交互预期」后面写「界面稿」段。对话里已给用户看过的稿也照样存进演示站，不只写本机路径。
- 用户确认按下面的格式记录（与 `spec` 第 2 节同一条）：

  确认：issue 评论首行恰好是「确认 v<N>」，作者是 PraiseZhu，且 N 等于「界面稿」段的当前版本才算。用户在 Cindy 或微信里确认时，BUILD 代贴：首行「确认 v<N>」，第二行「由 BUILD 代贴：用户 <YYYY-MM-DD HH:MM> 在 <渠道> 说「<原话>」」。确认后在决策表（总 issue）或「待定问题」的「已定」（子 issue）记一行「确认界面稿 v<N>（评论链接）」。

  用户在对话里说确认时，BUILD 按这个格式代贴到对应 issue（用 PraiseZhu 本人登录的 `gh`，不用 GitHub App 令牌），再在总 issue 决策表或子 issue「待定问题」的「已定」记那一行。

## 1. 拆子 issue

总单「## 决策」用六列 `| 编号 | 日期 | 决策 | 类型 | 谁定 | 依据 |`，按 D1、D2 递增，类型选产品、技术或流程。保留历史编号，新产品决定替代旧决定时在决策文字里写「（取代 D1）」。
本人任务在配置了 `product_rules` 的仓库改变产品行为时，按 spec 产品三问裁决，把对应规则文件和验收文件列入实现子单范围，同 PR 更新规则，来源写 `owner/repo#总单号 D编号`，不单拆沉淀子单。

- 优先级（总 issue 和独立 issue 必填，子 issue 不单写；BUILD 自己开的 issue 也写）：在正文首行引用块下写一行 `优先级：P<0-3>（依据：…）`，规则同 PraiseZhu/vigil#62（按情形判档，个人仓日常工具比 mivo 低半档即情形 P1 记 P2，闲置项目再低一档最低 P3，依据不够填 P2）。四档含义：
  - `P0 马上做`：线上或 main 坏了、用户或同事被卡住、数据丢失或安全问题，放下手上的事先处理；
  - `P1 本周`：影响正在进行的发布或审查、别的任务在等它、修正 PR 只差合并，这周内要做完；
  - `P2 排期`：体验或功能改进、无人被卡住，排进计划按顺序做；
  - `P3 最后做（也会自动开工）`：清理、重构、后续优化类事项，看板派单也会自动开工，排在 P0–P2 之后。
- 分工（拆单前先核对，2026-12-16 起，PraiseZhu/ai-workspace#256）：需求来自多人讨论（群聊、Slack 线程、会议）时，按下面三步做，再开始拆子 issue。起因：别的团队认领的部分曾被拆成我们的子 issue 并派了执行会话。
  1. 列出讨论里每个人认领的部分：谁（说话人）、认领了什么、原话。转来的需求有「分工」一栏时照它列；没有就回到原讨论找。只认原话里明说「我们来做」「我们在 X 里开发」这一类认领，不凭团队归属猜。
  2. 总 issue「范围」段写一行 `- 分工：我方 <…>；对方 <谁>：<…>（依据：原话 / CODEOWNERS）`（没有别人认领时写 `- 分工：我方 <…>；对方 无（依据：原话）`）。别人认领的部分只写进总 issue「不做」，每项附说话人和原话，不建成我们的子 issue，也不写进任何子 issue 的范围。
  3. 子 issue 的范围文件按目标仓 CODEOWNERS（`.github/CODEOWNERS`、根目录 `CODEOWNERS` 或 `docs/CODEOWNERS`，仓里没有就跳过这一步）归别的团队时，在该子 issue「待定问题」写一个列表项 `- 要 <团队> 确认：<文件> 归 <团队> 管，<要确认什么>`，这一行不写「已定」。批准执行会把这个子 issue 判成 `needs_decision`、不派单，等对方确认后再在该条加「已定：…」。CODEOWNERS 只能查出一部分（我方团队管的文件里，别人认领的活查不出来），所以以原话为主、CODEOWNERS 作补充。
- 一个子 issue = 一个 PR = 一个 session。按竖切拆：每个子 issue 单独合进 main 后，main 仍然是好的，而且能单独验证。
- 大小：一个 session 做得完，不超过目标仓的 PR 规模门（以目标仓规则为准，例如 Mivo 的 `scripts/ci/size-gate.mjs`；查不到就按一个 session 能做完来估）。
- 要先整理代码才好改的，整理单独作为第一个子 issue。
- 大范围机械改动（改名、改共享类型）按“先加新的 → 分批迁移 → 删旧的”拆，每批单独合进 main 都不坏。除下方新 Mivo 仓多人协作整合外，默认不开集成分支。
- 新 Mivo 仓（`xindong/cindy-mivo-plugin`）子 PR 默认直接进 `main`。只有明确的多人协作同一功能、需要先在独立分支整合完善时，才可选阶段集成分支 `integration/issue-<总 issue 号>`（阶段 PR 收口写法见 `approve-exec/SKILL.md`「阶段 PR 收口授权」）。此时每个子 issue 首行写「PR 指向 `integration/issue-<总 issue 号>`」，总 issue「并行 / 串行原则」写明子 PR 合进该集成分支，每天把最新 `main` 同步进集成分支，全部子 PR 合齐后最后用 1 个阶段 PR 把它合进 `main` 并交合并伙伴。不得按子 issue 数量自动启用集成分支。
- 范围写到文件或模块：审查机按它对照 PR 改动。`spec` 期间改过的 `GLOSSARY.md`、ADR 放进第一个子 issue 的范围，随那个 PR 提交。
- 范围每一行都写成「- `<文件路径或 glob>`：<改什么>」，路径放冒号前；测试也写 glob（如 `tests/**/*.test.mjs`）。「批准执行」按范围核对改动：只写「相关测试」或只写功能点的行会被标成 invalid、不派；范围外文件若在 PR 正文「范围对照」写了原因且不撞车（不在同一总 issue 未关闭兄弟子 issue 范围、同仓其他开着的任务 PR 或仓库卡 `hot_files` 里），脚本直接放行，可能撞车的进 `judgement` 交 lead 判，没写说明的仍直接判不过（原技能仓 #114）。
- 首行写执行类型（2026-11-15 用户定，PraiseZhu/approve-exec#110 改版，取代 11-14 的按目录判）：`执行类型 界面`、`执行类型 逻辑` 或 `执行类型 混合`。不凭目录猜：先把子 issue 正文写成文件，跑 `node ~/.claude/skills/approve-exec/scripts/batch.mjs classify --repo <owner/repo> --repo-dir <目标仓主目录> --body-file <正文文件>`，首行写它给的 `kind`；只许改得更保守（逻辑→混合），不许反向。判定只看两样：范围展开后碰没碰界面文件（仓库卡 `ui_globs`，没写时用通用表 tsx/jsx/vue/css/scss/html/locales/i18n）、碰没碰逻辑代码；验收标准有没有要看画面的验证层（browser-fixture、cindy-mac、cindy-windows、cindy-linux）。测试和文档不计。只有「只碰逻辑代码、验收不看画面」才是逻辑，其余是界面或混合，拿不准写混合。完整标准见 `orca-fanout/references/task-kinds.md`。逻辑走 `praise-write-logic`，界面和混合走 `praise-write-ui`。范围写具体文件、不写整个目录，逻辑活才不会被判成混合。判出混合、且逻辑部分自己有 ≥2 条 unit/contract 层验收标准、对外接口能在 issue 里写定时，拆成逻辑子 issue（先合）和界面子 issue（依赖它）。旧写法「前端」「后端」仍被认（前端→界面，后端→逻辑），新 issue 不再用。
- 每条验收标准可验证，写明验到哪一层、在哪个接口测。这就是 `tdd` 要的“事先约定的测试点”，执行的 session 不用回头问用户。写到能判对错：带数值、边界或可观察的结果（写“30 格路径正好走 450 个逻辑帧”，不写“能走到终点”）。拿历史 PR 当正例或反例样本时，先用 `gh pr view <号> --repo <owner/repo> --json files` 看它改了哪些文件，确认它属于要验的那一类（2026-12-07 复盘：原技能仓 #114 拿 Mivo #2872 当“不该标红”的样本，对应 PR #2882 只改了测试和文档，结果是“不适用”）。上线后才能验的写 `github-live`，同时写进总 issue 的“上线后验证”。真机层（`cindy-mac`、`cindy-windows`、`cindy-linux`）的 SC 在验证层后写明「证据：自动（来源）」或「证据：看画面」：有自动化运行证据的验收时按证据直接判，只有判据要人看画面的真机项、界面档三层比对结果「请人看」的项（见 `global-rules/real-device-check.md`）和 `paid` 层才交用户确认。
- “原因”写这一步为什么做、后面谁依赖它：执行 session 碰到 issue 没写到的选择时靠它判断。性能、提速类子 issue 在“原因”里加一行“收益依据”：写在哪座库、什么数据上量到的数，至少一个数来自正式版用户会用的库或数据；只有测试库、压测数据的数时，先去正式库量，量出来收益不够就不开这个子 issue（2026-11-15 用户定，起因见 #2131）。“参考”写到具体文件和章节（例如 `docs/decisions/library-canvas-store.md` 某节），不写“参考相关文档”。
- 用户看得到或操作得到的子 issue，写“界面与交互预期”一段，先写档位（口径同 thread-to-pr 的 `ui-evidence.md`）：用户看不到变化是“不涉及”；只改静态外观（颜色、间距、字号、图标、文案、固定布局）是“样式”，证据是「改前 | 改后」截图；有部件出现、消失或换样子（选中、禁用、隐藏、出错、加载中、空状态等）、要进下一层界面再回来、要连做几步才见结果，任一为是就是“交互”，证据要 demo，拿不准按交互。交互档再写两张清单：**形态清单**一行一个部件「部件：样子1 / 样子2」，列全每个部件的每种样子；**流程清单**一行一条流程，从产品里真实的入口写到看得见的结果。执行 session 的 demo 照这两张清单做。样式或交互档在这一段后面再写「界面稿」段（格式、出稿和存稿见 `spec` 第 2 节；不涉及档可以不写），出稿的 demo 也照这两张清单做。
- 写「真实环境」段和对应的 SC（2026-12-17 定，PraiseZhu/ai-workspace#310）：每个子 issue 和独立 issue 在「验收标准」前写 `## 真实环境`，第一行二选一——`涉及：<外部服务 / Windows / 线上状态，可多选>（<一句话说明>）` 或 `不涉及：<原因>`。任务碰到外部服务（模型接口、GitHub、第三方服务）、Windows 专有行为或线上已部署服务状态时算涉及，必须在「验收标准」至少写 1 条真实环境 SC（验证层为 `cindy-mac` / `cindy-windows` / `cindy-linux` / `paid` / `github-live` 之一；涉及 Windows 时必须有 `cindy-windows`）。`2026-12-18T00:00:00+08:00` 及之后创建的 issue 没写或格式不对，看板派单和 `batch.mjs status` 判 `invalid`、不派单。
- 拆分时还没定、但不挡创建的决定写进该子 issue 的“待定问题”；会改变拆分或验收的决定先问完再建。

完成标准：每个子 issue 都写齐目标、原因、范围、不做、参考、依赖、待定问题、验收标准八段（没有内容写“无”），用户看得到或操作得到的子 issue 另写“界面与交互预期”（档位；交互档带形态清单和流程清单），样式或交互档 issue 建好后写上“界面稿”段；同一并行组里没有两个子 issue 改同一个文件。文件重叠在最新 main 上用 `git grep` 或只读 sub-agent 核对；核对不了的按会重叠处理，改成串行。

## 2. 依赖、并行组和合并顺序

逐对判断相关子 issue 的依赖类型：

| 依赖类型 | 处理 |
|---|---|
| 要用上游新写的代码（或接口） | 硬依赖，串行：写「等 #X 合进 main 再开工」（上游 PR 已有且判通过时，默认章程允许预开工） |
| 只是改到同一批文件，上游 PR 已开着 | 基于上游 PR 分支开工，上游先合（做法同 `approve-exec` 预开工：从 `main` 开分支后合入上游 PR 分支，PR 目标分支仍指向 `main`、不指向上游 PR 分支）：区别于上一行「要用上游新写的代码」，不需要等上游新代码定型，只是避免同文件冲突；依赖段写「#X 先合（基于上游 PR 分支开工）」，无需等上游合进 main 再开工 |
| 跨仓接口（一边提供，一边使用） | 提供方先合进 main，且保持向后兼容。使用方不需要提供方的代码就能编译，可以按接口约定并行开发，等提供方合入（需要时等上线）后再合。替换旧接口时，删旧接口另开收尾子 issue |
| 只是上线有先后，代码互不依赖 | 并行开发，按顺序合；排在后面的先同步 main 再转 Ready |
| 会改同一个文件（上游尚无 PR） | 串行，或合成一个子 issue |

- 互不依赖的子 issue 分进同一并行组（A、B、C…）。
- 所有 PR 默认从最新 `main` 开分支、指向 `main`，不把 PR 目标指向别的 PR 分支（预开工与上表「基于上游 PR 分支开工，上游先合」同样从 `main` 开分支后合入上游 PR 分支，目标分支仍指向 `main`）。明确采用阶段集成分支时，子 PR 指向 `integration/issue-<总 issue 号>`，每天把最新 `main` 同步进集成分支，收尾用 1 个阶段 PR 进 `main`。
- 合并顺序写成“#A 先进 main，#B 再合”，并写原因；不写“同一天合”。
- 只能上线后验证的验收项，以及上线时的先后操作（例如先上线配置再打开开关），写进总 issue 的“上线后验证”：谁验或谁操作、怎么做、什么时候。

## 3. 建前核对（何时直接建、何时先问）

- **直接建**：用户已经在对话里听过方案（`spec` 结论、评估方案或转来的已定需求），再说「开 issue」或「开工」时，直接进入第 4 节创建，不再单独确认拆分；建完按第 5 节把拆分结果报给用户。
- **一次问清**：方案里有改 CI、跳过门禁、admin 合并的，讲方案时一次问清，同一件事不问第二次。
- **仍需先讲方案**：没给用户讲过方案、或还有会改变拆分或验收的决定没定时，照旧先用 `grilling` 的格式讲方案（总 issue 标题与所在仓、子 issue 列表含仓/并行组/执行类型/依赖/一句话内容、合并顺序与原因、关联项），把缺的几项一次问完再建。

## 4. 建 issue

1. 自己的仓、组织仓和别人的仓都直接建，不再单独问（2026-11-08 统一口径，全局任务 issue 范式第 9 条：issue 供 lead 验收子 PR 并勾已验证项、BUILD 验收总 issue，也供审查机复核；用户已听过方案的直接建并按第 5 节汇报拆分，缺决定时按第 3 节先一次问清）。
2. 每个目标仓先确保有两个标签（已存在时 `--force` 只更新，不报错）：
   `gh label create 总issue --repo <o>/<r> --color 5319e7 --description "任务总 issue（范式）" --force`
   `gh label create 子issue --repo <o>/<r> --color 1d76db --description "任务子 issue，对应 1 个 PR" --force`
3. 先建总 issue，标签 `总issue`。再按依赖顺序建子 issue（被依赖的、先合的先建，正文才能写真实编号），标题 `[子N/M] …`，标签 `子issue`。正文先写进临时文件，用 `--body-file` 传，不在命令行里拼长文本。
4. 同 owner 的子 issue 挂到总 issue 下（子 issue 可以在同 owner 的别的仓）：
   `gh api -X POST repos/<o>/<r>/issues/<总号>/sub_issues -F sub_issue_id=<子 issue 的 id>`
   `id` 是数字 id，不是编号：`gh api repos/<o2>/<r2>/issues/<子号> --jq .id`。
5. 不同 owner 的仓：在那个仓建普通 issue，正文第一行反链总 issue；在总 issue 里登记为“关联项”。
6. 回填总 issue：把正文里所有占位编号换成真实编号（子 issue 表、勾选清单、并行/串行原则、上线后验证），变更记录写“首次创建”。
7. 核对：下面命令列出的 `仓#号` 和清单一致（跨仓时编号会重复，所以带仓名比）。不一致就补挂；补不上就如实报告。
   `gh api repos/<o>/<r>/issues/<总号>/sub_issues --jq '.[] | (.repository_url | split("/") | .[-2:] | join("/")) + "#" + (.number | tostring)'`
8. 格式核对：`node ~/.claude/skills/approve-exec/scripts/batch.mjs status --issue <o>/<r>#<总号>`（只读）。输出里 `state` 是 `invalid` 的条目，按它的 `reason` 改正文（`gh issue edit --body-file`），重跑到没有 `invalid`；`needs_decision`（待定问题还没定）属正常，不用改。「批准执行」派发时用同一套解析，这里不改，派发时会被拦下（2026-11-07：#1851 范围里混了改 issue 正文的列表项、#1941 依赖写成「进 main」，派发时才发现）。

## 5. 交付

10 行以内告诉用户：

- 总 issue 链接；子 issue 列表（编号、并行组、依赖）。
- 现在就能开工的子 issue；其余每个要等谁合进 main。
- 一句推进指令：`批准执行 <o>/<r>#<总号>`（只有一个 issue 时写它自己的号）。用户发这句后由 `approve-exec` 按并行/串行原则给每个子 issue 开会话，见第 6 节。

本 skill 不写代码、不开 PR。

## 6. 推进（用户让我推进已建好的 issue 时）

用户说“推进 / 开始并行 / 执行这些 issue / 发 session”时，调用 `approve-exec` skill，等同用户说「批准执行 <o>/<r>#<总号>」（2026-10-29 起，PraiseZhu/approve-exec#67 定）。按它的「⓪ issue 入口」执行：按总 issue 的并行/串行原则给每个子 issue 开一个独立会话（1 子 issue = 1 PR = 1 会话），依赖已合入的子 issue 一次全派出去；执行会话自己推到 Draft PR CI 全绿后叫醒主控验收，主控判通过后执行会话转正式 PR 并跟进到合并或关闭；PR 合并前不归档会话，合入后主控开下一批：Mivo PR 由合并伙伴通知主控；PraiseZhu 名下非 Mivo 仓，主控可在运行章程授权、当前 head 判通过、依赖已合入且按 `pr-merge` 补齐所需审查和 e2e 后合并；BUILD 开出的 lead（章程含 `acceptor_session`）推进的 xindong 组织非排除仓与正文未写合并顺序的 Mivo 子 PR，由 lead 验收授权后按 `pr-merge` 推进；PraiseZhu、xindong 名下的其他非 Mivo 仓，检查全绿、审查和 e2e 通过就由主控按 `pr-merge` 合并，不等用户说「合并」；Mivo 旧仓、`makecindy/cindy` 和别人的仓仍等用户说「合并」。主控确认 PR 已合入后关闭对应子 issue，再派下一批。本 skill 不再自带推进协议。用户点名“派 worker / 派 sub”时才用对应通道；已经在跑的 Worker 不中途换通道。

