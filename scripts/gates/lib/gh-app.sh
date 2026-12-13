# Shared helper to invoke GitHub CLI via installed approve-exec `scripts/bin/gh-app`.
# Rules:
# - If GH_TOKEN is already set, call `command gh` directly.
# - Otherwise locate `gh-app` under $HOME and invoke it.
# - If `gh-app` is missing, emit `gh_app_missing` once to stderr and fall back to `command gh`.
# - If `gh-app` errors or times out, emit `gh_app_error` once to stderr and fall back to `command gh`.
# - Never prints GH_TOKEN or raw gh-app stderr on fallback.

_GH_APP_MISSING_WARNED="${_GH_APP_MISSING_WARNED:-0}"
_GH_APP_ERROR_WARNED="${_GH_APP_ERROR_WARNED:-0}"
_GH_APP_BIN=""
_GH_APP_MODE=""

gh_app_find() {
  local home="${HOME:-${USERPROFILE:-}}"
  [ -n "$home" ] || return 1
  local candidate
  for candidate in \
    "$home/.claude/skills/approve-exec/scripts/bin/gh-app" \
    "$home/.agents/skills/approve-exec/scripts/bin/gh-app" \
    "$home/AI-Agent/Claude/projects/Project Skills/skills/approve-exec/scripts/bin/gh-app"
  do
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

gh_app_resolve() {
  _GH_APP_BIN=""
  if [ -n "${GH_TOKEN:-}" ]; then
    _GH_APP_MODE="direct"
    return 0
  fi
  local found=""
  if found="$(gh_app_find)"; then
    _GH_APP_BIN="$found"
    _GH_APP_MODE="app"
    return 0
  fi
  _GH_APP_MODE="missing"
  if [ "${_GH_APP_MISSING_WARNED:-0}" != "1" ]; then
    _GH_APP_MISSING_WARNED=1
    printf 'gh_app_missing\n' >&2
  fi
  return 0
}

_gh_app_exec_bin() {
  local bin="$1"
  shift
  local timeout_sec="${GH_APP_TIMEOUT_SEC:-60}"
  if command -v timeout >/dev/null 2>&1; then
    timeout "$timeout_sec" "$bin" "$@"
  elif command -v gtimeout >/dev/null 2>&1; then
    gtimeout "$timeout_sec" "$bin" "$@"
  else
    "$bin" "$@"
  fi
}

gh_app_exec_resolved() {
  local quiet_stderr=0
  if [ "${1:-}" = "--quiet-stderr" ]; then
    quiet_stderr=1
    shift
  fi

  if [ "${_GH_APP_MODE:-}" = "app" ] && [ -n "${_GH_APP_BIN:-}" ] && [ "${_GH_APP_ERROR_WARNED:-0}" != "1" ]; then
    local out=""
    local rc=0
    out="$(_gh_app_exec_bin "$_GH_APP_BIN" "$@" 2>/dev/null)" || rc=$?
    if [ "$rc" -eq 0 ]; then
      [ -n "$out" ] && printf '%s\n' "$out"
      return 0
    fi
    _GH_APP_ERROR_WARNED=1
    printf 'gh_app_error\n' >&2
  fi

  if [ "$quiet_stderr" -eq 1 ]; then
    command gh "$@" 2>/dev/null
  else
    command gh "$@"
  fi
}

gh_app_run() {
  local quiet_stderr=0
  if [ "${1:-}" = "--quiet-stderr" ]; then
    quiet_stderr=1
    shift
  fi
  gh_app_resolve
  if [ "$quiet_stderr" -eq 1 ]; then
    gh_app_exec_resolved --quiet-stderr "$@"
  else
    gh_app_exec_resolved "$@"
  fi
}
