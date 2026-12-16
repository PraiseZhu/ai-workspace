import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertRecoverySourceUnchanged, captureRecovery, restoreRecovery, verifyRecovery } from '../scripts/cleanup-recovery.mjs';
import { findRealBin } from './helpers/cross-platform.mjs';

const owned = [];
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'cleanup-recovery.mjs');
function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trimEnd();
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-recovery-test-')));
  owned.push(root);
  const repoRoot = join(root, 'repo');
  const worktreePath = join(root, "tree with 'quotes");
  const recoveryRoot = join(root, 'private-recovery');
  mkdirSync(repoRoot);
  git(repoRoot, 'init', '--quiet', '--initial-branch=main');
  git(repoRoot, 'config', 'user.email', 'fixture@example.invalid');
  git(repoRoot, 'config', 'user.name', 'fixture');
  writeFileSync(join(repoRoot, 'tracked.txt'), 'baseline\n');
  writeFileSync(join(repoRoot, 'deleted.txt'), 'delete me\n');
  writeFileSync(join(repoRoot, 'unstaged-delete.txt'), 'delete after checkout\n');
  writeFileSync(join(repoRoot, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(repoRoot, '.gitignore'), 'ignored/\n*.ignored\n');
  git(repoRoot, 'add', '.');
  git(repoRoot, 'commit', '--quiet', '-m', 'baseline');
  git(repoRoot, 'worktree', 'add', '--quiet', '-b', 'task', worktreePath);
  const head = git(worktreePath, 'rev-parse', 'HEAD');
  return { root, repoRoot, worktreePath, recoveryRoot, head, resourceId: 'fixture-resource', maxBytes: 16 * 1024 ** 2 };
}

