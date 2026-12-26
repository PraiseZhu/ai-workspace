import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { auditFilm, buildLineageIndex, importAsset, normalizeDeriveRecord } from '../scripts/lib/audit.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import {
  draftAction,
  legacyMapAction,
  readOrders,
  verifySingleDraftDeriveCut,
} from '../scripts/lib/orders.mjs';
import { createLegacyDeriveFixture } from './fixtures/legacy-migrate-derive/make-fixture.mjs';
import { createLegacyDeriveMultiManualFixture } from './fixtures/legacy-migrate-derive/multi-manual/make-fixture.mjs';
import { createLegacyMigrateFixture } from './fixtures/legacy-migrate/make-fixture.mjs';

function makeReply(cardMeta, now, decision = '通过', redo = []) {
  return {
    role: 'user',
    segment: cardMeta.segment,
    card: cardMeta.card,
    message_id: `msg-${cardMeta.segment}-${decision}-${Math.random().toString(36).slice(2, 8)}`,
    sent_at: new Date(now - 1000).toISOString(),
    decision,
    redo,
    text: `确认卡 ${cardMeta.card} ${decision}`,
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

test('SC1：排字合成镜（脚本方式）与修补镜（命令行方式）放行 legacy-map、reply 与 upgrade，升档取源草稿单号', (t) => {
  const f = createLegacyDeriveFixture(t, { withApproved: true, withDeriveRecords: true });
  const ledgerBefore = sha256File(f.ledger);
  const rowsBefore = readOrders(f.dir).length;

  // 1. CLI 只读干跑：退出码 0，无 CUT_ORDER_MISMATCH，新下单 0，账本不变
  const dryCli = f.signing.runVs(
    ['order', 'legacy-map', '--film', f.dir, '--check', '--json'],
    f.signing.envVerify,
  );
  assert.equal(dryCli.status, 0, dryCli.stderr || dryCli.stdout);
  const dry = JSON.parse(dryCli.stdout);
  assert.equal(dry.ok, true, JSON.stringify(dry.issues));
  assert.equal(dry.issues.length, 0);
  assert.equal(dry.summary.new_orders, 0);
  assert.equal(dry.ledger_unchanged, true);
  assert.equal(sha256File(f.ledger), ledgerBefore);

  // 2. 正式登记只追加 1 行 legacy_map，不改动已有账本行、不改入剪指纹
  const reg = legacyMapAction(f.dir, { check: false }, f.now);
  assert.equal(reg.ok, true);
  const rowsAfterReg = readOrders(f.dir);
  assert.equal(rowsAfterReg.length, rowsBefore + 1);
  assert.equal(rowsAfterReg[rowsAfterReg.length - 1].type, 'legacy_map');
  const s01MapEntry = rowsAfterReg[rowsAfterReg.length - 1].entries.find(e => e.shot === 'S01');
  const s02MapEntry = rowsAfterReg[rowsAfterReg.length - 1].entries.find(e => e.shot === 'S02');
  assert.equal(s01MapEntry.cut_sha256, f.shots.S01.cutSha);
  assert.equal(s02MapEntry.cut_sha256, f.shots.S02.cutSha);

  // 3. 导卡与本人通过回复（触发 verifyLegacySnapshotCuts 快照复核）
  draftAction(
    f.dir,
    'legacy-preview',
    { manifest: f.manifestPath, 'manifest-sha': f.manifestSha },
    f.now,
    f.opts,
  );
  const rep = draftAction(
    f.dir,
    'reply',
    { reply: makeReply(f.cards[0], f.now) },
    f.now,
    f.opts,
  );
  assert.equal(rep.decision, '通过');

  // 4. 升档（触发 verifyLegacyDraftEntry + verifyLegacySnapshotCuts）：按源草稿单号与平台号下单
  const upS01 = draftAction(
    f.dir,
    'upgrade',
    { draft: 'ord-s01-v1', order: 'up-s01-1080p' },
    f.now,
    f.opts,
  );
  assert.equal(upS01.order.draft_id, 'ord-s01-v1');
  assert.equal(upS01.order.platform_draft_id, 'plat-s01-v1');
  assert.equal(upS01.payload.draft_id, 'ord-s01-v1');
  assert.equal(upS01.payload.platform_draft_id, 'plat-s01-v1');

  const upS02 = draftAction(
    f.dir,
    'upgrade',
    { draft: 'ord-s02-v1', order: 'up-s02-1080p' },
    f.now,
    f.opts,
  );
  assert.equal(upS02.order.draft_id, 'ord-s02-v1');
  assert.equal(upS02.order.platform_draft_id, 'plat-s02-v1');
  assert.equal(upS02.payload.draft_id, 'ord-s02-v1');
  assert.equal(upS02.payload.platform_draft_id, 'plat-s02-v1');

  // 5. 对照：无派生记录时（撤掉派生记录）同一排字镜/修补镜必然报 CUT_ORDER_MISMATCH
  const fNoRec = createLegacyDeriveFixture(t, { withApproved: true, withDeriveRecords: false });
  const dryNoRec = legacyMapAction(fNoRec.dir, { check: true }, fNoRec.now);
  assert.equal(dryNoRec.ok, false);
  assert.ok(dryNoRec.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01'));
  assert.ok(dryNoRec.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S02'));
});

test('SC1 补充：处理脚本不在磁盘上时仍认相对路径+sha256；字符串写法与顶层字段同样可规范化', (t) => {
  const fNoScript = createLegacyDeriveFixture(t, {
    withApproved: true,
    withDeriveRecords: true,
    withScriptOnDisk: false,
  });
  assert.equal(existsSync(fNoScript.shots.S01.scriptAbs), false);

  const dry = legacyMapAction(fNoScript.dir, { check: true }, fNoScript.now);
  assert.equal(dry.ok, true, JSON.stringify(dry.issues));

  const trace = auditFilm(fNoScript.dir, { sha: fNoScript.shots.S01.cutRel });
  assert.equal(trace.found, true);
  assert.equal(trace.chain_display, 'video → trim → derive');
  assert.equal(trace.process.script_verified, false);

  // 字符串形式 source/output + process 字符串命令行
  const fStr = createLegacyDeriveFixture(t, { withApproved: true, withDeriveRecords: true });
  writeJson(fStr.shots.S02.recordAbs, {
    type: 'derive',
    shot: 'S02',
    source: fStr.shots.S02.sourceRel,
    source_sha256: fStr.shots.S02.sourceSha,
    output: fStr.shots.S02.cutRel,
    output_sha256: fStr.shots.S02.cutSha,
    process: 'ffmpeg -y -i shots/S02/v1/ord-s02-v1.mp4 shots/S02/v1/S02-patch.mp4',
  });
  const dryStr = legacyMapAction(fStr.dir, { check: true }, fStr.now);
  assert.equal(dryStr.ok, true, JSON.stringify(dryStr.issues));
  const scanStr = auditFilm(fStr.dir);
  assert.equal(scanStr.ok, true);
});

test('SC2：源稿哈希、输出哈希、处理脚本哈希不符时 legacy-map 报 CUT_ORDER_MISMATCH 且 audit 退出 2', (t) => {
  // 2a. 源稿哈希不符
  const fBadSrc = createLegacyDeriveFixture(t);
  const recBadSrc = readJson(fBadSrc.shots.S01.recordAbs);
  recBadSrc.source.sha256 = 'a'.repeat(64);
  writeJson(fBadSrc.shots.S01.recordAbs, recBadSrc);
  const dryBadSrc = legacyMapAction(fBadSrc.dir, { check: true }, fBadSrc.now);
  assert.equal(dryBadSrc.ok, false);
  const issueBadSrc = dryBadSrc.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueBadSrc, JSON.stringify(dryBadSrc.issues));
  assert.match(issueBadSrc.message, /源稿哈希不符/);
  const auditBadSrc = fBadSrc.signing.runVs(['audit', '--film', fBadSrc.dir, '--json'], fBadSrc.signing.envVerify);
  assert.equal(auditBadSrc.status, 2);
  assert.equal(JSON.parse(auditBadSrc.stdout).code, 'DERIVE_MISMATCH');

  // 2b. 输出哈希不符
  const fBadOut = createLegacyDeriveFixture(t);
  const recBadOut = readJson(fBadOut.shots.S02.recordAbs);
  recBadOut.output.sha256 = 'b'.repeat(64);
  writeJson(fBadOut.shots.S02.recordAbs, recBadOut);
  const dryBadOut = legacyMapAction(fBadOut.dir, { check: true }, fBadOut.now);
  assert.equal(dryBadOut.ok, false);
  const issueBadOut = dryBadOut.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S02');
  assert.ok(issueBadOut, JSON.stringify(dryBadOut.issues));
  assert.match(issueBadOut.message, /输出哈希不符/);
  const auditBadOut = fBadOut.signing.runVs(
    ['audit', '--film', fBadOut.dir, '--sha', fBadOut.shots.S02.cutRel, '--json'],
    fBadOut.signing.envVerify,
  );
  assert.equal(auditBadOut.status, 2);
  assert.equal(JSON.parse(auditBadOut.stdout).code, 'DERIVE_MISMATCH');

  // 2c. 脚本在磁盘上但内容被改（脚本哈希不符）
  const fBadScript = createLegacyDeriveFixture(t);
  writeFileSync(fBadScript.shots.S01.scriptAbs, '#!/usr/bin/env python3\nprint("tampered")\n');
  const dryBadScript = legacyMapAction(fBadScript.dir, { check: true }, fBadScript.now);
  assert.equal(dryBadScript.ok, false);
  const issueBadScript = dryBadScript.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueBadScript, JSON.stringify(dryBadScript.issues));
  assert.match(issueBadScript.message, /处理脚本哈希不符/);
  const auditBadScript = fBadScript.signing.runVs(['audit', '--film', fBadScript.dir, '--json'], fBadScript.signing.envVerify);
  assert.equal(auditBadScript.status, 2);
  assert.equal(JSON.parse(auditBadScript.stdout).code, 'DERIVE_MISMATCH');
});

test('SC2：源稿不属于本镜映射单号、镜头不符、处理方式为空、两份源稿或路径不绑定时照旧拒绝并给原因', (t) => {
  // 1) 同镜但未选中的另一单（ord-s01-alt）作为源稿 → legacy-map 报 CUT_ORDER_MISMATCH
  const fWrongOrder = createLegacyDeriveFixture(t);
  const alt = fWrongOrder.shots.S01.altDrafts[0];
  const recWrongOrder = readJson(fWrongOrder.shots.S01.recordAbs);
  recWrongOrder.source = { path: alt.rawRel, sha256: alt.rawSha };
  writeJson(fWrongOrder.shots.S01.recordAbs, recWrongOrder);
  const dryWrongOrder = legacyMapAction(fWrongOrder.dir, { check: true }, fWrongOrder.now);
  assert.equal(dryWrongOrder.ok, false);
  const issueWrongOrder = dryWrongOrder.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueWrongOrder, JSON.stringify(dryWrongOrder.issues));
  assert.match(issueWrongOrder.message, /ord-s01-v1/);

  // 2) 记录的镜头与本镜不符（写 S02 指向 S01 源稿与输出）→ legacy-map 与 audit 均拒绝
  const fWrongShot = createLegacyDeriveFixture(t);
  const recWrongShot = readJson(fWrongShot.shots.S01.recordAbs);
  recWrongShot.shot = 'S02';
  writeJson(fWrongShot.shots.S01.recordAbs, recWrongShot);
  const dryWrongShot = legacyMapAction(fWrongShot.dir, { check: true }, fWrongShot.now);
  assert.equal(dryWrongShot.ok, false);
  const issueWrongShot = dryWrongShot.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueWrongShot, JSON.stringify(dryWrongShot.issues));
  assert.match(issueWrongShot.message, /镜头/);
  const auditWrongShot = fWrongShot.signing.runVs(['audit', '--film', fWrongShot.dir, '--json'], fWrongShot.signing.envVerify);
  assert.equal(auditWrongShot.status, 2);

  // 2b) 缺少 shot 字段 → 同样拒绝
  const fNoShot = createLegacyDeriveFixture(t);
  const recNoShot = readJson(fNoShot.shots.S01.recordAbs);
  delete recNoShot.shot;
  writeJson(fNoShot.shots.S01.recordAbs, recNoShot);
  const dryNoShot = legacyMapAction(fNoShot.dir, { check: true }, fNoShot.now);
  assert.equal(dryNoShot.ok, false);
  assert.match(
    dryNoShot.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
    /缺少本镜编号/,
  );

  // 3) 处理方式为空（""、{}、仅 kind、缺 script sha256、绝对/越界路径）→ 全部拒绝
  for (const [label, badProcess, expectedMsg] of [
    ['empty-string', '   ', /处理方式为空/],
    ['empty-object', {}, /处理方式为空/],
    ['kind-only', { kind: 'patch' }, /处理方式为空/],
    ['script-no-sha', { script: 'scripts/typeset-s01.py' }, /脚本 sha256/],
    ['script-abs', { script: '/tmp/typeset.py', sha256: 'c'.repeat(64) }, /相对路径/],
    ['script-escape', { script: '../outside.py', sha256: 'c'.repeat(64) }, /越出片子目录/],
  ]) {
    const fProc = createLegacyDeriveFixture(t);
    const recProc = readJson(fProc.shots.S01.recordAbs);
    recProc.process = badProcess;
    writeJson(fProc.shots.S01.recordAbs, recProc);
    const dryProc = legacyMapAction(fProc.dir, { check: true }, fProc.now);
    assert.equal(dryProc.ok, false, `case ${label} should fail`);
    const issueProc = dryProc.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
    assert.ok(issueProc, `case ${label}: ${JSON.stringify(dryProc.issues)}`);
    assert.match(issueProc.message, expectedMsg, `case ${label}`);
    const auditProc = fProc.signing.runVs(['audit', '--film', fProc.dir, '--json'], fProc.signing.envVerify);
    assert.equal(auditProc.status, 2, `case ${label} audit should exit 2`);
  }

  // 4) 写了两份源稿（part_a + part_b 或 sources: [a, b]）→ 拒绝并提示应走拼接记录
  const fTwoParts = createLegacyDeriveFixture(t);
  const alt2 = fTwoParts.shots.S01.altDrafts[0];
  writeJson(fTwoParts.shots.S01.recordAbs, {
    type: 'derive',
    shot: 'S01',
    part_a: { path: fTwoParts.shots.S01.sourceRel, sha256: fTwoParts.shots.S01.sourceSha },
    part_b: { path: alt2.rawRel, sha256: alt2.rawSha },
    output: { path: fTwoParts.shots.S01.cutRel, sha256: fTwoParts.shots.S01.cutSha },
    process: { command: 'ffmpeg -i a -i b out.mp4' },
  });
  const dryTwoParts = legacyMapAction(fTwoParts.dir, { check: true }, fTwoParts.now);
  assert.equal(dryTwoParts.ok, false);
  const issueTwoParts = dryTwoParts.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueTwoParts, JSON.stringify(dryTwoParts.issues));
  assert.match(issueTwoParts.message, /拼接记录/);
  assert.equal(
    fTwoParts.signing.runVs(['audit', '--film', fTwoParts.dir, '--json'], fTwoParts.signing.envVerify).status,
    2,
  );

  const fTwoSources = createLegacyDeriveFixture(t);
  const alt3 = fTwoSources.shots.S01.altDrafts[0];
  writeJson(fTwoSources.shots.S01.recordAbs, {
    type: 'derive',
    shot: 'S01',
    sources: [
      { path: fTwoSources.shots.S01.sourceRel, sha256: fTwoSources.shots.S01.sourceSha },
      { path: alt3.rawRel, sha256: alt3.rawSha },
    ],
    output: { path: fTwoSources.shots.S01.cutRel, sha256: fTwoSources.shots.S01.cutSha },
    process: { command: 'ffmpeg -i a -i b out.mp4' },
  });
  const dryTwoSources = legacyMapAction(fTwoSources.dir, { check: true }, fTwoSources.now);
  assert.equal(dryTwoSources.ok, false);
  const issueTwoSources = dryTwoSources.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueTwoSources, JSON.stringify(dryTwoSources.issues));
  assert.match(issueTwoSources.message, /只能包含 1 份源稿/);
  assert.equal(
    fTwoSources.signing.runVs(['audit', '--film', fTwoSources.dir, '--json'], fTwoSources.signing.envVerify).status,
    2,
  );

  // 5) 单源镜试图用合法双源拼接记录蒙混 → 拒绝（单源镜不能使用拼接记录）
  const fSpliceForSingle = createLegacyDeriveFixture(t);
  unlinkSync(fSpliceForSingle.shots.S01.recordAbs);
  const alt4 = fSpliceForSingle.shots.S01.altDrafts[0];
  writeJson(join(fSpliceForSingle.dir, 'edit', 's01-splice.json'), {
    shot: 'S01',
    part_a: { path: fSpliceForSingle.shots.S01.sourceRel, sha256: fSpliceForSingle.shots.S01.sourceSha },
    part_b: { path: alt4.rawRel, sha256: alt4.rawSha },
    output: { path: fSpliceForSingle.shots.S01.cutRel, sha256: fSpliceForSingle.shots.S01.cutSha },
  });
  const drySpliceForSingle = legacyMapAction(fSpliceForSingle.dir, { check: true }, fSpliceForSingle.now);
  assert.equal(drySpliceForSingle.ok, false);
  const issueSpliceForSingle = drySpliceForSingle.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueSpliceForSingle, JSON.stringify(drySpliceForSingle.issues));
  assert.match(issueSpliceForSingle.message, /单源镜不能使用拼接记录/);

  // 6) 反过来：双源镜不能靠单稿派生记录顶替拼接校验
  const fDual = createLegacyMigrateFixture(t, { withApproved: true });
  unlinkSync(fDual.spliceInfo.recordAbs);
  writeJson(join(fDual.dir, 'edit', 's04-derive.json'), {
    type: 'derive',
    shot: 'S04',
    source: { path: fDual.spliceInfo.partA.path, sha256: fDual.spliceInfo.partA.sha256 },
    output: { path: fDual.spliceInfo.outputRel, sha256: fDual.spliceInfo.outputSha },
    process: { command: 'ffmpeg -i a out.mp4' },
  });
  const dryDual = legacyMapAction(fDual.dir, { check: true }, fDual.now);
  assert.equal(dryDual.ok, false);
  assert.ok(dryDual.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S04'));

  // 7) 源稿在账本无来路 → 拒绝
  const fUntracedSrc = createLegacyDeriveFixture(t);
  const fakeSrcRel = 'shots/S01/v1/untraced-src.mp4';
  const fakeSrcAbs = join(fUntracedSrc.dir, fakeSrcRel);
  writeFileSync(fakeSrcAbs, 'untraced-bytes');
  const recUntraced = readJson(fUntracedSrc.shots.S01.recordAbs);
  recUntraced.source = { path: fakeSrcRel, sha256: sha256File(fakeSrcAbs) };
  writeJson(fUntracedSrc.shots.S01.recordAbs, recUntraced);
  const dryUntraced = legacyMapAction(fUntracedSrc.dir, { check: true }, fUntracedSrc.now);
  assert.equal(dryUntraced.ok, false);
  assert.match(
    dryUntraced.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
    /没有合法来路/,
  );

  // 8) 派生输出同字节拷贝到另一路径（output.path 与入剪文件不符）→ 拒绝
  const fCopied = createLegacyDeriveFixture(t);
  const copyRel = 'shots/S01/v1/S01-typeset-copy.mp4';
  writeFileSync(join(fCopied.dir, copyRel), readFileSync(fCopied.shots.S01.cutAbs));
  writeFileSync(
    fCopied.csvPath,
    readFileSync(fCopied.csvPath, 'utf8').replaceAll(fCopied.shots.S01.cutRel, copyRel),
  );
  const dryCopied = legacyMapAction(fCopied.dir, { check: true }, fCopied.now);
  assert.equal(dryCopied.ok, false);
  assert.match(
    dryCopied.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
    /输出路径/,
  );

  // 9) 两份派生记录重复声明同一输出 → 冲突拒绝
  const fDup = createLegacyDeriveFixture(t);
  writeJson(join(fDup.dir, 'edit', 's01-derive-dup.json'), readJson(fDup.shots.S01.recordAbs));
  const dryDup = legacyMapAction(fDup.dir, { check: true }, fDup.now);
  assert.equal(dryDup.ok, false);
  assert.match(
    dryDup.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
    /重复记录/,
  );
  assert.equal(
    fDup.signing.runVs(['audit', '--film', fDup.dir, '--json'], fDup.signing.envVerify).status,
    2,
  );
});

