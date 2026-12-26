import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Windows 隐形 Ego 只有一条说明，覆盖登录、排查与命令来源', () => {
  const text = readFileSync(new URL('../claude/rules-lib/env-pitfalls.md', import.meta.url), 'utf8');
  const entries = text.split(/\r?\n/).filter(line => /ego/i.test(line) && /会话\s*0/.test(line));
  assert.equal(entries.length, 1);
  assert.match(entries[0], /Windows.*桌面会话.*登录/);
  assert.match(entries[0], /complete the onboarding.*先查会话\s*0.*隐形 Ego/);
  assert.match(entries[0], /只用 PATH 上的 `ego-browser`.*不用.*Current/);
});
