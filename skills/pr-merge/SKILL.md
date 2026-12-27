---
name: pr-merge
description: 触发词「合并」：消息就是「合并」本身，或「合并」后面跟 PR 号 / 链接；当前 session 说「收尾」「全部收尾」「收尾都收掉」且有本 session 负责 PR 时同走合并与部署。Mivo 仓交 Mini 合并伙伴，其他仓由本会话用 gh 合（缺单审/e2e 补齐，有 local-review 按档补审），缺项不合。「合并这两个文件」「合并分支冲突」这类说法不是触发。
---

# pr-merge：Mivo PR 交合并伙伴，其他仓 PR 由本会话自己合

Claude Code、Codex、Pi、Antigravity 和伙伴都可以讨论、调研、写方案、查重开单并回传链接。请求执行或直接开 PR 时先查根任务的 BUILD 章程和派发记录。普通会话把链接和已有授权交给 BUILD 后停止，开单不授予开工权限。继续前用 `check-pr-issue.sh <任务引用> --build-owner <目标仓>` 核对归属。普通新任务只由 BUILD 已派的执行链继续。生效前已开的 PR 和配置列出的例外仍按原合并授权与专仓渠道处理。

先读 `~/.claude/rules-lib/pr-discipline.md` 的合并规则。

用户在本 session 说「合并」，或说「收尾」「全部收尾」「收尾都收掉」且本 session 负责 PR，就是**授权**本 session 负责的全部 PR 按各仓的合并标准被安全合并；收尾触发同时授权合并后的部署。授权 7 天有效，只覆盖当前任务和 session。说过「合并」或收尾后 PR 又改了，授权仍有效，但单审和 e2e 要按新 head 重做。

批准执行运行章程也可授权 lead 合并本次 PraiseZhu 或 xindong 名下非 Mivo 仓的子 PR。lead 模式用 `batch.mjs merge-request` 核对通过裁决对应的 `head`；direct 模式必须有当前 head 上同时写明审查与 e2e 通过的 `prereview`。两路都只处理这次脚本核准的 PR，按第 4 节当前 `local-review` 档位完成所需单审和 e2e。紧挨合并前再跑一次 `merge-request`，返回的 head 须等于已审查和测试的 head，交给 `--match-head-commit`。

lead 的通过裁决可授权合并（当前 head 绑定）。执行合并前仍须先过第 3 节 `build-request.mjs` 预校验与排除名单检查；Mivo PR 照旧按第 3、5 节交合并伙伴，`notify_session` 填 lead 跨电脑地址，`authorization_text` 附上用户授权原话；其他允许的非 Mivo 仓由 lead 按第 3、4 节执行。`admin`、跳过门禁、改 CI 不在此授权范围内，仍须用户当次点名。

按仓分两路（用户 2026-11-08 定）：

- **Mivo PR**（`xindong/mivo-canvas-plugin`、`xindong/cindy-mivo-plugin`）：交给合并伙伴，由它的引擎核对门禁后合并（第 3、5 节）。本 skill 对 Mivo PR 只负责交接：不合并、不入队、不改 PR。
- **其他仓 PR**：本会话自己用 `gh` 合（第 4 节）。有 `local-review` 时按档位补审查；没有时，缺单审或 e2e 时本会话派 Orca reviewer / tester 补齐，通过再合。缺项或补不齐就不合，在回复里报缺项。

拿不准的 PR 不交也不合，写进回复退回给用户。

## 1. 列出本 session 负责的 PR

候选来源，按可信度从高到低：

1. 本 session 里自己开的 PR，或自己推送过提交的 PR。
2. session 标题里的 `#<PR号>`。
3. 本 session 跟进的 issue 关联的 PR。

用户在「合并」后面点了 PR 号或链接时，只处理这些。

完成标准：每个候选都写成 `owner/repo#号`，并且能说出它为什么归本 session 负责。说不出来的不处理，在回复里列为「不确定是否归本 session」。

