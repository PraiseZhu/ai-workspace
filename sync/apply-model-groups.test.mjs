import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyModelGroups,
  applyToFile,
  detectDeviceName,
  findModelGroupsFiles,
  loadRoutesSpec,
  mergeModelGroups,
  renderModelGroupsText,
  selectAutoStrategyForDevice,
  selectRoutesForDevice,
  validateRoutesSpec,
} from './apply-model-groups.mjs';
import { applyHarnessLive } from './apply-harness-live.mjs';
import {
  MODEL_GROUPS_ONLY_DEVICES,
  buildModelGroupsReadScript,
  buildModelGroupsWriteScript,
  parseModelGroupsReadOutput,
  syncModelGroupsOnlyDeviceAsync,
} from './sync-fleet.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_OWNER_ID = '0000000000000000000a';
const DEV = {
  GoogleCloud: 'a'.repeat(64),
  'Praise Linux': 'b'.repeat(64),
  PC: 'c'.repeat(64),
  'M4 PRO': 'd'.repeat(64),
};
const FAKE_LOCAL_VALUES = {
  owner_ids: { cindy: FAKE_OWNER_ID },
  device_ids: {
    'google-cloud': DEV.GoogleCloud,
    'bwh-la': DEV['Praise Linux'],
    'praise-playstation': DEV.PC,
    'm4-pro': DEV['M4 PRO'],
  },
};
const FIXTURE_LV_DIR = mkdtempSync(join(tmpdir(), 'model-groups-lv-'));
const FIXTURE_LV_PATH = join(FIXTURE_LV_DIR, 'local-values.json');
writeFileSync(FIXTURE_LV_PATH, `${JSON.stringify(FAKE_LOCAL_VALUES, null, 2)}\n`);
const PREV_LOCAL_VALUES_ENV = process.env.AI_WORKSPACE_LOCAL_VALUES;
process.env.AI_WORKSPACE_LOCAL_VALUES = FIXTURE_LV_PATH;
after(() => {
  if (PREV_LOCAL_VALUES_ENV === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
  else process.env.AI_WORKSPACE_LOCAL_VALUES = PREV_LOCAL_VALUES_ENV;
  rmSync(FIXTURE_LV_DIR, { recursive: true, force: true });
});

function writeHomeLocalValues(home, values = FAKE_LOCAL_VALUES) {
  const lvDir = join(home, '.config', 'ai-workspace');
  mkdirSync(lvDir, { recursive: true });
  writeFileSync(join(lvDir, 'local-values.json'), `${JSON.stringify(values, null, 2)}\n`);
}

const SPEC = loadRoutesSpec(REPO_ROOT);
const PREFIX = SPEC.routeIdPrefix;
const ANTIGRAVITY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
const ALL_IDS = [
  'praise-decide',
  'praise-write-ui',
  'praise-write-logic',
  'praise-small-ui',
  'praise-small-logic',
  'praise-im',
  'praise-review',
  'praise-review-deep',
  'praise-e2e',
  'praise-handtest',
];

// The user's own route on M3 MAX / M4 PRO, copied as it is stored by Cindy.
const LEAD_AGENT = {
  id: 'ef528ee5-9f70-498c-82a4-b1af2dcb6bc1',
  name: 'Lead Agent',
  strategy: 'cheapest',
  candidates: [
    { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV['Praise Linux'] },
    { agentKind: 'cc', providerId: 'xd', model: 'anthropic/claude-opus-5-5' },
  ],
  effort: 'high',
};
const OLD_REVIEW = {
  id: 'praise-review',
  name: '旧审查',
  strategy: 'expiring',
  candidates: [{ agentKind: 'codex', providerId: 'xd', model: 'openai/gpt-6.2-sol' }],
};

function tmp(t) {
  const root = mkdtempSync(join(tmpdir(), 'model-groups-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('definition: 10 routes, valid against Cindy limits, every device known', () => {
  assert.equal(validateRoutesSpec(SPEC), true);
  assert.deepEqual(
    SPEC.routes.map((r) => r.id),
    ALL_IDS,
  );
  assert.deepEqual(Object.keys(SPEC.devices).sort(), [
    'bwh-la',
    'cindy-cloud',
    'm1-max',
    'm2-air',
    'm3max',
    'm4-pro',
    'praise-cloud',
    'praise-playstation',
  ]);
  assert.deepEqual(SPEC.cindyDevices, DEV);
});

test('definition rejects a source on an unknown device and a non-praise id', () => {
  const badAt = structuredClone(SPEC);
  badAt.routes[0].candidates[0].at = 'Nowhere';
  assert.throws(() => validateRoutesSpec(badAt), /at 不在 cindyDevices 里：Nowhere/);
  const badId = structuredClone(SPEC);
  badId.routes[0].id = 'write-ui';
  assert.throws(() => validateRoutesSpec(badId), /必须以 praise- 开头/);
});

test('routes on M3 MAX: remote sources carry the device id, local ones none; per-source effort kept', () => {
  const routes = selectRoutesForDevice(SPEC, 'm3max');
  assert.deepEqual(
    routes.map((r) => r.id),
    ALL_IDS,
  );
  const byId = Object.fromEntries(routes.map((r) => [r.id, r]));
  assert.deepEqual(byId['praise-write-ui'], {
    id: 'praise-write-ui',
    name: 'Build UI',
    strategy: 'order',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV.GoogleCloud },
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV['Praise Linux'] },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'claude-opus-5-5', agentDeviceId: DEV.PC },
    ],
    effort: 'high',
  });
  // PraiseZhu/ai-workspace#85 SC2: the user's 2026-12-05 edit on M4 PRO — Tweak UI is Build UI without Neon
  assert.deepEqual(byId['praise-small-ui'].candidates, byId['praise-write-ui'].candidates);
  assert.equal(byId['praise-small-ui'].effort, 'medium');
  assert.deepEqual(
    byId['praise-write-logic'].candidates.map((c) => [c.providerId, c.model, c.agentDeviceId]),
    [
      ['art-cindy', 'gpt-6.3-astra', DEV['M4 PRO']],
      [ANTIGRAVITY, 'gemini-4-neon', DEV.PC],
    ],
  );
  for (const id of ['praise-write-ui', 'praise-write-logic', 'praise-small-ui', 'praise-small-logic']) {
    assert.ok(byId[id].candidates.every((c) => c.providerId !== 'xd'), `${id} 不应含 Cindy AI 来源`);
  }
  // 2026-12-05 user rule: Cindy AI (xd) serves Chinese models only — no Claude, GPT, Gemini or Grok through it
  const DOMESTIC = /^(deepseek|qwen|xiaomi|z-ai|moonshotai|minimax|baidu|bytedance|tencent|stepfun)\//;
  // Only exception: on 2026-12-12 the user put Meta's Muse Ember into E2E on M3 MAX and M4 PRO and chose to keep it
  // (PraiseZhu/ai-workspace#195). Any other overseas model through Cindy AI still fails here.
  const USER_SET_XD_EXCEPTIONS = new Set(['praise-e2e meta/muse-ember-1.1']);
  for (const route of Object.values(byId)) {
    for (const c of route.candidates ?? []) {
      if (c.providerId !== 'xd' || USER_SET_XD_EXCEPTIONS.has(`${route.id} ${c.model}`)) continue;
      assert.match(c.model, DOMESTIC, `${route.id} 的 Cindy AI 来源 ${c.model} 不是国模`);
    }
  }
  assert.deepEqual(byId['praise-small-logic'].candidates, byId['praise-write-logic'].candidates);
  assert.equal(byId['praise-small-logic'].effort, 'medium');
  // PraiseZhu/ai-workspace#238 SC1: work handed over from WeChat / Feishu runs on Gemini 4 Neon only —
  // no fallback source, so a missing Neon fails loudly instead of silently moving to GPT-6.3 Astra
  assert.deepEqual(byId['praise-im'], {
    id: 'praise-im',
    name: 'IM Neon',
    strategy: 'order',
    candidates: [{ agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC }],
    effort: 'medium',
  });
  const imSpec = SPEC.routes.find((r) => r.id === 'praise-im');
  assert.ok(imSpec, 'sync/model-groups.routes.json 缺 praise-im');
  assert.ok(!JSON.stringify(imSpec).includes('gpt-6.3-astra'), 'praise-im 不应含 gpt-6.3-astra');
  // PraiseZhu/ai-workspace#85 SC1: lead route — the user's own Opus 5.5 and Gemini 4 Neon, highest effort each source allows
  assert.deepEqual(byId['praise-decide'], {
    id: 'praise-decide',
    name: 'Decide',
    strategy: 'order',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV.GoogleCloud, effort: 'xhigh' },
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV['Praise Linux'], effort: 'xhigh' },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC, effort: 'xhigh' },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'claude-opus-5-5', agentDeviceId: DEV.PC, effort: 'xhigh' },
    ],
    effort: 'xhigh',
  });
  assert.deepEqual(byId['praise-review'].candidates[0], {
    agentKind: 'acp',
    providerId: ANTIGRAVITY,
    model: 'gemini-4-neon',
    agentDeviceId: DEV.PC,
  });
  assert.deepEqual(byId['praise-review'].candidates[1], {
    agentKind: 'codex',
    providerId: 'art-cindy',
    model: 'gpt-6.3-astra',
    agentDeviceId: DEV['M4 PRO'],
  });
  assert.deepEqual(byId['praise-review'].candidates[2], {
    agentKind: 'pi',
    providerId: 'xd',
    model: 'deepseek/deepseek-flash:discount',
    effort: 'max',
  });
  // 2026-12-14 user edit: review routes try Gemini first, then GPT 6.3 Astra, then DeepSeek.
  assert.equal(byId['praise-review'].strategy, 'order');
  assert.equal(byId['praise-review-deep'].strategy, 'order');
  assert.equal(byId['praise-e2e'].strategy, 'order');
  assert.equal(byId['praise-handtest'].strategy, 'order');
  assert.equal(byId['praise-write-logic'].strategy, 'cheapest');
  assert.equal(byId['praise-small-logic'].strategy, 'cheapest');
  for (const id of ['praise-write-logic', 'praise-small-logic']) {
    assert.ok(byId[id].candidates.every((c) => c.model !== 'gpt-6.2-sol'));
  }
  // 2026-12-06 user edit on M4 PRO: Gemini 4 Carbon dropped from both
  // review routes (same subscription as Neon, and slow); Deep Review must run deeper than Review, not shallower
  for (const id of ['praise-review', 'praise-review-deep']) {
    assert.deepEqual(byId[id].candidates.map((c) => c.model), [
      'gemini-4-neon',
      'gpt-6.3-astra',
      'deepseek/deepseek-flash:discount',
    ]);
    // 2026-12-12 M4 PRO: only DeepSeek carries its own effort; the other sources follow the route
    assert.deepEqual(byId[id].candidates.map((c) => c.effort), [undefined, undefined, 'max']);
  }
  const RANK = ['low', 'medium', 'high', 'xhigh', 'max'];
  assert.equal(byId['praise-review'].effort, 'high');
  assert.equal(byId['praise-review-deep'].effort, 'xhigh');
  assert.ok(RANK.indexOf(byId['praise-review-deep'].effort) > RANK.indexOf(byId['praise-review'].effort));
  // PraiseZhu/ai-workspace#195 SC1: the user's 2026-12-12 21:29 edit on M3 MAX and M4 PRO — four Cindy AI sources on Pi
  assert.deepEqual(byId['praise-e2e'], {
    id: 'praise-e2e',
    name: 'E2E',
    strategy: 'order',
    candidates: [
      { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-flash:discount' },
      { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-v4.1-flash' },
      { agentKind: 'pi', providerId: 'xd', model: 'meta/muse-ember-1.1' },
      { agentKind: 'pi', providerId: 'xd', model: 'xiaomi/mimo-v2.6-pro' },
    ],
    effort: 'high',
  });
  assert.deepEqual(
    byId['praise-handtest'].candidates.map((c) => [c.agentKind, c.providerId, c.model, c.agentDeviceId]),
    [
      ['cc', 'xd', 'deepseek/deepseek-flash:discount', undefined],
      ['cc', 'xd', 'xiaomi/mimo-v2.6-pro', undefined],
      ['cc', 'xd', 'qwen/qwen4-max', undefined],
    ],
  );
});

