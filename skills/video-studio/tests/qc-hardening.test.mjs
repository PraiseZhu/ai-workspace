// 合并前审测（PR #305）成立的 P1/P2：答案目录隔离、漏检回灌的路径与软链防护、重复题、动作题帧号。
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { likenessSuiteName, normalizeSuiteName } from '../scripts/lib/exam.mjs';
import { isInsidePath, writePng } from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { readJson, setupVisionEnv, syntheticHand } from './fixtures/vision/make-vision.mjs';

const text = (r) => `${r.stdout}\n${r.stderr}`;
const manifestOf = (e) => readJson(join(e.libDir, 'data', 'exam-manifest.json'));
const day = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');

function setFilm(e, patch) {
  const p = join(e.filmDir, 'film.json');
  writeFileSync(p, JSON.stringify({ ...readJson(p), ...patch }, null, 2));
}

test('P1-1 isInsidePath：「..pack」这类目录名算在里面；软链按真实路径判断', () => {
  const e = setupVisionEnv();
  try {
    const keys = join(e.libDir, 'data', 'qc-keys');
    mkdirSync(keys, { recursive: true });
    assert.equal(isInsidePath(join(keys, '..pack'), keys), true);
    assert.equal(isInsidePath(join(keys, '..', 'x'), keys), false);
    symlinkSync(keys, join(e.root, 'keys-link'));
    assert.equal(isInsidePath(join(e.root, 'keys-link', 'sub'), keys), true);
  } finally {
    e.cleanup();
  }
});

test('P1-1 考题包不能放进答案目录：--out 用「..pack」目录名或经软链指过去都拒（PACK_LEAKS_KEYS），答案目录里不出现题目', () => {
  const e = setupVisionEnv();
  try {
    const keys = join(e.libDir, 'data', 'qc-keys');
    mkdirSync(keys, { recursive: true });
    const dotdot = runVs(['exam', 'pack', '--suite', 'hands', '--out', join(keys, '..pack'), '--json'], e.env);
    assert.equal(dotdot.status, 3, text(dotdot));
    assert.match(text(dotdot), /PACK_LEAKS_KEYS/);
    assert.equal(existsSync(join(keys, '..pack')), false);

    symlinkSync(keys, join(e.root, 'keys-link'));
    const viaLink = runVs(['exam', 'pack', '--suite', 'hands', '--out', join(e.root, 'keys-link', 'sub'), '--json'], e.env);
    assert.equal(viaLink.status, 3, text(viaLink));
    assert.match(text(viaLink), /PACK_LEAKS_KEYS/);
    assert.equal(existsSync(join(keys, 'sub')), false);
  } finally {
    e.cleanup();
  }
});

test('P1-1 片子代号是「..」时 qc pack 拒绝，答案不会写到 data/<镜头>/', () => {
  const e = setupVisionEnv();
  try {
    setFilm(e, { codename: '..' });
    const r = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
    assert.notEqual(r.status, 0, text(r));
    assert.match(text(r), /INVALID_ID/);
    assert.equal(existsSync(join(e.libDir, 'data', 'S06')), false);
  } finally {
    e.cleanup();
  }
});

test('P1-1 考卷清单里的题目文件经软链指到资料库外 → BAD_MANIFEST，不读不出包', () => {
  const e = setupVisionEnv();
  try {
    const outside = join(e.root, 'outside.png');
    writePng(outside, syntheticHand(5));
    const link = join(e.libDir, 'assets', 'exam', 'hands', 'link.png');
    symlinkSync(outside, link);
    const m = manifestOf(e);
    m.suites.hands.items.push({ id: 'hands-04', file: 'assets/exam/hands/link.png', answer: { has_defect: false } });
    writeFileSync(join(e.libDir, 'data', 'exam-manifest.json'), JSON.stringify(m));
    const r = runVs(['exam', 'pack', '--suite', 'hands', '--json'], e.env);
    assert.equal(r.status, 1, text(r));
    assert.match(text(r), /BAD_MANIFEST/);
  } finally {
    e.cleanup();
  }
});

test('P1-2 考卷名：系列名含「../」、中文或空格时换成一层安全名；已是安全名的不变；--suite 两种写法指同一份', () => {
  assert.equal(likenessSuiteName('synth-series'), 'likeness-synth-series');
  const evil = likenessSuiteName('../../escaped-dir');
  assert.match(evil, /^likeness-[A-Za-z0-9_-]+-[0-9a-f]{8}$/);
  const zh = likenessSuiteName('星河 传说');
  assert.match(zh, /^likeness-s-[0-9a-f]{8}$/);
  assert.equal(normalizeSuiteName('likeness-星河 传说'), zh);
  assert.equal(normalizeSuiteName(zh), zh);
  assert.equal(normalizeSuiteName('hands'), 'hands');
});

