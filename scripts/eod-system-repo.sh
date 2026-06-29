#!/usr/bin/env bash
# EOD 系统级 repo 兜底：处理 ~/.claude 这类非 Project 的"个人配置仓"
#
# 与 eod-gitlab-submit.sh 的差异：
# - 直接 commit + push 默认分支（无 feature 分支、无 MR 流程）
# - push 到所有已配置 remote（dotclaude + claude-home-backup 等）
# - 保留同等硬阈值安全检查（密钥/大文件/冲突标记）
#
# 例外授权说明（与 EOD 通用规则的 "不直接 push 默认分支" 冲突）：
# 系统 repo 是单用户个人配置仓，无 review 协作场景，main 即唯一工作分支；
# push = 备份动作（不是部署），不影响他人，因此豁免。
# 仓库白名单写死在脚本顶部，不接受任意 --repo 注入。
#
# 用法:
#   eod-system-repo.sh [--dry-run]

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

# 系统 repo 白名单（写死，不接受 CLI 注入）
SYSTEM_REPOS=(
  "$HOME/.claude"
)

DRY_RUN=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help)
      echo "用法: eod-system-repo.sh [--dry-run]"
      echo "白名单仓库（写死）: ${SYSTEM_REPOS[*]}"
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      exit 1
      ;;
  esac
done

TODAY="$(date +%Y-%m-%d)"
NOW="$(date +'%Y-%m-%d %H:%M')"
COMMIT_MESSAGE="chore(eod): auto-backup $NOW [auto-EOD]"

declare -a CLOSED_ITEMS AUTO_ITEMS PENDING_ITEMS BLOCKED_ITEMS

add_line() {
  case "$1" in
    closed)  CLOSED_ITEMS+=("$2") ;;
    auto)    AUTO_ITEMS+=("$2") ;;
    pending) PENDING_ITEMS+=("$2") ;;
    blocked) BLOCKED_ITEMS+=("$2") ;;
  esac
}

# 列出工作区改动的文件路径
sys_status_paths() {
  git -C "$1" status --porcelain 2>/dev/null | sed -E 's/^.{3}//; s/^"//; s/"$//' | sed '/^$/d'
}

# 简化版安全检查（系统 repo 不涉及 submodule，删除比例阈值也放宽）
sys_check_safety() {
  local repo="$1" hit=0 files=() f size

  if eod_has_conflict_state "$repo"; then
    echo "存在 merge/rebase 冲突状态"
    return 1
  fi

  while IFS= read -r f; do [ -n "$f" ] && files+=("$f"); done < <(sys_status_paths "$repo")

  for f in "${files[@]}"; do
    if [ -f "$repo/$f" ]; then
      size="$(stat -f %z "$repo/$f" 2>/dev/null || echo 0)"
      if [ "${size:-0}" -gt 5242880 ]; then
        echo "大文件超过 5MB：$f"
        hit=1
      fi
      if LC_ALL=C grep -nE '^(<<<<<<<|=======|>>>>>>>)' "$repo/$f" >/dev/null 2>&1; then
        echo "冲突标记：$f"
        hit=1
      fi
      if LC_ALL=C grep -Iq . "$repo/$f" 2>/dev/null; then
        if grep -IEq '(AKIA|ASIA)[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{36,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|-----BEGIN (RSA |EC |DSA )?PRIVATE KEY-----|(secret|password|token|api[_-]?key)[[:space:]]*[:=][[:space:]]*["'\''][^"'\'']{16,}' "$repo/$f" 2>/dev/null; then
          echo "疑似密钥：$f"
          hit=1
        fi
      else
        echo "二进制文件变更：$f"
        hit=1
      fi
    fi
  done

  return "$hit"
}

# 探测某 remote/branch 状态：输出 "ok:<sha>" / "missing:" / "broken:<reason>"
sys_remote_status() {
  local repo="$1" remote="$2" branch="$3" out rc
  out="$(GIT_TERMINAL_PROMPT=0 git -C "$repo" ls-remote --heads "$remote" "$branch" 2>&1)"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    # 提取最简短错误（auth fail / not found / network 等）
    local reason
    reason="$(printf '%s' "$out" | grep -iE 'permission|could not|not found|denied|host|connection' | head -1 | tr -d '\n' | cut -c1-80)"
    [ -z "$reason" ] && reason="ls-remote exit $rc"
    echo "broken:$reason"
    return
  fi
  if [ -z "$out" ]; then
    echo "missing:"
    return
  fi
  echo "ok:$(printf '%s' "$out" | awk 'NR == 1 {print $1}')"
}