## 2. 定合并顺序

按本 session 已知的依赖写 `after`：B 要用 A 新写的代码，或者 issue 的并行 / 串行原则写了「#A 先进 main，#B 再合」，就给 B 写 `after: ["owner/repo#A"]`。互不依赖的 PR 不写 `after`：交给伙伴的由引擎并行处理，本会话直接合的按列出顺序逐个处理。

## 3. 生成请求并分路

沿用原请求和授权。恢复时如已有第 4 节的读取结果，在对应 prs 条目传入原样的 `review`，仅供直接合入方定位证据。缺失、目标或提交不符时按原检查复核，不凭请求放行。上游版本取原复判 `refresh.upstream` 的版本和指纹，登记时用 `--upstream <逗号分隔的上游合入提交>` 引用已有版本，不能拿指纹当提交，未记录就写未知。合并伙伴请求字段不变，已合提交仅取 GitHub 确认已合后的 `merge_commit_sha`。

合并例外只限本人原件列明的对象和动作。管理员合并和改 CI 两个开关默认关。不得放宽失败的测试、审查或自动检查，不得超支、不可逆删除、强推主干或代用户越权外发。无 CI 或停运服务例外，在 prs 对应项的 exception 写 root、action、head 和原件引用 ref，另附原件绑定的 operator、taskVersion、requestedAt、conditions。scope 来自当次 merge-request，含 root、task、base、head。target 为小写仓名加井号和 PR 编号。例外不授权部署。

build-request 重新读取正式 PR 的分支、唯一任务行与提交。输出的 basis 只供记录，不可作为执行凭据。执行前重新跑 merge-request 和审测门禁，由受信宿主调用 scripts/gates/authorization.mjs 的 submitException，原子核对状态版本并占位后才能按原仓规则操作。原件明确绑定旧提交时须取得覆盖新提交的依据。普通授权按原语义更新审测即可。宿主缺少独立原件、最新门禁快照或跨机原子提交能力时停该例外，禁止改走裸命令。

### 受管入口和外部边界

| 入口与执行者 | 独立依据和拦截点 | 残余风险 |
|---|---|---|
| 看板、BUILD 直派、总单与接管 | dispatch 仅返回撤销标记，start 原样传递请求，batch 重读任务关系和目标 | 消息和章程副本不证明本人授权 |
| 合并执行者的管理员合并、无 CI 例外 | 宿主回读原件、当前章程、实际条件与审测版本。build-request 拒绝未核例外 | CLI 无原件适配器。Mivo 仍走专仓伙伴，未改伙伴服务 |
| Shell 的 gh 包装函数 | 正文、分支及流程门禁拒绝自填跳过开关，受管仓管理员合并无读取器就停 | 未加载函数、第三方仓、直接调用二进制和平台 API 不受此函数约束 |
| Claude 的 PreToolUse | gh-body-guard.js 检查可识别的命令文本，拦截直接调用、常见命令前缀、重定向及静态子命令中的管理员合并和自填正文豁免 | 仅做静态筛查，不能完整解析 Shell 语法、别名、动态拼接和外部脚本。Codex、Pi、Antigravity 和应用调用不推定加载此钩子 |
| 改 CI、跳过本地门禁 | to-build 依据独立回读分流，缺证据仅请示，Shell 不接受自填发布分支豁免 | 文件写入、其他工具的跳检参数与仓外权限没有统一拦截 |
| 部署和发布 | 执行者按仓库既有部署授权和发布审批逐项复核 | 包括 tools/praise-merge/scripts/deploy.sh 在内的独立脚本未接入，只有流程约束 |
| 付费和不可撤回外发 | 操作者按当次本人明确指令核对对象、金额或收件人 | 本次未发现共用执行器。应用、邮件、消息及第三方服务未强制接入 |

