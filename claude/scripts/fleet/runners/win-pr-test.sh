#!/usr/bin/env bash
# win-pr-test.sh — praise-playstation（Windows 11，Git Bash）跨机 PR 测试执行器。
#
# 真源：PraiseZhu/ai-workspace 的 claude/scripts/fleet/runners/win-pr-test.sh；
# 工作台同步管家随 ~/.claude/scripts 装到 C:/Users/<用户>/.claude/scripts/fleet/runners/，不在测试机上手改。
# 位置占位与临时工作目录在 D:/Users/praise/_tmp/fleet-pr-test/（不放进 AI-Agent 顶层）。
# 红线：只读核验定位锁；绝不修改、停用或触碰 \Praise\LocationLock 与 C:\ProgramData\LocationLock。
#
# 用法（一般由作者 Mac 上的 fleet-pr-test.sh 代调）：
#   bash ~/.claude/scripts/fleet/runners/win-pr-test.sh [--repo <owner/repo>] --selfcheck | --base-head
#   bash ~/.claude/scripts/fleet/runners/win-pr-test.sh [--repo <owner/repo>] --bundle <快照包> --sha <提交> [--cmd "<命令>"] [--timeout <秒>] [--wait <秒>] [--lane light|heavy]
#   bash ~/.claude/scripts/fleet/runners/win-pr-test.sh --help
# 两条通道（PraiseZhu/ai-workspace#259）：
#   light  轻量空跑（如灰盒 G6 的装配空跑）：不排队，随到随跑。
#   heavy  重测试（默认）：最多同时跑 N 个，N 个位置都占满时排队，最多等 --wait 秒（默认 600）。
#   通道也可用环境变量 FLEET_PR_TEST_LANE 指定。作者 Mac 的 fleet-pr-test.sh 用这个变量传，旧执行器会忽略它、照常排队。
# 并行数 N：读 ~/.config/fleet-pr-test/heavy-slots，文件里只写一个 1–99 的整数；文件不存在或内容无效时用默认值（见 DEFAULT_HEAVY_SLOTS，来自实测）。
#   改法：在 PC 的 Git Bash 里 mkdir -p ~/.config/fleet-pr-test && echo 3 > ~/.config/fleet-pr-test/heavy-slots
# 每个重测试位置单独认领、单独释放；占位进程已不存在或占位超过 90 分钟的位置会被回收，其他位置不受影响。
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
SLOT_STALE_MIN=90
# 2026-12-16 实测（PraiseZhu/ai-workspace#259 SC2，新 Mivo 仓整套）：同时 6 套全部通过、每套约 30 分钟；
# 同时 7 套、8 套起有相机帧耗时测试在负载下超时失败。实测表见 PR #262 正文。
DEFAULT_HEAVY_SLOTS=6
HEAVY_SLOTS_FILE="$HOME/.config/fleet-pr-test/heavy-slots"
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
  row heavy-slots ok "重测试最多同时 $(heavy_slot_count) 个（配置文件 ${HEAVY_SLOTS_FILE}，默认 ${DEFAULT_HEAVY_SLOTS}）；轻量空跑不排队"
  return "$fail"
}

show_help() {
  # 打印文件头注释（第 2 行起到第一行非注释为止）
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
}

# ── 重测试位置（PraiseZhu/ai-workspace#259）─────────────────────────────────────────────
# 每个位置是 $SLOT_ROOT/heavy-<i>/ 目录，靠 mkdir 的原子性认领；里面的 owner 文件写「进程号 认领时间 随机令牌」。
# 认领、回收和释放都在短锁 $SLOT_ROOT/.scan 里做（只占几毫秒），两个进程不会同时回收同一个陈旧位置后各自认领。
SLOT_ROOT="$TMP_ROOT/slots"
POLL_SECS=10
SLOT_DIR=""
SLOT_LINE=""
SCAN_LINE=""

is_uint() { [[ "${1:-}" =~ ^[0-9]+$ ]]; }
pid_alive() { is_uint "${1:-}" && kill -0 "$1" 2>/dev/null; }

# 并行数 N：配置文件里的 1–99 整数，否则用默认值
heavy_slot_count() {
  local n=""
  if [ -r "$HEAVY_SLOTS_FILE" ]; then n=$(tr -d ' \t\r\n' <"$HEAVY_SLOTS_FILE" || true); fi
  if [[ "$n" =~ ^[1-9][0-9]?$ ]]; then
    printf '%s' "$n"
    return 0
  fi
  if [ -e "$HEAVY_SLOTS_FILE" ]; then
    echo "[win-pr-test] ${HEAVY_SLOTS_FILE} 里的并行数「${n}」无效（只认 1–99 的整数），改用默认值 ${DEFAULT_HEAVY_SLOTS}" >&2
  fi
  printf '%s' "$DEFAULT_HEAVY_SLOTS"
}

owner_line() {
  local line=""
  IFS= read -r line 2>/dev/null <"$1/owner" || line=""
  printf '%s' "$line"
}

