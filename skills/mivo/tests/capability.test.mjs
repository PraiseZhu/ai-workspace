import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildCapabilityRecord, CAPABILITY_SCHEMA} from '../scripts/capability.mjs';
import {evaluateMediaPlan} from '../scripts/media-plan.mjs';

const cli = fileURLToPath(new URL('../scripts/capability.mjs', import.meta.url));
const sha = ch => ch.repeat(64);

function syntheticFullPlugin() {
  return {
    ok: true,
    version: '1.2.3',
    ghost: {
      id: 'mivo',
      namespace: 'xd',
      name: 'Mivo',
      tools: [
        {
          name: 'aigc_run',
          parameters: {
            type: 'object',
            properties: {
              version: {type: 'string', enum: ['GEMINI_NANO_BANANA_2_1', 'GEMINI_NANO_BANANA_3']},
              ratio: {type: 'string', enum: ['1:1', '9:16', '16:9']},
              count: {type: 'integer', minimum: 1, maximum: 4},
              visibility: {type: 'string', enum: ['private', 'team']},
              idempotencyKey: {type: 'string'},
              fee: {type: 'integer'},
              resources: {
                type: 'array',
                maxItems: 14,
                items: {
                  type: 'object',
                  properties: {
                    kind: {type: 'string', enum: ['asset']},
                    assetId: {type: 'string'},
                    role: {type: 'string', enum: ['master', 'subject', 'style', 'composition']},
                  },
                },
              },
            },
          },
        },
        {name: 'aigc_poll', parameters: {type: 'object', properties: {task_id: {type: 'string'}}}},
        {name: 'aigc_action', parameters: {type: 'object', properties: {resources: {type: 'array', maxItems: 1}}}},
      ],
    },
    ratios: ['1:1', '9:16', '16:9'],
    counts: [1, 2, 4],
  };
}

function syntheticFullReadback() {
  return {
    ok: true,
    result: {
      task_id: 'secret-task-id-999',
      status: 'succeeded',
      capability: 'mivo.image.nano',
      idempotencyKey: 'intent-secret-abc',
      visibility: 'private',
      billing: {fee: 2},
      effectiveSettings: {
        version: 'GEMINI_NANO_BANANA_2_1',
        ratio: '9:16',
        count: 1,
        refs: [
          {id: 'asset-secret-1', role: 'master', sha256: sha('1')},
          {id: 'asset-secret-2', role: 'style', sha256: sha('2')},
        ],
      },
      result: {
        media: [
          {
            kind: 'image',
            mimeType: 'image/png',
            bytes: 2048576,
            sha256: sha('a'),
            url: `cindy-media://blobs/${sha('a')}.png`,
            mivoOutput: {fileId: 'secret-file-id-001', accountId: 'secret-account'},
          },
        ],
      },
    },
  };
}

