import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  classifySilenceOnset,
  decodeFramesRgb,
  detectAudioOnset,
  runFfmpegCommand,
} from '../scripts/lib/frames.mjs';
import {
  analyzeDecodedFrames,
  isItemUncalibrated,
  loadThresholds,
  runProgramQc,
} from '../scripts/lib/qc-program.mjs';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';
import {
  generateOnTwosClip,
  generateSmoothClip,
  generateUnevenTimestampsClip,
  skipIfCiMissingFfmpeg,
  writeGrayPng,
} from './fixtures/qc/make-fixtures.mjs';

function makeSyntheticRgbFrames({
  frames = 120,
  width = 160,
  height = 90,
  fps = 24,
  onTwos = false,
  flashFrame = null,
  replaceFrame = null,
  spikeFrame = null,
  shortEvents = [],
} = {}) {
  const pixelsPerFrame = width * height;
  const frameBytes = pixelsPerFrame * 3;
  const buffer = new Uint8Array(frames * frameBytes);
  const bg = [64, 68, 72];
  const fg = [232, 236, 240];

  for (let t = 0; t < frames; t += 1) {
    const base = t * frameBytes;
    if (flashFrame === t) {
      buffer.fill(250, base, base + frameBytes);
      continue;
    }
    for (let i = 0; i < frameBytes; i += 3) {
      buffer[base + i] = bg[0];
      buffer[base + i + 1] = bg[1];
      buffer[base + i + 2] = bg[2];
    }

    let x;
    let y = 30;
    if (onTwos) {
      x = spikeFrame === t ? 120 : 5 + 2 * Math.floor(t / 2);
      if (spikeFrame === t) y = 55;
    } else {
      const idx = replaceFrame && replaceFrame.at === t ? replaceFrame.withFrame : t;
      x = 5 + idx;
    }

    for (let dy = 0; dy < 30; dy += 1) {
      const py = y + dy;
      if (py < 0 || py >= height) continue;
      for (let dx = 0; dx < 30; dx += 1) {
        const px = x + dx;
        if (px < 0 || px >= width) continue;
        const off = base + (py * width + px) * 3;
        buffer[off] = fg[0];
        buffer[off + 1] = fg[1];
        buffer[off + 2] = fg[2];
      }
    }

    for (const ev of shortEvents) {
      if (t >= ev.start && t <= ev.end) {
        for (let py = ev.y; py < ev.y + ev.h && py < height; py += 1) {
          for (let px = ev.x; px < ev.x + ev.w && px < width; px += 1) {
            const off = base + (py * width + px) * 3;
            buffer[off] = 250;
            buffer[off + 1] = 24;
            buffer[off + 2] = 24;
          }
        }
      }
    }
  }

  return { width, height, frameCount: frames, pixelsPerFrame, frameBytes, buffer, fps };
}

