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

# 只刷新仓库发布过的通用 hook 副本。带 marker 但不在历史清单中的本地改造保留。
KNOWN_GENERIC_HOOK_HASHES=(
  31b199967d76311b6c27dffed9214b513d405c9ff8fb711e411f79c079cc7b7b
  5df4a2830d5bd7aa7c53ade248c120df051a47d551658fb738485c1aa70dae9f
  59a057fd8532c5e4c5121ead09300397bf608c2b405983a3062e2ce527ae53a4
  b159587823f9299a4dfe5e9a026bedccc63e59a29a5490eceb4592f21da29556
  a51ef786ef4b48ba1846eee1dd08a63eba014cad203aca2abddf2541122dc829
  e1556c598b7dccd032f0e165b8ba01f3b6275e4e625c4f7001c3058db86805b8
  ce9d0fae6d76de5e373709242f654deedf5d8542fdc879fbffc221af55566a35
  2d150c0a639fe3726874f1bd9a9815514bbfa4ac0b1dad7f2dfb9fcd9cbf326d
)

hash_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

is_known_hash() {
  local candidate="$1"
  local known
  for known in "${KNOWN_GENERIC_HOOK_HASHES[@]}"; do
    [[ "$candidate" == "$known" ]] && return 0
  done
  return 1
}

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
      HOOK_HASH="$(hash_file "$HOOK_DST")"
      if is_known_hash "$HOOK_HASH" && cmp -s "$HOOK_SRC" "$HOOK_DST"; then
        echo "✓ $name: 已是最新（跳过）"
        SKIPPED=$((SKIPPED+1))
      elif is_known_hash "$HOOK_HASH" && cp "$HOOK_SRC" "$HOOK_DST" && chmod +x "$HOOK_DST"; then
        echo "↻ $name: 通用 hook 已更新"
        OVERWROTE=$((OVERWROTE+1))
      else
        echo "⚠ $name: 本地已改，跳过（--force 才覆盖）"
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
