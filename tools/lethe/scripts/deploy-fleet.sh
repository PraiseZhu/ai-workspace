#!/usr/bin/env bash
# deploy-fleet.sh — 把工作台仓（扫地僧在 tools/lethe/）已合并的 main 快进同步到 5 台机器并打印每台的 HEAD。
#
# 用法：
#   bash scripts/deploy-fleet.sh [--dry-run|-n] [--cloud] [--only <host[,host...]>]
#   bash scripts/deploy-fleet.sh --help
#
# 机器清单：
#   - Mac 本机：m4-pro（~/AI-Agent/Claude/projects/Project ClaudeHome）
#   - Mac SSH：m1-max、m2-air、m3max（经 zsh -l -s 执行 git fetch origin && git merge --ff-only origin/main）
#   - Windows SSH：praise-playstation（D:/Users/praise/AI-Agent/Claude/projects/Project ClaudeHome，
#     本机 git bundle create <tmp>.bundle <PC当前HEAD>..main -> scp -> PowerShell 快进合入并删除临时 bundle）
#   - Linux 云机（启用 --cloud 时）：sg-google、sg-cindy、us-google、bwh-la（通过 thin-agent-sync.mjs 同步轻量脚本到 ~/.local/share/lethe）
#
# 安全约定：脏工作树、非 main 分支或非快进一律跳过并报告，绝不强推、不 reset。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LETHE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

MAC_LOCAL="m4-pro"
MAC_REMOTES=(m1-max m2-air m3max)
WIN_HOST="praise-playstation"
ALL_HOSTS=(m4-pro m1-max m2-air m3max praise-playstation)
CLOUD_HOSTS=(sg-google sg-cindy us-google bwh-la)

MAC_REPO_DISPLAY="~/AI-Agent/Claude/projects/'Project ClaudeHome'"
MAC_REPO_LOCAL="${HOME}/AI-Agent/Claude/projects/Project ClaudeHome"
WIN_REPO='D:/Users/praise/AI-Agent/Claude/projects/Project ClaudeHome'
WIN_TMP_DIR='D:/Users/praise/_tmp/lethe-sync'

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3)

DRY_RUN=0
INCLUDE_CLOUD=0
ONLY_RAW=""
TMP_DIR=""

usage() {
  cat <<'EOF'
用法：
  bash scripts/deploy-fleet.sh [--dry-run|-n] [--cloud] [--only <host[,host...]>]
  bash scripts/deploy-fleet.sh --help

选项：
  -n, --dry-run          只打印将执行的命令，不连远端、不改动任何仓库
      --cloud            一并同步 Linux 云机轻量代理（sg-google,sg-cindy,us-google,bwh-la）
      --only <hosts>     仅处理逗号分隔的指定机器（默认可选：m4-pro,m1-max,m2-air,m3max,praise-playstation；
                         配合 --cloud 时也可包含：sg-google,sg-cindy,us-google,bwh-la）
  -h, --help             显示帮助信息

行为：
  - 4 台 Mac（m4-pro 本机 + m1-max/m2-air/m3max SSH）：在 ~/AI-Agent/Claude/projects/Project ClaudeHome
    用 zsh -l -s 执行 git fetch origin && git merge --ff-only origin/main。
  - Windows（praise-playstation）：本机 git bundle create <tmp>.bundle <PC当前HEAD>..main ->
    scp 到 D:/Users/praise/_tmp/lethe-sync/ -> PowerShell 用 ; 串联 git fetch / git merge --ff-only FETCH_HEAD /
    git rev-parse HEAD / Remove-Item 清理临时 bundle。
  - Linux 云机（启用 --cloud 时）：调用 scripts/lib/thin-agent-sync.mjs 按 SHA-256 增量同步轻量脚本
    到各云机 ~/.local/share/lethe。
  - 脏工作树、非 main 分支或非快进一律跳过并报告，不强推、不 reset。
EOF
}

die_usage() {
  echo "deploy-fleet: $*" >&2
  echo "运行 'bash scripts/deploy-fleet.sh --help' 查看用法。" >&2
  exit 2
}

is_valid_host() {
  local target="$1" h
  for h in "${ALL_HOSTS[@]}"; do
    if [ "$h" = "$target" ]; then
      return 0
    fi
  done
  return 1
}

