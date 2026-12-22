import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect, preflight } from '../scripts/preflight.mjs';

test('七项各有三态，查不到不能作为通过证据', () => {
  const ok = { files: ['src/a'], ci: true, quota: true, retired: false, base: 'main', branchExists: true,
    oversize: false, format: true, online: true, unlocked: true, account: true, access: true, budget: true };
  assert.deepEqual(preflight({}).map(x => x.result), Array(7).fill('查不到'));
  assert.deepEqual(preflight(ok).map(x => x.result), Array(7).fill('没事'));
  const bad = { files: ['.github/ci/run'], quota: false, retired: true, base: 'other',
    format: false, unlocked: false, access: false };
  assert.deepEqual(preflight(bad).map(x => x.result), Array(7).fill('要用户点'));
});

test('按原统计分组还原十六次提问，只计对应风险项', () => {
  const cases = [
    [3, 0, '个人公开仓脚本', { files: ['.github/ci/test.py'] }],
    [2, 0, '个人公开仓工作流和脚本', { files: ['.github/workflows/run.yml', 'scripts/test'] }],
    [1, 0, '组织工作流', { files: ['.github/workflows/run.yml'] }],
    [2, 1, '私有仓没有检查', { ci: false }],
    [1, 1, '个人仓没有检查', { ci: false }],
    [1, 1, '私有仓无检查且锁定', { ci: false, quota: false }],
    [1, 1, '私有仓额度锁定', { quota: false }],
    [1, 2, '组织旧审查服务停运，单分支', { retired: true }],
    [2, 2, '组织旧审查服务停运，主干和发布分支', { retired: true }],
    [1, 4, '组织仓原文件超过提交上限', { oversize: true }],
    [1, 4, '公开仓多处小修缺任务单', { format: false }],
  ].flatMap(([n, ...row]) => Array(n).fill(row));
  assert.equal(cases.length, 16);
  for (const [index, name, facts] of cases) assert.equal(preflight(facts)[index].result, '要用户点', name);
});

test('真实接口形状，工作流、停运名单与额度来自不同证据', () => {
  const results = inspect('example/demo', { base: 'main', retiredChecks: ['old'] }, path => {
    if (path.includes('/branches/')) return { name: 'main', protection: { required_status_checks: { contexts: ['old'] } } };
    if (path.includes('/actions/workflows')) return { total_count: 1, workflows: [{ state: 'active' }] };
    if (path.includes('/actions/runs')) return { workflow_runs: [{ conclusion: 'startup_failure', check_suite_id: 1 }] };
    if (path.includes('/check-suites/')) return { check_runs: [{ output: { summary: 'billing' } }] };
  });
  assert.deepEqual(results.slice(1, 4).map(x => x.result), ['要用户点', '要用户点', '没事']);
});
