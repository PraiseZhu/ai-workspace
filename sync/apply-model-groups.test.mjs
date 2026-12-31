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
  candidateEfforts,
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
  verifyModelGroups,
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
const ADDABLE = ALL_IDS;
const PC_IDS = ALL_IDS.filter((id) => !['praise-build', 'praise-decide'].includes(id));
const VIDEO = loadVideoRoutesSpec(REPO_ROOT);
const VIDEO_IDS = [
  'video-lead', 'video-make', 'video-qc', 'video-qc-b', 'video-qc-q',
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
        model: 'claude-opus-5-5',
        agentDeviceId: DEV['US-Linux'],
        merged: { id: 'auto:anthropic', model: 'claude-opus-5-5' },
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
      { agentKind: 'codex', providerId: PC_OPENAI_SUB, model: 'gpt-6.3-astra', agentDeviceId: DEV.PC, effort: 'medium' },
    ],
    effort: 'high',
  });
  // Both UI routes use the same sources at different effort levels.
  assert.deepEqual(byId['praise-small-ui'].candidates, byId['praise-write-ui'].candidates.map(c => ({ ...c, effort: 'medium' })));
  assert.equal(byId['praise-small-ui'].effort, 'medium');
  assert.deepEqual(byId['praise-write-logic'], {
    id: 'praise-write-logic',
    name: 'Build Logic',
    strategy: 'order',
    candidates: [
      { agentKind: 'codex', providerId: PC_OPENAI_SUB, model: 'gpt-6.3-astra', agentDeviceId: DEV.PC, effort: 'medium' },
    ],
    effort: 'medium',
  });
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
  assert.equal(m4['praise-review-light'].candidates[1].agentDeviceId, undefined);
  assert.equal(m4['praise-review-light'].candidates[1].tier, 'fallback');
  // A device that lists a route whose source runs on itself still drops agentDeviceId (spec widened on purpose).
  const widened = structuredClone(SPEC);
  widened.devices['praise-playstation'].routes = ['praise-review', 'praise-review-agy'];
  const pc = selectRoutesForDevice(widened, 'praise-playstation');
  assert.equal(pc[1].candidates.find((c) => c.model === 'gemini-4-neon').agentDeviceId, undefined);
  assert.equal(pc[0].candidates.find((c) => c.model === 'gpt-6.3-astra').agentDeviceId, undefined);
});

const sourceKey = (c) => `${c.model}@${c.at ?? '-'}/${c.providerId}${c.effort ? `:${c.effort}` : ''}`;

