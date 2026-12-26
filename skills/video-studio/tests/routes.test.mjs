import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  VIDEO_ROLES,
  assertVideoRoute,
  buildAllDispatchTemplates,
  buildDispatchTemplate,
  buildFilmDispatchTemplate,
} from '../scripts/lib/dispatch.mjs';
import { SKILL_ROOT, createTempEnv } from './fixtures/helpers.mjs';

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

import { chooseCrew, checkCrew, checkRemoteCrew, recordDispatchReceipt } from '../scripts/lib/dispatch.mjs';

test('SC1 旧片与新片主选不可用均等待恢复，绝不回落到 Opus 5.6', () => {
  const gpt = 'gpt-6.3-astra';
  assert.deepEqual(chooseCrew().qc.map(c => c.harness), ['acp', 'pi']);
  assert.deepEqual(chooseCrew().lead.map(c => c.model), ['gemini-4-neon']);
  // 旧片主选 Astra 不可用时，制作退到 Neon 且无非 5.6 独立主控，必须等待而非落到 Opus 5.6
  assert.throws(() => chooseCrew([gpt]), /等待/);
  // 旧片制作实际为 Neon 且 Astra 可用时，主控使用 Astra、验片使用 Muse
  const neonLegacy = chooseCrew([], false, { makeModel: 'gemini-4-neon' });
  assert.equal(neonLegacy.make.model, 'gemini-4-neon');
  assert.deepEqual(neonLegacy.qc.map(c => c.harness), ['pi']);
  assert.deepEqual(neonLegacy.lead.map(c => c.model), ['gpt-6.3-astra']);
  // 新片由 Neon 制作、Muse 验片、Astra 主控；主控不可用时等待，不回落到 Opus 5.6
  const modern = chooseCrew([], true);
  assert.equal(modern.make.model, 'gemini-4-neon');
  assert.deepEqual(modern.qc.map(c => c.model), ['muse-ember-1.1']);
  assert.deepEqual(modern.lead.map(c => c.model), ['gpt-6.3-astra']);
  assert.throws(() => chooseCrew([gpt], true), /等待/);
});

test('SC2 真实回执缺失、撞车、换人均不接受', () => {
  const doc = (session_id, current_route) => ({ ok: true, session_id, current_route });
  const { make, qc, lead } = chooseCrew();
  const input = { make: doc('a', make), qc: doc('b', qc[0]), lead: doc('c', lead[0]) };
  const original = checkCrew(input);
  assert.throws(() => checkCrew({}), /get_task_digest/);
  assert.throws(() => checkCrew({ ...input, qc: doc('b', make) }, original), /撞车/);
  assert.throws(() => checkCrew({ ...input, make: doc('a', lead[0]) }), /撞车/);
  assert.throws(() => checkCrew({ ...input, qc: doc('b', qc[1]) }, original), /重新验片/);
  assert.throws(() => checkCrew({ ...input, lead: doc('d', lead[0]) }, original), /get_task_digest/);
});

