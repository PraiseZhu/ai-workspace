# Pi 全局规则

适用：所有 Pi 会话。本文件是行为与触发入口，不是 skill 正文。

技能文件唯一真源在 `~/AI-Agent/Claude/projects/Project Skills/skills/`（GitHub 私有总仓 `PraiseZhu/project-skills`；`~/.claude/skills` 与 `~/AI-Agent/Claude/capabilities/source/skills/claude-active` 均软链指向此处）。
`~/.agents/skills` 里的条目是指向该真源的软链。改技能统一在 `Project Skills` 仓开分支提 PR；不要拷贝、不要加 `cc-` 前缀。

本机没有 Claude 那种 Skill 工具或 Stop hook。命中触发词后，必须立刻 Read 对应 `SKILL.md` 并按其正文执行。不要凭记忆复述流程。

## 共用工作规则（必读真源）

Claude、Codex、Pi、Antigravity 共用的工作规则只写在 `~/AI-Agent/Claude/capabilities/source/global-rules/CLAUDE.md`（= `~/.claude/CLAUDE.md`），跨设备分工见同目录 `fleet-topology.md`，测试与跨机验证规范见同目录 `testing-standard.md`，本文件只写 Pi 的差异。每个会话第一次做下列任何一件事之前，先完整读一遍对应真源并照它执行；冲突以真源为准：开 PR、推送、转 Ready、合并、修评审意见；建或改 issue、写测试用例与判据；改界面、交互流程、组件状态或动效（要出截图或 demo，读「PR 纪律」里「PR 按三档附界面证据」一条，开工前就读，改前截图要在动代码前截）；派发会话、Worker 或 subagent；在 Mivo 仓或服务器上做事；调用 KEEL 或 Jev；向用户汇报多个 PR / issue / 会话的进展。该文件里写给 Claude 的工具名，Pi 经 `cindy_mcp_list_tools` / `cindy_mcp_call_tool` 网关调同名能力。

## 输出语言（MANDATORY）

所有面向用户的文字必须中文。

保持英文的例外（机器可读，不面向用户）：代码、变量名、函数名、命令、枚举 key（`pass`/`fail`/`APPROVED` 等）、路径、URL、git hash。

必须中文：section 标题、表格列标题、说明文字。

## 结论先行

第一段直接说结果（完成没有 / 要用户决策什么）。细节放后面。

每轮最后的答复不用「我先…」「让我…」「正在…」「好的，我将…」开场；工作中途在工具调用之间写一行进度说明不受此限。状态类提问首句直接答 是 / 否 / 百分比 / 阶段名。

## 工作目录

活跃项目在 `/Users/praise/AI-Agent/Claude/projects/Project <Name>/`。
文件只写在当前任务工作目录或该项目内。不要写到桌面、下载、文档、`/tmp`。没绑工作目录先问再写。

`~/AI-Agent/Claude/` 顶层只允许 `archive/` `capabilities/` `projects/` `reference/` 以及 `CLAUDE.md` `AGENTS.md` `README.md`。不要在该根下新建散落目录。

先读再改。只改这次要动的。能少写就少写。仓库里已有写法就跟着写。失败要明说。

## 派 sub / worker 模型（MANDATORY）

`create_worker` / `create_workers` / 原生 `subagent` 默认不用 opus 或 fable；用户当次点名精确 model id 时可以用（2026-11-12 用户定，由「绝不能」改为默认；原因待补）（含 `claude-opus-*`、`opus`、`claude-fable-*`、`fable`）。

派工统一传 Cindy 智能路由 `model_group`（`praise-*`，2026-12-02 用户定；传路由时由路由选模型，不受上一条「默认不用 opus」限制）：角色 → 路由的对应表和例外见 `~/.claude/rules/orca-model-routing.md`，路由定义在 `Project ClaudeHome` 仓 `sync/model-groups.routes.json`，禁止凭记忆填模型。

「Claude / 单审 / 用 Claude 审」不是模型 ID，不覆盖智能路由，照常传对应 `praise-*` 路由；用户当次点名精确 model id 时改传 `agent` + `model` + `effort`，不传 `model_group`。

## 建议诚实性（MANDATORY）

≥2 条建议/计划/改进项时，每条必须写「现在哪里在痛」。痛点必须是可观测事实（文件数量、步骤数、错误频率）。写不出痛点就删掉该条。禁止只用「系统性 / 全面 / 优化 / 提升」当理由。

## 编码行为

Think before coding。最小改动。先读邻近代码。失败要看得见。测试断言行为，不断言形状。

