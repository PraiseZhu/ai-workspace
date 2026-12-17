import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { attachComparePages, collectDigest, collectManualPending, formatManualDigest, prsForItem } from '../scripts/manual-digest.mjs';

const digestScript = fileURLToPath(new URL('../scripts/manual-digest.mjs', import.meta.url));
const repoApiUrl = 'https://api.github.com/repos/xindong/example';
const bot = { login: 'praisebuild[bot]' };
const user = { login: 'PraiseZhu' };

const comment = (id, number, body, created_at, author = bot) => ({
  id,
  body,
  created_at,
  user: author,
  html_url: `https://github.com/xindong/example/issues/${number}#issuecomment-${id}`,
});

const makeRootIssue = (number, title, body, extra = {}) => ({
  number,
  state: 'open',
  title,
  body,
  user,
  repository_url: repoApiUrl,
  html_url: `https://github.com/xindong/example/issues/${number}`,
  comments: 1,
  ...extra,
});

const searchPath = (owner) => {
  const scope = owner.toLowerCase() === 'praisezhu' ? 'user' : 'org';
  const q = encodeURIComponent(`author:PraiseZhu ${scope}:${owner} is:issue is:open`);
  return `search/issues?q=${q}&sort=updated&order=asc&per_page=100&page=1`;
};

