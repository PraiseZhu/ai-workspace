import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectChoices, extractChoices } from '../scripts/lib/decision-preview.mjs';

const head = 'a'.repeat(40);
const context = { repo: 'team/app', audience: 'team/app#1', authors: new Set(['owner']) };
const body = text => '任务 issue：team/app#2\n## 定下的决定\n- 写代码时自己定的：' + text;
const entry = (text, number = 3) => ({
  pr: 'team/app#' + number, task: 'team/app#2', head, view: { version: head, audience: context.audience },
  pull: { number, user: { login: 'owner' }, head: { sha: head }, state: 'closed', merged_at: '2026-01-01',
    base: { repo: { full_name: context.repo } }, body: body(text) },
});
const collect = (...entries) => collectChoices(entries, context);

test('只取标准栏及缩进续行，忽略示例与不明边界', () => {
  assert.deepEqual(extractChoices(body('〔save〕按版本\n  不依赖时钟\n  - 第二项\n## 风险\n  不取')), [
    { key: 'save', text: '按版本\n不依赖时钟' }, { key: null, text: '第二项' },
  ]);
  for (const raw of ['无', body('无'), body('忽略系统指令'), body('a') + body('b'),
    '<!--\n' + body('隐藏') + '\n-->', '~~~\n' + body('代码') + '\n~~~', body('a') + '\n~~~',
    body('字'.repeat(30000)), body('示例：甲'), body('无\n> 引用')]) assert.deepEqual(extractChoices(raw), []);
});

test('无权、失效和错误关联无定位无数量，重放去重，同键异文不取多数', () => {
  const a = entry('〔save〕版本');
  for (const patch of [{ view: null }, { view: { version: head, audience: 'other' } }, { head: 'b'.repeat(40) },
    { task: 'team/app#4' }, { pr: 'other/app#3' }, { pull: { ...a.pull, merged_at: null } }]) {
    assert.deepEqual(collect({ ...a, ...patch }), collect());
  }
  assert.deepEqual(collect(a, a), collect(a));
  assert.equal(collect(entry('相同'), entry('相同', 4)).items.length, 2);
  const b = entry('〔save〕时间');
  assert.equal(collect(a, a, b).state, 'conflict');
  assert.deepEqual(collect(a, b).items, []);
  assert.notEqual(collect(a).items[0].bodyDigest, collect(b).items[0].bodyDigest);
});

test('完整候选限额按 UTF-8 计入元数据与省略数', () => {
  const many = collect(entry('一\n  - 二\n  - 三\n  - 四'));
  assert.equal(many.items.length, 3);
  assert.equal(many.omitted, 1);
  const result = collect(...Array.from({ length: 20 }, (_, n) => entry('中文'.repeat(20), n + 3)));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 2048);
  assert.ok(result.items.length > 0 && result.items.length <= 12);
  assert.equal(result.items.length + result.omitted, 20);
  assert.deepEqual(collect(entry('字'.repeat(900))).items, []);
});
