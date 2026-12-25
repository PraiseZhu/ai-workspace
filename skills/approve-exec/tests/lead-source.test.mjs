import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { controller, verifyAuthor } from '../scripts/lib/lead-route.mjs';
import { installBindings } from './lead-fixture.mjs';

// 在独立测试进程中替换路由定义，覆盖迁移前后两种布局，不改仓库配置。
function fixture(t) {
  const file = installBindings(t);
  const build = '1'.repeat(64);
  const lead = '2'.repeat(64);
  fs.writeFileSync(file, JSON.stringify({ device_ids: { first: build, second: lead } }));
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

function run(role, device) {
  const digest = JSON.stringify({ ok: true, session_id: 'test', current_route: {
    harness: 'claude-code', provider_id: 'anthropic', model: 'claude-opus-5-5',
    effort: role === 'BUILD' ? 'xhigh' : 'high', provider_device_id: device, source_kind: 'device',
  } });
  return controller(digest, 'test', role);
}

test('BUILD 只认自身来源，主控专属设备不能反向借用', t => {
  const { build, lead } = fixture(t);
  assert.equal(run('BUILD', build).effort, 'xhigh');
  assert.throws(() => run('BUILD', lead), /来源/);
  for (const role of ['主控', '独立单主控']) assert.equal(run(role, lead).effort, 'high');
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
  for (const role of ['主控', '独立单主控']) {
    assert.throws(() => run(role, build), /来源/);
    assert.equal(run(role, lead).harness, 'cc');
  }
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
  assert.throws(() => author({ effort: 'xhigh' }), /来源/);
  assert.throws(() => author({ provider_device_id: lead }), /来源/);
  spec.routes[2].candidates[0].model = 'other';
  assert.throws(() => author({}), /来源/);
});
