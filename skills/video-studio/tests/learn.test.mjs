import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';

test('SC6 learn record appends a structured recipe line to data/recipes.jsonl with all required fields', () => {
  const tmp = createTempEnv('vs-learn-sc6-');
  try {
    const filmDir = join(tmp.root, 'film');
    const libDir = join(tmp.root, 'lib');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    mkdirSync(libDir, { recursive: true });

    // Seed orders & QC history for S06
    writeFileSync(
      join(filmDir, 'orders.jsonl'),
      [
        JSON.stringify({
          type: 'order',
          order_id: 'kf-1',
          service: 'mivo',
          shot: 'S06',
          version: 1,
          step: 'keyframe',
          maker_model: 'sunburst-v1',
        }),
        JSON.stringify({
          type: 'collect',
          source: 'collect',
          order_id: 'kf-1',
          shot: 'S06',
          step: 'keyframe',
          credits: 'UNKNOWN',
          files: [],
        }),
        JSON.stringify({
          type: 'order',
          order_id: 'vid-1',
          service: 'mivo',
          shot: 'S06',
          version: 1,
          step: 'video',
          maker_model: 'video-make',
          video_model: 'minimax-h3',
          duration_sec: 5,
        }),
        JSON.stringify({
          type: 'collect',
          source: 'collect',
          order_id: 'vid-1',
          shot: 'S06',
          step: 'video',
          credits: 'UNKNOWN',
          files: [],
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const qc1 = join(filmDir, 'qc', 'S06', 'v1');
    const qc2 = join(filmDir, 'qc', 'S06', 'v2');
    mkdirSync(qc1, { recursive: true });
    mkdirSync(qc2, { recursive: true });
    writeFileSync(
      join(qc1, 'report.json'),
      JSON.stringify({ schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', result: 'fail', defects: ['手指数不对'] }),
      'utf8',
    );
    writeFileSync(
      join(qc2, 'report.json'),
      JSON.stringify({ schema: 1, shot: 'S06', attempt: 2, kind: 'keyframe', result: 'pass', defects: [] }),
      'utf8',
    );

    // 1st append (inferred from film + orders + qc, using VIDEO_STUDIO_LIB_DIR env)
    const envWithLib = { ...tmp.env, VIDEO_STUDIO_LIB_DIR: libDir };
    const r1 = runVs(['learn', 'record', '--film', filmDir, '--shot', 'S06', '--json'], envWithLib);
    assert.equal(r1.status, 0, r1.stderr);
    const out1 = JSON.parse(r1.stdout);
    assert.equal(out1.ok, true);

    const recipesPath = join(libDir, 'data', 'recipes.jsonl');
    assert.equal(existsSync(recipesPath), true);

    // 2nd append (explicit numeric credits and overrides on S07)
    const r2 = runVs(
      [
        'learn',
        'record',
        '--film',
        filmDir,
        '--shot',
        'S07',
        '--lib',
        libDir,
        '--image-model',
        'none',
        '--video-model',
        'three.js',
        '--attempts',
        '1',
        '--first-pass',
        'true',
        '--images',
        '0',
        '--videos',
        '1',
        '--video-sec',
        '5',
        '--credits',
        '0',
        '--defects',
        '',
        '--json',
      ],
      tmp.env,
    );
    assert.equal(r2.status, 0, r2.stderr);

    const lines = readFileSync(recipesPath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);

    const rec1 = lines[0];
    assert.equal(rec1.series, 'synth-series');
    assert.equal(rec1.shot, 'S06');
    assert.equal(rec1.shot_type, 'medium_closeup');
    assert.equal(rec1.mode, 'A');
    assert.equal(rec1.image_model, 'sunburst-v1');
    assert.equal(rec1.video_model, 'minimax-h3');
    assert.equal(rec1.attempts, 2);
    assert.equal(rec1.first_pass, false);
    assert.deepEqual(rec1.counts, { images: 1, videos: 1, video_sec: 5 });
    assert.deepEqual(rec1.credits, { value: null, reason: 'UNKNOWN' });
    assert.deepEqual(rec1.defects, ['手指数不对']);

    const rec2 = lines[1];
    assert.equal(rec2.series, 'synth-series');
    assert.equal(rec2.shot, 'S07');
    assert.equal(rec2.mode, 'C');
    assert.equal(rec2.video_model, 'three.js');
    assert.equal(rec2.attempts, 1);
    assert.equal(rec2.first_pass, true);
    assert.deepEqual(rec2.counts, { images: 0, videos: 1, video_sec: 5 });
    assert.equal(rec2.credits, 0);
    assert.deepEqual(rec2.defects, []);
  } finally {
    tmp.cleanup();
  }
});

test('P2-1 regression: Mode A shot passing keyframe v1 and video v2 on first try records attempts=1 and first_pass=true', () => {
  const tmp = createTempEnv('vs-learn-p2-1-');
  try {
    const filmDir = join(tmp.root, 'film');
    const libDir = join(tmp.root, 'lib');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    mkdirSync(libDir, { recursive: true });

    // One keyframe order + one video order
    writeFileSync(
      join(filmDir, 'orders.jsonl'),
      [
        JSON.stringify({ type: 'order', order_id: 'kf-1', service: 'mivo', shot: 'S06', version: 1, step: 'keyframe', maker_model: 'sunburst-v1' }),
        JSON.stringify({ type: 'order', order_id: 'vid-1', service: 'mivo', shot: 'S06', version: 1, step: 'video', maker_model: 'video-make', video_model: 'minimax-h3', duration_sec: 5 }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Keyframe v1 pass + Video v2 pass, zero defects
    mkdirSync(join(filmDir, 'qc', 'S06', 'v1'), { recursive: true });
    mkdirSync(join(filmDir, 'qc', 'S06', 'v2'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S06', 'v1', 'report.json'),
      JSON.stringify({ schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', result: 'pass', defects: [] }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'S06', 'v2', 'report.json'),
      JSON.stringify({ schema: 1, shot: 'S06', attempt: 2, kind: 'video', result: 'pass', defects: [] }),
    );

    const res = runVs(['learn', 'record', '--film', filmDir, '--shot', 'S06', '--lib', libDir, '--json'], tmp.env);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.record.attempts, 1);
    assert.equal(out.record.first_pass, true);
    assert.deepEqual(out.record.defects, []);
  } finally {
    tmp.cleanup();
  }
});
