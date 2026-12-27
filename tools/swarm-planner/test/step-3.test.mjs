import test from 'node:test';
import assert from 'node:assert/strict';
import { assessCloseout } from '../closeout.mjs';

const proof = { source: 'fixture', checkedAt: '2026-01-02T12:00:00Z' };
const identity = { run: 'sample-v1', lead: 'captain', complete: true };
const branch = { repoRoot: '/fixture/repo', branch: 'topic', head: 'a'.repeat(40) };
function fixture() {
  const created = { ...identity, items: [], prs: [] };
  const observed = { ...identity, ...proof, items: [], prs: [], orphanWorkers: 0,
    temporaryRemaining: 0, remoteKnown: true, delivery: 'accepted' };
  const protect = [];
  function add(kind, fields, facts) {
    const item = { ref: kind, device: 'target', owner: 'operator', kind, ...fields };
    created.items.push(item);
    const read = { ...item, ...proof, run: identity.run, online: true, authorized: true, revoked: false, ...facts };
    if (read.before) Object.assign(read.before, { ref: item.ref, run: identity.run, owner: item.owner, device: item.device });
    observed.items.push(read);
    return read;
  }
  function pr(ref = 'change') {
    created.prs.push(ref);
    const steps = Object.fromEntries(['deploy', 'first_run', 'schedules_deleted', 'worktree_cleaned', 'archived']
      .map(k => [k, { target: ref, status: 'done', source: proof.source, checked_at: proof.checkedAt }]));
    const row = { ...proof, ...branch, ref, run: identity.run, state: 'MERGED', steps };
    observed.prs.push(row);
    return row;
  }
  function session(kind = 'session', extra = {}) {
    return add(kind, { markerRequired: true, prs: [...created.prs], ...extra }, {
      status: 'archived', before: {
        status: 'active', origin: 'dispatch', queuedMessages: 0, pinned_at: null, running: false,
        active_turn_pid: null, primary: false, shared: false, scheduleBound: false, botLinked: false,
        userTakenOver: false, pendingInteraction: false, pendingUserTurn: false, lastTurnErrored: false,
        workerBusy: false, worktreeDirty: false, last_activity_at: Date.parse(proof.checkedAt) - 3600000,
        prs: [...created.prs], received: true, messages: [{ role: 'assistant', content: '完成\n【已收尾】' }],
      },
    });
  }
  function tree(kind = 'worktree', extra = {}) {
    const fields = { ...branch, manager: 'self', snapshot: 'clean-v1', pr: created.prs[0] ?? null,
      ...(kind === 'worktree' && { worktreePath: '/fixture/tree', writeScope: 'source',
        purpose: 'write', creation: 'new' }), ...extra };
    return add(kind, fields, { status: 'absent', before: { ...fields, authorized: true,
      defaultBranch: 'main', upstreamDefaultBranch: 'main', locked: false, keep: false,
      occupied: false, isPrimary: false, protected: false, orcaLedgerActive: false, dirty: false,
      untracked: false, activeSession: false, referenced: false, isolated: true, uniqueWriter: true,
      rework: false, onDefault: true, sessionArchived: true, remoteHead: branch.head, remoteRepo: branch.repoRoot } });
  }
  const assess = () => assessCloseout(created, observed, protect);
  const pass = () => assert.equal(assess().complete, true, JSON.stringify(assess()));
  const pending = () => {
    const result = assess();
    assert.equal(result.complete, false);
    assert.equal(result.clean, false);
    assert.ok(result.items.some(r => r.status === 'pending') || result.gaps.length);
  };
  return { created, observed, protect, add, pr, session, tree, assess, pass, pending };
}

test('L07 普通派单要求末行标记且已接报，追问覆盖旧结论', () => {
  const f = fixture();
  const b = f.session().before;
  f.pass();
  const last = b.messages[0];
  for (const content of ['> 【已收尾】', '~~~\n【已收尾】', '    【已收尾】', '【已收尾】\n继续', '完成']) {
    last.content = content;
    f.pending();
  }
  last.content = '【已收尾】\n';
  b.messages.push({ role: 'user', content: '继续' });
  f.pending();
  b.messages.pop();
  b.received = false;
  f.pending();
  b.received = true;
  f.created.items[0].markerRequired = false;
  f.pending();
});

