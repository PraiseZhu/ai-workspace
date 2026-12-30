// 试片（#291）发现的工具缺口（#331）：像本人考卷与正式验片同源读角色设定、外传模板、冷暖单位、
// 合法重签外传后的范围核对与下单范围门、外传判定不分大小写。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs, writeFixturePreview } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { signGate } from './fixtures/accept/make-film.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv, syntheticHand } from './fixtures/vision/make-vision.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { evaluateRefStats } from '../scripts/lib/qc-program.mjs';

const text = (r) => `${r.stdout}\n${r.stderr}`;

function withTmp(prefix, fn) {
  const tmp = createTempEnv(prefix);
  try {
    return fn(tmp);
  } finally {
    tmp.cleanup();
  }
}

function writeJsonFile(p, data) {
  writeFileSync(p, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// SC1 像本人考卷与正式验片读同一份角色设定
// ---------------------------------------------------------------------------

// 合成的系列考卷：两张「有问题」、两张「没问题」的单人裁图（答案只在清单里）
function addLikenessSuite(e, suite = 'likeness-synth-series') {
  const dir = join(e.libDir, 'assets', 'exam', suite);
  mkdirSync(dir, { recursive: true });
  const m = readJson(join(e.libDir, 'data', 'exam-manifest.json'));
  m.suites[suite] = { kind: 'vision', defect: 'character_drift', required_routes: ['video-qc', 'video-qc-b'], items: [] };
  [
    ['L01', [200, 160, 120], false],
    ['L02', [180, 150, 110], false],
    ['L03', [60, 90, 200], true],
    ['L04', [40, 200, 90], true],
  ].forEach(([id, bg, bad]) => {
    const p = join(dir, `${id}.png`);
    writePng(p, syntheticHand(5, { bg }));
    m.suites[suite].items.push({ id, file: `assets/exam/${suite}/${id}.png`, sha256: sha256File(p), answer: { has_defect: bad }, source: { type: 'synthetic', character: 'char_a' } });
  });
  writeJsonFile(join(e.libDir, 'data', 'exam-manifest.json'), m);
}

// 设定卡里加角色条目（脸型、画风、铁律），正式验片和考卷都要读到它们
function enrichBible(e) {
  const refAbs = join(e.filmDir, 'refs', 'char-a-ref.png');
  writePng(refAbs, syntheticHand(5, { bg: [12, 34, 56] }));
  const p = join(e.filmDir, 'bible.json');
  const bible = readJson(p);
  bible.characters = [
    {
      id: 'char_a',
      name: '甲',
      traits: ['方下巴、红围巾'],
      iron_rules: ['左眉上有一道短疤'],
      never: ['戴眼镜'],
      refs: [{ file: 'refs/char-a-ref.png', sha256: sha256File(refAbs) }],
    },
    { id: 'char_b', name: '乙', traits: ['尖耳朵、蓝眼睛'] },
  ];
  writeJsonFile(p, bible);
  const shotsPath = join(e.filmDir, 'shots.json');
  const shots = readJson(shotsPath);
  shots.shots[0].characters = ['char_a'];
  writeJsonFile(shotsPath, shots);
}

function collectKeys(value, out = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => collectKeys(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      collectKeys(v, out);
    }
  }
  return out;
}

test('SC1 exam pack likeness-<系列> 的角色设定条目与 buildQcPack 给脸部特写镜头的条目逐条相同，包里没有答案', () => {
  const e = setupVisionEnv('vs-pilot-sc1-');
  try {
    enrichBible(e);
    addLikenessSuite(e);

    // 正式验片：S06 是脸部特写镜头
    const qc = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
    assert.equal(qc.status, 0, text(qc));
    const qcQuestions = readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'pack', 'questions.json')).questions;

    const out = join(e.root, 'likeness-pack');
    const pack = runVs(['exam', 'pack', '--suite', 'likeness-synth-series', '--film', e.filmDir, '--out', out, '--json'], e.env);
    assert.equal(pack.status, 0, text(pack));
    const res = JSON.parse(pack.stdout);
    const doc = readJson(join(out, 'questions.json'));
    const settings = doc.character_settings;
    assert.ok(Array.isArray(settings) && settings.length > 0, '考题包要带角色设定条目');
    assert.equal(res.character_settings, settings.length);

    // 设定卡的角色条目和 face.closeup 都在里面
    const sources = settings.map((s) => s.source);
    for (const want of ['hero.silhouette', 'style.flat_cel', 'bible.char_a.1', 'bible.char_a.rule.1', 'bible.char_a.never.1', 'bible.char_b.1', 'film.iron_rule.1', 'film.char.hero.1', 'face.closeup']) {
      assert.ok(sources.includes(want), `缺角色设定条目 ${want}：${sources.join(',')}`);
    }
    // 镜头级条目（手、道具、程序题）不进考卷
    assert.ok(!sources.includes('hands.count'));
    assert.ok(!sources.some((s) => s.startsWith('shot.') || s === 'props.continuity' || s === 'ref_stats'));

    // 逐条相同：正式验片包里同样来源的题，来源、类型、题面与顺序都一样
    const fromQc = qcQuestions
      .filter((q) => sources.includes(q.source))
      .map(({ source, kind, question }) => ({ source, kind, question }));
    const fromExam = settings.map(({ source, kind, question }) => ({ source, kind, question }));
    assert.deepEqual(fromExam, fromQc);

    // 没有答案字段、没有考题出处
    const keys = collectKeys(doc);
    for (const banned of ['has_defect', 'answer', 'truth', 'exam_item', 'sha256', 'source_type']) {
      assert.ok(!keys.has(banned), `考题包不能有 ${banned}`);
    }
    const raw = readFileSync(join(out, 'questions.json'), 'utf8');
    for (const id of ['L01', 'L02', 'L03', 'L04']) assert.ok(!raw.includes(id), `考题包不能露出考题号 ${id}`);

    // 答案只在资料库的答案目录里，并记下设定来自哪部片子
    const key = readJson(join(e.libDir, 'data', 'qc-keys', 'exam', 'likeness-synth-series', `${res.pack_id}.json`));
    assert.equal(key.character_settings_from.film, 'synth-film');
    assert.equal(key.character_settings_from.count, settings.length);
    assert.equal(key.items.filter((k) => k.has_defect === true).length, 2);
  } finally {
    e.cleanup();
  }
});

