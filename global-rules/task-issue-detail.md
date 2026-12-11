# 任务 issue 范式（2026-10-20 起；凡是开 PR 都适用）

目的：开工前定清范围、顺序和验收标准，让作者、审查机和自动化 QA 对照同一份目标。条目编号沿用旧版（会话和 skill 里常按「第 N 条」引用）。

1. **按触发词，不自动判断；有 PR 就必须先有 issue（2026-10-26 定）。** 「spec」用 `spec` skill 聊需求；「开 issue」用 `open-issue` 建总 issue 和子 issue，先建总 issue 再开第一个 PR。没说「开 issue」时只建这一个 issue，不主动拆总 issue。修 bug、小任务也要先有 issue：属于已有总 issue 范围的挂成它的子 issue，不属于的建独立 issue。总 issue 按 `~/AI-Agent/Claude/capabilities/source/templates/task-issue-parent.md` 写，标题以 `[总]` 开头，首行引用块下写一行 `优先级：P<0-3>（依据：…）`（2026-12-11 用户定，PraiseZhu/project-skills#143；四档：P0 马上做 / P1 本周 / P2 排期 / P3 有空再说，依据不够写 P2；独立 issue 同样写这一行；看板按它填「优先级」，见第 10 条），含目标与背景、范围与不做的事、**并行/串行原则**（合并顺序和原因）、子 issue 勾选清单、已定决策（日期 + 谁定 + 依据）与待定决策、上线后验证、整体验收标准。所有验收项一行一条：`- [ ] SC<n> <内容>。验证：<层>`，编号从 SC1 连续编；验收方（lead 和 BUILD）只认带 `SC<n>` 的行。不按模板写的 issue 不算数，先补齐再开 PR。
2. **最多一层子 issue。** 子 issue 下不再挂子 issue；还要拆，就在总 issue 下另开子 issue。
3. **一个子 issue 对应一个 PR；PR 正文和 issue 逐段对应。** 开 PR 前先跑 `bash ~/AI-Agent/Claude/capabilities/source/scripts/check-pr-issue.sh <owner/repo#号>`，不通过就先补 issue。PR 正文写一行 `任务 issue：<owner>/<repo>#<号>`（审查机和 QA 读这一行）；目标仓允许随合并自动关闭的再写 `Closes <owner>/<repo>#<号>`，Mivo 也写（关闭方式见第 7 条）。一个 PR 不跨多个子 issue；要做的超出子 issue 范围时，先改 issue 或另开子 issue。正文按 `templates/pr-body.md`（task-pr/v1）写，按人读的顺序排：改了什么（一句话结论和用户能看到的变化）、界面证据（三档见 `rules-lib/pr-discipline.md`）、验收对照（每条 SC 一行，写状态和证据）、未执行的验证、风险与回滚（含已知缺口）、范围对照、定下的决定；填好的例子在 `templates/examples/`。先跑 `bash ~/AI-Agent/Claude/capabilities/source/scripts/make-pr-body.sh <owner/repo#号>` 生成骨架再补内容；开 PR 前跑 `check-pr-body.sh --stage open <正文文件> <owner/repo#号>`，转 Ready 前跑 `--stage ready <owner/repo#PR号> <owner/repo#号>`；不通过就不开、不转。目标仓有自己 PR 模板的（如 Mivo）用目标仓模板，只在开头写 issue 两行、在验证那一节下加 `### 验收对照` 表（`make-pr-body.sh <owner/repo#号> --repo-template <模板文件>`）。**Mivo PR 正文开头还要一行 `合并顺序：`（2026-11-08 用户定，PraiseZhu/praise-merge#38）**：没有依赖写 `合并顺序：无`，要等别的 PR 先合写 `合并顺序：等 #PR号 合入后`（写 PR 号不是 issue 号，跨仓写 `owner/repo#号`）。合并伙伴按这一行自动排队合本人 PR，不用再说「合并」；`make-pr-body.sh` 会带出占位，`check-pr-body.sh` 缺行或写不对就不通过。依赖变了就改正文。
4. **子 issue 写清。** 按 `templates/task-issue-child.md`（task-issue/v1）写：目标、范围（可改的文件或模块）、不做、依赖（前置依赖与所属并行组）、验收标准五段必需（`check-pr-issue.sh` 校验这五个二级标题）；原因（含现场证据）、界面与交互预期、参考、待定问题四段补充。验收标准每条可验证并写到能判对错，写明怎么验证、验证到哪一层。待定问题开工后一次问一个，定了写回 issue。涉及界面的子 issue，在「界面与交互预期」写档位、形态清单、流程清单（见 `rules-lib/pr-discipline.md`「PR 按三档附界面证据」）。审查机与自动化 QA 以子 issue 为任务目标和验收依据。
5. **GitHub 限制：子 issue 必须和总 issue 同一个 owner。** 总 issue 放在多数 PR 所在的仓；别的 owner 的仓里的 PR，在那个仓建 issue，在总 issue 清单里登记为「关联项」并反链。
6. **计划变了先改 issue 再改代码。** 范围、验收标准、顺序或决策变化时，在总 issue 记一行（日期、谁定、原因）。
7. **关闭（2026-12-04 用户定新分工，PraiseZhu/project-skills#92；2026-12-07 补齐）。** 子 issue 由 lead 负责确认关闭：lead 合并（授权见 `rules-lib/pr-discipline.md`「合并」）后关闭子 issue；Mivo 子 PR 合入后由合并伙伴按 `Closes` 补关（`praise-merge` PR #29 已在 `m4-pro` 上线，PR #56 改用合并伙伴 App 身份），lead 核对并补关漏网的。总 issue 由 BUILD 伙伴验收和关闭，不通过时修复要求发给原 lead，找不到原 lead 时由 BUILD 直接带修复要求开新 lead；有人工手测项时等用户确认再关。分工细节和清单对齐见下方「第 7 条」。
8. **与其他流程衔接。** 批准执行直接吃总 issue／子 issue，不另起编号。目标仓自己的 PR 规则（如 Mivo 的交接文件、Draft 门禁）照常执行。
9. **建、改 issue 不需要再问用户**（2026-10-26 用户定：issue 是给验收方验收、审查机审核用的），自己的仓、组织仓和别人的仓都一样；skill 里「先问」或「不替用户补 issue」的写法以本条为准。
10. **任务看板。** 改看板同步或处理看板字段前读下方「第 10 条」。
11. **PR 不叠。** 见 `rules-lib/pr-discipline.md` 的同名条目。
12. **验收项由验收方打勾（2026-12-04 用户定）。** 子 issue 的验收项由 lead 合并后勾掉自己验证过的项；总 issue 的验收项由 BUILD 验收时勾。真机层（cindy-mac、cindy-windows、cindy-linux）有自动化运行证据的（同步管家报告、送测脚本的退出码与日志、local-review 里的 e2e 证据等），验收方按证据判并勾选，不标「人工手测」，不再找用户确认；BUILD 验收时在这一项的结果行写 `"evidence_kind": "auto"` 和非空的 `"evidence_source"`（证据来源原文）（2026-12-10 用户定，PraiseZhu/project-skills#138）。只有判据要人看画面的真机项（SC 写了「证据：看画面」，或没写标记、按 `global-rules/testing-standard.md` 第二节判据属于看画面）和 `paid` 层才留给用户确认。其余没验到的黑盒层（cindy-mac、cindy-windows、cindy-linux、paid、github-live）在行尾标「人工手测」，不留空白。写总 issue 和子 issue 时，真机层的 SC 在验证层后写明「证据：自动（<来源>）」或「证据：看画面」。执行会话不手工勾验收项。
13. **上线后才能验的项，开工前写明。** 写进总 issue「上线后验证」一节：谁验、怎么验、什么时候验（需要时设定时任务）。
14. **PR 没合就关了，要判断错在 PR 还是 issue（2026-10-26 用户定）。** 谁关的 PR 谁当场归入四类之一：换 PR 重做、PR 做错了、issue 本身错了、不做了/说不清（最后一类问用户）。处理方式见下方「第 14 条」。

