import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assessEvidence } from '../scripts/lib/director-evidence.mjs';

const f = JSON.parse(readFileSync(new URL('./fixtures/director/evidence.json', import.meta.url)));
const v = f.valid;
const replay = event => assessEvidence(Array(5).fill(event));

test('空写、重复、取消、撤销、多变量和随机重抽分别核算', () => {
  assert.equal(replay(f.empty).unknown.length, 5);
  const result = replay(v);
  assert.equal(result.raw_count, 5);
  assert.equal(result.duplicates.length, 4);
  assert.equal(result.eligible_count, 1);
  assert.equal(result.eligible[0].attempts.length, 1);
  for (const patch of [f.cancelled, f.revoked, f.multiple, { change: 'random' }]) {
    assert.equal(assessEvidence([{ ...v, ...patch }]).eligible_count, 0);
  }
});

test('回调冲突隔离，跨项目编号互不抵消，撤销后重放不复活', () => {
  const conflict = assessEvidence([v, { ...v, revision: 'other' }]);
  assert.equal(conflict.conflicts.length, 1);
  assert.equal(conflict.eligible_count, 0);
  assert.equal(assessEvidence([v, { ...v, scope_ref: 'another' }]).eligible_count, 2);
  assert.equal(assessEvidence([{ ...v, event_id: 'withdraw', ...f.revoked }, v]).eligible_count, 0);
});

test('同源衍生不增加独立片数，首败后过按尝试序号而非回调到达顺序', () => {
  const variants = ['复制', '改名', '拆镜', '并镜', '裁切', '竖版'].map(event_id => ({
    ...v, event_id, output_ref: 'clip-' + event_id,
    report: { ...v.report, ref: 'report-' + event_id, output_ref: 'clip-' + event_id },
  }));
  const result = assessEvidence([v, ...variants, { ...v, event_id: 'b', shot_family: 'b' }]);
  assert.equal(result.eligible_count, 2);
  assert.equal(result.film_count, 1);
  const opposite = { ...v, event_id: 'opposite', intent: 'fail', report: { ...v.report, result: 'fail' } };
  assert.equal(assessEvidence([...variants, opposite]).excluded_by_reason.conflict, 1);
  const fail = { ...v, intent: 'fail', report: { ...v.report, result: 'fail' } };
  const retry = { ...v, event_id: 'retry', attempt: 2 };
  const [source] = assessEvidence([retry, fail, retry]).eligible;
  assert.equal(source.first_pass, false);
  assert.equal(source.outcome, 'pass');
  assert.equal(source.attempts.length, 2);
  assert.equal(assessEvidence([retry]).unknown.length, 1);
});

test('阶段、修订、产出、独立核验、终剪和接受记录逐项核对，保留冲突双方', () => {
  const still = { ...v, stage: 'keyframe', report: { ...v.report, stage: 'keyframe' } };
  assert.equal(assessEvidence([still]).unknown.length, 1);
  assert.equal(assessEvidence([still], { stage: 'keyframe' }).eligible_count, 1);
  for (const patch of [
    { report: null }, { intent: null }, { output_ref: null }, { final_cut: null }, { acceptance: null },
    { report: { ...v.report, independent: false } }, { revision: 'wrong' },
    { report: { ...v.report, stage: 'assembly' } }, { output_ref: 'other' },
    { final_cut: { ...v.final_cut, result: 'fail' } }, { final_cut: { ...v.final_cut, revision: 'other' } },
    { acceptance: { ref: 'like', result: 'visual_only', cut_ref: 'cut-a' } },
  ]) assert.equal(replay({ ...v, ...patch }).eligible_count, 0, JSON.stringify(patch));
  const [conflict] = assessEvidence([{ ...v, intent: 'fail' }]).excluded;
  assert.equal(conflict.reason, 'disagreement');
  assert.equal(conflict.event.report.result, 'pass');
  assert.equal(conflict.event.intent, 'fail');
});

test('拼接失败阻止同版单镜提升，不影响另一部片', () => {
  const assembly = { ...v, event_id: 'edit', stage: 'assembly', intent: 'fail',
    report: { ...v.report, stage: 'assembly', result: 'fail' } };
  const result = assessEvidence([v, assembly, { ...v, artifact_family: 'film-b', event_id: 'other' }]);
  assert.equal(result.excluded_by_reason.assembly_failed, 1);
  assert.deepEqual(result.eligible.map(e => e.artifact_family), ['film-b']);
});

test('成功、重试、错版和空写在禁止文件写入时仍可完成核算', async () => {
  const { spawnSync } = await import('node:child_process');
  const url = new URL('../scripts/lib/director-evidence.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--input-type=module', '-e', `
    import { assessEvidence } from '${url}';
    const v = ${JSON.stringify(v)};
    const rows = [{}, v, v, { ...v, event_id: 'retry', attempt: 2 },
      { ...v, event_id: 'bad', shot_family: 'bad', revision: 'wrong' }];
    const result = assessEvidence(rows);
    console.log(JSON.stringify([result.eligible_count, result.duplicates.length,
      result.unknown.length, result.excluded.length, result.eligible[0].attempts.length]));
  `], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [1, 1, 1, 1, 2]);
});