test('SC2 运行时快照复核：登记后删改派生记录时 reply 与 upgrade 均拒绝且账本不变', (t) => {
  // a) 登记 + 导卡后、回复前删掉 S01 派生记录 → reply 拒绝且账本不变
  const fBeforeReply = createLegacyDeriveFixture(t);
  legacyMapAction(fBeforeReply.dir, { check: false }, fBeforeReply.now);
  draftAction(
    fBeforeReply.dir,
    'legacy-preview',
    { manifest: fBeforeReply.manifestPath, 'manifest-sha': fBeforeReply.manifestSha },
    fBeforeReply.now,
    fBeforeReply.opts,
  );
  unlinkSync(fBeforeReply.shots.S01.recordAbs);
  const ledgerBeforeReply = sha256File(fBeforeReply.ledger);
  assert.throws(
    () => draftAction(fBeforeReply.dir, 'reply', { reply: makeReply(fBeforeReply.cards[0], fBeforeReply.now) }, fBeforeReply.now, fBeforeReply.opts),
    /不属于账本单号/,
  );
  assert.equal(sha256File(fBeforeReply.ledger), ledgerBeforeReply);

  // b) 回复通过后、升档前把 S02 派生记录的 process 置空 → upgrade 拒绝且账本不变
  const fBeforeUp = createLegacyDeriveFixture(t);
  legacyMapAction(fBeforeUp.dir, { check: false }, fBeforeUp.now);
  draftAction(
    fBeforeUp.dir,
    'legacy-preview',
    { manifest: fBeforeUp.manifestPath, 'manifest-sha': fBeforeUp.manifestSha },
    fBeforeUp.now,
    fBeforeUp.opts,
  );
  draftAction(
    fBeforeUp.dir,
    'reply',
    { reply: makeReply(fBeforeUp.cards[0], fBeforeUp.now) },
    fBeforeUp.now,
    fBeforeUp.opts,
  );
  const recS02 = readJson(fBeforeUp.shots.S02.recordAbs);
  recS02.process = { command: '   ' };
  writeJson(fBeforeUp.shots.S02.recordAbs, recS02);
  const ledgerBeforeUp = sha256File(fBeforeUp.ledger);
  assert.throws(
    () => draftAction(fBeforeUp.dir, 'upgrade', { draft: 'ord-s02-v1', order: 'up-s02-bad' }, fBeforeUp.now, fBeforeUp.opts),
    /处理方式为空/,
  );
  assert.equal(sha256File(fBeforeUp.ledger), ledgerBeforeUp);
  assert.equal(readOrders(fBeforeUp.dir).some(r => r.order_id === 'up-s02-bad'), false);
});

