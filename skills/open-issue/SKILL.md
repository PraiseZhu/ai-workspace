---
name: open-issue
description: 触发词“开 issue”。把聊清楚的需求（通常来自 spec）拆成 1 个总 issue + 若干子 issue（一个子 issue 对应一个 PR），写清依赖、并行组和合并顺序；用户已听过方案再说「开 issue」或「开工」时直接建并事后报拆分结果（缺决定或未讲过方案时先一次问清）。单 PR 用独立单，多 PR 用总单和子单。建单后只入板，由看板派单统一发给 BUILD。
---

# open-issue：开总 issue 和子 issue

Claude Code、Codex、Pi、Antigravity 和伙伴都可以讨论、调研、写方案、查重开单并回传链接。请求执行或直接开 PR 时先查根任务的章程和派发记录。开了 issue 的任务只由 BUILD 按批准执行派发。其他会话（包括用户自己开的会话、INSIGHT 和其他伙伴）通过看板交 BUILD 后停止，不自派。开单不授予开工权限，只有按章程已派的执行链可继续。

群、Slack、飞书转来的需求，在看板派单机建单，给本机私有的 `plan.json` 顶层填 `source`。四个字段必填，`channel` 取 `group`、`slack` 或 `feishu`，`session` 填来源渠道会话地址，`thread` 填原线程标识，`url` 填线程链接。其他需求省略整个字段。先用 `node scripts/plan.mjs check plan.json` 校验，再用 `node scripts/plan.mjs create plan.json --apply` 创建。独立单或总单核验成功后自动登记在本机，派单和建单须共用同一状态目录（BUILD_ACCEPT_STATE_DIR）。不要提交计划文件，也不要把地址抄入正文、章程或 PR。

先读 `~/AI-Agent/Claude/capabilities/source/global-rules/task-issue-detail.md` 的任务 issue 范式，按 §6 派会话前再读 `~/.claude/rules-lib/sessions.md`。正文模板：

- 总 issue：`~/AI-Agent/Claude/capabilities/source/templates/task-issue-parent.md`
- 子 issue：`~/AI-Agent/Claude/capabilities/source/templates/task-issue-child.md`

## 0. 看要开什么

- 本次对话里有聊清的需求：走下面全流程。
- 一个具体问题只要需要执行（包括审查跟进），也按预计 PR 数开单。单 PR 用子单模板写独立单，多个 PR 先建总单，每个子单对应一个有效 PR 和一个执行会话。仅供记录的普通 issue 挂 hold，不填任务优先级、不交接、不派发。
- 需求里还有没定的决定（包括验收标准和验证层）：先用 `grilling` 的格式把缺的几项问完，再往下走。
- 有改变用户看到或操作到的东西的决定（含「不做某个视觉提示」），却还没给用户看过稿：先按 `spec` 第 2 节「看得见的决定先出模拟稿」按档位出稿给用户看，再拆 issue。不涉及档不出稿；样式档出静态 HTML 页；交互档用 `qa-hifi-demo` 出可交互 demo；截图不进演示站；每次改稿存新一版。
- 建样式或交互档的 issue（子 issue、独立 issue）时一起出稿：issue 建好拿到编号后，按 `spec` 第 2 节选定 `PR_DEMOS_BIN`，用 `node "$PR_DEMOS_BIN" add --issue <owner/repo#号>` 存稿、发布、`node "$PR_DEMOS_BIN" check --issue <owner/repo#号> --version <N>` 核对本次存稿版本，在「界面与交互预期」后面写「界面稿」段。对话里已给用户看过的稿也照样存进演示站，不只写本机路径。
- 用户确认按下面的格式记录（与 `spec` 第 2 节同一条）：

  确认：issue 评论首行恰好是「确认 v<N>」，作者是 PraiseZhu，且 N 等于「界面稿」段的当前版本才算。用户在 Cindy 或微信里确认时，BUILD 代贴：首行「确认 v<N>」，第二行「由 BUILD 代贴：用户 <YYYY-MM-DD HH:MM> 在 <渠道> 说「<原话>」」。确认后在决策表（总 issue）或「待定问题」的「已定」（子 issue）记一行「确认界面稿 v<N>（评论链接）」。

  用户在对话里说确认时，BUILD 按这个格式代贴到对应 issue（用 PraiseZhu 本人登录的 `gh`，不用 GitHub App 令牌），再在总 issue 决策表或子 issue「待定问题」的「已定」记那一行。