test('#380/#429 security invariants: Claude pinned on BUILD and explicit on leads; zero xd Claude; zero art-cindy; at least two distinct sources except IM, GPT-only and legacy QC B', () => {
  const routes = [...SPEC.routes, ...VIDEO.routes];
  for (const { id, candidates } of routes) {
    const distinct = new Set(candidates.map((c) => [c.model, c.providerId, c.at].join('@')));
    if (id === 'video-qc-q') {
      assert.deepEqual(candidates.map(sourceKey), ['qwen/qwen4-35b-a3b@M4 PRO/xd:xhigh']);
      assert.equal(candidates[0].agentKind, 'pi');
    } else if (id === 'video-qc-b') {
      assert.equal(candidates.length, 1, 'Legacy QC B must stop when Muse is unavailable');
    } else {
      assert.ok(distinct.size >= (['praise-review', 'praise-review-agy', 'praise-review-deep', 'praise-review-deep-agy', 'praise-im', 'praise-write-logic', 'video-lead', 'video-make'].includes(id) ? 1 : 2), id);
    }
    for (const c of candidates) {
      assert.notEqual(c.providerId, 'art-cindy', `${id} must not reference removed art-cindy gateway`);
      if (c.providerId === 'xd') {
        assert.doesNotMatch(c.model, /claude|opus|sonnet|haiku/i, `xd must never serve Claude (${id})`);
        assert.doesNotMatch(c.model, /^(anthropic|openai|google|x-ai)\/|gpt|gemini|grok/i, id);
      }
      const isClaude = c.providerId === 'anthropic' || /claude|opus|sonnet|haiku/i.test(c.model);
      if (SPEC.claudeAllowedRoutes.includes(id)) {
        if (c.agentKind === 'acp' && c.model === 'claude-opus-5-5') {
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
  fullReserve.routes[2].reservePercent = 100;
  assert.equal(validateRoutesSpec(fullReserve), true);
  assert.equal(selectRoutesForDevice(fullReserve, 'm4-pro')[2].reservePercent, 100);

  for (const bad of [-1, 101, 1.5, '2', NaN, null]) {
    const s = structuredClone(SPEC);
    s.routes[0].reservePercent = bad;
    assert.throws(() => validateRoutesSpec(s), /reservePercent/, `reservePercent=${String(bad)}`);
  }

  // candidate.tier: only primary | secondary | fallback
  for (const good of ['primary', 'secondary', 'fallback']) {
    const s = structuredClone(SPEC);
    s.routes[2].candidates[0].tier = good;
    assert.equal(validateRoutesSpec(s), true);
    assert.equal(selectRoutesForDevice(s, 'm4-pro')[2].candidates[0].tier, good);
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
  assert.throws(() => validateRoutesSpec(customMerged), /禁止隐式合并/);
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

  // The lead must retain the designated pool.
  const unmergedOpus = structuredClone(SPEC);
  delete unmergedOpus.routes.find(r => r.id === 'praise-decide').candidates[0].merged;
  assert.throws(() => validateRoutesSpec(unmergedOpus), /主控保留合并池/);

  const wrongPoolOpus = structuredClone(SPEC);
  wrongPoolOpus.routes.find(r => r.id === 'praise-decide').candidates[0].merged = 'auto:other';
  assert.throws(() => validateRoutesSpec(wrongPoolOpus), /禁止隐式合并/);

  const agyClaudeInDecide = structuredClone(SPEC);
  agyClaudeInDecide.routes.find(r => r.id === 'praise-decide').candidates.push({
    agentKind: 'acp',
    providerId: ANTIGRAVITY,
    model: 'claude-opus-5-5',
    at: 'PC',
    merged: 'auto:anthropic',
  });
  assert.throws(() => validateRoutesSpec(agyClaudeInDecide), /禁止隐式合并/);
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

// PraiseZhu/ai-workspace#61 SC2 & #642 SC1: lead hosts keep all routes; PC keeps all non-Claude praise-* routes;
// SG gateways keep praise-handtest; other devices keep none.
test('routes live on M3 MAX and M4 PRO (all), PC (non-Claude praise-*), SG gateways (praise-handtest), and none on other devices', () => {
  for (const name of ['m3max', 'm4-pro']) {
    assert.deepEqual(
      selectRoutesForDevice(SPEC, name).map((r) => r.id),
      ALL_IDS,
      name,
    );
  }
  const pcRoutes = selectRoutesForDevice(SPEC, 'praise-playstation');
  assert.deepEqual(
    pcRoutes.map((r) => r.id),
    PC_IDS,
    'praise-playstation',
  );
  for (const excluded of ['praise-build', 'praise-decide', ...VIDEO_IDS]) {
    assert.equal(pcRoutes.some((r) => r.id === excluded), false, `PC 不得包含 ${excluded}`);
  }
  assert.deepEqual(selectVideoRoutesForDevice(VIDEO, SPEC, 'praise-playstation'), []);
  assert.equal(selectAutoStrategyForDevice(SPEC, 'praise-playstation'), null);
  for (const route of pcRoutes) {
    assert.equal(route.id.startsWith('praise-'), true, route.id);
    for (const c of route.candidates) {
      assert.equal(c.providerId === 'anthropic' || /claude/i.test(c.model), false, `${route.id} 不得含 Claude`);
      assert.equal(c.agentDeviceId, undefined, `${route.id} 在 PC 本机来源不应带 agentDeviceId`);
    }
  }
  for (const name of ['m1-max', 'm2-air', 'praise-cloud', 'bwh-la']) {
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

test('#642 PC applyModelGroups writes only non-Claude praise-* routes and preserves existing config', (t) => {
  const root = tmp(t);
  const file = join(root, 'model-groups.json');
  const existing = {
    autoName: { 'auto:antigravity': 'Antigravity' },
    autoStrategy: { 'auto:antigravity': 'expiring' },
    routes: [OLD_REVIEW],
  };
  writeFileSync(file, `${JSON.stringify(existing, null, 2)}\n`);

  const dry = applyModelGroups({ device: 'praise-playstation', spec: SPEC, files: [file], dryRun: true });
  assert.equal(dry.device, 'praise-playstation');
  assert.deepEqual(dry.routes, PC_IDS);
  assert.equal(dry.results[0].action, 'would-update');
  assert.deepEqual(dry.results[0].added, PC_IDS.filter((id) => id !== 'praise-review'));
  assert.deepEqual(dry.results[0].drift, ['praise-review']);

  const res = applyModelGroups({ device: 'praise-playstation', spec: SPEC, files: [file] });
  assert.equal(res.error, undefined);
  assert.equal(res.results[0].action, 'updated');
  const written = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(written.autoName, existing.autoName);
  assert.deepEqual(written.autoStrategy, existing.autoStrategy);
  assert.deepEqual(written.routes[0], OLD_REVIEW);
  const writtenIds = written.routes.map((r) => r.id);
  for (const id of PC_IDS) assert.ok(writtenIds.includes(id), `missing ${id}`);
  for (const excluded of ['praise-build', 'praise-decide', ...VIDEO_IDS]) {
    assert.equal(writtenIds.includes(excluded), false, `unexpected ${excluded}`);
  }
  for (const route of written.routes.slice(1)) {
    for (const c of route.candidates) {
      assert.equal(c.agentDeviceId, undefined, `${route.id} should store PC-local candidate without agentDeviceId`);
    }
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
test('applying on M1 MAX does not claim existing routes on a device with no definitions', (t) => {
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
  assert.equal(first.results[0].action, 'unchanged');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).routes, [LEAD_AGENT, ...oldCopies, srcRoute]);
  assert.deepEqual(readdirSync(ownerDir), ['model-groups.json']);
});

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
test('only append missing workspace routes, preserve unknown prefix matches and manual edits', (t) => {
  const before = [LEAD_AGENT, { id: 'praise-custom' }, OLD_REVIEW, SRC_ROUTE];
  const file = writeModelGroups(t, before);
  const routes = selectRoutesForDevice(SPEC, 'm3max');
  const first = applyToFile(file, routes, PREFIX);
  assert.deepEqual(first.drift, ['praise-review', 'praise-custom']);
  assert.deepEqual(first.blocked, []);
  const bytes = readFileSync(file, 'utf8');
  const after = JSON.parse(bytes);
  assert.deepEqual(after.routes.slice(0, before.length), before);
  assert.deepEqual(after.routes.slice(before.length).map(r => r.id), ADDABLE.filter(id => id !== OLD_REVIEW.id));
  assert.deepEqual(after.hiddenAuto, ['auto:x']);
  const files = readdirSync(dirname(file));
  assert.equal(applyToFile(file, routes, PREFIX).action, 'unchanged');
  assert.equal(readFileSync(file, 'utf8'), bytes);
  assert.deepEqual(readdirSync(dirname(file)), files);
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
test('auto-merged route strategy: only M3 MAX and M4 PRO get it; workspace never writes shared strategies, second run unchanged', () => {
  assert.deepEqual(SPEC.autoStrategy, { 'auto:anthropic': 'cheapest' });
  for (const dev of ['m3max', 'm4-pro']) assert.deepEqual(selectAutoStrategyForDevice(SPEC, dev), { 'auto:anthropic': 'cheapest' });
  for (const dev of ['m1-max', 'm2-air', 'praise-playstation', 'praise-cloud', 'bwh-la', 'praise-cloud-sg', 'sg-cindy']) {
    assert.equal(selectAutoStrategyForDevice(SPEC, dev), null);
  }

  const routes = selectRoutesForDevice(SPEC, 'm3max');
  const auto = selectAutoStrategyForDevice(SPEC, 'm3max');
  // Missing shared keys are deliberately left alone.
  const equalRoutes = JSON.stringify({ routes: [...routes, LEAD_AGENT], autoStrategy: { 'auto:openai': 'order' } });
  const first = renderModelGroupsText(equalRoutes, routes, PREFIX, auto);
  assert.equal(first.changed, false);
  const written = JSON.parse(first.text);
  assert.deepEqual(written.autoStrategy, { 'auto:openai': 'order' });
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
    ADDABLE,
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
  assert.deepEqual(stored.routes[0], LEAD_AGENT);
  assert.deepEqual(stored.routes.slice(1).map(r => r.id), [...ADDABLE, ...VIDEO_IDS]);
  const logic = stored.routes.find((r) => r.id === 'praise-write-logic');
  assert.equal(logic.candidates.length, 1);
  assert.equal(logic.candidates[0].agentDeviceId, DEV.PC); // the GPT subscription on the PC (#337)
  assert.ok(logic.candidates.every((c) => c.providerId !== 'art-cindy'));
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
  sh(buildModelGroupsWriteScript(file, backup, original, text), text);
  assert.equal(readFileSync(backup, 'utf8'), original);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(
    stored.routes.map((r) => r.id),
    [LEAD_AGENT.id, 'praise-handtest'],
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
  const { dev, file } = cindyCloudFixture(t);
  const created = await syncModelGroupsOnlyDeviceAsync(dev, { runRemote: localRemote() });
  assert.equal(created.error, undefined);
  assert.deepEqual(created.results.map((r) => r.action), ['created']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).routes.map((r) => r.id), ['praise-handtest']);

  writeFileSync(file, '{"routes":[]}');
  const deleted = await syncModelGroupsOnlyDeviceAsync(dev, { runRemote: localRemote() });
  assert.deepEqual(deleted.results[0].drift, ['praise-handtest']);
  assert.equal(deleted.results[0].action, 'unchanged');
  assert.equal(readFileSync(file, 'utf8'), '{"routes":[]}');
});

test('CindyCloud: existing untracked file is backed up on first sync', async t => {
  const { dev, ownerDir, file } = cindyCloudFixture(t);
  writeFileSync(file, `${JSON.stringify({ routes: [LEAD_AGENT] }, null, 2)}\n`);
  const updated = await syncModelGroupsOnlyDeviceAsync(dev, { runRemote: localRemote(), nowMs: Date.parse('2026-12-02T10:00:00.000Z') });
  assert.deepEqual(updated.results.map((r) => r.action), ['updated']);
  assert.ok(existsSync(join(ownerDir, 'model-groups.json.bak-2026-12-02T10-00-00-000Z')));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).routes.map((r) => r.id), [LEAD_AGENT.id, 'praise-handtest']);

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

test('video definition: 5 routes, all video-, every source on the vision-verified list', () => {
  assert.equal(validateVideoRoutesSpec(VIDEO, SPEC), true);
  assert.equal(VIDEO.routeIdPrefix, 'video-');
  assert.deepEqual(VIDEO.routes.map((r) => r.id), VIDEO_IDS);
  assert.deepEqual(VIDEO.routes.map(r => r.name), ['🎬 Film · Director', '🎬 Film · Shoot', '🎬 Film · QC', '🎬 Film · QC B', '🎬 Film · QC Q']);
  assert.deepEqual(
    VIDEO.routes.map((r) => `${r.id}:${r.effort}`),
    ['video-lead:xhigh', 'video-make:medium', 'video-qc:high', 'video-qc-b:xhigh', 'video-qc-q:xhigh'],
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
  for (const id of ['video-qc', 'video-qc-b', 'video-qc-q']) {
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
    'video-lead': ['xhigh', [SUB + ':xhigh']],
    'video-make': ['medium', [NEON + ':medium']],
    'video-qc': ['high', [`${HELIUM}:xhigh`, `${EMBER}:max`]],
    'video-qc-b': ['xhigh', [EMBER]],
    'video-qc-q': ['xhigh', ['qwen/qwen4-35b-a3b@M4 PRO/xd:xhigh']],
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

test('ordinary sync preserves existing video routes and shared sources, fails closed on broken video JSON', t => {
  const before = {
    routes: [SRC_ROUTE, ...VIDEO_STORED_ON_M4().reverse(), OLD_REVIEW, LEAD_AGENT],
    sourceRoutes: { custom: [1] }, hiddenAuto: ['auto:x'], autoStrategy: { 'auto:anthropic': 'order' },
  };
  for (const video of [undefined, JSON.stringify(VIDEO), JSON.stringify({ ...VIDEO, routes: [] })]) {
    const repoRoot = fakeRepo(t, video);
    for (const device of ['m4-pro', 'm3max', 'm1-max']) {
      const file = join(repoRoot, device + '.json');
      writeFileSync(file, JSON.stringify(before));
      const result = applyModelGroups({ repoRoot, device, files: [file] });
      assert.equal(result.error, undefined);
      const { routes, ...rest } = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual({ routes: routes.slice(0, before.routes.length), ...rest }, before);
      assert.deepEqual(routes.slice(before.routes.length).map(r => r.id),
        device === 'm1-max' ? [] : ADDABLE.filter(id => id !== OLD_REVIEW.id));
    }
  }
  const brokenRoot = fakeRepo(t, '{ broken');
  const brokenFile = join(brokenRoot, 'm4-pro.json');
  writeFileSync(brokenFile, JSON.stringify(before));
  assert.throws(() => applyModelGroups({ repoRoot: brokenRoot, device: 'm4-pro', files: [brokenFile] }), /不是合法 JSON/);
  assert.deepEqual(JSON.parse(readFileSync(brokenFile, 'utf8')), before);
});

test('CLI preview detects edits, rollback removes only unchanged additions, other targets continue', t => {
  const file = writeModelGroups(t, [OLD_REVIEW]);
  const cli = (...args) => spawnSync(process.execPath, [join(REPO_ROOT, 'sync/apply-model-groups.mjs'),
    '--file', file, '--device', 'm3max', '--json', ...args], { encoding: 'utf8' });
  const preview = JSON.parse(cli('--dry-run').stdout).results[0];
  writeFileSync(file, JSON.stringify({ routes: [OLD_REVIEW, SRC_ROUTE] }));
  assert.notEqual(cli('--expect', preview.revision).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).routes, [OLD_REVIEW, SRC_ROUTE]);
  const bad = join(dirname(file), 'partial.json');
  writeFileSync(bad, '{"routes":');
  const run = applyModelGroups({ device: 'm3max', files: [bad, file] });
  assert.match(run.error, /JSON/);
  assert.equal(readFileSync(bad, 'utf8'), '{"routes":');
  const after = JSON.parse(readFileSync(file, 'utf8'));
  after.routes[2].name = 'edited';
  after.extra = true;
  writeFileSync(file, JSON.stringify(after));
  const rollback = cli('--rollback', run.results[1].receipt);
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { routes: after.routes.slice(0, 3), extra: true });
  assert.equal(JSON.parse(cli('--rollback', run.results[1].receipt).stdout).results[0].action, 'unchanged');
});

test('known newer route policy blocks a lagging checkout', t => {
  const repoRoot = fakeRepo(t);
  const git = (...args) => execFileSync('git', ['-C', repoRoot, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args]);
  git('init', '-q', '-b', 'main');
  git('add', 'sync');
  git('commit', '-qm', 'base');
  git('switch', '-qc', 'other');
  writeFileSync(join(repoRoot, 'sync', 'route-guard.mjs'), '// newer');
  git('add', 'sync');
  git('commit', '-qm', 'new');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '-q', 'main');
  const file = writeModelGroups(t, [LEAD_AGENT]);
  assert.throws(() => applyModelGroups({ repoRoot, device: 'm4-pro', files: [file] }), /落后/);
  assert.deepEqual(readdirSync(dirname(file)), ['model-groups.json']);
});

test('remote editor, truncated input and lost acknowledgment never report successful writes', async t => {
  const { dev, file } = cindyCloudFixture(t);
  const original = JSON.stringify({ routes: [LEAD_AGENT] }) + '\n\n';
  const edited = JSON.stringify({ routes: [OLD_REVIEW] });
  const run = localRemote();
  for (const mode of ['edit', 'truncate', 'lost']) {
    writeFileSync(file, original);
    const result = await syncModelGroupsOnlyDeviceAsync(dev, { runRemote: async (script, opts) => {
      if (!script.includes('.tmp-fleet')) return run(script, opts);
      if (mode === 'edit') writeFileSync(file, edited);
      if (mode === 'truncate') return run(script, { input: opts.input.slice(0, 8) });
      const res = await run(script, opts);
      return mode === 'lost' ? { ...res, stdout: '' } : res;
    } });
    assert.match(result.error, /写入失败/);
    if (mode !== 'lost') assert.equal(readFileSync(file, 'utf8'), mode === 'edit' ? edited : original);
  }
  assert.equal((await syncModelGroupsOnlyDeviceAsync(dev, { runRemote: run })).results[0].action, 'unchanged');
});

test('#510 BUILD pins Opus to US-Google and keeps Neon as the only backup', () => {
  for (const device of ['m3max', 'm4-pro']) {
    const build = selectRoutesForDevice(SPEC, device).find(r => r.id === 'praise-build');
    assert.equal(build.strategy, 'order');
    assert.deepEqual(build.candidates, [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: DEV['US-Google'], effort: 'xhigh' },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-neon', agentDeviceId: DEV.PC, effort: 'xhigh' },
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
    assert.throws(() => validateRoutesSpec(spec), patch.providerId === 'xd' ? /xd.*禁止使用 Claude/ : /praise-build.*(US-Google|禁止隐式合并|不支持强度)/);
  }
});

test('#469 BUILD 和主控额度、两侧审查及订阅限制', () => {
  const byId = Object.fromEntries(SPEC.routes.map(r => [r.id, r]));
  const build = byId['praise-build'];
  assert.deepEqual(build.candidates.map(c => c.model), ['claude-opus-5-5', 'gemini-4-neon']);
  assert.equal(build.reservePercent, 0);
  assert.equal(byId['praise-decide'].reservePercent, 0);
  assert.equal(byId['praise-decide'].candidates[0].model, 'claude-opus-5-5');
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
      const expectedEffort = route.id === 'praise-write-ui' && c.model === 'gpt-6.3-astra'
        ? 'medium'
        : route.effort;
      assert.equal(c.effort, expectedEffort, `${route.id}:${c.model}`);
      delete c.effort;
    }
    const { text } = renderModelGroupsText(null, routes, PREFIX);
    assert.equal(createHash('sha256').update(text).digest('hex'),
      'c3ec9e0749b23bdc470024241ba15da78147a34d26a3fd57fbb33bd139ab22d5', device);
  }
});

test('#516 the Antigravity Opus candidate remains restricted to the direct lead', () => {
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
    assert.throws(() => validateRoutesSpec(copy), /Opus 5.5|不支持强度/);
  }
});

test('#521 禁止非法强度、隐式强度与 GPT 担任 BUILD 或 PR 主控', () => {
  for (const id of ['praise-review-light', 'praise-review-light-agy']) {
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

test('existing routes stay byte-identical even with a managed snapshot, rollback preserves edits', t => {
  const file = writeModelGroups(t, [SRC_ROUTE, ...VIDEO_STORED_ON_M4()]);
  const original = selectRoutesForDevice(SPEC, 'm3max').find(r => r.id === 'praise-review-light');
  const first = applyToFile(file, [original], PREFIX);
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const current = read();
  const live = current.routes.at(-1);
  live.candidates.reverse();
  live.custom = { weight: 3 };
  writeFileSync(file, JSON.stringify(current));
  const desired = { ...original, name: 'new', note: 'managed', strategy: 'rotate' };
  const before = readFileSync(file);
  const second = applyToFile(file, [desired], PREFIX);
  assert.deepEqual(second.drift, [original.id]);
  assert.equal(second.action, 'unchanged');
  assert.deepEqual(readFileSync(file), before);
  const fresh = selectRoutesForDevice(SPEC, 'm3max').find(r => r.id === 'praise-im');
  const third = applyToFile(file, [desired, fresh], PREFIX);
  assert.deepEqual(third.added, [fresh.id]);
  assert.deepEqual(read().routes.at(-2), live);
  const later = read();
  later.hiddenAuto.push('auto:custom');
  writeFileSync(file, JSON.stringify(later));
  assert.throws(() => applyToFile(file, [], PREFIX, { rollback: first.receipt }), /最近一次/);
  assert.equal(applyToFile(file, [], PREFIX, { rollback: third.receipt }).action, 'updated');
  later.routes.pop();
  assert.deepEqual(read(), later);
  assert.equal(applyToFile(file, [], PREFIX, { rollback: third.receipt }).action, 'unchanged');
});

test('broken sidecar and edits after preview fail closed, intact targets still update', t => {
  const file = writeModelGroups(t, []);
  const routes = selectRoutesForDevice(SPEC, 'sg-cindy');
  applyToFile(file, routes, PREFIX);
  const desired = [{ ...routes[0], name: 'next' }];
  const preview = applyToFile(file, desired, PREFIX, { dryRun: true });
  const bytes = readFileSync(file);
  writeFileSync(file + '.workspace-routes', '{');
  assert.throws(() => applyToFile(file, desired, PREFIX, { expected: preview.revision }), /快照/);
  const other = writeModelGroups(t, []);
  const result = applyModelGroups({ device: 'sg-cindy', files: [file, other] });
  assert.deepEqual(result.results.map(r => r.action), ['error', 'updated']);
  assert.deepEqual(readFileSync(file), bytes);
});

test('native primary can be installed, old definition cannot replace it or recreate a deletion', t => {
  const spec = structuredClone(SPEC);
  const legacy = selectRoutesForDevice(spec, 'm3max').slice(0, 2);
  for (const route of legacy) route.candidates[0].model = 'claude-opus-5-6';
  const file = writeModelGroups(t, []);
  const run = source => applyModelGroups({ device: 'm3max', spec: source, files: [file] }).results[0];
  assert.equal(run(spec).action, 'updated');
  const after = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(after.routes.slice(0, 2).map(r => r.candidates[0].model), ['claude-opus-5-5', 'claude-opus-5-5']);
  assert.deepEqual(applyToFile(file, legacy, PREFIX).blocked, ['praise-build', 'praise-decide']);
  after.routes.shift();
  writeFileSync(file, JSON.stringify(after));
  assert.deepEqual(applyToFile(file, legacy, PREFIX).blocked, ['praise-build', 'praise-decide']);
  assert.equal(run(spec).action, 'unchanged');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), after);
});

test('rollback leaves removed files and empty configurations alone', t => {
  const file = writeModelGroups(t, []);
  const { receipt } = applyToFile(file, selectRoutesForDevice(SPEC, 'sg-cindy'), PREFIX);
  writeFileSync(file, '{}');
  const undo = () => applyToFile(file, [], PREFIX, { rollback: receipt });
  assert.equal(undo().action, 'unchanged');
  assert.equal(readFileSync(file, 'utf8'), '{}');
  rmSync(file);
  assert.equal(undo().action, 'unchanged');
  assert.equal(existsSync(file), false);
});

test('主控按来源限制推理档位，拒绝隐式降档、重复候选和备用抢先', () => {
  const [first, , plugin] = SPEC.routes.find(r => r.id === 'praise-decide').candidates;
  for (const source of [first, SPEC.routes.find(r => r.id === 'praise-build').candidates[0]])
    assert.deepEqual(candidateEfforts(SPEC, source), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(candidateEfforts(SPEC, plugin), ['low', 'medium', 'high']);
  assert.deepEqual(candidateEfforts(SPEC, { ...plugin, at: undefined }), []);
  for (const edit of [
    list => list.unshift(list.pop()),
    list => list.push(list[2]),
    list => { list[1].tier = 'fallback'; },
    list => { list[2].effort = 'xhigh'; },
    list => { list[0].model = 'claude-opus-5-6'; },
  ]) {
    const spec = structuredClone(SPEC);
    edit(spec.routes.find(r => r.id === 'praise-decide').candidates);
    assert.throws(() => validateRoutesSpec(spec), /不支持强度|核准来源|禁止隐式合并/);
  }
});

// PraiseZhu/ai-workspace#662 SC1–SC5: baseline-tracked updates/deletions, drift protection, backfill, video-* additions and note refresh

test('#662 SC1: untouched routes update when repo definition changes (mergeModelGroups and applyToFile)', (t) => {
  const original = selectRoutesForDevice(SPEC, 'm3max').find((r) => r.id === 'praise-write-logic');
  const nextDef = {
    ...original,
    name: 'Build Logic v2',
    effort: 'high',
    candidates: original.candidates.map((c) => ({ ...c, effort: 'high' })),
  };

  // Pure mergeModelGroups path
  const firstPlan = mergeModelGroups({ routes: [] }, [original], PREFIX);
  assert.equal(firstPlan.changed, true);
  assert.deepEqual(firstPlan.added, [original.id]);
  const stateAfterFirst = JSON.stringify({ version: 1, managed: firstPlan.managed });

  const secondPlan = mergeModelGroups(firstPlan.config, [nextDef], PREFIX, null, stateAfterFirst);
  assert.equal(secondPlan.changed, true);
  assert.deepEqual(Object.keys(secondPlan.updates), [original.id]);
  assert.deepEqual(secondPlan.drift, []);
  assert.deepEqual(secondPlan.config.routes.find((r) => r.id === original.id), nextDef);

  // Full file apply + rollback path
  const file = writeModelGroups(t, []);
  const install = applyToFile(file, [original], PREFIX);
  assert.equal(install.action, 'updated');
  const update = applyToFile(file, [nextDef], PREFIX);
  assert.equal(update.action, 'updated');
  assert.deepEqual(update.updated, [original.id]);
  assert.deepEqual(update.drift, []);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).routes, [nextDef]);
  assert.equal(applyToFile(file, [nextDef], PREFIX).action, 'unchanged');

  const undo = applyToFile(file, [], PREFIX, { rollback: update.receipt });
  assert.equal(undo.action, 'updated');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).routes, [original]);
});

test('#662 SC2: deleting a route from repo removes untouched baselined ones, keeps hand-edited or unbaselined in drift, leaves non-prefix alone', (t) => {
  const all = selectRoutesForDevice(SPEC, 'm3max');
  const untouched = all.find((r) => r.id === 'praise-im');
  const edited = all.find((r) => r.id === 'praise-review-light');
  const kept = all.find((r) => r.id === 'praise-handtest');
  const unbaselined = { id: 'praise-legacy-nobase', name: 'Old', strategy: 'order', candidates: [] };
  const videoMake = VIDEO_STORED_ON_M4().find((r) => r.id === 'video-make');

  const file = writeModelGroups(t, [LEAD_AGENT, unbaselined, SRC_ROUTE, videoMake]);
  const install = applyToFile(file, [untouched, edited, kept], PREFIX);
  assert.equal(install.action, 'updated');

  // Hand-edit `edited` on disk after install
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  const liveEdited = disk.routes.find((r) => r.id === edited.id);
  liveEdited.name = 'My Custom Review Light';
  writeFileSync(file, JSON.stringify(disk, null, 2) + '\n');

  // Remove `untouched` and `edited` from desired (keep only `kept`)
  const res = applyToFile(file, [kept], PREFIX);
  assert.equal(res.action, 'updated');
  assert.deepEqual(res.removed, [untouched.id]);
  assert.deepEqual(res.drift, [unbaselined.id, edited.id]);

  const after = JSON.parse(readFileSync(file, 'utf8'));
  const ids = after.routes.map((r) => r.id);
  assert.equal(ids.includes(untouched.id), false, 'untouched baselined route must be removed');
  assert.deepEqual(after.routes.find((r) => r.id === edited.id), liveEdited, 'hand-edited route must stay untouched');
  assert.deepEqual(after.routes.find((r) => r.id === unbaselined.id), unbaselined, 'unbaselined praise-* must stay untouched');
  assert.deepEqual(after.routes.find((r) => r.id === LEAD_AGENT.id), LEAD_AGENT);
  assert.deepEqual(after.routes.find((r) => r.id === SRC_ROUTE.id), SRC_ROUTE);
  assert.deepEqual(after.routes.find((r) => r.id === videoMake.id), videoMake);
  assert.equal(res.drift.includes(LEAD_AGENT.id), false);
  assert.equal(res.drift.includes(SRC_ROUTE.id), false);
  assert.equal(res.drift.includes(videoMake.id), false);

  // Rollback restores the removed untouched route
  const undo = applyToFile(file, [], PREFIX, { rollback: res.receipt });
  assert.equal(undo.action, 'updated');
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).routes.some((r) => r.id === untouched.id));
});

test('#662 SC3: hand-edited route is never overwritten even when repo updates other fields, and stays in drift', (t) => {
  const original = selectRoutesForDevice(SPEC, 'm3max').find((r) => r.id === 'praise-small-logic');
  const file = writeModelGroups(t, []);
  applyToFile(file, [original], PREFIX);

  const disk = JSON.parse(readFileSync(file, 'utf8'));
  disk.routes[0].candidates[0].effort = 'xhigh';
  const handEditedText = JSON.stringify(disk, null, 2) + '\n';
  writeFileSync(file, handEditedText);

  const updatedDef = { ...original, name: 'Renamed', note: 'Repo note', strategy: 'rotate' };
  const res = applyToFile(file, [updatedDef], PREFIX);
  assert.equal(res.action, 'unchanged');
  assert.deepEqual(res.updated, []);
  assert.deepEqual(res.drift, [original.id]);
  assert.equal(readFileSync(file, 'utf8'), handEditedText);
});

test('#662 SC4: routes matching repo without baseline get backfilled (reservePercent 0 === absent) and update on next sync', (t) => {
  const all = selectRoutesForDevice(SPEC, 'm3max');
  const buildDef = all.find((r) => r.id === 'praise-build'); // has reservePercent: 0
  const lightDef = all.find((r) => r.id === 'praise-review-light'); // omits reservePercent
  assert.equal(buildDef.reservePercent, 0);
  assert.equal(Object.hasOwn(lightDef, 'reservePercent'), false);

  const buildWithoutReserve = { ...buildDef };
  delete buildWithoutReserve.reservePercent;
  const lightWithZeroReserve = { ...lightDef, reservePercent: 0 };
  const diffReserve = { ...all.find((r) => r.id === 'praise-im'), reservePercent: 25 };

  const file = writeModelGroups(t, [buildWithoutReserve, lightWithZeroReserve, diffReserve]);
  const originalBytes = readFileSync(file, 'utf8');
  const wanted = [buildDef, lightDef, all.find((r) => r.id === 'praise-im')];

  // Dry run reports 0 drift for reservePercent 0/absent equivalents, drift for reservePercent: 25, and writes no sidecar
  const dry = applyToFile(file, wanted, PREFIX, { dryRun: true });
  assert.equal(dry.action, 'unchanged');
  assert.deepEqual(dry.drift, ['praise-im']);
  assert.equal(existsSync(file + '.workspace-routes'), false);

  // Real sync backfills baseline into sidecar without touching model-groups.json
  const backfill = applyToFile(file, wanted, PREFIX);
  assert.equal(backfill.action, 'unchanged');
  assert.deepEqual(backfill.drift, ['praise-im']);
  assert.equal(readFileSync(file, 'utf8'), originalBytes);
  assert.equal(existsSync(file + '.workspace-routes'), true);
  const state = JSON.parse(readFileSync(file + '.workspace-routes', 'utf8'));
  assert.ok(state.managed['praise-build']);
  assert.ok(state.managed['praise-review-light']);
  assert.equal(state.managed['praise-im'], undefined);

  // Next sync with updated definitions updates backfilled routes, still skips drifted unbaselined route
  const nextLight = { ...lightDef, name: 'Light Review Updated', effort: 'high' };
  const nextIm = { ...all.find((r) => r.id === 'praise-im'), name: 'IM Updated' };
  const second = applyToFile(file, [buildDef, nextLight, nextIm], PREFIX);
  assert.equal(second.action, 'updated');
  assert.deepEqual(second.updated, ['praise-review-light']);
  assert.deepEqual(second.drift, ['praise-im']);
  const after = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(after.routes.find((r) => r.id === 'praise-review-light'), nextLight);
  assert.deepEqual(after.routes.find((r) => r.id === 'praise-im'), diffReserve);
});

test('#739 sync skips child routes and ambiguous video IDs without reporting updates', () => {
  const lead = VIDEO_STORED_ON_M4().find(r => r.id === 'video-lead');
  const local = { ...lead, note: 'Local director' };
  const child = { ...lead, parent: 'video-root', note: 'Child director' };
  for (const routes of [[child], [local, child], [child, local], [local, { ...local, note: 'Duplicate' }]]) {
    const before = structuredClone({ routes });
    const plan = mergeModelGroups({ routes }, [], PREFIX, null, null, [lead]);
    assert.deepEqual(plan.config, before);
    assert.equal(plan.changed, false);
    assert.deepEqual(plan.refreshedNotes, []);
    assert.deepEqual(plan.added, []);
    assert.deepEqual(plan.drift, ['video-lead']);
  }
});

test('#739 sync refreshes only managed video notes and preserves local route drift', t => {
  const file = writeModelGroups(t, []);
  const sync = (dryRun = false) => applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file], dryRun });
  sync();
  const before = JSON.parse(readFileSync(file, 'utf8'));
  const lead = before.routes.find(r => r.id === 'video-lead');
  lead.note = 'Astra 主控，备用 Opus 5.6。';
  lead.name = 'Custom director';
  const qc = before.routes.find(r => r.id === 'video-qc');
  delete qc.note;
  qc.candidates.reverse();
  qc.effort = 'medium';
  const build = before.routes.find(r => r.id === 'praise-build');
  build.note = 'Local note';
  build.name = 'Local BUILD';
  before.routes.reverse();
  before.routes.push({ ...lead, id: 'video-custom' });
  const original = JSON.stringify(before);
  writeFileSync(file, original);
  assert.equal(sync(true).results[0].action, 'would-update');
  assert.equal(readFileSync(file, 'utf8'), original);
  const result = sync().results[0];
  assert.equal(result.action, 'updated');
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.updated.sort(), ['video-lead', 'video-qc']);
  assert.ok(result.drift.includes('praise-build'));
  for (const route of [lead, qc]) {
    route.note = VIDEO.routes.find(r => r.id === route.id).note;
  }
  const updated = readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(updated), before);
  assert.equal(sync().results[0].action, 'unchanged');
  assert.equal(readFileSync(file, 'utf8'), updated);
});

test('#662 SC5: applyModelGroups appends missing video-* only on video.devices and preserves existing video-* settings except managed notes', (t) => {
  // Empty config on m4-pro (in video.devices): dryRun previews all praise-* + all video-*
  const emptyFile = writeModelGroups(t, []);
  const dry = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [emptyFile], dryRun: true });
  assert.equal(dry.error, undefined);
  assert.equal(dry.results[0].action, 'would-update');
  assert.deepEqual(dry.routes, [...ALL_IDS, ...VIDEO_IDS]);
  assert.deepEqual(dry.results[0].added, [...ALL_IDS, ...VIDEO_IDS]);
  assert.deepEqual(dry.results[0].drift, []);
  assert.deepEqual(JSON.parse(readFileSync(emptyFile, 'utf8')).routes, []);

  // Apply on empty config writes all video-* routes, does not put video-* in .workspace-routes managed map
  const applied = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [emptyFile] });
  assert.equal(applied.results[0].action, 'updated');
  const written = JSON.parse(readFileSync(emptyFile, 'utf8'));
  assert.deepEqual(written.routes.map((r) => r.id), [...ALL_IDS, ...VIDEO_IDS]);
  const state = JSON.parse(readFileSync(emptyFile + '.workspace-routes', 'utf8'));
  assert.deepEqual(Object.keys(state.managed).filter((id) => id.startsWith('video-')), []);

  // Existing modified video-make and extra video-custom stay untouched; missing video-* are appended
  const customMake = {
    ...VIDEO_STORED_ON_M4().find((r) => r.id === 'video-make'),
    name: 'My Hand-Edited Shoot',
    effort: 'high',
  };
  const customExtra = { id: 'video-custom', name: 'Custom Video', strategy: 'order', candidates: [] };
  const partialFile = writeModelGroups(t, [customMake, customExtra]);
  const partialRes = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [partialFile] });
  assert.equal(partialRes.results[0].action, 'updated');
  assert.deepEqual(partialRes.results[0].drift, []);
  assert.deepEqual(partialRes.results[0].removed, []);
  assert.deepEqual(
    partialRes.results[0].added.filter((id) => id.startsWith('video-')),
    VIDEO_IDS.filter((id) => id !== 'video-make'),
  );
  const partialAfter = JSON.parse(readFileSync(partialFile, 'utf8'));
  assert.deepEqual(partialAfter.routes.find((r) => r.id === 'video-make'), customMake);
  assert.deepEqual(partialAfter.routes.find((r) => r.id === 'video-custom'), customExtra);

  // Device not in video.devices (m3max) gets zero video-* routes
  const m3File = writeModelGroups(t, []);
  const m3Dry = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm3max', files: [m3File], dryRun: true });
  assert.ok(Array.isArray(m3Dry.routes));
  assert.deepEqual(m3Dry.routes.filter((id) => id.startsWith('video-')), []);
  assert.deepEqual(m3Dry.results[0].added.filter((id) => id.startsWith('video-')), []);
});

