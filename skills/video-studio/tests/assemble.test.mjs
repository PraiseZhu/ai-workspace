import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { ASSEMBLE_CHECK_FILE, extractTransitionWindows } from '../scripts/lib/assemble.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { countPassthroughFrames, probeMedia, runFfmpegCommand } from '../scripts/lib/frames.mjs';
import { createTempEnv, runVs } from './fixtures/helpers.mjs';
import { generateAudioTrack, generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';

/**
 * Computes Goertzel DFT magnitude squared at a specific frequency from mono 48kHz f32le PCM.
 */
function toneEnergy(samples, sampleRate, freqHz) {
  const n = samples.length;
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  let q1 = 0;
  let q2 = 0;
  for (let i = 0; i < n; i += 1) {
    const q0 = coeff * q1 - q2 + samples[i];
    q2 = q1;
    q1 = q0;
  }
  return (q1 * q1 + q2 * q2 - q1 * q2 * coeff) / (n * n);
}

function decodeMonoFloatAudio(mediaPath, sampleRate = 48000) {
  const res = runFfmpegCommand(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      '-i',
      mediaPath,
      '-ac',
      '1',
      '-ar',
      String(sampleRate),
      '-f',
      'f32le',
      '-',
    ],
    { encoding: null },
  );
  const buf = res.stdout;
  const count = Math.floor(buf.length / 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = buf.readFloatLE(i * 4);
  }
  return out;
}

test('pure-Node assemble gates: rejects missing EDL, empty clips, and missing audio track without ffmpeg', () => {
  const tmp = createTempEnv('vs-assemble-pure-');
  try {
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };
    const rMissing = runVs(['assemble', '--json'], env);
    assert.equal(rMissing.status, 1);
    assert.equal(JSON.parse(rMissing.stdout).code, 'MISSING_EDL');

    const emptyEdl = join(tmp.root, 'empty-edl.json');
    writeFileSync(emptyEdl, JSON.stringify({ schema: 1, fps: 24, resolution: '320x180', audio_track: '', clips: [] }));
    const rEmpty = runVs(['assemble', '--edl', emptyEdl, '--json'], env);
    assert.equal(rEmpty.status, 2);
    assert.equal(JSON.parse(rEmpty.stdout).code, 'EMPTY_EDL');

    const noAudioEdl = join(tmp.root, 'no-audio-edl.json');
    writeFileSync(
      noAudioEdl,
      JSON.stringify({
        schema: 1,
        fps: 24,
        resolution: '320x180',
        audio_track: '',
        clips: [{ shot: 'S01', type: 'black', expected_frames: 24 }],
      }),
    );
    const rNoAudio = runVs(['assemble', '--edl', noAudioEdl, '--json'], env);
    assert.equal(rNoAudio.status, 2);
    assert.equal(JSON.parse(rNoAudio.stdout).code, 'MISSING_AUDIO_TRACK');
  } finally {
    tmp.cleanup();
  }
});