只读运行 `node scripts/gates/authorization-report.mjs` 分别对比已安装的 Shell、钩子、原件核验器和执行模块，缺失或不一致时非零退出。另在当前 zsh 用 `type -w gh` 和 `[[ ${functions[gh]} == *_gh_flow_guard_check* ]]` 核对调用。只有执行回执能证明实际动作。未取到自然样本时单列，不发起真实高影响操作取证。

把候选写进一个输入文件，交给脚本预校验、读取 head 并分路：

```sh
node <本 skill 目录>/scripts/build-request.mjs --input <输入.json>
```

`<本 skill 目录>` 写绝对路径。经 Cindy 远程工作区执行时，`node` 可能对 skill 目录下的脚本报 `MODULE_NOT_FOUND`，而 `ls` 能看到文件（2026-11-15 实测）：这时先把脚本复制到当前仓的 `_tmp/`，再用 `node "<仓>/_tmp/.../build-request.mjs"` 执行。

输入格式：

```json
{
  "session_id": "<当前任务 id>",
  "session_title": "<当前任务标题>",
  "machine": "<本机名>",
  "notify_session": "<本机 deviceId>::<当前任务 id>",
  "authorization_text": "<用户原话或批准执行运行章程>",
  "prs": [
    { "repo": "xindong/mivo-canvas-plugin", "number": 1918 },
    { "repo": "PraiseZhu/vigil", "number": 12 },
    { "repo": "PraiseZhu/vigil", "number": 13, "after": ["PraiseZhu/vigil#12"] },
    { "repo": "PraiseZhu/app", "number": 42, "lead_verdict": { "verdict": "通过", "head": "<lead 判定的 40 位 sha>" } }
  ]
}
```

`notify_session` 是 Mivo PR 合入后伙伴通知的会话地址，可省略。本 session 是批准执行的 lead 时必须带（用户 2026-11-07 定：合并伙伴最清楚哪些 PR 已合入，由它叫醒 lead 派下一批）。deviceId 取 cindy_helper `list_machines` 里 isSelf 为 true 那台，任务 id 取 `get_current_session_id`。

`prs[].lead_verdict` 是可选字段，格式为 `{"verdict": "通过" | "不通过", "head": "<40 位十六进制 sha>"}`。带上时必须为「通过」，且 `head` 必须与脚本读取到的 PR 当前 head 一致，否则退回。`xindong/mivo-canvas`、`xindong/xdmaker` 仍在排除名单，`makecindy/cindy` 仍无合并权限，无论是否带 `lead_verdict` 都退回。

脚本只读 GitHub（本机 `gh`），输出 `{ request, direct, returned }`：

- `request`：只含 Mivo PR 的 `praise-merge/request@1` 请求，原样交给伙伴（第 5 节）。没有 Mivo PR 时是 `null`，不交伙伴。
- `direct`：其他仓的 PR，每项带脚本读到的 `head` 和 `after`，由本会话自己合（第 4 节）。
- `returned`：既不交也不合的 PR 和原因。原因包括：无合并权限；仓在排除名单里；lead 判定未通过或 PR head 已变化；作者不对；PR 已关闭或已合并；依赖了被退回的 PR；Mivo PR 依赖了本会话直接合的 PR。
- 依赖成环时，脚本以非 0 退出，整份不处理。

## 4. 本会话直接合（其他仓 PR）

对 `direct` 里每个 PR，按 `after` 顺序逐个处理：`after` 里的 PR 还没合进去，就不合这一个，回复里写「等 #A」。

**直接合的条件，全部满足才合：**

1. PR open、非 Draft、作者 PraiseZhu、base 是仓库默认分支。
2. required checks 全部成功：`gh pr checks <号> -R <repo>` 退出码为 0，并且至少有一项检查。有失败、还在跑、或一项检查都没有，就不合。
3. `mergeStateStatus` 是 `CLEAN`。
4. 没有未 resolve 的讨论：分页数完全部讨论，未解决数为 0。命令退出码不是 0、或没有输出一个数字，就当作不满足。
5. 当前 head 满足第 4 步读到的档位：免审看 PraiseWatch 的成功检查；其余按档位取得本会话所需的审查通过结论。结论里写明的 head 必须等于当前 `headRefOid`。

