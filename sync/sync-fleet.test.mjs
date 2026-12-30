// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// Fixture repos in this file commit with plain `git`; keep those commits independent of the machine's global git
// config. M3 MAX sets commit.gpgsign=true, and a signed commit waits on gpg's passphrase prompt until the test times
// out. Every git child process here inherits process.env, so one GIT_CONFIG_* entry covers all of them.
const gitConfigIndex = Number(process.env.GIT_CONFIG_COUNT || 0);
process.env[`GIT_CONFIG_KEY_${gitConfigIndex}`] = 'commit.gpgsign';
process.env[`GIT_CONFIG_VALUE_${gitConfigIndex}`] = 'false';
process.env.GIT_CONFIG_COUNT = String(gitConfigIndex + 1);

import {
  FLEET_DEVICES,
  GATEWAY_DEVICES,
  MODEL_GROUPS_ONLY_DEVICES,
  WINDOWS_BUNDLE_REPOS,
  windowsBundleOriginUrl,
  windowsBundleRefs,
  WORKSPACE_DOC_SUBDIRS,
  MAX_WORKSPACE_FILE_BYTES,
  MAC_GIT_SCAN_TIMEOUT_MS,
  MANIFEST_SCAN_TIMEOUT_MS,
  WINDOWS_SCP_TIMEOUT_MS,
  acquireSingleInstanceLock,
  buildCindyCloudDenySyncScript,
  applySyncDelta,
  buildNodeApplyDeltaSource,
  buildNodeScanSource,
  buildRemoteApplyDeltaCommand,
  collectGitScanAlerts,
  buildGatewayFinalizeScript,
  buildGatewayRepoProbeScript,
  buildGatewayRepoSyncScript,
  createGatewayBundle,
  transferGatewayBundle,
  decideGatewayRepoAction,
  describeScanFailure,
  formatBriefingSummary,
  formatSelfcheckLine,
  harnessReportEntry,
  buildSelfcheckScript,
  buildMacGuiSelfcheckScript,
  SELFCHECK_NOGUI_RC,
  evaluateDeviceSelfcheck,
  loadSelfcheckJudges,
  parseSelfcheckOutput,
  runSelfcheckOnly,
  summarizeFleetSelfcheck,
  isIgnoredRelPath,
  parseCliArgs,
  planGatewayFinalize,
  probeTimeoutMsFor,
  sshConnectTimeoutFor,
  readGatewayAncestry,
  classifyModelGroupsOnlyFailure,
  DEFERRED_MODEL_GROUPS_DEVICES,
  syncAllModelGroupsOnlyAsync,
  reconcileScope,
  runFleetSync,
  runHarnessApplyOnDeviceAsync,
  shQuote,
  singleWriterFor,
  toRunnerReport,
  GATEWAY_REPOS,
  LOCAL_VALUES_MASTER_DEVICE,
  MAC_GIT_SCAN_SCRIPT,
  buildLocalValuesApplySource,
  buildWindowsBundleApplyCommand,
  buildWindowsPublicCloneCommand,
  buildIrisInspectionScript,
  evaluateFleetIrisVersions,
  inspectIrisDistribution,
  IRIS_REPO_REL,
  WINDOWS_BRANCH_SKIPPED,
  WINDOWS_CLONE_TARGET_EXISTS,
  distributeLocalValuesAsync,
  distributeLocalValuesToDeviceAsync,
  mergeLocalValues,
  readLocalValuesMaster,
  sanitizeLocalValues,
  skillsAlerts,
  skillsReportEntry,
  modelGroupsAlerts,
} from './sync-fleet.mjs';
import { applyHarnessLive, mergeCodexConfigToml, renderClaudeSettings } from './apply-harness-live.mjs';
import { applyModelGroups, loadRoutesSpec, selectRoutesForDevice, validateRoutesSpec } from './apply-model-groups.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

test('device roster contains exact 5 workstations and strictly excludes Linux gateway', () => {
  const ids = FLEET_DEVICES.map((d) => d.id);
  assert.deepEqual(ids, ['m1-max', 'm2-air', 'm4-pro', 'm3max', 'praise-playstation']);
  for (const dev of FLEET_DEVICES) {
    assert.notEqual(dev.os, 'linux');
    assert.equal(/bwh|vps/i.test(dev.id + (dev.sshHost || '')), false);
  }
});

test('isIgnoredRelPath blocks secrets, git internals, caches, Syncthing leftovers, and Obsidian workspace UI state', () => {
  assert.equal(isIgnoredRelPath('.git/config'), true);
  assert.equal(isIgnoredRelPath('Codex/node_modules/pkg/index.js'), true);
  assert.equal(isIgnoredRelPath('Claude/.env.local'), true);
  assert.equal(isIgnoredRelPath('Claude/credentials.json'), true);
  assert.equal(isIgnoredRelPath('notes/foo.sync-conflict-20261114-ABC.md'), true);
  assert.equal(isIgnoredRelPath('.stignore'), true);
  assert.equal(isIgnoredRelPath('.obsidian/workspace.json'), true);
  assert.equal(isIgnoredRelPath('.obsidian/workspace-mobile.json'), true);
  assert.equal(isIgnoredRelPath('Codex/history/codex-sessions/2026-09.jsonl'), true);
  assert.equal(isIgnoredRelPath('Codex/reviews/2026-09-10-windows-generation-fx-evidence/demo.png'), true);
  assert.equal(isIgnoredRelPath('Codex/reviews/dump.mp4'), true);

  assert.equal(isIgnoredRelPath('.obsidian/app.json'), false);
  assert.equal(isIgnoredRelPath('Codex/plans/2026-11-22-sync.md'), false);
  assert.equal(isIgnoredRelPath('Codex/history/handoffs/2026-11-26-1200-phase-handoff.md'), false);
  assert.equal(isIgnoredRelPath('Praise Space/daily-note.md'), false);
});

test('SHA-256 deduplication and single-device edit propagate cleanly with zero false conflicts', () => {
  const baseEntry = { sha256: 'sha-v1', mtimeMs: 1000, size: 10 };
  const editedEntry = { sha256: 'sha-v2', mtimeMs: 2000, size: 14 };

  const baselines = {
    'm1-max': { 'Codex/plans/a.md': baseEntry },
    'm2-air': { 'Codex/plans/a.md': baseEntry },
    'm4-pro': { 'Codex/plans/a.md': baseEntry },
  };
  const manifests = {
    'm1-max': { 'Codex/plans/a.md': baseEntry },
    'm2-air': { 'Codex/plans/a.md': editedEntry }, // Edited on Air
    'm4-pro': { 'Codex/plans/a.md': baseEntry },
  };

  const res = reconcileScope({
    onlineIds: ['m1-max', 'm2-air', 'm4-pro'],
    manifests,
    baselines,
    tombstones: {},
    nowMs: 3000,
  });

  assert.equal(res.conflicts.length, 0);
  assert.equal(res.canonical['Codex/plans/a.md'].sha256, 'sha-v2');
  assert.equal(res.canonical['Codex/plans/a.md'].sourceDevice, 'm2-air');
  assert.equal(res.actions['m1-max'].toReceive.length, 1);
  assert.equal(res.actions['m4-pro'].toReceive.length, 1);
  assert.equal(res.actions['m2-air'].toReceive.length, 0);
});

test('concurrent divergent edits pick newest mtime (tie-broken by priority) and record lossless conflict', () => {
  const base = { sha256: 'sha-v1', mtimeMs: 1000, size: 10 };
  const baselines = {
    'm1-max': { 'note.md': base },
    'm2-air': { 'note.md': base },
  };
  const manifests = {
    'm1-max': { 'note.md': { sha256: 'sha-pro', mtimeMs: 5000, size: 12 } },
    'm2-air': { 'note.md': { sha256: 'sha-air', mtimeMs: 5000, size: 15 } }, // exact same mtime -> m1-max wins by priority
  };

  const res = reconcileScope({
    onlineIds: ['m1-max', 'm2-air'],
    manifests,
    baselines,
    tombstones: {},
    nowMs: 6000,
  });

  assert.equal(res.canonical['note.md'].sha256, 'sha-pro');
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].winnerDevice, 'm1-max');
  assert.equal(res.conflicts[0].losers[0].device, 'm2-air');
  assert.equal(res.actions['m2-air'].toReceive[0].sha256, 'sha-pro');
});

test('180-day tombstone deletes unmodified copies and prevents offline device resurrection, while modify beats delete', () => {
  const base = { sha256: 'sha-old', mtimeMs: 1000, size: 20 };

  // Round 1: m1-max deletes old.md while m4-pro still has unmodified old.md
  const r1 = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro'],
    baselines: {
      'm1-max': { 'old.md': base, 'edited.md': base },
      'm4-pro': { 'old.md': base, 'edited.md': base },
    },
    manifests: {
      'm1-max': {}, // deleted both on m1-max
      'm4-pro': {
        'old.md': base, // unmodified -> should be deleted
        'edited.md': { sha256: 'sha-new', mtimeMs: 2500, size: 30 }, // modified -> modify beats delete!
      },
    },
    tombstones: {},
    nowMs: 3000,
  });

  assert.equal(Boolean(r1.canonical['old.md']), false);
  assert.deepEqual(r1.actions['m4-pro'].toDelete, ['old.md']);
  assert.ok(r1.nextTombstones['old.md']);
  assert.equal(r1.canonical['edited.md'].sha256, 'sha-new');
  assert.equal(r1.actions['m1-max'].toReceive[0].relPath, 'edited.md');

  // Round 2: previously offline m3max wakes up carrying stale old.md -> tombstone prevents resurrection!
  const r2 = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro', 'm3max'],
    baselines: {
      'm1-max': {},
      'm4-pro': {},
      'm3max': {}, // even without baseline, matching tombstone sha256/mtime is blocked
    },
    manifests: {
      'm1-max': {},
      'm4-pro': {},
      'm3max': { 'old.md': base },
    },
    tombstones: r1.nextTombstones,
    nowMs: 4000,
  });

  assert.equal(Boolean(r2.canonical['old.md']), false);
  assert.deepEqual(r2.actions['m3max'].toDelete, ['old.md']);
});

test('mass-delete safety gate blocks accidental wipe >15% & >10 files', () => {
  const baseFiles = {};
  for (let i = 1; i <= 20; i += 1) {
    baseFiles[`doc-${i}.md`] = { sha256: `s-${i}`, mtimeMs: 1000, size: 5 };
  }
  const res = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro'],
    baselines: { 'm1-max': baseFiles, 'm4-pro': baseFiles },
    manifests: {
      'm1-max': {}, // wiped all 20 files!
      'm4-pro': baseFiles,
    },
    tombstones: {},
    nowMs: 2000,
  });

  assert.deepEqual(res.massDeleteBlocked, ['m1-max']);
  assert.equal(res.alerts.length, 1);
  assert.equal(Object.keys(res.canonical).length, 20);
  assert.equal(res.actions['m4-pro'].toDelete.length, 0);
});

test('single-instance lock blocks a live sync process even after 15 minutes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'sync-fleet.mjs');
  writeFileSync(script, 'process.stdout.write("ready"); process.stdin.resume();');
  const holder = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(holder, 'close');
  t.after(async () => {
    holder.stdin.end();
    await closed;
  });
  await once(holder.stdout, 'data');
  const lockPath = join(dir, 'sync.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: holder.pid, startedAtMs: 10_000 }));
  assert.equal(acquireSingleInstanceLock(lockPath, 12_000).holderPid, holder.pid);
  assert.equal(acquireSingleInstanceLock(lockPath, 10_000 + 20 * 60 * 1000).acquired, false);
});

test('fleet reports recovery of dead, reused, empty and corrupt single-instance locks', async (t) => {
  const finishedPid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
  for (const [name, payload, reason] of [
    ['dead PID', JSON.stringify({ pid: finishedPid, startedAtMs: Date.now() }), 'dead-process'],
    ['reused PID', JSON.stringify({ pid: process.ppid, startedAtMs: Date.now() }), 'reused-pid'],
    ['reused PID with old process start', JSON.stringify({
      pid: process.pid, startedAtMs: Date.now(), processStart: 'old process',
    }), 'reused-pid'],
    ['empty file', '', 'invalid-lock'],
    ['malformed JSON', '{"pid":', 'invalid-lock'],
    ['invalid lock record', '{"pid":0,"startedAtMs":1}', 'invalid-lock'],
  ]) {
    await t.test(name, async (subtest) => {
      const stateDir = mkdtempSync(join(tmpdir(), 'fleet-lock-'));
      subtest.after(() => rmSync(stateDir, { recursive: true, force: true }));
      const lockPath = join(stateDir, 'sync.lock');
      writeFileSync(lockPath, payload);

      const report = await runFleetSync({ stateDir, devices: [], skipGateways: true, skipObsidian: true });
      assert.equal(report.status, 'OK');
      assert.equal(existsSync(lockPath), false);
      assert.deepEqual(report.notices, ['回收了旧锁（' + reason + '）']);
      assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'last_sync_report.json'), 'utf8')).notices, report.notices);
    });
  }
});

test('single-instance lock inspects a reused PID after EPERM', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-lock-permission-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const holder = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); process.stdin.resume();'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(holder, 'close');
  t.after(async () => {
    holder.stdin.end();
    await closed;
  });
  await once(holder.stdout, 'data');
  const signalProcess = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === holder.pid && signal === 0) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
    return signalProcess(pid, signal);
  });
  const lockPath = join(dir, 'sync.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: holder.pid, startedAtMs: Date.now() }));
  const lock = acquireSingleInstanceLock(lockPath);
  assert.equal(lock.acquired, true);
  assert.equal(lock.reclaimed, 'reused-pid');
  lock.release();
});

test('single-instance lock remains held across process time zones', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-lock-tz-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = join(dir, 'sync.lock');
  const moduleUrl = new URL('./sync-fleet.mjs', import.meta.url).href;
  const acquire = [
    'import { acquireSingleInstanceLock } from ' + JSON.stringify(moduleUrl) + ';',
    'const lock = acquireSingleInstanceLock(process.argv[1]);',
  ].join('\n');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', acquire + '\n' +
    'process.stdout.write(String(lock.acquired)); process.stdin.resume(); process.stdin.once("end", lock.release);', lockPath], {
    env: { ...process.env, TZ: 'Pacific/Honolulu' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(holder, 'close');
  t.after(async () => {
    holder.stdin.end();
    await closed;
  });
  const [ready] = await once(holder.stdout, 'data');
  assert.equal(String(ready), 'true');
  const challenger = execFileSync(process.execPath, ['--input-type=module', '-e', acquire + '\n' +
    'console.log(JSON.stringify(lock)); if (lock.acquired) lock.release();', lockPath], {
    env: { ...process.env, TZ: 'Asia/Tokyo' },
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(challenger).acquired, false);
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, holder.pid);
});

test('fleet check briefing alerts on a long-held lock and quietly skips a fresh lock', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-lock-alert-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const fixture = join(stateDir, 'sync-fleet.mjs');
  writeFileSync(fixture, 'process.stdout.write("ready"); process.stdin.resume();');
  const holder = spawn(process.execPath, [fixture], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(holder, 'close');
  t.after(async () => {
    holder.stdin.end();
    await closed;
  });
  await once(holder.stdout, 'data');
  const lockPath = join(stateDir, 'sync.lock');
  const check = () => spawnSync(process.execPath, [
    fileURLToPath(new URL('./sync-fleet.mjs', import.meta.url)),
    'check', '--briefing', '--skip-gateways', '--state-dir', stateDir,
  ], { encoding: 'utf8', timeout: 15_000 });
  writeFileSync(lockPath, JSON.stringify({ pid: holder.pid, startedAtMs: Date.now() - 60 * 60_000 }));
  const fresh = check();
  assert.equal(fresh.status, 2, fresh.stderr);
  assert.equal(fresh.stderr, '');
  const agedLock = JSON.stringify({ pid: holder.pid, startedAtMs: Date.now() - 3 * 60 * 60_000 });
  writeFileSync(lockPath, agedLock);
  const aged = check();
  assert.equal(aged.status, 0, aged.stderr);
  assert.match(aged.stdout, /^CINDY_PRECHECK_OK\s*$/);
  assert.match(aged.stderr, /status=ATTENTION/);
  assert.match(aged.stderr, new RegExp('同步锁被 PID ' + holder.pid + ' 占用 3\\.0 小时，可能卡死'));
  assert.equal(readFileSync(lockPath, 'utf8'), agedLock);
});

test('only one process acquires a corrupt lock when two rounds start together', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-lock-race-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = join(dir, 'sync.lock');
  writeFileSync(lockPath, '');
  const script = join(dir, 'sync-fleet.mjs');
  const moduleUrl = new URL('./sync-fleet.mjs', import.meta.url).href;
  writeFileSync(script, [
    'import { acquireSingleInstanceLock } from ' + JSON.stringify(moduleUrl) + ';',
    'process.stdin.once("data", () => {',
    '  const lock = acquireSingleInstanceLock(process.argv[2]);',
    '  process.stdout.write(lock.acquired ? "acquired" : "blocked");',
    '  if (lock.acquired) process.stdin.once("end", lock.release);',
    '});',
  ].join('\n'));
  const children = Array.from({ length: 2 }, () =>
    spawn(process.execPath, [script, lockPath], { stdio: ['pipe', 'pipe', 'inherit'] }),
  );
  const closed = children.map((child) => once(child, 'close'));
  try {
    const results = children.map((child) => once(child.stdout, 'data').then(([data]) => String(data)));
    for (const child of children) child.stdin.write('start');
    assert.deepEqual((await Promise.all(results)).sort(), ['acquired', 'blocked']);
  } finally {
    for (const child of children) child.stdin.end();
    await Promise.all(closed);
  }
  assert.equal(existsSync(lockPath), false);
});

test('all Mac fleet shell steps send the PATH prefix, including the Node delta apply', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-mac-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const devices = FLEET_DEVICES.filter((device) => ['m1-max', 'm3max'].includes(device.id));
  const base = { 'Codex/plans/deleted.md': { sha256: 'deleted-sha', size: 7, mtimeMs: 1000 } };
  const baselineDir = join(stateDir, 'baselines', 'workspace');
  mkdirSync(baselineDir, { recursive: true });
  for (const device of devices) writeFileSync(join(baselineDir, device.id + '.json'), JSON.stringify(base));
  const steps = [];
  const commands = [];
  const report = await runFleetSync({
    stateDir, devices, selfId: 'fixture', skipGateways: true, skipObsidian: true,
    execFile: async (command, args) => {
      if (command === 'scp') return { ok: true };
      assert.equal(command, 'ssh');
      const script = args.at(-1);
      const host = args.at(-2);
      commands.push(script);
      if (script.includes('__FLEET_SELFCHECK__')) {
        steps.push(host + ':selfcheck');
        return { ok: true, stdout: fakeSelfcheckStdout() };
      }
      if (script.endsWith('echo READY')) {
        steps.push(host + ':probe');
        return { ok: true, stdout: 'READY' };
      }
      if (script.includes('FLEET_GIT_APPLY=1;')) {
        steps.push(host + ':git-via-node');
        return { ok: true, stdout: '{"errors":[]}' };
      }
      if (script.includes('FLEET_IRIS_CHECK=1;')) {
        steps.push(host + ':iris-check');
        return healthyIrisProbe();
      }
      if (script.includes('apply-harness-live.mjs')) {
        steps.push(host + ':harness');
        return { ok: true, stdout: '{}' };
      }
      if (script.includes('check-workspace-roots.mjs') || script.includes('check-projects-compliance.sh') || script.includes('install-pre-commit-hooks.sh')) {
        return { ok: true, status: 0, stdout: 'OK\n', stderr: '' };
      }
      if (script.endsWith('| node')) {
        steps.push(host + ':manifest');
        return { ok: true, stdout: JSON.stringify(host === 'm3max' ? base : {}) };
      }
      assert.match(script, /node .*apply-.*\.cjs/);
      steps.push(host + ':delta');
      return { ok: true, stdout: '{"deleted":["Codex/plans/deleted.md"],"received":[],"skipped":[]}' };
    },
  });
  assert.equal(report.status, 'OK');
  assert.equal(report.workspaceDocs.deletedCount, 1);
  assert.deepEqual(steps.sort(), [
    'm1-max:git-via-node', 'm1-max:harness', 'm1-max:iris-check', 'm1-max:manifest', 'm1-max:probe', 'm1-max:selfcheck',
    'm3max:delta', 'm3max:git-via-node', 'm3max:harness', 'm3max:iris-check', 'm3max:manifest', 'm3max:probe', 'm3max:selfcheck',
  ]);
  for (const script of commands) {
    assert.match(script, /^export PATH="[^"]*\/opt\/homebrew\/bin:[^"]*\/usr\/local\/bin:[^"]*\$PATH";/);
  }
});

test('Windows SSH and SCP retry one connection failure and report the outcome', async (t) => {
  const windows = FLEET_DEVICES.find((device) => device.os === 'win32');
  const failures = [
    { ok: false, status: 255, stderr: 'ssh: connect to host example port 22: Operation timed out' },
    { ok: false, status: 255, stderr: 'Connection closed by 192.0.2.1 port 22' },
    { ok: false, status: 255, stderr: 'ssh: connect to host example port 22: Connection refused' },
  ];
  const scriptError = { ok: false, status: 1, stderr: 'Error: scan script timed out\nsecond line' };
  const transportErrors = [
    ['issue #78 timeout', 'Connection to 192.0.2.46 port 22 timed out'],
    ['banner timeout', 'Connection timed out during banner exchange'],
    ['key exchange reset', 'kex_exchange_identification: read: Connection reset by peer'],
    ['peer reset', 'Connection reset by 192.0.2.1 port 22'],
    ['remote host closed', 'Connection to 192.0.2.1 closed by remote host.'],
    ['lost connection', 'lost connection'],
    ['prefixed SCP error', '/usr/bin/scp: Connection closed'],
  ];
  const localTimeout = { ok: false, status: null, timedOut: true, stderr: '' };
  for (const transport of ['ssh', 'scp']) {
    const started = { ...failures[1], stdout: '__FLEET_WINDOWS_COMMAND_STARTED__\r\n' };
    const connectionFailures = transportErrors.map(([name, stderr]) => [
      name, { ok: false, status: transport === 'ssh' ? 255 : 1, stderr },
    ]);
    connectionFailures.push(['local timeout', localTimeout]);
    for (const [name, first, second, expectedAttempts, message] of [
      ['recovered', failures[0], null, 2, '重试 1 次后成功'],
      ['double timeout', failures[0], failures[0], 2, '连不上 praise-playstation'],
      ['closed then refused', failures[1], failures[2], 2, '连不上 praise-playstation'],
      ...(transport === 'ssh' ? [['closed after starting', started, null, 1, '连不上 praise-playstation']] : []),
      ...(transport === 'ssh' ? [
        ['local timeout after starting', { ...localTimeout, stdout: started.stdout }, null, 1, '脚本出错：timeout'],
        ['transport-like script output', { ...started, status: 1, stderr: transportErrors[0][1] }, null, 1, '脚本出错：'],
      ] : []),
      ...connectionFailures.map(([name, failure]) => [name, failure, failure, 2, '连不上 praise-playstation']),
      ['script failed', scriptError, null, 1, '脚本出错：Error: scan script timed out'],
    ]) {
      await t.test(transport + ': ' + name, async (subtest) => {
        const stateDir = mkdtempSync(join(tmpdir(), 'fleet-win-'));
        subtest.after(() => rmSync(stateDir, { recursive: true, force: true }));
        const waits = [];
        const attempts = [];
        const report = await runFleetSync({
          stateDir, devices: [windows], selfId: 'fixture', dryRun: true, skipGateways: true, skipObsidian: true,
          sleep: async (ms) => { waits.push(ms); },
          execFile: async (cmd, args, options) => {
            const probing = cmd === 'ssh' && options.input.endsWith('echo READY\n');
            if (cmd === 'ssh' && options.input.includes('FLEET_IRIS_CHECK=1;')) return healthyIrisProbe();
            const success = { ok: true, stdout: probing ? 'READY' : '{}' };
            if (cmd !== transport || (cmd === 'ssh' && !probing)) return success;
            attempts.push([cmd, args, options]);
            return attempts.length === 1 ? first : (second || success);
          },
        });
        assert.equal(attempts.length, expectedAttempts);
        assert.deepEqual(waits, expectedAttempts === 2 ? [10_000] : []);
        if (expectedAttempts === 2) assert.deepEqual(attempts[0], attempts[1]);
        const messages = [...report.alerts, ...report.notices].join('\n');
        assert.ok(messages.includes(/** @type {string} */ (message)), messages);
        assert.doesNotMatch(messages, /second line/);
        assert.equal(report.status, name === 'recovered' ? 'OK' : 'ATTENTION');
      });
    }
  }
});

