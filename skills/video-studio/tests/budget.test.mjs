import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeBudgetBalance, extractSignedVideoModel } from '../scripts/lib/budget.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { appendOrderRecord } from '../scripts/lib/orders.mjs';
import { FIXTURES_DIR, createTempEnv, writeFixturePreview, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';

function setupVideoReadyFilm(root, signing, { approvedModel = 'seedance-2.5' } = {}) {
  const filmDir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');

  // Reset film.json.video.approved_model to null so only signed approval (or explicit test edit) sets it.
  const filmPath = join(filmDir, 'film.json');
  const filmDoc = JSON.parse(readFileSync(filmPath, 'utf8'));
  filmDoc.video = {
    approved_model: null,
    default_model: 'minimax-h3',
    fallback_model: 'seedance-2.5',
    resolution: '2K',
  };
  writeFileSync(filmPath, JSON.stringify(filmDoc, null, 2), 'utf8');

  const kfGen = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', 'kf_gen.png'), 1920, 1080, 'gen');
  const kfPolish = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', 'kf_polish.png'), 1920, 1080, 'polish');
  const kf4k = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', 'kf_4k.png'), 3840, 2160, '4k');

  // Helper to pre-populate passing keyframe QC report for kf4k
  const writePassingQc = () => {
    const cRes = signing.runVs(['contract', '--film', filmDir, '--shot', 'S06', '--json'], signing.envVerify);
    assert.equal(cRes.status, 0, cRes.stderr);
    const contractSha = JSON.parse(cRes.stdout).contract_sha256;
    const qcDir = join(filmDir, 'qc', 'S06', 'v1');
    mkdirSync(qcDir, { recursive: true });
    writeFileSync(
      join(qcDir, 'report.json'),
      JSON.stringify(
        {
          schema: 1,
          shot: 'S06',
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
      'utf8',
    );
  };

  const buildCompliantKeyframe = () => {
    for (const [id, step, extra, files] of [
      ['kg1', 'gen', [], kfGen],
      ['kp1', 'polish_sunburst', ['--input', kfGen], kfPolish],
      ['ku1', 'upscale_4k', ['--input', kfPolish], kf4k],
    ]) {
      const r1 = signing.runVs(
        ['order', 'add', '--film', filmDir, '--order', id, '--shot', 'S06', '--step', step, '--maker-model', 'm', ...extra],
        signing.envVerify,
      );
      assert.equal(r1.status, 0, r1.stdout || r1.stderr);
      const r2 = signing.runVs(
        ['order', 'collect', '--film', filmDir, '--order', id, '--files', files],
        signing.envVerify,
      );
      assert.equal(r2.status, 0, r2.stdout || r2.stderr);
    }
    writePassingQc();
  };

  return { filmDir, filmPath, kfGen, kfPolish, kf4k, writePassingQc, buildCompliantKeyframe, approvedModel };
}

test('SC3 order add rejects all 5 paid order kinds with NO_BUDGET when unapproved, deducts counts & seconds, and rejects when exhausted', () => {
  const tmp = createTempEnv('vs-budget-sc3-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const runVs = signing.runVs;
    const fx = setupVideoReadyFilm(tmp.root, signing);

    // Without ANY signed approval, all 5 paid order kinds MUST exit 3 NO_BUDGET
    // 1. 出图 (gen / keyframe)
    const noBudgetGen = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'nb-gen', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(noBudgetGen.status, 3);
    assert.equal(JSON.parse(noBudgetGen.stdout).code, 'NO_BUDGET');

    // 2. 润色 (polish_sunburst)
    const noBudgetPolish = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'nb-pol', '--shot', 'S06', '--step', 'polish_sunburst', '--maker-model', 'm', '--input', fx.kfGen, '--json'],
      signing.envVerify,
    );
    assert.equal(noBudgetPolish.status, 3);
    assert.equal(JSON.parse(noBudgetPolish.stdout).code, 'NO_BUDGET');

    // 3. 超分 (upscale_4k)
    const noBudgetUpscale = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'nb-up', '--shot', 'S06', '--step', 'upscale_4k', '--maker-model', 'm', '--input', fx.kfPolish, '--json'],
      signing.envVerify,
    );
    assert.equal(noBudgetUpscale.status, 3);
    assert.equal(JSON.parse(noBudgetUpscale.stdout).code, 'NO_BUDGET');

    // 4. 视频 (video)
    const noBudgetVideo = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'nb-vid', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'seedance-2.5', '--duration', '5', '--json'],
      signing.envVerify,
    );
    assert.equal(noBudgetVideo.status, 3);
    assert.equal(JSON.parse(noBudgetVideo.stdout).code, 'NO_BUDGET');

    // 5. 补单 (--supersedes)
    const noBudgetSupersede = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'nb-sup', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--supersedes', 'nb-gen', '--json'],
      signing.envVerify,
    );
    assert.equal(noBudgetSupersede.status, 3);
    assert.equal(JSON.parse(noBudgetSupersede.stdout).code, 'NO_BUDGET');

    // Unsigned / forged approval file MUST NOT grant budget
    mkdirSync(join(fx.filmDir, 'approvals'), { recursive: true });
    writeFileSync(
      join(fx.filmDir, 'approvals', 'g1-v1.json'),
      JSON.stringify({ gate: 'g1', decision: 'pass', budget: { images: 99, videos: 99, video_sec: 999 } }),
      'utf8',
    );
    const stillNoBudget = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'nb-forged', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(stillNoBudget.status, 3);
    assert.equal(JSON.parse(stillNoBudget.stdout).code, 'NO_BUDGET');

    // Now properly sign G1 budget: exactly 4 images (gen + polish + upscale + 1 supersedes re-order) and video_model=seedance-2.5
    grantSignedBudget(fx.filmDir, signing, {
      gate: 'g1',
      images: 4,
      videos: 0,
      videoSec: 0,
      videoModel: 'seedance-2.5',
      words: '批准 4 张图片预算，视频模型定 Seedance 2.5',
    });

    // Image #1: gen -> exit 0
    assert.equal(
      runVs(['order', 'add', '--film', fx.filmDir, '--order', 'img-1', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm'], signing.envVerify).status,
      0,
    );
    assert.equal(
      runVs(['order', 'collect', '--film', fx.filmDir, '--order', 'img-1', '--files', fx.kfGen], signing.envVerify).status,
      0,
    );

    // Image #2: polish_sunburst -> exit 0
    assert.equal(
      runVs(['order', 'add', '--film', fx.filmDir, '--order', 'img-2', '--shot', 'S06', '--step', 'polish_sunburst', '--maker-model', 'm', '--input', fx.kfGen], signing.envVerify).status,
      0,
    );
    assert.equal(
      runVs(['order', 'collect', '--film', fx.filmDir, '--order', 'img-2', '--files', fx.kfPolish], signing.envVerify).status,
      0,
    );

    // Image #3: upscale_4k -> exit 0
    assert.equal(
      runVs(['order', 'add', '--film', fx.filmDir, '--order', 'img-3', '--shot', 'S06', '--step', 'upscale_4k', '--maker-model', 'm', '--input', fx.kfPolish], signing.envVerify).status,
      0,
    );
    assert.equal(
      runVs(['order', 'collect', '--film', fx.filmDir, '--order', 'img-3', '--files', fx.kf4k], signing.envVerify).status,
      0,
    );

    // Image #4: 补单 (--supersedes img-3) consumes the 4th and last image unit -> exit 0
    assert.equal(
      runVs(['order', 'add', '--film', fx.filmDir, '--order', 'img-4', '--shot', 'S06', '--step', 'upscale_4k', '--maker-model', 'm', '--input', fx.kfPolish, '--supersedes', 'img-3'], signing.envVerify).status,
      0,
    );

    // Image #5: image budget exhausted -> exit 3 NO_BUDGET
    const imgExhausted = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'img-5', '--shot', 'S07', '--step', 'keyframe', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(imgExhausted.status, 3);
    assert.equal(JSON.parse(imgExhausted.stdout).code, 'NO_BUDGET');

    // Video order still rejected because G1 approved videos=0
    fx.writePassingQc();
    const vidBeforeG2 = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'vid-0', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'seedance-2.5', '--input', fx.kf4k, '--duration', '5', '--json'],
      signing.envVerify,
    );
    assert.equal(vidBeforeG2.status, 3);
    assert.equal(JSON.parse(vidBeforeG2.stdout).code, 'NO_BUDGET');

    // Sign G2 video budget: 2 videos, 8 seconds total (tests both count AND seconds limits)
    grantSignedBudget(fx.filmDir, signing, {
      gate: 'g2',
      images: 0,
      videos: 2,
      videoSec: 8,
      words: '批准 2 段共 8 秒视频预算',
    });

    // Video #1 (5s): within 2 videos & 8s -> exit 0 (remaining: 1 video, 3s)
    const vid1 = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'vid-1', '--shot', 'S06', '--version', '1', '--step', 'video', '--maker-model', 'm', '--video-model', 'seedance-2.5', '--input', fx.kf4k, '--duration', '5'],
      signing.envVerify,
    );
    assert.equal(vid1.status, 0, vid1.stderr);

    // Video #2 requesting 5s exceeds remaining 3s even though 1 video count remains -> exit 3 NO_BUDGET
    const vidTooLong = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'vid-2-oversec', '--shot', 'S06', '--version', '2', '--step', 'video', '--maker-model', 'm', '--video-model', 'seedance-2.5', '--input', fx.kf4k, '--duration', '5', '--json'],
      signing.envVerify,
    );
    assert.equal(vidTooLong.status, 3);
    assert.equal(JSON.parse(vidTooLong.stdout).code, 'NO_BUDGET');

    // Video #2 requesting 3s fits exactly (remaining: 0 videos, 0s) -> exit 0
    const vid2 = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'vid-2-ok', '--shot', 'S06', '--version', '2', '--step', 'video', '--maker-model', 'm', '--video-model', 'seedance-2.5', '--input', fx.kf4k, '--duration', '3'],
      signing.envVerify,
    );
    assert.equal(vid2.status, 0, vid2.stderr);

    // Video #3 (even 1s) exceeds count limit -> exit 3 NO_BUDGET
    const vidCountExhausted = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'vid-3', '--shot', 'S06', '--version', '3', '--step', 'video', '--maker-model', 'm', '--video-model', 'seedance-2.5', '--input', fx.kf4k, '--duration', '1', '--json'],
      signing.envVerify,
    );
    assert.equal(vidCountExhausted.status, 3);
    assert.equal(JSON.parse(vidCountExhausted.stdout).code, 'NO_BUDGET');

    // Genuine local free render step (mode C + --service local) is NOT blocked by Mivo paid budget exhaustion
    const localRender = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'rnd-1', '--shot', 'S07', '--step', 'render', '--service', 'local', '--maker-model', 'm'],
      signing.envVerify,
    );
    assert.equal(localRender.status, 0, localRender.stderr);
  } finally {
    tmp.cleanup();
  }
});