test('pure-Node qc-program core: flash, jump, on-2s hold/spike, expected_events, thresholds fallback, and RAW_CLIP_ONLY without ffmpeg', () => {
  const tmp = createTempEnv('vs-qc-pure-');
  try {
    const envNoLib = {
      ...tmp.env,
      VIDEO_STUDIO_LIB_DIR: '',
      AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'no-such-local.json'),
    };
    const loaded = loadThresholds({ env: envNoLib });
    assert.equal(loaded.source, 'default');
    assert.equal(loaded.default_fallback, true);
    assert.equal(isItemUncalibrated(loaded.thresholds, loaded.source, 'flash'), true);
    assert.equal(isItemUncalibrated(loaded.thresholds, loaded.source, 'grain'), true);

    const thr = loaded.thresholds;

    // Clean smooth motion -> 0 defects
    const clean = analyzeDecodedFrames(makeSyntheticRgbFrames(), { thresholds: thr });
    assert.equal(clean.flashFindings.length, 0);
    assert.equal(clean.jumpFindings.length, 0);
    assert.equal(clean.spikeFindings.length, 0);
    assert.equal(clean.cutFindings.length, 0);
    assert.equal(clean.eventFindings.length, 0);

    // Flash at frame 101
    const flash = analyzeDecodedFrames(makeSyntheticRgbFrames({ flashFrame: 101 }), { thresholds: thr });
    assert.ok(flash.flashFindings.some((f) => f.frame === 101));

    // Frame 48 replaced by frame 40 -> jump@48
    const jump = analyzeDecodedFrames(
      makeSyntheticRgbFrames({ replaceFrame: { at: 48, withFrame: 40 } }),
      { thresholds: thr },
    );
    assert.ok(jump.jumpFindings.some((f) => f.frame === 48 && f.back_k === 8));
    assert.equal(jump.spikeFindings.length, 0);

    // On-2s holds -> 0 spikes clean, 1 spike@50 when mutated
    const twosClean = analyzeDecodedFrames(makeSyntheticRgbFrames({ onTwos: true }), { thresholds: thr });
    assert.equal(twosClean.holdSummary.is_on_twos, true);
    assert.equal(twosClean.spikeFindings.length, 0);
    const twosMut = analyzeDecodedFrames(makeSyntheticRgbFrames({ onTwos: true, spikeFrame: 50 }), {
      thresholds: thr,
    });
    assert.equal(twosMut.spikeFindings.length, 1);
    assert.equal(twosMut.spikeFindings[0].frame, 50);

    // expected_events filtering
    const evRes = analyzeDecodedFrames(
      makeSyntheticRgbFrames({
        shortEvents: [
          { start: 42, end: 44, x: 10, y: 5, w: 35, h: 18 },
          { start: 76, end: 78, x: 110, y: 60, w: 35, h: 18 },
        ],
      }),
      {
        thresholds: thr,
        expectedEvents: [{ start_frame: 42, end_frame: 45, label: 'headlight_flash' }],
      },
    );
    assert.equal(evRes.expectedEventFindings.length, 1);
    assert.equal(evRes.eventFindings.length, 1);
    assert.equal(evRes.eventFindings[0].frames[0], 76);

    // RAW_CLIP_ONLY guard without invoking ffmpeg
    const rMaster = runVs(
      ['qc-program', '--video', join(tmp.root, 'master.mov'), '--role', 'master', '--json'],
      envNoLib,
    );
    assert.equal(rMaster.status, 3);
    assert.equal(JSON.parse(rMaster.stdout).code, 'RAW_CLIP_ONLY');

    // Malformed data/thresholds.json throws
    const badLib = join(tmp.root, 'bad-lib');
    mkdirSync(join(badLib, 'data'), { recursive: true });
    writeFileSync(join(badLib, 'data', 'thresholds.json'), '{ broken json');
    assert.throws(
      () => loadThresholds({ env: { ...tmp.env, VIDEO_STUDIO_LIB_DIR: badLib } }),
      (err) => err?.ruleCode === 'INVALID_JSON',
    );

    // P1-1 regression: malformed local-values.json must throw INVALID_LOCAL_CONFIG instead of silently falling back
    const brokenLocal = join(tmp.root, 'broken-local.json');
    writeFileSync(brokenLocal, '{ broken json');
    assert.throws(
      () =>
        loadThresholds({
          env: { ...tmp.env, VIDEO_STUDIO_LIB_DIR: '', AI_WORKSPACE_LOCAL_VALUES: brokenLocal },
        }),
      (err) => err?.ruleCode === 'INVALID_LOCAL_CONFIG',
    );

    // P1-2 & P2-3 regressions: calibrating grain with { threshold, calibrated: true } clears uncalibrated,
    // and edge inherits event.calibrated when top-level calibrated is false.
    const partialLib = join(tmp.root, 'partial-lib');
    mkdirSync(join(partialLib, 'data'), { recursive: true });
    writeFileSync(
      join(partialLib, 'data', 'thresholds.json'),
      JSON.stringify({
        calibrated: false,
        event: { calibrated: true },
        grain: { threshold: 3.5, calibrated: true },
      }),
    );
    const partialLoaded = loadThresholds({ env: { ...tmp.env, VIDEO_STUDIO_LIB_DIR: partialLib } });
    assert.equal(isItemUncalibrated(partialLoaded.thresholds, partialLoaded.source, 'grain'), false);
    assert.equal(isItemUncalibrated(partialLoaded.thresholds, partialLoaded.source, 'edge'), false);
    assert.equal(isItemUncalibrated(partialLoaded.thresholds, partialLoaded.source, 'flash'), true);

    // P1-3 regression: thresholds.spike.ratio takes effect independently of thresholds.jump.ratio
    const customSpikeFrames = makeSyntheticRgbFrames({ onTwos: true });
    // Perturb frame 50 with zero-mean luma change so d1[50] ≈ 4.0 (~2.9x med): caught by spike.ratio=2.0, ignored by jump.ratio=9.0
    const fb = customSpikeFrames.frameBytes;
    const f50Base = 50 * fb;
    const f49Base = 49 * fb;
    customSpikeFrames.buffer.set(customSpikeFrames.buffer.subarray(f49Base, f49Base + fb), f50Base);
    for (let i = 0; i < Math.floor(fb * 0.24); i += 6) {
      customSpikeFrames.buffer[f50Base + i] = Math.min(255, customSpikeFrames.buffer[f50Base + i] + 50);
      customSpikeFrames.buffer[f50Base + i + 3] = Math.max(0, customSpikeFrames.buffer[f50Base + i + 3] - 50);
    }
    const tightSpikeThr = {
      ...thr,
      spike: { ratio: 2.0, floor: 0.5, win: 24, calibrated: true },
      jump: { ...thr.jump, ratio: 9.0, floor: 5.0 },
    };
    const tightRes = analyzeDecodedFrames(customSpikeFrames, { thresholds: tightSpikeThr });
    assert.ok(
      tightRes.spikeFindings.some((s) => s.frame === 50),
      `expected custom thresholds.spike to flag frame 50, got ${JSON.stringify(tightRes.spikeFindings)}`,
    );
    // Under default spike.ratio=6.0, this 2.9x perturbation is NOT flagged
    const defaultRes = analyzeDecodedFrames(customSpikeFrames, { thresholds: thr });
    assert.equal(defaultRes.spikeFindings.length, 0);

    // P2-1 regression: missing flag values on CLI must exit 1 (MISSING_FLAG_VALUE), not silently ignore
    const rMissingVal = runVs(
      ['qc-program', '--video', join(tmp.root, 'a.mp4'), '--expected-frames', '--json'],
      envNoLib,
    );
    assert.equal(rMissingVal.status, 1);
    assert.equal(JSON.parse(rMissingVal.stdout).code, 'MISSING_FLAG_VALUE');

    const rMissingEv = runVs(
      ['qc-program', '--video', join(tmp.root, 'a.mp4'), '--expected-events', '--json'],
      envNoLib,
    );
    assert.equal(rMissingEv.status, 1);
    assert.equal(JSON.parse(rMissingEv.stdout).code, 'MISSING_FLAG_VALUE');
  } finally {
    tmp.cleanup();
  }
});