test('#662 review P2s: legacy preview rejected, legacy receipt rolls back reservePercent:0, rollback enforces 32-route limit & shape check, lock failure preserves drift', (t) => {
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const sortDigest = (v) => sha(JSON.stringify(v, (_, val) => (
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]]))
      : val
  )));

  // P2 #1: a legacy pre-PR revision (without policy version) cannot authorize a deletion via --expect
  const im = selectRoutesForDevice(SPEC, 'm3max').find((r) => r.id === 'praise-im');
  const file1 = writeModelGroups(t, []);
  applyToFile(file1, [im], PREFIX);
  const current1 = readFileSync(file1, 'utf8');
  const state1 = readFileSync(file1 + '.workspace-routes', 'utf8');
  const legacyRevision = sha(JSON.stringify([resolve(file1), current1, state1, []]));
  assert.throws(() => applyToFile(file1, [], PREFIX, { expected: legacyRevision }), /重新预览/);
  assert.equal(JSON.parse(readFileSync(file1, 'utf8')).routes.length, 1);

  // P2 #2: legacy receipt containing raw digest (with explicit reservePercent: 0) rolls back all 15 M3 routes cleanly
  const file2 = writeModelGroups(t, []);
  const allM3 = selectRoutesForDevice(SPEC, 'm3max');
  const install2 = applyToFile(file2, allM3, PREFIX);
  const receiptObj = JSON.parse(readFileSync(install2.receipt, 'utf8'));
  const installedRoutes = JSON.parse(readFileSync(file2, 'utf8')).routes;
  receiptObj.receipt = Object.fromEntries(installedRoutes.map((r) => [r.id, sortDigest(r)]));
  const legacyReceiptText = JSON.stringify(receiptObj);
  writeFileSync(install2.receipt, legacyReceiptText);
  const state2 = JSON.parse(readFileSync(file2 + '.workspace-routes', 'utf8'));
  state2.proof = sha(legacyReceiptText);
  writeFileSync(file2 + '.workspace-routes', JSON.stringify(state2));
  const undo2 = applyToFile(file2, [], PREFIX, { rollback: install2.receipt });
  assert.equal(undo2.action, 'updated');
  assert.deepEqual(JSON.parse(readFileSync(file2, 'utf8')).routes, []);

  // P2 #3: rollback restoring a removed route refuses to exceed Cindy's 32-route limit
  const fillers = Array.from({ length: 31 }, (_, i) => ({ id: `user-${i}`, name: `u${i}`, strategy: 'order', candidates: [] }));
  const file3 = writeModelGroups(t, fillers);
  applyToFile(file3, [im], PREFIX);
  const removed3 = applyToFile(file3, [], PREFIX);
  assert.deepEqual(removed3.removed, ['praise-im']);
  const disk3 = JSON.parse(readFileSync(file3, 'utf8'));
  disk3.routes.push({ id: 'user-31', name: 'u31', strategy: 'order', candidates: [] });
  const filled3 = JSON.stringify(disk3, null, 2) + '\n';
  writeFileSync(file3, filled3);
  assert.throws(() => applyToFile(file3, [], PREFIX, { rollback: removed3.receipt }), /上限 32/);
  assert.equal(readFileSync(file3, 'utf8'), filled3);

  // P2 #4: rollback validates config shape and refuses to rewrite non-array routes (e.g. "bad")
  const file4 = writeModelGroups(t, []);
  const install4 = applyToFile(file4, [im], PREFIX);
  const badShape = JSON.stringify({ routes: 'bad' });
  writeFileSync(file4, badShape);
  assert.throws(() => applyToFile(file4, [], PREFIX, { rollback: install4.receipt }), /结构异常/);
  assert.equal(readFileSync(file4, 'utf8'), badShape);

  // P2 #5 (local): lock contention during baseline backfill still reports computed drift in results
  const file5 = writeModelGroups(t, allM3.map((r) => (r.id === 'praise-review' ? OLD_REVIEW : r)));
  writeFileSync(file5 + '.workspace-lock', 'held-by-other');
  const blocked5 = applyModelGroups({ device: 'm3max', spec: SPEC, files: [file5] });
  assert.ok(blocked5.error);
  assert.equal(blocked5.results[0].action, 'error');
  assert.deepEqual(blocked5.results[0].drift, ['praise-review']);
});

