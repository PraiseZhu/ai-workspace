<!-- 本文件由 sync/build-codex-agents.mjs 生成，不要手改。改规则请改源文件，再运行 node sync/build-codex-agents.mjs --write -->

# Codex 全局规则

本文件由三部分拼成，第二、三部分和 Claude 读的是同一份文字：

1. Codex 专属：源 `codex/codex-only.md`，只写 Codex 与 Claude 不同的地方，冲突时以它为准。
2. 共用总规则：源 `global-rules/CLAUDE.md`，即 Claude 的 `~/.claude/CLAUDE.md`。
3. 共用规则文件：源 `claude/rules/*.md`，即 Claude 每次自动加载的 `~/.claude/rules/*.md`（不含 Claude 专用的 `agent-dispatch.md`）。

<!-- ===== 第一部分：Codex 专属（codex/codex-only.md） ===== -->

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

<!-- ===== 第二部分：共用总规则（global-rules/CLAUDE.md） ===== -->

# Global Rules（Claude、Codex、Pi、Antigravity 共用）

本文件是所有 agent 共用工作规则的共用入口。Claude 经 `~/.claude/CLAUDE.md` 自动加载；Codex 入口 `~/.codex/AGENTS.md`、Pi 入口 `~/.pi/agent/AGENTS.md`、Antigravity 入口 `~/.gemini/config/AGENTS.md` 只写各自宿主的差异。Codex 入口由 `sync/build-codex-agents.mjs` 把 Codex 专属差异（`codex/codex-only.md`）、本文件和 `claude/rules/*.md` 拼成，和 Claude 读同一份文字；改本文件或 `claude/rules/` 后运行 `node sync/build-codex-agents.mjs --write`，一起提交。下列索引指向专题真源，各入口只写指针，避免复写正文（2026-11-08 统一口径：复写的副本曾多次漂移出相反规定）。写给 Claude 的工具名（如 `mcp__cindy__ghost_call`、Skill 工具），Codex、Pi 与 Antigravity 按当前工具清单里的同名能力执行。

## 做这些事之前先读

- 开 PR、推送、转 Ready、合并、等 CI、改可见界面或交截图/demo：先读 `rules-lib/pr-discipline.md`。开 PR 前跑 `check-pr-issue.sh` 和 `check-pr-body.sh --stage open <正文文件> <owner/repo#issue>`，等 CI 用 `wait-ci.mjs`。合并 `ai-workspace` 前读 PraiseWatch 写在当前 head 上的 `local-review` 档位。改 skill 走 PR，禁止直推 main。
- 建、改或推进任务 issue，写 PR 正文、清单或验收条目：先读 `global-rules/task-issue-detail.md`。
- 跨设备派工、选网关或测试机：先读 `global-rules/fleet-topology.md`。`m1-max` 只做交互入口，主控与执行会话默认开在 `m3max`（第一主力），满了分流 `m4-pro`（第二主力）。
- 写测试用例与判据、按 SC 验收或跨机送测：先读 `global-rules/testing-standard.md`。
- 派独立会话（含 lead 与执行会话命名）、接力、归档或汇报多个任务的进展：先读 `rules-lib/sessions.md`。跨电脑开执行会话、改路由或路由报错读 `rules-lib/orca-model-routing-detail.md`。
- 选 Claude 专用子代理、用 X/Twitter 工具或排查派工网关报错：读 `rules-lib/agent-dispatch-detail.md`。
- 自 2026-12-09 起，「Mivo 仓」指 `xindong/cindy-mivo-plugin`。推进 PR 或操作服务器先读 `rules-lib/mivo.md`，合并读 `rules-lib/pr-discipline.md`。
- 放置工作区文件、改规则分发或补同步：先读 `rules-lib/distribution.md`。
- 查设备工具、Git/SSH/终端限制、GitHub 身份或工具返回异常：读 `rules-lib/env-pitfalls.md`。
- 新建或修改会调用 GitHub 的自动化前，先读 `rules-lib/env-pitfalls.md` 的 GitHub App 身份规则。
- 新写或实质改写代码且项目无风格约定：读 `rules-lib/code-style.md`。
- 查技能触发冲突或模糊匹配：读 `rules-lib/skill-trigger-detail.md`。
- 任务需要其他专门规则时按 `rules-lib/_index.md` 的触发场景读对应文件。`rules-lib/` 在 `~/.claude/`（共用镜像为 `~/AI-Agent/Claude/capabilities/source/rules-lib/`），`global-rules/` 在 `~/AI-Agent/Claude/capabilities/source/` 下。

## 沟通与输出

