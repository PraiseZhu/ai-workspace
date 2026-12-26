import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  LEGACY_MIGRATION_MARKER,
  adoptProject,
  readFilm,
  readLegacyMigration,
  sha256File,
} from '../scripts/lib/film.mjs';
import { createGateRequest, hasLegacyDualQc, hasProduction, signGateRequest, verifyGate } from '../scripts/lib/approvals.mjs';
import { FORBIDDEN_DISPATCH_FIELDS } from '../scripts/lib/dispatch.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';
import { loadQcPolicy } from '../scripts/lib/qc-policy.mjs';
import { appendOrderRecord, draftAction } from '../scripts/lib/orders.mjs';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv, syntheticHand } from './fixtures/vision/make-vision.mjs';

function snapshotDirHashes(rootDir) {
  const result = {};
  const walk = (cur, prefix = '') => {
    if (!existsSync(cur)) return;
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(cur, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) result[rel] = sha256File(abs);
    }
  };
  walk(rootDir);
  return result;
}

test('SC1/SC5 adopt --legacy-migrate --check 只读列出缺失目录；正式迁入不改 film.json、不写 canary_version，不带参数仍报 ALREADY_FILM', () => {
  const tmp = createTempEnv('vs-legacy-migrate-');
  try {
    const filmDir = join(tmp.root, 'legacy-film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    mkdirSync(join(filmDir, 'approvals', 'requests'), { recursive: true });
    writeFileSync(join(filmDir, 'approvals', 'existing.txt'), 'keep-me\n', 'utf8');

    const filmJsonPath = join(filmDir, 'film.json');
    const beforeFilmSha = sha256File(filmJsonPath);
    const beforeApprovals = snapshotDirHashes(join(filmDir, 'approvals'));
    assert.equal(Object.hasOwn(readFilm(filmDir), 'canary_version'), false);

    // 不带 --legacy-migrate 时，已有 film.json 仍报 ALREADY_FILM（exit 3）
    const assetListPath = join(FIXTURES_DIR, 'asset-list.json');
    const rReject = runVs(
      ['adopt', '--project', filmDir, '--asset-list', assetListPath],
      tmp.env,
    );
    assert.equal(rReject.status, 3);
    assert.match(rReject.stderr, /ALREADY_FILM/);
    assert.equal(sha256File(filmJsonPath), beforeFilmSha);

    // 单独传 --check 不带 --legacy-migrate 拒绝
    const rBadCheck = runVs(['adopt', '--project', filmDir, '--check'], tmp.env);
    assert.notEqual(rBadCheck.status, 0);
    assert.match(rBadCheck.stderr, /INVALID_FLAG/);

    // --legacy-migrate --check 只读检查：列出缺失目录，不动磁盘
    const rCheck = runVs(
      ['adopt', '--project', filmDir, '--legacy-migrate', '--check', '--json'],
      tmp.env,
    );
    assert.equal(rCheck.status, 0, rCheck.stderr + rCheck.stdout);
    const checkOut = JSON.parse(rCheck.stdout);
    assert.equal(checkOut.ok, true);
    assert.equal(checkOut.mode, 'legacy-migrate');
    assert.equal(checkOut.check, true);
    assert.equal(checkOut.film_sha256, beforeFilmSha);
    assert.equal(checkOut.has_canary_version, false);
    assert.equal(checkOut.marker_exists, false);
    assert.equal(checkOut.would_create_marker, true);
    assert.ok(checkOut.missing_dirs.includes('board'));
    assert.ok(checkOut.missing_dirs.includes('cast'));
    assert.equal(checkOut.created_dirs.length, 0);
    assert.equal(existsSync(join(filmDir, 'board')), false);
    assert.equal(existsSync(join(filmDir, 'cast')), false);
    assert.equal(existsSync(join(filmDir, LEGACY_MIGRATION_MARKER)), false);
    assert.equal(sha256File(filmJsonPath), beforeFilmSha);
    assert.deepEqual(snapshotDirHashes(join(filmDir, 'approvals')), beforeApprovals);

    // 正式迁入：只新增缺失目录和迁入标记，film.json 前后 SHA-256 一致，不写 canary_version
    const rMigrate = runVs(
      ['adopt', '--project', filmDir, '--legacy-migrate', '--json'],
      tmp.env,
    );
    assert.equal(rMigrate.status, 0, rMigrate.stderr + rMigrate.stdout);
    const migrateOut = JSON.parse(rMigrate.stdout);
    assert.equal(migrateOut.ok, true);
    assert.equal(migrateOut.check, false);
    assert.equal(migrateOut.film_sha256, beforeFilmSha);
    assert.equal(migrateOut.has_canary_version, false);
    assert.equal(migrateOut.marker_created, true);
    assert.ok(migrateOut.created_dirs.includes('board'));
    assert.ok(migrateOut.created_dirs.includes('cast'));
    assert.equal(existsSync(join(filmDir, 'board')), true);
    assert.equal(existsSync(join(filmDir, 'cast')), true);
    assert.equal(existsSync(join(filmDir, LEGACY_MIGRATION_MARKER)), true);
    assert.equal(sha256File(filmJsonPath), beforeFilmSha);
    assert.equal(Object.hasOwn(readFilm(filmDir), 'canary_version'), false);
    assert.deepEqual(snapshotDirHashes(join(filmDir, 'approvals')), beforeApprovals);

    const marker = readLegacyMigration(filmDir, { required: true });
    assert.equal(marker.codename, 'synth-film');
    assert.equal(marker.film_sha256, beforeFilmSha);

    // 再次运行 --legacy-migrate 不覆盖迁入标记、不改 film.json
    const markerShaBefore = sha256File(join(filmDir, LEGACY_MIGRATION_MARKER));
    const rAgain = runVs(['adopt', '--project', filmDir, '--legacy-migrate', '--json'], tmp.env);
    assert.equal(rAgain.status, 0, rAgain.stderr + rAgain.stdout);
    const againOut = JSON.parse(rAgain.stdout);
    assert.equal(againOut.already_migrated, true);
    assert.equal(againOut.marker_created, false);
    assert.equal(sha256File(join(filmDir, LEGACY_MIGRATION_MARKER)), markerShaBefore);
    assert.equal(sha256File(filmJsonPath), beforeFilmSha);

    // 缺少 film.json 或 film.json 为软链时拒绝
    const emptyDir = join(tmp.root, 'no-film');
    mkdirSync(emptyDir);
    assert.throws(() => adoptProject({ projectDir: emptyDir, legacyMigrate: true }), /FILE_NOT_FOUND|已有 film\.json/);
    const linkDir = join(tmp.root, 'link-film');
    mkdirSync(linkDir);
    symlinkSync(filmJsonPath, join(linkDir, 'film.json'));
    assert.throws(() => adoptProject({ projectDir: linkDir, legacyMigrate: true }), /符号链接/);
  } finally {
    tmp.cleanup();
  }
});

test('SC2 迁入片 g0 带 production 与已批模型并覆盖 film.json 与定稿指纹；旧 g1/budget/scope/egress 与双路验片照旧生效且旧名额、外传与迁入标记受保护', async () => {
  const tmp = createTempEnv('vs-legacy-g0-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const { synthesizeReport } = await import(
      pathToFileURL(join(signing.sandboxRoot, 'scripts', 'lib', 'qc-vision.mjs')).href
    );
    const filmDir = join(tmp.root, 'legacy-prod-film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const filmJsonPath = join(filmDir, 'film.json');

    // 1. 先按旧流程签齐旧 g0、g1、budget、scope（含旧名额凭证 scope.json 与非脸部特写镜头 S07 双路验片约定）、egress
    const oldPack = join(filmDir, 'review', 'old-g0');
    mkdirSync(oldPack, { recursive: true });
    writeSyntheticPng(join(oldPack, 'style.png'), 320, 180, 'old-style');
    const oldG0Req = createGateRequest(filmDir, {
      gate: 'g0',
      packDir: oldPack,
      env: signing.envVerify,
      pubPath: signing.pubPath,
    });
    assert.equal(oldG0Req.request.production, undefined);
    signGateRequest(
      { requestPath: oldG0Req.request_path, decision: 'pass', words: '旧版定画风通过' },
      { env: signing.envSign, pubPath: signing.pubPath },
    );

    grantSignedBudget(filmDir, signing, {
      gate: 'g1',
      images: 10,
      videos: 10,
      videoSec: 60,
      videoModel: 'minimax-h3',
    });
    const budgetPack = join(filmDir, 'review', 'budget-pack');
    mkdirSync(budgetPack, { recursive: true });
    writeSyntheticPng(join(budgetPack, 'budget.png'), 320, 180, 'budget-evidence');
    grantSignedBudget(filmDir, signing, {
      gate: 'budget',
      packDir: budgetPack,
      images: 5,
      videos: 2,
      videoSec: 12,
      videoModel: null,
    });

    const scopePack = join(filmDir, 'limits');
    mkdirSync(scopePack, { recursive: true });
    mkdirSync(join(filmDir, 'qc', 'S07', 'v1'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'policy.json'),
      JSON.stringify({
        schema: 1,
        dual_qc_shots: ['S07'],
        same_model_arbiter_shots: [],
        hand_correction_shots: [],
      }),
      'utf8',
    );
    writeFileSync(
      join(scopePack, 'scope.json'),
      JSON.stringify({
        version: 1,
        upgrade_slot_adjustments: {
          adjustments: [
            { shot: 'S06', upgrades_after: 2, drafts: [{ message_id: 'p1' }, { message_id: 'p6' }] },
          ],
        },
      }),
      'utf8',
    );
    const scopeReq = createGateRequest(filmDir, {
      gate: 'scope',
      packDir: scopePack,
      files: ['qc/policy.json'],
      env: signing.envVerify,
      pubPath: signing.pubPath,
    });
    signGateRequest(
      { requestPath: scopeReq.request_path, decision: 'pass', words: '旧版名额与双路验片约定通过' },
      { env: signing.envSign, pubPath: signing.pubPath },
    );

    const egressReq = createGateRequest(filmDir, {
      gate: 'egress',
      files: ['film.json'],
      env: signing.envVerify,
      pubPath: signing.pubPath,
    });
    signGateRequest(
      { requestPath: egressReq.request_path, decision: 'pass', words: '旧版外传白名单通过' },
      { env: signing.envSign, pubPath: signing.pubPath },
    );

    const synthKey = { pack_id: 'test-dual', inputs: [], items: [], stage: 'final', kind: 'keyframe' };
    const requiredBefore = synthesizeReport({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      env: signing.envVerify,
      libDir: tmp.root,
      key: synthKey,
    }).report.required_routes;
    assert.deepEqual(requiredBefore, ['video-qc', 'video-qc-b'], '签新版 g0 前非脸部特写镜头 S07 应要求双路验片');

    // 2. 在旧批准都签完后记录 film.json 原始指纹，再跑 adopt --legacy-migrate 接入新流程
    const preMigrateFilmSha = sha256File(filmJsonPath);
    const migrated = adoptProject({ projectDir: filmDir, legacyMigrate: true });
    assert.equal(migrated.ok, true);
    assert.equal(sha256File(filmJsonPath), preMigrateFilmSha);
    const markerPath = join(filmDir, LEGACY_MIGRATION_MARKER);
    const markerSha = sha256File(markerPath);

    // 3. 准备定稿材料包
    const finalPack = join(filmDir, 'review', 'migrated-g0');
    mkdirSync(finalPack, { recursive: true });
    const finalImg = join(finalPack, 'final-board.png');
    writeSyntheticPng(finalImg, 320, 180, 'migrated-final-board');
    writeFileSync(join(finalPack, 'summary.json'), JSON.stringify({ migrated: true }), 'utf8');

    // 与 film.json.video.approved_model 冲突时拒绝
    assert.throws(
      () =>
        createGateRequest(filmDir, {
          gate: 'g0',
          packDir: finalPack,
          videoModel: 'seedance-2.5',
          env: signing.envVerify,
          pubPath: signing.pubPath,
        }),
      (err) => err.ruleCode === 'FILM_MODEL_CONFLICT',
    );

    // 4. 发起迁入片新版 g0 请求并签名
    const newG0Req = createGateRequest(filmDir, {
      gate: 'g0',
      packDir: finalPack,
      videoModel: 'minimax-h3',
      env: signing.envVerify,
      pubPath: signing.pubPath,
    });
    assert.equal(newG0Req.version, 2);
    assert.equal(newG0Req.request.video_model, 'minimax-h3');
    assert.equal(newG0Req.request.production.legacy_migrate, true);
    assert.equal(newG0Req.request.production.film_sha256, preMigrateFilmSha);
    assert.equal(newG0Req.request.production.marker_sha256, markerSha);
    assert.ok(
      newG0Req.request.files.some((f) => f.path === 'film.json' && f.sha256 === preMigrateFilmSha),
      '新版 g0 请求必须覆盖原 film.json 指纹',
    );
    assert.ok(
      newG0Req.request.files.some((f) => f.path === LEGACY_MIGRATION_MARKER && f.sha256 === markerSha),
      '新版 g0 请求必须覆盖 legacy-migration.json 指纹',
    );
    assert.ok(
      newG0Req.request.files.some((f) => f.path === 'review/migrated-g0/final-board.png'),
      '新版 g0 请求必须覆盖定稿材料指纹',
    );

    const signedG0 = signGateRequest(
      { requestPath: newG0Req.request_path, decision: 'pass', words: '同意旧片迁入新版开拍' },
      { env: signing.envSign, pubPath: signing.pubPath },
    );
    assert.equal(signedG0.version, 2);
    assert.equal(signedG0.film_model_updated, false);
    assert.equal(sha256File(filmJsonPath), preMigrateFilmSha);

    // 5. 新版 g0 与旧 g1/budget/scope/egress 全部验签通过，且双路验片判据不变
    const verifyOpts = { env: signing.envVerify, pubPath: signing.pubPath };
    const g0Verified = verifyGate(filmDir, 'g0', verifyOpts);
    assert.equal(g0Verified.version, 2);
    assert.equal(g0Verified.payload.video_model, 'minimax-h3');
    assert.equal(g0Verified.payload.production.legacy_migrate, true);
    assert.equal(hasProduction(filmDir, verifyOpts), true);
    assert.equal(hasProduction(filmDir, { ...verifyOpts, preserveLegacyDualQc: true }), false);
    for (const oldGate of ['g1', 'budget', 'scope', 'egress']) {
      const res = verifyGate(filmDir, oldGate, verifyOpts);
      assert.equal(res.ok, true, `旧 ${oldGate} 应继续验签通过`);
    }
    const qcPolicy = loadQcPolicy(filmDir, verifyOpts);
    assert.deepEqual(qcPolicy.dual_qc_shots, ['S07']);
    const requiredAfter = synthesizeReport({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      env: signing.envVerify,
      libDir: tmp.root,
      key: synthKey,
    }).report.required_routes;
    assert.deepEqual(requiredAfter, ['video-qc', 'video-qc-b'], '签新版 g0 后非脸部特写镜头 S07 仍须要求双路验片');

    // 6. 旧名额凭证（scope.json upgrade_slot_adjustments）不被新版 g0 替代或放宽
    const now = Date.now();
    const mkClip = (name, content) => {
      const abs = join(filmDir, name);
      writeFileSync(abs, content);
      return sha256File(abs);
    };
    const s06Clip = mkClip('s06.mp4', 's06-video');
    const s07Clip = mkClip('s07.mp4', 's07-video');
    for (const [id, shot, clip, clipSha, plat] of [
      ['p1', 'S06', 's06.mp4', s06Clip, 'p1'],
      ['d6', 'S06', 's06.mp4', s06Clip, 'p6'],
      ['d7', 'S06', 's06.mp4', s06Clip, 'p7'],
      ['d2', 'S07', 's07.mp4', s07Clip, 'p2'],
      ['d8', 'S07', 's07.mp4', s07Clip, 'p8'],
    ]) {
      appendOrderRecord(filmDir, {
        type: 'order',
        order_id: id,
        shot,
        step: 'video',
        service: 'mivo',
        duration_sec: 1,
        video_model: 'minimax-h3',
        input_sha: `in-${id}`,
        created_at: new Date(now - 5000).toISOString(),
        phase: 'draft',
        segment: shot === 'S06' ? '1' : '2',
      });
      appendOrderRecord(filmDir, {
        type: 'collect',
        shot,
        order_id: id,
        files: [{ path: clip, sha256: clipSha }],
        platform_order_id: plat,
      });
    }
    const cardsManifest = join(filmDir, 'cards.json');
    const cards = [
      {
        video: 's06.mp4',
        sha256: s06Clip,
        segment: '1',
        shots: ['S06'],
        items: [
          {
            shot: 'S06',
            mivo_drafts: [
              { message_id: 'p1', source_draft: 's06.mp4' },
              { message_id: 'p6', source_draft: 's06.mp4' },
              { message_id: 'p7', source_draft: 's06.mp4' },
            ],
          },
        ],
      },
      {
        video: 's07.mp4',
        sha256: s07Clip,
        segment: '2',
        shots: ['S07'],
        items: [
          {
            shot: 'S07',
            mivo_drafts: [
              { message_id: 'p2', source_draft: 's07.mp4' },
              { message_id: 'p8', source_draft: 's07.mp4' },
            ],
          },
        ],
      },
    ];
    writeFileSync(cardsManifest, JSON.stringify({ cards }), 'utf8');
    draftAction(filmDir, 'legacy-preview', { manifest: cardsManifest, 'manifest-sha': sha256File(cardsManifest) }, now, verifyOpts);
    for (const [seg, sha] of [['1', s06Clip], ['2', s07Clip]]) {
      const card = sha.slice(0, 12);
      draftAction(
        filmDir,
        'reply',
        {
          reply: {
            role: 'user',
            segment: seg,
            card,
            message_id: `msg-${seg}`,
            sent_at: new Date(now - 1000).toISOString(),
            text: `通过 ${card}`,
            decision: '通过',
          },
        },
        now,
        verifyOpts,
      );
    }

    // S07 未在 scope.json 中加名额：第 1 次升档通过，第 2 次超出旧名额被拒绝
    assert.equal(draftAction(filmDir, 'upgrade', { draft: 'd2', order: 'up-d2' }, now, verifyOpts).payload.platform_draft_id, 'p2');
    assert.throws(
      () => draftAction(filmDir, 'upgrade', { draft: 'd8', order: 'up-d8' }, now, verifyOpts),
      /签批/,
    );
    // S06 在 scope.json 中批了 2 次名额（p1/p6）：前两次通过，第 3 次超出旧名额被拒绝
    assert.equal(draftAction(filmDir, 'upgrade', { draft: 'p1', order: 'up-p1' }, now, verifyOpts).payload.platform_draft_id, 'p1');
    assert.equal(draftAction(filmDir, 'upgrade', { draft: 'd6', order: 'up-d6' }, now, verifyOpts).payload.platform_draft_id, 'p6');
    assert.throws(
      () => draftAction(filmDir, 'upgrade', { draft: 'd7', order: 'up-d7' }, now, verifyOpts),
      /升档次数已用完/,
    );

    // 7. 外传限制不被新版 g0 放宽（通过 CLI 走完整验签与白名单检查）
    const rPhotoEgress = signing.runVs(
      ['egress', 'check', '--film', filmDir, '--asset', 'refs/photos/a.png', '--service', 'google-drive', '--json'],
      signing.envVerify,
    );
    assert.equal(rPhotoEgress.status, 3, rPhotoEgress.stdout + rPhotoEgress.stderr);
    assert.match(rPhotoEgress.stdout, /EGRESS_DENIED/);

    const rDeliveryEgress = signing.runVs(
      ['egress', 'check', '--film', filmDir, '--asset', 'edit/delivery.mp4', '--service', 'google-drive', '--json'],
      signing.envVerify,
    );
    assert.equal(rDeliveryEgress.status, 3, rDeliveryEgress.stdout + rDeliveryEgress.stderr);
    assert.match(rDeliveryEgress.stdout, /EGRESS_DENIED/);

    // 8. 篡改定稿材料、film.json 或删除迁入标记都会导致新版 g0 验签失败
    const origSummary = readFileSync(join(finalPack, 'summary.json'), 'utf8');
    writeFileSync(join(finalPack, 'summary.json'), '{"migrated":false}', 'utf8');
    assert.throws(
      () => verifyGate(filmDir, 'g0', verifyOpts),
      (err) => err.details?.reason === 'FINGERPRINT_MISMATCH',
    );
    writeFileSync(join(finalPack, 'summary.json'), origSummary, 'utf8');
    assert.equal(verifyGate(filmDir, 'g0', verifyOpts).ok, true);

    const origFilmBytes = readFileSync(filmJsonPath);
    const alteredFilm = JSON.parse(origFilmBytes.toString('utf8'));
    alteredFilm.title = 'Tampered';
    writeFileSync(filmJsonPath, JSON.stringify(alteredFilm, null, 2), 'utf8');
    assert.throws(
      () => verifyGate(filmDir, 'g0', verifyOpts),
      (err) => err.details?.reason === 'FINGERPRINT_MISMATCH',
    );
    writeFileSync(filmJsonPath, origFilmBytes);
    assert.equal(verifyGate(filmDir, 'g0', verifyOpts).ok, true);

    const origMarker = readFileSync(markerPath);
    // 仅改动迁入标记字段（如关闭 legacy_dual_qc）也必须报 FINGERPRINT_MISMATCH
    const tamperedMarker = JSON.parse(origMarker.toString('utf8'));
    tamperedMarker.preserve_legacy_rules.legacy_dual_qc = false;
    writeFileSync(markerPath, `${JSON.stringify(tamperedMarker, null, 2)}\n`, 'utf8');
    assert.throws(
      () => verifyGate(filmDir, 'g0', verifyOpts),
      (err) => err.details?.reason === 'FINGERPRINT_MISMATCH',
    );
    writeFileSync(markerPath, origMarker);
    assert.equal(verifyGate(filmDir, 'g0', verifyOpts).ok, true);

    rmSync(markerPath);
    assert.throws(
      () => verifyGate(filmDir, 'g0', verifyOpts),
      (err) => err.details?.reason === 'FINGERPRINT_MISMATCH',
    );
    writeFileSync(markerPath, origMarker);
    assert.equal(verifyGate(filmDir, 'g0', verifyOpts).ok, true);
  } finally {
    tmp.cleanup();
  }
});

test('SC2 补充：迁入片 film.json 无 approved_model 且请求未传 --video-model 时拒绝，不静默回退 default_model', () => {
  const tmp = createTempEnv('vs-legacy-g0-nomodel-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'legacy-nomodel');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const filmPath = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(filmPath, 'utf8'));
    film.video.approved_model = null;
    writeFileSync(filmPath, `${JSON.stringify(film, null, 2)}\n`, 'utf8');

    adoptProject({ projectDir: filmDir, legacyMigrate: true });
    const packDir = join(filmDir, 'review', 'pack');
    mkdirSync(packDir, { recursive: true });
    writeSyntheticPng(join(packDir, 'board.png'), 320, 180, 'nomodel-board');

    assert.throws(
      () =>
        createGateRequest(filmDir, {
          gate: 'g0',
          packDir,
          env: signing.envVerify,
          pubPath: signing.pubPath,
        }),
      (err) => err.ruleCode === 'MISSING_VIDEO_MODEL',
    );

    const okReq = createGateRequest(filmDir, {
      gate: 'g0',
      packDir,
      videoModel: 'minimax-h3',
      env: signing.envVerify,
      pubPath: signing.pubPath,
    });
    assert.equal(okReq.request.video_model, 'minimax-h3');
    assert.equal(okReq.request.production.legacy_migrate, true);
  } finally {
    tmp.cleanup();
  }
});

function collectDeepKeys(value, out = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectDeepKeys(item, out);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      collectDeepKeys(v, out);
    }
  }
  return out;
}