test('renderClaudeSettings & mergeCodexConfigToml preserve local secrets/providers and adapt Windows/Mac paths', () => {
  const existingClaude = {
    model: 'claude-opus-4-8',
    apiKeyHelper: 'my-secret-helper',
    env: { ANTHROPIC_API_KEY: 'secret-never-touch' },
    permissions: { allow: ['Read'], deny: ['Read(**/.env)'] },
    hooks: {
      Stop: [{ matcher: '', hooks: [{ type: 'command', command: '~/.codeisland/codeisland-hook.sh' }] }],
    },
  };
  const sharedClaude = {
    effortLevel: 'xhigh',
    permissionsDenyShared: ['Read(**/.env)', 'Read({{HOME}}/.claude/.credentials.json)'],
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'node "{{CLAUDE_DIR}}/scripts/hooks/gh-body-guard.js"' }],
        },
        {
          platforms: ['darwin', 'linux'],
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'node "{{CLAUDE_DIR}}/scripts/hooks/zsh-pitfall-guard.js"' }],
        },
      ],
      Stop: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: 'node "{{CLAUDE_DIR}}/scripts/hooks/conclusion-first-gate.js"' }],
        },
      ],
    },
  };

  const winRendered = renderClaudeSettings(existingClaude, sharedClaude, {
    platform: 'win32',
    homeDir: 'C:\\Users\\Administrator',
    claudeDir: 'C:\\Users\\Administrator\\.claude',
    aiAgentDir: 'D:\\Users\\praise\\AI-Agent',
    hasTokenOptimizer: false,
  });

  assert.equal(winRendered.env.ANTHROPIC_API_KEY, 'secret-never-touch');
  assert.equal(winRendered.apiKeyHelper, 'my-secret-helper');
  assert.ok(winRendered.permissions.deny.includes('Read(C:/Users/Administrator/.claude/.credentials.json)'));
  // Windows excludes darwin-only zsh-pitfall-guard, keeps gh-body-guard with forward slashes, and preserves local codeisland hook
  assert.equal(winRendered.hooks.PreToolUse.length, 1);
  assert.match(winRendered.hooks.PreToolUse[0].hooks[0].command, /C:\/Users\/Administrator\/\.claude\/scripts\/hooks\/gh-body-guard\.js/);
  assert.equal(winRendered.hooks.Stop.length, 2);

  const existingToml = `model = "gpt-5.6-sol"\npersonality = "friendly"\n\n[model_providers.custom]\nbase_url = "http://127.0.0.1:3425/v1"\n`;
  const nextToml = mergeCodexConfigToml(existingToml, {
    topLevel: { personality: 'pragmatic', model_reasoning_effort: 'xhigh' },
    features: { hooks: true, memories: true },
  });
  assert.match(nextToml, /model = "gpt-5.6-sol"/);
  assert.match(nextToml, /personality = "pragmatic"/);
  assert.match(nextToml, /model_reasoning_effort = "xhigh"/);
  assert.match(nextToml, /\[model_providers\.custom\]/);
  assert.match(nextToml, /\[features\]\nhooks = true\nmemories = true/);
});

test('shared Codex config pins the top-level default model on every device shape', () => {
  const sharedSpec = JSON.parse(readFileSync(join(REPO_ROOT, 'codex', 'config.shared.json'), 'utf8'));
  const topLevelOf = (toml) => toml.split(/\n\[/)[0];

  // m1-max / m3max shape: model only inside a provider section, which Codex ignores as the default.
  const misplaced = mergeCodexConfigToml(
    `model_reasoning_effort = "xhigh"\n\n[model_providers.OpenAI]\nmodel_reasoning_effort = "xhigh"\nmodel = "gpt-5.6-sol"\n`,
    sharedSpec,
  );
  assert.match(topLevelOf(misplaced), /^model = "gpt-6\.2-sol"$/m);
  assert.match(misplaced, /\[model_providers\.OpenAI\]\nmodel_reasoning_effort = "xhigh"\nmodel = "gpt-5\.6-sol"/);

  // m2-air shape: an older model pinned at top level gets replaced, not duplicated.
  const stale = mergeCodexConfigToml(`model = "gpt-6.1-sol"\nmodel_reasoning_effort = "xhigh"\n`, sharedSpec);
  assert.equal(stale.match(/^model = /gm).length, 1);
  assert.match(stale, /^model = "gpt-6\.2-sol"$/m);
  assert.match(stale, /^model_reasoning_effort = "xhigh"$/m);
});

test('parseCliArgs supports --briefing and formatBriefingSummary renders concise 3-line telemetry', () => {
  const opts = parseCliArgs(['check', '--briefing', '--state-dir', '/tmp/s']);
  assert.equal(opts.mode, 'check');
  assert.equal(opts.briefing, true);
  assert.equal(opts.stateDir, '/tmp/s');

  const summary = formatBriefingSummary({
    status: 'OK',
    durationMs: 34_200,
    onlineDevices: ['m1-max', 'm2-air', 'm4-pro', 'm3max', 'praise-playstation'],
    offlineDevices: [],
    conflicts_count: 0,
    alerts: [],
    git: {
      'm4-pro': { ffUpdated: ['Project CINDY'], cleanUpToDate: 12, dirtySkipped: ['Project Torchlight Beacon'] },
    },
    workspaceDocs: { canonicalFiles: 10759, distributedCount: 2 },
    obsidian: { canonicalFiles: 10413, distributedCount: 1 },
  });
  assert.match(summary, /status=OK \| online=5\/5 \| duration=34\.2s/);
  assert.match(summary, /ffUpdated=1 \(m4-pro:Project CINDY\), cleanUpToDate=12, dirtySkipped=1/);
  assert.match(summary, /workspace=10759 \(\+2\), obsidian=10413 \(\+1\) \| conflicts=0 \| alerts=0/);
});

test('applyHarnessLive installs Antigravity rules and restricts skills to the Antigravity source', (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'harness-home-'));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  const fakeAiAgent = join(fakeHome, 'AI-Agent');

  // Pre-seed unmanaged custom GEMINI.md to verify lossless backup on first migration
  const preGeminiDir = join(fakeHome, '.gemini', 'config');
  writeFileSync(join(fakeHome, '.placeholder'), '');
  rmSync(join(fakeHome, '.placeholder'));
  const { mkdirSync } = require('node:fs');
  mkdirSync(preGeminiDir, { recursive: true });
  writeFileSync(join(preGeminiDir, 'GEMINI.md'), '# Custom local rule\ndo not lose me\n');

  const agyRulesSrc = join(REPO_ROOT, 'global-rules', 'antigravity-AGENTS.md');
  assert.ok(statSync(agyRulesSrc).size < 24_000, 'antigravity-AGENTS.md must stay strictly below 24,000 bytes');
  assert.doesNotMatch(readFileSync(agyRulesSrc, 'utf8'), /file:\/\/\/Users\/praise\//, 'must not hardcode macOS-only file:// URIs');
  assert.ok(existsSync(join(REPO_ROOT, 'global-rules', 'fleet-topology.md')));
  assert.ok(existsSync(join(REPO_ROOT, 'global-rules', 'testing-standard.md')));

  const res = applyHarnessLive({
    platform: 'darwin',
    homeDir: fakeHome,
    aiAgentDir: fakeAiAgent,
    repoRoot: REPO_ROOT,
    dryRun: false,
  });

  assert.equal(res.dryRun, false);
  const geminiAgents = join(fakeHome, '.gemini', 'config', 'AGENTS.md');
  const geminiPointer = join(fakeHome, '.gemini', 'config', 'GEMINI.md');
  assert.equal(existsSync(geminiAgents), true);
  assert.equal(existsSync(geminiPointer), true);
  assert.equal(existsSync(`${geminiPointer}.bak-unmanaged`), true);
  assert.match(readFileSync(`${geminiPointer}.bak-unmanaged`, 'utf8'), /do not lose me/);
  assert.match(readFileSync(geminiAgents, 'utf8'), /fleet-topology\.md/);
  assert.match(readFileSync(geminiAgents, 'utf8'), /testing-standard\.md/);
  assert.match(readFileSync(geminiPointer, 'utf8'), /AGENTS\.md/);

  const globalRulesDeployed = join(fakeAiAgent, 'Claude', 'capabilities', 'source', 'global-rules');
  assert.equal(existsSync(join(globalRulesDeployed, 'fleet-topology.md')), true);
  assert.equal(existsSync(join(globalRulesDeployed, 'testing-standard.md')), true);

  // Phase handoff script + all 4 runtime entry pointers deployed cleanly
  assert.equal(existsSync(join(fakeHome, '.claude', 'scripts', 'handoff.mjs')), true);
  assert.equal(existsSync(join(fakeHome, '.claude', 'rules-lib', 'context-checkpoint.md')), true);
  assert.equal(
    existsSync(join(fakeAiAgent, 'Claude', 'capabilities', 'source', 'rules-lib', 'context-checkpoint.md')),
    true,
  );
  for (const entryPath of [
    join(fakeHome, '.claude', 'CLAUDE.md'),
    join(fakeHome, '.codex', 'AGENTS.md'),
    join(fakeHome, '.gemini', 'config', 'AGENTS.md'),
    join(fakeHome, '.pi', 'agent', 'AGENTS.md'),
  ]) {
    assert.equal(existsSync(entryPath), true, `Missing deployed runtime entry: ${entryPath}`);
    assert.match(readFileSync(entryPath, 'utf8'), /handoff\.mjs/, `${entryPath} must reference handoff.mjs`);
  }

  const geminiSkills = JSON.parse(readFileSync(join(fakeHome, '.gemini', 'config', 'skills.json'), 'utf8'));
  assert.deepEqual(geminiSkills.entries, [
    { path: `${fakeAiAgent.replaceAll('\\', '/')}/Antigravity/capabilities/source/skills` },
  ]);
});

test('pre-agent-model-tier accepts full gateway model IDs and sonnet->opus gateway fallback while blocking downgrades', () => {
  const hook = require(join(REPO_ROOT, 'claude', 'scripts', 'hooks', 'pre-agent-model-tier.js'));

  assert.equal(hook.run({ tool_name: 'Agent', tool_input: { subagent_type: 'code-reviewer', model: 'sonnet' } }).exitCode, 0);
  assert.equal(
    hook.run({ tool_name: 'Agent', tool_input: { subagent_type: 'typescript-reviewer', model: 'claude-sonnet-5-5' } }).exitCode,
    0,
  );
  assert.equal(
    hook.run({ tool_name: 'Agent', tool_input: { subagent_type: 'code-reviewer', model: 'sonnet-5-5' } }).exitCode,
    0,
  );
  assert.equal(
    hook.run({ tool_name: 'Agent', tool_input: { subagent_type: 'build-error-resolver', model: 'opus' } }).exitCode,
    0,
  );
  assert.equal(
    hook.run({ tool_name: 'Agent', tool_input: { subagent_type: 'planner', model: 'anthropic/claude-opus-5-5' } }).exitCode,
    0,
  );
  // Missing model or downgrading opus/sonnet to haiku must still block with exitCode 2
  assert.equal(hook.run({ tool_name: 'Agent', tool_input: { subagent_type: 'code-reviewer' } }).exitCode, 2);
  assert.equal(hook.run({ tool_name: 'Agent', tool_input: { subagent_type: 'code-reviewer', model: 'haiku-5-5' } }).exitCode, 2);
  assert.equal(hook.run({ tool_name: 'Agent', tool_input: { subagent_type: 'planner', model: 'haiku' } }).exitCode, 2);

  const orcaGate = require(join(REPO_ROOT, 'claude', 'scripts', 'hooks', 'orca-worker-model-gate.js'));
  const summary = orcaGate.routesSummary({
    routes: [{ id: 'praise-review', name: '审查' }, { id: 'praise-e2e' }, { name: 'no-id-should-not-appear' }],
  });
  assert.equal(summary, 'praise-review（审查）、praise-e2e');
  assert.match(orcaGate.routesSummary(null), /读取失败/);
});

test('gateway roster includes praise-cloud, bwh-la and praise-cloud-sg (all harness-only, no test runner), disjoint from the 5 workstations', () => {
  assert.deepEqual(
    GATEWAY_DEVICES.map((g) => g.id),
    ['praise-cloud', 'bwh-la', 'praise-cloud-sg'],
  );
  assert.deepEqual(
    GATEWAY_DEVICES.find((g) => g.id === 'praise-cloud-sg'),
    {
      id: 'praise-cloud-sg',
      os: 'linux',
      sshHost: 'praise-cloud-sg',
      serviceUser: 'cindy',
      aiAgentDir: '/home/cindy/AI-Agent',
      stageDir: '/tmp/fleet-gateway-sync',
      testRunner: null,
    },
  );
  const fleetIds = new Set(FLEET_DEVICES.map((d) => d.id));
  for (const gw of GATEWAY_DEVICES) {
    assert.equal(fleetIds.has(gw.id), false);
    assert.equal(gw.serviceUser, 'cindy');
    assert.equal(gw.aiAgentDir, '/home/cindy/AI-Agent');
    assert.equal(gw.testRunner, null);
    const finScript = buildGatewayFinalizeScript(gw);
    assert.match(finScript, /apply-harness-live\.mjs/);
    // Cindy copies the requesting device's CLAUDE.md into each remote task dir; gateways must not add a second one.
    assert.match(finScript, new RegExp(`--device '${gw.id}' --skip-claude-md$`, 'm'));
    assert.doesNotMatch(finScript, /install -o root|run-pr-test/);
  }
  // The 5 workstations keep their ~/.claude/CLAUDE.md: their apply command must not skip it.
  const fleetSrc = readFileSync(fileURLToPath(new URL('./sync-fleet.mjs', import.meta.url)), 'utf8');
  const workstationApply = /async function runHarnessApplyOnDeviceAsync[\s\S]*?\n}\n/.exec(fleetSrc);
  assert.ok(workstationApply, 'runHarnessApplyOnDeviceAsync not found');
  assert.doesNotMatch(workstationApply[0], /skip-claude-md|skipClaudeMd/);
  const opts = parseCliArgs(['gateway', '--dry-run']);
  assert.equal(opts.mode, 'gateway');
  assert.equal(opts.dryRun, true);
  assert.equal(parseCliArgs(['sync', '--skip-gateways']).skipGateways, true);
  assert.equal(parseCliArgs(['sync']).skipGateways, false);
  assert.equal(shQuote("it's"), `'it'\\''s'`);
});

test('praise-cloud-sg gateway syncs harness finalize without test runner and writes praise-handtest routes without anthropic', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'praise-cloud-sg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withTestModelGroupsLocalValues(t, root);

  const sgGw = GATEWAY_DEVICES.find((g) => g.id === 'praise-cloud-sg');
  assert.ok(sgGw);
  const finScript = buildGatewayFinalizeScript(sgGw);
  assert.equal(
    finScript,
    [
      'set -e',
      `sudo -n -u 'cindy' -H node --import '/home/cindy/AI-Agent/Claude/projects/Project ClaudeHome/sync/route-guard.mjs' '/home/cindy/AI-Agent/Claude/projects/Project ClaudeHome/sync/apply-harness-live.mjs' --json --device 'praise-cloud-sg' --skip-claude-md`,
    ].join('\n'),
  );

  const spec = loadRoutesSpec(REPO_ROOT);
  validateRoutesSpec(spec);
  const routes = selectRoutesForDevice(spec, 'praise-cloud-sg');
  assert.deepEqual(routes.map((r) => r.id), ['praise-handtest']);
  for (const route of routes) {
    for (const c of route.candidates) {
      assert.notEqual(c.providerId, 'anthropic');
    }
  }

  const ownerDir = join(root, '.config', 'CindyGlobal', 'owners', TEST_MODEL_GROUPS_OWNER_ID);
  mkdirSync(ownerDir, { recursive: true });
  const mgFile = join(ownerDir, 'model-groups.json');
  const applied = applyModelGroups({
    repoRoot: REPO_ROOT,
    device: 'praise-cloud-sg',
    platform: 'linux',
    homeDir: root,
  });
  assert.equal(applied.error, undefined);
  assert.equal(applied.device, 'praise-cloud-sg');
  assert.deepEqual(applied.routes, ['praise-handtest']);
  assert.deepEqual(applied.results.map((r) => r.action), ['created']);
  const written = JSON.parse(readFileSync(mgFile, 'utf8'));
  assert.deepEqual(written.routes.map((r) => r.id), ['praise-handtest']);
});

test('gateway repo sync script moves a snapshot aside once, fast-forwards clean clones, and never overwrites local edits', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

  // Fake sudo for the test: drop -n / -H / -u <user> and run the command as the current user.
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'sudo'),
    '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -n|-H) shift ;; -u) shift 2 ;; *) break ;; esac; done\nexec "$@"\n',
    { mode: 0o755 },
  );

  const src = join(root, 'upstream');
  mkdirSync(src);
  git(src, 'init', '-q', '-b', 'main');
  git(src, 'config', 'user.email', 'fleet-test@example.invalid');
  git(src, 'config', 'user.name', 'fleet-test');
  const commit = (text) => {
    writeFileSync(join(src, 'rules.md'), text);
    git(src, 'add', 'rules.md');
    git(src, 'commit', '-q', '-m', text.trim());
  };
  const bundle = join(root, 'ai-workspace.bundle');
  const rebundle = () => {
    rmSync(bundle, { force: true });
    git(src, 'bundle', 'create', bundle, 'HEAD', 'main');
  };
  commit('v1\n');
  rebundle();

  // Same shape as the real gateway path: the repo directory name contains a space and starts as a non-Git snapshot.
  const repoDir = join(root, 'gateway', 'Project ClaudeHome');
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'snapshot.txt'), 'tarball copy\n');
  const run = () =>
    execFileSync(
      'bash',
      ['-c', buildGatewayRepoSyncScript({ serviceUser: 'cindy', repoDir, bundlePath: bundle, slug: 'ai-workspace', stamp: 123 })],
      { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
    );

  assert.match(run(), /GATEWAY_REPO=CLONED/);
  assert.equal(readFileSync(join(`${repoDir}.pre-git-123`, 'snapshot.txt'), 'utf8'), 'tarball copy\n');
  assert.equal(git(repoDir, 'rev-parse', 'HEAD'), git(src, 'rev-parse', 'HEAD'));
  assert.equal(git(repoDir, 'remote', 'get-url', 'origin'), 'https://github.com/PraiseZhu/ai-workspace.git');

  commit('v2\n');
  const remoteHead = git(repoDir, 'rev-parse', 'HEAD');
  const head = git(src, 'rev-parse', 'main');
  const options = {
    localRepo: src, bundleLocal: bundle, remoteHead, head, isAncestor: true,
    upload: () => ({ ok: true }),
    apply: () => ({ ok: true, stdout: run() }),
  };
  const synced = await transferGatewayBundle(options);
  assert.equal(synced.action, 'synced');
  assert.ok('head' in synced);
  assert.equal(synced.head, head);
  assert.equal(synced.bundleMode, 'incremental');
  assert.equal(synced.bundleBytes, statSync(bundle).size);
  assert.match(readFileSync(bundle, 'latin1'), new RegExp('^-'+remoteHead+' ', 'm'));
  assert.equal(git(src, 'bundle', 'list-heads', bundle), head + ' refs/heads/main');

  // A fresh receiver lacks the prerequisite. Only the second (full) bundle can populate it.
  const empty = join(root, 'empty');
  git(root, 'init', '--bare', '-q', '-b', 'main', empty);
  let calls = 0;
  const recovered = await transferGatewayBundle({
    ...options,
    apply: () => {
      calls++;
      const fetch = spawnSync('git', ['-C', empty, 'fetch', bundle, 'main:main'], { encoding: 'utf8' });
      if (fetch.status) return { ok: false, stdout: '', stderr: fetch.stderr };
      return { ok: true, stdout: 'GATEWAY_REPO=SYNCED\nGATEWAY_HEAD=' + git(empty, 'rev-parse', 'HEAD') };
    },
  });
  assert.equal(calls, 2);
  assert.equal(recovered.action, 'synced');
  assert.equal(recovered.bundleMode, 'full');
  assert.ok('head' in recovered);
  assert.equal(recovered.head, head);
  assert.equal(recovered.attempts[0].bundleMode, 'incremental');
  assert.match(recovered.attempts[0].error, new RegExp(remoteHead));

  calls = 0;
  const stale = await transferGatewayBundle({
    ...options,
    apply: () => {
      calls++;
      return { ok: true, stdout: 'GATEWAY_REPO=SYNCED\nGATEWAY_HEAD=' + remoteHead };
    },
  });
  assert.equal(calls, 2);
  assert.equal(stale.action, 'apply-failed');
  assert.match(stale.error, new RegExp(remoteHead));
  for (const timedOut of [true, false]) {
    const failed = await transferGatewayBundle({
      ...options, remoteHead: 'MISSING', isAncestor: false,
      upload: () => ({ ok: false, timedOut, stderr: '', status: 255 }),
      apply: () => assert.fail('failed upload must not apply'),
    });
    assert.equal(failed.action, 'bundle-scp-failed');
    assert.equal(failed.bundleMode, 'full');
    assert.match(failed.error, timedOut ? /timeout/ : /exit-255/);
    assert.ok('uploadMs' in failed);
    assert.ok(failed.error.includes(failed.bundleBytes + ' bytes in ' + failed.uploadMs + ' ms'));
  }
  assert.equal(git(repoDir, 'rev-parse', 'HEAD'), git(src, 'rev-parse', 'HEAD'));
  assert.equal(readFileSync(join(repoDir, 'rules.md'), 'utf8'), 'v2\n');

  writeFileSync(join(repoDir, 'rules.md'), 'edited on the gateway\n');
  const before = git(repoDir, 'rev-parse', 'HEAD');
  commit('v3\n');
  rebundle();
  assert.match(run(), /GATEWAY_REPO=DIRTY/);
  assert.equal(git(repoDir, 'rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(join(repoDir, 'rules.md'), 'utf8'), 'edited on the gateway\n');
});

test('gateway finalize script installs an optional root-run test runner only from the sync machine upload, never the service checkout', () => {
  const cloud = {
    ...GATEWAY_DEVICES[0],
    testRunner: { src: 'claude/scripts/fleet/runners/example-pr-test.sh', dst: '/usr/local/bin/run-pr-test', user: 'ubuntu' },
  };
  const stagePath = '/tmp/fleet-gateway-sync-1-2/runner.sh';
  const lines = buildGatewayFinalizeScript(cloud, { runnerStagePath: stagePath }).split('\n');
  assert.equal(lines[0], 'set -e');
  assert.equal(
    lines[1],
    `sudo -n -u 'cindy' -H node --import '${cloud.aiAgentDir}/Claude/projects/Project ClaudeHome/sync/route-guard.mjs' '${cloud.aiAgentDir}/Claude/projects/Project ClaudeHome/sync/apply-harness-live.mjs' --json --device 'praise-cloud' --skip-claude-md`,
  );
  assert.equal(lines[2], `sudo -n install -o root -g root -m 755 '${stagePath}' '${cloud.testRunner.dst}'`);
  // The legacy ~/bin link is best-effort: one grouped line that warns instead of failing an installed runner.
  assert.equal(
    lines[3],
    `{ sudo -n -u 'ubuntu' mkdir -p '/home/ubuntu/bin' && sudo -n ln -sfn '${cloud.testRunner.dst}' '/home/ubuntu/bin/run-pr-test.sh'; } || ` +
      `echo 'fleet-gateway: 旧路径兼容入口没建成（不影响正式入口）' >&2`,
  );
  assert.equal(lines.length, 4);
  const withoutUpload = buildGatewayFinalizeScript(cloud);
  assert.equal(withoutUpload.includes('install'), false);
  assert.equal(withoutUpload.includes(cloud.testRunner.src), false);
});

test('gateway finalize script surfaces a runner install failure after the harness JSON', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-finalize-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const fake = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fake('sudo', 'while [ $# -gt 0 ]; do case "$1" in -n|-H) shift ;; -u|-o|-g) shift 2 ;; *) break ;; esac; done\nexec "$@"');
  fake('node', 'echo \'{"claudeFilesUpdated":0,"claudeSettingsChanged":false,"agentsSkillLinks":53}\'');
  fake('install', 'echo "install: cannot create regular file" >&2; exit 1');
  const gwWithRunner = { ...GATEWAY_DEVICES[0], testRunner: { src: 'example.sh', dst: '/usr/local/bin/run-pr-test', user: 'ubuntu' } };
  const script = buildGatewayFinalizeScript(gwWithRunner, { runnerStagePath: join(root, 'runner.sh') });
  let error = null;
  try {
    execFileSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  } catch (err) {
    error = err;
  }
  assert.ok(error, 'install failure must make the finalize script exit non-zero');
  assert.equal(error.status, 1);
  assert.match(error.stdout, /"agentsSkillLinks":53/);
  assert.match(error.stderr, /cannot create regular file/);
});

