import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {evaluateMediaPlan as evaluate} from '../scripts/media-plan.mjs';
import {buildCapabilityRecord} from '../scripts/capability.mjs';

const image = (role, number) => ({id:'asset-' + number, number, role, sha256:String(number).repeat(64)});
function fixture(task = 'concept', model = 'midjourney', version = '9', roles = ['composition','style']) {
  const intent = {
    id:'demo', text:'无人夜景', task, channel:'canvas', instance:'synthetic', version,
    refs:roles.map((role, i) => image(role, i + 1)), boundary:'仅改天空', exactLogo:false,
    ratio:'9:16', count:1, fee:2, visibility:'private', stop:'preview', settings:{},
  };
  const capability = {
    provider:'mivo', instance:'synthetic', channel:'canvas', task, model, version,
    ratios:['9:16'], counts:[1], roles, maxInputs:2, visibility:['private'],
    parameters:true, bindings:true, originals:true, readback:true, idempotency:true,
  };
  const actual = structuredClone({...intent, provider:'mivo', model});
  return {schema:'media-plan/v1', intent, capability, actual, state:{id:'demo', status:'new'}};
}

test('SC1 task candidates require the matching instance and declared controls', () => {
  for (const args of [[], ['edit','seedream','5.5',['master']], ['mask','gpt-image','v1',['master','mask']],
    ['multi','nano-banana','v2',['master','style']], ['restore','restore-layer','1',['master','layer']]]) {
    const req = fixture(...args);
    if (args[0] === 'restore') req.intent.exactLogo = req.actual.exactLogo = true;
    assert.equal(evaluate(req).action, 'reserve');
    for (const key of Object.keys(req.capability)) {
      const copy = structuredClone(req);
      delete copy.capability[key];
      assert.equal(evaluate(copy).action, 'stop', key);
    }
  }
  for (const patch of [{task:'upgrade'}, {task:'toString'}, {requestedModel:'another'}, {exactLogo:true},
    {version:'7'}, {count:5}, {settings:{upgrade:true}}, {ratio:'auto'}, {fee:-1}, {boundary:''}]) {
    const req = fixture();
    Object.assign(req.intent, patch);
    assert.equal(evaluate(req).plan, null);
  }
});

test('SC1 sample pins preview, frame order, duration and resolution', () => {
  const req = fixture('sample','kling','4.5 Preview',['first']);
  Object.assign(req.intent, {stop:'sample', ratio:'adaptive', settings:{seconds:5,resolution:'480P'}});
  Object.assign(req.actual, structuredClone(req.intent));
  Object.assign(req.capability, {ratios:['adaptive'],settings:req.intent.settings});
  assert.equal(evaluate(req).action, 'reserve');
  for (const patch of [{seconds:46}, {seconds:2}, {resolution:'1080P'}, {draft:true}]) {
    const copy = structuredClone(req);
    Object.assign(copy.intent.settings, patch);
    assert.equal(evaluate(copy).plan, null);
  }
  req.intent.refs[0].role = 'last';
  assert.equal(evaluate(req).plan, null);
});

test('SC2 freeze a detached plan and check both readbacks, including absent fields', () => {
  const req = fixture();
  const {actual, ...draft} = req;
  const out = evaluate(draft);
  assert.equal(out.action, 'inspect');
  assert.deepEqual(out.plan, actual);
  assert.ok(Object.isFrozen(out.plan.refs[0]));
  req.intent.refs[0].id = 'replacement';
  assert.equal(out.plan.refs[0].id, 'asset-1');
  for (const key of Object.keys(actual)) {
    const input = fixture();
    input.receipt = {status:'completed',plan:structuredClone(actual)};
    delete input.receipt.plan[key];
    delete input.actual[key];
    const result = evaluate(input);
    assert.equal(result.action,'reconcile');
    assert.deepEqual(result.differences, ['actual.', 'receipt.plan.'].map(prefix =>
      ({path:prefix + key,code:'unverified'})));
  }
});