test('SC6 assemble keeps only music audio track, discards clip audio, trims 121f->120f, rejects 122f', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-assemble-sc6-');
  try {
    const filmDir = join(tmp.root, 'film');
    mkdirSync(join(filmDir, 'edit'), { recursive: true });
    mkdirSync(join(filmDir, 'shots', 'S01'), { recursive: true });
    mkdirSync(join(filmDir, 'audio'), { recursive: true });

    // Contract: 1 shot of 5.0s at 24fps = 120 frames
    writeFileSync(
      join(filmDir, 'film.json'),
      JSON.stringify(
        {
          schema: 1,
          title: 'Assemble Synthetic Film',
          codename: 'assemble-synth',
          duration_sec: 5,
          aspect: '16:9',
          fps: 24,
          resolution: '320x180',
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(filmDir, 'shots.json'),
      JSON.stringify(
        {
          schema: 1,
          shots: [
            {
              id: 'S01',
              start_sec: 0,
              end_sec: 5,
              duration_sec: 5,
              mode: 'A',
            },
          ],
        },
        null,
        2,
      ),
    );

    // Music track: 1000Hz tone
    const musicPath = generateAudioTrack(join(filmDir, 'audio', 'music.wav'), {
      freqHz: 1000,
      durationSec: 6,
    });

    // Clip A: 121 frames (+1 frame over 120 contract) with loud 440Hz embedded clip audio
    const clip121 = generateSmoothClip(join(filmDir, 'shots', 'S01', 'clip-121.mp4'), {
      frames: 121,
      fps: 24,
      audioFreqHz: 440,
    });
    assert.equal(countPassthroughFrames(clip121).frameCount, 121);
    assert.equal(probeMedia(clip121).audio_tracks, 1);

    const edlOk = join(filmDir, 'edit', 'edl.json');
    writeFileSync(
      edlOk,
      JSON.stringify(
        {
          schema: 1,
          fps: 24,
          resolution: '320x180',
          audio_track: 'audio/music.wav',
          clips: [{ shot: 'S01', file: 'shots/S01/clip-121.mp4' }],
        },
        null,
        2,
      ),
    );

    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };
    const resOk = runVs(['assemble', '--film', filmDir, '--json'], env);
    assert.equal(resOk.status, 0, resOk.stderr || resOk.stdout);
    const dataOk = JSON.parse(resOk.stdout);

    assert.equal(dataOk.ok, true);
    assert.equal(dataOk.total_frames, 120);
    assert.equal(dataOk.frame_qc_skipped, true);
    assert.equal(dataOk.clips[0].actual_frames, 121);
    assert.equal(dataOk.clips[0].expected_frames, 120);
    assert.equal(dataOk.clips[0].trimmed, true);
    assert.equal(dataOk.clips[0].discarded_audio_tracks, 1);

    // Master must be ProRes, 120 frames, exactly 1 audio track
    assert.ok(existsSync(dataOk.master.path));
    const masterProbe = probeMedia(dataOk.master.path);
    assert.equal(masterProbe.video.codec_name, 'prores');
    assert.equal(masterProbe.audio_tracks, 1);
    assert.equal(countPassthroughFrames(dataOk.master.path).frameCount, 120);

    // Delivery must be H.264, 1 audio track
    assert.ok(existsSync(dataOk.delivery.path));
    const deliveryProbe = probeMedia(dataOk.delivery.path);
    assert.equal(deliveryProbe.video.codec_name, 'h264');
    assert.equal(deliveryProbe.audio_tracks, 1);

    // Verify audio spectrum: master audio comes from 1000Hz music track, NOT 440Hz clip audio
    const pcm = decodeMonoFloatAudio(dataOk.master.path, 48000);
    const slice = pcm.subarray(4800, 4800 + 48000); // 1 second interior window
    const eMusic1000 = toneEnergy(slice, 48000, 1000);
    const eClip440 = toneEnergy(slice, 48000, 440);
    assert.ok(
      eMusic1000 > 0.001 && eMusic1000 > eClip440 * 1000,
      `expected master audio to be 1000Hz music only, got e1000=${eMusic1000}, e440=${eClip440}`,
    );

    // Clip B: 122 frames (+2 frames over 120 contract) -> must fail spec check with exit 2
    const clip122 = generateSmoothClip(join(filmDir, 'shots', 'S01', 'clip-122.mp4'), {
      frames: 122,
      fps: 24,
      audioFreqHz: 440,
    });
    assert.equal(countPassthroughFrames(clip122).frameCount, 122);

    const edlBad = join(filmDir, 'edit', 'edl-122.json');
    writeFileSync(
      edlBad,
      JSON.stringify(
        {
          schema: 1,
          fps: 24,
          resolution: '320x180',
          audio_track: musicPath,
          clips: [{ shot: 'S01', file: 'shots/S01/clip-122.mp4' }],
        },
        null,
        2,
      ),
    );

    const resBad = runVs(['assemble', '--film', filmDir, '--edl', edlBad, '--json'], env);
    assert.equal(resBad.status, 2, `expected exit 2 for 122f clip, got ${resBad.status}: ${resBad.stdout}`);
    const dataBad = JSON.parse(resBad.stdout);
    assert.equal(dataBad.code, 'SPEC_FRAME_COUNT');
    assert.equal(dataBad.actual_frames, 122);
    assert.equal(dataBad.expected_frames, 120);
  } finally {
    tmp.cleanup();
  }
});

