import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { LEGACY_MIGRATION_MARKER, sha256File } from '../scripts/lib/film.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';
import { FIXTURES_DIR, runVs, writeFixturePreview } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { recordDispatchReceipt } from '../scripts/lib/dispatch.mjs';
import { buildExamPack, gradeExam } from '../scripts/lib/exam.mjs';
import { perfectVision, readJson, setupVisionEnv, syntheticScene } from './fixtures/vision/make-vision.mjs';

const LIKENESS_SUITE = 'likeness-synth-series';
const MODEL_QC = 'gemini-helium';
const MODEL_QC_B = 'meta/muse-ember-1.1';

function writeJson(filePath, data) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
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

function writeExamAsset(libDir, suite, name, seedOrSrc) {
  const rel = `assets/exam/${suite}/${name}`;
  const abs = join(libDir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  if (typeof seedOrSrc === 'string') {
    cpSync(seedOrSrc, abs);
  } else {
    writePng(abs, syntheticScene(seedOrSrc, { width: 96, height: 96 }));
  }
  return { file: rel, sha256: sha256File(abs), abs };
}

function makeRouteGrade({ status = 'trusted', model, items, stale = false }) {
  return {
    status,
    model_readback: model,
    pack_id: 'pack-test',
    graded_at: '2026-12-31T00:00:00.000Z',
    valid: status === 'trusted',
    invalid_reasons: [],
    recall: status === 'trusted' ? 1 : 0,
    false_positive: 0,
    covered_items: items,
    ...(stale ? { stale_after_retire: true } : {}),
  };
}

function buildReadyFixture(t, { mode = 'modern', handsVisible = true, faceCloseup = true, charRefs = true } = {}) {
  const fx = setupVisionEnv('vs-ready-');
  t.after(fx.cleanup);

  const refE = writeRefImage(fx.filmDir, 'refs/e-indep.png', 11);
  const refExamOnly = writeRefImage(fx.filmDir, 'refs/e-exam-dup.png', 12);

  const biblePath = join(fx.filmDir, 'bible.json');
  const bible = readJson(biblePath);
  bible.characters = [
    {
      id: 'E',
      name: '小艾',
      design: '圆眼睛、齐刘海短发',
      refs: charRefs ? [{ file: refE.file, sha256: refE.sha256 }] : [],
    },
    {
      id: 'F',
      name: '大明',
      design: '浓眉方下巴',
      refs: [{ file: refExamOnly.file, sha256: refExamOnly.sha256 }],
    },
  ];
  writeJson(biblePath, bible);

  const filmPath = join(fx.filmDir, 'film.json');
  const film = readJson(filmPath);
  film.characters = [
    { id: 'E', name: '小艾', refs: [] },
    { id: 'F', name: '大明', refs: [] },
  ];
  if (mode === 'modern') {
    film.status = 'draft';
    film.video = { ...film.video, approved_model: null };
  }
  writeJson(filmPath, film);

  if (mode === 'migrated') {
    writeJson(join(fx.filmDir, LEGACY_MIGRATION_MARKER), {
      schema: 1,
      mode: 'legacy-migrate',
      codename: film.codename,
      film_sha256: sha256File(filmPath),
      migrated_at: '2026-12-31T00:00:00.000Z',
      preserve_legacy_rules: {
        legacy_slots: true,
        legacy_egress: true,
        legacy_dual_qc: true,
        canary_version: false,
      },
    });
  }

  const shotsPath = join(fx.filmDir, 'shots.json');
  const shotsDoc = readJson(shotsPath);
  shotsDoc.shots[0].hands_visible = handsVisible;
  shotsDoc.shots[0].face_closeup = faceCloseup;
  shotsDoc.shots[0].characters = ['E'];
  shotsDoc.shots[1].hands_visible = false;
  shotsDoc.shots[1].face_closeup = false;
  shotsDoc.shots[1].characters = [];
  writeJson(shotsPath, shotsDoc);

  // 准备真实考卷清单（hands + likeness-synth-series）
  const handsPos = writeExamAsset(fx.libDir, 'hands', 'h-pos.png', 31);
  const handsNeg = writeExamAsset(fx.libDir, 'hands', 'h-neg.png', 32);
  const likePos = writeExamAsset(fx.libDir, LIKENESS_SUITE, 'l-pos.png', 41);
  const likeNeg = writeExamAsset(fx.libDir, LIKENESS_SUITE, 'l-neg.png', refExamOnly.abs);

  const likePosExtra = Array.from({ length: 9 }, (_, idx) => {
    const id = `L${idx + 3}`;
    const asset = writeExamAsset(fx.libDir, LIKENESS_SUITE, `l-pos-${idx + 2}.png`, 50 + idx);
    return {
      id,
      file: asset.file,
      sha256: asset.sha256,
      answer: { has_defect: true },
      source: { type: 'ruling_drift', character: 'E' },
    };
  });
  const likeItemIds = ['L1', 'L2', ...likePosExtra.map((it) => it.id)];

  const manifestPath = join(fx.libDir, 'data', 'exam-manifest.json');
  writeJson(manifestPath, {
    schema: 1,
    suites: {
      hands: {
        kind: 'vision',
        defect: 'hands_count',
        required_routes: ['video-qc', 'video-qc-b'],
        items: [
          { id: 'H1', file: handsPos.file, sha256: handsPos.sha256, answer: { has_defect: true } },
          { id: 'H2', file: handsNeg.file, sha256: handsNeg.sha256, answer: { has_defect: false } },
        ],
      },
      [LIKENESS_SUITE]: {
        kind: 'vision',
        defect: 'character_drift',
        required_routes: ['video-qc', 'video-qc-b'],
        items: [
          {
            id: 'L1',
            file: likePos.file,
            sha256: likePos.sha256,
            answer: { has_defect: true },
            source: { type: 'ruling_drift', character: 'E' },
          },
          {
            id: 'L2',
            file: likeNeg.file,
            sha256: likeNeg.sha256,
            answer: { has_defect: false },
            source: { type: 'g0_reference', file: refExamOnly.file, sha256: refExamOnly.sha256, character: 'F' },
          },
          ...likePosExtra,
        ],
      },
    },
  });

  const trustPath = join(fx.libDir, 'data', 'trust.json');
  const writeTrustRoutes = ({ handsQc = 'trusted', handsQcB = 'trusted', likeQc = 'trusted', likeQcB = 'trusted' } = {}) => {
    const suiteStatus = (a, b) => (a === 'trusted' && b === 'trusted' ? 'trusted' : 'untrusted');
    writeJson(trustPath, {
      schema: 1,
      suites: {
        hands: {
          kind: 'vision',
          status: suiteStatus(handsQc, handsQcB),
          by_route: {
            ...(handsQc ? { 'video-qc': makeRouteGrade({ status: handsQc, model: MODEL_QC, items: ['H1', 'H2'] }) } : {}),
            ...(handsQcB ? { 'video-qc-b': makeRouteGrade({ status: handsQcB, model: MODEL_QC_B, items: ['H1', 'H2'] }) } : {}),
          },
        },
        [LIKENESS_SUITE]: {
          kind: 'vision',
          status: suiteStatus(likeQc, likeQcB),
          by_route: {
            ...(likeQc ? { 'video-qc': makeRouteGrade({ status: likeQc, model: MODEL_QC, items: likeItemIds }) } : {}),
            ...(likeQcB ? { 'video-qc-b': makeRouteGrade({ status: likeQcB, model: MODEL_QC_B, items: likeItemIds }) } : {}),
          },
        },
      },
    });
  };
  writeTrustRoutes();

  return {
    ...fx,
    refs: { refE, refExamOnly },
    biblePath,
    filmPath,
    shotsPath,
    manifestPath,
    trustPath,
    writeTrustRoutes,
  };
}

test('SC1 特写角色缺对照图报 NO_CHARACTER_REFERENCE、仅有同源考题图报 NO_INDEPENDENT_REFERENCE，补登独立对照图后退出 0', (t) => {
  const fx = buildReadyFixture(t, { mode: 'modern', handsVisible: true, faceCloseup: true, charRefs: false });

  // 1) 目标角色 E 未登记任何对照图 → 退出 2 + NO_CHARACTER_REFERENCE
  const filmBefore1 = snapshotTree(fx.filmDir);
  const libBefore1 = snapshotTree(fx.libDir);
  const rMissing = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(rMissing.status, 2, rMissing.stdout + rMissing.stderr);
  const outMissing = JSON.parse(rMissing.stdout);
  assert.equal(outMissing.ok, false);
  assert.equal(outMissing.checks.face_references.ok, false);
  assert.equal(outMissing.checks.face_references.issues.length, 1);
  assert.equal(outMissing.checks.face_references.issues[0].shot, 'S06');
  assert.equal(outMissing.checks.face_references.issues[0].character.id, 'E');
  assert.equal(outMissing.checks.face_references.issues[0].code, 'NO_CHARACTER_REFERENCE');
  assert.deepEqual(snapshotTree(fx.filmDir), filmBefore1, '退出 2 时片子目录逐文件 SHA-256 必须不变');
  assert.deepEqual(snapshotTree(fx.libDir), libBefore1, '退出 2 时资料库逐文件 SHA-256 必须不变');

  // 2) 目标角色 F 仅有与考题同源的图 → 退出 2 + NO_INDEPENDENT_REFERENCE
  const shotsDoc = readJson(fx.shotsPath);
  shotsDoc.shots[0].characters = ['F'];
  writeJson(fx.shotsPath, shotsDoc);
  const rNotIndep = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(rNotIndep.status, 2, rNotIndep.stdout + rNotIndep.stderr);
  const outNotIndep = JSON.parse(rNotIndep.stdout);
  assert.equal(outNotIndep.checks.face_references.issues.length, 1);
  assert.equal(outNotIndep.checks.face_references.issues[0].shot, 'S06');
  assert.equal(outNotIndep.checks.face_references.issues[0].character.id, 'F');
  assert.equal(outNotIndep.checks.face_references.issues[0].code, 'NO_INDEPENDENT_REFERENCE');

  // 3) 特写镜头 characters 为空数组 → 退出 2 + NO_CHARACTER_REFERENCE
  shotsDoc.shots[0].characters = [];
  writeJson(fx.shotsPath, shotsDoc);
  const rEmptyChars = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(rEmptyChars.status, 2, rEmptyChars.stdout + rEmptyChars.stderr);
  const outEmptyChars = JSON.parse(rEmptyChars.stdout);
  assert.equal(outEmptyChars.checks.face_references.issues[0].shot, 'S06');
  assert.equal(outEmptyChars.checks.face_references.issues[0].code, 'NO_CHARACTER_REFERENCE');

  // 4) 为目标角色 E 登记独立对照图后，同一夹具退出 0
  shotsDoc.shots[0].characters = ['E'];
  writeJson(fx.shotsPath, shotsDoc);
  const bible = readJson(fx.biblePath);
  bible.characters.find((c) => c.id === 'E').refs = [{ file: fx.refs.refE.file, sha256: fx.refs.refE.sha256 }];
  writeJson(fx.biblePath, bible);

  const filmBeforeOk = snapshotTree(fx.filmDir);
  const libBeforeOk = snapshotTree(fx.libDir);
  const rOk = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(rOk.status, 0, rOk.stdout + rOk.stderr);
  const outOk = JSON.parse(rOk.stdout);
  assert.equal(outOk.ok, true);
  assert.equal(outOk.issues.length, 0);
  assert.equal(outOk.checks.face_references.ok, true);
  assert.deepEqual(snapshotTree(fx.filmDir), filmBeforeOk, '退出 0 时片子目录逐文件 SHA-256 必须不变');
  assert.deepEqual(snapshotTree(fx.libDir), libBeforeOk, '退出 0 时资料库逐文件 SHA-256 必须不变');
});

test('SC2 单路 untrusted、另一路 trusted：迁入片退出 2 并列出考卷和该路由；新片只要 video-qc-b 可信即通过', (t) => {
  // 1) 迁入片：video-qc untrusted、video-qc-b trusted → 退出 2，只列出 video-qc 失败
  const mig = buildReadyFixture(t, { mode: 'migrated', handsVisible: true, faceCloseup: true, charRefs: true });
  mig.writeTrustRoutes({ handsQc: 'trusted', handsQcB: 'trusted', likeQc: 'untrusted', likeQcB: 'trusted' });

  const rMigQcFail = runVs(['ready', '--film', mig.filmDir, '--gate', 'g0', '--json'], mig.env);
  assert.equal(rMigQcFail.status, 2, rMigQcFail.stdout + rMigQcFail.stderr);
  const outMigQcFail = JSON.parse(rMigQcFail.stdout);
  assert.equal(outMigQcFail.film.modern, false);
  assert.equal(outMigQcFail.film.legacy_migrated, true);
  assert.equal(outMigQcFail.checks.exams.ok, false);
  assert.deepEqual(
    outMigQcFail.checks.exams.issues.map((i) => ({ suite: i.suite, route: i.route })),
    [{ suite: LIKENESS_SUITE, route: 'video-qc' }],
  );

  // 2) 迁入片：video-qc trusted、video-qc-b untrusted → 退出 2，只列出 video-qc-b 失败
  mig.writeTrustRoutes({ handsQc: 'trusted', handsQcB: 'untrusted', likeQc: 'trusted', likeQcB: 'trusted' });
  const rMigQcBFail = runVs(['ready', '--film', mig.filmDir, '--gate', 'g0', '--json'], mig.env);
  assert.equal(rMigQcBFail.status, 2, rMigQcBFail.stdout + rMigQcBFail.stderr);
  const outMigQcBFail = JSON.parse(rMigQcBFail.stdout);
  assert.deepEqual(
    outMigQcBFail.checks.exams.issues.map((i) => ({ suite: i.suite, route: i.route })),
    [{ suite: 'hands', route: 'video-qc-b' }],
  );

  // 3) 迁入片：两路都是同模型（不独立）且 suite.status=untrusted → 退出 2
  const trustDupModel = readJson(mig.trustPath);
  trustDupModel.suites.hands.status = 'untrusted';
  trustDupModel.suites.hands.retest_reason = '双路模型必须独立且通过同一版本的所有分集';
  trustDupModel.suites.hands.by_route['video-qc'] = makeRouteGrade({ status: 'trusted', model: MODEL_QC_B, items: ['H1', 'H2'] });
  trustDupModel.suites.hands.by_route['video-qc-b'] = makeRouteGrade({ status: 'trusted', model: MODEL_QC_B, items: ['H1', 'H2'] });
  writeJson(mig.trustPath, trustDupModel);
  const rMigSameModel = runVs(['ready', '--film', mig.filmDir, '--gate', 'g0', '--json'], mig.env);
  assert.equal(rMigSameModel.status, 2, rMigSameModel.stdout + rMigSameModel.stderr);
  assert.ok(JSON.parse(rMigSameModel.stdout).checks.exams.issues.some((i) => i.suite === 'hands'));

  // 4) 迁入片两路独立可信 → 退出 0
  mig.writeTrustRoutes({ handsQc: 'trusted', handsQcB: 'trusted', likeQc: 'trusted', likeQcB: 'trusted' });
  const rMigOk = runVs(['ready', '--film', mig.filmDir, '--gate', 'g0', '--json'], mig.env);
  assert.equal(rMigOk.status, 0, rMigOk.stdout + rMigOk.stderr);

  // 5) 新片：video-qc untrusted（或缺失）、video-qc-b（Muse）trusted → 退出 0，不因 video-qc 报错
  const mod = buildReadyFixture(t, { mode: 'modern', handsVisible: true, faceCloseup: true, charRefs: true });
  mod.writeTrustRoutes({ handsQc: 'untrusted', handsQcB: 'trusted', likeQc: null, likeQcB: 'trusted' });
  const rModOk = runVs(['ready', '--film', mod.filmDir, '--gate', 'g0', '--json'], mod.env);
  assert.equal(rModOk.status, 0, rModOk.stdout + rModOk.stderr);
  const outModOk = JSON.parse(rModOk.stdout);
  assert.equal(outModOk.ok, true);
  assert.equal(outModOk.film.modern, true);
  assert.deepEqual(outModOk.film.qc_routes, ['video-qc-b']);

  // 6) 新片：video-qc trusted、video-qc-b untrusted → 退出 2，列出 video-qc-b
  mod.writeTrustRoutes({ handsQc: 'trusted', handsQcB: 'trusted', likeQc: 'trusted', likeQcB: 'untrusted' });
  const rModFail = runVs(['ready', '--film', mod.filmDir, '--gate', 'g0', '--json'], mod.env);
  assert.equal(rModFail.status, 2, rModFail.stdout + rModFail.stderr);
  const outModFail = JSON.parse(rModFail.stdout);
  assert.deepEqual(
    outModFail.checks.exams.issues.map((i) => ({ suite: i.suite, route: i.route })),
    [{ suite: LIKENESS_SUITE, route: 'video-qc-b' }],
  );
});

test('SC2 只有脸部特写时，新片仍查 hands，迁入片只查像本人考卷', (t) => {
  for (const mode of ['modern', 'migrated']) {
    const fx = buildReadyFixture(t, { mode, handsVisible: false, faceCloseup: true });
    fx.writeTrustRoutes({ handsQc: 'trusted', handsQcB: 'untrusted', likeQc: 'trusted', likeQcB: 'trusted' });
    const result = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
    assert.equal(result.status, mode === 'modern' ? 2 : 0, result.stdout + result.stderr);
    assert.deepEqual(
      JSON.parse(result.stdout).checks.exams.issues.map(({ suite, route }) => ({ suite, route })),
      mode === 'modern' ? [{ suite: 'hands', route: 'video-qc-b' }] : [],
    );
  }
});

test('SC3 开拍前出图额度超限退出 2；加额后通过；任一结果下片子目录与资料库逐文件 SHA-256 不变', (t) => {
  const fx = buildReadyFixture(t, { mode: 'migrated', handsVisible: true, faceCloseup: true, charRefs: true });
  const signing = createTestSigningEnv(fx.root, fx.env);

  // 写入 61 个去重后的开拍前出图任务号（默认上限 60）
  mkdirSync(join(fx.filmDir, 'v1'), { recursive: true });
  writeFileSync(
    join(fx.filmDir, 'v1', 'receipts.jsonl'),
    Array.from({ length: 61 }, (_, i) => JSON.stringify({ task_id: `pre-${i}` })).join('\n') + '\n',
    'utf8',
  );

  const filmSnap1 = snapshotTree(fx.filmDir);
  const libSnap1 = snapshotTree(fx.libDir);
  const rOver = signing.runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], signing.envVerify);
  assert.equal(rOver.status, 2, rOver.stdout + rOver.stderr);
  const outOver = JSON.parse(rOver.stdout);
  assert.equal(outOver.ok, false);
  assert.equal(outOver.checks.pre_budget.ok, false);
  assert.equal(outOver.checks.pre_budget.used, 61);
  assert.equal(outOver.checks.pre_budget.limit, 60);
  assert.equal(outOver.checks.pre_budget.remaining, -1);
  assert.equal(outOver.checks.pre_budget.code, 'PRE_BUDGET_EXCEEDED');
  assert.deepEqual(snapshotTree(fx.filmDir), filmSnap1, '额度不过时片子目录逐文件 SHA-256 必须不变');
  assert.deepEqual(snapshotTree(fx.libDir), libSnap1, '额度不过时资料库逐文件 SHA-256 必须不变');

  // 走正式 budget 签批加 20 次开拍前额度后，ready 退出 0 且不写文件
  const req = signing.runVs(
    ['gate', 'request', '--film', fx.filmDir, '--gate', 'budget', '--file', writeFixturePreview(fx.filmDir), '--json'],
    signing.envVerify,
  );
  assert.equal(req.status, 0, req.stdout + req.stderr);
  const sign = signing.runVs(
    ['gate', 'sign', '--request', JSON.parse(req.stdout).request_path, '--decision', 'pass', '--words', '加二十次', '--pre-tasks', '20', '--json'],
    signing.envSign,
  );
  assert.equal(sign.status, 0, sign.stdout + sign.stderr);

  const filmSnap2 = snapshotTree(fx.filmDir);
  const libSnap2 = snapshotTree(fx.libDir);
  const rPass = signing.runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], signing.envVerify);
  assert.equal(rPass.status, 0, rPass.stdout + rPass.stderr);
  const outPass = JSON.parse(rPass.stdout);
  assert.equal(outPass.ok, true);
  assert.equal(outPass.checks.pre_budget.used, 61);
  assert.equal(outPass.checks.pre_budget.limit, 80);
  assert.equal(outPass.checks.pre_budget.remaining, 19);
  assert.deepEqual(snapshotTree(fx.filmDir), filmSnap2, '通过时片子目录逐文件 SHA-256 必须不变');
  assert.deepEqual(snapshotTree(fx.libDir), libSnap2, '通过时资料库逐文件 SHA-256 必须不变');
});