test('SC4 order add rejects --video-model differing from signed film.json.video with MODEL_NOT_APPROVED and never treats default H3 as approved', () => {
  const tmp = createTempEnv('vs-budget-sc4-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const runVs = signing.runVs;
    const fx = setupVideoReadyFilm(tmp.root, signing);

    // Sign budget WITHOUT approving any video model; film.json.video.approved_model is null while default_model is minimax-h3
    grantSignedBudget(fx.filmDir, signing, {
      gate: 'budget',
      images: 10,
      videos: 5,
      videoSec: 25,
      videoModel: null,
      words: '只批预算未定视频模型',
    });

    // Build compliant keyframe chain & QC
    fx.buildCompliantKeyframe();

    // Workshop default (minimax-h3) MUST NOT be treated as film approval -> exit 3 MODEL_NOT_APPROVED
    const defaultH3 = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'v-h3-default', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'minimax-h3', '--input', fx.kf4k, '--json'],
      signing.envVerify,
    );
    assert.equal(defaultH3.status, 3);
    assert.equal(JSON.parse(defaultH3.stdout).code, 'MODEL_NOT_APPROVED');

    // P0-1 regression: hand-editing film.json.video.approved_model WITHOUT a BUILD-signed video_model MUST STILL be rejected
    const handEdited = JSON.parse(readFileSync(fx.filmPath, 'utf8'));
    handEdited.video.approved_model = 'minimax-h3';
    writeFileSync(fx.filmPath, JSON.stringify(handEdited, null, 2), 'utf8');
    const unsignedFilmModel = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'v-h3-handedit', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'minimax-h3', '--input', fx.kf4k, '--json'],
      signing.envVerify,
    );
    assert.equal(unsignedFilmModel.status, 3);
    assert.equal(JSON.parse(unsignedFilmModel.stdout).code, 'MODEL_NOT_APPROVED');
    handEdited.video.approved_model = null;
    writeFileSync(fx.filmPath, JSON.stringify(handEdited, null, 2), 'utf8');

    // Now sign G1 approving seedance-2.5 (writes film.json.video.approved_model = "seedance-2.5")
    grantSignedBudget(fx.filmDir, signing, {
      gate: 'g1',
      images: 0,
      videos: 0,
      videoSec: 0,
      videoModel: 'seedance-2.5',
      words: '本片视频模型定 Seedance 2.5',
    });

    const updatedFilm = JSON.parse(readFileSync(fx.filmPath, 'utf8'));
    assert.equal(updatedFilm.video.approved_model, 'seedance-2.5');

    // Ordering minimax-h3 when film approved seedance-2.5 -> exit 3 MODEL_NOT_APPROVED
    const wrongModel = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'v-h3-wrong', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'minimax-h3', '--input', fx.kf4k, '--json'],
      signing.envVerify,
    );
    assert.equal(wrongModel.status, 3);
    assert.equal(JSON.parse(wrongModel.stdout).code, 'MODEL_NOT_APPROVED');

    // Tampering film.json.video.approved_model to minimax-h3 against signed G1 -> still MODEL_NOT_APPROVED
    updatedFilm.video.approved_model = 'minimax-h3';
    writeFileSync(fx.filmPath, JSON.stringify(updatedFilm, null, 2), 'utf8');
    const tamperedFilmModel = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'v-tampered-model', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'minimax-h3', '--input', fx.kf4k, '--json'],
      signing.envVerify,
    );
    assert.equal(tamperedFilmModel.status, 3);
    assert.equal(JSON.parse(tamperedFilmModel.stdout).code, 'MODEL_NOT_APPROVED');

    // Restore film.json.video.approved_model = seedance-2.5 and order seedance-2.5 -> exit 0
    updatedFilm.video.approved_model = 'seedance-2.5';
    writeFileSync(fx.filmPath, JSON.stringify(updatedFilm, null, 2), 'utf8');
    const okModel = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'v-seedance-ok', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'seedance-2.5', '--input', fx.kf4k],
      signing.envVerify,
    );
    assert.equal(okModel.status, 0, okModel.stderr);
  } finally {
    tmp.cleanup();
  }
});

