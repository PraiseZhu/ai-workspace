# shellcheck shell=bash
# shell/git-guard.sh
# Cross-shell (zsh + bash 3.2+ / Git Bash) guard for skipping git gates and force-pushing main/master.
#
# 跳过本地门禁与强推默认分支要用户授权（global-rules/CLAUDE.md「授权与执行」）。本机钩子在经 Cindy 开的会话里不运行，
# 这个终端函数补上同一道检查：
#   - `git commit` 带 --no-verify 或 -n（含 -an 这类合写）：拒
#   - `git push` 带 --no-verify：拒（push 的 -n 是 --dry-run，不拦）
#   - `git push` 强推指向 main / master（--force / -f / --force-with-lease / +ref，含 -n/--dry-run 干跑）：拒；
#     普通 `git push origin main` / `master` 及功能分支强推正常放行
#   - `PREFLIGHT_SKIP=1 git push`：只在 `git diff --quiet origin/main HEAD` 为真（树与 origin/main 相同，
#     即 create-pr 的空提交占位推送）时放行，否则拒；仓库没有 origin/main 时改用 origin/HEAD 比
# 放行：命令前加 GIT_SKIP_GATE_OK=1（用户已授权跳过），stderr 留一行「已按授权跳过 git 门禁」。
#
# 注意：本守卫只防手滑，不防故意绕过（`command git`、git 的绝对路径、`git -c core.hooksPath=...`、
# 自定义别名如 `git ci -n` 都拦不到）。

unalias git 2>/dev/null || true

# _git_guard_long_is <arg> <full option> <min length>: 0 when arg is the option or an accepted abbreviation.
_git_guard_long_is() {
  case "$2" in
    "$1"*) [ "${#1}" -ge "$3" ] && return 0 ;;
  esac
  return 1
}

# _git_guard_commit_skips <words to drop> <git args...>: 0 when the commit would skip hooks.
_git_guard_commit_skips() {
  local drop="$1" arg="" rest="" ch="" skip_next=0
  shift
  shift "$drop"
  for arg in "$@"; do
    if [ "$skip_next" -eq 1 ]; then
      skip_next=0
      continue
    fi
    case "$arg" in
      --) return 1 ;;
      --*=*) ;;
      --*)
        # `--no-veri` is the shortest unique prefix (`--no-ve` also matches --no-verbose).
        _git_guard_long_is "$arg" --no-verify 9 && return 0
        case "$arg" in
          --message|--file|--author|--date|--reuse-message|--reedit-message|--fixup|--squash|--template|--cleanup|--trailer|--pathspec-from-file)
            skip_next=1
            ;;
        esac
        ;;
      -?*)
        rest="${arg#-}"
        while [ -n "$rest" ]; do
          ch="${rest%"${rest#?}"}"
          rest="${rest#?}"
          case "$ch" in
            n) return 0 ;;
            # These take a value: the rest of the cluster, or the next word.
            m|F|c|C|t)
              [ -n "$rest" ] || skip_next=1
              break
              ;;
            # Optional value, attached only (e.g. -uno, -S<keyid>).
            u|S) break ;;
          esac
        done
        ;;
    esac
  done
  return 1
}

# _git_guard_push_skips <words to drop> <git args...>: 0 when the push would skip the pre-push hook.
_git_guard_push_skips() {
  local drop="$1" arg=""
  shift
  shift "$drop"
  for arg in "$@"; do
    case "$arg" in
      --) return 1 ;;
      --*=*) ;;
      --*) _git_guard_long_is "$arg" --no-verify 6 && return 0 ;;
    esac
  done
  return 1
}