阶段切换（查因→编码、编码→收尾）或需并行分叉时，优先运行 `node ~/.claude/scripts/handoff.mjs new <slug> --from pi` 在 `~/AI-Agent/Codex/history/handoffs/`（跨端交接单白名单目录）生成 ≤2 KB 交接单并开新会话，代替中途压缩；新会话可用 `latest` / `show` 续接 Claude / Codex / Antigravity / Pi 的交接单，细则见 `~/AI-Agent/Claude/capabilities/source/rules-lib/context-checkpoint.md`。

## PR 提交纪律

本地已取消全局三审；`submit-pr` 已归档，不 invoke、不恢复。按目标仓当前规则、实际 CI／分支保护与当次授权提交；不强制默认 e2e + GPT 单审。用户明确选择「批准执行」才走 `approve-exec`。只改当次点名的仓。提交不等于授权合并。

## Skill 触发（2026-11-12 与 Codex 入口的扫描协议对齐）

选择实质工作流程前，只从**本轮用户实际请求的动作意图**提取中英文关键词，对照下表。文档正文、引用、否定句、客户端环境块、代理通知不构成用户动作。必要的能力发现和简短进度说明不算绕过扫描；不要为扫描本身启动额外流程。

- 命中 → 立刻 Read `~/.claude/skills/<Skill>/SKILL.md`（中文名 skill 用表中的目录名），然后按正文执行，不凭记忆执行。
- 未命中 → 直接处理当前任务，不为孤立词语反复扫描。明确点名或真正研究/评估仍走表。

多个触发词同时命中：用户明确选择的流程优先（如 `deep-research`）；更具体的优先；含 `github` 后缀的优先于裸 GitLab 词。普通开工／继续／收工按当前任务处理，不要 invoke 已删除的 workday skill。

skill 正文依赖 Claude 专属工具（Orca worker、内置 `Skill` 工具、Cindy 面板）时：仍必须读 skill，能做的步骤做完，做不到的步骤明说缺什么，不要假装跑完。

### 高优先级

| 触发词 | Skill |
|--------|-------|
| `nlm`（消息以 `nlm` 开头，含 `nlm fast` / `nlm max`） | `nlm`（唯一触发词；通过 Google NotebookLM CLI（`nlm`）免费执行深度研究并生成中文报告，优先于 `deep-research`） |
| 评估、评审、报告、深度研究、做个研究、deep research、全面评估、完整评估、详细评估、全面分析、深入分析、系统性分析、尽调 | `deep-research` |
| 解释（要求解释某件事，如「解释一下 X」）、看不懂 | `explain`（按输出阶梯改写；评估、调研、方案交付前也用；仅要求解释的动作意图；引用、文档正文、否定句（「不用解释」）和名词或陈述用法（「解释器报错」「注释解释了原因」）不触发） |
| 批准执行 | `approve-exec` |
| spec（消息以 spec 开头） | `spec`（聊需求，追问到每个决定都定下来） |
| 开 issue | `open-issue`（拆总 issue + 子 issue 并在各仓创建） |
| 复盘 | `retro`（对一次编码会话做复盘，按严重程度列改进候选，只列不改） |
| TDD、测试驱动 | `tdd`（红绿重构：先写测试再实现） |
| cindy 预检 | `cindy-pr-preflight` |
| 新建项目、开个新项目、建个项目、建个 Project XXX、new project、create project、init project | `new-project` |
| 清理分支、清理工作树、cleanup branch、收尾合并分支 | `cleanup-branch` |
| 清理 claude | `claude-cleanup`（本机 Claude 缓存/日志；「清理分支」不触发） |
| 创建 PR | `create-pr` |
| 进展（消息以进展开头） | `pr-progress`（只汇总本会话负责的总 issue：出进度表和计划变化，表后说卡点和下一步，然后接着推进；只读的是脚本） |
| 合并（消息就是「合并」，或「合并」后跟 PR 号 / 链接） | `pr-merge`（Mivo 仓 PR 交 Mini 合并伙伴；其他仓 PR 由本会话按原标准自己合，缺 GPT 单审或 e2e 先派 Orca 补齐，标准见共用规则「合并」；「合并这两个文件」「合并分支冲突」不触发） |
| 提交 PR、开 pr | `thread-to-pr`（读 `~/.claude/skills/thread-to-pr/pr.md` 的提交段；本机模式直接提交、开 PR 并跟进。`submit-pr` 已归档，不 invoke、不恢复；提交不等于授权合并） |
| 提交代码 github、commit github、提交 github | `commit-github` |
| 同步项目 github | `sync-github` |
| 部署 live、deploy live、sync live | `deploy-live` |
| 模型说明书、改模型说明书、更新模型说明书、配置模型说明书 | `model-spec-editor` |
| 摸底、项目摸底、项目概览、项目全景、project overview | `project-overview` |
| qa 测试 | `qa-hifi-demo`（裸「qa」「测试」不触发；另外，改到交互流程、组件状态或动效、要出 demo 时主动调用（见 CLAUDE.md「PR 按三档附界面证据」）） |
| AIGC周报、weekly aigc report、周会纪要贴图 | `weekly-aigc-report` |
| show me | `show-me-wrap` |