# owner 行陈旧：读不出或格式不对、占位进程已不存在、或占位超过 $2 秒
line_stale() {
  local line="$1" max="$2" pid since
  pid=${line%% *}
  since=${line#* }
  since=${since%% *}
  is_uint "$pid" && is_uint "$since" || return 0
  pid_alive "$pid" || return 0
  [ $(($(date +%s) - since)) -gt "$max" ]
}

# 收回陈旧目录：先原子地改名挪走，再核对 owner 仍是判陈旧时读到的那一行，是才删。
# 不是（同一瞬间别人已收回并重新认领）就原样放回，绝不删别人刚拿到的锁或位置。挪走并删掉返回 0。
retire_stale_dir() {
  local dir="$1" seen="$2" moved
  moved="${dir%/*}/.retired-$$-$RANDOM$RANDOM"
  mv "$dir" "$moved" 2>/dev/null || return 1
  if [ "$(owner_line "$moved")" = "$seen" ]; then
    rm -rf "$moved" 2>/dev/null || true
    return 0
  fi
  if [ ! -e "$dir" ]; then mv "$moved" "$dir" 2>/dev/null || true; fi
  return 1
}

# 拿短锁，最多等约 60 秒。持锁进程已不存在、持锁超过 30 秒（正常只占几毫秒），或锁目录 5 秒内一直没写 owner，就收回。
# 锁里写的是本进程却不在持锁状态（被别人误挪走又放回的旧锁），也收回。
scan_lock() {
  local i line blank=0
  mkdir -p "$SLOT_ROOT"
  for ((i = 0; i < 600; i++)); do
    if mkdir "$SLOT_ROOT/.scan" 2>/dev/null; then
      SCAN_LINE="$$ $(date +%s) $RANDOM$RANDOM"
      # 写入后读回核对：锁目录在这一瞬间被当成陈旧收走时，不能以为自己拿到了锁
      if printf '%s\n' "$SCAN_LINE" 2>/dev/null >"$SLOT_ROOT/.scan/owner" && [ "$(owner_line "$SLOT_ROOT/.scan")" = "$SCAN_LINE" ]; then
        return 0
      fi
      SCAN_LINE=""
      continue
    fi
    line=$(owner_line "$SLOT_ROOT/.scan")
    if [ -n "$line" ]; then
      blank=0
      if [ "${line%% *}" = "$$" ] || line_stale "$line" 30; then
        retire_stale_dir "$SLOT_ROOT/.scan" "$line" || sleep 0.1
        continue
      fi
    else
      blank=$((blank + 1))
      if [ "$blank" -ge 50 ]; then
        retire_stale_dir "$SLOT_ROOT/.scan" "" || sleep 0.1
        blank=0
        continue
      fi
    fi
    sleep 0.1
  done
  return 1
}

scan_unlock() {
  if [ -n "$SCAN_LINE" ] && [ "$(owner_line "$SLOT_ROOT/.scan")" = "$SCAN_LINE" ]; then
    rm -rf "$SLOT_ROOT/.scan" 2>/dev/null || true
  fi
  SCAN_LINE=""
}

claim_heavy_slot() {
  local n i dir line start=$SECONDS last=-30 waited
  n=$(heavy_slot_count)
  while :; do
    if scan_lock; then
      for ((i = 1; i <= n; i++)); do
        dir="$SLOT_ROOT/heavy-$i"
        if [ -d "$dir" ]; then
          # 位置陈旧：owner 缺失或读不出、占位进程已不存在、或占位超过 SLOT_STALE_MIN 分钟
          line=$(owner_line "$dir")
          if line_stale "$line" $((SLOT_STALE_MIN * 60 - 1)) && retire_stale_dir "$dir" "$line"; then
            echo "[win-pr-test] 回收陈旧位置 heavy-${i}（占位进程已不存在或超过 ${SLOT_STALE_MIN} 分钟）"
          fi
        fi
        if mkdir "$dir" 2>/dev/null; then
          SLOT_LINE="$$ $(date +%s) $RANDOM$RANDOM"
          if printf '%s\n' "$SLOT_LINE" 2>/dev/null >"$dir/owner" && [ "$(owner_line "$dir")" = "$SLOT_LINE" ]; then
            SLOT_DIR="$dir"
            scan_unlock
            echo "[win-pr-test] 认领重测试位置 heavy-${i}（并行上限 ${n}）"
            return 0
          fi
          SLOT_LINE=""
        fi
      done
      scan_unlock
    fi
    waited=$((SECONDS - start))
    if [ "$waited" -ge "$WAIT_SECS" ]; then
      echo "BLOCKED: 等测试锁超过 ${WAIT_SECS}s（${SLOT_ROOT}）" >&2
      exit 4
    fi
    if [ $((waited - last)) -ge 30 ]; then
      echo "[win-pr-test] ${n} 个重测试位置都在跑，排队中（已等 ${waited}s）"
      last=$waited
    fi
    sleep "$POLL_SECS"
  done
}

# shellcheck disable=SC2329 # 由 cleanup（EXIT 钩子）调用
# 只释放自己认领的位置：owner 里的令牌不是自己的（已被当作陈旧回收并转给别人）就不动
release_slot() {
  [ -n "$SLOT_DIR" ] || return 0
  if scan_lock; then
    if [ "$(owner_line "$SLOT_DIR")" = "$SLOT_LINE" ]; then rm -rf "$SLOT_DIR" 2>/dev/null || true; fi
    scan_unlock
  fi
  SLOT_DIR=""
}

WORK_DIR=""
# shellcheck disable=SC2329 # EXIT 钩子
cleanup() {
  local rc=$?
  # 收尾每一步都要做到：删工作目录失败（Windows 上文件还被占用）也照样释放位置
  set +e
  cd / 2>/dev/null
  if [ -n "$WORK_DIR" ]; then rm -rf "$WORK_DIR" 2>/dev/null; fi
  # 拿着短锁时被 TERM：先放掉短锁再释放位置
  if [ -n "$SCAN_LINE" ]; then scan_unlock; fi
  release_slot
  exit "$rc"
}

resolve_packages_token_key() {
  local lv_path="${AI_WORKSPACE_LOCAL_VALUES:-$HOME/.config/ai-workspace/local-values.json}"
  local key=""
  if [ ! -r "$lv_path" ]; then
    echo "[win-pr-test] 缺少本机配置文件：${lv_path}（需配置 secret_names.github_packages_read_token）" >&2
    return 1
  fi
  if command -v jq >/dev/null 2>&1; then
    key="$(jq -r '(.secret_names.github_packages_read_token | strings) // empty' < "$lv_path" 2>/dev/null | tr -d '\r' || true)"
  elif command -v node >/dev/null 2>&1; then
    key="$(node -e 'try{const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const v=d&&d.secret_names&&d.secret_names.github_packages_read_token;if(typeof v==="string")process.stdout.write(v);}catch{}' < "$lv_path" 2>/dev/null | tr -d '\r' || true)"
  else
    echo "[win-pr-test] 缺少 jq 或 node，无法读取本机配置 secret_names.github_packages_read_token" >&2
    return 1
  fi
  key="${key#"${key%%[![:space:]]*}"}"
  key="${key%"${key##*[![:space:]]}"}"
  if [[ ! "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
    echo "[win-pr-test] 缺少有效本机配置 secret_names.github_packages_read_token（${lv_path}）" >&2
    return 1
  fi
  printf '%s' "$key"
}

BUNDLE=""
SHA=""
CMD="npm run test:unit"
TIMEOUT=900
WAIT_SECS=600
LANE="${FLEET_PR_TEST_LANE:-heavy}"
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
        echo "[win-pr-test] 缺少 agent-secret：装新仓私有依赖要用它临时注入 GitHub Packages 读令牌" >&2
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
    --lane) LANE="${2:-}"; shift 2 ;;
    -h | --help) show_help; exit 0 ;;
    *)
      echo "未知参数：$1（用法：--selfcheck | --bundle <快照包> --sha <提交> [--cmd <命令>] [--timeout 秒] [--wait 秒] [--lane light|heavy]）" >&2
      exit 2
      ;;
  esac
done
if [ -z "$BUNDLE" ] || [ -z "$SHA" ]; then
  echo "缺少 --bundle 或 --sha（这个执行器只跑作者 Mac 送来的快照包，请用 fleet-pr-test.sh run win）" >&2
  exit 2
fi
[ -r "$BUNDLE" ] || { echo "读不到快照包：$BUNDLE" >&2; exit 3; }

case "$LANE" in
  light | heavy) ;;
  *) echo "--lane 只能是 light 或 heavy（收到：${LANE:-空}）" >&2; exit 2 ;;
