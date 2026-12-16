// lsof 输出与 stderr 严格解析（fail-closed）：
// Linux 环境下 lsof 扫描挂载表时常对不可 stat 的无关文件系统（如 fuse.portal /run/user/1001/doc）
// 输出固定两行警告并返回 1。这里只白名单忽略「挂载点与目标路径互不重叠」的 can't stat() 警告；
// 任何进程记录、非白名单 stderr、挂载点与目标路径重叠、异常退出码或执行错误一律判占用/unknown。

function normalizePosixPath(p) {
  if (typeof p !== 'string' || !p) return '';
  const stripped = p.replace(/\/+$/, '');
  return stripped || (p.startsWith('/') ? '/' : '');
}

function pathsOverlap(mountPath, targetPath) {
  const m = normalizePosixPath(mountPath);
  const t = normalizePosixPath(targetPath);
  if (!m || !t) return true;
  if (m === '/') return true;
  return t === m || t.startsWith(`${m}/`) || m.startsWith(`${t}/`);
}

const CANT_STAT_RE = /^lsof: WARNING: can't stat\(\) \S+ file system (.+)$/;
const INCOMPLETE_RE = /^Output information may be incomplete\.$/;

/**
 * 判断 lsof 的 stderr 是否仅包含与 targetPath 无关的挂载点 stat 警告。
 * 只要出现任何其他错误/警告，或告警挂载点与 targetPath 重叠，均返回 false（fail-closed）。
 */
export function isBenignLsofStderr(stderr, targetPath) {
  const lines = String(stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return true;
  let sawCantStat = false;
  for (const line of lines) {
    const match = CANT_STAT_RE.exec(line);
    if (match) {
      if (pathsOverlap(match[1].trim(), targetPath)) return false;
      sawCantStat = true;
      continue;
    }
    if (INCOMPLETE_RE.test(line) && sawCantStat) continue;
    return false;
  }
  return sawCantStat;
}

/**
 * 统一判定 lsof -nP -F pcn +D <targetPath> 结果：
 * - 'occupied'：exit 0/1 且 stdout 含 p<pid> 进程记录且 stderr 仅空或无关警告
 * - 'idle'：exit 1 且 stdout 为空且 stderr 仅空或无关警告
 * - 'unknown'：其余一切（进程执行失败、信号终止、非 0/1 退出、不可解析输出、非白名单 stderr）
 */
export function evaluateLsofResult(proc, targetPath) {
  if (!proc || proc.error || proc.signal) return 'unknown';
  const stdout = String(proc.stdout ?? '');
  const stderr = String(proc.stderr ?? '');
  const hasProcess = /^p\d+$/m.test(stdout);
  const benignStderr = isBenignLsofStderr(stderr, targetPath);
  if ((proc.status === 0 || proc.status === 1) && hasProcess && benignStderr) return 'occupied';
  if (proc.status === 1 && stdout === '' && benignStderr) return 'idle';
  return 'unknown';
}
