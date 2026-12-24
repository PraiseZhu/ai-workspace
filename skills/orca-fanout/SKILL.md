---
name: orca-fanout
description: Orca 多 worker 派工约定 — 模型路由入口 + 并行分组算法 + 派工包模板 + 汇收纪律。被 ~/.claude/rules/orca-model-routing.md 引用，任何 create_worker 派工时自动适用。
---

# Orca 派工约定

所有 PR 总单走 `praise-decide`，依次用 Opus 5.6 high、Neon xhigh、谷歌订阅 Opus 5.5 high。Neon 和谷歌订阅 Opus 5.5 主控只派 `praise-write-logic`，失败等 Opus 5.6。Opus 5.6 按类型派，逻辑单确实派不出去才用 `--logic-failed yes` 改派 `praise-write-ui`。

## 能力边界（先读这条）

**本文件主体是 policy，不是完整 implementation。** 它讲"该怎么分组、该守什么不变量"，但**不提供**确定性编排器。

例外（2026-08-05 起有机器闸门的部分）：**worktree 分配台账与回收**已脚本化——`scripts/worktree-ledger.mjs`（台账校验/派工包渲染/状态机）与 `scripts/worktree-reclaim.mjs`（确定性 worktree-only 回收器），见「Worktree 台账与回收（机器契约）」节。除此之外的分组/集成/复验仍无机器兜底。

源仓 `pr-autopilot` 的安全保证来自脚本（见下节）；本文件描述的其余同类约束**没有机器闸门兜底，全靠 lead 自觉执行**。因此：

- 高风险并行修复（改生产代码、多组互相可能踩踏）→ 不要只靠本文件手工编排：按目标仓流程拆成独立 PR 与独立 worktree，用户明确选择时走 `approve-exec`。submit-pr 脚本编排链已归档（`archive/projects/pr-autopilot/`），不调用、不恢复
- 本文件适用于低风险宽任务（只读审计、独立文档、彼此无耦合的产出）
- 任何情况下都**不得声称**手工编排达到了源仓的保证等级

### 用户点名执行渠道时（2026-10-26）

用户说「你直接执行 / 不发 worker」时，lead 立即按「汇收」的归档规则处理本任务在途的 Orca Worker。之后同类工作由 lead 自己做，本会话不再派 Worker。只有用户再次点名「派 worker / 派 sub」才恢复委派，且只派点名的那一件。用户点名「派 sub」时用 native subagent，不开 Orca Worker。

按 issue 推进（用户说「推进 / 开始并行 / 执行这些 issue / 发 session」）不走本 skill：一个 issue 开一个独立 Cindy 会话，按 `open-issue` skill §6 执行（2026-10-28 用户定）。让已在运行的 Worker 做完。lead 复验通过后，按「汇收」的归档规则处理。

## 模型路由

按任务选 `model_group`。派工前用 `list_available_models({ device: "local" })` 核对当前宿主的 `model_groups`，模型和备选由 Cindy 管理。

| 任务 | 智能路由 |
|---|---|
| 开发 Worker，界面或混合 | `praise-write-ui` |
| 开发 Worker，逻辑 | `praise-write-logic` |
| 小改动，界面或混合 / 逻辑 | `praise-small-ui` / `praise-small-logic`；只用于不走批准执行的临时小改 Worker 和定时任务（例如对账任务的修复员）。批准执行的执行会话按执行类型用写档（`praise-write-ui` / `praise-write-logic`），不按改动大小降到小档 |
| 审查 / 高风险审查 | `praise-review` / `praise-review-deep` |
| 端到端验证 / 电脑操控手测 | `praise-e2e` / `praise-handtest` |

先调用 `start_team({ worker_permission_mode: "bypassPermissions" })` 并确认返回仍是该权限模式。然后在 `create_worker` 或 `create_workers` 传所选 `model_group`。**Worker 归入项目（2026-12-08 用户定，双场景实测通过）**：建 Worker 时（无论同电脑还是跨电脑 `execution_device_id`，也无论 lead 自己是否在项目里），一律显式传 `working_dir` 为目标仓在 Worker 所在电脑上已登记、未隐藏的 Cindy 项目目录（或该项目目录内的 worktree；先在该电脑用 `list_projects` 查，没有或 `hidden: true` 先 `create_project`），不得省略 `working_dir` 导致跨电脑或对话态 lead 建出的 Worker 落到「对话」（`workspaceKind="dialogue"`）。需要独立本机工作树时，传 `working_dir`（主仓项目目录）加 `new_worktree` 或传项目内绝对 worktree 路径。跨机任务按宿主支持的接口和共用设备分工处理。

