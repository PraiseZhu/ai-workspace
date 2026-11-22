import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  FLEET_DEVICES,
  acquireSingleInstanceLock,
  formatBriefingSummary,
  isIgnoredRelPath,
  parseCliArgs,
  reconcileScope,
} from './sync-fleet.mjs';
import { mergeCodexConfigToml, renderClaudeSettings } from './apply-harness-live.mjs';

test('device roster contains exact 5 workstations and strictly excludes Linux gateway', () => {
  const ids = FLEET_DEVICES.map((d) => d.id);
  assert.deepEqual(ids, ['m1-max', 'm2-air', 'm4-pro', 'm3max', 'praise-playstation']);
  for (const dev of FLEET_DEVICES) {
    assert.notEqual(dev.os, 'linux');
    assert.equal(/bwh|vps/i.test(dev.id + (dev.sshHost || '')), false);
  }
});

test('isIgnoredRelPath blocks secrets, git internals, caches, Syncthing leftovers, and Obsidian workspace UI state', () => {
  assert.equal(isIgnoredRelPath('.git/config'), true);
  assert.equal(isIgnoredRelPath('Codex/node_modules/pkg/index.js'), true);
  assert.equal(isIgnoredRelPath('Claude/.env.local'), true);
  assert.equal(isIgnoredRelPath('Claude/credentials.json'), true);
  assert.equal(isIgnoredRelPath('notes/foo.sync-conflict-20261114-ABC.md'), true);
  assert.equal(isIgnoredRelPath('.stignore'), true);
  assert.equal(isIgnoredRelPath('.obsidian/workspace.json'), true);
  assert.equal(isIgnoredRelPath('.obsidian/workspace-mobile.json'), true);
  assert.equal(isIgnoredRelPath('Codex/history/codex-sessions/2026-09.jsonl'), true);
  assert.equal(isIgnoredRelPath('Codex/reviews/2026-09-10-windows-generation-fx-evidence/demo.png'), true);
  assert.equal(isIgnoredRelPath('Codex/reviews/dump.mp4'), true);

  assert.equal(isIgnoredRelPath('.obsidian/app.json'), false);
  assert.equal(isIgnoredRelPath('Codex/plans/2026-11-22-sync.md'), false);
  assert.equal(isIgnoredRelPath('Praise Space/daily-note.md'), false);
});

test('SHA-256 deduplication and single-device edit propagate cleanly with zero false conflicts', () => {
  const baseEntry = { sha256: 'sha-v1', mtimeMs: 1000, size: 10 };
  const editedEntry = { sha256: 'sha-v2', mtimeMs: 2000, size: 14 };

  const baselines = {
    'm1-max': { 'Codex/plans/a.md': baseEntry },
    'm2-air': { 'Codex/plans/a.md': baseEntry },
    'm4-pro': { 'Codex/plans/a.md': baseEntry },
  };
  const manifests = {
    'm1-max': { 'Codex/plans/a.md': baseEntry },
    'm2-air': { 'Codex/plans/a.md': editedEntry }, // Edited on Air
    'm4-pro': { 'Codex/plans/a.md': baseEntry },
  };

  const res = reconcileScope({
    onlineIds: ['m1-max', 'm2-air', 'm4-pro'],
    manifests,
    baselines,
    tombstones: {},
    nowMs: 3000,
  });

  assert.equal(res.conflicts.length, 0);
  assert.equal(res.canonical['Codex/plans/a.md'].sha256, 'sha-v2');
  assert.equal(res.canonical['Codex/plans/a.md'].sourceDevice, 'm2-air');
  assert.equal(res.actions['m1-max'].toReceive.length, 1);
  assert.equal(res.actions['m4-pro'].toReceive.length, 1);
  assert.equal(res.actions['m2-air'].toReceive.length, 0);
});

