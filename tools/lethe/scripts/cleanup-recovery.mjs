#!/usr/bin/env node
// A receipt authorizes recovery only after an independent repository restored
// the complete tree and index. The source worktree is always read-only.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync,
  mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_RECOVERY_MAX_BYTES = 2 * 1024 ** 3;
const MAX_PATHS = 300_000;
const FILES = {
  tree: 'worktree.tar', bundle: 'history.bundle',
  indexPatch: 'index.patch', manifest: 'manifest.json',
};
const ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', COPYFILE_DISABLE: '1' };
for (const key of Object.keys(ENV)) {
  if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(key)
      || key === 'TAR_OPTIONS') delete ENV[key];
}

function fail(code, detail = '') {
  const error = new Error(`${code}${detail ? `: ${detail}` : ''}`);
  error.code = code;
  throw error;
}

function run(command, args) {
  try {
    return execFileSync(command, args, { env: ENV, maxBuffer: 128 * 1024 ** 2, timeout: 180_000,
      stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    fail('RECOVERY_COMMAND_FAILED', command);
  }
}

function git(cwd, args) {
  try {
    return run('git', ['-C', cwd, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args]);
  } catch (error) {
    if (error.code === 'RECOVERY_COMMAND_FAILED') fail(error.code, `git ${args[0]}`);
    throw error;
  }
}

function digest(value) { return createHash('sha256').update(value).digest('hex'); }
function json(value) { return JSON.stringify(value); }
function inside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
    && rel !== '..' && !isAbsolute(rel));
}

function hashFile(file) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) fail('RECOVERY_UNSUPPORTED', 'non-regular file');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let length;
    while ((length = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, length));
    const after = fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      fail('RECOVERY_SOURCE_CHANGED');
    }
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

export function readShallowBoundary(repo, head) {
  if (git(repo, ['rev-parse', '--is-shallow-repository']).toString().trim() !== 'true') return [];
  const file = git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'shallow']).toString().trim();
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink()) fail('RECOVERY_UNSUPPORTED', 'shallow metadata');
  const boundaries = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  if (boundaries.some(oid => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))) fail('RECOVERY_UNSUPPORTED', 'shallow metadata');
  const reachable = new Set(git(repo, ['rev-list', head]).toString().trim().split('\n'));
  const after = lstatSync(file);
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) fail('RECOVERY_SOURCE_CHANGED');
  return [...new Set(boundaries.filter(oid => reachable.has(oid)))].sort();
}

/** Bundle transport does not carry shallow boundaries; restore them before graph checks. */
export function restoreBundleObjects(repository, bundle, head, shallow = [], reference = 'HEAD') {
  if (!Array.isArray(shallow) || shallow.some(oid => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))) fail('RECOVERY_INVALID_RECEIPT');
  git(repository, ['bundle', 'verify', bundle]);
  git(repository, ['bundle', 'unbundle', bundle]);
  if (shallow.length) {
    const file = git(repository, ['rev-parse', '--path-format=absolute', '--git-path', 'shallow']).toString().trim();
    durableWrite(file, shallow.join('\n') + '\n');
  }
  git(repository, ['update-ref', '--no-deref', reference, head]);
  git(repository, ['fsck', '--connectivity-only', '--no-dangling']);
}

