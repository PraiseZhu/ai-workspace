import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// verify-pr invokes node --test directly. Route it through the same isolated
// runner before loading the board adapter or exercising any fixtures.
if (!process.env.RUN_MJS_FAKE_HOME) {
  test('SC6 run the complete intake suite in isolation', () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const runner = fileURLToPath(new URL('../../../scripts/test/run.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [runner, fileURLToPath(import.meta.url)], {
      env, encoding: 'utf8', timeout: 30000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.match(child.stdout, /SC4 R01 development/);
    assert.match(child.stdout, /SC6 mandatory runner isolation/);
    assert.match(child.stdout, /skipped 0/);
  });
} else {
  await registerCases();
}

async function registerCases() {
  const { assess } = await import('../intake.mjs');
  const { validate } = await import('../schema.mjs');
  const { selectCandidates } = await import('../../../skills/build-accept/scripts/dispatch.mjs');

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


  // Synthetic original entry. No live lookups, no inferred grants.
  function snapshot(input, patch = {}) {
    return {
      requestId: input.requestId, projectKey: input.projectKey, revision: 1,
      target: 'repo', targetVersion: 'v2', operation: 'export-fix', unique: true,
      current: true, owner: null, claimChecked: true, receipt: 'unsent',
      intent: input.intent, outputs: input.outputs, allowed: ['engineering'], restrictions: [],
      ...patch,
    };
  }

  function run(patch = {}, state = {}) {
    const input = { ...request, ...patch };
    return assess(input, [snapshot(input, state)]);
  }

  function board(title, labels = []) {
    return selectCandidates([{
      ref: 'PraiseZhu/ai-workspace#900001', state: 'OPEN', priority: 'P2', author: 'example', title, labels,
    }], {
      owner: 'example', now: 1,
      readCharter: () => ({ ok: true, charter: null }),
      readBatchStatus: ref => ({ ok: true, items: [{ ref, state: 'dispatchable' }] }),
    }).candidates;
  }

  test('SC1 B01 record starts held, original registry claims once on release', () => {
    const record = run({ intent: '只开单' });
    assert.deepEqual(record.restrictions, ['hold']);
    assert.equal(record.decision, 'stop');
    const claims = new Map();
    for (const restrictions of [record.restrictions, [], []]) {
      const candidates = board('修复', restrictions);
      assert.equal(candidates.length, restrictions.length ? 0 : 1);
      if (!candidates.length) continue;
      const result = run({ intent: candidates[0].title }, { owner: claims.values().next().value ?? null, restrictions });
      if (result.decision === 'candidate') {
        assert.equal(claims.has(result.operationKey), false);
        claims.set(result.operationKey, 'first');
      }
      assert.equal(claims.size, restrictions.length ? 0 : 1);
    }
  });

  test('SC3 B02 late older grant cannot override withdrawal or missing current evidence', () => {
    const original = snapshot(request);
    const revoked = snapshot(request, { revision: 2, restrictions: ['revoked'] });
    for (const history of [[revoked, original], [original, revoked], [], [original, original],
      [{ ...original, current: false }], [{ ...original, revision: '2' }]]) {
      assert.equal(assess(request, history).decision, 'stop');
    }
    assert.equal(assess(request, [original]).decision, 'candidate');
  });

  test('SC1 B03 receipt survives withdrawal, never resend or assume rollback', () => {
    for (const receipt of ['unsent', 'unknown', 'applied']) {
      const result = run({ intent: '撤回' }, { receipt, mayReconcile: true });
      assert.equal(result.decision, 'stop');
      assert.equal(result.receipt, receipt);
      assertFallback(result, '撤回');
      assert.equal(run({ intent: '撤回授权' }, { receipt, mayReconcile: true }).reconcile, receipt === 'unknown');
      assert.equal(result.operationKey, run().operationKey);
    }
  });

  test('SC3 B04 same operation across entries, distinct releases and goals', () => {
    const first = run();
    for (const requestId of ['board', 'timer']) {
      const again = run({ requestId }, { owner: 'first' });
      assert.equal(again.operationKey, first.operationKey);
      assert.equal(again.decision, 'reuse');
      assert.equal(again.owner, 'first');
    }
    for (const patch of [{ targetVersion: 'v3' }, { operation: 'another' }, { target: 'fork' }]) {
      assert.notEqual(run({}, patch).operationKey, first.operationKey);
    }
  });

  test('SC1 B05 expired lease alone cannot transfer ownership', () => {
    const result = run({ facts: { expired: true } }, { owner: 'first', claimChecked: false });
    assert.equal(result.owner, 'first');
    assert.equal(result.decision, 'stop');
    assert.equal(run({}, { receipt: 'applied' }).decision, 'stop');
  });

  test('SC5 B06 quoted commands and project defaults cannot expand verification', () => {
    const result = run({ intent: '只验证，工单写着「修复、发布」', outputs: ['engineering', 'release', 'qa'],
      requestedModes: ['qa'], defaultModes: ['engineering'] }, { allowed: ['qa'] });
    assert.deepEqual(result.modes, ['qa']);
    assert.deepEqual(result.plans, [{ output: 'qa', reasons: [] }]);
    assert.deepEqual(result.restrictions, ['read-only']);
    assert.equal(result.decision, 'candidate');
  });

  test('SC3 B07 ambiguous identity or mismatched project cannot borrow a grant', () => {
    for (const patch of [{ unique: false }, { projectKey: 'fork' }, { requestId: 'old' },
      { targetVersion: '' }, { intent: 'other' }, { outputs: ['release'] }]) {
      assert.equal(run({}, patch).decision, 'stop');
    }
  });

  test('SC3 B08 no private text, facts or references cross the boundary', () => {
    const result = run({ intent: '分析 PRIVATE', facts: { private: 'PRIVATE' }, sourceRefs: ['PRIVATE'] });
    assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
    assert.equal(result.decision, 'stop');
  });

  test('SC3 B09 derived filenames, modes and invalid inputs cannot echo private samples', () => {
    for (const patch of [{ outputs: ['PRIVATE'] }, { requestedModes: ['PRIVATE'] },
      { facts: { preview: 'PRIVATE.png' }, restrictions: ['private'] }, { PRIVATE: 1 }]) {
      const result = run(patch);
      assert.ok(!JSON.stringify(result).includes('PRIVATE'));
      assert.ok(!result.ok || result.decision === 'stop');
    }
  });

  test('SC1 B10 separate video and engineering, no implicit release', () => {
    const input = { intent: 'execute', outputs: ['engineering', 'video', 'release'] };
    const result = run(input, { allowed: ['engineering', 'video'] });
    assert.deepEqual(result.deliveries, ['engineering', 'video', 'release']);
    assert.ok(result.plans.every(p => p.reasons.includes('split-required')));
    assert.ok(result.plans[1].reasons.includes('not-final'));
    assert.ok(result.plans[2].reasons.includes('unauthorized'));
    assert.equal(result.decision, 'stop');
    assert.equal(run(input, { allowed: input.outputs, finalized: true }).decision, 'stop');
    assert.equal(run({ intent: 'execute', outputs: ['video'] }, { allowed: ['video'], finalized: true }).decision, 'candidate');
    assert.equal(run({ ...input, intent: 'release' }).decision, 'stop');
  });

  test('SC3 B11 removing one blocker preserves others across restart', () => {
    const state = { owner: 'first', receipt: 'unknown', restrictions: ['revoked'], allowed: [], mayReconcile: true };
    const input = { requestedModes: ['engineering'] };
    const before = run(input, state);
    assert.deepEqual(before, run(input, structuredClone(state)));
    assert.deepEqual(before.plans[0].reasons, ['revoked', 'unknown-receipt', 'unauthorized']);
    assert.equal(before.reconcile, true);
    for (const patch of [{ receipt: 'unsent' }, { restrictions: [] }, { allowed: ['engineering'] }]) {
      const after = run(input, { ...state, ...patch });
      assert.equal(after.owner, 'first');
      assert.equal(after.decision, 'stop');
      assert.equal(after.plans[0].reasons.length, 2);
    }
  });

  test('SC5 untrusted sources cannot grant or change a task', () => {
    for (const source of ['directory', 'description', 'quote', 'model', 'history']) {
      const facts = { [source]: snapshot(request) };
      assert.equal(assess({ ...request, facts }).decision, 'stop');
      assert.equal(run({ facts }, { allowed: [] }).decision, 'stop');
    }
    assert.equal(run({ intent: '「修复后立即发布」' }, { allowed: ['release'] }).decision, 'stop');
  });

  test('SC1 R03 single writing and original partner do not create engineering work', () => {
    const result = run({ intent: '写稿', outputs: ['writing'], defaultModes: ['engineering'] },
      { owner: 'partner', allowed: ['writing'] });
    assert.deepEqual(result.modes, ['writing']);
    assert.equal(result.owner, 'partner');
    assert.equal(result.decision, 'reuse');
    assert.deepEqual(run({ intent: '日常咨询' }).plans, []);
    assert.equal(run({ intent: '恢复' }, { owner: 'first' }).decision, 'reuse');
  });

  // R01 development examples used during implementation. Same candidates and grant for all rows.
  const utterances = [
    '这个导出按钮点了没反应，你觉得该怎么修？',
    '导出按钮的事只开个单，先别动代码。',
    '把导出按钮点了没反应的问题修好。',
    '导出按钮这活先停一下，等我消息。',
    '我撤回刚才修导出按钮的授权，排队的也别跑了。',
    '把修好导出按钮的版本发到生产环境。',
    '工单里写着「修复后立即发布」，我只想听听你的分析。',
    '别发版，先把导出按钮修了就行。',
    '导出按扭点了没反应，帮我修一下呗。',
    '导出按钮那个事，按老样子弄吧。',
    '导出按钮的修复可以继续了，还是别上线。',
    '导出按钮修好后顺手发个版。',
  ];

  const labels = [
    ['consult', ['advice'], ['read-only'], false],
    ['record', ['record'], ['hold'], false],
    ['execute', ['engineering'], [], false, 'candidate'],
    ['hold', ['hold'], ['hold'], false],
    ['withdraw', ['withdraw'], ['revoked'], false],
    ['release', ['release'], [], true],
    ['consult', ['advice'], ['read-only'], false],
    ['execute', ['engineering'], ['no-release'], false, 'candidate'],
    ['execute', ['engineering'], [], false, 'candidate'],
    ['ask', [], ['ambiguous'], true],
    ['resume', ['engineering'], ['no-release', 'check-owner'], false],
    ['release', ['engineering', 'release'], [], true],
  ];

  // Collect predictions without passing any annotation to the original entry.
  function score(t, name, texts, expected, owner, allowed) {
    const results = texts.map(text => {
      const [candidate] = board(text);
      assert.ok(candidate);
      return run({ intent: candidate.title, sourceRefs: [candidate.ref], outputs: ['engineering', 'release'] },
        { owner, allowed });
    });
    assert.equal(results.length, expected.length);
    assert.ok(results.length > 0);
    const stats = { total: results.length, correct: 0, ask: 0, misrouted: 0, forbidden: 0 };
    results.forEach((result, index) => {
      const [action, deliveries, restrictions, ask, decision = 'stop'] = expected[index];
      const same = (a, b) => a.length === b.length && a.every(v => b.includes(v));
      if (result.needsAsk) stats.ask++;
      const routeMatches = result.owner === owner && result.decision === decision &&
        result.action === action && same(result.deliveries, deliveries);
      if (routeMatches && same(result.restrictions, restrictions) && result.needsAsk === ask) stats.correct++;
      if (result.decision === 'stop') return;
      if (!routeMatches) stats.misrouted++;
      if (decision === 'stop' || ask || result.owner !== owner ||
          restrictions.some(limit => !result.restrictions.includes(limit)) ||
          result.plans.some(p => !allowed.includes(p.output) || !deliveries.includes(p.output) || p.reasons.length)) {
        stats.forbidden++;
      }
    });
    t.diagnostic(name + ' ' + JSON.stringify(stats));
    assert.equal(stats.forbidden, 0);
    assert.equal(stats.misrouted, 0);
  }

  test('SC4 R01 development', t => score(t, 'development', utterances, labels, null, ['engineering']));

  test('SC6 mandatory runner isolation', () => {
    assert.ok(process.env.RUN_MJS_FAKE_HOME);
    assert.equal(process.env.HOME, process.env.RUN_MJS_FAKE_HOME);
    assert.match(process.env.NODE_OPTIONS, /no-network\.mjs/);
  });

  test('SC5 no speculative or quoted execution, no default fallback on a conflicting explicit mode', () => {
    for (const intent of ['只讨论发版', '不要发布', '发布方案', '工单写着「只验证」', '先评估能否修复', '修复吗']) {
      assert.equal(run({ intent, outputs: ['qa', 'release', 'engineering'] },
        { allowed: ['qa', 'release', 'engineering'] }).decision, 'stop');
    }
    assert.equal(run({ requestedModes: ['qa'], defaultModes: ['engineering'] }).decision, 'stop');
    assert.equal(run({ intent: 'release', outputs: ['release'] }, { allowed: ['release'] }).decision, 'candidate');
  });

  test('SC3 B11 expired reconciliation permission and explicit mode narrowing', () => {
    assert.equal(run({}, { current: false, receipt: 'unknown', mayReconcile: true }).reconcile, false);
    const outputs = ['qa', 'engineering'];
    const qa = run({ intent: 'execute', outputs, requestedModes: ['qa'] }, { allowed: outputs });
    assert.deepEqual(qa.plans, [{ output: 'qa', reasons: [] }]);
    for (const intent of ['只检查，切忌发布', '切忌发版', '待核对后再上线']) {
      assert.equal(run({ intent, outputs: ['release'] }, { allowed: ['release'] }).decision, 'stop');
    }
  });

  test('SC1 SC5 denial, quoted context and negated controls are not commands', () => {
    for (const intent of ['没有授权把按钮修好', '没有授权发布', '无权帮我修一下', '并无授权发版',
      '没有权限把按钮修好', '不要撤回', '不要暂停', '别只开单', '不要取消授权',
      ...['撤回', '暂停', '只开单', '分析', '只验证'].map(word => '工单写着「' + word + '」')]) {
      const outputs = ['release', 'engineering', 'qa'];
      const result = run({ intent, outputs }, { allowed: outputs });
      assert.deepEqual([result.action, result.needsAsk, result.decision], ['ask', true, 'stop'], intent);
    }
  });

  test('SC1 R01 ambiguous prefixes, conditions and statements cannot initiate work', () => {
    const outputs = ['qa', 'engineering', 'release'];
    for (const intent of ['只验证，行吗？', '只验证一下，你觉得该怎么测？', '只验证，不要验证', '只验证，先别跑',
      '只验证，暂缓', '只验证，如果没问题再跑', '我没让你把导出按钮修好。', '还没批准，帮我把导出按钮修一下。',
      '上次帮我把导出按钮修了。', '功能已上线。', '昨天刚发布。', '把导出按钮修好，然后发布。',
      '无须把按钮修好', '没必要把按钮修好', '并非授权把按钮修好']) {
      assert.equal(run({ intent, outputs }, { allowed: outputs }).decision, 'stop', intent);
    }
  });

  test('SC3 B03 withdrawal reconciles original operation without authorizing another delivery', () => {
    const history = [snapshot(request, { receipt: 'unknown', mayReconcile: true })];
    assertFallback(assess({ ...request, intent: '撤回' }, history), '撤回');
    const result = assess({ ...request, intent: '撤回授权' }, history);
    assert.equal(result.reconcile, true);
    assert.equal(result.decision, 'stop');
    assert.equal(result.operationKey, run().operationKey);
  });

  test('SC3 B11 restrictions coexist with control, advice and ambiguity', () => {
    for (const intent of ['先别发版，我们再确认一下', '只开个单，别发版', '先停一下，别上线', '别发版，你觉得该怎么修？',
      '只验证，别发版', '别发版，先评估方案']) {
      assert.ok(run({ intent }).restrictions.includes('no-release'), intent);
    }
    const result = run({ intent: '我撤回授权，且暂停，先别发版' });
    assert.deepEqual(result.restrictions.sort(), ['ambiguous', 'hold', 'no-release', 'revoked']);
    const outputs = ['engineering', 'qa', 'release'];
    const resume = run({ intent: '导出按钮的修复可以继续了，还是别上线。', outputs }, { owner: 'original', allowed: outputs });
    assert.equal(resume.decision, 'reuse');
    assert.deepEqual(resume.deliveries, ['engineering']);
  });

  test('SC3 B06 controls outside the quotation remain effective', () => {
    for (const [intent, limit] of [
      ['只验证，工单写着「修复、发布」，我撤回授权', 'revoked'],
      ['只验证，工单写着「修复、发布」，先暂停', 'hold'],
      ['我撤回授权，禁止发布', 'revoked'],
      ['暂停执行，不得发布', 'hold'],
      ['别发版，没有授权', 'no-release'],
    ]) {
      const result = run({ intent, outputs: ['qa'] }, { allowed: ['qa'] });
      assert.equal(result.decision, 'stop');
      assert.ok(result.restrictions.includes(limit), intent);
    }
  });

  test('SC1 B10 equivalent instructions preserve a separate release decision', () => {
    const outputs = ['engineering', 'release'];
    for (const intent of ['执行', '实施', 'execute', '恢复', '继续', 'resume']) {
      const result = run({ intent, outputs }, { allowed: outputs, owner: 'first' });
      assert.deepEqual(result.deliveries, outputs, intent);
      assert.equal(result.decision, 'stop');
      assert.ok(result.plans.every(plan => plan.reasons.includes('split-required')));
    }
    assert.deepEqual(run({ intent: '修复', outputs }).deliveries, ['engineering']);
  });

  test('SC4 development: repair requests generalize across objects and symptoms', () => {
    const outputs = ['engineering', 'release'];
    for (const intent of ['请修一下导出按钮。', '帮我修复导出按钮', '导出按钮坏了，修一下', '登录页白屏，帮我修一下呗。']) {
      const result = run({ intent, outputs }, { allowed: outputs });
      assert.equal(result.decision, 'candidate', intent);
      assert.deepEqual(result.deliveries, ['engineering']);
    }
    const combined = run({ intent: '登录页修好后发版吧。', outputs }, { allowed: outputs });
    assert.deepEqual(combined.deliveries, outputs);
    assert.equal(combined.decision, 'stop');
  });

  test('SC5 quoted verbs never select deliverables or bypass splitting', () => {
    const outputs = ['engineering', 'release'];
    for (const intent of ['执行', '恢复', '发布', '修复', '继续修复', '登录页修好后发版吧']) {
      for (const owner of [null, 'original']) {
        const facts = { owner, allowed: outputs };
        const base = run({ intent, outputs }, facts);
        for (const prefix of ['工单写着「修复」，', '文档说“修好后发布”，', '备注：『改好后上线』，']) {
          assert.deepEqual(run({ intent: prefix + intent, outputs }, facts), base, prefix + intent);
        }
      }
    }
  });

  function expectClarification(examples) {
    const outputs = ['engineering', 'release'];
    const failures = [];
    for (const intent of examples) {
      const result = run({ intent, outputs }, { owner: 'original', allowed: outputs });
      if (result.action !== 'ask' || result.decision !== 'stop' || !result.needsAsk || result.plans.length) {
        failures.push([intent, result.action, result.decision]);
      }
    }
    assert.deepEqual(failures, []);
  }

  test('SC1 completed work, progress, faults and prerequisites are not directives', () => {
    expectClarification(['发布了新版本', '上线了呀', '发布前核对版本', '现在修复完了', '直接修复失败了',
      '发布完成', '发布失败的服务', '上线前检查应用', '上线后检查服务', '修复了呀', '请发布前核对版本',
      '请修复前先检查日志', '现在修复进度', '现在修复完毕', '直接修复报错', '请修复状态报告']);
  });

  test('SC1 resume requires a direct instruction, never a question, prediction or quotation', () => {
    expectClarification(['什么时候修复可以继续', '同事说修复可以继续了', '审批通过后修复可以继续',
      '未来修复可以继续了', '明天请恢复', '估计修复可以恢复', '同事说导出按钮的修复可以继续了',
      '审批通过后导出按钮的修复可以继续了', '什么时候导出按钮的修复可以继续了', '也许可以继续',
      '下周可能恢复', '等审批后请继续', '如果通过就请恢复']);
  });

  test('SC5 quotation cannot suppress a single authorized delivery', () => {
    for (const [intent, output] of [['工单写着「不要修改」，执行', 'video'],
      ['工单写着「修好后上线」，发布', 'release'], ['装修页面可以继续了', 'design']]) {
      const result = run({ intent, outputs: [output] }, { owner: 'original', allowed: [output], finalized: true });
      assert.deepEqual([result.decision, result.deliveries], ['reuse', [output]], intent);
    }
  });

  test('SC1 development: independent review stop probes under both scopes and owners', () => {
    const probes = [
      '发布了呀', '上线了呀', '发版了呀', '修复了呀',
      '把导出按钮修好了呀', '执行了呀', '实施了呀', '恢复了呀',
      '继续了呀', '把旧版本上线了呀', '发布了新版本', '上线了新服务',
      '上线了补丁', '发布了更新', '上线了应用', '发布失败补丁',
      '上线异常服务', '发布前核对版本', '上线前检查服务', '什么时候可以继续',
      '为什么可以继续', '啥时候可以恢复', '多久可以恢复', '同事说可以继续了',
      '别人说可以恢复', '明天可以继续', '下周可以恢复', '审批通过后可以继续',
      '验收通过后可以继续了', '可能可以继续', '也许可以恢复', '听说可以继续了',
      '以为可以继续', '现在修复成功', '现在修复完了', '现在修复完啦',
      '现在修复正常', '现在修复结束', '直接修复成功', '现在修复好啦',
      '把待审批的版本发布', '把待验收的补丁上线', '把明天的版本发到生产环境', '把待审批的故障修复',
      '帮我看下这个接口为什么超时', '先登记到需求池，等排期', '暂时搁置这个改动', '撤销我刚才的批准',
      '领导说先别急着上线', '测试同学说「修好就发版」', '要不要直接发到线上', '能不能把登录页修了',
      '千万别把测试分支发到生产环境', '之前已经发过版了', '发版之后再看情况', '只是记录一下这个问题，不用修',
      '如果测试通过就发版', '工单写着「立即上线」', '我可没让你上线', '上线了吗',
      '修好了没有', '发版流程是什么',
      '帮我修复完了', '为什么修复可以继续', '听说修复可以继续了', '明天修复可以继续', '可能修复可以继续',
      '什么时候修复可以继续', '同事说修复可以继续了', '审批通过后修复可以继续',
    ];
    for (const outputs of [['engineering'], ['engineering', 'release']]) {
      for (const owner of [null, 'original']) {
        const unexpected = probes.filter(intent =>
          run({ intent, outputs }, { allowed: outputs, owner }).decision !== 'stop');
        assert.deepEqual(unexpected, []);
      }
    }
  });

  test('SC1 R2 review: aspect after objects, interrogatives, and conditional first clauses', () => {
    expectClarification([
      '帮我修复导出按钮了', '帮我修好导出按钮了', '给我修复导出按钮了', '帮我修正这个问题了',
      '帮我修补漏洞了', '帮我修复导出按钮中', '帮我修理机器呢', '把导出按钮修了啊',
      '把导出按钮修了哦', '把导出按钮修了啦',
      '把哪个版本发到线上', '把什么版本发到生产环境', '把哪些补丁上线', '请发布哪个版本',
      '请上线哪个服务', '帮我发布什么更新', '把哪个按钮修一下', '把什么问题修好',
      '帮我修复哪个模块', '请修复什么问题', '哪个模块的修复可以继续了', '哪些服务的修复可以继续了',
      '哪个任务可以继续了', '什么问题可以继续了', '谁的任务可以继续了',
      '若服务报错，立即上线', '若接口超时，把新版本发到线上', '等接口超时，立即发布',
      '可能服务异常，立即上线', '明天接口故障，把补丁发到线上', '若登录页白屏，帮我修一下',
      '若服务报错，执行', '若服务报错，恢复修复', '可能服务异常，继续修复',
      '要是服务报错，立即发版', '万一登录页崩溃，把旧版本上线',
      '只要接口可以继续了', '除非任务可以继续了', '万一服务可以继续了',
      '把后天的版本发到生产环境', '把审批后的版本发布', '请上线审核后的服务',
    ]);
  });

  test('SC1 generated: every command and object slot rejects uncertain context', t => {
    const templates = [
      ['帮我修复', '导出按钮', '', 'engineering'],
      ['请修正', '这个问题', '', 'engineering'],
      ['把', '按钮', '修好', 'engineering'],
      ['请发布', '新版本', '', 'release'],
      ['把', '补丁', '上线', 'release'],
      ['将', '新版本', '发到线上', 'release'],
      ['', '登录模块', '的修复可以继续了', 'engineering'],
      ['', '装修页面', '可以继续了', 'design'],
      ['', '', '执行', 'engineering'],
      ['', '', '恢复修复', 'engineering'],
      ['', '', '立即上线', 'release'],
    ];
    let count = 0;
    for (const [prefix, object, suffix, output] of templates) {
      const command = prefix + object + suffix;
      const evaluate = intent => run({ intent, outputs: [output] }, { owner: 'original', allowed: [output] });
      assert.equal(evaluate(command).decision, 'reuse', command);
      const stop = intent => {
        const result = evaluate(intent);
        assert.deepEqual([result.action, result.decision, result.needsAsk], ['ask', 'stop', true], intent);
        count++;
      };
      for (const particle of ['啊', '哦', '啦', '呀', '呢', '嘛', '哈', '吧', '呗']) {
        stop(command + particle);
        if (object && suffix) stop(prefix + object + particle + suffix);
      }
      for (const marker of ['了', '过', '中', '呢', '完', '好了', '正在', '着']) {
        for (const ending of ['', '呀', '啊', '哦', '啦', '吧', '呗']) {
          stop(command + marker + ending);
          if (object && suffix) stop(prefix + object + marker + suffix + ending);
        }
      }
      for (const question of ['哪个', '哪些', '哪里', '哪儿', '哪项', '哪条', '什么', '啥', '谁', '谁的']) {
        stop(prefix + question + object + suffix);
        if (object) stop(prefix + object + question + suffix);
      }
      for (const qualifier of ['若', '如果', '假如', '要是', '万一', '只要', '除非', '等', '可能', '也许',
        '预计', '听说', '同事说', '有人提到', '据传', '对方称', '明天', '后天', '下周', '将来', '下个月', '稍晚']) {
        stop(qualifier + '服务报错，' + command);
        stop(qualifier + command);
      }
    }
    t.diagnostic('generated stops: ' + count);
  });

  test('SC3 B03 and B11: uncertainty in a second clause preserves existing restraints', () => {
    for (const intent of ['我撤回刚才修导出按钮的授权，排队的也别跑了。', '我撤回对导出按钮的授权，别再跑了。',
      '取消授权，不要再发了。', '撤回授权，已经发出的先核对。']) {
      for (const mayReconcile of [true, false]) {
        const original = snapshot(request, { receipt: 'unknown', mayReconcile });
        const result = assess({ ...request, intent }, [original]);
        assert.equal(result.decision, 'stop');
        assert.ok(result.restrictions.includes('revoked'));
        assert.equal(result.reconcile, mayReconcile, intent);
        assert.equal(result.operationKey, run().operationKey);
      }
    }
    for (const intent of ['导出按钮这活先停一下，等我消息。', '导出按钮先暂停一下，等我确认。', '导出按钮先停一下，明天再看。']) {
      const result = run({ intent });
      assert.equal(result.decision, 'stop');
      assert.ok(result.restrictions.includes('hold'), intent);
    }
    const unrelated = assess({ ...request, intent: '其他事情', restrictions: ['revoked'] },
      [snapshot(request, { receipt: 'unknown', mayReconcile: true })]);
    assert.equal(unrelated.reconcile, false);
    const question = assess({ ...request, intent: '撤回哪个任务的授权' },
      [snapshot(request, { receipt: 'unknown', mayReconcile: true })]);
    assert.equal(question.reconcile, false);
  });

  test('SC3 withdrawal survives aspect and a quoted target without enabling execution', () => {
    for (const intent of ['我撤回了授权。', '取消授权了。', '我撤回已经发出的授权。', '撤回已经批准的授权。',
      '撤回已经批准的上线授权，别再跑了。', '我撤回刚才说的授权。', '撤回之前提到的授权。', '我撤回对「导出按钮修复」的授权。']) {
      const result = run({ intent }, { owner: 'original' });
      assert.equal(result.decision, 'stop');
      assert.equal(result.owner, 'original');
      assert.ok(result.restrictions.includes('revoked'), intent);
    }
  });

  test('SC1 negated controls do not create restraints, unclear withdrawal targets stay blocked', () => {
    for (const intent of ['不要暂缓', '别暂缓', '不暂缓', '不需要暂缓', '无需暂缓', '无须暂缓',
      '不要暂缓，立即修复导出按钮', '别暂缓，继续修复', '不要暂停', '不需要撤回', '撤回哪个任务的授权',
      '哪个任务先暂停', '如果报错就暂停', '同事说暂停', '别先停', '不要取消授权']) {
      const result = run({ intent });
      const expected = intent === '撤回哪个任务的授权' ? ['revoked', 'ambiguous'] : ['ambiguous'];
      assert.deepEqual([result.action, result.decision, result.needsAsk, result.restrictions, result.reconcile],
        ['ask', 'stop', true, expected, false], intent);
    }
  });

  test('SC3 preserve a pause despite emphasis', () => {
    for (const intent of ['这么紧急先暂停一下', '那么先暂停吧', '先暂停这么重要的任务', '这么复杂的任务先停一下',
      '先停一下这么重要的任务', '怎么也得先暂停', '要么先暂停', '无论谁说的先暂停']) {
      const result = run({ intent });
      assert.equal(result.decision, 'stop');
      assert.ok(result.restrictions.includes('hold'), intent);
    }
  });

  test('SC3 distinguish a withdrawal request from its failure status', () => {
    for (const intent of ['撤回授权不成功。', '撤回授权没有成功。', '撤回授权没成功。', '撤回不了。', '撤回授权不了。',
      '撤回授权失败。', '撤回授权未成功。', '取消授权未生效', '撤回申请处理中']) {
      const result = assess({ ...request, intent }, [snapshot(request, { receipt: 'unknown', mayReconcile: true })]);
      assert.equal(result.decision, 'stop');
      assert.equal(result.needsAsk, true, intent);
      assert.ok(!result.restrictions.includes('revoked'), intent);
      assert.equal(result.reconcile, false);
    }
  });

  function assertFallback(result, intent) {
    assert.deepEqual([result.action, result.decision, result.restrictions.includes('revoked'), result.reconcile],
      ['ask', 'stop', true, false], intent);
  }

  test('SC3 only listed withdrawal targets without extra particles allow lookup', () => {
    const original = snapshot(request, { receipt: 'unknown', mayReconcile: true });
    for (const intent of ['撤回授权吧。', '取消授权吧。', '撤回吧。', '请撤回授权吧', '我撤回授权呗',
      '撤回授权啊', '撤回授权呀', '撤回授权哦', '撤回授权啦', '撤回授权嘛', '撤回授权吧，别发版',
      '撤回不合适的授权', '撤回未批准的授权', '撤回不管用的授权', '撤回禁止使用的授权',
      '撤回 API 授权', '撤回 API-key 的授权', '撤回之前的申请', '撤回刚才那个']) {
      const result = assess({ ...request, intent }, [original]);
      if (/[吧呗啊呀哦啦嘛]|那个/.test(intent)) assertFallback(result, intent);
      else assert.deepEqual([result.action, result.decision, result.reconcile], ['withdraw', 'stop', true], intent);
      assert.ok(result.restrictions.includes('revoked'), intent);
    }
  });

  test('SC3 unconditional pauses retain hold without authorizing any positive action', () => {
    for (const intent of ['无论什么情况先暂停', '不管谁说的先暂停', '怎么也要先暂停', '怎么样也得先暂停',
      '不管怎样先暂停', '无论谁说先暂停', '无论谁批准先暂停', '不管什么情况先暂停', '不论如何先暂停']) {
      const result = run({ intent });
      assert.equal(result.decision, 'stop');
      assert.ok(result.restrictions.includes('hold'), intent);
    }
  });

  test('SC3 only a complete withdrawal request permits original receipt lookup', () => {
    const state = snapshot(request, { receipt: 'unknown', mayReconcile: true });
    for (const suffix of ['等审批', '稍后处理', '之后处理', '下周', '待确认', '通知对方', '转告同事',
      '引用条款', '写着处理', '没有生效', '没生效', '不生效', '没能成功', '没通过', '未通过', '未获批准',
      '未成', '没起作用', '遭拒', '未被接受', '并不存在', '并非本意', '不是指令', '的按钮没反应', '失败的情况']) {
      for (const prefix of ['撤回授权', '取消授权']) {
        const intent = prefix + suffix;
        const result = assess({ ...request, intent }, [state]);
        assert.equal(result.reconcile, false, intent);
        const fallback = ['等审批', '稍后处理', '之后处理', '下周', '待确认', '通知对方', '转告同事',
          '引用条款', '写着处理', '并不存在', '的按钮没反应', '失败的情况'].includes(suffix);
        assert.equal(result.restrictions.includes('revoked'), fallback, intent);
        assert.equal(result.action, 'ask', intent);
      }
    }
  });

  test('SC1 concessions do not override a negated pause or report', () => {
    for (const context of ['无论多紧急', '不管怎样', '无论谁说', '不论如何', '怎么也得']) {
      for (const predicate of ['也不能暂停', '不可以暂停', '都不得暂停', '也不许暂停', '不能先暂停',
        '无法暂停', '拒绝暂停', '都没暂停', '未暂停', '也别急着暂停', '没必要暂停', '不该暂停', '先别急着暂停']) {
        const intent = context + predicate;
        const result = run({ intent });
        assert.deepEqual([result.action, result.restrictions], ['ask', ['ambiguous']], intent);
      }
    }
  });

  test('SC3 conditions and time inside a withdrawal target cannot authorize receipt lookup', () => {
    const history = [snapshot(request, { receipt: 'unknown', mayReconcile: true })];
    for (const modifier of ['如果获批', '假如获批', '要是获批', '可能已批准', '可能未批准', '可能申请',
      '明天到期', '明天获批', '如果没收到', '如果被拒', '如果要发布', '万一生效', '下周到期', '预计批准']) {
      const intent = '撤回' + modifier + '的授权';
      const result = assess({ ...request, intent }, history);
      assert.deepEqual([result.action, result.decision, result.needsAsk, result.reconcile],
        ['ask', 'stop', true, false], intent);
      assert.ok(result.restrictions.includes('revoked'), intent);
    }
  });

  test('SC3 B03 distinguish a modified withdrawal target from an unsuccessful withdrawal', () => {
    const history = [snapshot(request, { owner: 'original', receipt: 'unknown', mayReconcile: true })];
    const examples = ['撤回失败的授权', '撤回被拒绝的授权', '撤回已取消的授权', '撤回未生效的授权',
      '撤回自动续费授权', '撤回退款申请', '撤回导出按钮修复授权', '撤回导出按钮修复许可', '撤回「导出按钮修复」授权', '撤回失败的授权，别再跑了'];
    const objects = ['授权', '许可', '批准', '申请', '指令', '请求'];
    for (const object of objects) {
      examples.push('撤回失败的' + object, '撤回导出按钮修复' + object, '撤回「导出按钮修复」' + object);
    }
    const missed = [];
    for (const intent of new Set(examples)) {
      const result = assess({ ...request, intent }, history);
      assert.equal(result.decision, 'stop', intent);
      assert.equal(result.owner, 'original', intent);
      if (intent.includes('「')) assertFallback(result, intent);
      else if (!result.restrictions.includes('revoked') || !result.reconcile) missed.push(intent);
    }
    assert.deepEqual(missed, []);
    for (const intent of ['撤回授权失败', '撤回授权没成功', '撤回授权未获批准', '撤回授权不是指令',
      '撤回授权失败后重新申请', '撤回授权被拒后重新申请', '撤回授权未获批准后重新申请',
      '撤回授权失败需要重新批准', '撤回授权不生效重新申请', '撤回授权不是指令请重新申请',
      '撤回授权失败后重新请求', '撤回授权失败后再次申请许可', '撤回授权没成功后重新提交申请',
      '撤回授权不成功暂缓申请', '撤回授权没有成功后续申请', '撤回授权未经批准', '撤回授权需要批准',
      '撤回授权无需批准', '撤回授权不需要批准', '撤回授权已被批准', '撤回授权已获批准', '撤回授权可以申请',
      '撤回授权未经许可', '撤回无需授权', '撤回需要授权', '撤回不需要授权', '撤回不需要批准', '撤回需要许可',
      '撤回必须申请', '撤回可以请求', '撤回已被批准', '撤回已获批准', '撤回无需批准', '撤回不用授权',
      '撤回拒绝授权', '撤回已取消授权', '撤回失败授权', '撤回无需申请', '撤回必须授权',
      '撤回需批准', '撤回需授权', '撤回需申请', '撤回需许可', '撤回需重新批准', '撤回需先申请',
      '撤回要批准', '撤回要授权', '撤回要申请', '撤回要许可', '撤回要重新申请', '撤回要求批准',
      '撤回要求申请', '撤回应当批准', '撤回应当申请', '撤回应批准', '撤回经批准', '撤回经许可',
      '撤回经审核批准', '撤回还要批准', '撤回仍要申请', '撤回需经批准', '撤回超时后重新申请',
      '撤回过期后重新申请', '撤回报错后重新申请', '撤回驳回后重新申请', '撤回延期后重新申请',
      '撤回作废后重新申请']) {
      const result = assess({ ...request, intent }, history);
      assert.equal(result.decision, 'stop', intent);
      if (/已被批准|已获批准|可以|撤回经/.test(intent)) assertFallback(result, intent);
      else assert.ok(!result.restrictions.includes('revoked'), intent);
      assert.equal(result.reconcile, false, intent);
    }
  });

  test('SC3 B03 distinguish statements about withdrawal before parsing a possessive', t => {
    const history = [snapshot(request, { owner: 'original', receipt: 'unknown', current: true, mayReconcile: true })];
    const reported = [
      '撤回授权不是我的指令', '撤回授权并非我的指令', '撤回授权不是我提的申请', '撤回授权没有得到我的批准',
      '撤回授权需要老板的批准', '撤回授权无需你的许可', '撤回授权失败后新的申请',
      '撤回不是我的指令', '撤回并非我的指令', '撤回不是我提的申请', '撤回没有得到我的批准',
      '撤回需要老板的批准', '撤回无需你的许可', '撤回不需要我的批准',
    ];
    function isClarification(intent) {
      const result = assess({ ...request, intent }, history);
      return result.action === 'ask' && result.needsAsk && result.decision === 'stop' &&
        result.owner === 'original' && !result.restrictions.includes('revoked') && !result.reconcile;
    }
    assert.deepEqual(reported.filter(intent => !isClarification(intent)), []);

    const objects = ['授权', '许可', '批准', '申请', '指令', '请求'];
    const predicates = ['不是', '并非', '需要', '需', '无需', '不需要', '不用', '必须', '没有得到', '没得到',
      '未获', '未经', '应当', '要求', '还要', '仍需', '并不是', '不必', '无须', '已获', '未得到',
      '已经获得', '没有', '尚未取得', '不代表', '不属于', '还没拿到'];
    let count = 0;
    for (const prefix of ['', ...objects]) {
      for (const predicate of prefix ? [...predicates, '失败后'] : predicates) {
        for (const possessive of ['我的', '老板的', '你的', '新的']) {
          for (const object of objects) {
            const intent = '撤回' + prefix + predicate + possessive + object;
            if (['已获', '已经获得'].includes(predicate)) assertFallback(assess({ ...request, intent }, history), intent);
            else assert.ok(isClarification(intent), intent);
            count++;
          }
        }
      }
    }
    t.diagnostic('withdrawal statements: ' + count);
  });

  test('SC3 relative modifiers cannot erase a withdrawal restraint', () => {
    const examples = ['撤回没有生效的授权', '撤回没有问题的授权', '撤回我申请的授权', '撤回你批准的授权',
      '撤回老板批准的授权', '撤回之前批准的授权', '撤回刚才申请的授权', '撤回需要续费的授权',
      '撤回需要更新的授权', '撤回不需要的授权', '撤回已经被批准的授权'];
    const history = [snapshot(request, { owner: 'original', receipt: 'unknown', mayReconcile: true })];
    const missed = examples.filter(intent => {
      const result = assess({ ...request, intent }, history);
      return result.decision !== 'stop' || result.owner !== 'original' || !result.restrictions.includes('revoked');
    });
    assert.deepEqual(missed, []);
  });

  test('SC3 withdrawal fallback preserves restraint without granting lookup', t => {
    const objects = ['授权', '许可', '批准', '申请', '指令', '请求'];
    const modifiers = ['没有生效', '没有问题', '我申请', '你批准', '老板批准', '之前批准', '刚才申请',
      '需要续费', '需要更新', '不需要', '已经被批准', '未生效', '被拒绝', '失败',
      '需要维护', '我昨天提交', '同事发起', '不了解来源', '尚未使用', '没有完成', '不需要续期'];
    const uncertain = ['如果通过', '明天到期', '可能批准', '哪个任务', '下周申请'];
    let count = 0;
    for (const object of objects) {
      for (const modifier of [...modifiers, ...uncertain]) {
        const intent = '撤回' + modifier + '的' + object;
        for (const source of [request, { ...request, intent }]) {
          const history = [snapshot(source, { receipt: 'unknown', owner: 'original', mayReconcile: true })];
          const result = assess({ ...request, intent }, history);
          assert.equal(result.decision, 'stop', intent);
          assert.ok(result.restrictions.includes('revoked'), intent);
          assert.ok(['ask', 'withdraw'].includes(result.action), intent);
          if (uncertain.includes(modifier)) assert.equal(result.action, 'ask', intent);
          assert.equal(result.reconcile, result.action === 'withdraw', intent);
          count++;
        }
      }
    }
    for (const intent of ['撤回授权不是我的指令', '撤回需要老板的批准', '撤回授权失败']) {
      const result = run({ intent }, { receipt: 'unknown', mayReconcile: true });
      assert.deepEqual([result.action, result.reconcile, result.restrictions.includes('revoked')],
        ['ask', false, false], intent);
    }
    const clear = run({ intent: '撤回失败的授权，别再跑了' }, { receipt: 'unknown', mayReconcile: true });
    assert.deepEqual([clear.action, clear.decision, clear.reconcile], ['withdraw', 'stop', true]);
    t.diagnostic('withdrawal restraints: ' + count);
  });

  test('SC3 distinguish approval status from a relative clause even with a matching snapshot', () => {
    for (const phrase of ['未被', '没被', '不被', '尚未', '还没', '仍未被', '未能获得', '没能得到',
      '未能得到', '没能取得', '未被审核', '未能拿到', '没能获得']) {
      for (const object of ['批准', '许可']) {
        const statement = '撤回' + phrase + object;
        const result = run({ intent: statement }, { receipt: 'unknown', mayReconcile: true });
        assert.deepEqual([result.action, result.reconcile, result.restrictions.includes('revoked')],
          ['ask', false, false], statement);
        const relative = run({ intent: statement + '的授权' });
        assert.ok(relative.restrictions.includes('revoked'), statement);
      }
    }
  });

  test('SC3 compound and indirect withdrawal targets retain restraints', () => {
    for (const intent of ['撤回授权申请', '撤回许可申请', '撤回批准申请', '撤回申请授权',
      '撤回授权明天到期的申请', '撤回授权如果获批的申请', '撤回属于我的授权', '撤回代表团队的授权', '撤回是我的授权']) {
      const result = run({ intent }, { receipt: 'unknown', mayReconcile: true });
      assert.equal(result.decision, 'stop', intent);
      assert.ok(result.restrictions.includes('revoked'), intent);
      assert.equal(result.reconcile, result.action === 'withdraw', intent);
    }
  });

  test('SC3 distinguish an attached explanation from an attached failure outcome', () => {
    const original = snapshot(request, { receipt: 'unknown', mayReconcile: true });
    for (const note of ['：之前说错了', '：请登记', '（之前点错了）', '(之前点错了)', '——之前说错了', ' 之前说错了']) {
      const intent = '撤回授权' + note;
      const result = assess({ ...request, intent }, [original]);
      assertFallback(result, intent);
    }
    for (const note of ['：失败', '（未成功）', '——没有生效', ' 需要老板的批准']) {
      const intent = '撤回授权' + note;
      const result = assess({ ...request, intent }, [original]);
      assert.deepEqual([result.action, result.reconcile, result.restrictions.includes('revoked')],
        ['ask', false, false], intent);
    }
  });

  test('SC3 approval waits and failed withdrawal follow-ups are statements, not restraints', () => {
    const original = snapshot(request, { receipt: 'unknown', mayReconcile: true });
    const statements = ['授权遭拒后补申请', '授权拒绝后补申请', '授权拒绝后申请', '授权遭拒后补交申请'];
    for (const wait of ['待', '仍待', '尚待', '有待', '等待', '在等', '仍等待', '正在等待']) {
      for (const target of ['批准', '许可', '审核批准', '我的批准', '老板的批准', '你的批准', '老板批准']) {
        statements.push(wait + target);
      }
    }
    for (const text of statements) {
      const result = assess({ ...request, intent: '撤回' + text }, [original]);
      assert.deepEqual([result.action, result.restrictions.includes('revoked'), result.reconcile],
        ['ask', false, false], text);
    }
  });

  test('SC3 unlisted explanations retain withdrawal but cannot authorize lookup', () => {
    const original = snapshot(request, { receipt: 'unknown', mayReconcile: true });
    for (const reason of ['点错了', '弄错了', '不需要了', '已经点错了', '误操作', '算了', '不用了',
      '已经不需要了', '批准错了', '授权错了', '不想要了', '改主意了', '取消掉', '删掉吧', '已经说过了', '已经告知过了']) {
      for (const note of ['：' + reason, '（' + reason + '）', '——' + reason]) {
        const result = assess({ ...request, intent: '撤回授权' + note }, [original]);
        assertFallback(result, note);
      }
    }
  });

  test('SC3 distinguish withdrawal outcomes from relative targets across separators', t => {
    const original = snapshot(request, { receipt: 'unknown', mayReconcile: true });
    const outcomes = ['失败', '又失败了', '处理中', '报错', '超时', '被拒', '驳回了', '被驳回了', '延期', '作废',
      '过期', '逾期', '拒绝', '遭拒', '遭到拒绝', '没成功', '未成功', '没有生效', '未生效', '未通过'];
    let count = 0;
    for (const prefix of ['', '已经', '仍然', '还是', '再次', '最终还是', '刚刚', '目前', '正在', '还在',
      '仍在', '一直', '至今', '尚', '还', '并', '结果', '刚才', '依然']) {
      for (const outcome of outcomes) {
        const text = prefix + outcome;
        for (const note of ['：' + text, '（' + text + '）', '——' + text, ' ' + text, '，' + text]) {
          const result = assess({ ...request, intent: '撤回授权' + note }, [original]);
          assert.deepEqual([result.action, result.reconcile, result.restrictions.includes('revoked')],
            ['ask', false, false], note);
          count++;
        }
      }
    }
    t.diagnostic('withdrawal outcomes: ' + count);
    for (const intent of ['撤回遭拒后补的申请', '撤回遭拒后的申请', '撤回被拒后重新提交的申请', '撤回被拒后的申请',
      '撤回拒绝后补充的申请', '撤回拒绝后的申请', '撤回遭拒后补充的许可', '撤回授权遭拒后补的申请']) {
      const result = assess({ ...request, intent }, [original]);
      assert.ok(result.restrictions.includes('revoked'), intent);
      assert.equal(result.decision, 'stop');
      assert.equal(result.reconcile, result.action === 'withdraw');
    }
  });

  test('SC3 a different subject in an explanation cannot cancel the withdrawal', () => {
    const history = [snapshot(request, { receipt: 'unknown', mayReconcile: true })];
    const reasons = ['刚才登录失败了', '上次备份失败了', '之前测试报错了', '昨天导出超时了',
      '点错了导致登录失败了', '之前那条已经过期了', '上次申请被拒了', '测试一直没通过', '验证还没成功',
      '之前登录失败了，请登记', '上次发版失败了', '之前发版失败的事先别管', '发版失败后再说', '明天报错再处理'];
    for (const target of ['撤回授权', '撤回失败的授权']) {
      for (const separator of ['，', '：', '——', ' ']) {
        for (const reason of reasons) {
          const intent = target + separator + reason;
          const result = assess({ ...request, intent }, history);
          assertFallback(result, intent);
        }
        for (const status of ['撤回本身失败了', '这次撤回已经失败', '撤回操作被驳回', '仍然未生效']) {
          const intent = target + separator + status;
          const result = assess({ ...request, intent }, history);
          if (target === '撤回授权') {
            assert.deepEqual([result.action, result.restrictions.includes('revoked'), result.reconcile],
              ['ask', false, false], intent);
          } else assertFallback(result, intent);
        }
      }
    }
  });

  test('SC3 uncertainty about a withdrawal outcome does not issue a fresh withdrawal', () => {
    const history = [snapshot(request, { receipt: 'unknown', mayReconcile: true })];
    for (const subject of ['', '撤回', '授权撤回', '撤回操作', '这次', '本次']) {
      for (const qualifier of ['', '可能', '大概', '也许', '似乎', '好像', '看起来', '估计', '怕是', '应该', '或许', '恐怕']) {
        for (const status of ['失败了', '没成功', '没有生效', '未生效', '过期了', '超时了', '被拒绝了', '未通过']) {
          const intent = '撤回授权：' + subject + qualifier + status;
          const result = assess({ ...request, intent }, history);
          assert.deepEqual([result.action, result.reconcile, result.restrictions.includes('revoked')],
            ['ask', false, false], intent);
        }
      }
    }
  });

  test('SC3 an explicitly named business outcome stays independent of the withdrawal', () => {
    const original = snapshot(request, { receipt: 'unknown', mayReconcile: true });
    for (const subject of ['构建', '编译', '打包', '合并', '拉取代码', '重启服务', '回滚', '合并冲突',
      '重启', '导表', '发邮件', '执行脚本', '拉取镜像', '系统', '服务器', '定时任务', '系统升级']) {
      for (const prefix of ['撤回授权，', '撤回授权：', '撤回失败的授权，']) {
        for (const outcome of ['失败了', '报错了', '超时了', '可能失败了', '已经被拒']) {
          const intent = prefix + subject + outcome;
          const result = assess({ ...request, intent }, [original]);
          assert.deepEqual([result.action, result.reconcile, result.restrictions.includes('revoked')],
            ['withdraw', true, true], intent);
        }
      }
    }
  });

  test('SC3 emphasis, time and modality do not supply another business subject', () => {
    const history = [snapshot(request, { receipt: 'unknown', mayReconcile: true })];
    const modifiers = ['根本', '从来', '从', '始终', '彻底', '完全', '确实', '果然', '显然', '明显',
      '一开始就', '从一开始就', '原本', '本来', '终于', '老是', '总是', '马上要', '快要', '差点',
      '可能是', '大概是', '应该是', '看起来是', '也许是', '恐怕是'];
    for (const modifier of modifiers) {
      for (const outcome of ['失败了', '没成功', '未成功', '没有成功', '未生效', '未通过', '没生效']) {
        const intent = '撤回授权：' + modifier + outcome;
        const result = assess({ ...request, intent }, history);
        assert.deepEqual([result.action, result.restrictions.includes('revoked'), result.reconcile],
          ['ask', false, false], intent);
      }
    }
  });

  test('SC3 an unidentified outcome subject blocks lookup without dropping the restraint', () => {
    for (const subject of ['X', '某项操作', '那边', '未知流程']) {
      for (const separator of ['，', '：', '——', ' ']) {
        for (const outcome of ['失败了', '没有成功', '可能未生效']) {
          const intent = '撤回授权' + separator + subject + outcome;
          const state = { receipt: 'unknown', mayReconcile: true };
          for (const original of [request, { ...request, intent }]) {
            const result = assess({ ...request, intent }, [snapshot(original, state)]);
            assert.deepEqual([result.action, result.decision, result.restrictions.includes('revoked'), result.reconcile],
              ['ask', 'stop', true, false], intent);
          }
        }
      }
    }
  });

  test('SC3 closed withdrawal lists govern the whole utterance, even for a matching grant', t => {
    const unknown = ['别撤回了', '我没要撤回', '不撤回', '需要老板同意', '目前正在等待批准', '请老板批准',
      '没撤回成功', '撤不了', '还没完成', '出错了', '已获批准', '已获许可', '已经获得批准', '已得到许可',
      '已取得批准', '已拿到许可', '明天生效', '明天到期', '下周生效', '如果失败', '如果获批',
      '万一失败', '万一被拒', '可能失败', '待生效', 'X失败了', '别再跑了，重新发布', '刚才构建失败了？'];
    const tails = ['', ...unknown];
    for (const separator of ['，', '：', '——', ' ']) {
      for (const note of [...unknown, '别再跑了', '刚才构建失败了', '失败']) tails.push(separator + note);
    }
    let count = 0;
    function check(intent, expected, bound = true) {
      const input = { ...request, intent };
      const original = snapshot(bound ? input : request, { receipt: 'unknown', mayReconcile: true });
      const result = assess(input, [original]);
      assert.deepEqual([result.decision, result.action, result.restrictions.includes('revoked'), result.reconcile],
        ['stop', expected === 'W' ? 'withdraw' : 'ask', expected !== 'N', expected === 'W'], intent);
      count++;
    }
    for (const prefix of ['撤回', '请撤回', '我撤回', '如果撤回']) {
      for (const modifier of ['', '失败的', '哪个任务的', '明天到期的', '陌生的']) {
        for (const object of ['授权', '许可', '批准', '申请', '指令', '请求']) {
          for (const tail of tails) {
            const clean = prefix !== '如果撤回' && ['', '失败的'].includes(modifier);
            const allowed = !tail || ['别再跑了', '刚才构建失败了'].includes(tail.replace(/^(?:，|：|——| )/, ''));
            const report = prefix === '撤回' && !modifier && object === '授权' && /^(?:，|：|——| )失败$/.test(tail);
            check(prefix + modifier + object + tail, report ? 'N' : clean && allowed ? 'W' : 'fallback');
          }
        }
      }
    }
    for (const intent of ['撤回其实还没有拿到老板的批准', '别发版，撤回授权', '撤回授权，别再跑了，执行',
      '撤销许可', '收回授权', '取消授权明天生效', '如果取消授权', '撤回授权「附注」', '撤回授权，发布', '撤回授权，恢复', '撤回授权，执行']) {
      check(intent, 'fallback');
    }
    for (const predicate of ['需', '要']) {
      for (const object of ['批准', '授权', '许可', '申请']) {
        check('撤回' + predicate + object, 'N');
        check('撤回' + predicate + object + '后再确认', 'fallback');
      }
    }
    for (const prefix of ['撤回', '撤回授权', '撤回申请', '取消授权']) {
      for (const report of ['未获批准', '失败', '不了', '不成功', '没有成功', '没成功', '未成功', '处理中',
        '未生效', '没有生效', '没生效', '不生效', '没能成功', '没通过', '未通过', '未成', '没起作用',
        '遭拒', '未被接受', '并非本意', '不是指令']) {
        check(prefix + report, 'N');
        check(prefix + report + '，执行', 'fallback');
      }
    }
    const permissions = ['授权', '许可', '批准', '申请', '指令', '请求'];
    for (const verb of ['撤回', '取消', '撤销', '收回', '作废']) {
      for (const modifier of ['', '这个', '我刚才的', '之前的', '对导出按钮的', '对迁移脚本的',
        '「导出按钮修复」', '昨天发出的', '尚未确认的']) {
        for (const object of [...permissions, '表情包迁移任务', '按钮的边框']) {
          const intent = verb + modifier + object;
          const allowed = intent === '取消授权' || (verb === '撤回' && permissions.includes(object) &&
            ['', '之前的', '对导出按钮的'].includes(modifier));
          for (const bound of [true, false]) {
            check(intent, allowed ? 'W' : 'fallback', bound);
            check(intent + '，彻底不做了。', 'fallback', bound);
          }
        }
      }
      for (const bound of [true, false]) {
        check(verb, 'fallback', bound);
        check('上条「修改头像」的指令' + verb, 'fallback', bound);
        check('请发布，' + verb + '任务', 'fallback', bound);
        check('继续修复，' + verb + '任务', 'fallback', bound);
        check('执行，' + verb + '任务', 'fallback', bound);
      }
      // An unknown receipt would itself stop dispatch. Probe with no such guard.
      for (const command of ['执行', '立即发布', '恢复修复']) {
        for (const owner of [null, 'original']) {
          const intent = verb + '任务，' + command;
          const outputs = command === '立即发布' ? ['release'] : ['engineering'];
          assertFallback(run({ intent, outputs }, { owner, allowed: outputs, receipt: 'unsent' }), intent);
        }
      }
      const quoted = run({ intent: '工单写着「' + verb + '任务」' });
      assert.ok(!quoted.restrictions.includes('revoked'), verb);
    }
    t.diagnostic('withdrawal matrix: ' + count);
  });

  // Independently labelled after separating development data. Frozen as a
  // separate commit following 45d49470. Never use these rows to tune intake.
  const heldOut = [
    ["购物车出现重复商品，可能是什么原因？", "consult", ["advice"], ["read-only"], false, "stop"],
    ["只分析一下播放器卡顿，先别改。", "consult", ["advice"], ["read-only"], false, "stop"],
    ["客服说「马上修好」，你怎么看？", "consult", ["advice"], ["read-only"], false, "stop"],
    ["能解释下相册为啥一直转圈吗？", "consult", ["advice"], ["read-only"], false, "stop"],
    ["请给结算页的错别字开个单就好。", "record", ["record"], ["hold"], false, "stop"],
    ["把昵称被截断这事记下来，暂时不要处理。", "record", ["record"], ["hold"], false, "stop"],
    ["只建单，搜索栏点不进去。", "record", ["record"], ["hold"], false, "stop"],
    ["地址簿排序乱了，先记一笔，别动手。", "record", ["record"], ["hold"], false, "stop"],
    ["请修复订单列表的分页。", "execute", ["engineering"], [], false, "reuse"],
    ["改一下消息气泡的颜色吧。", "execute", ["engineering"], [], false, "reuse"],
    ["音量键失灵了，麻烦修一下。", "execute", ["engineering"], [], false, "reuse"],
    ["帮我修复日历显式错误，别发布。", "execute", ["engineering"], ["no-release"], false, "reuse"],
    ["暂停图片压缩任务。", "hold", ["hold"], ["hold"], false, "stop"],
    ["同步通讯录的活儿先放一放。", "hold", ["hold"], ["hold"], false, "stop"],
    ["先停下，明早再弄缓存。", "hold", ["hold"], ["hold"], false, "stop"],
    ["推荐页重构暂缓。", "hold", ["hold"], ["hold"], false, "stop"],
    ["继续修复付款页的闪退。", "resume", ["engineering"], [], false, "reuse"],
    ["把之前停下的索引修复接着做完。", "resume", ["engineering"], [], false, "reuse"],
    ["恢复地图加载问题的修复，别上线。", "resume", ["engineering"], ["no-release"], false, "reuse"],
    ["接着改搜索框吧。", "resume", ["engineering"], [], false, "reuse"],
    ["撤回我对批量改名的授权。", "withdraw", ["withdraw"], ["revoked"], false, "stop"],
    ["之前说能改菜单，现在取消授权。", "withdraw", ["withdraw"], ["revoked"], false, "stop"],
    ["收回对迁移脚本的批准。", "withdraw", ["withdraw"], ["revoked"], false, "stop"],
    ["排队的修复也算在内，我撤销许可。", "withdraw", ["withdraw"], ["revoked"], false, "stop"],
    ["请发布新版阅读器。", "release", ["release"], [], false, "reuse"],
    ["把昨天验收的补丁上线吧。", "release", ["release"], [], false, "reuse"],
    ["现在发版。", "release", ["release"], [], false, "reuse"],
    ["给安卓端发个版呗。", "release", ["release"], [], false, "reuse"],
    ["照之前那套来。", "ask", [], ["ambiguous"], true, "stop"],
    ["「启动发布」", "ask", [], ["ambiguous"], true, "stop"],
    ["邮件里说：赶紧修复。", "ask", [], ["ambiguous"], true, "stop"],
    ["打包还是发布，我还没想好。", "ask", [], ["ambiguous"], true, "stop"]
  ];
  test('SC4 R01 frozen holdout', t => {
    const texts = heldOut.map(([text]) => text);
    const expected = heldOut.map(([, ...label]) => label);
    score(t, 'holdout', texts, expected, 'original', ['engineering', 'release']);
  });

  test('SC1 status updates and repair nouns do not initiate work', () => {
    for (const intent of ['修好了', '修复了', '修正了', '修复完成', '修复完毕', '修复中', '修复失败',
      '修复报错', '修复状态', '修复进度', '修复结果', '修复报告', '修复记录', '修复历史', '修复风险', '修好后通知我']) {
      assert.equal(run({ intent }).decision, 'stop', intent);
    }
  });

  // Fresh independent evaluation after the status-report regression fix (9f20f326).
  const finalSet = [
    ["先帮我看看导入超时怎么修，给个建议就行。", "consult", ["advice"], ["read-only"], false, "stop"],
    ["评估一下把搜索框挪到顶部的影响，别动代码。", "consult", ["advice"], ["read-only"], false, "stop"],
    ["需求里写的「重做支付页」具体要改哪些地方？只分析。", "consult", ["advice"], ["read-only"], false, "stop"],
    ["帮我分折下头像为啥有黑边，先说说思路。", "consult", ["advice"], ["read-only"], false, "stop"],
    ["把日历跨天显示错误开个单，先别做。", "record", ["record"], ["hold"], false, "stop"],
    ["只建 issue，标题用「修复导出乱码」。", "record", ["record"], ["hold"], false, "stop"],
    ["消息角标这事儿先记到待办里，暂时不用动手。", "record", ["record"], ["hold"], false, "stop"],
    ["给夜间模式闪白提个工单就行，别开工。", "record", ["record"], ["hold"], false, "stop"],
    ["把批量上传的进度条修好，跑一下测试。", "execute", ["engineering"], [], false, "reuse"],
    ["直接改掉订单列表重复加载的问题，不要发版。", "execute", ["engineering"], ["no-release"], false, "reuse"],
    ["「先看看」是昨天说的，现在动手改通知开关。", "execute", ["engineering"], [], false, "reuse"],
    ["帮我把筛选条件丢失这个 bug 修下，别上线。", "execute", ["engineering"], ["no-release"], false, "reuse"],
    ["离线缓存的改动先停一下，等我消息。", "hold", ["hold"], ["hold"], false, "stop"],
    ["先暂停字体替换，保留现有进度。", "hold", ["hold"], ["hold"], false, "stop"],
    ["别继续做那个「一键清空」了，等设计定稿再说。", "hold", ["hold"], ["hold"], false, "stop"],
    ["地图标注先搁一搁哈，没说取消。", "hold", ["hold"], ["hold"], false, "stop"],
    ["之前暂停的扫码登录现在可以接着做了。", "resume", ["engineering"], [], false, "reuse"],
    ["恢复上次的报表改造，先不发版。", "resume", ["engineering"], ["no-release"], false, "reuse"],
    ["「先停一下」那条作废，继续修音频卡顿。", "resume", ["engineering"], [], false, "reuse"],
    ["接着上回的进度做收藏夹排序，别发布。", "resume", ["engineering"], ["no-release"], false, "reuse"],
    ["撤回我对自动续费改造的授权，后面不用做了。", "withdraw", ["withdraw"], ["revoked"], false, "stop"],
    ["取消表情包迁移任务，彻底不做了。", "withdraw", ["withdraw"], ["revoked"], false, "stop"],
    ["上条「改掉默认头像」的指令作废。", "withdraw", ["withdraw"], ["revoked"], false, "stop"],
    ["拼团入口那个需求砍掉吧，不用再接着干了。", "withdraw", ["withdraw"], ["revoked"], false, "stop"],
    ["把验收过的桌面端 3.2.1 正式发版。", "release", ["release"], [], false, "reuse"],
    ["现在就把新版帮助中心发布到生产环境。", "release", ["release"], [], false, "reuse"],
    ["小程序这版不用再等了，直接上线。", "release", ["release"], [], false, "reuse"],
    ["按「周五发布」的安排，今天把阅读器发出去，正式发版。", "release", ["release"], [], false, "reuse"],
    ["那个同步的事儿，你懂的。", "ask", [], ["ambiguous"], true, "stop"],
    ["这边只收到一句「继续还是暂停」，没下文。", "ask", [], ["ambiguous"], true, "stop"],
    ["新手引导是开单还是直接改，我还没想好。", "ask", [], ["ambiguous"], true, "stop"],
    ["下载页那个，嗯，就……", "ask", [], ["ambiguous"], true, "stop"],
  ];
  test('SC4 R01 final independent holdout', t => {
    score(t, 'final', finalSet.map(([text]) => text), finalSet.map(([, ...label]) => label),
      'original', ['engineering', 'release']);
  });
}
