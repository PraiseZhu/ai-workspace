# build-accept

BUILD 用这个技能发起总 issue 的执行、验收交付和扫描存量。操作顺序见 [SKILL.md](SKILL.md)。

看板派来的独立 issue 由 BUILD 直派。标题不以 `[总]` 开头且没有 GitHub 子 issue 时，调用 `start.mjs` 生成 `mode: "direct"` 章程和执行会话请求，逻辑走 `praise-write-logic`，界面或混合走 `praise-write-ui`，执行会话地址填 `lead_session` 供对账叫醒，BUILD 地址填 `acceptor_session` 供最终交接（独立 issue 执行会话不置顶）。

独立 issue 示例：`node skills/build-accept/scripts/start.mjs 'owner/repo#123' --kind 逻辑 --device '<设备 ID>' --acceptor-session '<设备 ID>::<BUILD 会话 ID>' --user-words '批准执行 123' --project '<目标仓项目路径>'`。

## 发给 BUILD 之前

交接验收（handoff）用 `render-acceptance-handoff.mjs post`，内部已经调用生成器，不再调第二次。需要用户点名（need-user）、改总 issue 范围（scope-change）、事故或卡住（incident）先运行 `node skills/approve-exec/scripts/to-build.mjs --mode <lead或direct> --kind <类型> --ref <issue> --topic <稳定主题> --body <正文>`。只发送成功输出的 JSON 中的 `message`。同一 issue 或会话、同类、同主题在本机 30 分钟内去重，退出码 2 不发送，状态异常也停发。主题用问题本身，不加时间或重试序号。

点名必须加 `--reason`，只允许 `admin-merge`（管理员合并）、`skip-gate`（跳过门禁）、`change-ci`（修改 CI）、`user-action`（用户本人操作）、`visual-confirm`（用户看画面确认）。规则内取舍不点名；同时满足三条（上游 main 同名复现、上游必需检查全绿、没用绕过本地钩子的开关）不算跳过门禁，由 BUILD 链路内判这个 PR 的一方（lead 或直派执行会话）按三条核对、写进 PR 正文即视为 BUILD 放行并事后报、不另发点名消息，三条缺一或用绕过开关仍须点名。direct 模式禁发「改总 issue 范围」。禁止发「已答复，结案」通知，答复写回原 issue。

## 开 lead

```sh
node skills/build-accept/scripts/start.mjs 'owner/repo#123' \
  --device '<设备 ID>' --acceptor-session '<设备 ID>::<会话 ID>' \
  --user-words '批准执行 123' [--project '<目标仓项目路径>'] \
  [--replace-lead '<旧 lead 的 deviceId::sessionId>'] [--name '<不超过 14 个字的中文短名>']
```

脚本自动读取总 issue 标题并输出 `send_to_session` 的参数：`device`（`--device local` 时省略）、`project_path`（传 `--project` 时输出）、`title`（`lead-<总 issue 功能名>丨<MMDD>`，日期按 `Asia/Shanghai`，提不出不超过 14 个字的中文短名时退出码 2 并提示 `--name`）、`model_group`、`message`（末尾已附 BUILD 直派会话统一尾注：`发给 BUILD 的消息约束：只向 BUILD 发 4 种消息（[批准执行] 交接验收、[批准执行] 需要用户点名、[批准执行] 改总 issue 范围、[批准执行] 事故或卡住），其余自己拍板；完成、进展、合并结果写在 GitHub，不发给 BUILD。发送前过 to-build.mjs 本机 30 分钟去重，direct 禁发改总 issue 范围，退出码 2 不发送。直派遇到新增独立交付时，用「事故或卡住」报告「需要拆分」，不要自行开第二个 PR。按章程、决策表和已有先例能定的事自己定并写进 issue，不发给 BUILD（例如换电脑重开会话、选测试账号或样本位置、照已定先例放行、作者被切换模型后新建与作者不同模型的审查和测试助手）；需要用户点名只用于 admin 合并、跳过门禁、改 CI、用户本人操作、用户看画面。不许用单子里没有的停止条件停下；要用户本人操作前先确认用户账号真能做。`；BUILD 手写派单不走批准执行的合并、出稿、代测、试跑时照抄这段原文），以及建后置顶动作 `pin_action`（不传给 `send_to_session`；新建 lead 后按 `pin_action` 先在换 lead 时 `unpin_sessions` 旧 lead，`pin_new_lead` 为 `true` 时对新 lead 调 `pin_sessions` 并用 `get_task_digest` 回读 `pinned=true`——跨电脑传 `deviceId::sessionId`，本机直接传裸 `sessionId`、不拼本机 `deviceId::`；独立 issue 输出 `pin_new_lead: false` 不置顶）。由 BUILD 选择项目和设备并核对新建回执里的 `project_path`。

