import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRequestedPermissions } from '../../approve-exec/scripts/lib/app-token.mjs';
import { BUILD_DISPATCH_FOOTER } from '../../approve-exec/scripts/lib/build-dispatch-footer.mjs';
import { classifyFlaky, FLAKY_SIGNATURES } from '../scripts/lib/main-red-signatures.mjs';
import {
  buildDraft,
  collectFacts,
  isStaleLock,
  main,
  REPEAT_RERUN_MESSAGE,
  rerunFailedJobs,
  sanitizeDraftText,
  SEVEN_DAYS_MS,
  stateFilePath,
} from '../scripts/main-red.mjs';

function runCliAsync(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 15_000 }, (error, stdout, stderr) => {
      resolve({
        status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
      });
    });
  });
}

const CLI = fileURLToPath(new URL('../scripts/main-red.mjs', import.meta.url));
const FIXTURES_DIR = fileURLToPath(new URL('./fixtures/main-red', import.meta.url));
const SKILL_MD = fileURLToPath(new URL('../SKILL.md', import.meta.url));
const README_MD = fileURLToPath(new URL('../README.md', import.meta.url));

const FIXTURE_1210 = JSON.parse(readFileSync(join(FIXTURES_DIR, 'run-49100000201-attempt1.json'), 'utf8'));
const LOG_1210_ETXTBSY = readFileSync(join(FIXTURES_DIR, 'job-150000000103-etxtbsy.txt'), 'utf8');
const LOG_1210_VERIFY = readFileSync(join(FIXTURES_DIR, 'job-150000000105-mivo-verify.txt'), 'utf8');
const FIXTURE_TYPECHECK = JSON.parse(readFileSync(join(FIXTURES_DIR, 'run-typecheck-failure.json'), 'utf8'));
const LOG_TYPECHECK = readFileSync(join(FIXTURES_DIR, 'job-typecheck-failure.txt'), 'utf8');

const FAKE_QA_TOKEN = 'test-praise-qa-token-value';
const NOW = Date.parse('2026-12-13T12:00:00Z');

function makeTempStateDir() {
  return mkdtempSync(join(tmpdir(), 'build-accept-main-red-'));
}

function makeFakeGithub({
  repo = 'xindong/cindy-mivo-plugin',
  runsByAttempt = {},
  jobsByAttempt = {},
  logsByJob = {},
  annotationsByJob = {},
  workflowRuns = [],
  compareBySpec = {},
  pullsByCommit = {},
  rerunStatus = 201,
  rerunDelayMs = 0,
} = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({
      method: req.method,
      path: url.pathname,
      search: url.search,
      auth: req.headers.authorization ?? null,
    });

    const sendJson = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(data === null ? '' : JSON.stringify(data));
    };

    const prefix = `/repos/${repo}`;
    if (!url.pathname.startsWith(prefix)) {
      return sendJson(404, { message: 'repo not found' });
    }
    const sub = url.pathname.slice(prefix.length);

    const rerunMatch = /^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(sub);
    if (req.method === 'POST' && rerunMatch) {
      if (rerunDelayMs > 0) {
        setTimeout(() => sendJson(rerunStatus, null), rerunDelayMs);
        return;
      }
      return sendJson(rerunStatus, null);
    }

    const annotations = /^\/check-runs\/(\d+)\/annotations$/.exec(sub);
    if (annotations) {
      const messages = annotationsByJob[annotations[1]];
      return messages ? sendJson(200, messages) : sendJson(503, { message: 'unavailable' });
    }

    const jobsMatch = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(sub);
    if (req.method === 'GET' && jobsMatch) {
      const key = `${jobsMatch[1]}:${jobsMatch[2]}`;
      const payload = jobsByAttempt[key];
      return payload ? sendJson(200, payload) : sendJson(404, { message: 'jobs not found' });
    }

    const attemptRunMatch = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)$/.exec(sub);
    if (req.method === 'GET' && attemptRunMatch) {
      const key = `${attemptRunMatch[1]}:${attemptRunMatch[2]}`;
      const payload = runsByAttempt[key];
      return payload ? sendJson(200, payload) : sendJson(404, { message: 'attempt not found' });
    }

    const runMatch = /^\/actions\/runs\/(\d+)$/.exec(sub);
    if (req.method === 'GET' && runMatch) {
      const key = `${runMatch[1]}:1`;
      const payload = runsByAttempt[key];
      return payload ? sendJson(200, payload) : sendJson(404, { message: 'run not found' });
    }

    const logMatch = /^\/actions\/jobs\/(\d+)\/logs$/.exec(sub);
    if (req.method === 'GET' && logMatch) {
      const body = logsByJob[logMatch[1]];
      if (body === undefined) return sendJson(404, { message: 'log not found' });
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && (/^\/actions\/workflows\/\d+\/runs$/.test(sub) || sub === '/actions/runs')) {
      return sendJson(200, { total_count: workflowRuns.length, workflow_runs: workflowRuns });
    }

    const compareMatch = /^\/compare\/(.+)$/.exec(sub);
    if (req.method === 'GET' && compareMatch) {
      const spec = decodeURIComponent(compareMatch[1]);
      const payload = compareBySpec[spec] ?? { commits: [] };
      return sendJson(200, payload);
    }

    const pullsMatch = /^\/commits\/([^/]+)\/pulls$/.exec(sub);
    if (req.method === 'GET' && pullsMatch) {
      const sha = decodeURIComponent(pullsMatch[1]);
      return sendJson(200, pullsByCommit[sha] ?? []);
    }

    return sendJson(404, { message: `unhandled ${req.method} ${sub}` });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        apiBase: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(done);
        }),
      });
    });
  });
}

