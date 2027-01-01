import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyGrainCalibration, applyMotionCalibration, gradeGrain, gradeMotionItem } from '../scripts/lib/exam.mjs';
import { isItemUncalibrated, loadThresholds } from '../scripts/lib/qc-program.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { ZOOM_RULE, writePng } from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { readJson, setupVisionEnv, syntheticScene, perfectVision, keyPath } from './fixtures/vision/make-vision.mjs';

function examKey(libDir, suite, packId) {
  return readJson(join(libDir, 'data', 'qc-keys', 'exam', suite, `${packId}.json`));
}

function answerSheet(key, { flip = [] } = {}) {
  return {
    schema: 1,
    pack_id: key.pack_id,
    items: key.items.map((k) => {
      const said = flip.includes(k.exam_item) ? !k.has_defect : k.has_defect;
      return { id: k.id, code: k.code, hands: [], defects: said ? [{ type: 'hands_count', note: '' }] : [], pass: !said };
    }),
  };
}

function packAndGrade(e, { role, route, model, flip = [], mutate } = {}) {
  const pack = runVs(['exam', 'pack', '--suite', 'hands', ...(role ? ['--role', role] : []), '--json'], e.env);
  assert.equal(pack.status, 0, pack.stderr || pack.stdout);
  const p = JSON.parse(pack.stdout);
  const key = examKey(e.libDir, 'hands', p.pack_id);
  const sheet = answerSheet(key, { flip });
  if (mutate) mutate(sheet, key);
  writeFileSync(join(e.root, 'sheet.json'), JSON.stringify(sheet));
  const g = runVs(['exam', 'grade', '--suite', 'hands', '--vision', join(e.root, 'sheet.json'), '--verifier-model', model, '--route', route, '--json'], e.env);
  return { pack: p, key, grade: g, out: g.stdout ? JSON.parse(g.stdout) : null };
}

test('gradeGrain：取两组中点当阈值，算 recall、误报、空隙占阈值比例；有待定答案时状态 pending_label', () => {
  const base = [
    { id: 'a', score: 0.6, has_defect: true },
    { id: 'b', score: 0.8, has_defect: true },
    { id: 'c', score: 0.4, has_defect: false },
    { id: 'd', score: 0.3, has_defect: false },
  ];
  const g = gradeGrain(base);
  assert.equal(g.threshold, 0.5);
  assert.equal(g.recall, 1);
  assert.equal(g.false_positive, 0);
  assert.equal(g.margin_ratio, 0.4);
  assert.equal(g.status, 'trusted');

  // 实测那种余量 1.4%：分得开但空隙不足 10% → untrusted（方案 Step 7 hard-stop）
  const tight = gradeGrain([
    { id: 'a', score: 0.459, has_defect: true },
    { id: 'b', score: 0.7, has_defect: true },
    { id: 'c', score: 0.453, has_defect: false },
  ]);
  assert.equal(tight.recall, 1);
  assert.equal(tight.false_positive, 0);
  assert.ok(tight.margin_ratio < 0.1);
  assert.equal(tight.status, 'untrusted');

  // 两组重叠：中点阈值下有漏报或误报
  const overlap = gradeGrain([
    { id: 'a', score: 0.3, has_defect: true },
    { id: 'b', score: 0.9, has_defect: true },
    { id: 'c', score: 0.5, has_defect: false },
  ]);
  assert.ok(overlap.recall < 1 || overlap.false_positive > 0);
  assert.equal(overlap.status, 'untrusted');

  const pending = gradeGrain([...base, { id: 'e', score: 0.55, has_defect: null }]);
  assert.equal(pending.status, 'pending_label');
  assert.deepEqual(pending.pending_items, ['e']);
  assert.equal(pending.threshold, 0.5, '待定题不参与算阈值');
});

