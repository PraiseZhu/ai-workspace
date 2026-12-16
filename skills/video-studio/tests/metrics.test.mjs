import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';

test('SC6 metrics outputs all 4 numeric metrics and returns UNKNOWN object when credits are unreadable, or number when readable', () => {
  const tmp = createTempEnv('vs-metrics-sc6-');
  try {
    const filmDir = join(tmp.root, 'film');
    const libDir = join(tmp.root, 'lib');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    mkdirSync(join(libDir, 'data'), { recursive: true });

    // 2 shots in film-sample (S06, S07), duration_sec = 10
    // S06 passes keyframe on attempt 1; S07 fails v1 then passes v2 -> first_pass_rate_keyframe = 0.5
    mkdirSync(join(filmDir, 'qc', 'S06', 'v1'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S06', 'v1', 'report.json'),
      JSON.stringify({ schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', result: 'pass', defects: [] }),
    );
    mkdirSync(join(filmDir, 'qc', 'S07', 'v1'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S07', 'v1', 'report.json'),
      JSON.stringify({ schema: 1, shot: 'S07', attempt: 1, kind: 'keyframe', result: 'fail', defects: ['颗粒感'] }),
    );
    mkdirSync(join(filmDir, 'qc', 'S07', 'v2'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S07', 'v2', 'report.json'),
      JSON.stringify({ schema: 1, shot: 'S07', attempt: 2, kind: 'keyframe', result: 'pass', defects: [] }),
    );

    // 2 gate cards + 1 exception message => user_touches = 3
    mkdirSync(join(filmDir, 'approvals', 'requests'), { recursive: true });
    writeFileSync(join(filmDir, 'approvals', 'requests', 'g1-v1.json'), JSON.stringify({ gate: 'g1' }));
    writeFileSync(join(filmDir, 'approvals', 'requests', 'g2-v1.json'), JSON.stringify({ gate: 'g2' }));
    writeFileSync(join(filmDir, 'exceptions.jsonl'), `${JSON.stringify({ shot: 'S07', code: 'REPAIR_EXHAUSTED' })}\n`);

    // Case 1: Mivo orders with unreadable credits ('UNKNOWN') and NO escapes.jsonl yet (must equal 0)
    writeFileSync(
      join(filmDir, 'orders.jsonl'),
      [
        JSON.stringify({ type: 'order', order_id: 'o1', service: 'mivo', shot: 'S06', step: 'keyframe' }),
        JSON.stringify({ type: 'collect', source: 'collect', order_id: 'o1', shot: 'S06', step: 'keyframe', credits: 'UNKNOWN', files: [] }),
        JSON.stringify({ type: 'order', order_id: 'o2', service: 'mivo', shot: 'S07', step: 'keyframe' }),
        JSON.stringify({ type: 'collect', source: 'collect', order_id: 'o2', shot: 'S07', step: 'keyframe', credits: 'UNKNOWN', files: [] }),
        JSON.stringify({ type: 'order', order_id: 'o3', service: 'mivo', shot: 'S07', step: 'keyframe' }),
        JSON.stringify({ type: 'collect', source: 'collect', order_id: 'o3', shot: 'S07', step: 'keyframe', credits: 'UNKNOWN', files: [] }),
      ].join('\n') + '\n',
      'utf8',
    );

    const r1 = runVs(['metrics', '--film', filmDir, '--lib', libDir, '--json'], tmp.env);
    assert.equal(r1.status, 0, r1.stderr);
    const m1 = JSON.parse(r1.stdout);

    assert.equal(typeof m1.first_pass_rate_keyframe, 'number');
    assert.equal(typeof m1.attempts_per_shot, 'number');
    assert.equal(typeof m1.escapes, 'number');
    assert.equal(typeof m1.user_touches, 'number');

    assert.equal(m1.first_pass_rate_keyframe, 0.5);
    assert.equal(m1.attempts_per_shot, 1.5);
    assert.equal(m1.escapes, 0);
    assert.equal(m1.user_touches, 3);
    assert.deepEqual(m1.credits_per_sec, { value: null, reason: 'UNKNOWN' });

    // Case 2: Readable numeric credits (35 credits over 10s => 3.5) + escapes.jsonl with 2 rows + --write
    writeFileSync(
      join(filmDir, 'orders.jsonl'),
      [
        JSON.stringify({ type: 'order', order_id: 'o1', service: 'mivo', shot: 'S06', step: 'keyframe' }),
        JSON.stringify({ type: 'collect', source: 'collect', order_id: 'o1', shot: 'S06', step: 'keyframe', credits: 15, files: [] }),
        JSON.stringify({ type: 'order', order_id: 'o2', service: 'mivo', shot: 'S07', step: 'video', duration_sec: 5 }),
        JSON.stringify({ type: 'collect', source: 'collect', order_id: 'o2', shot: 'S07', step: 'video', credits: 20, files: [] }),
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      join(libDir, 'data', 'escapes.jsonl'),
      [
        JSON.stringify({ shot: 'S06', defect: 'props_continuity' }),
        JSON.stringify({ shot: 'S07', defect: 'hands_count' }),
      ].join('\n') + '\n',
      'utf8',
    );

    const r2 = runVs(['metrics', '--film', filmDir, '--lib', libDir, '--write', '--json'], tmp.env);
    assert.equal(r2.status, 0, r2.stderr);
    const m2 = JSON.parse(r2.stdout);

    assert.equal(m2.credits_per_sec, 3.5);
    assert.equal(m2.escapes, 2);
    assert.equal(m2.attempts_per_shot, 1);
    assert.equal(m2.user_touches, 3);

    const written = readFileSync(join(libDir, 'data', 'metrics.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/);
    assert.equal(written.length, 1);
    assert.equal(JSON.parse(written[0]).credits_per_sec, 3.5);
  } finally {
    tmp.cleanup();
  }
});

test('P1-2 & P2-2 regressions: metrics --write fails when library dir is unconfigured, and metrics fails on corrupt local-values.json', () => {
  const tmp = createTempEnv('vs-metrics-reg-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

    // Unconfigured local-values -> --write must fail with exit 1 instead of silently skipping write
    const missingCfg = join(tmp.root, 'does-not-exist.json');
    const envMissing = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: missingCfg };
    delete envMissing.VIDEO_STUDIO_LIB_DIR;
    const rMissing = runVs(['metrics', '--film', filmDir, '--write', '--json'], envMissing);
    assert.equal(rMissing.status, 1);
    const pMissing = JSON.parse(rMissing.stdout);
    assert.equal(pMissing.ok, false);
    assert.equal(pMissing.code, 'MISSING_LOCAL_KEY');

    // Corrupt local-values.json -> metrics (even read-only) must fail with INVALID_LOCAL_CONFIG
    const badCfg = join(tmp.root, 'local-values.json');
    writeFileSync(badCfg, '{corrupt json', 'utf8');
    const envCorrupt = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: badCfg };
    delete envCorrupt.VIDEO_STUDIO_LIB_DIR;
    const rCorrupt = runVs(['metrics', '--film', filmDir, '--json'], envCorrupt);
    assert.equal(rCorrupt.status, 1);
    const pCorrupt = JSON.parse(rCorrupt.stdout);
    assert.equal(pCorrupt.ok, false);
    assert.equal(pCorrupt.code, 'INVALID_LOCAL_CONFIG');
  } finally {
    tmp.cleanup();
  }
});
