import assert from 'node:assert/strict';
import test from 'node:test';
import { auditMergedPrEntries, mergedPrPassEvidence } from '../scripts/lib/closeout.mjs';

const repo = 'xindong/cindy-mivo-plugin';
const head = 'a'.repeat(40);
const mergedAt = '2026-01-02T00:00:00Z';

for (const [scenario, expected] of [
  ['合并时已放行', /审查机已放行且已有 e2e 通过记录/],
  ['合并前撤标', /合并时缺少 mivo-review:merge-ready/],
  ['检查读取失败', /检查服务不可用/],
  ['缺少 e2e', /缺.*e2e/],
]) {
  test(`新 Mivo 仓事实与关单核查一致：${scenario}`, () => {
    const label = { name: 'mivo-review:merge-ready' };
    const pull = { merged_at: mergedAt, base: { ref: 'main' } };
    const input = {
      merged: [{ item: `${repo}#1`, ref: `${repo}#2`, head, pull }],
      eventsFor: () => [{
        type: 'verdict_pass', pr: 2, head, note: scenario === '缺少 e2e' ? '' : 'e2e：通过',
      }],
      gh([, path]) {
        if (path.startsWith(`repos/${repo}/commits/${head}/check-runs?`)) {
          if (scenario === '检查读取失败') throw new Error('检查服务不可用');
          return { total_count: 1, check_runs: [
            { name: 'review-pr', head_sha: head, status: 'completed', conclusion: 'success' },
          ] };
        }
        assert.ok(path.startsWith(`repos/${repo}/issues/2/events?`));
        return [
          { event: 'labeled', label, created_at: '2026-01-01T00:00:00Z' },
          { event: 'merged', created_at: mergedAt },
          { event: 'unlabeled', label, created_at: scenario === '合并前撤标'
            ? '2026-01-01T12:00:00Z' : '2026-01-03T00:00:00Z' },
        ];
      },
    };
    const [fact] = mergedPrPassEvidence(input);
    const problems = auditMergedPrEntries(input);
    const approved = scenario === '合并时已放行';
    assert.equal(problems.length, approved ? 0 : 1, JSON.stringify(problems));
    assert.equal(fact.ok, approved, fact.detail);
    assert.match(fact.detail, expected);
    if (!approved) assert.equal(problems[0].evidence, fact.detail);
  });
}
