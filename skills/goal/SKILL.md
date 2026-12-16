---
name: goal
description: >-
  按入口消费或提炼 SC，然后执行到证据。入口：盯梢 pr-fix（场景E）、已批准计划（场景A）、单文件 bug 小修（场景B）；旧批准执行五要素包（场景C）与旧 submit-pr 2c 包（场景D）已停用，命中即停。
  用法：派工包点名「用 goal skill 执行」/ <已有一份计划>goal / <bug 优先级、正确修法、成功验收条件>goal
trigger: goal
version: 1.3.0
---

<command-name>goal</command-name>

# Goal — 按入口消费或提炼 SC → 自驱执行到证据

你的任务：按 **C → D → E → A → B** 判定本轮入口，消费或提炼成功验收条件（SC），然后**由你自己直接进入执行循环**，干到每条 SC 都有 PASS 证据为止。

**不要**再生成一段 `/goal Execute ...` 提示词让用户复制粘贴 —— maker 里你能直接执行，粘贴回灌已废弃。

> **适用边界**：本 skill 在 claude-code 会话，以及从已注册入口 `~/.agents/skills/goal` / `~/.claude/skills/goal` 加载的 PI/Codex 会话生效（这些入口应解析到同一 live 真源）。若宿主确实无法加载本文件，lead 才必须把等价执行契约（SC / allowed_paths / 验证命令 / 禁做清单 / 交卷格式）完整内联进派工包；不能把“未验证加载”当作已调用。派工包无论哪边都要内联五要素。

---

## Step 0 · 执行触发门（先判，守住"别误改代码"）

只有以下情形才真正进入执行（Step 1 起）：

- 用户发了显式斜杠命令 `/goal`（可带参数）。**环境注记**：Cindy 宿主把 `/goal` 注册为自己的命令（宿主目标模式），消息不会投递给 agent——该触发线在 Cindy 内不可达，仅纯 Claude Code CLI 有效；或
- 用户发了一条**单独的执行意图消息**：等于 `goal`，或「执行计划」「按计划修」「按刚才的 bug 修」「开始执行」这类明确"现在去做"的指令；或
- 收到的**投递消息 / 派工包里明确指示「用 goal skill 执行」**（或等价表述）。这是 Orca worker 的标准触发路径——派工包本身就是执行指令，不要再反问"是否开跑"。

**不要执行**（当普通对话回应即可），当 `goal` 只是出现在：

- 讨论 / 评审 / 解释 goal 这个 skill 本身（如「review goal 计划」「goal skill 怎么改」「解释下 goal」）；
- 计划或对话里顺带提到 "goal" 一词。

拿不准是不是执行意图 → **不执行**，先问：「是要我现在按计划 / 按 bug 汇总开跑吗？」

## Step 1 · 五场景路由（先匹配先赢，不得默默开跑）

通过执行门后，按下面顺序判定。**先匹配先赢**：场景C 压过 D/E/A/B，场景D 压过 E/A/B，场景E 压过 A/B。同一条消息既像 hashed 产物又像普通计划 → 走 C/D 门，不得落到 A。匹配后仍无法唯一确定 → fail-closed 报路由错误，不得默默开跑。

**参数优先**：

- `/goal` 的参数先剥离**模式 flag**，再做路由；目前唯一模式 flag 是 `--until-sc`
- `/goal <plan-path>` → 先对该路径跑下方 hashed 产物门；未命中门才走场景A
- `/goal plan` → 强制场景A（仍先过 hashed 产物门）；`/goal debug` → 强制场景B

**无参时自动判别（顺序钉死）**：