test('读不到资料或参数非法退出 1，命令自动注册且人读输出逐项列明原因，全过程只读', (t) => {
  const fx = buildReadyFixture(t, { mode: 'modern', handsVisible: false, faceCloseup: false, charRefs: false });

  // 1) 命令自动注册检查
  const helpRes = runVs(['--help', '--json'], fx.env);
  assert.equal(helpRes.status, 0, helpRes.stdout + helpRes.stderr);
  assert.ok(JSON.parse(helpRes.stdout).commands.some((c) => c.name === 'ready'));

  // 2) 无特写无手部镜头的新片，即使 trust.json 为空也退出 0
  writeJson(fx.trustPath, { schema: 1, suites: {} });
  const rNoExamNeeded = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0'], fx.env);
  assert.equal(rNoExamNeeded.status, 0, rNoExamNeeded.stdout + rNoExamNeeded.stderr);
  assert.match(rNoExamNeeded.stdout, /开拍前全片就绪检查通过/);

  // 3) 参数错误退出 1
  assert.equal(runVs(['ready', '--film', fx.filmDir, '--json'], fx.env).status, 1);
  assert.equal(runVs(['ready', '--film', fx.filmDir, '--gate', 'g3', '--json'], fx.env).status, 1);

  // 4) 片子目录不存在退出 1
  const rNoDir = runVs(['ready', '--film', join(fx.root, 'missing-film'), '--gate', 'g0', '--json'], fx.env);
  assert.equal(rNoDir.status, 1, rNoDir.stdout + rNoDir.stderr);

  // 5) 资料库不可读（目录不存在）退出 1，片子目录不变
  const filmSnap = snapshotTree(fx.filmDir);
  const badLibEnv = { ...fx.env, VIDEO_STUDIO_LIB_DIR: join(fx.root, 'no-such-lib') };
  const rBadLib = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], badLibEnv);
  assert.equal(rBadLib.status, 1, rBadLib.stdout + rBadLib.stderr);
  assert.deepEqual(snapshotTree(fx.filmDir), filmSnap);

  // 6) trust.json 损坏退出 1
  writeFileSync(fx.trustPath, '{not valid json', 'utf8');
  const before = [snapshotTree(fx.filmDir), snapshotTree(fx.libDir)];
  const rBadTrust = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(rBadTrust.status, 1, rBadTrust.stdout + rBadTrust.stderr);

  assert.deepEqual([snapshotTree(fx.filmDir), snapshotTree(fx.libDir)], before);

  // 7) shots.json 缺失退出 1
  writeJson(fx.trustPath, { schema: 1, suites: {} });
  rmSync(fx.shotsPath);
  const rNoShots = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(rNoShots.status, 1, rNoShots.stdout + rNoShots.stderr);
});

