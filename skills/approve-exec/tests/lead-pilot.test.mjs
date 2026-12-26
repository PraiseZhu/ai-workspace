import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pilotModel, pilotRun, replay758, rubric758 } from '../scripts/lib/lead-pilot.mjs';
import { controller } from '../scripts/lib/lead-route.mjs';
import { installBindings, source } from './lead-fixture.mjs';
import { saveCharterSession } from '../scripts/lib/session-ref.mjs';
import { pilotCommand, selectCharter, verifyStart } from '../scripts/charter.mjs';
import { join, dirname } from 'node:path';
import { ghFrom, parentFixture } from './fixtures/issues/build.mjs';
import { brief, claim, sessionRequest } from '../scripts/batch.mjs';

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
const itemRef = 'PraiseZhu/ai-workspace#759';
const repo = root.split('#')[0];
const path = 'repos/' + repo + '/issues/758';
const bot = 'praisebuild[bot]';

function fixture(t) {
  const dir = dirname(installBindings(t, { build: 'builder' }));
  const vars = { APPROVE_EXEC_CINDY_DB: '', APPROVE_EXEC_SESSION_REF_STORE: join(dir, 'store.json'),
    BUILD_ACCEPT_M3_MAX_DEVICE_ID: 'a'.repeat(64), BUILD_ACCEPT_M4_PRO_DEVICE_ID: 'b'.repeat(64) };
  for (const [key, value] of Object.entries(vars)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  saveCharterSession({ ref: root, leadSession: 'a'.repeat(64) + '::lead' });
  const data = JSON.parse(JSON.stringify(parentFixture()).replaceAll('browser-fixture', 'unit').replaceAll('acme/app', repo)
    .replaceAll('issues/10', 'issues/758').replaceAll('#10', '#758').replaceAll('"number":10', '"number":758')
    .replaceAll('issues/11', 'issues/759').replaceAll('#11', '#759').replaceAll('"number":11', '"number":759'));
  const task = data['api repos/' + repo + '/issues/759'];
  task.body = task.body.replace('并行组 A ·', '并行组 A · 执行类型 逻辑 ·');
  const comments = data['api ' + path + '/comments?per_page=100&page=1'];
  const events = data['api ' + path + '/events?per_page=100&page=1'] = [];
  const wire = { lead_session: 'local@' + root, acceptor_session: 'local:build', max_parallel: 5,
    merge: { auto_request: true, bases: ['main'] }, conflict: { same_file: 'serial' }, early_start: true,
    prereview: 'feature', manual_test: '用户', user_words: '测试' };
  const time = '2026-12-26T15:14:13Z';
  comments.push({ id: pilotRun, created_at: time, updated_at: time, user: { login: bot },
    body: '<!-- approve-exec:charter v1 ' + JSON.stringify(wire) + ' -->' });
  data['api user'].login = bot;
  const client = ghFrom(data);
  const gh = Object.assign(args => {
    if (args[2] !== 'POST' || args[3] !== path + '/comments') return client(args);
    const row = { ...comments[0], id: pilotRun + comments.length, body: args.at(-1).slice(5) };
    comments.push(row);
    return row;
  }, { __login: bot, owner: bot });
  const original = { harness: 'claude-code', provider_id: 'anthropic', model: 'claude-opus-5-5',
    effort: 'high', ...source('cc'), model_group: { id: 'praise-decide' } };
  const build = { ...original, effort: 'xhigh', ...source('cc', 'praise-build'), model_group: { id: 'praise-build' } };
  const buildDigest = JSON.stringify({ ok: true, session_id: 'builder', current_route: build });
  function receipts(generation, trial) {
    const route = trial ? { ...original, model: pilotModel, model_group: null } : original;
    const runtime = { ok: true, session_id: 'lead', generation, record_status: 'active', active: false, pending: null,
      route_source: { model_group: route.model_group }, effective: route };
    const digest = { ok: true, session_id: 'lead', runtime_generation: generation, current_route: route,
      queued_count: 0, queue_paused: false };
    return { runtime: JSON.stringify(runtime), 'lead-digest': JSON.stringify(digest) };
  }
  const first = receipts(2, false);
  const second = receipts(3, true);
  const batch = JSON.stringify({ ok: true, kind: 'parent', root, items: [759,760,761,762,763].map(n => ({
    ref: repo + '#' + n, state: 'in_progress', session: 'fixture-' + n, prs: [] })) });
  const invoke = (pilot, extra = {}) => pilotCommand(gh, { root, pilot, batch, 'build-session': 'builder',
    'build-digest': buildDigest, ...first, ...extra });
  const grant = () => {
    const { nonce } = invoke('prepare');
    invoke('activate', { nonce, before: first.runtime, ...second });
    return nonce;
  };
  const args = { gh, root, itemRef, lead: 'lead', leadDigest: second['lead-digest'],
    leadDevice: vars.BUILD_ACCEPT_M3_MAX_DEVICE_ID, repoDir: dir, project: dir, repoFiles: [], kind: '逻辑',
    title: '测试', message: '批准执行开工：' + itemRef + '「测试」',
    machineHeadroom: { ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 4 }, m4pro: { ok: true, freeMemPercent: 60 } } };
  return { data, comments, events, args, invoke, first, second, receipts, grant, buildDigest };
}

