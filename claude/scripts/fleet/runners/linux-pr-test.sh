#!/usr/bin/env bash
# linux-pr-test.sh — praise-cloud（Ubuntu）跨机 PR 测试执行器。
#
# 真源：PraiseZhu/ai-workspace 的 claude/scripts/fleet/runners/linux-pr-test.sh。
# 安装位置：/usr/local/bin/run-pr-test（另有兼容链接 /home/ubuntu/bin/run-pr-test.sh）。
# 由 m4-pro 工作台同步管家的网关同步或作者 Mac 上 `fleet-pr-test.sh install cloud` 安装，不在测试机上手改。
#
# 用法（一般由作者 Mac 上的 fleet-pr-test.sh 代调）：
#   run-pr-test [--repo <owner/repo>] --selfcheck | --base-head
#   run-pr-test [--repo <owner/repo>] --bundle <快照包> --sha <提交> [--cmd "<命令>"] [--timeout <秒>] [--wait <秒>]
#
# 底仓只用来共享 git 对象（作者 Mac 只传增量）；快照依赖每次重新安装。
# 护栏：机器只有 2 vCPU / 15GB 并兼任模型网关，所有测试经 flock 单槽排队；根分区剩余低于 8GB 拒跑；
#       每次在 /tmp/pr-test-XXXXXX 独立目录检出和运行，结束即删。
# 退出码：测试命令本身的退出码（0 为通过）；2 参数错误；3 快照包不可读；4 排队超时或磁盘不足。
set -euo pipefail

RUN_USER="${FLEET_PR_TEST_USER:-ubuntu}"
# m1-max / m3max / m4-pro 的 praise-cloud 别名以 root 登录：切到测试账号再跑，底仓、npm 缓存与锁才在同一个账号下。
if [ "$(id -u)" = 0 ]; then
  exec sudo -n -u "$RUN_USER" -H "$(readlink -f "$0")" "$@"
fi

export PATH="/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin:$PATH"
LOCK_FILE="/tmp/cloud-pr-test.lock"
MIN_FREE_GB=8
MIN_AVAIL_MB="${FLEET_PR_TEST_MIN_AVAIL_MB:-3584}"
MAX_PSI_FULL="${FLEET_PR_TEST_MAX_PSI_FULL:-5}"
BASE_REPO="${FLEET_PR_TEST_BASE:-$HOME/repos/Project Mivo Canvas-Plugin}"

row() { printf '%s\t%s\t%s\n' "$1" "$2" "$3"; }
ver() { "$@" 2>/dev/null | head -1 | tr -d '\r'; }
# 向下取整到整 GiB（df -BG 会向上取整，7.5GiB 会被当成 8GiB 放行）
free_gb() { df -B1 / | awk 'NR==2{print int($4 / 1073741824)}'; }
avail_mb() { awk '/^MemAvailable:/{print int($2/1024); exit}' /proc/meminfo 2>/dev/null || echo 0; }
psi_mem_full60() { awk '$1=="full"{for(i=2;i<=NF;i++) if($i~/^avg60=/){sub(/^avg60=/,"",$i); printf "%.2f\n", $i+0; exit}}' /proc/pressure/memory 2>/dev/null || echo "0.00"; }

wait_for_mem_headroom() {
  local deadline=$(( $(date +%s) + WAIT_SECS )) mb psi ok
  while true; do
    mb=$(avail_mb)
    psi=$(psi_mem_full60)
    ok=$(awk -v m="$mb" -v min="$MIN_AVAIL_MB" -v p="$psi" -v maxp="$MAX_PSI_FULL" 'BEGIN{print (m>=min && p<maxp)?1:0}')
    if [ "$ok" = "1" ]; then
      echo "[cloud-pr-test] 内存准入通过（MemAvailable=${mb}MiB >= ${MIN_AVAIL_MB}MiB，PSI full60=${psi}% < ${MAX_PSI_FULL}%）"
      return 0
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "BLOCKED: 云端网关内存繁忙，等待 ${WAIT_SECS}s 仍不满足准入（MemAvailable=${mb}MiB < ${MIN_AVAIL_MB}MiB 或 PSI full60=${psi}% >= ${MAX_PSI_FULL}%）" >&2
      return 4
    fi
    echo "[cloud-pr-test] 等待网关内存释放（当前 avail=${mb}MiB，psi_full60=${psi}%）..."
    sleep 10
  done
}