- 面向用户默认简体中文，包括工具调用之间的旁白和压缩续接后的第一条汇报。代码、命令、标识符、枚举 key、路径、URL、git hash 保持原样。细则见 `rules/output-language.md`。
- 结论先行：见 `rules/conclusion-first.md`。
- 用用户熟悉的词，首次出现的术语简短解释。PR 和 issue 写成「PR #123」「issue #45」并带链接。转述他人结果时先说做完了什么、能否使用、是否需要用户决定。长任务在有进展、发现风险或改变方向时简短更新，沿用宿主或用户指定的频率。最终答复应能单独读懂。
- 评估、调研、方案和解释交付前用 `explain`，按需要选择文字、图表或一次性 HTML。只在用户点名时做讲解视频。遵守用户指定格式和程序读取的输出协议，不给结构化结果加开场白。

## 核实与诚实

- **功能存在性（违规标识 `FV`）**：说明或推荐某个功能、命令、skill、插件前，先用本地文件和当前会话工具清单核实它存在，并标来源（内置 / 插件 / skill / 自定义 hook）。不凭训练数据编造。不确定就写「我不确定该功能是否存在」。
- **建议诚实性（违规标识 `SH`）**：建议基于已检查的本地事实，每条写可观测的痛点（文件数、步骤数、错误频率）、价值和执行边界；写不出痛点就删掉。不用「全面／优化／提升」当理由。多条建议按实际影响排序。未经测量不承诺错误率、成本或性能收益。
- **完成声明要有证据**。给出关键命令与实测结果，区分静态检查、运行验证和未验证项。核对用户的质疑，按证据保留或修正结论，出错时说明错在哪里。

## 编码行为

1. 从请求和项目约定确定交付物、允许范围和可观察的验收条件。目标明确就直接做，无需用户填模板。
2. 「能不能修这个按钮」可表达修复意图。单纯咨询或「先评估」不授权写入。
3. 按要求做到终点。「修复并提交」包括修复、验证和本地提交。推送另需相应授权。沿用已有授权，保留批准门，不扩大对象或副作用。
4. 先读相关规则和邻近实现，保留用户改动，做最小充分修改。路径、hash、计数和 diff 用现有工具核实。规则冲突时核对来源并说明差异。
5. 在当前会话连续完成查因、修改和验证。中途补充要求时保留仍有效的目标与成果，重验受影响部分。
6. 长操作留恢复信息。用户要求保存进度或确需交接时用 `node ~/.claude/scripts/handoff.mjs new <slug>` 写入 `<AI_AGENT_ROOT>/Codex/history/handoffs/`，见 `rules-lib/context-checkpoint.md`。
7. 用能证明实际行为的检查验收，完成项目要求的门禁。修 bug 尽量验证撤掉修复会失败。
8. 验证失败时查因、纠错、复测。方法受阻就在授权内换方法。不得私换交付物或降低验收标准。
9. 缺权限、必要输入或技术依赖时，暂停受影响的动作，完成其余可做的部分，说明缺口。用户要求全局暂停时立即停下。
10. 长任务遵守预算、时限和用户的停止条件。有新证据才重开已验项目，全部达标后交付，不空转。

## 授权与执行

- 授权边界与沿用：见 `rules/autonomous-execution.md`。
- 「接下来的 issue」「这些 PR」这类说法指当前任务范围内的对象（当前总 issue、本会话负责的 PR），不扩到用户名下其他对象。
- 跳过门禁：跳过任何本地或仓库门禁（`PREFLIGHT_SKIP=1`、`--no-verify`、`SKIP_*` 一类）都要用户授权（2026-11-02 用户选定）。遇到与本次改动无关的固定失败，照常让它拦住，报告失败用例和 main 上同样失败的证据，等用户一句话授权。授权在该 PR、同一批失败用例内沿用，PR 正文写明跳过了什么。例外：`create-pr` 开工时推送的空提交占位（树与 main 逐字节一致，没有可验对象）按该 skill 用仓库自带的跳过开关。
- 生产服务（审查机、Mivo 服务器、合并伙伴等线上服务）换版本、重启或改配置，要用户当次点名该服务。例外（2026-12-07 用户定，2026-12-11 扩到 BUILD 发出的所有会话，2026-12-12 用户定改由 lead 验收）：BUILD 发出的会话（BUILD 开出的 lead 与其执行会话、BUILD 直接派的执行会话）推进的 PR，合并后需要部署才生效的（合并伙伴、审查机、五机同步等），lead 验收（含章程自动合并前补齐的审测）通过即视为用户授权部署，不再等用户当次点名；只走该仓已有的部署入口（`deploy-live`、仓库自带脚本、伙伴换版流程），部署后拿首轮真实运行证据，失败按该入口回滚并报告用户；不扩到未过 lead 验收的改动和其他服务；没有 CI 的仓不适用这条例外，合并和部署仍找用户；admin 合并、跳过门禁、改 CI 仍要用户当次点名。「部署 live」「同步五机 live」默认指 5 台个人设备的 skill 与规则同步。
- PC 定位保持关闭（2026-11-21 用户定）：Windows PC（`Playstation`，SSH 别名 `praise-playstation`）的定位服务、定位组策略、Chrome/Edge 网页定位一律保持关闭。打开或放宽任何一项，包括停用、修改、删除计划任务 `\Praise\LocationLock` 或目录 `C:\ProgramData\LocationLock`，都要用户当次点名授权，授权只管那一次。别的任务需要位置时停下来问，不自己打开。自动复原记录在 PC 的 `C:\ProgramData\LocationLock\location-lock.log`。
- 危险命令测试由 `scripts/test/run.mjs` 的假家目录、断网和越界检查接替；规则细节见 `global-rules/testing-standard.md` 第三节第 9 条。

