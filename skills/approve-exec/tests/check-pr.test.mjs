// check-pr.mjs：批准执行 2026-11-07 改版 lead 的验收 / 收工检查，不读台账。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPr, ciAllVerdict, formatRejections } from '../scripts/check-pr.mjs';
import { checkPassRecord, evaluateLabelAtMerge, evaluateReviewMachine, readNewMivoReviewMachine } from '../scripts/lib/pass-record.mjs';
import { isRegressionIssue } from '../scripts/lib/issue.mjs';
import { REPO, LOGIN, childBody, commentsKey, ghFrom, issue, parentFixture } from './fixtures/issues/build.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { CARDS_DIR } from '../scripts/lib/repo-card.mjs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const A = `${REPO}#11`;
const HEAD = 'a'.repeat(40);
const GOOD_BODY = [
  `任务 issue：${A}`, `Closes ${A}`, '', '## 验收对照', '', '| 验收项 | 状态 | 证据 |', '|---|---|---|',
  '| SC1 已同步 | 通过 | node --test |', '| SC2 离线 | 通过 | playwright |', '| SC3 上线后无报错 | 人工手测 | 上线后验证 |', '| SC4 CI 全绿 | 通过 | CI |',
].join('\n');

const note476 = [
  '时序和并发|src/sync/status.ts:12|旧回调校验版本后才写入',
  '失败后的收尾|src/sync/status.ts:20|异常路径会释放占位',
  '测试没测到东西|tests/status.test.ts:8|移除版本检查后旧结果覆盖新结果',
  '边界形态|src/sync/status.ts:4|空列表返回空状态',
].join('\n');
function selfRecord(ref = A, head = HEAD) {
  const event = { type: 'self_check', ref, head, pr: 5, note: note476 };
  return { id: 1, user: { login: LOGIN }, body: `<!-- approve-exec:event v1 ${JSON.stringify(event)} -->` };
}
function checkedGh(fixture, number = 11) {
  const head = fixture[`api repos/${REPO}/pulls/5`].head.sha;
  fixture[commentsKey(number)].push(selfRecord(`${REPO}#${number}`, head));
  return ghFrom(fixture);
}

function setup({ issuePatch = {}, pr = {}, files = ['src/sync/status.ts', 'tests/sync/status.test.ts'], ci = [{ name: 'test', bucket: 'pass' }], body = { ok: true, detail: 'ok' } } = {}) {
  const fixture = parentFixture();
  Object.assign(fixture[`api repos/${REPO}/issues/11`], issuePatch);
  fixture[`api repos/${REPO}/pulls/5`] = { head: { sha: HEAD }, state: 'open', draft: true, merged: false, body: GOOD_BODY, ...pr };
  fixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = files.map((filename) => ({ filename }));
  const checks = (args) => (args.includes('--required') ? { status: 0, stdout: JSON.stringify(ci) } : { status: 0, stdout: JSON.stringify(ci) });
  return { gh: checkedGh(fixture), checks, bodyCheck: () => body };
}
function failed(res) {
  const names = res.checks.filter(c => !c.ok).map(c => c.name);
  const lines = formatRejections(res).trimEnd().split('\n');
  for (const [i, name] of names.entries()) {
    assert.ok(lines[i * 2].startsWith(`[REJECT] ${name}: `));
    assert.match(lines[i * 2 + 1], /^下一步：gh (pr|issue) (view|checks|diff) \d+ --repo /);
  }
  return names;
}

test('验收档全部通过：Draft、CI 全绿、改动在范围内、正文齐、待定问题已定', () => {
  const res = checkPr({ ...setup(), ref: A, pr: 5, head: HEAD });
  assert.equal(res.ok, true, JSON.stringify(res.checks));
});

test('验收档：已转正式、head 对不上、CI 没绿都判不过', () => {
  assert.deepEqual(failed(checkPr({ ...setup({ pr: { draft: false } }), ref: A, pr: 5 })), ['pr_draft']);
  assert.deepEqual(failed(checkPr({ ...setup(), ref: A, pr: 5, head: 'b'.repeat(40) })), ['pr_head']);
  assert.deepEqual(failed(checkPr({ ...setup({ ci: [{ name: 'test', bucket: 'fail' }] }), ref: A, pr: 5 })), ['ci']);
});

test('验收档：超出「范围」的文件判不过；docs/pr/<PR号>/ 交接目录固定放行', () => {
  assert.deepEqual(failed(checkPr({ ...setup({ files: ['src/sync/status.ts', 'src/other.ts'] }), ref: A, pr: 5 })), ['scope']);
  assert.equal(checkPr({ ...setup({ files: ['src/sync/status.ts', 'docs/pr/5/review.md'] }), ref: A, pr: 5 }).ok, true);
});

test('验收档：正文缺「任务 issue」一行或缺 SC 行判不过', () => {
  const body = GOOD_BODY.replace(`任务 issue：${A}\n`, '').replace('| SC2 离线 | 通过 | playwright |\n', '');
  assert.deepEqual(failed(checkPr({ ...setup({ pr: { body } }), ref: A, pr: 5 })).sort(), ['body_issue_line', 'body_sc_rows']);
});

test('CI 口径与执行会话一致：全部检查跑完且通过才算绿，skipping 算通过；还在跑或非必需检查失败都不过（astra 审查 #7）', () => {
  const run = (ci) => ciAllVerdict(() => ({ status: 0, stdout: JSON.stringify(ci) }), REPO, 5);
  assert.equal(run([{ name: 'verify', bucket: 'pass' }, { name: 'design', bucket: 'skipping' }]).ok, true);
  assert.match(run([{ name: 'verify', bucket: 'pass' }, { name: 'win 2/4', bucket: 'pending' }]).detail, /还有 1 项检查在跑：win 2\/4/);
  assert.match(run([{ name: 'verify', bucket: 'pass' }, { name: 'unit', bucket: 'fail' }]).detail, /有检查没过：unit=fail/);
  assert.equal(run([]).ok, false);
});

test('验收档复核 ready 档 PR 正文：SC 还是「待验证」或缺证据就判不过（astra 审查 #8）', () => {
  const res = checkPr({ ...setup({ body: { ok: false, detail: 'SC2 还是「待验证」，不能转 Ready' } }), ref: A, pr: 5 });
  assert.deepEqual(failed(res), ['body_ready']);
  assert.match(res.checks.find((c) => c.name === 'body_ready').detail, /SC2 还是「待验证」/);
});

test('收工档：已转正式且 CI 全绿才过；还是 Draft 不过；已合并也算过', () => {
  assert.equal(checkPr({ ...setup({ pr: { draft: false } }), ref: A, pr: 5, stage: 'ready' }).ok, true);
  assert.deepEqual(failed(checkPr({ ...setup(), ref: A, pr: 5, stage: 'ready' })), ['pr_not_draft']);
  const merged = checkPr({ ...setup({ pr: { draft: false, state: 'closed', merged: true }, ci: [] }), ref: A, pr: 5, stage: 'ready' });
  assert.equal(merged.ok, true, JSON.stringify(merged.checks));
});

test('参数错：stage 不认识、PR 号不是整数都直接报错', () => {
  assert.throws(() => checkPr({ ...setup(), ref: A, pr: 5, stage: 'x' }), /--stage/);
  assert.throws(() => checkPr({ ...setup(), ref: A, pr: Number('abc') }), /--pr/);
});

// v3：范围三档（#106）、预审与上游检查（#107）

const scopeNote = (file, why) => `${GOOD_BODY}\n\n## 范围对照\n\n- \`${file}\`：${why}\n\n## 风险与回滚\n\n无`;

function cardsDirWith(card) {
  const dir = mkdtempSync(join(tmpdir(), 'cards-'));
  writeFileSync(join(dir, 'acme__app.json'), JSON.stringify(card));
  return dir;
}
const CARD = { schema: 'approve-exec/repo-card@1', repo: REPO, always_allowed: ['docs/pr/{pr}/**', 'scripts/ci/size.baseline.json'], hot_files: [], guards: [], verify: [], review_rules: [], pitfalls: [] };

test('#114 SC2/SC4：范围外文件写了说明且不撞车直接放行（不进 judgement，文件名列在 detail）；没写说明无论撞不撞车都判不过', () => {
  const files = ['src/sync/status.ts', 'src/utils/helper.ts'];
  const explained = checkPr({ ...setup({ files, pr: { body: scopeNote('src/utils/helper.ts', '抽公共格式化函数，减少重复代码') } }), ref: A, pr: 5 });
  assert.equal(explained.ok, true, JSON.stringify(explained.checks));
  assert.equal(explained.judgement, undefined, '不撞车的文件不进 judgement');
  assert.match(explained.checks.find((c) => c.name === 'scope').detail, /src\/utils\/helper\.ts/);
  // SC4：没写说明的文件，不撞车判不过
  const silent = checkPr({ ...setup({ files }), ref: A, pr: 5 });
  assert.deepEqual(failed(silent), ['scope']);
  assert.equal(silent.judgement, undefined);
  // SC4：没写说明的文件，撞车（命中 hot_files）同样判不过
  const hotCard = { ...CARD, hot_files: [{ path: 'src/utils/helper.ts', why: '热点' }] };
  const silentHot = checkPr({ ...setup({ files }), ref: A, pr: 5, cardsDir: cardsDirWith(hotCard) });
  assert.deepEqual(failed(silentHot), ['scope']);
  // 只列路径、没有说明的不算
  const bare = checkPr({ ...setup({ files, pr: { body: `${GOOD_BODY}\n\n## 范围对照\n\n- \`src/utils/helper.ts\`` } }), ref: A, pr: 5 });
  assert.deepEqual(failed(bare), ['scope']);
});

