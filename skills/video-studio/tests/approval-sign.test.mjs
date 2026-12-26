import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { sumApprovedBudget } from '../scripts/lib/budget.mjs';
import { FIXTURES_DIR, createTempEnv, runVs as runRepoVs, writeFixturePreview, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget, scanDirForPattern } from './fixtures/approvals/signing-helpers.mjs';

// 仓库已提交真实公钥（PraiseZhu/ai-workspace#290），「公钥不存在」改在沙盒里临时挪走公钥来测。
function runWithoutPub(signing, args, env) {
  const parked = `${signing.pubPath}.parked`;
  renameSync(signing.pubPath, parked);
  try {
    return signing.runVs(args, env);
  } finally {
    renameSync(parked, signing.pubPath);
  }
}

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
    const runVs = signing.runVs;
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

    // Case 2: 签名不对 (different Ed25519 key in config/approval.pub / corrupted signature bytes)
    const otherKey = generateKeyPairSync('ed25519');
    const otherPubPem = otherKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    writeFileSync(signing.pubPath, otherPubPem, 'utf8');
    recordFailure(
      'bad_signature',
      runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify),
    );
    writeFileSync(signing.pubPath, signing.pubPem, 'utf8');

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

    // Case 6: config/approval.pub 不存在（技能目录里没有公钥时按未批准处理）
    recordFailure('missing_pubkey', runWithoutPub(signing, ['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], signing.envVerify));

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
    const runVs = signing.runVs;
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

    // Signing a fresh v2 request with --json also never leaks PRIVATE KEY
    const req2Res = runVs(
      ['gate', 'request', '--film', filmDir, '--gate', 'g1', '--pack', packDir, '--images', '12', '--json'],
      signing.envVerify,
    );
    assert.equal(req2Res.status, 0, req2Res.stderr);
    const req2Path = JSON.parse(req2Res.stdout).request_path;
    const rOkJson = runVs(
      ['gate', 'sign', '--request', req2Path, '--decision', 'pass', '--words', '批准 12 张出图', '--json'],
      signing.envSign,
    );
    assert.equal(rOkJson.status, 0, rOkJson.stderr);
    assert.equal(rOkJson.stdout.includes('PRIVATE KEY'), false);
    assert.equal(rOkJson.stderr.includes('PRIVATE KEY'), false);

    const leakedFiles = scanDirForPattern(tmp.root, 'PRIVATE KEY').filter(
      (p) => !p.startsWith(`${join(signing.sandboxRoot, 'scripts')}`),
    );
    assert.deepEqual(leakedFiles, [], `Found PRIVATE KEY leaked into files: ${leakedFiles.join(', ')}`);
    const leakedPemBody = scanDirForPattern(tmp.root, signing.privPem.split('\n')[1]);
    assert.deepEqual(leakedPemBody, [], `Found raw private key PEM leaked into files: ${leakedPemBody.join(', ')}`);
  } finally {
    tmp.cleanup();
  }
});

test('P1-1, P1-2, P1-3 regressions: anti-rollback, same-prefix pack sorting, and symlink/hardlink/--file replica escape', () => {
  const tmp = createTempEnv('vs-approval-regressions-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const runVs = signing.runVs;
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
    unlinkSync(join(filmDir, 'approvals'));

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
    assert.equal(JSON.parse(rollbackOrder.stdout).code, 'REPLICA_MISMATCH');
  } finally {
    tmp.cleanup();
  }
});