function captureChild(f, shimDir) {
  const source = `import { captureRecovery } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
try { captureRecovery(${JSON.stringify(f)}); }
catch (error) { process.stderr.write(error.code); process.exitCode = 1; }`;
  return spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    encoding: 'utf8', env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}` },
  });
}

afterEach(() => { for (const root of owned.splice(0)) rmSync(root, { recursive: true, force: true }); });

// cleanup-recovery.mjs 强依赖 POSIX 0o700/0o600 权限位、目录 fsync、POSIX tar -p 与任意 UTF-8 文件名（含换行）；
// Windows 上生产代码以 RECOVERY_UNSAFE_DIRECTORY 明确拒绝，Windows 生产端恢复由 lethe-agent 的 captureWindowsWorktreeRecovery 负责。
describe.skipIf(process.platform === 'win32')('complete read-only cleanup recovery', () => {
  it('restores a shallow linked worktree with its real history boundary independently', () => {
    const f = fixture();
    for (let i = 0; i < 3; i++) {
      writeFileSync(join(f.repoRoot, 'tracked.txt'), `history ${i}\n`);
      git(f.repoRoot, 'commit', '--quiet', '-am', `history ${i}`);
    }
    const shallowRepo = join(f.root, 'shallow-repo'), shallowTree = join(f.root, 'shallow-tree');
    git(f.root, 'clone', '--quiet', '--no-local', '--depth=1', f.repoRoot, shallowRepo);
    git(shallowRepo, 'worktree', 'add', '--quiet', '-b', 'shallow-task', shallowTree);
    const head = git(shallowTree, 'rev-parse', 'HEAD');
    writeFileSync(join(shallowTree, 'tracked.txt'), 'shallow staged\n');
    git(shallowTree, 'add', 'tracked.txt');
    writeFileSync(join(shallowTree, 'tracked.txt'), 'shallow local tail\n');
    const receipt = captureRecovery({ ...f, repoRoot: shallowRepo, worktreePath: shallowTree, head });
    const manifest = JSON.parse(readFileSync(receipt.artifacts.manifest.path, 'utf8'));
    expect(manifest.shallow).toEqual([head]);
    rmSync(shallowRepo, { recursive: true, force: true }); rmSync(shallowTree, { recursive: true, force: true });
    const restored = join(f.root, 'shallow-restored');
    expect(restoreRecovery(receipt, restored)).toBe(true);
    expect(git(restored, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(git(restored, 'show', ':tracked.txt')).toBe('shallow staged');
    expect(readFileSync(join(restored, 'tracked.txt'), 'utf8')).toBe('shallow local tail\n');
  });
  it('restores staged, dirty, binary, rename, delete, ignored, symlink, empty directory and modes independently', () => {
    const f = fixture();
    const wt = f.worktreePath;
    writeFileSync(join(wt, 'tracked.txt'), 'staged\n');
    writeFileSync(join(wt, 'binary.bin'), Buffer.from([0, 254, 255, 8, 0]));
    git(wt, 'add', 'tracked.txt', 'binary.bin');
    writeFileSync(join(wt, 'tracked.txt'), 'unstaged over staged\n');
    git(wt, 'mv', 'deleted.txt', 'renamed.txt');
    rmSync(join(wt, 'unstaged-delete.txt'));
    writeFileSync(join(wt, "-new file\n'quote.txt"), 'untracked\n');
    writeFileSync(join(wt, 'secret.ignored'), 'private fixture value\n');
    mkdirSync(join(wt, 'ignored', 'empty'), { recursive: true });
    writeFileSync(join(wt, 'ignored', 'script'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(wt, 'ignored', 'script'), 0o751);
    chmodSync(join(wt, 'ignored', 'empty'), 0o750);
    symlinkSync('script', join(wt, 'ignored', 'link'));
    symlinkSync('/outside/does/not/exist', join(wt, 'outside-link'));
    const status = git(wt, 'status', '--porcelain=v2', '-z', '--untracked-files=all');
    const index = git(wt, 'ls-files', '--stage', '-z');
    const sourceRefs = git(f.repoRoot, 'show-ref');
    const receipt = captureRecovery(f);
    expect(receipt.status).toBe('valid');
    expect(receipt.rehearsedAt).toBeTruthy();
    expect(git(wt, 'status', '--porcelain=v2', '-z', '--untracked-files=all')).toBe(status);
    expect(git(wt, 'ls-files', '--stage', '-z')).toBe(index);
    expect(git(f.repoRoot, 'show-ref')).toBe(sourceRefs);
    expect(lstatSync(f.recoveryRoot).mode & 0o777).toBe(0o700);
    expect(lstatSync(receipt.receiptPath).mode & 0o777).toBe(0o600);
    for (const artifact of Object.values(receipt.artifacts)) expect(lstatSync(artifact.path).mode & 0o777).toBe(0o600);
    expect(verifyRecovery(receipt)).toBe(true);
    // Removing all source objects proves restoration does not use alternates.
    rmSync(f.repoRoot, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
    const dest = join(f.root, 'restored');
    expect(restoreRecovery(receipt.receiptPath, dest)).toBe(true);
    expect(git(dest, 'ls-files', '--stage', '-z')).toBe(index);
    expect(git(dest, 'status', '--porcelain=v2', '-z', '--untracked-files=all')).toBe(status);
    expect(readFileSync(join(dest, 'tracked.txt'), 'utf8')).toBe('unstaged over staged\n');
    expect(git(dest, 'show', ':tracked.txt')).toBe('staged');
    expect(readFileSync(join(dest, 'binary.bin'))).toEqual(Buffer.from([0, 254, 255, 8, 0]));
    expect(readFileSync(join(dest, 'secret.ignored'), 'utf8')).toBe('private fixture value\n');
    expect(readlinkSync(join(dest, 'ignored', 'link'))).toBe('script');
    expect(readlinkSync(join(dest, 'outside-link'))).toBe('/outside/does/not/exist');
    expect(readdirSync(join(dest, 'ignored', 'empty'))).toEqual([]);
    expect(lstatSync(join(dest, 'ignored', 'empty')).mode & 0o777).toBe(0o750);
    expect(lstatSync(join(dest, 'ignored', 'script')).mode & 0o777).toBe(0o751);
    expect(existsSync(join(dest, '.git', 'objects', 'info', 'alternates'))).toBe(false);
  });

  it('reuses only an intact same-generation receipt and makes a new generation after edits', () => {
    const f = fixture();
    writeFileSync(join(f.worktreePath, 'tracked.txt'), 'first\n');
    const first = captureRecovery(f);
    expect(captureRecovery(f)).toEqual(first);
    expect(readdirSync(f.recoveryRoot)).toHaveLength(1);
    writeFileSync(join(f.worktreePath, 'tracked.txt'), 'second\n');
    const second = captureRecovery(f);
    expect(second.generationId).not.toBe(first.generationId);
    expect(readdirSync(f.recoveryRoot)).toHaveLength(2);
    writeFileSync(second.artifacts.tree.path, 'tampered');
    expect(() => verifyRecovery(second, { rehearse: false })).toThrow('RECOVERY_ARTIFACT_MISMATCH');
    expect(() => captureRecovery(f)).toThrow('RECOVERY_ARTIFACT_MISMATCH');
    expect(readFileSync(join(f.worktreePath, 'tracked.txt'), 'utf8')).toBe('second\n');
  });

  it('does not consider an existing partial generation successful', () => {
    const f = fixture();
    const receipt = captureRecovery(f);
    rmSync(receipt.receiptPath);
    expect(() => captureRecovery(f)).toThrow('RECOVERY_INCOMPLETE');
    expect(existsSync(f.worktreePath)).toBe(true);
    expect(existsSync(receipt.artifacts.bundle.path)).toBe(true);
  });

  it('rechecks tree and index after worktree move and blocks edits before final removal', () => {
    const f = fixture();
    writeFileSync(join(f.worktreePath, 'tracked.txt'), 'staged state\n');
    git(f.worktreePath, 'add', 'tracked.txt');
    writeFileSync(join(f.worktreePath, 'tracked.txt'), 'working state\n');
    const receipt = captureRecovery(f);
    expect(assertRecoverySourceUnchanged(receipt)).toBe(true);
    const moved = join(f.root, 'quarantine tree');
    git(f.repoRoot, 'worktree', 'move', f.worktreePath, moved);
    expect(assertRecoverySourceUnchanged(receipt, moved)).toBe(true);
    git(moved, 'add', 'tracked.txt');
    expect(() => assertRecoverySourceUnchanged(receipt, moved)).toThrow('RECOVERY_SOURCE_CHANGED');
    git(moved, 'reset', '--quiet', receipt.preState.head, '--', 'tracked.txt');
    writeFileSync(join(moved, 'tracked.txt'), 'staged state\n');
    git(moved, 'add', 'tracked.txt');
    writeFileSync(join(moved, 'tracked.txt'), 'working state\n');
    expect(assertRecoverySourceUnchanged(receipt, moved)).toBe(true);
    writeFileSync(join(moved, 'new-file'), 'new work after capture\n');
    expect(() => assertRecoverySourceUnchanged(receipt, moved)).toThrow('RECOVERY_SOURCE_CHANGED');
    expect(existsSync(moved)).toBe(true);
  });

  it('restores the entire standalone nested repository after removing the sources', () => {
    const f = fixture();
    const relative = join('ignored', 'fixture-repo');
    const nested = join(f.worktreePath, relative);
    mkdirSync(nested, { recursive: true });
    git(nested, 'init', '--quiet', '--initial-branch=main');
    git(nested, 'config', 'user.email', 'fixture@example.invalid');
    git(nested, 'config', 'user.name', 'fixture');
    writeFileSync(join(nested, 'file'), 'nested\n');
    git(nested, 'add', 'file');
    git(nested, 'commit', '--quiet', '-m', 'nested fixture');
    writeFileSync(join(nested, 'file'), 'dirty nested file\n');
    const log = git(nested, 'log', '-1', '--format=%H %s');
    const receipt = captureRecovery(f);
    git(f.repoRoot, 'worktree', 'remove', f.worktreePath);
    rmSync(f.repoRoot, { recursive: true, force: true });
    const dest = join(f.root, 'nested-restored');
    expect(restoreRecovery(receipt, dest)).toBe(true);
    expect(git(join(dest, relative), 'log', '-1', '--format=%H %s')).toBe(log);
    expect(readFileSync(join(dest, relative, 'file'), 'utf8')).toBe('dirty nested file\n');
  });

  it('blocks over-budget, wrong HEAD, invalid nested Git metadata, special files and unsafe destinations', () => {
    const f = fixture();
    writeFileSync(join(f.worktreePath, 'large.ignored'), Buffer.alloc(2048, 5));
    expect(() => captureRecovery({ ...f, maxBytes: 100 })).toThrow('RECOVERY_BUDGET_EXCEEDED');
    expect(existsSync(f.recoveryRoot)).toBe(false);
    expect(() => captureRecovery({ ...f, head: 'f'.repeat(40) })).toThrow('RECOVERY_SOURCE_CHANGED');
    mkdirSync(join(f.worktreePath, 'nested', '.git'), { recursive: true });
    expect(() => captureRecovery(f)).toThrow('RECOVERY_UNSUPPORTED');
    rmSync(join(f.worktreePath, 'nested'), { recursive: true, force: true });
    execFileSync('mkfifo', [join(f.worktreePath, 'fifo')]);
    expect(() => captureRecovery(f)).toThrow('RECOVERY_UNSUPPORTED');
    rmSync(join(f.worktreePath, 'fifo'));
    expect(() => captureRecovery({ ...f, recoveryRoot: join(f.worktreePath, 'bad-recovery') })).toThrow('RECOVERY_UNSAFE_DIRECTORY');
    expect(existsSync(join(f.worktreePath, 'bad-recovery'))).toBe(false);
    const receipt = captureRecovery(f);
    expect(() => restoreRecovery(receipt, f.worktreePath)).toThrow('RECOVERY_UNSAFE_DESTINATION');
  });

  it('rejects unsupported index flags and intent-to-add without changing source', () => {
    const f = fixture();
    git(f.worktreePath, 'update-index', '--assume-unchanged', 'tracked.txt');
    expect(() => captureRecovery(f)).toThrow('RECOVERY_UNSUPPORTED');
    git(f.worktreePath, 'update-index', '--no-assume-unchanged', 'tracked.txt');
    writeFileSync(join(f.worktreePath, 'intent.txt'), 'not staged yet\n');
    git(f.worktreePath, 'add', '-N', 'intent.txt');
    const index = git(f.worktreePath, 'ls-files', '--stage', '-z');
    expect(() => captureRecovery(f)).toThrow('RECOVERY_RESTORE_MISMATCH');
    expect(git(f.worktreePath, 'ls-files', '--stage', '-z')).toBe(index);
    expect(readdirSync(f.recoveryRoot)).toEqual([]);
  });

  it('a real bundle-command failure cannot publish a receipt or mutate source', () => {
    const f = fixture();
    const shimDir = join(f.root, 'shim');
    mkdirSync(shimDir);
    const gitBin = findRealBin('git');
    const wrapper = `#!${process.execPath}
