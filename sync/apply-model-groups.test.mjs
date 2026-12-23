// @ts-check
import { createHash } from 'node:crypto';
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
  'US-Google': 'a'.repeat(64),
  'US-Linux': 'b'.repeat(64),
  'SG-Google': 'e'.repeat(64),
  'SG-Cindy': 'f'.repeat(64),
  PC: 'c'.repeat(64),
  'M4 PRO': 'd'.repeat(64),
};
const FAKE_LOCAL_VALUES = {
  owner_ids: { cindy: FAKE_OWNER_ID },
  device_ids: {
    'google-cloud': DEV['US-Google'],
    'bwh-la': DEV['US-Linux'],
    'sg-google': DEV['SG-Google'],
    'sg-cindy': DEV['SG-Cindy'],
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
  'praise-build',
  'praise-decide',
  'praise-write-logic',
  'praise-write-ui',
  'praise-small-logic',
  'praise-small-ui',
  'praise-review',
  'praise-review-agy',
  'praise-review-deep',
  'praise-review-deep-agy',
  'praise-review-light',
  'praise-review-light-agy',
  'praise-e2e',
  'praise-handtest',
  'praise-im',
];
const VIDEO = loadVideoRoutesSpec(REPO_ROOT);
const VIDEO_IDS = [
  'video-lead', 'video-make', 'video-qc', 'video-qc-b',
];

// The user's own route on M3 MAX / M4 PRO, copied as it is stored by Cindy.
const LEAD_AGENT = {
  id: 'ef528ee5-9f70-498c-82a4-b1af2dcb6bc1',
  name: 'Lead Agent',
  strategy: 'cheapest',
  candidates: [
    { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV['US-Linux'] },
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

test('definition: 15 routes, valid against Cindy limits, every device known', () => {
  assert.equal(validateRoutesSpec(SPEC), true);
  assert.deepEqual(
    SPEC.routes.map((r) => r.id),
    ALL_IDS,
  );
  assert.deepEqual(SPEC.claudeAllowedRoutes, ['praise-decide', 'praise-build']);
  assert.deepEqual(Object.keys(SPEC.devices).sort(), [
    'bwh-la',
    'm1-max',
    'm2-air',
    'm3max',
    'm4-pro',
    'praise-cloud',
    'praise-cloud-sg',
    'praise-playstation',
    'sg-cindy',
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

test('routes on M3 MAX: remote sources carry the device id, local ones none; merged, tier, reservePercent, effort kept', () => {
  const routes = selectRoutesForDevice(SPEC, 'm3max');
  assert.deepEqual(
    routes.map((r) => r.id),
    ALL_IDS,
  );
  const byId = Object.fromEntries(routes.map((r) => [r.id, r]));
  assert.deepEqual(byId['praise-decide'], {
    id: 'praise-decide',
    name: 'Decide',
    strategy: 'order',
    candidates: [
      {
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-opus-5-6',
        agentDeviceId: DEV['US-Linux'],
        merged: { id: 'auto:anthropic', model: 'claude-opus-5-6' },
        effort: 'high',
      },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC, effort: 'xhigh' },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'claude-opus-5-5', agentDeviceId: DEV.PC, effort: 'high' },
    ],
    effort: 'xhigh',
    reservePercent: 0,
  });
  assert.deepEqual(byId['praise-write-ui'], {
    id: 'praise-write-ui',
    name: 'Build UI',
    strategy: 'order',
    candidates: [
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC, effort: 'high' },
      { agentKind: 'codex', providerId: PC_OPENAI_SUB, model: 'gpt-6.3-astra', agentDeviceId: DEV.PC, effort: 'high' },
    ],
    effort: 'high',
  });
  // Both UI routes use the same sources at different effort levels.
  assert.deepEqual(byId['praise-small-ui'].candidates, byId['praise-write-ui'].candidates.map(c => ({ ...c, effort: 'medium' })));
  assert.equal(byId['praise-small-ui'].effort, 'medium');
  assert.deepEqual(
    byId['praise-write-logic'].candidates.map((c) => [c.providerId, c.model, c.agentDeviceId]),
    [
      [PC_OPENAI_SUB, 'gpt-6.3-astra', DEV.PC],
    ],
  );
  assert.ok(
    byId['praise-write-logic'].candidates.every((c) => c.providerId !== 'art-cindy'),
    'praise-write-logic 不应含已删除的 art-cindy',
  );
  for (const id of ['praise-write-ui', 'praise-write-logic', 'praise-small-ui', 'praise-small-logic']) {
    assert.ok(byId[id].candidates.every((c) => c.providerId !== 'xd'), `${id} 不应含 Cindy AI 来源`);
  }
  assert.deepEqual(byId['praise-small-logic'].candidates, [...byId['praise-small-ui'].candidates].reverse());
  assert.equal(byId['praise-small-logic'].effort, 'medium');
  // PraiseZhu/ai-workspace#238 SC1: work handed over from WeChat / Feishu runs on Gemini 4 Neon only —
  // no fallback source, so a missing Neon fails loudly instead of silently moving to GPT-6.3 Astra
  assert.deepEqual(byId['praise-im'], {
    id: 'praise-im',
    name: 'IM Neon',
    strategy: 'cheapest',
    candidates: [{ agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC, effort: 'high' }],
    effort: 'high',
  });
  const imSpec = SPEC.routes.find((r) => r.id === 'praise-im');
  assert.ok(imSpec, 'sync/model-groups.routes.json 缺 praise-im');
  assert.ok(!JSON.stringify(imSpec).includes('gpt-6.3-astra'), 'praise-im 不应含 gpt-6.3-astra');
  assert.deepEqual(byId['praise-review'], {
    id: 'praise-review',
    name: 'Review',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'codex', providerId: PC_OPENAI_SUB, model: 'gpt-6.3-astra', agentDeviceId: DEV.PC, effort: 'high' },
      { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-v4.1-flash', tier: 'fallback', effort: 'max' },
    ],
    effort: 'high',
  });
  assert.deepEqual(byId['praise-review-deep'].candidates, byId['praise-review'].candidates.map((c, i) => i ? c : { ...c, effort: 'xhigh' }));
  assert.equal(byId['praise-review-deep'].strategy, 'expiring');
  assert.equal(byId['praise-review-deep'].effort, 'xhigh');
  assert.deepEqual(byId['praise-review-light'], {
    id: 'praise-review-light',
    name: 'Light Review',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'codex', providerId: PC_OPENAI_SUB, model: 'gpt-6.3-astra', agentDeviceId: DEV.PC, effort: 'medium' },
      { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-v4.1-flash', tier: 'fallback', effort: 'max' },
      { agentKind: 'pi', providerId: 'xd', model: 'minimax/minimax-m4-highspeed', tier: 'fallback', effort: 'xhigh' },
    ],
    effort: 'medium',
  });
  assert.equal(byId['praise-e2e'].strategy, 'cheapest');
  assert.equal(byId['praise-handtest'].strategy, 'order');
  assert.equal(byId['praise-write-logic'].strategy, 'order');
  assert.equal(byId['praise-small-logic'].strategy, 'cheapest');
  for (const id of ['praise-write-logic', 'praise-small-logic']) {
    assert.ok(byId[id].candidates.every((c) => c.model !== 'gpt-6.2-sol'));
  }
  const RANK = ['low', 'medium', 'high', 'xhigh', 'max'];
  assert.ok(RANK.indexOf(byId['praise-review-deep'].effort) > RANK.indexOf(byId['praise-review'].effort));
  assert.deepEqual(byId['praise-e2e'], {
    id: 'praise-e2e',
    name: 'E2E',
    strategy: 'cheapest',
    candidates: [
      { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-v4.1-flash', effort: 'high' },
      { agentKind: 'pi', providerId: 'xd', model: 'meta/muse-ember', effort: 'high' },
      { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-flash:discount', effort: 'high' },
      { agentKind: 'pi', providerId: 'xd', model: 'minimax/minimax-m4-highspeed', effort: 'high' },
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
  assert.equal(m4['praise-write-logic'].candidates.length, 1);
  assert.equal(m4['praise-write-logic'].candidates[0].agentDeviceId, DEV.PC);
  assert.equal(m4['praise-write-ui'].candidates[0].agentDeviceId, DEV.PC);
  assert.equal(m4['praise-review'].candidates[1].agentDeviceId, undefined);
  assert.equal(m4['praise-review'].candidates[1].tier, 'fallback');
  // A device that lists a route whose source runs on itself still drops agentDeviceId (spec widened on purpose).
  const widened = structuredClone(SPEC);
  widened.devices['praise-playstation'].routes = ['praise-review', 'praise-review-agy'];
  const pc = selectRoutesForDevice(widened, 'praise-playstation');
  assert.equal(pc[1].candidates.find((c) => c.model === 'gemini-4-neon').agentDeviceId, undefined);
  assert.equal(pc[0].candidates.find((c) => c.model === 'gpt-6.3-astra').agentDeviceId, undefined);
});

const sourceKey = (c) => `${c.model}@${c.at ?? '-'}/${c.providerId}${c.effort ? `:${c.effort}` : ''}`;

test('#380/#429 security invariants: Claude pinned on BUILD and pooled on leads; zero xd Claude; zero art-cindy; at least two distinct sources except IM, GPT-only and legacy QC B', () => {
  const routes = [...SPEC.routes, ...VIDEO.routes];
  for (const { id, candidates } of routes) {
    const distinct = new Set(candidates.map((c) => [c.model, c.providerId, c.at].join('@')));
    if (id === 'video-qc-b') {
      assert.equal(candidates.length, 1, 'Legacy QC B must stop when Muse is unavailable');
    } else {
      assert.ok(distinct.size >= (['praise-im', 'praise-write-logic', 'video-make'].includes(id) ? 1 : 2), id);
    }
    for (const c of candidates) {
      assert.notEqual(c.providerId, 'art-cindy', `${id} must not reference removed art-cindy gateway`);
      if (c.providerId === 'xd') {
        assert.doesNotMatch(c.model, /claude|opus|sonnet|haiku/i, `xd must never serve Claude (${id})`);
        assert.doesNotMatch(c.model, /^(anthropic|openai|google|x-ai)\/|gpt|gemini|grok/i, id);
      }
      const isClaude = c.providerId === 'anthropic' || /claude|opus|sonnet|haiku/i.test(c.model);
      if (id === 'video-lead' || SPEC.claudeAllowedRoutes.includes(id)) {
        if (c.model === 'claude-opus-5-5') {
          assert.equal(id, 'praise-decide');
          assert.deepEqual(c, { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'claude-opus-5-5', at: 'PC', effort: 'high' });
        } else if (isClaude) {
          assert.equal(c.providerId, 'anthropic');
          assert.equal(c.merged, id === 'praise-build' ? undefined : 'auto:anthropic');
        }
      } else {
        assert.equal(isClaude, false, `${id} must not contain Claude`);
      }
    }
  }
  assert.doesNotMatch(VIDEO.visionVerified.join(' '), /claude/i);
});

test('schema extensions: candidate.merged, candidate.tier, route.reservePercent validation and serialization', () => {
  // reservePercent: 0 must be preserved (not dropped as falsy)
  const zeroReserve = structuredClone(SPEC);
  zeroReserve.routes[0].reservePercent = 0;
  assert.equal(validateRoutesSpec(zeroReserve), true);
  assert.equal(selectRoutesForDevice(zeroReserve, 'm4-pro')[0].reservePercent, 0);

  const fullReserve = structuredClone(SPEC);
  fullReserve.routes[0].reservePercent = 100;
  assert.equal(validateRoutesSpec(fullReserve), true);
  assert.equal(selectRoutesForDevice(fullReserve, 'm4-pro')[0].reservePercent, 100);

  for (const bad of [-1, 101, 1.5, '2', NaN, null]) {
    const s = structuredClone(SPEC);
    s.routes[0].reservePercent = bad;
    assert.throws(() => validateRoutesSpec(s), /reservePercent/, `reservePercent=${String(bad)}`);
  }

  // candidate.tier: only primary | secondary | fallback
  for (const good of ['primary', 'secondary', 'fallback']) {
    const s = structuredClone(SPEC);
    s.routes[1].candidates[0].tier = good;
    assert.equal(validateRoutesSpec(s), true);
    assert.equal(selectRoutesForDevice(s, 'm4-pro')[1].candidates[0].tier, good);
  }
  for (const bad of ['tertiary', '', 123, null]) {
    const s = structuredClone(SPEC);
    s.routes[1].candidates[0].tier = bad;
    assert.throws(() => validateRoutesSpec(s), /tier 未知/, `tier=${String(bad)}`);
  }

  // candidate.merged: non-empty string starting with auto:
  for (const bad of ['', 'anthropic', 'auto:', 'auto:   ', 123, null, { id: 'auto:anthropic' }]) {
    const s = structuredClone(SPEC);
    s.routes[1].candidates[0].merged = bad;
    assert.throws(() => validateRoutesSpec(s), /merged 必须是 auto: 开头的非空字符串/, `merged=${JSON.stringify(bad)}`);
  }
  const customMerged = structuredClone(SPEC);
  customMerged.routes[1].candidates[1].merged = 'auto:google';
  assert.equal(validateRoutesSpec(customMerged), true);
  assert.deepEqual(selectRoutesForDevice(customMerged, 'm4-pro')[1].candidates[1].merged, {
    id: 'auto:google',
    model: 'gemini-4-neon',
  });
});

test('claudeAllowedRoutes and Claude guardrails: fail-closed, blocks xd Claude, non-whitelisted routes, and unmerged bypasses', () => {
  // Missing claudeAllowedRoutes is fail-closed (empty set) -> rejects praise-decide's Opus
  const noAllow = structuredClone(SPEC);
  delete noAllow.claudeAllowedRoutes;
  assert.throws(() => validateRoutesSpec(noAllow), /不在 claudeAllowedRoutes 里/);

  // Invalid claudeAllowedRoutes shapes or unknown route ids
  for (const bad of ['praise-decide', null, {}, [123], [''], ['praise-nonexistent']]) {
    const s = structuredClone(SPEC);
    s.claudeAllowedRoutes = bad;
    assert.throws(() => validateRoutesSpec(s), /claudeAllowedRoutes/);
  }

  // xd + Claude is forbidden everywhere, even inside claudeAllowedRoutes
  const xdClaudeInDecide = structuredClone(SPEC);
  xdClaudeInDecide.routes.find(r => r.id === 'praise-decide').candidates.push({
    agentKind: 'cc',
    providerId: 'xd',
    model: 'anthropic/claude-opus-5-5',
  });
  assert.throws(() => validateRoutesSpec(xdClaudeInDecide), /Cindy AI（xd）禁止使用 Claude/);

  const xdClaudeInE2e = structuredClone(SPEC);
  xdClaudeInE2e.routes.find((r) => r.id === 'praise-e2e').candidates.push({
    agentKind: 'pi',
    providerId: 'xd',
    model: 'anthropic/Claude-Sonnet-4',
  });
  assert.throws(() => validateRoutesSpec(xdClaudeInE2e), /Cindy AI（xd）禁止使用 Claude/);

  // Non-whitelisted PR route with anthropic or /claude/i is rejected
  const unallowedAnthropic = structuredClone(SPEC);
  unallowedAnthropic.routes.find(r => r.id === 'praise-write-ui').candidates.push({
    agentKind: 'cc',
    providerId: 'anthropic',
    model: 'claude-opus-5-5',
    at: 'US-Linux',
    merged: 'auto:anthropic',
  });
  assert.throws(() => validateRoutesSpec(unallowedAnthropic), /不在 claudeAllowedRoutes 里/);

  const unallowedAgyClaude = structuredClone(SPEC);
  unallowedAgyClaude.routes.find(r => r.id === 'praise-write-ui').candidates.push({
    agentKind: 'acp',
    providerId: ANTIGRAVITY,
    model: 'claude-opus-5-5',
    at: 'PC',
  });
  assert.throws(() => validateRoutesSpec(unallowedAgyClaude), /不在 claudeAllowedRoutes 里/);

  // Whitelisted route (praise-decide) must NOT bypass auto:anthropic or use another provider
  const unmergedOpus = structuredClone(SPEC);
  delete unmergedOpus.routes.find(r => r.id === 'praise-decide').candidates[0].merged;
  assert.throws(() => validateRoutesSpec(unmergedOpus), /必须走 merged: "auto:anthropic"/);

  const wrongPoolOpus = structuredClone(SPEC);
  wrongPoolOpus.routes.find(r => r.id === 'praise-decide').candidates[0].merged = 'auto:other';
  assert.throws(() => validateRoutesSpec(wrongPoolOpus), /必须走 merged: "auto:anthropic"/);

  const agyClaudeInDecide = structuredClone(SPEC);
  agyClaudeInDecide.routes.find(r => r.id === 'praise-decide').candidates.push({
    agentKind: 'acp',
    providerId: ANTIGRAVITY,
    model: 'claude-opus-5-5',
    at: 'PC',
    merged: 'auto:anthropic',
  });
  assert.throws(() => validateRoutesSpec(agyClaudeInDecide), /Opus 5.5 仅限/);
});

test('domesticOnly: enforces xd + domestic model whitelist in both validateRoutesSpec and selectRoutesForDevice', () => {
  // Non-boolean domesticOnly is rejected in both entry points
  for (const bad of ['true', 1, null, {}]) {
    const s = structuredClone(SPEC);
    s.devices['sg-cindy'].domesticOnly = bad;
    assert.throws(() => validateRoutesSpec(s), /domesticOnly 必须是布尔值/);
    assert.throws(() => selectRoutesForDevice(s, 'sg-cindy'), /domesticOnly 必须是布尔值/);
  }

  // Positive domestic models (including xiaomi/mimo-, z-ai/glm-, tencent/hy- hyphen forms)
  const goodModels = [
    'deepseek/deepseek-v4.1-flash',
    'qwen/qwen4-max',
    'minimax/minimax-m4-highspeed',
    'xiaomi/mimo-v2.6-pro',
    'z-ai/glm-5.4',
    'tencent/hy-2.0-pro',
  ];
  const allGood = structuredClone(SPEC);
  for (const model of goodModels) allGood.modelEfforts[model] ??= ['high'];
  allGood.routes.find((r) => r.id === 'praise-handtest').candidates = goodModels.map((model) => ({
    agentKind: 'cc',
    providerId: 'xd',
    model, effort: 'high',
  }));
  assert.equal(validateRoutesSpec(allGood), true);
  assert.deepEqual(
    selectRoutesForDevice(allGood, 'sg-cindy')[0].candidates.map((c) => c.model),
    goodModels,
  );

  // Negative models on xd (meta/muse-ember, xiaomi/other, openai/..., z-ai/other, tencent/other)
  for (const badModel of ['meta/muse-ember', 'meta/muse-ember-1.1', 'xiaomi/other', 'z-ai/other', 'tencent/other', 'openai/gpt-6.3-astra']) {
    const s = structuredClone(SPEC);
    s.modelEfforts[badModel] ??= ['high'];
    s.routes.find((r) => r.id === 'praise-handtest').candidates = [
      { agentKind: 'cc', providerId: 'xd', model: badModel, effort: 'high' },
    ];
    assert.throws(() => validateRoutesSpec(s), /禁止非国产模型|GPT 只能/, `validate ${badModel}`);
    assert.throws(() => selectRoutesForDevice(s, 'sg-cindy'), /禁止非国产模型/, `select ${badModel}`);
  }

  // Adding praise-e2e (contains meta/muse-ember) to sg-cindy fails both checks
  const withE2e = structuredClone(SPEC);
  withE2e.devices['sg-cindy'].routes = ['praise-handtest', 'praise-e2e'];
  assert.throws(() => validateRoutesSpec(withE2e), /禁止非国产模型：meta\/muse-ember/);
  assert.throws(() => selectRoutesForDevice(withE2e, 'sg-cindy'), /禁止非国产模型：meta\/muse-ember/);

  // Non-xd provider remaining after forbiddenProviders filtering fails both checks
  const withWriteUi = structuredClone(SPEC);
  withWriteUi.devices['sg-cindy'].routes = ['praise-write-ui', 'praise-handtest'];
  assert.throws(() => validateRoutesSpec(withWriteUi), /禁止非 Cindy AI（xd）来源/);
  assert.throws(() => selectRoutesForDevice(withWriteUi, 'sg-cindy'), /禁止非 Cindy AI（xd）来源/);
});

// PraiseZhu/ai-workspace#61 SC2: only the lead hosts keep all routes; SG gateways keep praise-handtest; others get none
test('routes live only on M3 MAX and M4 PRO; US gateways and other personal computers get none; SG-Google and SG-Cindy keep praise-handtest', () => {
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
  for (const name of ['praise-cloud-sg', 'sg-cindy']) {
    assert.deepEqual(
      selectRoutesForDevice(SPEC, name).map((r) => r.id),
      ['praise-handtest'],
      name,
    );
  }
});

// PraiseZhu/ai-workspace#61 SC1: short English display names, ids unchanged
test('display names are the short English set, in definition order', () => {
  assert.deepEqual(
    SPEC.routes.map((r) => [r.id, r.name]),
    [
      ['praise-build', 'BUILD'],
      ['praise-decide', 'Decide'],
      ['praise-write-logic', 'Build Logic'],
      ['praise-write-ui', 'Build UI'],
      ['praise-small-logic', 'Tweak Logic'],
      ['praise-small-ui', 'Tweak UI'],
      ['praise-review', 'Review'],
      ['praise-review-agy', 'Review AGY'],
      ['praise-review-deep', 'Deep Review'],
      ['praise-review-deep-agy', 'Deep Review AGY'],
      ['praise-review-light', 'Light Review'],
      ['praise-review-light-agy', 'Light Review AGY'],
      ['praise-e2e', 'E2E'],
      ['praise-handtest', 'Hands-on'],
      ['praise-im', 'IM Neon'],
    ],
  );
  assert.equal(selectRoutesForDevice(SPEC, 'sg-cindy')[0].name, 'Hands-on');
  assert.equal(selectRoutesForDevice(SPEC, 'praise-cloud-sg')[0].name, 'Hands-on');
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
    candidates: [{ agentKind: 'codex', providerId: 'custom-gateway', model: 'gpt-6.2-sol', agentDeviceId: DEV['M4 PRO'] }],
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
test('SG-Cindy and SG-Google get only praise-handtest with their provider and domestic guardrails', () => {
  const sgCindy = selectRoutesForDevice(SPEC, 'sg-cindy');
  assert.deepEqual(
    sgCindy.map((r) => r.id),
    ['praise-handtest'],
  );
  for (const c of sgCindy.flatMap((r) => r.candidates)) {
    assert.equal(c.providerId, 'xd');
    assert.notEqual(c.providerId, 'anthropic');
    assert.notEqual(c.providerId, ANTIGRAVITY);
  }
  assert.equal(SPEC.devices['sg-cindy'].cindyDevice, 'SG-Cindy');
  assert.equal(SPEC.devices['sg-cindy'].domesticOnly, true);

  const sgGoogle = selectRoutesForDevice(SPEC, 'praise-cloud-sg');
  assert.deepEqual(
    sgGoogle.map((r) => r.id),
    ['praise-handtest'],
  );
  assert.equal(SPEC.devices['praise-cloud-sg'].cindyDevice, 'SG-Google');
  assert.deepEqual(SPEC.devices['praise-cloud-sg'].forbiddenProviders, ['anthropic']);
  // Even if praise-cloud-sg is widened with praise-decide, its forbidden anthropic source is stripped.
  const widened = structuredClone(SPEC);
  widened.devices['praise-cloud-sg'].routes = ['praise-decide', 'praise-handtest'];
  const wide = selectRoutesForDevice(widened, 'praise-cloud-sg');
  assert.deepEqual(
    wide.flatMap((r) => r.candidates).map((c) => c.providerId).filter((p) => p === 'anthropic'),
    [],
  );
  assert.deepEqual(
    wide.find((r) => r.id === 'praise-decide').candidates.map((c) => c.model),
    ['gemini-4-neon'],
  );

  // Remote `at` target guardrails: M3/M4 routes cannot dispatch forbidden providers or non-domestic models to SG hosts.
  const claudeToSgGoogle = structuredClone(SPEC);
  claudeToSgGoogle.routes.find((r) => r.id === 'praise-decide').candidates[0].at = 'SG-Google';
  assert.throws(() => validateRoutesSpec(claudeToSgGoogle), /来源指向设备 SG-Google（praise-cloud-sg），该设备禁止来源 anthropic/);

  const agyToSgCindy = structuredClone(SPEC);
  agyToSgCindy.routes.find((r) => r.id === 'praise-write-ui').candidates[0].at = 'SG-Cindy';
  assert.throws(() => validateRoutesSpec(agyToSgCindy), /来源指向设备 SG-Cindy（sg-cindy），该设备禁止来源/);

  const nonDomesticToSgCindy = structuredClone(SPEC);
  nonDomesticToSgCindy.routes.find((r) => r.id === 'praise-e2e').candidates[1].at = 'SG-Cindy';
  assert.throws(() => validateRoutesSpec(nonDomesticToSgCindy), /来源指向 domesticOnly 设备 SG-Cindy（sg-cindy），禁止非国产模型/);

  const videoToSgCindy = structuredClone(VIDEO);
  videoToSgCindy.visionVerified.push('meta/muse-ember-1.1@SG-Cindy');
  videoToSgCindy.routes[0].candidates.push({
    agentKind: 'pi',
    providerId: 'xd',
    model: 'meta/muse-ember-1.1',
    at: 'SG-Cindy',
  });
  assert.throws(() => validateVideoRoutesSpec(videoToSgCindy, SPEC), /来源指向 domesticOnly 设备 SG-Cindy（sg-cindy），禁止非国产模型/);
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
  assert.equal(review.candidates[0].model, 'gpt-6.3-astra');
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
    selectRoutesForDevice(SPEC, 'sg-cindy'),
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
  const reverseObj = (obj) =>
    Object.fromEntries(
      Object.entries(obj)
        .reverse()
        .map(([k, v]) => [k, v && typeof v === 'object' && !Array.isArray(v) ? reverseObj(v) : v]),
    );
  const reordered = routes.map((r) => reverseObj({ ...r, candidates: r.candidates.map(reverseObj) }));
  const text = JSON.stringify({ routes: [...reordered, LEAD_AGENT] });
  const out = renderModelGroupsText(text, routes, PREFIX);
  assert.equal(out.changed, false);
  assert.equal(out.text, text);
});

// 2026-12-12 user request: M3 MAX copies M4 PRO 100%, including the strategy of the auto-merged Anthropic route.
test('auto-merged route strategy: only M3 MAX and M4 PRO get it; set once, other auto: keys kept, second run unchanged', () => {
  assert.deepEqual(SPEC.autoStrategy, { 'auto:anthropic': 'cheapest' });
  for (const dev of ['m3max', 'm4-pro']) assert.deepEqual(selectAutoStrategyForDevice(SPEC, dev), { 'auto:anthropic': 'cheapest' });
  for (const dev of ['m1-max', 'm2-air', 'praise-playstation', 'praise-cloud', 'bwh-la', 'praise-cloud-sg', 'sg-cindy']) {
    assert.equal(selectAutoStrategyForDevice(SPEC, dev), null);
  }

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
  // PraiseZhu/ai-workspace#268: M4 PRO also takes the 4 video-* routes before IM
  assert.deepEqual(
    stored.routes.slice(0, -1).map((r) => r.id),
    [...ALL_IDS.slice(0, -1), ...VIDEO_IDS, 'praise-im'],
  );
  const logic = stored.routes.find((r) => r.id === 'praise-write-logic');
  assert.equal(logic.candidates.length, 1);
  assert.equal(logic.candidates[0].agentDeviceId, DEV.PC); // the GPT subscription on the PC (#337)
  assert.ok(logic.candidates.every((c) => c.providerId !== 'art-cindy'));
  const qcB = stored.routes.find((r) => r.id === 'video-qc');
  assert.equal(qcB.candidates[1].agentDeviceId, undefined); // meta/muse-ember-1.1 runs on M4 PRO itself

  const broken = join(ownerDir, 'model-groups.json');
  writeFileSync(broken, '{ broken');
  const again = applyHarnessLive({ repoRoot: REPO_ROOT, homeDir: home, aiAgentDir, platform: 'linux', device: 'm4-pro' });
  assert.match(again.modelGroups.error, /不是合法 JSON/);
  assert.equal(readFileSync(broken, 'utf8'), '{ broken');
});

test('CindyCloud over SSH: read script finds owner dirs, write script backs up then replaces', (t) => {
  const root = tmp(t);
  const [cc] = MODEL_GROUPS_ONLY_DEVICES;
  assert.ok(cc);
  const dev = { ...cc, id: 'sg-cindy', configDirs: [join(root, 'Cindy'), join(root, 'CindyGlobal')] };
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

  const routes = selectRoutesForDevice(SPEC, 'sg-cindy');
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
  /** @type {(script:string, options?:{input?:string}) => Promise<{stdout:string,stderr:string,ok:boolean}>} */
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
  const dev = { ...MODEL_GROUPS_ONLY_DEVICES[0], id: 'sg-cindy', configDirs: [join(root, 'Cindy')] };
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
    'US-Google': '<device-id:google-cloud>',
    'US-Linux': '<device-id:bwh-la>',
    'SG-Google': '<device-id:sg-google>',
    'SG-Cindy': '<device-id:sg-cindy>',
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
  candidates: [{ agentKind: 'codex', providerId: 'custom-gateway', model: 'gpt-6.2-sol', agentDeviceId: DEV['M4 PRO'] }],
};

test('video definition: 4 routes, all video-, every source on the vision-verified list', () => {
  assert.equal(validateVideoRoutesSpec(VIDEO, SPEC), true);
  assert.equal(VIDEO.routeIdPrefix, 'video-');
  assert.deepEqual(VIDEO.routes.map((r) => r.id), VIDEO_IDS);
  assert.deepEqual(VIDEO.routes.map(r => r.name), ['🎬 Film · Director', '🎬 Film · Shoot', '🎬 Film · QC', '🎬 Film · QC B']);
  assert.deepEqual(
    VIDEO.routes.map((r) => `${r.id}:${r.effort}`),
    ['video-lead:xhigh', 'video-make:medium', 'video-qc:high', 'video-qc-b:xhigh'],
  );
  assert.ok(VIDEO.routes.every((r) => r.strategy === 'order'));
  // 2026-12-16 user: the whole video studio runs on M4 PRO only
  assert.deepEqual(VIDEO.devices, { 'm4-pro': 'all' });
  const verified = new Set(VIDEO.visionVerified);
  for (const expected of ['gemini-helium@PC', 'meta/muse-ember-1.1@M4 PRO', 'qwen/qwen4-35b-a3b@M4 PRO']) {
    assert.ok(verified.has(expected), `visionVerified missing ${expected}`);
  }
  for (const route of VIDEO.routes) {
    assert.ok(route.note && route.note.length <= 300, `${route.id} note`);
    for (const c of route.candidates) {
      if (route.id === 'video-lead' && c.agentKind === 'cc') continue;
      assert.ok(verified.has(`${c.model}@${c.at}`), `${route.id} ${c.model}@${c.at}`);
      assert.notEqual(c.providerId, 'anthropic', `${route.id} must not use anthropic`);
      assert.doesNotMatch(c.model, /claude/i, `${route.id} must not use Claude`);
    }
  }
  // 2026-12-16 user: three.js code rendering replaces Blender
  const make = VIDEO.routes.find((r) => r.id === 'video-make');
  assert.match(make.note, /three\.js/);
  assert.doesNotMatch(make.note, /Blender/);
  // ids never collide with the PR routes
  assert.deepEqual(VIDEO_IDS.filter((id) => ALL_IDS.includes(id)), []);
});

test('video definition: allows any non-Claude xd source listed in visionVerified, rejects unverified xd or any Claude/anthropic', () => {
  // Non-Claude xd source in visionVerified is accepted
  const withVerifiedXd = structuredClone(VIDEO);
  withVerifiedXd.visionVerified.push('xiaomi/mimo-v2.6-pro@M4 PRO');
  withVerifiedXd.routes.find((r) => r.id === 'video-qc').candidates[1].model = 'xiaomi/mimo-v2.6-pro';
  withVerifiedXd.routes.find(r => r.id === 'video-qc').candidates[1].effort = 'high';
  assert.equal(validateVideoRoutesSpec(withVerifiedXd, SPEC), true);

  // Unverified xd source is rejected
  const withUnverifiedXd = structuredClone(VIDEO);
  withUnverifiedXd.routes.find((r) => r.id === 'video-make').candidates.push({
    agentKind: 'pi',
    providerId: 'xd',
    model: 'deepseek/deepseek-flash:discount',
    at: 'M4 PRO',
  });
  assert.throws(
    () => validateVideoRoutesSpec(withUnverifiedXd, SPEC),
    /不在看图通过名单 visionVerified 里：deepseek\/deepseek-flash:discount@M4 PRO（video-make）/,
  );

  // xd + Claude is rejected even when listed in visionVerified
  const withXdClaude = structuredClone(VIDEO);
  withXdClaude.visionVerified.push('anthropic/claude-opus-5-5@M4 PRO');
  withXdClaude.routes.find((r) => r.id === 'video-qc').candidates.push({
    agentKind: 'pi',
    providerId: 'xd',
    model: 'anthropic/claude-opus-5-5',
    at: 'M4 PRO',
  });
  assert.throws(() => validateVideoRoutesSpec(withXdClaude, SPEC), /Cindy AI（xd）禁止使用 Claude/);

  // anthropic provider or /claude/i model is rejected in video routes even when listed in visionVerified
  const withAnthropic = structuredClone(VIDEO);
  withAnthropic.visionVerified.push('claude-opus-5-5@US-Linux');
  withAnthropic.routes.find(r => r.id === 'video-make').candidates.push({
    agentKind: 'cc',
    providerId: 'anthropic',
    model: 'claude-opus-5-5',
    at: 'US-Linux',
    merged: 'auto:anthropic',
  });
  assert.throws(() => validateVideoRoutesSpec(withAnthropic, SPEC), /视频路由禁止使用 Claude \/ anthropic/);

  const withAgyClaude = structuredClone(VIDEO);
  withAgyClaude.visionVerified.push('claude-opus-5-5@PC');
  withAgyClaude.routes.find(r => r.id === 'video-qc').candidates.push({
    agentKind: 'acp',
    providerId: ANTIGRAVITY,
    model: 'claude-opus-5-5',
    at: 'PC',
  });
  assert.throws(() => validateVideoRoutesSpec(withAgyClaude, SPEC), /视频路由禁止使用 Claude \/ anthropic/);

  assert.equal(VIDEO.routes.find(r => r.id === 'video-lead').reservePercent, 0);
  // merged / tier / reservePercent validation on video routes
  const badVideoTier = structuredClone(VIDEO);
  badVideoTier.routes.find(r => r.id === 'video-make').candidates[0].tier = 'bogus';
  assert.throws(() => validateVideoRoutesSpec(badVideoTier, SPEC), /tier 未知/);

  const badVideoMerged = structuredClone(VIDEO);
  badVideoMerged.routes.find(r => r.id === 'video-make').candidates[0].merged = 'not-auto';
  assert.throws(() => validateVideoRoutesSpec(badVideoMerged, SPEC), /merged 必须是 auto: 开头的非空字符串/);

  const badVideoReserve = structuredClone(VIDEO);
  badVideoReserve.routes.find(r => r.id === 'video-make').reservePercent = 101;
  assert.throws(() => validateVideoRoutesSpec(badVideoReserve, SPEC), /reservePercent/);
});

test('video definition: rejects persistent or ultra, an unverified source, a praise- id and a device that does not take every PR route', () => {
  const mutate = (fn) => {
    const v = structuredClone(VIDEO);
    fn(v);
    return () => validateVideoRoutesSpec(v, SPEC);
  };
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-make').effort = 'persistent'; }), /video-make 写了 persistent：持久档只能在开会话时按任务设/);
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-qc').effort = 'ultra'; }), /video-qc 写了 ultra：持久档只能在开会话时按任务设/);
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-lead').candidates[0].effort = 'persistent'; }), /持久档只能在开会话时按任务设/);
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-make').effort = 'huge'; }), /档位未知：huge/);
  assert.throws(
    mutate((v) => { v.routes.find(r => r.id === 'video-qc').candidates.push({ agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-carbon', at: 'PC' }); }),
    /不在看图通过名单 visionVerified 里：gemini-4-carbon@PC（video-qc）/,
  );
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-make').candidates[0].at = 'Nowhere'; }), /at 不在 PR 定义的 cindyDevices 里：gemini-4-neon@Nowhere/);
  assert.throws(mutate((v) => { delete v.routes.find(r => r.id === 'video-make').candidates[0].at; }), /at 不在 PR 定义的 cindyDevices 里/);
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-make').candidates[0].agentKind = 'gpt'; }), /未知 agentKind gpt/);
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-make').id = 'praise-decide'; }), /视频路由 id 必须以 video- 开头：praise-decide/);
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-qc').id = 'video-make'; }), /视频路由 id 重复：video-make/);
  assert.throws(mutate((v) => { v.routeIdPrefix = 'praise-'; }), /routeIdPrefix 必须是 video-/);
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-make').name = ''; }), /路由名为空/);
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-make').note = 'x'.repeat(301); }), /note 超过 300 字：video-make/);
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-make').strategy = 'fastest'; }), /选法未知：video-make=fastest/);
  assert.throws(mutate((v) => { v.routes.find(r => r.id === 'video-make').candidates = []; }), /视频路由没有来源：video-make/);
  // only computers that take every PR route may carry video routes
  for (const name of ['m1-max', 'm2-air', 'praise-playstation', 'praise-cloud', 'bwh-la', 'praise-cloud-sg', 'sg-cindy']) {
    assert.throws(mutate((v) => { v.devices[name] = 'all'; }), new RegExp(`routes 为 all 的电脑：${name}`), name);
  }
  assert.throws(mutate((v) => { v.devices.nowhere = 'all'; }), /不在 PR 定义的 devices 里：nowhere/);
  assert.throws(mutate((v) => { v.devices['m4-pro'] = ['video-missing']; }), /不存在的视频路由：video-missing/);
  assert.throws(mutate((v) => { v.devices['m4-pro'] = 'some'; }), /只能是 "all" 或路由 id 列表/);
  // a narrower list on M4 PRO is valid
  assert.equal(mutate((v) => { v.devices['m4-pro'] = ['video-qc']; })(), true);
});

test('video definition: QC routes share no model with the first video-make source', () => {
  const byId = Object.fromEntries(VIDEO.routes.map((r) => [r.id, r]));
  const directorFirst = byId['video-make'].candidates[0].model;
  assert.equal(directorFirst, 'gemini-4-neon');
  for (const id of ['video-qc', 'video-qc-b']) {
    assert.equal(byId[id].independentOf, 'video-make', id);
    assert.ok(byId[id].candidates.every((c) => c.model !== directorFirst), id);
  }
  assert.equal(byId['video-qc'].candidates[1].model, 'meta/muse-ember-1.1');

  const withNeon = structuredClone(VIDEO);
  withNeon.routes.find((r) => r.id === 'video-qc').candidates.push(
    { ...byId['video-make'].candidates[0] },
  );
  assert.throws(() => validateVideoRoutesSpec(withNeon, SPEC), /video-qc 要独立于 video-make，却含它的首选模型 gemini-4-neon@PC/);
  const dangling = structuredClone(VIDEO);
  dangling.routes.find((r) => r.id === 'video-qc').independentOf = 'video-nobody';
  assert.throws(() => validateVideoRoutesSpec(dangling, SPEC), /independentOf 指向的路由不存在：video-qc → video-nobody/);
  // independentOf is a definition-only check and never reaches Cindy
  assert.ok(VIDEO_STORED_ON_M4().every((r) => !('independentOf' in r)));
});

test('#478 video routes table', () => {
  const SUB = `gpt-6.3-astra@PC/${PC_OPENAI_SUB}`;
  const EMBER = 'meta/muse-ember-1.1@M4 PRO/xd';
  const NEON = `gemini-4-neon@PC/${ANTIGRAVITY}`;
  const HELIUM = `gemini-helium@PC/${ANTIGRAVITY}`;
  const TABLE = {
    'video-lead': ['xhigh', [SUB + ':xhigh', 'claude-opus-5-6@US-Linux/anthropic:high']],
    'video-make': ['medium', [NEON + ':medium']],
    'video-qc': ['high', [`${HELIUM}:xhigh`, `${EMBER}:max`]],
    'video-qc-b': ['xhigh', [EMBER]],
  };
  assert.deepEqual(VIDEO.routes.map((r) => r.id), Object.keys(TABLE));
  for (const route of VIDEO.routes) {
    const [effort, sources] = TABLE[route.id];
    assert.equal(route.effort, effort, route.id);
    assert.deepEqual(route.candidates.map(sourceKey), sources, route.id);
  }
  const byId = Object.fromEntries(VIDEO.routes.map((r) => [r.id, r]));
  assert.ok(
    byId['video-make'].candidates.every((c) => c.providerId !== 'art-cindy'),
    'video-make 不应含已删除的 art-cindy',
  );
  for (const patch of [{ providerId: 'other' }, { at: 'M4 PRO' }, { merged: 'auto:other' }]) {
    const bad = structuredClone(VIDEO);
    Object.assign(bad.routes.find(r => r.id === 'video-lead').candidates[0], patch);
    assert.throws(() => validateVideoRoutesSpec(bad, SPEC), /指定订阅/);
  }
  assert.ok(VIDEO.visionVerified.includes('gpt-6.3-astra@PC'));
  assert.ok(VIDEO.visionVerified.includes('gemini-helium@PC'));
  assert.ok(VIDEO.visionVerified.includes('meta/muse-ember-1.1@M4 PRO'));
});

test('video apply: M4 PRO gets 4 video-* before IM, Lead Agent and src: routes kept after them; second run unchanged', (t) => {
  const file = writeModelGroups(t, [LEAD_AGENT, OLD_REVIEW, SRC_ROUTE]);
  const first = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file] });
  assert.equal(first.device, 'm4-pro');
  assert.deepEqual(first.routes, [...ALL_IDS.slice(0, -1), ...VIDEO_IDS, 'praise-im']);
  assert.deepEqual(first.video, VIDEO_IDS);
  assert.equal(first.videoError, undefined);
  assert.deepEqual(first.results.map((r) => r.action), ['updated']);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(stored.routes.map((r) => r.id), [...ALL_IDS.slice(0, -1), ...VIDEO_IDS, 'praise-im', LEAD_AGENT.id, SRC_ROUTE.id]);
  assert.deepEqual(stored.routes.at(-2), LEAD_AGENT);
  assert.deepEqual(stored.routes.at(-1), SRC_ROUTE);
  assert.deepEqual(stored.hiddenAuto, ['auto:x']);
  const byId = Object.fromEntries(stored.routes.map((r) => [r.id, r]));
  // video-make uses PC subscription sources; M4 PRO local xd sources (e.g. video-qc) omit agentDeviceId below
  assert.deepEqual(byId['video-make'], {
    id: 'video-make',
    name: '🎬 Film · Shoot',
    strategy: 'order',
    candidates: [
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC, effort: 'medium' },
    ],
    effort: 'medium',
    note: VIDEO.routes.find(r => r.id === 'video-make').note,
  });
  assert.deepEqual(byId['video-qc-b'], {
    id: 'video-qc-b',
    name: '🎬 Film · QC B',
    note: '只给在制旧片的第二位验片员用，旧片全部收尾后删除',
    strategy: 'order',
    effort: 'xhigh',
    candidates: [{ agentKind: 'pi', providerId: 'xd', model: 'meta/muse-ember-1.1' }],
  });

  assert.deepEqual(
    byId['video-qc'].candidates.map((c) => [c.model, c.agentDeviceId]),
    [
      ['gemini-helium', DEV.PC],
      ['meta/muse-ember-1.1', undefined],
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
  // One route over the limit when all video routes are installed.
  const userRoutes = Array.from({ length: 32 - ALL_IDS.length - VIDEO_IDS.length }, (_, i) => ({ id: `user-${i}`, name: `u${i}`, strategy: 'order', candidates: [] }));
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

test('#510 BUILD pins Opus to US-Google and keeps Carbon as the only backup', () => {
  for (const device of ['m3max', 'm4-pro']) {
    const build = selectRoutesForDevice(SPEC, device).find(r => r.id === 'praise-build');
    assert.equal(build.strategy, 'order');
    assert.deepEqual(build.candidates, [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-6', agentDeviceId: DEV['US-Google'], effort: 'xhigh' },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-carbon', agentDeviceId: DEV.PC, effort: 'high' },
    ]);
  }
});

test('#510 reject pooled, misplaced or impersonated BUILD Claude sources', () => {
  for (const patch of [
    { merged: 'auto:anthropic' }, { merged: 'auto:other' }, { at: 'US-Linux' }, { at: undefined },
    { providerId: ANTIGRAVITY }, { agentKind: 'acp' }, { model: 'claude-sonnet' }, { providerId: 'xd' },
  ]) {
    const spec = structuredClone(SPEC);
    Object.assign(spec.routes.find(r => r.id === 'praise-build').candidates[0], patch);
    assert.throws(() => validateRoutesSpec(spec), patch.providerId === 'xd' ? /xd.*禁止使用 Claude/ : /praise-build.*US-Google/);
  }
});

test('#469 BUILD 和主控额度、两侧审查及订阅限制', () => {
  const byId = Object.fromEntries(SPEC.routes.map(r => [r.id, r]));
  const build = byId['praise-build'];
  assert.deepEqual(build.candidates.map(c => c.model), ['claude-opus-5-6', 'gemini-4-carbon']);
  assert.equal(build.reservePercent, 0);
  assert.equal(byId['praise-decide'].reservePercent, 0);
  assert.equal(byId['praise-decide'].candidates[0].model, 'claude-opus-5-6');
  assert.equal(byId['praise-write-logic'].candidates.length, 1);
  for (const r of SPEC.routes.filter(r => r.id.startsWith('praise-review'))) {
    const [primary, ...backup] = r.candidates;
    if (r.id.startsWith('praise-review-light')) assert.equal(primary.effort ?? r.effort, 'medium', r.id);
    assert.equal(primary.agentKind, r.id.endsWith('-agy') ? 'acp' : 'codex');
    assert.ok(backup.length && backup.every(c => c.agentKind === 'pi' && c.providerId === 'xd' && c.tier === 'fallback'));
  }
  const bad = structuredClone(SPEC);
  bad.claudeAllowedRoutes.push('praise-review');
  assert.throws(() => validateRoutesSpec(bad), /claudeAllowedRoutes/);
  const other = structuredClone(SPEC);
  other.routes.find(r => r.id === 'praise-write-logic').candidates[0].providerId = 'another';
  assert.throws(() => validateRoutesSpec(other), /指定订阅/);
});

test('#469 两台目标设备其余六条路由还原隐式强度后与集成基线逐字节一致', () => {
  // f3869ca1 用相同脱敏设备映射和 renderModelGroupsText 生成。
  const original = ['praise-write-ui', 'praise-small-ui', 'praise-small-logic',
    'praise-im', 'praise-e2e', 'praise-handtest'];
  for (const device of ['m3max', 'm4-pro']) {
    // 还原基线顺序再比对字节，选择器顺序另有断言。
    const stored = selectRoutesForDevice(SPEC, device);
    const routes = original.map(id => stored.find(r => r.id === id));
    for (const route of routes) for (const c of route.candidates) {
      assert.equal(c.effort, route.effort);
      delete c.effort;
    }
    const { text } = renderModelGroupsText(null, routes, PREFIX);
    assert.equal(createHash('sha256').update(text).digest('hex'),
      'c3ec9e0749b23bdc470024241ba15da78147a34d26a3fd57fbb33bd139ab22d5', device);
  }
});

test('#516 Opus 5.5 is restricted to the direct Antigravity lead', () => {
  const opus = SPEC.routes.find(r => r.id === 'praise-decide').candidates[2];
  for (const { id } of SPEC.routes) {
    if (id === 'praise-decide') continue;
    const copy = structuredClone(SPEC);
    copy.routes.find(r => r.id === id).candidates.unshift(opus);
    assert.throws(() => validateRoutesSpec(copy), /Claude|Opus/, id);
  }
  for (const patch of [{ effort: 'medium' }, { at: 'M4 PRO' }, { agentKind: 'cc' }, { providerId: 'other' }]) {
    const copy = structuredClone(SPEC);
    Object.assign(copy.routes.find(r => r.id === 'praise-decide').candidates[2], patch);
    assert.throws(() => validateRoutesSpec(copy), /Opus 5.5/);
  }
});

test('#521 禁止非法强度、隐式强度与 GPT 担任 BUILD 或 PR 主控', () => {
  for (const id of ['praise-build', 'praise-review-light', 'praise-review-light-agy']) {
    for (const explicit of [true, false]) {
      const spec = structuredClone(SPEC);
      const route = spec.routes.find(r => r.id === id);
      route.effort = 'xhigh';
      if (explicit) route.candidates[1].effort = 'xhigh';
      else delete route.candidates[1].effort;
      assert.throws(() => validateRoutesSpec(spec), /不支持强度/);
    }
  }
  for (const id of ['praise-build', 'praise-decide']) {
    const spec = structuredClone(SPEC);
    spec.routes.find(r => r.id === id).candidates.push(spec.routes.find(r => r.id === 'praise-write-logic').candidates[0]);
    assert.throws(() => validateRoutesSpec(spec), /禁止 GPT/);
  }
  const spec = structuredClone(SPEC);
  delete spec.routes.find(r => r.id === 'praise-write-ui').candidates[0].effort;
  assert.throws(() => validateRoutesSpec(spec), /单独写明强度/);
});
