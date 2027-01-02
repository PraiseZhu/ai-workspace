import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CANARY_PAUSED_LABEL,
  CANARY_PAUSE_MIN_MISSES,
  CANARY_PAUSE_MIN_SESSIONS,
  CANARY_STATUS_ACTIVE,
  CANARY_STATUS_PAUSED,
  CANARY_STATUS_QUARANTINED,
  examStatus,
  pausedCanaryItemIds,
  readCanaryHealth,
  readManifest,
  recordCanaryObservation,
  relabelExam,
  replayCanaryHealth,
  reviewCanaryItem,
} from '../scripts/lib/exam.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { selectCanary } from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv, syntheticHand } from './fixtures/vision/make-vision.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';

const MODEL_MAKE = 'gemini-4-neon';
const MODEL_QC = 'gemini-helium';
const MODEL_QC_B = 'meta/muse-ember-1.1';

function writeTrustedHands(libDir) {
  mkdirSync(join(libDir, 'data'), { recursive: true });
  writeFileSync(
    join(libDir, 'data', 'trust.json'),
    JSON.stringify(
      {
        schema: 1,
        suites: {
          hands: {
            kind: 'vision',
            status: 'trusted',
            recall: 1,
            false_positive: 0,
            tested_at: '2026-12-30T00:00:00.000Z',
            by_route: {
              'video-qc': { status: 'trusted', model_readback: MODEL_QC, recall: 1, false_positive: 0 },
              'video-qc-b': { status: 'trusted', model_readback: MODEL_QC_B, recall: 1, false_positive: 0 },
            },
          },
          grain: {
            kind: 'program',
            status: 'trusted',
            recall: 1,
            false_positive: 0,
            margin_ratio: 0.2,
            tested_at: '2026-12-30T00:00:00.000Z',
          },
        },
      },
      null,
      2,
    ),
  );
}

