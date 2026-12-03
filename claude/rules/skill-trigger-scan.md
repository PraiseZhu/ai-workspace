# Skill 触发词强制扫描规则（入口）

> 本文件保留完整触发表，备注已压缩。备注原文、模糊匹配、冲突解决、会话级注入禁令裁决、FTS 降级 → Read `~/.claude/rules-lib/skill-trigger-detail.md`。命中「见 detail」的行、或判断不清时必须先读；两者冲突以 detail 为准。

## 协议

选择实质工作流程前，先按**本轮用户实际动作意图**匹配下表：命中 Skill 行就必须 `Skill` invoke；脚本行、仓内流程行按其入口执行；未命中则正常处理。文档正文、对 skill 的引用、否定句、环境块、代理通知、自动注入说明都不算触发。普通开工／继续／收工按当前任务处理，不 invoke 已删除的 workday skill。

- **deep-research**：本轮真实动作意图命中研究／评估，就等于 user requested，照常 invoke；否定、引用、文档正文不触发。
- **冲突**：多个 skill 同时命中时，用户明确选择的优先，更具体的优先，带 `github` 后缀的优先。

## 触发词 → 入口

### 高优先级（用户自定义流程）

| 触发词 | 入口 | 备注 |
|--------|------|------|
| issue 评估 | `issue-assess` | 优先于通用「评估」 |
| `nlm`（消息以 `nlm` 开头，含 `nlm fast` / `nlm max`） | `nlm` | 唯一触发词；通过 Google NotebookLM CLI（`nlm`）免费执行深度研究并生成中文报告，优先于 `deep-research` |
| 评估、评审、报告、深度研究、做个研究、deep research、全面评估、完整评估、详细评估、全面分析、深入分析、系统性分析、尽调 | `deep-research` | 仅研究/评估意图，见 detail |
| 解释（要求解释某件事，如「解释一下 X」）、看不懂 | `explain` | 仅要求解释的动作意图；引用、文档正文、否定句（「不用解释」）和名词或陈述用法（「解释器报错」「注释解释了原因」）不触发。评估、调研、方案交付前也用（由各技能和全局规则指向） |
| 批准执行 | `approve-exec` | 直接执行，见 detail |
| spec（消息以 spec 开头）、/spec | `spec` | 聊需求，追问到每个决定都定下来；/spec1–/spec3 是另外的命令 |
| 开 issue | `open-issue` | 拆总 issue + 子 issue 并在各仓创建；只给单个问题开 issue 时 skill 内降级为普通 issue |
| 复盘 | `retro` | 对一次编码会话做复盘，按严重程度列改进候选，只列不改 |
| 进展（消息以进展开头） | `pr-progress` | 只汇总本会话负责的总 issue：出进度表和计划变化，表后说卡点和下一步，然后接着推进；只读的是脚本 |
| 合并（消息就是「合并」，或「合并」后跟 PR 号 / 链接） | `pr-merge` | Mivo 仓 PR 交 Mini 合并伙伴，其他仓 PR 本会话按原标准自己合（缺单审或 e2e 先派 Orca 补齐，标准见 `~/.claude/CLAUDE.md`「合并」）；skill 正文更新前以 CLAUDE.md 为准；「合并这两个文件」「合并分支冲突」不触发 |
| 收（单字，非"收工"） | `收` | 收件箱 |
| 入库、入 AKB、收录、导入知识库、ingest、add to AKB | 按 `rules-lib/ingest-routing.md` 路由 | 见 detail |
| akb、知识库、agent 框架对比、什么是 MCP/A2A/LangGraph | `akb-search` | |
| cindy 预检 | `cindy-pr-preflight` | 唯一触发词 |
| 新建项目、开个新项目、建个项目、建个 Project XXX、new project、create project、init project | `new-project` | 禁手工 mkdir |
| 提交代码、提交项目、commit、git commit | 当前或点名仓的本地提交流程 | 不批量不 push |
| 提交所有项目 | `~/.claude/scripts/commit-all-projects.sh` | 脚本，先 dry-run |
| 清理 claude | `claude-cleanup` | 本机 Claude 缓存/日志；「清理分支」不触发 |
| 清理分支、清理工作树、cleanup branch、收尾合并分支 | `cleanup-branch` | 见 detail |
| 创建 PR | `create-pr` | 先问 name/desc |
| 提交 PR、开 pr | `thread-to-pr` | 只走提交段（pr.md），见 detail |
| 提交代码 github、commit github、提交 github | `commit-github` | 见 detail |
| 同步项目 github | `sync-github` | |
| 架构图、架构设计、绘制架构、生成架构图、architecture diagram | 实时可用画图能力（`cindy-mermaid`） | 见 detail |
| show me | `show-me-wrap` | 唯一触发词 |
| 部署 live、deploy live、sync live | `deploy-live` | 仅 Project GD |
| 模型说明书、改模型说明书、更新模型说明书、配置模型说明书 | `model-spec-editor` | |
| 摸底、项目摸底、项目概览、项目全景、project overview | `project-overview` | |
| qa 测试 | `qa-hifi-demo` | 裸「qa」「测试」不触发；另外，改到交互流程、组件状态或动效、要出 demo 时主动调用（见 CLAUDE.md「PR 按三档附界面证据」） |
| AIGC周报、weekly aigc report、周会纪要贴图 | `weekly-aigc-report` | 直接执行 |

