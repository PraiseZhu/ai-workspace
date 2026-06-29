---
name: 全局模型路由规则
description: Agent 调用必须按任务类型选模型：方案设计→Opus，探索→Haiku，构建/安全→Sonnet
type: feedback
originSessionId: a1957d3c-d1ca-4557-a5f5-007fba74089b
---
方案/架构设计走 Opus，探索类走 Haiku，构建错误/安全审查走 Sonnet。每次 Agent 调用必须显式带 model 参数，禁止全局默认 Opus。

**Sonnet 4.6 上下文**：API 中有 claude-sonnet-4-6 的 1M token 上下文版本（非默认 200k），长上下文代码任务可考虑使用。

**Why:** 成本控制 + 能力匹配。Opus 用于需要深度推理的场景，简单搜索不值得用 Opus。

**How to apply:** 派发 Agent 时根据任务类型查路由表选模型。