## 1. 拆子 issue

总单 decisions 只记已定事项、谁定和实际依据。子单或独立单有自主选择空间时，可在 tasks[].refs 单独写一行「取舍范围〔restore〕 在不覆盖原文件的前提下选择恢复条件」。键用小写字母开头，共 1–32 个小写字母、数字或短横线。硬约束仍写在目标、不做、禁项和验收标准中。待定问题只放阻塞项，执行中发现选择无需补改旧单。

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
- 大小：一项交付能用一个 PR 完成就不拆。拆出的每项须能独立交付、单独验证和单独回退，不能只按开发步骤分单。只有这几种才拆：两块能真正同时做、又不改同一批文件；中间一步必须先上线或先验证；归不同的仓或不同的人；以及本节其他条目写明要拆的（先整理代码、大范围机械改动分批、混合拆成逻辑和界面）。目标仓有 PR 规模门时以它为准。
- 要先整理代码才好改的，整理单独作为第一个子 issue。
- 大范围机械改动（改名、改共享类型）按“先加新的 → 分批迁移 → 删旧的”拆，每批单独合进 main 都不坏。除下方新 Mivo 仓多人协作整合外，默认不开集成分支。
- 新 Mivo 仓（`xindong/cindy-mivo-plugin`）子 PR 默认直接进 `main`。只有明确的多人协作同一功能、需要先在独立分支整合完善时，才可选阶段集成分支 `integration/issue-<总 issue 号>`（阶段 PR 收口写法见 `approve-exec/SKILL.md`「阶段 PR 收口授权」）。此时每个子 issue 首行写「PR 指向 `integration/issue-<总 issue 号>`」，总 issue「并行 / 串行原则」写明子 PR 合进该集成分支，每天把最新 `main` 同步进集成分支，全部子 PR 合齐后最后用 1 个阶段 PR 把它合进 `main` 并交合并伙伴。不得按子 issue 数量自动启用集成分支。
- 填范围前，对照首次有效要求、当时适用的仓库规则和每条验收方式，逐项核实还要写哪些配套文件。例如新增界面文件是否必须更新登记表，验收是否要新写用例。只把已触发、已授权的写入逐个列进责任子单的 `files`，用仓根起的路径或准确的 glob，不能把另一个文件藏在“及同目录样式”等描述里。用 `origin` 对照时，从原要求独立登记这些路径为 `scope`，指向该子单的范围，再核对预览。只运行已有用例不授予写权限，需查阅时列入 `readOnly`。依据不清先核实，后续评审新增要求按变更处理。
- 范围写到文件或模块：审查机按它对照 PR 改动。`spec` 期间改过的 `GLOSSARY.md`、ADR 放进第一个子 issue 的范围，随那个 PR 提交。
- 范围每一行都写成「- `<文件路径或 glob>`：<改什么>」，路径放冒号前；测试也写 glob（如 `tests/**/*.test.mjs`）。「批准执行」按范围核对改动：只写「相关测试」或只写功能点的行会被标成 invalid、不派；范围外文件若在 PR 正文「范围对照」写了原因且不撞车（不在同一总 issue 未关闭兄弟子 issue 范围、同仓其他开着的任务 PR 或仓库卡 `hot_files` 里），脚本直接放行，可能撞车的进 `judgement` 交 lead 判，没写说明的仍直接判不过（原技能仓 #114）。
- 首行写执行类型（2026-11-15 用户定，PraiseZhu/approve-exec#110 改版，取代 11-14 的按目录判）：`执行类型 界面`、`执行类型 逻辑` 或 `执行类型 混合`。不凭目录猜：先把子 issue 正文写成文件，跑 `node ~/.claude/skills/approve-exec/scripts/batch.mjs classify --repo <owner/repo> --repo-dir <目标仓主目录> --body-file <正文文件>`，首行写它给的 `kind`；只许改得更保守（逻辑→混合），不许反向。判定只看两样：范围展开后碰没碰界面文件（仓库卡 `ui_globs`，没写时用通用表 tsx/jsx/vue/css/scss/html/locales/i18n）、碰没碰逻辑代码；验收标准有没有要看画面的验证层（browser-fixture、cindy-mac、cindy-windows、cindy-linux）。测试和文档不计。只有「只碰逻辑代码、验收不看画面」才是逻辑，其余是界面或混合，拿不准写混合。完整标准见 `orca-fanout/references/task-kinds.md`。逻辑走 `praise-write-logic`，界面和混合走 `praise-write-ui`。范围写具体文件、不写整个目录，逻辑活才不会被判成混合。判出混合、且逻辑部分自己有 ≥2 条 unit/contract 层验收标准、对外接口能在 issue 里写定时，拆成逻辑子 issue（先合）和界面子 issue（依赖它）。旧写法「前端」「后端」仍被认（前端→界面，后端→逻辑），新 issue 不再用。
- 每条验收标准可验证，写明验到哪一层、在哪个接口测。这就是 `tdd` 要的“事先约定的测试点”，执行的 session 不用回头问用户。写到能判对错：带数值、边界或可观察的结果（写“30 格路径正好走 450 个逻辑帧”，不写“能走到终点”）。拿历史 PR 当正例或反例样本时，先用 `gh pr view <号> --repo <owner/repo> --json files` 看它改了哪些文件，确认它属于要验的那一类（2026-12-07 复盘：原技能仓 #114 拿 Mivo #2872 当“不该标红”的样本，对应 PR #2882 只改了测试和文档，结果是“不适用”）。上线后才能验的写 `github-live`，同时写进总 issue 的“上线后验证”。真机层（`cindy-mac`、`cindy-windows`、`cindy-linux`）的 SC 在验证层后写明「证据：自动（来源）」或「证据：看画面」：有自动化运行证据的验收时按证据直接判，只有判据要人看画面的真机项、界面档三层比对结果「请人看」的项（见 `global-rules/real-device-check.md`）和 `paid` 层才交用户确认。
- “原因”写这一步为什么做、后面谁依赖它：执行 session 碰到 issue 没写到的选择时靠它判断。性能、提速类子 issue 在“原因”里加一行“收益依据”：写在哪座库、什么数据上量到的数，至少一个数来自正式版用户会用的库或数据；只有测试库、压测数据的数时，先去正式库量，量出来收益不够就不开这个子 issue（2026-11-15 用户定，起因见 #2131）。“参考”写到具体文件和章节（例如 `docs/decisions/library-canvas-store.md` 某节），不写“参考相关文档”。
- 用户看得到或操作得到的子 issue，写“界面与交互预期”一段，先写档位（口径同 thread-to-pr 的 `ui-evidence.md`）：用户看不到变化是“不涉及”；只改静态外观（颜色、间距、字号、图标、文案、固定布局）是“样式”，证据是「改前 | 改后」截图；有部件出现、消失或换样子（选中、禁用、隐藏、出错、加载中、空状态等）、要进下一层界面再回来、要连做几步才见结果，任一为是就是“交互”，证据要 demo，拿不准按交互。交互档再写两张清单：**形态清单**一行一个部件「部件：样子1 / 样子2」，列全每个部件的每种样子；**流程清单**一行一条流程，从产品里真实的入口写到看得见的结果。执行 session 的 demo 照这两张清单做。样式或交互档在这一段后面再写「界面稿」段（格式、出稿和存稿见 `spec` 第 2 节；不涉及档可以不写），出稿的 demo 也照这两张清单做。
- 写「真实环境」段和对应的 SC（2026-12-17 定，PraiseZhu/ai-workspace#310）：每个子 issue 和独立 issue 在「验收标准」前写 `## 真实环境`，第一行二选一——`涉及：<外部服务 / Windows / 线上状态，可多选>（<一句话说明>）` 或 `不涉及：<原因>`。任务碰到外部服务（模型接口、GitHub、第三方服务）、Windows 专有行为或线上已部署服务状态时算涉及，必须在「验收标准」至少写 1 条真实环境 SC（验证层为 `cindy-mac` / `cindy-windows` / `cindy-linux` / `paid` / `github-live` 之一；涉及 Windows 时必须有 `cindy-windows`）。`2026-12-18T00:00:00+08:00` 及之后创建的 issue 没写或格式不对，看板派单和 `batch.mjs status` 判 `invalid`、不派单。
- 拆分时还没定、但不挡创建的决定写进该子 issue 的“待定问题”；会改变拆分或验收的决定先问完再建。

