---
name: approve-exec
description: 触发词：批准执行。接在「开 issue」后吃总/独立/子 issue，按并行/串行原则派独立会话推到 Draft PR CI 全绿、lead 验收后转正式并跟进合并（Mivo 交合并伙伴，非 Mivo 按章程由 lead 合并）；不建台账、由对账任务叫醒，合后归档清自动化。仅向 BUILD 发交接/点名/范围变更/事故 4 类消息；独立 issue 走 direct，合并授权见正文。
trigger: 批准执行
---

# approve-exec — 批准执行

独立 issue 采用 `mode: "direct"` 时不创建 lead。BUILD 先直接派一个执行会话，拿到执行会话地址后再按 `charter.mjs parse-start` 与 `charter.mjs write` 落盘章程。执行会话自己当 lead、自己判定合并，负责登记 dispatch 事件、Draft PR、CI、审查与 e2e、自检、转正式、合并、部署、首轮证据、自动化清理、清工作树和真机项收尾（界面档真机项的出测试包与三层比对在合并前做完）：自检后直接转正式，不发「批准执行待验收」；合并前、合并后都不向 BUILD 发进展或合并结果，闭环做完只把一条 `[批准执行] 交接验收` 发给章程的 `acceptor_session`。

总 issue 模式的执行会话向章程中的 `lead_session` 汇报。direct 模式的执行会话不能向自己回报，发给 BUILD 的 `acceptor_session` 只有交接验收、需要用户点名、事故或卡住 3 种（见 [owner-protocol.md「direct 模式」](references/owner-protocol.md)）。BUILD 只接收消息表中的四种固定前缀。

先读 `~/.claude/rules-lib/pr-discipline.md`、`~/.claude/rules-lib/sessions.md` 和 `~/AI-Agent/Claude/capabilities/source/global-rules/task-issue-detail.md`。

2026-11-07 改版（用户定）：不建台账。2026-11-14 v3（用户定，PraiseZhu/approve-exec#101）：进度仍然只从 GitHub 现算，不存状态；每个等待由对账任务看着，到期就叫醒该做事的会话；授权和取舍在开工时一次写进运行章程。lead 派完就停，只在收到消息时醒来；执行会话推进到正式 PR 后继续跟进，直到 PR 合并或关闭。谁叫醒谁：

| 消息第一行 | 谁发 | 发给谁 | 什么时候 |
|---|---|---|---|
| `批准执行开工：…` | lead | 新建的执行会话 | 派发时 |
| `批准执行待验收 …` | 执行会话 | lead | Draft PR 当前 head CI 全绿 |
| `批准执行通过 …` / `批准执行要改 …` | lead | 执行会话 | 验收后 |
| `批准执行已转正式 …` | 执行会话 | lead | 转正式后 CI 仍全绿 |
| `批准执行卡住 …` | 执行会话 | lead | 缺权限、缺环境，或范围、验收标准必须改 |
| `批准执行请示 <子 issue>` | 执行会话 | lead | 有待裁决的选择，消息正文写问题、选项、建议和事件 id |
| `批准执行对账：<子 issue> <动作>` | 对账任务 | lead 或执行会话 | 某个等待超过期限（见「对账任务」）；动作是 `wake_lead`、`wake_owner`、`recheck`、`request_merge` 之一 |
| `praise-merge 通知登记` | lead | 合并伙伴（Mini） | Mivo PR 转正式、`check-pr.mjs --stage ready` 通过后（第 4 步） |
| `praise-merge 已合并 …` | 合并伙伴（Mini） | lead | Mivo PR 合入后通知 lead |
| `[批准执行] 交接验收 <owner/repo#号>` | lead | BUILD | lead 完成全部子 issue 后交接总 issue |
| `[批准执行] 需要用户点名 <owner/repo#号>` | lead | BUILD | 需要用户当次授权的操作 |
| `[批准执行] 改总 issue 范围 <owner/repo#号>` | lead | BUILD | 总 issue 的范围或验收标准必须调整 |
| `[批准执行] 事故或卡住 <owner/repo#号>` | lead | BUILD | 发生事故、缺权限或无法继续；含公开仓推送前的放行申请，第二行格式见 [owner-protocol.md「给 lead 发消息」](references/owner-protocol.md) |
| `已合并 PR #N` | 执行会话 | lead | PR 合并且 GitHub 插件清理检查完成后 |
| `PR #N 已关闭未合并` | 执行会话 | lead | PR 关闭未合并且 GitHub 插件清理检查完成后 |

派发、待验收、通过、要改、已转正式、已交合并请求、卡住、撤回、归档、预审、请示的事件，都先用 `node scripts/event.mjs emit --type <类型> --item <子 issue> …` 写到子 issue 上，再发消息（`batch.mjs` 的 `claim`、`release`、`archived` 已经内含这一步）。不手写这些评论：对账任务、复核和运行报告只认脚本写的标记，消息送丢了事件也还在。

`send_to_session` 发给已有会话时，对方关着会被唤醒，正在跑就排队，这一轮结束后送到。对方被归档、删除或 Agent 起不来时送不到：双方都看回执，送不到就在子 issue 上评论「批准执行未送达：…」，不互相干等（见「执行会话的规矩」和第 4 步）。

## 发给 BUILD 之前

交接验收（handoff）用 `render-acceptance-handoff.mjs post`，内部已经调用生成器，不再调第二次。需要用户点名（need-user）、改总 issue 范围（scope-change）、事故或卡住（incident）先运行 `node skills/approve-exec/scripts/to-build.mjs --mode <lead或direct> --kind <类型> --ref <issue> --topic <稳定主题> --body <正文>`。只发送成功输出的 JSON 中的 `message`。同一 issue 或会话、同类、同主题在本机 30 分钟内去重，退出码 2 不发送，状态异常也停发。主题用问题本身，不加时间或重试序号。

点名必须加 `--reason`，只允许 `admin-merge`（管理员合并）、`skip-gate`（跳过门禁）、`change-ci`（修改 CI）、`user-action`（用户本人操作）、`visual-confirm`（用户看画面确认）。基线旧测失败与规则内取舍不点名。direct 模式禁发「改总 issue 范围」。禁止发「已答复，结案」通知，答复写回原 issue。

## ⓪ issue 入口

用法：`批准执行 owner/repo#号`。号可以是总 issue（标题以 `[总]` 开头、挂了子 issue）、独立 issue，或单个子 issue。入口消息原文就是授权原话；里面明确授权加急 admin 合并时，见「加急合并」。批准执行的入口是 M4 PRO 上的 BUILD 伙伴，由它发起 lead 会话；lead 和执行会话只开在 M3 MAX 或 M4 PRO（新建时显式传 `device`），开在其他电脑上时对账提醒送不到（见「对账任务」）。

派发范围只有入口这个 issue（总 issue 时是它挂的子 issue）。用户之后说「继续」「并行接下来的」这类不带号的话，范围仍是本会话入口里的 issue；别的 issue 即使也在 PraiseZhu 名下、也没人做，也不派（2026-11-07 复盘：越界派了 #1839）。brief 的 `--root` 填入口 issue，脚本会拒绝范围外的子 issue。

1 个子 issue 只对应 1 个 PR、1 个执行会话（用户 2026-11-07 重申）：`claim` 拦重复派发，开工消息写明不另开 PR，重派前先撤回并归档旧会话。

lead 会话要在完全访问权限下运行：派出的执行会话继承 lead 的权限档，lead 在需要人工确认的权限档时，执行会话会停在第一个授权确认框（`send_to_session` 不能单独设权限档）。不满足就停下不派；需要用户点名的事项由 lead 发 `[批准执行] 需要用户点名 <owner/repo#号>` 给 BUILD。

**开工先查路线**（第 1 步前）：用 `list_machines` 取 `isSelf` 那台的 `deviceId`，传给 `brief --lead-device`。`config/defaults.json` 的 `executionDevice` 可覆盖该值。`send_to_session` 必须支持本机创建时同时接收 `device` 和 `model_group`。调用 `list_available_models({ device: "local" })`，确认本机 `model_groups` 有 `praise-write-ui` 与 `praise-write-logic`，再跑 `node scripts/selfcheck.mjs --live --lead-device <本机 deviceId>` 检查接线和配置。任一项不满足，先完成只读准备，修好前暂停派发。

如果配置了 `executionDevice` 且 lead 不在指定的电脑，报告当前宿主和目标设备并停止派发，改在目标电脑上的 lead 会话继续。保留 `model_group`，禁止改用显式模型或继承 lead 模型。

先备好 lead 的两个地址：`get_current_session_id` 的 `session_id` 是 lead 会话 id，写进开工消息；`list_machines` 里 isSelf 为 true 那台的 deviceId，加 `::` 再加会话 id，是给合并伙伴用的跨电脑地址。