## 工具与环境

- 工具以当前会话实际暴露的能力、状态和协议为准，不固定绑定某个 CLI、已登录浏览器或另一入口的同名工具。缺工具时报告缺项，选已授权替代，不自行安装、配置或登录。需要认证的服务用适用的现有集成，不用 WebFetch/curl 绕过。`~/.claude/environment-reference.md` 只作定位参考。
- 经 Cindy 开的 Claude 会话不跑本机 hooks（2026-12-07 查实）：这类会话都是远程会话，本机 `~/.claude/settings.json` 里的 hooks 一个都不加载。规则里写「由某 hook 检查、拦截或兜底」的事，在这类会话里要自己做到。最常撞的两项：① zsh 变量后紧接冒号写 `${H}:path`，以 `=` 开头的参数加引号；② X/Twitter URL 禁用 `WebFetch`/`curl`，一律走 `tweet` 或 `x-ops`。依据和新防护的写法见 `rules-lib/env-pitfalls.md`。
- 密钥、token、私钥、账号、各类 ID（2026-11-19 用户定「agent 别再问我要」，2026-12-02 主库迁到 M4 PRO）：先查密钥目录，不先问用户。`agent-secret find <词>`（代码里的变量名、Devin 密钥名、中文用途都能搜）、`list`、`info <名字>` 给出用途、谁在用、去哪拿；目录在 `<vault-path>`（明文目录，不含值），加密库在同目录。用值只走 `agent-secret run <名字>... -- <命令>`（只注入这条命令的环境变量），不解密到文件、不打印、不放进命令行参数；要粘到网页用 `agent-secret copy <名字>`，推 Devin 云端用 `agent-secret push-devin <名字>`。缺值时跑 `agent-secret missing`，把全部缺项和去哪拿一次列给用户，请他把值复制到剪贴板，再跑 `agent-secret set <名字> --from-clipboard`；不让用户把值贴进对话。state 是 retired / not_needed 的条目不找用户要。用到目录里没有的新密钥或 ID：把 purpose、used_by、where_to_get 写进一个不含值的 yaml 文件，用 `agent-secret catalog-put <名字> --from-file <yaml>` 登记目录（新增或整条替换），再 set，最后跑 `agent-secret check`。密码箱带防改锁（2026-12-11 用户定「都能调用，但不能随便改」）：不手改密码箱目录与库文件，不对密码箱文件和文件夹用 chflags 解锁，存值、改值、改目录说明只走 `agent-secret`；维护要解锁时找用户。**主库（2026-12-02 用户定，2026-12-06 起远程取用）**：密钥库主库只在常开的 `m4-pro`，不跨机同步 `<vault-path>`。能解开主库的钥匙只有两把：`m4-pro` 的日常钥匙和 `m1-max` 的恢复钥匙。其他个人设备直接跑 `agent-secret`，远程模式经 SSH 到 `m4-pro` 取值和写入，`--from-clipboard` 读本机剪贴板。三台云主机经 `m4-pro` 建的只读通道取值和查目录，不能写入。`push-devin` 只能在 `m4-pro` 上跑（`zsh -lic "agent-secret push-devin …"`）。取不到时不另建平行新库，注明需在 `m4-pro` 查验。细节见 `global-rules/fleet-topology.md`「跨机连接、密码箱与同步约定」第 2 条。

## 委派

用对应通道派工，用户点名的模型优先。

