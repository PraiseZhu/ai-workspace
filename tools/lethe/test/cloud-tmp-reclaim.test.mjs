import { describe, expect, it } from 'vitest';
import { buildCloudReclaimScript, runCloudTmpReclaim } from '../scripts/cloud-tmp-reclaim.mjs';

describe('cloud-tmp-reclaim', () => {
  it('only targets /tmp/fleet-pr-test-* and /tmp/fleet-install-* behind flock -n', () => {
    const script = buildCloudReclaimScript({ maxAgeHours: 24, lockPath: '/tmp/cloud-pr-test.lock', dryRun: true });
    expect(script).toContain('flock -n 9');
    expect(script).toContain('/tmp/fleet-pr-test-* /tmp/fleet-install-*');
    expect(script).toContain('APPLY="0"');
    expect(script).toContain('MAX_MIN="1440"');
  });

  it('returns busy-skipped cleanly when /tmp/cloud-pr-test.lock is held', () => {
    const res = runCloudTmpReclaim({
      runner: () => ({ status: 0, stdout: '{"status":"busy-skipped","freeBytes":20000000000,"removed":[],"kept":[]}\n', stderr: '' }),
    });
    expect(res).toMatchObject({ ok: true, status: 'busy-skipped', removed: [] });
  });

  it('fails closed when ssh fails', () => {
    const res = runCloudTmpReclaim({
      runner: () => ({ status: 255, stdout: '', stderr: 'Connection timed out' }),
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('error');
  });
});