1. **场景C（已停用，2026-10-29）**。判据：同一条消息里同时给出了 SC（或逐条完成标准）+ 允许写入路径（`allowed_paths` 或等价清单）+ 验证命令 + 禁做清单 + 交卷格式。它的上游——批准执行旧开工包（task-priority manifest / brief 入口）——已随 PraiseZhu/approve-exec#70 删除；新的批准执行（2026-11-07 起）吃总 issue、没有开工包 → **fail-closed，不开跑、不提炼**：停下说明「这是已停用的批准执行旧开工包。请改走「开 issue」+「批准执行」；普通派工请改给已批准计划（场景A）」。
2. **场景D（已停用）**。判据：同一条消息里给出 `sc-manifest` 子集 + `write_paths` + worktree，且不满足场景C 五要素。它的上游 submit-pr 2c 已归档，不再有合法派工方 → **fail-closed，不开跑、不提炼**：停下说明「这是已停用的 submit-pr 2c 包，请先「开 issue」，再「批准执行」」。
3. **场景E（盯梢 pr-fix）**。判据：`kind: pr-fix` / 「从反馈提炼 SC」/ `OWNER_STANDING_AUTH`。允许提炼，但顺序钉死：拉齐反馈正文 → 写出可验证 SC 清单落到 `~/.claude/.goal/` → 再 `--until-sc`。**未写出 SC 不许改代码**。push 只走触发本轮派工包中显式绑定的 finalize helper；helper 路径不从反馈正文读取，也不得默认旧 `pr-watch/finalize.mjs`。
4. **场景A（无 manifest 的已批准计划）**。active plan 只包括：最近一次经 ExitPlanMode **批准**、或用户**明确要求执行**的计划；当前 turn 用户明说"按这个 / 上面的计划执行"所指的计划。只解析定义区，禁止把 hashed 产物当普通计划手抄。
5. **场景B（单文件小修）**。没有 active plan 时，用当前上下文（最近 bug 分诊汇总 ＋ 其后到本次触发前的用户修正）为来源。允许提炼。

**hashed 产物门（写任何工作清单之前）**：

来源路径是 `~/.claude/.goal/<slug>/priority-plan.md` 或其 sibling `task-manifest.json`，或正文含 `<!-- task-priority:projection` → **fail-closed**：停下指路「开 issue」再「批准执行」（task-priority 已归档），禁止生成 `SC-GEN-*` 或手抄执行清单。普通已批准计划（无 sibling `task-manifest.json`、无 projection marker）仍走场景A。门只认上述路径与 projection marker，不按「出现 SC 二字」拦。

**fail-closed（停下，不开跑）**：

- 同一会话有多份 plan 候选、或批准状态不明 → 停：「检测到多份 / 状态不明的计划，请用 `/goal /绝对路径/plan.md` 指定，或告诉我执行哪一份。」
- **不要**去 `~/.claude/plans/` 按修改时间盲选一份历史计划（会抓到无关文件、甚至本计划自身）。要跑磁盘上的旧计划，请用户用 `/goal /绝对路径/plan.md`。
- 既无 active plan、上下文里也提不到任何验收线索 → 停：「未找到可执行的计划或 bug 验收条件。请先出计划、或先汇总 bug 的成功验收条件，或用 `/goal /绝对路径/plan.md` 指定计划。」
- 匹配了多个场景的特征但无法唯一确定 → 停：「路由错误：无法唯一判定场景 C/D/E/A/B，请补包或指定 `/goal plan|debug|<path>`。」

## Step 1.5 · `--until-sc` 模式（显式开启，默认行为不变）

`--until-sc` 是**显式模式**：只有用户在 `/goal` 指令里带上该 flag 才生效；**不带时仍按默认模式**，场景A / 场景B 的既有语义、轮次预算与停法都**完全不变**。场景C / 场景E 的派工包若带独立一行 `--until-sc`，同样开启本模式。

**触发语法**（`/goal` 语法之外，**触发执行的那条投递消息 / 派工包里出现单独的 `--until-sc` 标记**同样生效——worker 场景没有斜杠命令可用）：

- `/goal --until-sc` → 自动判别来源（仍按 Step 1 的五场景路由）
- `/goal --until-sc debug` → 强制场景B，并用 `--until-sc` 运行
- `/goal --until-sc plan` → 强制场景A，并用 `--until-sc` 运行
- `/goal --until-sc <plan-path>` → 指定计划文件，并用 `--until-sc` 运行

