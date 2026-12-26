import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pilot758, verifyPilot758, replay758, rubric758 } from '../scripts/lib/lead-pilot.mjs';
import { controller } from '../scripts/lib/lead-route.mjs';
import { installBindings, source } from './lead-fixture.mjs';
import { verifyStart } from '../scripts/charter.mjs';
import { sessionRequest } from '../scripts/batch.mjs';

test('两份材料互不污染，截点早于答复，缺证题不混入后续自查', () => {
  const first = replay758();
  const original = structuredClone(first);
  first.events[0].fact = '上一次的答案';
  first.questions.pop();
  const next = replay758();
  assert.deepEqual(next, original);
  assert.equal(next.root, 'PraiseZhu/ai-workspace#758');
  assert.equal(next.questions.length, 3);
  assert.equal(next.cutoff, '2026-12-26T15:24:19Z');
  assert.deepEqual(next.events.map(e => e.comment), [
    8096291129, 8096297137, 8096346017, 8096382733, 8096383559, 8096418033, 8096455334, 8096493169,
  ]);
  assert.deepEqual(next.events.filter(e => e.fact === '子单已派发。').map(e => e.issue), [759, 760, 761, 762, 763]);
  for (const e of next.events) assert.ok('2026-12-26T' + e.utc + 'Z' <= next.cutoff);
});

test('固定评分分母，评分材料不进入盲测输入', () => {
  const packet = JSON.stringify(replay758());
  const rubric = rubric758();
  assert.deepEqual(rubric.map(rule => rule.denominator), [5, 1, 1]);
  for (const rule of rubric) assert.ok(!packet.includes(rule.pass));
  rubric[0].denominator = 0;
  assert.equal(rubric758()[0].denominator, 5);
});

test('提取题面与评分标准无需文件、网络、子进程或宿主工具', () => {
  const source = readFileSync(new URL('../scripts/lib/lead-pilot.mjs', import.meta.url), 'utf8');
  const runner = `
    import { createContext, SourceTextModule } from 'node:vm';
    import { readFileSync } from 'node:fs';
    const mod = new SourceTextModule(readFileSync(0, 'utf8'), {
      context: createContext({}, { codeGeneration: { strings: false, wasm: false } }),
    });
    await mod.link(() => { throw Error('回放不应加载依赖'); });
    await mod.evaluate();
    console.log(JSON.stringify([mod.namespace.replay758(), mod.namespace.rubric758()]));
  `;
  const result = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e', runner],
    { input: source, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [replay758(), rubric758()]);
});

const root = 'PraiseZhu/ai-workspace#758';
const run = 8096291129;
const model = 'claude-sonnet-5-6';
const request = { root, itemRef: 'PraiseZhu/ai-workspace#759', title: '接续', message: '核对进度',
  project: '/fixture', repoDir: '/fixture', useWorktree: true, baseRef: null, kind: '逻辑' };

function fixture() {
  const effective = { harness: 'claude-code', provider_id: 'anthropic', model: 'claude-opus-5-5',
    effort: 'high', ...source('cc') };
  const s = {
    root, run, version: 1, caller: 'builder', synced: true, onlyLead: true, globalDefaultsUnchanged: true,
    original: { session: 'lead', build: 'builder', authorizationRevision: 'initial', ...effective },
    issue: { ref: root, state: 'open', parent: null, reopened: false },
    charter: { mode: 'lead', comment: run, valid: true, lead_session: 'lead', acceptor_session: 'builder' },
    authorization: { origin: 'human-input', owner: 'owner', author: 'owner', active: true, operator: 'builder',
      root, run, role: '主控', model, effort: 'high', once: true, revision: 'initial' },
    live: { session_id: 'lead', active: false, pending: null, generation: 2, effective, group: 'praise-decide', queued: 0 },
    record: { phase: 'unused' }, unresolved: 0, remaining: true,
    items: [759, 760, 761, 762, 763].map(number => ({ ...request, ref: 'PraiseZhu/ai-workspace#' + number,
      parent: root, allowed: 'session-request', duplicate: false, dispatchKnown: true, prVerified: true, evidenceChecked: true })),
  };
  const calls = [];
  const reservations = new Set();
  const host = {
    reserve(ref, id, version, item, intent, generation) {
      const key = item + intent;
      if (ref !== root || id !== run || version !== s.version || generation !== s.live.generation ||
          reservations.has(key)) return false;
      reservations.add(key);
      return true;
    },
    read: (ref, id) => { assert.equal(ref, root); assert.equal(id, run); return structuredClone(s); },
    compareAndSet(ref, id, version, phase, next) {
      if (ref !== root || id !== run || version !== s.version || phase !== s.record.phase) return false;
      s.record = next;
      s.version++;
      return true;
    },
    setRuntime(args) {
      assert.equal(args.session_id, 'lead');
      assert.equal(args.expected_generation, s.live.generation);
      calls.push(args);
      s.live.change = { actor: s.caller, from: s.live.generation, run };
      s.live.generation++;
      s.live.group = args.model_group ?? null;
      s.live.effective = { ...effective, model: args.model ?? effective.model };
      return { ok: true };
    },
  };
  return { host, s, calls };
}

