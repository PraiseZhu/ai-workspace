import test from 'node:test';
import assert from 'node:assert/strict';
import { assertIndependent } from '../scripts/lib/seat-check.mjs';

test('模型或 harness 任一相同都拦，真实型号缺失不猜', () => {
  const a = { harness: 'acp', model: 'gemini-4-neon' };
  assert.throws(() => assertIndependent(a, a), /model、harness/);
  assert.throws(() => assertIndependent(a, { ...a, harness: 'pi' }), /model 相同/);
  assert.throws(() => assertIndependent(a, { harness: 'Antigravity', model: 'carbon' }), /harness 相同/);
  assert.throws(() => assertIndependent({}, a), /get_task_digest/);
  assert.throws(() => assertIndependent(a, { harness: 'pi' }), /审查员/);
  assertIndependent(a, { harness: 'codex', model: 'gpt-6.3-astra' });
});