test('#691 新旧片续办、手选、别名、执行中切换与派工登记均拒绝 Opus 5.6', () => {
  const doc = (session_id, harness, model) => ({ ok: true, session_id, current_route: { harness, model } });
  const neonMake = doc('m1', 'acp', 'gemini-4-neon');
  const museQc = doc('q1', 'pi', 'meta/muse-ember-1.1');
  const astraLead = doc('l1', 'codex', 'gpt-6.3-astra');

  // 新旧片合法正例均通过
  const legacyOk = checkCrew({ make: neonMake, qc: museQc, lead: astraLead }, {}, false);
  assert.equal(legacyOk.lead.model, 'gpt-6.3-astra');
  const modernOk = checkCrew({ make: neonMake, qc: museQc, lead: astraLead }, {}, true);
  assert.equal(modernOk.lead.model, 'gpt-6.3-astra');
  // #698 迁入双路片正反例：合法 Neon 制作 + Muse 双路验片 + Astra 主控放行，Opus 5.6 及别名在主控/验片均拒收
  const migratedDualOk = checkCrew({ make: neonMake, qc: museQc, lead: astraLead }, {}, true, { legacyDualQc: true, qcRoute: 'video-qc' });
  assert.equal(migratedDualOk.lead.model, 'gpt-6.3-astra');
  const migratedDualBOk = checkCrew({ make: neonMake, qc: museQc, lead: astraLead }, {}, true, { legacyDualQc: true, qcRoute: 'video-qc-b' });
  assert.equal(migratedDualBOk.lead.model, 'gpt-6.3-astra');

  // 新旧片与迁入双路片主控、验片、执行中切换为 Opus 5.6 或任意别名均拒绝
  for (const alias of ['claude-opus-5-6', 'claude-opus-5.6', 'opus56', 'anthropic/claude-opus-5-6', 'claude-opus-5-6-20261225']) {
    for (const modern of [false, true]) {
      assert.throws(() => checkCrew({ make: neonMake, qc: museQc, lead: doc('l1', 'cc', alias) }, {}, modern), /Opus 5\.6/);
      assert.throws(() => checkCrew({ make: neonMake, qc: museQc, lead: doc('l1', 'cc', alias) }, modern ? modernOk : legacyOk, modern), /Opus 5\.6/);
      assert.throws(() => checkCrew({ make: neonMake, qc: doc('q1', 'cc', alias), lead: astraLead }, {}, modern), /Opus 5\.6/);
    }
    for (const qcRoute of ['video-qc', 'video-qc-b']) {
      assert.throws(() => checkCrew({ make: neonMake, qc: museQc, lead: doc('l1', 'cc', alias) }, {}, true, { legacyDualQc: true, qcRoute }), /Opus 5\.6/);
      assert.throws(() => checkCrew({ make: neonMake, qc: doc('q1', 'cc', alias), lead: astraLead }, {}, true, { legacyDualQc: true, qcRoute }), /Opus 5\.6/);
    }
  }

  // 云端阵容核验拒绝 Opus 5.6 主控
  const roster = [
    { role: 'lead', session_id: 'l1', provider_id: 'anthropic', model: 'claude-opus-5-6', harness: 'cc', at: 'US-Linux' },
    { role: 'make', session_id: 'm1', provider_id: 'acp-plugin:_root__cindy-antigravity-acp:agy', model: 'gemini-4-neon', harness: 'acp', at: 'PC' },
    { role: 'qc', session_id: 'q1', provider_id: 'xd', model: 'meta/muse-ember-1.1', harness: 'pi', at: 'M4 PRO' },
  ];
  const digests = roster.map((slot, i) => ({
    ok: true,
    session_id: slot.session_id,
    managed_by: 'model-group',
    model_group: ['video-lead', 'video-make', 'video-qc-b'][i],
    capabilities: [['dispatch', 'make', 'av'][i]],
    current_route: { provider_id: slot.provider_id, model: slot.model, harness: slot.harness, at: slot.at },
  }));
  assert.throws(() => checkRemoteCrew(roster, digests), { ruleCode: 'WAIT_FOR_CREW' });

  // dispatch record 拒绝携带 Opus 5.6 回执的登记
  const tmp = createTempEnv('vs-routes-56-');
  try {
    const filmDir = join(tmp.root, 'film');
    mkdirSync(filmDir, { recursive: true });
    writeFileSync(join(filmDir, 'film.json'), JSON.stringify({ codename: 'synth-56', title: 'synth' }));
    assert.throws(
      () => recordDispatchReceipt(filmDir, {
        role: 'lead',
        receipt: JSON.stringify({
          managed_by: 'model-group',
          model_group: 'video-lead',
          session_id: 'lead-56',
          current_route: { harness: 'cc', model: 'claude-opus-5-6' },
        }),
        env: tmp.env,
      }),
      { ruleCode: 'FORBIDDEN_MODEL_ROLE' },
    );
  } finally {
    tmp.cleanup();
  }
});

