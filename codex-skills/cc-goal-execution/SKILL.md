---
name: cc-goal-execution
description: Extract complete Codex Goal Mode prompts from an existing approved plan or review. Use only when explicitly named or when the user asks to generate or extract a Goal Mode prompt. Bare goal, 追求目标, 目标模式, and requests to execute a plan belong to the execution skill, not this prompt extractor. The skill reads the plan/review context, preserves boundaries, and compresses it into a durable objective with clear completion criteria, validation loop, checkpoints, and stopping conditions.
---

# Goal Mode Prompt Extraction

## Purpose

Turn an existing plan or review into a paste-ready Codex Goal Mode prompt.

This skill does not execute the plan. It does not run `/gd`. It does not create a new plan unless the user explicitly asks. Its job is to extract the goal text needed for Codex "追求目标" / Goal Mode from an already available plan, review report, or plan path.

Codex Goal Mode works best when the goal text can act as both:

- the starting prompt: what Codex should do first;
- the completion contract: how Codex decides the task is done.

Official Codex guidance says good goals should be bigger than one prompt but smaller than an open-ended backlog; define what to achieve, what not to change, how to validate progress, and when to stop. Goal objectives should remain concise enough to fit the goal field; for very long instructions, point at the plan file and extract only the controlling contract.

## Trigger Routing

- Explicit `cc-goal-execution`, “生成 Goal Mode prompt”, or “提炼目标提示词”: extract the requested prompt from the current plan/review without executing it.
- Bare `goal`, `追求目标`, `目标模式`, or “执行已有计划”: use the shared execution `goal` skill; do not convert execution into prompt delivery.
- A request to generate a review-fix Goal prompt may use the repair template only within the user-authorized scope; a request for a read-only review remains read-only.
- User asks for CLI/IDE `/goal`: include the `/goal` prefix.
- User asks for Codex App UI / 追求目标: omit the `/goal` prefix by default, because the UI toggle already supplies Goal Mode. If uncertain, include a short label before the fenced block explaining whether the prompt is for UI or CLI.

The prompt cannot grant authority the user has not provided. Preserve read-only intent, explicit approval gates, and current-task action/object/scope; do not infer repair or PR authorization from the words `goal review`.

## Goal Prompt Dimensions

Extract these dimensions from the plan/review. Keep exact names, paths, commands, and verdict strings when present.

1. Authority
   - `PROJECT_ROOT`: the real project root, not the Codex planning root unless the task is organizing this workspace.
   - `PLAN_REF`: plan title and/or absolute path.
   - `REVIEW_REF`: review report path/title when fixing review findings.
   - `FINAL_AUTHORITY`: final state source if the plan defines one. For Project GD review-chain work, prefer `aggregate-final.json` and explicitly reject `aggregate.json`.

2. Objective
   - One durable objective, not a loose backlog.
   - Inherit `PROJECT_GOAL`, `CHAIN_GOAL`, `PHASE_GOAL`, and especially `TASK_GOAL` when available.
   - Compress the opening sentence into "Complete <PLAN_REF> until <verifiable end state>".

3. Scope
   - `owned_paths`, allowed write scope, changed-file targets, directly implicated modules.
   - `forbidden_paths`, `NON_GOALS`, hard stops, no-commit/no-install/no-live-runtime constraints.
   - Keep user-specific boundaries exactly; never silently omit them.

4. Execution Order
   - Step order from the plan.
   - SC order from the plan.
   - Checkpoints/milestones that are small enough to verify and review.
   - Explicit instruction not to rewrite the plan or expand scope.

5. Validation Loop
   - Every `SC-*` success criterion.
   - Verification commands, path checks, assertions, screenshots, reports, or test names.
   - Required evidence format: PASS/FAIL table, command output summary, changed files, residual risks.
   - Do not allow "looks good", "fixed", or "seems passing" as evidence.

