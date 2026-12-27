import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, VS_BIN, createTempEnv, runVs } from './fixtures/helpers.mjs';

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
    assert.equal(rec2.declaration.first_pass, true);
    assert.equal(rec2.first_pass, false);
    assert.deepEqual(rec2.counts, { images: 0, videos: 1, video_sec: 5 });
    assert.equal(rec2.credits, 0);
    assert.deepEqual(rec2.defects, []);
  } finally {
    tmp.cleanup();
  }
});

test('P2-1 regression: Mode A shot passing keyframe v1 and video v2 on first try records attempts=1 and declared first_pass=true', () => {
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
    assert.equal(out.record.declaration.first_pass, true);
    assert.equal(out.record.verified, false);
    assert.equal(out.record.outcome, 'unknown');
    assert.deepEqual(out.record.defects, []);
  } finally {
    tmp.cleanup();
  }
});

test('P2 regression: learn record expands ~ in --lib=~/... consistently with plan and leaves no literal ~ directory', () => {
  const tmp = createTempEnv('vs-learn-tilde-');
  try {
    const filmDir = join(tmp.root, 'film');
    const fakeHome = join(tmp.root, 'home');
    const workDir = join(tmp.root, 'cwd');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const env = {
      ...tmp.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
    };
    delete env.VIDEO_STUDIO_LIB_DIR;

    const rLearn = spawnSync(
      process.execPath,
      [VS_BIN, 'learn', 'record', '--film', filmDir, '--shot', 'S06', '--lib=~/my-lib', '--json'],
      { cwd: workDir, env, encoding: 'utf8' },
    );
    assert.equal(rLearn.status, 0, rLearn.stderr);
    const expectedRecipes = join(fakeHome, 'my-lib', 'data', 'recipes.jsonl');
    assert.equal(existsSync(expectedRecipes), true, `expected recipe at ${expectedRecipes}`);
    assert.equal(existsSync(join(workDir, '~')), false, 'must not create literal ./~ directory in cwd');

    const rPlan = spawnSync(
      process.execPath,
      [VS_BIN, 'plan', '--film', filmDir, '--lib=~/my-lib', '--json'],
      { cwd: workDir, env, encoding: 'utf8' },
    );
    assert.equal(rPlan.status, 0, rPlan.stderr);
    const planned = JSON.parse(rPlan.stdout);
    assert.equal(planned.recipe_count_loaded, 1);
    assert.equal(planned.shots.find((s) => s.id === 'S06').recipe_stats.count, 1);
  } finally {
    tmp.cleanup();
  }
});

import * as paths from '../scripts/lib/paths.mjs';
import { planFilm, readRecipes } from '../scripts/lib/plan.mjs';
import { loadThresholds } from '../scripts/lib/qc-program.mjs';
import { readManifest } from '../scripts/lib/exam.mjs';
import { computeMetrics } from '../scripts/lib/metrics.mjs';
import { recordRecipe } from '../scripts/lib/learn.mjs';
import { assets } from '../scripts/lib/assets.mjs';
import { symlinkSync, unlinkSync } from 'node:fs';

function migration(t) {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  const film = join(root, 'film');
  const source = join(root, 'original');
  const target = join(root, 'copy');
  cpSync(join(FIXTURES_DIR, 'film-sample'), film, { recursive: true });
  for (const dir of ['data', 'films', 'lab', 'assets/exam']) mkdirSync(join(source, dir), { recursive: true });
  const put = (file, value) => writeFileSync(join(source, file), JSON.stringify(value) + '\n');
  put('data/recipes.jsonl', { film: 'original', shot: 'S01' });
  put('data/thresholds.json', { grain: { target_width: 456 } });
  put('data/escapes.jsonl', { film: 'original' });
  put('assets/exam/q.png', 'question');
  put('data/exam-manifest.json', { suites: { grain: { items: [{ file: 'assets/exam/q.png' }] } } });
  put('lab/only.json', 'unique');
  return { root, source, target, film, env: { HOME: root, VIDEO_STUDIO_LIB_DIR: source } };
}