完成标准：每个子 issue 都写齐目标、原因、范围、不做、参考、依赖、待定问题、验收标准八段（没有内容写“无”），用户看得到或操作得到的子 issue 另写“界面与交互预期”（档位；交互档带形态清单和流程清单），样式或交互档 issue 建好后写上“界面稿”段；同一并行组里没有两个子 issue 改同一个文件。文件重叠在最新 main 上用 `git grep` 或只读 sub-agent 核对；核对不了的按会重叠处理，按第 2 节处理（默认合成一个子 issue，合起来一个 session 做不完才串行）。

## 2. 依赖、并行组和合并顺序

单个或多个 PR 都先填一张 JSON 表。单 PR 的 tasks 只放一项，标题和优先级取外层，执行范围、目标和验收取该项。非执行记录禁止进入此流程（recordOnly 为真时拒收）。外层填 key（稳定唯一短名）、repo、priority、title、tasks。多 PR 还要填总单 goal、reason、exclude、sc，并给每个子项填 title。sc 是字符串数组，每项写「<可验证结果>。验证：<层>（测试点：<接口>）」，不写编号，例：`"sc":["金额按分四舍五入。验证：unit（测试点：price）"]`。每个子项填 id、repo、base、goal、reason、exclude、sc、files（路径到改动说明的对象）、env（真实环境）、danger（禁止出现的结果），界面任务另填 kind、ui、mockup。

