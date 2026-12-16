import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, scanDirForPattern } from './fixtures/approvals/signing-helpers.mjs';

function setupGateFilm(root) {
  const filmDir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');

  const packDir = join(filmDir, 'review', 'g1-pack');
  mkdirSync(packDir, { recursive: true });
  writeSyntheticPng(join(packDir, 'board.png'), 1920, 1080, 'g1-board');
  writeFileSync(join(packDir, 'summary.json'), JSON.stringify({ shots: 2, budget_images: 20 }, null, 2), 'utf8');

  return { filmDir, packDir };
}

test('SC1 gate verify rejects all 6 failure cases with exit 2 NOT_APPROVED and distinct reasons, and passes on valid signature', () => {
  const tmp = createTempEnv('vs-approval-sc1-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const { filmDir, packDir } = setupGateFilm(tmp.root);

    // Create request and sign cleanly
    const reqRes = runVs(
      [
        'gate', 'request', '--film', filmDir, '--gate', 'g1', '--pack', packDir,
        '--images', '20', '--videos', '3', '--video-sec', '15', '--video-model', 'seedance-2.5', '--json',
      ],
      signing.envVerify,
    );
    assert.equal(reqRes.status, 0, reqRes.stderr);
    const reqData = JSON.parse(reqRes.stdout);

    const signRes = runVs(
      [
        'gate', 'sign', '--request', reqData.request_path,
        '--decision', 'pass', '--words', '同意按 Seedance 2.5 推进', '--json',
      ],
      signing.envSign,
    );
    assert.equal(signRes.status, 0, signRes.stderr);
    const signData = JSON.parse(signRes.stdout);

    // Baseline: valid signature passes with exit 0
    const okVerify = runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify);
    assert.equal(okVerify.status, 0, okVerify.stdout || okVerify.stderr);
    const okJson = JSON.parse(okVerify.stdout);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.gate, 'g1');

    const origApprovalBytes = readFileSync(signData.approval_path);
    const origReplicaBytes = readFileSync(signData.replica_path);
    assert.equal(Buffer.compare(origApprovalBytes, origReplicaBytes), 0);

    const reasons = new Map();
    const recordFailure = (label, res) => {
      assert.equal(res.status, 2, `${label}: expected exit 2, got ${res.status} (${res.stdout} ${res.stderr})`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.code, 'NOT_APPROVED', `${label}: expected NOT_APPROVED`);
      assert.ok(parsed.reason, `${label}: expected non-empty reason`);
      reasons.set(label, parsed.reason);
    };

    // Case 1: 没有签名 (unsigned approval file)
    const unsignedDoc = JSON.parse(origApprovalBytes.toString('utf8'));
    delete unsignedDoc.signature;
    writeFileSync(signData.approval_path, `${JSON.stringify(unsignedDoc, null, 2)}\n`, 'utf8');
    recordFailure('no_signature', runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify));
    writeFileSync(signData.approval_path, origApprovalBytes);

    // Case 2: 签名不对 (signed with another Ed25519 key / wrong signature bytes)
    const otherKey = generateKeyPairSync('ed25519');
    const otherPubPath = join(tmp.root, 'pub', 'other.pub');
    writeFileSync(otherPubPath, otherKey.publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'utf8');
    recordFailure(
      'bad_signature',
      runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--pub', otherPubPath, '--json'], signing.envVerify),
    );

    // Also test corrupted signature value with the right key
    const badSigDoc = JSON.parse(origApprovalBytes.toString('utf8'));
    const sigBuf = Buffer.from(badSigDoc.signature.value, 'base64');
    sigBuf[0] ^= 0xff;
    badSigDoc.signature.value = sigBuf.toString('base64');
    writeFileSync(signData.approval_path, `${JSON.stringify(badSigDoc, null, 2)}\n`, 'utf8');
    const corruptedSigRes = runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify);
    assert.equal(corruptedSigRes.status, 2);
    assert.equal(JSON.parse(corruptedSigRes.stdout).code, 'NOT_APPROVED');
    assert.equal(JSON.parse(corruptedSigRes.stdout).reason, reasons.get('bad_signature'));
    writeFileSync(signData.approval_path, origApprovalBytes);

    // Case 3: 批准文件改动 1 个字节 (flip 1 byte inside approval content)
    const tamperedBytes = Buffer.from(origApprovalBytes);
    const idx = tamperedBytes.indexOf(Buffer.from('"images": 20', 'utf8'));
    assert.ok(idx > 0);
    tamperedBytes[idx + '"images": 2'.length] = '1'.charCodeAt(0); // 20 -> 21 (1-byte edit)
    writeFileSync(signData.approval_path, tamperedBytes);
    recordFailure('tampered_1_byte', runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify));
    writeFileSync(signData.approval_path, origApprovalBytes);

    // Case 4: 签名覆盖的指纹和当前预览包对不上 (modify 1 byte in preview pack file)
    const summaryPath = join(packDir, 'summary.json');
    const origSummary = readFileSync(summaryPath, 'utf8');
    writeFileSync(summaryPath, origSummary.replace('20', '21'), 'utf8');
    recordFailure('pack_fingerprint_mismatch', runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify));
    writeFileSync(summaryPath, origSummary, 'utf8');

    // Case 5: 片子里的批准文件和批准副本目录里 <代号>/ 下的副本不一致
    writeFileSync(signData.replica_path, Buffer.concat([origReplicaBytes, Buffer.from(' ')]));
    recordFailure('replica_mismatch', runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify));
    // Also missing replica
    rmSync(signData.replica_path);
    const missingReplica = runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify);
    assert.equal(missingReplica.status, 2);
    assert.equal(JSON.parse(missingReplica.stdout).code, 'NOT_APPROVED');
    assert.equal(JSON.parse(missingReplica.stdout).reason, reasons.get('replica_mismatch'));
    writeFileSync(signData.replica_path, origReplicaBytes);

    // Case 6: config/approval.pub 不存在 (default path in repo does not exist, or explicit missing path)
    const envNoPub = { ...signing.envVerify };
    delete envNoPub.VIDEO_STUDIO_APPROVAL_PUB;
    recordFailure('missing_pubkey', runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], envNoPub));

    // All 6 failure reasons must be mutually distinct
    assert.equal(reasons.size, 6);
    assert.equal(new Set(reasons.values()).size, 6, `Reasons must all be distinct: ${JSON.stringify(Object.fromEntries(reasons))}`);

    // Restored state passes again with exit 0
    assert.equal(runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1'], signing.envVerify).status, 0);
  } finally {
    tmp.cleanup();
  }
});