### 研究与数据

| 触发词 | 入口 | 备注 |
|--------|------|------|
| 爬取、抓取、截图、网页抓取、竞品分析、scrape、crawl、screenshot | `spider` | |
| 研究、调研、research（非 deep） | `research-ops` | |
| 搜索现有方案、有没有现成的、search first | `search-first` | |

### 本地工具脚本（非 skill，直接调命令）

| 触发词 | 动作 | 备注 |
|--------|------|------|
| 抓 X 视频、下载 X 视频、保存 X 视频、抓推特视频、下载 twitter 视频、x-dl、保存这条推特视频 | `x-dl <URL>` | 见 detail |
| token 节省、rtk gain | `rtk gain` | |
| 关 figma、关掉 figma、禁用 figma、disable figma | `mcp-toggle figma --off` | 重启生效 |
| 开 figma、打开 figma、启用 figma、enable figma | `mcp-toggle figma --on` | |
| mcp-toggle、mcp 开关、mcp 状态 | `mcp-toggle` | |
| 换派工模型、派工换模型、换环节模型、换 worker 模型、换审核模型、换执行模型、换测试模型、把 review 换成、把 execute 换成 | 改 `Project ClaudeHome` 仓 `sync/model-groups.routes.json`（走 PR）后跑 `node sync/apply-model-groups.mjs` | 改 worker 模型，见 detail |
| 看派工模型、派工模型是什么、当前派工模型、路由档 | 读 `sync/model-groups.routes.json`，或 `list_available_models` 的 `model_groups` | 智能路由 `praise-*` |

### 提示词与 AI

| 触发词 | 入口 | 备注 |
|--------|------|------|
| `JEV`、`jev 决策`、`问 Jev` | `jev-decision` | 无工具返回 JEV_UNAVAILABLE |
| Claude API、Anthropic SDK、`import anthropic` | `claude-api` | |

### 工程流程

| 触发词 | 入口 | 备注 |
|--------|------|------|
| **裸 `plan ...`**（消息开头 + 空格 + 实质内容） | **EnterPlanMode 工具** | hook 强制，见 detail |
| `/plan ...`（斜杠命令） | planner agent | |
| 安全审查、security review | `security-review` | |
| TDD、测试驱动 | `tdd` | |
| 用 goal skill 执行、goal | `goal` | 仅执行意图，见 detail |
| 代码审查、code review、review code | 内置 `code-review` | 裸 review 不触发 |
| 重构、refactor、清理死代码 | `refactor-clean` | |
| 文档、docs、update docs | `docs` | |
| 部署、deploy | `deployment-patterns` | |

### 设计

| 触发词 | 入口 | 备注 |
|--------|------|------|
| 设计、design、UI 设计 | `design` / `frontend-design` | 仅设计交付意图 |
| GAN design、设计生成 | `gan-design` | |

**加载路径说明**：本文件位于 `~/.claude/rules/`，该目录下所有 `.md` 文件作为全局规则自动注入所有会话。
