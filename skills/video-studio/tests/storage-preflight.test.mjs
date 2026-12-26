// #752 SC1 & SC2：工作卷空间预检、共享容量池约束、并发原子预留、重试与扩量重查、异常退出写入者保护，
// 以及 init / adopt / order / render / assemble 真实入口的低空间拦截与换卷续跑验证。
import { resolveStateDir } from '../scripts/lib/paths.mjs';
import { collectOrder, failOrder } from '../scripts/lib/orders.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, cpSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { assembleFilm } from '../scripts/lib/assemble.mjs';
import { initFilm } from '../scripts/lib/film.mjs';
import {
  GB,
  acquireStorageReservation,
  checkStoragePreflight,
  listStorageReservations,
  normalizePeakEstimate,
  releaseStorageReservation,
  resolveStoragePolicy,
  withStorageReservationSync,
} from '../scripts/lib/storage-preflight.mjs';
import { createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';

function makeProbe(freeGb, extra = {}) {
  return () => ({
    volume_id: extra.volume_id || 'vol-main',
    pool_id: extra.pool_id || extra.volume_id || 'pool-apfs-0',
    mount_point: extra.mount_point || '/Volumes/Work',
    dev: extra.dev ?? 101,
    volume_free_bytes: Math.round(freeGb * GB),
    pool_free_bytes: Math.round((extra.pool_free_gb ?? freeGb) * GB),
    ...(extra.quota_remaining_gb !== undefined ? { quota_remaining_gb: extra.quota_remaining_gb } : {}),
  });
}

test('SC1 策略阈值：剩余 185 GB、保底 100 GB，预计 90 GB 拦截、80 GB 放行', () => {
  const tmp = createTempEnv('vs-sc1-threshold-');
  try {
    const filmDir = join(tmp.root, 'film');
    mkdirSync(filmDir, { recursive: true });
    const policy = { min_free_gb: 100 };

    assert.throws(
      () =>
        checkStoragePreflight(filmDir, {
          env: tmp.env,
          policy,
          estimatedGb: 90,
          probeFn: makeProbe(185),
        }),
      (err) => {
        assert.equal(err.exitCode, 3);
        assert.equal(err.ruleCode, 'STORAGE_INSUFFICIENT');
        assert.equal(err.details.headroom_bytes, -5 * GB);
        return true;
      },
    );

    const ok = checkStoragePreflight(filmDir, {
      env: tmp.env,
      policy,
      estimatedGb: 80,
      probeFn: makeProbe(185),
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.code, 'STORAGE_OK');
    assert.equal(ok.headroom_bytes, 5 * GB);
    assert.equal(ok.remaining_after_bytes, 105 * GB);
  } finally {
    tmp.cleanup();
  }
});

test('SC1 卷配额与共享容量池取较小者，且计入素材/并行帧/编码/分卷/校验恢复峰值', () => {
  const tmp = createTempEnv('vs-sc1-pool-');
  try {
    const filmDir = join(tmp.root, 'film');
    mkdirSync(filmDir, { recursive: true });

    const est = normalizePeakEstimate({
      breakdown: {
        media_bytes: 20 * GB,
        parallel_frames_bytes: 15 * GB,
        encode_bytes: 25 * GB,
        volume_pack_bytes: 10 * GB,
        verify_restore_bytes: 10 * GB,
      },
    });
    assert.equal(est.estimated_bytes, 80 * GB);

    // 卷自身剩余 220 GB，但 APFS 共享容量池只剩 170 GB，保底 100 GB → 170 - 80 = 90 < 100 → 受 pool 约束拦截
    assert.throws(
      () =>
        checkStoragePreflight(filmDir, {
          env: tmp.env,
          policy: { min_free_gb: 100 },
          breakdown: est.breakdown,
          probeFn: makeProbe(220, { pool_free_gb: 170 }),
        }),
      (err) => {
        assert.equal(err.ruleCode, 'STORAGE_INSUFFICIENT');
        assert.equal(err.details.constrained_by, 'pool');
        return true;
      },
    );

    // 共享容量池 300 GB，但卷配额仅剩 160 GB → 受 volume 约束拦截
    assert.throws(
      () =>
        checkStoragePreflight(filmDir, {
          env: tmp.env,
          policy: { min_free_gb: 100 },
          breakdown: est.breakdown,
          probeFn: makeProbe(220, { pool_free_gb: 300, quota_remaining_gb: 160 }),
        }),
      (err) => {
        assert.equal(err.ruleCode, 'STORAGE_INSUFFICIENT');
        assert.equal(err.details.constrained_by, 'volume');
        return true;
      },
    );
  } finally {
    tmp.cleanup();
  }
});

test('SC1 估算缺失、读盘失败、卷漂移均不得绕过检查', () => {
  const tmp = createTempEnv('vs-sc1-failclosed-');
  try {
    const filmDir = join(tmp.root, 'film');
    mkdirSync(filmDir, { recursive: true });

    // 估算缺失 / 非正 / NaN
    assert.throws(
      () =>
        checkStoragePreflight(filmDir, {
          env: tmp.env,
          policy: { min_free_gb: 100, require_explicit_estimate: true },
          probeFn: makeProbe(500),
        }),
      (err) => err.exitCode === 2 && err.ruleCode === 'STORAGE_ESTIMATE_MISSING',
    );
    assert.throws(
      () =>
        checkStoragePreflight(filmDir, {
          env: tmp.env,
          policy: { min_free_gb: 100 },
          estimatedGb: -5,
          probeFn: makeProbe(500),
        }),
      (err) => err.exitCode === 2 && err.ruleCode === 'STORAGE_ESTIMATE_MISSING',
    );
    assert.throws(
      () =>
        checkStoragePreflight(filmDir, {
          env: tmp.env,
          policy: { min_free_gb: 100 },
          estimatedGb: 'not-a-number',
          probeFn: makeProbe(500),
        }),
      (err) => err.exitCode === 2 && err.ruleCode === 'STORAGE_ESTIMATE_MISSING',
    );

    // 读盘失败
    assert.throws(
      () =>
        checkStoragePreflight(filmDir, {
          env: tmp.env,
          policy: { min_free_gb: 100 },
          estimatedGb: 10,
          probeFn: () => {
            throw new Error('EIO disk offline');
          },
        }),
      (err) => err.exitCode === 2 && err.ruleCode === 'STORAGE_PROBE_FAILED',
    );

    // 卷漂移
    assert.throws(
      () =>
        checkStoragePreflight(filmDir, {
          env: tmp.env,
          policy: { min_free_gb: 100 },
          estimatedGb: 10,
          expectedVolumeId: 'vol-expected',
          probeFn: makeProbe(500, { volume_id: 'vol-drifted' }),
        }),
      (err) => err.exitCode === 3 && err.ruleCode === 'STORAGE_VOLUME_DRIFT',
    );
  } finally {
    tmp.cleanup();
  }
});

test('SC1 并发预留、重试复用、阶段扩量重查与异常退出写入者保护', () => {
  const tmp = createTempEnv('vs-sc1-concurrent-');
  try {
    const filmA = join(tmp.root, 'film-a');
    const filmB = join(tmp.root, 'film-b');
    mkdirSync(filmA, { recursive: true });
    mkdirSync(filmB, { recursive: true });

    const policy = { min_free_gb: 100 };
    // 两个任务各自 50 GB：单独都能放下（185 - 50 = 135 >= 100），合计 100 GB 放不下（185 - 100 = 85 < 100）
    const lock = join(resolveStateDir({ env: tmp.env }), 'storage-reservations', '.lock');
    mkdirSync(lock, { recursive: true });
    const stopped = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: stopped }));
    const probe = makeProbe(185, { volume_id: 'vol-shared', pool_id: 'pool-apfs-1' });
    const rA = acquireStorageReservation(filmA, {
      env: tmp.env,
      taskKey: 'film-a:render:S01',
      filmCodename: 'film-a',
      operation: 'render',
      policy,
      estimatedGb: 50,
      probeFn: (...args) => {
        const [owner] = readdirSync(lock);
        assert.match(owner, /^owner-[a-f0-9]{24}\.json$/);
        assert.equal(JSON.parse(readFileSync(join(lock, owner))).pid, process.pid);
        return probe(...args);
      },
      isWriterAliveFn: () => 'alive',
    });
    assert.equal(rA.ok, true);
    assert.equal(rA.reused, false);

    // 任务 B 在同共享容量池下被拦截；任务 A 预留不受影响
    assert.throws(
      () =>
        acquireStorageReservation(filmB, {
          env: tmp.env,
          taskKey: 'film-b:render:S02',
          filmCodename: 'film-b',
          operation: 'render',
          policy,
          estimatedGb: 50,
          probeFn: makeProbe(185, { volume_id: 'vol-other-in-same-pool', pool_id: 'pool-apfs-1' }),
          isWriterAliveFn: () => 'alive',
        }),
      (err) => {
        assert.equal(err.exitCode, 3);
        assert.equal(err.ruleCode, 'STORAGE_INSUFFICIENT');
        assert.equal(err.details.other_pool_reserved_bytes, 50 * GB);
        return true;
      },
    );

    // 任务 A 重试：复用同一预留，不把自己双算，但依然执行实时读盘检查
    const retryOk = acquireStorageReservation(filmA, {
      env: tmp.env,
      taskKey: 'film-a:render:S01',
      filmCodename: 'film-a',
      operation: 'render',
      policy,
      estimatedGb: 50,
      probeFn: makeProbe(185, { volume_id: 'vol-shared', pool_id: 'pool-apfs-1' }),
      isWriterAliveFn: () => 'alive',
    });
    assert.equal(retryOk.reused, true);
    assert.equal(retryOk.reservation.reservation_id, rA.reservation.reservation_id);

    // 重试时磁盘骤降 → 不得绕过检查！
    assert.throws(
      () =>
        acquireStorageReservation(filmA, {
          env: tmp.env,
          taskKey: 'film-a:render:S01',
          filmCodename: 'film-a',
          operation: 'render',
          policy,
          estimatedGb: 50,
          probeFn: makeProbe(120, { volume_id: 'vol-shared', pool_id: 'pool-apfs-1' }),
          isWriterAliveFn: () => 'alive',
        }),
      (err) => err.ruleCode === 'STORAGE_INSUFFICIENT',
    );

    // 阶段扩量超过剩余空间 → 拦截，原有 50 GB 预留保持不变
    assert.throws(
      () =>
        acquireStorageReservation(filmA, {
          env: tmp.env,
          taskKey: 'film-a:render:S01',
          filmCodename: 'film-a',
          operation: 'render',
          policy,
          estimatedGb: 95,
          probeFn: makeProbe(185, { volume_id: 'vol-shared', pool_id: 'pool-apfs-1' }),
          isWriterAliveFn: () => 'alive',
        }),
      (err) => err.ruleCode === 'STORAGE_INSUFFICIENT',
    );
    const listedBefore = listStorageReservations({ env: tmp.env, isWriterAliveFn: () => 'alive' });
    assert.equal(listedBefore.count, 1);
    assert.equal(listedBefore.reservations[0].estimated_bytes, 50 * GB);

    // 异常退出：写入者仍在运行或状态不明时不得释放预留
    assert.throws(
      () => releaseStorageReservation('film-a:render:S01', { env: tmp.env, reason: 'abnormal', isWriterAliveFn: () => 'alive' }),
      (err) => err.ruleCode === 'WRITER_STILL_ACTIVE',
    );
    assert.throws(
      () => releaseStorageReservation('film-a:render:S01', { env: tmp.env, reason: 'abnormal', isWriterAliveFn: () => 'unknown' }),
      (err) => err.ruleCode === 'WRITER_STILL_ACTIVE',
    );

    // 确认写入者已停止后才释放，随后任务 B 即可放行
    const rel = releaseStorageReservation('film-a:render:S01', { env: tmp.env, reason: 'abnormal', isWriterAliveFn: () => 'dead' });
    assert.equal(rel.released, true);

    const rB = acquireStorageReservation(filmB, {
      env: tmp.env,
      taskKey: 'film-b:render:S02',
      filmCodename: 'film-b',
      operation: 'render',
      policy,
      estimatedGb: 50,
      probeFn: makeProbe(185, { volume_id: 'vol-other-in-same-pool', pool_id: 'pool-apfs-1' }),
      isWriterAliveFn: () => 'alive',
    });
    assert.equal(rB.ok, true);
  } finally {
    tmp.cleanup();
  }
});

