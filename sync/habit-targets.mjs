// @ts-check
import { FLEET_DEVICES } from './sync-fleet.mjs';
import { hostname } from 'node:os';

import { readFileSync } from 'node:fs';
import { detectDeviceName } from './apply-model-groups.mjs';

const spec = JSON.parse(readFileSync(new URL('./model-groups.routes.json', import.meta.url), 'utf8'));
function registered(host, platform) {
  if (!host || !['darwin', 'win32'].includes(platform)) return undefined;
  const id = detectDeviceName(spec, { host, env: {} });
  return FLEET_DEVICES.find(d => d.id === id && d.os === platform)?.id;
}

/** @param {{ id?: string, host?: string, platform?: string, optIn?: string }} [target] */
export function enabled({ id, host, platform, optIn } = {}) {
  return optIn === '1' && typeof id === 'string' && registered(host, platform) === id;
}

// Match the machine executing the tool, never the remote model or a CLI override.
// A configured identity can veto a match but cannot make a different host eligible.
export function identify(name, platform, env) {
  const host = name?.toLowerCase().replace(/\.local$/, '');
  const known = registered(host, platform);
  const id = env.FLEET_SELF_ID?.toLowerCase() ?? known;
  return { id, host, platform, optIn: env.HABIT_OPT_IN ?? (known ? '1' : '0') };
}

export function localTarget() {
  return identify(hostname(), process.platform, process.env);
}

export const entries = {
  claude: 'CLAUDE.md', codex: 'AGENTS.md', pi: 'AGENTS.md', antigravity: 'AGENTS.md',
};

// Only supplied, approved receipts. Never probe a remote machine.
export function delta(receipts, version) {
  if (!version) throw Error('missing revision');
  const unexpected = receipts.filter(r => !FLEET_DEVICES.some(d => d.id === r.id) &&
    (r.optIn === '1' || r.loaded || r.behavior))
    .map(({ id, engine }) => ({ id, engine, status: 'unexpected-activation' }));
  const pending = FLEET_DEVICES.flatMap(({ id, os, selfcheckSkip }) => Object.keys(entries).map(engine => {
    const rows = receipts.filter(r => r.id === id && r.engine === engine);
    const [r] = rows;
    const status = !rows.length && selfcheckSkip?.[engine] ? 'unsupported' : rows.length > 1 ? 'conflict' : r?.online !== true ? 'offline'
      : !enabled(r) || r.platform !== os ? 'disabled'
      : r.distributed !== version ? 'distribute'
      : r.loaded !== version ? 'reload' : r.behavior !== version ? 'probe' : 'current';
    return { id, engine, status };
  })).filter(r => !['current', 'unsupported'].includes(r.status));
  return [...pending, ...unexpected];
}
