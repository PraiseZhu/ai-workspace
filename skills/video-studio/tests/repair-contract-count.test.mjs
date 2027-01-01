import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadDefectsConfig,
  selectRepairAction,
} from '../scripts/lib/repair.mjs';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';

const CONTRACT_OLD = '1'.repeat(64);
const CONTRACT_NEW = '2'.repeat(64);
const CONTRACT_THIRD = '3'.repeat(64);

const EXPECTED_METHOD_IDS = ['change_approach', 'change_model', 'split_shot', 'change_composition'];
const EXPECTED_METHOD_LABELS = ['换做法', '换模型', '拆镜', '改构图'];

function createRepairFixture(t, shotId = 'S06') {
  const tmp = createTempEnv('vs-repair-contract-count-');
  t.after(() => tmp.cleanup());
  const film = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), film, { recursive: true });
  writeFileSync(join(film, 'orders.jsonl'), '', 'utf8');

  function writeReport(attempt, fields = {}) {
    const dir = join(film, 'qc', shotId, `v${attempt}`);
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, 'report.json');
    const payload = {
      schema: 1,
      shot: shotId,
      attempt,
      kind: 'keyframe',
      endpoint: 'first',
      contract_sha256: CONTRACT_NEW,
      result: 'fail',
      defects: ['hands_count'],
      ...fields,
    };
    writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    return filePath;
  }

  function snapshotFilm() {
    const files = readdirSync(film, { recursive: true, withFileTypes: true });
    return Object.fromEntries(
      files
        .filter((f) => f.isFile())
        .map((f) => {
          const filePath = join(f.parentPath, f.name);
          return [filePath, createHash('sha256').update(readFileSync(filePath)).digest('hex')];
        }),
    );
  }

  function runPlan({ status = 0, json = true, reportPath = null } = {}) {
    const before = snapshotFilm();
    const args = ['repair', 'plan', '--film', film, '--shot', shotId];
    if (reportPath) args.push('--report', reportPath);
    if (json) args.push('--json');
    const res = runVs(args, tmp.env);
    assert.deepEqual(snapshotFilm(), before, 'repair plan 必须只读，不得删改旧契约报告或片内文件');
    assert.equal(res.status, status, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    return json ? JSON.parse(res.stdout) : res;
  }

  return { film, writeReport, runPlan };
}

function assertMethodOptions(options) {
  assert.ok(Array.isArray(options), 'REPAIR_EXHAUSTED 必须输出 method_options 数组');
  assert.deepEqual(
    options.map((o) => o.id),
    EXPECTED_METHOD_IDS,
  );
  assert.deepEqual(
    options.map((o) => o.label),
    EXPECTED_METHOD_LABELS,
  );
  for (const option of options) {
    assert.equal(typeof option.description, 'string');
    assert.ok(option.description.trim().length > 0, `选项 ${option.id} 必须有非空说明`);
  }
}