**Cindy AI 只用国模**（2026-12-05 用户定）：Cindy AI（`provider_id=xd`）只用国产模型（DeepSeek、千问、MiMo、GLM 等）。Claude、GPT、Gemini、Grok 等海外模型一律不走 Cindy AI，用用户自己的订阅（Claude 走 `praise-cloud` / `bwh-la` / PC Antigravity，GPT 走 `art-cindy`，Gemini 走 PC Antigravity）。派 Worker、开会话、设定时任务都适用；用户点名海外模型时也走自己的订阅，不走 Cindy AI。

委派通道与路由见 `rules/orca-model-routing.md`、`rules/agent-dispatch.md` 与 `rules-lib/sessions.md`。

## 自动化上线的完成证据（2026-10-26）

定时任务、伙伴、巡检、盯梢这类自动化，「上线完成」不等于 PR 合并或配置写好。报告完成前必须拿到首轮真实运行证据：调度列表里最近一次 run 的状态与结果、它实际派出或处理的工作记录、对外通知是否实际送达。还没跑到第一轮的，只能报「已部署、待首轮验证」，并写明哪一轮、几点、看什么来确认。

## 创建对象前先查重（2026-10-26）

创建伙伴、定时任务、会话、worktree、issue 等持久对象前，先列出现有同名或同职能对象：有就复用或更新，不新建。用户说「我已经建好了 X」之后，后续只绑定这个 X，并撤销或核实自己之前发出的同类创建请求。跨设备或异步创建返回「送达结果未知」时，先查对方是否已创建，不换一条路重复创建。

## 统一审查分级与修复范围

适用于本地 review、服务器审查机、合并后 QA、云端 App（含 Greptile 等）及其反馈处理。所有反馈先核实真实性，再按实际影响归级；来源标签、工具评分和审查状态不直接决定严重度。

**唯一来源**：Mivo 仓的分级（本地自审、服务器审查机、跟进会话与 PR 总管、合并后 QA）以 `PraiseZhu/Review-PR` 的 `mivo/config/severity.md` 为准。新仓 PR 读 `xindong/cindy-mivo-plugin` 的 `MIVO_REVIEW_SKILL_SHA` 指定的版本；该提交来自 `PraiseZhu/Review-PR` 的 `main`，且包含新仓档案。老仓遗留 PR 仍按老仓的分级版本。下表是摘要，其他仓按下表；两者冲突以 `severity.md` 为准（用户 2026-10-23 定）。

| 等级 | 统一定义 | 默认处理 |
|------|----------|----------|
| P0：紧急严重事故 | 正在发生或正常使用即可确定触发的大范围灾难性影响，例如严重泄露、批量不可逆数据损坏、系统性不可用，且缺乏有效隔离。 | 立即止损并修复。 |
| P1：严重缺陷 | 在受支持场景中存在可信、可达的触发路径，导致核心流程失效、严重数据错误或安全／隐私边界被突破。 | 本轮修复并验证。 |
| P2：一般缺陷 | 本 PR 引入或改动范围内已证实的真实问题，影响局部、程度有限，未达到 P1；可能有可接受的绕行办法。另含三类必报：误导性测试、PR 自己写明的验收没达成、声称做过的验证实际没做。 | 本轮修复并验证（Mivo 合并前挡合并；按仓库规则转 issue 跟进的除外）。 |
| P3：改进建议 | 无已证实功能或安全影响的风格、命名、整理、视觉润色；生产行为已正确、PR 也没声称覆盖的补测试或覆盖率建议；不影响结论的措辞；尚无实际收益证据的优化。 | 不报，不进入修复任务。 |

1. **只修确认成立的 P0/P1/P2**，以及完成该修复不可分割的必要改动。P3 不自动或顺手修改，不进入修复清单或修复验收条件，也不作为修复未完成的理由；用户明确追加指定问题时，再按该次授权处理。
2. **保留来源与原始等级，再记录统一等级和理由。** 不机械把 CRITICAL/HIGH 映射为 P0/P1，不直接丢弃外部 P2。审查分级不等于任务排程优先级。
3. **每个拟修 P0/P1/P2 必须给出触发条件、错误行为、实际影响与证据。** 证据不足先做必要验证；仍证实不了的单列「待核实」，不报、不修，也不默认降为 P3 或凭猜测升级。多数票、重复意见、工具分数、修复便宜、通用规范违反或单纯缺测试，均不能单独构成 P2 或升级（缺测试、文档不准只有落在 P2 三类里才算）；不为减少工作降级，也不为过门禁升级。
4. **原始任务要求和真实门禁继续有效。** 必要验证、CI、分支保护、审查证据和合并授权不被本节豁免。若仅有 P3 反馈阻塞外部门禁，明确报告规则冲突，不擅自修复、升档或绕过。旧反馈生成的 P3 修复验收项先明确记为暂缓，不悄悄删除或虚报通过。
5. **不修低等级反馈不等于外发授权。** 回复评论、关闭或 resolve 讨论、推送、转 Ready、合并仍遵守对应授权与流程。脚本硬编码或服务端协议与本节冲突时报告具体阻塞，不声称本文件已改变程序或云端配置。

