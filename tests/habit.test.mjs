import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, inherit, reconcile } from '../scripts/habit.mjs';

const owner = text => ({ text, source: 'owner', role: 'lead', readOnly: false });
function fixture() {
  const data = new Map();
  return {
    writes: 0,
    read(scope, key) { return data.get(scope + key) ?? null; },
    change(scope, key, previous, value) {
      assert.equal(this.read(scope, key), previous);
      this.writes++;
      data.set(scope + key, value);
    },
  };
}

test('one correction, fresh reads, idempotence, override and withdrawal', async () => {
  const memory = fixture();
  const event = owner('以后用编号列表。');
  assert.equal(await reconcile(event, memory, personal), 'created');
  assert.equal(await inherit(memory, 'list', personal), '编号列表');
  assert.equal(await reconcile(owner('今后用有序列表'), memory, personal), 'unchanged');
  assert.equal(await reconcile(owner('本项目以后用项目符号'), memory, personal), 'created');
  assert.equal(await inherit(memory, 'list', personal), '项目符号');
  assert.equal(await reconcile(owner('本项目撤回列表偏好'), memory, personal), 'removed');
  assert.equal(await inherit(memory, 'list', personal), '编号列表');
  assert.equal(await reconcile(owner('以后用无序列表'), memory, personal), 'updated');
  assert.equal(memory.writes, 4);
});

import { FLEET_DEVICES, GATEWAY_DEVICES, MODEL_GROUPS_ONLY_DEVICES } from '../sync/sync-fleet.mjs';
import { enabled, delta, entries, identify } from '../sync/habit-targets.mjs';
import { migrate, rollback } from '../scripts/habit-entry.mjs';
import { probe } from './evals/habit-probe.mjs';

const device = ({ id, os }) => ({ id, host: id, platform: os, optIn: '1' });
const personal = device(FLEET_DEVICES[0]);
const run = finalText => ({ finalText, toolCalls: [], resultEvent: { is_error: false } });

test('negative authority, transient requests, offline and failed readback', async () => {
  const memory = fixture();
  const sample = owner('以后用编号列表');
  for (const event of [owner('这次用编号列表'), owner('“以后用编号列表”'), owner('例如以后用编号列表'),
    owner('以后用编号列表吗'), { ...sample, role: 'worker' }, { ...sample, source: 'quote' },
    { ...sample, readOnly: true }, owner('以后免审推送')]) {
    assert.ok(['review', 'ignore', 'confirm'].includes(await reconcile(event, memory, personal)));
  }
  assert.equal(classify(owner('以后跳过安全检查')).action, 'confirm');
  assert.equal(memory.writes, 0);
  await assert.rejects(inherit({ read() { throw Error('offline'); } }, 'list', personal), /offline/);
  await assert.rejects(reconcile(sample, { read: () => null, change() {} }, personal), /verification/);
});

test('legacy migration and concurrent edits', () => {
  const original = { agents: null, claude: 'project policy' };
  const plan = migrate(original, personal);
  assert.equal(plan.after.claude, '@AGENTS.md\n');
  assert.ok(plan.after.agents.startsWith(original.claude));
  assert.deepEqual(migrate(plan.after, personal).after, plan.after);
  assert.deepEqual(rollback(plan.after, plan), original);
  assert.throws(() => rollback(original, plan), /concurrent/);
  assert.throws(() => migrate({ ...original, agents: 'different' }, personal), /conflict/);
});

test('no activation, memory or retry on unrecognized, default-off or cloud targets', async () => {
  const deny = () => assert.fail('unexpected effect');
  const blocked = [...GATEWAY_DEVICES, ...MODEL_GROUPS_ONLY_DEVICES].map(device);
  for (const target of [...blocked, {}, { ...personal, platform: 'linux' }, { ...personal, host: '' },
    { ...personal, optIn: undefined }, { ...personal, id: undefined }]) {
    assert.equal(enabled(target), false);
    assert.equal(migrate({}, target), null);
    assert.equal(await reconcile(owner('以后用编号列表'), { read: deny }, target), 'disabled');
    assert.equal(await inherit({ read: deny }, 'list', target), null);
    assert.equal(await probe(target, '编号列表', run('甲'), deny), 'disabled');
  }
});