核对用的命令：

```sh
gh pr view <号> -R <repo> --json state,isDraft,author,baseRefName,headRefOid,mergeStateStatus
gh repo view <repo> --json defaultBranchRef --jq .defaultBranchRef.name
gh pr checks <号> -R <repo>
out=$(gh api graphql --paginate --slurp -f query='query($o:String!,$r:String!,$n:Int!,$endCursor:String){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{isResolved}}}}}' -F o=<owner> -F r=<name> -F n=<号>) && jq '[.[].data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved | not)] | length' <<<"$out"
```

讨论数的命令用 `--paginate --slurp` 取回所有页，再把各页未解决数加总。不要改回只取 `first:100` 不分页的写法：超过 100 条讨论时会漏数后面的未解决讨论。

**处理顺序：**

1. 条件 1 或 4 不满足：不合，回复表写缺什么。
2. **只有 BEHIND 时才同步 main。** `mergeStateStatus` 是 `BEHIND` 时，执行 `gh pr update-branch <号> -R <repo>`。同步后 head 变了，后面各步都按新 head 做：按新档位要求，单审和 e2e 也要按新 head 重做，之前的结论不算。例外（用户 2026-11-13 定）：新 head 只是把 base 合进来、PR 自身改动没变时，可以只做轻量复核。判定：`git diff <旧 base>..<旧 head>` 与 `git diff $(git merge-base <新 base> <新 head>) <新 head>` 去掉 `index` 行后逐字相同（比哈希即可）。成立时，单审只核对两件事：PR 自身 diff 确实没变；新合进来的 base 内容和本 PR 改的文件有没有冲突或相互影响。e2e 只在新 head 上重跑受影响的测试，再挑几条代表性场景复跑。要求的回报都写新 head，才算新 head 的结论。diff 有任何差异，就按新 head 完整重做。`BLOCKED` / `UNSTABLE` 不同步，转第 3 步确认是否在等本会话写回检查。其他非 `CLEAN` 状态（`DIRTY`、`UNKNOWN` 等）不同步、不合，回复里写实际状态。
3. **先读当前 head 的档位，再等检查。** 读取档位这一步只为派工，推送后非 Mivo 仓立即按第 4 步并行派独立审查和 e2e，不等 CI。已有当前提交的在途任务就复用。 记下当前 `headRefOid`，运行 `node <本 skill 目录>/scripts/local-review-check.mjs read --repo <owner/repo> --pr <号>`。只认当前 head 上 PraiseWatch（App 5356740）的最新一条 `local-review`。读失败或返回 head 跟记下的不一致就停，不能当作没有检查。仅 `{"tier":null}` 走旧流程。
   - 旧流程和免审：用 `gh pr checks <号> -R <repo> --watch` 等齐，按条件 2、3 判断。
   - `single` 或 `full` 且该检查尚未成功：派工后用 `gh pr checks <号> -R <repo> --json name,bucket` 查看状态，写回前等其他检查全是 `pass` 或 `skipping`。CI 失败或取消时作废本轮审查和 e2e 结论，不登记、不合并，重推或重跑均须重派。此处不等本会话要写回的 `local-review`。即使它使状态呈现 `BLOCKED` 或 `UNSTABLE`，也可进入审查；其他检查失败、查询失败或数据不完整则停。第 2 步的其他非 `CLEAN` 状态仍停。第 6 步仍必须核对全部检查及 `CLEAN`，不豁免任何检查。