test('迁移前后同一输入读到相同资料，重试只追加一次，另一环境可从快照和增量恢复', async t => {
  const { source, target, film, env, root } = migration(t);
  await assets(source, 'record');
  cpSync(source, target, { recursive: true });
  const receipt = join(root, 'verified.json');
  writeFileSync(receipt, JSON.stringify(paths.verifyLibraryMigration(source, target)));
  const active = { ...env, VIDEO_STUDIO_LIBRARY_MIGRATION: receipt };
  const inspect = async env => {
    const lib = paths.resolveVideoLibraryDir({ env });
    const { recipe_library_used, ...plan } = planFilm(film, { env });
    assert.equal(recipe_library_used, join(lib, 'data/recipes.jsonl'));
    const thresholds = loadThresholds({ env });
    assert.equal(thresholds.path, join(lib, 'data/thresholds.json'));
    assert.equal(thresholds.thresholds.grain.target_width, 456);
    assert.equal((await assets(lib, 'check')).ok, true);
    const metrics = computeMetrics(film, { env });
    assert.equal(metrics.escapes, 1);
    return { plan, recipes: readRecipes(lib), thresholds: thresholds.thresholds,
      manifest: readManifest(lib), escapes: metrics.escapes, index: readFileSync(join(lib, 'assets.json'), 'utf8') };
  };
  assert.equal(paths.resolveVideoLibraryDir({ env: active }), target);
  assert.deepEqual(await inspect(active), await inspect(env));
  const options = { shot: 'S06', env: active };
  const first = recordRecipe(film, options);
  assert.equal(first.file, join(target, 'data/recipes.jsonl'));
  assert.deepEqual(recordRecipe(film, options).record, first.record);
  assert.equal(readRecipes(target).length, 2);
  assert.equal(readRecipes(source).length, 1);
  assert.equal(computeMetrics(film, { env: active, write: true }).written_to, join(target, 'data/metrics.jsonl'));
  assert.equal(existsSync(join(source, 'data/metrics.jsonl')), false);
  const restored = join(root, 'restored');
  cpSync(source, restored, { recursive: true });
  for (const file of ['recipes.jsonl', 'metrics.jsonl']) {
    const saved = join(restored, 'data', file);
    const base = existsSync(saved) ? readFileSync(saved) : Buffer.alloc(0);
    const current = readFileSync(join(target, 'data', file));
    assert.deepEqual(current.subarray(0, base.length), base);
    writeFileSync(saved, current.subarray(base.length), { flag: 'a' });
  }
  assert.deepEqual(await inspect({ HOME: root, VIDEO_STUDIO_LIB_DIR: restored }), await inspect(active));
});

test('拒绝层级错误、缺项、同名冲突、换根和链接，不向旧库偷偷写入', async t => {
  const { source, target, film, env, root } = migration(t);
  await assets(source, 'record');
  cpSync(source, target, { recursive: true });
  const verify = () => paths.verifyLibraryMigration(source, target);
  const receipt = join(root, 'verified.json');
  writeFileSync(receipt, JSON.stringify(verify()));
  const active = { ...env, VIDEO_STUDIO_LIBRARY_MIGRATION: receipt };
  assert.throws(() => paths.verifyLibraryMigration(source, join(target, 'data')));
  assert.throws(() => planFilm(film, { env: active, libDir: source }));
  for (const name of ['data/recipes.jsonl', 'data/thresholds.json', 'assets.json', 'assets/exam/q.png', 'lab/only.json']) {
    const file = join(target, name);
    unlinkSync(file);
    assert.throws(verify);
    assert.throws(() => loadThresholds({ env: active }));
    writeFileSync(file, '{}');
    assert.throws(verify);
    cpSync(join(source, name), file);
  }
  symlinkSync(join(source, 'data/recipes.jsonl'), join(target, 'data/metrics.jsonl'));
  assert.throws(() => computeMetrics(film, { env: active, write: true }));
  assert.equal(readRecipes(source).length, 1);
});

test('空镜重放五次与手填通过均不能产生已核验证据', async t => {
  const { recordRecipe } = await import('../scripts/lib/learn.mjs');
  const tmp = createTempEnv('vs-empty-');
  t.after(() => tmp.cleanup());
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  const opts = { shot: 'S06', libDir: join(tmp.root, 'lib'), env: tmp.env };
  const rows = Array.from({ length: 5 }, () => recordRecipe(dir, opts).record);
  assert.equal(rows.filter(r => r.first_pass).length, 0);
  for (const r of rows) {
    assert.equal(r.outcome, 'unknown');
    assert.equal(r.verified, false);
    assert.equal(r.credits.value, null);
  }
  const manual = recordRecipe(dir, { ...opts, outcome: 'pass', firstPass: true }).record;
  assert.equal(manual.declaration.first_pass, true);
  assert.equal(manual.verified, false);
  assert.equal(manual.first_pass, false);
});

test('独立验片经 learn 追加五次，plan 只核一份，未写其他库', async t => {
  const { recordRecipe } = await import('../scripts/lib/learn.mjs');
  const { readRecipes, summarizeRecipesForShotType } = await import('../scripts/lib/plan.mjs');
  const { readdirSync } = await import('node:fs');
  const { valid } = JSON.parse(readFileSync(new URL('./fixtures/director/evidence.json', import.meta.url)));
  const tmp = createTempEnv('vs-independent-');
  t.after(() => tmp.cleanup());
  const dir = join(tmp.root, 'film'), libDir = join(tmp.root, 'lib');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  const qc = join(dir, 'qc', 'S06', 'v1');
  mkdirSync(qc, { recursive: true });
  writeFileSync(join(qc, 'report.json'), JSON.stringify({
    shot: 'S06', kind: 'video', result: 'pass', evidence: valid,
  }));
  const opts = { shot: 'S06', libDir, shotType: valid.shot_type, env: tmp.env };
  for (let i = 0; i < 5; i++) assert.equal(recordRecipe(dir, opts).record.verified, true);
  const stats = summarizeRecipesForShotType(readRecipes(libDir), valid.shot_type);
  assert.equal(stats.raw_count, 5);
  assert.equal(stats.verified.first_pass_count, 1);
  assert.deepEqual(readdirSync(libDir, { recursive: true }), ['data', join('data', 'recipes.jsonl')]);
  writeFileSync(join(libDir, 'data', 'recipes.jsonl'), '{}\nnull\n');
  assert.throws(() => readRecipes(libDir), /第 2 行/);
});