test('gateway repo probe reports HEAD and dirtiness, and a dirty checkout is never treated as up to date', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'sudo'),
    '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -n|-H) shift ;; -u) shift 2 ;; *) break ;; esac; done\nexec "$@"\n',
    { mode: 0o755 },
  );
  const probe = (repoDir) =>
    execFileSync('bash', ['-c', buildGatewayRepoProbeScript({ serviceUser: 'cindy', repoDir })], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
  const repo = join(root, 'Project ClaudeHome');
  assert.equal(probe(repo), 'HEAD=MISSING\nDIRTY=0\n');

  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fleet-test@example.invalid');
  git('config', 'user.name', 'fleet-test');
  writeFileSync(join(repo, 'CLAUDE.md'), 'rules\n');
  git('add', 'CLAUDE.md');
  git('commit', '-q', '-m', 'rules');
  const head = git('rev-parse', 'HEAD');
  const clean = probe(repo);
  assert.equal(clean, `HEAD=${head}\nDIRTY=0\n`);
  assert.deepEqual(decideGatewayRepoAction({ localHead: head, probeOutput: clean }), { action: 'uptodate', remoteHead: head });
  assert.equal(decideGatewayRepoAction({ localHead: 'f'.repeat(40), probeOutput: clean }).action, 'sync');

  writeFileSync(join(repo, 'CLAUDE.md'), 'hand edit on the gateway\n');
  const dirty = probe(repo);
  assert.equal(dirty, `HEAD=${head}\nDIRTY=1\n`);
  assert.deepEqual(decideGatewayRepoAction({ localHead: head, probeOutput: dirty }), { action: 'dirty', remoteHead: head });
  assert.equal(decideGatewayRepoAction({ localHead: head, probeOutput: '' }).action, 'sync');

  // A sync machine whose main is inside the gateway HEAD must not push (and must not reinstall an older runner);
  // a gateway HEAD that is neither ahead nor behind is a fork and is reported as such, never as "newer".
  const older = 'e'.repeat(40);
  assert.deepEqual(
    decideGatewayRepoAction({ localHead: older, probeOutput: clean, remoteIsAncestorOfLocal: false, localIsAncestorOfRemote: true }),
    { action: 'local-behind', remoteHead: head },
  );
  assert.deepEqual(
    decideGatewayRepoAction({ localHead: older, probeOutput: clean, remoteIsAncestorOfLocal: false, localIsAncestorOfRemote: false }),
    { action: 'diverged', remoteHead: head },
  );
  assert.equal(decideGatewayRepoAction({ localHead: older, probeOutput: clean, remoteIsAncestorOfLocal: true }).action, 'sync');
  assert.equal(
    decideGatewayRepoAction({ localHead: older, probeOutput: 'HEAD=MISSING\nDIRTY=0\n', remoteIsAncestorOfLocal: false }).action,
    'sync',
  );
});

test('renderClaudeSettings drops the tab-title hook on the Linux gateway and keeps it on macOS', () => {
  const shared = JSON.parse(readFileSync(join(REPO_ROOT, 'claude', 'settings.shared.json'), 'utf8'));
  const stale = {
    hooks: {
      UserPromptSubmit: [
        { hooks: [{ type: 'command', command: 'bash "/home/cindy/AI-Agent/Claude/capabilities/source/scripts/set-tab-title.sh"' }] },
      ],
    },
  };
  const render = (platform, home) =>
    renderClaudeSettings(stale, shared, {
      platform,
      homeDir: home,
      claudeDir: `${home}/.claude`,
      aiAgentDir: `${home}/AI-Agent`,
      hasTokenOptimizer: false,
    });
  const commands = (s) => Object.values(s.hooks || {}).flat().flatMap((g) => g.hooks.map((h) => h.command));
  assert.equal(commands(render('linux', '/home/cindy')).some((c) => c.includes('set-tab-title.sh')), false);
  assert.equal(commands(render('darwin', '/Users/praise')).some((c) => c.includes('set-tab-title.sh')), true);
});

test('gateway finalize plan keeps newer gateway repos, still applies rules, and only reinstalls the runner from a current ai-workspace', () => {
  const skillsNewer = planGatewayFinalize({
    'Review-PR': { action: 'local-behind' },
    'ai-workspace': { action: 'synced' },
  });
  assert.equal(skillsNewer.apply, true);
  assert.equal(skillsNewer.installRunner, true);
  assert.deepEqual(skillsNewer.notes, ['Review-PR 网关上的版本比本机 main 新，本轮保留网关版本']);

  const workspaceNewer = planGatewayFinalize({
    'Review-PR': { action: 'uptodate' },
    'ai-workspace': { action: 'local-behind' },
  });
  assert.equal(workspaceNewer.apply, true);
  assert.equal(workspaceNewer.installRunner, false);

  const dirty = planGatewayFinalize({ 'Review-PR': { action: 'uptodate' }, 'ai-workspace': { action: 'dirty' } });
  assert.equal(dirty.apply, false);
  assert.equal(dirty.installRunner, false);
  assert.equal(dirty.error, '规则仓未同步（ai-workspace=dirty），本轮跳过装配');
});

const FLEET_SCRIPTS = [
  'claude/scripts/fleet/fleet-pr-test.sh',
  'claude/scripts/fleet/orphan-chrome-check.sh',
  'claude/scripts/fleet/runners/win-pr-test.sh',
];

// Static layer on purpose: the failure only reproduces on macOS /bin/bash 3.2 under a UTF-8 locale,
// so CI (Ubuntu, bash 5) needs a source check to catch it. The run test below covers the behaviour on a Mac.
test('fleet test scripts brace every variable written right before non-ASCII text', () => {
  const hits = [];
  for (const rel of FLEET_SCRIPTS) {
    readFileSync(join(REPO_ROOT, rel), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(hits, [], `write \${name} before non-ASCII text (bash 3.2 reads it as part of the name):\n${hits.join('\n')}`);
});

// Shared fixture: run the real fleet-pr-test.sh against a fake Windows runner (stub ssh/scp on PATH).
function makeFleetRunFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'fleet-pr-test-run-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fleet-test@example.invalid');
  git('config', 'user.name', 'fleet-test');
  writeFileSync(join(repo, 'a.txt'), 'hello\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'init');

  // The stub answers the remote calls run_win sends via stdin to praise-win-bash plus scp.
  // Like the real alias (PowerShell in front of Git Bash), ssh reports any non-zero as 1; the runner's
  // real code only comes back through the __FLEET_PR_TEST_RC__= line the remote command prints (#279).
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'ssh'),
    [
      '#!/bin/sh',
      'cmd=$(cat)',
      'case "$cmd" in',
      '  *--base-head*) exit 0 ;;',
      '  *"mkdir -p"*) exit 0 ;;',
      '  *--bundle*) echo "stub runner exit=$STUB_RUNNER_RC"; echo "__FLEET_PR_TEST_RC__=$STUB_RUNNER_RC"; [ "$STUB_RUNNER_RC" = 0 ] || exit 1; exit 0 ;;',
      '  *) echo "unexpected remote command: $cmd" >&2; exit 99 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  writeFileSync(join(bin, 'scp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  // /bin/bash on purpose: on macOS it is bash 3.2, the shell behind both failures fixed on 2026-11-23.
  const locale = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  const run = ({ target = 'win', runnerRc = 0, extraEnv = {} } = {}) =>
    spawnSync(
      '/bin/bash',
      [join(REPO_ROOT, 'claude/scripts/fleet/fleet-pr-test.sh'), 'run', target, '--repo-dir', repo, '--ref', 'HEAD', '--cmd', 'true'],
      {
        encoding: 'utf8',
        timeout: 120000,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          LANG: locale,
          LC_ALL: locale,
          TMPDIR: root,
          FLEET_WIN_BASH_HOST: 'stub-win',
          STUB_RUNNER_RC: String(runnerRc),
          ...extraEnv,
        },
      },
    );
  return { root, git, run };
}

const POSIX_BASH_ONLY = { skip: process.platform === 'win32' && 'author-Mac entry; needs a POSIX /bin/bash' };

test('fleet-pr-test run win returns the runner verdict as its exit code under a UTF-8 locale', POSIX_BASH_ONLY, (t) => {
  const { git, run } = makeFleetRunFixture(t);

  const pass = run({ runnerRc: 0 });
  assert.equal(pass.status, 0, `runner exit 0 should give exit 0, got ${pass.status}\n${pass.stdout}\n${pass.stderr}`);
  assert.match(pass.stdout, /win=PASS/);

  const fail = run({ runnerRc: 1 });
  assert.equal(fail.status, 1, `runner exit 1 should give exit 1, got ${fail.status}\n${fail.stdout}\n${fail.stderr}`);
  assert.match(fail.stdout, /win=FAIL\(1\)/);

  // A runner that never got to run the tests (queue timeout / disk guard) is a no-run (3), not a test failure.
  const blocked = run({ runnerRc: 4 });
  assert.equal(blocked.status, 3, `runner exit 4 should give exit 3, got ${blocked.status}\n${blocked.stdout}\n${blocked.stderr}`);
  assert.match(blocked.stdout, /win=FAIL\(4\)/);

  assert.equal(git('for-each-ref', 'refs/heads/fleet-pr-test'), '', 'the temporary snapshot branch must be deleted');
});

test('fleet-pr-test rejects retired cloud/both targets with exit 2 and clear migration guidance', POSIX_BASH_ONLY, (t) => {
  const { run } = makeFleetRunFixture(t);
  for (const retired of ['cloud', 'both']) {
    const res = run({ target: retired });
    assert.equal(res.status, 2, `${retired} should exit 2, got ${res.status}\n${res.stderr}`);
    assert.match(res.stderr, /praise-cloud 已不再跑 PR 测试/);
    assert.match(res.stderr, /handtest-cindy-cloud\.sh/);
  }
});

test('fleet-pr-test never exits 0 when bash aborts it midway', POSIX_BASH_ONLY, (t) => {
  const { root, run } = makeFleetRunFixture(t);
  // BASH_ENV is sourced before the script: shadow mkdir with a function that trips set -u in the main shell.
  // bash 3.2 hands such an abort to the EXIT trap as status 0; without the trap's guard the run would exit 0.
  const bashEnv = join(root, 'abort.bash');
  writeFileSync(bashEnv, 'mkdir() { : "${fleet_test_unset_on_purpose}"; }\n');

  const aborted = run({ extraEnv: { BASH_ENV: bashEnv } });
  assert.match(aborted.stderr, /fleet_test_unset_on_purpose: unbound variable/, 'the injected abort must fire');
  assert.equal(aborted.status, 1, `an aborted run must exit 1, got ${aborted.status}\n${aborted.stdout}\n${aborted.stderr}`);
  assert.doesNotMatch(aborted.stdout, /win=PASS/);
  if (process.platform === 'darwin') {
    // Only bash 3.2 loses the status, so only there does the guard itself have to speak up.
    assert.match(aborted.stderr, /脚本中途异常退出/);
  }
});

test('gateway ancestry tells fast-forward, gateway-newer and forked histories apart', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-ancestry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fleet-test@example.invalid');
  git('config', 'user.name', 'fleet-test');
  const commit = (msg) => {
    git('commit', '-q', '--allow-empty', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  const c1 = commit('c1');
  const c2 = commit('c2'); // the sync machine's main
  git('checkout', '-q', '-b', 'gateway-newer');
  const c3 = commit('c3');
  git('checkout', '-q', '-b', 'fork', c1);
  const d2 = commit('d2');
  git('checkout', '-q', 'main');

  const decide = async (gatewayHead) => {
    const ancestry = await readGatewayAncestry(repo, gatewayHead);
    return decideGatewayRepoAction({ localHead: c2, probeOutput: `HEAD=${gatewayHead}\nDIRTY=0\n`, ...ancestry }).action;
  };
  assert.equal(await decide(c1), 'sync');
  assert.equal(await decide(c3), 'local-behind');
  assert.equal(await decide(d2), 'diverged');
  assert.equal(await decide('a'.repeat(40)), 'diverged', 'a commit neither this machine nor origin has is not "newer"');

  // Another machine already pushed a newer main to the gateway and this machine has not fetched it yet: the commit is
  // fetched from origin by id, the gateway counts as newer (not as a fork), and no local branch moves.
  const upstream = join(root, 'upstream.git');
  // --no-local: a plain local clone copies every object, which would hide the missing commit.
  execFileSync('git', ['clone', '-q', '--no-local', '--bare', '--single-branch', '--branch', 'main', repo, upstream]);
  const clone = join(root, 'clone');
  execFileSync('git', ['clone', '-q', '--no-local', upstream, clone]);
  const dryClone = join(root, 'dry-clone');
  execFileSync('git', ['clone', '-q', '--no-local', upstream, dryClone]);
  assert.throws(() => execFileSync('git', ['-C', clone, 'cat-file', '-e', `${c3}^{commit}`], { stdio: 'ignore' }));
  git('push', '-q', upstream, 'gateway-newer:refs/heads/main');
  const cloneGit = (...args) => execFileSync('git', ['-C', clone, ...args], { encoding: 'utf8' }).trim();
  const ancestry = await readGatewayAncestry(clone, c3);
  assert.equal(
    decideGatewayRepoAction({ localHead: c2, probeOutput: `HEAD=${c3}\nDIRTY=0\n`, ...ancestry }).action,
    'local-behind',
  );
  assert.equal(cloneGit('rev-parse', 'refs/heads/main'), c2);
  assert.equal(cloneGit('rev-parse', 'refs/remotes/origin/main'), c2);

  // A dry run never fetches: no new objects, FETCH_HEAD untouched, and the relation is reported as unknown.
  const fetchHead = join(dryClone, '.git', 'FETCH_HEAD');
  const fetchHeadBefore = existsSync(fetchHead) ? readFileSync(fetchHead, 'utf8') : null;
  const dry = await readGatewayAncestry(dryClone, c3, { fetchMissing: false });
  assert.equal(dry.remoteKnown, false);
  const previewOf = (dirty, preview) =>
    decideGatewayRepoAction({ localHead: c2, probeOutput: `HEAD=${c3}\nDIRTY=${dirty}\n`, ...dry, preview }).action;
  assert.equal(previewOf(1, true), 'dirty', 'uncommitted gateway edits still block, even when the commit is unknown here');
  assert.equal(previewOf(0, true), 'would-fetch');
  assert.equal(previewOf(0, false), 'diverged', 'a real sync never reports would-fetch');
  assert.throws(() => execFileSync('git', ['-C', dryClone, 'cat-file', '-e', `${c3}^{commit}`], { stdio: 'ignore' }));
  assert.equal(existsSync(fetchHead) ? readFileSync(fetchHead, 'utf8') : null, fetchHeadBefore);
  const preview = planGatewayFinalize({ 'Review-PR': { action: 'would-fetch' }, 'ai-workspace': { action: 'uptodate' } });
  assert.equal(preview.apply, true);
  assert.deepEqual(preview.notes, ['Review-PR 本机没有网关上那一版，预演不拉取；正式同步会先从 origin 取再判断']);

  const forked = planGatewayFinalize({ 'Review-PR': { action: 'diverged' }, 'ai-workspace': { action: 'uptodate' } });
  assert.equal(forked.apply, false);
  assert.equal(forked.error, '规则仓未同步（Review-PR=diverged），本轮跳过装配');
});

test('a legacy runner link that cannot be made on the gateway warns but does not fail an installed runner', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-finalize-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const fake = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fake('sudo', 'while [ $# -gt 0 ]; do case "$1" in -n|-H) shift ;; -u|-o|-g) shift 2 ;; *) break ;; esac; done\nexec "$@"');
  fake('node', 'echo \'{"claudeFilesUpdated":0,"claudeSettingsChanged":false,"agentsSkillLinks":53}\'');
  fake('install', 'exit 0');
  fake('mkdir', 'exit 0');
  fake('ln', 'echo "ln: Permission denied" >&2; exit 1');
  const gwWithRunner = { ...GATEWAY_DEVICES[0], testRunner: { src: 'example.sh', dst: '/usr/local/bin/run-pr-test', user: 'ubuntu' } };
  const script = buildGatewayFinalizeScript(gwWithRunner, { runnerStagePath: join(root, 'runner.sh') });
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.status, 0, `a failing legacy link must not fail the finalize step\n${r.stderr}`);
  assert.equal(r.stdout.trim().split('\n').pop(), '{"claudeFilesUpdated":0,"claudeSettingsChanged":false,"agentsSkillLinks":53}');
  assert.match(r.stderr, /旧路径兼容入口没建成/);
});

test('gateway bundle stays readable for the service user under a strict umask', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-bundle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fleet-test@example.invalid');
  git('config', 'user.name', 'fleet-test');
  git('commit', '-q', '--allow-empty', '-m', 'rules');

  const bundle = join(root, 'gateway.bundle');
  const previous = process.umask(0o077);
  let result;
  try {
    result = await createGatewayBundle(repo, bundle);
  } finally {
    process.umask(previous);
  }
  assert.equal(result.ok, true, result.stderr);
  assert.equal((statSync(bundle).mode & 0o777).toString(8), '644');
});

test('the gateway runner counts as installed only after the finalize step succeeded', () => {
  const uploaded = { action: 'uploaded', from: 'abc1234' };
  assert.deepEqual(toRunnerReport(uploaded, true), { action: 'installed', from: 'abc1234' });
  const failed = toRunnerReport(uploaded, false);
  assert.equal(failed.action, 'failed');
  assert.equal(failed.from, 'abc1234');
  const skipped = { action: 'skipped', reason: 'main 上的执行器为空' };
  assert.equal(toRunnerReport(skipped, false), skipped);
});

test('fleet-pr-test rejects an option without a value with exit 2', POSIX_BASH_ONLY, () => {
  const r = spawnSync('/bin/bash', [join(REPO_ROOT, 'claude/scripts/fleet/fleet-pr-test.sh'), 'run', 'win', '--ref'], {
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(r.status, 2, `expected exit 2, got ${r.status}\n${r.stderr}`);
  assert.match(r.stderr, /--ref 缺少取值/);
});

test('applyHarnessLive preserves local-only skills by backing up an existing real ~/.claude/skills directory on Linux', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-linux-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const sharedSkillDir = join(aiAgentDir, 'Claude', 'projects', 'Project ClaudeHome', 'skills', 'shared-skill');
  const localSkillDir = join(homeDir, '.claude', 'skills', 'gateway-local');
  mkdirSync(sharedSkillDir, { recursive: true });
  mkdirSync(localSkillDir, { recursive: true });
  writeFileSync(join(sharedSkillDir, 'SKILL.md'), '# Shared Skill\n');
  writeFileSync(join(localSkillDir, 'SKILL.md'), '# Gateway Local Skill\nKeep me safe\n');

  const first = applyHarnessLive({
    repoRoot: REPO_ROOT,
    homeDir,
    aiAgentDir,
    platform: 'linux',
    dryRun: false,
  });

  const skillsLink = join(homeDir, '.claude', 'skills');
  assert.equal(lstatSync(skillsLink).isSymbolicLink(), true);
  assert.equal(existsSync(join(skillsLink, 'shared-skill', 'SKILL.md')), true);
  const entry = first.links.find((l) => l.linkPath === skillsLink);
  assert.ok(entry?.backupPath, 'expected lossless backupPath for pre-existing real skills directory');
  assert.equal(
    readFileSync(join(entry.backupPath, 'gateway-local', 'SKILL.md'), 'utf8'),
    '# Gateway Local Skill\nKeep me safe\n',
  );

  // Idempotent second run must leave the symlink unchanged and create no extra backups.
  const second = applyHarnessLive({
    repoRoot: REPO_ROOT,
    homeDir,
    aiAgentDir,
    platform: 'linux',
    dryRun: false,
  });
  const secondEntry = second.links.find((l) => l.linkPath === skillsLink);
  assert.equal(secondEntry?.action, 'unchanged');
  assert.equal(secondEntry?.backupPath, undefined);
});

test('applyHarnessLive removes retired ~/.claude files (model-route command, old hook name) and keeps local ones', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-retired-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const claudeDir = join(homeDir, '.claude');
  mkdirSync(join(claudeDir, 'commands'), { recursive: true });
  mkdirSync(join(claudeDir, 'scripts', 'hooks'), { recursive: true });
  writeFileSync(join(claudeDir, 'commands', 'model-route.md'), '# old /model-route\n');
  writeFileSync(join(claudeDir, 'scripts', 'hooks', 'pre-agent-model-route.js'), '// old\n');
  writeFileSync(join(claudeDir, 'commands', 'my-local.md'), '# machine-local command\n');

  const res = applyHarnessLive({ repoRoot: REPO_ROOT, homeDir, aiAgentDir, platform: 'linux', dryRun: false });

  assert.deepEqual(res.retiredClaudeFilesRemoved, ['commands/model-route.md', 'scripts/hooks/pre-agent-model-route.js']);
  assert.equal(existsSync(join(claudeDir, 'commands', 'model-route.md')), false);
  assert.equal(existsSync(join(claudeDir, 'scripts', 'hooks', 'pre-agent-model-route.js')), false);
  assert.equal(readFileSync(join(claudeDir, 'commands', 'my-local.md'), 'utf8'), '# machine-local command\n');
  assert.equal(existsSync(join(claudeDir, 'scripts', 'hooks', 'pre-agent-model-tier.js')), true);
  assert.equal(
    readFileSync(join(claudeDir, 'rules', 'orca-model-routing.md'), 'utf8'),
    readFileSync(join(REPO_ROOT, 'claude', 'rules', 'orca-model-routing.md'), 'utf8'),
  );
  const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8'));
  const commands = Object.values(settings.hooks).flat().flatMap((g) => g.hooks.map((h) => h.command));
  assert.ok(commands.some((c) => c.includes('pre-agent-model-tier.js')));
  assert.equal(commands.some((c) => c.includes('pre-agent-model-route.js')), false);

  // dry run reports nothing left to remove
  const again = applyHarnessLive({ repoRoot: REPO_ROOT, homeDir, aiAgentDir, platform: 'linux', dryRun: true });
  assert.deepEqual(again.retiredClaudeFilesRemoved, []);
});

test('applyHarnessLive removes retired Claude agent and hook files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-retired-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const claudeDir = join(homeDir, '.claude');
  const retiredPaths = [
    'agents/keel-node.md',
    'scripts/hooks/jev-trigger.js',
    'scripts/hooks/jev-subagent-context.js',
  ];
  for (const rel of retiredPaths) {
    const path = join(claudeDir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'retired fixture\n');
  }

  const res = applyHarnessLive({ repoRoot: REPO_ROOT, homeDir, aiAgentDir, platform: 'linux', dryRun: false });

  assert.deepEqual(res.retiredClaudeFilesRemoved, retiredPaths);
  for (const rel of retiredPaths) {
    assert.equal(existsSync(join(claudeDir, rel)), false, rel);
  }
});

test('WINDOWS_BUNDLE_REPOS distributes ai-workspace, the new Mivo repo, Review-PR and Project Iris, no longer the old skills or lethe repos', () => {
  assert.deepEqual(
    WINDOWS_BUNDLE_REPOS.map((r) => ({ key: r.key, relPath: r.relPath, repoSlug: r.repoSlug, owner: r.owner, publicClone: r.publicClone })),
    [
      { key: 'ai-workspace', relPath: 'Claude/projects/Project ClaudeHome', repoSlug: 'ai-workspace', owner: undefined, publicClone: undefined },
      { key: 'cindy-mivo-plugin', relPath: 'Claude/projects/Project Cindy-Mivo-Plugin', repoSlug: 'cindy-mivo-plugin', owner: 'xindong', publicClone: undefined },
      { key: 'review-pr', relPath: 'Claude/capabilities/source/Review-pr', repoSlug: 'Review-PR', owner: undefined, publicClone: true },
      { key: 'project-iris', relPath: 'Claude/projects/Project Iris', repoSlug: 'project-iris', owner: undefined, publicClone: true },
    ],
  );
  assert.equal(WINDOWS_BUNDLE_REPOS.some((r) => r.key === 'lethe' || r.repoSlug === 'lethe'), false);
});

