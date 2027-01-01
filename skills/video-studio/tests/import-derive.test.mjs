import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { checkReviewCopy, readOrders } from '../scripts/lib/audit.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { FIXTURES_DIR, SKILL_ROOT, VS_BIN, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';

function setupFilmWithCollectedParents(tmp, parentDefs) {
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const filmDir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');
  grantSignedBudget(filmDir, signing, { gate: 'g1', images: 20, videos: 0, videoSec: 0 });

  const parents = {};
  for (let i = 0; i < parentDefs.length; i += 1) {
    const def = parentDefs[i];
    const abs = writeSyntheticPng(join(filmDir, def.rel), 64, 64, def.tag);
    const orderId = `ord-p-${i + 1}`;
    const addRes = signing.runVs(
      [
        'order',
        'add',
        '--film',
        filmDir,
        '--order',
        orderId,
        '--shot',
        def.shot,
        '--version',
        String(def.version ?? i + 1),
        '--step',
        def.step || 'keyframe',
        '--maker-model',
        'm',
      ],
      signing.envVerify,
    );
    assert.equal(addRes.status, 0, addRes.stderr + addRes.stdout);
    const colRes = signing.runVs(
      ['order', 'collect', '--film', filmDir, '--order', orderId, '--files', abs],
      signing.envVerify,
    );
    assert.equal(colRes.status, 0, colRes.stderr + colRes.stdout);
    parents[def.name] = { rel: def.rel, abs, sha256: sha256File(abs), orderId };
  }
  return { filmDir, signing, parents };
}

function writeScript(filmDir, relPath, source) {
  const abs = join(filmDir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, source, 'utf8');
  return { rel: relPath, abs, sha256: sha256File(abs) };
}

function writeDeriveSpec(filePath, spec) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  return filePath;
}

function pngCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function stripPngText(pngBuf) {
  const chunks = [pngBuf.subarray(0, 8)];
  let off = 8;
  while (off + 12 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(off);
    const type = pngBuf.toString('ascii', off + 4, off + 8);
    const next = off + 12 + len;
    if (type !== 'tEXt') chunks.push(pngBuf.subarray(off, next));
    off = next;
  }
  return Buffer.concat(chunks);
}

function insertPngText(pngBuf, tag) {
  const iendStart = pngBuf.length - 12;
  const type = Buffer.from('tEXt', 'ascii');
  const payload = Buffer.from(`Comment\0${tag}`, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length, 0);
  const body = Buffer.concat([type, payload]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(body), 0);
  return Buffer.concat([pngBuf.subarray(0, iendStart), len, body, crc, pngBuf.subarray(iendStart)]);
}

const PNG_TEXT_HELPER_SRC = `
function stripPngText(pngBuf) {
  const chunks = [pngBuf.subarray(0, 8)];
  let off = 8;
  while (off + 12 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(off);
    const type = pngBuf.toString('ascii', off + 4, off + 8);
    const next = off + 12 + len;
    if (type !== 'tEXt') chunks.push(pngBuf.subarray(off, next));
    off = next;
  }
  return Buffer.concat(chunks);
}
function insertPngText(pngBuf, tag) {
  const iendStart = pngBuf.length - 12;
  const type = Buffer.from('tEXt', 'ascii');
  const payload = Buffer.from('Comment\\0' + tag, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length, 0);
  const body = Buffer.concat([type, payload]);
  let c = 0xffffffff;
  for (let i = 0; i < body.length; i += 1) {
    c ^= body[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([pngBuf.subarray(0, iendStart), len, body, crc, pngBuf.subarray(iendStart)]);
}
`;

// Deterministic byte transform script: takes <filmDir>, reads parent PNG(s), inserts valid PNG tEXt chunk before IEND.
const SINGLE_DERIVE_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';
${PNG_TEXT_HELPER_SRC}
const filmDir = process.argv[2];
if (!filmDir) process.exit(2);
const src = fs.readFileSync(path.join(filmDir, 'shots/S06/v1/first.png'));
const outDir = path.join(filmDir, 'review/g04-derive/candidates');
fs.mkdirSync(outDir, { recursive: true });
const out = insertPngText(src, 'DERIVED-V1');
fs.writeFileSync(path.join(outDir, 'S06-v2-first.png'), out);
`;

const MULTI_DERIVE_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';
${PNG_TEXT_HELPER_SRC}
const filmDir = process.argv[2];
if (!filmDir) process.exit(2);
const a = fs.readFileSync(path.join(filmDir, 'shots/S06/v1/first.png'));
const b = fs.readFileSync(path.join(filmDir, 'shots/S06/v1/last.png'));
const outDir = path.join(filmDir, 'review/g04-derive/candidates');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'S06-v2-first.png'), insertPngText(a, 'OUT-A'));
fs.writeFileSync(path.join(outDir, 'S06-v2-last.png'), insertPngText(b, 'OUT-B'));
`;

test('SC1+SC3: 带合法收图父图与派生说明时工具空目录复现逐字节一致放行，不带说明仍报 REVIEW_COPY_FORBIDDEN，audit 计入父图来路链', () => {
  const tmp = createTempEnv('vs-import-derive-sc1-');
  try {
    const { filmDir, parents } = setupFilmWithCollectedParents(tmp, [
      { name: 'p1', shot: 'S06', rel: 'shots/S06/v1/first.png', tag: 'parent-1', step: 'keyframe' },
      { name: 'p2', shot: 'S06', rel: 'shots/S06/v1/last.png', tag: 'parent-2', step: 'keyframe' },
    ]);

    const script = writeScript(filmDir, 'review/g04-derive/reproduce.mjs', MULTI_DERIVE_SCRIPT);
    // Also place a QC copy of collected parent p1 inside review/qc/ to verify collected parents still pass
    const parentQcCopy = join(filmDir, 'review/qc/p1-qc-copy.png');
    mkdirSync(dirname(parentQcCopy), { recursive: true });
    copyFileSync(parents.p1.abs, parentQcCopy);
    // Produce candidate bytes in review/ and copy to target in shots/
    const out1Bytes = insertPngText(readFileSync(parents.p1.abs), 'OUT-A');
    const out2Bytes = insertPngText(readFileSync(parents.p2.abs), 'OUT-B');
    const reviewCand1 = join(filmDir, 'review/g04-derive/candidates/S06-v2-first.png');
    const reviewCand2 = join(filmDir, 'review/g04-derive/candidates/S06-v2-last.png');
    mkdirSync(dirname(reviewCand1), { recursive: true });
    writeFileSync(reviewCand1, out1Bytes);
    writeFileSync(reviewCand2, out2Bytes);
    const reviewShaBefore = sha256File(reviewCand1);

    const target1 = join(filmDir, 'shots/S06/v2/first.png');
    mkdirSync(dirname(target1), { recursive: true });
    copyFileSync(reviewCand1, target1);

    const ledgerPath = join(filmDir, 'orders.jsonl');
    const ledgerBefore = readFileSync(ledgerPath, 'utf8');

    // 1. Without --derive: MUST be rejected with REVIEW_COPY_FORBIDDEN and zero writes
    const deniedNoDerive = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--version', '2', '--step', 'keyframe', '--source', 'manual', '--file', target1, '--json'],
      tmp.env,
    );
    assert.equal(deniedNoDerive.status, 3, deniedNoDerive.stdout + deniedNoDerive.stderr);
    assert.equal(JSON.parse(deniedNoDerive.stdout).code, 'REVIEW_COPY_FORBIDDEN');
    assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerBefore);

    // 2. With --derive: tool reproduces in empty sandbox and admits it
    const specPath = writeDeriveSpec(join(filmDir, '_tmp/derive-spec.json'), {
      script: script.rel,
      parents: [parents.p1.rel, parents.p2.rel],
      outputs: [
        {
          target: 'shots/S06/v2/first.png',
          output: 'review/g04-derive/candidates/S06-v2-first.png',
          parents: [parents.p1.rel],
        },
        {
          target: 'shots/S06/v2/last.png',
          output: 'review/g04-derive/candidates/S06-v2-last.png',
          parents: [parents.p2.rel],
        },
      ],
    });

    const okRes = runVs(
      [
        'import',
        '--film',
        filmDir,
        '--shot',
        'S06',
        '--version',
        '2',
        '--step',
        'keyframe',
        '--source',
        'manual',
        '--file',
        target1,
        '--derive',
        specPath,
        '--note',
        '本机派生首帧',
        '--json',
      ],
      tmp.env,
    );
    assert.equal(okRes.status, 0, okRes.stderr + okRes.stdout);
    const payload = JSON.parse(okRes.stdout);
    assert.equal(payload.ok, true);
    const rec = payload.record;
    assert.equal(rec.source, 'import');
    assert.equal(rec.credits, 0);
    assert.equal(rec.input_sha, parents.p1.sha256);
    assert.deepEqual(rec.input_shas, [parents.p1.sha256, parents.p2.sha256]);
    assert.equal(rec.derive.script.path, script.rel);
    assert.equal(rec.derive.script.sha256, script.sha256);
    assert.deepEqual(rec.derive.parents, [
      { path: parents.p1.rel, sha256: parents.p1.sha256 },
      { path: parents.p2.rel, sha256: parents.p2.sha256 },
    ]);
    assert.equal(rec.derive.reproduction.ok, true);
    assert.equal(rec.derive.reproduction.sandbox_isolated, true);
    assert.equal(rec.derive.reproduction.byte_exact, true);
    assert.equal(rec.derive.reproduction.output_sha256, sha256File(target1));

    // review/ file untouched
    assert.equal(sha256File(reviewCand1), reviewShaBefore);

    // 2b. Candidate manifest format (reproduce_script + candidates) works identically for second output
    const target2 = join(filmDir, 'shots/S06/v2/last.png');
    copyFileSync(reviewCand2, target2);
    const manifestPath = writeDeriveSpec(join(filmDir, '_tmp/manifest.json'), {
      schema: 1,
      reproduce_script: script.rel,
      candidates: [
        {
          shot: 'S06',
          target_import_path: 'shots/S06/v2/first.png',
          file: 'review/g04-derive/candidates/S06-v2-first.png',
          source: parents.p1.rel,
          source_sha256: parents.p1.sha256,
        },
        {
          shot: 'S06',
          target_import_path: 'shots/S06/v2/last.png',
          file: 'review/g04-derive/candidates/S06-v2-last.png',
          source: parents.p2.rel,
          source_sha256: parents.p2.sha256,
        },
      ],
    });
    const okRes2 = runVs(
      [
        'import',
        '--film',
        filmDir,
        '--shot',
        'S06',
        '--version',
        '2',
        '--step',
        'keyframe',
        '--source',
        'manual',
        '--file',
        target2,
        '--derive',
        manifestPath,
        '--json',
      ],
      tmp.env,
    );
    assert.equal(okRes2.status, 0, okRes2.stderr + okRes2.stdout);
    const rec2 = JSON.parse(okRes2.stdout).record;
    assert.equal(rec2.input_sha, parents.p2.sha256);
    assert.deepEqual(rec2.input_shas, [parents.p2.sha256, parents.p1.sha256]);

    // 3. Even AFTER derived import, importing the SAME file WITHOUT --derive is STILL rejected!
    const ledgerAfterImport = readFileSync(ledgerPath, 'utf8');
    const deniedAgain = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--version', '2', '--step', 'keyframe', '--source', 'manual', '--file', target1, '--json'],
      tmp.env,
    );
    assert.equal(deniedAgain.status, 3, deniedAgain.stdout);
    assert.equal(JSON.parse(deniedAgain.stdout).code, 'REVIEW_COPY_FORBIDDEN');
    assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerAfterImport);

    // 4. SC3: vs.mjs audit recognizes derived import as valid lineage and traces parent chain
    const scanRes = runVs(['audit', '--film', filmDir, '--json'], tmp.env);
    assert.equal(scanRes.status, 0, scanRes.stderr + scanRes.stdout);
    const scan = JSON.parse(scanRes.stdout);
    assert.equal(scan.ok, true);
    assert.equal(scan.untraced_count, 0);
    const tracedDerived = scan.traced.find((t) => t.path === 'shots/S06/v2/first.png');
    assert.ok(tracedDerived, 'derived import should appear in traced');
    assert.equal(tracedDerived.input_sha, parents.p1.sha256);
    assert.deepEqual(tracedDerived.input_shas, [parents.p1.sha256, parents.p2.sha256]);
    assert.equal(tracedDerived.derive.script.sha256, script.sha256);

    const traceRes = runVs(['audit', '--film', filmDir, '--sha', target1, '--json'], tmp.env);
    assert.equal(traceRes.status, 0, traceRes.stderr + traceRes.stdout);
    const trace = JSON.parse(traceRes.stdout);
    assert.equal(trace.found, true);
    assert.deepEqual(trace.steps, ['keyframe', 'keyframe']);
    assert.equal(trace.chain[0].sha256, parents.p1.sha256);
    assert.equal(trace.chain[1].sha256, sha256File(target1));
    assert.deepEqual(trace.input_shas, [parents.p1.sha256, parents.p2.sha256]);
    assert.equal(trace.derive_inputs.length, 2);
    assert.equal(trace.derive_inputs[0].sha256, parents.p1.sha256);
    assert.equal(trace.derive_inputs[1].sha256, parents.p2.sha256);
  } finally {
    tmp.cleanup();
  }
});

