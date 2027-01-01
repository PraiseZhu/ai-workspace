# approve-exec — 批准执行

接在「开 issue」之后：用户说「批准执行 owner/repo#号」，BUILD 直派独立单，总单由 lead 读总 issue 和子 issue，按并行/串行原则把依赖已合入的子 issue 一次全派出去，每个子 issue 开一个独立会话（1 子 issue = 1 PR = 1 会话），执行会话按执行类型使用 Cindy 智能路由，由 Cindy 处理备选。lead 派完就停；执行会话推到 Draft PR CI 全绿后发消息叫醒 lead 验收，lead 判通过后执行会话转正式。转正式后由原会话用 GitHub 插件跟进到合并或关闭。Mivo 仓 PR 交合并伙伴，其他允许的非 Mivo PR 由 lead 按运行章程授权合并；执行会话只向 `lead_session` 汇报，BUILD 接收总单和独立单交接、用户点名、总 issue 范围变更、事故或卡住 4 类消息。PR 合入后 lead 归档已完成的会话、派下一批，收工归档前先在 M3 MAX / M4 PRO 清理本 run 自动化并附删除清单。

- 看现状、开工消息、通用带项目新建请求（`session-request`）、派发防重与 `project_path` 回执核对（`claim`）`scripts/batch.mjs`；验收与收工检查 `scripts/check-pr.mjs`；完成证明与反证 `scripts/verify-pr.mjs`；执行会话的做法 `references/owner-protocol.md`
- 合并授权与部署授权见 SKILL.md「合并红线」。章程授权的 PraiseZhu 或 xindong 名下非 Mivo PR（含独立 issue）由 lead 按 `local-review` 档位取得所需审查和 e2e 结论后合并。GitHub 确认合入后，lead 关闭对应任务 issue。
- 保证等级 T1：脚本校验防疏忽和漂移，不防有意绕过

步骤见 `SKILL.md` ⓪。测试：`node scripts/run-tests.mjs`、`python3 -B -m unittest discover -s tests -p 'test_*continuation.py'`。

## 发给 BUILD 之前

交接验收（handoff）用 `render-acceptance-handoff.mjs post`，内部已经调用生成器，不再调第二次。需要用户点名（need-user）、改总 issue 范围（scope-change）、事故或卡住（incident）先运行 `node skills/approve-exec/scripts/to-build.mjs --mode <lead或direct> --kind <类型> --ref <issue> --topic <稳定主题> --body <正文>`。只发送成功输出的 JSON 中的 `message`。同一 issue 或会话、同类、同主题在本机 30 分钟内去重，退出码 2 不发送，状态异常也停发。主题用问题本身，不加时间或重试序号。

点名必须加 `--reason`，只允许 `admin-merge`（管理员合并）、`skip-gate`（跳过门禁）、`change-ci`（修改 CI）、`user-action`（用户本人操作）、`visual-confirm`（用户看画面确认）。规则内取舍不点名；同时满足三条（上游 main 同名复现、上游必需检查全绿、没用绕过本地钩子的开关）不算跳过门禁，由 BUILD 链路内判这个 PR 的一方（lead 或直派执行会话）按三条核对、写进 PR 正文即视为 BUILD 放行并事后报、不另发点名消息，三条缺一或用绕过开关仍须点名。direct 模式禁发「改总 issue 范围」。禁止发「已答复，结案」通知，答复写回原 issue。

## v3：对账式流水线（2026-11-14，PraiseZhu/approve-exec#101）

进度仍然只从 GitHub 现算，不存状态。v3 加了五样东西：对账器、事件写通道、运行章程、共享记忆（运行笔记和仓库卡）、预审与预开工。

### 对账器

```sh
node scripts/reconcile.mjs --root <owner/repo#号>            # 现读一个总 issue：每个子 issue 在等谁、等了多久、该叫醒谁
node scripts/reconcile.mjs --root <owner/repo#号> --report   # 运行报告（Markdown）
node scripts/reconcile.mjs --replay tests/fixtures/replay/xindong__mivo-canvas-plugin__2089.json --at 2026-11-11T16:00:00Z
```

