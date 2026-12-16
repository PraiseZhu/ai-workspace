# Codex 专属规则

本文件只写 Codex 与 Claude 不同的地方。`sync/build-codex-agents.mjs` 把它和共用规则（`global-rules/CLAUDE.md`、`claude/rules/*.md`）拼成 `global-rules/codex-AGENTS.md`，装到 `~/.codex/AGENTS.md`。共用规则已经整份拼在后面，这里不重写；改完本文件或共用规则后运行 `node sync/build-codex-agents.mjs --write`。

## 与 Claude 的关系

Claude 与 Codex 是平级、可独立完成任务的入口，CLAUDE.md 不是 AGENTS.md 的兼容壳。共同习惯保持一致，工具按各自宿主适配；业务源码和项目事实共用 `~/AI-Agent/Claude/projects/` 的目标仓，治理产物留在 `~/AI-Agent/Codex/`，不迁移源码或创建 `Codex/projects`。项目规则只在自身范围细化通用要求，不突破平台指令、运行根保护或明确批准门。

共用规则里写给 Claude 的工具名、模型档和 hook（如 `mcp__cindy__ghost_call`、Skill 工具、Agent 工具的 haiku/sonnet/opus 档、Stop hook）在 Codex 按当前 MCP 清单里的同名能力执行；Codex 没有 Stop hook，「说人话」「结论先行」靠自己执行。本文件与共用规则冲突时，以本文件为准。

## 隐藏运行根

适用目录：`/Users/praise/.codex`

## 目录角色

`/Users/praise/.codex` 是 Codex 的隐藏运行根，不是普通项目仓库。

这里可能包含认证、配置、数据库、会话、历史会话、插件、技能、缓存、日志、记忆、自动化、shell 快照和应用状态。

默认姿态：先只读检查。未经用户明确批准，不整理、不压缩、不移动、不删除、不重写、不归档运行态文件。

## 工作根边界

不要混淆两个目录：

- `/Users/praise/.codex`：Codex 隐藏运行根。
- `/Users/praise/AI-Agent/Codex`：Codex 计划、审查、治理工作区。

治理计划、报告、脚本、审查记录默认写到 `/Users/praise/AI-Agent/Codex`，不要写进 `/Users/praise/.codex`。

允许写入 `/Users/praise/.codex` 的例外只有：

- 本规则文件：`AGENTS.md`
- Codex 正常运行时自己产生的文件
- 用户明确批准的一次性诊断或迁移产物

## 文件放置规则

不要把 `/Users/praise/.codex` 当作人工产物目录。除非用户明确批准，agent 产生的新文件必须放到对应外部位置。

默认放置规则：

| 文件类型 | 放置位置 | 说明 |
|----------|----------|------|
| 计划、执行方案、任务包 | `/Users/praise/AI-Agent/Codex/plans/` | 使用 `YYYY-MM-DD-topic.md` 命名。 |
| 审查、验收、最终验证记录 | `/Users/praise/AI-Agent/Codex/reviews/` | 记录结论、证据、残余风险。 |
| 稳定规则、决策、背景材料 | `/Users/praise/AI-Agent/Codex/references/` | 适合长期复用的非运行态知识。 |
| 会话交接、历史上下文 | `/Users/praise/AI-Agent/Codex/history/` | 不复制 raw session 正文，除非用户明确要求。 |
| 治理记录、manifest 摘要、归档说明 | `/Users/praise/AI-Agent/Codex/archive/` | 只放 metadata 和说明，不放 raw 私密载荷。 |
| AI infra 脚本、报告、模板 | `/Users/praise/AI-Agent/Codex/ai-infra/` | 不放 live secret 或运行数据库。 |
| raw 会话冷归档、私密压缩包 | `/Users/praise/.codex-cold-archive/` | 权限默认 `700`，文件权限默认 `600`，不得提交或同步到普通工作区。 |
| 临时 scratch 文件 | 目标仓 `_tmp/`；不写 `/tmp`（与共用规则一致） | 用完清理；不得把敏感正文留在临时文件。 |