test('SC6 迁入双路片同时派 video-qc 与 video-qc-b、两份回执均接受且 qc-vision 从 pending 变 pass；单份回执仍 pending；新片照旧只派并只收 video-qc-b', async () => {
  const e = setupVisionEnv('vs-legacy-dual-qc-');
  try {
    const signing = createTestSigningEnv(join(e.root, 'skills'), e.env);
    cpSync(new URL('../config/defects.json', import.meta.url), join(signing.sandboxRoot, 'config', 'defects.json'));
    for (const rel of ['sync/video-routes.json', 'skills/approve-exec/scripts/lib/seat-check.mjs']) {
      cpSync(new URL(`../../../${rel}`, import.meta.url), join(e.root, rel));
    }
    const loadLib = (name) => import(pathToFileURL(join(signing.sandboxRoot, 'scripts', 'lib', `${name}.mjs`)).href);
    const { buildFilmDispatchTemplate, recordDispatchReceipt } = await loadLib('dispatch');
    const { buildQcPack, recordVision, synthesizeReport } = await loadLib('qc-vision');
    const filmDir = e.filmDir;
    const verifyOpts = { env: signing.envVerify, pubPath: signing.pubPath };

    // 1. 旧片签 scope 固定非脸部特写镜头 S07 须走双路验片，再迁入并签带 production 的新版 g0
    mkdirSync(join(filmDir, 'qc'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'policy.json'),
      JSON.stringify({ schema: 1, dual_qc_shots: ['S07'], same_model_arbiter_shots: [], hand_correction_shots: [] }, null, 2),
      'utf8',
    );
    const scopeReq = createGateRequest(filmDir, {
      gate: 'scope',
      files: ['qc/policy.json'],
      env: signing.envVerify,
      pubPath: signing.pubPath,
    });
    signGateRequest(
      { requestPath: scopeReq.request_path, decision: 'pass', words: '约定 S07 须双路验片' },
      { env: signing.envSign, pubPath: signing.pubPath },
    );

    adoptProject({ projectDir: filmDir, legacyMigrate: true });
    const finalPack = join(filmDir, 'review', 'migrated-dual-g0');
    mkdirSync(finalPack, { recursive: true });
    writeSyntheticPng(join(finalPack, 'board.png'), 320, 180, 'migrated-dual-board');
    const g0Req = createGateRequest(filmDir, {
      gate: 'g0',
      packDir: finalPack,
      videoModel: 'minimax-h3',
      env: signing.envVerify,
      pubPath: signing.pubPath,
    });
    signGateRequest(
      { requestPath: g0Req.request_path, decision: 'pass', words: '旧片迁入新版开拍' },
      { env: signing.envSign, pubPath: signing.pubPath },
    );
    assert.equal(hasProduction(filmDir, verifyOpts), true);
    assert.equal(hasLegacyDualQc(filmDir, verifyOpts), true);

    const receipt = (session_id, harness, model) => ({ ok: true, session_id, current_route: { harness, model } });
    const makeDigest = receipt('sess-make-legacy', 'codex', 'gpt-6.3-astra');
    const acpMakeDigest = receipt('sess-make-acp', 'acp', 'gemini-4-neon');
    const qcDigest = receipt('sess-qc-a', 'acp', 'gemini-helium');
    const qcBDigest = receipt('sess-qc-b', 'pi', 'meta/muse-ember-1.1');
    const leadDigest = receipt('sess-lead', 'acp', 'gemini-4-neon');

    // 2. 迁入双路片 dispatch 同时给出 video-qc 与 video-qc-b，不含写死字段；qc-b 也可直接出模板
    const qcTpl = buildFilmDispatchTemplate(filmDir, 'qc', {
      env: signing.envVerify,
      pubPath: signing.pubPath,
      digests: { make: makeDigest },
    });
    assert.equal(qcTpl.role, 'qc');
    assert.equal(qcTpl.model_group, 'video-qc');
    assert.equal(qcTpl.create_worker.model_group, 'video-qc');
    assert.equal(qcTpl.dual_qc, true);
    assert.deepEqual(qcTpl.required_routes, ['video-qc', 'video-qc-b']);
    assert.equal(qcTpl.secondary.role, 'qc-b');
    assert.equal(qcTpl.secondary.model_group, 'video-qc-b');
    assert.equal(qcTpl.secondary.create_worker.model_group, 'video-qc-b');
    assert.ok(qcTpl.allowed_readbacks.includes('acp/gemini-helium'));
    assert.deepEqual(qcTpl.secondary.allowed_readbacks, ['pi/muse-ember-1.1']);
    const tplKeys = collectDeepKeys(qcTpl);
    for (const banned of FORBIDDEN_DISPATCH_FIELDS) {
      assert.ok(!tplKeys.has(banned), `迁入双路模板不能带禁用字段 ${banned}`);
    }

    const qcBTpl = buildFilmDispatchTemplate(filmDir, 'qc-b', {
      env: signing.envVerify,
      pubPath: signing.pubPath,
      digests: { make: makeDigest },
    });
    assert.equal(qcBTpl.role, 'qc-b');
    assert.equal(qcBTpl.model_group, 'video-qc-b');
    assert.equal(qcBTpl.create_worker.model_group, 'video-qc-b');

    // 制作端为 acp/gemini-4-neon 时也能正常给出双路模板
    const acpQcTpl = buildFilmDispatchTemplate(filmDir, 'qc', {
      env: signing.envVerify,
      pubPath: signing.pubPath,
      digests: { make: acpMakeDigest },
    });
    assert.equal(acpQcTpl.model_group, 'video-qc');
    assert.equal(acpQcTpl.secondary.model_group, 'video-qc-b');

    // 3. 迁入双路片接受 video-qc（role=qc）与 video-qc-b（role=qc-b）两份回执，拒绝交叉错配
    const recQc = recordDispatchReceipt(filmDir, {
      role: 'qc',
      env: signing.envVerify,
      pubPath: signing.pubPath,
      receipt: { managed_by: 'model-group', worker_id: 'w-qc-a', model_group: 'video-qc' },
    });
    assert.equal(recQc.ok, true);
    assert.equal(recQc.record.model_group, 'video-qc');

    const recQcB = recordDispatchReceipt(filmDir, {
      role: 'qc-b',
      env: signing.envVerify,
      pubPath: signing.pubPath,
      receipt: { managed_by: 'model-group', worker_id: 'w-qc-b', model_group: 'video-qc-b' },
    });
    assert.equal(recQcB.ok, true);
    assert.equal(recQcB.record.model_group, 'video-qc-b');

    assert.throws(
      () =>
        recordDispatchReceipt(filmDir, {
          role: 'qc',
          env: signing.envVerify,
          pubPath: signing.pubPath,
          receipt: { managed_by: 'model-group', worker_id: 'w-cross', model_group: 'video-qc-b' },
        }),
      (err) => err.ruleCode === 'ROUTE_MISMATCH',
    );
    const workers = readFileSync(join(filmDir, 'workers.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      workers.map((w) => [w.role, w.model_group]),
      [
        ['qc', 'video-qc'],
        ['qc-b', 'video-qc-b'],
      ],
    );

    // 4. 端到端 qc-vision：S07 出包 -> 单份回执保持 pending -> 两份回执齐后报告变 pass
    const s07Img = join(filmDir, 'shots', 'S07', 'keyframe.png');
    mkdirSync(join(filmDir, 'shots', 'S07'), { recursive: true });
    writePng(s07Img, syntheticHand(5));
    appendOrderRecord(filmDir, {
      type: 'order',
      order_id: 'ord-s07-kf',
      shot: 'S07',
      step: 'keyframe',
      service: 'mivo',
      input_sha: 'in-s07',
    });
    appendOrderRecord(filmDir, {
      type: 'collect',
      shot: 'S07',
      order_id: 'ord-s07-kf',
      files: [{ path: 'shots/S07/keyframe.png', sha256: sha256File(s07Img) }],
    });
    const trustPath = join(e.libDir, 'data', 'trust.json');
    writeFileSync(
      trustPath,
      JSON.stringify(
        {
          schema: 1,
          suites: {
            grain: { kind: 'program', status: 'trusted' },
            hands: {
              kind: 'vision',
              status: 'trusted',
              by_route: {
                'video-qc': { status: 'trusted', model_readback: 'gemini-helium' },
                'video-qc-b': { status: 'trusted', model_readback: 'meta/muse-ember-1.1' },
              },
            },
            spatial: {
              kind: 'vision',
              status: 'trusted',
              by_route: {
                'video-qc': { status: 'trusted', model_readback: 'gemini-helium' },
                'video-qc-b': { status: 'trusted', model_readback: 'meta/muse-ember-1.1' },
              },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    mkdirSync(join(filmDir, 'qc', 'S07', 'v1'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S07', 'v1', 'program.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S07',
        attempt: 1,
        kind: 'keyframe',
        pass: true,
        auto_pass: true,
        defects: [],
        suspicious_frames: [],
      }),
      'utf8',
    );
    const pack1 = buildQcPack({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      kind: 'keyframe',
      stage: 'final',
      images: [s07Img],
      env: signing.envVerify,
    });
    assert.deepEqual(pack1.required_routes, ['video-qc', 'video-qc-b']);
    const key1 = readJson(keyPath(e.libDir, 'synth-film', 'S07', 1));
    const vision1Path = join(e.root, 'vision-s07-1.json');
    writeFileSync(vision1Path, JSON.stringify(perfectVision(key1)), 'utf8');

    // 只有第一路 video-qc 回执时仍是 pending（含主控直接出报告也仍是 pending）
    const recA = recordVision({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      visionPath: vision1Path,
      verifierModel: 'gemini-helium',
      route: 'video-qc',
      digests: { make: makeDigest, qc: qcDigest },
      env: signing.envVerify,
    });
    assert.equal(recA.report.result, 'pending');
    assert.deepEqual(recA.report.awaiting_routes, ['video-qc-b']);

    const onlyOneReport = synthesizeReport({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      digests: { make: makeDigest, qc: qcDigest, lead: leadDigest },
      env: signing.envVerify,
      libDir: e.libDir,
    }).report;
    assert.equal(onlyOneReport.result, 'pending');
    assert.deepEqual(onlyOneReport.awaiting_routes, ['video-qc-b']);

    // 补上第二路 video-qc-b 回执，再由主控出报告 → 从 pending 变为 pass
    const recB = recordVision({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      visionPath: vision1Path,
      verifierModel: 'meta/muse-ember-1.1',
      route: 'video-qc-b',
      digests: { make: makeDigest, qc_b: qcBDigest },
      env: signing.envVerify,
    });
    assert.equal(recB.report.result, 'pending');
    assert.deepEqual(recB.report.awaiting_routes, ['video-lead']);

    const finalReport = synthesizeReport({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      digests: { make: makeDigest, qc: qcDigest, lead: leadDigest },
      env: signing.envVerify,
      libDir: e.libDir,
    }).report;
    assert.deepEqual(finalReport.required_routes, ['video-qc', 'video-qc-b']);
    assert.equal(finalReport.result, 'pass', JSON.stringify(finalReport));

    // 反方向：attempt 2 只交 video-qc-b 一份回执也必须保持 pending
    mkdirSync(join(filmDir, 'qc', 'S07', 'v2'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S07', 'v2', 'program.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S07',
        attempt: 2,
        kind: 'keyframe',
        pass: true,
        auto_pass: true,
        defects: [],
        suspicious_frames: [],
      }),
      'utf8',
    );
    buildQcPack({
      filmDir,
      shotId: 'S07',
      attempt: 2,
      kind: 'keyframe',
      stage: 'final',
      images: [s07Img],
      env: signing.envVerify,
    });
    const key2 = readJson(keyPath(e.libDir, 'synth-film', 'S07', 2));
    const vision2Path = join(e.root, 'vision-s07-2.json');
    writeFileSync(vision2Path, JSON.stringify(perfectVision(key2)), 'utf8');
    const onlyB = recordVision({
      filmDir,
      shotId: 'S07',
      attempt: 2,
      visionPath: vision2Path,
      verifierModel: 'meta/muse-ember-1.1',
      route: 'video-qc-b',
      digests: { make: makeDigest, qc_b: qcBDigest },
      env: signing.envVerify,
    });
    assert.equal(onlyB.report.result, 'pending');
    assert.deepEqual(onlyB.report.awaiting_routes, ['video-qc']);

    // 5. 不带迁入双路标记的新片：照旧只派 video-qc-b，拒收 video-qc 回执与 qc-b 角色
    const modernDir = join(e.root, 'modern-film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), modernDir, { recursive: true });
    const modernFilmPath = join(modernDir, 'film.json');
    const modernFilm = JSON.parse(readFileSync(modernFilmPath, 'utf8'));
    modernFilm.codename = 'modern-synth';
    modernFilm.status = 'draft';
    modernFilm.video.approved_model = null;
    writeFileSync(modernFilmPath, `${JSON.stringify(modernFilm, null, 2)}\n`, 'utf8');
    const modernPack = join(modernDir, 'review', 'pack');
    mkdirSync(modernPack, { recursive: true });
    writeSyntheticPng(join(modernPack, 'board.png'), 320, 180, 'modern-board');
    const modG0Req = createGateRequest(modernDir, {
      gate: 'g0',
      packDir: modernPack,
      videoModel: 'minimax-h3',
      env: signing.envVerify,
      pubPath: signing.pubPath,
    });
    signGateRequest(
      { requestPath: modG0Req.request_path, decision: 'pass', words: '新片开拍' },
      { env: signing.envSign, pubPath: signing.pubPath },
    );
    assert.equal(hasProduction(modernDir, verifyOpts), true);
    assert.equal(hasLegacyDualQc(modernDir, verifyOpts), false);

    const modQcTpl = buildFilmDispatchTemplate(modernDir, 'qc', {
      env: signing.envVerify,
      pubPath: signing.pubPath,
      digests: { make: acpMakeDigest },
    });
    assert.equal(modQcTpl.model_group, 'video-qc-b');
    assert.equal(modQcTpl.create_worker.model_group, 'video-qc-b');
    assert.equal(modQcTpl.dual_qc, undefined);
    assert.equal(modQcTpl.secondary, undefined);

    assert.throws(
      () =>
        buildFilmDispatchTemplate(modernDir, 'qc-b', {
          env: signing.envVerify,
          pubPath: signing.pubPath,
          digests: { make: acpMakeDigest },
        }),
      (err) => err.ruleCode === 'UNKNOWN_VIDEO_ROLE',
    );
    assert.throws(
      () =>
        recordDispatchReceipt(modernDir, {
          role: 'qc',
          env: signing.envVerify,
          pubPath: signing.pubPath,
          receipt: { managed_by: 'model-group', worker_id: 'w-mod-qc', model_group: 'video-qc' },
        }),
      (err) => err.ruleCode === 'ROUTE_MISMATCH',
    );
    assert.throws(
      () =>
        recordDispatchReceipt(modernDir, {
          role: 'qc-b',
          env: signing.envVerify,
          pubPath: signing.pubPath,
          receipt: { managed_by: 'model-group', worker_id: 'w-mod-qcb', model_group: 'video-qc-b' },
        }),
      (err) => err.ruleCode === 'UNKNOWN_VIDEO_ROLE',
    );
    const modOk = recordDispatchReceipt(modernDir, {
      role: 'qc',
      env: signing.envVerify,
      pubPath: signing.pubPath,
      receipt: { managed_by: 'model-group', worker_id: 'w-mod-ok', model_group: 'video-qc-b' },
    });
    assert.equal(modOk.ok, true);
    assert.equal(modOk.record.model_group, 'video-qc-b');

    // 6. 迁入片篡改 legacy-migration.json 后，dispatch 与回执登记均报 FINGERPRINT_MISMATCH
    const markerFile = join(filmDir, LEGACY_MIGRATION_MARKER);
    const origMarker = readFileSync(markerFile);
    const badMarker = JSON.parse(origMarker.toString('utf8'));
    badMarker.preserve_legacy_rules.legacy_dual_qc = false;
    writeFileSync(markerFile, `${JSON.stringify(badMarker, null, 2)}\n`, 'utf8');
    try {
      assert.throws(
        () =>
          buildFilmDispatchTemplate(filmDir, 'qc', {
            env: signing.envVerify,
            pubPath: signing.pubPath,
            digests: { make: makeDigest },
          }),
        (err) => err.details?.reason === 'FINGERPRINT_MISMATCH',
      );
      assert.throws(
        () =>
          recordDispatchReceipt(filmDir, {
            role: 'qc',
            env: signing.envVerify,
            pubPath: signing.pubPath,
            receipt: { managed_by: 'model-group', worker_id: 'w-bad', model_group: 'video-qc' },
          }),
        (err) => err.details?.reason === 'FINGERPRINT_MISMATCH',
      );
    } finally {
      writeFileSync(markerFile, origMarker);
    }
  } finally {
    e.cleanup();
  }
});