## 子 PR 事实（只读）

```sh
node skills/build-accept/scripts/accept.mjs 'owner/repo#123' --pr 'owner/repo#456'
```

只读收集总 issue 与子 PR 事实（不写 GitHub），返回 `lead_session`、PR 状态/head、lead 判定是否匹配当前 head、required checks 与未合入依赖。与 `--apply`、`--manual-confirmed` 互斥。

## 验收

运行 `node skills/build-accept/scripts/accept.mjs 'owner/repo#123'` 读取 GitHub 状态、同 owner 下正文声明归属但未挂载的开着子 issue（`unlinked_children`）、交接评论、验收层次和先前验收次数。总 issue 验收前先核对运行报告是否附有自动化删除清单，并按报告中的会话 ID 和 PR 链接在 M3 MAX / M4 PRO 两台电脑回查无残留（残留或缺清单退回 lead 删除，不计入不通过次数；退回时原样带上重交说明：「补证写进 issue 评论，再只发一条 `[批准执行] 交接验收 · 第 N 次 <ref>` 重交；不发没带 4 种前缀的消息，每次退回后只发这一条」）。保留输出中的 `revision`，给每个 SC 填一条结论和证据。

需要预填结果草稿时，可运行 `node skills/build-accept/scripts/accept.mjs 'owner/repo#123' --draft <草稿.json> [--rerun]`：
- `--draft <草稿.json>`：按最新事实写出结果草稿，包含相同的 `revision`、`closeout_schema: 1`、与事实逐字一致的 `closeout`，以及每条验收项一行（`result` 固定为「待判」，`evidence` 依次预填合并 PR 的 `<PR> 合并 head <短号>`、`merged_pr_audit` 审查结论与交接表里的 lead 证据，交接表未列该条时写「交接未列」；允许自动证据的真机层项同时预填 `evidence_kind: "auto"` 与 `evidence_source`）。目标文件已存在时退出码 2 且不覆盖原文件；不带 `--draft` 时现有输出不变。
- `--rerun`（仅与 `--draft` 同用）：当本机工作台 `HEAD` 包含对应 PR 的合并提交时，对验证层为 `unit` 或 `contract` 且测试点为 `.test.mjs` 文件的验收项运行 `node --test`，把 pass、fail、skip 数与退出码追加到该条 `evidence`；`HEAD` 未包含合并提交时不跑并写「未复跑：本机未同步到 `<短号>`」，测试点不是 `.test.mjs` 文件时写「未复跑：测试点不是文件」。
- BUILD 只需把草稿中每条「待判」改为最终判断并按需补证；若草稿里仍有「待判」，`--apply` 会按现有校验拒绝并列出对应 SC 编号。

```json
{
  "revision": "<读取时返回的 revision>",
  "sc": [
    {"id": "SC1", "result": "通过", "evidence": "node --test tests/example.test.mjs → exit 0"},
    {"id": "SC2", "result": "不通过", "problem": "操作结束后缺少结果", "evidence": "复跑 exit 1，预期有结果，实际为空"},
    {"id": "SC3", "result": "通过", "evidence_kind": "auto", "evidence_source": "M4 PRO 同步管家 state/last_sync_report.json", "evidence": "status OK，5 台在线，5 台自检 pass"},
    {"id": "SC4", "result": "人工手测", "evidence": "请在指定设备确认画面后回复"},
    {"id": "SC5", "result": "上线后核", "check_at": "2026-12-20T10:00:00+08:00", "check_how": "读两台 due-log.jsonl 24h rate_limit 行", "rehearse_how": "用测试夹具将剩余额度设为 499，运行一轮对账，确认记录 rate_limit 且未派单", "evidence": "待上线观察满 24 小时后由 BUILD 自核"}
  ]
}
```

