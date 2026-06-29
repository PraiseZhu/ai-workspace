#!/usr/bin/env bash
# EOD single-workspace git status check. Read-only.
set -uo pipefail

WS="${1:-.}"
if ! cd "$WS" 2>/dev/null; then
  echo "Git 状态：跳过 | 工作区不存在：$WS"
  exit 0
fi

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Git 状态：跳过 | 当前工作区不是 git 仓库"
  exit 0
fi

root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
branch="$(git -C "$root" symbolic-ref --quiet --short HEAD 2>/dev/null || echo "游离 HEAD")"
changed="$(git -C "$root" status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
ahead="$(git -C "$root" rev-list --count @{upstream}..HEAD 2>/dev/null || echo "未知")"
behind="$(git -C "$root" rev-list --count HEAD..@{upstream} 2>/dev/null || echo "未知")"

echo "Git 状态：只读 | 分支：$branch | 未提交：$changed | 领先：$ahead | 落后：$behind"
if [ "$changed" != "0" ]; then
  git -C "$root" status --short
fi

