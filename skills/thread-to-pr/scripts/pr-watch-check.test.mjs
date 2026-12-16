// 运行：node --test pr-watch-check.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.PRWATCH_IMPORT = '1';
const { readPr, toSnapshot } = await import('./pr-watch-check.mjs');
const SCRIPT = fileURLToPath(new URL('./pr-watch-check.mjs', import.meta.url));

const basePr = {
  state: 'OPEN',
  headRefOid: 'abc',
  mergeStateStatus: 'BLOCKED',
  reviewDecision: '',
  statusCheckRollup: [{ name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  reviews: [],
  comments: [],
};

// 用假 gh 跑一次脚本，返回退出码
function runWith(pr, stateFile) {
  const dir = mkdtempSync(join(tmpdir(), 'prwatch-'));
  const gh = join(dir, 'gh');
  writeFileSync(gh, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(pr)}\nEOF\n`);
  chmodSync(gh, 0o755);
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PRWATCH_IMPORT: '',
      PATH: `${dir}:${process.env.PATH}`,
      PRWATCH_REPO: 'o/r',
      PRWATCH_PR: '1',
      PRWATCH_STATE: stateFile,
    },
  });
  return res;
}

test('首次运行放行，PR 没变化时跳过', () => {
  const state = join(mkdtempSync(join(tmpdir(), 'prwatch-state-')), 'watch-state.json');
  const first = runWith(basePr, state);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /CINDY_PRECHECK_OK/);
  const second = runWith(basePr, state);
  assert.equal(second.status, 2, second.stderr);
});

test('新评论或检查结论变化时放行', () => {
  const state = join(mkdtempSync(join(tmpdir(), 'prwatch-state-')), 'watch-state.json');
  assert.equal(runWith(basePr, state).status, 0);
  const commented = { ...basePr, comments: [{ createdAt: '2026-10-29T08:00:00Z' }] };
  assert.equal(runWith(commented, state).status, 0);
  const failed = {
    ...commented,
    statusCheckRollup: [{ name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE' }],
  };
  assert.equal(runWith(failed, state).status, 0);
  assert.equal(runWith(failed, state).status, 2);
});

test('gh 失败时非 0 非 2 退出（fail-closed）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prwatch-'));
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho boom >&2\nexit 1\n');
  chmodSync(join(dir, 'gh'), 0o755);
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, PRWATCH_IMPORT: '', PATH: `${dir}:${process.env.PATH}`, PRWATCH_REPO: 'o/r', PRWATCH_PR: '1', PRWATCH_STATE: join(dir, 's.json') },
  });
  assert.equal(res.status, 1);
  assert.doesNotMatch(res.stdout, /CINDY_PRECHECK_OK/);
});

test('占位未替换时拒绝运行', () => {
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, PRWATCH_IMPORT: '', PRWATCH_REPO: '__REPO__' },
  });
  assert.equal(res.status, 1);
});

test('有未结束的检查时每 30 分钟换一次 pendingTick', () => {
  const pending = { ...basePr, statusCheckRollup: [{ name: 'verify', status: 'IN_PROGRESS', conclusion: '' }] };
  const t0 = Date.UTC(2026, 9, 29, 8, 0);
  assert.equal(toSnapshot(pending, t0).pendingTick, toSnapshot(pending, t0 + 10 * 60_000).pendingTick);
  assert.notEqual(toSnapshot(pending, t0).pendingTick, toSnapshot(pending, t0 + 31 * 60_000).pendingTick);
  assert.equal(toSnapshot(basePr, t0).pendingTick, null);
});

test('检查只在排队、运行中之间变化时不算变化；出结论才放行', () => {
  const t0 = Date.UTC(2026, 10, 8, 8, 0);
  const queued = { ...basePr, statusCheckRollup: [{ name: 'verify', status: 'QUEUED', conclusion: '' }] };
  const running = { ...basePr, statusCheckRollup: [{ name: 'verify', status: 'IN_PROGRESS', conclusion: '' }] };
  assert.equal(JSON.stringify(toSnapshot(queued, t0)), JSON.stringify(toSnapshot(running, t0)));
  assert.notEqual(JSON.stringify(toSnapshot(running, t0)), JSON.stringify(toSnapshot(basePr, t0)));
});

test('#192 SC1 pr-watch-check 对 PraiseZhu、xindong 走 PraiseDEVIN（未装仓按备选回退），makecindy/cindy 回退个人留 1 行', () => {
  const seen = [];
  const getToken = (owner, opts) => {
    if (owner === 'makecindy' || (opts.app === 'PraiseDEVIN' && opts.repository === 'xindong/cindy-mivo-plugin')) {
      const err = new Error(`没有 owner ${owner} 的安装`);
      err.code = 'MISSING_INSTALLATION';
      throw err;
    }
    return `${opts.app}-${owner}-token`;
  };
  const exec = (bin, args, opts) => {
    seen.push({ bin, args, env: opts.env });
    return JSON.stringify(basePr);
  };
  const baseEnv = { PATH: process.env.PATH, GH_TOKEN: 'personal', GITHUB_TOKEN: 'personal2' };

  readPr({ repo: 'PraiseZhu/project-skills', pr: 12, exec, env: baseEnv, getToken });
  readPr({ repo: 'xindong/mivo-canvas-plugin', pr: 34, exec, env: baseEnv, getToken });
  readPr({ repo: 'xindong/cindy-mivo-plugin', pr: 56, exec, env: baseEnv, getToken });

  assert.equal(seen[0].env.GH_APP, 'PraiseDEVIN');
  assert.equal(seen[0].env.GH_TOKEN, 'PraiseDEVIN-PraiseZhu-token');
  assert.equal(seen[0].env.GITHUB_TOKEN, undefined);
  assert.equal(seen[1].env.GH_APP, 'PraiseDEVIN');
  assert.equal(seen[1].env.GH_TOKEN, 'PraiseDEVIN-xindong-token');
  assert.equal(seen[2].env.GH_APP, 'PraiseBuild');
  assert.equal(seen[2].env.GH_TOKEN, 'PraiseBuild-xindong-token');

  let stderrText = '';
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrText += String(chunk); return true; };
  try {
    readPr({ repo: 'makecindy/cindy', pr: 9, exec, env: baseEnv, getToken });
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(seen[3].env.GH_TOKEN, undefined);
  assert.equal(seen[3].env.GH_APP, undefined);
  assert.equal(seen[3].env.GITHUB_TOKEN, undefined);
  const fallbackLines = stderrText.trim().split('\n').filter((line) => line.includes('personal_fallback'));
  assert.deepEqual(fallbackLines, ['personal_fallback: makecindy']);
});