is_valid_cloud_host() {
  local target="$1" h
  for h in "${CLOUD_HOSTS[@]}"; do
    if [ "$h" = "$target" ]; then
      return 0
    fi
  done
  return 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run|-n)
      DRY_RUN=1
      shift
      ;;
    --cloud)
      INCLUDE_CLOUD=1
      shift
      ;;
    --only)
      [ $# -ge 2 ] || die_usage "--only 缺少机器名参数"
      [ -n "$2" ] || die_usage "--only 不能为空"
      ONLY_RAW="$2"
      shift 2
      ;;
    --only=*)
      ONLY_RAW="${1#--only=}"
      [ -n "$ONLY_RAW" ] || die_usage "--only 不能为空"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      die_usage "未知选项：$1"
      ;;
    *)
      die_usage "不支持的位置参数：$1"
      ;;
  esac
done

SELECTED_HOSTS=()
SELECTED_CLOUD_HOSTS=()
M3MAX_SELECTED=0
M3MAX_FETCHED=0
if [ -n "$ONLY_RAW" ]; then
  case "$ONLY_RAW" in
    ,*|*,|*,,*) die_usage "--only 包含空机器名：${ONLY_RAW}" ;;
  esac
  IFS=',' read -r -a raw_items <<< "$ONLY_RAW"
  for item in "${raw_items[@]}"; do
    [ -n "$item" ] || die_usage "--only 包含空机器名：${ONLY_RAW}"
    if is_valid_host "$item"; then
      continue
    fi
    if [ "$INCLUDE_CLOUD" -eq 1 ] && is_valid_cloud_host "$item"; then
      continue
    fi
    if [ "$INCLUDE_CLOUD" -eq 1 ]; then
      die_usage "未知机器：${item}（允许：m4-pro,m1-max,m2-air,m3max,praise-playstation,sg-google,sg-cindy,us-google,bwh-la）"
    else
      die_usage "未知机器：${item}（允许：m4-pro,m1-max,m2-air,m3max,praise-playstation）"
    fi
  done
  # 始终按 ALL_HOSTS 的规范顺序过滤（确保 m4-pro 恒先于 praise-playstation），并自动去重
  for canonical in "${ALL_HOSTS[@]}"; do
    for item in "${raw_items[@]}"; do
      if [ "$canonical" = "$item" ]; then
        SELECTED_HOSTS+=("$canonical")
        [ "$canonical" = "$MAC_LOCAL" ] && M3MAX_SELECTED=1
        break
      fi
    done
  done
  if [ "$INCLUDE_CLOUD" -eq 1 ]; then
    for canonical in "${CLOUD_HOSTS[@]}"; do
      for item in "${raw_items[@]}"; do
        if [ "$canonical" = "$item" ]; then
          SELECTED_CLOUD_HOSTS+=("$canonical")
          break
        fi
      done
    done
  fi
  if [ "${#SELECTED_HOSTS[@]}" -eq 0 ] && [ "${#SELECTED_CLOUD_HOSTS[@]}" -eq 0 ]; then
    die_usage "--only 不能为空"
  fi
else
  SELECTED_HOSTS=("${ALL_HOSTS[@]}")
  M3MAX_SELECTED=1
  if [ "$INCLUDE_CLOUD" -eq 1 ]; then
    SELECTED_CLOUD_HOSTS=("${CLOUD_HOSTS[@]}")
  fi
fi

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

RESULTS=()
OVERALL_RC=0

record_result() {
  local host="$1" status="$2" head="$3" detail="$4"
  RESULTS+=("${host}|${status}|${head}|${detail}")
  case "$status" in
    UPDATED|UP-TO-DATE|UP_TO_DATE|SYNCED|DRY-RUN|DRY_RUN) ;;
    *) OVERALL_RC=1 ;;
  esac
}

parse_status_line() {
  local output="$1" prefix="$2"
  printf '%s\n' "$output" | tr -d '\r' | awk -v p="$prefix" 'index($0, p) == 1 { line = substr($0, length(p) + 1) } END { print line }'
}

