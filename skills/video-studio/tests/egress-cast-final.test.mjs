import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { snapshot } from './fixtures/legacy-v8/harness.mjs';
import { signGate } from './fixtures/accept/make-film.mjs';
import { checkReviewCopy } from '../scripts/lib/audit.mjs';
import { sha256File } from '../scripts/lib/film.mjs';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, doc) => writeFileSync(path, JSON.stringify(doc, null, 2) + '\n', 'utf8');
const KIT = { id: 'studio-cast', model: 'midjourney', version: '9', channels: ['mj-web-9', 'mivo-9'] };

function buildCastFinal(dir, {
  finalDirRel = 'review/film-roll/prep/cast/character/final-001',
  imageName = 'hero-front.png',
  boardSourceRel = 'review/film-roll/v8/board/frame-01.png',
  withPreview = true,
  manifestOverrides = {},
} = {}) {
  const finalDir = join(dir, finalDirRel);
  mkdirSync(finalDir, { recursive: true });
  const imageRel = `${finalDirRel}/${imageName}`;
  const imageAbs = join(dir, imageRel);
  writeSyntheticPng(imageAbs, 160, 160, 'cast-final-hero');
  const imageSha = sha256File(imageAbs);

  // 同字节分镜原图（定稿由此挑图而来）
  const boardAbs = join(dir, boardSourceRel);
  mkdirSync(join(boardAbs, '..'), { recursive: true });
  cpSync(imageAbs, boardAbs);

  const finalDirName = finalDirRel.split('/').at(-1);
  let preview;
  let acceptanceSha = imageSha;
  if (withPreview) {
    const previewName = 'sheet-preview.svg';
    const previewAbs = join(finalDir, previewName);
    writeFileSync(previewAbs, '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>\n', 'utf8');
    const previewSha = sha256File(previewAbs);
    preview = { file: previewName, sha: previewSha };
    acceptanceSha = previewSha;
  }

  const manifest = {
    kind: '角色',
    phase: '已定稿',
    final: finalDirName,
    labels: ['正面全身'],
    images: [{ label: '正面全身', file: imageName, sha: imageSha, derivedFrom: '旧图挑选' }],
    confirmation: { sha: imageSha, reply: '锁定这张主图' },
    acceptance: { sha: acceptanceSha, reply: '本人确认定稿通过' },
    ...(preview ? { preview } : {}),
    ...manifestOverrides,
  };
  writeJson(join(finalDir, 'manifest.json'), manifest);
  return { finalDir, finalDirRel, imageRel, imageAbs, imageSha, boardSourceRel, manifestPath: join(finalDir, 'manifest.json'), manifest };
}

