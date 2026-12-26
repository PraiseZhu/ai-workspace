import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyAuthorization } from '../scripts/lib/authorization.mjs';
import { authorizationFromBody, verifyCharterAuthorization } from '../scripts/charter.mjs';

function fixture(card = false) {
  const now = Date.now();
  const context = { root: 'example/app#20', operator: 'executor', taskVersion: 'v3' };
  const scope = { action: 'admin-merge', repo: 'example/app', target: 'example/app#6',
    revision: 'a'.repeat(40), conditions: ['sole-blocker', 'checks-passed'] };
  const request = { ...context, ...structuredClone(scope), ref: 'source-2', requestedAt: now - 100 };
  const entries = Array.from({ length: 6 }, (_, i) => ({ ...scope, target: 'example/app#' + (i + 1) }));
  const grant = { ...context, from: now - 500, until: now + 60000, entries };
  const original = { kind: 'direct', origin: 'human-input', author: 'owner', ref: request.ref,
    root: context.root, at: now - 600, grant, text: '批准执行例外 ' + JSON.stringify(grant) };
  if (card) Object.assign(original, { kind: 'answer', replyTo: 'question', selected: 0, text: '批准上述例外',
    question: { kind: 'confirmation', root: context.root, id: 'question', at: now - 700,
      text: '是否批准执行例外 ' + JSON.stringify(grant) + '？', options: ['批准上述例外', '拒绝'] } });
  const current = { ...context, requestedAt: request.requestedAt,
    decisions: entries.map(e => ({ ...structuredClone(e), state: 'active', ref: request.ref })) };
  const read = ref => ref === 'source-2' ? structuredClone({ owner: 'owner', original, current }) : null;
  return { request, original, current, read, check: () => verifyAuthorization(request, read) };
}

test('SC1 SC4 原件可复用，章程只能收窄，改两份副本也不能扩到第七项', () => {
  const { request, read } = fixture();
  const evidence = { weakenTests: false, skipReview: false, failedCheck: false, overBudget: false,
    irreversibleDelete: false, forceMain: false, outsideMessage: false, stoppedService: true,
    onlyBlocker: true, othersPassed: true };
  const check = (target, source, admin = true) => {
    const sheet = { entries: [{ action: request.action, repo: request.repo, target }], admin };
    const authorization = authorizationFromBody('## 授权单\n' + JSON.stringify(sheet));
    return verifyCharterAuthorization({ authorization, user_words: '批准' }, { ...request, target, evidence }, source);
  };
  assert.equal(check(request.target).status, 'pending');
  for (let i = 0; i < 2; i++)
    assert.deepEqual(check(request.target, read), { status: 'allow', entry: 6, reason: 'explicit-grant' });
  assert.equal(check(request.target, read, false).status, 'deny');
  assert.equal(check('example/app#7', read).reason, 'scope-mismatch');
  evidence.failedCheck = true;
  assert.equal(check(request.target, read).reason, 'charter-or-gate');
});

test('SC2 绑定对象、条件、执行者与时点，当前状态逐项撤回、替代、冲突', () => {
  for (const edit of [{ root: 'example/app#21' }, { operator: 'another' }, { action: 'change-ci' },
    { repo: 'other/app' }, { target: '*' }, { target: 'example/app#7' }, { revision: 'b'.repeat(40) },
    { taskVersion: 'v2' }, { conditions: ['sole-blocker'] }, { requestedAt: 1 }]) {
    const f = fixture();
    Object.assign(f.request, edit);
    assert.equal(f.check().status, 'deny', JSON.stringify(edit));
  }
  const f = fixture();
  const d = f.current.decisions.at(-1);
  f.current.decisions[0].state = 'revoked';
  assert.equal(f.check().status, 'allow');
  for (const edit of [{ state: 'revoked' }, { state: 'active', ref: 'new' }, { ref: 'source-2', revision: 'new' }]) {
    Object.assign(d, edit);
    assert.equal(f.check().reason, 'inactive');
  }
  f.current.decisions.push({ ...d });
  assert.equal(f.check().reason, 'conflict');
  f.current.decisions = [];
  assert.equal(f.check().status, 'pending');
});