test('Finding 1 regression: --step render only exempts genuine local free mode-C renders; paid/disguised render orders are gated & counted, while PR #301 render records stay zero-cost', () => {
  const tmp = createTempEnv('vs-render-exemption-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const runVs = signing.runVs;
    const fx = setupVideoReadyFilm(tmp.root, signing);

    // 1. Exact Repro 1: paid Mivo video order disguised as --step render on mode-A shot without budget -> exit 3 NO_BUDGET
    const rRepro1 = runVs(
      [
        'order', 'add', '--film', fx.filmDir,
        '--order', 'sneak-paid-1', '--shot', 'S06',
        '--step', 'render',
        '--service', 'mivo',
        '--capability', 'mivo.video.minimax-h3',
        '--route', 'mivo.video.minimax-h3',
        '--video-model', 'minimax-h3',
        '--duration', '5',
        '--maker-model', 'm',
        '--supersedes', 'orig-paid-1',
        '--json',
      ],
      signing.envVerify,
    );
    assert.equal(rRepro1.status, 3);
    assert.equal(JSON.parse(rRepro1.stdout).code, 'NO_BUDGET');

    // 2. Omitting --service (defaults to mivo) on mode-C shot S07 -> NOT exempt (exit 3 NO_BUDGET)
    const rDefaultSvc = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'rnd-default-svc', '--shot', 'S07', '--step', 'render', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(rDefaultSvc.status, 3);
    assert.equal(JSON.parse(rDefaultSvc.stdout).code, 'NO_BUDGET');

    // 3. Mode-A shot S06 with --service local -> NOT exempt (exit 3 NO_BUDGET)
    const rModeA = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'rnd-mode-a', '--shot', 'S06', '--step', 'render', '--service', 'local', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(rModeA.status, 3);
    assert.equal(JSON.parse(rModeA.stdout).code, 'NO_BUDGET');

    // 4. Mode-C shot S07 with --service local + paid capability/route -> NOT exempt
    const rPaidCap = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'rnd-paid-cap', '--shot', 'S07', '--step', 'render', '--service', 'local', '--capability', 'mivo.image.gen', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(rPaidCap.status, 3);
    assert.equal(JSON.parse(rPaidCap.stdout).code, 'NO_BUDGET');

    // 5. Mode-C shot S07 with --service local + --supersedes -> NOT exempt
    const rSup = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'rnd-sup', '--shot', 'S07', '--step', 'render', '--service', 'local', '--supersedes', 'orig-1', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(rSup.status, 3);
    assert.equal(JSON.parse(rSup.stdout).code, 'NO_BUDGET');

    // 6. Mode-C shot S07 with --service local + --video-model -> NOT exempt (video budget gate)
    const rVModelNoBudget = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'rnd-vmodel', '--shot', 'S07', '--step', 'render', '--service', 'local', '--video-model', 'minimax-h3', '--duration', '5', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(rVModelNoBudget.status, 3);
    assert.equal(JSON.parse(rVModelNoBudget.stdout).code, 'NO_BUDGET');

    // 7. Genuine local free mode-C render on S07 passes even with ZERO budget
    //    （下单要核对范围门：先签一个不带预算的关卡 0，让当前范围指纹被有效批准覆盖；预算仍是 0）
    grantSignedBudget(fx.filmDir, signing, { gate: 'g0', images: null, videos: null, videoSec: null, words: '批准范围' });
    const rLocalOk = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'rnd-local-ok', '--shot', 'S07', '--step', 'render', '--service', 'local', '--capability', 'local.threejs', '--route', 'local.threejs', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(rLocalOk.status, 0, rLocalOk.stdout || rLocalOk.stderr);

    // 8. Even WITH signed budget & approved video model, disguised paid --step render still hits MODEL_NOT_APPROVED / INVALID_RENDER_ORDER
    grantSignedBudget(fx.filmDir, signing, {
      gate: 'g1',
      images: 10,
      videos: 5,
      videoSec: 25,
      videoModel: 'seedance-2.5',
      words: '批准预算',
    });
    const rDisguisedWrongModel = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'rnd-wrong-m', '--shot', 'S06', '--step', 'render', '--service', 'mivo', '--video-model', 'minimax-h3', '--duration', '5', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(rDisguisedWrongModel.status, 3);
    assert.equal(JSON.parse(rDisguisedWrongModel.stdout).code, 'MODEL_NOT_APPROVED');

    const rDisguisedApprovedModel = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'rnd-approved-m', '--shot', 'S06', '--step', 'render', '--service', 'mivo', '--video-model', 'seedance-2.5', '--duration', '5', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(rDisguisedApprovedModel.status, 3);
    assert.equal(JSON.parse(rDisguisedApprovedModel.stdout).code, 'INVALID_RENDER_ORDER');

    // 9. PR #301 render record via appendOrderRecord (type: "render", source: "render", credits: 0) is NOT blocked and uses 0 budget
    appendOrderRecord(fx.filmDir, {
      type: 'render',
      source: 'render',
      shot: 'S07',
      version: 1,
      step: 'render',
      credits: 0,
      preview: false,
      files: [{ path: 'shots/S07/v1/render.mp4', sha256: '0'.repeat(64) }],
    });
    const balAfterRenderRec = computeBudgetBalance(fx.filmDir, { env: signing.envVerify, pubPath: signing.pubPath });
    assert.deepEqual(balAfterRenderRec.used, { images: 0, videos: 0, video_sec: 0 });

    // 10. Shared accounting: a paid render order record in orders.jsonl IS counted against budget using the exact same classifier
    appendOrderRecord(fx.filmDir, {
      type: 'order',
      order_id: 'legacy-paid-render-1',
      service: 'mivo',
      capability: 'mivo.video.minimax-h3',
      route_declared: 'mivo.video.minimax-h3',
      shot: 'S06',
      version: 1,
      step: 'render',
      video_model: 'minimax-h3',
      duration_sec: 5,
    });
    const balWithSneakRec = computeBudgetBalance(fx.filmDir, { env: signing.envVerify, pubPath: signing.pubPath });
    assert.deepEqual(balWithSneakRec.used, { images: 0, videos: 1, video_sec: 5 });
  } finally {
    tmp.cleanup();
  }
});

