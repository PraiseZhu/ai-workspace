import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Buffer, sha256File } from '../scripts/lib/film.mjs';
import { appendOrderRecord } from '../scripts/lib/orders.mjs';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { signGate } from './fixtures/accept/make-film.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep } from './fixtures/legacy-v8/harness.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';

function setupCompliantVideoFixture(root, baseEnv, { videoModel = 'minimax-h3', shotIds = null } = {}) {
  const signing = createTestSigningEnv(root, baseEnv);
  const runVs = signing.runVs;
  Object.assign(baseEnv, signing.envVerify);
  const env = baseEnv;
  const filmDir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');
  const firstShot = shotIds?.[0] ?? 'S06';
  if (shotIds) {
    const file = join(filmDir, 'shots.json');
    const data = JSON.parse(readFileSync(file));
    data.shots.forEach((s, i) => { s.id = shotIds[i]; });
    writeFileSync(file, JSON.stringify(data));
  }
  grantSignedBudget(filmDir, signing, {
    gate: 'g1',
    images: 40,
    videos: 10,
    videoSec: 50,
    videoModel,
  });

  // Create 4 approved reference images registered in bible.json + 1 unapproved ref
  const approvedRefs = [];
  for (let i = 1; i <= 4; i += 1) {
    const p = writeSyntheticPng(join(filmDir, 'characters', `ref-${i}.png`), 1024, 1024, `approved-${i}`);
    approvedRefs.push({ path: p, sha256: sha256File(p) });
  }
  const extraApproved = writeSyntheticPng(join(filmDir, 'characters', 'ref-5.png'), 1024, 1024, 'approved-5');
  const unapprovedRef = writeSyntheticPng(join(filmDir, 'characters', 'rogue.png'), 1024, 1024, 'rogue');

  const biblePath = join(filmDir, 'bible.json');
  const bible = JSON.parse(readFileSync(biblePath, 'utf8'));
  bible.approved_refs = [
    ...approvedRefs.map((r) => ({ sha256: r.sha256 })),
    { sha256: sha256File(extraApproved) },
  ];
  writeFileSync(biblePath, JSON.stringify(bible, null, 2));

  // Build valid lineage chain: gen -> polish_sunburst -> upscale_4k (16:9 keyframe)
  const kfGen = writeSyntheticPng(join(filmDir, 'shots', firstShot, 'v1', 'kf_gen.png'), 1920, 1080, 'gen');
  const kfPolish = writeSyntheticPng(join(filmDir, 'shots', firstShot, 'v1', 'kf_polish.png'), 1920, 1080, 'polish');
  const kf4k = writeSyntheticPng(join(filmDir, 'shots', firstShot, 'v1', 'kf_4k.png'), 3840, 2160, '4k');

  assert.equal(
    runVs(
      ['order', 'add', '--film', filmDir, '--order', 'ord-gen', '--shot', firstShot, '--step', 'gen', '--maker-model', 'gpt-test', '--capability', 'mivo.image.gen'],
      env,
    ).status,
    0,
  );
  assert.equal(
    runVs(
      ['order', 'collect', '--film', filmDir, '--order', 'ord-gen', '--files', kfGen, '--route', 'mivo.image.gen'],
      env,
    ).status,
    0,
  );

  assert.equal(
    runVs(
      ['order', 'add', '--film', filmDir, '--order', 'ord-polish', '--shot', firstShot, '--step', 'polish_sunburst', '--maker-model', 'gpt-test', '--input', kfGen],
      env,
    ).status,
    0,
  );
  assert.equal(
    runVs(
      ['order', 'collect', '--film', filmDir, '--order', 'ord-polish', '--files', kfPolish],
      env,
    ).status,
    0,
  );

  assert.equal(
    runVs(
      ['order', 'add', '--film', filmDir, '--order', 'ord-4k', '--shot', firstShot, '--step', 'upscale_4k', '--maker-model', 'gpt-test', '--input', kfPolish],
      env,
    ).status,
    0,
  );
  assert.equal(
    runVs(
      ['order', 'collect', '--film', filmDir, '--order', 'ord-4k', '--files', kf4k],
      env,
    ).status,
    0,
  );

  // Compute current contract sha256 and write passing QC report
  let contractSha;
  for (const shot of shotIds ?? ['S06']) {
    const cRes = runVs(['contract', '--film', filmDir, '--shot', shot, '--json'], env);
    assert.equal(cRes.status, 0, cRes.stderr);
    contractSha = JSON.parse(cRes.stdout).contract_sha256;

    const qcDir = join(filmDir, 'qc', shot, 'v1');
    mkdirSync(qcDir, { recursive: true });
    writeFileSync(
      join(qcDir, 'report.json'),
      JSON.stringify(
        {
          schema: 1,
          shot,
          attempt: 1,
          kind: 'keyframe',
          contract_sha256: contractSha,
          inputs: [{ sha256: sha256File(kf4k), lineage: ['gen', 'polish_sunburst', 'upscale_4k'] }],
          result: 'pass',
          defects: [],
          needs_human: [],
        },
        null,
        2,
      ),
    );
  }

  return {
    filmDir,
    signing,
    kfGen,
    kfPolish,
    kf4k,
    approvedRefs: approvedRefs.map((r) => r.path),
    extraApproved,
    unapprovedRef,
    contractSha,
    runVs: signing.runVs,
  };
}

test('SC2 order add --step video rejects all 8 invalid conditions with exit 3 and passes when compliant', () => {
  const tmp = createTempEnv('vs-order-gate-');
  try {
    const fx = setupCompliantVideoFixture(tmp.root, tmp.env);
    const runVs = fx.runVs;
    const baseArgs = (orderId) => [
      'order',
      'add',
      '--film',
      fx.filmDir,
      '--order',
      orderId,
      '--shot',
      'S06',
      '--step',
      'video',
      '--maker-model',
      'gpt-test',
      '--video-model',
      'minimax-h3',
      '--capability',
      'mivo.video.minimax-h3',
      '--input',
      fx.kf4k,
      '--ref',
      fx.approvedRefs[0],
      '--ref',
      fx.approvedRefs[1],
    ];

    // 1. NO_LINEAGE: untraced image
    const untracedImg = writeSyntheticPng(join(fx.filmDir, 'shots', 'S06', 'v1', 'rogue_kf.png'), 1920, 1080, 'rogue-kf');
    const rNoLineage = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-v-1', '--shot', 'S06', '--step', 'video',
        '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--input', untracedImg,
      ],
      tmp.env,
    );
    assert.equal(rNoLineage.status, 3);
    assert.match(rNoLineage.stderr, /NO_LINEAGE/);

    // 2. CHAIN_INCOMPLETE: image missing polish_sunburst & upscale_4k
    const rChain = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-v-2', '--shot', 'S06', '--step', 'video',
        '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--input', fx.kfGen,
      ],
      tmp.env,
    );
    assert.equal(rChain.status, 3);
    assert.match(rChain.stderr, /CHAIN_INCOMPLETE/);

    // 3. MODEL_LIMIT: H3 with audio, >15s, and edit-video
    const rAudio = runVs([...baseArgs('ord-v-3a'), '--with-audio'], tmp.env);
    assert.equal(rAudio.status, 3);
    assert.match(rAudio.stderr, /MODEL_LIMIT/);

    const rDur = runVs([...baseArgs('ord-v-3b'), '--duration', '20'], tmp.env);
    assert.equal(rDur.status, 3);
    assert.match(rDur.stderr, /MODEL_LIMIT/);

    const rEdit = runVs([...baseArgs('ord-v-3c'), '--edit-video'], tmp.env);
    assert.equal(rEdit.status, 3);
    assert.match(rEdit.stderr, /MODEL_LIMIT/);

    // 4. ASPECT_MISMATCH: 4:3 keyframe on 16:9 film (diff > 1%)
    const wrongAspect = writeSyntheticPng(join(fx.filmDir, 'shots', 'S06', 'v1', 'kf_4x3.png'), 1440, 1080, '4x3');
    assert.equal(
      runVs(
        ['order', 'add', '--film', fx.filmDir, '--order', 'ord-4x3', '--shot', 'S06', '--step', 'upscale_4k', '--maker-model', 'gpt-test', '--input', fx.kfPolish, '--version', '2'],
        tmp.env,
      ).status,
      0,
    );
    assert.equal(
      runVs(['order', 'collect', '--film', fx.filmDir, '--order', 'ord-4x3', '--files', wrongAspect], tmp.env).status,
      0,
    );
    const rAspect = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-v-4', '--shot', 'S06', '--step', 'video',
        '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--input', wrongAspect,
      ],
      tmp.env,
    );
    assert.equal(rAspect.status, 3);
    assert.match(rAspect.stderr, /ASPECT_MISMATCH/);

    // 5. REF_LIMIT: 5 reference images (> 4)
    const rRefLimit = runVs(
      [
        ...baseArgs('ord-v-5'),
        '--ref', fx.approvedRefs[2],
        '--ref', fx.approvedRefs[3],
        '--ref', fx.extraApproved,
      ],
      tmp.env,
    );
    assert.equal(rRefLimit.status, 3);
    assert.match(rRefLimit.stderr, /REF_LIMIT/);

    // 6. REF_NOT_IN_BIBLE: reference image not registered in bible.json
    const rRefBible = runVs([...baseArgs('ord-v-6'), '--ref', fx.unapprovedRef], tmp.env);
    assert.equal(rRefBible.status, 3);
    assert.match(rRefBible.stderr, /REF_NOT_IN_BIBLE/);

    // 7. INPUT_NOT_PASSED: latest QC report is fail
    const qcReportPath = join(fx.filmDir, 'qc', 'S06', 'v1', 'report.json');
    const origReport = JSON.parse(readFileSync(qcReportPath, 'utf8'));
    writeFileSync(qcReportPath, JSON.stringify({ ...origReport, result: 'fail' }, null, 2));
    const rNotPassed = runVs(baseArgs('ord-v-7'), tmp.env);
    assert.equal(rNotPassed.status, 3);
    assert.match(rNotPassed.stderr, /INPUT_NOT_PASSED/);

    // 8. CONTRACT_CHANGED: latest QC report is pass, but contract_sha256 is stale
    writeFileSync(qcReportPath, JSON.stringify({ ...origReport, result: 'pass', contract_sha256: 'a'.repeat(64) }, null, 2));
    const rContractChanged = runVs(baseArgs('ord-v-8'), tmp.env);
    assert.equal(rContractChanged.status, 3);
    assert.match(rContractChanged.stderr, /CONTRACT_CHANGED/);

    // Restore compliant QC report -> SAME fixture MUST pass with exit 0!
    writeFileSync(qcReportPath, JSON.stringify(origReport, null, 2));
    const beforeLines = readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8').trim().split('\n');
    const rOk = runVs(baseArgs('ord-v-ok'), tmp.env);
    assert.equal(rOk.status, 0, rOk.stderr);

    // Append-only check: previous lines are byte-for-byte intact and exactly 1 line appended
    const afterLines = readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8').trim().split('\n');
    assert.equal(afterLines.length, beforeLines.length + 1);
    assert.deepEqual(afterLines.slice(0, beforeLines.length), beforeLines);

    // Dedupe: repeating same key while pending returns CHECK_ORDER_FIRST (exit 3)
    const rPending = runVs(baseArgs('ord-v-dup-pending'), tmp.env);
    assert.equal(rPending.status, 3);
    assert.match(rPending.stderr, /CHECK_ORDER_FIRST/);
  } finally {
    tmp.cleanup();
  }
});