test('人读输出在不通过时逐项列出镜号、角色、考卷、路由和错误码', (t) => {
  const fx = buildReadyFixture(t, { mode: 'migrated', handsVisible: true, faceCloseup: true, charRefs: false });
  fx.writeTrustRoutes({ handsQc: 'trusted', handsQcB: 'untrusted', likeQc: 'untrusted', likeQcB: 'trusted' });

  const r = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0'], fx.env);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /镜号=S06/);
  assert.match(r.stdout, /E（小艾）/);
  assert.match(r.stdout, /NO_CHARACTER_REFERENCE/);
  assert.match(r.stdout, /考卷=hands 路由=video-qc-b/);
  assert.match(r.stdout, new RegExp(`考卷=${LIKENESS_SUITE} 路由=video-qc`));
});

test('真实 exam pack + exam grade 单路判卷：新片仅过 video-qc-b 退出 0，迁入片缺 video-qc 退出 2；漏覆盖新题退出 2', (t) => {
  const fx = buildReadyFixture(t, { mode: 'modern', handsVisible: true, faceCloseup: true, charRefs: true });
  // 给考题涉及的角色 F 补一张独立参考图，使 likeness 考卷能真实出包与判卷
  const refFIndep = writeRefImage(fx.filmDir, 'refs/f-indep.png', 22);
  const bible = readJson(fx.biblePath);
  bible.characters.find((c) => c.id === 'F').refs.push({ file: refFIndep.file, sha256: refFIndep.sha256 });
  writeJson(fx.biblePath, bible);
  // 清空 trust.json，用真实 exam pack + exam grade 只考 video-qc-b（Muse）
  writeJson(fx.trustPath, { schema: 1, suites: {} });

  for (const suite of ['hands', LIKENESS_SUITE]) {
    const packRes = runVs(['exam', 'pack', '--role', 'qc', '--suite', suite, '--film', fx.filmDir, '--json'], fx.env);
    assert.equal(packRes.status, 0, packRes.stdout + packRes.stderr);
    const pack = JSON.parse(packRes.stdout);
    const key = readJson(join(fx.libDir, 'data', 'qc-keys', 'exam', suite, `${pack.pack_id}.json`));
    const defectType = suite === 'hands' ? 'hands_count' : '错主体';
    const sheetPath = join(fx.root, `sheet-${suite}.json`);
    writeJson(sheetPath, {
      schema: 1,
      pack_id: key.pack_id,
      items: key.items.map((k) => ({
        id: k.id,
        code: k.code,
        hands: [],
        defects: k.has_defect ? [{ type: defectType, note: 'defect' }] : [],
        pass: !k.has_defect,
      })),
    });
    const gradeRes = runVs(
      ['exam', 'grade', '--suite', suite, '--vision', sheetPath, '--verifier-model', MODEL_QC_B, '--route', 'video-qc-b', '--json'],
      fx.env,
    );
    assert.equal(gradeRes.status, 0, gradeRes.stdout + gradeRes.stderr);
    const graded = JSON.parse(gradeRes.stdout);
    assert.equal(graded.status, 'trusted');
    assert.equal(graded.suite_status, 'untrusted', '仅考 video-qc-b 时旧片双路总状态仍为 untrusted');
  }

  // 新片只看 video-qc-b：通过真实 exam grade 后 ready 退出 0
  const rModern = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(rModern.status, 0, rModern.stdout + rModern.stderr);

  // 加上迁入标记后同一片子按双路核对：缺 video-qc，退出 2 且只报 video-qc
  const filmDoc = readJson(fx.filmPath);
  writeJson(join(fx.filmDir, LEGACY_MIGRATION_MARKER), {
    schema: 1,
    mode: 'legacy-migrate',
    codename: filmDoc.codename,
    film_sha256: sha256File(fx.filmPath),
    migrated_at: '2026-12-31T00:00:00.000Z',
    preserve_legacy_rules: {
      legacy_slots: true,
      legacy_egress: true,
      legacy_dual_qc: true,
      canary_version: false,
    },
  });
  const rMigrated = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(rMigrated.status, 2, rMigrated.stdout + rMigrated.stderr);
  const outMigrated = JSON.parse(rMigrated.stdout);
  assert.deepEqual(
    outMigrated.checks.exams.issues.map((i) => ({ suite: i.suite, route: i.route })),
    [
      { suite: 'hands', route: 'video-qc' },
      { suite: LIKENESS_SUITE, route: 'video-qc' },
    ],
  );

  // 去掉迁入标记回到新片，但向 exam-manifest 新增 1 道未覆盖考题 → Muse 考卷过期，退出 2
  rmSync(join(fx.filmDir, LEGACY_MIGRATION_MARKER));
  const extraAsset = writeExamAsset(fx.libDir, 'hands', 'h-extra.png', 55);
  const manifest = readJson(fx.manifestPath);
  manifest.suites.hands.items.push({
    id: 'H3',
    file: extraAsset.file,
    sha256: extraAsset.sha256,
    answer: { has_defect: true },
  });
  writeJson(fx.manifestPath, manifest);
  const rStale = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(rStale.status, 2, rStale.stdout + rStale.stderr);
  assert.deepEqual(
    JSON.parse(rStale.stdout).checks.exams.issues.map((i) => ({ suite: i.suite, route: i.route })),
    [{ suite: 'hands', route: 'video-qc-b' }],
  );
});

