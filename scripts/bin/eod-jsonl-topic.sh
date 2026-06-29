#!/usr/bin/env bash
# Extract the first user prompt from a Claude Code session jsonl.
set -euo pipefail

JSONL="${1:-}"
if [ -z "$JSONL" ] || [ ! -f "$JSONL" ]; then
  echo "(no-file)"
  exit 0
fi

TOPIC="$(jq -r '
  select(.type == "user")
  | .message.content
  | if type == "string" then .
    elif type == "array" then (map(select(.type == "text")) | first | .text // empty)
    else empty end
' "$JSONL" 2>/dev/null | awk 'NF{print; exit}')"

if [ -z "$TOPIC" ]; then
  echo "(empty)"
  exit 0
fi

printf '%s\n' "$TOPIC" | tr -d '\n' | awk '{print substr($0, 1, 100)}'