test('SC2 gate sign returns exit 3 NO_SIGNING_KEY when local config or env key missing, and never leaks PRIVATE KEY', () => {
  const tmp = createTempEnv('vs-approval-sc2-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const { filmDir, packDir } = setupGateFilm(tmp.root);

    const reqRes = runVs(
      ['gate', 'request', '--film', filmDir, '--gate', 'g1', '--pack', packDir, '--images', '10', '--json'],
      signing.envVerify,
    );
    assert.equal(reqRes.status, 0, reqRes.stderr);
    const reqPath = JSON.parse(reqRes.stdout).request_path;

    // 1. Local config file missing
    const envNoConfig = {
      ...tmp.env,
      AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'does-not-exist.json'),
    };
    const rNoCfg = runVs(
      ['gate', 'sign', '--request', reqPath, '--decision', 'pass', '--words', '同意', '--json'],
      envNoConfig,
    );
    assert.equal(rNoCfg.status, 3);
    assert.equal(JSON.parse(rNoCfg.stdout).code, 'NO_SIGNING_KEY');

    // 2. Local config exists but lacks secret_names.video_studio_approval_key
    const noSecretCfg = join(tmp.root, 'local-values-no-secret.json');
    writeFileSync(noSecretCfg, JSON.stringify({ paths: { video_approvals: signing.approvalsDir } }, null, 2), 'utf8');
    const rNoKeyName = runVs(
      ['gate', 'sign', '--request', reqPath, '--decision', 'pass', '--words', '同意', '--json'],
      { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: noSecretCfg },
    );
    assert.equal(rNoKeyName.status, 3);
    assert.equal(JSON.parse(rNoKeyName.stdout).code, 'NO_SIGNING_KEY');

    // 3. Config has secret_names.video_studio_approval_key, but env var is missing
    const rNoEnvKey = runVs(
      ['gate', 'sign', '--request', reqPath, '--decision', 'pass', '--words', '同意', '--json'],
      signing.envVerify,
    );
    assert.equal(rNoEnvKey.status, 3);
    assert.equal(JSON.parse(rNoEnvKey.stdout).code, 'NO_SIGNING_KEY');

    // 4. Valid signing succeeds AND never writes/prints "PRIVATE KEY" anywhere
    const rOk = runVs(
      ['gate', 'sign', '--request', reqPath, '--decision', 'pass', '--words', '批准 10 张出图'],
      signing.envSign,
    );
    assert.equal(rOk.status, 0, rOk.stderr);
    assert.equal(rOk.stdout.includes('PRIVATE KEY'), false);
    assert.equal(rOk.stderr.includes('PRIVATE KEY'), false);

    const rOkJson = runVs(
      ['gate', 'sign', '--request', reqPath, '--decision', 'pass', '--words', '批准 10 张出图', '--json'],
      signing.envSign,
    );
    assert.equal(rOkJson.status, 0, rOkJson.stderr);
    assert.equal(rOkJson.stdout.includes('PRIVATE KEY'), false);
    assert.equal(rOkJson.stderr.includes('PRIVATE KEY'), false);

    const leakedFiles = scanDirForPattern(tmp.root, 'PRIVATE KEY');
    assert.deepEqual(leakedFiles, [], `Found PRIVATE KEY leaked into files: ${leakedFiles.join(', ')}`);
  } finally {
    tmp.cleanup();
  }
});

