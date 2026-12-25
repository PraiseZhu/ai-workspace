import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planPilot } from '../scripts/lib/pilot.mjs';
import { checkContinuity } from '../scripts/lib/continuity.mjs';
import { fingerprint, replayStudio } from '../scripts/lib/studio-flow.mjs';
import { reviewInput } from '../scripts/lib/studio-review.mjs';

const owner = 'author';
const audio = 'a'.repeat(64);
const receiver = { connection: 'studio', capability: 'mivo.video.mock' };
const target = { device: 'screen', platform: 'phone', private: true };
const version = 1;
const { routes } = JSON.parse(readFileSync(new URL('../../../sync/video-routes.json', import.meta.url)));
const roster = ['lead', 'make', 'qc'].map(role => {
  const group = role === 'qc' ? 'video-qc-b' : 'video-' + role;
  const seat = routes.find(r => r.id === group).candidates[0];
  return { role, session_id: 'mock-' + role, model: seat.model, provider_id: seat.providerId,
    at: seat.at, harness: seat.agentKind };
});
const digests = roster.map(({ role, session_id, ...current_route }, i) => ({
  ok: true, session_id, current_route, managed_by: 'model-group',
  capabilities: [['dispatch', 'make', 'av'][i]], model_group: ['video-lead', 'video-make', 'video-qc-b'][i],
}));
const [, makerSeat, qcSeat] = roster;
const head = 'b'.repeat(40);

function asset(name, usage) {
  const sha256 = fingerprint(name);
  const data = { orderId: name, instance: 'job-' + name, version, owner, ...receiver, usage };
  const item = { index: 1, bytes: 512, sha256 };
  const readback = { ref: 'ref-' + name, owner, private: true, bytes: 512, sha256, location: 'cloud' };
  const receipt = { ...data, ...item, ...readback, readback, service: 'mivo', entry: 'official', expiresAt: 9999999 };
  return { sha256, order: { orderId: name, scope: { ...data, items: [item] }, receipts: [receipt] } };
}

function view(segment, usage, at) {
  const media = asset('view-' + segment, usage);
  const card = { ...target, id: 'card-' + segment, segment, version, sha256: media.sha256,
    ref: media.order.receipts[0].ref, user: owner, sender: segment === 'final' ? 'BUILD' : 'video-lead', ok: true, at };
  const reply = { ...target, role: 'user', type: 'reply', sender: owner, decision: '通过',
    segment, card: card.id, sha256: media.sha256, version, message_id: 'reply-' + segment, at: at + 1 };
  return { ...media, card, reply };
}

function evidence(pilot, rows, usage, digest) {
  const mix = fingerprint(usage + '-decoded-mix');
  const { checks } = checkContinuity(reviewInput(pilot, rows, usage, { digest, mix }));
  const reviews = checks.map(({ key, start, end, kind }) => {
    const observation = { key, start, end, reviewer: qcSeat.model, decodeId: 'second', audio: true,
      pixels: true, continuous: true };
    if (kind === 'shot') return { ...observation, audioTracks: 1, silent: false, contact: '握杯' };
    if (kind === 'line') return { ...observation, speaker: '甲', visible: true, text: '来',
      mouth: '甲', synced: true, echo: [] };
    return { ...observation, before: '握杯', after: '握杯' };
  });
  return { digest, mix, reviews };
}

