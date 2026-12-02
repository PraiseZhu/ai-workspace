#!/usr/bin/env bash
# orphan-chrome-check.sh — 只读检查 GoogleCloud（praise-cloud）上有没有遗留的无头 Chrome。
#
# 用法：
#   bash ~/.claude/scripts/fleet/orphan-chrome-check.sh
#
# 做法：SSH 到云端，按 cindy 账号列出全部进程（ps），在本机找出存活超过 2 小时的无头 Chrome 主进程
#       （命令行带 --headless 或是 headless_shell，且不带 --type=，即不是渲染、GPU 等子进程），
#       把主进程和它的全部子进程的内存加起来。
#       只读：脚本不结束任何进程。要清理由用户点头后再做。
# 运行位置：M4 PRO 的 Cindy 定时任务「遗留浏览器检查」每天跑一次（不在云端挂定时任务）。
# 真源：PraiseZhu/ai-workspace 的 claude/scripts/fleet/；工作台同步管家装到各机 ~/.claude/scripts/fleet/。
#
# 环境变量（一般不用改）：
#   ORPHAN_CHROME_HOST     SSH 目标，默认 praise-cloud
#   ORPHAN_CHROME_USER     要检查的账号，默认 cindy
#   ORPHAN_CHROME_MIN_AGE  存活多少秒算遗留，默认 7200（2 小时）
#
# 退出码：0 没有遗留浏览器；1 有遗留浏览器（输出一行告警）；2 检查没做成（SSH 连不上、账号不存在等）。
set -euo pipefail

HOST="${ORPHAN_CHROME_HOST:-praise-cloud}"
CHECK_USER="${ORPHAN_CHROME_USER:-cindy}"
MIN_AGE="${ORPHAN_CHROME_MIN_AGE:-7200}"
END_MARK="__ORPHAN_CHROME_PS_END__"

case "$CHECK_USER" in
  '' | *[!a-z0-9_-]*)
    echo "遗留浏览器检查没做成：账号名只能含小写字母、数字、下划线和连字符（收到：${CHECK_USER}）" >&2
    exit 2
    ;;
esac
case "$MIN_AGE" in
  '' | *[!0-9]*)
    echo "遗留浏览器检查没做成：ORPHAN_CHROME_MIN_AGE 要是秒数（收到：${MIN_AGE}）" >&2
    exit 2
    ;;
esac

# 账号存在才列进程；结尾标记证明远端命令完整跑完（ps 在账号下没有进程时也会以非 0 退出，不能只看退出码）
REMOTE_CMD="id -u ${CHECK_USER} >/dev/null && { ps -u ${CHECK_USER} -o pid=,ppid=,etimes=,rss=,args= || true; echo ${END_MARK}; }"

set +e
PS_OUT="$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" "$REMOTE_CMD" 2>&1)"
SSH_RC=$?
set -e

if [ "$SSH_RC" -ne 0 ] || ! printf '%s\n' "$PS_OUT" | grep -qx "$END_MARK"; then
  DETAIL="$(printf '%s\n' "$PS_OUT" | tail -n 1 | cut -c1-200)"
  echo "遗留浏览器检查没做成：${HOST} 上读不到 ${CHECK_USER} 账号的进程列表（ssh 退出码 ${SSH_RC}；${DETAIL:-无输出}）" >&2
  exit 2
fi

RESULT="$(printf '%s\n' "$PS_OUT" | awk -v min_age="$MIN_AGE" -v end_mark="$END_MARK" '
  $0 == end_mark { next }
  NF >= 5 && $1 ~ /^[0-9]+$/ {
    pid = $1
    parent[pid] = $2
    rss[pid] = $4 + 0
    exe = $5
    sub(/.*\//, "", exe)
    args = $0
    is_chrome = (exe ~ /chrom|headless_shell/) && (exe !~ /crashpad/)
    is_headless = (args ~ /--headless/) || (exe ~ /headless_shell/)
    is_child = (args ~ /--type=/)
    if (is_chrome && is_headless && !is_child && ($3 + 0) >= min_age + 0) {
      main[pid] = 1
      age[pid] = $3 + 0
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

read -r COUNT OLDEST KB PIDS <<EOF
$RESULT
EOF

if [ "${COUNT:-0}" -eq 0 ]; then
  echo "遗留浏览器检查：${HOST} 上 ${CHECK_USER} 账号没有存活超过 $((MIN_AGE / 3600)) 小时的无头 Chrome。"
  exit 0
fi

HOURS=$((OLDEST / 3600))
MINUTES=$(((OLDEST % 3600) / 60))
MB=$(((KB + 512) / 1024))
echo "遗留浏览器：${HOST} 上 ${CHECK_USER} 账号有 ${COUNT} 个无头 Chrome 主进程存活超过 $((MIN_AGE / 3600)) 小时（最长 ${HOURS} 小时 ${MINUTES} 分，连同子进程合计内存 ${MB} MB，主进程 PID ${PIDS}）；脚本没有结束任何进程，清理请用户点头后再做。"
exit 1
