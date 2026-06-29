---
name: 落地版 PRD 强制 Extended Thinking
description: 执行落地版 PRD (P2b-P3) 时强制 EnterPlanMode + Extended Thinking 最大 budget
type: feedback
---

落地版 PRD（P2b + P3）执行时，必须使用 EnterPlanMode + Extended Thinking（最大 thinking budget 31,999 tokens）。

**Why:** 落地版 PRD 涉及四视角交叉质询、Rubric C 评审、E1-E17 验证等高复杂度推理，需要 plan mode 结构化输出 + 最大 thinking 深度确保质量。

**How to apply:**
- P2b 开始前调用 EnterPlanMode
- Extended Thinking 保持开启不得关闭
- P3 验证同样在 Plan Mode 下完成
- P3 通过后 ExitPlanMode，进入 P4 派发
- 概念版 PRD（P2a）不强制