function fixture() {
  const shots = ['问话', '回望', '递杯', '空镜'].map((action, index) => ({
    id: 's' + index, action, segment: index < 3 ? '1' : '2', scene: index < 3 ? '店' : '街',
    first: '姿态' + index, last: '姿态' + (index + 1), axis: '南', seconds: 10,
    dependsOn: index === 1 || index === 2 ? ['s' + (index - 1)] : [],
    listener: index === 1 ? '乙' : null, interaction: index === 2,
    contact: index === 2 ? { frame: 600, pose: '握杯' } : null,
    lines: index === 0 ? [{ id: 'line', speaker: '甲', visible: true, text: '来' }] : [],
  }));
  const track = { sha256: audio, lines: [{ id: 'line', shot: 's0', speaker: '甲', start: 12, end: 24,
    phonemes: [{ symbol: 'ai', start: 12, end: 24 }] }] };
  const pilot = { version, fps: 24, shots, track, clock: { startedAt: 0, now: 600000 },
    capabilities: { audio: true, playback: true, pixels: true } };
  const { digest, timeline, riskGroup } = planPilot(pilot);
  const pilotView = { ...view('pilot', 'pilot', 100), maker: makerSeat.model };
  const media = pilotView.sha256;
  pilot.preview = { media, digest, audio, playable: true, at: 100 };
  pilot.approval = { media, digest, record: pilotView.reply.message_id, approved: true };
  pilotView.sources = riskGroup.map(({ id }) => ({ id, source: fingerprint('raw-' + id),
    sha256: fingerprint('pilot-' + id), maker: makerSeat.model, cutFrames: [] }));
  pilotView.review = evidence(pilot, riskGroup.map((row, i) => ({ ...row, ...pilotView.sources[i] })),
    'pilot', media);
  const authorization = { ...receiver, dispatcher: 'mock-lead', phase: 'review', version, owner, digest, private: true, verified: true,
    entry: 'official', service: 'mivo', at: 1, expiresAt: 900000 };
  const clips = {};
  const costs = {};
  const rows = timeline.map(({ id, segment, start, end }) => {
    const clip = { ...asset(id, 'candidate'), id, digest, source: fingerprint('source-' + id),
      maker: makerSeat.model, cutFrames: [], audio, playable: true, frames: 240 };
    clips[id] = clip;
    costs[id] = { prepare: 10, render: 20 };
    return { id, segment, start, end, audio, ref: 'ref-' + id, bytes: 512,
      sha256: clip.sha256, source: clip.source, maker: clip.maker, cutFrames: [] };
  });
  const edit = fingerprint([digest, rows]);
  const segments = {};
  for (const segment of ['1', '2']) {
    const part = view(segment, 'candidate', 200);
    part.edit = fingerprint([digest, rows.filter(row => row.segment === segment)]);
    const bound = { head, version, segment, card: part.card.id, sha256: part.sha256 };
    part.merge = { ...bound, maker: { ...makerSeat },
      local: { ...bound, context: 'video/local', state: 'success' },
      qc: { ...bound, result: 'pass', ...qcSeat } };
    segments[segment] = part;
  }
  const final = view('final', 'delivery', 400);
  final.review = evidence(pilot, rows, 'delivery', final.sha256);
  final.verdict = { role: 'BUILD', result: 'pass', version, edit, sha256: final.sha256, at: 300, usage: 'delivery' };
  const message = final.reply.message_id;
  final.approval = { ...authorization, phase: 'final', message, digest: final.sha256, at: 500 };
  final.archive = { ...structuredClone(final.order.receipts[0]), version, message, at: 600 };
  authorization.orders = Object.fromEntries([
    ['pilot', pilotView], ['final', final], ...Object.entries(clips).map(([id, clip]) => ['shot-' + id, clip]),
    ...Object.entries(segments).map(([id, part]) => ['segment-' + id, part]),
  ].map(([key, asset]) => [key, { orderId: asset.order.orderId, instance: asset.order.scope.instance }]));
  return { simulated: true, owner, pilot, authorization, pilotView, clips, costs, segments, final,
    roster, digests, receiver: { ...receiver, cloud: true, dispatcher: 'mock-lead' }, messages: [{ ...target, role: 'user', sender: owner }],
    continuity: evidence(pilot, rows, 'candidate', edit) };
}

test('pilot-flow 本人三阶段确认与归档回读，只给模拟结论', () => {
  const input = fixture();
  const before = structuredClone(input);
  const result = replayStudio(input);
  assert.equal(result.ok, true, JSON.stringify(result.blocked));
  assert.equal(result.production, false);
  assert.equal(result.stage, '模拟复验完成');
  assert.deepEqual(input, before);
  assert.deepEqual(result.comparison, { simulated: true, seconds: 40,
    solo: { dispatchers: 1, firstPlayableMs: 90, totalMs: 120 },
    independent: { dispatchers: 1, firstPlayableMs: 90, totalMs: 110 } });
});

