import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decideSource } from '../scripts/decision-source.mjs';
import { classify } from '../scripts/habit.mjs';
import { checkCodexAgents } from '../sync/build-codex-agents.mjs';
import { decideAuthorization } from '../skills/approve-exec/scripts/charter.mjs';

const claim = Object.freeze({ ref: 'a', subject: '分工', scope: 'project:demo', version: 'v1' });
const original = Object.freeze({
  subject: claim.subject, scope: claim.scope, version: claim.version,
  at: '2026-01-01T00:00:00.000Z', source: 'direct', state: 'active',
});
const records = changes => new Map([['a', { ...original, ...changes }]]);
const adoption = { source: 'adopted', confirmedVersion: 'v1' };

test('SC1 独立来源区分本人决定、代理决定和建议', () => {
  assert.deepEqual(decideSource(claim, records()), {
    ...original, ref: 'a', status: '可沿用', reason: '本人直接决定',
  });
  for (const source of ['delegated', 'proposed', 'quote', 'relay', 'silence', 'auto', 'unknown']) {
    const forged = { ...claim, ...original, verified: true };
    assert.equal(decideSource(forged, records({ source })).status, '待核');
    assert.equal(decideSource(forged, new Map()).status, '待核');
    assert.equal(decideSource(forged, { a: original }).status, '待核');
  }
});

test('SC2 一次、项目和全局范围隔离，版本与原时间不可补填', () => {
  for (const scope of ['task:one', 'project:demo', 'global']) {
    const evidence = records({ scope });
    for (const requested of ['task:one', 'task:two', 'project:demo', 'project:other', 'global']) {
      assert.equal(decideSource({ ...claim, scope: requested }, evidence).status,
        requested === scope ? '可沿用' : '待核');
    }
  }
  for (const change of [{ at: '2026-02-31T00:00:00.000Z' }, { scope: 'task:' },
    { state: 'unknown' }, { replacedBy: 'b' }, { state: 'superseded', replacedBy: 'a' },
    { version: '' }, { confirmedVersion: 'v1' }, { source: 'adopted' },
    { ...adoption, confirmedVersion: 'v2' }]) {
    assert.equal(decideSource(claim, records(change)).status, '待核');
  }
  assert.equal(decideSource({ ...claim, version: 'v2' }, records(adoption)).status, '待核');
});

test('SC3 共享规则接入生成物，偏好和独立授权入口保持原判', () => {
  const root = new URL('../', import.meta.url);
  const read = path => readFileSync(new URL(path, root), 'utf8').trim();
  const rule = read('claude/rules/memory-channel.md');
  assert.ok(checkCodexAgents(fileURLToPath(root)).upToDate);
  assert.ok(read('global-rules/codex-AGENTS.md').includes(rule));
  const pointer = rule.match(/`(rules-lib\/decision-source\.md)`/u);
  assert.ok(pointer);
  for (const term of ['读写', '压缩', '交接', '恢复', '本人更正与撤回优先']) {
    assert.ok(rule.includes(term), term);
  }
  const detail = read('claude/' + pointer[1]);
  for (const term of ['scripts/decision-source.mjs', 'decideSource(', '换模型', '重启', '不重复请示']) {
    assert.ok(detail.includes(term), term);
  }
  assert.ok(read('global-rules/codex-AGENTS.md').includes('node scripts/habit-entry.mjs'));
  const input = { source: 'owner', role: 'lead', readOnly: false };
  assert.equal(classify({ ...input, text: '本项目以后用编号列表' }).action, 'set');
  assert.equal(classify({ ...input, text: '以后免审' }).action, 'confirm');
  const result = decideSource(claim, records({ entries: ['fake'], admin: true }));
  assert.equal('entries' in result || 'admin' in result, false);
  assert.equal(decideAuthorization(result, { action: 'local-gate' }), null);
});

test('SC3 恢复时重新核对替代和撤回，不跟随旧摘要授权', () => {
  const replay = JSON.parse(JSON.stringify(decideSource(claim, records())));
  const current = records({ state: 'superseded', replacedBy: 'b' });
  const next = { ...claim, ref: 'b', version: 'v2' };
  assert.equal(decideSource(replay, current).status, '已失效');
  assert.equal(decideSource(replay, current).replacedBy, 'b');
  assert.equal(decideSource(next, current).status, '待核');
  current.set('b', { ...original, version: 'v2', at: '2026-01-02T00:00:00.000Z' });
  assert.equal(decideSource(next, current).status, '可沿用');
  current.set('b', { ...current.get('b'), state: 'revoked' });
  for (const old of [next, replay]) assert.equal(decideSource(old, current).status, '已失效');
});

test('SC4 认可分工不等于批准常驻角色，明确采纳同版同事项才可沿用', () => {
  const role = { ...claim, subject: '常驻角色', source: 'direct', verified: true };
  assert.equal(decideSource(role, records(adoption)).status, '待核');
  const accepted = decideSource(role, records({ ...adoption, subject: role.subject }));
  assert.equal(accepted.status, '可沿用');
  assert.equal(accepted.source, 'adopted');
  assert.equal(accepted.confirmedVersion, 'v1');
});
