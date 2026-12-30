---
name: approve-exec
description: 触发词：批准执行。开了 issue 交 BUILD，独立单由 BUILD 直派，总单由 BUILD 开 lead，按并行/串行原则派独立会话推到 Draft PR CI 全绿、lead 验收后转正式并跟进合并（Mivo 交合并伙伴，非 Mivo 按章程由 lead 合并）；不建台账、由对账任务叫醒，合后归档清自动化。仅向 BUILD 发交接/点名/范围变更/事故 4 类消息；独立 issue 走 direct，合并授权见正文。
trigger: 批准执行
---

# approve-exec — 批准执行

同一根单只接手一次。返工复用原执行会话和有效 PR。子单回执只给所属 lead，独立单回执只给 BUILD。总单流程中 BUILD 只验总单。

Claude Code、Codex、Pi、Antigravity 和伙伴都可以讨论、调研、写方案、查重开单并回传链接。请求执行或直接开 PR 时先查根任务的章程和派发记录。建单后只入板，由看板派单统一发给 BUILD。开了 issue 的任务只由 BUILD 按批准执行派发。其他会话（包括用户自己开的会话、INSIGHT 和其他伙伴）交 BUILD 后停止，不自派。开单不授予开工权限，只有按章程已派的执行链可继续。

BUILD 按根任务查重。收到「请接管」先核授权、原 PR 和会话，离线或送达未知先对账。给原会话补 direct 章程，独立单验收人填 BUILD，保留分支和派发记录。单 PR 由执行会话核对当前提交的独立审查、端到端测试和 CI，按原授权合并、按需部署并取证后交 BUILD 验收。返工、回补、回退和替换 PR 仍由原会话处理。仅新增独立交付才由 BUILD 将根单升级为总单，保留已合记录，由唯一 Lead 验尚未合入的 PR，缩减后仍由原 Lead 收尾。BUILD 只验总目标、集成结果和完整交付证据，缺项或巡检异常退回 Lead，不代合。

独立单由 BUILD 直派一个执行会话，拿到执行会话地址后再按 `charter.mjs parse-start` 与 `charter.mjs write` 写 direct 章程，`lead_session` 填执行会话地址，`acceptor_session` 填 BUILD 地址。没有 lead，执行会话自行判定并推进到合并，最后交 BUILD 验收。执行会话负责登记 dispatch 事件、Draft PR、CI、审查与 e2e、自检、转正式、合并、部署、首轮证据、自动化清理、清工作树和真机项收尾（界面档真机项的出测试包与三层比对在合并前做完）：自检后直接转正式，不发「批准执行待验收」；合并前、合并后都不向 BUILD 发进展或合并结果，闭环做完只把一条 `[批准执行] 交接验收` 发给章程的 `acceptor_session`。

总 issue 模式的执行会话向章程中的 `lead_session` 汇报。direct 模式的执行会话不能向自己回报，发给 BUILD 的 `acceptor_session` 只有交接验收、需要用户点名、事故或卡住 3 种（见 [owner-protocol.md「direct 模式」](references/owner-protocol.md)）。BUILD 只接收消息表中的四种固定前缀。

先读 `~/.claude/rules-lib/pr-discipline.md`、`~/.claude/rules-lib/sessions.md` 和 `~/AI-Agent/Claude/capabilities/source/global-rules/task-issue-detail.md`。

进度从 GitHub 现算，不建台账。开工时把授权和取舍写进运行章程。lead 派完就停，对账任务到期叫醒对应会话。执行会话跟进到 PR 合并或关闭。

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

先读 [上岗包](../build-accept/references/onboarding.md)。开工卡里用户当次确认的授权单只限本任务、仓库和具体操作。直派、总单与接管均由受信宿主独立核实本人原件、当前范围、撤销状态和实际门禁，匹配且证据齐全才照单做并记条号。未覆盖、读不懂或收回授权后恢复逐项问。管理员合并和改 CI 两个开关默认关。不得放宽失败的测试、审查或自动检查，不得超支、不可逆删除、强推主干或代用户越权外发。 点名前按 README.md「逐项核对授权」传 --request，未覆盖须用 --answers 回答三问。照单做时只记条号不发消息。

交接验收（handoff）用 `render-acceptance-handoff.mjs post`，内部已经调用生成器，不再调第二次。需要用户点名（need-user）、改总 issue 范围（scope-change）、事故或卡住（incident）先运行 `node skills/approve-exec/scripts/to-build.mjs --mode <lead或direct> --kind <类型> --ref <issue> --topic <稳定主题> --body <正文>`。只发送成功输出的 JSON 中的 `message`。同一 issue 或会话、同类、同主题在本机 30 分钟内去重，退出码 2 不发送，状态异常也停发。主题用问题本身，不加时间或重试序号。