run_scoped() {
  local limit_s="$1"; shift
  local uid_num; uid_num=$(id -u)
  if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$uid_num" ]; then
    export XDG_RUNTIME_DIR="/run/user/$uid_num"
  fi
  if command -v systemd-run >/dev/null 2>&1 && [ -S "${XDG_RUNTIME_DIR:-}/bus" ]; then
    systemd-run --user --scope --quiet       -p KillMode=control-group       -p MemoryHigh=3072M       -p MemoryMax=3584M       -- timeout --kill-after=15s "$limit_s" "$@"
  else
    timeout --kill-after=15s "$limit_s" "$@"
  fi
}

selfcheck() {
  local fail=0 gb major
  row host ok "$(hostname) $(uname -sr) user=$(id -un)"
  gb=$(free_gb)
  if [ "${gb:-0}" -lt "$MIN_FREE_GB" ]; then
    row disk-free MISSING "${gb}GB（低于 ${MIN_FREE_GB}GB 护栏）"
    fail=1
  else
    row disk-free ok "${gb}GB"
  fi
  local mb psi
  mb=$(avail_mb)
  if [ "${mb:-0}" -lt "$MIN_AVAIL_MB" ]; then
    row mem-avail WARN "${mb}MiB（低于 ${MIN_AVAIL_MB}MiB 准入线）"
  else
    row mem-avail ok "${mb}MiB"
  fi
  psi=$(psi_mem_full60)
  if awk -v p="$psi" -v maxp="$MAX_PSI_FULL" 'BEGIN{exit !(p>=maxp)}'; then
    row psi-mem WARN "full60=${psi}%（>= ${MAX_PSI_FULL}% 准入线）"
  else
    row psi-mem ok "full60=${psi}%"
  fi
  for cmd in git node npm python3 jq bwrap flock google-chrome; do
    if command -v "$cmd" >/dev/null 2>&1; then
      row "$cmd" ok "$(ver "$cmd" --version)"
    else
      row "$cmd" MISSING "未安装"
      fail=1
    fi
  done
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  if [ "${major:-0}" -lt 22 ]; then
    row node-version MISSING "node $(node -v 2>/dev/null) 低于 v22"
    fail=1
  else
    row node-version ok "$(node -v)"
  fi
  if [ -d "$BASE_REPO/.git" ]; then
    row base-repo ok "$BASE_REPO @ $(git -C "$BASE_REPO" rev-parse --short HEAD)"
  else
    row base-repo WARN "没有底仓，作者 Mac 只能传完整快照包"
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
      BASE_REPO="${FLEET_PR_TEST_CINDY_MIVO_BASE:-$HOME/repos/Project Cindy-Mivo-Plugin}"
      CMD="mise run test:canvas"
      if ! git -C "$BASE_REPO" rev-parse --verify HEAD >/dev/null 2>&1 || [ ! -e "$BASE_REPO/.git" ]; then
        echo "[cloud-pr-test] 缺少新仓检出 xindong/cindy-mivo-plugin：$BASE_REPO" >&2
        exit 3
      fi
      if ! command -v mise >/dev/null 2>&1; then
        echo "[cloud-pr-test] 缺少 mise：测试账号的 PATH 中找不到 mise" >&2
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
  echo "缺少 --bundle 或 --sha（这个执行器只跑作者 Mac 送来的快照包，请用 fleet-pr-test.sh run cloud）" >&2
  exit 2
fi
[ -r "$BUNDLE" ] || { echo "读不到快照包：$BUNDLE" >&2; exit 3; }

find /tmp -maxdepth 1 -name 'pr-test-*' -user "$(id -un)" -mmin +120 -exec rm -rf {} + 2>/dev/null || true
# 作者 Mac 上传快照包用的私有目录（fleet-pr-test.sh 跑完会删；中途断线才会留下）
find /tmp -maxdepth 1 -name 'fleet-pr-test-*' -user "$(id -un)" -mmin +120 -exec rm -rf {} + 2>/dev/null || true
GB=$(free_gb)
if [ "${GB:-0}" -lt "$MIN_FREE_GB" ]; then
  echo "BLOCKED: 根分区剩余 ${GB}GB，低于 ${MIN_FREE_GB}GB" >&2
  exit 4
fi

exec 9>>"$LOCK_FILE"
echo "[cloud-pr-test] 排队等单槽锁（最多 ${WAIT_SECS}s）"
if ! flock -w "$WAIT_SECS" 9; then
  echo "BLOCKED: 等单槽锁超过 ${WAIT_SECS}s" >&2
  exit 4
fi

wait_for_mem_headroom || exit 4

export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=2048}"
export VITEST_MAX_FORKS="${VITEST_MAX_FORKS:-2}"
export VITEST_MAX_THREADS="${VITEST_MAX_THREADS:-2}"
export CI="${CI:-true}"

