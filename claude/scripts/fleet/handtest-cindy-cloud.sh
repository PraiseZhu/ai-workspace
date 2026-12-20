#!/usr/bin/env bash
# handtest-cindy-cloud.sh — 作者 Mac（m3max / m4-pro / m1-max）把某个提交送上 Linux 手测主机（默认 SG-Cindy cindy-sg-cindy，可选 SG-Google praise-cloud-sg）桌面做 Linux 电脑操控手测。
#
# 用法：
#   bash ~/.claude/scripts/fleet/handtest-cindy-cloud.sh [--host <别名>] run --cmd "<启动命令>" [--host <别名>] [--ref <分支或SHA>] [--repo-dir <仓目录>]
#   bash ~/.claude/scripts/fleet/handtest-cindy-cloud.sh [--host <别名>] status [--host <别名>]
#   bash ~/.claude/scripts/fleet/handtest-cindy-cloud.sh [--host <别名>] stop [--host <别名>]
#
#   --host 覆盖目标主机（默认 cindy-sg-cindy，也可用 HANDTEST_HOST 指定；praise-cloud-sg / sg-cloud 默认切桌面账号 cindy 与桌面 :1，其余默认登录账号与 :99，HANDTEST_REMOTE_USER / HANDTEST_DISPLAY 可显式覆盖）。
#   --repo-dir 默认当前目录所在仓；--ref 默认 HEAD；--cmd 必填，在仓根目录、目标主机桌面上执行。
#
# 做法：先在目标主机（默认 SG-Cindy cindy-sg-cindy；旧 cindy-cloud 已退役，保留脚本名兼容外部调用）上拿手测锁（同一时刻只允许一个手测）→ 本机把 <ref> 的文件树做成单提交快照包
#       （git bundle，做法同 fleet-pr-test.sh，目标主机不需要登录 GitHub）→ 传到目标主机的
#       ~/handtest/<短哈希>/ 解包 → 有 package-lock.json 就 npm ci、只有 package.json 就 npm install →
#       在对应 DISPLAY（SG-Cindy 默认 :99，SG-Google praise-cloud-sg / sg-cloud 默认 :1，HANDTEST_DISPLAY 可覆盖）上启动命令。每次启动前删掉 ~/handtest/ 下上一次手测留下的目录和日志。
# 防护：被测程序跑在自己的进程组里，套 15 分钟 timeout，到点整组结束；run / status / stop 每次调用都先检查，
#       锁里记录的启动时间超过 15 分钟就直接结束被测程序并删锁（Cindy 的停止请求对一直在调工具的任务无效，
#       2026-12-02 实测，所以不靠任务自己停）。被测程序已自己退出的，下次调用时释放锁。
# 远端逻辑就是本文件：经 ssh 用 `bash -s -- __remote <动作>` 送过去执行，目标主机上不需要另装执行器。
# 真源：PraiseZhu/ai-workspace 的 claude/scripts/fleet/；工作台同步管家装到各机 ~/.claude/scripts/fleet/。
# 退出码：0 成功；1 被测程序启动失败；2 参数错误；3 打包、传输或连接失败；4 手测锁被占用。
set -euo pipefail

HOST="${HANDTEST_HOST:-cindy-sg-cindy}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=30 -o ServerAliveCountMax=4)
MAX_SECS=900

die() {
  local code="$1"
  shift
  echo "handtest: $*" >&2
  exit "$code"
}

# ---------------------------------------------------------------------------
# 远端部分（在目标 Linux 手测主机上执行，默认 SG-Cindy cindy-sg-cindy）
# ---------------------------------------------------------------------------

r_paths() {
  HT_ROOT="$HOME/handtest"
  HT_LOCK="$HT_ROOT/handtest.lock"
}

r_field() { sed -n "s/^$1=//p" "$HT_LOCK" 2>/dev/null | head -n 1; }

