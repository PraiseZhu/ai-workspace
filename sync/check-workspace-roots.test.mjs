// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { checkWorkspaceRoots } from './check-workspace-roots.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'workspace-roots-'));
  mkdirSync(join(root, 'Claude'), { recursive: true });
  writeFileSync(join(root, '.workspace-allowlist'), 'system_dirs:\n  - Claude\nroot_files:\n  - AGENTS.md\n  - .workspace-allowlist\n');
  writeFileSync(join(root, 'Claude', '.workspace-allowlist'), 'system_dirs:\n  - projects\nroot_files:\n  - README.md\n  - .workspace-allowlist\n');
  mkdirSync(join(root, 'Claude', 'projects'));
  return root;
}

test('reports an unlisted top-level entry and exits through the CLI with code 1', () => {
  const root = fixture();
  try {
    mkdirSync(join(root, 'Unexpected'));
    const report = checkWorkspaceRoots(root);
    assert.deepEqual(report.violations, ['workspace/Unexpected']);
    const run = spawnSync(process.execPath, ['sync/check-workspace-roots.mjs', '--root', root], { encoding: 'utf8' });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stdout, /workspace\/Unexpected/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('returns no violations when both roots contain only allowlisted entries', () => {
  const root = fixture();
  try {
    writeFileSync(join(root, 'AGENTS.md'), '');
    writeFileSync(join(root, 'Claude', 'README.md'), '');
    assert.deepEqual(checkWorkspaceRoots(root).violations, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('repo workspace allowlists permit baseline archive/temp dirs in both checker and root guard hook', () => {
  const home = mkdtempSync(join(tmpdir(), 'workspace-allowlist-live-'));
  const root = join(home, 'AI-Agent');
  try {
    mkdirSync(join(root, 'Claude'), { recursive: true });
    copyFileSync(join(REPO_ROOT, 'workspace-skeleton', '.workspace-allowlist'), join(root, '.workspace-allowlist'));
    copyFileSync(
      join(REPO_ROOT, 'workspace-skeleton', 'Claude', '.workspace-allowlist'),
      join(root, 'Claude', '.workspace-allowlist'),
    );
    for (const dir of ['_archived', '_tmp', 'node_modules', '.worktrees']) {
      mkdirSync(join(root, dir));
    }
    for (const dir of ['.claude', '.planning', '_backups', 'ops', '_tmp', 'node_modules', '.worktrees']) {
      mkdirSync(join(root, 'Claude', dir));
    }
    assert.deepEqual(checkWorkspaceRoots(root).violations, []);

    mkdirSync(join(root, 'xworktrees'));
    mkdirSync(join(root, 'stray-WORKSPACE_GUARD_OVERRIDE-dir'));
    mkdirSync(join(root, 'Claude', 'stray-CLAUDE_SKILL_BYPASS_ROOT-dir'));
    assert.deepEqual(checkWorkspaceRoots(root).violations, [
      'workspace/stray-WORKSPACE_GUARD_OVERRIDE-dir',
      'workspace/xworktrees',
      'Claude/stray-CLAUDE_SKILL_BYPASS_ROOT-dir',
    ]);

    // Verify workspace-root-guard.js parses the same pattern entries without quote mismatch.
    const guardScript = join(REPO_ROOT, 'claude', 'scripts', 'hooks', 'workspace-root-guard.js');
    for (const allowedPath of [
      join(root, '_tmp', 'a.txt'),
      join(root, '.worktrees', 'b.txt'),
      join(root, 'Claude', '_tmp', 'c.txt'),
      join(root, 'Claude', 'ops', 'd.txt'),
    ]) {
      const res = spawnSync(process.execPath, [guardScript], {
        input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: allowedPath } }),
        env: { ...process.env, HOME: home },
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `${allowedPath}: ${res.stdout}${res.stderr}`);
      assert.equal(res.stdout.trim(), '', `${allowedPath} should not be denied: ${res.stdout}`);
    }
    const blocked = spawnSync(process.execPath, [guardScript], {
      input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(root, 'Claude', 'stray', 'x.txt') } }),
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
    });
    assert.equal(blocked.status, 0, `${blocked.stdout}${blocked.stderr}`);
    assert.equal(JSON.parse(blocked.stdout).hookSpecificOutput?.permissionDecision, 'deny');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
