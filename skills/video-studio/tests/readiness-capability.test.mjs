import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { LEGACY_MIGRATION_MARKER, sha256File } from '../scripts/lib/film.mjs';
import { recordCanaryObservation } from '../scripts/lib/exam.mjs';
import { filmKey, qcKeysDir, writePng } from '../scripts/lib/qc-vision.mjs';
import { CAPABILITY_THRESHOLDS } from '../scripts/lib/readiness.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { readJson, setupVisionEnv, syntheticScene } from './fixtures/vision/make-vision.mjs';

const LIKENESS_SUITE = 'likeness-synth-series';
const MODEL_QC = 'gemini-helium';
const MODEL_QC_B = 'meta/muse-ember-1.1';

function writeJson(filePath, data) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function writeJsonl(filePath, rows) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

function snapshotTree(rootDir) {
  const entries = {};
  if (!existsSync(rootDir)) return entries;
  const walk = (cur) => {
    const list = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of list) {
      const abs = join(cur, item.name);
      const rel = relative(rootDir, abs).replace(/\\/g, '/');
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        entries[`${rel}/`] = 'dir';
        walk(abs);
      } else if (st.isSymbolicLink()) {
        entries[rel] = 'symlink';
      } else {
        entries[rel] = sha256File(abs);
      }
    }
  };
  walk(rootDir);
  return entries;
}

