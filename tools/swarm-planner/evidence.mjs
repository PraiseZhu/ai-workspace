import { isDeepStrictEqual as same } from 'node:util';
import { normalizeVerificationRecord } from '../../skills/build-accept/scripts/lib/verification.mjs';
import { identifier, list, record } from './schema.mjs';
import { analyze, lines } from './impact.mjs';

const match = (r, expected) => record(r) && Object.entries(expected).every(([k,v]) => r[k] === v);
const pending = { passed: false, status: 'pending', recovered: false };
const pass = ok => ok ? 'passed' : 'pending';

function specialty(r, b, result) {
  const x = r.detail;
  if (!record(x)) return 'pending';
  switch (b.line) {
    case 'order':
      result.order = ['consumed','unknown','absent','reusable'].includes(x.state) ? x.state : 'unknown';
      result.retry = false;
      return pass(x.request === b.operationId && x.orders === 1 && x.charged === true &&
        x.authorized === b.approval && x.state === 'reusable' && x.result === b.artifact);
    case 'visual':
      return x.rejected === true ? 'failed' :
        x.userConfirmed === true && x.confirmation === b.approval && x.frame === b.artifact &&
        x.revision === b.head ? 'passed' : 'manual';
    case 'research': {
      result.autoStart = false;
      if (!Array.isArray(x.sources) || !Array.from(x.sources).every(s => record(s) &&
          identifier(s.origin) && identifier(s.author) && identifier(s.claim) &&
          Number.isFinite(Date.parse(s.at)) && Date.parse(s.at) <= Date.parse(r.at))) return 'pending';
      result.origins = new Set(x.sources.map(s => s.origin)).size;
      result.independent = new Set(x.sources.map(s => s.author)).size > 1;
      return pass(result.independent && result.origins > 1 &&
        x.sources.every(s => s.claim === b.artifact && s.confirmed === true));
    }
    case 'migration':
      return pass(x.upgraded === true && x.oldReadable === true && x.deltaMigrated === true &&
        identifier(x.before) && identifier(x.delta) && x.before !== x.delta &&
        same(x.afterRollback, [x.before,x.delta]) && x.rollback === b.artifact);
    case 'schedule':
      return pass(x.queueDrained === true && x.period === b.artifact && x.target === r.target &&
        x.effective === 1 && identifier(x.nextPeriod) && x.nextPeriod !== x.period && x.nextAllowed === true);
    case 'channel':
      result.availability = Object.fromEntries(['downloadable','installed','enabled','usable']
        .map(k => [k,typeof x[k] === 'boolean' ? x[k] : null]));
      if (result.availability.downloadable === null || result.availability.installed === null) return 'pending';
      return !x.downloadable || !x.installed ? 'post-release' :
        pass(x.enabled === (r.behavior === 'new') && x.usable === true && x.behavior === r.behavior);
    case 'experience':
      return pass(['once','candidate','project','global'].includes(x.level) && x.project === b.projectKey &&
        x.source === b.source && identifier(x.until) && x.promoted === false &&
        (['once','candidate'].includes(x.level) || x.confirmation === b.approval));
    case 'handoff':
      return pass(x.owner === b.owner && x.approval === b.approval && x.artifact === b.artifact &&
        x.cleanupOwner === b.cleanupOwner && x.privateShared === false && x.transferredRights === false &&
        x.protectedIntact === true && x.inFlightPreserved === true);
    default: return 'pending';
  }
}

function verify(b, row, r, now) {
  const result = { target: row.target, status: 'pending', recovered: false, clean: false };
  const { since, maxAge, ...binding } = b;
  if (!match(r, binding) || !match(r, row) || r.physical !== true || r.simulated !== false ||
      r.method !== 'physical' || r.sc_id !== 'SC6' || !identifier(r.record_ref) ||
      !normalizeVerificationRecord({ ...r, version: r.head }).ok) return result;
  const at = Date.parse(r.at);
  if (!Number.isFinite(at) || at < since || at > now || now - at > maxAge || r.timedOut !== false) return result;
  if (r.outcome === 'failed') return { ...result, status: 'failed' };
  if (r.outcome !== 'passed') return result;
  result.status = specialty(r, b, result);
  result.recovered = r.restored === true && identifier(r.restoreRef) &&
    (b.line !== 'migration' || result.status === 'passed');
  result.clean = r.cleaned === true && identifier(r.cleanupRef);
  return result;
}

// Receipts here are read-only facts from the trusted entry, never issue text.
// Registration also checks them against the original target records.
export function assessDelivery(scope, receipts) {
  if (scope?.action === 'original') return { ...pending, status: 'original' };
  const b = scope?.binding;
  if (!record(b) || !Number.isSafeInteger(b.since) || !Number.isSafeInteger(b.maxAge) ||
      b.since <= 0 || b.maxAge <= 0 || !['actor','head','task','source','version','operationId','operation',
        'artifact','owner','approval','cleanupOwner','projectKey','channel','device'].every(k => identifier(b[k])))
    return { ...pending };
  if (scope?.action !== 'verify' || !lines.includes(b?.line) || !Array.isArray(scope.matrix) ||
      !scope.matrix.length || !Array.from(scope.matrix).every(row => record(row) &&
        ['target','targetDevice','targetChannel','client','package','peer','peerPackage'].every(k => identifier(row[k])) &&
        typeof row.enabled === 'boolean' && ['legacy','new'].includes(row.behavior)) ||
      !list(scope.matrix.map(row => JSON.stringify([row.target,row.client,row.peer])), Boolean) || !Array.isArray(receipts) || receipts.length !== scope.matrix.length ||
      !list(Array.from(receipts, r => r?.record_ref))) return { ...pending };
  const now = Date.now();
  const items = Array.from(scope.matrix, row => {
    const found = receipts.filter(r => match(r, row));
    return verify(b, row, found.length === 1 ? found[0] : null, now);
  });
  const status = ['failed','manual','post-release','pending'].find(s => items.some(i => i.status === s)) ?? 'passed';
  const recovered = items.every(i => i.recovered);
  const clean = items.every(i => i.clean);
  return { items, status, recovered, clean, passed: status === 'passed' && recovered && clean };
}

export function specialtyRegistry(readOriginal) {
  return new Map([['v1', { version: 'v1', analyze, assessDelivery(scope, receipts) {
    if (scope?.action === 'original') return assessDelivery(scope, receipts);
    try {
      if (!receipts.every(r => identifier(r?.record_ref) && same(readOriginal(r.record_ref), r)))
        return { ...pending };
      return assessDelivery(scope, receipts);
    } catch {
      return { ...pending };
    }
  } }]]);
}
