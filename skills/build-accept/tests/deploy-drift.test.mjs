import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_TARGETS_PATH,
  createGithubClient,
  createLiveProbe,
  driftPayload,
  driftTarget,
  acquireLock,
  completionFrame,
  dispatchViaProtocol,
  evaluateTargets,
  extractPrNumbersFromMessage,
  filterRuntimeCommits,
  isRuntimePath,
  loadTargetsConfig,
  parseCliArgs,
  parseQuietWindow,
  quietWindowStatus,
  readLiveVersion,
  readState,
  runDeployDrift,
  targetKey,
} from '../scripts/deploy-drift.mjs';

const SKILL_MD = fileURLToPath(new URL('../SKILL.md', import.meta.url));
const SHA_LIVE = '1111111111111111111111111111111111111111';
const SHA_MAIN_1 = '2222222222222222222222222222222222222222';
const SHA_MAIN_2 = '3333333333333333333333333333333333333333';
const SHA_MAIN_3 = '4444444444444444444444444444444444444444';

function makeTarget(overrides = {}) {
  return {
    repo: 'PraiseZhu/praise-merge',
    branch: 'main',
    host: 'M4 PRO',
    versionSource: { type: 'file', path: '~/praise-merge-runtime/VERSION' },
    paths: ['bin/**', 'src/**', 'scripts/**', 'package.json'],
    excludePaths: ['**/*.md', '**/*.test.*', '**/tests/**'],
    deployEntry: 'M4 PRO scripts/deploy.sh --apply',
    autoDailyUpdate: false,
    ...overrides,
  };
}

function makeTempDir(prefix = 'deploy-drift-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('SC1：线上落后 main、有影响运行的提交且合入超过 30 分钟 → 报一次；同一 main 提交第二轮不再报', async () => {
  const dir = makeTempDir();
  try {
    const targetsPath = join(dir, 'targets.json');
    const target = makeTarget();
    writeFileSync(targetsPath, JSON.stringify({ targets: [target] }));

    const t0 = Date.parse('2026-12-15T10:00:00Z');
    const mergedAt = new Date(t0 - 45 * 60 * 1000).toISOString();
    const sent = [];

    const probe = async () => ({
      mainSha: SHA_MAIN_1,
      live: { ok: true, sha: SHA_LIVE },
      compare: {
        status: 'ahead',
        aheadBy: 1,
        behindBy: 0,
        commits: [{
          sha: SHA_MAIN_1,
          date: mergedAt,
          message: 'feat: 修复队列重试 (#74)',
          files: ['src/lanes/index.mjs'],
          prs: [74],
        }],
      },
    });

    const r1 = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0,
      probeTarget: probe,
      dispatch: async (msg) => { sent.push(msg); },
    });

    assert.equal(r1.ok, true);
    assert.equal(r1.alertsSent, 1);
    assert.equal(r1.targets[0].status, 'drift_alert');
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^\[部署漂移\] PraiseZhu\/praise-merge 线上 1111111 落后 main 2222222：PR #74；部署入口：M4 PRO scripts\/deploy\.sh --apply$/);

    // 第二轮同一 main 提交：不再重复报
    const r2 = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0 + 15 * 60 * 1000,
      probeTarget: probe,
      dispatch: async (msg) => { sent.push(msg); },
    });

    assert.equal(r2.ok, true);
    assert.equal(r2.alertsSent, 0);
    assert.equal(r2.targets[0].status, 'already_alerted');
    assert.equal(sent.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SC1/SC2：只改文档或测试的提交 → 不报（依赖 paths 过滤判定）', async () => {
  const target = makeTarget();
  const t0 = Date.parse('2026-12-15T12:00:00Z');
  const mergedAt = new Date(t0 - 90 * 60 * 1000).toISOString();

  // 只改 README.md 与 docs/
  const resDocs = await evaluateTargets({
    targets: [target],
    nowMs: t0,
    probeTarget: async () => ({
      mainSha: SHA_MAIN_1,
      live: { ok: true, sha: SHA_LIVE },
      compare: {
        status: 'ahead',
        aheadBy: 1,
        behindBy: 0,
        commits: [{
          sha: SHA_MAIN_1,
          date: mergedAt,
          message: 'docs: 补充说明 (#75)',
          files: ['README.md', 'docs/guide.md'],
          prs: [75],
        }],
      },
    }),
  });

  assert.equal(resDocs.alerts.length, 0);
  assert.equal(resDocs.targets[0].status, 'non_runtime_only');
  assert.deepEqual(resDocs.targets[0].runtimeCommits, []);

  // 只改测试文件（即使在 src/ 下命中 excludePaths）
  const resTests = await evaluateTargets({
    targets: [target],
    nowMs: t0,
    probeTarget: async () => ({
      mainSha: SHA_MAIN_2,
      live: { ok: true, sha: SHA_LIVE },
      compare: {
        status: 'ahead',
        aheadBy: 1,
        behindBy: 0,
        commits: [{
          sha: SHA_MAIN_2,
          date: mergedAt,
          message: 'test: 补单测 (#76)',
          files: ['tests/lanes.test.mjs', 'src/lanes.test.mjs'],
          prs: [76],
        }],
      },
    }),
  });

  assert.equal(resTests.alerts.length, 0);
  assert.equal(resTests.targets[0].status, 'non_runtime_only');
});

test('SC1：合入不到 30 分钟 → 不报；满 30 分钟后报一次', async () => {
  const target = makeTarget();
  const mergedTs = Date.parse('2026-12-15T10:00:00Z');
  const probe = async () => ({
    mainSha: SHA_MAIN_1,
    live: { ok: true, sha: SHA_LIVE },
    compare: {
      status: 'ahead',
      aheadBy: 1,
      behindBy: 0,
      commits: [{
        sha: SHA_MAIN_1,
        date: new Date(mergedTs).toISOString(),
        message: 'fix: 紧急修复 (#77)',
        files: ['src/index.mjs'],
        prs: [77],
      }],
    },
  });

  // 29 分钟：宽限期内不报
  const early = await evaluateTargets({
    targets: [target],
    nowMs: mergedTs + 29 * 60 * 1000,
    probeTarget: probe,
  });
  assert.equal(early.alerts.length, 0);
  assert.equal(early.targets[0].status, 'grace_period');
  assert.equal(early.targets[0].thresholdMinutes, 30);

  // 30 分钟：触发告警
  const due = await evaluateTargets({
    targets: [target],
    nowMs: mergedTs + 30 * 60 * 1000,
    probeTarget: probe,
  });
  assert.equal(due.alerts.length, 1);
  assert.equal(due.targets[0].status, 'drift_alert');
});