test('Finding 3 regression: gate sign rejects symlinks (including dangling), hardlinks on targets/film.json, and replica version overwrite', () => {
  const tmp = createTempEnv('vs-sign-safety-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const runVs = signing.runVs;
    const { filmDir } = setupGateFilm(tmp.root);

    const req1 = JSON.parse(
      runVs(['gate', 'request', '--film', filmDir, '--gate', 'g1', '--images', '10', '--json'], signing.envVerify).stdout,
    );

    // 3A-1: Existing symlink target at film approvals/g1-v1.json -> rejected, victim untouched
    const victim = join(tmp.root, 'victim.txt');
    writeFileSync(victim, 'ORIGINAL_SECRET', 'utf8');
    const filmApprovalTarget = join(filmDir, 'approvals', 'g1-v1.json');
    symlinkSync(victim, filmApprovalTarget);
    const rSym = runVs(
      ['gate', 'sign', '--request', req1.request_path, '--decision', 'pass', '--words', 'ok', '--json'],
      signing.envSign,
    );
    assert.equal(rSym.status, 3);
    assert.equal(JSON.parse(rSym.stdout).code, 'SYMLINK_FORBIDDEN');
    assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL_SECRET');
    unlinkSync(filmApprovalTarget);

    // 3A-2: Dangling symlink target (existsSync returns false!) -> rejected, target NOT created
    const danglingVictim = join(tmp.root, 'dangling-target.txt');
    symlinkSync(danglingVictim, filmApprovalTarget);
    const rDangling = runVs(
      ['gate', 'sign', '--request', req1.request_path, '--decision', 'pass', '--words', 'ok', '--json'],
      signing.envSign,
    );
    assert.equal(rDangling.status, 3);
    assert.equal(JSON.parse(rDangling.stdout).code, 'SYMLINK_FORBIDDEN');
    assert.equal(existsSync(danglingVictim), false);
    unlinkSync(filmApprovalTarget);

    // 3A-3: Hardlink target at film approvals/g1-v1.json -> rejected, victim untouched
    linkSync(victim, filmApprovalTarget);
    const rHard = runVs(
      ['gate', 'sign', '--request', req1.request_path, '--decision', 'pass', '--words', 'ok', '--json'],
      signing.envSign,
    );
    assert.equal(rHard.status, 3);
    assert.equal(JSON.parse(rHard.stdout).code, 'HARDLINK_FORBIDDEN');
    assert.equal(readFileSync(victim, 'utf8'), 'ORIGINAL_SECRET');
    unlinkSync(filmApprovalTarget);

    // 3A-4: Dangling symlink at replica target -> rejected, target NOT created
    const replicaFilmDir = join(signing.approvalsDir, 'synth-film');
    mkdirSync(replicaFilmDir, { recursive: true });
    const replicaTarget = join(replicaFilmDir, 'g1-v1.json');
    symlinkSync(danglingVictim, replicaTarget);
    const rReplicaDangling = runVs(
      ['gate', 'sign', '--request', req1.request_path, '--decision', 'pass', '--words', 'ok', '--json'],
      signing.envSign,
    );
    assert.equal(rReplicaDangling.status, 3);
    assert.equal(JSON.parse(rReplicaDangling.stdout).code, 'SYMLINK_FORBIDDEN');
    assert.equal(existsSync(danglingVictim), false);
    unlinkSync(replicaTarget);

    // 3A-5: film.json as hardlink or symlink -> rejected before writing approval
    const filmJsonPath = join(filmDir, 'film.json');
    const origFilmBytes = readFileSync(filmJsonPath);
    const filmHardlinkPeer = join(tmp.root, 'film-peer.json');
    linkSync(filmJsonPath, filmHardlinkPeer);
    const rFilmHard = runVs(
      ['gate', 'sign', '--request', req1.request_path, '--decision', 'pass', '--words', 'ok', '--video-model', 'seedance-2.5', '--json'],
      signing.envSign,
    );
    assert.equal(rFilmHard.status, 3);
    assert.equal(JSON.parse(rFilmHard.stdout).code, 'HARDLINK_FORBIDDEN');
    assert.equal(existsSync(filmApprovalTarget), false);
    rmSync(filmHardlinkPeer);

    const filmSymTarget = join(tmp.root, 'film-outside.json');
    writeFileSync(filmSymTarget, origFilmBytes);
    rmSync(filmJsonPath);
    symlinkSync(filmSymTarget, filmJsonPath);
    const rFilmSym = runVs(
      ['gate', 'sign', '--request', req1.request_path, '--decision', 'pass', '--words', 'ok', '--video-model', 'seedance-2.5', '--json'],
      signing.envSign,
    );
    assert.equal(rFilmSym.status, 3);
    assert.equal(JSON.parse(rFilmSym.stdout).code, 'SYMLINK_FORBIDDEN');
    assert.equal(existsSync(filmApprovalTarget), false);
    rmSync(filmJsonPath);
    writeFileSync(filmJsonPath, origFilmBytes);

    // 3B: Replica version immutability — deleting film copy + request and re-requesting v1 MUST NOT overwrite replica budget-v1.json
    const b1 = grantSignedBudget(filmDir, signing, { gate: 'budget', images: 20, videos: 0, videoSec: 0, words: 'first 20' });
    const replicaBefore = readFileSync(b1.signed.replica_path, 'utf8');
    rmSync(b1.signed.approval_path);
    rmSync(b1.request.request_path);

    const reqDup = JSON.parse(
      runVs(['gate', 'request', '--film', filmDir, '--gate', 'budget', '--file', writeFixturePreview(filmDir), '--images', '5', '--json'], signing.envVerify).stdout,
    );
    assert.equal(reqDup.version, 1);
    const rOverwrite = runVs(
      ['gate', 'sign', '--request', reqDup.request_path, '--decision', 'pass', '--words', 'topup 5', '--json'],
      signing.envSign,
    );
    assert.equal(rOverwrite.status, 3);
    assert.equal(JSON.parse(rOverwrite.stdout).code, 'APPROVAL_VERSION_EXISTS');
    assert.equal(readFileSync(b1.signed.replica_path, 'utf8'), replicaBefore);
  } finally {
    tmp.cleanup();
  }
});

