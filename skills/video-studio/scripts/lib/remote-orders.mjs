import { isDeepStrictEqual as equal } from 'node:util';
import { checkOrderMapping } from './film.mjs';
import { checkRemoteCrew } from './dispatch.mjs';
import { checkReceipt, digest, manifestError, objectId } from './remote-receipts.mjs';
import { VsError } from './paths.mjs';

function requireRemote(ok, code = 'REMOTE_DENIED') {
  if (!ok) throw new VsError(2, code, '云端订单证据不完整或不匹配，禁止本地回退或重新提交');
}

export function requireLocalLedger(film, rows) {
  requireRemote(!Object.hasOwn(film, 'remote') && !rows.some(row => ['remote-order','remote-ledger'].includes(row?.type)), 'REMOTE_REQUIRED');
  checkOrderMapping(film.codename, rows);
}

// 仅隔离演练。没有生产接收器时，不能用命令行声明、插件名字或模拟回执开启生产。
function receiver(config, evidence) {
  requireRemote(config?.mode === 'simulation' && evidence?.simulation === true, 'NO_CLOUD_RECEIVER');
  const { submit, receive } = evidence;
  for (const endpoint of [submit, receive]) {
    requireRemote(endpoint?.service === 'mivo' && endpoint.entry === 'official' &&
      endpoint.location === 'cloud' && endpoint.ledger === config.ledger && endpoint.connection === config.connection &&
      endpoint.owner === config.owner && endpoint.available === true, 'NO_CLOUD_RECEIVER');
  }
}

function approvedRequest(config, data, orderId, action) {
  const { request, submit, receive, digests } = data;
  const allowed = ['scope','shot','first','last','step','refs','requestId','maker','lead','draft'];
  requireRemote(Array.isArray(config.orders) && request && Object.keys(request).every(k => allowed.includes(k)));
  const approved = config.orders.find(o => o?.scope?.orderId === orderId);
  requireRemote(approved && equal(request, approved), 'UNAPPROVED_REQUEST');
  const { scope, shot, first, last, step, refs, requestId, maker, lead } = request;
  requireRemote([shot, requestId, maker, lead].every(objectId) && digest(first) && digest(last) &&
    Array.isArray(config.generated) && [first,last].every(sha => config.generated.includes(sha)) &&
    Array.isArray(refs) && refs.length <= 4 && refs.every(ref =>
      ref?.kind === 'generated' && digest(ref.sha256) && config.generated.includes(ref.sha256) &&
      Object.keys(ref).length === 2), 'EGRESS_DENIED');
  requireRemote(['video','render','upgrade'].includes(step) && (action === 'upgrade') === (step === 'upgrade') &&
    (action === 'upgrade' ? objectId(request.draft) : !Object.hasOwn(request, 'draft')));
  requireRemote(!manifestError(orderId, scope) && scope.owner === config.owner &&
    scope.connection === config.connection && scope.capability.startsWith('mivo.video.') &&
    [submit, receive].every(e => e.capability === scope.capability && e.instance === scope.instance) &&
    submit.actor === maker && submit.dispatcher === lead, 'ROUTE_MISMATCH');
  const crew = checkRemoteCrew(config.roster, digests);
  requireRemote(crew.some(c => c.role === 'make' && c.session_id === maker) &&
    crew.some(c => c.role === 'lead' && c.session_id === lead), 'WAIT_FOR_CREW');
  return { request, crew };
}

function mergeReceipts(scope, saved, incoming, now) {
  // 部分收取按序号合并。旧通知不得覆盖刷新后的引用，同序号冲突拒收。
  const { orderId } = scope;
  const partial = checkReceipt({orderId, scope, receipts:incoming, now});
  requireRemote(partial.blocked.every(s => /^(MISSING|EXPIRED):/.test(s)), 'INVALID_RECEIPT');
  const byIndex = new Map(saved.map(item => [item.index, item]));
  for (const item of incoming) {
    const prior = byIndex.get(item.index);
    requireRemote(!prior || prior.ref === item.ref, 'CONFLICTING_RECEIPT');
    if (prior && prior.expiresAt >= item.expiresAt) continue;
    byIndex.set(item.index, item);
  }
  const receipts = [...byIndex.values()].sort((a,b) => a.index - b.index);
  const result = checkReceipt({orderId, scope, receipts, now});
  requireRemote(result.blocked.every(s => /^(MISSING|EXPIRED):/.test(s)), 'INVALID_RECEIPT');
  return { receipts, result };
}