test('SC1：每天自动换版的仓（审查机）落后不到 26 小时 → 不报；超过 26 小时 → 报一次', async () => {
  const reviewTarget = makeTarget({
    repo: 'PraiseZhu/Review-PR',
    paths: ['mivo/**', 'review-pr/**'],
    deployEntry: '每天自动换版 auto-update.mjs',
    autoDailyUpdate: true,
  });
  const mergedTs = Date.parse('2026-12-14T08:00:00Z');
  const probe = async () => ({
    mainSha: SHA_MAIN_1,
    live: { ok: true, sha: SHA_LIVE },
    compare: {
      status: 'ahead',
      aheadBy: 1,
      behindBy: 0,
      commits: [{
        sha: SHA_MAIN_1,
        date: new Date(mergedTs).toISOString(),
        message: 'feat(mivo): 改进换版冒烟 (#299)',
        files: ['mivo/deploy/auto-update.mjs'],
        prs: [299],
      }],
    },
  });

  // 25 小时 59 分：不报
  const before26h = await evaluateTargets({
    targets: [reviewTarget],
    nowMs: mergedTs + (26 * 60 - 1) * 60 * 1000,
    probeTarget: probe,
  });
  assert.equal(before26h.alerts.length, 0);
  assert.equal(before26h.targets[0].status, 'grace_period');
  assert.equal(before26h.targets[0].thresholdMinutes, 26 * 60);

  // 26 小时整：报一次
  const at26h = await evaluateTargets({
    targets: [reviewTarget],
    nowMs: mergedTs + 26 * 60 * 60 * 1000,
    probeTarget: probe,
  });
  assert.equal(at26h.alerts.length, 1);
  assert.equal(at26h.targets[0].status, 'drift_alert');
  assert.match(at26h.alerts[0].message, /^\[部署漂移\] PraiseZhu\/Review-PR 线上 1111111 落后 main 2222222：PR #299/);
});

test('SC1：读不到线上版本 → 跳过并记录起始时间，连续 24 小时后报一次且不重复，恢复后清零', async () => {
  const dir = makeTempDir();
  try {
    const targetsPath = join(dir, 'targets.json');
    const target = makeTarget({
      repo: 'PraiseZhu/example-remote',
      host: 'SG-Cindy',
      versionSource: { type: 'git-head', path: '/home/ubuntu/example-remote', sshHost: 'cindy-sg-cindy' },
    });
    writeFileSync(targetsPath, JSON.stringify({ targets: [target] }));

    const t0 = Date.parse('2026-12-15T00:00:00Z');
    const sent = [];
    const unreachableProbe = async () => ({
      mainSha: SHA_MAIN_1,
      live: { ok: false, error: 'SSH cindy-sg-cindy 失败：Operation timed out' },
      compare: null,
    });

    // 第 0 小时：跳过，不报，记录 unreachableSince
    const r0 = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0,
      probeTarget: unreachableProbe,
      dispatch: async (msg) => { sent.push(msg); },
    });
    assert.equal(r0.alertsSent, 0);
    assert.equal(r0.targets[0].status, 'unreachable_skipped');
    assert.equal(readState(join(dir, 'deploy-drift-state.json')).repos['PraiseZhu/example-remote'].unreachableSince, new Date(t0).toISOString());

    // 第 23 小时：仍跳过
    const r23 = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0 + 23 * 60 * 60 * 1000,
      probeTarget: unreachableProbe,
      dispatch: async (msg) => { sent.push(msg); },
    });
    assert.equal(r23.alertsSent, 0);
    assert.equal(r23.targets[0].status, 'unreachable_skipped');

    // 第 24 小时：报一次
    const r24 = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0 + 24 * 60 * 60 * 1000,
      probeTarget: unreachableProbe,
      dispatch: async (msg) => { sent.push(msg); },
    });
    assert.equal(r24.alertsSent, 1);
    assert.equal(r24.targets[0].status, 'unreachable_alert');
    assert.match(sent[0], /^\[部署漂移\] PraiseZhu\/example-remote 连续 24 小时无法读取线上版本/);

    // 第 25 小时：不再重复报
    const r25 = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0 + 25 * 60 * 60 * 1000,
      probeTarget: unreachableProbe,
      dispatch: async (msg) => { sent.push(msg); },
    });
    assert.equal(r25.alertsSent, 0);
    assert.equal(r25.targets[0].status, 'unreachable_already_alerted');
    assert.equal(sent.length, 1);

    // 恢复可读并已追平：清空 unreachableSince 与 unreachableAlertedAt
    const rRecovered = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0 + 26 * 60 * 60 * 1000,
      probeTarget: async () => ({
        mainSha: SHA_MAIN_1,
        live: { ok: true, sha: SHA_MAIN_1 },
        compare: { status: 'identical', aheadBy: 0, behindBy: 0, commits: [] },
      }),
      dispatch: async (msg) => { sent.push(msg); },
    });
    assert.equal(rRecovered.targets[0].status, 'up_to_date');
    const saved = readState(join(dir, 'deploy-drift-state.json')).repos['PraiseZhu/example-remote'];
    assert.equal(saved.unreachableSince, undefined);
    assert.equal(saved.unreachableAlertedAt, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('边界场景：已报过的运行提交后再合并文档提交不重报；合并新运行提交按新提交重算 30 分钟宽限期', async () => {
  const dir = makeTempDir();
  try {
    const targetsPath = join(dir, 'targets.json');
    const target = makeTarget();
    writeFileSync(targetsPath, JSON.stringify({ targets: [target] }));

    const t0 = Date.parse('2026-12-15T10:00:00Z');
    const c1At = new Date(t0 - 40 * 60 * 1000).toISOString();
    const sent = [];

    // C1（影响运行，40m 前）触发第一次告警
    await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0,
      probeTarget: async () => ({
        mainSha: SHA_MAIN_1,
        live: { ok: true, sha: SHA_LIVE },
        compare: {
          status: 'ahead',
          aheadBy: 1,
          behindBy: 0,
          commits: [{ sha: SHA_MAIN_1, date: c1At, message: 'fix: a (#80)', files: ['src/a.mjs'], prs: [80] }],
        },
      }),
      dispatch: async (msg) => { sent.push(msg); },
    });
    assert.equal(sent.length, 1);

    // C2（只改文档）合入 main：最新运行提交仍是 C1，不重报
    const rDocsAfter = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0 + 15 * 60 * 1000,
      probeTarget: async () => ({
        mainSha: SHA_MAIN_2,
        live: { ok: true, sha: SHA_LIVE },
        compare: {
          status: 'ahead',
          aheadBy: 2,
          behindBy: 0,
          commits: [
            { sha: SHA_MAIN_1, date: c1At, message: 'fix: a (#80)', files: ['src/a.mjs'], prs: [80] },
            { sha: SHA_MAIN_2, date: new Date(t0 + 5 * 60 * 1000).toISOString(), message: 'docs: b (#81)', files: ['README.md'], prs: [81] },
          ],
        },
      }),
      dispatch: async (msg) => { sent.push(msg); },
    });
    assert.equal(rDocsAfter.alertsSent, 0);
    assert.equal(rDocsAfter.targets[0].status, 'already_alerted');

    // C3（新影响运行提交，仅 5 分钟前合入）：宽限期从 C3 起算，暂不报
    const c3Ts = t0 + 20 * 60 * 1000;
    const probeWithC3 = async () => ({
      mainSha: SHA_MAIN_3,
      live: { ok: true, sha: SHA_LIVE },
      compare: {
        status: 'ahead',
        aheadBy: 3,
        behindBy: 0,
        commits: [
          { sha: SHA_MAIN_1, date: c1At, message: 'fix: a (#80)', files: ['src/a.mjs'], prs: [80] },
          { sha: SHA_MAIN_2, date: new Date(t0 + 5 * 60 * 1000).toISOString(), message: 'docs: b (#81)', files: ['README.md'], prs: [81] },
          { sha: SHA_MAIN_3, date: new Date(c3Ts).toISOString(), message: 'feat: c (#82)', files: ['src/c.mjs'], prs: [82] },
        ],
      },
    });

    const rC3Early = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: c3Ts + 5 * 60 * 1000,
      probeTarget: probeWithC3,
      dispatch: async (msg) => { sent.push(msg); },
    });
    assert.equal(rC3Early.alertsSent, 0);
    assert.equal(rC3Early.targets[0].status, 'grace_period');

    // C3 满 30 分钟后：触发新告警
    const rC3Due = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: c3Ts + 31 * 60 * 1000,
      probeTarget: probeWithC3,
      dispatch: async (msg) => { sent.push(msg); },
    });
    assert.equal(rC3Due.alertsSent, 1);
    assert.equal(rC3Due.targets[0].status, 'drift_alert');
    assert.match(sent[1], /PR #80、#82/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dispatch 失败不落盘去重标记，下轮可自动重试；--dry-run 不写状态文件', async () => {
  const dir = makeTempDir();
  try {
    const targetsPath = join(dir, 'targets.json');
    writeFileSync(targetsPath, JSON.stringify({ targets: [makeTarget()] }));
    const t0 = Date.parse('2026-12-15T10:00:00Z');
    const probe = async () => ({
      mainSha: SHA_MAIN_1,
      live: { ok: true, sha: SHA_LIVE },
      compare: {
        status: 'ahead',
        aheadBy: 1,
        behindBy: 0,
        commits: [{ sha: SHA_MAIN_1, date: new Date(t0 - 40 * 60 * 1000).toISOString(), message: 'fix: x (#90)', files: ['src/x.mjs'], prs: [90] }],
      },
    });

    // --dry-run 不发消息也不写状态文件
    const dry = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      dryRun: true,
      nowMs: t0,
      probeTarget: probe,
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.alertsSent, 0);
    assert.equal(dry.pendingAlerts.length, 1);
    assert.deepEqual(readState(join(dir, 'deploy-drift-state.json')).repos, {});

    // 首次 dispatch 失败：ok=false 且不写 lastAlertedMainSha
    const failed = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0,
      probeTarget: probe,
      dispatch: async () => { throw new Error('host busy'); },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.alertsFailed, 1);
    assert.equal(readState(join(dir, 'deploy-drift-state.json')).repos['PraiseZhu/praise-merge'].lastAlertedMainSha, undefined);

    // 下一轮 dispatch 成功：重试送达并落盘
    const sent = [];
    const retried = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0 + 15 * 60 * 1000,
      probeTarget: probe,
      dispatch: async (msg) => { sent.push(msg); },
    });
    assert.equal(retried.ok, true);
    assert.equal(retried.alertsSent, 1);
    assert.equal(sent.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readLiveVersion 支持 file / git-head / http-json 及失败返回；cindy-script/1 协议收发与单实例锁', async () => {
  const dir = makeTempDir();
  try {
    const versionFile = join(dir, 'VERSION');
    writeFileSync(versionFile, `${SHA_LIVE}\n`);

    const fRes = await readLiveVersion(makeTarget({ versionSource: { type: 'file', path: versionFile } }));
    assert.deepEqual(fRes, { ok: true, sha: SHA_LIVE });

    const gRes = await readLiveVersion(
      makeTarget({ versionSource: { type: 'git-head', path: dir } }),
      { spawn: () => ({ status: 0, stdout: `${SHA_MAIN_1}\n`, stderr: '' }) },
    );
    assert.deepEqual(gRes, { ok: true, sha: SHA_MAIN_1 });

    const hRes = await readLiveVersion(
      makeTarget({ versionSource: { type: 'http-json', url: 'https://example.invalid/version.json', field: 'sha' } }),
      { fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ sha: SHA_MAIN_2 }) }) },
    );
    assert.deepEqual(hRes, { ok: true, sha: SHA_MAIN_2 });

    const badHttp = await readLiveVersion(
      makeTarget({ versionSource: { type: 'http-json', url: 'https://example.invalid/version.json', field: 'sha' } }),
      { fetchFn: async () => ({ ok: false, status: 503 }) },
    );
    assert.equal(badHttp.ok, false);
    assert.match(badHttp.error, /HTTP 503/);

    // cindy-script/1 protocol dispatch & completionFrame
    const written = [];
    const replies = [JSON.stringify({ protocol: 'cindy-script/1', type: 'call_result', id: 'drift-1', ok: true, result: { ok: true, wake_kind: 'queued' } })];
    const input = (async function* () { for (const line of replies) yield line; })();
    const receipt = await dispatchViaProtocol({
      targetSessionId: 'sess-1',
      message: '[部署漂移] test',
      callId: 'drift-1',
      input,
      write: (frame) => written.push(frame),
    });
    assert.equal(receipt.ok, true);
    assert.equal(written[0].method, 'sessions.dispatch');
    assert.equal(written[0].params.target_session_id, 'sess-1');
    const done = completionFrame({ ok: true, targets: [] });
    assert.equal(done.protocol, 'cindy-script/1');
    assert.equal(done.type, 'complete');
    assert.equal(JSON.parse(done.resultText).ok, true);

    // 单实例锁
    const lockPath = join(dir, 'deploy-drift.lock');
    const l1 = acquireLock(lockPath);
    const l2 = acquireLock(lockPath);
    assert.equal(l1.acquired, true);
    assert.equal(l2.acquired, false);
    l1.release();
    const l3 = acquireLock(lockPath);
    assert.equal(l3.acquired, true);
    l3.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('工具函数：glob、PR 号提取、CLI 参数解析', () => {
  const t = makeTarget();
  assert.equal(isRuntimePath('src/a/b.mjs', t), true);
  assert.equal(isRuntimePath('package.json', t), true);
  assert.equal(isRuntimePath('README.md', t), false);
  assert.equal(isRuntimePath('src/a/b.test.mjs', t), false);
  assert.deepEqual(filterRuntimeCommits([
    { sha: SHA_MAIN_1, files: ['README.md'] },
    { sha: SHA_MAIN_2, files: ['scripts/deploy.sh'] },
  ], t).map((c) => c.sha), [SHA_MAIN_2]);

  assert.deepEqual(extractPrNumbersFromMessage('feat: foo (#123) (#124)\nbody'), [123, 124]);
  assert.deepEqual(extractPrNumbersFromMessage('Merge pull request #88 from PraiseZhu/fix'), [88]);
  assert.deepEqual(extractPrNumbersFromMessage('chore: direct commit'), []);

  const parsed = parseCliArgs(['--dry-run', '--state-dir', '/tmp/s']);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.stateDir, '/tmp/s');
  assert.throws(() => parseCliArgs(['--unknown']));
  assert.throws(() => parseCliArgs(['--state-dir']));
});

