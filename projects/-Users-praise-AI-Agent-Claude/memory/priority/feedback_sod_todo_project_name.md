---
name: SOD 待办带项目名
description: 开工简报的待办事项每条都要标注对应的项目名称
type: feedback
---

SOD 开工简报中的待办事项，每条都必须带上对应的项目名称。

**Why:** 用户管理多个项目，待办列表不标项目名会分不清归属。

**How to apply:** SOD-7 输出待办时，每条格式为 `[项目名] 任务描述`，项目名从 context-digest 的 todos 或 projects 中推断。
