import { isDeepStrictEqual as same } from 'node:util';
import { assess } from './intake.mjs';
import { compose } from './compose.mjs';
import { makeRequest } from './session.mjs';
import { assessCloseout } from './closeout.mjs';
import { resolveProject, selectSpecialty } from './project.mjs';
import { identifier, list } from './schema.mjs';

const hold = reason => ({ action: 'hold', reason });
const cases = (letter, count) => Array.from({ length: count }, (_, i) => letter + String(i + 1).padStart(2, '0'));
const baseline = [...cases('B', 14), ...cases('L', 16), ...cases('R', 4)];
function verified(evidence, version) {
  return evidence?.version === version && identifier(evidence.source) && list(evidence.passed) &&
    baseline.every(id => evidence.passed.includes(id));
}

const phases = ['board', 'brief', 'session-request', 'claim'];

// decision is the original entry's approved snapshot. liveFacts is read again
// for each phase, never supplied by an issue, a CLI preview or a repo card.
export function preflight(decision, liveFacts) {
  try {
    return check(decision, liveFacts);
  } catch {
    return hold('invalid-facts');
  }
}

function check(d, f) {
  const { root, item, phase, request, session, title } = f.context;
  const { identity, binding, stage, record: prior } = f;
  if (!phases.includes(phase) || !identifier(root) || !identifier(item) ||
      d.root !== root || d.item !== item || d.root !== prior.root ||
      !identifier(d.operationId) || d.operationId !== prior.operationId ||
      prior.current !== true || typeof d.operationKey !== 'string' ||
      d.operationKey !== prior.operationKey || prior.result === 'unknown') return hold('reconcile');
  const a = assess(f.input, f.snapshots);
  if (!a.ok || !a.operationKey || a.operationKey !== d.operationKey ||
      a.receipt !== 'unsent' || a.decision === 'stop' || a.restrictions.includes('revoked'))
    return hold('intake');
  const key = JSON.parse(a.operationKey);
  if (identity.projectKey !== key[0] || identity.target !== key[1] ||
      identity.repo !== item.split('#')[0] || stage.repo !== identity.repo ||
      stage.device !== identity.device || stage.projectPath !== identity.path ||
      stage.projectKey !== identity.projectKey || stage.operationKey !== a.operationKey ||
      !same(d.stage, stage) || !same(d.identity, identity)) return hold('binding');

  const operationId = prior.operationId;
  if (stage.role !== (root === item ? (stage.count === 1 ? 'direct' : 'lead') : 'child') ||
      prior.item !== item || prior.operationKey !== stage.operationKey) return hold('lineage');
  if (prior.owner !== null || a.owner) {
    const saved = makeRequest(stage, { ...binding, assessment: a });
    if ((prior.writer !== null && prior.writer !== a.owner) || prior.owner !== a.owner || saved.action !== 'reuse') return hold('ownership');
    return { action: 'reuse', reason: 'existing-owner', operationId, owner: saved.session };
  }
  if (prior.writer !== null || prior.result !== 'free' || binding.claimFree !== true || binding.owner !== null ||
      prior.parent !== root || prior.depth !== (root === item ? 0 : 1) ||
      prior.repairOwner !== null || prior.attempt !== binding.attempt || !identifier(prior.attempt))
    return hold('ownership');
  if (prior.transfer !== null) {
    const t = prior.transfer;
    if (t.preserved !== true || t.released !== true || t.fenced !== true ||
        t.version !== key[2] || t.to !== identity.device) return hold('preserve');
  }
  if (binding.existingLead != null && root === item) return hold('existing-lead');
  const project = resolveProject(identity, f.catalog);
  if (project.action === 'hold') return project;
  if (f.profile.enabled !== false && project.action === 'original' && project.reason !== 'disabled')
    return hold('missing-capability');
  if (project.action === 'original' || f.profile.enabled === false) {
    if (phase === 'claim' || prior.started !== false || binding.observation !== null ||
        binding.createdId != null || binding.archive != null || prior.transfer !== null)
      return hold('reconcile');
    return { action: 'original', reason: 'fallback', operationId };
  }
  if (phase !== 'board' && stage.role !== 'child') return hold('entry');
  if (f.authorized !== true || !verified(f.isolatedEvidence, d.policyVersion) ||
      !identifier(d.policyVersion) || d.policyVersion !== f.policyVersion ||
      !same(d.teamSnapshot, f.capacity.teams.find(t => t.id === d.team)) ||
      !same(d.scope, f.scope) || !same(d.profile, f.profile) ||
      !identifier(f.actor) || f.actor !== d.actor ||
      !same(binding.approved, stage) || d.attempt !== prior.attempt) return hold('approval');
  const { writes, checks, releases } = f.scope;
  if (![writes, checks, releases].every(v => list(v)) ||
      !project.checks.every(c => checks.includes(c)) || !checks.every(c => project.checks.includes(c)) ||
      releases.length || !['engineering', 'qa'].includes(stage.output)) return hold('scope');
  const plan = compose(a, f.profile, f.capacity);
  const step = plan.stages.find(s => s.id === d.step);
  if (plan.decision !== 'suggest' || !step?.ready || step.team !== d.team ||
      step.role !== stage.output || !same(step.writes, writes) ||
      !project.protectedResources.every(r => !writes.some(w => w === r || w.startsWith(r + '/') || r.startsWith(w + '/'))))
    return hold('replan');
  if (f.specialty != null) {
    const pair = selectSpecialty(f.registry, d.specialty);
    if (!pair || f.specialty !== d.specialty) return hold('specialty');
    const scope = pair.analyze(f.diff, f.profile);
    if (!same(scope, d.scope) || pair.assessDelivery(scope, f.receipts)?.passed !== true) return hold('evidence');
  } else if (d.specialty != null) return hold('specialty');
  // Session metadata is single-line. Compare the approved multiline brief verbatim
  // and encode both copies losslessly only for the existing request validator.
  if (typeof stage.message !== 'string' || !stage.message.trim() ||
      (request && request.message !== stage.message)) return hold('message');
  const message = JSON.stringify(stage.message);
  const result = makeRequest({ ...stage, message }, { ...binding, assessment: a,
    approved: { ...binding.approved, message } });
  if (phase === 'claim') {
    if (!same(d.authorRoute, f.context.route) || !f.context.route ||
        binding.observation?.session_id !== session) return hold('route');
    if (result.action !== 'claim-ready' || result.session !== session || binding.observation.title !== title ||
        binding.observation.project_path !== f.context.actualProject ||
        f.context.expectedProject !== identity.path || prior.started !== true) return hold('receipt');
  } else if (result.action !== 'preview' || prior.started !== false ||
      (phase !== 'board' && !same(result.request, { ...request, message }))) return hold('request');
  return { action: 'allow', reason: 'original-gates', operationId, actor: f.actor,
    version: key[2], scope: structuredClone(f.scope) };
}

// The original registry owns serialization. No second reservation or send path.
// null means out of scope. An unavailable reader must never look like opt-out.
export function reviewPilot(read, context) {
  try {
    const fresh = read(structuredClone(context));
    if (fresh === null) return { action: 'original', reason: 'unselected' };
    return preflight(fresh.decision, { ...fresh.liveFacts, context });
  } catch {
    return hold('unavailable');
  }
}

export function reconcileDelivery(expected, receipt, inventory) {
  const states = ['produced', 'delivered', 'confirmed', 'read'];
  const matched = ['operationId', 'recipient', 'channel', 'version'].every(k =>
    identifier(expected?.[k]) && expected[k] === receipt?.[k]);
  const delivery = matched && states.includes(receipt.state) ? receipt.state : 'unknown';
  const closeout = inventory && identifier(expected?.operationId) &&
    inventory.created?.run === expected.operationId && inventory.observed?.run === expected.operationId
    ? assessCloseout(inventory.created, inventory.observed, inventory.protectedRefs) : null;
  return { delivery, closeout, complete: states.indexOf(delivery) >= 2 && closeout?.complete === true };
}