不得放置：

- 不要在 `/Users/praise/.codex` 顶层新建人工报告、草稿、脚本、备份、导出文件。
- 不要把 raw `.jsonl`、会话正文、日志正文、密钥、数据库副本放进 `/Users/praise/AI-Agent/Codex`。
- 不要把冷归档压缩包放进普通控制工作区，除非该目录已有明确 ignore 规则和用户授权。
- 不要创建 `backup/`、`old/`、`new/`、`tmp/`、`cleanup/` 等含义不清的临时目录。

如果某个产物不符合上表，先停下说明：文件内容类型、敏感性、建议位置、是否需要用户批准。

## 规则文件唯一性

唯一规范文件名是 `/Users/praise/.codex/AGENTS.md`。

不要创建、改写或依赖这些大小写变体：

- `agent.md`
- `agents.md`
- `Agent.md`
- `AGENT.md`

修改规则文件前，先检查是否存在大小写变体；如发现冲突，停止并让用户确认。

## 硬安全边界

不要读取或打印 `auth.json`、token、credential 或其他疑似密钥文件的内容。

密钥不得提交到任何仓库，用户同意也不行。

未经用户明确批准，不修改：

- `auth.json`
- `config.toml`
- `*.sqlite`
- `*.sqlite-wal`
- `*.sqlite-shm`
- `sessions/`
- `archived_sessions/`
- `plugins/`
- `skills/`
- `cache/`
- `log/`
- `memories/`
- `automations/`
- `history.jsonl`
- `session_index.jsonl`
- `state*`

遇到未知文件、iCloud 冲突副本、疑似密钥、运行态数据库、应用托管目录时，停止自动处理，转为人工确认。

## 内容隐私边界

`sessions/`、`archived_sessions/`、`history.jsonl`、`session_index.jsonl`、`log/` 默认只做 metadata 审计。

允许记录：

- 路径
- 大小
- mtime
- 数量
- 扩展名
- hash

不默认读取、摘录、复制、总结 raw conversation/log content。

只有在用户明确要求排查某个会话或日志时，才读取指定文件的指定范围。

治理报告不得包含密钥、完整会话、长日志原文或无关用户输入。

## Codex 执行习惯

1. **工具按当前入口适配**：先 `command -v rg`，有就用 `rg`、`rg --files`（Pro 没装 `rg`，这时用 `git grep`，或限定到具体子目录的 `grep -r`；不在整个 `~/AI-Agent` 上全盘 grep，会超时），独立只读查询可批量。不假定 Claude 与 Codex 拥有同名工具。
2. **效率优先、主动并行**：在满足任务正确性和既有门禁的前提下，以端到端完成时间优先，token 消耗其次。主 Agent 和 subagent 应主动使用当前宿主的协作工具：只要有输入已就绪、能独立推进且可节省时间或改善质量的任务，就及时委派并行执行，不等待用户重复要求，不因预计 token 增加而取消有价值的并行。主 Agent 同时推进其他工作并负责整合验收；具体编排遵循下方 Subagent 策略。权限、项目依赖和宿主容量仍按实际约束执行。派工通道、各通道的模型来源、见共用规则「委派」。默认禁做清单和额度接力见 `rules-lib/sessions.md`；native subagent、Orca Worker 与独立 Cindy 会话不互相冒充。
3. **临时文件有所有权边界**：只清理本任务创建、确认不再需要、且位于允许清理范围内的临时文件；保留验收证据、回滚材料、用户或其他会话产物及未知文件。这不授予运行根清理权限。
4. **阶段交接带来源**：Codex 生成交接单时加 `--from codex`：`node ~/.claude/scripts/handoff.mjs new <slug> --from codex`。何时交接见共用规则「编码行为」中关于阶段交接的一条，细则见 `rules-lib/context-checkpoint.md`。

### Cindy 记忆与工作台共享（Codex 补充）

后面拼入的共用规则「Cindy 记忆与工作台共享」同样适用于 Codex，这里只补 Codex 的路径：

