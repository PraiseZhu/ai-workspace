import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const skillDirs = [
  'approve-exec', 'build-accept', 'pr-merge', 'open-issue',
  'thread-to-pr', 'cleanup-branch', 'create-pr', 'pr-progress',
].map((name) => 'skills/' + name);
const ruleDirs = [...skillDirs, 'global-rules', 'claude/rules', 'claude/rules-lib', 'workspace-skeleton'];
const pointer = /(?<![\w-])(?:rules-lib|global-rules)\/[\w.-]+(?:\/[\w.-]+)*/g;
const sharedHeading = /(?<![\w-])CLAUDE\.md`?[ \t]*「([^」]+)」/g;
const numberedRulePaths = {
  'codex-AGENTS.md': 'global-rules/codex-AGENTS.md',
  'orca-model-routing.md': 'claude/rules/orca-model-routing.md',
  'orca-model-routing-detail.md': 'claude/rules-lib/orca-model-routing-detail.md',
  'task-issue-detail.md': 'global-rules/task-issue-detail.md',
};
const numberedPointer = /(?<![\w-])([\w-]+\.md)`?[ \t]*第[ \t]*(\d+)[ \t]*条/g;

function archived(path) {
  return /^skills\/[^/]+\/(?:.*\/)?(?:docs|evolution)\//.test(path);
}

function ruleFiles() {
  const files = new Set();
  for (const dir of ruleDirs) {
    for (const entry of readdirSync(join(repo, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const file = join(entry.parentPath, entry.name);
      if (!archived(relative(repo, file).split(sep).join('/'))) files.add(file);
    }
  }
  const agents = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*AGENTS.md'],
    { cwd: repo, encoding: 'utf8' });
  for (const path of agents.split('\0').filter(Boolean)) {
    if (!archived(path) && existsSync(join(repo, path))) files.add(join(repo, path));
  }

  return files;
}

test('rules and AGENTS files point to existing rules-lib and global-rules paths', () => {
  const missing = [];
  for (const file of ruleFiles()) {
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

test('quoted CLAUDE.md section references match a heading in the shared rules', () => {
  const sharedRules = readFileSync(join(repo, 'global-rules/CLAUDE.md'), 'utf8');
  const headings = new Set(Array.from(sharedRules.matchAll(/^#{1,6}[ \t]+(.+)$/gm),
    ([, heading]) => heading.trim()));
  const missing = [];
  for (const file of ruleFiles()) {
    for (const [index, line] of readFileSync(file, 'utf8').split(/\r?\n/).entries()) {
      for (const [, section] of line.matchAll(sharedHeading)) {
        if (!headings.has(section)) missing.push(file.slice(repo.length) + ':' + (index + 1) + ' → ' + section);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('numbered rule references match a clause in the named file', () => {
  const clausesByFile = new Map();
  for (const [name, path] of Object.entries(numberedRulePaths)) {
    const rules = readFileSync(join(repo, path), 'utf8');
    clausesByFile.set(name, new Set(Array.from(rules.matchAll(/^ {0,3}(\d+)\.[ \t]+\S/gm),
      ([, clause]) => clause)));
  }
  const missing = [];
  for (const file of ruleFiles()) {
    for (const [index, line] of readFileSync(file, 'utf8').split(/\r?\n/).entries()) {
      for (const [reference, name, clause] of line.matchAll(numberedPointer)) {
        const clauses = clausesByFile.get(name);
        if (clauses && !clauses.has(clause)) {
          missing.push(file.slice(repo.length) + ':' + (index + 1) + ' → ' + reference);
        }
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

test('冷启动与中断恢复沿用同一组动作，四端不重复载入细则', () => {
  const read = file => readFileSync(join(repo, 'global-rules', file + '.md'), 'utf8');
  const section = read('CLAUDE').split('## 开工、变更与恢复\n')[1]?.split('\n## ')[0];
  assert.ok(section);
  for (const action of ['01 原依据', '03 断言', '05 未结项', '06 失效', '07 实测', '10 统计', '零新增', '不增守卫'])
    assert.ok(section.includes(action), action);
  assert.ok(read('codex-AGENTS').includes(section));
  for (const name of ['claude', 'pi', 'antigravity']) {
    const entry = read(name + '-AGENTS');
    assert.match(entry, /global-rules\/CLAUDE\.md/);
    assert.ok(!entry.includes(section));
    if (name !== 'claude') assert.match(entry, /开工、变更与恢复/);
  }
  assert.match(section, /原任务.*不重复确认/);
  assert.match(section, /按需.*task-issue-detail\.md/);
});
