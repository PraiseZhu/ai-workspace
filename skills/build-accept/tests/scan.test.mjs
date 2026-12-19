import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scan } from '../scripts/scan.mjs';

const url = 'https://api.github.com/repos/xindong/example';
const now = Date.parse('2026-12-13T00:00:00Z');
const user = { login: 'PraiseZhu' };
const bot = { login: 'praisebuild[bot]' };
const lead = `${'a'.repeat(64)}::lead-1`;
const longAgo = '2026-12-11T00:00:00Z';
const recently = '2026-12-12T20:00:00Z';
const comment = (id, body, author = user) => ({ id, body, created_at: longAgo, user: author });
const handoff = (id) => comment(id, '[批准执行] 交接验收 · 第 1 次\n\n已合入');
const verdict = (id, n, result) => comment(id, `[BUILD] 总 issue 验收 · 第 ${n} 次：${result}`, bot);
const charter = (id) => comment(id, `批准执行章程：2026-12-10\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
  merge: { auto_request: true, bases: ['main'] }, conflict: { same_file: 'serial' }, prereview: 'feature',
  early_start: false, max_parallel: 4, manual_test: '用户', user_words: '批准执行 1', lead_session: lead,
})} -->`);

function client({ comments, closedAt = longAgo }) {
  const issue = { number: 1, title: '[总] 扫描', user, state: 'open', body: '', repository_url: url, sub_issues_summary: { total: 1, completed: 1 } };
  return () => ([, path]) => {
    if (path.startsWith('search/issues?')) {
      const standalone = decodeURIComponent(path).includes('交接验收');
      return { items: standalone ? [] : [issue], total_count: standalone ? 0 : 1 };
    }
    if (path === 'repos/xindong/example/issues/1/comments?per_page=100&page=1') return structuredClone(comments);
    if (path === 'repos/xindong/example/issues/1/sub_issues?per_page=100') {
      return [{ number: 2, state: 'closed', closed_at: closedAt, body: '', repository_url: url }];
    }
    if (path === 'repos/xindong/example/issues/1') return structuredClone(issue);
    throw new Error(`unexpected ${path}`);
  };
}
const run = (opts, leadStatus = () => 'online') => scan(client(opts), { now, owners: ['xindong'], leadStatus });

test('SC4 没有新交接、lead 在线 → 静默；有比最新验收更新的交接 → 提醒', () => {
  assert.deepEqual(run({ comments: [charter(1), handoff(2), verdict(3, 1, '不通过')] }), []);
  assert.deepEqual(run({ comments: [charter(1), verdict(2, 1, '待人工手测')] }), []);
  assert.deepEqual(run({ comments: [charter(1), handoff(2), verdict(3, 1, '待上线后核')] }, () => 'archived'), []);
  assert.deepEqual(run({ comments: [charter(1), verdict(2, 1, '待上线后核')] }, () => 'archived'), []);
  assert.deepEqual(run({ comments: [charter(1), verdict(2, 1, '待上线后核'), handoff(3)] }, () => 'archived'), [
    { root: 'xindong/example#1', message: '[BUILD] 存量扫描待验收 xindong/example#1' },
  ]);
  assert.deepEqual(run({ comments: [charter(1), verdict(2, 1, '不通过'), handoff(3)] }), [
    { root: 'xindong/example#1', message: '[BUILD] 存量扫描待验收 xindong/example#1' },
  ]);
});