test('gradeMotionItem：答案缺陷按类别 ±1 帧对上；提示事件里的突变归入事件；其余算误报', () => {
  // 照 J23 的程序输出（附 D.3 实测）
  const j23 = {
    defects: [
      { type: 'flash', frame: 101 },
      { type: 'spike', frame: 48 },
      { type: 'spike', frame: 61 },
      { type: 'spike', frame: 72 },
      { type: 'spike', frame: 79 },
      { type: 'event', frames: [72, 78] },
      { type: 'av', reason: 'AUDIO_OFFSET', offset_sec: 0.5 },
    ],
  };
  const j23Answer = {
    defects: [
      { type: 'jump', frame: 48 },
      { type: 'jump', frame: 61 },
      { type: 'flash', frame: 101 },
      { type: 'av_sync', offset_sec: 0.5 },
    ],
    events: [{ start: 72, end: 79 }],
  };
  const g = gradeMotionItem(j23, j23Answer);
  assert.equal(g.found, 4);
  assert.equal(g.expected, 4);
  assert.equal(g.events_found, 1);
  assert.deepEqual(g.false_positives, []);

  // 照 R57：只有提示事件
  const r57 = { defects: [{ type: 'spike', frame: 72 }, { type: 'spike', frame: 79 }, { type: 'event', frames: [72, 78] }] };
  const r = gradeMotionItem(r57, { defects: [], events: [{ start: 72, end: 79 }] });
  assert.equal(r.events_found, 1);
  assert.deepEqual(r.false_positives, []);

  // 漏报和误报
  const bad = gradeMotionItem({ defects: [{ type: 'spike', frame: 30 }] }, j23Answer);
  assert.equal(bad.found, 0);
  assert.equal(bad.missed.length, 4);
  assert.equal(bad.false_positives.length, 1);
  assert.equal(bad.events_found, 0);
});

test('SC4 exam pack + grade：两条路由各考一次，trust.json 记下每条路由读回的实际模型，exam status 满足 recall==1 且误报<=1', () => {
  const e = setupVisionEnv();
  try {
    const a = packAndGrade(e, { route: 'video-qc', model: 'claude-opus-5-5' });
    assert.equal(a.grade.status, 0, a.grade.stdout);
    assert.equal(a.out.status, 'trusted');
    assert.equal(a.out.recall, 1);
    assert.equal(a.out.false_positive, 0);
    assert.equal(a.out.suite_status, 'untrusted', '还缺 video-qc-b');
    // 考题包里没有答案
    const files = readdirSync(a.pack.pack_dir);
    for (const f of files) {
      const text = readFileSync(join(a.pack.pack_dir, f)).toString('latin1');
      for (const k of a.key.items) assert.equal(text.includes(k.code), false);
      assert.equal(text.includes('has_defect'), false);
    }
    // 第二位：误报 1 张仍达标
    const b = packAndGrade(e, { route: 'video-qc-b', model: 'gemini-4-neon', flip: ['hands-03'] });
    assert.equal(b.grade.status, 0);
    assert.equal(b.out.false_positive, 1);
    assert.equal(b.out.status, 'trusted');
    assert.equal(b.out.suite_status, 'trusted');

    const st = runVs(['exam', 'status', '--suite', 'hands', '--json'], e.env);
    assert.equal(st.status, 0);
    const s = JSON.parse(st.stdout);
    assert.equal(s.recall, 1);
    assert.ok(s.false_positive <= 1);
    assert.equal(s.status, 'trusted');
    assert.deepEqual(s.models, { 'video-qc': 'claude-opus-5-5', 'video-qc-b': 'gemini-4-neon' });
    const trust = readJson(join(e.libDir, 'data', 'trust.json'));
    assert.equal(trust.suites.hands.by_route['video-qc'].model_readback, 'claude-opus-5-5');
    assert.equal(trust.suites.hands.by_route['video-qc-b'].model_readback, 'gemini-4-neon');
  } finally {
    e.cleanup();
  }
});

test('exam grade：漏报 1 张、编号抄错、读不回模型都不能 trusted', () => {
  const e = setupVisionEnv();
  try {
    const miss = packAndGrade(e, { route: 'video-qc', model: 'claude-opus-5-5', flip: ['hands-01'] });
    assert.equal(miss.out.recall, 0.5);
    assert.equal(miss.out.status, 'untrusted');

    const codes = packAndGrade(e, {
      route: 'video-qc',
      model: 'claude-opus-5-5',
      mutate: (sheet) => {
        sheet.items[0].code = sheet.items[0].code === '1000' ? '1001' : '1000';
      },
    });
    assert.equal(codes.grade.status, 2);
    assert.equal(codes.out.valid, false);
    assert.deepEqual(codes.out.invalid_reasons, ['CODE_MISMATCH']);
    assert.equal(codes.out.status, 'untrusted');

    const unknown = packAndGrade(e, { route: 'video-qc', model: 'unknown' });
    assert.equal(unknown.out.status, 'untrusted');
    assert.equal(unknown.out.model_readback, null);
  } finally {
    e.cleanup();
  }
});