- files 只填可写路径，只读资料另填 readOnly 路径数组。写入通配范围相交时缩小范围、合单或写明先后。普通依赖填 `"wait":[{"from":"供方id","reason":"需要已上线的服务"}]`，等上游合入再开工。同一上游只选一种关系。
- 需要上游代码时填 `"uses":[{"from":"供方id","name":"quote","input":"商品号","output":"金额"}]`，脚本写出基于草稿开工的接口约定。跨仓也写清接口。只按协议开发时加 `"parallel":true` 到该接口，供方先合。
- 仅上线先后填 `"after":["先合项id"]`，两边可并行开工。回补填 `"backport":"来源id"` 和发布分支 base。无关的项不填依赖。撞文件可合成一项，或明确先合项。
- 在技能目录运行 `node scripts/plan.mjs check 表.json`，逐条修完后用 `render` 预览。分别核对开草稿、开发、最终验收和合入条件。上游合入后由主控复判，原会话同步复测。总单 decisions 写决策，涉及 github-live 时外层 live 须写明谁在何时怎样验。旧表缺 kind 时按文件和验收层推断，无法展开的写入范围保守按混合处理，核对后再补 kind。未知字段按报错位置改名，布尔只填 true 或 false，重试沿用原 key。
- 独立单按 `tasks[0]` 取值：外层 `goal`、`reason`、`exclude`、`sc` 与任务项一致时兼容，外层独有或冲突时拒绝并指出字段与正确去向（`tasks[0].<字段>`），不得静默吞掉；外层 `decisions` 无损保留在独立单正文的「决策」段。
- 修改拆单规则后重考 tests/exam 三题。每题每引擎开全新会话，只给题目和本技能，Claude Code 用非 Claude 模型。允许据 check 错误改两次。用 `node tests/exam/grade.mjs 题号 答卷.json` 判最终卷，记录引擎、模型和改表次数。未通过先改说明再重考该引擎，最多两轮。

### 原方案对照与建前双向核对（复杂计划）

复杂方案拆成独立单或总子单前，**先对照已确认原件，再拆分任务**，绝不用生成后的 issue 正文反推原方案、自填授权或自动采纳建议。在本机私有的 `plan.json` 顶层填写可选的 `origin` 字段（只供本机核对，不复用回填渠道 `source`，不提交入仓）：