test('SC1 hands 出包内容不变：没有 character_settings，规则和题型照旧；grain、motion 仍不能出看图包', () => {
  const e = setupVisionEnv('vs-pilot-sc1-hands-');
  try {
    enrichBible(e);
    const out = join(e.root, 'hands-pack');
    const pack = runVs(['exam', 'pack', '--suite', 'hands', '--film', e.filmDir, '--out', out, '--json'], e.env);
    assert.equal(pack.status, 0, text(pack));
    const doc = readJson(join(out, 'questions.json'));
    assert.deepEqual(Object.keys(doc), ['schema', 'pack_id', 'kind', 'suite', 'rules', 'items', 'questions', 'answer_format']);
    assert.equal(doc.character_settings, undefined);
    assert.deepEqual(doc.questions, []);
    assert.equal(doc.rules.length, 9);
    assert.ok(doc.rules[4].startsWith('找出画面里每一只看得见的手'));
    assert.equal(JSON.parse(pack.stdout).character_settings, undefined);

    for (const suite of ['grain', 'motion']) {
      const m = readJson(join(e.libDir, 'data', 'exam-manifest.json'));
      m.suites[suite] = { kind: 'program', items: [{ id: `${suite}-01`, file: 'assets/exam/hands/five.png', answer: {} }] };
      writeJsonFile(join(e.libDir, 'data', 'exam-manifest.json'), m);
      const r = runVs(['exam', 'pack', '--suite', suite, '--json'], e.env);
      assert.equal(r.status, 1, text(r));
      assert.match(text(r), /NOT_VISION_SUITE/);
    }
  } finally {
    e.cleanup();
  }
});

test('SC1 likeness 出包不带 --film → MISSING_FILM；片子不是这个系列 → SERIES_MISMATCH；都不写包', () => {
  const e = setupVisionEnv('vs-pilot-sc1-guard-');
  try {
    addLikenessSuite(e);
    const out = join(e.root, 'p1');
    const noFilm = runVs(['exam', 'pack', '--suite', 'likeness-synth-series', '--out', out, '--json'], e.env);
    assert.equal(noFilm.status, 1, text(noFilm));
    assert.match(text(noFilm), /MISSING_FILM/);

    const film = readJson(join(e.filmDir, 'film.json'));
    writeJsonFile(join(e.filmDir, 'film.json'), { ...film, series: 'other-series' });
    const wrong = runVs(['exam', 'pack', '--suite', 'likeness-synth-series', '--film', e.filmDir, '--out', out, '--json'], e.env);
    assert.equal(wrong.status, 3, text(wrong));
    assert.match(text(wrong), /SERIES_MISMATCH/);
    let packFiles = [];
    try {
      packFiles = readFileSync(join(out, 'questions.json'));
    } catch {
      packFiles = [];
    }
    assert.equal(packFiles.length, 0);
  } finally {
    e.cleanup();
  }
});

// ---------------------------------------------------------------------------
// SC3 / SC6 外传：模板放行 AI 生成图发 Mivo；判定不分大小写
// ---------------------------------------------------------------------------

function egressOf(signing, filmDir, asset, service) {
  const r = signing.runVs(['egress', 'check', '--film', filmDir, '--asset', asset, '--service', service, '--json'], signing.envVerify);
  return { status: r.status, data: JSON.parse(r.stdout || '{}'), raw: r };
}

test('SC3 init 生成的 film.json：characters/、shots/ 的 AI 生成图放行 mivo；refs/photos/ 只放行 mivo；交付包发 google-drive 仍要关卡 3', () => {
  withTmp('vs-pilot-sc3-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'new-film');
    mkdirSync(join(filmDir, '.git'), { recursive: true });
    const init = signing.runVs(['init', '--project', filmDir, '--title', '模板片', '--codename', 'tpl-film', '--json'], signing.envVerify);
    assert.equal(init.status, 0, text(init));

    for (const asset of ['characters/hero/design_v1.png', 'shots/S01/keyframes/S01_first.png', 'shots/S02/stills/still-03.png']) {
      mkdirSync(join(filmDir, asset, '..'), { recursive: true });
      writeFileSync(join(filmDir, asset), asset);
      const ok = egressOf(signing, filmDir, asset, 'mivo');
      assert.equal(ok.status, 0, `${asset} 发 mivo 应放行：${text(ok.raw)}`);
      assert.equal(ok.data.allowed, true);
      const cloud = egressOf(signing, filmDir, asset, 'google-drive');
      assert.equal(cloud.status, 3, `${asset} 发 google-drive 不该放行`);
      assert.equal(cloud.data.code, 'EGRESS_DENIED');
    }

    mkdirSync(join(filmDir, 'refs/photos'), { recursive: true });
    writeFileSync(join(filmDir, 'refs/photos/family-01.jpg'), 'synthetic');
    const photoMivo = egressOf(signing, filmDir, 'refs/photos/family-01.jpg', 'mivo');
    assert.equal(photoMivo.status, 0, text(photoMivo.raw));
    for (const svc of ['google-drive', 'openai', 'Google-Drive']) {
      const photo = egressOf(signing, filmDir, 'refs/photos/family-01.jpg', svc);
      assert.equal(photo.status, 3, `真人照片不能发 ${svc}`);
      assert.equal(photo.data.code, 'EGRESS_DENIED');
    }

    mkdirSync(join(filmDir, 'edit'), { recursive: true });
    writeFileSync(join(filmDir, 'edit', 'delivery-v1.mp4'), 'synthetic\n');
    const delivery = egressOf(signing, filmDir, 'edit/delivery-v1.mp4', 'google-drive');
    assert.equal(delivery.status, 3, text(delivery.raw));
    assert.equal(delivery.data.code, 'EGRESS_DENIED');
    assert.equal(delivery.data.missing_gate, 'g3');
  });
});