test('SC2 真实入口（init / order add / render）低空间拦截且不产生付费单或大文件，换空间足够工作卷后可继续', () => {
  const tmp = createTempEnv('vs-sc2-entries-');
  try {
    const lowVol = join(tmp.root, 'vol-low');
    const bigVol = join(tmp.root, 'vol-big');
    mkdirSync(lowVol, { recursive: true });
    mkdirSync(bigVol, { recursive: true });

    const probeFile = join(tmp.root, 'probe.json');
    writeFileSync(
      probeFile,
      JSON.stringify({
        volumes: [
          { path_prefix: lowVol, volume_id: 'vol-low', pool_id: 'pool-low', volume_free_bytes: 185 * GB, pool_free_bytes: 185 * GB },
          { path_prefix: bigVol, volume_id: 'vol-big', pool_id: 'pool-big', volume_free_bytes: 500 * GB, pool_free_bytes: 500 * GB },
        ],
      }),
    );
    const policyFile = join(tmp.root, 'policy.json');
    writeFileSync(policyFile, JSON.stringify({ min_free_gb: 100 }));
    const env = {
      ...tmp.env,
      VIDEO_STUDIO_STORAGE_PROBE: probeFile,
      VIDEO_STUDIO_STORAGE_POLICY: policyFile,
    };

    // 1. init 在低空间卷被拦截，不建 film.json
    const lowProj = join(lowVol, 'proj-low');
    mkdirSync(lowProj, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: lowProj });
    const initLow = runVs(['init', '--project', lowProj, '--title', '低盘测试', '--est-gb', '90', '--json'], env);
    assert.equal(initLow.status, 3, initLow.stdout + initLow.stderr);
    assert.equal(JSON.parse(initLow.stdout).code, 'STORAGE_INSUFFICIENT');
    assert.equal(existsSync(join(lowProj, 'film.json')), false, '低空间拦截后不能生成 film.json');

    // 2. 换到空间足够的工作卷后 init 成功
    const bigProj = join(bigVol, 'proj-big');
    mkdirSync(bigProj, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: bigProj });
    const initBig = runVs(['init', '--project', bigProj, '--title', '足盘测试', '--est-gb', '90', '--json'], env);
    assert.equal(initBig.status, 0, initBig.stdout + initBig.stderr);
    assert.equal(existsSync(join(bigProj, 'film.json')), true);

    // 3. 在低空间卷准备好一个已有片子（带签批预算和已有产物），测试 order add & render 拦截不破坏已有产物
    const signing = createTestSigningEnv(tmp.root, env);
    const envWithApprovals = { ...signing.envVerify, VIDEO_STUDIO_STORAGE_PROBE: probeFile, VIDEO_STUDIO_STORAGE_POLICY: policyFile };

    // 先以 1 GB 估算完成初始化，模拟已有片子和既有产物
    const initLowOk = signing.runVs(['init', '--project', lowProj, '--title', '已有片子', '--est-gb', '1', '--json'], envWithApprovals);
    assert.equal(initLowOk.status, 0, initLowOk.stdout + initLowOk.stderr);
    const filmData = JSON.parse(readFileSync(join(lowProj, 'film.json'), 'utf8'));
    filmData.video = { approved_model: 'minimax-h3', fallback_models: [] };
    writeFileSync(join(lowProj, 'film.json'), `${JSON.stringify(filmData, null, 2)}\n`);
    writeFileSync(
      join(lowProj, 'shots.json'),
      `${JSON.stringify({ schema: 1, shots: [{ id: 'S01', mode: 'C', duration_sec: 2, start_sec: 0, end_sec: 2, summary: 'test', scene: 'shots/S01/scene' }] }, null, 2)}\n`,
    );
    mkdirSync(join(lowProj, 'shots', 'S01', 'scene'), { recursive: true });
    writeFileSync(join(lowProj, 'shots', 'S01', 'scene', 'scene.js'), 'export default {};\n');
    const existingArtifact = join(lowProj, 'shots', 'S01', 'existing-keep.png');
    writeSyntheticPng(existingArtifact, 32, 32, 'keep-me');
    const beforeArtifactBuf = readFileSync(existingArtifact);

    // 签 g1 预算以便真正走到下单写入前
    grantSignedBudget(lowProj, signing, { gate: 'g1', images: 10, videos: 4, videoSec: 20, videoModel: 'minimax-h3' });

    // 3a. order add 低空间拦截：orders.jsonl 仍为空，未产生付费下单
    const ordLow = signing.runVs(
      [
        'order', 'add', '--film', lowProj, '--order', 'ORD-LOW-1', '--shot', 'S01',
        '--step', 'gen', '--maker-model', 'test-model', '--est-gb', '90', '--json',
      ],
      envWithApprovals,
    );
    assert.equal(ordLow.status, 3, ordLow.stdout + ordLow.stderr);
    assert.equal(JSON.parse(ordLow.stdout).code, 'STORAGE_INSUFFICIENT');
    assert.equal(readFileSync(join(lowProj, 'orders.jsonl'), 'utf8').trim(), '', '低空间时不得追加付费订单');

    // 3b. render 入口低空间拦截：不启动 Chrome，不写任何帧，已有产物保持原样
    const renderLow = signing.runVs(
      ['render', '--film', lowProj, '--shot', 'S01', '--frames', '0', '--est-gb', '90', '--json'],
      envWithApprovals,
    );
    assert.equal(renderLow.status, 3, renderLow.stdout + renderLow.stderr);
    assert.equal(JSON.parse(renderLow.stdout).code, 'STORAGE_INSUFFICIENT');
    assert.equal(existsSync(join(lowProj, 'tmp', 'render')), false, '低空间时不得创建渲染临时目录');
    assert.ok(readFileSync(existingArtifact).equals(beforeArtifactBuf), '已有产物保持原样');

    // 3c. 同批预算降回 80 GB（可放行）→ order add 立即放行且原产物不变
    const ordOk = signing.runVs(
      [
        'order', 'add', '--film', lowProj, '--order', 'ORD-OK-1', '--shot', 'S01',
        '--step', 'gen', '--maker-model', 'test-model', '--est-gb', '80', '--json',
      ],
      envWithApprovals,
    );
    assert.equal(ordOk.status, 0, ordOk.stdout + ordOk.stderr);
    assert.equal(JSON.parse(ordOk.stdout).ok, true);
    assert.ok(readFileSync(existingArtifact).equals(beforeArtifactBuf));

    // 下单完成后在途预留持续生效直至结单；收取回执异常返回后仍保留在途预留，直至 failOrder/collectOrder 结单释放。
    assert.equal(listStorageReservations({ env: envWithApprovals }).count, 1);
    const stop = new Error('stop before importing receipt');
    assert.throws(() => collectOrder(lowProj, {
      orderId: 'ORD-OK-1',
      get receiptPath() {
        assert.throws(() => acquireStorageReservation(lowProj, {
          env: envWithApprovals, taskKey: 'concurrent', estimatedGb: 50,
        }), { ruleCode: 'STORAGE_INSUFFICIENT' });
        throw stop;
      },
    }, { env: envWithApprovals, storage: { estimatedGb: 50 } }), (err) => err === stop);
    assert.equal(listStorageReservations({ env: envWithApprovals }).count, 1, '收取失败未结单时应保留在途预留');
    failOrder(lowProj, { orderId: 'ORD-OK-1', reason: 'test-settle' }, { env: envWithApprovals });
    assert.equal(listStorageReservations({ env: envWithApprovals }).count, 0, '结单后在途预留应释放');

    // 3d. 重试下单（--supersedes）低空间仍不得绕过检查，不追加重试订单
    const ordersBeforeRetry = readFileSync(join(lowProj, 'orders.jsonl'), 'utf8');
    const retryLow = signing.runVs(
      [
        'order', 'add', '--film', lowProj, '--order', 'ORD-RETRY-1', '--shot', 'S01',
        '--step', 'gen', '--maker-model', 'test-model', '--supersedes', 'ORD-OK-1',
        '--est-gb', '90', '--json',
      ],
      envWithApprovals,
    );
    assert.equal(retryLow.status, 3, retryLow.stdout + retryLow.stderr);
    assert.equal(JSON.parse(retryLow.stdout).code, 'STORAGE_INSUFFICIENT');
    assert.equal(readFileSync(join(lowProj, 'orders.jsonl'), 'utf8'), ordersBeforeRetry, '低空间重试不得写入 orders.jsonl');

    // 3e. 真正换卷续跑（P2-7）：把同一个被拦截的片子迁到空间足够的工作卷 bigVol，原被拦的 90 GB 重试单立即成功且已有产物逐字节不变
    const movedProj = join(bigVol, 'film-low-moved');
    cpSync(lowProj, movedProj, { recursive: true });
    const ordSwitched = signing.runVs(
      [
        'order', 'add', '--film', movedProj, '--order', 'ORD-RETRY-1', '--shot', 'S01',
        '--step', 'gen', '--maker-model', 'test-model', '--supersedes', 'ORD-OK-1', '--est-gb', '90', '--json',
      ],
      envWithApprovals,
    );
    assert.equal(ordSwitched.status, 0, ordSwitched.stdout + ordSwitched.stderr);
    assert.equal(JSON.parse(ordSwitched.stdout).ok, true);
    assert.ok(readFileSync(join(movedProj, 'shots', 'S01', 'existing-keep.png')).equals(beforeArtifactBuf));
  } finally {
    tmp.cleanup();
  }
});