test('assemble supports multi-clip concat with black tail card, transition window extraction, and rejects missing audio', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-assemble-multi-');
  try {
    const filmDir = join(tmp.root, 'film');
    mkdirSync(join(filmDir, 'edit'), { recursive: true });
    mkdirSync(join(filmDir, 'shots', 'S01'), { recursive: true });
    mkdirSync(join(filmDir, 'audio'), { recursive: true });

    const musicPath = generateAudioTrack(join(filmDir, 'audio', 'score.wav'), {
      freqHz: 880,
      durationSec: 4,
    });
    const clip1 = generateSmoothClip(join(filmDir, 'shots', 'S01', 'a.mp4'), {
      frames: 48,
      fps: 24,
      audioFreqHz: 440,
    });

    const edlMulti = join(filmDir, 'edit', 'edl-multi.json');
    writeFileSync(
      edlMulti,
      JSON.stringify(
        {
          schema: 1,
          fps: 24,
          resolution: '320x180',
          audio_track: musicPath,
          clips: [
            { shot: 'S01', file: clip1, expected_frames: 48 },
            { shot: 'END_BLACK', type: 'black', expected_frames: 12 },
          ],
        },
        null,
        2,
      ),
    );

    const transDir = join(filmDir, 'review', 'transitions');
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };
    const res = runVs(
      [
        'assemble',
        '--film',
        filmDir,
        '--edl',
        edlMulti,
        '--master-only',
        '--transitions-dir',
        transDir,
        '--json',
      ],
      env,
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const data = JSON.parse(res.stdout);
    assert.equal(data.total_frames, 60);
    assert.equal(data.cut_points.length, 1);
    assert.equal(data.cut_points[0].frame, 48);
    assert.equal(data.transition_windows.length, 1);
    assert.ok(existsSync(join(data.transition_windows[0].dir, 'frame-0001.png')));

    // Missing audio track must fail with exit 2
    const edlNoAudio = join(filmDir, 'edit', 'edl-no-audio.json');
    writeFileSync(
      edlNoAudio,
      JSON.stringify(
        {
          schema: 1,
          fps: 24,
          resolution: '320x180',
          audio_track: '',
          clips: [{ shot: 'S01', file: clip1, expected_frames: 48 }],
        },
        null,
        2,
      ),
    );
    const resNoAudio = runVs(['assemble', '--edl', edlNoAudio, '--master-only', '--json'], env);
    assert.equal(resNoAudio.status, 2);
    assert.equal(JSON.parse(resNoAudio.stdout).code, 'MISSING_AUDIO_TRACK');
  } finally {
    tmp.cleanup();
  }
});

