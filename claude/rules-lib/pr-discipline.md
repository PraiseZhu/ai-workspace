# PR 纪律

- **只改当次点名的仓。** 裁决拆仓、诊断遗留都不算开 PR 授权；要动其它仓先问。
- PR 按目标仓当前规则、实际 CI／分支保护和用户当次要求验证；不跳过、不删断言、不弱化守卫来制造通过。创建、推送、转 Ready、合并按各自授权，同任务已覆盖的不重复问。提交触发与边界见 `rules/pr-submit-gate.md` 与 `rules/skill-trigger-scan.md`；任务 issue 范式见 `global-rules/task-issue-detail.md`。
- PR 创建、转正式和合并前跑 `scripts/gates/check-pr-issue.sh`、`scripts/gates/check-pr-body.sh` 及仓库门禁；Mivo 的 Draft 约定见 `rules-lib/mivo.md`。
- **转正式后由原会话跟进到底（2026-11-26，PraiseZhu/vigil#488：原会话跟进由用户定，插件开关与总管分工按该 issue 计划默认；适用所有仓）。** 开 PR 的会话转正式后用 GitHub 插件跟进到合并或关闭；各台电脑的 GitHub 插件开关「发完自动跟进」保持开启。常驻机上的 PR 总管只做发现、零消耗杂活、安排跟进方和通知，不改代码、不合并；没有原会话或原电脑离线时的接管与停手见 `rules-lib/mivo.md`「Mivo PR 生命周期门禁」第 3 条。
- **skill 与习惯配置仓改动也走 PR（2026-11-07 用户定，2026-11-22 更新）。** skill、规则与习惯配置、规则脚本等 realpath 在 git 仓里的能力（如 `PraiseZhu/ai-workspace`（含技能）、`PraiseZhu/Review-PR`、`PraiseZhu/praise-merge`），改动一律开分支、开 PR，CI 绿后再合入，不直接推 main；合入仍按合并授权执行。合入后按 `rules-lib/distribution.md` 的五机同步分发，离线设备上线后补齐。
- **PR 按三档附界面证据（2026-11-04 用户定，2026-11-29 改成三档，2026-12-03 用户定三问判档；所有仓、所有作者）。** 界面指用户看到或操作到的东西：界面、画布绘制观感、提示和文案、面板与设置页、快捷键等。证据写在 PR 正文「界面证据」段，第一行写档位；目标仓模板自带「效果展示」这类段时，写在那一段。
  - 不涉及：用户看不到也操作不到任何变化。写「不涉及：<原因>」。
  - 样式（交截图）：只改静态外观——颜色、间距、字号、图标、文案、固定布局或位置。交「改前 | 改后」并排截图，写明截图环境和没覆盖的场景。
  - 交互（交 demo）：下面三问任一为「是」。1. 改完后，有没有哪个部件多了、少了，或换了一种样子（选中、禁用、隐藏、出错、加载中、空白等状态）？2. 有没有从一个界面进到另一个界面再回来（打开面板、弹窗、进子页、返回）？3. 用户要连续操作几步才能看到这次改动的结果（需要闭环的完整流程）？三问都「否」就是样式档；拿不准按交互档。交互档贴改前 / 改后截图，再附 demo。
  - 三问任一为「是」即调用 `qa-hifi-demo`（触发口径见该技能描述）。
  - demo 要求：用产品真实的样式和部件，看起来像真界面。每条流程从真实入口点进去，不用旁边一排测试按钮代替。版本、开关这类环境条件放在画面外的顶栏。issue 里列的每种部件样子都有对应一页。
  - 例子（xindong/mivo-canvas-plugin）：PR #3012 只是按钮挪位置，交截图；PR #3065 新开关改变切换行为，交 demo；PR #3059 组员多了自己的加号，交 demo。反例：PR #3087 的 demo 是一排控制按钮加示意图，看不出真实界面和完整流程，不合格。
  - 定档时机：写 issue 的一方（开 issue、批准执行的 lead、开 issue 后交 BUILD 的会话）开工前在子 issue「界面与交互预期」写定档位、形态清单、流程清单。执行方照单交付。做完发现档位不对，先改 issue 再改 PR（见 `global-rules/task-issue-detail.md` 第 6 条）。验收方拿这张单逐项对照。
  - demo 一律用 `node "$HOME/AI-Agent/Claude/projects/Project PR Demos/bin/pr-demos.mjs" add ...` 存进总站，按它打印的步骤用 XD Sites 发布。PR 里贴它打印的本 PR 地址（`https://<demo-site-host>/#/<owner>/<repo>/pr-<号>`），不贴总站首页。
  - 没有实机时，截图可以用 HTML 模拟：样式、颜色、文案取代码里的真实值，注明出处（文件:行），写明「HTML 模拟，非实机截图」。它不代替 issue 里要求的实机截图。
  - `scripts/gates/check-pr-body.sh --stage ready` 在转 Ready 前复核验收证据。
  - **issue 阶段与对照确认稿（2026-12-15 用户定，原技能仓 #227）。** 开工前就按同样三档出界面稿，让用户在 issue 上确认，细则见 `global-rules/task-issue-detail.md` 第 4 条「界面稿与确认」。
    - 按档位出稿：不涉及档不出稿；样式档出一页静态 HTML；交互档出可交互 demo（按上面的 demo 要求）。两种都用 `pr-demos.mjs add --issue <owner/repo#号>` 存进演示站，issue 正文「界面稿」段贴 `#/<owner>/<repo>/issue-<号>/v<N>` 地址和请确认要点。
    - 截图不进演示站：演示站只收带 `index.html` 的稿子；样式档的「改前 | 改后」截图照旧贴 PR 正文。
    - 每次新一版：改稿存成新的 v<N>，旧版保留可打开；当前版本变了要重新确认。
    - 确认：issue 评论首行恰好「确认 v<N>」、作者 PraiseZhu、N 是当前版本；别处说的由 BUILD 用 PraiseZhu 的 gh 用户令牌代贴原话（GitHub App 令牌发的不算）。只管作者是 PraiseZhu 的 issue；样式或交互档没确认最新版不派单。
    - 验收对照确认版：PR 正文「界面证据」段在档位行下加一行「对照确认稿：v<N>（链接）」，再逐条写出成品和确认稿不一样的地方（没有就写「与确认稿一致」）。样式档用改前、改后截图对照确认稿，交互档用本 PR 的 demo 对照确认稿；验收方按同一版逐项对照。不涉及档照旧只写「不涉及：<原因>」，不加这一行；样式或交互档但 issue 没有界面稿（机制上线前已在推进、或协作者建的 issue）写「对照确认稿：无（<原因>）」。
