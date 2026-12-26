import assert from 'node:assert/strict';
import test from 'node:test';
import { papers } from '../scripts/visual-judge.mjs';
import { acceptanceEvidence, apply, inspect, confirmManual, BUILD_LOGIN } from '../scripts/accept.mjs';
import { dispatchDrills, runAcceptPreflight, validateResultPrecheck } from '../scripts/accept-preflight.mjs';

const item = { id: 'SC1', text: '看画面', layer: 'cindy-mac' };
const revision = 'version';
const now = '2027-01-01T16:30:00Z';
const digest = (session_id, harness, model) => ({ ok: true, session_id, current_route: { harness, model } });

test('代看接入预检和验收，自己看、三层失败、失效答卷都不能放行', () => {
  const image = 'https://example.org/screen';
  const visual = {
    author: digest('writer', 'codex', 'gpt-test'), images: [image], points: ['角标'],
    judges: [digest('first', 'cc', 'claude-opus-5-5'), digest('second', 'pi', 'meta/muse-ember-1.1')],
  };
  const [paper] = papers({ ...visual, id: item.id, revision });
  for (const d of visual.judges) d.answer = { ticket: paper.ticket, checks: [{ image, readable: true, match: true }] };
  const row = { id: item.id, result: '通过', evidence: '逐项一致', compare: 'review', evidence_kind: 'visual', visual };
  const check = text => validateResultPrecheck({ revision, sc: [row], closeout_schema: 1,
    closeout: { residual_schedules: 0, prs: {} } }, { inspectData: { revision, sc: [{ ...item, text }] }, merged: [], whitelist: [] });
  assert.throws(() => acceptanceEvidence(item, row, revision, now), /待人工确认/);
  assert.match(check('看画面').problems.join(), /待人工确认/);
  assert.match(check('我自己看').problems.join(), /我自己看/);
  assert.throws(() => acceptanceEvidence(item, { ...row, compare: 'fail' }, revision, now), /三层/);
  assert.throws(() => acceptanceEvidence(item, row, 'changed', now), /没验/);
  assert.deepEqual(acceptanceEvidence({ ...item, text: '我自己看' }, { result: '人工手测' }), {});
  delete visual.judges[1].answer;
  assert.match(check('证据：自动').problems.join(), /没验/);
});