test('#691 存量与增量同步：安全移除受管路由中的 Opus 5.6 候选、保留手调与非冲突项、无法安全迁移时阻断并报告、回滚不恢复 5.6', (t) => {
  // 1. 仓库定义校验拒绝任何视频或工作台路由里的 Opus 5.6 及其别名
  for (const alias of ['claude-opus-5-6', 'claude-opus-5.6', 'anthropic/claude-opus-5-6', 'opus56']) {
    const badVideo = structuredClone(VIDEO);
    badVideo.routes.find(r => r.id === 'video-lead').candidates.push({
      agentKind: 'cc', providerId: 'anthropic', model: alias, at: 'US-Linux', merged: 'auto:anthropic', effort: 'high',
    });
    assert.throws(() => validateVideoRoutesSpec(badVideo, SPEC), /Opus 5\.6/);

    const badPr = structuredClone(SPEC);
    badPr.routes.find(r => r.id === 'praise-decide').candidates[0].model = alias;
    assert.throws(() => validateRoutesSpec(badPr), /Opus 5\.6/);
  }

  // 2. 已存在的 video-lead（带手调名、备注、自定义字段与 5.6 备用）和漂移的 praise-build（含 5.6 + 非冲突候选）：
  //    剥离 Opus 5.6 并同步视频备注，保留其他手调字段与非冲突候选，video-* 不进 managed 快照，praise-build 仍保留在 drift
  const astraCandidate = VIDEO_STORED_ON_M4().find(r => r.id === 'video-lead').candidates[0];
  const opus56Candidate = {
    agentKind: 'cc',
    providerId: 'anthropic',
    model: 'claude-opus-5-6',
    agentDeviceId: DEV['US-Linux'],
    merged: { id: 'auto:anthropic', model: 'claude-opus-5-6' },
    effort: 'high',
  };
  const handEditedVideoLead = {
    id: 'video-lead',
    name: 'My Custom Film Director',
    note: '过期备注',
    strategy: 'order',
    effort: 'xhigh',
    customTag: 'keep-me',
    candidates: [astraCandidate, opus56Candidate],
  };
  const driftedBuild = {
    id: 'praise-build',
    name: 'My Hand-Edited BUILD',
    strategy: 'order',
    effort: 'xhigh',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-6', agentDeviceId: DEV['US-Google'], effort: 'xhigh' },
      { agentKind: 'acp', providerId: ANTIGRAVITY, model: 'gemini-4-carbon', agentDeviceId: DEV.PC, effort: 'high' },
    ],
  };
  const customUserRoute = {
    id: 'user-private-route',
    name: 'User Custom',
    strategy: 'order',
    candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-6', effort: 'high' }],
  };
  const file = writeModelGroups(t, [handEditedVideoLead, driftedBuild, customUserRoute]);

  // 同步前 --verify 检出两个受管路由含禁用 Opus 5.6，且输出脱敏
  const beforeVerify = verifyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file], spec: SPEC, videoSpec: VIDEO });
  assert.equal(beforeVerify.ok, false);
  assert.deepEqual(beforeVerify.files[0].forbiddenHits.map(h => h.id).sort(), ['praise-build', 'video-lead']);
  assert.equal(JSON.stringify(beforeVerify).includes(SPEC.ownerId), false);

  // 执行同步
  const synced = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file], spec: SPEC, videoSpec: VIDEO });
  assert.equal(synced.error, undefined);
  assert.equal(synced.results[0].action, 'updated');
  assert.deepEqual(synced.results[0].sanitized.sort(), ['praise-build', 'video-lead']);
  assert.ok(synced.results[0].drift.includes('praise-build'));

  const after = JSON.parse(readFileSync(file, 'utf8'));
  const liveVideoLead = after.routes.find(r => r.id === 'video-lead');
  assert.equal(liveVideoLead.name, 'My Custom Film Director');
  assert.equal(liveVideoLead.note, VIDEO.routes.find(r => r.id === 'video-lead').note);
  assert.equal(liveVideoLead.customTag, 'keep-me');
  assert.deepEqual(liveVideoLead.candidates, [astraCandidate]);

  const liveBuild = after.routes.find(r => r.id === 'praise-build');
  assert.equal(liveBuild.name, 'My Hand-Edited BUILD');
  assert.deepEqual(liveBuild.candidates.map(c => c.model), ['gemini-4-carbon']);

  // 非受管用户路由原样保留
  assert.deepEqual(after.routes.find(r => r.id === 'user-private-route'), customUserRoute);
  // video-lead 不进 .workspace-routes managed 快照
  const state = JSON.parse(readFileSync(file + '.workspace-routes', 'utf8'));
  assert.equal(state.managed['video-lead'], undefined);

  // 同步后 verifyModelGroups 全绿且不含任何设备 ID 或 ownerId
  const afterVerify = verifyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file], spec: SPEC, videoSpec: VIDEO });
  assert.equal(afterVerify.ok, true);
  assert.deepEqual(afterVerify.files[0].forbiddenHits, []);
  assert.deepEqual(afterVerify.files[0].missingExpectedRoutes, []);
  assert.ok(afterVerify.unverified.length > 0);
  const serialized = JSON.stringify(afterVerify);
  for (const secret of [SPEC.ownerId, ...Object.values(DEV)]) {
    assert.equal(serialized.includes(secret), false, '脱敏回读不得包含真实 ID');
  }

  // 回滚不得恢复被剥离的 Opus 5.6 候选
  const rollbackRes = applyToFile(file, [], PREFIX, { rollback: synced.results[0].receipt });
  assert.ok(['updated', 'unchanged'].includes(rollbackRes.action));
  const afterRollback = JSON.parse(readFileSync(file, 'utf8'));
  for (const id of ['video-lead', 'praise-build']) {
    const r = afterRollback.routes.find(x => x.id === id);
    assert.equal(r.candidates.some(c => /opus[-_.\s/]*5[-_.\s]?6/i.test(c.model)), false, `${id} 回滚不得恢复 5.6`);
  }

  // 3. 无法安全迁移的场景（仅剩 0 候选、仅剩 fallback 候选、重复路由 id、含 parent 子路由）必须阻断并报告，不动原文件
  const unsafeCases = [
    { label: 'solo-56', routes: [{ id: 'video-lead', name: 'Only 5.6', strategy: 'order', candidates: [opus56Candidate] }] },
    {
      label: 'fallback-only',
      routes: [{
        id: 'praise-review', name: 'Review', strategy: 'order',
        candidates: [opus56Candidate, { agentKind: 'pi', providerId: 'xd', model: 'deepseek/deepseek-v4.1-flash', tier: 'fallback', effort: 'max' }],
      }],
    },
    {
      label: 'duplicate-id',
      routes: [handEditedVideoLead, { ...handEditedVideoLead, name: 'Dup' }],
    },
    {
      label: 'parent-subroute',
      routes: [{ ...handEditedVideoLead, parent: 'video-root' }],
    },
  ];
  for (const { label, routes: badRoutes } of unsafeCases) {
    const badFile = writeModelGroups(t, badRoutes);
    const originalBytes = readFileSync(badFile, 'utf8');
    const res = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [badFile], spec: SPEC, videoSpec: VIDEO });
    assert.ok(res.error, `${label} 必须阻断并报错`);
    assert.equal(res.results[0].action, 'error', label);
    assert.ok(res.results[0].blockedReasons?.length > 0, `${label} 应返回 blockedReasons`);
    assert.equal(readFileSync(badFile, 'utf8'), originalBytes, `${label} 阻断后不得改动磁盘文件`);
  }
});

