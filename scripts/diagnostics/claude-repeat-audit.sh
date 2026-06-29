#!/usr/bin/env bash
# claude-repeat-audit.sh — Read-only diagnostic to detect real vs visual repeats in Claude transcripts.
#
# Usage:
#   bash ~/.claude/scripts/diagnostics/claude-repeat-audit.sh [session_id]
#   (omit session_id to auto-detect the most recent active session)
#
# Output categories (priority order — first hit wins for the headline):
#   STOP_HOOK_FEEDBACK_LOOP — Stop hook fed verifier or sensitive Edit/Write/Bash back to Claude
#   REVIEW_AUTOFIX          — review verdict followed by auto-fix in same turn
#   PLAN_DOUBLE_RENDER      — plan file Write + ExitPlanMode both contain same full text
#   REAL_REPEAT             — transcript contains genuinely duplicated tool executions
#   RENDER_REDRAW_ONLY      — terminal visual repeat, transcript is clean
#   CLEAN                   — no repeats detected

set -euo pipefail

SESSIONS_DIR="$HOME/.claude/projects/-Users-praise"

SESSION_ID="${1:-}"

find_latest_transcript() {
  local latest
  latest=$(find "$SESSIONS_DIR" -maxdepth 1 -name "*.jsonl" -type f -print0 2>/dev/null \
    | xargs -0 ls -t 2>/dev/null | head -1) || true
  echo "$latest"
}

if [[ -n "$SESSION_ID" ]]; then
  TRANSCRIPT=$(find "$SESSIONS_DIR" -maxdepth 1 -name "${SESSION_ID}*.jsonl" -type f 2>/dev/null | head -1)
else
  TRANSCRIPT=$(find_latest_transcript)
fi

if [[ -z "$TRANSCRIPT" || ! -f "$TRANSCRIPT" ]]; then
  echo "ERROR: No transcript found${SESSION_ID:+ for session $SESSION_ID}"
  echo "Searched: $SESSIONS_DIR"
  exit 2
fi

echo "=== Claude Repeat Audit ==="
echo "Transcript: $TRANSCRIPT"
echo "Size: $(wc -c < "$TRANSCRIPT" | tr -d ' ') bytes, $(wc -l < "$TRANSCRIPT" | tr -d ' ') lines"
echo ""

# Main analysis via python3 — parses real JSONL schema correctly.
# Exit code 0 = CLEAN, non-zero = at least one finding.
python3 - "$TRANSCRIPT" <<'PYEOF'
import sys, json, re
from collections import Counter

transcript_path = sys.argv[1]
findings = []

tool_counts = Counter()
verdict_count = 0
exit_plan_count = 0
plan_writes = 0
tool_use_sigs = []
assistant_texts = []
stop_hook_feedback_events = []  # list of (line_index, snippet)

# Per-turn tracking for review autofix
saw_verdict = False
review_autofix = False

# Per-turn tracking for stop-hook feedback loop
last_stop_feedback_idx = None     # most recent line index that contained Stop hook feedback or hook_blocking_error
loop_evidence = []                # accumulated evidence strings

VERIFIER_RE = re.compile(r'review-chain-verify\.js[^\n]*--write-marker', re.I)
SENSITIVE_HOOK_PATHS_RE = re.compile(
    r'(\.claude/scripts/hooks/(review-chain|review-stop)|\.claude/scripts/review-(chain-verify|result-writer)|\.claude/handoff/bin/codex-watch|\.claude/commands/review\.md|\.claude/settings\.json)',
    re.I,
)

lines = []
with open(transcript_path) as f:
    for raw_line in f:
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        try:
            lines.append(json.loads(raw_line))
        except json.JSONDecodeError:
            continue

def text_from_content_item(c):
    """Extract text from any content item shape (str, list, dict)."""
    if isinstance(c, str):
        return c
    if isinstance(c, dict):
        if c.get('type') == 'text':
            return c.get('text', '')
        if c.get('type') == 'tool_result':
            rc = c.get('content', '')
            if isinstance(rc, str):
                return rc
            if isinstance(rc, list):
                buf = ''
                for item in rc:
                    if isinstance(item, dict) and item.get('type') == 'text':
                        buf += item.get('text', '')
                return buf
        return ''
    if isinstance(c, list):
        buf = ''
        for item in c:
            buf += text_from_content_item(item)
        return buf
    return ''