mac_sync_script() {
  cat <<'EOF'
set -u
repo="$HOME/AI-Agent/Claude/projects/Project ClaudeHome"
if [ ! -d "$repo/.git" ] && [ ! -f "$repo/.git" ]; then
  echo "LETHE_SYNC_STATUS=ERROR|missing-repo|-"
  exit 1
fi
cd "$repo" || { echo "LETHE_SYNC_STATUS=ERROR|cd-failed|-"; exit 1; }
head_before=$(git rev-parse HEAD 2>/dev/null || echo "-")
branch=$(git branch --show-current 2>/dev/null || echo "")
if [ "$branch" != "main" ]; then
  echo "LETHE_SYNC_STATUS=SKIPPED|branch:${branch:-detached}|${head_before}"
  exit 10
fi
if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
  echo "LETHE_SYNC_STATUS=SKIPPED|dirty-worktree|${head_before}"
  exit 11
fi
if ! git fetch origin; then
  echo "LETHE_SYNC_STATUS=ERROR|fetch-failed|${head_before}"
  exit 12
fi
if ! git merge --ff-only origin/main; then
  head_after=$(git rev-parse HEAD 2>/dev/null || echo "$head_before")
  echo "LETHE_SYNC_STATUS=SKIPPED|non-ff|${head_after}"
  exit 13
fi
head_after=$(git rev-parse HEAD 2>/dev/null || echo "-")
if [ "$head_before" = "$head_after" ]; then
  echo "LETHE_SYNC_STATUS=UP-TO-DATE|ok|${head_after}"
else
  echo "LETHE_SYNC_STATUS=UPDATED|${head_before:0:7}->${head_after:0:7}|${head_after}"
fi
EOF
}

sync_mac_host() {
  local host="$1"
  local dry_cmd="cd ${MAC_REPO_DISPLAY} && [ -z \"\$(git status --porcelain)\" ] && git fetch origin && git merge --ff-only origin/main && git rev-parse HEAD"

  if [ "$DRY_RUN" -eq 1 ]; then
    if [ "$host" = "$MAC_LOCAL" ]; then
      echo "[dry-run] ${host}: zsh -l -s <<< '${dry_cmd}'"
    else
      echo "[dry-run] ${host}: ssh ${SSH_OPTS[*]} ${host} 'zsh -l -s' <<< '${dry_cmd}'"
    fi
    record_result "$host" "DRY-RUN" "-" "planned"
    return 0
  fi

  local out="" rc=0
  if [ "$host" = "$MAC_LOCAL" ]; then
    out=$(mac_sync_script | zsh -l -s 2>&1) || rc=$?
  else
    out=$(mac_sync_script | ssh "${SSH_OPTS[@]}" "$host" 'zsh -l -s' 2>&1) || rc=$?
  fi

  local parsed
  parsed=$(parse_status_line "$out" "LETHE_SYNC_STATUS=")
  if [ -n "$parsed" ]; then
    local status detail head
    IFS='|' read -r status detail head <<< "$parsed"
    if [ "$host" = "$MAC_LOCAL" ]; then
      case "$status" in
        UPDATED|UP-TO-DATE) M3MAX_FETCHED=1 ;;
      esac
    fi
    echo "[${host}] ${status} HEAD=${head} (${detail})"
    record_result "$host" "$status" "$head" "$detail"
  else
    local summary
    summary=$(printf '%s\n' "$out" | tr -d '\r' | tail -n 1)
    echo "[${host}] ERROR HEAD=- (rc=${rc}: ${summary:-no output})"
    record_result "$host" "ERROR" "-" "rc=${rc}"
  fi
}

build_win_check_ps() {
  printf '%s' \
    "Set-Location -LiteralPath '${WIN_REPO}' -ErrorAction Stop; " \
    '$st = git status --porcelain; ' \
    '$br = git branch --show-current; ' \
    '$hd = git rev-parse HEAD; ' \
    "if (\$br -ne 'main') { Write-Output \"LETHE_WIN_STATE=SKIPPED|branch:\$br|\$hd\"; exit 10 }; " \
    "if (\$st) { Write-Output \"LETHE_WIN_STATE=SKIPPED|dirty-worktree|\$hd\"; exit 11 }; " \
    "New-Item -ItemType Directory -Force -Path '${WIN_TMP_DIR}' | Out-Null; " \
    'Write-Output "LETHE_WIN_STATE=READY|ok|$hd"'
}

