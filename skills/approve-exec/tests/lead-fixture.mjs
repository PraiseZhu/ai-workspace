import assert from 'node:assert/strict';
import { after } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const spec = JSON.parse(readFileSync(new URL('../../../sync/model-groups.routes.json', import.meta.url)));
const scratch = fileURLToPath(new URL('../_tmp/', import.meta.url));
const sources = Object.entries(spec.cindyDevices).map(([name, value], index) =>
  [name, value.slice('<device-id:'.length, -1), (index + 1).toString(16).padStart(64, '0')]);
export const bindings = Object.fromEntries(sources.map(([, key, id]) => [key, id]));

// 只写本次测试新建的合成配置，子进程继承同一文件。
export function installBindings(t = { after }, session_ids = {}) {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'lead-sources-'));
  const previous = process.env.AI_WORKSPACE_LOCAL_VALUES;
  const file = join(dir, 'values.json');
  writeFileSync(file, JSON.stringify({ device_ids: bindings, session_ids }));
  process.env.AI_WORKSPACE_LOCAL_VALUES = file;
  t.after(() => {
    if (previous === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return file;
}

export function useIndependentRecipient(t) {
  const recipient = 'c'.repeat(64) + '::independent';
  installBindings(t, { independent_lead: recipient, build: 'coordinator' });
  return recipient;
}

export function source(harness, group = 'praise-decide') {
  const route = spec.routes.find(r => r.id === (harness === 'codex' ? 'praise-write-logic' : group));
  const candidate = route.candidates.find(c => c.agentKind === harness);
  return { source_kind: 'device', provider_device_id: sources.find(([name]) => name === candidate.at)[2] };
}

export function startReceiptArgs(direct = false) {
  const session_id = direct ? 'independent' : 'coordinator';
  const group = direct ? 'praise-decide' : 'praise-build';
  const current_route = {
    ...source('cc', group), model_group: { id: group }, harness: 'cc', model: 'claude-opus-5-5',
    provider_id: 'anthropic', effort: direct ? 'high' : 'xhigh',
  };
  return ['--build-session', session_id, '--build-digest', JSON.stringify({ ok: true, session_id, current_route })];
}

export function assertReceiptHelp(stderr) {
  for (const field of ['--build-session', '--build-digest', '--lead', '--lead-digest', '--author-digest', '--kind',
    '--logic-failure', 'get_task_digest', 'ok', 'session_id', 'current_route', 'harness', 'model', 'provider_id',
    'provider_device_id', 'effort', 'source_kind', 'model_group']) assert.ok(stderr.includes(field), field);
}