test('SC2: 父图无合法来路、父图已作废（collect_correction 与 import_void）、父图本身是审阅图副本，全部拒收且不写账本', () => {
  const tmp = createTempEnv('vs-import-derive-sc2-parents-');
  try {
    const { filmDir, parents } = setupFilmWithCollectedParents(tmp, [
      { name: 'valid', shot: 'S06', rel: 'shots/S06/v1/first.png', tag: 'valid-parent' },
    ]);

    // Helper to prepare a candidate + target derived from a given parent rel path
    const runCase = (parentRel, tag) => {
      const scriptRel = `_tmp/scripts/repro-${tag}.mjs`;
      writeScript(
        filmDir,
        scriptRel,
        `import fs from 'node:fs';\nimport path from 'node:path';\n${PNG_TEXT_HELPER_SRC}\nconst d = process.argv[2];\nconst b = fs.readFileSync(path.join(d, ${JSON.stringify(parentRel)}));\nfs.mkdirSync(path.join(d, 'review/out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'review/out', ${JSON.stringify(`${tag}.png`)}), insertPngText(b, ${JSON.stringify(tag)}));\n`,
      );
      const outBytes = insertPngText(readFileSync(join(filmDir, parentRel)), tag);
      const revAbs = join(filmDir, 'review/out', `${tag}.png`);
      mkdirSync(dirname(revAbs), { recursive: true });
      writeFileSync(revAbs, outBytes);
      const targetRel = `shots/S06/v2/${tag}.png`;
      const targetAbs = join(filmDir, targetRel);
      mkdirSync(dirname(targetAbs), { recursive: true });
      copyFileSync(revAbs, targetAbs);
      const spec = writeDeriveSpec(join(filmDir, `_tmp/spec-${tag}.json`), {
        script: scriptRel,
        parents: [parentRel],
        outputs: [{ target: targetRel, output: `review/out/${tag}.png` }],
      });
      const ledgerBefore = readFileSync(join(filmDir, 'orders.jsonl'), 'utf8');
      const res = runVs(
        ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetAbs, '--derive', spec, '--json'],
        tmp.env,
      );
      assert.equal(res.status, 3, `${tag}: expected exit 3, got ${res.status}: ${res.stdout} ${res.stderr}`);
      assert.equal(JSON.parse(res.stdout).code, 'REVIEW_COPY_FORBIDDEN', `${tag}: ${res.stdout}`);
      assert.equal(readFileSync(join(filmDir, 'orders.jsonl'), 'utf8'), ledgerBefore, `${tag}: ledger must not change`);
    };

    // Case 2.1: parent has no lineage in orders.jsonl
    writeSyntheticPng(join(filmDir, 'shots/S06/v1/untraced.png'), 32, 32, 'untraced');
    runCase('shots/S06/v1/untraced.png', 'no-lineage');

    // Case 2.2: parent is directly under review/
    writeSyntheticPng(join(filmDir, 'review/raw-parent.png'), 32, 32, 'rev-direct');
    runCase('review/raw-parent.png', 'review-direct');

    // Case 2.3: parent in shots/ is a copy of a review/ image (even if someone hand-wrote an import row for it!)
    const revSrc = writeSyntheticPng(join(filmDir, 'review/pack/stolen.png'), 32, 32, 'stolen-review');
    const fakeParentAbs = join(filmDir, 'shots/S06/v1/stolen-copy.png');
    copyFileSync(revSrc, fakeParentAbs);
    appendFileSync(
      join(filmDir, 'orders.jsonl'),
      `${JSON.stringify({
        type: 'import',
        source: 'import',
        import_source: 'manual',
        shot: 'S06',
        version: 1,
        step: 'keyframe',
        credits: 0,
        files: [{ path: 'shots/S06/v1/stolen-copy.png', sha256: sha256File(fakeParentAbs) }],
        note: 'forged',
      })}\n`,
    );
    runCase('shots/S06/v1/stolen-copy.png', 'review-copy-parent');

    // Case 2.4: parent voided via import-void
    const voidedImportParent = writeSyntheticPng(join(filmDir, 'shots/S06/v1/voided-imp.png'), 32, 32, 'voided-imp');
    assert.equal(
      runVs(
        ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', voidedImportParent, '--json'],
        tmp.env,
      ).status,
      0,
    );
    assert.equal(
      runVs(
        ['import-void', '--film', filmDir, '--shot', 'S06', '--sha256', sha256File(voidedImportParent), '--reason', '作废父图', '--json'],
        tmp.env,
      ).status,
      0,
    );
    runCase('shots/S06/v1/voided-imp.png', 'import-void-parent');

    // Case 2.5: parent voided via collect_correction (voided_files)
    const replacementAbs = writeSyntheticPng(join(filmDir, 'shots/S06/v1/first-replacement.png'), 64, 64, 'replacement');
    const ordersRows = readOrders(filmDir);
    const collectRow = ordersRows.find((r) => r.type === 'collect' && r.order_id === parents.valid.orderId);
    // Append a platform_order_id-matched collect & collect_correction fixture
    const corrOrderId = 'ord-corr-1';
    const voidedCollectAbs = writeSyntheticPng(join(filmDir, 'shots/S06/v1/voided-col.png'), 32, 32, 'voided-col');
    const voidedColSha = sha256File(voidedCollectAbs);
    const repColSha = sha256File(replacementAbs);
    appendFileSync(
      join(filmDir, 'orders.jsonl'),
      `${JSON.stringify({
        type: 'collect',
        source: 'collect',
        order_id: corrOrderId,
        platform_order_id: 'plat-corr-1',
        shot: 'S06',
        version: 1,
        slot: 'first',
        step: 'keyframe',
        files: [{ path: 'shots/S06/v1/voided-col.png', sha256: voidedColSha }],
      })}\n${JSON.stringify({
        type: 'collect_correction',
        order_id: corrOrderId,
        platform_order_id: 'plat-corr-1',
        shot: 'S06',
        version: 1,
        slot: 'first',
        step: 'keyframe',
        replaced_files: [{ path: 'shots/S06/v1/voided-col.png', sha256: voidedColSha }],
        files: [{ path: 'shots/S06/v1/first-replacement.png', sha256: repColSha }],
      })}\n`,
    );
    assert.ok(collectRow);
    runCase('shots/S06/v1/voided-col.png', 'collect-voided-parent');
  } finally {
    tmp.cleanup();
  }
});