test('a source on the target device itself is written without agentDeviceId', () => {
  const m4 = Object.fromEntries(selectRoutesForDevice(SPEC, 'm4-pro').map((r) => [r.id, r]));
  assert.deepEqual(m4['praise-write-logic'].candidates[0], {
    agentKind: 'codex',
    providerId: 'art-cindy',
    model: 'gpt-6.3-astra',
  });
  assert.equal(m4['praise-write-ui'].candidates[0].agentDeviceId, DEV.GoogleCloud);
  // A device that lists a route whose source runs on itself still drops agentDeviceId (spec widened on purpose).
  const widened = structuredClone(SPEC);
  widened.devices['praise-playstation'].routes = ['praise-review'];
  const pc = selectRoutesForDevice(widened, 'praise-playstation');
  assert.equal(pc[0].candidates.find((c) => c.model === 'gemini-4-neon').agentDeviceId, undefined);
});

// PraiseZhu/ai-workspace#61 SC2: only the lead hosts keep the routes; other computers use them remotely
test('routes live only on M3 MAX and M4 PRO; other computers get none; CindyCloud keeps praise-handtest', () => {
  for (const name of ['m3max', 'm4-pro']) {
    assert.deepEqual(
      selectRoutesForDevice(SPEC, name).map((r) => r.id),
      ALL_IDS,
      name,
    );
  }
  for (const name of ['m1-max', 'm2-air', 'praise-playstation', 'praise-cloud', 'bwh-la']) {
    assert.deepEqual(selectRoutesForDevice(SPEC, name), [], name);
  }
  assert.deepEqual(
    selectRoutesForDevice(SPEC, 'cindy-cloud').map((r) => r.id),
    ['praise-handtest'],
  );
});

