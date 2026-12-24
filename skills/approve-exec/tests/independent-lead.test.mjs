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

test('在办独立单从旧章程改投主控，总单不变，缺配置明确回退', () => {
  for (const acceptor_session of ['local:build', central]) {
    const charter = { mode: 'direct', acceptor_session };
    assert.equal(resolveCharterSessions(charter, { localValues }).acceptor_session, lead);
    assert.equal(resolveCharterSessions({ ...charter, mode: 'lead' }, { localValues }).acceptor_session, central);
    assert.equal(charter.acceptor_session, acceptor_session);
  }
  const messages = [];
  assert.equal(directAcceptor({ ...localValues, session_ids: { build: 'central' } }, null, m => messages.push(m)), central);
  assert.match(messages[0], /回退到 BUILD/);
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

test('主控拒绝总单，跳过已关独立单', () => {
  assert.throws(() => acceptanceGate({ standalone: false }, 'independent_lead'), /总单/);
  assert.ok(acceptanceGate({ standalone: true, root: { issue: { state: 'closed' } }, verdicts: [] }, 'independent_lead').skipped);
});