test('SC3：audit 按派生记录补齐「源稿 → 派生稿」来路链，忽略 edl/assemble-check，哈希不符退出 2', (t) => {
  const f = createLegacyDeriveFixture(t);
  // 放普通 edl.json 与 assemble-check.json，确认不被误判为派生记录
  writeJson(join(f.dir, 'edit', 'edl.json'), {
    source: 'shots/S01/v1/ord-s01-v1.mp4',
    output: 'edit/master.mov',
  });
  writeJson(join(f.dir, 'edit', 'assemble-check.json'), {
    type: 'assemble_check',
    schema: 1,
    pass: true,
  });

  // 1. 全盘扫描：退出码 0，untraced_count === 0，排字镜与修补镜均标为 source: 'derive'
  const scanCli = f.signing.runVs(['audit', '--film', f.dir, '--json'], f.signing.envVerify);
  assert.equal(scanCli.status, 0, scanCli.stderr || scanCli.stdout);
  const scan = JSON.parse(scanCli.stdout);
  assert.equal(scan.ok, true);
  assert.equal(scan.untraced_count, 0);
  const s01Traced = scan.traced.find(item => item.path === f.shots.S01.cutRel);
  const s02Traced = scan.traced.find(item => item.path === f.shots.S02.cutRel);
  assert.equal(s01Traced?.source, 'derive');
  assert.equal(s01Traced?.step, 'derive');
  assert.equal(s01Traced?.derive_record, f.shots.S01.recordRel);
  assert.equal(s02Traced?.source, 'derive');
  assert.equal(s02Traced?.step, 'derive');
  assert.equal(s02Traced?.derive_record, f.shots.S02.recordRel);

  // 2. 单文件追踪：排字镜（collect -> trim -> derive）与修补镜（collect -> derive）
  const traceS01Cli = f.signing.runVs(
    ['audit', '--film', f.dir, '--sha', f.shots.S01.cutRel, '--json'],
    f.signing.envVerify,
  );
  assert.equal(traceS01Cli.status, 0, traceS01Cli.stderr || traceS01Cli.stdout);
  const traceS01 = JSON.parse(traceS01Cli.stdout);
  assert.deepEqual(traceS01.steps, ['video', 'trim', 'derive']);
  assert.equal(traceS01.chain_display, 'video → trim → derive');
  assert.equal(traceS01.derive_record, f.shots.S01.recordRel);
  assert.equal(traceS01.process.script, f.shots.S01.scriptRel);
  assert.equal(traceS01.process.sha256, f.shots.S01.scriptSha);
  assert.equal(traceS01.process.script_verified, true);
  assert.equal(traceS01.chain[traceS01.chain.length - 2].order_id, 'ord-s01-v1');

  const traceS02Cli = f.signing.runVs(
    ['audit', '--film', f.dir, '--sha', f.shots.S02.cutSha, '--json'],
    f.signing.envVerify,
  );
  assert.equal(traceS02Cli.status, 0, traceS02Cli.stderr || traceS02Cli.stdout);
  const traceS02 = JSON.parse(traceS02Cli.stdout);
  assert.deepEqual(traceS02.steps, ['video', 'derive']);
  assert.equal(traceS02.chain_display, 'video → derive');
  assert.equal(traceS02.derive_record, f.shots.S02.recordRel);
  assert.match(traceS02.process.command, /^ffmpeg /);
  assert.equal(traceS02.chain[0].order_id, 'ord-s02-v1');

  // 3. 悬空软链脚本 → 退出 2（DERIVE_MISMATCH）
  const fDangling = createLegacyDeriveFixture(t, { withScriptOnDisk: false });
  mkdirSync(join(fDangling.dir, 'scripts'), { recursive: true });
  symlinkSync('/nonexistent-target-for-test.py', fDangling.shots.S01.scriptAbs);
  const auditDangling = fDangling.signing.runVs(
    ['audit', '--film', fDangling.dir, '--json'],
    fDangling.signing.envVerify,
  );
  assert.equal(auditDangling.status, 2);
  assert.equal(JSON.parse(auditDangling.stdout).code, 'DERIVE_MISMATCH');

  // 4. normalizeDeriveRecord 基础边界
  assert.equal(normalizeDeriveRecord(null), null);
  assert.equal(normalizeDeriveRecord([]), null);
});

