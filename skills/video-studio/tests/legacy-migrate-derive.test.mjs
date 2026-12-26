import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { auditFilm, normalizeDeriveRecord } from '../scripts/lib/audit.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import {
  draftAction,
  legacyMapAction,
  readOrders,
} from '../scripts/lib/orders.mjs';
import { createLegacyDeriveFixture } from './fixtures/legacy-migrate-derive/make-fixture.mjs';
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