test('派单缺步骤报错，当天演练必须留观察方法，授权须有独立原件', () => {
  const body = '## 验收标准\n- [ ] SC1 要等真实使用。验证：unit。';
  assert.throws(() => dispatchDrills(body), /SC1.*演练步骤/);
  const steps = '发送样例；核对计数增加一次';
  const text = body + '演练步骤：' + steps;
  assert.deepEqual(dispatchDrills(text), [{ id: 'SC1', steps }]);
  const drill = { date: '2027-01-02', passed: true, steps, record: '计数增加一次', observe: '核对下一条，数量异常通知' };
  const entry = { action: 'local-gate', repo: 'example/project', target: 'example' };
  const request = { ...entry, evidence: { weakenTests: false, skipReview: false, failedCheck: false,
    overBudget: false, irreversibleDelete: false, forceMain: false, outsideMessage: false,
    falsePositive: true, issuePassed: true, bodyPassed: true, documented: true } };
  const sheet = { entries: [entry] };
  const root = 'example/project#10';
  const charter = { merge: { auto_request: false, bases: [] }, conflict: { same_file: 'serial' },
    prereview: 'feature', early_start: false, max_parallel: 1, manual_test: '自动',
    user_words: '验收', lead_session: 'a'.repeat(64) + '::demo', authorization: sheet };
  const gh = ([, path]) => {
    if (path.endsWith('/issues/10')) return { title: '[总] 验收', state: 'open', body: text.replace('## 验收标准', '## 整体验收') + '\n## 子 issue\n- [ ] example/project#11\n' };
    if (path.includes('/10/comments')) return [{ id: 1, user: { login: BUILD_LOGIN }, created_at: now,
      body: '<!-- approve-exec:charter v1 ' + JSON.stringify(charter) + ' -->' }];
    if (path.includes('/sub_issues')) return [{ number: 11, state: 'closed', body: '> 子 issue · 执行类型 逻辑', repository_url: 'https://api.github.com/repos/example/project' }];
    if (path.includes('/timeline') || path.includes('/comments')) return [];
    if (path.startsWith('search/issues')) return { total_count: 0, items: [] };
    throw new Error(path);
  };
  const revision = inspect(gh, root).revision;
  const check = (edit, sheet, context) => acceptanceEvidence({ ...item, text }, { result: '通过', drill: { ...drill, ...edit } }, revision, now, sheet, context);
  assert.equal(check().drill.observe, drill.observe);
  for (const edit of [{ date: '2027-01-01' }, { observe: '' }, { steps: '其他' }, { passed: false }, { record: '' }]) {
    assert.throws(() => check(edit), /当天/);
  }
  assert.throws(() => check({ request }), /授权单/);
  assert.throws(() => check({ request }, sheet), /授权单/);
  const at = Date.now();
  const context = { root, operator: 'executor', taskVersion: revision };
  const scope = { ...entry, revision: 'branch-v1', conditions: ['false-positive'] };
  const grant = { ...context, entries: [scope], from: at - 100, until: at + 60000 };
  const signed = { ...scope, ...context, requestedAt: at, ref: 'source' };
  const decision = { ...scope, ref: signed.ref, state: 'active' };
  const host = {
    lookup: () => 'absent',
    inspect: () => ({ ...context, ...scope, version: 'v1', inScope: true, gatesPassed: true,
      charter: { authorization: sheet }, evidence: request.evidence }),
    readOriginal: ref => ref === signed.ref && ({
      owner: 'owner',
      original: { kind: 'direct', origin: 'human-input', author: 'owner', root, ref, at: at - 200,
        grant, text: '批准执行例外 ' + JSON.stringify(grant) },
      current: { ...context, requestedAt: at, decisions: [decision] },
    }),
  };
  const bound = { root, authorizationHost: host };
  assert.match(check({ request: signed }, sheet, bound).drill.basis, /第1条/);
  const resultData = {
    revision, closeout_schema: 1, closeout: { residual_schedules: 0, prs: {} },
    sc: [{ id: item.id, result: '通过', evidence: '计数增加一次', drill: { ...drill, request: signed } }],
  };
  const run = (authorizationHost, input = resultData) => runAcceptPreflight({
    gh, issueRef: root, now, discoverRepos: false, authorizationHost,
    resultData: input,
  }).accept_check.result_validation;
  assert.match(run().problems.join(), /演练操作未获授权/);
  assert.match(run(undefined, { ...resultData, authorizationHost: host }).problems.join(), /演练操作未获授权/);
  const checked = run(host);
  assert.equal(checked.ok, true, checked.problems.join());
  const preflight = (authorizationHost, task = root) => validateResultPrecheck(resultData, {
    inspectData: { root: task, revision, sc: [{ ...item, text, layer: 'unit' }] },
    merged: [], whitelist: [], authorization: sheet, authorizationHost, now,
  });
  assert.match(preflight().problems.join(), /演练操作未获授权/);
  assert.match(preflight(host, 'example/project#11').problems.join(), /演练操作未获授权/);
  const ready = preflight(host);
  assert.equal(ready.ok, true, ready.problems.join());
  assert.throws(() => check({ request: signed, authorizationHost: host }, sheet), /授权单/);
  assert.throws(() => check({ request: signed }, sheet, { ...bound, root: 'example/project#11' }), /授权单/);
  assert.throws(() => check({ request: signed }, { ...sheet, revoked: true }, bound), /授权单/);
  for (const patch of [{ action: 'no-ci' }, { taskVersion: 'old' }, { target: 'other' }]) {
    assert.throws(() => check({ request: { ...signed, ...patch } }, sheet, bound), /授权单/);
  }
  decision.state = 'revoked';
  assert.match(run(host).problems.join(), /演练操作未获授权/);
  assert.match(preflight(host).problems.join(), /演练操作未获授权/);
  assert.throws(() => check({ request: { ...signed, evidence: request.evidence } }, sheet, bound), /授权单/);
});