# 进程活着（僵尸进程算已退出）
r_alive() {
  local s
  [ -n "${1:-}" ] || return 1
  # 进程不存在时 ps 返回非 0；这里和下面都要 || true，否则 set -e 会让脚本中途退出、锁删不掉
  s=$(ps -o stat= -p "$1" 2>/dev/null | tr -d ' ' || true)
  [ -n "$s" ] && [ "${s#Z}" = "$s" ]
}

# 进程启动时间（精确到秒）；和进程号一起认人，进程号被复用后启动时间对不上
r_pstart() {
  [ -n "${1:-}" ] || return 0
  LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' | sed 's/^ //; s/ $//' || true
}

# 锁里记的进程还是本次启动的那个被测程序：活着、仍是进程组长、启动时间和锁里一致
r_is_ours() {
  local pid="${1:-}" pstart="${2:-}" pg
  [ -n "$pid" ] && [ -n "$pstart" ] || return 1
  r_alive "$pid" || return 1
  pg=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)
  [ "$pg" = "$pid" ] || return 1
  [ "$(r_pstart "$pid")" = "$pstart" ]
}

# 结束被测程序整组进程。被测程序早已结束、进程号被别的进程组长（如桌面服务、Cindy）复用时，
# 启动时间对不上，只删锁不杀
r_kill_group() {
  local pid="${1:-}" pstart="${2:-}"
  r_is_ours "$pid" "$pstart" || return 0
  kill -TERM -- "-$pid" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    r_alive "$pid" || return 0
    sleep 0.5
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
}

r_release() { rm -f "$HT_LOCK"; }

# 每次调用都先做：锁超过 15 分钟就整组结束并删锁；记录的被测程序已退出就删锁
r_reap() {
  local started now age pid pstart state sha
  [ -e "$HT_LOCK" ] || return 0
  started=$(r_field started)
  pid=$(r_field pid)
  pstart=$(r_field pstart)
  state=$(r_field state)
  sha=$(r_field sha)
  now=$(date +%s)
  case "$started" in '' | *[!0-9]*) started=0 ;; esac
  age=$((now - started))
  if [ "$age" -gt "$MAX_SECS" ]; then
    r_kill_group "$pid" "$pstart"
    r_release
    echo "手测已超时结束：提交 ${sha:0:12} 跑了 $((age / 60)) 分钟（上限 $((MAX_SECS / 60)) 分钟），已结束被测程序并删除锁文件"
    return 0
  fi
  if [ "$state" = running ] && ! r_is_ours "$pid" "$pstart"; then
    r_release
    echo "上一个手测的被测程序已退出，已释放手测锁"
  fi
}

r_describe() {
  local started now
  started=$(r_field started)
  now=$(date +%s)
  case "$started" in '' | *[!0-9]*) started=$now ;; esac
  printf '提交 %s，状态 %s，命令：%s，已过 %s 秒（%s 秒后自动结束）' \
    "$(r_field sha)" "$(r_field state)" "$(r_field cmd)" "$((now - started))" "$((MAX_SECS - (now - started)))"
}

r_lock_is_mine() { [ -e "$HT_LOCK" ] && [ "$(r_field token)" = "$1" ]; }

# 把本次的锁改成 running。锁已不属于本次 token（被 stop、超时清掉，或已被另一个 run 拿走）时不写，返回 1
r_write_running_lock() {
  # 参数：token started pid pstart sha cmd；先写临时文件再改名，读的一方不会读到半截
  local tmp="$HT_LOCK.tmp.$$"
  r_lock_is_mine "$1" || return 1
  printf 'token=%s\nstate=running\nstarted=%s\npid=%s\npstart=%s\nsha=%s\ncmd=%s\n' "$1" "$2" "$3" "$4" "$5" "$6" >"$tmp"
  r_lock_is_mine "$1" || {
    rm -f "$tmp"
    return 1
  }
  mv -f "$tmp" "$HT_LOCK"
}

