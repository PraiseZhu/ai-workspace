import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadDefectsConfig,
  planRepair,
  resolveDefect,
  selectRepairAction,
} from '../scripts/lib/repair.mjs';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';

function writeQcReport(filmDir, shotId, attempt, payload) {
  const dir = join(filmDir, 'qc', shotId, `v${attempt}`);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, 'report.json');
  writeFileSync(
    filePath,
    JSON.stringify(
      {
        schema: 1,
        shot: shotId,
        attempt,
        kind: payload.kind || 'keyframe',
        result: payload.result || 'fail',
        defects: payload.defects || [],
        ...payload,
      },
      null,
      2,
    ),
    'utf8',
  );
  return filePath;
}

test('SC3 defects.json has exactly 11 defect classes and class 11 is 服饰道具连续性', () => {
  const config = loadDefectsConfig();
  assert.equal(config.defects.length, 11);

  const ids = new Set(config.defects.map((d) => d.id));
  assert.equal(ids.size, 11, 'every defect id must be unique');

  for (const defect of config.defects) {
    assert.equal(typeof defect.id, 'string');
    assert.equal(typeof defect.name, 'string');
    assert.equal(typeof defect.detect, 'string');
    assert.equal(typeof defect.fix_1, 'string');
    assert.ok(defect.fix_1.length > 0);
    assert.ok(defect.max_attempts === null || Number.isInteger(defect.max_attempts));
  }

  const eleventh = config.defects[10];
  assert.equal(eleventh.id, 'props_continuity');
  assert.equal(eleventh.name, '服饰道具连续性');
  assert.match(eleventh.detect, /props/);
  assert.equal(eleventh.fix_1, '只重画道具区域并贴回');
  assert.equal(eleventh.fix_2, '加道具参考重出');
  assert.equal(eleventh.max_attempts, 2);
});

test('SC1 repair plan returns fix_1 for 手指数不对 on 1st attempt, REPAIR_EXHAUSTED on limit, NEW_DEFECT_TYPE on unknown', () => {
  const tmp = createTempEnv('vs-repair-sc1-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

    // 1st occurrence of 手指数不对 -> fix_1
    writeQcReport(filmDir, 'S06', 1, { kind: 'keyframe', defects: ['手指数不对'] });
    const r1 = runVs(['repair', 'plan', '--film', filmDir, '--shot', 'S06', '--json'], tmp.env);
    assert.equal(r1.status, 0, r1.stderr);
    const p1 = JSON.parse(r1.stdout);
    assert.equal(p1.ok, true);
    assert.equal(p1.primary_action.defect_id, 'hands_count');
    assert.equal(p1.primary_action.occurrence, 1);
    assert.equal(p1.primary_action.fix, '只重画手，对齐后只贴回手');
    assert.equal(p1.primary_action.hands_patch_workflow, true);
    assert.equal(p1.primary_action.change_budget, 1);

    // 2nd occurrence -> fix_2
    writeQcReport(filmDir, 'S06', 2, { kind: 'keyframe', defects: ['手指数不对'] });
    const r2 = runVs(['repair', 'plan', '--film', filmDir, '--shot', 'S06', '--json'], tmp.env);
    assert.equal(r2.status, 0, r2.stderr);
    const p2 = JSON.parse(r2.stdout);
    assert.equal(p2.primary_action.occurrence, 2);
    assert.equal(p2.primary_action.fix, '重出这张关键帧');

    // 3rd occurrence (already used max_attempts = 2) -> exit 3 REPAIR_EXHAUSTED
    writeQcReport(filmDir, 'S06', 3, { kind: 'keyframe', defects: ['手指数不对'] });
    const r3 = runVs(['repair', 'plan', '--film', filmDir, '--shot', 'S06', '--json'], tmp.env);
    assert.equal(r3.status, 3);
    const p3 = JSON.parse(r3.stdout);
    assert.equal(p3.ok, false);
    assert.equal(p3.code, 'REPAIR_EXHAUSTED');

    // Unknown defect type -> exit 3 NEW_DEFECT_TYPE
    writeQcReport(filmDir, 'S07', 1, { kind: 'keyframe', defects: ['镜头光斑异常闪烁'] });
    const rUnknown = runVs(['repair', 'plan', '--film', filmDir, '--shot', 'S07', '--json'], tmp.env);
    assert.equal(rUnknown.status, 3);
    const pUnknown = JSON.parse(rUnknown.stdout);
    assert.equal(pUnknown.ok, false);
    assert.equal(pUnknown.code, 'NEW_DEFECT_TYPE');
    assert.equal(pUnknown.defect, '镜头光斑异常闪烁');

    // Class 11 props_continuity works through CLI too
    writeQcReport(filmDir, 'S07', 2, { kind: 'keyframe', defects: ['服饰道具连续性'] });
    const rProps = runVs(['repair', 'plan', '--film', filmDir, '--shot', 'S07', '--json'], tmp.env);
    assert.equal(rProps.status, 0, rProps.stderr);
    const pProps = JSON.parse(rProps.stdout);
    assert.equal(pProps.primary_action.defect_id, 'props_continuity');
    assert.equal(pProps.primary_action.fix, '只重画道具区域并贴回');
  } finally {
    tmp.cleanup();
  }
});

