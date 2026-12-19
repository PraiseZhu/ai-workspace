import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  ALLOWED_CLOUD_TMP_PREFIXES,
  buildCloudReclaimScript,
  runCloudTmpReclaim,
} from '../scripts/cloud-tmp-reclaim.mjs';

const BASH_BIN = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0 ? 'bash' : null;

describe('cloud-tmp-reclaim', () => {
  it('only targets /tmp/fleet-pr-test-*, /tmp/fleet-install-*, and /tmp/cindy-test-* behind flock -n and lsof fail-closed gate', () => {
    expect(ALLOWED_CLOUD_TMP_PREFIXES).toEqual([
      '/tmp/fleet-pr-test-',
      '/tmp/fleet-install-',
      '/tmp/cindy-test-',
    ]);
    const script = buildCloudReclaimScript({ maxAgeHours: 24, lockPath: '/tmp/cloud-pr-test.lock', dryRun: true });
    expect(script).toContain('flock -n 9');
    expect(script).toContain('/tmp/fleet-pr-test-* /tmp/fleet-install-* /tmp/cindy-test-*');
    expect(script).toContain('APPLY="0"');
    expect(script).toContain('MAX_MIN="1440"');
    expect(script).toContain('check_dir_idle_lsof');
    expect(script).toContain("can't stat()");
  });

  it('rejects non-whitelisted tmp prefixes', () => {
    expect(() => buildCloudReclaimScript({ prefixes: ['/tmp/'] })).toThrow(/非法 cloud tmp 前缀/);
    expect(() => buildCloudReclaimScript({ prefixes: ['/home/cindy/'] })).toThrow(/非法 cloud tmp 前缀/);
  });

  it('supports lowPriority mode with nice -n 19 ionice -c 3 on df, find, python3/lsof, and rm', () => {
    const script = buildCloudReclaimScript({ lowPriority: true, prefixes: ['/tmp/cindy-test-'] });
    expect(script).toContain('LOW_PRIO="1"');
    expect(script).toContain('nice -n 19 ionice -c 3');
    expect(script).toContain('nice -n 19');
    expect(script).toContain('$LP df -B1 /tmp');
    expect(script).toContain('$LP python3 - "$LSOF_BIN" "$target"');
    expect(script).toContain('$LP find "$dir"');
    expect(script).toContain('$LP rm -rf -- "$dir"');
    expect(script).toContain('/tmp/cindy-test-*');
    expect(script).not.toContain('/tmp/fleet-pr-test-*');
  });

  it('appends real newlines (not literal \\n) to REMOVED and KEPT and passes bash -n syntax check', () => {
    const script = buildCloudReclaimScript({ lowPriority: true, dryRun: false });
    expect(script).toContain('REMOVED="${REMOVED}${dir}"$\'\\n\'');
    expect(script).toContain('KEPT="${KEPT}${dir}"$\'\\n\'');
    expect(script).not.toContain('$REMOVED$dir\\n');
    expect(script).not.toContain('$KEPT$dir\\n');

    if (BASH_BIN) {
      const syntax = spawnSync(BASH_BIN, ['-n', '-c', script], { encoding: 'utf8' });
      expect(syntax.status, syntax.stderr).toBe(0);

      // Verify real newline splitting across multiple paths in bash
      const accum = spawnSync(
        BASH_BIN,
        ['-c', 'REMOVED=""; for dir in /tmp/cindy-test-a /tmp/cindy-test-b; do REMOVED="${REMOVED}${dir}"$\'\\n\'; done; printf "%s" "$REMOVED"'],
        { encoding: 'utf8' },
      );
      expect(accum.status, accum.stderr).toBe(0);
      expect(accum.stdout.split('\n').filter(Boolean)).toEqual(['/tmp/cindy-test-a', '/tmp/cindy-test-b']);
    }
  });

  it('wraps remote bash -s with serviceUser and lowPriority when both are set (bwh-la guardrail)', () => {
    const calls = [];
    const runner = vi.fn((cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: '{"status":"ok","freeBytes":20000000000,"removed":[],"kept":[]}\n', stderr: '' };
    });
    const res = runCloudTmpReclaim({
      sshHost: 'bwh-la',
      serviceUser: 'cindy',
      lowPriority: true,
      dryRun: true,
      runner,
    });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const remoteCmd = calls[0].args[calls[0].args.length - 1];
    expect(remoteCmd).toContain("sudo -n -u 'cindy'");
    expect(remoteCmd).toContain('nice -n 19 ionice -c 3');
    expect(remoteCmd).toContain("sh -c 'bash -s'");
    if (BASH_BIN) {
      const syntax = spawnSync(BASH_BIN, ['-n', '-c', remoteCmd], { encoding: 'utf8' });
      expect(syntax.status, syntax.stderr).toBe(0);
    }
  });

  it('returns busy-skipped cleanly when /tmp/cloud-pr-test.lock is held', () => {
    const res = runCloudTmpReclaim({
      runner: () => ({ status: 0, stdout: '{"status":"busy-skipped","freeBytes":20000000000,"removed":[],"kept":[]}\n', stderr: '' }),
    });
    expect(res).toMatchObject({ ok: true, status: 'busy-skipped', removed: [] });
  });

  it('falls back to sshHostAlt when primary sshHost fails DNS resolution', () => {
    const calls = [];
    const runner = vi.fn((cmd, args) => {
      const host = args[args.length - 3];
      calls.push(host);
      if (host === 'primary-down') {
        return { status: 255, stdout: '', stderr: 'ssh: Could not resolve hostname primary-down: nodename nor servname provided' };
      }
      return { status: 0, stdout: '{"status":"ok","freeBytes":15000000000,"removed":["/tmp/cindy-test-1"],"kept":[]}\n', stderr: '' };
    });
    const res = runCloudTmpReclaim({
      sshHost: 'primary-down',
      sshHostAlt: 'alt-cloud',
      runner,
    });
    expect(calls).toEqual(['primary-down', 'alt-cloud']);
    expect(res).toMatchObject({ ok: true, host: 'alt-cloud', status: 'ok', removed: ['/tmp/cindy-test-1'] });
  });

  it('fails closed when ssh fails with non-DNS error without trying sshHostAlt', () => {
    const runner = vi.fn(() => ({ status: 255, stdout: '', stderr: 'Connection timed out' }));
    const res = runCloudTmpReclaim({
      sshHost: 'praise-cloud',
      sshHostAlt: 'praise-cloud-alt',
      runner,
    });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
    expect(res.status).toBe('error');
  });
});