直接判「通过」与「上线后核」的条件：
- `static`、`unit`、`contract`、`browser-fixture`、`github-live` 层：填 `"result": "通过"` 和 `evidence` 即可。
- 真机层（`cindy-mac`、`cindy-windows`、`cindy-linux`）：当 SC 原文未标明「证据：看画面」且验证层未并列 `paid`、证据来自自动化运行结果（如同步管家报告、送测脚本命令与退出码、`local-review` 的 e2e 证据等）时，结果行补上 `"evidence_kind": "auto"` 和非空 `"evidence_source"`（自动化运行来源），即可直接判「通过」，验收评论会标出「自动化证据」与来源；若缺少这两个字段，仍只能填「人工手测」或「不通过」。为避免漏拦（宁可多问一次用户，也不放过一个看画面），真机层 SC 原文只要出现「看画面」（不论是否带引号、反引号、粗体，也不论写在验证层前后），一律不许自动通过。
- `paid` 层：涉及付费操作，验证层单列或与其它层并列（如 `验证：cindy-mac、paid`）只要包含 `paid`，不论是否带 `evidence_kind`，始终只能填「人工手测」或「不通过」。
- `通过` 行可选填 `"expired_unverified": ["通知", "交接"]`。仅当同一验收版本中该项上一轮为「上线后核」且已到核对时间，才可用非空字符串数组逐项列出没有自然样本的部分。上线后核不演练，到期无样本按已有结论关单。评论会列明未取证项和依据，仅跳过该项的首轮效果检查，运行记录仍按原证据判定，未取证项不计入实测。多项分批到期时，后续轮次原样保留上一轮已批准的通过行和清单。不能给普通通过行补加清单，也不能改动已批准的清单。
- `上线后核`：用于上线后由 BUILD 自己按期核对的验收项（不适用于 `paid` 或「看画面」），该行必须提供非空 `check_at`（ISO 日期或日期时间，如 `2026-12-20` 或 `2026-12-20T10:00:00+08:00`）、`check_how`（怎么核）和 `rehearse_how`（没有真实样本时可照做的演练步骤与判据）。缺字段、时间非法或距本次 `--apply` 超过 7 天时拒绝写入。示例时间按实际判定日期调整，建议带时区。验收评论逐行列出三项。

评论首行按以下优先级生成：`不通过` > `待人工手测` > `待上线后核` > `通过`。只有全部未通过项为空且无「人工手测」项、仅剩「上线后核」（可与「通过」并存）时，首行才写成 `[BUILD] 总 issue 验收 · 第 N 次：待上线后核`；此时总 issue 保持打开、不进 `manual-digest.mjs` 每日手测汇总，且输出附带 `lead_cleanup` 让 BUILD 当场先取消置顶再归档 lead。后续核对完成后重跑 `--apply`（全部「通过」即关单并输出 `lead_cleanup`；有项「不通过」则按不通过新建 lead）。

运行 `node skills/build-accept/scripts/accept.mjs 'owner/repo#123' --apply <结果文件>` 提交验收。用户确认手测后运行 `node skills/build-accept/scripts/accept.mjs 'owner/repo#123' --manual-confirmed`。脚本写入总 issue 时使用该 owner 的 PraiseBuild App 安装令牌。总 issue 关闭（`state: "closed"`）或结论为「待上线后核」且章程记录了 `lead_session` 时，输出附带 `lead_cleanup`（`unpin_first: true`、`archive_after_unpin: true`），BUILD 先调 `unpin_sessions` 取消 lead 置顶再归档。

当子 PR 事后核查确实因历史方案或 PR 替代而与当前事实不符时，可在结果文件加入 `audit_overrides`。每项必须写被脚本列出的 `pr`、非空 `reason` 和非空 `evidence`，例如 `{"audit_overrides":[{"pr":"owner/repo#456","reason":"旧集成分支的提交已由后续 PR 原样带入 main","evidence":"PR #456 当时的合并前验收评论链接"}]}`。脚本只接受当前核查列出的 PR，改判会在验收评论中原样记录，并计入 `decision` 哈希。缺字段、重复项或指向未列出的 PR 会拒绝写评论和关闭 issue。

## 扫描存量

运行 `node skills/build-accept/scripts/scan.mjs`。扫描范围包括：
- 开着且已挂子 issue 全部关闭的 `[总]` issue；
- BUILD 开出的独立 issue（无子 issue、评论含带 `acceptor_session` 的运行章程、关联 PR 已合并、有交接评论且尚未验收，覆盖开着以及被 PR `Closes` 自动关闭但未验收的独立 issue）。

独立 issue 和子 issue 默认只关联同仓 PR。跨仓时在正文首行写 `> 独立 issue · 对应 1 个 PR（PR 在 upstream/project，指向 main）`，仓名也可用反引号包住。验收和到期提醒只额外收录该仓在时间线上引用本 issue 的 PR，且 PR 正文须写明 `任务 issue：team/tasks#5` 或 `Closes team/tasks#5` 等完整引用。单写 `#5` 指向 PR 所在仓。

