import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { delivery, fragment, localKnowledge } from '../scripts/lib/knowledge-delivery.mjs';
import { specialtySuffix } from '../scripts/lib/specialty.mjs';
import { buildPackets } from '../../pr-merge/scripts/review-packets.mjs';
import { sectionText, splitSections, toScope } from '../scripts/lib/issue.mjs';

const repo = 'PraiseZhu/ai-workspace';
const ref = repo + '#11';
const scope = ['skills/approve-exec/scripts/batch.mjs'];
const author = 'PraiseZhu';
const head = 'a'.repeat(40);
const audience = ['build', 'lead', 'executor', 'reviewer', 'tester', 'acceptance'];
const roles = Object.fromEntries(audience.map(role => [role, { specialty: true }]));
const knowledge = { repo, ref, author, roles, scope, pr: 12, head, newTask: true };
const input = { knowledge, repo, ref, scope, author, head, pr: 12, setting: 'workspace', role: 'executor' };

test('按角色比较旧说明、默认字节和按需回读，静态消费者不需要会话历史', t => {
  const body = '## 范围\n- `' + scope[0] + '`：验证';
  const old = specialtySuffix({ repo, ref, body, setting: 'workspace' });
  assert.match(old, /【dispatch】/);
  const versions = new Set();
  for (const role of audience) {
    const args = { ...input, role };
    const packet = delivery(args);
    versions.add(packet.source);
    const bytes = Buffer.byteLength(packet.text) + 2;
    assert.ok(bytes <= 2048);
    assert.match(packet.text, /specialty:dispatch@1 specialties\/workspace.json/);
    assert.match(packet.text, /无法回读时待核/);
    assert.ok(!Object.hasOwn(packet, 'items'));
    const version = packet.text.match(/查询版本 ([a-f0-9]{64})/)[1];
    const { detail } = fragment(structuredClone(args), { version, keys: ['specialty:dispatch'] });
    assert.deepEqual(detail.items[0].reasons, scope);
    assert.equal(detail.source, packet.source);
    assert.equal(delivery({ ...args, role: role === 'tester' ? 'lead' : 'tester' }, { version }), null);
    t.diagnostic(JSON.stringify({ role, bytes, oldBytes: Buffer.byteLength(old), recovered: detail.items.length }));
  }
  assert.equal(versions.size, 1);
  // 只传静态文本或 JSON，模型、插件和历史不参与授权或选择。
  for (const [engine, role] of [['Claude Code','build'], ['Codex','executor'], ['Pi','tester'], ['Antigravity','reviewer']]) {
    const packet = delivery({ ...input, role });
    const wire = JSON.parse(JSON.stringify(packet));
    assert.equal(wire.source, [...versions][0], engine);
    assert.match(wire.text, /specialty:dispatch/, engine);
  }
});

test('资料来源、收件角色、任务、作者与试点开关必须同时匹配', () => {
  for (const patch of [{ role: 'other' }, { setting: 'canvas' }, { author: undefined }, { scope: ['README.md'] },
    { knowledge: { ...knowledge, roles: { build: roles.build } } }, { knowledge: { ...knowledge, newTask: false } },
    { ref: repo + '#12' }, { author: 'other', knowledge: { ...knowledge, author: 'other' } }])
    assert.equal(delivery({ ...input, ...patch }), null);
  assert.equal(delivery(input, { keys: ['specialty:dispatch'] }), null);
  assert.equal(delivery(input, { version: delivery(input).version, keys: ['product:R1'] }), null);
});