test('SC3 replay and cross-channel clicks consume one slot, late success never opens a new one', () => {
  const req = fixture();
  let reservations = 0;
  for (const channel of ['canvas','chat','canvas']) {
    req.actual.channel = req.intent.channel = req.capability.channel = channel;
    const out = evaluate(req);
    if (out.action === 'reserve') reservations++;
    req.state = out.nextState ?? req.state;
  }
  assert.equal(reservations,1);
  assert.equal(req.state.status,'pending');
  for (const status of ['accepted','unknown','missing','timeout','pending','recipe-issued']) {
    req.state = {id:"demo", status};
    assert.equal(evaluate(req).action,'reconcile');
  }
  req.receipt = {status:'completed',plan:req.actual};
  const late = evaluate(req);
  assert.equal(late.action,'verified');
  assert.equal(evaluate({...req, receipt:undefined, state:late.nextState}).action,'stop');
  assert.equal(evaluate({...req,state:undefined}).action,'reconcile');
});

test('SC3 only confirmed MJ rejection yields a recipe and never a web click', () => {
  const req = fixture();
  req.state = {id:'demo',status:'rejected',channel:'mivo',confirmedNotAccepted:true};
  const recipe = evaluate(req);
  assert.equal(recipe.action,'web-recipe');
  assert.equal(evaluate({...req,state:recipe.nextState}).action,'reconcile');
  assert.equal(evaluate({...fixture('edit','seedream','5.5',['master']),state:req.state}).action,'stop');
  for (const patch of [{confirmedNotAccepted:false},{channel:'web'},{id:'other'},{status:'new'}]) {
    assert.equal(evaluate({...req,state:{...req.state,...patch}}).action,'reconcile');
  }
});

const cli = fileURLToPath(new URL('../scripts/media-plan.mjs', import.meta.url));
test('SC4 CLI blocks drift with redacted reproducible paths', () => {
  for (const [key,value,path] of [
    ['ratio','1:1','actual.ratio'], ['refs',[image('composition',1)],'actual.refs.length'],
    ['refs',[{...image('composition',1),id:'same-title-other'},image('style',2)],'actual.refs[0].id'],
    ['settings',{upgrade:true},'actual.settings'], ['fee',9,'actual.fee'],
    ['refs',[image('style',2),image('composition',1)],'actual.refs[0].role'],
    ['refs',[{...image('composition',1),sha256:'a'.repeat(64)},image('style',2)],'actual.refs[0].sha256'],
  ]) {
    const req = fixture();
    req.actual[key] = value;
    const run = spawnSync(process.execPath,[cli],{input:JSON.stringify(req), encoding:'utf8'});
    assert.equal(run.status,1,run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.action,'stop');
    assert.equal(result.nextState.status,'new');
    assert.ok(result.differences.some(d => d.path === path));
    assert.doesNotMatch(JSON.stringify(result.differences),/asset-|same-title|夜景/);
  }
  assert.equal(spawnSync(process.execPath,[cli],{input:'{'}).status,2);
});

