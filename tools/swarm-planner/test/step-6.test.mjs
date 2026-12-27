import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (!process.env.RUN_MJS_FAKE_HOME) {
  test('SC5 isolated replay', () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../../scripts/test/run.mjs', import.meta.url)), fileURLToPath(import.meta.url),
    ], { env, encoding: 'utf8', timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /skipped 0/);
    assert.match(result.stdout, /pass 15\b/);
  });
} else {
  await register();
}

async function register() {
  assert.equal(process.env.HOME, process.env.RUN_MJS_FAKE_HOME);
  assert.match(process.env.NODE_OPTIONS, /no-network\.mjs/);
  const { planDispatch } = await import('../../../skills/build-accept/scripts/dispatch.mjs');
  const root = 'demo/app#1';
  const identity = { repo: 'demo/app', projectKey: 'demo', owner: 'owner', target: 'pc', device: 'machine',
    path: '/demo/app', version: 'cap1', module: 'app', boundary: 'demo', recovery: 'restore', channel: 'internal' };
  const card = { ...identity, enabled: true, schemaVersion: 1, owners: ['owner'], modules: ['app'],
    interfaces: [], targets: ['pc','mobile'], checks: ['pc', 'mobile'], channels: ['internal'], protectedResources: ['private'] };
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
  const candidate = { ref: root, repo: identity.repo, title: '示例', priority: 'P1',
    createdAt: '2026-01-02', dependencies: [], scopes: scope.writes };
  const { analyze } = await import('../impact.mjs');
  const { assessDelivery, specialtyRegistry } = await import('../evidence.mjs');
  const versions = ['old','new'].map(version => ({ version, package: version, supported: version === 'new' }));
  const inventory = ['pc','mobile'].map(id => ({ id, paths: [id === 'pc' ? 'app' : 'phone','shared'],
    dependsOn: id === 'pc' ? [] : ['pc'], checks: [id], product: id, clients: versions, services: versions,
    enabled: true, device: id, channel: 'internal' }));
  const expected = { task: root, operationId: 'op1', operation: 'fix', version: 'v2', actor: 'executor',
    head: 'a'.repeat(40), artifact: 'frame', source: 'target', approval: 'approved', cleanupOwner: 'owner',
    since: Date.now() - 10000, maxAge: 60000 };
  function sample(line, detail, timing = {}) {
    const diff = { identity, catalog: [card], step: 'fix', inventory, compared: true,
      changes: [{ kind: 'M', path: 'app/schema' }], expected: { ...expected, ...timing, line } };
    const scope = analyze(diff, profile);
    assert.equal(scope.action, 'verify');
    const receipts = scope.matrix.map((row,i) => ({ ...scope.binding, ...row, physical: true, simulated: false,
      sc_id: 'SC6', method: 'physical', at: new Date().toISOString(), timedOut: false, outcome: 'passed',
      scope: { total: 1, executed: 1, passed: 1 }, record_ref: 'sample-' + i, restored: true,
      restoreRef: 'restore', cleaned: true, cleanupRef: 'clean', detail: typeof detail === 'function' ? detail(row) : detail }));
    const check = (patch = {}) => assessDelivery(scope, [{ ...receipts[0], ...patch }, ...receipts.slice(1)]);
    assert.equal(check().passed, true, line);
    return { diff, scope, receipts, check, change: patch => check({ detail: { ...receipts[0].detail, ...patch } }) };
  }
  const handoff = { owner: 'owner', approval: 'approved', artifact: 'frame', cleanupOwner: 'owner',
    privateShared: false, transferredRights: false, protectedIntact: true, inFlightPreserved: true };

  test('原看板入口按注册版本回读原件，撤回和失联停止，关闭回原路径', () => {
    const { scope, diff, receipts } = sample('handoff', handoff);
    const originals = new Map(structuredClone(receipts).map(r => [r.record_ref,r]));
    const run = patch => planDispatch({ candidates: [candidate], readPilot: () => ({
      decision: { ...decision, scope, specialty: 'v1' },
      liveFacts: { ...facts, scope, diff, receipts, specialty: 'v1',
        registry: specialtyRegistry(ref => originals.get(ref)), ...patch } }) });
    assert.equal(run().toDispatch.length, 1);
    let reads = 0;
    const pair = specialtyRegistry(() => { reads++; }).get('v1');
    const disabled = pair.analyze(diff, { enabled: false });
    for (const input of [undefined, receipts]) {
      assert.deepEqual(pair.assessDelivery(disabled, input), assessDelivery(disabled, input));
    }
    assert.equal(reads, 0);
    originals.delete('sample-0');
    assert.equal(run().queued[0].blockedBy[0].reason, 'evidence');
    assert.equal(run({ registry: new Map() }).toDispatch.length, 0);
    assert.deepEqual(run({ catalog: [] }), planDispatch({ candidates: [candidate] }));
  });
  test('SC2 单端开发、跨端互测与实际产物分开，缺比较不增写入', () => {
    const { diff, scope } = sample('handoff', handoff);
    assert.deepEqual(scope.writes, ['app/schema']);
    assert.deepEqual(scope.releaseCandidates, ['pc']);
    assert.deepEqual(scope.releases, []);
    assert.deepEqual(scope.affected, ['pc','mobile']);
    assert.equal(scope.matrix.length, 8);
    assert.equal(scope.matrix.filter(r => r.behavior === 'new').length, 2);
    const local = inventory.map(t => ({ ...t, dependsOn: [] }));
    const assess = changes => analyze({ ...diff, inventory: local, changes }, profile);
    assert.deepEqual(assess(diff.changes).checks, ['pc']);
    for (const changes of [undefined, [{ kind: 'M', path: 'shared/file' }], [{ kind: 'D', path: 'app/old' }],
      [{ kind: 'R', from: 'phone/old', path: 'app/new' }]]) {
      const result = assess(changes);
      assert.deepEqual(result.checks, ['pc','mobile']);
      assert.deepEqual(result.writes, []);
    }
    assert.equal(assess(undefined).action, 'hold');
    assert.equal(assess([{ kind: 'M', path: 'app/../private' }]).action, 'hold');
    assert.equal(analyze(diff, { enabled: false }).action, 'original');
  });
  test('SC2 共享源触发无依赖第三端和项目级检查，不增加写入', () => {
    const { diff } = sample('handoff', handoff);
    const targets = [...card.targets, 'web'];
    const checks = [...card.checks, 'web', 'integration'];
    const web = { ...inventory[0], id: 'web', paths: ['web'], checks: ['web'], device: 'web', product: 'web' };
    const result = analyze({ ...diff, inventory: [...inventory, web], catalog: [{ ...card, targets, checks }],
      changes: [...diff.changes, { kind: 'M', path: 'shared/file' }] }, profile);
    assert.equal(result.action, 'verify');
    assert.deepEqual(result.affected, targets);
    assert.deepEqual(result.checks, checks);
    assert.deepEqual(result.writes, ['app/schema']);
    assert.deepEqual(result.releaseCandidates, ['pc', 'mobile']);
  });
  test('SC1/SC2 已认领与无归属文件混合时整批暂停，不保留部分写入或发布候选', () => {
    const { diff } = sample('handoff', handoff);
    const unknown = { kind: 'M', path: 'other/file' };
    for (const changes of [[...diff.changes, unknown], [unknown, ...diff.changes]]) {
      const result = analyze({ ...diff, changes }, profile);
      assert.equal(result.action, 'hold');
      assert.deepEqual(result.writes, []);
      assert.deepEqual(result.releaseCandidates, []);
    }
  });
  const now = Date.parse('2026-01-02T12:00:00Z');
  for (const [limit, since, maxAge] of [['maxAge', now - 60000, 10000], ['since', now - 10000, 60000]]) {
    test('SC3 单独核对回执时间边界 ' + limit, t => {
      t.mock.timers.enable({ apis: ['Date'], now });
      const { check } = sample('handoff', handoff, { since, maxAge });
      const boundary = Math.max(since, now - maxAge);
      assert.equal(check({ at: new Date(boundary).toISOString() }).passed, true);
      const stale = check({ at: new Date(boundary - 1).toISOString() });
      assert.equal(stale.status, 'pending');
      assert.equal(stale.passed, false);
    });
  }
  test('SC3 逐项绑定，缺样、冲突、超时和失效均不代签', () => {
    const { check, scope, receipts } = sample('handoff', handoff);
    for (const key of ['actor','head','package','peer','peerPackage','channel','source','targetDevice','version',
      'operation','operationId','artifact','targetChannel','owner','task','projectKey','approval','cleanupOwner'])
      assert.equal(check({ [key]: 'other' }).passed, false, key);
    for (const patch of [{ simulated: true }, { physical: false }, { timedOut: true }, { enabled: false },
      { at: '2000-01-01T00:00:00Z' }, { scope: { total: 0, executed: 0 } }, { cleaned: false }, { restored: false }])
      assert.equal(check(patch).passed, false);
    assert.equal(check({ restored: false }).status, 'passed');
    assert.equal(check({ outcome: 'failed', scope: { total: 1, executed: 1, failed: 1 } }).status, 'failed');
    for (const rows of [[],receipts.slice(1),[receipts[1],...receipts.slice(1)]])
      assert.equal(assessDelivery(scope,rows).passed, false);
  });
  test('B26 订单与成果回查，不重发', () => {
    const { change } = sample('order', { request: 'op1', orders: 1, charged: true, authorized: 'approved',
      state: 'reusable', result: 'frame' });
    for (const state of ['consumed','unknown','absent']) {
      const r = change({ state });
      assert.equal(r.passed, false);
      assert.equal(r.items[0].retry, false);
      assert.equal(r.items[0].order, state);
    }
    assert.equal(change({ orders: 2 }).passed, false);
  });
  test('B27 仅当前画面人工确认有效', () => {
    const { change } = sample('visual', { confirmation: 'approved', frame: 'frame', revision: expected.head, userConfirmed: true });
    for (const patch of [{ frame: 'old' }, { userConfirmed: null }, { revision: 'old' }])
      assert.equal(change(patch).status, 'manual');
  });
  test('B28 独立验证者与初始来源分别核对', t => {
    t.mock.timers.enable({ apis: ['Date'], now });
    const sources = ['one','two'].map(origin => ({ origin, author: origin, claim: 'frame', at: new Date().toISOString(), confirmed: true }));
    const { change } = sample('research', { sources }, { since: now - 10000 });
    for (const index of [0, 1]) {
      const later = sources.with(index, { ...sources[index], at: new Date(now + 1).toISOString() });
      const result = change({ sources: later });
      assert.equal(result.status, 'pending');
      assert.equal(result.passed, false);
    }
    for (const patch of [{ origin: 'one' }, { author: 'one' }, { claim: 'other' }, { confirmed: false }]) {
      const result = change({ sources: [sources[0],{ ...sources[1], ...patch }] });
      assert.equal(result.passed, false);
      assert.equal(result.items[0].autoStart, false);
    }
  });
  test('B29 隔离副本升级、增写、回退后旧端重读', () => {
    const old = { data: ['base'] };
    const upgraded = structuredClone(old);
    upgraded.delta = ['extra'];
    const rollback = JSON.parse(JSON.stringify({ data: [...upgraded.data,...upgraded.delta] }));
    const { change } = sample('migration', { upgraded: true, oldReadable: true, deltaMigrated: true,
      before: 'base', delta: 'extra', rollback: 'frame', afterRollback: rollback.data });
    assert.equal(change({ afterRollback: old.data }).recovered, false);
    assert.equal(change({ oldReadable: false }).passed, false);
  });
  test('B30 按目标和业务周期区分补跑与下一轮', () => {
    const { change } = sample('schedule', r => ({ queueDrained: true, period: 'frame', target: r.target,
      effective: 1, nextPeriod: 'next', nextAllowed: true }));
    for (const patch of [{ effective: 2 }, { queueDrained: false }, { nextPeriod: 'frame' }, { nextAllowed: false }])
      assert.equal(change(patch).passed, false);
  });
  test('B31 渠道可用性逐项核对，旧组合只能保留旧操作', () => {
    const { change, scope, receipts } = sample('channel', r => ({ downloadable: true, installed: true,
      enabled: r.behavior === 'new', usable: true, behavior: r.behavior }));
    for (const behavior of ['legacy', 'new']) {
      const index = receipts.findIndex(r => r.behavior === behavior);
      assert.notEqual(index, -1);
      const row = receipts[index];
      const mismatch = { ...row, detail: { ...row.detail, enabled: !row.detail.enabled } };
      const result = assessDelivery(scope, receipts.with(index, mismatch));
      assert.equal(result.status, 'pending', behavior);
      assert.equal(result.passed, false, behavior);
    }
    for (const key of ['downloadable', 'installed']) {
      for (const value of [undefined, null, 'false', 0]) {
        assert.equal(change({ [key]: value }).status, 'pending');
      }
    }
    assert.equal(change({ downloadable: false, installed: null }).status, 'pending');
    assert.equal(change({ downloadable: false }).status, 'post-release');
    assert.equal(change({ installed: false }).status, 'post-release');
    assert.equal(change({ behavior: 'new' }).passed, false);
    assert.equal(change({ usable: false }).passed, false);
  });
  test('B32 一次性决定不跨项目或自动提升', () => {
    const { change } = sample('experience', { level: 'once', project: 'demo', source: 'target', until: 'exit', promoted: false });
    for (const patch of [{ project: 'other' }, { promoted: true }, { level: 'global' }, { until: '' }])
      assert.equal(change(patch).passed, false);
  });
  test('R08 专项单独交接，权利、私有资料和进行中的任务不跨线', () => {
    const { change, check } = sample('handoff', handoff);
    for (const key of Object.keys(handoff)) assert.equal(change({ [key]: null }).passed, false);
    assert.equal(check({ line: 'visual' }).passed, false);
  });
}