test('R1 预审回归：双源冲突禁回退、异单回执禁伪造派生、手工 import 补齐 derive 链、旧 derived-video 兼容、缺失脚本祖先软链越界拦截', (t) => {
  // 1a) P1 #1：S04 拼接输入两份均为 A + import 备注列 A/B + 同输出加一份 A 单稿派生记录 → 仍必须报 CUT_ORDER_MISMATCH，不能回退放行
  const fDualConflict = createLegacyMigrateFixture(t, { withApproved: true });
  writeJson(fDualConflict.spliceInfo.recordAbs, {
    shot: 'S04',
    part_a: { path: fDualConflict.spliceInfo.partA.path, sha256: fDualConflict.spliceInfo.partA.sha256 },
    part_b: { path: fDualConflict.spliceInfo.partA.path, sha256: fDualConflict.spliceInfo.partA.sha256 },
    output: { path: fDualConflict.spliceInfo.outputRel, sha256: fDualConflict.spliceInfo.outputSha },
  });
  const impDual = fDualConflict.signing.runVs(
    [
      'import',
      '--film',
      fDualConflict.dir,
      '--shot',
      'S04',
      '--file',
      fDualConflict.spliceInfo.outputRel,
      '--source',
      'manual',
      '--note',
      'spliced from ord-s04-a and ord-s04-b',
      '--json',
    ],
    fDualConflict.signing.envVerify,
  );
  assert.equal(impDual.status, 0);
  writeJson(join(fDualConflict.dir, 'edit', 's04-derive.json'), {
    type: 'derive',
    shot: 'S04',
    source: { path: fDualConflict.spliceInfo.partA.path, sha256: fDualConflict.spliceInfo.partA.sha256 },
    output: { path: fDualConflict.spliceInfo.outputRel, sha256: fDualConflict.spliceInfo.outputSha },
    process: { command: 'ffmpeg -i a out.mp4' },
  });
  const dryDualConflict = legacyMapAction(fDualConflict.dir, { check: true }, fDualConflict.now);
  assert.equal(dryDualConflict.ok, false);
  assert.ok(dryDualConflict.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S04'));

  // 1b) P1 #1：正确 AB 与错误 AA 两份拼接记录并存 → 仍必须报 CUT_ORDER_MISMATCH，不能回退 findShotDualSpliceMatch 放行
  const fDualDupSplice = createLegacyMigrateFixture(t, { withApproved: true });
  writeJson(join(fDualDupSplice.dir, 'edit', 'z-s04-splice-aa.json'), {
    shot: 'S04',
    part_a: { path: fDualDupSplice.spliceInfo.partA.path, sha256: fDualDupSplice.spliceInfo.partA.sha256 },
    part_b: { path: fDualDupSplice.spliceInfo.partA.path, sha256: fDualDupSplice.spliceInfo.partA.sha256 },
    output: { path: fDualDupSplice.spliceInfo.outputRel, sha256: fDualDupSplice.spliceInfo.outputSha },
  });
  const dryDualDup = legacyMapAction(fDualDupSplice.dir, { check: true }, fDualDupSplice.now);
  assert.equal(dryDualDup.ok, false);
  assert.ok(dryDualDup.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S04'));

  // 2a) P1 #2：把 S01 入剪文件替换成未选中另一单（ord-s01-alt）的收取字节，CSV/derive output 按实填写、source 仍指 ord-s01-v1 → 必须拒绝，不能借派生记录升错稿
  const fAltBytes = createLegacyDeriveFixture(t);
  const altDraft = fAltBytes.shots.S01.altDrafts[0];
  writeFileSync(fAltBytes.shots.S01.cutAbs, readFileSync(altDraft.rawAbs));
  const swappedSha = sha256File(fAltBytes.shots.S01.cutAbs);
  assert.equal(swappedSha, altDraft.rawSha);
  writeFileSync(
    fAltBytes.csvPath,
    readFileSync(fAltBytes.csvPath, 'utf8').replaceAll(fAltBytes.shots.S01.cutSha, swappedSha),
  );
  const recAltBytes = readJson(fAltBytes.shots.S01.recordAbs);
  recAltBytes.output.sha256 = swappedSha;
  writeJson(fAltBytes.shots.S01.recordAbs, recAltBytes);
  const dryAltBytes = legacyMapAction(fAltBytes.dir, { check: true }, fAltBytes.now);
  assert.equal(dryAltBytes.ok, false);
  const issueAltBytes = dryAltBytes.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueAltBytes, JSON.stringify(dryAltBytes.issues));
  assert.match(issueAltBytes.message, /冲突/);
  const auditAltBytes = fAltBytes.signing.runVs(
    ['audit', '--film', fAltBytes.dir, '--json'],
    fAltBytes.signing.envVerify,
  );
  assert.equal(auditAltBytes.status, 2);
  assert.equal(JSON.parse(auditAltBytes.stdout).code, 'DERIVE_MISMATCH');

  // 2b) P1 #2：合法派生输出同时存在手工 import 记录 → 映射放行且 audit 追踪保留完整 derive 链（而非停在 import）
  const fManualImp = createLegacyDeriveFixture(t);
  const impOk = fManualImp.signing.runVs(
    [
      'import',
      '--film',
      fManualImp.dir,
      '--shot',
      'S01',
      '--file',
      fManualImp.shots.S01.cutRel,
      '--source',
      'manual',
      '--note',
      'legacy manual import of S01-typeset',
      '--json',
    ],
    fManualImp.signing.envVerify,
  );
  assert.equal(impOk.status, 0);
  const dryManualImp = legacyMapAction(fManualImp.dir, { check: true }, fManualImp.now);
  assert.equal(dryManualImp.ok, true, JSON.stringify(dryManualImp.issues));
  const traceManualImp = auditFilm(fManualImp.dir, { sha: fManualImp.shots.S01.cutRel });
  assert.deepEqual(traceManualImp.steps, ['video', 'trim', 'derive']);
  assert.equal(traceManualImp.chain_display, 'video → trim → derive');
  assert.equal(traceManualImp.derive_record, fManualImp.shots.S01.recordRel);

  // 3) P2 #3：旧格式 source_video/derived_video 记录即使文件名含 derive（如 S01-derived-video.json）也不被误判为新派生记录
  const fLegacyDerived = createLegacyDeriveFixture(t, { withDeriveRecords: false });
  writeJson(fLegacyDerived.shots.S02.recordAbs, {
    type: 'derive',
    shot: 'S02',
    source: { path: fLegacyDerived.shots.S02.sourceRel, sha256: fLegacyDerived.shots.S02.sourceSha },
    output: { path: fLegacyDerived.shots.S02.cutRel, sha256: fLegacyDerived.shots.S02.cutSha },
    process: { command: 'ffmpeg -i a b' },
  });
  writeJson(join(fLegacyDerived.dir, 'edit', 'S01-derived-video.json'), {
    source_video: {
      order_id: 'ord-s01-v1',
      path: fLegacyDerived.shots.S01.sourceRel,
      sha256: fLegacyDerived.shots.S01.sourceSha,
    },
    derived_video: {
      path: fLegacyDerived.shots.S01.cutRel,
      sha256: fLegacyDerived.shots.S01.cutSha,
    },
  });
  const impLegacyS01 = fLegacyDerived.signing.runVs(
    [
      'import',
      '--film',
      fLegacyDerived.dir,
      '--shot',
      'S01',
      '--file',
      fLegacyDerived.shots.S01.cutRel,
      '--source',
      'manual',
      '--note',
      'legacy derived_video',
      '--json',
    ],
    fLegacyDerived.signing.envVerify,
  );
  assert.equal(impLegacyS01.status, 0);
  const dryLegacyDerived = legacyMapAction(fLegacyDerived.dir, { check: true }, fLegacyDerived.now);
  assert.equal(dryLegacyDerived.ok, true, JSON.stringify(dryLegacyDerived.issues));
  const scanLegacyDerived = auditFilm(fLegacyDerived.dir);
  assert.equal(scanLegacyDerived.ok, true);

  // 4) P2 #4：缺失脚本的父目录是片外软链（alias/typeset.py，alias -> /tmp）→ 映射与 audit 均拒绝
  const fParentLink = createLegacyDeriveFixture(t, { withScriptOnDisk: false });
  symlinkSync('/tmp', join(fParentLink.dir, 'alias'));
  const recParentLink = readJson(fParentLink.shots.S01.recordAbs);
  recParentLink.process.script = 'alias/nonexistent-typeset-s01.py';
  writeJson(fParentLink.shots.S01.recordAbs, recParentLink);
  const dryParentLink = legacyMapAction(fParentLink.dir, { check: true }, fParentLink.now);
  assert.equal(dryParentLink.ok, false);
  const issueParentLink = dryParentLink.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueParentLink, JSON.stringify(dryParentLink.issues));
  assert.match(issueParentLink.message, /越出片子目录/);
  const auditParentLink = fParentLink.signing.runVs(
    ['audit', '--film', fParentLink.dir, '--json'],
    fParentLink.signing.envVerify,
  );
  assert.equal(auditParentLink.status, 2);
  assert.equal(JSON.parse(auditParentLink.stdout).code, 'DERIVE_MISMATCH');
});

test('R2 预审回归：同输出新旧异源混写/拆文件冲突拒收、合法双源拼接名含 derived 不误判、手工 import 不掩盖异单派生记录', (t) => {
  // 1a) P1 #1 合写在同一 JSON：新 source 指 ord-s01-v1、旧 source_video 指 ord-s01-alt，output 与 derived_video 指向同一文件 → 必须拒绝
  const fMixedOne = createLegacyDeriveFixture(t);
  const alt1 = fMixedOne.shots.S01.altDrafts[0];
  const recMixedOne = readJson(fMixedOne.shots.S01.recordAbs);
  recMixedOne.source_video = { order_id: alt1.draft.order_id, path: alt1.rawRel, sha256: alt1.rawSha };
  recMixedOne.derived_video = { path: fMixedOne.shots.S01.cutRel, sha256: fMixedOne.shots.S01.cutSha };
  writeJson(fMixedOne.shots.S01.recordAbs, recMixedOne);
  const dryMixedOne = legacyMapAction(fMixedOne.dir, { check: true }, fMixedOne.now);
  assert.equal(dryMixedOne.ok, false);
  const issueMixedOne = dryMixedOne.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueMixedOne, JSON.stringify(dryMixedOne.issues));
  assert.match(issueMixedOne.message, /source_video/);
  assert.equal(
    fMixedOne.signing.runVs(['audit', '--film', fMixedOne.dir, '--json'], fMixedOne.signing.envVerify).status,
    2,
  );

  // 1b) P1 #1 拆成两份 JSON（按文件名排序前后两种顺序均测）：旧 source_video 指 ord-s01-alt + 新 derive 指 ord-s01-v1 → 均必须拒绝
  for (const legacyFileName of ['a-s01-derived-video.json', 'z-s01-derived-video.json']) {
    const fSplit = createLegacyDeriveFixture(t);
    const alt2 = fSplit.shots.S01.altDrafts[0];
    writeJson(join(fSplit.dir, 'edit', legacyFileName), {
      source_video: { order_id: alt2.draft.order_id, path: alt2.rawRel, sha256: alt2.rawSha },
      derived_video: { path: fSplit.shots.S01.cutRel, sha256: fSplit.shots.S01.cutSha },
    });
    const drySplit = legacyMapAction(fSplit.dir, { check: true }, fSplit.now);
    assert.equal(drySplit.ok, false, `split ${legacyFileName} should fail`);
    const issueSplit = drySplit.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
    assert.ok(issueSplit, `split ${legacyFileName}: ${JSON.stringify(drySplit.issues)}`);
    assert.match(issueSplit.message, /重复记录/);
    const auditSplit = fSplit.signing.runVs(
      ['audit', '--film', fSplit.dir, '--json'],
      fSplit.signing.envVerify,
    );
    assert.equal(auditSplit.status, 2, `split ${legacyFileName} audit should exit 2`);
  }

  // 2) P2 #2 合法双源 part_a/part_b 拼接记录未写 type，文件名改为 edit/S04-derived.json → 干跑与 audit 均应照旧通过
  const fDualNamedDerived = createLegacyMigrateFixture(t, { withApproved: true });
  const originalSplice = readJson(fDualNamedDerived.spliceInfo.recordAbs);
  unlinkSync(fDualNamedDerived.spliceInfo.recordAbs);
  writeJson(join(fDualNamedDerived.dir, 'edit', 'S04-derived.json'), originalSplice);
  const dryDualNamed = legacyMapAction(fDualNamedDerived.dir, { check: true }, fDualNamedDerived.now);
  assert.equal(dryDualNamed.ok, true, JSON.stringify(dryDualNamed.issues));
  const auditDualNamed = fDualNamedDerived.signing.runVs(
    ['audit', '--film', fDualNamedDerived.dir, '--json'],
    fDualNamedDerived.signing.envVerify,
  );
  assert.equal(auditDualNamed.status, 0, auditDualNamed.stderr || auditDualNamed.stdout);

  // 3) 补充：手工 import 备注写映射单号 ord-s01-v1，但派生记录指向另一单 ord-s01-alt → 映射拒绝（不沿用 import 绕过）
  const fImpConflict = createLegacyDeriveFixture(t);
  const alt3 = fImpConflict.shots.S01.altDrafts[0];
  const impNote = fImpConflict.signing.runVs(
    [
      'import',
      '--film',
      fImpConflict.dir,
      '--shot',
      'S01',
      '--file',
      fImpConflict.shots.S01.cutRel,
      '--source',
      'manual',
      '--note',
      'derived from ord-s01-v1',
      '--json',
    ],
    fImpConflict.signing.envVerify,
  );
  assert.equal(impNote.status, 0);
  const recAlt = readJson(fImpConflict.shots.S01.recordAbs);
  recAlt.source = { path: alt3.rawRel, sha256: alt3.rawSha };
  writeJson(fImpConflict.shots.S01.recordAbs, recAlt);
  const dryImpConflict = legacyMapAction(fImpConflict.dir, { check: true }, fImpConflict.now);
  assert.equal(dryImpConflict.ok, false);
  assert.ok(dryImpConflict.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01'));
});

// ======================== #729：多源合成与无脚本手修 ========================