test('只认原章程与指定 BUILD，忙碌、待切换、排队和错误来源不写入', t => {
  const { invoke, comments, first, args } = fixture(t);
  for (const extra of [{ root: 'other/app#758' }, { 'build-session': 'other' },
    { batch: '{}' }, { 'build-digest': args.leadDigest }, { 'gh-fixture': 'fake' },
    ...[{ active: true }, { pending: {} }, { session_id: 'other' }].map(patch =>
      ({ runtime: JSON.stringify({ ...JSON.parse(first.runtime), ...patch }) })),
    { 'lead-digest': JSON.stringify({ ...JSON.parse(first['lead-digest']), queued_count: 1 }) }]) {
    assert.throws(() => invoke('prepare', extra));
  }
  assert.throws(() => sessionRequest(args));
  assert.equal(comments.length, 1);
});

test('一次性记录、回执不明、已消费、撤回和退出均由原总控和运行版本约束', t => {
  const { invoke, args, comments, first, second, receipts } = fixture(t);
  const { nonce } = invoke('prepare');
  assert.throws(() => invoke('prepare'));
  assert.throws(() => sessionRequest(args));
  const consume = { nonce, ...second, before: first.runtime };
  for (const patch of [{ nonce: 'old' }, { before: '{}' }, { ...receipts(4, true) }, { runtime: '{}' }]) {
    assert.throws(() => invoke('activate', { ...consume, ...patch }));
  }
  assert.equal(invoke('inspect').phase, 'prepare');
  assert.equal(invoke('activate', consume).phase, 'activate');
  assert.throws(() => invoke('activate', consume));
  assert.equal(sessionRequest(args).request.model_group, 'praise-write-logic');
  assert.throws(() => sessionRequest({ ...args, leadDigest: receipts(4, true)['lead-digest'] }));
  assert.throws(() => sessionRequest({ ...args, message: '另一单' }));
  assert.throws(() => sessionRequest({ ...args, root: 'other/app#758' }));
  assert.throws(() => sessionRequest({ ...args, itemRef: 'other/app#759' }));
  invoke('revoke', { nonce });
  assert.throws(() => sessionRequest(args));
  assert.throws(() => invoke('restored', { nonce, ...second }));
  invoke('restored', { nonce, ...receipts(4, false) });
  assert.throws(() => invoke('prepare'));
  assert.throws(() => invoke('activate', consume));
  assert.equal(comments.length, 5);
  assert.doesNotMatch(JSON.stringify(comments.slice(1)), /::lead|builder|provider_device_id|[0-9a-f]{64}/);
});