test('assemble protects inputs/existing outputs and atomically preserves old master on mid-run failure', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-assemble-safety-');
  try {
    const filmDir = join(tmp.root, 'film');
    const editDir = join(filmDir, 'edit');
    mkdirSync(editDir, { recursive: true });
    mkdirSync(join(filmDir, 'shots', 'S01'), { recursive: true });
    mkdirSync(join(filmDir, 'audio'), { recursive: true });

    const musicPath = generateAudioTrack(join(filmDir, 'audio', 'music.wav'), {
      freqHz: 880,
      durationSec: 3,
    });
    const clipPath = generateSmoothClip(join(filmDir, 'shots', 'S01', 'clip.mp4'), {
      frames: 48,
      fps: 24,
      audioFreqHz: 440,
    });
    const edlPath = join(editDir, 'edl.json');
    writeFileSync(
      edlPath,
      JSON.stringify(
        {
          schema: 1,
          fps: 24,
          resolution: '320x180',
          audio_track: musicPath,
          clips: [{ shot: 'S01', file: clipPath, expected_frames: 48 }],
        },
        null,
        2,
      ),
    );
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };

    const origClipBytes = readFileSync(clipPath);
    const origMusicBytes = readFileSync(musicPath);

    // 1. Output colliding with input clip or audio or master==delivery MUST be rejected even with --overwrite
    const resClipCol = runVs(
      ['assemble', '--edl', edlPath, '--master', clipPath, '--master-only', '--overwrite', '--json'],
      env,
    );
    assert.equal(resClipCol.status, 3);
    assert.equal(JSON.parse(resClipCol.stdout).code, 'OUTPUT_CONFLICTS_INPUT');
    assert.deepEqual(readFileSync(clipPath), origClipBytes);

    const resAudioCol = runVs(
      ['assemble', '--edl', edlPath, '--master', musicPath, '--master-only', '--overwrite', '--json'],
      env,
    );
    assert.equal(resAudioCol.status, 3);
    assert.equal(JSON.parse(resAudioCol.stdout).code, 'OUTPUT_CONFLICTS_INPUT');
    assert.deepEqual(readFileSync(musicPath), origMusicBytes);

    const masterPath = join(editDir, 'master.mov');
    const deliveryPath = join(editDir, 'delivery.mp4');
    const resSameOut = runVs(
      ['assemble', '--edl', edlPath, '--master', masterPath, '--delivery', masterPath, '--overwrite', '--json'],
      env,
    );
    assert.equal(resSameOut.status, 3);
    assert.equal(JSON.parse(resSameOut.stdout).code, 'OUTPUT_CONFLICTS_INPUT');

    // 2. Initial assemble succeeds
    const resInit = runVs(
      ['assemble', '--edl', edlPath, '--master', masterPath, '--delivery', deliveryPath, '--json'],
      env,
    );
    assert.equal(resInit.status, 0, resInit.stderr || resInit.stdout);
    const masterBefore = readFileSync(masterPath);
    const deliveryBefore = readFileSync(deliveryPath);

    // 3. Re-running without --overwrite must refuse with OUTPUT_EXISTS and keep existing files intact
    const resNoOverwrite = runVs(
      ['assemble', '--edl', edlPath, '--master', masterPath, '--delivery', deliveryPath, '--json'],
      env,
    );
    assert.equal(resNoOverwrite.status, 3);
    assert.equal(JSON.parse(resNoOverwrite.stdout).code, 'OUTPUT_EXISTS');
    assert.deepEqual(readFileSync(masterPath), masterBefore);
    assert.deepEqual(readFileSync(deliveryPath), deliveryBefore);

    // 4. Re-running WITH --overwrite using a different 24f EDL when delivery encode fails
    // (bad muxer ext) after temp master is written must preserve original 48f master byte-for-byte
    // and delete all temp files.
    const edl24Path = join(editDir, 'edl-24.json');
    writeFileSync(
      edl24Path,
      JSON.stringify(
        {
          schema: 1,
          fps: 24,
          resolution: '320x180',
          audio_track: musicPath,
          clips: [{ shot: 'S01', type: 'black', expected_frames: 24 }],
        },
        null,
        2,
      ),
    );
    const badDelivery = join(editDir, 'delivery.unsupported_container_ext');
    const resFailDelivery = runVs(
      [
        'assemble',
        '--edl',
        edl24Path,
        '--master',
        masterPath,
        '--delivery',
        badDelivery,
        '--overwrite',
        '--json',
      ],
      env,
    );
    assert.notEqual(resFailDelivery.status, 0);
    assert.deepEqual(readFileSync(masterPath), masterBefore);
    assert.equal(countPassthroughFrames(masterPath).frameCount, 48);
    assert.equal(existsSync(badDelivery), false);
    const leftoversAfterDeliveryFail = readdirSync(editDir).filter((f) => f.includes('.tmp-'));
    assert.deepEqual(leftoversAfterDeliveryFail, []);

    // 5. Re-running WITH --overwrite when master encode itself fails (bad master muxer ext / sentinel)
    // must keep existing sentinel file intact and leave zero temp files.
    const sentinelMaster = join(editDir, 'sentinel.unsupported_container_ext');
    writeFileSync(sentinelMaster, 'KEEP-OLD-MASTER-BYTES');
    const resFailMaster = runVs(
      ['assemble', '--edl', edlPath, '--master', sentinelMaster, '--master-only', '--overwrite', '--json'],
      env,
    );
    assert.notEqual(resFailMaster.status, 0);
    assert.equal(readFileSync(sentinelMaster, 'utf8'), 'KEEP-OLD-MASTER-BYTES');
    const leftoversAfterMasterFail = readdirSync(editDir).filter((f) => f.includes('.tmp-'));
    assert.deepEqual(leftoversAfterMasterFail, []);

    // 6. Re-running WITH --overwrite and valid targets replaces cleanly with zero leftover temp files
    const resOverwriteOk = runVs(
      ['assemble', '--edl', edlPath, '--master', masterPath, '--delivery', deliveryPath, '--overwrite', '--json'],
      env,
    );
    assert.equal(resOverwriteOk.status, 0, resOverwriteOk.stderr || resOverwriteOk.stdout);
    assert.equal(countPassthroughFrames(masterPath).frameCount, 48);
    assert.deepEqual(
      readdirSync(editDir).filter((f) => f.includes('.tmp-')),
      [],
    );
  } finally {
    tmp.cleanup();
  }
});

