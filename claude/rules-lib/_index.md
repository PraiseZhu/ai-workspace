# Rules Library — 按需加载索引

> 本目录文件**不**自动注入到 Claude Code session。
> Agent 需要时通过 Read 工具按路径加载,或由 Skill SKILL.md 显式引入。

## 工作流 / 元规则（2026-05-08 Phase B 新增）

| 文件 | 触发场景 |
|------|---------|
| [auto-harvest.md](auto-harvest.md) | 任务完成 / 关键决策沉淀 — 知识自动沉淀规则（写入 `cindy_memory`） |
| [project-versioning.md](project-versioning.md) | new-project / commit-github / 批量提交脚本触发时 — 提交规范 + 三道闸 |
| [project-structure.md](project-structure.md) | new-project skill 触发时 — 项目目录约定 |
| [agentic-session.md](agentic-session.md) | 用户对执行方式表达不满 / 弱规则升级 / 规则迭代触发 |
| [llm-version-discipline.md](llm-version-discipline.md) | AKB 项目换模型 / 换 GGUF / 改 llama-swap 时 |
| [compact-contract.md](compact-contract.md) | compaction 发生 / context 压缩 / 上下文过长 |
| [context-checkpoint.md](context-checkpoint.md) | 用户要求保存进度、确需换环境或交接时使用四端通用的 `handoff.mjs`。普通阶段变化在当前会话继续 |
| [decision-source.md](decision-source.md) | 读写长期规则与记忆、压缩或恢复时核对决定来源、范围及替代关系 |
| [decision-corrections.md](decision-corrections.md) | 归属方只读核对、逐条追加更正错误规则与记忆、实际回读及并发回退 |

## 共用工作规则

| 文件 | 触发场景 |
|------|---------|
| [pr-discipline.md](pr-discipline.md) | 开 PR、CI、转 Ready、合并或界面证据 |
| [sessions.md](sessions.md) | 独立任务会话（含 lead 与执行会话命名）、委派、接力、归档或进展汇报、创作交付 |
| [distribution.md](distribution.md) | 目录与文件放置、规则与技能装配、跨机同步 |
| [env-pitfalls.md](env-pitfalls.md) | 设备工具预检、GitHub 身份、终端或工具问题 |
| [mivo.md](mivo.md) | Cindy 对话与画布媒体计划、Iris 配方、样片升档，或 Mivo PR 生命周期或服务器操作、插件打包验版或画布出图前 |
| [visual-creative.md](visual-creative.md) | 出图、改图、角色形象等视觉创作，或转派这类任务 |
| [restricted-executor.md](restricted-executor.md) | 对受限模型（Opus 5.6）派发隔离创作任务、核验隔离准入、独立交付核验或回退时 |
| [code-style.md](code-style.md) | 无项目约定时新增或实质改写代码 |
| [agent-dispatch-detail.md](agent-dispatch-detail.md) | Claude 专用子代理、X/Twitter 和派工网关 |
| [orca-model-routing-detail.md](orca-model-routing-detail.md) | 跨电脑新建执行会话、点名模型、排查和修改路由 |
| [skill-trigger-detail.md](skill-trigger-detail.md) | 技能别名、优先级、模糊匹配 |
| [skill-description-style.md](skill-description-style.md) | 新建或修改技能的 description |

## 通用底层规则(语言无关)

| 文件 | 触发场景 |
|------|---------|
| [common/agents.md](common/agents.md) | 多 agent 编排 / 并行任务 |
| [common/hooks.md](common/hooks.md) | hook 设计 / TodoWrite 最佳实践 |
| [common/performance.md](common/performance.md) | 模型选择 / 上下文窗口 / 扩展思考 |
| [common/security.md](common/security.md) | 安全问题响应 / 轮换暴露的密钥 |
| [common/code-review.md](common/code-review.md) | 代码审查与安全审查触发标准 |
| [common/git-workflow.md](common/git-workflow.md) | commit 格式 / PR 工作流 / git 操作规范 |

## 前端 / Web

| 文件 | 触发场景 |
|------|---------|
| [web/coding-style.md](web/coding-style.md) | 前端项目编码风格(CSS tokens / 语义 HTML) |
| [web/hooks.md](web/hooks.md) | 前端 hook 配置(Prettier/ESLint/tsc) |
| [web/performance.md](web/performance.md) | Core Web Vitals / Bundle Budget |
| [web/security.md](web/security.md) | CSP / XSS 防护 / HTTPS 头 |

## 基础设施 / 运维

| 文件 | 触发场景 |
|------|---------|
| [skill-backup.md](skill-backup.md) | skill/rule 真源位置 / 跨机同步异常 / 手动装配（`apply-harness-live.mjs`） |