r_acquire() {
  local token="$1" sha="$2" cmd="$3"
  mkdir -p "$HT_ROOT"
  r_reap
  if [ -e "$HT_LOCK" ]; then
    echo "手测锁被占用：$(r_describe)。用 stop 结束它，或等它到 15 分钟自动结束" >&2
    exit 4
  fi
  # noclobber 下的重定向是原子创建（O_EXCL）：两个 run 同时到也只有一个拿到锁
  if ! (set -o noclobber && printf 'token=%s\nstate=preparing\nstarted=%s\npid=\nsha=%s\ncmd=%s\n' \
    "$token" "$(date +%s)" "$sha" "$cmd" >"$HT_LOCK") 2>/dev/null; then
    echo "手测锁被占用：另一个 run 刚刚拿到锁" >&2
    exit 4
  fi
  echo "已拿到手测锁"
}

r_release_token() {
  local token="$1"
  if r_lock_is_mine "$token"; then
    r_kill_group "$(r_field pid)" "$(r_field pstart)"
    r_release
    echo "已释放本次手测锁"
  fi
}

r_find_xauth() {
  local display="${1:-:99}" tmp_root="${HANDTEST_TMPDIR:-/tmp}" f best=""
  if [ -n "${HANDTEST_XAUTHORITY:-}" ]; then
    echo "$HANDTEST_XAUTHORITY"
    return 0
  fi
  if [ "$display" = ":99" ]; then
    # :99（xvfb-run）只认本账号名下最新的 xvfb-run.*/Xauthority，严禁兜底 ~/.Xauthority（防桌面服务挂掉时假绿）
    for f in "${tmp_root%/}"/xvfb-run.*/Xauthority; do
      [ -f "$f" ] && [ -O "$f" ] || continue
      if [ -z "$best" ] || [ "$f" -nt "$best" ]; then best="$f"; fi
    done
    [ -n "$best" ] || return 1
    echo "$best"
    return 0
  fi
  # 非 :99（如 praise-cloud-sg / sg-cloud 的 :1）只认 ~/.Xauthority，严禁串取 :99 的 xvfb-run.*/Xauthority
  if [ -f "$HOME/.Xauthority" ]; then
    echo "$HOME/.Xauthority"
    return 0
  fi
  return 1
}