test('#729 SC1：三源合成镜放行 legacy-map、reply 与 upgrade；升档只取主源稿单号，辅助源稿不占名额不下单；audit 补齐三份源稿来路链', (t) => {
  const f = createLegacyDeriveMultiManualFixture(t, { withApproved: true, withDeriveRecords: true });
  const ledgerBefore = sha256File(f.ledger);
  const rowsBefore = readOrders(f.dir).length;

  // 1. CLI 只读干跑：退出码 0，无 CUT_ORDER_MISMATCH，新下单 0，账本不变，S01 不进双源镜名额
  const dryCli = f.signing.runVs(
    ['order', 'legacy-map', '--film', f.dir, '--check', '--json'],
    f.signing.envVerify,
  );
  assert.equal(dryCli.status, 0, dryCli.stderr || dryCli.stdout);
  const dry = JSON.parse(dryCli.stdout);
  assert.equal(dry.ok, true, JSON.stringify(dry.issues));
  assert.equal(dry.issues.length, 0);
  assert.equal(dry.summary.new_orders, 0);
  assert.equal(dry.summary.draft_entries, 5);
  assert.deepEqual(dry.summary.dual_source_shots, []);
  assert.equal(dry.ledger_unchanged, true);
  assert.equal(sha256File(f.ledger), ledgerBefore);

  // 2. 正式登记只追加 1 行 legacy_map，S01 仅对应主源稿单号 ord-mm-s01-v1
  const reg = legacyMapAction(f.dir, { check: false }, f.now);
  assert.equal(reg.ok, true);
  const rowsAfterReg = readOrders(f.dir);
  assert.equal(rowsAfterReg.length, rowsBefore + 1);
  const s01Entries = rowsAfterReg[rowsAfterReg.length - 1].entries.filter(e => e.shot === 'S01');
  assert.equal(s01Entries.length, 1);
  assert.equal(s01Entries[0].order_id, 'ord-mm-s01-v1');
  assert.equal(s01Entries[0].cut_sha256, f.shots.S01.cutSha);

  // 3. 导卡与本人通过回复（快照复核放行）
  draftAction(
    f.dir,
    'legacy-preview',
    { manifest: f.manifestPath, 'manifest-sha': f.manifestSha },
    f.now,
    f.opts,
  );
  const rep = draftAction(
    f.dir,
    'reply',
    { reply: makeReply(f.cards[0], f.now) },
    f.now,
    f.opts,
  );
  assert.equal(rep.decision, '通过');

  // 4. 升档 S01：只按主源稿单号 ord-mm-s01-v1 下 1 单，不产生辅助源稿的新单，不需要双源 scope 签批
  const orderCountBeforeUp = readOrders(f.dir).filter(r => r.type === 'order').length;
  const upS01 = draftAction(
    f.dir,
    'upgrade',
    { draft: 'ord-mm-s01-v1', order: 'up-mm-s01-1080p' },
    f.now,
    f.opts,
  );
  assert.equal(upS01.order.draft_id, 'ord-mm-s01-v1');
  assert.equal(upS01.order.platform_draft_id, 'plat-mm-s01-v1');
  assert.equal(upS01.payload.draft_id, 'ord-mm-s01-v1');
  assert.equal(upS01.payload.platform_draft_id, 'plat-mm-s01-v1');
  const orderRowsAfterUp = readOrders(f.dir).filter(r => r.type === 'order');
  assert.equal(orderRowsAfterUp.length, orderCountBeforeUp + 1);
  assert.equal(
    orderRowsAfterUp.filter(r => r.phase === 'upgrade').map(r => r.draft_id).join(','),
    'ord-mm-s01-v1',
  );

  // 5. audit 单文件追踪补齐主源稿 + 两份辅助源稿的完整来路链
  const traceCli = f.signing.runVs(
    ['audit', '--film', f.dir, '--sha', f.shots.S01.cutRel, '--json'],
    f.signing.envVerify,
  );
  assert.equal(traceCli.status, 0, traceCli.stderr || traceCli.stdout);
  const trace = JSON.parse(traceCli.stdout);
  assert.equal(trace.found, true);
  assert.equal(trace.multi_source, true);
  assert.equal(trace.reproducible, true);
  assert.equal(trace.manual_no_script, false);
  assert.deepEqual(trace.steps, ['video', 'trim', 'derive']);
  assert.equal(trace.chain_display, 'video → trim → derive');
  assert.equal(trace.primary_input.found, true);
  assert.equal(trace.primary_input.sha256, f.shots.S01.sourceSha);
  assert.equal(trace.auxiliary_inputs.length, 2);
  assert.deepEqual(
    trace.auxiliary_inputs.map(x => x.sha256),
    f.shots.S01.auxSources.map(a => a.sha256),
  );
  assert.equal(trace.auxiliary_inputs[0].chain[0].order_id, 'ord-mm-s03-v1');
  assert.equal(trace.auxiliary_inputs[1].chain[0].order_id, 'ord-mm-s04-v1');
  assert.equal(trace.derive_inputs.length, 3);
  assert.ok(trace.derive_inputs.every(item => item.found));

  // 6. primary_source 别名写法同样放行
  const fAlias = createLegacyDeriveMultiManualFixture(t, { usePrimarySourceAlias: true });
  const dryAlias = legacyMapAction(fAlias.dir, { check: true }, fAlias.now);
  assert.equal(dryAlias.ok, true, JSON.stringify(dryAlias.issues));

  // 7. 对照：撤掉派生记录时三源合成镜必然报 CUT_ORDER_MISMATCH
  const fNoRec = createLegacyDeriveMultiManualFixture(t, { withDeriveRecords: false });
  const dryNoRec = legacyMapAction(fNoRec.dir, { check: true }, fNoRec.now);
  assert.equal(dryNoRec.ok, false);
  assert.ok(dryNoRec.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01'));
});

test('#729 SC2：无脚本手修记录（参数文件+蒙版清单+手修标记）放行 legacy-map/reply/upgrade；audit 单列为「手修、不可复现」不与可复现派生合并统计', (t) => {
  const f = createLegacyDeriveMultiManualFixture(t, { withApproved: true, withDeriveRecords: true });
  const ledgerBefore = sha256File(f.ledger);

  // 1. legacy-map 干跑、登记、回复与升档均放行
  const dry = legacyMapAction(f.dir, { check: true }, f.now);
  assert.equal(dry.ok, true, JSON.stringify(dry.issues));
  assert.equal(dry.summary.new_orders, 0);
  assert.equal(sha256File(f.ledger), ledgerBefore);

  legacyMapAction(f.dir, { check: false }, f.now);
  draftAction(
    f.dir,
    'legacy-preview',
    { manifest: f.manifestPath, 'manifest-sha': f.manifestSha },
    f.now,
    f.opts,
  );
  draftAction(
    f.dir,
    'reply',
    { reply: makeReply(f.cards[0], f.now) },
    f.now,
    f.opts,
  );
  const upS02 = draftAction(
    f.dir,
    'upgrade',
    { draft: 'ord-mm-s02-v1', order: 'up-mm-s02-1080p' },
    f.now,
    f.opts,
  );
  assert.equal(upS02.order.draft_id, 'ord-mm-s02-v1');
  assert.equal(upS02.order.platform_draft_id, 'plat-mm-s02-v1');

  // 2. audit 全盘扫描：退出码 0，untraced 为 0；手修镜单列在 manual_non_reproducible，不混入 traced 与 reproducible_derives
  const scanCli = f.signing.runVs(['audit', '--film', f.dir, '--json'], f.signing.envVerify);
  assert.equal(scanCli.status, 0, scanCli.stderr || scanCli.stdout);
  const scan = JSON.parse(scanCli.stdout);
  assert.equal(scan.ok, true);
  assert.equal(scan.untraced_count, 0);
  assert.equal(scan.reproducible_derive_count, 2);
  assert.deepEqual(
    scan.reproducible_derives.map(item => item.shot).sort(),
    ['S01', 'S05'],
  );
  assert.equal(scan.manual_non_reproducible_count, 1);
  assert.equal(scan.manual_non_reproducible.length, 1);
  const s02Manual = scan.manual_non_reproducible[0];
  assert.equal(s02Manual.shot, 'S02');
  assert.equal(s02Manual.path, f.shots.S02.cutRel);
  assert.equal(s02Manual.category, '手修、不可复现');
  assert.equal(s02Manual.reproducible, false);
  assert.equal(s02Manual.manual_no_script, true);
  assert.equal(s02Manual.process.params_file.sha256, f.shots.S02.paramsSha);
  assert.equal(s02Manual.process.masks.count, 4);
  assert.equal(scan.traced.some(item => item.path === f.shots.S02.cutRel), false);
  assert.equal(scan.reproducible_derives.some(item => item.shot === 'S02'), false);

  // 3. audit 单文件追踪（JSON 与纯文本均显式标明「手修、不可复现」）
  const traceJsonCli = f.signing.runVs(
    ['audit', '--film', f.dir, '--sha', f.shots.S02.cutRel, '--json'],
    f.signing.envVerify,
  );
  assert.equal(traceJsonCli.status, 0, traceJsonCli.stderr || traceJsonCli.stdout);
  const traceS02 = JSON.parse(traceJsonCli.stdout);
  assert.equal(traceS02.found, true);
  assert.equal(traceS02.manual_no_script, true);
  assert.equal(traceS02.reproducible, false);
  assert.equal(traceS02.category, '手修、不可复现');
  assert.match(traceS02.chain_display, /手修、不可复现/);

  const traceTextCli = f.signing.runVs(
    ['audit', '--film', f.dir, '--sha', f.shots.S02.cutRel],
    f.signing.envVerify,
  );
  assert.equal(traceTextCli.status, 0);
  assert.match(traceTextCli.stdout, /手修、不可复现/);

  // 4. 蒙版清单使用目录内相对文件名 + process.mode: "无脚本手修" 同样放行
  const fRelMask = createLegacyDeriveMultiManualFixture(t);
  const recRel = readJson(fRelMask.shots.S02.recordAbs);
  delete recRel.process.manual_no_script;
  recRel.process.mode = '无脚本手修';
  recRel.process.masks.files = fRelMask.shots.S02.maskFiles.map(m => ({
    path: m.name,
    sha256: m.sha256,
  }));
  writeJson(fRelMask.shots.S02.recordAbs, recRel);
  const dryRel = legacyMapAction(fRelMask.dir, { check: true }, fRelMask.now);
  assert.equal(dryRel.ok, true, JSON.stringify(dryRel.issues));
  assert.equal(auditFilm(fRelMask.dir).manual_non_reproducible_count, 1);

  // 5. 对照：撤掉手修派生记录时 S02 报 CUT_ORDER_MISMATCH
  const fNoRec = createLegacyDeriveMultiManualFixture(t, { withDeriveRecords: false });
  const dryNoRec = legacyMapAction(fNoRec.dir, { check: true }, fNoRec.now);
  assert.equal(dryNoRec.ok, false);
  assert.ok(dryNoRec.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S02'));
});

test('#729 SC3：多源合成异常与「两份源稿都属于本镜单号」照旧拒绝并给出原因', (t) => {
  // 1) 主源稿不属于本镜映射单号（换成同镜未选中另一单 ord-mm-s01-alt）
  const fWrongPrimary = createLegacyDeriveMultiManualFixture(t);
  const alt = fWrongPrimary.shots.S01.altDrafts[0];
  const recWrongPrimary = readJson(fWrongPrimary.shots.S01.recordAbs);
  recWrongPrimary.source = { path: alt.rawRel, sha256: alt.rawSha };
  writeJson(fWrongPrimary.shots.S01.recordAbs, recWrongPrimary);
  const dryWrongPrimary = legacyMapAction(fWrongPrimary.dir, { check: true }, fWrongPrimary.now);
  assert.equal(dryWrongPrimary.ok, false);
  const issueWrongPrimary = dryWrongPrimary.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueWrongPrimary, JSON.stringify(dryWrongPrimary.issues));
  assert.match(issueWrongPrimary.message, /ord-mm-s01-v1/);

  // 2) 任一辅助源稿在账本没有合法来路
  const fUntracedAux = createLegacyDeriveMultiManualFixture(t);
  const fakeAuxRel = 'shots/S03/v1/untraced-aux.mp4';
  const fakeAuxAbs = join(fUntracedAux.dir, fakeAuxRel);
  writeFileSync(fakeAuxAbs, 'untraced-aux-bytes');
  const recUntracedAux = readJson(fUntracedAux.shots.S01.recordAbs);
  recUntracedAux.auxiliary_sources[1] = { path: fakeAuxRel, sha256: sha256File(fakeAuxAbs) };
  writeJson(fUntracedAux.shots.S01.recordAbs, recUntracedAux);
  const dryUntracedAux = legacyMapAction(fUntracedAux.dir, { check: true }, fUntracedAux.now);
  assert.equal(dryUntracedAux.ok, false);
  assert.match(
    dryUntracedAux.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
    /辅助源稿 #2.*没有合法来路/,
  );
  const auditUntracedAux = fUntracedAux.signing.runVs(['audit', '--film', fUntracedAux.dir, '--json'], fUntracedAux.signing.envVerify);
  assert.equal(auditUntracedAux.status, 2);
  assert.equal(JSON.parse(auditUntracedAux.stdout).code, 'DERIVE_MISMATCH');

  // 3) 任一辅助源稿哈希不符
  const fBadAuxSha = createLegacyDeriveMultiManualFixture(t);
  const recBadAuxSha = readJson(fBadAuxSha.shots.S01.recordAbs);
  recBadAuxSha.auxiliary_sources[0].sha256 = 'f'.repeat(64);
  writeJson(fBadAuxSha.shots.S01.recordAbs, recBadAuxSha);
  const dryBadAuxSha = legacyMapAction(fBadAuxSha.dir, { check: true }, fBadAuxSha.now);
  assert.equal(dryBadAuxSha.ok, false);
  assert.match(
    dryBadAuxSha.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
    /辅助源稿 #1 哈希不符/,
  );
  assert.equal(
    fBadAuxSha.signing.runVs(['audit', '--film', fBadAuxSha.dir, '--json'], fBadAuxSha.signing.envVerify).status,
    2,
  );

  // 4) 辅助源稿为空数组、重复源稿、同时写 source 与 primary_source
  for (const [label, mutate, expectedMsg] of [
    ['empty-aux', (rec) => { rec.auxiliary_sources = []; }, /非空数组/],
    ['dup-aux-primary', (rec) => { rec.auxiliary_sources = [rec.source]; }, /重复源稿/],
    ['dup-aux-self', (rec) => { rec.auxiliary_sources = [rec.auxiliary_sources[0], rec.auxiliary_sources[0]]; }, /重复源稿/],
    ['both-primary-fields', (rec) => { rec.primary_source = rec.source; }, /不能同时填写/],
  ]) {
    const fCase = createLegacyDeriveMultiManualFixture(t);
    const rec = readJson(fCase.shots.S01.recordAbs);
    mutate(rec);
    writeJson(fCase.shots.S01.recordAbs, rec);
    const dryCase = legacyMapAction(fCase.dir, { check: true }, fCase.now);
    assert.equal(dryCase.ok, false, `case ${label} should fail`);
    assert.match(
      dryCase.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
      expectedMsg,
      `case ${label}`,
    );
    assert.equal(
      fCase.signing.runVs(['audit', '--film', fCase.dir, '--json'], fCase.signing.envVerify).status,
      2,
      `case ${label} audit should exit 2`,
    );
  }

  // 5a) 两份源稿都属于本镜单号（S01 主源 ord-mm-s01-v1 + 辅助 ord-mm-s01-alt）→ 拒绝并提示应走拼接记录
  const fSameShot = createLegacyDeriveMultiManualFixture(t);
  const altSame = fSameShot.shots.S01.altDrafts[0];
  const recSameShot = readJson(fSameShot.shots.S01.recordAbs);
  recSameShot.auxiliary_sources = [{ path: altSame.rawRel, sha256: altSame.rawSha }];
  writeJson(fSameShot.shots.S01.recordAbs, recSameShot);
  const drySameShot = legacyMapAction(fSameShot.dir, { check: true }, fSameShot.now);
  assert.equal(drySameShot.ok, false);
  const issueSameShot = drySameShot.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueSameShot, JSON.stringify(drySameShot.issues));
  assert.match(issueSameShot.message, /拼接记录/);
  assert.equal(
    fSameShot.signing.runVs(['audit', '--film', fSameShot.dir, '--json'], fSameShot.signing.envVerify).status,
    2,
  );

  // 5b) 即便用异镜手工 import 企图遮盖本镜另一单号，仍拒绝（不得绕过拼接记录约束）
  const impMask = fSameShot.signing.runVs(
    [
      'import',
      '--film',
      fSameShot.dir,
      '--shot',
      'S03',
      '--file',
      altSame.rawRel,
      '--source',
      'manual',
      '--note',
      'attempt to mask same-shot order',
      '--json',
    ],
    fSameShot.signing.envVerify,
  );
  assert.equal(impMask.status, 0);
  const drySameShotMasked = legacyMapAction(fSameShot.dir, { check: true }, fSameShot.now);
  assert.equal(drySameShotMasked.ok, false);
  assert.match(
    drySameShotMasked.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
    /拼接记录/,
  );

  // 5c) 双源镜（#697 夹具 S04）企图用多源派生记录顶替拼接记录 → 拒绝并提示应走拼接记录
  const fDualSub = createLegacyMigrateFixture(t, { withApproved: true });
  unlinkSync(fDualSub.spliceInfo.recordAbs);
  writeJson(join(fDualSub.dir, 'edit', 's04-derive.json'), {
    type: 'derive',
    shot: 'S04',
    source: { path: fDualSub.spliceInfo.partA.path, sha256: fDualSub.spliceInfo.partA.sha256 },
    auxiliary_sources: [{ path: fDualSub.spliceInfo.partB.path, sha256: fDualSub.spliceInfo.partB.sha256 }],
    output: { path: fDualSub.spliceInfo.outputRel, sha256: fDualSub.spliceInfo.outputSha },
    process: { command: 'ffmpeg -i a -i b out.mp4' },
  });
  const dryDualSub = legacyMapAction(fDualSub.dir, { check: true }, fDualSub.now);
  assert.equal(dryDualSub.ok, false);
  const issueDualSub = dryDualSub.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S04');
  assert.ok(issueDualSub, JSON.stringify(dryDualSub.issues));
  assert.match(issueDualSub.message, /拼接记录/);
  assert.equal(
    fDualSub.signing.runVs(['audit', '--film', fDualSub.dir, '--json'], fDualSub.signing.envVerify).status,
    2,
  );
});