test('SC1：12-10 运行 49100000201 第 1 次尝试夹具判 flaky=true、signature=ETXTBSY；类型检查失败对照夹具判 flaky=false、signature=null', async () => {
  const stateDir = makeTempStateDir();
  const tokenCalls = [];
  const fakeGetToken = (owner, opts) => {
    tokenCalls.push({ owner, ...opts });
    return FAKE_QA_TOKEN;
  };

  const gh = await makeFakeGithub({
    runsByAttempt: {
      '49100000201:1': FIXTURE_1210.run,
      '49100000101:1': FIXTURE_TYPECHECK.run,
    },
    jobsByAttempt: {
      '49100000201:1': FIXTURE_1210.jobs,
      '49100000101:1': FIXTURE_TYPECHECK.jobs,
    },
    logsByJob: {
      150000000103: LOG_1210_ETXTBSY,
      150000000105: LOG_1210_VERIFY,
      150000000002: LOG_TYPECHECK,
      150000000003: 'Error: canvas: failure\n',
    },
    workflowRuns: [...FIXTURE_1210.workflow_runs, ...FIXTURE_TYPECHECK.workflow_runs],
    compareBySpec: {
      'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee...dddddddddddddddddddddddddddddddddddddddd': FIXTURE_1210.compare,
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb...aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa': FIXTURE_TYPECHECK.compare,
    },
    pullsByCommit: {
      ...FIXTURE_1210.commit_pulls,
      ...FIXTURE_TYPECHECK.commit_pulls,
    },
  });

  try {
    const flakyFacts = await collectFacts({
      runId: 49100000201,
      attempt: 1,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW,
      getToken: fakeGetToken,
    });

    assert.equal(flakyFacts.run_id, 49100000201);
    assert.equal(flakyFacts.attempt, 1);
    assert.equal(flakyFacts.flaky, true);
    assert.equal(flakyFacts.signature, 'ETXTBSY');
    assert.equal(flakyFacts.duplicate, false);
    assert.deepEqual(
      flakyFacts.failed_jobs.map((j) => j.name),
      ['Ownership and import boundaries', 'mivo-verify'],
    );
    assert.ok(flakyFacts.failed_jobs[0].log_tail.some((line) => line.includes('ETXTBSY')));
    assert.equal(flakyFacts.last_green_sha, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
    assert.deepEqual(flakyFacts.merged_prs, [114]);
    assert.equal(JSON.stringify(flakyFacts).includes(FAKE_QA_TOKEN), false, 'facts 输出不得含令牌');

    const brokenFacts = await collectFacts({
      runId: 49100000101,
      attempt: 1,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW,
      getToken: fakeGetToken,
    });

    assert.equal(brokenFacts.flaky, false);
    assert.equal(brokenFacts.signature, null);
    assert.deepEqual(
      brokenFacts.failed_jobs.map((j) => j.name),
      ['Canvas application tests and build', 'mivo-verify'],
    );
    assert.ok(brokenFacts.failed_jobs[0].log_tail.some((line) => line.includes('TS2322')));

    assert.equal(tokenCalls[0].app, 'Praise QA');
    assert.equal(tokenCalls[0].owner, 'xindong');
    assert.equal(tokenCalls[0].permissions.actions, 'read');
  } finally {
    await gh.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('SC2：最后一次绿与本次红之间有 2 个合入提交按合入时间排序；之间无合入时返回空数组', async () => {
  const stateDir = makeTempStateDir();
  const fakeGetToken = () => FAKE_QA_TOKEN;

  const gh = await makeFakeGithub({
    runsByAttempt: {
      '5001:1': {
        id: 5001,
        workflow_id: 990000001,
        name: 'Mivo checks',
        event: 'push',
        head_branch: 'main',
        head_sha: 'head-two-prs',
        run_attempt: 1,
        conclusion: 'failure',
        created_at: '2026-12-13T10:00:00Z',
      },
      '5002:1': {
        id: 5002,
        workflow_id: 990000001,
        name: 'Mivo checks',
        event: 'push',
        head_branch: 'main',
        head_sha: 'green-sha-same',
        run_attempt: 1,
        conclusion: 'failure',
        created_at: '2026-12-13T11:00:00Z',
      },
    },
    jobsByAttempt: {
      '5001:1': {
        total_count: 1,
        jobs: [{ id: 9001, name: 'Canvas application tests and build', conclusion: 'failure' }],
      },
      '5002:1': {
        total_count: 1,
        jobs: [{ id: 9002, name: 'Canvas application tests and build', conclusion: 'failure' }],
      },
    },
    logsByJob: {
      9001: LOG_TYPECHECK,
      9002: LOG_TYPECHECK,
    },
    workflowRuns: [
      {
        id: 4999,
        workflow_id: 990000001,
        name: 'Mivo checks',
        event: 'push',
        head_branch: 'main',
        head_sha: 'green-sha-base',
        conclusion: 'success',
        created_at: '2026-12-13T08:00:00Z',
      },
      {
        id: 5000,
        workflow_id: 990000001,
        name: 'Mivo checks',
        event: 'push',
        head_branch: 'main',
        head_sha: 'green-sha-same',
        conclusion: 'success',
        created_at: '2026-12-13T10:30:00Z',
      },
    ],
    compareBySpec: {
      // 刻意让 compare 提交顺序与 merged_at 顺序相反，验证严格按 merged_at 先后排序
      'green-sha-base...head-two-prs': {
        commits: [{ sha: 'commit-later-pr' }, { sha: 'commit-earlier-pr' }],
      },
    },
    pullsByCommit: {
      'commit-later-pr': [
        { number: 305, title: 'later PR', state: 'closed', merged_at: '2026-12-13T09:40:00Z' },
        { number: 306, title: 'closed unmerged PR', state: 'closed', merged_at: null },
      ],
      'commit-earlier-pr': [
        { number: 301, title: 'earlier PR', state: 'closed', merged_at: '2026-12-13T09:10:00Z' },
      ],
    },
  });

  try {
    const withTwo = await collectFacts({
      runId: 5001,
      attempt: 1,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW,
      getToken: fakeGetToken,
    });
    assert.deepEqual(withTwo.merged_prs, [301, 305]);

    const withZero = await collectFacts({
      runId: 5002,
      attempt: 1,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW,
      getToken: fakeGetToken,
    });
    assert.deepEqual(withZero.merged_prs, []);
  } finally {
    await gh.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('SC3：rerun 只调一次 POST rerun-failed-jobs 并带 Praise QA 令牌；同一运行号 7 天内第二次调用不发请求、退出非 0 并输出指定 stderr', async () => {
  const stateDir = makeTempStateDir();
  const tokenCalls = [];
  const fakeGetToken = (owner, opts) => {
    tokenCalls.push({ owner, ...opts });
    return FAKE_QA_TOKEN;
  };
  const gh = await makeFakeGithub();

  try {
    // 确认 github-apps.json 允许 Praise QA 申请 actions:write
    const perms = resolveRequestedPermissions('Praise QA', { permissions: { actions: 'write', metadata: 'read' } });
    assert.deepEqual(perms, { actions: 'write', metadata: 'read' });

    const out1 = [];
    const err1 = [];
    const code1 = await main(['rerun', '49100000201', '--state-dir', stateDir], {
      apiBase: gh.apiBase,
      nowMs: NOW,
      getToken: fakeGetToken,
      stdout: { write: (s) => out1.push(s) },
      stderr: { write: (s) => err1.push(s) },
    });

    assert.equal(code1, 0);
    assert.equal(err1.join(''), '');
    assert.equal(gh.requests.length, 1);
    assert.equal(gh.requests[0].method, 'POST');
    assert.equal(gh.requests[0].path, '/repos/xindong/cindy-mivo-plugin/actions/runs/49100000201/rerun-failed-jobs');
    assert.equal(gh.requests[0].auth, `Bearer ${FAKE_QA_TOKEN}`);
    assert.equal(tokenCalls.length, 1);
    assert.equal(tokenCalls[0].app, 'Praise QA');
    assert.deepEqual(tokenCalls[0].permissions, { actions: 'write', metadata: 'read' });
    assert.equal(out1.join('').includes(FAKE_QA_TOKEN), false);

    // 7 天内第二次调用：不发任何请求、退出非 0、stderr 含规定提示
    const out2 = [];
    const err2 = [];
    const code2 = await main(['rerun', '49100000201', '--state-dir', stateDir], {
      apiBase: gh.apiBase,
      nowMs: NOW + SEVEN_DAYS_MS - 1000,
      getToken: fakeGetToken,
      stdout: { write: (s) => out2.push(s) },
      stderr: { write: (s) => err2.push(s) },
    });

    assert.notEqual(code2, 0);
    assert.equal(out2.join(''), '');
    assert.ok(err2.join('').includes(REPEAT_RERUN_MESSAGE), `stderr 应包含规定提示，实际：${err2.join('')}`);
    assert.equal(gh.requests.length, 1, '7 天内第二次调用不得发任何 HTTP 请求');
    assert.equal(tokenCalls.length, 1, '7 天内第二次调用不得取令牌');

    // 超过 7 天后允许再次重跑
    const after7d = await rerunFailedJobs({
      runId: 49100000201,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW + SEVEN_DAYS_MS + 1000,
      getToken: fakeGetToken,
    });
    assert.equal(after7d.ok, true);
    assert.equal(gh.requests.length, 2);
  } finally {
    await gh.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('SC4：同一「运行号 + 尝试号」第二次调用 facts 输出 duplicate: true；不同尝试号算新的一次', async () => {
  const stateDir = makeTempStateDir();
  const fakeGetToken = () => FAKE_QA_TOKEN;
  const attempt2Run = { ...FIXTURE_1210.run, run_attempt: 2 };
  const gh = await makeFakeGithub({
    runsByAttempt: {
      '49100000201:1': FIXTURE_1210.run,
      '49100000201:2': attempt2Run,
    },
    jobsByAttempt: {
      '49100000201:1': FIXTURE_1210.jobs,
      '49100000201:2': FIXTURE_1210.jobs,
    },
    logsByJob: {
      150000000103: LOG_1210_ETXTBSY,
      150000000105: LOG_1210_VERIFY,
    },
    workflowRuns: FIXTURE_1210.workflow_runs,
    compareBySpec: {
      'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee...dddddddddddddddddddddddddddddddddddddddd': FIXTURE_1210.compare,
    },
    pullsByCommit: FIXTURE_1210.commit_pulls,
  });

  try {
    const first = await collectFacts({
      runId: 49100000201,
      attempt: 1,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW,
      getToken: fakeGetToken,
    });
    assert.equal(first.duplicate, false);

    const second = await collectFacts({
      runId: 49100000201,
      attempt: 1,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW + 60_000,
      getToken: fakeGetToken,
    });
    assert.equal(second.duplicate, true);

    const nextAttempt = await collectFacts({
      runId: 49100000201,
      attempt: 2,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW + 120_000,
      getToken: fakeGetToken,
    });
    assert.equal(nextAttempt.duplicate, false);
    assert.equal(nextAttempt.attempt, 2);

    const nextAttemptDup = await collectFacts({
      runId: 49100000201,
      attempt: 2,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW + 180_000,
      getToken: fakeGetToken,
    });
    assert.equal(nextAttemptDup.duplicate, true);
  } finally {
    await gh.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('SC5：draft 输出符合要求且不含夹具日志原文、令牌、本机路径或会话 ID', async () => {
  const stateDir = makeTempStateDir();
  const fakeGetToken = () => FAKE_QA_TOKEN;
  const gh = await makeFakeGithub({
    runsByAttempt: {
      '49100000201:1': FIXTURE_1210.run,
      '49100000101:1': FIXTURE_TYPECHECK.run,
    },
    jobsByAttempt: {
      '49100000201:1': FIXTURE_1210.jobs,
      '49100000101:1': FIXTURE_TYPECHECK.jobs,
    },
    logsByJob: {
      150000000103: LOG_1210_ETXTBSY,
      150000000105: LOG_1210_VERIFY,
      150000000002: LOG_TYPECHECK,
      150000000003: 'Error: canvas: failure\n',
    },
    workflowRuns: [...FIXTURE_1210.workflow_runs, ...FIXTURE_TYPECHECK.workflow_runs],
    compareBySpec: {
      'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee...dddddddddddddddddddddddddddddddddddddddd': FIXTURE_1210.compare,
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb...aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa': FIXTURE_TYPECHECK.compare,
    },
    pullsByCommit: {
      ...FIXTURE_1210.commit_pulls,
      ...FIXTURE_TYPECHECK.commit_pulls,
    },
  });

  try {
    await collectFacts({
      runId: 49100000201,
      attempt: 1,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW,
      getToken: fakeGetToken,
    });
    await collectFacts({
      runId: 49100000101,
      attempt: 1,
      stateDir,
      apiBase: gh.apiBase,
      nowMs: NOW,
      getToken: fakeGetToken,
    });

    const flakyDraft = buildDraft({ runId: 49100000201, kind: 'flaky', stateDir });
    const brokenDraft = buildDraft({ runId: 49100000101, kind: 'broken', fixPr: 123, stateDir });

    assert.equal(flakyDraft.includes('\n'), false, 'flaky 草稿应为单行一句话');
    assert.ok(flakyDraft.includes('和代码无关'), flakyDraft);
    assert.ok(flakyDraft.includes('已重跑'), flakyDraft);

    assert.equal(brokenDraft.includes('\n'), false, 'broken 草稿应为单行一句话');
    assert.ok(brokenDraft.includes('#123'), brokenDraft);
    assert.ok(brokenDraft.includes('合入前请先别手动合并'), brokenDraft);

    const allLogLines = [LOG_1210_ETXTBSY, LOG_1210_VERIFY, LOG_TYPECHECK]
      .join('\n')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length >= 6);

    for (const draft of [flakyDraft, brokenDraft]) {
      assert.equal(draft.includes(FAKE_QA_TOKEN), false);
      for (const line of allLogLines) {
        assert.equal(draft.includes(line), false, `草稿不得包含日志原文行：${line}`);
      }
    }

    // --reason 拒绝含令牌、本机路径或会话 ID 的输入
    const syntheticToken = `${'ghs'}_${'a'.repeat(16)}`;
    assert.throws(() => buildDraft({ runId: 49100000101, kind: 'broken', reason: `token=${syntheticToken}`, stateDir }), /令牌/);
    assert.throws(() => buildDraft({ runId: 49100000101, kind: 'broken', reason: '见 /Users/alice/tmp/a.log', stateDir }), /本机路径/);
    assert.throws(() => buildDraft({ runId: 49100000101, kind: 'broken', reason: '会话 11111111-2222-3333-4444-555555555555', stateDir }), /会话 ID/);
  } finally {
    await gh.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('边界与安全：偶发特征表覆盖 startup_failure / runner_lost / network_disconnect，混合真错不误判，日志中偶现令牌被脱敏，CLI 端到端可用', async () => {
  assert.ok(FLAKY_SIGNATURES.every((s) => s.id && s.description && s.draftReason));

  assert.equal(classifyFlaky({ run: { conclusion: 'startup_failure' }, failedJobs: [] }).signature, 'startup_failure');
  assert.equal(
    classifyFlaky({
      failedJobs: [{ name: 'Unified Mivo build', log_tail: ['The runner has received a shutdown signal.'] }],
    }).signature,
    'runner_lost',
  );
  assert.equal(
    classifyFlaky({
      failedJobs: [{ name: 'Unified Mivo build', log_tail: ['Error: read ECONNRESET'] }],
    }).signature,
    'network_disconnect',
  );
  // 混合场景：一个作业 ETXTBSY，另一个非汇总作业是真代码报错 -> 不得判为纯偶发
  const mixed = classifyFlaky({
    failedJobs: [
      { name: 'Ownership and import boundaries', log_tail: ['Error: spawnSync esbuild ETXTBSY'] },
      { name: 'Canvas application tests and build', log_tail: ['error TS2322: bad type'] },
      { name: 'mivo-verify', log_tail: ['Error: canvas: failure'] },
    ],
  });
  assert.equal(mixed.flaky, false);
  assert.equal(mixed.signature, null);

  // CLI 子进程端到端测试（本地回环假 GitHub）
  const stateDir = makeTempStateDir();
  const syntheticToken = `${'ghs'}_${'b'.repeat(20)}`;
  const gh = await makeFakeGithub({
    runsByAttempt: { '49100000201:1': FIXTURE_1210.run },
    jobsByAttempt: { '49100000201:1': FIXTURE_1210.jobs },
    logsByJob: {
      150000000103: `${LOG_1210_ETXTBSY}\nleaked=${syntheticToken}\n`,
      150000000105: LOG_1210_VERIFY,
    },
    workflowRuns: FIXTURE_1210.workflow_runs,
    compareBySpec: {
      'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee...dddddddddddddddddddddddddddddddddddddddd': FIXTURE_1210.compare,
    },
    pullsByCommit: FIXTURE_1210.commit_pulls,
  });

  try {
    const cliEnv = {
      ...process.env,
      MAIN_RED_API_BASE: gh.apiBase,
      MAIN_RED_TEST_TOKEN: FAKE_QA_TOKEN,
    };
    const factsProc = await runCliAsync(['facts', '49100000201', '--attempt', '1', '--state-dir', stateDir], cliEnv);
    assert.equal(factsProc.status, 0, factsProc.stderr);
    assert.equal(factsProc.stdout.includes(syntheticToken), false, '日志中偶现令牌应被脱敏');
    const parsedFacts = JSON.parse(factsProc.stdout);
    assert.equal(parsedFacts.flaky, true);
    assert.equal(parsedFacts.signature, 'ETXTBSY');

    const draftProc = await runCliAsync(['draft', '49100000201', '--kind', 'flaky', '--state-dir', stateDir], cliEnv);
    assert.equal(draftProc.status, 0, draftProc.stderr);
    assert.ok(draftProc.stdout.includes('和代码无关'));
    assert.ok(draftProc.stdout.includes('已重跑'));

    // 拒绝非 GitHub 且非回环的 API 地址
    const badApi = await runCliAsync(['rerun', '49100000201', '--api-base', 'https://evil.example.com', '--state-dir', stateDir], cliEnv);
    assert.notEqual(badApi.status, 0);
    assert.match(badApi.stderr, /拒绝/);
  } finally {
    await gh.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('SC6：SKILL.md「收到 Mivo main 变红」一节与 README.md 写明全部必需步骤和修复派单模板', () => {
  const skill = readFileSync(SKILL_MD, 'utf8');
  const readme = readFileSync(README_MD, 'utf8');

  const sectionIdx = skill.indexOf('## 收到 Mivo main 变红');
  assert.ok(sectionIdx >= 0, 'SKILL.md 缺少「## 收到 Mivo main 变红」一节');
  const section = skill.slice(sectionIdx);

  for (const required of [
    'main-red.mjs facts',
    'duplicate',
    'main-red.mjs rerun',
    'draft',
    '--kind flaky',
    '7 天内第 2 次',
    '根治 issue',
    'P0',
    'direct',
    'PraiseBuild',
    'main-fix',
    '--kind broken',
    'recurring: false',
    '30 分钟',
    '1 小时',
    'admin 合并',
    'plugin-health',
    '干净工作树',
    '本机复现',
    '本机复现不了',
    '回退 PR',
    '根因',
    '涉及面',
    '防再犯',
  ]) {
    assert.ok(section.includes(required), `SKILL.md「收到 Mivo main 变红」缺少「${required}」`);
  }

  for (const required of ['main-red.mjs', 'facts', 'rerun', 'draft', 'main-red-signatures.mjs', 'main-red.json']) {
    assert.ok(readme.includes(required), `README.md 缺少「${required}」`);
  }
});

test('预审回归(P1/P2)：并发 rerun 仅发一次 POST、损坏状态文件 fail-closed、草稿拒绝多类本机路径与日志原文', async () => {
  // P1：两个独立 CLI 进程同时对同一运行号执行 rerun，仅允许发 1 次 POST
  const concurrentDir = makeTempStateDir();
  const delayedGh = await makeFakeGithub({ rerunDelayMs: 120 });
  try {
    const cliEnv = {
      ...process.env,
      MAIN_RED_API_BASE: delayedGh.apiBase,
      MAIN_RED_TEST_TOKEN: FAKE_QA_TOKEN,
    };
    const [p1, p2] = await Promise.all([
      runCliAsync(['rerun', '49100000201', '--state-dir', concurrentDir], cliEnv),
      runCliAsync(['rerun', '49100000201', '--state-dir', concurrentDir], cliEnv),
    ]);
    const postRequests = delayedGh.requests.filter((r) => r.method === 'POST');
    assert.equal(postRequests.length, 1, `并发 rerun 只能发 1 次 POST，实际 ${postRequests.length}`);
    const codes = [p1.status, p2.status].sort((a, b) => a - b);
    assert.deepEqual(codes, [0, 2]);
    const blocked = p1.status !== 0 ? p1 : p2;
    assert.ok(blocked.stderr.includes(REPEAT_RERUN_MESSAGE), blocked.stderr);
  } finally {
    await delayedGh.close();
    rmSync(concurrentDir, { recursive: true, force: true });
  }

  // P2-1：状态文件缺字段或类型损坏时 fail-closed，不发任何请求
  const badStateDir = makeTempStateDir();
  const badGh = await makeFakeGithub();
  try {
    const badPayloads = [
      { schema_version: 1, seen_facts: {}, reruns: {} },
      { schema_version: 1, seen_facts: {}, reruns: null },
      { schema_version: 1, seen_facts: {} },
      { schema_version: 1, seen_facts: [], reruns: [] },
      { schema_version: 1, seen_facts: {}, reruns: [{ repo: 'xindong/cindy-mivo-plugin', run_id: 49100000201, at: 'not-a-date' }] },
    ];
    for (const payload of badPayloads) {
      writeFileSync(stateFilePath(badStateDir), JSON.stringify(payload), 'utf8');
      await assert.rejects(
        () => rerunFailedJobs({
          runId: 49100000201,
          stateDir: badStateDir,
          apiBase: badGh.apiBase,
          nowMs: NOW,
          getToken: () => FAKE_QA_TOKEN,
        }),
        /状态文件损坏/,
      );
    }
    assert.equal(badGh.requests.length, 0, '损坏状态文件不得发任何 HTTP 请求');
  } finally {
    await badGh.close();
    rmSync(badStateDir, { recursive: true, force: true });
  }

  // P2-2 & P2-3：草稿拒绝 /tmp、/private、C:/tmp、~/ 等本机路径，以及日志原文
  const draftStateDir = makeTempStateDir();
  const draftGh = await makeFakeGithub({
    runsByAttempt: { '49100000101:1': FIXTURE_TYPECHECK.run },
    jobsByAttempt: { '49100000101:1': FIXTURE_TYPECHECK.jobs },
    logsByJob: {
      150000000002: `${LOG_TYPECHECK}\n2026-12-13T10:08:14.350Z FAIL\n`,
      150000000003: 'Error: canvas: failure\n',
    },
    workflowRuns: FIXTURE_TYPECHECK.workflow_runs,
    compareBySpec: {
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb...aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa': FIXTURE_TYPECHECK.compare,
    },
    pullsByCommit: FIXTURE_TYPECHECK.commit_pulls,
  });
  try {
    await collectFacts({
      runId: 49100000101,
      attempt: 1,
      stateDir: draftStateDir,
      apiBase: draftGh.apiBase,
      nowMs: NOW,
      getToken: () => FAKE_QA_TOKEN,
    });

    for (const badPath of [
      '日志保存在 /tmp/build.log',
      '查看 /private/tmp/out.txt',
      '路径 C:/tmp/mivo.txt',
      '见 ~/projects/mivo',
      '本地 D:\\work\\repo',
    ]) {
      assert.throws(() => buildDraft({ runId: 49100000101, kind: 'broken', reason: badPath, stateDir: draftStateDir }), /本机路径/, badPath);
    }

    for (const logLine of [
      'Error: spawnSync esbuild ETXTBSY',
      '2026-12-10T07:51:44.743Z npm error code 1',
      '##[error]Process completed with exit code 1.',
      'Found 2 errors in 1 file.',
      '根因是 Found 2 errors in 1 file.',
      '排查中：Found 2 errors in 1 file. 请暂停合并',
      'FAIL',
      '根因是 FAIL 后续说明',
    ]) {
      assert.throws(() => buildDraft({ runId: 49100000101, kind: 'broken', reason: logLine, stateDir: draftStateDir }), /日志原文/, logLine);
    }

    // 第 2 轮预审回归(P1)：活跃进程持锁即使超过 60 秒也不得被误回收；死进程锁正常回收
    const liveLockPath = join(draftStateDir, 'live.lock');
    writeFileSync(liveLockPath, JSON.stringify({ pid: process.pid, at: Date.now() - 120_000, nonce: 'n1' }), 'utf8');
    assert.equal(isStaleLock(liveLockPath), false, '当前活跃进程持锁超过 60 秒不得判定为过期');

    const parentLiveLockPath = join(draftStateDir, 'parent-live.lock');
    writeFileSync(parentLiveLockPath, JSON.stringify({ pid: process.ppid, at: Date.now() - 120_000, nonce: 'n2' }), 'utf8');
    assert.equal(isStaleLock(parentLiveLockPath), false, '其他活跃进程持锁超过 60 秒不得判定为过期');

    const deadLockPath = join(draftStateDir, 'dead.lock');
    writeFileSync(deadLockPath, JSON.stringify({ pid: 99999999, at: Date.now(), nonce: 'n3' }), 'utf8');
    assert.equal(isStaleLock(deadLockPath), true, '已退出进程的锁应判定为可回收');

    // 合法的中文人话原因可正常生成草稿
    const okDraft = buildDraft({
      runId: 49100000101,
      kind: 'broken',
      fixPr: 123,
      reason: 'PR #201 新加了一处跨模块引用，违反模块边界规则',
      stateDir: draftStateDir,
    });
    assert.ok(okDraft.includes('PR #201 新加了一处跨模块引用，违反模块边界规则'));
    assert.ok(okDraft.includes('#123'));
    assert.ok(okDraft.includes('合入前请先别手动合并'));

    // 合并前 e2e 回归(P2-1)：startup_failure 作业 + 真报错作业必须判 flaky=false，不绕过全作业校验
    const mixedStartupJob = classifyFlaky({
      run: { conclusion: 'failure' },
      failedJobs: [
        { name: 'Ownership and import boundaries', conclusion: 'startup_failure', log_tail: [] },
        { name: 'Canvas application tests and build', conclusion: 'failure', log_tail: ['error TS2322: bad type'] },
        { name: 'mivo-verify', conclusion: 'failure', log_tail: ['Error: canvas: failure'] },
      ],
    });
    assert.equal(mixedStartupJob.flaky, false);
    assert.equal(mixedStartupJob.signature, null);

    const mixedStartupRun = classifyFlaky({
      run: { conclusion: 'startup_failure' },
      failedJobs: [
        { name: 'Ownership and import boundaries', conclusion: 'startup_failure', log_tail: [] },
        { name: 'Canvas application tests and build', conclusion: 'failure', log_tail: ['error TS2322: bad type'] },
      ],
    });
    assert.equal(mixedStartupRun.flaky, false);
    assert.equal(mixedStartupRun.signature, null);

    const pureStartupJobs = classifyFlaky({
      run: { conclusion: 'failure' },
      failedJobs: [
        { name: 'Ownership and import boundaries', conclusion: 'startup_failure', log_tail: [] },
        { name: 'mivo-verify', conclusion: 'failure', log_tail: ['Error: boundaries: failure'] },
      ],
    });
    assert.equal(pureStartupJobs.flaky, true);
    assert.equal(pureStartupJobs.signature, 'startup_failure');

    // 合并前 e2e 回归(P2-2)：未传 --reason 时 broken 草稿只陈述变红前的合入事实，不断言因果
    const defaultBrokenDraft = buildDraft({
      runId: 49100000101,
      kind: 'broken',
      fixPr: 123,
      stateDir: draftStateDir,
    });
    assert.ok(defaultBrokenDraft.includes('本次变红前的合入：#201、#202'), defaultBrokenDraft);
    assert.ok(defaultBrokenDraft.includes('#123'), defaultBrokenDraft);
    assert.ok(defaultBrokenDraft.includes('合入前请先别手动合并'), defaultBrokenDraft);
    assert.doesNotMatch(defaultBrokenDraft, /触发|导致|引起|造成/, `默认 broken 草稿不得断言因果：${defaultBrokenDraft}`);

    // 合并前深度审查回归(P2)：file: URI 形式的本机路径同样拒绝，不误拦普通 https 链接与 #123
    for (const badFileUri of [
      '参考 file:/Users/dev/mivo/a.ts',
      '参考 file:///home/dev/mivo/a.ts',
      '参考 file://localhost/Users/dev/mivo/a.ts',
      '参考 FILE:/Users/dev/mivo/a.ts',
      '参考 file:~/projects/mivo',
    ]) {
      assert.throws(
        () => buildDraft({ runId: 49100000101, kind: 'broken', reason: badFileUri, stateDir: draftStateDir }),
        /草稿内容不得包含本机路径/,
        badFileUri,
      );
    }

    for (const cliBadUri of [
      '参考 file:/Users/dev/mivo/a.ts',
      '参考 file:///home/dev/mivo/a.ts',
    ]) {
      const cliBad = await runCliAsync(
        ['draft', '49100000101', '--kind', 'broken', '--reason', cliBadUri, '--state-dir', draftStateDir],
        process.env,
      );
      assert.notEqual(cliBad.status, 0, `${cliBadUri} 应返回非 0 退出码`);
      assert.ok(cliBad.stderr.includes('草稿内容不得包含本机路径'), cliBad.stderr);
    }

    const cliOk = await runCliAsync(
      [
        'draft',
        '49100000101',
        '--kind',
        'broken',
        '--fix-pr',
        '123',
        '--reason',
        '详见 https://github.com/xindong/cindy-mivo-plugin/pull/123 已定位，修复见 #123',
        '--state-dir',
        draftStateDir,
      ],
      process.env,
    );
    assert.equal(cliOk.status, 0, cliOk.stderr);
    assert.ok(cliOk.stdout.includes('https://github.com/xindong/cindy-mivo-plugin/pull/123'), cliOk.stdout);
    assert.ok(cliOk.stdout.includes('#123'), cliOk.stdout);

    // 合并前复核回归(P2)：ASCII 冒号、全角冒号或空格紧跟本机路径均拒绝，不误拦普通网址（含路径带 /home/）与 #123
    for (const badPrefixedPath of [
      '说明:/Users/x',
      '日志:~/a.log',
      '见：/home/x',
      '说明：~/a.log',
      '路径 /tmp/x',
      'path:/var/log/a',
      '说明:C:/Users/x',
      '说明:file:/Users/x',
    ]) {
      assert.throws(
        () => sanitizeDraftText(badPrefixedPath),
        /草稿内容不得包含本机路径/,
        badPrefixedPath,
      );
    }

    for (const allowedText of [
      '详见 https://github.com/xindong/cindy-mivo-plugin/pull/123 已定位，修复见 #123',
      '详见 https://example.com/home/x',
      '说明:https://example.com/home/x',
      '参考 https://example.com:8080/home/x 与 https://example.com/~/profile',
      '#123',
    ]) {
      assert.equal(sanitizeDraftText(allowedText), allowedText, allowedText);
    }

    for (const cliBadPrefixed of ['说明:/Users/x', '日志:~/a.log', '见：/home/x']) {
      const cliBad = await runCliAsync(
        ['draft', '49100000101', '--kind', 'broken', '--reason', cliBadPrefixed, '--state-dir', draftStateDir],
        process.env,
      );
      assert.notEqual(cliBad.status, 0, `${cliBadPrefixed} 应返回非 0 退出码`);
      assert.ok(cliBad.stderr.includes('草稿内容不得包含本机路径'), cliBad.stderr);
    }

    const cliOkHomeUrl = await runCliAsync(
      [
        'draft',
        '49100000101',
        '--kind',
        'broken',
        '--fix-pr',
        '123',
        '--reason',
        '说明:https://example.com/home/x，修复见 #123',
        '--state-dir',
        draftStateDir,
      ],
      process.env,
    );
    assert.equal(cliOkHomeUrl.status, 0, cliOkHomeUrl.stderr);
    assert.ok(cliOkHomeUrl.stdout.includes('https://example.com/home/x'), cliOkHomeUrl.stdout);
    assert.ok(cliOkHomeUrl.stdout.includes('#123'), cliOkHomeUrl.stdout);
  } finally {
    await draftGh.close();
    rmSync(draftStateDir, { recursive: true, force: true });
  }
});

test('#252 SC6：main-red.mjs draft --kind dispatch 输出修复派单模板并带 BUILD 统一尾注，且仍拒绝敏感信息', async () => {
  const stateDir = makeTempStateDir();
  try {
    const cli = await runCliAsync(
      ['draft', '49100000101', '--kind', 'dispatch', '--reason', '主干构建类型错误', '--state-dir', stateDir],
      process.env,
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.ok(cli.stdout.includes('49100000101'), cli.stdout);
    assert.ok(cli.stdout.includes('从当前 main 开干净工作树'), cli.stdout);
    assert.ok(cli.stdout.includes('PR 正文必写三段：根因'), cli.stdout);
    assert.ok(cli.stdout.includes(BUILD_DISPATCH_FOOTER), cli.stdout);

    const bad = await runCliAsync(
      ['draft', '49100000101', '--kind', 'dispatch', '--reason', '会话 00000000-0000-4000-8000-000000000001', '--state-dir', stateDir],
      process.env,
    );
    assert.notEqual(bad.status, 0);
    assert.ok(bad.stderr.includes('会话 ID'), bad.stderr);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('#706 SC4：作业日志含 has exceeded the maximum execution time 命中 job_timeout，普通断言失败不误认', () => {
  const timedOut = classifyFlaky({
    run: { conclusion: 'failure' },
    failedJobs: [
      {
        name: 'Unified Mivo build',
        conclusion: 'timed_out',
        log_tail: ['##[error]The job running on runner GitHub Actions 18 has exceeded the maximum execution time of 360 minutes.'],
      },
      {
        name: 'mivo-verify',
        conclusion: 'failure',
        log_tail: ['Error: build: cancelled'],
      },
    ],
  });
  assert.equal(timedOut.flaky, true);
  assert.equal(timedOut.signature, 'job_timeout');
  assert.ok(FLAKY_SIGNATURES.some((sig) => sig.id === 'job_timeout' && sig.draftReason));

  const normalAssertion = classifyFlaky({
    run: { conclusion: 'failure' },
    failedJobs: [
      {
        name: 'Canvas application tests and build',
        conclusion: 'failure',
        log_tail: ['AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 1 !== 2'],
      },
    ],
  });
  assert.equal(normalAssertion.flaky, false);
  assert.equal(normalAssertion.signature, null);

  const mixed = classifyFlaky({
    run: { conclusion: 'failure' },
    failedJobs: [
      {
        name: 'Unified Mivo build',
        conclusion: 'timed_out',
        log_tail: ['The job running on runner GitHub Actions 18 has exceeded the maximum execution time of 360 minutes.'],
      },
      {
        name: 'Canvas application tests and build',
        conclusion: 'failure',
        log_tail: ['AssertionError [ERR_ASSERTION]: boom'],
      },
    ],
  });
  assert.equal(mixed.flaky, false);
  assert.equal(mixed.signature, null);

  // 审查回归(P2)：同一 failure 作业里先打印含超时短语的测试名、后发生普通断言失败，不得误判为 job_timeout
  const sameJobPhraseThenAssertion = classifyFlaky({
    run: { conclusion: 'failure' },
    failedJobs: [
      {
        name: 'project-checks',
        conclusion: 'failure',
        log_text: [
          '✔ #706 SC4：作业日志含 has exceeded the maximum execution time 命中 job_timeout (0.2ms)',
          '✖ real business test',
          '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 1 !== 2',
        ].join('\n'),
      },
    ],
  });
  assert.equal(sameJobPhraseThenAssertion.flaky, false);
  assert.equal(sameJobPhraseThenAssertion.signature, null);

  // 带 ISO 时间戳的 GitHub Actions 平台超时错误行仍命中 job_timeout
  const timestampedTimeout = classifyFlaky({
    run: { conclusion: 'failure' },
    failedJobs: [
      {
        name: 'Unified Mivo build',
        log_text: '2026-12-26T01:02:03.456Z ##[error]The job running on runner GitHub Actions 18 has exceeded the maximum execution time of 360 minutes.',
      },
    ],
  });
  assert.equal(timestampedTimeout.flaky, true);
  assert.equal(timestampedTimeout.signature, 'job_timeout');
});

const timeoutAnnotation = { message: 'The job has exceeded the maximum execution time of 35m0s' };
for (const [scenario, annotations, realFailure, expected] of [
  ['SC1 平台超时取消', [timeoutAnnotation], false, true],
  ['SC2 手动取消', [{ message: 'The operation was canceled.' }], false, false],
  ['SC3 同时存在真实失败', [timeoutAnnotation], true, false],
  ['SC4 注解接口不可用', null, false, false],
]) {
  test(`#902 facts：${scenario}`, async (t) => {
    const stateDir = makeTempStateDir();
    t.after(() => rmSync(stateDir, { recursive: true, force: true }));
    const jobs = [
      { id: 11, name: 'tests', conclusion: 'cancelled' },
      { id: 12, name: 'mivo-verify', conclusion: 'failure' },
    ];
    if (realFailure) jobs.push({ id: 13, name: 'typecheck', conclusion: 'failure' });
    const gh = await makeFakeGithub({
      runsByAttempt: { '49100000201:1': FIXTURE_1210.run },
      jobsByAttempt: { '49100000201:1': { jobs } },
      annotationsByJob: { 11: annotations },
      logsByJob: { 11: 'The operation was canceled.', 12: 'tests: cancelled', 13: LOG_TYPECHECK },
    });
    t.after(() => gh.close());
    const facts = await collectFacts({
      runId: 49100000201, attempt: 1, stateDir, apiBase: gh.apiBase, nowMs: NOW,
      getToken: () => FAKE_QA_TOKEN,
    });
    assert.equal(facts.flaky, expected);
    assert.equal(facts.signature, expected ? 'job_timeout' : null);
    assert.equal(facts.failed_jobs.some(job => job.id === 11), annotations?.includes(timeoutAnnotation) ?? false);
    assert.ok(gh.requests.some(req => req.path.endsWith('/check-runs/11/annotations')));
  });
}
