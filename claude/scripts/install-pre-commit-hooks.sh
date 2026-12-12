#!/usr/bin/env bash
# install-pre-commit-hooks.sh — 批量装 pre-commit hook 到所有 Project*/
# 用法: install-pre-commit-hooks.sh [--force]
#   默认: 已存在 hook 的项目跳过
#   --force: 覆盖已存在的 hook

set -uo pipefail

FORCE=0
ROOT="${AI_AGENT_ROOT:-$HOME/AI-Agent}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --root)
      [[ -n "${2:-}" ]] || { echo "--root 缺少路径" >&2; exit 2; }
      ROOT="$2"; shift 2 ;;
    --root=*) ROOT="${1#--root=}"; shift ;;
    *) echo "用法：install-pre-commit-hooks.sh [--force] [--root <AI-Agent 根>]" >&2; exit 2 ;;
  esac
done

WS="$ROOT/Claude"
PROJECTS_ROOT="$WS/projects"
HOOK_SRC="${CLAUDE_HOME:-$HOME/.claude}/scripts/pre-commit-generic.sh"

[[ ! -f "$HOOK_SRC" ]] && { echo "❌ 源 hook 不存在: $HOOK_SRC"; exit 1; }
[[ ! -d "$WS" ]] && { echo "❌ 工作区不存在: $WS"; exit 1; }
[[ ! -d "$PROJECTS_ROOT" ]] && { echo "❌ projects 目录不存在: $PROJECTS_ROOT"; exit 1; }

INSTALLED=0
SKIPPED=0
NO_GIT=0
OVERWROTE=0

for proj in "$PROJECTS_ROOT"/Project*/; do
  [[ -d "$proj" ]] || continue
  name=$(basename "$proj")

  # Project ClaudeHome 是规则仓，也必须安装通用检查，不因它是同步源而跳过。

  # 跳过没 .git 的项目
  if [[ ! -d "$proj/.git" ]]; then
    echo "⊘ $name: 无 .git，跳过"
    NO_GIT=$((NO_GIT+1))
    continue
  fi

  # 跳过 .git 损坏的项目
  if [[ ! -d "$proj/.git/hooks" ]]; then
    mkdir -p "$proj/.git/hooks" 2>/dev/null || {
      echo "⊘ $name: .git/hooks 不可创建，跳过"
      continue
    }
  fi

  HOOK_DST="$proj/.git/hooks/pre-commit"

  if [[ -f "$HOOK_DST" && $FORCE -eq 0 ]]; then
    # 通用 hook 由源文件内容决定版本，旧副本自动更新；自定义 hook 保留。
    if grep -q "pre-commit-generic.sh" "$HOOK_DST" 2>/dev/null; then
      if cmp -s "$HOOK_SRC" "$HOOK_DST"; then
        echo "✓ $name: 已是最新（跳过）"
        SKIPPED=$((SKIPPED+1))
      elif cp "$HOOK_SRC" "$HOOK_DST" && chmod +x "$HOOK_DST"; then
        echo "↻ $name: 通用 hook 已更新"
        OVERWROTE=$((OVERWROTE+1))
      else
        echo "⚠ $name: 通用 hook 更新失败"
        SKIPPED=$((SKIPPED+1))
      fi
    else
      echo "⚠ $name: 已有自定义 hook，跳过（用 --force 覆盖）"
      SKIPPED=$((SKIPPED+1))
    fi
    continue
  fi

  # 装
  cp "$HOOK_SRC" "$HOOK_DST"
  chmod +x "$HOOK_DST"
  if [[ $FORCE -eq 1 ]]; then
    OVERWROTE=$((OVERWROTE+1))
    echo "↻ $name: 已覆盖"
  else
    INSTALLED=$((INSTALLED+1))
    echo "✓ $name: 已安装"
  fi
done

echo ""
echo "=== 完成 ==="
echo "新装: $INSTALLED | 跳过: $SKIPPED | 覆盖: $OVERWROTE | 无 .git: $NO_GIT"