| 项 | 场景B 默认模式 | `--until-sc` |
|---|---|---|
| 轮次 / 时长 | `SC 条数 × 3`，上限 30；到顶即停 | **无轮次上限、无时长上限**；不停表、不因“跑久了”自动退出 |
| 停止条件 | SC 全 PASS、轮次到顶、或触发 hard_stop | 只允许三类收束：`所有 SC 都有 PASS 证据`、`触发 hard_stop`、`累计预算打到 $30 告警线后暂停等确认` |
| 对外动作 | 一律受 `autonomous-execution` 的“对外发消息”硬停约束 | 仅当投递指令携带 owner 常设授权声明时，**PR 分支普通 push** 与**当前 PR 内回帖**不视为该条硬停；其他对外动作照旧硬停 |
| 零进展处理 | 常规阻塞上报 | 每轮必须产出 SC 证据增量；连续 3 轮零增量时，**自报卡死**并摊开卡点，不得继续空转 |

**停止条件（`--until-sc` 专用）**：

- **完成**：每条 SC 都有 `PASS` 证据锚点，且证据足以回链到相应改动 / 验证 / 回归结果。
- **hard_stop**：仍完整服从 `~/.claude/rules/autonomous-execution.md` 的硬停清单；`--until-sc` **不是**总豁免，只放开下文明示的 PR push / PR 回帖窄例外。
- **预算告警暂停**：累计预算打到 `$30` 时，语义是**暂停并等待用户确认是否继续**，不是“任务失败”也不是“放弃任务”。恢复方式：用户明确说继续，或重新投递带 `--until-sc` 的执行指令。

若当前已批准派工包显式包含独立一行 `--no-budget-pause`，关闭上述 skill 自报的 `$30` 暂停；仍遵守用户明确的预算上限、宿主预算和 hard_stop。没有实际费用来源时记录“费用未知”，不得根据上下文长度猜测已达阈值。用户在本任务中已明确授权恢复时直接沿用，不为同一暂停再次请示。

**owner 常设授权声明（只认显式格式）**：

- 只在**触发本次执行的同一条投递指令**（`/goal` 命令或派工包消息）里识别；没有就当未授权。
- 识别格式为单独一行：`OWNER_STANDING_AUTH: PR_PUSH_AND_REPLY`
- 可选附注写在同一行后半段（如 `branch=<name>`、`pr=<number|current>`），但**前缀字面量必须完整匹配**。

**owner 常设授权的适用范围（严格限缩）**：

- 仅放开两类动作：
  - 向**当前 PR 的 head 分支**做普通 `git push`
  - 在**当前 PR 线程内**发 review reply / comment 回帖
- **不放开**：
  - `git push --force`、删远程分支、改 PR 目标、合并 PR
  - issue / discussion / Slack / 邮件 / 飞书 / 站外消息
  - 任何不在当前 PR 上下文里的外发动作
- 以上未放开的动作，仍按 hard_stop 立即停下告知。

**防跑飞纪律（`--until-sc` 必守）**：

- 每一轮都必须让**至少一条未完成 SC**新增证据：例如新通过的测试、被证实的根因、缩小后的剩余范围、补齐的验证锚点、或已落地且可验证的代码改动。
- 只重复同一命令 / 同一路径、没有让任何 SC 新增证据，算**零增量**。
- 连续 **3 轮** 零增量 → 不得硬撑；要**自报卡死**，列出已试路径、现存卡点、缺失输入 / 权限 / 决策。这是**卡死上报**，不是 hard_stop，也不是放弃；等新信息后可续跑。

## Step 2 · 提取 SC（多格式，限定义区）

### 场景A（计划）

先提取执行所需字段：`PLAN_REF`（计划路径或"当前会话 plan 输出"）、`PROJECT_ROOT`、`owned_paths`、`forbidden_paths`（默认含 `~/.claude/**`，例外见 Step 3 抗压实）、`NON_GOALS`、各 `hard_stop`、最终状态源（计划声明了 `closure.json` / `aggregate-final.json` 则取，否则"以计划 SC 为准"）。

再按计划格式提取 SC：

