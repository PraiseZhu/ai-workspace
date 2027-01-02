import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTrustForCheck } from '../scripts/lib/exam.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';
import { createTempEnv, runVs } from './fixtures/helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep, snapshot } from './fixtures/legacy-v8/harness.mjs';
import {
  readJson,
  setupVisionEnv,
  syntheticScene,
} from './fixtures/vision/make-vision.mjs';

const SKILL_ROOT = fileURLToPath(new URL('..', import.meta.url));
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

function examKey(libDir, suite, packId) {
  return readJson(join(libDir, 'data', 'qc-keys', 'exam', suite, `${packId}.json`));
}

function makeAnswerSheet(key, { flip = [], defectType = 'character_drift' } = {}) {
  return {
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
        reason: said ? 'drift' : 'ok',
      };
    }),
  };
}

function packAndGradeLikeness(fx, { route, model, flip = [], packId: existingPackId } = {}) {
  let packId = existingPackId;
  if (!packId) {
    const packRes = runVs(
      ['exam', 'pack', '--role', 'qc', '--suite', SUITE, '--film', fx.filmDir, '--json'],
      fx.env,
    );
    assert.equal(packRes.status, 0, packRes.stderr || packRes.stdout);
    packId = JSON.parse(packRes.stdout).pack_id;
  }
  const key = examKey(fx.libDir, SUITE, packId);
  const sheet = makeAnswerSheet(key, { flip });
  const sheetPath = join(fx.root, `sheet-${route}-${packId}.json`);
  writeJson(sheetPath, sheet);
  const gradeRes = runVs(
    [
      'exam', 'grade',
      '--suite', SUITE,
      '--vision', sheetPath,
      '--verifier-model', model,
      '--route', route,
      '--json',
    ],
    fx.env,
  );
  return {
    packId,
    key,
    res: gradeRes,
    out: gradeRes.stdout ? JSON.parse(gradeRes.stdout) : null,
  };
}