点名必须加 `--reason`，只允许 `admin-merge`（管理员合并）、`skip-gate`（跳过门禁）、`change-ci`（修改 CI）、`user-action`（用户本人操作）、`visual-confirm`（用户看画面确认）。规则内取舍不点名；同时满足三条（上游 main 同名复现、上游必需检查全绿、没用绕过本地钩子的开关）不算跳过门禁，由 BUILD 链路内判这个 PR 的一方（lead 或直派执行会话）按三条核对、写进 PR 正文即视为 BUILD 放行并事后报、不另发点名消息，三条缺一或用绕过开关仍须点名。direct 模式禁发「改总 issue 范围」。禁止发「已答复，结案」通知，答复写回原 issue。

## ⓪ issue 入口

收到「批准执行」先查根单章程。当前会话既不是 BUILD 主会话，也不是该单章程里的 `lead_session`，就通过看板交 BUILD 后停止，不开工。

用法：`批准执行 owner/repo#号`。支持总 issue（标题以 `[总]` 开头且有子单）、独立单或子单。入口只传范围，代理转述不算本人原件。本人授权加急 admin 合并见「加急合并」。批准执行的入口是 M4 PRO 上的 BUILD 伙伴，总单由它发起 lead 会话，独立单由它直派；lead 和执行会话只开在 M3 MAX 或 M4 PRO（新建时显式传 `device`），开在其他电脑上时对账提醒送不到（见「对账任务」）。

派发范围只有入口这个 issue（总 issue 时是它挂的子 issue）。用户之后说「继续」「并行接下来的」这类不带号的话，范围仍是本会话入口里的 issue；别的 issue 即使也在 PraiseZhu 名下、也没人做，也不派（2026-11-07 复盘：越界派了 #1839）。brief 的 `--root` 填入口 issue，脚本会拒绝范围外的子 issue。

1 个子 issue 只对应 1 个 PR、1 个执行会话（用户 2026-11-07 重申）：`claim` 拦重复派发，开工消息写明不另开 PR，重派前先撤回并归档旧会话。

lead 会话要在完全访问权限下运行：派出的执行会话继承 lead 的权限档，lead 在需要人工确认的权限档时，执行会话会停在第一个授权确认框（`send_to_session` 不能单独设权限档）。不满足就停下不派；需要用户点名的事项由 lead 发 `[批准执行] 需要用户点名 <owner/repo#号>` 给 BUILD。

**开工先查路线**（第 1 步前）：用 `list_machines` 取 `isSelf` 那台的 `deviceId`，传给 `brief --lead-device`。`config/defaults.json` 的 `executionDevice` 可覆盖该值。`send_to_session` 必须支持本机创建时同时接收 `device` 和 `model_group`。调用 `list_available_models({ device: "local" })`，确认本机 `model_groups` 有 `praise-write-ui` 与 `praise-write-logic`，再跑 `node scripts/selfcheck.mjs --live --lead-device <本机 deviceId>` 检查接线和配置。任一项不满足，先完成只读准备，修好前暂停派发。

如果配置了 `executionDevice` 且 lead 不在指定的电脑，报告当前宿主和目标设备并停止派发，改在目标电脑上的 lead 会话继续。保留 `model_group`，禁止改用显式模型或继承 lead 模型。

先备好 lead 的两个地址：`get_current_session_id` 的 `session_id` 是 lead 会话 id，写进开工消息；`list_machines` 里 isSelf 为 true 那台的 deviceId，加 `::` 再加会话 id，是给合并伙伴用的跨电脑地址。

**核对 lead 标题**（2026-12-08 用户定）：lead 会话标题统一为 `lead-<总 issue 功能名>丨<MMDD>`（例 `lead-画布丢失彻底修复丨1208`；日期按 `Asia/Shanghai`，`丨` 前后不加空格，不写项目名；功能名去掉 `[总]` 等标签，含中文、不超过 14 个字、不含 `丨` 和换行），与执行会话的 `#<PR号>-<人话任务名>丨<MMDD>` 区分。经 `build-accept` 的 `start.mjs` 新建的 lead 已带该标题；开工时若本会话标题不是以 `lead-` 开头（旧会话或非经 `start.mjs` 开的），调用 cindy_helper 的 `set_current_session_title` 改成上述格式。

direct 模式的执行会话标题使用会话标题函数生成的 `<人话任务名>丨<MMDD>`，开出 PR 后补上 `#<PR号>-`，不套用 `lead-` 前缀。