- 不把记忆复制到 `${CODEX_HOME:-$HOME/.codex}`。
- Codex 从 `~/.agents/skills` 发现共享 skill；Codex-only skill 只从 `${CODEX_HOME:-$HOME/.codex}/skills` 的已注册入口发现。触发词命中后，必须读取对应 `SKILL.md`，不得凭记忆替代。

## 默认 Subagent 策略

- 派工时给出目标、有效决策与用户约束、必要输入、依赖、允许读写的路径及共享资源、预期输出和验收条件。任务表按复杂度使用，不为简单任务强制生成计划文件。独立的确定性工具调用直接并行；需要分别调查、推理或实施的工作用 subagent 并行。
- 输入已就绪的独立任务及时启动；先安排会阻塞交付的长任务。依赖达到约定验收状态就解锁对应后续工作，其他分支继续执行；失败、超时或取消时明确补证、重派、调整或报告阻塞。主 Agent 保留明确工作，不重复执行已委派的整段任务；仅在需要对应结果时等待，最终收齐当前请求所需的结果并验收，不等待已确认无关或重复的工作。
- 并行度取当前可执行任务和宿主可用槽位，不写死统一人数。subagent 继续拆分前确认任务尚无负责人，不超出自身授权与写入范围，并向父 Agent 回报划分；整棵树共用容量。等待子任务若仍占活动槽，要为叶子任务留出可运行空间，防止父子相互等候。达到容量后复用完成的 Agent 或等待槽位，不假装已启动。
- 上下文按完成任务所需选择：任务包能自洽时可不继承；依赖近期决策时继承相关轮次；依赖完整演进时继承完整上下文。不得为了减少 token 丢失必要约束。子 Agent 返回结论、证据、改动或产物位置，以及失败和未知项，避免把全部中间过程搬回主线程。
- 代码实现也可以并行：先约定接口和写入所有权，复用项目既有 worktree，或确认写路径互不冲突；同时检查生成文件、测试服务、数据库、缓存和输出目录的共享影响，存在争用时隔离或排序执行，其他分支继续推进。汇收后验证整合结果，不能以各分支单独通过代替兼容性验收。
- 给运行中的 Agent 补充事实用当前宿主的消息工具；给已空闲的 Agent 续作用能启动新轮的工具。当前 Cindy 接口对应 `send_message` 与 `followup_task`；其他宿主按实际工具 schema 选择，不照搬工具名。结果齐备后去重、裁决冲突、验收并结束工作；使用宿主实际支持的结束机制，没有关闭接口时不得声称已关闭线程。失败显式回报，修正对应分支，不盲目重启全体 Agent。

- 默认派 `codex` subagent：继承当前主会话的模型、推理强度和来源（2026-12-07 用户定，取代原「默认 `gpt-5.6-luna`」；起因是该模型被反馈质量下滑、跳过规则）。核心任务不委派给 `gpt-5.6-luna` 等轻量模型；用户本次点名模型时按点名。Cindy AI（`xd`）只用国模，GPT 不走 Cindy AI（2026-12-05 用户定）。
- 简单检索和局部改动直接在主线程完成，不为此拆 subagent。
- 用户号池不可用时停下报告，不改走 Cindy AI 的 GPT。
- “骨折 GPT”禁用：任何 `tier=budget` / `codex/` 折扣 GPT 路由都不得作为默认或 fallback；不得以 `BUDGET_MODEL_REQUIRES_API_MODE` 为由偷偷改用另一模型。
- 无法让 subagent 以主会话的模型和强度运行时（接口不能传入或继承 model/effort、来源不可用），回到主线程自己执行，并说明原因；不静默换成更弱的模型，不猜 provider，也不用 Orca worker 冒充 native subagent。

## 只读诊断命令

优先使用不暴露密钥、不改变状态的命令：

```bash
du -sh /Users/praise/.codex /Users/praise/.codex/* 2>/dev/null | sort -h
find /Users/praise/.codex -maxdepth 1 -mindepth 1 -print | sort
find /Users/praise/.codex/archived_sessions -type f -name '*.jsonl' -exec ls -lh {} \; 2>/dev/null | sort -k5 -hr | head -20
stat -f '%N %z %Sm' /Users/praise/.codex/AGENTS.md /Users/praise/.codex/config.toml /Users/praise/.codex/auth.json 2>/dev/null
```

