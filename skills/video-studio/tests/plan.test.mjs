import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';

const { valid } = JSON.parse(readFileSync(new URL('./fixtures/director/evidence.json', import.meta.url)));
function receipt(row, i) {
  const result = row.first_pass ? 'pass' : 'fail';
  return { ...valid, mode: row.mode, shot_type: row.shot_type, artifact_family: 'film-' + i,
    event_id: 'event-' + i, intent: result, report: { ...valid.report, result } };
}

test('SC5 plan computes exact hand-calculated risk scores, marks top 3 samples, recommends C for vehicle/transition, and uses recipe first-pass rate once >= 5 records', () => {
  const tmp = createTempEnv('vs-plan-sc5-');
  try {
    const filmDir = join(tmp.root, 'film');
    const libDir = join(tmp.root, 'lib');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    mkdirSync(join(libDir, 'data'), { recursive: true });

    // Construct 5 shots with distinct, hand-calculable risk scores:
    // S01: hands(+2) + face(+2) + move(+2) + 3 chars(extra 2 => +2) + 9s(>8 => +1) + low_recipe(+1) = 10
    // S02: hands(+2) + face(+2) + 2 chars(extra 1 => +1) + 5s(0) = 5
    // S03: vehicle shot, move(+2) + 9s(>8 => +1) = 3  -> default C
    // S04: scene_transition shot, move(+2) = 2         -> default C
    // S05: dialogue shot, 0 flags = 0                  -> default A
    const shotsDoc = {
      schema: 1,
      shots: [
        {
          id: 'S01',
          mode: 'A',
          start_sec: 0,
          end_sec: 9,
          duration_sec: 9,
          shot_type: 'hero_action',
          hands_visible: true,
          face_closeup: true,
          camera_move: true,
          characters: ['c1', 'c2', 'c3'],
        },
        {
          id: 'S02',
          mode: 'A',
          start_sec: 9,
          end_sec: 14,
          duration_sec: 5,
          shot_type: 'dialogue',
          hands_visible: true,
          face_closeup: true,
          camera_move: false,
          characters: ['c1', 'c2'],
        },
        {
          id: 'S03',
          mode: 'A',
          start_sec: 14,
          end_sec: 23,
          duration_sec: 9,
          shot_type: 'vehicle',
          hands_visible: false,
          face_closeup: false,
          camera_move: true,
          characters: [],
        },
        {
          id: 'S04',
          mode: 'A',
          start_sec: 23,
          end_sec: 28,
          duration_sec: 5,
          shot_type: 'scene_transition',
          hands_visible: false,
          face_closeup: false,
          camera_move: true,
          characters: [],
        },
        {
          id: 'S05',
          mode: 'A',
          start_sec: 28,
          end_sec: 32,
          duration_sec: 4,
          shot_type: 'establishing',
          hands_visible: false,
          face_closeup: false,
          camera_move: false,
          characters: ['c1'],
        },
      ],
    };
    writeFileSync(join(filmDir, 'shots.json'), JSON.stringify(shotsDoc, null, 2), 'utf8');

    // First run with NO recipes: S01=9, S02=5, S03=3, S04=2, S05=0
    const rEmpty = runVs(['plan', '--film', filmDir, '--lib', libDir, '--json'], tmp.env);
    assert.equal(rEmpty.status, 0, rEmpty.stderr);
    const pEmpty = JSON.parse(rEmpty.stdout);
    const byIdEmpty = Object.fromEntries(pEmpty.shots.map((s) => [s.id, s]));

    assert.equal(byIdEmpty.S01.risk_score, 9);
    assert.equal(byIdEmpty.S02.risk_score, 5);
    assert.equal(byIdEmpty.S03.risk_score, 3);
    assert.equal(byIdEmpty.S04.risk_score, 2);
    assert.equal(byIdEmpty.S05.risk_score, 0);

    // Top 3 marked as samples
    assert.deepEqual(pEmpty.sample_shots, ['S01', 'S02', 'S03']);
    assert.equal(byIdEmpty.S01.is_sample, true);
    assert.equal(byIdEmpty.S02.is_sample, true);
    assert.equal(byIdEmpty.S03.is_sample, true);
    assert.equal(byIdEmpty.S04.is_sample, false);
    assert.equal(byIdEmpty.S05.is_sample, false);

    // Vehicle & scene_transition default to C; character performance defaults to A
    assert.equal(byIdEmpty.S01.recommended_mode, 'A');
    assert.equal(byIdEmpty.S02.recommended_mode, 'A');
    assert.equal(byIdEmpty.S03.recommended_mode, 'C');
    assert.equal(byIdEmpty.S04.recommended_mode, 'C');
    assert.equal(byIdEmpty.S05.recommended_mode, 'A');

    // Now seed >= 5 recipes for hero_action (overall pass rate 2/5 = 40% < 50% => +1 risk!
    // Mode A: 0/3 = 0%, Mode C: 2/2 = 100% => recipe recommends C over default A!)
    // Also seed only 4 recipes for dialogue (< 5 => must NOT trigger recipe override or +1 risk)
    const recipes = [
      { shot_type: 'hero_action', mode: 'A', first_pass: false },
      { shot_type: 'hero_action', mode: 'A', first_pass: false },
      { shot_type: 'hero_action', mode: 'A', first_pass: false },
      { shot_type: 'hero_action', mode: 'C', first_pass: true },
      { shot_type: 'hero_action', mode: 'C', first_pass: true },
      { shot_type: 'dialogue', mode: 'C', first_pass: true },
      { shot_type: 'dialogue', mode: 'A', first_pass: false },
      { shot_type: 'dialogue', mode: 'A', first_pass: false },
      { shot_type: 'dialogue', mode: 'A', first_pass: false },
    ];
    writeFileSync(
      join(libDir, 'data', 'recipes.jsonl'),
      recipes.map((r, i) => JSON.stringify({ ...r, evidence: [receipt(r, i)] })).join('\n') + '\n',
      'utf8',
    );

    const rWithRecipes = runVs(['plan', '--film', filmDir, '--lib', libDir, '--json'], tmp.env);
    assert.equal(rWithRecipes.status, 0, rWithRecipes.stderr);
    const pWithRecipes = JSON.parse(rWithRecipes.stdout);
    const byId = Object.fromEntries(pWithRecipes.shots.map((s) => [s.id, s]));

    // S01 gains +1 for low_recipe_first_pass (9 -> 10) AND switches recommended_mode to C
    assert.equal(byId.S01.risk_score, 10);
    assert.equal(byId.S01.risk_breakdown.low_recipe_first_pass, 1);
    assert.equal(byId.S01.recommended_mode, 'C');
    assert.equal(byId.S01.recommendation_source, 'recipe_first_pass_rate');

    // S02 has only 4 dialogue records (< 5) -> no +1 penalty, stays default A
    assert.equal(byId.S02.risk_score, 5);
    assert.equal(byId.S02.risk_breakdown.low_recipe_first_pass, 0);
    assert.equal(byId.S02.recommended_mode, 'A');
    const check = rows => {
      writeFileSync(join(libDir, 'data', 'recipes.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
      const res = runVs(['plan', '--film', filmDir, '--lib', libDir, '--json'], tmp.env);
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout).shots.find(s => s.id === 'S01');
    };
    const legacy = check(recipes);
    assert.equal(legacy.recipe_stats.count, 5);
    assert.equal(legacy.recipe_stats.eligible_count, 0);
    assert.equal(legacy.recommended_mode, 'A');
    assert.equal(legacy.risk_score, 9);
    const copies = check(Array(5).fill({ ...recipes[3], evidence: [valid] }));
    assert.equal(copies.recipe_stats.eligible_count, 1);
    assert.equal(copies.recipe_stats.excluded_by_reason.duplicate, 4);
    assert.equal(copies.recommended_mode, 'A');
    const changed = check(recipes.map((r, i) => ({ ...r, first_pass: !r.first_pass, evidence: [receipt(r, i)] })));
    assert.equal(changed.recipe_stats.verified.first_pass_rate, 0.4);
    assert.equal(changed.recipe_stats.shadow.verified, 'C');
    assert.equal(changed.recommended_mode, 'A');
  } finally {
    tmp.cleanup();
  }
});

test('P1-2 regression: plan fails loudly on corrupt local-values.json instead of silently returning empty recipes', () => {
  const tmp = createTempEnv('vs-plan-corrupt-cfg-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const badCfg = join(tmp.root, 'local-values.json');
    writeFileSync(badCfg, '{corrupt json', 'utf8');

    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: badCfg };
    delete env.VIDEO_STUDIO_LIB_DIR;
    const res = runVs(['plan', '--film', filmDir, '--json'], env);
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, 'INVALID_LOCAL_CONFIG');
  } finally {
    tmp.cleanup();
  }
});

test('明确首败即使没有终剪仍计入首轮分母，缺报告单列', async () => {
  const { summarizeRecipesForShotType } = await import('../scripts/lib/plan.mjs');
  const fail = { ...receipt({ ...valid, first_pass: false }, 7), final_cut: null, acceptance: null };
  const rows = [valid, fail, { ...valid, event_id: 'missing', shot_family: 'missing', report: null }]
    .map(event => ({ shot_type: valid.shot_type, evidence: [event] }));
  const stats = summarizeRecipesForShotType(rows, valid.shot_type);
  assert.equal(stats.verified.count, 2);
  assert.equal(stats.verified.first_pass_rate, 0.5);
  assert.equal(stats.excluded_by_reason.missing_report, 1);
  assert.equal(stats.film_count, 1);
});
