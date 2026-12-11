# shell/gh-body-guard.sh
# Cross-shell (zsh + bash 3.2+ / Git Bash) guard for `gh issue|pr create|edit` bodies.
#
# 拦住会把 issue / PR 正文写空或写坏的调用。和 claude/scripts/hooks/gh-body-guard.js 拦的是同一类事，
# 但装在终端里，经 Cindy 开的会话（不跑 hooks）也生效：
#   - --body / -b 是空串或只有空白（"$(...)" 生成失败时就是这样，2026-11-01 mivo#1326 事故）
#   - --body-file / -F 是 -（从标准输入读）、文件不存在、不是普通文件（管道、进程替换）、空文件
#   - edit 时正文文件里没有二级标题（## ），edit 会整段覆盖原正文
# 终端函数拿到的是展开后的参数，看不到 "$(...)" 这种写法本身；本机会话里仍由 hook 在展开前拦。
# 放行：命令前加 GH_BODY_GUARD_OVERRIDE=1。
#
# 注意：本守卫只防手滑，不防故意绕过（`command gh`、gh 的绝对路径仍可直接调用）。

unalias gh 2>/dev/null || true

_gh_body_guard_body() {
  case "$1" in
    *[![:space:]]*) return 0 ;;
  esac
  _GH_BODY_GUARD_WHY='--body 是空串或只有空白，会把正文写成空（"$(...)" 生成失败时就是这样）。'
  return 1
}

_gh_body_guard_file() {
  # $1 = create|edit, $2 = --body-file value
  if [ "$2" = "-" ]; then
    _GH_BODY_GUARD_WHY='--body-file - 从标准输入读正文，运行前看不到内容。'
    return 1
  fi
  if [ ! -e "$2" ]; then
    _GH_BODY_GUARD_WHY="--body-file $2 不存在。"
    return 1
  fi
  if [ ! -f "$2" ]; then
    _GH_BODY_GUARD_WHY="--body-file $2 不是普通文件（管道或进程替换），运行前看不到内容。"
    return 1
  fi
  if ! command grep -q -e '[^[:space:]]' -- "$2" 2>/dev/null; then
    _GH_BODY_GUARD_WHY="--body-file $2 是空文件。"
    return 1
  fi
  if [ "$1" = "edit" ] && ! command grep -q -e '^##[[:space:]]' -- "$2" 2>/dev/null; then
    _GH_BODY_GUARD_WHY="--body-file $2 里没有二级标题（## ），不像完整正文，edit 会整段覆盖原正文。"
    return 1
  fi
  return 0
}

# Returns 0 when the gh call may run; 1 with _GH_BODY_GUARD_WHY set when it must be refused.
_gh_body_guard_check() {
  _GH_BODY_GUARD_WHY=""
  [ "${GH_BODY_GUARD_OVERRIDE:-}" = "1" ] && return 0
  # bash 3.2 with `set -u` treats an empty "$@" as unbound.
  [ "$#" -gt 0 ] || return 0
  local group=""
  local verb=""
  local skip=""
  local expect=""
  local arg=""
  # Find the command words the way gh (cobra) does: flags may come first, e.g. `gh -R o/r issue edit` or
  # `gh issue -R o/r edit`. A flag without "=" or an attached value takes the next word as its value.
  for arg in "$@"; do
    if [ -n "$skip" ]; then
      skip=""
      continue
    fi
    case "$arg" in
      --) break ;;
      --*=*) continue ;;
      --*|-?) skip=1; continue ;;
      -*) continue ;;
    esac
    if [ -z "$group" ]; then
      group="$arg"
    else
      verb="$arg"
      break
    fi
  done
  case "$group" in
    issue|pr) ;;
    *) return 0 ;;
  esac
  case "$verb" in
    create|edit) ;;
    *) return 0 ;;
  esac
  # gh (pflag) drops the "=" in "-b=<value>" / "-F=<value>", so those forms are matched before the attached form.
  for arg in "$@"; do
    case "$expect" in
      body)
        expect=""
        _gh_body_guard_body "$arg" || return 1
        continue
        ;;
      file)
        expect=""
        _gh_body_guard_file "$verb" "$arg" || return 1
        continue
        ;;
    esac
    case "$arg" in
      --) break ;;
      --body|-b) expect="body" ;;
      --body=*) _gh_body_guard_body "${arg#--body=}" || return 1 ;;
      -b=*) _gh_body_guard_body "${arg#-b=}" || return 1 ;;
      -b?*) _gh_body_guard_body "${arg#-b}" || return 1 ;;
      --body-file|-F) expect="file" ;;
      --body-file=*) _gh_body_guard_file "$verb" "${arg#--body-file=}" || return 1 ;;
      -F=*) _gh_body_guard_file "$verb" "${arg#-F=}" || return 1 ;;
      -F?*) _gh_body_guard_file "$verb" "${arg#-F}" || return 1 ;;
    esac
  done
  # A flag left without a value is gh's own usage error; let gh report it.
  return 0
}

gh() {
  if [ -n "${ZSH_VERSION:-}" ]; then
    emulate -L sh
  fi
  if [ "$#" -eq 0 ]; then
    command gh
    return $?
  fi
  local _GH_BODY_GUARD_WHY=""
  if ! _gh_body_guard_check "$@"; then
    printf '%s\n' \
      "[GhBodyGuard] ${_GH_BODY_GUARD_WHY}" \
      '做法：先单独一步把正文写进文件，确认非空、有二级标题，再用 gh … --body-file <文件>。' \
      '确实要这样写时，在命令前加 GH_BODY_GUARD_OVERRIDE=1。' >&2
    return 1
  fi
  command gh "$@"
}