test('SC6 大小写不敏感的磁盘：EDIT/Delivery.mp4、服务名 Google-Drive、edit/delivery/ 子目录都按交付包要关卡 3', () => {
  withTmp('vs-pilot-sc6-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    // 片子 film.json 没签名，谁都能加宽规则；交付包发云端仍必须过关卡 3
    const film = readJson(join(filmDir, 'film.json'));
    film.egress_allowlist = [
      { pattern: 'EDIT/**', services: ['Google-Drive', 'google-drive'] },
      { pattern: 'edit/**', services: ['google-drive', 'Google-Drive'] },
      ...film.egress_allowlist,
    ];
    writeJsonFile(join(filmDir, 'film.json'), film);

    const cases = [
      ['EDIT/Delivery.mp4', 'google-drive'],
      ['edit/delivery-v1.mp4', 'Google-Drive'],
      ['edit/delivery/final-4k.mp4', 'google-drive'],
      ['EDIT/Master.mov', 'google-drive'],
    ];
    for (const [asset, svc] of cases) {
      const r = egressOf(signing, filmDir, asset, svc);
      assert.equal(r.status, 3, `${asset} → ${svc} 不过关卡 3 不能外传：${text(r.raw)}`);
      assert.equal(r.data.code, 'EGRESS_DENIED');
      assert.equal(r.data.missing_gate, 'g3', `${asset} → ${svc} 要按交付包要求关卡 3`);
    }

    // 白名单本身按原样匹配：哪条都没命中的大小写写法直接拒绝
    const unmatched = egressOf(signing, filmDir, 'Edit/Delivery/final.mov', 'Google-Drive');
    assert.equal(unmatched.status, 3);
    assert.equal(unmatched.data.code, 'EGRESS_DENIED');

    // 大写的真人照片路径也只能发 mivo
    const photo = egressOf(signing, filmDir, 'REFS/Photos/a.jpg', 'google-drive');
    assert.equal(photo.status, 3);
    assert.match(photo.data.message, /真人照片/);

    // 非交付包照常按白名单走（不受影响）
    mkdirSync(join(filmDir, 'edit'), { recursive: true });
    writeFileSync(join(filmDir, 'edit/edl.json'), '{}');
    const other = egressOf(signing, filmDir, 'edit/edl.json', 'google-drive');
    assert.equal(other.status, 0, text(other.raw));
    assert.equal(other.data.required_gate, null);
  });
});

// ---------------------------------------------------------------------------
// SC4 冷暖单位
// ---------------------------------------------------------------------------

test('SC4 adopt：差值口径（R − B）的冷暖不写进 targets.warmth_rb，另存 warmth_r_minus_b；比值口径照旧', () => {
  withTmp('vs-pilot-sc4-adopt-', (tmp) => {
    const diffProject = join(tmp.root, 'diff');
    mkdirSync(diffProject, { recursive: true });
    const diffList = join(tmp.root, 'diff-list.json');
    writeJsonFile(diffList, {
      shots: [
        { id: 'S01', duration_sec: 2, hero_image: 'S01.jpg', avg_luma: 144.9, warmth_rb: 10.5 },
        { id: 'S02', duration_sec: 2, hero_image: 'S02.jpg', avg_luma: 124.1, warmth_rb: 2.4 },
        { id: 'S03', duration_sec: 2, avg_luma: 30, warmth_rb: -12 },
      ],
    });
    const r = runVs(['adopt', '--project', diffProject, '--asset-list', diffList, '--json'], tmp.env);
    assert.equal(r.status, 0, text(r));
    assert.equal(JSON.parse(r.stdout).warmth_unit, 'diff');
    const shots = readJson(join(diffProject, 'shots.json')).shots;
    for (const [id, v] of [['S01', 10.5], ['S02', 2.4], ['S03', -12]]) {
      const s = shots.find((x) => x.id === id);
      assert.equal(s.targets.warmth_rb, null, `${id} 差值不能当比值写进 warmth_rb`);
      assert.equal(s.targets.warmth_r_minus_b, v);
    }

    // 比值口径（0.5–4 之间）照旧写进 warmth_rb
    const ratioProject = join(tmp.root, 'ratio');
    mkdirSync(ratioProject, { recursive: true });
    const r2 = runVs(['adopt', '--project', ratioProject, '--asset-list', join(FIXTURES_DIR, 'asset-list.json'), '--json'], tmp.env);
    assert.equal(r2.status, 0, text(r2));
    const ratioShots = readJson(join(ratioProject, 'shots.json')).shots;
    assert.deepEqual(ratioShots.map((s) => s.targets.warmth_rb), [1.12, 1.08, 0.96]);
    assert.ok(ratioShots.every((s) => s.targets.warmth_r_minus_b === undefined));

    // 数值看不出口径时可用 --warmth-unit diff 显式说明
    const explicitProject = join(tmp.root, 'explicit');
    mkdirSync(explicitProject, { recursive: true });
    const r3 = runVs(['adopt', '--project', explicitProject, '--asset-list', join(FIXTURES_DIR, 'asset-list.json'), '--warmth-unit', 'diff', '--json'], tmp.env);
    assert.equal(r3.status, 0, text(r3));
    const explicitShots = readJson(join(explicitProject, 'shots.json')).shots;
    assert.ok(explicitShots.every((s) => s.targets.warmth_rb === null));
    assert.deepEqual(explicitShots.map((s) => s.targets.warmth_r_minus_b), [1.12, 1.08, 0.96]);

    const bad = runVs(['adopt', '--project', join(tmp.root, 'bad'), '--asset-list', diffList, '--warmth-unit', 'kelvin', '--json'], tmp.env);
    assert.notEqual(bad.status, 0);
  });
});

