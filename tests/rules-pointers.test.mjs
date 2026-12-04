import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const ruleDirs = ['global-rules', 'claude/rules', 'claude/rules-lib', 'workspace-skeleton'];
const pointer = /(?<![\w-])(?:rules-lib|global-rules)\/[\w.-]+(?:\/[\w.-]+)*/g;

test('rules and AGENTS files point to existing rules-lib and global-rules paths', () => {
  const files = new Set();
  for (const dir of ruleDirs) {
    for (const entry of readdirSync(join(repo, dir), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) files.add(join(entry.parentPath, entry.name));
    }
  }
  const agents = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*AGENTS.md'],
    { cwd: repo, encoding: 'utf8' });
  for (const path of agents.split('\0').filter(Boolean)) {
    if (existsSync(join(repo, path))) files.add(join(repo, path));
  }

  const missing = [];
  for (const file of files) {
    for (const [index, line] of readFileSync(file, 'utf8').split(/\r?\n/).entries()) {
      for (const [match] of line.matchAll(pointer)) {
        const path = match.replace(/\.+$/, '');
        const target = path.startsWith('rules-lib/') ? join(repo, 'claude', path) : join(repo, path);
        if (!existsSync(target)) missing.push(file.slice(repo.length) + ':' + (index + 1) + ' → ' + path);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('each top-level rules-lib file is reachable from the CLAUDE.md reading index', () => {
  const sharedRules = readFileSync(join(repo, 'global-rules/CLAUDE.md'), 'utf8');
  const readingIndex = sharedRules.split('## 做这些事之前先读\n')[1]?.split('\n## ')[0] ?? '';
  const indexLines = readingIndex.trim().split('\n').length;
  assert.ok(indexLines <= 15, `CLAUDE.md reading index has ${indexLines} lines (limit: 15)`);
  const directPointers = new Set(Array.from(readingIndex.matchAll(pointer), ([target]) => target));
  const library = join(repo, 'claude/rules-lib');
  const libraryIndex = directPointers.has('rules-lib/_index.md')
    ? readFileSync(join(library, '_index.md'), 'utf8')
    : '';
  const indexedFiles = new Set(
    Array.from(libraryIndex.matchAll(/^\|\s*\[[^\]]+\]\(([\w.-]+\.md)\)\s*\|\s*[^|\s]/gm),
      ([, target]) => target),
  );

  const files = readdirSync(library, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'));
  const unreachable = files.map((entry) => entry.name)
    .filter((name) => !directPointers.has(`rules-lib/${name}`) && !indexedFiles.has(name));
  assert.deepEqual(unreachable, []);
});