function syntheticGapPluginAndAbility() {
  const plugin = {
    ok: true,
    ghost: {
      id: 'mivo',
      namespace: 'xd',
      tools: [
        {
          name: 'aigc_run',
          parameters: {
            type: 'object',
            properties: {
              originNeed: {type: 'string'},
              prompt: {type: 'string'},
              extra: {type: 'string'},
              mediaType: {type: 'string', enum: ['image']},
              resources: {
                type: 'array',
                maxItems: 32,
                items: {type: 'object', properties: {kind: {type: 'string'}, role: {type: 'string'}}},
              },
            },
          },
        },
        {
          name: 'aigc_immediately',
          parameters: {
            type: 'object',
            properties: {
              resources: {type: 'array', maxItems: 32, items: {type: 'object', properties: {role: {type: 'string'}}}},
              params: {type: 'object', properties: {body: {type: 'object'}, resources: {type: 'object'}}},
            },
          },
        },
        {name: 'aigc_poll', parameters: {type: 'object', properties: {task_id: {type: 'string'}}}},
        {name: 'aigc_action', parameters: {type: 'object', properties: {resources: {type: 'array', maxItems: 1}}}},
      ],
    },
    runtimeStatus: {
      plugins: [{id: 'mivo', instanceId: '_ns__xd__mivo', version: '0.1.0'}],
    },
  };
  const ability = {
    ok: true,
    result: {
      id: 'mivo.image.nano',
      schema: {
        id: 'mivo.image.nano',
        request: {
          bodyTemplate: {modelFormat: {version: 'GEMINI_NANO_BANANA_2_1'}, payload: {imgRatio: '1:1', n: 1}},
          parameters: {
            '/payload/images': {type: 'string[]', maxItems: 14, maxItemsByVersion: {GEMINI_3_PRO_IMAGE: 10, GEMINI_NANO_BANANA_2_1: 14}},
            '/payload/imgRatio': {type: 'string', enumByVersion: {GEMINI_NANO_BANANA_2_1: ['1:1', '9:16', '16:9']}},
            '/payload/n': {type: 'integer', minimum: 1, maximum: 4},
          },
          resources: [{id: 'images', target: '/payload/images', mode: 'array', maxItems: 14}],
        },
      },
    },
  };
  const readback = {
    ok: true,
    result: {
      task_id: 'task-gap-001',
      status: 'succeeded',
      capability: 'mivo.image.nano',
      result: {
        media: [
          {
            kind: 'image',
            mimeType: 'image/jpeg',
            bytes: 1900000,
            sha256: sha('b'),
            url: `cindy-media://blobs/${sha('b')}.jpg`,
            mivoOutput: {fileId: 'file-gap-001', mivo_payload: {action: 'modal', content: {status: 'completed'}}},
          },
        ],
      },
    },
  };
  return {plugin, ability, readback};
}

test('SC2 synthetic full plugin + completed readback verifies all 9 items and leaks no raw IDs', () => {
  const rec = buildCapabilityRecord({
    plugin: syntheticFullPlugin(),
    readback: syntheticFullReadback(),
    verifiedAt: '2026-12-26T00:00:00Z',
  });
  assert.equal(rec.schema, CAPABILITY_SCHEMA);
  assert.equal(rec.namespace, 'xd');
  assert.equal(rec.pluginVersion, '1.2.3');
  assert.equal(rec.verifiedAt, '2026-12-26T00:00:00Z');
  for (const key of ['parameters', 'bindings', 'originals', 'readback', 'idempotency', 'visibility', 'roles', 'maxInputs', 'fee']) {
    assert.equal(rec.evidence[key].result, true, `${key} should be true`);
    assert.ok(rec.evidence[key].source.length > 0, `${key} should have source`);
  }
  assert.equal(rec.capability.maxInputs, 14);
  assert.deepEqual(rec.evidence.visibility.declared, ['private', 'team']);
  assert.deepEqual(rec.capability.visibility, ['private']);
  assert.deepEqual(rec.capability.roles, ['master', 'subject', 'style', 'composition']);
  assert.equal(rec.evidence.fee.value, 2);

  const serialized = JSON.stringify(rec);
  assert.doesNotMatch(serialized, /secret-task-id|intent-secret|asset-secret|secret-file-id|secret-account/);
  assert.doesNotMatch(serialized, new RegExp(sha('a')));
});