6. Progress Reporting
   - Ask for compact checkpoint reports.
   - Each report should name current checkpoint, completed work, verification evidence, remaining work, and blocker state.
   - For long-running tasks, require a short progress log in the transcript; write files only if the plan already requires a progress artifact.

7. Stop Conditions
   - Stop when all SC-* are PASS and deliverables exist.
   - Stop on hard stop, forbidden path risk, unclear authority, permission/install/live-runtime boundary, degraded/timeout/schema failure, or repeated validation failure.
   - Include a turn/checkpoint limit only when useful; default to 12 turns for execution and 8 turns for review-fix.

8. Final Report
   - Required final output: SC table, verification commands or path evidence, changed files, unresolved items, residual risks, and readiness for review/re-review.
   - For review-fix: Finding -> Fix -> Verify table.

## Granularity Rules

- Goal text should be specific enough that Codex can decide the next action without asking for steering.
- Do not paste the full plan into the goal when the plan has a stable path. Point to the plan file and extract the controlling contract.
- Keep the goal prompt focused on the contract, not background narrative.
- If the extracted goal would exceed about 4,000 characters, shorten it by referencing the plan path and keeping only: authority, objective, scope, validation, stop conditions, final report.
- Prefer exact file paths and exact commands over paraphrases.
- Ask a question only when missing context would make execution dangerous, such as unknown project root, unknown forbidden live paths, or ambiguous authority between two different plans.
- If a required value is not inferable but execution is not dangerous, insert a visible placeholder such as `<PROJECT_ROOT>` or `<PLAN_REF>`.

## Output Rules

- Output one copyable fenced `text` block by default.
- Do not include long explanation unless the user asks.
- For Codex App UI Goal Mode, the generated prompt should not start with `/goal` unless the user asks for slash-command form.
- For CLI/IDE slash-command form, the generated prompt should start with `/goal`.
- The first paragraph is the durable objective and verifiable end state.
- After the first paragraph, include concise sections:
  - `权威来源：`
  - `执行范围：`
  - `执行顺序：`
  - `验证循环：`
  - `进度汇报：`
  - `停止条件：`
  - `最终输出：`
- Include exact hard boundaries. Never silently omit no-commit, no-install, no-live-runtime, or forbidden path constraints found in context.
- When the user authorizes a fix prompt, include an explicit `允许修改：` line limited to the actual authorized paths/actions. If repair has not been authorized, do not emit a template that grants it.
- For Project GD, include `只用 aggregate-final.json，不用 aggregate.json` when final state is involved.

## Template A: Execute Existing Plan

Use for `goal`, `追求目标`, or "execute this plan in Goal Mode".

```text
Complete <PLAN_REF> until the approved plan success criteria are met: every SC-* has PASS evidence shown in this transcript, every declared deliverable exists, all changes stay within owned_paths and outside forbidden_paths, no NON_GOALS or hard_stop boundaries are violated, and the final report states whether the work is ready for review. Stop after <N> turns/checkpoints or any hard_stop and report blockers.

权威来源：
- 权威根目录：<PROJECT_ROOT>
- 权威计划：<PLAN_REF>
- 最终状态源：<FINAL_AUTHORITY；没有则写“以计划 SC-* 为准”>

执行范围：
- 允许修改：<OWNED_PATHS_OR_ALLOWED_WRITE_SCOPE>
- 禁止修改：<FORBIDDEN_PATHS_AND_NON_GOALS>
- 硬边界：<BOUNDARIES；包括 no commit / no install / no live runtime 等>

执行顺序：
- 先读取并遵守权威计划，不重写计划，不扩大 scope。
- 按 plan 的 Step/SC 顺序推进；每个 checkpoint 必须绑定至少一个 SC、deliverable 或 verify command。

验证循环：
- 对每条 SC-* 运行对应 command/path/assertion/test。
- 验证失败时先做最小修复并重跑相关验证；不能用“看起来通过”代替证据。

进度汇报：
- 每个 checkpoint 简短汇报：当前 checkpoint、已完成、验证证据、剩余项、是否 blocked。

停止条件：
- 全部 SC-* PASS 且 deliverables 存在后停止。
- 遇到 hard_stop、forbidden path 风险、权限/安装/live runtime 边界、连续验证失败或不明确 authority 时停止并报告。

最终输出：
- SC PASS/FAIL 表、验证命令或路径证据、changed files、未完成项、残余风险、是否 ready for review。
```

