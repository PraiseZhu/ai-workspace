import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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

test('SC1 未登记映射且存在 approved.json（含 node_modules 子目录）时旧卡登记/回复/升档全部被拒绝，账本不变', (t) => {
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

  // 3. P2 #6 回归：片内仅有 node_modules/p/approved.json 且未登记映射时，三步照旧拒绝
  const fNm = createLegacyMigrateFixture(t, { withApproved: false });
  mkdirSync(join(fNm.dir, 'node_modules', 'p'), { recursive: true });
  writeFileSync(join(fNm.dir, 'node_modules', 'p', 'approved.json'), '{}');
  assert.throws(
    () => draftAction(fNm.dir, 'legacy-preview', { manifest: fNm.manifestPath, 'manifest-sha': fNm.manifestSha }, fNm.now, fNm.opts),
    /已有定稿分镜/,
  );

  // 4. P2 #7 回归：未登记映射且无 approved.json 时，清单视频路径缺失不启用旁目录回退
  const fNoMapFallback = createLegacyMigrateFixture(t, { withApproved: false, useArchivedVideoFallback: true });
  assert.throws(
    () => draftAction(
      fNoMapFallback.dir,
      'legacy-preview',
      { manifest: fNoMapFallback.manifestPath, 'manifest-sha': fNoMapFallback.manifestSha },
      fNoMapFallback.now,
      fNoMapFallback.opts,
    ),
    /预览视频不存在/,
  );
});