4. **按档位补齐当前 head 的结论。**
   - 先区分证据和档位。新记录的 `evidence.tested` 是实际检出对象，`base` 是验证时的对照，`target` 是本次读取的目标，均不能代替最终组合实测。旧记录保留原义。原有独立审测、最终测试和权限要求都满足时复用当前有效结果，不重新派工。
   - `refresh: "base"` 仅指版本失效。按原档位重验 `affected` 关联项及原必测项，未知影响走完整流程。只有目标向前且本地能证明仅变动未涉及的普通说明（docs/notes 下的独立说明）才按无关处理。第 5 步重写前仍须核对档位和当前目标，允许用针对新目标的结果刷新旧版本，档位过时的处理不变。
   - 原主控一次汇总同版反馈为 JSON 数组，每项写 `id/head/trigger/evidence/impact/baseline/status`（稳定编号、提交、输入、依据、影响、旧版对照、状态）。通过 `--prev-findings` 传上轮完整 `findings`，`--settled` 传本轮补充数组，保留输出供下轮使用。未结、待证不清零。已修写 reason 和 retest，既有未加重、范围外写 reason，解决旧项用 resolves 指向原 evidence。跨版保留完整上轮裁决及 decisionHead，不能把原复测写成新版本实测。仅有新提交不重开。明确限制适用版本时填 validThrough，理由失效标 invalidated。只追未结、待证、回归和受影响项，不重复打回。
   - `none` 免审：`local-review` 必须是 `completed/success`，不派 Worker，不写检查。
   - `single` 单审：只派 reviewer。
   - `full` 单审 + e2e：派 reviewer 和 tester。
   - `stale: true`（档位标签变更或新鲜度核对失败）：按单审 + e2e 派 reviewer 和 tester，在合并说明里写出 `reason` 的原因。`tier:full` 是本次派工的保守档位，不是 GitHub 上那条检查的实际档位，也不能用旧检查的成功结论。
   - `tier:null` 没有检查：按原标准派 reviewer 和 tester，不写检查。仅当本会话有**当前 head** 的单审通过和 e2e 通过，才满足条件 5。
   - 只补当前档位所需的项。**缺单审或 e2e 时由本会话补齐。** 按风险派 Orca reviewer 做单审，tester 传 `model_group: "praise-e2e"` 做 e2e，派工规则见 `orca-fanout` skill。派工包的 head 必须等于第 3 步记下的 head。回报写明 head、实际模型、审查或测试结论、e2e 命令与退出码，问题按 P0–P3 列出。单审每条发现都要对照 base：同样触发的列为「既有问题」；只报本 PR 引入或让行为变差的问题，每条附 base 的对照结果。
   - **派工包用脚本生成。** 用 `get_task_digest` 查实际写代码的会话，将回执中 `ok`、`session_id` 和 `current_route`（保留 harness、model、provider_id、provider_device_id、source_kind、effort 和 model_group）组成 JSON 字符串 `AUTHOR_DIGEST`。缺真实型号时先补回执，不派审。 `node <本 skill 目录>/scripts/review-packets.mjs --repo <owner/repo> --pr <号> --author-digest "$AUTHOR_DIGEST" [--issue <owner/repo#号>] [--prev-head <上轮 sha>] [--prev-findings <文件>] [--settled <文件>] [--repo-dir <目标仓绝对路径>] [--known-env <文件>]` 现取 head，输出 `{head, issue, review, e2e, review_tier, review_route, test_route, e2e_mode, review_risk}`（两份派工包正文以及按作者实际运行工具和改动文件算出的审查路由、测试路由与风险命中；派工包内写明派单时只传 `model_group`，禁止写死 `model` / `agent` / `provider_id` / `effort`）。只有全部改动属于普通文档（不含 `SKILL.md`、`publish/**`）、纯测试或不超过 30 行的非可执行静态配置，且没有命中安全、权限、迁移、发布、合并或 CI 规则时才判 `review_tier: "light"`。普通代码判 `standard`，命中高风险规则判 `deep`，下限只能升不能降。未配置对应的轻审路由时显式升到同一侧的普通审查，不静默免审。只有目标仓当前 head 的全部自动化 check runs 已完成且结论为成功（或 skipped/neutral），并且判为 `light` 时 `e2e_mode` 才能是 `ci-sufficient`，其余均为 `required`。固定带上「只报本 PR 引入」「命令加 timeout」「禁做」各条口径；lead 只补本轮要特别核对的点，不再每轮手写。
   - 在任意目标仓运行 `node "<本 skill 目录>/scripts/review-packets.mjs" --repo <owner/repo> --pr <号> --author-digest "$AUTHOR_DIGEST"`，将 JSON 中的 `review` 和 `e2e` 按需原样交给审查员和测试员，保留各自带当前提交号的回报末行。
   - **工作台仓的 e2e 口径。** 对 `PraiseZhu/ai-workspace`（含 `skills/`），按 `review-packets.mjs` 生成的命令使用工作树外的 `run-graybox.mjs` 启动待测提交的灰盒脚本，原样贴 JSON 和退出码，并保留 SC 演示。启动器缺失或隔离失败时停止并报告，禁止回退到直接运行灰盒脚本。其他仓的派工包不变。
   - **Worker 放哪台电脑。** Worker 不填 `execution_device_id`，`working_dir` 显式填目标仓在 Worker 所在电脑上已登记的项目目录（或项目内 worktree，先用 `list_projects` 核对），让审查/e2e Worker 归入目标仓项目而非「对话」；`agent_device_id` 照路由档原样传，它只决定模型跑在哪台。详见 `orca-fanout` skill 的同名说明。
   - **单审用智能路由。** 取 `review-packets.mjs` 输出的 `review_route` 作为 `model_group`（以下是 Antigravity 作者的路由，Codex 作者各档均加 `-agy`。轻档为 `praise-review-light`，配置未就绪时使用脚本给出的 `praise-review` 回退，普通为 `praise-review`，高风险为 `praise-review-deep`）。脚本结论是下限，**只能升不能降**（判深审时不得降成普通或轻审，判普通时 lead 可按跨仓大改等脚本看不出的风险升到同侧深审）。派工包要求 Worker 先加载 review-pr skill、只审查只回报，不评论、不 Approve、不合并（写法见 `orca-fanout` 派工包必含项「审查类必须加载 review-pr」）。
   - **轻档的 e2e 使用规则。** 仅在当前检查不是 `none` 且 `stale` 不为 `true` 时适用（`none` 仍不派 Worker、不写检查；`stale: true` 仍按上方规则保守派 reviewer + tester）。满足该前提且 `review_tier: "light"`、`e2e_mode: "ci-sufficient"` 时只派 reviewer，不重复派独立 tester。写回前保留当前 `local-review` 检查的实际档位：当前为 `single` 就写 `single`，当前为 `full` 就继续写 `full` 并把已通过 CI 的实际命令和退出码作为 e2e 证据；`tier:null` 不写检查，以当前 head 单审通过加已通过 CI 满足条件 5。轻档但 `e2e_mode: "required"` 时仍派 reviewer + tester，按当前检查档位写回；`standard`、`deep` 始终要求独立 e2e。
   - **按作者实际型号分配审查。** Codex 作者派 Antigravity，Antigravity 作者派 Codex，标准审查 high、深审 xhigh，保留 Flash 备用，实际回执不满足强审要求时暂停登记。派后及登记前用 `get_task_digest` 重读双方回执，更新 `AUTHOR_DIGEST`，按相同格式取审查会话的 `REVIEWER_DIGEST`。同模型或同 harness 都要归档重派。回执只用于本机校验，不贴到公开仓。
