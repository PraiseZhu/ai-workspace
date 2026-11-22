#!/usr/bin/env bash
# EOD final status marker.
set -uo pipefail

printf '{"status":"off","timestamp":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$HOME/.claude/workday-status.json"
echo "工作状态：已收工"

