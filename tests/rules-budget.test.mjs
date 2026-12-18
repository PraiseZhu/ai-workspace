import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

function totalMarkdownBytes(dir) {
  let bytes = 0;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.md')) {
      bytes += statSync(join(entry.parentPath, entry.name)).size;
    }
  }
  return bytes;
}

test('global-rules/CLAUDE.md is at most 25000 bytes', () => {
  const bytes = statSync(join(REPO_ROOT, 'global-rules', 'CLAUDE.md')).size;
  assert.ok(bytes <= 25000, `CLAUDE.md is ${bytes} bytes (limit: 25000)`);
});

test('automatically loaded claude/rules/**/*.md total at most 20000 bytes', () => {
  const bytes = totalMarkdownBytes(join(REPO_ROOT, 'claude', 'rules'));
  assert.ok(bytes <= 20000, `claude/rules/**/*.md total ${bytes} bytes (limit: 20000)`);
});

test('generated global-rules/codex-AGENTS.md is at most 28672 bytes (28 KiB)', () => {
  const bytes = statSync(join(REPO_ROOT, 'global-rules', 'codex-AGENTS.md')).size;
  assert.ok(bytes <= 28672, `global-rules/codex-AGENTS.md is ${bytes} bytes (limit: 28672)`);
});