- **版本与稳定编号**：`origin.version` 填已确认原件版本，`origin.planVersion`（可选）填拆单所依据版本，版本不符即判错版。`origin.items` 按原件逐条使用稳定唯一编号（`id`，大小写不敏感去重），区分 `kind`：工程承接项取 `scope`、`prohibition`、`acceptance`、`evidence`、`precondition`、`stop` 或 `requirement`；待办项取 `non_engineering`（非工程）、`unmet_condition`（条件未满足）或 `needs_approval`（待另批）。后续实质修改可填 `previousVersion` 与 `changed` 只复核变化范围，未变项仍保持结构与承接位置有效。
- **私有材料边界**：原件私有定位、私有备注和敏感标记只放 `origin.privateRef`、`origin.privateMarkers` 和 `items[].privateNote`，不进公开标题、正文、评论或可外发输出。一旦在公开内容中检测到私有标记，脚本立即阻止生成与写入且报错不回显原标记值。
- **条件项与非工程项**：`non_engineering`、`unmet_condition`、`needs_approval` 必须写明 `reason`（待办理由）、`owner`（负责人）、`trigger`（触发条件）与 `destination`（去向），严禁配置 `targets` 或自动建成工程任务，也不允许可执行工程项通过 `dependsOn` 静默依赖未就绪项。
- **独立单与总子单承接**：工程项通过 `targets`（`{task, section, sc?, repo?, requires?}`）定位到实际生成正文的具体段落（`goal`、`scope`、`exclude`、`danger`、`sc`、`deps`、`env`、`live`、`decisions`）。独立单的 `task` 填 `tasks[0].id`；总子单可用 `root` 表达总单独验、用多条目标表达拆成多条或共同承接，无法唯一判定时不编造总单映射。**只把编号放入参考段（`refs`）不算满足**。
- **正向核对、改义待核与反向核对**：`check`、`render` 与 `create` 复用同一套实际渲染预览，逐条核对段落、验收项、依赖和分工。删除禁项、弱化成仅提示、错版、错误归属、重复编号、缺依赖、无依据扩项在首次外部写入前定位并阻断；同义改写等语义差异明确列出前后原文进入 `coverage.review` 供原件持有人复核，不误报全覆盖且阻止 `--apply` 写入。反向核对要求预览中的每条验收项和每个任务都有对应原要求，或通过 `origin.additions`（`{task, section, sc?, basis}`）写明依据。
- **建后回读**：`create --apply` 与中断重试核对首个有效正文（`created_at`）、父子挂接、实际编号、授权单、`hold` 标签和一次入板，远端正文或原件不符时停止覆盖。

下例假设原要求已明确要改 `tests/cancel.test.js`。保留 R6、只删掉 `cancel.files` 中的测试路径，预演应指出缺项。

可复跑的脱敏示例（保存为本机临时 JSON，在 `skills/open-issue/` 下依次运行 `node scripts/plan.mjs check <表.json>`、`node scripts/plan.mjs render <表.json>`、`node scripts/plan.mjs create <表.json>` 做无写入预演）：

