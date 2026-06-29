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

# 双栈：github 走 gh pr list，gitlab 走 glab mr list
# 返回 JSON 数组。github 字段：number/title/state/url/createdAt/body；gitlab：iid/title/state/web_url/created_at/description
eod_open_mrs_json() {
  local repo="$1" branch="$2" platform
  platform="$(eod_detect_platform "$repo")"
  if ! command -v jq >/dev/null 2>&1; then
    printf '[]\n'
    return 0
  fi
  if [ "$platform" = "github" ]; then
    if ! command -v gh >/dev/null 2>&1; then printf '[]\n'; return 0; fi
    (
      cd "$repo" 2>/dev/null || exit 1
      GIT_TERMINAL_PROMPT=0 gh pr list --head "$branch" --json number,title,state,url,createdAt,body 2>/dev/null
    ) || printf '[]\n'
  else
    if ! command -v glab >/dev/null 2>&1; then printf '[]\n'; return 0; fi
    (
      cd "$repo" 2>/dev/null || exit 1
      GIT_TERMINAL_PROMPT=0 GITLAB_HOST=git.xindong.com \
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