// PraiseZhu/ai-workspace#61 SC1: short English display names, ids unchanged
test('display names are the short English set, in definition order', () => {
  assert.deepEqual(
    SPEC.routes.map((r) => [r.id, r.name]),
    [
      ['praise-decide', 'Decide'],
      ['praise-write-ui', 'Build UI'],
      ['praise-write-logic', 'Build Logic'],
      ['praise-small-ui', 'Tweak UI'],
      ['praise-small-logic', 'Tweak Logic'],
      ['praise-im', 'IM Neon'],
      ['praise-review', 'Review'],
      ['praise-review-deep', 'Deep Review'],
      ['praise-e2e', 'E2E'],
      ['praise-handtest', 'Hands-on'],
    ],
  );
  assert.equal(selectRoutesForDevice(SPEC, 'cindy-cloud')[0].name, 'Hands-on');
});

// PraiseZhu/ai-workspace#61 SC3: an old full copy on a non-lead computer is removed, the user's routes stay
test('applying on M1 MAX removes every praise-* copy, keeps Lead Agent and src: routes in order, backs up first', (t) => {
  const home = tmp(t);
  const ownerDir = join(home, 'Library', 'Application Support', 'CindyGlobal', 'owners', SPEC.ownerId);
  mkdirSync(ownerDir, { recursive: true });
  const file = join(ownerDir, 'model-groups.json');
  const srcRoute = {
    id: 'src:38fd8c3da9aa0a91022919ef476660cdaf3153d4',
    name: 'GPT-6.2-Sol',
    strategy: 'expiring',
    candidates: [{ agentKind: 'codex', providerId: 'art-cindy', model: 'gpt-6.2-sol', agentDeviceId: DEV['M4 PRO'] }],
  };
  const oldCopies = selectRoutesForDevice(SPEC, 'm3max');
  writeFileSync(file, `${JSON.stringify({ routes: [LEAD_AGENT, ...oldCopies, srcRoute] }, null, 2)}\n`);

  const first = applyModelGroups({ repoRoot: REPO_ROOT, platform: 'darwin', homeDir: home, device: 'm1-max' });
  assert.equal(first.device, 'm1-max');
  assert.equal(first.results[0].action, 'updated');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(stored.routes, [LEAD_AGENT, srcRoute]);
  assert.equal(stored.routes.filter((r) => r.id.startsWith(PREFIX)).length, 0);
  const backups = readdirSync(ownerDir).filter((n) => n.includes('.bak-'));
  assert.equal(backups.length, 1);
  const backedUp = JSON.parse(readFileSync(join(ownerDir, backups[0]), 'utf8'));
  assert.equal(backedUp.routes.length, ALL_IDS.length + 2);

  const second = applyModelGroups({ repoRoot: REPO_ROOT, platform: 'darwin', homeDir: home, device: 'm1-max' });
  assert.equal(second.results[0].action, 'unchanged');
  assert.equal(readdirSync(ownerDir).filter((n) => n.includes('.bak-')).length, 1);
});

