#!/usr/bin/env bash
# orphan-chrome-check.sh — 只读检查云主机（默认 US-Google praise-cloud:cindy + SG-Google praise-cloud-sg:cindy + SG-Cindy cindy-sg-cindy:ubuntu）上有没有遗留的无头 Chrome。
#
# 用法：
#   bash ~/.claude/scripts/fleet/orphan-chrome-check.sh
#
# 做法：通过 SSH 列出远端目标账号的进程，找出存活超过 2 小时的无头 Chrome 主进程
#       （命令行带 --headless 或是 headless_shell，且不带 --type=，即不是渲染、GPU 等子进程），
#       把主进程和它的全部子进程的内存加起来。
#       只读：脚本不结束任何进程。要清理由用户点头后再做。
# 运行位置：M4 PRO 的 Cindy 定时任务「遗留浏览器检查」每天跑一次（不在云端挂定时任务）。
# 真源：PraiseZhu/ai-workspace 的 claude/scripts/fleet/；工作台同步管家装到各机 ~/.claude/scripts/fleet/。
#
# 环境变量（一般不用改）：
#   ORPHAN_CHROME_TARGETS  空格分隔的 host:user 列表，默认 "praise-cloud:cindy praise-cloud-sg:cindy cindy-sg-cindy:ubuntu"
#   ORPHAN_CHROME_HOST     兼容单机模式：指定单个 SSH 目标（与 ORPHAN_CHROME_USER 搭配）
#   ORPHAN_CHROME_USER     兼容单机模式：指定单个检查账号，默认 cindy
#   ORPHAN_CHROME_MIN_AGE  存活多少秒算遗留，默认 7200（2 小时）
#
# 退出码：0 全部检查通过且没有遗留浏览器；1 有遗留浏览器（每台命中输出一行告警）；2 至少一台检查没做成（SSH 连不上、账号不存在、ps 出错等）。
set -euo pipefail

MIN_AGE="${ORPHAN_CHROME_MIN_AGE:-7200}"
END_MARK="__ORPHAN_CHROME_PS_END__"

case "$MIN_AGE" in
  '' | *[!0-9]*)
    echo "遗留浏览器检查没做成：ORPHAN_CHROME_MIN_AGE 要是秒数（收到：${MIN_AGE}）" >&2
    exit 2
    ;;
esac

if [ -n "${ORPHAN_CHROME_TARGETS:-}" ]; then
  TARGETS="$ORPHAN_CHROME_TARGETS"
elif [ -n "${ORPHAN_CHROME_HOST:-}" ] || [ -n "${ORPHAN_CHROME_USER:-}" ]; then
  TARGETS="${ORPHAN_CHROME_HOST:-praise-cloud}:${ORPHAN_CHROME_USER:-cindy}"
else
  TARGETS="praise-cloud:cindy praise-cloud-sg:cindy cindy-sg-cindy:ubuntu"
fi