**核对 lead 标题**（2026-12-08 用户定）：lead 会话标题统一为 `lead-<总 issue 功能名>丨<MMDD>`（例 `lead-画布丢失彻底修复丨1208`；日期按 `Asia/Shanghai`，`丨` 前后不加空格，不写项目名；功能名去掉 `[总]` 等标签，含中文、不超过 14 个字、不含 `丨` 和换行），与执行会话的 `#<PR号>-<人话任务名>丨<MMDD>` 区分。经 `build-accept` 的 `start.mjs` 新建的 lead 已带该标题；开工时若本会话标题不是以 `lead-` 开头（旧会话或非经 `start.mjs` 开的），调用 cindy_helper 的 `set_current_session_title` 改成上述格式。

direct 模式的执行会话标题使用会话标题函数生成的 `<人话任务名>丨<MMDD>`，开出 PR 后补上 `#<PR号>-`，不套用 `lead-` 前缀。

**定章程**。来自 BUILD 的开工消息按「批准执行」「章程：」「用户原话：」三行处理，保留末尾附带的修复要求。用 `node scripts/charter.mjs parse-start --message <消息文件> --lead-session <本会话跨电脑地址>` 校验。直接把输出的 `charter` 对象交给 `charter.mjs write --root <输出的 root> --json <章程文件>`，采用消息里的章程和用户原话，无需再次询问用户。解析报错按行核对原消息，记录为事故或卡住。输出含 `repair` 时，先用新会话的 `lead_session` 写章程，再按「收到修复要求」接续。

（v3，#105）用户直接对 lead 发起、消息未带章程时，入口是总 issue 就在第 1 步之前把下面几项一次问清（入口消息里已经说了的不再问），写成章程文件后 `node scripts/charter.mjs write --root <总 issue> --json <文件>`：审查放行后是否由 lead 自动交合并请求、对哪些目标分支生效（`main`、`integration/*`）；两个 PR 改同一个文件时串行还是并行；预审开在哪一档（`feature` / `all` / `off`）；是否允许预开工；同时在跑的执行会话上限；谁做实机手测；用户授权的原话；lead 会话的跨电脑地址（上一段备好的）。字段说明见 README「运行章程」。没有章程也能派，但对账任务不管这个 run，合并照旧等用户说「合并」。章程没写的事一律不自动做。lead 换人时发一条新章程。

**阶段 PR 收口授权。** 开阶段时，lead 一次说清并取得以下授权需要用户当次授权时发 `[批准执行] 需要用户点名 <owner/repo#号>` 给 BUILD；入口或本任务中已给出的授权直接沿用。把本阶段、同步方向和目标分支写进总 issue「已定决策」，授权原话原样存进章程 `user_words`；本授权只覆盖列明的阶段同步 PR，派发同步会话时用 `--user-words` 带上相关原话：
- 同步 PR 把 main 合进 `integration/*` 或本阶段已授权的其他目标分支。由阶段 PR 验收的 SC 在正文状态列写「在 owner/repo#PR号 上验收」，填写实际阶段 PR 号；开阶段时尚无 PR 号就先记验收归属，开出阶段 PR 后、同步 PR 转 Ready 前补齐引用。具体状态格式以共享 `templates/pr-body.md` 和 `check-pr-body.sh` 为准。
- 同步 PR：新 Mivo 仓（`xindong/cindy-mivo-plugin`）不预审、不派本地审查 Worker，本地只做 e2e、审查取审查机放行（当前 head 的 `review-pr` / `review-pr (integration)` 检查结论为 success、标题不含「自动放行」，且 PR 带 `mivo-review:merge-ready` 标签），先在当前 head 用 `node scripts/event.mjs emit --type prereview --item <子 issue> --pr <号> --head <审过的 head> --note "审查：放行（审查机，<review-pr 检查链接>）；e2e：通过（<Worker 或报告编号>）"` 记一条事件并跑 `node scripts/check-pr.mjs --item <子 issue> --pr <号> --stage merge` 通过（两处例外——当前 head 的 `review-pr` 标题含「自动放行」或 PR 走加急 admin 合并——以及老仓 `xindong/mivo-canvas-plugin` 同步 PR 仍须本地单审和 e2e 通过后写 `审查：通过（<Worker 或报告编号>）；e2e：通过（<Worker 或报告编号>）`），lead 再按 `pr-merge` 逐个手动发送 `praise-merge/request@1` 给 Mivo 合并伙伴，每个请求仅含这一个同步 PR。请求的 `authorization_text` 写明「阶段收口授权」、所属阶段、该同步 PR 的完整引用（`owner/repo#号`）和用户授权原话，附当前 head 的验证证据和通知地址；伙伴继续核对真实 CI、审查和分支保护。普通子 PR 继续按原规则合并，其他仓仍由 lead 按既有合并分工处理。
- 同步发生冲突时，执行会话在任务工作树里按两侧意图合并，保留目标分支的阶段改动并验证受影响行为，事后报告冲突文件、处理依据和验证结果。确实无法判断两侧意图或需改范围、验收标准时，按「卡住」处理。

1. **看现状。** 先读总 issue 的目标与背景、已定决策和并行/串行原则，核对每个子 issue「依赖」写的先后关系和总 issue 一致；不一致先改子 issue（按任务 issue 范式记一行变更），再派。然后 `node scripts/batch.mjs status --issue <ref>`。每个子 issue 只有八种状态：
   - `dispatchable`：依赖都已合入，可以开工。全部进第 2 步，一次派完，不排队。
   - `needs_ui_confirm`：作者是 PraiseZhu、档位为样式或交互且尚未派出（没有 PR、没有派发记录）的子 issue，缺「界面稿」段（原因「缺界面稿」）或还没有 PraiseZhu 对当前版本的首行「确认 v<N>」评论（原因「等确认 v<N>」）。lead 遇到 `needs_ui_confirm` 不派、不催用户；看到确认后，先在子 issue「待定问题」的「已定」记一行「确认界面稿 v<N>（评论链接）」，再重跑 status 按 `dispatchable` 派发。
   - `waiting`：在等 `waiting_on` 里的 issue 合进去。依赖被关成「不做」时，发 `[批准执行] 改总 issue 范围 <owner/repo#号>` 给 BUILD，写清问题、选项和推荐。
   - `needs_decision`：「待定问题」还有没写「已定」的。lead 自己定，把结论写回子 issue，在该条加「已定：…」。符合下列五种点名原因的事，发 `[批准执行] 需要用户点名 <owner/repo#号>` 给 BUILD，写清问题、选项和推荐。定完重跑第 1 步。
   - `invalid`：没按模板写。lead 直接补齐格式（只补模板要求的段落和 SC 编号，不改目标、范围和验收内容），在该 issue 记一行（日期、谁补、补了什么），补完重跑 status 照常派；其他子 issue 照常派。
   - `in_progress`：有有效的派发记录。不再派。
   - `needs_owner`：PR 开着，但没有有效的派发记录（会话失联后撤回过，或别处开的 PR）。先用 `list_sessions` 按标题里的 PR 号找实际负责的会话：找到就用 `batch.mjs claim` 补登记；确认没人做就走第 2 步派一个会话接手，brief 会让它接着原 PR 做，不开新 PR。
   - `done` 只在子 issue 已关闭、且没有写着「任务 issue」的开着的 PR 时出现；issue 关了但 PR 还开着会是 `needs_decision`，先核实是合了还是不做了，不放行依赖、不归档会话。
   - `done`：子 issue 已关闭。
   - `early_dispatchable` 不是第九种状态：它列出 `waiting` 里可以预开工的子 issue（章程允许预开工，每个没合入的上游都有唯一一个开着的 PR、且最新裁决是通过）。派法见第 2 步「预开工」。
   `all_done` 为真时到第 5 步。
   - 每次跑完 status，把输出里 `to_attach` 的每个 PR 用 cindy_helper `manage_session_prs` 挂到 lead 自己的会话顶上（用户 2026-11-07 定：lead 开出的 PR 都要挂在会话顶上）。参数：`{"action":"attach","pr":{"repo":"owner/repo","number":123}}`，不传 `session_id`；PR 要写成 `pr` 对象，不收 `pr_url`。重复 attach 没有副作用。