function setupFilm(t, {
  legacy = true,
  registerRef = true,
  refShaOverride = null,
  withPreview = true,
  manifestOverrides = {},
  preG0Allowlist = [],
  signG0 = true,
  legacyStyleG0Only = false,
} = {}) {
  const tmp = createTempEnv('vs-cast-final-');
  t.after(tmp.cleanup);
  const fx = legacy
    ? buildLegacyV8Fixture(tmp.root)
    : { filmDir: join(tmp.root, 'film'), signing: createTestSigningEnv(tmp.root, tmp.env) };
  const { filmDir: dir, signing } = fx;
  const file = rel => join(dir, rel);
  const asset = legacy ? 'refs/approved/ref-01.png' : 'board.png';
  if (!legacy) {
    cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
    writeSyntheticPng(file(asset), 200, 200, 'board');
    writeFileSync(file('orders.jsonl'), '');
  }

  const cast = buildCastFinal(dir, { withPreview, manifestOverrides });
  const film = readJson(file('film.json'));
  film.style = { ...film.style, kit: KIT };
  if (!legacy && !legacyStyleG0Only && signG0) {
    film.status = 'draft';
    film.video.approved_model = null;
  }
  if (!Array.isArray(film.characters) || film.characters.length === 0) {
    film.characters = [{ id: 'C1', name: '主角', refs: [] }];
  }
  if (!legacy && registerRef) {
    const refs = Array.isArray(film.characters[0].refs) ? film.characters[0].refs : [];
    refs.push({
      label: '定稿原件',
      file: cast.imageRel,
      sha256: refShaOverride ?? cast.imageSha,
      derivedFrom: '定角色定稿',
    });
    film.characters[0].refs = refs;
  }
  if (preG0Allowlist.length) {
    film.egress_allowlist = [...preG0Allowlist, ...(film.egress_allowlist ?? [])];
  }
  writeJson(file('film.json'), film);

  const run = (...args) => signing.runVs([...args, '--film', dir, '--json'],
    args[1] === 'sign' ? signing.envSign : signing.envVerify);
  const ok = (...args) => {
    const res = run(...args);
    assert.equal(res.status, 0, `${args.join(' ')}\n${res.stdout}\n${res.stderr}`);
    return JSON.parse(res.stdout);
  };

  if (legacy) {
    const marker = file('legacy-migration.json');
    writeJson(marker, { ...readJson(marker), film_sha256: sha256File(file('film.json')) });
    ok('adopt', 'rebase', '--character-map', fx.characterMapPath, '--board', fx.boardDir, '--reason', '定稿');
  }

  const requestGate = (gate, ...args) => ok('gate', 'request', '--gate', gate, '--file', asset, ...args);
  const sign = (req, decision = 'pass') => ok('gate', 'sign', '--request', req.request_path, '--decision', decision, '--words', '测试签批');
  if (signG0) {
    if (legacyStyleG0Only) {
      signGate(signing, dir, 'g0', [asset]);
    } else {
      sign(requestGate('g0', '--video-model', 'minimax-h3'));
      if (legacy && registerRef) {
        // 迁入片通过正式 adopt character-refs 补登角色定稿原件，再重签 g0 覆盖该登记
        const charId = readJson(file('film.json')).characters[0].id;
        const added = signing.runVs([
          'adopt', 'character-refs', '--project', dir, '--character', charId,
          '--ref', cast.imageRel, '--label', '定稿原件', '--derived-from', '定角色定稿',
          '--reason', '补登角色定稿原件', '--json',
        ], signing.envVerify);
        assert.equal(added.status, 0, `${added.stdout}\n${added.stderr}`);
        sign(requestGate('g0', '--video-model', 'minimax-h3'));
      }
    }
  }
  if (legacy) ok('resume', '--by', 'BUILD', '--quote', '恢复全片制作');
  ok('intent', 'add', '--id', 'auth-1019', '--quote', '在已签范围内由主控直接推进', '--message', 'test-1019');
  ok('standing', 'record', '--intent', 'auth-1019');
  writeFileSync(file('request.txt'), '申请外传角色定稿原件用于网页局改\n', 'utf8');

  const addExactRule = (pattern, services = 'mj-web') => {
    const first = readJson(file('film.json')).egress_allowlist[0].pattern;
    return ok('egress', 'allowlist-add', '--pattern', pattern, '--services', services,
      '--insert-before', first, '--reason', '角色定稿精确外传', '--request', 'request.txt');
  };

  const signEgress = (...extraFiles) => {
    const fileArgs = extraFiles.flatMap(p => ['--file', p]);
    return sign(requestGate('egress', ...fileArgs));
  };

  const assertReviewCopyRejected = (...args) => {
    const before = snapshot(dir);
    const res = run(...args);
    assert.equal(res.status, 3, `expected exit 3 for ${args.join(' ')}, got ${res.status}: ${res.stdout}${res.stderr}`);
    assert.equal(JSON.parse(res.stdout).code, 'REVIEW_COPY_FORBIDDEN', res.stdout);
    assert.deepEqual(snapshot(dir), before, '拒绝时必须零写入');
  };

  return { dir, file, signing, cast, run, ok, requestGate, sign, addExactRule, signEgress, assertReviewCopyRejected };
}