test('未知角色作为检查失败（退出 2）上报，不阻断其余检查项汇总', (t) => {
  const fx = buildReadyFixture(t, { mode: 'modern', handsVisible: true, faceCloseup: true, charRefs: true });
  const shotsDoc = readJson(fx.shotsPath);
  shotsDoc.shots[0].characters = ['NO_SUCH_CHAR'];
  writeJson(fx.shotsPath, shotsDoc);
  fx.writeTrustRoutes({ handsQc: 'untrusted', handsQcB: 'untrusted', likeQc: 'trusted', likeQcB: 'trusted' });

  const r = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.checks.face_references.issues[0].shot, 'S06');
  assert.equal(out.checks.face_references.issues[0].code, 'UNKNOWN_CHARACTER');
  const human = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0'], fx.env);
  assert.equal(human.status, 2, human.stdout + human.stderr);
  assert.match(human.stdout, /镜号=S06 角色=NO_SUCH_CHAR 错误码=UNKNOWN_CHARACTER/);
  assert.equal(out.checks.exams.issues.length, 1);
  assert.equal(out.checks.exams.issues[0].suite, 'hands');
  assert.equal(out.checks.pre_budget.ok, true);
});

function runReady(fx, status) {
  const result = runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], fx.env);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

for (const field of ['manifestPath', 'trustPath']) {
  test(`需要考卷时缺少 ${field} 退出 1，不接受遗留成绩`, (t) => {
    const fx = buildReadyFixture(t, { mode: 'migrated' });
    runReady(fx, 0);
    rmSync(fx[field]);
    runReady(fx, 1);
  });
}

