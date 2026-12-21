---
name: "qa"
description: "Use for web QA / 系统化QA, finding bugs, checking whether a feature works, or 测试并修复. Inspection requests produce findings without source changes; explicit repair requests allow scoped fixes and re-verification. Commits and external actions need matching authorization."
---

# QA

This Codex skill was converted from the desktop source file listed below. Keep `SKILL.md` as the concise routing and execution entrypoint; use the reference file for the complete original procedure.

## Source

- Source file: `$HOME/Desktop/gitlab-skills/gstack-qa.md`
- Source SHA-256: `811d091b9759ca197a805877041d712e5808c1a00d169bb07b12453ff6f901d4`
- Full source reference: `references/source-skill.md`

## When To Use

- qa
- QA
- test this site
- find bugs
- test and fix
- fix what is broken
- does this work
- 系统化QA
- 系统化 QA
- 中文 QA
- 测试并修复

## Working Principles

- Select the mode from the user's actual request before the imported procedure. Inspection, review, and 'does this work' default to report-only; the user need not know `/qa-only`. Explicitly requested fixes run within their authorized scope without asking again whether to start.
- Read relevant gstack settings when needed; onboarding, configuration changes, telemetry, installation, and rule-file edits are not implicit QA steps. Do not run the imported preamble's mutations without matching authorization.
- Detect the git platform and base branch before diff-aware work; GitLab uses `glab mr view` or `glab repo view` when available.
- Report-only mode verifies and reports findings without changing project source, rules, dependencies, or git state. Authorized evidence artifacts remain allowed. A dirty working tree alone does not block inspection.
- Repair mode fixes the requested issues and re-verifies. Commit, push, publishing, and PR comments require authorization for that action and object; a repair request alone does not grant it. Skip an unauthorized commit stage rather than blocking local fixes and verification. Preserve unrelated changes and all real project gates.

## Detailed Procedure

This is a large generated gstack source. Read `references/source-skill.md` for the full phases, scoring rubric, browser setup, fix loop, and output structure.

Apply the same mode and authorization boundary to every stage in the full reference, including bootstrap, fix-loop commits, and TODO updates. Briefly state the target and expected effect before mutations; this is not a request to repeat an already-covered approval. Ask only for a missing authorization or material ambiguity.

## Completion Report

Report the exact commands or tool actions performed, the resulting files/branches/MRs/comments when applicable, validation evidence, skipped items, and residual risks.