for (const legacy of [true, false]) {
  test(`SC1 正例（${legacy ? '迁入片' : '新片'}）：已登记角色定稿原件凭 #961 逐字精确规则与外传签批放行，同字节副本与分镜原图及 import 仍拒收`, t => {
    const { dir, file, cast, ok, addExactRule, signEgress, assertReviewCopyRejected } = setupFilm(t, { legacy });

    // 把同字节文件分别复制到 characters/ 与 shots/ 下，模拟审阅图副本冒充素材
    const charCopy = 'characters/copied-cast.png';
    const shotCopy = 'shots/P01/v1/copied-cast.png';
    mkdirSync(join(file(charCopy), '..'), { recursive: true });
    mkdirSync(join(file(shotCopy), '..'), { recursive: true });
    cpSync(cast.imageAbs, file(charCopy));
    cpSync(cast.imageAbs, file(shotCopy));

    // 为定稿原件、两个副本、分镜原图全部增补逐字精确 mj-web 规则并签外传
    addExactRule(cast.imageRel, 'mj-web,mivo');
    addExactRule(charCopy, 'mj-web');
    addExactRule(shotCopy, 'mj-web');
    addExactRule(cast.boardSourceRel, 'mj-web');
    signEgress();

    // 确认开拍批准经修订链承接后仍验签通过
    ok('gate', 'verify', '--gate', 'g0');
    ok('gate', 'verify', '--gate', 'egress');

    // 正例：定稿原件本身发 mj-web 与 mivo 均退出 0（仅允许追加 audit/egress-checks.jsonl 查重账本）
    for (const service of ['mj-web', 'mivo']) {
      const before = snapshot(dir);
      const res = ok('egress', 'check', '--asset', cast.imageRel, '--service', service);
      assert.equal(res.allowed, true);
      assert.equal(res.matched_rule, cast.imageRel);
      const after = snapshot(dir);
      delete after['audit/egress-checks.jsonl'];
      delete before['audit/egress-checks.jsonl'];
      assert.deepEqual(after, before);
    }

    // 反例 1：复制到 characters/ 和 shots/ 下的同字节副本仍退出 3、报 REVIEW_COPY_FORBIDDEN 且零写入
    assertReviewCopyRejected('egress', 'check', '--asset', charCopy, '--service', 'mj-web');
    assertReviewCopyRejected('egress', 'check', '--asset', shotCopy, '--service', 'mj-web');

    // 反例 2：与定稿同字节的另一张 review/ 分镜原图仍退出 3、报 REVIEW_COPY_FORBIDDEN 且零写入
    assertReviewCopyRejected('egress', 'check', '--asset', cast.boardSourceRel, '--service', 'mj-web');

    // 反例 3：同一张定稿原件走 import 仍退出 3、报 REVIEW_COPY_FORBIDDEN 且零写入
    const shotId = readJson(file('shots.json')).shots[0].id;
    assertReviewCopyRejected('import', '--shot', shotId, '--file', cast.imageRel, '--source', 'manual');
  });
}

test('SC1 正例（无预览总图的单图定稿 manifest）：acceptance.sha 等于原图摘要且带本人确认原话时放行', t => {
  const { dir, cast, ok, addExactRule, signEgress } = setupFilm(t, { legacy: false, withPreview: false });
  addExactRule(cast.imageRel, 'mj-web');
  signEgress();
  const before = snapshot(dir);
  const res = ok('egress', 'check', '--asset', cast.imageRel, '--service', 'mj-web');
  assert.equal(res.allowed, true);
  const after = snapshot(dir);
  delete after['audit/egress-checks.jsonl'];
  assert.deepEqual(after, before);
});