结果包含每个候选的 issue 引用和要送给 BUILD 的消息（每轮最多 3 条）。最新结论为「待上线后核」时只列到期行和演练做法。扫描脚本在 `BUILD_ACCEPT_STATE_DIR`（默认 `~/.claude/state/build-accept`）保存提醒摘要与时间，同一验收评论的同一组到期行 12 小时内只提醒一次。有新行到期时立即提醒。

## 看板同步

```sh
node skills/build-accept/scripts/board-sync.mjs [--dry-run] [--cindy-script] [--target-session <id>]
```

由 M4 PRO 定时任务每 10 分钟（早 9 点至晚 23 点）把 PraiseZhu 建的 30 天内有动静的 issue（以及 handoff 仓带 `handoff` 标签的 issue）同步进任务看板（GitHub Project #1），不调用模型。看门狗状态类 issue（正文首行以 `这个 issue 由 \`.github/workflows/<文件>\` 自动维护` 开头）不上看板，已在看板上的自动归档。指派人非空且不含 PraiseZhu 的 issue 归入「交给别人」分组。每周一第一轮（`Asia/Shanghai`）列出 60 天没动静的总 issue 和独立 issue，同一条 60 天内只列一次。

已删旧仓名单与连续失败提醒（PraiseZhu/ai-workspace#544）：
- **已删旧仓名单**：维护在 `skills/build-accept/scripts/board-sync.mjs` 顶部的 `DELETED_REPOS`（当前含 `PraiseZhu/project-skills`、`PraiseZhu/lethe`、`PraiseZhu/praise-merge`，大小写不敏感；以后再删仓时手动追加）。父单在名单内不再读取、直接当作已关闭；名单外仓的 404 仍记为读不全，整轮不写看板、不归档。
- **连续失败提醒**：非 `--dry-run` 模式下，每轮成败（含脚本抛错退出）记入状态目录的 `board-sync-failures.json`（只记失败次数、开始时间、首条错误和是否已提醒）。连续失败达到 2 轮时，在 `--cindy-script` 模式下复用 `deploy-drift.mjs` 的 `dispatchViaProtocol` 给 BUILD 发一条提醒（接收会话取 `--target-session` / `BUILD_ACCEPT_TARGET_SESSION_ID` / 定时任务 `targetSessionId` / `local-values.json`）。拿到送达回执后本次故障只发一次，未拿到回执下一轮重试且不影响同步本身结果；成功一轮后清零。

四栏数据来源：
- **优先级**：解析 issue 正文行首 `优先级：P<0-3>`；缺行填 `P2`；看板当前值与状态文件里脚本上次写入的值不同（或脚本从未写过）时视作用户手动修改，不覆盖。
- **关联 PR**：按 `closedByPullRequestsReferences` 与跨引用时间线汇总并写入，格式 `🟣` 已合并 / `🟢` 开着 / `⚪` 草稿 / `🔴` 关了没合（跨仓带 `owner/repo` 前缀）；总 issue 并上子 issue 的 PR。
- **验收**：读取 `praisebuild[bot]` 最新一条 `[BUILD] 总 issue 验收 · 第 N 次：(通过|不通过|待人工手测|待上线后核)` 评论首行，分别映射为 `通过` / `要修` / `待手测` / `待上线后核`；字段缺 `待手测` 或 `待上线后核` 选项时自动补齐并保留已有选项 id。非 BUILD 账号的同格式评论不认。
- **裁决**：按同一条 BUILD 验收评论写成 `第 N 次：<结论>（YYYY-MM-DD）`（日期按 `Asia/Shanghai`）。

状态文件位置：默认 `~/AI-Agent/Claude/capabilities/source/scripts/task-dashboard-state/`（可用环境变量 `TASK_DASHBOARD_STATE_DIR` 覆盖），与兜底任务「PR 关了没合 · 判断（看板兜底）」共用：
- `pending.json` / `handled.json`：PR 关了没合待判断清单与已处理记录（沿用既有格式）。
- `board-sync-state.json`：记录脚本对每条写过的优先级与每周一 60 天没动静清单的去重记录。这个目录在五机同步范围内，只有 M4 PRO 会写；在其他电脑上运行 `board-sync.mjs` 会自动按只读试跑，不改看板也不写状态（设了 `TASK_DASHBOARD_STATE_DIR` 自定义目录时不受限，#215）。
- `board-sync-failures.json`：记录连续失败次数、开始时间、首条错误与是否已提醒。

