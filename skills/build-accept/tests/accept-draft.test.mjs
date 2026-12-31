import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  apply,
  buildDraft,
  CLOSEOUT_STEPS,
  DRAFT_PENDING_RESULT,
  draftAccept,
  extractTestPointFiles,
  inspect,
  parseAcceptCliArgs,
  parseHandoffScEvidence,
  parseNodeTestCounts,
  writeDraftFile,
} from '../scripts/accept.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ACCEPT_SCRIPT = join(HERE, '..', 'scripts', 'accept.mjs');
const FIXTURE_DIR = join(HERE, 'fixtures', 'accept-draft');

const root = 'xindong/example#10';
const rootPath = 'repos/xindong/example/issues/10';
const childPath = 'repos/xindong/example/issues/11';
const pullPath = 'repos/xindong/example/pulls/12';
const prRef = 'xindong/example#12';
const repoUrl = 'https://api.github.com/repos/xindong/example';
const unlinkedSearchPath = `search/issues?q=${encodeURIComponent('is:issue is:open org:xindong in:body "总 issue" 10')}&per_page=100&page=1`;
const now = '2026-12-31T08:00:00Z';
const headSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const mergeSha = '11223344556677889900aabbccddeeff00112233';
const user = { login: 'PraiseZhu' };
const bot = { login: 'praisebuild[bot]' };

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'accept-draft-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeStep(target) {
  return { status: 'done', target, source: 'test-source', checked_at: now };
}

function makeCloseout(pr = prRef) {
  const entry = Object.fromEntries(Object.keys(CLOSEOUT_STEPS).map((key) => [key, makeStep(`${key} 目标`)]));
  entry.schedules_deleted = { status: 'not_needed', target: '本 run 定时任务', source: 'schedule_list', checked_at: now };
  return { residual_schedules: 0, prs: { [pr]: entry } };
}

function makeHandoffBody({ scRows, closeout = makeCloseout() }) {
  return [
    '[批准执行] 交接验收 · 第 1 次',
    `总 issue：${root} · lead 验收：2026-12-31T16:00:00+08:00 · 台账 —`,
    '',
    '## 结论',
    '',
    '全部通过。',
    '',
    '## 整体验收项',
    '',
    '| SC | lead 结果 | lead 证据 | 给验收机的提示 |',
    '|---|---|---|---|',
    ...scRows.map(({ id, result = '通过', evidence, hint = '—' }) => `| ${id} | ${result} | ${evidence} | ${hint} |`),
    '',
    '## 收尾清单',
    '',
    `<!-- approve-exec:closeout v1 ${JSON.stringify({ closeout_schema: 1, closeout })} -->`,
  ].join('\n');
}

function makeFixtureGraph({
  scLines = [
    '- [ ] SC1 首条单测。验证：unit（测试点：tests/a.test.mjs）',
    '- [ ] SC2 二条契约。验证：contract（测试点：tests/b.test.mjs）',
    '- [ ] SC3 三条目录。验证：unit（测试点：tests/dir）',
  ],
  handoffScRows = [
    { id: 'SC1', evidence: 'SC1 lead 实测通过' },
    { id: 'SC2', evidence: 'SC2 lead 契约通过' },
  ],
  closeout = makeCloseout(),
} = {}) {
  const comment = (id, body, author = user) => ({
    id,
    body,
    created_at: now,
    user: author,
    html_url: `https://github.com/xindong/example/issues/10#issuecomment-${id}`,
  });
  const charter = comment(1, `批准执行章程：2026-12-31\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: false,
    max_parallel: 4,
    manual_test: '用户',
    user_words: '批准执行 10',
    lead_session: 'local:redacted',
  })} -->`, bot);
  const handoff = comment(2, makeHandoffBody({ scRows: handoffScRows, closeout }), bot);
  const verdictPass = comment(10, [
    '批准执行 verdict_pass xindong/example#11',
    '',
    `<!-- approve-exec:event v1 ${JSON.stringify({
      type: 'verdict_pass',
      ref: 'xindong/example#11',
      pr: 12,
      head: headSha,
      note: '审查：通过；e2e：通过',
      at: now,
      id: '0000000000000010',
    })} -->`,
  ].join('\n'), user);

  const issue = {
    title: '[总] 草稿测试',
    state: 'open',
    body: ['## 整体验收', ...scLines, '## 子 issue', '- [ ] xindong/example#11', ''].join('\n'),
  };
  const comments = [charter, handoff];
  const responses = {
    [`api ${rootPath}`]: issue,
    [`api ${rootPath}/sub_issues?per_page=100`]: [{ number: 11, state: 'closed', body: '', repository_url: repoUrl }],
    [`api ${rootPath}/comments?per_page=100&page=1`]: comments,
    [`api ${childPath}/comments?per_page=100&page=1`]: [verdictPass],
    [`api ${childPath}/timeline?per_page=100&page=1`]: [{
      event: 'cross-referenced',
      source: { issue: { body: '任务 issue：xindong/example#11', pull_request: { url: `${repoUrl}/pulls/12` } } },
    }],
    [`api ${pullPath}`]: {
      state: 'closed',
      merged_at: now,
      merge_commit_sha: mergeSha,
      head: { sha: headSha },
      user: { login: 'PraiseZhu' },
      html_url: 'https://github.com/xindong/example/pull/12',
    },
    [`api repos/xindong/example/commits/${headSha}/check-runs?per_page=100&page=1`]: {
      total_count: 1,
      check_runs: [{
        name: 'local-review',
        status: 'completed',
        conclusion: 'success',
        app: { id: 5356740 },
        external_id: 'tier=full',
        output: { title: '审查:单审+e2e 通过', summary: '单审与 e2e 均通过' },
        html_url: 'https://github.com/xindong/example/runs/9001',
      }],
    },
    [`api ${unlinkedSearchPath}`]: { items: [], total_count: 0, incomplete_results: false },
  };
  const calls = [];
  const gh = (args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(responses, key), `unexpected gh call: ${key}`);
    calls.push(['GET', key]);
    return structuredClone(responses[key]);
  };
  const writer = () => (method, path, data) => {
    calls.push([method, path, data]);
    if (method === 'POST') {
      const posted = comment((comments.at(-1)?.id ?? 0) + 1, data.body, bot);
      comments.push(posted);
      return posted;
    }
    Object.assign(issue, data);
    return issue;
  };
  return { responses, calls, gh, writer, closeout };
}