test('SC2 video defect ladder is EDL -> approved model -> fallback model -> escalate, and explicit H3 failure switches to Seedance 2.5 without counting as repair', () => {
  const flashDefect = resolveDefect('白闪、黑闪');
  assert.ok(flashDefect);

  // Step 1: adjust EDL (free)
  const s1 = selectRepairAction({
    defect: flashDefect,
    occurrence: 1,
    shotId: 'S06',
    approvedModel: 'minimax-h3',
    fallbackModel: 'seedance-2.5',
  });
  assert.equal(s1.step_code, 'adjust_edl');
  assert.equal(s1.paid, false);
  assert.match(s1.fix, /剪辑表入出点/);

  // Step 2: retry once with film's approved model
  const s2 = selectRepairAction({
    defect: flashDefect,
    occurrence: 2,
    shotId: 'S06',
    approvedModel: 'minimax-h3',
    fallbackModel: 'seedance-2.5',
  });
  assert.equal(s2.step_code, 'retry_approved_model');
  assert.equal(s2.paid, true);
  assert.equal(s2.model, 'minimax-h3');

  // Step 3: retry once with fallback model
  const s3 = selectRepairAction({
    defect: flashDefect,
    occurrence: 3,
    shotId: 'S06',
    approvedModel: 'minimax-h3',
    fallbackModel: 'seedance-2.5',
  });
  assert.equal(s3.step_code, 'retry_fallback_model');
  assert.equal(s3.paid, true);
  assert.equal(s3.model, 'seedance-2.5');

  // Step 4: exhausted -> escalate to human (exit 3 REPAIR_EXHAUSTED)
  assert.throws(
    () =>
      selectRepairAction({
        defect: flashDefect,
        occurrence: 4,
        shotId: 'S06',
        approvedModel: 'minimax-h3',
        fallbackModel: 'seedance-2.5',
      }),
    (err) => err.exitCode === 3 && err.ruleCode === 'REPAIR_EXHAUSTED',
  );

  // Explicit H3 failure in orders.jsonl -> direct Seedance 2.5 without counting as repair
  const tmp = createTempEnv('vs-repair-sc2-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    writeFileSync(
      join(filmDir, 'orders.jsonl'),
      [
        JSON.stringify({
          type: 'order',
          order_id: 'ord-h3-1',
          service: 'mivo',
          shot: 'S06',
          version: 1,
          step: 'video',
          maker_model: 'video-make',
          video_model: 'minimax-h3',
        }),
        JSON.stringify({
          type: 'fail',
          order_id: 'ord-h3-1',
          reason: '服务报错：拒绝生成',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const plan = planRepair(filmDir, 'S06');
    assert.equal(plan.ok, true);
    assert.equal(plan.counts_as_repair, false);
    assert.equal(plan.recommended_model, 'seedance-2.5');
    assert.equal(plan.primary_action.step_code, 'switch_to_fallback_no_count');
    assert.equal(plan.primary_action.counts_as_repair, false);
    assert.equal(plan.primary_action.paid_retries_used, 0);

    // Subsequent Seedance order + video QC fail still starts at step 1 (EDL),
    // proving the explicit H3 failure was NOT counted as a repair attempt.
    writeFileSync(
      join(filmDir, 'orders.jsonl'),
      [
        JSON.stringify({
          type: 'order',
          order_id: 'ord-h3-1',
          service: 'mivo',
          shot: 'S06',
          version: 1,
          step: 'video',
          maker_model: 'video-make',
          video_model: 'minimax-h3',
          created_at: '2026-12-16T10:00:00.000Z',
        }),
        JSON.stringify({
          type: 'fail',
          order_id: 'ord-h3-1',
          reason: '服务报错：拒绝生成',
          failed_at: '2026-12-16T10:01:00.000Z',
        }),
        JSON.stringify({
          type: 'order',
          order_id: 'ord-sd-1',
          service: 'mivo',
          shot: 'S06',
          version: 1,
          step: 'video',
          maker_model: 'video-make',
          video_model: 'seedance-2.5',
          created_at: '2026-12-16T10:02:00.000Z',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    writeQcReport(filmDir, 'S06', 1, {
      kind: 'video',
      defects: ['回跳'],
      created_at: '2026-12-16T10:05:00.000Z',
    });
    const afterQc = planRepair(filmDir, 'S06');
    assert.equal(afterQc.primary_action.step_code, 'adjust_edl');
    assert.equal(afterQc.primary_action.occurrence, 1);

    // av_sync is free and unlimited
    const avDefect = resolveDefect('音画差');
    const av5 = selectRepairAction({ defect: avDefect, occurrence: 5, shotId: 'S06' });
    assert.equal(av5.paid, false);
    assert.equal(av5.fix, '合成时挪音轨');
  } finally {
    tmp.cleanup();
  }
});

test('P1-3 & P3-1 regressions: H3 failure after prior video QC report triggers Seedance fallback, import supersedes stale H3 fail, and --report preserves directory attempt', () => {
  const tmp = createTempEnv('vs-repair-reg-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

    // Prior video QC report v1 failed with 白闪 at 10:00
    writeQcReport(filmDir, 'S06', 1, {
      kind: 'video',
      defects: ['白闪'],
      created_at: '2026-12-16T10:00:00.000Z',
    });

    // Then H3 retry order (version 2) explicitly fails at 10:05 -> must trigger Seedance fallback
    writeFileSync(
      join(filmDir, 'orders.jsonl'),
      [
        JSON.stringify({
          type: 'order',
          order_id: 'ord-h3-v2',
          service: 'mivo',
          shot: 'S06',
          version: 2,
          step: 'video',
          maker_model: 'video-make',
          video_model: 'minimax-h3',
          created_at: '2026-12-16T10:04:00.000Z',
        }),
        JSON.stringify({
          type: 'fail',
          order_id: 'ord-h3-v2',
          reason: '服务报错：拒绝生成',
          failed_at: '2026-12-16T10:05:00.000Z',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const fallbackPlan = planRepair(filmDir, 'S06');
    assert.equal(fallbackPlan.ok, true);
    assert.equal(fallbackPlan.counts_as_repair, false);
    assert.equal(fallbackPlan.recommended_model, 'seedance-2.5');
    assert.equal(fallbackPlan.primary_action.step_code, 'switch_to_fallback_no_count');

    // Manual video import after H3 failure + passing video QC v2 -> no stale H3 failure triggered
    writeFileSync(
      join(filmDir, 'orders.jsonl'),
      [
        JSON.stringify({
          type: 'order',
          order_id: 'ord-h3-v2',
          service: 'mivo',
          shot: 'S06',
          version: 2,
          step: 'video',
          maker_model: 'video-make',
          video_model: 'minimax-h3',
          created_at: '2026-12-16T10:04:00.000Z',
        }),
        JSON.stringify({
          type: 'fail',
          order_id: 'ord-h3-v2',
          reason: '服务报错：拒绝生成',
          failed_at: '2026-12-16T10:05:00.000Z',
        }),
        JSON.stringify({
          type: 'import',
          source: 'import',
          import_source: 'manual',
          shot: 'S06',
          version: 2,
          step: 'video',
          credits: 0,
          files: [],
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    writeQcReport(filmDir, 'S06', 2, {
      kind: 'video',
      result: 'pass',
      defects: [],
      created_at: '2026-12-16T10:10:00.000Z',
    });
    const passedPlan = planRepair(filmDir, 'S06');
    assert.equal(passedPlan.ok, true);
    assert.equal(passedPlan.status, 'no_defects');
    assert.equal(passedPlan.actions.length, 0);

    // P3-1#3: explicit --report pointing to v1 without attempt field does not count v2 as history
    const v1NoAttempt = join(filmDir, 'qc', 'S07', 'v1', 'report.json');
    const v2Report = join(filmDir, 'qc', 'S07', 'v2', 'report.json');
    mkdirSync(join(filmDir, 'qc', 'S07', 'v1'), { recursive: true });
    mkdirSync(join(filmDir, 'qc', 'S07', 'v2'), { recursive: true });
    writeFileSync(v1NoAttempt, JSON.stringify({ schema: 1, shot: 'S07', kind: 'keyframe', result: 'fail', defects: ['手指数不对'] }));
    writeFileSync(v2Report, JSON.stringify({ schema: 1, shot: 'S07', attempt: 2, kind: 'keyframe', result: 'fail', defects: ['手指数不对'] }));

    const pinned = planRepair(filmDir, 'S07', { reportPath: v1NoAttempt });
    assert.equal(pinned.attempt, 1);
    assert.equal(pinned.primary_action.occurrence, 1);
    assert.equal(pinned.primary_action.fix, '只重画手，对齐后只贴回手');

    // R2-P2 regression: Mode A shared qc/v1..v3 (v3 without created_at, attempt=3) + H3 video retry
    // with lower order.version=2 and failed_at later than v3 mtime must still switch to Seedance 2.5.
    const filmDir2 = join(tmp.root, 'film-r2');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir2, { recursive: true });
    writeQcReport(filmDir2, 'S06', 1, { kind: 'keyframe', result: 'pass', defects: [] });
    writeQcReport(filmDir2, 'S06', 2, { kind: 'video', result: 'fail', defects: ['白闪'] });
    writeQcReport(filmDir2, 'S06', 3, { kind: 'video', result: 'fail', defects: ['白闪'] });
    const futureFailAt = new Date(Date.now() + 5000).toISOString();
    writeFileSync(
      join(filmDir2, 'orders.jsonl'),
      [
        JSON.stringify({
          type: 'order',
          order_id: 'ord-h3-r2',
          service: 'mivo',
          shot: 'S06',
          version: 2,
          step: 'video',
          maker_model: 'video-make',
          video_model: 'minimax-h3',
        }),
        JSON.stringify({
          type: 'fail',
          order_id: 'ord-h3-r2',
          reason: '服务报错：拒绝生成',
          failed_at: futureFailAt,
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const r2Fallback = planRepair(filmDir2, 'S06');
    assert.equal(r2Fallback.ok, true);
    assert.equal(r2Fallback.counts_as_repair, false);
    assert.equal(r2Fallback.recommended_model, 'seedance-2.5');
    assert.equal(r2Fallback.primary_action.step_code, 'switch_to_fallback_no_count');
  } finally {
    tmp.cleanup();
  }
});

test('#406 SC3 repair plan maps qc-vision rule codes & action_incomplete and still rejects unknown foo.bar', () => {
  const tmp = createTempEnv('vs-repair-406-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

    const cases = [
      { code: 'style.painterly_volume', expectedId: 'style_drift', kind: 'keyframe' },
      { code: 'bible.face_shape', expectedId: 'character_drift', kind: 'keyframe' },
      { code: 'film.warmth', expectedId: 'style_drift', kind: 'keyframe' },
      { code: 'film.char.dad.1', expectedId: 'character_drift', kind: 'keyframe' },
      { code: 'action_incomplete', expectedId: 'motion_distortion', kind: 'video' },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];
      const repPath = writeQcReport(filmDir, 'S06', i + 10, {
        kind: c.kind,
        defects: [{ type: c.code, source: 'video-qc', note: `rule ${c.code}` }],
      });
      const res = runVs(
        ['repair', 'plan', '--film', filmDir, '--shot', 'S06', '--report', repPath, '--json'],
        tmp.env,
      );
      assert.equal(res.status, 0, `${c.code}: ${res.stderr || res.stdout}`);
      const out = JSON.parse(res.stdout);
      assert.equal(out.ok, true);
      assert.equal(out.primary_action.defect_id, c.expectedId, `${c.code} -> ${c.expectedId}`);
      assert.equal(typeof out.primary_action.fix, 'string');
      assert.ok(out.primary_action.fix.length > 0, `${c.code} should return a concrete fix`);
    }

    // Unregistered codes and bare/nested prefixes without suffix must still fail with NEW_DEFECT_TYPE
    for (const unknown of ['foo.bar', 'bible.', 'film.', 'style.', 'film.char.', 'film..warmth']) {
      const repPath = writeQcReport(filmDir, 'S07', 20, {
        kind: 'keyframe',
        defects: [unknown],
      });
      const res = runVs(
        ['repair', 'plan', '--film', filmDir, '--shot', 'S07', '--report', repPath, '--json'],
        tmp.env,
      );
      assert.equal(res.status, 3, `${unknown} must exit 3, got ${res.status}: ${res.stdout}`);
      const out = JSON.parse(res.stdout);
      assert.equal(out.ok, false);
      assert.equal(out.code, 'NEW_DEFECT_TYPE');
      assert.equal(out.defect, unknown);
    }
  } finally {
    tmp.cleanup();
  }
});