2. **派会话，每个 `dispatchable` 子 issue 一次。**
   - 项目：目标仓主目录对应的 Cindy 项目。先 `list_projects` 查，没有或 `hidden:true` 就 `create_project` 登记或恢复。项目置顶由用户在侧栏项目菜单点「Pin project」，工具不能置顶。
   - **执行路线**：`brief` 按 `config/defaults.json` 生成 `device` 和 `model_group`，界面、混合、未声明用 `praise-write-ui`，逻辑用 `praise-write-logic`。路由的模型、供应商和备选由 Cindy 管理，统一定义见 `PraiseZhu/ai-workspace` 的 `sync/model-groups.routes.json`。
   - `AGENT_NOT_READY`、`PROVIDER_ROUTE_UNAVAILABLE`、设备离线或路由耗尽时，记录错误并停下检查该设备的路由接线。`DELIVERY_UNKNOWN` 时先核对会话有没有建出，再决定是否重试。
   - 执行类型（#111）：认「界面 / 逻辑 / 混合」，旧写法前端→界面、后端→逻辑。先用 `node scripts/batch.mjs classify --repo <owner/repo> --repo-dir <目标仓主目录> --item <子 issue>` 看范围和验收层的判定；本地正文用 `--body-file <文件>` 代替 `--item`。分类只读，不派发。`brief` 会再检查一次：首行写逻辑（或后端）而判定不是逻辑就拒绝，错误列出界面文件或看画面的验收层；首行写界面/混合而判为逻辑，照首行派发并给 `kind_hint` 和理由；没写首行类型仍走混合路线并给提示。`--kind` 覆盖派发类型时也要通过检查，不能绕过首行的逻辑安全检查。
     分类用目标仓 `git ls-files` 展开范围 glob，新文件按路径判断。仓库卡的 `ui_globs` 替换通用界面表；未写时用 `**/*.tsx`、`**/*.jsx`、`**/*.vue`、`**/*.css`、`**/*.scss`、`**/*.html`、`**/locales/**`、`**/i18n/**`。测试/夹具始终不计，普通文档不计；卡片明确列出的设计文档算界面。已识别的代码和配置文件算逻辑；图片、字体等资源及未知扩展名保守不计。裸目录按索引里的子文件展开。界面与逻辑都有→混合；只有界面→界面；只有逻辑且有 browser-fixture/cindy-mac/cindy-windows/cindy-linux 验收→混合，否则逻辑；没有代码文件→混合。
     真机层（`cindy-mac`、`cindy-windows`、`cindy-linux`）在执行类型判定里仍按看画面的层算；验收时，界面档的真机层 SC 按 `global-rules/real-device-check.md` 走测试包与三层比对（对应状态全 pass 且 SC 标「证据：自动」才自动判，含「请人看」或「证据：看画面」的标人工手测并附对照页地址与脱敏测试包 JSON），非界面档真机层只要 SC 未标明「证据：看画面」且有自动化运行证据（如同步管家报告、送测脚本命令与退出码、`local-review` 的 e2e 证据），按证据直接判；`paid` 层和非界面档「证据：看画面」项走人工验收（`cindy-linux` 需人看画面时由 `SG-Cindy`（`cindy-sg-cindy`，国模白名单）承担 `:99` 国模桌面手测、`SG-Google`（`praise-cloud-sg`）分担 Linux 测试）。跨机 PR 自动化测试按 `global-rules/testing-standard.md` 派往 Windows 测试机（`praise-playstation`）；Linux 自动化单测回归走 GitHub Actions CI（严禁向 `US-Google`（`praise-cloud`）或 `US-Linux`（`bwh-la`）派测试）。派发说明写每个子 issue 的 `exec_kind`、实际设备和智能路由 id。
   - `node scripts/batch.mjs brief --item <子 issue> --root <入口 issue> --lead <lead 会话 id> --lead-device <本机 deviceId> --repo-dir <目标仓主目录> --project <项目路径> [--name "<人话任务名>"] [--urgent] [--kind <界面|逻辑|混合>]`，拿到 `request`。会话标题是 `#<PR号>-<人话任务名>丨<MMDD>`（还没有 PR 时不带 `#<PR号>-`，执行会话开出 PR 后自己补）。人话任务名从子 issue 标题提，提不出不超过 14 个字的中文短名时退出码 2，用 --name 给一个。已有开着的 PR 时，开工消息写明接着那个 PR 做。未配 `executionDevice` 时，`brief` 先按机器余量选 M3 MAX 或 M4 PRO（采集失败时退回 lead 所在电脑并在输出里写 `machine_check_unknown`）；`brief` 返回等待（`wait: true`）时不派，在子 issue 评论写原因，等对账叫醒。
   - **lead 新建任何会话都必须经脚本带 `project_path`（2026-12-08 用户定）**：包括执行、接手、修复、同步解冲突、重派。有子 issue 时走上面的 `batch.mjs brief`；`brief` 不适用的场景（如临时同步主干解冲突、辅助修复等）用 `node scripts/batch.mjs session-request --title "<标题>" (--message "<首条消息>" | --message-file <文件>) --lead-device <本机 deviceId> --repo-dir <目标仓主目录> --project <项目路径> [--kind <界面|逻辑|混合>] [--no-worktree] [--base-ref <源分支>]` 生成带 `project_path` 的 `request`，不手工直调无 `project_path` 的 `send_to_session`（会话建好后改不了所属项目，只能在新建时带上）。用户自己建的会话不动。
   - 用 cindy_helper 的 `send_to_session` 原样提交 `request`，项目和工作树路径取执行电脑上的实际路径。新建后同时核对回执的 `model_group` 与 `project_path` 均与请求一致才登记（`project_path` 缺失、为 `null` 或与请求不符均按派发失败处理：先 `archive_sessions` 归档刚建的会话，再重派）。`session-request` 新建的非子 issue 会话同样核对回执 `project_path` 一致，不符即先归档再重派。
   - 成功后用 `node scripts/batch.mjs claim --item <子 issue> --session <返回的 target_session_id> --title <标题> --expected-project <请求的 project_path> --actual-project <回执的 project_path>` 登记，防止重复派发并由脚本复核 `project_path` 一致性（不一致或缺失时脚本退出码 2 并拒绝登记）。回执包含 `agent_kind` 和 `model` 时，用 `--route-json` 传 `{agent, model, kind, route_index: 0}`，`agent`、`model` 取成功回执，`kind` 取 `brief.exec_kind`。`route_index: 0` 保留事件格式兼容，缺实测模型时省略该参数，报告显示「未记录」。
   - **带上用户的话**（v3，#106）：用户在入口或中途说的、和这个子 issue 有关的话，派发时加 `--user-words "<原话>"` 原样带进开工消息；派出去之后用户又说的，用 `send_to_session` 原样转给执行会话，不转述。开工消息还会自动带上章程摘要、仓库卡（`repo-cards/` 下这个仓的必改路径、热点文件和常见坑）和运行笔记的读法。
   - **预开工**（v3，#107，章程允许时）：对 `early_dispatchable` 里的子 issue 用 `brief … --early` 生成开工消息，其余步骤照常。执行会话基于上游已判通过的代码先开发，PR 保持 Draft，上游全部合入前不发「待验收」；同时在跑的会话数不超过章程的上限。
   - **片子操作另开导演会话**（#338）：子 issue 里写的「在 M4 PRO 上做（不进 PR）」的视频片子操作（出图、出视频、验片、发关卡请求等），lead 不交给写代码的执行会话兼做，另用导演模板开一个 `video-director` 会话来做：在 M4 PRO 跑 `node <video-studio 技能目录>/scripts/vs.mjs dispatch director --film <片子目录>`，把输出的 `send_to_session` 参数原样提交（只带 `model_group: "video-director"`，不传 `effort`、`model`、`agent`），再对新会话 `get_session_runtime` 并用 `vs.mjs dispatch record --role director` 登记，退出码 0 才派活。导演会话的发卡、签名和交片按 `build-accept`「视频」一节：发给用户的确认卡只有定画风、看样、交片和加预算四种，每张都带图片或视频。执行会话只做 PR，开工消息里写明片子操作由导演会话负责。
   - **派发失败的会话马上归档**（用户 2026-11-07 定）：`send_to_session` 报错但回执里有 `target_session_id`、`claim` 被拒、或新会话一开工就报错（用量上限、Agent 起不来），先 `archive_sessions` 归档那个会话；已经 claim 过的再 `batch.mjs release --reason "<原因>"`，修复配置或设备问题后再派，模型备选由 Cindy 处理。