test('exam status：没考过的考卷退出码 2 NO_EXAM_RESULT', () => {
  const e = setupVisionEnv();
  try {
    const st = runVs(['exam', 'status', '--suite', 'motion', '--json'], e.env);
    assert.equal(st.status, 2);
    assert.equal(JSON.parse(st.stdout).code, 'NO_EXAM_RESULT');
  } finally {
    e.cleanup();
  }
});

test('exam run：题目文件被改过就拒考（EXAM_FILE_CHANGED），不带病开考', () => {
  const e = setupVisionEnv();
  try {
    const m = readJson(join(e.libDir, 'data', 'exam-manifest.json'));
    const p = join(e.libDir, 'assets', 'exam', 'grain', 'g1.png');
    writePng(p, syntheticScene(1));
    m.suites.grain = { kind: 'program', defect: 'grain', items: [{ id: 'g1', file: 'assets/exam/grain/g1.png', sha256: '0'.repeat(64), answer: { has_defect: true } }] };
    writeFileSync(join(e.libDir, 'data', 'exam-manifest.json'), JSON.stringify(m));
    const r = runVs(['exam', 'run', '--suite', 'grain', '--json'], e.env);
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).code, 'EXAM_FILE_CHANGED');
  } finally {
    e.cleanup();
  }
});

test('exam run --suite grain / motion：程序题写 trust.json 与 thresholds.json', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv();
  try {
    const m = readJson(join(e.libDir, 'data', 'exam-manifest.json'));
    // 颗粒题：带噪点的 2 张算「有」，平滑的 2 张算「没有」
    const noisy = (seed) => {
      const img = syntheticScene(seed, { width: 256, height: 192 });
      let s = seed * 9973;
      for (let i = 0; i < img.data.length; i += 1) {
        s = (s * 1103515245 + 12345) & 0x7fffffff;
        img.data[i] = Math.max(0, Math.min(255, img.data[i] + ((s % 61) - 30)));
      }
      return img;
    };
    const items = [];
    for (const [name, img, has] of [['n1.png', noisy(1), true], ['n2.png', noisy(2), true], ['c1.png', syntheticScene(1, { width: 256, height: 192 }), false], ['c2.png', syntheticScene(2, { width: 256, height: 192 }), false]]) {
      const p = join(e.libDir, 'assets', 'exam', 'grain', name);
      writePng(p, img);
      items.push({ id: name, file: `assets/exam/grain/${name}`, sha256: sha256File(p), answer: { has_defect: has } });
    }
    m.suites.grain = { kind: 'program', defect: 'grain', items };
    const clipBad = join(e.libDir, 'assets', 'exam', 'motion', 'bad.mp4');
    const clipOk = join(e.libDir, 'assets', 'exam', 'motion', 'ok.mp4');
    generateSmoothClip(clipBad, { frames: 120, flashFrame: 60, audioFreqHz: null });
    generateSmoothClip(clipOk, { frames: 120, audioFreqHz: null });
    m.suites.motion = {
      kind: 'program',
      items: [
        { id: 'bad', file: 'assets/exam/motion/bad.mp4', sha256: sha256File(clipBad), answer: { defects: [{ type: 'flash', frame: 60 }], events: [] } },
        { id: 'ok', file: 'assets/exam/motion/ok.mp4', sha256: sha256File(clipOk), answer: { defects: [], events: [] } },
      ],
    };
    writeFileSync(join(e.libDir, 'data', 'exam-manifest.json'), JSON.stringify(m));

    const g = runVs(['exam', 'run', '--suite', 'grain', '--json'], e.env);
    assert.equal(g.status, 0, g.stderr || g.stdout);
    const gr = JSON.parse(g.stdout);
    assert.equal(gr.recall, 1);
    assert.equal(gr.false_positive, 0);
    assert.ok(gr.margin_ratio > 0.1);
    assert.equal(gr.status, 'trusted');
    const thr = readJson(join(e.libDir, 'data', 'thresholds.json'));
    assert.equal(thr.grain.threshold, gr.threshold);
    assert.equal(thr.grain.calibrated, true);

    const mo = runVs(['exam', 'run', '--suite', 'motion', '--json'], e.env);
    assert.equal(mo.status, 0, mo.stderr || mo.stdout);
    const mr = JSON.parse(mo.stdout);
    assert.equal(mr.recall, 1, JSON.stringify(mr.items));
    assert.equal(mr.false_positive, 0, JSON.stringify(mr.items));
    assert.equal(mr.status, 'trusted');
    const st = JSON.parse(runVs(['exam', 'status', '--suite', 'motion', '--json'], e.env).stdout);
    assert.equal(st.recall, 1);
    assert.equal(st.false_positive, 0);
    assert.equal(st.events_found, 0);
    assert.equal(readJson(join(e.libDir, 'data', 'thresholds.json')).flash.calibrated, true);
    // 考完后逐帧检查真的按已校准阈值跑：噪点图报颗粒缺陷，干净片段自动放行
    const noisyQc = JSON.parse(runVs(['qc-program', '--image', join(e.libDir, 'assets', 'exam', 'grain', 'n1.png'), '--json'], e.env).stdout);
    assert.equal(noisyQc.checks.grain.uncalibrated, false);
    assert.ok(noisyQc.defects.some((d) => d.type === 'grain'));
    const okQc = JSON.parse(runVs(['qc-program', '--video', clipOk, '--json'], e.env).stdout);
    assert.equal(okQc.checks.flash.uncalibrated, false);
    assert.deepEqual(okQc.defects, []);
  } finally {
    e.cleanup();
  }
});

