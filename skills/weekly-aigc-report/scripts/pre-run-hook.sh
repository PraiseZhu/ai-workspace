#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Cindy 桌面不可用（没开 / 锁屏）→ 跳过本轮，等下一个 5 分钟槽
if [[ -z "${WEEKLY_AIGC_SKIP_DESKTOP:-}" ]]; then
  if ! bash "$ROOT/scripts/desktop-ready.sh" >/dev/null 2>&1; then
    echo "本周纪要没贴：Cindy 桌面没开或屏幕锁着。"
    exit 2
  fi
fi

# 纪要未建 → exit 2 跳过；查询失败也 exit 2，但文案不能说成「没建」
poll_args=(--require-found)
if [[ -n "${WEEKLY_AIGC_POLL_FIXTURE:-}" ]]; then
  poll_args+=(--from-fixture "$WEEKLY_AIGC_POLL_FIXTURE")
fi
if [[ -n "${WEEKLY_AIGC_POLL_NOW:-}" ]]; then
  poll_args+=(--now "$WEEKLY_AIGC_POLL_NOW")
fi
set +e
reason=$(node "$ROOT/scripts/poll-minutes.mjs" "${poll_args[@]}" 2>&1 >/dev/null)
st=$?
set -e
if [[ $st -ne 0 ]]; then
  if [[ "$reason" == fetch_failed* ]]; then
    echo "本周纪要没贴：飞书查询失败（登录过期或无权限），不是纪要没建。"
  else
    echo "本周纪要还没建，等下一轮。"
  fi
  exit 2
fi

KEY=$(TZ=Asia/Shanghai date +%F)
if [[ -f "$ROOT/runs/locks/${KEY}.lock" ]]; then
  if python3 -c "import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d.get('status')=='success' else 1)" "$ROOT/runs/locks/${KEY}.lock"; then
    echo "本周纪要已经贴过了。"
    exit 2
  fi
fi
exit 0