## 第 7 条 · 总 issue 清单对齐与验收分工

**验收分工（2026-12-04 用户定，PraiseZhu/project-skills#92；2026-12-07 补齐并定合并授权）：** 三层链为 **BUILD（总入口、开 lead、对总 issue 负责，并验收自己发出的会话的工作授权合并、验收并关总 issue）→ lead（对子 issue 负责、推进总 issue、派执行会话、确认关子 issue）→ 执行会话（对子 issue 对应的 PR 负责、把子 PR 做到可合并）**。
- **BUILD 伙伴**（`m4-pro`）是用户推进大功能 PR 的总入口：收到「批准执行」时开 lead 会话；对自己发出的会话（开出的 lead 与其执行会话、直接派的执行会话）推进的、不走章程自动合并也不由合并伙伴自动接单的任何 PR（不分子 PR 或独立 issue 的 PR、不分仓）做合并前验收，通过即代表用户授权合并；这些会话要拍板时也找 BUILD，BUILD 只把 admin 合并、跳过门禁、改 CI 和只能用户本人做的操作转给用户（2026-12-11 用户定），独立验收通过亦授权合并后按该仓已有部署入口部署（核对四项与边界见 `rules-lib/pr-discipline.md`「合并」与 `global-rules/CLAUDE.md`「授权与执行」）；并负责验收和关闭用户的所有总 issue，不直接执行、推进或合并 PR。逐条验收总 issue 的 SC：通过就关闭；不通过就把修复要求发给该总 issue 的 lead，由 lead 开修复子 issue 并派出；找不到原来的 lead 会话（章程没有 `lead_session`、会话已归档、找不到或设备离线）时，BUILD 直接带修复要求开新的 lead 会话，不等用户再说「批准执行」（2026-12-07 用户定；合并授权同 `rules-lib/pr-discipline.md`「合并」：BUILD 发出的会话推进的 PR 走 BUILD 验收授权，新 Mivo PR 仍交合并伙伴）；同一总 issue 第 3 次不通过时停下找用户。有人工手测项时，手测仍在全部合入后、关总 issue 前，BUILD 列出待手测项并提醒用户，总 issue 先不关，用户确认后再关。操作细节在技能里（批准执行、BUILD 的总 issue 验收技能），不写在规则里。
- **lead** 推进总 issue 下全部子 issue 的 PR，给每个子 issue 派独立执行会话，验收子 PR；判通过后按合并授权执行合并（详见 `rules-lib/pr-discipline.md`「合并」：BUILD 开出的 lead 推进的 PR，不走章程自动合并也不由合并伙伴自动接单的，不分仓、不分子 PR 或独立 issue 的 PR，一律发 BUILD 验收授权，通过后仍由 lead 按 `pr-merge` 合并、新 Mivo PR 交合并伙伴并在 `authorization_text` 附上 BUILD 验收结论与该用户决定；这类 lead 要拍板也找 BUILD，不问用户；用户自己开的 lead 仍等用户说「合并」），并负责确认子 issue 已关闭（自己合并的直接关；Mivo 子 PR 由合并伙伴合入后按 `Closes` 补关——`praise-merge` PR #29 已于 2026-11-08 合入并在 `m4-pro` 上线，PR #56 改用合并伙伴 App 身份——lead 核对并补关漏网的），勾掉自己验证过的验收项。全部子 issue 合入后，在总 issue 贴首行为 `[批准执行] 交接验收 · 第 n 次` 的交接评论，并通知 BUILD。
- **执行会话**分两类：lead 派出的执行会话把子 PR 做到可合并（PR 转正式、CI 全绿），不合并、不关 issue、不勾验收项。BUILD 直接派、没有 lead 的执行会话按 `rules-lib/pr-discipline.md`「BUILD 验收通过授权合并」自己发 BUILD 合并前验收，通过后自己按 `pr-merge` 合并（新 Mivo PR 交合并伙伴），仍不手工勾验收项（2026-12-11 用户定）。
- 独立 issue 随 PR 合并关闭。
- 历史：原定由验收机（`projects/Project Vigil/watchers/acceptance/`）打勾、验收和关闭总 issue；已归档（2026-12-07 用户确认），2026-12-04 起这些职责改给 lead 和 BUILD。