test('SC1/SC2 回归：同 task_key 并发冲突、策略优先级、storage check/reserve 按影片参数估算、--edl 推断片子根与 init 目标卷探测', () => {
  const tmp = createTempEnv('vs-sc12-regressions-');
  try {
    const filmDir = join(tmp.root, 'film-4k');
    mkdirSync(join(filmDir, 'edit'), { recursive: true });
    writeFileSync(
      join(filmDir, 'film.json'),
      JSON.stringify({
        schema: 1,
        codename: 'film-4k',
        title: '4K 片子',
        status: 'in_progress',
        resolution: '3840x2160',
        fps: 24,
        duration_sec: 60,
        egress_allowlist: [],
      }),
    );
    writeFileSync(
      join(filmDir, 'shots.json'),
      JSON.stringify({ schema: 1, shots: [{ id: 'S01', duration_sec: 60, start_sec: 0, end_sec: 60, mode: 'C' }] }),
    );

    // 1. P1-1 / Codex P2-7：同一 task_key 并发其他活跃进程或嵌套执行不得复用/互相释放
    const policy = { min_free_gb: 100 };
    const r1 = acquireStorageReservation(filmDir, {
      env: tmp.env,
      taskKey: 'same:key:render',
      filmCodename: 'film-4k',
      operation: 'render',
      policy,
      estimatedGb: 80,
      pid: 91001,
      probeFn: makeProbe(185),
      isWriterAliveFn: () => 'alive',
    });
    assert.equal(r1.ok, true);
    assert.throws(
      () =>
        acquireStorageReservation(filmDir, {
          env: tmp.env,
          taskKey: 'same:key:render',
          filmCodename: 'film-4k',
          operation: 'render',
          policy,
          estimatedGb: 80,
          pid: 91002,
          probeFn: makeProbe(185),
          isWriterAliveFn: () => 'alive',
        }),
      { ruleCode: 'STORAGE_TASK_CONFLICT' },
    );
    assert.throws(
      () => releaseStorageReservation('same:key:render', { env: tmp.env, reason: 'completed', pid: 91002, isWriterAliveFn: () => 'alive' }),
      { ruleCode: 'WRITER_STILL_ACTIVE' },
    );
    assert.equal(listStorageReservations({ env: tmp.env, isWriterAliveFn: () => 'alive' }).count, 1);
    releaseStorageReservation('same:key:render', { env: tmp.env, reason: 'completed', pid: 91001, isWriterAliveFn: () => 'alive' });

    // 同进程嵌套 withStorageReservationSync 同样按 ownerToken 拦截，内层不能释放外层
    withStorageReservationSync(
      filmDir,
      { env: tmp.env, taskKey: 'nested:render', operation: 'render', policy, estimatedGb: 80, probeFn: makeProbe(185), isWriterAliveFn: () => 'alive' },
      () => {
        assert.throws(
          () =>
            withStorageReservationSync(
              filmDir,
              { env: tmp.env, taskKey: 'nested:render', operation: 'render', policy, estimatedGb: 80, probeFn: makeProbe(185), isWriterAliveFn: () => 'alive' },
              () => {},
            ),
          { ruleCode: 'STORAGE_TASK_CONFLICT' },
        );
        assert.equal(listStorageReservations({ env: tmp.env, isWriterAliveFn: () => 'alive' }).count, 1);
      },
    );
    assert.equal(listStorageReservations({ env: tmp.env }).count, 0);

    // 2. P2-3：高优先级 min_free_gb 不被低优先级 min_free_bytes 压过
    const cfgPath = join(tmp.root, 'local-values.json');
    writeFileSync(cfgPath, JSON.stringify({ storage: { min_free_bytes: 1 * GB } }));
    writeFileSync(join(filmDir, 'storage-policy.json'), JSON.stringify({ min_free_gb: 100 }));
    const resolvedPol = resolveStoragePolicy(filmDir, { env: tmp.env, configPath: cfgPath });
    assert.equal(resolvedPol.min_free_gb, 100);
    assert.equal(resolvedPol.min_free_bytes, 100 * GB);
    assert.equal(resolvedPol.source, 'film-policy');

    // 3. P2-4：storage check --film --op render 按影片实际 4K/60s 估算（>15 GB），而非 1080p/10s 默认值（~1.1 GB）
    const probe4k = runVs(['storage', 'status', '--film', filmDir, '--json'], tmp.env);
    assert.equal(probe4k.status, 0, probe4k.stdout + probe4k.stderr);
    const volId4k = JSON.parse(probe4k.stdout).volume.volume_id;
    writeFileSync(
      join(filmDir, 'storage-policy.json'),
      JSON.stringify({ min_free_gb: 100, volumes: { [volId4k]: { quota_remaining_gb: 110 } } }),
    );
    const chk4k = runVs(['storage', 'check', '--film', filmDir, '--op', 'render', '--json'], tmp.env);
    assert.equal(chk4k.status, 3, chk4k.stdout + chk4k.stderr);
    const chkJson = JSON.parse(chk4k.stdout);
    assert.equal(chkJson.code, 'STORAGE_INSUFFICIENT');
    const estGb = chkJson.estimate?.estimated_gb ?? chkJson.details?.estimate?.estimated_gb;
    assert.ok(estGb > 15, `expected 4K 60s estimate > 15GB, got ${estGb}`);
    writeFileSync(join(filmDir, 'storage-policy.json'), JSON.stringify({ min_free_gb: 100 }));

    // 4. P2-5：assembleFilm 仅传 --edl 不传 --film 时仍推断片子根并执行片子 storage-policy.json 保底
    const clipPath = join(filmDir, 'shots', 'S01.mp4');
    const audioPath = join(filmDir, 'audio', 'bgm.wav');
    mkdirSync(join(filmDir, 'shots'), { recursive: true });
    mkdirSync(join(filmDir, 'audio'), { recursive: true });
    let hasFfmpeg = true;
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=24:d=0.5', '-pix_fmt', 'yuv420p', clipPath]);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=0.5', audioPath]);
    } catch {
      hasFfmpeg = false;
    }
    if (hasFfmpeg) {
      const edlPath = join(filmDir, 'edit', 'edl.json');
      writeFileSync(
        edlPath,
        JSON.stringify({
          schema: 1,
          fps: 24,
          resolution: '320x180',
          audio_track: '../audio/bgm.wav',
          clips: [{ shot: 'S01', file: '../shots/S01.mp4', duration_sec: 0.5 }],
        }),
      );
      assert.throws(
        () =>
          assembleFilm({
            edlPath,
            masterOut: join(filmDir, 'edit', 'master.mov'),
            env: tmp.env,
            storage: { probeFn: makeProbe(50) },
          }),
        (err) => err.ruleCode === 'STORAGE_INSUFFICIENT' && err.details.policy.min_free_gb === 100,
      );
    }

    // 5. Codex multi-volume init：films/ 位于较小卷时，initFilm 按实际写入目录 target 探测并拦截
    const multiRoot = join(tmp.root, 'multi-root');
    const filmsSub = join(multiRoot, 'films');
    mkdirSync(join(multiRoot, '.git'), { recursive: true });
    mkdirSync(filmsSub, { recursive: true });
    assert.throws(
      () =>
        initFilm({
          projectDir: multiRoot,
          codename: 'nested-vol',
          title: 'Nested Vol',
          storage: {
            env: tmp.env,
            policy: { min_free_gb: 100 },
            estimatedGb: 90,
            probeFn: (p) => (p.includes('/films/') || p.endsWith('/films') ? makeProbe(185)() : makeProbe(500)()),
          },
        }),
      { ruleCode: 'STORAGE_INSUFFICIENT' },
    );
    assert.equal(existsSync(join(filmsSub, 'nested-vol')), false);
  } finally {
    tmp.cleanup();
  }
});