test('派单只检查实际等待要求，不把否定、引用标记的规则说明当作演练', () => {
  const body = '## 验收标准\n- [ ] SC1 ';
  for (const text of ['不等真实使用', '不用等待真实使用', '无需等下一次真实使用', '不再等真实使用',
    '标了“要等真实使用”的验收项当天演练', '避免等待真实使用']) {
    assert.deepEqual(dispatchDrills(body + text + '。验证：unit'), []);
  }
  assert.throws(() => dispatchDrills(body + '「要等真实使用」。验证：unit'), /演练步骤/);
});

test('同单存在失败或待手测项时不交后台，手测确认关单后恢复观察', () => {
  const root = 'example/project#10';
  const issue = { title: '[总] 验收', state: 'open',
    body: '## 整体验收\n- [ ] SC1 要等真实使用。演练步骤：发送样例。验证：unit\n- [ ] SC2 另验。验证：cindy-mac\n## 子 issue\n- [ ] example/project#11\n' };
  const comments = [];
  const gh = ([, path]) => {
    if (path.endsWith('/issues/10')) return structuredClone(issue);
    if (path.includes('/10/comments')) return structuredClone(comments);
    if (path.includes('/sub_issues')) return [{ number: 11, state: 'closed', body: '> 子 issue · 执行类型 逻辑', repository_url: 'https://api.github.com/repos/example/project' }];
    if (path.startsWith('search/issues')) return { total_count: 0, items: [] };
    if (path.includes('/timeline') || path.includes('/comments')) return [];
    throw new Error(path);
  };
  const writer = () => (method, path, data) => {
    if (method === 'PATCH') return Object.assign(issue, data);
    const comment = { ...data, id: comments.length + 1, user: { login: BUILD_LOGIN } };
    comments.push(comment);
    return comment;
  };
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const submit = (result, extra = {}) => apply(gh, root, {
    revision: inspect(gh, root).revision, closeout_schema: 1, closeout: { residual_schedules: 0, prs: {} },
    sc: [{ id: 'SC1', result: '通过', evidence: '样例已送达',
      drill: { date, steps: '发送样例', record: '已送达', passed: true, observe: '核对下一条', ...extra } },
    { id: 'SC2', result, problem: '缺证据', evidence: '待验' }],
  }, writer);
  assert.throws(() => submit('不通过', { request: { action: 'local-gate', root, target: 'example' } }), /演练操作未获授权/);
  assert.equal(comments.length, 0);
  assert.equal(issue.state, 'open');
  assert.equal(submit('不通过').background_observations, undefined);
  assert.equal(submit('人工手测').background_observations, undefined);
  assert.deepEqual(confirmManual(gh, root, writer).background_observations, [{ id: 'SC1', observe: '核对下一条' }]);
});

test('自动化需求引用我自己看不拦截，手工层和视觉证据仍拦截', () => {
  const check = (layer, row) => acceptanceEvidence({ ...item, layer, text: '文案包含我自己看' }, { result: '通过', ...row }, revision, now);
  for (const layer of ['unit', 'static']) assert.deepEqual(check(layer), {});
  for (const row of [{ compare: 'review' }, { visual: {} }, { evidence_kind: 'visual' }])
    assert.throws(() => check('unit', row), /我自己看/);
  assert.throws(() => check('paid'), /我自己看/);
  assert.throws(() => check('browser-fixture'), /我自己看/);
  for (const layer of ['cindy-mac', 'paid', 'browser-fixture']) {
    const multi = { ...item, layer: 'unit', text: '我自己看。验证：unit、' + layer };
    assert.throws(() => acceptanceEvidence(multi, { result: '通过' }, revision, now), /我自己看/);
  }
});