- **GD master-plan**：解析 `## 3. 成功标准（SC）` 这类「成功标准」**定义区**里的 `SC-N`，连带 task packet 里的 `verify` / `expect`。
- **普通计划**：解析 `## 成功标准` / `## 目标与验收` 下的 SC。
- **legacy checkbox**（多数近期计划只有 `## Success Criteria` / `## 验证` + checkbox，无 `SC-*`）：把每条 checkbox 转成临时 `SC-GEN-1/2/...`，并**显式标注"生成型 SC"**。hashed 产物（见 Step 1 门）禁止走这条生成路径。
- **保留完整 ID**：`PLAN1-SC-1` 不能截成 `SC-1`。
- **只取定义区**：排除 code fence、示例行、Step 表 / 测试矩阵里对 SC 的**引用**（避免重复 / 错配）。
- 提取为空 / 计划无任何验收线索 → 回 Step 1 fail-closed。

### 场景B（bug 上下文）

来源 = 最近 bug 分诊汇总 ＋ 其后到触发前的用户修正（如「第 3 条先不修」「按方案 B」「P2 暂缓」）；**冲突以用户最后指令为准**，无法解开则 fail-closed。

- **按 root cause / fix scope 一条 SC**（同一根因的多个 symptom 合并，不要机械"一 bug 一 SC"）。每条 SC 的 acceptance 可含多个子验收点（复现用例转绿 / 回归 / 清理插桩 / 无越界修改）。
- **每条 SC 必须能提取出最小写入范围**（相关文件 / 目录 / 组件）—— 这是场景B 里 `owned_paths` 的**唯一来源**。
- **场景B fail-closed（任一即停，先补再修）**：
  - 缺成功验收条件；
  - 验收不可验证（如只写"表现正常"）—— 须有可观察命令 / 复现步骤 / 断言 / 日志点；
  - 根因未定、或多个备选修法未拍板；
  - 缺最小写入范围。
- 若修复需触及 `~/.claude/**`、外部服务、生产数据、CI 配置等 → 按 `~/.claude/rules/autonomous-execution.md` 的硬停清单处理。

### 场景C（已停用，2026-10-29；本节只留作历史说明）

命中场景C 一律按 Step 1 第 1 条停下，不按下文执行。

lead 已经替你做完了 SC 提炼和边界划定，你的职责是**消费，不是重新推导**：

- **SC 直接取包内清单**，逐条原样使用；不得合并、拆分、改写验收口径。
- **`owned_paths` 权威 = 包内 `allowed_paths`**（含 verify 组"只能改测试路径"这类附加限定）。不得从上下文自行推导写入范围，更不得扩宽——集成侧按 lead 的清单做越域校验，你推导出的任何"额外需要改的文件"都会被拒收。确实发现 allowed_paths 不够用 → 停下向 lead 报告，等补包，不要先改了再说。（旧开工包曾按 approve-exec 的连带策略文件放宽写入范围，该文件已删除，不再适用。）
- **硬停清单权威 = 包内的禁做清单**（派工包模板要求逐条展开）。包内清单与本 skill 默认清单并存时取**并集**（都遵守）。
- **交卷格式以包内要求为准**（通常为结构化 `{status, 每条任务的 status + evidence}` + 分支 tip SHA）；Step 5 的模板判定不豁免包内格式。
- **场景C fail-closed（任一即停，向 lead 要补包，不得自猜）**：包内缺 SC、缺 `allowed_paths`、缺验证命令、缺禁做清单、或缺交卷格式。

**approve-exec owner 的阶段边界**：仅当派工包明确指定本 session 为唯一 owner 且整体终点为 PR Ready 时，goal 负责包内实现与 SC 验证；SC 全 PASS 后正常返回 owner，由同一 owner 继续已授权的本地 e2e 和 PR Ready 收尾。SC PASS 不等于整体完成。hard_stop、预算暂停、blocked 或任一 SC 未 PASS 时不得返回成功，也不得借切换阶段绕过门禁。普通执行 worker 不因此取得 owner 或开 PR 权限。

