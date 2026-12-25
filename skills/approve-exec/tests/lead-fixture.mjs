import { after } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const spec = JSON.parse(readFileSync(new URL('../../../sync/model-groups.routes.json', import.meta.url)));
const scratch = fileURLToPath(new URL('../_tmp/', import.meta.url));
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(join(scratch, 'lead-sources-'));
const previous = process.env.AI_WORKSPACE_LOCAL_VALUES;
const sources = Object.entries(spec.cindyDevices).map(([name, value], index) =>
  [name, value.slice('<device-id:'.length, -1), (index + 1).toString(16).padStart(64, '0')]);
export const bindings = Object.fromEntries(sources.map(([, key, id]) => [key, id]));
process.env.AI_WORKSPACE_LOCAL_VALUES = join(dir, 'fixture.json');
writeFileSync(process.env.AI_WORKSPACE_LOCAL_VALUES, JSON.stringify({ device_ids: bindings }));
after(() => {
  if (previous === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
  else process.env.AI_WORKSPACE_LOCAL_VALUES = previous;
  rmSync(dir, { recursive: true, force: true });
});

export function source(harness, group = 'praise-decide') {
  const route = spec.routes.find(r => r.id === (harness === 'codex' ? 'praise-write-logic' : group));
  const candidate = route.candidates.find(c => c.agentKind === harness);
  return { source_kind: 'device', provider_device_id: sources.find(([name]) => name === candidate.at)[2] };
}