test('assemble sanitizes transition window shot names against path traversal and handles % in transitions-dir', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-assemble-trans-safe-');
  try {
    const filmDir = join(tmp.root, 'film');
    mkdirSync(join(filmDir, 'edit'), { recursive: true });
    mkdirSync(join(filmDir, 'shots', 'S01'), { recursive: true });
    mkdirSync(join(filmDir, 'audio'), { recursive: true });

    const musicPath = generateAudioTrack(join(filmDir, 'audio', 'music.wav'), {
      freqHz: 880,
      durationSec: 3,
    });
    const clipPath = generateSmoothClip(join(filmDir, 'shots', 'S01', 'clip.mp4'), {
      frames: 24,
      fps: 24,
      audioFreqHz: 440,
    });
    const edlPath = join(filmDir, 'edit', 'edl-traversal.json');
    writeFileSync(
      edlPath,
      JSON.stringify(
        {
          schema: 1,
          fps: 24,
          resolution: '320x180',
          audio_track: musicPath,
          clips: [
            { shot: 'S01', file: clipPath, expected_frames: 24 },
            { shot: '../../escaped-out', type: 'black', expected_frames: 24 },
          ],
        },
        null,
        2,
      ),
    );
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };

    // Transitions dir itself contains '%' (which previously broke ffmpeg image2 with FFMPEG_NONZERO)
    const transParent = join(tmp.root, 'a', '100%dir');
    const transDir = join(transParent, 'trans');
    const masterPath = join(filmDir, 'edit', 'master.mov');

    const res = runVs(
      [
        'assemble',
        '--edl',
        edlPath,
        '--master',
        masterPath,
        '--master-only',
        '--transitions-dir',
        transDir,
        '--json',
      ],
      env,
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const data = JSON.parse(res.stdout);
    assert.equal(data.transition_windows.length, 1);
    const outDir = data.transition_windows[0].dir;
    const rel = relative(transDir, outDir).replace(/\\/g, '/');
    assert.ok(rel && !rel.startsWith('..') && !rel.includes('/'), `expected cut dir strictly inside transDir, got ${outDir}`);
    assert.equal(existsSync(join(tmp.root, 'a', 'escaped-out')), false);
    assert.equal(existsSync(join(transParent, 'escaped-out')), false);
    assert.ok(existsSync(join(outDir, 'frame-0001.png')));

    // Pre-existing symlink inside transitionsDir pointing outside must be rejected with TRANSITION_DIR_ESCAPE
    const outsideDir = join(tmp.root, 'outside-target');
    mkdirSync(outsideDir, { recursive: true });
    const symlinkTransDir = join(tmp.root, 'symlink-trans');
    mkdirSync(symlinkTransDir, { recursive: true });
    symlinkSync(outsideDir, join(symlinkTransDir, 'cut-01-S01-to-S02'), 'dir');
    assert.throws(
      () =>
        extractTransitionWindows(
          masterPath,
          [{ frame: 24, from_shot: 'S01', to_shot: 'S02' }],
          24,
          symlinkTransDir,
        ),
      (err) => err?.exitCode === 3 && err?.ruleCode === 'TRANSITION_DIR_ESCAPE',
    );
  } finally {
    tmp.cleanup();
  }
});

