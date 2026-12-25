import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindings, installBindings } from './lead-fixture.mjs';
import { toBuild } from '../scripts/to-build.mjs';

const root = join(import.meta.dirname, '..');
const docs = [
  readFileSync(join(root, 'SKILL.md'), 'utf8'),
  readFileSync(join(root, 'README.md'), 'utf8'),
  readFileSync(join(root, 'references/owner-protocol.md'), 'utf8'),
  readFileSync(join(root, '../build-accept/SKILL.md'), 'utf8'),
  readFileSync(join(root, '../build-accept/README.md'), 'utf8'),
].join('\n');

test('#175 SC6：BUILD 只接收四种固定消息，执行会话只向 lead_session 汇报', () => {
  for (const prefix of [
    '[批准执行] 交接验收',
    '[批准执行] 需要用户点名',
    '[批准执行] 改总 issue 范围',
    '[批准执行] 事故或卡住',
  ]) assert.ok(docs.includes(prefix), prefix);
  assert.match(docs, /只向 `lead_session` 汇报/);
  for (const old of ['发给 BUILD 做合并前验收', '请 BUILD 决策', '完成后告诉 BUILD', '[批准执行] 合并前验收请求', 'build_premerge']) {
    assert.equal(docs.includes(old), false, `不应恢复旧要求：${old}`);
  }
});

test('#208、原技能仓 #248：direct 执行会话发给 BUILD 的只有交接验收、需要用户点名、事故或卡住 3 种', () => {
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  const skill = readFileSync(join(root, 'SKILL.md'), 'utf8');
  const start = protocol.indexOf('| direct 时机 | 第一行 |');
  assert.ok(start >= 0, 'owner-protocol.md 缺 direct 消息表');
  const rows = protocol.slice(start).split('\n\n')[0].split('\n').slice(2);
  const kinds = rows.map((row) => row.match(/`\[批准执行\] ([^<`·]+?) [<·]/)?.[1]);
  assert.deepEqual(kinds, ['交接验收', '需要用户点名', '事故或卡住']);
  for (const kind of kinds) assert.ok(docs.includes(`[批准执行] ${kind}`), `${kind} 应是 BUILD 四种固定消息之一`);
  assert.match(protocol, /direct 模式(?:没有|不另开) lead，上表的消息一条都不发/);
  assert.match(skill, /发给 BUILD 的 `acceptor_session` 只有交接验收、需要用户点名、事故或卡住 3 种/);
});

test('#675 SC3：direct 模式只允许交接验收、点名、事故 3 种消息，不读 independent_lead 也不接受 --sender 转达', (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'direct-kinds-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  installBindings(t, { build: 'receiver' });
  const receiver = bindings['m4-pro'] + '::receiver';
  const charter = { mode: 'direct', acceptor_session: receiver };
  const base = { charter, mode: 'direct', stateDir, ref: 'org/repo#1', topic: '验收', body: '核对证据' };
  const handoff = toBuild({ ...base, kind: 'handoff', round: '1' });
  assert.match(handoff.message, /^\[批准执行\] 交接验收 · 第 1 次 org\/repo#1\n核对证据$/);
  assert.equal(handoff.target_session_id, receiver);
  const needUser = toBuild({
    ...base, kind: 'need-user', reason: 'user-action',
    answers: { approved: false, skipped: false, userOnly: true },
  });
  assert.match(needUser.message, /^\[批准执行\] 需要用户点名 org\/repo#1\n/);
  assert.equal(needUser.target_session_id, receiver);
  const incident = toBuild({ ...base, kind: 'incident' });
  assert.equal(incident.target_session_id, receiver);
  assert.match(incident.message, /^\[批准执行\] 事故或卡住 org\/repo#1\n核对证据$/);
  assert.throws(() => toBuild({ ...base, kind: 'scope-change' }), /direct 禁发改总 issue 范围/);
  assert.throws(() => toBuild({ ...base, kind: 'incident', reason: 'third-rejection', round: '3' }), /交接轮次无效/);
  const script = fileURLToPath(new URL('../scripts/to-build.mjs', import.meta.url));
  const rejected = spawnSync(process.execPath, [
    script, '--mode', 'direct', '--kind', 'incident', '--sender', 'lead',
    '--ref', 'org/repo#1', '--topic', '转达', '--body', '内容',
  ], { encoding: 'utf8', env: { ...process.env, APPROVE_EXEC_STATE_DIR: stateDir } });
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /--sender/);
});

test('#316 SC1：公开仓推送放行走「事故或卡住」，第二行格式固定写在 owner-protocol 两张消息表和 build-accept', () => {
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  const buildAccept = readFileSync(join(root, '../build-accept/SKILL.md'), 'utf8');
  const line = '推送放行 <owner/repo> <分支> <40 位 head>';
  const tableRow = (header, keyword) => {
    const start = protocol.indexOf(header);
    assert.ok(start >= 0, `owner-protocol.md 缺消息表：${header}`);
    return protocol.slice(start).split('\n\n')[0].split('\n').find((row) => row.includes(keyword)) ?? '';
  };
  assert.ok(tableRow('| 时机 | 第一行 |', '`批准执行卡住 <子 issue>`').includes(line), 'lead 表「卡住」一行缺推送放行格式');
  assert.ok(tableRow('| direct 时机 | 第一行 |', '`[批准执行] 事故或卡住 <独立 issue>`').includes(line), 'direct 表「事故或卡住」一行缺推送放行格式');
  assert.match(protocol, /每个 head 只发一条/);
  assert.match(protocol, /新 head 只是把 main 合进来、PR 自身改动的文件集合不变时，不用再请求/);
  assert.ok(buildAccept.includes(line), 'build-accept 缺推送放行处理');
  for (const invented of ['推送放行' + '请求', '请' + '放行']) {
    assert.equal(docs.includes(invented), false, `不应出现自编格式：${invented}`);
  }
});
