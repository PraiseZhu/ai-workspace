---
name: ref-goal-prompt-templates
description: /goal 两种场景的提示词模板 — A.执行已批准计划 B.Review后修正
metadata:
  type: reference
---

## A. 执行已确定计划的 /goal

```
/goal Execute <PLAN_REF> until the plan success criteria are met: every SC-* in the approved plan has PASS evidence shown in this transcript; every deliverable declared by the plan exists; all changes stay within owned_paths and outside forbidden_paths; no NON_GOALS or hard_stop boundaries are violated; final report lists changed files, SC PASS/FAIL evidence, residual risks, and whether the plan is ready for review. Stop after <N> turns or any hard_stop and report blockers.
```

执行上下文：
- 权威根目录：`<PROJECT_ROOT>`
- 权威计划：`<PLAN_REF>`
- 执行规则：只执行已批准计划，不重写计划，不扩大 scope；按 plan 的 Step/SC 顺序推进。
- 最终状态源：`<如果计划指定 aggregate-final.json/closure.json/report.json，就填；没有则写"以计划 SC-* 为准">`
- 硬边界：`<NON_GOALS / forbidden_paths / no commit / no install / no live runtime>`
- 输出要求：最终必须给 SC 表、验证命令或路径证据、changed files、未完成项、下一步。

---

## B. Review 后自动修正的 /goal

```
/goal Fix the reviewed work until the review decision can become APPROVED: resolve every P1/P2 finding from <REVIEW_REF>; do not change unrelated scope; after each fix rerun the finding's verify command/path/assertion; final output shows each finding mapped to fix, validation evidence, remaining residual risks, and final readiness for re-review. Stop after <N> turns or any hard_stop, degraded review, timeout, schema failure, or forbidden path risk and report blockers.
```

执行上下文：
- 权威根目录：`<PROJECT_ROOT>`
- 权威计划：`<PLAN_REF>`
- 权威 review：`<REVIEW_REF 或本窗口最新 review 反馈>`
- 修复规则：只修 P1/P2 阻断项；P3 只记录 residual risk，除非用户明确要求修。
- 边界：沿用 plan 的 NON_GOALS、owned_paths、forbidden_paths、hard_stop；不 commit；不 install；不写 live runtime。
- 验收：每条 finding 必须有 required_fix 对应改动和 verify 证据；不能用"已修复/看起来通过"代替证据。
- 输出要求：Finding → Fix → Verify 表；changed files；残余风险；是否可重新 `/gd review`。