function initTempGitRepo(dir) {
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), '# temp repo\n', 'utf8');
  git('add', 'README.md');
  git('commit', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');

  mkdirSync(join(dir, 'tests', 'dir-only'), { recursive: true });
  writeFileSync(join(dir, 'tests', 'pass-skip.test.mjs'), [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "test('ok-1', () => { assert.equal(1 + 1, 2); });",
    "test('ok-2', () => { assert.equal(2 + 2, 4); });",
    "test('skip-1', { skip: 'conditional' }, () => {});",
    '',
  ].join('\n'), 'utf8');
  writeFileSync(join(dir, 'tests', 'fail-one.test.mjs'), [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "test('ok-1', () => { assert.equal(1, 1); });",
    "test('boom', () => { assert.equal(1, 2); });",
    '',
  ].join('\n'), 'utf8');
  writeFileSync(join(dir, 'tests', 'dir-only', 'placeholder.txt'), 'dir\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'merge pr');
  const mergedSha = git('rev-parse', 'HEAD');
  return { git, baseSha, mergedSha };
}

test('SC1 --draft 写出正确 revision、closeout_schema=1、逐字 closeout、待判结果与有序证据段（含交接未列）', () => {
  const f = makeFixtureGraph();
  const facts = inspect(f.gh, root);
  const draft = buildDraft(facts);

  assert.equal(draft.revision, facts.revision);
  assert.equal(draft.closeout_schema, 1);
  assert.deepEqual(draft.closeout, facts.closeout.closeout);
  assert.equal(JSON.stringify(draft.closeout), JSON.stringify(facts.closeout.closeout));
  assert.equal(draft.sc.length, 3);

  const shortHead = headSha.slice(0, 8);
  const auditDetail = facts.merged_pr_audit[0].detail;

  for (const row of draft.sc) {
    assert.equal(row.result, DRAFT_PENDING_RESULT);
    assert.equal(row.result, '待判');
  }

  // SC1 & SC2: 依次含「<PR> 合并 head <短号>」、merged_pr_audit 结论、交接表里该条 lead 证据
  for (const [idx, expectedLead] of [[0, 'SC1 lead 实测通过'], [1, 'SC2 lead 契约通过']]) {
    const ev = draft.sc[idx].evidence;
    const iHeader = ev.indexOf(`${prRef} 合并 head ${shortHead}`);
    const iAudit = ev.indexOf(auditDetail);
    const iLead = ev.indexOf(expectedLead);
    assert.ok(iHeader >= 0, `missing PR head header in ${ev}`);
    assert.ok(iAudit > iHeader, `audit detail should follow PR head header in ${ev}`);
    assert.ok(iLead > iAudit, `lead evidence should follow audit detail in ${ev}`);
  }

  // SC3 不在交接表里 → 写「交接未列」
  const ev3 = draft.sc[2].evidence;
  const iHeader3 = ev3.indexOf(`${prRef} 合并 head ${shortHead}`);
  const iAudit3 = ev3.indexOf(auditDetail);
  const iMissing3 = ev3.indexOf('交接未列');
  assert.ok(iHeader3 >= 0 && iAudit3 > iHeader3 && iMissing3 > iAudit3, `unexpected SC3 evidence: ${ev3}`);

  // 审查未通过分支也如实写入
  const failedFacts = structuredClone(facts);
  failedFacts.merged_pr_audit[0] = {
    ...failedFacts.merged_pr_audit[0],
    ok: false,
    detail: '未找到合并 head 上的 local-review 依据',
  };
  const failedDraft = buildDraft(failedFacts);
  assert.match(failedDraft.sc[0].evidence, /审查未通过（未找到合并 head 上的 local-review 依据）/);
});

test('SC1/SC2 CLI --draft 写出草稿文件；目标文件已存在时退出 2 且不改原文件；不带 --draft 输出逐字不变', () => {
  withTempDir((dir) => {
    const f = makeFixtureGraph();
    const fixtureFile = join(dir, 'gh-fixture.json');
    writeFileSync(fixtureFile, JSON.stringify(f.responses), 'utf8');

    // 不带 --draft 时输出与 inspect 逐字一致
    const plainRes = spawnSync(process.execPath, [ACCEPT_SCRIPT, root, '--gh-fixture', fixtureFile], {
      encoding: 'utf8',
    });
    assert.equal(plainRes.status, 0, plainRes.stderr);
    const expectedInspect = `${JSON.stringify(inspect(f.gh, root), null, 2)}\n`;
    assert.equal(plainRes.stdout, expectedInspect);

    // 首次 --draft 成功写出
    const draftPath = join(dir, 'out', 'draft.json');
    const draftRes = spawnSync(process.execPath, [
      ACCEPT_SCRIPT, root, '--draft', draftPath, '--gh-fixture', fixtureFile,
    ], { encoding: 'utf8' });
    assert.equal(draftRes.status, 0, draftRes.stderr);
    assert.ok(existsSync(draftPath));
    const written = JSON.parse(readFileSync(draftPath, 'utf8'));
    assert.equal(written.closeout_schema, 1);
    assert.equal(written.sc.length, 3);
    assert.equal(written.sc[0].result, '待判');

    // 修改草稿模拟 BUILD 已写的判断，再次 --draft 到同一路径必须退出 2 且原文件内容一字不改
    const judgedContent = JSON.stringify({ ...written, marker: 'BUILD-EDITED' }, null, 2);
    writeFileSync(draftPath, judgedContent, 'utf8');
    const overwriteRes = spawnSync(process.execPath, [
      ACCEPT_SCRIPT, root, '--draft', draftPath, '--gh-fixture', fixtureFile,
    ], { encoding: 'utf8' });
    assert.equal(overwriteRes.status, 2);
    assert.match(overwriteRes.stderr, /已存在/);
    assert.equal(readFileSync(draftPath, 'utf8'), judgedContent);

    // 函数级 writeDraftFile 与 draftAccept 也拒绝覆盖
    assert.throws(() => writeDraftFile(draftPath, written), /已存在/);
    assert.throws(() => draftAccept(f.gh, root, draftPath), /已存在/);
    assert.equal(readFileSync(draftPath, 'utf8'), judgedContent);
  });
});

test('SC2 CLI 参数校验：--rerun 必须与 --draft 同用，且与 --apply/--pr/--waive-manual 互斥', () => {
  assert.throws(() => parseAcceptCliArgs([root, '--rerun']), /--rerun 只能和 --draft 一起用/);
  assert.throws(() => parseAcceptCliArgs([root, '--draft', '   ']), /--draft 需要非空的草稿文件路径/);
  assert.throws(() => parseAcceptCliArgs([root, '--draft', 'a.json', '--apply', 'b.json']), /用法：accept.mjs/);
  assert.throws(() => parseAcceptCliArgs([root, '--draft', 'a.json', '--pr', prRef]), /用法：accept.mjs/);
  assert.throws(() => parseAcceptCliArgs([root, '--draft', 'a.json', '--apply', '--waive-manual']), /用法：accept.mjs/);
  assert.throws(() => parseAcceptCliArgs([root, '--apply', '--waive-manual', '--rerun']), /用法：accept.mjs/);

  const parsedDraft = parseAcceptCliArgs([root, '--draft', '/tmp/d.json', '--rerun']);
  assert.equal(parsedDraft.mode, 'draft');
  assert.equal(parsedDraft.draftPath, '/tmp/d.json');
  assert.equal(parsedDraft.rerun, true);

  // 不带 --draft 时不引入额外字段
  const parsedInspect = parseAcceptCliArgs([root]);
  assert.equal(parsedInspect.mode, 'inspect');
  assert.equal('draftPath' in parsedInspect, false);
  assert.equal('rerun' in parsedInspect, false);
});

test('SC3 --draft --rerun：HEAD 包含合并提交时复跑 unit/contract 的 .test.mjs，记录 pass/fail/skip 与退出码；非文件写未复跑', () => {
  withTempDir((dir) => {
    const { mergedSha } = initTempGitRepo(dir);
    const facts = {
      root,
      revision: 'rev-1',
      prs: [{ ref: prRef, head: headSha, mergeCommit: mergedSha, merged: true }],
      children: [],
      sc: [
        { id: 'SC1', text: 'SC1 含跳过用例。验证：unit（测试点：tests/pass-skip.test.mjs）', layer: 'unit' },
        { id: 'SC2', text: 'SC2 含失败与后缀说明。验证：contract（测试点：tests/fail-one.test.mjs sub-case）', layer: 'contract' },
        { id: 'SC3', text: 'SC3 目录测试点。验证：unit（测试点：tests/dir-only）', layer: 'unit' },
        { id: 'SC4', text: 'SC4 非文件测试点。验证：unit（测试点：`parseConfig`）', layer: 'unit' },
        { id: 'SC5', text: 'SC5 路径越界测试点。验证：unit（测试点：../outside.test.mjs）', layer: 'unit' },
        { id: 'SC6', text: 'SC6 真机层不复跑。验证：cindy-mac（测试点：tests/pass-skip.test.mjs）', layer: 'cindy-mac' },
      ],
      handoffs: [{
        number: 1,
        body: makeHandoffBody({
          scRows: [
            { id: 'SC1', evidence: 'lead 1' },
            { id: 'SC2', evidence: 'lead 2' },
            { id: 'SC3', evidence: 'lead 3' },
            { id: 'SC4', evidence: 'lead 4' },
            { id: 'SC5', evidence: 'lead 5' },
            { id: 'SC6', evidence: 'lead 6' },
          ],
        }),
      }],
      closeout: { schema: 1, closeout: makeCloseout() },
      merged_pr_audit: [{ pr: prRef, head: headSha, ok: true, detail: 'local-review full 通过' }],
    };

    const draft = buildDraft(facts, { rerun: true, repoDir: dir });
    assert.match(draft.sc[0].evidence, /复跑 tests\/pass-skip\.test\.mjs：pass 2、fail 0、skip 1，exit 0$/);
    assert.match(draft.sc[1].evidence, /复跑 tests\/fail-one\.test\.mjs：pass 1、fail 1、skip 0，exit 1$/);
    assert.match(draft.sc[2].evidence, /未复跑：测试点不是文件$/);
    assert.match(draft.sc[3].evidence, /未复跑：测试点不是文件$/);
    assert.match(draft.sc[4].evidence, /未复跑：测试点不是文件$/);
    assert.doesNotMatch(draft.sc[5].evidence, /复跑|未复跑/);
  });
});

test('SC3 --draft --rerun：本机 HEAD 未包含合并提交时不跑测试并写「未复跑：本机未同步到 <短号>」', () => {
  withTempDir((dir) => {
    const { git, baseSha, mergedSha } = initTempGitRepo(dir);
    // 回退 HEAD 到 baseSha，使 HEAD 不包含 mergedSha
    git('checkout', '--detach', baseSha);

    let testRan = false;
    const facts = {
      root,
      revision: 'rev-2',
      prs: [{ ref: prRef, head: headSha, mergeCommit: mergedSha, merged: true }],
      children: [],
      sc: [
        { id: 'SC1', text: 'SC1 单测。验证：unit（测试点：tests/pass-skip.test.mjs）', layer: 'unit' },
        { id: 'SC2', text: 'SC2 契约。验证：contract（测试点：tests/fail-one.test.mjs）', layer: 'contract' },
        { id: 'SC3', text: 'SC3 真机。验证：cindy-mac（测试点：真机实测）', layer: 'cindy-mac' },
      ],
      handoffs: [{
        number: 1,
        body: makeHandoffBody({
          scRows: [
            { id: 'SC1', evidence: 'lead 1' },
            { id: 'SC2', evidence: 'lead 2' },
            { id: 'SC3', evidence: 'lead 3' },
          ],
        }),
      }],
      closeout: { schema: 1, closeout: makeCloseout() },
      merged_pr_audit: [{ pr: prRef, head: headSha, ok: true, detail: 'local-review full 通过' }],
    };

    const draft = buildDraft(facts, {
      rerun: true,
      repoDir: dir,
      runTest: () => {
        testRan = true;
        throw new Error('should not run when HEAD is behind mergeCommit');
      },
    });
    assert.equal(testRan, false);
    const shortMerge = mergedSha.slice(0, 8);
    assert.match(draft.sc[0].evidence, new RegExp(`未复跑：本机未同步到 ${shortMerge}$`));
    assert.match(draft.sc[1].evidence, new RegExp(`未复跑：本机未同步到 ${shortMerge}$`));
    assert.doesNotMatch(draft.sc[2].evidence, /未复跑/);
  });
});

test('SC4 草稿里仍有「待判」时 --apply 拒绝写入并列出所有未改判断的 SC', () => {
  const f = makeFixtureGraph();
  const facts = inspect(f.gh, root);
  const draft = buildDraft(facts);

  // 全部待判 → 拒绝并列出 SC1、SC2、SC3
  assert.throws(
    () => apply(f.gh, root, draft, f.writer),
    (err) => /SC1/.test(err.message) && /SC2/.test(err.message) && /SC3/.test(err.message) && /待判/.test(err.message),
  );
  assert.equal(f.calls.filter(([method]) => method !== 'GET').length, 0);

  // 只改了 SC2，留着 SC1 和 SC3 为「待判」→ 只列出 SC1 和 SC3
  const partial = structuredClone(draft);
  partial.sc[1].result = '通过';
  assert.throws(
    () => apply(f.gh, root, partial, f.writer),
    (err) => /SC1/.test(err.message) && /SC3/.test(err.message) && !/SC2/.test(err.message) && /待判/.test(err.message),
  );
  assert.equal(f.calls.filter(([method]) => method !== 'GET').length, 0);

  // CLI --apply 对含「待判」的草稿同样退出 2，列出 SC1、SC3，不修改夹具
  withTempDir((dir) => {
    const fixtureFile = join(dir, 'gh-fixture.json');
    const draftFile = join(dir, 'partial.json');
    const origFixture = JSON.stringify(f.responses);
    writeFileSync(fixtureFile, origFixture, 'utf8');
    writeFileSync(draftFile, JSON.stringify(partial, null, 2), 'utf8');
    const res = spawnSync(process.execPath, [
      ACCEPT_SCRIPT, root, '--apply', draftFile, '--gh-fixture', fixtureFile,
    ], { encoding: 'utf8' });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /SC1/);
    assert.match(res.stderr, /SC3/);
    assert.doesNotMatch(res.stderr, /SC2/);
    assert.equal(readFileSync(fixtureFile, 'utf8'), origFixture);
  });
});

