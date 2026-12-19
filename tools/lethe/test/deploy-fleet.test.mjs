// 离线测试：验证 scripts/deploy-fleet.sh 的语法、参数解析与 --dry-run 输出，不连任何远端主机。
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findRealBin, prependPath } from './helpers/cross-platform.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'deploy-fleet.sh');
const BASH = findRealBin('bash');
const HAS_BASH = spawnSync(BASH, ['--version'], { encoding: 'utf8' }).status === 0;

let trapDir;

function writePosixFailTrap(dir, name) {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\necho "UNEXPECTED_CALL:${name} $*" >&2\nexit 99\n`);
  if (process.platform !== 'win32') chmodSync(p, 0o755);
}

function runDeploy(args = []) {
  // 在 PATH 前置 ssh/scp/git/zsh 失败桩，确保 --dry-run / --help / 报错路径绝不会触网或改动仓库。
  const env = { ...process.env, PATH: prependPath(trapDir, process.env.PATH) };
  return spawnSync(BASH, [SCRIPT, ...args], { encoding: 'utf8', env });
}

beforeAll(() => {
  trapDir = mkdtempSync(join(tmpdir(), 'lethe-deploy-fleet-test-'));
  mkdirSync(trapDir, { recursive: true });
  for (const bin of ['ssh', 'scp', 'git', 'zsh', 'node']) {
    writePosixFailTrap(trapDir, bin);
  }
});

afterAll(() => {
  rmSync(trapDir, { recursive: true, force: true });
});

describe.runIf(HAS_BASH)('scripts/deploy-fleet.sh (offline args & dry-run)', () => {
  it('passes bash -n syntax check and contains no force-push or git reset', () => {
    const check = spawnSync(BASH, ['-n', SCRIPT], { encoding: 'utf8' });
    expect(check.status, check.stderr).toBe(0);

    const src = readFileSync(SCRIPT, 'utf8');
    expect(src).not.toMatch(/git\s+reset\b/);
    expect(src).not.toMatch(/git\s+push\b.*--force|git\s+push\b.*\s-f\b/);
  });

  it('prints usage and exits 0 on --help and -h', () => {
    for (const flag of ['--help', '-h']) {
      const res = runDeploy([flag]);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('--dry-run');
      expect(res.stdout).toContain('--cloud');
      expect(res.stdout).toContain('--only');
      expect(res.stderr).toBe('');
    }
  });

  it('rejects unknown flags, positional args, and invalid --only values with exit code 2', () => {
    const badCases = [
      ['--unknown-flag'],
      ['unexpected-positional'],
      ['--only'],
      ['--only', ''],
      ['--only='],
      ['--only', 'not-a-host'],
      ['--only', 'm1-max,'],
      ['--only', ',m1-max'],
      ['--only', 'm1-max,,m2-air'],
    ];

    for (const args of badCases) {
      const res = runDeploy(args);
      expect(res.status, `args=${JSON.stringify(args)} stdout=${res.stdout}`).toBe(2);
      expect(res.stderr).toContain('deploy-fleet:');
      expect(res.stderr).not.toContain('UNEXPECTED_CALL:');
    }
  });

  it('prints dry-run commands for all 5 machines without invoking ssh/scp/git/zsh', () => {
    for (const flag of ['--dry-run', '-n']) {
      const res = runDeploy([flag]);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe('');

      const out = res.stdout;
      for (const host of ['m3max', 'm1-max', 'm2-air', 'm4-pro', 'praise-playstation']) {
        expect(out).toContain(`[dry-run] ${host}`);
      }

      // Mac：本机 m3max + 3 台 SSH，均在工作台仓主检出用 zsh -l -s 做 fetch && merge --ff-only
      expect(out).toContain("~/AI-Agent/Claude/projects/'Project ClaudeHome'");
      expect(out).toContain('zsh -l -s');
      expect(out).toContain('git fetch origin && git merge --ff-only origin/main');

      // Windows：bundle -> scp -> PowerShell 用 ; 串联 fetch / merge --ff-only / rev-parse HEAD / Remove-Item
      expect(out).toContain('D:/Users/praise/AI-Agent/Claude/projects/Project ClaudeHome');
      expect(out).toContain('bundle create <tmp>.bundle <PC_HEAD>..main');
      expect(out).toContain('praise-playstation:D:/Users/praise/_tmp/lethe-sync/');

      const psStepLine = out.split(/\r?\n/).find((line) => line.includes('git merge --ff-only FETCH_HEAD'));
      expect(psStepLine, 'expected PowerShell merge step line in dry-run output').toBeTruthy();
      expect(psStepLine).toContain("git fetch 'D:/Users/praise/_tmp/lethe-sync/lethe-sync.bundle' main;");
      expect(psStepLine).toContain('git merge --ff-only FETCH_HEAD;');
      expect(psStepLine).toContain('git rev-parse HEAD;');
      expect(psStepLine).toContain("Remove-Item -Force 'D:/Users/praise/_tmp/lethe-sync/lethe-sync.bundle'");
      expect(psStepLine).not.toContain('&&');

      // 汇总表
      expect(out).toContain('=== deploy-fleet 汇总 ===');
    }
  });

  it('filters machines cleanly with --only, deduplicates, and always preserves canonical ALL_HOSTS order', () => {
    const res = runDeploy(['--dry-run', '--only=m2-air,praise-playstation,m2-air']);
    expect(res.status, res.stderr).toBe(0);

    const out = res.stdout;
    expect(out).toContain('[dry-run] m2-air:');
    expect(out).toContain('[dry-run] praise-playstation');
    expect(out).not.toContain('[dry-run] m3max:');
    expect(out).not.toContain('[dry-run] m1-max:');
    expect(out).not.toContain('[dry-run] m4-pro:');
    expect(out.match(/\[dry-run\] m2-air:/g)?.length).toBe(1);

    // 未选 m4-pro 而选了 praise-playstation 时，预演应包含核验本机 main 与 origin/main 一致的步骤
    expect(out).toContain('[dry-run] praise-playstation (0/4 verify local main matches origin/main):');
    expect(out).toContain('rev-parse origin/main');

    // --only praise-playstation,m4-pro 时 m4-pro 必须恒先于 praise-playstation
    const winFirst = runDeploy(['--dry-run', '--only', 'praise-playstation,m4-pro']);
    expect(winFirst.status, winFirst.stderr).toBe(0);
    const m4Pos = winFirst.stdout.indexOf('[dry-run] m4-pro:');
    const winPos = winFirst.stdout.indexOf('[dry-run] praise-playstation (1/4');
    expect(m4Pos).toBeGreaterThanOrEqual(0);
    expect(winPos).toBeGreaterThan(m4Pos);
    expect(winFirst.stdout).not.toContain('(0/4 verify local main matches origin/main)');

    // 逆序传入全部 5 台机器，仍按 ALL_HOSTS 规范顺序执行
    const reversedAll = runDeploy(['--dry-run', '--only', 'praise-playstation,m3max,m2-air,m1-max,m4-pro']);
    expect(reversedAll.status, reversedAll.stderr).toBe(0);
    const markers = [
      '[dry-run] m4-pro:',
      '[dry-run] m1-max:',
      '[dry-run] m2-air:',
      '[dry-run] m3max:',
      '[dry-run] praise-playstation (1/4',
    ];
    const positions = markers.map((m) => reversedAll.stdout.indexOf(m));
    for (let i = 0; i < positions.length; i += 1) {
      expect(positions[i], `missing marker ${markers[i]}`).toBeGreaterThanOrEqual(0);
      if (i > 0) expect(positions[i]).toBeGreaterThan(positions[i - 1]);
    }
  });

  it('rejects cloud hosts in --only with exit code 2 when --cloud is not set', () => {
    for (const args of [
      ['--dry-run', '--only', 'sg-google'],
      ['--dry-run', '--only=bwh-la,m4-pro'],
    ]) {
      const res = runDeploy(args);
      expect(res.status, `args=${JSON.stringify(args)} stdout=${res.stdout}`).toBe(2);
      expect(res.stderr).toContain('deploy-fleet:');
      expect(res.stderr).not.toContain('UNEXPECTED_CALL:');
    }
  });

  it('prints dry-run commands for all 5 workstations plus 4 cloud hosts on --cloud --dry-run without calling node/ssh', () => {
    const res = runDeploy(['--cloud', '--dry-run']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toBe('');

    const out = res.stdout;
    for (const host of ['m4-pro', 'm1-max', 'm2-air', 'm3max', 'praise-playstation']) {
      expect(out).toContain(`[dry-run] ${host}`);
    }
    expect(out).toContain('[dry-run] cloud: node ');
    expect(out).toContain('thin-agent-sync.mjs');
    expect(out).toContain('fleet-sweeper.config.json');
    expect(out).toContain('--dry-run');
    for (const cloudHost of ['sg-google', 'sg-cindy', 'us-google', 'bwh-la']) {
      expect(out).toContain(`[dry-run] ${cloudHost}: thin-agent-sync`);
    }
    expect(out).toContain('=== deploy-fleet 汇总 ===');
    for (const host of ['m4-pro', 'praise-playstation', 'sg-google', 'sg-cindy', 'us-google', 'bwh-la']) {
      expect(out).toMatch(new RegExp(`^${host}\\s+DRY-RUN\\b`, 'm'));
    }
  });

  it('supports --cloud --only with cloud-only or mixed workstation+cloud hosts in canonical order', () => {
    const cloudOnly = runDeploy(['--cloud', '--only', 'bwh-la,sg-google,bwh-la', '--dry-run']);
    expect(cloudOnly.status, cloudOnly.stderr).toBe(0);
    expect(cloudOnly.stderr).toBe('');

    const out = cloudOnly.stdout;
    expect(out).not.toContain('[dry-run] m4-pro:');
    expect(out).not.toContain('[dry-run] praise-playstation');
    expect(out).toContain('[dry-run] cloud: node ');
    expect(out).toContain('--only sg-google,bwh-la --dry-run');
    expect(out).toContain('[dry-run] sg-google: thin-agent-sync');
    expect(out).toContain('[dry-run] bwh-la: thin-agent-sync');
    expect(out).not.toContain('[dry-run] sg-cindy:');
    expect(out).not.toContain('[dry-run] us-google:');
    expect(out.indexOf('[dry-run] sg-google:')).toBeLessThan(out.indexOf('[dry-run] bwh-la:'));

    const mixed = runDeploy(['--cloud', '--only', 'bwh-la,m4-pro,sg-google', '--dry-run']);
    expect(mixed.status, mixed.stderr).toBe(0);
    expect(mixed.stderr).toBe('');
    expect(mixed.stdout).toContain('[dry-run] m4-pro:');
    expect(mixed.stdout).toContain('--only sg-google,bwh-la --dry-run');
    expect(mixed.stdout).toContain('[dry-run] sg-google: thin-agent-sync');
    expect(mixed.stdout).toContain('[dry-run] bwh-la: thin-agent-sync');
    expect(mixed.stdout).not.toContain('[dry-run] m1-max:');
  });

  it('normalizes THIN_SYNC UP_TO_DATE and DRY_RUN to exit 0 and sets exit 1 on cloud ERROR', () => {
    const stubDir = mkdtempSync(join(tmpdir(), 'lethe-deploy-cloud-stub-'));
    try {
      const nodeStub = join(stubDir, 'node');
      writeFileSync(
        nodeStub,
        [
          '#!/bin/sh',
          'printf "%s\\n" "THIN_SYNC|sg-google|UP_TO_DATE|abcdef12|already-current"',
          'printf "%s\\n" "THIN_SYNC|sg-cindy|DRY_RUN|abcdef12|dry-run"',
          'printf "%s\\n" "THIN_SYNC|bwh-la|SYNCED|12345678|updated"',
          'exit 0',
          '',
        ].join('\n'),
      );
      if (process.platform !== 'win32') chmodSync(nodeStub, 0o755);

      const env = { ...process.env, PATH: prependPath(stubDir, prependPath(trapDir, process.env.PATH)) };
      const okRes = spawnSync(BASH, [SCRIPT, '--cloud', '--only', 'sg-google,sg-cindy,bwh-la'], { encoding: 'utf8', env });
      expect(okRes.status, `${okRes.stdout}\n${okRes.stderr}`).toBe(0);
      expect(okRes.stderr).toBe('');
      expect(okRes.stdout).toContain('=== deploy-fleet 汇总 ===');
      expect(okRes.stdout).toMatch(/^sg-google\s+UP-TO-DATE\s+HEAD=abcdef12\b/m);
      expect(okRes.stdout).toMatch(/^sg-cindy\s+DRY-RUN\s+HEAD=abcdef12\b/m);
      expect(okRes.stdout).toMatch(/^bwh-la\s+SYNCED\s+HEAD=12345678\b/m);

      // Failure path: cloud ERROR must set exit code 1
      writeFileSync(
        nodeStub,
        [
          '#!/bin/sh',
          'printf "%s\\n" "THIN_SYNC|sg-google|UP_TO_DATE|abcdef12|already-current"',
          'printf "%s\\n" "THIN_SYNC|bwh-la|ERROR|-|ssh-failed"',
          'exit 1',
          '',
        ].join('\n'),
      );
      if (process.platform !== 'win32') chmodSync(nodeStub, 0o755);

      const errRes = spawnSync(BASH, [SCRIPT, '--cloud', '--only', 'sg-google,bwh-la'], { encoding: 'utf8', env });
      expect(errRes.status, `${errRes.stdout}\n${errRes.stderr}`).toBe(1);
      expect(errRes.stdout).toMatch(/^sg-google\s+UP-TO-DATE\s+HEAD=abcdef12\b/m);
      expect(errRes.stdout).toMatch(/^bwh-la\s+ERROR\s+HEAD=-\s+\(ssh-failed\)/m);
    } finally {
      rmSync(stubDir, { recursive: true, force: true });
    }
  });
});