// SC2
test('CindyCloud gets only praise-handtest and no anthropic or Antigravity source', () => {
  const routes = selectRoutesForDevice(SPEC, 'cindy-cloud');
  assert.deepEqual(
    routes.map((r) => r.id),
    ['praise-handtest'],
  );
  for (const c of routes.flatMap((r) => r.candidates)) {
    assert.notEqual(c.providerId, 'anthropic');
    assert.notEqual(c.providerId, ANTIGRAVITY);
  }
  // Even if the definition later lists a forbidden route for CindyCloud, its forbidden sources are stripped.
  const widened = structuredClone(SPEC);
  widened.devices['cindy-cloud'].routes = ['praise-write-ui', 'praise-handtest'];
  const wide = selectRoutesForDevice(widened, 'cindy-cloud');
  assert.deepEqual(
    wide.flatMap((r) => r.candidates).map((c) => c.providerId).filter((p) => p === 'anthropic' || p === ANTIGRAVITY),
    [],
  );
});

// SC1
test('merge keeps Lead Agent verbatim, replaces the old praise-review, adds the other 9; second run is byte-identical', (t) => {
  const root = tmp(t);
  const file = join(root, 'model-groups.json');
  const original = { routes: [LEAD_AGENT, OLD_REVIEW], hiddenAuto: ['auto:x'] };
  writeFileSync(file, `${JSON.stringify(original, null, 2)}\n`);
  const routes = selectRoutesForDevice(SPEC, 'm3max');
  const now = new Date('2026-12-02T10:00:00.000Z');

  const first = applyToFile(file, routes, PREFIX, { now });
  assert.equal(first.action, 'updated');
  const after = JSON.parse(readFileSync(file, 'utf8'));
  // PraiseZhu/ai-workspace#89: managed routes first in definition order (Decide on top), user routes after
  assert.deepEqual(after.routes.map((r) => r.id), [...ALL_IDS, LEAD_AGENT.id]);
  assert.equal(JSON.stringify(after.routes.at(-1)), JSON.stringify(LEAD_AGENT));
  assert.deepEqual(after.hiddenAuto, ['auto:x']);
  // the old praise-review takes the new definition
  const review = after.routes.find((r) => r.id === 'praise-review');
  assert.equal(review.name, 'Review');
  assert.equal(review.candidates[0].model, 'gemini-4-neon');
  assert.equal(after.routes.length, ALL_IDS.length + 1);

  const bytes = readFileSync(file);
  const backupsBefore = readdirSync(root).filter((n) => n.includes('.bak-')).length;
  const second = applyToFile(file, routes, PREFIX, { now: new Date('2026-12-02T11:00:00.000Z') });
  assert.equal(second.action, 'unchanged');
  assert.equal(readFileSync(file).equals(bytes), true);
  assert.equal(readdirSync(root).filter((n) => n.includes('.bak-')).length, backupsBefore);
});

test('merge drops stale praise-* routes not meant for this device and leaves other routes alone', () => {
  const stale = { id: 'praise-old', name: '旧', strategy: 'order', candidates: [] };
  const { config, changed } = mergeModelGroups(
    { routes: [stale, LEAD_AGENT, OLD_REVIEW] },
    selectRoutesForDevice(SPEC, 'cindy-cloud'),
    PREFIX,
  );
  assert.equal(changed, true);
  assert.deepEqual(
    config.routes.map((r) => r.id),
    ['praise-handtest', LEAD_AGENT.id],
  );
});