给 PR 派审查员和测试员不用常用团队（`saved_team_id`），逐个用 `create_worker` / `create_workers` 显式传 `model_group`。原因有三条：模板只创建成员、不带首条任务，还要再调一次才开工；追加时把模板成员全部当新成员，不和现有成员比对，重复调用会多出重复成员；本机路由检查只看显式参数，只传 `saved_team_id` 时挡不到错路由。

### 路由强制核对、唯一例外与每日自查

- **只认智能路由**：写代码、审查、测试、主控、视频制作与验片都只传规定的 `model_group`，禁止写死 `model` / `agent` / `provider_id` / `effort`。审查与测试登记（`skills/pr-merge/scripts/local-review-check.mjs`）和执行会话认领（`skills/approve-exec/scripts/batch.mjs claim`）均以宿主派工记录为准，查不到记录按没走路由处理；中途由路由自动换来源的正常放行。
- **两种允许的派法（算走了路由，不算例外）**：
  1. 逻辑单派不出去，按 `skills/build-accept/scripts/start.mjs` 或 `batch.mjs brief --logic-failed yes` 的回退输出改走 `praise-write-ui`（认领时带 `--logic-failed yes`）。
  2. 目标电脑没有这条路由（例如 Windows 测试机没有 `praise-handtest`），按 `claude/rules-lib/orca-model-routing-detail.md` 第 6 条显式传该路由候选里的型号。登记与自查都会核对三样：型号在该路由候选里、目标电脑确实没有这条路由、派发说明单独成行写明 `跨机缺路由：<目标机别名> 无 <路由 id>`（目标机与路由须与本次派工一致）；缺任一样直接拒绝。自查时单独列出，不算漏网。
- **唯一例外**：用户当次点名了型号。登记与认领时必须同时传 `--user-override-quote <用户原话>` 和 `--user-override-at <时间>`（缺任一项拒绝），脚本会把原话与时间写入登记证据。
- **只读自查命令**（近 24 小时没走路由的派工；无漏网时输出为空；跨机回退单列不计入漏网）：
  ```sh
  node skills/orca-fanout/scripts/route-audit.mjs
  node skills/orca-fanout/scripts/route-audit.mjs --hours 24 --remote m3max --json
  ```
  每日自动自查挂在 `skills/build-accept/scripts/context-watch.mjs`（每日首个空闲巡检自动跑一次，无漏网静默，有漏网才提醒 BUILD），不新建定时任务。

遇到能力缺口、指定路由失败或用户点名模型时，读 `references/routing-detail.md`。需要按 issue 分类或推进独立执行会话时，读 `references/task-kinds.md`。路由定义见 `PraiseZhu/ai-workspace` 的 `sync/model-groups.routes.json`，调度流程遵循 `~/.claude/rules/orca-model-routing.md`。

---

## 来源与保证等级（如实声明，勿升级）

**源**：submit-pr Phase 2c，该 skill 已归档（`archive/projects/pr-autopilot/skills/submit-pr/SKILL.md`），只作下表约束的出处，不调用、不恢复，也不再随源同步。任何"submit-pr 会自动 ready/合并"的描述都不适用。

**源仓脚本的必需入参（逐个列，不要笼统说"都要共识产物"）**：

| 脚本 | 必需入参 |
|---|---|
| `fix-plan.mjs` | `--artifact consensus.json` + `--manifest sc-manifest.json`（capacity 从 `config/orchestration.json` 读，不接受 CLI 自报） |
| `fix-run.mjs init` | `--plan` + `--sc-manifest` + `--source-artifact` + run/repo/branch 参数 |
| `fix-dispatch-gate.mjs` | `--plan` + `--record dispatch-record.json` |

**为什么不能原样复用**：通用扇出任务没有有效的 `artifact → plan → run/dispatch` 可信产物链（那条链起点是三席共识 + schema v2 的 `anchor_paths`）。**不是每个脚本都缺这两个文件才不可调用，而是整条 T1 编排链的起点不存在。**

