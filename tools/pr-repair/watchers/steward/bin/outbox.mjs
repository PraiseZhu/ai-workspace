import fs from 'node:fs';
import path from 'node:path';
import { withPrLock, readPr, atomicJson, prKey, readJson, storageKey, withLock } from './state.mjs';
import { COVERAGE_DEFAULTS } from './coverage-rules.mjs';

const RESULTS = Object.freeze({
  ensure_follower: ['following', 'started', 'created', 'offline', 'failed'],
  check_follower: ['online', 'offline', 'gone'],
  takeover: ['created', 'online', 'failed'],
  pause_original: ['delivered', 'offline', 'failed'],
  nudge: ['delivered', 'offline', 'gone', 'failed'],
  forward_blocker: ['delivered', 'offline', 'gone', 'failed'],
  archive_follower: ['archived', 'skipped', 'gone', 'failed'],
  stop_and_notify: ['delivered', 'failed'],
  notify_human: ['delivered', 'failed'],
});

export const ORDER_TYPES = Object.freeze(Object.keys(RESULTS));
const RETIRED = new Set(['checkpoint', 'swap']);
const ID = /^[a-f0-9]{64}$/;
const HEAD = /^[a-f0-9]{40}$/i;

export function isRetiredOrder(order) {
  return RETIRED.has(order.type);
}

export function archiveDelivery(order, now) {
  const minutes = (now - Date.parse(order.delivered_at ?? order.created_at)) / 60_000;
  if (minutes >= COVERAGE_DEFAULTS.timeoutMinutes) return 'expired';
  return minutes >= order.attempts * COVERAGE_DEFAULTS.retryMinutes ? 'due' : 'waiting';
}

function validateOrder(order, { allowRetired = false } = {}) {
  if (!Object.hasOwn(RESULTS, order.type) && !(allowRetired && isRetiredOrder(order))) {
    throw new Error(`unsupported order type: ${order.type}`);
  }
  if (!ID.test(order.id) || !HEAD.test(order.head) || prKey(order.pr) !== order.pr
    || typeof order.reason !== 'string' || !Number.isFinite(Date.parse(order.created_at))
    || !Number.isSafeInteger(order.attempts) || order.attempts < 0
    || typeof order.delivered !== 'boolean' || !Object.hasOwn(order, 'payload')) throw new Error('invalid order');
  return order;
}

export function makeOrder({ type, pr, head, dedupeKey = '', reason, payload = {}, created_at = new Date().toISOString() }) {
  if (typeof dedupeKey !== 'string' || typeof head !== 'string') throw new Error('invalid order dedupe key or head');
  const canonicalPr = prKey(pr);
  const canonicalHead = head.toLowerCase();
  const id = storageKey(JSON.stringify([canonicalPr, canonicalHead, type, dedupeKey]));
  return validateOrder({ id, type, pr: canonicalPr, head: canonicalHead, reason, created_at, attempts: 0, delivered: false, payload });
}

function orderFile(directory, id, folder = 'orders') {
  if (!ID.test(id)) throw new Error('invalid order id');
  return path.join(directory, 'outbox', folder, `${id}.json`);
}

function locked(directory, id, callback) {
  return withLock(path.join(directory, 'outbox', 'locks'), id, callback);
}

export function readOrder(directory, id) {
  const order = readJson(orderFile(directory, id));
  return order === null ? null : validateOrder(order, { allowRetired: true });
}

export function readOrders(directory, { includeRetired = false } = {}) {
  let files;
  try {
    files = fs.readdirSync(path.join(directory, 'outbox', 'orders'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return files.filter((file) => /^[a-f0-9]{64}\.json$/.test(file)).sort()
    .map((file) => readOrder(directory, file.slice(0, -5)))
    .filter((order) => order && (includeRetired || !isRetiredOrder(order)));
}

export function writeOrder(directory, order) {
  validateOrder(order);
  const file = orderFile(directory, order.id);
  return locked(directory, order.id, () => {
    const current = readOrder(directory, order.id);
    if (current) return current;
    const { id, type, pr, head, reason, created_at, attempts, delivered, payload } = order;
    const record = { dispatch: 'pending', id, type, pr, head, reason, created_at, attempts, delivered, payload };
    atomicJson(file, record);
    return record;
  });
}

export function markDelivered(directory, id) {
  return locked(directory, id, () => {
    const order = readOrder(directory, id);
    if (!order || isRetiredOrder(order)) throw new Error('order not found');
    if (readReceipt(directory, id) || order.delivered) return order;
    const updated = { ...order, dispatch: 'confirmed', delivered_at: new Date().toISOString(), attempts: order.attempts + 1, delivered: true };
    atomicJson(orderFile(directory, id), updated);
    return updated;
  });
}

export function readReceipt(directory, id) {
  return readJson(orderFile(directory, id, 'receipts'));
}

export function assertReceiptResult(order, result) {
  if (!order || isRetiredOrder(order)) throw new Error('order not found');
  if (!RESULTS[order.type]?.includes(result)) throw new Error('unsupported receipt result for order');
}

export function writeReceipt(directory, id, receipt) {
  return locked(directory, id, () => {
    const order = readOrder(directory, id);
    assertReceiptResult(order, receipt?.result);
    const existing = readReceipt(directory, id);
    if (existing) return existing;
    const record = { ...receipt, id };
    atomicJson(orderFile(directory, id, 'receipts'), record);
    return record;
  });
}

// Persist uncertainty before calling the host. A crash even before sending
// requires reconciliation, as does any old order without a dispatch marker.
export async function claimOrders(profile, now = new Date()) {
  const { stateDir, excludeRepos } = profile;
  const orders = [];
  const unresolved = [];
  for (const item of readOrders(stateDir)) {
    if (excludeRepos.includes(item.pr.split('#')[0]) || readReceipt(stateDir, item.id)) continue;
    await withPrLock(stateDir, item.pr, () => locked(stateDir, item.id, () => {
      const order = readOrder(stateDir, item.id);
      if (!order || readReceipt(stateDir, item.id)) return;
      if (order.delivered || order.attempts || order.dispatch !== 'pending'
        || readJson(orderFile(stateDir, item.id, 'deliveries'))) {
        const expired = archiveDelivery(order, now) === 'expired';
        const status = order.delivered ? (expired ? 'receipt_timeout' : 'awaiting_receipt') : 'delivery_unknown';
        unresolved.push({ id: item.id, status });
        return;
      }
      // Only archive work has a deadline before its first dispatch.
      if (order.type === 'archive_follower' && archiveDelivery(order, now) === 'expired') return;
      if (order.type !== 'stop_and_notify' && order.type !== 'archive_follower' && readPr(stateDir, order.pr)?.halted) return;
      atomicJson(orderFile(stateDir, item.id), { ...order, dispatch: 'unknown' });
      orders.push(order);
    }));
  }
  return { orders, unresolved };
}
