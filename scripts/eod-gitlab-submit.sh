#!/usr/bin/env bash
# EOD GitLab submit fallback.
# Idempotent: projects that already have pushed commits and an open MR are only
# verified, not committed or submitted again.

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

usage() {
  cat <<'EOF'
用法:
  eod-gitlab-submit.sh --all [--dry-run]
  eod-gitlab-submit.sh <project-path> [--dry-run]

行为:
  已有 open MR 且有未 push commit 的分支：仅 push 已有 commit（不 commit 新改动）。
  已收口（已 push + 已有 MR）：只核对，不重复操作。
  main 上 dirty / 分支无 MR / 其他待处理：只报告提醒，不 commit、不建分支、不建 MR。
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --all) MODE_ALL=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      MODE_ALL=0
      SINGLE_PROJECT="$1"
      shift
      ;;
  esac
done

TODAY="$(date +%Y-%m-%d)"

declare -a CLOSED_ITEMS AUTO_ITEMS PENDING_ITEMS SKIPPED_ITEMS BLOCKED_ITEMS UNKNOWN_ITEMS

add_line() {
  local bucket="$1" line="$2"
  case "$bucket" in
    closed) CLOSED_ITEMS+=("$line") ;;
    auto) AUTO_ITEMS+=("$line") ;;
    pending) PENDING_ITEMS+=("$line") ;;
    skipped) SKIPPED_ITEMS+=("$line") ;;
    blocked) BLOCKED_ITEMS+=("$line") ;;
    unknown) UNKNOWN_ITEMS+=("$line") ;;
  esac
}

status_paths() {
  git -C "$1" status --porcelain 2>/dev/null | sed -E 's/^.{3}//; s/^"//; s/"$//' | sed '/^$/d'
}

diff_paths_for_range() {
  local repo="$1" range="$2"
  git -C "$repo" diff --name-only "$range" 2>/dev/null || true
}

secret_scan_files() {
  local repo="$1" file hit=0
  shift
  for file in "$@"; do
    [ -f "$repo/$file" ] || continue
    if LC_ALL=C grep -Iq . "$repo/$file" 2>/dev/null; then
      if grep -IEq '(AKIA|ASIA)[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{36,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|-----BEGIN (RSA |EC |DSA )?PRIVATE KEY-----|(secret|password|token|api[_-]?key)[[:space:]]*[:=][[:space:]]*["'\''][^"'\'']{16,}' "$repo/$file" 2>/dev/null; then
        echo "疑似密钥：$file"
        hit=1
      fi
    fi
  done
  return "$hit"
}

has_gitlink_change() {
  local repo="$1" range="${2:-}" raw
  if [ -n "$range" ]; then
    raw="$(git -C "$repo" diff --raw "$range" 2>/dev/null || true)"
  else
    raw="$(git -C "$repo" diff --raw 2>/dev/null; git -C "$repo" diff --cached --raw 2>/dev/null)"
  fi
  printf '%s\n' "$raw" | awk '$1 ~ /^:160000/ || $2 == "160000" {found=1} END {exit !found}'
}

check_hard_thresholds() {
  local repo="$1" range="${2:-}" reason=0 files=() file
  local numstat deleted total deleted_files

  if eod_has_conflict_state "$repo"; then
    echo "存在 merge/rebase/cherry-pick 冲突状态"
    reason=1
  fi

  if [ -n "$range" ]; then
    while IFS= read -r file; do [ -n "$file" ] && files+=("$file"); done < <(diff_paths_for_range "$repo" "$range")
    numstat="$(git -C "$repo" diff --numstat "$range" 2>/dev/null || true)"
  else
    while IFS= read -r file; do [ -n "$file" ] && files+=("$file"); done < <(status_paths "$repo")
    numstat="$(git -C "$repo" diff --numstat 2>/dev/null; git -C "$repo" diff --cached --numstat 2>/dev/null)"
  fi

  for file in "${files[@]}"; do
    if [ "$file" = ".gitmodules" ]; then
      echo "submodule 配置变更：.gitmodules"
      reason=1
    fi
    if [ -f "$repo/$file" ]; then
      local size
      size="$(stat -f %z "$repo/$file" 2>/dev/null || echo 0)"
      if [ "${size:-0}" -gt 5242880 ]; then
        echo "大文件超过 5MB：$file"
        reason=1
      fi
      if ! LC_ALL=C grep -Iq . "$repo/$file" 2>/dev/null; then
        echo "二进制文件变更：$file"
        reason=1
      fi
      if LC_ALL=C grep -nE '^(<<<<<<<|=======|>>>>>>>)' "$repo/$file" >/dev/null 2>&1; then
        echo "冲突标记：$file"
        reason=1
      fi
    fi
  done

  if has_gitlink_change "$repo" "$range"; then
    echo "submodule/gitlink 变更"
    reason=1
  fi

  if secret_scan_files "$repo" "${files[@]}"; then
    :
  else
    reason=1
  fi

  if printf '%s\n' "$numstat" | awk '$1 == "-" || $2 == "-" {found=1} END {exit !found}'; then
    echo "diff 中包含二进制变更"
    reason=1
  fi

  deleted="$(printf '%s\n' "$numstat" | awk '$1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ {d += $2; t += $1 + $2} END {print d+0 ":" t+0}')"
  total="${deleted#*:}"
  deleted="${deleted%%:*}"
  deleted_files="$(git -C "$repo" status --porcelain 2>/dev/null | awk '$1 ~ /D/ || $2 ~ /D/ {c++} END {print c+0}')"
  if [ "${deleted_files:-0}" -ge 3 ]; then
    echo "删除文件数 >= 3：$deleted_files"
    reason=1
  fi
  if [ "${total:-0}" -gt 0 ] && awk "BEGIN {exit !(($deleted / $total) >= 0.5)}"; then
    echo "删除行数 / 总变动行数 >= 50%：$deleted/$total"
    reason=1
  fi

  return "$reason"
}