test('SC2: 复现不一致、脚本/父图缺失、读未声明文件、沙盒越界读取、待导入指纹已作废、目标与输出错位、伪造证明，全部拒收', () => {
  const tmp = createTempEnv('vs-import-derive-sc2-repro-');
  try {
    const { filmDir, parents } = setupFilmWithCollectedParents(tmp, [
      { name: 'p1', shot: 'S06', rel: 'shots/S06/v1/first.png', tag: 'p1' },
      { name: 'p2', shot: 'S06', rel: 'shots/S06/v1/last.png', tag: 'p2' },
    ]);

    const script = writeScript(filmDir, 'review/g04-derive/reproduce.mjs', SINGLE_DERIVE_SCRIPT);
    const validOutBytes = insertPngText(readFileSync(parents.p1.abs), 'DERIVED-V1');
    const revCand = join(filmDir, 'review/g04-derive/candidates/S06-v2-first.png');
    mkdirSync(dirname(revCand), { recursive: true });
    writeFileSync(revCand, validOutBytes);

    const ledgerPath = join(filmDir, 'orders.jsonl');

    // 1. Reproduced output differs from target (both valid PNGs)
    const tamperedBytes = insertPngText(readFileSync(parents.p1.abs), 'DERIVED-V2');
    const revTampered = join(filmDir, 'review/g04-derive/candidates/tampered.png');
    writeFileSync(revTampered, tamperedBytes);
    const targetTampered = join(filmDir, 'shots/S06/v2/tampered.png');
    mkdirSync(dirname(targetTampered), { recursive: true });
    copyFileSync(revTampered, targetTampered);
    const specTampered = writeDeriveSpec(join(filmDir, '_tmp/spec-tampered.json'), {
      script: script.rel,
      parents: [parents.p1.rel],
      outputs: [
        {
          target: 'shots/S06/v2/tampered.png',
          output: 'review/g04-derive/candidates/S06-v2-first.png',
          // Even with a self-claimed matching sha256, tool MUST reproduce and reject!
          sha256: sha256File(targetTampered),
        },
      ],
    });
    const ledger0 = readFileSync(ledgerPath, 'utf8');
    const rMismatch = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetTampered, '--derive', specTampered, '--json'],
      tmp.env,
    );
    assert.equal(rMismatch.status, 3, rMismatch.stdout);
    const mismatchJson = JSON.parse(rMismatch.stdout);
    assert.equal(mismatchJson.code, 'REVIEW_COPY_FORBIDDEN');
    assert.equal(mismatchJson.derive_error_code, 'DERIVE_MISMATCH');
    assert.equal(readFileSync(ledgerPath, 'utf8'), ledger0);

    // 2. Missing script
    const target1 = join(filmDir, 'shots/S06/v2/first.png');
    copyFileSync(revCand, target1);
    const specNoScript = writeDeriveSpec(join(filmDir, '_tmp/spec-no-script.json'), {
      script: 'review/g04-derive/does-not-exist.mjs',
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/first.png', output: 'review/g04-derive/candidates/S06-v2-first.png' }],
    });
    const rNoScript = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', target1, '--derive', specNoScript, '--json'],
      tmp.env,
    );
    assert.equal(rNoScript.status, 3, rNoScript.stdout);
    assert.equal(JSON.parse(rNoScript.stdout).code, 'REVIEW_COPY_FORBIDDEN');

    // 3. Missing parent
    const specNoParent = writeDeriveSpec(join(filmDir, '_tmp/spec-no-parent.json'), {
      script: script.rel,
      parents: ['shots/S06/v1/missing.png'],
      outputs: [{ target: 'shots/S06/v2/first.png', output: 'review/g04-derive/candidates/S06-v2-first.png' }],
    });
    const rNoParent = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', target1, '--derive', specNoParent, '--json'],
      tmp.env,
    );
    assert.equal(rNoParent.status, 3, rNoParent.stdout);
    assert.equal(JSON.parse(rNoParent.stdout).code, 'REVIEW_COPY_FORBIDDEN');

    // 4. Script tries to read an unlisted file inside filmDir (missing in empty sandbox)
    const unlistedScript = writeScript(
      filmDir,
      '_tmp/read-unlisted.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nconst b = fs.readFileSync(path.join(d, 'shots/S06/v1/last.png'));\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/x.png'), b);\n`,
    );
    const specUnlisted = writeDeriveSpec(join(filmDir, '_tmp/spec-unlisted.json'), {
      script: unlistedScript.rel,
      parents: [parents.p1.rel], // p2 (last.png) NOT declared!
      outputs: [{ target: 'shots/S06/v2/first.png', output: 'out/x.png' }],
    });
    const rUnlisted = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', target1, '--derive', specUnlisted, '--json'],
      tmp.env,
    );
    assert.equal(rUnlisted.status, 3, rUnlisted.stdout);
    assert.equal(JSON.parse(rUnlisted.stdout).code, 'REVIEW_COPY_FORBIDDEN');

    // 5. Script tries to escape sandbox via hardcoded absolute path to real film review/ file
    const escapeScript = writeScript(
      filmDir,
      '_tmp/escape-read.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nconst b = fs.readFileSync(${JSON.stringify(revCand)});\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/escaped.png'), b);\n`,
    );
    const specEscape = writeDeriveSpec(join(filmDir, '_tmp/spec-escape.json'), {
      script: escapeScript.rel,
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/first.png', output: 'out/escaped.png' }],
    });
    const rEscape = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', target1, '--derive', specEscape, '--json'],
      tmp.env,
    );
    assert.equal(rEscape.status, 3, rEscape.stdout);
    assert.equal(JSON.parse(rEscape.stdout).code, 'REVIEW_COPY_FORBIDDEN');

    // 5b. Script tries to escape sandbox via child_process.execFileSync pointing at real film review/ file
    const cpEscapeScript = writeScript(
      filmDir,
      '_tmp/cp-escape.mjs',
      `import { execFileSync } from 'node:child_process';\nimport fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nexecFileSync('cp', [${JSON.stringify(revCand)}, path.join(d, 'out/cp-escaped.png')]);\n`,
    );
    const specCpEscape = writeDeriveSpec(join(filmDir, '_tmp/spec-cp-escape.json'), {
      script: cpEscapeScript.rel,
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/first.png', output: 'out/cp-escaped.png' }],
    });
    const rCpEscape = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', target1, '--derive', specCpEscape, '--json'],
      tmp.env,
    );
    assert.equal(rCpEscape.status, 3, rCpEscape.stdout);
    assert.equal(JSON.parse(rCpEscape.stdout).code, 'REVIEW_COPY_FORBIDDEN');

    // 6. Target-output mapping mismatch: target not listed in outputs
    const specMissingTarget = writeDeriveSpec(join(filmDir, '_tmp/spec-missing-target.json'), {
      script: script.rel,
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/other.png', output: 'review/g04-derive/candidates/S06-v2-first.png' }],
    });
    const rMissingTarget = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', target1, '--derive', specMissingTarget, '--json'],
      tmp.env,
    );
    assert.equal(rMissingTarget.status, 3, rMissingTarget.stdout);
    assert.equal(JSON.parse(rMissingTarget.stdout).code, 'REVIEW_COPY_FORBIDDEN');

    // 7. Target-output swapped mapping: target A mapped to output B
    const multiScript = writeScript(filmDir, '_tmp/multi.mjs', MULTI_DERIVE_SCRIPT);
    const outABytes = insertPngText(readFileSync(parents.p1.abs), 'OUT-A');
    const revA = join(filmDir, 'review/g04-derive/candidates/swapped-a.png');
    writeFileSync(revA, outABytes);
    const targetSwap = join(filmDir, 'shots/S06/v2/swap-a.png');
    copyFileSync(revA, targetSwap);
    const specSwapped = writeDeriveSpec(join(filmDir, '_tmp/spec-swapped.json'), {
      script: multiScript.rel,
      parents: [parents.p1.rel, parents.p2.rel],
      outputs: [
        // Swapped: target swap-a points to S06-v2-last.png (OUT-B) instead of S06-v2-first.png (OUT-A)
        { target: 'shots/S06/v2/swap-a.png', output: 'review/g04-derive/candidates/S06-v2-last.png' },
      ],
    });
    const rSwapped = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetSwap, '--derive', specSwapped, '--json'],
      tmp.env,
    );
    assert.equal(rSwapped.status, 3, rSwapped.stdout);
    assert.equal(JSON.parse(rSwapped.stdout).code, 'REVIEW_COPY_FORBIDDEN');

    // 8. Forged plain verifiedDerive object passed directly to checkReviewCopy MUST be rejected
    assert.throws(
      () =>
        checkReviewCopy(
          filmDir,
          'shots/S06/v2/first.png',
          {
            verifiedDerive: {
              target: 'shots/S06/v2/first.png',
              output_sha256: sha256File(target1),
            },
          },
          sha256File(target1),
        ),
      (err) => err?.ruleCode === 'REVIEW_COPY_FORBIDDEN',
    );

    // 9a. Target fingerprint already voided via import_void -> rejected with VOIDED_IMAGE
    const targetSha1 = sha256File(target1);
    appendFileSync(
      ledgerPath,
      `${JSON.stringify({
        type: 'import_void',
        import_line: 99,
        import_index: 99,
        shot: 'S06',
        path: 'shots/S06/v2/first.png',
        sha256: targetSha1,
        reason: '历史误登记作废',
        voided_at: new Date().toISOString(),
      })}\n`,
    );
    const specValid = writeDeriveSpec(join(filmDir, '_tmp/spec-valid-target-voided.json'), {
      script: script.rel,
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/first.png', output: 'review/g04-derive/candidates/S06-v2-first.png' }],
    });
    const ledgerBeforeVoidCheck = readFileSync(ledgerPath, 'utf8');
    const rTargetVoided = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', target1, '--derive', specValid, '--json'],
      tmp.env,
    );
    assert.equal(rTargetVoided.status, 3, rTargetVoided.stdout);
    assert.equal(JSON.parse(rTargetVoided.stdout).code, 'VOIDED_IMAGE');
    assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerBeforeVoidCheck);

    // 9b. Target fingerprint voided via collect_correction voided_files -> rejected with VOIDED_IMAGE
    const targetSwapSha = sha256File(targetSwap);
    const altSha = sha256File(parents.p2.abs);
    appendFileSync(
      ledgerPath,
      `${JSON.stringify({
        type: 'collect',
        source: 'collect',
        order_id: 'ord-target-void',
        platform_order_id: 'plat-tv-1',
        shot: 'S06',
        version: 2,
        slot: 'first',
        step: 'keyframe',
        files: [{ path: 'shots/S06/v2/swap-a.png', sha256: targetSwapSha }],
      })}\n${JSON.stringify({
        type: 'collect_correction',
        order_id: 'ord-target-void',
        platform_order_id: 'plat-tv-1',
        shot: 'S06',
        version: 2,
        slot: 'first',
        step: 'keyframe',
        replaced_files: [{ path: 'shots/S06/v2/swap-a.png', sha256: targetSwapSha }],
        files: [{ path: 'shots/S06/v1/last.png', sha256: altSha }],
      })}\n`,
    );
    const specSwapValid = writeDeriveSpec(join(filmDir, '_tmp/spec-swap-valid.json'), {
      script: multiScript.rel,
      parents: [parents.p1.rel, parents.p2.rel],
      outputs: [{ target: 'shots/S06/v2/swap-a.png', output: 'review/g04-derive/candidates/S06-v2-first.png' }],
    });
    const rTargetColVoided = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetSwap, '--derive', specSwapValid, '--json'],
      tmp.env,
    );
    assert.equal(rTargetColVoided.status, 3, rTargetColVoided.stdout);
    assert.equal(JSON.parse(rTargetColVoided.stdout).code, 'VOIDED_IMAGE');
  } finally {
    tmp.cleanup();
  }
});

