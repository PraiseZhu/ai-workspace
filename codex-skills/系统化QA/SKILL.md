---
name: "系统化QA"
description: "Use when the user explicitly invokes 系统化QA or wants the Chinese-named QA workflow for testing a web application, fixing bugs, re-verifying, and producing health scores and ship-readiness evidence."
---

# 系统化 QA

This Codex skill was converted from the desktop source file listed below. Keep `SKILL.md` as the concise routing and execution entrypoint; use the reference file for the complete original procedure.

## Source

- Source file: `$HOME/Desktop/gitlab-skills/系统化QA.md`
- Source SHA-256: `adae59ade72a9ef38d54ebb441cd4b48d8de00acccf4ad2aaaf548f77c5b4c35`
- Full source reference: `references/source-skill.md`

## When To Use

- 系统化QA
- 系统化 QA
- 中文 QA
- 测试并修复

## Working Principles

- This is the Chinese-named variant of the gstack QA source; keep the user-facing workflow aligned with the source file.
- Run the gstack preamble and respect proactive, prefix, telemetry, contributor, and repo-mode settings.
- Detect GitLab/GitHub/unknown base branch before diff-aware QA; use GitLab `glab` commands when available.
- Follow the full source phases for setup, test framework bootstrap, QA baseline, fix loop, final QA, report, and TODO updates.

## Detailed Procedure

Read `references/source-skill.md` for the full generated source, including all QA phases and output requirements.

Before running commands that write files, push branches, post comments, or alter worktrees, restate the target path/repo, expected effect, and the safety checks required by the source workflow.

## Completion Report

Report the exact commands or tool actions performed, the resulting files/branches/MRs/comments when applicable, validation evidence, skipped items, and residual risks.