test('SC1 反例：只有通配规则（review/**）或精确规则不含本次服务时，即使外传已签也拒收 REVIEW_COPY_FORBIDDEN', t => {
  const defaultCastRel = 'review/film-roll/prep/cast/character/final-001/hero-front.png';
  const { cast, signEgress, assertReviewCopyRejected } = setupFilm(t, {
    legacy: false,
    preG0Allowlist: [
      { pattern: defaultCastRel, services: ['mivo'], requires_gate: 'egress' },
      { pattern: 'review/**', services: ['mj-web', 'mivo'], requires_gate: 'egress' },
    ],
  });
  signEgress();
  // mj-web 只能命中通配 review/**，不命中精确规则的 services，仍拒收
  assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mj-web');

  const wildcardOnly = setupFilm(t, {
    legacy: false,
    preG0Allowlist: [{ pattern: 'review/**', services: ['mj-web', 'mivo'], requires_gate: 'egress' }],
  });
  wildcardOnly.signEgress();
  wildcardOnly.assertReviewCopyRejected('egress', 'check', '--asset', wildcardOnly.cast.imageRel, '--service', 'mj-web');
  wildcardOnly.assertReviewCopyRejected('egress', 'check', '--asset', wildcardOnly.cast.imageRel, '--service', 'mivo');
});

test('SC1 反例：外传未签时 mj-web 与 mivo 走 CLI 均退出 3、报 REVIEW_COPY_FORBIDDEN 且零写入，普通素材仍报 EGRESS_DENIED', t => {
  const defaultCastRel = 'review/film-roll/prep/cast/character/final-001/hero-front.png';
  const { dir, file, signing, cast, run, assertReviewCopyRejected } = setupFilm(t, {
    legacy: false,
    preG0Allowlist: [{ pattern: defaultCastRel, services: ['mivo', 'mj-web'], requires_gate: 'egress' }],
  });
  assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mj-web');
  assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mivo');
  assert.throws(
    () => checkReviewCopy(dir, cast.imageRel, {
      env: signing.envVerify, pubPath: signing.pubPath, service: 'mj-web', exactEgressRule: true,
    }),
    err => err?.ruleCode === 'REVIEW_COPY_FORBIDDEN',
  );
  // 非审阅图普通素材未签外传仍由 requireMjEgress 拒收 EGRESS_DENIED，未放松任何门禁
  const normalAsset = 'shots/P01/v1/normal.png';
  mkdirSync(join(file(normalAsset), '..'), { recursive: true });
  writeSyntheticPng(file(normalAsset), 64, 64, 'normal-non-review');
  const before = snapshot(dir);
  const res = run('egress', 'check', '--asset', normalAsset, '--service', 'mj-web');
  assert.equal(res.status, 3);
  assert.equal(JSON.parse(res.stdout).code, 'EGRESS_DENIED');
  assert.deepEqual(snapshot(dir), before);
});

test('SC1 反例：film.json 角色 refs 摘要不符时拒收 REVIEW_COPY_FORBIDDEN 且零写入', t => {
  const { cast, addExactRule, signEgress, assertReviewCopyRejected } = setupFilm(t, {
    legacy: false,
    refShaOverride: 'a'.repeat(64),
  });
  addExactRule(cast.imageRel, 'mj-web');
  signEgress();
  assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mj-web');
});