function snapshot(worktreePath, maxBytes) {
  const head = git(worktreePath, ['rev-parse', 'HEAD']).toString().trim();
  const objectFormat = git(worktreePath, ['rev-parse', '--show-object-format']).toString().trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || !['sha1', 'sha256'].includes(objectFormat)) {
    fail('RECOVERY_UNSUPPORTED', 'Git object format');
  }
  const gitDir = git(worktreePath, ['rev-parse', '--path-format=absolute', '--git-dir']).toString().trim();
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply',
    'sequencer', 'BISECT_LOG', 'index.lock', 'HEAD.lock'].some((name) => existsSync(join(gitDir, name)))) {
    fail('RECOVERY_UNSUPPORTED', 'unfinished Git operation');
  }
  const index = git(worktreePath, ['ls-files', '--stage', '-z']);
  const indexText = index.toString('utf8');
  if (!Buffer.from(indexText).equals(index)) fail('RECOVERY_UNSUPPORTED', 'non-UTF8 index path');
  for (const token of indexText.split('\0').filter(Boolean)) {
    const match = /^(100644|100755|120000) ([a-f0-9]+) 0\t/.exec(token);
    if (!match) fail('RECOVERY_UNSUPPORTED', 'submodule or unmerged index');
  }
  const flags = git(worktreePath, ['ls-files', '-v', '-z']).toString().split('\0').filter(Boolean);
  if (flags.some((token) => !token.startsWith('H '))) {
    fail('RECOVERY_UNSUPPORTED', 'sparse or assume-unchanged index');
  }
  const rows = [];
  const excluded = [];
  const tracked = indexText.split('\0').filter(Boolean).map((token) => token.slice(token.indexOf('\t') + 1));
  let totalBytes = 0;
  function walk(path, insideNestedRepo = false) {
    if (rows.length >= MAX_PATHS) fail('RECOVERY_BUDGET_EXCEEDED', 'path count');
    const stat = lstatSync(join(worktreePath, path));
    const mode = stat.mode & 0o7777;
    if (stat.isSymbolicLink()) {
      if (/(?:^|\/)\.git\//.test(path)) fail('RECOVERY_UNSUPPORTED', 'nested Git metadata is stored in a symlink');
      rows.push({ path, type: 'symlink', mode, target: readlinkSync(join(worktreePath, path)) });
    } else if (stat.isDirectory()) {
      const nestedGit = path && join(worktreePath, path, '.git');
      let gitDir;
      if (nestedGit) {
        try { gitDir = lstatSync(nestedGit); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (gitDir) {
        if (!gitDir.isDirectory()
            || !existsSync(join(nestedGit, 'HEAD'))
            || lstatSync(join(nestedGit, 'HEAD')).isSymbolicLink()
            || !existsSync(join(nestedGit, 'objects'))
            || lstatSync(join(nestedGit, 'objects')).isSymbolicLink()
            || existsSync(join(nestedGit, 'commondir'))
            || existsSync(join(nestedGit, 'objects', 'info', 'alternates'))
            || existsSync(join(nestedGit, 'objects', 'info', 'http-alternates'))) {
          fail('RECOVERY_UNSUPPORTED', 'nested Git repository depends on external storage');
        }
        const top = git(join(worktreePath, path), ['rev-parse', '--show-toplevel']).toString().trimEnd();
        if (realpathSync(top) !== realpathSync(join(worktreePath, path))) {
          fail('RECOVERY_UNSUPPORTED', 'nested Git worktree points outside the repository');
        }
        insideNestedRepo = true;
      }
      if (path !== '' && !insideNestedRepo && isRegenerableDirectory(worktreePath, path, tracked)) {
        excluded.push(path);
        return;
      }
      rows.push({ path, type: 'dir', mode });
      for (const rawName of readdirSync(join(worktreePath, path), { encoding: 'buffer' })) {
        const name = rawName.toString('utf8');
        if (!Buffer.from(name).equals(rawName)) fail('RECOVERY_UNSUPPORTED', 'non-UTF8 path');
        if (name === '.git' && path === '') continue;
        if (name === '.git' && !insideNestedRepo) fail('RECOVERY_UNSUPPORTED', 'nested Git metadata is unreadable');
        walk(path === '' ? name : `${path}/${name}`, insideNestedRepo);
      }
    } else if (stat.isFile()) {
      totalBytes += stat.size;
      if (totalBytes > maxBytes) fail('RECOVERY_BUDGET_EXCEEDED', 'tree bytes');
      rows.push({ path, type: 'file', mode, size: stat.size });
    } else fail('RECOVERY_UNSUPPORTED', 'special file');
  }
  walk('');
  rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (const row of rows) if (row.type === 'file') row.sha256 = hashFile(join(worktreePath, row.path));
  const indexHash = digest(index);
  const shallow = readShallowBoundary(worktreePath, head);
  const extra = shallow.length ? { shallow } : {};
  const result = { head, objectFormat, rows, index: index.toString('base64'), indexHash, totalBytes, ...extra };
  result.manifestHash = digest(json({ head, objectFormat, rows, indexHash, ...extra }));
  // 排除清单不进 manifestHash：还原出来的目录里本来就没有这些目录，复验只比对真正打包的内容。
  result.excluded = excluded.sort();
  return result;
}

// 能按锁文件重装、或只放工具缓存的目录：只有被 git 忽略、且里面没有被跟踪的文件时才不打包。
// dist/、build/、coverage/、.cache/ 这类通用名字可能混进手放的文件，照常打包。
export const REGENERABLE_DIRS = new Set(['node_modules', '.vite', '.turbo', '.next']);

function isRegenerableDirectory(worktreePath, path, tracked) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (!REGENERABLE_DIRS.has(name)) return false;
  if (tracked.some((p) => p === path || p.startsWith(`${path}/`))) return false;
  const res = spawnSync('git', ['-C', worktreePath, '-c', 'core.fsmonitor=false', 'check-ignore', '-q', '--', `${path}/`],
    { env: ENV, encoding: 'utf8', timeout: 30_000 });
  return !res.error && res.status === 0;
}

function durableWrite(path, data) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}

