import { ancestors } from '../../skills/approve-exec/scripts/lib/split-check.mjs';
import { scopesOverlap } from '../../skills/build-accept/scripts/lib/valves.mjs';
import { identifier, list, record } from './schema.mjs';
import { flows, independent, requireValid, selectTeam, validateTeam } from './profiles.mjs';

const dimensions = ['head', 'client', 'service', 'data', 'channel', 'flags', 'environment'];
const validScope = value => identifier(value) && value.split('/').every(p => p && p !== '.' && p !== '..');
const validTarget = row => record(row) && (!('target' in row) || validScope(row.target));
const overlap = (a, b) => a.some(x => b.some(y => scopesOverlap(x, y)));

function verify(paths, receipts) {
  requireValid(Array.isArray(paths) && Array.isArray(receipts) &&
    paths.every(validTarget) && receipts.every(validTarget) &&
    list(paths.map(p => p.id)) && list(receipts.map(r => r.id)));
  return paths.map(path => {
    requireValid(dimensions.every(key => identifier(path[key])) && typeof path.physical === 'boolean');
    const receipt = receipts.find(r => r.id === path.id);
    const missing = dimensions.filter(key => receipt?.[key] !== path[key]);
    if (path.target !== receipt?.target) missing.push('target');
    if (receipt?.passed !== true) missing.push('result');
    if (path.physical && receipt?.physical !== true) missing.push('physical');
    if (!independent(path.author, receipt?.reviewer) ||
        !independent(path.author, receipt?.tester) ||
        ['model', 'harness'].some(k => receipt?.author?.[k] !== path.author?.[k])) missing.push('independence');
    return { id: path.id, missing, status: missing.length ? 'pending' : 'matched' };
  });
}

function prepare(input, capacity, missing) {
  const { id, role, dependsOn, writes, resources, deviceNeeds } = input;
  requireValid(identifier(id) && Object.hasOwn(flows, role) && list(dependsOn) &&
    list(writes, validScope) && list(resources, validScope) && list(deviceNeeds) &&
    validTarget(input) && ['requested', 'confirmedDefault'].every(k => !(k in input) || identifier(input[k])));
  requireValid(Object.keys(input).every(k => ['id', 'role', 'dependsOn', 'writes', 'resources',
    'deviceNeeds', 'requested', 'confirmedDefault', 'target'].includes(k)));
  const [team, source] = selectTeam(input, capacity.teams);
  if (!team) missing.push(id + ':' + source);
  const exclusive = [...resources];
  if (input.target) exclusive.push(input.target);
  if (role === 'release' && !input.target) missing.push(id + ':target');
  const busy = overlap(exclusive, capacity.busy) || overlap(writes, capacity.busy);
  return {
    id, role, dependsOn: [...dependsOn], writes, resources: [...new Set(exclusive)], deviceNeeds,
    team: team?.id ?? null, source, busy, doneWhen: flows[role], recheck: busy,
  };
}

// Sort hard dependencies first, then only add edges pointing backwards in this order.
function schedule(stages) {
  const graph = stages.map(s => ({ ref: s.id, hard: s.dependsOn, after: [] }));
  const deps = ancestors(graph, true);
  if (stages.some(s => deps.get(s.id).has(s.id))) return null;
  const ordered = stages.sort((a, b) => deps.get(a.id).size - deps.get(b.id).size);
  for (const [index, next] of ordered.entries()) {
    for (const prev of ordered.slice(0, index)) {
      if (prev.team === next.team ||
          overlap([...prev.writes, ...prev.resources], [...next.writes, ...next.resources])) {
        if (!next.dependsOn.includes(prev.id)) next.dependsOn.push(prev.id);
        next.recheck = true;
      }
    }
    next.ready = !next.busy && !next.dependsOn.length;
  }
  return ordered;
}

export function compose(assessment, profile, capacity) {
  const a = assessment;
  requireValid(a?.ok === true && record(profile) && record(capacity) &&
    typeof profile.enabled === 'boolean' && list(a.deliveries) && list(a.restrictions) &&
    Array.isArray(a.plans) && (a.owner === null || identifier(a.owner)));
  const result = {
    decision: 'hold', reasons: [], owner: a.owner, stages: [], missing: [], checks: [],
    releaseTargets: [], responsibilities: { receive: 'original-entry', closeout: a.owner ?? 'original-entry' },
  };
  const finish = (decision, ...reasons) => ({ ...result, decision, reasons });
  requireValid(Object.keys(profile).every(k => ['enabled', 'stages', 'paths'].includes(k)) &&
    Object.keys(capacity).every(k => ['teams', 'busy', 'receipts'].includes(k)));
  if (a.receipt !== 'unsent') return finish('hold', a.receipt === 'unknown' ? 'reconcile' : 'preserve');
  if (['consult', 'record'].includes(a.action) && !a.needsAsk &&
      a.restrictions.every(r => ['read-only', 'hold', 'no-release'].includes(r))) return finish('original', a.action);
  if (!['execute', 'verify', 'release', 'write', 'resume'].includes(a.action) || a.decision === 'stop' || a.needsAsk !== false || !a.operationKey ||
      !a.deliveries.length || a.plans.length !== a.deliveries.length ||
      !a.deliveries.every(d => a.plans.some(p => p.output === d && list(p.reasons) && !p.reasons.length)) ||
      a.restrictions.some(r => !(r === 'read-only' && a.deliveries.every(d => d === 'qa')) &&
        !(r === 'no-release' && !a.deliveries.includes('release')))) return finish('hold', 'intake');
  if (a.owner) return a.decision === 'reuse' ? finish('reuse', 'existing-owner') : finish('hold', 'owner');
  if (a.decision !== 'candidate') return finish('hold', 'ownership');
  if (!profile.enabled || a.deliveries.every(d => d === 'writing')) return finish('original', 'original-entry');

  const { stages, paths = [] } = profile;
  const { teams, busy = [], receipts = [] } = capacity;
  requireValid(Array.isArray(stages) && Array.isArray(teams) && list(busy, validScope) &&
    list(stages.map(s => s.id.toLowerCase())) && list(teams.map(t => t.id)));
  teams.forEach(validateTeam);
  if (!stages.every(s => a.deliveries.includes(s.role)) ||
      !a.deliveries.every(d => stages.some(s => s.role === d))) return finish('hold', 'scope');
  if (stages.some(s => s.role === 'qa' && s.writes?.length)) return finish('hold', 'read-only');
  const work = stages.map(s => prepare(s, { teams, busy }, result.missing));
  if (work.some(s => s.dependsOn.some(d => !work.some(w => w.id === d)))) return finish('hold', 'dependency');
  if (result.missing.length) return finish('hold', 'capacity');
  const ordered = schedule(work);
  if (!ordered) return finish('hold', 'cycle');
  result.checks = verify(paths, receipts);
  result.releaseTargets = [...new Set(stages.filter(s => s.role === 'release').map(s => s.target))];
  result.stages = ordered;
  for (const stage of ordered) {
    if (stage.busy) result.missing.push(stage.id + ':refresh');
    if (stage.role === 'release' && !paths.some(p => p.target === stages.find(s => s.id === stage.id).target)) result.missing.push(stage.id + ':evidence');
  }
  result.missing.push(...result.checks.filter(c => c.missing.length).map(c => c.id));
  if (result.missing.length) {
    for (const s of ordered) if (s.role === 'release') s.ready = false;
    return finish('hold', 'recheck');
  }
  return finish('suggest', 'authorized-deliveries');
}
