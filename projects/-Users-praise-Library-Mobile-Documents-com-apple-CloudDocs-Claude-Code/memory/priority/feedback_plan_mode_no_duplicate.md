---
name: Plan mode 不重复输出计划正文
description: ExitPlanMode 时不要先 Write plan 文件再把同一内容传给 ExitPlanMode，避免审批 UI 夹心显示
type: feedback
originSessionId: 810273a2-b958-4f2f-b4f2-91399a6bc31b
---
普通 plan mode 结束时，默认方案 2：不写 plan 文件，只通过 ExitPlanMode 提交计划正文进入审批 UI。

**Why:** 如果先 Write ~/.claude/plans/*.md 写完整计划，再在 ExitPlanMode 中传同一完整计划，审批界面会出现"计划正文 + 审批菜单 + 同一计划正文预览"的夹心重复显示。同一轮 transcript 中不得同时出现 Write(plan file) + plan_file_reference + ExitPlanMode 三者携带同一完整计划。

**How to apply:**
- 默认采用方案 2：不写 plan 文件，直接 ExitPlanMode 提交审批
- 如确实需要持久化计划文件（方案 1）：先 Write plan 文件，但 ExitPlanMode 只提交简短摘要，不重复完整正文
- `/review` 保留手动触发，不自动 review
