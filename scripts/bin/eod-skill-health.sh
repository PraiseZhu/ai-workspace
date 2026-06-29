#!/usr/bin/env bash
# EOD-5.6b entry: skill health check
# Usage: eod-skill-health.sh [--json]
# Prints health report for all discovered skills based on ~/.claude/state/skill-runs.jsonl
set -euo pipefail

JSON_FLAG="false"
if [[ "${1:-}" == "--json" ]]; then
  JSON_FLAG="true"
fi

exec node -e "
const { collectSkillHealth, formatHealthReport } = require('/Users/praise/.claude/scripts/lib/skill-evolution/health.js');
const report = collectSkillHealth({});
process.stdout.write(formatHealthReport(report, { json: ${JSON_FLAG} }));
"