function syncFile(path) {
  chmodSync(path, 0o600);
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function syncDirectory(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function privateDirectory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    fail('RECOVERY_UNSAFE_DIRECTORY');
  }
}

function canonicalDestination(path) {
  let existing = resolve(path);
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) fail('RECOVERY_UNSAFE_DIRECTORY');
    existing = parent;
  }
  return resolve(realpathSync(existing), relative(existing, resolve(path)));
}

function generation(receipt) {
  return digest(json({ repoRoot: receipt.repoRoot, worktreePath: receipt.worktreePath,
    resourceId: receipt.resourceId, manifestHash: receipt.preState.manifestHash }));
}

function inspectArtifacts(receipt) {
  if (receipt.schemaVersion !== 1 || !['valid', 'preparing'].includes(receipt.status)
      || !/^[a-f0-9]{64}$/.test(receipt.generationId) || generation(receipt) !== receipt.generationId) {
    fail('RECOVERY_INVALID_RECEIPT');
  }
  const folder = dirname(receipt.receiptPath);
  privateDirectory(receipt.recoveryRoot);
  privateDirectory(folder);
  if (realpathSync(folder) !== folder || !inside(folder, receipt.recoveryRoot) || folder === receipt.recoveryRoot) {
    fail('RECOVERY_INVALID_RECEIPT');
  }
  for (const [name, filename] of Object.entries(FILES)) {
    const item = receipt.artifacts?.[name];
    if (!item || item.path !== join(folder, filename)) fail('RECOVERY_INVALID_RECEIPT');
    const stat = lstatSync(item.path);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
        || stat.size !== item.bytes || hashFile(item.path) !== item.sha256) fail('RECOVERY_ARTIFACT_MISMATCH');
  }
  const expected = JSON.parse(readFileSync(receipt.artifacts.manifest.path, 'utf8'));
  if (digest(Buffer.from(expected.index, 'base64')) !== expected.indexHash
      || expected.manifestHash !== receipt.preState.manifestHash
      || expected.indexHash !== receipt.preState.indexHash || expected.head !== receipt.preState.head
      || (expected.shallow !== undefined && (!Array.isArray(expected.shallow)
        || expected.shallow.some(oid => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))))
      || digest(json({ head: expected.head, objectFormat: expected.objectFormat,
        rows: expected.rows, indexHash: expected.indexHash, ...(expected.shallow ? { shallow: expected.shallow } : {}) })) !== expected.manifestHash) {
    fail('RECOVERY_ARTIFACT_MISMATCH');
  }
  return expected;
}

function diskReceipt(receiptOrPath) {
  const receipt = typeof receiptOrPath === 'string'
    ? JSON.parse(readFileSync(receiptOrPath, 'utf8')) : receiptOrPath;
  if (!receipt || receipt.status !== 'valid') fail('RECOVERY_INVALID_RECEIPT');
  const stat = lstatSync(receipt.receiptPath);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) fail('RECOVERY_INVALID_RECEIPT');
  const stored = JSON.parse(readFileSync(receipt.receiptPath, 'utf8'));
  if (json(stored) !== json(receipt)) fail('RECOVERY_INVALID_RECEIPT');
  return receipt;
}

