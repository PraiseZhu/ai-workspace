import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import {
  serializeApprovalDoc,
  signingInput,
} from '../../../scripts/lib/approvals.mjs';
import {
  computeScope,
  egressRules,
  sha256File,
  sha256Json,
} from '../../../scripts/lib/film.mjs';
import { recordIntent } from '../../../scripts/lib/intent.mjs';
import { exportShots } from '../../../../film-board/scripts/lib/segments.mjs';
import { boardContentDigest } from '../../../../film-roll/scripts/roll.mjs';
import { createTestSigningEnv } from '../approvals/signing-helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const STRUCTURE_PATH = join(HERE, 'structure.json');

export function loadStructure() {
  return JSON.parse(readFileSync(STRUCTURE_PATH, 'utf8'));
}

// Pure-Node CRC32 + zlib PNG generator: fast and valid for both PNG header readers and ffmpeg decode.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

// Cache compressed RGB IDAT for 16x16 solid color to make writing 200+ PNGs instantaneous.
const BASE_IDAT_CACHE = new Map();
function getSolidIdat(width, height, r, g, b) {
  const key = `${width}x${height}:${r},${g},${b}`;
  let cached = BASE_IDAT_CACHE.get(key);
  if (!cached) {
    const stride = width * 3 + 1;
    const raw = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y += 1) {
      const row = y * stride;
      raw[row] = 0;
      for (let x = 0; x < width; x += 1) {
        raw[row + 1 + x * 3] = r;
        raw[row + 2 + x * 3] = g;
        raw[row + 3 + x * 3] = b;
      }
    }
    cached = pngChunk('IDAT', deflateSync(raw));
    BASE_IDAT_CACHE.set(key, cached);
  }
  return cached;
}

export function makeValidPng(width, height, tag = '', rgb = [48, 84, 128]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const txt = tag ? pngChunk('tEXt', Buffer.from(`Tag\0${tag}`, 'utf8')) : Buffer.alloc(0);
  const idat = getSolidIdat(width, height, rgb[0], rgb[1], rgb[2]);
  const iend = pngChunk('IEND', Buffer.alloc(0));
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), txt, idat, iend]);
}

// Pure-Node minimal PCM WAV (16-bit mono, 8000 Hz, short deterministic payload).
export function makeValidWav(tag = '', sampleCount = 80) {
  const dataBytes = sampleCount * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(8000, 24); // sample rate
  buf.writeUInt32LE(16000, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  const seed = createHash('sha256').update(String(tag)).digest();
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = ((seed[i % seed.length] - 128) * 16) | 0;
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

// Synthetic MP4/MOV fallback container bytes (with valid ftyp header).
export function makeSyntheticVideoBytes(tag = '') {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom', 'latin1'),
    Buffer.from([0x00, 0x00, 0x02, 0x00]),
    Buffer.from('isommp42', 'latin1'),
    Buffer.from(`synthetic-video:${tag}\n`, 'utf8'),
  ]);
}

function writeFileSafe(absPath, content) {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
  return absPath;
}

function writeJsonSafe(absPath, value) {
  return writeFileSafe(absPath, `${JSON.stringify(value, null, 2)}\n`);
}

function shotId(ordinal) {
  return `S${String(ordinal).padStart(2, '0')}`;
}

function sceneId(sceneNo) {
  return `SC${String(sceneNo).padStart(2, '0')}`;
}

function charId(ordinal) {
  return `CH${String(ordinal).padStart(2, '0')}`;
}