test('SC4 evaluateRefStats：同为比值才算 warmth_rb_diff；目标是差值时记「单位不符、未比较」，不出看图确认题', () => {
  const measured = { avg_luma: 120, warmth_rb: 1.5 };

  const same = evaluateRefStats(measured, 120, 1.09, {});
  assert.equal(same.warmth_rb_diff, 0.41);
  assert.equal(same.warmth_exceeded, true);
  assert.equal(same.warmth_compare.compared, true);
  assert.ok(same.vision_questions.some((q) => q.id === 'ref_stats'));

  const diffTarget = evaluateRefStats(measured, 120, 42.9, {});
  assert.equal(diffTarget.warmth_rb_diff, null);
  assert.equal(diffTarget.warmth_exceeded, false);
  assert.equal(diffTarget.flagged, false);
  assert.equal(diffTarget.warmth_compare.compared, false);
  assert.equal(diffTarget.warmth_compare.reason, 'UNIT_MISMATCH');
  assert.match(diffTarget.warmth_compare.note, /单位不符、未比较/);
  assert.deepEqual(diffTarget.vision_questions, []);

  // 数值落在比值区间，但契约写明是差值：同样不比较
  const declared = evaluateRefStats(measured, 120, 2, {}, { targetWarmthUnit: 'diff' });
  assert.equal(declared.warmth_rb_diff, null);
  assert.equal(declared.warmth_compare.reason, 'UNIT_MISMATCH');
  assert.deepEqual(declared.vision_questions, []);

  // 亮度照常比：差值目标不影响亮度那一项出题
  const dark = evaluateRefStats({ avg_luma: 40, warmth_rb: 1.5 }, 120, 42.9, {});
  assert.equal(dark.luma_exceeded, true);
  assert.equal(dark.vision_questions.length, 1);
  assert.equal(dark.vision_questions[0].detail.warmth_rb_diff, null);
});

// ---------------------------------------------------------------------------
// SC5 范围核对：当前指纹被任一有效且带范围的批准覆盖
// ---------------------------------------------------------------------------

test('SC5 关卡 1 签后外传关卡合法重签改了范围：g1 --check-scope 通过；再改 shots.json 没人批 → gate verify --check-scope 与 order add 都拒绝', () => {
  withTmp('vs-pilot-sc5-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    mkdirSync(join(filmDir, 'docs'), { recursive: true });
    writeJsonFile(join(filmDir, 'docs', 'contract-summary-g1.json'), { shots: ['S06', 'S07'] });

    // 关卡 1：契约总表 + 预算
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10, words: '关卡 1 通过' });
    const verifyG1 = () => signing.runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--check-scope', '--json'], signing.envVerify);
    const before = verifyG1();
    assert.equal(before.status, 0, text(before));

    // 外传白名单加一条（改了范围），外传关卡合法重签
    const film = readJson(join(filmDir, 'film.json'));
    film.egress_allowlist = [{ pattern: 'characters/**', services: ['mivo'] }, ...film.egress_allowlist];
    writeJsonFile(join(filmDir, 'film.json'), film);
    const stale = verifyG1();
    assert.equal(stale.status, 2, '重签前范围没人批，g1 --check-scope 要拒绝');
    assert.equal(JSON.parse(stale.stdout).reason, 'SCOPE_MISMATCH');
    signGate(signing, filmDir, 'egress', ['film.json'], { words: '外传重签' });

    const after = verifyG1();
    assert.equal(after.status, 0, text(after));
    const afterData = JSON.parse(after.stdout);
    assert.equal(afterData.gate, 'g1');
    assert.equal(afterData.scope_covered_by.gate, 'egress');

    const scopeCheck = signing.runVs(['scope', '--film', filmDir, '--check', '--json'], signing.envVerify);
    assert.equal(scopeCheck.status, 0, text(scopeCheck));
    assert.equal(JSON.parse(scopeCheck.stdout).covered, true);

    const order1 = signing.runVs(['order', 'add', '--film', filmDir, '--order', 'sc5-ok', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json'], signing.envVerify);
    assert.equal(order1.status, 0, text(order1));

    // 再改 shots.json（时长），没有任何批准覆盖新指纹
    const shotsDoc = readJson(join(filmDir, 'shots.json'));
    shotsDoc.shots[0].duration_sec = Number(shotsDoc.shots[0].duration_sec) + 1;
    writeJsonFile(join(filmDir, 'shots.json'), shotsDoc);

    for (const gate of ['g1', 'egress']) {
      const r = signing.runVs(['gate', 'verify', '--film', filmDir, '--gate', gate, '--check-scope', '--json'], signing.envVerify);
      assert.equal(r.status, 2, `${gate} --check-scope 应拒绝：${text(r)}`);
      assert.equal(JSON.parse(r.stdout).reason, 'SCOPE_MISMATCH');
    }
    const scopeAfter = signing.runVs(['scope', '--film', filmDir, '--check', '--json'], signing.envVerify);
    assert.equal(scopeAfter.status, 2);
    assert.equal(JSON.parse(scopeAfter.stdout).reason, 'SCOPE_MISMATCH');

    const order2 = signing.runVs(['order', 'add', '--film', filmDir, '--order', 'sc5-no', '--shot', 'S06', '--step', 'gen', '--version', '2', '--maker-model', 'm', '--json'], signing.envVerify);
    assert.equal(order2.status, 2, text(order2));
    assert.equal(JSON.parse(order2.stdout).reason, 'SCOPE_MISMATCH');
    const orders = readFileSync(join(filmDir, 'orders.jsonl'), 'utf8');
    assert.ok(!orders.includes('sc5-no'), '被拒的单不能写进 orders.jsonl');

    // 不带 --check-scope 的验签照旧（签名本身仍有效）
    const plain = signing.runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify);
    assert.equal(plain.status, 0, text(plain));
  });
});

test('SC5 无效批准不算覆盖：手写的未签名 scope-v1.json 签的是当前指纹也不放行', () => {
  withTmp('vs-pilot-sc5-forged-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10 });
    const shotsDoc = readJson(join(filmDir, 'shots.json'));
    shotsDoc.shots[0].duration_sec = Number(shotsDoc.shots[0].duration_sec) + 2;
    writeJsonFile(join(filmDir, 'shots.json'), shotsDoc);
    const scope = signing.runVs(['scope', '--film', filmDir, '--json'], signing.envVerify);
    const current = JSON.parse(scope.stdout).scope_sha256;
    writeJsonFile(join(filmDir, 'approvals', 'scope-v1.json'), {
      schema: 1,
      payload: { gate: 'scope', version: 1, decision: 'pass', scope_sha256: current },
    });
    const r = signing.runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--check-scope', '--json'], signing.envVerify);
    assert.equal(r.status, 2, text(r));
    const data = JSON.parse(r.stdout);
    assert.equal(data.reason, 'SCOPE_MISMATCH');
    assert.ok(data.checked.some((c) => c.gate === 'scope' && c.valid === false));
  });
});

