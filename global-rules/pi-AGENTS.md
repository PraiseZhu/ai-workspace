# Pi 全局规则

适用：所有 Pi 会话。本文件是行为与触发入口，不是 skill 正文。

技能文件唯一真源在 `~/AI-Agent/Claude/projects/Project ClaudeHome/skills/`（GitHub 工作台仓 `PraiseZhu/ai-workspace`；`~/.claude/skills` → `~/AI-Agent/Claude/capabilities/source/skills/claude-active` → `installed/`，逐个技能软链到此处；review-pr 来自 `PraiseZhu/Review-PR` 克隆）。
`~/.agents/skills` 里的条目是指向该真源的软链。改技能统一在工作台仓（`Project ClaudeHome`）开分支提 PR；不要拷贝、不要加 `cc-` 前缀。

本机没有 Claude 那种 Skill 工具或 Stop hook。命中触发词后，必须立刻 Read 对应 `SKILL.md` 并按其正文执行。不要凭记忆复述流程。

## 共用工作规则（必读真源）

共用规则入口与按需索引是 `~/AI-Agent/Claude/capabilities/source/global-rules/CLAUDE.md`（= `~/.claude/CLAUDE.md`）。每个会话第一次处理下列事项前，完整读对应真源。路径相对 `~/AI-Agent/Claude/capabilities/source/`。

- 开 PR、推送、转 Ready、合并、修评审意见或改可见界面，读 `rules-lib/pr-discipline.md`。审查分级读 `global-rules/CLAUDE.md`「统一审查分级与修复范围」。界面按三问判档，改前截图在动代码前截。
- 建改 issue 或写 PR 正文读 `global-rules/task-issue-detail.md`。写测试用例与判据读 `global-rules/testing-standard.md`。
- 派工或汇报多个任务进展读 `rules-lib/sessions.md`。跨设备再读 `global-rules/fleet-topology.md`。
- 在 Mivo 仓或服务器工作读 `rules-lib/mivo.md`。

Claude 工具名由 Pi 经 `cindy_mcp_list_tools` / `cindy_mcp_call_tool` 网关调用同名能力。

## Cindy 记忆与工作台共享

- Pi 与 Claude Code、Codex 和 Cindy 工作台的跨会话用户习惯、长期决定和项目事实统一使用 Cindy 记忆（`cindy_memory` MCP）。不把记忆复制到 Pi 运行根或项目仓运行态目录。
- 当前任务依赖用户习惯、历史决定或工作台流程时，先读取可用的 Cindy memory；如果 memory 不可用或读取失败，必须停止依赖 memory 的后续动作并报告失败，不能声称已经继承；任务完全不依赖 memory 时，明确标注未加载后再继续，不能静默假定已继承。用户明确形成稳定、跨会话仍有价值的决定或纠正时，再写回 memory。
- Cindy memory 是被动便签，不会自动触发 skill、同步文件或执行流程；需要实际行为时仍须读取并执行共享 skill、规则、CI、脚本或工作台工具。多步骤进度留在当前 Pi 会话的 plan/todo，不用 memory 代替状态机。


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

派工统一传 Cindy 智能路由 `model_group`（`praise-*`，2026-12-02 用户定）：角色 → 路由的对应表和例外见 `~/.claude/rules/orca-model-routing.md`，路由定义在 `Project ClaudeHome` 仓 `sync/model-groups.routes.json`，禁止凭记忆填模型。未走路由时不用已废弃的 `claude-fable-*`；用户当次点名精确 model id 时改传 `agent` + `model` + `effort`。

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
| 合并（消息就是「合并」，或「合并」后跟 PR 号 / 链接） | `pr-merge`（Mivo 仓 PR 交 Mini 合并伙伴；其他仓 PR 由本会话按原标准自己合，按 `local-review` 档位补齐审查（`praise-review`）或 e2e（`praise-e2e`），无该检查的仓补单审和 e2e，标准见 `rules-lib/pr-discipline.md`「合并」；「合并这两个文件」「合并分支冲突」不触发） |
| 提交 PR、开 pr（本机对话）；Slack `@Cindy` 改动需求 | `thread-to-pr`（本机对话说「提交 PR / 开 pr」读 `~/.claude/skills/thread-to-pr/pr.md` 本机模式，补齐准备包后直接提交、开 PR 并跟进；Slack `@Cindy` 改动需求走 Slack 模式转交 BUILD 主会话，不再等「开 pr」。`submit-pr` 已归档，不 invoke、不恢复；提交不等于授权合并） |
| 提交代码 github、commit github、提交 github | `commit-github` |
| 同步项目 github | `sync-github` |
| 部署 live、deploy live、sync live | `deploy-live` |
| 模型说明书、改模型说明书、更新模型说明书、配置模型说明书 | `model-spec-editor` |
| 摸底、项目摸底、项目概览、项目全景、project overview | `project-overview` |
| qa 测试 | `qa-hifi-demo`（裸「qa」「测试」不触发；另外，界面改动的三问任一为「是」（部件多了、少了或换了样子；进出另一个界面；要连续几步才看到结果）时主动调用（见 `rules-lib/pr-discipline.md`「PR 按三档附界面证据」）） |
| AIGC周报、weekly aigc report、周会纪要贴图 | `weekly-aigc-report` |
| show me | `show-me-wrap` |

「收」（单字，非「收工」）在 Claude 走收件箱 skill `收`。Pi 无该 live skill，不要发明替代流程。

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
| 设计、design、UI 设计 | `design` / `frontend-design`（按上下文选） |
| issue 评估 | `issue-assess`（GitHub issue 事实与代码评估；优先于通用「评估」；按当前已注册入口读取） |
| 代码审查、code review、review code | 无 Claude 内置 `code-review` 时读改动给意见；GitHub PR 走 `review-pr` |
| 提交代码、提交项目、commit、git commit（无 github 后缀） | 当前目录是 git 仓则按该仓规范提交；不要当成已删除的 `commit-projects` |
| 公众号、推文、微信文章、微信排版、草稿箱 | `wewrite` |
| 抓推特、读推文、这条推特、tweet | `tweet` |
| 用 goal skill 执行、goal、追求目标、目标模式 | `goal`（本轮动作是执行目标时；否定、讨论/引用不触发。立刻 Read `/Users/praise/.agents/skills/goal/SKILL.md`） |
| 派 worker、create_worker、create_workers、派 sub | `orca-fanout`（派工传智能路由 `model_group`（`praise-*`），对应表见 `~/.claude/rules/orca-model-routing.md`，禁止凭记忆填模型） |

表中 skill 若 `~/.claude/skills/<name>/SKILL.md` 不存在：明说该 skill 不在 live，停止，不要用过期副本或其它名字顶替。

普通“开工／继续任务／收工”按当前任务恢复必要上下文或总结，不强制日报、全项目扫描、清理或推送。已有明确任务则继续已授权工作，不先停在开工简报等待二次选择。`workday-sod`／`workday-eod` 已删除，不要读取。

## 技能发现

Pi 会读 `~/.agents/skills` 与 `~/.pi/agent/skills`。`settings.json` 的 `skills` 再挂上 `~/.claude/skills`。不要往 `~/.pi/agent/skills` 拷文件。