# _git_guard_dst_is_protected <refname>: 0 when refname targets main or master (exact or Git '*' wildcard).
_git_guard_dst_is_protected() {
  local pat="$1" pre="" suf="" cand=""
  case "$pat" in
    main|master|heads/main|heads/master|refs/heads/main|refs/heads/master)
      return 0
      ;;
    *\**)
      # Git push refspec wildcards use a single '*' matching any characters (including '/').
      pre="${pat%%\**}"
      suf="${pat#*\*}"
      for cand in main master heads/main heads/master refs/heads/main refs/heads/master; do
        [ "${#cand}" -ge $(( ${#pre} + ${#suf} )) ] || continue
        case "$cand" in
          "$pre"*)
            case "$cand" in
              *"$suf") return 0 ;;
            esac
            ;;
        esac
      done
      ;;
  esac
  return 1
}

# _git_guard_current_branch <count of global options> <git args...>: prints current short branch name, or empty.
_git_guard_current_branch() {
  local n="$1" total=0 i=0 a=""
  shift
  total="$#"
  while [ "$i" -lt "$total" ]; do
    a="$1"
    shift
    if [ "$i" -lt "$n" ]; then
      set -- "$@" "$a"
    fi
    i=$((i + 1))
  done
  command git "$@" symbolic-ref --short -q HEAD 2>/dev/null || true
}

# _git_guard_upstream_merge <count of global options> <branch> <git args...>: prints branch.<branch>.merge ref, or empty.
_git_guard_upstream_merge() {
  local n="$1" cur="$2" total=0 i=0 a=""
  shift 2
  [ -n "$cur" ] || return 0
  total="$#"
  while [ "$i" -lt "$total" ]; do
    a="$1"
    shift
    if [ "$i" -lt "$n" ]; then
      set -- "$@" "$a"
    fi
    i=$((i + 1))
  done
  command git "$@" config --get "branch.${cur}.merge" 2>/dev/null || true
}

# _git_guard_has_local_protected <count of global options> <git args...>: 0 if local main or master exists.
_git_guard_has_local_protected() {
  local n="$1" total=0 i=0 a=""
  shift
  total="$#"
  while [ "$i" -lt "$total" ]; do
    a="$1"
    shift
    if [ "$i" -lt "$n" ]; then
      set -- "$@" "$a"
    fi
    i=$((i + 1))
  done
  command git "$@" rev-parse --verify -q refs/heads/main >/dev/null 2>&1 \
    || command git "$@" rev-parse --verify -q refs/heads/master >/dev/null 2>&1
}

# _git_guard_push_forces_protected <count of global options> <git args...>
# 0 when the push force-updates main or master (via -f, --force, --force-with-lease, --mirror, or +refspec).
_git_guard_push_forces_protected() {
  local nglobal="$1" drop=0 idx=0 arg="" opt="" rest="" ch=""
  local skip_next=0 after_dd=0 force_hard=0 force_lease=0 push_all=0 push_mirror=0 push_tags=0
  local pos_idx=0 targets_protected=0 plus_targets_protected=0
  local matching_refspec=0 plus_matching_refspec=0
  local is_plus=0 spec="" dst="" cur="" upstream_merge=""
  shift
  drop=$((nglobal + 1))

  for arg in "$@"; do
    idx=$((idx + 1))
    [ "$idx" -le "$drop" ] && continue

    if [ "$skip_next" -eq 1 ]; then
      skip_next=0
      continue
    fi

    if [ "$after_dd" -eq 0 ]; then
      case "$arg" in
        --)
          after_dd=1
          continue
          ;;
        --force)
          force_hard=1
          continue
          ;;
        --no-force)
          force_hard=0
          continue
          ;;
        --no-force-with-lease)
          force_lease=0
          continue
          ;;
        --all|--branches)
          push_all=1
          continue
          ;;
        --no-all|--no-branches)
          push_all=0
          continue
          ;;
        --mirror)
          push_mirror=1
          continue
          ;;
        --no-mirror)
          push_mirror=0
          continue
          ;;
        --tags)
          push_tags=1
          continue
          ;;
        --no-tags)
          push_tags=0
          continue
          ;;
        --repo|--receive-pack|--exec|--push-option|--recurse-submodules)
          skip_next=1
          continue
          ;;
        --*=*)
          opt="${arg%%=*}"
          if _git_guard_long_is "$opt" --force-with-lease 9; then
            force_lease=1
          fi
          continue
          ;;
        --*)
          if _git_guard_long_is "$arg" --force-with-lease 9; then
            force_lease=1
          elif _git_guard_long_is "$arg" --no-force-with-lease 12; then
            force_lease=0
          elif _git_guard_long_is "$arg" --mirror 3; then
            push_mirror=1
          elif _git_guard_long_is "$arg" --no-mirror 6; then
            push_mirror=0
          elif _git_guard_long_is "$arg" --all 4 || _git_guard_long_is "$arg" --branches 3; then
            push_all=1
          elif _git_guard_long_is "$arg" --no-all 7 || _git_guard_long_is "$arg" --no-branches 6; then
            push_all=0
          elif _git_guard_long_is "$arg" --tags 4; then
            push_tags=1
          elif _git_guard_long_is "$arg" --no-tags 7; then
            push_tags=0
          elif _git_guard_long_is "$arg" --repo 5 \
            || _git_guard_long_is "$arg" --receive-pack 6 \
            || _git_guard_long_is "$arg" --exec 3 \
            || _git_guard_long_is "$arg" --push-option 4 \
            || _git_guard_long_is "$arg" --recurse-submodules 6; then
            skip_next=1
          fi
          continue
          ;;
        -?*)
          rest="${arg#-}"
          while [ -n "$rest" ]; do
            ch="${rest%"${rest#?}"}"
            rest="${rest#?}"
            case "$ch" in
              f) force_hard=1 ;;
              o)
                [ -n "$rest" ] || skip_next=1
                break
                ;;
            esac
          done
          continue
          ;;
      esac
    fi

    pos_idx=$((pos_idx + 1))
    # First positional argument is <repository>; subsequent positional arguments are <refspec>s.
    [ "$pos_idx" -lt 2 ] && continue

    is_plus=0
    spec="$arg"
    case "$spec" in
      +*)
        is_plus=1
        spec="${spec#+}"
        ;;
    esac

    dst=""
    case "$spec" in
      :)
        matching_refspec=1
        [ "$is_plus" -eq 1 ] && plus_matching_refspec=1
        continue
        ;;
      *:*)
        dst="${spec##*:}"
        ;;
      HEAD|@)
        [ -n "$cur" ] || cur="$(_git_guard_current_branch "$nglobal" "$@")"
        dst="$cur"
        ;;
      *)
        dst="$spec"
        ;;
    esac

    if _git_guard_dst_is_protected "$dst"; then
      targets_protected=1
      [ "$is_plus" -eq 1 ] && plus_targets_protected=1
    fi
  done

  [ "$push_mirror" -eq 1 ] && return 0
  [ "$plus_targets_protected" -eq 1 ] && return 0
  if [ "$plus_matching_refspec" -eq 1 ]; then
    _git_guard_has_local_protected "$nglobal" "$@" && return 0
  fi

  if [ "$force_hard" -eq 1 ] || [ "$force_lease" -eq 1 ]; then
    [ "$targets_protected" -eq 1 ] && return 0
    if [ "$matching_refspec" -eq 1 ]; then
      _git_guard_has_local_protected "$nglobal" "$@" && return 0
    fi
    if [ "$pos_idx" -le 1 ]; then
      if [ "$push_all" -eq 1 ]; then
        _git_guard_has_local_protected "$nglobal" "$@" && return 0
        return 1
      fi
      [ "$push_tags" -eq 1 ] && return 1
      cur="$(_git_guard_current_branch "$nglobal" "$@")"
      if _git_guard_dst_is_protected "$cur"; then
        return 0
      fi
      upstream_merge="$(_git_guard_upstream_merge "$nglobal" "$cur" "$@")"
      if _git_guard_dst_is_protected "$upstream_merge"; then
        return 0
      fi
    fi
  fi

  return 1
}