test('windowsBundleOriginUrl writes the repo owner into a fresh Windows clone (PraiseZhu by default)', () => {
  assert.deepEqual(
    WINDOWS_BUNDLE_REPOS.map(windowsBundleOriginUrl),
    [
      'https://github.com/PraiseZhu/ai-workspace.git',
      'https://github.com/xindong/cindy-mivo-plugin.git',
      'https://github.com/PraiseZhu/Review-PR.git',
      'https://github.com/PraiseZhu/project-iris.git',
    ],
  );
});

test('windowsBundleRefs ships only new commits when Windows already has an ancestor of main', () => {
  const head = 'a'.repeat(40);
  assert.deepEqual(windowsBundleRefs(head, true), ['main', `^${head}`]);
  assert.deepEqual(windowsBundleRefs(head, false), ['HEAD', 'main']);
  assert.deepEqual(windowsBundleRefs('MISSING', true), ['HEAD', 'main']);
  assert.deepEqual(windowsBundleRefs('', true), ['HEAD', 'main']);
  // Windows already at main's tip (local checkout on another branch): `main ^<tip>` is empty, so go full.
  assert.deepEqual(windowsBundleRefs(head, true, head), ['HEAD', 'main']);
  assert.deepEqual(windowsBundleRefs(head, true, 'b'.repeat(40)), ['main', `^${head}`]);
});

test('an incremental bundle from windowsBundleRefs fast-forwards a clone that only has the old head', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'win-bundle-incr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const src = join(root, 'src');
  mkdirSync(src);
  git(src, 'init', '-q', '-b', 'main');
  writeFileSync(join(src, 'a.txt'), 'a\n');
  git(src, 'add', '.');
  git(src, 'commit', '-qm', 'a');
  const oldHead = git(src, 'rev-parse', 'HEAD');
  const win = join(root, 'win');
  git(root, 'clone', '-q', src, win);
  writeFileSync(join(src, 'b.txt'), 'b\n');
  git(src, 'add', '.');
  git(src, 'commit', '-qm', 'b');
  const newHead = git(src, 'rev-parse', 'HEAD');
  const bundle = join(root, 'incr.bundle');
  git(src, 'bundle', 'create', bundle, ...windowsBundleRefs(oldHead, true));
  git(win, 'fetch', '-q', bundle, 'main:refs/remotes/bundle/main');
  git(win, 'merge', '-q', '--ff-only', 'refs/remotes/bundle/main');
  assert.equal(git(win, 'rev-parse', 'HEAD'), newHead);

  // PR #219 review: Windows already at main's tip while the local checkout sits on another branch.
  // The refs must still form a bundle git accepts, and applying it must leave Windows unchanged.
  git(src, 'checkout', '-q', '-b', 'feature');
  writeFileSync(join(src, 'c.txt'), 'c\n');
  git(src, 'add', '.');
  git(src, 'commit', '-qm', 'c');
  const atTip = join(root, 'at-tip.bundle');
  const mainHead = git(src, 'rev-parse', 'main');
  git(src, 'bundle', 'create', atTip, ...windowsBundleRefs(newHead, true, mainHead));
  git(win, 'fetch', '-q', atTip, 'main:refs/remotes/bundle/main');
  git(win, 'merge', '-q', '--ff-only', 'refs/remotes/bundle/main');
  assert.equal(git(win, 'rev-parse', 'HEAD'), newHead);
});

test('workspace scan and reconciliation skip all migrated workflow paths and keep their neighbors', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sync-fleet-templates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = 'Claude/capabilities/source';
  const migrated = [
    'templates/pr-body.md',
    'templates/task-issue-parent.md',
    'templates/task-issue-child.md',
    'templates/examples/pr-body-example.md',
    'templates/examples/nested/custom.md',
    'scripts/check-pr-issue.sh',
    'scripts/check-pr-body.sh',
    'scripts/make-pr-body.sh',
    'scripts/pr-body.py',
    'scripts/wait-ci.mjs',
  ].map((name) => posix.join(source, name));
  const neighbors = ['scripts/other.py', 'templates/examples-extra/custom.md', 'templates/other.md']
    .map((name) => posix.join(source, name));
  for (const relPath of [...migrated, ...neighbors]) {
    const path = join(root, relPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'content\n');
  }
  assert.equal(isIgnoredRelPath(posix.join(source, 'templates/examples')), true);
  assert.equal(isIgnoredRelPath(migrated[0].replaceAll('/', '\\')), true);
  const scanner = join(root, 'scan.cjs');
  writeFileSync(scanner, buildNodeScanSource(root, WORKSPACE_DOC_SUBDIRS, MAX_WORKSPACE_FILE_BYTES));
  const scan = JSON.parse(execFileSync(process.execPath, [scanner], { encoding: 'utf8' }));
  assert.deepEqual(Object.keys(scan).sort(), neighbors);

  const oldEntries = Object.fromEntries(migrated.map((relPath) =>
    [relPath, { sha256: 'legacy', mtimeMs: 1, size: 1 }]));
  const result = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro'],
    manifests: { 'm1-max': { ...oldEntries, ...scan }, 'm4-pro': {} },
    baselines: { 'm4-pro': oldEntries },
    tombstones: Object.fromEntries(migrated.map((relPath) => [relPath, { deletedAtMs: 1 }])),
    nowMs: 2,
  });
  assert.deepEqual(Object.keys(result.canonical), neighbors);
  assert.deepEqual(result.nextTombstones, {});
  assert.deepEqual(result.actions['m1-max'], { toUploadFrom: [], toReceive: [], toDelete: [] });
  assert.deepEqual(result.actions['m4-pro'].toReceive.map(({ relPath }) => relPath), neighbors);
  assert.deepEqual(result.actions['m4-pro'].toDelete, []);
});

for (const route of ['local copy', 'remote tar staging']) {
  test(route + ' leaves symlink targets intact when applying an old sync delta', (context) => {
    const fixture = mkdtempSync(join(tmpdir(), 'fleet-delta-'));
    context.after(() => rmSync(fixture, { recursive: true, force: true }));
    const runtime = join(fixture, 'runtime');
    const repo = join(fixture, 'repo');
    const incoming = join(fixture, 'incoming');
    for (const dir of [runtime, join(repo, 'examples'), join(incoming, 'examples')]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(repo, 'pr-body.md'), 'canonical template');
    writeFileSync(join(repo, 'examples', 'sample.md'), 'canonical example');
    writeFileSync(join(repo, 'examples', 'keep.md'), 'canonical extra');
    symlinkSync(join(repo, 'pr-body.md'), join(runtime, 'pr-body.md'), 'file');
    symlinkSync(join(repo, 'examples'), join(runtime, 'examples'), 'junction');
    writeFileSync(join(runtime, 'other.md'), 'old ordinary file');
    writeFileSync(join(runtime, 'delete.md'), 'old ordinary file');
    writeFileSync(join(incoming, 'pr-body.md'), 'old template');
    writeFileSync(join(incoming, 'examples', 'sample.md'), 'old example');
    writeFileSync(join(incoming, 'other.md'), 'updated ordinary file');

    const receive = ['pr-body.md', 'examples/sample.md', 'other.md'];
    const remove = ['pr-body.md', 'examples/keep.md', 'delete.md'];
    let result;
    if (route === 'local copy') {
      result = applySyncDelta(runtime, incoming, receive, remove);
    } else {
      const archive = join(fixture, 'stale delta.tgz');
      const script = join(fixture, 'apply delta.cjs');
      execFileSync('tar', ['-czf', archive, '-C', incoming, ...receive]);
      writeFileSync(script, buildNodeApplyDeltaSource(runtime, receive, remove));
      const command = buildRemoteApplyDeltaCommand(script, archive, false);
      result = JSON.parse(execFileSync('bash', ['-c', command], { encoding: 'utf8' }));
      assert.equal(existsSync(script), false);
      assert.equal(existsSync(archive), false);
    }
    assert.equal(readFileSync(join(repo, 'pr-body.md'), 'utf8'), 'canonical template');
    assert.equal(readFileSync(join(repo, 'examples', 'sample.md'), 'utf8'), 'canonical example');
    assert.equal(readFileSync(join(repo, 'examples', 'keep.md'), 'utf8'), 'canonical extra');
    assert.equal(lstatSync(join(runtime, 'pr-body.md')).isSymbolicLink(), true);
    assert.equal(lstatSync(join(runtime, 'examples')).isSymbolicLink(), true);
    assert.equal(readFileSync(join(runtime, 'other.md'), 'utf8'), 'updated ordinary file');
    assert.equal(existsSync(join(runtime, 'delete.md')), false);
    assert.deepEqual(result, {
      received: ['other.md'],
      deleted: ['delete.md'],
      skipped: ['pr-body.md', 'examples/sample.md', 'pr-body.md', 'examples/keep.md'],
    });
  });
}

test('scan failures stay readable instead of collapsing into an empty error string', () => {
  // m1-max 的 Git 扫描曾经超时：stderr 为空，报告里只剩 {"error": ""}，status 还是 OK。
  assert.equal(describeScanFailure({ ok: false, timedOut: true, stderr: '', status: null }), 'timeout');
  assert.equal(describeScanFailure({ ok: false, timedOut: false, stderr: '\n  ', status: 7 }), 'exit-7');
  assert.equal(
    describeScanFailure({ ok: false, timedOut: false, stderr: '  node: command not found\n', status: 127 }),
    'node: command not found',
  );
  // 擦掉这一行，超时又会变成空字符串，主人就还是看不出哪台机器没同步。
  assert.equal(describeScanFailure({ ok: false, timedOut: true, stderr: '', status: 1 }).length > 0, true);
  const long = 'x'.repeat(500);
  assert.equal(describeScanFailure({ ok: false, timedOut: false, stderr: long, status: 1 }).length, 200);
});

test('git scan and Windows scp timeouts cover the measured worst case', () => {
  // 实测 m1-max 串行 fetch 全部仓约 69s，四台并行时会超过旧的 90s 上限。
  assert.ok(MAC_GIT_SCAN_TIMEOUT_MS >= 240_000, `git scan timeout too small: ${MAC_GIT_SCAN_TIMEOUT_MS}`);
  // Windows 那台 SSH 往返约 5s，旧的 20s 超时曾在 2026-11-30 踩线导致整轮扫描失败。
  assert.equal(WINDOWS_SCP_TIMEOUT_MS, 60_000);
});

test('git scan failures turn into device alerts, per-repo fetch failures do not', () => {
  // 这一条就是本 PR 让 status 从 OK 变 ATTENTION 的地方，删掉映射就不会变红。
  assert.deepEqual(collectGitScanAlerts({ 'm1-max': { error: 'timeout' } }), [
    '设备 m1-max 的 Git 扫描失败：timeout',
  ]);
  // macOS 正常结果：逐仓 fetch-failed 留在 errors 里，不刷告警。
  assert.deepEqual(
    collectGitScanAlerts({ 'm1-max': { ffUpdated: [], cleanUpToDate: 18, errors: [{ name: 'Project PR Demos', reason: 'fetch-failed' }] } }),
    [],
  );
  // Windows 的整机失败藏在逐仓对象里，也要报出来。
  assert.deepEqual(
    collectGitScanAlerts({
      'praise-playstation': {
        'review-pr': { action: 'uptodate', head: 'abc' },
        'ai-workspace': { action: 'bundle-scp-failed', error: 'scp: timeout' },
      },
    }),
    ['设备 praise-playstation 的 ai-workspace Git 同步失败：scp: timeout'],
  );
  assert.deepEqual(collectGitScanAlerts({ 'praise-playstation': { 'cindy-mivo-plugin': { action: 'bundle-synced', head: 'x' } } }), []);
  // 空字符串不算失败，避免把「没写原因」当成告警。
  assert.deepEqual(collectGitScanAlerts({ 'm4-pro': { error: '' } }), []);
  assert.deepEqual(collectGitScanAlerts({}), []);
});

test('Windows 每个因未提交改动跳过的分发仓告警一次，恢复后不再告警', () => {
  assert.deepEqual(collectGitScanAlerts({
    win: {
      'ai-workspace': { action: 'dirty-skipped' },
      'review-pr': { action: 'dirty-skipped' },
      other: { action: 'dirty-skipped' },
    },
  }), [
    '设备 win 的 ai-workspace 有未提交改动，本轮没有更新',
    '设备 win 的 review-pr 有未提交改动，本轮没有更新',
  ]);
  assert.deepEqual(collectGitScanAlerts({
    win: { 'ai-workspace': { action: 'bundle-synced' }, 'review-pr': { action: 'uptodate' } },
  }), []);
});

test('macOS 只对跳过的工作台仓按设备告警，给出未提交或所在分支原因', () => {
  assert.deepEqual(collectGitScanAlerts({
    mac1: { dirtySkipped: ['Project ClaudeHome', 'other'] },
    mac2: { branchSkipped: [{ name: 'other', branch: 'dev' }, { name: 'Project ClaudeHome', branch: 'fix/demo' }] },
    mac3: { dirtySkipped: ['other'], branchSkipped: [{ name: 'Project ClaudeHome-copy', branch: 'dev' }] },
  }), [
    '设备 mac1 的 Project ClaudeHome 有未提交改动，本轮没有更新',
    '设备 mac2 的 Project ClaudeHome 当前分支为 fix/demo，本轮没有更新',
  ]);
  assert.deepEqual(collectGitScanAlerts({ mac1: { dirtySkipped: [], branchSkipped: [] } }), []);
});

test('document scan timeout leaves room for a loaded machine', () => {
  // m2-air 上工作区扫描 17s、Obsidian〔1.4 万份〕34s，它跑着 Cindy/ego 时 load 3.6–7.6，
  // 旧的 60s 上限把整轮同步打成 ATTENTION；这条断言就是防它被改回小值。
  assert.ok(MANIFEST_SCAN_TIMEOUT_MS >= 180_000, `manifest scan timeout too small: ${MANIFEST_SCAN_TIMEOUT_MS}`);
  assert.ok(MANIFEST_SCAN_TIMEOUT_MS > 60_000);
});

test('buildCindyCloudDenySyncScript writes Claude and Antigravity deny locks without proxy keys', () => {
  const script = buildCindyCloudDenySyncScript(['Read(~/.config/agent-secret*/**)', 'Read(~/.config/Cindy*/**)'], { dryRun: true });
  assert.match(script, /\.claude/);
  assert.match(script, /antigravity-cli/);
  assert.equal(script.includes('18080'), false);
  assert.match(script, /DRY = True/);
});