const { spawnSync } = require('node:child_process');
if (process.argv.includes('bundle') && process.argv.includes('create')) process.exit(42);
const result = spawnSync(${JSON.stringify(gitBin)}, process.argv.slice(2), { stdio: 'inherit' });
process.exit(result.status ?? 1);
`;
    writeFileSync(join(shimDir, 'git'), wrapper, { mode: 0o700 });
    const refs = git(f.repoRoot, 'show-ref');
    const index = git(f.worktreePath, 'ls-files', '--stage', '-z');
    const result = captureChild(f, shimDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('RECOVERY_COMMAND_FAILED');
    expect(readdirSync(f.recoveryRoot)).toEqual([]);
    expect(git(f.repoRoot, 'show-ref')).toBe(refs);
    expect(git(f.worktreePath, 'ls-files', '--stage', '-z')).toBe(index);
    expect(readFileSync(join(f.worktreePath, 'tracked.txt'), 'utf8')).toBe('baseline\n');
  });

  it('refuses a gitlink index and ongoing Git operation metadata', () => {
    const f = fixture();
    const gitDir = git(f.worktreePath, 'rev-parse', '--path-format=absolute', '--git-dir');
    writeFileSync(join(gitDir, 'MERGE_HEAD'), f.head + '\n');
    expect(() => captureRecovery(f)).toThrow('RECOVERY_UNSUPPORTED');
    expect(existsSync(f.recoveryRoot)).toBe(false);
    rmSync(join(gitDir, 'MERGE_HEAD'));
    git(f.worktreePath, 'update-index', '--add', '--cacheinfo', `160000,${f.head},submodule`);
    expect(() => captureRecovery(f)).toThrow('RECOVERY_UNSUPPORTED');
    expect(existsSync(f.recoveryRoot)).toBe(false);
    expect(git(f.worktreePath, 'ls-files', '--stage')).toContain('160000');
  });

  it('a source edit during capture refuses the receipt and retains that new source content', () => {
    const f = fixture();
    const shimDir = join(f.root, 'shim');
    mkdirSync(shimDir);
    const tarBin = findRealBin('tar');
    const wrapper = `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const result = spawnSync(${JSON.stringify(tarBin)}, process.argv.slice(2), { stdio: 'inherit' });