test('迁入片成绩缺覆盖记录时精确指出失败路由，缺清单条目也不能放行', (t) => {
  const fx = buildReadyFixture(t, { mode: 'migrated' });
  const trust = readJson(fx.trustPath);
  delete trust.suites.hands.by_route['video-qc'].covered_items;
  writeJson(fx.trustPath, trust);
  assert.deepEqual(runReady(fx, 2).checks.exams.issues.map(i => i.route), ['video-qc']);
  fx.writeTrustRoutes();
  const manifest = readJson(fx.manifestPath);
  delete manifest.suites.hands;
  writeJson(fx.manifestPath, manifest);
  assert.deepEqual(runReady(fx, 2).checks.exams.issues.map(i => i.suite), ['hands', 'hands']);
});

test('首次签 change 后重签仍按新片只查 video-qc-b', (t) => {
  const fx = buildReadyFixture(t, { faceCloseup: false });
  fx.writeTrustRoutes({ handsQc: null });
  const s = createTestSigningEnv(fx.root, fx.env);
  const request = () => {
    const r = s.runVs(['gate', 'request', '--gate', 'g0', '--film', fx.filmDir,
      '--file', writeFixturePreview(fx.filmDir), '--json'], s.envVerify);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const req = JSON.parse(r.stdout);
    assert.ok(req.request.production);
    return req.request_path;
  };
  const sign = s.runVs(['gate', 'sign', '--request', request(), '--decision', 'change',
    '--words', 'change', '--json'], s.envSign);
  assert.equal(sign.status, 0, sign.stdout + sign.stderr);
  request();
  const ready = s.runVs(['ready', '--film', fx.filmDir, '--gate', 'g0', '--json'], s.envVerify);
  assert.equal(ready.status, 0, ready.stdout + ready.stderr);
  assert.deepEqual(JSON.parse(ready.stdout).film.qc_routes, ['video-qc-b']);
});

