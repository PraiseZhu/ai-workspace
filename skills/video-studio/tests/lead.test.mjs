import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkLead } from '../scripts/lib/reconcile-rules.mjs';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';

test('在制片从实际回执查独立主控，覆盖旧导演兼任制作', () => {
  const maker = { id: 'old', current_route: { model: 'a', harness: 'codex' } };
  const lead = { id: 'lead', current_route: { model: 'b', harness: 'cc' }, online: true, producing: false };
  const check = (candidates, complete = true) => checkLead({ candidates, makers: [maker], complete });
  for (const bad of [[], [maker], [{ ...lead, online: false }], [{ ...lead, producing: true }],
    [{ ...lead, current_route: { model: 'p/a', harness: 'cc' } }],
    [{ ...lead, current_route: { model: 'b', harness: 'codex' } }]]) {
    assert.equal(check(bad).action, 'request');
  }
  assert.deepEqual(check([maker, lead]), { action: 'use', id: 'lead' });
  assert.equal(check([], false).action, 'verify');
  assert.equal(check([{ ...lead, current_route: {} }]).action, 'verify');
  assert.equal(check([lead, { ...lead, id: 'another' }]).action, 'verify');
});

test('主控或制作回执缺少身份时先核实', () => {
  assert.equal(checkLead({ complete: true, candidates: [{}], makers: [{}] }).action, 'verify');
});

function runtimeReceipt({ modelGroup = 'video-qc-b', managedBy = 'model-group', sessionId = 'sess-qcb-1', omit = [] } = {}) {
  const routeSource = { kind: 'device', provider_device_id: 'dev-provider', provider_device_name: 'M4' };
  if (!omit.includes('managed_by')) routeSource.managed_by = managedBy;
  if (!omit.includes('model_group')) routeSource.model_group = { id: modelGroup, name: modelGroup };
  return {
    ok: true,
    session_id: sessionId,
    phase: 'completed',
    effective: { harness: 'pi', model: 'meta/muse-ember-1.1', provider_id: 'xd' },
    fallback_enabled: true,
    route_source: routeSource,
  };
}

test('SC4 旧片可登记 qc-b（video-qc-b）派工回执；写死模型或错路由仍拒收；新片规则不变', (t) => {
  const tmp = createTempEnv('vs-sc4-qcb-');
  t.after(tmp.cleanup);
  const filmDir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

  const send = (runFn, env, role, doc) => {
    const p = join(tmp.root, `rec-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(p, JSON.stringify(doc), 'utf8');
    return runFn(['dispatch', 'record', '--film', filmDir, '--role', role, '--receipt', p, '--json'], env);
  };

  // 1. 旧片登记 qc-b + video-qc-b + model-group → 成功写入 workers.jsonl
  const okRes = send(runVs, tmp.env, 'qc-b', runtimeReceipt());
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
  const okOut = JSON.parse(okRes.stdout);
  assert.equal(okOut.record.role, 'qc-b');
  assert.equal(okOut.record.model_group, 'video-qc-b');
  const lines = readFileSync(join(filmDir, 'workers.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].role, 'qc-b');

  // 2. 旧片 qc-b 错路由（video-qc）与模型被写死（缺 managed_by / 非 model-group）仍拒收
  const wrongRoute = send(runVs, tmp.env, 'qc-b', runtimeReceipt({ modelGroup: 'video-qc' }));
  assert.equal(wrongRoute.status, 2);
  assert.equal(JSON.parse(wrongRoute.stdout).code, 'ROUTE_MISMATCH');

  const hardcoded = send(runVs, tmp.env, 'qc-b', runtimeReceipt({ omit: ['managed_by'] }));
  assert.equal(hardcoded.status, 2);
  assert.equal(JSON.parse(hardcoded.stdout).code, 'MANAGED_BY_EMPTY');

  const manual = send(runVs, tmp.env, 'qc-b', runtimeReceipt({ managedBy: 'manual' }));
  assert.equal(manual.status, 2);
  assert.equal(JSON.parse(manual.stdout).code, 'NOT_ROUTE_MANAGED');

  // 3. 新片（签完开拍定稿）保持原规则：只认 --role qc 对应 video-qc-b，不收 --role qc-b
  const signing = createTestSigningEnv(join(tmp.root, 'skills'), tmp.env);
  const boardDir = join(filmDir, 'review', 'pack');
  writeSyntheticPng(join(boardDir, 'board.png'), 1920, 1080, 'board');
  const g0Req = signing.runVs(['gate', 'request', '--film', filmDir, '--gate', 'g0', '--pack', boardDir, '--video-model', 'minimax-h3', '--json'], signing.envVerify);
  assert.equal(g0Req.status, 0, g0Req.stdout + g0Req.stderr);
  const g0Sign = signing.runVs(['gate', 'sign', '--request', JSON.parse(g0Req.stdout).request_path, '--decision', 'pass', '--words', '开拍', '--json'], signing.envSign);
  assert.equal(g0Sign.status, 0, g0Sign.stdout + g0Sign.stderr);

  const modernQcB = send(signing.runVs, signing.envVerify, 'qc-b', runtimeReceipt({ sessionId: 'sess-modern-qcb' }));
  assert.equal(modernQcB.status, 1);
  assert.equal(JSON.parse(modernQcB.stdout).code, 'UNKNOWN_VIDEO_ROLE');

  const modernQc = send(signing.runVs, signing.envVerify, 'qc', runtimeReceipt({ sessionId: 'sess-modern-qc' }));
  assert.equal(modernQc.status, 0, modernQc.stdout + modernQc.stderr);
  assert.equal(JSON.parse(modernQc.stdout).record.model_group, 'video-qc-b');
});
