#!/usr/bin/env node
// praise-cloud（2 vCPU / 25GB 余量）孤儿测试目录回收器：
//   - 严禁扫业务仓、严禁挂常驻进程；
//   - 严格通过 flock -n 非阻塞探测 /tmp/cloud-pr-test.lock，测试在跑时毫秒跳过；
//   - 仅清理超过 maxAgeHours（默认 24h）的 /tmp/fleet-pr-test-* 与 /tmp/fleet-install-* 孤儿目录。
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const ALLOWED_CLOUD_TMP_PREFIXES = ['/tmp/fleet-pr-test-', '/tmp/fleet-install-'];

export function buildCloudReclaimScript({
  maxAgeHours = 24,
  lockPath = '/tmp/cloud-pr-test.lock',
  dryRun = false,
} = {}) {
  const maxAgeMin = Math.max(1, Math.round(Number(maxAgeHours) * 60));
  const applyFlag = dryRun ? '0' : '1';
  return `
set -euo pipefail
LOCK="${lockPath}"
MAX_MIN="${maxAgeMin}"
APPLY="${applyFlag}"
FREE_BYTES="$(df -B1 /tmp | awk 'NR==2{print $4}')"
if [ ! -e "$LOCK" ]; then
  if [ "$(id -u)" = 0 ] && id -u ubuntu >/dev/null 2>&1; then
    sudo -n -u ubuntu touch "$LOCK"
  else
    : >> "$LOCK"
  fi
fi
exec 9<"$LOCK"
if ! flock -n 9; then
  printf '{"status":"busy-skipped","freeBytes":%s,"removed":[],"kept":[]}\n' "$FREE_BYTES"
  exit 0
fi
REMOVED=""
KEPT=""
for dir in /tmp/fleet-pr-test-* /tmp/fleet-install-*; do
  [ -d "$dir" ] || continue
  [ ! -L "$dir" ] || continue
  if [ -n "$(find "$dir" -maxdepth 0 -mmin +"$MAX_MIN" 2>/dev/null)" ]; then
    if [ "$APPLY" = "1" ]; then
      rm -rf -- "$dir"
    fi
    REMOVED="$REMOVED$dir\n"
  else
    KEPT="$KEPT$dir\n"
  fi
done
FREE_AFTER="$(df -B1 /tmp | awk 'NR==2{print $4}')"
python3 - "$FREE_BYTES" "$FREE_AFTER" "$REMOVED" "$KEPT" "$APPLY" <<'PY'
import json, sys
before, after, rem, kept, apply_flag = sys.argv[1:6]
rem_list = [x for x in rem.splitlines() if x.strip()]
kept_list = [x for x in kept.splitlines() if x.strip()]
print(json.dumps({
  "status": "ok" if apply_flag == "1" else "dry-run",
  "freeBytesBefore": int(before),
  "freeBytes": int(after),
  "reclaimedBytes": max(0, int(after) - int(before)),
  "removed": rem_list,
  "kept": kept_list,
}))
PY
`.trim();
}

export function runCloudTmpReclaim({
  sshHost = 'praise-cloud',
  maxAgeHours = 24,
  lockPath = '/tmp/cloud-pr-test.lock',
  dryRun = false,
  timeout = 20_000,
  runner,
} = {}) {
  const script = buildCloudReclaimScript({ maxAgeHours, lockPath, dryRun });
  const execFn = runner || ((cmd, args, opts) => spawnSync(cmd, args, opts));
  const res = execFn(
    'ssh',
    [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=5',
      '-o', 'ServerAliveInterval=10',
      '-o', 'ServerAliveCountMax=2',
      sshHost,
      'bash', '-s',
    ],
    { encoding: 'utf8', input: `${script}\n`, timeout, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  if (res.error || res.status !== 0) {
    return {
      ok: false,
      status: 'error',
      reason: String(res.stderr || res.error?.message || `exit=${res.status}`).trim().slice(0, 200),
      freeBytes: null,
      removed: [],
      kept: [],
    };
  }
  try {
    const parsed = JSON.parse((res.stdout || '').trim().split(/\r?\n/).pop() || '{}');
    return { ok: true, ...parsed };
  } catch (err) {
    return { ok: false, status: 'parse-error', reason: String(err.message || err), freeBytes: null, removed: [], kept: [] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.includes('--dry-run');
  const out = runCloudTmpReclaim({ dryRun });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  if (!out.ok) process.exitCode = 1;
}