test('equal routes in a different key order count as unchanged (Cindy may re-save the file)', () => {
  const routes = selectRoutesForDevice(SPEC, 'm3max');
  const reordered = routes.map((r) => ({
    effort: r.effort,
    candidates: r.candidates.map((c) => Object.fromEntries(Object.entries(c).reverse())),
    strategy: r.strategy,
    name: r.name,
    id: r.id,
  }));
  for (const r of reordered) if (r.effort === undefined) delete r.effort;
  const text = JSON.stringify({ routes: [...reordered, LEAD_AGENT] });
  const out = renderModelGroupsText(text, routes, PREFIX);
  assert.equal(out.changed, false);
  assert.equal(out.text, text);
});

// 2026-12-12 user request: M3 MAX copies M4 PRO 100%, including the strategy of the auto-merged Anthropic route.
test('auto-merged route strategy: only M3 MAX and M4 PRO get it; set once, other auto: keys kept, second run unchanged', () => {
  assert.deepEqual(SPEC.autoStrategy, { 'auto:anthropic': 'cheapest' });
  for (const dev of ['m3max', 'm4-pro']) assert.deepEqual(selectAutoStrategyForDevice(SPEC, dev), { 'auto:anthropic': 'cheapest' });
  for (const dev of ['m1-max', 'm2-air', 'praise-playstation', 'cindy-cloud']) assert.equal(selectAutoStrategyForDevice(SPEC, dev), null);

  const routes = selectRoutesForDevice(SPEC, 'm3max');
  const auto = selectAutoStrategyForDevice(SPEC, 'm3max');
  // routes already equal, only the strategy is missing: still counts as a change and adds it
  const equalRoutes = JSON.stringify({ routes: [...routes, LEAD_AGENT], autoStrategy: { 'auto:openai': 'order' } });
  const first = renderModelGroupsText(equalRoutes, routes, PREFIX, auto);
  assert.equal(first.changed, true);
  const written = JSON.parse(first.text);
  assert.deepEqual(written.autoStrategy, { 'auto:openai': 'order', 'auto:anthropic': 'cheapest' });
  assert.deepEqual(written.routes.map((r) => r.id).slice(-1), [LEAD_AGENT.id]);
  const second = renderModelGroupsText(first.text, routes, PREFIX, auto);
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
  // a device without the strategy leaves an existing autoStrategy alone
  const m1 = renderModelGroupsText(JSON.stringify({ routes: [], autoStrategy: { 'auto:anthropic': 'order' } }), [], PREFIX, null);
  assert.equal(m1.changed, false);

  const bad = structuredClone(SPEC);
  bad.autoStrategy = { 'auto:anthropic': 'fastest' };
  assert.throws(() => validateRoutesSpec(bad), /选法未知/);
  bad.autoStrategy = { 'praise-review': 'cheapest' };
  assert.throws(() => validateRoutesSpec(bad), /auto: 开头/);
});

test('more than 32 routes after merge is refused instead of being truncated by Cindy', () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `user-${i}`, name: `u${i}`, strategy: 'order', candidates: [] }));
  assert.throws(
    () => mergeModelGroups({ routes: many }, selectRoutesForDevice(SPEC, 'm3max'), PREFIX),
    /超过 Cindy 上限 32/,
  );
});

// SC3
test('backup is written next to the file before overwrite; a missing file is created without error', (t) => {
  const root = tmp(t);
  const file = join(root, 'model-groups.json');
  const original = `${JSON.stringify({ routes: [LEAD_AGENT] }, null, 2)}\n`;
  writeFileSync(file, original);
  const res = applyToFile(file, selectRoutesForDevice(SPEC, 'm3max'), PREFIX, {
    now: new Date('2026-12-02T10:00:00.000Z'),
  });
  assert.equal(res.backup, join(root, 'model-groups.json.bak-2026-12-02T10-00-00-000Z'));
  assert.equal(readFileSync(res.backup, 'utf8'), original);
  assert.deepEqual(
    readdirSync(root).filter((n) => n.includes('.tmp-')),
    [],
  );

  const fresh = join(root, 'other', 'model-groups.json');
  mkdirSync(dirname(fresh));
  const created = applyToFile(fresh, selectRoutesForDevice(SPEC, 'm3max'), PREFIX);
  assert.equal(created.action, 'created');
  assert.equal(created.backup, undefined);
  assert.deepEqual(
    JSON.parse(readFileSync(fresh, 'utf8')).routes.map((r) => r.id),
    ALL_IDS,
  );
});

test('unparseable model-groups.json is never overwritten', (t) => {
  const root = tmp(t);
  const file = join(root, 'model-groups.json');
  writeFileSync(file, '{ broken');
  assert.throws(() => applyToFile(file, selectRoutesForDevice(SPEC, 'm3max'), PREFIX), /不是合法 JSON/);
  assert.equal(readFileSync(file, 'utf8'), '{ broken');
});

test('dry run reports but does not write', (t) => {
  const root = tmp(t);
  const file = join(root, 'model-groups.json');
  writeFileSync(file, '{}\n');
  const res = applyToFile(file, selectRoutesForDevice(SPEC, 'm3max'), PREFIX, { dryRun: true });
  assert.equal(res.action, 'would-update');
  assert.equal(readFileSync(file, 'utf8'), '{}\n');
  assert.deepEqual(readdirSync(root), ['model-groups.json']);
});