test('SC1 旧契约已返修 3 次、换契约后第 1 次不报 REPAIR_EXHAUSTED；同契约到上限仍报', (t) => {
  const { writeReport, runPlan } = createRepairFixture(t, 'S06');

  // 旧契约下已返修 3 次
  writeReport(1, { contract_sha256: CONTRACT_OLD, defects: ['hands_count'] });
  writeReport(2, { contract_sha256: CONTRACT_OLD, defects: ['hands_count'] });
  writeReport(3, { contract_sha256: CONTRACT_OLD, defects: ['hands_count'] });

  // 换新契约后第 1 次返修：不得误报 REPAIR_EXHAUSTED，且按契约列出历史次数
  writeReport(4, { contract_sha256: CONTRACT_NEW, defects: ['hands_count'] });
  const firstOnNew = runPlan({ status: 0 });
  assert.equal(firstOnNew.ok, true);
  assert.equal(firstOnNew.contract_sha256, CONTRACT_NEW);
  assert.equal(firstOnNew.primary_action.defect_id, 'hands_count');
  assert.equal(firstOnNew.primary_action.occurrence, 1);
  assert.equal(firstOnNew.primary_action.max_attempts, 2);
  assert.deepEqual(firstOnNew.counting_scope.counted_attempts, []);
  assert.deepEqual(firstOnNew.contract_counts, [
    {
      contract_sha256: CONTRACT_OLD,
      is_current: false,
      report_count: 3,
      valid_report_count: 3,
      invalid_report_count: 0,
      repair_count: 3,
      attempts: [1, 2, 3],
      defect_counts: { hands_count: 3 },
    },
    {
      contract_sha256: CONTRACT_NEW,
      is_current: true,
      report_count: 1,
      valid_report_count: 1,
      invalid_report_count: 0,
      repair_count: 1,
      attempts: [4],
      defect_counts: { hands_count: 1 },
    },
  ]);

  // 同一新契约第 2 次仍允许（max_attempts = 2）
  writeReport(5, { contract_sha256: CONTRACT_NEW, defects: ['hands_count'] });
  const secondOnNew = runPlan({ status: 0 });
  assert.equal(secondOnNew.primary_action.occurrence, 2);
  assert.deepEqual(secondOnNew.counting_scope.counted_attempts, [4]);

  // 同一新契约第 3 次超过上限：仍以退出码 3 报 REPAIR_EXHAUSTED，并带按契约次数与 4 个换方法选项
  writeReport(6, { contract_sha256: CONTRACT_NEW, defects: ['hands_count'] });
  const exhausted = runPlan({ status: 3 });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.code, 'REPAIR_EXHAUSTED');
  assert.equal(exhausted.contract_sha256, CONTRACT_NEW);
  assert.equal(exhausted.occurrence, 3);
  assert.equal(exhausted.max_attempts, 2);
  assert.deepEqual(exhausted.counted_attempts, [4, 5]);
  assertMethodOptions(exhausted.method_options);
  assert.deepEqual(exhausted.contract_counts, [
    {
      contract_sha256: CONTRACT_OLD,
      is_current: false,
      report_count: 3,
      valid_report_count: 3,
      invalid_report_count: 0,
      repair_count: 3,
      attempts: [1, 2, 3],
      defect_counts: { hands_count: 3 },
    },
    {
      contract_sha256: CONTRACT_NEW,
      is_current: true,
      report_count: 3,
      valid_report_count: 3,
      invalid_report_count: 0,
      repair_count: 3,
      attempts: [4, 5, 6],
      defect_counts: { hands_count: 3 },
    },
  ]);
});

test('SC2 跨契约历史报告只读可读，正常、无缺陷、超限与指定 --report 均按契约列出次数', (t) => {
  const { writeReport, runPlan } = createRepairFixture(t, 'S07');

  // 旧契约 1：包含 1 次有效返修、1 次无效报告、1 次通过报告
  writeReport(1, { contract_sha256: CONTRACT_OLD, defects: ['character_drift', 'shot.S07.must.1', 'shot.S07.never.2'] });
  writeReport(2, { contract_sha256: CONTRACT_OLD, valid: false, result: 'invalid', defects: ['character_drift'] });
  writeReport(3, { contract_sha256: CONTRACT_OLD, result: 'pass', defects: [] });
  // 缺指纹旧报告
  writeReport(4, { contract_sha256: undefined, defects: ['style_drift'] });
  // 契约 2：1 次返修
  const v5Path = writeReport(5, { contract_sha256: CONTRACT_NEW, defects: ['character_drift'] });
  // 契约 3：无缺陷报告
  writeReport(6, { contract_sha256: CONTRACT_THIRD, result: 'pass', defects: [] });

  // 最新无缺陷报告：仍按契约列出全部跨契约历史次数
  const noDefects = runPlan({ status: 0 });
  assert.equal(noDefects.ok, true);
  assert.equal(noDefects.status, 'no_defects');
  assert.deepEqual(noDefects.contract_counts, [
    {
      contract_sha256: CONTRACT_OLD,
      is_current: false,
      report_count: 3,
      valid_report_count: 2,
      invalid_report_count: 1,
      repair_count: 1,
      attempts: [1, 2, 3],
      defect_counts: { character_drift: 1, shot_contract: 1 },
    },
    {
      contract_sha256: null,
      is_current: false,
      report_count: 1,
      valid_report_count: 1,
      invalid_report_count: 0,
      repair_count: 1,
      attempts: [4],
      defect_counts: { style_drift: 1 },
    },
    {
      contract_sha256: CONTRACT_NEW,
      is_current: false,
      report_count: 1,
      valid_report_count: 1,
      invalid_report_count: 0,
      repair_count: 1,
      attempts: [5],
      defect_counts: { character_drift: 1 },
    },
    {
      contract_sha256: CONTRACT_THIRD,
      is_current: true,
      report_count: 1,
      valid_report_count: 1,
      invalid_report_count: 0,
      repair_count: 0,
      attempts: [6],
      defect_counts: {},
    },
  ]);

  // 指定 --report 钉在 v5：只统计到 v5 为止，不泄入后续 v6
  const pinnedV5 = runPlan({ status: 0, reportPath: v5Path });
  assert.equal(pinnedV5.attempt, 5);
  assert.deepEqual(
    pinnedV5.contract_counts.map((c) => [c.contract_sha256, c.is_current, c.repair_count, c.attempts]),
    [
      [CONTRACT_OLD, false, 1, [1, 2, 3]],
      [null, false, 1, [4]],
      [CONTRACT_NEW, true, 1, [5]],
    ],
  );

  // 切回旧契约 CONTRACT_OLD（v7）：合并计入旧契约记录，不漏算 v1 且排除 CONTRACT_NEW/CONTRACT_THIRD
  writeReport(7, { contract_sha256: CONTRACT_OLD, defects: ['character_drift'] });
  const backToOld = runPlan({ status: 0 });
  assert.equal(backToOld.primary_action.occurrence, 2);
  assert.deepEqual(backToOld.counting_scope.counted_attempts, [1, 3]);
  const oldBucket = backToOld.contract_counts.find((c) => c.contract_sha256 === CONTRACT_OLD);
  assert.deepEqual(oldBucket, {
    contract_sha256: CONTRACT_OLD,
    is_current: true,
    report_count: 4,
    valid_report_count: 3,
    invalid_report_count: 1,
    repair_count: 2,
    attempts: [1, 2, 3, 7],
    defect_counts: { character_drift: 2, shot_contract: 1 },
  });
});

