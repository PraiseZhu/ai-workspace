#!/usr/bin/env bash
# SOD read-only remote status check (dual-stack: GitHub/GitLab/other).
# Does not run git fetch or git pull; compares local HEAD with remote HEAD via
# git ls-remote so startup can warn without mutating the repository.
set -uo pipefail

REMOTE_LABEL="远端"

WS="${1:-$(pwd)}"

if ! cd "$WS" 2>/dev/null; then
  echo "${REMOTE_LABEL}：跳过 | 工作区不存在：$WS"
  exit 0
fi

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "${REMOTE_LABEL}：跳过 | 当前工作区不是 git 仓库"
  exit 0
fi

PROJECT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
cd "$PROJECT_ROOT" 2>/dev/null || exit 0

BRANCH=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)
if [[ -z "$BRANCH" ]]; then
  echo "${REMOTE_LABEL}：未知 | 当前是 detached HEAD，无法比较分支"
  exit 0
fi

LOCAL_HEAD=$(git rev-parse HEAD 2>/dev/null || true)
if [[ -z "$LOCAL_HEAD" ]]; then
  echo "${REMOTE_LABEL}：未知 | 无法读取本地 HEAD"
  exit 0
fi

REMOTE=$(git config "branch.${BRANCH}.remote" 2>/dev/null || true)
MERGE_REF=$(git config "branch.${BRANCH}.merge" 2>/dev/null || true)
REMOTE_BRANCH=""
SOURCE_NOTE=""

if [[ -n "$REMOTE" && -n "$MERGE_REF" ]]; then
  REMOTE_BRANCH="${MERGE_REF#refs/heads/}"
else
  if git remote get-url origin >/dev/null 2>&1; then
    REMOTE="origin"
    REMOTE_BRANCH="$BRANCH"
    SOURCE_NOTE=" | 未配置 upstream；改为比较 origin/$BRANCH"
  else
    echo "${REMOTE_LABEL}：跳过 | 没有 upstream 或 origin remote"
    exit 0
  fi
fi

REMOTE_URL=$(git remote get-url "$REMOTE" 2>/dev/null || true)
if [[ -z "$REMOTE_URL" ]]; then
  echo "${REMOTE_LABEL}：跳过 | remote $REMOTE 没有 URL"
  exit 0
fi

# 平台识别：github.com → GitHub，否则 GitLab
case "$REMOTE_URL" in
  *github.com*) REMOTE_LABEL="GitHub" ;;
  *)            REMOTE_LABEL="GitLab" ;;
esac

SAFE_REMOTE_URL=$(printf '%s' "$REMOTE_URL" | sed -E 's|://[^@]+@|://|')
REMOTE_HEAD=$(GIT_TERMINAL_PROMPT=0 git ls-remote --heads "$REMOTE" "$REMOTE_BRANCH" 2>/dev/null | awk 'NR == 1 {print $1}')

if [[ -z "$REMOTE_HEAD" ]]; then
  echo "${REMOTE_LABEL}：未知 | 无法读取 $REMOTE/$REMOTE_BRANCH ($SAFE_REMOTE_URL)"
  exit 0
fi

LOCAL_SHORT=$(git rev-parse --short HEAD 2>/dev/null || printf 'unknown')
REMOTE_SHORT="${REMOTE_HEAD:0:12}"

if [[ "$LOCAL_HEAD" == "$REMOTE_HEAD" ]]; then
  echo "${REMOTE_LABEL}：一致 | 本地 HEAD 与 ${REMOTE}/${REMOTE_BRANCH} 一致（${LOCAL_SHORT}）${SOURCE_NOTE}"
else
  echo "${REMOTE_LABEL}：不一致 | 本地 HEAD 与 ${REMOTE}/${REMOTE_BRANCH} 不一致"
  echo "  本地：${LOCAL_SHORT}"
  echo "  远端：${REMOTE_SHORT}"
  echo "  提醒：是否要让 Claude 先同步所有项目（喊「同步项目」或「同步项目 github」）？"
fi
