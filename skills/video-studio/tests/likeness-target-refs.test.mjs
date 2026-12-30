import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  CHARACTER_REF_RULE,
  resolveCharacterReferences,
} from '../scripts/lib/contract.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { decodePng, writePng } from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import {
  keyPath,
  perfectVision,
  readJson,
  setupVisionEnv,
  syntheticHand,
  syntheticScene,
} from './fixtures/vision/make-vision.mjs';

const SUITE = 'likeness-synth-series';

function writeJson(p, data) {
  writeFileSync(p, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function writeRefImage(filmDir, rel, seed) {
  const abs = join(filmDir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writePng(abs, syntheticScene(seed, { width: 96, height: 96 }));
  return { file: rel, sha256: sha256File(abs), abs };
}

function setupLikenessFilm(t) {
  const e = setupVisionEnv('vs-likeness-refs-');
  t.after(e.cleanup);

  const refEIndep = writeRefImage(e.filmDir, 'refs/e-sheet.png', 11);
  const refESameSha = writeRefImage(e.filmDir, 'refs/e-same-sha.png', 12);
  const refESameSourceFile = writeRefImage(e.filmDir, 'refs/e-same-file.png', 13);
  const refESameSourceSha = writeRefImage(e.filmDir, 'refs/e-same-src-sha.png', 14);
  const refFIndep = writeRefImage(e.filmDir, 'refs/f-sheet.png', 21);

  const biblePath = join(e.filmDir, 'bible.json');
  const bible = readJson(biblePath);
  bible.characters = [
    {
      id: 'E',
      name: '小艾',
      design: '圆眼睛、齐刘海短发',
      refs: [
        { file: refESameSha.file, sha256: refESameSha.sha256 },
        { file: refEIndep.file, sha256: refEIndep.sha256 },
      ],
    },
    {
      id: 'F',
      name: '大明',
      design: '浓眉方下巴',
      approved_refs: [{ path: refFIndep.file, sha256: refFIndep.sha256 }],
    },
    {
      id: 'G',
      name: '无图配角',
      design: '灰色围巾',
    },
  ];
  writeJson(biblePath, bible);

  const filmPath = join(e.filmDir, 'film.json');
  const film = readJson(filmPath);
  film.characters = [
    {
      id: 'E',
      name: '小艾',
      refs: [
        { file: refESameSourceFile.file, sha256: refESameSourceFile.sha256 },
        { file: 'refs/unsigned-ignored.png' },
      ],
      approved_refs: [{ path: refESameSourceSha.file, sha256: refESameSourceSha.sha256 }],
    },
    { id: 'F', name: '大明' },
    { id: 'G', name: '无图配角' },
  ];
  writeJson(filmPath, film);

  const shotsPath = join(e.filmDir, 'shots.json');
  const shots = readJson(shotsPath);
  shots.shots[0].characters = ['E'];
  shots.shots[1].characters = ['G'];
  writeJson(shotsPath, shots);

  // S07 准备一张静帧和 program.json 供非特写镜头出包测试
  const s07Kf = join(e.filmDir, 'shots', 'S07', 'keyframes', 'S07_first.png');
  writePng(s07Kf, syntheticScene(31));
  const s07QcDir = join(e.filmDir, 'qc', 'S07', 'v1');
  mkdirSync(s07QcDir, { recursive: true });
  writeJson(join(s07QcDir, 'program.json'), {
    schema: 1,
    shot: 'S07',
    attempt: 1,
    kind: 'keyframe',
    pass: true,
    auto_pass: false,
    defects: [],
    suspicious_frames: [],
  });

  return {
    ...e,
    refs: { refEIndep, refESameSha, refESameSourceFile, refESameSourceSha, refFIndep },
    s07Kf,
  };
}

function writeLikenessManifest(libDir, items) {
  const mPath = join(libDir, 'data', 'exam-manifest.json');
  const m = readJson(mPath);
  m.suites[SUITE] = {
    kind: 'vision',
    defect: 'character_drift',
    required_routes: ['video-qc', 'video-qc-b'],
    items,
  };
  writeJson(mPath, m);
}

function writeExamAsset(libDir, name, seedOrPath) {
  const rel = `assets/exam/${SUITE}/${name}`;
  const abs = join(libDir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  if (typeof seedOrPath === 'string') {
    copyFileSync(seedOrPath, abs);
  } else {
    writePng(abs, syntheticScene(seedOrPath, { width: 96, height: 96 }));
  }
  return { file: rel, sha256: sha256File(abs), abs };
}

test('SC1 likeness 考卷：每题写明目标角色、包内对照图指纹相符、同角色固定对照图、剔除三类同源图且不漏答案与路径', (t) => {
  const fx = setupLikenessFilm(t);
  const { refEIndep, refESameSha, refESameSourceFile, refESameSourceSha, refFIndep } = fx.refs;

  // 4 道考题：
  // L01: 字节直接等同于 refESameSha（同 item.sha256）
  const a1 = writeExamAsset(fx.libDir, 'L01.png', refESameSha.abs);
  // L02: 裁图字节不同，但 source.file 与 refESameSourceFile 相同（同来源文件），且按角色名「小艾」引用
  const a2 = writeExamAsset(fx.libDir, 'L02.png', 52);
  // L03: 裁图字节与路径都不同，但 source.sha256 与 refESameSourceSha 相同（同来源 sha256）
  const a3 = writeExamAsset(fx.libDir, 'L03.png', 53);
  // L04: 角色 F 的走样题
  const a4 = writeExamAsset(fx.libDir, 'L04.png', 54);

  writeLikenessManifest(fx.libDir, [
    {
      id: 'L01',
      file: a1.file,
      sha256: a1.sha256,
      answer: { has_defect: false },
      source: { type: 'g0_reference', file: 'g0-pack/copy-of-same-sha.png', sha256: a1.sha256, character: 'E' },
    },
    {
      id: 'L02',
      file: a2.file,
      sha256: a2.sha256,
      answer: { has_defect: false },
      source: { type: 'g0_reference', file: refESameSourceFile.file, sha256: 'b'.repeat(64), character: '小艾' },
    },
    {
      id: 'L03',
      file: a3.file,
      sha256: a3.sha256,
      answer: { has_defect: true },
      source: { type: 'ruling_drift', file: 'g0-pack/other-copy.png', sha256: refESameSourceSha.sha256, character: 'E' },
    },
    {
      id: 'L04',
      file: a4.file,
      sha256: a4.sha256,
      answer: { has_defect: true },
      source: { type: 'ruling_drift', file: 'refs/f-drift.png', sha256: a4.sha256, character: 'F' },
    },
  ]);

  const res = runVs(['exam', 'pack', '--suite', SUITE, '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  const doc = readJson(join(out.pack_dir, 'questions.json'));

  // 规则含共享对照图说明
  assert.ok(doc.rules.includes(CHARACTER_REF_RULE));
  assert.deepEqual(doc.character_references, [
    { character: { id: 'E', name: '小艾' }, files: ['ref-E-01.png'] },
    { character: { id: 'F', name: '大明' }, files: ['ref-F-01.png'] },
  ]);

  // 包内只有被保留的独立对照图，且 sha256 与登记完全一致
  assert.equal(sha256File(join(out.pack_dir, 'ref-E-01.png')), refEIndep.sha256);
  assert.equal(sha256File(join(out.pack_dir, 'ref-F-01.png')), refFIndep.sha256);
  assert.equal(existsSync(join(out.pack_dir, 'ref-E-02.png')), false, '三张同源参考图应全部被剔除');

  // 同一角色 E 的 3 道题拿到完全相同的目标角色与对照图列表
  const eItems = doc.items.filter((it) => it.target_character?.id === 'E');
  const fItems = doc.items.filter((it) => it.target_character?.id === 'F');
  assert.equal(eItems.length, 3);
  assert.equal(fItems.length, 1);
  for (const it of eItems) {
    assert.deepEqual(it.target_character, { id: 'E', name: '小艾' });
    assert.deepEqual(it.reference_files, ['ref-E-01.png']);
  }
  assert.deepEqual(fItems[0].target_character, { id: 'F', name: '大明' });
  assert.deepEqual(fItems[0].reference_files, ['ref-F-01.png']);

  // 考题包里没有答案、来源路径、sha256 或剔除原因
  const raw = readFileSync(join(out.pack_dir, 'questions.json'), 'utf8');
  for (const leak of [
    'has_defect',
    'exam_item',
    'g0_reference',
    'ruling_drift',
    refEIndep.file,
    refESameSha.file,
    refESameSourceFile.file,
    refESameSourceSha.file,
    refFIndep.file,
    'g0-pack/copy-of-same-sha.png',
    'g0-pack/other-copy.png',
    'refs/f-drift.png',
    refEIndep.sha256,
    refESameSha.sha256,
    '剔除',
    'excluded',
  ]) {
    assert.equal(raw.includes(leak), false, `考题包不应泄露 ${leak}`);
  }

  // hands 考卷出包与改动前一致
  const handsOut = join(fx.root, 'hands-pack');
  const handsRes = runVs(['exam', 'pack', '--suite', 'hands', '--film', fx.filmDir, '--out', handsOut, '--json'], fx.env);
  assert.equal(handsRes.status, 0, handsRes.stdout + handsRes.stderr);
  const handsDoc = readJson(join(handsOut, 'questions.json'));
  assert.deepEqual(Object.keys(handsDoc), ['schema', 'pack_id', 'kind', 'suite', 'rules', 'items', 'questions', 'answer_format']);
  assert.equal(handsDoc.rules.length, 9);
  for (const it of handsDoc.items) {
    assert.deepEqual(Object.keys(it).sort(), ['files', 'id']);
  }
});

test('SC1 likeness 考卷拒出：剔完无独立对照图报 NO_INDEPENDENT_REFERENCE 且不留包和答案；缺/未知角色退 3', (t) => {
  const fx = setupLikenessFilm(t);
  const { refFIndep } = fx.refs;

  // 1) F 只有 refFIndep 一张图，而 L01 同源，剔完为空 → NO_INDEPENDENT_REFERENCE，不留包目录和答案文件
  const aF = writeExamAsset(fx.libDir, 'only-f.png', refFIndep.abs);
  const aG = writeExamAsset(fx.libDir, 'only-g.png', 61);
  writeLikenessManifest(fx.libDir, [
    {
      id: 'only-f',
      file: aF.file,
      sha256: aF.sha256,
      answer: { has_defect: false },
      source: { type: 'g0_reference', file: refFIndep.file, sha256: refFIndep.sha256, character: 'F' },
    },
    {
      id: 'only-g',
      file: aG.file,
      sha256: aG.sha256,
      answer: { has_defect: true },
      source: { type: 'ruling_drift', file: 'refs/g-drift.png', sha256: aG.sha256, character: 'G' },
    },
  ]);

  const packsRoot = join(fx.libDir, 'assets', 'exam-packs', SUITE);
  const keysRoot = join(fx.libDir, 'data', 'qc-keys', 'exam', SUITE);
  const rNoRef = runVs(['exam', 'pack', '--suite', SUITE, '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(rNoRef.status, 3, rNoRef.stdout + rNoRef.stderr);
  const errNoRef = JSON.parse(rNoRef.stdout);
  assert.equal(errNoRef.code, 'NO_INDEPENDENT_REFERENCE');
  assert.match(errNoRef.message, /F（大明）/);
  assert.match(errNoRef.message, /G（无图配角）/);
  assert.equal(existsSync(packsRoot), false, '拒出后不能留下考题包目录');
  assert.equal(existsSync(keysRoot), false, '拒出后不能留下答案文件');

  // 2) 条目缺 source.character → 退出 3
  writeLikenessManifest(fx.libDir, [
    {
      id: 'no-char',
      file: aG.file,
      sha256: aG.sha256,
      answer: { has_defect: true },
      source: { type: 'ruling_drift', file: 'refs/g-drift.png', sha256: aG.sha256 },
    },
  ]);
  const rMissing = runVs(['exam', 'pack', '--suite', SUITE, '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(rMissing.status, 3, rMissing.stdout + rMissing.stderr);
  assert.equal(JSON.parse(rMissing.stdout).code, 'MISSING_ITEM_CHARACTER');
  assert.equal(existsSync(packsRoot), false);
  assert.equal(existsSync(keysRoot), false);

  // 3) 条目角色认不出 → 退出 3
  writeLikenessManifest(fx.libDir, [
    {
      id: 'bad-char',
      file: aG.file,
      sha256: aG.sha256,
      answer: { has_defect: true },
      source: { type: 'ruling_drift', file: 'refs/g-drift.png', sha256: aG.sha256, character: '不存在的角色' },
    },
  ]);
  const rUnknown = runVs(['exam', 'pack', '--suite', SUITE, '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(rUnknown.status, 3, rUnknown.stdout + rUnknown.stderr);
  assert.equal(JSON.parse(rUnknown.stdout).code, 'UNKNOWN_CHARACTER');
  assert.equal(existsSync(packsRoot), false);
  assert.equal(existsSync(keysRoot), false);
});

test('SC2 正式验片：特写带目标角色与对照图且与考卷同款、缺图报 NO_CHARACTER_REFERENCE、非特写只写目标角色', (t) => {
  const fx = setupLikenessFilm(t);
  const { refFIndep } = fx.refs;

  // 把 S06（脸部特写）改成只有角色 F，方便和单角色考卷逐项比对一致
  const shotsPath = join(fx.filmDir, 'shots.json');
  const shotsDoc = readJson(shotsPath);
  shotsDoc.shots[0].characters = ['F'];
  writeJson(shotsPath, shotsDoc);

  // 1) 脸部特写镜头 S06：写明目标角色 F、含 ref-F-01.png 且指纹相符、face.closeup 题指明对照图、规则与考卷一致
  const qcRes = runVs(['qc', 'pack', '--film', fx.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], fx.env);
  assert.equal(qcRes.status, 0, qcRes.stdout + qcRes.stderr);
  const qcOut = JSON.parse(qcRes.stdout);
  const qcDoc = readJson(join(qcOut.pack_dir, 'questions.json'));
  assert.deepEqual(qcDoc.target_characters, [{ id: 'F', name: '大明' }]);
  assert.deepEqual(qcDoc.character_references, [{ character: { id: 'F', name: '大明' }, files: ['ref-F-01.png'] }]);
  assert.equal(sha256File(join(qcOut.pack_dir, 'ref-F-01.png')), refFIndep.sha256);
  assert.ok(qcDoc.rules.includes(CHARACTER_REF_RULE));
  const qcFaceQ = qcDoc.questions.find((q) => q.source === 'face.closeup');
  assert.ok(qcFaceQ && qcFaceQ.question.includes('ref-F-01.png'), `face.closeup 题应指明对照图：${qcFaceQ?.question}`);

  // 验片回执不含对照图条目也能正常通过校验（证明对照图不是条目）
  const qcKey = readJson(keyPath(fx.libDir, 'synth-film', 'S06', 1));
  const visionPath = join(fx.root, 'vision-s06.json');
  writeJson(visionPath, perfectVision(qcKey));
  const rec = runVs(['qc', 'record', '--film', fx.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', visionPath, '--verifier-model', 'claude-opus-5-5', '--route', 'video-qc', '--json'], fx.env);
  assert.equal(rec.status, 0, rec.stdout + rec.stderr);

  // 2) 同一角色 F 出 likeness 考卷：对照图文件名、字节指纹、character_references、规则措辞、face.closeup 题面完全相同
  const fItem = writeExamAsset(fx.libDir, 'f-test.png', 71);
  writeLikenessManifest(fx.libDir, [
    {
      id: 'f-test',
      file: fItem.file,
      sha256: fItem.sha256,
      answer: { has_defect: true },
      source: { type: 'ruling_drift', file: 'refs/f-bad.png', sha256: fItem.sha256, character: '大明' },
    },
  ]);
  const examRes = runVs(['exam', 'pack', '--suite', SUITE, '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(examRes.status, 0, examRes.stdout + examRes.stderr);
  const examOut = JSON.parse(examRes.stdout);
  const examDoc = readJson(join(examOut.pack_dir, 'questions.json'));
  assert.deepEqual(examDoc.character_references, qcDoc.character_references);
  assert.equal(sha256File(join(examOut.pack_dir, 'ref-F-01.png')), sha256File(join(qcOut.pack_dir, 'ref-F-01.png')));
  assert.ok(examDoc.rules.includes(CHARACTER_REF_RULE));
  const examFaceQ = examDoc.character_settings.find((q) => q.source === 'face.closeup');
  assert.equal(examFaceQ.question, qcFaceQ.question);

  // 3) 非特写镜头 S07（角色 G 没有参考图）：照常出包，只写目标角色，不带对照图
  const s07Res = runVs(['qc', 'pack', '--film', fx.filmDir, '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe', '--image', fx.s07Kf, '--json'], fx.env);
  assert.equal(s07Res.status, 0, s07Res.stdout + s07Res.stderr);
  const s07Out = JSON.parse(s07Res.stdout);
  const s07Doc = readJson(join(s07Out.pack_dir, 'questions.json'));
  assert.deepEqual(s07Doc.target_characters, [{ id: 'G', name: '无图配角' }]);
  assert.equal(s07Doc.character_references, undefined);
  assert.equal(s07Doc.rules.includes(CHARACTER_REF_RULE), false);
  assert.equal(readdirSync(s07Out.pack_dir).some((f) => f.startsWith('ref-')), false);

  // 4) 脸部特写镜头目标角色 G 缺已登记参考图 → 退出 3 NO_CHARACTER_REFERENCE，不留包和答案
  shotsDoc.shots[0].characters = ['G'];
  writeJson(shotsPath, shotsDoc);
  const rMissingRef = runVs(['qc', 'pack', '--film', fx.filmDir, '--shot', 'S06', '--attempt', '2', '--kind', 'keyframe', '--json'], fx.env);
  assert.equal(rMissingRef.status, 3, rMissingRef.stdout + rMissingRef.stderr);
  const errMissing = JSON.parse(rMissingRef.stdout);
  assert.equal(errMissing.code, 'NO_CHARACTER_REFERENCE');
  assert.match(errMissing.message, /G（无图配角）/);
  assert.equal(existsSync(join(fx.filmDir, 'qc', 'S06', 'v2', 'pack')), false);
  assert.equal(existsSync(keyPath(fx.libDir, 'synth-film', 'S06', 2)), false);
});

test('SC2 参考图安全校验：软链、片外路径、指纹不符在函数与正式验片出包均退出 3', (t) => {
  const fx = setupLikenessFilm(t);
  const filmPath = join(fx.filmDir, 'film.json');
  const biblePath = join(fx.filmDir, 'bible.json');
  const shotsPath = join(fx.filmDir, 'shots.json');

  // 目标镜头 S06 指向角色 G，逐个注入非法参考图测试
  const shotsDoc = readJson(shotsPath);
  shotsDoc.shots[0].characters = ['G'];
  writeJson(shotsPath, shotsDoc);

  const outsideFile = join(fx.root, 'outside-ref.png');
  writePng(outsideFile, syntheticHand(5, { bg: [10, 20, 30] }));
  const outsideSha = sha256File(outsideFile);
  const linkPath = join(fx.filmDir, 'refs', 'link-g.png');
  symlinkSync(outsideFile, linkPath);

  const goodFile = writeRefImage(fx.filmDir, 'refs/g-tampered.png', 88);

  const cases = [
    { label: '软链', ref: { file: 'refs/link-g.png', sha256: outsideSha }, code: 'CHARACTER_REF_SYMLINK' },
    { label: '片外相对路径', ref: { file: '../outside-ref.png', sha256: outsideSha }, code: 'CHARACTER_REF_OUTSIDE' },
    { label: '片外绝对路径', ref: { file: outsideFile, sha256: outsideSha }, code: 'CHARACTER_REF_OUTSIDE' },
    { label: '指纹不符', ref: { file: goodFile.file, sha256: 'f'.repeat(64) }, code: 'CHARACTER_REF_SHA_MISMATCH' },
  ];

  for (const [idx, c] of cases.entries()) {
    const bible = readJson(biblePath);
    bible.characters.find((x) => x.id === 'G').refs = [c.ref];
    writeJson(biblePath, bible);
    const film = readJson(filmPath);
    film.characters.find((x) => x.id === 'G').refs = [];
    writeJson(filmPath, film);

    assert.throws(
      () => resolveCharacterReferences(fx.filmDir, 'G'),
      (err) => err?.exitCode === 3 && err?.ruleCode === c.code,
      `resolveCharacterReferences 应拒绝 ${c.label}`,
    );

    const attempt = idx + 1;
    const r = runVs(
      ['qc', 'pack', '--no-program', '安全校验', '--film', fx.filmDir, '--shot', 'S06', '--attempt', String(attempt), '--kind', 'keyframe', '--json'],
      fx.env,
    );
    assert.equal(r.status, 3, `${c.label}: ${r.stdout + r.stderr}`);
    assert.equal(JSON.parse(r.stdout).code, c.code, `${c.label}: ${r.stdout}`);
    assert.equal(existsSync(join(fx.filmDir, 'qc', 'S06', `v${attempt}`, 'pack')), false);
  }
});

function injectPngChunk(pngBuf, typeStr, payload) {
  const type = Buffer.from(typeStr, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length, 0);
  const crc = Buffer.alloc(4);
  const iendPos = pngBuf.length - 12;
  return Buffer.concat([pngBuf.subarray(0, iendPos), len, type, payload, crc, pngBuf.subarray(iendPos)]);
}

function injectPngTextChunk(pngBuf, keyword, text) {
  const payload = Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(text, 'utf8')]);
  return injectPngChunk(pngBuf, 'tEXt', payload);
}

test('复审回归：跨角色同源副本、缺 item.sha256、PNG 元数据泄露、首图被剔除两边一致、无 id 合并、损坏图与漏检回灌重考', (t) => {
  const fx = setupLikenessFilm(t);
  const { refEIndep, refESameSha } = fx.refs;

  // 1) 跨角色异名等字节副本（仅提供 source.file、缺 source.sha256）与缺 item.sha256 均被全局剔除
  const dupPath = join(fx.filmDir, 'refs', 'f-dup-of-e.png');
  copyFileSync(refESameSha.abs, dupPath);
  const dupSha = sha256File(dupPath);
  const biblePath = join(fx.filmDir, 'bible.json');
  const filmPath = join(fx.filmDir, 'film.json');
  const shotsPath = join(fx.filmDir, 'shots.json');

  const bible1 = readJson(biblePath);
  bible1.characters.find((c) => c.id === 'F').approved_refs = [{ path: 'refs/f-dup-of-e.png', sha256: dupSha }];
  writeJson(biblePath, bible1);

  const cropE = writeExamAsset(fx.libDir, 'crop-e.png', 91);
  const driftF = writeExamAsset(fx.libDir, 'drift-f.png', 92);
  writeLikenessManifest(fx.libDir, [
    {
      id: 'crop-e',
      file: cropE.file,
      sha256: cropE.sha256,
      answer: { has_defect: false },
      source: { type: 'g0_reference', file: refESameSha.file, character: 'E' },
    },
    {
      id: 'drift-f',
      file: driftF.file,
      sha256: driftF.sha256,
      answer: { has_defect: true },
      source: { type: 'ruling_drift', file: 'refs/f-bad.png', character: 'F' },
    },
  ]);
  const rCross = runVs(['exam', 'pack', '--suite', SUITE, '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(rCross.status, 3, rCross.stdout + rCross.stderr);
  assert.equal(JSON.parse(rCross.stdout).code, 'NO_INDEPENDENT_REFERENCE');
  assert.match(JSON.parse(rCross.stdout).message, /F（大明）/);

  // 缺 item.sha256 时按实际题图文件指纹剔除
  const identicalItem = writeExamAsset(fx.libDir, 'no-sha-item.png', refEIndep.abs);
  const filmNoSha = readJson(filmPath);
  filmNoSha.characters.find((c) => c.id === 'E').refs = [];
  filmNoSha.characters.find((c) => c.id === 'E').approved_refs = [];
  writeJson(filmPath, filmNoSha);
  const bibleNoSha = readJson(biblePath);
  bibleNoSha.characters.find((c) => c.id === 'E').refs = [{ file: refEIndep.file, sha256: refEIndep.sha256 }];
  writeJson(biblePath, bibleNoSha);
  writeLikenessManifest(fx.libDir, [
    {
      id: 'no-sha-item',
      file: identicalItem.file,
      answer: { has_defect: false },
      source: { type: 'g0_reference', character: 'E' },
    },
  ]);
  const rNoSha = runVs(['exam', 'pack', '--suite', SUITE, '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(rNoSha.status, 3, rNoSha.stdout + rNoSha.stderr);
  assert.equal(JSON.parse(rNoSha.stdout).code, 'NO_INDEPENDENT_REFERENCE');

  // 2) 首图被剔除时，考卷与正式验片绑定同一组独立对照图（ref-E-01.png 同名同图、face.closeup 题面完全相同）
  const biblePair = readJson(biblePath);
  biblePair.characters.find((c) => c.id === 'E').refs = [
    { file: refESameSha.file, sha256: refESameSha.sha256 },
    { file: refEIndep.file, sha256: refEIndep.sha256 },
  ];
  writeJson(biblePath, biblePair);
  writeLikenessManifest(fx.libDir, [
    {
      id: 'crop-e-first',
      file: cropE.file,
      sha256: cropE.sha256,
      answer: { has_defect: false },
      source: { type: 'g0_reference', file: refESameSha.file, sha256: refESameSha.sha256, character: 'E' },
    },
  ]);
  const examPair = JSON.parse(runVs(['exam', 'pack', '--suite', SUITE, '--film', fx.filmDir, '--json'], fx.env).stdout);
  const qcPair = JSON.parse(runVs(['qc', 'pack', '--film', fx.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], fx.env).stdout);
  assert.equal(sha256File(join(examPair.pack_dir, 'ref-E-01.png')), refEIndep.sha256);
  assert.equal(sha256File(join(qcPair.pack_dir, 'ref-E-01.png')), refEIndep.sha256);
  assert.equal(existsSync(join(qcPair.pack_dir, 'ref-E-02.png')), false);
  const examPairDoc = readJson(join(examPair.pack_dir, 'questions.json'));
  const qcPairDoc = readJson(join(qcPair.pack_dir, 'questions.json'));
  assert.deepEqual(examPairDoc.character_references, qcPairDoc.character_references);
  assert.equal(
    examPairDoc.character_settings.find((q) => q.source === 'face.closeup').question,
    qcPairDoc.questions.find((q) => q.source === 'face.closeup').question,
  );

  // 3) 设定卡只有 name、film.json 有 id+name+refs：按名与按 id 解析一致
  const bibleNameOnly = readJson(biblePath);
  bibleNameOnly.characters = [{ name: '小艾', design: '圆眼睛' }];
  writeJson(biblePath, bibleNameOnly);
  const filmWithId = readJson(filmPath);
  filmWithId.characters = [{ id: 'E', name: '小艾', refs: [{ file: refEIndep.file, sha256: refEIndep.sha256 }] }];
  writeJson(filmPath, filmWithId);
  assert.equal(resolveCharacterReferences(fx.filmDir, '小艾').character.id, 'E');
  assert.equal(resolveCharacterReferences(fx.filmDir, '小艾').refs[0].sha256, refEIndep.sha256);
  assert.equal(resolveCharacterReferences(fx.filmDir, 'E').refs[0].sha256, refEIndep.sha256);

  // 4) PNG tEXt/eXIf 含来源路径、纯文本损坏图与截断 BMP 文件头均退出 3 拒出
  const leakyPath = join(fx.filmDir, 'refs', 'leaky.png');
  writeFileSync(leakyPath, injectPngTextChunk(readFileSync(refEIndep.abs), 'Source', 'refs/leaky.png'));
  const leakyFilm = readJson(filmPath);
  leakyFilm.characters = [{ id: 'E', name: '小艾', refs: [{ file: 'refs/leaky.png', sha256: sha256File(leakyPath) }] }];
  writeJson(filmPath, leakyFilm);
  assert.throws(
    () => resolveCharacterReferences(fx.filmDir, 'E'),
    (err) => err?.exitCode === 3 && err?.ruleCode === 'CHARACTER_REF_METADATA_LEAK',
  );

  const exifPath = join(fx.filmDir, 'refs', 'leaky-exif.png');
  const exifPayload = Buffer.from('II*\0\x08\0\0\0\x01\0\x0e\x01\x02\0\x14\0\0\0\x1a\0\0\0\0\0\0\0refs/leaky-exif.png\0', 'latin1');
  writeFileSync(exifPath, injectPngChunk(readFileSync(refEIndep.abs), 'eXIf', exifPayload));
  leakyFilm.characters = [{ id: 'E', name: '小艾', refs: [{ file: 'refs/leaky-exif.png', sha256: sha256File(exifPath) }] }];
  writeJson(filmPath, leakyFilm);
  assert.throws(
    () => resolveCharacterReferences(fx.filmDir, 'E'),
    (err) => err?.exitCode === 3 && err?.ruleCode === 'CHARACTER_REF_METADATA_LEAK',
  );

  const corruptPath = join(fx.filmDir, 'refs', 'corrupt.png');
  writeFileSync(corruptPath, 'plain text pretending to be png', 'utf8');
  leakyFilm.characters = [{ id: 'E', name: '小艾', refs: [{ file: 'refs/corrupt.png', sha256: sha256File(corruptPath) }] }];
  writeJson(filmPath, leakyFilm);
  assert.throws(
    () => resolveCharacterReferences(fx.filmDir, 'E'),
    (err) => err?.exitCode === 3 && err?.ruleCode === 'CHARACTER_REF_INVALID_IMAGE',
  );

  // 仅含 54 字节文件头的截断 BMP 必须因像素解码失败被拒出
  const truncBmpPath = join(fx.filmDir, 'refs', 'trunc.bmp');
  const bmpHeader = Buffer.alloc(54);
  bmpHeader.write('BM', 0, 'ascii');
  bmpHeader.writeUInt32LE(248886, 2);
  bmpHeader.writeUInt32LE(54, 10);
  bmpHeader.writeUInt32LE(40, 14);
  bmpHeader.writeInt32LE(384, 18);
  bmpHeader.writeInt32LE(216, 22);
  bmpHeader.writeUInt16LE(1, 26);
  bmpHeader.writeUInt16LE(24, 28);
  writeFileSync(truncBmpPath, bmpHeader);
  leakyFilm.characters = [{ id: 'E', name: '小艾', refs: [{ file: 'refs/trunc.bmp', sha256: sha256File(truncBmpPath) }] }];
  writeJson(filmPath, leakyFilm);
  assert.throws(
    () => resolveCharacterReferences(fx.filmDir, 'E'),
    (err) => err?.exitCode === 3 && err?.ruleCode === 'CHARACTER_REF_INVALID_IMAGE',
  );

  // 5) 漏检回灌真实链路：单角色镜头自动记 source.character，可直接 exam pack；多角色缺 --character 写入前拒收
  leakyFilm.characters = [
    { id: 'E', name: '小艾', refs: [{ file: refEIndep.file, sha256: refEIndep.sha256 }] },
    { id: 'F', name: '大明' },
  ];
  writeJson(filmPath, leakyFilm);
  const escSrc = join(fx.root, 'esc-face.png');
  writePng(escSrc, syntheticScene(95, { width: 64, height: 64 }));
  const rEscOk = runVs(['escape', 'add', '--film', fx.filmDir, '--shot', 'S06', '--file', escSrc, '--defect', 'likeness', '--words', '脸不像', '--json'], fx.env);
  assert.equal(rEscOk.status, 0, rEscOk.stdout + rEscOk.stderr);
  const rPackAfterEsc = runVs(['exam', 'pack', '--suite', SUITE, '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(rPackAfterEsc.status, 0, rPackAfterEsc.stdout + rPackAfterEsc.stderr);

  const shotsMulti = readJson(shotsPath);
  shotsMulti.shots[0].characters = ['E', 'F'];
  writeJson(shotsPath, shotsMulti);
  const escSrc2 = join(fx.root, 'esc-face-2.png');
  writePng(escSrc2, syntheticScene(96, { width: 64, height: 64 }));
  const rEscMulti = runVs(['escape', 'add', '--film', fx.filmDir, '--shot', 'S06', '--file', escSrc2, '--defect', 'likeness', '--words', '脸不像', '--json'], fx.env);
  assert.equal(rEscMulti.status, 3, rEscMulti.stdout + rEscMulti.stderr);
  assert.equal(JSON.parse(rEscMulti.stdout).code, 'MISSING_ITEM_CHARACTER');
});

function sharedPortrait(t) {
  const fx = setupLikenessFilm(t);
  const path = name => join(fx.filmDir,name+'.json');
  const bible = readJson(path('bible'));
  for (const c of bible.characters) {
    delete c.refs;
    delete c.approved_refs;
  }
  writeJson(path('bible'),bible);
  const shots = readJson(path('shots'));
  shots.shots[0].characters = ['E','F'];
  writeJson(path('shots'),shots);
  const film = readJson(path('film'));
  const {file,sha256} = fx.refs.refEIndep;
  film.characters = film.characters.slice(0,2).map(({id,name}) =>
    ({id,name,refs:[{file,sha256,label:'私有方位'}]}));
  const run = (...args) => {
    writeJson(path('film'),film);
    const res = runVs([...args,'--film',fx.filmDir,'--json'],fx.env);
    assert.equal(res.status,0,res.stdout+res.stderr);
    return JSON.parse(res.stdout);
  };
  return {fx,film,run,file,sha256};
}

test('人物框缺失时提示共用原图的角色，不改变 validate 退出码', t => {
  const {film,run} = sharedPortrait(t);
  assert.match(JSON.stringify(run('validate').warnings),/E.*F/);
  for (const [i,c] of film.characters.entries()) c.refs[0].region = {x:i*48,y:0,w:48,h:96};
  assert.deepEqual(run('validate').warnings ?? [],[]);
});

test('人物框在考卷与正式包独立裁图，原图隔离，裁图信息只进答案键', t => {
  const {fx,film,run,file,sha256} = sharedPortrait(t);
  const regions = [{x:0,y:1,w:45,h:91},{x:48,y:0,w:48,h:96}];
  const items = film.characters.map(({id,refs},i) => {
    refs[0].region = regions[i];
    const asset = writeExamAsset(fx.libDir,id+'.png',i+71);
    return {id,file:asset.file,sha256:asset.sha256,answer:{has_defect:false},
      source:{type:'g0_reference',file:'questions/'+id+'.png',sha256:asset.sha256,character:id}};
  });
  writeLikenessManifest(fx.libDir,items);
  const qc = run('qc','pack','--shot','S06','--attempt','1','--kind','keyframe');
  const excluded = writeRefImage(fx.filmDir,'refs/from-question.png',71);
  film.characters[0].refs.push({file:excluded.file,sha256:excluded.sha256,region:regions[0]});
  const exam = run('exam','pack','--suite',SUITE);
  for (const [pack,key] of [[qc,keyPath(fx.libDir,'synth-film','S06',1)],
    [exam,join(fx.libDir,'data','qc-keys','exam',SUITE,exam.pack_id+'.json')]]) {
    const doc = readJson(join(pack.pack_dir,'questions.json'));
    assert.doesNotMatch(JSON.stringify(doc),/私有方位|e-sheet\.png|region|crop_sha256/);
    const entries = readJson(key).character_references;
    assert.equal(entries.length,2);
    const original = decodePng(readFileSync(join(fx.filmDir,file)));
    const hashes = entries.map(({files},i) => {
      assert.equal(files.length,1);
      const dest = join(pack.pack_dir,files[0].file);
      const bytes = readFileSync(dest);
      assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],[regions[i].w,regions[i].h]);
      const {x,y,w,h} = regions[i];
      const crop = decodePng(bytes);
      for (let row=0; row<h; row++) {
        const start = ((row+y)*original.width+x)*3;
        assert.deepEqual(crop.data.subarray(row*w*3,(row+1)*w*3),original.data.subarray(start,start+w*3));
      }
      assert.deepEqual(files[0],{file:files[0].file,source:file,sha256,region:regions[i],crop_sha256:sha256File(dest)});
      return sha256File(dest);
    });
    assert.notEqual(...hashes);
  }
});
