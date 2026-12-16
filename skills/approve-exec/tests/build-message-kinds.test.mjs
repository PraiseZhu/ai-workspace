import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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

test('#208、project-skills#248：direct 执行会话发给 BUILD 的只有交接验收、需要用户点名、改总 issue 范围、事故或卡住 4 种', () => {
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  const skill = readFileSync(join(root, 'SKILL.md'), 'utf8');
  const start = protocol.indexOf('| direct 时机 | 第一行 |');
  assert.ok(start >= 0, 'owner-protocol.md 缺 direct 消息表');
  const rows = protocol.slice(start).split('\n\n')[0].split('\n').slice(2);
  const kinds = rows.map((row) => row.match(/`\[批准执行\] ([^<`·]+?) [<·]/)?.[1]);
  assert.deepEqual(kinds, ['交接验收', '需要用户点名', '改总 issue 范围', '事故或卡住']);
  for (const kind of kinds) assert.ok(docs.includes(`[批准执行] ${kind}`), `${kind} 应是 BUILD 四种固定消息之一`);
  assert.match(protocol, /direct 模式没有 lead，上表的消息一条都不发/);
  assert.match(skill, /发给 BUILD 的 `acceptor_session` 只有交接验收、需要用户点名、改总 issue 范围、事故或卡住 4 种/);
});