function signScopeGate(signing, filmDir, words) {
  const req = signing.runVs(['gate', 'request', '--film', filmDir, '--gate', 'scope', '--json'], signing.envVerify);
  assert.equal(req.status, 0, text(req));
  const { request_path: requestPath } = JSON.parse(req.stdout);
  const signed = signing.runVs(['gate', 'sign', '--request', requestPath, '--decision', 'pass', '--words', words, '--json'], signing.envSign);
  assert.equal(signed.status, 0, text(signed));
}

test('SC5 签过「改范围」关卡（scope）的片子：范围核对、验 scope 关卡、下单都通过，不会无限递归；再改 shots.json 没人批 → 都拒绝', () => {
  withTmp('vs-pilot-sc5-scope-gate-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10 });
    bumpShot(filmDir, 1); // 改范围，走「改范围」关卡重签
    signScopeGate(signing, filmDir, '范围通过');

    const run = (args) => signing.runVs(args, signing.envVerify);
    const checks = () => ({
      scope: run(['scope', '--film', filmDir, '--check', '--json']),
      gateScope: run(['gate', 'verify', '--film', filmDir, '--gate', 'scope', '--json']),
      g1: run(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--check-scope', '--json']),
    });
    for (const [name, r] of Object.entries(checks())) {
      assert.equal(r.status, 0, `${name} 应通过：${text(r)}`);
    }
    assert.equal(JSON.parse(run(['scope', '--film', filmDir, '--check', '--json']).stdout).covered, true);
    assert.equal(JSON.parse(run(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--check-scope', '--json']).stdout).scope_covered_by.gate, 'scope');
    const order1 = run(['order', 'add', '--film', filmDir, '--order', 'scope-ok', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json']);
    assert.equal(order1.status, 0, text(order1));

    bumpShot(filmDir, 1); // 又改了范围，没人批
    for (const [name, r] of Object.entries(checks())) {
      assert.equal(r.status, 2, `${name} 应拒绝：${text(r)}`);
      assert.equal(JSON.parse(r.stdout).reason, 'SCOPE_MISMATCH', name);
    }
    const order2 = run(['order', 'add', '--film', filmDir, '--order', 'scope-no', '--shot', 'S06', '--step', 'gen', '--version', '2', '--maker-model', 'm', '--json']);
    // 预算对账会逐份验最新批准，scope 关卡验签本身带范围核对，所以这里先在对账一步被挡（和 main 相同）
    assert.equal(order2.status, 3, text(order2));
    const order2Data = JSON.parse(order2.stdout);
    assert.ok(
      order2Data.reconciliation_errors.some((e) => e.gate === 'scope' && e.reason === 'SCOPE_MISMATCH'),
      text(order2),
    );
    assert.ok(!readFileSync(join(filmDir, 'orders.jsonl'), 'utf8').includes('scope-no'), '被拒的单不能写进 orders.jsonl');
  });
});

function bumpShot(filmDir, delta) {
  const doc = readJson(join(filmDir, 'shots.json'));
  doc.shots[0].duration_sec = Number(doc.shots[0].duration_sec) + delta;
  writeJsonFile(join(filmDir, 'shots.json'), doc);
}

function scopeRejected(signing, filmDir) {
  const out = {};
  for (const gate of ['g0', 'g1']) {
    const r = signing.runVs(['gate', 'verify', '--film', filmDir, '--gate', gate, '--check-scope', '--json'], signing.envVerify);
    out[gate] = r.status === 0 ? 'ok' : JSON.parse(r.stdout).reason;
  }
  const sc = signing.runVs(['scope', '--film', filmDir, '--check', '--json'], signing.envVerify);
  out.scope = sc.status === 0 ? 'ok' : JSON.parse(sc.stdout).reason;
  return out;
}

test('SC5 退回旧范围不算覆盖：关卡 0 签 A、关卡 1 签 B 之后把 shots.json 退回 A，--check-scope、scope --check、order add 都拒绝', () => {
  withTmp('vs-pilot-sc5-rollback-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    grantSignedBudget(filmDir, signing, { gate: 'g0', images: null, videos: null, videoSec: null, words: '关卡 0' });
    bumpShot(filmDir, 1); // 范围 B
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10, words: '关卡 1' });
    assert.deepEqual(scopeRejected(signing, filmDir), { g0: 'ok', g1: 'ok', scope: 'ok' });

    bumpShot(filmDir, -1); // 退回关卡 0 签过的范围 A
    assert.deepEqual(scopeRejected(signing, filmDir), { g0: 'SCOPE_MISMATCH', g1: 'SCOPE_MISMATCH', scope: 'SCOPE_MISMATCH' });
    const order = signing.runVs(['order', 'add', '--film', filmDir, '--order', 'rb-1', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json'], signing.envVerify);
    assert.equal(order.status, 2, text(order));
    assert.equal(JSON.parse(order.stdout).reason, 'SCOPE_MISMATCH');
  });
});

test('SC5 同一关卡新版本取代旧版本：g1-v1 签 A、g1-v2 签 B 后退回 A → 拒绝', () => {
  withTmp('vs-pilot-sc5-supersede-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10 });
    bumpShot(filmDir, 1);
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10 });
    assert.equal(scopeRejected(signing, filmDir).scope, 'ok');
    bumpShot(filmDir, -1);
    assert.equal(scopeRejected(signing, filmDir).scope, 'SCOPE_MISMATCH');
    assert.equal(scopeRejected(signing, filmDir).g1, 'SCOPE_MISMATCH');
  });
});

test('SC5 外传重签后把 film.json 退回旧白名单：最新的外传批准失效，旧的关卡 1 批准不能顶上 → 拒绝', () => {
  withTmp('vs-pilot-sc5-egress-revert-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10 });
    const original = readFileSync(join(filmDir, 'film.json'), 'utf8');
    const film = JSON.parse(original);
    film.egress_allowlist = film.egress_allowlist.filter((r) => r.pattern !== 'series/**'); // 收紧
    writeJsonFile(join(filmDir, 'film.json'), film);
    signGate(signing, filmDir, 'egress', ['film.json'], { words: '外传收紧' });
    assert.equal(scopeRejected(signing, filmDir).g1, 'ok');
    writeFileSync(join(filmDir, 'film.json'), original); // 退回关卡 1 时的宽白名单
    assert.deepEqual(scopeRejected(signing, filmDir), { g0: 'APPROVAL_FILE_MISSING', g1: 'SCOPE_MISMATCH', scope: 'SCOPE_MISMATCH' });
  });
});