test('concurrent divergent edits pick newest mtime (tie-broken by priority) and record lossless conflict', () => {
  const base = { sha256: 'sha-v1', mtimeMs: 1000, size: 10 };
  const baselines = {
    'm1-max': { 'note.md': base },
    'm2-air': { 'note.md': base },
  };
  const manifests = {
    'm1-max': { 'note.md': { sha256: 'sha-pro', mtimeMs: 5000, size: 12 } },
    'm2-air': { 'note.md': { sha256: 'sha-air', mtimeMs: 5000, size: 15 } }, // exact same mtime -> m1-max wins by priority
  };

  const res = reconcileScope({
    onlineIds: ['m1-max', 'm2-air'],
    manifests,
    baselines,
    tombstones: {},
    nowMs: 6000,
  });

  assert.equal(res.canonical['note.md'].sha256, 'sha-pro');
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].winnerDevice, 'm1-max');
  assert.equal(res.conflicts[0].losers[0].device, 'm2-air');
  assert.equal(res.actions['m2-air'].toReceive[0].sha256, 'sha-pro');
});

test('180-day tombstone deletes unmodified copies and prevents offline device resurrection, while modify beats delete', () => {
  const base = { sha256: 'sha-old', mtimeMs: 1000, size: 20 };

  // Round 1: m1-max deletes old.md while m4-pro still has unmodified old.md
  const r1 = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro'],
    baselines: {
      'm1-max': { 'old.md': base, 'edited.md': base },
      'm4-pro': { 'old.md': base, 'edited.md': base },
    },
    manifests: {
      'm1-max': {}, // deleted both on m1-max
      'm4-pro': {
        'old.md': base, // unmodified -> should be deleted
        'edited.md': { sha256: 'sha-new', mtimeMs: 2500, size: 30 }, // modified -> modify beats delete!
      },
    },
    tombstones: {},
    nowMs: 3000,
  });

  assert.equal(Boolean(r1.canonical['old.md']), false);
  assert.deepEqual(r1.actions['m4-pro'].toDelete, ['old.md']);
  assert.ok(r1.nextTombstones['old.md']);
  assert.equal(r1.canonical['edited.md'].sha256, 'sha-new');
  assert.equal(r1.actions['m1-max'].toReceive[0].relPath, 'edited.md');

  // Round 2: previously offline m3max wakes up carrying stale old.md -> tombstone prevents resurrection!
  const r2 = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro', 'm3max'],
    baselines: {
      'm1-max': {},
      'm4-pro': {},
      'm3max': {}, // even without baseline, matching tombstone sha256/mtime is blocked
    },
    manifests: {
      'm1-max': {},
      'm4-pro': {},
      'm3max': { 'old.md': base },
    },
    tombstones: r1.nextTombstones,
    nowMs: 4000,
  });

  assert.equal(Boolean(r2.canonical['old.md']), false);
  assert.deepEqual(r2.actions['m3max'].toDelete, ['old.md']);
});

test('mass-delete safety gate blocks accidental wipe >15% & >10 files', () => {
  const baseFiles = {};
  for (let i = 1; i <= 20; i += 1) {
    baseFiles[`doc-${i}.md`] = { sha256: `s-${i}`, mtimeMs: 1000, size: 5 };
  }
  const res = reconcileScope({
    onlineIds: ['m1-max', 'm4-pro'],
    baselines: { 'm1-max': baseFiles, 'm4-pro': baseFiles },
    manifests: {
      'm1-max': {}, // wiped all 20 files!
      'm4-pro': baseFiles,
    },
    tombstones: {},
    nowMs: 2000,
  });

  assert.deepEqual(res.massDeleteBlocked, ['m1-max']);
  assert.equal(res.alerts.length, 1);
  assert.equal(Object.keys(res.canonical).length, 20);
  assert.equal(res.actions['m4-pro'].toDelete.length, 0);
});

test('single-instance lock blocks concurrent live PID and reclaims stale lock', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = join(dir, 'sync.lock');

  // Simulate another live PID (parent pid is alive) holding a fresh lock
  writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, startedAtMs: 10_000 }));
  const blocked = acquireSingleInstanceLock(lockPath, 12_000);
  assert.equal(blocked.acquired, false);

  // Stale lock (>15 min old) is automatically reclaimed
  const reclaimed = acquireSingleInstanceLock(lockPath, 10_000 + 20 * 60 * 1000);
  assert.equal(reclaimed.acquired, true);
  reclaimed.release();
});