r_launch() {
  local token="$1" sha="$2" short="$3" snap="$4" cmd="$5" display_arg="${6:-}" host_label="${7:-}"
  local bundle="$HT_ROOT/.incoming-$token.bundle" dir="$HT_ROOT/$short" log="$HT_ROOT/$short.log"
  local display="${display_arg:-${HANDTEST_DISPLAY:-:99}}" xauth pid pg pstart
  [ -n "$host_label" ] || host_label="目标主机"
  if ! r_lock_is_mine "$token"; then
    echo "手测锁已不属于本次 run（可能被 stop 或超时清掉了），不启动" >&2
    rm -f "$bundle"
    exit 4
  fi
  xauth=$(r_find_xauth "$display") || {
    if [ "$display" = ":99" ]; then
      echo "找不到桌面 ${display} 的 Xauthority（${HANDTEST_TMPDIR:-/tmp}/xvfb-run.*/Xauthority），目标主机 xvfb-run 桌面服务可能没在跑" >&2
    else
      echo "找不到桌面 ${display} 的 Xauthority（~/.Xauthority），目标主机桌面服务可能没在跑" >&2
    fi
    exit 1
  }
  # 锁归本次 run，没有别的手测在跑：清掉上一次留下的目录和日志，只留锁和本次快照包
  find "$HT_ROOT" -mindepth 1 -maxdepth 1 ! -name handtest.lock ! -name "handtest.lock.tmp.*" \
    ! -name ".incoming-$token.bundle" -exec rm -rf {} +
  git clone -q --no-checkout "$bundle" "$dir" </dev/null
  git -C "$dir" checkout -q --detach "$snap" </dev/null
  rm -f "$bundle"
  echo "已解包到 $dir"
  if [ -f "$dir/package-lock.json" ]; then
    echo "安装依赖：npm ci"
    (cd "$dir" && npm ci --no-audit --no-fund </dev/null)
  elif [ -f "$dir/package.json" ]; then
    echo "安装依赖：npm install"
    (cd "$dir" && npm install --no-audit --no-fund </dev/null)
  fi
  # 解包、装依赖期间锁可能已被 stop 或超时清掉，甚至被另一个 run 拿走：启动前再核对一次，不属于本次就不启动
  if ! r_lock_is_mine "$token"; then
    echo "解包、装依赖期间手测锁已被 stop 或超时清掉（或已被另一个 run 拿走），不启动" >&2
    exit 4
  fi
  # setsid 让被测程序自成一个进程组，stop 和超时能整组结束；timeout 是到点兜底，没人调用 status 也会停
  cd "$dir"
  DISPLAY="$display" XAUTHORITY="$xauth" setsid timeout --kill-after=10s "$MAX_SECS" bash -c "$cmd" \
    >"$log" 2>&1 </dev/null &
  pid=$!
  pstart=$(r_pstart "$pid")
  if ! r_write_running_lock "$token" "$(date +%s)" "$pid" "$pstart" "$sha" "$cmd"; then
    # 核对和启动之间锁被拿走：结束刚启动的程序，不覆盖别人的锁
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    echo "启动时手测锁已不属于本次 run，已结束刚启动的程序，不覆盖锁" >&2
    exit 4
  fi
  sleep 2
  pg=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)
  if ! r_alive "$pid"; then
    r_lock_is_mine "$token" && r_release
    echo "被测程序启动后立即退出，日志末尾：" >&2
    tail -n 20 "$log" >&2 || true
    exit 1
  fi
  if [ "$pg" != "$pid" ]; then
    kill -TERM "$pid" 2>/dev/null || true
    r_lock_is_mine "$token" && r_release
    echo "被测程序没有自成进程组（pgid=${pg}，pid=${pid}），无法保证能整组结束，已停掉" >&2
    exit 1
  fi
  echo "已在 ${host_label} 桌面 ${display} 启动：提交 ${sha}，pid ${pid}，日志 ${log}，${MAX_SECS} 秒后自动结束"
}

r_status() {
  r_reap
  if [ ! -e "$HT_LOCK" ]; then
    echo "当前没有手测"
    return 0
  fi
  echo "当前手测：$(r_describe)"
}

r_stop() {
  r_reap
  if [ ! -e "$HT_LOCK" ]; then
    echo "当前没有手测"
    return 0
  fi
  r_kill_group "$(r_field pid)" "$(r_field pstart)"
  r_release
  echo "已结束被测程序并释放手测锁"
}

remote_main() {
  local action="${1:-}"
  [ $# -gt 0 ] && shift
  r_paths
  case "$action" in
    acquire) r_acquire "$@" ;;
    release) r_release_token "$@" ;;
    find-xauth) r_find_xauth "$@" ;;
    launch) r_launch "$@" ;;
    status) r_status ;;
    stop) r_stop ;;
    *) die 2 "未知远端动作：${action}" ;;
  esac
}

# ---------------------------------------------------------------------------
# 本机部分（作者 Mac）
# ---------------------------------------------------------------------------

SELF="${BASH_SOURCE[0]:-$0}"
WORK=""
TOKEN=""
ACQUIRED=0
LAUNCHED=0
FINISHED=0

# 在目标主机对应桌面宿主账号下执行远端 shell 命令（praise-cloud-sg / sg-cloud 默认切到 cindy）
remote_exec() {
  local remote_cmd="$1" ruser sq s="'" q="'\\''"
  ruser=$(resolve_remote_user "$HOST")
  if [ -n "$ruser" ]; then
    sq="'${remote_cmd//$s/$q}'"
    ssh "${SSH_OPTS[@]}" "$HOST" "if [ \"\$(id -un)\" = '$ruser' ]; then exec bash -c $sq; else exec sudo -n -u '$ruser' -H bash -c $sq; fi"
  else
    ssh "${SSH_OPTS[@]}" "$HOST" "$remote_cmd"
  fi
}

