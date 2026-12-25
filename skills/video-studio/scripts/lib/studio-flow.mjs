import { createHash } from 'node:crypto';
import { checkRemoteCrew } from './dispatch.mjs';
import { checkReceipt } from './remote-receipts.mjs';
import { checkContinuity } from './continuity.mjs';
import { reviewInput } from './studio-review.mjs';
import { planPilot } from './pilot.mjs';
import { checkStudioScope } from './film.mjs';
import { rollingCut } from './assemble.mjs';
import { studioReference } from './cloud.mjs';
import { checkStudioContent } from './accept.mjs';
import { checkPrivateCard, checkPrivateReply } from './deliver.mjs';
import { checkSegmentApproval } from '../../../film-roll/scripts/merge.mjs';
import { checkStudioArchive } from '../../../build-accept/scripts/accept.mjs';

export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const present = value => typeof value === 'string' && value.trim().length > 0;

function requireEvidence(ok, reason) {
  if (!ok) throw new Error(reason);
}

// 同一份工时输入重放两种备料策略。备料可并行，所有入剪仍由一个主控按依赖调度。
export function comparePreparation(plan, costs, fps) {
  const priority = new Set(plan.riskGroup.map(row => row.id));
  const order = [...plan.riskGroup, ...plan.timeline.filter(row => !priority.has(row.id))];
  function simulate(parallel) {
    let time = 0;
    let firstPlayableMs = 0;
    const ends = new Map();
    for (const { id, dependsOn } of order) {
      const { prepare, render } = costs[id] ?? {};
      requireEvidence([prepare, render].every(n => Number.isSafeInteger(n) && n > 0), id + ' 模拟工时无效');
      const start = Math.max(0, ...dependsOn.map(dep => ends.get(dep)));
      const prepared = (parallel ? start : time) + prepare;
      time = Math.max(time, prepared) + render;
      ends.set(id, time);
      if (priority.has(id)) firstPlayableMs = time;
    }
    return { dispatchers: 1, firstPlayableMs, totalMs: time };
  }
  return { simulated: true, seconds: plan.timeline.at(-1).end / fps,
    solo: simulate(false), independent: simulate(true) };
}

function checkCard(context, segment, view, media, after, used) {
  const { card, reply } = view ?? {};
  checkPrivateCard({ ...context, segment, ...media, after }, card);
  requireEvidence(!used.has(card.id), '重复使用确认卡');
  used.add(card.id);
  checkPrivateReply(card, reply, context.now);
  return reply.at;
}