test('#691 回归：video-lead 含 Opus 5.6 + Opus 5.5 时预览与写入均先拒写且磁盘不动', (t) => {
  const opus56 = { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-6', effort: 'high' };
  const opus55 = { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', effort: 'high' };
  const astra = { agentKind: 'codex', providerId: 'openai-sub-x', model: 'gpt-6.3-astra', effort: 'xhigh' };
  const file = writeModelGroups(t, [{ id: 'video-lead', name: 'Lead', strategy: 'order', candidates: [opus56, opus55] }]);
  const before = readFileSync(file, 'utf8');
  const desired = [{ id: 'praise-test', name: 'Test', strategy: 'order', candidates: [astra] }];

  // 预览阶段就要拒绝
  assert.throws(() => applyToFile(file, desired, PREFIX, { dryRun: true }), /阻断|禁用|无法安全/);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(existsSync(file + '.workspace-routes'), false);

  // 实写与重试都拒绝且绝不改盘、不落状态文件
  for (let i = 0; i < 2; i++) {
    assert.throws(() => applyToFile(file, desired, PREFIX, { dryRun: false }), /阻断|禁用|无法安全/);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(existsSync(file + '.workspace-routes'), false);
  }
});

test('#691 回归：--verify 对空列表、不存在文件、缺期望受管路由、空候选均返回 ok=false，且读取报错不泄露路径与 owner', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. 空文件列表不得假绿
  const emptyRes = verifyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [], spec: SPEC, videoSpec: VIDEO });
  assert.equal(emptyRes.ok, false);

  // 2. 显式 --file 不存在必须 ok=false 且 CLI 非零退出
  const missingFile = join(dir, 'never-exists.json');
  const missingRes = verifyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [missingFile], spec: SPEC, videoSpec: VIDEO });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.files[0].exists, false);
  assert.equal(missingRes.files[0].ok, false);
  const cliMissing = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'sync', 'apply-model-groups.mjs'), '--verify', '--device', 'm4-pro', '--file', missingFile, '--json'],
    { encoding: 'utf8' },
  );
  assert.notEqual(cliMissing.status, 0, 'CLI --verify --file 不存在时必须非零退出');

  // 3. 缺期望受管路由（删掉 praise-build / 缺 video-*）必须 ok=false
  const partialFile = join(dir, 'partial.json');
  writeFileSync(partialFile, JSON.stringify({
    routes: [{ id: 'video-lead', candidates: [{ agentKind: 'codex', providerId: 'openai-sub-x', model: 'gpt-6.3-astra', effort: 'xhigh' }] }],
  }));
  const partialRes = verifyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [partialFile], spec: SPEC, videoSpec: VIDEO });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.files[0].ok, false);
  assert.ok(partialRes.files[0].missingExpectedRoutes.length > 0);

  // 4. 全部期望路由都在但其中某条仅剩空候选列表，必须 ok=false
  const fullRoutes = [
    ...selectRoutesForDevice(SPEC, 'm4-pro'),
    ...selectVideoRoutesForDevice(VIDEO, SPEC, 'm4-pro'),
  ].map(r => (r.id === 'video-lead' ? { ...r, candidates: [] } : r));
  const emptyCandFile = join(dir, 'empty-cand.json');
  writeFileSync(emptyCandFile, JSON.stringify({ routes: fullRoutes }));
  const emptyCandRes = verifyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [emptyCandFile], spec: SPEC, videoSpec: VIDEO });
  assert.equal(emptyCandRes.ok, false);
  assert.equal(emptyCandRes.files[0].ok, false);

  // 5. IO 读取报错（ENOTDIR）不得泄露绝对路径或 ownerId
  const blocker = join(dir, 'blocker-file');
  writeFileSync(blocker, 'x');
  const badIoPath = join(blocker, 'owners', 'SECRET_OWNER_999', 'model-groups.json');
  const ioRes = verifyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [badIoPath], spec: SPEC, videoSpec: VIDEO });
  assert.equal(ioRes.ok, false);
  assert.equal(ioRes.files[0].ok, false);
  assert.match(ioRes.files[0].error, /ENOTDIR/);
  const dumped = JSON.stringify(ioRes);
  assert.equal(dumped.includes(dir), false, '报错输出不得包含绝对目录路径');
  assert.equal(dumped.includes('SECRET_OWNER_999'), false, '报错输出不得包含 ownerId');
});