const TEST_MODEL_GROUPS_OWNER_ID = '0000000000000000000a';
function withTestModelGroupsLocalValues(t, root) {
  const lvPath = join(root, 'test-local-values.json');
  writeFileSync(
    lvPath,
    JSON.stringify({
      owner_ids: { cindy: TEST_MODEL_GROUPS_OWNER_ID },
      device_ids: {
        'google-cloud': 'a'.repeat(64),
        'bwh-la': 'b'.repeat(64),
        'sg-google': 'e'.repeat(64),
        'sg-cindy': 'f'.repeat(64),
        'praise-playstation': 'c'.repeat(64),
        'm4-pro': 'd'.repeat(64),
      },
    }),
    'utf8',
  );
  const prev = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = lvPath;
  t.after(() => {
    if (prev === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prev;
  });
}

test('MODEL_GROUPS_ONLY_DEVICES replaces cindy-cloud with sg-cindy (sshHost cindy-sg-cindy, syncDeny=true, domesticOnly routes, not deferred)', async (t) => {
  const { syncModelGroupsOnlyDeviceAsync } = await import('./sync-fleet.mjs');
  const root = mkdtempSync(join(tmpdir(), 'sg-cindy-roster-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withTestModelGroupsLocalValues(t, root);

  assert.deepEqual(MODEL_GROUPS_ONLY_DEVICES, [
    {
      id: 'sg-cindy',
      sshHost: 'cindy-sg-cindy',
      configDirs: ['/home/ubuntu/.config/Cindy', '/home/ubuntu/.config/CindyGlobal'],
    },
  ]);
  assert.equal(DEFERRED_MODEL_GROUPS_DEVICES.size, 0);
  assert.equal(DEFERRED_MODEL_GROUPS_DEVICES.has('cindy-cloud'), false);
  assert.equal(DEFERRED_MODEL_GROUPS_DEVICES.has('sg-cindy'), false);

  // syncAllModelGroupsOnlyAsync wires syncDeny: true for sg-cindy and surfaces connection outages as alerts (not notices).
  const calls = [];
  const outage = {
    online: false,
    error: '读取失败，不写入：ssh: connect to host cindy-sg-cindy port 22: Operation timed out',
    connectionFailureOnly: true,
  };
  const allRes = await syncAllModelGroupsOnlyAsync({
    dryRun: false,
    nowMs: 1_700_000_000_000,
    syncDevice: async (dev, opts) => {
      calls.push({ dev, opts });
      return outage;
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].dev.id, 'sg-cindy');
  assert.equal(calls[0].dev.sshHost, 'cindy-sg-cindy');
  assert.equal(calls[0].opts.syncDeny, true);
  assert.deepEqual(allRes.notices, []);
  assert.equal(allRes.alerts.length, 1);
  assert.match(allRes.alerts[0], /sg-cindy 同步未完成/);

  // In-memory SSH mock verifies domesticOnly route payload and syncDeny invocation on sg-cindy (cross-platform).
  const targetFile = `/home/ubuntu/.config/Cindy/owners/${TEST_MODEL_GROUPS_OWNER_ID}/model-groups.json`;
  const writes = [];
  const denyScripts = [];
  const mockRemote = /** @param {string} script @param {{input?:string}} [options] */ async (script, { input } = {}) => {
    if (script.includes('@@FILE')) {
      return { ok: true, stdout: `@@FILE ${targetFile} MISSING\n`, stderr: '' };
    }
    if (script.includes('.tmp-fleet')) {
      writes.push({ script, input });
      return { ok: true, stdout: 'verified', stderr: '' };
    }
    if (script.trim() === 'python3 -') {
      denyScripts.push(input);
      return {
        ok: true,
        stdout: JSON.stringify([
          { path: '/home/ubuntu/.claude/settings.json', action: 'updated', count: 2 },
          { path: '/home/ubuntu/.gemini/antigravity-cli/settings.json', action: 'updated', count: 2 },
        ]),
        stderr: '',
      };
    }
    return { ok: false, stdout: '', stderr: `unexpected script: ${script}` };
  };

  const synced = await syncModelGroupsOnlyDeviceAsync(MODEL_GROUPS_ONLY_DEVICES[0], {
    syncDeny: true,
    runRemote: mockRemote,
  });
  assert.equal(synced.error, undefined);
  assert.equal(synced.online, true);
  assert.deepEqual(synced.routes, ['praise-handtest']);
  assert.equal(writes.length, 1);
  const writtenJson = JSON.parse(writes[0].input);
  assert.deepEqual(writtenJson.routes.map((r) => r.id), ['praise-handtest']);
  for (const route of writtenJson.routes) {
    for (const c of route.candidates) {
      assert.equal(c.providerId, 'xd', `sg-cindy domesticOnly must only use xd provider, got ${c.providerId}`);
      assert.match(c.model, /^(?:deepseek\/|qwen\/|minimax\/|xiaomi\/mimo|z-ai\/glm|tencent\/hy)/i);
      assert.doesNotMatch(c.model, /claude|gemini|gpt/i);
    }
  }
  assert.equal(denyScripts.length, 1);
  assert.match(denyScripts[0], /Read\(~\/\.config\/Cindy\*\/\*\*\)/);
  assert.match(denyScripts[0], /Read\(~\/\.ssh\/\*\*\)/);
  assert.equal(synced.denyResults.length, 2);

  // Non-sg-cindy devices must not run the sg-cindy deny sync even if syncDeny: true is passed.
  const otherDenyCalls = [];
  const otherRes = await syncModelGroupsOnlyDeviceAsync(
    { id: 'bwh-la', sshHost: 'bwh-la', configDirs: ['/home/ubuntu/.config/Cindy'] },
    {
      syncDeny: true,
      runRemote: async (script) => {
        if (script.trim() === 'python3 -') {
          otherDenyCalls.push(script);
          return { ok: true, stdout: '[]', stderr: '' };
        }
        return { ok: true, stdout: '', stderr: '' };
      },
    },
  );
  assert.equal(otherRes.denyResults, undefined);
  assert.equal(otherDenyCalls.length, 0);
});

test('syncModelGroupsOnlyDeviceAsync with syncDeny writes Claude and Antigravity deny locks into isolated denyHome for sg-cindy', async (t) => {
  const { syncModelGroupsOnlyDeviceAsync } = await import('./sync-fleet.mjs');
  const root = mkdtempSync(join(tmpdir(), 'sg-cindy-deny-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withTestModelGroupsLocalValues(t, root);
  const cindyDir = join(root, '.config', 'Cindy');
  const ownerDir = join(cindyDir, 'owners', TEST_MODEL_GROUPS_OWNER_ID);
  mkdirSync(ownerDir, { recursive: true });
  const dev = { id: 'sg-cindy', sshHost: 'cindy-sg-cindy', configDirs: [cindyDir] };
  const runRemote = /** @param {string} script @param {{input?:string}} [options] */ async (script, { input } = {}) => {
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', input: input ?? '' });
    return { ok: r.status === 0, stdout: r.stdout, stderr: r.stderr };
  };
  const res = await syncModelGroupsOnlyDeviceAsync(dev, { syncDeny: true, denyHome: root, runRemote });
  assert.equal(res.error, undefined);
  assert.deepEqual(res.routes, ['praise-handtest']);
  assert.equal(res.denyResults.length, 2);
  const claudeCfg = JSON.parse(readFileSync(join(root, '.claude', 'settings.json'), 'utf8'));
  const agyCfg = JSON.parse(readFileSync(join(root, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  assert.ok(claudeCfg.permissions.deny.includes('Read(~/.claude/cindy-long-lived-token*)'));
  assert.ok(agyCfg.permissions.deny.includes('Read(~/.config/Cindy*/**)'));
  assert.equal(JSON.stringify(claudeCfg).includes('18080'), false);
});

test('sg-cindy deny sync still runs when Cindy owner dir is absent, preserves corrupt JSON, and surfaces errors', async (t) => {
  const { syncModelGroupsOnlyDeviceAsync } = await import('./sync-fleet.mjs');
  const root = mkdtempSync(join(tmpdir(), 'sg-cindy-edge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withTestModelGroupsLocalValues(t, root);
  const emptyCindyDir = join(root, 'empty-cindy');
  mkdirSync(emptyCindyDir, { recursive: true });
  const dev = { id: 'sg-cindy', sshHost: 'cindy-sg-cindy', configDirs: [emptyCindyDir] };
  const runRemote = /** @param {string} script @param {{input?:string}} [options] */ async (script, { input } = {}) => {
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', input: input ?? '' });
    return { ok: r.status === 0, stdout: r.stdout, stderr: r.stderr };
  };

  const resA = await syncModelGroupsOnlyDeviceAsync(dev, { syncDeny: true, denyHome: root, runRemote });
  assert.equal(resA.action, 'skipped-no-cindy-data');
  assert.equal(resA.error, undefined);
  assert.equal(resA.denyResults.length, 2);
  assert.ok(existsSync(join(root, '.claude', 'settings.json')));
  assert.ok(existsSync(join(root, '.gemini', 'antigravity-cli', 'settings.json')));

  const claudeSettings = join(root, '.claude', 'settings.json');
  const rawJsonc = '{\n  // keep me\n  "localFlag": 1\n}\n';
  writeFileSync(claudeSettings, rawJsonc, 'utf8');
  const resB = await syncModelGroupsOnlyDeviceAsync(dev, { syncDeny: true, denyHome: root, runRemote });
  assert.equal(readFileSync(claudeSettings, 'utf8'), rawJsonc, 'corrupt JSON file must not be overwritten');
  assert.ok(resB.error && resB.error.includes('禁读锁同步失败'), `expected top-level error, got: ${resB.error}`);

  const failPythonRemote = async (script, opts) => {
    if (script.trim() === 'python3 -') return { ok: false, stdout: '', stderr: 'python3: command not found' };
    return runRemote(script, opts);
  };
  const resC = await syncModelGroupsOnlyDeviceAsync(dev, { syncDeny: true, denyHome: root, runRemote: failPythonRemote });
  assert.ok(resC.error && resC.error.includes('禁读锁同步失败'), `expected top-level error on ssh/python failure, got: ${resC.error}`);
});

test('sg-cindy deny sync runs despite model-groups read/JSON failure, tightens 0644->0600, and redacts corrupt JSON snippets', async (t) => {
  const { syncModelGroupsOnlyDeviceAsync } = await import('./sync-fleet.mjs');
  const { chmodSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'sg-cindy-r2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withTestModelGroupsLocalValues(t, root);
  const cindyDir = join(root, 'cindy-data');
  const ownerDir = join(cindyDir, 'owners', TEST_MODEL_GROUPS_OWNER_ID);
  mkdirSync(ownerDir, { recursive: true });
  writeFileSync(join(ownerDir, 'model-groups.json'), '{ corrupt model-groups', 'utf8');
  const dev = { id: 'sg-cindy', sshHost: 'cindy-sg-cindy', configDirs: [cindyDir] };
  const runRemote = /** @param {string} script @param {{input?:string}} [options] */ async (script, { input } = {}) => {
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', input: input ?? '' });
    return { ok: r.status === 0, stdout: r.stdout, stderr: r.stderr };
  };

  // Case A: corrupt model-groups.json -> deny sync STILL executes and populates both settings files
  const resA = await syncModelGroupsOnlyDeviceAsync(dev, { syncDeny: true, denyHome: root, runRemote });
  assert.ok(resA.error && resA.error.includes('解析失败'), `expected model-groups parse error, got: ${resA.error}`);
  assert.equal(resA.denyResults.length, 2);
  assert.ok(existsSync(join(root, '.claude', 'settings.json')));
  assert.ok(existsSync(join(root, '.gemini', 'antigravity-cli', 'settings.json')));

  // Case B: loosen to 0644 when content is already up-to-date -> rerun tightens back to 0600
  if (process.platform !== 'win32') {
    const cs = join(root, '.claude', 'settings.json');
    chmodSync(cs, 0o644);
    const resB = await syncModelGroupsOnlyDeviceAsync(dev, { syncDeny: true, denyHome: root, runRemote });
    assert.equal(statSync(cs).mode & 0o777, 0o600);
    assert.ok(resB.denyResults.some((r) => r.action === 'chmod-0600'));
  }

  // Case C: model-groups read command fails (non-zero) -> deny sync STILL executes
  const failReadRemote = async (script, opts) => {
    if (script.trim() !== 'python3 -') return { ok: false, stdout: '', stderr: 'read-cmd-failed' };
    return runRemote(script, opts);
  };
  const resC = await syncModelGroupsOnlyDeviceAsync(dev, { syncDeny: true, denyHome: root, runRemote: failReadRemote });
  assert.ok(resC.error && resC.error.includes('读取失败'));
  assert.equal(resC.denyResults.length, 2);

  // Case D: corrupt claude settings with sentinel secret -> error message must NOT leak sentinel
  const sentinel = 'CLOUD_SECRET_SENTINEL_7766';
  writeFileSync(join(root, '.claude', 'settings.json'), `{ bad ${sentinel} }`, 'utf8');
  const resD = await syncModelGroupsOnlyDeviceAsync(dev, { syncDeny: true, denyHome: root, runRemote: failReadRemote });
  assert.equal(resD.error.includes(sentinel), false, 'sg-cindy alert must never leak raw config snippet');
  assert.ok(resD.denyResults.some((r) => r.action === 'error' && r.error.startsWith('invalid-json')));
});

// ── Post-sync selfcheck (B1, #144) ───────────────────────────────────────────

const SELFCHECK_MARK = '__FLEET_SELFCHECK__';
const EXPECTED_CODEX_MODEL = JSON.parse(readFileSync(join(REPO_ROOT, 'codex', 'config.shared.json'), 'utf8')).topLevel.model;
const PERMISSION_MARKER = 'Permission rules that may not work as written';
const CLAUDE_DOCTOR_OK = [
  'Claude Code doctor',
  '',
  'Running: native (2.1.322)',
  'Search: OK (bundled)',
  '',
  'No installation issues found.',
].join('\n');
const CLAUDE_DOCTOR_BAD_RULES = [
  'Claude Code doctor',
  '',
  'Running: native (2.1.322)',
  '',
  PERMISSION_MARKER,
  '- Permission allow rule (/Users/x/.claude/settings.json): Write(/.claude/**) is not matched by file permission checks — only Edit(path) rules are.',
  '- Permission allow rule (/Users/x/.claude/settings.json): Write(**/.claude/**) is not matched by file permission checks — only Edit(path) rules are.',
  '',
  'No installation issues found.',
].join('\n');

// Real `codex doctor --json` mcp.config details (codex 0.167.1): count keys hold digit strings; a server with one
// issue holds a string, a server with two or more holds an array.
const MCP_COUNT_KEYS = { 'configured servers': '8', 'disabled servers': '1', 'stdio servers': '7', 'streamable_http servers': '1' };
const MCP_NODE_REPL_DETAILS = {
  ...MCP_COUNT_KEYS,
  node_repl: [
    'env var BROWSER_USE_ACCESS_EXECUTOR_ID is not set',
    'env var BROWSER_USE_ACCESS_PIPE_PATH is not set',
    'env var BROWSER_USE_ACCESS_VERIFYING_IDENTITY is not set',
  ],
};
const mcpCheck = (details) => ({
  'mcp.config': { id: 'mcp.config', status: 'warning', summary: 'MCP configuration has optional issues', details },
});

function codexDoctorJson(extraChecks = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    overallStatus: 'warning',
    checks: {
      'config.load': { id: 'config.load', status: 'ok', summary: 'config loaded', details: {} },
      'network.websocket_reachability': { id: 'network.websocket_reachability', status: 'warning', summary: 'ws failed' },
      'state.rollout_db_parity': {
        id: 'state.rollout_db_parity', status: 'warning', summary: 'rollout files and state DB thread inventory differ', details: {},
      },
      'mcp.config': {
        id: 'mcp.config',
        status: 'warning',
        summary: 'MCP configuration has optional issues',
        details: MCP_NODE_REPL_DETAILS,
      },
      ...extraChecks,
    },
  });
}

function fakeSelfcheckStdout({
  claude = CLAUDE_DOCTOR_OK,
  claudeRc = '0',
  codex = codexDoctorJson(),
  codexRc = '0',
  config = `model = "${EXPECTED_CODEX_MODEL}"\n`,
  claudeVersion = '2.1.322 (Claude Code)',
  tools = ['claude', 'codex'],
} = {}) {
  const block = (name, bin, body, rc) => `${SELFCHECK_MARK} begin ${name} ${bin}\n${body}\n\n${SELFCHECK_MARK} end ${name} ${rc}\n`;
  let out = 'zsh: some login noise\n';
  if (tools.includes('claude')) out += block('claudeversion', '', claudeRc === 'missing' ? '' : claudeVersion, claudeRc === 'missing' ? 'missing' : '0');
  if (tools.includes('claude')) out += block('claude', claudeRc === 'missing' ? '' : '/Users/x/.local/bin/claude', claudeRc === 'missing' ? '' : claude, claudeRc);
  if (tools.includes('codex')) {
    out += block('codex', codexRc === 'missing' ? '' : '/Users/x/.local/bin/codex', codexRc === 'missing' ? '' : codex, codexRc);
    out += block('codexconfig', '', config, '0');
  }
  return out;
}

// Fake transport for all 5 personal devices: probes succeed, the selfcheck script gets `answers[deviceId]`.
function healthyIrisProbe() {
  const head = '1'.repeat(40);
  return { ok: true, stdout: JSON.stringify({
    status: 'ok', compatible: true, effective_mode: 'off', workspace: { head }, iris: { head },
  }) };
}

function fakeFleetSelfcheckExec(answers, seen = []) {
  return async (command, args, options = {}) => {
    const windows = command === 'ssh' && options.input !== undefined;
    const script = windows ? options.input : args.at(-1);
    const host = windows ? args.at(-1) : args.at(-2);
    if (windows ? script.endsWith('echo READY\n') : script.endsWith('echo READY')) return { ok: true, stdout: 'READY' };
    if (script.includes('FLEET_IRIS_CHECK=1;')) return healthyIrisProbe();
    if (script.includes(SELFCHECK_MARK)) {
      const dev = FLEET_DEVICES.find((d) => d.sshHost === host);
      seen.push({ id: dev.id, script });
      const answer = answers[dev.id] ?? {};
      return { ok: true, stdout: fakeSelfcheckStdout({ ...answer, tools: dev.os === 'win32' ? ['claude'] : ['claude', 'codex'] }) };
    }
    if (script.includes('check-workspace-roots.mjs') || script.includes('check-projects-compliance.sh') || script.includes('install-pre-commit-hooks.sh')) {
      return { ok: true, status: 0, stdout: 'OK\n', stderr: '' };
    }
    return { ok: true, stdout: '{}' };
  };
}

test('PC on the slow DERP link gets ConnectTimeout=30 and a 33 s probe; other devices keep 5 s / 8 s (#145)', async (t) => {
  assert.equal(sshConnectTimeoutFor('praise-playstation'), 30);
  assert.equal(probeTimeoutMsFor('praise-playstation'), 33_000);
  for (const id of ['m1-max', 'm2-air', 'm4-pro', 'm3max', 'praise-cloud', 'bwh-la', 'praise-cloud-sg']) {
    assert.equal(sshConnectTimeoutFor(id), 5, id);
    assert.equal(probeTimeoutMsFor(id), 8_000, id);
  }

  const calls = [];
  const inner = fakeFleetSelfcheckExec({});
  const record = async (command, args, options = {}) => {
    const windows = options.input !== undefined;
    const script = windows ? options.input : args.at(-1);
    const host = windows ? args.at(-1) : args.at(-2);
    calls.push({ host, script, connect: args.find((a) => a.startsWith('ConnectTimeout=')), timeout: options.timeout });
    return inner(command, args, options);
  };
  await runSelfcheckOnly({ selfId: 'fixture', execFile: record, sleep: async () => {} });
  const probes = calls.filter((c) => /echo READY\n?$/.test(c.script));
  assert.equal(probes.length, 5);
  for (const probe of probes) {
    const dev = FLEET_DEVICES.find((d) => d.sshHost === probe.host);
    const pc = dev.id === 'praise-playstation';
    assert.equal(probe.connect, pc ? 'ConnectTimeout=30' : 'ConnectTimeout=5', dev.id);
    assert.equal(probe.timeout, pc ? 33_000 : 8_000, dev.id);
  }
  const selfchecks = calls.filter((c) => c.script.includes(SELFCHECK_MARK));
  assert.equal(selfchecks.length, 5);
  for (const call of selfchecks) {
    const pc = call.host === 'praise-win-bash';
    assert.equal(call.timeout, pc ? 175_000 : 150_000, call.host);
  }

  // A full Windows dry run: every ssh / scp to the PC carries the raised connect timeout and +25 s step budget.
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-slow-link-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const pcCalls = [];
  const windows = FLEET_DEVICES.find((d) => d.id === 'praise-playstation');
  await runFleetSync({
    stateDir, devices: [windows], selfId: 'fixture', dryRun: true, skipGateways: true, skipObsidian: true,
    sleep: async () => {},
    execFile: async (command, args, options = {}) => {
      if (command === 'ssh' || command === 'scp') pcCalls.push({ command, args, timeout: options.timeout });
      const probing = command === 'ssh' && options.input?.endsWith('echo READY\n');
      return { ok: true, stdout: probing ? 'READY' : '{}' };
    },
  });
  assert.ok(pcCalls.some((c) => c.command === 'scp'), 'dry run uploads to the PC');
  for (const call of pcCalls) {
    assert.ok(call.args.includes('ConnectTimeout=30'), call.args.join(' '));
    assert.ok(!call.args.includes('ConnectTimeout=5'), call.args.join(' '));
    assert.ok(call.timeout >= 33_000, call.command + ' ' + call.timeout);
  }
});

test('selfcheck rollup: bad permission rules fail that device and raise an alert with the doctor wording', async () => {
  const judges = await loadSelfcheckJudges();
  const mac = FLEET_DEVICES.find((d) => d.id === 'm2-air');
  const bad = evaluateDeviceSelfcheck(mac, parseSelfcheckOutput(fakeSelfcheckStdout({ claude: CLAUDE_DOCTOR_BAD_RULES })), {
    expectedModel: EXPECTED_CODEX_MODEL, judges,
  });
  const good = evaluateDeviceSelfcheck(mac, parseSelfcheckOutput(fakeSelfcheckStdout()), { expectedModel: EXPECTED_CODEX_MODEL, judges });
  const { selfcheck, alerts } = summarizeFleetSelfcheck({ 'm2-air': bad, 'm1-max': good });
  assert.equal(selfcheck['m2-air'].status, 'fail');
  assert.equal(selfcheck['m2-air'].tools.claude.status, 'fail');
  assert.equal(selfcheck['m2-air'].tools.codex.status, 'pass');
  assert.equal(selfcheck['m1-max'].status, 'pass');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /m2-air/);
  assert.ok(alerts[0].includes(PERMISSION_MARKER), alerts[0]);
  assert.ok(alerts[0].includes('Write(/.claude/**)'), alerts[0]);
  // Runtime-only Codex warnings stay visible as notes but do not fail the device.
  assert.deepEqual(selfcheck['m1-max'].tools.codex.notes.map((n) => n.split(':')[0]), ['state.rollout_db_parity', 'mcp.config']);
});

test('selfcheck judges Codex: missing binary, config warnings, other warnings, wrong model, empty checks and timeouts fail', async () => {
  const judges = await loadSelfcheckJudges();
  const mac = FLEET_DEVICES.find((d) => d.id === 'm1-max');
  const judge = (opts) => evaluateDeviceSelfcheck(mac, parseSelfcheckOutput(fakeSelfcheckStdout(opts)), {
    expectedModel: EXPECTED_CODEX_MODEL, judges,
  }).tools;
  assert.deepEqual(judge({ codexRc: 'missing' }).codex, { status: 'fail', issues: ['找不到 codex 命令（应安装）'] });
  assert.deepEqual(judge({ claudeRc: 'missing' }).claude, { status: 'fail', issues: ['找不到 claude 命令（应安装）'] });
  const unknownKeys = judge({
    codex: codexDoctorJson({
      'config.load': {
        id: 'config.load', status: 'warning', summary: 'config loaded',
        details: { 'startup warning': 'Codex is ignoring 1 unrecognized configuration settings.\n  `disable_response_storage` is ignored.' },
      },
    }),
  }).codex;
  assert.equal(unknownKeys.status, 'fail');
  assert.match(unknownKeys.issues[0], /^config\.load: warning .*disable_response_storage/);
  const mcpNonEnv = judge({
    codex: codexDoctorJson({
      ...mcpCheck({ ...MCP_COUNT_KEYS, srv: 'stdio command "foo" is not resolvable (not found on PATH)' }),
    }),
  }).codex;
  assert.equal(mcpNonEnv.status, 'fail');
  assert.equal(judge({ config: 'model = "some-other-model"\n' }).codex.status, 'fail');
  // Lead ruling 23799683c9518594: only two runtime warnings are let through, each a note; the rest still fail.
  const healthy = judge({}).codex;
  assert.equal(healthy.status, 'pass');
  assert.deepEqual(healthy.notes, [
    'state.rollout_db_parity: warning (rollout files and state DB thread inventory differ)',
    'mcp.config: warning (MCP configuration has optional issues)',
  ]);
  const mcpOtherVar = judge({
    codex: codexDoctorJson({
      'mcp.config': {
        id: 'mcp.config', status: 'warning', summary: 'x',
        details: { node_repl: ['env var BROWSER_USE_ACCESS_PIPE_PATH is not set', 'env var GITHUB_TOKEN is not set'] },
      },
    }),
  }).codex;
  assert.equal(mcpOtherVar.status, 'fail');
  assert.match(mcpOtherVar.issues.join('\n'), /^mcp\.config: warning/m);
  // BUILD ruling b575f31835c84cab: CODEX_APP_RUNTIME_CLI_PATH (desktop-app only) joins BROWSER_USE_*, nothing else.
  assert.equal(judge({
    codex: codexDoctorJson({
      'mcp.config': {
        id: 'mcp.config', status: 'warning', summary: 'x',
        details: { node_repl: ['env var BROWSER_USE_ACCESS_PIPE_PATH is not set', 'env var CODEX_APP_RUNTIME_CLI_PATH is not set'] },
      },
    }),
  }).codex.status, 'pass');
  assert.equal(judge({
    codex: codexDoctorJson({
      'mcp.config': {
        id: 'mcp.config', status: 'warning', summary: 'x',
        details: { ...MCP_COUNT_KEYS, node_repl: 'env var CODEX_APP_RUNTIME_CLI_PATH_EXTRA is not set' },
      },
    }),
  }).codex.status, 'fail');
  // Merge-review fix: a single issue is a string, so another server's one-line fault next to the desktop-only
  // node_repl array must fail, and a lone desktop-only string must pass.
  const otherServer = judge({
    codex: codexDoctorJson(mcpCheck({
      ...MCP_NODE_REPL_DETAILS,
      badone: 'stdio command "definitely-not-a-command-xyz" is not resolvable (not found on PATH)',
    })),
  }).codex;
  assert.equal(otherServer.status, 'fail');
  assert.match(otherServer.issues.join('\n'), /^mcp\.config: warning/m);
  assert.equal(judge({
    codex: codexDoctorJson(mcpCheck({
      ...MCP_COUNT_KEYS,
      github: 'env var GITHUB_TOKEN is not set',
      fetcher: 'optional reachability failed',
    })),
  }).codex.status, 'fail');
  const loneBrowserUse = judge({
    codex: codexDoctorJson(mcpCheck({ ...MCP_COUNT_KEYS, node_repl: 'env var BROWSER_USE_ACCESS_PIPE_PATH is not set' })),
  }).codex;
  assert.equal(loneBrowserUse.status, 'pass');
  assert.ok(loneBrowserUse.notes.some((n) => n.startsWith('mcp.config: warning')), JSON.stringify(loneBrowserUse.notes));
  assert.equal(judge({
    codex: codexDoctorJson(mcpCheck({ ...MCP_COUNT_KEYS, node_repl: 'env var CODEX_APP_RUNTIME_CLI_PATH is not set' })),
  }).codex.status, 'pass');
  // Unexpected shapes fail closed.
  for (const odd of [[], { nested: 'x' }, 3, null]) {
    assert.equal(judge({ codex: codexDoctorJson(mcpCheck({ ...MCP_COUNT_KEYS, srv: odd })) }).codex.status, 'fail', JSON.stringify(odd));
  }
  assert.equal(judge({ codex: codexDoctorJson(mcpCheck({ ...MCP_COUNT_KEYS })) }).codex.status, 'fail');
  const rolloutFail = judge({
    codex: codexDoctorJson({
      'state.rollout_db_parity': { id: 'state.rollout_db_parity', status: 'fail', summary: 'db unreadable', details: {} },
    }),
  }).codex;
  assert.equal(rolloutFail.status, 'fail');
  assert.match(rolloutFail.issues.join('\n'), /^state\.rollout_db_parity: fail/m);
  const otherWarning = judge({
    codex: codexDoctorJson({ 'app_server.status': { id: 'app_server.status', status: 'warning', summary: 'socket is stale' } }),
  }).codex;
  assert.equal(otherWarning.status, 'fail');
  assert.equal(judge({ codex: JSON.stringify({ checks: {} }) }).codex.status, 'fail');
  assert.equal(judge({ codex: 'not json' }).codex.status, 'fail');
  const hung = judge({ claudeRc: '143', claude: '', claudeVersion: '2.1.168 (Claude Code)' }).claude;
  assert.equal(hung.status, 'fail');
  assert.equal(hung.issues[0], 'claude doctor 超时无输出（超过 45 秒，claude --version：2.1.168 (Claude Code)）');
  assert.equal(hung.version, '2.1.168 (Claude Code)');
  assert.equal(judge({ claude: '' }).claude.status, 'fail');
  assert.deepEqual(judge({ claudeRc: '1', claude: 'Error: corrupt settings.json' }).claude.issues, ['claude doctor 退出码 1：Error: corrupt settings.json']);
  assert.equal(judge({ claudeRc: '126', claude: 'bad interpreter' }).claude.status, 'fail');
  // A partial TUI frame from an old claude that was killed must not pass just because the marker is absent.
  assert.equal(judge({ claudeRc: '137', claude: 'Checking Remote Control eligibility…' }).claude.status, 'fail');
});

test('selfcheck (#145 SC7): a Mac whose codex doctor cannot read the macOS security log stays pass, keeps a note, fleet is OK', async () => {
  const unavailable = 'recent macos security enforcement history was unavailable';
  const codex = (extra) => codexDoctorJson({ 'desktop.security.enforcement': { id: 'desktop.security.enforcement', details: {}, ...extra } });
  const report = await runSelfcheckOnly({
    selfId: 'fixture',
    execFile: fakeFleetSelfcheckExec({ m3max: { codex: codex({ status: 'warning', summary: unavailable }) } }),
    sleep: async () => {},
  });
  assert.equal(report.status, 'OK', report.alerts.join('\n'));
  assert.deepEqual(report.alerts, []);
  assert.equal(report.selfcheck.m3max.status, 'pass');
  assert.equal(report.selfcheck.m3max.tools.codex.status, 'pass');
  assert.ok(
    report.selfcheck.m3max.tools.codex.notes.includes(`desktop.security.enforcement: warning (${unavailable})`),
    JSON.stringify(report.selfcheck.m3max.tools.codex),
  );

  const failed = await runSelfcheckOnly({
    selfId: 'fixture',
    execFile: fakeFleetSelfcheckExec({
      m3max: { codex: codex({ status: 'warning', summary: 'the desktop application failed macos security assessments' }) },
    }),
    sleep: async () => {},
  });
  assert.equal(failed.status, 'ATTENTION');
  assert.equal(failed.selfcheck.m3max.tools.codex.status, 'fail');
  assert.ok(failed.alerts.some((a) => a.includes('m3max') && a.includes('desktop.security.enforcement')), failed.alerts.join('\n'));
});

test('selfcheck (#971): unavailable desktop assessment is noted for warning and alerts for fail', async () => {
  const id = 'desktop.security.enforcement';
  const summary = 'the desktop security assessment was unavailable';
  const run = (status) => runSelfcheckOnly({
    selfId: 'fixture',
    execFile: fakeFleetSelfcheckExec({
      m3max: { codex: codexDoctorJson({ [id]: { id, status, summary, details: {} } }) },
    }),
    sleep: async () => {},
  });

  const report = await run('warning');
  assert.equal(report.status, 'OK');
  assert.deepEqual(report.alerts, []);
  const codex = report.selfcheck.m3max.tools.codex;
  assert.equal(codex.status, 'pass');
  assert.ok(codex.notes.includes(`${id}: warning (${summary})`));

  const failed = await run('fail');
  assert.equal(failed.status, 'ATTENTION');
  assert.equal(failed.selfcheck.m3max.tools.codex.status, 'fail');
  assert.ok(failed.alerts.some((alert) => alert.includes('m3max') && alert.includes(id)));
});

test('selfcheck-only entry: 5 healthy devices are OK with PC codex skipped for a reason, and never touch harness', async () => {
  const seen = [];
  const report = await runSelfcheckOnly({ selfId: 'fixture', execFile: fakeFleetSelfcheckExec({}, seen), sleep: async () => {} });
  assert.equal(report.status, 'OK', report.alerts.join('\n'));
  assert.deepEqual(Object.keys(report.selfcheck).sort(), FLEET_DEVICES.map((d) => d.id).sort());
  for (const [id, entry] of Object.entries(report.selfcheck)) {
    assert.equal(entry.status, 'pass', id);
  }
  const pc = report.selfcheck['praise-playstation'];
  assert.equal(pc.tools.codex.status, 'skip');
  assert.equal(pc.tools.claude.version, '2.1.322 (Claude Code)');
  assert.ok(pc.tools.claude.bin, 'report names the claude file that ran');
  assert.match(pc.tools.codex.reason, /fleet-topology/);
  assert.equal(seen.length, 5);
  for (const { id, script } of seen) {
    assert.doesNotMatch(script, /apply-harness-live/);
    if (id === 'praise-playstation') {
      assert.match(script, /bash -lc '/);
      assert.match(script, /CindyGlobal\/claude-code\/\*\/claude\.exe/);
      assert.doesNotMatch(script, /codex doctor/);
    } else {
      assert.match(script, /zsh -lic '/);
      assert.match(script, /codex" doctor --json/);
    }
  }

  const broken = await runSelfcheckOnly({
    selfId: 'fixture',
    execFile: fakeFleetSelfcheckExec({ m3max: { codexRc: 'missing' } }),
    sleep: async () => {},
  });
  assert.equal(broken.status, 'ATTENTION');
  assert.equal(broken.selfcheck.m3max.status, 'fail');
  assert.ok(broken.alerts.some((a) => a.includes('m3max') && a.includes('找不到 codex 命令')), broken.alerts.join('\n'));
});

test('full sync writes selfcheck into last_sync_report.json and flips status to ATTENTION on a failing device', async (t) => {
  for (const [name, answers, expected] of /** @type {[string,object,string][]} */ ([
    ['healthy', {}, 'OK'],
    ['bad rules', { m3max: { claude: CLAUDE_DOCTOR_BAD_RULES } }, 'ATTENTION'],
  ])) {
    await t.test(name, async (sub) => {
      const stateDir = mkdtempSync(join(tmpdir(), 'fleet-selfcheck-'));
      sub.after(() => rmSync(stateDir, { recursive: true, force: true }));
      const devices = FLEET_DEVICES.filter((d) => ['m1-max', 'm3max'].includes(d.id));
      const report = await runFleetSync({
        stateDir, devices, selfId: 'fixture', skipGateways: true, skipObsidian: true,
        execFile: fakeFleetSelfcheckExec(answers),
      });
      const written = JSON.parse(readFileSync(join(stateDir, 'last_sync_report.json'), 'utf8'));
      assert.equal(written.status, expected, written.alerts.join('\n'));
      assert.deepEqual(Object.keys(written.selfcheck).sort(), ['m1-max', 'm3max']);
      assert.equal(written.selfcheck['m1-max'].status, 'pass');
      assert.equal(written.selfcheck.m3max.status, expected === 'OK' ? 'pass' : 'fail');
      if (expected === 'ATTENTION') {
        assert.ok(written.alerts.some((a) => a.includes('m3max') && a.includes(PERMISSION_MARKER)), written.alerts.join('\n'));
        assert.match(formatSelfcheckLine(written.selfcheck), /pass=1 fail=1 skip=0\/2 \| 有问题：m3max（claude: Permission rules/);
      }
      assert.equal(report.status, expected);
      assert.deepEqual(Object.keys(report.healthChecks).sort(), ['m1-max', 'm3max']);
      assert.equal(report.healthChecks['m1-max'].workspaceRoots.status, 'pass');
      assert.equal(report.healthChecks.m3max.projectsCompliance.status, 'pass');
    });
  }
});

test('offline devices are recorded as skip with a reason; a dry run does not selfcheck', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-selfcheck-off-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const devices = FLEET_DEVICES.filter((d) => ['m1-max', 'm3max'].includes(d.id));
  const inner = fakeFleetSelfcheckExec({});
  const execFile = async (command, args, options) => {
    if (args.at(-2) === 'm1-max') return { ok: false, status: 255, stderr: 'ssh: connect to host m1-max port 22: Operation timed out' };
    return inner(command, args, options);
  };
  const report = await runFleetSync({ stateDir, devices, selfId: 'fixture', skipGateways: true, skipObsidian: true, execFile });
  assert.equal(report.selfcheck['m1-max'].status, 'skip');
  assert.match(report.selfcheck['m1-max'].reason, /^离线，没跑自检/);
  assert.equal(report.selfcheck.m3max.status, 'pass');
  const dry = await runFleetSync({ stateDir, devices, selfId: 'fixture', dryRun: true, skipGateways: true, skipObsidian: true, execFile });
  assert.equal(dry.selfcheck, undefined);
});

test('selfcheck shell script: watchdog kills a hung doctor, missing tools are reported, output parses', POSIX_BASH_ONLY, (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'fleet-selfcheck-bin-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const pidFile = join(bin, 'claude.pid');
  writeFileSync(join(bin, 'claude'), `#!/bin/bash\nif [ "$1" = --version ]; then echo "2.1.168 (Claude Code)"; exit 0; fi\necho $$ > ${shQuote(pidFile)}\necho "Claude Code doctor"\nexec sleep 30\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'codex'), '#!/bin/bash\necho \'{"checks":{"a":{"id":"a","status":"ok"}}}\'\necho noise >&2\n', { mode: 0o755 });
  const run = (script) => spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: bin, CODEX_HOME: bin },
    timeout: 20_000,
  });
  writeFileSync(join(bin, 'config.toml'), 'model = "m"\n');
  const started = Date.now();
  const res = run(buildSelfcheckScript({ claudeTimeoutS: 1, codexTimeoutS: 5 }));
  assert.equal(res.status, 0, res.stderr);
  assert.ok(Date.now() - started < 10_000, 'watchdog must stop the hung doctor');
  const sections = parseSelfcheckOutput(res.stdout);
  assert.equal(sections.claudeversion.output.trim(), '2.1.168 (Claude Code)');
  assert.equal(sections.claude.rc, '143');
  assert.match(sections.claude.output, /Claude Code doctor/);
  assert.equal(sections.codex.rc, '0');
  assert.deepEqual(JSON.parse(sections.codex.output.trim()).checks.a.status, 'ok');
  assert.equal(sections.codexconfig.output.trim(), 'model = "m"');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);

  assert.doesNotMatch(res.stdout, /Terminated/, 'watchdog job notices must not leak into doctor output');

  // Prereview P2: a silent doctor must not pass on shell noise, and a non-zero exit must fail.
  rmSync(pidFile, { force: true });
  writeFileSync(join(bin, 'claude'), '#!/bin/bash\nif [ "$1" = --version ]; then echo "2.1.322 (Claude Code)"; fi\nexit 0\n', { mode: 0o755 });
  const silent = parseSelfcheckOutput(run(buildSelfcheckScript({ os: 'win32', tools: ['claude'] })).stdout);
  assert.equal(silent.claude.output.trim(), '');
  writeFileSync(join(bin, 'claude'), '#!/bin/bash\necho "Error: corrupt settings.json"; exit 1\n', { mode: 0o755 });
  const crashed = parseSelfcheckOutput(run(buildSelfcheckScript({ os: 'win32', tools: ['claude'] })).stdout);
  assert.equal(crashed.claude.rc, '1');
  rmSync(join(bin, 'codex'));
  const missing = parseSelfcheckOutput(run(buildSelfcheckScript({ tools: ['codex'] })).stdout);
  assert.deepEqual(missing.codex, { bin: '', output: '', rc: 'missing' });
});

test('Mac selfcheck runs claude doctor inside the desktop session, never straight in the SSH shell (#156)', async () => {
  const seen = [];
  await runSelfcheckOnly({ selfId: 'fixture', execFile: fakeFleetSelfcheckExec({}, seen), sleep: async () => {} });
  const macs = FLEET_DEVICES.filter((d) => d.os === 'darwin').map((d) => d.id);
  assert.ok(macs.length > 0);
  for (const { id, script } of seen) {
    if (macs.includes(id)) {
      assert.match(script, /launchctl bootstrap/, id);
      // The SSH shell may only reach `claude doctor` through the job's run.sh, never on its own lines.
      const outside = script.replace(/<<'\\''__FLEET_SC_BODY__'\\''[\s\S]*?\n__FLEET_SC_BODY__/, '');
      assert.notEqual(outside, script, `${id}: the doctor body sits in the job's run.sh heredoc`);
      assert.doesNotMatch(outside, /"\$_claude" doctor/, id);
    } else {
      assert.doesNotMatch(script, /launchctl/, id);
    }
  }
});

test('Mac selfcheck wrapper: desktop job output comes back; without a desktop session claude is skipped (#156)', POSIX_BASH_ONLY, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'fleet-selfcheck-gui-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const tmp = join(bin, 'tmp');
  mkdirSync(tmp);
  writeFileSync(join(bin, 'claude'), '#!/bin/bash\nif [ "$1" = --version ]; then echo "2.1.322 (Claude Code)"; exit 0; fi\necho "Claude Code doctor"\necho "No installation issues found."\n', { mode: 0o755 });
  writeFileSync(join(bin, 'codex'), '#!/bin/bash\necho \'{"checks":{"a":{"id":"a","status":"ok"}}}\'\n', { mode: 0o755 });
  writeFileSync(join(bin, 'config.toml'), 'model = "m"\n');
  // Stand-in for launchctl: `bootstrap` starts the plist's command in the background like RunAtLoad does.
  writeFileSync(join(bin, 'launchctl'), [
    '#!/bin/bash',
    'echo "$*" >> "$FAKE_LAUNCHCTL_LOG"',
    'case "$1" in',
    '  bootstrap)',
    '    [ -n "$FAKE_LAUNCHCTL_FAIL" ] && exit 5',
    '    [ -n "$FAKE_LAUNCHCTL_HANG" ] && exit 0',
    '    cmd=$(sed -n \'s|.*<string>-lic</string><string>\\(.*\\)</string></array>.*|\\1|p\' "$3" | sed \'s/&amp;/\\&/g\')',
    '    bash -c "$cmd" </dev/null >/dev/null 2>&1 &',
    '    exit 0 ;;',
    'esac',
    'exit 0',
  ].join('\n') + '\n', { mode: 0o755 });
  const log = join(bin, 'launchctl.log');
  const script = buildMacGuiSelfcheckScript(
    buildSelfcheckScript({ os: 'darwin' }),
    buildSelfcheckScript({ os: 'darwin', tools: ['codex'] }),
    { waitS: 15, shell: 'bash' },
  );
  const run = (extra) => spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: bin, CODEX_HOME: bin, TMPDIR: tmp, FAKE_LAUNCHCTL_LOG: log, ...extra },
    timeout: 30_000,
  });
  const judges = await loadSelfcheckJudges();
  const mac = FLEET_DEVICES.find((d) => d.id === 'm3max');

  const ok = run({});
  assert.equal(ok.status, 0, ok.stderr);
  const sections = parseSelfcheckOutput(ok.stdout);
  assert.equal(sections.claude.rc, '0');
  assert.match(sections.claude.output, /Claude Code doctor/);
  assert.equal(sections.codex.rc, '0');
  assert.equal(evaluateDeviceSelfcheck(mac, sections, { judges }).tools.claude.status, 'pass');
  const calls = readFileSync(log, 'utf8');
  assert.match(calls, /^bootstrap gui\/\d+ .*job\.plist$/m);
  assert.match(calls, /^bootout gui\/\d+\/com\.praise\.fleet-selfcheck\./m, 'the one-shot job is removed');

  rmSync(log);
  const noGui = run({ FAKE_LAUNCHCTL_FAIL: '1' });
  assert.equal(noGui.status, 0, noGui.stderr);
  const fallback = parseSelfcheckOutput(noGui.stdout);
  assert.equal(fallback.claude.rc, SELFCHECK_NOGUI_RC);
  assert.equal(fallback.claudeversion, undefined, 'claude is not run at all without a desktop session');
  assert.equal(fallback.codex.rc, '0');
  const judged = evaluateDeviceSelfcheck(mac, fallback, { judges });
  assert.equal(judged.tools.claude.status, 'skip');
  assert.match(judged.tools.claude.reason, /没有登录桌面/);
  assert.equal(summarizeFleetSelfcheck({ m3max: judged }).selfcheck.m3max.status, 'pass');
  assert.deepEqual(readdirSync(tmp), [], 'the temp job directory is removed');

  // Review P2: the SSH link dropping (HUP) or a kill (INT / TERM) while waiting must still bootout the job and
  // remove the temp dir. The job never finishes here, so the wrapper is mid-wait when the signal arrives.
  for (const [signal, code] of /** @type {[NodeJS.Signals,number][]} */ ([['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]])) {
    rmSync(log, { force: true });
    const child = spawn('bash', ['-c', script], {
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: bin, CODEX_HOME: bin, TMPDIR: tmp, FAKE_LAUNCHCTL_LOG: log, FAKE_LAUNCHCTL_HANG: '1' },
      stdio: 'ignore',
    });
    const deadline = Date.now() + 10_000;
    while (!(existsSync(log) && readFileSync(log, 'utf8').includes('bootstrap')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(existsSync(log), `${signal}: wrapper reached bootstrap`);
    child.kill(signal);
    const [exitCode] = await once(child, 'exit');
    assert.equal(exitCode, code, signal);
    assert.match(readFileSync(log, 'utf8'), /^bootout gui\/\d+\/com\.praise\.fleet-selfcheck\./m, `${signal}: job is booted out`);
    assert.deepEqual(readdirSync(tmp), [], `${signal}: temp job directory is removed`);
  }
});

test('sync-fleet --help prints usage and exits 0 without syncing; selfcheck is a CLI mode', () => {
  const res = spawnSync(process.execPath, [join(REPO_ROOT, 'sync', 'sync-fleet.mjs'), '--help'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /selfcheck +Read-only/);
  assert.equal(parseCliArgs(['selfcheck', '--json']).mode, 'selfcheck');
  assert.equal(parseCliArgs(['selfcheck', '--json']).json, true);
});

test('SC7: the sync report keeps each device ghBodyGuard result, including rc-file errors', () => {
  const ghBodyGuard = {
    deployedPath: '/Users/x/.claude/shell/gh-body-guard.sh',
    scriptUpdated: false,
    rcFiles: [
      { path: '/Users/x/.zshenv', action: 'unchanged' },
      { path: '/Users/x/.zshrc', action: 'error', error: 'malformed-gh-body-guard-markers' },
    ],
  };
  const entry = harnessReportEntry({
    claudeFilesUpdated: 2,
    claudeSettingsChanged: false,
    agentsSkillLinks: 58,
    modelGroups: { routes: [] },
    rmGuard: { deployedPath: 'kept out of the report' },
    ghBodyGuard,
  });
  assert.deepEqual(entry, {
    claudeFilesUpdated: 2,
    claudeSettingsChanged: false,
    agentsSkillLinks: 58,
    modelGroups: { routes: [] },
    ghBodyGuard,
  });
  assert.deepEqual(harnessReportEntry({ error: 'ssh timeout', ghBodyGuard }), { error: 'ssh timeout' });
});

test('dashboard state cache is written by its single writer: stale copies on other devices never conflict and are overwritten', () => {
  const rel = 'Claude/capabilities/source/scripts/task-dashboard-state/board-sync-state.json';
  assert.equal(singleWriterFor(rel)?.writerId, 'm4-pro');
  // The bare directory (no trailing slash, no file) belongs to the same rule.
  assert.equal(singleWriterFor('Claude/capabilities/source/scripts/task-dashboard-state')?.writerId, 'm4-pro');
  // A sibling path that merely shares the prefix string is not covered.
  assert.equal(singleWriterFor('Claude/capabilities/source/scripts/task-dashboard-state.json'), null);

  // Both devices look "edited since baseline": without the writer rule this is a real conflict.
  const baselines = {
    'm4-pro': { [rel]: { sha256: 'sha-old', mtimeMs: 1000, size: 10 } },
    'm1-max': { [rel]: { sha256: 'sha-old', mtimeMs: 1000, size: 10 } },
  };
  const manifests = {
    'm4-pro': { [rel]: { sha256: 'sha-writer', mtimeMs: 7000, size: 12 } },
    'm1-max': { [rel]: { sha256: 'sha-stale-copy', mtimeMs: 9000, size: 11 } },
  };

  const res = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro'],
    manifests,
    baselines,
    tombstones: {},
    nowMs: 8000,
  });

  assert.equal(res.conflicts.length, 0);
  assert.equal(res.canonical[rel].sha256, 'sha-writer');
  assert.equal(res.canonical[rel].sourceDevice, 'm4-pro');
  assert.deepEqual(res.actions['m1-max'].toReceive, [{ relPath: rel, fromDevice: 'm4-pro', sha256: 'sha-writer' }]);
  assert.equal(res.actions['m4-pro'].toReceive.length, 0);

  // A device that deleted its own copy still gets the writer's version back, with no tombstone.
  const afterDelete = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro'],
    manifests: { 'm4-pro': { [rel]: { sha256: 'sha-writer', mtimeMs: 7000, size: 12 } }, 'm1-max': {} },
    baselines,
    tombstones: {},
    nowMs: 9000,
  });
  assert.equal(afterDelete.conflicts.length, 0);
  assert.equal(afterDelete.actions['m1-max'].toDelete.length, 0);
  assert.equal(afterDelete.actions['m1-max'].toReceive.length, 1);
  assert.deepEqual(afterDelete.nextTombstones, {});
});

test('dashboard state cache deletion is broadcast only when the writer removes it', () => {
  const rel = 'Claude/capabilities/source/scripts/task-dashboard-state/board-sync-state.json';
  const baselines = {
    'm4-pro': { [rel]: { sha256: 'sha-v1', mtimeMs: 1000, size: 10 } },
    'm1-max': { [rel]: { sha256: 'sha-v1', mtimeMs: 1000, size: 10 } },
  };

  // Even an unchanged writer copy must survive a non-writer deletion.
  const staleOnly = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro'],
    manifests: { 'm4-pro': baselines['m4-pro'], 'm1-max': {} },
    baselines,
    tombstones: {},
    nowMs: 6000,
  });
  assert.equal(staleOnly.actions['m4-pro'].toDelete.length, 0);
  assert.equal(staleOnly.actions['m1-max'].toReceive.length, 1);
  assert.deepEqual(staleOnly.nextTombstones, {});

  // A newer edit on the replica must not resurrect the writer's deleted file.
  const writerDelete = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro'],
    manifests: { 'm4-pro': {}, 'm1-max': { [rel]: { sha256: 'sha-v2', mtimeMs: 6000, size: 10 } } },
    baselines,
    tombstones: {},
    nowMs: 7000,
  });
  assert.equal(writerDelete.conflicts.length, 0);
  assert.deepEqual(writerDelete.actions['m4-pro'].toReceive, []);
  assert.deepEqual(writerDelete.actions['m1-max'].toDelete, [rel]);
  assert.equal(writerDelete.nextTombstones[rel]?.deletedBy, 'm4-pro');
});

test('dashboard state never propagates a blocked mass deletion or unconfirmed absence', () => {
  const prefix = 'Claude/capabilities/source/scripts/task-dashboard-state/';
  const copies = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [
    prefix + i + '.json', { sha256: 'v1', mtimeMs: 1000, size: 10 },
  ]));
  const reconcile = (writerBase, allowMassDelete = false) => reconcileScope({
    onlineIds: ['m4-pro', 'm1-max'],
    baselines: { 'm4-pro': writerBase, 'm1-max': copies },
    manifests: { 'm4-pro': {}, 'm1-max': copies },
    nowMs: 2000,
    allowMassDelete,
  });
  const blocked = reconcile(copies);
  assert.deepEqual(blocked.massDeleteBlocked, ['m4-pro']);
  for (const result of [blocked, reconcile({})]) {
    assert.deepEqual(result.actions['m1-max'].toDelete, []);
    assert.deepEqual(result.actions['m4-pro'].toReceive, []);
    assert.deepEqual(result.nextTombstones, {});
  }
  const allowed = reconcile(copies, true);
  assert.equal(allowed.actions['m1-max'].toDelete.length, 20);
  assert.equal(Object.keys(allowed.nextTombstones).length, 20);
});

test('only a confirmed outage of a deferred model-groups device is a notice (default deferred set is empty)', async (t) => {
  const { syncModelGroupsOnlyDeviceAsync } = await import('./sync-fleet.mjs');
  const root = mkdtempSync(join(tmpdir(), 'sg-cindy-outage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withTestModelGroupsLocalValues(t, root);
  const dev = { id: 'sg-cindy', sshHost: 'cindy-sg-cindy', configDirs: [] };
  const offline = { ok: false, status: 255, stderr: 'ssh: connect to host example port 22: Operation timed out' };
  const denied = { ok: false, status: 255, stderr: 'Permission denied (publickey)' };
  const failed = { ok: false, status: 127, stderr: 'python3: command not found' };
  const run = (read, deny) => syncModelGroupsOnlyDeviceAsync(dev, {
    syncDeny: true,
    runRemote: async (script) => script === 'python3 -' ? deny : read,
  });

  // Default DEFERRED_MODEL_GROUPS_DEVICES is empty: sg-cindy outage MUST alert, not downgrade to notice.
  assert.equal(DEFERRED_MODEL_GROUPS_DEVICES.size, 0);
  const outage = await run(offline, offline);
  const defaultBucket = classifyModelGroupsOnlyFailure(dev.id, outage);
  assert.equal(defaultBucket.notice, undefined);
  assert.match(defaultBucket.alert, /同步未完成/);

  // Parameterized deferred set: mechanism still downgrades a confirmed connection-only outage to a notice.
  const customDeferred = new Set([dev.id]);
  const deferred = classifyModelGroupsOnlyFailure(dev.id, outage, { deferredDevices: customDeferred });
  assert.equal(deferred.alert, undefined);
  assert.match(deferred.notice, /暂不可达/);

  const real = classifyModelGroupsOnlyFailure('some-other-device', outage, { deferredDevices: customDeferred });
  assert.equal(real.notice, undefined);
  assert.match(real.alert, /同步未完成/);

  for (const result of [
    await run(denied, denied),
    await run(offline, failed),
    await run(denied, offline),
    await run({ ok: true, stdout: '' }, failed),
    { error: 'invalid-json' },
  ]) {
    const bucket = classifyModelGroupsOnlyFailure(dev.id, result, { deferredDevices: customDeferred });
    assert.match(bucket.alert, /同步未完成/);
    assert.equal(bucket.notice, undefined);
  }
  assert.deepEqual(classifyModelGroupsOnlyFailure(dev.id, { online: true }, { deferredDevices: customDeferred }), {});
});


// ── PraiseZhu/ai-workspace#242: skills source switch, Review-PR clone, local values ──

test('SC3: no sync list names the old skills repo; Review-PR is a gateway repo that never blocks the harness', () => {
  assert.deepEqual(GATEWAY_REPOS, [
    { slug: 'ai-workspace', relPath: 'Claude/projects/Project ClaudeHome' },
    { slug: 'Review-PR', relPath: 'Claude/capabilities/source/Review-pr', optional: true },
  ]);
  const lists = JSON.stringify([GATEWAY_REPOS, WINDOWS_BUNDLE_REPOS, MAC_GIT_SCAN_SCRIPT]);
  assert.doesNotMatch(lists, /project-skills|Project Skills/);

  const failed = planGatewayFinalize(
    { 'ai-workspace': { action: 'synced' }, 'Review-PR': { action: 'bundle-scp-failed' } },
    { optional: ['Review-PR'] },
  );
  assert.equal(failed.apply, true, 'an unsynced Review-PR keeps the gateway copy and still applies the rules');
  assert.deepEqual(failed.notes, ['Review-PR 本轮没同步（bundle-scp-failed），网关保留现有版本，不挡装配']);
  const workspaceFailed = planGatewayFinalize(
    { 'ai-workspace': { action: 'bundle-scp-failed' }, 'Review-PR': { action: 'synced' } },
    { optional: ['Review-PR'] },
  );
  assert.equal(workspaceFailed.apply, false);
});

test('a missing public repo on Windows is cloned from GitHub; an existing directory is never deleted', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'win-clone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  // Fake git: `clone <url> <dest>` makes a half-written dest and fails when FAKE_CLONE_FAIL=1; rev-parse prints a sha.
  writeFileSync(join(bin, 'git'), [
    '#!/bin/bash',
    'if [ "$1" = clone ]; then dest="${@: -1}"; mkdir -p "$dest/.git"; echo half > "$dest/partial";',
    '  [ "$FAKE_CLONE_FAIL" = 1 ] && exit 128; exit 0; fi',
    'if [ "$1" = -C ] && [ "$3" = rev-parse ]; then echo 0123456789abcdef0123456789abcdef01234567; exit 0; fi',
    'exit 2',
  ].join('\n'), { mode: 0o755 });
  const repo = WINDOWS_BUNDLE_REPOS.find((r) => r.key === 'review-pr');
  const run = (dir, env = {}) => spawnSync('bash', ['-c', buildWindowsPublicCloneCommand(dir, repo)], {
    encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env },
  });
  const left = (parent) => readdirSync(parent).filter((n) => n.includes('.clone-'));

  // An existing non-git directory: reported, untouched, nothing cloned.
  const existing = join(root, 'src', 'Review-pr');
  mkdirSync(existing, { recursive: true });
  writeFileSync(join(existing, 'notes.md'), 'local\n');
  const kept = run(existing);
  assert.equal(kept.status, 3);
  assert.match(kept.stdout, /__FLEET_CLONE_TARGET_EXISTS__/);
  assert.equal(readFileSync(join(existing, 'notes.md'), 'utf8'), 'local\n');
  assert.deepEqual(readdirSync(existing), ['notes.md']);

  // A failed clone removes only its own temp dir.
  const fresh = join(root, 'other', 'Review-pr');
  const failed = run(fresh, { FAKE_CLONE_FAIL: '1' });
  assert.equal(failed.status, 1);
  assert.equal(existsSync(fresh), false);
  assert.deepEqual(left(dirname(fresh)), []);

  // A good clone is moved into place and prints HEAD.
  const ok = run(fresh);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), '0123456789abcdef0123456789abcdef01234567');
  assert.ok(existsSync(join(fresh, '.git')));
  assert.deepEqual(left(dirname(fresh)), []);
  assert.match(buildWindowsPublicCloneCommand(fresh, repo), /git clone -q -b main 'https:\/\/github\.com\/PraiseZhu\/Review-PR\.git' "\$tmp"/);
});