test('SC3 order add rejects missing --maker-model and video order missing --video-model with exit 3', () => {
  const tmp = createTempEnv('vs-order-sc3-');
  try {
    const fx = setupCompliantVideoFixture(tmp.root, tmp.env);
    const runVs = fx.runVs;

    const noMaker = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'ord-no-maker', '--shot', 'S06', '--step', 'keyframe'],
      tmp.env,
    );
    assert.equal(noMaker.status, 3);
    assert.match(noMaker.stderr, /MISSING_MAKER_MODEL/);

    const noVideoModel = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-no-vmodel', '--shot', 'S06', '--step', 'video',
        '--maker-model', 'gpt-test', '--input', fx.kf4k,
      ],
      tmp.env,
    );
    assert.equal(noVideoModel.status, 3);
    assert.match(noVideoModel.stderr, /MISSING_VIDEO_MODEL/);
  } finally {
    tmp.cleanup();
  }
});

test('SC4 order collect writes route_drift: true only when actual channel differs from declared channel', (t) => {
  // 视频单回执要解码片段（#341），CI 没装 ffmpeg 时跳过（同 qc-program 测试的约定）
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-order-sc4-');
  try {
    const fx = setupCompliantVideoFixture(tmp.root, tmp.env, { videoModel: 'seedance-2.5' });
    const runVs = fx.runVs;
    const clip1 = join(fx.filmDir, 'shots', 'S06', 'v1', 'clip_drift.mp4');
    const clip2 = join(fx.filmDir, 'shots', 'S06', 'v2', 'clip_match.mp4');
    mkdirSync(join(fx.filmDir, 'shots', 'S06', 'v2'), { recursive: true });
    // 视频单回执要解码登记实出时长（#341），片段用 ffmpeg 生成的真视频
    for (const [clip, color] of [[clip1, 'red'], [clip2, 'blue']]) {
      const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:size=64x36:rate=24`, '-frames:v', '24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip], { encoding: 'utf8' });
      assert.equal(made.status, 0, made.stderr);
    }

    // Order 1: declared mivo.video.seedance-2.5, receipt cindy.video.seedance-2.5 -> route_drift: true
    assert.equal(
      runVs(
        [
          'order', 'add', '--film', fx.filmDir, '--order', 'ord-drift-1', '--shot', 'S06', '--version', '1',
          '--step', 'video', '--maker-model', 'gpt-test', '--video-model', 'seedance-2.5',
          '--capability', 'mivo.video.seedance-2.5', '--input', fx.kf4k,
        ],
        tmp.env,
      ).status,
      0,
    );
    const cDrift = runVs(
      [
        'order', 'collect', '--film', fx.filmDir, '--order', 'ord-drift-1',
        '--files', clip1, '--receipt', join(FIXTURES_DIR, 'receipt-drift.json'), '--json',
      ],
      tmp.env,
    );
    assert.equal(cDrift.status, 0, cDrift.stderr);

    // Order 2: declared mivo.video.seedance-2.5, receipt mivo.video.seedance-2.5 -> no route_drift
    assert.equal(
      runVs(
        [
          'order', 'add', '--film', fx.filmDir, '--order', 'ord-match-1', '--shot', 'S06', '--version', '2',
          '--step', 'video', '--maker-model', 'gpt-test', '--video-model', 'seedance-2.5',
          '--capability', 'mivo.video.seedance-2.5', '--input', fx.kf4k,
        ],
        tmp.env,
      ).status,
      0,
    );
    const cMatch = runVs(
      [
        'order', 'collect', '--film', fx.filmDir, '--order', 'ord-match-1',
        '--files', clip2, '--receipt', join(FIXTURES_DIR, 'receipt-match.json'), '--json',
      ],
      tmp.env,
    );
    assert.equal(cMatch.status, 0, cMatch.stderr);

    // Verify directly in orders.jsonl
    const lines = readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const driftLine = lines.find((l) => l.type === 'collect' && l.order_id === 'ord-drift-1');
    const matchLine = lines.find((l) => l.type === 'collect' && l.order_id === 'ord-match-1');

    assert.equal(driftLine.route_declared, 'mivo.video.seedance-2.5');
    assert.equal(driftLine.route_actual, 'cindy.video.seedance-2.5');
    assert.equal(driftLine.route_drift, true);

    assert.equal(matchLine.route_declared, 'mivo.video.seedance-2.5');
    assert.equal(matchLine.route_actual, 'mivo.video.seedance-2.5');
    assert.equal(Object.prototype.hasOwnProperty.call(matchLine, 'route_drift'), false);
  } finally {
    tmp.cleanup();
  }
});

test('SC4 order collect route_drift（图片单，不依赖 ffmpeg，CI 必跑）：回执通道与声明不同写 route_drift: true，相同不写', () => {
  const tmp = createTempEnv('vs-order-sc4-img-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');
    // 下单行直接写账本（order add 的预算与门禁另有测试）；收取走真实 CLI，图片单不解码，不需要 ffmpeg
    for (const id of ['img-drift-1', 'img-match-1']) {
      appendOrderRecord(filmDir, {
        type: 'order', order_id: id, service: 'mivo', capability: 'mivo.image.gen', route_declared: 'mivo.image.gen',
        shot: 'S06', version: id === 'img-drift-1' ? 1 : 2, step: 'gen', maker_model: 'gpt-test', created_at: '2026-12-18T00:00:00.000Z',
      });
    }
    const kf1 = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', 'kf_drift.png'), 1920, 1080, 'drift');
    const kf2 = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v2', 'kf_match.png'), 1920, 1080, 'match');
    const pause = runVs(['pause', '--film', filmDir, '--quote', '停一下', '--by', '导演'], tmp.env);
    assert.equal(pause.status, 0, pause.stderr);
    const rejected = error => error.ruleCode === 'FILM_PAUSED' && error.message.includes('导演')
      && error.message.includes(JSON.parse(pause.stdout).at);
    assert.throws(() => validateOrderGate(filmDir, { step: 'gen' }), rejected);
    assert.throws(() => draftAction(filmDir, 'upgrade', { draft: 'demo' }), rejected);
    const drift = runVs(['order', 'collect', '--film', filmDir, '--order', 'img-drift-1', '--files', kf1, '--route', 'cindy.image.gen', '--json'], tmp.env);
    assert.equal(drift.status, 0, drift.stdout || drift.stderr);
    const match = runVs(['order', 'collect', '--film', filmDir, '--order', 'img-match-1', '--files', kf2, '--route', 'mivo.image.gen', '--json'], tmp.env);
    assert.equal(match.status, 0, match.stdout || match.stderr);

    const lines = readFileSync(join(filmDir, 'orders.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const driftLine = lines.find((l) => l.type === 'collect' && l.order_id === 'img-drift-1');
    const matchLine = lines.find((l) => l.type === 'collect' && l.order_id === 'img-match-1');
    assert.equal(driftLine.route_declared, 'mivo.image.gen');
    assert.equal(driftLine.route_actual, 'cindy.image.gen');
    assert.equal(driftLine.route_drift, true);
    assert.equal(matchLine.route_declared, 'mivo.image.gen');
    assert.equal(matchLine.route_actual, 'mivo.image.gen');
    assert.equal(Object.prototype.hasOwnProperty.call(matchLine, 'route_drift'), false);
    assert.notEqual(matchLine.route_drift, true);
  } finally {
    tmp.cleanup();
  }
});

test('order check accepts only mivo ledger and order fail records failure', () => {
  const tmp = createTempEnv('vs-order-misc-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const runVs = signing.runVs;
    Object.assign(tmp.env, signing.envVerify);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 0, videoSec: 0 });

    assert.equal(runVs(['order', 'check', '--film', filmDir, '--ledger', 'mivo', '--est', '5'], tmp.env).status, 0);
    const badLedger = runVs(['order', 'check', '--film', filmDir, '--ledger', 'colab', '--est', '1'], tmp.env);
    assert.equal(badLedger.status, 3);
    assert.match(badLedger.stderr, /BAD_LEDGER/);

    assert.equal(
      runVs(
        ['order', 'add', '--film', filmDir, '--order', 'ord-fail-1', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'gpt-test'],
        tmp.env,
      ).status,
      0,
    );
    assert.equal(
      runVs(['order', 'fail', '--film', filmDir, '--order', 'ord-fail-1', '--reason', 'service_rejected'], tmp.env).status,
      0,
    );
    // After failure, same dedupe key may be re-ordered cleanly with a new order_id
    assert.equal(
      runVs(
        ['order', 'add', '--film', filmDir, '--order', 'ord-fail-2', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'gpt-test'],
        tmp.env,
      ).status,
      0,
    );

    // P2-2 regression: reusing an existing order_id must be rejected with DUPLICATE_ORDER_ID
    const dupId = runVs(
      ['order', 'add', '--film', filmDir, '--order', 'ord-fail-1', '--shot', 'S07', '--step', 'keyframe', '--maker-model', 'gpt-test'],
      tmp.env,
    );
    assert.equal(dupId.status, 3);
    assert.match(dupId.stderr, /DUPLICATE_ORDER_ID/);
  } finally {
    tmp.cleanup();
  }
});

test('P0-2, P1-1, P2-1 regressions: strict QC input sha256/kind match, missing flag value rejection, and shot duration fallback', () => {
  const tmp = createTempEnv('vs-order-regressions-');
  try {
    const fx = setupCompliantVideoFixture(tmp.root, tmp.env);
    const runVs = fx.runVs;

    // P1-1: flag without value before --json must NOT become "true"
    const beforeOrders = readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8');
    const missingVal = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'ord-p1-1', '--shot', 'S06', '--step', 'keyframe', '--maker-model', '--json'],
      tmp.env,
    );
    assert.equal(missingVal.status, 3);
    assert.equal(JSON.parse(missingVal.stdout).code, 'MISSING_MAKER_MODEL');
    assert.equal(readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8'), beforeOrders);

    const missingVideoVal = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'ord-p1-1b', '--shot', 'S06', '--step', 'video', '--maker-model', 'gpt-test', '--video-model', '--json'],
      tmp.env,
    );
    assert.equal(missingVideoVal.status, 3);
    assert.equal(JSON.parse(missingVideoVal.stdout).code, 'MISSING_VIDEO_MODEL');

    // P0-2a: a different keyframe with full lineage but NO passing QC report for its own sha256 must be rejected
    const altKf4k = writeSyntheticPng(join(fx.filmDir, 'shots', 'S06', 'v2', 'kf_4k_alt.png'), 3840, 2160, 'alt-4k');
    assert.equal(
      runVs(
        ['order', 'add', '--film', fx.filmDir, '--order', 'ord-4k-alt', '--shot', 'S06', '--version', '2', '--step', 'upscale_4k', '--maker-model', 'gpt-test', '--input', fx.kfPolish],
        tmp.env,
      ).status,
      0,
    );
    assert.equal(
      runVs(['order', 'collect', '--film', fx.filmDir, '--order', 'ord-4k-alt', '--files', altKf4k], tmp.env).status,
      0,
    );
    const mismatchQc = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-v-mismatch', '--shot', 'S06', '--step', 'video',
        '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--input', altKf4k,
      ],
      tmp.env,
    );
    assert.equal(mismatchQc.status, 3);
    assert.match(mismatchQc.stderr, /INPUT_NOT_PASSED/);

    // P0-2b: a report with kind="video" must NOT satisfy keyframe QC check
    const qcReportPath = join(fx.filmDir, 'qc', 'S06', 'v1', 'report.json');
    const origReport = JSON.parse(readFileSync(qcReportPath, 'utf8'));
    writeFileSync(qcReportPath, JSON.stringify({ ...origReport, kind: 'video', result: 'pass' }, null, 2));
    const videoKindReport = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-v-wrongkind', '--shot', 'S06', '--step', 'video',
        '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--input', fx.kf4k,
      ],
      tmp.env,
    );
    assert.equal(videoKindReport.status, 3);
    assert.match(videoKindReport.stderr, /INPUT_NOT_PASSED/);
    writeFileSync(qcReportPath, JSON.stringify(origReport, null, 2));

    // P2-1: without explicit --duration, shots.json duration_sec > 15 must trigger MODEL_LIMIT for minimax-h3
    const shotsPath = join(fx.filmDir, 'shots.json');
    const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
    shotsDoc.shots[0].duration_sec = 20;
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));
    const implicitLongDur = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-v-longshot', '--shot', 'S06', '--step', 'video',
        '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--input', fx.kf4k,
      ],
      tmp.env,
    );
    assert.equal(implicitLongDur.status, 3);
    assert.match(implicitLongDur.stderr, /MODEL_LIMIT/);

    // P2 regression: non-numeric / non-positive --duration, --version, --expect-min must exit 3 without appending orders.jsonl
    shotsDoc.shots[0].duration_sec = 5;
    writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2));
    const ordersPath = join(fx.filmDir, 'orders.jsonl');
    const lineCountBefore = readFileSync(ordersPath, 'utf8').trim().split('\n').length;

    const badDur = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-bad-dur', '--shot', 'S06', '--step', 'video',
        '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--input', fx.kf4k, '--duration', '20s',
      ],
      tmp.env,
    );
    assert.equal(badDur.status, 3);
    assert.match(badDur.stderr, /INVALID_DURATION/);

    const badDurEmpty = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-bad-dur-empty', '--shot', 'S06', '--step', 'video',
        '--maker-model', 'gpt-test', '--video-model', 'minimax-h3', '--input', fx.kf4k, '--duration', '--json',
      ],
      tmp.env,
    );
    assert.equal(badDurEmpty.status, 3);
    assert.equal(JSON.parse(badDurEmpty.stdout).code, 'INVALID_DURATION');

    const badVer = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-bad-ver', '--shot', 'S06', '--step', 'keyframe',
        '--maker-model', 'gpt-test', '--version', 'v2',
      ],
      tmp.env,
    );
    assert.equal(badVer.status, 3);
    assert.match(badVer.stderr, /INVALID_VERSION/);

    const badVerFloat = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-bad-ver-float', '--shot', 'S06', '--step', 'keyframe',
        '--maker-model', 'gpt-test', '--version', '1.5',
      ],
      tmp.env,
    );
    assert.equal(badVerFloat.status, 3);
    assert.match(badVerFloat.stderr, /INVALID_VERSION/);

    const badExpect = runVs(
      [
        'order', 'add', '--film', fx.filmDir, '--order', 'ord-bad-expect', '--shot', 'S06', '--step', 'keyframe',
        '--maker-model', 'gpt-test', '--expect-min', 'abc',
      ],
      tmp.env,
    );
    assert.equal(badExpect.status, 3);
    assert.match(badExpect.stderr, /INVALID_EXPECT_MIN/);

    const lineCountAfter = readFileSync(ordersPath, 'utf8').trim().split('\n').length;
    assert.equal(lineCountAfter, lineCountBefore);
  } finally {
    tmp.cleanup();
  }
});

test('SC8 order check 输出已验签余额，与 order add 判定同一份：签批 3 张图、已收 1 张 → 剩 2 张；没有签批预算 → 0，不读 film.json 未签名预算', () => {
  const tmp = createTempEnv('vs-order-check-balance-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const env = signing.envVerify;
    const check = (filmDir) => {
      const r = signing.runVs(['order', 'check', '--film', filmDir, '--ledger', 'mivo', '--json'], env);
      return { status: r.status, data: JSON.parse(r.stdout) };
    };

    // 没有签批预算：film-sample 的 film.json 手写了 budget.mivo.images=40，但未签名，不算
    const unsignedDir = join(tmp.root, 'film-unsigned');
    cpSync(join(FIXTURES_DIR, 'film-sample'), unsignedDir, { recursive: true });
    writeFileSync(join(unsignedDir, 'orders.jsonl'), '', 'utf8');
    assert.equal(JSON.parse(readFileSync(join(unsignedDir, 'film.json'), 'utf8')).budget.mivo.images, 40);
    const none = check(unsignedDir);
    assert.equal(none.status, 0);
    assert.deepEqual(none.data.approved, { images: 0, videos: 0, video_sec: 0 });
    assert.equal(none.data.remaining.images, 0);
    const noneEst = signing.runVs(['order', 'check', '--film', unsignedDir, '--ledger', 'mivo', '--est', '1', '--json'], env);
    assert.equal(noneEst.status, 3);
    assert.equal(JSON.parse(noneEst.stdout).code, 'OVER_BUDGET');

    // 签批 3 张图，下 1 单并收取 → 剩 2 张
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 3, videos: 0, videoSec: 0 });
    writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', 'kf.png'), 1920, 1080, 'sc8-kf');
    const add = (id, shot, version = 1) =>
      signing.runVs(
        ['order', 'add', '--film', filmDir, '--order', id, '--shot', shot, '--version', String(version), '--step', 'keyframe', '--maker-model', 'gpt-test', '--json'],
        env,
      );
    assert.equal(add('sc8-1', 'S06').status, 0);
    assert.equal(
      signing.runVs(['order', 'collect', '--film', filmDir, '--order', 'sc8-1', '--files', 'shots/S06/v1/kf.png'], env).status,
      0,
    );
    const afterOne = check(filmDir);
    assert.equal(afterOne.status, 0);
    assert.equal(afterOne.data.approved.images, 3);
    assert.equal(afterOne.data.used.images, 1);
    assert.equal(afterOne.data.remaining.images, 2);
    const text = signing.runVs(['order', 'check', '--film', filmDir, '--ledger', 'mivo'], env);
    assert.match(text.stdout, /images=2\/3/);
    assert.equal(signing.runVs(['order', 'check', '--film', filmDir, '--ledger', 'mivo', '--est', '3'], env).status, 3);

    // order add 用同一份余额：再下 2 单成功，第 3 单 NO_BUDGET；此时 order check 显示 0
    assert.equal(add('sc8-2', 'S07').status, 0);
    assert.equal(add('sc8-3', 'S06', 2).status, 0);
    const over = add('sc8-4', 'S07', 2);
    assert.equal(over.status, 3);
    assert.equal(JSON.parse(over.stdout).code, 'NO_BUDGET');
    assert.equal(check(filmDir).data.remaining.images, 0);
  } finally {
    tmp.cleanup();
  }
});

test('#405 SC3/4 备用模型不重签，名单外只放行签过的镜头', () => {
  const tmp = createTempEnv('vs-order-models-');
  try {
    const fx = setupCompliantVideoFixture(tmp.root, tmp.env, {
      videoModel: 'seedance-2.5', shotIds: ['S17', 'S18'],
    });
    const { filmDir, signing } = fx;
    function approve(gate, ...args) {
      const req = fx.runVs(['gate', 'request', '--film', filmDir, '--gate', gate, ...args, '--json'], tmp.env);
      assert.equal(req.status, 0, req.stdout);
      const signed = fx.runVs(['gate', 'sign', '--request', JSON.parse(req.stdout).request_path,
        '--decision', 'pass', '--words', '同意', '--json'], signing.envSign);
      assert.equal(signed.status, 0, signed.stdout);
    }
    approve('g1', '--videos', '8', '--video-sec', '40', '--video-model', 'seedance-2.5', '--fallback-models', 'minimax-h3');
    approve('egress', '--file', 'film.json');
    const files = () => readdirSync(join(filmDir, 'approvals')).sort();
    const before = files();
    function order(id, shot, model, expected = 0) {
      const res = fx.runVs(['order', 'add', '--film', filmDir, '--order', id, '--shot', shot,
        '--step', 'video', '--maker-model', 'test', '--video-model', model, '--input', fx.kf4k,
        '--duration', '4', '--json'], tmp.env);
      assert.equal(res.status, expected, res.stdout);
      if (expected) assert.equal(JSON.parse(res.stdout).code, 'MODEL_NOT_APPROVED');
    }
    order('backup', 'S17', 'minimax-h3');
    order('main', 'S18', 'seedance-2.5');
    assert.deepEqual(files(), before);
    assert.equal(fx.runVs(['order', 'fail', '--film', filmDir, '--order', 'backup',
      '--reason', 'service_rejected'], tmp.env).status, 0);
    order('denied', 'S17', 'kling-3', 3);
    approve('shotmodel', '--shot', 'S17', '--video-model', 'kling-3');
    order('allowed', 'S17', 'kling-3');
    order('other', 'S18', 'kling-3', 3);
    assert.deepEqual(files(), [...before, 'shotmodel-v1.json'].sort());
    for (const id of ['allowed', 'main']) {
      assert.equal(fx.runVs(['order', 'fail', '--film', filmDir, '--order', id,
        '--reason', 'service_rejected'], tmp.env).status, 0);
    }
    approve('g0', '--file', fx.kf4k, '--video-model', 'seedance-2.5', '--fallback-models', 'minimax-h3');
    order('legacy-shot', 'S17', 'kling-3');
    order('still-denied', 'S18', 'kling-3', 3);
    order('new-primary', 'S18', 'seedance-2.5');
  } finally {
    tmp.cleanup();
  }
});

test('Kling 4.5 Preview uses the signed model and bills only valid integer durations', () => {
  const tmp = createTempEnv('vs-kling45-');
  try {
    const model = 'kling-4.5-preview';
    const fx = setupCompliantVideoFixture(tmp.root, tmp.env, { videoModel: model, shotIds: ['S17', 'S18'] });
    const run = (args, expected = 0, code) => {
      const result = fx.runVs([...args, '--film', fx.filmDir, '--json'], tmp.env);
      assert.equal(result.status, expected, result.stdout + result.stderr);
      const data = JSON.parse(result.stdout);
      if (code) assert.equal(data.code, code);
      return data;
    };
    run(['gate', 'verify', '--gate', 'g1']);
    const req = ['gate', 'request', '--gate', 'g1', '--videos', '1', '--video-sec', '5'];
    for (const alias of ['kling-4.5', 'video.kling-4.5-preview']) {
      run([...req, '--video-model', alias], 3, 'INVALID_VIDEO_MODEL');
    }
    const order = (shot, seconds, id = model) => ['order', 'add', '--order', 'trial-' + shot, '--shot', shot,
      '--step', 'video', '--maker-model', 'test', '--video-model', id, '--input', fx.kf4k,
      '--duration', String(seconds), '--capability', 'video.kling-4.5-preview'];
    const ledger = () => readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8');
    const before = ledger();
    for (const seconds of [2, 3.5, 46]) run(order('S17', seconds), 3, 'MODEL_LIMIT');
    for (const flag of ['--with-audio', '--edit-video', '--audio-input', '--lip-sync', '--extend-video']) {
      run([...order('S17', 3), flag], 3, 'MODEL_LIMIT');
    }
    run(order('S17', 5, 'kling-3'), 3, 'MODEL_NOT_APPROVED');
    assert.equal(ledger(), before);
    run(order('S17', 45));
    const after = ledger();
    run(order('S18', 6), 3, 'NO_BUDGET');
    assert.equal(ledger(), after);
    run(order('S18', 3));
    const rows = ledger().slice(before.length).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(rows.map(r => [r.video_model, r.duration_sec]), [[model, 45], [model, 3]]);
    const balance = run(['order', 'check', '--ledger', 'mivo']);
    assert.equal(balance.remaining.video_sec, 2);
  } finally {
    tmp.cleanup();
  }
});

import { assertRepairStrategy } from '../scripts/lib/orders.mjs';

test('#478 同一缺陷改两次还不好须换做法或模型', () => {
  const item = { type: 'order', shot: 'S01', defect: 'hands', method: 'paint', maker_model: 'A' };
  const params = { ...item, makerModel: 'A' };
  assert.doesNotThrow(() => assertRepairStrategy([item], params));
  assert.throws(() => assertRepairStrategy([item, item], params), /换做法/);
  for (const patch of [{ method: 'replace' }, { makerModel: 'B' }, { defect: 'other' }])
    assert.doesNotThrow(() => assertRepairStrategy([item, item], { ...params, ...patch }));
});

test('#478 复审 改大小写或空白不算换返修方案', () => {
  const row = { type: 'order', shot: 'S01', defect: ' Hands ', method: ' Paint ', video_model: 'MiniMax-H3' };
  const next = { shot: 'S01', defect: 'hands', method: 'PAINT', videoModel: ' MINIMAX-H3 ' };
  assert.throws(() => assertRepairStrategy([row, { ...row, video_model: 'minimax-h3' }], next),
    err => err.ruleCode === 'CHANGE_METHOD');
});

import { draftAction, validateOrderGate } from '../scripts/lib/orders.mjs';

test('草稿 480P，确认与升档按段和版本核对，十天提醒一次，十四天拒绝', () => {
  const tmp = createTempEnv('draft-test-');
  try {
    const {filmDir:dir,signing} = setupCompliantVideoFixture(tmp.root,tmp.env);
    const day = 86400000;
    assert.throws(() => validateOrderGate(dir,{step:'video',segment:'1',resolution:'1080p'},{env:tmp.env}), /480P/);
    for (const row of [
      {type:'order',phase:'draft',step:'video',service:'mivo',video_model:'minimax-h3',shot:'S06',segment:'1',order_id:'d',duration_sec:5,created_at:new Date(0).toISOString()},
      {type:'collect',order_id:'d'}, {type:'preview',drafts:['d'],card:'sample',segment:'1'},
    ]) appendOrderRecord(dir,row);
    const act = (action, days, more = {}) => draftAction(dir,action,{draft:'d',order:'up',...more},days*day,{env:tmp.env,pubPath:signing.pubPath});
    assert.equal(act('remind',9),null);
    assert.equal(act('remind',10).draft_id,'d');
    assert.equal(act('remind',11),null);
    assert.throws(() => act('upgrade',11),/通过/);
    const reply = {role:'user',segment:'1',message_id:'demo',card:'sample',decision:'通过'};
    assert.throws(() => act('reply',11,{reply:{...reply,segment:'2'}}),/确认卡/);
    act('reply',11,{reply:{...reply,decision:'要改',redo:['S06']}});
    assert.throws(() => act('upgrade',11),/通过/);
    appendOrderRecord(dir,{type:'preview',drafts:['d'],card:'updated',segment:'1'});
    assert.throws(() => act('reply',11,{reply:{...reply,card:'updated'}}), /重复/);
    assert.throws(() => act('upgrade',11),/通过/);
    act('reply',11,{reply:{...reply,card:'updated',message_id:'again'}});
    assert.throws(() => act('upgrade',14),/重出/);
    const up = act('upgrade',12);
    assert.deepEqual(up.payload, { draft_id: 'd', draft: false, resolution: '1080p' });
    assert.equal(up.order.duration_sec,5);
    assert.throws(() => act('upgrade',12,{order:'again'}),/重复/);
  } finally { tmp.cleanup(); }
});

test('升档不能透支有限视频预算', () => {
  const tmp = createTempEnv('budget-upgrade-');
  try {
    const {filmDir:dir,signing} = setupCompliantVideoFixture(tmp.root,tmp.env);
    for (const row of [
      {type:'order',phase:'draft',step:'video',service:'mivo',video_model:'minimax-h3',shot:'S06',segment:'1',
        order_id:'d',duration_sec:5,created_at:new Date().toISOString()},
      {type:'collect',order_id:'d',actual_duration_sec:49},
      {type:'preview',drafts:['d'],card:'sample',segment:'1'},
      {type:'reply',decision:'通过',segment:'1',card:'sample'},
    ]) appendOrderRecord(dir,row);
    assert.throws(() => draftAction(dir,'upgrade',{draft:'d',order:'up'},Date.now(),
      {env:tmp.env,pubPath:signing.pubPath}),e => e.ruleCode === 'NO_BUDGET');
  } finally { tmp.cleanup(); }
});

test('草稿收取从命令行或回执登记平台单号，升档只传映射和固定参数', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('draft-mapping-');
  t.after(() => tmp.cleanup());
  const { filmDir, runVs } = setupCompliantVideoFixture(tmp.root, tmp.env);
  const clip = join(filmDir, 'draft.mp4');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=856x478:rate=24',
    '-frames:v', '24', '-c:v', 'libx264', clip], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const receipt = join(tmp.root, 'receipt.json');
  for (const key of ['explicit', 'messageId', 'missing']) {
    appendOrderRecord(filmDir, { type: 'order', phase: 'draft', step: 'video', service: 'mivo',
      video_model: 'minimax-h3', shot: 'S06', segment: '1', resolution: '480p', order_id: key,
      duration_sec: 1, created_at: new Date().toISOString() });
    const fields = { platform_order_id: ' ', platform_message_id: 123 };
    if (key === 'explicit') fields.taskId = 'ignored';
    if (key === 'messageId') fields.messageId = '  receipt  ';
    const expected = key === 'explicit' ? 'argument' : 'receipt';
    writeFileSync(receipt, JSON.stringify({ files: [clip], ...fields }));
    const extra = key === 'explicit' ? ['--platform-id', '  argument  '] : [];
    const collected = runVs(['order', 'collect', '--film', filmDir, '--order', key, '--receipt', receipt, ...extra, '--json'], tmp.env);
    assert.equal(collected.status, 0, collected.stdout || collected.stderr);
    const record = JSON.parse(collected.stdout).record;
    if (key === 'missing') assert.ok(!Object.hasOwn(record, 'platform_order_id'));
    else assert.equal(record.platform_order_id, expected);
    appendOrderRecord(filmDir, { type: 'preview', drafts: [key], card: key, segment: '1' });
    appendOrderRecord(filmDir, { type: 'reply', decision: '通过', card: key, segment: '1' });
    const args = ['order', 'upgrade', '--film', filmDir, '--draft', key, '--order', 'up-' + key, '--json'];
    if (key === 'explicit') {
      for (const flag of ['--duration', '--prompt', '--ref', '--resolution', '--platform-id']) {
        const denied = runVs([...args, flag, 'override'], tmp.env);
        assert.equal(denied.status, 2);
        assert.match(denied.stdout, /不允许覆盖草稿参数/);
      }
    }
    const up = runVs(args, tmp.env);
    assert.equal(up.status, 0, up.stdout || up.stderr);
    assert.deepEqual(JSON.parse(up.stdout).payload, {
      draft_id: key, ...(key === 'missing' ? {} : { platform_draft_id: expected }), draft: false, resolution: '1080p',
    });
  }
});

test('收取支持六种平台回执字段，重收不更改已登记的映射', t => {
  const tmp = createTempEnv('receipt-fields-');
  t.after(() => tmp.cleanup());
  const receipt = join(tmp.root, 'receipt.json');
  const file = writeSyntheticPng(join(tmp.root, 'sample.png'), 64, 64, 'sample');
  for (const key of ['platform_order_id', 'platform_message_id', 'messageId', 'message_id', 'task_id', 'taskId']) {
    appendOrderRecord(tmp.root, { type: 'order', order_id: key, step: 'gen' });
    writeFileSync(receipt, JSON.stringify({ files: [file], [key]: '  sample  ' }));
    const args = ['order', 'collect', '--film', tmp.root, '--order', key, '--receipt', receipt, '--json'];
    for (const extra of [[], ['--platform-id', 'replacement']]) {
      const result = runVs([...args, ...extra], tmp.env);
      assert.equal(result.status, 0, result.stdout || result.stderr);
      assert.equal(JSON.parse(result.stdout).record.platform_order_id, 'sample');
    }
  }
});

test('旧片升档收取从原草稿实测时长，文件变化或偏差超过一帧不追加', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('legacy-collect-');
  t.after(() => tmp.cleanup());
  const clip = (name, size, frames) => {
    const file = join(tmp.root,name+'.mp4');
    const made = spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','color=size='+size+':rate=24',
      '-frames:v',String(frames),'-c:v','libx264',file],{encoding:'utf8'});
    assert.equal(made.status,0,made.stderr);
    return file;
  };
  const draft = clip('original','854x480',12);
  appendOrderRecord(tmp.root,{type:'collect',order_id:'early',files:[{path:'original.mp4',sha256:sha256File(draft)}]});
  for (const order_id of ['a','b']) appendOrderRecord(tmp.root,{type:'order',order_id,step:'video',phase:'upgrade',
    resolution:'1080p',legacy:true,draft_id:'early'});
  const collect = (id,file) => runVs(['order','collect','--film',tmp.root,'--order',id,'--file',file,'--json'],tmp.env);
  const ledger = () => readFileSync(join(tmp.root,'orders.jsonl'));
  const before = ledger();
  assert.match(collect('a',clip('long','1920x1080',14)).stdout,/超过一帧/);
  assert.deepEqual(ledger(),before);
  const valid = clip('ok','1920x1080',13);
  assert.equal(collect('a',valid).status,0);
  const after = ledger();
  writeFileSync(draft,'changed');
  assert.match(collect('b',valid).stdout,/指纹不符/);
  assert.deepEqual(ledger(),after);
});

test('订单锁拒绝并发写入，持有者被强杀后可继续且保留原账本', {timeout:15000}, async t => {
  const tmp = createTempEnv('order-lock-');
  t.after(() => tmp.cleanup());
  const dir = tmp.root;
  const ledger = join(dir, 'orders.jsonl');
  appendOrderRecord(dir, {type:'preview', segment:'1', card:'card', drafts:[]});
  const before = readFileSync(ledger);
  const moduleUrl = new URL('../scripts/lib/orders.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import {draftAction} from ${JSON.stringify(moduleUrl)};
    draftAction(process.argv[1], 'reply', {reply:{get segment() {
      process.send('locked');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12000);
    }}});
  `, dir], {stdio:['ignore','ignore','inherit','ipc']});
  t.after(() => { if (!child.killed) child.kill('SIGKILL'); });
  await once(child, 'message');
  const reply = () => draftAction(dir, 'reply', {reply:{
    segment:'1', card:'card', message_id:'msg', role:'user', decision:'通过',
  }});
  assert.throws(reply, new RegExp('另一条下单命令正在运行.*' + child.pid + '.*[0-9]+ 秒'));
  assert.deepEqual(readFileSync(ledger), before);
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  assert.equal(reply().type, 'reply');
  assert.deepEqual(readFileSync(ledger).subarray(0, before.length), before);
});