```json
{
  "key": "demo-origin-coverage",
  "repo": "acme/dispatch",
  "title": "撤回后停止外送",
  "priority": "P2（依据：防误发送）",
  "goal": "撤回后停止外送并阻断下游转发",
  "reason": "避免已撤回任务继续触发外部通知",
  "exclude": "不改库存；不自动开放外部白名单",
  "sc": [
    "撤回后全链路外送次数为零。验证：contract（测试点：e2e）",
    "撤回后外送次数为零且下游读取撤回状态后停止外送。验证：contract（测试点：relay）"
  ],
  "tasks": [
    {
      "id": "cancel",
      "repo": "acme/dispatch",
      "title": "撤回状态落库并归零外送",
      "base": "main",
      "kind": "逻辑",
      "goal": "记录撤回状态并禁止再次外送",
      "reason": "作为下游停发依据",
      "exclude": "不改库存",
      "files": {
        "src/cancel.js": "写入撤回状态并拦截外送",
        "tests/cancel.test.js": "验证撤回后外送次数为零"
      },
      "danger": "撤回后外送次数为零",
      "env": "不涉及：本地契约测试",
      "sc": [
        "撤回后外送次数为零。验证：contract（测试点：cancel）"
      ]
    },
    {
      "id": "relay",
      "repo": "acme/dispatch",
      "title": "下游读取撤回状态后停止外送",
      "base": "main",
      "kind": "逻辑",
      "goal": "下游读取撤回状态后停止外送",
      "reason": "避免下游队列继续转发",
      "exclude": "不改库存",
      "files": { "src/relay.js": "消费撤回状态并停发" },
      "uses": [{ "from": "cancel", "name": "cancelState", "input": "单号", "output": "撤回状态" }],
      "danger": "不得在已撤回时继续转发",
      "env": "不涉及：本地契约测试",
      "sc": [
        "下游读取撤回状态后停止外送。验证：contract（测试点：relay）",
        "接口契约回归覆盖空单号输入。验证：unit（测试点：relayGuard）"
      ]
    }
  ],
  "origin": {
    "version": "v1",
    "planVersion": "v1",
    "privateRef": "SYNTH-PRIVATE-DOC-REF",
    "privateMarkers": ["SYNTH-PRIVATE-MARKER"],
    "items": [
      {
        "id": "R1",
        "kind": "prohibition",
        "expected": "撤回后外送次数为零",
        "targets": [
          { "task": "cancel", "section": "danger" },
          { "task": "cancel", "section": "sc", "sc": 1 },
          { "task": "root", "section": "sc", "sc": 2 }
        ],
        "privateNote": "仅本机核对用，不进入公开正文"
      },
      {
        "id": "R2",
        "kind": "prohibition",
        "expected": "不改库存",
        "targets": [
          { "task": "root", "section": "exclude" },
          { "task": "cancel", "section": "exclude" },
          { "task": "relay", "section": "exclude" }
        ]
      },
      {
        "id": "R3",
        "kind": "acceptance",
        "expected": "下游读取撤回状态后停止外送",
        "dependsOn": ["R1"],
        "targets": [
          { "task": "relay", "section": "sc", "sc": 1 },
          { "task": "root", "section": "sc", "sc": 2 }
        ]
      },
      {
        "id": "R4",
        "kind": "acceptance",
        "expected": "撤回后全链路外送次数为零",
        "targets": [
          { "task": "root", "section": "sc", "sc": 1 }
        ]
      },
      {
        "id": "R5",
        "kind": "needs_approval",
        "expected": "开放外部回调白名单",
        "reason": "需安全评审另行审批",
        "owner": "安全负责人",
        "trigger": "取得书面审批记录",
        "destination": "安全审批工单（不建工程任务）"
      },
      {
        "id": "R6",
        "kind": "scope",
        "expected": "tests/cancel.test.js",
        "targets": [{ "task": "cancel", "section": "scope" }]
      }
    ],
    "additions": [
      {
        "task": "relay",
        "section": "sc",
        "sc": 2,
        "basis": "拆单后补齐接口空单号边界回归"
      }
    ]
  }
}
```

| 依赖类型 | 处理 |
|---|---|
| 改版本号、写更新说明 | 与 #X 并行开发，#X 先合（只是上线有先后）。先开 Draft，上游合入后同步目标分支、更新来源信息，再做预检、审查和实测 |
| 原样回补到发布分支 | 等 #X 合进 main 再开工（回补：#X 检查通过即可先开 Draft）。标记紧跟依赖句，放在同一句的括号内。不要另起一句写带 issue 编号的回补说明，依赖解析会拒收。首行写明 PR 指向的发布分支。只取上游 PR 的改动，禁止合入整个 main |
| 要用上游新写的代码（或接口） | 基于 #X 的草稿开工，等 #X 合入后再验收。上游只有一个开放 PR 时即可提前开工，合入后由 Lead 复判。 |
| 只是改到同一批文件，上游 PR 已开着 | 基于上游 PR 分支开工，上游先合（做法同 `approve-exec` 预开工：从 `main` 开分支后合入上游 PR 分支，PR 目标分支仍指向 `main`、不指向上游 PR 分支）：区别于上一行「要用上游新写的代码」，不需要等上游新代码定型，只是避免同文件冲突；依赖段写「#X 先合（基于上游 PR 分支开工）」，无需等上游合进 main 再开工 |
| 跨仓接口（一边提供，一边使用） | 提供方先合进 main，且保持向后兼容。使用方不需要提供方的代码就能编译，可以按接口约定并行开发，等提供方合入（需要时等上线）后再合。替换旧接口时，删旧接口另开收尾子 issue |
| 只是上线有先后，代码互不依赖 | 并行开发，按顺序合；排在后面的先同步 main 再转 Ready |
| 会改同一个文件（上游尚无 PR） | 默认合成一个子 issue；合起来一个 session 做不完才串行 |

## 一张开工卡

