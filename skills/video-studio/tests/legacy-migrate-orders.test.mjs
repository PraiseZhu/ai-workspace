import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  appendOrderRecord,
  checkLegacyProductionSegment,
  draftAction,
  legacyMapAction,
  readOrders,
} from '../scripts/lib/orders.mjs';
import { auditFilm } from '../scripts/lib/audit.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { createLegacyMigrateFixture } from './fixtures/legacy-migrate/make-fixture.mjs';

function makeReply(cardMeta, now, overrides = {}) {
  return {
    role: 'user',
    segment: cardMeta.segment,
    card: cardMeta.card,
    message_id: `msg-${cardMeta.segment}`,
    sent_at: new Date(now - 1000).toISOString(),
    text: `通过 ${cardMeta.card}`,
    decision: '通过',
    ...overrides,
  };
}

test('SC1 未登记映射且存在 approved.json 时旧卡登记/回复/升档全部被拒绝，账本不变', (t) => {
  // 1. 直接登记旧卡被拒
  const f1 = createLegacyMigrateFixture(t, { withApproved: true });
  const before1 = readFileSync(f1.ledger);
  assert.throws(
    () => draftAction(f1.dir, 'legacy-preview', { manifest: f1.manifestPath, 'manifest-sha': f1.manifestSha }, f1.now, f1.opts),
    /已有定稿分镜/,
  );
  assert.deepEqual(readFileSync(f1.ledger), before1);

  // 2. 先在无 approved.json 时登记旧卡，再放入 approved.json（无 legacy_map）→ 回复和升档均被拒
  const f2 = createLegacyMigrateFixture(t, { withApproved: false });
  draftAction(f2.dir, 'legacy-preview', { manifest: f2.manifestPath, 'manifest-sha': f2.manifestSha }, f2.now, f2.opts);
  const c1 = f2.cards[0];
  // 在放入 approved.json 前先准备一条通过回复场景（用于单独验证升档被拒）
  const f3 = createLegacyMigrateFixture(t, { withApproved: false });
  draftAction(f3.dir, 'legacy-preview', { manifest: f3.manifestPath, 'manifest-sha': f3.manifestSha }, f3.now, f3.opts);
  draftAction(f3.dir, 'reply', { reply: makeReply(f3.cards[0], f3.now) }, f3.now, f3.opts);

  mkdirSync(join(f2.dir, 'board', 'v1'), { recursive: true });
  writeFileSync(join(f2.dir, 'board', 'v1', 'approved.json'), JSON.stringify({ script: { version: 1 } }));
  const beforeReply = readFileSync(f2.ledger);
  assert.throws(
    () => draftAction(f2.dir, 'reply', { reply: makeReply(c1, f2.now) }, f2.now, f2.opts),
    /已有定稿分镜/,
  );
  assert.deepEqual(readFileSync(f2.ledger), beforeReply);

  mkdirSync(join(f3.dir, 'board', 'v1'), { recursive: true });
  writeFileSync(join(f3.dir, 'board', 'v1', 'approved.json'), JSON.stringify({ script: { version: 1 } }));
  const beforeUpgrade = readFileSync(f3.ledger);
  assert.throws(
    () => draftAction(f3.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01' }, f3.now, f3.opts),
    /已有定稿分镜/,
  );
  assert.deepEqual(readFileSync(f3.ledger), beforeUpgrade);
});

test('SC1 登记映射后即使有 approved.json，旧卡登记、含 12 位卡号的本人回复与按映射升档均放行，且账本只追加', (t) => {
  const f = createLegacyMigrateFixture(t, { withApproved: true, useArchivedVideoFallback: true });
  const beforeBytes = readFileSync(f.ledger);
  const beforeLines = readOrders(f.dir).length;

  // --check 只读干跑：不改账本，覆盖全部卡、制作段、原稿与本机镜
  const dryRun = legacyMapAction(f.dir, { check: true }, f.now);
  assert.equal(dryRun.ok, true, JSON.stringify(dryRun.issues));
  assert.equal(dryRun.summary.cards, 3);
  assert.equal(dryRun.summary.production_segments, 4);
  assert.equal(dryRun.summary.draft_entries, 6);
  assert.equal(dryRun.summary.local_entries, 1);
  assert.equal(dryRun.summary.submitted_orders, 0);
  assert.deepEqual(dryRun.summary.cross_card_segments, ['2']);
  assert.deepEqual(dryRun.summary.dual_source_shots, ['S04']);
  assert.deepEqual(dryRun.summary.non_latest_shots, ['S02', 'S04']);
  assert.deepEqual(readFileSync(f.ledger), beforeBytes);

  // 正式登记：只追加一行 legacy_map，原有字节逐字保留，且不可重复登记
  const reg = legacyMapAction(f.dir, { check: false }, f.now);
  assert.equal(reg.ok, true);
  assert.equal(reg.record.type, 'legacy_map');
  assert.equal(reg.record.board_version, 'v1');
  assert.equal(reg.record.manifest_sha256, f.manifestSha);
  const afterRegBytes = readFileSync(f.ledger);
  assert.equal(afterRegBytes.subarray(0, beforeBytes.length).equals(beforeBytes), true);
  assert.equal(readOrders(f.dir).length, beforeLines + 1);
  assert.throws(() => legacyMapAction(f.dir, { check: false }, f.now), /不可重复登记/);

  // 放行旧卡登记
  const previewRes = draftAction(
    f.dir,
    'legacy-preview',
    { manifest: f.manifestPath, 'manifest-sha': f.manifestSha },
    f.now,
    f.opts,
  );
  assert.equal(previewRes.cards.length, 3);

  // 放行含 12 位卡号的本人回复
  const c1 = f.cards[0];
  const replyRes = draftAction(f.dir, 'reply', { reply: makeReply(c1, f.now) }, f.now, f.opts);
  assert.equal(replyRes.card, c1.card);
  assert.equal(replyRes.decision, '通过');

  // 放行按映射升档（S01 属于单卡制作段 1）
  const up = draftAction(f.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01' }, f.now, f.opts);
  assert.deepEqual(up.payload, {
    draft_id: 'ord-s01-v1',
    platform_draft_id: 'plat-s01-v1',
    draft: false,
    resolution: '1080p',
  });
  assert.equal(up.order.card, c1.card);
});

test('SC2 跨两张原卡的制作段单卡通过判未通过，两卡都通过才通过并放行升档', (t) => {
  const f = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(f.dir, { check: false }, f.now);
  draftAction(f.dir, 'legacy-preview', { manifest: f.manifestPath, 'manifest-sha': f.manifestSha }, f.now, f.opts);

  const [c1, c2] = f.cards;
  // 只有 C1 通过（制作段 2 跨 C1 和 C2）
  draftAction(f.dir, 'reply', { reply: makeReply(c1, f.now) }, f.now, f.opts);

  const seg2Half = checkLegacyProductionSegment(f.dir, '2');
  assert.equal(seg2Half.passed, false);
  assert.equal(seg2Half.cross_card, true);
  assert.equal(seg2Half.passed_cards.length, 1);
  assert.equal(seg2Half.missing_cards.length, 1);
  assert.match(seg2Half.reason, /跨多张原卡/);

  // 制作段 2 上的 S03（尽管 S03 在已通过的 C1 上）此时不得升档
  const before = readFileSync(f.ledger);
  assert.throws(
    () => draftAction(f.dir, 'upgrade', { draft: 'ord-s03-v1', order: 'up-s03' }, f.now, f.opts),
    /跨多张原卡/,
  );
  assert.deepEqual(readFileSync(f.ledger), before);

  // C2 也通过后，制作段 2 才通过，S03 和 S04 均可升档
  draftAction(f.dir, 'reply', { reply: makeReply(c2, f.now) }, f.now, f.opts);
  const seg2Full = checkLegacyProductionSegment(f.dir, '2');
  assert.equal(seg2Full.passed, true);
  assert.equal(seg2Full.missing_cards.length, 0);

  const upS03 = draftAction(f.dir, 'upgrade', { draft: 'ord-s03-v1', order: 'up-s03' }, f.now, f.opts);
  assert.equal(upS03.payload.platform_draft_id, 'plat-s03-v1');
  const upS04a = draftAction(f.dir, 'upgrade', { draft: 'ord-s04-a', order: 'up-s04-a' }, f.now, f.opts);
  assert.equal(upS04a.payload.platform_draft_id, 'plat-s04-a');
});

test('SC2 回复卡号不在映射里、卡已换版、分镜换版或原稿已过期时全部拒绝并给出原因', (t) => {
  // 1. 回复卡号不在映射里
  const f1 = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(f1.dir, { check: false }, f1.now);
  draftAction(f1.dir, 'legacy-preview', { manifest: f1.manifestPath, 'manifest-sha': f1.manifestSha }, f1.now, f1.opts);
  assert.throws(
    () => draftAction(f1.dir, 'reply', { reply: makeReply(f1.cards[0], f1.now, { card: 'deadbeef1234', text: '通过 deadbeef1234' }) }, f1.now, f1.opts),
    /回复卡号不在旧片迁入映射中/,
  );

  // 2. 卡已换版：原卡视频字节变更 → 回复与升档均拒绝
  const f2 = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(f2.dir, { check: false }, f2.now);
  draftAction(f2.dir, 'legacy-preview', { manifest: f2.manifestPath, 'manifest-sha': f2.manifestSha }, f2.now, f2.opts);
  writeFileSync(join(f2.dir, f2.cards[0].actual_video), 'mutated-preview-video-bytes');
  assert.throws(
    () => draftAction(f2.dir, 'reply', { reply: makeReply(f2.cards[0], f2.now) }, f2.now, f2.opts),
    /卡已换版/,
  );

  // 2b. 卡已换版：回复通过后，卡被替换（视频变更）→ 升档拒绝
  const f2b = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(f2b.dir, { check: false }, f2b.now);
  draftAction(f2b.dir, 'legacy-preview', { manifest: f2b.manifestPath, 'manifest-sha': f2b.manifestSha }, f2b.now, f2b.opts);
  draftAction(f2b.dir, 'reply', { reply: makeReply(f2b.cards[0], f2b.now) }, f2b.now, f2b.opts);
  writeFileSync(join(f2b.dir, f2b.cards[0].actual_video), 'changed-after-reply');
  assert.throws(
    () => draftAction(f2b.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01' }, f2b.now, f2b.opts),
    /卡已换版/,
  );

  // 2c. 分镜换版（approved.json 从 v1 升 v2）→ 映射失效，拒绝回复和升档
  const f2c = createLegacyMigrateFixture(t, { withApproved: true, approvedVersion: 1 });
  legacyMapAction(f2c.dir, { check: false }, f2c.now);
  draftAction(f2c.dir, 'legacy-preview', { manifest: f2c.manifestPath, 'manifest-sha': f2c.manifestSha }, f2c.now, f2c.opts);
  draftAction(f2c.dir, 'reply', { reply: makeReply(f2c.cards[0], f2c.now) }, f2c.now, f2c.opts);
  mkdirSync(join(f2c.dir, 'board', 'v2'), { recursive: true });
  writeFileSync(join(f2c.dir, 'board', 'v2', 'approved.json'), JSON.stringify({ script: { version: 2 } }));
  assert.throws(
    () => draftAction(f2c.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01' }, f2c.now, f2c.opts),
    /分镜已换版/,
  );

  // 3. 原稿已过期：时间推进超过 expires_utc → 升档拒绝并给出过期原因
  const f3 = createLegacyMigrateFixture(t, { withApproved: true, expiresOffsetMs: 3 * 86400000 });
  legacyMapAction(f3.dir, { check: false }, f3.now);
  draftAction(f3.dir, 'legacy-preview', { manifest: f3.manifestPath, 'manifest-sha': f3.manifestSha }, f3.now, f3.opts);
  draftAction(f3.dir, 'reply', { reply: makeReply(f3.cards[0], f3.now) }, f3.now, f3.opts);
  assert.throws(
    () => draftAction(f3.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01' }, f3.now + 4 * 86400000, f3.opts),
    /过期/,
  );
});

test('SC3 按映射取非最新选稿与双源两稿，重复升档请求只登记一次，CLI --check 零写入零提交', (t) => {
  const f = createLegacyMigrateFixture(t, { withApproved: true, withDualSlotScope: true });
  const beforeLedgerSha = sha256File(f.ledger);

  // 通过 CLI 跑 order legacy-map --check --json，确认只读零提交
  const cliCheck = f.signing.runVs(
    ['order', 'legacy-map', '--film', f.dir, '--check', '--json'],
    f.signing.envVerify,
  );
  assert.equal(cliCheck.status, 0, cliCheck.stdout + cliCheck.stderr);
  const checkData = JSON.parse(cliCheck.stdout);
  assert.equal(checkData.ok, true);
  assert.equal(checkData.summary.submitted_orders, 0);
  assert.equal(sha256File(f.ledger), beforeLedgerSha);

  // 映射为非最新选稿 S02 指向 ord-s02-v2（不是最新的 ord-s02-v3）
  const s02Entries = checkData.entries.filter(e => e.shot === 'S02');
  assert.equal(s02Entries.length, 1);
  assert.equal(s02Entries[0].order_id, 'ord-s02-v2');
  assert.equal(s02Entries[0].platform_draft_id, 'plat-s02-v2');

  // 映射为双源镜 S04 指向两份原稿 ord-s04-a 和 ord-s04-b
  const s04Entries = checkData.entries.filter(e => e.shot === 'S04');
  assert.deepEqual(
    s04Entries.map(e => [e.order_id, e.platform_draft_id]),
    [['ord-s04-a', 'plat-s04-a'], ['ord-s04-b', 'plat-s04-b']],
  );

  // 通过 CLI 正式登记，再登记旧卡并通过 C1、C2
  const cliReg = f.signing.runVs(
    ['order', 'legacy-map', '--film', f.dir, '--json'],
    f.signing.envVerify,
  );
  assert.equal(cliReg.status, 0, cliReg.stdout + cliReg.stderr);
  draftAction(f.dir, 'legacy-preview', { manifest: f.manifestPath, 'manifest-sha': f.manifestSha }, f.now, f.opts);
  draftAction(f.dir, 'reply', { reply: makeReply(f.cards[0], f.now) }, f.now, f.opts);
  draftAction(f.dir, 'reply', { reply: makeReply(f.cards[1], f.now) }, f.now, f.opts);

  // 非最新选稿 S02：升档映射指定的 ord-s02-v2 成功，尝试升未映射的最新稿 ord-s02-v3 被拒
  const upS02 = draftAction(f.dir, 'upgrade', { draft: 'ord-s02-v2', order: 'up-s02-1' }, f.now, f.opts);
  assert.equal(upS02.payload.draft_id, 'ord-s02-v2');
  assert.equal(upS02.payload.platform_draft_id, 'plat-s02-v2');
  assert.throws(
    () => draftAction(f.dir, 'upgrade', { draft: 'ord-s02-v3', order: 'up-s02-unmapped' }, f.now, f.opts),
    /不在旧片迁入映射/,
  );

  // 同一镜重复升档请求只登记一次，外部提交计数为 0
  let externalSubmitCount = 0;
  const ledgerBeforeDup = readFileSync(f.ledger);
  assert.throws(
    () => {
      draftAction(f.dir, 'upgrade', { draft: 'ord-s02-v2', order: 'up-s02-dup' }, f.now, f.opts);
      externalSubmitCount += 1;
    },
    /已升档/,
  );
  assert.equal(externalSubmitCount, 0);
  assert.deepEqual(readFileSync(f.ledger), ledgerBeforeDup);
  const s02Upgrades = readOrders(f.dir).filter(r => r.type === 'order' && r.phase === 'upgrade' && r.shot === 'S02');
  assert.equal(s02Upgrades.length, 1);

  // 双源镜 S04：有双源 scope 签批时两稿均可各升一次，再重复被拒
  const upS04a = draftAction(f.dir, 'upgrade', { draft: 'ord-s04-a', order: 'up-s04-1' }, f.now, f.opts);
  const upS04b = draftAction(f.dir, 'upgrade', { draft: 'ord-s04-b', order: 'up-s04-2' }, f.now, f.opts);
  assert.equal(upS04a.payload.platform_draft_id, 'plat-s04-a');
  assert.equal(upS04b.payload.platform_draft_id, 'plat-s04-b');
  assert.throws(
    () => draftAction(f.dir, 'upgrade', { draft: 'ord-s04-b', order: 'up-s04-3' }, f.now, f.opts),
    /已升档/,
  );
});

test('SC3 双源镜未签批双名额时第二稿升档被拒', (t) => {
  const f = createLegacyMigrateFixture(t, { withApproved: true, withDualSlotScope: false });
  legacyMapAction(f.dir, { check: false }, f.now);
  draftAction(f.dir, 'legacy-preview', { manifest: f.manifestPath, 'manifest-sha': f.manifestSha }, f.now, f.opts);
  draftAction(f.dir, 'reply', { reply: makeReply(f.cards[0], f.now) }, f.now, f.opts);
  draftAction(f.dir, 'reply', { reply: makeReply(f.cards[1], f.now) }, f.now, f.opts);

  draftAction(f.dir, 'upgrade', { draft: 'ord-s04-a', order: 'up-s04-1' }, f.now, f.opts);
  assert.throws(
    () => draftAction(f.dir, 'upgrade', { draft: 'ord-s04-b', order: 'up-s04-2' }, f.now, f.opts),
    /批准|签批/,
  );
});

test('SC4 本机拼接稿两份原稿和输出哈希相符时 audit 补上来路链，任一不符时退出码 2', (t) => {
  // 1. 三处哈希都相符且两份原稿均在 orders.jsonl 中 → audit 扫描和 --sha 均通过（exit 0）
  const f = createLegacyMigrateFixture(t, { withApproved: false });
  const scanRes = f.signing.runVs(['audit', '--film', f.dir, '--json'], f.signing.envVerify);
  assert.equal(scanRes.status, 0, scanRes.stdout + scanRes.stderr);
  const scanJson = JSON.parse(scanRes.stdout);
  assert.equal(scanJson.ok, true);
  assert.equal(scanJson.untraced_count, 0);
  const splicedTraced = scanJson.traced.find(item => item.path === f.spliceInfo.outputRel);
  assert.ok(splicedTraced, 'spliced clip should be traced');
  assert.equal(splicedTraced.source, 'splice');
  assert.equal(splicedTraced.splice_record, f.spliceInfo.recordRel);

  const traceRes = f.signing.runVs(['audit', '--film', f.dir, '--sha', f.spliceInfo.outputRel, '--json'], f.signing.envVerify);
  assert.equal(traceRes.status, 0, traceRes.stdout + traceRes.stderr);
  const traceJson = JSON.parse(traceRes.stdout);
  assert.equal(traceJson.ok, true);
  assert.equal(traceJson.steps[traceJson.steps.length - 1], 'splice');
  assert.equal(traceJson.splice_inputs.length, 2);
  assert.equal(traceJson.splice_inputs[0].found, true);
  assert.equal(traceJson.splice_inputs[1].found, true);

  // 2. part_a 哈希不符 → audit 退出码 2
  const fBadA = createLegacyMigrateFixture(t, { withApproved: false });
  const docA = JSON.parse(readFileSync(fBadA.spliceInfo.recordAbs, 'utf8'));
  docA.part_a.sha256 = '0'.repeat(64);
  writeFileSync(fBadA.spliceInfo.recordAbs, JSON.stringify(docA, null, 2));
  const resBadA = fBadA.signing.runVs(['audit', '--film', fBadA.dir, '--json'], fBadA.signing.envVerify);
  assert.equal(resBadA.status, 2);
  assert.equal(JSON.parse(resBadA.stdout).code, 'SPLICE_MISMATCH');
  const resBadASha = fBadA.signing.runVs(['audit', '--film', fBadA.dir, '--sha', fBadA.spliceInfo.outputRel, '--json'], fBadA.signing.envVerify);
  assert.equal(resBadASha.status, 2);

  // 3. part_b 哈希不符 → audit 退出码 2
  const fBadB = createLegacyMigrateFixture(t, { withApproved: false });
  const docB = JSON.parse(readFileSync(fBadB.spliceInfo.recordAbs, 'utf8'));
  docB.part_b.sha256 = 'f'.repeat(64);
  writeFileSync(fBadB.spliceInfo.recordAbs, JSON.stringify(docB, null, 2));
  const resBadB = fBadB.signing.runVs(['audit', '--film', fBadB.dir, '--json'], fBadB.signing.envVerify);
  assert.equal(resBadB.status, 2);
  assert.equal(JSON.parse(resBadB.stdout).code, 'SPLICE_MISMATCH');

  // 4. 输出文件字节被篡改（输出哈希不符）→ audit 退出码 2
  const fBadOut = createLegacyMigrateFixture(t, { withApproved: false });
  writeFileSync(fBadOut.spliceInfo.outputAbs, 'tampered-spliced-output');
  const resBadOut = fBadOut.signing.runVs(['audit', '--film', fBadOut.dir, '--json'], fBadOut.signing.envVerify);
  assert.equal(resBadOut.status, 2);
  assert.equal(JSON.parse(resBadOut.stdout).code, 'SPLICE_MISMATCH');
  const resBadOutSha = fBadOut.signing.runVs(['audit', '--film', fBadOut.dir, '--sha', fBadOut.spliceInfo.outputRel, '--json'], fBadOut.signing.envVerify);
  assert.equal(resBadOutSha.status, 2);

  // 5. 原稿不在 orders.jsonl 来路中 → auditFilm 报错且退出码 2
  const fUntracedPart = createLegacyMigrateFixture(t, { withApproved: false });
  const fakePartRel = 'shots/S04/v1/untraced-part.mp4';
  const fakePartAbs = join(fUntracedPart.dir, fakePartRel);
  writeFileSync(fakePartAbs, 'untraced-source');
  const docU = JSON.parse(readFileSync(fUntracedPart.spliceInfo.recordAbs, 'utf8'));
  docU.part_b = { path: fakePartRel, sha256: sha256File(fakePartAbs) };
  writeFileSync(fUntracedPart.spliceInfo.recordAbs, JSON.stringify(docU, null, 2));
  assert.throws(
    () => auditFilm(fUntracedPart.dir),
    (err) => err.exitCode === 2 && err.ruleCode === 'SPLICE_MISMATCH',
  );
});

test('边界用例：--check 失败返回退出码 2 且不写账本；跨卡第二卡要改判未通过；禁止旧卡与新流程预览卡混用', (t) => {
  // 1. 入剪指纹不符时 --check 返回退出码 2 且账本 SHA-256 不变
  const fBad = createLegacyMigrateFixture(t, { withApproved: true });
  const beforeSha = sha256File(fBad.ledger);
  const tamperedCsv = readFileSync(fBad.csvPath, 'utf8').replace(/[0-9a-f]{64}/, '0'.repeat(64));
  writeFileSync(fBad.csvPath, tamperedCsv, 'utf8');
  const badCheck = fBad.signing.runVs(
    ['order', 'legacy-map', '--film', fBad.dir, '--check', '--json'],
    fBad.signing.envVerify,
  );
  assert.equal(badCheck.status, 2);
  const badData = JSON.parse(badCheck.stdout);
  assert.equal(badData.ok, false);
  assert.ok(badData.issues.some(i => i.code === 'CUT_SHA_MISMATCH'));
  assert.equal(sha256File(fBad.ledger), beforeSha);

  // 2. 跨卡制作段第二张卡回复「要改」时判未通过，拒绝升档
  const fRedo = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(fRedo.dir, { check: false }, fRedo.now);
  draftAction(fRedo.dir, 'legacy-preview', { manifest: fRedo.manifestPath, 'manifest-sha': fRedo.manifestSha }, fRedo.now, fRedo.opts);
  draftAction(fRedo.dir, 'reply', { reply: makeReply(fRedo.cards[0], fRedo.now) }, fRedo.now, fRedo.opts);
  draftAction(
    fRedo.dir,
    'reply',
    { reply: makeReply(fRedo.cards[1], fRedo.now, { decision: '要改', redo: ['S04'], text: `要改 S04 ${fRedo.cards[1].card}` }) },
    fRedo.now,
    fRedo.opts,
  );
  assert.equal(checkLegacyProductionSegment(fRedo.dir, '2').passed, false);
  assert.throws(
    () => draftAction(fRedo.dir, 'upgrade', { draft: 'ord-s03-v1', order: 'up-s03' }, fRedo.now, fRedo.opts),
    /跨多张原卡/,
  );

  // 3. 出现新流程预览卡（非 legacy）后不能把旧卡通过当新卡继续升档
  const fMix = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(fMix.dir, { check: false }, fMix.now);
  draftAction(fMix.dir, 'legacy-preview', { manifest: fMix.manifestPath, 'manifest-sha': fMix.manifestSha }, fMix.now, fMix.opts);
  draftAction(fMix.dir, 'reply', { reply: makeReply(fMix.cards[0], fMix.now) }, fMix.now, fMix.opts);
  appendOrderRecord(fMix.dir, {
    type: 'preview',
    card: 'newcard123456',
    segment: '1',
    drafts: ['ord-s01-v1'],
    video: 'preview-new.mp4',
    sha256: 'a'.repeat(64),
    created_at: new Date(fMix.now).toISOString(),
  });
  assert.throws(
    () => draftAction(fMix.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01' }, fMix.now, fMix.opts),
    /已有定稿分镜/,
  );
});

