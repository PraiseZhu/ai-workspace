#!/usr/bin/env bash
# win-pr-test.sh — praise-playstation（Windows 11，Git Bash）跨机 PR 测试执行器。
#
# 真源：PraiseZhu/ai-workspace 的 claude/scripts/fleet/runners/win-pr-test.sh；
# 工作台同步管家随 ~/.claude/scripts 装到 C:/Users/<用户>/.claude/scripts/fleet/runners/，不在测试机上手改。
# 锁与临时工作目录在 D:/Users/praise/_tmp/fleet-pr-test/（不放进 AI-Agent 顶层）。
# 红线：只读核验定位锁；绝不修改、停用或触碰 \Praise\LocationLock 与 C:\ProgramData\LocationLock。
#
# 用法（一般由作者 Mac 上的 fleet-pr-test.sh 代调）：
#   bash ~/.claude/scripts/fleet/runners/win-pr-test.sh [--repo <owner/repo>] --selfcheck | --base-head
#   bash ~/.claude/scripts/fleet/runners/win-pr-test.sh [--repo <owner/repo>] --bundle <快照包> --sha <提交> [--cmd "<命令>"] [--timeout <秒>] [--wait <秒>]
# 退出码：测试命令本身的退出码（0 为通过）；2 参数错误；3 快照包不可读；4 排队超时。
set -euo pipefail

export PATH="/c/Program Files/Git/bin:/c/Program Files/Git/usr/bin:/c/Program Files/nodejs:/c/Program Files/GitHub CLI:$HOME/AppData/Local/Microsoft/WinGet/Links:$HOME/.local/bin:$PATH"
# 纳入本机真实 Python 3（避开 WindowsApps 商店占位程序）
for py_dir in "$HOME"/AppData/Local/Programs/Python/Python3* /c/Python3*; do
  if [ -x "$py_dir/python.exe" ]; then
    export PATH="$py_dir:$py_dir/Scripts:$PATH"
  fi
done

TMP_ROOT="/d/Users/praise/_tmp/fleet-pr-test"
LOCK_DIR="$TMP_ROOT/lock"
LOCK_STALE_MIN=90
BASE_REPO="${FLEET_PR_TEST_BASE:-/d/Users/praise/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin}"

row() { printf '%s\t%s\t%s\n' "$1" "$2" "$3"; }
ver() { "$@" 2>/dev/null | head -1 | tr -d '\r'; }

find_chrome() {
  for c in \
    "/c/Program Files/Google/Chrome/Application/chrome.exe" \
    "/c/Program Files (x86)/Google/Chrome/Application/chrome.exe"; do
    if [ -x "$c" ]; then printf '%s' "$c"; return 0; fi
  done
  return 1
}

check_real_python() {
  local cand p v
  for cand in python python3; do
    command -v "$cand" >/dev/null 2>&1 || continue
    p=$(command -v "$cand")
    case "$p" in *WindowsApps*) continue ;; esac
    v=$("$cand" --version 2>&1 | tr -d '\r' || true)
    if [[ "$v" == Python\ 3* ]]; then
      printf '%s (%s)' "$v" "$p"
      return 0
    fi
  done
  return 1
}

