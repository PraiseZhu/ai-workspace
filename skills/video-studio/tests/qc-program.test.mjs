import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeFramesRgb } from '../scripts/lib/frames.mjs';
import { runProgramQc } from '../scripts/lib/qc-program.mjs';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';
import {
  generateOnTwosClip,
  generateSmoothClip,
  generateUnevenTimestampsClip,
} from './fixtures/qc/make-fixtures.mjs';

test('SC1 synthetic 120f/24fps fixtures: flash@101, jump/spike@48, av offset 12f(±1), and clean clip 0 defects', () => {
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

test('SC2 animation on 2s (一拍二): 0 spikes on normal holds, 1 spike on single-frame mutation', () => {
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

test('SC3 uneven timestamps (360 raw frames) decode to exactly 360 frames with -fps_mode passthrough', () => {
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

test('SC4 expected_events inside contract range are marked expected (not suspicious); events outside are flagged', () => {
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

test('SC7 missing library thresholds or unconfigured library falls back to thresholds.default.json and blocks auto_pass', () => {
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
    assert.equal(r1.checks.grain.uncalibrated, true);
    assert.equal(r1.checks.grain.auto_pass, false);

    // Case 2: Library dir configured, but data/thresholds.json does not exist
    const emptyLib = join(tmp.root, 'empty-lib');
    mkdirSync(emptyLib, { recursive: true });
    const envEmptyLib = { ...tmp.env, VIDEO_STUDIO_LIB_DIR: emptyLib };
    const r2 = runProgramQc({ videoPath: cleanPath, env: envEmptyLib }).report;
    assert.equal(r2.threshold_source, 'default');
    assert.equal(r2.calibration, 'uncalibrated');
    assert.equal(r2.auto_pass, false);

    // Case 3: Library data/thresholds.json exists with calibrated motion checks -> auto_pass true on clean video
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
    assert.equal(r3.checks.flash.uncalibrated, false);
    assert.equal(r3.checks.flash.auto_pass, true);
    assert.equal(r3.checks.grain.uncalibrated, true);
    assert.equal(r3.checks.grain.auto_pass, false);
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

test('cut, edit_cut, edge events, and ref_stats vision question behavior', () => {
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