test('#691 回归：旧片 make=gemini-4-neon、lead=gpt-6.3-astra 时 dispatch qc|lead|make 正常出模板，真不可用才等', () => {
  const tmp = createTempEnv('vs-routes-legacy-neon-');
  try {
    const localCfgPath = join(tmp.root, 'local-values.json');
    writeFileSync(localCfgPath, JSON.stringify({ device_ids: { 'm4-pro': 'test-device-m4-001' } }));
    const env = { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: localCfgPath };
    const filmDir = join(tmp.root, 'film');
    mkdirSync(filmDir, { recursive: true });
    writeFileSync(join(filmDir, 'film.json'), JSON.stringify({ codename: 'legacy-neon', title: 'Legacy Neon' }));

    const digests = {
      make: { ok: true, session_id: 'm1', current_route: { harness: 'acp', model: 'gemini-4-neon' } },
      lead: { ok: true, session_id: 'l1', current_route: { harness: 'codex', model: 'gpt-6.3-astra' } },
    };
    const digestsPath = join(tmp.root, 'digests.json');
    writeFileSync(digestsPath, JSON.stringify(digests));

    // 函数直调：qc / lead / make 全部出模板且读回正确
    assert.deepEqual(buildFilmDispatchTemplate(filmDir, 'qc', { digests, env }).allowed_readbacks, ['pi/muse-ember-1.1']);
    assert.deepEqual(buildFilmDispatchTemplate(filmDir, 'lead', { digests, env }).allowed_readbacks, ['codex/gpt-6.3-astra']);
    assert.deepEqual(buildFilmDispatchTemplate(filmDir, 'make', { digests, env }).allowed_readbacks, ['acp/gemini-4-neon']);

    // CLI：vs.mjs dispatch qc|lead|make --film <旧片> --digests <file> 均退出码 0
    const vsCli = join(SKILL_ROOT, 'scripts', 'vs.mjs');
    for (const [role, expectedReadback] of [
      ['qc', 'pi/muse-ember-1.1'],
      ['lead', 'codex/gpt-6.3-astra'],
      ['make', 'acp/gemini-4-neon'],
    ]) {
      const res = spawnSync(process.execPath, [vsCli, 'dispatch', role, '--film', filmDir, '--digests', digestsPath], {
        encoding: 'utf8',
        env: { ...process.env, ...env },
      });
      assert.equal(res.status, 0, `${role} 失败：${res.stderr || res.stdout}`);
      const parsed = JSON.parse(res.stdout);
      assert.deepEqual(parsed.allowed_readbacks, [expectedReadback]);
    }

    // 当唯一主控 Astra 真正不可用时仍报 WAIT_FOR_CREW（不回落 Opus 5.6）
    assert.throws(
      () => buildFilmDispatchTemplate(filmDir, 'qc', { digests, unavailable: ['gpt-6.3-astra'], env }),
      { ruleCode: 'WAIT_FOR_CREW' },
    );
  } finally {
    tmp.cleanup();
  }
});

test('#691 回归：dispatch record 拒绝嵌套在 result/data.current_route 内的 Opus 5.6 及别名，放行合法嵌套回执', () => {
  const tmp = createTempEnv('vs-routes-nested-56-');
  try {
    const filmDir = join(tmp.root, 'film');
    mkdirSync(filmDir, { recursive: true });
    writeFileSync(join(filmDir, 'film.json'), JSON.stringify({ codename: 'nested-56', title: 'Nested 56' }));

    const badPayloads = [
      {
        result: {
          session_id: 'L1',
          managed_by: 'model-group',
          model_group: 'video-lead',
          current_route: { harness: 'cc', model: 'claude-opus-5-6' },
        },
      },
      {
        data: {
          result: {
            session_id: 'L2',
            managed_by: 'model-group',
            model_group: 'video-lead',
            current_route: { harness: 'cc', merged: { model: 'opus56' } },
          },
        },
      },
    ];
    for (const payload of badPayloads) {
      assert.throws(
        () => recordDispatchReceipt(filmDir, { role: 'lead', receipt: JSON.stringify(payload), env: tmp.env }),
        { ruleCode: 'FORBIDDEN_MODEL_ROLE' },
      );
    }

    // 合法嵌套回执（即使 label 文本含「禁用 Opus 5.6」）应正常登记
    const ok = recordDispatchReceipt(filmDir, {
      role: 'lead',
      receipt: JSON.stringify({
        result: {
          session_id: 'L-astra',
          managed_by: 'model-group',
          model_group: 'video-lead',
          label: '禁用 Opus 5.6 核验',
          current_route: { harness: 'codex', model: 'gpt-6.3-astra' },
        },
      }),
      env: tmp.env,
    });
    assert.equal(ok.ok, true);
  } finally {
    tmp.cleanup();
  }
});

test('#763 新片模板在实际收件字段内保留职责和唯一任务', () => {
  const tmp = createTempEnv('vs-task-');
  try {
    const configPath = join(tmp.root, 'local-values.json');
    writeFileSync(configPath, JSON.stringify({ device_ids: { 'm4-pro': 'test-device' } }));
    const task = '只改第 3 镜灯光';
    for (const role of ['lead', 'make', 'qc']) {
      for (const key of [null, 'prompt', 'message']) {
        const tpl = buildDispatchTemplate(role, key ? { [key]: task } : {}, { modern: true, configPath });
        const group = role === 'qc' ? 'video-qc-b' : 'video-' + role;
        const calls = role === 'lead' ? [tpl.send_to_session] : role === 'qc' ? [tpl.create_worker] : [tpl.send_to_session, tpl.create_worker];
        for (const call of calls) {
          assert.equal(call.model_group, group);
          const body = call === tpl.send_to_session ? call.message : call.initial_task;
          assert.match(body, { lead: /director_session.*active/, make: /镜头契约.*下单前过门禁.*【已收尾】/, qc: /questions\.json.*独立看图验片.*vision\.json/ }[role]);
          assert.equal(body.split(task).length - 1, key ? 1 : 0, role + '/' + key);
        }
      }
    }
  } finally {
    tmp.cleanup();
  }
});