test('SC1 synthetic 120f/24fps fixtures: flash@101, jump/spike@48, av offset 12f(±1), and clean clip 0 defects', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-qc-sc1-');
  try {
    const cleanPath = generateSmoothClip(join(tmp.root, 'clean.mp4'));
    const flashPath = generateSmoothClip(join(tmp.root, 'flash101.mp4'), { flashFrame: 101 });
    const jumpPath = generateSmoothClip(join(tmp.root, 'jump48.mp4'), {
      replaceFrame: { at: 48, withFrame: 40 },
    });
    const avPath = generateSmoothClip(join(tmp.root, 'av-delay.mp4'), { audioDelaySec: 0.5 });

    // Clean clip -> exit 0, 0 defects
    const rClean = runVs(
      ['qc-program', '--video', cleanPath, '--expected-frames', '120', '--json'],
      { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') },
    );
    assert.equal(rClean.status, 0, rClean.stderr || rClean.stdout);
    const dClean = JSON.parse(rClean.stdout);
    assert.equal(dClean.pass, true);
    assert.equal(dClean.defects.length, 0, `expected 0 defects, got: ${JSON.stringify(dClean.defects)}`);
    assert.equal(dClean.suspicious_frames.length, 0);

    // Flash at frame 101 -> exit 2, flash at frame 101
    const rFlash = runVs(
      ['qc-program', '--video', flashPath, '--json'],
      { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') },
    );
    assert.equal(rFlash.status, 2, rFlash.stderr);
    const dFlash = JSON.parse(rFlash.stdout);
    assert.equal(dFlash.pass, false);
    assert.ok(
      dFlash.checks.flash.findings.some((f) => f.type === 'flash' && f.frame === 101),
      `expected flash@101, got: ${JSON.stringify(dFlash.checks.flash.findings)}`,
    );
    assert.ok(dFlash.suspicious_frames.includes(101));

    // Frame 48 replaced by frame 40 -> exit 2, spike or jump at frame 48
    const rJump = runVs(
      ['qc-program', '--video', jumpPath, '--json'],
      { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') },
    );
    assert.equal(rJump.status, 2, rJump.stderr);
    const dJump = JSON.parse(rJump.stdout);
    const frame48 = dJump.defects.filter(
      (f) => (f.type === 'jump' || f.type === 'spike') && f.frame === 48,
    );
    assert.equal(
      frame48.length,
      1,
      `expected jump/spike@48, got defects=${JSON.stringify(dJump.defects)}`,
    );
    assert.ok(dJump.suspicious_frames.includes(48));

    // Audio delayed by 0.5s -> exit 2, av defect with offset ~12 frames (±1)
    const rAv = runVs(
      ['qc-program', '--video', avPath, '--json'],
      { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') },
    );
    assert.equal(rAv.status, 2, rAv.stderr);
    const dAv = JSON.parse(rAv.stdout);
    assert.equal(dAv.checks.av.pass, false);
    assert.equal(dAv.checks.av.findings.length, 1);
    const offsetFrames = dAv.checks.av.findings[0].offset_frames;
    assert.ok(
      Math.abs(offsetFrames - 12) <= 1,
      `expected av offset ~12 frames (±1), got ${offsetFrames}`,
    );
  } finally {
    tmp.cleanup();
  }
});

test('SC2 animation on 2s (一拍二): 0 spikes on normal holds, 1 spike on single-frame mutation', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-qc-sc2-');
  try {
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };
    const normalTwos = generateOnTwosClip(join(tmp.root, 'twos-clean.mp4'));
    const spikedTwos = generateOnTwosClip(join(tmp.root, 'twos-spike50.mp4'), { spikeFrame: 50 });

    const { report: cleanRep } = runProgramQc({ videoPath: normalTwos, env });
    assert.equal(cleanRep.checks.hold.is_on_twos, true);
    assert.equal(
      cleanRep.checks.spike.count,
      0,
      `expected 0 spikes on clean on-2s, got ${JSON.stringify(cleanRep.checks.spike.findings)}`,
    );
    assert.equal(cleanRep.checks.jump.count, 0);
    assert.equal(cleanRep.checks.cut.count, 0);

    const { report: spikedRep } = runProgramQc({ videoPath: spikedTwos, env });
    assert.equal(
      spikedRep.checks.spike.count,
      1,
      `expected 1 spike on mutated on-2s, got spikes=${JSON.stringify(spikedRep.checks.spike.findings)} cuts=${JSON.stringify(spikedRep.checks.cut.findings)} jumps=${JSON.stringify(spikedRep.checks.jump.findings)}`,
    );
    assert.equal(spikedRep.checks.spike.findings[0].frame, 50);
  } finally {
    tmp.cleanup();
  }
});

test('SC3 uneven timestamps (360 raw frames) decode to exactly 360 frames with -fps_mode passthrough', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-qc-sc3-');
  try {
    const vfrPath = generateUnevenTimestampsClip(join(tmp.root, 'vfr-360.mp4'), { frames: 360 });
    const decoded = decodeFramesRgb(vfrPath, { width: 160 });
    assert.equal(decoded.frameCount, 360, `expected 360 decoded frames, got ${decoded.frameCount}`);
    assert.equal(decoded.timestamps_sec.length, 360);
    // Confirm timestamps are genuinely uneven (alternating ~0.036s and ~0.048s steps)
    const dt0 = decoded.timestamps_sec[1] - decoded.timestamps_sec[0];
    const dt1 = decoded.timestamps_sec[2] - decoded.timestamps_sec[1];
    assert.ok(Math.abs(dt1 - dt0) > 0.005, `expected uneven frame intervals, got dt0=${dt0}, dt1=${dt1}`);
  } finally {
    tmp.cleanup();
  }
});

