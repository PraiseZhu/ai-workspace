import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '../scripts/lib/film.mjs';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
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
    const cRes = runVs(['contract', '--film', filmDir, '--shot', 'S06', '--json'], signing.envVerify);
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

  return { filmDir, filmPath, kfGen, kfPolish, kf4k, writePassingQc, approvedModel };
}

test('SC3 order add rejects all 5 paid order kinds with NO_BUDGET when unapproved, deducts counts & seconds, and rejects when exhausted', () => {
  const tmp = createTempEnv('vs-budget-sc3-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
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

    // Local free render step (mode C) is NOT blocked by Mivo paid budget exhaustion
    const localRender = runVs(
      ['order', 'add', '--film', fx.filmDir, '--order', 'rnd-1', '--shot', 'S07', '--step', 'render', '--maker-model', 'm'],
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
    assert.equal(
      runVs(['order', 'add', '--film', fx.filmDir, '--order', 'g1', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm'], signing.envVerify).status,
      0,
    );
    assert.equal(
      runVs(['order', 'collect', '--film', fx.filmDir, '--order', 'g1', '--files', fx.kfGen], signing.envVerify).status,
      0,
    );
    assert.equal(
      runVs(['order', 'add', '--film', fx.filmDir, '--order', 'p1', '--shot', 'S06', '--step', 'polish_sunburst', '--maker-model', 'm', '--input', fx.kfGen], signing.envVerify).status,
      0,
    );
    assert.equal(
      runVs(['order', 'collect', '--film', fx.filmDir, '--order', 'p1', '--files', fx.kfPolish], signing.envVerify).status,
      0,
    );
    assert.equal(
      runVs(['order', 'add', '--film', fx.filmDir, '--order', 'u1', '--shot', 'S06', '--step', 'upscale_4k', '--maker-model', 'm', '--input', fx.kfPolish], signing.envVerify).status,
      0,
    );
    assert.equal(
      runVs(['order', 'collect', '--film', fx.filmDir, '--order', 'u1', '--files', fx.kf4k], signing.envVerify).status,
      0,
    );
    fx.writePassingQc();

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
