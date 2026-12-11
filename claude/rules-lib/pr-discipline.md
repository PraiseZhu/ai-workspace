# PR 纪律

- **只改当次点名的仓。** 裁决拆仓、诊断遗留都不算开 PR 授权；要动其它仓先问。
- PR 按目标仓当前规则、实际 CI／分支保护和用户当次要求验证；不跳过、不删断言、不弱化守卫来制造通过。本地没有全局三审；`submit-pr` 已归档，不调用、不恢复。本机对话说「提交 pr」「开 pr」走 `thread-to-pr` 的 `pr.md` 本机模式；Slack `@Cindy` 提的改动需求走 `thread-to-pr` Slack 模式转交 BUILD 主会话推进，不再在线程里等「开 pr」（2026-12-09 定）。创建、推送、转 Ready、合并按各自授权，同任务已覆盖的不重复问。边界见 `rules/pr-submit-gate.md`。开 PR、写正文或转 Ready 时先读 `global-rules/task-issue-detail.md` 第 3 条。
- 提前开 PR 默认 Draft 的只有 Mivo 仓（见 `rules-lib/mivo.md`）；其他仓按目标仓规则。
- **转正式后由原会话跟进到底（2026-11-26，PraiseZhu/vigil#488：原会话跟进由用户定，插件开关与总管分工按该 issue 计划默认；适用所有仓）。** 开 PR 的会话转正式后用 GitHub 插件跟进到合并或关闭；各台电脑的 GitHub 插件开关「发完自动跟进」保持开启。常驻机上的 PR 总管只做发现、零消耗杂活、安排跟进方和通知，不改代码、不合并；没有原会话或原电脑离线时的接管与停手见 `rules-lib/mivo.md`「Mivo PR 生命周期门禁」第 3 条。
- **skill 与习惯配置仓改动也走 PR（2026-11-07 用户定，2026-11-22 更新）。** skill、规则与习惯配置、规则脚本等 realpath 在 git 仓里的能力（如 `PraiseZhu/project-skills`、`PraiseZhu/ai-workspace`、`PraiseZhu/Review-PR`、`PraiseZhu/praise-merge`），改动一律开分支、开 PR，CI 绿后再合入，不直接推 main；合入仍按合并授权执行。合入后按 `rules-lib/distribution.md` 的五机同步分发，离线设备上线后补齐。
- **PR 按三档附界面证据（2026-11-04 用户定，2026-11-29 改成三档，2026-12-03 用户定三问判档；所有仓、所有作者）。** 界面指用户看到或操作到的东西：界面、画布绘制观感、提示和文案、面板与设置页、快捷键等。证据写在 PR 正文「界面证据」段，第一行写档位；目标仓模板自带「效果展示」这类段时，写在那一段。
  - 不涉及：用户看不到也操作不到任何变化。写「不涉及：<原因>」。
  - 样式（交截图）：只改静态外观——颜色、间距、字号、图标、文案、固定布局或位置。交「改前 | 改后」并排截图，写明截图环境和没覆盖的场景。
  - 交互（交 demo）：下面三问任一为「是」。1. 改完后，有没有哪个部件多了、少了，或换了一种样子（选中、禁用、隐藏、出错、加载中、空白等状态）？2. 有没有从一个界面进到另一个界面再回来（打开面板、弹窗、进子页、返回）？3. 用户要连续操作几步才能看到这次改动的结果（需要闭环的完整流程）？三问都「否」就是样式档；拿不准按交互档。交互档贴改前 / 改后截图，再附 demo。
  - 三问任一为「是」，就主动调用 `qa-hifi-demo` skill（qa 测试）做 demo，不等用户说「qa 测试」。
  - demo 要求：用产品真实的样式和部件，看起来像真界面。每条流程从真实入口点进去，不用旁边一排测试按钮代替。版本、开关这类环境条件放在画面外的顶栏。issue 里列的每种部件样子都有对应一页。
  - 例子（xindong/mivo-canvas-plugin）：PR #3012 只是按钮挪位置，交截图；PR #3065 新开关改变切换行为，交 demo；PR #3059 组员多了自己的加号，交 demo。反例：PR #3087 的 demo 是一排控制按钮加示意图，看不出真实界面和完整流程，不合格。
  - 定档时机：写 issue 的一方（开 issue、批准执行的 lead、自己开 issue 的执行会话）开工前在子 issue「界面与交互预期」写定档位、形态清单、流程清单。执行方照单交付。做完发现档位不对，先改 issue 再改 PR（见 `global-rules/task-issue-detail.md` 第 6 条）。验收方拿这张单逐项对照。
  - demo 一律用 `node "$HOME/AI-Agent/Claude/projects/Project PR Demos/bin/pr-demos.mjs" add ...` 存进总站，按它打印的步骤用 XD Sites 发布。PR 里贴它打印的本 PR 地址（`https://pr-demos.workers.xd-sites.com/#/<owner>/<repo>/pr-<号>`），不贴总站首页。
  - 没有实机时，截图可以用 HTML 模拟：样式、颜色、文案取代码里的真实值，注明出处（文件:行），写明「HTML 模拟，非实机截图」。它不代替 issue 里要求的实机截图。
  - lead 验收和合并前核对都查这一项，缺了就判「要改」，不转 Ready、不合并。
