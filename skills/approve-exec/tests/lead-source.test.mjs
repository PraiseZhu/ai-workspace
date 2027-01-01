import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { controller, dispatchGroup, verifyAuthor } from '../scripts/lib/lead-route.mjs';
import { parseBuildStart, verifyStart } from '../scripts/charter.mjs';
import { claim } from '../scripts/batch.mjs';
import { assertIndependent } from '../scripts/lib/seat-check.mjs';
import { REPO, ghFrom, parentFixture, standaloneFixture } from './fixtures/issues/build.mjs';
import { installBindings, source } from './lead-fixture.mjs';

// 在独立测试进程中替换路由定义，覆盖迁移前后两种布局，不改仓库配置。
function fixture(t) {
  const file = installBindings(t);
  const build = '1'.repeat(64);
  const lead = '2'.repeat(64);
  fs.writeFileSync(file, JSON.stringify({ device_ids: { first: build, second: lead, 'm4-pro': build }, session_ids: { build: 'build-1' } }));
  const candidate = { agentKind: 'cc', providerId: 'anthropic', model: 'previous', effort: 'low' };
  const primary = { ...candidate, at: 'first' };
  const secondary = { ...candidate, at: 'second', merged: 'auto:anthropic' };
  const spec = {
    cindyDevices: { first: '<device-id:first>', second: '<device-id:second>' },
    routes: [
      { id: 'praise-build', candidates: [primary] },
      { id: 'praise-decide', candidates: [secondary] },
      { id: 'praise-write-logic', candidates: [
        { at: 'first', agentKind: 'codex', providerId: 'openai-sub-fixture', model: 'gpt-6.3-astra', effort: 'high' },
      ] },
    ],
  };
  const read = fs.readFileSync;
  const replacement = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path instanceof URL && path.pathname.endsWith('/sync/model-groups.routes.json')) return JSON.stringify(spec);
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { replacement.mock.restore(); syncBuiltinESMExports(); });
  return { build, lead, primary, secondary, spec };
}

function run(role, device, overrides = {}, session_id = 'test') {
  const digest = JSON.stringify({ ok: true, session_id, current_route: {
    harness: 'claude-code', provider_id: 'anthropic', model: 'claude-opus-5-5',
    effort: role === 'BUILD' ? 'xhigh' : 'high', provider_device_id: device, source_kind: 'device', ...overrides,
  } });
  return controller(digest, 'test', role);
}

test('#1104 仅原生 BUILD 可手选 max，仍核对回执身份与来源', t => {
  const { build, lead, spec } = fixture(t);
  const max = { effort: 'max' };
  assert.equal(run('BUILD', build, max).effort, 'max');
  for (const effort of ['low', 'medium', 'high', 'unknown'])
    assert.throws(() => run('BUILD', build, { effort }), /强度/);
  for (const change of [
    { harness: 'codex' }, { provider_id: 'xd' }, { model: 'claude-opus-5-6' },
    { provider_device_id: lead }, { source_kind: 'other' }, { model_group: 'praise-decide' },
  ]) assert.throws(() => run('BUILD', build, { ...max, ...change }), /BUILD/);
  assert.throws(() => run('BUILD', build, max, 'other'), /会话/);
  for (const effort of ['medium', 'xhigh', 'max'])
    assert.throws(() => run('主控', lead, { effort }), /强度/);

  const neon = { harness: 'acp', provider_id: 'acp-plugin:_root__cindy-antigravity-acp:agy', model: 'gemini-4-neon' };
  spec.routes[0].candidates.push({ at: 'first', agentKind: neon.harness, providerId: neon.provider_id });
  assert.equal(run('BUILD', build, neon).effort, 'xhigh');
  for (const effort of ['high', 'max'])
    assert.throws(() => run('BUILD', build, { ...neon, effort }), /强度/);
});

