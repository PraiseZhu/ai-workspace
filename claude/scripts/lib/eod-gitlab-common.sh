#!/usr/bin/env bash
# Shared helpers for EOD GitLab/GitHub fallback scripts.
# Dual-stack: detects platform per repo (github.com → gh, else → glab).

EOD_PROJECTS_ROOT="${EOD_PROJECTS_ROOT:-/Users/praise/AI-Agent/Claude/projects}"
EOD_SOURCE_ROOT="${EOD_SOURCE_ROOT:-/Users/praise/AI-Agent/Claude/capabilities/source}"

eod_project_name() {
  basename "$1"
}

eod_project_slug() {
  basename "$1" \
    | tr '[:upper:]' '[:lower:]' \
    | sed -E 's/^project[[:space:]]+//; s/[^a-z0-9]+/-/g; s/^-+//; s/-+$//'
}

eod_find_projects() {
  local root="${1:-$EOD_PROJECTS_ROOT}"
  find "$root" -maxdepth 1 -type d -name 'Project *' -print 2>/dev/null | sort
}

eod_is_git_project() {
  git -C "$1" rev-parse --is-inside-work-tree >/dev/null 2>&1
}

eod_git_toplevel() {
  git -C "$1" rev-parse --show-toplevel 2>/dev/null || true
}

eod_current_branch() {
  git -C "$1" symbolic-ref --quiet --short HEAD 2>/dev/null || true
}

eod_default_branch() {
  local repo="$1" branch
  branch="$(git -C "$repo" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)"
  if [ -n "$branch" ]; then
    printf '%s\n' "$branch"
    return 0
  fi
  if git -C "$repo" show-ref --verify --quiet refs/heads/main || git -C "$repo" ls-remote --exit-code --heads origin main >/dev/null 2>&1; then
    printf 'main\n'
    return 0
  fi
  if git -C "$repo" show-ref --verify --quiet refs/heads/master || git -C "$repo" ls-remote --exit-code --heads origin master >/dev/null 2>&1; then
    printf 'master\n'
    return 0
  fi
  printf 'main\n'
}

eod_origin_url() {
  git -C "$1" remote get-url origin 2>/dev/null || true
}

# 平台识别：github.com → github，否则 gitlab
eod_detect_platform() {
  local repo="$1" url
  url="$(eod_origin_url "$repo")"
  if printf '%s' "$url" | grep -qE 'github\.com'; then
    printf 'github\n'
  else
    printf 'gitlab\n'
  fi
}

eod_remote_head() {
  local repo="$1" branch="$2"
  GIT_TERMINAL_PROMPT=0 git -C "$repo" ls-remote --heads origin "$branch" 2>/dev/null | awk 'NR == 1 {print $1}'
}

eod_has_uncommitted() {
  [ -n "$(git -C "$1" status --porcelain 2>/dev/null)" ]
}

eod_has_conflict_state() {
  local repo="$1" git_dir
  git_dir="$(git -C "$repo" rev-parse --git-dir 2>/dev/null || true)"
  [ -n "$git_dir" ] || return 1
  [ -e "$repo/$git_dir/MERGE_HEAD" ] \
    || [ -d "$repo/$git_dir/rebase-merge" ] \
    || [ -d "$repo/$git_dir/rebase-apply" ] \
    || [ -e "$repo/$git_dir/CHERRY_PICK_HEAD" ]
}

