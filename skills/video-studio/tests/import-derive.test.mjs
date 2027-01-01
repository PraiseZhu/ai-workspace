import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { checkReviewCopy, readOrders } from '../scripts/lib/audit.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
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

// Deterministic byte transform script: takes <filmDir>, reads parent PNG(s), appends deterministic PNG tEXt chunk.
const SINGLE_DERIVE_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';

const filmDir = process.argv[2];
if (!filmDir) process.exit(2);
const src = fs.readFileSync(path.join(filmDir, 'shots/S06/v1/first.png'));
const outDir = path.join(filmDir, 'review/g04-derive/candidates');
fs.mkdirSync(outDir, { recursive: true });
const out = Buffer.concat([src, Buffer.from('DERIVED-V1')]);
fs.writeFileSync(path.join(outDir, 'S06-v2-first.png'), out);
`;

const MULTI_DERIVE_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';

const filmDir = process.argv[2];
if (!filmDir) process.exit(2);
const a = fs.readFileSync(path.join(filmDir, 'shots/S06/v1/first.png'));
const b = fs.readFileSync(path.join(filmDir, 'shots/S06/v1/last.png'));
const outDir = path.join(filmDir, 'review/g04-derive/candidates');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'S06-v2-first.png'), Buffer.concat([a, Buffer.from('OUT-A')]));
fs.writeFileSync(path.join(outDir, 'S06-v2-last.png'), Buffer.concat([b, Buffer.from('OUT-B')]));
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
    const out1Bytes = Buffer.concat([readFileSync(parents.p1.abs), Buffer.from('OUT-A')]);
    const out2Bytes = Buffer.concat([readFileSync(parents.p2.abs), Buffer.from('OUT-B')]);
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
        `import fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nconst b = fs.readFileSync(path.join(d, ${JSON.stringify(parentRel)}));\nfs.mkdirSync(path.join(d, 'review/out'), { recursive: true });\nfs.writeFileSync(path.join(d, 'review/out', ${JSON.stringify(`${tag}.png`)}), Buffer.concat([b, Buffer.from(${JSON.stringify(tag)})]));\n`,
      );
      const outBytes = Buffer.concat([readFileSync(join(filmDir, parentRel)), Buffer.from(tag)]);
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
    const validOutBytes = Buffer.concat([readFileSync(parents.p1.abs), Buffer.from('DERIVED-V1')]);
    const revCand = join(filmDir, 'review/g04-derive/candidates/S06-v2-first.png');
    mkdirSync(dirname(revCand), { recursive: true });
    writeFileSync(revCand, validOutBytes);

    const ledgerPath = join(filmDir, 'orders.jsonl');

    // 1. Reproduced output differs by 1 byte from target
    const tamperedBytes = Buffer.from(validOutBytes);
    tamperedBytes[tamperedBytes.length - 1] ^= 0xff;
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
    assert.equal(JSON.parse(rMismatch.stdout).code, 'REVIEW_COPY_FORBIDDEN');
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
    const outABytes = Buffer.concat([readFileSync(parents.p1.abs), Buffer.from('OUT-A')]);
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
      `import fs from 'node:fs';\nimport path from 'node:path';\nconst d = process.argv[2];\nconst b = fs.readFileSync(path.join(d, 'shots/S06/v1/first.png'));\nfs.mkdirSync(path.join(d, '_tmp/derive-clean/out'), { recursive: true });\nfs.writeFileSync(path.join(d, '_tmp/derive-clean/out/S06-v2-first.png'), Buffer.concat([b, Buffer.from('CLEAN-TMP')]));\n`,
    );
    const derivedBytes = Buffer.concat([readFileSync(parents.p1.abs), Buffer.from('CLEAN-TMP')]);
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

    // 1. P1 regression: reject .py and .sh scripts (no in-process sandbox guard), and enforce sandbox guard on .cjs
    const outBytes = Buffer.concat([readFileSync(parents.p1.abs), Buffer.from('R1-PNG')]);
    const revOut = join(filmDir, 'review/r1/out.png');
    mkdirSync(dirname(revOut), { recursive: true });
    writeFileSync(revOut, outBytes);
    const targetOut = join(filmDir, 'shots/S06/v2/out.png');
    mkdirSync(dirname(targetOut), { recursive: true });
    copyFileSync(revOut, targetOut);

    for (const [ext, body] of [
      ['.py', 'import sys\n'],
      ['.sh', '#!/bin/sh\nexit 0\n'],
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
      assert.equal(JSON.parse(res.stdout).code, 'REVIEW_COPY_FORBIDDEN');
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
    assert.equal(JSON.parse(rFakePng.stdout).code, 'REVIEW_COPY_FORBIDDEN');

    // 3. P2 regression: identical-byte copy of a manually imported PNG cannot self-derive, and prior valid import lineage is never lost
    const manualOrig = writeSyntheticPng(join(filmDir, 'shots/S06/v1/manual-orig.png'), 64, 64, 'manual-orig');
    const rManual = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--source', 'manual', '--file', manualOrig, '--json'],
      tmp.env,
    );
    assert.equal(rManual.status, 0, rManual.stderr + rManual.stdout);
    const manualSha = sha256File(manualOrig);

    const revSame = join(filmDir, 'review/r1/same.png');
    copyFileSync(manualOrig, revSame);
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
    assert.equal(JSON.parse(rSame.stdout).code, 'REVIEW_COPY_FORBIDDEN');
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