WORK_DIR="$(mktemp -d /tmp/pr-test-XXXXXX)"
trap 'rm -rf "$WORK_DIR"' EXIT INT TERM
if [ "$NEW_MIVO" -eq 1 ] || [ -d "$BASE_REPO/.git" ]; then
  # 共享底仓对象：作者 Mac 送来的增量快照包只带底仓没有的文件
  git clone -q --no-checkout --shared "$BASE_REPO" "$WORK_DIR/repo"
  git -C "$WORK_DIR/repo" fetch -q "$BUNDLE" '+refs/heads/*:refs/remotes/snap/*'
else
  git clone -q --no-checkout "$BUNDLE" "$WORK_DIR/repo"
fi
git -C "$WORK_DIR/repo" -c advice.detachedHead=false checkout -q --detach "$SHA"
cd "$WORK_DIR/repo"

# 每次都在干净目录全新安装依赖：只比锁文件会漏掉 package.json 安装脚本等改动，复用底仓依赖可能测出假通过
if [ "$NEW_MIVO" -eq 1 ]; then
  if [ ! -f mise.toml ]; then
    echo "[cloud-pr-test] 新仓快照缺少 mise.toml" >&2
    exit 3
  fi
  export MISE_TRUSTED_CONFIG_PATHS="$PWD" MISE_AUTO_INSTALL=0
  if ! mise where node >/dev/null; then
    echo "[cloud-pr-test] 缺少 mise.toml 指定的 Node，请先为测试账号准备好运行环境" >&2
    exit 3
  fi
  echo "[cloud-pr-test] 安装依赖（mise run install:canvas）"
  run_scoped 600 mise run install:canvas
elif [ -f package-lock.json ]; then
  echo "[cloud-pr-test] 安装依赖（npm ci）"
  run_scoped 600 npm ci --prefer-offline --no-audit --no-fund
fi

echo "[cloud-pr-test] $(git log -1 --format=%s)，运行：$CMD"
set +e
if [ "$NEW_MIVO" -eq 1 ]; then
  if [ "$CMD" = "mise run test:canvas" ]; then
    run_scoped "$TIMEOUT" mise run test:canvas
  else
    run_scoped "$TIMEOUT" mise exec -- bash -c "$CMD"
  fi
else
  run_scoped "$TIMEOUT" bash -lc "$CMD"
fi
rc=$?
set -e
if [ "$rc" -eq 0 ]; then
  echo "[cloud-pr-test] PASS"
else
  echo "[cloud-pr-test] FAIL rc=$rc"
fi
exit "$rc"