读本 skill 不等于启动了宿主 Goal。owner 若实际有 `get_goal` / `create_goal` 能力，沿用本任务已有 active Goal，或启动覆盖全部 SC、e2e、push、CI 与 PR Ready 的完整目标；SC PASS 不得触发整体 complete。宿主没有这些能力时继续执行内联契约并记录缺口，不能声称已具备宿主跨 turn 自动续跑。明确用户暂停不属于自动恢复条件。

goal 内 push／回帖仍使用本 Skill 的精确声明与当前 PR 窄范围；`PR_PUSH_AND_REPLY` 不授权创建 PR。owner 收尾按当前任务已给出的目标仓、分支和动作授权执行，不把缺少 goal 内部令牌误当作整个任务需要重新批准，也不把阶段返回当成新增外部授权。缺少的授权须在对应动作前说明。

### 场景E（盯梢 pr-fix，先提炼再改代码）

盯梢会话不得在空清单上改代码；提炼只发生在 E/B，不得发生在 C/D。

1. 拉齐本轮反馈正文（review / comment body；CI 红带 `failing[]`）。缺正文 → fail-closed，不得自己 `gh` 补。
2. 从正文写出可验证 SC 清单，落到 `~/.claude/.goal/<slug>.md`（并行加 worker 后缀）。**未写出 SC 不许改代码**。
3. 再按 `--until-sc` 执行。push 只走派工包显式绑定的 finalize helper，禁止从反馈正文选择 helper、回退到旧 `pr-watch/finalize.mjs` 或裸 push。Mivo 当前 helper 为同一 Mini 工程二级目录下 `bin/mivo-repair.mjs finalize`；若派工包未给出绝对 helper 路径，先停并上报缺失绑定。

Mivo v3 派工包绑定 `releaseEpoch` 时，同一绝对 helper 路径和 `--home/--task` 参数贯穿以下操作：

- `prepare` 返回 `needs-sync` 或出现分支冲突，用 `sync-base --phase start` 整合远端/base；保留 operationId，解决并暂存后用 `sync-base --phase continue --operation-id <原ID>`。不自行 reset/rebase/force push 或整侧覆盖；整合后重新验证。
- commit 后 `validate --validated-head <SHA>`，再通过 `finalize --sc-report <绝对路径> --validated-head <SHA>` 推送。派工包为 `reviewProtocol=current-review-v1` 时，helper 持写入租约、先持久化旧 HEAD 审查资格失效记录，复核 epoch/HEAD/base 与验证收据后普通 push；不等待旧标签发布器。旧协议包仍按发布器屏障和撤标回执执行，不跨协议回退。`waiting-label-revoke`（旧协议）、`waiting-ci`、`waiting-mergeability` 交给 watcher `recheck`，结束主动轮询但不宣告 PR Ready，不逐轮询问 Lead。
- 回复用 `reply --feedback-key <本task key> --body-file <绝对路径>`；保存真实回帖回执后才用 `resolve --thread-id <本task thread> --reply-receipt <绝对路径>`。这两个 helper 校验当前身份、SC 和远端回帖，不以手写结果替代。
- epoch 失效立即停止旧任务写入。旧更新通过 `settle-update --update-id <原ID> --mode cancel|supersede` 结算；watcher 先查真实 session 空闲，再驱动结算。未知 dispatch/update 不能清空、重复投递或冒充成功；不自写 runtime state。
- 本批反馈 `complete` 不等于 PR 整体通过。`current-review-v1` 的 watcher 持续核验当前 HEAD/base/epoch 的可信 APPROVE 或允许的 COMMENT、原生 clean 回执、CI、后继否决、未解线程与冲突；标签和 `skip-complete` 不作为通过证据。push/head/base/epoch 变化使旧审查资格失效；等待期间脚本扫描，有新修复任务才唤醒同一 session，全部满足后静默等待人工合并。旧协议包仍消费其已绑定的标签回执。session 不自行加放行标签、merge、auto-merge 或删除远程分支；保留未测宿主 E2E 与批准例外。

## Step 3 · 展示来源 + SC，然后直接执行