test('仅恢复开拍前仍拦截订单核对、付费下单和升档', t => {
  const tmp = createTempEnv('vs-order-scope-');
  t.after(tmp.cleanup);
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  writeFileSync(join(dir, 'orders.jsonl'), '');
  grantSignedBudget(dir, signing, { gate: 'g1', images: 10 });
  const run = args => signing.runVs([...args, '--film', dir], signing.envVerify);
  const control = (action, ...args) => run([action, '--by', '导演', '--quote', action, ...args]);
  const check = ['order', 'check', '--ledger', 'mivo', '--est', '1'];
  const add = ['order', 'add', '--order', 'scope-test', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'gpt-test'];
  assert.equal(control('pause').status, 0);
  assert.equal(control('resume', '--scope', 'preproduction').status, 0);
  for (const args of [check, add]) {
    const result = run(args);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /FILM_PAUSED/);
  }
  assert.throws(() => draftAction(dir, 'upgrade', { draft: 'demo' }), e => e.ruleCode === 'FILM_PAUSED');
  assert.equal(control('resume').status, 0);
  for (const args of [check, add]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('SC1 新签开拍批准后对一镜 adopt shot-version：被改镜 order check 退出 3 并写明要重签，另一镜退出 0 且余额不变', t => {
  const tmp = createTempEnv('vs-pershot-order-');
  t.after(tmp.cleanup);
  const fx = buildLegacyV8Fixture(tmp.root);
  const dir = fx.filmDir;
  const asset = 'refs/approved/ref-01.png';
  const run = (...args) => runStep(fx, 'vs', [...args, args[0] === 'adopt' ? '--project' : '--film', dir, '--json'], { sign: args[1] === 'sign' });
  const ok = (...args) => {
    const res = run(...args);
    assert.equal(res.status, 0, args.join(' ') + (res.stdout + res.stderr).slice(0, 900));
    return res.json;
  };
  ok('adopt', 'rebase', '--character-map', fx.characterMapPath, '--board', fx.boardDir);
  const req = ok('gate', 'request', '--gate', 'g0', '--file', asset, '--file', 'shots.json', '--file', 'bible.json', '--video-model', 'minimax-h3');
  assert.ok(req.request.shot_fingerprints?.shots?.S35);
  assert.ok(req.request.shot_fingerprints?.shots?.S01);
  ok('gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意开拍');
  ok('resume', '--by', 'BUILD', '--quote', '恢复全片制作');

  const beforeS01 = ok('order', 'check', '--shot', 'S01', '--est-videos', '1');
  const beforeS35 = ok('order', 'check', '--shot', 'S35', '--est-videos', '1');
  assert.deepEqual(beforeS01.approved, beforeS35.approved);
  assert.deepEqual(beforeS01.remaining, beforeS35.remaining);

  ok('adopt', 'shot-version', '--shot', 'S35', '--reason', '换场景');

  const bumped = run('order', 'check', '--shot', 'S35', '--est-videos', '1');
  assert.equal(bumped.status, 3, bumped.stdout + bumped.stderr);
  assert.match(bumped.json.message, /重签/);
  assert.match(bumped.json.message, /S35/);
  assert.equal(bumped.json.requires_resign, true);
  assert.deepEqual(bumped.json.changed_shots, ['S35']);

  const untouched = ok('order', 'check', '--shot', 'S01', '--est-videos', '1');
  assert.equal(untouched.shot, 'S01');
  assert.deepEqual(untouched.approved, beforeS01.approved);
  assert.deepEqual(untouched.used, beforeS01.used);
  assert.deepEqual(untouched.remaining, beforeS01.remaining);

  // 未指定镜头的整片检查与未覆盖的未知镜号均拒绝
  const wholeFilm = run('order', 'check', '--est-videos', '1');
  assert.equal(wholeFilm.status, 3, wholeFilm.stdout + wholeFilm.stderr);
  const unknownShot = run('order', 'check', '--shot', 'S999', '--est-videos', '1');
  assert.equal(unknownShot.status, 3, unknownShot.stdout + unknownShot.stderr);
  assert.match(unknownShot.json.message, /重签/);
});

test('SC1 非迁入片新签开拍批准后单镜改契约：被改镜 order check 退出 3，另一镜退出 0', t => {
  const tmp = createTempEnv('vs-pershot-newfilm-');
  t.after(tmp.cleanup);
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  writeFileSync(join(dir, 'orders.jsonl'), '');
  const pack = join(dir, 'review', 'pack');
  mkdirSync(pack, { recursive: true });
  writeSyntheticPng(join(pack, 'board.png'), 1920, 1080, 'board');
  const run = (...args) => signing.runVs([...args, '--film', dir, '--json'], args[1] === 'sign' ? signing.envSign : signing.envVerify);
  const ok = (...args) => {
    const res = run(...args);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    return JSON.parse(res.stdout);
  };
  const req = ok('gate', 'request', '--gate', 'g0', '--pack', pack, '--file', 'shots.json', '--file', 'bible.json', '--video-model', 'minimax-h3');
  ok('gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意开拍');

  const shotsPath = join(dir, 'shots.json');
  const shotsDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
  shotsDoc.shots.find(s => s.id === 'S07').must_keep.push('新增单镜约束');
  writeFileSync(shotsPath, JSON.stringify(shotsDoc, null, 2) + '\n');

  const changed = run('order', 'check', '--shot', 'S07', '--est', '1');
  assert.equal(changed.status, 3, changed.stdout + changed.stderr);
  assert.match(changed.stdout, /重签/);
  assert.match(changed.stdout, /S07/);

  const unchanged = ok('order', 'check', '--shot', 'S06', '--est', '1');
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.unlimited, true);
});

test('scope 最新版为 change 且预算漂移时，无论是否传 --shot 均拒绝且余额归零', t => {
  const tmp = createTempEnv('vs-scope-change-budget-drift-');
  t.after(tmp.cleanup);
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  writeFileSync(join(dir, 'orders.jsonl'), '');
  grantSignedBudget(dir, signing, {
    gate: 'g1',
    images: 4,
    videos: 2,
    videoSec: 10,
    videoModel: 'minimax-h3',
  });

  const run = (...args) => signing.runVs([...args, '--film', dir, '--json'], args[1] === 'sign' ? signing.envSign : signing.envVerify);
  const ok = (...args) => {
    const res = run(...args);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    return JSON.parse(res.stdout);
  };

  // scope-v1 pass, scope-v2 change
  const s1 = ok('gate', 'request', '--gate', 'scope', '--file', 'film.json', '--file', 'shots.json');
  ok('gate', 'sign', '--request', s1.request_path, '--decision', 'pass', '--words', '同意首版范围');
  const s2 = ok('gate', 'request', '--gate', 'scope', '--file', 'film.json', '--file', 'shots.json');
  ok('gate', 'sign', '--request', s2.request_path, '--decision', 'change', '--words', '范围先退回修改');

  // 预算漂移：把 film.json.budget.mivo.images 增 1
  const filmPath = join(dir, 'film.json');
  const filmDoc = JSON.parse(readFileSync(filmPath, 'utf8'));
  filmDoc.budget.mivo.images += 1;
  writeFileSync(filmPath, JSON.stringify(filmDoc, null, 2) + '\n');

  for (const extraArgs of [[], ['--shot', 'S06']]) {
    const res = run('order', 'check', ...extraArgs, '--est', '1');
    assert.equal(res.status, 3, `args=${extraArgs.join(' ')}: ${res.stdout}${res.stderr}`);
    const body = JSON.parse(res.stdout);
    assert.equal(body.approved?.images ?? 0, 0, `approved.images should be 0: ${res.stdout}`);
  }
});

function setupKitStandingFixture(
  t,
  {
    channels = ['mj-web-9'],
    bindCast = true,
    filmKit = null,
    recordStanding = true,
    withVideoInput = false,
  } = {},
) {
  const tmp = createTempEnv('vs-order-kit-');
  t.after(tmp.cleanup);
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  writeFileSync(join(dir, 'orders.jsonl'), '', 'utf8');

  const filmPath = join(dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.required_chain = ['keyframe'];
  film.egress_allowlist = [
    { pattern: 'characters/ai/**', services: ['mivo', 'mj-web'], requires_gate: 'g0' },
  ];
  if (filmKit !== null) {
    film.style = { ...film.style, kit: filmKit };
  }
  writeFileSync(filmPath, JSON.stringify(film, null, 2));

  if (bindCast && channels !== null) {
    const cast = join(dir, 'cast', 'v8-production');
    mkdirSync(cast, { recursive: true });
    const snapshot = Buffer.from(
      JSON.stringify({
        kit: { id: 'test-kit', model: 'midjourney', version: '9', channels },
      }),
    );
    const id = sha256Buffer(snapshot);
    writeFileSync(join(cast, 'current'), id);
    writeFileSync(join(cast, `${id}.json`), snapshot);
  }

  signGate(signing, dir, 'egress', ['film.json']);
  grantSignedBudget(dir, signing, { gate: 'g0', videoModel: 'minimax-h3' });

  const run = (expectedStatus, ...args) => {
    const res = signing.runVs([...args, '--film', dir, '--json'], signing.envVerify);
    assert.equal(res.status, expectedStatus, `${args.join(' ')}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    return JSON.parse(res.stdout);
  };

  if (recordStanding) {
    run(
      0,
      'intent',
      'add',
      '--id',
      'auth-kit',
      '--quote',
      '本片按签批准许主控推进',
      '--message',
      'msg-kit-1',
      '--at',
      '2026-12-26T00:00:00.000Z',
    );
    run(0, 'standing', 'record', '--intent', 'auth-kit', '--at', '2026-12-26T00:01:00.000Z');
  }

  let videoInput = null;
  if (withVideoInput) {
    const kfPath = writeSyntheticPng(join(dir, 'shots', 'S06', 'v1', 'first.png'), 1920, 1080, 'kf-kit');
    const kfSha = sha256File(kfPath);
    appendOrderRecord(dir, {
      type: 'collect',
      source: 'collect',
      order_id: 'seed-kf',
      shot: 'S06',
      step: 'keyframe',
      files: [{ path: 'shots/S06/v1/first.png', sha256: kfSha }],
      sha256: kfSha,
    });
    const qcDir = join(dir, 'qc', 'S06', 'v1');
    mkdirSync(qcDir, { recursive: true });
    writeFileSync(
      join(qcDir, 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S06',
        attempt: 1,
        kind: 'keyframe',
        result: 'pass',
        inputs: [{ sha256: kfSha }],
        contract_sha256: run(0, 'contract', '--shot', 'S06').contract_sha256,
      }),
    );
    videoInput = kfPath;
  }

  const ledger = () => readFileSync(join(dir, 'orders.jsonl'), 'utf8');
  return { dir, filmPath, run, ledger, videoInput, signing };
}

test('#1121 SC1 套装只有 mj-web-9 时，order add --service mivo 出图一律以 CHANNEL_NOT_IN_KIT 拒收且不写账（含无 standing 账本与带 --supersedes）', t => {
  for (const recordStanding of [true, false]) {
    const { run, ledger } = setupKitStandingFixture(t, { channels: ['mj-web-9'], recordStanding });
    const before = ledger();
    for (const [id, step, extra] of [
      ['mivo-kf', 'keyframe', ['--capability', 'image.seedream']],
      ['mivo-gen', 'gen', ['--capability', 'mivo.image.gen']],
      ['mivo-edit', 'polish', ['--capability', 'mivo-edit']],
      ['mivo-v9', 'upscale', ['--capability', 'mivo-9']],
    ]) {
      const res = run(
        3,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        step,
        '--maker-model',
        'image.seedream',
        '--order',
        id,
        ...extra,
      );
      assert.equal(res.code, 'CHANNEL_NOT_IN_KIT', `recordStanding=${recordStanding} id=${id}: ${JSON.stringify(res)}`);
    }
    const mismatch = run(
      3,
      'order',
      'add',
      '--service',
      'mivo',
      '--shot',
      'S06',
      '--step',
      'keyframe',
      '--maker-model',
      'mivo-9',
      '--order',
      'mivo-mismatch',
      '--capability',
      'mivo-9',
      '--route',
      'mivo-8',
    );
    assert.equal(mismatch.code, 'MIVO_CHANNEL_MISMATCH');
    assert.equal(ledger(), before, '拒收后 orders.jsonl 必须保持不变');
  }

  // 即使已有原单并传 --supersedes，套装外通道仍以 CHANNEL_NOT_IN_KIT 拒收
  const { dir, run, ledger } = setupKitStandingFixture(t, { channels: ['mj-web-9'], recordStanding: true });
  appendOrderRecord(dir, {
    type: 'order',
    order_id: 'old-pending',
    service: 'mivo',
    shot: 'S06',
    version: 1,
    step: 'keyframe',
    dedupe_key: 'S06|1|keyframe|',
    created_at: '2026-12-26T00:02:00.000Z',
  });
  const before = ledger();
  const superseded = run(
    3,
    'order',
    'add',
    '--service',
    'mivo',
    '--shot',
    'S06',
    '--step',
    'keyframe',
    '--maker-model',
    'image.seedream',
    '--order',
    'mivo-sup',
    '--supersedes',
    'old-pending',
  );
  assert.equal(superseded.code, 'CHANNEL_NOT_IN_KIT');
  assert.equal(ledger(), before);
});

test('#1121 SC2 套装含 mivo 时照常下单；视频单、本机做法 C 渲染单、mj-web 单及 --supersedes 补单不被误拦', t => {
  // 1. 套装含 mivo-9（有或无 standing/ledger.jsonl）照常下 mivo 出图单；不在套装的 mivo-8/mivo-edit 仍被拒
  for (const recordStanding of [true, false]) {
    const { run, ledger } = setupKitStandingFixture(t, { channels: ['mivo-9', 'mj-web-9'], recordStanding });
    const added = run(
      0,
      'order',
      'add',
      '--service',
      'mivo',
      '--shot',
      'S06',
      '--step',
      'keyframe',
      '--maker-model',
      'image.seedream',
      '--capability',
      'image.seedream',
      '--order',
      'mivo-ok-1',
    );
    assert.equal(added.ok, true);
    assert.equal(added.order.service, 'mivo');

    const beforeBlocked = ledger();
    assert.equal(
      run(
        3,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        'gen',
        '--maker-model',
        'mivo-8',
        '--capability',
        'mivo-8',
        '--order',
        'mivo-bad-ver',
      ).code,
      'CHANNEL_NOT_IN_KIT',
    );
    assert.equal(
      run(
        3,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        'polish',
        '--maker-model',
        'mivo-edit',
        '--capability',
        'mivo-edit',
        '--order',
        'mivo-bad-edit',
      ).code,
      'CHANNEL_NOT_IN_KIT',
    );
    assert.equal(ledger(), beforeBlocked);

    // 同去重键在途未收单：不带 --supersedes 报 CHECK_ORDER_FIRST，带 --supersedes 照常下单
    assert.equal(
      run(
        3,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        'keyframe',
        '--maker-model',
        'image.seedream',
        '--order',
        'mivo-dup-pending',
      ).code,
      'CHECK_ORDER_FIRST',
    );
    const sup = run(
      0,
      'order',
      'add',
      '--service',
      'mivo',
      '--shot',
      'S06',
      '--step',
      'keyframe',
      '--maker-model',
      'image.seedream',
      '--order',
      'mivo-sup-ok',
      '--supersedes',
      'mivo-ok-1',
    );
    assert.equal(sup.ok, true);
    assert.equal(sup.order.supersedes, 'mivo-ok-1');
  }

  // 2. 套装含 mivo-edit 时 --capability mivo-edit 照常下单；仅含 mj-web-9/mivo-edit 时不能用 --route mivo-edit 混过 mivo.image.gen
  {
    const { run } = setupKitStandingFixture(t, { channels: ['mivo-9', 'mivo-edit'], recordStanding: true });
    const editOk = run(
      0,
      'order',
      'add',
      '--service',
      'mivo',
      '--shot',
      'S06',
      '--step',
      'polish',
      '--maker-model',
      'mivo-edit',
      '--capability',
      'mivo-edit',
      '--order',
      'mivo-edit-ok',
    );
    assert.equal(editOk.ok, true);
  }
  {
    const { run, ledger } = setupKitStandingFixture(t, { channels: ['mj-web-9', 'mivo-edit'], recordStanding: true });
    const before = ledger();
    assert.equal(
      run(
        3,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        'gen',
        '--maker-model',
        'mivo-gen',
        '--capability',
        'mivo.image.gen',
        '--route',
        'mivo-edit',
        '--order',
        'mivo-edit-spoof',
      ).code,
      'MIVO_CHANNEL_MISMATCH',
    );
    assert.equal(ledger(), before);
  }

  // 3. 套装只有 mj-web-9 时：mj-web 单、本机做法 C 渲染单、已签视频单照常通过
  {
    const { run, videoInput } = setupKitStandingFixture(t, {
      channels: ['mj-web-9'],
      recordStanding: true,
      withVideoInput: true,
    });
    assert.equal(
      run(0, 'order', 'add', '--service', 'mj-web', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'mj-9', '--order', 'mj-ok').ok,
      true,
    );
    assert.equal(
      run(0, 'order', 'add', '--service', 'local', '--shot', 'S07', '--step', 'render', '--maker-model', 'local-py', '--order', 'loc-1').ok,
      true,
    );
    assert.equal(
      run(
        0,
        'order',
        'add',
        '--service',
        'local-render',
        '--shot',
        'S07',
        '--step',
        'render',
        '--version',
        '2',
        '--maker-model',
        'local-py',
        '--order',
        'loc-2',
      ).ok,
      true,
    );
    assert.equal(
      run(
        0,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        'video',
        '--input',
        videoInput,
        '--maker-model',
        'minimax-h3',
        '--video-model',
        'minimax-h3',
        '--capability',
        'mivo.video.minimax-h3',
        '--order',
        'vid-ok',
      ).ok,
      true,
    );
  }
});

test('#1121 D18 边界：无套装旧夹具放行，已建账本缺套装/套装冲突损坏/撤权改口账本损坏一律拒收（含视频单）', t => {
  // 1. 无套装且无 standing/ledger.jsonl：照原样放行（含开拍前 v1/receipts.jsonl 无 request_key 回执，不误报 UNKNOWN_RECEIPT_STATE）
  {
    const { dir, run, videoInput } = setupKitStandingFixture(t, {
      channels: null,
      bindCast: false,
      recordStanding: false,
      withVideoInput: true,
    });
    mkdirSync(join(dir, 'v1'), { recursive: true });
    writeFileSync(join(dir, 'v1', 'receipts.jsonl'), `${JSON.stringify({ task_id: 'pre-img-01', accepted: true })}\n`, 'utf8');
    assert.equal(
      run(0, 'order', 'add', '--service', 'mivo', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'm', '--order', 'legacy-ok').ok,
      true,
    );
    assert.equal(
      run(
        0,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        'video',
        '--input',
        videoInput,
        '--maker-model',
        'minimax-h3',
        '--video-model',
        'minimax-h3',
        '--order',
        'legacy-vid-ok',
      ).ok,
      true,
    );
  }

  // 2. 已建 standing/ledger.jsonl 但未绑套装：出图单报 MISSING_KIT 拒收，视频单仍通过
  {
    const { run, ledger, videoInput } = setupKitStandingFixture(t, {
      channels: null,
      bindCast: false,
      recordStanding: true,
      withVideoInput: true,
    });
    const before = ledger();
    assert.equal(
      run(3, 'order', 'add', '--service', 'mivo', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'm', '--order', 'no-kit-img').code,
      'MISSING_KIT',
    );
    assert.equal(ledger(), before);
    assert.equal(
      run(
        0,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        'video',
        '--input',
        videoInput,
        '--maker-model',
        'minimax-h3',
        '--video-model',
        'minimax-h3',
        '--order',
        'no-kit-vid',
      ).ok,
      true,
    );
  }

  // 3. 套装冲突（KIT_CONFLICT）与套装损坏（INVALID_KIT）均拒收不写账
  {
    const { run, ledger } = setupKitStandingFixture(t, {
      channels: ['mivo-9'],
      filmKit: { id: 'other-kit', model: 'midjourney', version: '9', channels: ['mj-web-9'] },
      recordStanding: false,
    });
    const before = ledger();
    assert.equal(
      run(3, 'order', 'add', '--service', 'mivo', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'm', '--order', 'conflict-1').code,
      'KIT_CONFLICT',
    );
    assert.equal(ledger(), before);
  }
  {
    const { run, ledger } = setupKitStandingFixture(t, {
      channels: null,
      bindCast: false,
      filmKit: { id: 'broken-kit', model: 'midjourney', version: '9', channels: [] },
      recordStanding: false,
    });
    const before = ledger();
    assert.equal(
      run(3, 'order', 'add', '--service', 'mivo', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'm', '--order', 'invalid-kit-1').code,
      'INVALID_KIT',
    );
    assert.equal(ledger(), before);
  }

  // 4. standing/ledger.jsonl 撤回：出图单、视频单、mj-web 单均拒收（mj-web 保持 EGRESS_DENIED）
  {
    const { run, ledger, videoInput } = setupKitStandingFixture(t, {
      channels: ['mivo-9', 'mj-web-9'],
      recordStanding: true,
      withVideoInput: true,
    });
    run(0, 'standing', 'revoke', '--by', 'tester', '--quote', '撤回按片授权', '--message', 'msg-revoke-1');
    const before = ledger();
    assert.equal(
      run(3, 'order', 'add', '--service', 'mivo', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'm', '--order', 'rev-img').code,
      'STANDING_REVOKED',
    );
    assert.equal(
      run(
        3,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        'video',
        '--input',
        videoInput,
        '--maker-model',
        'minimax-h3',
        '--video-model',
        'minimax-h3',
        '--order',
        'rev-vid',
      ).code,
      'STANDING_REVOKED',
    );
    assert.equal(
      run(3, 'order', 'add', '--service', 'mj-web', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'mj-9', '--order', 'rev-mj').code,
      'EGRESS_DENIED',
    );
    assert.equal(ledger(), before);
  }

  // 5. 意图改口（用户改了）：出图单与视频单均以 STANDING_INTENT_CHANGED 拒收
  {
    const { run, ledger, videoInput } = setupKitStandingFixture(t, {
      channels: ['mivo-9', 'mj-web-9'],
      recordStanding: true,
      withVideoInput: true,
    });
    run(
      0,
      'intent',
      'answer',
      '--id',
      'auth-kit',
      '--status',
      '用户改了',
      '--quote',
      '先别继续推进',
      '--message',
      'msg-change-1',
    );
    const before = ledger();
    assert.equal(
      run(3, 'order', 'add', '--service', 'mivo', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'm', '--order', 'chg-img').code,
      'STANDING_INTENT_CHANGED',
    );
    assert.equal(
      run(
        3,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        'video',
        '--input',
        videoInput,
        '--maker-model',
        'minimax-h3',
        '--video-model',
        'minimax-h3',
        '--order',
        'chg-vid',
      ).code,
      'STANDING_INTENT_CHANGED',
    );
    assert.equal(ledger(), before);
  }

  // 6. standing/ledger.jsonl 损坏（非法 JSON / 截断为空）：出图单与视频单均拒收不写账
  for (const [label, corruptContent, expectedCode] of [
    ['corrupt-json', '{broken\n', 'INVALID_STANDING'],
    ['truncated-empty', '', 'MISSING_STANDING_RECORD'],
  ]) {
    const { dir, run, ledger, videoInput } = setupKitStandingFixture(t, {
      channels: ['mivo-9', 'mj-web-9'],
      recordStanding: true,
      withVideoInput: true,
    });
    writeFileSync(join(dir, 'standing', 'ledger.jsonl'), corruptContent, 'utf8');
    const before = ledger();
    assert.equal(
      run(3, 'order', 'add', '--service', 'mivo', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'm', '--order', `bad-img-${label}`).code,
      expectedCode,
      label,
    );
    assert.equal(
      run(
        3,
        'order',
        'add',
        '--service',
        'mivo',
        '--shot',
        'S06',
        '--step',
        'video',
        '--input',
        videoInput,
        '--maker-model',
        'minimax-h3',
        '--video-model',
        'minimax-h3',
        '--order',
        `bad-vid-${label}`,
      ).code,
      expectedCode,
      label,
    );
    assert.equal(ledger(), before, label);
  }
});