test('SC4 expected_events inside contract range are marked expected (not suspicious); events outside are flagged', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-qc-sc4-');
  try {
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

    // S07 in film-sample/shots.json has expected_events: [16..25] and [42..45].
    // Inject one short event inside [42..45] (frames 42..44) and one outside (frames 76..78).
    const shotVideo = generateSmoothClip(join(filmDir, 'shots', 'S07', 'clip.mp4'), {
      audioFreqHz: null,
      shortEvents: [
        { start: 42, end: 44, color: '#ff2020', x: 20, y: 10, w: 70, h: 36 },
        { start: 76, end: 78, color: '#ff2020', x: 220, y: 120, w: 70, h: 36 },
      ],
    });

    const { report, output_path: outPath } = runProgramQc({
      filmDir,
      shotId: 'S07',
      videoPath: shotVideo,
      env,
    });

    assert.ok(outPath && existsSync(outPath), 'program.json should be written under qc/S07/v1/');
    assert.ok(
      report.checks.event.expected.some((ev) => ev.frames[0] >= 42 && ev.frames[1] <= 45),
      `expected event in [42..45] to be marked expected, got: ${JSON.stringify(report.checks.event)}`,
    );
    for (let fr = 42; fr <= 45; fr += 1) {
      assert.equal(
        report.suspicious_frames.includes(fr),
        false,
        `expected frame ${fr} not to be suspicious, got suspicious=${JSON.stringify(report.suspicious_frames)}`,
      );
    }

    assert.ok(
      report.checks.event.findings.some((ev) => ev.type === 'event' && ev.frames[0] >= 75 && ev.frames[1] <= 79),
      `expected out-of-range event near 76..78 to be flagged, got: ${JSON.stringify(report.checks.event.findings)}`,
    );
    assert.ok(report.suspicious_frames.includes(76));
  } finally {
    tmp.cleanup();
  }
});