**清单对齐：** 后来新增的子 issue（含回补、修复）必须挂成 GitHub 子 issue 并登进总 issue 清单（2026-12-06 依据：`xindong/mivo-canvas-plugin#3134` 正文自称 `#3078` 的「子10/10」，但没挂上、总 issue 清单也没写，BUILD 的验收脚本因此误判「全部做完」）。总 issue「## 子 issue」一节的勾选清单没人自动维护，子 issue 关闭后常常没勾，也会漏登。lead 回答「做完了么」、或宣布执行阶段完成前，先跑 `node ~/AI-Agent/Claude/capabilities/source/scripts/sync-parent-checklist.mjs <owner/repo#总 issue>`：它按 GitHub 实际状态报出「该勾没勾」「勾了但还开着」「GitHub 子 issue 里有、清单没写」。加 `--apply` 只勾已关闭的行；漏登和勾错的手工补正，并在变更记录写一行。完成度以 GitHub 子 issue 列表为准（2026-11-16 复盘：#1353 清单曾漏勾 17 项、漏登 7 个）。

## 第 10 条 · 任务看板

2026-12-11 用户定（PraiseZhu/project-skills#143）：判断归 BUILD，写看板归脚本，两个脚本都不调用模型。脚本源码在 PraiseZhu/project-skills 的 `skills/build-accept/scripts/`，各栏来源、阀门起步值和上线方法以 `skills/build-accept/README.md` 的「看板同步」「看板派单」两节为准，本条只写规则。