Defaults:

- `<N>` default: `12`.
- If the plan is a Project GD infrastructure plan, add: `不写 $HOME/.claude；不 commit；install 前停在 SOURCE_READY_INSTALL_BLOCKED`.
- If the plan is an AKB2 real execution plan, preserve any explicit AKB2 forbidden paths from the user or plan.

## Template B: Fix Review Feedback

Use only when the user asks to generate a review-fix prompt and authorizes the repair scope. Bare `goal review` does not grant repair permission.

```text
Fix <PLAN_REF> review feedback until all P0/P1/P2 findings from <REVIEW_REF> are resolved and verified: each listed finding has a concrete fix, its verify command/path/assertion is rerun with evidence shown in this transcript, unrelated scope is unchanged, and the final output states whether the work is ready for re-review. Stop after <N> turns/checkpoints or any hard_stop, degraded review, timeout, schema failure, or forbidden path risk and report blockers.

权威来源：
- 权威根目录：<PROJECT_ROOT>
- 权威计划：<PLAN_REF>
- 权威 review：<REVIEW_REF>
- 最终状态源：<FINAL_AUTHORITY；没有则写“以 review findings 和 plan SC-* 为准”>

执行范围：
- 允许修改：<ALLOWED_WRITE_SCOPE；例如“当前 project worktree 内与 P0/P1/P2 findings 直接相关的脚本、fixture、报告/门禁验证文件”>
- 禁止修改：<FORBIDDEN_PATHS_AND_NON_GOALS>
- 硬边界：沿用 plan 的 NON_GOALS、owned_paths、forbidden_paths、hard_stop；不 commit；不 install；不写 live runtime。

执行顺序：
- 只修 P0/P1/P2 阻断项；P3 只记录 residual risk，除非用户明确要求修。
- 每个 finding 必须按 required_fix 做最小必要改动。

验证循环：
- 每条 finding 必须重跑对应 verify command/path/assertion，并在 transcript 中给证据。
- 不能把 placeholder、self-review、degraded、timeout、failed_to_run 或“看起来通过”当作 APPROVED。

进度汇报：
- 每个 checkpoint 简短汇报：Finding 编号、改动、验证证据、剩余项、是否 blocked。

停止条件：
- 全部 P0/P1/P2 findings 均有 Fix + Verify 证据后停止。
- 遇到 hard_stop、forbidden path 风险、degraded review、timeout、schema failure 或验证无法运行时停止并报告。

最终输出：
- Finding -> Fix -> Verify 表、changed files、残余风险、是否可重新 `/gd review` 或 re-review。
```

Defaults:

- `<N>` default: `8`.
- For Project GD review-chain, copy only the user-authorized `允许修改` scope. The example scope is illustrative, not a default grant; prefer the explicit owned_paths list and keep absent authorization absent.
- For Project GD review-chain, add to hard boundaries: `不写 $HOME/.claude；不 install；不 commit；不改 AKB2 或 src/toolbox/vault；不把 placeholder、Claude self-review、degraded、timeout、failed_to_run 当 APPROVED；最终状态只读 aggregate-final.json，不用 aggregate.json`.

## Quality Bar

Before answering, check:

- The prompt is for Goal Mode execution or review-fix, not plan generation.
- The prompt uses the latest plan/review context, not stale older closure state.
- The success condition is measurable through SC, findings, deliverables, tests, commands, or path evidence.
- The boundary list is concrete enough to prevent scope expansion.
- The generated prompt tells Codex what to read first.
- The generated prompt defines what "done" means.
- The generated prompt defines what should make Codex stop and report blockers.
