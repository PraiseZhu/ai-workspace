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

    // 2.5 签 g0 前把迁入标记改成 legacy_dual_qc=false：adopt --check、g0 申请与签名都必须拒绝，不得静默降级
    const origMarkerBeforeG0 = readFileSync(markerPath);
    const downgradedMarker = JSON.parse(origMarkerBeforeG0.toString('utf8'));
    downgradedMarker.preserve_legacy_rules.legacy_dual_qc = false;
    writeFileSync(markerPath, `${JSON.stringify(downgradedMarker, null, 2)}\n`, 'utf8');
    try {
      assert.throws(
        () => adoptProject({ projectDir: filmDir, legacyMigrate: true, check: true }),
        (err) => err.ruleCode === 'INVALID_LEGACY_MIGRATION',
        '旧片有双路约定时，迁入标记改 legacy_dual_qc=false 后 adopt --check 必须报错',
      );
      const preSignPack = join(filmDir, 'review', 'pre-sign-check');
      mkdirSync(preSignPack, { recursive: true });
      writeSyntheticPng(join(preSignPack, 'board.png'), 320, 180, 'pre-sign-board');
      assert.throws(
        () =>
          createGateRequest(filmDir, {
            gate: 'g0',
            packDir: preSignPack,
            videoModel: 'minimax-h3',
            env: signing.envVerify,
            pubPath: signing.pubPath,
          }),
        (err) => err.ruleCode === 'INVALID_LEGACY_MIGRATION',
        '签 g0 前把 legacy_dual_qc 改为 false，gate request 必须拒绝',
      );
      // 即使手写伪造带降级标记指纹的 g0 请求，gate sign 也必须拒绝
      const forgedReqPath = join(filmDir, 'approvals', 'requests', 'g0-forged.json');
      const boardSha = sha256File(join(preSignPack, 'board.png'));
      const downgradedSha = sha256File(markerPath);
      const forgedFiles = [
        { path: 'film.json', sha256: preMigrateFilmSha },
        { path: LEGACY_MIGRATION_MARKER, sha256: downgradedSha },
        { path: 'review/pre-sign-check/board.png', sha256: boardSha },
      ];
      writeFileSync(
        forgedReqPath,
        JSON.stringify(
          {
            schema: 1,
            gate: 'g0',
            version: 2,
            codename: 'synth-film',
            video_model: 'minimax-h3',
            files: forgedFiles,
            media: [{ path: 'review/pre-sign-check/board.png', sha256: boardSha, kind: 'image' }],
            production: {
              style: readFilm(filmDir).style,
              characters: readFilm(filmDir).characters,
              egress: readFilm(filmDir).egress || {},
              legacy_migrate: true,
              film_sha256: preMigrateFilmSha,
              marker_sha256: downgradedSha,
            },
          },
          null,
          2,
        ),
        'utf8',
      );
      assert.throws(
        () =>
          signGateRequest(
            { requestPath: forgedReqPath, decision: 'pass', words: '尝试绕过双路' },
            { env: signing.envSign, pubPath: signing.pubPath },
          ),
        (err) => err.ruleCode === 'INVALID_LEGACY_MIGRATION',
        '签 g0 前把 legacy_dual_qc 改为 false，gate sign 也必须拒绝',
      );
      rmSync(forgedReqPath, { force: true });
      rmSync(preSignPack, { recursive: true, force: true });
    } finally {
      writeFileSync(markerPath, origMarkerBeforeG0);
    }
    assert.equal(adoptProject({ projectDir: filmDir, legacyMigrate: true, check: true }).ok, true);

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

function digestFromTemplate(sessionId, tpl) {
  const pick = tpl.allowed_readbacks.find((s) => !s.startsWith('cc/')) || tpl.allowed_readbacks[0];
  const slash = pick.indexOf('/');
  return {
    ok: true,
    session_id: sessionId,
    current_route: {
      harness: pick.slice(0, slash),
      model: pick.slice(slash + 1),
    },
  };
}

