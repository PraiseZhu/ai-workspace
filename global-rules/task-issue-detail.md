# 任务 issue 范式（2026-10-20 起；凡是开 PR 都适用）

目的：开工前定清范围、顺序和验收标准，让作者、审查机和自动化 QA 对照同一份目标。条目编号沿用旧版（会话和 skill 里常按「第 N 条」引用）。

1. **有 PR 就必须先有 issue。** Claude Code、Codex、Pi、Antigravity 和 BUILD 按预计 PR 数选择模板。开完一律交 BUILD，开单不授予开工权。建单后只入板，由看板派单统一发给 BUILD。单 PR 用子单模板写独立 issue，由 BUILD 验收。多 PR 在首个 PR 前建总单和子单，每个子单仅一个有效 PR、一个执行会话，返工复用。lead 验子单，BUILD 只验总单。仅记录的普通单挂 hold，不派发。修 bug、小任务也要先有 issue：属于已有总 issue 范围的挂成它的子 issue，不属于的建独立 issue。总 issue 按 `~/AI-Agent/Claude/capabilities/source/templates/task-issue-parent.md` 写，标题以 `[总]` 开头，首行引用块下写一行 `优先级：P<0-3>（依据：…）`（2026-12-11 用户定，原技能仓 #143；四档：P0 马上做 / P1 本周 / P2 排期 / P3 最后做（也会自动开工），依据不够写 P2；独立 issue 同样写这一行；看板按它填「优先级」，见第 10 条），含目标与背景、范围与不做的事、**并行/串行原则**（合并顺序和原因）、子 issue 勾选清单、已定决策（日期 + 谁定 + 依据）与待定决策、上线后验证、整体验收标准。所有验收项一行一条：`- [ ] SC<n> <内容>。验证：<层>`，编号从 SC1 连续编；验收方（lead 和 BUILD）只认带 `SC<n>` 的行。不按模板写的 issue 不算数，先补齐再开 PR。
2. **最多一层子 issue。** 子 issue 下不再挂子 issue；还要拆，就在总 issue 下另开子 issue。
3. **一个子 issue 对应一个 PR；PR 正文和 issue 逐段对应。** 开 PR 前先跑 `bash ~/AI-Agent/Claude/capabilities/source/scripts/check-pr-issue.sh <owner/repo#号>`，不通过就先补 issue。PR 正文写一行 `任务 issue：<owner>/<repo>#<号>`（审查机和 QA 读这一行）；目标仓允许随合并自动关闭的再写 `Closes <owner>/<repo>#<号>`，Mivo 也写（关闭方式见第 7 条）。一个 PR 不跨多个子 issue；要做的超出子 issue 范围时，先改 issue 或另开子 issue。正文按 `templates/pr-body.md`（task-pr/v1）写，按人读的顺序排：改了什么（一句话结论和用户能看到的变化）、界面证据（三档见 `rules-lib/pr-discipline.md`）、验收对照（每条 SC 一行，写状态和证据）、未执行的验证、风险与回滚（含已知缺口）、范围对照、定下的决定；填好的例子在 `templates/examples/`。先跑 `bash ~/AI-Agent/Claude/capabilities/source/scripts/make-pr-body.sh <owner/repo#号>` 生成骨架再补内容；开 PR 前跑 `check-pr-body.sh --stage open <正文文件> <owner/repo#号>`，转 Ready 前跑 `--stage ready <owner/repo#PR号> <owner/repo#号>`；不通过就不开、不转。目标仓有自己 PR 模板的（如 Mivo）用目标仓模板，在开头保留任务关联、前置版本和交接信息、在验证那一节下加 `### 验收对照` 表（`make-pr-body.sh <owner/repo#号> --repo-template <模板文件>`）。**Mivo PR 正文开头还要一行 `合并顺序：`（2026-11-08 用户定，PraiseZhu/praise-merge#38）**：没有依赖写 `合并顺序：无`，要等别的 PR 先合写 `合并顺序：等 #PR号 合入后`（写 PR 号不是 issue 号，跨仓写 `owner/repo#号`）。合并伙伴按这一行自动排队合本人 PR，不用再说「合并」；`make-pr-body.sh` 按上游生成顺序，无前置时保留待确认占位，`check-pr-body.sh` 缺行或写不对就不通过。依赖变了就改正文。
4. **子 issue 写清。** 按 `templates/task-issue-child.md`（task-issue/v1）写：目标、范围（可改的文件或模块）、不做、依赖（前置依赖与所属并行组）、验收标准五段必需（`check-pr-issue.sh` 校验这五个二级标题）；原因（含现场证据）、界面与交互预期、参考、待定问题四段补充。验收标准每条可验证并写到能判对错，写明怎么验证、验证到哪一层。待定问题开工后一次问一个，定了写回 issue。涉及界面的子 issue，在「界面与交互预期」写档位、形态清单、流程清单（见 `rules-lib/pr-discipline.md`「PR 按三档附界面证据」）。审查机与自动化 QA 以子 issue 为任务目标和验收依据。
   - **界面稿与确认（2026-12-15 用户定，原技能仓 #227）。** issue 阶段照搬 PR 阶段的界面证据规矩，档位取「界面与交互预期」第一行：
     - 按档位出稿：不涉及档不出稿，「界面稿」段可以不写或只写「不涉及」；样式档出一页静态 HTML；交互档出可交互 demo（做法同 `qa-hifi-demo`）。两种都用演示站的 `pr-demos.mjs add --issue <owner/repo#号> --demo <目录> --task "<任务名>" --tier style|interaction --note "<这版改了什么>"` 存进 issue 稿位置（`--demo` 每次必给，`--task` 第二版起可省），地址是 `https://<demo-site-host>/#/<owner>/<repo>/issue-<号>/v<N>`。
     - 截图不进演示站：演示站只放带 `index.html` 的稿子；截图只贴在 issue 或 PR 正文里。
     - 每次新一版：改稿就存成 v<N+1>，不覆盖旧版。issue 正文「界面稿」段（放在「界面与交互预期」后面，格式见子 issue 模板）只放当前版本链接、1–5 条请确认要点和历史版本，不贴整页内容；当前版本变了，旧的确认不再算数。
     - 确认格式：用户在 issue 评论，首行恰好是「确认 v<N>」，作者是 PraiseZhu，且 N 等于「界面稿」段的当前版本才算。用户在 Cindy、微信等别处确认时由 BUILD 代贴：首行「确认 v<N>」，第二行「由 BUILD 代贴：用户 <YYYY-MM-DD HH:MM> 在 <渠道> 说「<原话>」」；代贴要用 PraiseZhu 的 gh 用户令牌发评论，用 GitHub App 令牌发的评论作者不是 PraiseZhu，不算确认。确认后记一行「确认界面稿 v<N>（评论链接）」：总 issue 记进决策表，子 issue 记进「待定问题」的「已定」。
     - 只管用户账号建的 issue：关卡只对作者是 PraiseZhu 的 issue 生效；协作者建的 issue、已经在推进（有 PR 或已派发）的 issue 不补稿、不拦。
     - 没确认最新版不派单：样式或交互档的 issue 缺「界面稿」段，或没有对当前版本的确认，批准执行和看板派单都不派出，等补稿或确认（判定在派单程序里，`check-pr-issue.sh` 不查这一段）。
     - 验收对照确认版：PR 阶段和验收时按档位对照用户确认过的那一版，写法见 `rules-lib/pr-discipline.md`「PR 按三档附界面证据」的「issue 阶段与对照确认稿」。