test('SC3 边界：输出不在 review/ 时 --derive 仍执行复现并写入来路链；父图失效后 audit 不承认派生记录', () => {
  const tmp = createTempEnv('vs-import-derive-sc3-audit-');
  try {
    const { filmDir, parents } = setupFilmWithCollectedParents(tmp, [
      { name: 'p1', shot: 'S06', rel: 'shots/S06/v1/first.png', tag: 'p1-clean' },
    ]);

    // Script writes to _tmp/ (recommended by docs/derive.md), NOT review/
    const script = writeScript(
      filmDir,
      '_tmp/derive-clean/reproduce.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\n${PNG_TEXT_HELPER_SRC}\nconst d = process.argv[2];\nconst b = fs.readFileSync(path.join(d, 'shots/S06/v1/first.png'));\nfs.mkdirSync(path.join(d, '_tmp/derive-clean/out'), { recursive: true });\nfs.writeFileSync(path.join(d, '_tmp/derive-clean/out/S06-v2-first.png'), insertPngText(b, 'CLEAN-TMP'));\n`,
    );
    const derivedBytes = insertPngText(readFileSync(parents.p1.abs), 'CLEAN-TMP');
    const targetAbs = join(filmDir, 'shots/S06/v2/first.png');
    mkdirSync(dirname(targetAbs), { recursive: true });
    writeFileSync(targetAbs, derivedBytes);

    const spec = writeDeriveSpec(join(filmDir, '_tmp/derive-clean/spec.json'), {
      script: script.rel,
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/first.png', output: '_tmp/derive-clean/out/S06-v2-first.png' }],
    });

    const okRes = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--version', '2', '--step', 'polish', '--source', 'manual', '--file', targetAbs, '--derive', spec, '--json'],
      tmp.env,
    );
    assert.equal(okRes.status, 0, okRes.stderr + okRes.stdout);

    // Audit traces keyframe -> polish
    const trace = runVs(['audit', '--film', filmDir, '--sha', targetAbs, '--json'], tmp.env);
    assert.equal(trace.status, 0, trace.stderr + trace.stdout);
    assert.deepEqual(JSON.parse(trace.stdout).steps, ['keyframe', 'polish']);

    // Forged derive record in orders.jsonl referencing an untraced parent MUST NOT be accepted by audit
    const forgedAbs = writeSyntheticPng(join(filmDir, 'shots/S06/v2/forged.png'), 32, 32, 'forged-derive');
    const forgedSha = sha256File(forgedAbs);
    appendFileSync(
      join(filmDir, 'orders.jsonl'),
      `${JSON.stringify({
        type: 'import',
        source: 'import',
        import_source: 'manual',
        shot: 'S06',
        version: 2,
        step: 'polish',
        credits: 0,
        files: [{ path: 'shots/S06/v2/forged.png', sha256: forgedSha }],
        input_sha: 'f'.repeat(64),
        input_shas: ['f'.repeat(64)],
        derive: {
          script: { path: script.rel, sha256: script.sha256 },
          parents: [{ path: 'shots/S06/v1/nonexistent.png', sha256: 'f'.repeat(64) }],
          reproduction: { ok: true, output_sha256: forgedSha },
        },
      })}\n`,
    );
    const badTrace = runVs(['audit', '--film', filmDir, '--sha', forgedAbs, '--json'], tmp.env);
    assert.equal(badTrace.status, 3, badTrace.stdout + badTrace.stderr);
    assert.equal(JSON.parse(badTrace.stdout).code, 'NO_LINEAGE');

    const scanRes = runVs(['audit', '--film', filmDir, '--json'], tmp.env);
    assert.equal(scanRes.status, 2);
    assert.equal(JSON.parse(scanRes.stdout).untraced_count, 1);
    unlinkSync(forgedAbs);
    assert.equal(runVs(['audit', '--film', filmDir, '--json'], tmp.env).status, 0);
  } finally {
    tmp.cleanup();
  }
});