- **合并**：
  - 用户说「合并」走 `pr-merge`。迁移后 Mini 合并伙伴只接新 Mivo 仓。老仓遗留 PR 由维护者按 `rules-lib/mivo.md` 在老仓处理。其他仓由说「合并」的会话自己合：required checks 全绿、mergeable 为 CLEAN，并按「非 Mivo 仓按档位合并」取得当前 head 所需的审查结论，缺的先派 Orca Worker 补齐，再用 gh 合（2026-11-07 用户定；按档位 2026-11-30 用户定）。没有 `local-review` 检查的仓，标准照旧：当前 head 的单审和 e2e 都通过才合，不写检查。单审按 `~/.claude/rules/orca-model-routing.md` 选择审查路由，审查 Worker 加载 `review-pr` skill，只审不合（2026-11-18 用户定）。批准执行的换家检查由 lead 验收承担（2026-11-15 用户定）。这是合并标准，不是开 PR 的门槛。`pr-merge` skill 正文更新前，以这里为准。
  - **新 Mivo 仓的合并条件（用户 2026-12-02 定）**：PR 默认指向 `main`；大功能（同一总 issue 有 3 个及以上子 PR）的子 PR 指向阶段集成分支 `integration/issue-<总 issue 号>`，最后用 1 个阶段 PR 进 `main`（2026-12-11 用户定，见本文件「PR 不叠」）。合并前跟上 `main` 并解决审查讨论，当前 head 须通过 `mivo-policy`（GitHub Actions 提交状态）、`mivo-verify` 和 `review-pr`（检查运行）。授权后按本节走 squash 合并。批准分三种：
    - **仓库 admin 改自己负责的模块**：自己负责到底，不要求别人批准或做维护者确认。
    - **非 admin 触发产品门**：由仓库 admin 在 GitHub 确认 issue 或 Slack 讨论串回复「同意放行」。Slack 同步的 GitHub 署名须能核对。由代码负责人提交所需批准。
    - **非 admin 未触发产品门**：模块负责人批准并负责合并。命中其他维护者确认门时按新仓审查规则取得放行。
    - 需要批准的 PR，推送后旧批准失效，最新推送须由其他人批准。作者权限读不到时按非 admin 处理。
    - Mini 自动接单作者只限 `PraiseZhu`（2026-12-08 用户定），须有有效「合并顺序」及 PraiseBuild 在当前提交推送后打的 `mivo-review:merge-ready`。维护者放行可代替该标签。手动请求同样核查批准条件：非 admin 作者须有当前提交的批准，以及推送后由 `github-actions[bot]` 打的 `review:merge-ready`。后者和六个 `status:*` 标签归新仓检查维护。时间和批准证据按 [praise-merge 运维手册](https://github.com/PraiseZhu/praise-merge/blob/8e7c54ae5a693f780c552012e81be297823dbed0/docs/operations.md#迁到-mivo-新仓)核查。
  - **非 Mivo 仓按档位合并（用户 2026-11-30 定，PraiseZhu/vigil#511）。** 新 Mivo 仓和交由维护者处理的老仓遗留 PR 不适用。
    - 谁写档位：常驻机（`m4-pro`）上的 PR 总管用 GitHub App PraiseWatch，在 PR 当前 head 上写名为 `local-review` 的检查，档位记在检查里（免审 / 单审 / 单审 + e2e）。合并流程只认 PraiseWatch 写在当前 head 上的最新一条；读取失败或 head 对不上就停下不合，不能当作没有检查。
    - 档位怎么定：按改动文件自动分，一个 PR 取所有文件里的最高档。免审：只改文档、说明、注释、issue / PR 模板；只要单审：改代码但不碰对外行为；单审 + e2e：会运行、影响用户的路径。拿不准往高档算。分档清单放在 `m4-pro` 的总管配置里，不放进被审的仓，PR 的改动本身改不了档位。
    - 改档：只认 PraiseZhu 本人打的标签 `审查:免审`、`审查:单审`、`审查:单审+e2e`（多个取最后打的），包括他自己的 PR。执行会话、Worker 和 bot 不能改档，也不能自己降档。
    - 各档合并条件（都另需 required checks 全绿、mergeable 为 CLEAN，合并命令前重读一次档位）：免审要求 `local-review` 是 PraiseWatch 写的成功检查，不派审查 Worker；单审只派 reviewer，当前 head 单审通过；单审 + e2e 派 reviewer 和 tester，当前 head 两项都通过。单审和单审 + e2e 两档由合并会话把结论写回 `local-review`，写回成功才合；查出确认成立的 P0 / P1 / P2 写失败、不合。
    - 档位过时：检查写入后档位标签又有增删，或无法核对标签与检查的先后，按单审 + e2e 处理，不把旧的绿色检查当成免审。合并端看不到 `m4-pro` 分档配置的变化：谁把分档配置改得更严，谁就要确认下一轮巡检已在受影响的打开 PR 上写出新档位检查，确认前这些 PR 按单审 + e2e 合。
    - 生效范围：只有在 `m4-pro` 总管配置里开启分档的仓才有 `local-review` 检查。先在 PraiseZhu/vigil、PraiseZhu/ai-workspace 试点，开启时间以 PraiseZhu/vigil#511「上线后验证」为准，要等 PraiseZhu/project-skills#54（合并端核对档位是否过时）合入后才开启。没开启的仓照旧按单审 + e2e 合。
  - **批准执行运行章程授权 lead 合并（2026-12-04 用户定，PraiseZhu/project-skills#92）**：这是用户说「合并」、Mivo 合并伙伴、「收尾」之外的第四种合并授权。运行章程开了自动合并（`merge.auto_request`）时，lead 不等用户说「合并」，按 `pr-merge` 自己合并本总 issue 下的子 PR，合并后关闭子 issue。三个限制，缺一不合：
    - 只限 PraiseZhu 名下的非 Mivo 仓。
    - lead 已判通过 PR 当前 head，且按「非 Mivo 仓按档位合并」一条的档位要求，审查和 e2e 已在当前 head 补齐（没有 `local-review` 检查的仓要单审和 e2e）；required checks 全绿、mergeable 为 CLEAN。
    - xindong 组织的非 Mivo 仓不走运行章程自动合：BUILD 发出的会话推进的 PR 走下一条「BUILD 验收通过」授权，其他情况仍要用户说「合并」。新 Mivo 仓满足自动接单条件的子 PR 由合并伙伴自动合并。不满足自动接单条件的 PR，若由 BUILD 发出的会话推进，同样走下一条「BUILD 验收通过」授权。
    授权只覆盖该章程所属总 issue 的子 PR；章程对应的是独立 issue（没有子 issue）时，覆盖这个独立 issue 自己的 PR。不延伸到其他 PR。章程授权覆盖不到的 PR：BUILD 发出的会话发给 BUILD 做合并前验收（见下一条），用户自己开的会话仍要用户说「合并」。
  - **BUILD 验收通过授权合并（2026-12-07 用户定；2026-12-11 用户定「你代替我授权合并」，扩到 BUILD 发出的所有会话）**：这是用户说「合并」、Mivo 合并伙伴、「收尾」、批准执行运行章程之外的第五种合并授权。三层各管一层（BUILD 对总 issue 负责，并验收自己开出的 lead 的工作；lead 对子 issue 负责；执行会话对子 issue 对应的 PR 负责）；BUILD 验收通过即代表用户授权合并。
    - 适用范围：BUILD 发出的会话推进的任何 PR。BUILD 发出的会话指 BUILD 开出的 lead、lead 派出的执行会话、BUILD 直接派的执行会话。不分子 PR 还是独立 issue 的 PR，也不分在哪个仓；只要不走运行章程自动合并、也不由合并伙伴自动接单，都发给 BUILD 做合并前验收，不问用户。用户自己开的会话不适用，仍按原有规则等用户说「合并」。
    - 拍板找 BUILD（2026-12-11 用户定「都由你来决策」）：BUILD 发出的会话要拍板时（请示、待定问题、依赖被关成「不做」后怎么办等），发给 BUILD，不问用户。BUILD 按已有规则和用户以往的决定自己定。只有四类事由 BUILD 攒在一起转给用户：admin 合并、跳过门禁、改 CI，以及只能用户本人做的操作（登录、建令牌、付费）。
    - 合并前验收与四项核对：由 lead 发给 BUILD 验收（BUILD 直接派的执行会话由它自己发），BUILD 核对四项（缺一不通过）：① PR 当前 head 已过 lead 判定（没有 lead 时由 BUILD 自己判）；② 审查和 e2e 在当前 head 通过（有 `local-review` 检查的按档位，没有的按单审 + e2e）；③ required checks 全绿；④ issue 验收条目有证据。通过就回复发起方「验收通过，授权合并」，并写明 head；head 变了要重验。不通过就把修复要求退回发起方。
    - 执行与边界：合并仍由发起方（lead，或 BUILD 直接派的执行会话）按 `pr-merge` 执行。新 Mivo PR 通过 BUILD 验收后交合并伙伴，请求里的 `authorization_text` 附上 BUILD 的验收结论和本条用户决定。已有自动合并不变（PraiseZhu 非 Mivo 子 PR 按运行章程自动合；满足「新 Mivo 仓的合并条件」中自动接单条件的新 Mivo PR 由合并伙伴自动合）。各仓真实门禁（CI、分支保护、审查放行、合并伙伴规则）照旧生效。合并后部署（2026-12-07 用户定，2026-12-11 随合并授权扩范围）：BUILD 发出的会话推进的 PR，合并后需要部署才生效的（合并伙伴、审查机、五机同步等），独立验收（BUILD 验收，或章程自动合并前 lead 补齐的审测）通过即视为用户授权部署，不再等用户当次点名；只走该仓已有部署入口（`deploy-live`、仓库自带脚本、伙伴换版流程），部署后拿首轮真实运行证据，失败按该入口回滚并报告用户；不扩到未过独立验收的改动和其他服务。加急 admin 合并、跳过门禁、改 CI 仍要用户当次点名；手测仍放在全部合入后、关总 issue 前。
  - **「收尾」包含合并（2026-11-14 用户定）**：用户在当前 session 说「收尾」「全部收尾」或「收尾都收掉」时，若本 session 负责 PR，视为同时授权把这些 PR 按本节合并并完成合并后的部署；直接调用 `pr-merge` skill，把用户原话写进请求。新 Mivo 仓把 `praise-merge/request@1` 请求交给 Mini 合并伙伴，由伙伴按 Mivo 合并顺序和上线流程处理。老仓遗留 PR 报给用户，由维护者按 `rules-lib/mivo.md` 在老仓处理。其他仓先按「非 Mivo 仓按档位合并」一条的档位核对当前 head 所需的审查（没有 `local-review` 检查的仓看单审和 e2e），都满足后由本 session 自动合并，再按目标仓已有部署入口部署。目标仓没有可核实的部署入口时报告未部署，不猜命令。授权只覆盖当前任务和 session，不延伸到其他 PR 或未来会话。
  - 单审只报本 PR 引入、或让行为比 base 更差的问题；base 上同样触发的列为既有问题，不算 P 级，派工包要写明这条口径（2026-11-13 用户定）。合进 base 只同步了分支、PR 自身 diff 逐字不变时，单审和 e2e 只需在新 head 上轻量复核（核对 diff 未变、和新进 base 内容有无相互影响，再重跑受影响测试），做法见 `pr-merge` 第 4 节（2026-11-13 用户定）。
  - 合并、发布、对外播报、生产部署都要当次授权（合并另认上面的运行章程授权与 BUILD 验收授权；BUILD 发出的会话推进的 PR 经独立验收通过后的合并后部署见上一条及 `global-rules/CLAUDE.md`「授权与执行」）；提交 PR 不等于授权合并，CI 绿或 MERGEABLE 也不是授权。加急 admin 合并、跳过门禁、改 CI 须用户当次点名，没有当次授权不用 admin 绕过规则强合。
  - 除非用户明确要求，不用审查账号 PraiseZhu 对别人的 PR 提交 Approve。
- **PR 不叠。** 所有 PR 从最新 main 开分支、指向 main，不用另一个 PR 的分支当 base（批准执行的后一批等前一批合进 main 再派）。目标仓规则明文规定的阶段集成分支（如老 Mivo 仓 `xindong/mivo-canvas-plugin` 的 `integration/<阶段>`）不算叠 PR，按该仓规则执行。例外（2026-12-11 用户定，PraiseZhu/project-skills#143）：新 Mivo 仓 `xindong/cindy-mivo-plugin` 的大功能（同一总 issue 有 3 个及以上子 PR）默认走阶段集成分支 `integration/issue-<总 issue 号>`，子 PR 指向该集成分支，不算叠 PR；最后用 1 个阶段 PR 把集成分支合进 main。少于 3 个子 PR 的仍直接指向 main。要用另一个子 issue 新写的代码，就等它合进 main 再开工。例外（2026-11-14 用户定，PraiseZhu/approve-exec#107 合入后才生效）：批准执行的运行章程写明允许预开工时，下游子 issue 可以在上游 PR 被 lead 判通过后先开发，做法是把上游 PR 的分支合进自己的分支；PR 的目标分支仍是 main 或该仓的阶段集成分支，不指向上游 PR 的分支，并保持 Draft 到上游合入、同步目标分支且 CI 全绿。章程没写就不预开工。只是上线有先后：并行开发，按顺序合，排在后面的先同步 main 再转 Ready。会改同一个文件的串行，或合成一个子 issue。合并顺序写成「#A 先进 main，#B 再合」。

## 等待 CI

- 等 CI、本地预检、长测试时，在本轮前台等到结果（或用工具自带的等待），不把等待放进后台后就结束本轮。等 GitHub CI 用 `node ~/AI-Agent/Claude/capabilities/source/scripts/wait-ci.mjs --repo <owner/name> --pr <号> [--head <sha>] [--allow-pending <检查名,…>]`，不手写 `for … sleep` 轮询（2026-11-18 用户定，全入口通用）：单次最多等 270 秒、每 30 秒打一行进度，最后只回一行结论；退出码 0 全过、1 有失败、2 还没跑完（再调一次接着等）、3 PR 版本变了、4 参数或 gh 出错。