selfcheck() {
  local fail=0 py_info email autocrlf chrome_bin loc_state
  row host ok "$(hostname) $(uname -sr)"
  for cmd in git node npm bash jq; do
    if command -v "$cmd" >/dev/null 2>&1; then
      row "$cmd" ok "$(ver "$cmd" --version)"
    else
      row "$cmd" MISSING "未安装"
      fail=1
    fi
  done
  if py_info=$(check_real_python); then
    row python3 ok "$py_info"
  else
    row python3 MISSING "真实 Python3 未就绪（只有商店占位程序或未安装）"
    fail=1
  fi
  email=$(git config --global user.email 2>/dev/null | tr -d '\r' || true)
  if [[ "$email" == "290989140+PraiseZhu@users.noreply.github.com" ]]; then
    row git-email ok "$email"
  else
    row git-email MISSING "git user.email=${email:-未设置}"
    fail=1
  fi
  autocrlf=$(git config --global core.autocrlf 2>/dev/null | tr -d '\r' || true)
  if [[ "$autocrlf" == "false" ]]; then
    row git-autocrlf ok "core.autocrlf=false"
  else
    row git-autocrlf WARN "core.autocrlf=${autocrlf:-未设置}（建议 false）"
  fi
  if chrome_bin=$(find_chrome); then
    row chrome ok "$chrome_bin"
  else
    row chrome MISSING "没找到 Google Chrome"
    fail=1
  fi
  # 只读核验定位锁仍在保护状态（严禁修改）
  loc_state=$(powershell.exe -NoProfile -Command "(Get-ScheduledTask -TaskPath '\Praise\' -TaskName 'LocationLock' -ErrorAction SilentlyContinue).State" 2>/dev/null | tr -d '\r\n' || true)
  if [ -n "$loc_state" ]; then
    row location-lock-guard ok "LocationLock 在位（state=${loc_state}，只读核验）"
  else
    row location-lock-guard WARN "当前用户读不到 LocationLock 计划任务"
  fi
  if [ -d "$BASE_REPO/.git" ]; then
    row base-repo ok "$BASE_REPO @ $(git -C "$BASE_REPO" rev-parse --short HEAD)"
  else
    row base-repo WARN "没有底仓（不影响快照包测试）"
  fi
  if mkdir -p "$TMP_ROOT" 2>/dev/null && [ -w "$TMP_ROOT" ]; then
    row tmp-root ok "$TMP_ROOT"
  else
    row tmp-root MISSING "临时目录不可写：$TMP_ROOT"
    fail=1
  fi
  return "$fail"
}

BUNDLE=""
SHA=""
CMD="npm run test:unit"
TIMEOUT=900
WAIT_SECS=600
NEW_MIVO=0
if [ "${1:-}" = --repo ]; then
  case "${2:-}" in
    xindong/mivo-canvas-plugin) ;;
    xindong/cindy-mivo-plugin)
      NEW_MIVO=1
      BASE_REPO="${FLEET_PR_TEST_CINDY_MIVO_BASE:-/d/Users/praise/AI-Agent/Claude/projects/Project Cindy-Mivo-Plugin}"
      CMD="mise run test:canvas"
      if ! git -C "$BASE_REPO" rev-parse --verify HEAD >/dev/null 2>&1 || [ ! -e "$BASE_REPO/.git" ]; then
        echo "[win-pr-test] 缺少新仓检出 xindong/cindy-mivo-plugin：$BASE_REPO" >&2
        exit 3
      fi
      if ! command -v mise >/dev/null 2>&1; then
        echo "[win-pr-test] 缺少 mise：测试账号的 PATH 中找不到 mise" >&2
        exit 3
      fi
      if ! command -v agent-secret >/dev/null 2>&1; then
        echo "[win-pr-test] 缺少 agent-secret：装新仓私有依赖要用它临时注入 GITHUB_PACKAGES_READ_TOKEN" >&2
        exit 3
      fi
      ;;
    *) echo "不支持的 --repo：${2:-空}" >&2; exit 2 ;;
  esac
  shift 2
fi
while [ $# -gt 0 ]; do
  case "$1" in
    --selfcheck) selfcheck; exit $? ;;
    --base-head)
      # 给作者 Mac 判断能否只传增量快照包：打印底仓 HEAD，没有底仓打印 NONE
      if [ "$NEW_MIVO" -eq 1 ] || [ -d "$BASE_REPO/.git" ]; then git -C "$BASE_REPO" rev-parse HEAD; else echo NONE; fi
      exit 0
      ;;
    --bundle) BUNDLE="${2:-}"; shift 2 ;;
    --sha) SHA="${2:-}"; shift 2 ;;
    --cmd) CMD="${2:-}"; shift 2 ;;
    --timeout) TIMEOUT="${2:-900}"; shift 2 ;;
    --wait) WAIT_SECS="${2:-600}"; shift 2 ;;
    *)
      echo "未知参数：$1（用法：--selfcheck | --bundle <快照包> --sha <提交> [--cmd <命令>] [--timeout 秒] [--wait 秒]）" >&2
      exit 2
      ;;
  esac
done
if [ -z "$BUNDLE" ] || [ -z "$SHA" ]; then
  echo "缺少 --bundle 或 --sha（这个执行器只跑作者 Mac 送来的快照包，请用 fleet-pr-test.sh run win）" >&2
  exit 2
fi
[ -r "$BUNDLE" ] || { echo "读不到快照包：$BUNDLE" >&2; exit 3; }