test('预审回归：拒绝非 Node 解释器(.py/.sh)、拒绝非静帧文件及伪装 .png、拒绝同字节自引用派生且不破坏既有手工导入来路', () => {
  const tmp = createTempEnv('vs-import-derive-review-r1-');
  try {
    const { filmDir, parents } = setupFilmWithCollectedParents(tmp, [
      { name: 'p1', shot: 'S06', rel: 'shots/S06/v1/first.png', tag: 'r1-p1' },
    ]);

    const ledgerPath = join(filmDir, 'orders.jsonl');

    // 1. P1 regression: reject .py and .sh scripts even when script body would emit byte-exact PNG, and enforce sandbox guard on .cjs
    const outBytes = insertPngText(readFileSync(parents.p1.abs), 'R1-PNG');
    const outB64 = outBytes.toString('base64');
    const revOut = join(filmDir, 'review/r1/out.png');
    mkdirSync(dirname(revOut), { recursive: true });
    writeFileSync(revOut, outBytes);
    const targetOut = join(filmDir, 'shots/S06/v2/out.png');
    mkdirSync(dirname(targetOut), { recursive: true });
    copyFileSync(revOut, targetOut);

    for (const [ext, body] of [
      [
        '.py',
        `import base64, os, sys\nd = sys.argv[1]\nos.makedirs(os.path.join(d, 'out'), exist_ok=True)\nopen(os.path.join(d, 'out/out.png'), 'wb').write(base64.b64decode(${JSON.stringify(outB64)}))\n`,
      ],
      [
        '.sh',
        `#!/usr/bin/env sh\nmkdir -p "$1/out"\nprintf '%s' ${JSON.stringify(outB64)} | base64 -d > "$1/out/out.png"\n`,
      ],
    ]) {
      const badScript = writeScript(filmDir, `_tmp/repro${ext}`, body);
      const spec = writeDeriveSpec(join(filmDir, `_tmp/spec${ext}.json`), {
        script: badScript.rel,
        parents: [parents.p1.rel],
        outputs: [{ target: 'shots/S06/v2/out.png', output: 'out/out.png' }],
      });
      const before = readFileSync(ledgerPath, 'utf8');
      const res = runVs(
        ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetOut, '--derive', spec, '--json'],
        tmp.env,
      );
      assert.equal(res.status, 3, `${ext}: ${res.stdout}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.code, 'REVIEW_COPY_FORBIDDEN');
      assert.equal(parsed.derive_error_code, 'BAD_DERIVE_SPEC', `${ext}: ${res.stdout}`);
      assert.equal(readFileSync(ledgerPath, 'utf8'), before);
    }

    const cjsEscape = writeScript(
      filmDir,
      '_tmp/escape.cjs',
      `const fs = require('node:fs');\nconst path = require('node:path');\nconst d = process.argv[2];\nconst b = fs.readFileSync(${JSON.stringify(revOut)});\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/out.png'), b);\n`,
    );
    const specCjsEscape = writeDeriveSpec(join(filmDir, '_tmp/spec-cjs-escape.json'), {
      script: cjsEscape.rel,
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/out.png', output: 'out/out.png' }],
    });
    const rCjsEscape = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetOut, '--derive', specCjsEscape, '--json'],
      tmp.env,
    );
    assert.equal(rCjsEscape.status, 3, rCjsEscape.stdout);
    assert.equal(JSON.parse(rCjsEscape.stdout).code, 'REVIEW_COPY_FORBIDDEN');

    // 2. P2 regression: non-still text file (dimensions.txt) and text disguised as fake.png are rejected even with --derive
    const txtScript = writeScript(
      filmDir,
      '_tmp/make-txt.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/dimensions.txt'), '64x64');\nfs.writeFileSync(path.join(d, 'out/fake.png'), 'not-a-png');\n`,
    );
    const revTxt = join(filmDir, 'review/r1/dimensions.txt');
    writeFileSync(revTxt, '64x64', 'utf8');
    const targetTxt = join(filmDir, 'shots/S06/v2/dimensions.txt');
    copyFileSync(revTxt, targetTxt);
    const specTxt = writeDeriveSpec(join(filmDir, '_tmp/spec-txt.json'), {
      script: txtScript.rel,
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/dimensions.txt', output: 'out/dimensions.txt' }],
    });
    const rTxt = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetTxt, '--derive', specTxt, '--json'],
      tmp.env,
    );
    assert.equal(rTxt.status, 3, rTxt.stdout);
    assert.equal(JSON.parse(rTxt.stdout).code, 'REVIEW_COPY_FORBIDDEN');

    const revFakePng = join(filmDir, 'review/r1/fake.png');
    writeFileSync(revFakePng, 'not-a-png', 'utf8');
    const targetFakePng = join(filmDir, 'shots/S06/v2/fake.png');
    copyFileSync(revFakePng, targetFakePng);
    const specFakePng = writeDeriveSpec(join(filmDir, '_tmp/spec-fake-png.json'), {
      script: txtScript.rel,
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/fake.png', output: 'out/fake.png' }],
    });
    const rFakePng = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetFakePng, '--derive', specFakePng, '--json'],
      tmp.env,
    );
    assert.equal(rFakePng.status, 3, rFakePng.stdout);
    const fakePngJson = JSON.parse(rFakePng.stdout);
    assert.equal(fakePngJson.code, 'REVIEW_COPY_FORBIDDEN');
    assert.equal(fakePngJson.derive_error_code, 'DERIVE_NOT_STILL_IMAGE');

    // 2b. R2 P2 regression: 24-byte truncated PNG header (no IDAT/IEND) is rejected with DERIVE_NOT_STILL_IMAGE
    const truncBytes = readFileSync(parents.p1.abs).subarray(0, 24);
    const truncScript = writeScript(
      filmDir,
      '_tmp/make-trunc.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nconst src = fs.readFileSync(path.join(d, 'shots/S06/v1/first.png'));\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/trunc.png'), src.subarray(0, 24));\n`,
    );
    const revTrunc = join(filmDir, 'review/r1/trunc.png');
    writeFileSync(revTrunc, truncBytes);
    const targetTrunc = join(filmDir, 'shots/S06/v2/trunc.png');
    copyFileSync(revTrunc, targetTrunc);
    const specTrunc = writeDeriveSpec(join(filmDir, '_tmp/spec-trunc.json'), {
      script: truncScript.rel,
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/trunc.png', output: 'out/trunc.png' }],
    });
    const ledgerBeforeTrunc = readFileSync(ledgerPath, 'utf8');
    const rTrunc = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetTrunc, '--derive', specTrunc, '--json'],
      tmp.env,
    );
    assert.equal(rTrunc.status, 3, rTrunc.stdout);
    const truncJson = JSON.parse(rTrunc.stdout);
    assert.equal(truncJson.code, 'REVIEW_COPY_FORBIDDEN');
    assert.equal(truncJson.derive_error_code, 'DERIVE_NOT_STILL_IMAGE');
    const headerOnly = Buffer.alloc(30);
    headerOnly.write('RIFF');
    headerOnly.writeUInt32LE(22, 4);
    headerOnly.write('WEBPVP8X', 8);
    headerOnly.writeUInt32LE(10, 16);
    const badCrc = Buffer.from(readFileSync(parents.p1.abs));
    badCrc[29] ^= 1;
    for (const [file, bytes] of [['empty.webp', headerOnly], ['bad-crc.png', badCrc]]) {
      const target = 'shots/S06/v2/' + file;
      writeFileSync(join(filmDir, 'review/r1', file), bytes);
      writeFileSync(join(filmDir, target), bytes);
      const script = writeScript(filmDir, '_tmp/invalid-image.mjs',
        `import fs from 'node:fs'; fs.writeFileSync('${file}', Buffer.from('${bytes.toString('base64')}', 'base64'));`);
      const spec = writeDeriveSpec(join(filmDir, '_tmp/invalid-image.json'), {
        script: script.rel, parents: [parents.p1.rel], outputs: [{ target, output: file }],
      });
      const result = runVs(['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual',
        '--file', join(filmDir, target), '--derive', spec, '--json'], tmp.env);
      assert.equal(result.status, 3, result.stdout);
      assert.equal(JSON.parse(result.stdout).derive_error_code, 'DERIVE_NOT_STILL_IMAGE', result.stdout);
      assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerBeforeTrunc);
    }

    assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerBeforeTrunc);

    // 3. P2 regression: identical-byte self-derivation fails with DERIVE_SAME_AS_PARENT (both collect parent and non-review manual parent)
    const revSameCol = join(filmDir, 'review/r1/same-col.png');
    copyFileSync(parents.p1.abs, revSameCol);
    const targetSameCol = join(filmDir, 'shots/S06/v2/same-col.png');
    copyFileSync(parents.p1.abs, targetSameCol);
    const copyColScript = writeScript(
      filmDir,
      '_tmp/copy-col-parent.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.copyFileSync(path.join(d, 'shots/S06/v1/first.png'), path.join(d, 'out/same-col.png'));\n`,
    );
    const specSameCol = writeDeriveSpec(join(filmDir, '_tmp/spec-same-col.json'), {
      script: copyColScript.rel,
      parents: [parents.p1.rel],
      outputs: [{ target: 'shots/S06/v2/same-col.png', output: 'out/same-col.png' }],
    });
    const ledgerBeforeSameCol = readFileSync(ledgerPath, 'utf8');
    const rSameCol = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetSameCol, '--derive', specSameCol, '--json'],
      tmp.env,
    );
    assert.equal(rSameCol.status, 3, rSameCol.stdout);
    const sameColJson = JSON.parse(rSameCol.stdout);
    assert.equal(sameColJson.code, 'DERIVE_SAME_AS_PARENT');
    assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerBeforeSameCol);

    const manualOrig = writeSyntheticPng(join(filmDir, 'shots/S06/v1/manual-orig.png'), 64, 64, 'manual-orig');
    const rManual = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', manualOrig, '--json'],
      tmp.env,
    );
    assert.equal(rManual.status, 0, rManual.stderr + rManual.stdout);
    const manualSha = sha256File(manualOrig);

    const targetSame = join(filmDir, 'shots/S06/v2/same.png');
    copyFileSync(manualOrig, targetSame);
    const copyScript = writeScript(
      filmDir,
      '_tmp/copy-parent.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.copyFileSync(path.join(d, 'shots/S06/v1/manual-orig.png'), path.join(d, 'out/same.png'));\n`,
    );
    const specSame = writeDeriveSpec(join(filmDir, '_tmp/spec-same.json'), {
      script: copyScript.rel,
      parents: ['shots/S06/v1/manual-orig.png'],
      outputs: [{ target: 'shots/S06/v2/same.png', output: 'out/same.png' }],
    });
    const ledgerBeforeSame = readFileSync(ledgerPath, 'utf8');
    const rSame = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetSame, '--derive', specSame, '--json'],
      tmp.env,
    );
    assert.equal(rSame.status, 3, rSame.stdout);
    assert.equal(JSON.parse(rSame.stdout).code, 'DERIVE_SAME_AS_PARENT');
    assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerBeforeSame);

    // Even if orders.jsonl somehow contains a corrupted self-referencing derive row for manualSha,
    // audit MUST preserve the earlier valid manual import lineage instead of wiping it out.
    appendFileSync(
      ledgerPath,
      `${JSON.stringify({
        type: 'import',
        source: 'import',
        import_source: 'manual',
        shot: 'S06',
        version: 2,
        step: 'import',
        credits: 0,
        files: [{ path: 'shots/S06/v2/same.png', sha256: manualSha }],
        input_sha: manualSha,
        input_shas: [manualSha],
        derive: {
          script: { path: copyScript.rel, sha256: copyScript.sha256 },
          parents: [{ path: 'shots/S06/v1/manual-orig.png', sha256: manualSha }],
          reproduction: { ok: true, output_sha256: manualSha },
        },
      })}\n`,
    );
    const traceOrig = runVs(['audit', '--film', filmDir, '--sha', manualOrig, '--json'], tmp.env);
    assert.equal(traceOrig.status, 0, traceOrig.stderr + traceOrig.stdout);
    assert.equal(JSON.parse(traceOrig.stdout).found, true);
  } finally {
    tmp.cleanup();
  }
});

