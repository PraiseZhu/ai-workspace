import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  computeGrainScore,
  computeGrainScoreFromGray,
  runProgramQc,
} from '../scripts/lib/qc-program.mjs';
import { createTempEnv } from './fixtures/helpers.mjs';
import { skipIfCiMissingFfmpeg, writeGrayPng } from './fixtures/qc/make-fixtures.mjs';

function makePrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function boxMuller(rand) {
  const u1 = Math.max(1e-12, rand());
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Legacy formula A from plan v1.1 (8-bit integer median of |a - mean_3x3(a)| on flat pixels).
 * Its value can only take integer multiples of 1/9 (e.g. 0, 1/9, 2/9, 4/9...).
 */
function legacyFormulaA(buf, width, height) {
  const n = width * height;
  const mean3 = new Float64Array(n);
  const residuals = new Float64Array(n);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const cy = Math.min(height - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx += 1) {
          const cx = Math.min(width - 1, Math.max(0, x + dx));
          sum += buf[cy * width + cx];
        }
      }
      const m = sum / 9;
      const idx = y * width + x;
      mean3[idx] = m;
      residuals[idx] = Math.abs(buf[idx] - m);
    }
  }
  const sorted = Float64Array.from(residuals).sort();
  return sorted[Math.floor(sorted.length / 2)];
}

test('SC5 pure-Node grain core: Gaussian noise and 8-bit 1/9-quantized separation without ffmpeg', () => {
  const w = 512;
  const h = 128;
  const clean = new Float64Array(w * h);
  const noisy = new Float64Array(w * h);
  const rand = makePrng(20261217);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const base = y < h * 0.6
        ? 120 + Math.round((x / w) * 30)
        : 90 + Math.round(40 * Math.sin(x * 0.15) * Math.cos(y * 0.15));
      const idx = y * w + x;
      clean[idx] = Math.max(0, Math.min(255, base));
      noisy[idx] = Math.max(0, Math.min(255, Math.round(base + boxMuller(rand) * 6.0)));
    }
  }
  const sClean = computeGrainScoreFromGray(clean, w, h);
  const sNoisy = computeGrainScoreFromGray(noisy, w, h);
  assert.ok(sNoisy.score > sClean.score + 1.0, `expected noisy (${sNoisy.score}) > clean (${sClean.score})`);

  const lightU8 = new Uint8Array(w * h);
  const heavierU8 = new Uint8Array(w * h);
  const randA = makePrng(1001);
  const randB = makePrng(2002);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = y * w + x;
      const base = y < h / 2 ? 128 : 128 + ((x + y) % 2 === 0 ? 40 : -40);
      const pA = randA();
      let dA = 0;
      if (y < h / 2) {
        if (pA < 0.28) dA = 1;
        else if (pA < 0.56) dA = -1;
      }
      lightU8[idx] = base + dA;
      const pB = randB();
      let dB = 0;
      if (y < h / 2) {
        if (pB < 0.25) dB = 1;
        else if (pB < 0.50) dB = -1;
        else if (pB < 0.53) dB = 2;
        else if (pB < 0.56) dB = -2;
      }
      heavierU8[idx] = base + dB;
    }
  }
  const legLight = legacyFormulaA(lightU8.subarray(0, w * (h / 2)), w, h / 2);
  const legHeavier = legacyFormulaA(heavierU8.subarray(0, w * (h / 2)), w, h / 2);
  assert.ok(Math.abs(legLight - legHeavier) < 1e-9);
  const mLight = computeGrainScoreFromGray(Float64Array.from(lightU8), w, h);
  const mHeavier = computeGrainScoreFromGray(Float64Array.from(heavierU8), w, h);
  assert.ok(mHeavier.score > mLight.score);
});