只读 GitHub，不写 GitHub、不发消息、不写本地文件；同一份事实永远得到同一份输出。期限表在 `scripts/lib/reconcile-rules.mjs` 顶部。判停滞只看提交、检查、标签和 review，不看多久没有评论。

### 对账任务

搜索对账在 `APPROVE_EXEC_STATE_DIR`（默认 `~/.claude/state/approve-exec`）按安装保存上轮根判定。时间戳 `updated_at` 和设备分工不变时，异机负责、已关闭无需叫醒、没有有效章程的根可跳过重读。跨过闭单交接期限时重新判断，本机开放任务和可能独立改派的子单仍逐轮检查。缓存损坏或缺失时照常全量读取。定时任务结果中的 `cache_hits` 统计本轮跨安装沿用判定的根数量。

入口 `scripts/reconcile-tick.py`，用 Cindy 定时任务的脚本模式运行。M3 MAX 和 M4 PRO 各保留一条「PR 推进」任务，独立运行，不绑会话。每条任务只叫醒本机会话。批准执行的入口是 M4 PRO 上的 BUILD 伙伴；主控和执行会话只开在这两台（新建时显式传 `device`），两条任务合起来全覆盖。会话开在其他电脑上时提醒送不到，原因是 Cindy 定时脚本的 `sessions.dispatch` 只查本机数据库、不能跨机叫醒（见 Cindy 源码 `apps/desktop/src/main/scheduler-host/script-capability-broker.ts:499-572` 与 `apps/desktop/src/main/maker-ipc/register.ts:14517-14529`）。

在每台电脑先用 `schedule_list` 查重。M3 MAX 上用「PR 推进 · 批准执行对账 · M3 MAX」，M4 PRO 上用「PR 推进 · 批准执行对账 · M4 PRO」。两台使用以下配置，各自传入本机设备号。

- `executionMode: "script"`，`scriptConfig.command: 'APPROVE_EXEC_TICK_MODE=record APPROVE_EXEC_SELF_DEVICE=<本机设备号> APPROVE_EXEC_RECONCILE_DEVICES=<M4设备号>,<M3设备号> python3 "<本仓绝对路径>/skills/approve-exec/scripts/reconcile-tick.py"'`。本机设备号取自 `list_machines` 中 `isSelf` 为真的条目（不再设 `APPROVE_EXEC_FIXER_SESSION`，仅部署过渡期可选）。
- 每 5 分钟运行一次（cron `*/5 * * * *`），`recurring: true`，仅两条既有 PR 对账使用本机 `pi / xd / moonshotai/kimi-k3.2-flash / medium`（`providerId: "xd"`、`effort: "medium"`，不设 `modelGroup`），供 `sessions.dispatch` 继承，仅限对账疏通，修复开发另按原路由，`workingDir` 填技能仓项目目录（供按需新建的修复员会话继承模型和目录），`notify: {desktop: false, feishu: false}`。设了 `APPROVE_EXEC_SELF_DEVICE` 时，每台只读 lead 在本机的总 issue（lead 设备不在 `APPROVE_EXEC_RECONCILE_DEVICES` 里的由集合第一台兜底），其余总 issue 记入 `other_device_roots`。
- 不带 `silentWhenIdle`：脚本模式会被宿主拒收（`evolution/ledger.json` 里记过 3 次）。没有到期动作时脚本自己安静结束
- 想让 GitHub 事件立刻触发，再加 `webhookTrigger`（GitHub App 预设，`manual: false` 与定时并存）。目标仓没连 Cindy 的 GitHub App 时只用 cron。

在两台电脑分别编辑已有对账任务的 `scriptConfig`：

1. 从 `record`（默认）开始。在命令前设置 `APPROVE_EXEC_TICK_MODE=record`，能力可填空数组。对照两轮 `~/.claude/state/approve-exec/due-log.jsonl` 的 `deliver_to` 和 `deliver_message` 核实收件会话与原因。缺少会话地址时会标出 `NO_OWNER_SESSION` 或 `NO_LEAD_SESSION`。
2. 确认后，把命令改为 `APPROVE_EXEC_TICK_MODE=ring`，保留本机设备号和 `APPROVE_EXEC_RECONCILE_DEVICES`，配置 `scriptConfig.capabilities: ["sessions.dispatch"]`。检查下一轮日志中的 `rung`、`skipped: "OTHER_DEVICE"` 与（若有非对账设备会话）`device_unreachable`。需要回退时改回 `record`，也可用 `schedule_pause` 暂停任务。

