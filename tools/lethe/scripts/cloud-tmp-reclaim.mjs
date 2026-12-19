#!/usr/bin/env node
// 云端测试主机孤儿 /tmp 测试目录回收器（支持多云主机与低优先级模式）：
//   - 严禁扫业务仓、严禁挂常驻进程；
//   - 严格通过 flock -n 非阻塞探测 lockPath，测试在跑时毫秒跳过；
//   - 叠加 lsof 进程占用门禁（fail-closed，仅白名单忽略无关挂载点 can't stat() 告警）；
//   - 仅清理白名单前缀下超过 maxAgeHours（默认 24h）的非软链孤儿目录。
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildLinuxExecPrefix } from './lib/thin-agent-sync.mjs';

export const ALLOWED_CLOUD_TMP_PREFIXES = [
  '/tmp/fleet-pr-test-',
  '/tmp/fleet-install-',
  '/tmp/cindy-test-',
];

const ALLOWED_PREFIX_SET = new Set(ALLOWED_CLOUD_TMP_PREFIXES);

function normalizePrefixes(prefixes) {
  const list = Array.isArray(prefixes) && prefixes.length > 0 ? prefixes : ALLOWED_CLOUD_TMP_PREFIXES;
  for (const p of list) {
    if (typeof p !== 'string' || !ALLOWED_PREFIX_SET.has(p)) {
      throw new Error(`非法 cloud tmp 前缀（不在白名单）: ${JSON.stringify(p)}`);
    }
  }
  return list;
}

