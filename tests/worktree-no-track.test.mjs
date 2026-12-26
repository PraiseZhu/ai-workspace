import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

for (const skill of ['create-pr', 'thread-to-pr']) {
  test(`${skill} 从 origin/main 建工作树时不设置上游`, () => {
    const text = readFileSync(new URL(`../skills/${skill}/SKILL.md`, import.meta.url), 'utf8');
    const commands = text.match(/git worktree add[^`\n|]*?\borigin\/main\b/g) ?? [];
    assert.ok(commands.length, '未找到从 origin/main 建树的命令');
    for (const command of commands) assert.match(command, /\s--no-track\s/);
  });
}
