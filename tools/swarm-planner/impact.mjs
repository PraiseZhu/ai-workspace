import { identifier, list, record } from './schema.mjs';
import { resolveProject } from './project.mjs';

const path = p => identifier(p) && p.split('/').every(s => s && s !== '.' && s !== '..');
const rows = a => Array.isArray(a) && a.length > 0 && Array.from(a).every(record);
const hold = () => ({ action: 'hold', writes: [], checks: [], releases: [], releaseCandidates: [] });
export const lines = ['order', 'visual', 'research', 'migration', 'schedule', 'channel', 'experience', 'handoff'];

// The original reader supplies a trusted comparison and target inventory. A
// profile only bounds writes. Release candidates never become dispatch rights.
export function analyze(diff, profile) {
  if (profile?.enabled === false || diff?.enabled === false) return { action: 'original' };
  if (!record(diff) || profile?.enabled !== true) return hold();
  const { identity, catalog, inventory, changes, expected, step } = diff;
  const project = resolveProject(identity, catalog);
  if (project.action !== 'allow') return project;
  if (!rows(profile.stages) || !identifier(step) || !rows(inventory) || !record(expected) ||
      !lines.includes(expected.line) || typeof expected.head !== 'string' || !/^[a-f0-9]{40}$/.test(expected.head) ||
      !['task','actor','operationId','operation','source','version','artifact','approval','cleanupOwner']
        .every(k => identifier(expected[k])) || !expected.task.startsWith(identity.repo + '#') || !/^\d+$/.test(expected.task.split('#')[1]) ||
      !Number.isSafeInteger(expected.since) || expected.since <= 0 ||
      !Number.isSafeInteger(expected.maxAge) || expected.maxAge <= 0) return hold();
  const stages = profile.stages.filter(s => s.id === step);
  if (stages.length !== 1 || !list(stages[0].writes, path) ||
      !list(inventory.map(t => t.id)) || !project.targets.every(id => inventory.some(t => t.id === id)) ||
      !inventory.every(t => project.targets.includes(t.id) && list(t.paths, path) && t.paths.length &&
        list(t.dependsOn, id => project.targets.includes(id)) && list(t.checks, c => project.checks.includes(c)) &&
        t.checks.length && identifier(t.product) && rows(t.clients) && rows(t.services) &&
        [t.clients,t.services].every(group => list(group.map(v => v.version)) &&
          group.every(v => identifier(v.package) && typeof v.supported === 'boolean')) &&
        typeof t.enabled === 'boolean' && identifier(t.device) && project.channels.includes(t.channel))) return hold();

  const affected = new Set(), products = new Set(), writes = new Set();
  let incomplete = diff.compared !== true || !rows(changes);
  let broad = incomplete;
  if (!broad) for (const change of changes) {
    if (!['A','M','D','R'].includes(change.kind) || !path(change.path) ||
        (change.kind === 'R' && !path(change.from))) return hold();
    if (['R','D'].includes(change.kind)) broad = true;
    for (const file of change.kind === 'R' ? [change.from, change.path] : [change.path]) {
      const owners = inventory.filter(t => t.paths.some(p => file === p || file.startsWith(p + '/')));
      if (!owners.length) incomplete = true;
      if (owners.length !== 1) broad = true;
      for (const t of owners) {
        affected.add(t.id);
        products.add(t.product);
      }
      if (owners.length && stages[0].writes.includes(file) &&
          !project.protectedResources.some(p => p === file || file.startsWith(p + '/') || p.startsWith(file + '/')))
        writes.add(file);
    }
  }
  if (broad) for (const t of inventory) affected.add(t.id);
  for (const id of affected) for (const t of inventory)
    if (t.dependsOn.includes(id)) affected.add(t.id);
  const targets = inventory.filter(t => affected.has(t.id));
  const matrix = targets.flatMap(t => t.clients.flatMap(c => t.services.map(s => ({
    target: t.id, targetDevice: t.device, targetChannel: t.channel, enabled: t.enabled,
    client: c.version, package: c.package, peer: s.version, peerPackage: s.package,
    behavior: t.enabled && c.supported && s.supported ? 'new' : 'legacy',
  }))));
  const checks = broad ? project.checks : [...new Set(targets.flatMap(t => t.checks))];
  return { action: incomplete ? 'hold' : 'verify',
    writes: incomplete ? [] : [...writes], affected: [...affected], checks, releases: [], releaseCandidates: incomplete ? [] : [...products], matrix,
    binding: { ...Object.fromEntries(['task','actor','operationId','operation','source','version','artifact',
      'approval','cleanupOwner','head','line','since','maxAge'].map(k => [k,expected[k]])),
      projectKey: project.projectKey, owner: identity.owner, channel: identity.channel, device: identity.device } };
}
