import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const HOOK = join(REPO_ROOT, 'claude/scripts/pre-commit-generic.sh');
const EXPECTED = '290989140+PraiseZhu@users.noreply.github.com';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'author-hook-'));
  execFileSync('git', ['init', '-q', root]);
  mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(root, 'file.txt'), 'content\n');
  execFileSync('git', ['-C', root, 'add', 'file.txt']);
  return root;
}

function run(root, email) {
  return spawnSync('bash', [HOOK], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: join(root, 'home'),
      GIT_AUTHOR_NAME: 'PraiseZhu',
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: 'PraiseZhu',
      GIT_COMMITTER_EMAIL: EXPECTED,
    },
  });
}

test('rejects a staged commit with a non-noreply author email', () => {
  const root = fixture();
  try {
    const result = run(root, 'praise@example.com');
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /作者邮箱必须是/);
    assert.match(result.stdout, /git config user\.email/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('allows a staged commit with the PraiseZhu noreply author email', () => {
  const root = fixture();
  try {
    const result = run(root, EXPECTED);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /pre-commit 检查通过/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
