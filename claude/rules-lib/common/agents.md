# 代理编排

## 可用代理

位于 `~/.claude/agents/`：

| 代理 | 用途 | 何时使用 |
|-------|---------|------------|
| planner | 实现规划 | 复杂功能、重构 |
| architect | 系统设计 | 架构决策 |
| tdd-guide | 测试驱动开发 | 用户明确要求 TDD，或项目门禁规定 |
| code-reviewer | 代码审查 | 功能 PR、安全敏感、或用户明确要求 |
| security-reviewer | 安全分析 | 实际安全风险或用户明确要求 |
| build-error-resolver | 修复构建错误 | 构建失败时 |
| e2e-runner | E2E 测试 | 关键用户流程 |
| refactor-cleaner | 死代码清理 | 代码维护 |
| doc-updater | 文档 | 更新文档 |
| rust-reviewer | Rust 代码审查 | Rust 项目 |

## 何时使用代理

按复杂度、实际风险、项目门禁、用户明确要求选用。普通新功能不默认派 tdd-guide 或写完即 code-reviewer。
1. 跨模块/复杂功能，或用户明确要求计划 - **planner**
2. 功能 PR、认证/支付/用户数据等安全敏感、或用户明确要求审查 - **code-reviewer**
3. 用户明确要求 TDD，或项目门禁规定先写测试 - **tdd-guide**
4. 用户明确要求架构决策 - **architect**

## 并行任务执行

仅当已经确定需要多个 agent、且已选定委派方式之后，对彼此独立的那些委派才并行。普通小任务不要自动开多席。

用户点名 native subagent 就用一次性 native sub，点名 Orca worker 就用 Orca；二者不互相冒充。未点名、也不需要多 agent 时，本会话直接做完。

## 多视角分析

复杂问题需要不同视角时，先在本会话分别检查下列方面；已决定委派且符合用户／宿主路由时才开对应子代理，不默认凑齐五个角色：
- 事实审查者
- 高级工程师
- 安全专家
- 一致性审查者
- 冗余检查者