test('SC1 登记映射后即使有 approved.json，旧卡登记、含 12 位卡号的本人回复与按映射升档均放行，且账本只追加', (t) => {
  const f = createLegacyMigrateFixture(t, { withApproved: true, useArchivedVideoFallback: true });
  const beforeBytes = readFileSync(f.ledger);
  const beforeSha = sha256File(f.ledger);
  const beforeLines = readOrders(f.dir).length;

  // --check 只读干跑：不改账本，覆盖全部卡、制作段、原稿与本机镜
  const dryRun = legacyMapAction(f.dir, { check: true }, f.now);
  assert.equal(dryRun.ok, true, JSON.stringify(dryRun.issues));
  assert.equal(dryRun.summary.cards, 3);
  assert.equal(dryRun.summary.production_segments, 4);
  assert.equal(dryRun.summary.draft_entries, 6);
  assert.equal(dryRun.summary.local_entries, 1);
  assert.equal(dryRun.summary.new_orders, 0);
  assert.equal(dryRun.ledger_sha256_before, beforeSha);
  assert.equal(dryRun.ledger_sha256_after, beforeSha);
  assert.equal(dryRun.ledger_unchanged, true);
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
  assert.equal(reg.summary.new_orders, 0);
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

test('SC2 跨两张原卡的制作段单卡通过判未通过，两卡都通过才通过并放行升档；跨卡镜头误填到另一段被拒绝', (t) => {
  const f = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(f.dir, { check: false }, f.now);
  draftAction(f.dir, 'legacy-preview', { manifest: f.manifestPath, 'manifest-sha': f.manifestSha }, f.now, f.opts);

  const [c1, c2] = f.cards;
  draftAction(f.dir, 'reply', { reply: makeReply(c1, f.now) }, f.now, f.opts);

  const seg2Half = checkLegacyProductionSegment(f.dir, '2');
  assert.equal(seg2Half.passed, false);
  assert.equal(seg2Half.cross_card, true);
  assert.equal(seg2Half.passed_cards.length, 1);
  assert.equal(seg2Half.missing_cards.length, 1);
  assert.match(seg2Half.reason, /跨多张原卡/);

  const before = readFileSync(f.ledger);
  assert.throws(
    () => draftAction(f.dir, 'upgrade', { draft: 'ord-s03-v1', order: 'up-s03' }, f.now, f.opts),
    /跨多张原卡/,
  );
  assert.deepEqual(readFileSync(f.ledger), before);

  draftAction(f.dir, 'reply', { reply: makeReply(c2, f.now) }, f.now, f.opts);
  const seg2Full = checkLegacyProductionSegment(f.dir, '2');
  assert.equal(seg2Full.passed, true);
  assert.equal(seg2Full.missing_cards.length, 0);

  const upS03 = draftAction(f.dir, 'upgrade', { draft: 'ord-s03-v1', order: 'up-s03' }, f.now, f.opts);
  assert.equal(upS03.payload.platform_draft_id, 'plat-s03-v1');
  const upS04a = draftAction(f.dir, 'upgrade', { draft: 'ord-s04-a', order: 'up-s04-a' }, f.now, f.opts);
  assert.equal(upS04a.payload.platform_draft_id, 'plat-s04-a');

  // P1 #1 反例：把跨卡制作段 2 的镜头 S03 误填到制作段 1 → 干跑与登记均拒绝
  const fBadSeg = createLegacyMigrateFixture(t, { withApproved: true });
  const badCsv = readFileSync(fBadSeg.csvPath, 'utf8').replace(',2,S03,', ',1,S03,');
  writeFileSync(fBadSeg.csvPath, badCsv, 'utf8');
  const dryBadSeg = legacyMapAction(fBadSeg.dir, { check: true }, fBadSeg.now);
  assert.equal(dryBadSeg.ok, false);
  assert.ok(dryBadSeg.issues.some(i => i.code === 'PROD_SEGMENT_MISMATCH' && i.shot === 'S03'));
  const ledgerBeforeBadSeg = readFileSync(fBadSeg.ledger);
  assert.throws(() => legacyMapAction(fBadSeg.dir, { check: false }, fBadSeg.now), /与定稿分段 2 不符/);
  assert.deepEqual(readFileSync(fBadSeg.ledger), ledgerBeforeBadSeg);
});

test('SC2 回复卡号不在映射里、卡/清单/分镜换版或原稿已过期时在回复与升档均拒绝并给出原因', (t) => {
  // 1. 回复卡号不在映射里
  const f1 = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(f1.dir, { check: false }, f1.now);
  draftAction(f1.dir, 'legacy-preview', { manifest: f1.manifestPath, 'manifest-sha': f1.manifestSha }, f1.now, f1.opts);
  assert.throws(
    () => draftAction(f1.dir, 'reply', { reply: makeReply(f1.cards[0], f1.now, { card: 'deadbeef1234', text: '通过 deadbeef1234' }) }, f1.now, f1.opts),
    /回复卡号不在旧片迁入映射中/,
  );

  // 2a. 卡已换版：原卡视频字节变更 → 回复拒绝
  const f2 = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(f2.dir, { check: false }, f2.now);
  draftAction(f2.dir, 'legacy-preview', { manifest: f2.manifestPath, 'manifest-sha': f2.manifestSha }, f2.now, f2.opts);
  writeFileSync(join(f2.dir, f2.cards[0].actual_video), 'mutated-preview-video-bytes');
  assert.throws(
    () => draftAction(f2.dir, 'reply', { reply: makeReply(f2.cards[0], f2.now) }, f2.now, f2.opts),
    /卡已换版/,
  );

  // 2b. 卡已换版：回复通过后视频变更 → 升档拒绝
  const f2b = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(f2b.dir, { check: false }, f2b.now);
  draftAction(f2b.dir, 'legacy-preview', { manifest: f2b.manifestPath, 'manifest-sha': f2b.manifestSha }, f2b.now, f2b.opts);
  draftAction(f2b.dir, 'reply', { reply: makeReply(f2b.cards[0], f2b.now) }, f2b.now, f2b.opts);
  writeFileSync(join(f2b.dir, f2b.cards[0].actual_video), 'changed-after-reply');
  assert.throws(
    () => draftAction(f2b.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01' }, f2b.now, f2b.opts),
    /卡已换版/,
  );

  // 2c. P2 #8 回归：登记后修改原卡清单文件（清单哈希变了）→ 回复与升档均拒绝
  const f2m = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(f2m.dir, { check: false }, f2m.now);
  draftAction(f2m.dir, 'legacy-preview', { manifest: f2m.manifestPath, 'manifest-sha': f2m.manifestSha }, f2m.now, f2m.opts);
  const mutatedManifest = readFileSync(f2m.manifestPath, 'utf8').replace('plat-s01-v1', 'plat-s01-tampered');
  writeFileSync(f2m.manifestPath, mutatedManifest, 'utf8');
  assert.throws(
    () => draftAction(f2m.dir, 'reply', { reply: makeReply(f2m.cards[0], f2m.now) }, f2m.now, f2m.opts),
    /原卡清单已变更/,
  );

  const f2mUp = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(f2mUp.dir, { check: false }, f2mUp.now);
  draftAction(f2mUp.dir, 'legacy-preview', { manifest: f2mUp.manifestPath, 'manifest-sha': f2mUp.manifestSha }, f2mUp.now, f2mUp.opts);
  draftAction(f2mUp.dir, 'reply', { reply: makeReply(f2mUp.cards[0], f2mUp.now) }, f2mUp.now, f2mUp.opts);
  writeFileSync(f2mUp.manifestPath, readFileSync(f2mUp.manifestPath, 'utf8') + '\n', 'utf8');
  assert.throws(
    () => draftAction(f2mUp.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01' }, f2mUp.now, f2mUp.opts),
    /原卡清单已变更/,
  );

  // 2d. 分镜换版（approved.json 从 v1 升 v2）→ 映射失效，拒绝升档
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

  // 3a. 原稿已过期：时间推进超过 expires_utc → 升档拒绝
  const f3 = createLegacyMigrateFixture(t, { withApproved: true, expiresOffsetMs: 3 * 86400000 });
  legacyMapAction(f3.dir, { check: false }, f3.now);
  draftAction(f3.dir, 'legacy-preview', { manifest: f3.manifestPath, 'manifest-sha': f3.manifestSha }, f3.now, f3.opts);
  draftAction(f3.dir, 'reply', { reply: makeReply(f3.cards[0], f3.now) }, f3.now, f3.opts);
  assert.throws(
    () => draftAction(f3.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01' }, f3.now + 4 * 86400000, f3.opts),
    /过期/,
  );

  // 3b. P2 #9 回归：原稿过保守期限后才发「通过」回复 → 在回复阶段即拒绝，不写入账本
  const f3r = createLegacyMigrateFixture(t, { withApproved: true, expiresOffsetMs: 3 * 86400000 });
  legacyMapAction(f3r.dir, { check: false }, f3r.now);
  draftAction(f3r.dir, 'legacy-preview', { manifest: f3r.manifestPath, 'manifest-sha': f3r.manifestSha }, f3r.now, f3r.opts);
  const beforeExpiredReply = readFileSync(f3r.ledger);
  assert.throws(
    () => draftAction(f3r.dir, 'reply', { reply: makeReply(f3r.cards[0], f3r.now + 4 * 86400000) }, f3r.now + 4 * 86400000, f3r.opts),
    /过期/,
  );
  assert.deepEqual(readFileSync(f3r.ledger), beforeExpiredReply);
});

test('SC3 按映射取非最新选稿与双源两稿，重复升档请求只登记一次，CLI --check 账本 SHA-256 不变且新下单为 0', (t) => {
  const f = createLegacyMigrateFixture(t, { withApproved: true, withDualSlotScope: true });
  const beforeLedgerSha = sha256File(f.ledger);

  // 通过 CLI 跑 order legacy-map --check --json，确认账本前后 SHA-256 一致且新下单为 0
  const cliCheck = f.signing.runVs(
    ['order', 'legacy-map', '--film', f.dir, '--check', '--json'],
    f.signing.envVerify,
  );
  assert.equal(cliCheck.status, 0, cliCheck.stdout + cliCheck.stderr);
  const checkData = JSON.parse(cliCheck.stdout);
  assert.equal(checkData.ok, true);
  assert.equal(checkData.summary.new_orders, 0);
  assert.equal(checkData.ledger_unchanged, true);
  assert.equal(checkData.ledger_sha256_before, beforeLedgerSha);
  assert.equal(checkData.ledger_sha256_after, beforeLedgerSha);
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

  // P2 #13：同一镜重复升档请求被拒，账本前后 SHA-256 一致且该镜仅登记 1 笔升档单
  const ledgerShaBeforeDup = sha256File(f.ledger);
  const orderCountBeforeDup = readOrders(f.dir).filter(r => r.type === 'order').length;
  assert.throws(
    () => draftAction(f.dir, 'upgrade', { draft: 'ord-s02-v2', order: 'up-s02-dup' }, f.now, f.opts),
    /已升档/,
  );
  assert.equal(sha256File(f.ledger), ledgerShaBeforeDup);
  assert.equal(readOrders(f.dir).filter(r => r.type === 'order').length, orderCountBeforeDup);
  assert.equal(readOrders(f.dir).filter(r => r.type === 'order' && r.phase === 'upgrade' && r.shot === 'S02').length, 1);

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

test('SC4 本机拼接稿两份原稿和输出哈希相符时 audit 补上来路链，任一不符时退出码 2，且不误伤普通 edl.json', (t) => {
  // 1. 三处哈希都相符且两份原稿均在 orders.jsonl 中 → audit 扫描和 --sha 均通过（exit 0）
  const f = createLegacyMigrateFixture(t, { withApproved: false });
  // P2 #10 回归：edit/edl.json 含 sources 数组时不得被误判为拼接记录
  writeFileSync(join(f.dir, 'edit', 'edl.json'), JSON.stringify({ sources: ['shots/S01/v1/ord-s01-v1.mp4'] }));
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

test('P1 #2/#3/#4 回归：源单号错配、JSON 旧版本防套用、损坏清单不占一次性登记机会', (t) => {
  // P1 #2：把非最新稿 S02 的单号/平台号错配为 ord-s02-v3/plat-s02-v3 而原稿/入剪仍指 v2 → 拒绝
  const fMis = createLegacyMigrateFixture(t, { withApproved: true });
  writeFileSync(
    fMis.csvPath,
    readFileSync(fMis.csvPath, 'utf8').replace('ord-s02-v2,plat-s02-v2', 'ord-s02-v3,plat-s02-v3'),
    'utf8',
  );
  writeFileSync(
    fMis.manifestPath,
    readFileSync(fMis.manifestPath, 'utf8').replace('plat-s02-v2', 'plat-s02-v3'),
    'utf8',
  );
  const dryMis = legacyMapAction(fMis.dir, { check: true }, fMis.now);
  assert.equal(dryMis.ok, false);
  assert.ok(dryMis.issues.some(i => i.code === 'SOURCE_ORDER_MISMATCH' || i.code === 'MANIFEST_SOURCE_ORDER_MISMATCH'));
  const ledgerBeforeMis = readFileSync(fMis.ledger);
  assert.throws(() => legacyMapAction(fMis.dir, { check: false }, fMis.now), /不属于账本单号/);
  assert.deepEqual(readFileSync(fMis.ledger), ledgerBeforeMis);

  // P1 #2b：双源镜 S04 把两份原稿的账本单号/平台号互换（两稿各自不属对应单号）→ 拒绝
  const fDualMis = createLegacyMigrateFixture(t, { withApproved: true });
  const swappedCsv = readFileSync(fDualMis.csvPath, 'utf8')
    .replace('ord-s04-a,plat-s04-a', '__TMP_A__')
    .replace('ord-s04-b,plat-s04-b', 'ord-s04-a,plat-s04-a')
    .replace('__TMP_A__', 'ord-s04-b,plat-s04-b');
  writeFileSync(fDualMis.csvPath, swappedCsv, 'utf8');
  const dryDualMis = legacyMapAction(fDualMis.dir, { check: true }, fDualMis.now);
  assert.equal(dryDualMis.ok, false);
  assert.ok(dryDualMis.issues.filter(i => i.code === 'SOURCE_ORDER_MISMATCH' && i.shot === 'S04').length >= 2);
  const ledgerBeforeDualMis = readFileSync(fDualMis.ledger);
  assert.throws(() => legacyMapAction(fDualMis.dir, { check: false }, fDualMis.now), /不属于账本单号/);
  assert.deepEqual(readFileSync(fDualMis.ledger), ledgerBeforeDualMis);

  // P1 #3 + P2 #7：board.json 提示与 approved.json 均为 v2，仅 JSON 映射声明 board_version: v1 → 拒绝，不自动套用 v2
  const fVer = createLegacyMigrateFixture(t, { withApproved: true, approvedVersion: 2 });
  assert.equal(JSON.parse(readFileSync(join(fVer.dir, 'review', 'film-roll', 'v1', 'board', 'board.json'), 'utf8')).version, 2);
  const basePlan = legacyMapAction(createLegacyMigrateFixture(t, { withApproved: true }).dir, { check: true });
  const jsonMapPath = join(fVer.dir, 'map-v1.json');
  writeFileSync(jsonMapPath, JSON.stringify({ board_version: 'v1', entries: basePlan.entries }));
  const dryVer = legacyMapAction(fVer.dir, { map: jsonMapPath, check: true }, fVer.now);
  assert.equal(dryVer.ok, false);
  assert.equal(dryVer.board_version, 'v1');
  assert.ok(dryVer.issues.some(i => i.code === 'BOARD_VERSION_MISMATCH'));
  assert.throws(() => legacyMapAction(fVer.dir, { map: jsonMapPath, check: false }, fVer.now), /分镜已换版/);

  // P1 #4a：原卡清单是 JSON null → 干跑与登记均失败，不占一次性机会
  const fNull = createLegacyMigrateFixture(t, { withApproved: true });
  writeFileSync(fNull.manifestPath, 'null', 'utf8');
  const dryNull = legacyMapAction(fNull.dir, { check: true }, fNull.now);
  assert.equal(dryNull.ok, false);
  assert.ok(dryNull.issues.some(i => i.code === 'INVALID_MANIFEST'));
  const beforeNull = readFileSync(fNull.ledger);
  assert.throws(() => legacyMapAction(fNull.dir, { check: false }, fNull.now), /JSON 对象/);
  assert.deepEqual(readFileSync(fNull.ledger), beforeNull);

  // P1 #4b：清单中某草稿 source_draft 路径缺失 → 干跑即报错，不占一次性机会
  const fMissSrc = createLegacyMigrateFixture(t, { withApproved: true });
  const mDocMissing = JSON.parse(readFileSync(fMissSrc.manifestPath, 'utf8'));
  mDocMissing.cards[0].items[0].mivo_drafts[0].source_draft = 'shots/S01/v1/absent.mp4';
  writeFileSync(fMissSrc.manifestPath, JSON.stringify(mDocMissing, null, 2));
  const dryMissSrc = legacyMapAction(fMissSrc.dir, { check: true }, fMissSrc.now);
  assert.equal(dryMissSrc.ok, false);
  assert.ok(dryMissSrc.issues.some(i => i.code === 'MANIFEST_SOURCE_MISSING'));
  const beforeMissSrc = readFileSync(fMissSrc.ledger);
  assert.throws(() => legacyMapAction(fMissSrc.dir, { check: false }, fMissSrc.now), /草稿文件不存在/);
  assert.deepEqual(readFileSync(fMissSrc.ledger), beforeMissSrc);

  // P1 #4c：清单中草稿 expires_utc 已过期而 CSV 未过期 → 干跑即报错，不占一次性机会
  const fExpManifest = createLegacyMigrateFixture(t, { withApproved: true });
  const mDocExp = JSON.parse(readFileSync(fExpManifest.manifestPath, 'utf8'));
  mDocExp.cards[0].items[0].mivo_drafts[0].expires_utc = '2020-01-01T00:00:00Z';
  writeFileSync(fExpManifest.manifestPath, JSON.stringify(mDocExp, null, 2));
  const dryExp = legacyMapAction(fExpManifest.dir, { check: true }, fExpManifest.now);
  assert.equal(dryExp.ok, false);
  assert.ok(dryExp.issues.some(i => i.code === 'MANIFEST_DRAFT_EXPIRED'));
  const beforeExp = readFileSync(fExpManifest.ledger);
  assert.throws(() => legacyMapAction(fExpManifest.dir, { check: false }, fExpManifest.now), /已过期/);
  assert.deepEqual(readFileSync(fExpManifest.ledger), beforeExp);
});

test('P1 #5 与 P2 #11 回归：迁入后新卡返工放行且不混批旧回复；--check= 拒收不写入账本', (t) => {
  // P2 #11：CLI 传 --check= 空值不能静默变成正式写入
  const fEq = createLegacyMigrateFixture(t, { withApproved: true });
  const beforeEqSha = sha256File(fEq.ledger);
  const badFlag = fEq.signing.runVs(
    ['order', 'legacy-map', '--film', fEq.dir, '--check=', '--json'],
    fEq.signing.envVerify,
  );
  assert.equal(badFlag.status, 2);
  assert.equal(sha256File(fEq.ledger), beforeEqSha);

  // P1 #5：迁入后为制作段 1 开新流程草稿与新确认卡（非 legacy）
  const fNew = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(fNew.dir, { check: false }, fNew.now);
  draftAction(fNew.dir, 'legacy-preview', { manifest: fNew.manifestPath, 'manifest-sha': fNew.manifestSha }, fNew.now, fNew.opts);
  // 旧卡 C1、C3 先通过
  draftAction(fNew.dir, 'reply', { reply: makeReply(fNew.cards[0], fNew.now) }, fNew.now, fNew.opts);
  draftAction(fNew.dir, 'reply', { reply: makeReply(fNew.cards[2], fNew.now) }, fNew.now, fNew.opts);

  // 制作段 1 返工：新草稿 ord-s01-rework + 新流程确认卡（32 位卡号，无 legacy 标记）
  const newClipRel = 'shots/S01/v2/ord-s01-rework.mp4';
  const newClipAbs = join(fNew.dir, newClipRel);
  mkdirSync(join(fNew.dir, 'shots', 'S01', 'v2'), { recursive: true });
  writeFileSync(newClipAbs, 'rework-s01-video');
  appendOrderRecord(fNew.dir, {
    type: 'order',
    order_id: 'ord-s01-rework',
    shot: 'S01',
    step: 'video',
    phase: 'draft',
    segment: '1',
    service: 'mivo',
    duration_sec: 5,
    video_model: 'minimax-h3',
    input_sha: 'input-rework',
    created_at: new Date(fNew.now - 5000).toISOString(),
  });
  appendOrderRecord(fNew.dir, {
    type: 'collect',
    source: 'collect',
    shot: 'S01',
    order_id: 'ord-s01-rework',
    platform_order_id: 'new-platform',
    files: [{ path: newClipRel, sha256: sha256File(newClipAbs) }],
  });
  const newCardId = 'b'.repeat(32);
  appendOrderRecord(fNew.dir, {
    type: 'preview',
    card: newCardId,
    segment: '1',
    drafts: ['ord-s01-rework'],
    video: 'preview-new-1.mp4',
    sha256: 'b'.repeat(64),
    created_at: new Date(fNew.now - 3000).toISOString(),
  });

  // 1) 不能拿旧卡 C1 的通过回复直接升档新草稿 ord-s01-rework
  assert.throws(
    () => draftAction(fNew.dir, 'upgrade', { draft: 'ord-s01-rework', order: 'up-new-before-reply' }, fNew.now, fNew.opts),
    /尚无用户通过记录/,
  );
  // 2) 不能拿旧卡号回复新卡
  assert.throws(
    () => draftAction(fNew.dir, 'reply', {
      reply: {
        role: 'user',
        segment: '1',
        card: fNew.cards[0].card,
        message_id: 'msg-wrong-old-card',
        sent_at: new Date(fNew.now - 1000).toISOString(),
        decision: '通过',
      },
    }, fNew.now, fNew.opts),
    /无对应确认卡/,
  );
  // 3) 制作段 1 已开出新流程确认卡后，旧稿 ord-s01-v1 不能再按旧卡升档
  assert.throws(
    () => draftAction(fNew.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-old-superseded' }, fNew.now, fNew.opts),
    /新流程确认卡/,
  );
  // 4) 用户回复新卡通过，并按新流程升档 ord-s01-rework 成功
  const newReply = draftAction(fNew.dir, 'reply', {
    reply: {
      role: 'user',
      segment: '1',
      card: newCardId,
      message_id: 'msg-new-card',
      sent_at: new Date(fNew.now - 1000).toISOString(),
      decision: '通过',
    },
  }, fNew.now, fNew.opts);
  assert.equal(newReply.card, newCardId);
  assert.equal(newReply.decision, '通过');

  const upNew = draftAction(fNew.dir, 'upgrade', { draft: 'ord-s01-rework', order: 'up-new-1' }, fNew.now, fNew.opts);
  assert.deepEqual(upNew.payload, {
    draft_id: 'ord-s01-rework',
    platform_draft_id: 'new-platform',
    draft: false,
    resolution: '1080p',
  });

  // 5) 未返工的制作段 4（旧卡 C3）仍可按旧映射升档
  const upUntouched = draftAction(fNew.dir, 'upgrade', { draft: 'ord-s06-v1', order: 'up-s06-1' }, fNew.now, fNew.opts);
  assert.equal(upUntouched.payload.platform_draft_id, 'plat-s06-v1');
});

test('边界用例：--check 失败返回退出码 2 且账本不变；跨卡第二卡要改判未通过', (t) => {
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
});

test('R2 P1 #1-#4 回归：双源入剪越镜/AA重复、import备注前缀错单、清单冻结三反例、定稿删镜后阻断回复与升档', (t) => {
  // R2 P1 #1a：双源镜 S04 入剪路径误指 S01 的裁剪稿 → 干跑与登记均拒绝
  const fWrongShot = createLegacyMigrateFixture(t, { withApproved: true });
  const s01TrimRel = 'shots/S01/v1/ord-s01-v1-trim.mp4';
  const s01TrimSha = sha256File(join(fWrongShot.dir, s01TrimRel));
  writeFileSync(
    fWrongShot.csvPath,
    readFileSync(fWrongShot.csvPath, 'utf8')
      .replaceAll(fWrongShot.spliceInfo.outputRel, s01TrimRel)
      .replaceAll(fWrongShot.spliceInfo.outputSha, s01TrimSha),
    'utf8',
  );
  const dryWrongShot = legacyMapAction(fWrongShot.dir, { check: true }, fWrongShot.now);
  assert.equal(dryWrongShot.ok, false);
  assert.ok(dryWrongShot.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S04'));
  assert.throws(() => legacyMapAction(fWrongShot.dir, { check: false }, fWrongShot.now), /不属于本镜两份映射原稿/);

  // R2 P1 #1b：双源镜 S04 拼接记录两份输入都指向 ord-s04-a（AA） → 干跑与登记均拒绝
  const fAA = createLegacyMigrateFixture(t, { withApproved: true });
  const aaDoc = JSON.parse(readFileSync(fAA.spliceInfo.recordAbs, 'utf8'));
  aaDoc.part_b = { ...aaDoc.part_a };
  writeFileSync(fAA.spliceInfo.recordAbs, JSON.stringify(aaDoc, null, 2));
  const dryAA = legacyMapAction(fAA.dir, { check: true }, fAA.now);
  assert.equal(dryAA.ok, false);
  assert.ok(dryAA.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S04'));
  assert.throws(() => legacyMapAction(fAA.dir, { check: false }, fAA.now), /各自属于本镜对应的两个映射单号/);

  // R2 P1 #2：import 备注仅含 ord-s01-v10，不得被前缀 ord-s01-v1 命中
  const fPrefix = createLegacyMigrateFixture(t, { withApproved: true });
  const impRel = 'shots/S01/v10/imported-v10.mp4';
  const impAbs = join(fPrefix.dir, impRel);
  mkdirSync(join(fPrefix.dir, 'shots', 'S01', 'v10'), { recursive: true });
  writeFileSync(impAbs, 'synthetic-v10-import');
  const impSha = sha256File(impAbs);
  appendOrderRecord(fPrefix.dir, {
    type: 'order',
    order_id: 'ord-s01-v10',
    shot: 'S01',
    step: 'video',
    phase: 'draft',
    service: 'mivo',
    duration_sec: 5,
    video_model: 'minimax-h3',
    input_sha: 'input-v10',
    created_at: new Date(fPrefix.now - 10000).toISOString(),
  });
  appendOrderRecord(fPrefix.dir, {
    type: 'import',
    source: 'import',
    import_source: 'manual',
    shot: 'S01',
    step: 'post_black',
    files: [{ path: impRel, sha256: impSha }],
    note: 'derived from ord-s01-v10 only',
  });
  const oldS01TrimRel = 'shots/S01/v1/ord-s01-v1-trim.mp4';
  const oldS01TrimSha = sha256File(join(fPrefix.dir, oldS01TrimRel));
  writeFileSync(
    fPrefix.csvPath,
    readFileSync(fPrefix.csvPath, 'utf8')
      .replaceAll(oldS01TrimRel, impRel)
      .replaceAll(oldS01TrimSha, impSha),
    'utf8',
  );
  writeFileSync(
    fPrefix.manifestPath,
    readFileSync(fPrefix.manifestPath, 'utf8').replaceAll(oldS01TrimRel, impRel),
    'utf8',
  );
  const dryPrefix = legacyMapAction(fPrefix.dir, { check: true }, fPrefix.now);
  assert.equal(dryPrefix.ok, false);
  assert.ok(dryPrefix.issues.some(i => i.code === 'SOURCE_ORDER_MISMATCH' && i.order_id === 'ord-s01-v1'));
  assert.throws(() => legacyMapAction(fPrefix.dir, { check: false }, fPrefix.now), /不属于账本单号/);

  // R2 P1 #3a：清单指原始收取文件、映射指同单裁剪文件（raw-trim）→ 干跑即拒，不占一次性登记机会
  const fRawTrim = createLegacyMigrateFixture(t, { withApproved: true });
  const mRawTrim = JSON.parse(readFileSync(fRawTrim.manifestPath, 'utf8'));
  mRawTrim.cards[0].items[0].mivo_drafts[0].source_draft = 'shots/S01/v1/ord-s01-v1.mp4';
  writeFileSync(fRawTrim.manifestPath, JSON.stringify(mRawTrim, null, 2));
  const dryRawTrim = legacyMapAction(fRawTrim.dir, { check: true }, fRawTrim.now);
  assert.equal(dryRawTrim.ok, false);
  assert.ok(dryRawTrim.issues.some(i => i.code === 'MANIFEST_MAP_SOURCE_MISMATCH'));
  const ledgerBeforeRawTrim = readFileSync(fRawTrim.ledger);
  assert.throws(() => legacyMapAction(fRawTrim.dir, { check: false }, fRawTrim.now), /与原卡清单草稿文件指纹/);
  assert.deepEqual(readFileSync(fRawTrim.ledger), ledgerBeforeRawTrim);

  // R2 P1 #3b：清单原卡 sha256 为大写（sha-case）→ 干跑即拒，不占一次性登记机会
  const fShaCase = createLegacyMigrateFixture(t, { withApproved: true });
  const mShaCase = JSON.parse(readFileSync(fShaCase.manifestPath, 'utf8'));
  mShaCase.cards[0].sha256 = mShaCase.cards[0].sha256.toUpperCase();
  writeFileSync(fShaCase.manifestPath, JSON.stringify(mShaCase, null, 2));
  const dryShaCase = legacyMapAction(fShaCase.dir, { check: true }, fShaCase.now);
  assert.equal(dryShaCase.ok, false);
  assert.ok(dryShaCase.issues.some(i => i.code === 'BAD_CARD_SHA'));
  const ledgerBeforeShaCase = readFileSync(fShaCase.ledger);
  assert.throws(() => legacyMapAction(fShaCase.dir, { check: false }, fShaCase.now), /小写 SHA-256/);
  assert.deepEqual(readFileSync(fShaCase.ledger), ledgerBeforeShaCase);

  // R2 P1 #3c：清单平台号含尾空格（spaces）→ 干跑即拒，不占一次性登记机会
  const fSpaces = createLegacyMigrateFixture(t, { withApproved: true });
  const mSpaces = JSON.parse(readFileSync(fSpaces.manifestPath, 'utf8'));
  mSpaces.cards[0].items[0].mivo_drafts[0].message_id = 'plat-s01-v1 ';
  writeFileSync(fSpaces.manifestPath, JSON.stringify(mSpaces, null, 2));
  const drySpaces = legacyMapAction(fSpaces.dir, { check: true }, fSpaces.now);
  assert.equal(drySpaces.ok, false);
  assert.ok(drySpaces.issues.some(i => i.code === 'BAD_MANIFEST_DRAFT'));
  const ledgerBeforeSpaces = readFileSync(fSpaces.ledger);
  assert.throws(() => legacyMapAction(fSpaces.dir, { check: false }, fSpaces.now), /首尾空白/);
  assert.deepEqual(readFileSync(fSpaces.ledger), ledgerBeforeSpaces);

  // R2 P1 #4：登记后从同版 approved.json 删掉 S01 → --check、回复和升档均拒绝
  const fDel = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(fDel.dir, { check: false }, fDel.now);
  draftAction(fDel.dir, 'legacy-preview', { manifest: fDel.manifestPath, 'manifest-sha': fDel.manifestSha }, fDel.now, fDel.opts);
  const approvedPath = join(fDel.dir, 'board', 'v1', 'approved.json');
  const approvedDoc = JSON.parse(readFileSync(approvedPath, 'utf8'));
  approvedDoc.segments.data[0].ids = approvedDoc.segments.data[0].ids.filter(id => id !== 'S01');
  writeFileSync(approvedPath, JSON.stringify(approvedDoc, null, 2));
  assert.equal(legacyMapAction(fDel.dir, { check: true }, fDel.now).ok, false);
  assert.throws(
    () => draftAction(fDel.dir, 'reply', { reply: makeReply(fDel.cards[0], fDel.now) }, fDel.now, fDel.opts),
    /已从定稿分镜移除/,
  );
  // 若删镜前已回复通过，删镜后升档同样被拒绝
  const fDelUp = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(fDelUp.dir, { check: false }, fDelUp.now);
  draftAction(fDelUp.dir, 'legacy-preview', { manifest: fDelUp.manifestPath, 'manifest-sha': fDelUp.manifestSha }, fDelUp.now, fDelUp.opts);
  draftAction(fDelUp.dir, 'reply', { reply: makeReply(fDelUp.cards[0], fDelUp.now) }, fDelUp.now, fDelUp.opts);
  const ap2 = join(fDelUp.dir, 'board', 'v1', 'approved.json');
  const doc2 = JSON.parse(readFileSync(ap2, 'utf8'));
  doc2.segments.data[0].ids = doc2.segments.data[0].ids.filter(id => id !== 'S01');
  writeFileSync(ap2, JSON.stringify(doc2, null, 2));
  assert.throws(
    () => draftAction(fDelUp.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01-deleted' }, fDelUp.now, fDelUp.opts),
    /已从定稿分镜移除/,
  );
});

test('R2 P2 #5-#6 回归：数字旧卡段号与新制作段返工互不误伤；无映射旧片同卡部分过期保持原行为', (t) => {
  // R2 P2 #5：旧卡 C1 编号为数字 "1"、覆盖制作段 1 和 2，只返工制作段 1 后，未返工的制作段 2（S03）仍可升档
  const fNum = createLegacyMigrateFixture(t, {
    withApproved: true,
    cardSegmentMap: { C1: '1', C2: '2', C3: '3' },
  });
  legacyMapAction(fNum.dir, { check: false }, fNum.now);
  draftAction(fNum.dir, 'legacy-preview', { manifest: fNum.manifestPath, 'manifest-sha': fNum.manifestSha }, fNum.now, fNum.opts);
  draftAction(fNum.dir, 'reply', { reply: makeReply(fNum.cards[0], fNum.now) }, fNum.now, fNum.opts);
  draftAction(fNum.dir, 'reply', { reply: makeReply(fNum.cards[1], fNum.now) }, fNum.now, fNum.opts);

  // 为制作段 1 开新流程草稿与新确认卡（segment: '1'，非 legacy）
  const reworkRel = 'shots/S01/v2/ord-s01-rework.mp4';
  const reworkAbs = join(fNum.dir, reworkRel);
  mkdirSync(join(fNum.dir, 'shots', 'S01', 'v2'), { recursive: true });
  writeFileSync(reworkAbs, 'rework-s01-numeric');
  appendOrderRecord(fNum.dir, {
    type: 'order',
    order_id: 'ord-s01-rework',
    shot: 'S01',
    step: 'video',
    phase: 'draft',
    segment: '1',
    service: 'mivo',
    duration_sec: 5,
    video_model: 'minimax-h3',
    input_sha: 'input-rework-num',
    created_at: new Date(fNum.now - 5000).toISOString(),
  });
  appendOrderRecord(fNum.dir, {
    type: 'collect',
    source: 'collect',
    shot: 'S01',
    order_id: 'ord-s01-rework',
    platform_order_id: 'new-platform',
    files: [{ path: reworkRel, sha256: sha256File(reworkAbs) }],
  });
  const newCardId = 'c'.repeat(32);
  appendOrderRecord(fNum.dir, {
    type: 'preview',
    card: newCardId,
    segment: '1',
    drafts: ['ord-s01-rework'],
    video: 'preview-new-seg1.mp4',
    sha256: 'c'.repeat(64),
    created_at: new Date(fNum.now - 3000).toISOString(),
  });

  // 1) 新卡走新流程回复并升档成功
  const newReply = draftAction(fNum.dir, 'reply', {
    reply: {
      role: 'user',
      segment: '1',
      card: newCardId,
      message_id: 'msg-new-seg1',
      sent_at: new Date(fNum.now - 1000).toISOString(),
      decision: '通过',
    },
  }, fNum.now, fNum.opts);
  assert.equal(newReply.decision, '通过');
  const upNew = draftAction(fNum.dir, 'upgrade', { draft: 'ord-s01-rework', order: 'up-new-seg1' }, fNum.now, fNum.opts);
  assert.equal(upNew.payload.platform_draft_id, 'new-platform');

  // 2) 被返工的制作段 1 旧稿 S01 不得再走旧卡升档
  assert.throws(
    () => draftAction(fNum.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-old-seg1' }, fNum.now, fNum.opts),
    /新流程确认卡/,
  );

  // 3) 同在数字旧卡 "1" 上但未返工的跨卡制作段 2（S03）不受影响，仍判通过并可升档
  assert.equal(checkLegacyProductionSegment(fNum.dir, '2').passed, true);
  const upS03 = draftAction(fNum.dir, 'upgrade', { draft: 'ord-s03-v1', order: 'up-s03-untouched' }, fNum.now, fNum.opts);
  assert.equal(upS03.payload.platform_draft_id, 'plat-s03-v1');

  // R2 P2 #6：未迁入旧片（无 legacy_map）同卡 S01 过期、S02 未过期 → 照 base 行为允许登记通过回复并升档 S02
  const fLegacyNoMap = createLegacyMigrateFixture(t, { withApproved: false });
  const mDoc = JSON.parse(readFileSync(fLegacyNoMap.manifestPath, 'utf8'));
  // 让 S01 的 expires_utc 仅剩 2 天、S02 剩 10 天；先登记旧卡，再推进 4 天（S01 过期、S02 未过期）
  mDoc.cards[0].items[0].mivo_drafts[0].expires_utc = new Date(fLegacyNoMap.now + 2 * 86400000).toISOString();
  writeFileSync(fLegacyNoMap.manifestPath, JSON.stringify(mDoc, null, 2));
  const mSha = sha256File(fLegacyNoMap.manifestPath);
  draftAction(
    fLegacyNoMap.dir,
    'legacy-preview',
    { manifest: fLegacyNoMap.manifestPath, 'manifest-sha': mSha },
    fLegacyNoMap.now,
    fLegacyNoMap.opts,
  );
  const later = fLegacyNoMap.now + 4 * 86400000;
  const legacyReply = draftAction(
    fLegacyNoMap.dir,
    'reply',
    { reply: makeReply(fLegacyNoMap.cards[0], later) },
    later,
    fLegacyNoMap.opts,
  );
  assert.equal(legacyReply.decision, '通过');
  assert.throws(
    () => draftAction(fLegacyNoMap.dir, 'upgrade', { draft: 'ord-s01-v1', order: 'up-s01-exp' }, later, fLegacyNoMap.opts),
    /过期/,
  );
  const upS02Valid = draftAction(
    fLegacyNoMap.dir,
    'upgrade',
    { draft: 'ord-s02-v2', order: 'up-s02-valid' },
    later,
    fLegacyNoMap.opts,
  );
  assert.equal(upS02Valid.payload.platform_draft_id, 'plat-s02-v2');
});

test('R3 P1 #1 回归：旧拼接记录输出路径或指纹不绑定当前入剪片段时拒绝作证（CUT_ORDER_MISMATCH）', (t) => {
  // 1a) 保留同镜旧 A+B 拼接记录，另用 manual import 导入仅含 A 的另一版并把 CSV 入剪指向它 → 必须报 CUT_ORDER_MISMATCH
  const fAlt = createLegacyMigrateFixture(t, { withApproved: true });
  const altRel = 'shots/S04/v1/alternate-A-only.mp4';
  const altAbs = join(fAlt.dir, altRel);
  const partABytes = readFileSync(join(fAlt.dir, fAlt.spliceInfo.partA.path));
  writeFileSync(altAbs, partABytes.subarray(0, -1));
  const altSha = sha256File(altAbs);
  const imp = fAlt.signing.runVs(
    ['import', '--film', fAlt.dir, '--shot', 'S04', '--file', altRel, '--source', 'manual', '--note', 'only ord-s04-a', '--json'],
    fAlt.signing.envVerify,
  );
  assert.equal(imp.status, 0);
  writeFileSync(
    fAlt.csvPath,
    readFileSync(fAlt.csvPath, 'utf8')
      .replaceAll(fAlt.spliceInfo.outputRel, altRel)
      .replaceAll(fAlt.spliceInfo.outputSha, altSha),
  );
  const dryAlt = legacyMapAction(fAlt.dir, { check: true }, fAlt.now);
  assert.equal(dryAlt.ok, false);
  assert.ok(dryAlt.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S04'));
  const ledgerBeforeAlt = readFileSync(fAlt.ledger);
  assert.throws(() => legacyMapAction(fAlt.dir, { check: false }, fAlt.now), /不属于本镜两份映射原稿的拼接来路/);
  assert.deepEqual(readFileSync(fAlt.ledger), ledgerBeforeAlt);

  // 1b) 同字节拷贝到另一路径（指纹相同但路径未绑定拼接输出）→ 同样报 CUT_ORDER_MISMATCH
  const fCopy = createLegacyMigrateFixture(t, { withApproved: true });
  const copyRel = 'shots/S04/v1/copied-spliced.mp4';
  writeFileSync(join(fCopy.dir, copyRel), readFileSync(fCopy.spliceInfo.outputAbs));
  writeFileSync(
    fCopy.csvPath,
    readFileSync(fCopy.csvPath, 'utf8').replaceAll(fCopy.spliceInfo.outputRel, copyRel),
  );
  const dryCopy = legacyMapAction(fCopy.dir, { check: true }, fCopy.now);
  assert.equal(dryCopy.ok, false);
  assert.ok(dryCopy.issues.some(i => i.code === 'CUT_ORDER_MISMATCH' && i.shot === 'S04'));

  // 1c) 正例对照：基于无 output.sha256 的字符串 output 拼接记录再做本地后处理，导入备注明确引用该拼接输出路径与 12 位指纹 → 放行
  const fDerived = createLegacyMigrateFixture(t, { withApproved: true });
  const strSpliceOutRel = fDerived.spliceInfo.outputRel;
  const strSpliceOutSha = fDerived.spliceInfo.outputSha;
  writeFileSync(
    fDerived.spliceInfo.recordAbs,
    JSON.stringify({
      shot: 'S04',
      output: strSpliceOutRel,
      segments: [
        { source: fDerived.spliceInfo.partA.path },
        { source: fDerived.spliceInfo.partB.path },
      ],
    }, null, 2),
  );
  const derivedRel = 'shots/S04/v1/S04-spliced-grade.mp4';
  const derivedAbs = join(fDerived.dir, derivedRel);
  writeFileSync(derivedAbs, Buffer.concat([readFileSync(fDerived.spliceInfo.outputAbs), Buffer.from('-grade')]));
  const derivedSha = sha256File(derivedAbs);
  const impDerived = fDerived.signing.runVs(
    [
      'import',
      '--film',
      fDerived.dir,
      '--shot',
      'S04',
      '--file',
      derivedRel,
      '--source',
      'manual',
      '--note',
      `post from ${strSpliceOutRel} (${strSpliceOutSha.slice(0, 12)})`,
      '--json',
    ],
    fDerived.signing.envVerify,
  );
  assert.equal(impDerived.status, 0);
  writeFileSync(
    fDerived.csvPath,
    readFileSync(fDerived.csvPath, 'utf8')
      .replaceAll(fDerived.spliceInfo.outputRel, derivedRel)
      .replaceAll(fDerived.spliceInfo.outputSha, derivedSha),
  );
  const dryDerived = legacyMapAction(fDerived.dir, { check: true }, fDerived.now);
  assert.equal(dryDerived.ok, true, JSON.stringify(dryDerived.issues));
});

test('R3 P1 #2 回归：登记或回复后原地替换入剪片段（含同步改 CSV 或毁拼接记录），回复与升档按快照拒绝且账本不变', (t) => {
  // 2a) 登记 + 导卡 + 两卡回复通过后，把同路径拼接输出换成只含 A 的版本（并同步篡改 CSV）→ 升档在锁内拒绝且账本不变
  const fAfter = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(fAfter.dir, { check: false }, fAfter.now);
  draftAction(fAfter.dir, 'legacy-preview', { manifest: fAfter.manifestPath, 'manifest-sha': fAfter.manifestSha }, fAfter.now, fAfter.opts);
  draftAction(fAfter.dir, 'reply', { reply: makeReply(fAfter.cards[0], fAfter.now) }, fAfter.now, fAfter.opts);
  draftAction(fAfter.dir, 'reply', { reply: makeReply(fAfter.cards[1], fAfter.now) }, fAfter.now, fAfter.opts);

  const partABytes = readFileSync(join(fAfter.dir, fAfter.spliceInfo.partA.path));
  writeFileSync(fAfter.spliceInfo.outputAbs, partABytes);
  const swappedSha = sha256File(fAfter.spliceInfo.outputAbs);
  // 即使有人事后编辑 CSV 试图迎合替换后的指纹，运行时只信账本快照、不信可编辑 CSV
  writeFileSync(fAfter.csvPath, readFileSync(fAfter.csvPath, 'utf8').replaceAll(fAfter.spliceInfo.outputSha, swappedSha));

  const ledgerShaBeforeUp = sha256File(fAfter.ledger);
  assert.throws(
    () => draftAction(fAfter.dir, 'upgrade', { draft: 'ord-s04-b', order: 'up-s04-b-swapped' }, fAfter.now, fAfter.opts),
    /入剪片段指纹不符|不属于本镜两份映射原稿的拼接来路/,
  );
  assert.equal(sha256File(fAfter.ledger), ledgerShaBeforeUp);
  assert.equal(readOrders(fAfter.dir).some(r => r.order_id === 'up-s04-b-swapped'), false);

  // 2b) 登记 + 导卡后、回复通过前替换入剪片段 → 本人回复通过即被拒绝且账本不变
  const fBeforeReply = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(fBeforeReply.dir, { check: false }, fBeforeReply.now);
  draftAction(
    fBeforeReply.dir,
    'legacy-preview',
    { manifest: fBeforeReply.manifestPath, 'manifest-sha': fBeforeReply.manifestSha },
    fBeforeReply.now,
    fBeforeReply.opts,
  );
  writeFileSync(fBeforeReply.spliceInfo.outputAbs, readFileSync(join(fBeforeReply.dir, fBeforeReply.spliceInfo.partA.path)));
  const ledgerShaBeforeReply = sha256File(fBeforeReply.ledger);
  assert.throws(
    () => draftAction(fBeforeReply.dir, 'reply', { reply: makeReply(fBeforeReply.cards[1], fBeforeReply.now) }, fBeforeReply.now, fBeforeReply.opts),
    /入剪片段指纹不符/,
  );
  assert.equal(sha256File(fBeforeReply.ledger), ledgerShaBeforeReply);

  // 2c) 回复通过后删掉拼接记录（入剪文件字节未变）→ 升档因双源来路失效被拒绝且账本不变
  const fDropSplice = createLegacyMigrateFixture(t, { withApproved: true });
  legacyMapAction(fDropSplice.dir, { check: false }, fDropSplice.now);
  draftAction(
    fDropSplice.dir,
    'legacy-preview',
    { manifest: fDropSplice.manifestPath, 'manifest-sha': fDropSplice.manifestSha },
    fDropSplice.now,
    fDropSplice.opts,
  );
  draftAction(fDropSplice.dir, 'reply', { reply: makeReply(fDropSplice.cards[0], fDropSplice.now) }, fDropSplice.now, fDropSplice.opts);
  draftAction(fDropSplice.dir, 'reply', { reply: makeReply(fDropSplice.cards[1], fDropSplice.now) }, fDropSplice.now, fDropSplice.opts);
  unlinkSync(fDropSplice.spliceInfo.recordAbs);
  const ledgerShaDrop = sha256File(fDropSplice.ledger);
  assert.throws(
    () => draftAction(fDropSplice.dir, 'upgrade', { draft: 'ord-s04-b', order: 'up-s04-b-nosplice' }, fDropSplice.now, fDropSplice.opts),
    /不属于本镜两份映射原稿的拼接来路/,
  );
  assert.equal(sha256File(fDropSplice.ledger), ledgerShaDrop);
});

test('R4 P2 回归：未迁入旧片拼接记录使用字符串 output + output_sha256 时 audit 退出 0，哈希不符仍退出 2', (t) => {
  const f = createLegacyMigrateFixture(t, { withApproved: false });
  const original = JSON.parse(readFileSync(f.spliceInfo.recordAbs, 'utf8'));
  const cli = (...args) => {
    const r = f.signing.runVs([...args, '--film', f.dir, '--json'], f.signing.envVerify);
    return { status: r.status, body: JSON.parse(r.stdout) };
  };

  // 未迁入旧片（无 approved.json、无 legacy_map），仅切换 output 为字符串 + output_sha256
  const strDoc = {
    ...original,
    output: original.output.path,
    output_sha256: original.output.sha256,
  };
  writeFileSync(f.spliceInfo.recordAbs, JSON.stringify(strDoc, null, 2));
  const ledgerShaBefore = sha256File(f.ledger);

  const scanStr = cli('audit');
  assert.equal(scanStr.status, 0, JSON.stringify(scanStr.body));
  assert.equal(scanStr.body.ok, true);
  assert.equal(scanStr.body.untraced_count, 0);
  const tracedSplice = scanStr.body.traced.find(item => item.path === f.spliceInfo.outputRel);
  assert.ok(tracedSplice);
  assert.equal(tracedSplice.source, 'splice');

  const checkStr = cli('order', 'legacy-map', '--check');
  assert.equal(checkStr.status, 0, JSON.stringify(checkStr.body));
  assert.equal(sha256File(f.ledger), ledgerShaBefore);

  // 字符串写法下若 output_sha256 与实测不符 → 仍必须退出码 2（SPLICE_MISMATCH）
  writeFileSync(
    f.spliceInfo.recordAbs,
    JSON.stringify({ ...strDoc, output_sha256: '0'.repeat(64) }, null, 2),
  );
  const scanBadOut = cli('audit');
  assert.equal(scanBadOut.status, 2);
  assert.equal(scanBadOut.body.code, 'SPLICE_MISMATCH');

  // 字符串写法下若 part_a 哈希不符 → 仍必须退出码 2（SPLICE_MISMATCH）
  writeFileSync(
    f.spliceInfo.recordAbs,
    JSON.stringify({ ...strDoc, part_a: { ...strDoc.part_a, sha256: 'f'.repeat(64) } }, null, 2),
  );
  const scanBadPart = cli('audit');
  assert.equal(scanBadPart.status, 2);
  assert.equal(scanBadPart.body.code, 'SPLICE_MISMATCH');

  // 恢复对象型写法后仍正常退出 0
  writeFileSync(f.spliceInfo.recordAbs, JSON.stringify(original, null, 2));
  const scanObj = cli('audit');
  assert.equal(scanObj.status, 0);
  assert.equal(scanObj.body.ok, true);
});
