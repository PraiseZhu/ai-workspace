import { identifier, list, record } from './schema.mjs';

const fields = ['owners', 'modules', 'interfaces', 'targets', 'checks', 'channels', 'protectedResources'];
const hold = reason => ({ action: 'hold', reason });

// The capability catalog describes support only. Never pass through permissions,
// credentials or destinations from a copied repository card.
export function resolveProject(identity, catalog) {
  if (catalog == null) return { action: 'original', reason: 'unconfigured' };
  if (!record(identity) || !identifier(identity.projectKey) || !Array.isArray(catalog) ||
      !Array.from(catalog).every(c => record(c) && identifier(c.projectKey))) return hold('catalog');
  const candidates = catalog.filter(c => c.projectKey === identity.projectKey);
  if (!candidates.length) return { action: 'original', reason: 'unselected' };
  const matches = candidates.filter(c => c.device === identity.device);
  if (matches.length !== 1) return hold('device');
  const card = matches[0];
  if (card.enabled === false) return { action: 'original', reason: 'disabled' };
  if (card.enabled !== true || card.schemaVersion !== 1 ||
      !fields.every(k => list(card[k])) || !card.checks.length ||
      !card.protectedResources.every(r => r.split('/').every(part => part && part !== '.' && part !== '..')) ||
      !['repo', 'device', 'version', 'boundary', 'recovery'].every(k =>
        identifier(identity[k]) && identity[k] === card[k]) ||
      !identity.path || typeof identity.path !== 'string' || identity.path !== card.path ||
      !card.owners.includes(identity.owner) || !card.targets.includes(identity.target) ||
      !card.modules.includes(identity.module) || !card.channels.includes(identity.channel)) return hold('capabilities');
  return { action: 'allow', projectKey: card.projectKey, version: card.version,
    ...Object.fromEntries(fields.map(k => [k, [...card[k]]])) };
}

// Only accept the two read-only functions from the original entry's versioned registry.
export function selectSpecialty(registry, version) {
  const pair = registry?.get(version);
  if (!identifier(version) || pair?.version !== version ||
      typeof pair.analyze !== 'function' || typeof pair.assessDelivery !== 'function') return null;
  return { analyze: pair.analyze, assessDelivery: pair.assessDelivery };
}
