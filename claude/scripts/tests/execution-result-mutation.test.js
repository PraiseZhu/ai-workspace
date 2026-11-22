'use strict';

/**
 * Tests for the code-execution-task classifier in execution-result-mutation.js.
 *
 * Behaviour under test (boundary chosen 2026-06-25 "按文件类型"):
 *   - The ## 执行完成 template is required ONLY for code execution tasks:
 *     editing a source/build file, or running install/migration/deploy.
 *   - Editing docs/plans/config-data/memory, or read/Q&A/test/build/git turns,
 *     do NOT require it.
 *
 * Run: node --test scripts/tests/execution-result-mutation.test.js
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  isCodeFilePath,
  isCodeTaskBash,
  isCodeDevOpBash,
  isWriteFormBash,
  isMutationBash,
  isUnderTmpDir,
  hasCodeTaskSinceLastComplete,
} = require('../lib/execution-result-mutation');

// JSONL line shaped like a real Claude assistant tool_use message.
function toolUseLine(name, input) {
  return JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name, input }] },
  });
}

test('isCodeFilePath: source files are code', () => {
  for (const p of [
    'src/akb2/quality/distill.py',
    'scripts/hooks/gate.js',
    'app/Main.swift',
    'pkg/server.go',
    'lib/x.ts',
    'tool/run.sh',
    'db/schema.sql',
  ]) assert.equal(isCodeFilePath(p), true, p);
});

test('isCodeFilePath: build/dependency manifests are code', () => {
  for (const p of [
    'package.json',
    'project/pyproject.toml',
    'Cargo.toml',
    'go.mod',
    'Makefile',
    'Dockerfile',
    'requirements.txt',
    'requirements-dev.txt',
    'android/build.gradle',
  ]) assert.equal(isCodeFilePath(p), true, p);
});

test('isCodeFilePath: docs / config-data / dotfiles are NOT code', () => {
  for (const p of [
    'plans/gd/plan.md',
    'README.md',
    'docs/notes.txt',
    'config/settings.yaml',
    'data/rows.json',          // non-manifest json
    'config/vault.toml',       // non-manifest toml
    'notes',                   // no extension
    '.env',                    // dotfile, no extension
    'memory/MEMORY.md',
  ]) assert.equal(isCodeFilePath(p), false, p);
});

test('isCodeTaskBash: installs / migrations / deploy are code tasks', () => {
  for (const c of [
    'npm install',
    'pip install httpx',
    'pip3 install -r requirements.txt',
    'poetry add ruff',
    'cargo install foo',
    'alembic upgrade head',
    'python manage.py migrate',
    'docker build -t app .',
    'echo "x" > src/new.py',     // redirect to a code file
    'cp a.py b.py',              // copy to a code file
  ]) assert.equal(isCodeTaskBash(c), true, c);
});

test('isCodeTaskBash: verification / git / doc writes are NOT code tasks', () => {
  for (const c of [
    'pytest',
    'npm test',
    'cargo build',
    'go test ./...',
    'make',
    'git commit -m "docs: update plan"',
    'git push',
    'ruff check src tests',
    'echo "x" > notes.md',       // redirect to a doc
    'cp a.md b.md',              // copy docs
    'ls -la && git status',
  ]) assert.equal(isCodeTaskBash(c), false, c);
});

test('hasCodeTaskSinceLastComplete: code-file edit triggers', () => {
  const t = toolUseLine('Edit', { file_path: 'src/akb2/quality/runner.py' });
  assert.equal(hasCodeTaskSinceLastComplete(t), true);
});

test('hasCodeTaskSinceLastComplete: doc-only edits do NOT trigger', () => {
  const t = [
    toolUseLine('Write', { file_path: 'plans/gd/plan.md', content: 'x' }),
    toolUseLine('Edit', { file_path: 'README.md' }),
  ].join('\n');
  assert.equal(hasCodeTaskSinceLastComplete(t), false);
});

test('hasCodeTaskSinceLastComplete: mixed turn (doc + code) triggers', () => {
  const t = [
    toolUseLine('Write', { file_path: 'docs/notes.md', content: 'x' }),
    toolUseLine('Edit', { file_path: 'lib/thing.ts' }),
  ].join('\n');
  assert.equal(hasCodeTaskSinceLastComplete(t), true);
});

test('hasCodeTaskSinceLastComplete: bash git-commit of docs does NOT trigger', () => {
  const t = toolUseLine('Bash', { command: 'git commit -m "docs: plan"' });
  assert.equal(hasCodeTaskSinceLastComplete(t), false);
});

test('hasCodeTaskSinceLastComplete: bash install triggers', () => {
  const t = toolUseLine('Bash', { command: 'pip install httpx' });
  assert.equal(hasCodeTaskSinceLastComplete(t), true);
});

test('hasCodeTaskSinceLastComplete: code edit BEFORE last 执行完成 is ignored', () => {
  const t = [
    toolUseLine('Edit', { file_path: 'src/app.py' }),  // before marker
    '## 执行完成 (previous turn)',
    toolUseLine('Write', { file_path: 'plans/plan.md', content: 'x' }), // after marker, doc only
  ].join('\n');
  assert.equal(hasCodeTaskSinceLastComplete(t), false);
});

test('hasCodeTaskSinceLastComplete: pure read/Q&A turn does NOT trigger', () => {
  const t = [
    toolUseLine('Bash', { command: 'grep -n foo src/x.py' }),
    toolUseLine('Read', { file_path: 'src/x.py' }),
  ].join('\n');
  assert.equal(hasCodeTaskSinceLastComplete(t), false);
});

// ── Review fixes 2026-06-25 (execgate-rev worker findings) ───────────────────

test('P1: Bash in-place/interpreter writes to code files ARE code tasks', () => {
  for (const c of [
    "sed -i '' 's/a/b/' src/app.py",
    "perl -0777 -i -pe 's/a/b/g' src/app.py",
    "printf 'x' | tee src/app.py >/dev/null",
    "printf 'x' | tee -a src/app.py",
    'printf "x" >| src/app.py',
    "printf 'x' > 'src/app.py'",
    'printf x > "src/app.py"',
    "python -c \"open('src/app.py','w').write('x')\"",
    "node -e \"require('fs').writeFileSync('src/app.py','x')\"",
  ]) {
    assert.equal(isCodeTaskBash(c), true, `isCodeTaskBash: ${c}`);
    assert.equal(hasCodeTaskSinceLastComplete(toolUseLine('Bash', { command: c })), true, `gate: ${c}`);
  }
});

test('P1: the same write forms targeting docs do NOT trigger', () => {
  for (const c of [
    "sed -i '' 's/a/b/' notes.md",
    "printf 'x' | tee README.md",
    'printf "x" > "docs/notes.md"',
  ]) assert.equal(isCodeTaskBash(c), false, c);
});

test('P2a: bare migrate/alembic in read/doc commands do NOT false-trigger', () => {
  for (const c of [
    'rg migrate docs',
    'grep -R alembic docs',
    'git log --grep migrate',
    'echo migrate > notes.md',
    'printf alembic > docs/notes.md',
  ]) {
    assert.equal(isCodeTaskBash(c), false, `isCodeTaskBash: ${c}`);
    assert.equal(hasCodeTaskSinceLastComplete(toolUseLine('Bash', { command: c })), false, `gate: ${c}`);
  }
});

test('P2a: real migration commands still trigger', () => {
  for (const c of [
    'alembic upgrade head',
    'python manage.py migrate',
    'npx prisma migrate dev',
    'rake db:migrate',
    'sudo pip install httpx',   // prefix-stripping still detects install
  ]) assert.equal(isCodeTaskBash(c), true, c);
});

test('P2b: added engineering file types are code', () => {
  for (const p of [
    'schema/service.proto',
    'infra/main.tf',
    'infra/vars.tfvars',
    'cmake/toolchain.cmake',
    'db/schema.prisma',
    'api/schema.graphql',
    'api/ops.gql',
  ]) {
    assert.equal(isCodeFilePath(p), true, `isCodeFilePath: ${p}`);
    assert.equal(hasCodeTaskSinceLastComplete(toolUseLine('Edit', { file_path: p })), true, `gate: ${p}`);
  }
});

test('regression: build/test verbs still do NOT trigger', () => {
  for (const c of ['pytest', 'npm test', 'cargo build', 'go test ./...', 'make', 'tsc -p .']) {
    assert.equal(isCodeTaskBash(c), false, c);
  }
});

// ── Re-review fixes 2026-06-25 round 2 (execgate-rev worker findings) ────────

test('R2-P2 guard: isMutationBash now flags new write forms (no marker bypass)', () => {
  for (const c of [
    "sed -i '' 's/a/b/' src/app.py",
    "perl -0777 -i -pe 's/a/b/g' src/app.py",
    "python -c \"open('src/app.py','w').write('x')\"",
    'dd if=/tmp/x of=src/app.py',
    "python -c \"from pathlib import Path; Path('src/app.py').write_text('x')\"",
  ]) assert.equal(isMutationBash(c), true, `isMutationBash should block: ${c}`);
});

test('R2-P2 guard: read-only commands still NOT mutations (review-chain negatives)', () => {
  for (const c of ['git diff HEAD', 'rg TODO src/', 'cat /etc/hosts', 'node --check foo.js', 'grep -r foo .']) {
    assert.equal(isMutationBash(c), false, c);
  }
});

test('R2-P2 devop: common install entrypoints trigger', () => {
  for (const c of [
    'python -m pip install httpx',
    'python3 -m pip install httpx',
    'sudo -E pip install httpx',
    'sudo -H pip install httpx',
    'time -p pip install httpx',
    'npm i',
    'pnpm i',
  ]) assert.equal(isCodeTaskBash(c), true, c);
});

test('R2-P2 devop: chain-tail / env-prefixed installs still trigger', () => {
  for (const c of [
    'ls && pip install x',
    'git status; npm install',
    'env FOO=bar pip install x',
    'VAR=1 pip install x',
  ]) assert.equal(isCodeTaskBash(c), true, c);
});

test('R2-P3: quoted > with a code path is NOT a write (false-positive fixed)', () => {
  for (const c of ["grep 'a>b' src/app.py", "echo 'src/app.py > old'"]) {
    assert.equal(isCodeTaskBash(c), false, c);
  }
});

test('R2-P3: real redirect to a code file still triggers', () => {
  assert.equal(isCodeTaskBash('echo "x" > src/app.py'), true);
  assert.equal(isCodeTaskBash('echo "x" >> src/app.py'), true);
});

// ── Re-review fixes 2026-06-25 round 3 (execgate-rev worker findings) ────────

test('R3-P2 guard: isMutationBash now flags state-changing dev-ops (no bypass)', () => {
  for (const c of [
    'alembic upgrade head',
    'python manage.py migrate',
    'npx prisma migrate dev',
    'docker build -t app .',
    'docker compose up -d',
  ]) assert.equal(isMutationBash(c), true, `guard should block dev-op: ${c}`);
});

test('R3-P2 guard: dev-op words in read commands are NOT mutations', () => {
  for (const c of ['rg migrate docs', 'grep -R alembic docs', 'git log --grep migrate']) {
    assert.equal(isMutationBash(c), false, c);
  }
});

test('R3-P2 devop: versioned python + long-option sudo install entrypoints', () => {
  for (const c of [
    'python3.11 -m pip install x',
    'sudo --preserve-env=PATH pip install x',
  ]) assert.equal(isCodeTaskBash(c), true, c);
});

test('R3-P3 guard: quoted > in read commands is NOT a mutation', () => {
  for (const c of ["grep 'a>b' src/app.py", "echo 'src/app.py > old'"]) {
    assert.equal(isMutationBash(c), false, `guard should allow read: ${c}`);
  }
});

test('R3-P3 guard: real redirect is still a mutation', () => {
  for (const c of ['printf hi > file', 'echo x >> /tmp/f', 'echo y >| out.txt']) {
    assert.equal(isMutationBash(c), true, c);
  }
});

// ── decision #7 (2026-08-02): scratch/probe .js/.mjs under _tmp/ are NOT code ──

test('isUnderTmpDir: matches only an exact `_tmp` path segment', () => {
  for (const p of ['_tmp/probe.mjs', 'a/_tmp/b.js', 'x/y/_tmp/z/probe.mjs']) {
    assert.equal(isUnderTmpDir(p), true, p);
  }
  for (const p of ['foo/not_tmp/bar.mjs', 'foo/_tmpx/bar.js', '_tmp_probe.mjs']) {
    assert.equal(isUnderTmpDir(p), false, p);
  }
});

test('isCodeFilePath: .js/.mjs under _tmp/ (any depth) are NOT code', () => {
  for (const p of [
    '_tmp/pr-autopilot/up7-runs/probe.mjs',
    '_tmp/probe.js',
    'a/_tmp/b/c.mjs',
  ]) assert.equal(isCodeFilePath(p), false, p);
});

test('isCodeFilePath: other extensions under _tmp/ are UNCHANGED (still code)', () => {
  for (const p of ['_tmp/probe.py', '_tmp/schema.sql', '_tmp/pkg/package.json']) {
    assert.equal(isCodeFilePath(p), true, p);
  }
});

test('isCodeFilePath: _tmp exclusion does not false-match "not_tmp" or similar', () => {
  for (const p of ['foo/not_tmp/bar.mjs', 'foo/_tmpx/bar.js']) {
    assert.equal(isCodeFilePath(p), true, p);
  }
});

test('isCodeFilePath: .js/.mjs OUTSIDE _tmp/ still code (scope unchanged)', () => {
  for (const p of ['scripts/foo.mjs', 'src/bar.js']) {
    assert.equal(isCodeFilePath(p), true, p);
  }
});

test('hasCodeTaskSinceLastComplete: Write to _tmp/**/*.mjs does NOT trigger', () => {
  const t = toolUseLine('Write', { file_path: '_tmp/pr-autopilot/up7-runs/probe.mjs', content: 'x' });
  assert.equal(hasCodeTaskSinceLastComplete(t), false);
});

test('hasCodeTaskSinceLastComplete: Write to scripts/foo.mjs / src/bar.js still triggers', () => {
  assert.equal(hasCodeTaskSinceLastComplete(toolUseLine('Write', { file_path: 'scripts/foo.mjs', content: 'x' })), true);
  assert.equal(hasCodeTaskSinceLastComplete(toolUseLine('Write', { file_path: 'src/bar.js', content: 'x' })), true);
});

test('isCodeTaskBash: bash write to _tmp/*.mjs via redirect does NOT trigger', () => {
  assert.equal(isCodeTaskBash('echo "x" > _tmp/pr-autopilot/probe.mjs'), false);
});