const ORIGINAL_TARGETS = [
  'PraiseZhu/ai-workspace:tools/praise-merge',
  'PraiseZhu/vigil',
  'PraiseZhu/ai-workspace',
  'PraiseZhu/Review-PR',
  'PraiseZhu/pr-demos',
  'PraiseZhu/project-iris',
];

function loadStaticConfig() {
  const prevLv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = join(tmpdir(), 'deploy-drift-nonexistent-local-values.json');
  try {
    return loadTargetsConfig(DEFAULT_TARGETS_PATH);
  } finally {
    if (prevLv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLv;
  }
}

const workspace = 'PraiseZhu/ai-workspace';
const repairKey = workspace + ':tools/pr-repair';
const demoKey = workspace + ':tools/pr-demos';
const contentKey = 'PraiseZhu/pr-demos';
const REQUIRED_TARGETS = [...ORIGINAL_TARGETS, repairKey];
const allKeys = [...REQUIRED_TARGETS, demoKey];

function checkInventory(targets) {
  assert.deepEqual(targets.map(targetKey).sort(), [...allKeys].sort());
}

test('#835 启用修复工具，保留演示站停用和原 vigil 配置', () => {
  const { targets } = loadStaticConfig();
  const repair = targets.find(t => targetKey(t) === repairKey);
  assert.equal(repair.enabled, true);
  assert.match(repair.deployEntry, /git archive.*tools\/pr-repair.*VERSION.*watchers\/steward\/deploy\.mjs/);
  assert.doesNotMatch(repair.deployEntry, /\bmv\s+"\$root"/, '家目录保护禁止移走运行目录');
  assert.equal(targets.find(t => targetKey(t) === demoKey).enabled, false);
  assert.deepEqual(targets.find(t => t.repo === 'PraiseZhu/vigil'), {
    'repo': 'PraiseZhu/vigil',
    'branch': 'main',
    'host': 'M4 PRO',
    'versionSource': {
      'type': 'git-head',
      'path': '~/AI-Agent/Claude/projects/Project Vigil'
    },
    'paths': [
      'watchers/steward/bin/**',
      'watchers/steward/deploy.mjs',
      'watchers/mivo/bin/**',
      'watchers/cindy/bin/**',
      'watchers/acceptance/bin/**',
      'src/**',
      'scripts/**',
      'package.json'
    ],
    'excludePaths': [
      '**/*.md',
      '**/*.test.*',
      '**/*.spec.*',
      '**/fixtures/**',
      '**/tests/**'
    ],
    'deployEntry': 'M4 PRO ~/AI-Agent/Claude/projects/Project Vigil: git pull --ff-only origin main && node watchers/steward/deploy.mjs --check',
    'autoDailyUpdate': false
  });
});

test('#835 从模拟 VERSION 比对 main，仅运行文件触发对应 PR 的漂移提醒', async () => {
  const { targets, defaults } = loadStaticConfig();
  const repair = targets.find(t => targetKey(t) === repairKey);
  for (const [name, expected] of [
    ['steward.mjs', 'drift_alert'],
    ['README.md', 'non_runtime_only'],
    ['steward.test.mjs', 'non_runtime_only'],
  ]) {
    const github = {
      getBranchHead: () => SHA_MAIN_1,
      compareCommits(repo, base, head) {
        assert.deepEqual([repo, base, head], [workspace, SHA_LIVE, SHA_MAIN_1]);
        return { status: 'ahead', aheadBy: 1, commits: [{
          sha: head, date: '2026-01-01T00:00:00Z', prs: [42],
          files: ['tools/pr-repair/watchers/steward/bin/' + name],
        }] };
      },
    };
    const liveReader = t => readLiveVersion(t, { readFile: () => SHA_LIVE + '\n' });
    const result = await evaluateTargets({
      targets: [repair], defaults, nowMs: Date.parse('2026-01-02T00:00:00Z'),
      probeTarget: createLiveProbe({ github, liveReader }),
    });
    assert.equal(result.targets[0].status, expected, name);
    assert.deepEqual(result.alerts.map(a => a.prs), expected === 'drift_alert' ? [[42]] : []);
  }
});

test('#789 按标识核对迁入路径和旧匹配，等量替换也必须被发现', () => {
  const { targets } = loadStaticConfig();
  checkInventory(targets);
  assert.deepEqual(targets.find(t => targetKey(t) === repairKey).versionSource,
    { type: 'file', path: '~/pr-repair-runtime/VERSION' });
  const demo = targets.find(t => targetKey(t) === demoKey);
  assert.deepEqual(demo.versionSource, {
    type: 'http-json', url: 'https://<demo-site-host>/version.json', field: 'toolSha',
  });
  assert.throws(() => checkInventory([...targets.slice(1), makeTarget()]), assert.AssertionError);
  const cases = [
    ['pr-repair/watchers/steward/bin/steward.mjs', repairKey],
    ['pr-repair/watchers/steward/bin/steward-ack.mjs', repairKey],
    ['pr-repair/watchers/mivo/bin/mivo-main-red.mjs', repairKey],
    ['pr-repair/watchers/mivo/bin/mivo-author-nudge-script.py', repairKey],
    ['pr-demos/bin/pr-demos.mjs', demoKey],
    ['pr-demos/templates/page.html', demoKey],
    ['pr-demos/site/assets/app.css', demoKey],
    ['praise-merge/bin/start.mjs', REQUIRED_TARGETS[0]],
    ['praise-merge/config/policy.json', REQUIRED_TARGETS[0]],
    ['praise-merge/src/a.test.js'], ['praise-merge/tests/a.js'],
    ['lethe/scripts/fleet-sweeper.mjs', workspace],
    ['lethe/config/a.json', workspace], ['lethe/package.json', workspace],
    ['lethe/test/a.js'], ['pr-repair/README.md'], ['pr-repair/watchers/mivo/tests/a.py'],
    ['pr-repair/watchers/steward/bin/a.test.mjs'], ['pr-demos/src/a.spec.js'],
    ['pr-demos/entries/item.json'], ['pr-demos/demos/a.html'],
    ['pr-demos/tests/storage.test.mjs'], ['pr-demos-other/bin/a.js'],
  ];
  for (const [path, expected] of cases) {
    const hits = targets.filter(t => t.repo === workspace && isRuntimePath('tools/' + path, t));
    assert.deepEqual(hits.map(targetKey), expected ? [expected] : [], path);
  }
});

test('#789 同一站点的工具、内容分别比对，缺字段不借用其他提交', async () => {
  const { targets } = loadStaticConfig();
  const pair = [demoKey, contentKey].map(key => {
    const t = targets.find(t => targetKey(t) === key);
    return { ...t, enabled: true, versionSource: { ...t.versionSource, url: 'https://demo.example.invalid/version.json' } };
  });
  for (const [toolSha, sha, expected, unrelated] of [
    [SHA_LIVE, SHA_MAIN_2, ['drift_alert', 'up_to_date']],
    [SHA_MAIN_1, SHA_LIVE, ['up_to_date', 'drift_alert']],
    [SHA_LIVE, SHA_LIVE, ['drift_alert', 'drift_alert']],
    [undefined, SHA_MAIN_2, ['unreachable_skipped', 'up_to_date']],
    [SHA_MAIN_1, undefined, ['up_to_date', 'unreachable_skipped']],
    [SHA_LIVE, SHA_MAIN_2, ['non_runtime_only', 'up_to_date'], true],
  ]) {
    const github = {
      getBranchHead: repo => repo === workspace ? SHA_MAIN_1 : SHA_MAIN_2,
      compareCommits(repo, base, head) {
        assert.equal(base, SHA_LIVE);
        const files = unrelated ? ['tools/lethe/scripts/a.mjs'] : repo === workspace ? ['tools/pr-demos/src/site.mjs'] : ['entries/item.json'];
        return { status: 'ahead', aheadBy: 1, commits: [{ sha: head, date: '2026-01-01T00:00:00Z', files }] };
      },
    };
    const liveReader = t => readLiveVersion(t, {
      fetchFn: async () => ({ ok: true, json: async () => ({ toolSha, sha }) }),
    });
    const result = await evaluateTargets({ targets: pair, nowMs: Date.parse('2026-01-02T00:00:00Z'),
      probeTarget: createLiveProbe({ github, liveReader }) });
    assert.deepEqual(result.targets.map(t => t.status), expected);
  }
});

test('#789 未启用不探测，启用后缺版本、上游报错与旧目标互不遮蔽，切回保留附加项', async () => {
  const { targets } = loadStaticConfig();
  const extra = makeTarget({ repo: 'example/extra' });
  const installed = [...targets, extra];
  const calls = [];
  const probeTarget = createLiveProbe({
    github: {
      getBranchHead: () => SHA_MAIN_1,
      compareCommits: () => { throw new Error('HTTP 503'); },
    },
    liveReader(t) {
      calls.push(targetKey(t));
      if (targetKey(t) === repairKey) {
        return readLiveVersion(t, { readFile: () => { throw new Error('ENOENT VERSION'); } });
      }
      return { ok: true, sha: targetKey(t) === demoKey ? SHA_LIVE : SHA_MAIN_1 };
    },
  });
  const enabled = installed.map(t => ({ ...t, enabled: true }));
  const on = await evaluateTargets({ targets: enabled, probeTarget });
  assert.deepEqual(calls, [...allKeys, extra.repo]);
  assert.equal(on.ok, false);
  assert.equal(on.githubErrors, 1);
  assert.match(on.targets.find(t => t.target === demoKey).error, /503/);
  assert.match(on.targets.find(t => t.target === repairKey).error, /ENOENT VERSION/);
  calls.length = 0;
  const off = await evaluateTargets({ targets: installed.map(t => targetKey(t) === repairKey ? { ...t, enabled: false } : t),
    probeTarget, state: on.nextState });
  assert.deepEqual(calls, [...ORIGINAL_TARGETS, extra.repo]);
  assert.deepEqual(off.targets.map(t => t.target), calls);
  assert.equal(off.ok, true);
  assert.equal(off.nextState.repos[repairKey], undefined);
  assert.equal(off.alerts.length, 0);
});

test('#789 配置拒绝字符串开关和停用目标重名', () => {
  const dir = makeTempDir();
  try {
    const path = join(dir, 'targets.json');
    const t = makeTarget({ id: repairKey, repo: workspace, enabled: false });
    writeFileSync(path, JSON.stringify({ targets: [t, { ...t, enabled: true }] }));
    assert.throws(() => loadTargetsConfig(path), /部署目标重复/);
    writeFileSync(path, JSON.stringify({ targets: [{ ...t, enabled: 'false' }] }));
    assert.throws(() => loadTargetsConfig(path), /enabled/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#789 上游比较或提交详情读取失败不能算作无运行变更', async () => {
  const { targets } = loadStaticConfig();
  const demo = targets.find(t => targetKey(t) === demoKey);
  for (const data of [{}, {
    status: 'ahead', ahead_by: 2, commits: [{ sha: SHA_MAIN_1 }, { sha: SHA_MAIN_2 }], files: [],
  }]) {
    const github = createGithubClient({
      tokenResolver: () => 'fixture',
      spawn: (_, args) => {
        const api = args[1];
        if (api.includes('/commits/')) return { status: 1, stderr: 'HTTP 503' };
        const body = api.includes('/compare/') ? data : { object: { sha: SHA_MAIN_2 } };
        return { status: 0, stdout: JSON.stringify(body) };
      },
    });
    const result = await evaluateTargets({
      targets: [{ ...demo, enabled: true }, makeTarget()],
      probeTarget: createLiveProbe({ github, liveReader: t => ({
        ok: true, sha: targetKey(t) === demoKey ? SHA_LIVE : SHA_MAIN_2,
      }) }),
    });
    assert.deepEqual(result.targets.map(t => t.status), ['github_error', 'up_to_date']);
    assert.equal(result.ok, false);
  }
});

test('#783：按部署标识逐一探测，保留目标返回 404 时仍报错并继续', async () => {
  const { targets, defaults } = loadStaticConfig();
  for (const failingKey of [null, 'PraiseZhu/vigil']) {
    const calls = [];
    const result = await evaluateTargets({
      targets,
      defaults,
      probeTarget: async (target) => {
        calls.push(targetKey(target));
        if (targetKey(target) === failingKey) throw new Error('HTTP 404');
        return { mainSha: SHA_LIVE, live: { ok: true, sha: SHA_LIVE } };
      },
    });
    assert.deepEqual(calls, REQUIRED_TARGETS);
    assert.equal(result.githubErrors, failingKey ? 1 : 0);
    assert.equal(result.ok, failingKey === null);
  }
});

test('SC3/SC5：deploy-targets.json 结构合法且覆盖盘点必查仓；SKILL.md 包含「收到部署漂移提醒」一节与 --cindy-script 调用说明', () => {
  const { targets } = loadStaticConfig();
  assert.equal(targets.some((t) => t.repo === 'PraiseZhu/grok-bot-hub'), false);
  const repos = new Set(targets.map((t) => t.repo));
  // 按部署目标核对：工作台仓按模块分别核对，PraiseZhu/ai-workspace#260
  const keys = new Set(targets.map((t) => targetKey(t)));
  for (const repo of allKeys) {
    assert.ok(keys.has(repo), `deploy-targets.json 缺少必查仓 ${repo}`);
  }
  assert.equal(keys.size, allKeys.length, 'deploy-targets.json 数量应与盘点清单严格一致');
  assert.equal(targets.length, allKeys.length, '每条部署目标的状态键都不重复');
  assert.equal(repos.has('PraiseZhu/panoptes'), false, 'cindy-cloud 已退役，panoptes 未在 SG-Cindy 部署，不应保留 cindy-cloud 目标');
  assert.equal(readFileSync(DEFAULT_TARGETS_PATH, 'utf8').includes('cindy-cloud'), false, 'deploy-targets.json 不得包含已退役的 cindy-cloud');
  assert.equal(targets.some((t) => /cindy-cloud/i.test(JSON.stringify(t))), false, '解析后的部署目标不得包含 cindy-cloud');
  assert.equal(repos.has('PraiseZhu/praise-merge'), false, '合并伙伴已并入工作台仓 tools/praise-merge（PraiseZhu/ai-workspace#260）');
  const merger = targets.find((t) => targetKey(t) === 'PraiseZhu/ai-workspace:tools/praise-merge');
  assert.equal(merger.repo, 'PraiseZhu/ai-workspace');
  assert.ok(merger.paths.every((p) => p.startsWith('tools/praise-merge/')), '合并伙伴一条只盯 tools/praise-merge/ 下的运行文件');
  assert.equal(merger.versionSource.path, '~/praise-merge-runtime/VERSION');
  assert.match(merger.deployEntry, /Project ClaudeHome: git pull --ff-only origin main && tools\/praise-merge\/scripts\/deploy\.sh --apply/);
  const reviewPr = targets.find((t) => t.repo === 'PraiseZhu/Review-PR');
  assert.equal(reviewPr.autoDailyUpdate, true);
  // 排除清单不应误入
  assert.equal(repos.has('PraiseZhu/project-skills'), false);
  assert.equal(repos.has('PraiseZhu/lethe'), false, '扫地僧已并入工作台仓 tools/lethe（PraiseZhu/ai-workspace#241）');
  const sweeper = targets.find((t) => targetKey(t) === 'PraiseZhu/ai-workspace');
  assert.ok(sweeper.paths.every((p) => p.startsWith('tools/lethe/')), '工作台仓只盯扫地僧运行文件，不把整仓当部署目标');
  assert.match(sweeper.versionSource.path, /Project ClaudeHome$/);
  assert.equal(repos.has('xindong/cindy-mivo-plugin'), false);

  const skillText = readFileSync(SKILL_MD, 'utf8');
  assert.ok(skillText.includes('## 收到部署漂移提醒'), 'SKILL.md 缺少「## 收到部署漂移提醒」一节');
  assert.ok(skillText.includes('[部署漂移]'), 'SKILL.md 缺少 [部署漂移] 前缀说明');
  assert.ok(skillText.includes('--cindy-script'), 'SKILL.md 缺少定时任务 --cindy-script 调用方式说明');
  assert.ok(skillText.includes('按仓内已有部署入口部署') || skillText.includes('已有部署入口'), 'SKILL.md 缺少按授权部署说明');
  assert.ok(skillText.includes('攒起来') && skillText.includes('问用户'), 'SKILL.md 缺少无授权 PR 攒起来问用户说明');
});

test('审查回归：GitHub API / 令牌失败（github_error）不静默报绿，ok=false 且不阻断其余仓巡检', async () => {
  const dir = makeTempDir('deploy-drift-gherr-');
  try {
    const targetsPath = join(dir, 'targets.json');
    const t1 = makeTarget({ repo: 'PraiseZhu/praise-merge' });
    const t2 = makeTarget({ repo: 'PraiseZhu/vigil' });
    writeFileSync(targetsPath, JSON.stringify({ targets: [t1, t2] }));

    const t0 = Date.parse('2026-12-15T10:00:00Z');
    const sent = [];
    const summary = await runDeployDrift({
      targetsPath,
      stateDir: dir,
      nowMs: t0,
      probeTarget: async (target) => {
        if (target.repo === 'PraiseZhu/praise-merge') {
          const err = new Error('无法获取 PraiseZhu 的 GitHub App 令牌');
          err.liveSha = SHA_LIVE;
          err.mainSha = SHA_MAIN_1;
          throw err;
        }
        return {
          mainSha: SHA_MAIN_2,
          live: { ok: true, sha: SHA_LIVE },
          compare: {
            status: 'ahead',
            aheadBy: 1,
            behindBy: 0,
            commits: [{
              sha: SHA_MAIN_2,
              date: new Date(t0 - 45 * 60 * 1000).toISOString(),
              message: 'fix: vigil (#533)',
              files: ['src/index.mjs'],
              prs: [533],
            }],
          },
        };
      },
      dispatch: async (msg) => { sent.push(msg); },
    });

    assert.equal(summary.ok, false);
    assert.equal(summary.githubErrors, 1);
    assert.equal(summary.alertsSent, 1);
    assert.equal(sent.length, 1);
    const errRow = summary.targets.find((r) => r.repo === 'PraiseZhu/praise-merge');
    assert.equal(errRow.status, 'github_error');
    assert.equal(errRow.liveSha, SHA_LIVE);
    assert.equal(errRow.mainSha, SHA_MAIN_1);
    const okRow = summary.targets.find((r) => r.repo === 'PraiseZhu/vigil');
    assert.equal(okRow.status, 'drift_alert');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('经软链调用 deploy-drift.mjs（如 ~/.claude/skills/...）正常进入 CLI 并输出单行 JSON', () => {
  const dir = makeTempDir('deploy-drift-symlink-');
  try {
    const scriptReal = fileURLToPath(new URL('../scripts/deploy-drift.mjs', import.meta.url));
    const linkPath = join(dir, 'deploy-drift-link.mjs');
    symlinkSync(scriptReal, linkPath);
    const emptyTargets = join(dir, 'targets.json');
    writeFileSync(emptyTargets, JSON.stringify({ targets: [] }));
    const res = spawnSync(process.execPath, [linkPath, '--dry-run', '--targets', emptyTargets, '--state-dir', dir], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dryRun, true);
    assert.deepEqual(parsed.targets, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#240 SC7：缺 local-values.json 时拦截占位 URL 不调 fetchFn；配置后相对路径也替换并校验 vault_deploy_target', async () => {
  const dir = makeTempDir('deploy-drift-sc7-');
  const prevLv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  try {
    process.env.AI_WORKSPACE_LOCAL_VALUES = join(dir, 'missing.json');
    const { targets } = loadTargetsConfig(DEFAULT_TARGETS_PATH);
    const prDemos = targets.find((t) => t.repo === 'PraiseZhu/pr-demos');
    assert.ok(prDemos.versionSource.url.includes('<demo-site-host>'));
    let fetchCalled = 0;
    const res = await readLiveVersion(prDemos, {
      fetchFn: async () => { fetchCalled += 1; return { ok: true, json: async () => ({ sha: 'a'.repeat(40) }) }; },
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /demo_site_host.*local-values\.json/);
    assert.equal(fetchCalled, 0, '未配置 demo_site_host 时绝不能对占位 URL 发起 fetch');

    const lvPath = join(dir, 'local-values.json');
    writeFileSync(lvPath, JSON.stringify({
      internal_hosts: { demo_site_host: 'demo.example.invalid' },
      secret_names: {
        vault_deploy_target: {
          repo: 'PraiseZhu/example-vault',
          paths: ['scripts/'],
          deployEntry: 'echo ok',
          versionSource: { type: 'http-json', url: 'https://demo.example.invalid/v.json' },
        },
      },
    }));
    process.env.AI_WORKSPACE_LOCAL_VALUES = lvPath;
    const relTargets = loadTargetsConfig('skills/build-accept/deploy-targets.json').targets;
    assert.equal(relTargets.find((t) => t.repo === 'PraiseZhu/pr-demos').versionSource.url, 'https://demo.example.invalid/version.json');
    assert.ok(relTargets.some((t) => t.repo === 'PraiseZhu/example-vault'));

    writeFileSync(lvPath, JSON.stringify({
      secret_names: { vault_deploy_target: { repo: 'bad-repo-format' } },
    }));
    assert.throws(() => loadTargetsConfig(DEFAULT_TARGETS_PATH), /无效的 repo/);
  } finally {
    if (prevLv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#260 SC6：同一个仓有两条部署目标时各自存状态，互不覆盖；没写不同 id 的同仓目标在读清单时报错', async () => {
  const lethe = makeTarget({ repo: 'PraiseZhu/ai-workspace', paths: ['tools/lethe/scripts/**'], deployEntry: 'sync-fleet' });
  const merger = makeTarget({ id: 'PraiseZhu/ai-workspace:tools/praise-merge', repo: 'PraiseZhu/ai-workspace', paths: ['tools/praise-merge/src/**'], deployEntry: 'tools/praise-merge/scripts/deploy.sh --apply' });
  assert.equal(targetKey(lethe), 'PraiseZhu/ai-workspace');
  assert.equal(targetKey(merger), 'PraiseZhu/ai-workspace:tools/praise-merge');

  const t0 = Date.parse('2026-12-17T10:00:00Z');
  const oldMerge = new Date(t0 - 45 * 60 * 1000).toISOString();
  const commits = [
    { sha: SHA_MAIN_1, date: oldMerge, files: ['tools/lethe/scripts/sweep.mjs'], prs: [241] },
    { sha: SHA_MAIN_2, date: oldMerge, files: ['tools/praise-merge/src/tick.mjs'], prs: [260] },
  ];
  // 第一轮：扫地僧已是最新，合并伙伴落后 → 只给合并伙伴一条报警，状态记在它自己的键下
  const probe1 = async (target) => ({
    mainSha: SHA_MAIN_2,
    live: { ok: true, sha: target.id ? SHA_LIVE : SHA_MAIN_2 },
    compare: { status: 'ahead', aheadBy: 2, behindBy: 0, commits },
  });
  const r1 = await evaluateTargets({ targets: [lethe, merger], nowMs: t0, probeTarget: probe1 });
  assert.deepEqual(r1.targets.map((r) => [r.target, r.status]), [['PraiseZhu/ai-workspace', 'up_to_date'], ['PraiseZhu/ai-workspace:tools/praise-merge', 'drift_alert']]);
  assert.equal(r1.alerts.length, 1);
  assert.match(r1.alerts[0].message, /^\[部署漂移\] PraiseZhu\/ai-workspace:tools\/praise-merge 线上 1111111 落后 main 3333333：PR #260；/);
  for (const alert of r1.alerts) alert.commitState(r1.nextState);
  assert.equal(r1.nextState.repos['PraiseZhu/ai-workspace:tools/praise-merge'].lastAlertedMainSha, SHA_MAIN_2);
  assert.equal(r1.nextState.repos['PraiseZhu/ai-workspace'].lastAlertedMainSha, undefined, '合并伙伴的报警不写进扫地僧的状态');

  // 第二轮：扫地僧也落后到同一个 main 提交 → 仍要报（不被合并伙伴已报的状态挡住）；合并伙伴不重复报
  const probe2 = async () => ({
    mainSha: SHA_MAIN_2,
    live: { ok: true, sha: SHA_LIVE },
    compare: { status: 'ahead', aheadBy: 2, behindBy: 0, commits },
  });
  const r2 = await evaluateTargets({ targets: [lethe, merger], state: r1.nextState, nowMs: t0 + 60_000, probeTarget: probe2 });
  assert.deepEqual(r2.targets.map((r) => [r.target, r.status]), [['PraiseZhu/ai-workspace', 'drift_alert'], ['PraiseZhu/ai-workspace:tools/praise-merge', 'already_alerted']]);
  for (const alert of r2.alerts) alert.commitState(r2.nextState);
  assert.equal(r2.nextState.repos['PraiseZhu/ai-workspace'].lastAlertedRuntimeSha, SHA_MAIN_1);
  assert.equal(r2.nextState.repos['PraiseZhu/ai-workspace:tools/praise-merge'].lastAlertedRuntimeSha, SHA_MAIN_2);

  // runDeployDrift 的汇总（待发、已发、投递失败）也带目标键，分得清是扫地僧还是合并伙伴
  const sumDir = makeTempDir('deploy-drift-sum-');
  try {
    const targetsPath = join(sumDir, 'targets.json');
    writeFileSync(targetsPath, JSON.stringify({ targets: [lethe, merger] }));
    const dry = await runDeployDrift({ targetsPath, stateDir: sumDir, nowMs: t0, probeTarget: probe1, dryRun: true });
    assert.deepEqual(dry.pendingAlerts.map((a) => a.target), ['PraiseZhu/ai-workspace:tools/praise-merge']);
    const failed = await runDeployDrift({ targetsPath, stateDir: sumDir, nowMs: t0, probeTarget: probe1, dispatch: async () => { throw new Error('session offline'); } });
    assert.deepEqual(failed.dispatchErrors, [{ repo: 'PraiseZhu/ai-workspace', target: 'PraiseZhu/ai-workspace:tools/praise-merge', error: 'session offline' }]);
    const sent = await runDeployDrift({ targetsPath, stateDir: sumDir, nowMs: t0, probeTarget: probe1, dispatch: async () => {} });
    assert.deepEqual(sent.dispatched.map((a) => [a.repo, a.target]), [['PraiseZhu/ai-workspace', 'PraiseZhu/ai-workspace:tools/praise-merge']]);
  } finally {
    rmSync(sumDir, { recursive: true, force: true });
  }

  const dir = makeTempDir('deploy-drift-dup-');
  try {
    const targetsPath = join(dir, 'targets.json');
    writeFileSync(targetsPath, JSON.stringify({ targets: [lethe, { ...merger, id: undefined }] }));
    assert.throws(() => loadTargetsConfig(targetsPath), /部署目标重复：PraiseZhu\/ai-workspace；同一个仓有多条部署目标时，给每条写不同的 id/);
    writeFileSync(targetsPath, JSON.stringify({ targets: [lethe, merger] }));
    assert.deepEqual(loadTargetsConfig(targetsPath).targets.map(targetKey), ['PraiseZhu/ai-workspace', 'PraiseZhu/ai-workspace:tools/praise-merge']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── #349 夜间静默窗：窗内不推送、不记已报；窗外或 --ignore-quiet-window 照常推送 ──

function driftProbe(mergedAt) {
  return async () => ({
    mainSha: SHA_MAIN_1,
    live: { ok: true, sha: SHA_LIVE },
    compare: {
      status: 'ahead',
      aheadBy: 1,
      behindBy: 0,
      commits: [{ sha: SHA_MAIN_1, date: mergedAt, message: 'feat: 夜间合入 (#90)', files: ['src/a.mjs'], prs: [90] }],
    },
  });
}

test('#349 SC2：静默窗内照常巡检但不向主会话推送、不记已报；窗外第一轮照常推送且只推一次', async () => {
  const dir = makeTempDir('deploy-drift-quiet-');
  try {
    const targetsPath = join(dir, 'targets.json');
    writeFileSync(targetsPath, JSON.stringify({ targets: [makeTarget()] }));
    const night = Date.parse('2026-12-17T17:00:00Z'); // 01:00 Asia/Shanghai
    const probe = driftProbe(new Date(night - 60 * 60 * 1000).toISOString());
    const sent = [];
    const dispatch = async (message) => { sent.push(message); };

    const r1 = await runDeployDrift({ targetsPath, stateDir: dir, nowMs: night, probeTarget: probe, dispatch, quietWindow: '00:00-08:30' });
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 'QUIET_WINDOW');
    assert.equal(r1.deferredAlerts, 1);
    assert.equal(r1.alertsSent, 0);
    assert.equal(r1.quietWindow.active, true);
    assert.equal(r1.quietWindow.window, '00:00-08:30');
    assert.equal(r1.quietWindow.resumeAt, '2026-12-18T00:30:00.000Z');
    assert.equal(sent.length, 0);
    const state = readState(join(dir, 'deploy-drift-state.json'));
    const repoStates = Object.values(state.repos || {});
    assert.ok(repoStates.every((r) => r.lastAlertedMainSha === undefined && r.lastAlertedAt === undefined), '静默窗内不记已报');

    const day = Date.parse('2026-12-18T02:00:00Z'); // 10:00 Asia/Shanghai
    const r2 = await runDeployDrift({ targetsPath, stateDir: dir, nowMs: day, probeTarget: probe, dispatch, quietWindow: '00:00-08:30' });
    assert.equal(r2.status, undefined);
    assert.equal(r2.quietWindow.active, false);
    assert.equal(r2.alertsSent, 1);
    assert.equal(sent.length, 1);

    const r3 = await runDeployDrift({ targetsPath, stateDir: dir, nowMs: day + 15 * 60 * 1000, probeTarget: probe, dispatch, quietWindow: '00:00-08:30' });
    assert.equal(r3.alertsSent, 0);
    assert.equal(sent.length, 1, '白班补发后不重复');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#349 SC2：--ignore-quiet-window（quietWindow=null）与 off 时静默窗内照常推送', async () => {
  for (const quietWindow of [null, 'off']) {
    const dir = makeTempDir('deploy-drift-quiet-ignore-');
    try {
      const targetsPath = join(dir, 'targets.json');
      writeFileSync(targetsPath, JSON.stringify({ targets: [makeTarget()] }));
      const night = Date.parse('2026-12-17T17:00:00Z');
      const sent = [];
      const r = await runDeployDrift({
        targetsPath,
        stateDir: dir,
        nowMs: night,
        probeTarget: driftProbe(new Date(night - 60 * 60 * 1000).toISOString()),
        dispatch: async (m) => { sent.push(m); },
        quietWindow,
      });
      assert.equal(r.status, undefined, String(quietWindow));
      assert.equal(r.alertsSent, 1);
      assert.equal(sent.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const ignored = parseCliArgs(['--ignore-quiet-window', '--now', '2026-12-17T17:00:00Z']);
  assert.equal(ignored.ignoreQuietWindow, true);
  assert.equal(ignored.nowMs, Date.parse('2026-12-17T17:00:00Z'));
  assert.throws(() => parseCliArgs(['--now', 'not-a-time']));
});

test('#349 SC2：CLI 默认开启 00:00-08:30 静默窗，环境变量可改窗口，非法配置启动即报错', () => {
  const dir = makeTempDir('deploy-drift-quiet-cli-');
  try {
    const script = fileURLToPath(new URL('../scripts/deploy-drift.mjs', import.meta.url));
    const emptyTargets = join(dir, 'targets.json');
    writeFileSync(emptyTargets, JSON.stringify({ targets: [] }));
    const run = (args, env = {}) => spawnSync(process.execPath, [script, '--dry-run', '--targets', emptyTargets, '--state-dir', dir, ...args], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, BUILD_ACCEPT_QUIET_WINDOW: '', BUILD_ACCEPT_QUIET_TZ: '', ...env },
    });
    const night = '2026-12-18T01:00:00+08:00';
    const quiet = run(['--now', night]);
    assert.equal(quiet.status, 0, quiet.stderr);
    const q = JSON.parse(quiet.stdout.trim());
    assert.equal(q.status, 'QUIET_WINDOW');
    assert.equal(q.quietWindow.window, '00:00-08:30');
    assert.equal(q.quietWindow.timezone, 'Asia/Shanghai');

    const ignored = JSON.parse(run(['--now', night, '--ignore-quiet-window']).stdout.trim());
    assert.equal(ignored.status, undefined);
    assert.equal(ignored.quietWindow, undefined);

    const day = JSON.parse(run(['--now', '2026-12-18T10:00:00+08:00']).stdout.trim());
    assert.equal(day.status, undefined);
    assert.equal(day.quietWindow.active, false);

    const custom = JSON.parse(run(['--now', '2026-12-18T23:30:00+08:00'], { BUILD_ACCEPT_QUIET_WINDOW: '22:00-07:00' }).stdout.trim());
    assert.equal(custom.status, 'QUIET_WINDOW');
    assert.equal(custom.quietWindow.window, '22:00-07:00');

    const bad = run(['--now', night], { BUILD_ACCEPT_QUIET_WINDOW: '8:00' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /静默窗/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#349 静默窗边界与解析：起点含、终点不含、可跨午夜，off 关闭，非法输入报错', () => {
  const at = (iso, spec = '00:00-08:30', tz = 'Asia/Shanghai') => quietWindowStatus(Date.parse(iso), spec, tz);
  assert.equal(at('2026-12-18T00:00:00+08:00').active, true);
  assert.equal(at('2026-12-18T08:29:59+08:00').active, true);
  assert.equal(at('2026-12-18T08:30:00+08:00').active, false);
  assert.equal(at('2026-12-17T23:59:00+08:00').active, false);
  assert.equal(at('2026-12-18T06:59:00+08:00', '22:00-07:00').active, true);
  assert.equal(at('2026-12-18T21:59:00+08:00', '22:00-07:00').active, false);
  assert.equal(at('2026-12-18T03:00:00+08:00', 'off').window, 'off');
  assert.deepEqual(parseQuietWindow(''), { start: 0, end: 510 });
  assert.equal(parseQuietWindow('OFF'), null);
  for (const bad of ['8:00', '25:00-08:00', '08:00-08:00', '00:00-24:30']) assert.throws(() => parseQuietWindow(bad), bad);
  assert.throws(() => quietWindowStatus(Date.now(), '00:00-08:30', 'Not/AZone'));
});

test('#659 SC1：全独立单、全子单、[独立单, 子单] 混合三种批次都返回 BUILD、不抛错且状态照常提交', async () => {
  const build = 'central-build';
  const values = { session_ids: { build } };
  const prs = {
    10: { body: '任务 issue：org/tasks#100' }, // 独立单
    11: { body: '任务 issue：org/tasks#101' }, // 独立单
    20: { body: '任务 issue：org/tasks#200' }, // 子单（正文声明总 issue）
    21: { body: '任务 issue：org/tasks#201' }, // 子单（parent_issue_url）
    30: { body: '任务 issue：org/tasks#999' }, // 无法核实（不再阻断发给 BUILD）
  };
  const issues = {
    100: { title: '独立需求 A', body: '说明' },
    101: { title: '独立需求 B', body: '说明' },
    200: { title: '[子1/2] 拆分任务', body: '> 子 issue · 总 issue org/tasks#1' },
    201: { title: '带 parent_issue_url 的子单', body: '说明', parent_issue_url: 'https://api.github.com/repos/org/tasks/issues/1' },
  };
  const client = createGithubClient({
    tokenResolver: () => 'fixture',
    spawn: (_, args) => {
      const mPr = /^repos\/org\/runtime\/pulls\/(\d+)$/.exec(args[1] || '');
      if (mPr) return { status: 0, stdout: JSON.stringify(prs[Number(mPr[1])] ?? null) };
      const mIssue = /^repos\/org\/tasks\/issues\/(\d+)$/.exec(args[1] || '');
      if (mIssue) return { status: 0, stdout: JSON.stringify(issues[Number(mIssue[1])] ?? null) };
      return { status: 1, stdout: '', stderr: `unexpected endpoint ${args[1]}` };
    },
  });

  // 全独立单、全子单、混合批次、空批次一律返回 BUILD，不抛错
  assert.equal(driftTarget({ repo: 'org/runtime', prs: [10] }, build, client, values), build);
  assert.equal(driftTarget({ repo: 'org/runtime', prs: [10, 11] }, build, client, values), build);
  assert.equal(driftTarget({ repo: 'org/runtime', prs: [10] }, build, client, {}), build);
  assert.equal(driftTarget({ repo: 'org/runtime', prs: [20] }, build, client, values), build);
  assert.equal(driftTarget({ repo: 'org/runtime', prs: [20, 21] }, build, client, values), build);
  assert.equal(driftTarget({ repo: 'org/runtime', prs: [10, 20] }, build, client, values), build);
  assert.equal(driftTarget({ repo: 'org/runtime', prs: [20, 10] }, build, client, values), build);
  assert.equal(driftTarget({ repo: 'org/runtime', prs: [10, 30] }, build, client, values), build);
  assert.equal(driftTarget({ repo: 'org/runtime', prs: [] }, build, client, values), build);

  // 端到端通过 runDeployDrift 验证全独立单、全子单、混合三种批次均发给 BUILD 且状态照常落盘
  const batches = [
    { name: 'all-standalone', commits: [10, 11] },
    { name: 'all-child', commits: [20, 21] },
    { name: 'mixed', commits: [10, 20] },
  ];
  for (const batch of batches) {
    const dir = makeTempDir(`deploy-drift-${batch.name}-`);
    try {
      const targetsPath = join(dir, 'targets.json');
      const target = makeTarget({ repo: 'org/runtime' });
      writeFileSync(targetsPath, JSON.stringify({ targets: [target] }));
      const t0 = Date.parse('2026-12-25T10:00:00Z');
      const oldAt = new Date(t0 - 45 * 60 * 1000).toISOString();
      const probe = async () => ({
        mainSha: SHA_MAIN_2,
        live: { ok: true, sha: SHA_LIVE },
        compare: {
          status: 'ahead',
          aheadBy: 2,
          behindBy: 0,
          commits: [
            { sha: SHA_MAIN_1, date: oldAt, message: `feat: a (#${batch.commits[0]})`, files: ['src/a.mjs'], prs: [batch.commits[0]] },
            { sha: SHA_MAIN_2, date: oldAt, message: `fix: b (#${batch.commits[1]})`, files: ['src/b.mjs'], prs: [batch.commits[1]] },
          ],
        },
      });
      const sent = [];
      const r1 = await runDeployDrift({
        targetsPath,
        stateDir: dir,
        nowMs: t0,
        probeTarget: probe,
        dispatch: async (message, _callId, alert) => {
          const to = driftTarget(alert, build, client, values);
          sent.push({ to, message });
        },
      });
      assert.equal(r1.ok, true, batch.name);
      assert.equal(r1.alertsSent, 1, batch.name);
      assert.equal(r1.alertsFailed, 0, batch.name);
      assert.equal(sent.length, 1, batch.name);
      assert.equal(sent[0].to, build, batch.name);
      const saved = readState(join(dir, 'deploy-drift-state.json')).repos['org/runtime'];
      assert.equal(saved.lastAlertedMainSha, SHA_MAIN_2, batch.name);
      assert.equal(saved.lastAlertedRuntimeSha, SHA_MAIN_2, batch.name);

      // 状态已提交，第二轮不再重复发
      const r2 = await runDeployDrift({
        targetsPath,
        stateDir: dir,
        nowMs: t0 + 15 * 60 * 1000,
        probeTarget: probe,
        dispatch: async (message, _callId, alert) => {
          sent.push({ to: driftTarget(alert, build, client, values), message });
        },
      });
      assert.equal(r2.ok, true, batch.name);
      assert.equal(r2.alertsSent, 0, batch.name);
      assert.equal(r2.targets[0].status, 'already_alerted', batch.name);
      assert.equal(sent.length, 1, batch.name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('#659 SC2：dispatchViaProtocol 只调一次 sessions.dispatch 到 BUILD 主会话，参数不含 title/silent，不新建转送会话', async () => {
  const buildId = 'build-main-session';
  const crossDeviceBuild = `${'c'.repeat(64)}::${buildId}`;
  const msg = '[部署漂移] PraiseZhu/vigil 线上 1111111 落后 main 2222222：PR #10；部署入口：deploy';

  // driftPayload 即使带其他设备前缀也只投目标会话，不生成 title / silent 转送会话参数
  const direct = driftPayload(buildId, msg);
  assert.deepEqual(direct, { target_session_id: buildId, message: msg });
  assert.equal('title' in direct, false);
  assert.equal('silent' in direct, false);

  const stripped = driftPayload(crossDeviceBuild, msg, { device_ids: { 'm4-pro': 'a'.repeat(64) } });
  assert.deepEqual(stripped, { target_session_id: buildId, message: msg });
  assert.equal('title' in stripped, false);
  assert.equal('silent' in stripped, false);

  // dispatchViaProtocol 在 routeDrift=true 下无论是否带设备前缀都只发一次 sessions.dispatch 到 BUILD 主会话
  for (const targetSessionId of [buildId, crossDeviceBuild]) {
    const written = [];
    const replies = [JSON.stringify({ protocol: 'cindy-script/1', type: 'call_result', id: 'drift-1', ok: true, result: { ok: true, wake_kind: 'queued' } })];
    const input = (async function* () { for (const line of replies) yield line; })();
    const receipt = await dispatchViaProtocol({
      targetSessionId,
      message: msg,
      callId: 'drift-1',
      input,
      write: (frame) => written.push(frame),
      routeDrift: true,
    });
    assert.equal(receipt.ok, true);
    assert.equal(written.length, 1);
    assert.equal(written[0].method, 'sessions.dispatch');
    assert.deepEqual(written[0].params, { target_session_id: buildId, message: msg });
    assert.equal('title' in written[0].params, false);
    assert.equal('silent' in written[0].params, false);
  }
});

test('#659 SC4：脚本任一异常退出（参数错误、清单缺失、协议错帧、summary.ok=false）时 stderr 均有一行原因', () => {
  const dir = makeTempDir('deploy-drift-stderr-');
  try {
    const script = fileURLToPath(new URL('../scripts/deploy-drift.mjs', import.meta.url));
    const baseEnv = {
      ...process.env,
      HOME: dir,
      AI_WORKSPACE_LOCAL_VALUES: join(dir, 'missing-local-values.json'),
      BUILD_ACCEPT_QUIET_WINDOW: 'off',
    };
    const runSub = (args, extra = {}) => spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      timeout: 15_000,
      env: baseEnv,
      ...extra,
    });
    const assertOneReasonLine = (res, pattern, label) => {
      assert.equal(res.status, 1, `${label}: 预期退出码 1，实际 ${res.status}，stdout=${res.stdout}`);
      const lines = String(res.stderr || '').trim().split(/\r?\n/).filter(Boolean);
      assert.equal(lines.length, 1, `${label}: stderr 应为单行原因，实际 ${JSON.stringify(res.stderr)}`);
      assert.match(lines[0], pattern, `${label}: stderr 缺少预期原因`);
    };

    // 1. CLI 参数异常
    assertOneReasonLine(runSub(['--unknown-flag']), /未知参数/, '未知参数');

    // 2. 清单文件缺失
    assertOneReasonLine(
      runSub(['--dry-run', '--targets', join(dir, 'no-such-targets.json'), '--state-dir', dir]),
      /deploy-drift 失败/,
      '清单文件缺失',
    );

    // 3. --cindy-script 缺少 start 帧
    assertOneReasonLine(
      runSub(['--cindy-script', '--state-dir', dir], { input: '{"type":"not-start"}\n' }),
      /start 帧/,
      '协议错帧',
    );

    // 4. summary.ok === false（非抛错但 githubErrors > 0）：--dry-run 与 --cindy-script 都要写 stderr 原因
    const failingTargets = join(dir, 'failing-targets.json');
    writeFileSync(failingTargets, JSON.stringify({ targets: [makeTarget({ repo: 'invalid-owner/demo' })] }));

    const dryFail = runSub(['--dry-run', '--targets', failingTargets, '--state-dir', dir]);
    assertOneReasonLine(dryFail, /github_error\(invalid-owner\/demo\)/, 'dry-run summary.ok=false');
    assert.equal(JSON.parse(dryFail.stdout.trim()).ok, false);

    const scriptFail = runSub(
      ['--cindy-script', '--targets', failingTargets, '--state-dir', dir],
      { input: '{"protocol":"cindy-script/1","type":"start"}\n' },
    );
    assertOneReasonLine(scriptFail, /github_error\(invalid-owner\/demo\)/, 'cindy-script summary.ok=false');
    const frame = JSON.parse(scriptFail.stdout.trim());
    assert.equal(frame.type, 'complete');
    assert.equal(JSON.parse(frame.resultText).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