test('SC2 each of the 5 boolean capabilities turns unverified with explicit missing reason when readback omits its field', () => {
  // 1. parameters: missing ratio in readback
  {
    const rb = syntheticFullReadback();
    delete rb.result.effectiveSettings.ratio;
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.parameters.result, 'unverified');
    assert.match(rec.evidence.parameters.reason, /readback\.ratio/);
    assert.equal(rec.capability.parameters, 'unverified');
    assert.equal(rec.evidence.readback.result, 'unverified');
    assert.match(rec.evidence.readback.reason, /readback\.effective\.ratio/);
  }
  // 2. bindings: missing role on bound ref
  {
    const rb = syntheticFullReadback();
    delete rb.result.effectiveSettings.refs[0].role;
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.bindings.result, 'unverified');
    assert.match(rec.evidence.bindings.reason, /role\/slot/);
    assert.equal(rec.capability.bindings, 'unverified');
    assert.equal(rec.evidence.parameters.result, true);
  }
  // 3. originals: missing sha256 or preview-only media
  {
    const rb = syntheticFullReadback();
    delete rb.result.result.media[0].sha256;
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.originals.result, 'unverified');
    assert.match(rec.evidence.originals.reason, /sha256/);
    assert.equal(rec.capability.originals, 'unverified');
  }
  {
    const rb = syntheticFullReadback();
    rb.result.result.media[0].kind = 'preview';
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.originals.result, 'unverified');
    assert.match(rec.evidence.originals.reason, /preview|thumbnail/);
  }
  // 4. readback: missing refs/inputs array while version/ratio/count remain
  {
    const rb = syntheticFullReadback();
    delete rb.result.effectiveSettings.refs;
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.parameters.result, true);
    assert.equal(rec.evidence.readback.result, 'unverified');
    assert.match(rec.evidence.readback.reason, /refs\|inputs\|bindings/);
    assert.equal(rec.capability.readback, 'unverified');
  }
  // 5. idempotency: missing idempotencyKey in readback
  {
    const rb = syntheticFullReadback();
    delete rb.result.idempotencyKey;
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.idempotency.result, 'unverified');
    assert.match(rec.evidence.idempotency.reason, /idempotency/);
    assert.equal(rec.capability.idempotency, 'unverified');
    assert.equal(rec.evidence.parameters.result, true);
    assert.equal(rec.evidence.originals.result, true);
  }
  // Incomplete readback status invalidates all 5 booleans
  {
    const rb = syntheticFullReadback();
    rb.result.status = 'running';
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    for (const key of ['parameters', 'bindings', 'originals', 'readback', 'idempotency']) {
      assert.equal(rec.evidence[key].result, 'unverified', key);
      assert.match(rec.evidence[key].reason, /completed task readback/);
    }
  }
});

test('SC2 live-shaped Mivo gap profile marks originals & maxInputs true, unverified locks, unsupported visibility/roles/fee', () => {
  const {plugin, ability, readback} = syntheticGapPluginAndAbility();
  const rec = buildCapabilityRecord({plugin, ability, readback, verifiedAt: '2026-12-26T00:00:00Z'});
  assert.equal(rec.namespace, 'xd');
  assert.equal(rec.pluginVersion, '0.1.0');
  assert.equal(rec.evidence.originals.result, true);
  assert.equal(rec.evidence.maxInputs.result, true);
  assert.equal(rec.evidence.maxInputs.value, 14);
  for (const key of ['parameters', 'bindings', 'readback', 'idempotency']) {
    assert.equal(rec.evidence[key].result, 'unverified', key);
    assert.match(rec.evidence[key].reason, /missing /);
  }
  for (const key of ['visibility', 'roles', 'fee']) {
    assert.equal(rec.evidence[key].result, 'unsupported', key);
  }
  // Non-generation tool (aigc_action maxItems=1) must not pollute maxInputs
  assert.equal(rec.capability.maxInputs, 14);
});