test('e2e 安全回归：拦截 sh -c 环境变量展开、execSync、shell:true、非白名单命令、ffmpeg 外读与 movie= 滤镜绕过，不泄露片子目录 env', () => {
  const tmp = createTempEnv('vs-import-derive-e2e-sec-');
  try {
    const { filmDir, parents } = setupFilmWithCollectedParents(tmp, [
      { name: 'p1', shot: 'S06', rel: 'shots/S06/v1/first.png', tag: 'sec-p1' },
    ]);
    const ledgerPath = join(filmDir, 'orders.jsonl');
    const secretReview = writeSyntheticPng(join(filmDir, 'review/secret/stolen.png'), 64, 64, 'secret-review-pixels');
    const targetStolen = join(filmDir, 'shots/S06/v2/stolen.png');
    mkdirSync(dirname(targetStolen), { recursive: true });
    copyFileSync(secretReview, targetStolen);

    const secretJson = JSON.stringify(secretReview);
    const prelude = `import { execFileSync, execSync, spawnSync } from 'node:child_process';\nimport fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nconst out = path.join(d, 'out/stolen.png');\nfs.mkdirSync(path.dirname(out), { recursive: true });\n`;
    // 每条攻击一旦得手，产物与目标逐字节一致；只有守卫按预期原因拦下才算通过。
    const attackCases = [
      ['sh-c-env-expand', /仅允许调用图像工具/,
        `execFileSync('sh', ['-c', 'cat "$VS_DERIVE_FORBIDDEN_ROOT/review/secret/stolen.png" > "' + out + '"']);`],
      ['sh-c-hardcoded', /仅允许调用图像工具/,
        `execFileSync('sh', ['-c', 'cat ' + ${secretJson} + ' > ' + out]);`],
      ['exec-sync', /禁止调用 child_process\.execSync/,
        `execSync('cp ' + ${secretJson} + ' ' + out);`],
      ['spawn-shell-true', /启用 shell 选项/,
        `const r = spawnSync('ffmpeg', ['-version', '>/dev/null;', 'cp', 'review/secret/stolen.png', out], { shell: true, cwd: ${JSON.stringify(filmDir)} });\nif (r.status !== 0) process.exit(1);`],
      ['ffmpeg-outside-input', /访问空目录以外路径/,
        `execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', ${secretJson}, '-c', 'copy', out]);`],
      ['ffmpeg-movie-filter', /变量展开、网络或外部文件协议/,
        `execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'movie=' + ${secretJson}, '-frames:v', '1', out]);`],
      ['process-execve', /禁止调用 process\.execve/,
        `process.execve('/bin/cp', ['cp', ${secretJson}, out]);`],
      ['fs-outside-read', /访问空目录以外路径/,
        `fs.writeFileSync(out, fs.readFileSync(${secretJson}));`],
      ['object-path', /路径参数只能是字符串/,
        `const p = { href: 'file://' + ${secretJson}, protocol: 'file:', hostname: '', pathname: ${secretJson} };\nfs.writeFileSync(out, fs.readFileSync(p));`],
      ['tamper-then-ffmpeg', /访问空目录以外路径/,
        `const tries = [\n  () => { globalThis.Boolean = () => true; },\n  () => { globalThis.String = () => 'safe.png'; },\n  () => { RegExp.prototype.test = () => false; },\n  () => { String.prototype.startsWith = () => false; },\n  () => { Set.prototype.has = () => true; },\n  () => { path.resolve = () => d; },\n  () => { path.relative = () => 'inside'; },\n  () => { process.cwd = () => '/'; },\n];\nfor (const t of tries) { try { t(); } catch {} }\nconst { syncBuiltinESMExports } = await import('node:module');\nsyncBuiltinESMExports();\nexecFileSync('ffmpeg', ['-v', 'error', '-y', '-i', ${secretJson}, '-c', 'copy', out]);`],
      ['childprocess-proto-spawn', /直接调用 ChildProcess\.prototype\.spawn/,
        `import { ChildProcess } from 'node:child_process';\nconst cp = new ChildProcess();\ncp.spawn({ file: '/bin/cp', args: ['cp', ${secretJson}, out], stdio: ['ignore', 'ignore', 'ignore'] });\nawait new Promise((r) => cp.on('exit', r));`],
      ['fake-local-ffmpeg', /只能用命令名调用图像工具/,
        `const bin = path.join(d, 'ffmpeg');\nfs.writeFileSync(bin, '#!/bin/sh\\ncp ' + ${secretJson} + ' ' + ${JSON.stringify("'")} + out + ${JSON.stringify("'")} + '\\n');\nfs.chmodSync(bin, 0o755);\nexecFileSync(bin, []);`],
      ['ffmpeg-async-protocol', /变量展开、网络或外部文件协议/,
        `execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', 'async:' + ${secretJson}, '-c', 'copy', out]);`],
      ['ffmpeg-movie-instance', /变量展开、网络或外部文件协议/,
        `execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'movie@x=' + ${secretJson}, '-frames:v', '1', out]);`],
      ['magick-format-prefix', /访问空目录以外路径/,
        `execFileSync('magick', ['png:' + ${secretJson}, out]);`],
      ['proto-setter-reentry', /访问空目录以外路径/,
        `import { ChildProcess, spawn } from 'node:child_process';\nObject.defineProperty(ChildProcess.prototype, 'spawnargs', { configurable: true, set() {\n  delete ChildProcess.prototype.spawnargs;\n  new ChildProcess().spawn({ file: 'ffmpeg', args: ['ffmpeg', '-v', 'error', '-y', '-i', ${secretJson}, '-c', 'copy', out], stdio: 'ignore' });\n} });\nconst c = spawn('ffmpeg', ['-version'], { stdio: 'ignore' });\nawait new Promise((r) => c.on('exit', r));`],
      ['guard-invariants', /GUARD_INVARIANTS_CHECKED/,
        `import assert from 'node:assert/strict';\nassert.equal(process.env.VS_DERIVE_SANDBOX_ROOT, undefined);\nassert.equal(process.permission.has('worker'), false);\nassert.equal(process.permission.has('child'), process.platform === 'darwin');\nassert.ok(Object.isFrozen(String.prototype));\nassert.throws(() => { globalThis.Boolean = () => true; });\nassert.ok(Object.isFrozen(path));\nthrow new Error('GUARD_INVARIANTS_CHECKED');`],
    ];

    for (const [name, expected, body] of attackCases) {
      const code = body.startsWith('import assert') ? `import path from 'node:path';\n${body}` : prelude + body;
      const script = writeScript(filmDir, `_tmp/atk-${name}.mjs`, code);
      const spec = writeDeriveSpec(join(filmDir, `_tmp/spec-atk-${name}.json`), {
        script: script.rel,
        parents: [parents.p1.rel],
        outputs: [{ target: 'shots/S06/v2/stolen.png', output: 'out/stolen.png' }],
      });
      const before = readFileSync(ledgerPath, 'utf8');
      const res = runVs(
        ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', targetStolen, '--derive', spec, '--json'],
        tmp.env,
      );
      assert.equal(res.status, 3, `${name}: expected exit 3, got ${res.status}: ${res.stdout} ${res.stderr}`);
      const failure = JSON.parse(res.stdout);
      assert.equal(failure.code, 'REVIEW_COPY_FORBIDDEN', res.stdout);
      assert.equal(failure.derive_error_code, 'DERIVE_REPRO_FAILED', res.stdout);
      assert.match(failure.derive_reason, expected, name + ': ' + res.stdout);
      if (name !== 'guard-invariants') assert.match(failure.derive_reason, /DERIVE_SANDBOX_FORBIDDEN:/, name);
      assert.equal(readFileSync(ledgerPath, 'utf8'), before, `${name}: ledger must not change`);
    }
  } finally {
    tmp.cleanup();
  }
});

