---
name: review-chain-maintenance
description: >
  Maintain and verify the /review chain — Codex watch, review-result-writer,
  REVIEW_FOCUS injection, review baseline, Stop hook gate.
  Trigger words: /review 链路, Codex watch, review-result-writer, REVIEW_FOCUS,
  review baseline, Claude /review 和 Codex review 不一致
---

# Review Chain Maintenance

When modifying any file in the `/review` chain, this workflow is mandatory.

## Sensitive Files

- `/Users/praise/.claude/handoff/bin/codex-watch`
- `/Users/praise/.claude/scripts/review-result-writer.sh`
- `/Users/praise/.claude/commands/review.md`
- `/Users/praise/.claude/settings.json`
- `/Users/praise/Library/Mobile Documents/com~apple~CloudDocs/Claude Code/settings.json`
- `/Users/praise/.claude/scripts/review-chain-verify.js`
- `/Users/praise/.claude/scripts/hooks/review-chain-touch-marker.js`
- `/Users/praise/.claude/scripts/hooks/review-chain-verify-gate.js`

## Workflow

1. **Read** all sensitive files you plan to modify.
2. **Make changes** as needed.
3. **Run the verifier**:
   ```bash
   node /Users/praise/.claude/scripts/review-chain-verify.js --profile required --write-marker --json
   ```
4. **Report** the verifier's JSON output verbatim: PASS, FAIL, or BLOCKED.

## Rules

- Final status **must** come from the verifier script output, not oral assessment.
- Do not claim "review chain is verified" without a PASS marker from the script.
- If the verifier returns FAIL, fix the issue and re-run.
- If the verifier returns BLOCKED (active Codex job), report and wait.
- The Stop gate hook will block completion if sensitive files were touched without a valid PASS marker.
- If the Stop gate blocks and you cannot unblock via the verifier, report that a Claude session restart is needed.
