import test from 'node:test';
import assert from 'node:assert/strict';
import { checkException, submitException } from '../scripts/gates/authorization.mjs';
import { buildRequest } from '../skills/pr-merge/scripts/build-request.mjs';
import { toBuild } from '../skills/approve-exec/scripts/to-build.mjs';

function fixture(action = 'admin-merge', repo = 'example/demo') {
  const now = Date.now();
  const head = 'a'.repeat(40);
  const context = { root: repo + '#10', operator: 'owner-agent', taskVersion: 'v1' };
  const scope = { root: context.root, task: repo + '#20', base: 'main', head };
  const entry = { repo, action, target: action === 'local-gate' ? 'release/demo' : repo + '#6',
    revision: head, conditions: ['reviewed'] };
  const entries = Array.from({ length: 6 }, (_, i) => i === 5 ? entry : { ...entry, target: repo + '#' + (i + 1) });
  const grant = { ...context, entries, from: now - 500, until: now + 60000 };
  const req = { ...context, ...entry, scope, ref: 'ref1', requestedAt: now - 100 };
  const original = { kind: 'direct', author: 'owner', ref: req.ref, root: req.root, origin: 'human-input',
    at: now - 600, grant, text: '批准执行例外 ' + JSON.stringify(grant) };
  const current = { ...context, requestedAt: req.requestedAt,
    decisions: entries.map(e => ({ ...e, state: 'active', ref: req.ref })) };
  const state = { ...context, ...entry, ...scope, open: true, draft: false, version: 'v1',
    inScope: true, gatesPassed: true, reviewHead: head, testHead: head,
    charter: { authorization: { admin: true, entries: [{ repo, action, target: entry.target }] } },
    evidence: { weakenTests: false, skipReview: false, failedCheck: false, overBudget: false,
      irreversibleDelete: false, forceMain: false, outsideMessage: false, stoppedService: true,
      onlyBlocker: true, othersPassed: true, noCI: true, fullTests: true, independentReview: true,
      e2e: true, falsePositive: true, issuePassed: true, bodyPassed: true, documented: true } };
  const receipts = new Map();
  const host = {
    lookup: key => receipts.get(key) ?? 'absent',
    inspect: () => state,
    readOriginal: () => ({ owner: 'owner', original, current }),
    submitOnce({ key, version }) {
      if (version !== state.version || receipts.has(key)) return 'stale';
      receipts.set(key, 'confirmed');
      return 'confirmed';
    },
  };
  const build = (patch = {}, adapter = host) => buildRequest({ session_id: 'test', authorization_text: '验收',
    prs: [{ repo, number: 6, scope, exception: { ...req, head } }] }, { authorizationHost: adapter,
    gh: () => JSON.stringify({ login: 'PraiseZhu', state: 'open', merged: false, head, base: scope.base,
      body: '任务 issue：' + scope.task, draft: false, ...patch }) });
  return { req, host, state, original, current, receipts, build };
}

test('限定例外仅放行当前 PR，停用检查还有其他阻塞则拒绝', () => {
  for (const action of ['admin-merge', 'no-ci']) {
    const { build, host, req, state, receipts } = fixture(action);
    assert.match(build().direct[0].basis, /第6条/);
    assert.equal(receipts.size, 0);
    assert.equal(build({}, null).direct.length, 0);
    assert.equal(build({ base: 'other' }).direct.length, 0);
    assert.equal(build({ head: 'b'.repeat(40) }).direct.length, 0);
    assert.equal(submitException(req, host).status, 'confirmed');
    assert.equal(submitException(req, { ...host }).reason, 'reconcile-first');
    assert.equal(receipts.size, 1);
    receipts.clear();
    state.evidence.onlyBlocker = state.evidence.fullTests = false;
    assert.equal(build().direct.length, 0);
    assert.equal(submitException({ ...req, evidence: { onlyBlocker: true } }, host).status, 'deny');
    assert.equal(receipts.size, 0);
  }
});

test('自填章程、换对象、验收委托、撤回、失联、旧审测和未知状态都不提交', () => {
  for (const change of [
    ({ state, req, current }) => {
      state.target = req.target = state.charter.authorization.entries[0].target = 'example/demo#7';
      current.decisions.push({ ...current.decisions[5], target: req.target });
    },
    ({ original }) => { original.text = '只委托验收'; },
    ({ current }) => { current.decisions[5].state = 'revoked'; },
    ({ host }) => { host.readOriginal = () => { throw Error('offline'); }; },
    ({ host }) => { host.lookup = () => undefined; },
    ({ state }) => { state.testHead = 'b'.repeat(40); },
    ({ state }) => { state.taskVersion = 'v0'; },
    ({ state }) => { state.inScope = false; },
    ({ state }) => { state.gatesPassed = false; },
    ({ state }) => { state.task = 'example/demo#7'; },
    ({ host, state }) => { const submit = host.submitOnce; host.submitOnce = args => {
      state.version = 'changed'; return submit(args);
    }; },
  ]) {
    const f = fixture();
    change(f);
    assert.notEqual(submitException(f.req, f.host).status, 'confirmed');
    assert.equal(f.receipts.size, 0);
  }
});

test('跨机竞争与丢失回执：接管不重发，改用其他合并例外也不能重复提交', () => {
  const { host, req, receipts } = fixture();
  const second = { ...host };
  const submit = host.submitOnce;
  host.submitOnce = args => {
    assert.equal(submit(args), 'confirmed');
    assert.equal(submitException(req, second).reason, 'reconcile-first');
    throw Error('timeout');
  };
  assert.equal(submitException(req, host).reason, 'reconcile-first');
  assert.equal(checkException({ ...req, action: 'no-ci', operator: 'new' }, second).reason, 'reconcile-first');
  assert.equal(receipts.size, 1);
});

test('本地门禁例外有独立原件才能免去请示，输入内的读取器无效', () => {
  const { host, req, current } = fixture('local-gate');
  const input = { kind: 'need-user', reason: 'skip-gate', ref: req.root, request: req, topic: req.target };
  assert.match(toBuild(input, host).basis, /第6条/);
  assert.throws(() => toBuild({ ...input, authorizationHost: host }), /三问/);
  current.decisions[5].state = 'revoked';
  assert.throws(() => toBuild(input, host), /三问/);
});

test('同一 PR 切换仓名大小写和合并例外后仍须先对账', () => {
  const first = fixture('admin-merge', 'Example/Demo');
  first.host.submitOnce = ({ key }) => {
    first.receipts.set(key, 'unknown');
    throw Error('timeout');
  };
  assert.equal(submitException(first.req, first.host).reason, 'reconcile-first');
  assert.equal(first.receipts.size, 1);
  for (const action of ['admin-merge', 'no-ci']) {
    const next = fixture(action);
    next.host.lookup = first.host.lookup;
    assert.equal(submitException(next.req, next.host).reason, 'reconcile-first');
    assert.equal(next.receipts.size, 0);
  }
});