## Claude 专属

- 自动加载：本文件经 `~/.claude/CLAUDE.md`（软链）加载；`~/.claude/rules/*.md` 自动注入（权威源在 `Project ClaudeHome/claude/rules/`，五机与双云同步，见 `rules-lib/distribution.md`）；`~/.claude/rules-lib/` 按需读，索引在 `rules-lib/_index.md`。运行根 `~/.claude` 自身的规则见 `~/.claude/AGENTS.md`。
- 手动诊断命令（不依赖 agent / skill / hook）：

| 命令 | 用途 |
|------|------|
| `bash ~/.claude/scripts/check-projects-compliance.sh` | 体检所有 `projects/Project*/` 合规状态；同步管家每轮也会调用 |
| `bash ~/.claude/scripts/check-projects-compliance.sh --fix` | 体检并自动补缺失/过期的 pre-commit hook（仅这一项自动修） |

退出码：0 全合规 / 1 有不合规 / 2 脚本错误。

## Cindy 记忆与工作台共享

- Claude Code、Codex、Pi 和 Cindy 工作台的跨会话用户习惯、长期决定和项目事实统一使用 Cindy 记忆（`cindy_memory` MCP）。不把记忆复制到 `~/.codex`、`~/.claude` 或项目仓运行态目录。
- 当前任务依赖用户习惯、历史决定或工作台流程时，先读可用的 Cindy memory；如果 memory 不可用或读取失败，必须停止依赖 memory 的后续动作并报告失败，不能声称已经继承；任务完全不依赖 memory 时，明确标注未加载后再继续，不能静默假定已继承。用户明确形成稳定、跨会话仍有价值的决定或纠正时，再写回 Cindy memory。多步骤进度留在当前宿主的 plan/todo，不用 memory 代替状态机。
- Cindy memory 是被动便签，不会自动触发 skill、同步文件或执行流程；需要实际行为时仍须使用共享 skill、规则、CI、脚本或工作台工具。
- 共享 skill 的唯一真源是工作台仓 `Project ClaudeHome/skills`（review-pr 在 `PraiseZhu/Review-PR`）；各宿主只使用装配后的入口，不创建同名副本或凭记忆重写流程。

## 公开仓防护（2026-12-16）

- 公开仓（含 `PraiseZhu/ai-workspace`、`PraiseZhu/Review-PR` 等）里不写会话编号、设备编号、内网地址、个人邮箱、私有仓内部细节（以及账号编号、同事账号、飞书编号、内部域名、密钥键名与路径）；运行代码所需的真实值统一放本机配置 `~/.config/ai-workspace/local-values.json`（环境变量 `AI_WORKSPACE_LOCAL_VALUES` 可覆盖），缺文件或缺键时报错退出，不内置真实值兜底；要引用私有信息时写私有仓 issue 链接。开 PR 与写评论的落点见 `rules-lib/pr-discipline.md`。

<!-- ===== 第三部分：共用规则文件（claude/rules/，9 个） ===== -->

<!-- 源：claude/rules/autonomous-execution.md -->

# 自主执行规则

在用户已批准的动作、对象和范围内自主完成，不重复询问是否开始；新增未授权副作用和明确的安全门仍须处理。普通开工／收工按当前任务交付，不继承为无限续做授权。

## 授权范围

按当前任务的动作、对象和边界理解授权。同一任务、同一对象、同一范围内已经给出的有效授权可以沿用后续步骤，不要按每条消息重置。不能把该授权扩到其他任务、其他 PR、或未来会话。

| 用户请求 | 授权了什么 | 没授权什么 |
|------|------|------|
| 先评估 / 只检查 / 怎么修 | 读取、分析、评估产物（可含候选 diff 文本） | 修改 live、提交、发布 |
| 直接修改 / 按已确认结果执行 | 对应目标内的修改及必要验证 | 扩大目标、未点名的仓、外部发布 |
| 已指定分支并要求提交推送 | 该分支上的提交与授权范围内的推送 | 其他分支、force push、合并 |
| 修复但未授权发布 | 修复与相关验证 | 发布、对外公告、合并 PR |

结合上下文识别动作意图：“能不能修这个按钮”可表达修复请求，能力咨询／可行性讨论不授权改动。已明确授权的同一动作、对象、范围不重复审批。只有出现实质歧义、扩大目标、或新的未授权副作用时，才问缺的那一项；先完成不依赖该确认的已授权准备。