test('BUILD 只认自身来源，主控专属设备不能反向借用，非 Opus 5.5 的 lead 仍被拒', t => {
  const { build, lead } = fixture(t);
  assert.equal(run('BUILD', build).effort, 'xhigh');
  assert.throws(() => run('BUILD', lead), /来源/);
  assert.equal(run('主控', lead).effort, 'high');
  for (const badModel of ['claude-opus-5-6', 'claude-sonnet-4-5']) {
    const badDigest = JSON.stringify({ ok: true, session_id: 'test', current_route: {
      harness: 'claude-code', provider_id: 'anthropic', model: badModel,
      effort: 'high', provider_device_id: lead, source_kind: 'device',
    } });
    assert.throws(() => controller(badDigest, 'test', '主控'), /主控/);
  }
});

test('仅匹配的合并来源允许主控兼容 BUILD，展平后只认显式设备', t => {
  const { build, lead, primary, secondary, spec } = fixture(t);
  assert.equal(run('主控', build).harness, 'cc');
  primary.agentKind = 'acp';
  assert.throws(() => run('主控', build), /来源/);
  primary.agentKind = 'cc';
  primary.providerId = 'other';
  assert.throws(() => run('主控', build), /来源/);
  primary.providerId = 'anthropic';
  delete secondary.merged;
  spec.routes[1].candidates.push({ ...secondary, providerId: 'other', merged: 'auto:other' });
  assert.throws(() => run('主控', build), /来源/);
  assert.equal(run('主控', lead).harness, 'cc');
  spec.routes[1].candidates.push({ ...primary });
  assert.equal(run('主控', build).harness, 'cc');
});

test('作者仍须匹配指定路线的设备、型号和强度', t => {
  const { build, lead, spec } = fixture(t);
  const actual = run('主控', lead);
  const author = extra => verifyAuthor(actual, '逻辑', JSON.stringify({
    ok: true, session_id: 'author', current_route: { harness: 'codex', provider_id: 'openai-sub-fixture',
      provider_device_id: build, source_kind: 'device', model: 'gpt-6.3-astra', effort: 'high', ...extra },
  }), 'author');
  assert.equal(author({}).agent, 'codex');
  assert.equal(author({ effort: 'xhigh' }).agent, 'codex');
  assert.throws(() => author({ provider_device_id: lead }), /来源/);
  spec.routes[2].candidates[0].model = 'other';
  assert.throws(() => author({}), /来源/);
});

test('#640 SC4 Astra 作者允许 medium/high/xhigh，拒绝 Astra low、Neon medium 及低于路由档的强度', t => {
  const { build, lead, spec } = fixture(t);
  const agy = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  spec.routes.push({
    id: 'praise-write-ui',
    candidates: [
      { at: 'first', agentKind: 'acp', providerId: agy, model: 'gemini-4-neon', effort: 'high' },
      { at: 'first', agentKind: 'codex', providerId: 'openai-sub-fixture', model: 'gpt-6.3-astra', effort: 'medium' },
    ],
  });
  const actual = run('主控', lead);
  const logicCandidate = spec.routes[2].candidates[0];
  const uiCandidates = spec.routes[3].candidates;
  const check = (kind, route) => verifyAuthor(actual, kind, JSON.stringify({
    ok: true, session_id: 'author',
    current_route: { provider_device_id: build, source_kind: 'device', ...route },
  }), 'author');
  const astra = effort => ({ harness: 'codex', provider_id: 'openai-sub-fixture', model: 'gpt-6.3-astra', effort });
  const neon = effort => ({ harness: 'acp', provider_id: agy, model: 'gemini-4-neon', effort });

  // 路由定义为 medium 时，Astra medium 通过；高于路由档也通过
  logicCandidate.effort = 'medium';
  assert.equal(check('逻辑', astra('medium')).agent, 'codex');
  assert.equal(check('混合', astra('medium')).agent, 'codex');
  for (const effort of ['high', 'xhigh', 'max']) assert.equal(check('逻辑', astra(effort)).agent, 'codex');
  for (const effort of ['low', 'unknown']) assert.throws(() => check('逻辑', astra(effort)), /来源/);

  // 原有 high / xhigh 用例在路由匹配时仍通过
  for (const effort of ['high', 'xhigh']) {
    logicCandidate.effort = effort;
    assert.equal(check('逻辑', astra(effort)).agent, 'codex');
  }
  assert.throws(() => check('逻辑', astra('medium')), /来源/);

  // Astra low 即使路由定义为 low 也必须被拒
  logicCandidate.effort = 'low';
  assert.throws(() => check('逻辑', astra('low')), /强度不符合派单路线/);

  // Neon 仅允许 high / xhigh；路由定义为 medium 时 Neon medium 仍被拒
  for (const effort of ['high', 'xhigh']) {
    uiCandidates[0].effort = effort;
    assert.equal(check('界面', neon(effort)).agent, 'acp');
  }
  uiCandidates[0].effort = 'medium';
  assert.throws(() => check('界面', neon('medium')), /强度不符合派单路线/);
  uiCandidates[0].effort = 'low';
  assert.throws(() => check('界面', neon('low')), /强度不符合派单路线/);
});