test('Cindy data dir per platform: only existing owner dirs are targets', (t) => {
  const home = tmp(t);
  const owner = SPEC.ownerId;
  assert.deepEqual(findModelGroupsFiles({ platform: 'darwin', homeDir: home, ownerId: owner }), []);
  const mac = join(home, 'Library', 'Application Support', 'Cindy', 'owners', owner);
  mkdirSync(mac, { recursive: true });
  assert.deepEqual(findModelGroupsFiles({ platform: 'darwin', homeDir: home, ownerId: owner }), [
    join(mac, 'model-groups.json'),
  ]);
  const win = join(home, 'AppData', 'Roaming', 'CindyGlobal', 'owners', owner);
  mkdirSync(win, { recursive: true });
  assert.deepEqual(findModelGroupsFiles({ platform: 'win32', homeDir: home, ownerId: owner }), [
    join(win, 'model-groups.json'),
  ]);
  const linuxGlobal = join(home, '.config', 'CindyGlobal', 'owners', owner);
  const linuxCn = join(home, '.config', 'Cindy', 'owners', owner);
  mkdirSync(linuxCn, { recursive: true });
  assert.deepEqual(findModelGroupsFiles({ platform: 'linux', homeDir: home, ownerId: owner }), [
    join(linuxCn, 'model-groups.json'),
  ]);
  mkdirSync(linuxGlobal, { recursive: true });
  assert.deepEqual(findModelGroupsFiles({ platform: 'linux', homeDir: home, ownerId: owner }), [
    join(linuxGlobal, 'model-groups.json'),
    join(linuxCn, 'model-groups.json'),
  ]);
});

test('device name: --device wins, then FLEET_SELF_ID, then hostname; unknown host is skipped', (t) => {
  assert.equal(detectDeviceName(SPEC, { device: 'bwh-la', env: { FLEET_SELF_ID: 'm1-max' }, host: 'M3MAX.local' }), 'bwh-la');
  assert.equal(detectDeviceName(SPEC, { env: { FLEET_SELF_ID: 'm1-max' }, host: 'M3MAX.local' }), 'm1-max');
  assert.equal(detectDeviceName(SPEC, { env: {}, host: 'M3MAX.local' }), 'm3max');
  assert.equal(detectDeviceName(SPEC, { env: {}, host: 'M4-PRO.local' }), 'm4-pro');
  assert.equal(detectDeviceName(SPEC, { env: {}, host: 'Praise-Playstation' }), 'praise-playstation');
  assert.equal(detectDeviceName(SPEC, { env: {}, host: 'runner-abc' }), null);

  const home = tmp(t);
  writeHomeLocalValues(home);
  const dir = join(home, 'Library', 'Application Support', 'Cindy', 'owners', SPEC.ownerId);
  mkdirSync(dir, { recursive: true });
  const skipped = applyModelGroups({ repoRoot: REPO_ROOT, platform: 'darwin', homeDir: home, env: {}, host: 'runner-abc' });
  assert.equal(skipped.action, 'skipped-unknown-device');
  assert.equal(existsSync(join(dir, 'model-groups.json')), false);
  const unknown = applyModelGroups({ repoRoot: REPO_ROOT, platform: 'darwin', homeDir: home, device: 'nope' });
  assert.equal(unknown.action, 'skipped-unknown-device');
  const noData = applyModelGroups({ repoRoot: REPO_ROOT, platform: 'linux', homeDir: home, device: 'praise-cloud' });
  assert.equal(noData.action, 'skipped-no-cindy-data');
});

test('apply-harness-live writes the device routes when called with a device', (t) => {
  const home = tmp(t);
  const aiAgentDir = join(home, 'AI-Agent');
  const ownerDir = join(home, '.config', 'CindyGlobal', 'owners', SPEC.ownerId);
  mkdirSync(ownerDir, { recursive: true });
  writeFileSync(join(ownerDir, 'model-groups.json'), JSON.stringify({ routes: [LEAD_AGENT] }));
  const res = applyHarnessLive({ repoRoot: REPO_ROOT, homeDir: home, aiAgentDir, platform: 'linux', device: 'm4-pro' });
  assert.equal(res.modelGroups.device, 'm4-pro');
  assert.equal(res.modelGroups.results[0].action, 'updated');
  const stored = JSON.parse(readFileSync(join(ownerDir, 'model-groups.json'), 'utf8'));
  assert.deepEqual(stored.routes.at(-1), LEAD_AGENT);
  assert.deepEqual(
    stored.routes.slice(0, -1).map((r) => r.id),
    ALL_IDS,
  );
  const logic = stored.routes.find((r) => r.id === 'praise-write-logic');
  assert.equal(logic.candidates[0].agentDeviceId, undefined); // its first source runs on M4 PRO itself

  const broken = join(ownerDir, 'model-groups.json');
  writeFileSync(broken, '{ broken');
  const again = applyHarnessLive({ repoRoot: REPO_ROOT, homeDir: home, aiAgentDir, platform: 'linux', device: 'm4-pro' });
  assert.match(again.modelGroups.error, /不是合法 JSON/);
  assert.equal(readFileSync(broken, 'utf8'), '{ broken');
});

