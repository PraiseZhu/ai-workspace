import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, FIXTURES_DIR, SKILL_ROOT } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { appendOrderRecord, readOrders } from '../scripts/lib/audit.mjs';
import { draftAction, registerFilmPreview } from '../scripts/lib/orders.mjs';
import { buildRoughCut } from '../scripts/lib/candidate-cut.mjs';
import { filmConfirmation, prepare, verifyDelivery } from '../scripts/lib/deliver.mjs';
import { buildShotContract } from '../scripts/lib/contract.mjs';
import { sceneSourceSha256 } from '../scripts/lib/render-record.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { countPassthroughFrames, runFfmpegCommand } from '../scripts/lib/frames.mjs';

function makeFourSegmentFilm(t, { withVideoFiles = true, framesPerShot = 6 } = {}) {
  const tmp = createTempEnv('film-wide-confirm-');
  t.after(() => tmp.cleanup());
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const opts = { env: signing.envVerify, pubPath: signing.pubPath };
  const now = Date.now();

  const filmPath = join(dir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.fps = 24;
  film.duration_sec = 4;
  film.director_session = 'director-main';
  film.budget.mivo = { images: 40, videos: 30, video_sec: 200 };
  writeFileSync(filmPath, JSON.stringify(film, null, 2));

  const shots = [1, 2, 3, 4].map(i => ({
    id: `S0${i}`,
    segment: String(i),
    version: 1,
    mode: 'A',
    start_sec: i - 1,
    end_sec: i,
    duration_sec: 1,
    title: `Synthetic shot ${i}`,
  }));
  writeFileSync(join(dir, 'shots.json'), JSON.stringify({ schema: 1, shots }, null, 2));

  const workers = [
    {
      type: 'worker',
      role: 'lead',
      session_id: 'director-main',
      model_group: 'video-lead',
      managed_by: 'model-group',
      film: film.codename,
      recorded_at: new Date(now - 20000).toISOString(),
    },
    ...[1, 2, 3, 4].map(i => ({
      type: 'worker',
      role: 'make',
      session_id: `maker-seg-${i}`,
      segment: String(i),
      model_group: 'video-make',
      managed_by: 'model-group',
      film: film.codename,
      recorded_at: new Date(now - 20000).toISOString(),
    })),
  ];
  writeFileSync(join(dir, 'workers.jsonl'), workers.map(w => JSON.stringify(w)).join('\n') + '\n');

  writeFileSync(join(dir, 'orders.jsonl'), '');
  mkdirSync(join(dir, 'clips'), { recursive: true });
  const drafts = [];
  for (const i of [1, 2, 3, 4]) {
    const shot = `S0${i}`;
    const segment = String(i);
    const orderId = `d${i}`;
    const rel = `clips/s0${i}-v1.mp4`;
    const abs = join(dir, rel);
    if (withVideoFiles) {
      generateSmoothClip(abs, { frames: framesPerShot, width: 160, height: 90, fps: 24 });
    } else {
      writeFileSync(abs, `fake-video-${i}`);
    }
    const sha = sha256File(abs);
    appendOrderRecord(dir, {
      type: 'order',
      phase: 'draft',
      step: 'video',
      service: 'mivo',
      video_model: 'minimax-h3',
      shot,
      segment,
      version: 1,
      order_id: orderId,
      owner: `maker-seg-${i}`,
      duration_sec: 1,
      input_sha: `in-${i}`,
      created_at: new Date(now - 10000).toISOString(),
    });
    appendOrderRecord(dir, {
      type: 'collect',
      order_id: orderId,
      shot,
      platform_order_id: `plat-${orderId}`,
      files: [{ path: rel, sha256: sha }],
      created_at: new Date(now - 9000).toISOString(),
    });
    drafts.push({ i, shot, segment, orderId, rel, abs, sha });
  }

  grantSignedBudget(dir, signing, { gate: 'g0', videoModel: 'minimax-h3', videos: 30, videoSec: 200 });
  const messages = [{ role: 'user', sender: 'praise', private: true, device: 'mac-main', platform: 'mac' }];
  const ledger = join(dir, 'orders.jsonl');

  return { tmp, dir, signing, opts, now, shots, drafts, messages, ledger };
}

function assertRejectUnchanged(ledgerPath, fn, pattern) {
  const before = readFileSync(ledgerPath);
  assert.throws(fn, pattern);
  assert.deepEqual(readFileSync(ledgerPath), before);
}

test('SC1: 合成片 4 段草稿拼成全片确认卡，登记本人「通过」后 4 段都能 order upgrade，未回复时任一段被拒', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = makeFourSegmentFilm(t, { withVideoFiles: true, framesPerShot: 6 });

  // 1. 出卡前没有任何确认记录，4 段升档均被拒且账本不变
  for (const d of f.drafts) {
    assertRejectUnchanged(
      f.ledger,
      () => draftAction(f.dir, 'upgrade', { draft: d.orderId, order: `up-pre-${d.i}`, owner: `maker-seg-${d.i}` }, f.now, f.opts),
      /通过/,
    );
  }

  // 2. 通过 CLI deliver prepare 拼全片 480P 粗剪并登记全片确认卡
  const deliverInput = join(f.tmp.root, 'deliver-input.json');
  writeFileSync(deliverInput, JSON.stringify({
    user: 'praise',
    messages: f.messages,
    film_wide: true,
  }));
  const prepRes = f.signing.runVs(['deliver', 'prepare', f.dir, deliverInput, '--json'], f.signing.envVerify);
  assert.equal(prepRes.status, 0, prepRes.stdout + prepRes.stderr);
  const plan = JSON.parse(prepRes.stdout);
  assert.equal(plan.scope, 'film');
  assert.ok(plan.card_id && plan.card_id.length >= 12);
  assert.equal(plan.segments.length, 4);
  assert.deepEqual(plan.segments.map(s => s.segment), ['1', '2', '3', '4']);
  for (const seg of plan.segments) {
    assert.match(seg.sha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(plan.card.scope, 'film');
  assert.equal(plan.card.sender, 'video-lead');
  assert.ok(plan.card.buttons.some(b => b.label === '通过'));
  assert.ok(plan.card.buttons.some(b => b.label === '要改 第2段'));
  assert.match(plan.cindy_ui, /```cindy-ui/);
  assert.match(plan.cindy_ui, new RegExp(plan.segments[1].sha256));

  // 核验整片粗剪连续可播（4 段 × 6 帧 = 24 帧）
  const { frameCount } = countPassthroughFrames(plan.original);
  assert.equal(frameCount, 24);

  // 核验 deliver verify（含卡号与每段指纹校验）
  const goodReceipt = {
    ok: true,
    device: plan.target.device,
    user: plan.target.user,
    sha256: plan.sha256,
    original_sha256: plan.original_sha256,
    card: plan.card_id,
    segments: plan.segments.map(s => ({ segment: s.segment, sha256: s.sha256 })),
  };
  assert.equal(verifyDelivery(plan, goodReceipt).ok, true);
  assert.throws(() => verifyDelivery(plan, { ...goodReceipt, card: 'wrong-card' }), /卡号不符/);
  assert.throws(
    () => verifyDelivery(plan, {
      ...goodReceipt,
      segments: goodReceipt.segments.map((s, idx) => (idx === 1 ? { ...s, sha256: '0'.repeat(64) } : s)),
    }),
    /分段指纹不符/,
  );

  // 重复 prepare 未变更内容时幂等复用同一张未回复的全片卡
  const previewCountBefore = readOrders(f.dir).filter(r => r.type === 'preview').length;
  const planAgain = prepare(f.dir, { user: 'praise', messages: f.messages, film_wide: true }, f.signing.envVerify);
  assert.equal(planAgain.card_id, plan.card_id);
  assert.equal(readOrders(f.dir).filter(r => r.type === 'preview').length, previewCountBefore);

  // 3. 卡片已发出但本人尚未回复时，任一段升档仍被拒
  for (const d of f.drafts) {
    assertRejectUnchanged(
      f.ledger,
      () => draftAction(f.dir, 'upgrade', { draft: d.orderId, order: `up-noreply-${d.i}`, owner: `maker-seg-${d.i}` }, f.now + 1000, f.opts),
      /通过/,
    );
  }

  // 4. 登记本人「通过」回复（一条回复覆盖 4 段）
  const cardRow = readOrders(f.dir).findLast(r => r.type === 'preview' && r.scope === 'film');
  const sentAt = new Date(Date.parse(cardRow.created_at) + 2000).toISOString();
  const replyFile = join(f.tmp.root, 'reply-pass.json');
  writeFileSync(replyFile, JSON.stringify({
    role: 'user',
    card: plan.card_id,
    segment: 'all',
    message_id: 'msg-pass-all',
    sent_at: sentAt,
    decision: '通过',
    text: `通过 全片 ${plan.card_id}`,
  }));
  const replyRes = f.signing.runVs(['order', 'reply', '--film', f.dir, '--reply', replyFile, '--json'], f.signing.envVerify);
  assert.equal(replyRes.status, 0, replyRes.stdout + replyRes.stderr);
  const replyRec = JSON.parse(replyRes.stdout);
  assert.equal(replyRec.scope, 'film');
  assert.deepEqual(replyRec.approved_segments, ['1', '2', '3', '4']);
  assert.deepEqual(replyRec.redo_segments, []);

  // 5. 全片 4 段均可 order upgrade（由各自制作会话发起）
  for (const d of f.drafts) {
    const upRes = f.signing.runVs([
      'order', 'upgrade',
      '--film', f.dir,
      '--draft', d.orderId,
      '--order', `up-${d.i}`,
      '--owner', `maker-seg-${d.i}`,
      '--min-free-bytes', '1',
      '--json',
    ], f.signing.envVerify);
    assert.equal(upRes.status, 0, upRes.stdout + upRes.stderr);
    const parsed = JSON.parse(upRes.stdout);
    assert.equal(parsed.order.order_id, `up-${d.i}`);
    assert.equal(parsed.order.draft_id, d.orderId);
    assert.equal(parsed.order.card, plan.card_id);
    assert.equal(parsed.order.owner, `maker-seg-${d.i}`);
    assert.equal(parsed.payload.resolution, '1080p');
  }
});

test('SC2: 本人回复「要改，第 2 段」后，第 1/3/4 段可升档、第 2 段被拒；第 2 段改好后单独出卡通过才可升档', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = makeFourSegmentFilm(t, { withVideoFiles: true, framesPerShot: 6 });

  const plan = prepare(f.dir, { user: 'praise', messages: f.messages, film_wide: true }, f.signing.envVerify);
  const cardRow = readOrders(f.dir).findLast(r => r.type === 'preview' && r.scope === 'film');
  const replyTime = Date.parse(cardRow.created_at) + 2000;

  // 1. 本人回复「要改，第 2 段」
  const redoReply = draftAction(f.dir, 'reply', {
    reply: {
      role: 'user',
      card: plan.card_id,
      segment: 'all',
      message_id: 'msg-redo-seg2',
      sent_at: new Date(replyTime).toISOString(),
      decision: '要改',
      redo_segments: ['2'],
      text: `要改 第2段 ${plan.card_id}`,
    },
  }, replyTime + 500, f.opts);
  assert.deepEqual(redoReply.approved_segments, ['1', '3', '4']);
  assert.deepEqual(redoReply.redo_segments, ['2']);
  assert.deepEqual(redoReply.redo, ['S02']);

  // 2. 第 2 段被拒
  assertRejectUnchanged(
    f.ledger,
    () => draftAction(f.dir, 'upgrade', { draft: 'd2', order: 'up-2-blocked', owner: 'maker-seg-2' }, replyTime + 1000, f.opts),
    /点名要改/,
  );

  // 3. 第 2 段回到制作并新下草稿 d2-v2（验证即使第 2 段已返工，第 1、3、4 段仍可正常升档）
  const relV2 = 'clips/s02-v2.mp4';
  const absV2 = join(f.dir, relV2);
  generateSmoothClip(absV2, { frames: 6, width: 160, height: 90, fps: 24, color: 'blue' });
  const shaV2 = sha256File(absV2);
  appendOrderRecord(f.dir, {
    type: 'order',
    phase: 'draft',
    step: 'video',
    service: 'mivo',
    video_model: 'minimax-h3',
    shot: 'S02',
    segment: '2',
    version: 1,
    order_id: 'd2-v2',
    owner: 'maker-seg-2',
    duration_sec: 1,
    input_sha: 'in-2-v2',
    created_at: new Date(replyTime + 1500).toISOString(),
  });
  appendOrderRecord(f.dir, {
    type: 'collect',
    order_id: 'd2-v2',
    shot: 'S02',
    platform_order_id: 'plat-d2-v2',
    files: [{ path: relV2, sha256: shaV2 }],
    created_at: new Date(replyTime + 1600).toISOString(),
  });

  // 第 1、3、4 段均可升档
  for (const seg of [1, 3, 4]) {
    const up = draftAction(
      f.dir,
      'upgrade',
      { draft: `d${seg}`, order: `up-${seg}`, owner: `maker-seg-${seg}` },
      replyTime + 2000,
      f.opts,
    );
    assert.equal(up.order.order_id, `up-${seg}`);
    assert.equal(up.order.card, plan.card_id);
  }

  // 第 2 段新草稿未重新出卡确认前被拒
  assertRejectUnchanged(
    f.ledger,
    () => draftAction(f.dir, 'upgrade', { draft: 'd2-v2', order: 'up-2-early', owner: 'maker-seg-2' }, replyTime + 2500, f.opts),
    /通过|不在最新/,
  );

  // 4. 改好后只对第 2 段单独出卡再确认
  const reconfirmPlan = prepare(f.dir, {
    user: 'praise',
    messages: f.messages,
    film_wide: true,
    segments: ['2'],
  }, f.signing.envVerify);
  assert.equal(reconfirmPlan.segments.length, 1);
  assert.equal(reconfirmPlan.segments[0].segment, '2');
  assert.notEqual(reconfirmPlan.card_id, plan.card_id);
  assert.notEqual(reconfirmPlan.segments[0].sha256, plan.segments[1].sha256);

  // 新卡发出但未回复前仍被拒
  const reconfirmCardRow = readOrders(f.dir).findLast(r => r.type === 'preview' && r.card === reconfirmPlan.card_id);
  const reconfirmReplyTime = Math.max(Date.parse(reconfirmCardRow.created_at), replyTime + 2000) + 2000;
  assertRejectUnchanged(
    f.ledger,
    () => draftAction(f.dir, 'upgrade', { draft: 'd2-v2', order: 'up-2-wait', owner: 'maker-seg-2' }, reconfirmReplyTime, f.opts),
    /通过/,
  );

  // 登记第 2 段新卡通过
  draftAction(f.dir, 'reply', {
    reply: {
      role: 'user',
      card: reconfirmPlan.card_id,
      segment: 'all',
      message_id: 'msg-pass-seg2-v2',
      sent_at: new Date(reconfirmReplyTime).toISOString(),
      decision: '通过',
    },
  }, reconfirmReplyTime + 500, f.opts);

  // 旧草稿 d2 仍被拒，新草稿 d2-v2 升档成功
  assertRejectUnchanged(
    f.ledger,
    () => draftAction(f.dir, 'upgrade', { draft: 'd2', order: 'up-2-old', owner: 'maker-seg-2' }, reconfirmReplyTime + 1000, f.opts),
    /不存在或已替换|不在最新/,
  );
  const up2 = draftAction(
    f.dir,
    'upgrade',
    { draft: 'd2-v2', order: 'up-2-v2', owner: 'maker-seg-2' },
    reconfirmReplyTime + 1000,
    f.opts,
  );
  assert.equal(up2.order.order_id, 'up-2-v2');
  assert.equal(up2.order.draft_id, 'd2-v2');
  assert.equal(up2.order.card, reconfirmPlan.card_id);
});

test('SC2 补充: 第 2 段改好后走传统单段 preview 卡确认同样放行，且不破坏第 1/3/4 段的全片通过记录', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = makeFourSegmentFilm(t, { withVideoFiles: true, framesPerShot: 6 });

  const plan = prepare(f.dir, { user: 'praise', messages: f.messages, film_wide: true }, f.signing.envVerify);
  const cardRow = readOrders(f.dir).findLast(r => r.type === 'preview' && r.scope === 'film');
  const t1 = Date.parse(cardRow.created_at) + 2000;

  draftAction(f.dir, 'reply', {
    reply: {
      role: 'user',
      card: plan.card_id,
      segment: 'all',
      message_id: 'msg-redo-2',
      sent_at: new Date(t1).toISOString(),
      decision: '要改',
      redo: ['2'],
    },
  }, t1 + 100, f.opts);

  // 第 2 段重出草稿并用单段 preview 卡再确认
  const relV2 = 'clips/s02-single-v2.mp4';
  writeFileSync(join(f.dir, relV2), 'v2');
  appendOrderRecord(f.dir, {
    type: 'order', phase: 'draft', step: 'video', service: 'mivo', video_model: 'minimax-h3',
    shot: 'S02', segment: '2', version: 1, order_id: 'd2-v2', owner: 'maker-seg-2',
    duration_sec: 1, input_sha: 'in-2-v2', created_at: new Date(t1 + 500).toISOString(),
  });
  appendOrderRecord(f.dir, {
    type: 'collect', order_id: 'd2-v2', shot: 'S02',
    files: [{ path: relV2, sha256: sha256File(join(f.dir, relV2)) }],
    created_at: new Date(t1 + 600).toISOString(),
  });
  appendOrderRecord(f.dir, {
    type: 'preview', segment: '2', card: 'seg2-single-card', drafts: ['d2-v2'],
    video: relV2, sha256: sha256File(join(f.dir, relV2)), images: [],
    created_at: new Date(t1 + 700).toISOString(),
  });
  draftAction(f.dir, 'reply', {
    reply: {
      role: 'user', segment: '2', card: 'seg2-single-card', message_id: 'msg-seg2-pass',
      sent_at: new Date(t1 + 800).toISOString(), decision: '通过',
    },
  }, t1 + 900, f.opts);

  // 第 1 段仍可走原全片确认升档，第 2 段走新单段卡升档
  const up1 = draftAction(f.dir, 'upgrade', { draft: 'd1', order: 'up-1', owner: 'maker-seg-1' }, t1 + 1000, f.opts);
  const up2 = draftAction(f.dir, 'upgrade', { draft: 'd2-v2', order: 'up-2', owner: 'maker-seg-2' }, t1 + 1000, f.opts);
  assert.equal(up1.order.card, plan.card_id);
  assert.equal(up2.order.card, 'seg2-single-card');
});

test('SC3: 回复早于发卡、回复指向卡上没有的段、同卡重复回复各被拒；旧每段卡与回复仍能支撑升档', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = makeFourSegmentFilm(t, { withVideoFiles: true, framesPerShot: 6 });

  const plan = prepare(f.dir, { user: 'praise', messages: f.messages, film_wide: true }, f.signing.envVerify);
  const cardRow = readOrders(f.dir).findLast(r => r.type === 'preview' && r.scope === 'film');
  const cardCreatedMs = Date.parse(cardRow.created_at);

  // 1. 回复早于卡片发出 -> 被拒，账本不变
  assertRejectUnchanged(
    f.ledger,
    () => draftAction(f.dir, 'reply', {
      reply: {
        role: 'user',
        card: plan.card_id,
        segment: 'all',
        message_id: 'msg-early',
        sent_at: new Date(cardCreatedMs - 1000).toISOString(),
        decision: '通过',
      },
    }, cardCreatedMs + 1000, f.opts),
    /早于/,
  );

  // 未传 sent_at 但登记时刻早于发卡时间 -> 同样被拒
  assertRejectUnchanged(
    f.ledger,
    () => draftAction(f.dir, 'reply', {
      reply: {
        role: 'user',
        card: plan.card_id,
        segment: 'all',
        message_id: 'msg-early-now',
        decision: '通过',
      },
    }, cardCreatedMs - 1000, f.opts),
    /早于/,
  );

  // 2. 回复指向卡上没有的段 -> 各类写法均被拒，账本不变
  const badSegmentReplies = [
    { decision: '要改', redo_segments: ['5'], message_id: 'msg-bad-redo-seg' },
    { decision: '要改', redo: ['99'], message_id: 'msg-bad-redo' },
    { decision: '通过', segments: ['1', '2', '3', '5'], message_id: 'msg-bad-segs' },
    { decision: '通过', segment: '5', message_id: 'msg-bad-segment-field' },
    { decision: '要改', redo_segments: [], message_id: 'msg-empty-redo' },
    { decision: '通过', redo_segments: ['2'], message_id: 'msg-pass-with-redo' },
    { role: 'assistant', decision: '通过', message_id: 'msg-not-user' },
  ];
  for (const patch of badSegmentReplies) {
    assertRejectUnchanged(
      f.ledger,
      () => draftAction(f.dir, 'reply', {
        reply: {
          role: 'user',
          card: plan.card_id,
          segment: 'all',
          sent_at: new Date(cardCreatedMs + 2000).toISOString(),
          ...patch,
        },
      }, cardCreatedMs + 3000, f.opts),
      { exitCode: 2 },
    );
  }

  // 3. 首次合法回复成功，同一卡再次回复（同消息或换消息）均被拒
  draftAction(f.dir, 'reply', {
    reply: {
      role: 'user',
      card: plan.card_id,
      segment: 'all',
      message_id: 'msg-first-ok',
      sent_at: new Date(cardCreatedMs + 2000).toISOString(),
      decision: '通过',
    },
  }, cardCreatedMs + 3000, f.opts);

  for (const dupId of ['msg-first-ok', 'msg-second-dup']) {
    assertRejectUnchanged(
      f.ledger,
      () => draftAction(f.dir, 'reply', {
        reply: {
          role: 'user',
          card: plan.card_id,
          segment: 'all',
          message_id: dupId,
          sent_at: new Date(cardCreatedMs + 4000).toISOString(),
          decision: '通过',
        },
      }, cardCreatedMs + 5000, f.opts),
      /重复/,
    );
  }

  // 4. 已登记的旧每段卡（含 legacy: true 旧卡与普通每段新卡）与回复仍可读且支撑原有升档
  const fLegacy = makeFourSegmentFilm(t, { withVideoFiles: false });
  // 去掉 shots.json / board 让 legacy-preview 可按旧片登记第 1 段，同时第 2 段用普通每段卡，第 3/4 段用全片卡
  const seg1 = fLegacy.drafts[0];
  appendOrderRecord(fLegacy.dir, {
    type: 'preview',
    legacy: true,
    card: seg1.sha.slice(0, 12),
    segment: '1',
    shots: ['S01'],
    video: seg1.rel,
    sha256: seg1.sha,
    created_at: new Date(fLegacy.now - 5000).toISOString(),
    drafts: ['d1'],
    bindings: [{ shot: 'S01', draft: 'd1', platform: 'plat-d1', source_draft: seg1.rel }],
  });
  appendOrderRecord(fLegacy.dir, {
    type: 'reply',
    card: seg1.sha.slice(0, 12),
    segment: '1',
    drafts: ['d1'],
    text: `通过 ${seg1.sha.slice(0, 12)}`,
    decision: '通过',
    message_id: 'legacy-msg-1',
    redo: [],
    sent_at: new Date(fLegacy.now - 4000).toISOString(),
    created_at: new Date(fLegacy.now - 4000).toISOString(),
  });
  const seg2 = fLegacy.drafts[1];
  appendOrderRecord(fLegacy.dir, {
    type: 'preview',
    card: 'old-seg2-card',
    segment: '2',
    drafts: ['d2'],
    video: seg2.rel,
    sha256: seg2.sha,
    images: [],
    created_at: new Date(fLegacy.now - 5000).toISOString(),
  });
  appendOrderRecord(fLegacy.dir, {
    type: 'reply',
    card: 'old-seg2-card',
    segment: '2',
    drafts: ['d2'],
    decision: '通过',
    message_id: 'seg2-msg-old',
    redo: [],
    sent_at: new Date(fLegacy.now - 4000).toISOString(),
    created_at: new Date(fLegacy.now - 4000).toISOString(),
  });

  // 同时对第 3、4 段使用全片确认卡（验证与已登记旧每段卡共存，不作废第 1、2 段）
  const seg34Video = 'clips/rough-34.mp4';
  writeFileSync(join(fLegacy.dir, seg34Video), 'rough-34');
  const reg34 = registerFilmPreview(fLegacy.dir, {
    video: seg34Video,
    sha256: sha256File(join(fLegacy.dir, seg34Video)),
    segments: [
      { segment: '3', shots: ['S03'], drafts: ['d3'], sha256: fLegacy.drafts[2].sha },
      { segment: '4', shots: ['S04'], drafts: ['d4'], sha256: fLegacy.drafts[3].sha },
    ],
  }, fLegacy.now - 2000);
  draftAction(fLegacy.dir, 'reply', {
    reply: {
      role: 'user',
      card: reg34.preview.card,
      segment: 'all',
      message_id: 'msg-34-pass',
      sent_at: new Date(fLegacy.now - 1000).toISOString(),
      decision: '通过',
    },
  }, fLegacy.now - 500, fLegacy.opts);

  // 第 2 段（旧每段新卡）与第 3/4 段（全片卡）均可正常升档
  const upSeg2 = draftAction(fLegacy.dir, 'upgrade', { draft: 'd2', order: 'up-seg2-old', owner: 'maker-seg-2' }, fLegacy.now, fLegacy.opts);
  const upSeg3 = draftAction(fLegacy.dir, 'upgrade', { draft: 'd3', order: 'up-seg3-fw', owner: 'maker-seg-3' }, fLegacy.now, fLegacy.opts);
  assert.equal(upSeg2.order.card, 'old-seg2-card');
  assert.equal(upSeg3.order.card, reg34.preview.card);

  // 纯旧片（无新流程 preview）已登记 legacy: true 每段卡与回复照旧支撑升档
  const fPureLegacy = makeFourSegmentFilm(t, { withVideoFiles: false });
  const pureSeg1 = fPureLegacy.drafts[0];
  appendOrderRecord(fPureLegacy.dir, {
    type: 'preview',
    legacy: true,
    card: pureSeg1.sha.slice(0, 12),
    segment: '1',
    shots: ['S01'],
    video: pureSeg1.rel,
    sha256: pureSeg1.sha,
    created_at: new Date(fPureLegacy.now - 5000).toISOString(),
    drafts: ['d1'],
    bindings: [{ shot: 'S01', draft: 'd1', platform: 'plat-d1', source_draft: pureSeg1.rel }],
  });
  appendOrderRecord(fPureLegacy.dir, {
    type: 'reply',
    card: pureSeg1.sha.slice(0, 12),
    segment: '1',
    drafts: ['d1'],
    text: `通过 ${pureSeg1.sha.slice(0, 12)}`,
    decision: '通过',
    message_id: 'pure-legacy-msg-1',
    redo: [],
    sent_at: new Date(fPureLegacy.now - 4000).toISOString(),
    created_at: new Date(fPureLegacy.now - 4000).toISOString(),
  });
  const upLegacy = draftAction(fPureLegacy.dir, 'upgrade', { draft: 'd1', order: 'up-pure-legacy-1' }, fPureLegacy.now, fPureLegacy.opts);
  assert.equal(upLegacy.order.legacy, true);
  assert.equal(upLegacy.order.card, pureSeg1.sha.slice(0, 12));
});

test('复用已有完整候选粗剪，且 film-parent 模板禁项与 SC1 已更新', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = makeFourSegmentFilm(t, { withVideoFiles: true, framesPerShot: 6 });

  // 写入一份与 4 段草稿完全一致的已完成候选粗剪，验证 buildRoughCut 直接复用不重编
  const candKey = 'a'.repeat(64);
  const candDir = join(f.dir, 'candidates', candKey);
  mkdirSync(candDir, { recursive: true });
  const candMp4 = join(candDir, 'candidate.mp4');
  runFfmpegCommand('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24', '-frames:v', '24', candMp4,
  ]);
  const candSha = sha256File(candMp4);
  const current = {
    key: candKey,
    usage: 'candidate',
    version: 1,
    complete: true,
    file: `candidates/${candKey}/candidate.mp4`,
    parts: f.drafts.map((d, idx) => ({
      id: d.shot,
      segment: d.segment,
      start: idx * 6,
      end: (idx + 1) * 6,
      source: d.sha,
      sha256: d.sha,
    })),
    review: { usage: 'candidate', version: 1, sha256: candSha },
  };
  writeFileSync(join(f.dir, 'candidates', 'current.json'), JSON.stringify(current, null, 2));

  const rough = buildRoughCut(f.dir);
  assert.equal(rough.reused_candidate, true);
  assert.equal(rough.candidate_key, candKey);
  assert.equal(rough.video, `candidates/${candKey}/candidate.mp4`);
  assert.equal(rough.sha256, candSha);
  assert.equal(rough.segments.length, 4);

  // filmConfirmation 必填项校验
  assert.throws(() => filmConfirmation({ scope: 'film', card: 'c1', segments: [] }, 'v.mp4'), { ruleCode: 'INVALID_DELIVERY' });

  // 视频总单模板禁项与 SC1 改写检查
  const template = readFileSync(join(SKILL_ROOT, 'templates/task/film-parent.md'), 'utf8');
  assert.match(template, /不得跳过全片粗剪确认/);
  assert.doesNotMatch(template, /不得跳过草稿确认/);
  assert.match(template, /SC1 全片粗剪确认记录与最终成片确认齐全/);
  assert.doesNotMatch(template, /所有分段确认记录齐全/);
});

test('candidate-cut 识别全片确认卡的要改回复并拦截待改分段', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = makeFourSegmentFilm(t, { withVideoFiles: true, framesPerShot: 24 });
  const plan = prepare(f.dir, { user: 'praise', messages: f.messages, film_wide: true }, f.signing.envVerify);
  const cardRow = readOrders(f.dir).findLast(r => r.type === 'preview' && r.scope === 'film');
  const replyTime = Date.parse(cardRow.created_at) + 2000;
  draftAction(f.dir, 'reply', {
    reply: {
      role: 'user',
      card: plan.card_id,
      segment: 'all',
      message_id: 'msg-cand-redo-2',
      sent_at: new Date(replyTime).toISOString(),
      decision: '要改',
      redo_segments: ['2'],
    },
  }, replyTime + 500, f.opts);

  const timeline = f.shots.map((s, idx) => ({
    id: s.id,
    segment: s.segment,
    version: 1,
    fps: 24,
    start: idx * 24,
    end: (idx + 1) * 24,
    dependsOn: [],
    cues: [],
  }));
  writeFileSync(join(f.dir, 'shots.json'), JSON.stringify(timeline.map(s => ({
    ...s, start_sec: s.start / 24, end_sec: s.end / 24,
  }))));
  const candPlan = {
    usage: 'candidate',
    version: 1,
    fps: 24,
    frames: 96,
    width: 160,
    height: 90,
    timeline,
    receipts: [{
      usage: 'candidate',
      version: 1,
      shot: 'S02',
      orderId: 'd2',
      cuts: [0, 24],
      frames: 24,
      sha256: f.drafts[1].sha,
      verified: true,
    }],
  };
  writeFileSync(join(f.dir, 'cand-plan.json'), JSON.stringify(candPlan));
  const res = f.signing.runVs(['assemble', '--film', f.dir, '--candidate', 'cand-plan.json', '--min-free-bytes', '1', '--json'], f.signing.envVerify);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr + res.stdout, /该稿待改/);
});

test('做法 C 场景或同版本契约变化后，拒绝复用旧粗剪及登记旧卡', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const { dir, shots, drafts, ledger } = makeFourSegmentFilm(t);
  const shot = shots[0];
  shot.mode = 'C';
  const saveShots = () => writeFileSync(join(dir, 'shots.json'), JSON.stringify({ schema: 1, shots }));
  saveShots();
  const scene = join(dir, 'shots', shot.id, 'scene');
  mkdirSync(scene, { recursive: true });
  const source = join(scene, 'scene.txt');
  writeFileSync(source, 'original');
  appendOrderRecord(dir, {
    type: 'render', step: 'render', source: 'render', shot: shot.id, version: 1,
    scene_present: true, scene_sha256: sceneSourceSha256(scene).sha256,
    contract_sha256: buildShotContract(dir, shot.id).contract_sha256,
    frame_count: 6, files: [{ path: drafts[0].rel, sha256: drafts[0].sha }],
  });
  const cut = buildRoughCut(dir);
  const rejectStale = pattern => {
    assertRejectUnchanged(ledger, () => buildRoughCut(dir), pattern);
    assertRejectUnchanged(ledger, () => registerFilmPreview(dir, cut), pattern);
  };
  writeFileSync(source, 'revised');
  rejectStale(/场景源已变化/);
  writeFileSync(source, 'original');
  shot.must_keep = ['保留远处的灯塔'];
  saveShots();
  rejectStale(/镜头契约已变化/);
});