test('L08 长期保护归所属方，临时阻塞和未知状态逐项待核', () => {
  const f = fixture();
  const read = f.session();
  const b = read.before;
  read.status = 'active';
  function expect(status, reason, owner) {
    const { items: [row], clean } = f.assess();
    assert.equal(row.status, status);
    assert.match(row.reason, reason);
    assert.equal(row.owner, owner);
    assert.equal(clean, status === 'retained');
  }
  for (const [key, value, reason, owner] of [
    ['origin', 'user', /用户自开/, '用户'],
    ['userTakenOver', true, /用户接管/, '用户'],
    ['primary', true, /主会话/, '用户'],
    ['shared', true, /共享/, '共享会话所有者'],
    ['pinned_at', 1, /用户置顶/, '用户'],
    ['scheduleBound', true, /定时绑定/, '绑定所有者'],
    ['running', true, /运行中/],
    ['queuedMessages', 1, /排队/],
    ['pendingInteraction', true, /审批/],
    ['pendingUserTurn', true, /用户回合/],
    ['status', 'unknown', /状态未知/],
    ['lastTurnErrored', true, /上一回合报错/],
    ['worktreeDirty', true, /未提交/],
  ]) {
    const old = b[key];
    b[key] = value;
    expect(owner ? 'retained' : 'pending', reason, owner ?? 'operator');
    delete b[key];
    expect('pending', /未知/, 'operator');
    b[key] = old;
  }
  read.status = 'archived';
  f.pass();
  f.protect.push('session');
  expect('pending', /已归档/, 'operator');
  read.status = 'active';
  expect('retained', /保护清单/, '保护项所有者');
  b.running = true;
  expect('pending', /运行中/, 'operator');
  b.running = false;
  read.online = false;
  expect('pending', /回读/, 'operator');
});

test('L09 逐张核对终态和五步，关闭未合并只满足归档', () => {
  const f = fixture();
  f.pr();
  const second = f.pr('another');
  f.session().before.messages = [];
  f.pass();
  for (const state of ['OPEN', null]) {
    second.state = state;
    f.pending();
  }
  second.state = 'CLOSED';
  f.pass();
  f.tree('localBranch', { pr: second.ref });
  f.pending();
  second.state = 'MERGED';
  f.pass();
  delete second.steps.archived;
  f.pending();
  f.observed.prs.pop();
  f.pending();
});

test('L10 所属主控核对远端成员和团队，离线未回不能结案', () => {
  const f = fixture();
  const team = f.add('team', { lead: identity.lead }, { endedBy: identity.lead, workers: ['worker'], status: 'ended' });
  const worker = f.session('worker', { team: 'team', lead: identity.lead });
  Object.assign(worker.before, { workerArchived: true, reviewedBy: identity.lead, messages: [] });
  f.pass();
  const teamStatus = () => f.assess().items.find(row => row.ref === team.ref).status;
  assert.equal(teamStatus(), 'cleared');
  worker.status = 'active';
  assert.equal(teamStatus(), 'pending');
  f.pending();
  worker.online = false;
  worker.status = 'archived';
  assert.equal(teamStatus(), 'pending');
  f.pending();
  worker.online = true;
  team.endedBy = 'other';
  f.pending();
  team.endedBy = identity.lead;
  f.observed.orphanWorkers = 1;
  f.pending();
  assert.equal(f.assess().delivered, true);
});

test('L11 只核销本轮绑定，保留暂停和共用任务', () => {
  const f = fixture();
  f.pr();
  f.session();
  const task = f.add('automation', { scope: 'temporary', session: 'session', pr: 'change' }, { status: 'absent' });
  for (const scope of ['shared', 'user', 'other']) {
    f.add('automation', { ref: scope, scope }, { status: 'unchanged', bindingVerified: true });
    f.protect.push(scope);
  }
  f.pass();
  assert.equal(f.assess().items.filter(r => r.status === 'retained').length, 3);
  for (const binding of f.observed.items.filter(x => f.protect.includes(x.ref))) {
    const row = () => f.assess().items.find(x => x.ref === binding.ref);
    assert.equal(row().owner, '绑定所有者');
    binding.bindingVerified = false;
    assert.equal(row().status, 'pending');
    delete binding.bindingVerified;
    assert.equal(row().status, 'pending');
    binding.bindingVerified = true;
    assert.equal(row().status, 'retained');
  }
  for (const key of ['session', 'device', 'pr', 'scope']) {
    const old = task[key];
    task[key] = 'other';
    f.pending();
    task[key] = old;
  }
  f.observed.temporaryRemaining = 1;
  f.pending();
});

test('L12 只读无需建树，写入隔离，返工复用且不可争写', () => {
  const f = fixture();
  f.pass();
  const b = f.tree().before;
  f.pass();
  b.rework = true;
  f.pending();
  f.created.items[0].creation = 'reuse';
  f.pass();
  b.isolated = false;
  f.pending();
  b.isolated = true;
  f.tree('worktree', { ref: 'second', worktreePath: '/fixture/second' });
  f.pending();
  const review = fixture();
  review.tree('worktree', { purpose: 'read' });
  review.pending();
});

test('L13 锁、占用、托管和目标仓恢复证明', () => {
  const f = fixture();
  const tree = f.tree('worktree', { manager: 'cindy' });
  f.pending();
  tree.reclaimedBy = 'cindy';
  f.pass();
  const b = tree.before;
  for (const key of ['occupied', 'activeSession', 'dirty', 'untracked', 'referenced', 'isPrimary']) {
    b[key] = true;
    f.pending();
    b[key] = false;
  }
  b.onDefault = false;
  b.backup = { ...proof, ...branch, snapshot: b.snapshot, restored: false };
  f.pending();
  b.backup.restored = true;
  f.pass();
  b.backup.repoRoot = '/fixture/other';
  f.pending();
});

