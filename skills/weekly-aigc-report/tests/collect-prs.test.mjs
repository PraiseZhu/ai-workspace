import assert from 'node:assert/strict';
import test from 'node:test';
import { collectLive, coveredSearchExclusions, ghSearch } from '../scripts/collect-prs.mjs';

test('#192 SC1 collect-prs 对 PraiseZhu、xindong 走 PraiseTriage，makecindy/cindy 回退个人并留 1 行 personal_fallback', () => {
  const seen = [];
  const getToken = (owner, opts) => {
    if (owner === 'makecindy') {
      const err = new Error(`没有 owner ${owner} 的安装`);
      err.code = 'MISSING_INSTALLATION';
      throw err;
    }
    return `${opts.app}-${owner}-token`;
  };
  const spawn = (bin, args, opts) => {
    seen.push({ bin, args, env: opts.env });
    if (args.includes('--owner=PraiseZhu')) {
      return { status: 0, stdout: JSON.stringify([{ number: 1, title: 'ps', repository: { nameWithOwner: 'PraiseZhu/project-skills' }, state: 'MERGED', url: 'https://github.com/PraiseZhu/project-skills/pull/1', createdAt: '2026-12-08T01:00:00Z' }]) };
    }
    if (args.includes('--owner=xindong')) {
      return { status: 0, stdout: JSON.stringify([{ number: 2, title: 'mivo', repository: { nameWithOwner: 'xindong/mivo-canvas-plugin' }, state: 'MERGED', url: 'https://github.com/xindong/mivo-canvas-plugin/pull/2', createdAt: '2026-12-09T01:00:00Z' }]) };
    }
    return { status: 0, stdout: JSON.stringify([{ number: 3, title: 'cindy', repository: { nameWithOwner: 'makecindy/cindy' }, state: 'OPEN', url: 'https://github.com/makecindy/cindy/pull/3', createdAt: '2026-12-10T01:00:00Z' }]) };
  };

  let stderrText = '';
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrText += String(chunk); return true; };
  let live;
  try {
    live = collectLive(
      { start: '2026-12-07T00:00:00.000Z', end: '2026-12-14T00:00:00.000Z' },
      {
        owners: ['PraiseZhu', 'xindong', 'makecindy/cindy'],
        spawn,
        env: { PATH: process.env.PATH, GH_TOKEN: 'personal', GITHUB_TOKEN: 'personal2' },
        getToken,
      },
    );
  } finally {
    process.stderr.write = origWrite;
  }

  assert.equal(live.rows.length, 3);
  assert.equal(seen.length, 3);
  for (const call of seen) {
    assert.equal(call.bin, 'gh');
    assert.ok(call.args.includes('--author=PraiseZhu'));
    assert.equal(call.args.includes('--author=@me'), false);
  }
  assert.equal(seen[0].env.GH_APP, 'PraiseTriage');
  assert.equal(seen[0].env.GH_TOKEN, 'PraiseTriage-PraiseZhu-token');
  assert.equal(seen[0].env.GITHUB_TOKEN, undefined);
  assert.equal(seen[1].env.GH_APP, 'PraiseTriage');
  assert.equal(seen[1].env.GH_TOKEN, 'PraiseTriage-xindong-token');
  assert.equal(seen[2].env.GH_APP, undefined);
  assert.equal(seen[2].env.GH_TOKEN, undefined);
  assert.equal(seen[2].env.GITHUB_TOKEN, undefined);

  const fallbackLines = stderrText.trim().split('\n').filter((line) => line.includes('personal_fallback'));
  assert.deepEqual(fallbackLines, ['personal_fallback: makecindy']);

  // 单次 ghSearch 传 repo 也支持
  const single = ghSearch('2026-12-07..2026-12-13', { repo: 'PraiseZhu/project-skills', spawn, env: { PATH: process.env.PATH }, getToken });
  assert.equal(single.length, 1);
  assert.equal(seen[3].env.GH_APP, 'PraiseTriage');
  assert.equal(seen[3].env.GH_TOKEN, 'PraiseTriage-PraiseZhu-token');
});