**定章程**。来自 BUILD 的开工消息按「批准执行」「章程：」「用户原话：」三行处理，保留末尾附带的修复要求。用 `node scripts/charter.mjs parse-start --message <消息文件> --lead-session <本会话跨电脑地址>` 校验。将输出的 `charter` 对象保存为章程文件。用 `get_task_digest` 分别取派单方和本会话的实际回执 JSON，执行 `node scripts/charter.mjs write --root "$ROOT" --json "$CHARTER_FILE" --build-session "$BUILD_SESSION" --build-digest "$BUILD_DIGEST" --lead-digest "$LEAD_DIGEST"`（ROOT 取解析结果，BUILD_SESSION 填派单方会话，直派时派单方为 BUILD、LEAD_DIGEST 为作者回执，另加 `--kind "$KIND"`，仅接管存量直派加 `--takeover yes`），采用消息里的章程和用户原话，无需再次询问用户。解析报错按行核对原消息，记录为事故或卡住。输出含 `repair` 时，先用新会话的 `lead_session` 写章程，再按「收到修复要求」接续。

没有有效章程时转 BUILD 核对归属，不自行派工。

**阶段同步。** 阶段同步只逐个授权，先检查目标分支和冲突处理规则。执行前必读并遵循 [专项操作](references/operations.md#阶段同步)。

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
   - `early_dispatchable` 不是第九种状态：它列出 `waiting` 里可以预开工的子 issue（章程允许预开工，每个没合入的上游都有唯一一个开着的 PR。标记「回补：」的依赖要求当前提交的自动检查全部通过，不看裁决，其余依赖要求最新裁决是通过）。派法见第 2 步「预开工」。
   `all_done` 为真时到第 5 步。
   - 每次跑完 status，把输出里 `to_attach` 的每个 PR 用 cindy_helper `manage_session_prs` 挂到 lead 自己的会话顶上（用户 2026-11-07 定：lead 开出的 PR 都要挂在会话顶上）。参数：`{"action":"attach","pr":{"repo":"owner/repo","number":123}}`，不传 `session_id`；PR 要写成 `pr` 对象，不收 `pr_url`。重复 attach 没有副作用。
2. **派会话，每个 `dispatchable` 子 issue 一次。**
   - 项目：目标仓主目录对应的 Cindy 项目。先 `list_projects` 查，没有或 `hidden:true` 就 `create_project` 登记或恢复。项目置顶由用户在侧栏项目菜单点「Pin project」，工具不能置顶。
   - **执行路线**：`brief` 按 `config/defaults.json` 生成 `device` 和 `model_group`，界面、混合、未声明用 `praise-write-ui`，逻辑用 `praise-write-logic`。路由的模型、供应商和备选由 Cindy 管理，统一定义见 `PraiseZhu/ai-workspace` 的 `sync/model-groups.routes.json`。
   - `AGENT_NOT_READY`、`PROVIDER_ROUTE_UNAVAILABLE`、设备离线或路由耗尽时，记录错误并停下检查该设备的路由接线。`DELIVERY_UNKNOWN` 时先核对会话有没有建出，再决定是否重试。
   - 执行类型（#111）：认「界面 / 逻辑 / 混合」，旧写法前端→界面、后端→逻辑。先用 `node scripts/batch.mjs classify --repo <owner/repo> --repo-dir <目标仓主目录> --item <子 issue>` 看范围和验收层的判定；本地正文用 `--body-file <文件>` 代替 `--item`。分类只读，不派发。`brief` 会再检查一次：首行写逻辑（或后端）而判定不是逻辑就拒绝，错误列出界面文件或看画面的验收层；首行写界面/混合而判为逻辑，照首行派发并给 `kind_hint` 和理由；没写首行类型仍走混合路线并给提示。`--kind` 覆盖派发类型时也要通过检查，不能绕过首行的逻辑安全检查。
     分类用目标仓 `git ls-files` 展开范围 glob，新文件按路径判断。仓库卡的 `ui_globs` 替换通用界面表；未写时用 `**/*.tsx`、`**/*.jsx`、`**/*.vue`、`**/*.css`、`**/*.scss`、`**/*.html`、`**/locales/**`、`**/i18n/**`。测试/夹具始终不计，普通文档不计；卡片明确列出的设计文档算界面。已识别的代码和配置文件算逻辑；图片、字体等资源及未知扩展名保守不计。裸目录按索引里的子文件展开。界面与逻辑都有→混合；只有界面→界面；只有逻辑且有 browser-fixture/cindy-mac/cindy-windows/cindy-linux 验收→混合，否则逻辑；没有代码文件→混合。
     真机层（`cindy-mac`、`cindy-windows`、`cindy-linux`）在执行类型判定里仍按看画面的层算；验收时，界面档的真机层 SC 按 `global-rules/real-device-check.md` 走测试包与三层比对（对应状态全 pass 且 SC 标「证据：自动」才自动判，含「请人看」或「证据：看画面」的标人工手测并附对照页地址与脱敏测试包 JSON），非界面档真机层只要 SC 未标明「证据：看画面」且有自动化运行证据（如同步管家报告、送测脚本命令与退出码、`local-review` 的 e2e 证据），按证据直接判；`paid` 层和非界面档「证据：看画面」项走人工验收（`cindy-linux` 需人看画面时由 `SG-Cindy`（`cindy-sg-cindy`，国模白名单）承担 `:99` 国模桌面手测、`SG-Google`（`praise-cloud-sg`）分担 Linux 测试）。跨机 PR 自动化测试按 `global-rules/testing-standard.md` 派往 Windows 测试机（`praise-playstation`）；Linux 自动化单测回归走 GitHub Actions CI（严禁向 `US-Google`（`praise-cloud`）或 `US-Linux`（`bwh-la`）派测试）。派发说明写每个子 issue 的 `exec_kind`、实际设备和智能路由 id。
   - 用 `get_task_digest` 查主控会话，将 `ok`、`session_id` 和 `current_route`（保留 harness、model、provider_id、provider_device_id、source_kind、model_group、effort）组成 JSON 字符串 `LEAD_DIGEST`。Neon 和谷歌订阅 Opus 5.5 主控只派 `praise-write-logic`，失败等原生 Opus 5.5。原生 Opus 5.5 按类型派，逻辑单明确失败且未创建会话才用 `--logic-failed yes --logic-failure <失败回执>` 改派 `praise-write-ui`。判定子单前重新回读主控和作者，同模型或同运行框架时等主控回到 原生 Opus 5.5。运行 `node scripts/batch.mjs brief --item <子 issue> --root <入口 issue> --lead <lead 会话 id> --lead-device <本机 deviceId> --lead-digest "$LEAD_DIGEST" [--logic-failed yes] --repo-dir <目标仓主目录> --project <项目路径> [--name "<人话任务名>"] [--urgent] [--kind <界面|逻辑|混合>]`，拿到 `request`。会话标题是 `#<PR号>-<人话任务名>丨<MMDD>`（还没有 PR 时不带 `#<PR号>-`，执行会话开出 PR 后自己补）。人话任务名从子 issue 标题提，提不出不超过 14 个字的中文短名时退出码 2，用 --name 给一个。已有开着的 PR 时，开工消息写明接着那个 PR 做。未配 `executionDevice` 时，`brief` 先按机器余量选 M3 MAX 或 M4 PRO（采集失败时退回 lead 所在电脑并在输出里写 `machine_check_unknown`）；`brief` 返回等待（`wait: true`）时不派，在子 issue 评论写原因，等对账叫醒。
   - **lead 新建任何会话都必须经脚本带 `project_path`（2026-12-08 用户定）**：包括执行、接手、修复、同步解冲突、重派。有子 issue 时走上面的 `batch.mjs brief`；`brief` 不适用的场景（如临时同步主干解冲突、辅助修复等）用 `node scripts/batch.mjs session-request --title "<标题>" (--message "<首条消息>" | --message-file <文件>) --lead-device <本机 deviceId> --repo-dir <目标仓主目录> --project <项目路径> [--kind <界面|逻辑|混合>] [--no-worktree] [--base-ref <源分支>]` 生成带 `project_path` 的 `request`，不手工直调无 `project_path` 的 `send_to_session`（会话建好后改不了所属项目，只能在新建时带上）。用户自己建的会话不动。
   - 用 cindy_helper 的 `send_to_session` 原样提交 `request`，项目和工作树路径取执行电脑上的实际路径。新建后同时核对回执的 `model_group` 与 `project_path` 均与请求一致才登记（`project_path` 缺失、为 `null` 或与请求不符均按派发失败处理：先 `archive_sessions` 归档刚建的会话，再重派）。`session-request` 新建的非子 issue 会话同样核对回执 `project_path` 一致，不符即先归档再重派。
   - 预开工派发时 claim 也加 `--early`，避免上游恰好合入导致漏记。成功后用 `get_task_digest` 分别取主控和作者的实际回执 JSON。ITEM 填子 issue，SESSION 填返回的 target_session_id，TITLE 填标题，EXPECTED_PROJECT 和 ACTUAL_PROJECT 分别填请求和回执的 project_path，LEAD 只填主控的 session_id（不带设备前缀），KIND 取 brief.exec_kind。用 `node scripts/batch.mjs claim --item "$ITEM" --session "$SESSION" --title "$TITLE" --expected-project "$EXPECTED_PROJECT" --actual-project "$ACTUAL_PROJECT" --lead "$LEAD" --lead-digest "$LEAD_DIGEST" --author-digest "$AUTHOR_DIGEST" --kind "$KIND"`（仅存量补登记加 `--takeover yes`） 登记，防止重复派发并由脚本复核 `project_path` 一致性（不一致或缺失时脚本退出码 2 并拒绝登记）。回执包含 `agent_kind` 和 `model` 时，用 `--route-json` 传 `{agent, model, kind, route_index: 0}`，`agent`、`model` 取成功回执，`kind` 取 `brief.exec_kind`。`route_index: 0` 保留事件格式兼容，缺实测模型时省略该参数，报告显示「未记录」。
   - **带上用户的话**（v3，#106）：用户在入口或中途说的、和这个子 issue 有关的话，派发时加 `--user-words "<原话>"` 原样带进开工消息；派出去之后用户又说的，用 `send_to_session` 原样转给执行会话，不转述。开工消息还会自动带上章程摘要、仓库卡（`repo-cards/` 下这个仓的必改路径、热点文件和常见坑）和运行笔记的读法。
   - **预开工**（v3，#107，章程允许时）：对 `early_dispatchable` 里的子 issue 用 `brief … --early` 生成开工消息，其余步骤照常。有名额时对账按子 issue 和上游提交组合叫醒 lead 一次，派前复查 status。回补只取改动，普通任务基于唯一上游草稿开发，变更后同步，合入后再正式验收，PR 保持 Draft，上游全部合入前不发「待验收」；同时在跑的会话数不超过章程的上限。
   - **视频派单**。新片由 `video-lead`（仅 GPT-6.3 Astra xhigh，禁用 Opus 5.6 与 Claude，不可用就等）主控，`video-make`（Neon medium）制作，`video-qc-b`（Muse xhigh）验片。制作或验片不可用就等。新片走 film-roll，视频总单由 video-lead 按子单首行「执行类型 视频」派 video-make。每段一个会话，等待确认不占制作名额。只按原会话恢复，分段验收归主控。普通代码单禁止覆盖为视频。旧片沿用原流程，不迁移。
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
   - **卡住**：能在范围内换做法，就把结论发回执行会话。确认送达后，由 lead（direct 模式由实际答复人）跑 `event.mjs emit --type ask_lead --item <子 issue> --resolves <卡住事件 id> --note "<结论>"` 记录答复。执行会话不得自行标记已答复，`need-user` 仍由 BUILD 处理。范围或验收标准必须改，或遇到缺权限、缺环境：发 `[批准执行] 事故或卡住 <owner/repo#号>` 给 BUILD，写清缺少的权限、环境或需要调整的范围；
   - **已合并 PR #N**（执行会话发来）、**praise-merge 已合并**（只有 Mivo PR 有）或 lead 按 `pr-merge` 自己合完非 Mivo PR 后，按同一顺序处理。确认 GitHub 上 PR 已合入后，lead 关闭仍开着的对应子 issue。再跑第 1 步的 `batch.mjs status`。归档前先对自己为本 PR 开的已完成、未置顶 Worker 逐个调 `archive_worker`，确认团队无其他在途子 PR 成员且全队可收时才调 `end_team`（不结束 Lead 仍在用的团队，不动别人或用户自开主控的团队，不代别人的 Lead 调 `archive_worker`）。`to_archive` 不带 `pinned` 字段，归档前用 cindy_helper `list_sessions` 在会话所在电脑按 id 核对置顶状态，跳过置顶和无法确认状态的会话。对每个要归档的执行会话，先在会话所在电脑用 `schedule_list`（`device=<会话所在电脑>`、`compact=true`、不按状态筛）按会话 id（`targetSessionId`）和 PR 链接查定时，核对每条命中的状态与是否仍在执行本轮：仅用 `schedule_delete` 删除确认归属这个已合并 PR 且未暂停、未在执行本轮的跟进定时（保留仍在执行、已暂停 `paused`、状态不明或无关的定时；若该会话仍有这类不能删的定时，保留该定时、记阻塞进总 issue 评论并跳过归档），删后回查确认为零再用 `archive_sessions` 归档；归档后用 `list_sessions` 或 `get_task_digest` 回读确认是已归档，回读不是已归档就重复一次删定时和归档，仍不行写进总 issue 评论（确认已归档才用 `node scripts/batch.mjs archived --item <子 issue> --session <会话 id>` 记下来），并回读 lethe 的 orcaOrphans 确认没有本 run 的 Worker。GitHub 插件除了为这个 PR 另开跟进会话，现在也会在执行会话上直接挂跟进定时（主控代合时执行会话不会触发插件清理，不先删定时会把已归档会话叫回）；另开的跟进会话不在 `to_archive` 里，再用 cindy_helper `find_pr_sessions`（参数 `{"pr":{"repo":"owner/repo","number":N}}`）查这个 PR 的关联会话，标题以 `#<号> ` 或 `#<号>-` 开头、仍活跃、未置顶（同样用 `list_sessions` 核对）、不是 lead 自己的，也按同样核状态、先删可删的 PR 跟进定时再 `archive_sessions` 归档，不记 `batch.mjs archived`；只提到过 PR 链接的会话标题不带这个前缀，不动（2026-12-07 复盘：PR #115 合并后，插件开的「#115 …」跟进会话仍活跃）。最后派新放开的子 issue。用户说「继续」时也按这个流程对账。
   - **PR #N 已关闭未合并**。按共用规则「任务 issue 范式」第 14 条「PR 没合就关了」归类处理。
5. **收工。** `all_done` 为真：按「先部署、拿到证据，再清理、交接」的顺序收尾（有 `acceptor_session` 时交接给 BUILD，无 `acceptor_session` 时向用户报告全部合入）：
   - **工作台 run 合并后立即五机同步（B2，2026-12-09 用户定）**：本 run 有 `PraiseZhu/ai-workspace`（含技能）的子 PR 合入时，先在 M4 PRO 上对「五机工作台与配置同步（早班 06:30）」（任务 id `<task-id:fleet-sync>`）跑一次 `schedule_run_now`（调用前确认该任务当前不在运行）。等跑完后读同步管家工作区的 `state/last_sync_report.json`，把 `status`、在线设备数、B1 自检结果写进总 issue「上线后验证」；`status` 不是 `OK` 时按报告里的 `ATTENTION` 内容如实报给 BUILD。
   - **先结束本主控的 Orca 团队再清理本 run 的自动化（2026-12-07 用户定，放在归档会话之前）**：
     - 收工归档前先对自己开的 Orca 团队调 `end_team`（或对每个 Worker 调 `archive_worker`；不动别人或用户自开主控的团队），再归档并回读 lethe 的 orcaOrphans 确认没有本 run 的 Worker。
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

**交接验收。** 交接给 BUILD 前逐项核对 SC、证据、真机项与未实测项，按要求生成交接内容。待上线后核时由 BUILD 当场归档 lead，后核失败再新建 lead。执行前必读并遵循 [专项操作](references/operations.md#交接验收)。

**勾选子 issue 验收项。** 只勾当前 head 已验证的项。界面真机比对由执行会话按 `global-rules/real-device-check.md` 在合并和清理工作树前完成，附对照页地址和脱敏后的测试包路径。交接时 lead 只核对证据在不在，缺了打回执行会话补齐，不自己补跑。

**收到修复要求。** 按[交接验收](references/operations.md#交接验收)处理修复子单，核实合入和关单后再交接。

**合并通知。** 只有 Mivo 仓走合并伙伴。其他仓由 lead 按 pr-merge 核对当前 head 的 local-review、独立审查和 e2e，登记 prereview 后过合并门禁。执行前必读并遵循 [专项操作](references/operations.md#合并通知)。

非 Mivo PR 和没登记伙伴通知的 Mivo PR，主要靠执行会话发「已合并 PR #N」叫醒 lead，用户用别的方式合并时也一样。漏收通知时，用户说「继续」仍可触发对账。执行会话和伙伴的通知都走第 4 步，`batch.mjs status` 不再列出已记录归档的会话，因此收到两条通知也只归档一次。
**会话失联。** 消息发出 30 分钟未处理，按所在电脑查证。查询失败报告卡住，不接手。执行前必读并遵循 [专项操作](references/operations.md#会话失联)。

边界：lead 负责验收与推进，合并按「合并红线」执行。

## 提前开工后的复判

当对账以 `review:` 提醒上游已合入时，Lead 对照上游实际合入的改动和下游草稿，运行 `node scripts/event.mjs emit --type upstream_review --item <下游引用> --head <提醒中的合入记录指纹> --note "不用改"`。需要修正时加 `--pr <下游 PR 号>` 绑定修改前提交，把说明改为「要改：具体内容」。登记后由对账自动发 `wake_owner` 通知原执行会话，Lead 不再手发。仅在确认未送达时运行 `node scripts/event.mjs emit --type upstream_retry --item <下游引用> --head <同一合入指纹> --note <当前通知事件id>`。首次引用复判事件，之后引用上次重试事件。已签收不再重试。执行会话先按 owner-protocol.md 签收，再同步、修正、复测并送验。补合新 PR 后重新复判，Lead 失联仍走原对账流程。

## 普通任务回执

从 `get_task_digest` 保留 ok、session_id、current_route 中的 harness、model、provider_id、provider_device_id、source_kind、model_group 与 effort，在本机核实来源，不公开原始回执。普通任务的 start 和 charter write 均传 `--build-session` 与 `--build-digest`（总单和独立单均为 BUILD），write 另传 `--lead-digest`，直派传实际作者并说明 `--kind`。brief、session-request 和 claim 均传 `--lead --lead-digest`，前两者还需 `--lead-device`，claim 另传 `--author-digest --kind`。改派要核实本单逻辑路由的失败码和未创建回执，送达未知先对账。

巡检分开记录投递失败、送达不明、未回执、查询被拒与目标确认缺失。检查未发起仅记巡检故障，不计主控失联，不据此唤醒或重派。缺少原始错误码时保留不确定性。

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

**对账运维。** 维护对账任务或处理叫醒超时，先核对升级时限、额度、安装方式和跨机分工。执行前必读并遵循 [专项操作](references/operations.md#对账运维)。

带广播标志的运行笔记（`node scripts/note.mjs add … --broadcast`）也由它转成敲门，通知还在开发的兄弟会话。

## 执行会话的规矩

开工消息就是执行会话的全部指令，完整说明见 `references/owner-protocol.md`。Draft PR CI 全绿后叫 lead 验收。通过后执行会话转正式，跟进到 PR 合并或关闭。拿不准时发「批准执行请示」给 lead 并等回复。等 CI 时留在本轮。执行会话同样不建等待类定时任务（等合入、到点复查、自查），等待由对账任务负责，被对账叫醒只做消息点名的那一步；执行会话自己的 GitHub PR 跟进（GitHub 插件 `pr` 技能）保留。合并按下文授权执行。

常规与加急合并均按 pr-merge 的分支安全条件默认带 `--delete-branch`，条件不足时去掉该参数，合并后按 cleanup-branch 复核并清理。

## 加急合并

仅限本人有效原件列明的本次管理员合并目标。委托验收、代理摘要、开关和同源副本均不能放行。须走 pr-merge 第 3 节的宿主核验和原子提交。缺能力时只报告可合并，不直接执行。

1. 执行会话发来「已转正式」、`check-pr.mjs --stage ready` 通过后，按 `orca-fanout` 派两个 Orca Worker。按 `pr-merge` 第 4 步读取实际作者回执，单审的 `model_group` 取 `review-packets.mjs --author-digest "$AUTHOR_DIGEST"` 输出的 `review_route`（Codex 作者派 Antigravity，Antigravity 作者派 Codex，同侧只能升不能降）。登记时重读双方回执，传 `--author-digest "$AUTHOR_DIGEST" --reviewer-digest "$REVIEWER_DIGEST"`。同模型或同 harness 必须重派，端到端验证使用 `praise-e2e`；建 Worker 时 `working_dir` 显式传目标仓在 Worker 所在电脑上已登记的项目目录（或项目内 worktree），让 Worker 归到目标仓项目。具体审查门禁见 `pr-merge` 第 4 步。
2. 单审没有确认成立的 P0/P1/P2、e2e 通过后，先在当前 head 用 `node scripts/event.mjs emit --type prereview --item <子 issue> --pr <号> --head <审过的 head> --note "审查：通过（Worker 或报告编号）；e2e：通过（Worker 或报告编号）"` 记一条事件并跑 `node scripts/check-pr.mjs --item <子 issue> --pr <号> --stage merge` 通过，才由受信宿主绑定当前 head（--match-head-commit），按仓库许可优先 squash，分支安全才用 --delete-branch。执行会话修完须重审并复跑 e2e。
3. 合入后回到第 1 步派下一批。

## 合并红线（最高优先级）

除下面四种用户授权的情况外，任何 lead、owner、reviewer、tester、Mini session、worker 或本 skill 都不得合并、自动合并、启用 auto-merge、点击合并或调用 gh pr merge。第一种是用户在提示词里明确授权加急 admin 合并的 PR，由 lead 按「加急合并」执行。第二种是用户说「合并」的 PR：Mivo 仓由合并伙伴按其标准合并；其他仓由收到这句话的会话按 `pr-merge` 的标准自己合并。第三种是用户的长期授权（2026-11-08，PraiseZhu/praise-merge#38）：满足「合并通知」所列本仓自动接单条件的 Mivo PR 由合并伙伴自动合并。lead 和执行会话不替 PR 挂审查放行标签；第四种是用户在批准执行运行章程中授权 lead 合并本次 PraiseZhu 或 xindong 名下非 Mivo 仓的 PR。章程须开启 `merge.auto_request` 且覆盖目标分支；lead 用 `merge-request` 核对当前 head 的通过裁决、依赖和门禁，再按 `pr-merge` 取得审查与 e2e 结论后合并。`admin`、跳过门禁、改 CI 仍须用户当次点名。部署授权（2026-12-07 用户定）：BUILD 开出的 lead 推进的 PR 合入后需要部署才生效时，lead 验收通过后，按仓内已有部署入口部署并拿首轮真实运行证据，失败按入口回滚并报告；手测仍放在全部合入后、关总 issue 前。PR Ready、required checks 通过、管理员权限或开工消息里的提交/推送授权，都不构成合并授权。

## 保证等级

T1：skill 纪律加脚本校验，不是宿主强制隔离。`batch.mjs` 只读 GitHub 算状态，派发防重靠子 issue 评论（只认当前 gh 账号，两个 lead 同一时刻派同一个子 issue 时拦不住）；`check-pr.mjs` 只读检查 PR head、Draft、必需 CI、改动范围、PR 正文与待定问题。对账任务只读 GitHub、不存进度状态（发现情况见上表），不负责合并、改代码或判断审查意见。对账任务没建、电脑关机、gh 读不了或 run 没有章程时没有任何提醒，仍靠「进展」和用户兜底。事件由 `scripts/event.mjs` 统一写，判通过后的复核由 `check-pr.mjs --stage recheck` 做。本机接线用 `node scripts/selfcheck.mjs --live --lead-device <本机 deviceId>` 检查，本文结构由 `tests/skill-doc.test.mjs` 断言，`scripts/run-tests.mjs` 自动发现 `tests/` 顶层的 `*.test.mjs`（至少 29 个），另须运行 `test_tick_continuation.py`。

## 自进化

试点默认关闭。仅对显式启用且命中范围的新任务追加专业说明，资料不授权。变更、提审、恢复、交接与终验传 `--knowledge-refresh`，缺必读项待核。验收通过后按 [执行规程](references/owner-protocol.md#试点专业说明) 从已核原件提炼候选，须独立审查并正常合入才生效。异常时取消 `APPROVE_EXEC_SPECIALTY`，保留原归属，不重派。

每个 run 收尾、给用户总结之前，把拆错、依赖写错、验收标准写不清、补救不对这类问题记进自进化台账（唯一写通道 `scripts/evolution-note.mjs`）。三档 `by-design` / `proposal` / `auto`；扩权与拿不准永不自动落地。新记录只写本机 `~/.claude/state/approve-exec/evolution/`，不改技能仓（否则仓脏了，全设备同步会跳过这台）；仓里的 `evolution/ledger.json` 是已入库的历史基线，读取时与本机记录合并。本机新记的条目如果基线里也有同名的（另一台电脑先收进了仓库），两条不自动合并：`list` 的 `conflicts` 里列出，`export` 整次拒绝，先用 `resolve --fingerprint <fp> --keep base|local` 选定保留哪条。要把本机记录收进仓库，跑 `export` 写回基线，补齐 open 记录的归属说明后走 PR；不直接推 main。登记进 Cindy「每周自进化 Skills」（`ledger-triage.mjs` `SOURCES`）。

直派遇到新增独立交付时，用「事故或卡住」报告「需要拆分」，不要自行开第二个 PR。

总单仍由各自的 lead 推进，BUILD 验收总单。

## PraiseZhu/ai-workspace#758 单次接续

已定（用户，2026-12-26）。默认关闭。仅 BUILD 按[试点说明](../build-accept/SKILL.md)核验、登记并消费资格后，原生 Sonnet 5.6 High 可接续本轮主控，无 Opus 的失败改派权。其他角色和默认顺序不变。

每次用 get_task_digest 重读原主控，保留 runtime_generation 和完整 current_route。brief、session-request 均传原 --root 和 --item，消息首行、执行类型须与原子单一致。claim 仍核对真实作者。只读原章程，不再 write。已有派发沿用原会话。结果未知先对账。撤销、关单重开、版本漂移或归属不明即停。