5. **先写回已有的检查，再决定是否继续合并。** 第 4 步若因档位按 `stale: true` 派工，拿齐两项结论后先重读当前 head 的档位；仍过时、核对失败或 head 不同就停，不写回、不合并。核对通过后按实际档位继续，不能把保守派工档当作写回档位。`single` / `full` 拿齐当前 head 的所需结论后，用密钥库注入 PraiseWatch 凭据。在目标仓执行，传入 Orca 创建时返回的 Worker ID。

   ```sh
   agent-secret run <secret-name:watch-app-id> <secret-name:watch-app-key> -- \
     node "<本 skill 目录>/scripts/local-review-check.mjs" write --repo <owner/repo> --pr <号> --head <审查的 sha> --tier single --reviewer <审查员ID> --author-digest "$AUTHOR_DIGEST" --reviewer-digest "$REVIEWER_DIGEST"
   ```

   `full` 改用 `--tier full --tester <测试员ID> --tester-digest "$TESTER_DIGEST"`。反证执行出错时，先由 lead（direct 模式为执行会话）用 `event.mjs emit --type blocked --item <任务 issue> --pr <PR号> --head <head> --note "反证环境错误，lead 判定重跑"` 在任务 issue 登记，再重跑并附 `--ce-ack <事件 id>`；脚本会核对受信作者、type/ref/pr、head 和备注关键词，并把详情与事件链接写入检查摘要。仅脚本复核当前 head 为轻档且 CI 足够时可省略测试员。派工包必须要求 Worker 先写完整报告，最后一个非空行单独写 `local-review reviewer <head> success P0=0 P1=0 P2=0`，测试员把 reviewer 换成 tester；末行之后不能再追加文字。head 只写当前 40 位完整提交号，禁止缩写。查出确认成立的 P0/P1/P2：不合，把问题交给作者会话修，回复表写卡在哪。Worker 派不出去或缺回报时不合，回复表写「缺单审」「缺 e2e」或卡住的原因。修复后对新 head 重审。

   脚本只读核实本机已完成的独立 Worker、最新回报以及宿主记录里的实际派工路由：审查员须走 `review_route`（同侧只升不降），测试员须走 `praise-e2e` 或 `praise-handtest`，查不到宿主记录或直接写死型号一律拒绝登记；中途由路由自动换来源的正常放行。例外只有两种：（1）用户当次点名型号，须同传 `--user-override-quote <用户原话> --user-override-at <时间>`（`full` 档带测试员时另须传 `--user-override-role <reviewer|tester|both>` 写明豁免哪一侧，缺任一项拒绝），脚本把原话与时间写入检查摘要；（2）派到另一台电脑且派工消息里单独成行写明 `跨机缺路由：<目标机> 无 <路由 id>`（路由 id 须属于本次规定路由，本机派工不适用；缺少或写错时拒绝并给出应写原文）。远端仅在本地无助手消息时核对主会话的自动桥接。脚本在临时检出实跑 `verify-pr.mjs`，需要独立 e2e 时依仓库卡验证，工作台仓另跑 `workbench-graybox.mjs`。标准输入中的 JSON 不作依据。缺证据、验证失败、检查或提交变化都停下，不写成功。只有更新已有检查成功才继续。`none` 和 `tier:null` 不写检查。