test('SC2 CLI generates record file and version mismatch invalidates entire record in media-plan', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mivo-cap-test-'));
  try {
    const pluginPath = join(dir, 'plugin.json');
    const readbackPath = join(dir, 'readback.json');
    const outPath = join(dir, 'capability-record.json');
    writeFileSync(pluginPath, JSON.stringify(syntheticFullPlugin()));
    writeFileSync(readbackPath, JSON.stringify(syntheticFullReadback()));

    const run = spawnSync(process.execPath, [
      cli,
      '--plugin', pluginPath,
      '--readback', readbackPath,
      '--namespace', 'xd',
      '--plugin-version', '1.2.3',
      '--verified-at', '2026-12-26T00:00:00Z',
      '--out', outPath,
    ], {encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    for (const version of ['--v 8.2', '--niji 8']) {
      const flagged = spawnSync(process.execPath, [
        cli, '--plugin', pluginPath, '--readback', readbackPath, '--model-version', version,
      ], {encoding: 'utf8'});
      assert.equal(flagged.status, 0, flagged.stderr);
      assert.equal(JSON.parse(flagged.stdout).evidence.parameters.result, 'unverified');
    }
    const saved = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(saved.schema, CAPABILITY_SCHEMA);
    assert.equal(saved.pluginVersion, '1.2.3');

    const intent = {
      id: 'demo-multi',
      text: 'synthetic scene',
      task: 'multi',
      channel: 'chat',
      instance: 'mivo:xd',
      version: 'GEMINI_NANO_BANANA_2_1',
      refs: [
        {id: 'a1', number: 1, role: 'master', sha256: sha('1')},
        {id: 'a2', number: 2, role: 'style', sha256: sha('2')},
      ],
      boundary: 'keep subject',
      exactLogo: false,
      ratio: '9:16',
      count: 1,
      fee: 2,
      visibility: 'private',
      stop: 'preview',
      settings: {},
    };
    const matching = evaluateMediaPlan({
      schema: 'media-plan/v1',
      intent,
      capabilityFile: outPath,
      runtime: {namespace: 'xd', pluginVersion: '1.2.3'},
      state: {id: 'demo-multi', status: 'new'},
    });
    assert.equal(matching.action, 'inspect');
    assert.deepEqual(matching.differences, []);

    const stale = evaluateMediaPlan({
      schema: 'media-plan/v1',
      intent,
      capabilityFile: outPath,
      runtime: {namespace: 'xd', pluginVersion: '1.2.4'},
      state: {id: 'demo-multi', status: 'new'},
    });
    assert.equal(stale.action, 'stop');
    assert.equal(stale.plan, null);
    assert.ok(stale.differences.length >= 17);
    assert.ok(stale.differences.every(d => d.path.startsWith('capability.') && d.code === 'unverified'));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('SC2 generator extracts ratios/counts from generation tool params and rejects conflicts, request-only, preview representation, non-gen idempotency, and visibility mismatch', () => {
  // 1. Ratios & counts extracted from aigc_run params even without outer ratios/counts
  {
    const plugin = syntheticFullPlugin();
    delete plugin.ratios;
    delete plugin.counts;
    const rec = buildCapabilityRecord({plugin, readback: syntheticFullReadback(), verifiedAt: '2026-12-26T00:00:00Z'});
    assert.deepEqual(rec.capability.ratios, ['1:1', '9:16', '16:9']);
    assert.deepEqual(rec.capability.counts, [1, 2, 3, 4]);
  }
  // 2. Conflicting namespace or pluginVersion invalidates entire record instead of relabeling
  for (const args of [
    {pluginVersion: '9.9.9'},
    {namespace: 'local'},
    {task: 'edit'},
    {modelVersion: 'GEMINI_3_PRO_IMAGE'},
  ]) {
    const rec = buildCapabilityRecord({
      plugin: syntheticFullPlugin(),
      readback: syntheticFullReadback(),
      verifiedAt: '2026-12-26T00:00:00Z',
      ...args,
    });
    assert.equal(rec.pluginVersion, null);
    for (const key of ['parameters', 'bindings', 'originals', 'readback', 'idempotency', 'visibility', 'roles', 'maxInputs', 'fee']) {
      assert.equal(rec.evidence[key].result, 'unverified', `${JSON.stringify(args)} -> ${key}`);
      assert.match(rec.evidence[key].reason, /conflicting/);
    }
  }
  // 3. Request-side snapshot must not count as effective settings
  {
    const rb = syntheticFullReadback();
    rb.result.request = rb.result.effectiveSettings;
    delete rb.result.effectiveSettings;
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.parameters.result, 'unverified');
    assert.equal(rec.evidence.bindings.result, 'unverified');
    assert.equal(rec.evidence.readback.result, 'unverified');
  }
  // 4. representation='preview' must fail originals
  {
    const rb = syntheticFullReadback();
    rb.result.result.media[0].representation = 'preview';
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.originals.result, 'unverified');
    assert.match(rec.evidence.originals.reason, /preview|thumbnail/);
  }
  // 5. Idempotency parameter on non-generation tool (aigc_poll) or mismatched key name must stay unverified
  {
    const plugin = syntheticFullPlugin();
    delete plugin.ghost.tools[0].parameters.properties.idempotencyKey;
    plugin.ghost.tools[1].parameters.properties.idempotencyKey = {type: 'string'};
    const rec = buildCapabilityRecord({plugin, readback: syntheticFullReadback(), verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.idempotency.result, 'unverified');
  }
  {
    const rb = syntheticFullReadback();
    delete rb.result.idempotencyKey;
    rb.result.intentId = 'intent-secret-abc';
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.idempotency.result, 'unverified');
  }
  // 6. Contradictory readback visibility ('public' vs declared ['private','team']) must stay unverified
  {
    const rb = syntheticFullReadback();
    rb.result.visibility = 'public';
    const rec = buildCapabilityRecord({plugin: syntheticFullPlugin(), readback: rb, verifiedAt: '2026-12-26T00:00:00Z'});
    assert.equal(rec.evidence.visibility.result, 'unverified');
    assert.deepEqual(rec.capability.visibility, []);
    assert.match(rec.evidence.visibility.reason, /contradicts/);
  }
});

test('SC2 conflicting declarations cannot supply missing proof across sources or tools', async t => {
  const cases = [
    ['instance namespace', 'parameters', o => { o.instance = 'mivo:local'; }],
    ['outer version', 'parameters', o => { o.plugin.runtimeVersion = '0.9'; }],
    ['nested version', 'parameters', o => { o.plugin.ghost.version = '0.9'; }],
    ['task override', 'parameters', (o, p, r) => {
      delete r.capability;
      o.plugin.ghost.task = 'edit';
      o.task = 'multi';
    }],
    ['wrong ability', 'visibility', (o, p) => {
      delete p.visibility;
      o.ability = {result: {id: 'mivo.image.gpt', schema: {request: {parameters: {
        '/payload/visibility': {enum: ['private']},
      }}}}};
    }],
    ['version enum', 'parameters', (o, p) => { p.version.enum = ['other']; }],
    ['ratio intersection', 'parameters', (o, p) => { p.ratio.enum = ['1:1']; }],
    ['count intersection', 'parameters', (o, p) => { p.count.minimum = 2; }],
    ['body without locks', 'parameters', (o, p) => {
      o.plugin.ghost.tools[0].name = 'aigc_immediately';
      delete p.version;
      delete p.ratio;
      delete p.count;
      p.params = {properties: {body: {type: 'object'}}};
      o.ability = {id: 'mivo.image.nano', request: {parameters: {'/payload/images': {maxItems: 14}}}};
    }],
    ['split tools', 'idempotency', (o, p) => {
      delete p.idempotencyKey;
      o.plugin.ghost.tools.push({name: 'aigc_immediately', parameters: {properties: {idempotencyKey: {type: 'string'}}}});
    }],
    ['visibility declarations', 'visibility', (o, p) => {
      p.visibility.enum = ['public'];
      o.ability = {id: 'mivo.image.nano', request: {parameters: {'/visibility': {enum: ['private']}}}};
    }],
    ['visibility readback', 'visibility', (o, p, r) => { r.effectiveSettings.visibility = 'public'; }],
    ['private request returned public', 'visibility', (o, p, r) => {
      p.visibility.enum = ['private', 'public'];
      r.request = {visibility: 'private'};
      r.visibility = 'public';
    }],
    ['historical fee only', 'fee', (o, p) => { delete p.fee; }],
    ['fixed price conflict', 'fee', (o, p) => { p.fee.const = 3; }],
    ['key mismatch', 'idempotency', (o, p, r) => { r.request = {idempotencyKey: 'different'}; }],
    ['invalid locator', 'originals', (o, p, r) => {
      const media = r.result.media[0];
      delete media.url;
      delete media.mivoOutput;
      media.originalUrl = 'invalid';
    }],
  ];
  for (const [name, field, change] of cases) {
    await t.test(name, () => {
      const input = {plugin: syntheticFullPlugin(), readback: syntheticFullReadback()};
      change(input, input.plugin.ghost.tools[0].parameters.properties, input.readback.result);
      const rec = buildCapabilityRecord(input);
      assert.notEqual(rec.evidence[field].result, true);
      assert.ok(rec.evidence[field].reason);
    });
  }
});

test('SC2 a mode limit narrows the general image limit', () => {
  const plugin = syntheticFullPlugin();
  const readback = syntheticFullReadback();
  readback.result.capability = 'mivo.image.midjourney';
  Object.assign(readback.result.effectiveSettings, {version: '8.2', action: 'imagine'});
  plugin.ghost.tools[0].parameters.properties.version.enum = ['8.2'];
  const ability = {id: readback.result.capability, request: {parameters: {
    '/payload/images': {maxItems: 5, limitsByMode: {imagine: {max: 1}, blend: {max: 5}}},
  }}};
  const rec = buildCapabilityRecord({plugin, readback, ability});
  assert.equal(rec.evidence.maxInputs.value, 1);
  assert.equal(rec.capability.maxInputs, 1);
  readback.result.effectiveSettings.action = 'blend';
  assert.equal(buildCapabilityRecord({plugin, readback, ability}).capability.maxInputs, 1);
});

test('SC2 only declared, consistent prices and matching request keys are evidence', () => {
  const cases = [
    ['fee', (p, r) => { r.fee = 0; }],
    ['fee', (p, r) => { r.actual = {fee: 0}; }],
    ['fee', (p, r) => { r.request = {fee: 0}; }],
    ['fee', (p, r) => { r.billing.cost = 3; }],
    ['fee', p => { p.fee.minimum = 3; }],
    ['fee', p => { p.fee.exclusiveMinimum = 2; }],
    ['fee', (p, r) => { r.settings = {fee: 0}; }],
    ['parameters', (p, r) => { r.actual = {count: 4}; }],
    ['visibility', (p, r) => { r.effectiveParams = {visibility: 'public'}; }],
    ['visibility', p => { p.visibility.const = 'public'; }],
    ['bindings', (p, r) => { r.effectiveSettings.refs[0].role = 'unknown'; }],
    ['idempotency', (p, r) => { r.settings = {intentId: 'other'}; }],
    ['fee', p => { p.fee.enum = [3, 5]; }],
    ['fee', (p, r, input) => { input.ability = {id: r.capability, pricing: {fee: 3}, request: {}}; }],
    ['idempotency', (p, r) => {
      p.intentId = {type: 'string'};
      r.request = {idempotencyKey: 'one'};
      delete r.idempotencyKey;
      r.intentId = 'two';
    }],
    ['parameters', (p, r, input) => { input.readback.namespace = 'local'; }],
    ['parameters', (p, r) => { r.runtimeVersion = 'old'; }],
    ['parameters', (p, r, input) => { input.instance = 'mivo-test:local'; }],
  ];
  for (const [field, change] of cases) {
    const input = {plugin: syntheticFullPlugin(), readback: syntheticFullReadback()};
    change(input.plugin.ghost.tools[0].parameters.properties, input.readback.result, input);
    assert.notEqual(buildCapabilityRecord(input).evidence[field].result, true, String(change));
  }
});

test('SC2 readback narrows visibility, role slots and fee scope', () => {
  const plugin = syntheticFullPlugin();
  const readback = syntheticFullReadback();
  const ability = {id: readback.result.capability, request: {resources: [{id: 'master'}]}};
  readback.result.visibility = 'team';
  const evidence = buildCapabilityRecord({plugin, readback, ability}).evidence;
  assert.deepEqual(evidence.visibility.value, ['team']);
  assert.deepEqual(evidence.roles.value, ['master']);
  assert.equal(evidence.fee.count, 1);
  readback.result.effectiveSettings.count = 4;
  readback.result.billing = {unitPrice: 2};
  const fee = buildCapabilityRecord({plugin, readback, ability}).evidence.fee;
  assert.equal(fee.value, 8);
  assert.equal(fee.count, 4);
});

test('SC2 bindings require a shared declared role even when no roles survive', () => {
  const plugin = syntheticFullPlugin();
  const readback = syntheticFullReadback();
  const ability = {id: readback.result.capability, request: {resources: [{id: 'mask'}]}};
  const props = plugin.ghost.tools[0].parameters.properties;
  for (const input of [{plugin, readback, ability}, {plugin, readback}]) {
    if (!input.ability) {
      delete props.resources.items.properties.role;
      props.bindings = {type: 'array'};
    }
    const rec = buildCapabilityRecord(input);
    assert.equal(rec.evidence.roles.result, 'unsupported');
    assert.equal(rec.evidence.bindings.result, 'unverified');
    assert.equal(rec.capability.bindings, 'unverified');
  }
});

test('SC2 a conflicting request or effective snapshot invalidates dependent evidence', () => {
  const plugin = syntheticFullPlugin();
  for (const source of ['request', 'actual', 'effectiveParams', 'params', 'settings']) {
    for (const conflict of [{version: 'other'}, {ratio: '1:1'}, {count: 4}, {payload: {n: 4}}]) {
      const readback = syntheticFullReadback();
      readback.result[source] = conflict;
      readback.result.billing = {unitPrice: 2};
      const rec = buildCapabilityRecord({plugin, readback});
      for (const field of ['parameters', 'readback']) {
        assert.equal(rec.evidence[field].result, 'unverified', source + '.' + field);
        assert.equal(rec.capability[field], 'unverified');
      }
      if (conflict.count || conflict.payload) {
        assert.equal(rec.evidence.fee.result, 'unverified');
        assert.equal(rec.evidence.fee.value, null);
        assert.equal(rec.evidence.fee.count, undefined);
      }
    }
  }
  const readback = syntheticFullReadback();
  readback.result.request = {version: readback.result.effectiveSettings.version, ratio: '9:16', count: 1};
  const rec = buildCapabilityRecord({plugin, readback});
  for (const field of ['parameters', 'readback', 'fee']) assert.equal(rec.evidence[field].result, true);
  delete readback.result.effectiveSettings.count;
  assert.equal(buildCapabilityRecord({plugin, readback}).evidence.parameters.result, 'unverified');
});

test('SC2 conflicting settings do not erase the presence of billing evidence', () => {
  const plugin = syntheticFullPlugin();
  delete plugin.ghost.tools[0].parameters.properties.fee;
  for (const source of ['billing', 'usage', 'actual']) {
    const readback = syntheticFullReadback();
    delete readback.result.billing;
    readback.result[source] = {unitPrice: 2};
    readback.result.request = {count: 4};
    const {fee} = buildCapabilityRecord({plugin, readback}).evidence;
    assert.equal(fee.result, 'unverified');
    assert.match(fee.source, /unitPrice/);
    assert.match(fee.reason, /consistent count/);
    assert.equal(fee.value, null);
  }
});

test('SC2 optional placeholders do not contradict complete effective settings', () => {
  const plugin = syntheticFullPlugin();
  const readback = syntheticFullReadback();
  const rb = readback.result;
  rb.request = {ratio: null, count: null, version: '   '};
  rb.actual = {payload: {n: null}, ratio: ''};
  const settings = rb.effectiveSettings;
  settings.modelFormat = {v: settings.version, niji: null};
  settings.size = '1080x1920';
  settings.n = ' ';
  const check = expected => {
    const {evidence} = buildCapabilityRecord({plugin, readback});
    for (const key of ['parameters', 'readback', 'fee']) assert.equal(evidence[key].result, expected, key);
  };
  check(true);
  settings.size = '1920x1080';
  check('unverified');
  settings.size = '1080x1920';
  settings.n = 4;
  check('unverified');
  settings.n = null;
  rb.request.count = 0;
  check('unverified');
  rb.request.count = 1;
  settings.count = null;
  check('unverified');
});

test('SC2 blank optional fields neither contradict nor prove visibility, deduplication or pricing', () => {
  const plugin = syntheticFullPlugin();
  const keys = ['visibility', 'idempotency', 'fee'];
  for (const blank of [null, '', '   ']) {
    const readback = syntheticFullReadback();
    const rb = readback.result;
    for (const path of ['request', 'actual', 'settings']) {
      rb[path] = {visibility: blank, idempotencyKey: blank, intentId: blank, fee: blank, unitPrice: blank};
    }
    const full = buildCapabilityRecord({plugin, readback});
    for (const key of keys) assert.equal(full.evidence[key].result, true, key);

    rb.visibility = rb.idempotencyKey = rb.billing.fee = blank;
    const missing = buildCapabilityRecord({plugin, readback});
    for (const key of keys) assert.equal(missing.evidence[key].result, 'unverified', key);
  }
  const readback = syntheticFullReadback();
  readback.result.request = {fee: 0, visibility: 'public', idempotencyKey: 'different'};
  const conflict = buildCapabilityRecord({plugin, readback});
  for (const key of keys) assert.equal(conflict.evidence[key].result, 'unverified', key);
});
