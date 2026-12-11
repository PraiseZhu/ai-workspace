# shell/git-guard.sh
# Cross-shell (zsh + bash 3.2+ / Git Bash) guard for skipping git gates.
#
# 跳过本地门禁要用户授权（global-rules/CLAUDE.md「跳过门禁」）。本机钩子在经 Cindy 开的会话里不运行，
# 这个终端函数补上同一道检查：
#   - `git commit` 带 --no-verify 或 -n（含 -an 这类合写）：拒
#   - `git push` 带 --no-verify：拒（push 的 -n 是 --dry-run，不拦）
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

  local arg="" sub="" nglobal=0 skip_next=0 why=""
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
        why='git push 带 --no-verify，会跳过推送前检查。'
      elif [ -n "${PREFLIGHT_SKIP:-}" ] && [ "${PREFLIGHT_SKIP}" != "0" ] \
        && ! _git_guard_tree_matches_base "$nglobal" "$@"; then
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
  return 1
}

git() {
  git_guard_check "$@" || return 1
  command git "$@"
}
