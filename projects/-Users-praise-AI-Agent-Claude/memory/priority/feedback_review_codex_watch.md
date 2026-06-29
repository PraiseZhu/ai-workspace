---
name: /review 必须走 Codex watch
description: /review 的 cross-review 必须通过 codex-send-wait 发给 Codex watch，不可用本地 agent 代替
type: feedback
originSessionId: eb982cbc-9095-42ff-9ef0-cd907e774c94
---
/review 的 cross-review 通道是 Codex watch（通过 `codex-send-wait`），不是本地 subagent。

**Why:** `/ask codex` 已全部删除。用户建立了 Codex watch session 作为独立审查通道。用本地 code-reviewer agent 代替等于自己审自己，失去了外部独立视角的价值。

**How to apply:** 执行 `/review` 时，按 `~/.claude/commands/review.md` 流程：生成 Review Capsule → `codex-send-wait` 发给 watch → 等回传结果。`skills/review/references/flow.md` 已同步更新。如果 watch 不可用，走 TEMPORARY_DEGRADED_MODE（警告 + 不假装通过），不降级为本地 agent 审查。