if (result.status === 0 && process.argv[2] === '-c') {
  writeFileSync(${JSON.stringify(join(f.worktreePath, 'tracked.txt'))}, 'new edit during capture\\n');
}
process.exit(result.status ?? 1);
`;
    writeFileSync(join(shimDir, 'tar'), wrapper, { mode: 0o700 });
    const result = captureChild(f, shimDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('RECOVERY_SOURCE_CHANGED');
    expect(readdirSync(f.recoveryRoot)).toEqual([]);
    expect(readFileSync(join(f.worktreePath, 'tracked.txt'), 'utf8')).toBe('new edit during capture\n');
  });

  it('the CLI verifies and restores from a receipt, and fails visibly on tampering', () => {
    const f = fixture();
    const receipt = captureRecovery(f);
    const result = spawnSync(process.execPath, [SCRIPT, 'restore', '--receipt', receipt.receiptPath,
      '--dest', join(f.root, 'cli-restore')], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true });
    const forged = { ...receipt, resourceId: 'other-resource' };
    expect(() => verifyRecovery(forged)).toThrow('RECOVERY_INVALID_RECEIPT');
    writeFileSync(receipt.artifacts.indexPatch.path, 'corrupt patch');
    const failed = spawnSync(process.execPath, [SCRIPT, 'verify', '--receipt', receipt.receiptPath], { encoding: 'utf8' });
    expect(failed.status).toBe(1);
    expect(JSON.parse(failed.stderr).code).toBe('RECOVERY_ARTIFACT_MISMATCH');
    expect(readdirSync(dirname(receipt.receiptPath)).some((name) => name.startsWith('.rehearse-'))).toBe(false);
  });
});

describe('cleanup recovery on Windows', () => {
  it.runIf(process.platform === 'win32')('fails closed with RECOVERY_UNSAFE_DIRECTORY without modifying source', () => {
    const f = fixture();
    expect(() => captureRecovery(f)).toThrow('RECOVERY_UNSAFE_DIRECTORY');
    expect(existsSync(f.worktreePath)).toBe(true);
    expect(readFileSync(join(f.worktreePath, 'tracked.txt'), 'utf8')).toBe('baseline\n');
  });
});