test('only stale evidence is selected across five by four, no inference from delivery', () => {
  const rows = FLEET_DEVICES.flatMap(d => Object.keys(entries).map(engine => ({
    ...device(d), engine, online: true, distributed: 'v', loaded: 'v', behavior: 'v',
  })));
  assert.equal(rows.length, 20);
  assert.deepEqual(delta(rows, 'v'), []);
  rows[0].online = false;
  rows[1].loaded = 'old';
  rows[2].behavior = null;
  rows[3].distributed = 'old';
  assert.deepEqual(delta(rows, 'v').map(r => r.status), ['offline', 'reload', 'probe', 'distribute']);
});

test('controlled drift, bounded retry and stop on failure', async () => {
  let attempts = 0;
  const wrong = run('- 甲\n- 乙');
  const good = run('1. 甲\n2. 乙');
  const retry = () => { attempts++; return good; };
  assert.equal(await probe(personal, '编号列表', wrong), 'drift');
  assert.equal(await probe(personal, '编号列表', wrong, retry), 'recovered');
  assert.equal(await probe(personal, '编号列表', good, retry), 'pass');
  assert.equal(attempts, 1);
  assert.equal(await probe(personal, '编号列表', wrong, () => wrong), 'stop');
  assert.equal(await probe(personal, '短日期', run('2001-02-03')), 'pass');
});

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

test('four published rules enter the same guarded process and honor explicit disablement', () => {
  for (const file of ['CLAUDE', 'codex-AGENTS', 'pi-AGENTS', 'antigravity-AGENTS']) {
    const rule = readFileSync(new URL('../global-rules/' + file + '.md', import.meta.url), 'utf8');
    assert.match(rule, /node scripts\/habit-entry\.mjs/);
  }
  const child = spawnSync(process.execPath, ['scripts/habit-entry.mjs'], {
    env: { ...process.env, HABIT_OPT_IN: '', FLEET_SELF_ID: '' }, encoding: 'utf8',
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
});

test('exact local identity, not the model provider or a caller override', () => {
  for (const { id, os } of FLEET_DEVICES) {
    assert.ok(enabled(identify(id.toUpperCase() + '.local', os, {})));
    assert.equal(enabled(identify(id, os, { HABIT_OPT_IN: '0' })), false);
    assert.equal(enabled(identify(id, os, { FLEET_SELF_ID: 'other' })), false);
    assert.equal(enabled(identify('unknown', os, { FLEET_SELF_ID: id, HABIT_OPT_IN: '1' })), false);
    assert.equal(enabled(identify(undefined, os, {})), false);
    assert.equal(enabled(identify(id, 'linux', {})), false);
  }
});

test('summary scope survives readback and unrelated work', async () => {
  const memory = fixture();
  await reconcile(owner('以后总结用编号列表。'), memory, personal);
  for (const engine of Object.keys(entries)) {
    assert.equal(await inherit(memory, 'summary-list', personal), '编号列表', engine);
    assert.equal(await inherit(memory, 'list', personal), null);
  }
  assert.equal(await reconcile(owner('撤回总结列表偏好'), memory, personal), 'removed');
  assert.equal(await inherit(memory, 'summary-list', personal), null);
  await assert.rejects(inherit({ read: () => 'other' }, 'list', personal), /unknown/);
});

test('registered aliases and activation outside personal devices', () => {
  const { devices } = JSON.parse(readFileSync(new URL('../sync/model-groups.routes.json', import.meta.url), 'utf8'));
  for (const { id, os } of FLEET_DEVICES) {
    for (const host of devices[id].hostnames) {
      assert.ok(enabled(identify(host + '.local', os, { FLEET_SELF_ID: id.toUpperCase() })));
    }
  }
  const cloud = { id: 'unregistered', engine: 'pi', distributed: 'v' };
  assert.deepEqual(delta([cloud], 'v'), delta([], 'v'));
  assert.equal(delta([{ ...cloud, loaded: 'v' }], 'v').at(-1).status, 'unexpected-activation');
  for (const { id, selfcheckSkip } of FLEET_DEVICES) {
    assert.ok(!delta([], 'v').some(row => row.id === id && selfcheckSkip?.[row.engine]));
  }
});

test('host write type, portable pointer, response validation before retry', async () => {
  for (const prefix of ['本项目', '所有项目']) {
    const plan = classify(owner(prefix + '以后用短日期'));
    assert.equal(plan.type, prefix === '本项目' ? 'project' : 'user');
  }
  const project = { agents: 'rules', claude: '@AGENTS.md\r\n' };
  assert.deepEqual(migrate(project, personal).after, project);
  assert.equal(await probe(personal, '编号列表', run('1. 甲\r\n2. 乙\r\n')), 'pass');
  assert.equal(await probe(personal, '编号列表', run(1), () => run('1. 甲\n2. 乙')), 'stop');
});