export function replayStudio(input) {
  const result = { simulated: true, production: false, stage: '预检', ok: false, blocked: [] };
  try {
    const { pilot, receiver, owner, messages, pilotView, clips, final, segments } = input;
    requireEvidence(input.simulated === true, '只允许模拟复验');
    const plan = planPilot(pilot);
    result.progress = plan.progress;
    if (!plan.ready) return { ...result, blocked: plan.blocked };
    const { clock: { now, startedAt }, version, preview, approval, fps } = pilot;
    const context = { owner, version, messages, now, receiver };
    requireEvidence(present(owner) && receiver?.cloud === true &&
      [receiver.connection, receiver.capability].every(present), '缺云端接收器');
    const crew = checkRemoteCrew(input.roster, input.digests);
    // checkRemoteCrew 已按回执核实整个名单及制作、验片的独立性。
    // 名单保留完整模型名，不能用去掉供应商前缀的短名替代。
    const makers = input.roster.filter(slot => slot.role === 'make');
    const qc = input.roster.find(slot => slot.role === 'qc');
    const isMaker = model => makers.some(slot => slot.model === model);
    const matches = (record, slot) => record?.model === slot.model && record.harness === slot.harness &&
      (record.session_id === undefined || record.session_id === slot.session_id);
    requireEvidence(receiver.capability.startsWith('mivo.video.') &&
      receiver.dispatcher === crew.find(c => c.role === 'lead').session_id, '非指定视频调度');
    checkStudioScope(input.authorization, { ...context, digest: plan.digest, phase: 'review', after: startedAt });
    const used = new Set();
    const orders = new Set();
    const refs = new Set();
    const instances = new Set();
    function verify(asset, usage, sha256, key) {
      const order = asset?.order;
      requireEvidence(present(order?.orderId) && !orders.has(order.orderId), usage + ' 缺订单或重复收取');
      const bound = input.authorization.orders?.[key];
      requireEvidence(bound?.orderId === order.orderId && present(bound.instance) &&
        !instances.has(bound.instance), key + ' 订单与获准实例不符');
      instances.add(bound.instance);
      orders.add(order.orderId);
      const media = studioReference(order, { ...context, receiver: { ...receiver, instance: bound.instance }, usage, sha256 }, checkReceipt);
      requireEvidence(!refs.has(media.ref), '云端引用重复');
      refs.add(media.ref);
      return media;
    }
    result.stage = '带声试片';
    const sample = verify(pilotView, 'pilot', preview.media, 'pilot');
    requireEvidence(input.authorization.at <= preview.at && approval.record === pilotView.reply?.message_id,
      '试片批准与本人回复不匹配');
    function review(rows, usage, evidence, digest) {
      requireEvidence(rows.every(row => isMaker(row.maker)), usage + ' 制作席位不符');
      if (Array.isArray(evidence?.reviews)) {
        requireEvidence(evidence.reviews.every(r => r?.reviewer === qc.model), usage + ' 复核席位不符');
      }
      const av = checkContinuity(reviewInput(pilot, rows, usage, evidence));
      result[usage + 'Review'] = { affected: av.affected, blocked: av.blocked,
        checks: av.checks.map(({ key, start, end, kind, status }) => ({ key, start, end, kind, status })) };
      requireEvidence(evidence?.digest === digest && av.ok === true && av.usage === usage,
        usage + ' 缺同版视听复核 ' + av.blocked.join('，'));
    }
    const sources = pilotView.sources;
    requireEvidence(Array.isArray(sources) && sources.length === plan.riskGroup.length, '缺试片入剪清单');
    const sampleRows = plan.riskGroup.map((row, i) => {
      const measured = sources[i];
      requireEvidence(measured?.id === row.id && Array.isArray(measured.cutFrames), '试片镜号或切点清单错误');
      const { source, sha256, maker, cutFrames } = measured;
      return { ...row, source, sha256, maker, cutFrames };
    });
    review(sampleRows, 'pilot', pilotView.review, sample.sha256);
    const approvedAt = checkCard(context, 'pilot', pilotView, sample, preview.at, used);
    if (input.costs) result.comparison = comparePreparation(plan, input.costs, fps);

    result.stage = '私有候选';
    const cut = rollingCut(plan.timeline, clips, fps, (clip, id) => {
      requireEvidence(clip.id === id && clip.digest === plan.digest, '入剪镜号或版本不符');
      requireEvidence(isMaker(clip.maker), '制作席位不符');
      requireEvidence(Array.isArray(clip.cutFrames), '缺镜内切点清单');
      return { ...verify(clip, 'candidate', clip.sha256, 'shot-' + id), source: clip.source, maker: clip.maker, cutFrames: clip.cutFrames };
    });
    const edit = fingerprint([plan.digest, cut.timeline]);
    result.candidate = { edit, timeline: cut.timeline, seconds: cut.seconds, ready: cut.ready };
    if (cut.blocked.length) return { ...result, blocked: cut.blocked };

    result.stage = '视听复核';
    review(cut.timeline, 'candidate', input.continuity, edit);
    result.stage = '分段确认';
    const messagesAt = new Map();
    let after = approvedAt;
    for (const [segment, rows] of cut.segments) {
      const view = segments?.[segment];
      requireEvidence(view?.edit === fingerprint([plan.digest, rows]), segment + ' 段剪辑已变更');
      const media = verify(view, 'candidate', view.sha256, 'segment-' + segment);
      const at = checkCard(context, segment, view, media, approvedAt, used);
      requireEvidence(view.reply.message_id !== pilotView.reply.message_id, '不可复用试片回复');
      const prior = messagesAt.get(view.reply.message_id);
      requireEvidence(prior == null || prior === at, '同一条多段回复时间不一致');
      messagesAt.set(view.reply.message_id, at);
      requireEvidence(matches(view.merge?.qc, qc) && makers.some(slot =>
        matches(view.merge?.maker, slot) && rows.some(row => row.maker === slot.model)),
        segment + ' 段制作或复核席位不符');
      checkSegmentApproval({ ...view.merge, reply: view.reply }, { segment, version,
        sha256: media.sha256, card: view.card.id });
      after = Math.max(after, at);
    }

    result.stage = '内容终检';
    requireEvidence(present(final?.sha256), '缺成片摘要');
    review(cut.timeline, 'delivery', final.review, final.sha256);
    checkStudioContent(final?.verdict, { ...context, edit, sha256: final?.sha256, after });
    const media = verify(final, 'delivery', final.sha256, 'final');
    result.stage = '成片送达';
    checkPrivateCard({ ...context, ...media, segment: 'final', after: final.verdict.at }, final.card);
    requireEvidence(!used.has(final.card.id), '成片必须单独发卡');
    result.stage = '本人确认';
    checkPrivateReply(final.card, final.reply, now);
    const message = final.reply.message_id;
    requireEvidence(message !== pilotView.reply.message_id &&
      !messagesAt.has(message), '成片必须单独确认');
    result.stage = '正式批准';
    checkStudioScope(final.approval, { ...context, phase: 'final', digest: media.sha256,
      after: final.reply.at, message });
    result.stage = '归档回读';
    checkStudioArchive(final.archive, { ...context, ...media, message, after: final.approval.at });
    return { ...result, stage: '模拟复验完成', ok: true };
  } catch (error) {
    return { ...result, blocked: [error.message] };
  }
}
