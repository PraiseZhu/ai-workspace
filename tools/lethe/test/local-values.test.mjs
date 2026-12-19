// 本机配置（~/.config/ai-workspace/local-values.json）缺文件或缺键时，扫地僧各入口必须报错退出，
// 不按空配置去清理；配置齐全时，仓里配置的 <device-id:设备别名> 占位换成本机真实编号。
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadFleetConfig } from '../scripts/fleet-sweeper.mjs';
import { remoteIdentity } from '../scripts/cleanup-provider.mjs';
import { companyGitHost, readLocalValues, resolveDeviceIds } from '../scripts/lib/local-values.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./helpers/local-values.fixture.json', import.meta.url));
const temps = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'lethe-local-values-')); temps.push(d); return d; };
const withEnv = (path) => ({ env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: path } });

afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('本机配置读取', () => {
  it('缺文件、坏 JSON、缺键都抛错，不返回空配置', () => {
    const dir = tempDir();
    const missing = join(dir, 'missing.json');
    expect(() => readLocalValues(withEnv(missing))).toThrow(/缺本机配置/);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{not json');
    expect(() => readLocalValues(withEnv(bad))).toThrow(/不是合法 JSON/);
    const partial = join(dir, 'partial.json');
    writeFileSync(partial, JSON.stringify({ device_ids: { 'm4-pro': 'f'.repeat(64) } }));
    expect(() => companyGitHost(withEnv(partial))).toThrow(/缺 internal_hosts\.company_git_host/);
    expect(() => resolveDeviceIds([{ id: 'm1-max', cindyDeviceId: '<device-id:m1-max>' }], withEnv(partial))).toThrow(/缺 device_ids\.m1-max/);
    expect(resolveDeviceIds([{ id: 'm4-pro', cindyDeviceId: '<device-id:m4-pro>' }], withEnv(partial))).toEqual([{ id: 'm4-pro', cindyDeviceId: 'f'.repeat(64) }]);
  });

  it('仓里配置只放占位；按本机配置换成真实编号，缺配置时读配置直接报错', () => {
    const repoConfig = JSON.parse(readFileSync(join(ROOT, 'config', 'fleet-sweeper.config.json'), 'utf8'));
    expect(repoConfig.workstations).toHaveLength(9);
    expect(repoConfig.excludedDevices).toEqual([]);
    const placeholderKeys = repoConfig.workstations.map((dev) => {
      const m = /^<device-id:([\w-]+)>$/.exec(String(dev.cindyDeviceId ?? ''));
      expect(m, `${dev.id} 必须使用 <device-id:...> 占位`).not.toBeNull();
      return m[1];
    });

    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    const loaded = loadFleetConfig();
    expect(loaded.workstations.map((d) => d.cindyDeviceId)).toEqual(placeholderKeys.map((key) => fixture.device_ids[key]));

    const bwh = repoConfig.workstations.find((d) => d.id === 'bwh-la');
    expect(bwh).toMatchObject({
      lowPriority: true,
      serviceUser: 'cindy',
      minFreeGb: 20,
      maxRecoveryGb: 3,
      recoveryRetentionDays: 7,
      cliReclaimMode: 'reclaim',
      tmpReclaim: true,
    });

    const saved = process.env.AI_WORKSPACE_LOCAL_VALUES;
    try {
      process.env.AI_WORKSPACE_LOCAL_VALUES = join(tempDir(), 'missing.json');
      expect(() => loadFleetConfig()).toThrow(/缺本机配置/);
    } finally {
      process.env.AI_WORKSPACE_LOCAL_VALUES = saved;
    }
  });

  it('公司 Git 远端按本机配置的域名判成 gitlab', () => {
    expect(remoteIdentity('https://git.example.invalid/group/repo.git')).toMatchObject({ provider: 'gitlab' });
    expect(remoteIdentity('https://code.example.invalid/group/repo.git')).toMatchObject({ provider: 'unknown' });
  });
});

describe('入口缺本机配置时报错退出', () => {
  // 中枢、各机代理、本机收尾三个入口：本机配置缺失时都在动手前以非零退出。
  it.each([
    ['fleet-sweeper.mjs', () => ['status']],
    ['lethe-agent.mjs', ({ scanRoot }) => ['inventory', '--ai-agent', scanRoot, '--no-fetch']],
    ['merged-cleanup.mjs', ({ cleanupConfig }) => ['preview', '--config', cleanupConfig]],
  ])('%s', (script, argsFor) => {
    const dir = tempDir();
    const scanRoot = join(dir, 'scan');
    mkdirSync(scanRoot);
    const cleanupConfig = join(dir, 'merged-cleanup.json');
    writeFileSync(cleanupConfig, JSON.stringify({
      version: 2, testMode: true, scanRoots: [scanRoot], scanDepth: 2,
      statePath: join(dir, 'state', 'state.json'), recoveryRoot: join(dir, 'recovery'),
      maxRecoveryBytes: 1024, maxActions: 1, maxRunMs: 60_000,
    }));
    const res = spawnSync(process.execPath, [join('scripts', script), ...argsFor({ scanRoot, cleanupConfig })], {
      cwd: ROOT, encoding: 'utf8', timeout: 60_000, ...withEnv(join(dir, 'missing.json')),
    });
    expect(res.status, `${script} 应以非零退出\n${res.stdout}`).not.toBe(0);
    expect(res.stderr).toContain('缺本机配置');
  });
});
