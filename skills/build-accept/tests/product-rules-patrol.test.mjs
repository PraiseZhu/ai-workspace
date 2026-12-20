import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { activeLandings, collectAlerts, patrol } from '../scripts/product-rules-patrol.mjs';
import { checkProductDecisions } from '../scripts/accept.mjs';

test('产品决定只核对本人总单与本人合入的 PR，旧表不触发', () => {
  const issue = { user: { login: 'PraiseZhu' }, body: '## 决策\n| 编号 | 日期 | 决策 | 类型 | 谁定 | 依据 |\n|---|---|---|---|---|---|\n| D4 | 今天 | 变化 | 产品 | 用户 | 讨论 |' };
  const pr = { author: 'praise-qa[bot]', merged: true, ref: 'xindong/cindy-mivo-plugin#1' };
  const report = { ready: true, root: { ref: 'a/b#2', issue }, subIssues: [{ prs: [pr] }] };
  const check = () => checkProductDecisions(report, (repo, card, ref, body) => {
    assert.equal(ref, 'a/b#2');
    assert.match(body, /D4/);
    throw new Error('D4 缺少覆盖');
  });
  assert.throws(check, /D4 缺少覆盖/);
  pr.author = 'other';
  check();
  pr.author = 'PraiseZhu';
  issue.body = '## 决策\n| 日期 | 决策 | 谁定 | 依据 |';
  check();
});

test('只查明确落地单、本人且待讨论的规则变更，忽略其他作者', () => {
  const authors = [];
  const alerts = collectAlerts({
    readMain: () => ({ refs: ['a/b#1'], drift: '路径失效' }),
    gh(args) {
      if (args[0] === 'issue') return { state: 'CLOSED', stateReason: 'NOT_PLANNED' };
      assert.ok(args.includes('awaiting-discussion'));
      const login = args[args.indexOf('--author') + 1];
      authors.push(login);
      const bot = login === 'praise-qa[bot]';
      return [
        { author: { login: 'other' } }, { author: { login: 'app/praise-qa-extra' } },
        { author: { login: 'praise-qa' } }, { author: null },
        { author: { login: bot ? 'app/praise-qa' : login }, number: bot ? 3 : 2,
          files: [{ path: 'modules/canvas/docs/product-rules/a.md' }] },
      ];
    },
  });
  assert.deepEqual(authors, ['PraiseZhu', 'praise-qa[bot]']);
  assert.equal(alerts.length, 4);
  assert.match(alerts.join(' '), /#3 规则变更待本人确认/);
  assert.match(alerts.join(' '), /NOT_PLANNED/);
});

test('dry-run、静默窗、发送失败都不消费异常，送达后去重，恢复后复发再报', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'patrol-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const sent = [];
  const run = extra => patrol({ stateDir, now: Date.UTC(2026, 0, 1, 2), dryRun: false, collect: () => ['漂移'], dispatch: msg => sent.push(msg), ...extra });
  await run({ dryRun: true });
  await run({ now: Date.UTC(2026, 0, 1, 17) });
  assert.deepEqual(sent, []);
  await assert.rejects(run({ dispatch: () => { throw new Error('失败'); } }), /失败/);
  await run();
  await run();
  assert.deepEqual(sent, ['[产品规则巡检]\n漂移']);
  await run({ collect: () => [] });
  await run();
  assert.equal(sent.length, 2);
});

test('废止规则的落地单不巡检', () => {
  assert.deepEqual(activeLandings('### AB-1 旧（已废止，见 AB-2）\n- 落地：a/b#1\n### AB-2 新\n- 落地：a/b#2'), ['a/b#2']);
});

test('已合并的落地 PR 静默跳过，仍检查后续落地单，未知状态报错', () => {
  const check = state => collectAlerts({
    readMain: () => ({ refs: ['a/b#1', 'a/b#2'] }),
    gh(args) {
      if (args[0] === 'pr') return [];
      return args[2] === '1' ? { state, stateReason: '' } : { state: 'CLOSED', stateReason: 'NOT_PLANNED' };
    },
  });
  assert.deepEqual(check('MERGED'), ['a/b#2 已关闭为 NOT_PLANNED']);
  assert.throws(() => check('UNKNOWN'), /落地单状态未知/);
});