test('#729 SC3：无脚本手修参数/蒙版哈希不符、清单缺文件/多文件、手修标记缺失、混写脚本命令与运行时篡改均拒绝', (t) => {
  // 1) 参数文件哈希不符
  const fBadParam = createLegacyDeriveMultiManualFixture(t);
  writeFileSync(fBadParam.shots.S02.paramsAbs, '{"tampered":true}\n');
  const dryBadParam = legacyMapAction(fBadParam.dir, { check: true }, fBadParam.now);
  assert.equal(dryBadParam.ok, false);
  assert.match(
    dryBadParam.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S02')?.message || '',
    /参数文件哈希不符/,
  );
  const auditBadParam = fBadParam.signing.runVs(['audit', '--film', fBadParam.dir, '--json'], fBadParam.signing.envVerify);
  assert.equal(auditBadParam.status, 2);
  assert.equal(JSON.parse(auditBadParam.stdout).code, 'DERIVE_MISMATCH');

  // 2) 任一蒙版哈希不符
  const fBadMask = createLegacyDeriveMultiManualFixture(t);
  writeFileSync(fBadMask.shots.S02.maskFiles[2].abs, 'tampered-mask-003');
  const dryBadMask = legacyMapAction(fBadMask.dir, { check: true }, fBadMask.now);
  assert.equal(dryBadMask.ok, false);
  assert.match(
    dryBadMask.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S02')?.message || '',
    /蒙版文件哈希不符/,
  );
  assert.equal(
    fBadMask.signing.runVs(['audit', '--film', fBadMask.dir, '--json'], fBadMask.signing.envVerify).status,
    2,
  );

  // 3) 清单缺文件（磁盘多出未登记蒙版，或清单漏写 1 张）
  const fMissingInManifest = createLegacyDeriveMultiManualFixture(t);
  writeFileSync(join(fMissingInManifest.shots.S02.masksDirAbs, 'mask_005_extra.png'), 'unlisted-mask');
  const dryMissing = legacyMapAction(fMissingInManifest.dir, { check: true }, fMissingInManifest.now);
  assert.equal(dryMissing.ok, false);
  assert.match(
    dryMissing.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S02')?.message || '',
    /蒙版清单缺少目录中的文件/,
  );
  assert.equal(
    fMissingInManifest.signing.runVs(['audit', '--film', fMissingInManifest.dir, '--json'], fMissingInManifest.signing.envVerify).status,
    2,
  );

  // 4) 清单多文件（清单列了磁盘不存在的蒙版，或磁盘删掉 1 张）
  const fExtraInManifest = createLegacyDeriveMultiManualFixture(t);
  unlinkSync(fExtraInManifest.shots.S02.maskFiles[1].abs);
  const dryExtra = legacyMapAction(fExtraInManifest.dir, { check: true }, fExtraInManifest.now);
  assert.equal(dryExtra.ok, false);
  assert.match(
    dryExtra.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S02')?.message || '',
    /蒙版清单多出文件/,
  );
  assert.equal(
    fExtraInManifest.signing.runVs(['audit', '--film', fExtraInManifest.dir, '--json'], fExtraInManifest.signing.envVerify).status,
    2,
  );

  // 5) 手修标记缺失、manual_no_script: false、混写脚本/命令、重复蒙版、count 不符、越界路径
  for (const [label, mutate, expectedMsg] of [
    ['missing-marker', (rec) => { delete rec.process.manual_no_script; }, /缺少「无脚本手修」标记/],
    ['false-marker', (rec) => { rec.process.manual_no_script = false; }, /缺少「无脚本手修」标记/],
    ['mix-command', (rec) => { rec.process.command = 'ffmpeg -i a b'; }, /不得同时填写脚本或命令/],
    ['mix-script', (rec) => { rec.process.script = 'scripts/fake.py'; rec.process.sha256 = 'a'.repeat(64); }, /不得同时填写脚本或命令/],
    ['dup-mask', (rec) => { rec.process.masks.files.push(rec.process.masks.files[0]); rec.process.masks.count = rec.process.masks.files.length; }, /重复文件/],
    ['bad-count', (rec) => { rec.process.masks.count = 99; }, /count.*不符/],
    ['mask-outside-dir', (rec, fx) => { rec.process.masks.files[0] = { path: fx.shots.S03.cutRel, sha256: fx.shots.S03.cutSha }; }, /不在蒙版目录内/],
    ['params-abs', (rec) => { rec.process.params_file.path = '/tmp/params.json'; }, /相对路径/],
  ]) {
    const fCase = createLegacyDeriveMultiManualFixture(t);
    const rec = readJson(fCase.shots.S02.recordAbs);
    mutate(rec, fCase);
    writeJson(fCase.shots.S02.recordAbs, rec);
    const dryCase = legacyMapAction(fCase.dir, { check: true }, fCase.now);
    assert.equal(dryCase.ok, false, `case ${label} should fail`);
    assert.match(
      dryCase.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S02')?.message || '',
      expectedMsg,
      `case ${label}`,
    );
    assert.equal(
      fCase.signing.runVs(['audit', '--film', fCase.dir, '--json'], fCase.signing.envVerify).status,
      2,
      `case ${label} audit should exit 2`,
    );
  }

  // 6) 蒙版目录含悬空软链 → 拒绝
  const fDanglingMask = createLegacyDeriveMultiManualFixture(t);
  symlinkSync('/nonexistent-mask-target.png', join(fDanglingMask.shots.S02.masksDirAbs, 'bad-link.png'));
  const dryDanglingMask = legacyMapAction(fDanglingMask.dir, { check: true }, fDanglingMask.now);
  assert.equal(dryDanglingMask.ok, false);
  assert.match(
    dryDanglingMask.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S02')?.message || '',
    /软链/,
  );

  // 7) 运行时快照复核：登记后、reply 前改辅助源稿 → reply 拒收；reply 后、upgrade 前改参数文件或删手修标记 → upgrade 拒收且账本不变
  const fSnapReply = createLegacyDeriveMultiManualFixture(t);
  legacyMapAction(fSnapReply.dir, { check: false }, fSnapReply.now);
  draftAction(
    fSnapReply.dir,
    'legacy-preview',
    { manifest: fSnapReply.manifestPath, 'manifest-sha': fSnapReply.manifestSha },
    fSnapReply.now,
    fSnapReply.opts,
  );
  const recSnapS01 = readJson(fSnapReply.shots.S01.recordAbs);
  recSnapS01.auxiliary_sources[0].sha256 = '0'.repeat(64);
  writeJson(fSnapReply.shots.S01.recordAbs, recSnapS01);
  const ledgerBeforeSnapReply = sha256File(fSnapReply.ledger);
  assert.throws(
    () => draftAction(fSnapReply.dir, 'reply', { reply: makeReply(fSnapReply.cards[0], fSnapReply.now) }, fSnapReply.now, fSnapReply.opts),
    /辅助源稿 #1 哈希不符/,
  );
  assert.equal(sha256File(fSnapReply.ledger), ledgerBeforeSnapReply);

  const fSnapUp = createLegacyDeriveMultiManualFixture(t);
  legacyMapAction(fSnapUp.dir, { check: false }, fSnapUp.now);
  draftAction(
    fSnapUp.dir,
    'legacy-preview',
    { manifest: fSnapUp.manifestPath, 'manifest-sha': fSnapUp.manifestSha },
    fSnapUp.now,
    fSnapUp.opts,
  );
  draftAction(
    fSnapUp.dir,
    'reply',
    { reply: makeReply(fSnapUp.cards[0], fSnapUp.now) },
    fSnapUp.now,
    fSnapUp.opts,
  );
  const recSnapS02 = readJson(fSnapUp.shots.S02.recordAbs);
  delete recSnapS02.process.manual_no_script;
  writeJson(fSnapUp.shots.S02.recordAbs, recSnapS02);
  const ledgerBeforeSnapUp = sha256File(fSnapUp.ledger);
  assert.throws(
    () => draftAction(fSnapUp.dir, 'upgrade', { draft: 'ord-mm-s02-v1', order: 'up-mm-s02-bad' }, fSnapUp.now, fSnapUp.opts),
    /缺少「无脚本手修」标记/,
  );
  assert.equal(sha256File(fSnapUp.ledger), ledgerBeforeSnapUp);
  assert.equal(readOrders(fSnapUp.dir).some(r => r.order_id === 'up-mm-s02-bad'), false);
});