// 调用者持有同一订单锁。隔离夹具复用 orders.jsonl，模拟记录绝不成为生产 collect 或签批。
export function remoteAction(config, [header, ...rows], action, orderId, data, now, append) {
  receiver(config, data);
  // 换机不能凭一份配置新开空账。只消费已预置的同一私有账本。
  requireRemote(objectId(config.ledger) && header?.type === 'remote-ledger' && header.simulation === true &&
    header.ledger === config.ledger && header.owner === config.owner && header.connection === config.connection,
    'LEDGER_MISMATCH');
  requireRemote(objectId(orderId) && rows.every(r => r?.type === 'remote-order' && r.simulation === true),
    'LEDGER_MISMATCH');
  const original = rows.findLast(r => r.order_id === orderId);
  const base = { simulation:true, orderId, submit:false };
  if (action === 'reply') {
    const { reply } = data;
    const { scope } = original?.request ?? {};
    requireRemote(original?.request.step === 'video' && scope.owner === config.owner &&
      scope.connection === config.connection && reply?.role === 'user' && reply.decision === '通过' &&
      objectId(reply.messageId) && objectId(reply.card) && reply.card === config.card?.id &&
      equal(config.card.scope, scope) && !original.confirmation &&
      !rows.some(r => r.confirmation?.messageId === reply.messageId) &&
      checkReceipt({orderId, scope, receipts:original.receipts, now}).ok, 'UNCONFIRMED_DRAFT');
    append({...original, confirmation:{card:reply.card, messageId:reply.messageId}, at:now});
    return {...base, ok:true};
  }
  if (action === 'collect') {
    requireRemote(original, 'UNKNOWN_ORDER');
    const {scope, maker, lead} = original.request;
    requireRemote(data.submit.actor === maker && data.submit.dispatcher === lead &&
      config.orders?.some(o => equal(o, original.request)), 'ORDER_CHANGED');
    requireRemote([data.submit, data.receive].every(e => e.instance === scope.instance &&
      e.capability === scope.capability && e.owner === scope.owner && e.connection === scope.connection));
    const {receipts, result} = mergeReceipts(scope, original.receipts, data.receipts, now);
    if (!equal(receipts, original.receipts)) append({...original, receipts, at:now});
    return { ...base, ...result };
  }
  requireRemote(['add','upgrade'].includes(action));
  const {request, crew} = approvedRequest(config, data, orderId, action);
  if (original) {
    requireRemote(equal(original.request, request) && equal(original.crew, crew), 'ORDER_CHANGED');
    return {...base, ok:true, reused:true};
  }
  for (const row of rows) {
    const prev = row.request;
    requireRemote(prev.lead === request.lead, 'LEAD_CHANGED');
    requireRemote(prev.requestId !== request.requestId && prev.scope.instance !== request.scope.instance &&
      !(prev.shot === request.shot && prev.scope.version === request.scope.version && prev.step === request.step),
      'DUPLICATE_REQUEST');
  }
  if (action === 'upgrade') {
    const source = rows.findLast(r => r.order_id === request.draft);
    requireRemote(source && source.request.step === 'video' && source.request.shot === request.shot &&
      source.request.scope.version === request.scope.version &&
      checkReceipt({orderId:request.draft, scope:source.request.scope, receipts:source.receipts, now}).ok &&
      source.request.first === request.first && source.request.last === request.last &&
      equal(source.request.refs, request.refs) && source.confirmation &&
      source.confirmation.card === config.card?.id && equal(config.card.scope, source.request.scope) &&
      !rows.some(r => r.request.shot === request.shot && r.request.scope.version > request.scope.version),
      'UNCONFIRMED_DRAFT');
  }
  append({ type:'remote-order', simulation:true, order_id:orderId, request, crew, receipts:[], at:now });
  return {...base, ok:true, reused:false};
}