test('Mac scan skips only confirmed retired copies and keeps Git failures visible', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'fleet-scan-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'AI-Agent/Claude/projects');
  const origin = 'https://github.com/example/sample.git';
  const config = join(home, '.config/ai-workspace/fleet-retired.json');
  mkdirSync(dirname(config), { recursive: true });
  mkdirSync(join(home, 'AI-Agent/Claude/capabilities/source/Review-pr'), { recursive: true });
  for (const name of ['old', 'normal', 'changed', 'missing', 'topic', 'dirty', 'broken', 'fetch', 'refs', 'branch', 'remote']) {
    mkdirSync(join(root, name, '.git'), { recursive: true });
  }
  writeFileSync(config, JSON.stringify({ 'Claude/projects/old': origin, 'Claude/projects/changed': origin + '.old' }));

  // Exercise the shipped script, intercepting every Git call in its child process.
  const stub = `
    const calls = [];
    require('child_process').spawnSync = (cmd, [, dir, op, ...args]) => {
      const name = require('path').basename(dir);
      calls.push([name, op, ...args]);
      const failure = { status: 128, stdout: '' };
      if (op === 'symbolic-ref') return name === 'branch' ? failure : { status: 0, stdout: name === 'topic' ? 'topic' : 'main' };
      if (op === 'status') return name === 'broken' ? failure : { status: 0, stdout: name === 'dirty' ? '?? notes' : '' };
      if (op === 'remote') return name === 'missing' ? { status: 2 } : name === 'remote' ? failure : { status: 0, stdout: ${JSON.stringify(origin)} };
      if (op === 'fetch') return name === 'fetch' ? failure : { status: 0 };
      if (op === 'rev-parse') return name === 'refs' ? failure : { status: 0, stdout: args[0] };
      if (op === 'merge') return { status: 0 };
      throw Error(op);
    };
    process.on('exit', () => process.stderr.write(JSON.stringify(calls)));
  `;
  const run = () => {
    const child = spawnSync(process.execPath, ['-e', stub + MAC_GIT_SCAN_SCRIPT], {
      encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, FLEET_GIT_APPLY: '1' },
    });
    assert.equal(child.status, 0, child.stderr);
    return { report: JSON.parse(child.stdout), calls: JSON.parse(child.stderr) };
  };
  const { report, calls } = run();
  assert.deepEqual(report.retiredSkipped, ['old']);
  assert.deepEqual(report.missingOrigin, ['missing']);
  assert.deepEqual(report.dirtySkipped, ['dirty']);
  assert.deepEqual(report.branchSkipped, [{ name: 'topic', branch: 'topic' }]);
  assert.deepEqual(Object.fromEntries(report.errors.map(({ name, reason }) => [name, reason])), {
    broken: 'status-failed', fetch: 'fetch-failed', refs: 'rev-parse-failed', branch: 'branch-read-failed', remote: 'origin-read-failed',
  });
  assert.deepEqual(calls.filter(([, op]) => op === 'fetch').map(([name]) => name).sort(), ['changed', 'fetch', 'normal', 'refs']);
  assert.deepEqual(calls.filter(([, op]) => op === 'merge').map(([name, , ...args]) => [name, ...args]).sort(),
    [['changed', '--ff-only', 'origin/main'], ['normal', '--ff-only', 'origin/main']]);
  writeFileSync(config, '{');
  const invalid = run();
  assert.equal(invalid.report.errors[0].reason, 'retirement-read-failed');
  assert.deepEqual(invalid.calls, []);
});