test('预审 P1-1：考过后写出的 thresholds.json 能被逐帧检查认作已校准（节内不放非数值键）', () => {
  const defaults = loadThresholds({ env: { HOME: '/nonexistent', AI_WORKSPACE_LOCAL_VALUES: '/nonexistent/x.json' } }).thresholds;
  const stale = { grain: { threshold: 0.1, calibrated: true, calibrated_by: 'exam grain old' }, flash: { calibrated_by: 'old' } };
  const g = applyGrainCalibration(stale, { threshold: 0.6, status: 'trusted' }, '2026-12-17T00:00:00Z');
  const merged = applyMotionCalibration(g, defaults, { status: 'trusted', testedAt: '2026-12-17T00:00:00Z' });
  const full = { ...defaults, ...merged, grain: { ...defaults.grain, ...merged.grain } };
  for (const item of ['grain', 'flash', 'spike', 'jump', 'cut', 'hold', 'event', 'av', 'edge']) {
    assert.equal(isItemUncalibrated(full, 'library', item), false, `${item} 应为已校准`);
  }
  assert.equal(merged.exam_calibration.grain.status, 'trusted');
  assert.equal(merged.exam_calibration.motion.status, 'trusted');
  const failed = applyMotionCalibration(merged, defaults, { status: 'untrusted', testedAt: 'x' });
  assert.equal(isItemUncalibrated({ ...defaults, ...failed }, 'library', 'flash'), true);
});

test('预审 P2-9：答卷 items 不是数组 → BAD_SCHEMA 退出码 2，该路由记 untrusted，不崩溃', () => {
  const e = setupVisionEnv();
  try {
    const r = packAndGrade(e, {
      route: 'video-qc',
      model: 'claude-opus-5-5',
      mutate: (sheet) => {
        sheet.items = { bad: true };
      },
    });
    assert.equal(r.grade.status, 2, r.grade.stdout + r.grade.stderr);
    assert.deepEqual(r.out.invalid_reasons, ['BAD_SCHEMA']);
    assert.equal(r.out.status, 'untrusted');
  } finally {
    e.cleanup();
  }
});

test('合并前审 P2-6：答卷某题 defects 不是数组 → BAD_SCHEMA 退出码 2，该路由记 untrusted，不报 INTERNAL_ERROR', () => {
  const e = setupVisionEnv();
  try {
    const r = packAndGrade(e, {
      route: 'video-qc',
      model: 'claude-opus-5-5',
      mutate: (sheet) => {
        sheet.items[0].defects = 'x';
      },
    });
    assert.equal(r.grade.status, 2, r.grade.stdout + r.grade.stderr);
    assert.notEqual(r.out.code, 'INTERNAL_ERROR');
    assert.ok(r.out.invalid_reasons.includes('BAD_SCHEMA'));
    assert.equal(r.out.status, 'untrusted');
    const trust = readJson(join(e.libDir, 'data', 'trust.json'));
    assert.equal(trust.suites.hands.by_route['video-qc'].status, 'untrusted');
  } finally {
    e.cleanup();
  }
});