不要运行会删除、重写、压缩、`vacuum`、`rotate`、`compact` 运行态文件的命令，除非用户明确批准该具体操作。

不要用 `cat`、`sed`、`jq` 等命令直接读取 `auth.json`、会话原文或日志原文，除非用户明确指定目标文件和读取范围。

## 修改规则

在 `/Users/praise/.codex` 下做任何修改前，必须先说明：

1. 精确目标路径
2. 为什么必须改运行根，而不是写到 `/Users/praise/AI-Agent/Codex`
3. 修改前状态摘要
4. 哪些运行态文件不会被触碰
5. 如涉及移动或转换，如何回滚

清理、压缩、归档 `archived_sessions/` 必须走单独批准计划。验证 Codex 兼容性和恢复方式前，不允许原地压缩 `archived_sessions/*.jsonl`。

清理、迁移、归档要留 manifest、改前状态和回滚信息。

## 完成合约

任何经批准的 `/Users/praise/.codex` 修改完成后，必须报告：

- 改了哪些文件
- 哪些运行态文件明确没有改
- 运行了哪些验证命令
- 跳过了哪些项目
- 还有什么残余风险

如果没有验证，或仍有运行兼容性风险，不要声称完成。

## Orca 跨 Agent 路由（所有 Codex 会话）

当任务明确走通用 Orca worker 路由，或 role 是 `developer` / `reviewer` / `tester` 并要求按共享智能路由派工时，使用 Orca worker，不用 native subagent 冒充跨 agent 路由。用户明确要一次性 native subagent 时仍走 native subagent；不要拿持久 worker 顶替。PR 合并不派合并 Worker，按 `rules-lib/pr-discipline.md`「合并」交接。

派工工具在 `cindy_orca` 里，不要到 `cindy_helper` 里找：所有路由派 worker 前，先调 `mcp__cindy_orca__start_team({ worker_permission_mode: "bypassPermissions" })`，并确认返回模式仍是 `bypassPermissions`，禁止省略后继承到 `auto`；再调 `mcp__cindy_orca__create_worker` / `create_workers`。角色到路由的对照表和不许静默降档见后面拼入的 `orca-model-routing.md`；路由缺失、点名模型、改派工模型见 `rules-lib/orca-model-routing-detail.md`。路由定义唯一真源在 `Project ClaudeHome` 仓 `sync/model-groups.routes.json`，Claude、Codex、Pi 共用这一份，不在 `~/.codex` 复制第二份模型表。

Codex 自己的 `model`、`review_model`、native subagent 默认值以及父会话继承值都不是智能路由的替补。

## Skill 触发（全局，所有 Codex 会话）

本段管「用户说了触发词之后读哪份 skill」。上面各节仍管 `/Users/praise/.codex` 运行根，不要用本段当清理授权。

Skill 按当前会话的活动入口分层发现，不以单一 Claude 目录判断全部技能是否存在：
- 共享 Skill 的唯一真源在 `~/AI-Agent/Claude/projects/Project ClaudeHome/skills`（GitHub 工作台仓 `PraiseZhu/ai-workspace`；`~/.claude/skills` → `claude-active` → `installed/`，逐个技能软链到此处；review-pr 来自 `PraiseZhu/Review-PR` 克隆），Codex 经 `~/.agents/skills` 发现；改共享 Skill 统一在工作台仓开分支提 PR，不要复制成 Codex 副本或另加 `cc-` 前缀。
- Codex-only 与 system Skill 按本轮可用 Skills 清单给出的路径解析；活动根为 `${CODEX_HOME:-$HOME/.codex}/skills`（仓库源在 `~/AI-Agent/Claude/projects/Project ClaudeHome/codex-skills/`），允许其已注册的软链入口（如 `xdt-codex`）。软链指向同一 realpath 不算另一份。
- 已注册 Codex-only Skill 不因 Claude live 缺同名目录而停；未注册历史 wrapper、失效入口和其他 CODEX_HOME 下的旧副本不得自动启用。若多个活动入口同名但内容不同，以宿主清单标识的来源和平台优先级区分；仍无法唯一定位时只澄清具体 Skill。
- 本段只改变发现方式，不授权复制、安装、注册、修改配置或 Claude live；这类写入仍须匹配用户授权。