test('SC7 missing library thresholds or unconfigured library falls back to thresholds.default.json and blocks auto_pass', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-qc-sc7-');
  try {
    const cleanPath = generateSmoothClip(join(tmp.root, 'clean.mp4'));

    // Case 1: Library dir not configured at all
    const envNoLib = {
      ...tmp.env,
      VIDEO_STUDIO_LIB_DIR: '',
      AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'no-such-local-values.json'),
    };
    const r1 = runProgramQc({ videoPath: cleanPath, env: envNoLib }).report;
    assert.equal(r1.threshold_source, 'default');
    assert.equal(r1.calibration, 'uncalibrated');
    assert.equal(r1.uncalibrated, true);
    assert.equal(r1.auto_pass, false);
    assert.equal(r1.checks.flash.uncalibrated, true);
    assert.equal(r1.checks.flash.auto_pass, false);
    assert.equal(r1.checks.grain.status, 'not_run');
    assert.equal(r1.checks.grain.applicable, false);
    assert.equal(r1.checks.grain.calibration, 'not_applicable');
    assert.equal(r1.checks.grain.uncalibrated, false);
    assert.equal(r1.checks.grain.auto_pass, null);

    // Case 2: Library dir configured, but data/thresholds.json does not exist
    const emptyLib = join(tmp.root, 'empty-lib');
    mkdirSync(emptyLib, { recursive: true });
    const envEmptyLib = { ...tmp.env, VIDEO_STUDIO_LIB_DIR: emptyLib };
    const r2 = runProgramQc({ videoPath: cleanPath, env: envEmptyLib }).report;
    assert.equal(r2.threshold_source, 'default');
    assert.equal(r2.calibration, 'uncalibrated');
    assert.equal(r2.auto_pass, false);

    // Case 3: Library data/thresholds.json exists with calibrated motion checks ->
    // on video-only runs grain is marked not_run/not_applicable so top-level and sub-checks agree.
    const calLib = join(tmp.root, 'cal-lib');
    mkdirSync(join(calLib, 'data'), { recursive: true });
    writeFileSync(
      join(calLib, 'data', 'thresholds.json'),
      JSON.stringify(
        {
          calibration: 'calibrated',
          calibrated: true,
          flash: { calibrated: true },
          spike: { calibrated: true },
          jump: { calibrated: true },
          cut: { calibrated: true },
          hold: { calibrated: true },
          event: { calibrated: true },
          av: { calibrated: true },
          ref_stats: { calibrated: true },
          spec: { calibrated: true },
          grain: { threshold: null, calibrated: false, calibration: 'uncalibrated' },
        },
        null,
        2,
      ),
    );
    const envCalLib = { ...tmp.env, VIDEO_STUDIO_LIB_DIR: calLib };
    const r3 = runProgramQc({ videoPath: cleanPath, env: envCalLib }).report;
    assert.equal(r3.threshold_source, 'library');
    assert.equal(r3.calibration, 'calibrated');
    assert.equal(r3.uncalibrated, false);
    assert.deepEqual(r3.uncalibrated_items, []);
    assert.equal(r3.checks.flash.uncalibrated, false);
    assert.equal(r3.checks.flash.auto_pass, true);
    assert.equal(r3.checks.grain.status, 'not_run');
    assert.equal(r3.checks.grain.applicable, false);
    assert.equal(r3.checks.grain.calibration, 'not_applicable');
    assert.equal(r3.checks.grain.uncalibrated, false);
    assert.equal(r3.checks.grain.auto_pass, null);
    assert.equal(r3.auto_pass, true);

    // Rule 6: master / screenrec rejected with exit 3 RAW_CLIP_ONLY
    const rMaster = runVs(
      ['qc-program', '--video', cleanPath, '--role', 'master', '--json'],
      envNoLib,
    );
    assert.equal(rMaster.status, 3);
    const dMaster = JSON.parse(rMaster.stdout);
    assert.equal(dMaster.code, 'RAW_CLIP_ONLY');

    // Verify program.json persistence when --out is given
    const outJson = join(tmp.root, 'out', 'program.json');
    const rOut = runVs(['qc-program', '--video', cleanPath, '--out', outJson, '--json'], envNoLib);
    assert.equal(rOut.status, 0);
    const persisted = JSON.parse(readFileSync(outJson, 'utf8'));
    assert.equal(persisted.calibration, 'uncalibrated');
    assert.equal(persisted.auto_pass, false);

    // Malformed data/thresholds.json must throw instead of silently falling back
    const badLib = join(tmp.root, 'bad-lib');
    mkdirSync(join(badLib, 'data'), { recursive: true });
    writeFileSync(join(badLib, 'data', 'thresholds.json'), '{ broken json');
    assert.throws(
      () => runProgramQc({ videoPath: cleanPath, env: { ...tmp.env, VIDEO_STUDIO_LIB_DIR: badLib } }),
      (err) => err?.ruleCode === 'INVALID_JSON' && err?.exitCode !== 0,
    );
  } finally {
    tmp.cleanup();
  }
});

