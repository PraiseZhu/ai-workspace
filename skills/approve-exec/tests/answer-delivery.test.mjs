import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skillDoc = readFileSync(join(root, 'SKILL.md'), 'utf8');
const lines = skillDoc.split('\n');

test('#1079 SC1：「请示」「卡住」两行都写明用 send_to_session 传 delivery: "steer" 回复及语义', () => {
  const askLine = lines.find((line) => line.includes('- **请示**：')) ?? '';
  const blockedLine = lines.find((line) => line.includes('- **卡住**：')) ?? '';
  assert.ok(askLine, 'SKILL.md 缺「请示」一行');
  assert.ok(blockedLine, 'SKILL.md 缺「卡住」一行');

  for (const [label, line] of [['请示', askLine], ['卡住', blockedLine]]) {
    for (const must of [
      '`send_to_session`',
      '`delivery: "steer"`',
      '在跑插进当前轮',
      '空闲照常唤醒',
      '插不进自动排队',
    ]) {
      assert.ok(line.includes(must), `「${label}」一行应包含 ${must}`);
    }
  }
});

test('#1079 不改其他消息的投递方式：SKILL.md 中仅「请示」「卡住」两行使用 delivery: "steer"', () => {
  const steerLines = lines.filter((line) => line.includes('delivery: "steer"'));
  assert.equal(steerLines.length, 2, `期望仅 2 行含 delivery: "steer"，实际 ${steerLines.length} 行`);
  assert.ok(steerLines.every((line) => line.includes('- **请示**：') || line.includes('- **卡住**：')));
});