上线方法：PR 合入并五机同步后，在 M4 PRO 用 `schedule_update` 为定时任务 `<task-id:board-sync>` 授予 `sessions.dispatch` 能力并配置接收会话 `targetSessionId`（指向 BUILD 主会话，不改时间），运行 `~/.claude/skills/build-accept/scripts/board-sync.mjs --cindy-script`；连跑两轮 `schedule_run_now`，确认连续成功且单轮耗时不超过 120 秒。

## 看板派单

```sh
node skills/build-accept/scripts/dispatch.mjs [--dry-run]
python3 skills/build-accept/scripts/dispatch-run.py [--dry-run]
```

由 M4 PRO 定时任务「BUILD · 看板派单 · M4 PRO」每 8 分钟运行，不调用模型：读取任务看板（复用 `board-sync.mjs` 的 `readBoard`），选出符合常设授权的总 issue 与独立 issue，按 5 个自动阀门与 GitHub 额度判断是否放行。**不设同时推进个数的硬上限**——阀门全开时同轮把全部候选交给 BUILD；有阀门关闭时按优先级排队等待，绝不打断已在推进的总 issue 或它的 lead。

### 候选条件（全部满足才入选）

- 创建人是 `PraiseZhu`，状态为 `OPEN`；
- 标题以 `[总]` 开头（总 issue）或独立 issue（排除子 issue）；
- 看板优先级为 P0–P3。缺失或无效时交 BUILD 补齐。
- 没有「授权单」时照常派单，不授予额外权限。管理员合并、改自动检查、跳过门禁仍需用户点名。
- 未挂 `hold` 标签；指派人为空或包含 `PraiseZhu`；
- 仓库属于 `PraiseZhu/*` 或 `xindong/*`，且不含 `xindong/mivo-canvas-plugin`、`makecindy/cindy`；
- 没有批准执行章程（以 `skills/approve-exec/scripts/charter.mjs` 的 `read` 为准），且 24 小时内未由本脚本派发过（状态文件 `~/.claude/state/build-accept/dispatch-state.json`，可用 `BUILD_ACCEPT_STATE_DIR` 覆盖）；
- `skills/approve-exec/scripts/batch.mjs status` 无 `invalid` 项且未全部关闭。

### 阀门表与起步阈值（集中在 `scripts/lib/valves.mjs` 的 `VALVE_THRESHOLDS`）

| 阀门 | ID | 作用范围 | 采集方式 | 起步阈值（开 / 关） | 采集失败 / 未启用 |
|---|---|---|---|---|---|
| ① 同仓合并口 | `repo_merge_queue` | 单仓 | `gh api repos/<r>/pulls?state=open&base=main` 只统计常设授权本人作者的非草稿 PR | ≤ 5 开，≥ 6 关（只挡该仓） | `repo_merge_queue_unknown`（关） |
| ② Claude 托管云主机 | `praise_cloud_sessions` | 全局 | SSH `praise-cloud` 跑 `ps -eo pid,user,args`，统计 `cindy` 的 Claude 引擎进程并按 `--resume`/`--session-id` 去重 | ≤ 35 开，≥ 36 关 | `praise_cloud_sessions_unknown`（关） |
| ④ 执行机内存与负载 | `machine_headroom` | 全局 | 本机 + SSH 跑 `memory_pressure` 与 `sysctl -n vm.loadavg`（导出 `selectExecutionMachine` 供 `#148` 复用） | M3 MAX 可用内存 ≥ 15% 且 1 分钟负载 ≤ 12 开；否则 M4 PRO 可用内存 ≥ 30% 开；两台都不满足才关 | `machine_headroom_unknown`（关） |
| ⑤ 同一块代码与依赖 | `code_overlap` / `dependency` | 单候选 | 同文件、范围重叠和热点文件均放行，在派单消息和摘要中提醒后合的一方先同步 main 再推。通配或目录范围以关联 PR 实际改动的文件为准。热点文件附仓库卡说明，命中条件为 (a) 在推范围覆盖热点文件、(b) 同属 `skills/<技能目录>`、(c) 开着的关联 PR 改到热点文件。跳过只剩验收或统计的任务。 | 只有依赖阀门 `dependency` 因硬依赖未关闭而排队 | 关联 PR 改动文件读取失败时放行并提醒开工前自查。依赖状态、仓库卡或在推范围采集失败仍按未知处理并排队。 |
| ⑥ BUILD 验收排队 | `build_pending_accept` | 全局 | 按 GitHub 推算已贴交接评论尚未有更新验收评论的开着总 issue 数 | ≤ 5 开，≥ 6 关 | `build_pending_accept_unknown`（关） |
| GitHub API 额度 | `github_rate_limit` | 全局 | `gh api rate_limit`（取 `core` 与 `graphql` 较低剩余占比） | ≥ 20% 开，< 20% 关 | `github_rate_limit_unknown`（关） |