test('SC1 回归保护（不依赖新增字段）：旧契约已返修 3 次、换契约后第 1 次不报 REPAIR_EXHAUSTED，同契约到上限仍报', (t) => {
  const { writeReport, runPlan } = createRepairFixture(t, 'S06');

  writeReport(1, { contract_sha256: CONTRACT_OLD, defects: ['hands_count'] });
  writeReport(2, { contract_sha256: CONTRACT_OLD, defects: ['hands_count'] });
  writeReport(3, { contract_sha256: CONTRACT_OLD, defects: ['hands_count'] });
  writeReport(4, { contract_sha256: CONTRACT_NEW, defects: ['hands_count'] });

  const first = runPlan({ status: 0 });
  assert.equal(first.ok, true);
  assert.equal(first.primary_action.defect_id, 'hands_count');
  assert.equal(first.primary_action.occurrence, 1);

  writeReport(5, { contract_sha256: CONTRACT_NEW, defects: ['hands_count'] });
  const second = runPlan({ status: 0 });
  assert.equal(second.primary_action.occurrence, 2);

  writeReport(6, { contract_sha256: CONTRACT_NEW, defects: ['hands_count'] });
  const exhausted = runPlan({ status: 3 });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.code, 'REPAIR_EXHAUSTED');
  assert.equal(exhausted.occurrence, 3);
  assert.equal(exhausted.max_attempts, 2);
});

test('SC2 仅含不计返修的 av_sync 不增加 repair_count，混合缺陷报告仍计入 1 次返修', (t) => {
  const { writeReport, runPlan } = createRepairFixture(t, 'S06');

  // 旧契约 v1 仅有不计返修的音画差 av_sync
  writeReport(1, { contract_sha256: CONTRACT_OLD, kind: 'video', endpoint: undefined, defects: ['av_sync'] });
  const onlyAvSync = runPlan({ status: 0 });
  assert.equal(onlyAvSync.primary_action.defect_id, 'av_sync');
  assert.equal(onlyAvSync.primary_action.counts_as_repair, false);
  assert.deepEqual(onlyAvSync.contract_counts, [
    {
      contract_sha256: CONTRACT_OLD,
      is_current: true,
      report_count: 1,
      valid_report_count: 1,
      invalid_report_count: 0,
      repair_count: 0,
      attempts: [1],
      defect_counts: { av_sync: 1 },
    },
  ]);

  // 换新契约 v2 仅含计返修缺陷 hands_count：旧契约仍为 0 次返修、新契约 1 次
  writeReport(2, { contract_sha256: CONTRACT_NEW, defects: ['hands_count'] });
  const afterSwitch = runPlan({ status: 0 });
  assert.deepEqual(
    afterSwitch.contract_counts.map((c) => [c.contract_sha256, c.repair_count, c.defect_counts]),
    [
      [CONTRACT_OLD, 0, { av_sync: 1 }],
      [CONTRACT_NEW, 1, { hands_count: 1 }],
    ],
  );

  // 新契约 v3 同时含 av_sync 与 character_drift（混合缺陷）：仍计 1 次返修且两种缺陷均记录
  writeReport(3, { contract_sha256: CONTRACT_NEW, defects: ['av_sync', 'character_drift'] });
  const mixed = runPlan({ status: 0 });
  assert.deepEqual(
    mixed.contract_counts.map((c) => [c.contract_sha256, c.repair_count, c.defect_counts]),
    [
      [CONTRACT_OLD, 0, { av_sync: 1 }],
      [CONTRACT_NEW, 2, { hands_count: 1, av_sync: 1, character_drift: 1 }],
    ],
  );
});