3. **停下。** 派完就结束本轮，不轮询。等待由对账任务看着（见「对账任务」）：lead 和执行会话不建等待类定时任务（等合入、到点复查、自查），等待由对账任务负责。需要到点再做的事用 `node scripts/note.mjs remind --root <总 issue> --from <子 issue 或总 issue> --at <ISO 时间> --text "<一句话>"` 登记，不建定时任务。
4. **被消息叫醒后：** 只做消息点名的那一步，做完就结束本轮，不顺手建定时任务盯后续。因到点提醒醒来后，做完用 `node scripts/note.mjs remind-done --root <总 issue> --id <提醒评论号>` 标掉。
   - **待验收**：先把这个 PR 挂上：`manage_session_prs`（`action: attach`）挂到 lead 自己的会话，再带 `session_id`=执行会话 id 挂到执行会话（执行会话漏挂时兜底；会话标题仍是 `#<PR号>-<人话任务名>丨<MMDD>`，没补前缀就提醒它补，不替它改名）。然后 `node scripts/check-pr.mjs --item <子 issue> --pr <号> --head <消息里的 sha> --repo-dir <目标仓主目录>`（内含 `verify-pr.mjs` 完成证明：CI 已跑的命令直接读 CI 结论，其余按仓库卡在临时工作目录跑并自动反证；不再手工复跑）。再核对 PR 正文里每条「已验证」都附了命令和退出码，缺了判要改；再逐条核对每条「已验证」的命令和对象对得上 SC 原文（同一输入、同一对象、同一判据），换了更简单的输入、换了被测对象、只做了一部分或绕过原文要的行为却按原 SC 编号报通过的（简化版），判要改；按原文做不到的 SC 应在「验收对照」状态列填「未通过」、证据栏写「未达成」，并已发「卡住」；核对检查脚本输出的 `verify` 项（本机命令或 CI 检查未过直接判要改）。验收项是对比或回放类的（拿新旧两套规则跑同一批数据再比结果），在 PR head 的临时工作树里撤掉新规则再跑一次：结论必须跟着变，不变说明新规则那一侧没真跑，判要改（2026-12-07 复盘：PR #115 的回放脚本直接写 `newOutside = oldOutside`，第一轮判了通过）。有不过的项就判要改。全过后，再对照子 issue 的「目标」「原因」「不做」看 diff 是否做对了事；界面证据不合三档判要改（样式档缺「改前 | 改后」截图；交互档——有部件出现、消失或换样子，要进下一层界面再回来，或要连做几步才见结果，任一为是——缺对比截图或缺完整流程 demo；demo 不是照真实界面做、不从产品真实入口点起、没演到 issue 形态清单里的每种样子，也判要改；口径见 thread-to-pr 的 `ui-evidence.md`）；判要改只为 SC 没达成、改动越出范围、做的事不对或 CI 不绿；PR 正文的小出入写进回复，照样判通过。范围外但写了说明且不撞车的文件已由脚本放行，lead 在裁决 `--note` 记一行即可，不补进子 issue 范围；输出里的 `judgement` 只剩撞车文件和反证待判项（`not_red` / `error`，或未传本机仓库目录时的本机条目），由 lead 逐个判断，不认可的判要改。`prereview` 项不过（章程要求预审、当前版本却没有预审记录）判要改。判通过时，按「勾选子 issue 验收项」记录有证据的 SC。裁决先用 `node scripts/event.mjs emit --type verdict_pass --item <子 issue> --pr <号> --head <sha> [--note "…"]`（要改用 `verdict_revise`，`--note` 写要改的条目）写到子 issue，再用 `send_to_session` 回执行会话，第一行写 `批准执行通过 <子 issue> PR #<号>` 或 `批准执行要改 <子 issue> PR #<号>`，要改的条目从下一行起逐条写。同一 head 已派审查和测试时，等两方都回报后再把所有问题合并成一条「要改」发出；只有一方超过 30 分钟仍未回报才可先发，后到的结论并入下一轮，不拆成两条连续打断执行会话。「要改」消息里的修法方向只写要达到的行为和验证办法；涉及数据格式或字段来源时，先在目标仓搜全所有生成方再写，没搜就不写具体格式（2026-11-16 复盘：PraiseZhu/panoptes PR #299 只看了一个生成方就写「从 PR 正文的 Fingerprint 行取指纹」，照做后另一个生成方开的 PR 全卡在 draft）。判通过但要按住不转正式时（章程是同文件串行，且它和另一个 PR 改了同一个文件），`--note` 以「暂缓转正式：<原因>」开头，对账任务就不会催；章程写了同文件并行时不许按住，让它转正式并在 PR 正文「合并顺序」写清先后（这一行由执行会话在判通过后用 `order-line.mjs` 写入，不手写）。判要改不设轮数上限；同样的条目连续两次没有新提交时，发 `[批准执行] 事故或卡住 <owner/repo#号>` 给 BUILD，写清卡点和恢复动作；无 `acceptor_session` 时告诉用户。
   - **已转正式**：`node scripts/check-pr.mjs --item <子 issue> --pr <号> --stage ready`。通过后由原执行会话按 [owner-protocol.md 第 8 步](references/owner-protocol.md) 跟进到 PR 合并或关闭。Mivo 仓 PR 通过后登记合入通知；其他仓按 `pr-merge` 直接合并。
   - **修复要求**：总 issue 模式的执行会话修完并确认 CI 全绿后重新向 `lead_session` 回报，不发送子 PR 合并前验收请求。direct 模式修完后对新 head 重做自检、直接转正式并合并，修复中不回报；闭环做完再给 `acceptor_session` 发下一次 `[批准执行] 交接验收`。
   - **对账：复核**：判通过后 PR 有新提交时运行 `node scripts/check-pr.mjs --item <子 issue> --pr <号> --stage recheck --accepted-head <最新通过 head>`，通过后为当前 head 重新写 `verdict_pass`。
   - **暂缓转正式**：同文件串行时，lead 在 `verdict_pass` 的 `--note` 中写 `暂缓转正式：<原因>`；没有该前缀就按正常流程转正式。
   - **对账：交合并请求**（`request_merge`，v3，#105）：Mivo PR 审查放行，或 PraiseZhu/xindong 名下非 Mivo PR 当前 head 通过裁决、CI 全绿，等待超过 10 分钟。依赖没合入时不交。`node scripts/batch.mjs merge-request --pr <owner/repo#号> --root <总 issue> --lead <lead 会话 id>`，把输出的 `pr_merge_input` 交给 `pr-merge` 的 `build-request.mjs`。`route: partner` 交合并伙伴（交出前用 `event.mjs emit --type merge_requested` 记录），`route: self` 按 `pr-merge` 执行。direct 模式必须同时核对当前 head 的 prereview；脚本拒绝时按实际缺项处理。子 PR 的合并授权由 lead 按运行章程、当前 head 的裁决和 `pr-merge` 门禁处理；BUILD 不接收子 PR 合并前验收请求。需要 BUILD 参与时只使用消息表中的 4 种固定前缀。
   - **对账：叫醒 lead**（`wake_lead`）：按消息第二行处理。收到因修复员归档恢复失败当场转来的 `批准执行对账：疏通 <目标地址>` 时，同样按消息里的 `ref` 与目标地址核查该会话并处理，并留意本机修复员已归档。当前 head 缺少通过裁决时按「对账：复核」处理。请示未答复时按「请示」处理。待验收没裁决，做上面的「待验收」；转正式后长时间没有新提交也没有新的审查结论，查审查机和本 PR 的跟进会话；审查放行没进合并队列时，核对 CI、依赖、审查与 e2e 后按章程决定 `request_merge` 或继续等待；审查放行没进合并队列而章程没授权时，发 `[批准执行] 需要用户点名 <owner/repo#号>` 给 BUILD；执行会话送不到，按「会话失联」处理。Mivo PR 已交合并请求或按本仓规则进入合并伙伴队列超过 30 分钟仍未合入时，只读查合并伙伴的队列和车道状态：合并伙伴运行在 M4 PRO，状态文件是 `~/.local/state/praise-merge/lanes.json` 和 `~/.local/state/praise-merge/queue.json`（lead 在 M4 PRO 上直接只读查看；在 M3 MAX 上经 `ssh -o BatchMode=yes -o ConnectTimeout=5 m4-pro` 只读查看，核对 `lanes.json` 的 `paused` 状态和 `queue.json` 中该 PR 的 `status`、`reason`、`after`；读不到状态文件时如实报告缺哪项证据）。车道暂停、PR 被拒、过期或不在队列时，发 `[批准执行] 事故或卡住 <owner/repo#号>` 给 BUILD，写清卡点和恢复动作；无章程时告诉用户卡在哪、具体原因和谁能解；不替合并伙伴合并，不改合并伙伴的状态。合并被堵时，lead 给用户的汇报不能写「不需要你做什么」。
   - **发给执行会话的消息送不到**（回执 `ARCHIVED`、`DELETED`、`AGENT_NOT_READY` 等）：在子 issue 上评论「批准执行未送达：<原消息第一行>（<错误码>）」，发 `[批准执行] 事故或卡住 <owner/repo#号>` 给 BUILD；按「会话失联」处理。`DELIVERY_UNKNOWN` 先 `get_chat_history` 核对再决定是否重发（参数 `{"session_ids":["<会话 id>"],"roles":["user","assistant"],"limit":5}`；键是复数的 `session_ids`）。
   - **请示**：lead 自己判断；符合下列五种点名原因的事，发 `[批准执行] 需要用户点名 <owner/repo#号>` 或 `[批准执行] 改总 issue 范围 <owner/repo#号>` 给 BUILD，写清问题、选项和推荐。随后用 `send_to_session` 回复执行会话，送达后跑 `event.mjs emit --type ask_lead --item <子 issue> --resolves <请示事件 id> --note "<结论>"` 结束对账等待。
   - **卡住**：能在范围内换做法，就把结论发回执行会话。范围或验收标准必须改，或遇到缺权限、缺环境：发 `[批准执行] 事故或卡住 <owner/repo#号>` 给 BUILD，写清缺少的权限、环境或需要调整的范围；
   - **已合并 PR #N**（执行会话发来）、**praise-merge 已合并**（只有 Mivo PR 有）或 lead 按 `pr-merge` 自己合完非 Mivo PR 后，按同一顺序处理。确认 GitHub 上 PR 已合入后，lead 关闭仍开着的对应子 issue。再跑第 1 步的 `batch.mjs status`。`to_archive` 不带 `pinned` 字段，归档前用 cindy_helper `list_sessions` 在会话所在电脑按 id 核对置顶状态，跳过置顶和无法确认状态的会话。对其余会话逐个用 `archive_sessions` 归档。每成功归档一个，就用 `node scripts/batch.mjs archived --item <子 issue> --session <会话 id>` 记下来。GitHub 插件为这个 PR 另开的跟进会话不在 `to_archive` 里：再用 cindy_helper `find_pr_sessions`（参数 `{"pr":{"repo":"owner/repo","number":N}}`）查这个 PR 的关联会话，标题以 `#<号> ` 或 `#<号>-` 开头、仍活跃、未置顶（同样用 `list_sessions` 核对）、不是 lead 自己的，也用 `archive_sessions` 归档，不记 `batch.mjs archived`；只提到过 PR 链接的会话标题不带这个前缀，不动（2026-12-07 复盘：PR #115 合并后，插件开的「#115 …」跟进会话仍活跃）。最后派新放开的子 issue。用户说「继续」时也按这个流程对账。
   - **PR #N 已关闭未合并**。按共用规则「任务 issue 范式」第 14 条「PR 没合就关了」归类处理。
