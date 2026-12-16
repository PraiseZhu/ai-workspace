---
name: "设计方案评审"
description: "Use when the user explicitly invokes 设计方案评审 or wants the Chinese-named plan-stage design review workflow for UI/UX plans, including 0-10 ratings, critique, and mockup guidance; report-only by default, with plan updates only when explicitly authorized."
---

# 设计方案评审

This Codex skill was converted from the desktop source file listed below. Keep `SKILL.md` as the concise routing and execution entrypoint; use the reference file for the complete original procedure.

## Source

- Source file: `$HOME/Desktop/gitlab-skills/设计方案评审.md`
- Source SHA-256: `e3c7add48e2098b9644bb61cef858cf7c46d6b61c35ce65da646e23189ed8d6e`
- Full source reference: `references/source-skill.md`

## When To Use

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

- This is the Chinese-named variant of the gstack plan design review source; keep it aligned with that source.
- Follow the authorization mode above before using the imported preamble; skip unrequested side effects and respect platform plan-mode constraints.
- Detect GitLab/GitHub/unknown base branch when the review depends on repo or MR context.
- Follow the source for design scope assessment, visual mockups, ratings, review passes, required outputs, and review chaining.

## Detailed Procedure

Read `references/source-skill.md` for the full generated source, plan-file report format, and output rules.

Before running commands that write files, push branches, post comments, or alter worktrees, restate the target path/repo, expected effect, and the safety checks required by the source workflow.

## Completion Report

Report the exact commands or tool actions performed, the resulting files/branches/MRs/comments when applicable, validation evidence, skipped items, and residual risks.