test('#691 复审回归：--verify 对无法识别 model/harness 身份的候选记为未验证并 ok=false（非零退出），且同步不覆盖手调配置', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-unident-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseRoutes = [
    ...selectRoutesForDevice(SPEC, 'm4-pro'),
    ...selectVideoRoutesForDevice(VIDEO, SPEC, 'm4-pro'),
  ];

  for (const [label, badCandidates] of [
    ['empty-object', [{}]],
    ['null-entry', [null]],
    ['unknown-model', [{ agentKind: 'cc', providerId: 'anthropic', model: 'unknown' }]],
    ['bad-harness', [{ agentKind: 'bad-engine', providerId: 'anthropic', model: 'claude-opus-5-5' }]],
  ]) {
    const routes = baseRoutes.map(r => (r.id === 'praise-build' ? { ...r, name: 'HandEdited', candidates: badCandidates } : r));
    const file = join(dir, `${label}.json`);
    writeFileSync(file, JSON.stringify({ routes }));

    const report = verifyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file], spec: SPEC, videoSpec: VIDEO });
    assert.equal(report.ok, false, `${label}: 必须 ok=false`);
    assert.equal(report.files[0].ok, false, `${label}: file report 必须 ok=false`);
    assert.ok(report.files[0].unverifiedRoutes?.some(u => u.id === 'praise-build' && u.reason), `${label}: 应记入 unverifiedRoutes 并写明原因`);
    assert.ok(report.unverified.some(line => line.includes('praise-build')), `${label}: 顶层 unverified 应记录该未验证入口`);

    if (label === 'empty-object' || label === 'null-entry') {
      const cli = spawnSync(
        process.execPath,
        [join(REPO_ROOT, 'sync', 'apply-model-groups.mjs'), '--verify', '--device', 'm4-pro', '--file', file, '--json'],
        { encoding: 'utf8' },
      );
      assert.notEqual(cli.status, 0, `${label}: CLI --verify 必须非零退出`);
      const parsed = JSON.parse(cli.stdout);
      assert.equal(parsed.ok, false, `${label}: CLI 输出必须 ok=false`);
    }

    // 同步不得覆盖手调配置
    const before = readFileSync(file, 'utf8');
    const synced = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file], spec: SPEC, videoSpec: VIDEO });
    assert.equal(synced.error, undefined, `${label}: 普通同步不得误覆盖手调配置`);
    const afterBuild = JSON.parse(readFileSync(file, 'utf8')).routes.find(r => r.id === 'praise-build');
    assert.equal(afterBuild.name, 'HandEdited', `${label}: 手调名称应保留`);
    assert.deepEqual(afterBuild.candidates, badCandidates, `${label}: 手调候选不得被覆盖`);
    assert.equal(readFileSync(file, 'utf8'), before, `${label}: 全量已存在路由时磁盘不动`);
  }
});