# _git_guard_tree_matches_base <count of global options> <git args...>
# 0 when HEAD has the same tree as origin/main (origin/HEAD when origin/main is missing).
_git_guard_tree_matches_base() {
  local n="$1" total=0 i=0 a="" base="origin/main"
  shift
  total="$#"
  # Keep only the leading global options (-C dir, -c k=v, ...) so the diff runs in the same repo.
  while [ "$i" -lt "$total" ]; do
    a="$1"
    shift
    if [ "$i" -lt "$n" ]; then
      set -- "$@" "$a"
    fi
    i=$((i + 1))
  done
  if ! command git "$@" rev-parse --verify -q "${base}^{commit}" >/dev/null 2>&1; then
    base="origin/HEAD"
  fi
  command git "$@" diff --quiet "$base" HEAD -- >/dev/null 2>&1
}

# git_guard_check <git args...>
# Pure check (never runs the git subcommand itself). 0 = allowed, 1 = refused with the reason on stderr.
git_guard_check() {
  if [ -n "${ZSH_VERSION:-}" ]; then
    emulate -L sh
  fi

  local arg="" sub="" nglobal=0 skip_next=0 why="" next_cmd="git commit --dry-run"
  # Find the subcommand after git's global options (`git -C dir -c k=v push ...`).
  for arg in "$@"; do
    if [ "$skip_next" -eq 1 ]; then
      skip_next=0
      nglobal=$((nglobal + 1))
      continue
    fi
    case "$arg" in
      -C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env)
        skip_next=1
        nglobal=$((nglobal + 1))
        ;;
      -*)
        nglobal=$((nglobal + 1))
        ;;
      *)
        sub="$arg"
        break
        ;;
    esac
  done

  case "$sub" in
    commit)
      _git_guard_commit_skips $((nglobal + 1)) "$@" \
        && why='git commit 带 --no-verify / -n，会跳过提交前检查。'
      ;;
    push)
      if _git_guard_push_skips $((nglobal + 1)) "$@"; then
        next_cmd='git push --dry-run'
        why='git push 带 --no-verify，会跳过推送前检查。'
      elif _git_guard_push_forces_protected "$nglobal" "$@"; then
        next_cmd='git branch -vv'
        why='git push 强推指向 main / master（--force / -f / --force-with-lease / +ref）。'
      elif [ -n "${PREFLIGHT_SKIP:-}" ] && [ "${PREFLIGHT_SKIP}" != "0" ] \
        && ! _git_guard_tree_matches_base "$nglobal" "$@"; then
        next_cmd='git diff --stat origin/main HEAD'
        why='PREFLIGHT_SKIP 只用于树与 origin/main 相同的空提交占位推送；当前 HEAD 与 origin/main 有差异（或无法比较）。'
      fi
      ;;
    *) return 0 ;;
  esac

  [ -n "$why" ] || return 0
  if [ "${GIT_SKIP_GATE_OK:-}" = "1" ]; then
    printf '[git-guard] 已按授权跳过 git 门禁（GIT_SKIP_GATE_OK=1）：%s\n' "$why" >&2
    return 0
  fi
  printf '[git-guard] 拒绝执行：%s\n' "$why" >&2
  printf '[git-guard] 跳过门禁要用户授权；已获授权时在命令前加 GIT_SKIP_GATE_OK=1 并在 PR 正文写明跳过了什么。\n' >&2
  printf '下一步：%s\n' "$next_cmd" >&2
  return 1
}

git() {
  git_guard_check "$@" || return 1
  command git "$@"
}