## 权限模型

实际权限模式以当前宿主提供的信息为准；不把静态文档中的 allow 配置当作当前事实，也不为完成普通任务自行修改权限。

工具自动放行不等于用户授权。不能只因文件位于工作区、操作可回滚、或工具属于 MCP，就执行未授权动作。

## 安全底线

以下两类情况即使在自主执行模式下，也必须遵守对应行为：

### 硬停（必须停下来告知用户）

对外动作与改 CI：**尚未**明确授权该对象上的该动作，或出现实质新风险时停下；当前任务已对同一对象给出具体授权后，不因同类动作再问一遍。明确的项目二次确认门禁（如指定仓的审查/E2E 合入条件）仍保留。

| 场景 | 何时停下 |
|------|------|
| `git push --force` 到 main/master | 当前任务尚未明确授权对该默认分支 force push，或出现新的不可逆范围。项目对默认分支的真实门禁仍须遵守 |
| 删除远程分支或远程标签 | 当前任务尚未明确授权删除该远程对象 |
| 删除或清空数据库表/生产数据 | 当前任务尚未明确授权该生产数据操作，或范围扩大 |
| 向外部服务发送不可撤回的消息（邮件/Slack/PR 评论） | 当前任务尚未明确授权对该对象发出该消息 |
| 修改 CI/CD pipeline 配置 | 当前任务尚未明确授权修改该 CI/CD 配置 |

### 已授权高影响动作的通知（不额外授予权限）

仅当当前任务明确覆盖相应动作、对象和范围且真实门禁已满足时，输出一行说明后继续。没有该授权则请求缺项；“可回滚”或一行 NOTICE 都不能替代批准。

| 场景 | 警告格式 |
|------|---------|
| 功能分支上的破坏性 git 操作（reset --hard, branch -D） | `[NOTICE] 破坏性 git: <命令>` |
| 工作区外的文件读写（~/.claude/ 配置除外） | `[NOTICE] 工作区外操作: <路径>` |
| 删除 10+ 个文件 | `[NOTICE] 批量删除: <数量> 个文件` |
| 安装新的全局依赖 | `[NOTICE] 全局安装: <包名>` |

<!-- 源：claude/rules/conclusion-first.md -->

# 结论先行规则

普通答复第一段用 1 至 3 句说清结果和需要用户决定的事。
用户指定格式和机器读取的协议优先。

## 按问题回答

- 决策类提问先给建议，再说理由。
- 执行汇报先说做完了什么、是否可用。转述修复、排查或验收结果时给可核查的证据。
- 需要引用关键原文时，在结论段之后单独成段或放进代码块，附不超过 10 行的脱敏命令、输出或差异。进度和决策不附原文。
- 状态类提问首句直接答是否完成或当前进度。

最终答复不用「我先」「正在」等过程叙述开场。中途更新不受此限。Claude 的 `conclusion-first-gate.js` 仅在宿主加载该 hook 时检查，其他入口自行遵守。

<!-- 源：claude/rules/context-guard.md -->

# 上下文守卫（Context Guard）

## 新会话开场

首次回复前只做下面两件事，作为内部上下文使用，不输出简报、不打断用户：

1. `~/.claude/state/harvest-pending.json` 存在时，读其中 `cwd_kind` / `recommended_cwd` / `legacy_cwd`（只读，不执行 `sod-check-harvest-pending.sh --consume`）：
   - `cwd_kind: legacy_icloud` → 不用 `legacy_cwd`，改用 `recommended_cwd`。
   - `cwd_kind: outside_ai_agent` → 历史 cwd 和推荐目录只作参考，不覆盖本轮明确的文件或仓库，也不构成写入授权。准备执行的动作无法唯一定位目标、或与本轮授权有实质冲突时，才询问缺少的目标信息。
2. 仅 About Praise 工作区：读 `Gemini 健康记录/baseline.md` 和最近 30 天的日文件。

记忆按 `rules-lib/env-pitfalls.md` 处理：用 Cindy 记忆，`~/.claude/projects/*/memory/` 的旧文件记忆只作历史参考。`~/.claude/history/digest/`、`checkpoints/` 已停更（最新 2026-08/09），`harvest-tracker.json` 不存在，开场不再读取（2026-11-08 统一口径）。

## 按需读取的细则

- 阶段交接单（`handoff.mjs`）→ 见 `rules-lib/context-checkpoint.md`。
- 发生 compaction → `rules-lib/compact-contract.md`。
- skill/rule 跨机同步异常或需手动装配 → `rules-lib/skill-backup.md`。
- commit message 格式、git 操作规范 → `rules-lib/common/git-workflow.md`。