test('#406 SC2 assemble writes assemble-check.json bound to master sha256 and cut points, and rejects symlink check target', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-assemble-check-');
  try {
    const filmDir = join(tmp.root, 'film');
    mkdirSync(join(filmDir, 'edit'), { recursive: true });
    mkdirSync(join(filmDir, 'shots', 'S01'), { recursive: true });
    mkdirSync(join(filmDir, 'audio'), { recursive: true });

    const musicPath = generateAudioTrack(join(filmDir, 'audio', 'music.wav'), {
      freqHz: 880,
      durationSec: 3,
    });
    const clipPath = generateSmoothClip(join(filmDir, 'shots', 'S01', 'clip.mp4'), {
      frames: 24,
      fps: 24,
      audioFreqHz: 440,
    });
    const edlPath = join(filmDir, 'edit', 'edl.json');
    writeFileSync(
      edlPath,
      JSON.stringify(
        {
          schema: 1,
          fps: 24,
          resolution: '320x180',
          audio_track: 'audio/music.wav',
          clips: [
            { shot: 'S01', file: 'shots/S01/clip.mp4', expected_frames: 24 },
            { shot: 'S02', type: 'black', expected_frames: 24 },
          ],
        },
        null,
        2,
      ),
    );
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing-local.json') };
    const res = runVs(['assemble', '--film', filmDir, '--json'], env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const out = JSON.parse(res.stdout);

    const checkPath = join(filmDir, 'edit', ASSEMBLE_CHECK_FILE);
    assert.equal(out.check_file, checkPath);
    assert.ok(existsSync(checkPath), 'assemble-check.json must be written next to master.mov');
    const checkDoc = JSON.parse(readFileSync(checkPath, 'utf8'));
    assert.equal(checkDoc.schema, 1);
    assert.equal(checkDoc.type, 'assemble_check');
    assert.equal(checkDoc.pass, true);
    assert.equal(checkDoc.auto_pass, true);
    assert.equal(checkDoc.master.sha256, sha256File(out.master.path));
    assert.equal(checkDoc.cut_points.length, 1);
    const { seam, ...point } = checkDoc.cut_points[0];
    assert.equal(seam.same_scene, false);
    assert.equal(seam.rule, 'color');
    assert.deepEqual(point, { frame: 24, from_shot: 'S01', to_shot: 'S02' });
    assert.equal(checkDoc.checks.clips_frame_count, true);
    assert.equal(checkDoc.checks.master_frame_count, true);
    assert.equal(checkDoc.checks.master_audio_tracks, true);
    assert.equal(checkDoc.checks.delivery_audio_tracks, true);

    // Symlink at assemble-check.json must be rejected
    const outside = join(tmp.root, 'outside.json');
    writeFileSync(outside, '{}');
    const badMaster = join(tmp.root, 'bad-edit', 'master.mov');
    mkdirSync(join(tmp.root, 'bad-edit'), { recursive: true });
    symlinkSync(outside, join(tmp.root, 'bad-edit', ASSEMBLE_CHECK_FILE));
    const rSym = runVs(
      ['assemble', '--film', filmDir, '--master', badMaster, '--master-only', '--json'],
      env,
    );
    assert.equal(rSym.status, 3);
    assert.equal(JSON.parse(rSym.stdout).code, 'SYMLINK_FORBIDDEN');
  } finally {
    tmp.cleanup();
  }
});