create_auto_branch_from_default() {
  # EOD contract: NEVER create branches.  Dirty main is reported, not branched.
  return 1
}

commit_if_dirty() {
  # EOD contract: NEVER auto-commit.  Report uncommitted changes; let the
  # user handle them explicitly (create MR → submit MR flow).
  local repo="$1"
  if ! eod_has_uncommitted "$repo"; then
    return 0
  fi
  # Skip — dirty repos are reported as "待处理" upstream, not auto-committed.
  return 1
}

push_branch() {
  local repo="$1" branch="$2"
  if [ "$DRY_RUN" -eq 1 ]; then
    return 0
  fi
  GIT_TERMINAL_PROMPT=0 git -C "$repo" push -u origin "$branch" >/dev/null 2>&1
}

create_or_reuse_auto_mr() {
  # EOD contract: NEVER create or update MRs.  MRs must be created by the
  # user via create-mr / submit-mr flow.  This function is a no-op.
  return 0
}

process_project() {
  local repo="$1" name branch default remote_url local_head remote_branch_head mr_json mr_count slug auto_branch original_branch reasons range
  name="$(eod_project_name "$repo")"

  if ! eod_is_git_project "$repo"; then
    add_line skipped "${name}：非 git 项目"
    return
  fi

  local top
  top="$(eod_git_toplevel "$repo")"
  if [ "$top" != "$repo" ]; then
    add_line blocked "${name}：git 根目录不等于项目根（${top}）"
    return
  fi

  remote_url="$(eod_origin_url "$repo")"
  if [ -z "$remote_url" ]; then
    add_line skipped "${name}：未配置 origin"
    return
  fi

  EOD_PLATFORM="$(eod_detect_platform "$repo")"
  if [ "$EOD_PLATFORM" = "github" ]; then
    if ! command -v gh >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
      add_line blocked "${name}：缺少 gh 或 jq，无法可靠核对 PR，跳过自动收尾"
      return
    fi
  else
    if ! command -v glab >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
      add_line blocked "${name}：缺少 glab 或 jq，无法可靠核对 MR，跳过自动收尾"
      return
    fi
  fi

  branch="$(eod_current_branch "$repo")"
  if [ -z "$branch" ]; then
    add_line blocked "${name}：游离 HEAD，无法自动收尾"
    return
  fi
  original_branch="$branch"
  default="$(eod_default_branch "$repo")"
  local_head="$(git -C "$repo" rev-parse HEAD 2>/dev/null || true)"
  remote_branch_head="$(eod_remote_head "$repo" "$branch")"
  mr_json="$(eod_open_mrs_json "$repo" "$branch")"
  mr_count="$(eod_mr_count "$mr_json")"

  if [ "$branch" != "$default" ] && ! eod_has_uncommitted "$repo" && [ "$mr_count" -gt 0 ] && [ -n "$remote_branch_head" ] && [ "$remote_branch_head" = "$local_head" ]; then
    add_line closed "${name}：已收口（${branch} 已推送且已有 MR）"
    return
  fi

  if [ "$branch" = "$default" ] && ! eod_has_uncommitted "$repo"; then
    if [ -n "$remote_branch_head" ] && [ "$remote_branch_head" != "$local_head" ]; then
      add_line pending "${name}：${default} 与远端不一致，交给同步兜底处理"
    else
      add_line closed "${name}：无需提交（${default} 干净）"
    fi
    return
  fi

  auto_eod_branch=0
  if [ "$branch" = "$default" ] && eod_has_uncommitted "$repo"; then
    reasons="$(check_hard_thresholds "$repo" 2>&1)" || {
      add_line pending "${name}：main 上改动不安全，跳过自动提交（${reasons}）"
      return
    }
    slug="$(eod_project_slug "$repo")"
    auto_branch="eod/$TODAY-$slug"
    if git -C "$repo" show-ref --verify --quiet "refs/heads/$auto_branch"; then
      auto_branch="eod/$TODAY-$slug-$(date +%H%M%S)"
    fi
    if ! create_auto_branch_from_default "$repo" "$auto_branch"; then
      add_line blocked "${name}：无法从 ${default} 创建 ${auto_branch}"
      return
    fi
    branch="$auto_branch"
    auto_eod_branch=1
  elif eod_has_uncommitted "$repo"; then
    reasons="$(check_hard_thresholds "$repo" 2>&1)" || {
      add_line pending "${name}：工作区改动不安全，跳过自动提交（${reasons}）"
      return
    }
  fi

  if [ "$branch" != "$default" ] && ! eod_has_uncommitted "$repo"; then
    range="$default..HEAD"
    reasons="$(check_hard_thresholds "$repo" "$range" 2>&1)" || {
      add_line pending "${name}：分支 diff 不安全，跳过自动 MR（${reasons}）"
      return
    }
  fi

  if ! commit_if_dirty "$repo"; then
    add_line pending "${name}：有未提交改动，跳过（EOD 不自动 commit，请手动处理）"
    [ "$branch" != "$original_branch" ] && [ "$DRY_RUN" -eq 0 ] && git -C "$repo" checkout "$original_branch" >/dev/null 2>&1
    return
  fi

  if ! push_branch "$repo" "$branch"; then
    add_line blocked "${name}：push 工作分支失败"
    [ "$branch" != "$original_branch" ] && [ "$DRY_RUN" -eq 0 ] && git -C "$repo" checkout "$original_branch" >/dev/null 2>&1
    return
  fi

  mr_json="$(eod_open_mrs_json "$repo" "$branch")"
  if [ "$auto_eod_branch" -eq 0 ]; then
    if ! create_or_reuse_auto_mr "$repo" "$branch" "$default" "$name" "$mr_json"; then
      add_line blocked "${name}：创建或更新 draft MR 失败"
      [ "$branch" != "$original_branch" ] && [ "$DRY_RUN" -eq 0 ] && git -C "$repo" checkout "$original_branch" >/dev/null 2>&1
      return
    fi
  fi

  if [ "$branch" != "$original_branch" ] && [ "$DRY_RUN" -eq 0 ]; then
    git -C "$repo" checkout "$original_branch" >/dev/null 2>&1 || add_line pending "${name}：已创建 EOD 分支，但切回 ${original_branch} 失败"
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    if [ "$auto_eod_branch" -eq 1 ]; then
      add_line auto "${name}：将跳过 dirty main（EOD 不自动归档）"
    else
      add_line auto "${name}：将 push 已有 commit（分支 ${branch}，EOD 不创建 MR）"
    fi
  else
    if [ "$auto_eod_branch" -eq 1 ]; then
      add_line pending "${name}：dirty main 已跳过（EOD 不自动归档，请手动处理）"
    else
      add_line auto "${name}：已 push 已有 commit（分支 ${branch}，EOD 不创建 MR）"
    fi
  fi
}

