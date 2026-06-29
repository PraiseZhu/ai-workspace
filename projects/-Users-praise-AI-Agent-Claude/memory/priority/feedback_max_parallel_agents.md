---
name: /gd plan 和 /gd execute 子 agent 并发上限 2 个
description: /gd plan 写 step plan 和 /gd execute 执行任务时，同时 dispatch 子 agent 最多 2 个，超过必须分批
type: feedback
originSessionId: fa510280-d364-4aa5-8de1-8d875a023dd4
---
`/gd plan` 和 `/gd execute` 阶段，同时发出的子 agent 最多 2 个，超出必须分批顺序执行。

**Why:** 用户明确的 /gd 流程硬规则。2026-05-12 执行 /gd plan 时一次性并行 dispatch 7 个子 agent 写 step plan，违反了并发上限。

**How to apply:** `/gd plan` 写 step plan 或 `/gd execute` 派发执行任务时，每批最多 2 个子 agent 并行。例如 7 个独立 step plan → 分 4 批（2+2+2+1）顺序执行。这是 /gd 流程专属规则，不影响其他场景的 agent 使用。