### 起步值复盘

2026-12-11 22:40 至 2026-12-18 10:24 共运行 1238 轮，其中成功 1229、失败 7、中断 2。有候选的 633 轮共派发 60 个 issue。代码重叠曾关闭 616 轮并挡住 37 个 issue，其中约 108 轮实际原因是依赖未关闭。合并口、云主机会话、执行机内存、BUILD 验收排队和 GitHub 额度在这 7 天没有关闭。Opus 额度曾因剩余 8% 关闭 1 轮，另有 5 轮读取额度超过 120 秒。

排队顺序（有阀门关闭或同轮冲突时）：`P0 → P1 → P2 → P3`；同档内被其他候选依赖的先开，再按创建时间早的先开。

每条派发消息首行为 `批准执行 <owner/repo#号>`，第二行附 2026-12-11 用户确认的常设授权原话（含 2026-12-15 追加），经 `dispatch-run.py` 调 `sessions.dispatch` 按类型投递，总单和独立单都交 BUILD。

### 格式不对的 issue（`needs_format`）

- 优先级缺失或无效、授权单损坏或重复、状态中含 invalid 项，都在当轮列入 `needs_format`，附原因交给 BUILD。
- 同一 issue 24 小时内只列一次，复用状态文件 `dispatch-state.json` 的 `needs_format` 字段（与 `dispatched` 分开记录，BUILD 补好格式后下一轮即可正常派出；超过 24 小时仍不合格可再提醒一次）；
- 视频声明错误当轮交 BUILD 补格式。确认视频单开在公开仓时停止派发，并在本次问题首次出现时提醒 BUILD。
- 章程、状态、仓库可见性、范围或依赖读取失败时不派单，下一轮重试。同一张单连续失败三轮后提醒 BUILD，投递成功后本次故障只提醒一次。读取恢复后清零。连续失败记录在 `dispatch-read-failures.json`，试跑不写入。
- 已有章程、挂 hold、指派他人、范围外和近期已派的单按原规则排除。等界面稿确认的单继续等待。
- `dispatch-run.py` 逐条经 `sessions.dispatch` 发送，总单和独立单都交 BUILD，首行是 `补格式 <owner/repo#号>`，第二行起是具体原因；投递成功后原子写入 `dispatch-state.json` 的 `needs_format` 字段，失败不落盘；
- BUILD 按 [SKILL.md](SKILL.md)「看板派单来的补格式」存档原文、核对目标仓当前 `main`（已修好则附证据关闭）并按 `templates/task-issue-child.md` 补齐正文后，下一轮派单即会将其正常纳入候选。

### 上线方法

`#146` 与 `#145` 都合入并五机同步后，在 M4 PRO 新建脚本模式定时任务「BUILD · 看板派单 · M4 PRO」：
- 周期：每 8 分钟（`Asia/Shanghai`），绑定 BUILD 主会话 `<session-id:build>`；
- 命令：`python3 ~/.claude/skills/build-accept/scripts/dispatch-run.py`；
- 能力：`["sessions.dispatch"]`。看板派单不读取订阅用量。
- 启用前先跑一轮 `node ~/.claude/skills/build-accept/scripts/dispatch.mjs --dry-run` 核对候选与阀门，再切正常触发，首轮派单后核对 BUILD 开出 lead。

### 夜间静默窗

`dispatch-run.py` 和 `deploy-drift.mjs` 共用同一套夜间静默窗配置（PraiseZhu/ai-workspace#349）：