### 两类约束必须分开看

| 类别 | 内容 | 源仓保证 | 本 skill 保证 |
|---|---|---|---|
| **A · 从 Phase 2c 直接移植** | 第 1、2、4、5、6 节，及汇收的逐波复验 | 脚本强制，**T1**（防疏忽/防漂移） | 仅约定，人工执行 |
| **B · 本 skill 自加** | 第 3 节的生成物依赖、契约依赖、共享非文件资源三类 | **不存在**——Phase 2c 未涉及，三个脚本也不检查 | 仅约定，人工排查 |

第 3 节里唯一属于 A 类的是 `kind=verify` 进末波（源仓已机器化）。**B 类三项从未在任何地方被机器强制过**，不得挂在"提炼自 Phase 2c"名下。

---

## 分组算法（顺序不能颠倒）

### 第 1 步 · 先划依赖波次

按下节"隐藏依赖"排查，把有先后关系的任务分到不同波。**波与波之间串行**，后波的 base = 前波集成结果。

### 第 2 步 · 每波内部建冲突图，取连通分量

- 节点 = 该波内的任务
- 边 = 两任务的**精确写入路径**有交集
- 分组 = 图的 **connected components**（连通分量）

**必须取传递闭包，不是两两判断**：A∩B≠∅、B∩C≠∅、A∩C=∅ 时，A/B/C **三者同属一组**。只看两两关系会把 A 和 C 拆开并行，然后在集成时撞车。

| 关系 | 处理 |
|---|---|
| 同一连通分量内 | **串行**，单 worker 承担整组 |
| 不同连通分量之间 | **并行**，不许合并 |

"不相交即并行"只在**同一波内**成立——跨波的任务即使路径不相交也必须按波序执行。

lead 按上述算法机械执行，**不得凭"感觉耦合"合组、也不得为省事拆组**。文件域判不出来 → 停下来问，不要先派了再说。

---

## 1. 分组依据：精确写入路径，不是"影响范围"

按每个任务**实际会写入的精确文件路径**（POSIX、非目录、去重）。

**"影响范围"另记，不进冲突图。** 把影响面当锚点广列会制造**假冲突**，把本可并行的任务串行化——源仓实测过的退化，不是理论风险。

两个上限（数值取自 `pr-autopilot/config/orchestration.json`，**源语义如下，通用场景按同一精神把握**）：

| 上限 | 源语义（勿失真） | 触发后怎么办 |
|---|---|---|
| **20** | 源仓是**单条 finding** 的 `anchor_paths` 数量上限 | 先拆任务，别硬派 |
| **> 50% 且绝对数 ≥ 3** | 源仓由脚本对 **fix 池与 verify 池分别计算**（`hubViolations(items, share, label)`），不是笼统对全部任务算 | 见下 |

hub 路径超限时的处理**分两种，别搞混**：

- 该路径**任务确实要写** → **拆任务**。不得为绕过 hub 门把真实写入路径挪进"影响范围"，那是掺假
- 该路径**其实不写**（误当锚点广列了） → 移进"影响范围"

---

## 2. 隐藏依赖排查（第 1 步划波的依据）

文件域不相交只是**必要条件，不是充分条件**。以下四类**写不同文件但仍须分波**：

| 隐藏依赖 | 典型例子 | 类别 |
|---|---|---|
| **验证依赖** | 测试 / 校验任务要看上游产物 → 必须进**最后一波** | **A**（源仓已机器化：`kind=verify` 自动进末波，base = 前波集成 tip） |
| **生成物依赖** | 改生成源 vs 改生成结果 | **B**（本 skill 自加，人工排查） |
| **契约依赖** | 改 schema / migration vs 改它的消费者 | **B**（同上） |
| **共享非文件资源** | 同一限额 API、同一端口、同一 DB、同一分支 | **B**（同上） |

B 类三项没有任何机器闸门，是本文件**主要的人工判断点之一**（不是唯一薄弱点——见「能力边界」，无脚本时集成与状态推进同样容易出错）。

---

## 3. 隔离与提交：每组一个 worktree，worker 在自己 worktree 内 commit

**和直觉相反，注意**：不是"禁止 worker commit"，而是**每组分配独立 worktree，worker 在自己那间里正常 commit**。

