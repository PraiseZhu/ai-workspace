import assert from 'node:assert/strict';
import test from 'node:test';
import { validate } from '../schema.mjs';

const request = {
  version: 1, requestId: 'chat', projectKey: 'demo', intent: '修复',
  outputs: ['engineering'], restrictions: [], facts: {}, sourceRefs: ['fixture'],
};

test('SC2 v1 rejects missing, ambiguous and unsupported input without echoing data', () => {
  assert.deepEqual(validate(request), { ok: true });
  for (const key of Object.keys(request)) {
    const copy = { ...request };
    delete copy[key];
    assert.deepEqual(validate(copy), { ok: false, reason: 'missing_fields', missing: [key] });
  }
  for (const patch of [{ version: 2 }, { outputs: [] }, { outputs: ['a', 'a'] },
    { intent: ' ' }, { projectKey: null }, { requestedModes: 'qa' }, { facts: [] },
    { restrictions: [null] }, { sourceRefs: [] }, { PRIVATE: true }]) {
    const error = validate({ ...request, ...patch });
    assert.equal(error.ok, false);
    assert.deepEqual(Object.keys(error), ['ok', 'reason']);
  }
});
