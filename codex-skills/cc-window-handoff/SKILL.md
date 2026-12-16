---
name: "cc-window-handoff"
description: "当用户说“交接窗口”、上下文满了、开新窗口继续、写交接、handoff、context handoff 时使用。把当前工作状态整理成可由新 Codex/Claude 窗口读取的 Markdown 交接文件，并给出可复制的新窗口启动提示词。"
---

# 交接窗口

## Trigger

Use this skill when the user says any of:

- `交接窗口`
- `上下文满了`
- `开新窗口继续`
- `写交接`
- `handoff`
- `context handoff`

## Goal

Create a durable handoff file that lets a new window continue from authoritative files, not chat history.

## Workflow

1. Identify the authoritative project root from the user's message, current working directory, recent known paths, or repo markers.
2. Read only the minimum needed authority files and current artifacts:
   - workspace rules: `AGENTS.md`, `CLAUDE.md`, or equivalent when present
   - current plan / review / closure / evidence files directly relevant to the active work
   - `git status --short` for current dirty state when the root is a git repo
3. Choose the handoff destination:
   - Prefer `<project_root>/reports/context-handoff-YYYY-MM-DD.md` if the repo has `reports/`.
   - If there is a plan-specific report folder, prefer `<project_root>/reports/<topic>/context-handoff-YYYY-MM-DD.md`.
   - If no reports folder exists, use `<project_root>/context-handoff-YYYY-MM-DD.md`.
4. Write a Markdown handoff file with the structure below.
5. Verify the file is readable with `wc -l` and a short `sed -n '1,40p'`.
6. Final response should give the absolute file link and the shortest next instruction for the new window.

## Required Handoff Structure

```markdown
# <Project> Context Handoff - YYYY-MM-DD

## Authority Roots

- Project root: `<absolute path>`
- Current test/runtime root, if any: `<absolute path>`
- Current control-plane workspace, if any: `<absolute path>`

## Hard Boundaries

- Do not modify `<forbidden path>` unless explicitly authorized.
- Do not expand scope to `<out-of-scope runtime/tool>`.
- Do not reopen completed plans unless new evidence invalidates closure.
- Current target is `<one concrete target>`.

## Current State

- Settled facts only.
- Include version/revision/status/hash values when they matter.
- Separate completed upstream work from current live/test work.

## Key Artifacts

- `<absolute path>` - purpose
- `<absolute path>` - purpose

## Open Findings / Risks

- P0/P1/P2 items only when they affect continuation.
- Include exact evidence paths and why the next window must care.

## Current Decision State

```text
<machine-readable status or recommended decision>
```

## Next Best Action

- The single next action.
- What to read first.
- What not to do.

## New Window Prompt

```text
继续 <project/task>。

权威项目根目录：
<absolute project root>

先读取交接文件：
<absolute handoff file>

硬边界：
- <boundary 1>
- <boundary 2>

当前目标：
<one sentence>

下一步：
<one concrete step>
```
```

## Rules

- Do not rely on memory or chat history as the handoff authority; cite files and observed command outputs.
- Do not write vague status like "mostly done"; use concrete states such as `APPROVED`, `REQUIRES_CHANGES`, `complete_with_live_parallelism`, `blocked_by_x`, or `completed_with_constraint`.
- Do not mark dual review complete unless both review results and raw result evidence are present.
- Do not hide unresolved blockers in prose; list them under Open Findings / Risks.
- Do not touch `$HOME/.claude` unless the user explicitly authorizes that write in the current turn.
- Keep the file operational. Avoid long narrative.

## Final Response Contract

Return:

- the absolute Markdown link to the created handoff file
- one-line verification result
- the exact new-window instruction if useful

Example:

```markdown
写好了：
[context-handoff-YYYY-MM-DD.md](</abs/path/reports/context-handoff-YYYY-MM-DD.md>)

已验证文件可读。新窗口第一句：`继续项目，先读 <abs path>`。
```