test('SC6 迁入双路片从派工模板取制作/主控/A/B 回执走通终验：同型号不得静默 pass、主控裁定后 pass、异型号直接 pass、单份仍 pending、新片拒收 video-qc', async () => {
  const e = setupVisionEnv('vs-legacy-dual-qc-');
  try {
    const signing = createTestSigningEnv(join(e.root, 'skills'), e.env);
    cpSync(new URL('../config/defects.json', import.meta.url), join(signing.sandboxRoot, 'config', 'defects.json'));
    for (const rel of ['sync/video-routes.json', 'skills/approve-exec/scripts/lib/seat-check.mjs']) {
      cpSync(new URL(`../../../${rel}`, import.meta.url), join(e.root, rel));
    }
    const localValues = join(e.root, 'local-values.json');
    const baseLocal = signing.envVerify.AI_WORKSPACE_LOCAL_VALUES
      ? JSON.parse(readFileSync(signing.envVerify.AI_WORKSPACE_LOCAL_VALUES, 'utf8'))
      : {};
    writeFileSync(
      localValues,
      JSON.stringify(
        {
          ...baseLocal,
          paths: { ...(baseLocal.paths || {}), video_approvals: signing.approvalsDir, video_library: e.libDir },
          device_ids: { ...(baseLocal.device_ids || {}), 'm4-pro': 'test-device-m4' },
        },
        null,
        2,
      ),
      'utf8',
    );
    const envVerify = { ...signing.envVerify, AI_WORKSPACE_LOCAL_VALUES: localValues };
    const loadLib = (name) => import(pathToFileURL(join(signing.sandboxRoot, 'scripts', 'lib', `${name}.mjs`)).href);
    const { buildFilmDispatchTemplate, checkCrew, recordDispatchReceipt } = await loadLib('dispatch');
    const { buildQcPack, recordVision, synthesizeReport } = await loadLib('qc-vision');
    const filmDir = e.filmDir;
    const verifyOpts = { env: envVerify, pubPath: signing.pubPath };

    // 1. 旧片签 scope 固定非脸部特写镜头 S07 须走双路验片（且允许同型号主控裁定），再迁入并签新版 g0
    mkdirSync(join(filmDir, 'qc'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'policy.json'),
      JSON.stringify(
        {
          schema: 1,
          dual_qc_shots: ['S07'],
          same_model_arbiter_shots: ['S07'],
          hand_correction_shots: [],
        },
        null,
        2,
      ),
      'utf8',
    );
    const scopeReq = createGateRequest(filmDir, {
      gate: 'scope',
      files: ['qc/policy.json'],
      env: envVerify,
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
      env: envVerify,
      pubPath: signing.pubPath,
    });
    signGateRequest(
      { requestPath: g0Req.request_path, decision: 'pass', words: '旧片迁入新版开拍' },
      { env: signing.envSign, pubPath: signing.pubPath },
    );
    assert.equal(hasProduction(filmDir, verifyOpts), true);
    assert.equal(hasLegacyDualQc(filmDir, verifyOpts), true);

    // 2. 全部角色回执均直接来自迁入片自己的 buildFilmDispatchTemplate（制作与主控一律新片组合）
    const makeTpl = buildFilmDispatchTemplate(filmDir, 'make', verifyOpts);
    const leadTpl = buildFilmDispatchTemplate(filmDir, 'lead', verifyOpts);
    assert.deepEqual(makeTpl.allowed_readbacks, ['acp/gemini-4-neon']);
    assert.equal(leadTpl.allowed_readbacks[0], 'codex/gpt-6.3-astra');

    const makeDigest = digestFromTemplate('sess-make-tpl', makeTpl);
    const leadDigest = digestFromTemplate('sess-lead-tpl', leadTpl);
    assert.equal(makeDigest.current_route.harness, 'acp');
    assert.equal(makeDigest.current_route.model, 'gemini-4-neon');
    assert.equal(leadDigest.current_route.harness, 'codex');
    assert.equal(leadDigest.current_route.model, 'gpt-6.3-astra');

    // 旧片制作组合（codex/gpt-6.3-astra）不得再用于迁入片
    assert.throws(
      () =>
        buildFilmDispatchTemplate(filmDir, 'qc', {
          ...verifyOpts,
          digests: { make: { ok: true, session_id: 'old-make', current_route: { harness: 'codex', model: 'gpt-6.3-astra' } } },
        }),
      (err) => err.ruleCode === 'WAIT_FOR_CREW',
    );

    const qcTpl = buildFilmDispatchTemplate(filmDir, 'qc', {
      ...verifyOpts,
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
    assert.deepEqual(qcTpl.allowed_readbacks, ['pi/muse-ember-1.1']);
    assert.deepEqual(qcTpl.secondary.allowed_readbacks, ['pi/muse-ember-1.1']);
    const tplKeys = collectDeepKeys(qcTpl);
    for (const banned of FORBIDDEN_DISPATCH_FIELDS) {
      assert.ok(!tplKeys.has(banned), `迁入双路模板不能带禁用字段 ${banned}`);
    }

    const qcBTpl = buildFilmDispatchTemplate(filmDir, 'qc-b', {
      ...verifyOpts,
      digests: { make: makeDigest },
    });
    assert.equal(qcBTpl.role, 'qc-b');
    assert.equal(qcBTpl.model_group, 'video-qc-b');
    assert.equal(qcBTpl.create_worker.model_group, 'video-qc-b');
    assert.deepEqual(qcBTpl.allowed_readbacks, ['pi/muse-ember-1.1']);

    const qcDigest = digestFromTemplate('sess-qc-a-tpl', qcTpl);
    const qcBDigest = digestFromTemplate('sess-qc-b-tpl', qcTpl.secondary);

    // 派工模板组合与 checkCrew 接受的组合完全一致
    const checkedA = checkCrew(
      { make: makeDigest, qc: qcDigest, lead: leadDigest },
      {},
      true,
      { legacyDualQc: true, qcRoute: 'video-qc' },
    );
    assert.equal(checkedA.lead.model, 'gpt-6.3-astra');
    assert.equal(checkedA.qc.model, 'muse-ember-1.1');

    // 3. 迁入双路片接受 video-qc（role=qc）与 video-qc-b（role=qc-b）两份回执，拒绝交叉错配
    const recQc = recordDispatchReceipt(filmDir, {
      role: 'qc',
      ...verifyOpts,
      receipt: { managed_by: 'model-group', worker_id: 'w-qc-a', model_group: 'video-qc' },
    });
    assert.equal(recQc.ok, true);
    assert.equal(recQc.record.model_group, 'video-qc');

    const recQcB = recordDispatchReceipt(filmDir, {
      role: 'qc-b',
      ...verifyOpts,
      receipt: { managed_by: 'model-group', worker_id: 'w-qc-b', model_group: 'video-qc-b' },
    });
    assert.equal(recQcB.ok, true);
    assert.equal(recQcB.record.model_group, 'video-qc-b');

    assert.throws(
      () =>
        recordDispatchReceipt(filmDir, {
          role: 'qc',
          ...verifyOpts,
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

    // 4. 端到端 qc-vision（按模板回执：A 与 B 均为 pi/muse-ember-1.1）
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
                'video-qc': { status: 'trusted', model_readback: 'meta/muse-ember-1.1' },
                'video-qc-b': { status: 'trusted', model_readback: 'meta/muse-ember-1.1' },
              },
            },
            spatial: {
              kind: 'vision',
              status: 'trusted',
              by_route: {
                'video-qc': { status: 'trusted', model_readback: 'meta/muse-ember-1.1' },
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
      env: envVerify,
    });
    assert.deepEqual(pack1.required_routes, ['video-qc', 'video-qc-b']);
    const key1 = readJson(keyPath(e.libDir, 'synth-film', 'S07', 1));
    const vision1Path = join(e.root, 'vision-s07-1.json');
    writeFileSync(vision1Path, JSON.stringify(perfectVision(key1)), 'utf8');

    // 4a. 仅第一路 video-qc 回执时仍是 pending
    const recA = recordVision({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      visionPath: vision1Path,
      verifierModel: qcDigest.current_route.model,
      route: 'video-qc',
      digests: { make: makeDigest, qc: qcDigest },
      env: envVerify,
    });
    assert.equal(recA.report.result, 'pending');
    assert.deepEqual(recA.report.awaiting_routes, ['video-qc-b']);

    const onlyOneReport = synthesizeReport({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      digests: { make: makeDigest, qc: qcDigest, lead: leadDigest },
      env: envVerify,
      libDir: e.libDir,
    }).report;
    assert.equal(onlyOneReport.result, 'pending');
    assert.deepEqual(onlyOneReport.awaiting_routes, ['video-qc-b']);

    // 4b. 补上第二路 video-qc-b（同型号 muse-ember-1.1）：无主控裁定时不得静默 pass，也不应报 NOT_INDEPENDENT，必须走人工复核 needs_human
    const recB = recordVision({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      visionPath: vision1Path,
      verifierModel: qcBDigest.current_route.model,
      route: 'video-qc-b',
      digests: { make: makeDigest, qc_b: qcBDigest },
      env: envVerify,
    });
    assert.equal(recB.report.result, 'pending');
    assert.deepEqual(recB.report.awaiting_routes, ['video-lead']);

    const sameModelNoArbiter = synthesizeReport({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      digests: { make: makeDigest, qc: qcDigest, qc_b: qcBDigest, lead: leadDigest },
      env: envVerify,
      libDir: e.libDir,
    }).report;
    assert.equal(sameModelNoArbiter.result, 'needs_human', JSON.stringify(sameModelNoArbiter));
    assert.ok(sameModelNoArbiter.needs_human.includes('same_verifier'));

    // 4c. 给出主控裁定文件后，由模板主控（codex/gpt-6.3-astra）终验 pass
    const arbiterRel = 'qc/S07/v1/same-model-arbiter.json';
    const arbiterAbs = join(filmDir, arbiterRel);
    writeFileSync(
      arbiterAbs,
      JSON.stringify({ schema: 1, pack_id: key1.pack_id, shot: 'S07', attempt: 1, verdict: 'pass' }, null, 2),
      'utf8',
    );
    const sameModelPass = synthesizeReport({
      filmDir,
      shotId: 'S07',
      attempt: 1,
      digests: { make: makeDigest, qc: qcDigest, qc_b: qcBDigest, lead: leadDigest },
      arbiterPath: arbiterRel,
      arbiterSha256: sha256File(arbiterAbs),
      env: envVerify,
      libDir: e.libDir,
    }).report;
    assert.deepEqual(sameModelPass.required_routes, ['video-qc', 'video-qc-b']);
    assert.equal(sameModelPass.result, 'pass', JSON.stringify(sameModelPass));
    assert.equal(sameModelPass.pass_mode, 'same_model_arbiter');

    // 4d. 反方向：attempt 2 只交 video-qc-b 一份回执也必须保持 pending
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
      env: envVerify,
    });
    const key2 = readJson(keyPath(e.libDir, 'synth-film', 'S07', 2));
    const vision2Path = join(e.root, 'vision-s07-2.json');
    writeFileSync(vision2Path, JSON.stringify(perfectVision(key2)), 'utf8');
    const onlyB = recordVision({
      filmDir,
      shotId: 'S07',
      attempt: 2,
      visionPath: vision2Path,
      verifierModel: qcBDigest.current_route.model,
      route: 'video-qc-b',
      digests: { make: makeDigest, qc_b: qcBDigest },
      env: envVerify,
    });
    assert.equal(onlyB.report.result, 'pending');
    assert.deepEqual(onlyB.report.awaiting_routes, ['video-qc']);

    // 4e. 模板 A、B 为不同型号时（沙箱路由副本加一个非 acp 候选），无需同型号裁定直接终验 pass
    const routesCopyPath = join(e.root, 'sync', 'video-routes.json');
    const origRoutesJson = readFileSync(routesCopyPath, 'utf8');
    const distinctRoutes = JSON.parse(origRoutesJson);
    const qcRouteDef = distinctRoutes.routes.find((r) => r.id === 'video-qc');
    qcRouteDef.candidates.unshift({ agentKind: 'codex', providerId: 'mock', model: 'qwen/qwen4-35b-a3b', at: 'M4 PRO' });
    writeFileSync(routesCopyPath, JSON.stringify(distinctRoutes, null, 2), 'utf8');
    try {
      const distQcTpl = buildFilmDispatchTemplate(filmDir, 'qc', { ...verifyOpts, digests: { make: makeDigest } });
      const distADigest = digestFromTemplate('sess-qc-a-distinct', distQcTpl);
      const distBDigest = digestFromTemplate('sess-qc-b-distinct', distQcTpl.secondary);
      assert.equal(distADigest.current_route.model, 'qwen4-35b-a3b');
      assert.equal(distBDigest.current_route.model, 'muse-ember-1.1');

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
                  'video-qc': { status: 'trusted', model_readback: 'qwen4-35b-a3b' },
                  'video-qc-b': { status: 'trusted', model_readback: 'meta/muse-ember-1.1' },
                },
              },
              spatial: {
                kind: 'vision',
                status: 'trusted',
                by_route: {
                  'video-qc': { status: 'trusted', model_readback: 'qwen4-35b-a3b' },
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
      mkdirSync(join(filmDir, 'qc', 'S07', 'v3'), { recursive: true });
      writeFileSync(
        join(filmDir, 'qc', 'S07', 'v3', 'program.json'),
        JSON.stringify({
          schema: 1,
          shot: 'S07',
          attempt: 3,
          kind: 'keyframe',
          pass: true,
          auto_pass: true,
          defects: [],
          suspicious_frames: [],
        }),
        'utf8',
      );
      buildQcPack({ filmDir, shotId: 'S07', attempt: 3, kind: 'keyframe', stage: 'final', images: [s07Img], env: envVerify });
      const key3 = readJson(keyPath(e.libDir, 'synth-film', 'S07', 3));
      const vision3Path = join(e.root, 'vision-s07-3.json');
      writeFileSync(vision3Path, JSON.stringify(perfectVision(key3)), 'utf8');

      assert.equal(
        recordVision({
          filmDir,
          shotId: 'S07',
          attempt: 3,
          visionPath: vision3Path,
          verifierModel: distADigest.current_route.model,
          route: 'video-qc',
          digests: { make: makeDigest, qc: distADigest },
          env: envVerify,
        }).report.result,
        'pending',
      );
      assert.equal(
        recordVision({
          filmDir,
          shotId: 'S07',
          attempt: 3,
          visionPath: vision3Path,
          verifierModel: distBDigest.current_route.model,
          route: 'video-qc-b',
          digests: { make: makeDigest, qc_b: distBDigest },
          env: envVerify,
        }).report.result,
        'pending',
      );
      const distinctPass = synthesizeReport({
        filmDir,
        shotId: 'S07',
        attempt: 3,
        digests: { make: makeDigest, qc: distADigest, lead: leadDigest },
        env: envVerify,
        libDir: e.libDir,
      }).report;
      assert.deepEqual(distinctPass.required_routes, ['video-qc', 'video-qc-b']);
      assert.equal(distinctPass.result, 'pass', JSON.stringify(distinctPass));
    } finally {
      writeFileSync(routesCopyPath, origRoutesJson, 'utf8');
    }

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
      env: envVerify,
      pubPath: signing.pubPath,
    });
    signGateRequest(
      { requestPath: modG0Req.request_path, decision: 'pass', words: '新片开拍' },
      { env: signing.envSign, pubPath: signing.pubPath },
    );
    assert.equal(hasProduction(modernDir, verifyOpts), true);
    assert.equal(hasLegacyDualQc(modernDir, verifyOpts), false);

    const modQcTpl = buildFilmDispatchTemplate(modernDir, 'qc', {
      ...verifyOpts,
      digests: { make: makeDigest },
    });
    assert.equal(modQcTpl.model_group, 'video-qc-b');
    assert.equal(modQcTpl.create_worker.model_group, 'video-qc-b');
    assert.equal(modQcTpl.dual_qc, undefined);
    assert.equal(modQcTpl.secondary, undefined);

    assert.throws(
      () =>
        buildFilmDispatchTemplate(modernDir, 'qc-b', {
          ...verifyOpts,
          digests: { make: makeDigest },
        }),
      (err) => err.ruleCode === 'UNKNOWN_VIDEO_ROLE',
    );
    assert.throws(
      () =>
        recordDispatchReceipt(modernDir, {
          role: 'qc',
          ...verifyOpts,
          receipt: { managed_by: 'model-group', worker_id: 'w-mod-qc', model_group: 'video-qc' },
        }),
      (err) => err.ruleCode === 'ROUTE_MISMATCH',
    );
    assert.throws(
      () =>
        recordDispatchReceipt(modernDir, {
          role: 'qc-b',
          ...verifyOpts,
          receipt: { managed_by: 'model-group', worker_id: 'w-mod-qcb', model_group: 'video-qc-b' },
        }),
      (err) => err.ruleCode === 'UNKNOWN_VIDEO_ROLE',
    );
    const modOk = recordDispatchReceipt(modernDir, {
      role: 'qc',
      ...verifyOpts,
      receipt: { managed_by: 'model-group', worker_id: 'w-mod-ok', model_group: 'video-qc-b' },
    });
    assert.equal(modOk.ok, true);
    assert.equal(modOk.record.model_group, 'video-qc-b');

    // 6. 迁入片签后篡改 legacy-migration.json 后，dispatch 与回执登记均报 FINGERPRINT_MISMATCH
    const markerFile = join(filmDir, LEGACY_MIGRATION_MARKER);
    const origMarker = readFileSync(markerFile);
    const badMarker = JSON.parse(origMarker.toString('utf8'));
    badMarker.preserve_legacy_rules.legacy_dual_qc = false;
    writeFileSync(markerFile, `${JSON.stringify(badMarker, null, 2)}\n`, 'utf8');
    try {
      assert.throws(
        () =>
          buildFilmDispatchTemplate(filmDir, 'qc', {
            ...verifyOpts,
            digests: { make: makeDigest },
          }),
        (err) => err.details?.reason === 'FINGERPRINT_MISMATCH',
      );
      assert.throws(
        () =>
          recordDispatchReceipt(filmDir, {
            role: 'qc',
            ...verifyOpts,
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