test('同镜未知角色不遮掉其他角色缺图和同源图', (t) => {
  const fx = buildReadyFixture(t, { charRefs: false });
  const shots = readJson(fx.shotsPath);
  shots.shots[0].characters = ['E', 'Z', 'F'];
  writeJson(fx.shotsPath, shots);
  const issues = runReady(fx, 2).checks.face_references.issues;
  assert.deepEqual(issues.map(i => [i.character?.id ?? i.character, i.code]).sort(), [
    ['E', 'NO_CHARACTER_REFERENCE'], ['F', 'NO_INDEPENDENT_REFERENCE'], ['Z', 'UNKNOWN_CHARACTER'],
  ]);
});

test('损坏参考图和撤题未重考同时列出', (t) => {
  const fx = buildReadyFixture(t);
  writeFileSync(fx.refs.refE.abs, 'broken');
  const manifest = readJson(fx.manifestPath);
  manifest.suites.hands.items[0].status = 'retired';
  writeJson(fx.manifestPath, manifest);
  const { checks } = runReady(fx, 2);
  assert.match(checks.face_references.issues[0].code, /^CHARACTER_REF_(INVALID_IMAGE|SHA_MISMATCH)$/);
  assert.deepEqual(checks.exams.issues.map(i => i.suite), ['hands']);
});