test('SC4 3 个总 issue 里 2 个最新结论为待人工手测、1 个为通过时，只列那 2 个及各自未勾验收项', () => {
  const issue10 = makeRootIssue(10, '[总] 性能优化', [
    '## 整体验收',
    '- [ ] SC1 Mac 真机拖动 60fps（证据：看画面）。验证：cindy-mac',
    '- [ ] SC2 Windows 真机拖动 60fps（证据：看画面）。验证：cindy-windows',
    '- [x] SC3 单测全绿。验证：unit',
    '## 子 issue',
    '- [ ] xindong/example#101',
  ].join('\n'));
  const issue20 = makeRootIssue(20, '[总] 导出弹窗改版', [
    '## 验收标准',
    '- [x] SC1 按钮位置正确。验证：static',
    '- [ ] SC2 付费导出通道实测。验证：paid',
  ].join('\n'));
  const issue30 = makeRootIssue(30, '[总] 已验收通过但尚未关的示例', [
    '## 整体验收',
    '- [x] SC1 所有检查通过。验证：unit',
  ].join('\n'));

  const commentsByIssue = {
    10: [
      comment(1, 10, '[BUILD] 总 issue 验收 · 第 1 次：不通过\n- SC3 不通过：失败', '2026-12-05T02:00:00Z'),
      comment(2, 10, '[BUILD] 总 issue 验收 · 第 2 次：待人工手测\n- SC1 人工手测：待测\n- SC2 人工手测：待测\n- SC3 通过：ok', '2026-12-06T02:00:00Z'),
    ],
    20: [
      comment(3, 20, '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 通过：ok\n- SC2 人工手测：付费实测', '2026-12-09T02:00:00Z'),
    ],
    30: [
      comment(4, 30, '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 人工手测：待测', '2026-12-07T02:00:00Z'),
      comment(5, 30, '[BUILD] 总 issue 验收 · 第 2 次：通过\n- SC1 通过：已验证', '2026-12-08T02:00:00Z'),
    ],
  };

  const clientFor = (owner) => ([, path]) => {
    assert.equal(owner, 'xindong');
    if (path === searchPath('xindong')) {
      return { items: [issue10, issue20, issue30], total_count: 3, incomplete_results: false };
    }
    const m = /^repos\/xindong\/example\/issues\/(\d+)\/comments\?/.exec(path);
    assert.ok(m, `unexpected path: ${path}`);
    return commentsByIssue[Number(m[1])];
  };

  const pending = collectManualPending(clientFor, { owners: ['xindong'] });
  assert.deepEqual(pending.map((item) => item.root), ['xindong/example#10', 'xindong/example#20']);
  assert.deepEqual(pending[0].unchecked, [
    { id: 'SC1', text: 'SC1 Mac 真机拖动 60fps（证据：看画面）。验证：cindy-mac' },
    { id: 'SC2', text: 'SC2 Windows 真机拖动 60fps（证据：看画面）。验证：cindy-windows' },
  ]);
  assert.deepEqual(pending[1].unchecked, [
    { id: 'SC2', text: 'SC2 付费导出通道实测。验证：paid' },
  ]);

  const text = formatManualDigest(pending, { now: new Date('2026-12-11T02:00:00Z') });
  assert.ok(text.includes('xindong/example#10'));
  assert.ok(text.includes('xindong/example#20'));
  assert.equal(text.includes('xindong/example#30'), false, '最新结论为通过的总 issue 不得出现在汇总中');
  assert.ok(text.includes('- [ ] SC1 Mac 真机拖动 60fps（证据：看画面）。验证：cindy-mac'));
  assert.ok(text.includes('- [ ] SC2 Windows 真机拖动 60fps（证据：看画面）。验证：cindy-windows'));
  assert.ok(text.includes('- [ ] SC2 付费导出通道实测。验证：paid'));
  assert.equal(text.includes('SC3 单测全绿'), false, '已勾的验收项不得列在未勾清单里');
  assert.equal(text.includes('xindong/example#101'), false, '子 issue 段的未勾项不得混入验收项');

  // CLI 端到端验证
  const dir = mkdtempSync(join(tmpdir(), 'manual-digest-'));
  try {
    const fixturePath = join(dir, 'three-roots.json');
    writeFileSync(fixturePath, JSON.stringify({
      [`api ${searchPath('xindong')}`]: { items: [issue10, issue20, issue30], total_count: 3, incomplete_results: false },
      'api repos/xindong/example/issues/10/comments?per_page=100&page=1': commentsByIssue[10],
      'api repos/xindong/example/issues/20/comments?per_page=100&page=1': commentsByIssue[20],
      'api repos/xindong/example/issues/30/comments?per_page=100&page=1': commentsByIssue[30],
    }));
    const res = spawnSync(
      process.execPath,
      [digestScript, '--owner', 'xindong', '--gh-fixture', fixturePath, '--now', '2026-12-11T02:00:00Z'],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('xindong/example#10'));
    assert.ok(res.stdout.includes('xindong/example#20'));
    assert.equal(res.stdout.includes('xindong/example#30'), false);
    assert.ok(res.stdout.includes('SC1 Mac 真机拖动 60fps'));
    assert.ok(res.stdout.includes('SC2 付费导出通道实测'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#218 SC4 最新结论为「待上线后核」时不进手测汇总、输出为空；「待人工手测」照旧列出', () => {
  const postLaunchOnly = makeRootIssue(40, '[总] 仅上线后核', [
    '## 整体验收',
    '- [x] SC1 单测。验证：unit',
    '- [ ] SC2 上线观察 24 小时。验证：github-live',
  ].join('\n'));
  const switchedToPostLaunch = makeRootIssue(41, '[总] 第2次改待上线后核', [
    '## 整体验收',
    '- [ ] SC1 等下一个总 issue 跑完。验证：github-live',
  ].join('\n'));
  const manualIssue = makeRootIssue(42, '[总] 仍需人工手测', [
    '## 整体验收',
    '- [ ] SC1 看画面确认。验证：cindy-mac',
  ].join('\n'));

  // 1) 只有「待上线后核」（含从待人工手测改判为待上线后核）时，输出必须为空（0 字节）
  const postLaunchOnlyFixture = {
    [`api ${searchPath('xindong')}`]: {
      items: [postLaunchOnly, switchedToPostLaunch],
      total_count: 2,
      incomplete_results: false,
    },
    'api repos/xindong/example/issues/40/comments?per_page=100&page=1': [
      comment(1, 40, '[BUILD] 总 issue 验收 · 第 1 次：待上线后核\n- SC1 通过：ok\n- SC2 上线后核（核对时间：2026-12-20；核对方式：读日志）：待观察', '2026-12-14T00:00:00Z'),
    ],
    'api repos/xindong/example/issues/41/comments?per_page=100&page=1': [
      comment(2, 41, '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 人工手测：旧记法', '2026-12-13T00:00:00Z'),
      comment(3, 41, '[BUILD] 总 issue 验收 · 第 2 次：待上线后核\n- SC1 上线后核（核对时间：2026-12-20；核对方式：看下一个总 issue）：改由 BUILD 自核', '2026-12-14T01:00:00Z'),
    ],
  };

  const emptyPending = collectManualPending(
    () => ([, path]) => postLaunchOnlyFixture[`api ${path}`],
    { owners: ['xindong'] },
  );
  assert.deepEqual(emptyPending, []);
  assert.equal(formatManualDigest(emptyPending), '');

  const dir = mkdtempSync(join(tmpdir(), 'manual-digest-post-launch-'));
  try {
    const emptyFixturePath = join(dir, 'post-launch-only.json');
    writeFileSync(emptyFixturePath, JSON.stringify(postLaunchOnlyFixture));
    const emptyRes = spawnSync(
      process.execPath,
      [digestScript, '--owner', 'xindong', '--gh-fixture', emptyFixturePath],
      { encoding: 'utf8' },
    );
    assert.equal(emptyRes.status, 0, emptyRes.stderr);
    assert.equal(emptyRes.stdout, '', '仅含待上线后核时 CLI 输出必须为空');

    // 2) 同时存在「待上线后核」与「待人工手测」时，只列出「待人工手测」
    const mixedFixture = {
      ...postLaunchOnlyFixture,
      [`api ${searchPath('xindong')}`]: {
        items: [postLaunchOnly, switchedToPostLaunch, manualIssue],
        total_count: 3,
        incomplete_results: false,
      },
      'api repos/xindong/example/issues/42/comments?per_page=100&page=1': [
        comment(4, 42, '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 人工手测：看画面', '2026-12-14T02:00:00Z'),
      ],
    };
    const mixedFixturePath = join(dir, 'mixed.json');
    writeFileSync(mixedFixturePath, JSON.stringify(mixedFixture));
    const mixedRes = spawnSync(
      process.execPath,
      [digestScript, '--owner', 'xindong', '--gh-fixture', mixedFixturePath, '--now', '2026-12-14T04:00:00Z'],
      { encoding: 'utf8' },
    );
    assert.equal(mixedRes.status, 0, mixedRes.stderr);
    assert.ok(mixedRes.stdout.includes('xindong/example#42'));
    assert.equal(mixedRes.stdout.includes('xindong/example#40'), false);
    assert.equal(mixedRes.stdout.includes('xindong/example#41'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SC4 没有待手测项时，formatManualDigest 返回空串且 CLI 输出为空（0 字节）', () => {
  const passedIssue = makeRootIssue(30, '[总] 已通过', '## 整体验收\n- [x] SC1 通过。验证：unit');
  const failedIssue = makeRootIssue(31, '[总] 不通过', '## 整体验收\n- [ ] SC1 未过。验证：unit');
  const spoofedIssue = makeRootIssue(32, '[总] 非 BUILD 伪造评论', '## 整体验收\n- [ ] SC1 手测。验证：paid');
  const noCommentsIssue = makeRootIssue(33, '[总] 尚无评论', '## 整体验收\n- [ ] SC1。验证：unit', { comments: 0 });

  const fixture = {
    [`api ${searchPath('xindong')}`]: {
      items: [passedIssue, failedIssue, spoofedIssue, noCommentsIssue],
      total_count: 4,
      incomplete_results: false,
    },
    'api repos/xindong/example/issues/30/comments?per_page=100&page=1': [
      comment(1, 30, '[BUILD] 总 issue 验收 · 第 1 次：通过\n- SC1 通过：ok', '2026-12-10T00:00:00Z'),
    ],
    'api repos/xindong/example/issues/31/comments?per_page=100&page=1': [
      comment(2, 31, '[BUILD] 总 issue 验收 · 第 1 次：不通过\n- SC1 不通过：fail', '2026-12-10T00:00:00Z'),
    ],
    'api repos/xindong/example/issues/32/comments?per_page=100&page=1': [
      comment(3, 32, '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 人工手测：wait', '2026-12-10T00:00:00Z', { login: 'other-user' }),
    ],
  };

  const pending = collectManualPending(
    () => ([, path]) => fixture[`api ${path}`],
    { owners: ['xindong'] },
  );
  assert.deepEqual(pending, []);
  assert.equal(formatManualDigest(pending), '');

  const dir = mkdtempSync(join(tmpdir(), 'manual-digest-empty-'));
  try {
    const fixturePath = join(dir, 'empty.json');
    writeFileSync(fixturePath, JSON.stringify(fixture));
    const res = spawnSync(
      process.execPath,
      [digestScript, '--owner', 'xindong', '--gh-fixture', fixturePath],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '', '没有待手测项时 stdout 必须为空');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('单个总 issue 读评论失败隔离跳过，全部失败或搜索未完成时报错', () => {
  const issue10 = makeRootIssue(10, '[总] 读取失败', '## 整体验收\n- [ ] SC1。验证：paid');
  const issue20 = makeRootIssue(20, '[总] 读取正常', undefined);
  const skipped = [];

  const pending = collectManualPending(() => ([, path]) => {
    if (path === searchPath('xindong')) {
      return { items: [issue10, issue20], total_count: 2, incomplete_results: false };
    }
    if (path.includes('issues/10/comments')) throw new Error('HTTP 502');
    if (path.includes('issues/20/comments')) {
      return [comment(1, 20, '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 人工手测：wait', '2026-12-10T00:00:00Z')];
    }
    if (path === 'repos/xindong/example/issues/20') {
      return { body: '## 整体验收\n- [ ] SC1 回退补读正文。验证：paid' };
    }
    throw new Error(`unexpected ${path}`);
  }, { owners: ['xindong'], onSkip: (s) => skipped.push(s) });

  assert.deepEqual(skipped, [{ root: 'xindong/example#10', reason: 'HTTP 502' }]);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].root, 'xindong/example#20');
  assert.deepEqual(pending[0].unchecked, [{ id: 'SC1', text: 'SC1 回退补读正文。验证：paid' }]);

  // 全部失败抛错
  assert.throws(
    () => collectManualPending(() => ([, path]) => {
      if (path === searchPath('xindong')) return { items: [issue10], total_count: 1, incomplete_results: false };
      throw new Error('HTTP 503');
    }, { owners: ['xindong'] }),
    /全部 1 个总 issue 读取失败/,
  );

  // 搜索未完成抛错
  assert.throws(
    () => collectManualPending(() => () => ({ items: [], total_count: 0, incomplete_results: true }), { owners: ['xindong'] }),
    /搜索未完成/,
  );

  // CLI 拒绝空 --gh-fixture / --now / --owner
  for (const [args, pattern] of [
    [['--gh-fixture', ''], /--gh-fixture 需要非空的夹具文件路径/],
    [['--now', ''], /--now 必须是合法时间/],
    [['--owner', '  '], /--owner 需要非空的组织或用户名/],
  ]) {
    const res = spawnSync(process.execPath, [digestScript, ...args], { encoding: 'utf8' });
    assert.equal(res.status, 2, `${args.join(' ')} -> ${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, pattern);
  }
});

test('#229 SC4 汇总含「等你确认的界面稿」和「BUILD 在补稿」两节；全为空时输出 0 字节', () => {
  const waitingUiIssue = makeRootIssue(51, '[子1/2] 侧边栏面板改版', [
    '## 界面与交互预期',
    '交互',
    '',
    '## 界面稿',
    '当前版本：v2 · https://demo.example.invalid/#/xindong/example/issue-51/v2',
    '请确认：',
    '- 折叠按钮在窄屏下的位置',
    '- 空状态引导文案',
    '历史版本：v1 https://demo.example.invalid/#/xindong/example/issue-51/v1（初稿）',
  ].join('\n'), { comments: 1, updated_at: '2026-12-14T08:00:00Z' });

  const missingUiIssue = makeRootIssue(52, '[子2/2] 工具栏配色微调', [
    '## 界面与交互预期',
    '样式',
  ].join('\n'), { comments: 0, updated_at: '2026-12-14T09:00:00Z' });

  const confirmedUiIssue = makeRootIssue(53, '已确认界面稿的独立 issue', [
    '## 界面与交互预期',
    '交互',
    '',
    '## 界面稿',
    '当前版本：v1 · https://demo.example.invalid/#/xindong/example/issue-53/v1',
  ].join('\n'), { comments: 1, updated_at: '2026-12-14T07:00:00Z' });

  const inProgressUiIssue = makeRootIssue(54, '已有 PR 的界面 issue', [
    '## 界面与交互预期',
    '交互',
  ].join('\n'), { comments: 0, updated_at: '2026-12-14T06:00:00Z' });

  const noneTierIssue = makeRootIssue(55, '后台逻辑 issue', [
    '## 界面与交互预期',
    '不涉及：纯逻辑',
  ].join('\n'), { comments: 0, updated_at: '2026-12-14T05:00:00Z' });

  const rootWithUiSection = makeRootIssue(56, '[总] 含界面与交互预期段的总 issue', [
    '## 界面与交互预期',
    '交互',
  ].join('\n'), { comments: 0, updated_at: '2026-12-14T04:00:00Z' });

  const fixture = {
    [`api ${searchPath('xindong')}`]: {
      items: [waitingUiIssue, missingUiIssue, confirmedUiIssue, inProgressUiIssue, noneTierIssue, rootWithUiSection],
      total_count: 6,
      incomplete_results: false,
    },
    'api repos/xindong/example/pulls?state=open&per_page=100&page=1': [
      { number: 99, draft: true, body: '任务 issue：xindong/example#54' },
    ],
    'api repos/xindong/example/issues/51/comments?per_page=100&page=1': [
      comment(101, 51, '确认 v1', '2026-12-13T00:00:00Z', user),
    ],
    'api repos/xindong/example/issues/53/comments?per_page=100&page=1': [
      comment(103, 53, '确认 v1', '2026-12-14T00:00:00Z', user),
    ],
  };

  const digest = collectDigest(
    () => ([, path]) => fixture[`api ${path}`],
    { owners: ['xindong'] },
  );
  assert.deepEqual(digest.manual_pending, []);
  assert.equal(digest.ui_waiting_confirm.length, 1);
  assert.equal(digest.ui_waiting_confirm[0].ref, 'xindong/example#51');
  assert.equal(digest.ui_waiting_confirm[0].version, 2);
  assert.equal(digest.ui_waiting_confirm[0].mockup_url, 'https://demo.example.invalid/#/xindong/example/issue-51/v2');
  assert.deepEqual(digest.ui_waiting_confirm[0].points, ['折叠按钮在窄屏下的位置', '空状态引导文案']);
  assert.equal(digest.ui_missing_mockup.length, 1);
  assert.equal(digest.ui_missing_mockup[0].ref, 'xindong/example#52');

  const text = formatManualDigest(digest, { now: new Date('2026-12-15T02:00:00Z') });
  assert.ok(text.includes('等你确认的界面稿'));
  assert.ok(text.includes('xindong/example#51'));
  assert.ok(text.includes('侧边栏面板改版'));
  assert.ok(text.includes('https://demo.example.invalid/#/xindong/example/issue-51/v2'));
  assert.ok(text.includes('折叠按钮在窄屏下的位置'));
  assert.ok(text.includes('BUILD 在补稿'));
  assert.ok(text.includes('xindong/example#52'));
  assert.equal(text.includes('xindong/example#53'), false, '已确认的界面稿不得出现在汇总中');
  assert.equal(text.includes('xindong/example#54'), false, '已有 PR 的界面 issue 不得出现在汇总中');
  assert.equal(text.includes('xindong/example#55'), false, '不涉及档不得出现在汇总中');

  // CLI 端到端：有等确认稿和补稿时输出对应段落；全部为空时输出 0 字节
  const dir = mkdtempSync(join(tmpdir(), 'manual-digest-ui-'));
  try {
    const withUiPath = join(dir, 'with-ui.json');
    writeFileSync(withUiPath, JSON.stringify(fixture));
    const withUiRes = spawnSync(
      process.execPath,
      [digestScript, '--owner', 'xindong', '--gh-fixture', withUiPath, '--now', '2026-12-15T02:00:00Z'],
      { encoding: 'utf8' },
    );
    assert.equal(withUiRes.status, 0, withUiRes.stderr);
    assert.ok(withUiRes.stdout.includes('等你确认的界面稿'));
    assert.ok(withUiRes.stdout.includes('https://demo.example.invalid/#/xindong/example/issue-51/v2'));
    assert.ok(withUiRes.stdout.includes('BUILD 在补稿'));

    const allEmptyPath = join(dir, 'all-empty.json');
    writeFileSync(allEmptyPath, JSON.stringify({
      [`api ${searchPath('xindong')}`]: {
        items: [confirmedUiIssue, inProgressUiIssue, noneTierIssue],
        total_count: 3,
        incomplete_results: false,
      },
      'api repos/xindong/example/pulls?state=open&per_page=100&page=1': [
        { number: 99, draft: true, body: '任务 issue：xindong/example#54' },
      ],
      'api repos/xindong/example/issues/53/comments?per_page=100&page=1': [
        comment(103, 53, '确认 v1', '2026-12-14T00:00:00Z', user),
      ],
    }));
    const emptyRes = spawnSync(
      process.execPath,
      [digestScript, '--owner', 'xindong', '--gh-fixture', allEmptyPath],
      { encoding: 'utf8' },
    );
    assert.equal(emptyRes.status, 0, emptyRes.stderr);
    assert.equal(emptyRes.stdout, '', '稿、补稿和待手测都没有时必须输出 0 字节');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const charterComment = (id, number, mode) => comment(id, number, `批准执行章程：2026-12-16\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
  schema: 'approve-exec/charter@1',
  ...(mode ? { mode } : {}),
  merge: { auto_request: true, bases: ['main'] },
  conflict: { same_file: 'serial' },
  prereview: 'feature',
  early_start: false,
  max_parallel: 1,
  manual_test: '用户',
  user_words: '看板常设授权',
  lead_session: `${'a'.repeat(64)}::owner-session`,
  acceptor_session: `${'b'.repeat(64)}::build-session`,
})} -->`, '2026-12-14T00:00:00Z');

const standaloneFixture = () => {
  const direct = makeRootIssue(60, '去掉生成页签', '## 验收标准\n- [x] SC1 单测。验证：unit\n- [ ] SC2 重新打开默认进画布（证据：看画面）。验证：cindy-mac', { comments: 2 });
  const noCharter = makeRootIssue(61, '没有章程的独立 issue', '## 验收标准\n- [ ] SC1 看画面。验证：cindy-mac', { comments: 1 });
  const leadCharter = makeRootIssue(62, '只有 lead 章程的独立 issue', '## 验收标准\n- [ ] SC1 看画面。验证：cindy-mac', { comments: 2 });
  const subIssue = makeRootIssue(63, '[子1/2] 子 issue 不单独进汇总', '## 验收标准\n- [ ] SC1 看画面。验证：cindy-mac', { comments: 1 });
  const root = makeRootIssue(64, '[总] 原有总 issue 照旧', '## 整体验收\n- [ ] SC1 Mac 看画面。验证：cindy-mac');
  const manual = (id, number) => comment(id, number, '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC2 人工手测：看画面', '2026-12-15T02:00:00Z');
  return {
    [`api ${searchPath('xindong')}`]: {
      items: [direct, noCharter, leadCharter, subIssue, root],
      total_count: 5,
      incomplete_results: false,
    },
    'api repos/xindong/example/issues/60/comments?per_page=100&page=1': [charterComment(201, 60, 'direct'), manual(202, 60)],
    'api repos/xindong/example/issues/61/comments?per_page=100&page=1': [manual(203, 61)],
    'api repos/xindong/example/issues/62/comments?per_page=100&page=1': [charterComment(204, 62), manual(205, 62)],
    'api repos/xindong/example/issues/63/comments?per_page=100&page=1': [manual(206, 63)],
    'api repos/xindong/example/issues/64/comments?per_page=100&page=1': [manual(207, 64)],
    'api repos/xindong/example/issues/60/timeline?per_page=100&page=1': [{
      event: 'cross-referenced',
      source: { issue: { body: '任务 issue：xindong/example#60', pull_request: { url: 'https://api.github.com/repos/xindong/example/pulls/88' } } },
    }],
    'api repos/xindong/example/pulls/88': { state: 'closed', merged_at: '2026-12-15T01:00:00Z', head: { sha: 'c'.repeat(40) }, html_url: 'https://github.com/xindong/example/pull/88' },
    'api repos/xindong/example/issues/64': { body: '## 整体验收\n- [ ] SC1 Mac 看画面。验证：cindy-mac' },
    'api repos/xindong/example/issues/64/sub_issues?per_page=100': [],
  };
};

test('#249 SC3 独立 issue 有 direct 章程且最新验收为待人工手测时列出；无章程、lead 章程和 [子] 不列；总 issue 照旧', () => {
  const fixture = standaloneFixture();
  const read = [];
  const pending = collectManualPending(
    () => ([, path]) => {
      read.push(path);
      return fixture[`api ${path}`];
    },
    { owners: ['xindong'] },
  );
  assert.deepEqual(pending.map((item) => [item.root, item.kind]), [
    ['xindong/example#60', 'standalone'],
    ['xindong/example#64', 'root'],
  ]);
  assert.deepEqual(pending[0].unchecked, [{ id: 'SC2', text: 'SC2 重新打开默认进画布（证据：看画面）。验证：cindy-mac' }]);
  assert.equal(read.some((p) => p.includes('issues/63/')), false, '[子] 开头的子 issue 不读评论');

  const text = formatManualDigest(pending, { now: new Date('2026-12-16T02:00:00Z') });
  assert.ok(text.includes('xindong/example#60 去掉生成页签'));
  assert.ok(text.includes('  独立 issue：https://github.com/xindong/example/issues/60'));
  assert.ok(text.includes('  总 issue：https://github.com/xindong/example/issues/64'));
  for (const ref of ['#61', '#62', '#63']) assert.equal(text.includes(`xindong/example${ref}`), false, `${ref} 不得列入`);
});

test('#249 SC3 待手测项有对照页结果文件时附对照页链接，没有就不附；CLI 用 --demo-base 端到端', async () => {
  const pending = [
    { root: 'xindong/example#60', kind: 'standalone', title: 't', url: null, verdict_number: 1, verdict_url: null, verdict_at: null, unchecked: [] },
    { root: 'xindong/example#64', kind: 'root', title: 't', url: null, verdict_number: 1, verdict_url: null, verdict_at: null, unchecked: [] },
  ];
  const skipped = [];
  await attachComparePages(pending, {
    base: 'https://demo.example.invalid',
    prsFor: (item) => {
      if (item.kind === 'root') throw new Error('HTTP 502');
      return ['xindong/example#88', 'xindong/example#89'];
    },
    probe: async (url) => url.includes('/pr-88/'),
    onSkip: (s) => skipped.push(s),
  });
  assert.deepEqual(pending[0].compare_pages, ['https://demo.example.invalid/demos/xindong/example/pr-88/real/index.html']);
  assert.equal(pending[1].compare_pages, undefined);
  assert.deepEqual(skipped, [{ root: 'xindong/example#64', reason: '对照页：HTTP 502' }]);
  const text = formatManualDigest(pending, { now: new Date('2026-12-16T02:00:00Z') });
  assert.ok(text.includes('  对照页：https://demo.example.invalid/demos/xindong/example/pr-88/real/index.html'));

  // 没有演示站地址时不查、不附
  const untouched = [{ ...pending[1] }];
  await attachComparePages(untouched, { base: null, prsFor: () => { throw new Error('不该调用'); }, probe: async () => true });
  assert.equal(untouched[0].compare_pages, undefined);

  const server = createServer((req, res) => {
    if (req.url === '/demos/xindong/example/pr-88/real/result.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ tool: 'qa-hifi-demo/real-compare', states: [{ key: 'a', images: { mock: 'img/a.mock.png', real: 'img/a.real.png' } }] }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'manual-digest-standalone-'));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const fixturePath = join(dir, 'standalone.json');
    writeFileSync(fixturePath, JSON.stringify(standaloneFixture()));
    const res = await new Promise((resolveRun) => {
      const child = spawn(process.execPath, [digestScript, '--owner', 'xindong', '--gh-fixture', fixturePath, '--now', '2026-12-16T02:00:00Z', '--demo-base', origin]);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (status) => resolveRun({ status, stdout, stderr }));
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('xindong/example#60'));
    assert.ok(res.stdout.includes(`  对照页：${origin}/demos/xindong/example/pr-88/real/index.html`));
    assert.ok(res.stdout.includes('xindong/example#64'));
    assert.equal(res.stdout.split('对照页：').length - 1, 1, '只有 #60 有对照页');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审查修复：对照页按 PR 单独隔离并去重；关了没合的 PR 不算；夹具模式不读本机演示站配置；空 --demo-base 拒绝', async () => {
  const items = [{ root: 'xindong/example#10', kind: 'root', title: 't', url: null, verdict_number: 1, verdict_url: null, verdict_at: null, unchecked: [] }];
  const skipped = [];
  await attachComparePages(items, {
    base: 'https://demo.example.invalid',
    prsFor: () => ['xindong/example#1', 'xindong/example#2', 'xindong/example#1', 'xindong/example#3'],
    probe: async (url) => {
      if (url.includes('/pr-2/')) throw new Error('HTTP 502');
      return true;
    },
    onSkip: (s) => skipped.push(s),
  });
  assert.deepEqual(items[0].compare_pages, [
    'https://demo.example.invalid/demos/xindong/example/pr-1/real/index.html',
    'https://demo.example.invalid/demos/xindong/example/pr-3/real/index.html',
  ]);
  assert.deepEqual(skipped, [{ root: 'xindong/example#10', reason: '对照页：xindong/example#2：HTTP 502' }]);

  const fixture = standaloneFixture();
  fixture['api repos/xindong/example/issues/60/timeline?per_page=100&page=1'].push({
    event: 'cross-referenced',
    source: { issue: { body: '任务 issue：xindong/example#60', pull_request: { url: 'https://api.github.com/repos/xindong/example/pulls/90' } } },
  });
  fixture['api repos/xindong/example/pulls/90'] = { state: 'closed', merged_at: null, head: { sha: 'd'.repeat(40) }, html_url: 'https://github.com/xindong/example/pull/90' };
  const gh = ([, path]) => fixture[`api ${path}`];
  assert.deepEqual(prsForItem(gh, { root: 'xindong/example#60', kind: 'standalone' }), ['xindong/example#88']);

  const dir = mkdtempSync(join(tmpdir(), 'manual-digest-offline-'));
  try {
    const fixturePath = join(dir, 'standalone.json');
    const localValues = join(dir, 'local-values.json');
    writeFileSync(fixturePath, JSON.stringify(standaloneFixture()));
    writeFileSync(localValues, JSON.stringify({ internal_hosts: { demo_site_host: '127.0.0.1:1' } }));
    const env = { ...process.env, AI_WORKSPACE_LOCAL_VALUES: localValues };
    const res = spawnSync(process.execPath, [digestScript, '--owner', 'xindong', '--gh-fixture', fixturePath, '--now', '2026-12-16T02:00:00Z'], { encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '', '夹具模式不得读本机演示站配置、不得发请求');
    assert.equal(res.stdout.includes('对照页：'), false);
    const empty = spawnSync(process.execPath, [digestScript, '--demo-base', ' '], { encoding: 'utf8', env });
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /--demo-base 需要 http\(s\) 开头/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#308 SC1-SC3 界面稿两节跳过仅指派给别人的 issue，空/含本人照旧列出，待人工手测不受影响', () => {
  const waitingBody = (num) => [
    '## 界面与交互预期',
    '样式',
    '',
    '## 界面稿',
    `当前版本：v1 · https://demo.example.invalid/#/xindong/example/issue-${num}/v1`,
    '请确认：',
    '- 按钮配色与间距',
  ].join('\n');

  const missingBody = [
    '## 界面与交互预期',
    '样式',
  ].join('\n');

  // SC1: assignees 只有别人（有未确认界面稿 & 缺稿）均跳过
  const otherWaiting = makeRootIssue(71, '交给协作者的待确认样式稿', waitingBody(71), {
    comments: 0,
    updated_at: '2026-12-16T01:00:00Z',
    assignees: [{ login: 'teammate' }],
  });
  const otherMissing = makeRootIssue(72, '交给协作者的缺稿样式项', missingBody, {
    comments: 0,
    updated_at: '2026-12-16T02:00:00Z',
    assignees: [{ login: 'teammate' }, { login: 'colleague' }],
  });
  const otherSingular = makeRootIssue(73, '仅 singular assignee 指向别人', missingBody, {
    comments: 0,
    updated_at: '2026-12-16T02:30:00Z',
    assignee: { login: 'teammate' },
  });
  const otherLazy = makeRootIssue(74, '无内联正文且详单仅指派给别人', undefined, {
    comments: 0,
    updated_at: '2026-12-16T02:45:00Z',
  });

  // SC2: assignees 为空或含本人（含大小写不敏感、与他人共同指派）照旧列出
  const emptyWaiting = makeRootIssue(75, '未指派的待确认样式稿', waitingBody(75), {
    comments: 0,
    updated_at: '2026-12-16T03:00:00Z',
    assignees: [],
  });
  const selfWaiting = makeRootIssue(76, '指派给本人的待确认样式稿', waitingBody(76), {
    comments: 0,
    updated_at: '2026-12-16T04:00:00Z',
    assignees: [{ login: 'PraiseZhu' }],
  });
  const sharedMissing = makeRootIssue(77, '本人与协作者共同指派的缺稿项', missingBody, {
    comments: 0,
    updated_at: '2026-12-16T05:00:00Z',
    assignees: [{ login: 'teammate' }, { login: 'praisezhu' }],
  });

  // SC3: 待人工手测一节对指派给别人的总 issue（及 direct 独立 issue）照旧列出
  const assignedRootManual = makeRootIssue(78, '[总] 指派给别人的待人工手测总 issue', [
    '## 整体验收',
    '- [ ] SC1 真机看画面。验证：cindy-mac',
  ].join('\n'), {
    comments: 1,
    updated_at: '2026-12-16T06:00:00Z',
    assignees: [{ login: 'teammate' }],
  });
  const assignedStandaloneManual = makeRootIssue(79, '指派给别人的待人工手测独立 issue', [
    '## 界面与交互预期',
    '样式',
    '## 验收标准',
    '- [ ] SC1 真机看画面。验证：cindy-mac',
  ].join('\n'), {
    comments: 2,
    updated_at: '2026-12-16T07:00:00Z',
    assignees: [{ login: 'teammate' }],
  });

  const fixture = {
    [`api ${searchPath('xindong')}`]: {
      items: [
        otherWaiting,
        otherMissing,
        otherSingular,
        otherLazy,
        emptyWaiting,
        selfWaiting,
        sharedMissing,
        assignedRootManual,
        assignedStandaloneManual,
      ],
      total_count: 9,
      incomplete_results: false,
    },
    'api repos/xindong/example/pulls?state=open&per_page=100&page=1': [],
    'api repos/xindong/example/issues/74': {
      number: 74,
      body: missingBody,
      assignees: [{ login: 'teammate' }],
    },
    'api repos/xindong/example/issues/78/comments?per_page=100&page=1': [
      comment(301, 78, '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 人工手测：看画面', '2026-12-16T02:00:00Z'),
    ],
    'api repos/xindong/example/issues/79/comments?per_page=100&page=1': [
      charterComment(302, 79, 'direct'),
      comment(303, 79, '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 人工手测：看画面', '2026-12-16T03:00:00Z'),
    ],
  };

  const digest = collectDigest(
    () => ([, path]) => {
      const key = `api ${path}`;
      assert.ok(Object.hasOwn(fixture, key), `unexpected gh call: ${path}`);
      return fixture[key];
    },
    { owners: ['xindong'] },
  );

  // SC1 & SC2: 界面稿两节只含空或含本人的 issue，跳过仅指派给别人的
  assert.deepEqual(
    digest.ui_waiting_confirm.map((item) => item.ref),
    ['xindong/example#75', 'xindong/example#76'],
  );
  assert.deepEqual(digest.ui_waiting_confirm[0], {
    ref: 'xindong/example#75',
    title: '未指派的待确认样式稿',
    url: 'https://github.com/xindong/example/issues/75',
    tier: 'style',
    version: 1,
    mockup_url: 'https://demo.example.invalid/#/xindong/example/issue-75/v1',
    points: ['按钮配色与间距'],
    updated_at: '2026-12-16T03:00:00Z',
  });
  assert.deepEqual(
    digest.ui_missing_mockup.map((item) => item.ref),
    ['xindong/example#77'],
  );
  assert.deepEqual(digest.ui_missing_mockup[0], {
    ref: 'xindong/example#77',
    title: '本人与协作者共同指派的缺稿项',
    url: 'https://github.com/xindong/example/issues/77',
    tier: 'style',
    updated_at: '2026-12-16T05:00:00Z',
  });

  // SC3: 待人工手测一节对指派给别人的总 issue 与 direct 独立 issue 照旧列出，且 #79 不重复进入补稿
  assert.deepEqual(
    digest.manual_pending.map((item) => item.root),
    ['xindong/example#78', 'xindong/example#79'],
  );

  const text = formatManualDigest(digest, { now: new Date('2026-12-17T02:00:00Z') });
  assert.ok(text.includes('等你确认的界面稿（共 2 个）'));
  assert.ok(text.includes('xindong/example#75'));
  assert.ok(text.includes('xindong/example#76'));
  assert.ok(text.includes('BUILD 在补稿（共 1 个）'));
  assert.ok(text.includes('xindong/example#77'));
  assert.ok(text.includes('待人工手测 issue 汇总（共 2 个）'));
  assert.ok(text.includes('xindong/example#78'));
  assert.ok(text.includes('xindong/example#79'));
  for (const skippedRef of ['#71', '#72', '#73', '#74']) {
    assert.equal(text.includes(`xindong/example${skippedRef}`), false, `仅指派给别人的 ${skippedRef} 不得出现在界面稿两节`);
  }
});