test('L14 操作前复查和三种执行端回读，远端须同仓已合', () => {
  const f = fixture();
  const p = f.pr();
  const tree = f.tree();
  f.tree('localBranch');
  const remote = f.tree('remoteBranch');
  f.pass();
  for (const [row, keys] of [[tree.before, ['head', 'repoRoot', 'branch', 'snapshot', 'worktreePath']],
    [remote.before, ['remoteHead', 'remoteRepo']], [p, ['head', 'branch', 'repoRoot']]]) {
    for (const key of keys) {
      const old = row[key];
      row[key] = 'changed';
      f.pending();
      row[key] = old;
    }
  }
  for (const read of f.observed.items) {
    read.status = 'present';
    f.pending();
    read.status = 'absent';
  }
  remote.before.authorized = false;
  f.pending();
});

test('L15 缺清单、错轮、重复、远端未知和未交付分别判定', () => {
  const f = fixture();
  assert.equal(assessCloseout().complete, false);
  const read = f.session();
  f.pass();
  const [row] = f.assess().items;
  assert.deepEqual([row.source, row.checkedAt, row.owner, row.status], ['fixture', proof.checkedAt, 'operator', 'cleared']);
  f.observed.delivery = 'waiting';
  assert.equal(f.assess().clean, true);
  assert.equal(f.assess().complete, false);
  f.observed.delivery = 'accepted';
  f.observed.remoteKnown = false;
  f.pending();
  f.observed.remoteKnown = true;
  read.revoked = true;
  f.pending();
  read.revoked = false;
  read.before.owner = 'another';
  f.pending();
  read.before.owner = read.owner;
  read.run = 'previous';
  f.pending();
  read.run = identity.run;
  f.observed.items.push(read);
  f.pending();
  f.observed.items = [];
  f.pending();
  delete f.created.items;
  f.pending();
});

test('L16 正常关单、上线后核、待人工及换机交接', () => {
  const f = fixture();
  const b = f.session('lead', { ref: identity.lead }).before;
  Object.assign(b, { lead: identity.lead, flow: 'closed', issueClosed: true, handoffAccepted: true,
    managedPinReleased: true, pinOwner: identity.lead, messages: [] });
  f.pass();
  b.flow = 'manual';
  f.pending();
  b.flow = 'postLaunch';
  f.pending();
  b.receiver = 'recipient';
  f.pass();
  b.managedPinReleased = false;
  f.pending();
  b.pinned_at = 1;
  f.observed.items[0].status = 'active';
  for (const owner of [identity.lead, undefined, 'other', 'user']) {
    b.pinOwner = owner;
    f.pending();
    assert.match(f.assess().items[0].reason, /受管置顶尚未确认解除/);
  }
  b.managedPinReleased = true;
  for (const owner of [identity.lead, undefined, 'other']) {
    b.pinOwner = owner;
    f.pending();
    assert.match(f.assess().items[0].reason, /置顶归属未知或仍为受管置顶/);
  }
  b.pinOwner = 'user';
  f.pass();
  assert.equal(f.assess().items[0].status, 'retained');
  b.pinned_at = null;
  b.pinOwner = identity.lead;
  f.observed.items[0].status = 'archived';
  f.observed.lead = 'new-gateway';
  f.pending();
});

test('L13 托管路径不能自称自管，合并后仍核对静默期与托管回执', () => {
  const worktreePath = '/fixture/repo/.cindy-worktrees/topic';
  const wrong = fixture();
  wrong.tree('worktree', { worktreePath });
  wrong.pending();
  const f = fixture();
  f.pr();
  const tree = f.tree('worktree', { manager: 'cindy', worktreePath });
  tree.reclaimedBy = 'cindy';
  f.pending();
  tree.before.idleHours = 23;
  f.pending();
  tree.before.idleHours = 24;
  f.pass();
  delete tree.reclaimedBy;
  f.pending();
});

test('L13 工作树与分支长期保护不阻塞收工，临时占用和改动仍待核', () => {
  for (const kind of ['worktree', 'localBranch', 'remoteBranch']) {
    const f = fixture();
    f.pr();
    const read = f.tree(kind);
    read.status = 'present';
    for (const [key, reason] of [['locked', /锁定/], ['keep', /保留标记/], ['protected', /保护规则/]]) {
      read.before[key] = true;
      f.pass();
      const [row] = f.assess().items;
      assert.equal(row.status, 'retained');
      assert.match(row.reason, reason);
      assert.equal(row.owner, '仓库维护者');
      read.status = 'absent';
      f.pending();
      assert.match(f.assess().items[0].reason, /不存在/);
      read.status = 'present';
      for (const [temp, why] of [['occupied', /占用/], ['dirty', /未提交/]]) {
        read.before[temp] = true;
        f.pending();
        assert.match(f.assess().items[0].reason, why);
        read.before[temp] = false;
      }
      delete read.before[key];
      f.pending();
      read.before[key] = false;
    }
  }
});