test('#658 接管与补登记核实来源和独立性，不用当前候选型号或强度拒绝旧作者', t => {
  const { build, lead, spec } = fixture(t);
  const candidate = spec.routes[2].candidates[0];
  candidate.effort = 'medium';
  const digest = (session_id, current_route) => JSON.stringify({ ok: true, session_id, current_route });
  const buildDigest = digest('build-1', { harness: 'cc', provider_id: 'anthropic', provider_device_id: build,
    model: 'claude-opus-5-5', effort: 'xhigh' });
  const leadDigest = digest('lead', { harness: 'cc', provider_id: 'anthropic', provider_device_id: lead,
    model: 'claude-opus-5-5', effort: 'high' });
  const author = { harness: 'codex', provider_id: candidate.providerId, provider_device_id: build,
    model: 'gpt-6.3-astra', effort: 'high', source_kind: 'device' };
  const direct = (extra = {}, takeover = true) => verifyStart({ mode: 'direct', lead_session: 'author', acceptor_session: 'local:build' },
    REPO + '#11', { title: '测试', body: '' }, { buildSession: 'build-1', buildDigest,
      kind: '逻辑', leadDigest: digest('author', { ...author, ...extra }), takeover });
  direct();
  candidate.model = 'next';
  candidate.effort = 'xhigh';
  direct();
  assert.throws(() => direct({}, false), /来源/);
  assert.throws(() => direct({ provider_device_id: lead }), /来源/);
  assert.throws(() => direct({ source_kind: 'cloud' }), /get_task_digest/);
  assert.throws(() => direct({ model: 'claude-opus-5-5' }), /同模型/);
  assert.throws(() => direct({ harness: 'cc' }), /同框架/);
  for (const reviewer of [{ harness: 'acp', model: author.model }, { harness: 'codex', model: 'other' }])
    assert.throws(() => assertIndependent(author, reviewer), /撞车/);
  const register = takeover => claim({ gh: ghFrom(parentFixture()), itemRef: REPO + '#11', session: 'author',
    title: '历史作者', lead: 'lead', leadDigest, authorDigest: digest('author', author), kind: '逻辑', takeover });
  assert.throws(() => register(false), /来源/);
  assert.equal(register(true).ok, true);

  // #691: 接管模式（takeover: true）与别名均不得放行 Opus 5.6 当主控或作者
  const agy = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  spec.routes.push({
    id: 'praise-write-ui',
    candidates: [{ at: 'first', agentKind: 'acp', providerId: agy, model: 'gemini-4-neon', effort: 'high' }],
  });
  for (const alias of ['claude-opus-5-6', 'claude-opus-5.6', 'opus-5-6', 'anthropic/claude-opus-5-6', 'opus56']) {
    const opusBuild = digest('build-1', { harness: 'cc', provider_id: 'anthropic', provider_device_id: build, model: alias, effort: 'xhigh', source_kind: 'device' });
    assert.throws(() => controller(opusBuild, 'build-1', 'BUILD'), /Opus 5\.6/);
    const opusLead = digest('lead', { harness: 'cc', provider_id: 'anthropic', provider_device_id: lead, model: alias, effort: 'high', source_kind: 'device' });
    assert.throws(() => controller(opusLead, 'lead', '主控'), /Opus 5\.6/);
    const opusTakeoverAuthor = digest('author', { harness: 'acp', provider_id: agy, provider_device_id: build, model: alias, effort: 'high', source_kind: 'device' });
    assert.throws(() => verifyAuthor(run('主控', lead), '界面', opusTakeoverAuthor, 'author', { takeover: true }), /Opus 5\.6/);
  }
});