# 分类所有 remote：填充三个全局数组 PUSH_NEEDED / IN_SYNC / BROKEN_REMOTES
sys_classify_remotes() {
  local repo="$1" branch="$2" local_head status remote
  local_head="$(git -C "$repo" rev-parse HEAD 2>/dev/null)"
  PUSH_NEEDED=()
  IN_SYNC=()
  BROKEN_REMOTES=()
  while IFS= read -r remote; do
    [ -z "$remote" ] && continue
    status="$(sys_remote_status "$repo" "$remote" "$branch")"
    case "$status" in
      ok:*)
        local remote_head="${status#ok:}"
        if [ "$remote_head" = "$local_head" ]; then
          IN_SYNC+=("$remote")
        elif git -C "$repo" merge-base --is-ancestor "$remote_head" "$local_head" 2>/dev/null; then
          PUSH_NEEDED+=("$remote")
        else
          # 远端有独有 commit，跳过避免覆盖
          BROKEN_REMOTES+=("${remote}（远端分叉，需手动 merge）")
        fi
        ;;
      missing:)
        PUSH_NEEDED+=("$remote")
        ;;
      broken:*)
        BROKEN_REMOTES+=("${remote}（${status#broken:}）")
        ;;
    esac
  done < <(git -C "$repo" remote)
}

process_system_repo() {
  local repo="$1" name branch reasons push_results=()
  name="$(basename "$repo")"
  [ "$repo" = "$HOME/.claude" ] && name="~/.claude"

  if ! eod_is_git_project "$repo"; then
    add_line blocked "${name}：非 git 仓库"
    return
  fi

  branch="$(eod_current_branch "$repo")"
  if [ -z "$branch" ]; then
    add_line blocked "${name}：游离 HEAD"
    return
  fi

  local will_commit=0
  # ── 路径 A：工作区脏 → 先安全检查再 commit ──
  if eod_has_uncommitted "$repo"; then
    if ! reasons="$(sys_check_safety "$repo" 2>&1)"; then
      add_line pending "${name}：改动不安全，跳过自动提交（${reasons}）"
      return
    fi
    will_commit=1

    if [ "$DRY_RUN" -eq 0 ]; then
      git -C "$repo" add -A
      if git -C "$repo" diff --cached --quiet; then
        add_line closed "${name}：暂存后无变更"
        return
      fi
      if ! GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-praisetodesign-stack}" \
           GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-zhuzan@xd.com}" \
           GIT_COMMITTER_NAME="${GIT_COMMITTER_NAME:-praisetodesign-stack}" \
           GIT_COMMITTER_EMAIL="${GIT_COMMITTER_EMAIL:-zhuzan@xd.com}" \
           git -C "$repo" commit -q -m "$COMMIT_MESSAGE"; then
        add_line blocked "${name}：commit 失败"
        return
      fi
    fi
  fi

  # ── 路径 B：分类所有 remote ──
  sys_classify_remotes "$repo" "$branch"

  # 坏的 remote 永远进 pending（不阻断主流程）
  if [ "${#BROKEN_REMOTES[@]}" -gt 0 ]; then
    add_line pending "${name}：以下 remote 跳过（${BROKEN_REMOTES[*]}）"
  fi

  # dry-run 且有未提交改动 → 推算所有非 broken remote 都将落后
  if [ "$DRY_RUN" -eq 1 ] && [ "$will_commit" -eq 1 ]; then
    local push_targets=()
    [ "${#PUSH_NEEDED[@]}" -gt 0 ] && push_targets+=("${PUSH_NEEDED[@]}")
    [ "${#IN_SYNC[@]}" -gt 0 ] && push_targets+=("${IN_SYNC[@]}")
    if [ "${#push_targets[@]}" -eq 0 ]; then
      add_line pending "${name}：dirty 但无可用 remote 可 push"
    else
      add_line auto "${name}：将 commit + push 到 ${push_targets[*]}（分支 ${branch}）"
    fi
    return
  fi

  if [ "${#PUSH_NEEDED[@]}" -eq 0 ]; then
    if [ "${#IN_SYNC[@]}" -gt 0 ]; then
      add_line closed "${name}：已收口（${IN_SYNC[*]} 已同步，分支 ${branch}）"
    else
      add_line closed "${name}：无可用 remote 可 push"
    fi
    return
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    add_line auto "${name}：将 push 到 ${PUSH_NEEDED[*]}（分支 ${branch}）"
    return
  fi

  for remote in "${PUSH_NEEDED[@]}"; do
    if GIT_TERMINAL_PROMPT=0 git -C "$repo" push "$remote" "$branch" >/dev/null 2>&1; then
      push_results+=("${remote}✓")
    else
      push_results+=("${remote}✗")
    fi
  done

  if printf '%s\n' "${push_results[@]}" | grep -q '✗'; then
    add_line blocked "${name}：部分 remote push 失败（${push_results[*]}）"
  else
    add_line auto "${name}：已 commit + push（${push_results[*]}，分支 ${branch}）"
  fi
}

for repo in "${SYSTEM_REPOS[@]}"; do
  process_system_repo "$repo"
done

total="${#SYSTEM_REPOS[@]}"
echo "## EOD 系统 repo 兜底扫描（共 $total 个）"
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
if [ "${#BLOCKED_ITEMS[@]}" -gt 0 ]; then
  echo "阻断（${#BLOCKED_ITEMS[@]} 个）"
  for line in "${BLOCKED_ITEMS[@]}"; do echo "  - $line"; done
  echo ""
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "提示：以上为 dry-run，未执行 commit 或 push。"
else
  echo "提示：系统 repo 直接 commit + push 默认分支 + 全部 remote（豁免 EOD 通用规则的「不 push 默认分支」约束，因系统 repo 单用户个人配置）。"
fi