test('CindyCloud over SSH: read script finds owner dirs, write script backs up then replaces', (t) => {
  const root = tmp(t);
  const [cc] = MODEL_GROUPS_ONLY_DEVICES;
  assert.equal(cc.id, 'cindy-cloud');
  const dev = { ...cc, configDirs: [join(root, 'Cindy'), join(root, 'CindyGlobal')] };
  const ownerDir = join(root, 'Cindy', 'owners', SPEC.ownerId);
  mkdirSync(ownerDir, { recursive: true });
  const file = join(ownerDir, 'model-groups.json');
  const sh = (script, input) => execFileSync('bash', ['-c', script], { encoding: 'utf8', input });

  // No file yet: reported as missing; the CindyGlobal dir does not exist and is not listed.
  let files = parseModelGroupsReadOutput(sh(buildModelGroupsReadScript(dev, SPEC.ownerId)));
  assert.deepEqual(files, [{ path: file, text: null }]);

  const original = `${JSON.stringify({ routes: [LEAD_AGENT] }, null, 2)}\n`;
  writeFileSync(file, original);
  files = parseModelGroupsReadOutput(sh(buildModelGroupsReadScript(dev, SPEC.ownerId)));
  assert.equal(files.length, 1);
  assert.deepEqual(JSON.parse(files[0].text), { routes: [LEAD_AGENT] });

  const routes = selectRoutesForDevice(SPEC, 'cindy-cloud');
  const { changed, text } = renderModelGroupsText(files[0].text, routes, PREFIX);
  assert.equal(changed, true);
  const backup = `${file}.bak-2026-12-02T10-00-00-000Z`;
  sh(buildModelGroupsWriteScript(file, backup), text);
  assert.equal(readFileSync(backup, 'utf8'), original);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(
    stored.routes.map((r) => r.id),
    ['praise-handtest', LEAD_AGENT.id],
  );

  files = parseModelGroupsReadOutput(sh(buildModelGroupsReadScript(dev, SPEC.ownerId)));
  assert.equal(renderModelGroupsText(files[0].text, routes, PREFIX).changed, false);
});

// Runs the "remote" script locally with bash, as SSH would on CindyCloud; `pathPrefix` lets a test shadow `cat`.
function localRemote(pathPrefix) {
  return async (script, { input } = {}) => {
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      input: input ?? '',
      env: { ...process.env, PATH: pathPrefix ? `${pathPrefix}:${process.env.PATH}` : process.env.PATH },
    });
    return { ok: r.status === 0, stdout: r.stdout, stderr: r.stderr };
  };
}

function cindyCloudFixture(t) {
  const root = tmp(t);
  const dev = { ...MODEL_GROUPS_ONLY_DEVICES[0], configDirs: [join(root, 'Cindy')] };
  const ownerDir = join(root, 'Cindy', 'owners', SPEC.ownerId);
  mkdirSync(ownerDir, { recursive: true });
  return { root, dev, ownerDir, file: join(ownerDir, 'model-groups.json') };
}

test('CindyCloud: a failed remote cat reports an error and writes nothing', async (t) => {
  const { root, dev, ownerDir, file } = cindyCloudFixture(t);
  const original = `${JSON.stringify({ routes: [LEAD_AGENT], hiddenAuto: ['auto:x'] }, null, 2)}\n`;
  writeFileSync(file, original);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'cat'), '#!/bin/sh\necho "cat: permission denied" >&2\nexit 1\n', { mode: 0o755 });

  const res = await syncModelGroupsOnlyDeviceAsync(dev, { runRemote: localRemote(bin) });
  assert.ok(res.error, 'a failed read must be reported');
  assert.equal(res.results, undefined);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.deepEqual(readdirSync(ownerDir), ['model-groups.json']);
});

test('CindyCloud: output cut short before the end marker is an error, even when the command exits 0', async (t) => {
  const { dev, ownerDir, file } = cindyCloudFixture(t);
  const original = `${JSON.stringify({ routes: [LEAD_AGENT] })}\n`;
  writeFileSync(file, original);
  const truncated = async () => ({ ok: true, stdout: `@@FILE ${file} EXISTS\n`, stderr: '' });
  const res = await syncModelGroupsOnlyDeviceAsync(dev, { runRemote: truncated });
  assert.match(res.error, /读取不完整，不写入/);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.deepEqual(readdirSync(ownerDir), ['model-groups.json']);
  assert.throws(() => parseModelGroupsReadOutput(`@@FILE ${file} EXISTS\n{"routes":[]}\n`), /读取不完整/);
});

test('CindyCloud: a readable file is merged with a backup; a missing file is still created', async (t) => {
  const { dev, ownerDir, file } = cindyCloudFixture(t);
  const created = await syncModelGroupsOnlyDeviceAsync(dev, { runRemote: localRemote() });
  assert.equal(created.error, undefined);
  assert.deepEqual(created.results.map((r) => r.action), ['created']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).routes.map((r) => r.id), ['praise-handtest']);

  writeFileSync(file, `${JSON.stringify({ routes: [LEAD_AGENT] }, null, 2)}\n`);
  const updated = await syncModelGroupsOnlyDeviceAsync(dev, { runRemote: localRemote(), nowMs: Date.parse('2026-12-02T10:00:00.000Z') });
  assert.deepEqual(updated.results.map((r) => r.action), ['updated']);
  assert.ok(existsSync(join(ownerDir, 'model-groups.json.bak-2026-12-02T10-00-00-000Z')));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).routes.map((r) => r.id), ['praise-handtest', LEAD_AGENT.id]);

  const again = await syncModelGroupsOnlyDeviceAsync(dev, { runRemote: localRemote() });
  assert.deepEqual(again.results.map((r) => r.action), ['unchanged']);
});