test('同框架不等于有原生 Opus 的失败改派权', () => {
  const item = 'PraiseZhu/ai-workspace#759';
  const failure = JSON.stringify({ item, model_group: 'praise-write-logic',
    ok: false, created: false, code: 'AGENT_NOT_READY' });
  const route = { harness: 'cc', model: 'claude-opus-5-5', provider: 'anthropic', effort: 'high' };
  const retry = actual => dispatchGroup(actual, '逻辑', { item, logicFailed: true, failure });
  assert.equal(retry(route), 'praise-write-ui');
  for (const change of [{ model: 'claude-sonnet-5-6' }, { provider: 'xd' }, { harness: 'acp' }]) {
    assert.throws(() => retry({ ...route, ...change }), /仅原生 Opus/);
  }
});

test('手填单号、试点标记和合成回执不能开通主控或 BUILD', t => {
  const { lead, build } = fixture(t);
  for (const [role, device, effort] of [['主控', lead, 'high'], ['BUILD', build, 'xhigh']]) {
    assert.equal(run(role, device).model, 'claude-opus-5-5');
    const raw = JSON.stringify({ ok: true, session_id: 'test', pilot: true,
      root: 'PraiseZhu/ai-workspace#758', current_route: {
        harness: 'claude-code', provider_id: 'anthropic', provider_device_id: device,
        model: 'claude-sonnet-5-6', effort, source_kind: 'device',
      } });
    assert.throws(() => controller(raw, 'test', role), /实际引擎、来源、型号和强度/);
  }
});

test('#1104 原生 BUILD 用 max 和 xhigh 直派并写章程得到同一请求与章程', t => {
  const dir = dirname(installBindings(t, { build: 'coordinator' }));
  const file = join(dir, 'issues.json');
  const raw = join(dir, 'charter.json');
  const root = `${REPO}#20`;
  const digest = (session_id, current_route) => JSON.stringify({ ok: true, session_id, current_route });
  const { routes } = JSON.parse(fs.readFileSync(new URL('../../../sync/model-groups.routes.json', import.meta.url), 'utf8'));
  const candidate = routes.find(r => r.id === 'praise-write-logic').candidates.find(c => c.agentKind === 'codex');
  const author = digest('author', { ...source('codex'), harness: 'codex', provider_id: candidate.providerId,
    model: candidate.model, effort: candidate.effort });
  function dispatch(effort) {
    fs.writeFileSync(file, JSON.stringify(standaloneFixture('> 独立 issue · 执行类型 逻辑')));
    const build = digest('coordinator', { ...source('cc', 'praise-build'), harness: 'claude-code',
      provider_id: 'anthropic', model: 'claude-opus-5-5', effort });
    const run = (script, ...args) => JSON.parse(execFileSync(process.execPath, [
      join(import.meta.dirname, script), ...args, '--build-session', 'coordinator', '--build-digest', build,
      '--kind', '逻辑', '--gh-fixture', file,
    ], { encoding: 'utf8' }));
    const request = run('../../build-accept/scripts/start.mjs', root, '--device', 'local',
      '--acceptor-session', 'local:build', '--user-words', '批准执行', '--now', '2027-01-01T00:00:00Z');
    assert.equal(request.model_group, 'praise-write-logic');
    const { charter } = parseBuildStart(request.message, 'a'.repeat(64) + '::author');
    assert.equal(charter.mode, 'direct');
    fs.writeFileSync(raw, JSON.stringify(charter));
    const result = run('../scripts/charter.mjs', 'write', '--root', root, '--json', raw, '--lead-digest', author);
    return { request, charter, result };
  }
  assert.deepEqual(dispatch('max'), dispatch('xhigh'));
});