build_win_apply_ps() {
  local remote_bundle="$1"
  printf '%s' \
    "Set-Location -LiteralPath '${WIN_REPO}' -ErrorAction Stop; " \
    '$st = git status --porcelain; ' \
    '$br = git branch --show-current; ' \
    "if (\$br -ne 'main') { \$hd = git rev-parse HEAD; Remove-Item -Force -ErrorAction SilentlyContinue '${remote_bundle}'; Write-Output \"LETHE_SYNC_STATUS=SKIPPED|branch:\$br|\$hd\"; exit 10 }; " \
    "if (\$st) { \$hd = git rev-parse HEAD; Remove-Item -Force -ErrorAction SilentlyContinue '${remote_bundle}'; Write-Output \"LETHE_SYNC_STATUS=SKIPPED|dirty-worktree|\$hd\"; exit 11 }; " \
    "git fetch '${remote_bundle}' main; " \
    '$frc = $LASTEXITCODE; ' \
    '$mrc = 1; ' \
    'if ($frc -eq 0) { git merge --ff-only FETCH_HEAD; $mrc = $LASTEXITCODE }; ' \
    '$hd = git rev-parse HEAD; ' \
    "Remove-Item -Force -ErrorAction SilentlyContinue '${remote_bundle}'; " \
    'if ($frc -ne 0) { Write-Output "LETHE_SYNC_STATUS=ERROR|fetch-bundle-failed|$hd"; exit 12 }; ' \
    'if ($mrc -ne 0) { Write-Output "LETHE_SYNC_STATUS=SKIPPED|non-ff|$hd"; exit 13 }; ' \
    'Write-Output "LETHE_SYNC_STATUS=UPDATED|ok|$hd"'
}