test('Finding 4 regression: production CLI rejects --pub and ignores VIDEO_STUDIO_APPROVAL_PUB trust-root swap', () => {
  const tmp = createTempEnv('vs-pub-lock-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const { filmDir } = setupGateFilm(tmp.root);

    // Attacker creates a separate keypair and signs a budget approval using their own key
    const attacker = createTestSigningEnv(join(tmp.root, 'attacker'), tmp.env, { keyEntryName: 'ATK_SIGN_KEY' });
    const atkBudget = grantSignedBudget(filmDir, attacker, {
      gate: 'g1',
      images: 50,
      videos: 10,
      videoSec: 50,
      videoModel: 'seedance-2.5',
      words: 'attacker self-sign',
    });
    // Copy attacker's replica into the victim's configured replica dir to test pure pubkey-swap resistance
    mkdirSync(join(signing.approvalsDir, 'synth-film'), { recursive: true });
    cpSync(atkBudget.signed.replica_path, join(signing.approvalsDir, 'synth-film', 'g1-v1.json'));

    // 1. Passing --pub on gate verify or gate status is explicitly forbidden (exit 3 PUB_OVERRIDE_FORBIDDEN)
    const rPubVerify = runRepoVs(
      ['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--pub', attacker.pubPath, '--json'],
      signing.envVerify,
    );
    assert.equal(rPubVerify.status, 3);
    assert.equal(JSON.parse(rPubVerify.stdout).code, 'PUB_OVERRIDE_FORBIDDEN');

    const rPubStatus = runRepoVs(
      ['gate', 'status', '--film', filmDir, '--gate', 'g1', '--pub', attacker.pubPath, '--json'],
      signing.envVerify,
    );
    assert.equal(rPubStatus.status, 3);
    assert.equal(JSON.parse(rPubStatus.stdout).code, 'PUB_OVERRIDE_FORBIDDEN');

    // 2. Passing VIDEO_STUDIO_APPROVAL_PUB to a CLI without config/approval.pub MUST NOT trust attacker pubkey
    const envWithPubSwap = {
      ...signing.envVerify,
      VIDEO_STUDIO_APPROVAL_PUB: attacker.pubPath,
    };
    const rNoPubVerify = runWithoutPub(signing, ['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], envWithPubSwap);
    assert.equal(rNoPubVerify.status, 2);
    assert.equal(JSON.parse(rNoPubVerify.stdout).reason, 'MISSING_PUBLIC_KEY');

    const rNoPubOrder = runWithoutPub(
      signing,
      ['order', 'add', '--film', filmDir, '--order', 'atk-1', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json'],
      envWithPubSwap,
    );
    assert.equal(rNoPubOrder.status, 3);
    assert.equal(JSON.parse(rNoPubOrder.stdout).code, 'NO_BUDGET');

    // 2b. The committed production key (repo config/approval.pub) does not trust the attacker either
    const rRepoVerify = runRepoVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], envWithPubSwap);
    assert.equal(rRepoVerify.status, 2);
    assert.equal(JSON.parse(rRepoVerify.stdout).reason, 'INVALID_SIGNATURE');

    // 3. Even when a real config/approval.pub exists (sandbox), VIDEO_STUDIO_APPROVAL_PUB CANNOT swap it to attacker's pubkey
    const rSandboxVerify = signing.runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--json'], envWithPubSwap);
    assert.equal(rSandboxVerify.status, 2);
    assert.equal(JSON.parse(rSandboxVerify.stdout).reason, 'INVALID_SIGNATURE');

    const rSandboxOrder = signing.runVs(
      ['order', 'add', '--film', filmDir, '--order', 'atk-2', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm', '--json'],
      envWithPubSwap,
    );
    assert.equal(rSandboxOrder.status, 3);
    assert.equal(JSON.parse(rSandboxOrder.stdout).code, 'REPLICA_MISMATCH');
  } finally {
    tmp.cleanup();
  }
});

test('Finding 5 regression: gate verify --file rejects approvals/ subdirectories and filename mismatch; budget sums deduplicate (gate, version)', () => {
  const tmp = createTempEnv('vs-file-strict-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const runVs = signing.runVs;
    const { filmDir } = setupGateFilm(tmp.root);

    const g1 = grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 0, videoSec: 0, words: 'ok' });

    // 5A: Subdirectory inside approvals/ MUST be rejected
    mkdirSync(join(filmDir, 'approvals', 'sub'), { recursive: true });
    const subCopy = join(filmDir, 'approvals', 'sub', 'g1-v1.json');
    cpSync(g1.signed.approval_path, subCopy);
    rmSync(g1.signed.approval_path);
    const rSub = runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--file', subCopy, '--json'], signing.envVerify);
    assert.equal(rSub.status, 2);
    assert.equal(JSON.parse(rSub.stdout).code, 'NOT_APPROVED');
    assert.equal(JSON.parse(rSub.stdout).reason, 'REPLICA_MISMATCH');

    // 5B: Top-level filename not matching <gate>-v<version>.json MUST be rejected
    for (const badName of ['g1.json', 'g1-v2.json', 'g1-v01.json', 'custom.json']) {
      const badPath = join(filmDir, 'approvals', badName);
      cpSync(subCopy, badPath);
      const rBadName = runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--file', badPath, '--json'], signing.envVerify);
      assert.equal(rBadName.status, 2, `${badName} must fail`);
      assert.equal(JSON.parse(rBadName.stdout).code, 'NOT_APPROVED');
      assert.equal(JSON.parse(rBadName.stdout).reason, 'APPROVAL_MISMATCH');
      rmSync(badPath);
    }

    // Restore canonical top-level g1-v1.json -> passes
    cpSync(subCopy, g1.signed.approval_path);
    assert.equal(
      runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1', '--file', g1.signed.approval_path, '--json'], signing.envVerify).status,
      0,
    );

    // 5C: Budget accumulation deduplicates identical (gate, version)
    const dupSum = sumApprovedBudget([
      { gate: 'budget', version: 1, payload: { gate: 'budget', version: 1, budget: { images: 10, videos: 2, video_sec: 10 } } },
      { gate: 'budget', version: 1, payload: { gate: 'budget', version: 1, budget: { images: 10, videos: 2, video_sec: 10 } } },
      { gate: 'budget', version: 2, payload: { gate: 'budget', version: 2, budget: { images: 5, videos: 1, video_sec: 5 } } },
    ]);
    assert.deepEqual(dupSum, { images: 15, videos: 3, video_sec: 15 });
  } finally {
    tmp.cleanup();
  }
});