for idx, obj in enumerate(lines):
    entry_type = obj.get('type', '')
    msg = obj.get('message', {}) if isinstance(obj.get('message', {}), dict) else {}
    role = msg.get('role', '')
    content = msg.get('content', [])

    # Capture stop-hook feedback markers anywhere in the line (some transcripts
    # store them at top-level, some inside message.content).
    raw_obj_text = json.dumps(obj, ensure_ascii=False)
    if 'Stop hook feedback' in raw_obj_text or 'hook_blocking_error' in raw_obj_text:
        snippet = ''
        # Best-effort to extract the offending text
        m = re.search(r'(Stop hook feedback[^"\\]{0,200}|hook_blocking_error[^"\\]{0,200})', raw_obj_text)
        if m:
            snippet = m.group(1)[:200]
        stop_hook_feedback_events.append((idx, snippet))
        last_stop_feedback_idx = idx

    if not isinstance(content, list):
        if isinstance(content, str) and role == 'assistant':
            assistant_texts.append(content[:500])
        continue

    if entry_type == 'human' or role == 'user':
        # User turn boundary — reset autofix tracking, but keep loop tracking
        # (the loop signature is "Stop feedback -> next assistant action without
        # genuine user input"; user turns end that window).
        saw_verdict = False
        last_stop_feedback_idx = None

    for c in content:
        if not isinstance(c, dict):
            if isinstance(c, str) and role == 'assistant':
                assistant_texts.append(c[:500])
            continue

        ctype = c.get('type', '')

        if ctype == 'tool_use':
            name = c.get('name', '')
            tool_counts[name] += 1

            if name == 'ExitPlanMode':
                exit_plan_count += 1
            if name == 'Write':
                fp = (c.get('input') or {}).get('file_path', '')
                if 'plans/' in fp:
                    plan_writes += 1

            inp = c.get('input', {})
            sig = json.dumps({'n': name, 'i': inp}, sort_keys=True)
            tool_use_sigs.append(sig)

            # Review autofix detection
            if saw_verdict and name in ('Edit', 'Write', 'Bash', 'MultiEdit'):
                review_autofix = True

            # Stop-hook feedback loop detection — within ~5 lines after a
            # Stop hook feedback event, look for verifier or sensitive hook ops.
            if last_stop_feedback_idx is not None and (idx - last_stop_feedback_idx) <= 6:
                if name == 'Bash':
                    cmd = (inp or {}).get('command', '') or ''
                    if VERIFIER_RE.search(cmd):
                        loop_evidence.append(f"line {idx}: Bash verifier after Stop feedback line {last_stop_feedback_idx}")
                    elif SENSITIVE_HOOK_PATHS_RE.search(cmd):
                        loop_evidence.append(f"line {idx}: Bash on sensitive hook path after Stop feedback")
                elif name in ('Edit', 'Write', 'MultiEdit'):
                    fp = (inp or {}).get('file_path', '') or ''
                    if SENSITIVE_HOOK_PATHS_RE.search(fp):
                        loop_evidence.append(f"line {idx}: {name} on sensitive hook path after Stop feedback")

        elif ctype == 'tool_result':
            text = text_from_content_item(c)
            if text and ('VERDICT:' in text or '[REVIEW]' in text):
                if re.search(r'VERDICT:\s*(APPROVED|REQUIRES_CHANGES)', text, re.I) or \
                   re.search(r'\[REVIEW\][^\n]*(APPROVED|REQUIRES_CHANGES)', text, re.I):
                    verdict_count += 1
                    saw_verdict = True

        elif ctype == 'text' and role == 'assistant':
            txt = c.get('text', '')
            if len(txt) > 50:
                assistant_texts.append(txt[:500])

# === Output ===
print("--- Tool Counts ---")
for name, cnt in tool_counts.most_common(20):
    print(f"  {name}: {cnt}")
print()

print(f"VERDICT detections: {verdict_count}")
print(f"ExitPlanMode calls: {exit_plan_count}")
print(f"Plan file writes (Write to plans/): {plan_writes}")
print(f"Stop-hook feedback events: {len(stop_hook_feedback_events)}")
print()

# Detector outputs (recorded in priority order so the headline reflects the
# highest-severity finding first).
PRIORITY = [
    'STOP_HOOK_FEEDBACK_LOOP',
    'REVIEW_AUTOFIX',
    'PLAN_DOUBLE_RENDER',
    'REAL_REPEAT',
    'RENDER_REDRAW_ONLY',
]
detected = set()

# 1. Stop-hook feedback loop (highest priority)
if stop_hook_feedback_events and loop_evidence:
    print(f"!! STOP_HOOK_FEEDBACK_LOOP detected: {len(loop_evidence)} feedback->action sequences")
    for ev in loop_evidence[:5]:
        print(f"   {ev}")
    detected.add('STOP_HOOK_FEEDBACK_LOOP')

# 2. Review autofix
if review_autofix:
    print("!! REVIEW_AUTOFIX detected: Edit/Write/Bash after VERDICT without user prompt")
    detected.add('REVIEW_AUTOFIX')

# 3. Plan double render
if exit_plan_count > 0 and plan_writes > 0:
    print(f"!! PLAN_DOUBLE_RENDER likely: {plan_writes} Write(plans/) + {exit_plan_count} ExitPlanMode in same session")
    detected.add('PLAN_DOUBLE_RENDER')

# 4. Duplicated tool calls (exact same name + input)
sig_counts = Counter(tool_use_sigs)
dupe_tools = [(sig, cnt) for sig, cnt in sig_counts.items() if cnt > 2]
if dupe_tools:
    print(f"!! REAL_REPEAT: {len(dupe_tools)} tool call signatures appear >2 times")
    for sig, cnt in sorted(dupe_tools, key=lambda x: -x[1])[:3]:
        parsed = json.loads(sig)
        print(f"   {parsed['n']} x{cnt}")
    detected.add('REAL_REPEAT')

# 5. Duplicated assistant text blocks
text_counts = Counter(assistant_texts)
dupe_texts = [(t, cnt) for t, cnt in text_counts.items() if cnt > 1 and len(t) > 100]
if dupe_texts:
    print(f"!! REAL_REPEAT: {len(dupe_texts)} duplicated assistant text blocks")
    detected.add('REAL_REPEAT')

# 6. Hook stdout budget summary
print()
print("--- Hook Stdout Budget ---")
total_tool_calls = sum(tool_counts.values())
print(f"Total tool calls: {total_tool_calls}")

# 7. Compact/recap events
compact_count = sum(1 for obj in lines if obj.get('type') in ('compact', 'recap', 'summary'))
print(f"Compact/recap events: {compact_count}")

print()
print("=== CONCLUSION ===")

if not detected:
    print("CLEAN — no repeats detected")
    sys.exit(0)

# Emit findings in priority order so a downstream parser sees the headline first.
for f in PRIORITY:
    if f in detected:
        print(f"DETECTED: {f}")
sys.exit(1)
PYEOF