test('SC5 片子侧删掉最新批准（副本里还有）想让旧批准顶上 → 拒绝；「要改」的签名决定不挡也不算覆盖', () => {
  withTmp('vs-pilot-sc5-deleted-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    grantSignedBudget(filmDir, signing, { gate: 'g0', images: null, videos: null, videoSec: null });
    bumpShot(filmDir, 1);
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10 });
    bumpShot(filmDir, -1);
    rmSync(join(filmDir, 'approvals', 'g1-v1.json'));
    assert.equal(scopeRejected(signing, filmDir).scope, 'SCOPE_MISMATCH');

    // 另一部片子：关卡 2 签「要改」不影响关卡 1 覆盖当前范围
    const film2 = join(tmp.root, 'film2');
    cpSync(join(FIXTURES_DIR, 'film-sample'), film2, { recursive: true });
    const f2 = readJson(join(film2, 'film.json'));
    writeJsonFile(join(film2, 'film.json'), { ...f2, codename: 'synth-film-2' });
    grantSignedBudget(film2, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10 });
    const req = JSON.parse(signing.runVs(['gate', 'request', '--film', film2, '--gate', 'g2', '--file', writeFixturePreview(film2), '--json'], signing.envVerify).stdout);
    const change = signing.runVs(['gate', 'sign', '--request', req.request_path, '--decision', 'change', '--words', '要改', '--json'], signing.envSign);
    assert.equal(change.status, 0, text(change));
    assert.equal(scopeRejected(signing, film2).scope, 'ok');
  });
});

function signChange(signing, filmDir, gate, extraArgs = []) {
  const media = ['g0', 'g2', 'g3', 'budget'].includes(gate) ? ['--file', writeFixturePreview(filmDir)] : [];
  const req = signing.runVs(['gate', 'request', '--film', filmDir, '--gate', gate, ...media, ...extraArgs, '--json'], signing.envVerify);
  assert.equal(req.status, 0, text(req));
  const signed = signing.runVs(['gate', 'sign', '--request', JSON.parse(req.stdout).request_path, '--decision', 'change', '--words', '要改', '--json'], signing.envSign);
  assert.equal(signed.status, 0, text(signed));
  return JSON.parse(signed.stdout);
}

function localRenderOrder(signing, filmDir, id, version = 1) {
  return signing.runVs(['order', 'add', '--film', filmDir, '--order', id, '--shot', 'S07', '--step', 'render', '--version', String(version), '--service', 'local', '--capability', 'local.threejs', '--route', 'local.threejs', '--maker-model', 'm', '--json'], signing.envVerify);
}

test('SC5 「要改」不丢整关：egress-v1 pass 收紧成 B、egress-v2 签「要改」→ 留在 B 放行；退回关卡 1 的宽白名单 A → 拒绝', () => {
  withTmp('vs-pilot-sc5-change-egress-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10 });
    const wide = readFileSync(join(filmDir, 'film.json'), 'utf8');
    const film = JSON.parse(wide);
    film.egress_allowlist = film.egress_allowlist.filter((r) => r.pattern !== 'series/**');
    writeJsonFile(join(filmDir, 'film.json'), film);
    signGate(signing, filmDir, 'egress', ['film.json'], { words: '外传收紧' });
    signChange(signing, filmDir, 'egress', ['--file', 'film.json']);

    assert.deepEqual(scopeRejected(signing, filmDir), { g0: 'APPROVAL_FILE_MISSING', g1: 'ok', scope: 'ok' });
    const covered = JSON.parse(signing.runVs(['scope', '--film', filmDir, '--check', '--json'], signing.envVerify).stdout);
    assert.deepEqual([covered.by.gate, covered.by.version], ['egress', 1]);
    const ok = signing.runVs(['order', 'add', '--film', filmDir, '--order', 'chg-ok', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json'], signing.envVerify);
    assert.equal(ok.status, 0, text(ok));

    writeFileSync(join(filmDir, 'film.json'), wide); // 退回已被外传批准取代的宽白名单
    assert.deepEqual(scopeRejected(signing, filmDir), { g0: 'APPROVAL_FILE_MISSING', g1: 'SCOPE_MISMATCH', scope: 'SCOPE_MISMATCH' });
    const no = signing.runVs(['order', 'add', '--film', filmDir, '--order', 'chg-no', '--shot', 'S06', '--step', 'gen', '--version', '2', '--maker-model', 'm', '--json'], signing.envVerify);
    assert.equal(no.status, 2, text(no));
    assert.equal(JSON.parse(no.stdout).reason, 'SCOPE_MISMATCH');
  });
});

test('SC5 「要改」不丢整关：g0 签 A、g1-v1 签 B、g1-v2 签「要改」→ B 放行；退回 A → 拒绝（含本地渲染下单）', () => {
  withTmp('vs-pilot-sc5-change-g1-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    grantSignedBudget(filmDir, signing, { gate: 'g0', images: null, videos: null, videoSec: null });
    bumpShot(filmDir, 1); // 范围 B
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10 });
    signChange(signing, filmDir, 'g1');

    // gate verify --gate g1 验的是最新一版（「要改」），本来就不放行；范围核对看的是 g1-v1
    assert.deepEqual(scopeRejected(signing, filmDir), { g0: 'ok', g1: 'DECISION_NOT_PASS', scope: 'ok' });
    const okLocal = localRenderOrder(signing, filmDir, 'chg-local-ok');
    assert.equal(okLocal.status, 0, text(okLocal));

    bumpShot(filmDir, -1); // 退回关卡 0 签过的 A
    assert.deepEqual(scopeRejected(signing, filmDir), { g0: 'SCOPE_MISMATCH', g1: 'DECISION_NOT_PASS', scope: 'SCOPE_MISMATCH' });
    const noLocal = localRenderOrder(signing, filmDir, 'chg-local-no', 2);
    assert.equal(noLocal.status, 2, text(noLocal));
    assert.equal(JSON.parse(noLocal.stdout).reason, 'SCOPE_MISMATCH');
  });
});