test('接缝取硬切两侧帧，同场同景别才按结构判线，线外不改放行', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-seams-');
  t.after(tmp.cleanup);
  const dir = join(tmp.root, 'film');
  mkdirSync(join(dir, 'edit'), { recursive: true });
  const audio = generateAudioTrack(join(dir, 'score.wav'), { freqHz: 880, durationSec: 3 });
  const shots = ['A', 'B', 'C'].map((id) => ({ id, scene: id === 'C' ? '2' : '1', shot_type: 'medium' }));
  writeFileSync(join(dir, 'shots.json'), JSON.stringify(shots));
  // 首镜只在最后一帧翻转左右灰块，下一镜只在首帧保留接缝画面。
  function clip(name, x) {
    const file = join(dir, name + '.mp4');
    runFfmpegCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      "nullsrc=s=320x180:r=24,geq=lum='if(" + x + ",210,40)':cb=128:cr=128",
      '-frames:v', '12', '-c:v', 'libx264', '-crf', '0', file]);
    return file;
  }
  const a = clip('a', 'if(eq(N,11),lt(X,160),gte(X,160))');
  const b = clip('b', 'if(eq(N,0),lt(X,160),gte(X,160))');
  const other = clip('other', 'gte(X,160)');
  function assemble(files) {
    const clips = files.map((file, i) => ({ shot: shots[i].id, file, expected_frames: 12 }));
    writeFileSync(join(dir, 'edit', 'edl.json'), JSON.stringify({
      schema: 1, fps: 24, resolution: '320x180', audio_track: audio, clips,
    }));
    const res = runVs(['assemble', '--film', dir, '--master-only', '--overwrite', '--json'], tmp.env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(readFileSync(JSON.parse(res.stdout).check_file, 'utf8'));
  }
  const good = assemble([a, b]);
  const bad = assemble([a, other]);
  assert.equal(good.pass, true);
  assert.equal(bad.pass, good.pass);
  assert.deepEqual(bad.checks, good.checks);
  assert.ok(good.cut_points[0].seam.ssim >= 0.9);
  assert.equal(good.cut_points[0].seam.within, true);
  assert.ok(bad.cut_points[0].seam.ssim < 0.8);
  assert.equal(bad.cut_points[0].seam.within, false);
  const [first, second] = assemble([a, other, b]).cut_points.map(c => c.seam);
  assert.equal(first.same_scene, true);
  assert.equal(first.same_shot_type, true);
  assert.equal(first.within, false);
  assert.equal(second.same_scene, false);
  assert.ok(second.ssim < 0.8);
  assert.equal(second.within, true);
});

test('候选不能混用段卡、交付输出或覆盖参数', t => {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  for (const flags of [['--segment','1'],['--master','master.mov'],['--overwrite'],['--audio','music.wav']]) {
    const res = runVs(['assemble','--film',tmp.root,'--candidate','input.json',...flags],tmp.env);
    assert.equal(res.status,2,res.stderr);
    assert.match(res.stderr,/INVALID_CANDIDATE|--candidate/);
  }
});
