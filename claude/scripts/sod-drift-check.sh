#!/bin/bash
# SOD-5: Drift 检测
# 环境变量 DRIFT_LIMIT 控制输出条数(默认 10,0 = 全量)
WS="${1:-$HOME/AI-Agent/Claude}"
LIMIT="${DRIFT_LIMIT:-10}"

cd "$WS" 2>/dev/null || exit 0

if git rev-parse --is-inside-work-tree 2>/dev/null >/dev/null; then
  UNCOMMITTED=$(git status --short)
  if [ -z "$UNCOMMITTED" ]; then
    echo "CLEAN"
    exit 0
  fi
  TOTAL=$(echo "$UNCOMMITTED" | wc -l | tr -d ' ')
  if [ "$LIMIT" = "0" ] || [ "$TOTAL" -le "$LIMIT" ]; then
    echo "检测到未提交改动 ($TOTAL 项):"
    echo "$UNCOMMITTED"
  else
    HIDDEN=$((TOTAL - LIMIT))
    echo "检测到未提交改动 ($TOTAL 项, 显示前 $LIMIT):"
    echo "$UNCOMMITTED" | head -n "$LIMIT"
    echo "  ... 还有 $HIDDEN 项已省略 (DRIFT_LIMIT=0 查看全部)"
  fi
else
  echo "NO_GIT"
fi
