---
name: ask
description: Claude-only CCB provider submission; use for explicit provider delegation through the Claude ask integration. Not for Codex sessions, generic delegation, Orca Workers, native subagents, or questions about providers.
metadata:
  short-description: Ask AI provider asynchronously
---

# Ask AI Provider (Async)

Send the user's request to the specified AI provider asynchronously from Claude only. In Codex, do not execute `CCB_CALLER=claude ask`; read the available `cc-ask` adapter for an explicitly requested provider integration, or report unsupported if absent. Do not confuse provider submission with Orca/native delegation.

## Usage

The first argument must be the provider name, followed by the message:
- `gemini` - Send to Gemini
- `codex` - Send to Codex
- `opencode` - Send to OpenCode
- `droid` - Send to Droid

## Execution (MANDATORY)

```
Bash(CCB_CALLER=claude ask $PROVIDER "$MESSAGE")
```

## Rules

- Follow the **Async Guardrail** rule in CLAUDE.md (mandatory).
- Only treat submission as dispatched when the command succeeds and returns `CCB_ASYNC_SUBMITTED`. Missing/ambiguous receipt is not a successful dispatch; report it without blindly resubmitting. After concrete success, end the turn immediately.
- If submit fails (non-zero exit):
  - Reply with exactly one line: `[Provider] submit failed: <short error>`
  - End your turn immediately.

## Examples

- `/ask gemini What is 12+12?`
- `/ask codex Refactor this code`
- `/ask opencode Analyze this bug`
- `/ask droid Execute this task`