check_one() {
  local HOST="$1" CHECK_USER="$2"

  case "$HOST" in
    '' | -* | *[!A-Za-z0-9._-]*)
      echo "遗留浏览器检查没做成：主机别名不合法（收到：${HOST}）" >&2
      return 2
      ;;
  esac
  case "$CHECK_USER" in
    '' | *[!a-z0-9_-]*)
      echo "遗留浏览器检查没做成：账号名只能含小写字母、数字、下划线和连字符（收到：${CHECK_USER}）" >&2
      return 2
      ;;
  esac

  # 列全机进程（ps -e），再按账号的 uid 在本机过滤：账号下没有进程时 ps 仍以 0 退出，
  # 所以 ps 自身出错（权限、格式不认识等）不会和「没有进程」混在一起。
  # 账号存在且 ps 成功才输出结尾标记（带 uid）；没有结尾标记一律按「检查没做成」处理。
  local REMOTE_CMD PS_OUT SSH_RC END_LINE DETAIL CHECK_UID RESULT COUNT OLDEST KB PIDS HOURS MINUTES MB
  REMOTE_CMD="u=\$(id -u ${CHECK_USER}) && ps -e -o uid=,pid=,ppid=,etimes=,rss=,args= && echo \"${END_MARK} \$u\""

  set +e
  PS_OUT="$(ssh -o BatchMode=yes -o ConnectTimeout=10 -- "$HOST" "$REMOTE_CMD" 2>&1)"
  SSH_RC=$?
  set -e

  END_LINE="$(printf '%s\n' "$PS_OUT" | grep -E "^${END_MARK} [0-9]+$" | tail -n 1 || true)"
  if [ "$SSH_RC" -ne 0 ] || [ -z "$END_LINE" ]; then
    DETAIL="$(printf '%s\n' "$PS_OUT" | tail -n 1 | cut -c1-200)"
    echo "遗留浏览器检查没做成：${HOST} 上读不到 ${CHECK_USER} 账号的进程列表（ssh 退出码 ${SSH_RC}；${DETAIL:-无输出}）" >&2
    return 2
  fi
  CHECK_UID="${END_LINE##* }"

  RESULT="$(printf '%s\n' "$PS_OUT" | awk -v min_age="$MIN_AGE" -v uid="$CHECK_UID" '
    NF >= 6 && $1 == uid && $2 ~ /^[0-9]+$/ {
      pid = $2
      parent[pid] = $3
      rss[pid] = $5 + 0
      exe = $6
      sub(/.*\//, "", exe)
      args = $0
      is_chrome = (exe ~ /chrom|headless_shell/) && (exe !~ /crashpad/)
      is_headless = (args ~ /--headless/) || (exe ~ /headless_shell/)
      is_child = (args ~ /--type=/)
      if (is_chrome && is_headless && !is_child && ($4 + 0) >= min_age + 0) {
        main[pid] = 1
        age[pid] = $4 + 0
      }
      order[++n] = pid
    }
    END {
      count = 0; oldest = 0; kb = 0; pids = ""
      for (i = 1; i <= n; i++) {
        p = order[i]
        if (p in main) {
          count++
          pids = pids (pids == "" ? "" : ",") p
          if (age[p] > oldest) oldest = age[p]
        }
        # 自己或任一上级是遗留主进程，就把内存算进去（防环：最多上溯 64 层）
        q = p
        for (d = 0; d < 64 && q != "" && q != "0"; d++) {
          if (q in main) { kb += rss[p]; break }
          if (!(q in parent)) break
          q = parent[q]
        }
      }
      printf "%d %d %d %s\n", count, oldest, kb, pids
    }
  ')"

  read -r COUNT OLDEST KB PIDS <<EOF_RES
$RESULT
EOF_RES

  if [ "${COUNT:-0}" -eq 0 ]; then
    echo "遗留浏览器检查：${HOST} 上 ${CHECK_USER} 账号没有存活超过 $((MIN_AGE / 3600)) 小时的无头 Chrome。"
    return 0
  fi

  HOURS=$((OLDEST / 3600))
  MINUTES=$(((OLDEST % 3600) / 60))
  MB=$(((KB + 512) / 1024))
  echo "遗留浏览器：${HOST} 上 ${CHECK_USER} 账号有 ${COUNT} 个无头 Chrome 主进程存活超过 $((MIN_AGE / 3600)) 小时（最长 ${HOURS} 小时 ${MINUTES} 分，连同子进程合计内存 ${MB} MB，主进程 PID ${PIDS}）；脚本没有结束任何进程，清理请用户点头后再做。"
  return 1
}

HAS_ORPHAN=0
HAS_ERROR=0
CHECKED=0
set -f
for spec in $TARGETS; do
  CHECKED=$((CHECKED + 1))
  case "$spec" in
    *:*)
      T_HOST="${spec%%:*}"
      T_USER="${spec#*:}"
      ;;
    *)
      echo "遗留浏览器检查没做成：目标格式必须是 host:user（收到：${spec}）" >&2
      HAS_ERROR=1
      continue
      ;;
  esac
  set +e
  check_one "$T_HOST" "$T_USER"
  RC=$?
  set -e
  if [ "$RC" -eq 1 ]; then
    HAS_ORPHAN=1
  elif [ "$RC" -ne 0 ]; then
    HAS_ERROR=1
  fi
done
set +f

if [ "$CHECKED" -eq 0 ]; then
  echo "遗留浏览器检查没做成：ORPHAN_CHROME_TARGETS 为空" >&2
  exit 2
fi
if [ "$HAS_ERROR" -ne 0 ]; then
  exit 2
elif [ "$HAS_ORPHAN" -ne 0 ]; then
  exit 1
fi
exit 0
