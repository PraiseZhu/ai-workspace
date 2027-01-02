import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

    // 非合法 JSON（仅 BAD_SCHEMA、不含 CANARY_MISSED）不计入对照题漏检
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
    assert.equal(skippedBadJson.skipped_reason, 'not_canary_missed');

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

    // 主控复核封存 hands-04：标为 quarantined，不删题、不改标准答案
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

    // exam relabel 同步停抽状态：先把 hands-01 全量重放触发停抽，再用 relabel 确认在用
    const fullReplay = replayCanaryHealth({ filmDir: e.filmDir, libDir: e.libDir, reset: true });
    assert.ok(fullReplay.suites.hands.by_item['hands-01'].paused, '全量重放包含窗口外第 3 次漏检后 hands-01 应停抽');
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
  } finally {
    e.cleanup();
  }
});