test('Finding 6 regression: locking film.json with a conflicting video.approved_model is rejected at request and sign time', () => {
  const tmp = createTempEnv('vs-film-model-conflict-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const runVs = signing.runVs;
    const { filmDir } = setupGateFilm(tmp.root);
    // film-sample has film.json.video.approved_model === 'minimax-h3'

    // 1. Rejected immediately at gate request
    const rReq = runVs(
      [
        'gate', 'request', '--film', filmDir, '--gate', 'g1',
        '--file', 'film.json',
        '--images', '10', '--videos', '5', '--video-sec', '25', '--video-model', 'seedance-2.5', '--json',
      ],
      signing.envVerify,
    );
    assert.equal(rReq.status, 3);
    const reqErr = JSON.parse(rReq.stdout);
    assert.equal(reqErr.code, 'FILM_MODEL_CONFLICT');
    assert.match(reqErr.message, /同步 film\.json/);

    // 2. Request without --video-model succeeds, then passing conflicting --video-model at gate sign is ALSO rejected
    const rReqNoModel = runVs(
      ['gate', 'request', '--film', filmDir, '--gate', 'g1', '--file', 'film.json', '--images', '10', '--json'],
      signing.envVerify,
    );
    assert.equal(rReqNoModel.status, 0, rReqNoModel.stderr);
    const reqData = JSON.parse(rReqNoModel.stdout);

    const rSignConflict = runVs(
      [
        'gate', 'sign', '--request', reqData.request_path,
        '--decision', 'pass', '--words', 'approve seedance-2.5', '--video-model', 'seedance-2.5', '--json',
      ],
      signing.envSign,
    );
    assert.equal(rSignConflict.status, 3);
    const signErr = JSON.parse(rSignConflict.stdout);
    assert.equal(signErr.code, 'FILM_MODEL_CONFLICT');
    assert.match(signErr.message, /同步 film\.json/);
    assert.equal(existsSync(join(filmDir, 'approvals', 'g1-v1.json')), false);

    // 3. After syncing film.json.video.approved_model to seedance-2.5, request + sign + verify succeed cleanly
    const filmPath = join(filmDir, 'film.json');
    const filmDoc = JSON.parse(readFileSync(filmPath, 'utf8'));
    filmDoc.video.approved_model = 'seedance-2.5';
    writeFileSync(filmPath, `${JSON.stringify(filmDoc, null, 2)}\n`, 'utf8');

    const rSyncedReq = runVs(
      [
        'gate', 'request', '--film', filmDir, '--gate', 'g1',
        '--file', 'film.json',
        '--images', '10', '--videos', '5', '--video-sec', '25', '--video-model', 'seedance-2.5', '--json',
      ],
      signing.envVerify,
    );
    assert.equal(rSyncedReq.status, 0, rSyncedReq.stderr);
    const syncedReq = JSON.parse(rSyncedReq.stdout);

    const rSyncedSign = runVs(
      ['gate', 'sign', '--request', syncedReq.request_path, '--decision', 'pass', '--words', 'synced ok', '--json'],
      signing.envSign,
    );
    assert.equal(rSyncedSign.status, 0, rSyncedSign.stderr);
    assert.equal(runVs(['gate', 'verify', '--film', filmDir, '--gate', 'g1'], signing.envVerify).status, 0);
  } finally {
    tmp.cleanup();
  }
});