function setupLikenessFixture(t) {
  const e = setupVisionEnv('vs-exam-retire-');
  t.after(e.cleanup);

  const refEOnlyL01 = writeRefImage(e.filmDir, 'refs/e-final-sheet.png', 101);
  const refEStillL02 = writeRefImage(e.filmDir, 'refs/e-same-src-sha.png', 102);
  const refEStillL03 = writeRefImage(e.filmDir, 'refs/e-same-src-file.png', 103);
  const refEIndep = writeRefImage(e.filmDir, 'refs/e-indep-board.png', 104);
  const refFIndep = writeRefImage(e.filmDir, 'refs/f-sheet.png', 105);

  const biblePath = join(e.filmDir, 'bible.json');
  const bible = readJson(biblePath);
  bible.characters = [
    {
      id: 'E',
      name: '小艾',
      design: '圆眼睛、齐刘海短发',
      refs: [
        { file: refEOnlyL01.file, sha256: refEOnlyL01.sha256 },
        { file: refEStillL02.file, sha256: refEStillL02.sha256 },
        { file: refEStillL03.file, sha256: refEStillL03.sha256 },
        { file: refEIndep.file, sha256: refEIndep.sha256 },
      ],
    },
    {
      id: 'F',
      name: '大明',
      design: '浓眉方下巴',
      approved_refs: [{ path: refFIndep.file, sha256: refFIndep.sha256 }],
    },
  ];
  writeJson(biblePath, bible);

  const filmPath = join(e.filmDir, 'film.json');
  const film = readJson(filmPath);
  film.characters = [
    { id: 'E', name: '小艾' },
    { id: 'F', name: '大明' },
  ];
  writeJson(filmPath, film);

  const shotsPath = join(e.filmDir, 'shots.json');
  const shots = readJson(shotsPath);
  const faceShot = shots.shots.find((s) => s.face_closeup) || shots.shots[0];
  faceShot.face_closeup = true;
  faceShot.characters = ['E'];
  writeJson(shotsPath, shots);

  // 为 faceShot 准备关键帧与 program.json，用于验证正式 qc pack 同步拿到新对照图
  const faceKf = join(e.filmDir, 'shots', faceShot.id, 'keyframes', `${faceShot.id}_first.png`);
  mkdirSync(join(faceKf, '..'), { recursive: true });
  writePng(faceKf, syntheticScene(120, { width: 96, height: 96 }));
  const faceQcDir = join(e.filmDir, 'qc', faceShot.id, 'v1');
  mkdirSync(faceQcDir, { recursive: true });
  writeJson(join(faceQcDir, 'program.json'), {
    schema: 1,
    shot: faceShot.id,
    attempt: 1,
    kind: 'keyframe',
    pass: true,
    auto_pass: false,
    defects: [],
    suspicious_frames: [],
  });

  // L01: 与 refEOnlyL01 字节与来源相同（撤下后 refEOnlyL01 应重新进包）
  const a1 = writeExamAsset(e.libDir, 'L01.png', refEOnlyL01.abs);
  // L02: 在用题，source.sha256 与 refEStillL02 相同（L01 撤下后 refEStillL02 仍须剔除）
  const a2 = writeExamAsset(e.libDir, 'L02.png', 202);
  // L03: 在用题，source.file 与 refEStillL03 相同（L01 撤下后 refEStillL03 仍须剔除）
  const a3 = writeExamAsset(e.libDir, 'L03.png', 203);
  // L04: 角色 F 在用走样题（保证撤题后仍有正负题可考）
  const a4 = writeExamAsset(e.libDir, 'L04.png', 204);
  // L05: 角色 E 另一道在用「像」题（使撤下 L01 后仍有至少 2 道负例，可验证 fp > 1 仍不通过）
  const a5 = writeExamAsset(e.libDir, 'L05.png', 205);

  const mPath = join(e.libDir, 'data', 'exam-manifest.json');
  const m = readJson(mPath);
  m.suites[SUITE] = {
    kind: 'vision',
    defect: 'character_drift',
    required_routes: ['video-qc', 'video-qc-b'],
    items: [
      {
        id: 'L01',
        file: a1.file,
        sha256: a1.sha256,
        answer: { has_defect: false, defect: 'character_drift' },
        source: {
          type: 'g0_reference',
          character: 'E',
          file: refEOnlyL01.file,
          sha256: refEOnlyL01.sha256,
          basis: 'G0',
        },
      },
      {
        id: 'L02',
        file: a2.file,
        sha256: a2.sha256,
        answer: { has_defect: false, defect: 'character_drift' },
        source: {
          type: 'g0_reference',
          character: 'E',
          file: 'board/crop-l02.png',
          sha256: refEStillL02.sha256,
          basis: 'G0',
        },
      },
      {
        id: 'L03',
        file: a3.file,
        sha256: a3.sha256,
        answer: { has_defect: true, defect: 'character_drift' },
        source: {
          type: 'ruling_drift',
          character: 'E',
          file: refEStillL03.file,
          basis: 'ruling-l03',
        },
      },
      {
        id: 'L04',
        file: a4.file,
        sha256: a4.sha256,
        answer: { has_defect: true, defect: 'character_drift' },
        source: {
          type: 'ruling_drift',
          character: 'F',
          file: 'refs/f-drift.png',
          basis: 'ruling-l04',
        },
      },
      {
        id: 'L05',
        file: a5.file,
        sha256: a5.sha256,
        answer: { has_defect: false, defect: 'character_drift' },
        source: {
          type: 'g0_reference',
          character: 'E',
          file: 'board/crop-l05.png',
          basis: 'G0',
        },
      },
      ...Array.from({ length: 8 }, (_, idx) => {
        const id = `L${String(idx + 6).padStart(2, '0')}`;
        const asset = writeExamAsset(e.libDir, `${id}.png`, 210 + idx);
        return {
          id,
          file: asset.file,
          sha256: asset.sha256,
          answer: { has_defect: true, defect: 'character_drift' },
          source: {
            type: 'ruling_drift',
            character: idx % 2 === 0 ? 'E' : 'F',
            file: `refs/extra-drift-${id.toLowerCase()}.png`,
            basis: `ruling-${id.toLowerCase()}`,
          },
        };
      }),
    ],
  };
  writeJson(mPath, m);

  const basisPath = join(e.root, 'retire-basis.md');
  writeFileSync(basisPath, '已定（BUILD，2026-12-30）：原定稿改作对照图，撤下对应考题并补题重考。\n', 'utf8');

  return {
    ...e,
    refs: { refEOnlyL01, refEStillL02, refEStillL03, refEIndep, refFIndep },
    faceShotId: faceShot.id,
    faceKf,
    basisPath,
    basisSha: sha256File(basisPath),
  };
}

