import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkWorkspaceRoots } from './check-workspace-roots.mjs';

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
