import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { runProgramQc, ssimGray } from '../scripts/lib/qc-program.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { setupVisionEnv, readJson } from './fixtures/vision/make-vision.mjs';
import { makeEndpointClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';

test('灰度结构相似度包含边缘窗口，拒绝不同尺寸', () => {
  const a = { width: 9, height: 1, pixels: new Uint8Array(9) };
  assert.equal(ssimGray(a, a), 1);
  assert.ok(ssimGray(a, { ...a, pixels: [...a.pixels.slice(1), 255] }) < 0.9);
  assert.throws(() => ssimGray(a, { ...a, width: 1 }), RangeError);
});

test('片头和片尾各自挑帧，线外和缺尾图都不参与放行', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const path = join(e.filmDir, 'shots.json');
  const shots = readJson(path);
  const shot = shots.shots[0];
  const clip = makeEndpointClip(e.filmDir);
  const delayed = makeEndpointClip(e.filmDir, 3);
  shot.targets.hero_image = basename(clip.reference);
  shot.targets.last_image = basename(clip.last);
  function run(input = clip, measureEndpoints = true) {
    writeFileSync(path, JSON.stringify(shots));
    const { output_path } = runProgramQc({ filmDir: e.filmDir, shotId: 'S06', env: e.env,
      attempt: 1, videoPath: input.videoPath, measureEndpoints });
    return readJson(output_path);
  }
  const { first, last } = run().endpoints;
  assert.equal(first.best_frame, 0);
  assert.ok(first.ssim >= 0.9 && first.within);
  assert.equal(first.sha256, sha256File(clip.reference));
  assert.equal(last.sha256, sha256File(clip.last));
  assert.equal(last.from_end, 2);
  assert.equal(last.within, true);
  const late = run(delayed).endpoints.first;
  assert.equal(late.best_frame, 3);
  assert.equal(late.within, false);
  shot.frames = 'first';
  assert.equal(run().endpoints.last.status, 'no_reference');
  shot.frames = 'first_last';
  delete shot.targets.last_image;
  shot.targets.hero_image = basename(clip.last);
  const measured = run();
  assert.equal(measured.endpoints.last.status, 'no_reference');
  assert.ok(measured.endpoints.first.ssim < 0.8);
  assert.equal(measured.endpoints.first.within, false);
  const baseline = run(clip, false);
  assert.equal(baseline.endpoints, undefined);
  for (const field of ['pass','auto_pass','calibration','uncalibrated_items','checks','vision_questions']) {
    assert.deepEqual(measured[field], baseline[field], field);
  }
});