test('P1-2 escape add：系列名带「../」时文件只写进 assets/exam/<安全考卷名>/，不出界', () => {
  const e = setupVisionEnv();
  try {
    setFilm(e, { series: '../../escaped-dir' });
    const src = join(e.root, 'face.png');
    writePng(src, syntheticHand(5, { bg: [1, 2, 3] }));
    const r = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', src, '--character', 'hero', '--defect', 'likeness', '--words', '脸不像', '--json'], e.env);
    assert.equal(r.status, 0, text(r));
    const out = JSON.parse(r.stdout);
    assert.equal(out.suite, likenessSuiteName('../../escaped-dir'));
    assert.ok(out.file.startsWith(`assets/exam/${out.suite}/`), out.file);
    assert.equal(existsSync(join(e.root, 'escaped-dir')), false);
    assert.equal(existsSync(join(e.libDir, 'escaped-dir')), false);
  } finally {
    e.cleanup();
  }
});

test('P1-2 中文系列名：escape add 进的考卷能出包，正式验片报告的 trust 用同一个考卷名', () => {
  const e = setupVisionEnv();
  try {
    const heroRefAbs = join(e.filmDir, 'refs', 'hero-ref.png');
    writePng(heroRefAbs, syntheticHand(5, { bg: [99, 88, 77] }));
    const heroSha = createHash('sha256').update(readFileSync(heroRefAbs)).digest('hex');
    const filmOrig = readJson(join(e.filmDir, 'film.json'));
    setFilm(e, {
      series: '星河 传说',
      characters: [{ ...filmOrig.characters[0], refs: [{ file: 'refs/hero-ref.png', sha256: heroSha }] }],
    });
    const shotsPath = join(e.filmDir, 'shots.json');
    const shotsDoc = readJson(shotsPath);
    shotsDoc.shots[0].characters = ['hero'];
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));
    const src = join(e.root, 'face.png');
    writePng(src, syntheticHand(5, { bg: [4, 5, 6] }));
    const add = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', src, '--defect', 'likeness', '--words', '脸不像', '--json'], e.env);
    assert.equal(add.status, 0, text(add));
    const suite = JSON.parse(add.stdout).suite;
    assert.equal(suite, likenessSuiteName('星河 传说'));
    const pack = runVs(['exam', 'pack', '--suite', 'likeness-星河 传说', '--film', e.filmDir, '--json'], e.env);
    assert.equal(pack.status, 0, text(pack));
    assert.equal(JSON.parse(pack.stdout).suite, suite);
    const st = runVs(['exam', 'status', '--suite', 'likeness-星河 传说', '--json'], e.env);
    assert.equal(st.status, 0, text(st));
    assert.equal(JSON.parse(st.stdout).status, 'pending_retest');

    const qc = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
    assert.equal(qc.status, 0, text(qc));
    const key = readJson(join(e.libDir, 'data', 'qc-keys', 'synth-film', 'S06', 'v1', 'key.json'));
    const vision = {
      schema: 1,
      pack_id: key.pack_id,
      items: key.items.map((k) => {
        const defects = k.source === 'canary' ? [{ type: k.canary.defect, where: '放大图 1', note: '' }] : [];
        return { id: k.id, code: k.code, hands: [], defects, pass: defects.length === 0 };
      }),
      answers: (key.question_ids || []).map((id) => ({ id, pass: true, note: '' })),
    };
    writeFileSync(join(e.root, 'v.json'), JSON.stringify(vision));
    for (const [route, model] of [['video-qc', 'claude-opus-5-5'], ['video-qc-b', 'gemini-4-neon']]) {
      const rec = runVs(['qc', 'record', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', join(e.root, 'v.json'), '--verifier-model', model, '--route', route, '--json'], e.env);
      assert.equal(rec.status, 0, text(rec));
    }
    const rep = readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'));
    assert.ok(Object.keys(rep.trust).includes(suite), JSON.stringify(rep.trust));
    assert.equal(rep.trust[suite], 'untrusted', '刚回灌，待重考');
  } finally {
    e.cleanup();
  }
});

