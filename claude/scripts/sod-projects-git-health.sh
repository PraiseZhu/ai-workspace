#!/usr/bin/env bash
# sod-projects-git-health.sh — SOD 跨项目 git 状态扫描
# 输出: SOD-5.5 简报片段（只在有 dirty 时输出，无 dirty 静默退 0）
# 使用现有 commit-all-projects.sh --dry-run 解析

set -uo pipefail

DRY_OUTPUT=$(~/.claude/scripts/commit-all-projects.sh --dry-run 2>/dev/null)
[[ -z "$DRY_OUTPUT" ]] && exit 0

# 提取 dirty 项目（含改动数 + 大小）
DIRTY=$(echo "$DRY_OUTPUT" | awk -F'|' '
  /^Project / && $2 !~ /干净/ {
    gsub(/^[ \t]+|[ \t]+$/, "", $1)
    gsub(/^[ \t]+|[ \t]+$/, "", $2)
    gsub(/^[ \t]+|[ \t]+$/, "", $3)
    print "  - " $1 ": " $2 " (" $3 ")"
  }')

DIRTY_COUNT=$(echo "$DIRTY" | grep -c '^' )
[[ -z "$DIRTY" ]] && exit 0  # 全部干净，静默

# 输出 markdown 片段供 SOD 简报使用
echo "**项目 git 健康** ($DIRTY_COUNT 个项目有改动待提交):"
echo "$DIRTY"
echo ""
echo "  → 提交全部: 喊「提交代码」"
