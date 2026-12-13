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
    return $?
  elif command -v gtimeout >/dev/null 2>&1; then
    gtimeout "$timeout_sec" "$bin" "$@"
    return $?
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import os, signal, subprocess, sys
t = float(sys.argv[1])
p = subprocess.Popen(sys.argv[2:], start_new_session=True)
try:
    sys.exit(p.wait(timeout=t))
except subprocess.TimeoutExpired:
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(p.pid, sig)
        except OSError:
            p.terminate() if sig == signal.SIGTERM else p.kill()
        try:
            p.wait(timeout=1)
            break
        except subprocess.TimeoutExpired:
            pass
    sys.exit(124)
' "$timeout_sec" "$bin" "$@"
    return $?
  elif command -v node >/dev/null 2>&1; then
    node -e '
const { spawn } = require("node:child_process");
const ms = Math.max(1, Math.round(Number(process.argv[1]) * 1000));
const child = spawn(process.argv[2], process.argv.slice(3), { stdio: "inherit", detached: true });
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
  setTimeout(() => {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
  }, 500).unref();
}, ms);
timer.unref();
child.on("error", () => process.exit(127));
child.on("exit", (code, sig) => {
  clearTimeout(timer);
  process.exit(timedOut ? 124 : (code ?? (sig ? 128 : 1)));
});
' "$timeout_sec" "$bin" "$@"
    return $?
  fi

  local child_pid="" wd_pid="" rc=0 timed_out_file=""
  timed_out_file="${TMPDIR:-/tmp}/gh-app-to-$$-${RANDOM:-0}"
  rm -f "$timed_out_file" 2>/dev/null || true
  "$bin" "$@" &
  child_pid=$!
  (
    exec >/dev/null 2>&1
    sleep "$timeout_sec" &
    _sp=$!
    trap 'kill "$_sp" 2>/dev/null || true; exit 0' TERM INT
    wait "$_sp" 2>/dev/null || exit 0
    : > "$timed_out_file"
    pkill -TERM -P "$child_pid" 2>/dev/null || true
    kill -TERM "$child_pid" 2>/dev/null || true
    sleep 1 2>/dev/null || true
    pkill -KILL -P "$child_pid" 2>/dev/null || true
    kill -KILL "$child_pid" 2>/dev/null || true
  ) &
  wd_pid=$!
  wait "$child_pid" 2>/dev/null || rc=$?
  kill "$wd_pid" 2>/dev/null || true
  wait "$wd_pid" 2>/dev/null || true
  if [ -e "$timed_out_file" ]; then
    rm -f "$timed_out_file" 2>/dev/null || true
    return 124
  fi
  return "$rc"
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