test('考卷和正式验片包用同一句放大说明（考试证明的做法就是正式验片的做法）', () => {
  const e = setupVisionEnv();
  try {
    const exam = JSON.parse(runVs(['exam', 'pack', '--suite', 'hands', '--json'], e.env).stdout);
    const qc = JSON.parse(runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env).stdout);
    const examRules = readJson(join(exam.pack_dir, 'questions.json')).rules;
    const qcRules = readJson(join(qc.pack_dir, 'questions.json')).rules;
    assert.ok(examRules.includes(ZOOM_RULE));
    assert.ok(qcRules.includes(ZOOM_RULE));
  } finally {
    e.cleanup();
  }
});

test('#478 两位验片员同一岗位分开考，不能互相代考', () => {
  const e = setupVisionEnv();
  try {
    for (const model of ['gemini-helium', 'meta/muse-ember-1.1']) {
      const { key, grade, out } = packAndGrade(e, { role: 'qc', route: 'video-qc', model });
      assert.equal(key.role, 'qc');
      assert.equal(grade.status, 0, grade.stdout);
      assert.equal(out.suite_status, model === 'gemini-helium' ? 'untrusted' : 'trusted');
    }
  } finally { e.cleanup(); }
});

test('#478 Muse 判卷和验片接受带前缀、无前缀和大小写变体', () => {
  for (const [gradeName, readback] of [['META/Muse-Ember-1.1', 'muse-ember-1.1'], ['muse-ember-1.1', 'meta/muse-ember-1.1']]) {
    const e = setupVisionEnv();
    try {
      for (const model of ['gemini-helium', gradeName]) {
        const { grade } = packAndGrade(e, { role: 'qc', route: 'video-qc', model });
        assert.equal(grade.status, 0, grade.stdout);
      }
      const call = (sub, ...args) => {
        const r = runVs(['qc', sub, '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--json', ...args], e.env);
        assert.equal(r.status, 0, r.stdout + r.stderr);
        return JSON.parse(r.stdout);
      };
      call('pack', '--stage', 'candidate', '--kind', 'keyframe');
      const vision = join(e.root, 'vision.json');
      writeFileSync(vision, JSON.stringify(perfectVision(readJson(keyPath(e.libDir, 'synth-film', 'S06', 1)))));
      const route = (session_id, harness, model) => ({ ok: true, session_id, current_route: { harness, model } });
      const digests = { make: route('a', 'acp', 'gemini-4-neon'), qc: route('b', 'pi', gradeName) };
      const file = join(e.root, 'digests.json');
      writeFileSync(file, JSON.stringify(digests));
      const rec = call('record', '--vision', vision, '--digests', file, '--verifier-model', readback);
      assert.equal(rec.report.result, 'pending');
      digests.lead = route('c', 'codex', 'gpt-6.3-astra');
      writeFileSync(file, JSON.stringify(digests));
      assert.equal(call('report', '--digests', file).trust.hands, 'trusted');
    } finally { e.cleanup(); }
  }
});

