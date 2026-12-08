# Rules Library — 按需加载索引

> 本目录文件**不**自动注入到 Claude Code session。
> Agent 需要时通过 Read 工具按路径加载,或由 Skill SKILL.md 显式引入。

## 工作流 / 元规则（2026-05-08 Phase B 新增）

| 文件 | 触发场景 |
|------|---------|
| [auto-harvest.md](auto-harvest.md) | 任务完成 / 关键决策沉淀 — 知识自动沉淀规则（写入 `cindy_memory`） |
| [todo-lifecycle.md](todo-lifecycle.md) | 任务完成更新待办 — 待办状态机 + L0 hook 文档 |
| [project-versioning.md](project-versioning.md) | new-project / commit-github / 批量提交脚本触发时 — 提交规范 + 三道闸 |
| [project-structure.md](project-structure.md) | new-project skill 触发时 — 项目目录约定 |
| [agentic-session.md](agentic-session.md) | 用户对执行方式表达不满 / 弱规则升级 / 规则迭代触发 |
| [llm-version-discipline.md](llm-version-discipline.md) | AKB 项目换模型 / 换 GGUF / 改 llama-swap 时 |
| [compact-contract.md](compact-contract.md) | compaction 发生 / context 压缩 / 上下文过长 |
| [context-checkpoint.md](context-checkpoint.md) | 阶段切换（查因→编码、编码→收尾）/ 并行分叉 / 用户说「交接单」「换新会话」「存档」「checkpoint」 / 同一问题修 3 次 — 四端通用阶段交接单（`node ~/.claude/scripts/handoff.mjs`，写 `<AI_AGENT_ROOT>/Codex/history/handoffs/`） |

## 共用工作规则

| 文件 | 触发场景 |
|------|---------|
| [pr-discipline.md](pr-discipline.md) | 开 PR、CI、转 Ready、合并或界面证据 |
| [sessions.md](sessions.md) | 独立任务会话（含 lead 与执行会话命名）、委派、接力、归档或进展汇报 |
| [distribution.md](distribution.md) | 目录与文件放置、规则与技能装配、跨机同步 |
| [env-pitfalls.md](env-pitfalls.md) | 设备工具预检、GitHub 身份、终端或工具问题 |
| [mivo.md](mivo.md) | Mivo PR 生命周期或服务器操作 |
| [code-style.md](code-style.md) | 无项目约定时新增或实质改写代码 |
| [agent-dispatch-detail.md](agent-dispatch-detail.md) | Claude 专用子代理、X/Twitter、派工网关和归档 |
| [orca-model-routing-detail.md](orca-model-routing-detail.md) | 跨电脑新建执行会话、点名模型、排查和修改路由 |
| [skill-trigger-detail.md](skill-trigger-detail.md) | 技能别名、优先级、模糊匹配与降级 |
| [skill-description-style.md](skill-description-style.md) | 新建或修改技能的 description |

## AKB / 入库相关

| 文件 | 触发场景 |
|------|---------|
| [akb-ingest-gate.md](akb-ingest-gate.md) | 入库时(写 AKB/ 文件前) — 7 项强制门控 G1-G7 |
| [akb-prefetch-protocol.md](akb-prefetch-protocol.md) | 新功能任务前的知识预读 — L1/L2/L3 三层阅读 |
| [ingest-routing.md](ingest-routing.md) | 用户说"入库"时的路由决策 — 知识库/工具库分流 |

## 通用底层规则(语言无关)

| 文件 | 触发场景 |
|------|---------|
| [common/agents.md](common/agents.md) | 多 agent 编排 / 并行任务 |
| [common/development-workflow.md](common/development-workflow.md) | 完整功能开发流程(研究→TDD→审查→提交) |
| [common/hooks.md](common/hooks.md) | hook 设计 / TodoWrite 最佳实践 |
| [common/patterns.md](common/patterns.md) | 设计模式(骨架项目、仓储、API 信封) |
| [common/performance.md](common/performance.md) | 模型选择 / 上下文窗口 / 扩展思考 |
| [common/security.md](common/security.md) | 安全检查清单 / 密钥管理 |
| [common/testing.md](common/testing.md) | 测试覆盖率 80% / TDD 工作流 |
| [common/coding-style.md](common/coding-style.md) | 编码风格 / 不可变性 / 错误处理 / 代码质量检查 |
| [common/git-workflow.md](common/git-workflow.md) | commit 格式 / PR 工作流 / git 操作规范 |

## 前端 / Web

| 文件 | 触发场景 |
|------|---------|
| [web/coding-style.md](web/coding-style.md) | 前端项目编码风格(CSS tokens / 语义 HTML) |
| [web/design-quality.md](web/design-quality.md) | 前端设计质量门控 / 反模板策略 |
| [web/hooks.md](web/hooks.md) | 前端 hook 配置(Prettier/ESLint/tsc) |
| [web/patterns.md](web/patterns.md) | 前端组件模式(compound / 状态管理) |
| [web/performance.md](web/performance.md) | Core Web Vitals / Bundle Budget |
| [web/security.md](web/security.md) | CSP / XSS 防护 / HTTPS 头 |
| [web/testing.md](web/testing.md) | 视觉回归 / E2E / 跨浏览器 |

## 基础设施 / 运维

| 文件 | 触发场景 |
|------|---------|
| [skill-backup.md](skill-backup.md) | skill/rule 真源位置 / 跨机同步异常 / 手动装配（`apply-harness-live.mjs`） |
| [memory-zones.md](memory-zones.md) | 旧本地文件记忆目录的只读历史说明（现行记忆走 `cindy_memory`） |