test('renderClaudeSettings & mergeCodexConfigToml preserve local secrets/providers and adapt Windows/Mac paths', () => {
  const existingClaude = {
    model: 'claude-opus-4-8',
    apiKeyHelper: 'my-secret-helper',
    env: { ANTHROPIC_API_KEY: 'secret-never-touch' },
    permissions: { allow: ['Read'], deny: ['Read(**/.env)'] },
    hooks: {
      Stop: [{ matcher: '', hooks: [{ type: 'command', command: '~/.codeisland/codeisland-hook.sh' }] }],
    },
  };
  const sharedClaude = {
    effortLevel: 'xhigh',
    permissionsDenyShared: ['Read(**/.env)', 'Read({{HOME}}/.claude/.credentials.json)'],
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'node "{{CLAUDE_DIR}}/scripts/hooks/gh-body-guard.js"' }],
        },
        {
          platforms: ['darwin', 'linux'],
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'node "{{CLAUDE_DIR}}/scripts/hooks/zsh-pitfall-guard.js"' }],
        },
      ],
      Stop: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: 'node "{{CLAUDE_DIR}}/scripts/hooks/conclusion-first-gate.js"' }],
        },
      ],
    },
  };

  const winRendered = renderClaudeSettings(existingClaude, sharedClaude, {
    platform: 'win32',
    homeDir: 'C:\\Users\\Administrator',
    claudeDir: 'C:\\Users\\Administrator\\.claude',
    aiAgentDir: 'D:\\Users\\praise\\AI-Agent',
    hasTokenOptimizer: false,
  });

  assert.equal(winRendered.env.ANTHROPIC_API_KEY, 'secret-never-touch');
  assert.equal(winRendered.apiKeyHelper, 'my-secret-helper');
  assert.ok(winRendered.permissions.deny.includes('Read(C:/Users/Administrator/.claude/.credentials.json)'));
  // Windows excludes darwin-only zsh-pitfall-guard, keeps gh-body-guard with forward slashes, and preserves local codeisland hook
  assert.equal(winRendered.hooks.PreToolUse.length, 1);
  assert.match(winRendered.hooks.PreToolUse[0].hooks[0].command, /C:\/Users\/Administrator\/\.claude\/scripts\/hooks\/gh-body-guard\.js/);
  assert.equal(winRendered.hooks.Stop.length, 2);

  const existingToml = `model = "gpt-5.6-sol"\npersonality = "friendly"\n\n[model_providers.custom]\nbase_url = "http://127.0.0.1:3425/v1"\n`;
  const nextToml = mergeCodexConfigToml(existingToml, {
    topLevel: { personality: 'pragmatic', model_reasoning_effort: 'xhigh' },
    features: { hooks: true, memories: true },
  });
  assert.match(nextToml, /model = "gpt-5.6-sol"/);
  assert.match(nextToml, /personality = "pragmatic"/);
  assert.match(nextToml, /model_reasoning_effort = "xhigh"/);
  assert.match(nextToml, /\[model_providers\.custom\]/);
  assert.match(nextToml, /\[features\]\nhooks = true\nmemories = true/);
});

test('parseCliArgs supports --briefing and formatBriefingSummary renders concise 3-line telemetry', () => {
  const opts = parseCliArgs(['check', '--briefing', '--state-dir', '/tmp/s']);
  assert.equal(opts.mode, 'check');
  assert.equal(opts.briefing, true);
  assert.equal(opts.stateDir, '/tmp/s');

  const summary = formatBriefingSummary({
    status: 'OK',
    durationMs: 34_200,
    onlineDevices: ['m1-max', 'm2-air', 'm4-pro', 'm3max', 'praise-playstation'],
    offlineDevices: [],
    conflicts_count: 0,
    alerts: [],
    git: {
      'm4-pro': { ffUpdated: ['Project CINDY'], cleanUpToDate: 12, dirtySkipped: ['Project Torchlight Beacon'] },
    },
    workspaceDocs: { canonicalFiles: 10759, distributedCount: 2 },
    obsidian: { canonicalFiles: 10413, distributedCount: 1 },
  });
  assert.match(summary, /status=OK \| online=5\/5 \| duration=34\.2s/);
  assert.match(summary, /ffUpdated=1 \(m4-pro:Project CINDY\), cleanUpToDate=12, dirtySkipped=1/);
  assert.match(summary, /workspace=10759 \(\+2\), obsidian=10413 \(\+1\) \| conflicts=0 \| alerts=0/);
});