6. **紧挨着合并命令前重新核对一遍：** 条件 1 全部（PR open、非 Draft、作者 PraiseZhu、`baseRefName` 仍是仓库默认分支）；`headRefOid` 等于第 4 步审过、测过的 head；`gh pr checks` 满足条件 2；`mergeStateStatus` 是 `CLEAN`（条件 3）；未解决讨论数是 0（条件 4）。任一不满足就不合，回到第 1 步。免审以第 3 步记下的 head 为准，单审档只对照单审结论。还要重读档位，档位变化、读取失败、返回 `stale: true`，或有检查但不是该 head 的 `completed/success`，同样不合。PR 在第一次核对后被改投到别的分支时，head、检查、讨论都可能不变，所以 base 也要重核。用本次重读的 target 对照第 3 步的目标分支和提交，变动时按读取结果区分无关变化与失效证据。

合并前核实同仓、head SHA、无其他在途 PR、分支未受保护且不是默认分支、main、master、release/*、integration/*。仅满足这些条件且能防止并发推送时使用下方默认命令，否则去掉 `--delete-branch`，合入后交 cleanup-branch 带 SHA 校验清理。显式保留远端时同样去掉该参数。合并后核实远端，平台已删记「平台已删」，清理匹配的本地分支与工作树。清理报错先回查 PR 状态，已合并不得重试合并。

**合并命令**，`<核对过的 head>` 是第 6 步读到的 `headRefOid`：

```sh
gh pr merge <号> -R <repo> --squash --delete-branch --match-head-commit <核对过的 head>
```

- 合并报 head 不一致：PR 在核对后又有新提交。不重试，回复里写「核对后有新提交」，新 head 要重新核对、重做单审和 e2e。
- 合完用 `gh pr view <号> -R <repo> --json state,mergeCommit` 确认 state 是 `MERGED`，记下合并提交；其他仓随后按目标仓已有部署入口执行部署并核对结果。**合并后部署授权来源**：lead 完成当前 head 的独立验收后，按仓内已有部署入口部署，拿首轮真实运行证据，失败按入口回滚并报告；没有可核实的部署入口时报告「已合并、未部署」，不猜命令。admin 合并、跳过门禁、改 CI 仍须用户当次点名；Mivo PR 的合入和上线交给 Mini 合并伙伴按 Mivo 流程处理。
- 同一个仓连着合多个 PR：合完一个，先等 main 上这次合并提交的 CI 出结论（`gh run list -R <repo> --commit <合并提交> --json name,status,conclusion`）。全部成功再合这个仓的下一个；有失败，或 10 分钟还没出现任何运行，就停下，这个仓剩下的 PR 不合，回复里写原因。

## 5. 交给合并伙伴（Mivo PR）

`request` 为 `null` 时跳过本节。

读 `<本 skill 目录>/partner.json` 拿伙伴的任务地址（`{ "session": "<deviceId>::<sessionId>" }`），用 Cindy handoff 给它发一条消息：第一行写 `praise-merge 合并请求`，后面放 `request` 的 JSON 代码块。伙伴收到后会执行 `praise-merge enqueue`。Mivo 的合并标准由引擎执行：审查机 `review-pr` 通过、合并按钮绿，由合并伙伴直接合并（不开合并队列）。

- `partner.json` 不存在：说明合并伙伴还没部署。如实告诉用户「没交出去」，不换别的路去合并。
- handoff 失败或送达结果未知：先查伙伴有没有收到这条请求，再决定是否重发。不换一条路重复发送，如实告诉用户「没交出去」或「送达未确认」。

## 6. 回复用户

第一句说交给伙伴几个、本会话合了几个、没合几个。然后给一张表，每个 PR 一行，PR 号都带链接：

| PR | 顺序 | 怎么合 | 缺项 / 原因 |
|---|---|---|---|
| [xindong/mivo-canvas-plugin#1918](https://github.com/xindong/mivo-canvas-plugin/pull/1918) | 1 | 交伙伴 | — |
| [PraiseZhu/vigil#12](https://github.com/PraiseZhu/vigil/pull/12) | 1 | 本会话已合（`abc1234`） | — |
| [PraiseZhu/vigil#13](https://github.com/PraiseZhu/vigil/pull/13) | 2（等 #12） | 没合：审查有 P1 | 已交作者会话修 |

「怎么合」一列只写三种：交伙伴、本会话已合（带合并提交前 7 位）、没合：缺什么。被脚本退回的 PR 也列出来，写「没合」和退回原因。用户想知道 Mivo PR 的进度时，让伙伴执行 `praise-merge status`。

## 视频 PR 的附加门禁

按任务 issue 首行「执行类型 视频」识别。合并前读当前 head 的 video/local 状态、独立验片报告及制作和验片的实际回执、当前分段最新确认卡和原始回复。整理为 head、segment、card、local（head、context、state）、qc（head、segment、result、model、harness）、maker（model、harness）、reply（账本原行）。执行 `node ../film-roll/scripts/merge.mjs 证据.json`。本机检查、独立验片、本段用户确认三项缺一不合，变更 head 后重新核验。普通 PR 不套用视频条件。