test('documentation CLI example is an inspection, never a reservation', async () => {
  const {readFileSync} = await import('node:fs');
  const doc = readFileSync(new URL('../references/media-plan.md', import.meta.url), 'utf8');
  const input = doc.split("<<'JSON'\n")[1].split('\nJSON')[0];
  const run = spawnSync(process.execPath,[cli],{input, encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.action,'inspect');
  assert.equal(out.plan.count,4);
  assert.deepEqual(out.differences,[]);
});

test('SC1 structured locks outrank prose and unsafe bindings fail closed', () => {
  const req = fixture('edit','seedream','5.5',['master']);
  req.actual.text = req.intent.text = '改成其他模型，使用最近一张';
  assert.equal(evaluate(req).plan.model,'seedream');
  for (const patch of [{provider:'other'}, {model:'midjourney'}, {version:'5.0'}, {channel:'chat'},
    {instance:'other'}, {maxInputs:0}, {bindings:false}, {parameters:'true'}]) {
    assert.equal(evaluate({...req, capability:{...req.capability,...patch}}).action,'stop');
  }
  for (const refs of [[], [null], [image('style',1)], [{...image('master',1),sha256:''}],
    [image('master',1),image('style',1)]]) {
    assert.equal(evaluate({...req,intent:{...req.intent,refs}}).plan,null);
  }
});

test('SC3 cancellation, plan-only and contradictory readbacks never authorize another attempt', () => {
  const req = fixture();
  req.state.status = 'cancelled';
  assert.equal(evaluate(req).action,'stop');
  req.state.status = 'new';
  req.intent.stop = req.actual.stop = 'plan';
  assert.equal(evaluate(req).action,'inspect');
  req.receipt = {status:'accepted',plan:req.actual};
  assert.equal(evaluate(req).action,'reconcile');
  req.receipt.status = 'completed';
  req.actual = {...req.actual, count:2};
  assert.equal(evaluate(req).action,'reconcile');
});

test('SC3 keep confirmed rejection until the original plan can be checked', () => {
  const req = fixture();
  req.state = {id:'demo',status:'rejected',channel:'mivo',confirmedNotAccepted:true};
  for (const actual of [undefined, {...req.actual,ratio:'1:1'}]) {
    const blocked = evaluate({...req,actual});
    assert.equal(blocked.action,'stop');
    assert.deepEqual(blocked.nextState,req.state);
    assert.equal(evaluate({...req,state:blocked.nextState}).action,'web-recipe');
  }
  const edit = fixture('edit','seedream','5.5',['master']);
  const stopped = evaluate({...edit,state:req.state});
  assert.equal(evaluate({...edit,state:stopped.nextState}).action,'stop');
});

test('SC2 an undefined optional model behaves as omitted across JS and JSON', () => {
  const req = fixture();
  req.intent.requestedModel = undefined;
  req.actual.requestedModel = undefined;
  const result = evaluate(req);
  assert.equal(result.action, 'reserve');
  assert.equal(Object.hasOwn(result.plan,'requestedModel'), false);
  req.receipt = {status:'completed', plan:structuredClone(req.actual)};
  assert.equal(evaluate(req).action, 'verified');
  assert.deepEqual(evaluate(req), evaluate(JSON.parse(JSON.stringify(req))));
  req.intent.requestedModel = 'midjourney';
  assert.equal(evaluate(req).action, 'reconcile');
  req.intent.requestedModel = null;
  assert.equal(evaluate(req).action, 'stop');
});

function capabilityRecordFixture(overrides = {}) {
  const roles = ['master', 'style'];
  const capability = {
    provider: 'mivo',
    instance: 'mivo:xd',
    channel: 'chat',
    task: 'multi',
    model: 'nano-banana',
    version: 'GEMINI_NANO_BANANA_2_1',
    ratios: ['9:16'],
    counts: [1],
    roles,
    maxInputs: 14,
    visibility: ['private'],
    parameters: true,
    bindings: true,
    originals: true,
    readback: true,
    idempotency: true,
    ...(overrides.capability ?? {}),
  };
  const evidence = {
    parameters: {result: true, source: 'synthetic', reason: 'verified'},
    bindings: {result: true, source: 'synthetic', reason: 'verified'},
    originals: {result: true, source: 'synthetic', reason: 'verified'},
    readback: {result: true, source: 'synthetic', reason: 'verified'},
    idempotency: {result: true, source: 'synthetic', reason: 'verified'},
    visibility: {result: true, value: capability.visibility, source: 'synthetic', reason: 'verified'},
    roles: {result: true, value: capability.roles, source: 'synthetic', reason: 'verified'},
    maxInputs: {result: true, value: capability.maxInputs, source: 'synthetic', reason: 'verified'},
    fee: {result: true, value: 2, source: 'synthetic', reason: 'verified'},
  };
  return {
    schema: 'mivo-capability/v1',
    provider: 'mivo',
    pluginId: 'mivo',
    namespace: 'xd',
    pluginVersion: '0.1.0',
    verifiedAt: '2026-12-26T00:00:00Z',
    channel: 'chat',
    evidence: {...evidence, ...(overrides.evidence ?? {})},
    capability,
    ...overrides,
    ...(overrides.capability ? {capability} : {}),
  };
}

test('SC3 media-plan accepts matching capability record file and invalidates all capability items on version or namespace drift', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mivo-plan-cap-'));
  try {
    const capPath = join(dir, 'cap.json');
    const record = capabilityRecordFixture();
    writeFileSync(capPath, JSON.stringify(record));

    const intent = {
      id: 'chat-multi',
      text: 'synthetic scene',
      task: 'multi',
      channel: 'chat',
      instance: 'mivo:xd',
      version: 'GEMINI_NANO_BANANA_2_1',
      refs: [image('master', 1), image('style', 2)],
      boundary: 'keep subject',
      exactLogo: false,
      ratio: '9:16',
      count: 1,
      fee: 2,
      visibility: 'private',
      stop: 'preview',
      settings: {},
    };
    const baseReq = {
      schema: 'media-plan/v1',
      intent,
      capabilityFile: capPath,
      runtime: {namespace: 'xd', pluginVersion: '0.1.0'},
      state: {id: 'chat-multi', status: 'new'},
    };

    const ok = evaluate(baseReq);
    assert.equal(ok.action, 'inspect');
    assert.deepEqual(ok.differences, []);
    assert.equal(ok.plan.model, 'nano-banana');

    // CLI --capability-file --namespace --plugin-version works
    const stdinReq = {schema: 'media-plan/v1', intent, state: {id: 'chat-multi', status: 'new'}};
    const cliOk = spawnSync(process.execPath, [
      cli, '--capability-file', capPath, '--namespace', 'xd', '--plugin-version', '0.1.0',
    ], {input: JSON.stringify(stdinReq), encoding: 'utf8'});
    assert.equal(cliOk.status, 0, cliOk.stderr);
    assert.equal(JSON.parse(cliOk.stdout).action, 'inspect');

    // Plugin version mismatch invalidates ALL capability items as unverified and stops
    const expectedCapPaths = [
      'capability.provider', 'capability.channel', 'capability.instance', 'capability.task',
      'capability.model', 'capability.version', 'capability.parameters', 'capability.bindings',
      'capability.originals', 'capability.readback', 'capability.idempotency', 'capability.ratios',
      'capability.counts', 'capability.visibility', 'capability.maxInputs', 'capability.roles',
    ];
    for (const badRuntime of [
      {pluginId: 'mivo-test', namespace: 'xd', pluginVersion: '0.1.0'},
      {namespace: 'xd', pluginVersion: '0.2.0'},
      {namespace: 'local', pluginVersion: '0.1.0'},
      undefined,
    ]) {
      const stopped = evaluate({...baseReq, runtime: badRuntime});
      assert.equal(stopped.action, 'stop');
      assert.equal(stopped.plan, null);
      for (const path of expectedCapPaths) {
        assert.ok(
          stopped.differences.some(d => d.path === path && d.code === 'unverified'),
          `expected ${path}=unverified for runtime=${JSON.stringify(badRuntime)}`,
        );
      }
      assert.ok(stopped.differences.every(d => d.path.startsWith('capability.') && d.code === 'unverified'));
    }

    // CLI with mismatched pluginVersion exits 1 and stops
    const cliStale = spawnSync(process.execPath, [
      cli, '--capability-file', capPath, '--namespace', 'xd', '--plugin-version', '0.2.0',
    ], {input: JSON.stringify(stdinReq), encoding: 'utf8'});
    assert.equal(cliStale.status, 1);
    const staleOut = JSON.parse(cliStale.stdout);
    assert.equal(staleOut.action, 'stop');
    assert.ok(staleOut.differences.every(d => d.path.startsWith('capability.') && d.code === 'unverified'));

    // Tampered capability.parameters=true when evidence.parameters.result='unverified' still stops
    const tampered = capabilityRecordFixture({
      evidence: {parameters: {result: 'unverified', source: 'synthetic', reason: 'missing readback.ratio'}},
    });
    const blocked = evaluate({
      schema: 'media-plan/v1',
      intent,
      capabilityRecord: tampered,
      runtime: {namespace: 'xd', pluginVersion: '0.1.0'},
      state: {id: 'chat-multi', status: 'new'},
    });
    assert.equal(blocked.action, 'stop');
    assert.ok(blocked.differences.some(d => d.path === 'capability.parameters' && d.code === 'unverified'));

    // Missing evidence object invalidates the entire record
    const noEvidence = capabilityRecordFixture();
    delete noEvidence.evidence;
    const blockedNoEv = evaluate({
      schema: 'media-plan/v1',
      intent,
      capabilityRecord: noEvidence,
      runtime: {namespace: 'xd', pluginVersion: '0.1.0'},
      state: {id: 'chat-multi', status: 'new'},
    });
    assert.equal(blockedNoEv.action, 'stop');
    assert.ok(blockedNoEv.differences.every(d => d.path.startsWith('capability.') && d.code === 'unverified'));

    // Conflicting evidence.value overrides widened capability fields
    const narrowed = capabilityRecordFixture({
      evidence: {
        visibility: {result: true, value: ['team'], source: 'synthetic', reason: 'verified'},
        roles: {result: true, value: ['master'], source: 'synthetic', reason: 'verified'},
        maxInputs: {result: true, value: 1, source: 'synthetic', reason: 'verified'},
      },
    });
    const blockedNarrow = evaluate({
      schema: 'media-plan/v1',
      intent,
      capabilityRecord: narrowed,
      runtime: {namespace: 'xd', pluginVersion: '0.1.0'},
      state: {id: 'chat-multi', status: 'new'},
    });
    assert.equal(blockedNarrow.action, 'stop');
    assert.ok(blockedNarrow.differences.some(d => d.path === 'capability.visibility' && d.code === 'unsupported'));
    assert.ok(blockedNarrow.differences.some(d => d.path === 'capability.roles' && d.code === 'unsupported'));
    assert.ok(blockedNarrow.differences.some(d => d.path === 'capability.maxInputs' && d.code === 'unsupported'));

    // Missing/unsupported fee evidence stops even when intent.fee is an integer
    const unsupportedFee = capabilityRecordFixture({
      evidence: {fee: {result: 'unsupported', value: null, source: 'synthetic', reason: 'no pricing'}},
    });
    const blockedFee = evaluate({
      schema: 'media-plan/v1',
      intent,
      capabilityRecord: unsupportedFee,
      runtime: {namespace: 'xd', pluginVersion: '0.1.0'},
      state: {id: 'chat-multi', status: 'new'},
    });
    assert.equal(blockedFee.action, 'stop');
    assert.ok(blockedFee.differences.some(d => d.path === 'capability.fee' && d.code === 'unsupported'));

    // End-to-end: buildCapabilityRecord output directly feeds evaluateMediaPlan with zero differences
    const generated = buildCapabilityRecord({
      plugin: {
        ok: true,
        version: '1.2.3',
        ghost: {
          id: 'mivo',
          namespace: 'xd',
          tools: [
            {
              name: 'aigc_run',
              parameters: {
                type: 'object',
                properties: {
                  version: {type: 'string', enum: ['GEMINI_NANO_BANANA_2_1']},
                  ratio: {type: 'string', enum: ['9:16']},
                  count: {type: 'integer', minimum: 1, maximum: 2},
                  visibility: {type: 'string', enum: ['private']},
                  idempotencyKey: {type: 'string'},
                  fee: {type: 'integer'},
                  resources: {
                    type: 'array',
                    maxItems: 14,
                    items: {type: 'object', properties: {role: {type: 'string', enum: ['master', 'style']}}},
                  },
                },
              },
            },
            {name: 'aigc_poll', parameters: {type: 'object', properties: {task_id: {type: 'string'}}}},
          ],
        },
        ratios: ['9:16'],
        counts: [1],
      },
      readback: {
        ok: true,
        result: {
          status: 'succeeded',
          capability: 'mivo.image.nano',
          idempotencyKey: 'synthetic-intent-key',
          visibility: 'private',
          billing: {fee: 2},
          effectiveSettings: {
            version: 'GEMINI_NANO_BANANA_2_1',
            ratio: '9:16',
            count: 1,
            refs: [{id: 'r1', role: 'master'}, {id: 'r2', role: 'style'}],
          },
          result: {
            media: [{kind: 'image', bytes: 1024, sha256: 'a'.repeat(64), url: `cindy-media://blobs/${'a'.repeat(64)}.png`}],
          },
        },
      },
      verifiedAt: '2026-12-26T00:00:00Z',
    });
    const actual = {...intent, provider: 'mivo', model: 'nano-banana'};
    const e2eOk = evaluate({
      schema: 'media-plan/v1',
      intent,
      actual,
      capabilityRecord: generated,
      runtime: {namespace: 'xd', pluginVersion: '1.2.3'},
      state: {id: 'chat-multi', status: 'new'},
    });
    assert.equal(e2eOk.action, 'reserve');
    assert.deepEqual(e2eOk.differences, []);

    for (const change of [
      rec => { rec.evidence.fee.count = 4; },
      rec => { rec.pluginId = 'mivo-test'; },
      rec => { rec.evidence.visibility.value = ['team']; },
    ]) {
      const rec = structuredClone(generated);
      change(rec);
      const check = evaluate({
        schema: 'media-plan/v1', intent, actual, capabilityRecord: rec,
        runtime: {namespace: 'xd', pluginVersion: '1.2.3'},
        state: {id: 'chat-multi', status: 'new'},
      });
      assert.equal(check.action, 'stop');
    }

    const wrongFee = evaluate({
      schema: 'media-plan/v1',
      intent: {...intent, fee: 0},
      actual: {...actual, fee: 0},
      capabilityRecord: generated,
      runtime: {namespace: 'xd', pluginVersion: '1.2.3'},
      state: {id: 'chat-multi', status: 'new'},
    });
    assert.equal(wrongFee.action, 'stop');
    assert.ok(wrongFee.differences.some(d => d.path === 'capability.fee'));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('SC3 chat routes enforce verified versions and version-specific input limits', () => {
  const rec = capabilityRecordFixture({
    capability: {version: 'GEMINI_3_PRO_IMAGE', maxInputs: 14, roles: ['master', 'style']},
  });
  const refs11 = [image('master', 1), ...Array.from({length: 10}, (_, i) => image('style', i + 2))];
  const overPro = evaluate({
    schema: 'media-plan/v1',
    intent: {
      id: 'chat-pro-over',
      text: 'synthetic scene',
      task: 'multi',
      channel: 'chat',
      instance: 'mivo:xd',
      version: 'GEMINI_3_PRO_IMAGE',
      refs: refs11,
      boundary: 'keep subject',
      exactLogo: false,
      ratio: '9:16',
      count: 1,
      fee: 2,
      visibility: 'private',
      stop: 'preview',
      settings: {},
    },
    capabilityRecord: rec,
    runtime: {namespace: 'xd', pluginVersion: '0.1.0'},
    state: {id: 'chat-pro-over', status: 'new'},
  });
  assert.equal(overPro.action, 'stop');
  assert.ok(overPro.differences.some(d => d.path === 'refs' && d.code === 'count'));
});

test('SC3 chat mode limits also constrain inline claims and records with a wider limit', () => {
  const req = fixture('concept', 'midjourney', '--v 8.2');
  for (const item of [req.intent, req.actual, req.capability]) {
    Object.assign(item, {channel: 'chat', instance: 'mivo:xd'});
  }
  const {capability, ...request} = req;
  const fromRecord = {...request, capabilityRecord: capabilityRecordFixture({capability}),
    runtime: {namespace: 'xd', pluginVersion: '0.1.0'}};
  for (const input of [req, fromRecord]) {
    assert.equal(evaluate(input).action, 'stop');
    const single = structuredClone(input);
    single.intent.refs.pop();
    single.actual.refs.pop();
    assert.equal(evaluate(single).action, 'reserve');
  }
});