test('Finding 2 regression: full replica reconciliation blocks cross-gate & budget-gate rollback on deletion or 1-byte tamper', async () => {
  const tmp = createTempEnv('vs-replica-rollback-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const runVs = signing.runVs;
    const fx = setupVideoReadyFilm(tmp.root, signing);

    // 2A: G1 approves minimax-h3; G2 switches to seedance-2.5
    grantSignedBudget(fx.filmDir, signing, {
      gate: 'g1',
      images: 10,
      videos: 3,
      videoSec: 15,
      videoModel: 'minimax-h3',
      words: 'G1 sample H3',
    });
    fx.buildCompliantKeyframe();
    await new Promise((r) => setTimeout(r, 10));

    const g2 = grantSignedBudget(fx.filmDir, signing, {
      gate: 'g2',
      images: 0,
      videos: 10,
      videoSec: 50,
      videoModel: 'seedance-2.5',
      words: 'G2 switch to Seedance 2.5',
    });

    // Baseline: minimax-h3 rejected with MODEL_NOT_APPROVED
    const rBaseline = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'v-base', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'minimax-h3', '--input', fx.kf4k, '--json'],
      signing.envVerify,
    );
    assert.equal(rBaseline.status, 3);
    assert.equal(JSON.parse(rBaseline.stdout).code, 'MODEL_NOT_APPROVED');

    const switched = signing.runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'v-switched', '--shot', 'S06', '--step', 'video',
        '--maker-model', 'm', '--video-model', 'seedance-2.5', '--input', fx.kf4k, '--duration', '4', '--json'],
      signing.envVerify,
    );
    assert.equal(switched.status, 0, switched.stdout);

    // Attack 2A-1: Delete film/approvals/g2-v1.json + clear film.json.video.approved_model -> MUST reject (REPLICA_MISMATCH), NOT roll back to G1 minimax-h3
    const origG2Bytes = readFileSync(g2.signed.approval_path);
    rmSync(g2.signed.approval_path);
    const filmDoc = JSON.parse(readFileSync(fx.filmPath, 'utf8'));
    filmDoc.video.approved_model = null;
    writeFileSync(fx.filmPath, JSON.stringify(filmDoc, null, 2), 'utf8');

    const rAfterDelG2 = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'v-del-g2', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'minimax-h3', '--input', fx.kf4k, '--json'],
      signing.envVerify,
    );
    assert.equal(rAfterDelG2.status, 3);
    assert.equal(JSON.parse(rAfterDelG2.stdout).code, 'REPLICA_MISMATCH');

    // Attack 2A-2: Restore g2-v1.json with 1-byte tamper + set film.json.video.approved_model = minimax-h3 -> MUST STILL reject (REPLICA_MISMATCH)
    writeFileSync(g2.signed.approval_path, Buffer.concat([origG2Bytes, Buffer.from(' ')]));
    filmDoc.video.approved_model = 'minimax-h3';
    writeFileSync(fx.filmPath, JSON.stringify(filmDoc, null, 2), 'utf8');

    const rAfterTamperG2 = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'v-tamper-g2', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'minimax-h3', '--input', fx.kf4k, '--json'],
      signing.envVerify,
    );
    assert.equal(rAfterTamperG2.status, 3);
    assert.equal(JSON.parse(rAfterTamperG2.stdout).code, 'REPLICA_MISMATCH');

    // Restore intact g2-v1.json & film.json
    writeFileSync(g2.signed.approval_path, origG2Bytes);
    filmDoc.video.approved_model = 'seedance-2.5';
    writeFileSync(fx.filmPath, JSON.stringify(filmDoc, null, 2), 'utf8');

    // 2B: budget-gate anti-rollback (gate verify + order add)
    const tmpB = createTempEnv('vs-budget-rollback-');
    try {
      const signB = createTestSigningEnv(tmpB.root, tmpB.env);
      const fxB = setupVideoReadyFilm(tmpB.root, signB);

      grantSignedBudget(fxB.filmDir, signB, {
        gate: 'budget',
        images: 10,
        videos: 5,
        videoSec: 25,
        videoModel: 'minimax-h3',
        words: 'budget v1 H3',
      });
      fxB.buildCompliantKeyframe();
      await new Promise((r) => setTimeout(r, 10));

      // Sign budget-v2 as decision: change
      const req2 = JSON.parse(
        signB.runVs(['gate', 'request', '--film', fxB.filmDir, '--gate', 'budget', '--file', writeFixturePreview(fxB.filmDir), '--images', '10', '--json'], signB.envVerify).stdout,
      );
      const sign2 = JSON.parse(
        signB.runVs(['gate', 'sign', '--request', req2.request_path, '--decision', 'change', '--words', '驳回 budget v2', '--json'], signB.envSign).stdout,
      );

      // Before delete: gate verify budget -> exit 2 DECISION_NOT_PASS
      const vBefore = signB.runVs(['gate', 'verify', '--film', fxB.filmDir, '--gate', 'budget', '--json'], signB.envVerify);
      assert.equal(vBefore.status, 2);
      assert.equal(JSON.parse(vBefore.stdout).reason, 'DECISION_NOT_PASS');

      // After deleting budget-v2.json: gate verify budget MUST exit 2 REPLICA_MISMATCH (NOT roll back to v1!)
      const origB2Bytes = readFileSync(sign2.approval_path);
      rmSync(sign2.approval_path);
      const vAfter = signB.runVs(['gate', 'verify', '--film', fxB.filmDir, '--gate', 'budget', '--json'], signB.envVerify);
      assert.equal(vAfter.status, 2);
      assert.equal(JSON.parse(vAfter.stdout).code, 'NOT_APPROVED');
      assert.equal(JSON.parse(vAfter.stdout).reason, 'REPLICA_MISMATCH');

      // And order add MUST ALSO reject while budget-v2.json is missing from film
      const ordWhileB2Deleted = signB.runVs(
        ['order', 'add', '--film', fxB.filmDir, '--order', 'v-b2-del', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'minimax-h3', '--input', fxB.kf4k, '--json'],
        signB.envVerify,
      );
      assert.equal(ordWhileB2Deleted.status, 3);
      assert.equal(JSON.parse(ordWhileB2Deleted.stdout).code, 'REPLICA_MISMATCH');

      // Restore budget-v2.json, then sign budget-v3 switching video_model to seedance-2.5
      writeFileSync(sign2.approval_path, origB2Bytes);
      await new Promise((r) => setTimeout(r, 10));
      const b3 = grantSignedBudget(fxB.filmDir, signB, {
        gate: 'budget',
        images: 5,
        videos: 0,
        videoSec: 0,
        videoModel: 'seedance-2.5',
        words: 'budget v3 switch to seedance-2.5',
      });

      // Cumulative budget check while intact: budget-v1 (10) + budget-v3 (5) = 15 images, gate verify budget passes
      assert.equal(signB.runVs(['gate', 'verify', '--film', fxB.filmDir, '--gate', 'budget'], signB.envVerify).status, 0);
      const balIntact = computeBudgetBalance(fxB.filmDir, { env: signB.envVerify, pubPath: signB.pubPath });
      assert.equal(balIntact.approved.images, 15);

      const switched = signB.runVs(
        ['order', 'add', '--film', fxB.filmDir, '--order', 'v-switched', '--shot', 'S06', '--step', 'video',
          '--maker-model', 'm', '--video-model', 'seedance-2.5', '--input', fxB.kf4k, '--duration', '4', '--json'],
        signB.envVerify,
      );
      assert.equal(switched.status, 0, switched.stdout);

      // Delete budget-v3.json & reset film.json.video.approved_model = minimax-h3 -> MUST reject (REPLICA_MISMATCH)
      rmSync(b3.signed.approval_path);
      const docB = JSON.parse(readFileSync(fxB.filmPath, 'utf8'));
      docB.video.approved_model = 'minimax-h3';
      writeFileSync(fxB.filmPath, JSON.stringify(docB, null, 2), 'utf8');

      const ordAfterB3Del = signB.runVs(
        ['order', 'add', '--film', fxB.filmDir, '--order', 'v-b3-rb', '--shot', 'S06', '--step', 'video', '--maker-model', 'm', '--video-model', 'minimax-h3', '--input', fxB.kf4k, '--json'],
        signB.envVerify,
      );
      assert.equal(ordAfterB3Del.status, 3);
      assert.equal(JSON.parse(ordAfterB3Del.stdout).code, 'REPLICA_MISMATCH');
    } finally {
      tmpB.cleanup();
    }
  } finally {
    tmp.cleanup();
  }
});

test('#405 SC4 单镜头批准不会取代全片主模型或授权相邻镜头', () => {
  const verified = [
    { gate: 'g1', payload: { video_model: 'seedance-2.5', fallback_models: ['minimax-h3'] } },
    { gate: 'shotmodel', payload: { shot: 'S17', video_model: 'kling-3' } },
  ];
  assert.equal(extractSignedVideoModel(verified), 'seedance-2.5');
  assert.deepEqual([...extractSignedVideoModel(verified, 'S17').allowed], ['seedance-2.5', 'minimax-h3', 'kling-3']);
  assert.deepEqual([...extractSignedVideoModel(verified, 'S18').allowed], ['seedance-2.5', 'minimax-h3']);
});