# 把本文件经标准输入送到目标主机，执行远端动作
remote() {
  local args="" a
  for a in "$@"; do args="$args $(printf '%q' "$a")"; done
  remote_exec "bash -s -- __remote$args" <"$SELF"
}

validate_host() {
  case "${1:-}" in
    '' | -* | *[!A-Za-z0-9._-]*) die 2 "--host 主机别名不合法（收到：${1:-空}）" ;;
  esac
}

validate_remote_user() {
  case "${1:-}" in
    '') return 0 ;;
    -* | *[!A-Za-z0-9._-]*) die 2 "HANDTEST_REMOTE_USER 账号名不合法（收到：${1}）" ;;
  esac
}

resolve_remote_user() {
  if [ "${HANDTEST_REMOTE_USER+x}" = x ]; then
    validate_remote_user "$HANDTEST_REMOTE_USER"
    echo "$HANDTEST_REMOTE_USER"
    return 0
  fi
  case "${1:-$HOST}" in
    praise-cloud-sg | sg-cloud) echo "cindy" ;;
    *) echo "" ;;
  esac
}

resolve_display() {
  if [ -n "${HANDTEST_DISPLAY:-}" ]; then
    echo "$HANDTEST_DISPLAY"
    return 0
  fi
  case "${1:-$HOST}" in
    praise-cloud-sg | sg-cloud) echo ":1" ;;
    *) echo ":99" ;;
  esac
}

parse_host_opts() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --host)
        [ $# -ge 2 ] || die 2 "--host 缺少取值"
        validate_host "$2"
        HOST="$2"
        shift 2
        ;;
      *) die 2 "未知参数：$1" ;;
    esac
  done
}

cmd_status() {
  parse_host_opts "$@"
  validate_host "$HOST"
  resolve_remote_user "$HOST" >/dev/null
  remote status
}

cmd_stop() {
  parse_host_opts "$@"
  validate_host "$HOST"
  resolve_remote_user "$HOST" >/dev/null
  remote stop
}

cleanup() {
  local rc=$?
  if [ "$ACQUIRED" = 1 ] && [ "$LAUNCHED" != 1 ] && [ -n "$TOKEN" ]; then
    remote release "$TOKEN" >&2 || echo "handtest: 释放手测锁失败，请手动执行 stop" >&2
    remote_exec "rm -f \"\$HOME/handtest/.incoming-$TOKEN.bundle\"" >/dev/null 2>&1 || true
  fi
  if [ -n "$WORK" ]; then rm -rf "$WORK"; fi
  # macOS 自带 bash 3.2 因展开错误中止时 EXIT 钩子拿到的 $? 是 0；没走到末尾一律按失败处理
  if [ "$rc" -eq 0 ] && [ "$FINISHED" != 1 ]; then
    echo "handtest: 脚本中途异常退出（见上方报错），按失败处理" >&2
    rc=1
  fi
  exit "$rc"
}

