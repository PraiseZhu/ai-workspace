import test from 'node:test';
import assert from 'node:assert/strict';
import { assertIndependent, digestRoute, reviewSuffix, verifyCandidate } from '../scripts/lib/seat-check.mjs';

test('模型或 harness 任一相同都拦，真实型号缺失不猜', () => {
  const a = { harness: 'acp', model: 'gemini-4-neon' };
  assert.throws(() => assertIndependent(a, a), /model、harness/);
  assert.throws(() => assertIndependent(a, { ...a, harness: 'pi' }), /model 相同/);
  assert.throws(() => assertIndependent(a, { harness: 'Antigravity', model: 'carbon' }), /harness 相同/);
  assert.throws(() => assertIndependent({}, a), /get_task_digest/);
  assert.throws(() => assertIndependent(a, { harness: 'pi' }), /审查员/);
  assertIndependent(a, { harness: 'codex', model: 'gpt-6.3-astra' });
});

// 历史配对按频数脱敏，只保留两侧实际运行工具、模型。
const neon = { harness: 'acp', model: 'gemini-4-neon' };
const helium = { harness: 'acp', model: 'gemini-helium' };
const astra = { harness: 'codex', model: 'gpt-6.3-astra' };
const sol = { harness: 'codex', model: 'gpt-6.2-sol' };
const opus = { harness: 'claude-code', model: 'claude-opus-5-5' };
const next = { harness: 'cc', model: 'claude-opus-5-6' };

function replay(pairs) {
  const counts = { both: 0, harness: 0, independent: 0 };
  for (const [writer, other, n] of pairs) {
    for (let i = 0; i < n; i++) {
      try {
        assertIndependent(writer, other);
        counts.independent++;
      } catch (error) {
        if (error.message.includes('model、harness 相同')) counts.both++;
        else if (error.message.includes('harness 相同')) counts.harness++;
        else throw error;
      }
    }
  }
  return counts;
}

test('181 次审查，74 双重冲突、9 仅同运行工具、98 放行', () => {
  assert.deepEqual(replay([
    [neon, neon, 70], [astra, astra, 4], [sol, astra, 5], [helium, neon, 3],
    [{ ...opus, harness: 'acp' }, neon, 1], [opus, neon, 47], [astra, neon, 25],
    [neon, astra, 23], [opus, astra, 3],
  ]), { both: 74, harness: 9, independent: 98 });
});

test('27 次派工，4 双重冲突、5 仅同运行工具、18 放行', () => {
  assert.deepEqual(replay([
    [neon, neon, 4], [helium, neon, 5], [astra, neon, 15],
    [neon, next, 1], [helium, next, 1], [astra, next, 1],
  ]), { both: 4, harness: 5, independent: 18 });
  assert.throws(() => assertIndependent(opus, next), /harness 相同/);
});

test('空白或非字符串会话不能作为作者回执', () => {
  for (const session_id of [' ', ' author ', true, {}]) {
    assert.throws(() => digestRoute(JSON.stringify({ ok: true, session_id, current_route: astra }), '作者'), /真实会话/);
  }
});

test('#604 两种作者互换，标准和深审分别以 high、xhigh 为下限，轻审允许合规备用', () => {
  const fallback = { harness: 'pi', model: 'sample/flash', provider_id: 'sample', effort: 'max' };
  for (const [writer, reviewer] of [[neon, astra], [astra, neon]]) {
    assertIndependent(writer, reviewer);
    const suffix = reviewSuffix(writer);
    const actor = { ...reviewer, provider_id: 'fixture', effort: 'high' };
    for (const tier of ['', '-light', '-deep']) {
      const group = 'praise-review' + tier + suffix;
      const routes = [{ id: group, candidates: [actor, fallback].map(r => ({
        agentKind: r.harness, providerId: r.provider_id, model: r.model,
      })) }];
      const verify = route => verifyCandidate(route, group, routes);
      if (tier === '-light') verify(fallback);
      else assert.throws(() => verify(fallback), /排队/);
      if (tier === '-deep') assert.throws(() => verify(actor), /排队/);
      else verify(actor);
      verify({ ...actor, effort: 'xhigh' });
      assert.throws(() => verify({ ...actor, effort: undefined }));
      assert.throws(() => verify({ ...actor, provider_id: 'wrong' }));
    }
  }
});