普通提醒按会话合成一条消息，逐行列出原因，日志仍逐动作记录。本机执行会话送不到时，脚本把补救提醒并入发给 lead 的消息。如果该会话本轮已经成功收到一条消息，随后产生的补救提醒会合成一条追加发送。本机 lead 送不到时本轮以失败结束。

裸执行会话号继承 lead 的设备号。设备明确在对账集合的另一台电脑上时记跳过（`OTHER_DEVICE`），附完整地址 `deviceId::sessionId` 和消息；目标不在 `APPROVE_EXEC_RECONCILE_DEVICES` 集合中时，由集合里排序第一的设备记 `device_unreachable`（`error: "UNRECONCILED_DEVICE"`，并在本轮摘要记录计数和 `unreachable_targets`），其余对账设备仍记 `OTHER_DEVICE`。未设 `APPROVE_EXEC_RECONCILE_DEVICES` 时所有异机目标均记 `OTHER_DEVICE`。缺少本机设备号时会跳过带设备前缀的目标。

去重与升级缓存在 `~/.claude/state/approve-exec/doorbell.json`，记录叫醒级别与首次叫醒时间（兼容旧版数字时间戳）：第 0 分钟叫醒目标，第 20 分钟仍到期默认按需新建一次性静默修复员会话（`title`「修复员 · 疏通 <ref>丨<MMDD>」、`silent: true`，不传 `target_session_id` 和 `idempotency_key`，办完由宿主自动归档）发送 `批准执行对账：疏通 <目标地址>`（仅过渡期设了 `APPROVE_EXEC_FIXER_SESSION` 时发给既有会话），第 40 分钟仍到期往上报一层（上一层在本机时直接发，上一层在别的电脑且未设 `APPROVE_EXEC_FIXER_SESSION` 时同样按需新建一次性静默修复员「修复员 · 上报 <ref>丨<MMDD>」发送 `批准执行对账：上报 <上一层地址>` 转发），报过上一层后 24 小时内不再重复；不再到期即清缓存停止升级，读 GitHub 失败或限流时保留缓存。异机跳过、非对账设备送不到和转告 lead 的补救提醒保留 24 小时。广播笔记在 `record` 模式记录预览后、在 `ring` 模式送达原执行会话后长期去重。两种模式分别记账，切换到 `ring` 后仍会投递此前只预览过的笔记。对账用 PraiseBuild GitHub App 安装令牌经 `gh` 读取 GitHub，取令牌失败会直接报告。

对账任务处理带「总issue」标签、还开着且有运行章程的总 issue，以及不带「总issue」标签但还开着且评论中有有效运行章程的独立 issue（第二次搜索按评论文字命中但读不到有效章程的记入本轮 `skipped`）。要暂时停掉某个总 issue 或独立 issue 的全部提醒，给它加 `批准执行:搁置` 标签。本轮摘要的 `parked` 会计入该 issue。移除标签后，下轮恢复对账，仍遵守去重规则。

### 事件

```sh
node scripts/event.mjs emit --type verdict_pass --item <子 issue> --pr <号> --head <40 位 sha> [--note "…"]
node scripts/event.mjs list --item <子 issue>
```

事件类型：`dispatch`、`ready_for_verdict`、`verdict_pass`、`verdict_revise`、`ready`、`blocked`、`withdraw`、`archived`、`prereview`、`ask_lead`。每个事件是子 issue 上的一条评论：第一行人话，后面跟机器标记。同一事件重复发不会产生第二条评论。只认当前 gh 账号本人发的。

`check-pr.mjs --stage recheck --accepted-head <sha>`：判通过后 PR 又有新提交时，只查新增改动的范围、存量测试有没有被删行或改名、CI。当前版本不是在判通过的版本上往前加提交（被回退或分叉）时不过，要整体重新验收。