test('SC1/SC3 多 PR 与多子单同前缀编号（#12 vs #123）精确匹配仓库与编号边界，不误带上未同步 PR', () => {
  withTempDir((dir) => {
    const { mergedSha } = initTempGitRepo(dir);
    const unsyncedSha = 'f'.repeat(40);
    const pr12 = 'org/demo#12';
    const pr123 = 'org/demo#123';
    const facts = {
      root: 'org/demo#100',
      revision: 'rev-prefix',
      prs: [],
      children: [
        {
          ref: 'org/demo#12',
          prs: [{ ref: pr12, head: '1'.repeat(40), mergeCommit: unsyncedSha, merged: true }],
        },
        {
          ref: 'org/demo#123',
          prs: [{ ref: pr123, head: '2'.repeat(40), mergeCommit: mergedSha, merged: true }],
        },
      ],
      sc: [
        {
          id: 'SC1',
          text: 'SC1 完整引用 org/demo#123 单测。验证：unit（测试点：tests/pass-skip.test.mjs）',
          layer: 'unit',
        },
        {
          id: 'SC2',
          text: 'SC2 URL 引用 https://github.com/org/demo/pull/123 单测。验证：unit（测试点：tests/pass-skip.test.mjs）',
          layer: 'unit',
        },
      ],
      handoffs: [{
        number: 1,
        body: makeHandoffBody({
          scRows: [
            { id: 'SC1', evidence: '见 org/demo#123 实测通过' },
            { id: 'SC2', evidence: '见 https://github.com/org/demo/pull/123 通过' },
          ],
          closeout: makeCloseout(pr123),
        }),
      }],
      closeout: { schema: 1, closeout: makeCloseout(pr123) },
      merged_pr_audit: [
        { pr: pr12, head: '1'.repeat(40), ok: true, detail: 'PR12 审查结论' },
        { pr: pr123, head: '2'.repeat(40), ok: true, detail: 'PR123 审查结论' },
      ],
    };

    const draft = buildDraft(facts, { rerun: true, repoDir: dir });
    for (const row of draft.sc) {
      assert.ok(row.evidence.includes(`${pr123} 合并 head 22222222`), `应命中 #123: ${row.evidence}`);
      assert.ok(row.evidence.includes('PR123 审查结论'), `应含 #123 审查结论: ${row.evidence}`);
      assert.equal(row.evidence.includes('PR12 审查结论'), false, `不得误命中前缀 #12: ${row.evidence}`);
      assert.match(row.evidence, /复跑 tests\/pass-skip\.test\.mjs：pass 2、fail 0、skip 1，exit 0$/);
    }
  });
});