mkdir -p "$TMP_ROOT"
# 目录锁：同一时间只跑一个测试；进程被强杀留下的锁超过 ${LOCK_STALE_MIN} 分钟视为陈旧，自动回收
waited=0
until mkdir "$LOCK_DIR" 2>/dev/null; do
  if [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +"$LOCK_STALE_MIN" 2>/dev/null)" ]; then
    echo "[win-pr-test] 回收陈旧锁（超过 ${LOCK_STALE_MIN} 分钟）"
    rm -rf "$LOCK_DIR"
    continue
  fi
  if [ "$waited" -ge "$WAIT_SECS" ]; then
    echo "BLOCKED: 等测试锁超过 ${WAIT_SECS}s（${LOCK_DIR}）" >&2
    exit 4
  fi
  [ $((waited % 30)) -eq 0 ] && echo "[win-pr-test] 另一个测试在跑，排队中（已等 ${waited}s）"
  sleep 10
  waited=$((waited + 10))
done
echo "$$" > "$LOCK_DIR/pid"

WORK_DIR="$(mktemp -d "$TMP_ROOT/work-XXXXXX")"
trap 'rm -rf "$WORK_DIR" "$LOCK_DIR"' EXIT INT TERM
if [ "$NEW_MIVO" -eq 1 ] || [ -d "$BASE_REPO/.git" ]; then
  # 共享底仓对象：作者 Mac 送来的增量快照包只带底仓没有的文件
  git clone -q --no-checkout --shared "$BASE_REPO" "$WORK_DIR/repo"
  git -C "$WORK_DIR/repo" fetch -q "$BUNDLE" '+refs/heads/*:refs/remotes/snap/*'
else
  git clone -q --no-checkout "$BUNDLE" "$WORK_DIR/repo"
fi
git -C "$WORK_DIR/repo" -c advice.detachedHead=false checkout -q --detach "$SHA"
cd "$WORK_DIR/repo"

if [ "$NEW_MIVO" -eq 1 ]; then
  if [ ! -f mise.toml ]; then
    echo "[win-pr-test] 新仓快照缺少 mise.toml" >&2
    exit 3
  fi
  export MISE_TRUSTED_CONFIG_PATHS="$PWD" MISE_AUTO_INSTALL=0
  if ! mise where node >/dev/null; then
    echo "[win-pr-test] 缺少 mise.toml 指定的 Node，请先为测试账号准备好运行环境" >&2
    exit 3
  fi
  # 私有包 @xindong/* 在 GitHub Packages：令牌只在装依赖这一步经 agent-secret 临时注入，不落地、不进测试步骤。
  # npm 配置只写环境变量引用，放在本次临时目录，结束随 WORK_DIR 删除。
  # agent-secret 直接启动 mise，中间不经 bash：Windows 上它找到的 bash 收不到注入的环境变量（2026-12-13 实测）。
  npmrc="$WORK_DIR/npmrc-github-packages"
  # shellcheck disable=SC2016 # 写入字面量，由 npm 读取时展开
  printf '%s\n' '@xindong:registry=https://npm.pkg.github.com' '//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_READ_TOKEN}' > "$npmrc"
  npmrc="$(cygpath -m "$npmrc" 2>/dev/null || printf '%s' "$npmrc")"
  echo "[win-pr-test] 安装依赖（mise run install:canvas，私有包令牌经 agent-secret 临时注入）"
  NPM_CONFIG_USERCONFIG="$npmrc" timeout 600 agent-secret run GITHUB_PACKAGES_READ_TOKEN -- mise run install:canvas
elif [ -f package-lock.json ]; then
  echo "[win-pr-test] 安装依赖（npm ci）"
  timeout 600 npm ci --prefer-offline --no-audit --no-fund
fi

echo "[win-pr-test] $(git log -1 --format=%s)，运行：$CMD"
set +e
if [ "$NEW_MIVO" -eq 1 ]; then
  if [ "$CMD" = "mise run test:canvas" ]; then
    timeout "$TIMEOUT" mise run test:canvas
  else
    timeout "$TIMEOUT" mise exec -- bash -c "$CMD"
  fi
else
  timeout "$TIMEOUT" bash -lc "$CMD"
fi
rc=$?
set -e
if [ "$rc" -eq 0 ]; then
  echo "[win-pr-test] PASS"
else
  echo "[win-pr-test] FAIL rc=$rc"
fi
exit "$rc"