function restoreSnapshot(receipt, dest, expected = inspectArtifacts(receipt)) {
  const absoluteDest = resolve(dest);
  if (existsSync(absoluteDest) || canonicalDestination(absoluteDest) !== absoluteDest
      || inside(absoluteDest, receipt.worktreePath) || inside(absoluteDest, receipt.repoRoot)) {
    fail('RECOVERY_UNSAFE_DESTINATION');
  }
  mkdirSync(absoluteDest, { mode: 0o700 });
  try {
    git(absoluteDest, ['init', '--quiet', '--initial-branch=recovery', `--object-format=${expected.objectFormat}`]);
    restoreBundleObjects(absoluteDest, receipt.artifacts.bundle.path, expected.head, expected.shallow);
    git(absoluteDest, ['read-tree', expected.head]);
    if (receipt.artifacts.indexPatch.bytes > 0) {
      git(absoluteDest, ['apply', '--cached', '--binary', '--whitespace=nowarn', receipt.artifacts.indexPatch.path]);
    }
    run('tar', ['-x', '-p', '-f', receipt.artifacts.tree.path, '-C', absoluteDest]);
    const actual = snapshot(absoluteDest, Math.max(expected.totalBytes, 1));
    if (actual.manifestHash !== expected.manifestHash) fail('RECOVERY_RESTORE_MISMATCH');
    return true;
  } catch (error) {
    // Only this invocation's fresh destination may be removed on failure.
    rmSync(absoluteDest, { recursive: true, force: true });
    throw error;
  }
}

function rehearse(receipt, expected) {
  const container = mkdtempSync(join(dirname(receipt.receiptPath), '.rehearse-'));
  chmodSync(container, 0o700);
  try { return restoreSnapshot(receipt, join(container, 'restored'), expected); }
  finally { rmSync(container, { recursive: true, force: true }); }
}