function pairedReady(t) {
  const fx = buildReadyFixture(t, { mode: 'migrated', faceCloseup: false });
  const manifest = readJson(fx.manifestPath);
  const hands = manifest.suites.hands;
  hands.pair_version = 1;
  hands.items.forEach(item => { item.pair = item.split = 'calibration'; item.source = { type: 'synthetic' }; });
  for (const [index, original] of hands.items.slice().entries()) {
    const asset = writeExamAsset(fx.libDir, 'hands', 'hold-' + index + '.png', 72 + index);
    hands.items.push({ ...original, id: 'hold-' + index, file: asset.file, sha256: asset.sha256,
      pair: 'holdout', split: 'holdout' });
  }
  writeJson(fx.manifestPath, manifest);
  writeJson(fx.trustPath, { schema: 1, suites: {} });
  fx.grade = (verifierModel, route, split) => {
    const { pack_id } = buildExamPack({ role: 'qc', split, suite: 'hands', env: fx.env });
    const key = readJson(join(fx.libDir, 'data/qc-keys/exam/hands', pack_id + '.json'));
    const visionPath = join(fx.root, 'answers.json');
    writeJson(visionPath, perfectVision(key, {
      defectFor: k => k.has_defect ? [{ type: 'hands_count', note: '' }] : [],
    }));
    gradeExam({ suite: 'hands', visionPath, verifierModel, route, env: fx.env });
  };
  fx.assign = (role, model_group) => recordDispatchReceipt(fx.filmDir, {
    role, env: fx.env, receipt: { model_group, managed_by: 'model-group', session_id: role + model_group },
  });
  return fx;
}