PROJECTS=()
if [ "$MODE_ALL" -eq 1 ]; then
  while IFS= read -r p; do PROJECTS+=("$p"); done < <(eod_find_projects "$EOD_PROJECTS_ROOT")
else
  PROJECTS+=("$SINGLE_PROJECT")
fi

if [ "${#PROJECTS[@]}" -eq 0 ]; then
  echo "## EOD 提交/MR 兜底扫描（共 0 个项目）"
  echo "未找到 Project* 项目。"
  exit 0
fi

for project in "${PROJECTS[@]}"; do
  process_project "$project"
done

total=${#PROJECTS[@]}
echo "## EOD 提交/MR 兜底扫描（共 $total 个项目）"
echo ""

if [ "${#AUTO_ITEMS[@]}" -gt 0 ]; then
  echo "已自动收尾（${#AUTO_ITEMS[@]} 个）"
  for line in "${AUTO_ITEMS[@]}"; do echo "  - $line"; done
  echo ""
fi
if [ "${#CLOSED_ITEMS[@]}" -gt 0 ]; then
  echo "已收口（${#CLOSED_ITEMS[@]} 个）"
  for line in "${CLOSED_ITEMS[@]}"; do echo "  - $line"; done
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
  echo "提示：以上为 dry-run，未执行 commit、push 或 MR。"
else
  echo "提示：EOD 只处理安全兜底项；待处理/阻断项目请次日按提示处理。"
fi
