import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import test from 'node:test';

test('global-rules/CLAUDE.md is at most 25000 bytes', () => {
  const bytes = statSync(new URL('../global-rules/CLAUDE.md', import.meta.url)).size;
  assert.ok(bytes <= 25000, `CLAUDE.md is ${bytes} bytes (limit: 25000)`);
});

test('automatically loaded claude/rules/*.md total at most 20000 bytes', () => {
  const rules = new URL('../claude/rules/', import.meta.url);
  const files = readdirSync(rules, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'));
  const bytes = files.reduce((total, entry) => total + statSync(new URL(entry.name, rules)).size, 0);
  assert.ok(bytes <= 20000, `claude/rules/*.md total ${bytes} bytes (limit: 20000)`);
});
