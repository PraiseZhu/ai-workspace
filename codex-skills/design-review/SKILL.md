---
name: "design-review"
description: "Use for live-site design audits, visual QA, and design polish. Audit requests produce findings without source changes; explicitly requested improvements allow scoped fixes and screenshot verification. Commits and external actions need matching authorization."
---

# Design Review

This Codex skill was converted from the desktop source file listed below. Keep `SKILL.md` as the concise routing and execution entrypoint; use the reference file for the complete original procedure.

## Source

- Source file: `$HOME/Desktop/gitlab-skills/gstack-design-review.md`
- Source SHA-256: `4508e878274127a90c48bdcc4cbcaf2b8de50ad2163a9e473e227d98fa7f1808`
- Full source reference: `references/source-skill.md`

## When To Use

- audit the design
- visual QA
- check if it looks good
- design polish
- visual inconsistencies

## Working Principles

- Select report-only or repair mode from the user's actual request before the imported procedure. Audit, review, and 'check if it looks good' are report-only; requested design improvements permit scoped repairs without repeating the start question.
- Read relevant gstack settings when needed. Do not treat onboarding, configuration, telemetry, installation, or rule-file changes in the preamble as implicit design-review authorization.
- Use this for live site visual audits; use `plan-design-review` for pre-implementation plan review.
- Audit first impression, design system extraction, visual consistency, interaction flows, and cross-page consistency before fixes.
- Report-only mode gathers visual evidence and findings without changing project source, rules, dependencies, or git state. Authorized evidence artifacts remain allowed; unrelated dirty files do not require committing or stashing before inspection.
- In repair mode, fix the requested issues and re-verify with screenshots. Commit, push, publishing, and comments need their own matching authorization; skip unrequested commit stages without abandoning local repairs or verification. Preserve unrelated changes and project gates.

## Detailed Procedure

Read `references/source-skill.md` for the full audit phases, hard design rules, scoring, fix loop, and output locations.

Apply the same mode and authorization boundary to the full reference, including bootstrap, fix-loop commits, and TODO updates. Briefly state the target and expected effect before mutations; ask only for missing authorization or material ambiguity, not an already-covered approval.

## Completion Report

Report the exact commands or tool actions performed, the resulting files/branches/MRs/comments when applicable, validation evidence, skipped items, and residual risks.