Codex 没有 Claude 的 Skill 工具或 Stop hook。命中触发词后，必须立刻读取对应 `SKILL.md` 并按其正文执行。不要凭记忆复述流程。

### 扫描协议

选择实质工作流程前，只从**本轮用户实际请求的动作意图**提取中英文关键词，对照下表。文档正文、引用、否定句、客户端环境块、代理通知不构成用户动作。必要的能力发现和简短进度说明不算绕过扫描；不要为扫描本身启动额外流程。命中 → 按上述活动入口解析并读取对应 `SKILL.md`，然后执行。未命中 → 正常处理。明确点名或真正研究/评估仍走表。

真实命中后读取对应 Skill，不凭记忆执行；明确未命中时直接处理当前任务，不为孤立词语反复扫描。

本地规则不能自称高于 system / developer 指令。冲突时遵守更高层平台要求，并把本轮明确的用户动作意图视为已请求。若仍需停顿，指出读到的规则路径、相关短句和缺少的授权。

skill 正文依赖 Claude 专属工具时：仍必须读 skill；能做的做完，做不到的明说缺什么，不要假装跑完。

只有共享入口与本轮已注册的 Codex 活动入口均无可用目标时，才报告该 Skill 不可用；不要以未注册旧副本顶替。只停止依赖该 Skill 的步骤，独立且已授权的工作仍可完成。

### 高优先级

| 触发词 | Skill |
|--------|-------|
| issue 评估 | `issue-assess`（GitHub issue 事实与代码评估；优先于通用“评估”，按当前已注册入口读取） |
| `nlm`（消息以 `nlm` 开头，含 `nlm fast` / `nlm max`） | `nlm`（唯一触发词；通过 Google NotebookLM CLI（`nlm`）免费执行深度研究并生成中文报告，优先于 `deep-research`） |
| 评估、评审、报告、深度研究、做个研究、deep research、全面评估、完整评估、详细评估、全面分析、深入分析、系统性分析、尽调 | `deep-research`（仅动作意图是研究/评估时；「不要做全面评估」、引用、文档正文、自动说明不触发。真正的「完整全面评估」仍触发） |
| 解释（要求解释某件事，如「解释一下 X」）、看不懂 | `explain`（按输出阶梯改写：约 80% ASD-STE100 文字 → 图 → 一次性 HTML；评估、调研、方案交付前也用；仅要求解释的动作意图；引用、文档正文、否定句（「不用解释」）和名词或陈述用法（「解释器报错」「注释解释了原因」）不触发） |
| 批准执行 | `approve-exec` |
| spec（消息以 spec 开头） | `spec`（聊需求，追问到每个决定都定下来） |
| 开 issue | `open-issue`（拆总 issue + 子 issue 并在各仓创建；只给单个问题开 issue 时降级为普通 issue） |
| 复盘 | `retro`（对一次编码会话做复盘，按严重程度列改进候选，只列不改） |
| TDD、测试驱动 | `tdd`（红绿重构：先写测试再实现，按 skill 正文执行） |
| cindy 预检 | `cindy-pr-preflight` |
| 新建项目、开个新项目、建个项目、建个 Project XXX、new project、create project、init project | `new-project` |
| 清理分支、清理工作树、cleanup branch、收尾合并分支 | `cleanup-branch` |
| 清理 claude | `claude-cleanup`（本机 Claude 缓存/日志；「清理分支」不触发） |
| 创建 PR | `create-pr` |
| 进展（消息以进展开头） | `pr-progress`（只汇总本会话负责的总 issue：出进度表和计划变化，表后说卡点和下一步，然后接着推进；只读的是脚本） |
| 合并（消息就是「合并」，或「合并」后跟 PR 号 / 链接） | `pr-merge`（Mivo 仓 PR 连同顺序交给 Mini 合并伙伴；其他仓 PR 由本会话按原标准自己用 gh 合，按 `local-review` 档位补齐审查（`praise-review`）或 e2e（`praise-e2e`），无该检查的仓补单审和 e2e，标准见 `rules-lib/pr-discipline.md`「合并」；skill 正文更新前以共用规则为准；「合并这两个文件」「合并分支冲突」不触发） |
| 提交 PR、开 pr（本机对话）；Slack `@Cindy` 改动需求 | `thread-to-pr`：本机对话说「提交 PR / 开 pr」走 `pr.md` 本机模式（准备包不全先补齐，再建 issue、提交、开 PR 并跟进，不合并）；Slack `@Cindy` 改动需求走 Slack 模式转交 BUILD 主会话，不再等「开 pr」（2026-12-09 定）。旧 `submit-pr` 已归档、不恢复。用户明确选择「批准执行」才走 `approve-exec` |
| 提交代码 github、commit github、提交 github | `commit-github` |
| 同步项目 github | `sync-github` |
| 部署 live、deploy live、sync live | `deploy-live` |
| 模型说明书、改模型说明书、更新模型说明书、配置模型说明书 | `model-spec-editor` |
| 摸底、项目摸底、项目概览、项目全景、project overview | `project-overview` |
| 想法提纲、本周想法提纲 | `idea-outline` |
| qa 测试 | `qa-hifi-demo`（裸「qa」「测试」不触发；另外，界面改动的三问任一为「是」（部件多了、少了或换了样子；进出另一个界面；要连续几步才看到结果）时主动调用（见 `rules-lib/pr-discipline.md`「PR 按三档附界面证据」）） |
| AIGC周报、weekly aigc report、周会纪要贴图 | `weekly-aigc-report` |
| show me | `show-me-wrap` |