test('cut, edit_cut, edge events, and ref_stats vision question behavior', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-qc-extra-');
  try {
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };

    // Edge event in first 6 frames -> classified as edge, not defect/suspicious
    const edgeClip = generateSmoothClip(join(tmp.root, 'edge.mp4'), {
      audioFreqHz: null,
      shortEvents: [{ start: 1, end: 3, color: '#ff2020', x: 20, y: 10, w: 80, h: 40 }],
    });
    const edgeRep = runProgramQc({ videoPath: edgeClip, env }).report;
    assert.equal(edgeRep.checks.event.count, 0, `edge event should not be flagged as event: ${JSON.stringify(edgeRep.checks.event)}`);
    assert.ok(edgeRep.checks.edge.count >= 1, 'expected edge finding near frame 1..3');
    assert.equal(edgeRep.suspicious_frames.includes(2), false);

    // Multi-frame hard cut at frame 60 (sustained background flip from dark to bright)
    const cutClip = generateSmoothClip(join(tmp.root, 'cut60.mp4'), {
      audioFreqHz: null,
      shortEvents: [{ start: 60, end: 119, color: '#d8e0c0', x: 0, y: 0, w: 320, h: 180 }],
    });
    const cutRep = runProgramQc({ videoPath: cutClip, env }).report;
    assert.ok(
      cutRep.checks.cut.findings.some((c) => c.type === 'cut' && c.frame === 60),
      `expected cut@60, got ${JSON.stringify(cutRep.checks.cut.findings)}`,
    );
    assert.ok(cutRep.suspicious_frames.includes(60));

    // Same clip with --cuts 60 -> classified as edit_cut, not defect
    const editCutRep = runProgramQc({ videoPath: cutClip, knownCuts: [60], env }).report;
    assert.equal(editCutRep.checks.cut.count, 0);
    assert.ok(editCutRep.checks.cut.edit_cuts.some((c) => c.type === 'edit_cut' && c.frame === 60));

    // ref_stats: out-of-tolerance target luma/warmth adds vision question without failing program check
    const filmDir = join(tmp.root, 'film-ref');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    // S06 target avg_luma=142.0, warmth_rb=1.09; clean clip has avg_luma ~83 (diff > 15%)
    const shotClip = generateSmoothClip(join(filmDir, 'shots', 'S06', 'clip.mp4'), { audioFreqHz: null });
    const refRep = runProgramQc({ filmDir, shotId: 'S06', videoPath: shotClip, env }).report;
    assert.equal(refRep.pass, true);
    assert.equal(refRep.checks.ref_stats.pass, true);
    assert.equal(refRep.checks.ref_stats.flagged, true);
    assert.ok(
      refRep.vision_questions.some((q) => q.id === 'ref_stats' && q.question.includes('亮度冷暖')),
      `expected ref_stats vision question, got ${JSON.stringify(refRep.vision_questions)}`,
    );
  } finally {
    tmp.cleanup();
  }
});