test('pilot-flow 候选不等批准，独立镜组不等缺片，旧确认不跟随换镜', () => {
  const input = fixture();
  delete input.segments;
  delete input.final;
  const candidate = replayStudio(input);
  assert.equal(candidate.stage, '分段确认', JSON.stringify(candidate.blocked));
  assert.equal(candidate.candidate.seconds, 40);
  delete input.clips.s1;
  const partial = replayStudio(input);
  assert.equal(partial.ok, false);
  assert.deepEqual(partial.candidate.ready, ['s1']);
  assert.deepEqual(partial.candidate.timeline.map(r => r.id), ['s0', 's3']);
  assert.equal(partial.candidate.seconds, 20);
  assert.match(partial.blocked.join(), /s2 等待依赖 s1/);
  const changed = fixture();
  changed.clips.s1.source = fingerprint('new');
  changed.continuity.previous = candidate.candidateReview;
  const stale = replayStudio(changed);
  assert.equal(stale.ok, false);
  assert.equal(stale.stage, '视听复核');
  assert.notEqual(stale.candidate.edit, candidate.candidate.edit);
  assert.deepEqual(stale.candidateReview.affected.map(c => [c.start, c.end]),
    [[240, 480], [228, 252], [468, 492]]);
  changed.continuity = evidence(changed.pilot, stale.candidate.timeline, 'candidate', stale.candidate.edit);
  assert.equal(replayStudio(changed).stage, '分段确认');
});

test('pilot-regression 拒绝缺证、暂停、旧卡和错误归档，保留原签批与账本', () => {
  for (const [reason, mutate] of [
    [/模拟/, x => x.simulated = false],
    [/接收器/, x => delete x.receiver],
    [/调度/, x => x.receiver.dispatcher = 'another'],
    [/授权/, x => x.authorization.connection = 'other'],
    [/授权/, x => x.authorization.private = false],
    [/授权/, x => x.authorization.phase = 'final'],
    [/暂停/, x => x.pilot.clock.pauses = [{ start: 200 }]],
    [/两小时/, x => { delete x.pilot.preview; x.pilot.clock.now = 7200000; }],
    [/音轨/, x => delete x.pilot.track.sha256],
    [/原声/, x => delete x.clips.s2.audio],
    [/设备/, x => x.messages[0].device = 'other'],
    [/回执/, x => x.final.card.version++],
    [/当前卡/, x => x.segments[1].reply.card = 'old'],
    [/当前卡/, x => x.final.reply.sender = 'unknown'],
    [/同一版本/, x => x.segments[2].merge.qc.sha256 = 'old'],
    [/MISSING/, x => x.clips.s1.order.receipts = []],
    [/MISMATCH/, x => x.pilotView.order.receipts[0].entry = 'other'],
    [/复核/, x => delete x.pilotView.review.mix],
    [/复核/, x => x.continuity.mix = audio],
    [/复核/, x => x.final.review.mix = x.continuity.mix],
    [/复核/, x => x.pilotView.sources[1].sha256 = fingerprint('other')],
    [/复核/, x => x.continuity.reviews = []],
    [/复核/, x => x.clips.s1.cutFrames = [320]],
    [/复核/, x => x.pilotView.review.reviews[2].contact = '松手'],
    [/复核/, x => x.final.review = x.continuity],
    [/终检/, x => x.final.verdict.edit = 'old'],
    [/授权/, x => x.final.approval.message = 'old'],
    [/归档/, x => x.final.archive.readback.private = false],
    [/归档/, x => x.final.archive.readback.bytes++],
    [/归档/, x => delete x.final.archive],
  ]) {
    const input = structuredClone(fixture());
    mutate(input);
    const before = structuredClone(input);
    const result = replayStudio(input);
    assert.equal(result.ok, false, String(reason));
    assert.match(result.blocked.join(), reason);
    assert.deepEqual(input, before);
  }
});