test('SC5 契约重放 #1063、#1050、#1040 三份脱敏夹具：无设备或会话编号、closeout 逐字相同、独立对照审查结论与 lead 证据及真机字段', () => {
  // 独立对照表：每条 SC 列出当时结果文件与草稿必须共同保留的审查结论/lead 事实锚点，以及只存在于当时结果文件的 BUILD 复跑/复核标记。
  // 不调用被测 parseHandoffScEvidence，也不整段覆写 evidence；改坏夹具历史证据或草稿任一关键事实均立即失败。
  const cases = [
    {
      num: 1063,
      expectedPrAuditPrefix: 'PraiseZhu/ai-workspace#1064 合并 head 9c585c4f：审查通过（',
      expectedPrAuditTokens: ['tier=full', '状态 completed/success', '档位 审查:单审+e2e'],
      scChecks: {
        SC1: {
          origAuditAnchors: ['PR #1064 合并 head 9c585c4f', 'local-review full（单审+e2e）completed/success'],
          sharedAnchors: ['duplicate=true', 'false'],
          origBuildOnly: ['BUILD 在 M4 PRO 合并版 f222a284 复跑'],
        },
        SC2: {
          sharedAnchors: ['merge-request', '退出 2', '退出 0', '撤修两条新增测试均失败'],
          origBuildOnly: ['BUILD 复跑同两文件 162/162 通过'],
        },
        SC3: {
          sharedAnchors: ['run-tests.mjs', '47 个文件', '749 通过', '2 项既有跳过', '0 todo', 'CI 7/7', 'CI 文件未改'],
          origBuildOnly: ['BUILD 抽跑 event/batch 两文件通过'],
        },
        SC4: {
          autoDevice: true,
          sharedAnchors: ['7d76dc48', 'false,false,false,true'],
          origBuildOnly: ['BUILD 回读 M4 PRO、M3 MAX'],
        },
      },
    },
    {
      num: 1050,
      expectedPrAuditPrefix: 'PraiseZhu/ai-workspace#1058 合并 head 9f4732e8：审查通过（',
      expectedPrAuditTokens: ['tier=full', '状态 completed/success', '档位 审查:单审+e2e'],
      scChecks: {
        SC1: {
          origAuditAnchors: ['PR #1058 合并 head 9f4732e8', 'local-review full（单审+e2e）completed/success'],
          sharedAnchors: ['合成片仓', '退出 0'],
          origBuildOnly: ['BUILD 在 M4 PRO 合并后版本复跑 skills/video-studio/tests/replica.test.mjs'],
        },
        SC2: {
          sharedAnchors: ['工作区', '分支可达对象', '7/7', '撤修失败、恢复通过'],
          origBuildOnly: ['BUILD 复跑同文件 7/7 通过'],
        },
        SC3: {
          autoDevice: true,
          sharedAnchors: ['289 条', '1 条更新', 'issuecomment-8247417108'],
          origBuildOnly: ['BUILD 复核：replica verify 报告指纹'],
        },
      },
    },
    {
      num: 1040,
      expectedPrAuditPrefix: 'PraiseZhu/ai-workspace#1061 合并 head 7771e48d：审查通过（',
      expectedPrAuditTokens: ['tier=full', '状态 completed/success', '档位 审查:单审+e2e'],
      scChecks: {
        SC1: {
          origAuditAnchors: ['PR #1061 合并 head 7771e48d', 'local-review full（单审+e2e）completed/success'],
          sharedAnchors: ['默认派单', '重复包号', '正例失败'],
          origBuildOnly: ['BUILD 在 M4 PRO 合并版 e49e35ac 复跑 qc-alt-verifier.test.mjs'],
        },
        SC2: {
          sharedAnchors: ['CI'],
          origAnchors: ['CI 未改', 'PR #1061'],
          draftLeadAnchors: ['985 项全通过', 'CI 7/7', '未改 CI', 'issuecomment-8247089061'],
          origBuildOnly: ['BUILD 在 M4 PRO 合并版 e49e35ac 复跑 sync/apply-model-groups.test.mjs'],
        },
        SC3: {
          autoDevice: true,
          sharedAnchors: ['b1cbb0316552', '71.43%', 'cfaaea8cb90d', '28.57%', 'issuecomment-8247277993'],
          origBuildOnly: ['BUILD 回查：两份答卷 SHA-256 与原件评论一致'],
        },
      },
    },
  ];

  for (const { num, expectedPrAuditPrefix, expectedPrAuditTokens, scChecks } of cases) {
    const factsRaw = readFileSync(join(FIXTURE_DIR, `${num}-facts.json`), 'utf8');
    const resultRaw = readFileSync(join(FIXTURE_DIR, `${num}-result.json`), 'utf8');

    // 脱敏门禁：本仓公开，夹具不得带出设备编号、会话 UUID 或本机绝对路径
    for (const [label, text] of [[`${num}-facts.json`, factsRaw], [`${num}-result.json`, resultRaw]]) {
      assert.doesNotMatch(text, /[0-9a-f]{64}::/i, `${label} 不得含设备::会话地址`);
      assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, `${label} 不得含会话 UUID`);
      assert.doesNotMatch(text, /\/Users\/|\/home\/|[A-Za-z]:\\/, `${label} 不得含本机绝对路径`);
    }

    const facts = JSON.parse(factsRaw);
    const origResult = JSON.parse(resultRaw);
    const draft = buildDraft(facts);

    // 顶层结构对比：revision、closeout_schema、closeout 与当时结果文件逐字相同
    assert.deepEqual(Object.keys(draft).sort(), Object.keys(origResult).sort());
    assert.equal(draft.revision, origResult.revision, `#${num} revision 一致`);
    assert.equal(draft.closeout_schema, 1, `#${num} closeout_schema=1`);
    assert.equal(draft.closeout_schema, origResult.closeout_schema);
    assert.deepEqual(draft.closeout, origResult.closeout, `#${num} closeout 深度一致`);
    assert.equal(JSON.stringify(draft.closeout), JSON.stringify(origResult.closeout), `#${num} closeout 逐字一致`);
    assert.equal(draft.sc.length, origResult.sc.length, `#${num} SC 条数一致`);

    for (let i = 0; i < draft.sc.length; i += 1) {
      const dRow = draft.sc[i];
      const oRow = origResult.sc[i];
      const spec = scChecks[dRow.id];
      assert.ok(spec, `#${num} 缺少 ${dRow.id} 对照定义`);
      assert.equal(dRow.id, oRow.id);
      assert.equal(dRow.result, '待判');
      assert.notEqual(dRow.result, oRow.result, `#${num} ${dRow.id} result 差异在待判 vs 当时判断`);

      // 字段集合与当时结果文件完全对齐（含真机自动证据项的 evidence_kind / evidence_source）
      assert.deepEqual(Object.keys(dRow).sort(), Object.keys(oRow).sort(), `#${num} ${dRow.id} 字段集合一致`);
      if (spec.autoDevice) {
        assert.equal(dRow.evidence_kind, 'auto', `#${num} ${dRow.id} 应预填 evidence_kind=auto`);
        assert.equal(oRow.evidence_kind, 'auto');
        assert.ok(typeof dRow.evidence_source === 'string' && dRow.evidence_source.trim().length > 0, `#${num} ${dRow.id} 应预填非空 evidence_source`);
      }

      // 草稿证据依次包含审查结论段（明确核对通过状态文字与详情，防止反写审查未通过）与 lead 证据段
      const auditPrefixIdx = dRow.evidence.indexOf(expectedPrAuditPrefix);
      assert.ok(auditPrefixIdx >= 0, `#${num} ${dRow.id} 草稿缺少审查通过头 ${expectedPrAuditPrefix}: ${dRow.evidence}`);
      assert.equal(dRow.evidence.includes('审查未通过'), false, `#${num} ${dRow.id} 事实 ok=true 时草稿不得写审查未通过`);
      for (const token of expectedPrAuditTokens) {
        const tokenIdx = dRow.evidence.indexOf(token, auditPrefixIdx);
        assert.ok(tokenIdx > auditPrefixIdx, `#${num} ${dRow.id} 草稿缺少审查结论片段 ${token}: ${dRow.evidence}`);
      }
      for (const auditAnchor of spec.origAuditAnchors ?? []) {
        assert.ok(oRow.evidence.includes(auditAnchor), `#${num} ${dRow.id} 当时结果缺少审查结论锚点 ${auditAnchor}`);
      }
      const leadIdx = dRow.evidence.indexOf('lead 证据：');
      assert.ok(leadIdx > dRow.evidence.indexOf('tier=full', auditPrefixIdx), `#${num} ${dRow.id} lead 证据须在审查结论之后`);

      // 独立对照：每个事实锚点在当时结果与草稿的 lead 证据段中均存在
      const draftLeadPart = dRow.evidence.slice(leadIdx);
      for (const anchor of spec.sharedAnchors) {
        assert.ok(oRow.evidence.includes(anchor), `#${num} ${dRow.id} 当时结果缺少锚点 ${anchor}`);
        assert.ok(draftLeadPart.includes(anchor), `#${num} ${dRow.id} 草稿 lead 证据缺少锚点 ${anchor}: ${draftLeadPart}`);
      }
      for (const anchor of spec.origAnchors ?? []) {
        assert.ok(oRow.evidence.includes(anchor), `#${num} ${dRow.id} 当时结果缺少专属锚点 ${anchor}`);
      }
      for (const anchor of spec.draftLeadAnchors ?? []) {
        assert.ok(draftLeadPart.includes(anchor), `#${num} ${dRow.id} 草稿 lead 证据缺少专属锚点 ${anchor}: ${draftLeadPart}`);
      }

      // 当时结果中的 BUILD 复跑/复核段不应被草稿伪造
      for (const buildMarker of spec.origBuildOnly) {
        assert.ok(oRow.evidence.includes(buildMarker), `#${num} ${dRow.id} 当时结果应含 BUILD 复跑/复核段 ${buildMarker}`);
        assert.equal(dRow.evidence.includes(buildMarker), false, `#${num} ${dRow.id} 草稿不应预填 BUILD 复跑/复核段 ${buildMarker}`);
      }
    }
  }
});