function makeDigests(root, { makeSession = 'sess-make-1', qcSession = 'sess-qc-1', route = 'video-qc-b' } = {}) {
  const isB = route === 'video-qc-b';
  const model = isB ? MODEL_QC_B : MODEL_QC;
  const payload = {
    make: {
      ok: true,
      session_id: `dev-m::${makeSession}`,
      current_route: { harness: 'acp', model: MODEL_MAKE },
    },
    ...(isB
      ? {
          qc_b: {
            ok: true,
            session_id: `dev-q::${qcSession}`,
            current_route: { harness: 'pi', model },
          },
        }
      : {
          qc: {
            ok: true,
            session_id: `dev-q::${qcSession}`,
            current_route: { harness: 'acp', model },
          },
        }),
  };
  const p = join(root, `digests-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(payload, null, 2));
  return p;
}

function writeVisionFile(root, vision) {
  const p = join(root, `vision-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(p, typeof vision === 'string' ? vision : JSON.stringify(vision, null, 2));
  return p;
}

function missedCanaryVision(key) {
  const v = perfectVision(key);
  const c = v.items.find((i) => i.id === key.canary.item_id);
  c.pass = true;
  c.defects = [];
  return v;
}

function addExtraHandDefectItem(libDir, id, fingers = 7) {
  const p = join(libDir, 'assets', 'exam', 'hands', `${id}.png`);
  writePng(p, syntheticHand(fingers, { bg: [60, 80, 120] }));
  const manifestPath = join(libDir, 'data', 'exam-manifest.json');
  const manifest = readJson(manifestPath);
  manifest.suites.hands.items.push({
    id,
    file: `assets/exam/hands/${id}.png`,
    sha256: sha256File(p),
    answer: { has_defect: true },
    source: { type: 'synthetic' },
  });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

function writeProgramAttempt(filmDir, attempt) {
  const dir = join(filmDir, 'qc', 'S06', `v${attempt}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'program.json'),
    JSON.stringify({
      schema: 1,
      shot: 'S06',
      attempt,
      kind: 'keyframe',
      pass: true,
      auto_pass: true,
      defects: [],
      suspicious_frames: [],
    }),
  );
}

test('SC1 每道对照题的出题、命中、漏检次数（按会话去重）可从 exam status --json 查到，重复提交不重复计数，程序题不受影响', () => {
  const e = setupVisionEnv('vs-canary-sc1-', [1, 2, 3]);
  try {
    writeTrustedHands(e.libDir);

    // 同一会话同一包重复记录（例如同包重试）按 (session_id, pack_id) 去重，只计首次
    const r1 = recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-01',
      sessionId: 'dev-a::sess-1',
      packId: 'pack-1',
      outcome: 'caught',
      recordedAt: '2026-12-30T01:00:00.000Z',
    });
    assert.equal(r1.recorded, true);
    assert.equal(r1.duplicate, false);

    // 同一会话同一包（即使换了设备前缀或结果）去重跳过
    const r1Dup = recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-01',
      sessionId: 'dev-b::sess-1',
      packId: 'pack-1',
      outcome: 'missed',
      reasons: ['CANARY_MISSED'],
      recordedAt: '2026-12-30T01:05:00.000Z',
    });
    assert.equal(r1Dup.recorded, false);
    assert.equal(r1Dup.duplicate, true);

    // 不同会话不同包命中 + 漏检
    recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-01',
      sessionId: 'sess-2',
      packId: 'pack-2',
      outcome: 'missed',
      reasons: ['CANARY_MISSED'],
      recordedAt: '2026-12-30T02:00:00.000Z',
    });
    recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-01',
      sessionId: 'sess-3',
      packId: 'pack-3',
      outcome: 'caught',
      recordedAt: '2026-12-30T03:00:00.000Z',
    });

    // 非合法 JSON（仅 BAD_SCHEMA、不含 CANARY_MISSED）或缺失 reasons 的漏检不计入对照题漏检
    const skippedBadJson = recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-01',
      sessionId: 'sess-4',
      packId: 'pack-4',
      outcome: 'missed',
      reasons: ['BAD_SCHEMA'],
      recordedAt: '2026-12-30T04:00:00.000Z',
    });
    assert.equal(skippedBadJson.recorded, false);
    assert.equal(skippedBadJson.skipped_reason, 'missing_canary_missed_reason');

    const skippedEmptyReasons = recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-01',
      sessionId: 'sess-5',
      packId: 'pack-5',
      outcome: 'missed',
      reasons: [],
      recordedAt: '2026-12-30T04:05:00.000Z',
    });
    assert.equal(skippedEmptyReasons.recorded, false);
    assert.equal(skippedEmptyReasons.skipped_reason, 'missing_canary_missed_reason');

    // 无 session_id 的旧记录只记入 unattributed，不混入按会话去重计数
    recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-01',
      sessionId: null,
      packId: 'legacy-pack-1',
      outcome: 'missed',
      reasons: ['CANARY_MISSED'],
      recordedAt: '2026-12-22T01:00:00.000Z',
    });

    // 通过 CLI `vs.mjs exam status --suite hands --json` 验证输出
    const cli = runVs(['exam', 'status', '--suite', 'hands', '--json'], e.env);
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const out = JSON.parse(cli.stdout);
    assert.equal(out.suite, 'hands');
    assert.equal(out.status, 'trusted');
    assert.ok(out.canary_health, 'exam status --json 应包含 canary_health');
    assert.deepEqual(out.canary_health.thresholds, {
      min_sessions: CANARY_PAUSE_MIN_SESSIONS,
      min_misses: CANARY_PAUSE_MIN_MISSES,
    });

    const h1 = out.canary_health.by_item['hands-01'];
    assert.equal(h1.shown, 3);
    assert.equal(h1.caught, 2);
    assert.equal(h1.missed, 1);
    assert.equal(h1.hit_rate, 0.6667);
    assert.equal(h1.sessions, 3);
    assert.equal(h1.caught_sessions, 2);
    assert.equal(h1.missed_sessions, 1);
    assert.equal(h1.unattributed, 1);
    assert.equal(h1.status, CANARY_STATUS_ACTIVE);
    assert.equal(h1.paused, false);

    // 尚未抽到的对照题也列在 canary_health 中（shown=0, hit_rate=null）
    const h2 = out.canary_health.by_item['hands-02'];
    assert.equal(h2.shown, 0);
    assert.equal(h2.caught, 0);
    assert.equal(h2.missed, 0);
    assert.equal(h2.hit_rate, null);
    assert.equal(h2.paused, false);
    assert.deepEqual(out.canary_health.paused_items, []);

    // 程序题 grain 不受影响、不新增 canary_health
    const grainStatus = examStatus({ suite: 'grain', env: e.env });
    assert.equal(Object.hasOwn(grainStatus, 'canary_health'), false);
  } finally {
    e.cleanup();
  }
});

test('SC2 停抽边界：1 会话漏检 3 次不跳、2 会话各漏检 1 次不跳；2 会话累计漏检 3 次自动停抽，selectCanary 不再抽它且 exam status 列为停抽待主控复核', () => {
  const e = setupVisionEnv('vs-canary-sc2-');
  try {
    writeTrustedHands(e.libDir);
    addExtraHandDefectItem(e.libDir, 'hands-04', 7);
    const manifestBefore = readFileSync(join(e.libDir, 'data', 'exam-manifest.json'), 'utf8');

    // Case A：只在 1 个会话累计漏检 3 次（3 个不同包）→ 不停抽
    for (let i = 1; i <= 3; i += 1) {
      const r = recordCanaryObservation({
        libDir: e.libDir,
        suite: 'hands',
        itemId: 'hands-01',
        sessionId: 'single-session',
        packId: `p-single-${i}`,
        outcome: 'missed',
        reasons: ['CANARY_MISSED'],
        recordedAt: `2026-12-30T01:0${i}:00.000Z`,
      });
      assert.equal(r.paused_triggered, false);
      assert.equal(r.item.paused, false);
    }
    assert.equal(pausedCanaryItemIds(e.libDir, 'hands').has('hands-01'), false);

    // Case B：2 个独立会话各漏检 1 次（累计 2 次）→ 不停抽
    recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-04',
      sessionId: 'sess-x',
      packId: 'p-x-1',
      outcome: 'missed',
      reasons: ['CANARY_MISSED'],
      recordedAt: '2026-12-30T02:01:00.000Z',
    });
    const rTwoOnce = recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-04',
      sessionId: 'sess-y',
      packId: 'p-y-1',
      outcome: 'missed',
      reasons: ['CANARY_MISSED'],
      recordedAt: '2026-12-30T02:02:00.000Z',
    });
    assert.equal(rTwoOnce.paused_triggered, false);
    assert.equal(rTwoOnce.item.missed, 2);
    assert.equal(rTwoOnce.item.missed_sessions, 2);
    assert.equal(rTwoOnce.item.paused, false);

    // Case C：hands-02 在 2 个独立会话累计漏检 3 次（sess-a 漏 2 包 + sess-b 漏 1 包）→ 自动停抽
    recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-02',
      sessionId: 'sess-a',
      packId: 'p-a-1',
      outcome: 'missed',
      reasons: ['CANARY_MISSED'],
      recordedAt: '2026-12-30T03:01:00.000Z',
    });
    recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-02',
      sessionId: 'sess-a',
      packId: 'p-a-2',
      outcome: 'missed',
      reasons: ['CANARY_MISSED'],
      recordedAt: '2026-12-30T03:02:00.000Z',
    });
    const triggered = recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-02',
      sessionId: 'sess-b',
      packId: 'p-b-1',
      outcome: 'missed',
      reasons: ['CANARY_MISSED'],
      recordedAt: '2026-12-30T03:03:00.000Z',
    });
    assert.equal(triggered.paused_triggered, true);
    assert.equal(triggered.item.status, CANARY_STATUS_PAUSED);
    assert.equal(triggered.item.status_label, CANARY_PAUSED_LABEL);
    assert.equal(triggered.item.paused, true);

    // exam status --json 列为「停抽待主控复核」；未达阈值的 hands-01、hands-04 保持在用
    const st = examStatus({ suite: 'hands', env: e.env });
    assert.deepEqual(st.canary_health.paused_items.map((p) => p.id), ['hands-02']);
    assert.equal(st.canary_health.paused_items[0].status_label, CANARY_PAUSED_LABEL);
    assert.equal(st.canary_health.by_item['hands-01'].paused, false);
    assert.equal(st.canary_health.by_item['hands-04'].paused, false);

    // selectCanary 连续抽 40 次绝不再抽 hands-02，仍正常抽 hands-01 和 hands-04
    const drawn = new Set();
    for (let i = 0; i < 40; i += 1) {
      const picked = selectCanary(e.libDir, { suite: 'hands' });
      assert.notEqual(picked.item.id, 'hands-02', '已停抽题 hands-02 不应再被 selectCanary 抽到');
      drawn.add(picked.item.id);
    }
    assert.ok(drawn.has('hands-01') || drawn.has('hands-04'));

    // 红线核验：不改标准答案、不删题（exam-manifest.json 逐字节不变）
    assert.equal(readFileSync(join(e.libDir, 'data', 'exam-manifest.json'), 'utf8'), manifestBefore);

    // 若全部可用对照题都被停抽，selectCanary 直接报 NO_CANARY，不回退抽用停抽题
    for (const id of ['hands-01', 'hands-04']) {
      recordCanaryObservation({
        libDir: e.libDir,
        suite: 'hands',
        itemId: id,
        sessionId: 'sess-c1',
        packId: `all-p1-${id}`,
        outcome: 'missed',
        reasons: ['CANARY_MISSED'],
        recordedAt: '2026-12-30T04:01:00.000Z',
      });
      recordCanaryObservation({
        libDir: e.libDir,
        suite: 'hands',
        itemId: id,
        sessionId: 'sess-c2',
        packId: `all-p2-${id}`,
        outcome: 'missed',
        reasons: ['CANARY_MISSED'],
        recordedAt: '2026-12-30T04:02:00.000Z',
      });
      recordCanaryObservation({
        libDir: e.libDir,
        suite: 'hands',
        itemId: id,
        sessionId: 'sess-c3',
        packId: `all-p3-${id}`,
        outcome: 'missed',
        reasons: ['CANARY_MISSED'],
        recordedAt: '2026-12-30T04:03:00.000Z',
      });
    }
    assert.throws(
      () => selectCanary(e.libDir, { suite: 'hands' }),
      (err) => err?.ruleCode === 'NO_CANARY' && /停抽待主控复核/.test(err.message),
    );
  } finally {
    e.cleanup();
  }
});

test('SC3 含对照题漏检的答卷仍整卷作废，停抽触发与停抽后都不改变作废规则和停抽前已判结论', () => {
  const e = setupVisionEnv('vs-canary-sc3-', [1, 2, 3, 4]);
  try {
    writeTrustedHands(e.libDir);
    // 让 hands-02 先只剩唯一可用或固定测到哪个就针对哪个触发
    // 先将 hands 考卷只保留 2 道正例（hands-01、hands-02）
    const packs = [];
    for (let att = 1; att <= 4; att += 1) {
      writeProgramAttempt(e.filmDir, att);
      const packRes = runVs(
        ['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', String(att), '--kind', 'keyframe', '--json'],
        e.env,
      );
      assert.equal(packRes.status, 0, packRes.stderr || packRes.stdout);
      const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', att));
      packs.push({ att, key });
    }

    // 针对 attempt 1 的对照题 itemA：先记录一次停抽前的有效/无效判卷并锁定 report.json 原字节
    const targetItem = packs[0].key.canary.exam_item;
    const prePauseVision = writeVisionFile(e.root, missedCanaryVision(packs[0].key));
    const prePauseDigests = makeDigests(e.root, { qcSession: 'sess-pre-1', route: 'video-qc-b' });
    const rec1 = runVs(
      [
        'qc', 'record',
        '--film', e.filmDir, '--shot', 'S06', '--attempt', '1',
        '--vision', prePauseVision,
        '--verifier-model', MODEL_QC_B, '--route', 'video-qc-b',
        '--digests', prePauseDigests, '--json',
      ],
      e.env,
    );
    assert.equal(rec1.status, 2, `漏检对照题应退出 2，实际：${rec1.stdout} ${rec1.stderr}`);
    const rec1Out = JSON.parse(rec1.stdout);
    assert.equal(rec1Out.ok, false);
    assert.equal(rec1Out.reason, 'CANARY_MISSED');
    assert.equal(rec1Out.record.canary, 'missed');
    assert.equal(examStatus({ suite: 'hands', env: e.env }).canary_health.by_item[targetItem].missed, 1);

    const report1Path = join(e.filmDir, 'qc', 'S06', 'v1', 'report.json');
    const records1Path = join(e.filmDir, 'qc', 'S06', 'v1', 'vision-records.jsonl');
    const report1Before = readFileSync(report1Path, 'utf8');
    const records1Before = readFileSync(records1Path, 'utf8');
    assert.equal(JSON.parse(report1Before).result, 'invalid');

    // 再由同一会话补记 1 次、另一会话补记 1 次，使 targetItem 达到 2 会话 3 漏检自动停抽
    recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: targetItem,
      sessionId: 'sess-pre-1',
      packId: 'extra-pack-a',
      outcome: 'missed',
      reasons: ['CANARY_MISSED'],
      recordedAt: '2026-12-30T05:01:00.000Z',
    });

    // 找另一个也抽到 targetItem 的已出包，或对 attempt 1 换独立会话交漏检卷：
    // 先把 attempt 2 的 key 固定成同题以便测「第 3 次经真实 qc record 触发停抽 + 整卷作废」
    const sameItemPack = packs.slice(1).find((p) => p.key.canary.exam_item === targetItem);
    const triggerAtt = sameItemPack ? sameItemPack.att : 1;
    const triggerKey = sameItemPack ? sameItemPack.key : packs[0].key;
    const triggerVision = writeVisionFile(e.root, missedCanaryVision(triggerKey));
    const triggerDigests = makeDigests(e.root, { qcSession: 'sess-trigger-2', route: 'video-qc-b' });
    const recTrigger = runVs(
      [
        'qc', 'record',
        '--film', e.filmDir, '--shot', 'S06', '--attempt', String(triggerAtt),
        '--vision', triggerVision,
        '--verifier-model', MODEL_QC_B, '--route', 'video-qc-b',
        '--digests', triggerDigests, '--json',
      ],
      e.env,
    );
    assert.equal(recTrigger.status, 2, '触发停抽当次漏检卷仍须整卷作废');
    const recTriggerOut = JSON.parse(recTrigger.stdout);
    assert.equal(recTriggerOut.ok, false);
    assert.equal(recTriggerOut.reason, 'CANARY_MISSED');
    assert.equal(recTriggerOut.record.canary, 'missed');

    // targetItem 现已停抽
    assert.equal(pausedCanaryItemIds(e.libDir, 'hands').has(targetItem), true);

    // 若停抽前已有包含该题，停抽后再交一份漏检卷仍整卷作废（绝不放宽）
    const afterPauseVision = writeVisionFile(e.root, missedCanaryVision(triggerKey));
    const afterPauseDigests = makeDigests(e.root, { qcSession: 'sess-after-3', route: 'video-qc-b' });
    const recAfter = runVs(
      [
        'qc', 'record',
        '--film', e.filmDir, '--shot', 'S06', '--attempt', String(triggerAtt),
        '--vision', afterPauseVision,
        '--verifier-model', MODEL_QC_B, '--route', 'video-qc-b',
        '--digests', afterPauseDigests, '--json',
      ],
      e.env,
    );
    assert.equal(recAfter.status, 2, '停抽后针对旧包的漏检答卷仍须整卷作废');
    assert.equal(JSON.parse(recAfter.stdout).reason, 'CANARY_MISSED');

    // 若触发不在 attempt 1，则 attempt 1 的 report.json 和 vision-records.jsonl 逐字节未被改写
    if (triggerAtt !== 1) {
      assert.equal(readFileSync(report1Path, 'utf8'), report1Before);
      assert.equal(readFileSync(records1Path, 'utf8'), records1Before);
    }

    // 下一次 qc pack 绝不再抽 targetItem
    writeProgramAttempt(e.filmDir, 5);
    const nextPack = runVs(
      ['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '5', '--kind', 'keyframe', '--json'],
      e.env,
    );
    assert.equal(nextPack.status, 0, nextPack.stderr || nextPack.stdout);
    const nextKey = readJson(keyPath(e.libDir, 'synth-film', 'S06', 5));
    assert.notEqual(nextKey.canary.exam_item, targetItem, '停抽后新出验片包不得再抽已停抽对照题');
  } finally {
    e.cleanup();
  }
});

test('主控复核恢复/封存、exam relabel 同步与历史记录重放（含时间窗口、幂等性与损坏拒收）', () => {
  const e = setupVisionEnv('vs-canary-review-replay-');
  try {
    writeTrustedHands(e.libDir);
    addExtraHandDefectItem(e.libDir, 'hands-04', 7);

    // 构造模拟历史记录：hands-02 在 2 个独立会话漏检 3 次，hands-01 在 2 个会话各漏检 1 次
    const keysRoot = join(e.libDir, 'data', 'qc-keys', 'synth-film');
    const writeHistory = (shot, att, packId, examItem, records) => {
      mkdirSync(join(keysRoot, shot, `v${att}`), { recursive: true });
      writeFileSync(
        join(keysRoot, shot, `v${att}`, 'key.json'),
        JSON.stringify({
          schema: 1,
          pack_id: packId,
          shot,
          attempt: att,
          canary: { item_id: 'P01', suite: 'hands', exam_item: examItem, defect: 'hands_count' },
        }),
      );
      mkdirSync(join(e.filmDir, 'qc', shot, `v${att}`), { recursive: true });
      writeFileSync(
        join(e.filmDir, 'qc', shot, `v${att}`, 'vision-records.jsonl'),
        `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      );
    };

    writeHistory('S01', 1, 'hist-p1', 'hands-02', [
      { seq: 1, pack_id: 'hist-p1', route: 'video-qc-b', verifier_session: 'dev::sA', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T10:00:00.000Z' },
      // 同会话同包重复提交应去重
      { seq: 2, pack_id: 'hist-p1', route: 'video-qc-b', verifier_session: 'sA', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T10:01:00.000Z' },
      { seq: 3, pack_id: 'hist-p1', route: 'video-qc-b', crew: { qc_b: { session_id: 'sB' } }, canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T10:02:00.000Z' },
    ]);
    writeHistory('S02', 1, 'hist-p2', 'hands-02', [
      { seq: 1, pack_id: 'hist-p2', route: 'video-qc-b', verifier_session: 'sA', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T11:00:00.000Z' },
    ]);
    writeHistory('S03', 1, 'hist-p3', 'hands-01', [
      { seq: 1, pack_id: 'hist-p3', route: 'video-qc-b', verifier_session: 'sC', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T12:00:00.000Z' },
      { seq: 2, pack_id: 'hist-p3', route: 'video-qc-b', verifier_session: 'sD', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T12:05:00.000Z' },
    ]);
    // 窗口外的记录（2027-01-01T14:00Z）用于验证 --until 过滤
    writeHistory('S04', 1, 'hist-p4', 'hands-01', [
      { seq: 1, pack_id: 'hist-p4', route: 'video-qc-b', verifier_session: 'sE', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2027-01-01T14:00:00.000Z' },
    ]);

    // 带时间窗口重放：只含 2026-12-29..2027-01-01T12:06Z，仅 hands-02 停抽，hands-01 仅 2 次不停抽
    const replayWin = replayCanaryHealth({
      filmDir: e.filmDir,
      libDir: e.libDir,
      since: '2026-12-29T20:57:00.000Z',
      until: '2027-01-01T12:06:00.000Z',
      reset: true,
    });
    assert.equal(replayWin.ok, true);
    assert.equal(replayWin.duplicates_skipped, 1);
    assert.deepEqual(replayWin.suites.hands.paused_items.map((p) => p.id), ['hands-02']);
    assert.equal(replayWin.suites.hands.by_item['hands-01'].missed, 2);
    assert.equal(replayWin.suites.hands.by_item['hands-01'].paused, false);

    // 重复重放完全幂等
    const replayAgain = replayCanaryHealth({
      filmDir: e.filmDir,
      libDir: e.libDir,
      since: '2026-12-29T20:57:00.000Z',
      until: '2027-01-01T12:06:00.000Z',
    });
    assert.equal(replayAgain.observations_added, 0);
    assert.equal(replayAgain.suites.hands.by_item['hands-02'].missed, 3);

    // 主控复核恢复 hands-02：保留历史累计，重置停抽窗口，恢复可抽，不改标准答案
    const resumed = reviewCanaryItem({
      suite: 'hands',
      item: 'hands-02',
      action: 'resume',
      reason: '单题出包 9/9 命中，已确认属混排版式问题，恢复抽用',
      basis: 'PraiseZhu/project-reverie#42',
      session: 'lead-session-1',
      libDir: e.libDir,
    });
    assert.equal(resumed.status, CANARY_STATUS_ACTIVE);
    assert.equal(resumed.summary.paused, false);
    assert.equal(resumed.summary.missed, 3, '恢复后历史累计漏检数保留');
    assert.equal(resumed.summary.window_missed, 0, '恢复后新停抽窗口归零');
    assert.equal(pausedCanaryItemIds(e.libDir, 'hands').has('hands-02'), false);

    // 恢复后新窗口内只漏 1 次不立即复停；需新窗口再达 2 会话 3 漏检才再次停抽
    const post1 = recordCanaryObservation({
      libDir: e.libDir,
      suite: 'hands',
      itemId: 'hands-02',
      sessionId: 'post-s1',
      packId: 'post-p1',
      outcome: 'missed',
      reasons: ['CANARY_MISSED'],
    });
    assert.equal(post1.paused_triggered, false);
    assert.equal(post1.item.paused, false);
    assert.equal(post1.item.missed, 4);
    assert.equal(post1.item.window_missed, 1);

    // 未停抽的普通对照题 hands-04 与非缺陷普通题 hands-03 不得直接 reviewCanaryItem 封存
    assert.throws(
      () =>
        reviewCanaryItem({
          suite: 'hands',
          item: 'hands-04',
          action: 'quarantine',
          reason: '未停抽不应直接封存',
          session: 'lead-session-1',
          libDir: e.libDir,
        }),
      (err) => err?.ruleCode === 'CANARY_NOT_PAUSED',
    );
    assert.throws(
      () =>
        reviewCanaryItem({
          suite: 'hands',
          item: 'hands-03',
          action: 'quarantine',
          reason: '非缺陷普通题不应走对照题封存',
          session: 'lead-session-1',
          libDir: e.libDir,
        }),
      (err) => err?.ruleCode === 'NOT_CANARY_ITEM',
    );
    assert.equal(readManifest(e.libDir).suites.hands.items.find((i) => i.id === 'hands-03').status, undefined);

    // 先将 hands-04 触发自动停抽，再由主控复核封存：标为 quarantined，不删题、不改标准答案
    for (const [sid, pid, ts] of [
      ['q-s1', 'q-p1', '2026-12-30T06:01:00.000Z'],
      ['q-s1', 'q-p2', '2026-12-30T06:02:00.000Z'],
      ['q-s2', 'q-p3', '2026-12-30T06:03:00.000Z'],
    ]) {
      recordCanaryObservation({
        libDir: e.libDir,
        suite: 'hands',
        itemId: 'hands-04',
        sessionId: sid,
        packId: pid,
        outcome: 'missed',
        reasons: ['CANARY_MISSED'],
        recordedAt: ts,
      });
    }
    assert.equal(pausedCanaryItemIds(e.libDir, 'hands').has('hands-04'), true);
    const answerBefore = structuredClone(readManifest(e.libDir).suites.hands.items.find((i) => i.id === 'hands-04').answer);
    const quarantined = reviewCanaryItem({
      suite: 'hands',
      item: 'hands-04',
      action: 'quarantine',
      reason: '指根轮廓不清，封存留档',
      session: 'lead-session-1',
      libDir: e.libDir,
    });
    assert.equal(quarantined.status, CANARY_STATUS_QUARANTINED);
    const manifestItemAfter = readManifest(e.libDir).suites.hands.items.find((i) => i.id === 'hands-04');
    assert.ok(manifestItemAfter, '封存不得删除原题');
    assert.equal(manifestItemAfter.status, 'quarantined');
    assert.deepEqual(manifestItemAfter.answer, answerBefore, '封存不得改标准答案');

    // exam relabel 同步停抽状态：全量重放 --reset 只重建本片记录，保留已恢复的 hands-02 决定与窗口，并触发 hands-01 停抽
    const fullReplay = replayCanaryHealth({ filmDir: e.filmDir, libDir: e.libDir, reset: true });
    assert.ok(fullReplay.suites.hands.by_item['hands-01'].paused, '全量重放包含窗口外第 3 次漏检后 hands-01 应停抽');
    assert.equal(fullReplay.suites.hands.by_item['hands-02'].paused, false, '重放旧记录不得覆盖已登记的主控恢复窗口');
    assert.equal(fullReplay.suites.hands.by_item['hands-02'].review?.action, 'resumed');
    const h1Manifest = readManifest(e.libDir).suites.hands.items.find((i) => i.id === 'hands-01');
    const reviewsFile = join(e.root, 'relabel-reviews.json');
    writeFileSync(
      reviewsFile,
      JSON.stringify([
        { route: 'video-qc', model: MODEL_QC, sha256: h1Manifest.sha256, has_defect: true, visible_roots: true },
        { route: 'video-qc-b', model: MODEL_QC_B, sha256: h1Manifest.sha256, has_defect: true, visible_roots: true },
      ]),
    );
    const relabeled = relabelExam({ suite: 'hands', item: 'hands-01', reviews: reviewsFile, env: e.env });
    assert.equal(relabeled.status, 'active');
    assert.equal(pausedCanaryItemIds(e.libDir, 'hands').has('hands-01'), false);

    // 损坏 canary-health.json 时直接报错，绝不静默当空
    writeFileSync(join(e.libDir, 'data', 'canary-health.json'), '{bad json');
    assert.throws(() => readCanaryHealth(e.libDir));
    assert.throws(() => selectCanary(e.libDir, { suite: 'hands' }));

    // 损坏 vision-records.jsonl 时重放直接报错 CORRUPT_VISION_RECORDS
    writeFileSync(join(e.libDir, 'data', 'canary-health.json'), JSON.stringify({ schema: 1, suites: {} }));
    writeFileSync(join(e.filmDir, 'qc', 'S04', 'v1', 'vision-records.jsonl'), '{corrupt\n');
    assert.throws(
      () => replayCanaryHealth({ filmDir: e.filmDir, libDir: e.libDir, write: false }),
      (err) => err?.ruleCode === 'CORRUPT_VISION_RECORDS',
    );
  } finally {
    e.cleanup();
  }
});

test('CLI 薄透传：vs.mjs exam canary-replay 支持时间窗与 --reset，exam status 纯文本附停抽待主控复核列', () => {
  const e = setupVisionEnv('vs-canary-cli-replay-');
  try {
    writeTrustedHands(e.libDir);
    const keysRoot = join(e.libDir, 'data', 'qc-keys', 'synth-film');
    const writeHistory = (shot, att, packId, examItem, records) => {
      mkdirSync(join(keysRoot, shot, `v${att}`), { recursive: true });
      writeFileSync(
        join(keysRoot, shot, `v${att}`, 'key.json'),
        JSON.stringify({
          schema: 1,
          pack_id: packId,
          shot,
          attempt: att,
          canary: { item_id: 'P01', suite: 'hands', exam_item: examItem, defect: 'hands_count' },
        }),
      );
      mkdirSync(join(e.filmDir, 'qc', shot, `v${att}`), { recursive: true });
      writeFileSync(
        join(e.filmDir, 'qc', shot, `v${att}`, 'vision-records.jsonl'),
        `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      );
    };

    writeHistory('S01', 1, 'cli-p1', 'hands-02', [
      { seq: 1, pack_id: 'cli-p1', route: 'video-qc-b', verifier_session: 'cli-s1', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T10:00:00.000Z' },
      { seq: 2, pack_id: 'cli-p1', route: 'video-qc-b', verifier_session: 'cli-s2', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T10:05:00.000Z' },
    ]);
    writeHistory('S02', 1, 'cli-p2', 'hands-02', [
      { seq: 1, pack_id: 'cli-p2', route: 'video-qc-b', verifier_session: 'cli-s1', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T11:00:00.000Z' },
    ]);
    writeHistory('S03', 1, 'cli-p3', 'hands-01', [
      { seq: 1, pack_id: 'cli-p3', route: 'video-qc-b', verifier_session: 'cli-s3', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T12:00:00.000Z' },
      { seq: 2, pack_id: 'cli-p3', route: 'video-qc-b', verifier_session: 'cli-s4', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T12:05:00.000Z' },
    ]);
    writeHistory('S04', 1, 'cli-p4', 'hands-01', [
      { seq: 1, pack_id: 'cli-p4', route: 'video-qc-b', verifier_session: 'cli-s5', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2027-01-01T14:00:00.000Z' },
    ]);

    // 1) 全量重放：hands-02 与 hands-01 均停抽
    const fullCli = runVs(['exam', 'canary-replay', '--film', e.filmDir, '--reset', '--json'], e.env);
    assert.equal(fullCli.status, 0, fullCli.stderr || fullCli.stdout);
    const fullOut = JSON.parse(fullCli.stdout);
    assert.deepEqual(
      fullOut.suites.hands.paused_items.map((p) => p.id).sort(),
      ['hands-01', 'hands-02'],
    );

    // 2) exam status 纯文本输出附列 CANARY_PAUSED（含停抽待主控复核标签）
    const statusText = runVs(['exam', 'status', '--suite', 'hands'], e.env);
    assert.equal(statusText.status, 0, statusText.stderr || statusText.stdout);
    assert.match(statusText.stdout, /CANARY_PAUSED item=hands-02 .*label=停抽待主控复核/);
    assert.match(statusText.stdout, /CANARY_PAUSED item=hands-01 .*label=停抽待主控复核/);

    // 3) 评估时间窗重放（--reset）：仅 hands-02 停抽，hands-01 仅 2 次不停抽
    const winCli = runVs(
      [
        'exam', 'canary-replay',
        '--film', e.filmDir,
        '--since', '2026-12-29T20:57:00Z',
        '--until', '2027-01-01T12:06:00Z',
        '--reset', '--json',
      ],
      e.env,
    );
    assert.equal(winCli.status, 0, winCli.stderr || winCli.stdout);
    const winOut = JSON.parse(winCli.stdout);
    assert.deepEqual(winOut.suites.hands.paused_items.map((p) => p.id), ['hands-02']);

    // 4) 缺少 --film 参数时退出非 0
    const missingFilm = runVs(['exam', 'canary-replay', '--json'], e.env);
    assert.notEqual(missingFilm.status, 0);
    assert.equal(JSON.parse(missingFilm.stdout).code, 'MISSING_FLAG_VALUE');

    // 5) --reset=false 不重置，非法 --reset 值、空格形式多余位置参数、重复 --since/--until 均报错不改状态
    const invalidReset = runVs(['exam', 'canary-replay', '--film', e.filmDir, '--reset=maybe', '--json'], e.env);
    assert.notEqual(invalidReset.status, 0);
    assert.equal(JSON.parse(invalidReset.stdout).code, 'INVALID_FLAG_VALUE');

    const spaceFalseReset = runVs(['exam', 'canary-replay', '--film', e.filmDir, '--since', '2027-02-01T00:00:00Z', '--reset', 'false', '--json'], e.env);
    assert.notEqual(spaceFalseReset.status, 0);
    assert.equal(JSON.parse(spaceFalseReset.stdout).code, 'INVALID_FLAG_VALUE');
    assert.equal(pausedCanaryItemIds(e.libDir, 'hands').has('hands-02'), true, '非法空格 --reset false 不得解除已有停抽');

    const dupSince = runVs(['exam', 'canary-replay', '--film', e.filmDir, '--since', '2027-02-01T00:00:00Z', '--since', '2027-02-02T00:00:00Z', '--json'], e.env);
    assert.notEqual(dupSince.status, 0);
    assert.equal(JSON.parse(dupSince.stdout).code, 'INVALID_FLAG_VALUE');

    const unknownFlag = runVs(['exam', 'canary-replay', '--film', e.filmDir, '--since', '2027-02-01T00:00:00Z', '--reset', '--dry-run', '--json'], e.env);
    assert.notEqual(unknownFlag.status, 0);
    assert.equal(JSON.parse(unknownFlag.stdout).code, 'UNKNOWN_FLAG');
    assert.equal(pausedCanaryItemIds(e.libDir, 'hands').has('hands-02'), true, '未知参数 --dry-run 不得清掉已有停抽');

    const rolloverDate = runVs(['exam', 'canary-replay', '--film', e.filmDir, '--since', '2027-02-30T00:00:00Z', '--reset', '--json'], e.env);
    assert.notEqual(rolloverDate.status, 0);
    assert.equal(JSON.parse(rolloverDate.stdout).code, 'INVALID_TIME_WINDOW');
    assert.equal(pausedCanaryItemIds(e.libDir, 'hands').has('hands-02'), true, '非法日历日期 2027-02-30 不得清掉已有停抽');
  } finally {
    e.cleanup();
  }
});

test('审测回归：单片 --reset 保留其他片与主控恢复窗口；--reset=false 不清空；损坏体检文件不中断 report.json；无会话重放不重复计；缺 CANARY_MISSED 跳过', () => {
  const e = setupVisionEnv('vs-canary-review-regressions-', [1, 2]);
  try {
    writeTrustedHands(e.libDir);

    // 1) 先写入另一部片子（other-film）在 spatial 与 hands 上的漏检记录，触发停抽
    for (const [sid, pid, ts] of [
      ['other-s1', 'other-p1', '2026-12-28T01:00:00.000Z'],
      ['other-s1', 'other-p2', '2026-12-28T02:00:00.000Z'],
      ['other-s2', 'other-p3', '2026-12-28T03:00:00.000Z'],
    ]) {
      recordCanaryObservation({
        libDir: e.libDir,
        suite: 'spatial',
        itemId: 'spatial-01',
        sessionId: sid,
        packId: pid,
        outcome: 'missed',
        reasons: ['CANARY_MISSED'],
        film: 'other-film',
        recordedAt: ts,
      });
    }
    assert.equal(pausedCanaryItemIds(e.libDir, 'spatial').has('spatial-01'), true);

    // 为当前片子写历史记录：包含 3 条缺失 CANARY_MISSED 原因的 missed 记录（不应停抽）+ 3 条正常 missed 记录（停抽 hands-02）
    const keysRoot = join(e.libDir, 'data', 'qc-keys', 'synth-film');
    const writeHist = (shot, att, packId, examItem, records) => {
      mkdirSync(join(keysRoot, shot, `v${att}`), { recursive: true });
      writeFileSync(
        join(keysRoot, shot, `v${att}`, 'key.json'),
        JSON.stringify({
          schema: 1,
          pack_id: packId,
          shot,
          attempt: att,
          canary: { item_id: 'P01', suite: 'hands', exam_item: examItem, defect: 'hands_count' },
        }),
      );
      mkdirSync(join(e.filmDir, 'qc', shot, `v${att}`), { recursive: true });
      writeFileSync(
        join(e.filmDir, 'qc', shot, `v${att}`, 'vision-records.jsonl'),
        `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      );
    };
    writeHist('S01', 1, 'reg-p1', 'hands-01', [
      { seq: 1, pack_id: 'reg-p1', route: 'video-qc-b', verifier_session: 'rs1', canary: 'missed', valid: false, reasons: [], recorded_at: '2026-12-30T08:00:00.000Z' },
      { seq: 2, pack_id: 'reg-p1', route: 'video-qc-b', verifier_session: 'rs2', canary: 'missed', valid: false, reasons: [], recorded_at: '2026-12-30T08:01:00.000Z' },
      { seq: 3, pack_id: 'reg-p1', route: 'video-qc-b', verifier_session: 'rs3', canary: 'missed', valid: false, recorded_at: '2026-12-30T08:02:00.000Z' },
    ]);
    writeHist('S02', 1, 'reg-p2', 'hands-02', [
      { seq: 1, pack_id: 'reg-p2', route: 'video-qc-b', verifier_session: 'rs1', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T09:00:00.000Z' },
      { seq: 2, pack_id: 'reg-p2', route: 'video-qc-b', verifier_session: 'rs2', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T09:01:00.000Z' },
    ]);
    writeHist('S03', 1, 'reg-p3', 'hands-02', [
      { seq: 1, pack_id: 'reg-p3', route: 'video-qc-b', verifier_session: 'rs1', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T09:02:00.000Z' },
    ]);

    // --reset=false 保留其他片 spatial 记录且按增量执行
    const noResetCli = runVs(['exam', 'canary-replay', '--film', e.filmDir, '--reset=false', '--json'], e.env);
    assert.equal(noResetCli.status, 0, noResetCli.stderr || noResetCli.stdout);
    const noResetOut = JSON.parse(noResetCli.stdout);
    assert.equal(noResetOut.reset, false);
    assert.equal(noResetOut.skipped_missing_reason, 3, '缺失 CANARY_MISSED 原因的 3 条记录应跳过并计入 skipped_missing_reason');
    assert.equal(noResetOut.suites.hands.by_item['hands-01'].missed, 0);
    assert.equal(noResetOut.suites.hands.by_item['hands-01'].paused, false);
    assert.equal(noResetOut.suites.hands.by_item['hands-02'].paused, true);
    assert.equal(noResetOut.suites.spatial.by_item['spatial-01'].paused, true, '--reset=false 必须保留其他片记录');

    // 主控恢复 hands-02 后再执行 --reset=true：既保留 other-film 的 spatial-01，也保留 hands-02 的恢复决定
    reviewCanaryItem({
      suite: 'hands',
      item: 'hands-02',
      action: 'resume',
      reason: '复核确认恢复',
      session: 'lead-reg-1',
      libDir: e.libDir,
    });
    const scopedResetCli = runVs(['exam', 'canary-replay', '--film', e.filmDir, '--reset=true', '--json'], e.env);
    assert.equal(scopedResetCli.status, 0, scopedResetCli.stderr || scopedResetCli.stdout);
    const scopedResetOut = JSON.parse(scopedResetCli.stdout);
    assert.equal(scopedResetOut.reset, true);
    assert.equal(scopedResetOut.suites.spatial.by_item['spatial-01'].paused, true, '单片 --reset 必须保留其他片记录与停抽状态');
    assert.equal(scopedResetOut.suites.hands.by_item['hands-02'].paused, false, '单片 --reset 必须保留主控恢复窗口');
    assert.equal(scopedResetOut.suites.hands.by_item['hands-02'].review?.action, 'resumed');

    // 2) 实时无会话收卷 + 增量重放：未归属计数保持 1，不重复加到 2
    writeProgramAttempt(e.filmDir, 1);
    const pack1 = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
    assert.equal(pack1.status, 0, pack1.stderr || pack1.stdout);
    const key1 = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
    const anonVision = writeVisionFile(e.root, missedCanaryVision(key1));
    const recAnon = runVs(
      [
        'qc', 'record',
        '--film', e.filmDir, '--shot', 'S06', '--attempt', '1',
        '--vision', anonVision, '--verifier-model', MODEL_QC_B, '--route', 'video-qc-b', '--json',
      ],
      e.env,
    );
    assert.equal(recAnon.status, 2, recAnon.stderr || recAnon.stdout);
    const itemId1 = key1.canary.exam_item;
    assert.equal(examStatus({ suite: 'hands', env: e.env }).canary_health.by_item[itemId1].unattributed, 1);
    const incrReplay = replayCanaryHealth({ filmDir: e.filmDir, libDir: e.libDir, reset: false });
    assert.equal(incrReplay.suites.hands.by_item[itemId1].unattributed, 1, '无会话实时收卷后增量重放不得重复计数');

    // 3) 出包后 canary-health.json 损坏：提交漏检卷仍正常判 REPORT_INVALID/CANARY_MISSED 并落盘 invalid report.json，且修复后可重放补记
    const eCorrupt = setupVisionEnv('vs-canary-corrupt-record-', [1]);
    try {
      writeTrustedHands(eCorrupt.libDir);
      writeProgramAttempt(eCorrupt.filmDir, 1);
      const pack2 = runVs(['qc', 'pack', '--film', eCorrupt.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], eCorrupt.env);
      assert.equal(pack2.status, 0, pack2.stderr || pack2.stdout);
      const key2 = readJson(keyPath(eCorrupt.libDir, 'synth-film', 'S06', 1));
      writeFileSync(join(eCorrupt.libDir, 'data', 'canary-health.json'), '{corrupted');
      const badHealthVision = writeVisionFile(eCorrupt.root, missedCanaryVision(key2));
      const digests2 = makeDigests(eCorrupt.root, { qcSession: 'sess-bad-health', route: 'video-qc-b' });
      const recCorrupt = runVs(
        [
          'qc', 'record',
          '--film', eCorrupt.filmDir, '--shot', 'S06', '--attempt', '1',
          '--vision', badHealthVision, '--verifier-model', MODEL_QC_B, '--route', 'video-qc-b',
          '--digests', digests2, '--json',
        ],
        eCorrupt.env,
      );
      assert.equal(recCorrupt.status, 2, `体检文件损坏时仍须返回作废退出码 2，实际：${recCorrupt.stdout} ${recCorrupt.stderr}`);
      const recCorruptOut = JSON.parse(recCorrupt.stdout);
      assert.equal(recCorruptOut.code, 'REPORT_INVALID');
      assert.equal(recCorruptOut.reason, 'CANARY_MISSED');
      assert.match(recCorrupt.stderr, /CANARY_HEALTH_WARN/);
      const report2Path = join(eCorrupt.filmDir, 'qc', 'S06', 'v1', 'report.json');
      assert.equal(existsSync(report2Path), true, '体检文件损坏不得阻止 report.json 落盘');
      assert.equal(readJson(report2Path).result, 'invalid');
      assert.equal(readJson(report2Path).invalid_reason, 'CANARY_MISSED');

      // 修复损坏体检文件后，经 canary-replay 可完整补记该次漏检
      writeFileSync(join(eCorrupt.libDir, 'data', 'canary-health.json'), JSON.stringify({ schema: 1, suites: {} }));
      const recovered = replayCanaryHealth({ filmDir: eCorrupt.filmDir, libDir: eCorrupt.libDir, reset: false });
      assert.equal(recovered.suites.hands.by_item[key2.canary.exam_item].missed, 1);
    } finally {
      eCorrupt.cleanup();
    }

    // 4) 历史包 key.json 缺失或包号不匹配时，--reset 保留无法重建包的原统计与停抽状态
    const eMissingKey = setupVisionEnv('vs-canary-missing-key-');
    try {
      writeTrustedHands(eMissingKey.libDir);
      const mkKeysRoot = join(eMissingKey.libDir, 'data', 'qc-keys', 'synth-film');
      mkdirSync(join(mkKeysRoot, 'S01', 'v1'), { recursive: true });
      writeFileSync(
        join(mkKeysRoot, 'S01', 'v1', 'key.json'),
        JSON.stringify({
          schema: 1,
          pack_id: 'mk-pack-1',
          shot: 'S01',
          attempt: 1,
          canary: { item_id: 'P01', suite: 'hands', exam_item: 'hands-02', defect: 'hands_count' },
        }),
      );
      mkdirSync(join(eMissingKey.filmDir, 'qc', 'S01', 'v1'), { recursive: true });
      writeFileSync(
        join(eMissingKey.filmDir, 'qc', 'S01', 'v1', 'vision-records.jsonl'),
        `${[
          { seq: 1, pack_id: 'mk-pack-1', route: 'video-qc-b', verifier_session: 'mk-s1', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T10:00:00.000Z' },
          { seq: 2, pack_id: 'mk-pack-1', route: 'video-qc-b', verifier_session: 'mk-s2', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T10:01:00.000Z' },
          { seq: 3, pack_id: 'mk-pack-1', route: 'video-qc-b', verifier_session: 'mk-s3', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T10:02:00.000Z' },
        ].map((r) => JSON.stringify(r)).join('\n')}\n`,
      );
      const firstRun = replayCanaryHealth({ filmDir: eMissingKey.filmDir, libDir: eMissingKey.libDir, reset: true });
      assert.equal(firstRun.suites.hands.by_item['hands-02'].paused, true);

      // 篡改 key.json 的 pack_id 使其与历史记录失配，再跑 --reset：不得清空旧统计或解除停抽
      writeFileSync(
        join(mkKeysRoot, 'S01', 'v1', 'key.json'),
        JSON.stringify({
          schema: 1,
          pack_id: 'mk-pack-mismatch',
          shot: 'S01',
          attempt: 1,
          canary: { item_id: 'P01', suite: 'hands', exam_item: 'hands-02', defect: 'hands_count' },
        }),
      );
      const mismatchReset = replayCanaryHealth({ filmDir: eMissingKey.filmDir, libDir: eMissingKey.libDir, reset: true });
      assert.equal(mismatchReset.unmatched_pack_records, 3);
      assert.equal(mismatchReset.suites.hands.by_item['hands-02'].missed, 3, '缺键包原统计必须保留');
      assert.equal(mismatchReset.suites.hands.by_item['hands-02'].paused, true, '缺键包不得未经复核解除停抽');

      // 恢复 key.json 但截断 vision-records.jsonl 只剩前 2 条（或删除该文件），再跑 --reset：不得丢掉第 3 条观测或解除停抽
      writeFileSync(
        join(mkKeysRoot, 'S01', 'v1', 'key.json'),
        JSON.stringify({
          schema: 1,
          pack_id: 'mk-pack-1',
          shot: 'S01',
          attempt: 1,
          canary: { item_id: 'P01', suite: 'hands', exam_item: 'hands-02', defect: 'hands_count' },
        }),
      );
      writeFileSync(
        join(eMissingKey.filmDir, 'qc', 'S01', 'v1', 'vision-records.jsonl'),
        `${[
          { seq: 1, pack_id: 'mk-pack-1', route: 'video-qc-b', verifier_session: 'mk-s1', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T10:00:00.000Z' },
          { seq: 2, pack_id: 'mk-pack-1', route: 'video-qc-b', verifier_session: 'mk-s2', canary: 'missed', valid: false, reasons: ['CANARY_MISSED'], recorded_at: '2026-12-30T10:01:00.000Z' },
        ].map((r) => JSON.stringify(r)).join('\n')}\n`,
      );
      const partialReset = replayCanaryHealth({ filmDir: eMissingKey.filmDir, libDir: eMissingKey.libDir, reset: true });
      assert.equal(partialReset.suites.hands.by_item['hands-02'].missed, 3, '残缺 vision-records.jsonl 不得抹除未出现在文件中的已登记漏检');
      assert.equal(partialReset.suites.hands.by_item['hands-02'].paused, true, '残缺历史重放不得解除已有停抽');

      // 5) 双路复标在体检文件损坏时先报错、不动 manifest，修复后可重试成功
      const h1Item = readManifest(eMissingKey.libDir).suites.hands.items.find((i) => i.id === 'hands-01');
      const relabelFile = join(eMissingKey.root, 'relabel-corrupt.json');
      writeFileSync(
        relabelFile,
        JSON.stringify([
          { route: 'video-qc', model: MODEL_QC, sha256: h1Item.sha256, has_defect: true, visible_roots: false },
          { route: 'video-qc-b', model: MODEL_QC_B, sha256: h1Item.sha256, has_defect: true, visible_roots: false },
        ]),
      );
      const manifestBeforeBadRelabel = readFileSync(join(eMissingKey.libDir, 'data', 'exam-manifest.json'), 'utf8');
      const healthBeforeBadRelabel = readFileSync(join(eMissingKey.libDir, 'data', 'canary-health.json'), 'utf8');
      writeFileSync(join(eMissingKey.libDir, 'data', 'canary-health.json'), '{broken');
      assert.throws(() => relabelExam({ suite: 'hands', item: 'hands-01', reviews: relabelFile, env: eMissingKey.env }));
      assert.equal(
        readFileSync(join(eMissingKey.libDir, 'data', 'exam-manifest.json'), 'utf8'),
        manifestBeforeBadRelabel,
        '体检损坏时 relabelExam 不得提前改写 exam-manifest.json',
      );
      // 合法 JSON 但单题条目损坏（如 "damaged"）同样在写清单前报 BAD_CANARY_HEALTH、不动清单
      writeFileSync(
        join(eMissingKey.libDir, 'data', 'canary-health.json'),
        JSON.stringify({ schema: 1, suites: { hands: { items: { 'hands-01': 'damaged' } } } }),
      );
      assert.throws(
        () => relabelExam({ suite: 'hands', item: 'hands-01', reviews: relabelFile, env: eMissingKey.env }),
        (err) => err?.ruleCode === 'BAD_CANARY_HEALTH',
      );
      assert.equal(
        readFileSync(join(eMissingKey.libDir, 'data', 'exam-manifest.json'), 'utf8'),
        manifestBeforeBadRelabel,
        '单题条目损坏时 relabelExam 不得提前改写 exam-manifest.json',
      );
      writeFileSync(join(eMissingKey.libDir, 'data', 'canary-health.json'), healthBeforeBadRelabel);
      const retried = relabelExam({ suite: 'hands', item: 'hands-01', reviews: relabelFile, env: eMissingKey.env });
      assert.equal(retried.status, 'quarantined', '修复体检文件后重试 relabelExam 应成功封存');

      // 6) 体检锁校验锁主存活：存活进程持锁即使 mtime 超 30s 也不得被误判过期盗锁；死进程旧锁可正常回收
      const lockDir = join(eMissingKey.libDir, 'data', '.canary-health.lock');
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live-owner', acquired_at: '2026-12-30T00:00:00.000Z' }));
      const oldDate = new Date(Date.now() - 60_000);
      utimesSync(lockDir, oldDate, oldDate);
      assert.throws(
        () =>
          recordCanaryObservation({
            libDir: eMissingKey.libDir,
            suite: 'hands',
            itemId: 'hands-02',
            sessionId: 'lock-test-s1',
            packId: 'lock-test-p1',
            outcome: 'caught',
            recordedAt: '2026-12-30T11:00:00.000Z',
          }),
        (err) => err?.ruleCode === 'CANARY_HEALTH_LOCKED',
      );
      assert.equal(existsSync(join(lockDir, 'owner.json')), true, '存活锁主的锁目录不得被盗删');
      rmSync(lockDir, { recursive: true, force: true });

      // 死进程 PID 锁可立即回收
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: 99999999, token: 'dead-owner', acquired_at: '2026-12-30T00:00:00.000Z' }));
      const afterDeadLock = recordCanaryObservation({
        libDir: eMissingKey.libDir,
        suite: 'hands',
        itemId: 'hands-02',
        sessionId: 'dead-lock-s1',
        packId: 'dead-lock-p1',
        outcome: 'caught',
        recordedAt: '2026-12-30T11:05:00.000Z',
      });
      assert.equal(afterDeadLock.recorded, true, '已退出进程的死锁应被安全回收');
    } finally {
      eMissingKey.cleanup();
    }
  } finally {
    e.cleanup();
  }
});

test('体检锁：并发回收死主锁不丢观测，空锁目录也能立即恢复', async () => {
  const e = setupVisionEnv('vs-canary-lock-');
  const lock = join(e.libDir, 'data', '.canary-health.lock');
  try {
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 99999999, token: 'dead' }));
    const moduleUrl = new URL('../scripts/lib/exam.mjs', import.meta.url);
    const script = `
      import { recordCanaryObservation } from ${JSON.stringify(moduleUrl.href)};
      const [, libDir, id] = process.argv;
      process.stdout.write('ready');
      await new Promise(resolve => process.stdin.once('data', resolve));
      process.stdin.destroy();
      const result = recordCanaryObservation({
        libDir, suite: 'hands', itemId: 'hands-01', sessionId: id, packId: id,
        outcome: 'missed', reasons: ['CANARY_MISSED'],
      });
      if (!result.recorded) process.exitCode = 1;
    `;
    const ids = Array.from({ length: 24 }, (_, i) => `concurrent-${i}`);
    const run = promisify(execFile);
    // 等所有子进程加载完模块再一起放行，避免先启动的进程独自完成旧锁回收。
    let ready = 0;
    const jobs = ids.map(id => {
      const job = run(process.execPath, ['--input-type=module', '-e', script, e.libDir, id], { timeout: 30000 });
      job.child.stdout.once('data', () => {
        if (++ready === ids.length) {
          for (const { child } of jobs) child.stdin.end('go');
        }
      });
      return job;
    });
    const results = await Promise.allSettled(jobs);
    assert.deepEqual(results.filter(r => r.status === 'rejected').map(r => r.reason.stderr), []);
    const item = readCanaryHealth(e.libDir).suites.hands.items['hands-01'];
    assert.deepEqual(item.observations.map(o => o.session_id).sort(), ids.sort());
    assert.equal(item.status, CANARY_STATUS_PAUSED);
    assert.equal(existsSync(lock), false);

    mkdirSync(lock);
    writeFileSync(join(lock, 'owner-99999999-dead'), '');
    assert.equal(recordCanaryObservation({
      libDir: e.libDir, suite: 'hands', itemId: 'hands-01',
      sessionId: 'after-dead', packId: 'after-dead', outcome: 'caught',
    }).recorded, true);
    assert.equal(existsSync(lock), false);
    mkdirSync(lock);
    assert.equal(recordCanaryObservation({
      libDir: e.libDir, suite: 'hands', itemId: 'hands-01',
      sessionId: 'after-crash', packId: 'after-crash', outcome: 'caught',
    }).recorded, true);
    assert.equal(existsSync(lock), false);
  } finally {
    e.cleanup();
  }
});