5. **GitHub 限制：子 issue 必须和总 issue 同一个 owner。** 总 issue 放在多数 PR 所在的仓；别的 owner 的仓里的 PR，在那个仓建 issue，在总 issue 清单里登记为「关联项」并反链。
6. **计划变了先改 issue 再改代码。** 范围、验收标准、顺序或决策变化时，在总 issue 记一行（日期、谁定、原因）。
7. **关闭与验收分工。** 三层分工与关闭规则见 `rules-lib/pr-discipline.md`「合并」、`build-accept` 与 `approve-exec` 技能；总 issue 清单对齐见下方「第 7 条」。
8. **与其他流程衔接。** 批准执行见 `approve-exec` 技能；目标仓自有 PR 门禁照常执行。
9. **建、改 issue 不需要再问用户**（2026-10-26 用户定：issue 是给验收方验收、审查机审核用的），自己的仓、组织仓和别人的仓都一样；skill 里「先问」或「不替用户补 issue」的写法以本条为准。
10. **任务看板。** 改看板同步或处理看板字段前读下方「第 10 条」。
12. **验收项由验收方打勾（2026-12-04 用户定）。** 子 issue 的验收项由 lead 合并后勾掉自己验证过的项；总 issue 的验收项由 BUILD 验收时勾。独立 issue 的验收项由 BUILD 验收时勾。真机层（cindy-mac、cindy-windows、cindy-linux）有自动化运行证据的（同步管家报告、送测脚本的退出码与日志、local-review 里的 e2e 证据等），验收方按证据判并勾选，不标「人工手测」，不再找用户确认；BUILD 验收时在这一项的结果行写 `"evidence_kind": "auto"` 和非空的 `"evidence_source"`（证据来源原文）（2026-12-10 用户定，原技能仓 #138）。「看画面」和三层比对「请人看」由 原生 Opus 5.5 与 Muse 独立代看同一组确认稿与真机并排图，双方逐图一致仍须人工确认，校准前不得自动通过。用户注明「我自己看」或涉及 paid 时保留人工手测。标「要等真实使用」时同一行写「演练步骤：操作和通过判据」。派单前检查，验收当天演练并记录，关单后继续后台观察，仅异常通知。 运行 `node skills/build-accept/scripts/accept-preflight.mjs --before-dispatch --issue <仓库#号>`，非零先补步骤。其余没验到的黑盒层（cindy-mac、cindy-windows、cindy-linux、paid、github-live）在行尾标「人工手测」，不留空白。写总 issue 和子 issue 时，真机层的 SC 在验证层后写明「证据：自动（<来源>）」或「证据：看画面」。执行会话不手工勾验收项。
13. **上线后才能验的项，开工前写明。** 写进总 issue「上线后验证」一节：谁验、怎么验、什么时候验（需要时设定时任务）。
14. **PR 没合就关了，要判断错在 PR 还是 issue（2026-10-26 用户定）。** 谁关的 PR 谁当场归入四类之一：换 PR 重做、PR 做错了、issue 本身错了、不做了/说不清（最后一类问用户）。处理方式见下方「第 14 条」。
15. **真实环境声明与验收项（2026-12-17 定，PraiseZhu/ai-workspace#310）。** 子 issue 和独立 issue 在「验收标准」前写「真实环境」段，第一行二选一：`涉及：<外部服务 / Windows / 线上状态，可多选>（<一句话说明>）` 或 `不涉及：<原因>`。碰到外部服务（模型接口、GitHub、第三方服务）、Windows 专有行为或线上已部署服务状态即算涉及；涉及时「验收标准」至少要有 1 条真实环境验收项（验证层为 `cindy-mac` / `cindy-windows` / `cindy-linux` / `paid` / `github-live` 之一），涉及 Windows 时必须有 `cindy-windows` 层 SC。`2026-12-18T00:00:00+08:00` 前创建且未写「真实环境」段的旧 issue 不要求补写；截止时间及之后创建的 issue 缺段、首行格式不对或缺对应真实环境 SC（以及已按新模板写「真实环境」段但缺对应 SC 的 issue），`batch.mjs status` 判 `invalid`、不派单，交 BUILD 按「补格式」补齐。