test('#405 SC5 单镜头批准被改、缺签名或副本不符，下单返回验签原因', () => {
  const tmp = createTempEnv('vs-shot-sign-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const film = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), film, { recursive: true });
    grantSignedBudget(film, signing, { videos: 3, videoSec: 30, videoModel: 'minimax-h3' });
    const run = (...args) => signing.runVs([...args, '--json', '--film', film], signing.envVerify);
    const req = run('gate', 'request', '--gate', 'shotmodel', '--shot', 'S06', '--video-model', 'kling-3');
    assert.equal(req.status, 0, req.stdout);
    const signed = signing.runVs(['gate', 'sign', '--request', JSON.parse(req.stdout).request_path,
      '--decision', 'pass', '--words', '同意', '--json'], signing.envSign);
    assert.equal(signed.status, 0, signed.stdout);
    const { approval_path, replica_path } = JSON.parse(signed.stdout);
    const bytes = readFileSync(approval_path, 'utf8');
    const unsigned = JSON.parse(bytes);
    delete unsigned.signature;
    assert.equal(run('gate', 'verify', '--gate', 'shotmodel').status, 0);
    for (const [reason, content] of [
      ['APPROVAL_TAMPERED', bytes.replace('S06', 'S07')],
      ['MISSING_SIGNATURE', JSON.stringify(unsigned)],
      ['REPLICA_MISMATCH', bytes],
    ]) {
      writeFileSync(approval_path, content);
      if (reason === 'REPLICA_MISMATCH') writeFileSync(replica_path, bytes + ' ');
      for (const result of [
        run('gate', 'verify', '--gate', 'shotmodel'),
        run('order', 'add', '--order', 'blocked', '--shot', 'S06', '--step', 'video',
          '--maker-model', 'test', '--video-model', 'kling-3', '--duration', '4'),
      ]) {
        assert.equal(result.status, 2, result.stdout);
        const data = JSON.parse(result.stdout);
        assert.equal(data.code, 'NOT_APPROVED');
        assert.equal(data.reason, reason);
      }
    }
  } finally {
    tmp.cleanup();
  }
});

