import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const local = path => fileURLToPath(new URL(path, import.meta.url));
const runner = local('../../../scripts/test/run.mjs');
function run(args, input) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, args, { env, input, encoding: 'utf8', timeout: 30000 });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  return child;
}

if (!process.env.RUN_MJS_FAKE_HOME) {
  test('SC6 isolated replay', () => {
    const child = run([runner, fileURLToPath(import.meta.url)]);
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.match(child.stdout, /SC5 joint replay/);
    assert.match(child.stdout, /skipped 0/);
  });
} else {
  await register();
}

async function register() {
  assert.equal(process.env.HOME, process.env.RUN_MJS_FAKE_HOME);
  assert.match(process.env.NODE_OPTIONS, /no-network\.mjs/);
  const { compose } = await import('../compose.mjs');
  const { assess } = await import('../intake.mjs');
  const author = { model: 'alpha', harness: 'codex' };
  const reviewer = { model: 'beta', harness: 'agy' };
  const tester = { model: 'gamma', harness: 'pi' };
  const roles = ['engineering', 'qa', 'video', 'migration', 'research', 'design', 'ops', 'release'];
  const stage = role => ({ role, id: role, dependsOn: [], writes: [], resources: [], deviceNeeds: [] });
  function sample(outputs = ['engineering']) {
    const intent = outputs.includes('release') ? '发布' : '执行';
    const request = { version: 1, requestId: 'job', projectKey: 'film', intent, outputs,
      restrictions: [], facts: {}, sourceRefs: ['demo'] };
    const snapshots = [{ requestId: 'job', projectKey: 'film', revision: 1, target: 'app',
      targetVersion: 'v2', operation: 'work', unique: true, current: true, owner: null,
      claimChecked: true, receipt: 'unsent', intent, outputs, allowed: outputs, finalized: true, restrictions: [] }];
    const teams = ['one', 'two', 'three'].map(id => ({ id, roles, devices: ['phone'],
      available: true, author, reviewer, tester }));
    return { request, snapshots, profile: { enabled: true, stages: outputs.map(stage) }, capacity: { teams } };
  }
  const plan = x => compose(assess(x.request, x.snapshots), x.profile, x.capacity);
  function evidence(x) {
    x.profile.paths = ['mobile', 'desktop'].map(id => ({ id, target: 'store', head: 'v2', client: id, service: 'v2',
      data: 'empty', channel: 'stable', flags: 'off', environment: 'lab', physical: true, author }));
    x.capacity.receipts = x.profile.paths.map(path => ({ ...path, reviewer, tester, passed: true }));
  }

  test('SC4 SC5 B14 exclude testers sharing the author model or harness during selection', () => {
    for (const conflict of [{ model: author.model }, { harness: author.harness }]) {
      const x = sample();
      const s = x.profile.stages[0];
      s.confirmedDefault = 'one';
      assert.equal(plan(x).stages[0].team, 'one');
      x.capacity.teams[0].tester = { ...tester, ...conflict };
      assert.equal(plan(x).stages[0].team, 'two');
      s.requested = 'one';
      const blocked = plan(x);
      assert.equal(blocked.decision, 'hold');
      assert.deepEqual(blocked.missing, ['engineering:requested']);
    }
  });

  test('SC4 B12 serialize disjoint stages sharing only a team', () => {
    const x = sample(['engineering', 'ops']);
    const [dev, ops] = x.profile.stages;
    Object.assign(dev, { requested: 'one', writes: ['app'], resources: ['builder'] });
    Object.assign(ops, { requested: 'two', writes: ['infra'], resources: ['host'] });
    assert.deepEqual(plan(x).stages.map(s => s.ready), [true, true]);
    ops.requested = 'one';
    const result = plan(x);
    assert.equal(result.decision, 'suggest');
    assert.deepEqual(result.stages.map(s => s.ready), [true, false]);
    assert.deepEqual(result.stages[1].dependsOn, ['engineering']);
    assert.equal(result.stages[1].recheck, true);
  });

  test('SC4 B12 external occupancy blocks writes until refreshed', () => {
    const x = sample();
    x.profile.stages[0].writes = ['app/export'];
    x.capacity.busy = ['app'];
    const result = plan(x);
    assert.equal(result.decision, 'hold');
    assert.equal(result.stages[0].ready, false);
    assert.deepEqual(result.missing, ['engineering:refresh']);
    x.capacity.busy = ['app/import'];
    assert.equal(plan(x).stages[0].ready, true);
  });

  test('SC3 B13 missing release target cannot match absent evidence targets', () => {
    const x = sample(['release']);
    evidence(x);
    for (const row of [...x.profile.paths, ...x.capacity.receipts]) {
      delete row.target;
    }
    const result = plan(x);
    assert.equal(result.decision, 'hold');
    assert.deepEqual(result.missing, ['release:target']);
    assert.deepEqual(result.releaseTargets, []);
    evidence(x);
    assert.equal(plan(x).decision, 'hold');
    assert.deepEqual(plan(x).releaseTargets, []);
    x.profile.stages[0].target = 'store';
    assert.equal(plan(x).decision, 'suggest');
    assert.deepEqual(plan(x).releaseTargets, ['store']);
  });

  test('SC1 R02 reject a plan that drops an authorized delivery', () => {
    const x = sample(['engineering', 'qa']);
    assert.equal(plan(x).decision, 'suggest');
    x.profile.stages.pop();
    const result = plan(x);
    assert.equal(result.decision, 'hold');
    assert.deepEqual(result.reasons, ['scope']);
    assert.deepEqual(result.stages, []);
  });

  test('SC1 SC4 B12 serialize shared targets only and refresh blocked queues', () => {
    const x = sample(['engineering', 'migration', 'ops']);
    const [dev, move, sync] = x.profile.stages;
    Object.assign(move, { requested: 'two', writes: ['a'], target: 'prod' });
    Object.assign(sync, { requested: 'three', writes: ['b'], target: 'prod' });
    const result = plan(x);
    assert.equal(result.decision, 'suggest');
    assert.deepEqual(result.stages.map(s => s.ready), [true, true, false]);
    assert.deepEqual(result.stages[2].dependsOn, ['migration']);
    assert.equal(result.stages[2].recheck, true);
    x.capacity.busy = ['prod'];
    assert.equal(plan(x).decision, 'hold');
    assert.deepEqual(plan(x).stages.map(s => s.ready), [true, false, false]);
    x.capacity.busy = [];
    sync.target = 'other';
    assert.ok(plan(x).stages.every(s => s.ready));
    dev.writes = ['src'];
    sync.writes = ['src/file'];
    assert.deepEqual(plan(x).stages[2].dependsOn, ['engineering']);
    dev.dependsOn = ['ops'];
    assert.deepEqual(plan(x).stages.at(-1).dependsOn, ['ops']);
    sync.dependsOn = ['engineering'];
    assert.deepEqual(plan(x).reasons, ['cycle']);
    sync.dependsOn = ['unknown'];
    assert.deepEqual(plan(x).reasons, ['dependency']);
  });

  test('SC2 SC4 B12 reject noncanonical target aliases before scheduling', () => {
    const x = sample(['migration', 'ops']);
    const [move, sync] = x.profile.stages;
    Object.assign(move, { target: 'independent', requested: 'one' });
    Object.assign(sync, { target: 'prod/api', requested: 'two' });
    x.capacity.busy = ['prod/api', 'other'];
    const preview = () => run(['--permission', '--allow-fs-read=*', local('../cli.mjs'),
      'preview', '--input', '-'], JSON.stringify(x));
    assert.equal(preview().status, 2);
    for (const alias of ['prod//api', 'prod/./api', 'prod/../other', 'prod/api/']) {
      sync.target = alias;
      const result = preview();
      assert.equal(result.status, 1, alias + ' ' + result.stdout);
      assert.equal(result.stdout, '');
      const release = sample(['release']);
      release.profile.stages[0].target = 'store';
      evidence(release);
      for (const row of [release.profile.paths[0], release.capacity.receipts[0]]) {
        row.target = alias;
        assert.throws(() => plan(release), /invalid-input/);
        row.target = 'store';
      }
    }
  });

  test('SC1 B13 only replay changed combinations before release', () => {
    const x = sample(['release']);
    x.profile.stages[0].target = 'store';
    assert.equal(plan(x).decision, 'hold');
    evidence(x);
    assert.deepEqual(plan(x).releaseTargets, ['store']);
    assert.equal(plan(x).decision, 'suggest');
    for (const key of ['target', 'head', 'client', 'service', 'data', 'channel', 'flags', 'environment']) {
      const changed = structuredClone(x);
      changed.profile.paths[0][key] = 'changed';
      const result = plan(changed);
      assert.deepEqual(result.missing, ['mobile']);
      assert.deepEqual(result.checks[0].missing, [key]);
      assert.equal(result.stages[0].ready, false);
    }
  });

  test('SC4 B14 actual seats and physical evidence override the plan', () => {
    const x = sample();
    evidence(x);
    assert.equal(plan(x).decision, 'suggest');
    for (const patch of [{ reviewer: { ...reviewer, model: 'vendor/ALPHA' } },
      { tester: { ...tester, harness: 'codex' } }, { author: reviewer }, { physical: false }, { passed: false }]) {
      const changed = structuredClone(x);
      Object.assign(changed.capacity.receipts[0], patch);
      assert.deepEqual(plan(changed).missing, ['mobile']);
    }
    const s = x.profile.stages[0];
    s.confirmedDefault = 'two';
    assert.equal(plan(x).stages[0].team, 'two');
    s.requested = 'three';
    assert.equal(plan(x).stages[0].team, 'three');
    x.capacity.teams[2].reviewer = author;
    assert.equal(plan(x).decision, 'hold');
    delete s.requested;
    x.capacity.teams[1].available = false;
    assert.equal(plan(x).stages[0].team, 'one');
    s.deviceNeeds = ['unavailable'];
    assert.equal(plan(x).decision, 'hold');
  });

  test('SC1 SC3 R02 same project follows each output and keeps original writing', () => {
    for (const role of roles.slice(0, -1)) {
      const x = sample([role]);
      const before = structuredClone(x);
      const result = plan(x);
      assert.equal(result.decision, 'suggest', role);
      assert.deepEqual(result.stages.map(s => s.role), [role]);
      for (const key of ['id', 'dependsOn', 'writes', 'resources', 'role', 'deviceNeeds', 'doneWhen'])
        assert.ok(Object.hasOwn(result.stages[0], key));
      assert.deepEqual(result.releaseTargets, []);
      assert.deepEqual(x, before);
    }
    const qa = sample(['qa']);
    qa.profile.stages[0].writes = ['src'];
    assert.equal(plan(qa).decision, 'hold');
    assert.equal(plan(sample(['writing'])).decision, 'original');
    assert.equal(plan(sample(['video', 'engineering'])).decision, 'hold');
    const x = sample();
    x.profile.stages.push(stage('ops'));
    assert.equal(plan(x).decision, 'hold');
    x.snapshots[0].allowed = [];
    assert.deepEqual(plan(x).reasons, ['intake']);
  });

  test('SC1 R04 disable new work without losing existing or uncertain ownership', () => {
    const x = sample();
    x.profile.enabled = false;
    assert.equal(plan(x).decision, 'original');
    x.snapshots[0].owner = 'prior';
    assert.equal(plan(x).decision, 'reuse');
    for (const receipt of ['applied', 'unknown']) {
      x.snapshots[0].receipt = receipt;
      const result = plan(x);
      assert.equal(result.decision, 'hold');
      assert.equal(result.owner, 'prior');
      assert.deepEqual(result.stages, []);
      assert.deepEqual(result.reasons, [receipt === 'unknown' ? 'reconcile' : 'preserve']);
    }
  });

  test('SC2 stdin only, no dispatch, private material or writes', () => {
    const cli = local('../cli.mjs');
    const args = ['--permission', '--allow-fs-read=*', cli, 'preview', '--input', '-'];
    const x = sample();
    x.request.facts.note = 'hidden-sample';
    const preview = () => run(args, JSON.stringify(x));
    const child = preview();
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), plan(x));
    assert.doesNotMatch(child.stdout, /hidden-sample/);
    x.snapshots[0].owner = 'prior';
    assert.equal(preview().status, 0);
    x.snapshots[0].receipt = 'unknown';
    assert.equal(preview().status, 2);
    assert.equal(run([...args, '--dispatch'], JSON.stringify(sample())).status, 1);
    for (const input of ['{', '{}', 'null', JSON.stringify({ ...sample(), request: {} })]) {
      const bad = run(args, input);
      assert.equal(bad.status, 1);
      assert.equal(bad.stdout, '');
    }
  });

  test('SC5 joint replay of 29 upstream cases alongside B12–B14 R02 R04', () => {
    const child = run([runner, ...[1, 2, 3].map(n => local('./step-' + n + '.test.mjs'))]);
    assert.equal(child.status, 0, child.stdout + child.stderr);
    for (const counter of ['skipped', 'todo', 'cancelled', 'fail'])
      assert.ok(child.stdout.includes(counter + ' 0'), counter);
    const ids = [...child.stdout.matchAll(/^(?:✔|ok \d+ -) (?:SC\d+ )*([BLR]\d\d) /gm)].map(m => m[1]);
    const range = (prefix, n) => Array.from({ length: n }, (_, i) => prefix + String(i + 1).padStart(2, '0'));
    const expected = [...range('B', 11), ...range('L', 16), 'R01', 'R03'];
    assert.deepEqual([...new Set(ids)].sort(), expected);
  });
}
