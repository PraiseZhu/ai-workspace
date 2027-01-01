import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LIKENESS_MIN_DEFECT_ITEMS,
  STATUS_INSUFFICIENT_SAMPLE,
  clopperPearsonCi,
  evaluateSuiteRouteTrust,
  examStatus,
  gradeGrain,
  gradeMotionItem,
  resolveTrustForCheck,
} from '../scripts/lib/exam.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import {
  keyPath,
  perfectVision,
  readJson,
  setupVisionEnv,
  syntheticScene,
} from './fixtures/vision/make-vision.mjs';

const SUITE = 'likeness-synth-series';
const MODEL_QC = 'google/gemini-helium';
const MODEL_QC_B = 'xd/muse-ember-1.1';

function writeJson(p, data) {
  writeFileSync(p, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function examKey(libDir, suite, packId) {
  return readJson(join(libDir, 'data', 'qc-keys', 'exam', suite, `${packId}.json`));
}

function setupLikenessEnv(t, { defectCount, normalCount = 2, retiredDefects = 0, quarantinedDefects = 0 }) {
  const e = setupVisionEnv('vs-exam-sample-');
  t.after(e.cleanup);

  const refRel = 'refs/hero-indep-ref.png';
  const refAbs = join(e.filmDir, refRel);
  mkdirSync(join(refAbs, '..'), { recursive: true });
  writePng(refAbs, syntheticScene(901, { width: 64, height: 64 }));
  const refSha = sha256File(refAbs);

  const filmPath = join(e.filmDir, 'film.json');
  const film = readJson(filmPath);
  film.characters = [
    {
      id: 'hero',
      name: '主角',
      design: '黑发短发，深蓝外套',
      refs: [{ file: refRel, sha256: refSha }],
    },
  ];
  writeJson(filmPath, film);

  const shotsPath = join(e.filmDir, 'shots.json');
  const shots = readJson(shotsPath);
  shots.shots[0].face_closeup = true;
  shots.shots[0].hands_visible = true;
  shots.shots[0].characters = ['hero'];
  writeJson(shotsPath, shots);

  const items = [];
  let seed = 10;
  const addItem = (id, hasDefect, extra = {}) => {
    const rel = `assets/exam/${SUITE}/${id}.png`;
    const abs = join(e.libDir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writePng(abs, syntheticScene(seed++, { width: 64, height: 64 }));
    items.push({
      id,
      file: rel,
      sha256: sha256File(abs),
      answer: { has_defect: hasDefect, defect: 'character_drift' },
      source: { type: hasDefect ? 'ruling_drift' : 'g0_reference', character: 'hero' },
      ...extra,
    });
  };

  for (let i = 1; i <= defectCount; i += 1) addItem(`D${String(i).padStart(2, '0')}`, true);
  for (let i = 1; i <= normalCount; i += 1) addItem(`N${String(i).padStart(2, '0')}`, false);
  for (let i = 1; i <= retiredDefects; i += 1) {
    addItem(`RD${i}`, true, {
      status: 'retired',
      retired: { at: '2027-01-01T00:00:00.000Z', reason: 'test', basis: 'ruling.md', basis_sha256: '0'.repeat(64) },
    });
  }
  for (let i = 1; i <= quarantinedDefects; i += 1) {
    addItem(`QD${i}`, true, { status: 'quarantined' });
  }

  const manifestPath = join(e.libDir, 'data', 'exam-manifest.json');
  const manifest = readJson(manifestPath);
  manifest.suites[SUITE] = {
    kind: 'vision',
    defect: 'character_drift',
    required_routes: ['video-qc', 'video-qc-b'],
    items,
  };
  writeJson(manifestPath, manifest);
  return { ...e, manifestPath };
}

function packAndGrade(e, { suite = SUITE, route, model, flip = [], mutateSheet } = {}) {
  const packArgs = ['exam', 'pack', '--suite', suite, '--json'];
  if (model !== 'unknown') packArgs.push('--role', 'qc');
  if (suite.startsWith('likeness-')) packArgs.push('--film', e.filmDir);
  const packRes = runVs(packArgs, e.env);
  assert.equal(packRes.status, 0, packRes.stderr || packRes.stdout);
  const pack = JSON.parse(packRes.stdout);
  const key = examKey(e.libDir, suite, pack.pack_id);
  const defectType = suite === 'hands' ? 'hands_count' : 'character_drift';
  const sheet = {
    schema: 1,
    pack_id: key.pack_id,
    items: key.items.map((k) => {
      const said = flip.includes(k.exam_item) ? !k.has_defect : k.has_defect;
      return {
        id: k.id,
        code: k.code,
        hands: [],
        defects: said ? [{ type: defectType, note: 'test' }] : [],
        pass: !said,
      };
    }),
  };
  if (mutateSheet) mutateSheet(sheet, key);
  const sheetPath = join(e.root, `sheet-${suite}-${route}-${pack.pack_id}.json`);
  writeJson(sheetPath, sheet);
  const gradeRes = runVs(
    [
      'exam', 'grade',
      '--suite', suite,
      '--vision', sheetPath,
      '--verifier-model', model,
      '--route', route,
      '--json',
    ],
    e.env,
  );
  return {
    pack,
    key,
    res: gradeRes,
    out: gradeRes.stdout ? JSON.parse(gradeRes.stdout) : null,
  };
}

test('SC1 Clopper-Pearson 95% 置信区间数值精度与边界输入', () => {
  const ci33 = clopperPearsonCi(3, 3);
  assert.equal(ci33.method, 'clopper-pearson');
  assert.equal(ci33.level, 0.95);
  assert.equal(ci33.tp, 3);
  assert.equal(ci33.total, 3);
  assert.ok(Math.abs(ci33.lower - 0.2924) < 0.001, `3/3 lower=${ci33.lower}`);
  assert.equal(ci33.upper, 1);

  const ci23 = clopperPearsonCi(2, 3);
  assert.ok(Math.abs(ci23.lower - 0.0943) < 0.001, `2/3 lower=${ci23.lower}`);
  assert.ok(Math.abs(ci23.upper - 0.9916) < 0.001, `2/3 upper=${ci23.upper}`);

  const ci03 = clopperPearsonCi(0, 3);
  assert.equal(ci03.lower, 0);
  assert.ok(Math.abs(ci03.upper - 0.7076) < 0.001, `0/3 upper=${ci03.upper}`);

  const ci1010 = clopperPearsonCi(10, 10);
  assert.ok(Math.abs(ci1010.lower - 0.6915) < 0.001, `10/10 lower=${ci1010.lower}`);
  assert.equal(ci1010.upper, 1);

  const ci910 = clopperPearsonCi(9, 10);
  assert.ok(Math.abs(ci910.lower - 0.555) < 0.001, `9/10 lower=${ci910.lower}`);
  assert.ok(Math.abs(ci910.upper - 0.9975) < 0.001, `9/10 upper=${ci910.upper}`);

  assert.equal(clopperPearsonCi(0, 0), null);
  assert.equal(clopperPearsonCi(-1, 3), null);
  assert.equal(clopperPearsonCi(4, 3), null);
  assert.equal(clopperPearsonCi(1, 3, { level: 1 }), null);
});

test('SC1 likeness 考卷 3 道走样题：3/3 与 2/3 均报 insufficient_sample，不报 trusted 或 untrusted，附 95% Clopper-Pearson 区间', (t) => {
  const e = setupLikenessEnv(t, { defectCount: 3, normalCount: 6 });

  // 3/3 全中：路由和考卷状态均为 insufficient_sample，不得为 trusted
  const g1 = packAndGrade(e, { route: 'video-qc', model: MODEL_QC });
  assert.equal(g1.res.status, 0, g1.res.stderr || g1.res.stdout);
  assert.equal(g1.out.recall, 1);
  assert.equal(g1.out.status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(g1.out.suite_status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(g1.out.defect_items, 3);
  assert.equal(g1.out.min_defect_items, LIKENESS_MIN_DEFECT_ITEMS);
  assert.equal(g1.out.recall_ci.method, 'clopper-pearson');
  assert.equal(g1.out.recall_ci.level, 0.95);
  assert.ok(Math.abs(g1.out.recall_ci.lower - 0.2924) < 0.001);
  assert.equal(g1.out.recall_ci.upper, 1);

  // 2/3 漏 1 题：路由和考卷状态仍为 insufficient_sample，不得为 untrusted
  const g2 = packAndGrade(e, { route: 'video-qc-b', model: MODEL_QC_B, flip: ['D01'] });
  assert.equal(g2.res.status, 0, g2.res.stderr || g2.res.stdout);
  assert.equal(g2.out.tp, 2);
  assert.equal(g2.out.fn, 1);
  assert.equal(g2.out.status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(g2.out.suite_status, STATUS_INSUFFICIENT_SAMPLE);
  assert.ok(Math.abs(g2.out.recall_ci.lower - 0.0943) < 0.001);
  assert.ok(Math.abs(g2.out.recall_ci.upper - 0.9916) < 0.001);

  // exam status 返回样本不足与两路各自及汇总置信区间
  const stRes = runVs(['exam', 'status', '--suite', SUITE, '--json'], e.env);
  assert.equal(stRes.status, 0, stRes.stderr || stRes.stdout);
  const st = JSON.parse(stRes.stdout);
  assert.equal(st.status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(st.defect_items, 3);
  assert.equal(st.min_defect_items, 10);
  assert.ok(Math.abs(st.recall_ci.lower - 0.0943) < 0.001);
  assert.ok(Math.abs(st.recall_ci.upper - 0.9916) < 0.001);
  assert.equal(st.by_route['video-qc'].status, STATUS_INSUFFICIENT_SAMPLE);
  assert.ok(Math.abs(st.by_route['video-qc'].recall_ci.lower - 0.2924) < 0.001);
  assert.equal(st.by_route['video-qc-b'].status, STATUS_INSUFFICIENT_SAMPLE);
  assert.ok(Math.abs(st.by_route['video-qc-b'].recall_ci.lower - 0.0943) < 0.001);

  // 9 道在用走样题 + 1 道已撤下 + 1 道已封存：在用走样题仍 < 10，同样报 insufficient_sample
  const e9 = setupLikenessEnv(t, { defectCount: 9, normalCount: 2, retiredDefects: 1, quarantinedDefects: 1 });
  const g9 = packAndGrade(e9, { route: 'video-qc', model: MODEL_QC });
  assert.equal(g9.res.status, 0);
  assert.equal(g9.out.status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(g9.out.suite_status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(g9.out.defect_items, 9);

  // 历史旧 trust.json（改前记成 trusted / untrusted）只读 exam status 时也动态改报 insufficient_sample 并附区间
  const legacyTrustPath = join(e.libDir, 'data', 'trust.json');
  const legacyTrust = readJson(legacyTrustPath);
  legacyTrust.suites[SUITE].status = 'trusted';
  legacyTrust.suites[SUITE].by_route['video-qc'].status = 'trusted';
  delete legacyTrust.suites[SUITE].by_route['video-qc'].recall_ci;
  legacyTrust.suites[SUITE].by_route['video-qc-b'].status = 'untrusted';
  delete legacyTrust.suites[SUITE].by_route['video-qc-b'].recall_ci;
  delete legacyTrust.suites[SUITE].recall_ci;
  writeJson(legacyTrustPath, legacyTrust);

  const stLegacy = examStatus({ suite: SUITE, env: e.env });
  assert.equal(stLegacy.status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(stLegacy.by_route['video-qc'].status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(stLegacy.by_route['video-qc-b'].status, STATUS_INSUFFICIENT_SAMPLE);
  assert.ok(Math.abs(stLegacy.by_route['video-qc'].recall_ci.lower - 0.2924) < 0.001);
  assert.ok(Math.abs(stLegacy.by_route['video-qc-b'].recall_ci.lower - 0.0943) < 0.001);

  // 无效答卷（格式错）仍退出码 2 且记 untrusted，不伪装成样本不足
  const bad = packAndGrade(e, {
    route: 'video-qc',
    model: MODEL_QC,
    mutateSheet: (s) => { s.items = 'broken'; },
  });
  assert.equal(bad.res.status, 2);
  assert.equal(bad.out.valid, false);
  assert.equal(bad.out.status, 'untrusted');
});

test('SC2 10 道在用走样题时沿用现有及格线（recall=1 且 fp<=1 才可信，9/10 或 fp=2 不可信）', (t) => {
  const e = setupLikenessEnv(t, { defectCount: 10, normalCount: 3 });

  // 10/10 且 fp=0 → 第一路 trusted；单路未齐时双路总状态 untrusted
  const g1 = packAndGrade(e, { route: 'video-qc', model: MODEL_QC });
  assert.equal(g1.res.status, 0, g1.res.stderr || g1.res.stdout);
  assert.equal(g1.out.status, 'trusted');
  assert.equal(g1.out.suite_status, 'untrusted');
  assert.equal(g1.out.defect_items, 10);
  assert.ok(Math.abs(g1.out.recall_ci.lower - 0.6915) < 0.001);
  assert.equal(g1.out.recall_ci.upper, 1);

  // 9/10（漏 1 题）→ untrusted（不是 insufficient_sample）
  const g2Miss = packAndGrade(e, { route: 'video-qc-b', model: MODEL_QC_B, flip: ['D01'] });
  assert.equal(g2Miss.res.status, 0);
  assert.equal(g2Miss.out.recall, 0.9);
  assert.equal(g2Miss.out.status, 'untrusted');
  assert.equal(g2Miss.out.suite_status, 'untrusted');
  assert.ok(Math.abs(g2Miss.out.recall_ci.lower - 0.555) < 0.001);
  assert.ok(Math.abs(g2Miss.out.recall_ci.upper - 0.9975) < 0.001);

  // 10/10 但 fp=2 → untrusted
  const g2Fp2 = packAndGrade(e, { route: 'video-qc-b', model: MODEL_QC_B, flip: ['N01', 'N02'] });
  assert.equal(g2Fp2.res.status, 0);
  assert.equal(g2Fp2.out.recall, 1);
  assert.equal(g2Fp2.out.false_positive, 2);
  assert.equal(g2Fp2.out.status, 'untrusted');
  assert.equal(g2Fp2.out.suite_status, 'untrusted');

  // 10/10 且 fp=1 → trusted，双路齐后整卷 trusted
  const g2Pass = packAndGrade(e, { route: 'video-qc-b', model: MODEL_QC_B, flip: ['N01'] });
  assert.equal(g2Pass.res.status, 0);
  assert.equal(g2Pass.out.recall, 1);
  assert.equal(g2Pass.out.false_positive, 1);
  assert.equal(g2Pass.out.status, 'trusted');
  assert.equal(g2Pass.out.suite_status, 'trusted');

  const st = examStatus({ suite: SUITE, env: e.env });
  assert.equal(st.status, 'trusted');
  assert.equal(st.defect_items, 10);
  assert.ok(Math.abs(st.recall_ci.lower - 0.6915) < 0.001);

  const evalModern = evaluateSuiteRouteTrust(e.libDir, SUITE, { modern: true });
  assert.equal(evalModern.ok, true);
  assert.equal(evalModern.routes[0].status, 'trusted');
});

test('SC3 hands、grain、motion 口径不变；下游读到样本不足按非可信处理，正式验片结论仍为待你看', (t) => {
  const e = setupLikenessEnv(t, { defectCount: 3, normalCount: 2 });

  // 1) hands 只有 2 道缺陷题，仍按原口径判 trusted / untrusted，不附 likeness 样本不足字段
  const h1 = packAndGrade(e, { suite: 'hands', route: 'video-qc', model: MODEL_QC });
  assert.equal(h1.res.status, 0);
  assert.equal(h1.out.status, 'trusted');
  assert.equal(Object.hasOwn(h1.out, 'recall_ci'), false);

  const h2Fail = packAndGrade(e, { suite: 'hands', route: 'video-qc-b', model: MODEL_QC_B, flip: ['hands-01'] });
  assert.equal(h2Fail.res.status, 0);
  assert.equal(h2Fail.out.status, 'untrusted');
  assert.equal(h2Fail.out.suite_status, 'untrusted');

  const h2Pass = packAndGrade(e, { suite: 'hands', route: 'video-qc-b', model: MODEL_QC_B });
  assert.equal(h2Pass.res.status, 0);
  assert.equal(h2Pass.out.status, 'trusted');
  assert.equal(h2Pass.out.suite_status, 'trusted');

  const handsStatus = examStatus({ suite: 'hands', env: e.env });
  assert.equal(handsStatus.status, 'trusted');
  assert.equal(Object.hasOwn(handsStatus, 'recall_ci'), false);
  assert.equal(Object.hasOwn(handsStatus, 'min_defect_items'), false);

  // 2) grain 与 motion 程序题状态与改前一致
  const grainOk = gradeGrain([
    { id: 'a', score: 0.6, has_defect: true },
    { id: 'b', score: 0.8, has_defect: true },
    { id: 'c', score: 0.4, has_defect: false },
  ]);
  assert.equal(grainOk.status, 'trusted');
  const motionOk = gradeMotionItem(
    { defects: [{ type: 'flash', frame: 10 }] },
    { defects: [{ type: 'flash', frame: 10 }], events: [] },
  );
  assert.equal(motionOk.found, 1);
  assert.equal(motionOk.expected, 1);
  assert.deepEqual(motionOk.false_positives, []);

  // 3) likeness 3 道走样题两路全中（3/3）→ 下游按非可信处理，正式验片结论为 needs_human（待你看）
  const l1 = packAndGrade(e, { suite: SUITE, route: 'video-qc', model: MODEL_QC });
  const l2 = packAndGrade(e, { suite: SUITE, route: 'video-qc-b', model: MODEL_QC_B });
  assert.equal(l1.out.status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(l2.out.status, STATUS_INSUFFICIENT_SAMPLE);

  const trust = readJson(join(e.libDir, 'data', 'trust.json'));
  const manifest = readJson(e.manifestPath);
  const resolved = resolveTrustForCheck(trust, SUITE, {
    route: 'video-qc',
    modelReadback: MODEL_QC,
    modern: false,
    manifestSuite: manifest.suites[SUITE],
  });
  assert.equal(resolved.status, STATUS_INSUFFICIENT_SAMPLE);
  assert.ok(Math.abs(resolved.recall_ci.lower - 0.2924) < 0.001);

  const evalLegacy = evaluateSuiteRouteTrust(e.libDir, SUITE, { modern: false });
  assert.equal(evalLegacy.ok, false);
  assert.equal(evalLegacy.suite_status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(evalLegacy.routes.every((r) => r.status === STATUS_INSUFFICIENT_SAMPLE && r.code === 'EXAM_INSUFFICIENT_SAMPLE'), true);
  assert.equal(evalLegacy.routes.every((r) => Math.abs(r.recall_ci.lower - 0.2924) < 0.001), true);

  // 补齐 grain=trusted 和 program.json auto_pass=true，走真实 qc pack / record / report
  trust.suites.grain = { kind: 'program', status: 'trusted' };
  writeJson(join(e.libDir, 'data', 'trust.json'), trust);
  writeJson(join(e.filmDir, 'qc', 'S06', 'v1', 'program.json'), {
    schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', pass: true, auto_pass: true, defects: [], suspicious_frames: [],
  });

  const qcPack = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
  assert.equal(qcPack.status, 0, qcPack.stderr || qcPack.stdout);
  const qcKey = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
  const vPath = join(e.root, 'qc-vision.json');
  writeJson(vPath, perfectVision(qcKey));

  for (const [route, model] of [['video-qc', MODEL_QC], ['video-qc-b', MODEL_QC_B]]) {
    const rec = runVs([
      'qc', 'record', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1',
      '--vision', vPath, '--verifier-model', model, '--route', route, '--json',
    ], e.env);
    assert.equal(rec.status, 0, rec.stderr || rec.stdout);
  }
  const rep = readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'));
  assert.equal(rep.trust.grain, 'trusted');
  assert.equal(rep.trust.hands, 'trusted');
  assert.equal(rep.trust[SUITE], 'untrusted', '样本不足在正式验片里按非可信处理');
  assert.equal(rep.result, 'needs_human', '样本不足不得自动放行，结论仍为待你看');
  assert.ok(rep.needs_human.includes(SUITE));
  const detail = rep.needs_human_detail.find((d) => d.item === SUITE);
  assert.equal(detail.label, '待你看');
  assert.match(detail.reason, /样本不足/);
});

test('预审 P2-1：pair_version=1 分集 likeness 考卷（两集各 5 对，共 10 道走样题）按全卷走样题数判门槛，全对后整卷 trusted', (t) => {
  const e = setupLikenessEnv(t, { defectCount: 0, normalCount: 0 });
  const manifest = readJson(e.manifestPath);
  const items = [];
  let seed = 400;
  for (const [sIdx, split] of ['calibration', 'holdout'].entries()) {
    for (let p = 1; p <= 5; p += 1) {
      const pair = `p-${sIdx + 1}-${p}`;
      for (const hasDefect of [true, false]) {
        const id = `${split[0]}${p}-${hasDefect ? 'd' : 'n'}`;
        const rel = `assets/exam/${SUITE}/${id}.png`;
        const abs = join(e.libDir, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writePng(abs, syntheticScene(seed++, { width: 64, height: 64 }));
        items.push({
          id,
          file: rel,
          sha256: sha256File(abs),
          pair,
          split,
          answer: { has_defect: hasDefect, defect: 'character_drift' },
          source: { type: 'synthetic', character: 'hero' },
        });
      }
    }
  }
  manifest.suites[SUITE] = {
    kind: 'vision',
    defect: 'character_drift',
    pair_version: 1,
    required_routes: ['video-qc', 'video-qc-b'],
    items,
  };
  writeJson(e.manifestPath, manifest);

  for (const split of ['calibration', 'holdout']) {
    for (const [route, model] of [['video-qc', MODEL_QC], ['video-qc-b', MODEL_QC_B]]) {
      const packRes = runVs(['exam', 'pack', '--role', 'qc', '--suite', SUITE, '--split', split, '--film', e.filmDir, '--json'], e.env);
      assert.equal(packRes.status, 0, packRes.stderr || packRes.stdout);
      const pack = JSON.parse(packRes.stdout);
      const key = examKey(e.libDir, SUITE, pack.pack_id);
      const sheetPath = join(e.root, `split-${split}-${route}.json`);
      writeJson(sheetPath, {
        schema: 1,
        pack_id: key.pack_id,
        items: key.items.map((k) => ({
          id: k.id,
          code: k.code,
          hands: [],
          defects: k.has_defect ? [{ type: 'character_drift', note: 'drift' }] : [],
          pass: !k.has_defect,
        })),
      });
      const gRes = runVs(['exam', 'grade', '--suite', SUITE, '--vision', sheetPath, '--verifier-model', model, '--route', route, '--json'], e.env);
      assert.equal(gRes.status, 0, gRes.stderr || gRes.stdout);
      const out = JSON.parse(gRes.stdout);
      assert.equal(out.status, 'trusted', `${split}/${route} 应按全卷 10 题门槛判 trusted`);
    }
  }

  const st = examStatus({ suite: SUITE, env: e.env });
  assert.equal(st.status, 'trusted');
  assert.equal(st.defect_items, 10);
  assert.equal(st.recall_ci.total, 10);
  assert.ok(Math.abs(st.recall_ci.lower - 0.6915) < 0.001);

  const ev = evaluateSuiteRouteTrust(e.libDir, SUITE, { modern: false });
  assert.equal(ev.ok, true);
  assert.equal(ev.suite_status, 'trusted');
  assert.equal(ev.routes.every((r) => r.status === 'trusted'), true);
});

test('预审 P2-2 与 P2-3：Qwen 区间与原因只取 by_model 不混 by_route；Qwen 无效答卷保持 untrusted 不被改判样本不足', (t) => {
  // P2-2：同席 Helium 3/3 后换 Qwen 2/3，evaluateSuiteRouteTrust 与 resolveTrustForCheck 均展示 Qwen 的 9.4%–99.2%
  const e = setupLikenessEnv(t, { defectCount: 3, normalCount: 2 });
  const gHelium = packAndGrade(e, { route: 'video-qc', model: MODEL_QC });
  assert.equal(gHelium.out.status, STATUS_INSUFFICIENT_SAMPLE);
  const gQwen = packAndGrade(e, { route: 'video-qc', model: 'qwen4-35b-a3b', flip: ['D01'] });
  assert.equal(gQwen.res.status, 0);
  assert.equal(gQwen.out.status, STATUS_INSUFFICIENT_SAMPLE);

  const evQwen = evaluateSuiteRouteTrust(e.libDir, SUITE, {
    requiredRoutes: ['video-qc'],
    qwenSeats: new Map([['video-qc', 's-qwen']]),
    modern: false,
  });
  const rQwen = evQwen.routes[0];
  assert.equal(rQwen.status, STATUS_INSUFFICIENT_SAMPLE);
  assert.ok(Math.abs(rQwen.recall_ci.lower - 0.0943) < 0.001);
  assert.ok(Math.abs(rQwen.recall_ci.upper - 0.9916) < 0.001);
  assert.match(rQwen.reason, /9\.4%–99\.2%/, 'reason 必须展示 Qwen 自己的区间，不得借用 Helium 的 29.2%–100.0%');
  assert.doesNotMatch(rQwen.reason, /29\.2%/);

  // P2-3：仅 Qwen 提交无效答卷（items 为字符串）→ grade / exam status / resolveTrustForCheck / evaluateSuiteRouteTrust 全保持 untrusted
  const eBad = setupLikenessEnv(t, { defectCount: 3, normalCount: 2 });
  const badQwen = packAndGrade(eBad, {
    route: 'video-qc',
    model: 'qwen4-35b-a3b',
    mutateSheet: (s) => { s.items = 'not-an-array'; },
  });
  assert.equal(badQwen.res.status, 2);
  assert.equal(badQwen.out.valid, false);
  assert.equal(badQwen.out.status, 'untrusted');
  assert.equal(badQwen.out.suite_status, 'untrusted');

  const stBad = examStatus({ suite: SUITE, env: eBad.env });
  assert.equal(stBad.status, 'untrusted');
  assert.equal(stBad.by_model['qwen4-35b-a3b'].status, 'untrusted');
  assert.equal(stBad.by_model['qwen4-35b-a3b'].recall_ci, null);

  const evBad = evaluateSuiteRouteTrust(eBad.libDir, SUITE, {
    requiredRoutes: ['video-qc'],
    qwenSeats: new Map([['video-qc', 's-qwen']]),
    modern: false,
  });
  assert.equal(evBad.ok, false);
  assert.equal(evBad.routes[0].status, 'untrusted');
  assert.equal(evBad.routes[0].code, 'EXAM_UNTRUSTED');
  assert.equal(evBad.routes[0].recall_ci, null);

  const trustBad = readJson(join(eBad.libDir, 'data', 'trust.json'));
  const manifestBad = readJson(eBad.manifestPath);
  const resBad = resolveTrustForCheck(trustBad, SUITE, {
    route: 'video-qc',
    modelReadback: 'qwen4-35b-a3b',
    manifestSuite: manifestBad.suites[SUITE],
  });
  assert.equal(resBad.status, 'untrusted');
});

test('预审 R2 回归：Qwen 无成绩不借用 Helium、成对卷含无效分集保持 untrusted、未知模型不污染整卷区间', (t) => {
  // 1) 旧片只考了 Helium 3/3，席位改派 Qwen 且无 by_model[QWEN] → Qwen 报 untrusted，recall_ci 为 null，文字不借用 Helium 29.2%
  const e1 = setupLikenessEnv(t, { defectCount: 3, normalCount: 2 });
  const gH = packAndGrade(e1, { route: 'video-qc', model: MODEL_QC });
  assert.equal(gH.res.status, 0);
  assert.equal(gH.out.status, STATUS_INSUFFICIENT_SAMPLE);

  const evNoQwen = evaluateSuiteRouteTrust(e1.libDir, SUITE, {
    requiredRoutes: ['video-qc'],
    qwenSeats: new Map([['video-qc', 's-qwen']]),
    modern: false,
  });
  assert.equal(evNoQwen.ok, false);
  assert.equal(evNoQwen.routes[0].status, 'untrusted');
  assert.equal(evNoQwen.routes[0].code, 'EXAM_UNTRUSTED');
  assert.equal(evNoQwen.routes[0].recall_ci, null);
  assert.doesNotMatch(String(evNoQwen.routes[0].reason || ''), /29\.2%/);

  const trust1 = readJson(join(e1.libDir, 'data', 'trust.json'));
  const manifest1 = readJson(e1.manifestPath);
  const resNoQwen = resolveTrustForCheck(trust1, SUITE, {
    route: 'video-qc',
    modelReadback: 'qwen4-35b-a3b',
    modern: false,
    withQwen: true,
    manifestSuite: manifest1.suites[SUITE],
  });
  assert.equal(resNoQwen.status, 'untrusted');
  assert.doesNotMatch(String(resNoQwen.reason || ''), /29\.2%/);

  // 2) pair_version=1 共 4 道走样题：先交 calibration 无效卷（items 为字符串），再交 holdout 有效全对卷 → 落盘与读回均保持 untrusted 且 recall_ci 为 null
  const e2 = setupLikenessEnv(t, { defectCount: 1, normalCount: 1 });
  const m2 = readJson(e2.manifestPath);
  const splitItems = [];
  let r2Seed = 600;
  for (const [split, base] of [['calibration', 1], ['holdout', 3]]) {
    for (let p = 0; p < 2; p += 1) {
      const pair = `P${String(base + p).padStart(2, '0')}`;
      for (const [suffix, hasDefect] of [['D', true], ['N', false]]) {
        const id = `${pair}-${suffix}`;
        const rel = `assets/exam/${SUITE}/${id}.png`;
        const abs = join(e2.libDir, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writePng(abs, syntheticScene(r2Seed++, { width: 64, height: 64 }));
        splitItems.push({
          id,
          file: rel,
          sha256: sha256File(abs),
          pair,
          split,
          answer: { has_defect: hasDefect, defect: 'character_drift' },
          source: { type: 'synthetic', character: 'hero' },
        });
      }
    }
  }
  m2.suites[SUITE] = {
    kind: 'vision',
    defect: 'character_drift',
    pair_version: 1,
    required_routes: ['video-qc', 'video-qc-b'],
    items: splitItems,
  };
  writeJson(e2.manifestPath, m2);

  const calPackRes = runVs(['exam', 'pack', '--suite', SUITE, '--split', 'calibration', '--role', 'qc', '--film', e2.filmDir, '--json'], e2.env);
  assert.equal(calPackRes.status, 0, calPackRes.stderr || calPackRes.stdout);
  const calPack = JSON.parse(calPackRes.stdout);
  const calSheet = join(e2.root, 'cal-invalid.json');
  writeJson(calSheet, { schema: 1, pack_id: calPack.pack_id, items: 'not-an-array' });
  const calGrade = runVs(
    ['exam', 'grade', '--suite', SUITE, '--vision', calSheet, '--verifier-model', MODEL_QC, '--route', 'video-qc', '--json'],
    e2.env,
  );
  assert.equal(calGrade.status, 2, calGrade.stderr || calGrade.stdout);

  const holdPackRes = runVs(['exam', 'pack', '--suite', SUITE, '--split', 'holdout', '--role', 'qc', '--film', e2.filmDir, '--json'], e2.env);
  assert.equal(holdPackRes.status, 0, holdPackRes.stderr || holdPackRes.stdout);
  const holdPack = JSON.parse(holdPackRes.stdout);
  const holdKey = examKey(e2.libDir, SUITE, holdPack.pack_id);
  const holdSheet = join(e2.root, 'hold-valid.json');
  writeJson(holdSheet, {
    schema: 1,
    pack_id: holdKey.pack_id,
    items: holdKey.items.map((k) => ({
      id: k.id,
      code: k.code,
      hands: [],
      defects: k.has_defect ? [{ type: 'character_drift', note: 'drift' }] : [],
      pass: !k.has_defect,
    })),
  });
  const holdGrade = runVs(
    ['exam', 'grade', '--suite', SUITE, '--vision', holdSheet, '--verifier-model', MODEL_QC, '--route', 'video-qc', '--json'],
    e2.env,
  );
  assert.equal(holdGrade.status, 0, holdGrade.stderr || holdGrade.stdout);
  const holdOut = JSON.parse(holdGrade.stdout);
  assert.equal(holdOut.suite_status, 'untrusted');

  const trust2 = readJson(join(e2.libDir, 'data', 'trust.json'));
  assert.equal(trust2.suites[SUITE].by_route['video-qc'].valid, false);
  assert.equal(trust2.suites[SUITE].by_route['video-qc'].status, 'untrusted');
  assert.equal(trust2.suites[SUITE].by_route['video-qc'].recall_ci, null);

  const st2 = examStatus({ suite: SUITE, env: e2.env });
  assert.equal(st2.status, 'untrusted');
  assert.equal(st2.recall_ci, null);
  assert.equal(st2.by_route['video-qc'].status, 'untrusted');
  assert.equal(st2.by_route['video-qc'].recall_ci, null);

  const ev2 = evaluateSuiteRouteTrust(e2.libDir, SUITE, { requiredRoutes: ['video-qc'], modern: false });
  assert.equal(ev2.ok, false);
  assert.equal(ev2.routes[0].status, 'untrusted');
  assert.equal(ev2.routes[0].recall_ci, null);

  // 3) 不带 --role 出卷：一路已知 Helium 3/3，另一路 --verifier-model unknown 1/3 → unknown 路由 recall_ci 为 null，仅 Helium 保留 29.2%–100.0%
  const e3 = setupLikenessEnv(t, { defectCount: 3, normalCount: 2 });
  const p3a = JSON.parse(runVs(['exam', 'pack', '--suite', SUITE, '--film', e3.filmDir, '--json'], e3.env).stdout);
  const k3a = examKey(e3.libDir, SUITE, p3a.pack_id);
  const s3a = join(e3.root, 'helium-3of3.json');
  writeJson(s3a, {
    schema: 1,
    pack_id: k3a.pack_id,
    items: k3a.items.map((k) => ({
      id: k.id,
      code: k.code,
      hands: [],
      defects: k.has_defect ? [{ type: 'character_drift', note: 'drift' }] : [],
      pass: !k.has_defect,
    })),
  });
  const g3a = runVs(['exam', 'grade', '--suite', SUITE, '--vision', s3a, '--verifier-model', MODEL_QC, '--route', 'video-qc', '--json'], e3.env);
  assert.equal(g3a.status, 0);

  const p3b = JSON.parse(runVs(['exam', 'pack', '--suite', SUITE, '--film', e3.filmDir, '--json'], e3.env).stdout);
  const k3b = examKey(e3.libDir, SUITE, p3b.pack_id);
  const s3b = join(e3.root, 'unknown-1of3.json');
  writeJson(s3b, {
    schema: 1,
    pack_id: k3b.pack_id,
    items: k3b.items.map((k) => {
      const said = k.has_defect && k.exam_item === 'D01';
      return {
        id: k.id,
        code: k.code,
        hands: [],
        defects: said ? [{ type: 'character_drift', note: 'drift' }] : [],
        pass: !said,
      };
    }),
  });
  const g3b = runVs(['exam', 'grade', '--suite', SUITE, '--vision', s3b, '--verifier-model', 'unknown', '--route', 'video-qc-b', '--json'], e3.env);
  assert.equal(g3b.status, 0, g3b.stderr || g3b.stdout);
  const g3bOut = JSON.parse(g3b.stdout);
  assert.equal(g3bOut.status, 'untrusted');
  assert.equal(g3bOut.recall_ci, null);

  const st3 = examStatus({ suite: SUITE, env: e3.env });
  assert.equal(st3.by_route['video-qc-b'].status, 'untrusted');
  assert.equal(st3.by_route['video-qc-b'].recall_ci, null);
  assert.equal(st3.status, 'untrusted');
  assert.equal(st3.recall_ci, null);
  const helium = st3.by_route['video-qc'];
  assert.ok(Math.abs(helium.recall_ci.lower - 0.2924) < 0.001);
  assert.equal(helium.recall_ci.upper, 1);
  assert.doesNotMatch(st3.reason, /样本不足/);
});

for (const invalidAt of [1, 0, -1]) {
  test(`仅 Qwen 连交两包，按当前题库全部成绩汇总（无效包索引 ${invalidAt}）`, (t) => {
    const e = setupLikenessEnv(t, { defectCount: 3, normalCount: 2 });
    const model = 'qwen4-35b-a3b';
    const expected = invalidAt < 0 ? STATUS_INSUFFICIENT_SAMPLE : 'untrusted';
    for (let i = 0; i < 2; i++) {
      const g = packAndGrade(e, {
        route: 'video-qc', model,
        mutateSheet: i === invalidAt ? sheet => { sheet.items = 'bad'; } : undefined,
      });
      assert.equal(g.res.status, i === invalidAt ? 2 : 0);
      if (i === 1) assert.equal(g.out.suite_status, expected);
    }
    const path = join(e.libDir, 'data', 'trust.json');
    const trust = readJson(path);
    const entry = trust.suites[SUITE];
    assert.equal(Object.keys(entry.by_model[model].packs).length, 2);
    assert.equal(entry.status, expected);
    const ci = invalidAt < 0 ? entry.by_model[model].recall_ci : null;
    if (invalidAt < 0) assert.equal(ci.total, 3);
    assert.deepEqual(entry.recall_ci, ci);
    // 模拟旧版缓存保留首包结论，读回仍应按全部包重算。
    entry.status = invalidAt === 0 ? 'untrusted' : STATUS_INSUFFICIENT_SAMPLE;
    delete entry.recall_ci;
    writeJson(path, trust);
    const st = examStatus({ suite: SUITE, env: e.env });
    assert.equal(st.status, expected);
    assert.deepEqual(st.recall_ci, ci);
    const ev = evaluateSuiteRouteTrust(e.libDir, SUITE, {
      requiredRoutes: ['video-qc'], qwenSeats: new Map([['video-qc', 's-qwen']]),
    });
    assert.equal(ev.suite_status, expected);
    assert.deepEqual(ev.recall_ci, ci);
    assert.equal(ev.ok, false);
  });
}

test('Qwen 无效包不覆盖原双路汇总，交卷也不能解除待重考', (t) => {
  const e = setupLikenessEnv(t, { defectCount: 3, normalCount: 2 });
  const path = join(e.libDir, 'data', 'trust.json');
  const qwen = { route: 'video-qc', model: 'qwen4-35b-a3b' };
  assert.equal(packAndGrade(e, qwen).res.status, 0);
  const trust = readJson(path);
  trust.suites[SUITE].status = 'pending_retest';
  writeJson(path, trust);
  assert.equal(packAndGrade(e, qwen).res.status, 0);
  assert.equal(examStatus({ suite: SUITE, env: e.env }).status, 'pending_retest');
  assert.equal(packAndGrade(e, { route: 'video-qc', model: MODEL_QC }).res.status, 0);
  assert.equal(packAndGrade(e, { route: 'video-qc-b', model: MODEL_QC_B, flip: ['D01'] }).res.status, 0);
  const before = examStatus({ suite: SUITE, env: e.env });
  assert.equal(before.status, STATUS_INSUFFICIENT_SAMPLE);
  assert.equal(before.recall_ci.tp, 2);
  assert.equal(packAndGrade(e, { ...qwen, mutateSheet: s => { s.items = 'bad'; } }).res.status, 2);
  const after = examStatus({ suite: SUITE, env: e.env });
  assert.equal(after.status, before.status);
  assert.deepEqual(after.recall_ci, before.recall_ci);
  assert.deepEqual(after.by_route, before.by_route);
});

for (const unknown of [false, true]) {
  for (const badFirst of [false, true]) {
    test(`双路小样本：${unknown ? '模型未知' : '答卷无效'}，异常卷${badFirst ? '先' : '后'}交`, (t) => {
      const e = setupLikenessEnv(t, { defectCount: 3, normalCount: 2 });
      const good = { route: 'video-qc', model: MODEL_QC };
      const bad = {
        route: 'video-qc-b', model: unknown ? 'unknown' : MODEL_QC_B,
        mutateSheet: unknown ? undefined : sheet => { sheet.items = 'broken'; },
      };
      const results = (badFirst ? [bad, good] : [good, bad]).map(opts => packAndGrade(e, opts));
      assert.equal(results[badFirst ? 0 : 1].res.status, unknown ? 0 : 2);
      assert.equal(results[badFirst ? 1 : 0].res.status, 0);
      assert.equal(results[1].out.suite_status, 'untrusted');
      const path = join(e.libDir, 'data', 'trust.json');
      const trust = readJson(path);
      const entry = trust.suites[SUITE];
      assert.equal(entry.status, 'untrusted');
      assert.equal(entry.recall_ci, null);
      // 旧缓存曾把一路有效当成整卷只缺样本。
      entry.status = STATUS_INSUFFICIENT_SAMPLE;
      entry.retest_reason = '样本不足';
      entry.recall_ci = entry.by_route[good.route].recall_ci;
      writeJson(path, trust);
      const st = examStatus({ suite: SUITE, env: e.env });
      assert.equal(st.status, 'untrusted');
      assert.equal(st.recall_ci, null);
      assert.doesNotMatch(st.reason, /样本不足/);
      assert.equal(st.by_route[good.route].status, STATUS_INSUFFICIENT_SAMPLE);
      assert.equal(st.by_route[good.route].recall_ci.tp, 3);
      assert.equal(st.by_route[bad.route].recall_ci, null);
      const ev = evaluateSuiteRouteTrust(e.libDir, SUITE, { requiredRoutes: [good.route, bad.route] });
      assert.equal(ev.ok, false);
      assert.equal(ev.suite_status, 'untrusted');
      assert.equal(ev.recall_ci, null);
      assert.deepEqual(ev.routes.map(r => r.status), [STATUS_INSUFFICIENT_SAMPLE, 'untrusted']);

      entry.status = 'pending_retest';
      entry.retest_reason = '考卷有新题，需重考';
      writeJson(path, trust);
      const pending = examStatus({ suite: SUITE, env: e.env });
      const checked = evaluateSuiteRouteTrust(e.libDir, SUITE, { requiredRoutes: [good.route, bad.route] });
      assert.equal(pending.status, 'pending_retest');
      assert.equal(pending.reason, entry.retest_reason);
      assert.equal(checked.suite_status, 'pending_retest');
      assert.equal(checked.ok, false);
      assert.equal(checked.recall_ci, null);
      assert.equal(pending.recall_ci, null);
      assert.deepEqual(pending.by_route[good.route].recall_ci, entry.by_route[good.route].recall_ci);
      assert.equal(pending.by_route[bad.route].recall_ci, null);
      assert.deepEqual(readJson(path), trust);
    });
  }
}