esac
is_uint "$WAIT_SECS" || { echo "--wait 必须是秒数（收到：${WAIT_SECS}）" >&2; exit 2; }

mkdir -p "$TMP_ROOT"
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
if [ "$LANE" = heavy ]; then
  claim_heavy_slot
else
  echo "[win-pr-test] 轻量通道：不排队，直接开跑"
fi

WORK_DIR="$(mktemp -d "$TMP_ROOT/work-XXXXXX")"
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
  # 密码箱条目名从本机 ~/.config/ai-workspace/local-values.json 的 secret_names.github_packages_read_token 读取。
  # npm 配置只写环境变量引用，放在本次临时目录，结束随 WORK_DIR 删除。
  # agent-secret 直接启动 mise，中间不经 bash：Windows 上它找到的 bash 收不到注入的环境变量（2026-12-13 实测）。
  PACKAGES_TOKEN_KEY="$(resolve_packages_token_key)" || exit 3
  npmrc="$WORK_DIR/npmrc-github-packages"
  printf '%s\n' '@xindong:registry=https://npm.pkg.github.com' "//npm.pkg.github.com/:_authToken=\${${PACKAGES_TOKEN_KEY}}" > "$npmrc"
  npmrc="$(cygpath -m "$npmrc" 2>/dev/null || printf '%s' "$npmrc")"
  echo "[win-pr-test] 安装依赖（mise run install:canvas，私有包令牌经 agent-secret 临时注入）"
  NPM_CONFIG_USERCONFIG="$npmrc" timeout 600 agent-secret run "$PACKAGES_TOKEN_KEY" -- mise run install:canvas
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