- **合并**：
  - 用户说「合并」走 `pr-merge`。迁移后 Mini 合并伙伴只接新 Mivo 仓。老仓遗留 PR 由维护者按 `rules-lib/mivo.md` 在老仓处理。其他仓由说「合并」的会话自己合：required checks 全绿、mergeable 为 CLEAN，并按「非 Mivo 仓按档位合并」取得当前 head 所需的审查结论，缺的先派 Orca Worker 补齐，再用 gh 合（2026-11-07 用户定；按档位 2026-11-30 用户定）。没有 `local-review` 检查的仓，标准照旧：当前 head 的单审和 e2e 都通过才合，不写检查。单审路由见 `rules/orca-model-routing.md`（审查 Worker 加载 `review-pr` skill，只审不合）。批准执行的换家检查由 lead 验收承担（2026-11-15 用户定）。用户自己会话开的 PR 不等用户开口，按下文「用户自己会话开的 PR 满足条件即合」一条合并（2026-12-14 用户定）。这是合并标准，不是开 PR 的门槛。`pr-merge` skill 正文更新前，以这里为准。
  - **新 Mivo 仓的合并条件（用户 2026-12-02 定）**：PR 默认各自直接指向 `main`。只有多人协作同一功能、需要先在独立分支整合完善时，才显式选择阶段集成分支 `integration/issue-<总 issue 号>`；采用该方案时，子 PR 指向该集成分支，最后用 1 个阶段 PR 进 `main`，且不按同一总 issue 的子 PR 数量强制启用（2026-12-12 maintainer-a 决定，见本文件「PR 不叠」）。合并前跟上 `main` 并解决审查讨论，当前 head 须通过 `mivo-policy`（GitHub Actions 提交状态）、`mivo-verify` 和 `review-pr`（检查运行）。授权后按本节走 squash 合并。批准分三种：
    - **仓库 admin 改自己负责的模块**：自己负责到底，不要求别人批准或做维护者确认。
    - **非 admin 触发产品门**：由仓库 admin 在 GitHub 确认 issue 或 Slack 讨论串回复「同意放行」。Slack 同步的 GitHub 署名须能核对。由代码负责人提交所需批准。
    - **非 admin 未触发产品门**：模块负责人批准并负责合并。命中其他维护者确认门时按新仓审查规则取得放行。
    - 需要批准的 PR，推送后旧批准失效，最新推送须由其他人批准。作者权限读不到时按非 admin 处理。
    - Mini 自动接单条件与批准核查见 [praise-merge 运维手册](https://github.com/PraiseZhu/ai-workspace/blob/main/tools/praise-merge/docs/operations.md#迁到-mivo-新仓)。
    - **审查取审查机放行，本地只做 e2e（2026-12-15 用户定，原技能仓 #237）**：用户原话「而且 mivo 仓是不需要本地审查的 只需要测试 mivo 仓有审查机审核」。只管新 Mivo 仓 `xindong/cindy-mivo-plugin`；老仓 `xindong/mivo-canvas-plugin` 照旧本地单审 + e2e。
      - 审查机放行：PR 当前 head 上 `review-pr` 检查结论为 success、标题不含「自动放行」，且 PR 带 `mivo-review:merge-ready` 标签。三项都满足，当前 head 的「审查」就算通过：执行会话不做本地预审，合并前也不补本地单审，本地只做 e2e。审查机没放行时不算审查通过，合并前检查拦下。
      - 通过记录写法：`prereview` 备注写「审查：放行（审查机，<review-pr 检查链接>）；e2e：通过（<Worker 或报告编号>）」。
      - 两处例外，仍要本地审查，记录写「审查：通过（<Worker 或报告编号>）」：① 当前 head 的 `review-pr` 标题含「自动放行」（维护者改受保护路径时审查机不送模型审，用户 2026-12-10 定「不能让审查机自己审自己」）；② PR 走加急 admin 合并（不等审查机放行）。
  - **非 Mivo 仓按档位合并（用户 2026-11-30 定，PraiseZhu/vigil#511）。** 新 Mivo 仓和交由维护者处理的老仓遗留 PR 不适用。
    - 档位写入与自动分档见 PraiseZhu/vigil#511 与 `m4-pro` 总管配置（合并只认 PraiseWatch 写在当前 head 上的最新 `local-review`；读取失败或 head 对不上即停下不合）。
    - 改档：只认 PraiseZhu 本人打的标签 `审查:免审`、`审查:单审`、`审查:单审+e2e`（多个取最后打的），包括他自己的 PR。执行会话、Worker 和 bot 不能改档，也不能自己降档。
    - 各档合并条件（都另需 required checks 全绿、mergeable 为 CLEAN，合并命令前重读一次档位）：免审要求 `local-review` 是 PraiseWatch 写的成功检查，不派审查 Worker；单审只派 reviewer，当前 head 单审通过；单审 + e2e 派 reviewer 和 tester，当前 head 两项都通过。单审和单审 + e2e 两档由合并会话把结论写回 `local-review`，写回成功才合；查出确认成立的 P0 / P1 / P2 写失败、不合。
    - 档位过时：检查写入后档位标签又有增删，或无法核对标签与检查的先后，按单审 + e2e 处理，不把旧的绿色检查当成免审。合并端看不到 `m4-pro` 分档配置的变化：谁把分档配置改得更严，谁就要确认下一轮巡检已在受影响的打开 PR 上写出新档位检查，确认前这些 PR 按单审 + e2e 合。
    - 生效范围以 PraiseZhu/vigil#511「上线后验证」为准；未开启的仓照旧按单审 + e2e 合。
  - **批准执行运行章程授权 lead 合并（2026-12-04 用户定，原技能仓 #92）**：这是用户说「合并」、Mivo 合并伙伴、「收尾」之外的第四种合并授权。运行章程开了自动合并（`merge.auto_request`）时，lead 不等用户说「合并」，按 `pr-merge` 自己合并本总 issue 下的子 PR，合并后关闭子 issue。三个限制，缺一不合：
    - 只限 PraiseZhu 名下的非 Mivo 仓。
    - lead 已判通过 PR 当前 head，且按「非 Mivo 仓按档位合并」一条的档位要求，审查和 e2e 已在当前 head 补齐（没有 `local-review` 检查的仓要单审和 e2e）；required checks 全绿、mergeable 为 CLEAN。
    - xindong 组织的非 Mivo 仓不走运行章程自动合：BUILD 发出的会话推进的 PR 走下一条「lead 验收通过」授权，用户自己会话开的 PR 走下文「用户自己会话开的 PR 满足条件即合」一条。新 Mivo 仓满足自动接单条件的子 PR 由合并伙伴自动合并。不满足自动接单条件的 PR，若由 BUILD 发出的会话推进，同样走下一条「lead 验收通过」授权。
    授权只覆盖该章程所属总 issue 的子 PR；章程对应的是独立 issue（没有子 issue）时，覆盖这个独立 issue 自己的 PR。不延伸到其他 PR。章程授权覆盖不到的 PR：BUILD 发出的会话由 lead 按下一条验收后授权合并，用户自己开的会话按下文「用户自己会话开的 PR 满足条件即合」一条处理。
  - **lead 验收通过授权合并（2026-12-07 用户定由 BUILD 验收；2026-12-11 用户定「你代替我授权合并」，扩到 BUILD 发出的所有会话；2026-12-12 用户定改由 lead 验收，BUILD 只验收总 issue，见 原技能仓 #174 决策表）**：这是用户说「合并」、Mivo 合并伙伴、「收尾」、批准执行运行章程之外的第五种合并授权。三层各管一层：执行会话对子 issue 对应的 PR 负责，只向 lead 汇报；lead 对总 issue 下全部子 issue 负责，lead 验收通过即代表用户授权合并和部署该子 PR；BUILD 只在 lead 做完全部子 issue、交接过来后验收总 issue，不做子 PR 的合并前验收。
    - 适用范围：BUILD 发出的会话推进的任何 PR。BUILD 发出的会话指 BUILD 开出的 lead、lead 派出的执行会话、BUILD 直接派的执行会话。不分子 PR 还是独立 issue 的 PR，也不分在哪个仓；只要不走运行章程自动合并、也不由合并伙伴自动接单，都由 lead 验收，不问用户，也不发给 BUILD。BUILD 直接派的执行会话（独立 issue，共用 BUILD）在本 issue 内负责合并前自检，按下面四项自验，不能降级审查报的 P0–P2。用户自己开的会话不适用，按下文「用户自己会话开的 PR 满足条件即合」一条处理。没有 CI 的仓也不适用，合并仍找用户。
    - 拍板（2026-12-11 用户定「都由你来决策」；2026-12-12 用户定执行会话只向 lead 汇报）：执行会话要拍板时（请示、待定问题、依赖被关成「不做」后怎么办等）发给 lead，不问用户；lead 按已有规则和用户以往的决定自己定，要改总 issue 范围或自己定不了的再发给 BUILD（BUILD 直接派的执行会话只发给 BUILD）。BUILD 按已有规则和用户以往的决定自己定。只有四类事由 BUILD 攒在一起转给用户：admin 合并、跳过门禁、改 CI，以及只能用户本人做的操作（登录、建令牌、付费）。
    - 合并前验收与四项条件：lead 核对四项（缺一不授权）：① PR 当前 head 已过 lead 判定；② 当前 head 的审查与 e2e 无 P0–P2（有 `local-review` 检查的按档位，没有的按单审 + e2e；新 Mivo 仓的审查取当前 head 的审查机放行、本地只看 e2e，通过记录写法和两处例外见「新 Mivo 仓的合并条件」里「审查取审查机放行」一条）；③ required checks 全绿；④ issue 验收条目（SC）有证据。四项都满足即授权合并，并写明判定的 head；head 变了要重判。审查报的 P0、P1 不能降级；lead 把 P2 判为 P3 时，把理由写进子 issue 的决策表。不满足就把修复要求退回执行会话。
    - 执行与边界：合并由 lead（BUILD 直接派的执行会话由它自己）按 `pr-merge` 执行。新 Mivo PR 通过 lead 验收后交合并伙伴，请求里的 `authorization_text` 附上 lead 的验收结论（含判定的 head）和本条用户决定。已有自动合并不变（PraiseZhu 非 Mivo 子 PR 按运行章程自动合；满足「新 Mivo 仓的合并条件」中自动接单条件的新 Mivo PR 由合并伙伴自动合）。各仓真实门禁（CI、分支保护、审查放行、合并伙伴规则）照旧生效。合并后部署（2026-12-07 用户定，2026-12-11 随合并授权扩范围，2026-12-12 改由 lead 验收）：BUILD 发出的会话推进的 PR，合并后需要部署才生效的（合并伙伴、审查机、五机同步等），lead 验收（含章程自动合并前补齐的审测）通过即视为用户授权部署，不再等用户当次点名；只走该仓已有部署入口（`deploy-live`、仓库自带脚本、伙伴换版流程），部署后拿首轮真实运行证据，失败按该入口回滚并报告用户；不扩到未过 lead 验收的改动和其他服务。加急 admin 合并、跳过门禁、改 CI 仍要用户当次点名；手测仍放在全部合入后、关总 issue 前。
  - **用户自己会话开的 PR 满足条件即合（2026-12-14 用户定，PraiseZhu/ai-workspace#223）**：这是用户说「合并」、Mivo 合并伙伴、「收尾」、批准执行运行章程、lead 验收通过之外的第六种合并授权。用户原话：「你为何还要我来催？你不合并么」，随后在确认卡片选「改，以后由你合」。
    - 适用范围：新 issue 不适用。仅限归属检查生效前已开着的 PR 和配置列明的例外。用户自己开的会话（不是 BUILD 发出的会话）所开的 PR，仓库在 PraiseZhu 或 xindong 名下。不含 Mivo 老仓 `xindong/mivo-canvas-plugin` 和 `makecindy/cindy`，这两个仓照旧：老仓按 `rules-lib/mivo.md` 交维护者，`makecindy/cindy` 等用户说「合并」。BUILD 发出的会话仍按上面的运行章程和「lead 验收通过」两条。
    - 合并条件（缺一不合，合并命令前在当前 head 上再核一次）：① required checks 全绿；② mergeable 为 CLEAN；③ 当前 head 的审查与 e2e 通过，有 `local-review` 检查的仓按「非 Mivo 仓按档位合并」的档位，没有的要单审和 e2e，缺的先派 Orca Worker 补齐；新 Mivo 仓的审查取当前 head 的审查机放行、本地只补 e2e，通过记录写法和两处例外见「新 Mivo 仓的合并条件」里「审查取审查机放行」一条；审查报的确认成立的 P0–P2 修完后在新 head 重审。
    - 谁来合：开 PR 的会话按 `pr-merge` 自己合，不再等用户说「合并」。新 Mivo 仓 `xindong/cindy-mivo-plugin` 不自己合：确认 PR 正文已写好「合并顺序」行后，按 `pr-merge` 把 `praise-merge/request@1` 请求交合并伙伴，请求的 `authorization_text` 写明本条用户决定、用户原话和判定的 head。
    - 开工卡里用户当次确认的授权单只限本任务、仓库和具体操作。按章程逐条核实，匹配且证据齐全才照单做并记条号。未覆盖、读不懂或收回授权后恢复逐项问。管理员合并和改 CI 两个开关默认关。不得放宽失败的测试、审查或自动检查，不得超支、不可逆删除、强推主干或代用户越权外发。无 CI 必须有全量本测、独立审查、端到端三份通过结果。仅停运服务阻塞且其他全过才可按单申请管理员合并。本人仓改 CI 不得删减必过项或测试数。本机误拦只放写入 PR 的那一项，任务和正文检查须先通过。
    - 授权单未覆盖时，不合或仍要用户点名：PR 还是 Draft 的不合；当前 head CI 没全绿的不合；会话还在改这个 PR（有没推送的改动或没处理完的审查意见）的不合；admin 合并、跳过门禁、改 CI 仍要用户当次点名。没有 CI 的仓不适用，合并仍找用户。
    - 合并后部署：本条只授权合并。合并后要部署才生效的生产服务，仍按全局规则「授权与执行」处理。
  - **「收尾」包含合并（2026-11-14 用户定）**：用户在当前 session 说「收尾」「全部收尾」或「收尾都收掉」时，若本 session 负责 PR，视为同时授权把这些 PR 按本节合并并完成合并后的部署；直接调用 `pr-merge` skill，把用户原话写进请求。新 Mivo 仓把 `praise-merge/request@1` 请求交给 Mini 合并伙伴，由伙伴按 Mivo 合并顺序和上线流程处理。老仓遗留 PR 报给用户，由维护者按 `rules-lib/mivo.md` 在老仓处理。其他仓先按「非 Mivo 仓按档位合并」一条的档位核对当前 head 所需的审查（没有 `local-review` 检查的仓看单审和 e2e），都满足后由本 session 自动合并，再按目标仓已有部署入口部署。目标仓没有可核实的部署入口时报告未部署，不猜命令。授权只覆盖当前任务和 session，不延伸到其他 PR 或未来会话。
  - 单审只报本 PR 引入、或让行为比 base 更差的问题；base 上同样触发的列为既有问题，不算 P 级，派工包要写明这条口径（2026-11-13 用户定）。合进 base 只同步了分支、PR 自身 diff 逐字不变时，单审和 e2e 只需在新 head 上轻量复核（核对 diff 未变、和新进 base 内容有无相互影响，再重跑受影响测试），做法见 `pr-merge` 第 4 节（2026-11-13 用户定）。
  - 合并、发布、部署授权边界见 `rules/pr-submit-gate.md`「授权和完成」与 `rules/autonomous-execution.md`（另认上述运行章程、lead 验收与「用户自己会话开的 PR 满足条件即合」三条授权；无当次授权不用 admin 强合）。
  - 不替别人提交 Approve；`shell/gh-body-guard.sh` 在 gh 包装路径拦截代审和越界流程。
- **PR 不叠。** `shell/gh-body-guard.sh` 校验 gh 流程的 base，PR 从最新 `main` 开出，基于 #X 的草稿开工，等 #X 合入后再验收。Lead 复判并通知执行会话后才能送验，合并顺序不变。目标仓规则明文规定的阶段集成分支（如老 Mivo 仓 `xindong/mivo-canvas-plugin` 的 `integration/<阶段>`）不算叠 PR，按该仓规则执行。新 Mivo 仓 `xindong/cindy-mivo-plugin` 的 PR 默认直接指向 `main`；只有多人协作同一功能、需要先在独立分支整合完善时，才可显式使用阶段集成分支 `integration/issue-<总 issue 号>`，子 PR 指向该集成分支，最后用 1 个阶段 PR 把集成分支合进 `main`，不按同一总 issue 的子 PR 数量强制启用。批准执行的运行章程写明允许预开工时，下游子 issue 可以在上游有唯一可信草稿后先开发，做法是把上游 PR 的分支合进自己的分支；PR 的目标分支仍是 `main` 或该仓的阶段集成分支，不指向上游 PR 的分支，并保持 Draft 到上游合入、同步目标分支且 CI 全绿。章程没写就不预开工。只是上线有先后：并行开发，按顺序合，排在后面的先同步 `main` 再转 Ready。会改同一个文件的串行，或合成一个子 issue。合并顺序写成「#A 先进 main，#B 再合」。

## 等待 CI

- 等 CI、本地预检、长测试时，在本轮前台等到结果（或用工具自带的等待），不把等待放进后台后就结束本轮。等 GitHub CI 用 `node ~/AI-Agent/Claude/capabilities/source/scripts/wait-ci.mjs --repo <owner/name> --pr <号> [--head <sha>] [--allow-pending <检查名,…>]`，不手写 `for … sleep` 轮询（2026-11-18 用户定，全入口通用）：单次最多等 270 秒、每 30 秒打一行进度，最后只回一行结论；退出码 0 全过、1 有失败、2 还没跑完（再调一次接着等）、3 PR 版本变了、4 参数或 gh 出错。

## 公开仓开 PR 与写评论

- **公开仓脱敏红线（2026-12-16 定，PraiseZhu/ai-workspace#243）。** 在公开仓（含 `PraiseZhu/ai-workspace`、`PraiseZhu/Review-PR` 等）开 PR、建改 issue、写评论或贴验证输出前，先确认不写会话编号、设备编号、内网地址、个人邮箱、私有仓内部细节（以及账号编号、同事账号、飞书编号、内部域名、密钥键名与路径）；真实值只放本机配置 `~/.config/ai-workspace/local-values.json`，不进代码、文档或正文；要引用私有信息时只写私有仓 issue 链接。推送前确认密钥扫描与敏感路径检查通过。

## 工作台工程归属
Claude Code、Codex、Pi、Antigravity 和伙伴都可以讨论、调研、写方案、查重开单并回传链接。请求执行或直接开 PR 时先查根任务的 BUILD 章程和派发记录。普通会话建单后只入板，由看板派单统一发给 BUILD。普通会话到此停止，开单不授予开工权限。只有 BUILD 已派的执行链可继续。

BUILD 按根任务查重。收到「请接管」先核授权、原 PR 和会话，离线或送达未知先对账。给原会话补 direct 章程，独立单验收人填 BUILD，保留分支和派发记录。单 PR 由执行会话核对当前提交的独立审查、端到端测试和 CI，按原授权合并、按需部署并取证后交 BUILD 验收。返工、回补、回退和替换 PR 仍由原会话处理。仅新增独立交付才由 BUILD 将根单升级为总单，保留已合记录，由唯一 Lead 验尚未合入的 PR，缩减后仍由原 Lead 收尾。BUILD 只验总目标、集成结果和完整交付证据，缺项或巡检异常退回 Lead，不代合。

独立单由 BUILD 直派一个执行会话。BUILD 在 direct 章程中把 `lead_session` 填为执行会话地址，`acceptor_session` 填为 BUILD 地址。执行会话自检、合并、按需部署并取证后交 BUILD 验收。总单仍由各自的 lead 推进，BUILD 验收总单。