cmd_run() {
  local ref="HEAD" cmd="" repo_arg="" repo sha short snap tree rc display
  while [ $# -gt 0 ]; do
    case "$1" in
      --repo-dir | --ref | --cmd | --host)
        [ $# -ge 2 ] || die 2 "${1} 缺少取值"
        case "$1" in
          --repo-dir) repo_arg="$2" ;;
          --ref) ref="$2" ;;
          --cmd) cmd="$2" ;;
          --host)
            validate_host "$2"
            HOST="$2"
            ;;
        esac
        shift 2
        ;;
      *) die 2 "未知参数：$1" ;;
    esac
  done
  validate_host "$HOST"
  resolve_remote_user "$HOST" >/dev/null
  [ -n "$cmd" ] || die 2 "--cmd 必填（在 ${HOST} 桌面上启动被测程序的命令）"
  repo=$(git -C "${repo_arg:-$PWD}" rev-parse --show-toplevel 2>/dev/null) || die 2 "不是 git 仓：${repo_arg:-$PWD}"
  sha=$(git -C "$repo" rev-parse --verify --quiet "${ref}^{commit}") || die 2 "找不到提交：$ref"
  short="${sha:0:12}"
  TOKEN="$(date +%Y%m%d%H%M%S)-$$"
  display=$(resolve_display "$HOST")

  # 先拿锁再打包：锁被占用时几秒内就退出，不白打包
  rc=0
  remote acquire "$TOKEN" "$sha" "$cmd" || rc=$?
  case "$rc" in
    0) ACQUIRED=1 ;;
    4) die 4 "手测锁被占用，本次未启动" ;;
    *) die 3 "连不上 ${HOST} 或拿锁失败（退出码 ${rc}）" ;;
  esac

  WORK=$(mktemp -d "${TMPDIR:-/tmp}/handtest.XXXXXX")
  tree=$(git -C "$repo" rev-parse "${sha}^{tree}")
  snap=$(GIT_AUTHOR_NAME=handtest GIT_AUTHOR_EMAIL=handtest@localhost \
    GIT_COMMITTER_NAME=handtest GIT_COMMITTER_EMAIL=handtest@localhost \
    git -C "$repo" commit-tree --no-gpg-sign "$tree" -m "handtest snapshot of $sha") || die 3 "生成快照提交失败"
  # 临时分支只为打包；打完立刻删，不留在作者仓里
  git -C "$repo" branch -f "handtest/$TOKEN" "$snap" >/dev/null
  if ! git -C "$repo" bundle create "$WORK/snap.bundle" "refs/heads/handtest/$TOKEN" >/dev/null 2>"$WORK/bundle.err"; then
    git -C "$repo" branch -D "handtest/$TOKEN" >/dev/null 2>&1 || true
    cat "$WORK/bundle.err" >&2
    die 3 "打包失败"
  fi
  git -C "$repo" branch -D "handtest/$TOKEN" >/dev/null 2>&1 || true
  echo "handtest: 提交 ${short}，快照包 $(du -h "$WORK/snap.bundle" | cut -f1 | tr -d ' ')，上传到 ${HOST}"
  remote_exec "mkdir -p \"\$HOME/handtest\" && cat > \"\$HOME/handtest/.incoming-$TOKEN.bundle\"" <"$WORK/snap.bundle" ||
    die 3 "上传快照包到 ${HOST} 失败"

  rc=0
  remote launch "$TOKEN" "$sha" "$short" "$snap" "$cmd" "$display" "$HOST" || rc=$?
  case "$rc" in
    0) LAUNCHED=1 ;;
    1 | 4) exit "$rc" ;;
    *) die 3 "在 ${HOST} 上解包、装依赖或启动失败（退出码 ${rc}）" ;;
  esac
  if [ "$HOST" = "cindy-sg-cindy" ]; then
    echo "handtest: 看状态：bash $SELF status；结束：bash $SELF stop"
  else
    echo "handtest: 看状态：bash $SELF --host $HOST status；结束：bash $SELF --host $HOST stop"
  fi
}

if [ "${1:-}" = "__remote" ]; then
  shift
  remote_main "$@"
  exit 0
fi

trap cleanup EXIT
while [ $# -gt 0 ]; do
  case "$1" in
    --host)
      [ $# -ge 2 ] || die 2 "--host 缺少取值"
      validate_host "$2"
      HOST="$2"
      shift 2
      ;;
    *) break ;;
  esac
done

sub="${1:-}"
[ $# -gt 0 ] && shift
case "$sub" in
  run) cmd_run "$@" ;;
  status) cmd_status "$@" ;;
  stop) cmd_stop "$@" ;;
  -h | --help | help)
    sed -n '4,10p' "$SELF" | sed -E 's/^# ?//'
    FINISHED=1
    exit 0
    ;;
  "")
    sed -n '4,10p' "$SELF" | sed -E 's/^# ?//' >&2
    FINISHED=1
    exit 2
    ;;
  *) die 2 "未知子命令：${sub}（可用：run / status / stop）" ;;
esac
FINISHED=1