test('#192 预审回归：默认周报不漏第四仓主与未装仓，且重叠目标满页去重不中断游标', () => {
  const seen = [];
  const getToken = (owner, opts) => `${opts.app}-${owner}-token`;
  const spawn = (bin, args, opts) => {
    seen.push({ args, env: opts.env });
    if (args.includes('--owner=PraiseZhu')) {
      return { status: 0, stdout: JSON.stringify([{ number: 1, title: 'p1', repository: { nameWithOwner: 'PraiseZhu/project-skills' }, state: 'MERGED', url: 'https://github.com/PraiseZhu/project-skills/pull/1', createdAt: '2026-12-08T01:00:00Z' }]) };
    }
    if (args.includes('--owner=xindong')) {
      return { status: 0, stdout: JSON.stringify([{ number: 2, title: 'x1', repository: { nameWithOwner: 'xindong/mivo-canvas-plugin' }, state: 'MERGED', url: 'https://github.com/xindong/mivo-canvas-plugin/pull/2', createdAt: '2026-12-09T01:00:00Z' }]) };
    }
    assert.ok(args.includes('--'));
    for (const term of coveredSearchExclusions()) assert.ok(args.includes(term));
    return {
      status: 0,
      stdout: JSON.stringify([
        { number: 3, title: 'cindy-1', repository: { nameWithOwner: 'makecindy/cindy' }, state: 'OPEN', url: 'https://github.com/makecindy/cindy/pull/3', createdAt: '2026-12-10T01:00:00Z' },
        { number: 4, title: 'cindy-2', repository: { nameWithOwner: 'makecindy/cindy' }, state: 'MERGED', url: 'https://github.com/makecindy/cindy/pull/4', createdAt: '2026-12-10T01:30:00Z' },
        { number: 5, title: 'fourth-owner', repository: { nameWithOwner: 'fourth-org/tool' }, state: 'OPEN', url: 'https://github.com/fourth-org/tool/pull/5', createdAt: '2026-12-10T02:00:00Z' },
        { number: 6, title: 'xdmaker', repository: { nameWithOwner: 'xindong/xdmaker' }, state: 'OPEN', url: 'https://github.com/xindong/xdmaker/pull/6', createdAt: '2026-12-10T03:00:00Z' },
      ]),
    };
  };

  let stderrText = '';
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrText += String(chunk); return true; };
  let live;
  try {
    live = collectLive(
      { start: '2026-12-07T00:00:00.000Z', end: '2026-12-14T00:00:00.000Z' },
      { spawn, env: { PATH: process.env.PATH, GH_TOKEN: 'personal' }, getToken },
    );
  } finally {
    process.stderr.write = origWrite;
  }
  assert.deepEqual(live.rows.map((r) => r.repository.nameWithOwner), [
    'PraiseZhu/project-skills',
    'xindong/mivo-canvas-plugin',
    'makecindy/cindy',
    'makecindy/cindy',
    'fourth-org/tool',
    'xindong/xdmaker',
  ]);
  assert.equal(seen[0].env.GH_APP, 'PraiseTriage');
  assert.equal(seen[1].env.GH_APP, 'PraiseTriage');
  assert.equal(seen[2].env.GH_APP, undefined);
  assert.equal(seen[2].env.GH_TOKEN, undefined);
  const fallbackLines = stderrText.trim().split('\n').filter((line) => line.includes('personal_fallback'));
  assert.deepEqual(fallbackLines, [
    'personal_fallback: makecindy',
    'personal_fallback: fourth-org',
    'personal_fallback: xindong',
  ]);

  // 重叠范围：第二个目标首批 100 条全部已在 seen 中，仍能按原始页最后时间推进游标，不报 fetch_failed page_cursor
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    number: i + 1,
    title: `pr-${i + 1}`,
    repository: { nameWithOwner: 'PraiseZhu/project-skills' },
    state: 'MERGED',
    url: `https://github.com/PraiseZhu/project-skills/pull/${i + 1}`,
    createdAt: i < 50 ? '2026-12-08T01:00:00Z' : '2026-12-09T01:00:00Z',
  }));
  const page2 = [{
    number: 101,
    title: 'pr-101',
    repository: { nameWithOwner: 'PraiseZhu/project-skills' },
    state: 'MERGED',
    url: 'https://github.com/PraiseZhu/project-skills/pull/101',
    createdAt: '2026-12-10T01:00:00Z',
  }];
  const overlapSpawn = (bin, args) => {
    if (args.includes('--created=2026-12-07..2026-12-13')) return { status: 0, stdout: JSON.stringify(page1) };
    if (args.includes('--created=2026-12-10..2026-12-13')) return { status: 0, stdout: JSON.stringify(page2) };
    throw new Error(`unexpected args: ${args.join(' ')}`);
  };
  const overlap = collectLive(
    { start: '2026-12-07T00:00:00.000Z', end: '2026-12-14T00:00:00.000Z' },
    { owners: ['PraiseZhu', 'PraiseZhu/project-skills'], spawn: overlapSpawn, env: { PATH: process.env.PATH }, getToken },
  );
  assert.equal(overlap.rows.length, 101);
});