test('SC5 grain score: Gaussian noise raises score above clean original', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-grain-gauss-');
  try {
    // Use native 2048px width (same working scale as grain scoring) so pixel-level Gaussian noise
    // is measured directly without 4x Lanczos upscaling smoothing.
    const w = 2048;
    const h = 256;
    const clean = new Uint8Array(w * h);
    const noisy = new Uint8Array(w * h);
    const rand = makePrng(20261217);

    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        // Smooth sky-like gradient + a textured bottom region so flat/non-flat regions both exist
        const base = y < h * 0.6
          ? 120 + Math.round((x / w) * 30)
          : 90 + Math.round(40 * Math.sin(x * 0.15) * Math.cos(y * 0.15));
        const idx = y * w + x;
        clean[idx] = Math.max(0, Math.min(255, base));
        const g = Math.round(base + boxMuller(rand) * 6.0);
        noisy[idx] = Math.max(0, Math.min(255, g));
      }
    }

    const cleanPng = writeGrayPng(join(tmp.root, 'clean.png'), w, h, clean);
    const noisyPng = writeGrayPng(join(tmp.root, 'noisy.png'), w, h, noisy);

    const sClean = computeGrainScore(cleanPng);
    const sNoisy = computeGrainScore(noisyPng);

    assert.ok(
      sNoisy.score > sClean.score,
      `expected noisy (${sNoisy.score}) > clean (${sClean.score})`,
    );
    assert.ok(sNoisy.score - sClean.score > 1.0, `expected clear separation, got clean=${sClean.score}, noisy=${sNoisy.score}`);

    // Verify qc-program --image reports grain score and marks uncalibrated when no threshold is calibrated
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };
    const { report } = runProgramQc({ imagePath: noisyPng, env });
    assert.equal(report.checks.grain.score, sNoisy.score);
    assert.equal(report.checks.grain.uncalibrated, true);
    assert.equal(report.checks.grain.auto_pass, false);
    assert.equal(report.auto_pass, false);
  } finally {
    tmp.cleanup();
  }
});

test('SC5 grain score separates two images that tie on 8-bit 1/9-quantized median steps', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-grain-quant-');
  try {
    // Use native 2048x256 so no resize changes the 8-bit pixel grid when checking legacy formula A
    const w = 2048;
    const h = 256;
    const imgLight = new Uint8Array(w * h);
    const imgHeavier = new Uint8Array(w * h);
    const randA = makePrng(1001);
    const randB = makePrng(2002);

    // Construct two images with subtle 8-bit pixel perturbations where both tie on the exact
    // same 5/9 quantization step under legacy formula A, while imgHeavier has higher noise tail.
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = y * w + x;
        // High-contrast lower band so top half is clearly the flat 25% zone
        const base = y < 128 ? 128 : 128 + ((x + y) % 2 === 0 ? 40 : -40);
        const pA = randA();
        let dA = 0;
        if (y < 128) {
          if (pA < 0.28) dA = 1;
          else if (pA < 0.56) dA = -1;
        }
        imgLight[idx] = base + dA;

        const pB = randB();
        let dB = 0;
        if (y < 128) {
          if (pB < 0.25) dB = 1;
          else if (pB < 0.50) dB = -1;
          else if (pB < 0.53) dB = 2;
          else if (pB < 0.56) dB = -2;
        }
        imgHeavier[idx] = base + dB;
      }
    }

    // Confirm both images land on the exact same 1/9-quantized step under legacy formula A
    const legLight = legacyFormulaA(imgLight.subarray(0, w * 128), w, 128);
    const legHeavier = legacyFormulaA(imgHeavier.subarray(0, w * 128), w, 128);
    assert.ok(
      Math.abs(legLight * 9 - Math.round(legLight * 9)) < 1e-9,
      `legacy score should be multiple of 1/9, got ${legLight}`,
    );
    assert.ok(
      Math.abs(legLight - legHeavier) < 1e-9,
      `expected legacy formula A tie on 1/9 step, got light=${legLight}, heavier=${legHeavier}`,
    );

    const pngLight = writeGrayPng(join(tmp.root, 'quant-light.png'), w, h, imgLight);
    const pngHeavier = writeGrayPng(join(tmp.root, 'quant-heavier.png'), w, h, imgHeavier);

    const scoreLight = computeGrainScore(pngLight);
    const scoreHeavier = computeGrainScore(pngHeavier);

    assert.ok(
      scoreHeavier.score > scoreLight.score,
      `expected Method D to separate quantized tie: heavier (${scoreHeavier.score}) > light (${scoreLight.score})`,
    );
  } finally {
    tmp.cleanup();
  }
});