test('SC1 反例：manifest 缺本人确认、阶段非已定稿、摘要不符、final 目录名不符或预览总图无效/被改均拒收 REVIEW_COPY_FORBIDDEN', t => {
  const { cast, addExactRule, signEgress, assertReviewCopyRejected } = setupFilm(t, { legacy: false });
  addExactRule(cast.imageRel, 'mj-web,mivo');
  signEgress();

  const originalRaw = readFileSync(cast.manifestPath, 'utf8');
  const mutations = [
    ['缺 acceptance 对象', m => { delete m.acceptance; }],
    ['acceptance.reply 为空白', m => { m.acceptance.reply = '   '; }],
    ['阶段不是已定稿', m => { m.phase = '看总图'; }],
    ['kind 不是角色', m => { m.kind = '道具'; }],
    ['manifest images 摘要不符', m => { m.images[0].sha = 'b'.repeat(64); }],
    ['manifest images 文件名不符', m => { m.images[0].file = 'other.png'; }],
    ['manifest final 字段与目录名不符', m => { m.final = 'final-999'; }],
    ['manifest acceptance.sha 与 preview.sha 不符', m => { m.acceptance.sha = 'c'.repeat(64); }],
    ['manifest preview.file 缺失', m => { m.preview.file = 'missing.svg'; }],
    ['manifest preview.file 超长 ENAMETOOLONG', m => { m.preview.file = 'a'.repeat(1100) + '.svg'; }],
    ['manifest preview.file 含 NUL 字节', m => { m.preview.file = 'bad\0.svg'; }],
  ];

  for (const [label, mutate] of mutations) {
    const mutated = JSON.parse(originalRaw);
    mutate(mutated);
    writeJson(cast.manifestPath, mutated);
    assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mj-web');
    assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mivo');
    writeFileSync(cast.manifestPath, originalRaw, 'utf8');
    // 确认每次还原后再看下一个反例（避免前一次残留污染）
    assert.ok(label);
  }

  // 磁盘上的预览总图文件本身被改 1 字节时也拒收
  const previewPath = join(cast.finalDir, cast.manifest.preview.file);
  const previewRaw = readFileSync(previewPath);
  writeFileSync(previewPath, Buffer.concat([previewRaw, Buffer.from(' ')]));
  assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mj-web');
  writeFileSync(previewPath, previewRaw);
});

test('SC1 反例：开拍批准未覆盖该角色参考图登记（未写入 refs / 旧式 g0 未签 film.json / 缺少 g0）均拒收 REVIEW_COPY_FORBIDDEN', t => {
  // 场景 A：有现代 g0 与已签外传，但该定稿未登记在 film.json 角色 refs 中
  {
    const { cast, addExactRule, signEgress, assertReviewCopyRejected } = setupFilm(t, {
      legacy: false,
      registerRef: false,
    });
    addExactRule(cast.imageRel, 'mj-web');
    signEgress();
    assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mj-web');
  }

  // 场景 B：有旧式 g0（未含 production、未签 film.json），即便 refs 与外传签批都存在仍拒收
  {
    const { cast, signEgress, assertReviewCopyRejected } = setupFilm(t, {
      legacy: false,
      registerRef: true,
      preG0Allowlist: [{ pattern: 'review/film-roll/prep/cast/character/final-001/hero-front.png', services: ['mj-web'], requires_gate: 'egress' }],
      signG0: true,
      legacyStyleG0Only: true,
    });
    signEgress();
    assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mj-web');
  }

  // 场景 C：缺少 g0，仅有外传签批时仍拒收
  {
    const { cast, signEgress, assertReviewCopyRejected } = setupFilm(t, {
      legacy: false,
      registerRef: true,
      preG0Allowlist: [{ pattern: 'review/film-roll/prep/cast/character/final-001/hero-front.png', services: ['mj-web'], requires_gate: 'egress' }],
      signG0: false,
    });
    signEgress();
    assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mj-web');
  }
});

test('SC1 反例：软链冒充 manifest.json 拒收 REVIEW_COPY_FORBIDDEN', t => {
  const { dir, cast, addExactRule, signEgress, assertReviewCopyRejected } = setupFilm(t, { legacy: false });
  addExactRule(cast.imageRel, 'mj-web');
  signEgress();
  const realManifest = join(dir, 'outside-manifest.json');
  writeFileSync(realManifest, readFileSync(cast.manifestPath));
  // 替换 manifest.json 为指向片内另一文件的软链
  const raw = readFileSync(cast.manifestPath);
  unlinkSync(cast.manifestPath);
  symlinkSync(realManifest, cast.manifestPath);
  assertReviewCopyRejected('egress', 'check', '--asset', cast.imageRel, '--service', 'mj-web');
  unlinkSync(cast.manifestPath);
  writeFileSync(cast.manifestPath, raw);
});