## 第 7 条 · 总 issue 清单对齐

三层验收分工见 `rules-lib/pr-discipline.md`「合并」及 `build-accept`、`approve-exec` 技能。

**清单对齐：** 后来新增的子 issue（含回补、修复）必须挂成 GitHub 子 issue 并登进总 issue 清单（2026-12-06 依据：`xindong/mivo-canvas-plugin#3134` 正文自称 `#3078` 的「子10/10」，但没挂上、总 issue 清单也没写，BUILD 的验收脚本因此误判「全部做完」）。总 issue「## 子 issue」一节的勾选清单没人自动维护，子 issue 关闭后常常没勾，也会漏登。lead 回答「做完了么」、或宣布执行阶段完成前，先跑 `node ~/AI-Agent/Claude/capabilities/source/scripts/sync-parent-checklist.mjs <owner/repo#总 issue>`：它按 GitHub 实际状态报出「该勾没勾」「勾了但还开着」「GitHub 子 issue 里有、清单没写」。加 `--apply` 只勾已关闭的行；漏登和勾错的手工补正，并在变更记录写一行。完成度以 GitHub 子 issue 列表为准（2026-11-16 复盘：#1353 清单曾漏勾 17 项、漏登 7 个）。

## 第 10 条 · 任务看板

看板同步与看板派单的脚本行为、各栏来源、阀门起步值与消息格式，以本仓（`PraiseZhu/ai-workspace`）的 `skills/build-accept/README.md`「看板同步」「看板派单」两节为准。

- 开工卡里用户当次确认的授权单只限本任务、仓库和具体操作。按章程逐条核实，匹配且证据齐全才照单做并记条号。未覆盖、读不懂或收回授权后恢复逐项问。管理员合并和改 CI 两个开关默认关。不得放宽失败的测试、审查或自动检查，不得超支、不可逆删除、强推主干或代用户越权外发。
- **常设授权：** 用户 2026-12-11 定，2026-12-15 追加「P3 以后也自动开工」（原技能仓 #143、#241「决策」），BUILD 照 `skills/build-accept/SKILL.md`「看板派单来的批准执行」一节处理。看板上用户本人建的、开着的、P0–P3（P3 排在 P0–P2 之后）、没挂 hold、没指派给别人的总 issue 和独立 issue，BUILD 不再逐个问用户，直接按批准执行开工，推进到总 issue 验收通过；只限 PraiseZhu 和 xindong 名下的仓，不含 Mivo 旧仓和 makecindy/cindy。合并、部署照现有规则；跳过门禁、admin 合并、改 CI 仍要用户当次点名。原话（逐字，与 `skills/build-accept/SKILL.md`、`dispatch.mjs` 一致）：

  > 看板上我本人建的、开着的、优先级 P0–P2、没挂 hold、没指派给别人的总 issue 和独立 issue，BUILD 不用再逐个问我，直接按批准执行开工，推进到总 issue 验收通过。同时推进几个不设上限，由阀门按机器、模型额度、合并口、代码重叠和验收排队的实际情况决定开不开新的。只限 PraiseZhu 和 xindong 名下的仓，不含 Mivo 旧仓和 makecindy/cindy。合并、部署照现有规则；跳过门禁、admin 合并、改 CI 仍要我当次点名。（2026-12-15 用户追加：P3 以后也自动开工）

