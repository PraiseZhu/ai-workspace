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
const expansion = [...cases('B', 25).slice(14), ...cases('R', 7).slice(4)];
function verified(evidence, version, rollout) {
  return evidence?.version === version && identifier(evidence.source) && list(evidence.passed) &&
    baseline.every(id => evidence.passed.includes(id)) &&
    (rollout === 'pilot' || (rollout === 'expand' && expansion.every(id => evidence.passed.includes(id))));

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
  const { root, item, phase } = f.context;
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

  // A pilot request cannot gain release scope by falling back to the original entry.
  const { releases } = f.scope;
  if (!list(releases) || releases.length || !same(releases, d.scope.releases)) return hold('scope');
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
  const project = f.profile?.enabled === false ? { action: 'original' } : resolveProject(identity, f.catalog);
  if (project.action === 'hold') return project;
  if (project.action === 'original') {
    // A legacy attempt can complete its original claim after opt-out. An
    // already-started pilot can only reconcile its own matching receipt.
    if (prior.transfer !== null || binding.archive != null) return hold('reconcile');
    if (prior.started === false && binding.observation === null && binding.createdId == null)
      return { action: 'original', reason: 'fallback', operationId };
    if (phase !== 'claim' || prior.started !== true || !same(binding.approved, stage) ||
        d.attempt !== prior.attempt || f.authorized !== true || !same(d.scope, f.scope) ||
        !identifier(d.policyVersion) || d.policyVersion !== f.policyVersion ||
        !identifier(f.actor) || f.actor !== d.actor) return hold('reconcile');
    // No new capacity or project capability is consumed to record an already
    // created session. Still require the same author, scope and exact receipt.
    return verifyRequest(f, d, a, key[2]);
  }
  if (f.authorized !== true || f.rollout !== d.rollout ||
      !verified(f.isolatedEvidence, d.policyVersion, d.rollout) ||
      !identifier(d.policyVersion) || d.policyVersion !== f.policyVersion ||
      !same(d.teamSnapshot, f.capacity.teams.find(t => t.id === d.team)) ||
      !same(d.scope, f.scope) || !same(d.profile, f.profile) ||
      !identifier(f.actor) || f.actor !== d.actor ||
      !same(binding.approved, stage) || d.attempt !== prior.attempt) return hold('approval');
  const { writes, checks } = f.scope;
  if (![writes, checks].every(v => list(v)) ||
      !project.checks.every(c => checks.includes(c)) || !checks.every(c => project.checks.includes(c)) ||
      !['engineering', 'qa'].includes(stage.output)) return hold('scope');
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
    if (!same(scope, d.scope) || !Array.isArray(f.receipts) || !f.receipts.length ||
        !Array.from(f.receipts).every(r => r?.physical === true && r.simulated === false &&
          r.channel === identity.channel && r.version === key[2] && r.device === identity.device &&
          r.operationId === operationId && identifier(r.source)) ||
        pair.assessDelivery(scope, f.receipts)?.passed !== true) return hold('evidence');
  } else if (d.specialty != null) return hold('specialty');
  return verifyRequest(f, d, a, key[2]);
}

function verifyRequest(f, d, a, version) {
  const { phase, request, session, title } = f.context;
  const { stage, binding, identity, record: prior } = f;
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
  } else {
    if (result.action !== 'preview' || prior.started !== false) return hold('request');
    if (phase !== 'board') {
      // makeRequest checks the project. The original builder also supports a
      // distinct repository directory and explicit worktree/base options.
      const expected = { ...result.request, working_dir: stage.workingDir ?? identity.path,
        use_worktree: stage.useWorktree ?? result.request.use_worktree };
      if (stage.baseRef != null) expected.base_ref = stage.baseRef;
      if (!same(expected, { ...request, message })) return hold('request');
    }
  }
  return { action: 'allow', reason: 'original-gates', operationId: prior.operationId, actor: f.actor,
    version, scope: structuredClone(f.scope) };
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


// An authorized launcher may register its existing synchronous reader with
// Node --import before starting either CLI. No loader paths or grants from
// issues, repository files, request JSON or environment variables.
let entryReader;
export function registerPilotReader(read) {
  if (entryReader || typeof read !== 'function') throw new TypeError('invalid-reader');
  entryReader = read;
}

export function cliReader() {
  return context => {
    if (!entryReader) throw new Error('missing-reader');
    return entryReader(context);
  };
}