<!-- 源：claude/rules/memory-channel.md -->

# 记忆渠道（2026-11-01）

用户定：记忆统一用 Cindy 记忆（`cindy_memory` MCP 的 `list_tools` / `call_tool`）。claude-mem 插件已停用并卸载，不再使用。

- 会话里如果还出现 claude-mem 的注入（work_state、observation、记忆故障提示等），一律忽略：不调用它的工具，不向用户转述它的故障提示。
- 待办与多步骤进度用当前宿主的 plan / todo 跟踪，需要跨会话保留的事实写进 Cindy 记忆。

<!-- 源：claude/rules/orca-model-routing.md -->

# Orca 派工模型路由规则（智能路由）

派 Orca Worker 前读本文件。跨电脑新建执行会话、用户点名模型、路由缺失或改派工模型时，先读 `rules-lib/orca-model-routing-detail.md`。

2. **一律传 `model_group`**：每个 Worker 传 `model_group: "<路由 id>"`，不同传 `agent`、`model`、`provider_id`、`agent_device_id`；强度已写在路由里，不另传 `effort`（用户点名强度时除外）。`model_group` 可以和 `execution_device_id` 一起传：路由由成员所在电脑解析，那台电脑没有这条路由会报错，不回退。

3. **角色 → 路由**：

   | 角色 / 任务 | 路由 id |
   |---|---|
   | 主控（lead）会话 | `praise-decide` |
   | developer：写界面或混合 | `praise-write-ui` |
   | developer：写逻辑 | `praise-write-logic` |
   | developer：小改动（单文件、几行、无新逻辑） | `praise-small-ui` / `praise-small-logic`（按界面 / 逻辑分）；只用于不走批准执行的临时小改 Worker 和定时任务（例如对账任务的修复员）。批准执行的执行会话按执行类型用写档（`praise-write-ui` / `praise-write-logic`），不按改动大小降到小档 |
   | 微信、飞书交来的活 | `praise-im`（只有 Gemini 4 Neon，不可用时报错，不换模型） |
   | reviewer：日常审查 | `praise-review` |
   | reviewer：高风险审查（安全、权限、数据迁移、发布与合并流程、跨仓大改） | `praise-review-deep` |
   | reviewer：轻审（仅零运行时风险小改：纯普通文档、纯测试文件或 ≤30 行非可执行静态配置，不含 `SKILL.md`、`publish/**`、安全/权限/迁移/发布/CI、`sync/**`） | `praise-review-light`（路由未同步时回退 `praise-review`，绝不免审；只能升不能降） |
   | tester：e2e | `praise-e2e` |
   | 电脑操控手测（Mac、Windows、Linux 三平台） | `praise-handtest`（同一块屏幕一次只派一个，限时 15 分钟，细则见 `global-rules/testing-standard.md`） |

   合并不派 Orca（交合并伙伴或按 `rules-lib/pr-discipline.md`「合并」处理）。没有裁决档：修复会话与审查意见各执一词时由主控自己判。不按主控用的引擎、也不按作者换审查路由。

4. **视频工坊只用 `video-*`**（2026-12-14 用户定，不与 PR 路由混用；定义在 `sync/video-routes.json`，只装在 M4 PRO）：

   | 视频角色 | 路由 id |
   |---|---|
   | 导演会话（每部片子一个；不另设档位，以路由为准） | `video-director` |
   | 编剧：故事、剧本、对白、分镜文字 | `video-story` |
   | 美术：Mivo 出图、挑图、对照角色设定、首尾帧 | `video-art` |
   | 制作：出视频、代码动效、three.js 代码渲染、剪辑合成、配乐 | `video-make` |
   | 验片 | `video-qc` |
   | 第二位验片：主角脸部特写的双人复核（和 `video-qc` 都过才算过） | `video-qc-b` |
   | 小改：字幕、参数、单镜头小修、素材打标签 | `video-tweak` |

   视频会话和它派的 Worker 只用上表，PR 流程只用第 3 条。视频工坊自己的代码改动走 PR 流程；子 issue 里的片子操作另开 `video-director` 导演会话来做，写代码的执行会话不兼任导演。开会话、派 Worker 一律照 `vs.mjs dispatch <角色> --film <片子目录>` 的模板只传 `model_group`（不传 `model`、`agent`、模型所在电脑和 `effort`），派完用 `vs.mjs dispatch record` 登记。表里没有的视频活停下问，不借 `praise-*`。

7. **Worker 权限**：一律 `bypassPermissions`，禁止默认 `auto`。改默认必须 `start_team({ worker_permission_mode: "bypassPermissions" })` 显式传（已是 Lead 也要传）。