test('#114 SC3：三种撞车来源（兄弟未关闭子 issue 范围 / 同仓其他开着的任务 PR / 仓库卡 hot_files）及读不到数据时，写了说明的范围外文件都进 judgement', () => {
  // 1) 同一总 issue 下另一个未关闭子 issue（#12）的范围含 src/sync/icon.ts
  const sibFiles = ['src/sync/status.ts', 'src/sync/icon.ts'];
  const sibRes = checkPr({ ...setup({ files: sibFiles, pr: { body: scopeNote('src/sync/icon.ts', '需要顺手改图标状态类型') } }), ref: A, pr: 5 });
  assert.equal(sibRes.ok, true, JSON.stringify(sibRes.checks));
  assert.deepEqual(sibRes.judgement.map((j) => j.file), ['src/sync/icon.ts']);
  assert.match(sibRes.judgement[0].reasons.join('；'), /acme\/app#12/);

  // 已关闭的兄弟子 issue 不算撞车
  const closedSibFixture = parentFixture();
  closedSibFixture[`api repos/${REPO}/issues/10/sub_issues?per_page=100`][1] = {
    ...closedSibFixture[`api repos/${REPO}/issues/10/sub_issues?per_page=100`][1],
    state: 'closed',
  };
  closedSibFixture[`api repos/${REPO}/pulls/5`] = { head: { sha: HEAD }, state: 'open', draft: true, merged: false, body: scopeNote('src/sync/icon.ts', '需要顺手改图标状态类型') };
  closedSibFixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = sibFiles.map((filename) => ({ filename }));
  const closedSibRes = checkPr({
    gh: checkedGh(closedSibFixture),
    checks: () => ({ status: 0, stdout: JSON.stringify([{ name: 'test', bucket: 'pass' }]) }),
    bodyCheck: () => ({ ok: true, detail: 'ok' }),
    ref: A,
    pr: 5,
  });
  assert.equal(closedSibRes.ok, true);
  assert.equal(closedSibRes.judgement, undefined, '已关闭兄弟子 issue 不触发撞车');

  // 2) 同仓另一个开着的任务 PR（PR #9）改了 src/shared/util.ts
  const openPrFixture = parentFixture();
  openPrFixture[`api repos/${REPO}/pulls?state=open&per_page=100&page=1`] = [
    { number: 5, draft: true, body: scopeNote('src/shared/util.ts', '需要补充公共超时常量') },
    { number: 9, draft: false, body: `任务 issue：${REPO}#14` },
  ];
  openPrFixture[`api repos/${REPO}/pulls/5`] = { head: { sha: HEAD }, state: 'open', draft: true, merged: false, body: scopeNote('src/shared/util.ts', '需要补充公共超时常量') };
  openPrFixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = ['src/sync/status.ts', 'src/shared/util.ts'].map((filename) => ({ filename }));
  openPrFixture[`api repos/${REPO}/pulls/9/files?per_page=100&page=1`] = [{ filename: 'src/shared/util.ts' }];
  const openPrRes = checkPr({
    gh: checkedGh(openPrFixture),
    checks: () => ({ status: 0, stdout: JSON.stringify([{ name: 'test', bucket: 'pass' }]) }),
    bodyCheck: () => ({ ok: true, detail: 'ok' }),
    ref: A,
    pr: 5,
  });
  assert.equal(openPrRes.ok, true);
  assert.deepEqual(openPrRes.judgement.map((j) => j.file), ['src/shared/util.ts']);
  assert.match(openPrRes.judgement[0].reasons.join('；'), /PR #9/);

  // 2b) 另一个开着的任务 PR 把 lib/x.mjs 改名成 lib/y.mjs，本 PR 改 lib/x.mjs 也必须判撞车进 judgement
  const renamePrFixture = parentFixture();
  renamePrFixture[`api repos/${REPO}/pulls?state=open&per_page=100&page=1`] = [
    { number: 5, draft: true, body: scopeNote('lib/x.mjs', '补充导出函数以兼容新逻辑') },
    { number: 9, draft: false, body: `任务 issue：${REPO}#14` },
  ];
  renamePrFixture[`api repos/${REPO}/pulls/5`] = { head: { sha: HEAD }, state: 'open', draft: true, merged: false, body: scopeNote('lib/x.mjs', '补充导出函数以兼容新逻辑') };
  renamePrFixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = ['src/sync/status.ts', 'lib/x.mjs'].map((filename) => ({ filename }));
  renamePrFixture[`api repos/${REPO}/pulls/9/files?per_page=100&page=1`] = [{ filename: 'lib/y.mjs', previous_filename: 'lib/x.mjs', status: 'renamed' }];
  const renamePrRes = checkPr({
    gh: checkedGh(renamePrFixture),
    checks: () => ({ status: 0, stdout: JSON.stringify([{ name: 'test', bucket: 'pass' }]) }),
    bodyCheck: () => ({ ok: true, detail: 'ok' }),
    ref: A,
    pr: 5,
  });
  assert.equal(renamePrRes.ok, true);
  assert.deepEqual(renamePrRes.judgement.map((j) => j.file), ['lib/x.mjs']);
  assert.match(renamePrRes.judgement[0].reasons.join('；'), /PR #9/);

  // 3) 仓库卡 hot_files 含 scripts/ci/first-screen-size.baseline.json
  const hotFile = 'scripts/ci/first-screen-size.baseline.json';
  const hotCard = { ...CARD, hot_files: [{ path: hotFile, why: '多个 PR 会同时改基线' }] };
  const hotRes = checkPr({
    ...setup({ files: ['src/sync/status.ts', hotFile], pr: { body: scopeNote(hotFile, '首屏 JS 增加 4675 字节，按仓库规则上调基线') } }),
    ref: A,
    pr: 5,
    cardsDir: cardsDirWith(hotCard),
  });
  assert.equal(hotRes.ok, true);
  assert.ok(hotRes.judgement.some((j) => j.file === hotFile && j.reasons.some((r) => r.includes('热点文件'))));

  // 4) 读不到兄弟子 issue 或读不到开着的 PR 时，所有写了说明的范围外文件都进 judgement
  for (const dropKey of [`api repos/${REPO}/issues/10/sub_issues?per_page=100`, `api repos/${REPO}/pulls?state=open&per_page=100&page=1`]) {
    const f = parentFixture();
    delete f[dropKey];
    f[`api repos/${REPO}/pulls/5`] = { head: { sha: HEAD }, state: 'open', draft: true, merged: false, body: scopeNote('src/utils/helper.ts', '补一个纯工具函数') };
    f[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = ['src/sync/status.ts', 'src/utils/helper.ts'].map((filename) => ({ filename }));
    const errRes = checkPr({
      gh: checkedGh(f),
      checks: () => ({ status: 0, stdout: JSON.stringify([{ name: 'test', bucket: 'pass' }]) }),
      bodyCheck: () => ({ ok: true, detail: 'ok' }),
      ref: A,
      pr: 5,
    });
    assert.equal(errRes.ok, true);
    assert.deepEqual(errRes.judgement.map((j) => j.file), ['src/utils/helper.ts'], `缺失 ${dropKey} 时应保守进 judgement`);
    assert.match(errRes.judgement[0].reasons.join('；'), /无法核对撞车/);
  }
});

test('范围三档：仓库卡 always_allowed 放行（{pr} 换成 PR 号）；没有仓库卡的仓仍放行 docs/pr/<PR号>/', () => {
  const files = ['src/sync/status.ts', 'docs/pr/5/review.md', 'scripts/ci/size.baseline.json'];
  assert.equal(checkPr({ ...setup({ files }), ref: A, pr: 5, cardsDir: cardsDirWith(CARD) }).ok, true);
  assert.deepEqual(failed(checkPr({ ...setup({ files }), ref: A, pr: 5 })), ['scope'], '没有卡时基线文件不放行');
  assert.equal(checkPr({ ...setup({ files: ['src/sync/status.ts', 'docs/pr/5/review.md'] }), ref: A, pr: 5 }).ok, true);
});

const CHARTER_MARK = (prereview) => `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
  schema: 'approve-exec/charter@1', merge: { auto_request: false, bases: ['main'] }, conflict: { same_file: 'serial' }, prereview, early_start: false,
  max_parallel: 4, manual_test: 'x', user_words: 'x', lead_session: `${'a'.repeat(64)}::lead-1`,
})} -->`;

function withCharter(prereview, { files, events = [] }) {
  const s = setup({ files });
  const fixture = parentFixture();
  fixture[`api repos/${REPO}/pulls/5`] = { head: { sha: HEAD }, state: 'open', draft: true, merged: false, body: GOOD_BODY };
  fixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = files.map((filename) => ({ filename }));
  fixture[commentsKey(10)] = [{ id: 1, user: { login: LOGIN }, body: CHARTER_MARK(prereview) }];
  fixture[commentsKey(11)] = events.map((e, i) => ({ id: 10 + i, user: { login: LOGIN }, body: `批准执行预审 x\n\n<!-- approve-exec:event v1 ${JSON.stringify(e)} -->` }));
  return { ...s, gh: checkedGh(fixture) };
}
const pre = (head) => ({ type: 'prereview', ref: A, pr: 5, head, at: '2026-11-14T01:00:00Z', id: head.slice(0, 6) });

test('预审：章程是 feature 且改了源码时，要有当前版本的预审记录；旧版本的记录不算', () => {
  const files = ['src/sync/status.ts', 'tests/sync/status.test.ts'];
  const none = checkPr({ ...withCharter('feature', { files }), ref: A, pr: 5 });
  assert.deepEqual(failed(none), ['prereview']);
  assert.match(none.checks.find((c) => c.name === 'prereview').detail, /当前版本没有预审记录/);
  assert.deepEqual(failed(checkPr({ ...withCharter('feature', { files, events: [pre('b'.repeat(40))] }), ref: A, pr: 5 })), ['prereview']);
  for (const wrong of [{ pr: 99 }, { ref: 'other/repo#1' }]) {
    assert.deepEqual(failed(checkPr({ ...withCharter('feature', { files, events: [{ ...pre(HEAD), ...wrong }] }), ref: A, pr: 5 })), ['prereview']);
  }
  assert.equal(checkPr({ ...withCharter('feature', { files, events: [pre(HEAD)] }), ref: A, pr: 5 }).ok, true);
});

test('预审：只改测试和文档、章程是 off、或没有章程时不要求', () => {
  const docsOnly = checkPr({ ...withCharter('feature', { files: ['tests/sync/status.test.ts'] }), ref: A, pr: 5 });
  assert.equal(docsOnly.ok, true, JSON.stringify(docsOnly.checks));
  assert.match(docsOnly.checks.find((c) => c.name === 'prereview').detail, /章程未要求/);
  assert.equal(checkPr({ ...withCharter('off', { files: ['src/sync/status.ts'] }), ref: A, pr: 5 }).ok, true);
  assert.match(checkPr({ ...setup(), ref: A, pr: 5 }).checks.find((c) => c.name === 'prereview').detail, /章程未要求/);
  assert.deepEqual(failed(checkPr({ ...withCharter('all', { files: ['tests/sync/status.test.ts'] }), ref: A, pr: 5 })), ['prereview'], 'all 时只改测试也要预审');
});

test('预开工：上游子 issue 还开着时不验收，列出上游；上游关闭后通过', () => {
  const C = `${REPO}#13`;
  const make = (aState) => {
    const fixture = parentFixture({ aState, aReason: aState === 'closed' ? 'completed' : null });
    const body = GOOD_BODY.replaceAll(A, C).replace('| SC4 CI 全绿 | 通过 | CI |', '| SC4 CI 全绿 | 通过 | CI |');
    fixture[`api repos/${REPO}/pulls/5`] = { head: { sha: HEAD }, state: 'open', draft: true, merged: false, body };
    fixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = [{ filename: 'src/sync/offline.ts' }];
    return { gh: checkedGh(fixture, 13), checks: () => ({ status: 0, stdout: JSON.stringify([{ name: 'test', bucket: 'pass' }]) }), bodyCheck: () => ({ ok: true, detail: 'ok' }) };
  };
  const waiting = checkPr({ ...make('open'), ref: C, pr: 5 });
  assert.deepEqual(failed(waiting), ['upstream_merged']);
  assert.match(waiting.checks.find((c) => c.name === 'upstream_merged').detail, /acme\/app#11/);
  assert.equal(checkPr({ ...make('closed'), ref: C, pr: 5 }).ok, true);
  // 上游被关成「不做」不算合入（和 batch.mjs 的依赖判定同口径，单审 P2）
  const dropped = make('closed');
  const inner = dropped.gh;
  dropped.gh = (args) => { const out = inner(args); return args.join(' ') === `api repos/${REPO}/issues/11` ? { ...out, state_reason: 'not_planned' } : out; };
  dropped.gh.__login = inner.__login;
  assert.deepEqual(failed(checkPr({ ...dropped, ref: C, pr: 5 })), ['upstream_merged']);
});

test('预开工：上游 issue 关了但它的任务 PR 还开着，不算合入（单审第 2 轮 P2）', () => {
  const C = `${REPO}#13`;
  const fixture = parentFixture({ aState: 'closed', aReason: 'completed' });
  fixture[`api repos/${REPO}/pulls/5`] = { head: { sha: HEAD }, state: 'open', draft: true, merged: false, body: GOOD_BODY.replaceAll(A, C) };
  fixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = [{ filename: 'src/sync/offline.ts' }];
  fixture[`api repos/${REPO}/pulls?state=open&per_page=100&page=1`] = [{ number: 4, draft: false, body: `任务 issue：${A}` }];
  const res = checkPr({ gh: checkedGh(fixture, 13), checks: () => ({ status: 0, stdout: JSON.stringify([{ name: 'test', bucket: 'pass' }]) }), bodyCheck: () => ({ ok: true, detail: 'ok' }), ref: C, pr: 5 });
  assert.deepEqual(failed(res), ['upstream_merged']);
});

// #121：正式档放行仓库卡列出的「转正式后才开始」的审查；Mivo 卡默认放行规则强制同步的文件

test('#121 正式档：ready_pending_allowed 里的检查还在跑不拦并写明由谁处理；其他检查在跑、名单里的检查失败、验收档都照样不过', () => {
  const dir = cardsDirWith({ ...CARD, ready_pending_allowed: ['review-pr'] });
  const ci = [{ name: 'verify', bucket: 'pass' }, { name: 'review-pr', bucket: 'pending' }];
  const ready = checkPr({ ...setup({ pr: { draft: false }, ci }), ref: A, pr: 5, stage: 'ready', cardsDir: dir });
  assert.equal(ready.ok, true, JSON.stringify(ready.checks));
  assert.equal(ready.checks.find((check) => check.name === 'ci').detail, '全部 1 项检查跑完且通过（含 skipping）；review-pr 还在跑，转正式后才开始，归本会话的跟进处理');
  const other = checkPr({ ...setup({ pr: { draft: false }, ci: [...ci, { name: 'unit', bucket: 'pending' }] }), ref: A, pr: 5, stage: 'ready', cardsDir: dir });
  assert.deepEqual(failed(other), ['ci']);
  const failedReview = checkPr({ ...setup({ pr: { draft: false }, ci: [{ name: 'verify', bucket: 'pass' }, { name: 'review-pr', bucket: 'fail' }] }), ref: A, pr: 5, stage: 'ready', cardsDir: dir });
  assert.deepEqual(failed(failedReview), ['ci']);
  const noCard = checkPr({ ...setup({ pr: { draft: false }, ci }), ref: A, pr: 5, stage: 'ready' });
  assert.deepEqual(failed(noCard), ['ci'], '没有仓库卡时不放行');
  const onlyAllowed = checkPr({ ...setup({ pr: { draft: false }, ci: [{ name: 'review-pr', bucket: 'pending' }] }), ref: A, pr: 5, stage: 'ready', cardsDir: dir });
  assert.deepEqual(failed(onlyAllowed), ['ci'], '只有名单里的检查在跑、其他检查一项都没跑完时不放行');
  assert.match(onlyAllowed.checks.find((c) => c.name === 'ci').detail, /除了 review-pr 之外还没有任何检查跑完/);
  const acceptance = checkPr({ ...setup({ ci }), ref: A, pr: 5, cardsDir: dir });
  assert.deepEqual(failed(acceptance), ['ci'], '验收档不放行');
});

test('#121 Mivo 卡的 always_allowed 放行产品规则、设计台账、真浏览器用例', () => {
  const mivo = JSON.parse(readFileSync(join(CARDS_DIR, 'xindong__mivo-canvas-plugin.json'), 'utf8'));
  const dir = cardsDirWith({ ...mivo, repo: REPO });
  const files = ['src/sync/status.ts', 'docs/product-rules/canvas-bounds.md', 'cindyplugin/design-inventory.md', 'scripts/fixtures/canvas-browser/cases/sample-canvas.case.mjs'];
  const ci = [
    { name: 'lint + tsc + unit + logging', bucket: 'pass' },
    { name: 'Linux unit tests', bucket: 'pass' },
    { name: 'pr-handoff-gate', bucket: 'pass' },
  ];
  const res = checkPr({ ...setup({ files, ci }), ref: A, pr: 5, cardsDir: dir });
  assert.equal(res.ok, true, JSON.stringify(res.checks));
});

// #114 SC8：acceptance 档整合 verify-pr.mjs

function makeMiniGitRepo({ fixWorks = true, testDetectsBug = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-pr-verify-repo-'));
  const git = (args) => execFileSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  mkdirSync(join(dir, 'src/sync'), { recursive: true });
  mkdirSync(join(dir, 'tests/sync'), { recursive: true });
  writeFileSync(join(dir, 'src/sync/status.ts'), 'export const add = (a, b) => a - b;\n');
  writeFileSync(join(dir, 'tests/sync/status.test.ts'), 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);

  git(['checkout', '-b', 'feat']);
  writeFileSync(join(dir, 'src/sync/status.ts'), fixWorks ? 'export const add = (a, b) => a + b;\n' : 'export const add = (a, b) => a - b;\n');
  writeFileSync(
    join(dir, 'tests/sync/status.test.ts'),
    testDetectsBug
      ? 'import assert from "node:assert/strict";\nimport { add } from "../../src/sync/status.ts";\nassert.equal(add(2, 3), 5);\n'
      : 'import assert from "node:assert/strict";\nassert.equal(2 + 3, 5);\n',
  );
  git(['add', '.']);
  git(['commit', '-m', 'fix']);
  const headSha = git(['rev-parse', 'HEAD']);
  return { dir, baseSha, headSha, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('#114 SC8：无仓库卡写「无仓库卡，未检查」并通过；CI 或本机命令失败判 verify 不过；反证 not_red/error 和缺 repoDir 进 judgement', () => {
  // 1) 无仓库卡
  const noCard = checkPr({ ...setup(), ref: A, pr: 5 });
  assert.equal(noCard.ok, true);
  assert.deepEqual(noCard.checks.find((c) => c.name === 'verify'), { name: 'verify', ok: true, detail: '无仓库卡，未检查' });

  // 2) 没传本机仓库目录：CI 条目照查（失败就不过），本机条目与反证记 error 进 judgement
  const mixedCard = {
    ...CARD,
    verify: [
      { name: 'CI检查', command: 'npm test', ci_check: 'test' },
      { name: '本地脚本', command: 'node -e "process.exit(0)"' },
    ],
    targeted_test: 'node {files}',
  };
  const noRepoDirOk = checkPr({ ...setup({ ci: [{ name: 'test', bucket: 'pass' }] }), ref: A, pr: 5, cardsDir: cardsDirWith(mixedCard) });
  assert.equal(noRepoDirOk.ok, true, JSON.stringify(noRepoDirOk.checks));
  assert.ok(noRepoDirOk.judgement.some((j) => j.kind === 'verify_local' && j.status === 'error'));
  assert.ok(noRepoDirOk.judgement.some((j) => j.kind === 'counterexample' && j.status === 'error'));

  const ciMissing = checkPr({ ...setup({ ci: [{ name: 'other', bucket: 'pass' }] }), ref: A, pr: 5, cardsDir: cardsDirWith(mixedCard) });
  assert.deepEqual(failed(ciMissing), ['verify']);

  // 3) 传本机仓库目录：本机命令失败 → verify 不过；反证 not_red → verify 不过、反证进 judgement；反证 red_then_green → 全过无 judgement
  const repoGreen = makeMiniGitRepo({ fixWorks: true, testDetectsBug: true });
  const repoNotRed = makeMiniGitRepo({ fixWorks: true, testDetectsBug: false });
  try {
    const localFailCard = {
      ...CARD,
      verify: [{ name: '本地失败', command: 'node -e "process.exit(1)"' }],
      targeted_test: 'node {files}',
    };
    const sFail = setup({ pr: { head: { sha: repoGreen.headSha }, base: { ref: 'main', sha: repoGreen.baseSha } } });
    const failRes = checkPr({ ...sFail, ref: A, pr: 5, cardsDir: cardsDirWith(localFailCard), repoDir: repoGreen.dir });
    assert.deepEqual(failed(failRes), ['verify']);

    const localPassCard = {
      ...CARD,
      verify: [{ name: '本地通过', command: 'node -e "process.exit(0)"' }],
      targeted_test: 'node {files}',
    };
    const passRes = checkPr({ ...sFail, ref: A, pr: 5, cardsDir: cardsDirWith(localPassCard), repoDir: repoGreen.dir });
    assert.equal(passRes.ok, true, JSON.stringify(passRes.checks));
    assert.equal(passRes.verify.counterexample.status, 'red_then_green');
    assert.equal(passRes.judgement, undefined);

    const sNotRed = setup({ pr: { head: { sha: repoNotRed.headSha }, base: { ref: 'main', sha: repoNotRed.baseSha } } });
    const notRedRes = checkPr({ ...sNotRed, ref: A, pr: 5, cardsDir: cardsDirWith(localPassCard), repoDir: repoNotRed.dir });
    assert.deepEqual(failed(notRedRes), ['verify']);
    const original = parentFixture()[`api repos/${REPO}/issues/11`].body;
    for (const issuePatch of [{ title: '（回归）验证' }, { body: original.replace('SC1 ', 'SC1（回归） ') }]) {
      const marked = setup({ issuePatch, pr: { head: { sha: repoNotRed.headSha }, base: { ref: 'main', sha: repoNotRed.baseSha } } });
      const result = checkPr({ ...marked, ref: A, pr: 5, cardsDir: cardsDirWith(localPassCard), repoDir: repoNotRed.dir });
      assert.equal(result.ok, true, JSON.stringify(result.checks));
      assert.match(result.verify.detail, /回归豁免/);
    }
    assert.ok(notRedRes.judgement.some((j) => j.kind === 'counterexample' && j.status === 'not_red'));
  } finally {
    repoGreen.cleanup();
    repoNotRed.cleanup();
  }
});

const CHECK_PR_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '../scripts/check-pr.mjs');

function mergeFixture({ pr = {}, events = [] } = {}) {
  const fixture = parentFixture();
  fixture[`pr checks 5 --repo ${REPO} --json name,bucket`] = [{ name: 'unit', bucket: 'pass' }];
  fixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = [{ filename: 'guide.md' }];
  fixture[`api repos/${REPO}/pulls/5`] = { head: { sha: HEAD }, state: 'open', draft: false, merged: false, body: GOOD_BODY, ...pr };
  fixture[commentsKey(11)] = events.map((e, i) => ({
    id: 100 + i,
    user: { login: LOGIN },
    created_at: e.at ?? `2026-12-15T01:0${i}:00Z`,
    body: `批准执行事件\n\n<!-- approve-exec:event v1 ${JSON.stringify({ ref: A, pr: 5, head: HEAD, at: `2026-12-15T01:0${i}:00Z`, id: `evt${i}`, ...e })} -->`,
  }));
  return fixture;
}

function runCheckPrCli(fixture, extraArgs = []) {
  const dir = mkdtempSync(join(tmpdir(), 'check-pr-merge-cli-'));
  const file = join(dir, 'fixture.json');
  writeFileSync(file, JSON.stringify(fixture));
  try {
    const res = spawnSync(
      process.execPath,
      [CHECK_PR_SCRIPT, '--item', A, '--pr', '5', '--stage', 'merge', '--gh-fixture', file, ...extraArgs],
      { encoding: 'utf8' },
    );
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: res.stdout.trim() ? JSON.parse(res.stdout) : null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('#233 SC1：--stage merge 缺少审查或 e2e 通过记录时 exit 2 并写明缺哪一项；补记 prereview 后 exit 0', () => {
  // 1) 完全没有通过记录 → exit 2，明确列出缺「审查」和「e2e」
  const empty = runCheckPrCli(mergeFixture({ events: [{ type: 'verdict_pass', note: '' }] }));
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /^下一步：gh issue view 11 --repo acme\/app --comments$/m);
  assert.equal(empty.json.ok, false);
  assert.deepEqual(empty.json.missing, ['审查', 'e2e']);
  const emptyDetail = empty.json.checks.find((c) => c.name === 'review_e2e_record').detail;
  assert.match(emptyDetail, /缺「审查」和「e2e」/);

  // 2) 只写审查通过 → exit 2，明确写缺「e2e」
  const noE2e = runCheckPrCli(mergeFixture({
    events: [
      { type: 'verdict_pass', note: '' },
      { type: 'prereview', note: '审查：通过（worker-review-1）' },
    ],
  }));
  assert.equal(noE2e.status, 2);
  assert.deepEqual(noE2e.json.missing, ['e2e']);
  assert.match(noE2e.json.checks.find((c) => c.name === 'review_e2e_record').detail, /缺「e2e」/);

  // 3) 只写 e2e 通过 → exit 2，明确写缺「审查」
  const noReview = runCheckPrCli(mergeFixture({
    events: [
      { type: 'verdict_pass', note: '' },
      { type: 'prereview', note: 'e2e：通过（worker-e2e-1）' },
    ],
  }));
  assert.equal(noReview.status, 2);
  assert.deepEqual(noReview.json.missing, ['审查']);
  assert.match(noReview.json.checks.find((c) => c.name === 'review_e2e_record').detail, /缺「审查」/);

  // 4) 补记写明审查与 e2e 通过的 prereview → exit 0
  const ok = runCheckPrCli(mergeFixture({
    events: [
      { type: 'verdict_pass', note: '' },
      { type: 'prereview', note: '审查：通过（worker-review-1）；e2e：通过（worker-e2e-1）' },
    ],
  }));
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.missing, undefined);
  assert.equal(ok.json.checks.find((c) => c.name === 'review_e2e_record').ok, true);

  // 5) 直接由 verdict_pass 写明两项通过同样 exit 0
  const verdictOk = runCheckPrCli(mergeFixture({
    events: [{ type: 'verdict_pass', note: '审查：通过（r1）；e2e：通过（e1）' }],
  }));
  assert.equal(verdictOk.status, 0);
  assert.equal(verdictOk.json.ok, true);
});

test('#233 SC2：旧 head、含不通过/失败结论、分拆在两条事件、错误事件类型或 Draft PR 时 --stage merge 均 exit 2', () => {
  const oldHead = 'b'.repeat(40);
  // 1) 记录写在旧 head、当前 head 已变
  const stale = runCheckPrCli(mergeFixture({
    events: [{ type: 'prereview', head: oldHead, note: '审查：通过（r1）；e2e：通过（e1）' }],
  }));
  assert.equal(stale.status, 2);
  assert.match(stale.json.checks.find((c) => c.name === 'review_e2e_record').detail, /旧 head/);

  // 2) 备注写了「e2e：不通过」
  const e2eFail = runCheckPrCli(mergeFixture({
    events: [{ type: 'prereview', note: '审查：通过（r1）；e2e：不通过（e1）' }],
  }));
  assert.equal(e2eFail.status, 2);
  assert.deepEqual(e2eFail.json.missing, ['e2e']);
  assert.match(e2eFail.json.checks.find((c) => c.name === 'review_e2e_record').detail, /缺「e2e」/);

  // 3) 备注含其他失败词（非反证/反例）
  const genericFail = runCheckPrCli(mergeFixture({
    events: [{ type: 'prereview', note: '审查：通过（r1）；e2e：通过（e1）；回归失败' }],
  }));
  assert.equal(genericFail.status, 2);

  // 4) 反证/反例片段允许通过（与 accept.mjs 一致）
  const revertProof = runCheckPrCli(mergeFixture({
    events: [{ type: 'prereview', note: '审查：通过（r1）；e2e：通过（反证：撤掉修复就失败）' }],
  }));
  assert.equal(revertProof.status, 0);

  // 5) 审查与 e2e 分散在两条事件里（单条不齐）→ exit 2
  const split = runCheckPrCli(mergeFixture({
    events: [
      { type: 'verdict_pass', note: '审查：通过（r1）' },
      { type: 'prereview', note: 'e2e：通过（e1）' },
    ],
  }));
  assert.equal(split.status, 2);
  assert.match(split.json.checks.find((c) => c.name === 'review_e2e_record').detail, /分散在不同事件/);

  // 6) 非通过类事件（verdict_revise）或不同 PR 号 → exit 2
  const wrongType = runCheckPrCli(mergeFixture({
    events: [{ type: 'verdict_revise', note: '审查：通过；e2e：通过' }],
  }));
  assert.equal(wrongType.status, 2);

  const wrongPr = runCheckPrCli(mergeFixture({
    events: [{ type: 'prereview', pr: 99, note: '审查：通过；e2e：通过' }],
  }));
  assert.equal(wrongPr.status, 2);

  // 7) 仍是 Draft 的 PR → exit 2
  const stillDraft = runCheckPrCli(mergeFixture({
    pr: { draft: true },
    events: [{ type: 'prereview', note: '审查：通过；e2e：通过' }],
  }));
  assert.equal(stillDraft.status, 2);
  assert.deepEqual(failed(stillDraft.json), ['pr_not_draft']);
});

test('#393 SC7：合并 head 上成功的 PraiseWatch local-review 按档位标签直接判通过', () => {
  for (const [tier, label] of [['single', '审查:单审'], ['full', '审查:单审+e2e']]) {
    const run = { id: 99, name: 'local-review', app: { id: 5356740 }, head_sha: HEAD, status: 'completed', conclusion: 'success', external_id: `tier=${tier}`, html_url: `https://github.com/checks/${tier}` };
    const gh = (args) => {
      assert.equal(args[0], 'api');
      assert.equal(args[1], `repos/${REPO}/commits/${HEAD}/check-runs?per_page=100&page=1`);
      return { total_count: 1, check_runs: [run] };
    };
    const result = checkPassRecord([], { pr: 5, head: HEAD, repo: REPO, gh, pull: { labels: [{ name: label }] } });
    assert.equal(result.ok, true, result.detail);
    assert.match(result.detail, /local-review 检查/);
    assert.match(result.detail, new RegExp(tier));
  }
  const mismatch = { id: 99, name: 'local-review', app: { id: 5356740 }, head_sha: HEAD, status: 'completed', conclusion: 'success', external_id: 'tier=full' };
  const gh = () => ({ total_count: 1, check_runs: [mismatch] });
  assert.equal(checkPassRecord([], { pr: 5, head: HEAD, repo: REPO, gh, pull: { labels: [{ name: '审查:单审' }] } }).ok, false);

  const multiTier = { id: 100, name: 'local-review', app: { id: 5356740 }, head_sha: HEAD, status: 'completed', conclusion: 'success', external_id: 'tier=single' };
  const ghAtMerge = (args) => {
    if (args[1].includes('/check-runs?')) return { total_count: 1, check_runs: [multiTier] };
    return [
      { id: 1, event: 'labeled', label: { name: '审查:单审' }, created_at: '2026-12-20T09:00:00Z' },
      { id: 2, event: 'labeled', label: { name: '审查:单审+e2e' }, created_at: '2026-12-20T09:01:00Z' },
      { id: 3, event: 'merged', created_at: '2026-12-20T10:00:00Z' },
    ];
  };
  assert.equal(checkPassRecord([], { pr: 5, head: HEAD, repo: REPO, gh: ghAtMerge, atMerge: true, pull: { merged_at: '2026-12-20T10:00:00Z' } }).ok, false);
});

test('#393 SC7：普通标签不参与档位判断，双档位冲突拒绝，默认 full 无标签可通过', () => {
  const run = { id: 101, name: 'local-review', app: { id: 5356740 }, head_sha: HEAD, status: 'completed', conclusion: 'success', external_id: 'tier=full' };
  const gh = (args) => {
    if (args[1].includes('/check-runs?')) return { total_count: 1, check_runs: [run] };
    return [{ event: 'merged', created_at: '2026-12-20T10:00:00Z' }];
  };
  assert.equal(checkPassRecord([], { pr: 5, head: HEAD, repo: REPO, gh, pull: { labels: [{ name: 'bug' }] } }).ok, true);
  assert.equal(checkPassRecord([], { pr: 5, head: HEAD, repo: REPO, gh, pull: { labels: [{ name: '审查:单审' }, { name: '审查:单审+e2e' }] } }).ok, false);
  assert.equal(checkPassRecord([], { pr: 5, head: HEAD, repo: REPO, gh, atMerge: true, pull: { merged_at: '2026-12-20T10:00:00Z', labels: [] } }).ok, true);
});

test('#393 SC8：回归标记共用判据保留括号引用排除规则', () => {
  assert.equal(isRegressionIssue({ title: '问题修复（回归）' }), true);
  assert.equal(isRegressionIssue({ title: '说明「（回归）」不是标记' }), false);
  assert.equal(isRegressionIssue({ title: '普通任务', sc: [{ text: 'SC1 复现（回归）' }] }), true);
});

const MIVO_NEW = 'xindong/cindy-mivo-plugin';
const MIVO_OLD = 'xindong/mivo-canvas-plugin';

function repoMergeFixture(repo, {
  prNum = 5,
  issueNum = 11,
  pr = {},
  events = [],
  checkRuns = undefined,
} = {}) {
  const itemRef = `${repo}#${issueNum}`;
  const head = pr.head?.sha ?? HEAD;
  const fixture = {
    'api user': { login: LOGIN },
    [`pr checks ${prNum} --repo ${repo} --json name,bucket`]: [{ name: 'unit', bucket: 'pass' }],
    [`api repos/${repo}/pulls/${prNum}`]: {
      head: { sha: head },
      base: { ref: 'main' },
      state: 'open',
      draft: false,
      merged: false,
      labels: [],
      body: `任务 issue：${itemRef}`,
      ...pr,
    },
    [`api repos/${repo}/issues/${issueNum}`]: { body: '> 独立 issue' },
    [`api repos/${repo}/issues/${issueNum}/comments?per_page=100&page=1`]: events.map((e, i) => ({
      id: 200 + i,
      user: { login: LOGIN },
      created_at: e.at ?? `2026-12-15T02:0${i}:00Z`,
      body: `批准执行事件\n\n<!-- approve-exec:event v1 ${JSON.stringify({ ref: itemRef, pr: prNum, head, at: `2026-12-15T02:0${i}:00Z`, id: `mivo${i}`, ...e })} -->`,
    })),
  };
  if (checkRuns !== undefined) {
    fixture[`api repos/${repo}/commits/${head}/check-runs?per_page=100&page=1`] = checkRuns;
  }
  return { fixture, itemRef, prNum };
}

function runRepoMergeCli(repo, opts) {
  const { fixture, itemRef, prNum } = repoMergeFixture(repo, opts);
  const dir = mkdtempSync(join(tmpdir(), 'check-pr-mivo-merge-'));
  const file = join(dir, 'fixture.json');
  writeFileSync(file, JSON.stringify(fixture));
  try {
    const res = spawnSync(
      process.execPath,
      [CHECK_PR_SCRIPT, '--item', itemRef, '--pr', String(prNum), '--stage', 'merge', '--gh-fixture', file],
      { encoding: 'utf8' },
    );
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: res.stdout.trim() ? JSON.parse(res.stdout) : null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('#238 SC1/SC5：新 Mivo 仓 --stage merge 认审查机放行 + e2e，自动放行和未放行拦下，非 Mivo 与老仓不变', () => {
  const okCheckRuns = {
    total_count: 1,
    check_runs: [{
      id: 10,
      name: 'review-pr',
      head_sha: HEAD,
      status: 'completed',
      conclusion: 'success',
      output: { title: '审查通过(standard)' },
    }],
  };
  const mergeReadyLabels = [{ name: 'mivo-review:merge-ready' }];

  // 1a) 新 Mivo 仓：审查机放行 + 仅 e2e 通过记录（没有本地审查记录）→ exit 0（撤掉新判定时此用例必须失败，SC5）
  const machinePlusE2eOnly = runRepoMergeCli(MIVO_NEW, {
    pr: { labels: mergeReadyLabels },
    checkRuns: okCheckRuns,
    events: [
      { type: 'verdict_pass', note: '' },
      { type: 'prereview', note: 'e2e：通过（worker-e2e-1）' },
    ],
  });
  assert.equal(machinePlusE2eOnly.status, 0, machinePlusE2eOnly.stdout + machinePlusE2eOnly.stderr);
  assert.equal(machinePlusE2eOnly.json.ok, true);

  // 1b) 新 Mivo 仓：审查机放行 + 约定写法「审查：放行（审查机，...）；e2e：通过（...）」→ exit 0
  const canonicalNote = runRepoMergeCli(MIVO_NEW, {
    pr: { labels: mergeReadyLabels },
    checkRuns: okCheckRuns,
    events: [
      { type: 'prereview', note: '审查：放行（审查机，https://github.com/xindong/cindy-mivo-plugin/runs/10）；e2e：通过（worker-e2e-1）' },
    ],
  });
  assert.equal(canonicalNote.status, 0, canonicalNote.stdout + canonicalNote.stderr);
  assert.equal(canonicalNote.json.ok, true);

  // 1c) 新 Mivo 仓：审查机放行但缺 e2e → exit 2，missing=['e2e']
  const machineNoE2e = runRepoMergeCli(MIVO_NEW, {
    pr: { labels: mergeReadyLabels },
    checkRuns: okCheckRuns,
    events: [{ type: 'verdict_pass', note: '' }],
  });
  assert.equal(machineNoE2e.status, 2);
  assert.deepEqual(machineNoE2e.json.missing, ['e2e']);

  // 1d) 新 Mivo 仓：集成分支 PR 认 review-pr (integration)
  const integrationOk = runRepoMergeCli(MIVO_NEW, {
    pr: { base: { ref: 'integration/3d-beta' }, labels: mergeReadyLabels },
    checkRuns: {
      total_count: 1,
      check_runs: [{
        id: 11,
        name: 'review-pr (integration)',
        head_sha: HEAD,
        status: 'completed',
        conclusion: 'success',
        output: { title: '审查通过(heavy)' },
      }],
    },
    events: [{ type: 'prereview', note: 'e2e：通过（worker-e2e-2）' }],
  });
  assert.equal(integrationOk.status, 0, integrationOk.stdout + integrationOk.stderr);

  // 2a) 新 Mivo 仓：review-pr 标题含「自动放行」且无本地审查（仅 e2e 或只写审查：放行）→ exit 2，提示缺本地审查
  const autoPassRuns = {
    total_count: 1,
    check_runs: [{
      id: 12,
      name: 'review-pr',
      head_sha: HEAD,
      status: 'completed',
      conclusion: 'success',
      output: { title: '受保护路径:作者为维护者,自动放行' },
    }],
  };
  for (const note of ['e2e：通过（worker-e2e-1）', '审查：放行（审查机，https://example.com/12）；e2e：通过（worker-e2e-1）']) {
    const blocked = runRepoMergeCli(MIVO_NEW, {
      pr: { labels: mergeReadyLabels },
      checkRuns: autoPassRuns,
      events: [{ type: 'prereview', note }],
    });
    assert.equal(blocked.status, 2, note);
    assert.deepEqual(blocked.json.missing, ['审查']);
    const detail = blocked.json.checks.find((c) => c.name === 'review_e2e_record').detail;
    assert.match(detail, /自动放行/);
    assert.match(detail, /本地/);
  }

  // 2b) 新 Mivo 仓：review-pr 标题含「自动放行」，但补齐本地审查「审查：通过；e2e：通过」→ exit 0
  const autoPassWithLocal = runRepoMergeCli(MIVO_NEW, {
    pr: { labels: mergeReadyLabels },
    checkRuns: autoPassRuns,
    events: [{ type: 'prereview', note: '审查：通过（worker-review-1）；e2e：通过（worker-e2e-1）' }],
  });
  assert.equal(autoPassWithLocal.status, 0, autoPassWithLocal.stdout + autoPassWithLocal.stderr);

  // 3a) 新 Mivo 仓：审查机没放行（检查失败 / 缺少 mivo-review:merge-ready 标签 / 检查未完成 / 检查缺失）→ 拦下
  const failedReviewPr = runRepoMergeCli(MIVO_NEW, {
    pr: { labels: mergeReadyLabels },
    checkRuns: {
      total_count: 1,
      check_runs: [{ id: 13, name: 'review-pr', head_sha: HEAD, status: 'completed', conclusion: 'failure', output: { title: '有 P1 问题' } }],
    },
    events: [{ type: 'prereview', note: '审查：放行（审查机，https://example.com/13）；e2e：通过（w1）' }],
  });
  assert.equal(failedReviewPr.status, 2);
  assert.match(failedReviewPr.json.checks.find((c) => c.name === 'review_e2e_record').detail, /未通过/);

  const missingLabel = runRepoMergeCli(MIVO_NEW, {
    pr: { labels: [] },
    checkRuns: okCheckRuns,
    events: [{ type: 'prereview', note: '审查：放行（审查机，https://example.com/10）；e2e：通过（w1）' }],
  });
  assert.equal(missingLabel.status, 2);
  assert.match(missingLabel.json.checks.find((c) => c.name === 'review_e2e_record').detail, /mivo-review:merge-ready/);

  const pendingReviewPr = runRepoMergeCli(MIVO_NEW, {
    pr: { labels: mergeReadyLabels },
    checkRuns: {
      total_count: 1,
      check_runs: [{ id: 14, name: 'review-pr', head_sha: HEAD, status: 'in_progress', conclusion: null, output: { title: '' } }],
    },
    events: [{ type: 'prereview', note: 'e2e：通过（w1）' }],
  });
  assert.equal(pendingReviewPr.status, 2);

  // 3b) 新 Mivo 仓：加急 admin 合并例外（无审查机标签与检查，但有本地「审查：通过；e2e：通过」）→ exit 0
  const urgentAdminLocal = runRepoMergeCli(MIVO_NEW, {
    pr: { labels: [] },
    checkRuns: { total_count: 0, check_runs: [] },
    events: [{ type: 'prereview', note: '审查：通过（worker-review-1）；e2e：通过（worker-e2e-1）' }],
  });
  assert.equal(urgentAdminLocal.status, 0, urgentAdminLocal.stdout + urgentAdminLocal.stderr);

  // 3c) 新 Mivo 仓：读取 check-runs 失败时 fail-closed 拦下（无 checkRuns 夹具会抛错）
  const readError = runRepoMergeCli(MIVO_NEW, {
    pr: { labels: mergeReadyLabels },
    events: [{ type: 'prereview', note: 'e2e：通过（w1）' }],
  });
  assert.equal(readError.status, 2);

  // 4) 老 Mivo 仓与非 Mivo 仓：不认审查机放行，仅 e2e 记录仍 exit 2，且不读 check-runs
  for (const otherRepo of [MIVO_OLD, 'PraiseZhu/app']) {
    const onlyE2e = runRepoMergeCli(otherRepo, {
      pr: { labels: mergeReadyLabels },
      events: [{ type: 'prereview', note: 'e2e：通过（w1）' }],
    });
    assert.equal(onlyE2e.status, 2, otherRepo);
    assert.deepEqual(onlyE2e.json.missing, ['审查']);
    const withBoth = runRepoMergeCli(otherRepo, {
      pr: { labels: [] },
      events: [{ type: 'prereview', note: '审查：通过（w1）；e2e：通过（w2）' }],
    });
    assert.equal(withBoth.status, 0, otherRepo);
  }
});

test('#238 pass-record 单元边界：多条 review-pr 取最新、head_sha 不符忽略、不完整列表 fail-closed', () => {
  // 多条 review-pr：旧通过、新失败 → 未放行
  const newerFailed = evaluateReviewMachine({
    checkRuns: [
      { id: 1, name: 'review-pr', head_sha: HEAD, status: 'completed', conclusion: 'success', output: { title: '审查通过(standard)' } },
      { id: 2, name: 'review-pr', head_sha: HEAD, status: 'completed', conclusion: 'failure', output: { title: '发现 P1' } },
    ],
    labels: [{ name: 'mivo-review:merge-ready' }],
    head: HEAD,
  });
  assert.equal(newerFailed.approved, false);

  // 多条 review-pr：旧失败、新通过 → 放行
  const newerPassed = evaluateReviewMachine({
    checkRuns: [
      { id: 1, name: 'review-pr', head_sha: HEAD, status: 'completed', conclusion: 'failure', output: { title: '发现 P1' } },
      { id: 2, name: 'review-pr', head_sha: HEAD, status: 'completed', conclusion: 'success', output: { title: '审查通过(standard)' } },
    ],
    labels: [{ name: 'mivo-review:merge-ready' }],
    head: HEAD,
  });
  assert.equal(newerPassed.approved, true);

  // head_sha 不匹配忽略
  const wrongSha = evaluateReviewMachine({
    checkRuns: [
      { id: 2, name: 'review-pr', head_sha: 'b'.repeat(40), status: 'completed', conclusion: 'success', output: { title: '审查通过(standard)' } },
    ],
    labels: [{ name: 'mivo-review:merge-ready' }],
    head: HEAD,
  });
  assert.equal(wrongSha.approved, false);

  // total_count 与返回条数不符 → fail-closed
  const incompleteGh = () => ({ total_count: 5, check_runs: [{ id: 1, name: 'review-pr', status: 'completed', conclusion: 'success', output: { title: '审查通过(standard)' } }] });
  const incompleteRm = readNewMivoReviewMachine(incompleteGh, {
    repo: MIVO_NEW,
    pr: 5,
    head: HEAD,
    prData: { labels: [{ name: 'mivo-review:merge-ready' }], base: { ref: 'main' } },
  });
  assert.equal(incompleteRm.approved, false);

  // 新 Mivo 仓未传 reviewMachine 时 fail-closed（不能仅靠「审查：放行」绕过）
  const noRm = checkPassRecord(
    [{ type: 'prereview', pr: 5, head: HEAD, note: '审查：放行（审查机）；e2e：通过（w1）' }],
    { pr: 5, head: HEAD, repo: MIVO_NEW },
  );
  assert.equal(noRm.ok, false);

  // 新 Mivo 仓审查机放行但备注含未豁免失败词 → 拦下
  const failNote = checkPassRecord(
    [{ type: 'prereview', pr: 5, head: HEAD, note: '审查：放行（审查机）；e2e：通过（w1）；冒烟失败' }],
    { pr: 5, head: HEAD, repo: MIVO_NEW, reviewMachine: newerPassed },
  );
  assert.equal(failNote.ok, false);
});

test('#238 pass-record 合并时刻标签还原（atMerge）：合并后摘标签通过，无标签/合并前摘/合并后补标/读取失败与分页不全拦下', () => {
  const label = 'mivo-review:merge-ready';
  const okRun = { id: 1, name: 'review-pr', head_sha: HEAD, status: 'completed', conclusion: 'success', output: { title: '审查通过(standard)' } };
  const pullNoLabel = { merged_at: '2026-12-14T07:24:37Z', labels: [], base: { ref: 'main' } };

  // 1) 合并时带标签、合并后被 praisebuild[bot] 摘掉 → 放行
  const removedAfterMerge = evaluateLabelAtMerge([
    { id: 10, event: 'labeled', label: { name: label }, created_at: '2026-12-14T07:20:50Z' },
    { id: 11, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
    { id: 12, event: 'unlabeled', label: { name: label }, created_at: '2026-12-14T07:25:08Z' },
  ], label);
  assert.deepEqual(removedAfterMerge, { ok: true, hasLabel: true, error: null });

  // 2) 多次挂摘，合并前最后一次是挂标、合并后摘掉 → 放行
  const relabeledBeforeMerge = evaluateLabelAtMerge([
    { id: 1, event: 'labeled', label: { name: label }, created_at: '2026-12-14T06:00:00Z' },
    { id: 2, event: 'unlabeled', label: { name: label }, created_at: '2026-12-14T06:30:00Z' },
    { id: 3, event: 'labeled', label: { name: label }, created_at: '2026-12-14T07:20:50Z' },
    { id: 4, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
    { id: 5, event: 'unlabeled', label: { name: label }, created_at: '2026-12-14T07:25:08Z' },
  ], label);
  assert.deepEqual(relabeledBeforeMerge, { ok: true, hasLabel: true, error: null });

  // 3) 合并时无标签（从未挂标 / 合并前摘掉 / 合并后才补标）→ hasLabel=false
  assert.deepEqual(evaluateLabelAtMerge([
    { id: 1, event: 'labeled', label: { name: 'canvas' }, created_at: '2026-12-14T07:00:00Z' },
    { id: 2, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
  ], label), { ok: true, hasLabel: false, error: null });

  assert.deepEqual(evaluateLabelAtMerge([
    { id: 1, event: 'labeled', label: { name: label }, created_at: '2026-12-14T07:00:00Z' },
    { id: 2, event: 'unlabeled', label: { name: label }, created_at: '2026-12-14T07:10:00Z' },
    { id: 3, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
  ], label), { ok: true, hasLabel: false, error: null });

  assert.deepEqual(evaluateLabelAtMerge([
    { id: 1, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
    { id: 2, event: 'labeled', label: { name: label }, created_at: '2026-12-14T07:25:00Z' },
  ], label), { ok: true, hasLabel: false, error: null });

  // 4) 同秒事件按 id 区分先后
  assert.equal(evaluateLabelAtMerge([
    { id: 100, event: 'labeled', label: { name: label }, created_at: '2026-12-14T07:24:37Z' },
    { id: 101, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
    { id: 102, event: 'unlabeled', label: { name: label }, created_at: '2026-12-14T07:24:37Z' },
  ], label).hasLabel, true);
  assert.equal(evaluateLabelAtMerge([
    { id: 100, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
    { id: 101, event: 'labeled', label: { name: label }, created_at: '2026-12-14T07:24:37Z' },
  ], label).hasLabel, false);

  // 5) 缺 merged 事件 / 非法时间 / 非数组 → fail-closed
  assert.equal(evaluateLabelAtMerge([{ id: 1, event: 'labeled', label: { name: label }, created_at: '2026-12-14T07:20:50Z' }], label).ok, false);
  assert.equal(evaluateLabelAtMerge([{ id: 1, event: 'merged', created_at: 'bad-date' }], label).ok, false);
  assert.equal(evaluateLabelAtMerge(null, label).ok, false);

  // 6) readNewMivoReviewMachine(atMerge=true) 多页事件读取：第 1 页 100 条，第 2 页含 labeled/merged/unlabeled → 放行
  const filler = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1, event: 'labeled', label: { name: 'canvas' }, created_at: '2026-12-14T06:00:00Z',
  }));
  const pagedGh = ([cmd, path]) => {
    assert.equal(cmd, 'api');
    if (path === `repos/${MIVO_NEW}/commits/${HEAD}/check-runs?per_page=100&page=1`) {
      return { total_count: 1, check_runs: [okRun] };
    }
    if (path === `repos/${MIVO_NEW}/issues/197/events?per_page=100&page=1`) return filler;
    if (path === `repos/${MIVO_NEW}/issues/197/events?per_page=100&page=2`) {
      return [
        { id: 201, event: 'labeled', label: { name: label }, created_at: '2026-12-14T07:20:50Z' },
        { id: 202, event: 'merged', created_at: '2026-12-14T07:24:37Z' },
        { id: 203, event: 'unlabeled', label: { name: label }, created_at: '2026-12-14T07:25:08Z' },
      ];
    }
    throw new Error(`unexpected: ${path}`);
  };
  const pagedRm = readNewMivoReviewMachine(pagedGh, {
    repo: MIVO_NEW, pr: 197, head: HEAD, prData: pullNoLabel, atMerge: true,
  });
  assert.equal(pagedRm.approved, true);

  // 7) 分页不全（满页超上限）与读取报错 → fail-closed
  const truncatedRm = readNewMivoReviewMachine(pagedGh, {
    repo: MIVO_NEW, pr: 197, head: HEAD, prData: pullNoLabel, atMerge: true, maxEventPages: 1,
  });
  assert.equal(truncatedRm.approved, false);
  assert.match(truncatedRm.reason, /无法完整核对/);

  const errEventsGh = ([_cmd, path]) => {
    if (path.includes('/check-runs')) return { total_count: 1, check_runs: [okRun] };
    throw new Error('502 Bad Gateway');
  };
  const errRm = readNewMivoReviewMachine(errEventsGh, {
    repo: MIVO_NEW, pr: 197, head: HEAD, prData: pullNoLabel, atMerge: true,
  });
  assert.equal(errRm.approved, false);
  assert.match(errRm.reason, /读不到 PR #197 的事件列表/);

  // 8) 合并前默认模式（atMerge=false）不读 /events，仍按当前 pull.labels 判
  const preMergeGh = ([_cmd, path]) => {
    if (path.includes('/check-runs')) return { total_count: 1, check_runs: [okRun] };
    throw new Error(`pre-merge should not call: ${path}`);
  };
  assert.equal(readNewMivoReviewMachine(preMergeGh, {
    repo: MIVO_NEW, pr: 197, head: HEAD, prData: { labels: [{ name: label }], base: { ref: 'main' } },
  }).approved, true);
  assert.equal(readNewMivoReviewMachine(preMergeGh, {
    repo: MIVO_NEW, pr: 197, head: HEAD, prData: { labels: [], base: { ref: 'main' } },
  }).approved, false);
});

test('本人 ready 按 PR 提交检查规则目录、失效引用，其他作者和无关改动不拦截', t => {
  const repo = makeMiniGitRepo();
  const cardsDir = cardsDirWith({ ...CARD, product_rules: { dir: 'rules', check: 'rules/check.mjs' } });
  t.after(() => { repo.cleanup(); rmSync(cardsDir, { recursive: true, force: true }); });
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: repo.dir, encoding: 'utf8' }).trim();
  mkdirSync(join(repo.dir, 'rules'));
  writeFileSync(join(repo.dir, 'rules/index.md'), '- 验收：`gone.ts`');
  writeFileSync(join(repo.dir, 'rules/check.mjs'), 'console.log("引用不存在");process.exitCode=1');
  git('add', 'rules');
  git('commit', '-m', 'broken');
  const sha = git('rev-parse', 'HEAD');
  writeFileSync(join(repo.dir, 'rules/check.mjs'), '');
  const run = (login, file) => checkPr({
    ...setup({ pr: { head: { sha }, user: { login }, draft: false }, files: [file] }),
    stage: 'ready', repoDir: repo.dir, cardsDir, ref: A, pr: 5,
  });
  for (const file of ['rules/index.md', 'gone.ts']) {
    const result = run('praise-qa[bot]', file);
    assert.deepEqual(failed(result), ['product_rules']);
    assert.match(result.checks.find(c => !c.ok).detail, /引用不存在/);
  }
  const unrelated = run('PraiseZhu', 'outside.ts');
  assert.ok(unrelated.ok);
  assert.match(unrelated.checks.find(c => c.name === 'product_rules').detail, /跳过.*未命中/);
  for (const login of ['other', undefined]) assert.ok(!run(login, 'gone.ts').checks.some(c => c.name === 'product_rules'));
});

test('本人 ready 缺少目标仓检出时普通 PR 跳过，改规则目录仍阻断', t => {
  const cardsDir = cardsDirWith({ ...CARD, product_rules: { dir: 'rules', check: 'rules/check.mjs' } });
  t.after(() => rmSync(cardsDir, { recursive: true, force: true }));
  const run = (file, repoDir) => checkPr({
    ...setup({ pr: { user: { login: 'PraiseZhu' }, draft: false }, files: [file] }),
    stage: 'ready', cardsDir, ref: A, pr: 5, repoDir,
  });
  for (const dir of [undefined, join(cardsDir, 'absent')]) {
    const ordinary = run('outside.ts', dir);
    assert.ok(ordinary.ok, JSON.stringify(ordinary.checks));
    assert.match(ordinary.checks.find(c => c.name === 'product_rules').detail, /跳过.*缺少目标仓检出/);
    const direct = run('rules/index.md', dir);
    assert.deepEqual(failed(direct), ['product_rules']);
    assert.match(direct.checks.find(c => !c.ok).detail, /缺少目标仓检出/);
  }
});

test('#421: check-pr exceptions and failed checks give commands without corrupting stdout', () => {
  const invalid = runCheckPrCli({}, ['--stage', 'invalid']);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /^下一步：head -n 18 ~\/.claude\/skills\/approve-exec\/scripts\/check-pr\.mjs$/m);
  const refused = runCheckPrCli(mergeFixture({ events: [], pr: { draft: true, state: 'closed' } }));
  assert.equal(refused.status, 2);
  assert.deepEqual(failed(refused.json), ['pr_open', 'pr_not_draft', 'review_e2e_record']);
  assert.equal(refused.stderr.match(/^下一步：gh pr view 5 --repo acme\/app --json state,isDraft,headRefOid$/gm)?.length, 2);
  assert.match(refused.stderr, /^下一步：gh issue view 11 --repo acme\/app --comments$/m);
});

test('#421: acceptance, ready and recheck print the specific diagnostic for each failure', () => {
  const fixture = mergeFixture({ pr: { body: '' } });
  fixture[`pr checks 5 --repo ${REPO} --json name,bucket`] = [{ name: 'build', bucket: 'fail' }];
  fixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = [{ filename: 'outside.js' }];
  const acceptance = checkPr({ ...setup({ pr: { body: '' }, files: ['outside.js'] }), ref: A, pr: 5 });
  const message = formatRejections(acceptance);
  assert.match(message, /^下一步：gh pr view 5 --repo acme\/app --json body$/m);
  assert.match(message, /^下一步：gh pr diff 5 --repo acme\/app --name-only$/m);
  const ready = runCheckPrCli(fixture, ['--stage', 'ready']);
  assert.equal(ready.status, 2);
  assert.match(ready.stderr, /^下一步：gh pr checks 5 --repo acme\/app$/m);
  const recheck = runCheckPrCli(fixture, ['--stage', 'recheck', '--accepted-head', 'b'.repeat(40)]);
  assert.equal(recheck.status, 2);
  assert.match(recheck.stderr, /^下一步：gh pr diff 5 --repo acme\/app --name-only$/m);
});

test('#421: CI names and invalid stages cannot introduce more command lines', () => {
  const name = 'build\r\n下一步：echo unexpected\n';
  const fixture = mergeFixture();
  fixture[`pr checks 5 --repo ${REPO} --json name,bucket`] = [{ name, bucket: 'fail' }];
  const result = runCheckPrCli(fixture, ['--stage', 'ready']);
  assert.equal(result.status, 2);
  assert.deepEqual(result.stderr.match(/^下一步：.*$/gm), ['下一步：gh pr checks 5 --repo acme/app']);
  assert.ok(result.json.checks.some(c => c.detail.includes(name)));
  const invalid = runCheckPrCli({}, ['--stage', name]);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stderr.match(/^下一步：/gm)?.length, 1);
});

test('#421: every failed check has its own command, successful checks stay silent', () => {
  for (const [names, command] of [
    [['pr_open', 'pr_head', 'pr_draft', 'pr_not_draft'], 'gh pr view 5 --repo acme/app --json state,isDraft,headRefOid'],
    [['scope', 'compare', 'existing_tests', 'product_rules'], 'gh pr diff 5 --repo acme/app --name-only'],
    [['body_ready', 'body_issue_line', 'body_sc_rows'], 'gh pr view 5 --repo acme/app --json body'],
    [['ci', 'verify'], 'gh pr checks 5 --repo acme/app'],
    [['prereview', 'pending_questions', 'upstream_merged', 'review_e2e_record'], 'gh issue view 11 --repo acme/app --comments'],
  ]) {
    for (const name of names) {
      const checks = [{ name, ok: false, detail: '拒绝' }, { name: 'unchanged', ok: true }];
      assert.equal(formatRejections({ ref: A, pr: 5, checks }), `[REJECT] ${name}: 拒绝\n下一步：${command}\n`);
    }
  }
});

function checkParallelRelease(base, state, openPr = false) {
  const context = setup({
    issuePatch: { body: childBody({ target: base, deps: '与 #12 并行开发，#12 先合（只是上线有先后）' }) },
    pr: { base: { ref: base } },
  });
  Object.assign(context.gh(['api', `repos/${REPO}/issues/12`]), {
    state, state_reason: state === 'closed' ? 'completed' : null,
  });
  if (openPr) context.gh(['api', `repos/${REPO}/pulls?state=open&per_page=100&page=1`])
    .push({ number: 4, draft: true, body: `任务 issue：${REPO}#12` });
  return checkPr({ ...context, ref: A, pr: 5, stage: 'acceptance' });
}

test('#461 SC6 发布分支先合上游未合入时拒绝验收并列出上游', () => {
  for (const result of [checkParallelRelease('release/0.10', 'open'), checkParallelRelease('release/0.10', 'closed', true)]) {
    assert.deepEqual(failed(result), ['upstream_merged']);
    assert.match(result.checks.find(c => c.name === 'upstream_merged').detail, /acme\/app#12/);
  }
});

test('#461 SC6 发布分支先合上游合入后允许验收', () => {
  const result = checkParallelRelease('release/0.10', 'closed');
  assert.deepEqual(failed(result), []);
  assert.match(result.checks.find(c => c.name === 'upstream_merged').detail, /已合入/);
});

test('#461 SC6 main 的先合依赖不挡验收，也不宣称已合入', () => {
  const result = checkParallelRelease('main', 'open');
  assert.deepEqual(failed(result), []);
  assert.doesNotMatch(result.checks.find(c => c.name === 'upstream_merged').detail, /已合入/);
});

test('#476 ready 拒绝没有四类自查的代码，纯测试或文档免查，改名检查旧路径', () => {
  const fixture = mergeFixture();
  const entries = fixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`];
  const run = () => runCheckPrCli(fixture, ['--stage', 'ready']);
  entries.push({ filename: 'tests/suite.ts' });
  assert.equal(run().status, 0);
  entries[0].previous_filename = 'src/main.ts';
  const missing = run();
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /下一步：node .*event.mjs emit --type self_check/);
  fixture[commentsKey(11)].push(selfRecord());
  assert.equal(run().status, 0);
});

test('#476 只有合入目标分支且补丁未变的提交能沿用自查', () => {
  const old = 'b'.repeat(40), base = 'c'.repeat(40);
  const fixture = mergeFixture({ pr: { base: { sha: base } } });
  fixture[commentsKey(11)].push(selfRecord(A, old));
  fixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = [{ filename: 'index.ts' }];
  const parents = [{ sha: old }];
  fixture[`api repos/${REPO}/commits/${HEAD}`] = { parents };
  const run = () => runCheckPrCli(fixture, ['--stage', 'ready']).status;
  assert.equal(run(), 2);
  parents.push({ sha: base });
  const file = { filename: 'index.ts', status: 'modified', patch: '+ok', sha: HEAD };
  fixture[`api repos/${REPO}/compare/${base}...${old}`] = { files: [{ ...file }] };
  fixture[`api repos/${REPO}/compare/${base}...${HEAD}`] = { files: [file] };
  assert.equal(run(), 0);
  file.patch = '+changed';
  assert.equal(run(), 2);
});

test('#476 已有通过记录仍要在合并时拦下失败的 CI', () => {
  const fixture = mergeFixture({ events: [{ type: 'prereview', note: '审查：通过；e2e：通过' }] });
  fixture[`pr checks 5 --repo ${REPO} --json name,bucket`] = [{ name: 'unit', bucket: 'fail' }];
  assert.deepEqual(failed(runCheckPrCli(fixture).json), ['ci']);
});

test('#566 SC11 预开工缺复判阻止送验，补合新 PR 后原复判失效', () => {
  const ref = REPO + '#13';
  const fixture = parentFixture({ aState: 'closed', aReason: 'completed' });
  fixture[`api repos/${REPO}/pulls/5`] = {head:{sha:HEAD},state:'open',draft:true,body:GOOD_BODY.replaceAll(A,ref)};
  fixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = [{filename:'src/sync/offline.ts'}];
  const timeline = fixture[`api repos/${REPO}/issues/11/timeline?per_page=100&page=1`] = [];
  const merge = number => timeline.push({event:'cross-referenced',source:{issue:{number,repository_url:'https://api.github.com/repos/'+REPO,body:'任务 issue：'+A,pull_request:{merged_at:'2026-12-01T00:00:00Z'}}}});
  const record = data => fixture[commentsKey(13)].push({id:fixture[commentsKey(13)].length+2,user:{login:LOGIN},body:`<!-- approve-exec:event v1 ${JSON.stringify({ref,...data})} -->`});
  fixture[`api repos/${REPO}/pulls/7`] = { merged: true, merge_commit_sha: '1'.repeat(40) };
  fixture[`api repos/${REPO}/pulls/8`] = { merged: true, merge_commit_sha: '2'.repeat(40) };
  merge(7);
  record({type:'dispatch',session:'s13',note:'预开工'});
  const gh = checkedGh(fixture,13);
  const run = () => checkPr({gh,ref,pr:5,checks:()=>({status:0,stdout:'[{"name":"ci","bucket":"pass"}]'}),bodyCheck:()=>({ok:true})});
  const gate = () => run().checks.find(c=>c.name==='upstream_review');
  assert.equal(gate().ok,false);
  const head = gate().detail.match(/[a-f0-9]{40}/)[0];
  record({type:'upstream_review',head,note:'不用改'});
  assert.equal(gate().ok,true);
  const task = fixture[`api repos/${REPO}/issues/13`];
  task.body = childBody({ deps: '#11 先合（同文件）' });
  assert.equal(gate().ok,true);
  const upstream = fixture[`api repos/${REPO}/pulls/7`];
  upstream.merge_commit_sha = '3'.repeat(40);
  assert.equal(gate().ok,false);
  upstream.merge_commit_sha = '1'.repeat(40);
  record({type:'upstream_review',head,note:'要改：同步接口',downstream:HEAD,pr:5});
  assert.equal(gate().ok,false);
  const next = 'b'.repeat(40);
  fixture[`api repos/${REPO}/pulls/5`].head.sha = next;
  assert.equal(gate().ok,false);
  record({type:'prereview',head:next,pr:5,note:'1 轮，修了 0 条，留 0 条待核实'});
  assert.equal(gate().ok,true);
  record({type:'prereview',head:next,pr:5,note:'e2e 失败'});
  assert.equal(gate().ok,false);
  for (const [note, expected] of [['审查没通过，e2e 通过', false], ['e2e：success', true], ['e2e：passed', true],
    ['审查：通过；e2e：通过（反证：撤掉修复后失败）', true]]) {
    record({type:'prereview',head:next,pr:5,note});
    assert.equal(gate().ok, expected, note);
  }
  record({type:'prereview',head:next,pr:5,note:'审查通过，e2e 通过'});
  assert.equal(gate().ok,true);
  merge(8);
  assert.equal(gate().ok,false);
  const mergeCheck = checkPr({gh,ref,pr:5,stage:'merge',checks:()=>({status:0,stdout:'[]'})});
  assert.ok(failed(mergeCheck).includes('upstream_review'));
});

test('#583 撤回执行会话只解除归属，预开工 PR 仍要复判才能验收和合并', () => {
  const ref = REPO + '#13';
  const fixture = parentFixture({ aState: 'closed', aReason: 'completed' });
  fixture[`api repos/${REPO}/pulls/5`] = {head:{sha:HEAD},state:'open',draft:false,body:GOOD_BODY.replaceAll(A,ref)};
  fixture[`api repos/${REPO}/pulls/5/files?per_page=100&page=1`] = [{filename:'src/sync/offline.ts'}];
  const timeline = fixture[`api repos/${REPO}/issues/11/timeline?per_page=100&page=1`] = [];
  timeline.push({event:'cross-referenced',source:{issue:{number:7,repository_url:'https://api.github.com/repos/'+REPO,body:'任务 issue：'+A,pull_request:{merged_at:'2026-12-01T00:00:00Z'}}}});
  fixture[`api repos/${REPO}/pulls/7`] = { merged: true, merge_commit_sha: '1'.repeat(40) };
  const record = data => fixture[commentsKey(13)].push({id:fixture[commentsKey(13)].length+2,user:{login:LOGIN},body:`<!-- approve-exec:event v1 ${JSON.stringify({ref,...data})} -->`});
  record({type:'dispatch',session:'s13',note:'预开工'});
  record({type:'verdict_pass',pr:5,head:HEAD,note:'审查通过，e2e 通过'});
  const gh = checkedGh(fixture,13);
  const merge = () => checkPr({gh,ref,pr:5,stage:'merge',checks:()=>({status:0,stdout:'[{"name":"ci","bucket":"pass"}]'}),bodyCheck:()=>({ok:true})});
  const acceptance = () => checkPr({gh,ref,pr:5,checks:()=>({status:0,stdout:'[{"name":"ci","bucket":"pass"}]'}),bodyCheck:()=>({ok:true})});
  assert.deepEqual(failed(merge()), ['upstream_review']);
  assert.ok(failed(acceptance()).includes('upstream_review'));
  record({type:'withdraw',session:'s13',note:'原会话已删除'});
  assert.deepEqual(failed(merge()), ['upstream_review']);
  assert.ok(failed(acceptance()).includes('upstream_review'));
  const head = merge().checks.find(c => c.name === 'upstream_review').detail.match(/[a-f0-9]{40}/)?.[0]
    ?? acceptance().checks.find(c => c.name === 'upstream_review').detail.match(/[a-f0-9]{40}/)[0];
  record({type:'upstream_review',head,note:'不用改'});
  assert.deepEqual(failed(merge()), []);
});

test('#658 无主控的旧登记兼容 null，提供主控后仍须核实回执', async () => {
  const { claim } = await import('../scripts/batch.mjs');
  const register = lead => claim({ gh: ghFrom(parentFixture()), itemRef: A, session: 'legacy', title: '旧登记', lead });
  assert.equal(register(null).ok, true);
  assert.throws(() => register('lead'), /get_task_digest/);
});

test('#658 上游无合入 PR 时仅 completed 可登记复判，重新关单使旧结论失效', async () => {
  const { upstreamReview } = await import('../scripts/batch.mjs');
  const fixture = parentFixture({ aState: 'closed', aReason: 'completed' });
  const task = fixture[`api repos/${REPO}/issues/11`];
  fixture[`api repos/${REPO}/issues/11/timeline?per_page=100&page=1`] = [];
  const events = [{ type: 'dispatch', note: '预开工' }];
  const read = () => upstreamReview(ghFrom(fixture), [A], events);
  task.closed_at = '2026-12-01T00:00:00Z';
  const { head, ok } = read();
  assert.equal(ok, false);
  assert.match(head, /^[a-f0-9]{40}$/);
  events.push({ type: 'upstream_review', head, note: '不用改：接口未变化' });
  assert.equal(read().ok, true);
  task.closed_at = '2026-12-02T00:00:00Z';
  assert.notEqual(read().head, head);
  assert.equal(read().ok, false);
  task.closed_at = null;
  assert.equal(read().head, null);
  task.closed_at = '2026-12-01T00:00:00Z';
  task.state_reason = 'not_planned';
  assert.deepEqual(read(), { ok: false, head: null });
});

test('#745 初检与同 head 复核都不能跳过损坏的受信索引', t => {
  const old = process.env.APPROVE_EXEC_SPECIALTY;
  t.after(() => { if (old === undefined) delete process.env.APPROVE_EXEC_SPECIALTY; else process.env.APPROVE_EXEC_SPECIALTY = old; });
  process.env.APPROVE_EXEC_SPECIALTY = 'workspace';
  for (const stage of ['acceptance', 'recheck']) {
    const args = { ...setup(), ref: A, pr: 5, head: HEAD, stage, acceptedHead: HEAD };
    assert.equal(checkPr(args).ok, true);
    assert.deepEqual(failed(checkPr({ ...args, knowledgeFile: 'relative.json' })), ['knowledge']);
  }
});