5. **收工。** `all_done` 为真：按「先部署、拿到证据，再清理、交接」的顺序收尾（有 `acceptor_session` 时交接给 BUILD，无 `acceptor_session` 时向用户报告全部合入）：
   - **工作台 run 合并后立即五机同步（B2，2026-12-09 用户定）**：本 run 有 `PraiseZhu/ai-workspace`（含技能）的子 PR 合入时，先在 M4 PRO 上对「五机工作台与配置同步（早班 06:30）」（任务 id `<task-id:fleet-sync>`）跑一次 `schedule_run_now`（调用前确认该任务当前不在运行）。等跑完后读同步管家工作区的 `state/last_sync_report.json`，把 `status`、在线设备数、B1 自检结果写进总 issue「上线后验证」；`status` 不是 `OK` 时按报告里的 `ATTENTION` 内容如实报给 BUILD。
   - **先清理本 run 的自动化（2026-12-07 用户定，放在归档会话之前）**：
     - 收集 lead 自己和它派出的全部执行会话的会话 ID（覆盖 `to_archive` 那批及本 run 已归档的执行会话再加 lead），以及本 run 全部子 PR 链接（`node scripts/reconcile.mjs --root <总 issue> --report` 已汇总本 run 会话 ID 和 PR 链接）。
     - 在 M3 MAX、M4 PRO 两台电脑各跑 `schedule_list`（`device=<对应 deviceId>`、`compact=true`、不按状态筛，含 `paused` / `expired`）：按每个会话 ID 用 `targetSessionId` 查，按每个 PR 链接用 `query` 查。
     - **不删**：两条共用的「PR 推进 · 批准执行对账 · M3 MAX」「PR 推进 · 批准执行对账 · M4 PRO」、BUILD 会话自己的定时任务、以及不绑本 run 会话也不含本 run PR 链接的任何任务。
     - 其余命中的逐条 `schedule_delete`（带 `device`），删完在两台电脑用同一条件回查为零；把**自动化删除清单**（逐条 `id` + 名称 + 设备；无命中时显式写「已核查 M3 MAX / M4 PRO，本 run 无残留自动化（0 条）」）追加写进运行报告和交接 BUILD 的消息。
     - 推进过程中不建等待类定时任务（等合入、到点复查、自查），等待由对账任务负责；本步只清理仍残留的本 run 自动化（含执行会话 GitHub PR 跟进留下的任务）。
   - **清工作树（放在「清自动化」之后、交接之前）**：
     - 在执行会话所在电脑对本 run 涉及的目标仓跑 `git worktree list` 与 `git branch`，按已合并 PR 的分支名和合并 head 核查残留工作树与本地分支（含主仓 `.worktrees/<名>` 与 `.cindy-worktrees/<名>`）。
     - 删工作树前先看 `git -C <路径> status --porcelain`：工作树干净时直接 `git worktree remove <路径>`；非干净时先备份到目标仓主目录 `_tmp/worktree-backup/<名>/`（未跟踪文件原样复制，已跟踪文件的未提交改动用 `git -C <路径> diff --binary HEAD` 存为 `tracked.patch`），确认备份已落盘后再用 `git worktree remove --force <路径>` 移除（`--force` 会丢弃未提交改动，不得跳过备份），并在交接记下备份相对路径与文件数；本地分支仅在末端提交等于已合并 PR 的合并 head 时才删除，按 cleanup-branch 自动删除同仓、非默认且非受保护、SHA 与合并 head 一致的远端分支，平台已删记「平台已删」。
     - 清理完复跑 `git worktree list` 与 `git branch`，先去掉或替换本机绝对路径前缀（仅保留相对仓库根的路径或工作树名、HEAD 与分支名，避免命中 `render-acceptance-handoff.mjs` 的本机绝对路径校验），再将脱敏后的两条命令输出写入交接评论的「清工作树」一栏；`result.closeout.prs[pr].worktree_cleaned` 填 `{target, source, checked_at}` 对象（`target` 写脱敏后的工作树/分支核对输出及备份相对路径，`source` 写 `git worktree list; git branch`，`checked_at` 写核对时间）。

   再跑 `node scripts/reconcile.mjs --root <总 issue> --report`，把输出的运行报告（含本 run 会话 ID、PR 链接与上面的「自动化删除清单」）贴到总 issue（各阶段用时、审查轮数、判通过后新增提交数，用来和以前的 run 对比）。运行报告的「类型」「模型」取最近一次派发事件的实际 `route`；旧事件没有路线时写「未记录」，不按当前默认路线倒推。有 `acceptor_session` 的总 issue 按下面「交接给 BUILD」送交验收，由 BUILD 验收和关闭。缺这个字段时，照旧向用户报告全部合入及验证情况。执行会话 PR 合并前不归档；PR 合并后由 lead 按 `to_archive` 归档（第 4 步，收工时在完成自动化清理后再确认全部执行会话已归档）。全设备只有一个扫地僧，跑在 M4 PRO 上，经 SSH 清理各台电脑。遗漏的会话按 M4 PRO 扫地僧的归档规则（见 [ai-workspace PR #71](https://github.com/PraiseZhu/ai-workspace/pull/71)）兜底归档（扫地僧只留作会话归档兜底，分支和工作树由 lead 在本步按磁盘核对自行清理）。

   **交接给 BUILD。** 对照 GitHub 上已合入的子 PR、lead 裁决和总 issue 的整体验收项，写交接证据文件（须填完整 `result.closeout` 五步与 `result.automation_cleanup` 自动化删除清单）。轮次第一次填 1，修复后取对应修复要求的轮次加 1。用 `node scripts/render-acceptance-handoff.mjs post --root <总 issue> --round <轮次> --json <交接证据文件>` 发布交接评论：脚本发评论前会先跑一次只读自检（核对全部已合并子 PR 在合并 head 上有带「审查：通过」「e2e：通过」的 `verdict_pass` 或新 Mivo 审查机放行 + e2e 记录、`result.closeout` 五步及 `target`/`source`/`checked_at` 和白名单齐全、自动化删除清单与运行报告齐全、GitHub 读取无失败），任一项缺漏或读不到都会非 0 拦下且不发评论、不输出 `message`，补齐后再重跑。自检通过后把脚本输出的 `message`（第一行是 `[批准执行] 交接验收 · 第 n 次 <owner/repo#总号>`，第二行是评论链接，第三行起是 `自动化删除清单：…`）通过 `send_to_session` 发送给 `target_session_id`（章程的 `acceptor_session`）。被 BUILD 退回时（无论是自动化残留、缺自动化删除清单、收尾清单不全退回，还是验收不通过要求补证）：补证写进 issue 评论，再只发一条 `[批准执行] 交接验收 · 第 N 次 <ref>` 重交；不发没带 4 种前缀的消息，每次退回后只发这一条。重交消息第二行的链接必须能让 BUILD 读到补证，指向补证评论或已更新的交接评论（同轮退回补证用 `--resubmit` 更新该轮交接评论，或先贴补证评论再传 `--supplement-url <补证评论链接>`；新轮次则用下一轮 `--round` 发布新交接评论）。交接后若 BUILD 的验收结论是「待上线后核」，BUILD 会当场取消置顶并归档 lead，后续上线后核不过时由 BUILD 新建 lead；lead 不要让用户别归档或保留本会话等上线后核。

   证据文件写 `check.rows`（每个子 issue 一行，带 `ref`、`pr`、`merged`、`accepted_head`、`current_head`、`head_moved`、`lane`、`pushed_after_ready`；计划时已关闭的写 `state: "closed"`）和 `result`。`result` 含 `conclusion`、全量 `sc`（每项 `id`、`result`、`evidence`，可加 `hint`）、`closeout`（`residual_schedules` 与按 `owner/repo#PR号` 分的五步 `deploy`/`first_run`/`schedules_deleted`/`worktree_cleaned`/`archived`）与 `automation_cleanup`（自动化删除清单），可加字符串数组 `focus`、`not_verified`、`post_launch`、`scope`。未跑的人工作业按「勾选子 issue 验收项」标记。发消息前确认评论链接有效；已贴评论时重复运行会复用同轮链接（补证重交加 `--resubmit`）。投递回执为 `DELIVERY_UNKNOWN` 时先查收件会话；确实未送达时记录错误和评论链接，告知用户。

**勾选子 issue 验收项。**

lead 判通过时，把当前 head 有证据的子 issue SC 编号交给 `node scripts/batch.mjs mark-sc --issue <子 issue> --sc 1,3`。没有可勾项时跳过命令；脚本报错就先核对正文和裁决再继续。未实测的 `cindy-mac`、`cindy-windows`、`cindy-linux`、`paid` 项留空，交接前按以下流程分流：
- **界面档真机项**（样式档或交互档且有 `cindy-mac` / `cindy-windows` / `cindy-linux` SC，不论标「证据：自动」还是「证据：看画面」）：执行会话在提审前、合并前按 `global-rules/real-device-check.md` 做完；提审时没做完的，lead 判「要改」打回；交接时 lead 只核对证据在不在，缺了打回执行会话补齐，不自己补跑，也不在合并或清工作树后补跑（补跑会用对照页覆盖总站上已发布的交互演示，`fail` 也拦不住已合入的 PR）。流程是：出测试包、装到测试机、按形态清单和流程清单只截插件区域并存界面结构、跑三层比对并随 PR 演示发布对照页；「证据：自动」且三层全过写「证据：自动」与对照页地址，「请人看」、标了「证据：看画面」或代测卡住未能完成的项，在交接评论里标「人工手测」，写明谁测、何时测、怎么测（卡住时写明代测卡在哪），并附**对照页地址**（`.../real/index.html` 与 `.../real/result.json`）和**测试包路径**（附脱敏后的 `test-pack.mjs` 输出 JSON，含 `name`、`package`、`sha256`，`package` 把家目录前缀替换为 `~/` 或相对路径，不含本机绝对路径）；合并后卸载测试包。
- **非界面档真机「证据：自动」项**：先派一个 `praise-handtest` 代测会话拿到自动证据再交接——选有所需数据的电脑，操控前用 `list_machines` 确认 idleSeconds ≥ 1800（闲置 ≥ 1800 秒）且不是用户所在电脑，屏幕操作限时 15 分钟，不发起计费生成，装插件只装本 PR 对应的这一个构建（界面档用测试包）并在点确认前先截图权限清单（用户「批准执行」与常设授权覆盖「为验收本 issue 装一次本 PR 对应构建」，只限那一个插件、那一个版本、那一次安装；装别的、迁移作品库、退出 Cindy 仍不做）；拿到自动证据后按实测结果填交接，代测无法完成时在交接评论里标「人工手测」，并写明代测卡在哪以及谁测、何时测、怎么测。
- **`paid` 层与非界面档「证据：看画面」项**：留给用户确认，在交接评论里标「人工手测」，写明谁测、何时测、怎么测。

若未实测项属于子 issue 而非总 issue 的 SC，把子 issue 与编号列进 `result.not_verified`（界面档真机项同样附对照页地址和测试包路径）。

**收到修复要求。**

1. 收到以 `总 issue 修复要求 <owner/repo#总号> · 第 n 次` 开头的消息，或 BUILD 重开 lead 时附带的 `repair`，按原轮次处理。单独收到时用 `node scripts/charter.mjs parse-repair --message <消息文件>` 取 `root`、`round` 和各 SC 的问题、证据。核对这是本会话负责的总 issue，且 GitHub 上有对应轮次的 BUILD「不通过」评论和同样的修复要求。
2. 按任务 issue 范式在同一总 issue 下开修复子 issue，把有证据的问题、受影响 SC、复现办法写入验收标准。给修复子 issue 回链 BUILD 评论并记录其轮次和所覆盖的 SC。重试时先查已有子 issue，对同一轮同一问题补挂或接续已有记录。挂好后更新总 issue 清单，回到第 1、2 步查依赖并派出。
3. 本轮修复子 PR 全部合入且对应子 issue 关闭后，按第 5 步交接第 n+1 次。用该轮的新证据；旧轮次的重复消息沿用已登记的修复和交接。

**合并通知。** 只有 Mivo PR 有伙伴通知。转正式且 `check-pr.mjs --stage ready` 通过后，运行 `node scripts/batch.mjs notify --pr <owner/repo#号> --lead-address <lead 的跨电脑地址>`，将输出消息发给合并伙伴；合入后伙伴发 `praise-merge 已合并 <owner/repo>#<号>`。

- 老仓 `xindong/mivo-canvas-plugin` 使用 `review:merge-ready` 作为审查放行标签，目标分支可为 `main` 或 `integration/*`。PraiseZhu 的 PR 须有 `order-line.mjs` 写入的有效「合并顺序」，praise-qa[bot] 和伙伴白名单内的其他作者沿用免顺序规则。
- 新仓 `xindong/cindy-mivo-plugin` 只自动接 PraiseZhu 开的、指向 `main`、正文有有效「合并顺序」的 PR（只由 `order-line.mjs` 写入）。审查放行标签是 `mivo-review:merge-ready`，须由 PraiseBuild 在当前提交推送后打上。`review:merge-ready` 是 github-actions[bot] 写的批准标签，用于伙伴核对非 admin 作者的批准。新仓不预审（`start.mjs` 默认章程 `prereview: off`）、不派本地审查 Worker，本地只派 e2e、审查取审查机放行（当前 head 的 `review-pr` 检查结论为 success、标题不含「自动放行」，且 PR 带 `mivo-review:merge-ready` 标签），通过记录写 `prereview` 备注 `审查：放行（审查机，<review-pr 检查链接>）；e2e：通过（<Worker 或报告编号>）`；两处例外仍须本地审查（记录写 `审查：通过（<Worker 或报告编号>）`）：当前 head 的 `review-pr` 标题含「自动放行」（受保护路径），或 PR 走加急 admin 合并。老仓 `xindong/mivo-canvas-plugin` 审查机已停，照旧本地单审 + e2e。
- Mivo PR 按既有顺序规则分流；两仓均需本仓的审查放行标签才进入合并伙伴路径。
- 「合并顺序」行只由 `node scripts/order-line.mjs write --item <子 issue> --root <总 issue> --pr <号> --order <无|等 #N 合入后>` 写入（direct 模式 `--root` 填独立 issue 本身）：脚本按 `merge-request` 同一口径核对当前 40 位 head 上的判定——总 issue 章程是 direct 且总 issue 就是这个 issue 时，认写明审查与 e2e 都通过的 `prereview`；其余一律须有 lead 记在该子 issue 上、本 PR 当前 head 的最新裁决 `verdict_pass`（执行会话自己的 `prereview` 不能替代 `verdict_pass`），目标仓为新 Mivo 仓（`xindong/cindy-mivo-plugin`）时还须在当前 40 位 head 的 `verdict_pass` 或 `prereview` 中有写明 e2e 通过的记录（口径同 `check-pr.mjs --stage merge` 的 `review_e2e_record`），才写成 `合并顺序：无（自检 <40 位 head>）` 或 `合并顺序：等 #N 合入后（自检 <40 位 head>）`；判定缺失、head 对不上或证据读不到时退出码 2，正文不动。lead、执行会话都不手写这一行。PR 再推提交后不用手删旧行（版本号对不上，合并伙伴不接单），新 head 判定通过后重跑脚本即可。

子 PR 的合并授权由 lead 按运行章程、当前 head 的裁决和 `pr-merge` 门禁处理；BUILD 不接收子 PR 合并前验收请求。需要 BUILD 参与时只使用消息表中的 4 种固定前缀。

用户在 lead 会话里说「合并」时（例如非 BUILD 开出的 lead 或用户主动授权），按 `pr-merge` 分两路（用户 2026-11-08 定）：
- Mivo 仓（`xindong/mivo-canvas-plugin`、`xindong/cindy-mivo-plugin`）的 PR 交给合并伙伴，输入里带 `notify_session`（lead 的跨电脑地址），交出前先用 `node scripts/event.mjs emit --type merge_requested --item <子 issue> --pr <号> --head <sha>` 记下已交合并请求；伙伴合入后给 lead 发 `praise-merge 已合并 <owner/repo>#<号>`，lead 按第 4 步处理。只有 Mivo PR 有这条伙伴通知。
- 其他仓的 PR 不交伙伴，由 lead 按 `pr-merge` 的标准自己合：读当前 head 的 `local-review` 档位，补齐所需审查并写回结论；没有该检查仍需单审和 e2e。单审和 e2e 通过后、合并前，先在当前 head 用 `node scripts/event.mjs emit --type prereview --item <子 issue> --pr <号> --head <审过的 head> --note "审查：通过（Worker 或报告编号）；e2e：通过（Worker 或报告编号）"` 记一条事件并跑 `node scripts/check-pr.mjs --item <子 issue> --pr <号> --stage merge` 通过后再合并。其余合并门禁与派工模型也以 `pr-merge` 为准。lead 合进去后直接按第 4 步归档会话、派下一批。

非 Mivo PR 和没登记伙伴通知的 Mivo PR，主要靠执行会话发「已合并 PR #N」叫醒 lead，用户用别的方式合并时也一样。漏收通知时，用户说「继续」仍可触发对账。执行会话和伙伴的通知都走第 4 步，`batch.mjs status` 不再列出已记录归档的会话，因此收到两条通知也只归档一次。

**会话失联。** lead 发给执行会话的消息 30 分钟内还没开始处理时，先确认任务所在电脑并读工具当前 schema。`get_session_runtime` 和 `list_session_queue` 只能查询本机会话，按以下分支取证。任一查询返回 `NOT_FOUND`、`HOST_NOT_READY`、其他错误或查不到时，停下并报告（发 `[批准执行] 事故或卡住 <owner/repo#号>` 给 BUILD），写明查询对象与缺少的证据；不判定为失联，也不接手。
- 本机：用 cindy_helper 的 `get_session_runtime` 和 `list_session_queue` 核对运行状态、消息入队时间及是否正在投递。运行轮已结束、该消息仍未被消费且 `consuming=false`，就判定消息卡住：用 `cancel_session_queued_message` 撤回自己发出的卡住消息，确认撤回成功，再归档旧会话、`node scripts/batch.mjs release --item <子 issue> --reason "<运行态、队列和撤回回执的依据>"`，回第 2 步按共享 session 路线新开执行会话接手原 PR，交接时带上撤回消息中的未完成要求。撤回失败或消息已在投递时重新核实，确认处理归属后再派；正在运行或正常等待的会话保留原负责人。
- 另一台电脑：用 `get_chat_history`，`session_ids` 仅含一个 `deviceId::sessionId`，以少量最新记录核对最后活动时间。历史时间不能证明运行已结束或队列未消费；保留原负责人，报告需要在目标电脑补运行态和队列证据，在取得证据前不撤回、不释放认领、不重派。

对账任务仍在执行会话 6 小时没有新提交、没有在跑的检查、也没发「卡住」时敲门探活，送不到会改成叫醒 lead。被这样叫醒、用户问进度（「进展」）或看到某个子 issue 很久没动时，也按上述本机/跨机分支与查询失败规则核实。只有活跃会话确实需要提醒时才 `send_to_session` 催一次；成功排队的消息沿用原回执，未消费超时按本节处理。新会话的开工消息会写明接着已开的 PR 做。

边界：lead 负责验收与推进，合并按「合并红线」执行。

## 对账任务

对账脚本的 GitHub 读取和写入都由 `scripts/lib/github.mjs` 注入 PraiseBuild GitHub App 安装令牌。脚本按仓库 owner 选择安装，`PraiseZhu` 与 `xindong` 的搜索分别使用各自安装额度后合并结果。令牌从 M4 PRO 的 `agent-secret` 读取并按 owner 缓存在 `~/.claude/state/approve-exec/`，缓存文件权限为 600，M3 MAX 没有本地凭证时经 `ssh m4-pro` 请求签发。取不到安装、凭证或缓存锁时会直接失败并写明 owner，不使用个人 `gh` 登录。手动指定搜索作者可传 `--owner <GitHub 登录名>`，定时入口通过 `APPROVE_EXEC_OWNER` 传递同一值。

用 Cindy 定时任务的脚本模式运行 `scripts/reconcile-tick.py`，无需调用模型，每 5 分钟一轮（cron `*/5 * * * *`）。每轮对带运行章程、还开着且 lead 在本机（或 lead 设备不在 `APPROVE_EXEC_RECONCILE_DEVICES` 集合中时由集合第一台兜底）的总 issue 跑一次 `scripts/reconcile.mjs`；lead 在 `APPROVE_EXEC_RECONCILE_DEVICES` 的另一台电脑上时，仍会检查未关闭子 issue 的认领设备别名，若存在执行会话在本机的子 issue，只为本机执行会话计算并投递 `target` 为 `owner` 的动作（停滞提醒、广播笔记等），其余无本机执行会话的总 issue 记 `other_device_roots`、不读 PR。lead 所在电脑对执行会话在另一台对账电脑上的 `owner` 动作直接跳过（记 `skipped: OTHER_DEVICE`，原因写明执行会话所在电脑），不回落 lead、不记 `note_owner_unreachable`。只读 GitHub，现算每个子 issue 和总 issue 收尾在等谁、等了多久，到期就叫醒本机的目标会话。期限见 `scripts/lib/reconcile-rules.mjs` 顶部的表：

| 等待 | 在等谁 | 期限 | 到期动作 |
|---|---|---|---|
| 依赖已合入、子 issue 尚未派发 | lead | 15 分钟 | `wake_lead` |
| 请示没有答复 | lead | 15 分钟 | `wake_lead` |
| 待验收没有裁决 | lead | 15 分钟 | `wake_lead` |
| 判通过后 PR 还是 Draft | 执行会话 | 30 分钟 | `wake_owner`（lead 写了「暂缓转正式」且章程不是同文件并行时不催） |
| 转正式后没有新提交也没有新的审查结论 | 审查机、执行会话 | 2 小时 | `wake_lead` |
| 审查放行后没进合并队列 | lead | 10 分钟 | 章程授权时 `request_merge`，否则 `wake_lead` |
| Mivo PR 已交合并请求，或按本仓规则进入合并伙伴队列，仍未合入 | 合并伙伴 | 30 分钟 | `wake_lead` |
| 开发或返工中 PR 检查已完成且无新提交、无「待验收」 | 执行会话 | 30 分钟 | `wake_owner` |
| 开发或返工中没有新提交、没有在跑的检查、没发「卡住」 | 执行会话 | 6 小时 | `wake_owner` |
| 判通过后 PR 的代码版本变了 | lead | 立即 | `recheck` |
| 全部子 issue 已关闭、总 issue 尚未交接验收 | lead | 30 分钟 | `wake_lead` |

它不存进度状态：本机只有一份门铃缓存和一份动作日志（`~/.claude/state/approve-exec/`），缓存记录叫醒级别与首次叫醒时间（兼容旧版数字时间戳），缓存丢了最多多敲一次门，读 GitHub 失败或额度不足时不清缓存。它不向 GitHub 写任何内容，不合并，不改代码。

**叫醒没回音逐级升级**：第 0 分钟叫醒目标；同一动作第 20 分钟仍到期，默认按需新建一个一次性静默修复员会话（`sessions.dispatch` 不传 `target_session_id` 和 `idempotency_key`，`title` 为「修复员 · 疏通 <ref>丨<MMDD>」，`silent: true`，由对账任务的 `modelGroup` 与 `workingDir` 决定路由和目录；本轮正常结束后由宿主按静默派发自动归档），发送首行 `批准执行对账：疏通 <目标地址>` 的消息（记 `escalated_fixer`；仅在部署过渡期显式设了 `APPROVE_EXEC_FIXER_SESSION` 时照旧发给该常驻会话，此时送修复员返回 `ARCHIVED` 先调 `sessions.unarchive` 取消归档并重送一次——宿主支持该接口且重送成功记 `fixer_restored`，宿主不支持、取消归档失败或重送仍失败时把同一条疏通消息当场送上一层、记 `fixer_unreachable_upper`、不取消第 40 分钟的第 2 级上报，无可用本机上级时记 `fixer_unreachable`）；第 40 分钟仍到期往上报一层——执行会话报给 lead，lead 和 direct 执行会话按 `[批准执行] 事故或卡住` 发给章程的 `acceptor_session`（上一层在本机时直接发，上一层在别的电脑且未设 `APPROVE_EXEC_FIXER_SESSION` 时同样按需新建一次性静默修复员「修复员 · 上报 <ref>丨<MMDD>」发送 `批准执行对账：上报 <上一层地址>` 转发；章程缺 `acceptor_session` 时只记 `no_upper`）。每一级只发 1 次（防重靠本地缓存已记级别），报过上一层后同一动作 24 小时内不再重复；任何一级之前不再到期即清缓存停止升级。

每轮先查 GitHub REST 的 `core` 额度。剩余低于 500 时跳过本轮，在 `due-log.jsonl` 写一条 `rate_limit`，记录剩余额度、阈值和重置时间。开跑后结合单次响应头里的余额和本轮调用计数，余额估计到 200 时停读。GitHub 读取最多用 520 秒。某个总 issue 读取失败时，本轮摘要的 `skipped_roots` 列出总 issue 和原因，其余读取成功的照常处理。`calls` 记录实际尝试的 `gh` 调用，按仓统计，账号、搜索和额度查询归入 `other`。

M3 MAX 和 M4 PRO 各建一条「PR 推进」任务，独立运行，不绑会话。任务名分别为「PR 推进 · 批准执行对账 · M3 MAX」和「PR 推进 · 批准执行对账 · M4 PRO」。定时任务配 `modelGroup: "praise-small-logic"`、`workingDir` 为技能仓项目目录，供按需新建的修复员会话继承；命令用 `APPROVE_EXEC_SELF_DEVICE` 传入本机设备号，`APPROVE_EXEC_RECONCILE_DEVICES` 传入逗号分隔的对账设备号集合（不再设 `APPROVE_EXEC_FIXER_SESSION`，仅部署过渡期可选）；敲门模式只叫醒本机会话。批准执行的入口是 M4 PRO 上的 BUILD 伙伴；主控和执行会话只开在这两台（新建时显式传 `device`），两条任务合起来全覆盖。会话开在其他电脑上时提醒送不到，原因是 Cindy 定时脚本的 `sessions.dispatch` 只查本机数据库、不能跨机叫醒（见 Cindy 源码 `apps/desktop/src/main/scheduler-host/script-capability-broker.ts:499-572` 与 `apps/desktop/src/main/maker-ipc/register.ts:14517-14529`）。

第 0 分钟叫醒目标在另一台电脑上时，未设 `APPROVE_EXEC_FIXER_SESSION` 时目标在对账集合的另一台电脑上记为 `OTHER_DEVICE`，不在 `APPROVE_EXEC_RECONCILE_DEVICES` 集合中时由集合里排序第一的设备记 `device_unreachable`（错误码 `UNRECONCILED_DEVICE`，同时计入本轮摘要计数与 `unreachable_targets`），其余对账设备仍记 `OTHER_DEVICE`；未设 `APPROVE_EXEC_RECONCILE_DEVICES` 时所有异机目标均记 `OTHER_DEVICE`。第 40 分钟上一层在另一台电脑上时，未设 `APPROVE_EXEC_FIXER_SESSION` 同样按需新建一次性静默修复员发送 `批准执行对账：上报 <上一层地址>` 转发（过渡期设了 `APPROVE_EXEC_FIXER_SESSION` 时，异机目标与异机上一层照旧交给该会话转发）。日志用 `deliver_to` 保留完整会话地址，用 `deliver_message` 保留原样正文。默认只记录到期动作，核对无误后切到敲门模式。建任务、切模式和停止的步骤见 README「对账任务」。没有章程的 run 不归它管。

带广播标志的运行笔记（`node scripts/note.mjs add … --broadcast`）也由它转成敲门，通知还在开发的兄弟会话。

## 执行会话的规矩

开工消息就是执行会话的全部指令，完整说明见 `references/owner-protocol.md`。Draft PR CI 全绿后叫 lead 验收。通过后执行会话转正式，跟进到 PR 合并或关闭。拿不准时发「批准执行请示」给 lead 并等回复。等 CI 时留在本轮。执行会话同样不建等待类定时任务（等合入、到点复查、自查），等待由对账任务负责，被对账叫醒只做消息点名的那一步；执行会话自己的 GitHub PR 跟进（GitHub 插件 `pr` 技能）保留。合并按下文授权执行。

常规与加急合并均按 pr-merge 的分支安全条件默认带 `--delete-branch`，条件不足时去掉该参数，合并后按 cleanup-branch 复核并清理。

## 加急合并

只有入口消息（或之后用户的当次消息）明确授权对哪些 PR（或本次全部子 issue）做 admin 合并时才走这里。没写就不走，只报告可合并。

1. 执行会话发来「已转正式」、`check-pr.mjs --stage ready` 通过后，按 `orca-fanout` 派两个 Orca Worker。单审的 `model_group` 取 `review-packets.mjs` 输出的 `review_route`（`praise-review` 或 `praise-review-deep`，只能升不能降），端到端验证使用 `praise-e2e`；建 Worker 时 `working_dir` 显式传目标仓在 Worker 所在电脑上已登记的项目目录（或项目内 worktree），让 Worker 归到目标仓项目。具体审查门禁见 `pr-merge` 第 4 步。
2. 单审没有确认成立的 P0/P1/P2、e2e 通过后，先在当前 head 用 `node scripts/event.mjs emit --type prereview --item <子 issue> --pr <号> --head <审过的 head> --note "审查：通过（Worker 或报告编号）；e2e：通过（Worker 或报告编号）"` 记一条事件并跑 `node scripts/check-pr.mjs --item <子 issue> --pr <号> --stage merge` 通过，才合并：`gh pr merge <号> --repo <owner/repo> --admin --match-head-commit <审过的 head> --squash --delete-branch`（仓库不允许 squash 时用它允许的方式）。有问题就发给执行会话修，修完重新单审和 e2e。
3. 合入后回到第 1 步派下一批。

## 合并红线（最高优先级）

除下面四种用户授权的情况外，任何 lead、owner、reviewer、tester、Mini session、worker 或本 skill 都不得合并、自动合并、启用 auto-merge、点击合并或调用 gh pr merge。第一种是用户在提示词里明确授权加急 admin 合并的 PR，由 lead 按「加急合并」执行。第二种是用户说「合并」的 PR：Mivo 仓由合并伙伴按其标准合并；其他仓由收到这句话的会话按 `pr-merge` 的标准自己合并。第三种是用户的长期授权（2026-11-08，PraiseZhu/praise-merge#38）：满足「合并通知」所列本仓自动接单条件的 Mivo PR 由合并伙伴自动合并。lead 和执行会话不替 PR 挂审查放行标签；第四种是用户在批准执行运行章程中授权 lead 合并本次 PraiseZhu 或 xindong 名下非 Mivo 仓的 PR。章程须开启 `merge.auto_request` 且覆盖目标分支；lead 用 `merge-request` 核对当前 head 的通过裁决、依赖和门禁，再按 `pr-merge` 取得审查与 e2e 结论后合并。`admin`、跳过门禁、改 CI 仍须用户当次点名。部署授权（2026-12-07 用户定）：BUILD 开出的 lead 推进的 PR 合入后需要部署才生效时，lead 验收通过后，按仓内已有部署入口部署并拿首轮真实运行证据，失败按入口回滚并报告；手测仍放在全部合入后、关总 issue 前。PR Ready、required checks 通过、管理员权限或开工消息里的提交/推送授权，都不构成合并授权。

## 保证等级

T1：skill 纪律加脚本校验，不是宿主强制隔离。`batch.mjs` 只读 GitHub 算状态，派发防重靠子 issue 评论（只认当前 gh 账号，两个 lead 同一时刻派同一个子 issue 时拦不住）；`check-pr.mjs` 只读检查 PR head、Draft、必需 CI、改动范围、PR 正文与待定问题。对账任务负责发现八种情况：请示未答复、待验收没裁决、判通过没转正式、转正式后审查停滞、审查放行没进合并队列、Mivo PR 交了合并或进队列超 30 分钟仍未合入、开发中没动静、判通过后代码变了；它只读 GitHub、不存进度状态，判停滞依据提交、检查、标签、review、已交合并请求和请示事件。它不负责合并、改代码、判断审查意见对不对。对账任务没建、电脑关机、gh 读不了或 run 没有章程时没有任何提醒，仍靠「进展」和用户兜底。事件由 `scripts/event.mjs` 统一写，判通过后的复核由 `check-pr.mjs --stage recheck` 做。本机接线用 `node scripts/selfcheck.mjs --live --lead-device <本机 deviceId>` 检查，本文结构由 `tests/skill-doc.test.mjs` 断言，测试集由 `scripts/run-tests.mjs` 冻结枚举。

## 自进化

每个 run 收尾、给用户总结之前，把拆错、依赖写错、验收标准写不清、补救不对这类问题记进自进化台账（唯一写通道 `scripts/evolution-note.mjs`）。三档 `by-design` / `proposal` / `auto`；扩权与拿不准永不自动落地。新记录只写本机 `~/.claude/state/approve-exec/evolution/`，不改技能仓（否则仓脏了，全设备同步会跳过这台）；仓里的 `evolution/ledger.json` 是已入库的历史基线，读取时与本机记录合并。本机新记的条目如果基线里也有同名的（另一台电脑先收进了仓库），两条不自动合并：`list` 的 `conflicts` 里列出，`export` 整次拒绝，先用 `resolve --fingerprint <fp> --keep base|local` 选定保留哪条。要把本机记录收进仓库，跑 `export` 写回基线，补齐 open 记录的归属说明后走 PR；不直接推 main。登记进 Cindy「每周自进化 Skills」（`ledger-triage.mjs` `SOURCES`）。
