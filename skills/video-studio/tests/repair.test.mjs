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

    // Subsequent video QC fail on the Seedance attempt still starts at step 1 (EDL),
    // proving the explicit H3 failure was NOT counted as a repair attempt.
    writeQcReport(filmDir, 'S06', 1, { kind: 'video', defects: ['回跳'] });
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
