import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyModelGroups,
  applyToFile,
  detectDeviceName,
  findModelGroupsFiles,
  loadRoutesSpec,
  loadVideoRoutesSpec,
  mergeModelGroups,
  renderModelGroupsText,
  selectAutoStrategyForDevice,
  selectRoutesForDevice,
  selectVideoRoutesForDevice,
  validateRoutesSpec,
  validateVideoRoutesSpec,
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
// The OpenAI (GPT) subscription connected on the PC (PraiseZhu/ai-workspace#337).
const PC_OPENAI_SUB = 'openai-sub-0615a691';
const ALL_IDS = [
  'praise-decide',
  'praise-write-ui',
  'praise-write-logic',
  'praise-small-ui',
  'praise-small-logic',
  'praise-im',
  'praise-review',
  'praise-review-deep',
  'praise-review-light',
  'praise-e2e',
  'praise-handtest',
];
const VIDEO = loadVideoRoutesSpec(REPO_ROOT);
const VIDEO_IDS = [
  'video-director',
  'video-story',
  'video-art',
  'video-make',
  'video-qc',
  'video-qc-b',
  'video-tweak',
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

test('definition: 11 routes, valid against Cindy limits, every device known', () => {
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
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'claude-opus-5-5', agentDeviceId: DEV.PC },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC },
      // PraiseZhu/ai-workspace#337: the smallest Claude account (Praise Linux) goes last
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV['Praise Linux'] },
    ],
    effort: 'high',
  });
  // PraiseZhu/ai-workspace#85 SC2: the user's 2026-12-05 edit on M4 PRO — Tweak UI is Build UI without Neon
  assert.deepEqual(byId['praise-small-ui'].candidates, byId['praise-write-ui'].candidates);
  assert.equal(byId['praise-small-ui'].effort, 'medium');
  assert.deepEqual(
    byId['praise-write-logic'].candidates.map((c) => [c.providerId, c.model, c.agentDeviceId]),
    [
      // PraiseZhu/ai-workspace#337: the GPT subscription on the PC first, the Art Cindy gateway as fallback
      [PC_OPENAI_SUB, 'gpt-6.3-astra', DEV.PC],
      ['art-cindy', 'gpt-6.3-astra', DEV['M4 PRO']],
      [ANTIGRAVITY, 'gemini-4-neon', DEV.PC],
    ],
  );
  for (const id of ['praise-write-ui', 'praise-write-logic', 'praise-small-ui', 'praise-small-logic']) {
    assert.ok(byId[id].candidates.every((c) => c.providerId !== 'xd'), `${id} 不应含 Cindy AI 来源`);
  }
  // 2026-12-05 user rule: Cindy AI (xd) serves Chinese models only — no Claude, GPT, Gemini or Grok through it
  // PraiseZhu/ai-workspace#354: E2E dropped Meta Muse Ember, so every xd candidate across all routes is domestic.
  const DOMESTIC = /^(deepseek|qwen|xiaomi|z-ai|moonshotai|minimax|baidu|bytedance|tencent|stepfun)\//;
  for (const route of Object.values(byId)) {
    for (const c of route.candidates ?? []) {
      if (c.providerId !== 'xd') continue;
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
  // PraiseZhu/ai-workspace#354: lead route unified to high effort while preserving #346 strong-model order
  assert.deepEqual(byId['praise-decide'], {
    id: 'praise-decide',
    name: 'Decide',
    strategy: 'order',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV.GoogleCloud, effort: 'high' },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'claude-opus-5-5', agentDeviceId: DEV.PC, effort: 'high' },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC, effort: 'high' },
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV['Praise Linux'], effort: 'high' },
    ],
    effort: 'high',
  });
  assert.deepEqual(byId['praise-review'].candidates[0], {
    agentKind: 'acp',
    providerId: ANTIGRAVITY,
    model: 'gemini-4-neon',
    agentDeviceId: DEV.PC,
  });
  assert.deepEqual(byId['praise-review'].candidates[1], {
    agentKind: 'codex',
    providerId: PC_OPENAI_SUB,
    model: 'gpt-6.3-astra',
    agentDeviceId: DEV.PC,
  });
  assert.deepEqual(byId['praise-review'].candidates[2], {
    agentKind: 'codex',
    providerId: 'art-cindy',
    model: 'gpt-6.3-astra',
    agentDeviceId: DEV['M4 PRO'],
  });
  assert.deepEqual(byId['praise-review'].candidates[3], {
    agentKind: 'pi',
    providerId: 'xd',
    model: 'deepseek/deepseek-v4.1-flash',
    effort: 'high',
  });
  assert.deepEqual(byId['praise-review-light'], {
    id: 'praise-review-light',
    name: 'Light Review',
    strategy: 'order',
    candidates: [
      { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-v4.1-flash', effort: 'high' },
      { agentKind: 'pi', providerId: 'xd', model: 'minimax/minimax-m4-highspeed', effort: 'high' },
      { agentKind: 'codex', providerId: PC_OPENAI_SUB, model: 'gpt-6.3-astra', agentDeviceId: DEV.PC, effort: 'medium' },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC, effort: 'medium' },
    ],
    effort: 'high',
  });
  // 2026-12-14 user edit: review routes try Gemini first, then GPT 6.3 Astra (subscription, then gateway), then DeepSeek.
  assert.equal(byId['praise-review'].strategy, 'order');
  assert.equal(byId['praise-review-deep'].strategy, 'order');
  assert.equal(byId['praise-review-light'].strategy, 'order');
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
      'gpt-6.3-astra',
      'deepseek/deepseek-v4.1-flash',
    ]);
    // PraiseZhu/ai-workspace#354: only the fast DeepSeek fallback carries its own high effort; primary sources follow the route
    assert.deepEqual(byId[id].candidates.map((c) => c.effort), [undefined, undefined, undefined, 'high']);
  }
  const RANK = ['low', 'medium', 'high', 'xhigh', 'max'];
  assert.equal(byId['praise-review'].effort, 'high');
  assert.equal(byId['praise-review-deep'].effort, 'xhigh');
  assert.ok(RANK.indexOf(byId['praise-review-deep'].effort) > RANK.indexOf(byId['praise-review'].effort));
  // PraiseZhu/ai-workspace#354: four fast domestic Cindy AI sources on Pi for E2E
  assert.deepEqual(byId['praise-e2e'], {
    id: 'praise-e2e',
    name: 'E2E',
    strategy: 'order',
    candidates: [
      { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-v4.1-flash' },
      { agentKind: 'pi', providerId: 'xd', model: 'minimax/minimax-m4-highspeed' },
      { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-flash:discount' },
      { agentKind: 'pi', providerId: 'xd', model: 'z-ai/glm-5.4' },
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
  assert.equal(m4['praise-write-logic'].candidates[0].agentDeviceId, DEV.PC);
  assert.deepEqual(m4['praise-write-logic'].candidates[1], {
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


// PraiseZhu/ai-workspace#346 + #354: PC Ultra x5 Opus is ahead of Neon on the three Claude UI routes,
// and Decide unifies route default + all candidates to high.
test('#346 SC1: PC Opus precedes Neon and Decide uses unified high effort', () => {
  const expected = ['claude-opus-5-5@GoogleCloud/anthropic', `claude-opus-5-5@PC/${ANTIGRAVITY}`, `gemini-4-neon@PC/${ANTIGRAVITY}`, 'claude-opus-5-5@Praise Linux/anthropic'];
  for (const id of ['praise-decide', 'praise-write-ui', 'praise-small-ui']) {
    const route = SPEC.routes.find((r) => r.id === id);
    assert.deepEqual(route.candidates.map((c) => `${c.model}@${c.at}/${c.providerId}`), expected, id);
    assert.equal(route.candidates.at(1).effort, id === 'praise-decide' ? 'high' : undefined, `${id} PC Opus effort`);
    assert.equal(route.candidates.at(2).effort, id === 'praise-decide' ? 'high' : undefined, `${id} Neon effort`);
  }
});

// PraiseZhu/ai-workspace#354 SC1: tiered efficiency routing while preserving #346 order and strong review tiers.
test('#354 SC1: praise-review-light added, praise-decide unified to high, E2E and review fallbacks upgraded, primary strong tiers preserved', () => {
  const byId = Object.fromEntries(SPEC.routes.map((r) => [r.id, r]));
  // 1) New light review route
  assert.deepEqual(byId['praise-review-light'], {
    id: 'praise-review-light',
    name: 'Light Review',
    strategy: 'order',
    effort: 'high',
    candidates: [
      { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-v4.1-flash', effort: 'high' },
      { agentKind: 'pi', providerId: 'xd', model: 'minimax/minimax-m4-highspeed', effort: 'high' },
      { agentKind: 'codex', providerId: PC_OPENAI_SUB, model: 'gpt-6.3-astra', at: 'PC', effort: 'medium' },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', at: 'PC', effort: 'medium' },
    ],
  });
  for (const host of ['m3max', 'm4-pro']) {
    const light = selectRoutesForDevice(SPEC, host).find((r) => r.id === 'praise-review-light');
    assert.ok(light, `${host} missing praise-review-light`);
    assert.equal(light.candidates[0].agentDeviceId, undefined);
    assert.equal(light.candidates[1].agentDeviceId, undefined);
    assert.equal(light.candidates[2].agentDeviceId, DEV.PC);
    assert.equal(light.candidates[3].agentDeviceId, DEV.PC);
  }
  // 2) praise-decide unified to high without altering #346 candidate order
  assert.equal(byId['praise-decide'].effort, 'high');
  assert.deepEqual(byId['praise-decide'].candidates.map((c) => c.effort), ['high', 'high', 'high', 'high']);
  // 3) praise-e2e upgraded to four fast domestic models at high effort
  assert.equal(byId['praise-e2e'].effort, 'high');
  assert.deepEqual(
    byId['praise-e2e'].candidates.map((c) => `${c.agentKind}/${c.providerId}/${c.model}`),
    [
      'pi/xd/deepseek/deepseek-v4.1-flash',
      'pi/xd/minimax/minimax-m4-highspeed',
      'pi/xd/deepseek/deepseek-flash:discount',
      'pi/xd/z-ai/glm-5.4',
    ],
  );
  // 4) praise-review (high) and praise-review-deep (xhigh) keep primary Neon/Astra order and upgrade only fallback #4
  assert.equal(byId['praise-review'].effort, 'high');
  assert.equal(byId['praise-review-deep'].effort, 'xhigh');
  for (const id of ['praise-review', 'praise-review-deep']) {
    assert.deepEqual(
      byId[id].candidates.slice(0, 3).map(sourceKey),
      [`gemini-4-neon@PC/${ANTIGRAVITY}`, `gpt-6.3-astra@PC/${PC_OPENAI_SUB}`, 'gpt-6.3-astra@M4 PRO/art-cindy'],
      `${id} primary strong review sequence must stay untouched`,
    );
    assert.deepEqual(byId[id].candidates[3], {
      agentKind: 'pi',
      providerId: 'xd',
      model: 'deepseek/deepseek-v4.1-flash',
      effort: 'high',
    }, `${id} fallback must be upgraded to deepseek-v4.1-flash high`);
  }
});

// PraiseZhu/ai-workspace#337: the praise-* routes as they were before the GPT subscription was added and the
// smallest Claude account moved last. Each source is `model@at/provider` (`-` = no `at`), `:effort` when it has one.
const ROUTES_BEFORE_337 = {
  'praise-decide': ['order', 'xhigh', ['claude-opus-5-5@GoogleCloud/anthropic:xhigh', 'claude-opus-5-5@Praise Linux/anthropic:xhigh', `gemini-4-neon@PC/${ANTIGRAVITY}:xhigh`, `claude-opus-5-5@PC/${ANTIGRAVITY}:xhigh`]],
  'praise-write-ui': ['order', 'high', ['claude-opus-5-5@GoogleCloud/anthropic', 'claude-opus-5-5@Praise Linux/anthropic', `gemini-4-neon@PC/${ANTIGRAVITY}`, `claude-opus-5-5@PC/${ANTIGRAVITY}`]],
  'praise-write-logic': ['cheapest', 'high', ['gpt-6.3-astra@M4 PRO/art-cindy', `gemini-4-neon@PC/${ANTIGRAVITY}`]],
  'praise-small-ui': ['order', 'medium', ['claude-opus-5-5@GoogleCloud/anthropic', 'claude-opus-5-5@Praise Linux/anthropic', `gemini-4-neon@PC/${ANTIGRAVITY}`, `claude-opus-5-5@PC/${ANTIGRAVITY}`]],
  'praise-small-logic': ['cheapest', 'medium', ['gpt-6.3-astra@M4 PRO/art-cindy', `gemini-4-neon@PC/${ANTIGRAVITY}`]],
  'praise-im': ['order', 'medium', [`gemini-4-neon@PC/${ANTIGRAVITY}`]],
  'praise-review': ['order', 'high', [`gemini-4-neon@PC/${ANTIGRAVITY}`, 'gpt-6.3-astra@M4 PRO/art-cindy', 'deepseek/deepseek-flash:discount@-/xd:max']],
  'praise-review-deep': ['order', 'xhigh', [`gemini-4-neon@PC/${ANTIGRAVITY}`, 'gpt-6.3-astra@M4 PRO/art-cindy', 'deepseek/deepseek-flash:discount@-/xd:max']],
  'praise-e2e': ['order', 'high', ['deepseek/deepseek-flash:discount@-/xd', 'deepseek/deepseek-v4.1-flash@-/xd', 'meta/muse-ember-1.1@-/xd', 'xiaomi/mimo-v2.6-pro@-/xd']],
  'praise-handtest': ['order', 'high', ['deepseek/deepseek-flash:discount@-/xd', 'xiaomi/mimo-v2.6-pro@-/xd', 'qwen/qwen4-max@-/xd']],
};
const sourceKey = (c) => `${c.model}@${c.at ?? '-'}/${c.providerId}${c.effort ? `:${c.effort}` : ''}`;
const ASTRA_GATEWAY = 'gpt-6.3-astra@M4 PRO/art-cindy';
const ASTRA_SUB = `gpt-6.3-astra@PC/${PC_OPENAI_SUB}`;
const OPUS_SMALL = 'claude-opus-5-5@Praise Linux/anthropic';
const UI_ROUTE_IDS = new Set(['praise-decide', 'praise-write-ui', 'praise-small-ui']);
const ADDED_IN_354 = new Set(['praise-review-light']);

// #346 and #354 changes are covered above. Restore those intentional deltas before checking the older #337 baseline.
const viewBefore346And354 = (routeId, keys) => {
  const restored = [...keys];
  if (UI_ROUTE_IDS.has(routeId)) {
    const opusIndex = restored.findIndex((key) => key.startsWith(`claude-opus-5-5@PC/${ANTIGRAVITY}`));
    const neonIndex = restored.findIndex((key) => key.startsWith(`gemini-4-neon@PC/${ANTIGRAVITY}`));
    if (opusIndex >= 0 && neonIndex >= 0 && opusIndex < neonIndex) {
      [restored[opusIndex], restored[neonIndex]] = [restored[neonIndex], restored[opusIndex]];
    }
    if (routeId === 'praise-decide') {
      return restored.map((key) => key.replace(/:high$/, ':xhigh'));
    }
  }
  if (routeId === 'praise-review' || routeId === 'praise-review-deep') {
    const fbIdx = restored.indexOf('deepseek/deepseek-v4.1-flash@-/xd:high');
    if (fbIdx >= 0) restored[fbIdx] = 'deepseek/deepseek-flash:discount@-/xd:max';
  }
  return restored;
};

test('#337 SC1: the only changes to pre-#354 praise-* are #337, #346 and #354 intentional deltas', () => {
  assert.deepEqual(
    Object.keys(ROUTES_BEFORE_337),
    ALL_IDS.filter((id) => !ADDED_IN_354.has(id)),
  );
  for (const route of SPEC.routes) {
    if (ADDED_IN_354.has(route.id)) continue;
    const [strategy, effort, before] = ROUTES_BEFORE_337[route.id];
    assert.equal(route.strategy, strategy, `${route.id} strategy`);
    assert.equal(route.effort, route.id === 'praise-decide' ? 'high' : effort, `${route.id} effort`);
    if (route.id === 'praise-e2e') continue; // #354 intentionally replaced all 4 E2E candidates; locked in #354 SC1 above
    const now = route.candidates.map(sourceKey);
    // change 1: every gateway Astra source now has the subscription Astra right before it, with the same effort
    route.candidates.forEach((c, i) => {
      if (sourceKey(c).startsWith(ASTRA_GATEWAY)) {
        assert.equal(sourceKey(route.candidates[i - 1] ?? {}), sourceKey(c).replace(ASTRA_GATEWAY, ASTRA_SUB), `${route.id} #${i}`);
        assert.equal(route.candidates[i - 1].agentKind, 'codex', route.id);
      }
    });
    // change 2: undo the Praise Linux move on the old list; dropping the new subscription sources must give it back
    const expected = [...before.filter((k) => !k.startsWith(OPUS_SMALL)), ...before.filter((k) => k.startsWith(OPUS_SMALL))];
    assert.deepEqual(viewBefore346And354(route.id, now).filter((k) => !k.startsWith(ASTRA_SUB)), expected, route.id);
    // nothing else was added: the only new sources are subscription Astra, one per gateway Astra
    assert.equal(now.filter((k) => k.startsWith(ASTRA_SUB)).length, before.filter((k) => k.startsWith(ASTRA_GATEWAY)).length, route.id);
  }
});

test('#337 SC2: Praise Linux Opus is the last source of every route that has it (video-qc-b keeps Gemini last)', () => {
  const routes = [...SPEC.routes, ...VIDEO.routes];
  const withSmall = routes.filter((r) => r.candidates.some((c) => c.model === 'claude-opus-5-5' && c.at === 'Praise Linux'));
  assert.ok(withSmall.length >= 3);
  for (const route of withSmall) {
    const idx = route.candidates.findIndex((c) => c.model === 'claude-opus-5-5' && c.at === 'Praise Linux');
    if (route.id === 'video-qc-b') {
      // video-qc starts on Gemini, so the second checker keeps Gemini as its very last resort (issue table, row qc-b)
      assert.equal(route.candidates.at(-1).model, 'gemini-4-neon');
      assert.equal(idx, route.candidates.length - 2);
      continue;
    }
    assert.equal(idx, route.candidates.length - 1, route.id);
  }
  // no route anywhere carries an overseas model through Cindy AI
  for (const route of routes) {
    for (const c of route.candidates) {
      if (c.providerId === 'xd') assert.doesNotMatch(c.model, /^(anthropic|openai|google|x-ai)\/|claude|gpt|gemini|grok/i, route.id);
    }
  }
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
      ['praise-review-light', 'Light Review'],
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
test('merge keeps Lead Agent verbatim, replaces the old praise-review, adds the other 10; second run is byte-identical', (t) => {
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
  // PraiseZhu/ai-workspace#268: M4 PRO also takes the 7 video-* routes, right after the praise-* ones
  assert.deepEqual(
    stored.routes.slice(0, -1).map((r) => r.id),
    [...ALL_IDS, ...VIDEO_IDS],
  );
  const logic = stored.routes.find((r) => r.id === 'praise-write-logic');
  assert.equal(logic.candidates[0].agentDeviceId, DEV.PC); // the GPT subscription on the PC (#337)
  assert.equal(logic.candidates[1].agentDeviceId, undefined); // the gateway Astra runs on M4 PRO itself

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

// PraiseZhu/ai-workspace#268: video studio routes (`video-*`), never mixed with the PR routes, only on M4 PRO.

const VIDEO_STORED_ON_M4 = () => selectVideoRoutesForDevice(VIDEO, SPEC, 'm4-pro');

// A throwaway repo root holding only the PR definition (and, optionally, a video definition text).
function fakeRepo(t, videoText) {
  const root = tmp(t);
  mkdirSync(join(root, 'sync'));
  writeFileSync(join(root, 'sync', 'model-groups.routes.json'), readFileSync(join(REPO_ROOT, 'sync', 'model-groups.routes.json')));
  if (videoText !== undefined) writeFileSync(join(root, 'sync', 'video-routes.json'), videoText);
  return root;
}

function writeModelGroups(t, routes) {
  const file = join(tmp(t), 'model-groups.json');
  writeFileSync(file, `${JSON.stringify({ routes, hiddenAuto: ['auto:x'] }, null, 2)}\n`);
  return file;
}

const SRC_ROUTE = {
  id: 'src:38fd8c3da9aa0a91022919ef476660cdaf3153d4',
  name: 'GPT-6.2-Sol',
  strategy: 'expiring',
  candidates: [{ agentKind: 'codex', providerId: 'art-cindy', model: 'gpt-6.2-sol', agentDeviceId: DEV['M4 PRO'] }],
};

test('video definition: 7 routes, all video-, every source on the vision-verified list', () => {
  assert.equal(validateVideoRoutesSpec(VIDEO, SPEC), true);
  assert.equal(VIDEO.routeIdPrefix, 'video-');
  assert.deepEqual(VIDEO.routes.map((r) => r.id), VIDEO_IDS);
  assert.deepEqual(
    VIDEO.routes.map((r) => `${r.id}:${r.effort}`),
    ['video-director:high', 'video-story:high', 'video-art:medium', 'video-make:medium', 'video-qc:high', 'video-qc-b:high', 'video-tweak:low'],
  );
  assert.ok(VIDEO.routes.every((r) => r.strategy === 'order'));
  // 2026-12-16 user: the whole video studio runs on M4 PRO only
  assert.deepEqual(VIDEO.devices, { 'm4-pro': 'all' });
  const verified = new Set(VIDEO.visionVerified);
  for (const route of VIDEO.routes) {
    assert.ok(route.note && route.note.length <= 300, `${route.id} note`);
    for (const c of route.candidates) {
      assert.ok(verified.has(`${c.model}@${c.at}`), `${route.id} ${c.model}@${c.at}`);
      assert.notEqual(c.providerId, 'xd', `${route.id} 不放 Cindy AI`);
    }
  }
  // 2026-12-16 user: three.js code rendering replaces Blender
  const make = VIDEO.routes.find((r) => r.id === 'video-make');
  assert.match(make.note, /three\.js/);
  assert.doesNotMatch(make.note, /Blender/);
  // ids never collide with the PR routes
  assert.deepEqual(VIDEO_IDS.filter((id) => ALL_IDS.includes(id)), []);
});

test('video definition: rejects persistent or ultra, an unverified source, a Cindy AI source, a praise- id and a device that does not take every PR route', () => {
  const mutate = (fn) => {
    const v = structuredClone(VIDEO);
    fn(v);
    return () => validateVideoRoutesSpec(v, SPEC);
  };
  assert.throws(mutate((v) => { v.routes[0].effort = 'persistent'; }), /video-director 写了 persistent：持久档只能在开会话时按任务设/);
  assert.throws(mutate((v) => { v.routes[1].effort = 'ultra'; }), /video-story 写了 ultra：持久档只能在开会话时按任务设/);
  assert.throws(mutate((v) => { v.routes[2].candidates[0].effort = 'persistent'; }), /持久档只能在开会话时按任务设/);
  assert.throws(mutate((v) => { v.routes[0].effort = 'huge'; }), /档位未知：huge/);
  // Opus through Antigravity on the PC did not pass the vision test
  assert.throws(
    mutate((v) => { v.routes[1].candidates.push({ agentKind: 'acp', providerId: ANTIGRAVITY, model: 'claude-opus-5-5', at: 'PC' }); }),
    /不在看图通过名单 visionVerified 里：claude-opus-5-5@PC（video-story）/,
  );
  assert.throws(
    mutate((v) => { v.routes[6].candidates.push({ agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-flash:discount', at: 'M4 PRO' }); }),
    /不放 Cindy AI 来源：deepseek\/deepseek-flash:discount@M4 PRO（video-tweak）/,
  );
  assert.throws(mutate((v) => { v.routes[0].candidates[0].at = 'Nowhere'; }), /at 不在 PR 定义的 cindyDevices 里：gpt-6.3-astra@Nowhere/);
  assert.throws(mutate((v) => { delete v.routes[0].candidates[0].at; }), /at 不在 PR 定义的 cindyDevices 里/);
  assert.throws(mutate((v) => { v.routes[0].candidates[0].agentKind = 'gpt'; }), /未知 agentKind gpt/);
  assert.throws(mutate((v) => { v.routes[0].id = 'praise-decide'; }), /视频路由 id 必须以 video- 开头：praise-decide/);
  assert.throws(mutate((v) => { v.routes[1].id = 'video-director'; }), /视频路由 id 重复：video-director/);
  assert.throws(mutate((v) => { v.routeIdPrefix = 'praise-'; }), /routeIdPrefix 必须是 video-/);
  assert.throws(mutate((v) => { v.routes[0].name = ''; }), /路由名为空/);
  assert.throws(mutate((v) => { v.routes[0].note = 'x'.repeat(301); }), /note 超过 300 字：video-director/);
  assert.throws(mutate((v) => { v.routes[0].strategy = 'fastest'; }), /选法未知：video-director=fastest/);
  assert.throws(mutate((v) => { v.routes[0].candidates = []; }), /视频路由没有来源：video-director/);
  // only computers that take every PR route may carry video routes
  for (const name of ['m1-max', 'm2-air', 'praise-playstation', 'praise-cloud', 'bwh-la', 'cindy-cloud']) {
    assert.throws(mutate((v) => { v.devices[name] = 'all'; }), new RegExp(`routes 为 all 的电脑：${name}`), name);
  }
  assert.throws(mutate((v) => { v.devices.nowhere = 'all'; }), /不在 PR 定义的 devices 里：nowhere/);
  assert.throws(mutate((v) => { v.devices['m4-pro'] = ['video-missing']; }), /不存在的视频路由：video-missing/);
  assert.throws(mutate((v) => { v.devices['m4-pro'] = 'some'; }), /只能是 "all" 或路由 id 列表/);
  // a narrower list on M4 PRO is valid
  assert.equal(mutate((v) => { v.devices['m4-pro'] = ['video-qc']; })(), true);
});

test('video definition: video-qc and video-qc-b share no model with the first video-director source', () => {
  const byId = Object.fromEntries(VIDEO.routes.map((r) => [r.id, r]));
  const directorFirst = byId['video-director'].candidates[0].model;
  assert.equal(directorFirst, 'gpt-6.3-astra');
  for (const id of ['video-qc', 'video-qc-b']) {
    assert.equal(byId[id].independentOf, 'video-director', id);
    assert.ok(byId[id].candidates.every((c) => c.model !== directorFirst), id);
  }
  // the second checker starts from a different model than the first one
  assert.equal(byId['video-qc'].candidates[0].model, 'gemini-4-neon');
  assert.equal(byId['video-qc-b'].candidates[0].model, 'claude-opus-5-5');
  // video-qc-b sits right after video-qc
  assert.equal(VIDEO_IDS.indexOf('video-qc-b'), VIDEO_IDS.indexOf('video-qc') + 1);

  const withAstra = structuredClone(VIDEO);
  withAstra.routes.find((r) => r.id === 'video-qc-b').candidates.push(
    { agentKind: 'codex', providerId: 'art-cindy', model: 'gpt-6.3-astra', at: 'M4 PRO' },
  );
  assert.throws(() => validateVideoRoutesSpec(withAstra, SPEC), /video-qc-b 要独立于 video-director，却含它的首选模型 gpt-6.3-astra@M4 PRO/);
  const dangling = structuredClone(VIDEO);
  dangling.routes.find((r) => r.id === 'video-qc').independentOf = 'video-nobody';
  assert.throws(() => validateVideoRoutesSpec(dangling, SPEC), /independentOf 指向的路由不存在：video-qc → video-nobody/);
  // independentOf is a definition-only check and never reaches Cindy
  assert.ok(VIDEO_STORED_ON_M4().every((r) => !('independentOf' in r)));
});

// PraiseZhu/ai-workspace#337 SC3: video sources and efforts, row by row as the issue table lists them
test('#337 SC3: video routes follow the issue table; video-qc and video-qc-b start on different models', () => {
  const SUB = `gpt-6.3-astra@PC/${PC_OPENAI_SUB}`;
  const GW = 'gpt-6.3-astra@M4 PRO/art-cindy';
  const GC = 'claude-opus-5-5@GoogleCloud/anthropic';
  const PL = 'claude-opus-5-5@Praise Linux/anthropic';
  const GEM = `gemini-4-neon@PC/${ANTIGRAVITY}`;
  const TABLE = {
    'video-director': ['high', [SUB, GW, GC, GEM, PL]],
    'video-story': ['high', [GC, SUB, GW, GEM, PL]],
    'video-art': ['medium', [SUB, GW, GEM, GC, PL]],
    'video-make': ['medium', [SUB, GW, GEM, GC, PL]],
    'video-qc': ['high', [GEM, GC, PL]],
    'video-qc-b': ['high', [GC, PL, GEM]],
    'video-tweak': ['low', [GEM, SUB, GW, GC, PL]],
  };
  assert.deepEqual(VIDEO.routes.map((r) => r.id), Object.keys(TABLE));
  for (const route of VIDEO.routes) {
    const [effort, sources] = TABLE[route.id];
    assert.equal(route.effort, effort, route.id);
    assert.deepEqual(route.candidates.map(sourceKey), sources, route.id);
  }
  const byId = Object.fromEntries(VIDEO.routes.map((r) => [r.id, r]));
  assert.notEqual(byId['video-qc'].candidates[0].model, byId['video-qc-b'].candidates[0].model);
  // the subscription Astra is on the vision-verified list (2026-12-18 six-panel test, PR body)
  assert.ok(VIDEO.visionVerified.includes('gpt-6.3-astra@PC'));
});

test('video apply: M4 PRO gets every praise-* then 7 video-*, Lead Agent and src: routes kept after them; second run unchanged', (t) => {
  const file = writeModelGroups(t, [LEAD_AGENT, OLD_REVIEW, SRC_ROUTE]);
  const first = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file] });
  assert.equal(first.device, 'm4-pro');
  assert.deepEqual(first.routes, [...ALL_IDS, ...VIDEO_IDS]);
  assert.deepEqual(first.video, VIDEO_IDS);
  assert.equal(first.videoError, undefined);
  assert.deepEqual(first.results.map((r) => r.action), ['updated']);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(stored.routes.map((r) => r.id), [...ALL_IDS, ...VIDEO_IDS, LEAD_AGENT.id, SRC_ROUTE.id]);
  assert.deepEqual(stored.routes.at(-2), LEAD_AGENT);
  assert.deepEqual(stored.routes.at(-1), SRC_ROUTE);
  assert.deepEqual(stored.hiddenAuto, ['auto:x']);
  const byId = Object.fromEntries(stored.routes.map((r) => [r.id, r]));
  // the gateway Astra runs on M4 PRO itself: no agentDeviceId; the other sources point at their computers
  assert.deepEqual(byId['video-director'], {
    id: 'video-director',
    name: 'Video Director',
    strategy: 'order',
    candidates: [
      { agentKind: 'codex', providerId: PC_OPENAI_SUB, model: 'gpt-6.3-astra', agentDeviceId: DEV.PC },
      { agentKind: 'codex', providerId: 'art-cindy', model: 'gpt-6.3-astra' },
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV.GoogleCloud },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC },
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV['Praise Linux'] },
    ],
    effort: 'high',
    note: VIDEO.routes[0].note,
  });
  assert.deepEqual(
    byId['video-qc-b'].candidates.map((c) => [c.model, c.agentDeviceId]),
    [
      ['claude-opus-5-5', DEV.GoogleCloud],
      ['claude-opus-5-5', DEV['Praise Linux']],
      ['gemini-4-neon', DEV.PC],
    ],
  );
  // the PR routes carry no note
  assert.ok(ALL_IDS.every((id) => !('note' in byId[id])));

  const bytes = readFileSync(file);
  const second = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file] });
  assert.deepEqual(second.results.map((r) => r.action), ['unchanged']);
  assert.equal(readFileSync(file).equals(bytes), true);
  assert.equal(readdirSync(dirname(file)).filter((n) => n.includes('.bak-')).length, 1);
});

test('video apply: praise-* output is byte-identical with or without video-routes.json', (t) => {
  const start = [LEAD_AGENT, OLD_REVIEW, SRC_ROUTE];
  const withVideo = writeModelGroups(t, start);
  const without = writeModelGroups(t, start);
  const res = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [withVideo] });
  assert.deepEqual(res.video, VIDEO_IDS);
  // the real "file missing" path: a repo root that has no sync/video-routes.json
  const absent = applyModelGroups({ repoRoot: fakeRepo(t), device: 'm4-pro', files: [without] });
  assert.equal(absent.video, 'absent');
  assert.deepEqual(absent.routes, ALL_IDS);

  const withText = readFileSync(withVideo, 'utf8');
  const withoutText = readFileSync(without, 'utf8');
  const parsed = JSON.parse(withText);
  const praiseOnly = { ...parsed, routes: parsed.routes.filter((r) => !r.id.startsWith('video-')) };
  // drop the video routes and the two files are the same, byte for byte
  assert.equal(`${JSON.stringify(praiseOnly, null, 2)}\n`, withoutText);
  const praiseJson = (text) => JSON.stringify(JSON.parse(text).routes.filter((r) => r.id.startsWith(PREFIX)), null, 2);
  assert.equal(praiseJson(withText), praiseJson(withoutText));
  // and equal to what the PR-only selection stores on M4 PRO
  assert.equal(praiseJson(withoutText), JSON.stringify(selectRoutesForDevice(SPEC, 'm4-pro'), null, 2));
});

test('video apply: M1 MAX and M3 MAX drop stale video-* copies', (t) => {
  const staleVideo = VIDEO_STORED_ON_M4();
  for (const device of ['m1-max', 'm3max']) {
    const file = writeModelGroups(t, [LEAD_AGENT, ...selectRoutesForDevice(SPEC, 'm3max'), ...staleVideo, SRC_ROUTE]);
    const res = applyModelGroups({ repoRoot: REPO_ROOT, device, files: [file] });
    assert.deepEqual(res.video, [], device);
    assert.deepEqual(res.results.map((r) => r.action), ['updated'], device);
    const ids = JSON.parse(readFileSync(file, 'utf8')).routes.map((r) => r.id);
    assert.deepEqual(ids.filter((id) => id.startsWith('video-')), [], device);
    const expectedPraise = device === 'm3max' ? ALL_IDS : [];
    assert.deepEqual(ids, [...expectedPraise, LEAD_AGENT.id, SRC_ROUTE.id], device);
    assert.deepEqual(selectVideoRoutesForDevice(VIDEO, SPEC, device), [], device);
  }
});

test('video apply: a broken video file still writes praise-*, keeps existing video-*, reports videoError', (t) => {
  const existingVideo = VIDEO_STORED_ON_M4().slice(0, 2);
  const start = [LEAD_AGENT, OLD_REVIEW, ...existingVideo];
  const check = (file, res, pattern) => {
    assert.match(res.videoError, pattern);
    assert.equal(res.video, undefined);
    assert.deepEqual(res.routes, ALL_IDS);
    assert.deepEqual(res.results.map((r) => r.action), ['updated']);
    const stored = JSON.parse(readFileSync(file, 'utf8')).routes;
    assert.deepEqual(stored.map((r) => r.id), [...ALL_IDS, LEAD_AGENT.id, ...existingVideo.map((r) => r.id)]);
    assert.deepEqual(stored.slice(-2), existingVideo);
    assert.equal(stored.find((r) => r.id === 'praise-review').name, 'Review');
  };
  // 1) unreadable JSON
  const brokenRepo = fakeRepo(t, '{ broken');
  const f1 = writeModelGroups(t, start);
  check(f1, applyModelGroups({ repoRoot: brokenRepo, device: 'm4-pro', files: [f1] }), /不是合法 JSON/);
  // 2) valid JSON that fails the checks
  const bad = structuredClone(VIDEO);
  bad.routes[0].effort = 'persistent';
  const f2 = writeModelGroups(t, start);
  check(f2, applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [f2], videoSpec: bad }), /持久档只能在开会话时按任务设/);
  // 2b) a file whose content is JSON null / an array is broken, not "absent"
  for (const text of ['null\n', '[]\n']) {
    const fn = writeModelGroups(t, start);
    check(fn, applyModelGroups({ repoRoot: fakeRepo(t, text), device: 'm4-pro', files: [fn] }), /顶层必须是 JSON 对象/);
  }
  // 2c) video routes that would push the file over Cindy's 32-route limit (11 praise + 7 video + Lead Agent + 15
  // user = 34): praise-* is still written, the existing video-* stay as they are, the run reports videoError
  const userRoutes = Array.from({ length: 15 }, (_, i) => ({ id: `user-${i}`, name: `u${i}`, strategy: 'order', candidates: [] }));
  const f4 = writeModelGroups(t, [LEAD_AGENT, OLD_REVIEW, ...userRoutes, ...existingVideo]);
  const over = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [f4] });
  assert.match(over.videoError, /超过 Cindy 上限 32，这台只更新了 praise-\* 路由/);
  assert.equal(over.video, undefined);
  assert.deepEqual(over.routes, ALL_IDS);
  assert.deepEqual(over.results.map((r) => r.action), ['updated']);
  const crowded = JSON.parse(readFileSync(f4, 'utf8')).routes;
  assert.deepEqual(crowded.map((r) => r.id), [
    ...ALL_IDS,
    LEAD_AGENT.id,
    ...userRoutes.map((r) => r.id),
    ...existingVideo.map((r) => r.id),
  ]);
  assert.equal(crowded.find((r) => r.id === 'praise-review').name, 'Review');
  // a file that is over the limit without any video route still fails loudly, as before
  const full = writeModelGroups(t, Array.from({ length: 30 }, (_, i) => ({ id: `u-${i}`, name: `u${i}`, strategy: 'order', candidates: [] })));
  assert.throws(() => applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [full] }), /超过 Cindy 上限 32/);
  // 3) CLI: says so on stderr, exits 1, the PR routes are written anyway
  const cliRepo = fakeRepo(t, JSON.stringify(bad));
  // real path: the CLI only runs when argv[1] matches its own module URL (macOS tmpdir sits behind a /var symlink)
  const script = join(realpathSync(cliRepo), 'sync', 'apply-model-groups.mjs');
  writeFileSync(script, readFileSync(join(REPO_ROOT, 'sync', 'apply-model-groups.mjs')));
  const f3 = writeModelGroups(t, start);
  const cli = spawnSync(process.execPath, [script, '--device', 'm4-pro', '--file', f3, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: FIXTURE_LV_PATH },
  });
  assert.equal(cli.status, 1, cli.stderr);
  assert.match(cli.stderr, /视频路由定义有误，视频路由未更新：.*持久档只能在开会话时按任务设/);
  assert.match(JSON.parse(cli.stdout).videoError, /持久档/);
  assert.deepEqual(JSON.parse(readFileSync(f3, 'utf8')).routes.map((r) => r.id).slice(0, ALL_IDS.length), ALL_IDS);
});

