import { createHash } from 'node:crypto';

export function snapshotHash(context) {
  const value = { ...context };
  delete value.snapshot_sha256;
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function assertContext(context) {
  if (context.schema_version !== 2) throw new Error('需要 v2 context，请重新采集；旧实验文件保持原样');
  if (!/^[a-f0-9]{64}$/.test(context.snapshot_sha256 || '') || snapshotHash(context) !== context.snapshot_sha256) throw new Error('context 内容与 snapshot_sha256 不一致');
  if (!context.scene || !Array.isArray(context.scene.unknowns)) throw new Error('context 缺少现场说明');
}

export function githubRepo(remote) {
  const ssh = /^git@github\.com:([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(remote.trim());
  if (ssh) return ssh[1].toLowerCase();
  try {
    const url = new URL(remote);
    if (!['https:', 'ssh:'].includes(url.protocol) || url.hostname !== 'github.com') return null;
    const path = url.pathname.replace(/^\//, '').replace(/\.git$/, '');
    return /^[\w.-]+\/[\w.-]+$/.test(path) ? path.toLowerCase() : null;
  } catch { return null; }
}

export function sourceKey(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    if (url.hostname === 'github.com') url.pathname = url.pathname.replace(/\/pull\/(\d+)(?=\/|$)/, '/issues/$1').replace(/\/$/, '');
    return url.href;
  } catch { return null; }
}

export function sourceRecords(context) {
  return [context.issue, ...(context.comments || []), ...(context.related || []).flatMap(r => [r, ...(r.discussions || [])]), ...(context.sources || [])].filter(Boolean);
}

export const recordState = r => r.type === 'pr' && r.pull?.merged_at ? 'merged' : r.state;