sync_win_host() {
  local host="$WIN_HOST"
  local sample_bundle="${WIN_TMP_DIR}/lethe-sync.bundle"

  if [ "$DRY_RUN" -eq 1 ]; then
    if [ "$M3MAX_SELECTED" -eq 0 ]; then
      echo "[dry-run] ${host} (0/4 verify local main matches origin/main):"
      echo "  git -C ${MAC_REPO_DISPLAY} fetch origin && [ \"\$(git -C ${MAC_REPO_DISPLAY} rev-parse main)\" = \"\$(git -C ${MAC_REPO_DISPLAY} rev-parse origin/main)\" ] # 落后则 SKIPPED"
    fi
    echo "[dry-run] ${host} (1/4 check clean tree & read HEAD):"
    echo "  ssh ${SSH_OPTS[*]} ${host} \"Set-Location '${WIN_REPO}'; git status --porcelain; git branch --show-current; git rev-parse HEAD\""
    echo "[dry-run] ${host} (2/4 create bundle on local Mac):"
    echo "  git -C ${MAC_REPO_DISPLAY} bundle create <tmp>.bundle <PC_HEAD>..main"
    echo "[dry-run] ${host} (3/4 scp bundle to Windows):"
    echo "  scp ${SSH_OPTS[*]} <tmp>.bundle ${host}:${WIN_TMP_DIR}/"
    echo "[dry-run] ${host} (4/4 fast-forward merge & cleanup in PowerShell):"
    echo "  ssh ${SSH_OPTS[*]} ${host} \"Set-Location '${WIN_REPO}'; git fetch '${sample_bundle}' main; git merge --ff-only FETCH_HEAD; git rev-parse HEAD; Remove-Item -Force '${sample_bundle}'\""
    record_result "$host" "DRY-RUN" "-" "planned"
    return 0
  fi

  if [ "$M3MAX_FETCHED" -eq 0 ]; then
    if ! git -C "$MAC_REPO_LOCAL" fetch origin >/dev/null 2>&1; then
      echo "[${host}] ERROR HEAD=- (本机 ${MAC_REPO_LOCAL} 无法 fetch origin，无法核验 main 是否最新)"
      record_result "$host" "ERROR" "-" "local-fetch-origin-failed"
      return 0
    fi
  fi

  local local_main origin_main
  if ! local_main=$(git -C "$MAC_REPO_LOCAL" rev-parse --verify main 2>/dev/null); then
    echo "[${host}] ERROR HEAD=- (本机 ${MAC_REPO_LOCAL} 无法读取 main)"
    record_result "$host" "ERROR" "-" "missing-local-main"
    return 0
  fi
  if ! origin_main=$(git -C "$MAC_REPO_LOCAL" rev-parse --verify origin/main 2>/dev/null); then
    echo "[${host}] ERROR HEAD=- (本机 ${MAC_REPO_LOCAL} 无法读取 origin/main)"
    record_result "$host" "ERROR" "-" "missing-origin-main"
    return 0
  fi

  if [ "$local_main" != "$origin_main" ]; then
    if git -C "$MAC_REPO_LOCAL" merge-base --is-ancestor "$local_main" "$origin_main" 2>/dev/null; then
      echo "[${host}] SKIPPED HEAD=- (local-main-behind-origin: 本机 main ${local_main:0:7} 落后于 origin/main ${origin_main:0:7}，请先同步 m4-pro)"
      record_result "$host" "SKIPPED" "-" "local-main-behind-origin"
    else
      echo "[${host}] SKIPPED HEAD=- (local-main-not-at-origin: 本机 main ${local_main:0:7} 与 origin/main ${origin_main:0:7} 不一致，请先处理本机 m4-pro)"
      record_result "$host" "SKIPPED" "-" "local-main-not-at-origin"
    fi
    return 0
  fi

  local check_ps check_out="" check_rc=0
  check_ps=$(build_win_check_ps)
  check_out=$(ssh "${SSH_OPTS[@]}" "$host" "$check_ps" 2>&1) || check_rc=$?

  local parsed
  parsed=$(parse_status_line "$check_out" "LETHE_WIN_STATE=")
  if [ -z "$parsed" ]; then
    local err_line
    err_line=$(printf '%s\n' "$check_out" | tr -d '\r' | tail -n 1)
    echo "[${host}] ERROR HEAD=- (ssh rc=${check_rc}: ${err_line:-no output})"
    record_result "$host" "ERROR" "-" "ssh-failed(rc=${check_rc})"
    return 0
  fi

  local state detail pc_head
  IFS='|' read -r state detail pc_head <<< "$parsed"
  if [ "$state" != "READY" ]; then
    echo "[${host}] ${state} HEAD=${pc_head} (${detail})"
    record_result "$host" "$state" "$pc_head" "$detail"
    return 0
  fi

  if [[ ! "$pc_head" =~ ^[0-9a-f]{40}$ ]]; then
    echo "[${host}] ERROR HEAD=${pc_head} (invalid-head)"
    record_result "$host" "ERROR" "$pc_head" "invalid-head"
    return 0
  fi

  if [ "$pc_head" = "$local_main" ]; then
    echo "[${host}] UP-TO-DATE HEAD=${pc_head} (already-at-main)"
    record_result "$host" "UP-TO-DATE" "$pc_head" "ok"
    return 0
  fi

  if ! git -C "$MAC_REPO_LOCAL" merge-base --is-ancestor "$pc_head" main 2>/dev/null; then
    echo "[${host}] SKIPPED HEAD=${pc_head} (non-ff: ${pc_head:0:7} is not ancestor of local main ${local_main:0:7})"
    record_result "$host" "SKIPPED" "$pc_head" "non-ff"
    return 0
  fi

  if [ -z "$TMP_DIR" ]; then
    TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/lethe-deploy-fleet.XXXXXX")
  fi
  local bundle_name="lethe-sync-${pc_head:0:7}-to-${local_main:0:7}-$$.bundle"
  local local_bundle="${TMP_DIR}/${bundle_name}"
  local remote_bundle="${WIN_TMP_DIR}/${bundle_name}"

  if ! git -C "$MAC_REPO_LOCAL" bundle create "$local_bundle" "${pc_head}..main" >/dev/null 2>&1; then
    echo "[${host}] ERROR HEAD=${pc_head} (bundle-create-failed)"
    record_result "$host" "ERROR" "$pc_head" "bundle-create-failed"
    return 0
  fi

  if ! scp -q "${SSH_OPTS[@]}" "$local_bundle" "${host}:${remote_bundle}"; then
    echo "[${host}] ERROR HEAD=${pc_head} (scp-failed)"
    record_result "$host" "ERROR" "$pc_head" "scp-failed"
    return 0
  fi

  local apply_ps apply_out="" apply_rc=0
  apply_ps=$(build_win_apply_ps "$remote_bundle")
  apply_out=$(ssh "${SSH_OPTS[@]}" "$host" "$apply_ps" 2>&1) || apply_rc=$?

  local apply_parsed
  apply_parsed=$(parse_status_line "$apply_out" "LETHE_SYNC_STATUS=")
  if [ -n "$apply_parsed" ]; then
    local a_status a_detail a_head
    IFS='|' read -r a_status a_detail a_head <<< "$apply_parsed"
    if [ "$a_status" = "UPDATED" ]; then
      a_detail="${pc_head:0:7}->${a_head:0:7}"
    fi
    echo "[${host}] ${a_status} HEAD=${a_head} (${a_detail})"
    record_result "$host" "$a_status" "$a_head" "$a_detail"
  else
    local a_err
    a_err=$(printf '%s\n' "$apply_out" | tr -d '\r' | tail -n 1)
    echo "[${host}] ERROR HEAD=${pc_head} (apply rc=${apply_rc}: ${a_err:-no output})"
    record_result "$host" "ERROR" "$pc_head" "apply-failed(rc=${apply_rc})"
  fi
}