_eod_resolve_path() {
  local p="$1" target=""
  while [ -L "$p" ]; do
    target="$(readlink "$p")"
    case "$target" in
      /*) p="$target" ;;
      *) p="$(dirname "$p")/$target" ;;
    esac
  done
  printf '%s\n' "$p"
}

_eod_load_gh_app() {
  if command -v gh_app_resolve >/dev/null 2>&1 && command -v gh_app_exec_resolved >/dev/null 2>&1; then
    return 0
  fi
  local self="${BASH_SOURCE[0]:-}"
  if [ -z "$self" ] && [ -n "${ZSH_VERSION:-}" ]; then
    eval 'self="${(%):-%N}"'
  fi
  local candidate="" resolved="" dir=""
  if [ -n "$self" ]; then
    resolved="$(_eod_resolve_path "$self")"
    dir="$(CDPATH='' cd -- "$(dirname "$resolved")" 2>/dev/null && pwd -P)"
    if [ -n "$dir" ] && [ -r "$dir/../../../scripts/gates/lib/gh-app.sh" ]; then
      # shellcheck source=../../../scripts/gates/lib/gh-app.sh
      . "$dir/../../../scripts/gates/lib/gh-app.sh"
      return 0
    fi
  fi
  if [ -r "$EOD_SOURCE_ROOT/scripts/lib/gh-app.sh" ]; then
    . "$EOD_SOURCE_ROOT/scripts/lib/gh-app.sh"
    return 0
  fi
  if [ -e "$EOD_SOURCE_ROOT/scripts/check-pr-issue.sh" ]; then
    resolved="$(_eod_resolve_path "$EOD_SOURCE_ROOT/scripts/check-pr-issue.sh")"
    dir="$(CDPATH='' cd -- "$(dirname "$resolved")" 2>/dev/null && pwd -P)"
    if [ -n "$dir" ] && [ -r "$dir/lib/gh-app.sh" ]; then
      . "$dir/lib/gh-app.sh"
      return 0
    fi
  fi
  candidate="$EOD_PROJECTS_ROOT/Project ClaudeHome/scripts/gates/lib/gh-app.sh"
  if [ -r "$candidate" ]; then
    # shellcheck source=../../../scripts/gates/lib/gh-app.sh
    . "$candidate"
    return 0
  fi
  # Standalone fallback if helper file is unavailable in an isolated copy.
  _GH_APP_MISSING_WARNED="${_GH_APP_MISSING_WARNED:-0}"
  _GH_APP_ERROR_WARNED="${_GH_APP_ERROR_WARNED:-0}"
  _GH_APP_BIN=""
  _GH_APP_MODE=""
  gh_app_find() {
    local home="${HOME:-${USERPROFILE:-}}" p=""
    [ -n "$home" ] || return 1
    for p in \
      "$home/.claude/skills/approve-exec/scripts/bin/gh-app" \
      "$home/.agents/skills/approve-exec/scripts/bin/gh-app" \
      "$home/AI-Agent/Claude/projects/Project ClaudeHome/skills/approve-exec/scripts/bin/gh-app"
    do
      if [ -f "$p" ] && [ -x "$p" ]; then printf '%s\n' "$p"; return 0; fi
    done
    return 1
  }
  gh_app_resolve() {
    _GH_APP_BIN=""
    if [ -n "${GH_TOKEN:-}" ]; then _GH_APP_MODE="direct"; return 0; fi
    local found=""
    if found="$(gh_app_find)"; then _GH_APP_BIN="$found"; _GH_APP_MODE="app"; return 0; fi
    _GH_APP_MODE="missing"
    if [ "${_GH_APP_MISSING_WARNED:-0}" != "1" ]; then
      _GH_APP_MISSING_WARNED=1
      printf 'gh_app_missing\n' >&2
    fi
  }
  _gh_app_parse_timeout() {
    local raw="${1:-}" fallback="${2:-60}"
    case "$fallback" in ''|*[!0-9.]*|*.*.*) fallback=60 ;; esac
    case "$fallback" in .|0|0.*) case "$fallback" in *[1-9]*) ;; *) fallback=60 ;; esac ;; esac
    case "$raw" in ''|*[!0-9.]*|*.*.*) printf '%s\n' "$fallback"; return 0 ;; esac
    case "$raw" in .|0|0.*) case "$raw" in *[1-9]*) ;; *) printf '%s\n' "$fallback"; return 0 ;; esac ;; esac
    printf '%s\n' "$raw"
  }
  _gh_app_collect_descendants() {
    local pid="$1" kids="" kid=""
    command -v pgrep >/dev/null 2>&1 || return 0
    kids="$(pgrep -P "$pid" 2>/dev/null || true)"
    for kid in $kids; do
      printf '%s\n' "$kid"
      _gh_app_collect_descendants "$kid"
    done
  }
  _gh_app_exec_bin() {
    local bin="$1"
    shift
    local timeout_sec=""
    timeout_sec="$(_gh_app_parse_timeout "${GH_APP_TIMEOUT_SEC:-}" "${_GH_APP_DEFAULT_TIMEOUT_SEC:-60}")"
    if command -v timeout >/dev/null 2>&1; then
      timeout -k 1 "$timeout_sec" "$bin" "$@"
      return $?
    elif command -v gtimeout >/dev/null 2>&1; then
      gtimeout -k 1 "$timeout_sec" "$bin" "$@"
      return $?
    elif command -v python3 >/dev/null 2>&1; then
      python3 -c '
import os, signal, subprocess, sys
t = float(sys.argv[1])
p = subprocess.Popen(sys.argv[2:], start_new_session=True)
try:
    sys.exit(p.wait(timeout=t))
except subprocess.TimeoutExpired:
    try:
        os.killpg(p.pid, signal.SIGTERM)
    except OSError:
        p.terminate()
    try:
        p.wait(timeout=0.2)
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except OSError:
        p.kill()
    try:
        p.wait(timeout=1)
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
const killGroup = (sig) => {
  try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
};
const timer = setTimeout(() => {
  timedOut = true;
  killGroup("SIGTERM");
  setTimeout(() => killGroup("SIGKILL"), 200).unref();
}, ms);
timer.unref();
child.on("error", () => process.exit(127));
child.on("exit", (code, sig) => {
  clearTimeout(timer);
  if (timedOut) {
    killGroup("SIGKILL");
    process.exit(124);
  }
  process.exit(code ?? (sig ? 128 : 1));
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
      _desc="$(_gh_app_collect_descendants "$child_pid")"
      for _p in $_desc; do kill -TERM "$_p" 2>/dev/null || true; done
      pkill -TERM -P "$child_pid" 2>/dev/null || true
      kill -TERM "$child_pid" 2>/dev/null || true
      sleep 0.2 2>/dev/null || sleep 1 2>/dev/null || true
      _desc2="$(_gh_app_collect_descendants "$child_pid")"
      for _p in $_desc $_desc2; do kill -KILL "$_p" 2>/dev/null || true; done
      pkill -KILL -P "$child_pid" 2>/dev/null || true
      kill -KILL "$child_pid" 2>/dev/null || true
    ) &
    wd_pid=$!
    wait "$child_pid" 2>/dev/null || rc=$?
    if [ -e "$timed_out_file" ]; then
      wait "$wd_pid" 2>/dev/null || true
      rm -f "$timed_out_file" 2>/dev/null || true
      return 124
    fi
    kill "$wd_pid" 2>/dev/null || true
    wait "$wd_pid" 2>/dev/null || true
    if [ -e "$timed_out_file" ]; then
      rm -f "$timed_out_file" 2>/dev/null || true
      return 124
    fi
    return "$rc"
  }
  gh_app_exec_resolved() {
    local quiet=0
    if [ "${1:-}" = "--quiet-stderr" ]; then quiet=1; shift; fi
    if [ "${_GH_APP_MODE:-}" = "app" ] && [ -n "${_GH_APP_BIN:-}" ] && [ "${_GH_APP_ERROR_WARNED:-0}" != "1" ]; then
      local out="" rc=0
      out="$(_gh_app_exec_bin "$_GH_APP_BIN" "$@" 2>/dev/null)" || rc=$?
      if [ "$rc" -eq 0 ]; then [ -n "$out" ] && printf '%s\n' "$out"; return 0; fi
      _GH_APP_ERROR_WARNED=1
      printf 'gh_app_error\n' >&2
    fi
    if [ "$quiet" -eq 1 ]; then command gh "$@" 2>/dev/null; else command gh "$@"; fi
  }
}

# 双栈：github 走 gh-app / gh pr list，gitlab 走 glab mr list
# 返回 JSON 数组。github 字段：number/title/state/url/createdAt/body；gitlab：iid/title/state/web_url/created_at/description
eod_open_mrs_json() {
  local repo="$1" branch="$2" platform
  platform="$(eod_detect_platform "$repo")"
  if ! command -v jq >/dev/null 2>&1; then
    printf '[]\n'
    return 0
  fi
  if [ "$platform" = "github" ]; then
    _eod_load_gh_app
    if [ -n "${GH_TOKEN:-}" ]; then
      if ! command -v gh >/dev/null 2>&1; then printf '[]\n'; return 0; fi
    else
      if ! gh_app_find >/dev/null 2>&1 && ! command -v gh >/dev/null 2>&1; then printf '[]\n'; return 0; fi
    fi
    gh_app_resolve
    (
      cd "$repo" 2>/dev/null || exit 1
      GIT_TERMINAL_PROMPT=0 gh_app_exec_resolved --quiet-stderr pr list --head "$branch" --json number,title,state,url,createdAt,body
    ) || printf '[]\n'
  else
    if ! command -v glab >/dev/null 2>&1; then printf '[]\n'; return 0; fi
    local gitlab_host="${GITLAB_HOST:-}"
    if [ -z "$gitlab_host" ]; then
      local lv_path="${AI_WORKSPACE_LOCAL_VALUES:-$HOME/.config/ai-workspace/local-values.json}"
      if [ -r "$lv_path" ]; then
        gitlab_host="$(jq -r '.internal_hosts.company_git_host // empty' "$lv_path" 2>/dev/null || true)"
      fi
    fi
    gitlab_host="$(printf '%s' "$gitlab_host" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    case "$gitlab_host" in
      ''|'<'*'>'|*'<company-git-host>'*)
        printf 'eod-gitlab-common: 缺有效本机配置 internal_hosts.company_git_host（~/.config/ai-workspace/local-values.json 或 GITLAB_HOST）\n' >&2
        printf '[]\n'
        return 1
        ;;
    esac
    (
      cd "$repo" 2>/dev/null || exit 1
      GIT_TERMINAL_PROMPT=0 GITLAB_HOST="$gitlab_host" \
        glab mr list --source-branch "$branch" --output=json 2>/dev/null
    ) || printf '[]\n'
  fi
}

eod_mr_count() {
  jq 'length' 2>/dev/null <<<"${1:-[]}" || printf '0\n'
}

# 字段用 // fallback 兼容两平台：github .number / gitlab .iid
# ⚠️ 不用 .id（gh 的 .id 是 GraphQL node ID，不是 PR number）
eod_latest_mr_iid() {
  jq -r 'sort_by(.createdAt // .created_at // "") | reverse | .[0].number // .[0].iid // empty' 2>/dev/null <<<"${1:-[]}"
}

eod_latest_mr_url() {
  jq -r 'sort_by(.createdAt // .created_at // "") | reverse | .[0].url // .[0].web_url // .[0].webUrl // empty' 2>/dev/null <<<"${1:-[]}"
}

# github 用 .body，gitlab 用 .description，// 兼容
eod_latest_mr_has_auto_marker() {
  jq -e 'sort_by(.createdAt // .created_at // "") | reverse | .[0] | ((.title // "") + "\n" + ((.description // .body) // "")) | contains("[auto-EOD]")' \
    >/dev/null 2>&1 <<<"${1:-[]}"
}

eod_short() {
  git -C "$1" rev-parse --short "${2:-HEAD}" 2>/dev/null || printf 'unknown'
}
