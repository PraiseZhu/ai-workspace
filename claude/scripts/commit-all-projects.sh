#!/usr/bin/env bash
# commit-all-projects.sh — 批量扫所有 Project*/ 提交
# 用法:
#   commit-all-projects.sh --dry-run                    # 预览
#   commit-all-projects.sh --message "<msg>"             # 实际提交
#   commit-all-projects.sh                               # 默认 message

set -uo pipefail

WORKSPACE="/Users/praise/AI-Agent/Claude"
PROJECTS_ROOT="$WORKSPACE/projects"
SAFE_COMMIT="$HOME/.claude/scripts/lib/git-safe-commit.sh"

DRY_RUN=0
MESSAGE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --message|-m) MESSAGE="$2"; shift 2 ;;
    *) echo "❌ 未知参数: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$MESSAGE" ]]; then
  MESSAGE="chore: 手动提交 $(date +'%Y-%m-%d %H:%M')"
fi

if [[ ! -d "$WORKSPACE" ]]; then
  echo "❌ 工作区不存在: $WORKSPACE" >&2
  exit 1
fi
if [[ ! -d "$PROJECTS_ROOT" ]]; then
  echo "❌ projects 目录不存在: $PROJECTS_ROOT" >&2
  exit 1
fi

if [[ ! -x "$SAFE_COMMIT" ]]; then
  echo "❌ safe-commit 库不可执行: $SAFE_COMMIT" >&2
  exit 1
fi

# === 扫描所有 Project*/ ===
declare -a PROJECTS=()
while IFS= read -r -d '' dir; do
  PROJECTS+=("$dir")
done < <(find "$PROJECTS_ROOT" -maxdepth 1 -type d -name "Project *" -print0 2>/dev/null)

if [[ ${#PROJECTS[@]} -eq 0 ]]; then
  echo "ℹ️  未找到 projects/Project*/ 目录"
  exit 0
fi

echo "📋 扫描到 ${#PROJECTS[@]} 个项目："
echo ""

# === 第一遍：dry-run 预览 ===
declare -a SUMMARY=()
declare -a HAS_CHANGES=()

for proj in "${PROJECTS[@]}"; do
  name=$(basename "$proj")

  if [[ ! -d "$proj/.git" ]]; then
    SUMMARY+=("$name | ⚠️ 无 git | -")
    continue
  fi

  cd "$proj" || continue

  # 改动统计
  changed=$(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')
  if [[ "$changed" == "0" ]]; then
    SUMMARY+=("$name | 干净 | -")
    continue
  fi

  size=$(du -sh "$proj" 2>/dev/null | awk '{print $1}')
  SUMMARY+=("$name | $changed 个改动 | $size")
  HAS_CHANGES+=("$proj")
done

# 输出汇总表
printf "%-30s | %-15s | %-8s\n" "项目" "状态" "大小"
printf -- "-%.0s" {1..60}; echo
for line in "${SUMMARY[@]}"; do
  IFS='|' read -r name stat sz <<< "$line"
  printf "%-30s | %-15s | %-8s\n" "$(echo "$name" | xargs)" "$(echo "$stat" | xargs)" "$(echo "$sz" | xargs)"
done
echo ""

if [[ ${#HAS_CHANGES[@]} -eq 0 ]]; then
  echo "✨ 所有项目都是干净的，无需提交"
  exit 0
fi

if [[ $DRY_RUN -eq 1 ]]; then
  echo "💡 dry-run 完成。${#HAS_CHANGES[@]} 个项目有改动可提交。"
  echo "   实际提交: ./commit-all-projects.sh --message \"<your msg>\""
  exit 0
fi

# === 第二遍：实际提交 ===
echo "🚀 开始提交，message: $MESSAGE"
echo ""

declare -i COMMITTED=0 SKIPPED=0 FAILED=0
declare -a FAILED_DETAILS=()

for proj in "${HAS_CHANGES[@]}"; do
  name=$(basename "$proj")
  echo "── $name ──"

  set +e
  "$SAFE_COMMIT" "$proj" "$MESSAGE"
  rc=$?
  set -e

  case $rc in
    0) COMMITTED=$((COMMITTED+1)) ;;
    2|3|5) SKIPPED=$((SKIPPED+1)) ;;
    4) ;;  # 无改动，已在统计内
    *) FAILED=$((FAILED+1)); FAILED_DETAILS+=("$name (rc=$rc)") ;;
  esac
  echo ""
done

# === 总结 ===
echo "═══════════════════════════════════════"
echo "✅ 已提交: $COMMITTED"
echo "⚠️  已跳过: $SKIPPED"
if [[ $FAILED -gt 0 ]]; then
  echo "❌ 失败: $FAILED"
  for d in "${FAILED_DETAILS[@]}"; do echo "   - $d"; done
fi
echo "═══════════════════════════════════════"

[[ $FAILED -gt 0 ]] && exit 1 || exit 0