test('SC1/SC4 真机层 allow_auto_evidence 草稿预填 evidence_kind/evidence_source，只改 result 为通过即可过 apply；看画面项不预填', () => {
  const f = makeFixtureGraph({
    scLines: [
      '- [ ] SC1 单测。验证：unit（测试点：tests/a.test.mjs）',
      '- [ ] SC2 真机自动项。验证：cindy-mac，证据：自动（同步回执与退出码）',
      '- [ ] SC3 真机看画面项。验证：cindy-mac，证据：看画面',
    ],
    handoffScRows: [
      { id: 'SC1', evidence: 'SC1 通过' },
      { id: 'SC2', evidence: 'SC2 真机自动通过，执行退出码 0' },
      { id: 'SC3', evidence: 'SC3 画面已截' },
    ],
  });
  const facts = inspect(f.gh, root);
  const draft = buildDraft(facts);

  assert.equal('evidence_kind' in draft.sc[0], false);
  assert.equal(draft.sc[1].evidence_kind, 'auto');
  assert.match(draft.sc[1].evidence_source, /同步回执与退出码/);
  assert.equal('evidence_kind' in draft.sc[2], false);
  assert.equal('evidence_source' in draft.sc[2], false);

  // BUILD 仅把待判改为判断（SC1/SC2 通过，SC3 人工手测），无需手动补 evidence_kind/evidence_source 即可通过 apply
  const judged = structuredClone(draft);
  judged.sc[0].result = '通过';
  judged.sc[1].result = '通过';
  judged.sc[2].result = '人工手测';
  const applied = apply(f.gh, root, judged, f.writer);
  assert.equal(applied.result, '待人工手测');
});