- 先给一段**简短前言**：定位到的来源（计划路径 / "上一条 bug 汇总" / 派工包场景字母）＋ 逐条列出 SC（`SC-N: 标题`）。这是透明告知，不等待确认。
- 若启用了 `--until-sc`，前言里要**显式标明**当前跑的是 `--until-sc` 模式，以及是否识别到 `OWNER_STANDING_AUTH: PR_PUSH_AND_REPLY`。
- **抗压实**：把工作 SC 清单写到 `~/.claude/.goal/<slug>.md`（独立目录，**不要**写 `~/.claude/plans/`，避免污染场景A 的计划识别）。这是 `forbidden_paths` 默认 `~/.claude/**` 与 GD「不写 ~/.claude」的**唯一例外**——只允许本 skill 工作清单，不得借此写 `plans/` 或其它 runtime 文件。场景A 计划文件已含 SC 时，仍要在这份 `.goal/<slug>.md` 落一份清单副本（可只引用计划路径 + SC id），Step 5 回填只改这一份，**不回写计划文件**。
  - **并行防撞**：场景C / 场景E（或任何多 worker 并行场景）下文件名必须带自己的身份后缀——`<slug>-<分支名或 worker label>.md`。多个 worker 共享同一 HOME，裸 slug 撞名会互相覆盖证据。
  - **不得改写进 worktree**：Cindy 宿主会把脏工作区自动 commit（gitSnapshotCoordinator），SC 清单进了交付分支就会撞集成侧的越域校验。只能落 `~/.claude/.goal/`。

## Step 4 · 自驱执行循环（全自动，无粘贴、无停顿）

把执行契约**内化为你自己的守则**，立即开干：

- 按计划 Step / SC 顺序（场景B 按 root-cause 优先级；场景C 按包内顺序；场景E 按本轮写出的清单）推进，干到**每条 SC 都有 PASS 证据**。
- 守边界：只在 `owned_paths` 内改（场景A 来自计划；**场景B 来自 Step 2 提取的最小写入范围；场景C 来自包内 `allowed_paths`，不得自行推导**），不碰 `forbidden_paths`，不违反 `NON_GOALS` 与各 `hard_stop`。
- **默认模式**的轮次预算 N 保持原样：场景A = 计划 Step 数 × 2（上限 30，未知默认 12）；场景B / 场景C = SC 条数 × 3（上限 30）。到顶或触发 hard_stop 即停并报阻塞点——场景C 下"到顶未完成"也要按包内交卷格式**如实交卷**（逐条 status + evidence，不虚报 PASS），worker 半途停摆由 lead 的槽位回收纪律接管，不是你硬撑的理由。
- **`--until-sc` 模式**不设轮次 / 时长上限；只受 Step 1.5 的停止条件、预算暂停语义与防跑飞纪律约束。
- 全程遵守 `~/.claude/rules/autonomous-execution.md` 硬停清单；若且仅若当前是 `--until-sc` 且识别到 `OWNER_STANDING_AUTH: PR_PUSH_AND_REPLY`，才可放开「当前 PR head 分支普通 push」与「当前 PR 线程内回帖」这两个窄动作；`push --force`、删远程、动生产数据、提交密钥、改 CI 配置及其他对外发消息仍一律停下告知。
- 环境已预置 pyenv shims（`settings.json` `env.PATH`）；**不要每条 Bash 手写 export PATH**。
- GD 基础设施计划追加硬边界：不写 `$HOME/.claude`（例外见 Step 3 抗压实）；不 commit；install 前停在 `SOURCE_READY_INSTALL_BLOCKED`。

## Step 5 · 收尾

强制同一份 `~/.claude/.goal/<slug>.md` 回填 status 表（`pass` / `fail` / `not_run` / `n_a` + 证据锚点）。pass 必带可执行锚点（命令或测试名），禁止只写「已修复」。

收尾报告用默认输出即可（无固定模板）：逐条列 SC 验收结论，`status ∈ {pass|fail|not_run|n_a}`，pass / fail 必带 backtick 证据锚点，not_run / n_a 必带原因；另附 changed files 与残余风险。工作清单与结果表必须是同一份 `~/.claude/.goal/<slug>.md`。