- 每组一个隔离 worktree；base = wave0 取源 candidate、waveK 取**上一波集成结果**
- worker 在自己 worktree 内 commit，交出该分支 **tip SHA**
- 集成时校验 `实际改动 ⊆ 该组 allowed_paths`，**越域在集成时被拒**（源仓对**所有组**强制）
- 一个 worker 一个可辨识身份：**同一会话不得兼两组冒充并行**

### Worktree 台账与回收（机器契约，2026-08-05 起强制）

worktree 的分配与回收不再靠自觉，走本目录两个脚本：

**持久根（分配位置硬规则）**：
- 一律 `<主仓>/.worktrees/<name>`（审查隔离树用 `<主仓>/.worktrees/review-pr/pr-<N>`，试验树用 `<主仓>/.worktrees/test/<name>`）
- **禁止** `/tmp`、`/private/tmp`（重启丢目录，2026-08-05 盘点实测 50+ 悬空注册就是这么来的）、`projects/<仓>-worktrees/` 等仓外平级根、`.claude/worktrees/`、`.cindy-worktrees/`（后者是 Cindy 会话树）
- 台账 `allowed_root` 必须等于主仓内 `.worktrees`（在源树内但必须被 gitignore；validator 认这一形态）
- 台账文件放 `~/.claude/.orca/worktree-ledger/<workflow_id>.json`（不进仓，防 gitSnapshotCoordinator 卷走）

**生命周期状态机**（`worktree-ledger.mjs set-state` 强制合法跳转）：
- lifecycle：`allocated → dispatched → collected → archived`
- reclaim：`none → pending → reclaimable → reclaimed | refused`（refused 可人工核后回 reclaimable）
- **worker archive 只把分配记为 `pending`（reclaim_pending），不删树**；只有 `collected_tip` 绑定 + `integrated=true` + `wave_validate=PASS` 三前置齐了才能置 `reclaimable`（validator 硬拦不齐的置位）

**派工包**：由 `worktree-ledger.mjs render <ledger> <allocation_id>` 从台账生成（身份字段一律台账派生，worker 不得自报）；手写包必须过 `check-packet` 身份一致性校验。

**回收**：`worktree-reclaim.mjs --ledger <path> --all`——身份全绑定（realpath/porcelain 整行匹配/commonDir/branch/HEAD==collected_tip）+ 干净度（clean、零 untracked、未 locked、无 keep 哨兵）+ TOCTOU 末刻重验，全过才执行**无 --force 的 `git worktree remove`**。永不删分支/远端、永不 prune、remove 失败不升级 force 只登记 refused。幂等（二跑 already_reclaimed）；路径复用拒绝。轮末 `report` 出分区对账（派出数必须被 active/pending/reclaimable/reclaimed/refused 互斥全分区，缺项不得收工）。

**残余（如实声明）**：宿主的 `archive_worker`/`end_team` 没有机器 hook 能强制走本台账——lead 忘记登记的分配、绕过本 skill 手工建的 worktree，靠每日巡检（repo:worktrees / T9 定时任务）兜底发现，不宣称"所有入口自动"。

### verify 组的双重限制（别漏第二条）

| 限制 | 源依据 |
|---|---|
| verify 组的**锚点路径**必须都是测试文件 | `fix-plan.mjs`：非测试路径 → plan degraded（防用 verify 位藏实改） |
| verify 组的**实际改动**也必须都是测试文件 | `fix-run.mjs`：`verify 组改了非测试文件` → 集成报错 |

只做"进末波"不够——verify 位若能改生产代码，末波就成了绕过审查的后门。

---

## 4. 集成：每波一个 squash，重叠即废弃重跑

- **无重叠** → 本波 merge 出最终树后打成**单个 squash commit**（**每波一个**）。各组的中间 commit 永不进最终祖先——"中间 commit 藏东西、后面再恢复"的洗历史手法从构造上无处容身
- **有重叠** → fail-closed，**废弃并行产物、串行重派**：
  - 每组在**递进的新 base** 上**真实重跑**，**不是 cherry-pick 搬旧产物**
  - 串行重派**每轮各自产生一个递进 squash**，不是最后合并成一个
