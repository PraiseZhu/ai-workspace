#!/usr/bin/env bash
set -uo pipefail

SAFE_COMMIT="$HOME/.claude/scripts/lib/git-safe-commit.sh"
PROJECTS_ROOT="/Users/praise/AI-Agent/Claude/projects"

DRY_RUN=0
MESSAGE=""
PROJECT_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --message|-m) MESSAGE="$2"; shift 2 ;;
    --project|-p) PROJECT_DIR="$2"; shift 2 ;;
    *) echo "❌ 未知参数: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$PROJECT_DIR" ]]; then
  PROJECT_DIR=$(pwd)
fi

# 向上查找 Project 根目录
resolve_project_root() {
  local dir="$1"
  while [[ "$dir" != "/" ]]; do
    if [[ "$(basename "$dir")" == Project\ * ]] && [[ -d "$dir/.git" ]]; then
      echo "$dir"
      return 0
    fi
    dir=$(dirname "$dir")
  done
  return 1
}

PROJECT_DIR=$(resolve_project_root "$PROJECT_DIR") || {
  echo "❌ 当前目录不在任何 Project */ 项目内" >&2
  exit 1
}

if [[ ! -x "$SAFE_COMMIT" ]]; then
  echo "❌ safe-commit 库不可执行: $SAFE_COMMIT" >&2
  exit 1
fi

NAME=$(basename "$PROJECT_DIR")
echo "📋 项目: $NAME"
echo "   路径: $PROJECT_DIR"
echo ""

if [[ -z "$MESSAGE" ]]; then
  MESSAGE="chore: 手动提交 $(date +'%Y-%m-%d %H:%M')"
fi

if [[ $DRY_RUN -eq 1 ]]; then
  "$SAFE_COMMIT" "$PROJECT_DIR" "$MESSAGE" --dry-run
  exit $?
fi

AUTO_PUSH=1 "$SAFE_COMMIT" "$PROJECT_DIR" "$MESSAGE"
exit $?