function speakerLabel(voiceClass) {
  return `声线${String(voiceClass).padStart(2, '0')}`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function synthHex(label) {
  return createHash('sha256').update(`syn-legacy-v8:${label}`).digest('hex');
}

function buildShotRows(structure) {
  const cols = structure.shotColumns;
  return structure.shots.map((row) => {
    const obj = {};
    for (let i = 0; i < cols.length; i += 1) obj[cols[i]] = row[i];
    return obj;
  });
}

function buildPreviewSegments(structure) {
  const cols = structure.previewSegmentColumns;
  return structure.previewSegments.map((row) => {
    const obj = {};
    for (let i = 0; i < cols.length; i += 1) obj[cols[i]] = row[i];
    return obj;
  });
}

function buildProductionSegments(structure) {
  const cols = structure.productionSegmentColumns;
  return structure.productionSegments.map((row) => {
    const obj = {};
    for (let i = 0; i < cols.length; i += 1) obj[cols[i]] = row[i];
    return obj;
  });
}

function buildDialogueCues(structure) {
  const cols = structure.dialogueColumns;
  return structure.dialogueCues.map((row) => {
    const obj = {};
    for (let i = 0; i < cols.length; i += 1) obj[cols[i]] = row[i];
    return obj;
  });
}

// Compute deterministic character lists for root shots.json and board v8 direction,
// respecting oldRoleCount, roleCount, shotRoleRenames (28, 29, 31), and shotsWithAddedRoles (27, 30).
function buildShotCharacterLists(row, boundaries) {
  const ord = row.ordinal;
  const renameSet = new Set(boundaries.shotRoleRenames);
  const oldPool = ['角色01', '角色02', '角色03', '角色04', '角色05', '角色06', '角色07'];
  const newPool = ['角色01', '角色02', '角色03', '角色04', '角色05-修订', '角色06', '角色07'];

  const pickFrom = (pool, count, forceUpdated) => {
    if (count === 0) return [];
    const list = [];
    if (forceUpdated) {
      list.push(pool[4]); // ordinal 5 (index 4)
    }
    for (let i = 0; list.length < count && i < pool.length; i += 1) {
      const candidate = pool[(ord + i) % pool.length];
      if (!list.includes(candidate)) list.push(candidate);
    }
    return list;
  };

  if (renameSet.has(ord)) {
    const oldList = pickFrom(oldPool, row.oldRoleCount, true);
    const newList = oldList.map((name) => (name === '角色05' ? '角色05-修订' : name));
    return { oldChars: oldList, newChars: newList };
  }

  const oldList = pickFrom(oldPool, row.oldRoleCount, false);
  const newList = [...oldList];
  for (let i = 0; newList.length < row.roleCount && i < newPool.length; i += 1) {
    const candidate = newPool[(ord + i + 2) % newPool.length];
    if (!newList.includes(candidate)) newList.push(candidate);
  }
  return { oldChars: oldList, newChars: newList };
}

function buildBatchFixtureMap(st) {
  const out = {
    'api user': { login: st.login },
    [`api repos/${st.repo}/pulls?state=open&per_page=100&page=1`]: st.pulls || [],
    [`api repos/${st.repo}/issues?state=open&per_page=100&page=1`]: st.issues.filter((i) => i.state === 'open'),
  };
  for (const issue of st.issues) {
    out[`api repos/${st.repo}/issues/${issue.number}`] = { ...issue };
    const linked = st.subIssues
      .filter((l) => l.parent === issue.number)
      .map((l) => st.issues.find((it) => it.id === l.sub_issue_id))
      .filter(Boolean)
      .map((it) => ({ ...it }));
    out[`api repos/${st.repo}/issues/${issue.number}/sub_issues?per_page=100`] = linked;
    out[`api repos/${st.repo}/issues/${issue.number}/comments?per_page=100&page=1`] =
      Array.isArray(st.comments?.[String(issue.number)]) ? st.comments[String(issue.number)] : [];
  }
  return out;
}

function buildFakeGhShim(fakeBinDir, ghStatePath, ghCallsPath, ghBatchFixturePath, repo) {
  mkdirSync(fakeBinDir, { recursive: true });
  const initialState = {
    repo,
    login: 'syn-owner',
    nextNumber: 100,
    issues: [],
    subIssues: [],
    comments: {},
    pulls: [],
  };
  writeJsonSafe(ghStatePath, initialState);
  writeJsonSafe(ghBatchFixturePath, buildBatchFixtureMap(initialState));
  writeFileSafe(ghCallsPath, '');

  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const statePath = process.env.SYN_FAKE_GH_STATE;
const callsPath = process.env.SYN_FAKE_GH_CALLS;
const batchFixturePath = process.env.SYN_FAKE_GH_BATCH_FIXTURE;
const args = process.argv.slice(2);

function loadState() {
  return JSON.parse(readFileSync(statePath, 'utf8'));
}
function saveState(st) {
  writeFileSync(statePath, JSON.stringify(st, null, 2) + '\\n', 'utf8');
  if (batchFixturePath) {
    const out = {
      'api user': { login: st.login },
      ['api repos/' + st.repo + '/pulls?state=open&per_page=100&page=1']: st.pulls || [],
      ['api repos/' + st.repo + '/issues?state=open&per_page=100&page=1']: st.issues.filter((i) => i.state === 'open'),
    };
    for (const issue of st.issues) {
      out['api repos/' + st.repo + '/issues/' + issue.number] = { ...issue };
      const linked = st.subIssues
        .filter((l) => l.parent === issue.number)
        .map((l) => st.issues.find((it) => it.id === l.sub_issue_id))
        .filter(Boolean)
        .map((it) => ({ ...it }));
      out['api repos/' + st.repo + '/issues/' + issue.number + '/sub_issues?per_page=100'] = linked;
      out['api repos/' + st.repo + '/issues/' + issue.number + '/comments?per_page=100&page=1'] =
        Array.isArray(st.comments?.[String(issue.number)]) ? st.comments[String(issue.number)] : [];
    }
    writeFileSync(batchFixturePath, JSON.stringify(out, null, 2) + '\\n', 'utf8');
  }
}
function logCall(entry) {
  appendFileSync(callsPath, JSON.stringify({ ts: new Date().toISOString(), remote: false, ...entry }) + '\\n', 'utf8');
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

if (args[0] !== 'api') {
  logCall({ args, method: 'UNSUPPORTED', path: null, ok: false });
  process.stderr.write('fake-gh only supports "gh api" calls, got: ' + args.join(' ') + '\\n');
  process.exit(1);
}

let method = 'GET';
let paginate = false;
let slurp = false;
let hasInput = false;
let apiPath = null;
const fields = {};

for (let i = 1; i < args.length; i += 1) {
  const a = args[i];
  if (a === '-X' || a === '--method') {
    method = String(args[++i] || 'GET').toUpperCase();
  } else if (a === '--paginate') {
    paginate = true;
  } else if (a === '--slurp') {
    slurp = true;
  } else if (a === '--input') {
    hasInput = true;
    i += 1;
  } else if (a === '-f' || a === '-F' || a === '--raw-field' || a === '--field') {
    const kv = String(args[++i] || '');
    const eq = kv.indexOf('=');
    if (eq > 0) fields[kv.slice(0, eq)] = kv.slice(eq + 1);
  } else if (!a.startsWith('-') && !apiPath) {
    apiPath = a;
  }
}

let body = null;
if (hasInput) {
  const raw = readStdin().trim();
  if (raw) body = JSON.parse(raw);
} else if (Object.keys(fields).length > 0) {
  body = fields;
}
if (body && method === 'GET') method = 'POST';

const st = loadState();
const cleanPath = String(apiPath || '').split('?')[0];

function respond(value) {
  logCall({ args, method, path: apiPath, ok: true });
  process.stdout.write(JSON.stringify(value) + '\\n');
  process.exit(0);
}

if (cleanPath === 'user' && method === 'GET') {
  respond({ login: st.login });
}

if (cleanPath === 'repos/' + st.repo && method === 'GET') {
  respond({ private: true, full_name: st.repo });
}

if (cleanPath === 'repos/' + st.repo + '/issues' && method === 'GET') {
  const list = st.issues.map((item) => ({ ...item }));
  respond(slurp ? [list] : list);
}

if (cleanPath === 'repos/' + st.repo + '/issues' && method === 'POST') {
  const number = st.nextNumber++;
  const issue = {
    id: number * 1000,
    number,
    title: body?.title || '',
    body: body?.body || '',
    state: 'open',
    labels: Array.isArray(body?.labels) ? body.labels.map((name) => (typeof name === 'string' ? { name } : name)) : [],
    user: { login: st.login },
    repository_url: 'https://api.github.com/repos/' + st.repo,
    html_url: 'https://github.com/' + st.repo + '/issues/' + number,
  };
  st.issues.push(issue);
  saveState(st);
  respond(issue);
}

const singleIssueMatch = new RegExp('^repos/' + st.repo.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '/issues/(\\\\d+)$').exec(cleanPath);
if (singleIssueMatch) {
  const num = Number(singleIssueMatch[1]);
  const issue = st.issues.find((item) => item.number === num);
  if (!issue) {
    logCall({ args, method, path: apiPath, ok: false, error: 'NOT_FOUND' });
    process.stderr.write('Issue not found: ' + num + '\\n');
    process.exit(1);
  }
  if (method === 'GET') {
    respond({ ...issue });
  }
  if (method === 'PATCH') {
    if (body?.title !== undefined) issue.title = body.title;
    if (body?.body !== undefined) issue.body = body.body;
    if (body?.state !== undefined) issue.state = body.state;
    saveState(st);
    respond({ ...issue });
  }
}

const subIssuesMatch = new RegExp('^repos/' + st.repo.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '/issues/(\\\\d+)/sub_issues$').exec(cleanPath);
if (subIssuesMatch) {
  const parentNum = Number(subIssuesMatch[1]);
  if (method === 'GET') {
    const linkedIds = st.subIssues.filter((l) => l.parent === parentNum).map((l) => l.sub_issue_id);
    const list = linkedIds
      .map((id) => st.issues.find((item) => item.id === id))
      .filter(Boolean)
      .map((item) => ({ ...item }));
    respond(slurp ? [list] : list);
  }
  if (method === 'POST') {
    const subId = Number(body?.sub_issue_id);
    if (!st.subIssues.some((l) => l.parent === parentNum && l.sub_issue_id === subId)) {
      st.subIssues.push({ parent: parentNum, sub_issue_id: subId });
      saveState(st);
    }
    respond({ ok: true, parent: parentNum, sub_issue_id: subId });
  }
}

const commentsMatch = new RegExp('^repos/' + st.repo.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '/issues/(\\\\d+)/comments$').exec(cleanPath);
if (commentsMatch) {
  const num = String(commentsMatch[1]);
  if (method === 'GET') {
    const list = Array.isArray(st.comments[num]) ? st.comments[num] : [];
    respond(slurp ? [list] : list);
  }
  if (method === 'POST') {
    const list = Array.isArray(st.comments[num]) ? st.comments[num] : [];
    const comment = {
      id: 90000 + list.length + 1,
      body: body?.body || '',
      user: { login: st.login },
      created_at: new Date().toISOString(),
    };
    list.push(comment);
    st.comments[num] = list;
    saveState(st);
    respond(comment);
  }
}

if (cleanPath === 'repos/' + st.repo + '/pulls' && method === 'GET') {
  respond(slurp ? [st.pulls] : st.pulls);
}

logCall({ args, method, path: apiPath, ok: false, error: 'UNHANDLED_ROUTE' });
process.stderr.write('fake-gh unhandled route: ' + method + ' ' + apiPath + '\\n');
process.exit(1);
`;

  const ghPath = join(fakeBinDir, 'gh');
  writeFileSafe(ghPath, script);
  chmodSync(ghPath, 0o755);

  return {
    binDir: fakeBinDir,
    ghPath,
    statePath: ghStatePath,
    callsPath: ghCallsPath,
    batchFixturePath: ghBatchFixturePath,
    readState() {
      return JSON.parse(readFileSync(ghStatePath, 'utf8'));
    },
    syncBatchFixture() {
      const st = this.readState();
      writeJsonSafe(ghBatchFixturePath, buildBatchFixtureMap(st));
      return ghBatchFixturePath;
    },
    readCalls() {
      if (!existsSync(ghCallsPath)) return [];
      const raw = readFileSync(ghCallsPath, 'utf8').trim();
      if (!raw) return [];
      return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    realNetworkCalls() {
      return this.readCalls().filter((c) => c.remote === true).length;
    },
  };
}

function signSyntheticApproval({
  filmDir,
  approvalsDir,
  codename,
  gate,
  version,
  requestPayload,
  approvalPayload,
  privateKeyObj,
  keyFingerprint,
}) {
  const reqRel = `approvals/requests/${gate}-v${version}.request.json`;
  const reqAbs = join(filmDir, reqRel);
  writeJsonSafe(reqAbs, requestPayload);
  const reqSha = sha256File(reqAbs);

  const fullPayload = {
    ...approvalPayload,
    gate,
    version,
    film_codename: codename,
    request_file: reqRel,
    request_sha256: reqSha,
  };
  const payloadSha = sha256Json(fullPayload);
  const sigBuf = cryptoSign(null, signingInput(fullPayload), privateKeyObj);
  const doc = {
    schema: 1,
    payload: fullPayload,
    payload_sha256: payloadSha,
    signature: {
      algorithm: 'ed25519',
      key_fingerprint: keyFingerprint,
      value: sigBuf.toString('base64'),
    },
  };
  const serialized = serializeApprovalDoc(doc);
  const filename = `${gate}-v${version}.json`;
  const filmApprovalPath = join(filmDir, 'approvals', filename);
  const replicaApprovalPath = join(approvalsDir, codename, filename);
  writeFileSafe(filmApprovalPath, serialized);
  writeFileSafe(replicaApprovalPath, serialized);
  return {
    gate,
    version,
    filename,
    filmApprovalPath,
    replicaApprovalPath,
    requestPath: reqAbs,
    payload: fullPayload,
  };
}

function buildOrdersJsonl(structure, filmDir, shotRows) {
  const rows = [];
  const modeAShots = shotRows.filter((r) => r.mode === 'A').map((r) => shotId(r.ordinal));
  const modeCShots = shotRows.filter((r) => r.mode === 'C'); // S18 (240f), S35 (114f), S43 (240f)
  const baseTs = Date.parse('2026-12-20T08:00:00.000Z');
  let seq = 0;
  const isoAt = (offsetSec) => new Date(baseTs + offsetSec * 1000).toISOString();

  // Helper to materialize a synthetic file and return { path, sha256 }
  const makeAsset = (relPath, kind, tag) => {
    const abs = join(filmDir, relPath);
    if (!existsSync(abs)) {
      if (kind === 'png') {
        writeFileSafe(abs, makeValidPng(16, 16, tag));
      } else if (kind === 'video') {
        writeFileSafe(abs, makeSyntheticVideoBytes(tag));
      } else {
        writeFileSafe(abs, `synthetic:${tag}\n`);
      }
    }
    return { path: relPath, sha256: sha256File(abs) };
  };

  // Track order IDs so collect/trim/fail reference real order records.
  const keyframeOrderIds = [];
  const polishOrderIds = [];
  const videoOrderMeta = [];

  // 1. 71 keyframe orders (1 with input_sha: null, 70 standard) -> all 71 without segment
  for (let i = 0; i < 71; i += 1) {
    const sId = modeAShots[i % modeAShots.length];
    const oid = `syn-ord-kf-${String(i + 1).padStart(3, '0')}`;
    const inSha = i === 70 ? null : synthHex(`kf-in-${i}`);
    rows.push({
      capability: 'image.keyframe',
      created_at: isoAt(seq++ * 10),
      dedupe_key: `dk-${oid}`,
      duration_sec: null,
      expect_min: 2,
      input_sha: inSha,
      maker_model: 'syn-image-v1',
      order_id: oid,
      owner: 'syn-maker',
      ref_shas: [synthHex(`kf-ref-${i}`)],
      route_declared: 'mivo.image',
      service: 'mivo',
      shot: sId,
      step: 'keyframe',
      supersedes: null,
      type: 'order',
      version: 1,
      video_model: null,
    });
    keyframeOrderIds.push({ oid, sId, inSha });
  }

  // 2. 71 polish orders (1 with supersedes string, 70 standard) -> all 71 without segment
  for (let i = 0; i < 71; i += 1) {
    const sId = modeAShots[i % modeAShots.length];
    const oid = `syn-ord-pl-${String(i + 1).padStart(3, '0')}`;
    const inSha = synthHex(`pl-in-${i}`);
    rows.push({
      capability: 'image.polish',
      created_at: isoAt(seq++ * 10),
      dedupe_key: `dk-${oid}`,
      duration_sec: null,
      expect_min: 2,
      input_sha: inSha,
      maker_model: 'syn-image-v1',
      order_id: oid,
      owner: 'syn-maker',
      ref_shas: [synthHex(`pl-ref-${i}`)],
      route_declared: 'mivo.image',
      service: 'mivo',
      shot: sId,
      step: 'polish',
      supersedes: i === 70 ? 'syn-ord-pl-070' : null,
      type: 'order',
      version: 1,
      video_model: null,
    });
    polishOrderIds.push({ oid, sId, inSha });
  }

  // 3. 68 video orders (41 legacy without phase/segment + 27 draft with phase="draft", resolution="480p", segment === shot)
  // Zero video orders on mode-C shots (strictly mode-A shots only).
  for (let i = 0; i < 68; i += 1) {
    const sId = modeAShots[i % modeAShots.length];
    const oid = `syn-ord-vid-${String(i + 1).padStart(3, '0')}`;
    const inSha = synthHex(`vid-in-${i}`);
    const isDraftSegmented = i >= 41; // 27 rows: indices 41..67
    const rec = {
      capability: 'video.generate',
      created_at: isoAt(seq++ * 10),
      dedupe_key: `dk-${oid}`,
      duration_sec: 5,
      expect_min: 5,
      input_sha: inSha,
      maker_model: 'minimax-h3',
      order_id: oid,
      owner: 'syn-maker',
      ...(isDraftSegmented ? { phase: 'draft' } : {}),
      ref_shas: [synthHex(`vid-ref-${i}`)],
      ...(isDraftSegmented ? { resolution: '480p' } : {}),
      route_declared: 'mivo.video',
      ...(isDraftSegmented ? { segment: sId } : {}),
      service: 'mivo',
      shot: sId,
      step: 'video',
      supersedes: null,
      type: 'order',
      version: 1,
      video_model: 'minimax-h3',
    };
    rows.push(rec);
    videoOrderMeta.push({ oid, sId, inSha, isDraftSegmented, idx: i });
  }

  // 4. 209 collect rows matching exact step counts (keyframe: 71, polish: 70, video: 68)
  //    and exact 8 recordType shapes:
  //    - non-video (141 rows = 71 kf + 70 pl):
  //      114 basic (12 keys), 18 with platform_order_id (13 keys), 8 with route_actual: null (12 keys), 1 with input_sha: null + platform_order_id (13 keys) -> 114+18+8+1 = 141
  //    - video (68 rows, all with actual_duration_sec/actual_files/actual_frames):
  //      40 basic (15 keys), 10 with platform_order_id (16 keys), 10 with platform_order_id + route_actual: null (16 keys), 8 with route_actual: null (15 keys) -> 40+10+10+8 = 68
  const nonVideoCollects = [
    ...keyframeOrderIds.map((m, idx) => ({ ...m, step: 'keyframe', idx })),
    ...polishOrderIds.slice(0, 70).map((m, idx) => ({ ...m, step: 'polish', idx: 71 + idx })),
  ];
  for (let i = 0; i < nonVideoCollects.length; i += 1) {
    const m = nonVideoCollects[i];
    const rel = `shots/${m.sId}/v1/${m.oid}.png`;
    const fileEntry = { path: rel, sha256: synthHex(`col-nv-${i}`) };
    const isNullInput = i === 140;
    const hasPlatformId = (i >= 114 && i < 132) || isNullInput;
    const nullRoute = i >= 132 && i < 140;
    rows.push({
      collected_at: isoAt(seq++ * 10),
      credits: '1',
      files: [fileEntry],
      input_sha: isNullInput ? null : (m.inSha ?? synthHex(`col-in-${i}`)),
      order_id: m.oid,
      ...(hasPlatformId ? { platform_order_id: `syn-plat-nv-${pad2(i + 1)}` } : {}),
      route_actual: nullRoute ? null : 'mivo.image',
      route_declared: 'mivo.image',
      shot: m.sId,
      source: 'collect',
      step: m.step,
      type: 'collect',
      version: 1,
    });
  }

  const videoCollectFiles = [];
  for (let i = 0; i < videoOrderMeta.length; i += 1) {
    const m = videoOrderMeta[i];
    const rel = `shots/${m.sId}/v1/${m.oid}.mp4`;
    const asset = makeAsset(rel, 'video', m.oid);
    const hasPlatformId = i >= 40 && i < 60;
    const nullRoute = i >= 50;
    rows.push({
      actual_duration_sec: 5.0417,
      actual_files: [asset],
      actual_frames: 121,
      collected_at: isoAt(seq++ * 10),
      credits: '5',
      files: [asset],
      input_sha: m.inSha,
      order_id: m.oid,
      ...(hasPlatformId ? { platform_order_id: `syn-plat-vid-${String(i + 1).padStart(3, '0')}` } : {}),
      route_actual: nullRoute ? null : 'mivo.video',
      route_declared: 'mivo.video',
      shot: m.sId,
      source: 'collect',
      step: 'video',
      type: 'collect',
      version: 1,
    });
    videoCollectFiles.push({ ...m, asset });
  }

  // 5. 4 fail rows (step: "polish")
  for (let i = 0; i < 4; i += 1) {
    const m = polishOrderIds[i];
    rows.push({
      failed_at: isoAt(seq++ * 10),
      order_id: m.oid,
      reason: `synthetic-fail-${i + 1}`,
      shot: m.sId,
      step: 'polish',
      type: 'fail',
      version: 1,
    });
  }

  // 6. 24 import rows (polish: 18, post_black: 1, video: 5)
  const importSteps = [
    ...Array(18).fill('polish'),
    'post_black',
    ...Array(5).fill('video'),
  ];
  for (let i = 0; i < importSteps.length; i += 1) {
    const step = importSteps[i];
    const sId = modeAShots[i % modeAShots.length];
    const ext = step === 'polish' ? 'png' : 'mp4';
    const rel = `shots/${sId}/v1/import-${pad2(i + 1)}.${ext}`;
    rows.push({
      credits: 0,
      files: [{ path: rel, sha256: synthHex(`imp-${i}`) }],
      import_source: 'legacy-archive',
      imported_at: isoAt(seq++ * 10),
      note: `synthetic-import-${pad2(i + 1)}`,
      shot: sId,
      source: 'import',
      step,
      type: 'import',
      version: 1,
    });
  }

  // 7. 8 render rows (4 render_preview with frames arrays of sizes [3,5,7,8], 4 full render with frames: null)
  //    Mode C shots: S18 (240 frames), S35 (114 frames), S43 (240 frames); S43 gets 1 earlier + 1 latest full render -> 4 full renders total.
  const previewFrameLists = [
    [0, 60, 120],
    [0, 30, 60, 90, 113],
    [0, 30, 60, 90, 120, 150, 180],
    [0, 30, 60, 90, 120, 150, 180, 239],
  ];
  const renderPlan = [
    { shotRow: modeCShots[0], version: 1, frameCount: 240, preview: true, frames: previewFrameLists[0] },
    { shotRow: modeCShots[0], version: 1, frameCount: 240, preview: false, frames: null },
    { shotRow: modeCShots[1], version: 1, frameCount: 114, preview: true, frames: previewFrameLists[1] },
    { shotRow: modeCShots[1], version: 1, frameCount: 114, preview: false, frames: null },
    { shotRow: modeCShots[2], version: 1, frameCount: 240, preview: true, frames: previewFrameLists[2] },
    { shotRow: modeCShots[2], version: 1, frameCount: 240, preview: false, frames: null },
    { shotRow: modeCShots[2], version: 1, frameCount: 240, preview: true, frames: previewFrameLists[3] },
    { shotRow: modeCShots[2], version: 1, frameCount: 240, preview: false, frames: null },
  ];
  for (let i = 0; i < renderPlan.length; i += 1) {
    const rp = renderPlan[i];
    const sId = shotId(rp.shotRow.ordinal);
    let files;
    if (rp.preview) {
      files = rp.frames.map((f) => {
        const rel = `shots/${sId}/v${rp.version}/preview-f${f}.png`;
        return makeAsset(rel, 'png', `render-prev-${sId}-${f}`);
      });
    } else {
      const rel = `shots/${sId}/v${rp.version}/${sId}-render.mov`;
      files = [makeAsset(rel, 'video', `render-full-${sId}-${i}`)];
    }
    rows.push({
      chrome_version: '132.0.0.0',
      credits: 0,
      files,
      fps: 24,
      frame_count: rp.frameCount,
      frames: rp.frames,
      height: 1768,
      preview: rp.preview,
      rendered_at: isoAt(seq++ * 10),
      scene_sha256: synthHex(`scene-src-${sId}-v${rp.version}`),
      shot: sId,
      source: 'render',
      step: rp.preview ? 'render_preview' : 'render',
      three_version: '0.170.0',
      type: 'render',
      version: rp.version,
      width: 3840,
    });
  }

  // 8. 69 trim rows (11 keys each, trim object has 9 keys)
  for (let i = 0; i < 69; i += 1) {
    const vc = videoCollectFiles[i % videoCollectFiles.length];
    const rel = `shots/${vc.sId}/v1/${vc.oid}-trim-${pad2(i + 1)}.mp4`;
    const trimAsset = makeAsset(rel, 'video', `trim-${i + 1}`);
    rows.push({
      credits: 0,
      files: [trimAsset],
      input_sha: vc.asset.sha256,
      order_id: vc.oid,
      shot: vc.sId,
      source: 'trim',
      step: 'trim',
      trim: {
        contract_frames: 120,
        end_frame: 119,
        fps: 24,
        frames: 120,
        from_order: vc.oid,
        source_file: vc.asset.path,
        source_frames: 121,
        source_sha256: vc.asset.sha256,
        start_frame: 0,
      },
      trimmed_at: isoAt(seq++ * 10),
      type: 'trim',
      version: 1,
    });
  }

  return rows;
}

function buildAssetsManifest(structure, codename) {
  const total = structure.counts.assetsTotal; // 1132
  const inFilm = structure.counts.assetsForFilmUnderFilms; // 477
  const distinctNames = structure.counts.assetsDistinctNames; // 295
  const distinctDigests = structure.counts.assetsDistinctDigests; // 1081
  const [minSize, maxSize] = structure.counts.assetsByteSizeRange; // [0, 759974156]

  const items = [];
  for (let i = 0; i < total; i += 1) {
    const nameIdx = i < distinctNames ? i : i % distinctNames;
    const name = `syn-asset-${String(nameIdx + 1).padStart(3, '0')}.bin`;
    const path = i < inFilm
      ? `films/${codename}/assets/g${pad2(Math.floor(i / 25) + 1)}/item-${String(i + 1).padStart(4, '0')}-${name}`
      : `films/syn-other-${pad2((i % 3) + 1)}/assets/item-${String(i + 1).padStart(4, '0')}-${name}`;
    const digestIdx = i < distinctDigests ? i : i - distinctDigests;
    const sha256 = synthHex(`asset-digest-${digestIdx}`);
    const size = i === 0 ? minSize : i === total - 1 ? maxSize : ((i * 65521) % (maxSize - 1)) + 1;
    items.push({ name, path, sha256, size });
  }
  return items;
}

function buildCastGroup(filmDir, { dirName, kind, count, prefix }) {
  const groupDir = join(filmDir, 'cast', dirName);
  mkdirSync(groupDir, { recursive: true });
  const previewPath = join(groupDir, 'preview.png');
  writeFileSafe(previewPath, makeValidPng(32, 32, `cast-preview-${dirName}`));
  const previewSha = sha256File(previewPath);

  const labels = [];
  const images = [];
  const candidates = [];
  const picks = [];
  for (let i = 1; i <= count; i += 1) {
    const file = `${prefix}-${pad2(i)}.png`;
    const abs = join(groupDir, file);
    writeFileSafe(abs, makeValidPng(16, 16, `cast-${dirName}-${i}`, [30 + (i * 7) % 180, 60, 110]));
    const sha = sha256File(abs);
    const label = `${kind}参考-${pad2(i)}`;
    labels.push(label);
    const entry = {
      derivedFrom: `syn-source-${dirName}-${pad2(i)}`,
      file,
      label,
      model: null,
      prompt: null,
      sha,
      sourceComplete: false,
    };
    images.push(entry);
    candidates.push({ ...entry });
    picks.push(i);
  }

  // Exact 15 keys matching cast manifest schema
  const manifest = {
    acceptance: { reply: '通过', sha: previewSha },
    candidates,
    choice: { picks, reply: '确认选图' },
    confirmation: { reply: '确认定稿', sha: previewSha },
    count,
    date: '2026-12-26',
    expected: Array.from({ length: 10 }, (_, idx) => `标准视角-${pad2(idx + 1)}`),
    final: 'preview.png',
    images,
    kind,
    labels,
    lock: images[0].sha,
    phase: '已定稿',
    preview: { file: 'preview.png', sha: previewSha },
    previous: 'v0',
  };
  const manifestPath = join(groupDir, 'manifest.json');
  writeJsonSafe(manifestPath, manifest);
  return {
    dir: groupDir,
    manifestPath,
    manifestSha: sha256File(manifestPath),
    manifest,
    images,
  };
}

export function buildLegacyV8Fixture(tmpDir, options = {}) {
  const root = resolve(tmpDir);
  mkdirSync(root, { recursive: true });

  const structure = loadStructure();
  const specs = structure.specs;
  const counts = structure.counts;
  const boundaries = structure.boundaries;
  const codename = options.codename || 'syn-legacy-v8';
  const repo = options.repo || 'syn-org/syn-films';
  const owner = options.owner || 'syn-owner';

  const filmDir = join(root, 'film');
  const stateDir = join(root, 'state');
  const fakeHome = join(root, 'home');
  const videoLibraryDir = join(root, 'video-library');
  const privateRepoDir = join(root, 'private-repo');
  const fakeBinDir = join(root, 'fake-bin');
  mkdirSync(filmDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(videoLibraryDir, { recursive: true });
  mkdirSync(join(privateRepoDir, 'films', codename), { recursive: true });

  // Isolated signing sandbox + test Ed25519 key pair (NEVER real key).
  const signing = createTestSigningEnv(root, process.env);

  // Enhance local-values.json with video_library, roll_private_source, video.owner & device_ids
  // while keeping test approvals dir & key name.
  const rollSourcePath = join(root, 'roll-source.json');
  const localValues = JSON.parse(readFileSync(signing.localValuesPath, 'utf8'));
  localValues.paths.video_library = videoLibraryDir;
  localValues.paths.roll_private_source = rollSourcePath;
  localValues.video = { owner };
  localValues.device_ids = { 'm4-pro': 'syn-dev-01' };
  writeJsonSafe(signing.localValuesPath, localValues);

  // Fake gh CLI shim + state + log + batch.mjs --gh-fixture mirror.
  const ghStatePath = join(root, 'gh-state.json');
  const ghCallsPath = join(root, 'gh-calls.jsonl');
  const ghBatchFixturePath = join(root, 'gh-batch-fixture.json');
  const fakeGh = buildFakeGhShim(fakeBinDir, ghStatePath, ghCallsPath, ghBatchFixturePath, repo);

  const shotRows = buildShotRows(structure);
  const previewSegRows = buildPreviewSegments(structure);
  const prodSegRows = buildProductionSegments(structure);
  const dialogueRows = buildDialogueCues(structure);

  // 1. Style images, samples, bible approved_refs (real synthetic files)
  writeFileSafe(join(filmDir, 'refs', 'style-anchor.png'), makeValidPng(32, 16, 'style-anchor'));
  writeFileSafe(join(filmDir, 'refs', 'style-overload.png'), makeValidPng(32, 16, 'style-overload'));
  const samplePaths = ['refs/sample-01.png', 'refs/sample-02.png', 'refs/sample-03.png'];
  for (const rel of samplePaths) {
    writeFileSafe(join(filmDir, rel), makeValidPng(32, 16, rel));
  }
  const approvedRefs = [];
  for (let i = 1; i <= counts.bibleApprovedRefs; i += 1) {
    const rel = `refs/approved/ref-${pad2(i)}.png`;
    const abs = writeFileSafe(join(filmDir, rel), makeValidPng(16, 16, `approved-ref-${i}`));
    approvedRefs.push({ path: rel, role: `role-ref-${pad2(i)}`, sha256: sha256File(abs) });
  }

  // 2. Characters (7 items, each 3 keys: id, name, design)
  const characters = Array.from({ length: counts.rootCharacters }, (_, idx) => {
    const ord = idx + 1;
    return {
      design: `合成角色${pad2(ord)}-原始外观设定`,
      id: charId(ord),
      name: `角色${pad2(ord)}`,
    };
  });

  // 3. Egress allowlist (23 rules: 18 single-service + 5 dual-service)
  const egressAllowlist = [
    { pattern: 'shots/*/v*/*.png', requires_gate: 'egress', services: ['mivo', 'qc-vision'] },
    { pattern: 'shots/*/v*/*.mp4', requires_gate: 'egress', services: ['mivo', 'qc-vision'] },
    { pattern: 'refs/approved/*.png', requires_gate: 'egress', services: ['mivo', 'qc-vision'] },
    { pattern: 'cast/character/*.png', requires_gate: 'egress', services: ['mivo', 'qc-vision'] },
    { pattern: 'review/egress-shared/*.png', requires_gate: 'egress', services: ['mivo', 'qc-vision'] },
    ...Array.from({ length: 18 }, (_, i) => ({
      pattern: `refs/egress-group-${pad2(i + 1)}/*.png`,
      requires_gate: 'egress',
      services: ['mivo'],
    })),
  ];

  // 4. film.json (exact 19 keys)
  const filmDoc = {
    aspect: specs.aspect,
    budget: {
      mivo: {
        images: 220,
        video_sec: 1200,
        videos: 180,
      },
    },
    characters,
    codename,
    director_session: 'syn-dev-01::sess-director-01',
    duration_sec: specs.storyBoundarySec,
    egress_allowlist: egressAllowlist,
    fps: specs.fps,
    native_timing: {
      audio_start_us: specs.originalAudioStartUs,
      duration_us: specs.originalDurationUs,
      tail_display_sec: specs.lastStoryFrameSeconds,
      timeline: `${specs.timeBaseDenominator}Hz`,
    },
    required_chain: [],
    resolution: specs.resolution,
    samples: samplePaths,
    schema: 1,
    series: 'synthetic-series',
    status: 'active',
    style: {
      anchor_image: 'refs/style-anchor.png',
      iron_rules: ['保持合成画风笔触一致', '保持合成色板稳定'],
      negative_prompt: 'low-res, watermark, photo-realistic',
      overload_image: 'refs/style-overload.png',
      prompt_en: 'synthetic painterly storyboard style',
      prompt_zh: '合成绘画分镜风格',
    },
    title: '合成迁入旧片',
    total_frames: specs.sourceFrames,
    video: {
      approved_model: 'minimax-h3',
      audio_input: false,
      capability: 'video',
      default_model: 'minimax-h3',
      fallback_models: [],
      plugin: 'mivo',
      policy: {
        direct_1080p: false,
        draft_only: true,
        independent_reviewers: 2,
        max_drafts_per_shot: 3,
        protocol: 'draft-then-upgrade',
        upgrade_only_by_approved_draft_message_id: true,
      },
      resolution: '1080p',
    },
  };
  const filmJsonPath = writeJsonSafe(join(filmDir, 'film.json'), filmDoc);

  // 5. bible.json (exact 8 keys)
  const bibleDoc = {
    approved_refs: approvedRefs,
    characters: structuredClone(characters),
    never: ['禁止照片质感、公众人物肖像、真人照片、额外伙伴、外部水印。'],
    reference_limit: 6,
    rules: ['保持角色外观连续性', '保持场景光影一致性'],
    schema: 1,
    series: 'synthetic-series',
    source_policy: 'synthetic-approved-refs-only',
  };
  writeJsonSafe(join(filmDir, 'bible.json'), bibleDoc);

  // 6. Build root shots.json (43 shots: 40 mode A with 29 keys, 3 mode C with 30 keys; no segment, no beats)
  //    AND build board/v8/ data simultaneously so differences align exactly with structure.json.
  const ruleSets = Object.fromEntries(
    Object.entries(boundaries.ruleChangeShotOrdinals).map(([k, arr]) => [k, new Set(arr)]),
  );
  const singleImgSet = new Set(counts.singleImageOrdinals);
  const shortReasonSegByShot = new Map();
  for (const ps of prodSegRows) {
    if (ps.hasShortSceneReason) {
      shortReasonSegByShot.set(ps.shots[0], `独立短场原因-段${pad2(ps.ordinal)}`);
    }
  }

  // Determine the exact 27 shots that have first/last difference vs board v8.
  const firstLastDiffOrdinals = new Set();
  for (const r of shotRows) {
    if (!singleImgSet.has(r.ordinal) && firstLastDiffOrdinals.size < boundaries.firstLastDifferences) {
      firstLastDiffOrdinals.add(r.ordinal);
    }
  }

  // Group dialogue cues by anchor shot
  const cuesByAnchor = new Map();
  for (const c of dialogueRows) {
    if (!cuesByAnchor.has(c.anchorShot)) cuesByAnchor.set(c.anchorShot, []);
    cuesByAnchor.get(c.anchorShot).push(c);
  }

  // Root must_keep distribution: 1:4, 2:8, 3:5, 5:1, 6:4, 7:13, 8:7, 9:1 (min 1 on all 43)
  const rootMustKeepCount = (row) => {
    if (row.mustKeepCount === 0) return 1;
    return Math.min(row.mustKeepCount, 9);
  };

  const rootShots = [];
  const boardDir = join(filmDir, 'board', 'v8');
  const boardAssetsDir = join(boardDir, 'board');
  mkdirSync(boardAssetsDir, { recursive: true });

  const boardScriptShots = [];
  const boardFrames = [];
  const boardImageShaMatrix = []; // [shotIdx][imgIdx] = sha256

  let rootCursor = 0;
  for (let i = 0; i < shotRows.length; i += 1) {
    const row = shotRows[i];
    const ord = row.ordinal;
    const sId = shotId(ord);
    const scId = sceneId(row.sceneNo);
    const isC = row.mode === 'C';
    const act = ord <= 14 ? 1 : ord <= 31 ? 2 : 3;
    const { oldChars, newChars } = buildShotCharacterLists(row, boundaries);

    // Materialize board v8 images & audio for this shot
    const frameImages = [];
    const imgShas = [];
    for (let j = 0; j < row.images; j += 1) {
      const imgName = `image-${i}-${j}.png`;
      const imgAbs = join(boardAssetsDir, imgName);
      writeFileSafe(
        imgAbs,
        makeValidPng(16, 16, `board-v8-${sId}-${j}`, [(ord * 5 + j * 13) % 240, 70, 130]),
      );
      const sha = sha256File(imgAbs);
      frameImages.push({ file: imgName, final: true, sha256: sha });
      imgShas.push(sha);
    }
    boardImageShaMatrix.push(imgShas);

    const audioName = `audio-${i}.wav`;
    const audioAbs = join(boardAssetsDir, audioName);
    writeFileSafe(audioAbs, makeValidWav(`board-v8-audio-${sId}`));
    const audioSha = sha256File(audioAbs);
    boardFrames.push({
      audio: { file: audioName, sha256: audioSha },
      id: sId,
      images: frameImages,
    });

    // Root shot timeline
    const startSec = Math.round(rootCursor * 1e6) / 1e6;
    const endSec = Math.round((rootCursor + row.rootSec) * 1e6) / 1e6;
    rootCursor = endSec;

    // Root hero image file (synthetic ref)
    const rootHeroRel = `shots/${sId}/v1/hero.png`;
    writeFileSafe(join(filmDir, rootHeroRel), makeValidPng(16, 16, `root-hero-${sId}`));

    const oldProps = Array.from({ length: Math.max(1, row.propCount) }, (_, idx) =>
      ruleSets.props.has(ord) && idx === 0 ? `旧道具-${sId}-01` : `道具-${sId}-${pad2(idx + 1)}`,
    );
    const newProps = Array.from({ length: row.propCount }, (_, idx) => `道具-${sId}-${pad2(idx + 1)}`);

    const oldMustKeep = Array.from({ length: rootMustKeepCount(row) }, (_, idx) => `旧必保-${sId}-${pad2(idx + 1)}`);
    const newMustKeep = Array.from({ length: row.mustKeepCount }, (_, idx) => {
      if (ord === 1 && idx === 0) return '已登记既有伙伴：合成白羽鸟（仅限本镜原位）';
      if (ord === 3 && idx === 0) return '已登记既有伙伴：合成微光球（仅限右上角）';
      return `必保项-${sId}-${pad2(idx + 1)}`;
    });

    const oldNever = ['禁止额外非剧情旧标记'];
    const newNever = Array.from({ length: row.neverCount }, (_, idx) => `禁止项-${sId}-${pad2(idx + 1)}`);
    const newIntentional = Array.from({ length: row.intentionalCount }, (_, idx) => `刻意保留-${sId}-${pad2(idx + 1)}`);

    const rootShot = {
      act,
      beat_offsets: [...row.oldBeatOffsets],
      camera: `旧机位-${sId}`,
      camera_move: ruleSets.camera_move.has(ord) ? false : (ord % 3 === 0),
      characters: oldChars,
      duration_sec: row.rootSec,
      end_exclusive: row.end_exclusive,
      end_sec: endSec,
      ...(isC ? { expected_events: [] } : {}),
      face_closeup: ruleSets.face_closeup.has(ord) ? false : (ord % 5 === 0),
      frame_count: row.frame_count,
      frames: singleImgSet.has(ord) || firstLastDiffOrdinals.has(ord) ? 'first' : 'first_last',
      hands_visible: ruleSets.hands_visible.has(ord) ? false : (ord % 4 === 0),
      id: sId,
      intentional: [],
      mode: row.mode,
      must_keep: oldMustKeep,
      never: oldNever,
      owner: isC ? 'local-render' : 'video-maker',
      props: oldProps,
      request_sec: row.request_sec,
      sample: ord <= counts.samplesCount,
      scene: scId,
      shot_type: ruleSets.shot_type.has(ord) ? 'wide' : 'medium',
      source_nodes: row.oldBeatOffsets.map((_, nIdx) => `node-${sId}-${nIdx + 1}`),
      start_frame: row.start_frame,
      start_sec: startSec,
      targets: {
        avg_luma: null,
        hero_image: rootHeroRel,
        palette: [],
        warmth_rb: null,
      },
      title: ruleSets.title.has(ord) ? `旧标题-${sId}` : `镜头-${sId}`,
      version: boundaries.versions.rootShot,
    };
    rootShots.push(rootShot);

    // Board v8 direction (exact 21 keys for Mode A, 22 keys for Mode C)
    const direction = {
      act,
      beat_offsets: [...row.beat_offsets],
      camera: `新版机位-${sId}`,
      camera_move: ruleSets.camera_move.has(ord) ? true : (ord % 3 === 0),
      characters: newChars,
      end_exclusive: row.end_exclusive,
      ...(isC ? { expected_events: [] } : {}),
      face_closeup: ruleSets.face_closeup.has(ord) ? true : (ord % 5 === 0),
      frame_count: row.frame_count,
      hands_visible: ruleSets.hands_visible.has(ord) ? true : (ord % 4 === 0),
      intentional: newIntentional,
      mode: row.mode,
      must_keep: newMustKeep,
      never: newNever,
      owner: isC ? 'local-render' : 'video-maker',
      props: newProps,
      request_sec: row.request_sec,
      sample: ord <= counts.samplesCount,
      shot_type: ruleSets.shot_type.has(ord) ? 'closeup' : 'medium',
      source_nodes: row.beat_offsets.map((_, nIdx) => `node-${sId}-${nIdx + 1}`),
      start_frame: row.start_frame,
      title: ruleSets.title.has(ord) ? `新版标题-${sId}` : `镜头-${sId}`,
    };

    const anchoredCues = (cuesByAnchor.get(ord) || []).map((c) => ({
      cue: c.ordinal,
      end_sec: c.end_sec,
      shots: c.shots.map(shotId),
      speaker: speakerLabel(c.speakerClass),
      start_sec: c.start_sec,
      text: `合成台词句-${pad2(c.ordinal)}`,
    }));

    const shortReason = shortReasonSegByShot.get(ord);
    boardScriptShots.push({
      action: `合成动作-${sId}`,
      direction,
      id: sId,
      lines: anchoredCues,
      scene: scId,
      seconds: row.approvedSec,
      ...(shortReason ? { shortSceneReason: shortReason } : {}),
    });
  }

  writeJsonSafe(join(filmDir, 'shots.json'), { schema: 1, shots: rootShots });

  // 7. Complete board/v8/ (preview.mp4, tail-card.png, shots.json, board.json, choices.json, pick.json, approved.json)
  const previewMp4Path = join(boardAssetsDir, 'preview.mp4');
  writeFileSafe(previewMp4Path, makeSyntheticVideoBytes('board-v8-preview'));
  const previewMovieSha = sha256File(previewMp4Path);

  const tailCardPath = join(boardAssetsDir, 'tail-card.png');
  writeFileSafe(tailCardPath, makeValidPng(64, 36, 'tail-card-48f', [24, 32, 48]));
  const tailCardSha = sha256File(tailCardPath);

  const selectionObj = {
    origin: '合成旧片迁入来源记录',
    source: 'legacy-migrate',
    story: '合成迁入故事主线',
  };
  const migrationPreviewSegments = previewSegRows.map((p) => ({
    duration_sec: p.duration_sec,
    end_sec: p.end_sec,
    id: String(p.ordinal),
    ids: p.shots.map(shotId),
    start_sec: p.start_sec,
  }));
  const scriptData = {
    migration_preview: {
      movie: previewMovieSha,
      segments: migrationPreviewSegments,
      version: boundaries.versions.storyboard,
    },
    rates: { en: 2.5, zh: 4 },
    selection: selectionObj,
    shots: boardScriptShots,
  };

  const dialogueData = dialogueRows.map((c) => ({
    cue: c.ordinal,
    end_sec: c.end_sec,
    id: shotId(c.anchorShot),
    line: c.line,
    seconds: c.seconds,
    shots: c.shots.map(shotId),
    speaker: speakerLabel(c.speakerClass),
    start_sec: c.start_sec,
    text: `合成台词句-${pad2(c.ordinal)}`,
  }));

  const segmentsData = prodSegRows.map((ps) => ({
    duration_sec: ps.duration_sec,
    end_sec: ps.end_sec,
    ids: ps.shots.map(shotId),
    preview_segment: String(ps.previewOrdinal),
    scene: sceneId(ps.sceneNo),
    ...(ps.hasShortSceneReason ? { shortSceneReason: `独立短场原因-段${pad2(ps.ordinal)}` } : {}),
    start_sec: ps.start_sec,
  }));

  const tailCardData = {
    after_shot: shotId(boundaries.tail_card.atOrdinal),
    duration_sec: boundaries.tail_card.durationSec,
    end_sec: boundaries.tail_card.endSec,
    file: 'tail-card.png',
    fps: boundaries.tail_card.fps,
    frames: boundaries.tail_card.frames,
    sha256: tailCardSha,
    start_sec: boundaries.tail_card.startSec,
  };

  const boardApproval = {
    approved: true,
    record: '合成用户定稿确认记录-v8',
    version: boundaries.versions.storyboard,
  };
  const boardDataBundle = {
    script: scriptData,
    dialogue: dialogueData,
    frames: boardFrames,
    segments: segmentsData,
    tail_card: tailCardData,
  };

  const exportedBoardShots = exportShots(scriptData, boardFrames, boundaries.versions.storyboard);
  writeJsonSafe(join(boardAssetsDir, 'shots.json'), exportedBoardShots);
  writeJsonSafe(join(boardAssetsDir, 'board.json'), {
    version: boundaries.versions.storyboard,
    source: 'legacy-migrate',
    data: boardDataBundle,
    movie: previewMovieSha,
    mapped: true,
  });
  writeJsonSafe(join(boardDir, 'choices.json'), [
    { source: 'legacy-migrate', story: selectionObj.story },
  ]);
  writeJsonSafe(join(boardDir, 'pick.json'), selectionObj);

  const approvedDoc = Object.fromEntries(
    Object.entries(boardDataBundle).map(([key, data]) => [
      key,
      {
        approval: boardApproval,
        data,
        version: boundaries.versions.storyboard,
      },
    ]),
  );
  writeJsonSafe(join(boardDir, 'approved.json'), approvedDoc);

  // 8. Cast manifests (character: 16, props: 16, scene: 24)
  const castCharacter = buildCastGroup(filmDir, {
    dirName: 'character',
    kind: '角色',
    count: counts.selectedGroupCounts.character,
    prefix: 'char',
  });
  const castProps = buildCastGroup(filmDir, {
    dirName: 'props',
    kind: '道具',
    count: counts.selectedGroupCounts.props,
    prefix: 'prop',
  });
  const castScene = buildCastGroup(filmDir, {
    dirName: 'scene',
    kind: '场景',
    count: counts.selectedGroupCounts.scene,
    prefix: 'scene',
  });

  // 9. Setting change record (6 keys, 3 changes) & explicit character map (2 keys, 1 character CH05)
  const changesDir = join(filmDir, 'cast', 'changes');
  mkdirSync(changesDir, { recursive: true });
  const settingChangesDoc = {
    changes: [
      {
        after: boardImageShaMatrix[27][0], // S28 image 0
        before: castCharacter.images[12].sha, // character ordinal 13 (0-based index 12)
        group: 'character',
        id: 'chg-char-13',
        number: 13,
        range: boundaries.changedSelection[0].range,
      },
      {
        after: boardImageShaMatrix[1][0], // S02 image 0
        before: castCharacter.images[15].sha, // character ordinal 16 (index 15)
        group: 'character',
        id: 'chg-char-16',
        number: 16,
        range: boundaries.changedSelection[1].range,
      },
      {
        after: boardImageShaMatrix[26][3], // S27 image 3
        before: castScene.images[16].sha, // scene ordinal 17 (index 16)
        group: 'scene',
        id: 'chg-scene-17',
        number: 17,
        range: boundaries.changedSelection[2].range,
      },
    ],
    lockedSource: 'cast/character/manifest.json',
    primaryUnchanged: true,
    scope: 'synthetic-setting-changes',
    sha: castCharacter.manifestSha,
    unchanged: counts.selectedUnchanged,
  };
  const settingChangesPath = writeJsonSafe(join(changesDir, 'setting-changes.json'), settingChangesDoc);
  const settingChangesSha = sha256File(settingChangesPath);

  const characterMapDoc = {
    characters: [
      {
        board_images: [
          { sha: boardImageShaMatrix[27][0], shot: shotId(28) },
          { sha: boardImageShaMatrix[28][2], shot: shotId(29) },
        ],
        cast_manifest: 'cast/character/manifest.json',
        change_record: {
          file: 'cast/changes/setting-changes.json',
          group: 'character',
          id: 'chg-char-13',
          number: 13,
          sha256: settingChangesSha,
        },
        fields: {
          design: '合成角色05-修订外观设定',
          name: '角色05-修订',
        },
        id: charId(counts.updatedCharacterOrdinal),
        images: [
          { index: 12, label: castCharacter.images[12].label, sha: castCharacter.images[12].sha },
          { index: 13, label: castCharacter.images[13].label, sha: castCharacter.images[13].sha },
        ],
        manifest_sha256: castCharacter.manifestSha,
      },
    ],
    schema: 1,
  };
  const characterMapPath = writeJsonSafe(join(filmDir, 'cast', 'character-map.json'), characterMapDoc);

  // 10. legacy-migration.json (exact 7 keys, film_sha256 === pre-rebase film.json sha256)
  const legacyMarkerDoc = {
    codename,
    created_dirs: ['board', 'cast'],
    film_sha256: sha256File(filmJsonPath),
    migrated_at: '2026-12-26T10:00:00.000Z',
    mode: 'legacy-migrate',
    preserve_legacy_rules: {
      canary_version: false,
      legacy_dual_qc: true,
      legacy_egress: true,
      legacy_slots: true,
    },
    schema: 1,
  };
  writeJsonSafe(join(filmDir, 'legacy-migration.json'), legacyMarkerDoc);

  // 11. pauses.jsonl (exact 2 rows: pause, then resume with scope="preproduction")
  const pausesRows = [
    {
      action: 'pause',
      at: '2026-12-24T13:24:00.000Z',
      by: owner,
      quote: '先暂停制作等待迁入',
    },
    {
      action: 'resume',
      at: '2026-12-26T09:00:00.000Z',
      by: owner,
      quote: '恢复开拍前准备工作',
      scope: 'preproduction',
    },
  ];
  writeFileSafe(
    join(filmDir, 'pauses.jsonl'),
    `${pausesRows.map((r) => JSON.stringify(r)).join('\n')}\n`,
  );

  // 12. intent/ledger.jsonl (valid hash-chained g0 intent ledger)
  recordIntent(filmDir, 'add', {
    id: 'syn-intent-01',
    at: '2026-12-26T11:00:00.000Z',
    quote: '保持合成主视觉风格与时间线一致',
    message: 'syn-msg-intent-01',
  });
  recordIntent(filmDir, 'answer', {
    id: 'syn-intent-01',
    at: '2026-12-26T11:05:00.000Z',
    status: '已做',
    evidence: 'refs/style-anchor.png',
  });

  // 13. orders.jsonl (exact 524 rows)
  const orderRows = buildOrdersJsonl(structure, filmDir, shotRows);
  writeFileSafe(
    join(filmDir, 'orders.jsonl'),
    `${orderRows.map((r) => JSON.stringify(r)).join('\n')}\n`,
  );

  // 14. assets.json (exact 1132 entries, 477 under films/<codename>/)
  const assetsItems = buildAssetsManifest(structure, codename);
  const assetsPath = writeJsonSafe(join(privateRepoDir, 'assets.json'), assetsItems);

  // 15. Covered files for active approvals: g1-v4 (4), scope-v28 (168), egress-v16 (67)
  //     Intersections: g1+scope+egress=1 (shots.json), g1+scope=3 (bible.json, edit/edl.json, edit/edl.md),
  //     scope+egress=2, scope-only=162 (including qc/policy.json), egress-only=64.
  const ensureCovered = (rel, content) => {
    const abs = join(filmDir, rel);
    if (!existsSync(abs)) writeFileSafe(abs, content);
    return { path: rel, sha256: sha256File(abs) };
  };

  const edlJsonEntry = ensureCovered(
    'edit/edl.json',
    `${JSON.stringify({ schema: 1, fps: specs.fps, shots: shotRows.map((r) => shotId(r.ordinal)) }, null, 2)}\n`,
  );
  const edlMdEntry = ensureCovered('edit/edl.md', '# 合成剪辑契约说明\n\n仅供离线回归夹具使用。\n');
  const qcPolicyEntry = ensureCovered(
    'qc/policy.json',
    `${JSON.stringify({
      schema: 1,
      dual_qc_shots: ['S01', 'S02'],
      same_model_arbiter_shots: [],
      hand_correction_shots: ['S28'],
    }, null, 2)}\n`,
  );
  const shotsEntry = { path: 'shots.json', sha256: sha256File(join(filmDir, 'shots.json')) };
  const bibleEntry = { path: 'bible.json', sha256: sha256File(join(filmDir, 'bible.json')) };

  // 2 files in scope+egress
  const scopeEgressShared = [
    ensureCovered('review/shared-se/note-01.md', '# 共同审阅记录\n'),
    ensureCovered('review/egress-shared/shot-shared-01.png', makeValidPng(16, 16, 'shared-se-png')),
  ];

  // 161 more scope-only files (+ qc/policy.json = 162 scope-only)
  const scopeOnly = [qcPolicyEntry];
  const scopeBreakdown = [
    ['edit/rec-md', 'md', 2],
    ['edit/native-timebase', 'json', 1],
    ['edit/rec-json', 'json', 3],
    ['review/scope-png', 'png', 4],
    ['review/scope-csv', 'csv', 2],
    ['review/scope-json', 'json', 46],
    ['review/scope-mp4', 'mp4', 4],
    ['review/scope-md', 'md', 72],
    ['review/scope-txt', 'txt', 6],
    ['review/scope-shot-mp4', 'mp4', 14],
    ['review/scope-shot-png', 'png', 4],
    ['review/scope-shot-mov', 'mov', 3],
  ];
  for (const [prefix, ext, n] of scopeBreakdown) {
    for (let k = 1; k <= n; k += 1) {
      const rel = `${prefix}-${pad2(k)}.${ext}`;
      const content = ext === 'png'
        ? makeValidPng(16, 16, rel)
        : (ext === 'mp4' || ext === 'mov')
          ? makeSyntheticVideoBytes(rel)
          : ext === 'json'
            ? `${JSON.stringify({ synthetic: rel })}\n`
            : `synthetic:${rel}\n`;
      scopeOnly.push(ensureCovered(rel, content));
    }
  }

  // 64 egress-only files (matching pairClassBreakdown.egress)
  const egressOnly = [];
  const egressBreakdown = [
    ['refs/egress-char', 'png', 2],
    ['qc/egress-rec', 'json', 7],
    ['review/egress-md', 'md', 14],
    ['review/egress-json', 'json', 5],
    ['review/egress-mjs', 'mjs', 4],
    ['review/egress-png', 'png', 8],
    ['review/egress-shot-png', 'png', 24],
  ];
  for (const [prefix, ext, n] of egressBreakdown) {
    for (let k = 1; k <= n; k += 1) {
      const rel = `${prefix}-${pad2(k)}.${ext}`;
      const content = ext === 'png'
        ? makeValidPng(16, 16, rel)
        : ext === 'json'
          ? `${JSON.stringify({ synthetic: rel })}\n`
          : `// synthetic:${rel}\n`;
      egressOnly.push(ensureCovered(rel, content));
    }
  }

  const g1Files = [bibleEntry, shotsEntry, edlJsonEntry, edlMdEntry]; // 4
  const scopeFiles = [bibleEntry, shotsEntry, edlJsonEntry, edlMdEntry, ...scopeEgressShared, ...scopeOnly]; // 168
  const egressFiles = [shotsEntry, ...scopeEgressShared, ...egressOnly]; // 67

  // Sign active g1-v4, scope-v28, egress-v16 with our ephemeral test Ed25519 key pair.
  const preScopeSha = computeScope(filmDir).scope_sha256;
  const egressSha = sha256Json(egressRules(filmDoc));
  const privKeyObj = createPrivateKey({ key: signing.privPem, format: 'pem' });
  const pubKeyObj = createPublicKey({ key: signing.pubPem, format: 'pem' });
  const keyFingerprint = createHash('sha256')
    .update(pubKeyObj.export({ type: 'spki', format: 'der' }))
    .digest('hex');

  const g1Budget = { images: 220, videos: 180, video_sec: 1200 };
  const g1Approval = signSyntheticApproval({
    filmDir,
    approvalsDir: signing.approvalsDir,
    codename,
    gate: 'g1',
    version: structure.approvals.activeVersions.g1,
    requestPayload: {
      schema: 1,
      gate: 'g1',
      version: structure.approvals.activeVersions.g1,
      film_codename: codename,
      created_at: '2026-12-20T09:00:00.000Z',
      scope_sha256: preScopeSha,
      budget: g1Budget,
      default_limits: {
        shots: 43,
        images: 220,
        images_per_shot: 6,
        videos: 180,
        video_sec: 1200,
        required_chain_steps: 0,
        video_model: 'minimax-h3',
        fallback_models: [],
      },
      fallback_models: [],
      files: g1Files,
      manifest_sha256: sha256Json(g1Files),
      media: [],
      needs_user: false,
      needs_user_reasons: [],
      note: 'synthetic-g1-v4',
      pack_dir: null,
    },
    approvalPayload: {
      decision: 'pass',
      words: '合成批准 g1-v4',
      scope_sha256: preScopeSha,
      fallback_models: [],
      pack_dir: null,
      files: g1Files,
      manifest_sha256: sha256Json(g1Files),
      budget: g1Budget,
      signed_at: '2026-12-20T09:05:00.000Z',
    },
    privateKeyObj: privKeyObj,
    keyFingerprint,
  });

  const scopeApproval = signSyntheticApproval({
    filmDir,
    approvalsDir: signing.approvalsDir,
    codename,
    gate: 'scope',
    version: structure.approvals.activeVersions.scope,
    requestPayload: {
      schema: 1,
      gate: 'scope',
      version: structure.approvals.activeVersions.scope,
      film_codename: codename,
      created_at: '2026-12-22T09:00:00.000Z',
      scope_sha256: preScopeSha,
      budget: g1Budget,
      video_model: 'minimax-h3',
      files: scopeFiles,
      manifest_sha256: sha256Json(scopeFiles),
      media: [],
      note: 'synthetic-scope-v28',
      pack_dir: null,
    },
    approvalPayload: {
      decision: 'pass',
      words: '合成批准 scope-v28',
      scope_sha256: preScopeSha,
      pack_dir: null,
      files: scopeFiles,
      manifest_sha256: sha256Json(scopeFiles),
      budget: g1Budget,
      video_model: 'minimax-h3',
      signed_at: '2026-12-22T09:05:00.000Z',
    },
    privateKeyObj: privKeyObj,
    keyFingerprint,
  });

  const egressApproval = signSyntheticApproval({
    filmDir,
    approvalsDir: signing.approvalsDir,
    codename,
    gate: 'egress',
    version: structure.approvals.activeVersions.egress,
    requestPayload: {
      schema: 1,
      gate: 'egress',
      version: structure.approvals.activeVersions.egress,
      film_codename: codename,
      created_at: '2026-12-23T09:00:00.000Z',
      scope_sha256: preScopeSha,
      egress_sha256: egressSha,
      files: egressFiles,
      manifest_sha256: sha256Json(egressFiles),
      media: [],
      pack_dir: null,
    },
    approvalPayload: {
      decision: 'pass',
      words: '合成批准 egress-v16',
      scope_sha256: preScopeSha,
      egress_sha256: egressSha,
      pack_dir: null,
      files: egressFiles,
      manifest_sha256: sha256Json(egressFiles),
      signed_at: '2026-12-23T09:05:00.000Z',
    },
    privateKeyObj: privKeyObj,
    keyFingerprint,
  });

  // 16. Prepare roll.mjs input JSON and verified original user command source (outside filmDir).
  const rollBoardDigest = boardContentDigest(boardDir);
  const rollMessageId = 'syn-roll-msg-v8-01';
  writeJsonSafe(rollSourcePath, [
    {
      message_id: rollMessageId,
      role: 'user',
      sender: owner,
      private: true,
      kind: 'direct',
      text: '确认 开拍',
      at: '2026-12-29T08:00:00.000Z',
      target: {
        code: codename,
        revision: 'v8',
        content_sha256: rollBoardDigest,
      },
    },
  ]);

  const rollInputPath = join(root, 'roll-input.json');
  const rollInput = {
    text: '确认 开拍',
    repo,
    code: codename,
    film: filmDir,
    board: boardDir,
    character: castCharacter.dir,
    props: castProps.dir,
    scene: castScene.dir,
    spec: { model: 'minimax-h3', aspect: specs.aspect },
    newModel: false,
    newStyle: false,
    command: {
      message_id: rollMessageId,
      owner,
      source: rollSourcePath,
      target: {
        code: codename,
        revision: 'v8',
        content_sha256: rollBoardDigest,
      },
    },
  };
  writeJsonSafe(rollInputPath, rollInput);

  // 17. Isolated process env for all commands (verify mode has NO signing private key).
  const baseEnv = {
    ...signing.envVerify,
    HOME: fakeHome,
    PATH: `${fakeBinDir}${delimiter}${process.env.PATH || ''}`,
    VIDEO_STUDIO_STATE_DIR: stateDir,
    VIDEO_STUDIO_FILMS_ROOT: root,
    FILM_ROLL_OWNER: owner,
    FILM_ROLL_SOURCE: rollSourcePath,
    SYN_FAKE_GH_STATE: ghStatePath,
    SYN_FAKE_GH_CALLS: ghCallsPath,
    SYN_FAKE_GH_BATCH_FIXTURE: ghBatchFixturePath,
    APPROVE_EXEC_OWNER: owner,
  };
  const signEnv = {
    ...baseEnv,
    [signing.keyEntryName]: signing.privPem,
  };

  return {
    root,
    codename,
    repo,
    owner,
    filmDir,
    boardDir,
    characterMapPath,
    settingChangesPath,
    stateDir,
    fakeHome,
    videoLibraryDir,
    privateRepoDir,
    assetsPath,
    rollInputPath,
    rollSourcePath,
    rollInput,
    signing: {
      ...signing,
      keyFingerprint,
      envVerify: baseEnv,
      envSign: signEnv,
    },
    approvals: {
      g1: g1Approval,
      scope: scopeApproval,
      egress: egressApproval,
    },
    fakeGh,
    env: baseEnv,
    envSign: signEnv,
    structure,
  };
}