test('#729 R1 P1 回归：同镜第二单按备注归属的手工导入裁剪稿作辅助源（手修与 primary_source+脚本）均被 audit 与 orders 独立拦截；异镜合法导入辅助稿照常放行', (t) => {
  // 1a) 无脚本手修写法：主源 ord-mm-s01-v1 + 辅助源为本镜另一单 ord-mm-s01-alt 的 importAsset 裁剪稿（备注唯一引用 ord-mm-s01-alt）
  const fManualSameShot = createLegacyDeriveMultiManualFixture(t);
  const cropBRel = 'shots/S01/v2/ord-mm-s01-alt-manual-crop.mp4';
  const cropBAbs = join(fManualSameShot.dir, cropBRel);
  writeFileSync(cropBAbs, 'synthetic-manual-crop-of-ord-mm-s01-alt');
  const cropBSha = sha256File(cropBAbs);
  importAsset(fManualSameShot.dir, {
    shot: 'S01',
    file: cropBRel,
    source: 'manual',
    note: 'manual trim derived from ord-mm-s01-alt',
  });
  const paramsRel = 'shots/S01/v1/manual/s01-params.json';
  const paramsAbs = join(fManualSameShot.dir, paramsRel);
  writeJson(paramsAbs, { shot: 'S01', mode: 'manual' });
  const paramsSha = sha256File(paramsAbs);
  const masksDirRel = 'shots/S01/v1/manual/masks';
  const mask1Rel = `${masksDirRel}/m01.png`;
  mkdirSync(join(fManualSameShot.dir, masksDirRel), { recursive: true });
  writeFileSync(join(fManualSameShot.dir, mask1Rel), 'synthetic-s01-mask-1');
  const mask1Sha = sha256File(join(fManualSameShot.dir, mask1Rel));

  writeJson(fManualSameShot.shots.S01.recordAbs, {
    type: 'derive',
    shot: 'S01',
    source: { path: fManualSameShot.shots.S01.sourceRel, sha256: fManualSameShot.shots.S01.sourceSha },
    auxiliary_sources: [{ path: cropBRel, sha256: cropBSha }],
    output: { path: fManualSameShot.shots.S01.cutRel, sha256: fManualSameShot.shots.S01.cutSha },
    process: {
      kind: 'manual_repair',
      manual_no_script: true,
      params_file: { path: paramsRel, sha256: paramsSha },
      masks: { dir: masksDirRel, files: [{ path: mask1Rel, sha256: mask1Sha }] },
    },
  });
  const dryManualSame = legacyMapAction(fManualSameShot.dir, { check: true }, fManualSameShot.now);
  assert.equal(dryManualSame.ok, false);
  const issueManualSame = dryManualSame.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01');
  assert.ok(issueManualSame, JSON.stringify(dryManualSame.issues));
  assert.match(issueManualSame.message, /拼接记录/);
  const auditManualSame = fManualSameShot.signing.runVs(
    ['audit', '--film', fManualSameShot.dir, '--json'],
    fManualSameShot.signing.envVerify,
  );
  assert.equal(auditManualSame.status, 2);
  assert.equal(JSON.parse(auditManualSame.stdout).code, 'DERIVE_MISMATCH');

  // 1b) primary_source + 脚本写法：同镜另一单 ord-mm-s01-alt 的备注归属导入稿作辅助源 → 同样拒绝
  const fScriptSameShot = createLegacyDeriveMultiManualFixture(t, { usePrimarySourceAlias: true });
  const cropB2Rel = 'shots/S01/v2/ord-mm-s01-alt-crop2.mp4';
  const cropB2Abs = join(fScriptSameShot.dir, cropB2Rel);
  writeFileSync(cropB2Abs, 'synthetic-manual-crop-2-of-ord-mm-s01-alt');
  const cropB2Sha = sha256File(cropB2Abs);
  importAsset(fScriptSameShot.dir, {
    shot: 'S01',
    file: cropB2Rel,
    source: 'manual',
    note: 'cropped clip from ord-mm-s01-alt',
  });
  const recScriptSame = readJson(fScriptSameShot.shots.S01.recordAbs);
  recScriptSame.auxiliary_sources = [{ path: cropB2Rel, sha256: cropB2Sha }];
  writeJson(fScriptSameShot.shots.S01.recordAbs, recScriptSame);
  const dryScriptSame = legacyMapAction(fScriptSameShot.dir, { check: true }, fScriptSameShot.now);
  assert.equal(dryScriptSame.ok, false);
  assert.match(
    dryScriptSame.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
    /拼接记录/,
  );
  assert.equal(
    fScriptSameShot.signing.runVs(['audit', '--film', fScriptSameShot.dir, '--json'], fScriptSameShot.signing.envVerify).status,
    2,
  );

  // 1c) 合法异镜导入裁剪稿（S03 备注引用 ord-mm-s03-v1）作 S01 辅助源 → audit 与 legacy-map 均放行
  const fCrossImport = createLegacyDeriveMultiManualFixture(t);
  const cropS03Rel = 'shots/S03/v1/ord-mm-s03-v1-manual-crop.mp4';
  const cropS03Abs = join(fCrossImport.dir, cropS03Rel);
  writeFileSync(cropS03Abs, 'synthetic-manual-crop-of-ord-mm-s03-v1');
  const cropS03Sha = sha256File(cropS03Abs);
  importAsset(fCrossImport.dir, {
    shot: 'S03',
    file: cropS03Rel,
    source: 'manual',
    note: 'manual crop from ord-mm-s03-v1',
  });
  const recCross = readJson(fCrossImport.shots.S01.recordAbs);
  recCross.auxiliary_sources = [
    { path: cropS03Rel, sha256: cropS03Sha },
    recCross.auxiliary_sources[1],
  ];
  writeJson(fCrossImport.shots.S01.recordAbs, recCross);
  const dryCross = legacyMapAction(fCrossImport.dir, { check: true }, fCrossImport.now);
  assert.equal(dryCross.ok, true, JSON.stringify(dryCross.issues));
  assert.equal(
    fCrossImport.signing.runVs(['audit', '--film', fCrossImport.dir, '--json'], fCrossImport.signing.envVerify).status,
    0,
  );

  // 1d) orders.mjs 独立拦截单测：直接调用 verifySingleDraftDeriveCut，撤掉 orders.mjs 辅助源拦截块本用例必变红
  const rowsSame = readOrders(fScriptSameShot.dir);
  const baseIdxSame = buildLineageIndex(rowsSame);
  const cutAbs = fScriptSameShot.shots.S01.cutAbs;
  const cutSha = fScriptSameShot.shots.S01.cutSha;
  const entryS01 = {
    shot: 'S01',
    order_id: 'ord-mm-s01-v1',
    cut_file: fScriptSameShot.shots.S01.cutRel,
    cut_sha256: cutSha,
  };
  const infoS01 = { cutAbs, cutReal: realpathSync(cutAbs), actualCutSha: cutSha };
  const makeInjectedCtx = (auxShas, baseIdx) => ({
    baseLineageIndex: baseIdx,
    spliceLineage: {
      errors: [],
      nodes: new Map([
        [
          cutSha,
          {
            sha256: cutSha,
            source: 'derive',
            step: 'derive',
            shot: 'S01',
            path: fScriptSameShot.shots.S01.cutRel,
            derive_record: fScriptSameShot.shots.S01.recordRel,
            input_sha: fScriptSameShot.shots.S01.sourceSha,
            multi_source: true,
            auxiliary_input_shas: auxShas,
          },
        ],
      ]),
    },
  });

  // 同镜备注归属导入稿 → orders.mjs 独立拒绝
  const resImportSame = verifySingleDraftDeriveCut(
    fScriptSameShot.dir,
    rowsSame,
    'S01',
    entryS01,
    infoS01,
    makeInjectedCtx([cropB2Sha], baseIdxSame),
  );
  assert.equal(resImportSame.ok, false);
  assert.match(resImportSame.message, /拼接记录/);

  // 同镜直接收取原稿 → orders.mjs 独立拒绝
  const resDirectSame = verifySingleDraftDeriveCut(
    fScriptSameShot.dir,
    rowsSame,
    'S01',
    entryS01,
    infoS01,
    makeInjectedCtx([fScriptSameShot.shots.S01.altDrafts[0].rawSha], baseIdxSame),
  );
  assert.equal(resDirectSame.ok, false);
  assert.match(resDirectSame.message, /拼接记录/);

  // 异镜导入裁剪稿 → orders.mjs 独立放行
  const rowsCross = readOrders(fCrossImport.dir);
  const baseIdxCross = buildLineageIndex(rowsCross);
  const cutCrossAbs = fCrossImport.shots.S01.cutAbs;
  const cutCrossSha = fCrossImport.shots.S01.cutSha;
  const resCrossOk = verifySingleDraftDeriveCut(
    fCrossImport.dir,
    rowsCross,
    'S01',
    {
      shot: 'S01',
      order_id: 'ord-mm-s01-v1',
      cut_file: fCrossImport.shots.S01.cutRel,
      cut_sha256: cutCrossSha,
    },
    { cutAbs: cutCrossAbs, cutReal: realpathSync(cutCrossAbs), actualCutSha: cutCrossSha },
    {
      baseLineageIndex: baseIdxCross,
      spliceLineage: {
        errors: [],
        nodes: new Map([
          [
            cutCrossSha,
            {
              sha256: cutCrossSha,
              source: 'derive',
              step: 'derive',
              shot: 'S01',
              path: fCrossImport.shots.S01.cutRel,
              derive_record: fCrossImport.shots.S01.recordRel,
              input_sha: fCrossImport.shots.S01.sourceSha,
              multi_source: true,
              auxiliary_input_shas: [cropS03Sha],
            },
          ],
        ]),
      },
    },
  );
  assert.equal(resCrossOk.ok, true, resCrossOk.message);
});

