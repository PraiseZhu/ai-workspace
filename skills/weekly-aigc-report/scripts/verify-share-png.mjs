#!/usr/bin/env node
import { readFileSync, statSync, existsSync } from 'node:fs';

function fail(msg) {
  process.stderr.write(msg + '\n');
  process.exit(2);
}

function parseArgs(argv) {
  const out = { files: [], maxAgeSec: 600, minBytes: 30000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--max-age-sec') out.maxAgeSec = Number(argv[++i]);
    else if (argv[i] === '--min-bytes') out.minBytes = Number(argv[++i]);
    else out.files.push(argv[i]);
  }
  return out;
}

function pngSize(buf) {
  if (buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height };
}

const args = parseArgs(process.argv.slice(2));
if (!args.files.length) fail('usage: verify-share-png.mjs [--max-age-sec 600] [--min-bytes 30000] <png>...');

const now = Date.now();
const report = [];
for (const file of args.files) {
  if (!existsSync(file)) fail('missing ' + file);
  const st = statSync(file);
  if (st.size < args.minBytes) fail(`too_small ${file} bytes=${st.size} min=${args.minBytes}`);
  const ageSec = (now - st.mtimeMs) / 1000;
  if (ageSec > args.maxAgeSec) fail(`stale ${file} age_sec=${Math.round(ageSec)}`);
  const buf = readFileSync(file);
  const dim = pngSize(buf);
  if (!dim) fail('not_png ' + file);
  if (dim.width < 400 || dim.height < 200) fail(`tiny_canvas ${file} ${dim.width}x${dim.height}`);
  report.push({ file, bytes: st.size, ...dim, age_sec: Math.round(ageSec) });
}
console.log(JSON.stringify({ ok: true, files: report }));
