---
name: "收"是收件箱，不是收工
description: 单字"收"触发收件箱处理(pending.json)，绝不是EOD收工流程。"收工"才是EOD。
type: feedback
---

单字"收"= 收件箱处理（读取 ~/.claude/inbox/pending.json 中的投递文件）。
"收工"= EOD 收工流程（workday-eod skill）。

**Why:** 用户有一个插件会将文件投递到 pending.json，用户发送"收"表示要接收和查看这些文件。之前错误地将"收"路由到 workday-eod skill，导致启动了完全无关的收工流程。

**How to apply:** 看到单字"收"时，调用 `收` skill（收件箱处理），绝不调用 `workday-eod`。只有明确说"收工"、"下班"、"EOD"等完整词汇时才触发 EOD。