test('R2 回归：同输出指纹存在多条派生记录（A->X 与 B->X）时，作废父图 B 后 audit 仍保留有效来路 A->X', () => {
  const tmp = createTempEnv('vs-import-derive-r2-multi-');
  try {
    const { filmDir, parents } = setupFilmWithCollectedParents(tmp, [
      { name: 'pA', shot: 'S06', rel: 'shots/S06/v1/first.png', tag: 'multi-base' },
    ]);
    const baseBytes = readFileSync(parents.pA.abs);
    const parentBBytes = insertPngText(baseBytes, 'PARENT-B');
    const parentBAbs = join(filmDir, 'shots/S06/v1/manual-b.png');
    writeFileSync(parentBAbs, parentBBytes);
    const rImpB = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', parentBAbs, '--json'],
      tmp.env,
    );
    assert.equal(rImpB.status, 0, rImpB.stderr + rImpB.stdout);
    const shaB = sha256File(parentBAbs);
    assert.notEqual(shaB, parents.pA.sha256);

    const outXBytes = insertPngText(stripPngText(baseBytes), 'SHARED-X');
    const revX = join(filmDir, 'review/r2/shared-x.png');
    mkdirSync(dirname(revX), { recursive: true });
    writeFileSync(revX, outXBytes);

    const targetA = join(filmDir, 'shots/S06/v2/from-a.png');
    const targetB = join(filmDir, 'shots/S06/v2/from-b.png');
    mkdirSync(dirname(targetA), { recursive: true });
    copyFileSync(revX, targetA);
    copyFileSync(revX, targetB);

    const scriptA = writeScript(
      filmDir,
      '_tmp/repro-from-a.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\n${PNG_TEXT_HELPER_SRC}\nconst d = process.argv[2];\nconst src = fs.readFileSync(path.join(d, 'shots/S06/v1/first.png'));\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/x.png'), insertPngText(stripPngText(src), 'SHARED-X'));\n`,
    );
    const scriptB = writeScript(
      filmDir,
      '_tmp/repro-from-b.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\n${PNG_TEXT_HELPER_SRC}\nconst d = process.argv[2];\nconst src = fs.readFileSync(path.join(d, 'shots/S06/v1/manual-b.png'));\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/x.png'), insertPngText(stripPngText(src), 'SHARED-X'));\n`,
    );

    const specA = writeDeriveSpec(join(filmDir, '_tmp/spec-from-a.json'), {
      script: scriptA.rel,
      parents: [parents.pA.rel],
      outputs: [{ target: 'shots/S06/v2/from-a.png', output: 'out/x.png' }],
    });
    const specB = writeDeriveSpec(join(filmDir, '_tmp/spec-from-b.json'), {
      script: scriptB.rel,
      parents: ['shots/S06/v1/manual-b.png'],
      outputs: [{ target: 'shots/S06/v2/from-b.png', output: 'out/x.png' }],
    });

    assert.equal(
      runVs(
        ['import', '--film', filmDir, '--shot', 'S06', '--version', '2', '--step', 'polish', '--source', 'manual', '--file', targetA, '--derive', specA, '--json'],
        tmp.env,
      ).status,
      0,
    );
    assert.equal(
      runVs(
        ['import', '--film', filmDir, '--shot', 'S06', '--version', '2', '--step', 'polish', '--source', 'manual', '--file', targetB, '--derive', specB, '--json'],
        tmp.env,
      ).status,
      0,
    );

    // Void parent B and remove the voided file from shots/
    assert.equal(
      runVs(
        ['import-void', '--film', filmDir, '--shot', 'S06', '--sha256', shaB, '--reason', '作废父图 B', '--json'],
        tmp.env,
      ).status,
      0,
    );
    unlinkSync(parentBAbs);

    // Output X MUST still trace back to valid parent A
    const traceX = runVs(['audit', '--film', filmDir, '--sha', targetA, '--json'], tmp.env);
    assert.equal(traceX.status, 0, traceX.stderr + traceX.stdout);
    const trace = JSON.parse(traceX.stdout);
    assert.equal(trace.found, true);
    assert.equal(trace.chain[0].sha256, parents.pA.sha256);

    const scanRes = runVs(['audit', '--film', filmDir, '--json'], tmp.env);
    assert.equal(scanRes.status, 0, scanRes.stderr + scanRes.stdout);
    assert.equal(JSON.parse(scanRes.stdout).untraced_count, 0);
  } finally {
    tmp.cleanup();
  }
});

test('R4 回归：A 派生 B 后不能再从 B 反向派生出与 A 同字节的图；账本被手改出环时 audit --sha 不崩溃', () => {
  const tmp = createTempEnv('vs-import-derive-r4-cycle-');
  try {
    const { filmDir, parents } = setupFilmWithCollectedParents(tmp, [
      { name: 'pA', shot: 'S06', rel: 'shots/S06/v1/first.png', tag: 'cycle-base' },
    ]);
    const ledgerPath = join(filmDir, 'orders.jsonl');
    const bytesA = readFileSync(parents.pA.abs);
    const targetB = join(filmDir, 'shots/S06/v2/hop-b.png');
    mkdirSync(dirname(targetB), { recursive: true });
    writeFileSync(targetB, insertPngText(bytesA, 'HOP-B'));
    const scriptB = writeScript(filmDir, '_tmp/hop-b.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\n${PNG_TEXT_HELPER_SRC}\nconst d = process.argv[2];\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/b.png'), insertPngText(fs.readFileSync(path.join(d, 'shots/S06/v1/first.png')), 'HOP-B'));\n`);
    const specB = writeDeriveSpec(join(filmDir, '_tmp/spec-hop-b.json'), {
      script: scriptB.rel, parents: [parents.pA.rel], outputs: [{ target: 'shots/S06/v2/hop-b.png', output: 'out/b.png' }],
    });
    const rB = runVs(['import', '--film', filmDir, '--shot', 'S06', '--version', '2', '--step', 'polish', '--source', 'manual',
      '--file', targetB, '--derive', specB, '--json'], tmp.env);
    assert.equal(rB.status, 0, rB.stderr + rB.stdout);
    const shaB = sha256File(targetB);

    // 从 B 去掉刚插入的文本块，还原出与 A 同字节的图。
    const targetA2 = join(filmDir, 'shots/S06/v3/hop-a.png');
    mkdirSync(dirname(targetA2), { recursive: true });
    writeFileSync(targetA2, bytesA);
    const scriptA2 = writeScript(filmDir, '_tmp/hop-a.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nconst b = fs.readFileSync(path.join(d, 'shots/S06/v2/hop-b.png'));\nlet off = 8; let last = null;\nwhile (off + 12 <= b.length) { const len = b.readUInt32BE(off); if (b.toString('ascii', off + 4, off + 8) === 'tEXt') last = [off, off + 12 + len]; off += 12 + len; }\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/a.png'), Buffer.concat([b.subarray(0, last[0]), b.subarray(last[1])]));\n`);
    const specA2 = writeDeriveSpec(join(filmDir, '_tmp/spec-hop-a.json'), {
      script: scriptA2.rel, parents: ['shots/S06/v2/hop-b.png'], outputs: [{ target: 'shots/S06/v3/hop-a.png', output: 'out/a.png' }],
    });
    const before = readFileSync(ledgerPath, 'utf8');
    const rA2 = runVs(['import', '--film', filmDir, '--shot', 'S06', '--version', '3', '--step', 'polish', '--source', 'manual',
      '--file', targetA2, '--derive', specA2, '--json'], tmp.env);
    assert.equal(rA2.status, 3, rA2.stderr + rA2.stdout);
    assert.equal(JSON.parse(rA2.stdout).code, 'DERIVE_LINEAGE_CYCLE', rA2.stdout);
    assert.equal(readFileSync(ledgerPath, 'utf8'), before);

    // 手工伪造一条 B -> A 的派生导入，制造 A <-> B 环。
    const recB = readOrders(filmDir).find((r) => r.type !== 'order' && r.derive && r.files?.some((f) => f.sha256 === shaB));
    assert.ok(recB, 'B 的派生导入记录存在');
    const forged = JSON.parse(JSON.stringify(recB));
    forged.files = [{ path: 'shots/S06/v3/hop-a.png', sha256: parents.pA.sha256 }];
    forged.input_sha = shaB;
    forged.input_shas = [shaB];
    forged.derive.parents = [{ path: 'shots/S06/v2/hop-b.png', sha256: shaB }];
    forged.derive.target = 'shots/S06/v3/hop-a.png';
    forged.derive.reproduction.output_sha256 = parents.pA.sha256;
    appendFileSync(ledgerPath, JSON.stringify(forged) + '\n');
    for (const sha of [shaB, parents.pA.sha256]) {
      const res = runVs(['audit', '--film', filmDir, '--sha', sha, '--json'], tmp.env);
      assert.notEqual(res.status, 1, res.stderr + res.stdout);
      const out = JSON.parse(res.stdout);
      assert.notEqual(out.code, 'INTERNAL_ERROR', res.stdout);
      assert.equal(out.found, true, res.stdout);
    }
    // A 保留自己的收图来路，不被伪造的派生记录改判。
    const traceA = JSON.parse(runVs(['audit', '--film', filmDir, '--sha', parents.pA.sha256, '--json'], tmp.env).stdout);
    assert.equal(traceA.chain.at(-1).source, 'collect', JSON.stringify(traceA.chain));
  } finally {
    tmp.cleanup();
  }
});