- 集成完成后**不得私补 commit**（源仓用 DAG lineage 校验硬拦；本 skill 靠自觉，同样禁止）

---

## 5. 并行度与批次

- 上限 **8** 个并行 worker（Orca 单 workflow 硬上限）
- 该并行必须并行、**拉满 8 个也行**；该串行必须串行
- 批次**按波计算且必须满载**：**每波内** 批数 == `ceil(该波组数 / 8)`，非末批必须装满。**把 N 组拆成 N 个单元素批 = 变相串行，禁止**
- 退化成单 worker 串行，只允许在「该波只有一组」或「已确认存在隐藏依赖」时。「10 条任务一个 worker 吃完」必须先说出不可并行的理由

---

## 派工包模板（每个 worker 的 initial_task 必含，缺一即不自包含）

**前提**：codex worker **不保证**注入 `~/.claude/rules/` 的全局规则。凡硬约束必须**内联展开**，不能只写规则文件名。

| 必含项 | 说明 |
|---|---|
| 本组任务子集 | 只给这一组的，不给全量 |
| **精确工作路径** | 该组自己的 worktree 绝对路径。lead 看到的绝对路径可能被远程会话映射过（如 `/home/box/...` 沙盒路径），worker 那台机器上不一定存在。worktree 内的文件（报告、方案、产物）一律写成相对 `working_dir` 的相对路径（如 `_tmp/implement-1.md`），并注明「若绝对路径不存在，按 `pwd -P` 下的同名相对路径读写」；lead 读回报时同样按相对路径映射 |
| **base / 分支** | 由 lead 派生后告知，**不接受 worker 自报** |
| `allowed_paths` | 允许触碰的精确文件路径清单，越域即失败；verify 组额外限定只能改测试路径 |
| 完成标准 | 每条要有可验证的 PASS 证据，不接受"我做完了" |
| 审查类的完成标准（reviewer） | 改动里凡是写磁盘或对外发送的函数，逐个系统调用各注入一次失败（打开、设权限、写入、落盘、关闭、改名、删除、网络请求），一轮列全所有成立的问题再交卷。2026-11-10 复盘：PR #238 同一个写临时文件的函数复审 4 轮，每轮只多挖出一个失败路径。每条 P0–P2 写出从真实入口到出错点的调用路径，以及触发它需要的环境（哪台机器、什么输入、什么配置）；写不出来就标「待核实」，不报成 P0–P2。2026-12-07 复盘：原技能仓 PR #115 第一轮 5 条 P2 有 2 条在实际调用路径上走不到 |
| 审查类必须加载 review-pr（reviewer） | 包里写明：开工先读 `~/AI-Agent/Claude/capabilities/source/skills/claude-active/review-pr/SKILL.md`，按它的审查流程和分级审当前 head；**只审查、只把结果回给 lead**，不发评论、不 Approve、不合并、不代修、不 resolve 讨论（这个 skill 默认审过就合并，Worker 里必须关掉）。按风险使用 `praise-review` 或 `praise-review-deep` |
| 验证命令 | 该组自己的定向验证怎么跑 |
| 交卷格式 | 结构化：`{status, 每条任务的 status + evidence}`。缺结构、或任一条不 PASS → 一律视为未完成 |
| **交接物 = 分支 tip SHA（40 位十六进制）** | **只接受在自己 worktree 内 commit 后的 tip SHA。不接受 patch——lead 不代应用 patch**（那是已废弃的旧路径，会绕过归属与越域校验） |
| **防中断约定（展开写）** | 2026-11-13 复盘：同一轮审查／e2e 被中断 4 次才交卷。逐条写进包里：① shell 多是 zsh，不用 `status`、`path`、`prompt` 等只读或特殊变量名当变量；② 长输出一律写进工作树里的日志文件，只看结尾或 grep；③ 常规单条命令控制在 280 秒内（⑧ 除外），长等待每 30 秒打印一行进度；④ 不用只有文字的回复报中间进度，一直干到出结论；⑤ 门禁命令只回一行（命令、通过/失败、日志路径，失败附一行关键错误）；⑥ `send_to_lead` 报 `NOT_LEAD_ASSIGNED_TURN` 时直接把结论作为最终回复输出，系统会自动转给 lead；⑦ 每条测试和脚本命令都加 `timeout`（默认 300 秒），超时就停掉自己启动的进程，把这一项记为「本机未跑成」并写原因，接着做下一项（2026-11-16 复盘：一个卡住的测试让审查 Worker 空转 46 分钟）；⑧ 例外（不受 ③⑦ 的 280 / 300 秒限制）：跨机测试等已知长命令放前台跑，超时按实际耗时给足但不超过工具前台上限，不要放后台再结束本轮——后台任务会在本轮结束后被丢掉，worker 只能交回「还在跑」的半成品 |
| 实机手测类（tester） | 派工前先读 `references/handtest-mac.md`，把 Worker 做不到的项拆出来列成人工项，不派给 Worker。包里写明：装包由目标测试机上的主会话（本机测时即 lead）做（Worker 调 `ghost_forge_install` 会被系统拒，用户在主会话里的同意传不到 Worker），Worker 只打包、报 dist 路径；写上付费次数上限。2026-11-15 复盘：两轮手测因此多卡了 2 次 |
| **禁做动作（展开写）** | 硬停清单逐条列出，**不得只写 `autonomous-execution.md` 这个文件名** |