test('SC5 「要改」不丢整关：budget-v1 pass、budget-v2 签「要改」→ 范围仍由 budget-v1 覆盖，可以下单；改 shots.json 后拒绝', () => {
  withTmp('vs-pilot-sc5-change-budget-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    grantSignedBudget(filmDir, signing, { gate: 'budget', images: 10, videos: 5, videoSec: 25, videoModel: 'minimax-h3' });
    signChange(signing, filmDir, 'budget', ['--images', '10']);

    const sc = signing.runVs(['scope', '--film', filmDir, '--check', '--json'], signing.envVerify);
    assert.equal(sc.status, 0, text(sc));
    assert.deepEqual([JSON.parse(sc.stdout).by.gate, JSON.parse(sc.stdout).by.version], ['budget', 1]);
    const ok = signing.runVs(['order', 'add', '--film', filmDir, '--order', 'bud-ok', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json'], signing.envVerify);
    assert.equal(ok.status, 0, text(ok));

    bumpShot(filmDir, 1);
    const no = signing.runVs(['order', 'add', '--film', filmDir, '--order', 'bud-no', '--shot', 'S06', '--step', 'gen', '--version', '2', '--maker-model', 'm', '--json'], signing.envVerify);
    assert.equal(no.status, 2, text(no));
    assert.equal(JSON.parse(no.stdout).reason, 'SCOPE_MISMATCH');
  });
});

test('SC5 「要改」批准的副本被改或被删：scope --check、--check-scope、本地渲染下单都拒绝（和付费下单一致）', () => {
  for (const mode of ['tamper', 'delete']) {
    withTmp(`vs-pilot-sc5-change-replica-${mode}-`, (tmp) => {
      const signing = createTestSigningEnv(tmp.root, tmp.env);
      const filmDir = join(tmp.root, 'film');
      cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
      grantSignedBudget(filmDir, signing, { gate: 'g0', images: 10, videos: 2, videoSec: 10 });
      const signed = signChange(signing, filmDir, 'g2');
      assert.equal(scopeRejected(signing, filmDir).scope, 'ok', mode);

      if (mode === 'tamper') writeFileSync(signed.replica_path, `${readFileSync(signed.replica_path, 'utf8')} `);
      else rmSync(signed.replica_path);
      assert.deepEqual(scopeRejected(signing, filmDir), { g0: 'SCOPE_MISMATCH', g1: 'APPROVAL_FILE_MISSING', scope: 'SCOPE_MISMATCH' }, mode);
      const local = localRenderOrder(signing, filmDir, `rep-${mode}`);
      assert.notEqual(local.status, 0, `${mode}：${text(local)}`);
      const paid = signing.runVs(['order', 'add', '--film', filmDir, '--order', `paid-${mode}`, '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json'], signing.envVerify);
      assert.notEqual(paid.status, 0, `${mode}：${text(paid)}`);
      const ordersPath = join(filmDir, 'orders.jsonl');
      const orders = existsSync(ordersPath) ? readFileSync(ordersPath, 'utf8') : '';
      assert.ok(!orders.includes(`rep-${mode}`) && !orders.includes(`paid-${mode}`), mode);
    });
  }
});

test('SC4 冷暖：写了认不出的单位不按比值比；adopt 遇到认不出的单位报错', () => {
  const r = evaluateRefStats({ avg_luma: 100, warmth_rb: 1.5 }, 100, 2, {}, { targetWarmthUnit: 'kelvin' });
  assert.equal(r.warmth_rb_diff, null);
  assert.equal(r.warmth_compare.reason, 'UNIT_MISMATCH');
  assert.equal(r.warmth_compare.target_unit, 'unknown');
  assert.deepEqual(r.vision_questions, []);
  withTmp('vs-pilot-sc4-badunit-', (tmp) => {
    const list = join(tmp.root, 'list.json');
    writeJsonFile(list, { warmth_rb_unit: 'kelvin', shots: [{ id: 'S01', duration_sec: 2, warmth_rb: 2 }] });
    mkdirSync(join(tmp.root, 'p'), { recursive: true });
    const a = runVs(['adopt', '--project', join(tmp.root, 'p'), '--asset-list', list, '--json'], tmp.env);
    assert.equal(a.status, 1, text(a));
    assert.match(text(a), /INVALID_WARMTH_UNIT/);
    writeJsonFile(list, { shots: [{ id: 'S01', duration_sec: 2, warmth_rb: 2, warmth_rb_unit: 'dif' }] });
    const b = runVs(['adopt', '--project', join(tmp.root, 'p'), '--asset-list', list, '--json'], tmp.env);
    assert.equal(b.status, 1, text(b));
    assert.match(text(b), /INVALID_WARMTH_UNIT/);
  });
});

// ---------------------------------------------------------------------------
// SC8 对照图不拖累本镜结论
// ---------------------------------------------------------------------------

const SC8_TRUSTED = {
  kind: 'vision',
  status: 'trusted',
  by_route: {
    'video-qc': { status: 'trusted', model_readback: 'claude-opus-5-5' },
    'video-qc-b': { status: 'trusted', model_readback: 'gemini-4-neon' },
  },
};

function sc8Setup() {
  const e = setupVisionEnv('vs-pilot-sc8-');
  const res = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
  assert.equal(res.status, 0, text(res));
  const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
  const dir = join(e.filmDir, 'qc', 'S06', 'v1');
  writeJsonFile(join(dir, 'program.json'), { schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', pass: true, auto_pass: true, defects: [], suspicious_frames: [] });
  mkdirSync(join(e.libDir, 'data'), { recursive: true });
  writeJsonFile(join(e.libDir, 'data', 'trust.json'), {
    schema: 1,
    suites: { hands: SC8_TRUSTED, grain: { kind: 'program', status: 'trusted' }, 'likeness-synth-series': SC8_TRUSTED },
  });
  return { e, key, questions: readJson(join(dir, 'pack', 'questions.json')) };
}

function sc8Record(e, vision, model, route) {
  const p = join(e.root, `vision-${route}-${Math.random().toString(16).slice(2)}.json`);
  writeJsonFile(p, vision);
  const r = runVs(['qc', 'record', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', p, '--verifier-model', model, '--route', route, '--json'], e.env);
  return { r, out: r.stdout ? JSON.parse(r.stdout) : null };
}

test('SC8 出包规则写明题目只针对本镜条目、答「不过」要写 items；包里不标对照图', () => {
  const { e, key, questions } = sc8Setup();
  try {
    const rule = questions.rules.find((x) => x.startsWith('answers 逐题作答'));
    assert.match(rule, /题目只针对本镜条目/);
    assert.match(rule, /items 写出不满足的条目编号/);
    // 不能让验片员因为「只针对本镜」就少查条目缺陷（#291 实测：那样写会大量漏判对照图）
    assert.match(rule, /每个条目的缺陷照常逐个查、写进它自己的 defects/);
    const allRules = questions.rules.join('\n');
    assert.ok(!/不属于本镜|非本镜|只[^。；\n]*报缺陷|不计入/.test(allRules), allRules);
    assert.ok(!/不属于本镜|非本镜|只[^。；\n]*报缺陷|不计入/.test(JSON.stringify(questions)));
    assert.ok(questions.answer_format.answers.every((a) => Array.isArray(a.items)));
    const raw = JSON.stringify(questions);
    assert.ok(!/canary|对照图/i.test(raw), '包里不能点明对照图');
    assert.equal(key.answer_items, true);
  } finally {
    e.cleanup();
  }
});

test('SC8 题目答「不过」只因对照图 → 不进本镜 defects；答「不过」指向本镜条目 → 进；没写 items → 报告无效；漏判对照图仍 CANARY_MISSED', () => {
  const { e, key } = sc8Setup();
  try {
    const canaryId = key.items.find((k) => k.source === 'canary').id;
    const inputId = key.items.find((k) => k.source === 'input').id;
    const qid = key.question_ids[0];
    const answersWith = (fail) => key.question_ids.map((id) => (id === qid ? { id, ...fail } : { id, pass: true, items: [], note: '' }));

    // 1) 只因对照图答「不过」：两位验片员都这样答，本镜仍 pass
    const canaryOnly = { ...perfectVision(key), answers: answersWith({ pass: false, items: [canaryId], note: `${canaryId} 是平涂` }) };
    assert.equal(sc8Record(e, canaryOnly, 'claude-opus-5-5', 'video-qc').r.status, 0);
    assert.equal(sc8Record(e, canaryOnly, 'gemini-4-neon', 'video-qc-b').r.status, 0);
    const rep = readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'));
    assert.equal(rep.result, 'pass', JSON.stringify(rep.defects));
    assert.deepEqual(rep.defects, []);

    // repair plan 读同一份报告：没有缺陷可修
    const plan = runVs(['repair', 'plan', '--film', e.filmDir, '--shot', 'S06', '--json'], e.env);
    assert.equal(plan.status, 0, text(plan));
    assert.equal(JSON.parse(plan.stdout).status, 'no_defects', plan.stdout);

    // 2) 同一道题既点了对照图也点了本镜条目：只留本镜条目
    const mixed = { ...perfectVision(key), answers: answersWith({ pass: false, items: [canaryId, inputId], note: '两张都是平涂' }) };
    assert.equal(sc8Record(e, mixed, 'claude-opus-5-5', 'video-qc').r.status, 0);
    const rep2 = readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'));
    assert.equal(rep2.result, 'fail');
    const qd = rep2.defects.find((d) => d.question === qid);
    assert.deepEqual(qd.items, [inputId]);

    // 3) 答「不过」却不写 items：报告无效（BAD_SCHEMA）
    const noItems = { ...perfectVision(key), answers: answersWith({ pass: false, note: '有一张平涂' }) };
    const bad = sc8Record(e, noItems, 'claude-opus-5-5', 'video-qc');
    assert.equal(bad.r.status, 2, text(bad.r));
    assert.equal(bad.out.reason, 'BAD_SCHEMA');

    // 4) 对照图没报出缺陷：仍 CANARY_MISSED（判法不变）
    const missed = perfectVision(key);
    missed.answers = answersWith({ pass: true, items: [], note: '' });
    missed.items = missed.items.map((it) => (it.id === canaryId ? { ...it, defects: [], pass: true } : it));
    const m = sc8Record(e, missed, 'claude-opus-5-5', 'video-qc');
    assert.equal(m.r.status, 2, text(m.r));
    assert.equal(m.out.reason, 'CANARY_MISSED');
  } finally {
    e.cleanup();
  }
});

test('SC5 改过的新批准不能把自己藏起来：把签名时间改早、把范围改成 null、换成软链，旧批准都不能顶上', () => {
  withTmp('vs-pilot-sc5-tamper-', (tmp) => {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const tamperings = {
      backdate: (doc) => ({ ...doc, payload: { ...doc.payload, signed_at: '2000-01-01T00:00:00.000Z' } }),
      nullscope: (doc) => ({ ...doc, payload: { ...doc.payload, scope_sha256: null } }),
    };
    for (const name of [...Object.keys(tamperings), 'symlink']) {
      const filmDir = join(tmp.root, `film-${name}`);
      cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
      const f = readJson(join(filmDir, 'film.json'));
      writeJsonFile(join(filmDir, 'film.json'), { ...f, codename: `synth-${name}` });
      grantSignedBudget(filmDir, signing, { gate: 'g0', images: null, videos: null, videoSec: null });
      bumpShot(filmDir, 1);
      grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 2, videoSec: 10 });
      bumpShot(filmDir, -1); // 退回关卡 0 的范围
      const g1Path = join(filmDir, 'approvals', 'g1-v1.json');
      if (name === 'symlink') {
        const real = join(tmp.root, `g1-real-${name}.json`);
        writeFileSync(real, readFileSync(g1Path));
        rmSync(g1Path);
        symlinkSync(real, g1Path);
      } else {
        writeJsonFile(g1Path, tamperings[name](readJson(g1Path)));
      }
      const res = scopeRejected(signing, filmDir);
      assert.equal(res.scope, 'SCOPE_MISMATCH', `${name}：${JSON.stringify(res)}`);
      assert.equal(res.g0, 'SCOPE_MISMATCH', `${name}：${JSON.stringify(res)}`);
    }
  });
});