test('#729 R1 P2 回归：带 params_file 的旧脚本派生记录照常放行（含基线已登记后回复与升档）；显式手修+脚本与无脚本缺标记继续拒绝', (t) => {
  // 1) 单稿夹具保留真实脚本、相符哈希和完整命令，附带脚本参数文件 process.params_file（无手修标记与蒙版）→ 审计、干跑、登记、回复、升档全通过
  const fLegacyParams = createLegacyDeriveFixture(t, { withApproved: true, withDeriveRecords: true });
  const scriptParamsRel = 'scripts/typeset-s01-params.json';
  const scriptParamsAbs = join(fLegacyParams.dir, scriptParamsRel);
  writeJson(scriptParamsAbs, { fontSize: 36, offsetY: 12 });
  const scriptParamsSha = sha256File(scriptParamsAbs);
  const recS01 = readJson(fLegacyParams.shots.S01.recordAbs);
  recS01.process.command = `python3 ${fLegacyParams.shots.S01.scriptRel} --params ${scriptParamsRel}`;
  recS01.process.params_file = { path: scriptParamsRel, sha256: scriptParamsSha };
  writeJson(fLegacyParams.shots.S01.recordAbs, recS01);

  const auditLegacy = fLegacyParams.signing.runVs(
    ['audit', '--film', fLegacyParams.dir, '--json'],
    fLegacyParams.signing.envVerify,
  );
  assert.equal(auditLegacy.status, 0, auditLegacy.stderr || auditLegacy.stdout);
  const scanLegacy = JSON.parse(auditLegacy.stdout);
  assert.equal(scanLegacy.ok, true);
  assert.equal(scanLegacy.manual_non_reproducible_count, 0);
  assert.equal(scanLegacy.reproducible_derive_count, 2);

  const dryLegacy = legacyMapAction(fLegacyParams.dir, { check: true }, fLegacyParams.now);
  assert.equal(dryLegacy.ok, true, JSON.stringify(dryLegacy.issues));

  // 2) 模拟「基线 #721 已完成 legacy-map 登记与导卡后切到当前版本」：随后回复与升档不被拒
  const fPostMigrate = createLegacyDeriveFixture(t, { withApproved: true, withDeriveRecords: true });
  // 先按基线形态登记 legacy_map 和 legacy-preview，再在 edit/ 派生记录中保留基线允许的 process.params_file 附加字段
  legacyMapAction(fPostMigrate.dir, { check: false }, fPostMigrate.now);
  draftAction(
    fPostMigrate.dir,
    'legacy-preview',
    { manifest: fPostMigrate.manifestPath, 'manifest-sha': fPostMigrate.manifestSha },
    fPostMigrate.now,
    fPostMigrate.opts,
  );
  const postRec = readJson(fPostMigrate.shots.S01.recordAbs);
  postRec.process.command = `python3 ${fPostMigrate.shots.S01.scriptRel} --params scripts/s01.json`;
  postRec.process.params_file = 'scripts/s01.json';
  writeJson(fPostMigrate.shots.S01.recordAbs, postRec);

  const repPost = draftAction(
    fPostMigrate.dir,
    'reply',
    { reply: makeReply(fPostMigrate.cards[0], fPostMigrate.now) },
    fPostMigrate.now,
    fPostMigrate.opts,
  );
  assert.equal(repPost.decision, '通过');
  const upPost = draftAction(
    fPostMigrate.dir,
    'upgrade',
    { draft: 'ord-s01-v1', order: 'up-s01-legacy-params-1080p' },
    fPostMigrate.now,
    fPostMigrate.opts,
  );
  assert.equal(upPost.order.draft_id, 'ord-s01-v1');
  assert.equal(upPost.order.platform_draft_id, 'plat-s01-v1');

  // 3) 显式手修声明 + 脚本/命令 混写 → 继续拒绝
  for (const [label, mutate] of [
    ['explicit-bool-plus-script', (rec) => { rec.process.manual_no_script = true; }],
    ['explicit-mode-plus-script', (rec) => { rec.process.mode = '无脚本手修'; }],
    ['explicit-kind-plus-script', (rec) => { rec.process.kind = 'manual_no_script'; }],
  ]) {
    const fMix = createLegacyDeriveFixture(t);
    const rec = readJson(fMix.shots.S01.recordAbs);
    mutate(rec);
    writeJson(fMix.shots.S01.recordAbs, rec);
    const dryMix = legacyMapAction(fMix.dir, { check: true }, fMix.now);
    assert.equal(dryMix.ok, false, `case ${label} should fail`);
    assert.match(
      dryMix.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
      /不得同时填写脚本或命令/,
      `case ${label}`,
    );
    assert.equal(
      fMix.signing.runVs(['audit', '--film', fMix.dir, '--json'], fMix.signing.envVerify).status,
      2,
      `case ${label} audit should exit 2`,
    );
  }

  // 4) 无脚本无命令、仅给 params_file（或 params_file+masks）却缺手修标记 → 继续拒绝
  const fNoScriptNoMark = createLegacyDeriveFixture(t);
  const recNoMark = readJson(fNoScriptNoMark.shots.S01.recordAbs);
  recNoMark.process = {
    params_file: { path: scriptParamsRel, sha256: scriptParamsSha },
  };
  writeJson(fNoScriptNoMark.shots.S01.recordAbs, recNoMark);
  const dryNoMark = legacyMapAction(fNoScriptNoMark.dir, { check: true }, fNoScriptNoMark.now);
  assert.equal(dryNoMark.ok, false);
  assert.match(
    dryNoMark.issues.find(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S01')?.message || '',
    /缺少「无脚本手修」标记/,
  );
  assert.equal(
    fNoScriptNoMark.signing.runVs(['audit', '--film', fNoScriptNoMark.dir, '--json'], fNoScriptNoMark.signing.envVerify).status,
    2,
  );
});