test('长清单点名优先，授权隔离、冲突、失效和分页不泄漏原文', t => {
  const base = resolve('_tmp');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'delivery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rules = Array.from({ length: 90 }, (_, i) => ({
    id: 'R' + i, revision: 'v1', status: 'active', file: 'docs/R' + i + '.md', paths: scope,
  }));
  rules.push({ ...rules[0], revision: 'v2' });
  const raw = JSON.stringify({ repo, version: 'r1', rules });
  const digest = createHash('sha256').update(raw).digest('hex');
  const file = join(root, 'knowledge.json');
  writeFileSync(file, raw);
  const record = join(root, 'record.json');
  writeFileSync(record, JSON.stringify({ ...knowledge, root, digest, version: 'r1',
    roles: { ...roles, lead: { product: true } }, named: [{ id: 'R89', mode: '保持' }, { id: 'gone', mode: '改动' }] }));
  const args = { ...input, knowledge: localKnowledge(record), role: 'lead' };
  const { version, text } = delivery(args);
  assert.ok(Buffer.byteLength(text) + 2 <= 2048);
  assert.match(text, /未列[1-9]\d* 冲突1 缺失1[^]*必读 保持 product:R89/);
  assert.ok(!text.includes(root));
  const first = delivery(args, { version });
  assert.deepEqual(first.conflicts, ['R0']);
  assert.deepEqual(first.missing, ['gone']);
  assert.equal(first.next, 64);
  const second = delivery(args, { version, offset: first.next });
  assert.equal(second.next, null);
  assert.equal(new Set([...first.items, ...second.items].map(i => i.key)).size, 89);
  assert.doesNotMatch(delivery({ ...args, role: 'tester' }).text, /R89|gone|product:/);
  writeFileSync(file, '{}');
  assert.equal(fragment(args, { version }).pending, true);
  assert.match(fragment(args, { version }).text, /待核/);
  assert.equal(delivery(args), null);
  writeFileSync(record, '{');
  assert.equal(localKnowledge(record), null);
});

// 只读对照：KNOWLEDGE_REPLAY 传公开 PR 的 number/state/headRefOid/files/author/body 及原任务 issueBody。
test('公开已合入任务离线组包', { skip: !process.env.KNOWLEDGE_REPLAY }, t => {
  const live = JSON.parse(process.env.KNOWLEDGE_REPLAY);
  assert.equal(live.state, 'MERGED');
  const issue = live.body.match(/任务 issue：([\w./-]+#\d+)/)[1];
  const files = live.files.map(f => ({ filename: f.path }));
  const actual = toScope(sectionText(splitSections(live.issueBody), '范围'), issue);
  const k = { ...knowledge, scope: actual, ref: issue, pr: live.number, head: live.headRefOid, author: live.author.login };
  const pr = { login: k.author, head: k.head, base: 'main' };
  const args = { repo, issue, number: k.pr, files, specialty: 'workspace', author: { harness: 'acp', model: 'gemini-4-neon' } };
  const before = buildPackets(args, pr);
  const after = buildPackets({ ...args, knowledge: k }, pr);
  const source = after.review.match(/任务知识 reviewer 来源 (\w+)/)[1];
  assert.ok(after.e2e.includes('任务知识 tester 来源 ' + source));
  assert.deepEqual({ ...after, review: before.review, e2e: before.e2e }, before);
  assert.match(after.review, /specialty:dispatch/);
  t.diagnostic(JSON.stringify({ source, scope: actual.length, files: files.length,
    review: Buffer.byteLength(after.review) - Buffer.byteLength(before.review),
    tester: Buffer.byteLength(after.e2e) - Buffer.byteLength(before.e2e) }));
});

test('#821 原执行者分发逐字一致，换受众不可回读', () => {
  const { source, version, text } = delivery(input);
  assert.equal(text, [
    '任务知识 executor 来源 ' + source + '（不改变授权、范围和验收）',
    '查询版本 ' + version + ' 总数1 未列0 冲突0 缺失0 待核0',
    '按版本和编号或分页向原派工方取片段，无法回读时待核。',
    '候选 待核 specialty:dispatch@1 specialties/workspace.json 接口：brief、startRequest 的首行与项目归属。风险：回执不明时重发可能产生第二个执行会话',
  ].join('\n'));
  assert.equal(fragment({ ...input, role: 'tester' }, { version }).pending, true);
});
