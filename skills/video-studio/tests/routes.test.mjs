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

test('SC9 all dispatch templates use video-* routes, never praise-*, only director has persistent effort and device from local-values', () => {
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
    assert.ok(roleNames.includes('director'));
    assert.ok(roleNames.includes('qc'));
    assert.ok(roleNames.includes('qc-b'));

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
      if (role === 'director') {
        assert.equal(tpl.effort, 'persistent');
        assert.equal(tpl.device, 'test-device-m4-001');
      } else {
        assert.equal(
          tpl.effort,
          undefined,
          `non-director role ${role} must not set effort: persistent`,
        );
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
          'director',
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
          'director',
          { codename: 'synth-film' },
          { env: { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: missingCfg } },
        ),
      (err) => err.message.includes('device_ids["m4-pro"]'),
    );
  } finally {
    tmp.cleanup();
  }
});