### 运行章程

阶段启动时的一次收口授权见 [SKILL.md「阶段 PR 收口授权」](SKILL.md#⓪-issue-入口)；执行消息未消费的 30 分钟检查见同节「会话失联」。这两项由 lead 按协议处理，对账器的期限沿用既有设置。

```sh
node scripts/charter.mjs write --root <总 issue> --json <章程文件>
node scripts/charter.mjs read  --root <总 issue>
```

| 字段 | 含义 |
|---|---|
| `merge.auto_request` | 真：本次 run 的 PR 审查放行后由 lead 自动交合并请求 |
| `merge.bases` | 自动交合并请求对哪些目标分支生效，只能含 `main`、`integration/*` 或单层 `integration/<分支名>` |
| `conflict.same_file` | 两个 PR 改同一个文件：`serial` 按住后一个，`parallel` 各自转正式、按 PR 正文「合并顺序」排先后 |
| `prereview` | `feature`（改了非测试、非文档源码的 PR 要预审）、`all`、`off` |
| `early_start` | 真：每个未合入上游须有唯一开放 PR。草稿即可预开工，不等裁决或检查全绿，合入后同步再正式验收 |
| `max_parallel` | 同时在跑的执行会话上限，1–12 |
| `manual_test` | 谁做实机手测 |
| `user_words` | 用户授权的原话，原样保存 |
| `lead_session` | lead 会话的跨电脑地址 `<deviceId>::<会话 id>` |

章程没写的事一律不自动做。章程不授权加急 admin 合并。`batch.mjs merge-request` 只核对章程并生成 `pr-merge` 的输入，不发消息、不合并；它只认本次 run 的 PR：合并请求先查子 issue 的硬依赖及 PR 正文「合并顺序」。Mivo PR 仍要求审查放行标签（新仓 `xindong/cindy-mivo-plugin` 为 `mivo-review:merge-ready`，老仓 `xindong/mivo-canvas-plugin` 沿用 `review:merge-ready`）。PraiseZhu 名下非 Mivo PR 须属于本次总 issue，且当前 head 有通过裁决。`max_parallel` 由 `batch.mjs status` 的 `dispatch_budget` 给出还能派几个，名额用完时 `brief` 拒绝。

### BUILD 与 lead 的交接

- BUILD 把「批准执行 <总 issue>」「章程：<JSON>」「用户原话：<原话>」三行发给 lead。lead 用 `charter.mjs parse-start` 校验并补本会话地址，再写入章程。可选的 `acceptor_session` 为 BUILD 的 `<64 位十六进制 deviceId>::<会话 id>`。用户直接发起时沿用原章程流程。
- 执行会话只向章程中的 `lead_session` 汇报。lead 只有在总 issue 交接、需要用户点名、总 issue 范围变更或事故卡住时，才向 BUILD 发送对应的 4 种固定前缀消息；子 PR 的合并授权由 lead 按运行章程和 `pr-merge` 门禁处理。
- lead 判通过时运行 `batch.mjs mark-sc --issue <子 issue> --sc 1,3`，只勾有证据的 SC，人工手测待完成项列入交接。
- 子 PR 全部合入后，lead 收工归档会话前先在 M3 MAX / M4 PRO 两台电脑清理本 run 的自动化（不删两条共用对账任务、BUILD 自身任务和无关任务）并回查为零，把删除清单（id + 名称 + 设备）写进运行报告（`reconcile.mjs --report` 已列出本 run 会话 ID 和 PR 链接）和发给 BUILD 的交接消息；lead 和执行会话不建等待类定时任务（等合入、到点复查、自查），等待由对账任务负责。再用 `render-acceptance-handoff.mjs post` 贴总 issue 评论并向 `acceptor_session` 发交接消息。BUILD 验收时先回查自动化残留（残留或缺清单退回 lead 删除，不计入不通过次数），再逐条验收总 issue 并关闭；未配置 BUILD 地址时由 lead 向用户报告。
- BUILD 发来「总 issue 修复要求」时，lead 用 `charter.mjs parse-repair` 校验，在同一总 issue 下挂修复子 issue 并派出，合入后交接下一轮。BUILD 重开 lead 并附修复要求时，新 lead 写入自己的 `lead_session` 后接续。

### 共享记忆

- 运行笔记：`node scripts/note.mjs add --root <总 issue> --from <子 issue> --kind <decision|pitfall> --text "…" [--broadcast]`，`note.mjs list --root <总 issue>`。记在总 issue 下，所有会话读得到。笔记只是候选经验
- 仓库卡：新老 Mivo 仓（`xindong/mivo-canvas-plugin`、`xindong/cindy-mivo-plugin`）各有独立卡片。`repo-cards/<owner>__<repo>.json`，字段和新增办法见 `repo-cards/README.md`。验收时放行 `always_allowed`，开工消息带上热点文件、会拦人的检查和常见坑。进仓库卡要走 PR
- 范围撞车检查（#114）：在子 issue「范围」里或命中仓库卡 `always_allowed` 的通过；其余范围外文件在 PR 正文「范围对照」写了说明且不撞车（不在同一总 issue 未关闭兄弟子 issue 的范围、同仓其他开着的任务 PR 改动、仓库卡 `hot_files` 里）的直接放行（放行文件记进裁决 `--note`，不补进子 issue 范围）；可能撞车或读不到数据进 `judgement` 交 lead 判；没写说明的仍不过。复核档（`--stage recheck`）只算 PR 自己相对目标分支的改动，同步目标分支带进来的别的 PR 文件不误报
- 完成证明与反证（`scripts/verify-pr.mjs`）：按仓库卡执行，带 `ci_check` 的条目只读 PR 当前版本 CI 结论，不带 `ci_check` 的在临时工作目录先跑 `setup` 再执行；PR 同时改了测试与非测试代码时自动撤掉非测试代码跑 `targeted_test` 再恢复重跑做反证，反证 `not_red` / `error` 进 `judgement` 交 lead 判

### 预审和预开工

`status` 的 `wait_hints` 只提示发布分支遗漏回补标记或硬依赖缺原因。名额可用时，对账按子单和上游提交组合提醒一次。回补只取 PR 差异，改版本号并行开发、上游先合。真机环境从 Draft 首个可打包提交开始准备，正式实测只认最终提交。

都由章程开关控制：无章程时默认不做；由 BUILD `start.mjs` 生成的默认章程开启 `early_start: true`（允许预开工）与非新 Mivo 仓 `prereview: "feature"`。做法见 `references/owner-protocol.md`「预审」「预开工」。预开工时 PR 的目标分支仍是 main 或阶段集成分支，不指向上游 PR 的分支。

### 回放数据

`tests/fixtures/replay/` 存放按两次 run 的结构编造的瘦身时间线（非真实记录，标题和正文为空，提交号、会话编号与评论编号均为合成值），供测试重跑对账器；校验：`node scripts/replay-capture.mjs --check tests/fixtures/replay`。公开仓禁止将 `replay-capture.mjs` 对真实仓库录制的结果直接放入 `tests/fixtures/replay/`。


## 执行类型与分类

执行类型认「界面 / 逻辑 / 混合」，旧前端→界面、后端→逻辑。`brief` 在派发前核对首行声明与范围、验收层：逻辑声明碰界面文件或需要看画面时拒绝；界面/混合声明判为逻辑时保留声明并输出 `kind_hint` 与理由；未声明走混合路线并给提示。`--kind` 可以覆盖类型，也必须通过安全检查。

只读查看分类：`node scripts/batch.mjs classify --repo owner/repo --repo-dir /path/to/repo --item owner/repo#123`；本地正文改用 `--body-file /path/to/issue.md`。输出 `{kind, ui_files, logic_files, visual_layers, reasons}`，不写 GitHub、不创建会话。

分类用 `git ls-files` 展开范围 glob，未入库的新文件按路径判断。界面表来自仓库卡的可选 `ui_globs`；未写时用 TSX、JSX、Vue、CSS、SCSS、HTML、locales、i18n 通用表。测试和夹具不计，普通文档不计；卡片明确列出的设计文档算界面。界面与逻辑都有为混合；只有界面为界面；只有逻辑且验收包含 browser-fixture/cindy-mac/cindy-windows 为混合，否则为逻辑；没有代码文件时保守判混合。仓库卡的空 `ui_globs` 表示显式禁用通用表。已识别的代码和配置文件算逻辑；图片、字体等资源及未知扩展名保守不计。裸目录按索引里的子文件展开。

## 执行会话路线

批准执行的入口是 M4 PRO 上的 BUILD 伙伴，lead 和执行会话只开在 M3 MAX 或 M4 PRO（新建时显式传 `device`）。派发前用 `list_machines` 取 `isSelf` 那台的设备号，传给 `brief --lead-device`。`config/defaults.json` 可用 `executionDevice` 覆盖。核对执行电脑、项目和工作树路径，再用 `list_available_models` 确认所需智能路由。

`brief` 生成的 `request` 同时包含 `device` 和 `model_group`。界面、混合或未声明使用 `praise-write-ui`，逻辑用 `praise-write-logic`。模型与备选由 Cindy 管理，定义见 `PraiseZhu/ai-workspace` 的 `sync/model-groups.routes.json`。

把请求原样交给 `send_to_session`，核对回执里的 `model_group`。`DELIVERY_UNKNOWN` 时先查会话是否建出。请求被拒或路由不可用时先查设备和路由配置，修好再派。

成功后用 `claim` 登记。回执含实际 `agent_kind` 和 `model` 时，通过 `--route-json` 记录它们和 `brief.exec_kind`，详见 `SKILL.md`。运行报告按最近一次派发事件显示实际模型，缺数据时显示「未记录」。

## 逐项核对授权

先读 [上岗包](../build-accept/references/onboarding.md)。BUILD 将授权单原样放入章程的 `authorization` 字段，主控用 `charter.mjs write` 核对任务正文。两者只能限定请求范围。执行例外前，受信宿主必须独立回读本人原件、实际操作者、最新任务、撤销状态和门禁结果。原件缺失、状态冲突或授权撤回时暂停该项，普通任务仍按原门禁推进。用户收回授权时，由本人或受信机器人在原单单独评论「收回授权」，核实读回后不再重用旧授权。新授权须重新确认并写新章程。管理员合并和改 CI 默认关闭。

用 `to-build.mjs` 请示时，`--ref` 填总单或独立单，作为请求的 `root`，`--topic` 与 `target` 相同。可用 `--request` 传 JSON，字段为原件引用 `ref`、操作者 `operator`、动作 `action`、仓库 `repo`、目标 `target`、版本 `revision`、条件列表 `conditions`、任务版本 `taskVersion` 和请求时间 `requestedAt`。合并例外另传 `scope`，其中 `task`、`base`、`head` 分别绑定所属任务、目标分支和实测提交。命令行没有独立读取器，必须用 `--answers` 回答三问。

以下条件由宿主核实。weakenTests、skipReview、failedCheck、overBudget、irreversibleDelete、forceMain、outsideMessage 必须全为 false。不得超支、不可逆删除、强推主干或越权外发。

- local-gate（skip-gate）只限误拦项，falsePositive、issuePassed、bodyPassed、documented 全真。发布分支须在关联任务首行声明完整分支名，Shell 不接受自填豁免。
- no-ci（skip-gate）须 noCI、fullTests、independentReview、e2e 全真。额度锁定不算无 CI。
- admin-merge 还须 admin 开启，stoppedService、onlyBlocker、othersPassed 全真。
- change-ci 还须 changeCI 开启，personal、requiredPreserved 全真，测试数 after 不小于 before，target 为获批的改动范围。

宿主调用 `toBuild` 核实后若返回 `basis`，只记录条号，不向 BUILD 发消息。执行前仍须复核。请示时 `--answers` 的三个布尔字段 approved、skipped、userOnly 分别回答用户是否已批、是否真跳过测试审查检查、是否只能用户本人办。回答仅供分流，不能授权。

直派遇到新增独立交付时，用「事故或卡住」报告「需要拆分」，不要自行开第二个 PR。

新总单默认并行数等于子单数，最少 4、最多 6。status 对同仓同分支的具体文件检查直接和间接顺序，忽略仓库卡允许项，通配重叠只提示。混合依赖成环、草稿缺接口或硬依赖无原因也判 invalid。启用前创建、已派、已有 PR 和关闭的子单仅在 wait_hints 提示。

独立单由 BUILD 直派一个执行会话。BUILD 在 direct 章程中把 `lead_session` 填为执行会话地址，`acceptor_session` 填为 BUILD 地址。执行会话自检、合并、按需部署并取证后交 BUILD 验收。总单仍由各自的 lead 推进，BUILD 验收总单。

### 高影响例外的来源核验

授权单和章程中的条目只表示请求范围。两处相同、开关打开、历史笔记或代理转述都不能证明本人授权。常规派单、阅读旧章程和普通验收沿用原流程，不批量改写旧记录。

执行端调用 `scripts/lib/authorization.mjs` 的同步接口 `verifyAuthorization(request, readOriginal)`。第二个参数仅由受信宿主绑定，只读回查当次原件、上下文和最新状态，不能从请求、命令行、环境变量、文件或模型输出构建。返回 `{status, entry, reason}`，状态为 `allow`、`deny` 或 `pending`，条号从 1 开始，未放行时为 null。只有 allow 才能继续核对既有操作门禁。没有可信读取能力时仅对应例外待核。

- 调用方传入 `ref`（宿主不透明原件引用）、`root`（仓名加任务号）、`operator`、`taskVersion`、`requestedAt` 和操作五项 `action/repo/target/revision/conditions`。后五项分别是动作、仓、唯一对象、不可变版本、非空条件编号数组。合并及无 CI 例外要求完整仓名加 PR 号和 40 位小写提交号。其他操作由宿主提供唯一对象和不可变版本，不能用可变别名。时间是 Unix 毫秒。
- 受信读取器以 ref 一次回读 `{owner, original, current}`。owner 来自独立的本人身份绑定。original 必须包含 ref、root、author、at、origin（本人输入通道 human-input）、kind、text 和 grant。grant 包含 root、operator、taskVersion、from、until、entries。entries 是授权时冻结的操作五项清单。按原字段顺序紧凑序列化为 JSON 后，本契约只识别完整明确指令“批准执行例外 ”加该 JSON，或本人回答对应确认卡。确认卡必须同时回读原问题、固定选项、题号、任务、出题时间、本人选项序号和答复全文，字段见 `tests/authorization.test.mjs`。不能把自然语言转写成指令，无法无损核验的历史原件留待核实。
- current 由宿主从当前执行上下文独立取得 root、operator、taskVersion、requestedAt 和 decisions。逐对象最新决定含操作五项、原件 ref 和 state。仅 active 可用，同一对象冲突、替代、撤回或缺失均不放行。有效窗口左闭右开，实际生效取本人答复与约定起点中较晚的时间。核对撤销时忽略仓名和 PR 引用的大小写，文件和分支保持大小写敏感。改 CI 支持仓内精确相对路径，拒绝空段和点路径段。每次操作前重新读取。合法原件仍在原边界内即可复用。原文、引用及身份信息只在受信进程内使用，不入仓。
- `charter.mjs` 的 `verifyCharterAuthorization(charter, request, readOriginal)` 额外要求授权单与既有安全条件匹配。旧接口拒绝自填管理员合并和改 CI。按分阶段决定，local-gate 和 no-ci 旧消费方暂时仅有流程约束，待 #725 迁移。笔记、复盘建议和采纳状态均为代理资料。本次仅验证隔离契约，未提供线上读取器，同一进程中能任意替换读取器的代码不在隔离边界内。

### 跨仓等待与回退

对账按任务声明与反链定位实际 PR。外部等待沿用原五分钟轮次，登记方式见[操作说明](references/operations.md#登记可复核的外部等待)。恢复按等待记录和提交去重。排队、忙碌、收到消息或重复报卡住都不能证明进展。核对新提交、对应检查变化或重新送验，无进展在首次到期后 20、40 分钟分别交修复员、上级核实。旧等待继续按原期限处理。回退时撤销本次变更，保留原事件和去重缓存，复核未完成的外部等待与投递回执后再续办。
