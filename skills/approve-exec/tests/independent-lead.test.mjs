import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directAcceptor, resolveCharterSessions } from '../scripts/lib/session-ref.mjs';
import { toBuild } from '../scripts/to-build.mjs';
import { acceptanceGate } from '../../build-accept/scripts/accept.mjs';

const host = 'a'.repeat(64);
const localValues = { device_ids: { 'm4-pro': host, m3max: host }, session_ids: { build: 'central', independent_lead: 'lead' } };
const lead = host + '::lead';
const central = host + '::central';

test('在办独立单从旧章程改投主控，总单不变，缺配置暂停交接', () => {
  for (const acceptor_session of ['local:build', central]) {
    const charter = { mode: 'direct', acceptor_session };
    assert.equal(resolveCharterSessions(charter, { localValues }).acceptor_session, lead);
    assert.equal(resolveCharterSessions({ ...charter, mode: 'lead' }, { localValues }).acceptor_session, central);
    assert.equal(charter.acceptor_session, acceptor_session);
  }
  const messages = [];
  assert.equal(directAcceptor({ ...localValues, session_ids: { build: 'central' } }, null, m => messages.push(m)), null);
  assert.match(messages[0], /暂停投递/);
  for (const invalid of [undefined, 12, 'bad address', 'central', central]) {
    const values = {...localValues,session_ids:{build:'central',independent_lead:invalid}};
    assert.equal(directAcceptor(values, central, ()=>{}), null);
    for (const old of [central, 'local:build', undefined]) {
      assert.equal(resolveCharterSessions({mode:'direct',acceptor_session:old},{localValues:values}).acceptor_session,null);
    }
    assert.throws(()=>toBuild({mode:'direct',kind:'handoff',localValues:values}), /暂停投递/);
  }
});

test('执行人不能绕过主控，第三次退回和用户点名可转达', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'lead-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const base = { mode: 'direct', localValues, stateDir, ref: 'org/repo#1', topic: '问题', body: '核对证据' };
  for (const kind of ['handoff', 'incident']) {
    assert.throws(() => toBuild({ ...base, kind, target: central }), /主控/);
    assert.equal(toBuild({ ...base, kind }).target_session_id, lead);
  }
  const escalation = { ...base, sender: lead, kind: 'incident', reason: 'third-rejection' };
  assert.throws(() => toBuild({ ...escalation, round: 2 }), /第三次/);
  assert.equal(toBuild({ ...escalation, round: 3 }).target_session_id, central);
  assert.equal(toBuild({ ...base, sender: lead, kind: 'need-user', reason: 'user-action',
    answers: { approved: false, skipped: false, userOnly: true } }).target_session_id, central);
});

test('主控拒绝总单，自动关闭仍验收，同一交接已有结论才跳过', () => {
  assert.throws(() => acceptanceGate({ standalone: false }, 'independent_lead'), /总单/);
  const report = { standalone: true, root: { issue: { state: 'closed', state_reason: 'completed' } },
    handoffs: [{comment:{id:1}}], revision: 'v1', verdicts: [] };
  assert.equal(acceptanceGate(report, 'independent_lead'), undefined);
  report.root.issue.state = 'open';
  for (const result of ['不通过', '待人工手测', '待上线后核']) {
    report.verdicts = [{revision: 'v1', result, comment:{id:2}}];
    assert.equal(Boolean(acceptanceGate(report, 'independent_lead')?.skipped), result === '不通过');
  }
});

import { driftTarget, driftPayload } from '../../build-accept/scripts/deploy-drift.mjs';

test('漂移提醒一律发给 BUILD，不建转送会话，同机去前缀', () => {
  const alert = { repo: 'org/repo', prs: [1] };
  const values = { ...localValues, device_ids: { ...localValues.device_ids, m3max: 'c'.repeat(64) } };
  assert.equal(driftTarget(alert, 'central', { standalone: () => true }, values), 'central');
  assert.equal(driftTarget({ ...alert, prs: [1, 2] }, 'central', { standalone: (_, n) => n === 1 }, values), 'central');
  assert.equal(driftTarget(alert, 'central', { standalone: () => false }, values), 'central');
  const frame = driftPayload('c'.repeat(64) + '::central', '提醒', values);
  assert.deepEqual(frame, { target_session_id: 'central', message: '提醒' });
  assert.equal('title' in frame, false);
  assert.equal('silent' in frame, false);
  assert.equal(driftPayload(lead, '提醒', values).target_session_id, 'lead');
});