## 第 14 条 · PR 没合就关了

**PR 没合就关了，要判断错在 PR 还是 issue（2026-10-26 用户定）。** 谁关的 PR 谁当场判断；agent 自己关 PR 时，在 PR 关闭评论里写明属于下面哪一类，并按该类处理 issue：
    - **换 PR 重做**：同一 issue 已有别的开着或已合并的 PR → issue 不动，在 issue 里记一行新 PR 链接。
    - **PR 做错了**（方案不对、被审查打回、实现走偏）→ issue 保持开着，按 issue 重新开 PR；issue 写错的部分（范围、验收）先改 issue。
    - **issue 本身错了**（需求不成立、重复、已被别处修好）→ 在 issue 评论写明原因和证据，关闭为「不做」（not planned）；有总 issue 的，同步更新总 issue 清单和决策记录。
      - **前提被后来的决定取代**也归这一类（2026-11-06 用户定）：PR 还没合，维护者先合入了别的 PR，让本 issue 要解决的问题或 PR 的挂载点不存在了。例：#1607 / PR #1679 给 pre-push「第 7 步单测失败」加比对，#1786（PR #1789）随后把本机单测整步删掉。处理：不解冲突、不修剩余审查意见；PR 和 issue 各留一条评论，写明被哪个 issue/PR 取代、证据（main 上现在的样子），PR 关闭不合并，issue 关成 not planned。以后真要在别处做类似功能，另开新 issue 重新定验收，不复用旧 issue。
    - **不做了 / 说不清**：没有明确理由的放弃 → 不自动关 issue，问用户。
    人工关闭 PR 的看板兜底见 `skills/build-accept/README.md`。

## 计划、任务与 PR 的对应关系

用 `skills/open-issue/scripts/plan.mjs` 预览。每项任务的 `files` 列可改路径，`readOnly` 只供查阅。分工、交接和合并原因从任务目标及依赖生成。子单逐条对应本单 PR 同号验收项，仅当总单中有唯一一条完全相同的原文时关联该总验收项。跨模块验收由总单独立核对。下游用稳定的任务编号和仓库标明接收方，实际 issue 号看总单清单。

运行 `scripts/gates/make-pr-body.sh owner/repo#号`，有仓库模板加 `--repo-template 文件`。按任务归属在上游仓时间线找唯一有效 PR，核对各自目标分支。开发预跑绑定 PR head，最终验收绑定实际合入提交。普通仓可先写待绑定开 Draft，要求排队的仓须先有实际 PR。无依赖不得写等待。离线 `--issue-file` 不提供在线关联证明，有前置时不能据此通过 ready。

前置换版、合入或验收原文变更后，用 `--refresh 旧正文 --pr owner/repo#PR号` 输出到新文件，核对差异后再更新。旧证据留作参考，须同步、复测后填最终结果。新计划及有前置的普通任务在转正式前用同一命令绑定当前 PR、目标分支和验收标准版本。换提交须刷新并复测。预跑写在表外，验收表保留待验证。人工补充放在生成段外。新版示例见仓库中的[任务单](https://github.com/PraiseZhu/ai-workspace/blob/main/templates/examples/price-issue.md)和[PR 正文](https://github.com/PraiseZhu/ai-workspace/blob/main/templates/examples/price-pr-body.md)。本机 `templates/examples/` 仍提供原有兼容示例。

## 验收依据与修订

开单用任务号、创建版本和 SC 编号定位 GitHub 编辑历史里的首个有效正文，连同「不做」「绝不能发生的事」回读。保留原编号，新增项用新号，删除留在历史中。原始决定、禁止行为与批准记录留在原权限域，公开正文只放可公开的引用。知识索引、当前双边正文、代理解释及自报快照均不能证明本人授权。

在原变更记录中串起前版、修订版、批准来源、适用范围及受影响用例。恢复沿用原任务和正文刷新入口。只在实质变化时列出新旧差异，按原职责核对同版授权、失效证据和复测结果，改写、删项或换义不能继承原通过。首版缺失、版本链不全或原件不可读时标待核，不从新正文补造。仅排版或勾选变化不增加交接。无变化沿用有效证据，不省略既有必测项。