test('P1-2 escape add：目标文件名是悬空软链时拒绝（ESCAPE_TARGET_SYMLINK），不跟着软链写到资料库外', () => {
  const e = setupVisionEnv();
  try {
    const src = join(e.root, 'six.png');
    writePng(src, syntheticHand(6, { bg: [7, 8, 9] }));
    // 先算出会用的文件名：escape-<日期>-S06-<sha8>.png
    const sha8 = createHash('sha256').update(readFileSync(src)).digest('hex').slice(0, 8);
    const victim = join(e.root, 'victim.png');
    symlinkSync(victim, join(e.libDir, 'assets', 'exam', 'hands', `escape-${day()}-S06-${sha8}.png`));
    const r = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', src, '--defect', 'hands', '--words', '六根手指', '--json'], e.env);
    assert.equal(r.status, 3, text(r));
    assert.match(text(r), /ESCAPE_TARGET_SYMLINK/);
    assert.equal(existsSync(victim), false, '资料库外没被写');
  } finally {
    e.cleanup();
  }
});

test('P1-2 escape add：考卷目录本身是指到资料库外的软链时拒绝（ESCAPE_TARGET_OUTSIDE），外面不落文件', () => {
  const e = setupVisionEnv();
  try {
    const outsideDir = join(e.root, 'outside-dir');
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, join(e.libDir, 'assets', 'exam', 'grain'));
    const src = join(e.root, 'g.png');
    writePng(src, syntheticHand(5, { bg: [10, 11, 12] }));
    const r = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', src, '--defect', 'grain', '--words', '有颗粒', '--json'], e.env);
    assert.equal(r.status, 3, text(r));
    assert.match(text(r), /ESCAPE_TARGET_OUTSIDE/);
    assert.deepEqual(readdirSync(outsideDir), []);
  } finally {
    e.cleanup();
  }
});

test('P2-3 escape add 命中已有看图题（原答案没有缺陷）：按用户原话改成有缺陷，旧答案进 history，不多留副本', () => {
  const e = setupVisionEnv();
  try {
    const handsDir = join(e.libDir, 'assets', 'exam', 'hands');
    const before = readdirSync(handsDir).sort();
    const src = join(handsDir, 'five.png'); // hands-03，原答案 has_defect:false
    const r = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', src, '--defect', 'hands', '--words', '其实是 4 根手指', '--json'], e.env);
    assert.equal(r.status, 0, text(r));
    const out = JSON.parse(r.stdout);
    assert.equal(out.duplicate, true);
    assert.equal(out.answer_changed, true);
    assert.equal(out.exam_item, 'hands-03');
    const item = manifestOf(e).suites.hands.items.find((i) => i.id === 'hands-03');
    assert.deepEqual(item.answer, { has_defect: true, defect: 'hands_count' });
    assert.deepEqual(item.history[0].answer, { has_defect: false });
    assert.equal(item.history[0].words, '其实是 4 根手指');
    assert.deepEqual(readdirSync(handsDir).sort(), before, '不留没挂进清单的副本');
    assert.equal(readJson(join(e.libDir, 'data', 'trust.json')).suites.hands.status, 'pending_retest');
  } finally {
    e.cleanup();
  }
});

test('P2-3 escape add 同一段视频再登记另一帧的漏检：新帧追加进答案，不丢', () => {
  const e = setupVisionEnv();
  try {
    const clip = join(e.root, 'clip.mp4');
    writeFileSync(clip, Buffer.from('not-really-a-video-but-bytes'));
    const a = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', clip, '--defect', 'flash', '--frame', '20', '--words', '第 20 帧闪', '--json'], e.env);
    assert.equal(a.status, 0, text(a));
    const b = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', clip, '--defect', 'jump', '--frame', '41', '--words', '第 41 帧跳', '--json'], e.env);
    assert.equal(b.status, 0, text(b));
    assert.equal(JSON.parse(b.stdout).duplicate, true);
    const items = manifestOf(e).suites.motion.items;
    assert.equal(items.length, 1);
    assert.deepEqual(items[0].answer.defects, [{ type: 'flash', frame: 20 }, { type: 'jump', frame: 41 }]);
    assert.equal(items[0].history.length, 1);
    assert.equal(readdirSync(join(e.libDir, 'assets', 'exam', 'motion')).length, 1);
  } finally {
    e.cleanup();
  }
});

