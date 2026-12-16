#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, openSync, closeSync, constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = {
    selfTest: false,
    require: null,
    lockDir: join(ROOT, 'runs', 'locks'),
    verifyFrom: null,
    cell: null,
    imageBlock: null,
    authError: false,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--self-test') out.selfTest = true;
    else if (argv[i] === '--require') out.require = argv[++i];
    else if (argv[i] === '--lock-dir') out.lockDir = argv[++i];
    else if (argv[i] === '--verify-from') out.verifyFrom = argv[++i];
    else if (argv[i] === '--cell') out.cell = argv[++i];
    else if (argv[i] === '--image-block') out.imageBlock = argv[++i];
    else if (argv[i] === '--auth-error') out.authError = true;
  }
  return out;
}

export function lockPath(dir, key) {
  return join(dir, `${key}.lock`);
}

export function acquireLock(dir, key) {
  mkdirSync(dir, { recursive: true });
  const final = lockPath(dir, key);
  if (existsSync(final)) {
    const cur = JSON.parse(readFileSync(final, 'utf8'));
    if (cur.held || cur.status === 'success') {
      const err = new Error('lock_held');
      err.code = 'lock_held';
      err.lock = cur;
      throw err;
    }
    try { unlinkSync(final); } catch {}
  }
  let fd;
  try {
    fd = openSync(final, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
  } catch {
    const err = new Error('lock_held');
    err.code = 'lock_held';
    throw err;
  }
  try {
    writeFileSync(fd, JSON.stringify({ held: true, status: 'pending', key }, null, 2));
  } finally {
    closeSync(fd);
  }
  return final;
}

export function finalizeLock(path, patch) {
  const cur = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...cur, held: false, ...patch }, null, 2));
}

export function cellHasImage(doc, cellId, expectedBlockId) {
  const items = doc.items || doc.blocks || [];
  return items.some((b) => {
    if (b.block_type !== 27) return false;
    if (b.parent_id !== cellId) return false;
    if (expectedBlockId && b.block_id !== expectedBlockId) return false;
    return Boolean(b.image?.token || b.block_id);
  });
}

export function verifyPosted({ authError = false, imagePresent = true, lockFile, reason }) {
  if (authError) {
    if (lockFile) finalizeLock(lockFile, { status: 'failed', reason: reason || 'auth' });
    const err = new Error('重连');
    err.code = 'auth';
    err.exitCode = 2;
    throw err;
  }
  if (!imagePresent) {
    if (lockFile) finalizeLock(lockFile, { status: 'failed', reason: reason || 'missing_image' });
    const err = new Error('missing_image');
    err.code = 'missing_image';
    err.exitCode = 2;
    throw err;
  }
  if (lockFile) finalizeLock(lockFile, { status: 'success' });
  return { ok: true };
}

function selfTest() {
  const dir = join(ROOT, 'runs', '_lock-selftest');
  mkdirSync(dir, { recursive: true });
  const key = 'selftest-' + process.pid;
  const p = acquireLock(dir, key);
  let secondFailed = false;
  try { acquireLock(dir, key); } catch (e) { if (e.code === 'lock_held') secondFailed = true; }
  if (!secondFailed) {
    console.error('second acquire should fail');
    process.exit(1);
  }
  const minutes = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'week-minutes.json'), 'utf8'));
  const nameCell = 'cell-name-example';
  const workCell = 'cell-work-example';
  if (cellHasImage(minutes, nameCell)) {
    console.error('name cell fixture must start without image');
    process.exit(1);
  }
  if (!cellHasImage(minutes, workCell)) {
    console.error('right-of-mention cell already has an image; append-below must still post');
    process.exit(1);
  }
  const withImage = JSON.parse(JSON.stringify(minutes));
  withImage.items.push({
    block_id: 'img-selftest',
    block_type: 27,
    parent_id: workCell,
    image: { token: 'tok' },
  });
  if (!cellHasImage(withImage, workCell, 'img-selftest')) {
    console.error('docx_read image check should pass');
    process.exit(1);
  }
  verifyPosted({ imagePresent: cellHasImage(withImage, workCell, 'img-selftest'), lockFile: p });
  const ok = JSON.parse(readFileSync(p, 'utf8'));
  if (ok.status !== 'success') {
    console.error('success lock missing');
    process.exit(1);
  }
  const p2 = acquireLock(dir, key + '-miss');
  try {
    verifyPosted({ imagePresent: cellHasImage(minutes, nameCell), lockFile: p2 });
  } catch (e) {
    if (e.code !== 'missing_image') throw e;
  }
  const miss = JSON.parse(readFileSync(p2, 'utf8'));
  if (miss.status === 'success') {
    console.error('missing image must not success-lock');
    process.exit(1);
  }
  const p3 = acquireLock(dir, key + '-auth');
  let authExited = false;
  try { verifyPosted({ authError: true, lockFile: p3 }); } catch (e) {
    authExited = e.exitCode === 2 && String(e.message).includes('重连');
  }
  const auth = JSON.parse(readFileSync(p3, 'utf8'));
  if (auth.status === 'success' || !authExited) {
    console.error('auth must fail and not success-lock', auth, authExited);
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, secondFailed, missStatus: miss.status, authStatus: auth.status }));
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = parseArgs(process.argv.slice(2));
  if (args.selfTest) selfTest();
  else if (args.require) {
    const d = JSON.parse(readFileSync(args.require, 'utf8'));
    if (d.inserted !== true || !d.block_id || typeof d.confirm_card !== 'boolean') process.exit(2);
    console.log(JSON.stringify({ ok: true }));
  } else if (args.verifyFrom) {
    if (args.authError) {
      process.stderr.write('重连\n');
      process.exit(2);
    }
    const doc = JSON.parse(readFileSync(args.verifyFrom, 'utf8'));
    const present = cellHasImage(doc, args.cell, args.imageBlock);
    if (!present) {
      process.stderr.write('missing_image\n');
      process.exit(2);
    }
    console.log(JSON.stringify({ ok: true, cell: args.cell, image_block: args.imageBlock }));
  } else {
    process.stderr.write('usage: already-posted.mjs --self-test | --verify-from <docx.json> --cell <id> [--image-block <id>]\n');
    process.exit(2);
  }
}