**看板同步：** 总 issue 标题必须以 `[总]` 开头。`m4-pro`（历史代号 Mini）上的定时任务「任务看板同步」每 8 分钟跑一次 `~/.claude/skills/build-accept/scripts/board-sync.mjs`（`--dry-run` 只列要写的变化，不写），把 PraiseZhu 建的所有 issue（任何仓，含组织仓和别人的仓）同步进项目 https://github.com/users/PraiseZhu/projects/1 。状态文件仍放在 `capabilities/source/scripts/task-dashboard-state/`。读写都用 PraiseZhu 本机 gh，一次搜索拿全部候选。
- **上不上看板：** 30 天内有动静的开着的 issue 上看板；已关闭的只有父 issue 还开着的子 issue 上看板（等总 issue 验收），已关闭的独立 issue 和总 issue 不上。看门狗状态类 issue（正文第一行以「这个 issue 由 `.github/workflows/<文件>` 自动维护」开头）不上看板，已在看板上的归档。
- **Kind：** 标「总issue」（标题以 `[总]` 开头）或「子issue」（有父 issue）；独立 issue 的 Kind 留空，和总 issue 排在一起。
- **分组：** 由脚本按下面的顺序判，先命中的为准：aj / 天哥的 handoff 仓（aj0928/aj0928-handoff、zhongxingtian-ai/handover-mivo）归「Grok Bot Handoff」；其余有指派人、但指派人里没有 PraiseZhu 的 issue 归「交给别人」；剩下的都归「Praise Issue」。「Praise WorkSpace」视图按它分栏、按创建时间排，子 issue 嵌在父 issue 下面。
- **优先级：** 由脚本写，照抄正文的「优先级：P<0-3>」一行（写法见第 1 条）；没写这一行就填 P2。用户手动改过的不覆盖：脚本在状态文件里记住自己每条写过的值，看板当前值和它不同就不改。四档：P0 马上做 / P1 本周 / P2 排期 / P3 有空再说。每周一第一轮列出 60 天没动静的总 issue 和独立 issue，同一条 60 天内只列一次。
- **关联 PR：** 由脚本写：issue 被哪些 PR 关闭或提到（总 issue 并上子 issue 的 PR），🟣 已合并 🟢 开着 ⚪ 草稿 🔴 关了没合。
- **验收、裁决：** 由脚本按 BUILD 账号发的总 issue 验收评论首行写（首行格式 `[BUILD] 总 issue 验收 · 第 n 次：通过|不通过|待人工手测`，别的账号发的同格式评论不认）。「验收」写「通过」「要修」（对应不通过）或「待手测」（对应待人工手测）；「裁决」写「第 n 次：<结论>（YYYY-MM-DD）」。
- **Status：** 由脚本往前推：issue 关闭 → Done；开着且有开着的、会关闭它的 PR（正文写 Closes）→ In Progress；总 issue 只要有子 issue 已关闭或在执行就是 In Progress，直到验收通过关闭；新加入或被重新打开且没有推进迹象 → Todo；手动设的 In Progress 不降回 Todo。
- **归档规则：** 一组（总 issue 或独立 issue，连同它的子 issue）30 天没有任何动静就从看板归档，之后有新动静自动放回；不是本人建的条目一律归档。归档只动看板，不关 issue。