test('#691 复审回归：merged.model 命中 Opus 5.6 时只记录实际匹配型号并标出来源字段', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-merged-56-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseRoutes = [
    ...selectRoutesForDevice(SPEC, 'm4-pro'),
    ...selectVideoRoutesForDevice(VIDEO, SPEC, 'm4-pro'),
  ];
  const routes = baseRoutes.map(r => (
    r.id === 'praise-build'
      ? {
          ...r,
          candidates: [
            {
              agentKind: 'cc',
              providerId: 'anthropic',
              model: 'claude-opus-5-5',
              effort: 'xhigh',
              merged: { model: 'claude-opus-5-6' },
            },
          ],
        }
      : r
  ));
  const file = join(dir, 'merged-56.json');
  writeFileSync(file, JSON.stringify({ routes }));

  const report = verifyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file], spec: SPEC, videoSpec: VIDEO });
  assert.equal(report.ok, false);
  const hit = report.files[0].forbiddenHits.find(h => h.id === 'praise-build');
  assert.ok(hit, 'praise-build 必须命中 forbiddenHits');
  assert.equal(hit.models.some(m => m.includes('claude-opus-5-5')), false, '不得把未命中的外层 claude-opus-5-5 记进 models');
  assert.ok(hit.models.some(m => m.includes('merged.model') && m.includes('claude-opus-5-6')), 'models 须记录实际命中的 claude-opus-5-6 并标出 merged.model');
  assert.deepEqual(hit.matches, [{ field: 'merged.model', value: 'claude-opus-5-6' }]);
});

