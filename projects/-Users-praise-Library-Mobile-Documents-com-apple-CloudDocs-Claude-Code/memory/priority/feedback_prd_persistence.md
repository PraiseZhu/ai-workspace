---
name: PRD 必须持久化到文件
description: PRD 流程中的产出必须写入 docs/prd/ 文件，不可仅在对话中完成
type: feedback
---

PRD 文档必须写入 `docs/prd/<YYYY-MM-DD>-<slug>.md`，不可仅在对话内联完成。

**Why:** 用户要求查看 PRD 时发现没有文件，只在对话中做了，用户非常不满。对话上下文会被压缩丢失，PRD 作为跨会话可追溯的执行依据必须持久化。

**How to apply:** P3 验证通过后、P4 派发前，确认 PRD 文件已写入磁盘。P5 审查结果和 P7 交付报告也应追加到同一文件中。
