import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';

function snapshotDirHashes(rootDir) {
  const manifest = {};
  function walk(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, ent.name);
      const rel = relative(rootDir, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        manifest[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
      }
    }
  }
  walk(rootDir);
  return manifest;
}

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

test('SC1 synthetic film computes all new baseline metrics accurately while keeping legacy 5 metrics unchanged', () => {
  const tmp = createTempEnv('vs-metrics-sc1-');
  try {
    const filmDir = join(tmp.root, 'film');
    const libDir = join(tmp.root, 'lib');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    mkdirSync(join(libDir, 'data'), { recursive: true });

    // 4 shots total (duration_sec = 40): S01(10s), S02(6s), S03(12s), S04(12s)
    const film = JSON.parse(readFileSync(join(filmDir, 'film.json'), 'utf8'));
    film.duration_sec = 40;
    writeFileSync(join(filmDir, 'film.json'), JSON.stringify(film, null, 2));
    const shotsDoc = JSON.parse(readFileSync(join(filmDir, 'shots.json'), 'utf8'));
    const baseShot = shotsDoc.shots[0];
    shotsDoc.shots = [
      { ...baseShot, id: 'S01', duration_sec: 10 },
      { ...baseShot, id: 'S02', duration_sec: 6 },
      { ...baseShot, id: 'S03', duration_sec: 12 },
      { ...baseShot, id: 'S04', duration_sec: 12 },
    ];
    writeFileSync(join(filmDir, 'shots.json'), JSON.stringify(shotsDoc, null, 2));

    // Window: 2026-12-30T00:00Z to 2027-01-01T00:00Z (exactly 2.0 days)
    // S01: keyframe v1 pass (in window) -> video v2 final pass on 12-30 (10s) -> video v3 final pass on 12-31 (duplicate shot pass must NOT double count)
    // S02: keyframe v1 fail -> keyframe v2 pass -> video v3 sample pass (ignored) -> video v4 final pass on 12-31 (6s)
    // S03: video v1 needs_human [program] at 2026-12-30T10:00Z -> pending 38h (>24h) as of 2027-01-01T00:00Z
    // S04: video v2 fail with a pending program prompt at 2026-12-31T12:00Z -> pending 12h (<=24h)
    //      plus keyframe v2 needs_human [program] resolved by program-dispositions.jsonl (must NOT be counted as pending)
    //      plus video v0 final pass BEFORE window at 2026-12-29T12:00Z (excluded from window passed_sec_per_day, still counted by legacy first_pass_rate_video!)

    const imgS01A = 'a'.repeat(64);
    const imgS02A = 'b'.repeat(64);
    const vidS01 = 'c'.repeat(64);
    const vidS02 = 'd'.repeat(64);

    // S01 v1 (keyframe pass, 2 sessions on imgS01A: 1 valid, 1 invalid canary_only)
    mkdirSync(join(filmDir, 'qc', 'S01', 'v1'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S01', 'v1', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S01',
        attempt: 1,
        kind: 'keyframe',
        stage: 'final',
        result: 'pass',
        pack_id: 'p-s01-1',
        inputs: [{ file: 'shots/S01/v1/first.png', sha256: imgS01A }],
        recorded_at: '2026-12-30T02:00:00Z',
        defects: [],
      }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'S01', 'v1', 'vision-records.jsonl'),
      [
        JSON.stringify({
          seq: 1,
          pack_id: 'p-s01-1',
          file: 'vision-1.json',
          sha256: '9'.repeat(64),
          valid: false,
          reasons: ['CANARY_MISSED'],
          canary: 'missed',
          route: 'video-qc',
          verifier_session: 'fixture::sess-1',
          recorded_at: '2026-12-30T01:30:00Z',
        }),
        // Re-record of exact same paper/session -> must be deduplicated from first-invalid count!
        JSON.stringify({
          seq: 2,
          pack_id: 'p-s01-1',
          file: 'vision-2.json',
          sha256: '9'.repeat(64),
          valid: true,
          reasons: [],
          canary: 'caught',
          route: 'video-qc',
          crew: { qc: { session_id: 'sess-1' } },
          recorded_at: '2026-12-30T01:35:00Z',
        }),
        JSON.stringify({
          seq: 3,
          pack_id: 'p-s01-1',
          file: 'vision-3.json',
          sha256: '9'.repeat(64),
          valid: true,
          reasons: [],
          canary: 'caught',
          route: 'video-qc-b',
          verifier_session: 'sess-2',
          recorded_at: '2026-12-30T01:50:00Z',
        }),
      ].join('\n') + '\n',
    );

    // S01 v2 (video final pass on 12-30, 1 session on vidS01: valid)
    mkdirSync(join(filmDir, 'qc', 'S01', 'v2'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S01', 'v2', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S01',
        attempt: 2,
        kind: 'video',
        stage: 'final',
        result: 'pass',
        pack_id: 'p-s01-2',
        inputs: [{ file: 'shots/S01/v2/draft.mp4', sha256: vidS01 }],
        recorded_at: '2026-12-29T22:00:00-08:00', // 12-30 06:00 UTC, inside the window
        defects: [],
      }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'S01', 'v2', 'vision-records.jsonl'),
      JSON.stringify({
        seq: 1,
        pack_id: 'p-s01-2',
        file: 'vision-1.json',
        valid: true,
        reasons: [],
        canary: 'caught',
        verifier_session: 'sess-3',
        recorded_at: '2026-12-30T05:50:00Z',
      }) + '\n',
    );

    // S01 v3 (duplicate video final pass on 12-31, must NOT double-count 10s)
    mkdirSync(join(filmDir, 'qc', 'S01', 'v3'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S01', 'v3', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S01',
        attempt: 3,
        kind: 'video',
        stage: 'final',
        result: 'pass',
        pack_id: 'p-s01-3',
        inputs: [{ file: 'shots/S01/v2/draft.mp4', sha256: vidS01 }],
        recorded_at: '2026-12-31T08:00:00Z',
        defects: [],
      }),
    );

    // S02 v1 (keyframe fail on imgS02A, 2 sessions: 1 invalid format_only, 1 invalid both)
    mkdirSync(join(filmDir, 'qc', 'S02', 'v1'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S02', 'v1', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S02',
        attempt: 1,
        kind: 'keyframe',
        stage: 'final',
        result: 'fail',
        pack_id: 'p-s02-1',
        inputs: [{ file: 'shots/S02/v1/first.png', sha256: imgS02A }],
        recorded_at: '2026-12-30T08:00:00Z',
        defects: ['style_drift'],
      }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'S02', 'v1', 'vision-records.jsonl'),
      [
        JSON.stringify({
          seq: 1,
          pack_id: 'p-s02-1',
          file: 'vision-1.json',
          valid: false,
          reasons: ['BAD_SCHEMA'],
          canary: 'missed', // Malformed JSON never reached the canary check.
          verifier_session: 'sess-4',
          recorded_at: '2026-12-30T07:30:00Z',
        }),
        JSON.stringify({
          seq: 2,
          pack_id: 'p-s02-1',
          file: 'vision-2.json',
          valid: false,
          reasons: ['CANARY_MISSED', 'BAD_SCHEMA'],
          canary: 'missed',
          verifier_session: 'sess-5',
          recorded_at: '2026-12-30T07:45:00Z',
        }),
      ].join('\n') + '\n',
    );

    // S02 v2 (keyframe pass on SAME imgS02A with 2 new sessions -> total 4 sessions on imgS02A!)
    mkdirSync(join(filmDir, 'qc', 'S02', 'v2'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S02', 'v2', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S02',
        attempt: 2,
        kind: 'keyframe',
        stage: 'final',
        result: 'pass',
        pack_id: 'p-s02-2',
        inputs: [{ file: 'shots/S02/v1/first.png', sha256: imgS02A }],
        recorded_at: '2026-12-30T10:00:00Z',
        defects: [],
      }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'S02', 'v2', 'vision-records.jsonl'),
      [
        JSON.stringify({
          seq: 1,
          pack_id: 'p-s02-2',
          file: 'vision-1.json',
          valid: true,
          reasons: [],
          canary: 'caught',
          verifier_session: 'sess-6',
          recorded_at: '2026-12-30T09:30:00Z',
        }),
        JSON.stringify({
          seq: 2,
          pack_id: 'p-s02-2',
          file: 'vision-2.json',
          valid: true,
          reasons: [],
          canary: 'caught',
          verifier_session: 'sess-7',
          recorded_at: '2026-12-30T09:45:00Z',
        }),
      ].join('\n') + '\n',
    );

    // S02 v3 (video sample pass -> ignored by passed_sec_per_day, counted by legacy first_pass_rate_video)
    mkdirSync(join(filmDir, 'qc', 'S02', 'v3'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S02', 'v3', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S02',
        attempt: 3,
        kind: 'video',
        stage: 'sample',
        result: 'pass',
        pack_id: 'p-s02-3',
        recorded_at: '2026-12-30T12:00:00Z',
        defects: [],
      }),
    );

    // S02 v4 (video final pass on 12-31, 6s, 1 session on vidS02: valid)
    mkdirSync(join(filmDir, 'qc', 'S02', 'v4'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S02', 'v4', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S02',
        attempt: 4,
        kind: 'video',
        stage: 'final',
        result: 'pass',
        pack_id: 'p-s02-4',
        inputs: [{ file: 'shots/S02/v4/draft.mp4', sha256: vidS02 }],
        recorded_at: '2026-12-31T14:00:00Z',
        defects: [],
      }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'S02', 'v4', 'vision-records.jsonl'),
      JSON.stringify({
        seq: 1,
        pack_id: 'p-s02-4',
        file: 'vision-1.json',
        valid: true,
        reasons: [],
        canary: 'caught',
        verifier_session: 'sess-8',
        recorded_at: '2026-12-31T13:50:00Z',
      }) + '\n',
    );

    // S03 v1 (video needs_human [program], pending 38h > 24h)
    mkdirSync(join(filmDir, 'qc', 'S03', 'v1'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S03', 'v1', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S03',
        attempt: 1,
        kind: 'video',
        stage: 'final',
        result: 'needs_human',
        needs_human: ['program'],
        pack_id: 'p-s03-1',
        program_prompts: {
          resolved: false,
          prompts: [{ prompt_id: 'a', status: 'disposed' }, { prompt_id: 'b', status: 'pending' }],
        },
        recorded_at: '2026-12-30T10:00:00Z',
        defects: [],
      }),
    );

    // S04 v1 (video final pass BEFORE window -> excluded from window passed_sec)
    mkdirSync(join(filmDir, 'qc', 'S04', 'v1'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S04', 'v1', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S04',
        attempt: 1,
        kind: 'video',
        stage: 'final',
        result: 'pass',
        pack_id: 'p-s04-1',
        recorded_at: '2026-12-29T12:00:00Z',
        defects: [],
      }),
    );
    // S04 v2 (a confirmed defect and a remaining pending prompt)
    mkdirSync(join(filmDir, 'qc', 'S04', 'v2'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S04', 'v2', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S04',
        attempt: 2,
        kind: 'video',
        stage: 'final',
        result: 'fail',
        program_prompts: { resolved: false, prompts: [{ prompt_id: 'c', status: 'pending' }] },
        needs_human: ['program'],
        pack_id: 'p-s04-2',
        recorded_at: '2026-12-31T12:00:00Z',
        defects: [{ type: 'flicker' }],
      }),
    );
    // S04 v3 (keyframe needs_human [program] BUT disposed in qc/program-dispositions.jsonl before until)
    mkdirSync(join(filmDir, 'qc', 'S04', 'v3'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S04', 'v3', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S04',
        attempt: 3,
        kind: 'keyframe',
        stage: 'final',
        result: 'needs_human',
        needs_human: ['program'],
        pack_id: 'p-s04-3',
        program_prompts: { prompt_ids: ['pp-1'] },
        recorded_at: '2026-12-30T05:00:00Z',
        defects: [],
      }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'program-dispositions.jsonl'),
      JSON.stringify({
        type: 'program_prompt_disposition', shot: 'S03', attempt: 1, pack_id: 'p-s03-1',
        prompt_id: 'a', recorded_at: '2026-12-30T11:00:00Z',
      }) + '\n' +
      JSON.stringify({
        type: 'program_prompt_disposition',
        shot: 'S04',
        attempt: 3,
        pack_id: 'p-s04-3',
        prompt_id: 'pp-1',
        disposed_at: '2026-12-30T09:00:00Z',
      }) + '\n',
    );

    // Orders:
    // - S01 order at 2026-12-30T00:00Z (collect 20 credits) -> start-to-pass = 6.0h
    // - S02 order at 2026-12-31T04:00Z (collect 20 credits) -> start-to-pass = 10.0h -> median = 8.0h
    // - 2 import_void in window, 1 collect_correction in window, 1 quarantined collect in window
    // - 1 uncollected order without platform_order_id created 2026-12-31T10:00Z (>2h before 2027-01-01T00:00Z) -> unknown_acceptance = 1
    // - 1 uncollected order created 2026-12-31T23:00Z (only 1h before until) -> NOT unknown_acceptance
    // - 1 fail in window -> failed = 1
    writeFileSync(
      join(filmDir, 'orders.jsonl'),
      [
        JSON.stringify({ type: 'order', order_id: 'o-s01', platform_order_id: 'p-o-s01', service: 'mivo', shot: 'S01', version: 1, step: 'video', duration_sec: 10, created_at: '2026-12-30T00:00:00Z' }),
        JSON.stringify({ type: 'collect', source: 'collect', order_id: 'o-s01', platform_order_id: 'p-o-s01', service: 'mivo', shot: 'S01', version: 1, step: 'video', credits: 20, files: [{ path: 'shots/S01/v1/old.mp4', sha256: 'e'.repeat(64) }], collected_at: '2026-12-30T01:00:00Z' }),
        JSON.stringify({ type: 'order', order_id: 'o-s02', service: 'mivo', shot: 'S02', step: 'video', duration_sec: 6, created_at: '2026-12-31T04:00:00Z' }),
        JSON.stringify({ type: 'collect', source: 'collect', order_id: 'o-s02', service: 'mivo', shot: 'S02', step: 'video', credits: 20, files: [], collected_at: '2026-12-31T05:00:00Z' }),
        JSON.stringify({ type: 'import_void', shot: 'S01', voided_at: '2026-12-30T04:00:00Z' }),
        JSON.stringify({ type: 'import_void', shot: 'S02', voided_at: '2026-12-30T05:00:00Z' }),
        JSON.stringify({
          type: 'collect_correction',
          order_id: 'o-s01',
          platform_order_id: 'p-o-s01',
          shot: 'S01',
          version: 1,
          step: 'video',
          replaced_files: [{ path: 'shots/S01/v1/old.mp4', sha256: 'e'.repeat(64) }],
          files: [{ path: 'shots/S01/v1/fixed.mp4', sha256: 'f'.repeat(64) }],
          corrected_at: '2026-12-30T06:30:00Z',
        }),
        JSON.stringify({ type: 'order', order_id: 'o-mj-q', service: 'mj-web', shot: 'S03', step: 'keyframe', created_at: '2026-12-30T07:00:00Z' }),
        JSON.stringify({ type: 'collect', order_id: 'o-mj-q', service: 'mj-web', shot: 'S03', step: 'keyframe', quarantine: 'ACTUAL_INPUT_MISMATCH', files: [], collected_at: '2026-12-30T07:10:00Z' }),
        JSON.stringify({ type: 'order', order_id: 'o-unk-1', service: 'mj-web', shot: 'S03', step: 'keyframe', created_at: '2026-12-31T10:00:00Z' }),
        JSON.stringify({ type: 'order', order_id: 'o-fresh', service: 'mj-web', shot: 'S04', step: 'keyframe', created_at: '2026-12-31T23:00:00Z' }),
        JSON.stringify({ type: 'fail', order_id: 'o-fail-1', shot: 'S04', failed_at: '2026-12-31T15:00:00Z' }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Events file (JSONL): includes 1 out-of-window event that must be excluded
    const eventsFile = join(tmp.root, 'events.jsonl');
    writeFileSync(
      eventsFile,
      [
        JSON.stringify({ at: '2026-12-29T23:00:00Z', kind: 'turn', role: 'lead', count: 99 }),
        JSON.stringify({ at: '2026-12-30T01:00:00Z', kind: 'turn', role: 'lead', count: 10 }),
        JSON.stringify({ at: '2026-12-30T02:00:00Z', kind: 'turn', role: 'segment', count: 20 }),
        JSON.stringify({ at: '2026-12-30T03:00:00Z', kind: 'turn', role: 'qc_worker', count: 2 }),
        JSON.stringify({ at: '2026-12-30T04:00:00Z', kind: 'wake', role: 'segment', count: 8, noop: true }),
        JSON.stringify({ at: '2026-12-30T05:00:00Z', kind: 'wake', role: 'lead', count: 2, noop: false }),
        JSON.stringify({ at: '2026-12-31T01:00:00Z', kind: 'user_nudge', count: 3 }),
        JSON.stringify({ at: '2026-12-31T02:00:00Z', kind: 'lead_intervention', count: 4 }),
      ].join('\n') + '\n',
      'utf8',
    );

    const res = runVs(
      [
        'metrics',
        '--film',
        filmDir,
        '--lib',
        libDir,
        '--since',
        '2026-12-30T00:00Z',
        '--until',
        '2027-01-01T00:00Z',
        '--events',
        eventsFile,
        '--json',
      ],
      tmp.env,
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const m = JSON.parse(res.stdout);

    // Existing 5 metrics remain unchanged by window/new metrics
    assert.equal(m.shot_count, 4);
    assert.equal(m.duration_sec, 40);
    assert.equal(m.first_pass_rate_keyframe, 0.25); // S01 passes v1; S02 fails v1; S03/S04 no keyframe pass on v1
    assert.equal(m.first_pass_rate_video, 0.75); // S01 v2 pass, S02 v3 pass, S04 v1 pass
    assert.equal(m.attempts_per_shot, 1.25); // 5 order rows / 4 shots
    assert.equal(m.credits_per_sec, 1); // 40 credits / 40s
    assert.equal(m.escapes, 0);
    assert.equal(m.user_touches, 0);

    // Window & passed_sec_per_day: 16s over 2.0 days = 8 sec/day
    assert.equal(m.window.days, 2);
    assert.equal(m.passed_sec_per_day, 8);
    assert.equal(m.baseline.passed.total_sec, 16);
    assert.equal(m.baseline.passed.share_of_film, 0.4);
    assert.deepEqual(m.baseline.passed.shots, ['S01', 'S02']);
    assert.deepEqual(m.baseline.passed.by_day, { '2026-12-30': 10, '2026-12-31': 6 });
    assert.equal(m.baseline.shot_start_to_pass_hours.median, 8);

    // Move the lower bound past S01's first order, but before its final pass.
    const later = runVs(['metrics', '--film', filmDir, '--lib', libDir, '--since', '2026-12-30T03:00Z',
      '--until', '2027-01-01T00:00Z', '--json'], tmp.env);
    assert.equal(later.status, 0, later.stderr || later.stdout);
    const laterBaseline = JSON.parse(later.stdout).baseline;
    const elapsed = laterBaseline.shot_start_to_pass_hours;
    assert.equal(elapsed.rows.find((row) => row.shot === 'S01').hours, 6);
    assert.equal(elapsed.median, 8);
    assert.equal(laterBaseline.events.user_nudges_per_passed_sec, null);

    // qc_first_invalid_rate: 8 distinct first papers (5 valid, 3 invalid: 1 canary_only, 1 format_only, 1 both) -> 3/8 = 0.375
    assert.equal(m.qc_first_invalid_rate, 0.375);
    assert.equal(m.baseline.qc_first_invalid.total_first, 8);
    assert.equal(m.baseline.qc_first_invalid.valid_first, 5);
    assert.equal(m.baseline.qc_first_invalid.invalid_first, 3);
    assert.equal(m.baseline.qc_first_invalid.canary_only, 1);
    assert.equal(m.baseline.qc_first_invalid.format_only, 1);
    assert.equal(m.baseline.qc_first_invalid.both, 1);

    // Sessions per image: imgS01A=2, vidS01=1, imgS02A=4, vidS02=1 -> sorted [1, 1, 2, 4] -> median=1.5, max=4
    // Keyframe-only images: imgS01A=2, imgS02A=4 -> median=3, max=4
    assert.equal(m.qc_sessions_per_image.count, 4);
    assert.equal(m.qc_sessions_per_image.median, 1.5);
    assert.equal(m.qc_sessions_per_image.max, 4);
    assert.equal(m.qc_sessions_per_image.by_keyframe_only.count, 2);
    assert.equal(m.qc_sessions_per_image.by_keyframe_only.median, 3);
    assert.equal(m.qc_sessions_per_image.by_keyframe_only.max, 4);

    // Sessions per shot: S01=3 (sess-1..3), S02=5 (sess-4..8) -> median=4, max=5
    assert.equal(m.qc_sessions_per_shot.count, 2);
    assert.equal(m.qc_sessions_per_shot.median, 4);
    assert.equal(m.qc_sessions_per_shot.max, 5);

    // Program prompt pending: S03 (38h, >24h), S04 video (12h, <=24h); S04 keyframe disposed -> excluded
    assert.equal(m.program_prompt_pending.pending_count, 2);
    assert.equal(m.program_prompt_pending.over_24h_count, 1);
    assert.equal(m.program_prompt_pending.max_hours, 38);
    assert.equal(m.program_prompt_pending.median_hours, 25);

    // Order errors: 2 import_void + 1 collect_correction + 1 unknown_acceptance + 1 quarantined = 5; failed = 1
    assert.equal(m.order_errors.import_void, 2);
    assert.equal(m.order_errors.collect_correction, 1);
    assert.equal(m.order_errors.unknown_acceptance, 1);
    assert.equal(m.order_errors.quarantined, 1);
    assert.equal(m.order_errors.total, 5);
    assert.equal(m.order_errors.failed, 1);

    // Events: turns=32 (32/16=2/s), wakes=10 (8 noop => 0.8, 10/16=0.63/s), user_nudges=3, lead_interventions=4 (4/16=0.25/s)
    assert.equal(m.baseline.events.provided, true);
    assert.equal(m.baseline.events.events_in_window, 7);
    assert.equal(m.baseline.events.turns, 32);
    assert.deepEqual(m.baseline.events.turns_by_role, { lead: 10, segment: 20, qc_worker: 2, other: 0 });
    assert.equal(m.baseline.events.wakes, 10);
    assert.equal(m.baseline.events.noop_wakes, 8);
    assert.equal(m.baseline.events.noop_wake_rate, 0.8);
    assert.equal(m.baseline.events.user_nudges, 3);
    assert.equal(m.baseline.events.lead_interventions, 4);
    assert.equal(m.baseline.events.turns_per_passed_sec, 2);
    assert.equal(m.baseline.events.wakes_per_passed_sec, 0.63);
    assert.equal(m.baseline.events.user_nudges_per_passed_sec, 0.19);
    assert.equal(m.baseline.events.lead_interventions_per_passed_sec, 0.25);

    // Also verify plain text output succeeds and includes new metrics
    const textRes = runVs(
      [
        'metrics',
        '--film',
        filmDir,
        '--lib',
        libDir,
        '--since',
        '2026-12-30T00:00Z',
        '--until',
        '2027-01-01T00:00Z',
        '--events',
        eventsFile,
      ],
      tmp.env,
    );
    assert.equal(textRes.status, 0, textRes.stderr);
    assert.match(textRes.stdout, /passed_sec_per_day=8/);
    assert.match(textRes.stdout, /qc_first_invalid_rate=37\.50%/);
    assert.match(textRes.stdout, /events turns=32 wakes=10 user_nudges=3 lead_interventions=4/);
    assert.match(textRes.stdout, /user_nudges_per_passed_sec=0\.19/);
  } finally {
    tmp.cleanup();
  }
});

test('SC2 supports both legacy text-based and new choice-based answer formats and never modifies film directory (SHA-256 unchanged)', () => {
  const tmp = createTempEnv('vs-metrics-sc2-');
  try {
    const filmDir = join(tmp.root, 'film');
    const libDir = join(tmp.root, 'lib');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    mkdirSync(join(libDir, 'data'), { recursive: true });

    // S06 v1: OLD answer format (free-text basis/note, no choice_version) stored via report.json vision[] ONLY (no vision-records.jsonl)
    mkdirSync(join(filmDir, 'qc', 'S06', 'v1'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S06', 'v1', 'vision-1.json'),
      JSON.stringify({
        pack_id: 'legacy-pack',
        answers: [{ id: 'Q1', verdict: 'not_applicable', basis: '画面里没有茶杯，该句描述的是下一刻动作', note: '旧版文字依据' }],
      }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'S06', 'v1', 'vision-2.json'),
      JSON.stringify({
        pack_id: 'legacy-pack',
        answers: [{ id: 'Q1', verdict: 'not_applicable', basis: '不适用', note: '' }],
      }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'S06', 'v1', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S06',
        attempt: 1,
        kind: 'keyframe',
        stage: 'final',
        result: 'pass',
        pack_id: 'legacy-pack',
        recorded_at: '2026-12-30T03:00:00Z',
        inputs: [{ file: 'shots/S06/v1/first.png', sha256: '1'.repeat(64) }],
        vision: [
          { file: 'vision-1.json', valid: true, canary: 'caught', route: 'video-qc' },
          { file: 'vision-2.json', valid: false, invalid_reason: 'BAD_SCHEMA', canary: 'not_checked', route: 'video-qc' },
        ],
        defects: [],
      }),
    );

    // S07 v1: NEW answer format (choice_version: 1 numbered basis) recorded in vision-records.jsonl + report.json
    mkdirSync(join(filmDir, 'qc', 'S07', 'v1'), { recursive: true });
    writeFileSync(
      join(filmDir, 'qc', 'S07', 'v1', 'vision-1.json'),
      JSON.stringify({
        pack_id: 'new-pack',
        choice_version: 1,
        answers: [
          {
            id: 'Q1',
            verdict: 'not_applicable',
            basis: { sentence_id: 'S1', moment_id: 'M2', reference_id: 'R1', object_ids: ['O1'] },
            note: '',
          },
        ],
      }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'S07', 'v1', 'vision-2.json'),
      JSON.stringify({
        pack_id: 'new-pack',
        choice_version: 1,
        answers: [{ id: 'Q1', verdict: 'pass', note: '' }],
      }),
    );
    writeFileSync(
      join(filmDir, 'qc', 'S07', 'v1', 'vision-records.jsonl'),
      [
        JSON.stringify({
          seq: 1,
          pack_id: 'new-pack',
          file: 'vision-1.json',
          valid: true,
          reasons: [],
          canary: 'caught',
          route: 'video-qc',
          verifier_session: 'new-s1',
          recorded_at: '2026-12-30T04:00:00Z',
        }),
        JSON.stringify({
          seq: 2,
          pack_id: 'new-pack',
          file: 'vision-2.json',
          valid: false,
          reasons: ['CANARY_MISSED'],
          canary: 'missed',
          route: 'video-qc-b',
          verifier_session: 'new-s2',
          recorded_at: '2026-12-30T04:10:00Z',
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(filmDir, 'qc', 'S07', 'v1', 'report.json'),
      JSON.stringify({
        schema: 1,
        shot: 'S07',
        attempt: 1,
        kind: 'keyframe',
        stage: 'final',
        result: 'fail',
        pack_id: 'new-pack',
        recorded_at: '2026-12-30T04:15:00Z',
        inputs: [{ file: 'shots/S07/v1/first.png', sha256: '2'.repeat(64) }],
        vision: [
          { file: 'vision-1.json', valid: true, canary: 'caught', route: 'video-qc' },
          { file: 'vision-2.json', valid: false, invalid_reason: 'CANARY_MISSED', canary: 'missed', route: 'video-qc-b' },
        ],
        defects: ['hands_count'],
      }),
    );

    const eventsJson = join(tmp.root, 'events.json');
    writeFileSync(
      eventsJson,
      JSON.stringify({
        schema: 1,
        events: [
          { at: '2026-12-30T03:00:00Z', kind: 'turn', role: 'lead', count: 3 },
          { at: '2026-12-30T03:30:00Z', kind: 'wake', role: 'segment', count: 2, noop: true },
        ],
      }),
    );

    const beforeManifest = snapshotDirHashes(filmDir);

    const res = runVs(
      [
        'metrics',
        '--film',
        filmDir,
        '--lib',
        libDir,
        '--since',
        '2026-12-30T00:00Z',
        '--until',
        '2026-12-31T00:00Z',
        '--events',
        eventsJson,
        '--json',
      ],
      tmp.env,
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const m = JSON.parse(res.stdout);

    // 4 papers total (2 old-format + 2 new-format): 2 valid, 2 invalid -> 0.5
    assert.equal(m.qc_first_invalid_rate, 0.5);
    assert.equal(m.baseline.qc_first_invalid.total_first, 4);
    assert.equal(m.baseline.qc_first_invalid.valid_first, 2);
    assert.equal(m.baseline.qc_first_invalid.invalid_first, 2);
    assert.equal(m.baseline.qc_first_invalid.format_only, 1);
    assert.equal(m.baseline.qc_first_invalid.canary_only, 1);
    assert.equal(m.baseline.qc_first_invalid.anonymous_papers, 2);
    assert.equal(m.qc_sessions_per_image.median, 2);
    assert.equal(m.qc_sessions_per_shot.median, 2);
    assert.equal(m.baseline.events.turns, 3);
    assert.equal(m.baseline.events.wakes, 2);
    assert.equal(m.baseline.events.user_nudges_per_passed_sec, null);

    // Per-file SHA-256 of film directory must be byte-for-byte identical
    const afterManifest = snapshotDirHashes(filmDir);
    assert.deepEqual(afterManifest, beforeManifest);
  } finally {
    tmp.cleanup();
  }
});

test('events privacy & validation guards reject session body fields, symlinks, and invalid time windows', () => {
  const tmp = createTempEnv('vs-metrics-guards-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

    // 1. Events containing session message prose must be rejected and never leaked in output
    const secretText = 'PRIVATE_SESSION_TRANSCRIPT_DO_NOT_LEAK_9981';
    const leakyEvents = join(tmp.root, 'leaky.jsonl');
    writeFileSync(
      leakyEvents,
      JSON.stringify({ at: '2026-12-30T01:00:00Z', kind: 'turn', text: secretText }) + '\n',
      'utf8',
    );
    const rLeaky = runVs(['metrics', '--film', filmDir, '--events', leakyEvents, '--json'], tmp.env);
    assert.equal(rLeaky.status, 3);
    assert.equal(JSON.parse(rLeaky.stdout).code, 'EVENTS_FORBIDDEN_FIELD');
    assert.ok(!rLeaky.stdout.includes(secretText));
    assert.ok(!rLeaky.stderr.includes(secretText));

    // 2. Wrapper object with extra forbidden field must be rejected
    const leakyWrapper = join(tmp.root, 'leaky-wrapper.json');
    writeFileSync(
      leakyWrapper,
      JSON.stringify({ schema: 1, events: [], raw_messages: [secretText] }),
      'utf8',
    );
    const rWrap = runVs(['metrics', '--film', filmDir, '--events', leakyWrapper, '--json'], tmp.env);
    assert.equal(rWrap.status, 3);
    assert.equal(JSON.parse(rWrap.stdout).code, 'EVENTS_FORBIDDEN_FIELD');
    assert.ok(!rWrap.stdout.includes(secretText));

    // 3. Symlink --events file must be rejected
    const realEvents = join(tmp.root, 'ok.jsonl');
    writeFileSync(realEvents, JSON.stringify({ at: '2026-12-30T01:00:00Z', kind: 'turn' }) + '\n');
    const symEvents = join(tmp.root, 'sym.jsonl');
    symlinkSync(realEvents, symEvents);
    const rSym = runVs(['metrics', '--film', filmDir, '--events', symEvents, '--json'], tmp.env);
    assert.equal(rSym.status, 3);
    assert.equal(JSON.parse(rSym.stdout).code, 'INVALID_EVENTS_FILE');

    // 4. Invalid --since / --until window
    const rOrder = runVs(
      ['metrics', '--film', filmDir, '--since', '2027-01-01T00:00Z', '--until', '2026-12-30T00:00Z', '--json'],
      tmp.env,
    );
    assert.equal(rOrder.status, 1);
    assert.equal(JSON.parse(rOrder.stdout).code, 'INVALID_TIME_WINDOW');

    const rBadDate = runVs(['metrics', '--film', filmDir, '--since', '2026-02-30T00:00Z', '--json'], tmp.env);
    assert.equal(rBadDate.status, 1);
    assert.equal(JSON.parse(rBadDate.stdout).code, 'INVALID_TIME');
  } finally {
    tmp.cleanup();
  }
});

test('events errors never echo malformed JSON, input keys or field values', () => {
  const tmp = createTempEnv('vs-metrics-redaction-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const file = join(tmp.root, 'events.json');
    const marker = 'PRIVATE_SENTINEL';
    const cases = [
      [marker, 'INVALID_EVENTS_FILE'],
      ['[' + marker, 'INVALID_EVENTS_FILE'],
      [JSON.stringify({ at: marker, kind: 'turn' }), 'INVALID_TIME'],
      [JSON.stringify({ schema: marker, events: [] }), 'INVALID_EVENTS_FILE'],
      [JSON.stringify({ [marker]: true }), 'EVENTS_FORBIDDEN_FIELD'],
      [JSON.stringify({ [marker]: true, events: [] }), 'EVENTS_FORBIDDEN_FIELD'],
    ];
    for (const [input, code] of cases) {
      writeFileSync(file, input);
      const res = runVs(['metrics', '--film', filmDir, '--events', file, '--json'], tmp.env);
      assert.notEqual(res.status, 0);
      assert.equal(JSON.parse(res.stdout).code, code);
      assert.doesNotMatch(res.stdout + res.stderr, /PRIVATE/);
    }
  } finally {
    tmp.cleanup();
  }
});

test('D33 synthetic window checks five independent metrics without substituting for the SC3 replica', () => {
  const tmp = createTempEnv('vs-metrics-d33-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const shotsFile = join(filmDir, 'shots.json');
    const doc = JSON.parse(readFileSync(shotsFile, 'utf8'));
    // 37 seconds over 63 h 09 min = 14.06 seconds/day. 11 of 28 papers are invalid.
    doc.shots = [10, 12, 15].map((duration_sec, i) => ({ ...doc.shots[0], id: 'S0' + (i + 1), duration_sec }));
    writeFileSync(shotsFile, JSON.stringify(doc));
    const recorded_at = '2026-12-30T02:00:00Z';
    let papers = 0;
    function record(shot, attempt, hash, count) {
      const dir = join(filmDir, 'qc', shot, 'v' + attempt);
      mkdirSync(dir, { recursive: true });
      const inputs = [{ file: 'frame-' + attempt + '.png', sha256: hash.repeat(64) }];
      writeFileSync(join(dir, 'report.json'), JSON.stringify({
        schema: 1, shot, attempt, recorded_at, inputs, kind: 'keyframe', result: 'fail',
      }));
      const rows = Array.from({ length: count }, (_, i) => {
        papers += 1;
        return JSON.stringify({
          seq: i + 1, recorded_at, verifier_session: 'synthetic-' + papers, valid: papers > 11,
        });
      });
      writeFileSync(join(dir, 'vision-records.jsonl'), rows.join('\n'));
    }
    // Reuse the same hash across shots, and across two attempts with different paths in S03.
    record('S01', 1, 'a', 1);
    record('S01', 2, 'b', 2);
    record('S02', 1, 'a', 3);
    record('S02', 2, 'b', 4);
    record('S03', 1, 'a', 9);
    record('S03', 2, 'a', 9);
    for (const { id: shot } of doc.shots) {
      const dir = join(filmDir, 'qc', shot, 'v3');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'report.json'), JSON.stringify({
        schema: 1, shot, attempt: 3, recorded_at, kind: 'video', stage: 'final', result: 'pass',
      }));
    }
    const res = runVs(['metrics', '--film', filmDir, '--since', '2026-12-29T20:57Z',
      '--until', '2027-01-01T12:06Z', '--json'], tmp.env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const m = JSON.parse(res.stdout);
    assert.equal(m.baseline.passed.total_sec, 37);
    assert.equal(m.baseline.qc_first_invalid.invalid_first, 11);
    assert.equal(m.baseline.qc_first_invalid.total_first, 28);
    assert.equal(m.qc_sessions_per_image.count, 5);
    assert.equal(m.qc_sessions_per_shot.count, 3);
    for (const [key, value, expected] of [
      ['seconds/day', m.passed_sec_per_day, 14.1],
      ['invalid rate', m.qc_first_invalid_rate, 0.384],
      ['image median', m.qc_sessions_per_image.median, 3],
      ['image max', m.qc_sessions_per_image.max, 18],
      ['shot median', m.qc_sessions_per_shot.median, 7],
    ]) {
      assert.ok(Number.isFinite(value) && Math.abs(value - expected) <= expected * 0.05, key + ': ' + value);
    }
  } finally {
    tmp.cleanup();
  }
});

test('program blocks require a pending prompt and use the exact deadline before rounding', () => {
  const tmp = createTempEnv('vs-metrics-deadline-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const shot = JSON.parse(readFileSync(join(filmDir, 'shots.json'), 'utf8')).shots[0].id;
    const dir = join(filmDir, 'qc', shot, 'v1');
    mkdirSync(dir, { recursive: true });
    const recorded_at = '2026-12-30T12:00:00Z';
    const pending = { resolved: false, detected_at: recorded_at, prompts: [{ prompt_id: 'a', status: 'pending' }] };
    function measure(program_prompts, until = '2026-12-31T12:00:00Z') {
      writeFileSync(join(dir, 'report.json'), JSON.stringify({
        schema: 1, shot, attempt: 1, kind: 'video', stage: 'final', recorded_at,
        result: 'needs_human', needs_human: ['program'], program_prompts,
      }));
      const res = runVs(['metrics', '--film', filmDir, '--since', recorded_at, '--until', until, '--json'], tmp.env);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const { pending_count, over_24h_count, items } = JSON.parse(res.stdout).program_prompt_pending;
      return [pending_count, over_24h_count, items[0]?.over_24h];
    }
    assert.deepEqual([
      measure(undefined),
      measure({ ...pending, prompts: [] }),
      measure(pending, '2026-12-31T11:59:59Z'),
      measure(pending),
      measure(pending, '2026-12-31T12:00:10Z'),
      measure({ ...pending, due_at: '2026-12-31T12:01:00Z' }, '2026-12-31T12:00:30Z'),
    ], [
      [0, 0, undefined], [0, 0, undefined], [1, 0, false],
      [1, 1, true], [1, 1, true], [1, 0, false],
    ]);
  } finally {
    tmp.cleanup();
  }
});

test('default throughput counts UTC production dates independently of event imports', () => {
  const tmp = createTempEnv('vs-metrics-days-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const shotsFile = join(filmDir, 'shots.json');
    const doc = JSON.parse(readFileSync(shotsFile, 'utf8'));
    for (const shot of doc.shots) shot.duration_sec = 10;
    writeFileSync(shotsFile, JSON.stringify(doc));
    function pass(shot, recorded_at) {
      const dir = join(filmDir, 'qc', shot, 'v1');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'report.json'), JSON.stringify({
        schema: 1, shot, attempt: 1, kind: 'video', ...(shot === 'S06' ? {} : { stage: 'final' }), result: 'pass', recorded_at, defects: [],
      }));
    }
    function throughput(...args) {
      const res = runVs(['metrics', '--film', filmDir, '--json', ...args], tmp.env);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const m = JSON.parse(res.stdout);
      return [m.window.days, m.passed_sec_per_day];
    }
    pass('S06', '2026-12-31T23:00:00Z');
    assert.deepEqual(throughput('--until', '2027-01-01T00:00Z'), [1, 10]);
    assert.deepEqual(throughput('--until', '2026-12-31T23:00Z'), [0, 0]);
    assert.deepEqual(throughput('--until', '2027-01-01T00:00:00.001Z'), [2, 5]);
    assert.deepEqual(throughput('--until', '2027-01-03T00:00Z'), [3, 3.33]);
    assert.deepEqual(throughput('--until', '2027-01-01T01:00:00+01:00'), [1, 10]);
    pass('S06', '2026-12-30T23:59:58Z');
    pass('S07', '2026-12-30T23:59:59Z');
    const file = join(tmp.root, 'events.jsonl');
    writeFileSync(file, JSON.stringify({ at: '2026-12-01T12:00Z', kind: 'turn' }));
    assert.deepEqual(throughput(), [1, 20]);
    assert.deepEqual(throughput('--events', file), [1, 20]);
    assert.deepEqual(throughput('--since', '2026-12-30T12:00Z', '--until', '2026-12-31T00:00Z'), [0.5, 40]);
    pass('S07', '2026-12-31T00:00:00Z');
    assert.deepEqual(throughput(), [2, 10]);
  } finally {
    tmp.cleanup();
  }
});

test('interim QC reports preserve pending program prompts until a definitive result', () => {
  const tmp = createTempEnv('vs-metrics-interim-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const shot = 'S06';
    const detected_at = '2026-12-30T12:00:00Z';
    const due_at = '2026-12-31T12:00:00Z';
    const program_prompts = { resolved: false, detected_at, due_at, prompts: [{ prompt_id: 'event:1-2', status: 'pending' }] };
    function report(attempt, fields) {
      const dir = join(filmDir, 'qc', shot, 'v' + attempt);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'report.json'), JSON.stringify({
        schema: 1, shot, attempt, pack_id: 'pack-' + attempt, kind: 'video', stage: 'final',
        recorded_at: '2026-12-31T10:00:00Z', ...fields,
      }));
    }
    function measure() {
      const res = runVs(['metrics', '--film', filmDir, '--since', detected_at, '--until', due_at, '--json'], tmp.env);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      return JSON.parse(res.stdout).program_prompt_pending.items.map(item =>
        [item.attempt, item.pending_hours, item.over_24h]);
    }
    report(1, { result: 'needs_human', needs_human: ['program'], recorded_at: detected_at, program_prompts });
    for (const fields of [{ result: 'invalid' }, { result: 'pending' }, { valid: false, result: 'needs_human' }]) {
      report(2, fields);
      assert.deepEqual(measure(), [[1, 24, true]]);
    }
    report(1, { valid: false, result: 'invalid', program_prompts });
    assert.deepEqual(measure(), [[1, 24, true]]);
    report(2, { valid: true, result: 'pass' });
    assert.deepEqual(measure(), []);
  } finally {
    tmp.cleanup();
  }
});
