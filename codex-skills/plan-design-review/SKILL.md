---
name: "plan-design-review"
description: "Use for plan-stage design review / 设计方案评审, design critique, or UI/UX implementation plan review before build. Rates 0-10 dimensions and reports concrete suggestions read-only by default; writes the plan only when explicitly authorized."
---

# Plan Design Review

This Codex skill was converted from the desktop source file listed below. Keep `SKILL.md` as the concise routing and execution entrypoint; use the reference file for the complete original procedure.

## Source

- Source file: `$HOME/Desktop/gitlab-skills/gstack-plan-design-review.md`
- Source SHA-256: `24ab815de300bc82286f43d47c9ee9b6a98fa492ac7566105437469ab0c2d5a2`
- Full source reference: `references/source-skill.md`

## When To Use

- review the design plan
- design critique
- UI plan review
- UX plan review
- 设计方案评审
- 设计方案 review
- 设计计划评审
- 中文设计评审

## Authorization and Review Mode

- Review/evaluate/check requests are report-only by default: return findings and suggested edits without changing source, plans, TODO files, configuration, telemetry, or logs. No need to ask the user to choose a special read-only command.
- Modify a plan or source only when the user explicitly authorizes that action and target. Carry valid same-task authorization forward; do not ask again for unchanged scope. Commit, push, publish, external uploads, and deployment require their own matching authorization.
- Use only read-only discovery from the imported preamble. Do not run onboarding, upgrades, installs, telemetry, persistent configuration, or automatic rule rewrites as prerequisites for this review.
- The imported write-to-plan, mockup-generation, logging, TODO, and chaining instructions are conditional procedures, not grants of authority. Plan mode does not grant permission by itself. In report-only mode include proposed changes in the response; missing write authorization does not block review completion. Preserve actual project gates and requested visual/CI evidence.
- Ask only for a decision that blocks this task; batch related unresolved items in the report. Do not require an approval question for every optional TODO or auto-start implementation/review chains.

## Working Principles

- Follow the authorization mode above before using the imported preamble; skip unrequested side effects and respect platform plan-mode constraints.
- Use this for plan-stage design critique; live implemented pages belong to `design-review`.
- Detect platform and base branch when relevant; GitLab uses `glab mr view` or `glab repo view` when available.
- Review design scope, mockup readiness, 0-10 ratings, design passes, unresolved decisions, and write the review back to the plan file when allowed.

## Detailed Procedure

Read `references/source-skill.md` for the complete design-review rubric, mockup workflow, plan-file report, and chaining rules.

Before running commands that write files, push branches, post comments, or alter worktrees, restate the target path/repo, expected effect, and the safety checks required by the source workflow.

## Completion Report

Report the exact commands or tool actions performed, the resulting files/branches/MRs/comments when applicable, validation evidence, skipped items, and residual risks.