test('SC1 撤题夹具：记录时间/原因/依据指纹、置待重考、负例全部退出 3 且不写盘、已撤题号不可再用 exam add 加回', (t) => {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  const fx = buildLegacyV8Fixture(root);
  const dir = fx.filmDir;
  const lib = fx.videoLibraryDir;
  copyFileSync(
    new URL('../config/defects.json', import.meta.url),
    join(fx.signing.sandboxRoot, 'config/defects.json'),
  );

  const series = '撤题夹具 系列';
  const suiteArg = `likeness-${series}`;
  const filmPath = join(dir, 'film.json');
  const markerPath = join(dir, 'legacy-migration.json');
  const film = readJson(filmPath);
  film.series = series;
  film.style.anchor_sha256 = sha256File(join(dir, film.style.anchor_image));
  writeFileSync(filmPath, JSON.stringify(film));
  writeFileSync(markerPath, JSON.stringify({ ...readJson(markerPath), film_sha256: sha256File(filmPath) }));

  function cli(args, status = 0, code, sign = false) {
    const r = runStep(fx, 'vs', [...args, '--json'], { sign });
    assert.equal(r.status, status, `${args.join(' ')} => ${(r.stdout + r.stderr).slice(0, 900)}`);
    if (code) assert.equal(r.json?.code, code);
    return r.json;
  }

  cli([
    'adopt', 'rebase', '--project', dir,
    '--character-map', fx.characterMapPath,
    '--board', fx.boardDir, '--reason', '更新合成定稿',
  ]);
  mkdirSync(join(dir, 'g0-pack'), { recursive: true });
  const asset = 'g0-pack/person.png';
  writeFileSync(join(dir, asset), readFileSync(join(dir, 'refs/approved/ref-01.png')));
  const req = cli([
    'gate', 'request', '--film', dir, '--gate', 'g0',
    '--file', asset, '--file', 'bible.json', '--video-model', 'minimax-h3',
  ]);
  cli(['gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '合成片裁定'], 0, null, true);

  // 加一道正例题 face-01，以及一个普通 hands 考卷用于验证非 likeness 拒收
  const manifestPath = join(lib, 'data', 'exam-manifest.json');
  mkdirSync(join(lib, 'data'), { recursive: true });
  const dummyHandFile = 'assets/exam/hands/H01.png';
  mkdirSync(join(lib, 'assets/exam/hands'), { recursive: true });
  writePng(join(lib, dummyHandFile), syntheticScene(9, { width: 64, height: 64 }));
  writeJson(manifestPath, {
    schema: 1,
    suites: {
      hands: {
        kind: 'vision',
        defect: 'hands_count',
        required_routes: ['video-qc', 'video-qc-b'],
        items: [
          {
            id: 'H01',
            file: dummyHandFile,
            sha256: sha256File(join(lib, dummyHandFile)),
            answer: { has_defect: true, defect: 'hands_count' },
            source: { type: 'seed' },
          },
        ],
      },
    },
  });

  const added = cli([
    'exam', 'add',
    '--suite', suiteArg,
    '--film', dir,
    '--file', asset,
    '--has-defect', 'false',
    '--id', 'face-01',
    '--basis', 'G0',
    '--character', 'CH01',
  ]);
  const suiteKey = added.suite;

  // 在清单中放入一道已被 relabel 封存（quarantined）的题，验证 exam retire 不复用封存且拒绝覆盖
  const manifestBefore = readJson(manifestPath);
  const qFile = `assets/exam/${suiteKey}/q-01.png`;
  writePng(join(lib, qFile), syntheticScene(19, { width: 64, height: 64 }));
  manifestBefore.suites[suiteKey].items.push({
    id: 'q-01',
    file: qFile,
    sha256: sha256File(join(lib, qFile)),
    answer: { has_defect: true, defect: 'character_drift' },
    source: { type: 'ruling_drift', character: 'CH01', file: 'refs/sample-01.png' },
    status: 'quarantined',
  });
  writeJson(manifestPath, manifestBefore);

  const basisFile = join(root, 'basis-ruling.md');
  writeFileSync(basisFile, '已定：原定稿改作角色对照图\n', 'utf8');
  const basisSha = sha256File(basisFile);
  const basisDir = join(root, 'basis-dir');
  mkdirSync(basisDir, { recursive: true });
  const basisLink = join(root, 'basis-link.md');
  symlinkSync(basisFile, basisLink);

  const itemBefore = structuredClone(readJson(manifestPath).suites[suiteKey].items.find((i) => i.id === 'face-01'));
  const libBeforeBad = snapshot(lib);

  // 所有负例均退出码 3 且不写盘
  cli(['exam', 'retire', '--suite', 'hands', '--item', 'H01', '--reason', '不允许', '--basis', basisFile], 3, 'UNSUPPORTED_EXAM_RETIRE_SUITE');
  cli(['exam', 'retire', '--suite', 'likeness-missing-suite', '--item', 'face-01', '--reason', '不存在', '--basis', basisFile], 3, 'EXAM_ITEM_NOT_FOUND');
  cli(['exam', 'retire', '--suite', suiteArg, '--item', 'no-such-id', '--reason', '不存在', '--basis', basisFile], 3, 'EXAM_ITEM_NOT_FOUND');
  cli(['exam', 'retire', '--suite', suiteArg, '--item', 'face-01', '--basis', basisFile], 3, 'MISSING_RETIRE_REASON');
  cli(['exam', 'retire', '--suite', suiteArg, '--item', 'face-01', '--reason', '   ', '--basis', basisFile], 3, 'MISSING_RETIRE_REASON');
  cli(['exam', 'retire', '--suite', suiteArg, '--item', 'face-01', '--reason', '缺依据'], 3, 'MISSING_RETIRE_BASIS');
  cli(['exam', 'retire', '--suite', suiteArg, '--item', 'face-01', '--reason', '依据不存在', '--basis', join(root, 'does-not-exist.md')], 3, 'RETIRE_BASIS_NOT_FOUND');
  cli(['exam', 'retire', '--suite', suiteArg, '--item', 'face-01', '--reason', '依据是目录', '--basis', basisDir], 3, 'RETIRE_BASIS_NOT_FOUND');
  cli(['exam', 'retire', '--suite', suiteArg, '--item', 'face-01', '--reason', '依据是软链', '--basis', basisLink], 3, 'RETIRE_BASIS_NOT_FOUND');
  cli(['exam', 'retire', '--suite', suiteArg, '--item', 'q-01', '--reason', '已封存', '--basis', basisFile], 3, 'EXAM_ITEM_QUARANTINED');

  assert.deepEqual(snapshot(lib), libBeforeBad, '所有负例拒收时不得改动资料库任何文件');

  // 正常撤题
  const retired = cli([
    'exam', 'retire',
    '--suite', suiteArg,
    '--item', 'face-01',
    '--reason', '原定稿改作对照图',
    '--basis', basisFile,
  ]);
  assert.equal(retired.ok, true);
  assert.equal(retired.suite, suiteKey);
  assert.equal(retired.item, 'face-01');
  assert.equal(retired.status, 'retired');
  assert.equal(retired.suite_status, 'pending_retest');
  assert.equal(retired.retired.reason, '原定稿改作对照图');
  assert.equal(retired.retired.basis, basisFile);
  assert.equal(retired.retired.basis_sha256, basisSha);
  assert.ok(!Number.isNaN(Date.parse(retired.retired.at)), '撤下时间应为合法 ISO 时间');

  // 清单里该题仍在，原文件/指纹/答案/来源均未被改，仅追加 status='retired' 和 retired 记录
  const manifestAfter = readJson(manifestPath);
  const itemAfter = manifestAfter.suites[suiteKey].items.find((i) => i.id === 'face-01');
  assert.ok(itemAfter, '撤下后题目必须留在清单中');
  assert.equal(itemAfter.file, itemBefore.file);
  assert.equal(itemAfter.sha256, itemBefore.sha256);
  assert.deepEqual(itemAfter.answer, itemBefore.answer);
  assert.deepEqual(itemAfter.source, itemBefore.source);
  assert.ok(existsSync(join(lib, itemAfter.file)), '撤下后考题原文件不得删除');
  assert.equal(itemAfter.status, 'retired');
  assert.notEqual(itemAfter.status, 'quarantined');
  assert.deepEqual(itemAfter.retired, retired.retired);

  // 可信表与 exam status 立即为待重考，并列出撤下记录
  const trustAfter = readJson(join(lib, 'data', 'trust.json'));
  assert.equal(trustAfter.suites[suiteKey].status, 'pending_retest');
  assert.equal(trustAfter.suites[suiteKey].retired_items.length, 1);
  assert.equal(trustAfter.suites[suiteKey].retired_items[0].id, 'face-01');
  assert.equal(trustAfter.suites[suiteKey].retired_items[0].reason, '原定稿改作对照图');
  assert.equal(trustAfter.suites[suiteKey].retired_items[0].basis_sha256, basisSha);

  const statusAfter = cli(['exam', 'status', '--suite', suiteArg]);
  assert.equal(statusAfter.status, 'pending_retest');
  assert.equal(statusAfter.retired_items.length, 1);
  assert.equal(statusAfter.retired_items[0].id, 'face-01');
  assert.equal(statusAfter.retired_items[0].basis_sha256, basisSha);

  // 已撤下题目再次撤下退出 3 且不写盘
  const libAfterRetire = snapshot(lib);
  cli(['exam', 'retire', '--suite', suiteArg, '--item', 'face-01', '--reason', '重复撤下', '--basis', basisFile], 3, 'EXAM_ITEM_ALREADY_RETIRED');
  assert.deepEqual(snapshot(lib), libAfterRetire, '重复撤下拒收时不得写盘');

  // 已撤下的题号不能再用 exam add 加回
  cli([
    'exam', 'add',
    '--suite', suiteArg,
    '--film', dir,
    '--file', asset,
    '--has-defect', 'false',
    '--id', 'face-01',
    '--basis', 'G0',
    '--character', 'CH01',
  ], 3, 'EXAM_ITEM_EXISTS');
  assert.deepEqual(snapshot(lib), libAfterRetire, '用已撤题号 exam add 拒收时不得写盘');

  // 已撤下题目也不能被 exam relabel 篡改状态
  const reviewsPath = join(root, 'reviews.json');
  writeJson(reviewsPath, [
    { route: 'video-qc', model: 'google/gemini-helium', sha256: itemAfter.sha256, has_defect: false },
    { route: 'video-qc-b', model: 'xd/muse-ember-1.1', sha256: itemAfter.sha256, has_defect: false },
  ]);
  cli(['exam', 'relabel', '--suite', suiteArg, '--item', 'face-01', '--reviews', reviewsPath], 3, 'BAD_REVIEW_TARGET');
  assert.deepEqual(snapshot(lib), libAfterRetire);
});

test('SC2 出包与可信夹具：撤题后不再出包、原剔除参考图进包作对照、在用题同源图照旧剔除、重考可信与及格线不变', (t) => {
  const fx = setupLikenessFixture(t);
  const { refEOnlyL01, refEStillL02, refEStillL03, refEIndep } = fx.refs;

  // 撤题前先跑通两路考试，让考卷处于 trusted 状态，并保留一个撤题前的包号
  const preQc1 = packAndGradeLikeness(fx, { route: 'video-qc', model: 'google/gemini-helium' });
  assert.equal(preQc1.res.status, 0);
  const preQc2 = packAndGradeLikeness(fx, { route: 'video-qc-b', model: 'xd/muse-ember-1.1' });
  assert.equal(preQc2.res.status, 0);
  assert.equal(preQc2.out.suite_status, 'trusted');

  // 撤题前：角色 E 只能拿到独立图 refEIndep，refEOnlyL01/refEStillL02/refEStillL03 均被剔除
  const preCharERefs = preQc1.key.character_references.find((r) => r.character.id === 'E')?.files || [];
  assert.deepEqual(preCharERefs.map((r) => r.source), [refEIndep.file]);
  assert.ok(preQc1.key.manifest_items.includes('L01'));

  // 撤下 L01
  const retireRes = runVs([
    'exam', 'retire',
    '--suite', SUITE,
    '--item', 'L01',
    '--reason', '定稿改作角色 E 对照图',
    '--basis', fx.basisPath,
    '--json',
  ], fx.env);
  assert.equal(retireRes.status, 0, retireRes.stderr || retireRes.stdout);
  const retireOut = JSON.parse(retireRes.stdout);
  assert.equal(retireOut.suite_status, 'pending_retest');

  // 撤题后未重考前：双路旧片模式与新片 modern 模式均不得保持可信
  const trustAfterRetire = readJson(join(fx.libDir, 'data', 'trust.json'));
  const manifestAfterRetire = readJson(join(fx.libDir, 'data', 'exam-manifest.json'));
  assert.equal(trustAfterRetire.suites[SUITE].status, 'pending_retest');
  const legacyCheck = resolveTrustForCheck(trustAfterRetire, SUITE, {
    route: 'video-qc',
    modelReadback: 'google/gemini-helium',
    modern: false,
    manifestSuite: manifestAfterRetire.suites[SUITE],
  });
  assert.equal(legacyCheck.status, 'untrusted');
  const modernCheck = resolveTrustForCheck(trustAfterRetire, SUITE, {
    route: 'video-qc-b',
    modelReadback: 'xd/muse-ember-1.1',
    modern: true,
    manifestSuite: manifestAfterRetire.suites[SUITE],
  });
  assert.equal(modernCheck.status, 'untrusted');

  // 用撤题前旧包判卷必须报 STALE_EXAM（退出码 3）
  const staleGrade = packAndGradeLikeness(fx, {
    route: 'video-qc',
    model: 'google/gemini-helium',
    packId: preQc1.packId,
  });
  assert.equal(staleGrade.res.status, 3);
  assert.equal(staleGrade.out.code, 'STALE_EXAM');

  // 撤题后重新出考卷包：不再含 L01；refEOnlyL01 进包作对照；与仍在用题 L02/L03 同源的图照旧剔除
  const postPackRes = runVs(
    ['exam', 'pack', '--role', 'qc', '--suite', SUITE, '--film', fx.filmDir, '--json'],
    fx.env,
  );
  assert.equal(postPackRes.status, 0, postPackRes.stderr || postPackRes.stdout);
  const postPack = JSON.parse(postPackRes.stdout);
  const postKey = examKey(fx.libDir, SUITE, postPack.pack_id);
  assert.deepEqual(
    [...postKey.manifest_items].sort(),
    ['L02', 'L03', 'L04', 'L05', 'L06', 'L07', 'L08', 'L09', 'L10', 'L11', 'L12', 'L13'],
  );
  assert.equal(postKey.manifest_items.includes('L01'), false);

  const postCharERefs = postKey.character_references.find((r) => r.character.id === 'E')?.files || [];
  assert.deepEqual(
    postCharERefs.map((r) => r.source).sort(),
    [refEOnlyL01.file, refEIndep.file].sort(),
    '仅因 L01 被剔除的定稿应重新进包作对照，与仍在用题 L02/L03 同指纹或同路径的图仍须剔除',
  );
  assert.equal(postCharERefs.some((r) => r.source === refEStillL02.file), false);
  assert.equal(postCharERefs.some((r) => r.source === refEStillL03.file), false);
  const finalRefEntry = postCharERefs.find((r) => r.source === refEOnlyL01.file);
  assert.equal(sha256File(join(postPack.pack_dir, finalRefEntry.file)), refEOnlyL01.sha256);

  // 正式验片 qc pack 对脸部特写镜头也同步使用相同的独立对照图集
  const qcPackRes = runVs([
    'qc', 'pack',
    '--film', fx.filmDir,
    '--shot', fx.faceShotId,
    '--attempt', '1',
    '--kind', 'keyframe',
    '--image', fx.faceKf,
    '--stage', 'final',
    '--json',
  ], fx.env);
  assert.equal(qcPackRes.status, 0, qcPackRes.stderr || qcPackRes.stdout);
  const qcKey = readJson(join(fx.libDir, 'data', 'qc-keys', 'synth-film', fx.faceShotId, 'v1', 'key.json'));
  const qcCharERefs = qcKey.character_references.find((r) => r.character.id === 'E')?.files || [];
  assert.deepEqual(
    qcCharERefs.map((r) => r.source).sort(),
    [refEOnlyL01.file, refEIndep.file].sort(),
  );

  // 只重考第一路（video-qc）通过时，因第二路（video-qc-b）尚未重考，考卷仍须保持 pending_retest
  const g1 = packAndGradeLikeness(fx, {
    route: 'video-qc',
    model: 'google/gemini-helium',
    packId: postPack.pack_id,
  });
  assert.equal(g1.res.status, 0);
  assert.equal(g1.out.status, 'trusted');
  assert.equal(g1.out.suite_status, 'pending_retest');

  // 及格线不变：漏报（recall < 1）判 untrusted
  const g2Miss = packAndGradeLikeness(fx, {
    route: 'video-qc-b',
    model: 'xd/muse-ember-1.1',
    flip: ['L03'],
  });
  assert.equal(g2Miss.res.status, 0);
  assert.equal(g2Miss.out.status, 'untrusted');
  assert.equal(g2Miss.out.suite_status, 'untrusted');

  // 及格线不变：误报超过 1（fp = 2）判 untrusted
  const g2Fp2 = packAndGradeLikeness(fx, {
    route: 'video-qc-b',
    model: 'xd/muse-ember-1.1',
    flip: ['L02', 'L05'],
  });
  assert.equal(g2Fp2.res.status, 0);
  assert.equal(g2Fp2.out.status, 'untrusted');
  assert.equal(g2Fp2.out.suite_status, 'untrusted');

  // 第二路按在用题（L02..L05，无需覆盖已撤下的 L01）重考通过：允许 0 或 1 误报、recall 1 → trusted
  const g2Pass = packAndGradeLikeness(fx, {
    route: 'video-qc-b',
    model: 'xd/muse-ember-1.1',
    flip: ['L02'],
  });
  assert.equal(g2Pass.res.status, 0);
  assert.equal(g2Pass.out.recall, 1);
  assert.equal(g2Pass.out.false_positive, 1);
  assert.equal(g2Pass.out.status, 'trusted');
  assert.equal(g2Pass.out.suite_status, 'trusted');

  // 重考通过后，可信核对返回 trusted，且 trust.json 与 exam status（JSON 与纯文本）均列出已撤下题、原因和依据指纹
  const trustFinal = readJson(join(fx.libDir, 'data', 'trust.json'));
  assert.equal(trustFinal.suites[SUITE].status, 'trusted');
  assert.equal(trustFinal.suites[SUITE].retired_items.length, 1);
  assert.equal(trustFinal.suites[SUITE].retired_items[0].id, 'L01');
  assert.equal(trustFinal.suites[SUITE].retired_items[0].reason, '定稿改作角色 E 对照图');
  assert.equal(trustFinal.suites[SUITE].retired_items[0].basis, fx.basisPath);
  assert.equal(trustFinal.suites[SUITE].retired_items[0].basis_sha256, fx.basisSha);

  const modernAfterPass = resolveTrustForCheck(trustFinal, SUITE, {
    route: 'video-qc-b',
    modelReadback: 'xd/muse-ember-1.1',
    modern: true,
    manifestSuite: readJson(join(fx.libDir, 'data', 'exam-manifest.json')).suites[SUITE],
  });
  assert.equal(modernAfterPass.status, 'trusted');

  const statusJsonRes = runVs(['exam', 'status', '--suite', SUITE, '--json'], fx.env);
  assert.equal(statusJsonRes.status, 0, statusJsonRes.stderr || statusJsonRes.stdout);
  const statusJson = JSON.parse(statusJsonRes.stdout);
  assert.equal(statusJson.status, 'trusted');
  assert.equal(statusJson.retired_items.length, 1);
  assert.equal(statusJson.retired_items[0].id, 'L01');
  assert.equal(statusJson.retired_items[0].reason, '定稿改作角色 E 对照图');
  assert.equal(statusJson.retired_items[0].basis_sha256, fx.basisSha);

  const statusTextRes = runVs(['exam', 'status', '--suite', SUITE], fx.env);
  assert.equal(statusTextRes.status, 0, statusTextRes.stderr || statusTextRes.stdout);
  assert.match(statusTextRes.stdout, /EXAM_STATUS suite=likeness-synth-series status=trusted/);
  assert.match(statusTextRes.stdout, new RegExp(`RETIRED item=L01 reason=定稿改作角色 E 对照图 .*basis_sha256=${fx.basisSha}`));
});

test('文档同步：SKILL.md 命令表与 docs/qc-vision.md 覆盖 exam retire 写法、适用情形与限制', () => {
  const skillDoc = readFileSync(join(SKILL_ROOT, 'SKILL.md'), 'utf8');
  const qcDoc = readFileSync(join(SKILL_ROOT, 'docs', 'qc-vision.md'), 'utf8');
  assert.match(skillDoc, /exam retire --suite likeness-<系列> --item <题号> --reason <原因> --basis <依据文件>/);
  assert.match(qcDoc, /vs\.mjs exam retire --suite likeness-<系列> --item <题号> --reason <原因> --basis <依据文件>/);
  assert.match(qcDoc, /撤下考题改作对照（`exam retire`）/);
  assert.match(qcDoc, /retired_items/);
});