test('登记不得换章程、借用其他角色、伪造评论、重开复用或借改派权', t => {
  const { args, comments, grant, events, buildDigest } = fixture(t);
  grant();
  const charter = selectCharter(comments, new Set([bot]));
  const start = { leadDigest: args.leadDigest, buildSession: 'builder', buildDigest };
  verifyStart(charter, root, { body: '' }, start, args.gh);
  assert.throws(() => verifyStart({ ...charter, max_parallel: 9 }, root, { body: '' }, start, args.gh));
  assert.throws(() => verifyStart(charter, 'other/app#758', { body: '' }, start, args.gh));
  for (const role of ['BUILD', '作者', '测试员', '审查员']) assert.throws(() => controller(args.leadDigest, 'lead', role));
  assert.throws(() => brief({ ...args, logicFailed: true }), /仅原生/);
  const last = comments.at(-1);
  last.user = { login: 'other' };
  assert.throws(() => sessionRequest(args));
  last.user = { login: bot };
  events.push({ event: 'closed' }, { event: 'reopened' });
  assert.throws(() => sessionRequest(args));
  events.length = 0;
  comments.push({ id: last.id + 1, user: { login: bot }, body: '收回授权' });
  assert.throws(() => sessionRequest(args));
});

test('实际 brief 和 claim 在内存仓库上登记一次，回放零派发零写入', t => {
  const { data, args, grant } = fixture(t);
  grant();
  assert.equal(brief(args).request.model_group, 'praise-write-logic');
  const spec = JSON.parse(readFileSync(new URL('../../../sync/model-groups.routes.json', import.meta.url)));
  const candidate = spec.routes.find(r => r.id === 'praise-write-logic').candidates.find(c => c.agentKind === 'codex');
  const session = 'worker';
  const authorDigest = JSON.stringify({ ok: true, session_id: session, current_route: {
    ...source('codex'), harness: 'codex', model: candidate.model, provider_id: candidate.providerId, effort: candidate.effort } });
  const registration = { ...args, session, authorDigest, title: '任务' };
  assert.equal(claim(registration).ok, true);
  assert.throws(() => claim(registration));
  assert.throws(() => brief(args));
  assert.throws(() => sessionRequest(args));
  const before = structuredClone(data);
  replay758();
  rubric758();
  assert.deepEqual(data, before);
});

test('写入成功但回执丢失只对账；切换未生效也能结束，不复用旧编号', t => {
  const { invoke, args, first, comments, buildDigest } = fixture(t);
  let writes = 0;
  const lost = a => {
    const result = args.gh(a);
    if (a[2] === 'POST') { writes++; throw Error('结果未知'); }
    return result;
  };
  const batch = JSON.stringify({ ok: true, kind: 'parent', root, items: [759,760,761,762,763].map(n => ({
    ref: repo + '#' + n, state: 'in_progress', session: 'fixture-' + n, prs: [] })) });
  assert.throws(() => pilotCommand(lost, { root, pilot: 'prepare', ...first, batch,
    'build-session': 'builder', 'build-digest': buildDigest }), /结果未知/);
  const { nonce, phase } = invoke('inspect');
  assert.equal(phase, 'prepare');
  assert.throws(() => invoke('prepare'));
  assert.equal(writes, 1);
  invoke('revoke', { nonce });
  assert.equal(invoke('restored', { nonce, ...first }).phase, 'restored');
  assert.throws(() => invoke('prepare'));
  assert.equal(comments.length, 4);
});

test('章程变更、并发双记录、回落、活动版本变化均不能沿用试点', t => {
  const { comments, grant, args, data } = fixture(t);
  grant();
  for (const patch of [{ provider_id: 'xd' }, { effort: 'max' }, { source_kind: 'unknown' }, { model: 'claude-opus-5-6' }]) {
    const digest = JSON.parse(args.leadDigest);
    Object.assign(digest.current_route, patch);
    assert.throws(() => sessionRequest({ ...args, leadDigest: JSON.stringify(digest) }));
  }
  data['api ' + path].state = 'closed';
  assert.throws(() => sessionRequest(args));
  data['api ' + path].state = 'open';
  for (const replay of [comments[0], comments.at(-1)]) {
    comments.push({ ...replay, id: comments.at(-1).id + 1 });
    assert.throws(() => sessionRequest(args));
    comments.pop();
  }
  comments.at(-1).updated_at = '2026-12-27T00:00:00Z';
  assert.throws(() => sessionRequest(args));
});