export function buildCloudReclaimScript({
  maxAgeHours = 24,
  lockPath = '/tmp/cloud-pr-test.lock',
  prefixes = ALLOWED_CLOUD_TMP_PREFIXES,
  lowPriority = false,
  dryRun = false,
} = {}) {
  const safePrefixes = normalizePrefixes(prefixes);
  const globExpr = safePrefixes.map((p) => `${p}*`).join(' ');
  const maxAgeMin = Math.max(1, Math.round(Number(maxAgeHours) * 60));
  const applyFlag = dryRun ? '0' : '1';
  const lowPrioFlag = lowPriority ? '1' : '0';
  return `
set -euo pipefail
LOCK="${lockPath}"
MAX_MIN="${maxAgeMin}"
APPLY="${applyFlag}"
LOW_PRIO="${lowPrioFlag}"
LP=""
if [ "$LOW_PRIO" = "1" ]; then
  if command -v ionice >/dev/null 2>&1 && ionice -c 3 true </dev/null >/dev/null 2>&1; then
    LP="nice -n 19 ionice -c 3"
  else
    LP="nice -n 19"
  fi
fi
LSOF_BIN=""
for cand in /usr/sbin/lsof /usr/bin/lsof "$(command -v lsof 2>/dev/null || true)"; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then
    LSOF_BIN="$cand"
    break
  fi
done
FREE_BYTES="$($LP df -B1 /tmp | awk 'NR==2{print $4}')"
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
check_dir_idle_lsof() {
  local target="$1"
  if [ -z "$LSOF_BIN" ]; then
    return 1
  fi
  $LP python3 - "$LSOF_BIN" "$target" <<'PYLSOF'
import re, subprocess, sys

lsof_bin, target = sys.argv[1], sys.argv[2]

def norm(p):
    s = p.rstrip("/")
    return s or ("/" if p.startswith("/") else "")

def overlaps(m, t):
    m, t = norm(m), norm(t)
    if not m or not t or m == "/":
        return True
    return t == m or t.startswith(m + "/") or m.startswith(t + "/")

cant_stat = re.compile(r"^lsof: WARNING: can't stat\(\) \S+ file system (.+)$")
incomplete = re.compile(r"^Output information may be incomplete\.$")

try:
    proc = subprocess.run([lsof_bin, "-nP", "-F", "pcn", "+D", target], capture_output=True, text=True, timeout=20)
except Exception:
    sys.exit(1)

lines = [l.strip() for l in (proc.stderr or "").splitlines() if l.strip()]
benign = True
saw_cant_stat = False
for line in lines:
    m = cant_stat.match(line)
    if m:
        if overlaps(m.group(1).strip(), target):
            benign = False
            break
        saw_cant_stat = True
        continue
    if incomplete.match(line) and saw_cant_stat:
        continue
    benign = False
    break

if proc.returncode == 1 and (proc.stdout or "") == "" and benign:
    sys.exit(0)
sys.exit(1)
PYLSOF
}
REMOVED=""
KEPT=""
for dir in ${globExpr}; do
  [ -d "$dir" ] || continue
  [ ! -L "$dir" ] || continue
  if [ -n "$($LP find "$dir" -maxdepth 0 -mmin +"$MAX_MIN" 2>/dev/null)" ]; then
    if ! check_dir_idle_lsof "$dir"; then
      KEPT="\${KEPT}\${dir}"$'\\n'
      continue
    fi
    if [ "$APPLY" = "1" ]; then
      $LP rm -rf -- "$dir"
    fi
    REMOVED="\${REMOVED}\${dir}"$'\\n'
  else
    KEPT="\${KEPT}\${dir}"$'\\n'
  fi
done
FREE_AFTER="$($LP df -B1 /tmp | awk 'NR==2{print $4}')"
$LP python3 - "$FREE_BYTES" "$FREE_AFTER" "$REMOVED" "$KEPT" "$APPLY" <<'PY'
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
  sshHostAlt = null,
  serviceUser = null,
  maxAgeHours = 24,
  lockPath = '/tmp/cloud-pr-test.lock',
  prefixes = ALLOWED_CLOUD_TMP_PREFIXES,
  lowPriority = false,
  dryRun = false,
  timeout = 20_000,
  runner,
} = {}) {
  const script = buildCloudReclaimScript({ maxAgeHours, lockPath, prefixes, lowPriority, dryRun });
  const execFn = runner || ((cmd, args, opts) => spawnSync(cmd, args, opts));
  const hosts = [sshHost, sshHostAlt].filter(Boolean);
  const remoteArgs = lowPriority && serviceUser
    ? [buildLinuxExecPrefix({ serviceUser, lowPriority }).shellWrap('bash -s')]
    : ['bash', '-s'];
  let res = null;
  let chosenHost = hosts[0] || sshHost;
  for (const host of hosts) {
    chosenHost = host;
    res = execFn(
      'ssh',
      [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=5',
        '-o', 'ServerAliveInterval=10',
        '-o', 'ServerAliveCountMax=2',
        host,
        ...remoteArgs,
      ],
      { encoding: 'utf8', input: `${script}\n`, timeout, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    if (!res.error && res.status === 0) break;
    if (!/Could not resolve hostname/i.test(String(res.stderr || ''))) break;
  }
  if (!res || res.error || res.status !== 0) {
    return {
      ok: false,
      status: 'error',
      host: chosenHost,
      reason: String(res?.stderr || res?.error?.message || `exit=${res?.status}`).trim().slice(0, 200),
      freeBytes: null,
      removed: [],
      kept: [],
    };
  }
  try {
    const parsed = JSON.parse((res.stdout || '').trim().split(/\r?\n/).pop() || '{}');
    return { ok: true, host: chosenHost, ...parsed };
  } catch (err) {
    return { ok: false, status: 'parse-error', host: chosenHost, reason: String(err.message || err), freeBytes: null, removed: [], kept: [] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.includes('--dry-run');
  const lowPriority = process.argv.includes('--low-priority');
  const idx = process.argv.indexOf('--host');
  const sshHost = idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : 'praise-cloud';
  const out = runCloudTmpReclaim({ sshHost, lowPriority, dryRun });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  if (!out.ok) process.exitCode = 1;
}