---

## 汇收（lead 职责）

### 逐波状态推进（顺序固定，不许跳步）

```
allocate（分配本波 worktree，base 由前波集成结果派生）
  → dispatch（一次开出本波全部组，记派发台账）
  → collect tips（收各组分支 tip SHA）
  → integrate（归属校验 → 越域校验 → 实改交集检测 → 无重叠则 squash；有重叠转串行重派）
  → validate（本波任务集 exact 全覆盖复验，lead 自己跑，不信 worker 自报）
  → 通过后才进下一波
```

**每波复验是进入下一波的门，中央那次全量 tsc/lint/test 不能替代它**——跳过逐波复验会让错误累积到后波才暴露，届时已无法定位是哪一波引入的。

### 其余纪律

- **计数对账**：交卷数 vs 派出数，缺了显式报，**不许在半份结果上宣布完成**
- **组数对账**：每组恰一条派发记录、worker 身份互异——派少了等于偷偷串行
- 全波跑完 → lead 中央跑一次全量 tsc / lint / test → 得到最终 candidate
- **归档 worker**。worker 交卷且 lead 复验通过后，lead 立即调用 `archive_worker`。lead 判定 worker 不再需要时也立即归档。两种情况都保留置顶的 worker。本任务的 worker 全部做完后，确认团队中剩余的 worker 均可归档，再调用 `end_team` 结束团队。**跨电脑 Worker 收尾补归档（2026-12-08 实测）**：带 `execution_device_id` 的跨电脑 Worker 做完 `archive_worker` / `end_team` 后，远端电脑上的会话仍可能保持 `active`；收工时须在 Worker 所在电脑上用 `list_sessions({ device: execution_device_id })` 查出完整 `<execution_device_id>::<远端会话 id>`，调 `archive_sessions` 归档，再回读确认 `status="archived"`。漏归档的 worker 由扫地僧兜底。对于没有 PR 的 worker，扫地僧在以下任一情况按归档规则处理：lead 已归档；worker 最后一条回复的末行是【已收尾】且空闲满 10 分钟；lead 与 worker 均空闲满 2 小时。
- **收尾回收**：只从**分配台账**枚举，经 `scripts/worktree-reclaim.mjs` 执行（身份绑定+TOCTOU+worktree-only，见「Worktree 台账与回收」节），不凭手传路径、不手工裸删;分支回收是独立动作（cleanup-branch guard 裁决），reclaimer 永不删分支
- 多 worker 台账：label / role / 模型 `(model/effort)` / 任务一句话
- 另一台 Mac 上的 worker（`execution_device_id` 不是本机）按轮新建：上一轮完成后它的会话会被回收，`send_to_worker` 返回 `NOT_FOUND`（2026-11-15～16 连续 4 次）。下一轮直接 `create_workers`，label 带 PR 号和轮次（如 `review-2451b`），且每次都显式传 `working_dir` 为目标仓在 `execution_device_id` 那台电脑上已登记的项目目录（先用 `list_projects({ device: execution_device_id })` 查），避免落到「对话」。同一轮里 worker 中途报错，用 `send_to_worker` 发给原 session 续做，它的工作目录还在。