test('R2 回归：CLI 连续下单/预留跨进程不超发、无凭据禁释放、缺字段预留文件 fail-closed、assemble 独立 transitions-dir 卷预检', () => {
  const tmp = createTempEnv('vs-r2-preflight-');
  try {
    const vol = join(tmp.root, 'vol');
    const filmDir = join(vol, 'film-r2');
    mkdirSync(join(filmDir, 'edit'), { recursive: true });
    mkdirSync(join(filmDir, 'shots', 'S01'), { recursive: true });
    mkdirSync(join(filmDir, 'audio'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: filmDir });

    const probeConfigPath = join(tmp.root, 'probe-r2.json');
    writeFileSync(
      probeConfigPath,
      JSON.stringify({
        volumes: [
          { path_prefix: vol, volume_id: 'vol-r2', pool_id: 'pool-r2', mount_point: vol, dev: 301, volume_free_bytes: 185 * GB, pool_free_bytes: 185 * GB },
        ],
      }),
    );
    const policyPath = join(tmp.root, 'policy-r2.json');
    writeFileSync(policyPath, JSON.stringify({ min_free_gb: 100 }));
    const baseEnv = {
      ...tmp.env,
      VIDEO_STUDIO_STORAGE_PROBE: probeConfigPath,
      VIDEO_STUDIO_STORAGE_POLICY: policyPath,
    };
    const signing = createTestSigningEnv(tmp.root, baseEnv);
    const env = {
      ...signing.envVerify,
      VIDEO_STUDIO_STORAGE_PROBE: probeConfigPath,
      VIDEO_STUDIO_STORAGE_POLICY: policyPath,
    };

    const init = signing.runVs(['init', '--project', filmDir, '--codename', 'film-r2', '--title', 'R2 回归', '--min-free-gb', '100', '--est-gb', '1', '--json'], env);
    assert.equal(init.status, 0, init.stdout + init.stderr);
    const filmDoc = JSON.parse(readFileSync(join(filmDir, 'film.json'), 'utf8'));
    filmDoc.video = { approved_model: 'minimax-h3', fallback_models: [] };
    writeFileSync(join(filmDir, 'film.json'), `${JSON.stringify(filmDoc, null, 2)}\n`);
    writeFileSync(
      join(filmDir, 'shots.json'),
      JSON.stringify({
        schema: 1,
        shots: [
          { id: 'S01', duration_sec: 4, start_sec: 0, end_sec: 4, mode: 'A' },
          { id: 'S02', duration_sec: 4, start_sec: 4, end_sec: 8, mode: 'A' },
        ],
      }),
    );
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 5, videoSec: 30, videoModel: 'minimax-h3' });

    // 1. P1-7a：连续两次 CLI order add，第 1 单 80 GB 持续持有在途预留直至结单，第 2 单 20 GB 必须拦截；order fail 后第 2 单放行
    const o1 = signing.runVs(
      ['order', 'add', '--film', filmDir, '--order', 'ORD-R2-1', '--shot', 'S01', '--step', 'gen', '--maker-model', 'm1', '--est-gb', '80', '--json'],
      env,
    );
    assert.equal(o1.status, 0, o1.stdout + o1.stderr);
    const o2Blocked = signing.runVs(
      ['order', 'add', '--film', filmDir, '--order', 'ORD-R2-2', '--shot', 'S02', '--step', 'gen', '--maker-model', 'm1', '--est-gb', '20', '--json'],
      env,
    );
    assert.equal(o2Blocked.status, 3, o2Blocked.stdout + o2Blocked.stderr);
    assert.equal(JSON.parse(o2Blocked.stdout).code, 'STORAGE_INSUFFICIENT');

    const failO1 = signing.runVs(['order', 'fail', '--film', filmDir, '--order', 'ORD-R2-1', '--reason', 'cancelled', '--json'], env);
    assert.equal(failO1.status, 0, failO1.stdout + failO1.stderr);
    const o2Ok = signing.runVs(
      ['order', 'add', '--film', filmDir, '--order', 'ORD-R2-2', '--shot', 'S02', '--step', 'gen', '--maker-model', 'm1', '--est-gb', '20', '--json'],
      env,
    );
    assert.equal(o2Ok.status, 0, o2Ok.stdout + o2Ok.stderr);
    const failO2 = signing.runVs(['order', 'fail', '--film', filmDir, '--order', 'ORD-R2-2', '--reason', 'cleanup', '--json'], env);
    assert.equal(failO2.status, 0, failO2.stdout + failO2.stderr);

    // 2. P1-7b & P1-8：连续两次 CLI storage reserve（manual_hold）不得超发；无凭据 CLI release 拒绝，带 --reservation-id 放行
    const res1 = signing.runVs(
      ['storage', 'reserve', '--film', filmDir, '--task-key', 'cli-hold-1', '--est-gb', '80', '--min-free-gb', '100', '--json'],
      env,
    );
    assert.equal(res1.status, 0, res1.stdout + res1.stderr);
    const res1Id = JSON.parse(res1.stdout).reservation.reservation_id;
    const res2 = signing.runVs(
      ['storage', 'reserve', '--film', filmDir, '--task-key', 'cli-hold-2', '--est-gb', '20', '--min-free-gb', '100', '--json'],
      env,
    );
    assert.equal(res2.status, 3, res2.stdout + res2.stderr);
    assert.equal(JSON.parse(res2.stdout).code, 'STORAGE_INSUFFICIENT');

    const badRel = signing.runVs(['storage', 'release', '--task-key', 'cli-hold-1', '--json'], env);
    assert.equal(badRel.status, 3, badRel.stdout + badRel.stderr);
    assert.equal(JSON.parse(badRel.stdout).code, 'WRITER_MISMATCH');

    const okRel = signing.runVs(['storage', 'release', '--task-key', 'cli-hold-1', '--reservation-id', res1Id, '--json'], env);
    assert.equal(okRel.status, 0, okRel.stdout + okRel.stderr);

    // 3. P1-9：预留目录存在缺字段 JSON 对象（{}）必须 fail-closed（STORAGE_RESERVATION_CORRUPT）
    const rsvDir = join(resolveStateDir({ env }), 'storage-reservations');
    const badRsvFile = join(rsvDir, 'res-malformed-empty.json');
    writeFileSync(badRsvFile, '{}\n');
    assert.throws(
      () => checkStoragePreflight(filmDir, { env, policy: { min_free_gb: 100 }, estimatedGb: 1, probeFn: makeProbe(500) }),
      { ruleCode: 'STORAGE_RESERVATION_CORRUPT' },
    );
    rmSync(badRsvFile, { force: true });

    // 4. P2-5：assembleFilm 使用独立低空间 --transitions-dir 卷时在写盘前拦截
    const clip1 = join(filmDir, 'shots', 'S01', 'c1.mp4');
    const clip2 = join(filmDir, 'shots', 'S01', 'c2.mp4');
    const audioPath = join(filmDir, 'audio', 'bgm.wav');
    let hasFfmpeg = true;
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=24:d=0.5', '-pix_fmt', 'yuv420p', clip1]);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=0.5', '-pix_fmt', 'yuv420p', clip2]);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=1.0', audioPath]);
    } catch {
      hasFfmpeg = false;
    }
    if (hasFfmpeg) {
      const edlPath = join(filmDir, 'edit', 'edl.json');
      writeFileSync(
        edlPath,
        JSON.stringify({
          schema: 1,
          fps: 24,
          resolution: '320x180',
          audio_track: '../audio/bgm.wav',
          clips: [
            { shot: 'S01', file: '../shots/S01/c1.mp4', duration_sec: 0.5 },
            { shot: 'S02', file: '../shots/S01/c2.mp4', duration_sec: 0.5 },
          ],
        }),
      );
      const transDir = join(tmp.root, 'small-transitions-vol', 'cuts');
      mkdirSync(transDir, { recursive: true });
      assert.throws(
        () =>
          assembleFilm({
            edlPath,
            masterOut: join(filmDir, 'edit', 'master.mov'),
            transitionsDir: transDir,
            env: tmp.env,
            storage: {
              policy: { min_free_gb: 100 },
              probeFn: (p) =>
                p.includes('small-transitions-vol')
                  ? makeProbe(50, { volume_id: 'vol-trans', pool_id: 'pool-trans', dev: 302 })()
                  : makeProbe(500, { volume_id: 'vol-big', pool_id: 'pool-big', dev: 301 })(),
            },
          }),
        { ruleCode: 'STORAGE_INSUFFICIENT' },
      );
      assert.equal(existsSync(join(filmDir, 'edit', 'master.mov')), false);
    }

    // 5. R3 P1-6 & P1-7：
    // (a) order_pending 在写入 orders.jsonl 前且创建进程存活，不得判死并被并发任务清除；
    // (b) 剥离 lifecycle 的预留文件必须 fail-closed（STORAGE_RESERVATION_CORRUPT）；
    // (c) collectOrder 接管 80 GB 订单预留时只扩不缩并保持 order_pending，并发 20 GB 拦截、异常后不超发、进程死后未结单仍 alive
    const preLedger = acquireStorageReservation(filmDir, {
      env,
      filmDir,
      filmCodename: 'film-r2',
      taskKey: `order:${filmDir}:ORD-PRELEDGER`,
      operation: 'order_add',
      lifecycle: 'order_pending',
      orderId: 'ORD-PRELEDGER',
      estimatedGb: 80,
      pid: process.pid,
    });
    assert.equal(preLedger.ok, true);
    assert.throws(
      () =>
        acquireStorageReservation(filmDir, {
          env,
          filmDir,
          filmCodename: 'film-r2',
          taskKey: 'concurrent-while-preledger',
          operation: 'render',
          estimatedGb: 20,
        }),
      { ruleCode: 'STORAGE_INSUFFICIENT' },
    );
    assert.equal(listStorageReservations({ env }).count, 1, '未入账但创建进程存活的 order_pending 不得被清除');
    releaseStorageReservation(`order:${filmDir}:ORD-PRELEDGER`, {
      env,
      reason: 'completed',
      reservationId: preLedger.reservation.reservation_id,
    });

    const o3 = signing.runVs(
      ['order', 'add', '--film', filmDir, '--order', 'ORD-R3-HOLD', '--shot', 'S01', '--step', 'gen', '--maker-model', 'm1', '--est-gb', '80', '--json'],
      env,
    );
    assert.equal(o3.status, 0, o3.stdout + o3.stderr);

    // 剥离 lifecycle 字段须抛 STORAGE_RESERVATION_CORRUPT
    const rsvFiles = readdirSync(rsvDir).filter((n) => n.startsWith('res-') && n.endsWith('.json'));
    assert.equal(rsvFiles.length, 1);
    const rsvAbs = join(rsvDir, rsvFiles[0]);
    const origRsvRaw = readFileSync(rsvAbs, 'utf8');
    const stripped = JSON.parse(origRsvRaw);
    delete stripped.lifecycle;
    writeFileSync(rsvAbs, `${JSON.stringify(stripped, null, 2)}\n`);
    assert.throws(
      () => acquireStorageReservation(filmDir, { env, taskKey: 'after-strip', estimatedGb: 20 }),
      { ruleCode: 'STORAGE_RESERVATION_CORRUPT' },
    );
    writeFileSync(rsvAbs, origRsvRaw);

    // collectOrder 接管（仅估 10 GB）不得缩减 80 GB 预留也不得切为 process；期间并发 20 GB 必须拦截；异常返回后仍保持 80 GB 且未超发
    const collectBoom = new Error('collect failed mid-way');
    assert.throws(
      () =>
        collectOrder(
          filmDir,
          {
            orderId: 'ORD-R3-HOLD',
            get receiptPath() {
              const during = listStorageReservations({ env }).reservations[0];
              assert.equal(during.lifecycle, 'order_pending', '收取期间必须维持 order_pending 生命周期');
              assert.equal(during.estimated_bytes, 80 * GB, '收取期间不得缩减原订单 80 GB 预留');
              assert.throws(
                () => acquireStorageReservation(filmDir, { env, taskKey: 'during-collect-20g', estimatedGb: 20 }),
                { ruleCode: 'STORAGE_INSUFFICIENT' },
              );
              throw collectBoom;
            },
          },
          { env, storage: { estimatedGb: 10 } },
        ),
      (err) => err === collectBoom,
    );
    const afterFail = listStorageReservations({ env }).reservations;
    assert.equal(afterFail.length, 1);
    assert.equal(afterFail[0].lifecycle, 'order_pending');
    assert.equal(afterFail[0].estimated_bytes, 80 * GB);
    assert.throws(
      () => acquireStorageReservation(filmDir, { env, taskKey: 'task-after-fail', estimatedGb: 20 }),
      { ruleCode: 'STORAGE_INSUFFICIENT' },
    );

    // 6. R4 P1-4：已入账订单目录同卷改名后，预留不得因原创建进程退出被误判死并删除
    const renamedFilmDir = join(vol, 'film-r2-renamed');
    renameSync(filmDir, renamedFilmDir);
    try {
      assert.throws(
        () => acquireStorageReservation(renamedFilmDir, { env, taskKey: 'task-after-rename', estimatedGb: 20 }),
        { ruleCode: 'STORAGE_INSUFFICIENT' },
      );
      assert.equal(listStorageReservations({ env }).count, 1, '改名后已入账订单预留不得消失');
    } finally {
      renameSync(renamedFilmDir, filmDir);
    }

    // 7. R4 P1-5：预留 remaining_reserved_bytes 与 estimated_bytes - flushed_bytes 矛盾必须 fail-closed
    const curRsvFiles = readdirSync(rsvDir).filter((n) => n.startsWith('res-') && n.endsWith('.json'));
    assert.equal(curRsvFiles.length, 1);
    const curRsvAbs = join(rsvDir, curRsvFiles[0]);
    const savedRsvRaw = readFileSync(curRsvAbs, 'utf8');
    const tamperedRem = JSON.parse(savedRsvRaw);
    tamperedRem.remaining_reserved_bytes = 0;
    writeFileSync(curRsvAbs, `${JSON.stringify(tamperedRem, null, 2)}\n`);
    assert.throws(
      () => acquireStorageReservation(filmDir, { env, taskKey: 'task-after-tamper', estimatedGb: 20 }),
      { ruleCode: 'STORAGE_RESERVATION_CORRUPT' },
    );
    writeFileSync(curRsvAbs, savedRsvRaw);

    failOrder(filmDir, { orderId: 'ORD-R3-HOLD', reason: 'r3-cleanup' }, { env });
    assert.equal(listStorageReservations({ env }).count, 0);

    // 8. R4 P2-6：storage reserve --pid 0 写前拦截（INVALID_PID），不污染状态目录且后续正常预留成功
    const badPidRes = signing.runVs(
      ['storage', 'reserve', '--film', filmDir, '--task-key', 'bad-pid-task', '--pid', '0', '--est-gb', '10', '--json'],
      env,
    );
    assert.notEqual(badPidRes.status, 0, badPidRes.stdout + badPidRes.stderr);
    assert.equal(JSON.parse(badPidRes.stdout).code, 'INVALID_PID');
    assert.equal(listStorageReservations({ env }).count, 0);
    const okAfterBadPid = signing.runVs(
      ['storage', 'reserve', '--film', filmDir, '--task-key', 'ok-pid-task', '--est-gb', '10', '--json'],
      env,
    );
    assert.equal(okAfterBadPid.status, 0, okAfterBadPid.stdout + okAfterBadPid.stderr);
    const okId = JSON.parse(okAfterBadPid.stdout).reservation.reservation_id;
    const relAfter = signing.runVs(
      ['storage', 'release', '--task-key', 'ok-pid-task', '--reservation-id', okId, '--json'],
      env,
    );
    assert.equal(relAfter.status, 0, relAfter.stdout + relAfter.stderr);

    // 9. R5 P1-6：macOS/Linux 上 df 不可用时禁止退回不兼容 dev: 标识，必须抛 STORAGE_PROBE_FAILED
    if (process.platform === 'darwin' || process.platform === 'linux') {
      const noDfEnv = { ...tmp.env, PATH: '/nonexistent-bin-dir' };
      delete noDfEnv.VIDEO_STUDIO_STORAGE_PROBE;
      const noDfRes = runVs(['storage', 'reserve', '--film', filmDir, '--task-key', 'no-df-task', '--est-gb', '1', '--min-free-gb', '1', '--json'], noDfEnv);
      assert.notEqual(noDfRes.status, 0, noDfRes.stdout + noDfRes.stderr);
      assert.equal(JSON.parse(noDfRes.stdout).code, 'STORAGE_PROBE_FAILED');
    }

    // 10. R5 P1-5：order upgrade 同样保持 order:<dir>:<orderId> 的 order_pending 预留直至结单，两笔 80 GB 升档不得超发
    const upgFilm = join(vol, 'film-upg');
    mkdirSync(join(upgFilm, 'shots', 'S01'), { recursive: true });
    mkdirSync(join(upgFilm, 'shots', 'S02'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: upgFilm });
    const upgInit = signing.runVs(['init', '--project', upgFilm, '--codename', 'film-upg', '--title', '升档回归', '--min-free-gb', '100', '--est-gb', '1', '--json'], env);
    assert.equal(upgInit.status, 0, upgInit.stdout + upgInit.stderr);
    const upgFilmDoc = JSON.parse(readFileSync(join(upgFilm, 'film.json'), 'utf8'));
    upgFilmDoc.video = { approved_model: 'minimax-h3', fallback_models: [] };
    writeFileSync(join(upgFilm, 'film.json'), `${JSON.stringify(upgFilmDoc, null, 2)}\n`);
    writeFileSync(
      join(upgFilm, 'shots.json'),
      JSON.stringify({
        schema: 1,
        shots: [
          { id: 'S01', duration_sec: 4, start_sec: 0, end_sec: 4, mode: 'A' },
          { id: 'S02', duration_sec: 4, start_sec: 4, end_sec: 8, mode: 'A' },
        ],
      }),
    );
    grantSignedBudget(upgFilm, signing, { gate: 'g1', images: 10, videos: 6, videoSec: 40, videoModel: 'minimax-h3' });
    // 写入两笔已收取并通过确认卡的 480p 草稿单，测试两笔 80 GB 升档
    const nowIso = new Date().toISOString();
    const draftLines = [
      { type: 'order', order_id: 'D1', service: 'mivo', shot: 'S01', segment: 'S01', phase: 'draft', resolution: '480p', version: 1, step: 'video', maker_model: 'm1', video_model: 'minimax-h3', duration_sec: 4, expect_min: 10, dedupe_key: 'S01|1|video|', created_at: nowIso },
      { type: 'collect', order_id: 'D1', platform_order_id: 'P-D1', files: [], collected_at: nowIso },
      { type: 'order', order_id: 'D2', service: 'mivo', shot: 'S02', segment: 'S02', phase: 'draft', resolution: '480p', version: 1, step: 'video', maker_model: 'm1', video_model: 'minimax-h3', duration_sec: 4, expect_min: 10, dedupe_key: 'S02|1|video|', created_at: nowIso },
      { type: 'collect', order_id: 'D2', platform_order_id: 'P-D2', files: [], collected_at: nowIso },
      { type: 'preview', card: 'CARD-S01', segment: 'S01', drafts: ['D1'], created_at: nowIso },
      { type: 'reply', card: 'CARD-S01', segment: 'S01', decision: '通过', replied_at: nowIso },
      { type: 'preview', card: 'CARD-S02', segment: 'S02', drafts: ['D2'], created_at: nowIso },
      { type: 'reply', card: 'CARD-S02', segment: 'S02', decision: '通过', replied_at: nowIso },
    ];
    writeFileSync(join(upgFilm, 'orders.jsonl'), `${draftLines.map((x) => JSON.stringify(x)).join('\n')}\n`);

    const upg1 = signing.runVs(
      ['order', 'upgrade', '--film', upgFilm, '--draft', 'D1', '--order', 'UPG-1', '--est-gb', '80', '--min-free-gb', '100', '--json'],
      env,
    );
    assert.equal(upg1.status, 0, upg1.stdout + upg1.stderr);
    assert.equal(listStorageReservations({ env }).count, 1, '升档下单后应持续持有 order_pending 预留');
    const upg2Blocked = signing.runVs(
      ['order', 'upgrade', '--film', upgFilm, '--draft', 'D2', '--order', 'UPG-2', '--est-gb', '80', '--min-free-gb', '100', '--json'],
      env,
    );
    assert.equal(upg2Blocked.status, 3, upg2Blocked.stdout + upg2Blocked.stderr);
    assert.equal(JSON.parse(upg2Blocked.stdout).code, 'STORAGE_INSUFFICIENT');

    const failUpg1 = signing.runVs(['order', 'fail', '--film', upgFilm, '--order', 'UPG-1', '--reason', 'settle', '--json'], env);
    assert.equal(failUpg1.status, 0, failUpg1.stdout + failUpg1.stderr);
    assert.equal(listStorageReservations({ env }).count, 0, '升档单 fail 后应按同一 order: 键释放预留');
    const upg2Ok = signing.runVs(
      ['order', 'upgrade', '--film', upgFilm, '--draft', 'D2', '--order', 'UPG-2', '--est-gb', '80', '--min-free-gb', '100', '--json'],
      env,
    );
    assert.equal(upg2Ok.status, 0, upg2Ok.stdout + upg2Ok.stderr);
    failOrder(upgFilm, { orderId: 'UPG-2', reason: 'cleanup' }, { env });
    assert.equal(listStorageReservations({ env }).count, 0);

    // 11. R6 P2-2：order upgrade 传入末尾带 / 的路径或含 .. 的非规范路径，collect/fail 与之共享同一规范预留键，不重复占额也不残留预留
    const upgTrail = signing.runVs(
      ['order', 'upgrade', '--film', `${upgFilm}/`, '--draft', 'D1', '--order', 'UPG-TRAIL', '--est-gb', '80', '--min-free-gb', '100', '--json'],
      env,
    );
    assert.equal(upgTrail.status, 0, upgTrail.stdout + upgTrail.stderr);
    assert.equal(listStorageReservations({ env }).count, 1);
    const failTrail = signing.runVs(['order', 'fail', '--film', upgFilm, '--order', 'UPG-TRAIL', '--reason', 'settle-trail', '--json'], env);
    assert.equal(failTrail.status, 0, failTrail.stdout + failTrail.stderr);
    assert.equal(listStorageReservations({ env }).count, 0, '尾斜杠升档单 fail 后应按同一规范键释放预留');

    const dotdotPath = `${upgFilm}/../film-upg`;
    assert.ok(dotdotPath.includes('/../'), '传入 CLI 的路径必须保留原始 /../');
    const upgDot = signing.runVs(
      ['order', 'upgrade', '--film', dotdotPath, '--draft', 'D2', '--order', 'UPG-DOT', '--est-gb', '80', '--min-free-gb', '100', '--json'],
      env,
    );
    assert.equal(upgDot.status, 0, upgDot.stdout + upgDot.stderr);
    assert.equal(listStorageReservations({ env }).count, 1);
    // 同订单以 80 GB 估算执行 collect（用规范路径），不得误判为第二笔 80 GB 而报 STORAGE_INSUFFICIENT
    const dotBoom = new Error('stop after acquiring collect reservation');
    assert.throws(
      () =>
        collectOrder(
          upgFilm,
          {
            orderId: 'UPG-DOT',
            get receiptPath() {
              throw dotBoom;
            },
          },
          { env, storage: { estimatedGb: 80, minFreeGb: 100 } },
        ),
      (err) => err === dotBoom,
    );
    const failDot = signing.runVs(['order', 'fail', '--film', `${upgFilm}/`, '--order', 'UPG-DOT', '--reason', 'settle-dot', '--json'], env);
    assert.equal(failDot.status, 0, failDot.stdout + failDot.stderr);
    assert.equal(listStorageReservations({ env }).count, 0);
  } finally {
    tmp.cleanup();
  }
});