sync_cloud_hosts() {
  local sync_script="${LETHE_DIR}/scripts/lib/thin-agent-sync.mjs"
  local sync_config="${LETHE_DIR}/config/fleet-sweeper.config.json"
  local cloud_csv=""
  local ch
  for ch in "${SELECTED_CLOUD_HOSTS[@]}"; do
    if [ -n "$cloud_csv" ]; then
      cloud_csv="${cloud_csv},${ch}"
    else
      cloud_csv="$ch"
    fi
  done

  if [ "$DRY_RUN" -eq 1 ]; then
    if [ -n "$ONLY_RAW" ]; then
      echo "[dry-run] cloud: node \"${sync_script}\" --config \"${sync_config}\" --only ${cloud_csv} --dry-run"
    else
      echo "[dry-run] cloud: node \"${sync_script}\" --config \"${sync_config}\" --dry-run"
    fi
    for ch in "${SELECTED_CLOUD_HOSTS[@]}"; do
      echo "[dry-run] ${ch}: thin-agent-sync"
      record_result "$ch" "DRY-RUN" "-" "thin-agent-sync"
    done
    return 0
  fi

  local cmd=(node "$sync_script" --config "$sync_config")
  if [ -n "$ONLY_RAW" ]; then
    cmd+=(--only "$cloud_csv")
  fi

  local out="" rc=0
  out=$("${cmd[@]}" 2>&1) || rc=$?
  if [ -n "$out" ]; then
    printf '%s\n' "$out"
  fi

  local line parsed_id parsed_status parsed_digest parsed_detail found
  for ch in "${SELECTED_CLOUD_HOSTS[@]}"; do
    found=0
    while IFS= read -r line; do
      line="${line%$'\r'}"
      case "$line" in
        "THIN_SYNC|${ch}|"*)
          IFS='|' read -r _ parsed_id parsed_status parsed_digest parsed_detail <<< "$line"
          case "${parsed_status:-ERROR}" in
            UP_TO_DATE) parsed_status="UP-TO-DATE" ;;
            DRY_RUN) parsed_status="DRY-RUN" ;;
          esac
          record_result "$ch" "${parsed_status:-ERROR}" "${parsed_digest:--}" "${parsed_detail:-thin-agent-sync}"
          found=1
          break
          ;;
      esac
    done <<< "$out"
    if [ "$found" -eq 0 ]; then
      record_result "$ch" "ERROR" "-" "thin-agent-sync(rc=${rc})"
    fi
  done

  if [ "$rc" -ne 0 ]; then
    OVERALL_RC=1
  fi
}

if [ "${#SELECTED_HOSTS[@]}" -gt 0 ]; then
  for host in "${SELECTED_HOSTS[@]}"; do
    if [ "$host" = "$WIN_HOST" ]; then
      sync_win_host
    else
      sync_mac_host "$host"
    fi
  done
fi

if [ "${#SELECTED_CLOUD_HOSTS[@]}" -gt 0 ]; then
  sync_cloud_hosts
fi

echo ""
echo "=== deploy-fleet 汇总 ==="
for row in "${RESULTS[@]}"; do
  IFS='|' read -r r_host r_status r_head r_detail <<< "$row"
  printf '%-20s %-12s HEAD=%-40s (%s)\n' "$r_host" "$r_status" "$r_head" "$r_detail"
done

exit "$OVERALL_RC"