test('workspace read failures remain visible without alerting on ordinary repositories', () => {
  for (const reason of ['branch-read-failed', 'status-failed']) {
    const git = { mac: { errors: [{ name: 'Project ClaudeHome', reason }, { name: 'other', reason }] } };
    const alerts = collectGitScanAlerts(git);
    assert.equal(alerts.length, 1);
    assert.ok(formatBriefingSummary({ git, alerts }).includes('Project ClaudeHome'));
    assert.ok(alerts[0].includes(reason));
  }
  assert.equal(collectGitScanAlerts({ mac: { errors: [{ name: 'fleet-retired.json', reason: 'retirement-read-failed' }] } }).length, 1);
});

test('a broken checkout cannot discover the parent repository during the Mac scan', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'fleet-parent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, FLEET_GIT_APPLY: '0', GIT_ALLOW_PROTOCOL: 'file' };
  execFileSync('git', ['init', '-q', '-b', 'topic', home], { env });
  mkdirSync(join(home, 'AI-Agent/Claude/projects/broken/.git'), { recursive: true });
  const result = JSON.parse(execFileSync(process.execPath, ['-e', MAC_GIT_SCAN_SCRIPT], { encoding: 'utf8', env }));
  assert.deepEqual(result.errors, [{ name: 'broken', reason: 'branch-read-failed' }]);
  assert.deepEqual(result.branchSkipped, []);
});

test('the Mac git scan plans a Review-pr clone when it is missing and leaves an existing one alone', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'fleet-mac-clone-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = () => JSON.parse(execFileSync(process.execPath, ['-e', MAC_GIT_SCAN_SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, FLEET_GIT_APPLY: '0' },
  }));
  assert.deepEqual(run().cloned, [{ name: 'Review-pr', action: 'would-clone' }]);
  mkdirSync(join(home, 'AI-Agent/Claude/capabilities/source/Review-pr'), { recursive: true });
  assert.deepEqual(run().cloned, []);
});

test('skillsAlerts reports a skills install kept as is and a review-pr kept from before', () => {
  assert.deepEqual(skillsAlerts('m1-max', { errors: [], reviewPr: { action: 'from-review-pr' } }), []);
  assert.deepEqual(skillsAlerts('m1-max', { errors: [], reviewPr: { action: 'kept-existing' } }), [
    'm1-max 读不到 Review-PR 克隆，review-pr 保留该机现有安装',
  ]);
  assert.deepEqual(skillsAlerts('m2-air', { errors: ['skills/ missing in the workbench checkout; kept the current install'], reviewPr: null }), [
    'm2-air 技能安装保留了原样：skills/ missing in the workbench checkout; kept the current install',
  ]);
  assert.equal(harnessReportEntry({ skills: { mode: 'repo', activeTarget: '/x/installed', reviewPr: { action: 'from-review-pr', target: '/r' }, carried: ['hf-cli'], migrated: { copied: ['a'], kept: [] }, errors: [] } }).skills.migrated.copied, 1);
});

test('skillsAlerts: a link left missing gets its own alert with the full backup path, never "kept as is"', () => {
  // Real-length Windows paths: the error message alone is well over 200 characters.
  const base = 'C:/Users/praise/AI-Agent/Claude/capabilities/source/skills';
  const linkPath = `${base}/claude-active`;
  const backupPath = `${linkPath}.prev-123456-a1b2c3`;
  const error = `could not link ${linkPath} -> ${base}/installed (EPERM) and could not move the old link back (EBUSY); `
    + `${linkPath} is missing, restore it by hand from ${backupPath}`;
  assert.ok(error.length > 200);
  const skills = { errors: [error, 'installed/x is a real directory; left in place'], needsRestore: [{ linkPath, backupPath, error }], reviewPr: null };
  for (const entry of [skills, skillsReportEntry(skills)]) {
    const alerts = skillsAlerts('praise-playstation', entry);
    assert.equal(alerts.length, 2);
    assert.equal(alerts[0], `praise-playstation 技能链接缺失，需要手动恢复：把备份 ${backupPath} 改名回 ${linkPath}`);
    assert.doesNotMatch(alerts[0], /保留了原样/);
    assert.equal(alerts[1], 'praise-playstation 技能安装保留了原样：installed/x is a real directory; left in place');
  }
});

test('local values merge only adds: existing non-empty values stay, keys the master lacks stay, placeholders never ship', () => {
  const existing = { device_ids: { m4: 'keep-me', blank: '' }, internal_hosts: { company_git_host: 'existing-host' }, only_here: { x: 'y' } };
  const master = { device_ids: { m4: 'master-value', blank: 'filled', m1: 'new' }, internal_hosts: { company_git_host: 'master-host' }, people: { list: ['a'] } };
  const r = mergeLocalValues(existing, master);
  assert.equal(r.merged.device_ids.m4, 'keep-me');
  assert.equal(r.merged.device_ids.blank, 'filled');
  assert.equal(r.merged.device_ids.m1, 'new');
  assert.equal(r.merged.internal_hosts.company_git_host, 'existing-host');
  assert.deepEqual(r.merged.only_here, { x: 'y' });
  assert.deepEqual(r.added.sort(), ['device_ids.blank', 'device_ids.m1', 'people']);
  assert.deepEqual(r.kept.sort(), ['device_ids.m4', 'internal_hosts.company_git_host']);
  assert.deepEqual(r.extra, ['only_here']);
  assert.equal(existing.device_ids.blank, '', 'input is not mutated');

  const { clean, dropped } = sanitizeLocalValues({ a: { ok: 'v', ph: '<device-id:m3max>', empty: '', arr: [], phArr: ['x', '<people:maintainer-c>'] }, b: {}, c: 'v' });
  assert.deepEqual(clean, { a: { ok: 'v' }, c: 'v' });
  assert.deepEqual(dropped.sort(), ['a.arr', 'a.empty', 'a.ph', 'a.phArr', 'b']);
});

test('readLocalValuesMaster never returns values in errors and rejects missing, broken or empty masters', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-lv-master-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = join(dir, 'local-values.json');
  assert.deepEqual(readLocalValuesMaster(f), { ok: false, error: 'missing' });
  writeFileSync(f, '{"secret-looking": ');
  assert.deepEqual(readLocalValuesMaster(f), { ok: false, error: 'unreadable' });
  writeFileSync(f, '[]');
  assert.deepEqual(readLocalValuesMaster(f), { ok: false, error: 'not-an-object' });
  writeFileSync(f, '{"a":{"b":""}}');
  assert.equal(readLocalValuesMaster(f).error, 'empty');
  writeFileSync(f, '{"a":{"b":"v","c":"<device-id:x>"}}');
  assert.deepEqual(readLocalValuesMaster(f), { ok: true, values: { a: { b: 'v' } }, dropped: ['a.c'] });
});

test('local values to a device: failures are reported and no file with real values is left behind', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-lv-ship-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'device-home', '.config', 'ai-workspace', 'local-values.json');
  const masterFile = join(root, 'scratch', 'local-values-master.json');
  mkdirSync(dirname(masterFile), { recursive: true });
  writeFileSync(masterFile, JSON.stringify({ device_ids: { m1: 'VALUE-ONE' } }), { mode: 0o600 });
  // Test-only preload that makes the device-side rename fail, as a full disk or a locked file would.
  const failRename = join(root, 'fail-rename.cjs');
  writeFileSync(failRename, "require('fs').renameSync = () => { throw Object.assign(new Error('simulated'), { code: 'EXDEV' }); };\n");
  const uploads = [];
  const fakeMac = ({ sshFails = false, env = {} } = {}) => {
    let first = true;
    return {
      id: 'm1-max', os: 'darwin',
      upload: async (local, remote) => { copyFileSync(local, remote); uploads.push(remote); return { ok: true }; },
      ssh: async (script) => {
        if (sshFails && first) { first = false; return { ok: false, status: 255, stderr: 'ssh: connect to host x port 22: Connection refused' }; }
        const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: target, ...env } });
        return { ok: r.status === 0, status: r.status, stdout: r.stdout, stderr: r.stderr };
      },
    };
  };
  const leftovers = () => uploads.filter((p) => existsSync(p));
  const tmpFiles = () => (existsSync(dirname(target)) ? readdirSync(dirname(target)).filter((n) => n.includes('.tmp-')) : []);

  const ok = await distributeLocalValuesToDeviceAsync(fakeMac(), masterFile, false);
  assert.equal(ok.action, 'written');
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { device_ids: { m1: 'VALUE-ONE' } });
  assert.deepEqual(leftovers(), [], 'upload and script are removed');

  rmSync(target);
  const renameFails = await distributeLocalValuesToDeviceAsync(fakeMac({ env: { NODE_OPTIONS: `--require "${failRename}"` } }), masterFile, false);
  assert.equal(renameFails.action, 'error');
  assert.match(renameFails.error, /local values not written: EXDEV/);
  assert.deepEqual(tmpFiles(), [], 'the temp file with real values is removed');
  assert.equal(existsSync(target), false);
  assert.deepEqual(leftovers(), []);

  const sshFails = await distributeLocalValuesToDeviceAsync(fakeMac({ sshFails: true }), masterFile, false);
  assert.equal(sshFails.action, 'error');
  assert.match(sshFails.error, /Connection refused/);
  assert.deepEqual(leftovers(), [], 'a failed ssh still gets the uploads removed');
  assert.deepEqual(readdirSync(dirname(masterFile)), ['local-values-master.json'], 'the local copy of the script is removed');
});

test('SC2: the device-side local values script merges, writes 0600, deletes the upload and prints key names only', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'fleet-lv-device-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const target = join(home, '.config/ai-workspace/local-values.json');
  const run = (mode, body) => {
    const incoming = join(home, `incoming-${mode}.json`);
    writeFileSync(incoming, JSON.stringify(body));
    const out = execFileSync(process.execPath, ['-', incoming, mode], {
      input: buildLocalValuesApplySource(),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, AI_WORKSPACE_LOCAL_VALUES: '' },
    });
    assert.equal(existsSync(incoming), false, 'the uploaded master is always deleted');
    return { out, res: JSON.parse(out) };
  };
  const master = { device_ids: { m1: 'VALUE-ONE' }, internal_hosts: { company_git_host: 'VALUE-HOST' } };

  const dry = run('dry', master);
  assert.equal(dry.res.action, 'would-write');
  assert.equal(existsSync(target), false);

  const first = run('apply', master);
  assert.equal(first.res.action, 'written');
  assert.deepEqual(first.res.added.sort(), ['device_ids', 'internal_hosts']);
  assert.doesNotMatch(first.out, /VALUE-/, 'output carries key names, never values');
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), master);
  if (process.platform !== 'win32') assert.equal(statSync(target).mode & 0o777, 0o600);

  // A device value set by someone else (#241) stays; only the missing key is added; nothing is removed.
  writeFileSync(target, JSON.stringify({ internal_hosts: { company_git_host: 'DEVICE-OWN' }, extra_key: { k: 'v' } }), { mode: 0o644 });
  const second = run('apply', master);
  assert.equal(second.res.action, 'written');
  assert.deepEqual(second.res.added, ['device_ids']);
  assert.deepEqual(second.res.extra, ['extra_key']);
  const after = JSON.parse(readFileSync(target, 'utf8'));
  assert.equal(after.internal_hosts.company_git_host, 'DEVICE-OWN');
  assert.deepEqual(after.extra_key, { k: 'v' });
  if (process.platform !== 'win32') assert.equal(statSync(target).mode & 0o777, 0o600);

  assert.equal(run('apply', master).res.action, 'unchanged');

  // An unreadable device file is never overwritten.
  writeFileSync(target, '{broken');
  assert.equal(run('apply', master).res.action, 'error');
  assert.equal(readFileSync(target, 'utf8'), '{broken');
});

test('SC2: a missing master writes nothing anywhere and raises one alert; only the master device distributes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-lv-dist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const distribute = async (dev) => {
    calls.push(dev.id);
    return { action: 'written', added: ['device_ids'], kept: [], extra: dev.id === 'm2-air' ? ['only_on_m2'] : [] };
  };
  const onlineDevs = [{ id: 'm4-pro' }, { id: 'm1-max' }, { id: 'm2-air' }];
  const masterPath = join(dir, 'local-values.json');

  const missing = await distributeLocalValuesAsync({ onlineDevs, selfId: LOCAL_VALUES_MASTER_DEVICE, masterPath, scratchDir: dir, distribute });
  assert.deepEqual(calls, []);
  assert.deepEqual(missing.alerts, ['本机配置主份不可用（missing），本轮没有分发，各机配置保持原样']);

  writeFileSync(masterPath, JSON.stringify({ device_ids: { m1: 'v' }, people: { x: '<people:maintainer-c>' } }));
  const notMaster = await distributeLocalValuesAsync({ onlineDevs, selfId: 'm3max', masterPath, scratchDir: dir, distribute });
  assert.deepEqual(calls, []);
  assert.deepEqual(notMaster.summary, { skipped: 'not-master-device' });

  const ok = await distributeLocalValuesAsync({ onlineDevs, selfId: LOCAL_VALUES_MASTER_DEVICE, masterPath, scratchDir: dir, distribute });
  assert.deepEqual(calls, ['m1-max', 'm2-air']);
  assert.equal(ok.summary.devices['m4-pro'].action, 'master');
  assert.deepEqual(ok.alerts, ['本机配置主份里有空值或占位值，没有分发：people.x']);
  assert.deepEqual(ok.notices, ['m2-air 本机配置有主份没有的键（主份请补齐）：only_on_m2']);
  assert.equal(existsSync(join(dir, 'local-values-master.json')), false, 'the staged copy is removed');
});

test('--skills-source passes a rollback through to every device and rejects unknown sources', () => {
  assert.equal(parseCliArgs(['sync', '--skills-source', 'legacy']).skillsSource, 'legacy');
  assert.equal(parseCliArgs(['sync']).skillsSource, null);
  assert.throws(() => parseCliArgs(['sync', '--skills-source', 'other']), /--skills-source must be one of repo, legacy/);
  const gw = GATEWAY_DEVICES[0];
  assert.match(buildGatewayFinalizeScript(gw, { skillsSource: 'legacy' }), /--skip-claude-md --skills-source 'legacy'$/m);
  assert.doesNotMatch(buildGatewayFinalizeScript(gw), /--skills-source/);
});

test('--skills-source reaches the harness apply on a remote Mac, on Windows and on the local device', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-skills-source-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const mac = FLEET_DEVICES.find((d) => d.id === 'm1-max');
  const windows = FLEET_DEVICES.find((d) => d.os === 'win32');
  const harness = {};
  const run = (skillsSource) => runFleetSync({
    stateDir, devices: [mac, windows], selfId: 'fixture', dryRun: true, skipGateways: true, skipObsidian: true, skillsSource,
    sleep: async () => {},
    execFile: async (command, args, options = {}) => {
      const script = command === 'ssh' ? (options.input ?? args.at(-1)) : '';
      if (script.includes('apply-harness-live.mjs')) {
        const host = command === 'ssh' ? args.find((a) => FLEET_DEVICES.some((d) => d.sshHost === a)) : '';
        harness[host] = script;
      }
      return { ok: true, stdout: script.includes('echo READY') ? 'READY' : '{}' };
    },
  });

  await run('legacy');
  assert.match(harness[windows.sshHost], /test -f ".*route-guard\.mjs" && node "/);
  assert.doesNotMatch(harness[windows.sshHost], /--import/);
  assert.deepEqual(Object.keys(harness).sort(), [mac.sshHost, windows.sshHost].sort());
  for (const [host, script] of Object.entries(harness)) {
    assert.match(script, /apply-harness-live\.mjs" --json --dry-run --device \S+ --skills-source legacy/, host);
  }
  for (const key of Object.keys(harness)) delete harness[key];
  await run(null);
  for (const [host, script] of Object.entries(harness)) assert.doesNotMatch(script, /--skills-source/, host);

  // The device running the sync applies locally (no ssh); the rollback must reach that call too.
  const calls = [];
  const local = await runHarnessApplyOnDeviceAsync(mac, mac.id, false, 'legacy', {
    execFile: async (command, args) => { calls.push([command, ...args]); return { ok: true, stdout: '{"ok":true}' }; },
  });
  assert.deepEqual(local, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], process.execPath);
  assert.match(calls[0][2], /^file:\/\/\/.*route-guard\.mjs$/);
  assert.match(calls[0][3], /sync\/apply-harness-live\.mjs$/);
  assert.deepEqual(calls[0].slice(4), ['--json', '--device', mac.id, '--skills-source', 'legacy']);
});

test('PraiseZhu/ai-workspace#243 P1: gateway local-values sync ships only owner_ids/device_ids via stdin at 0600 and unblocks gateway apply-harness-live', async (t) => {
  const { selectGatewayLocalValues, buildGatewayLocalValuesApplySource, runGatewaySshAsync } = await import('./sync-fleet.mjs');
  const { applyHarnessLive } = await import('./apply-harness-live.mjs');
  const fullMaster = {
    owner_ids: { cindy: TEST_MODEL_GROUPS_OWNER_ID },
    device_ids: {
      'google-cloud': 'a'.repeat(64),
      'bwh-la': 'b'.repeat(64),
      'sg-google': 'e'.repeat(64),
      'sg-cindy': 'f'.repeat(64),
      'praise-playstation': 'c'.repeat(64),
      'm4-pro': 'd'.repeat(64),
    },
    secret_names: { vault_key: 'TOP_SECRET_KEY_NAME' },
    people: { alice: 'alice-real' },
    session_ids: { build: '00000000-0000-4000-8000-000000000001' },
    internal_hosts: { company_git_host: 'git.example.invalid' },
  };
  const gwOnly = selectGatewayLocalValues(fullMaster);
  assert.deepEqual(Object.keys(gwOnly).sort(), ['device_ids', 'owner_ids']);
  assert.equal('secret_names' in gwOnly, false);
  assert.equal('people' in gwOnly, false);
  assert.equal('session_ids' in gwOnly, false);

  const root = mkdtempSync(join(tmpdir(), 'gateway-lv-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lvPath = join(root, '.config', 'ai-workspace', 'local-values.json');
  const runApply = (payload) => spawnSync(process.execPath, ['-e', buildGatewayLocalValuesApplySource()], {
    encoding: 'utf8',
    input: JSON.stringify(payload),
    env: { ...process.env, HOME: root, AI_WORKSPACE_LOCAL_VALUES: '' },
  });

  const first = runApply(gwOnly);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.includes(TEST_MODEL_GROUPS_OWNER_ID), false, 'stdout must never leak values');
  const parsedFirst = JSON.parse(first.stdout);
  assert.equal(parsedFirst.action, 'created');
  assert.deepEqual(parsedFirst.added.sort(), ['device_ids', 'owner_ids']);
  if (process.platform !== 'win32') {
    assert.equal(statSync(lvPath).mode & 0o777, 0o600);
  }

  // Idempotent second run reports unchanged
  const second = runApply(gwOnly);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).action, 'unchanged');

  // Verify runGatewaySshAsync actually forwards `input` to the underlying exec/SSH runner and reaches remote stdin.
  const forwarded = [];
  const rootViaSsh = mkdtempSync(join(tmpdir(), 'gateway-lv-ssh-'));
  t.after(() => rmSync(rootViaSsh, { recursive: true, force: true }));
  const lvViaSsh = join(rootViaSsh, '.config', 'ai-workspace', 'local-values.json');
  const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const sshRes = await runGatewaySshAsync(
    { sshHost: 'praise-cloud' },
    `node -e ${sq(buildGatewayLocalValuesApplySource())}`,
    {
      timeout: 30_000,
      input: JSON.stringify(gwOnly),
      execFile: async (cmd, args, opts) => {
        forwarded.push({ cmd, args, opts });
        const r = spawnSync('sh', ['-c', args.at(-1)], {
          encoding: 'utf8',
          input: opts.input,
          env: { ...process.env, HOME: rootViaSsh, AI_WORKSPACE_LOCAL_VALUES: '' },
        });
        return { ok: r.status === 0, status: r.status, stdout: r.stdout, stderr: r.stderr };
      },
    },
  );
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].cmd, 'ssh');
  assert.equal(forwarded[0].opts.input, JSON.stringify(gwOnly), 'runGatewaySshAsync must forward input option');
  assert.equal(sshRes.ok, true, sshRes.stderr);
  assert.equal(JSON.parse(sshRes.stdout).action, 'created');
  assert.equal(existsSync(lvViaSsh), true);

  // With minimal gateway local-values in place, applyHarnessLive on praise-cloud succeeds with no modelGroups.error
  const prevLv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  delete process.env.AI_WORKSPACE_LOCAL_VALUES;
  t.after(() => {
    if (prevLv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLv;
  });
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const res = applyHarnessLive({
    repoRoot,
    homeDir: root,
    aiAgentDir: join(root, 'AI-Agent'),
    platform: 'linux',
    device: 'praise-cloud',
    skipClaudeMd: true,
  });
  assert.equal(res.modelGroups.error, undefined, `unexpected modelGroups.error: ${res.modelGroups.error}`);
  assert.equal(res.modelGroups.device, 'praise-cloud');
});