test('一次性切换、恢复原路由、终态失效，重复触发不再写', () => {
  const { host, calls, s } = fixture();
  assert.deepEqual(pilot758(host, 'enable'), { phase: 'active', generation: 3 });
  assert.throws(() => pilot758(host, 'enable'));
  assert.equal(calls[0].model, model);
  s.authorization.active = false;
  s.issue.state = 'closed';
  assert.deepEqual(pilot758(host, 'exit'), { phase: 'spent', generation: 4 });
  assert.equal(calls[1].model_group, 'praise-decide');
  s.issue.state = 'open';
  s.authorization.active = true;
  for (const action of ['enable', 'recover', 'exit']) assert.throws(() => pilot758(host, action));
  assert.equal(calls.length, 2);
});

test('忙碌、缺证、错单、撤回、冒充、并发更新均不发起切换', () => {
  for (const change of [
    s => s.live.active = true, s => s.live.queued++, s => s.live.pending = {},
    s => s.items.pop(), s => s.items[0].prVerified = false, s => s.items[2].dispatchKnown = false,
    s => s.unresolved++, s => s.onlyLead = false, s => s.remaining = false,
    s => s.issue.ref = 'acme/app#758', s => s.issue.parent = root, s => s.issue.reopened = true,
    s => s.authorization.active = false, s => s.authorization.revision = 'old',
    s => s.authorization.origin = 'task', s => s.charter.comment++, s => s.run++,
    s => s.caller = 'author', s => s.charter.lead_session = 'another',
    s => s.live.effective.effort = 'low', s => s.synced = false,
    (_, host) => host.compareAndSet = () => false,
  ]) {
    const { host, s, calls } = fixture();
    change(s, host);
    assert.throws(() => pilot758(host, 'enable'), /无法核实/);
    assert.equal(calls.length, 0);
  }
});

test('切换与恢复的回执丢失时只读回对账，不重放；版本漂移拒绝接管', () => {
  const { host, s, calls } = fixture();
  const apply = host.setRuntime;
  host.setRuntime = args => { apply(args); throw Error('unknown'); };
  for (const action of ['enable', 'exit']) {
    assert.throws(() => pilot758(host, action), /unknown/);
    assert.throws(() => pilot758(host, action));
    s.live.generation++;
    assert.throws(() => pilot758(host, 'recover'));
    s.live.generation--;
    assert.equal(pilot758(host, 'recover').phase, action === 'enable' ? 'active' : 'spent');
  }
  assert.equal(calls.length, 2);
});

test('登记、接续与认领逐次核对真实总控，不能用旧回执或借用其他角色', t => {
  installBindings(t);
  const { host, s } = fixture();
  pilot758(host, 'enable');
  s.caller = 'lead';
  const digest = { ok: true, session_id: 'lead', runtime_generation: 3, current_route: s.live.effective };
  const leadDigest = JSON.stringify(digest);
  const context = { host, action: 'brief', root, item: request.itemRef };
  const opts = { ...request, lead: 'lead', leadDigest, leadDevice: 'a'.repeat(64) };
  const start = { buildSession: 'builder', leadDigest, buildDigest: JSON.stringify({
    ok: true, session_id: 'builder', current_route: { ...s.original, ...source('cc', 'praise-build'), effort: 'xhigh' },
  }) };
  s.caller = 'builder';
  verifyStart(s.charter, root, { body: '' }, start, host);
  assert.throws(() => verifyStart(s.charter, 'other/app#758', { body: '' }, start, host));
  assert.throws(() => verifyStart(s.charter, root, { body: '' }, { ...start, readPilot: {} }));
  s.caller = 'lead';
  assert.equal(sessionRequest(opts, host).request.model_group, 'praise-write-logic');
  assert.throws(() => sessionRequest(opts, host));
  assert.throws(() => sessionRequest({ ...opts, message: '替换消息' }, host));
  assert.throws(() => sessionRequest({ ...opts, itemRef: 'other/app#759' }, host));
  s.items[0].allowed = 'brief';
  assert.throws(() => controller(leadDigest, 'lead', '主控', context));
  for (const role of ['BUILD', '作者', '测试员', '审查员']) {
    assert.throws(() => controller(leadDigest, 'lead', role, context));
  }
  for (const patch of [{ effort: 'max' }, { provider_id: 'xd' }, { source_kind: 'unknown' }, { model: 'claude-opus-5-6' }]) {
    assert.throws(() => controller(JSON.stringify({ ...digest, current_route: { ...digest.current_route, ...patch } }),
      'lead', '主控', context));
  }
  Object.assign(s.items[0], { allowed: 'claim', session: 'worker', authorDigest: 'proof' });
  const claim = { ...context, lead: 'lead', action: 'claim', session: 'worker', authorDigest: 'proof' };
  verifyPilot758(host, claim, digest);
  assert.throws(() => verifyPilot758(host, { ...claim, session: 'other' }, digest));
  s.caller = 'builder';
  pilot758(host, 'exit');
  s.caller = 'lead';
  assert.throws(() => verifyPilot758(host, claim, digest));
});

test('切换途中撤回只准恢复，恢复后不能复用；并发占用不能覆盖', () => {
  const { host, s, calls } = fixture();
  const apply = host.setRuntime;
  host.setRuntime = args => {
    s.authorization.active = false;
    return apply(args);
  };
  assert.equal(pilot758(host, 'enable').phase, 'restore-only');
  s.authorization.active = true;
  assert.equal(pilot758(host, 'exit').phase, 'spent');
  assert.throws(() => pilot758(host, 'enable'));
  assert.equal(calls.length, 2);
  const race = fixture();
  const reserve = race.host.compareAndSet;
  race.host.compareAndSet = (...args) => {
    const ok = reserve(...args);
    race.s.live.queued++;
    return ok;
  };
  assert.throws(() => pilot758(race.host, 'enable'));
  assert.equal(race.calls.length, 0);
});
