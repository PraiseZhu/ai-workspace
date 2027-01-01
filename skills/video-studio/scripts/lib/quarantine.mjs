import { isAbsolute, relative, resolve } from 'node:path';
import { statSync } from 'node:fs';
import { sha256File } from './film.mjs';
import { checkedFile, EXIT_CODES, VsError } from './paths.mjs';

const digest = /^[a-f0-9]{64}$/i;

function reject(code, message) {
  throw new VsError(EXIT_CODES.RULE_REJECTED, code, message);
}

// 只统一 macOS 固定目录别名。片内软链仍须交给 checkedFile 逐层拒绝。
export function canonicalFilmPath(path) {
  const absolute = resolve(path);
  return process.platform === 'darwin' ? absolute.replace(/^\/(var|tmp)(?=\/|$)/, '/private/$1') : absolute;
}

function localFile(dir, path) {
  return checkedFile(dir, isAbsolute(path) ? relative(canonicalFilmPath(dir), canonicalFilmPath(path)) : path);
}

export function checkActualRefs(dir, order, value) {
  if (order.service !== 'mj-web') return {};
  if (typeof value !== 'string' || !value.trim())
    reject('MISSING_ACTUAL_REFS', '网页收图须提供 --actual-refs，没有参考填 none');
  const refs = value.trim() === 'none' ? [] : value.split(',').map(s => s.trim());
  if (refs.some(ref => !ref || ref === 'none'))
    reject('INVALID_ACTUAL_REFS', '参考不能为空，none 只能单独使用');
  const actual = new Set(refs.map(ref =>
    digest.test(ref) ? ref.toLowerCase() : sha256File(localFile(dir, ref))));
  const declared = new Set([order.input_sha, ...(order.ref_shas ?? [])]
    .filter(Boolean).map(sha => sha.toLowerCase()));
  const mismatch = actual.size !== declared.size || [...actual].some(sha => !declared.has(sha));
  // 和收图同一行提交，避免在收图和隔离之间留下可用窗口。
  return { actual_refs: [...actual], ...(mismatch && { quarantine: 'ACTUAL_INPUT_MISMATCH' }) };
}

export function quarantinedOrders(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (row.type !== 'quarantine' && !(row.type === 'collect' && row.quarantine)) continue;
    const group = groups.get(row.order_id) ?? {
      order_id: row.order_id, reason: row.quarantine || row.reason, shas: new Set(),
    };
    for (const sha of row.variant_shas ?? []) group.shas.add(sha);
    groups.set(row.order_id, group);
  }
  if (!groups.size) return [];
  for (const row of rows) {
    const group = groups.get(row.order_id);
    if (!group || row.type !== 'collect') continue;
    for (const file of [...row.files, ...(row.voided_files ?? [])]) group.shas.add(file.sha256.toLowerCase());
  }
  return [...groups.values()].map(group => ({ ...group, shas: [...group.shas] }));
}

export function rejectQuarantined(rows, sha) {
  if (!sha) return;
  const hit = quarantinedOrders(rows).find(group => group.shas.includes(sha.toLowerCase()));
  if (hit) reject('QUARANTINED_IMAGE', '图片来自隔离订单 ' + hit.order_id + '：' + sha);
}

export function quarantineRecord(dir, film, rows, flags, env) {
  const session = env.CINDY_SESSION_ID || env.XDT_SESSION_ID || env.VIDEO_STUDIO_SESSION_ID;
  const director = film.director_session;
  if (!session || typeof director !== 'string' ||
      !(director === session || (!session.includes('::') && director.endsWith('::' + session))))
    reject('DIRECTOR_REQUIRED', '只有片子登记的主控会话可以追加隔离');
  const order = rows.find(row => row.type === 'order' && row.order_id === flags.order);
  if (!order) reject('ORDER_NOT_FOUND', '找不到订单');
  if (order.service !== 'mj-web' || !rows.some(row => row.type === 'collect' && row.order_id === order.order_id))
    reject('INVALID_QUARANTINE', '只能隔离已收图的网页订单');
  if (!flags.reason?.trim() || !flags.evidence?.trim())
    reject('INVALID_QUARANTINE', '需要 --reason 和片内 --evidence 文件');
  const evidence = localFile(dir, flags.evidence);
  if (!statSync(evidence).size) reject('INVALID_QUARANTINE', '证据文件为空');
  const variants = new Set();
  for (const sha of flags.sha ?? []) {
    if (!digest.test(sha)) reject('INVALID_QUARANTINE', '--sha 需要完整 SHA-256');
    variants.add(sha.toLowerCase());
  }
  const prior = quarantinedOrders(rows).find(group => group.order_id === order.order_id);
  if (prior && [...variants].every(sha => prior.shas.includes(sha))) return null;
  return {
    type: 'quarantine', order_id: order.order_id, shot: order.shot,
    ...(film.codename && { codename: film.codename }),
    reason: flags.reason.trim(), evidence: relative(dir, evidence), evidence_sha256: sha256File(evidence),
    variant_shas: [...variants], created_at: new Date().toISOString(),
  };
}

export function rejectQuarantinedSource(error) {
  if (error?.code === 'QUARANTINED_IMAGE') reject(error.code, error.reason);
}