test('#487 双路复标封存、独立分集核验与五类真实出包', t => {
  const e = setupVisionEnv();
  t.after(e.cleanup);
  function cli(...args) {
    const r = runVs([...args, '--json'], e.env);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  }
  const manifest = join(e.libDir, 'data', 'exam-manifest.json');
  const film = join(e.filmDir, 'film.json');
  const shots = join(e.filmDir, 'shots.json');
  const trust = join(e.libDir, 'data', 'trust.json');
  const reviews = join(e.root, 'reviews.json');
  const routes = ['video-qc', 'video-qc-b'];
  const before = readJson(manifest);
  const target = before.suites.hands.items[0];
  writeFileSync(trust, JSON.stringify({ schema: 1, suites: {}, history: [1] }));
  const hash = sha256File(trust);
  writeFileSync(reviews, JSON.stringify(routes.map((route,i) => ({
    route, model: 'review-' + i, sha256: target.sha256, visible_roots: false, has_defect: true,
  }))));
  cli('exam','relabel','--suite','hands','--item',target.id,'--reviews',reviews);
  const m = readJson(manifest);
  const archived = m.suites.hands.items[0];
  assert.equal(archived.status, 'quarantined');
  assert.equal(sha256File(join(e.libDir, archived.file)), target.sha256);
  assert.deepEqual(archived.answer, target.answer);
  assert.equal(sha256File(trust), hash);
  const likeness = 'likeness-synth-series';
  const heroRefAbs = join(e.filmDir, 'refs', 'hero-ref.png');
  writePng(heroRefAbs, syntheticScene(42));
  const filmDoc = readJson(film);
  filmDoc.characters[0].refs = [{ file: 'refs/hero-ref.png', sha256: sha256File(heroRefAbs) }];
  const extraLikenessItems = Array.from({ length: 9 }, (_, idx) => {
    const id = `like-drift-${idx + 2}`;
    const rel = `assets/exam/${likeness}/${id}.png`;
    const abs = join(e.libDir, rel);
    writePng(abs, syntheticScene(100 + idx, { width: 64, height: 64 }));
    return {
      id,
      file: rel,
      sha256: sha256File(abs),
      answer: { has_defect: true },
      source: { type: 'synthetic', character: 'hero' },
    };
  });
  m.suites[likeness] = {
    defect: 'character_drift',
    items: [
      ...m.suites.hands.items.slice(1).map((it) => ({ ...it, source: { ...it.source, character: 'hero' } })),
      ...extraLikenessItems,
    ],
  };
  writeFileSync(manifest, JSON.stringify(m));
  writeFileSync(film, JSON.stringify({ ...filmDoc, canary_version: 1 }));
  const clip = join(e.root, 'sample.mp4');
  if (skipIfCiMissingFfmpeg(t)) return;
  generateSmoothClip(clip, { frames: 24, audioFreqHz: null });
  let attempt = 0;
  for (const suite of ['hands',likeness,'typography','spatial','props']) {
    const paired = !m.suites[suite];
    if (paired) cli('exam','generate','--suite',suite);
    const bank = readJson(manifest).suites[suite];
    for (const split of paired ? ['calibration','holdout'] : [null]) {
      const p = cli('exam','pack','--film',e.filmDir,'--suite',suite,...(split ? ['--split',split] : []));
      const key = examKey(e.libDir, suite, p.pack_id);
      assert.ok(key.items.every(i => i.exam_item !== target.id));
      assert.doesNotMatch(readFileSync(join(p.pack_dir,'questions.json'),'utf8'), /has_defect|exam_item|"pair"/);
      if (paired) {
        assert.equal(key.items.filter(k => k.has_defect).length, key.items.length/2);
        assert.ok(key.items.every(k => bank.items.some(i => i.id === k.exam_item && i.split === split && i.sha256 === k.sha256)));
      }
      const sheet = answerSheet(key);
      for (const i of sheet.items) if (i.defects.length) i.defects[0].type = suite === likeness ? '错主体' : bank.defect;
      const path = join(e.root, 'sheet.json');
      writeFileSync(path, JSON.stringify(sheet));
      function grade(route, model) {
        return cli('exam','grade','--suite',suite,'--vision',path,'--route',route,'--verifier-model',model);
      }
      assert.equal(grade(routes[0],'model-a').suite_status,'untrusted');
      if (!split) assert.equal(grade(routes[1],'vendor/model-a').suite_status,'untrusted');
      assert.equal(grade(routes[1],'model-b').suite_status, split === 'calibration' ? 'untrusted' : 'trusted');
    }
    const doc = readJson(shots);
    Object.assign(doc.shots[0], { hands_visible: suite === 'hands', face_closeup: suite === likeness,
      props: suite === 'props' ? [{ name:'cup' }] : [], shot_type: suite === 'typography' ? 'title_card' : 'wide' });
    writeFileSync(shots, JSON.stringify(doc));
    for (const kind of ['keyframe','video']) {
      cli('qc','pack','--no-program','仅验证考题','--film',e.filmDir,'--shot','S06','--attempt',String(++attempt),'--kind',kind,
        ...(kind === 'video' ? ['--video',clip] : []));
      const key = readJson(keyPath(e.libDir,'synth-film','S06',attempt));
      assert.equal(key.canary.suite, suite);
      assert.notEqual(key.canary.exam_item, target.id);
      if (paired) assert.equal(bank.items.find(i => i.id === key.canary.exam_item).split,'calibration');
    }
  }
});