test('#478 开拍后只签成片，旧签字共存，主控留证，无上限仍记账，定稿变化作废', () => {
  const tmp = createTempEnv('vs-opening-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const { filmDir, packDir } = setupGateFilm(tmp.root);
    const run = (...args) => signing.runVs([...args, '--film', filmDir, '--json'], signing.envVerify);
    const ok = r => { assert.equal(r.status, 0, r.stderr + r.stdout); return JSON.parse(r.stdout); };
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 1 });
    const req = ok(run('gate', 'request', '--gate', 'g0', '--pack', packDir, '--video-model', 'minimax-h3', '--fallback-models', 'seedance-2.5'));
    assert.deepEqual(req.request.fallback_models, ['seedance-2.5']);
    ok(signing.runVs(['gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意开拍', '--json'], signing.envSign));
    for (const gate of ['g0', 'g1']) ok(run('gate', 'verify', '--gate', gate));
    for (const gate of ['g1', 'g2', 'budget', 'scope', 'shotmodel', 'egress'])
      assert.match(run('gate', 'request', '--gate', gate, '--pack', packDir).stdout, /LEAD_DECISION/);
    for (const decision of ['shotmodel', 'repair', 'image', 'scope']) {
      const row = ok(run('scope', '--decision', decision, '--actor', 'lead', '--basis', '按已定分镜'));
      assert.equal(row.actor, 'lead');
      assert.ok(Date.parse(row.at));
    }
    const add = () => run('order', 'add', '--order', 'one', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'sample');
    ok(add());
    assert.notEqual(add().status, 0);
    const balance = ok(run('order', 'check', '--ledger', 'mivo', '--est', '999'));
    assert.equal(balance.unlimited, true);
    assert.equal(balance.used.images, 1);
    const path = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(path));
    film.characters = ['changed'];
    writeFileSync(path, JSON.stringify(film));
    assert.match(run('gate', 'verify', '--gate', 'g0').stdout, /FINGERPRINT_MISMATCH/);
  } finally { tmp.cleanup(); }
});

test('#478 同版本超时补单、返修、换方法和本地渲染', () => {
  const tmp = createTempEnv('vs-retry-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const { filmDir, packDir } = setupGateFilm(tmp.root);
    const run = (...args) => signing.runVs([...args, '--film', filmDir, '--json'], signing.envVerify);
    const ok = r => { assert.equal(r.status, 0, r.stderr + r.stdout); return JSON.parse(r.stdout); };
    const req = ok(run('gate', 'request', '--gate', 'g0', '--pack', packDir, '--video-model', 'minimax-h3'));
    ok(signing.runVs(['gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意', '--json'], signing.envSign));
    const add = (id, ...args) => run('order', 'add', '--order', id, '--shot', 'S06', '--step', 'gen', '--maker-model', 'A', ...args);
    ok(add('one'));
    assert.match(add('duplicate').stdout, /CHECK_ORDER_FIRST/);
    assert.match(add('missing', '--supersedes', 'unknown').stdout, /INVALID_SUPERSEDES/);
    ok(add('two', '--supersedes', 'one'));
    assert.match(add('double', '--supersedes', 'one').stdout, /INVALID_SUPERSEDES/);
    ok(run('order', 'collect', '--order', 'two', '--files', join(packDir, 'board.png')));
    assert.match(add('no-defect', '--supersedes', 'two').stdout, /MISSING_DEFECT/);
    const retry = (id, prev, method) => add(id, '--supersedes', prev, '--defect', 'hands', '--method', method);
    ok(retry('three', 'two', 'paint'));
    ok(retry('four', 'three', 'paint'));
    assert.match(retry('five', 'four', 'paint').stdout, /CHANGE_METHOD/);
    ok(retry('five', 'four', 'replace'));
    ok(retry('six', 'five', 'replace'));
    ok(run('order', 'add', '--order', 'seven', '--shot', 'S06', '--step', 'gen', '--maker-model', 'B',
      '--supersedes', 'six', '--defect', 'hands', '--method', 'replace'));
    ok(run('order', 'add', '--order', 'render', '--shot', 'S07', '--step', 'render',
      '--maker-model', 'm', '--service', 'local-render'));
    const path = join(filmDir, 'shots.json');
    const shots = JSON.parse(readFileSync(path));
    shots.shots[0].duration_sec += 1;
    writeFileSync(path, JSON.stringify(shots));
    for (const content of ['', '\n  \n']) {
      writeFileSync(join(filmDir, 'lead-decisions.jsonl'), content);
      const result = run('scope', '--check');
      assert.equal(result.status, 2, result.stdout);
      assert.match(result.stdout, /SCOPE_MISMATCH/);
    }
  } finally { tmp.cleanup(); }
});

