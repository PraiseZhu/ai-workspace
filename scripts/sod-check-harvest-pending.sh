#!/usr/bin/env bash
set -euo pipefail

# SOD-2.5: inspect unfinished harvest state.
# Default is read-only. Pass --consume only after the warning has been recorded.
FILE="${HARVEST_PENDING_FILE:-$HOME/.claude/state/harvest-pending.json}"
consume=false
json_only=false

while [ "$#" -gt 0 ]; do
  case "$1" in
    --consume)
      consume=true
      ;;
    --json)
      json_only=true
      ;;
    *)
      printf 'usage: %s [--json] [--consume]\n' "$0" >&2
      exit 2
      ;;
  esac
  shift
done

if [ ! -f "$FILE" ]; then
  echo "NOT_FOUND"
  exit 0
fi

if [ "$json_only" = true ]; then
  cat "$FILE"
else
  python3 - "$FILE" <<'PY'
import json
import sys

path = sys.argv[1]
try:
    with open(path, "r", encoding="utf-8") as fh:
        payload = json.load(fh)
except Exception as exc:
    print("HARVEST_PENDING_INVALID")
    print(f"error={exc}")
    raise SystemExit(0)

timestamp = payload.get("timestamp", "unknown")
cwd = payload.get("cwd", "unknown")
cwd_kind = payload.get("cwd_kind", "unknown")
recommended_cwd = payload.get("recommended_cwd") or ""
legacy_cwd = payload.get("legacy_cwd") or ""

print("HARVEST_PENDING_FOUND")
print(f"schema_version={payload.get('schema_version', 1)}")
print(f"timestamp={timestamp}")
print(f"cwd_kind={cwd_kind}")
print(f"cwd={cwd}")
if recommended_cwd:
    print(f"recommended_cwd={recommended_cwd}")
if legacy_cwd:
    print(f"legacy_cwd={legacy_cwd}")

if cwd_kind == "legacy_icloud":
    print("action=switch_to_recommended_cwd_before_continuing")
elif cwd_kind == "outside_ai_agent":
    print("action=confirm_cwd_or_switch_to_ai_agent_claude")
else:
    print("action=review_unharvested_decisions")
PY
fi

if [ "$consume" = true ]; then
  rm -f "$FILE"
fi