开总单或独立单前，在目标仓运行 `node <open-issue目录>/scripts/preflight.mjs owner/repo <事实文件.json>`，已有单用 `owner/repo#号`。事实文件给 files、base、declared，按实测给 format、online、unlocked、account、access、budget、quota 布尔值和已确认停运的 retiredChecks 名单。设备向宿主查在线与解锁，账号、访问权与付费余额仅取可用性，绝不收集密钥。查不到的保持未知。工作流和分支读 GitHub，额度锁定与无检查分开核实。没有工作流不代表没有外部检查。

只给一张卡，用现成文字与按钮列出做完什么样、确认稿、逐条授权单、要用户当场办的事（含查不到的项）。用户一次点选确认后，不重复征求同一授权。把选择写进总单或独立单的「授权单」段，子单仅列本单部分。段内只写 JSON，空单为 `{"entries":[],"admin":false,"changeCI":false}`。每条写 action、repo、target，分别是操作、仓库和确切对象，见 approve-exec/README.md。两个开关默认关，未经用户当次明确点选不得打开。

## 3. 建前核对（何时直接建、何时先问）

- **直接建**：用户已确认开工卡并在对话里听过方案（`spec` 结论、评估方案或转来的已定需求），再说「开 issue」或「开工」时，直接进入第 4 节创建，不再单独确认拆分；建完按第 5 节把拆分结果报给用户。
- **一次问清**：方案里有改 CI、跳过门禁、admin 合并的，讲方案时一次问清，同一件事不问第二次。
- **仍需先讲方案**：没给用户讲过方案、或还有会改变拆分或验收的决定没定时，照旧先用 `grilling` 的格式讲方案（总 issue 标题与所在仓、子 issue 列表含仓/并行组/执行类型/依赖/一句话内容、合并顺序与原因、关联项），把缺的几项一次问完再建。

## 4. 建 issue

1. 自己的仓、组织仓和别人的仓都直接建，不再单独问（2026-11-08 统一口径，全局任务 issue 范式第 9 条：issue 供 lead 验收子 PR 并勾已验证项、BUILD 验收总 issue，也供审查机复核；用户已听过方案的直接建并按第 5 节汇报拆分，缺决定时按第 3 节先一次问清）。
2. 每个目标仓先确保有两个标签（已存在时 `--force` 只更新，不报错）：
   `gh label create 总issue --repo <o>/<r> --color 5319e7 --description "任务总 issue（范式）" --force`
   `gh label create 子issue --repo <o>/<r> --color 1d76db --description "任务子 issue，对应 1 个 PR" --force`
3. 核对开工卡后运行 `node scripts/plan.mjs create 表.json` 预览，确认范围和授权后加 `--apply`。中断后用原表和原 key 重跑。脚本按先后建单、挂接、回填并跑 batch.mjs status。不同 owner 的任务在对方仓单独建单，移出 tasks，把编号填入外层 `"related":["owner/repo#123"]`。关联单正文单独写一行 `关联计划：根单仓名:计划key`，已有根单也可直接引用完整编号。核对预览列出的关联项和勾选清单。正式写入前只读核实关联单仍开放且有反链、回补分支存在，失败时不写入。单项只建独立单并核对 status。
4. 四端、BUILD 和其他建单入口都遵循同一规则。建单后只入板，由看板派单统一发给 BUILD。开单者核对独立单或总单及其子单都已入板，回传链接后停止。
5. 看板每 8 分钟统一派单。已有派发沿用原记录，送达未知由派单流程核实，开单者不补投。夜间不另通知用户。关单后核对看板归档。

## 5. 交付

10 行以内告诉用户：

- 总 issue 链接；子 issue 列表（编号、并行组、依赖）。
- 逐单说明何时能开草稿、开发、最终验收和合入。
- 拆的时候发现、用户没提过的别的活，列一行，不开单。
- 派单状态：已入板、尚未确认送达时写「排队中」。只有查到看板派单的送达回执才写「已交 BUILD」并附回执。入板失败时说明原因，不报成功。

本 skill 不写代码、不开 PR。

## 6. 推进（用户让我推进已建好的 issue 时）

建单后只入板，由看板派单统一发给 BUILD。用户要求推进已建的 issue 时，查入板和派发记录，按第 5 节报告后停止，不自行开工或重复派发。