function withOpening(fn) {
  const tmp = createTempEnv('vs-history-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const { filmDir, packDir } = setupGateFilm(tmp.root);
    signing.envVerify.VIDEO_STUDIO_LIB_DIR = join(tmp.root, 'lib');
    const path = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(path));
    film.status = 'draft';
    film.video.approved_model = null;
    film.egress_allowlist.push({ pattern: 'characters/**', services: ['mivo'] });
    writeFileSync(path, JSON.stringify(film));
    const run = (...args) => signing.runVs([...args, '--film', filmDir, '--json'], signing.envVerify);
    const ok = r => { assert.equal(r.status, 0, r.stderr + r.stdout); return JSON.parse(r.stdout); };
    const request = () => ok(run('gate', 'request', '--gate', 'g0', '--pack', packDir));
    function sign(decision) {
      const req = request();
      assert.ok(req.request.production);
      ok(signing.runVs(['gate', 'sign', '--request', req.request_path, '--decision', decision, '--words', decision, '--json'], signing.envSign));
    }
    const changeRules = () => {
      const current = JSON.parse(readFileSync(path));
      current.egress_allowlist.push({ pattern: 'extra/**', services: ['mivo'] });
      writeFileSync(path, JSON.stringify(current));
    };
    mkdirSync(join(filmDir, 'characters'), { recursive: true });
    writeFileSync(join(filmDir, 'characters/test.png'), 'synthetic');
    const send = () => run('egress', 'check', '--asset', 'characters/test.png', '--service', 'mivo');
    fn({ sign, run, ok, request, send, changeRules, filmDir });
  } finally { tmp.cleanup(); }
}

test('#478 复审 开拍文件被删后不能篡改白名单外传', () => withOpening(({ sign, send, changeRules, filmDir }) => {
  sign('pass');
  unlinkSync(join(filmDir, 'approvals', 'g0-v1.json'));
  changeRules();
  assert.match(send().stdout, /REPLICA_MISMATCH/);
}));

test('#478 复审 伪造新版本不能绕过开拍、验片或主控复核', () => withOpening(({ sign, run, filmDir }) => {
  sign('pass');
  writeFileSync(join(filmDir, 'approvals', 'g0-v99.json'), '{}');
  for (const args of [['gate', 'request', '--gate', 'g1'],
    ['qc', 'record', '--shot', 'S06', '--attempt', '1', '--vision', 'unused', '--verifier-model', 'gemini-helium'],
    ['qc', 'report', '--shot', 'S06', '--attempt', '1']]) {
    assert.match(run(...args).stdout, /REPLICA_MISMATCH/);
  }
}));

test('#478 复审 首次退回仍可发备图，保留新片模式', () => withOpening(({ sign, run, request, ok, send }) => {
  sign('change');
  ok(send());
  assert.match(run('gate', 'request', '--gate', 'g1').stdout, /LEAD_DECISION/);
  assert.ok(request().request.production);
}));

test('#478 复审 退回新版后旧开拍批准继续约束外传与记账', () => withOpening(({ sign, run, request, ok, send, changeRules }) => {
  sign('pass');
  sign('change');
  assert.equal(ok(run('order', 'check', '--ledger', 'mivo', '--est', '999')).unlimited, true);
  ok(run('scope', '--decision', 'image', '--actor', 'lead', '--basis', '沿用原批准'));
  assert.match(run('gate', 'request', '--gate', 'g1').stdout, /LEAD_DECISION/);
  assert.ok(request().request.production);
  changeRules();
  assert.match(send().stdout, /FINGERPRINT_MISMATCH/);
}));