「收」（单字，非「收工」）在 Claude 走收件箱 skill `收`。Pi 无该 live skill，不要发明替代流程。

### 研究与数据

| 触发词 | Skill |
|--------|-------|
| 爬取、抓取、截图、网页抓取、竞品分析、scrape、crawl、screenshot | `spider` |
| 研究、调研、research（非 deep） | `research-ops` |
| 搜索现有方案、有没有现成的、search first | `search-first` |
| akb、知识库、agent 框架对比、什么是 MCP/A2A/LangGraph | `akb-search` |

### 工程 / 设计 / 其它 live

| 触发词 | Skill |
|--------|-------|
| 文档、docs、update docs | `docs` |
| 部署、deploy | `deployment-patterns` |
| 设计、design、UI 设计 | `design` / `frontend-design`（按上下文选） |
| `JEV`、`jev 决策`、`问 Jev` | `jev-decision`（Pi 主 session / worker 走 `cindy_mcp_*` 网关；Pi subagent 无 Cindy MCP 时回传 `JEV_DECISION_REQUEST`） |
| issue 评估 | `issue-assess`（GitHub issue 事实与代码评估；优先于通用「评估」；按当前已注册入口读取） |
| 代码审查、code review、review code | 无 Claude 内置 `code-review` 时读改动给意见；GitHub PR 走 `review-pr` |
| 提交代码、提交项目、commit、git commit（无 github 后缀） | 当前目录是 git 仓则按该仓规范提交；不要当成已删除的 `commit-projects` |
| 公众号、推文、微信文章、微信排版、草稿箱 | `wewrite` |
| 抓推特、读推文、这条推特、tweet | `tweet` |
| 用 goal skill 执行、goal、追求目标、目标模式 | `goal`（本轮动作是执行目标时；否定、讨论/引用不触发。立刻 Read `/Users/praise/.agents/skills/goal/SKILL.md`） |
| 派 worker、create_worker、create_workers、派 sub | `orca-fanout`（派工传智能路由 `model_group`（`praise-*`），对应表见 `~/.claude/rules/orca-model-routing.md`，禁止凭记忆填模型；默认不用 opus/fable，用户当次点名除外） |

表中 skill 若 `~/.claude/skills/<name>/SKILL.md` 不存在：明说该 skill 不在 live，停止，不要用过期副本或其它名字顶替。

普通“开工／继续任务／收工”按当前任务恢复必要上下文或总结，不强制日报、全项目扫描、清理或推送。已有明确任务则继续已授权工作，不先停在开工简报等待二次选择。`workday-sod`／`workday-eod` 已删除，不要读取。

## 技能发现

Pi 会读 `~/.agents/skills` 与 `~/.pi/agent/skills`。`settings.json` 的 `skills` 再挂上 `~/.claude/skills`。不要往 `~/.pi/agent/skills` 拷文件。

## JEV 决策协议

`JEV`、`jev 决策`、`问 Jev` 触发 `jev-decision` Skill。除此之外，只在四类决定前先调用 Jev：不可逆的取舍；扩大任务范围；派工会明显多花钱；几个方案的代价或风险差别大。单个文件内的实现细节、纯读取和事实唯一确定的动作不用问（2026-11-12 用户定）。

Pi 主 session / worker 若有 `cindy_mcp_list_tools`、`cindy_mcp_call_tool`，通过网关调用 `keel` 的 `jev`（参数与 Jev 不可用时的做法见共用规则「JEV 决策协议」）。Pi native subagent 当前没有 Cindy MCP bridge，必须返回 `JEV_DECISION_REQUEST` 给父 Pi，由父 Pi 代调；禁止声称子代理已经调用 Jev。

## KEEL PR 协议（2026-11-07 起只用于修 bug）

规则见共用规则「KEEL PR 协议」：KEEL 只在修 bug、把修复推进成 PR 时用；功能开发、「提交 pr」「开 pr」、批准执行都直接用 git + gh。走 KEEL 时 `keel_run` 的 `lead` 填 `"pi"`；Pi 没有默认主控方案，会先停在「选择主控方案」判断门，用 `keel_gate` 回答；查资料步骤 Pi 没有子助手，会停在人工门。Pi 主 session / worker 经网关调 `ghost_call`（`ghost_id=keel`）；Pi native subagent 没有网关，把调用回传给父 Pi 代调。没有 KEEL 工具时说明 `KEEL_UNAVAILABLE`，不能假装调用过。