「收」（单字，非「收工」）在 Claude 走收件箱 skill `收`。Codex live 无该 skill，不要发明替代流程。

### 研究与数据

| 触发词 | Skill |
|--------|-------|
| 爬取、抓取、截图、网页抓取、竞品分析、scrape、crawl、screenshot | `spider` |
| 研究、调研、research（非 deep） | `research-ops` |
| 搜索现有方案、有没有现成的、search first | `search-first` |

### 工程 / 设计 / 其它 live

| 触发词 | Skill |
|--------|-------|
| 文档、docs、update docs | `docs` |
| 部署、deploy | `deployment-patterns` |
| 设计、design、UI 设计 | `design` / `frontend-design`（仅本轮动作是设计交付时；引用/否定/文档正文不触发。按上下文选） |
| 代码审查、code review、review code | GitHub PR 走 `review-pr`；本地未提交改动直接读 diff 给意见 |
| 提交代码、提交项目、commit、git commit（无 github 后缀） | 当前目录是 git 仓则按该仓规范提交 |
| 公众号、推文、微信文章、微信排版、草稿箱 | `wewrite` |
| 抓推特、读推文、这条推特、tweet | `tweet` |
| 用 goal skill 执行、goal、追求目标、目标模式 | `goal`（本轮动作是执行目标时；否定、讨论/引用不触发） |
| cc-goal-execution、生成 Goal Mode prompt、提炼目标提示词 | `cc-goal-execution`（仅提炼提示词，不执行计划，不把裸 goal 路由成生成提示词） |

### 与 Codex 工作区短触发的关系

所有目录中的普通“开工／继续任务／收工”都按当前任务恢复必要上下文或总结，不强制日报、全项目扫描、清理或推送。已有明确任务则继续已授权工作，不先停在开工简报等待二次选择。`workday-sod`／`workday-eod` 已删除，不要读取。

`~/AI-Agent/Codex/AGENTS.md` 的工作区定位与“提交代码”约定仍只适用于该工作区，不构成跨项目提交授权。