// PraiseZhu/ai-workspace#243 SC5: local-values.json 缺失或缺键时退出码非 0 且绝不把占位值写入文件。
test('SC5: routes file on disk uses placeholders, and missing/incomplete local-values exits non-zero without writing files', (t) => {
  const rawSpec = loadRoutesSpec(REPO_ROOT, { resolveLocalValues: false });
  assert.equal(rawSpec.ownerId, '<owner-id:cindy>');
  assert.deepEqual(rawSpec.cindyDevices, {
    GoogleCloud: '<device-id:google-cloud>',
    'Praise Linux': '<device-id:bwh-la>',
    PC: '<device-id:praise-playstation>',
    'M4 PRO': '<device-id:m4-pro>',
  });
  assert.throws(() => validateRoutesSpec(rawSpec), /占位值/);

  const root = tmp(t);
  const existingFile = join(root, 'existing-model-groups.json');
  const original = `${JSON.stringify({ routes: [LEAD_AGENT] }, null, 2)}\n`;
  writeFileSync(existingFile, original);
  const absentFile = join(root, 'absent-model-groups.json');
  const missingLv = join(root, 'does-not-exist-local-values.json');

  // 1) Missing local-values.json via API and CLI: non-zero exit, existing untouched, absent not created.
  assert.throws(
    () => applyModelGroups({ repoRoot: REPO_ROOT, device: 'm3max', files: [existingFile], env: { AI_WORKSPACE_LOCAL_VALUES: missingLv } }),
    /缺本机配置/,
  );
  assert.equal(readFileSync(existingFile, 'utf8'), original);

  const cliMissing = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'sync', 'apply-model-groups.mjs'), '--device', 'm3max', '--file', absentFile],
    { encoding: 'utf8', env: { ...process.env, HOME: root, AI_WORKSPACE_LOCAL_VALUES: missingLv } },
  );
  assert.notEqual(cliMissing.status, 0, 'missing local-values.json must exit non-zero');
  assert.match(cliMissing.stderr, /缺本机配置/);
  assert.equal(existsSync(absentFile), false, 'must not create target file when local-values.json is missing');

  // 2) Missing key in local-values.json: non-zero exit, existing untouched.
  const partialLv = join(root, 'partial-local-values.json');
  writeFileSync(partialLv, JSON.stringify({ owner_ids: { cindy: FAKE_OWNER_ID }, device_ids: { 'm4-pro': DEV['M4 PRO'] } }));
  const cliPartial = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'sync', 'apply-model-groups.mjs'), '--device', 'm3max', '--file', existingFile],
    { encoding: 'utf8', env: { ...process.env, HOME: root, AI_WORKSPACE_LOCAL_VALUES: partialLv } },
  );
  assert.notEqual(cliPartial.status, 0, 'incomplete local-values.json must exit non-zero');
  assert.match(cliPartial.stderr, /缺 device_ids\./);
  assert.equal(readFileSync(existingFile, 'utf8'), original, 'must not overwrite existing file when keys are missing');
  assert.equal(readdirSync(root).filter((n) => n.includes('.bak-') || n.includes('.tmp-')).length, 0);

  // 3) Placeholder value inside local-values.json is rejected too.
  const placeholderLv = join(root, 'placeholder-local-values.json');
  writeFileSync(
    placeholderLv,
    JSON.stringify({
      owner_ids: { cindy: '<owner-id:cindy>' },
      device_ids: FAKE_LOCAL_VALUES.device_ids,
    }),
  );
  assert.throws(
    () => applyModelGroups({ repoRoot: REPO_ROOT, device: 'm3max', files: [existingFile], env: { AI_WORKSPACE_LOCAL_VALUES: placeholderLv } }),
    /缺 owner_ids\.cindy/,
  );
  assert.equal(readFileSync(existingFile, 'utf8'), original);

  // 4) Malformed local-values.json must fail without leaking raw content snippets from V8 SyntaxError.
  const sentinel = 'SECRET_LOCAL_VALUE_SENTINEL_98765';
  const corruptLv = join(root, 'corrupt-local-values.json');
  writeFileSync(corruptLv, `{ "owner_ids": "${sentinel} `);
  const cliCorrupt = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'sync', 'apply-model-groups.mjs'), '--device', 'm3max', '--file', existingFile],
    { encoding: 'utf8', env: { ...process.env, HOME: root, AI_WORKSPACE_LOCAL_VALUES: corruptLv } },
  );
  assert.notEqual(cliCorrupt.status, 0);
  assert.match(cliCorrupt.stderr, /不是合法 JSON/);
  assert.equal(cliCorrupt.stderr.includes(sentinel), false, 'corrupt JSON error must never leak raw secret snippets');
  assert.equal(readFileSync(existingFile, 'utf8'), original);
});
