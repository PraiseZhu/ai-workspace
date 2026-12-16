#!/bin/bash
set -euo pipefail

# Cindy「分享为图片」只能点桌面按钮。锁屏或 Cindy 没开 → 本轮跳过，等下一个 5 分钟槽。
if ! pgrep -f '/Applications/Cindy.app/' >/dev/null 2>&1; then
  echo "desktop-ready: Cindy not running" >&2
  exit 2
fi

if python3 - <<'PY'
import subprocess, sys
try:
    out = subprocess.check_output(["ioreg", "-n", "Root", "-d1"], text=True, errors="ignore")
except Exception:
    sys.exit(0)
locked = False
for line in out.splitlines():
    if "CGSSessionScreenIsLocked" in line and ("Yes" in line or "true" in line.lower()):
        locked = True
        break
sys.exit(2 if locked else 0)
PY
then
  :
else
  echo "desktop-ready: screen locked" >&2
  exit 2
fi

exit 0