test('RAW_CLIP_ONLY blocks edit/ and delivery/ files even when filmDir or videoPath goes through symlinks', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-qc-symlink-');
  try {
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };
    const filmReal = join(tmp.root, 'film-real');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmReal, { recursive: true });
    mkdirSync(join(filmReal, 'edit'), { recursive: true });
    mkdirSync(join(filmReal, 'delivery'), { recursive: true });
    mkdirSync(join(filmReal, 'shots', 'S01'), { recursive: true });

    const masterClip = generateSmoothClip(join(filmReal, 'edit', 'master.mov'), {
      frames: 24,
      audioFreqHz: null,
    });
    const deliveryClip = generateSmoothClip(join(filmReal, 'delivery', 'delivery.mp4'), {
      frames: 24,
      audioFreqHz: null,
    });

    const filmLink = join(tmp.root, 'film-link');
    symlinkSync(filmReal, filmLink, 'dir');

    // Case 1: --film is symlink, --video points to real edit/master.mov
    assert.throws(
      () => runProgramQc({ filmDir: filmLink, videoPath: masterClip, env }),
      (err) => err?.exitCode === 3 && err?.ruleCode === 'RAW_CLIP_ONLY',
    );

    // Case 2: --film is real dir, --video goes through symlink into delivery/
    assert.throws(
      () => runProgramQc({ filmDir: filmReal, videoPath: join(filmLink, 'delivery', 'delivery.mp4'), env }),
      (err) => err?.exitCode === 3 && err?.ruleCode === 'RAW_CLIP_ONLY',
    );

    // Case 3: symlink inside shots/ pointing into edit/master.mov
    const sneakyLink = join(filmReal, 'shots', 'S01', 'sneaky-master.mov');
    symlinkSync(masterClip, sneakyLink);
    assert.throws(
      () => runProgramQc({ filmDir: filmReal, videoPath: sneakyLink, env }),
      (err) => err?.exitCode === 3 && err?.ruleCode === 'RAW_CLIP_ONLY',
    );

    // Sanity: deliveryClip directly under real filmDir is still rejected
    const cliRes = runVs(['qc-program', '--film', filmLink, '--video', deliveryClip, '--json'], env);
    assert.equal(cliRes.status, 3);
    assert.equal(JSON.parse(cliRes.stdout).code, 'RAW_CLIP_ONLY');
  } finally {
    tmp.cleanup();
  }
});

test('auto_pass and calibration stay consistent for empty/non-numeric grain thresholds and video-only vs image runs', (t) => {
  const tmp = createTempEnv('vs-qc-cal-consistency-');
  try {
    // Pure-Node checks: empty string and non-numeric grain threshold must be treated as uncalibrated
    // even when calibrated: true is set.
    const emptyThr = {
      calibration: 'calibrated',
      calibrated: true,
      grain: { calibrated: true, threshold: '' },
    };
    const badStrThr = {
      calibration: 'calibrated',
      calibrated: true,
      grain: { calibrated: true, threshold: 'not-a-number' },
    };
    assert.equal(isItemUncalibrated(emptyThr, 'custom', 'grain'), true);
    assert.equal(isItemUncalibrated(badStrThr, 'custom', 'grain'), true);

    if (skipIfCiMissingFfmpeg(t)) return;

    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };
    const flatImg = writeGrayPng(join(tmp.root, 'flat.png'), 256, 128, new Uint8Array(256 * 128).fill(128));
    const cleanClip = generateSmoothClip(join(tmp.root, 'clean.mp4'), { frames: 48, audioFreqHz: null });

    const calibratedVideoBase = {
      calibration: 'calibrated',
      calibrated: true,
      flash: { calibrated: true },
      spike: { calibrated: true },
      jump: { calibrated: true },
      cut: { calibrated: true },
      hold: { calibrated: true },
      event: { calibrated: true },
      av: { calibrated: true },
      ref_stats: { calibrated: true },
      spec: { calibrated: true },
    };

    // Case A1: grain.calibrated=true with threshold="" -> uncalibrated, auto_pass=false
    const emptyThrFile = join(tmp.root, 'thr-empty-grain.json');
    writeFileSync(
      emptyThrFile,
      JSON.stringify({ ...calibratedVideoBase, grain: { calibrated: true, threshold: '' } }, null, 2),
    );
    const repEmpty = runProgramQc({ imagePath: flatImg, thresholdsPath: emptyThrFile, env }).report;
    assert.equal(repEmpty.checks.grain.threshold, null);
    assert.equal(repEmpty.checks.grain.pass, null);
    assert.equal(repEmpty.checks.grain.uncalibrated, true);
    assert.equal(repEmpty.checks.grain.auto_pass, false);
    assert.equal(repEmpty.calibration, 'uncalibrated');
    assert.equal(repEmpty.uncalibrated, true);
    assert.ok(repEmpty.uncalibrated_items.includes('grain'));
    assert.equal(repEmpty.auto_pass, false);

    // Case A2: grain.calibrated=true with threshold="bad" -> uncalibrated, auto_pass=false
    const badThrFile = join(tmp.root, 'thr-bad-grain.json');
    writeFileSync(
      badThrFile,
      JSON.stringify({ ...calibratedVideoBase, grain: { calibrated: true, threshold: 'bad' } }, null, 2),
    );
    const repBad = runProgramQc({ imagePath: flatImg, thresholdsPath: badThrFile, env }).report;
    assert.equal(repBad.checks.grain.threshold, null);
    assert.equal(repBad.checks.grain.pass, null);
    assert.equal(repBad.checks.grain.uncalibrated, true);
    assert.equal(repBad.checks.grain.auto_pass, false);
    assert.equal(repBad.calibration, 'uncalibrated');
    assert.equal(repBad.auto_pass, false);

    // Case B: calibrated video + uncalibrated grain
    const uncalGrainFile = join(tmp.root, 'thr-uncal-grain.json');
    writeFileSync(
      uncalGrainFile,
      JSON.stringify(
        { ...calibratedVideoBase, grain: { calibrated: false, calibration: 'uncalibrated', threshold: null } },
        null,
        2,
      ),
    );
    // Video-only: grain is not_run / not_applicable, zero contradiction with top-level auto_pass=true
    const repVidOnly = runProgramQc({ videoPath: cleanClip, thresholdsPath: uncalGrainFile, env }).report;
    assert.equal(repVidOnly.checks.grain.status, 'not_run');
    assert.equal(repVidOnly.checks.grain.applicable, false);
    assert.equal(repVidOnly.checks.grain.uncalibrated, false);
    assert.equal(repVidOnly.checks.grain.auto_pass, null);
    assert.equal(repVidOnly.calibration, 'calibrated');
    assert.deepEqual(repVidOnly.uncalibrated_items, []);
    assert.equal(repVidOnly.auto_pass, true);
    assert.equal(
      Object.values(repVidOnly.checks).some((c) => c.uncalibrated === true),
      false,
    );

    // Video + image: grain runs and is uncalibrated, so top-level MUST be uncalibrated & auto_pass=false
    const repBoth = runProgramQc({
      videoPath: cleanClip,
      imagePath: flatImg,
      thresholdsPath: uncalGrainFile,
      env,
    }).report;
    assert.equal(repBoth.checks.grain.status, 'ran');
    assert.equal(repBoth.checks.grain.uncalibrated, true);
    assert.equal(repBoth.checks.grain.auto_pass, false);
    assert.equal(repBoth.calibration, 'uncalibrated');
    assert.deepEqual(repBoth.uncalibrated_items, ['grain']);
    assert.equal(repBoth.auto_pass, false);
  } finally {
    tmp.cleanup();
  }
});