test('SC3 视频阶梯与关键帧超上限均退出码 3，并在 JSON 与文本输出中带 4 个换方法选项', (t) => {
  const { writeReport, runPlan } = createRepairFixture(t, 'S06');

  // 旧契约下视频缺陷已有 3 次返修
  for (const attempt of [1, 2, 3]) {
    writeReport(attempt, {
      contract_sha256: CONTRACT_OLD,
      kind: 'video',
      endpoint: undefined,
      defects: ['motion_distortion'],
    });
  }

  // 换新契约后第 1–3 次视频阶梯依次放行（1=调入出点, 2=批准模型, 3=备用模型）
  writeReport(4, { contract_sha256: CONTRACT_NEW, kind: 'video', endpoint: undefined, defects: ['motion_distortion'] });
  const vStep1 = runPlan({ status: 0 });
  assert.equal(vStep1.primary_action.step_code, 'adjust_edl');
  assert.equal(vStep1.primary_action.occurrence, 1);

  writeReport(5, { contract_sha256: CONTRACT_NEW, kind: 'video', endpoint: undefined, defects: ['motion_distortion'] });
  const vStep2 = runPlan({ status: 0 });
  assert.equal(vStep2.primary_action.step_code, 'retry_approved_model');

  writeReport(6, { contract_sha256: CONTRACT_NEW, kind: 'video', endpoint: undefined, defects: ['motion_distortion'] });
  const vStep3 = runPlan({ status: 0 });
  assert.equal(vStep3.primary_action.step_code, 'retry_fallback_model');

  // 同契约第 4 次触达视频返修上限：退出码 3 + REPAIR_EXHAUSTED + 4 个换方法选项 + 按契约历史次数
  writeReport(7, { contract_sha256: CONTRACT_NEW, kind: 'video', endpoint: undefined, defects: ['motion_distortion'] });
  const videoExhaustedJson = runPlan({ status: 3, json: true });
  assert.equal(videoExhaustedJson.ok, false);
  assert.equal(videoExhaustedJson.code, 'REPAIR_EXHAUSTED');
  assert.equal(videoExhaustedJson.step_code, 'escalate_to_human');
  assert.equal(videoExhaustedJson.occurrence, 4);
  assert.equal(videoExhaustedJson.max_attempts, 2);
  assert.deepEqual(videoExhaustedJson.counted_attempts, [4, 5, 6]);
  assertMethodOptions(videoExhaustedJson.method_options);
  assert.deepEqual(
    videoExhaustedJson.contract_counts.map((c) => [c.contract_sha256, c.is_current, c.repair_count]),
    [
      [CONTRACT_OLD, false, 3],
      [CONTRACT_NEW, true, 4],
    ],
  );

  // 非 JSON 模式 stderr 同样以退出码 3 输出规则码与 4 个换方法选项
  const videoExhaustedText = runPlan({ status: 3, json: false });
  assert.match(videoExhaustedText.stderr, /\[REPAIR_EXHAUSTED\]/);
  for (const label of EXPECTED_METHOD_LABELS) {
    assert.ok(videoExhaustedText.stderr.includes(label), `文本错误应包含换方法选项「${label}」`);
  }

  // 直接调用 selectRepairAction 到达上限时同样返回退出码 3 与 4 个换方法选项
  const config = loadDefectsConfig();
  const handsDefect = config.defects.find((d) => d.id === 'hands_count');
  assert.throws(
    () => selectRepairAction({ defect: handsDefect, occurrence: 3, shotId: 'S06' }),
    (err) => {
      assert.equal(err.exitCode, 3);
      assert.equal(err.ruleCode, 'REPAIR_EXHAUSTED');
      assertMethodOptions(err.details.method_options);
      return true;
    },
  );
});