test('P2-4 escape add 动作类缺陷不带 --frame → MISSING_FRAME，不写任何文件', () => {
  const e = setupVisionEnv();
  try {
    const clip = join(e.root, 'clip.mp4');
    writeFileSync(clip, Buffer.from('bytes'));
    const manifestBefore = readFileSync(join(e.libDir, 'data', 'exam-manifest.json'), 'utf8');
    for (const d of ['motion', 'flash', 'jump', 'motion_distortion']) {
      const r = runVs(['escape', 'add', '--film', e.filmDir, '--shot', 'S06', '--file', clip, '--defect', d, '--words', '动作不对', '--json'], e.env);
      assert.equal(r.status, 1, `${d}: ${text(r)}`);
      assert.match(text(r), /MISSING_FRAME/);
    }
    assert.equal(readFileSync(join(e.libDir, 'data', 'exam-manifest.json'), 'utf8'), manifestBefore);
    assert.equal(existsSync(join(e.libDir, 'assets', 'exam', 'motion')), false);
    assert.equal(existsSync(join(e.libDir, 'data', 'escapes.jsonl')), false);
    assert.equal(existsSync(join(e.libDir, 'data', 'trust.json')), false);
  } finally {
    e.cleanup();
  }
});

test('#487 错主体与镜头契约别名可直接用于验片和返修', async t => {
  const { defectIdOf, defectVocabulary, questionDefectType } = await import('../scripts/lib/qc-vision.mjs');
  for (const alias of ['错主体','主体换人','非本片角色']) {
    assert.ok(defectVocabulary().some(line => line.includes('character_drift') && line.includes(alias)));
    assert.equal(defectIdOf(alias), 'character_drift');
  }
  for (const alias of ['baked_in_screen_text','pseudo_text','screen_gibberish','props.axis'])
    assert.equal(defectIdOf(alias), 'props_continuity');
  for (const tag of ['must','never']) assert.equal(questionDefectType('shot.S06.'+tag+'.1'), 'shot_contract');
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const cfg = readJson(new URL('../config/defects.json', import.meta.url));
  cfg.defects[0].aliases.push('custom_grain');
  const config = join(e.root,'custom.json');
  const report = join(e.root,'report.json');
  writeFileSync(config,JSON.stringify(cfg));
  writeFileSync(report,JSON.stringify({ kind:'keyframe', defects:[{ type:'custom_grain' }] }));
  const res = runVs(['repair','plan','--film',e.filmDir,'--shot','S06','--report',report,'--defects',config,'--json'],e.env);
  assert.equal(res.status,0,text(res));
  assert.equal(JSON.parse(res.stdout).actions[0].defect_id,'grain');
});

test('#487 成对卷禁止单题回灌且不改清单、成绩和文件', t => {
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const data = join(e.libDir, 'data');
  const trust = join(data, 'trust.json');
  writeFileSync(trust, '{"schema":1,"suites":{}}');
  for (const [suite, defect] of [['typography','typography'], ['props','props_continuity'], ['spatial','spatial']]) {
    const gen = runVs(['exam','generate','--suite',suite,'--json'], e.env);
    assert.equal(gen.status, 0, text(gen));
    const snapshot = () => [
      manifestOf(e), readFileSync(trust, 'utf8'), readdirSync(join(e.libDir,'assets','exam',suite)),
      existsSync(join(data,'escapes.jsonl')),
    ];
    const before = snapshot();
    const add = runVs(['escape','add','--film',e.filmDir,'--shot','S06','--file',e.keyframe,
      '--defect',defect,'--words','漏检','--json'], e.env);
    assert.equal(add.status, 3, text(add));
    assert.match(text(add), /PAIR_REQUIRED/);
    assert.deepEqual(snapshot(), before);
    const pack = runVs(['exam','pack','--suite',suite,'--json'], e.env);
    assert.equal(pack.status, 0, text(pack));
  }
});

test('#487 中文系列复标与出卷使用同一个安全卷名', t => {
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const series = '中文系列';
  const name = likenessSuiteName(series);
  const m = manifestOf(e);
  const item = m.suites.hands.items[0];
  m.suites[name] = { items: [item] };
  writeFileSync(join(e.libDir,'data','exam-manifest.json'),JSON.stringify(m));
  const reviews = join(e.root,'labels.json');
  writeFileSync(reviews, JSON.stringify(['video-qc','video-qc-b'].map((route,i) =>
    ({route, model:'independent-'+i, sha256:item.sha256, has_defect:i===0}))));
  const result = runVs(['exam','relabel','--suite','likeness-'+series,'--item',item.id,'--reviews',reviews,'--json'],e.env);
  assert.equal(result.status, 0, text(result));
  assert.equal(manifestOf(e).suites[name].items[0].status, 'quarantined');
});
