#!/usr/bin/env bash
# EOD workspace health check for the AI-Agent workspace.
set -uo pipefail

WORK_SYNC="/Users/praise/AI-Agent/Claude/capabilities/source/bin/work-sync"

if [ ! -x "$WORK_SYNC" ]; then
  echo "工作区健康：阻断 | 找不到 work-sync：$WORK_SYNC"
  exit 0
fi

output="$("$WORK_SYNC" doctor --mode full 2>&1)"
summary="$(printf '%s\n' "$output" | awk -F '\t' '$1 == "summary" {print $2; exit}')"

case "$summary" in
  PASS) echo "工作区健康：通过 | work-sync doctor 通过" ;;
  WARN) echo "工作区健康：警告 | work-sync doctor 有警告" ;;
  BLOCKED|"") echo "工作区健康：阻断 | work-sync doctor 未通过" ;;
  *) echo "工作区健康：未知 | work-sync doctor 状态：$summary" ;;
esac

printf '%s\n' "$output" | awk -F '\t' '
  $1 != "summary" {
    status=$2
    if (status=="PASS") status="通过"
    else if (status=="WARN") status="警告"
    else if (status=="BLOCKED") status="阻断"
    else if (status=="UNKNOWN") status="未知"
    print "  - " $1 "：" status " | " $3
  }
'