/** Synchronous: capture, restore independently, and atomically publish a receipt. */
export function captureRecovery({ repoRoot, worktreePath, head, recoveryRoot, resourceId,
  maxBytes = DEFAULT_RECOVERY_MAX_BYTES }) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || typeof resourceId !== 'string' || !resourceId
      || typeof recoveryRoot !== 'string' || !isAbsolute(recoveryRoot)) fail('RECOVERY_INVALID_ARGUMENT');
  if (!lstatSync(worktreePath).isDirectory() || lstatSync(worktreePath).isSymbolicLink()) {
    fail('RECOVERY_UNSAFE_SOURCE');
  }
  repoRoot = realpathSync(repoRoot);
  worktreePath = realpathSync(worktreePath);
  const repoCommon = realpathSync(git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']).toString().trim());
  const treeCommon = realpathSync(git(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']).toString().trim());
  if (repoCommon !== treeCommon) fail('RECOVERY_UNSAFE_SOURCE');
  const root = canonicalDestination(recoveryRoot);
  if (inside(root, repoRoot) || inside(root, worktreePath) || inside(root, repoCommon)) fail('RECOVERY_UNSAFE_DIRECTORY');
  const before = snapshot(worktreePath, maxBytes);
  if (before.head !== head) fail('RECOVERY_SOURCE_CHANGED', 'HEAD');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  privateDirectory(root);
  const receipt = {
    schemaVersion: 1, status: 'preparing', resourceId, repoRoot, worktreePath, recoveryRoot: root,
    createdAt: new Date().toISOString(),
    preState: { head, objectFormat: before.objectFormat, manifestHash: before.manifestHash,
      indexHash: before.indexHash, totalBytes: before.totalBytes, pathCount: before.rows.length,
      excludedRegenerable: before.excluded },
    artifacts: {},
  };
  receipt.generationId = generation(receipt);
  const folder = join(root, `${digest(resourceId).slice(0, 16)}-${receipt.generationId}`);
  receipt.receiptPath = join(folder, 'receipt.json');
  try { mkdirSync(folder, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!existsSync(receipt.receiptPath)) fail('RECOVERY_INCOMPLETE');
    const existing = diskReceipt(receipt.receiptPath);
    if (existing.generationId !== receipt.generationId) fail('RECOVERY_INVALID_RECEIPT');
    verifyRecovery(existing, { rehearse: false });
    if (snapshot(worktreePath, maxBytes).manifestHash !== before.manifestHash) fail('RECOVERY_SOURCE_CHANGED');
    return existing;
  }
  try {
    const listPath = join(folder, 'tree-list.nul');
    durableWrite(listPath, Buffer.from(before.rows.map((row) => row.path === '' ? '.' : `./${row.path}`).join('\0') + '\0'));
    run('tar', ['-c', '--no-recursion', '-f', join(folder, FILES.tree), '-C', worktreePath, '--null', '-T', listPath]);
    rmSync(listPath);
    git(worktreePath, ['bundle', 'create', join(folder, FILES.bundle), 'HEAD']);
    const patch = git(worktreePath, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary',
      '--full-index', '--src-prefix=a/', '--dst-prefix=b/']);
    durableWrite(join(folder, FILES.indexPatch), patch);
    durableWrite(join(folder, FILES.manifest), json(before) + '\n');
    let artifactBytes = 0;
    for (const [name, filename] of Object.entries(FILES)) {
      const file = join(folder, filename);
      syncFile(file);
      const bytes = lstatSync(file).size;
      artifactBytes += bytes;
      receipt.artifacts[name] = { path: file, bytes, sha256: hashFile(file) };
    }
    if (artifactBytes > maxBytes) fail('RECOVERY_BUDGET_EXCEEDED', 'archive bytes');
    const expected = inspectArtifacts(receipt);
    rehearse(receipt, expected);
    if (snapshot(worktreePath, maxBytes).manifestHash !== before.manifestHash) fail('RECOVERY_SOURCE_CHANGED');
    receipt.status = 'valid';
    receipt.rehearsedAt = new Date().toISOString();
    const temporaryReceipt = join(folder, 'receipt.partial');
    durableWrite(temporaryReceipt, json(receipt) + '\n');
    renameSync(temporaryReceipt, receipt.receiptPath);
    syncDirectory(folder);
    syncDirectory(root);
    return receipt;
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

/** Default performs another actual restore; false checks receipt and all hashes. */
export function verifyRecovery(receiptOrPath, { rehearse: performRehearsal = true } = {}) {
  const receipt = diskReceipt(receiptOrPath);
  const expected = inspectArtifacts(receipt);
  if (!receipt.rehearsedAt) fail('RECOVERY_INVALID_RECEIPT');
  if (performRehearsal) rehearse(receipt, expected);
  return true;
}

/** Moving a linked worktree changes its .git pointer, not its preserved state. */
export function assertRecoverySourceUnchanged(receiptOrPath, worktreePath) {
  const receipt = diskReceipt(receiptOrPath);
  try {
    const source = worktreePath ?? receipt.worktreePath;
    const stat = lstatSync(source);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('RECOVERY_SOURCE_CHANGED');
    const current = snapshot(source, Math.max(receipt.preState.totalBytes, 1));
    if (current.manifestHash !== receipt.preState.manifestHash) fail('RECOVERY_SOURCE_CHANGED');
    return true;
  } catch (error) {
    if (['ENOENT', 'RECOVERY_BUDGET_EXCEEDED'].includes(error.code)) fail('RECOVERY_SOURCE_CHANGED');
    throw error;
  }
}

/** Restore into a fresh directory with its own Git objects, index and HEAD. */
export function restoreRecovery(receiptOrPath, dest) {
  const receipt = diskReceipt(receiptOrPath);
  return restoreSnapshot(receipt, dest);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  const option = (name) => args[args.indexOf(name) + 1];
  try {
    const path = args.includes('--receipt') ? option('--receipt') : null;
    if (command === 'verify' && path) verifyRecovery(path, { rehearse: !args.includes('--integrity-only') });
    else if (command === 'restore' && path && args.includes('--dest')) restoreRecovery(path, option('--dest'));
    else fail('RECOVERY_INVALID_ARGUMENT', 'verify|restore --receipt <path> [--dest <new-dir>]');
    process.stdout.write(json({ ok: true }) + '\n');
  } catch (error) {
    process.stderr.write(json({ ok: false, code: error.code ?? 'RECOVERY_FAILED', message: error.message }) + '\n');
    process.exitCode = 1;
  }
}