test('studio 命令真实入口只读隔离输入，缺回读退出 2', t => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../scripts/vs.mjs', import.meta.url));
  const input = fixture();
  const file = join(dir, 'input.json');
  for (const code of [0, 2]) {
    if (code) delete input.final.archive;
    const data = JSON.stringify(input);
    writeFileSync(file, data);
    const run = spawnSync(process.execPath, [cli, 'studio', '--input', file, '--json'],
      { encoding: 'utf8', cwd: dir, env: { ...process.env, VIDEO_STUDIO_STATE_DIR: dir } });
    assert.equal(run.status, code, run.stderr + run.stdout);
    assert.equal(JSON.parse(run.stdout).ok, !code);
    assert.deepEqual(readdirSync(dir), ['input.json']);
    assert.equal(readFileSync(file, 'utf8'), data);
  }
});

test('试片重新合成后，即使逐镜源和混音未变也要重验', () => {
  const x = fixture();
  const previous = replayStudio(x).pilotReview;
  const { order, review, card, reply } = x.pilotView;
  const digest = fingerprint('re-edited');
  for (const row of [x.pilotView, order.scope.items[0], order.receipts[0], order.receipts[0].readback, card, reply]) {
    row.sha256 = digest;
  }
  x.pilot.preview.media = x.pilot.approval.media = review.digest = digest;
  review.previous = previous;
  const result = replayStudio(x);
  assert.equal(result.ok, false);
  assert.equal(result.stage, '带声试片');
  assert.equal(result.pilotReview.affected.length, 6);
  const rows = planPilot(x.pilot).riskGroup.map((row, i) => ({ ...row, ...x.pilotView.sources[i] }));
  x.pilotView.review = evidence(x.pilot, rows, 'pilot', digest);
  assert.equal(replayStudio(x).ok, true);
});

test('分段合入不能伪造制作席让制作人自审', () => {
  const x = fixture();
  const { maker, qc } = x.segments[1].merge;
  maker.model = 'decoy';
  qc.model = makerSeat.model;
  assert.equal(replayStudio(x).ok, false);
});

test('只认已核验的制作和验片模型与运行框架', () => {
  for (const change of [
    x => x.pilotView.sources[0].maker = 'other',
    x => x.clips.s1.maker = 'other',
    x => x.pilotView.review.reviews[0].reviewer = 'other',
    x => x.continuity.reviews[0].reviewer = 'other',
    x => x.final.review.reviews[0].reviewer = 'other',
    x => x.segments[1].merge.maker.model = 'other',
    x => x.segments[2].merge.qc.harness = makerSeat.harness,
    x => x.segments[1].merge.qc.session_id = makerSeat.session_id,
  ]) {
    const x = fixture();
    change(x);
    const result = replayStudio(x);
    assert.equal(result.ok, false);
    assert.match(result.blocked.join(), /席位/);
  }
});

test('试片裁去首尾切点，内部切点的动作上下文只保留片内帧', () => {
  const pilot = { fps: 24, track: { lines: [] }, shots: [{ id: 'mid', lines: [], cuts: [
    { frame: 240 }, { frame: 250, start: 210, end: 270 },
    { frame: 470, start: 460, end: 490 }, { frame: 480 },
  ] }] };
  const rows = [{ id: 'mid', start: 240, end: 480, source: audio, sha256: head.padEnd(64, '0'), maker: makerSeat.model }];
  const input = reviewInput(pilot, rows, 'pilot', { mix: audio, digest: audio });
  assert.deepEqual(input.cuts, [{ frame: 10, start: 0, end: 30 }, { frame: 230, start: 220, end: 240 }]);
  assert.deepEqual(checkContinuity(input).checks.filter(c => c.kind === 'cut').map(c => [c.start, c.end]),
    [[0, 30], [218, 240]]);
  assert.equal(checkContinuity(reviewInput(pilot, rows, 'candidate', { mix: audio })).checks.length, 0);
});
