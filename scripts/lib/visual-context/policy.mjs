import * as core from '../../../skills/approve-exec/scripts/lib/knowledge-core.mjs';
import { id } from './events.mjs';

export function authorized(h, api = core) {
  return h?.role === 'coordinator' && id(h.scope) && h.intent === 'execute' &&
    id(h.task) && id(h.family) && h.revision != null && h.allowed === true && h.online === true && h.expires > Date.now() &&
    h.view?.audience === h.scope && api.checkView(h.view,h.current) === true;
}

export function enabled(h) {
  return ['shadow','suggest'].includes(h.mode) && h.privateScope === h.scope &&
    h.migrationVerified === true && h.library !== h.local && h.atomic === true;
}

export function matches(e,h) {
  return e.scope_ref === h.scope && e.task_ref === h.task && e.artifact_family === h.family &&
    e.revision === String(h.revision);
}

export function suspended(events) {
  const removed = new Set(events.flatMap(e=>e.supersedes));
  const blocked = new Set();
  for (const e of events) {
    if (removed.has(e.event_id) || ['denied','counterexample','fail','revoked','withdrawn'].includes(e.outcome)
        || e.phase === 'cancelled') blocked.add(e.method);
  }
  return { removed, blocked };
}
