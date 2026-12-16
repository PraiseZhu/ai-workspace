import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
