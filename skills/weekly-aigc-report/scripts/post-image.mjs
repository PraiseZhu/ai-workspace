#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireLock, finalizeLock, cellHasImage } from './already-posted.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS = ['docx_append_blocks', 'docx_upload_image'];

function parseArgs(argv) {
  const out = {
    mock: false,
    locateFrom: null,
    image: null,
    out: null,
    authError: false,
    verifyFrom: null,
    lockDir: null,
    lockKey: 'post',
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mock') out.mock = true;
    else if (argv[i] === '--locate-from') out.locateFrom = argv[++i];
    else if (argv[i] === '--image') out.image = argv[++i];
    else if (argv[i] === '--out') out.out = argv[++i];
    else if (argv[i] === '--auth-error') out.authError = true;
    else if (argv[i] === '--verify-from') out.verifyFrom = argv[++i];
    else if (argv[i] === '--lock-dir') out.lockDir = argv[++i];
    else if (argv[i] === '--lock-key') out.lockKey = argv[++i];
  }
  return out;
}

function locate(from) {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'locate-mention.mjs'), '--from', from], { encoding: 'utf8' });
  if (r.status !== 0) {
    process.stderr.write(r.stderr || r.stdout || 'locate failed\n');
    process.exit(r.status || 2);
  }
  return JSON.parse(r.stdout);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.mock) {
    process.stderr.write('live upload is agent-only; use --mock in scripts\n');
    process.exit(2);
  }
  if (args.authError) {
    process.stderr.write('重连\n');
    process.exit(2);
  }
  if (!args.locateFrom || !args.image) {
    process.stderr.write('usage: post-image.mjs --mock --locate-from <blocks.json> --image <png> --out <json>\n');
    process.exit(2);
  }
  const loc = locate(args.locateFrom);
  let lockFile = null;
  if (args.lockDir) {
    try {
      lockFile = acquireLock(args.lockDir, args.lockKey);
    } catch (e) {
      process.stderr.write((e.code || e.message) + '\n');
      process.exit(2);
    }
  }
  if (args.verifyFrom) {
    const doc = JSON.parse(readFileSync(args.verifyFrom, 'utf8'));
    if (!cellHasImage(doc, loc.cell_block_id)) {
      if (lockFile) finalizeLock(lockFile, { status: 'failed', reason: 'missing_image' });
      process.stderr.write('missing_image\n');
      process.exit(2);
    }
  }
  if (lockFile) finalizeLock(lockFile, { status: 'success' });
  const body = { mock: true, block_id: loc.cell_block_id, image: args.image, tools: TOOLS };
  const text = JSON.stringify(body, null, 2) + '\n';
  if (args.out) writeFileSync(args.out, text);
  process.stdout.write(text);
}

main();