test('P1-1, P1-2, P1-3 regressions: anti-rollback, same-prefix pack sorting, and symlink/hardlink/--file replica escape', () => {
  const tmp = createTempEnv('vs-approval-regressions-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const { filmDir, packDir } = setupGateFilm(tmp.root);

    // P1-2: preview pack containing both shots/S06.txt and shots.json (same prefix dir + file)
    mkdirSync(join(packDir, 'shots'), { recursive: true });
    writeFileSync(join(packDir, 'shots', 'S06.txt'), 'shot-s06-detail', 'utf8');
    writeFileSync(join(packDir, 'shots.json'), JSON.stringify({ shots: ['S06'] }), 'utf8');

    const req1Res = runVs(
      ['gate', 'request', '--film', filmDir, '--gate', 'g1', '--pack', packDir, '--images', '20', '--json'],
      signing.envVerify,
    );
    assert.equal(req1Res.status, 0, req1Res.stderr);
    const req1 = JSON.parse(req1Res.stdout);

    const sign1Res = runVs(
      ['gate', 'sign', '--request', req1.request_path, '--decision', 'pass', '--words', '首批通过', '--json'],
      signing.envSign,
    );
    assert.equal(sign1Res.status, 0, sign1Res.stderr);
    const sign1 = JSON.parse(sign1Res.stdout);
    assert.equal(runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1'], signing.envVerify).status, 0);

    // P1-3a: passing --file pointing directly at the replica path after deleting film's approval file MUST fail
    const origBytes = readFileSync(sign1.approval_path);
    rmSync(sign1.approval_path);
    const viaReplicaFile = runVs(
      ['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--file', sign1.replica_path, '--json'],
      signing.envVerify,
    );
    assert.equal(viaReplicaFile.status, 2);
    assert.equal(JSON.parse(viaReplicaFile.stdout).code, 'NOT_APPROVED');
    assert.equal(JSON.parse(viaReplicaFile.stdout).reason, 'REPLICA_MISMATCH');

    // P1-3b: symlinking film's approval file to replica path MUST fail
    symlinkSync(sign1.replica_path, sign1.approval_path);
    const viaFileSymlink = runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify);
    assert.equal(viaFileSymlink.status, 2);
    assert.equal(JSON.parse(viaFileSymlink.stdout).code, 'NOT_APPROVED');
    assert.equal(JSON.parse(viaFileSymlink.stdout).reason, 'REPLICA_MISMATCH');
    rmSync(sign1.approval_path);

    // P1-3c: hardlinking film's approval file to replica path MUST fail
    linkSync(sign1.replica_path, sign1.approval_path);
    const viaHardlink = runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify);
    assert.equal(viaHardlink.status, 2);
    assert.equal(JSON.parse(viaHardlink.stdout).code, 'NOT_APPROVED');
    assert.equal(JSON.parse(viaHardlink.stdout).reason, 'REPLICA_MISMATCH');
    rmSync(sign1.approval_path);

    // P1-3d: symlinking the entire <filmDir>/approvals dir to <video_approvals>/<codename> MUST fail
    rmSync(join(filmDir, 'approvals'), { recursive: true, force: true });
    symlinkSync(join(signing.approvalsDir, 'synth-film'), join(filmDir, 'approvals'), 'dir');
    const viaDirSymlink = runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify);
    assert.equal(viaDirSymlink.status, 2);
    assert.equal(JSON.parse(viaDirSymlink.stdout).code, 'NOT_APPROVED');
    assert.equal(JSON.parse(viaDirSymlink.stdout).reason, 'REPLICA_MISMATCH');
    rmSync(join(filmDir, 'approvals'));

    // Restore independent film approvals dir & g1-v1.json
    mkdirSync(join(filmDir, 'approvals'), { recursive: true });
    writeFileSync(sign1.approval_path, origBytes);
    assert.equal(runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1'], signing.envVerify).status, 0);

    // P1-1: anti-rollback: sign g1-v2 as "change", then delete g1-v2.json from film/approvals -> MUST NOT roll back to g1-v1!
    const req2Res = runVs(
      ['gate', 'request', '--film', filmDir, '--gate', 'g1', '--pack', packDir, '--images', '20', '--json'],
      signing.envVerify,
    );
    assert.equal(req2Res.status, 0, req2Res.stderr);
    const req2 = JSON.parse(req2Res.stdout);
    assert.equal(req2.version, 2);

    const sign2Res = runVs(
      ['gate', 'sign', '--request', req2.request_path, '--decision', 'change', '--words', '撤回重改', '--json'],
      signing.envSign,
    );
    assert.equal(sign2Res.status, 0, sign2Res.stderr);
    const sign2 = JSON.parse(sign2Res.stdout);

    // Verify fails with DECISION_NOT_PASS while g1-v2.json is present
    const v2Change = runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify);
    assert.equal(v2Change.status, 2);
    assert.equal(JSON.parse(v2Change.stdout).reason, 'DECISION_NOT_PASS');

    // Deleting g1-v2.json from film dir MUST NOT allow rolling back to g1-v1.json (neither gate verify nor order add!)
    rmSync(sign2.approval_path);
    const rollbackVerify = runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify);
    assert.equal(rollbackVerify.status, 2);
    assert.equal(JSON.parse(rollbackVerify.stdout).code, 'NOT_APPROVED');
    assert.equal(JSON.parse(rollbackVerify.stdout).reason, 'REPLICA_MISMATCH');

    const rollbackOrder = runVs(
      ['order', 'add', '--film', filmDir, '--order', 'ord-after-rollback', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json'],
      signing.envVerify,
    );
    assert.equal(rollbackOrder.status, 3);
    assert.equal(JSON.parse(rollbackOrder.stdout).code, 'NO_BUDGET');
  } finally {
    tmp.cleanup();
  }
});