test('SC2 不倒算补签，不复用过期或尚未生效的原件', () => {
  for (const key of ['at', 'until', 'from']) {
    const { original, request, check } = fixture();
    if (key === 'at') original.at = request.requestedAt + 1;
    else original.grant[key] = request.requestedAt + (key === 'until' ? -1 : 1);
    original.text = '批准执行例外 ' + JSON.stringify(original.grant);
    assert.equal(check().reason, 'outside-window');
  }
});

test('SC3 回读本人确认卡的问题和选项，拒绝缺失、换题、换序与非本人来源', () => {
  assert.equal(fixture(true).check().status, 'allow');
  const missing = fixture(true);
  delete missing.original.question;
  assert.equal(missing.check().status, 'pending');
  for (const edit of [{ replyTo: 'other' }, { selected: 1 }, { text: '同意方案' }]) {
    const f = fixture(true);
    Object.assign(f.original, edit);
    assert.equal(f.check().status, 'deny');
  }
  for (const edit of [{ text: '全速推进？' }, { options: ['拒绝', '批准上述例外'] }, { root: 'other/app#1' }]) {
    const f = fixture(true);
    Object.assign(f.original.question, edit);
    assert.equal(f.check().status, 'deny');
  }
  for (const edit of [{ author: 'other' }, { ref: 'fake' }, { text: '验收通过' }, { text: '全速推进' },
    ...['quote', 'forward', 'bot', 'timer', 'tool', 'memory', 'commit', 'prompt'].map(origin => ({ origin }))]) {
    const f = fixture();
    Object.assign(f.original, edit);
    assert.equal(f.check().status, 'deny');
  }
});

test('SC3 请求内副本和标志无效，失联或异常只输出固定脱敏原因', () => {
  const { request, read } = fixture();
  const copy = read(request.ref);
  for (const reader of [undefined, copy, () => null, () => { throw Error('private'); }, () => ({})]) {
    const result = verifyAuthorization({ ...request, trusted: true, snapshot: copy }, reader);
    assert.equal(result.status, 'pending');
    assert.equal(result.entry, null);
    assert.doesNotMatch(JSON.stringify(result), /private|example|owner/);
  }
});

test('确认卡按实际回复和约定起点中较晚者生效，禁止倒签', () => {
  const f = fixture(true);
  f.original.grant.from = f.original.question.at;
  f.original.question.text = '是否批准执行例外 ' + JSON.stringify(f.original.grant) + '？';
  assert.equal(f.check().status, 'allow');
  f.current.requestedAt = f.request.requestedAt = f.original.at - 1;
  assert.equal(f.check().reason, 'outside-window');
});

test('同一 PR 的异形大小写撤销仍与原授权冲突', () => {
  const f = fixture();
  const active = f.current.decisions.at(-1);
  f.current.decisions.push({ ...active, repo: 'Example/App', target: 'EXAMPLE/app#6', state: 'revoked' });
  assert.equal(f.check().reason, 'conflict');
});

test('改 CI 支持精确的隐藏目录路径，拒绝路径别名并区分文件名大小写', () => {
  const f = fixture();
  const evidence = { weakenTests: false, skipReview: false, failedCheck: false, overBudget: false,
    irreversibleDelete: false, forceMain: false, outsideMessage: false, personal: true,
    requiredPreserved: true, before: 1, after: 1 };
  const check = target => {
    const entry = { repo: 'example/app', action: 'change-ci', target };
    Object.assign(f.request, entry);
    Object.assign(f.original.grant.entries[5], entry);
    Object.assign(f.current.decisions[5], entry);
    f.original.text = '批准执行例外 ' + JSON.stringify(f.original.grant);
    return verifyCharterAuthorization({ authorization: { entries: [entry], changeCI: true } },
      { ...f.request, evidence }, f.read);
  };
  const file = '.github/workflows/check.yml';
  assert.equal(check(file).status, 'allow');
  f.current.decisions[5].target = file.toUpperCase();
  assert.equal(f.check().status, 'pending');
  for (const alias of ['.github/../check.yml', 'a/../b', './a', 'a//b', '/a'])
    assert.equal(check(alias).status, 'deny');
});
