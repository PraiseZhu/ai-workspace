import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  VIDEO_ROLES,
  assertVideoRoute,
  buildAllDispatchTemplates,
  buildDispatchTemplate,
} from '../scripts/lib/dispatch.mjs';
import { createTempEnv } from './fixtures/helpers.mjs';

test('SC9 all dispatch templates use video-* routes, never praise-*, no role sets effort (#338: director follows the route), director device from local-values', () => {
  const tmp = createTempEnv('vs-routes-');
  try {
    const localCfgPath = join(tmp.root, 'local-values.json');
    writeFileSync(
      localCfgPath,
      JSON.stringify(
        {
          device_ids: {
            'm4-pro': 'test-device-m4-001',
          },
        },
        null,
        2,
      ),
    );

    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: localCfgPath };
    const templates = buildAllDispatchTemplates(
      { codename: 'synth-film', mmdd: '1217', project_path: '/tmp/synth-film' },
      { env },
    );

    const roleNames = Object.keys(VIDEO_ROLES);
    assert.equal(Object.keys(templates).length, roleNames.length);
    assert.ok(roleNames.includes('lead'));
    assert.ok(roleNames.includes('qc'));
    assert.deepEqual(roleNames, ['lead', 'make', 'qc']);

    for (const [role, tpl] of Object.entries(templates)) {
      assert.ok(
        tpl.model_group.startsWith('video-'),
        `role ${role} model_group must start with video-, got ${tpl.model_group}`,
      );
      assert.equal(
        tpl.model_group.startsWith('praise-'),
        false,
        `role ${role} must not use praise-* route`,
      );
      assert.equal(tpl.effort, undefined, `role ${role} must not set effort; 档位以路由为准`);
      if (role === 'lead') {
        assert.equal(tpl.device, 'test-device-m4-001');
      }
    }

    assert.throws(() => assertVideoRoute('praise-write-logic'), /video-\*/);
  } finally {
    tmp.cleanup();
  }
});

test('SC9 building director template throws without fallback when device_ids["m4-pro"] is missing', () => {
  const tmp = createTempEnv('vs-routes-missing-');
  try {
    // Case 1: local-values exists but lacks device_ids["m4-pro"]
    const emptyCfg = join(tmp.root, 'empty-local-values.json');
    writeFileSync(emptyCfg, JSON.stringify({ device_ids: {} }), 'utf8');
    assert.throws(
      () =>
        buildDispatchTemplate(
          'lead',
          { codename: 'synth-film' },
          { env: { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: emptyCfg } },
        ),
      (err) => err.message.includes('device_ids["m4-pro"]'),
    );

    // Case 2: local-values file does not exist at all
    const missingCfg = join(tmp.root, 'nonexistent-local-values.json');
    assert.throws(
      () =>
        buildDispatchTemplate(
          'lead',
          { codename: 'synth-film' },
          { env: { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: missingCfg } },
        ),
      (err) => err.message.includes('device_ids["m4-pro"]'),
    );
  } finally {
    tmp.cleanup();
  }
});

import { chooseCrew, checkCrew } from '../scripts/lib/dispatch.mjs';

test('SC1 制作换 Neon 后只用 Muse 和 Opus，缺一等待', () => {
  const gpt = 'gpt-6.3-astra';
  assert.deepEqual(chooseCrew().qc.map(c => c.harness), ['acp', 'pi']);
  assert.deepEqual(chooseCrew().lead.map(c => c.harness), ['cc', 'acp']);
  const backup = chooseCrew([gpt]);
  assert.equal(backup.make.model, 'gemini-4-neon');
  assert.deepEqual(backup.qc.map(c => c.harness), ['pi']);
  assert.deepEqual(backup.lead.map(c => c.harness), ['cc']);
  for (const c of [backup.make, ...backup.qc, ...backup.lead]) assert.throws(() => chooseCrew([gpt, c.model]), /等待/);
});

test('SC2 真实回执缺失、撞车、换人均不接受', () => {
  const doc = (session_id, current_route) => ({ ok: true, session_id, current_route });
  const { make, qc, lead } = chooseCrew();
  const input = { make: doc('a', make), qc: doc('b', qc[0]), lead: doc('c', lead[0]) };
  const original = checkCrew(input);
  assert.throws(() => checkCrew({}), /get_task_digest/);
  assert.throws(() => checkCrew({ ...input, qc: doc('b', make) }, original), /撞车/);
  assert.throws(() => checkCrew({ ...input, make: doc('a', lead[1]) }), /撞车/);
  assert.throws(() => checkCrew({ ...input, qc: doc('b', qc[1]) }, original), /重新验片/);
  assert.throws(() => checkCrew({ ...input, lead: doc('d', lead[0]) }, original), /get_task_digest/);
});