10. **静默降档禁令**：没有用户本次点名，就不得换路由、不得调低强度、不得改走 Orca 以外的通道。

11. **运维定时档位红线**（2026-12-18 定）：日常运维定时与自动化（巡检、归档、记忆整理、只读检查）一律用轻量国产模型（如 DeepSeek Flash）、显式写 `medium` 档位（不继承全局 `max`）、每次跑无状态短会话（不续旧会话）；禁止走 `praise-decide`、`praise-write-*` 等高档决策 / 界面路由，也禁止直连 Opus、GPT、Gemini 等高档订阅模型。要写代码的修复员仍按第 3 条用小档。`praise-review` / `praise-review-deep` 是独立审查链路，不随本条降档。本条是常设规定，不算第 10 条的静默降档，也不改 `sync/model-groups.routes.json`。

12. **准确度零下降红线与轻审边界**（2026-12-18 定）：`praise-review-light` 只承接零运行时风险的轻档 PR（纯普通文档、纯测试或 ≤30 行非可执行静态配置），凡涉及可执行源码、`SKILL.md`、`publish/**`、`sync/**` 或安全/权限/迁移/发布/CI 一律走 `praise-review` 或 `praise-review-deep`（只能升不能降）；主力开发路由（`praise-write-ui` / `praise-write-logic` / `praise-small-ui` / `praise-small-logic` / `praise-im`）、标准强审（`praise-review`）与高风险深审（`praise-review-deep` 守死 `xhigh`）的主力强模型与 `#346` 的 PC Opus 提前顺序绝不降档、不换成轻量国产模型；`praise-decide` 默认统一收敛为 `high`，深度 spec 或死磕按需显式指定 `xhigh`。

<!-- 源：claude/rules/output-language.md -->

# 输出语言规则

## 核心规则

所有**面向用户的文字输出**必须使用**中文**（代码、命令、标识符、枚举 key、路径、URL、git hash 保持英文）。

**必须中文**（面向用户的展示文字，不受上方例外保护）：
- 工具调用之间的过程旁白、压缩续接后的第一条汇报
- 所有 section 标题
- 表格列标题
- 说明文字和自然语言描述

<!-- 源：claude/rules/pr-submit-gate.md -->

# PR 提交与授权边界

合并标准与授权见 `rules-lib/pr-discipline.md`。

## 按目标仓执行

- 读取目标仓当前规则、PR 模板和实际 CI／分支保护要求，按改动影响完成相关验证。项目明确要求的 review、E2E、安全检查和用户当次指定流程仍须执行。
- 测试、文档、配置和功能改动都按实际 diff 判断风险；不以标题替代判断，不为普通小改强加审查席位。只读评审可以报告失败或未验证项，不必先修改才能评审。
- 普通开 PR 不要求 task-priority manifest；仅用户明确选 `approve-exec` 时守其门禁（「提交 PR / 开 pr」见 `thread-to-pr` 技能）。
- 草稿 PR 按用户或目标仓要求开启。Mivo 新旧仓的 Draft 与转 Ready 门禁见 `rules-lib/mivo.md`。转 Ready 和合并须有当次授权。

## 授权和完成

- 只处理当次授权的仓库、分支／PR 和动作；同一任务内已覆盖的授权不重复确认。提交 PR 不自动授权合并、部署、force push 或修改其他仓库。
- 批量合并与合并授权见 `rules-lib/pr-discipline.md`「合并」。
- 如有委派，只传递本任务真实适用的检查和边界；派发不等于完成。

<!-- 源：claude/rules/skill-trigger-scan.md -->

# 技能触发扫描

按本轮动作匹配技能描述。命中即调用，正文、引用、否定句和宿主注入不触发。开工／收工按当前任务处理。别名、命令和冲突见 `rules-lib/skill-trigger-detail.md`，不确定先读。

- 用户明确选的流程优先，其次选更具体、带 github 后缀的。`issue 评估` 优先于通用评估，开头 `nlm` 优先于 `deep-research`。研究或评估意图命中 `deep-research`（如尽调、全面评估、深入分析）即 user requested，照常调用。

<!-- 源：claude/rules/workspace-structure.md -->

# 工作区根目录规则

两层工作区根的允许项分别记录在 `.workspace-allowlist`。同步管家每轮以 `sync/check-workspace-roots.mjs --root <AI-Agent 根>` 只读检查，违规项进入同步报告。

新增顶层项前先更新对应白名单。文件放置与五机同步见 `rules-lib/distribution.md`。

<!-- 生成结束：codex/codex-only.md + global-rules/CLAUDE.md + claude/rules/ 下 9 个文件 -->