| 配置 | 默认 | 说明 |
|---|---|---|
| `BUILD_ACCEPT_QUIET_WINDOW` | `00:00-08:30` | `HH:MM-HH:MM`，起点含、终点不含，可跨午夜（如 `22:00-07:00`）；`off` 关闭；格式不对时脚本报错退出（exit 1），不静默关闭 |
| `BUILD_ACCEPT_QUIET_TZ` | `Asia/Shanghai` | 判断静默窗用的时区 |
| `--ignore-quiet-window` | 不带 | 本轮无视静默窗（用户当次要求夜里派单或推送时手动加） |
| `--now <ISO 时间>` | 当前时间 | 用指定时间判断静默窗，干跑和测试用 |

- `dispatch-run.py`：窗内整轮跳过，先于抢锁判断，不调 `dispatch.mjs`、不读写 `dispatch-state.json`、不发消息，返回 `{"skipped":"quiet_window","window":…,"timezone":…,"now":…,"resumeAt":…,"dryRun":…}` 并 exit 0（脚本模式下经 `cindy-script/1` `complete` 帧的 `resultText` 发出，命令行模式直接打印一行 JSON）。待派 issue 留在看板上，窗外第一轮照常派出。`--dry-run` 同样受静默窗约束。
- `deploy-drift.mjs`：窗内照常巡检、照常落盘计时状态（如读不到线上版本的起始时间），但不调 `sessions.dispatch`，也不记「已报」；结果里 `status` 为 `QUIET_WINDOW`、`deferredAlerts` 是推迟的提醒条数、`quietWindow` 写窗口和恢复时间。窗外第一轮照常推送，且只推一次。静默窗只在命令行入口默认开启；直接调 `runDeployDrift()` 时不传 `quietWindow` 就不启用。
- 干跑核对：`python3 ~/.claude/skills/build-accept/scripts/dispatch-run.py --dry-run --now 2026-12-18T01:00:00+08:00` 应输出 `quiet_window` 回执；`node ~/.claude/skills/build-accept/scripts/deploy-drift.mjs --dry-run --now 2026-12-18T01:00:00+08:00` 应输出 `"status":"QUIET_WINDOW"`。

## 漏交巡检前置检查

```sh
node skills/build-accept/scripts/missed-demand-hook.mjs [--state <游标文件>] [--db <cindy-*.db>] [--now <ISO 时间>]
```

M4 PRO 定时任务「BUILD · 群、Slack 和飞书漏交需求巡检与群会话清理」的零 token `preRunHook`（PraiseZhu/ai-workspace#349）。只读打开本机 Cindy 会话库（没有活跃 WAL 时用 `immutable=1`，不写库），按 BUILD 伙伴查三项：

| 项 | 命中条件 | 默认值与参数 |
|---|---|---|
| 近期线程会话 | BUILD 的非 canonical、非 routine 会话（群话题、Slack/飞书线程、私聊线程）在回看窗口内有活动，且活动晚于游标 | 回看 130 分钟，`--lookback-minutes` |
| 闲置群会话 | `role=group`、未归档、不在运行中，闲置超过阈值 | 6 小时，`--group-idle-hours` |
| 渠道会话没切模型 | `role=channel` 的飞书或微信会话，当前模型和待生效模型都不是目标模型；同一会话 24 小时内只算一次 | `gemini-4-neon`（`--target-model` 或 `MISSED_DEMAND_TARGET_MODEL`），`--channels feishu,wechat`，`--channel-renotify-hours 24` |

- 三项都没命中：输出摘要和 `CINDY_PRECHECK_OK`，exit 2，跳过模型，不写游标。
- 任一项命中：输出一行脱敏 JSON 摘要（只有计数、角色、渠道、闲置时长、模型名和会话哈希，没有会话 ID、标题或消息）和 `CINDY_PRECHECK_OK`，exit 0，并把游标推进到本轮已交给模型的最新线程活动时间。
- 库缺失、库打不开、表结构不对、找不到 BUILD 主会话、游标损坏：输出 `{"wake":true,"fallback":true,"reason":…}`，exit 0 回退放行，由模型按原提示词全量巡检；不输出 `CINDY_PRECHECK_OK`，绝不 exit 2。损坏的游标原样保留，核对后删掉即重置。参数写错时 exit 1，宿主按失败阻止本轮。
- BUILD 伙伴从 `local-values.json` 的 `session_ids.build`（或 `BUILD_ACCEPT_TARGET_SESSION_ID`、`--build-session`）对应的 canonical 关联反查，也可用 `--bot-id` 或 `BUILD_ACCEPT_BOT_ID` 直接指定。会话库默认取 `CindyGlobal` 下唯一的 `cindy-<账号>.db`（没有再看 `Cindy`），可用 `--db` 或 `CINDY_DB_PATH` 指定。游标默认 `~/.claude/state/build-accept/missed-demand-hook.json`，可用 `--state` 或 `MISSED_DEMAND_HOOK_STATE` 改；真机干跑请指向临时文件。
- 只看本机库：BUILD 的伙伴会话都在 BUILD 所在电脑上，前置检查要和定时任务放在同一台电脑。
- 挂接：用 Cindy `schedule_set_pre_run_hook` 给该定时任务挂上 `node ~/.claude/skills/build-accept/scripts/missed-demand-hook.mjs`，挂好后看自测结果是否符合当下实际（有线程活动 exit 0，空窗 exit 2）。