test('detectAudioOnset and qc-program report AUDIO_ALL_SILENT on FFmpeg 8.x anullsrc full-silence clip', (t) => {
  // Pure-Node verification of FFmpeg 8.x EOF silence_end flush semantics
  const ff8AllSilent = classifySilenceOnset({
    starts: [0],
    ends: [2.005333],
    durationSec: 2.0,
  });
  assert.equal(ff8AllSilent.all_silent, true);
  assert.equal(ff8AllSilent.onset_sec, null);

  const delayedSound = classifySilenceOnset({
    starts: [0],
    ends: [0.4],
    durationSec: 2.0,
  });
  assert.equal(delayedSound.all_silent, false);
  assert.equal(delayedSound.onset_sec, 0.4);

  if (skipIfCiMissingFfmpeg(t)) return;

  const tmp = createTempEnv('vs-qc-all-silent-');
  try {
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };
    const silentMp4 = join(tmp.root, 'all-silent.mp4');
    // Generate a 2s clip with pure silence via ffmpeg -f lavfi anullsrc
    runFfmpegCommand('ffmpeg', [
      '-v',
      'error',
      '-xerror',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=#404448:s=320x180:r=24:d=2.0',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=mono:d=2.0',
      '-shortest',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      silentMp4,
    ]);

    const onset = detectAudioOnset(silentMp4);
    assert.equal(onset.all_silent, true, `expected all_silent=true, got ${JSON.stringify(onset)}`);
    assert.equal(onset.onset_sec, null);

    const { report } = runProgramQc({ videoPath: silentMp4, env });
    assert.equal(report.checks.av.pass, false);
    assert.equal(report.checks.av.all_silent, true);
    assert.equal(report.checks.av.findings.length, 1);
    assert.equal(report.checks.av.findings[0].reason, 'AUDIO_ALL_SILENT');
    assert.ok(report.defects.some((d) => d.type === 'av' && d.reason === 'AUDIO_ALL_SILENT'));
  } finally {
    tmp.cleanup();
  }
});