test('旧片已登记 Qwen4 与 Muse 时核对两集资格，不能靠成绩自动改派', t => {
  const fx = pairedReady(t);
  for (const split of ['calibration', 'holdout']) {
    fx.grade('qwen/qwen4-35b-a3b', 'video-qc', split);
    fx.grade(MODEL_QC_B, 'video-qc-b', split);
  }
  runReady(fx, 2);
  fx.assign('qc', 'video-qc-q');
  runReady(fx, 0);
  fx.assign('qc-b', 'video-qc-q');
  assert.match(runReady(fx, 2).checks.exams.issues[0].reason, /同模型裁定/);
  fx.assign('qc-b', 'video-qc-b');
  runReady(fx, 0);
  fx.assign('qc', 'video-qc');
  runReady(fx, 2);
});

test('旧片改派后不能借用原双路成绩，Qwen4 少考一集仍须拦截', t => {
  const fx = pairedReady(t);
  for (const split of ['calibration', 'holdout']) {
    fx.grade(MODEL_QC, 'video-qc', split);
    fx.grade(MODEL_QC_B, 'video-qc-b', split);
  }
  runReady(fx, 0);
  fx.assign('qc-b', 'video-qc-q');
  const missing = () => assert.deepEqual(runReady(fx, 2).checks.exams.issues.map(i => i.route), ['video-qc-b']);
  missing();
  fx.grade('qwen/qwen4-35b-a3b', 'video-qc-b', 'calibration');
  missing();
  fx.grade('qwen/qwen4-35b-a3b', 'video-qc-b', 'holdout');
  runReady(fx, 0);
  const manifest = readJson(fx.manifestPath);
  manifest.suites.hands.items[0].answer.has_defect = false;
  manifest.suites.hands.items[1].answer.has_defect = true;
  writeJson(fx.manifestPath, manifest);
  assert.ok(runReady(fx, 2).checks.exams.issues.some(i => i.route === 'video-qc-b' && /Qwen4/.test(i.reason)));
});