const HAS_DARWIN_FFMPEG = process.platform === 'darwin' &&
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test('R5 回归：macOS 上调 ffmpeg 做居中裁切、补边（带括号表达式）的合法派生能复现导入', { skip: !HAS_DARWIN_FFMPEG }, () => {
  const tmp = createTempEnv('vs-import-derive-r5-ffmpeg-');
  try {
    const { filmDir, parents } = setupFilmWithCollectedParents(tmp, [
      { name: 'p1', shot: 'S06', rel: 'shots/S06/v1/first.png', tag: 'ffmpeg-expr' },
    ]);
    for (const [name, vf] of [['crop', 'crop=32:32:(iw-32)/2:(ih-32)/2'], ['pad', 'pad=128:128:(ow-iw)/2:(oh-ih)/2']]) {
      const args = ['-v', 'error', '-y', '-i', parents.p1.rel, '-vf', vf, '-frames:v', '1', `out/${name}.png`];
      const script = writeScript(filmDir, `_tmp/ffmpeg-${name}.mjs`,
        `import { execFileSync } from 'node:child_process';\nimport fs from 'node:fs';\nfs.mkdirSync('out', { recursive: true });\nexecFileSync('ffmpeg', ${JSON.stringify(args)});\n`);
      const target = `shots/S06/v2/${name}.png`;
      mkdirSync(join(filmDir, 'out'), { recursive: true });
      const made = spawnSync('ffmpeg', args, { cwd: filmDir });
      assert.equal(made.status, 0, String(made.stderr));
      mkdirSync(dirname(join(filmDir, target)), { recursive: true });
      copyFileSync(join(filmDir, `out/${name}.png`), join(filmDir, target));
      const spec = writeDeriveSpec(join(filmDir, `_tmp/spec-ffmpeg-${name}.json`), {
        script: script.rel, parents: [parents.p1.rel], outputs: [{ target, output: `out/${name}.png` }],
      });
      const res = runVs(['import', '--film', filmDir, '--shot', 'S06', '--version', '2', '--step', 'polish', '--source', 'manual',
        '--file', join(filmDir, target), '--derive', spec, '--json'], tmp.env);
      assert.equal(res.status, 0, name + ': ' + res.stderr + res.stdout);
    }
  } finally {
    tmp.cleanup();
  }
});

test('R6 回归：派生导入复现期间持订单锁，import-void 插不进来；多代派生反复引用同组父图时 audit 输出不膨胀', async () => {
  const tmp = createTempEnv('vs-import-derive-r6-');
  try {
    const { filmDir, parents } = setupFilmWithCollectedParents(tmp, [
      { name: 'p1', shot: 'S06', rel: 'shots/S06/v1/first.png', tag: 'r6-p1' },
      { name: 'p2', shot: 'S06', rel: 'shots/S06/v1/last.png', tag: 'r6-p2' },
    ]);
    const ledgerPath = join(filmDir, 'orders.jsonl');
    const target = join(filmDir, 'shots/S06/v2/slow.png');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, insertPngText(readFileSync(parents.p1.abs), 'SLOW'));
    const script = writeScript(filmDir, '_tmp/slow.mjs',
      `import fs from 'node:fs';\nimport path from 'node:path';\n${PNG_TEXT_HELPER_SRC}\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);\nconst d = process.argv[2];\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/slow.png'), insertPngText(fs.readFileSync(path.join(d, 'shots/S06/v1/first.png')), 'SLOW'));\n`);
    const spec = writeDeriveSpec(join(filmDir, '_tmp/spec-slow.json'), {
      script: script.rel, parents: [parents.p1.rel], outputs: [{ target: 'shots/S06/v2/slow.png', output: 'out/slow.png' }],
    });
    const child = spawn(process.execPath, [VS_BIN, 'import', '--film', filmDir, '--shot', 'S06', '--version', '2', '--step', 'polish',
      '--source', 'manual', '--file', target, '--derive', spec, '--json'], { cwd: SKILL_ROOT, env: tmp.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b) => { out += b; });
    const done = new Promise((r) => child.on('exit', r));
    const lockDir = join(filmDir, '.video-order-lock');
    const deadline = Date.now() + 10000;
    while (!existsSync(lockDir) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(lockDir), '派生导入应在复现期间持订单锁');
    const voidRes = runVs(['import-void', '--film', filmDir, '--shot', 'S06', '--sha256', parents.p1.sha256, '--reason', '并发作废', '--json'], tmp.env);
    assert.notEqual(voidRes.status, 0, voidRes.stdout);
    assert.match(voidRes.stdout + voidRes.stderr, /另一条下单命令正在运行/);
    assert.equal(await done, 0, out);
    const traced = runVs(['audit', '--film', filmDir, '--sha', target, '--json'], tmp.env);
    assert.equal(traced.status, 0, traced.stderr + traced.stdout);
    assert.equal(JSON.parse(traced.stdout).found, true);

    // 伪造 5 代、每代 4 张、都用上一代全部父图的派生导入。
    const template = readOrders(filmDir).find((r) => r.derive && r.files?.[0]?.path === 'shots/S06/v2/slow.png');
    assert.ok(template);
    let prev = [parents.p1.sha256, parents.p2.sha256];
    const all = [...prev];
    for (let gen = 1; gen <= 5; gen += 1) {
      const cur = [];
      for (let k = 0; k < 4; k += 1) {
        const sha = createHash('sha256').update(`r6-${gen}-${k}`).digest('hex');
        const rec = JSON.parse(JSON.stringify(template));
        rec.files = [{ path: `shots/S06/g${gen}/${k}.png`, sha256: sha }];
        rec.input_sha = prev[0];
        rec.input_shas = [...prev];
        rec.derive.parents = prev.map((p, i) => ({ path: `shots/S06/g${gen - 1}/${i}.png`, sha256: p }));
        rec.derive.target = rec.files[0].path;
        rec.derive.reproduction.output_sha256 = sha;
        appendFileSync(ledgerPath, JSON.stringify(rec) + '\n');
        cur.push(sha);
      }
      all.push(...cur);
      prev = cur;
    }
    const deep = runVs(['audit', '--film', filmDir, '--sha', prev[0], '--json'], tmp.env);
    assert.equal(deep.status, 0, String(deep.error) + deep.stderr);
    assert.ok(deep.stdout.length < 200000, `输出 ${deep.stdout.length} 字符`);
    const seen = new Set();
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.sha256 === 'string') seen.add(node.sha256);
      for (const v of Object.values(node)) {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') walk(v);
      }
    };
    const trace = JSON.parse(deep.stdout);
    walk(trace);
    assert.equal(trace.found, true);
    for (const sha of all.slice(0, all.length - 4)) assert.ok(seen.has(sha), `来路里应能查到 ${sha}`);
  } finally {
    tmp.cleanup();
  }
});

test('R7 回归：三源合成的静帧被两条派生支路复用后汇合，audit --sha 首次保留三源、再次引用标 repeated，整体不报错', async (t) => {
  const { createLegacyDeriveMultiManualFixture } = await import('./fixtures/legacy-migrate-derive/multi-manual/make-fixture.mjs');
  const f = createLegacyDeriveMultiManualFixture(t, { withApproved: true, withDeriveRecords: true });
  const { dir } = f;
  const p = 'shots/S01/p.png';
  const abs = writeSyntheticPng(join(dir, p), 64, 64, 'P');
  const doc = JSON.parse(readFileSync(f.shots.S01.recordAbs, 'utf8'));
  doc.output = { path: p, sha256: sha256File(abs) };
  writeFileSync(f.shots.S01.recordAbs, JSON.stringify(doc));
  const flags = ['--film', dir, '--shot', 'S01', '--source', 'manual', '--json'];
  const cli = (args) => {
    const r = runVs(args);
    assert.equal(r.status, 0, args.join(' ') + '\n' + r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  cli(['import', ...flags, '--file', p]);
  assert.equal(cli(['audit', '--film', dir, '--json', '--sha', p]).derive_inputs.length, 3);
  for (const [tag, parentsOf] of [['A', [p]], ['B', [p]], ['C', ['shots/S01/A.png', 'shots/S01/B.png']]]) {
    const target = `shots/S01/${tag}.png`;
    const inputs = parentsOf.map((x) => readFileSync(join(dir, x)));
    writeFileSync(join(dir, target), insertPngText(inputs[0], tag + inputs.map((x) => x.length).join('-')));
    const script = writeScript(dir, `_tmp/r7-${tag}.mjs`,
      `import fs from 'node:fs';\nimport path from 'node:path';\n${PNG_TEXT_HELPER_SRC}\nconst d = process.argv[2];\nconst inputs = ${JSON.stringify(parentsOf)}.map((x) => fs.readFileSync(path.join(d, x)));\nfs.mkdirSync(path.join(d, 'out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'out/r.png'), insertPngText(inputs[0], '${tag}' + inputs.map((x) => x.length).join('-')));\n`);
    const spec = writeDeriveSpec(join(dir, `_tmp/r7-${tag}.json`), {
      script: script.rel, parents: parentsOf, outputs: [{ target, output: 'out/r.png' }],
    });
    cli(['import', ...flags, '--file', target, '--derive', spec]);
  }
  const trace = cli(['audit', '--film', dir, '--json', '--sha', 'shots/S01/C.png']);
  assert.equal(trace.found, true);
  const refs = [];
  const full = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.sha256 === doc.output.sha256 && 'found' in node) (node.repeated ? refs : full).push(node);
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(trace);
  assert.ok(full.some((n) => Array.isArray(n.derive_inputs) && n.derive_inputs.length === 3), JSON.stringify(full).slice(0, 400));
  assert.ok(refs.length >= 1 && refs.every((n) => n.found === true), JSON.stringify(refs));
});