**看板派单（PraiseZhu/project-skills#146 上线后生效，上线顺序见 PraiseZhu/project-skills#143「上线后验证」）：** `m4-pro` 上的定时任务「BUILD · 看板派单 · M4 PRO」每 8 分钟跑一次 `skills/build-accept/scripts/dispatch.mjs`，按优先级把该开工的总 issue 和独立 issue 交给 BUILD 主会话批准执行。
- **候选：** 本人建、开着；标题以 `[总]` 开头或是独立 issue；优先级 P0–P2；没有 `hold` 标签；指派人为空或含 PraiseZhu；还没有批准执行章程；格式核对没有 invalid；仓库属于 PraiseZhu 或 xindong 名下，不含 Mivo 旧仓 xindong/mivo-canvas-plugin 和 makecindy/cindy。
- **阀门：** 同时推进几个不设上限，只看会堵的地方：新 Mivo 仓合并口（同一仓等着进 main 的 PR 数）、Claude 托管云主机、Opus 订阅额度、执行机内存与负载、同一块代码（范围、热点文件或依赖重叠）、BUILD 验收排队，另加 GitHub 额度。阀门全开时一轮把候选全部交给 BUILD，不按个数限流；有阀门关着就暂停开新的，候选按 P0 → P1 → P2 排队等下一轮。阀门只挡开新的，已在推进的总 issue 和它的 lead 收不到派单消息。已启用的阀门采集失败按关处理；没定下采集方法的阀门不启用，每轮结果写「未启用」。阈值是起步值，以 README 为准，跑满一周后按实际占用调整。
- **消息：** 每条是「批准执行 <owner/repo#号>」，后面附常设授权原话；同一个 issue 发出后 24 小时内、或已有章程时不重发。每轮结果写明候选、开了哪些、关着的阀门和原因。
- **常设授权：** 用户 2026-12-11 定，原话见 PraiseZhu/project-skills#143「决策」，BUILD 照 `skills/build-accept/SKILL.md`「看板派单来的批准执行」一节处理。看板上用户本人建的、开着的、P0–P2、没挂 hold、没指派给别人的总 issue 和独立 issue，BUILD 不再逐个问用户，直接按批准执行开工，推进到总 issue 验收通过；只限 PraiseZhu 和 xindong 名下的仓，不含 Mivo 旧仓和 makecindy/cindy。合并、部署照现有规则；跳过门禁、admin 合并、改 CI 仍要用户当次点名。

## 第 14 条 · PR 没合就关了

**PR 没合就关了，要判断错在 PR 还是 issue（2026-10-26 用户定）。** 谁关的 PR 谁当场判断；agent 自己关 PR 时，在 PR 关闭评论里写明属于下面哪一类，并按该类处理 issue：
    - **换 PR 重做**：同一 issue 已有别的开着或已合并的 PR → issue 不动，在 issue 里记一行新 PR 链接。
    - **PR 做错了**（方案不对、被审查打回、实现走偏）→ issue 保持开着，按 issue 重新开 PR；issue 写错的部分（范围、验收）先改 issue。
    - **issue 本身错了**（需求不成立、重复、已被别处修好）→ 在 issue 评论写明原因和证据，关闭为「不做」（not planned）；有总 issue 的，同步更新总 issue 清单和决策记录。
      - **前提被后来的决定取代**也归这一类（2026-11-06 用户定）：PR 还没合，维护者先合入了别的 PR，让本 issue 要解决的问题或 PR 的挂载点不存在了。例：#1607 / PR #1679 给 pre-push「第 7 步单测失败」加比对，#1786（PR #1789）随后把本机单测整步删掉。处理：不解冲突、不修剩余审查意见；PR 和 issue 各留一条评论，写明被哪个 issue/PR 取代、证据（main 上现在的样子），PR 关闭不合并，issue 关成 not planned。2026-11-07 改版后的批准执行不建台账，到此为止；只有改版前开工、还在用台账的旧 run，才把台账里这一项记为 `closed`：`issue-run.mjs` 没有从 `awaiting_acceptance` 等状态直接改成 `closed` 的子命令，就在台账锁内追加一条 history（原因、日期、谁定），改 `state`，`version` 加 1，改前先备份台账。以后真要在别处做类似功能，另开新 issue 重新定验收，不复用旧 issue。
    - **不做了 / 说不清**：没有明确理由的放弃 → 不自动关 issue，问用户。
    别人或人工关掉的 PR 有兜底：Mini 上的「任务看板同步」脚本每 8 分钟找出「issue 开着、关联 PR 全是关了没合、没有开着或已合并的 PR」的 issue（总 issue 除外），写进 `capabilities/source/scripts/task-dashboard-state/pending.json`；Pro 上的定时任务「PR 关了没合 · 判断（看板兜底）」每小时 17 分有待判断项才运行，按上面四类判断处理，结果记进同目录 `handled.json`，判断不了的提醒用户。
