import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (!process.env.RUN_MJS_FAKE_HOME) {
  test('SC6 isolated replay', () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../../scripts/test/run.mjs', import.meta.url)), fileURLToPath(import.meta.url),
    ], { env, encoding: 'utf8', timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /skipped 0/);
    assert.match(result.stdout, /pass 14\b/);
  });
} else {
  await register();
}

async function register() {
  assert.equal(process.env.HOME, process.env.RUN_MJS_FAKE_HOME);
  assert.match(process.env.NODE_OPTIONS, /no-network\.mjs/);
  const { preflight, reconcileDelivery } = await import('../adapter.mjs');
  const { resolveProject, selectSpecialty } = await import('../project.mjs');
  const { planDispatch } = await import('../../../skills/build-accept/scripts/dispatch.mjs');
  const root = 'demo/app#1';
  const identity = { repo: 'demo/app', projectKey: 'demo', owner: 'owner', target: 'pc', device: 'machine',
    path: '/demo/app', version: 'cap1', module: 'app', boundary: 'demo', recovery: 'restore', channel: 'internal' };
  const card = { ...identity, enabled: true, schemaVersion: 1, owners: ['owner'], modules: ['app'],
    interfaces: [], targets: ['pc'], checks: ['pc', 'mobile'], channels: ['internal'], protectedResources: ['private'] };
  const input = { version: 1, requestId: 'chat', projectKey: 'demo', intent: '执行', outputs: ['engineering'],
    restrictions: [], facts: {}, sourceRefs: ['fixture'] };
  const state = { ...input, revision: 1, target: 'pc', targetVersion: 'v2', operation: 'fix', unique: true,
    current: true, owner: null, claimChecked: true, receipt: 'unsent', allowed: input.outputs };
  const operationKey = JSON.stringify(['demo', 'pc', 'v2', 'fix']);
  const stage = { operationKey, repo: identity.repo, branch: 'topic', pr: null, device: identity.device,
    route: 'praise-write-logic', projectKey: 'demo', projectPath: identity.path, role: 'direct', count: 1,
    output: 'engineering', title: '修复解析', dispatchedAt: '2026-01-02T00:00:00Z', message: '修复解析' };
  const scope = { writes: ['app/schema'], checks: ['pc', 'mobile'], releases: [] };
  const profile = { enabled: true, stages: [{ id: 'fix', role: 'engineering', writes: scope.writes,
    resources: ['desktop', 'generator'], dependsOn: [], deviceNeeds: [] }] };
  const team = { id: 'one', available: true, roles: ['engineering'], devices: [],
    author: { model: 'alpha', harness: 'codex' }, reviewer: { model: 'beta', harness: 'agy' },
    tester: { model: 'gamma', harness: 'pi' } };
  const passed = ['B', 'L', 'R'].flatMap((letter, i) =>
    Array.from({ length: [14, 16, 4][i] }, (_, n) => letter + String(n + 1).padStart(2, '0')));
  const isolatedEvidence = { version: 'rule1', source: 'fixture', passed };
  const decision = { rollout: 'pilot', teamSnapshot: team, root, item: root, identity, operationId: 'op1', operationKey, policyVersion: 'rule1',
    actor: 'author', team: 'one', step: 'fix', stage, attempt: 'first', scope, profile };
  const facts = { context: { phase: 'board', root, item: root }, input, snapshots: [state], identity, catalog: [card],
    binding: { approved: stage, attempt: 'first', owner: null, claimFree: true, observation: null,
      project: { ...identity, exists: true, verified: true, registered: true, hidden: false } },
    record: { root, item: root, operationKey, operationId: 'op1', current: true, owner: null, result: 'free',
      writer: null, transfer: null, parent: root, depth: 0, repairOwner: null, started: false, attempt: 'first' },
    actor: 'author', policyVersion: 'rule1', stage, scope, profile, authorized: true, rollout: 'pilot', isolatedEvidence,
    capacity: { teams: [team] } };
  const check = (patch = {}, expected = 'hold') => {
    const result = preflight(decision, { ...facts, ...patch });
    assert.equal(result.action, expected, JSON.stringify(result));
    return result;
  };
  const record = patch => ({ record: { ...facts.record, ...patch } });
  const candidate = { ref: root, repo: identity.repo, title: '示例', priority: 'P1',
    createdAt: '2026-01-02', dependencies: [], scopes: scope.writes };
  test('B15 保留原成果，新增范围另判', () => {
    const owner = { ...stage, current: true, session: 'old', project_path: identity.path };
    const existing = { snapshots: [{ ...state, owner: 'old' }], ...record({ owner: 'old', writer: 'old' }),
      binding: { ...facts.binding, owner, claimFree: false } };
    assert.equal(check(existing, 'reuse').owner, 'old');
    const plan = planDispatch({ candidates: [candidate],
      readPilot: () => ({ decision, liveFacts: { ...facts, ...existing } }) });
    assert.equal(plan.toDispatch.length, 0);
    assert.equal(plan.queued[0].blockedBy[0].pilot.owner, 'old');
    check({ scope: { ...scope, releases: ['store'] } });
    assert.equal(check({ ...existing, catalog: [] }, 'reuse').owner, 'old');
  });
  test('B16 询问与撤回不派，后续按当前授权', () => {
    for (const intent of ['为什么没跑', '暂停', '撤回']) check({ input: { ...input, intent }, snapshots: [{ ...state, intent }] });
    const request = { title: '修复解析丨0102', message: stage.message, device: stage.device,
      working_dir: '/repo', project_path: identity.path, model_group: stage.route, use_worktree: false };
    const direct = { ...stage, workingDir: '/repo', useWorktree: false };
    const attempt = path => preflight({ ...decision, stage: direct }, { ...facts, stage: direct,
      binding: { ...facts.binding, approved: direct },
      context: { ...facts.context, phase: 'session-request', request: { ...request, working_dir: path } } });
    assert.equal(attempt('/repo').action, 'allow');
    assert.equal(attempt('/other').action, 'hold');
    check({ authorized: false });
    check({}, 'allow');
  });
  test('B17 预留独立审测，席位恢复再检查', () => {
    const capacity = structuredClone(facts.capacity);
    capacity.teams[0].reviewer = capacity.teams[0].author;
    const blocked = preflight({ ...decision, teamSnapshot: capacity.teams[0] }, { ...facts, capacity });
    assert.deepEqual(blocked, { action: 'hold', reason: 'replan' });
    check({}, 'allow');
  });
  test('B18 同根重试按原编号去重，递归与未知结果暂停', () => {
    for (const patch of [{ depth: 2 }, { repairOwner: 'old' }, { result: 'unknown' }, { operationId: 'op2' },
      { root: 'demo/app#2' }, { started: true }]) check(record(patch));
    const plan = planDispatch({ candidates: [candidate, candidate], readPilot: () => ({ decision, liveFacts: facts }) });
    assert.deepEqual(plan.toDispatch.map(d => d.pilot.operationId), ['op1']);
    assert.equal(plan.queued.length, 1);
  });
  test('B19 共享前台排队，隔离环境顺序无关', () => {
    for (const busy of [['desktop', 'other'], ['other', 'desktop']]) {
      check({ capacity: { ...facts.capacity, busy } });
      check({ capacity: { ...facts.capacity, busy: ['other'] } }, 'allow');
    }
  });
  test('B20 共用生成源互斥且绑定定义版本', () => {
    check({ capacity: { ...facts.capacity, busy: ['generator'] } });
    check({ snapshots: [{ ...state, targetVersion: 'v3' }] });
    assert.equal(check({}, 'allow').version, 'v2');
  });
  test('B21 保全、释放、隔离旧写入后才接力', () => {
    const transfer = { preserved: true, released: true, fenced: true, to: identity.device, version: 'v2' };
    for (const k of ['preserved', 'released', 'fenced']) check(record({ transfer: { ...transfer, [k]: false } }));
    check(record({ writer: 'old', transfer }));
    check(record({ transfer }), 'allow');
  });
  test('B22 旧版本、撤权、停用和在途复核', () => {
    check({ policyVersion: 'rule2' });
    check({ snapshots: [state, { ...state, revision: 2, allowed: [] }] });
    const disabled = { profile: { enabled: false } };
    check(disabled, 'original');
    check({ ...disabled, catalog: [card, card] }, 'original');
    check({ ...disabled, catalog: [{ ...card, checks: [] }] }, 'original');
    check({ ...disabled, ...record({ started: true }) });
    check({ ...disabled, snapshots: [{ ...state, receipt: 'unknown' }] });
  });
  test('B23 复制的配置不继承权限或旧目的地', () => {
    for (const k of ['owner', 'boundary', 'channel', 'device', 'path', 'version', 'recovery'])
      assert.equal(resolveProject({ ...identity, [k]: 'other' }, [card]).action, 'hold');
    assert.equal(resolveProject(identity, [{ ...card, paid: true }]).paid, undefined);
    check({ catalog: [card, card] });
  });
  test('B24 实际写入扩大或漏验证均重判', () => {
    check({ scope: { ...scope, writes: ['app'] } });
    check({ scope: { ...scope, checks: ['pc'] } });
    check({ catalog: [{ ...card, protectedResources: ['app'] }] });
  });
  test('B25 原渠道逐级对账，交付不代表清场', () => {
    const target = { operationId: 'op1', recipient: 'owner', version: 'v2', channel: 'internal' };
    const created = { run: target.operationId, lead: 'captain', complete: true, items: [], prs: [] };
    const observed = { ...created, source: 'fixture', checkedAt: '2026-01-02T12:00:00Z',
      delivery: 'accepted', remoteKnown: true, orphanWorkers: 0, temporaryRemaining: 0 };
    const inventory = { created, observed, protectedRefs: [] };
    for (const [state, complete] of Object.entries({ produced: false, delivered: false, confirmed: true, read: true })) {
      const receipt = { ...target, state };
      assert.deepEqual(reconcileDelivery(target, receipt), { delivery: state, complete: false, closeout: null });
      const result = reconcileDelivery(target, receipt, inventory);
      assert.equal(result.closeout.complete, true);
      assert.equal(result.delivery, state);
      assert.equal(result.complete, complete, state);
      const pending = { ...inventory, observed: { ...observed, temporaryRemaining: 1 } };
      assert.equal(reconcileDelivery(target, receipt, pending).complete, false);
      for (const k of Object.keys(target)) {
        const mismatch = reconcileDelivery(target, { ...receipt, [k]: 'wrong' }, inventory);
        assert.equal(mismatch.delivery, 'unknown', k);
        assert.equal(mismatch.complete, false, k);
      }
    }
    assert.equal(reconcileDelivery(target, target, {}).complete, false);
  });
  test('R05 无卡退回、能力不明暂停', () => {
    check({ catalog: [], profile: { enabled: false } }, 'original');
    for (const catalog of [undefined, [], [{ ...card, projectKey: 'other' }]]) {
      check({ catalog }, 'original');
      assert.deepEqual(planDispatch({ candidates: [candidate],
        readPilot: () => ({ decision, liveFacts: { ...facts, catalog } }) }), planDispatch({ candidates: [candidate] }));
      check({ catalog, ...record({ started: true }) });
    }
    check({ catalog: [{ ...card, checks: [] }] });
    for (const k of Object.keys(card)) {
      const copy = { ...card };
      delete copy[k];
      if (!['owner', 'module', 'target', 'channel'].includes(k)) assert.equal(resolveProject(identity, [copy]).action, 'hold', k);
    }
  });
  test('R06 写入、验证和发布各自核对', () => {
    const result = check({}, 'allow');
    assert.deepEqual(result.scope, { writes: ['app/schema'], checks: ['pc', 'mobile'], releases: [] });
    assert.equal(result.actor, 'author');
    // Keep the approved and current scopes identical so only the release guard can reject.
    const publishing = { ...scope, releases: ['store'] };
    for (const profile of [facts.profile, { enabled: false }]) {
      assert.deepEqual(preflight({ ...decision, scope: publishing }, { ...facts, scope: publishing, profile }),
        { action: 'hold', reason: 'scope' });
    }
    const expand = { ...decision, rollout: 'expand' };
    const all = [...passed, ...Array.from({ length: 11 }, (_, i) => 'B' + (i + 15)), 'R05', 'R06', 'R07'];
    const expanded = ids => preflight(expand, { ...facts, rollout: 'expand',
      isolatedEvidence: { ...isolatedEvidence, passed: ids } }).action;
    assert.equal(expanded(all), 'allow');
    for (const missing of all) assert.equal(expanded(all.filter(id => id !== missing)), 'hold');
    check({ isolatedEvidence: false });
    check({ isolatedEvidence: { ...isolatedEvidence, passed: passed.slice(1) } });
  });
  test('R07 专项缺失或仅模拟证据不放行', () => {
    const pair = { version: 'v1', analyze: () => scope, assessDelivery: (_, receipts) => ({ passed: receipts[0]?.accepted }) };
    const registry = new Map([['v1', pair]]);
    assert.equal(selectSpecialty(registry, 'v2'), null);
    const d = { ...decision, specialty: 'v1' };
    const receipt = { physical: true, simulated: false, version: 'v2', operationId: 'op1',
      channel: 'internal', device: identity.device, source: 'fixture', accepted: true };
    const evaluate = (receipts, entries = registry) =>
      preflight(d, { ...facts, specialty: 'v1', registry: entries, receipts }).action;
    assert.equal(evaluate([receipt]), 'allow');
    assert.equal(evaluate([receipt], new Map()), 'hold');
    assert.equal(evaluate([]), 'hold');
    for (const patch of [{ physical: false }, { simulated: true }, { accepted: false },
      { version: 'old' }, { device: 'other' }, { channel: 'external' }])
      assert.equal(evaluate([{ ...receipt, ...patch }]), 'hold');
    check({}, 'allow');
  });
}