test('#691 三轮回归：video-lead 仅剩不可识别模型或非法 harness 候选时预览与实写均阻断不动盘，有效 Astra 照常剥离', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'migrate-identity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseRoutes = [
    ...selectRoutesForDevice(SPEC, 'm4-pro'),
    ...selectVideoRoutesForDevice(VIDEO, SPEC, 'm4-pro'),
  ];
  const opus56 = { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-6', effort: 'high' };
  const baseAstra = baseRoutes.find(r => r.id === 'video-lead').candidates[0];

  for (const [tag, agentKind, model] of [
    ['unknown-model', 'codex', 'unknown'],
    ['bad-harness', 'bad-engine', 'gpt-6.3-astra'],
  ]) {
    await t.test(`5.6 + ${tag} 预览与实写均阻断且磁盘不动`, () => {
      const routes = baseRoutes.map(r => (
        r.id === 'video-lead'
          ? { ...r, candidates: [opus56, { ...baseAstra, agentKind, model }] }
          : r
      ));
      const file = join(dir, `${tag}.json`);
      const initial = JSON.stringify({ routes });
      writeFileSync(file, initial);

      const preview = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file], dryRun: true, spec: SPEC, videoSpec: VIDEO });
      assert.ok(preview.error, `${tag}: 预览阶段必须阻断`);
      assert.equal(preview.results[0].action, 'error', `${tag}: 预览 action 必须为 error`);
      assert.ok(preview.results[0].blockedReasons?.some(b => b.id === 'video-lead'), `${tag}: 预览须返回 blockedReasons`);
      assert.equal(readFileSync(file, 'utf8'), initial, `${tag}: 预览不得改盘`);

      const committed = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [file], spec: SPEC, videoSpec: VIDEO });
      assert.ok(committed.error, `${tag}: 实写阶段必须阻断`);
      assert.equal(committed.results[0].action, 'error', `${tag}: 实写 action 必须为 error`);
      assert.ok(committed.results[0].blockedReasons?.some(b => b.id === 'video-lead'), `${tag}: 实写须返回 blockedReasons`);
      assert.equal(readFileSync(file, 'utf8'), initial, `${tag}: 实写阻断后磁盘必须不动`);
      assert.equal(existsSync(file + '.workspace-routes'), false, `${tag}: 阻断后不得写入状态文件`);
    });
  }

  await t.test('对照：5.6 + 有效 Astra 仍正常剥离且 --verify 全绿', () => {
    const validRoutes = baseRoutes.map(r => (
      r.id === 'video-lead'
        ? { ...r, candidates: [opus56, { ...baseAstra, agentKind: 'codex', model: 'gpt-6.3-astra' }] }
        : r
    ));
    const validFile = join(dir, 'valid-astra.json');
    writeFileSync(validFile, JSON.stringify({ routes: validRoutes }));
    const validPreview = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [validFile], dryRun: true, spec: SPEC, videoSpec: VIDEO });
    assert.equal(validPreview.error, undefined);
    assert.equal(validPreview.results[0].action, 'would-update');
    const validCommit = applyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [validFile], spec: SPEC, videoSpec: VIDEO });
    assert.equal(validCommit.error, undefined);
    assert.equal(validCommit.results[0].action, 'updated');
    assert.deepEqual(validCommit.results[0].sanitized, ['video-lead']);
    const leftModels = JSON.parse(readFileSync(validFile, 'utf8')).routes.find(r => r.id === 'video-lead').candidates.map(c => c.model);
    assert.deepEqual(leftModels, ['gpt-6.3-astra']);
    const verified = verifyModelGroups({ repoRoot: REPO_ROOT, device: 'm4-pro', files: [validFile], spec: SPEC, videoSpec: VIDEO });
    assert.equal(verified.ok, true);
    assert.deepEqual(verified.files[0].unverifiedRoutes, []);
  });
});