test('辅助解析器：extractTestPointFiles 与 parseNodeTestCounts 边界覆盖', () => {
  assert.deepEqual(
    extractTestPointFiles('SC1 描述。验证：unit（测试点：skills/approve-exec/tests/event.test.mjs）'),
    ['skills/approve-exec/tests/event.test.mjs'],
  );
  assert.deepEqual(
    extractTestPointFiles('SC2 描述。验证：unit（测试点：skills/approve-exec/tests/batch.test.mjs merge-request）'),
    ['skills/approve-exec/tests/batch.test.mjs'],
  );
  assert.deepEqual(
    extractTestPointFiles('SC2 描述。验证：unit（测试点：node --test skills/video-studio/tests 与 sync/apply-model-groups.test.mjs）'),
    ['sync/apply-model-groups.test.mjs'],
  );
  assert.deepEqual(
    extractTestPointFiles('SC3 描述。验证：unit（测试点：skills/approve-exec/tests）'),
    [],
  );
  assert.deepEqual(
    extractTestPointFiles('SC4 描述。验证：unit（测试点：../escape.test.mjs）'),
    [],
  );

  const tap = parseNodeTestCounts('1..5\n# tests 5\n# pass 3\n# fail 1\n# skipped 1\n');
  assert.deepEqual(tap, { pass: 3, fail: 1, skip: 1, parsed: true });
  const spec = parseNodeTestCounts('ℹ tests 4\nℹ pass 4\nℹ fail 0\nℹ skipped 0\n');
  assert.deepEqual(spec, { pass: 4, fail: 0, skip: 0, parsed: true });

  const table = parseHandoffScEvidence([
    '## 整体验收项',
    '| SC | lead 结果 | lead 证据 | 给验收机的提示 |',
    '|---|---|---|---|',
    '| SC1 | 通过 | 含转义管道 A \\| B | — |',
  ].join('\n'));
  assert.equal(table.get('SC1'), '含转义管道 A | B');
});