test('#364 SC1: claude/settings.shared.json credential write locks follow claude doctor rules (Edit only, no Write, no single-slash)', () => {
  const shared = JSON.parse(readFileSync(join(REPO_ROOT, 'claude', 'settings.shared.json'), 'utf8'));
  const deny = shared.permissionsDenyShared || [];
  const editRules = deny.filter((r) => r.startsWith('Edit('));
  const writeRules = deny.filter((r) => r.startsWith('Write('));
  assert.equal(writeRules.length, 0, `claude doctor rejects Write(path) rules: ${writeRules.join(', ')}`);
  assert.ok(editRules.length >= 19, `expected credential Edit(...) deny locks, got ${editRules.length}`);
  for (const rule of deny) {
    assert.doesNotMatch(
      rule,
      /^(?:Read|Edit|Write)\((?:\/Users\/|\/home\/|\/root\/|[A-Za-z]:[\\/][Uu]sers[\\/]|\/\*\*\/|\/\.claude\/)/,
      `claude doctor rejects single-slash rule: ${rule}`,
    );
  }
  for (const keyPath of [
    '**/.env',
    '**/.env.*',
    '**/*.key',
    '**/*.pem',
    '~/.ssh/id_*',
    '~/.claude/.credentials.json*',
    '~/.claude/cindy-long-lived-token*',
    '~/.config/agent-secret*/**',
    '//root/.ssh/**',
  ]) {
    assert.ok(deny.includes(`Read(${keyPath})`), `missing Read lock for ${keyPath}`);
    assert.ok(deny.includes(`Edit(${keyPath})`), `missing Edit lock for ${keyPath}`);
  }
});

test('#662 SC6: modelGroupsAlerts and sync reports list drifted and blocked route ids per device', async (t) => {
  assert.deepEqual(modelGroupsAlerts('m4-pro', null), []);
  assert.deepEqual(modelGroupsAlerts('m4-pro', { results: [{ drift: [], blocked: [] }] }), []);

  // Deduplicates across multiple Cindy data dirs on the same device and keeps error/drift/blocked distinct
  const mixed = modelGroupsAlerts('m4-pro', {
    error: 'partial fail',
    results: [
      { drift: ['praise-write-logic', 'praise-build'], blocked: ['praise-decide'] },
      { drift: ['praise-build', 'praise-im'], blocked: ['praise-decide'] },
    ],
  });
  assert.equal(mixed.length, 3);
  assert.equal(mixed[0], 'm4-pro 智能路由写入失败：partial fail');
  assert.equal(mixed[1], 'm4-pro 智能路由存在漂移（已保留未覆盖）：praise-write-logic, praise-build, praise-im');
  assert.equal(mixed[2], 'm4-pro 智能路由被拦截：praise-decide');
  assert.deepEqual(
    modelGroupsAlerts('sg-cindy', { error: 'err', results: [{ drift: ['praise-handtest'], blocked: [] }] }, { includeError: false }),
    ['sg-cindy 智能路由存在漂移（已保留未覆盖）：praise-handtest'],
  );

  // Smart-route-only device path (`syncAllModelGroupsOnlyAsync`) surfaces drift & blocked without an error
  const mgOnly = await syncAllModelGroupsOnlyAsync({
    dryRun: true,
    syncDevice: async () => ({
      online: true,
      routes: ['praise-handtest'],
      results: [{ path: '/x/model-groups.json', drift: ['praise-handtest'], blocked: ['praise-build'], action: 'unchanged' }],
    }),
  });
  assert.ok(mgOnly.alerts.some((a) => a.includes('sg-cindy') && a.includes('praise-handtest')));
  assert.ok(mgOnly.alerts.some((a) => a.includes('sg-cindy') && a.includes('praise-build')));

  // Full runFleetSync harness phase surfaces per-device drift and blocked alerts in report.alerts and briefing
  const stateDir = mkdtempSync(join(tmpdir(), 'fleet-mg-alerts-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const m3 = FLEET_DEVICES.find((d) => d.id === 'm3max');
  const m4 = FLEET_DEVICES.find((d) => d.id === 'm4-pro');
  const report = await runFleetSync({
    stateDir,
    devices: [m3, m4],
    selfId: 'fixture',
    dryRun: true,
    skipGateways: true,
    skipObsidian: true,
    sleep: async () => {},
    execFile: async (command, args, options = {}) => {
      const script = command === 'ssh' ? (options.input ?? args.at(-1)) : '';
      if (script.includes('echo READY')) return { ok: true, stdout: 'READY' };
      if (script.includes('apply-harness-live.mjs')) {
        const isM3 = args.includes(m3.sshHost);
        const payload = isM3
          ? { modelGroups: { results: [{ path: '/a', drift: ['praise-review'], blocked: [] }] } }
          : { modelGroups: { results: [{ path: '/b', drift: [], blocked: ['praise-build'] }] } };
        return { ok: true, stdout: JSON.stringify(payload) };
      }
      return { ok: true, stdout: '{}' };
    },
  });
  assert.equal(report.status, 'ATTENTION');
  assert.ok(report.alerts.some((a) => a.startsWith('m3max ') && a.includes('praise-review')), JSON.stringify(report.alerts));
  assert.ok(report.alerts.some((a) => a.startsWith('m4-pro ') && a.includes('praise-build')), JSON.stringify(report.alerts));
  const briefing = formatBriefingSummary(report);
  assert.match(briefing, /alerts_detail=.*m3max.*praise-review/);
  assert.match(briefing, /alerts_detail=.*m4-pro.*praise-build/);

  // P2 #5 (remote): failed baseline backfill on smart-route-only device preserves drift in results and alerts
  withTestModelGroupsLocalValues(t, stateDir);
  const spec = loadRoutesSpec(REPO_ROOT);
  const handtest = selectRoutesForDevice(spec, 'sg-cindy')[0];
  const fakeDir = '/fake/Cindy';
  const fakeFile = `${fakeDir}/owners/${spec.ownerId}/model-groups.json`;
  const dev = { ...MODEL_GROUPS_ONLY_DEVICES[0], id: 'sg-cindy', configDirs: [fakeDir] };
  const payload = JSON.stringify({ routes: [handtest, { id: 'praise-extra', name: 'E', strategy: 'order', candidates: [] }] });
  const failBackfill = await syncAllModelGroupsOnlyAsync({
    dryRun: false,
    syncDevice: async () => {
      const { syncModelGroupsOnlyDeviceAsync } = await import('./sync-fleet.mjs');
      return syncModelGroupsOnlyDeviceAsync(dev, {
        dryRun: false,
        syncDeny: false,
        runRemote: async (script) => {
          if (script.includes('@@FILE')) {
            return { ok: true, status: 0, stdout: `@@FILE ${fakeFile} EXISTS\n${payload}\n@@END ${fakeFile}\n`, stderr: '' };
          }
          return { ok: false, status: 5, stdout: '', stderr: 'lock busy' };
        },
      });
    },
  });
  assert.ok(failBackfill.alerts.some((a) => a.includes('sg-cindy') && a.includes('写入快照失败')), JSON.stringify(failBackfill.alerts));
  assert.ok(failBackfill.alerts.some((a) => a.includes('sg-cindy') && a.includes('praise-extra')), JSON.stringify(failBackfill.alerts));
});

// ── PraiseZhu/ai-workspace#820 SC1: Iris distribution, version skew, manual clone & legacy fallback ──

test('#820 SC1: Windows bundle apply preserves manual non-git copy, feature branch, dirty tree and unrelated repos', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-iris-win-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const irisRepo = WINDOWS_BUNDLE_REPOS.find((r) => r.key === 'project-iris');
  assert.ok(irisRepo);

  // Build a source Iris git repo and bundle
  const src = join(root, 'src-iris');
  mkdirSync(src, { recursive: true });
  git(src, 'init', '-q', '-b', 'main');
  writeFileSync(join(src, 'README.md'), 'v1\n');
  git(src, 'add', '.');
  git(src, 'commit', '-qm', 'v1');
  const v1 = git(src, 'rev-parse', 'HEAD');
  writeFileSync(join(src, 'README.md'), 'v2\n');
  git(src, 'add', '.');
  git(src, 'commit', '-qm', 'v2');
  const v2 = git(src, 'rev-parse', 'HEAD');

  const makeBundle = (name) => {
    const p = join(root, name);
    git(src, 'bundle', 'create', p, 'HEAD', 'main');
    return p;
  };

  // 1. Existing non-git manual directory: bundle clone refuses and keeps files untouched
  const manualDir = join(root, 'manual', 'Project Iris');
  mkdirSync(manualDir, { recursive: true });
  writeFileSync(join(manualDir, 'hand.txt'), 'keep\n');
  const b1 = makeBundle('b1.bundle');
  const rManual = spawnSync('bash', ['-c', buildWindowsBundleApplyCommand(manualDir, b1, irisRepo, 'MISSING')], { encoding: 'utf8' });
  assert.equal(rManual.status, 3);
  assert.match(rManual.stdout, new RegExp(WINDOWS_CLONE_TARGET_EXISTS));
  assert.equal(readFileSync(join(manualDir, 'hand.txt'), 'utf8'), 'keep\n');
  assert.equal(existsSync(b1), false, 'bundle cleaned up after guard exit');

  // 2. Existing clone on a feature branch: skipped without switching branch
  const topicDir = join(root, 'topic', 'Project Iris');
  mkdirSync(dirname(topicDir), { recursive: true });
  git(dirname(topicDir), 'clone', '-q', src, topicDir);
  git(topicDir, 'checkout', '-q', '-b', 'feat/local-work', v1);
  const b2 = makeBundle('b2.bundle');
  const rTopic = spawnSync('bash', ['-c', buildWindowsBundleApplyCommand(topicDir, b2, irisRepo, v1)], { encoding: 'utf8' });
  assert.equal(rTopic.status, 0, rTopic.stderr);
  assert.match(rTopic.stdout, new RegExp(`${WINDOWS_BRANCH_SKIPPED}:feat/local-work`));
  assert.equal(git(topicDir, 'symbolic-ref', '--short', 'HEAD'), 'feat/local-work');
  assert.equal(git(topicDir, 'rev-parse', 'HEAD'), v1);
  assert.equal(collectGitScanAlerts({ 'praise-playstation': { 'project-iris': { action: 'branch-skipped', branch: 'feat/local-work' } } }).length, 1);

  // 3. Existing dirty clone on main: skipped without overwriting dirty edits
  const dirtyDir = join(root, 'dirty', 'Project Iris');
  mkdirSync(dirname(dirtyDir), { recursive: true });
  git(dirname(dirtyDir), 'clone', '-q', src, dirtyDir);
  git(dirtyDir, 'reset', '--hard', '-q', v1);
  writeFileSync(join(dirtyDir, 'README.md'), 'dirty-local\n');
  const b3 = makeBundle('b3.bundle');
  const rDirty = spawnSync('bash', ['-c', buildWindowsBundleApplyCommand(dirtyDir, b3, irisRepo, v1)], { encoding: 'utf8' });
  assert.equal(rDirty.status, 0, rDirty.stderr);
  assert.match(rDirty.stdout, /DIRTY/);
  assert.equal(readFileSync(join(dirtyDir, 'README.md'), 'utf8'), 'dirty-local\n');

  // 4. Clean clone on main: fast-forwards to v2; unrelated sibling repo stays untouched
  const cleanRoot = join(root, 'clean');
  const cleanDir = join(cleanRoot, 'Project Iris');
  const unrelatedDir = join(cleanRoot, 'Project Unrelated');
  mkdirSync(unrelatedDir, { recursive: true });
  writeFileSync(join(unrelatedDir, 'keep.txt'), 'untouched\n');
  git(cleanRoot, 'clone', '-q', src, cleanDir);
  git(cleanDir, 'reset', '--hard', '-q', v1);
  for (const [name, dir] of [['manual-git', cleanDir], ['link', join(cleanRoot,'linked')]]) {
    if (name === 'link') {
      git(cleanDir, 'remote', 'set-url', 'origin', windowsBundleOriginUrl(irisRepo));
      symlinkSync(cleanDir, dir, 'junction');
    }
    const bundle = makeBundle(name+'.bundle');
    const skipped = spawnSync('bash', ['-c', buildWindowsBundleApplyCommand(dir, bundle, irisRepo, v1)], { encoding:'utf8' });
    assert.equal(git(cleanDir, 'rev-parse', 'HEAD'), v1, name);
    assert.notEqual(skipped.status, 0);
  }
  const b4 = makeBundle('b4.bundle');
  const rClean = spawnSync('bash', ['-c', buildWindowsBundleApplyCommand(cleanDir, b4, irisRepo, v1)], { encoding: 'utf8' });
  assert.equal(rClean.status, 0, rClean.stderr);
  assert.equal(git(cleanDir, 'rev-parse', 'HEAD'), v2);
  assert.equal(readFileSync(join(unrelatedDir, 'keep.txt'), 'utf8'), 'untouched\n');
});

test('#820 SC1: fake-root inspectIrisDistribution verifies scope, version skew, old/new fallback and read-only safety', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-iris-inspect-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };

  function makeFakeAiRoot(name, {
    withIris = true,
    irisOrigin = 'https://github.com/PraiseZhu/project-iris.git',
    irisV1 = true,
    irisDirty = false,
    irisBranch = 'main',
    withVisualContext = true,
    withKnowledgeCore = true,
    release = null,
    omitRelease = false,
  } = {}) {
    const ai = join(root, name);
    const ws = join(ai, 'Claude/projects/Project ClaudeHome');
    const unrelated = join(ai, 'Claude/projects/Project Other');
    mkdirSync(ws, { recursive: true });
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(join(unrelated, 'note.txt'), 'untouched\n');
    git(ws, 'init', '-q', '-b', 'main');
    if (withVisualContext) {
      mkdirSync(join(ws, 'scripts/lib/visual-context'), { recursive: true });
      writeFileSync(join(ws, 'scripts/visual-context.mjs'), '// stub\n');
      if (!omitRelease) {
        writeFileSync(join(ws, 'scripts/lib/visual-context/release.json'), JSON.stringify(release ?? {
          schema: 1,
          release_version: '1.0.0',
          supported_schemas: [1],
          min_capabilities: ['doctor'],
          iris: { supported_schemas: [1], min_capabilities: ['search'] },
          knowledge_core: { schema: 1, required_exports: ['mergeEvidence', 'checkView', 'fitKnowledge'] },
          public_mode: 'off',
          pilot_scopes: [],
          pilot_verified: false,
          private_mode: 'off',
          disabled: false,
        }));
      }
    }
    if (withKnowledgeCore) {
      mkdirSync(join(ws, 'skills/approve-exec/scripts/lib'), { recursive: true });
      writeFileSync(join(ws, 'skills/approve-exec/scripts/lib/knowledge-core.mjs'), '// stub\n');
    }
    git(ws, 'add', '.');
    git(ws, 'commit', '-qm', 'init ws');

    if (withIris) {
      const iris = join(ai, IRIS_REPO_REL);
      mkdirSync(join(iris, 'scripts'), { recursive: true });
      git(iris, 'init', '-q', '-b', 'main');
      if (irisOrigin) git(iris, 'remote', 'add', 'origin', irisOrigin);
      writeFileSync(join(iris, 'scripts/query.mjs'), '// legacy\n');
      if (irisV1) {
        writeFileSync(join(iris, 'scripts/knowledge.mjs'), '// v1\n');
        mkdirSync(join(iris, 'data/methods/v1'), { recursive: true });
        writeFileSync(join(iris, 'data/methods/v1/visual.jsonl'), '{}\n');
      }
      git(iris, 'add', '.');
      git(iris, 'commit', '-qm', 'init iris');
      if (irisBranch !== 'main') git(iris, 'checkout', '-q', '-b', irisBranch);
      if (irisDirty) writeFileSync(join(iris, 'dirty.txt'), 'uncommitted\n');
    }
    return ai;
  }

  // Aligned healthy root (both local function and remote probe script agree)
  const okRoot = makeFakeAiRoot('ok');
  const ok = inspectIrisDistribution(okRoot);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.compatible, true);
  assert.equal(ok.effective_mode, 'off');
  assert.equal(ok.fallback, 'legacy');
  const remoteOk = JSON.parse(execFileSync(process.execPath, ['-e', buildIrisInspectionScript(okRoot)], { encoding: 'utf8' }));
  assert.equal(remoteOk.status, 'ok');
  assert.equal(remoteOk.iris.head, ok.iris.head);
  assert.equal(readFileSync(join(okRoot, 'Claude/projects/Project Other/note.txt'), 'utf8'), 'untouched\n');

  const ssh = makeFakeAiRoot('ssh', {irisOrigin:'git@github.com:PraiseZhu/project-iris.git'});
  assert.equal(inspectIrisDistribution(ssh).status,'ok');
  const other = makeFakeAiRoot('other-host', {irisOrigin:'https://example.invalid/github.com/PraiseZhu/project-iris.git'});
  for (const probe of [inspectIrisDistribution(other), JSON.parse(execFileSync(process.execPath,['-e',buildIrisInspectionScript(other)],{encoding:'utf8'}))]) {
    assert.equal(probe.status,'origin_mismatch');
    assert.doesNotMatch(JSON.stringify(probe),/example[.]invalid/);
    assert.equal(Object.hasOwn(probe.workspace,'origin'),false);
    assert.equal(Object.hasOwn(probe.iris,'origin'),false);
  }
  // Missing Iris
  const missing = inspectIrisDistribution(makeFakeAiRoot('missing', { withIris: false }));
  assert.equal(missing.status, 'missing');
  assert.equal(missing.compatible, false);
  assert.equal(missing.fallback, 'legacy');

  // Manual clone with unrelated origin
  const wrongOrigin = inspectIrisDistribution(makeFakeAiRoot('wrong-origin', { irisOrigin: 'https://github.com/someone/fork.git' }));
  assert.equal(wrongOrigin.status, 'origin_mismatch');
  assert.equal(wrongOrigin.compatible, false);

  // Dirty & non-main branch
  assert.equal(inspectIrisDistribution(makeFakeAiRoot('dirty', { irisDirty: true })).status, 'dirty');
  assert.equal(inspectIrisDistribution(makeFakeAiRoot('branch', { irisBranch: 'feat/test' })).status, 'branch_mismatch');

  // Old client (missing visual-context / missing release.json) reading new Iris -> safe legacy fallback
  const oldClient = inspectIrisDistribution(makeFakeAiRoot('old-client', { withVisualContext: false }));
  assert.equal(oldClient.status, 'legacy_fallback');
  assert.equal(oldClient.effective_mode, 'off');
  assert.equal(oldClient.fallback, 'legacy');
  const noRelease = inspectIrisDistribution(makeFakeAiRoot('no-release', { omitRelease: true }));
  assert.equal(noRelease.status, 'legacy_fallback');
  assert.equal(noRelease.effective_mode, 'off');

  // New client connecting to old Iris (query.mjs only, no knowledge.mjs) -> version_mismatch + legacy fallback
  const oldIris = inspectIrisDistribution(makeFakeAiRoot('old-iris', { irisV1: false }));
  assert.equal(oldIris.status, 'version_mismatch');
  assert.equal(oldIris.iris.hasLegacyEntry, true);
  assert.equal(oldIris.effective_mode, 'off');
  assert.equal(oldIris.fallback, 'legacy');

  // Missing knowledge-core -> safe downgrade
  const noCore = inspectIrisDistribution(makeFakeAiRoot('no-core', { withKnowledgeCore: false }));
  assert.equal(noCore.status, 'missing_knowledge_core');
  assert.equal(noCore.compatible, false);

  // Unverified suggest cannot activate
  const unverifiedSuggest = inspectIrisDistribution(makeFakeAiRoot('unverified-suggest', {
    release: {
      schema: 1, release_version: '1.0.0', supported_schemas: [1],
      iris: { supported_schemas: [1] }, public_mode: 'suggest', pilot_verified: false, disabled: false,
    },
  }));
  assert.equal(unverifiedSuggest.status, 'ok');
  assert.equal(unverifiedSuggest.effective_mode, 'off');
  assert.equal(unverifiedSuggest.reason, 'pilot_unverified');

  const verifiedSuggest = {
    schema: 1, release_version: '1.0.0', supported_schemas: [1],
    iris: { supported_schemas: [1] }, public_mode: 'suggest', pilot_verified: true, disabled: false,
  };
  await t.test('SC1 禁用优先于已核验的 suggest', () => {
    const result = inspectIrisDistribution(makeFakeAiRoot('disabled-suggest', {
      release: { ...verifiedSuggest, disabled: true },
    }));
    assert.equal(result.status, 'ok');
    assert.equal(result.compatible, true);
    assert.equal(result.effective_mode, 'off');
    assert.equal(result.reason, 'disabled');
  });

  await t.test('SC1 查询入口存在但本地 Iris schema 不受支持时回退', () => {
    const result = inspectIrisDistribution(makeFakeAiRoot('unsupported-schema', {
      release: { ...verifiedSuggest, iris: { supported_schemas: [2] } },
    }));
    assert.equal(result.iris.hasKnowledgeEntry, true);
    assert.equal(result.iris.schema, 1);
    assert.equal(result.status, 'version_mismatch');
    assert.equal(result.compatible, false);
    assert.equal(result.effective_mode, 'off');
    assert.equal(result.fallback, 'legacy');
  });

  // Cross-device evaluation: one healthy device never masks missing or skewed peers
  const headA = 'a'.repeat(40);
  const headB = 'b'.repeat(40);
  const aligned = evaluateFleetIrisVersions({
    'm4-pro': { ...ok, iris: { ...ok.iris, head: headA } },
    'm1-max': { ...ok, iris: { ...ok.iris, head: headA } },
    'praise-playstation': { ...ok, iris: { ...ok.iris, head: headA } },
  });
  assert.equal(aligned.aligned, true);
  assert.deepEqual(aligned.alerts, []);

  const skewed = evaluateFleetIrisVersions({
    'm4-pro': { ...ok, iris: { ...ok.iris, head: headA } },
    'm1-max': { ...ok, iris: { ...ok.iris, head: headB } },
    'm2-air': missing,
  });
  assert.equal(skewed.aligned, false);
  assert.equal(skewed.devices['m1-max'].status, 'version_skew');
  assert.equal(skewed.devices['m1-max'].effective_mode, 'off');
  assert.equal(skewed.devices['m2-air'].status, 'missing');
  assert.equal(skewed.alerts.length, 2);
});

test('#820 空回读与工作台版本偏差不能报对齐',()=>{
  const head='a'.repeat(40);
  const ok={status:'ok',compatible:true,workspace:{head},iris:{head}};
  const old = {...ok,iris:{head,origin:'old-address'},workspace:{head,origin:'old-address'}};
  assert.doesNotMatch(JSON.stringify(evaluateFleetIrisVersions({old})),/old-address/);
  for(const peer of [{},null,{...ok,workspace:{}},{...ok,workspace:{head:'b'.repeat(40)}}]){
    const result=evaluateFleetIrisVersions({first:ok,peer},{expectedWorkspaceHead:head});
    assert.equal(result.aligned,false);
    assert.equal(result.devices.peer.effective_mode,'off');
    assert.equal(result.alerts.length,1);
  }
});
