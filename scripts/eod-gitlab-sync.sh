#!/usr/bin/env bash
# EOD GitLab sync fallback: ff-only update all Project*/ main refs safely.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/lib/eod-gitlab-common.sh" ]; then
  # shellcheck source=lib/eod-gitlab-common.sh
  source "$SCRIPT_DIR/lib/eod-gitlab-common.sh"
elif [ -f "$HOME/.claude/scripts/lib/eod-gitlab-common.sh" ]; then
  # shellcheck source=/dev/null
  source "$HOME/.claude/scripts/lib/eod-gitlab-common.sh"
else
  echo "阻断：找不到 EOD GitLab 共享库"
  exit 1
fi

DRY_RUN=0
MODE_ALL=1
SINGLE_PROJECT=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --all) MODE_ALL=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help)
      echo "用法: eod-gitlab-sync.sh --all [--dry-run] 或 eod-gitlab-sync.sh <project-path> [--dry-run]"
      exit 0
      ;;
    *)
      MODE_ALL=0
      SINGLE_PROJECT="$1"
      shift
      ;;
  esac
done

declare -a UPDATED_ITEMS SYNCED_ITEMS PENDING_ITEMS SKIPPED_ITEMS BLOCKED_ITEMS

add_line() {
  local bucket="$1" line="$2"
  case "$bucket" in
    updated) UPDATED_ITEMS+=("$line") ;;
    synced) SYNCED_ITEMS+=("$line") ;;
    pending) PENDING_ITEMS+=("$line") ;;
    skipped) SKIPPED_ITEMS+=("$line") ;;
    blocked) BLOCKED_ITEMS+=("$line") ;;
  esac
}

process_project() {
  local repo="$1" name branch default local remote behind local_short remote_short
  name="$(eod_project_name "$repo")"

  if ! eod_is_git_project "$repo"; then
    add_line skipped "${name}：非 git 项目"
    return
  fi

  if [ -z "$(eod_origin_url "$repo")" ]; then
    add_line skipped "${name}：未配置 origin"
    return
  fi

  branch="$(eod_current_branch "$repo")"
  if [ -z "$branch" ]; then
    add_line blocked "${name}：游离 HEAD，无法同步"
    return
  fi

  default="$(eod_default_branch "$repo")"

  if ! GIT_TERMINAL_PROMPT=0 git -C "$repo" fetch --quiet origin "$default" 2>/dev/null; then
    add_line skipped "${name}：无法读取远端 ${default}"
    return
  fi

  local="$(git -C "$repo" rev-parse "$default" 2>/dev/null || true)"
  remote="$(git -C "$repo" rev-parse "origin/$default" 2>/dev/null || true)"
  if [ -z "$local" ] || [ -z "$remote" ]; then
    add_line skipped "${name}：缺少本地或远端 ${default}"
    return
  fi

  if [ "$local" = "$remote" ]; then
    add_line synced "${name}：已同步（${default}）"
    return
  fi

  if ! git -C "$repo" merge-base --is-ancestor "$local" "$remote" 2>/dev/null; then
    add_line pending "${name}：${default} 已分叉，需手动处理"
    return
  fi

  behind="$(git -C "$repo" rev-list --count "$default..origin/$default" 2>/dev/null || echo 0)"
  local_short="$(git -C "$repo" rev-parse --short "$default" 2>/dev/null || echo unknown)"
  remote_short="$(git -C "$repo" rev-parse --short "origin/$default" 2>/dev/null || echo unknown)"

  if [ "$branch" = "$default" ]; then
    if eod_has_uncommitted "$repo"; then
      add_line pending "${name}：${default} 上有未提交改动，跳过 pull（落后 ${behind} 个 commit）"
      return
    fi
    if [ "$DRY_RUN" -eq 1 ]; then
      add_line updated "${name}：将拉取 ${behind} 个 commit（${local_short} → ${remote_short}）"
    elif git -C "$repo" pull --ff-only --quiet origin "$default" 2>/dev/null; then
      add_line updated "${name}：已拉取 ${behind} 个 commit（${local_short} → ${remote_short}）"
    else
      add_line blocked "${name}：pull --ff-only 失败"
    fi
  else
    if [ "$DRY_RUN" -eq 1 ]; then
      add_line updated "${name}：将更新 ${default} 引用 ${behind} 个 commit（当前仍在 ${branch}）"
    elif git -C "$repo" fetch --quiet origin "$default:$default" 2>/dev/null; then
      add_line updated "${name}：已更新 ${default} 引用 ${behind} 个 commit（当前仍在 ${branch}）"
    else
      add_line blocked "${name}：更新 ${default} 引用失败"
    fi
  fi
}

PROJECTS=()
if [ "$MODE_ALL" -eq 1 ]; then
  while IFS= read -r p; do PROJECTS+=("$p"); done < <(eod_find_projects "$EOD_PROJECTS_ROOT")
else
  PROJECTS+=("$SINGLE_PROJECT")
fi

for project in "${PROJECTS[@]}"; do
  process_project "$project"
done

total=${#PROJECTS[@]}
echo "## EOD 同步兜底扫描（共 $total 个项目）"
echo ""

if [ "${#UPDATED_ITEMS[@]}" -gt 0 ]; then
  echo "已更新（${#UPDATED_ITEMS[@]} 个）"
  for line in "${UPDATED_ITEMS[@]}"; do echo "  - $line"; done
  echo ""
fi
if [ "${#SYNCED_ITEMS[@]}" -gt 0 ]; then
  echo "已同步（${#SYNCED_ITEMS[@]} 个）"
  for line in "${SYNCED_ITEMS[@]}"; do echo "  - $line"; done
  echo ""
fi
if [ "${#PENDING_ITEMS[@]}" -gt 0 ]; then
  echo "待处理（${#PENDING_ITEMS[@]} 个）"
  for line in "${PENDING_ITEMS[@]}"; do echo "  - $line"; done
  echo ""
fi
if [ "${#SKIPPED_ITEMS[@]}" -gt 0 ]; then
  echo "已跳过（${#SKIPPED_ITEMS[@]} 个）"
  for line in "${SKIPPED_ITEMS[@]}"; do echo "  - $line"; done
  echo ""
fi
if [ "${#BLOCKED_ITEMS[@]}" -gt 0 ]; then
  echo "阻断（${#BLOCKED_ITEMS[@]} 个）"
  for line in "${BLOCKED_ITEMS[@]}"; do echo "  - $line"; done
  echo ""
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "提示：以上为 dry-run，未执行 pull。"
else
  echo "提示：EOD 只执行安全的 fast-forward 同步；待处理项目请手动处理。"
fi