test('video apply: routes [] removes every video-* route; a missing file leaves them untouched', (t) => {
  const existingVideo = VIDEO_STORED_ON_M4();
  const start = [LEAD_AGENT, ...selectRoutesForDevice(SPEC, 'm4-pro'), ...existingVideo];
  // routes [] = remove them all
  const emptied = writeModelGroups(t, start);
  const res = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [emptied], videoSpec: { ...VIDEO, routes: [] } });
  assert.deepEqual(res.video, []);
  assert.deepEqual(res.results.map((r) => r.action), ['updated']);
  assert.deepEqual(JSON.parse(readFileSync(emptied, 'utf8')).routes.map((r) => r.id), [...ALL_IDS, LEAD_AGENT.id]);
  // no definition file = video routes are not managed at all
  const kept = writeModelGroups(t, start);
  const absent = applyModelGroups({ repoRoot: fakeRepo(t), device: 'm4-pro', files: [kept] });
  assert.equal(absent.video, 'absent');
  const ids = JSON.parse(readFileSync(kept, 'utf8')).routes.map((r) => r.id);
  assert.deepEqual(ids.filter((id) => id.startsWith('video-')), VIDEO_IDS);
  assert.deepEqual(ids, [...ALL_IDS, LEAD_AGENT.id, ...VIDEO_IDS]);
  assert.equal(loadVideoRoutesSpec(fakeRepo(t)), null);
});