test('SC4 子 issue 全关超过 24 小时、没有交接、lead 已归档（或找不到、离线）→ 提醒；不到 24 小时或 lead 在线 → 静默', () => {
  for (const status of ['archived', 'not_found', 'offline']) {
    const out = run({ comments: [charter(1)] }, () => status);
    assert.equal(out.length, 1, status);
    assert.match(out[0].message, new RegExp(`^\\[BUILD\\] 存量扫描 lead 失联 xindong/example#1.*${status}`));
  }
  assert.deepEqual(run({ comments: [charter(1)] }), []);
  assert.deepEqual(run({ comments: [charter(1)], closedAt: recently }, () => 'archived'), []);
  // 状态未知时不提醒，交给跑扫描的任务去核实。
  const checks = [];
  assert.deepEqual(scan(client({ comments: [charter(1)] }), {
    now, owners: ['xindong'], onLeadCheck: (item) => checks.push(item),
  }), []);
  assert.deepEqual(checks, [{ root: 'xindong/example#1', lead_session: lead }]);
  // 章程里没有 lead 会话按找不到处理。
  assert.equal(run({ comments: [] }).length, 1);
});

test('SC4 最新结论已是第 3 次不通过 → 静默，即使有新交接；第 2 次不通过后有新交接仍提醒', () => {
  const three = [charter(1), verdict(2, 1, '不通过'), verdict(3, 2, '不通过'), verdict(4, 3, '不通过')];
  assert.deepEqual(run({ comments: three }, () => 'archived'), []);
  assert.deepEqual(run({ comments: [...three.slice(0, 3), handoff(5), verdict(6, 3, '不通过'), handoff(7)] }), []);
  assert.equal(run({ comments: [...three.slice(0, 3), handoff(5)] }).length, 1);
});

test('#370 SC4 只列到期行，同一状态去重 12 小时，新到期行立即提醒，兼容旧评论', () => {
  const latest = verdict(3, 1, '待上线后核');
  latest.body += [
    '',
    '- SC2 上线后核（核对时间：2026-12-13T08:00:00+08:00；核对方式：查记录；没有样本时：重放交接）：待核',
    '- SC3 上线后核（核对时间：2026-12-13T01:00:00Z；核对方式：查报告）：旧单',
  ].join('\n');
  const comments = [charter(1), handoff(2), latest];
  const reminders = new Map();
  const check = (hours) => scan(client({ comments }), { now: now + hours * 3600000, owners: ['xindong'], reminders });
  assert.deepEqual(check(-1), []);
  const first = check(0);
  assert.equal(first.length, 1);
  assert.match(first[0].message, /SC2.*没有样本时：重放交接/);
  assert.doesNotMatch(first[0].message, /SC3/);
  assert.deepEqual(check(0.5), []);
  assert.match(check(1)[0].message, /SC3.*查报告/);
  assert.deepEqual(check(12), []);
  assert.equal(check(13).length, 1);
});

test('#370 首轮需核实 lead 时不提前去重，最终轮完整保留含括号和冒号的演练步骤', () => {
  const latest = verdict(3, 1, '待上线后核');
  latest.body += '\n- SC2 上线后核（核对时间：2026-12-12；核对方式：查报告（最近一次）：核对时间；没有样本时：重放（测试单）：查通知）：待核';
  const base = client({ comments: [charter(1), handoff(2), latest] })();
  const both = () => ([cmd, path]) => {
    if (path.startsWith('search/issues?')) {
      const res = base([cmd, path]);
      if (res.items.length) res.items.push({ ...res.items[0], number: 4 });
      return res;
    }
    if (path.includes('/4/comments')) return [charter(1)];
    if (path.endsWith('/4')) return { ...base([cmd, path.replace('/4', '/1')]), number: 4 };
    return base([cmd, path.replace('/4/', '/1/')]);
  };
  const checks = [];
  const opts = { now, owners: ['xindong'], reminders: new Map(), onLeadCheck: x => checks.push(x) };
  scan(both, opts);
  assert.equal(checks.length, 1);
  const final = { ...opts, leadStatus: () => 'online' };
  const rows = scan(both, final);
  assert.equal(rows.length, 1);
  assert.match(rows[0].message, /查报告（最近一次）：核对时间；没有样本时：重放（测试单）：查通知/);
  assert.deepEqual(scan(both, final), []);
});