function writeRefImage(filmDir, rel, seed) {
  const abs = join(filmDir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writePng(abs, syntheticScene(seed, { width: 96, height: 96 }));
  return { file: rel, sha256: sha256File(abs), abs };
}

function writeExamAsset(libDir, suite, name, seed) {
  const rel = `assets/exam/${suite}/${name}`;
  const abs = join(libDir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writePng(abs, syntheticScene(seed, { width: 96, height: 96 }));
  return { file: rel, sha256: sha256File(abs), abs };
}

function makeRouteGrade({ status = 'trusted', model, items, tp, total }) {
  const effectiveTotal = typeof total === 'number' ? total : items.length;
  const effectiveTp = typeof tp === 'number' ? tp : effectiveTotal;
  return {
    status,
    model_readback: model,
    pack_id: 'pack-cap-test',
    graded_at: '2027-01-01T00:00:00.000Z',
    valid: true,
    invalid_reasons: [],
    recall: effectiveTotal > 0 ? Number((effectiveTp / effectiveTotal).toFixed(4)) : 1,
    false_positive: 0,
    tp: effectiveTp,
    fn: Math.max(0, effectiveTotal - effectiveTp),
    covered_items: items,
  };
}

function buildCapabilityFixture(
  t,
  {
    likenessDefectCount = 6,
    programTrusted = true,
    motionTrusted = true,
    shotsOverride = null,
  } = {},
) {
  const fx = setupVisionEnv('vs-ready-cap-');
  t.after(fx.cleanup);

  const refE = writeRefImage(fx.filmDir, 'refs/e-indep.png', 11);
  const biblePath = join(fx.filmDir, 'bible.json');
  const bible = readJson(biblePath);
  bible.characters = [
    {
      id: 'E',
      name: '小艾',
      design: '圆眼睛、齐刘海短发',
      refs: [{ file: refE.file, sha256: refE.sha256 }],
    },
    {
      id: 'F',
      name: '大明',
      design: '浓眉方下巴',
      refs: [{ file: refE.file, sha256: refE.sha256 }],
    },
  ];
  writeJson(biblePath, bible);

  const filmPath = join(fx.filmDir, 'film.json');
  const film = readJson(filmPath);
  film.status = 'draft';
  film.video = { ...film.video, approved_model: null };
  film.characters = [
    { id: 'E', name: '小艾', refs: [] },
    { id: 'F', name: '大明', refs: [] },
  ];
  writeJson(filmPath, film);

  const shotsPath = join(fx.filmDir, 'shots.json');
  const shotsDoc = readJson(shotsPath);
  if (shotsOverride) {
    shotsDoc.shots = shotsOverride;
  } else {
    shotsDoc.shots[0].hands_visible = true;
    shotsDoc.shots[0].face_closeup = true;
    shotsDoc.shots[0].camera_move = true;
    shotsDoc.shots[0].characters = ['E'];
    shotsDoc.shots[0].shot_type = 'closeup_hands';
    shotsDoc.shots[1].hands_visible = false;
    shotsDoc.shots[1].face_closeup = false;
    shotsDoc.shots[1].camera_move = false;
    shotsDoc.shots[1].characters = [];
    shotsDoc.shots[1].shot_type = 'wide';
  }
  writeJson(shotsPath, shotsDoc);

  // hands 考卷（trusted，含 2 道对照题）
  const h1 = writeExamAsset(fx.libDir, 'hands', 'hands-01.png', 31);
  const h2 = writeExamAsset(fx.libDir, 'hands', 'hands-02.png', 32);
  const hNeg = writeExamAsset(fx.libDir, 'hands', 'hands-neg.png', 33);

  // likeness 考卷（按 likenessDefectCount 控制是否 < 10 道触发 insufficient_sample）
  const likeDefectItems = Array.from({ length: likenessDefectCount }, (_, idx) => {
    const id = `L${String(idx + 1).padStart(2, '0')}`;
    const asset = writeExamAsset(fx.libDir, LIKENESS_SUITE, `l-pos-${idx + 1}.png`, 50 + idx);
    return {
      id,
      file: asset.file,
      sha256: asset.sha256,
      answer: { has_defect: true },
      source: { type: 'ruling_drift', character: 'E' },
    };
  });
  const likeNegAsset = writeExamAsset(fx.libDir, LIKENESS_SUITE, 'l-neg.png', 90);
  const likeItems = [
    ...likeDefectItems,
    {
      id: 'L_NEG',
      file: likeNegAsset.file,
      sha256: likeNegAsset.sha256,
      answer: { has_defect: false },
      source: { type: 'g0_reference', character: 'E' },
    },
  ];
  const likeIds = likeItems.map((i) => i.id);

  const manifestPath = join(fx.libDir, 'data', 'exam-manifest.json');
  writeJson(manifestPath, {
    schema: 1,
    suites: {
      hands: {
        kind: 'vision',
        defect: 'hands_count',
        required_routes: ['video-qc', 'video-qc-b'],
        items: [
          { id: 'hands-01', file: h1.file, sha256: h1.sha256, answer: { has_defect: true } },
          { id: 'hands-02', file: h2.file, sha256: h2.sha256, answer: { has_defect: true } },
          { id: 'hands-neg', file: hNeg.file, sha256: hNeg.sha256, answer: { has_defect: false } },
        ],
      },
      [LIKENESS_SUITE]: {
        kind: 'vision',
        defect: 'character_drift',
        required_routes: ['video-qc', 'video-qc-b'],
        items: likeItems,
      },
      grain: { kind: 'program', items: [] },
      motion: { kind: 'program', items: [] },
    },
  });

  const likeStatus = likenessDefectCount < 10 ? 'insufficient_sample' : 'trusted';
  const trustPath = join(fx.libDir, 'data', 'trust.json');
  writeJson(trustPath, {
    schema: 1,
    suites: {
      hands: {
        kind: 'vision',
        status: 'trusted',
        by_route: {
          'video-qc': makeRouteGrade({ status: 'trusted', model: MODEL_QC, items: ['hands-01', 'hands-02', 'hands-neg'], tp: 2, total: 2 }),
          'video-qc-b': makeRouteGrade({ status: 'trusted', model: MODEL_QC_B, items: ['hands-01', 'hands-02', 'hands-neg'], tp: 2, total: 2 }),
        },
      },
      [LIKENESS_SUITE]: {
        kind: 'vision',
        status: likeStatus,
        by_route: {
          'video-qc': makeRouteGrade({ status: likeStatus, model: MODEL_QC, items: likeIds, tp: likenessDefectCount, total: likenessDefectCount }),
          'video-qc-b': makeRouteGrade({ status: likeStatus, model: MODEL_QC_B, items: likeIds, tp: likenessDefectCount, total: likenessDefectCount }),
        },
      },
      grain: {
        kind: 'program',
        status: programTrusted ? 'trusted' : 'untrusted',
        tested_at: '2027-01-01T00:00:00.000Z',
      },
      motion: {
        kind: 'program',
        status: motionTrusted ? 'trusted' : 'untrusted',
        tested_at: '2027-01-01T00:00:00.000Z',
      },
    },
  });

  return {
    ...fx,
    filmPath,
    shotsPath,
    manifestPath,
    trustPath,
    filmJsonSha: sha256File(filmPath),
  };
}

test('SC1 合成片上 hands 对照题命中率低于 90%、likeness 考卷样本不足时列出两项风险与待主控处置项；额度不足仍退出 2', (t) => {
  const fx = buildCapabilityFixture(t, { likenessDefectCount: 6 });

  // 通过 exam.mjs 写入 hands-02 对照题 2 会话 3 次漏检 + 2 次命中（命中率 40% < 90%，且自动停抽）
  recordCanaryObservation({
    libDir: fx.libDir,
    suite: 'hands',
    itemId: 'hands-02',
    sessionId: 'sess-a',
    packId: 'p1',
    outcome: 'missed',
    reasons: ['CANARY_MISSED'],
  });
  recordCanaryObservation({
    libDir: fx.libDir,
    suite: 'hands',
    itemId: 'hands-02',
    sessionId: 'sess-a',
    packId: 'p2',
    outcome: 'missed',
    reasons: ['CANARY_MISSED'],
  });
  recordCanaryObservation({
    libDir: fx.libDir,
    suite: 'hands',
    itemId: 'hands-02',
    sessionId: 'sess-b',
    packId: 'p3',
    outcome: 'missed',
    reasons: ['CANARY_MISSED'],
  });
  recordCanaryObservation({
    libDir: fx.libDir,
    suite: 'hands',
    itemId: 'hands-02',
    sessionId: 'sess-c',
    packId: 'p4',
    outcome: 'caught',
  });
  recordCanaryObservation({
    libDir: fx.libDir,
    suite: 'hands',
    itemId: 'hands-02',
    sessionId: 'sess-d',
    packId: 'p5',
    outcome: 'caught',
  });

  // 1) 额度未超时：ready --gate g0 --json 列出两项风险与待主控处置项，且不阻拦签开拍
  const res = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);

  assert.equal(out.blocks_g0, false);
  assert.equal(out.capability_ready, false, '有风险时绝不能把报告当成能力已就绪');
  assert.equal(out.status, 'ready_with_risks');
  assert.deepEqual(out.capability.thresholds, CAPABILITY_THRESHOLDS);

  // hands 对照题命中率低
  assert.equal(out.capability.categories.hands.ok, false);
  assert.equal(out.capability.categories.hands.canary.hit_rate, 0.4);
  assert.equal(out.capability.categories.hands.canary.low_hit_items.length, 1);
  assert.equal(out.capability.categories.hands.canary.low_hit_items[0].id, 'hands-02');
  assert.equal(out.capability.categories.hands.canary.low_hit_items[0].paused, true);

  const handsRisk = out.risks.find((r) => r.category === 'hands' && r.code === 'CANARY_HIT_RATE_LOW');
  assert.ok(handsRisk, 'risks 须列出 hands 对照题命中率低于 90%');
  assert.deepEqual(handsRisk.affected_shot_types, ['hands_visible']);

  const handsDisp = out.pending_dispositions.find((d) => d.category === 'hands' && d.code === 'CANARY_HIT_RATE_LOW');
  assert.ok(handsDisp, 'pending_dispositions 须列出 hands 待主控处置项');
  assert.deepEqual(handsDisp.pause_shot_types, ['hands_visible']);

  // likeness 样本不足 + 95% 置信区间
  assert.equal(out.capability.categories.likeness.ok, false);
  assert.equal(out.capability.categories.likeness.exam_status, 'insufficient_sample');
  assert.equal(out.capability.categories.likeness.defect_items, 6);
  assert.equal(out.capability.categories.likeness.min_defect_items, 10);
  assert.ok(out.capability.categories.likeness.recall_ci, 'likeness 样本不足须附 95% 置信区间');
  assert.equal(out.capability.categories.likeness.recall_ci.total, 6);
  assert.equal(out.checks.exams.insufficient_sample_suites.length, 1);

  const likeRisk = out.risks.find((r) => r.category === 'likeness' && r.code === 'EXAM_INSUFFICIENT_SAMPLE');
  assert.ok(likeRisk, 'risks 须列出 likeness 考卷样本不足');
  assert.deepEqual(likeRisk.affected_shot_types, ['face_closeup']);
  assert.equal(likeRisk.metrics.defect_items, 6);
  assert.ok(likeRisk.metrics.recall_ci);

  const likeDisp = out.pending_dispositions.find((d) => d.category === 'likeness' && d.code === 'EXAM_INSUFFICIENT_SAMPLE');
  assert.ok(likeDisp, 'pending_dispositions 须列出 likeness 待主控处置项');
  assert.deepEqual(likeDisp.pause_shot_types, ['face_closeup']);

  // 2) 同一合成片开拍前额度超限（61 > 60）：仍硬停退出 2，绝不放行
  const receipts = Array.from({ length: 61 }, (_, idx) => ({
    task_id: `pre-task-${idx + 1}`,
    kind: 'image',
    recorded_at: '2027-01-01T00:00:00.000Z',
  }));
  writeJsonl(join(fx.filmDir, 'v1', 'receipts.jsonl'), receipts);

  const overRes = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(overRes.status, 2, overRes.stdout + overRes.stderr);
  const overOut = JSON.parse(overRes.stdout);
  assert.equal(overOut.ok, false);
  assert.equal(overOut.blocks_g0, true);
  assert.equal(overOut.status, 'blocked');
  assert.equal(overOut.checks.pre_budget.ok, false);
  assert.equal(overOut.checks.pre_budget.code, 'PRE_BUDGET_EXCEEDED');
  // 即使额度阻断，能力风险仍同步完整列出
  assert.ok(overOut.risks.some((r) => r.category === 'hands' && r.code === 'CANARY_HIT_RATE_LOW'));
  assert.ok(overOut.risks.some((r) => r.category === 'likeness' && r.code === 'EXAM_INSUFFICIENT_SAMPLE'));
});

test('SC2 除额度外只有能力块不达标时退出码为 0 不拦开拍，报告写明哪类镜头先停，片子与资料库逐文件 SHA-256 不变', (t) => {
  const fx = buildCapabilityFixture(t, { likenessDefectCount: 6 });

  // 准备：通过内存只读重放（不写 canary-health.json）在片内 vision-records.jsonl 构造 hands 有效率 80%（4/5）+ 对照题命中率 60%（3/5）
  const packDirKeyRoot = join(qcKeysDir(fx.libDir), filmKey(fx.filmDir), 'S06', 'v1');
  const visionRows = [];
  for (let i = 1; i <= 5; i += 1) {
    const packId = `pack-h-${i}`;
    writeJson(join(packDirKeyRoot, packId, 'key.json'), {
      schema: 1,
      pack_id: packId,
      shot: 'S06',
      attempt: 1,
      kind: 'keyframe',
      canary: { suite: 'hands', exam_item: 'hands-02' },
    });
    const missed = i <= 2;
    visionRows.push({
      seq: i,
      route: 'video-qc-b',
      model_readback: MODEL_QC_B,
      verifier_session: `sess-${i}`,
      pack_id: packId,
      valid: i !== 1,
      reasons: missed ? ['CANARY_MISSED'] : [],
      canary: missed ? 'missed' : 'caught',
      recorded_at: `2027-01-01T00:0${i}:00.000Z`,
    });
  }
  writeJsonl(join(fx.filmDir, 'qc', 'S06', 'v1', 'vision-records.jsonl'), visionRows);

  // 快照片子目录与资料库目录逐文件 SHA-256
  const filmBefore = snapshotTree(fx.filmDir);
  const libBefore = snapshotTree(fx.libDir);

  const jsonRes = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(jsonRes.status, 0, jsonRes.stdout + jsonRes.stderr);
  const out = JSON.parse(jsonRes.stdout);

  assert.equal(out.exit_code, 0);
  assert.equal(out.blocks_g0, false);
  assert.equal(out.capability_ready, false);
  assert.equal(out.status, 'ready_with_risks');

  // 确认 hands 有效率（4/5=0.8 < 0.9）与只读重放的对照题命中率（3/5=0.6 < 0.9）都被报出
  assert.equal(out.capability.categories.hands.trial_packs, 5);
  assert.equal(out.capability.categories.hands.valid_packs, 4);
  assert.equal(out.capability.categories.hands.valid_rate, 0.8);
  assert.equal(out.capability.categories.hands.canary.hit_rate, 0.6);
  assert.ok(out.risks.some((r) => r.category === 'hands' && r.code === 'TRIAL_VALID_RATE_LOW'));
  assert.ok(out.risks.some((r) => r.category === 'hands' && r.code === 'CANARY_HIT_RATE_LOW'));
  assert.ok(out.risks.some((r) => r.category === 'likeness' && r.code === 'EXAM_INSUFFICIENT_SAMPLE'));

  // 报告明确写明哪类镜头先停
  assert.ok(out.paused_shot_types.includes('hands_visible'));
  assert.ok(out.paused_shot_types.includes('face_closeup'));

  // 人类可读输出同样退出 0 且显式标注「不阻拦签开拍」「能力未就绪」「建议先停」
  const humanRes = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0'], fx.env);
  assert.equal(humanRes.status, 0, humanRes.stdout + humanRes.stderr);
  assert.match(humanRes.stdout, /不阻拦签开拍/);
  assert.match(humanRes.stdout, /能力未就绪/);
  assert.match(humanRes.stdout, /建议先停/);
  assert.match(humanRes.stdout, /hands_visible/);
  assert.match(humanRes.stdout, /face_closeup/);

  // 跑完后片子目录和资料库逐文件 SHA-256 必须完全不变（包括绝不创建 canary-health.json）
  assert.deepEqual(snapshotTree(fx.filmDir), filmBefore, '片子目录逐文件 SHA-256 必须不变');
  assert.deepEqual(snapshotTree(fx.libDir), libBefore, '资料库逐文件 SHA-256 必须不变');
  assert.equal(existsSync(join(fx.libDir, 'data', 'canary-health.json')), false, 'ready 不得写出 canary-health.json');
});

test('SC3 代表性样片清单与 vs.mjs plan 对同一片选出的样本镜头及高风险镜头类型完全一致', (t) => {
  const diverseShots = [
    {
      id: 'S01',
      shot_type: 'wide_establishing',
      duration_sec: 4,
      mode: 'A',
      hands_visible: false,
      face_closeup: false,
      camera_move: false,
      characters: [],
    },
    {
      id: 'S02',
      shot_type: 'multi_dialogue',
      duration_sec: 10,
      mode: 'A',
      hands_visible: true,
      face_closeup: true,
      camera_move: true,
      characters: ['E', 'F'],
    },
    {
      id: 'S03',
      shot_type: 'hands_prop',
      duration_sec: 6,
      mode: 'A',
      hands_visible: true,
      face_closeup: false,
      camera_move: true,
      characters: ['E'],
    },
    {
      id: 'S04',
      shot_type: 'portrait_closeup',
      duration_sec: 9,
      mode: 'A',
      hands_visible: false,
      face_closeup: true,
      camera_move: true,
      characters: ['E'],
    },
    {
      id: 'S05',
      shot_type: 'vehicle_transition',
      duration_sec: 5,
      mode: 'C',
      hands_visible: false,
      face_closeup: false,
      camera_move: false,
      characters: [],
    },
  ];
  const fx = buildCapabilityFixture(t, { likenessDefectCount: 10, shotsOverride: diverseShots });

  const planRes = runVs(['plan', '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(planRes.status, 0, planRes.stdout + planRes.stderr);
  const planOut = JSON.parse(planRes.stdout);

  const readyRes = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(readyRes.status, 0, readyRes.stdout + readyRes.stderr);
  const readyOut = JSON.parse(readyRes.stdout);

  const planById = new Map(planOut.shots.map((s) => [s.id, s]));
  const expectedTypes = [];
  for (const id of planOut.sample_shots) {
    const tName = planById.get(id)?.shot_type || '';
    if (tName && !expectedTypes.includes(tName)) expectedTypes.push(tName);
  }

  assert.deepEqual(readyOut.representative_samples.sample_shots, planOut.sample_shots);
  assert.deepEqual(readyOut.representative_samples.high_risk_shot_types, expectedTypes);
  assert.equal(readyOut.representative_samples.items.length, planOut.sample_shots.length);
  for (const item of readyOut.representative_samples.items) {
    const pShot = planById.get(item.shot_id);
    assert.ok(pShot);
    assert.equal(item.shot_type, pShot.shot_type);
    assert.equal(item.risk_score, pShot.risk_score);
    assert.deepEqual(item.risk_breakdown, pShot.risk_breakdown);
    assert.equal(item.recommended_mode, pShot.recommended_mode);
  }
});

test('正对照：能力试答（≥5包且≥90%）、对照题（≥90%）、代表性样片与签批承接全部达标时 capability_ready=true 且 status=ready', (t) => {
  const fx = buildCapabilityFixture(t, { likenessDefectCount: 10, programTrusted: true, motionTrusted: true });

  // 1) 为四类验片提供各 5 包全有效试答，hands 与 likeness 对照题 100% 命中
  const trialsPath = join(fx.root, 'trials.jsonl');
  const trialRows = [];
  for (let i = 1; i <= 5; i += 1) {
    trialRows.push({
      category: 'hands',
      route: 'video-qc-b',
      pack_id: `th-${i}`,
      valid: true,
      canary: 'caught',
      canary_item: 'hands-01',
      model_readback: MODEL_QC_B,
    });
    trialRows.push({
      category: 'likeness',
      route: 'video-qc-b',
      pack_id: `tl-${i}`,
      valid: true,
      canary: 'caught',
      canary_item: 'L01',
      model_readback: MODEL_QC_B,
    });
    trialRows.push({ category: 'motion', route: 'program', pack_id: `tm-${i}`, valid: true });
    trialRows.push({ category: 'program', route: 'program', pack_id: `tp-${i}`, valid: true });
  }
  writeJsonl(trialsPath, trialRows);

  // 2) 为所有样本镜头（S06、S07）写入通过的 keyframe 与 video report.json
  const planOut = JSON.parse(runVs(['plan', '--film', fx.filmDir, '--json'], fx.env).stdout);
  for (const shotId of planOut.sample_shots) {
    writeJson(join(fx.filmDir, 'qc', shotId, 'v1', 'report.json'), { kind: 'keyframe', verdict: 'pass' });
    writeJson(join(fx.filmDir, 'qc', shotId, 'v2', 'report.json'), { kind: 'video', verdict: 'pass' });
  }

  // 3) 写入与当前 film.json 指纹一致的签批承接演练通过报告
  const carryoverPath = join(fx.root, 'carryover.json');
  writeJson(carryoverPath, {
    schema: 1,
    film_json_sha256: fx.filmJsonSha,
    drills: {
      adopt_character_ref: { status: 'passed', g0_verified: true, egress_verified: true, detail: '快照补登参考图后 g0/egress 验签通过' },
      single_shot_upgrade: { status: 'passed', g0_verified: true, egress_verified: true, detail: '快照单镜升版后 g0/egress 验签通过' },
    },
  });

  const filmBefore = snapshotTree(fx.filmDir);
  const libBefore = snapshotTree(fx.libDir);

  const res = runVs(
    ['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', trialsPath, '--carryover-report', carryoverPath, '--json'],
    fx.env,
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);

  assert.equal(out.ok, true);
  assert.equal(out.blocks_g0, false);
  assert.equal(out.capability_ready, true);
  assert.equal(out.status, 'ready');
  assert.equal(out.capability.ok, true);
  assert.equal(out.representative_samples.ok, true);
  assert.equal(out.approval_carryover.ok, true);
  assert.deepEqual(out.risks, []);
  assert.deepEqual(out.pending_dispositions, []);
  assert.deepEqual(out.paused_shot_types, []);
  assert.deepEqual(snapshotTree(fx.filmDir), filmBefore);
  assert.deepEqual(snapshotTree(fx.libDir), libBefore);
});

test('边界与反例：签批承接报告过期/失败报风险不拦开拍；损坏或缺失的显式报告/试答文件与非法参数退出 1', (t) => {
  const fx = buildCapabilityFixture(t, { likenessDefectCount: 10 });

  // 1) 签批承接报告指纹过期 → APPROVAL_CARRYOVER_STALE，不拦开拍（退出 0），capability_ready=false
  const stalePath = join(fx.root, 'carryover-stale.json');
  writeJson(stalePath, {
    schema: 1,
    film_json_sha256: '0'.repeat(64),
    drills: {
      adopt_character_ref: { status: 'passed', g0_verified: true, egress_verified: true },
      single_shot_upgrade: { status: 'passed', g0_verified: true, egress_verified: true },
    },
  });
  const staleRes = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--carryover-report', stalePath, '--json'], fx.env);
  assert.equal(staleRes.status, 0, staleRes.stdout + staleRes.stderr);
  const staleOut = JSON.parse(staleRes.stdout);
  assert.equal(staleOut.approval_carryover.ok, false);
  assert.equal(staleOut.approval_carryover.stale, true);
  assert.equal(staleOut.capability_ready, false);
  assert.ok(staleOut.risks.some((r) => r.code === 'APPROVAL_CARRYOVER_STALE'));

  // 2) 演练报告里 g0_verified=false 即使写 status=passed 也判失败（APPROVAL_CARRYOVER_FAILED）
  const badDrillPath = join(fx.root, 'carryover-fail.json');
  writeJson(badDrillPath, {
    schema: 1,
    film_json_sha256: fx.filmJsonSha,
    drills: {
      adopt_character_ref: { status: 'passed', g0_verified: false, egress_verified: true },
      single_shot_upgrade: { status: 'passed', g0_verified: true, egress_verified: true },
    },
  });
  const failDrillRes = runVs(
    ['ready', '--film', fx.filmDir, '--gate', 'g0', '--carryover-report', badDrillPath, '--json'],
    fx.env,
  );
  assert.equal(failDrillRes.status, 0, failDrillRes.stdout + failDrillRes.stderr);
  const failDrillOut = JSON.parse(failDrillRes.stdout);
  assert.equal(failDrillOut.approval_carryover.ok, false);
  assert.equal(failDrillOut.approval_carryover.drills.adopt_character_ref.status, 'failed');
  assert.ok(failDrillOut.risks.some((r) => r.code === 'APPROVAL_CARRYOVER_FAILED'));

  // 3) 显式 --trials 缺失 / 损坏 / 符号链接 → 均退出 1，绝不静默跳过
  assert.equal(runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', join(fx.root, 'no-trials.jsonl')], fx.env).status, 1);
  const corruptTrials = join(fx.root, 'corrupt-trials.jsonl');
  writeFileSync(corruptTrials, '{"category":"hands","valid":"not-bool"}\n', 'utf8');
  assert.equal(runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', corruptTrials], fx.env).status, 1);
  const symlinkTrials = join(fx.root, 'symlink-trials.jsonl');
  symlinkSync(stalePath, symlinkTrials);
  assert.equal(runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', symlinkTrials], fx.env).status, 1);

  // 4) 显式 --carryover-report 缺失 / 损坏 / 未知参数 → 退出 1
  assert.equal(runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--carryover-report', join(fx.root, 'no-co.json')], fx.env).status, 1);
  const corruptCo = join(fx.root, 'corrupt-co.json');
  writeFileSync(corruptCo, '{bad json', 'utf8');
  assert.equal(runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--carryover-report', corruptCo], fx.env).status, 1);
  assert.equal(runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--unknown-flag', '1'], fx.env).status, 1);
});

test('隔离 SC2 + 新片仅 face_closeup 触发 hands：样片与签批承接均达标、仅能力块不达标时不拦开拍且停拍类型无自相矛盾', (t) => {
  const closeupOnlyShots = [
    {
      id: 'S01',
      shot_type: 'portrait_closeup',
      duration_sec: 5,
      mode: 'A',
      hands_visible: false,
      face_closeup: true,
      camera_move: false,
      characters: ['E'],
    },
    {
      id: 'S02',
      shot_type: 'wide_bg',
      duration_sec: 4,
      mode: 'A',
      hands_visible: false,
      face_closeup: false,
      camera_move: false,
      characters: [],
    },
  ];
  const fx = buildCapabilityFixture(t, { likenessDefectCount: 10, shotsOverride: closeupOnlyShots });

  // 样片全部跑通 + 签批承接报告带有效指纹且全部通过
  const planOut = JSON.parse(runVs(['plan', '--film', fx.filmDir, '--json'], fx.env).stdout);
  for (const shotId of planOut.sample_shots) {
    writeJson(join(fx.filmDir, 'qc', shotId, 'v1', 'report.json'), { kind: 'keyframe', verdict: 'pass' });
    writeJson(join(fx.filmDir, 'qc', shotId, 'v2', 'report.json'), { kind: 'video', verdict: 'pass' });
  }
  const carryoverPath = join(fx.root, 'carryover-ok.json');
  writeJson(carryoverPath, {
    schema: 1,
    film_json_sha256: fx.filmJsonSha,
    drills: {
      adopt_character_ref: { status: 'passed', g0_verified: true, egress_verified: true },
      single_shot_upgrade: { status: 'passed', g0_verified: true, egress_verified: true },
    },
  });

  // 仅 hands 对照题命中率 60%（3/5）不达标，likeness 与 program 均达标
  const trialsPath = join(fx.root, 'trials-only-cap-fail.jsonl');
  const rows = [];
  for (let i = 1; i <= 5; i += 1) {
    rows.push({
      category: 'hands',
      route: 'video-qc-b',
      pack_id: `h-${i}`,
      valid: true,
      canary: i <= 3 ? 'caught' : 'missed',
      canary_item: 'hands-01',
      model_readback: MODEL_QC_B,
    });
    rows.push({
      category: 'likeness',
      route: 'video-qc-b',
      pack_id: `l-${i}`,
      valid: true,
      canary: 'caught',
      canary_item: 'L01',
      model_readback: MODEL_QC_B,
    });
    rows.push({ category: 'program', route: 'program', pack_id: `p-${i}`, valid: true });
  }
  writeJsonl(trialsPath, rows);

  const filmBefore = snapshotTree(fx.filmDir);
  const libBefore = snapshotTree(fx.libDir);

  const res = runVs(
    ['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', trialsPath, '--carryover-report', carryoverPath, '--json'],
    fx.env,
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);

  assert.equal(out.exit_code, 0);
  assert.equal(out.blocks_g0, false);
  assert.equal(out.capability_ready, false);
  assert.equal(out.status, 'ready_with_risks');
  assert.equal(out.representative_samples.ok, true);
  assert.equal(out.approval_carryover.ok, true);
  assert.equal(out.capability.ok, false);
  assert.equal(out.capability.categories.hands.ok, false);
  assert.deepEqual(out.capability.categories.hands.affected_shot_types, ['face_closeup']);
  assert.deepEqual(out.paused_shot_types, ['face_closeup']);

  const handsDisp = out.pending_dispositions.find((d) => d.category === 'hands' && d.code === 'CANARY_HIT_RATE_LOW');
  assert.ok(handsDisp);
  assert.deepEqual(handsDisp.pause_shot_types, ['face_closeup']);
  assert.match(handsDisp.recommended_action, /人物脸部特写镜头/);
  assert.doesNotMatch(handsDisp.recommended_action, /含手部镜头/);

  assert.deepEqual(snapshotTree(fx.filmDir), filmBefore);
  assert.deepEqual(snapshotTree(fx.libDir), libBefore);
});

test('能力防穿透回归：错路由试答被忽略、重复 pack_id 去重、缺对照题观测报 CANARY_EVIDENCE_MISSING、关键帧 program.json 不冒充 motion、缺指纹签批承接报 UNBOUND', (t) => {
  const fx = buildCapabilityFixture(t, { likenessDefectCount: 10, programTrusted: true, motionTrusted: true });

  // 1) 为所有样本镜头写入通过报告，但把 5 个关键帧 program.json 放到 camera_move=true 的 S06 下，验证不冒充 motion
  const planOut = JSON.parse(runVs(['plan', '--film', fx.filmDir, '--json'], fx.env).stdout);
  for (const shotId of planOut.sample_shots) {
    writeJson(join(fx.filmDir, 'qc', shotId, 'v1', 'report.json'), { kind: 'keyframe', verdict: 'pass' });
    writeJson(join(fx.filmDir, 'qc', shotId, 'v2', 'report.json'), { kind: 'video', verdict: 'pass' });
  }
  for (let v = 1; v <= 5; v += 1) {
    writeJson(join(fx.filmDir, 'qc', 'S06', `v${v}`, 'program.json'), {
      kind: 'keyframe',
      verdict: 'pass',
      checks: { grain: { ok: true } },
    });
  }

  // 2) 错路由（video-qc）5 包 + 正确路由重复 pack_id 5 次（去重后仅 1 包）+ likeness 5 个去重包但无对照题观测
  const trialsPath = join(fx.root, 'trials-bypass-attempt.jsonl');
  const rows = [];
  for (let i = 1; i <= 5; i += 1) {
    // 非新片路由 video-qc 的试答与对照题必须被忽略
    rows.push({
      category: 'hands',
      route: 'video-qc',
      pack_id: `wrong-route-${i}`,
      valid: true,
      canary: 'caught',
      canary_item: 'hands-01',
      model_readback: MODEL_QC,
    });
    // 正确路由但全部复用同一个 pack_id，去重后只算 1 包
    rows.push({
      category: 'hands',
      route: 'video-qc-b',
      pack_id: 'dup-pack-only-one',
      valid: true,
      canary: 'caught',
      canary_item: 'hands-01',
      model_readback: MODEL_QC_B,
    });
    // likeness 5 个不同 pack_id 全部有效，但刻意不给任何对照题观测 → 必须报 CANARY_EVIDENCE_MISSING
    rows.push({
      category: 'likeness',
      route: 'video-qc-b',
      pack_id: `lk-no-canary-${i}`,
      valid: true,
      model_readback: MODEL_QC_B,
    });
  }
  writeJsonl(trialsPath, rows);

  // 3) 签批承接报告省略 film_json_sha256 → 必须报 APPROVAL_CARRYOVER_UNBOUND
  const unboundPath = join(fx.root, 'carryover-unbound.json');
  writeJson(unboundPath, {
    schema: 1,
    drills: {
      adopt_character_ref: { status: 'passed', g0_verified: true, egress_verified: true },
      single_shot_upgrade: { status: 'passed', g0_verified: true, egress_verified: true },
    },
  });

  const res = runVs(
    ['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', trialsPath, '--carryover-report', unboundPath, '--json'],
    fx.env,
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);

  assert.equal(out.capability_ready, false);
  assert.equal(out.status, 'ready_with_risks');

  // hands：5 个错路由被忽略，5 个重复 pack_id 去重后只算 1 包
  assert.equal(out.capability.categories.hands.trial_packs, 1);
  assert.ok(out.risks.some((r) => r.category === 'hands' && r.code === 'TRIAL_PACKS_INSUFFICIENT'));
  const handsShort = out.risks.find((r) => r.category === 'hands' && r.code === 'TRIAL_PACKS_INSUFFICIENT');
  assert.equal(handsShort.metrics.off_route_packs_ignored, 5);
  assert.equal(handsShort.metrics.duplicate_packs_skipped, 4);

  // likeness：试答 5 包够数，但缺少对照题观测 → CANARY_EVIDENCE_MISSING，不能算 ready
  assert.equal(out.capability.categories.likeness.trial_packs, 5);
  assert.equal(out.capability.categories.likeness.canary.hit_rate, null);
  assert.equal(out.capability.categories.likeness.ok, false);
  assert.ok(out.risks.some((r) => r.category === 'likeness' && r.code === 'CANARY_EVIDENCE_MISSING'));

  // program 拿到 5 个关键帧 program.json，motion 仍是 0 包
  assert.equal(out.capability.categories.program.trial_packs, 5);
  assert.equal(out.capability.categories.motion.trial_packs, 0);
  assert.ok(out.risks.some((r) => r.category === 'motion' && r.code === 'TRIAL_PACKS_INSUFFICIENT'));

  // approval_carryover 缺指纹绑定 → APPROVAL_CARRYOVER_UNBOUND
  assert.equal(out.approval_carryover.ok, false);
  assert.equal(out.approval_carryover.status, 'unbound');
  assert.equal(out.approval_carryover.fingerprint_bound, false);
  assert.ok(out.risks.some((r) => r.code === 'APPROVAL_CARRYOVER_UNBOUND'));
});

test('硬停保底回归：pre_budget 超限时即使片内自动发现的能力/签批文件损坏仍保留退出码 2 与 PRE_BUDGET_EXCEEDED；无硬停时损坏文件退出 1', (t) => {
  const fx = buildCapabilityFixture(t, { likenessDefectCount: 10 });

  // 写入损坏的自动发现片内试答与签批承接文件
  writeFileSync(join(fx.filmDir, 'qc', 'readiness-trials.jsonl'), '{corrupt json line\n', 'utf8');
  mkdirSync(join(fx.filmDir, 'review', 'evidence'), { recursive: true });
  writeFileSync(join(fx.filmDir, 'review', 'evidence', 'approval-carryover.json'), '{bad carryover', 'utf8');

  // 无管线阻断时，自动发现的损坏文件必须退出 1（fail-closed）
  const noBlockRes = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(noBlockRes.status, 1);

  // 追加 61 条回执触发 PRE_BUDGET_EXCEEDED 后，必须保留退出码 2 并报告 PRE_BUDGET_EXCEEDED 与诊断读取错误
  const receipts = [];
  for (let i = 1; i <= 61; i += 1) {
    receipts.push({
      task_id: `pre-budget-corrupt-${i}`,
      shot_id: 'S06',
      kind: 'keyframe',
      channel: 'mivo',
      submitted_at: '2027-01-01T00:00:00.000Z',
    });
  }
  writeJsonl(join(fx.filmDir, 'v1', 'receipts.jsonl'), receipts);

  const overRes = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(overRes.status, 2, overRes.stdout + overRes.stderr);
  const out = JSON.parse(overRes.stdout);
  assert.equal(out.exit_code, 2);
  assert.equal(out.blocks_g0, true);
  assert.equal(out.checks.pre_budget.ok, false);
  assert.equal(out.checks.pre_budget.code, 'PRE_BUDGET_EXCEEDED');
  assert.ok(out.issues.some((i) => i.category === 'pre_budget' && i.code === 'PRE_BUDGET_EXCEEDED'));
  assert.ok(out.risks.some((r) => r.code === 'CAPABILITY_READ_ERROR'));
  assert.ok(out.risks.some((r) => r.code === 'APPROVAL_CARRYOVER_READ_ERROR'));
});

test('跨来源防穿透回归：资料库与片内 vision-records 错路由对照题不计命中、跨来源重复 pack 不重复计数、双路单席有效率不足准确指出失败路由', (t) => {
  // 1) 新片（仅 video-qc-b）仅有非必需路由 video-qc 的对照题命中（分别来自 canary-health.json 与片内 vision-records.jsonl）
  //    两种路径都必须忽略错路由观测、报 CANARY_EVIDENCE_MISSING 且 capability_ready=false
  for (const sourceKind of ['canary_health', 'vision_records']) {
    const fx = buildCapabilityFixture(t, { likenessDefectCount: 10, programTrusted: true, motionTrusted: true });
    const planOut = JSON.parse(runVs(['plan', '--film', fx.filmDir, '--json'], fx.env).stdout);
    for (const shotId of planOut.sample_shots) {
      writeJson(join(fx.filmDir, 'qc', shotId, 'v1', 'report.json'), { kind: 'keyframe', verdict: 'pass' });
      writeJson(join(fx.filmDir, 'qc', shotId, 'v2', 'report.json'), { kind: 'video', verdict: 'pass' });
    }
    const carryoverPath = join(fx.root, 'carryover-ok.json');
    writeJson(carryoverPath, {
      schema: 1,
      film_json_sha256: fx.filmJsonSha,
      drills: {
        adopt_character_ref: { status: 'passed', g0_verified: true, egress_verified: true },
        single_shot_upgrade: { status: 'passed', g0_verified: true, egress_verified: true },
      },
    });
    const trialsPath = join(fx.root, 'trials-no-hands-canary.jsonl');
    const rows = [];
    for (let i = 1; i <= 5; i += 1) {
      rows.push({ category: 'hands', route: 'video-qc-b', pack_id: `hb-${i}`, valid: true, model_readback: MODEL_QC_B });
      rows.push({
        category: 'likeness',
        route: 'video-qc-b',
        pack_id: `lb-${i}`,
        valid: true,
        canary: 'caught',
        canary_item: 'L01',
        model_readback: MODEL_QC_B,
      });
      rows.push({ category: 'motion', route: 'program', pack_id: `mb-${i}`, valid: true });
      rows.push({ category: 'program', route: 'program', pack_id: `pb-${i}`, valid: true });
    }
    writeJsonl(trialsPath, rows);

    if (sourceKind === 'canary_health') {
      recordCanaryObservation({
        libDir: fx.libDir,
        suite: 'hands',
        itemId: 'hands-01',
        sessionId: 'sess-wrong-route',
        packId: 'wrong-health-p1',
        route: 'video-qc',
        outcome: 'caught',
      });
    } else {
      const packId = 'wrong-replay-p1';
      writeJson(join(qcKeysDir(fx.libDir), filmKey(fx.filmDir), 'S06', 'v1', packId, 'key.json'), {
        schema: 1,
        pack_id: packId,
        shot: 'S06',
        attempt: 1,
        kind: 'keyframe',
        canary: { suite: 'hands', exam_item: 'hands-01' },
      });
      writeJsonl(join(fx.filmDir, 'qc', 'S06', 'v1', 'vision-records.jsonl'), [
        {
          seq: 1,
          route: 'video-qc',
          verifier_session: 'sess-wrong-replay',
          pack_id: packId,
          valid: true,
          reasons: [],
          canary: 'caught',
          recorded_at: '2027-01-01T00:01:00.000Z',
        },
      ]);
    }

    const res = runVs(
      ['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', trialsPath, '--carryover-report', carryoverPath, '--json'],
      fx.env,
    );
    assert.equal(res.status, 0, `${sourceKind}: ${res.stdout}${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.capability_ready, false, `${sourceKind}: 错路由对照题不得让 capability_ready=true`);
    assert.equal(out.capability.categories.hands.canary.total_shown, 0, `${sourceKind}: total_shown 应为 0`);
    assert.equal(out.capability.categories.hands.canary.hit_rate, null, `${sourceKind}: hit_rate 应为 null`);
    assert.equal(out.capability.categories.hands.canary.off_route_ignored, 1, `${sourceKind}: 应记 1 条错路由忽略`);
    assert.ok(
      out.risks.some((r) => r.category === 'hands' && r.code === 'CANARY_EVIDENCE_MISSING'),
      `${sourceKind}: 应报 CANARY_EVIDENCE_MISSING`,
    );
  }

  // 2) 跨来源重复计数防穿透：9 个唯一 hands 包命中 8 个（88.89%），其中 1 个已命中包同时存在于
  //    canary-health.json 与片内 vision-records.jsonl，去重后仍为 8/9=88.89%（CANARY_HIT_RATE_LOW）
  {
    const fx = buildCapabilityFixture(t, { likenessDefectCount: 10, programTrusted: true, motionTrusted: true });
    const planOut = JSON.parse(runVs(['plan', '--film', fx.filmDir, '--json'], fx.env).stdout);
    for (const shotId of planOut.sample_shots) {
      writeJson(join(fx.filmDir, 'qc', shotId, 'v1', 'report.json'), { kind: 'keyframe', verdict: 'pass' });
      writeJson(join(fx.filmDir, 'qc', shotId, 'v2', 'report.json'), { kind: 'video', verdict: 'pass' });
    }
    const carryoverPath = join(fx.root, 'carryover-dup.json');
    writeJson(carryoverPath, {
      schema: 1,
      film_json_sha256: fx.filmJsonSha,
      drills: {
        adopt_character_ref: { status: 'passed', g0_verified: true, egress_verified: true },
        single_shot_upgrade: { status: 'passed', g0_verified: true, egress_verified: true },
      },
    });
    const trialsPath = join(fx.root, 'trials-9-packs.jsonl');
    const rows = [];
    for (let i = 1; i <= 9; i += 1) {
      rows.push({
        category: 'hands',
        route: 'video-qc-b',
        pack_id: `hp-${i}`,
        valid: true,
        canary: i <= 8 ? 'caught' : 'missed',
        canary_item: 'hands-01',
        model_readback: MODEL_QC_B,
      });
    }
    for (let i = 1; i <= 5; i += 1) {
      rows.push({
        category: 'likeness',
        route: 'video-qc-b',
        pack_id: `lp-${i}`,
        valid: true,
        canary: 'caught',
        canary_item: 'L01',
        model_readback: MODEL_QC_B,
      });
      rows.push({ category: 'motion', route: 'program', pack_id: `mp-${i}`, valid: true });
      rows.push({ category: 'program', route: 'program', pack_id: `pp-${i}`, valid: true });
    }
    writeJsonl(trialsPath, rows);

    // 同一个已命中包 hp-1 同时写入资料库 canary-health.json 与片内 vision-records.jsonl
    recordCanaryObservation({
      libDir: fx.libDir,
      suite: 'hands',
      itemId: 'hands-01',
      sessionId: 'sess-overlap-1',
      packId: 'hp-1',
      route: 'video-qc-b',
      outcome: 'caught',
    });
    writeJson(join(qcKeysDir(fx.libDir), filmKey(fx.filmDir), 'S06', 'v1', 'hp-1', 'key.json'), {
      schema: 1,
      pack_id: 'hp-1',
      shot: 'S06',
      attempt: 1,
      kind: 'keyframe',
      canary: { suite: 'hands', exam_item: 'hands-01' },
    });
    writeJsonl(join(fx.filmDir, 'qc', 'S06', 'v1', 'vision-records.jsonl'), [
      {
        seq: 1,
        route: 'video-qc-b',
        verifier_session: 'sess-overlap-1',
        pack_id: 'hp-1',
        valid: true,
        reasons: [],
        canary: 'caught',
        recorded_at: '2027-01-01T00:01:00.000Z',
      },
    ]);

    const res = runVs(
      ['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', trialsPath, '--carryover-report', carryoverPath, '--json'],
      fx.env,
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.capability_ready, false);
    assert.equal(out.capability.categories.hands.canary.total_shown, 9);
    assert.equal(out.capability.categories.hands.canary.total_caught, 8);
    assert.equal(out.capability.categories.hands.canary.hit_rate, 0.8889);
    assert.equal(out.capability.categories.hands.canary.duplicate_skipped, 2);
    assert.ok(out.risks.some((r) => r.category === 'hands' && r.code === 'CANARY_HIT_RATE_LOW'));
  }

  // 3) 迁入双路片：video-qc 有效率 4/5=80%、video-qc-b 有效率 5/5=100%（综合 9/10=90%）
  //    hands 与 likeness 的 summary 与 reason 均准确指出失败路由 video-qc=80.0%（4/5），不误报「90.0% 低于 90%」
  {
    const fx = buildCapabilityFixture(t, { likenessDefectCount: 10, programTrusted: true, motionTrusted: true });
    // 写入迁入双路片标记文件
    const film = readJson(fx.filmPath);
    writeJson(join(fx.filmDir, LEGACY_MIGRATION_MARKER), {
      schema: 1,
      mode: 'legacy-migrate',
      codename: film.codename,
      film_sha256: fx.filmJsonSha,
      migrated_at: '2027-01-01T00:00:00.000Z',
      preserve_legacy_rules: {
        legacy_slots: true,
        legacy_egress: true,
        legacy_dual_qc: true,
        canary_version: false,
      },
    });

    const trialsPath = join(fx.root, 'trials-dual-route.jsonl');
    const rows = [];
    for (let i = 1; i <= 5; i += 1) {
      rows.push({
        category: 'hands',
        route: 'video-qc',
        pack_id: `hd-a-${i}`,
        valid: i <= 4,
        canary: 'caught',
        canary_item: 'hands-01',
        model_readback: MODEL_QC,
      });
      rows.push({
        category: 'hands',
        route: 'video-qc-b',
        pack_id: `hd-b-${i}`,
        valid: true,
        canary: 'caught',
        canary_item: 'hands-01',
        model_readback: MODEL_QC_B,
      });
      rows.push({
        category: 'likeness',
        route: 'video-qc',
        pack_id: `ld-a-${i}`,
        valid: i <= 4,
        canary: 'caught',
        canary_item: 'L01',
        model_readback: MODEL_QC,
      });
      rows.push({
        category: 'likeness',
        route: 'video-qc-b',
        pack_id: `ld-b-${i}`,
        valid: true,
        canary: 'caught',
        canary_item: 'L01',
        model_readback: MODEL_QC_B,
      });
      rows.push({ category: 'motion', route: 'program', pack_id: `md-${i}`, valid: true });
      rows.push({ category: 'program', route: 'program', pack_id: `pd-${i}`, valid: true });
    }
    writeJsonl(trialsPath, rows);

    const res = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', trialsPath, '--json'], fx.env);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const out = JSON.parse(res.stdout);
    for (const cat of ['hands', 'likeness']) {
      const risk = out.risks.find((r) => r.category === cat && r.code === 'TRIAL_VALID_RATE_LOW');
      const disp = out.pending_dispositions.find((d) => d.category === cat && d.code === 'TRIAL_VALID_RATE_LOW');
      assert.ok(risk, `${cat} 应报 TRIAL_VALID_RATE_LOW`);
      assert.ok(disp, `${cat} 应有待主控处置项`);
      assert.match(risk.summary, /video-qc=80\.0%（4\/5）/);
      assert.doesNotMatch(risk.summary, /90\.0%（9\/10）低于 90%/);
      assert.match(disp.reason, /video-qc=80\.0%（4\/5）/);
      assert.doesNotMatch(disp.reason, /90\.0%（9\/10）低于 90%/);
      assert.deepEqual(risk.metrics.low_valid_routes, [
        { route: 'video-qc', valid_packs: 4, trial_packs: 5, valid_rate: 0.8 },
      ]);
    }
  }
});

test('顺序无关去重与会话有效性回归：匿名对照题先于具名对照题不重复计数，资料库缺 session_id 观测不计命中', (t) => {
  // 1) 同 route + pack_id，一条缺 canary_item、另一条带 canary_item：无论匿名记录在前还是在后，9 包 8 命中都保持 8/9=88.89%
  for (const order of ['anonymous_first', 'named_first']) {
    const fx = buildCapabilityFixture(t, { likenessDefectCount: 10, programTrusted: true, motionTrusted: true });
    const planOut = JSON.parse(runVs(['plan', '--film', fx.filmDir, '--json'], fx.env).stdout);
    for (const shotId of planOut.sample_shots) {
      writeJson(join(fx.filmDir, 'qc', shotId, 'v1', 'report.json'), { kind: 'keyframe', verdict: 'pass' });
      writeJson(join(fx.filmDir, 'qc', shotId, 'v2', 'report.json'), { kind: 'video', verdict: 'pass' });
    }
    const carryoverPath = join(fx.root, `carryover-${order}.json`);
    writeJson(carryoverPath, {
      schema: 1,
      film_json_sha256: fx.filmJsonSha,
      drills: {
        adopt_character_ref: { status: 'passed', g0_verified: true, egress_verified: true },
        single_shot_upgrade: { status: 'passed', g0_verified: true, egress_verified: true },
      },
    });
    const anonRow = {
      category: 'hands',
      route: 'video-qc-b',
      pack_id: 'hp-1',
      valid: true,
      canary: 'caught',
      model_readback: MODEL_QC_B,
    };
    const namedRow = {
      category: 'hands',
      route: 'video-qc-b',
      pack_id: 'hp-1',
      valid: true,
      canary: 'caught',
      canary_item: 'hands-01',
      model_readback: MODEL_QC_B,
    };
    const rows = order === 'anonymous_first' ? [anonRow, namedRow] : [namedRow, anonRow];
    for (let i = 2; i <= 9; i += 1) {
      rows.push({
        category: 'hands',
        route: 'video-qc-b',
        pack_id: `hp-${i}`,
        valid: true,
        canary: i <= 8 ? 'caught' : 'missed',
        canary_item: 'hands-01',
        model_readback: MODEL_QC_B,
      });
    }
    for (let i = 1; i <= 5; i += 1) {
      rows.push({
        category: 'likeness',
        route: 'video-qc-b',
        pack_id: `lp-${i}`,
        valid: true,
        canary: 'caught',
        canary_item: 'L01',
        model_readback: MODEL_QC_B,
      });
      rows.push({ category: 'motion', route: 'program', pack_id: `mp-${i}`, valid: true });
      rows.push({ category: 'program', route: 'program', pack_id: `pp-${i}`, valid: true });
    }
    const trialsPath = join(fx.root, `trials-${order}.jsonl`);
    writeJsonl(trialsPath, rows);

    const res = runVs(
      ['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', trialsPath, '--carryover-report', carryoverPath, '--json'],
      fx.env,
    );
    assert.equal(res.status, 0, `${order}: ${res.stdout}${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.capability_ready, false, `${order}: 不得因顺序重复计数变 ready`);
    assert.equal(out.capability.categories.hands.canary.total_shown, 9, `${order}: total_shown 应为 9`);
    assert.equal(out.capability.categories.hands.canary.total_caught, 8, `${order}: total_caught 应为 8`);
    assert.equal(out.capability.categories.hands.canary.hit_rate, 0.8889, `${order}: hit_rate 应为 0.8889`);
    assert.equal(out.capability.categories.hands.canary.duplicate_skipped, 1, `${order}: 应跳过 1 条重复观测`);
    assert.ok(out.risks.some((r) => r.category === 'hands' && r.code === 'CANARY_HIT_RATE_LOW'));
  }

  // 2) 资料库 canary-health.json 中缺 session_id（或空串）的观测必须被跳过，不能绕过 CANARY_EVIDENCE_MISSING
  {
    const fx = buildCapabilityFixture(t, { likenessDefectCount: 10, programTrusted: true, motionTrusted: true });
    const planOut = JSON.parse(runVs(['plan', '--film', fx.filmDir, '--json'], fx.env).stdout);
    for (const shotId of planOut.sample_shots) {
      writeJson(join(fx.filmDir, 'qc', shotId, 'v1', 'report.json'), { kind: 'keyframe', verdict: 'pass' });
      writeJson(join(fx.filmDir, 'qc', shotId, 'v2', 'report.json'), { kind: 'video', verdict: 'pass' });
    }
    const carryoverPath = join(fx.root, 'carryover-nosess.json');
    writeJson(carryoverPath, {
      schema: 1,
      film_json_sha256: fx.filmJsonSha,
      drills: {
        adopt_character_ref: { status: 'passed', g0_verified: true, egress_verified: true },
        single_shot_upgrade: { status: 'passed', g0_verified: true, egress_verified: true },
      },
    });
    const trialsPath = join(fx.root, 'trials-nosess.jsonl');
    const rows = [];
    for (let i = 1; i <= 5; i += 1) {
      rows.push({ category: 'hands', route: 'video-qc-b', pack_id: `hn-${i}`, valid: true, model_readback: MODEL_QC_B });
      rows.push({
        category: 'likeness',
        route: 'video-qc-b',
        pack_id: `ln-${i}`,
        valid: true,
        canary: 'caught',
        canary_item: 'L01',
        model_readback: MODEL_QC_B,
      });
      rows.push({ category: 'motion', route: 'program', pack_id: `mn-${i}`, valid: true });
      rows.push({ category: 'program', route: 'program', pack_id: `pn-${i}`, valid: true });
    }
    writeJsonl(trialsPath, rows);

    // 直接写入一条带 route 和 pack_id 但无 session_id 的 canary-health.json 观测
    writeJson(join(fx.libDir, 'data', 'canary-health.json'), {
      schema: 1,
      updated_at: '2027-01-01T00:00:00.000Z',
      suites: {
        hands: {
          items: {
            'hands-01': {
              status: 'active',
              observations: [
                {
                  key: 'no-session::p1',
                  pack_id: 'no-session-p1',
                  route: 'video-qc-b',
                  outcome: 'caught',
                  recorded_at: '2027-01-01T00:00:00.000Z',
                },
              ],
            },
          },
        },
      },
    });

    const res = runVs(
      ['ready', '--film', fx.filmDir, '--gate', 'g0', '--trials', trialsPath, '--carryover-report', carryoverPath, '--json'],
      fx.env,
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.capability_ready, false);
    assert.equal(out.capability.categories.hands.canary.total_shown, 0);
    assert.equal(out.capability.categories.hands.canary.hit_rate, null);
    assert.ok(out.risks.some((r) => r.category === 'hands' && r.code === 'CANARY_EVIDENCE_MISSING'));
  }
});