## Mivo main 变红处理（`main-red.mjs`）

BUILD 收到 `[事故] Mivo main 变红`（或 `nightly` 变红）消息时，用 `scripts/main-red.mjs` 收集事实、判定偶发、重跑失败作业并生成群回帖草稿（处理步骤见 [SKILL.md](SKILL.md#收到-mivo-main-变红)）。状态文件默认写在 `~/.claude/state/build-accept/main-red.json`（可用 `BUILD_ACCEPT_STATE_DIR` 或 `--state-dir` 覆盖），默认目标仓 `xindong/cindy-mivo-plugin`（可用 `--repo` 覆盖）。

```sh
# 1. 收事实与偶发判定（Praise QA 只读令牌；同运行号 + 尝试号第二次调用输出 duplicate: true）
node skills/build-accept/scripts/main-red.mjs facts <运行号> [--attempt <n>] [--repo <owner/repo>] [--state-dir <目录>]

# 2. 偶发时重跑失败作业（Praise QA Actions 写令牌；只调 rerun-failed-jobs，同一运行号 7 天内只允许 1 次）
node skills/build-accept/scripts/main-red.mjs rerun <运行号> [--repo <owner/repo>] [--state-dir <目录>]

# 3. 生成群回帖一句话草稿或修复派单模板（不含日志原文、令牌、本机路径或会话 ID）
node skills/build-accept/scripts/main-red.mjs draft <运行号> --kind flaky [--reason <人话原因>]
node skills/build-accept/scripts/main-red.mjs draft <运行号> --kind broken --fix-pr <PR号> [--reason <人话原因>]
node skills/build-accept/scripts/main-red.mjs draft <运行号> --kind dispatch [--reason <人话原因>]
```

- **偶发特征表**（`scripts/lib/main-red-signatures.mjs`）：覆盖 `startup_failure`、`ETXTBSY`、`runner_lost`（运行机失联/关机信号）、`network_disconnect`（`ECONNRESET`/`ETIMEDOUT` 等）和 `registry_transient`（上游 502/503/504/429）。存在非汇总失败作业时，要求所有非汇总失败作业都命中已知偶发特征才判 `flaky: true`。
- **防重跑红线**：`rerun` 只调 `POST /repos/{repo}/actions/runs/{id}/rerun-failed-jobs`（绝不重跑成功作业）；同一运行号 7 天内第二次调用不发任何请求，退出码 2，stderr 提示「同类偶发 7 天内第 2 次，按手册开根治 issue」。
- **输出脱敏**：`facts` 与 `draft` 输出不带令牌；`draft` 仅使用结构化摘要或经校验的人话原因，拒绝令牌、本机路径与会话 ID，不引用任何作业日志原文。

先读 [上岗包](../build-accept/references/onboarding.md)。开工卡里用户当次确认的授权单只限本任务、仓库和具体操作。按章程逐条核实，匹配且证据齐全才照单做并记条号。未覆盖、读不懂或收回授权后恢复逐项问。管理员合并和改 CI 两个开关默认关。不得放宽失败的测试、审查或自动检查，不得超支、不可逆删除、强推主干或代用户越权外发。 收到点名先按 approve-exec/README.md 复查最新章程。

派单按任务创建时间划分，授权单规则的生效时间由 dispatch.mjs 中的 AUTHORIZATION_EFFECTIVE 固定（2026-12-23 00:00 UTC）。生效前的任务不追补，生效后的任务在 excluded 中列出缺失项。所有安装副本使用同一个分界，不依赖 Git 历史。

独立单由 BUILD 直派一个执行会话。BUILD 在 direct 章程中把 `lead_session` 填为执行会话地址，`acceptor_session` 填为 BUILD 地址。执行会话自检、合并、按需部署并取证后交 BUILD 验收。总单仍由各自的 lead 推进，BUILD 验收总单。
