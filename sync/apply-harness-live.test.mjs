// @ts-check
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BASH_ENV_MARKER_END, BASH_ENV_MARKER_START, GH_BODY_GUARD_MARKER_END, GH_BODY_GUARD_MARKER_START, GIT_GUARD_MARKER_END, GIT_GUARD_MARKER_START, RETIRED_CLAUDE_DIRS, RETIRED_CLAUDE_FILES, RETIRED_CODEX_SKILLS, RM_GUARD_MARKER_END, RM_GUARD_MARKER_START, applyHarnessLive, applyRmGuard, installSkills, mergeCodexConfigToml, planShellGuards, retargetDirLink, renderClaudeSettings, sanitizeLegacyAllowRules, sanitizeLegacyDenyRules, toShellPosixPath, upsertManagedBlock, validateTomlSyntax } from './apply-harness-live.mjs';

test('backs up and links all nine task workflow entries at their existing paths', (context) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-task-workflow-'));
  context.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const source = join(aiAgentDir, 'Claude/capabilities/source');
  const files = {
    'templates/pr-body.md': 'templates/task/pr-body.md',
    'templates/task-issue-parent.md': 'templates/task/task-issue-parent.md',
    'templates/task-issue-child.md': 'templates/task/task-issue-child.md',
    'scripts/check-pr-issue.sh': 'scripts/gates/check-pr-issue.sh',
    'scripts/check-pr-body.sh': 'scripts/gates/check-pr-body.sh',
    'scripts/make-pr-body.sh': 'scripts/gates/make-pr-body.sh',
    'scripts/pr-body.py': 'scripts/gates/pr-body.py',
    'scripts/wait-ci.mjs': 'scripts/gates/wait-ci.mjs',
  };
  for (const runtime of [...Object.keys(files), 'templates/examples/local.md', 'scripts/other.py']) {
    const path = join(source, runtime);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, runtime);
  }

  const options = { homeDir, aiAgentDir, repoRoot };
  const dryRun = applyHarnessLive({ ...options, dryRun: true });
  const installed = (result, runtime) => result.links.find(({ linkPath }) => linkPath === join(source, runtime));
  assert.equal(installed(dryRun, 'templates/pr-body.md').action, 'would-link');
  assert.equal(lstatSync(join(source, 'templates/pr-body.md')).isFile(), true);

  const first = applyHarnessLive(options);
  for (const [runtime, canonical] of Object.entries(files)) {
    const { action, linkPath, backupPath } = installed(first, runtime);
    assert.equal(action, 'linked');
    assert.equal(resolve(dirname(linkPath), readlinkSync(linkPath)), join(repoRoot, canonical));
    assert.equal(readFileSync(backupPath, 'utf8'), runtime);
    assert.deepEqual(readFileSync(linkPath), readFileSync(join(repoRoot, canonical)));
  }
  const examples = installed(first, 'templates/examples');
  assert.equal(examples.action, 'linked');
  assert.equal(resolve(dirname(examples.linkPath), readlinkSync(examples.linkPath)), join(repoRoot, 'templates/task/examples'));
  assert.equal(readFileSync(join(examples.backupPath, 'local.md'), 'utf8'), 'templates/examples/local.md');
  assert.equal(readFileSync(join(source, 'scripts/other.py'), 'utf8'), 'scripts/other.py');

  const second = applyHarnessLive(options);
  for (const runtime of [...Object.keys(files), 'templates/examples']) {
    assert.equal(installed(second, runtime).action, 'unchanged');
  }

  const issue = join(repoRoot, 'templates/task/examples/task-issue-example.md');
  const args = ['PraiseZhu/ai-workspace#73', '--issue-file', issue];
  const fromRepo = execFileSync('bash', [join(repoRoot, 'scripts/gates/make-pr-body.sh'), ...args]);
  const fromRuntime = execFileSync('bash', [join(source, 'scripts/make-pr-body.sh'), ...args]);
  assert.deepEqual(fromRuntime, fromRepo);
  const body = fromRepo.toString('utf8');
  assert.match(body, /^1\. 有没有部件/m);
  assert.match(body, /^2\. 有没有从一个界面进到另一个界面/m);
  assert.match(body, /^3\. 用户要连续操作几步/m);
  assert.match(body, /^- 形态：/m);
  assert.match(body, /^- 流程：/m);
});

const paths = {
  homeDir: '/fixture/home',
  claudeDir: '/fixture/home/.claude',
  aiAgentDir: '/fixture/home/AI-Agent',
};

const retiredHook = {
  type: 'command',
  command: 'node /fixture/home/.claude/hooks/keel-stop-gate.js',
};
const codeIslandHook = {
  type: 'command',
  command: 'bash /fixture/home/.claude/hooks/codeisland-hook.sh',
};

test('keeps only CodeIsland when both machine-local hooks are configured', () => {
  const existing = {
    hooks: { Stop: [{ hooks: [retiredHook] }, { hooks: [codeIslandHook] }] },
  };

  const rendered = renderClaudeSettings(existing, { hooks: {} }, paths);

  assert.deepEqual(rendered.hooks, {
    Stop: [{ hooks: [codeIslandHook] }],
  });
  assert.deepEqual(existing.hooks.Stop, [{ hooks: [retiredHook] }, { hooks: [codeIslandHook] }]);
});

test('removes retired hooks from a group that also contains CodeIsland', () => {
  const existing = {
    hooks: {
      Stop: [{ matcher: 'local', hooks: [retiredHook, codeIslandHook] }],
      Notification: [{ hooks: [retiredHook] }],
    },
  };
  const shared = {
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node {{CLAUDE_DIR}}/hooks/shared.js' }] }] },
  };

  const rendered = renderClaudeSettings(existing, shared, paths);

  assert.deepEqual(rendered.hooks, {
    Stop: [
      { hooks: [{ type: 'command', command: 'node /fixture/home/.claude/hooks/shared.js' }] },
      { matcher: 'local', hooks: [codeIslandHook] },
    ],
  });
});

test('retires linux-pr-test.sh across synced ~/.claude/scripts directories', (t) => {
  assert.ok(RETIRED_CLAUDE_FILES.includes('scripts/fleet/runners/linux-pr-test.sh'));
  const root = mkdtempSync(join(tmpdir(), 'harness-retired-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const legacyRunner = join(homeDir, '.claude', 'scripts', 'fleet', 'runners', 'linux-pr-test.sh');
  mkdirSync(dirname(legacyRunner), { recursive: true });
  writeFileSync(legacyRunner, '#!/usr/bin/env bash\necho legacy\n');
  const testRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const res = applyHarnessLive({ homeDir, aiAgentDir, repoRoot: testRepoRoot });
  assert.ok(res.retiredClaudeFilesRemoved.includes('scripts/fleet/runners/linux-pr-test.sh'));
  assert.equal(existsSync(legacyRunner), false);
});

const UNUSED_LANGUAGE_COMMANDS = [
  'cpp-build', 'cpp-review', 'cpp-test',
  'flutter-build', 'flutter-review', 'flutter-test',
  'gradle-build',
  'kotlin-build', 'kotlin-review', 'kotlin-test',
].map((name) => `commands/${name}.md`);

test('retires the 10 unused C++/Flutter/Kotlin/Gradle commands from the repo and from installed ~/.claude/commands', (t) => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  for (const rel of UNUSED_LANGUAGE_COMMANDS) {
    assert.ok(RETIRED_CLAUDE_FILES.includes(rel), `${rel} must be listed as retired`);
    assert.equal(existsSync(join(repoRoot, 'claude', rel)), false, `${rel} must be deleted from the repo`);
  }
  const root = mkdtempSync(join(tmpdir(), 'harness-retired-commands-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const commandsDir = join(homeDir, '.claude', 'commands');
  mkdirSync(commandsDir, { recursive: true });
  for (const rel of UNUSED_LANGUAGE_COMMANDS) writeFileSync(join(homeDir, '.claude', rel), `# ${rel}\n`);
  writeFileSync(join(commandsDir, 'machine-local.md'), '# keep me\n');

  const res = applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot });
  for (const rel of UNUSED_LANGUAGE_COMMANDS) {
    assert.ok(res.retiredClaudeFilesRemoved.includes(rel), `${rel} must be reported as removed`);
    assert.equal(existsSync(join(homeDir, '.claude', rel)), false, `${rel} must be removed from ~/.claude`);
  }
  assert.equal(readFileSync(join(commandsDir, 'machine-local.md'), 'utf8'), '# keep me\n');
  assert.ok(existsSync(join(commandsDir, 'spec1.md')), 'other repo commands are still installed');
});

test('skipClaudeMd removes only a managed ~/.claude/CLAUDE.md and keeps the other rule links', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-skip-claude-md-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const claudeMd = join(homeDir, '.claude', 'CLAUDE.md');
  const agentsMd = join(homeDir, '.claude', 'AGENTS.md');
  const globalClaudeMd = join(aiAgentDir, 'Claude', 'capabilities', 'source', 'global-rules', 'CLAUDE.md');
  const linkAction = (res) => res.links.find((l) => l.linkPath === claudeMd)?.action;

  // Default (workstations): the link is installed.
  applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
  assert.equal(lstatSync(claudeMd).isSymbolicLink(), true);

  // Dry run reports the removal without touching the link.
  assert.equal(linkAction(applyHarnessLive({ homeDir, aiAgentDir, repoRoot, skipClaudeMd: true, dryRun: true })), 'would-remove');
  assert.equal(lstatSync(claudeMd).isSymbolicLink(), true);

  // Gateway: the managed link goes away, AGENTS.md stays; a second run is a no-op.
  assert.equal(linkAction(applyHarnessLive({ homeDir, aiAgentDir, repoRoot, skipClaudeMd: true })), 'removed');
  assert.equal(lstatSync(claudeMd, { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(agentsMd).isSymbolicLink(), true);
  assert.equal(linkAction(applyHarnessLive({ homeDir, aiAgentDir, repoRoot, skipClaudeMd: true })), 'absent');

  // A copied-fallback file with the same bytes is managed too.
  writeFileSync(claudeMd, readFileSync(globalClaudeMd));
  assert.equal(linkAction(applyHarnessLive({ homeDir, aiAgentDir, repoRoot, skipClaudeMd: true })), 'removed');
  assert.equal(existsSync(claudeMd), false);

  // Hand-written content and links to elsewhere are never removed.
  writeFileSync(claudeMd, '# my own notes\n');
  assert.equal(linkAction(applyHarnessLive({ homeDir, aiAgentDir, repoRoot, skipClaudeMd: true })), 'kept-unmanaged');
  assert.equal(readFileSync(claudeMd, 'utf8'), '# my own notes\n');
  rmSync(claudeMd);
  const elsewhere = join(root, 'elsewhere.md');
  writeFileSync(elsewhere, '# elsewhere\n');
  symlinkSync(elsewhere, claudeMd);
  assert.equal(linkAction(applyHarnessLive({ homeDir, aiAgentDir, repoRoot, skipClaudeMd: true })), 'kept-unmanaged');
  assert.equal(readlinkSync(claudeMd), elsewhere);
});

test('CLI flag --skip-claude-md reaches applyHarnessLive (dry run in a fake HOME)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-skip-claude-md-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  assert.notEqual(resolve(homeDir), resolve(process.env.HOME || ''), 'fake HOME must differ from the real HOME');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot, platform: 'linux' });
  const claudeMd = join(homeDir, '.claude', 'CLAUDE.md');
  assert.equal(lstatSync(claudeMd).isSymbolicLink(), true);
  const run = (...extra) =>
    JSON.parse(
      execFileSync(process.execPath, [join(repoRoot, 'sync', 'apply-harness-live.mjs'), '--json', '--dry-run', ...extra], {
        encoding: 'utf8',
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
      }),
    ).links.find((l) => l.linkPath === claudeMd)?.action;
  assert.equal(run('--skip-claude-md'), 'would-remove');
  assert.equal(run(), 'unchanged');
  assert.equal(lstatSync(claudeMd).isSymbolicLink(), true);
});

test('sanitizeLegacyDenyRules drops broken single-slash paths and legacy Bash find/sort drift while keeping valid rules', () => {
  const cleaned = sanitizeLegacyDenyRules([
    'Read(/Users/praise/.ssh/id_*)',
    'Read(/home/cindy/.claude/.credentials.json)',
    'Read(/root/.ssh/**)',
    'Read(/**/*.key)',
    'Bash(find * -exec*)',
    'Bash(sort * -o*)',
    'Read(~/.claude/cindy-long-lived-token*)',
    'Read(//root/.ssh/**)',
    'Read(~/Library/Application Support/Google/Chrome/**/Cookies*)',
  ]);
  assert.deepEqual(cleaned, [
    'Read(~/.claude/cindy-long-lived-token*)',
    'Read(//root/.ssh/**)',
    'Read(~/Library/Application Support/Google/Chrome/**/Cookies*)',
  ]);
});

test('mergeCodexConfigToml handles [[array_table]], deduplicates [desktop], and strips stale proxy/opus-4 shell env', () => {
  const input = [
    'model = "gpt-5.6-sol"',
    '',
    '[desktop] # first',
    'git-pr-instructions = "满足服务器审查机进场条件并完成规定审查才转 Ready，再交 mini 盯梢"',
    '',
    '[shell_environment_policy.set]',
    'ANTHROPIC_BASE_URL = "https://llm-proxy.example.invalid"',
    'ANTHROPIC_DEFAULT_OPUS_MODEL = "claude-opus-4-8"',
    'KEEP_ME = "ok"',
    '',
    '[[skills.config]]',
    'name = "demo"',
    '',
    '[desktop]',
    'extra_key = true',
    '',
    '[features]',
    'hooks = false',
  ].join('\n');
  const out = mergeCodexConfigToml(
    input,
    { topLevel: { model: 'gpt-6.2-sol' }, features: { hooks: true } },
    { staleHosts: ['llm-proxy.example.invalid'] },
  );
  assert.match(out, /^model = "gpt-6\.2-sol"/m);
  assert.equal((out.match(/^\[desktop\]/gm) || []).length, 1);
  assert.equal(out.includes('llm-proxy.example.invalid'), false);
  assert.equal(out.includes('claude-opus-4'), false);
  assert.equal(out.includes('KEEP_ME = "ok"'), true);
  assert.equal(out.includes('满足服务器审查机进场条件'), false);
  assert.match(out, /\[\[skills\.config\]\]/);
  assert.match(out, /\[features\]\nhooks = true/);
});

test('applyHarnessLive syncs antigravity-cli deny settings and removes retired codex skills & .stignore', (context) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-agy-codex-'));
  context.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  for (const sk of RETIRED_CODEX_SKILLS) {
    mkdirSync(join(homeDir, '.codex', 'skills', sk), { recursive: true });
    writeFileSync(join(homeDir, '.codex', 'skills', sk, 'SKILL.md'), 'retired');
  }
  mkdirSync(join(homeDir, '.claude', 'prompts'), { recursive: true });
  writeFileSync(join(homeDir, '.claude', '.stignore'), 'old');
  writeFileSync(join(homeDir, '.claude', 'prompts', 'opus-paradigm.md'), 'old');

  const res = applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
  assert.equal(res.antigravitySettingsChanged, true);
  const agy = JSON.parse(readFileSync(join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  assert.ok(agy.permissions.deny.includes('Read(~/.claude/cindy-long-lived-token*)'));
  for (const sk of RETIRED_CODEX_SKILLS) {
    assert.equal(existsSync(join(homeDir, '.codex', 'skills', sk)), false);
  }
  assert.equal(existsSync(join(homeDir, '.claude', '.stignore')), false);
  assert.equal(existsSync(join(homeDir, '.claude', 'prompts', 'opus-paradigm.md')), false);
});

test('mergeCodexConfigToml replaces multiline git-pr-instructions and merges separated duplicate [desktop] without leaking into [[skills.config]]', () => {
  const dq3 = '"'.repeat(3);
  const input = [
    'model = "gpt-5.6-sol"',
    '',
    '[desktop]',
    `git-pr-instructions = ${dq3}`,
    '满足服务器审查机进场条件并完成规定审查才转 Ready，',
    '再交 mini 盯梢',
    dq3,
    'keep_first = "yes"',
    '',
    '[[skills.config]]',
    'name = "demo"',
    '',
    '[desktop]',
    'extra_key = true',
    '',
    '[features]',
    'hooks = false',
  ].join('\n');
  const out = mergeCodexConfigToml(input, { topLevel: { model: 'gpt-6.2-sol' }, features: { hooks: true } });
  const check = validateTomlSyntax(out);
  assert.equal(check.ok, true, `merged TOML must be valid: ${check.error || ''}`);
  assert.equal(out.includes('满足服务器审查机进场条件'), false);
  assert.equal(out.includes('再交 mini 盯梢'), false);
  assert.equal(out.includes(dq3), false, 'multiline closing delimiter must not be left dangling');
  const desktopIdx = out.indexOf('[desktop]');
  const skillsIdx = out.indexOf('[[skills.config]]');
  const extraIdx = out.indexOf('extra_key = true');
  assert.ok(desktopIdx >= 0 && skillsIdx > desktopIdx, 'expected [desktop] before [[skills.config]]');
  assert.ok(extraIdx > desktopIdx && extraIdx < skillsIdx, 'extra_key must stay inside [desktop], not leak into [[skills.config]]');
  assert.equal((out.match(/^\[desktop\]/gm) || []).length, 1);
});

test('applyHarnessLive preserves 0600 permissions, skips corrupt Antigravity JSON without overwriting, and removes dangling retired skill symlinks', (context) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-hardening-edge-'));
  context.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  mkdirSync(join(homeDir, '.codex', 'skills'), { recursive: true });
  const dangling = join(homeDir, '.codex', 'skills', 'jev-codex');
  symlinkSync(join(homeDir, 'nonexistent-target'), dangling);

  const agyPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
  mkdirSync(dirname(agyPath), { recursive: true });
  writeFileSync(agyPath, JSON.stringify({ localKeep: 'ok' }, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(agyPath, 0o600);

  const res1 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
  assert.equal(res1.antigravitySettingsChanged, true);
  assert.equal(res1.antigravitySettingsError, undefined);
  assert.ok(res1.retiredCodexSkillsRemoved.includes('jev-codex'));
  assert.equal(lstatSync(dangling, { throwIfNoEntry: false }), undefined);
  const parsedAgy = JSON.parse(readFileSync(agyPath, 'utf8'));
  assert.equal(parsedAgy.localKeep, 'ok');
  assert.ok(parsedAgy.permissions.deny.includes('Read(~/.claude-cindy-*/**)'));
  if (process.platform !== 'win32') {
    assert.equal(statSync(agyPath).mode & 0o777, 0o600, 'antigravity settings must keep 0600 permissions');
    assert.equal(statSync(join(homeDir, '.claude', 'settings.json')).mode & 0o777, 0o600, 'claude settings must have 0600 permissions');
  }

  const jsoncContent = '{\n  // user comment\n  "keepCommented": true\n}\n';
  writeFileSync(agyPath, jsoncContent, 'utf8');
  const res2 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
  assert.equal(res2.antigravitySettingsChanged, false);
  assert.ok(res2.antigravitySettingsError, 'must report antigravitySettingsError on parse failure');
  assert.equal(readFileSync(agyPath, 'utf8'), jsoncContent, 'must preserve original file untouched on parse error');
});

test('round-2 hardening: safe JSON errors (no raw secret leak), chmod 0644->0600 on unchanged content, comment-safe TOML sanitization, pure-JS duplicate-key rejection', (context) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-r2-hardening-'));
  context.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  // 1) Inline comment mentioning stale proxy host must NOT delete valid shell env var
  const commentToml = [
    '[shell_environment_policy.set]',
    'KEEP_VAR = "safe" # migrated away from llm-proxy.example.invalid',
    'ANTHROPIC_BASE_URL = "https://llm-proxy.example.invalid"',
  ].join('\n');
  const cleanedToml = mergeCodexConfigToml(
    commentToml,
    { topLevel: { model: 'gpt-6.2-sol' }, features: { hooks: true } },
    { staleHosts: ['llm-proxy.example.invalid'] },
  );
  assert.ok(cleanedToml.includes('KEEP_VAR = "safe"'), 'valid var with stale proxy comment must be preserved');
  assert.equal(cleanedToml.includes('ANTHROPIC_BASE_URL'), false, 'retired proxy value must be removed');

  // 2) Duplicate key inside TOML table must be rejected in pure JS even without Python
  const dupKeyToml = '[other]\nfoo = 1\nfoo = 2\n';
  const dupCheck = validateTomlSyntax(dupKeyToml);
  assert.equal(dupCheck.ok, false);
  assert.match(dupCheck.error, /duplicate-toml-key/);

  // 3) Unchanged settings file with loose 0644 permissions must be tightened to 0600 on rerun
  const resInit = applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
  assert.equal(resInit.antigravitySettingsChanged, true);
  const agyPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
  const claudePath = join(homeDir, '.claude', 'settings.json');
  if (process.platform !== 'win32') {
    chmodSync(agyPath, 0o644);
    chmodSync(claudePath, 0o644);
    const resChmod = applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
    assert.equal(resChmod.antigravitySettingsChanged, true);
    assert.equal(resChmod.claudeSettingsChanged, true);
    assert.equal(statSync(agyPath).mode & 0o777, 0o600);
    assert.equal(statSync(claudePath).mode & 0o777, 0o600);
  }

  // 4) Corrupt JSON containing a synthetic secret token must NEVER leak that token into antigravitySettingsError
  const sentinel = 'SENTINEL_SECRET_VALUE_DO_NOT_LEAK_9988';
  writeFileSync(agyPath, `{ invalid ${sentinel} }`, 'utf8');
  const resErr = applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
  assert.equal(resErr.antigravitySettingsChanged, false);
  assert.ok(resErr.antigravitySettingsError, 'must report safe error');
  assert.equal(resErr.antigravitySettingsError.includes(sentinel), false, 'error string must never include raw config contents');
  assert.match(resErr.antigravitySettingsError, /^invalid-json/);
});

test('round-3 TOML validator: accepts spaced dotted keys & array subtables, and rejects missing values & unclosed inline tables even without Python', async (context) => {
  const { parseTomlStrict } = await import('./toml-validate.mjs');
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-r3-toml-'));
  context.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  const validComplex = [
    'model = "gpt-5.6-sol"',
    '[mcp_servers.demo]',
    'env . REVIEW_EXAMPLE = "1"',
    '',
    '[[skills.config]]',
    'name = "a"',
    '[skills.config.meta]',
    'enabled = true',
    '',
    '[[skills.config]]',
    'name = "b"',
    '[skills.config.meta]',
    'enabled = false',
  ].join('\n');
  assert.doesNotThrow(() => parseTomlStrict(validComplex));
  const mergedComplex = mergeCodexConfigToml(validComplex, { topLevel: { model: 'gpt-6.2-sol' }, features: { hooks: true } });
  assert.doesNotThrow(() => parseTomlStrict(mergedComplex));
  assert.equal(validateTomlSyntax(mergedComplex).ok, true);

  assert.throws(() => parseTomlStrict('[mcp]\ncommand =\n'), /missing-toml-value/);
  assert.throws(() => parseTomlStrict('[mcp]\ninline = { a = 1\n'), /inline-table/);
  assert.throws(() => parseTomlStrict('[other]\nfoo = 1\nfoo = 2\n'), /duplicate-toml-key/);
  assert.throws(() => parseTomlStrict('env.KEY = "1"\nenv."\\u004bEY" = "2"\n'), /duplicate-toml-key/);
  const dupResult = validateTomlSyntax('[other]\nfoo = 1\nfoo = 2\n');
  assert.equal(dupResult.ok, false);
  assert.match(dupResult.error, /^duplicate-toml-key \(line 3/);

  // 2b) Explicitly isolate away Python on PATH and verify pure-JS fallback blocks escaped duplicate key in applyHarnessLive
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = '';
    const escDupRes = validateTomlSyntax('env.KEY = "1"\nenv."\\u004bEY" = "2"\n');
    assert.equal(escDupRes.ok, false);
    assert.match(escDupRes.error, /^duplicate-toml-key/);
  } finally {
    process.env.PATH = savedPath;
  }

  const codexCfg = join(homeDir, '.codex', 'config.toml');
  mkdirSync(dirname(codexCfg), { recursive: true });
  const broken = '[mcp_servers.bad]\ncommand =\n';
  writeFileSync(codexCfg, broken, 'utf8');
  const res = applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
  assert.equal(res.codexConfigChanged, false);
  assert.ok(res.codexConfigError, 'must report codexConfigError on missing TOML value');
  assert.equal(readFileSync(codexCfg, 'utf8'), broken, 'must preserve original config.toml on validation failure');
});

test('validateTomlSyntax skips Windows Store python3 stub (exit 9009) and fake exit-0 wrappers cleanly', (context) => {
  if (process.platform === 'win32') return;
  const binDir = mkdtempSync(join(tmpdir(), 'fake-win-stub-'));
  context.after(() => rmSync(binDir, { recursive: true, force: true }));
  // Simulate Microsoft Store python3.exe stub that exits non-zero (e.g. 9009 / 49) without TOMLDecodeError
  const stub9009 = join(binDir, 'python3');
  writeFileSync(stub9009, '#!/bin/sh\necho "Python was not found" >&2\nexit 49\n', { mode: 0o755 });
  chmodSync(stub9009, 0o755);
  // Simulate a fake exit-0 wrapper without TOMLLIB_OK sentinel
  const stubZero = join(binDir, 'python');
  writeFileSync(stubZero, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  chmodSync(stubZero, 0o755);

  const savedPath = process.env.PATH;
  try {
    process.env.PATH = binDir;
    const okRes = validateTomlSyntax('model = "gpt-6.2-sol"\n[features]\nhooks = true\n');
    assert.equal(okRes.ok, true, `valid TOML must pass when python3 is a stub: ${okRes.error || ''}`);
    const badRes = validateTomlSyntax('[mcp]\ncommand =\n');
    assert.equal(badRes.ok, false, 'invalid TOML must still be rejected by pure-JS fallback even if python exits 0 without sentinel');
  } finally {
    process.env.PATH = savedPath;
  }
});

test('validateTomlSyntax rejects unescaped control chars in JS fallback, ignores arg-echoing wrappers, and anchors line numbers', async (context) => {
  const { parseTomlStrict } = await import('./toml-validate.mjs');
  // 1) Control char U+0001 in basic/literal/multiline strings & comments must be rejected by JS fallback
  assert.throws(() => parseTomlStrict('k = "bad\x01val"\n'), /invalid-toml-control-char/);
  assert.throws(() => parseTomlStrict("k = 'bad\x01val'\n"), /invalid-toml-control-char/);
  assert.throws(() => parseTomlStrict('k = "ok" # bad\x01comment\n'), /invalid-toml-control-char/);

  // 2) Duplicate table whose name contains "line 99" must report the real line number (line 3), not 99
  const tricky = '["line 99"]\na = 1\n["line 99"]\nb = 2\n';
  const trickyRes = validateTomlSyntax(tricky);
  assert.equal(trickyRes.ok, false);
  assert.equal(trickyRes.error.includes('99'), false, `must not mistake table name for line number: ${trickyRes.error}`);

  if (process.platform === 'win32') return;
  // 3) Arg-echoing wrapper on python3 that echoes -c script to stderr and exits 1 must be skipped cleanly
  const binDir = mkdtempSync(join(tmpdir(), 'fake-echo-wrapper-'));
  context.after(() => rmSync(binDir, { recursive: true, force: true }));
  const echoStub = join(binDir, 'python3');
  writeFileSync(echoStub, '#!/bin/sh\nprintf "%s\\n" "$*" >&2\nexit 1\n', { mode: 0o755 });
  chmodSync(echoStub, 0o755);

  const savedPath = process.env.PATH;
  try {
    process.env.PATH = binDir;
    assert.equal(validateTomlSyntax('model = "gpt-6.2-sol"\n').ok, true, 'valid TOML must not be rejected by arg-echoing wrapper');
    assert.equal(validateTomlSyntax('k = "bad\x01val"\n').ok, false, 'control char must still be rejected by JS fallback');
  } finally {
    process.env.PATH = savedPath;
  }
});

test('validateTomlSyntax handles noisy wrapper lines around real python3, ignores stdin-echoing cat wrappers, and rejects invalid TOML dates in JS fallback', async (context) => {
  const { parseTomlStrict } = await import('./toml-validate.mjs');
  assert.throws(() => parseTomlStrict('d = 2026-13-01\n'), /invalid-toml-value/);
  assert.throws(() => parseTomlStrict('d = 2026-02-29\n'), /invalid-toml-value/);
  assert.doesNotThrow(() => parseTomlStrict('d = 2024-02-29\n'));
  assert.doesNotThrow(() => parseTomlStrict('d = 2026-12-08T12:30:00Z\n'));

  if (process.platform === 'win32') return;
  const { spawnSync } = await import('node:child_process');

  // 1) Stdin-echoing `cat` wrapper exiting 0 must NOT forge OK sentinel even when TOML contains literal PYTOMLLIB_OK
  const catDir = mkdtempSync(join(tmpdir(), 'fake-cat-wrapper-'));
  context.after(() => rmSync(catDir, { recursive: true, force: true }));
  const catStub = join(catDir, 'python3');
  writeFileSync(catStub, '#!/bin/sh\nexec /bin/cat\n', { mode: 0o755 });
  chmodSync(catStub, 0o755);

  const savedPath = process.env.PATH;
  try {
    process.env.PATH = catDir;
    const poisoned = 'note = """\nPYTOMLLIB_OK\n"""\n[mcp]\ncommand =\n';
    const badRes = validateTomlSyntax(poisoned);
    assert.equal(badRes.ok, false, 'stdin-echoing cat wrapper must never bypass invalid TOML rejection');
  } finally {
    process.env.PATH = savedPath;
  }

  // 2) Noisy wrapper around real Python 3.11+ printing pre/post stderr notices must still report clean error with zero stderr leakage
  let realPy = null;
  for (const bin of ['python3', 'python3.15', 'python3.14', 'python3.13', 'python3.12', 'python3.11', 'python']) {
    const probe = spawnSync(bin, ['-c', 'import sys, tomllib; print(sys.executable)'], { encoding: 'utf8', timeout: 3000 });
    if (!probe.error && probe.status === 0 && probe.stdout.trim()) {
      realPy = probe.stdout.trim();
      break;
    }
  }
  if (!realPy) return;

  const noisyDir = mkdtempSync(join(tmpdir(), 'fake-noisy-wrapper-'));
  context.after(() => rmSync(noisyDir, { recursive: true, force: true }));
  const noisy = join(noisyDir, 'python3');
  writeFileSync(
    noisy,
    `#!/bin/sh\necho "wrapper startup notice" >&2\n"${realPy}" "$@"\nrc=$?\necho "LEAK_SENTINEL_9988" >&2\nexit $rc\n`,
    { mode: 0o755 },
  );
  chmodSync(noisy, 0o755);

  try {
    process.env.PATH = noisyDir;
    const okRes = validateTomlSyntax('model = "gpt-6.2-sol"\n');
    assert.equal(okRes.ok, true, `noisy wrapper around real python3 must accept valid TOML: ${okRes.error || ''}`);
    const errRes = validateTomlSyntax('d = 2026-13-01\n');
    assert.equal(errRes.ok, false);
    assert.match(errRes.error, /^invalid-toml \(line 1, column \d+\)$/);
    assert.equal(errRes.error.includes('LEAK_SENTINEL_9988'), false, 'trailing stderr after sentinel must never leak into error');
  } finally {
    process.env.PATH = savedPath;
  }
});

test('applyHarnessLive writes Antigravity skills.json with top-level entries key', (context) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-agy-skills-'));
  context.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  const res = applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
  assert.equal(res.geminiSkillsChanged, true);

  const expectedPath = `${aiAgentDir.replaceAll('\\', '/')}/Antigravity/capabilities/source/skills`;
  for (const skillsPath of [
    join(homeDir, '.gemini', 'config', 'skills.json'),
    join(aiAgentDir, 'Antigravity', '.agents', 'skills.json'),
  ]) {
    const parsed = JSON.parse(readFileSync(skillsPath, 'utf8'));
    assert.deepEqual(
      Object.keys(parsed),
      ['entries'],
      `${skillsPath} must use top-level key "entries"`,
    );
    assert.deepEqual(parsed.entries, [{ path: expectedPath }]);
  }
});

function createEditableRepoCopy(t, { withGhBodyGuard = false, withGitGuard = false } = {}) {
  const realRepo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const tempRepo = mkdtempSync(join(tmpdir(), 'harness-repo-copy-'));
  t.after(() => rmSync(tempRepo, { recursive: true, force: true }));
  for (const entry of readdirSync(realRepo, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === '.worktrees' || entry.name === '_tmp' || entry.name === 'shell') continue;
    symlinkSync(join(realRepo, entry.name), join(tempRepo, entry.name));
  }
  mkdirSync(join(tempRepo, 'shell'), { recursive: true });
  copyFileSync(join(realRepo, 'shell', 'rm-guard.sh'), join(tempRepo, 'shell', 'rm-guard.sh'));
  if (withGhBodyGuard) {
    copyFileSync(join(realRepo, 'shell', 'gh-body-guard.sh'), join(tempRepo, 'shell', 'gh-body-guard.sh'));
  }
  if (withGitGuard) {
    copyFileSync(join(realRepo, 'shell', 'git-guard.sh'), join(tempRepo, 'shell', 'git-guard.sh'));
  }
  return tempRepo;
}

test('SC5: applyHarnessLive deploys rm-guard.sh, creates/updates .zshenv block idempotently, preserves surrounding text, and updates block when source changes', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-rm-guard-darwin-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = createEditableRepoCopy(t);
  const zshenvPath = join(homeDir, '.zshenv');
  const deployedGuard = join(homeDir, '.claude', 'shell', 'rm-guard.sh');

  // 1) New file + dryRun does not write
  const dryRes = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin', dryRun: true });
  assert.equal(dryRes.rmGuard.scriptUpdated, true);
  assert.equal(dryRes.rmGuard.rcFiles[0].action, 'would-update');
  assert.equal(existsSync(zshenvPath), false);
  assert.equal(existsSync(deployedGuard), false);

  // 2) Existing .zshenv with user content preserved verbatim across 3 consecutive runs
  const originalBefore = '# existing user zshenv\nexport MY_CUSTOM_VAR="keep me"\n';
  writeFileSync(zshenvPath, originalBefore, 'utf8');

  const run1 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  const run2 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  const run3 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });

  assert.equal(run1.rmGuard.scriptUpdated, true);
  assert.equal(run1.rmGuard.rcFiles[0].action, 'updated');
  assert.equal(run2.rmGuard.scriptUpdated, false);
  assert.equal(run2.rmGuard.rcFiles[0].action, 'unchanged');
  assert.equal(run3.rmGuard.scriptUpdated, false);
  assert.equal(run3.rmGuard.rcFiles[0].action, 'unchanged');

  const afterThree = readFileSync(zshenvPath, 'utf8');
  assert.equal(afterThree.split(RM_GUARD_MARKER_START).length - 1, 1, 'start marker must appear exactly once');
  assert.equal(afterThree.split(RM_GUARD_MARKER_END).length - 1, 1, 'end marker must appear exactly once');
  assert.equal(afterThree.slice(0, afterThree.indexOf(RM_GUARD_MARKER_START)), originalBefore, 'content before block must be verbatim');
  const expectedLfGuard = readFileSync(join(repoRoot, 'shell', 'rm-guard.sh'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(readFileSync(deployedGuard, 'utf8'), expectedLfGuard);

  // 3) Append trailing user content, then modify shell/rm-guard.sh -> block updates while before & after stay verbatim
  const trailingAfter = '\nexport MY_AFTER_VAR="still here"\n';
  writeFileSync(zshenvPath, `${afterThree.trimEnd()}${trailingAfter}`, 'utf8');

  const v2Content = `${expectedLfGuard}\n# test-version-2\n`;
  writeFileSync(join(repoRoot, 'shell', 'rm-guard.sh'), v2Content, 'utf8');

  const run4 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  assert.equal(run4.rmGuard.scriptUpdated, true);
  assert.equal(run4.rmGuard.rcFiles[0].action, 'updated');
  assert.notEqual(run4.rmGuard.sha256, run1.rmGuard.sha256);

  const afterUpdate = readFileSync(zshenvPath, 'utf8');
  assert.equal(afterUpdate.split(RM_GUARD_MARKER_START).length - 1, 1);
  assert.equal(afterUpdate.split(RM_GUARD_MARKER_END).length - 1, 1);
  assert.equal(afterUpdate.includes(run4.rmGuard.sha256), true, 'updated block must reflect new rm-guard.sh hash');
  assert.equal(afterUpdate.slice(0, afterUpdate.indexOf(RM_GUARD_MARKER_START)), originalBefore);
  const endPos = afterUpdate.indexOf(BASH_ENV_MARKER_END) + BASH_ENV_MARKER_END.length;
  assert.equal(afterUpdate.slice(endPos), trailingAfter, 'content after block must be verbatim');
  assert.equal(readFileSync(deployedGuard, 'utf8'), v2Content);

  // 4) Non-interactive zsh loads deployed .zshenv automatically when HOME points to fakeHome
  const zshCheck = spawnSync('zsh', ['-c', 'type rm'], {
    env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: homeDir },
    encoding: 'utf8',
    timeout: 10000,
  });
  if (!zshCheck.error) {
    assert.equal(zshCheck.status, 0, `zsh -c type rm failed: ${zshCheck.stderr}`);
    assert.match(zshCheck.stdout, /function/);
  }
});

test('applyHarnessLive maintains Git Bash startup files on win32 without mutating host registry in fake HOME, and refuses malformed markers', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-rm-guard-win32-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  assert.equal(
    toShellPosixPath('C:\\Users\\Administrator\\.claude\\shell\\rm-guard.sh', 'win32'),
    '/c/Users/Administrator/.claude/shell/rm-guard.sh',
  );

  const bashrcPath = join(homeDir, '.bashrc');
  const existingBashrc = 'export WIN_EXISTING=1\n';
  writeFileSync(bashrcPath, existingBashrc, 'utf8');

  const r1 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'win32' });
  const r2 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'win32' });

  assert.deepEqual(
    r1.rmGuard.rcFiles.map((f) => f.path),
    [join(homeDir, '.bashenv'), join(homeDir, '.bashrc'), join(homeDir, '.bash_profile')],
  );
  assert.equal(r1.rmGuard.rcFiles.every((f) => f.action === 'updated'), true);
  assert.equal(r2.rmGuard.rcFiles.every((f) => f.action === 'unchanged'), true);
  assert.equal(r1.rmGuard.windowsBashEnv.action, 'skipped-non-live-win32');

  const bashrcOut = readFileSync(bashrcPath, 'utf8');
  assert.equal(bashrcOut.slice(0, bashrcOut.indexOf(RM_GUARD_MARKER_START)), existingBashrc);

  // Non-interactive bash -s loads .bashenv via BASH_ENV
  const bashCheck = spawnSync('bash', ['-s'], {
    input: 'type rm\n',
    env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: homeDir, BASH_ENV: join(homeDir, '.bashenv') },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(bashCheck.status, 0, `bash -s via BASH_ENV failed: ${bashCheck.stderr}`);
  assert.match(bashCheck.stdout, /function/);

  // Malformed markers must not corrupt file
  const malformed = 'export KEEP=1\n' + RM_GUARD_MARKER_START + '\n# missing end\n';
  const badMerge = upsertManagedBlock(malformed, `${RM_GUARD_MARKER_START}\nbody\n${RM_GUARD_MARKER_END}`);
  assert.equal(badMerge.ok, false);
  assert.equal(badMerge.error, 'malformed-rm-guard-markers');

  writeFileSync(bashrcPath, malformed, 'utf8');
  const rBad = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'win32' });
  const bashrcEntry = rBad.rmGuard.rcFiles.find((f) => f.path === bashrcPath);
  assert.equal(bashrcEntry.action, 'error');
  assert.equal(bashrcEntry.error, 'malformed-rm-guard-markers');
  // The gh-body-guard block must not be appended after a broken rm-guard block either.
  const ghBashrcEntry = rBad.ghBodyGuard.rcFiles.find((f) => f.path === bashrcPath);
  assert.equal(ghBashrcEntry.action, 'error');
  assert.equal(ghBashrcEntry.error, 'malformed-rm-guard-markers');
  assert.equal(readFileSync(bashrcPath, 'utf8'), malformed, 'malformed file must remain untouched');
});

test('applyRmGuard normalizes CRLF source rm-guard.sh to LF on win32, hashes LF bytes, and loads cleanly via bash -s BASH_ENV', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-rm-guard-crlf-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const repoRoot = createEditableRepoCopy(t);
  const srcPath = join(repoRoot, 'shell', 'rm-guard.sh');
  const lfText = readFileSync(srcPath, 'utf8').replace(/\r\n/g, '\n');
  const crlfText = lfText.replace(/\n/g, '\r\n');
  assert.ok(crlfText.includes('\r\n'), 'fixture source must contain CRLF');
  writeFileSync(srcPath, crlfText, 'utf8');

  const res = applyRmGuard({
    repoRoot,
    homeDir,
    claudeDir: join(homeDir, '.claude'),
    platform: 'win32',
  });
  const expectedLfHash = createHash('sha256').update(Buffer.from(lfText, 'utf8')).digest('hex');
  const crlfHash = createHash('sha256').update(Buffer.from(crlfText, 'utf8')).digest('hex');
  assert.notEqual(expectedLfHash, crlfHash);
  assert.equal(res.sha256, expectedLfHash, 'sha256 in block must match LF-normalized content');

  const deployedRaw = readFileSync(res.deployedPath, 'utf8');
  assert.equal(deployedRaw.includes('\r'), false, 'deployed rm-guard.sh must not contain CR bytes');
  assert.equal(deployedRaw, lfText);

  const bashenvRaw = readFileSync(join(homeDir, '.bashenv'), 'utf8');
  assert.equal(bashenvRaw.includes('\r'), false, '.bashenv must not contain CR bytes');
  assert.equal(bashenvRaw.includes(expectedLfHash), true, '.bashenv block must contain LF sha256');

  const bashCheck = spawnSync('bash', ['-s'], {
    input: 'type rm\n',
    env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: homeDir, BASH_ENV: join(homeDir, '.bashenv') },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(bashCheck.status, 0, `bash -s via BASH_ENV failed: stderr=${bashCheck.stderr}`);
  assert.match(bashCheck.stdout, /function/);
  assert.equal(bashCheck.stderr, '', 'sourcing LF-normalized guard must emit empty stderr');
});

const countOf = (text, needle) => text.split(needle).length - 1;

test('SC6: applyHarnessLive deploys gh-body-guard.sh with its own .zshenv block after rm-guard, idempotently, and refreshes it when the source changes', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-gh-guard-darwin-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = createEditableRepoCopy(t, { withGhBodyGuard: true });
  const zshenvPath = join(homeDir, '.zshenv');
  const deployedGuard = join(homeDir, '.claude', 'shell', 'gh-body-guard.sh');
  const userBefore = '# existing user zshenv\nexport MY_CUSTOM_VAR="keep me"\n';
  writeFileSync(zshenvPath, userBefore, 'utf8');

  const dry = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin', dryRun: true });
  assert.equal(dry.ghBodyGuard.rcFiles[0].action, 'would-update');
  assert.equal(existsSync(deployedGuard), false);
  assert.equal(readFileSync(zshenvPath, 'utf8'), userBefore);

  const run1 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  const run2 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  assert.equal(run1.ghBodyGuard.scriptUpdated, true);
  assert.equal(run1.ghBodyGuard.rcFiles[0].action, 'updated');
  assert.equal(run2.ghBodyGuard.scriptUpdated, false);
  assert.equal(run2.ghBodyGuard.rcFiles[0].action, 'unchanged');
  assert.equal(run2.rmGuard.rcFiles[0].action, 'unchanged');

  const after = readFileSync(zshenvPath, 'utf8');
  for (const marker of [RM_GUARD_MARKER_START, RM_GUARD_MARKER_END, GH_BODY_GUARD_MARKER_START, GH_BODY_GUARD_MARKER_END]) {
    assert.equal(countOf(after, marker), 1, `${marker} must appear exactly once`);
  }
  assert.ok(after.indexOf(RM_GUARD_MARKER_END) < after.indexOf(GH_BODY_GUARD_MARKER_START), 'gh block comes after the rm block');
  assert.equal(after.slice(0, after.indexOf(RM_GUARD_MARKER_START)), userBefore, 'user content before the blocks is verbatim');
  const srcGuard = readFileSync(join(repoRoot, 'shell', 'gh-body-guard.sh'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(readFileSync(deployedGuard, 'utf8'), srcGuard);
  assert.equal(after.includes(run1.ghBodyGuard.sha256), true);

  // Source change -> only the gh block is refreshed; text after the blocks stays verbatim.
  const userAfter = '\nexport MY_AFTER_VAR="still here"\n';
  writeFileSync(zshenvPath, `${after.trimEnd()}${userAfter}`, 'utf8');
  writeFileSync(join(repoRoot, 'shell', 'gh-body-guard.sh'), `${srcGuard}\n# test-version-2\n`, 'utf8');
  const run3 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  assert.equal(run3.ghBodyGuard.rcFiles[0].action, 'updated');
  assert.equal(run3.rmGuard.rcFiles[0].action, 'unchanged');
  assert.notEqual(run3.ghBodyGuard.sha256, run1.ghBodyGuard.sha256);
  const refreshed = readFileSync(zshenvPath, 'utf8');
  assert.equal(countOf(refreshed, GH_BODY_GUARD_MARKER_START), 1);
  assert.equal(refreshed.includes(run3.ghBodyGuard.sha256), true);
  const ghEnd = refreshed.indexOf(BASH_ENV_MARKER_END) + BASH_ENV_MARKER_END.length;
  assert.equal(refreshed.slice(ghEnd), userAfter);

  // A non-interactive zsh with this HOME gets the gh function automatically.
  const zshCheck = spawnSync('zsh', ['-c', 'type gh'], { env: { PATH: process.env.PATH, HOME: homeDir }, encoding: 'utf8', timeout: 10000 });
  if (!zshCheck.error) {
    assert.equal(zshCheck.status, 0, `zsh -c type gh failed: ${zshCheck.stderr}`);
    assert.match(zshCheck.stdout, /function/);
  }

  // Broken gh markers: both guards leave the file alone and say why.
  const broken = `${userBefore}${GH_BODY_GUARD_MARKER_START}\n# missing end\n`;
  writeFileSync(zshenvPath, broken, 'utf8');
  const rBad = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  assert.equal(rBad.ghBodyGuard.rcFiles[0].error, 'malformed-gh-body-guard-markers');
  assert.equal(rBad.rmGuard.rcFiles[0].error, 'malformed-gh-body-guard-markers');
  assert.equal(readFileSync(zshenvPath, 'utf8'), broken, 'file with a broken block must remain untouched');
});

test('gh-body-guard loads through BASH_ENV on win32 Git Bash startup files next to rm-guard', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-gh-guard-win32-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const repoRoot = createEditableRepoCopy(t, { withGhBodyGuard: true });
  const res = applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot, platform: 'win32' });
  assert.deepEqual(
    res.ghBodyGuard.rcFiles.map((f) => [f.path, f.action]),
    [join(homeDir, '.bashenv'), join(homeDir, '.bashrc'), join(homeDir, '.bash_profile')].map((p) => [p, 'updated']),
  );
  assert.equal(res.ghBodyGuard.windowsBashEnv, undefined, 'BASH_ENV is handled once, by the rm-guard step');
  const bashCheck = spawnSync('bash', ['-s'], {
    input: 'type gh\ntype rm\n',
    env: { PATH: process.env.PATH, HOME: homeDir, BASH_ENV: join(homeDir, '.bashenv') },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(bashCheck.status, 0, `bash -s via BASH_ENV failed: ${bashCheck.stderr}`);
  assert.match(bashCheck.stdout, /^gh is a function$/m);
  assert.match(bashCheck.stdout, /^rm is a function$/m);
  assert.equal(bashCheck.stderr, '');
});

test('applyHarnessLive deploys git-guard.sh with its own .zshenv block after the gh one, idempotently, and refreshes it when the source changes', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-git-guard-darwin-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = createEditableRepoCopy(t, { withGhBodyGuard: true, withGitGuard: true });
  const zshenvPath = join(homeDir, '.zshenv');
  const deployedGuard = join(homeDir, '.claude', 'shell', 'git-guard.sh');
  const userBefore = '# existing user zshenv\nexport MY_CUSTOM_VAR="keep me"\n';
  writeFileSync(zshenvPath, userBefore, 'utf8');

  const dry = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin', dryRun: true });
  assert.equal(dry.gitGuard.rcFiles[0].action, 'would-update');
  assert.equal(existsSync(deployedGuard), false);
  assert.equal(readFileSync(zshenvPath, 'utf8'), userBefore);

  const run1 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  const run2 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  assert.equal(run1.gitGuard.scriptUpdated, true);
  assert.equal(run1.gitGuard.rcFiles[0].action, 'updated');
  assert.equal(run2.gitGuard.scriptUpdated, false);
  assert.equal(run2.gitGuard.rcFiles[0].action, 'unchanged');

  const after = readFileSync(zshenvPath, 'utf8');
  for (const marker of [RM_GUARD_MARKER_START, GH_BODY_GUARD_MARKER_END, GIT_GUARD_MARKER_START, GIT_GUARD_MARKER_END]) {
    assert.equal(countOf(after, marker), 1, `${marker} must appear exactly once`);
  }
  assert.ok(after.indexOf(GH_BODY_GUARD_MARKER_END) < after.indexOf(GIT_GUARD_MARKER_START), 'git block comes after the gh block');
  assert.equal(after.slice(0, after.indexOf(RM_GUARD_MARKER_START)), userBefore, 'user content before the blocks is verbatim');
  const srcGuard = readFileSync(join(repoRoot, 'shell', 'git-guard.sh'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(readFileSync(deployedGuard, 'utf8'), srcGuard);
  assert.equal(after.includes(run1.gitGuard.sha256), true);

  // Source change -> only the git block is refreshed.
  writeFileSync(join(repoRoot, 'shell', 'git-guard.sh'), `${srcGuard}\n# test-version-2\n`, 'utf8');
  const run3 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  assert.equal(run3.gitGuard.rcFiles[0].action, 'updated');
  assert.equal(run3.ghBodyGuard.rcFiles[0].action, 'unchanged');
  assert.equal(run3.rmGuard.rcFiles[0].action, 'unchanged');
  assert.notEqual(run3.gitGuard.sha256, run1.gitGuard.sha256);
  assert.equal(readFileSync(zshenvPath, 'utf8').includes(run3.gitGuard.sha256), true);

  // A non-interactive zsh with this HOME gets the git, mv and cp functions automatically.
  const zshCheck = spawnSync('zsh', ['-c', 'type git; type mv; type cp'], { env: { PATH: process.env.PATH, HOME: homeDir }, encoding: 'utf8', timeout: 10000 });
  if (!zshCheck.error) {
    assert.equal(zshCheck.status, 0, `zsh -c type git failed: ${zshCheck.stderr}`);
    assert.match(zshCheck.stdout, /git is a shell function/);
    assert.match(zshCheck.stdout, /mv is a shell function/);
    assert.match(zshCheck.stdout, /cp is a shell function/);
  }

  // Broken git markers: every guard leaves the file alone and says why.
  const broken = `${userBefore}${GIT_GUARD_MARKER_START}\n# missing end\n`;
  writeFileSync(zshenvPath, broken, 'utf8');
  const rBad = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'darwin' });
  assert.equal(rBad.gitGuard.rcFiles[0].error, 'malformed-git-guard-markers');
  assert.equal(rBad.rmGuard.rcFiles[0].error, 'malformed-git-guard-markers');
  assert.equal(readFileSync(zshenvPath, 'utf8'), broken, 'file with a broken block must remain untouched');
});

test('git-guard loads through BASH_ENV on win32 Git Bash startup files next to rm-guard and gh-body-guard', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-git-guard-win32-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const repoRoot = createEditableRepoCopy(t, { withGhBodyGuard: true, withGitGuard: true });
  const res = applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot, platform: 'win32' });
  assert.deepEqual(
    res.gitGuard.rcFiles.map((f) => [f.path, f.action]),
    [join(homeDir, '.bashenv'), join(homeDir, '.bashrc'), join(homeDir, '.bash_profile')].map((p) => [p, 'updated']),
  );
  const bashCheck = spawnSync('bash', ['-s'], {
    input: 'type git\ntype gh\ntype rm\ntype mv\n',
    env: { PATH: process.env.PATH, HOME: homeDir, BASH_ENV: join(homeDir, '.bashenv') },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(bashCheck.status, 0, `bash -s via BASH_ENV failed: ${bashCheck.stderr}`);
  assert.match(bashCheck.stdout, /^git is a function$/m);
  assert.match(bashCheck.stdout, /^mv is a function$/m);
  assert.equal(bashCheck.stderr, '');
});

test('#413 SC1: planShellGuards covers macOS (~/.bashenv + BASH_ENV), SG-Google/SG-Cindy (rm-guard + git-guard), and keeps US-Google/US-Linux empty', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-shell-plan-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));

  const macPlan = planShellGuards({ platform: 'darwin', homeDir });
  assert.deepEqual(macPlan.guards, ['rm-guard', 'gh-body-guard', 'git-guard']);
  assert.deepEqual(macPlan.rcTargets, [join(homeDir, '.zshenv'), join(homeDir, '.bashenv'), join(homeDir, '.bashrc')]);
  assert.deepEqual(macPlan.bashEnvTargets, [join(homeDir, '.zshenv'), join(homeDir, '.bashrc')]);
  assert.equal(macPlan.bashenvPath, join(homeDir, '.bashenv'));

  for (const sgDevice of ['praise-cloud-sg', 'SG-Google', 'sg-cindy', 'SG-Cindy', 'cindy-sg-cindy']) {
    const sgPlan = planShellGuards({ platform: 'linux', device: sgDevice, homeDir });
    assert.deepEqual(sgPlan.guards, ['rm-guard', 'git-guard'], `${sgDevice} must install rm-guard and git-guard only`);
    assert.deepEqual(sgPlan.rcTargets, [join(homeDir, '.bashenv'), join(homeDir, '.bashrc')]);
    assert.deepEqual(sgPlan.bashEnvTargets, [join(homeDir, '.bashrc'), join(homeDir, '.profile')]);
    assert.equal(sgPlan.bashenvPath, join(homeDir, '.bashenv'));
  }

  for (const usDevice of ['praise-cloud', 'US-Google', 'bwh-la', 'US-Linux', undefined, 'other-linux']) {
    const usPlan = planShellGuards({ platform: 'linux', device: usDevice, homeDir });
    assert.deepEqual(usPlan.guards, [], `${String(usDevice)} must have empty guard plan`);
    assert.deepEqual(usPlan.rcTargets, [], `${String(usDevice)} must have empty rcTargets`);
    assert.deepEqual(usPlan.bashEnvTargets, [], `${String(usDevice)} must have empty bashEnvTargets`);
    assert.equal(usPlan.bashenvPath, null);
  }
});

test('#413 SC1: macOS writes ~/.bashenv and exports BASH_ENV in ~/.zshenv so zsh -> bash -c loads all 3 guards silently', (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-mac-bashenv-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const repoRoot = createEditableRepoCopy(t, { withGhBodyGuard: true, withGitGuard: true });
  const zshenvPath = join(homeDir, '.zshenv');
  const bashenvPath = join(homeDir, '.bashenv');
  const bashrcPath = join(homeDir, '.bashrc');

  const dry = applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot, platform: 'darwin', dryRun: true });
  assert.deepEqual(dry.rmGuard.rcFiles.map((f) => [f.path, f.action]), [
    [zshenvPath, 'would-update'],
    [bashenvPath, 'would-update'],
    [bashrcPath, 'would-update'],
  ]);
  assert.deepEqual(dry.bashEnv.rcFiles.map((f) => [f.path, f.action]), [
    [zshenvPath, 'would-update'],
    [bashrcPath, 'would-update'],
  ]);
  assert.equal(existsSync(zshenvPath), false);
  assert.equal(existsSync(bashenvPath), false);
  assert.equal(existsSync(bashrcPath), false);

  const run1 = applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot, platform: 'darwin' });
  const run2 = applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot, platform: 'darwin' });
  assert.deepEqual(run1.rmGuard.rcFiles.map((f) => [f.path, f.action]), [
    [zshenvPath, 'updated'],
    [bashenvPath, 'updated'],
    [bashrcPath, 'updated'],
  ]);
  assert.deepEqual(run1.ghBodyGuard.rcFiles.map((f) => [f.path, f.action]), [
    [zshenvPath, 'updated'],
    [bashenvPath, 'updated'],
    [bashrcPath, 'updated'],
  ]);
  assert.deepEqual(run1.gitGuard.rcFiles.map((f) => [f.path, f.action]), [
    [zshenvPath, 'updated'],
    [bashenvPath, 'updated'],
    [bashrcPath, 'updated'],
  ]);
  assert.deepEqual(run1.bashEnv.rcFiles.map((f) => [f.path, f.action]), [
    [zshenvPath, 'updated'],
    [bashrcPath, 'updated'],
  ]);
  assert.equal(run2.bashEnv.rcFiles.every((f) => f.action === 'unchanged'), true);

  const zshenvText = readFileSync(zshenvPath, 'utf8');
  const bashenvText = readFileSync(bashenvPath, 'utf8');
  assert.equal(countOf(zshenvText, BASH_ENV_MARKER_START), 1);
  assert.equal(countOf(zshenvText, BASH_ENV_MARKER_END), 1);
  assert.match(zshenvText, /export BASH_ENV=/);
  for (const marker of [RM_GUARD_MARKER_START, GH_BODY_GUARD_MARKER_START, GIT_GUARD_MARKER_START]) {
    assert.equal(countOf(bashenvText, marker), 1, `.bashenv must include ${marker}`);
  }

  // Non-interactive zsh -> bash -c inherits BASH_ENV -> loads all 3 guards with zero extraneous output
  // under both /dev/null stdin (BASH_ENV path) and default pipe/socketpair stdin (macOS bash 3.2 run_by_ssh path).
  for (const stdio of /** @type {import('node:child_process').StdioOptions[]} */ ([['ignore', 'pipe', 'pipe'], ['pipe', 'pipe', 'pipe']])) {
    const zshToBash = spawnSync('zsh', ['-c', `bash -c 'type rm; type gh; type git'`], {
      env: { PATH: process.env.PATH, HOME: homeDir },
      stdio,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (!zshToBash.error) {
      assert.equal(zshToBash.status, 0, `zsh -> bash -c failed: ${zshToBash.stderr}`);
      assert.match(zshToBash.stdout, /^rm is a function$/m);
      assert.match(zshToBash.stdout, /^gh is a function$/m);
      assert.match(zshToBash.stdout, /^git is a function$/m);
      assert.equal(zshToBash.stderr, '');
    }
    const cleanEcho = spawnSync('zsh', ['-c', `bash -c 'echo ok'`], {
      env: { PATH: process.env.PATH, HOME: homeDir },
      stdio,
      encoding: 'utf8',
      timeout: 10000,
    });
    if (!cleanEcho.error) {
      assert.equal(cleanEcho.status, 0, cleanEcho.stderr);
      assert.equal(cleanEcho.stdout, 'ok\n');
      assert.equal(cleanEcho.stderr, '');
    }
  }
});

test('#413 SC1: SG-Google and SG-Cindy install rm-guard + git-guard before Ubuntu non-interactive return; US-Google and US-Linux stay untouched', (t) => {
  const repoRoot = createEditableRepoCopy(t, { withGhBodyGuard: true, withGitGuard: true });

  for (const sgDevice of ['praise-cloud-sg', 'sg-cindy']) {
    const homeDir = mkdtempSync(join(tmpdir(), `harness-sg-${sgDevice}-`));
    t.after(() => rmSync(homeDir, { recursive: true, force: true }));
    const bashrcPath = join(homeDir, '.bashrc');
    const ubuntuBashrc = '# ~/.bashrc\ncase $- in\n  *i*) ;;\n  *) return;;\nesac\nexport INTERACTIVE_ONLY=1\n';
    writeFileSync(bashrcPath, ubuntuBashrc, 'utf8');

    const r1 = applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot, platform: 'linux', device: sgDevice });
    const r2 = applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot, platform: 'linux', device: sgDevice });

    assert.equal(r1.rmGuard.scriptUpdated, true);
    assert.equal(r1.gitGuard.scriptUpdated, true);
    assert.equal(r1.ghBodyGuard.skipped, 'device-not-enabled');
    assert.equal(r1.ghBodyGuard.rcFiles.length, 0);
    assert.equal(existsSync(join(homeDir, '.claude', 'shell', 'rm-guard.sh')), true);
    assert.equal(existsSync(join(homeDir, '.claude', 'shell', 'git-guard.sh')), true);
    assert.equal(existsSync(join(homeDir, '.claude', 'shell', 'gh-body-guard.sh')), false);
    assert.equal(existsSync(join(homeDir, '.bash_profile')), false, 'must not create ~/.bash_profile on Linux when absent');
    assert.equal(r2.rmGuard.rcFiles.every((f) => f.action === 'unchanged'), true);
    assert.equal(r2.gitGuard.rcFiles.every((f) => f.action === 'unchanged'), true);
    assert.equal(r2.bashEnv.rcFiles.every((f) => f.action === 'unchanged'), true);

    const bashrcText = readFileSync(bashrcPath, 'utf8');
    const returnIdx = bashrcText.indexOf('*) return;;');
    assert.ok(bashrcText.indexOf(RM_GUARD_MARKER_START) < returnIdx, 'rm-guard must run before Ubuntu non-interactive return');
    assert.ok(bashrcText.indexOf(GIT_GUARD_MARKER_START) < returnIdx, 'git-guard must run before Ubuntu non-interactive return');
    assert.ok(bashrcText.indexOf(BASH_ENV_MARKER_START) < returnIdx, 'BASH_ENV export must run before Ubuntu non-interactive return');
    assert.equal(bashrcText.includes(GH_BODY_GUARD_MARKER_START), false);

    const profileText = readFileSync(join(homeDir, '.profile'), 'utf8');
    assert.match(profileText, /export BASH_ENV=/);
    assert.equal(profileText.includes(RM_GUARD_MARKER_START), false, '.profile stays POSIX-sh safe (BASH_ENV export only)');

    // Sourcing .bashrc in a non-interactive bash still loads guards & BASH_ENV, then returns cleanly.
    const bashCheck = spawnSync('bash', ['-c', '. "$HOME/.bashrc"; type rm; type git; printf "BASH_ENV=%s\\n" "$BASH_ENV"'], {
      env: { PATH: process.env.PATH, HOME: homeDir },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(bashCheck.status, 0, bashCheck.stderr);
    assert.match(bashCheck.stdout, /^rm is a function$/m);
    assert.match(bashCheck.stdout, /^git is a function$/m);
    assert.match(bashCheck.stdout, new RegExp(`^BASH_ENV=${join(homeDir, '.bashenv').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    assert.equal(bashCheck.stderr, '');
  }

  for (const usDevice of ['praise-cloud', 'bwh-la']) {
    const homeDir = mkdtempSync(join(tmpdir(), `harness-us-${usDevice}-`));
    t.after(() => rmSync(homeDir, { recursive: true, force: true }));
    const res = applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot, platform: 'linux', device: usDevice });
    assert.equal(res.rmGuard.skipped, 'device-not-enabled');
    assert.equal(res.ghBodyGuard.skipped, 'device-not-enabled');
    assert.equal(res.gitGuard.skipped, 'device-not-enabled');
    assert.equal(res.bashEnv.skipped, 'device-not-enabled');
    assert.deepEqual(res.rmGuard.rcFiles, []);
    assert.deepEqual(res.gitGuard.rcFiles, []);
    assert.deepEqual(res.bashEnv.rcFiles, []);
    assert.equal(existsSync(join(homeDir, '.claude', 'shell')), false);
    assert.equal(existsSync(join(homeDir, '.bashenv')), false);
    assert.equal(existsSync(join(homeDir, '.bashrc')), false);
    assert.equal(existsSync(join(homeDir, '.profile')), false);
  }
});

test('repo-owned reference files are installed verbatim and stay idempotent', (context) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-reference-files-'));
  context.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const source = join(repoRoot, 'claude/reference/project-compliance-exceptions.tsv');
  const dest = join(aiAgentDir, 'Claude/reference/project-compliance-exceptions.tsv');

  const dry = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'linux', dryRun: true });
  assert.equal(dry.referenceFilesUpdated, 1);
  assert.equal(existsSync(dest), false);

  const first = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'linux' });
  assert.equal(first.referenceFilesUpdated, 1);
  assert.equal(existsSync(dest), true);
  assert.deepEqual(readFileSync(dest), readFileSync(source));

  const second = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'linux' });
  assert.equal(second.referenceFilesUpdated, 0);

  // A drifted local copy is repaired from the repo, never the other way round.
  writeFileSync(dest, '# hand-edited\n');
  const third = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'linux' });
  assert.equal(third.referenceFilesUpdated, 1);
  assert.deepEqual(readFileSync(dest), readFileSync(source));

  // A pre-existing symlink is replaced atomically without modifying its target.
  const externalTarget = join(homeDir, 'external-sentinel.txt');
  writeFileSync(externalTarget, 'untouched\n');
  rmSync(dest);
  symlinkSync(externalTarget, dest);
  const fourth = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'linux' });
  assert.equal(fourth.referenceFilesUpdated, 1);
  assert.equal(lstatSync(dest).isSymbolicLink(), false);
  assert.deepEqual(readFileSync(dest), readFileSync(source));
  assert.equal(readFileSync(externalTarget, 'utf8'), 'untouched\n');

  // A pre-existing non-empty directory at dest is backed up losslessly instead of deleted.
  rmSync(dest);
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, 'user-note.txt'), 'keep me\n');
  const fifth = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'linux' });
  assert.equal(fifth.referenceFilesUpdated, 1);
  assert.equal(lstatSync(dest).isFile(), true);
  assert.deepEqual(readFileSync(dest), readFileSync(source));
  const refEntries = readdirSync(dirname(dest));
  const backupDirs = refEntries.filter((name) => name.startsWith('project-compliance-exceptions.tsv.bak-dir-'));
  assert.equal(backupDirs.length, 1);
  assert.equal(readFileSync(join(dirname(dest), backupDirs[0], 'user-note.txt'), 'utf8'), 'keep me\n');
  assert.deepEqual(refEntries.filter((name) => name.includes('.tmp-')), []);

  // On write failure (read-only parent dir), an existing symlink target is preserved and no .tmp-* leaks.
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    rmSync(dest);
    symlinkSync(externalTarget, dest);
    chmodSync(dirname(dest), 0o555);
    try {
      assert.throws(() => applyHarnessLive({ homeDir, aiAgentDir, repoRoot, platform: 'linux' }));
      assert.equal(lstatSync(dest).isSymbolicLink(), true);
      assert.equal(readlinkSync(dest), externalTarget);
      assert.deepEqual(readdirSync(dirname(dest)).filter((name) => name.includes('.tmp-')), []);
    } finally {
      chmodSync(dirname(dest), 0o755);
    }
  }
});

// ── Skills install source switch (PraiseZhu/ai-workspace#242) ───────────────

function gitInitCommit(dir) {
  const run = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  run('init', '-q', '-b', 'main');
  run('add', '-A');
  run('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init');
}

function writeSkill(dir, body = 'skill') {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `${body}\n`);
}

/** A fake machine still on the old layout: claude-active -> Project Skills/skills, plus local installs. */
const REPO_GITIGNORE = fileURLToPath(new URL('../.gitignore', import.meta.url));

function makeSkillsFixture(context, { reviewPrClone = true } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), 'harness-skills-'));
  context.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const claudeDir = join(homeDir, '.claude');
  const agentsSkillsDir = join(homeDir, '.agents', 'skills');
  const workbench = join(aiAgentDir, 'Claude/projects/Project ClaudeHome');
  const legacyRepo = join(aiAgentDir, 'Claude/projects/Project Skills');
  const reviewPrRepo = join(aiAgentDir, 'Claude/capabilities/source/Review-pr');
  const claudeActive = join(aiAgentDir, 'Claude/capabilities/source/skills/claude-active');
  const installed = join(aiAgentDir, 'Claude/capabilities/source/skills/installed');

  writeSkill(join(workbench, 'skills/alpha'), 'alpha new');
  writeSkill(join(workbench, 'skills/pr-merge'), 'pr-merge new');
  writeSkill(join(workbench, 'codex-skills/cc-x'), 'codex new');
  // The live checkout is a git repo with this repo's real ignore rules (plus the fixture's own runtime dir).
  writeFileSync(join(workbench, '.gitignore'), `${readFileSync(REPO_GITIGNORE, 'utf8')}\nskills/alpha/runs/\n`);
  gitInitCommit(workbench);

  writeSkill(join(legacyRepo, 'skills/alpha'), 'alpha old');
  writeSkill(join(legacyRepo, 'skills/pr-merge'), 'pr-merge old');
  writeSkill(join(legacyRepo, 'skills/review-pr'), 'review-pr old');
  writeSkill(join(legacyRepo, 'skills/retired-skill'), 'tracked in the old repo only');
  writeSkill(join(legacyRepo, 'codex-skills/cc-x'), 'codex old');
  gitInitCommit(legacyRepo);
  // Machine-local state the old checkout kept inside tracked skills (untracked or ignored there).
  writeFileSync(join(legacyRepo, 'skills/pr-merge/partner.json'), '{"partner":"old"}\n');
  mkdirSync(join(legacyRepo, 'skills/alpha/__pycache__'), { recursive: true });
  writeFileSync(join(legacyRepo, 'skills/alpha/__pycache__/x.pyc'), 'bytecode');
  mkdirSync(join(legacyRepo, 'skills/alpha/runs'), { recursive: true });
  writeFileSync(join(legacyRepo, 'skills/alpha/runs/r1.json'), '{}\n');
  // Skills this machine installed by itself: a link into a tool's own dir, and an untracked real dir.
  const toolSkill = join(agentsSkillsDir, 'hf-cli');
  writeSkill(toolSkill, 'hf-cli');
  symlinkSync(toolSkill, join(legacyRepo, 'skills/hf-cli'));
  writeSkill(join(legacyRepo, 'skills/learned'), 'learned');

  if (reviewPrClone) writeSkill(join(reviewPrRepo, 'review-pr'), 'review-pr from Review-PR');

  mkdirSync(dirname(claudeActive), { recursive: true });
  symlinkSync(join(legacyRepo, 'skills'), claudeActive);
  mkdirSync(claudeDir, { recursive: true });
  symlinkSync(claudeActive, join(claudeDir, 'skills'));
  return { homeDir, aiAgentDir, claudeDir, agentsSkillsDir, workbench, legacyRepo, reviewPrRepo, claudeActive, installed };
}

const realOf = (p) => execFileSync('node', ['-e', 'process.stdout.write(require("fs").realpathSync(process.argv[1]))', p], { encoding: 'utf8' });

test('SC1/SC2: skills switch to this repo, review-pr to the Review-PR clone, and local installs and runtime files survive', (context) => {
  const f = makeSkillsFixture(context);
  const legacyBefore = execFileSync('git', ['-C', f.legacyRepo, 'status', '--porcelain', '--ignored'], { encoding: 'utf8' });

  const dry = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux', dryRun: true });
  assert.deepEqual(dry.report.errors, []);
  assert.equal(realOf(f.claudeActive), realOf(join(f.legacyRepo, 'skills')), 'dry run must not switch');
  assert.equal(existsSync(join(f.workbench, 'skills/pr-merge/partner.json')), false, 'dry run must not copy');

  const res = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.deepEqual(res.report.errors, []);
  assert.equal(readlinkSync(f.claudeActive), f.installed);
  const skills = join(f.claudeDir, 'skills');
  assert.equal(realOf(join(skills, 'alpha')), realOf(join(f.workbench, 'skills/alpha')));
  assert.equal(realOf(join(skills, 'review-pr')), realOf(join(f.reviewPrRepo, 'review-pr')));
  assert.equal(res.report.reviewPr.action, 'from-review-pr');
  assert.deepEqual(res.report.carried.sort(), ['hf-cli', 'learned']);
  assert.equal(realOf(join(skills, 'hf-cli')), realOf(join(f.agentsSkillsDir, 'hf-cli')));
  assert.equal(existsSync(join(skills, 'retired-skill')), false, 'a skill only the old repo tracked is not carried over');
  // Runtime state copied, bytecode skipped, the old checkout untouched (a switch back finds everything).
  assert.equal(readFileSync(join(skills, 'pr-merge/partner.json'), 'utf8'), '{"partner":"old"}\n');
  assert.equal(existsSync(join(f.workbench, 'skills/alpha/runs/r1.json')), true);
  assert.equal(existsSync(join(f.workbench, 'skills/alpha/__pycache__')), false);
  assert.equal(execFileSync('git', ['-C', f.legacyRepo, 'status', '--porcelain', '--ignored'], { encoding: 'utf8' }), legacyBefore);
  // The live checkout stays clean after the copy, so the fleet sync keeps fast-forwarding it.
  assert.equal(execFileSync('git', ['-C', f.workbench, 'status', '--porcelain'], { encoding: 'utf8' }), '');
  // ~/.agents/skills: managed skills linked, a tool's real dir (hf-cli) never replaced.
  assert.equal(lstatSync(join(f.agentsSkillsDir, 'alpha')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(f.agentsSkillsDir, 'hf-cli')).isSymbolicLink(), false);
  assert.equal(readFileSync(join(f.agentsSkillsDir, 'hf-cli/SKILL.md'), 'utf8'), 'hf-cli\n');
  assert.equal(res.codexSkillsSrc, join(f.workbench, 'codex-skills'));

  // Second run: nothing to switch or migrate; a tool's later install in installed/ is left alone;
  // a repo skill removed from the repo loses its link; user edits to runtime files are never overwritten.
  writeFileSync(join(f.workbench, 'skills/pr-merge/partner.json'), '{"partner":"edited"}\n');
  writeSkill(join(f.installed, 'tool-installed'), 'tool');
  rmSync(join(f.workbench, 'skills/alpha'), { recursive: true });
  const again = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.deepEqual(again.report.errors, []);
  assert.equal(again.report.migrated, null);
  assert.equal(existsSync(join(f.installed, 'tool-installed/SKILL.md')), true);
  assert.equal(lstatSync(join(f.installed, 'alpha'), { throwIfNoEntry: false }), undefined);
  assert.equal(existsSync(join(f.installed, 'hf-cli/SKILL.md')), true, 'carried local installs stay after the switch');
  assert.equal(readFileSync(join(skills, 'pr-merge/partner.json'), 'utf8'), '{"partner":"edited"}\n');
});

test('SC2: rollback with skillsSource legacy points claude-active back at the old checkout', (context) => {
  const f = makeSkillsFixture(context);
  installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.equal(readlinkSync(f.claudeActive), f.installed);

  const back = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux', skillsSource: 'legacy' });
  assert.deepEqual(back.report.errors, []);
  assert.equal(readlinkSync(f.claudeActive), join(f.legacyRepo, 'skills'));
  assert.equal(readFileSync(join(f.claudeDir, 'skills/alpha/SKILL.md'), 'utf8'), 'alpha old\n');
  assert.equal(readFileSync(join(f.claudeDir, 'skills/review-pr/SKILL.md'), 'utf8'), 'review-pr old\n');
  assert.equal(back.codexSkillsSrc, join(f.legacyRepo, 'codex-skills'));

  // The same rollback through the CLI-facing entry point (applyHarnessLive) and back to the repo again.
  const viaApply = applyHarnessLive({ homeDir: f.homeDir, aiAgentDir: f.aiAgentDir, platform: 'linux', skillsSource: 'repo' });
  assert.deepEqual(viaApply.skills.errors, []);
  assert.equal(readlinkSync(f.claudeActive), f.installed);
  assert.equal(readFileSync(join(f.homeDir, '.codex/skills/cc-x/SKILL.md'), 'utf8'), 'codex new\n');
});

test('SC2: an unreadable Review-PR clone keeps the machine\'s current review-pr and reports it', (context) => {
  const f = makeSkillsFixture(context, { reviewPrClone: false });
  const res = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.deepEqual(res.report.errors, []);
  assert.equal(res.report.reviewPr.action, 'kept-existing');
  assert.equal(readFileSync(join(f.claudeDir, 'skills/review-pr/SKILL.md'), 'utf8'), 'review-pr old\n');
  assert.equal(realOf(join(f.claudeDir, 'skills/alpha')), realOf(join(f.workbench, 'skills/alpha')));

  // Still unreadable on the next round: the kept install stays; once the clone appears it takes over.
  const again = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.equal(again.report.reviewPr.action, 'kept-existing');
  assert.equal(readFileSync(join(f.claudeDir, 'skills/review-pr/SKILL.md'), 'utf8'), 'review-pr old\n');
  writeSkill(join(f.reviewPrRepo, 'review-pr'), 'review-pr from Review-PR');
  const later = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.equal(later.report.reviewPr.action, 'from-review-pr');
  assert.equal(readFileSync(join(f.claudeDir, 'skills/review-pr/SKILL.md'), 'utf8'), 'review-pr from Review-PR\n');
});

test('SC2: without skills/ in the workbench checkout nothing is switched and the skills dir keeps resolving', (context) => {
  const f = makeSkillsFixture(context);
  rmSync(join(f.workbench, 'skills'), { recursive: true });
  const res = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.match(res.report.errors.join('\n'), /skills\/ missing/);
  assert.equal(readlinkSync(f.claudeActive), join(f.legacyRepo, 'skills'));
  assert.equal(readFileSync(join(f.claudeDir, 'skills/alpha/SKILL.md'), 'utf8'), 'alpha old\n');
  assert.equal(existsSync(f.installed), false);
});

test('SC2: a failed runtime-state migration (old checkout not a git repo) keeps the current install', (context) => {
  const f = makeSkillsFixture(context);
  rmSync(join(f.legacyRepo, '.git'), { recursive: true, force: true });
  const res = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.match(res.report.errors.join('\n'), /runtime state not migrated/);
  assert.equal(readlinkSync(f.claudeActive), join(f.legacyRepo, 'skills'));
  assert.equal(readFileSync(join(f.claudeDir, 'skills/pr-merge/SKILL.md'), 'utf8'), 'pr-merge old\n');
});

test('SC2: on Windows a failed junction switch moves the old claude-active link back and reports it', (context) => {
  const f = makeSkillsFixture(context);
  // Only the claude-active switch fails; the per-skill links under installed/ are made normally.
  const failingJunction = (target, path, type) => {
    assert.equal(type, 'junction');
    if (!path.endsWith('claude-active')) return symlinkSync(target, path, type);
    throw Object.assign(new Error('simulated junction failure'), { code: 'EPERM' });
  };
  const res = installSkills({
    aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'win32', symlink: failingJunction,
  });
  assert.equal(res.report.errors.length, 1);
  assert.match(res.report.errors[0], /could not link .*claude-active .*\(EPERM\); kept the current install/);
  assert.equal(res.report.activeTarget, null);
  assert.equal(readlinkSync(f.claudeActive), join(f.legacyRepo, 'skills'), 'the old link is back');
  assert.equal(readFileSync(join(f.claudeDir, 'skills/alpha/SKILL.md'), 'utf8'), 'alpha old\n', '~/.claude/skills still resolves');
  assert.deepEqual(readdirSync(dirname(f.claudeActive)).filter((n) => n.startsWith('claude-active.')), [], 'no moved-aside entry left');

  // The same rollback path for skillsSource legacy, and a working junction afterwards switches and leaves nothing behind.
  const ok = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'win32' });
  assert.deepEqual(ok.report.errors, []);
  assert.equal(readlinkSync(f.claudeActive), f.installed);
  const back = installSkills({
    aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'win32', skillsSource: 'legacy', symlink: failingJunction,
  });
  assert.match(back.report.errors.join('\n'), /kept the current install/);
  assert.equal(readlinkSync(f.claudeActive), f.installed);
  assert.deepEqual(readdirSync(dirname(f.claudeActive)).filter((n) => n.startsWith('claude-active.')), []);
});

test('SC2: a failed switch of installed/review-pr keeps its current link on POSIX and on Windows', (context) => {
  for (const platform of /** @type {NodeJS.Platform[]} */ (['linux', 'win32'])) {
    const f = makeSkillsFixture(context, { reviewPrClone: false });
    const first = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform });
    assert.equal(first.report.reviewPr.action, 'kept-existing', platform);
    writeSkill(join(f.reviewPrRepo, 'review-pr'), 'review-pr from Review-PR');
    const failReviewPr = (target, path, type) => {
      if (path.includes(`${join('installed', 'review-pr')}`)) throw Object.assign(new Error('simulated'), { code: 'EPERM' });
      return symlinkSync(target, path, type);
    };
    const res = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform, symlink: failReviewPr });
    assert.equal(res.report.errors.length, 1, platform);
    assert.match(res.report.errors[0], /installed\/review-pr not switched \(could not link .*\(EPERM\)\); kept its current link/, platform);
    assert.equal(readFileSync(join(f.claudeDir, 'skills/review-pr/SKILL.md'), 'utf8'), 'review-pr old\n', platform);
    assert.deepEqual(readdirSync(f.installed).filter((n) => /\.(next|prev)-/.test(n)), [], `${platform}: no temp or moved-aside link left`);
    // Next round without the fault the link switches.
    installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform });
    assert.equal(readFileSync(join(f.claudeDir, 'skills/review-pr/SKILL.md'), 'utf8'), 'review-pr from Review-PR\n', platform);
  }
});

test('retargetDirLink on Windows: moving the old junction aside fails -> kept, nothing moved, no throw', (context) => {
  const f = makeSkillsFixture(context);
  const lockedRename = (from, to) => {
    if (from === f.claudeActive) throw Object.assign(new Error('simulated'), { code: 'EPERM' });
    return renameSync(from, to);
  };
  const res = installSkills({
    aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'win32', rename: lockedRename,
  });
  assert.equal(res.report.errors.length, 1);
  assert.match(res.report.errors[0], /could not link .*claude-active .*\(EPERM\); kept the current install/);
  assert.equal(readlinkSync(f.claudeActive), join(f.legacyRepo, 'skills'));
  assert.equal(readFileSync(join(f.claudeDir, 'skills/alpha/SKILL.md'), 'utf8'), 'alpha old\n');
  assert.deepEqual(readdirSync(dirname(f.claudeActive)).filter((n) => n.startsWith('claude-active.')), []);
});

test('retargetDirLink on Windows: link fails and moving back fails -> error naming the backup, no throw', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'retarget-restore-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'old'));
  mkdirSync(join(root, 'new'));
  const link = join(root, 'active');
  symlinkSync(join(root, 'old'), link);
  let moves = 0;
  const res = retargetDirLink(join(root, 'new'), link, {
    platform: 'win32',
    symlink: () => { throw Object.assign(new Error('simulated'), { code: 'EPERM' }); },
    rename: (from, to) => {
      moves += 1;
      if (moves > 1) throw Object.assign(new Error('simulated'), { code: 'EBUSY' });
      return renameSync(from, to);
    },
  });
  assert.equal(res.action, 'error');
  assert.match(res.backupPath, /active\.prev-/);
  assert.equal(readlinkSync(res.backupPath), join(root, 'old'), 'the old link is kept at the backup path');
  assert.ok(res.error.includes(res.backupPath));
  assert.match(res.error, /\(EPERM\) and could not move the old link back \(EBUSY\); .* is missing, restore it by hand from /);

  // Through installSkills the round reports it instead of crashing.
  const f = makeSkillsFixture(context);
  let n = 0;
  const out = installSkills({
    aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'win32',
    symlink: (target, path, type) => {
      if (/** @type {string} */ (path).endsWith('claude-active')) throw Object.assign(new Error('simulated'), { code: 'EPERM' });
      return symlinkSync(target, path, type);
    },
    rename: (from, to) => {
      if (to === f.claudeActive && (n += 1)) throw Object.assign(new Error('simulated'), { code: 'EBUSY' });
      return renameSync(from, to);
    },
  });
  assert.equal(out.report.errors.length, 1);
  assert.match(out.report.errors[0], /restore it by hand from .*claude-active\.prev-/);
  assert.equal(n, 1);
  // Recorded as structured data so the fleet alert does not have to parse the message.
  assert.equal(out.report.needsRestore.length, 1);
  assert.equal(out.report.needsRestore[0].linkPath, f.claudeActive);
  assert.match(out.report.needsRestore[0].backupPath, /claude-active\.prev-/);
  assert.equal(readlinkSync(out.report.needsRestore[0].backupPath), join(f.legacyRepo, 'skills'));
  assert.equal(out.report.needsRestore[0].error, out.report.errors[0]);
});

test('retargetDirLink: on POSIX a failed rename removes the temp link and keeps the old one', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'retarget-posix-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'old'));
  mkdirSync(join(root, 'new'));
  const link = join(root, 'active');
  symlinkSync(join(root, 'old'), link);
  const res = retargetDirLink(join(root, 'new'), link, {
    platform: 'linux', rename: () => { throw Object.assign(new Error('simulated'), { code: 'EBUSY' }); },
  });
  assert.equal(res.action, 'kept');
  assert.match(res.error, /EBUSY/);
  assert.equal(readlinkSync(link), join(root, 'old'));
  assert.deepEqual(readdirSync(root).sort(), ['active', 'new', 'old']);
});

test('retargetDirLink: a failed link over a real directory puts the directory back untouched', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'retarget-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'new');
  const link = join(root, 'active');
  mkdirSync(target);
  mkdirSync(link);
  writeFileSync(join(link, 'keep.txt'), 'local\n');
  const res = retargetDirLink(target, link, { platform: 'win32', symlink: () => { throw new Error('nope'); } });
  assert.equal(res.action, 'kept');
  assert.equal(readFileSync(join(link, 'keep.txt'), 'utf8'), 'local\n');
  assert.deepEqual(readdirSync(root).sort(), ['active', 'new']);
});

test('SC2: a runtime file that cannot be copied removes the partial copies and keeps the current install', { skip: process.getuid?.() === 0 }, (context) => {
  const f = makeSkillsFixture(context);
  // An unreadable file inside an ignored runtime dir: cpSync throws EACCES partway through the copies.
  const secret = join(f.legacyRepo, 'skills/alpha/runs/r2.json');
  writeFileSync(secret, '{}\n');
  chmodSync(secret, 0o000);
  context.after(() => { try { chmodSync(secret, 0o600); } catch { /* fixture already removed */ } });
  const res = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.equal(res.report.errors.length, 1);
  assert.match(res.report.errors[0], /runtime state not migrated \(copy failed at skills\/alpha\/runs \(EACCES\); partial copies removed\); kept the current install/);
  assert.equal(realOf(f.claudeActive), realOf(join(f.legacyRepo, 'skills')), 'claude-active stays on the old checkout');
  assert.equal(execFileSync('git', ['-C', f.workbench, 'status', '--porcelain', '--ignored'], { encoding: 'utf8' }), '', 'no partial copy left in the new checkout');
  assert.equal(readFileSync(join(f.legacyRepo, 'skills/pr-merge/partner.json'), 'utf8'), '{"partner":"old"}\n', 'the old checkout is untouched');
});

test('SC1: ignored dangling links in the old checkout (wewrite notes vault absent) move as the same links', (context) => {
  const f = makeSkillsFixture(context);
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  writeSkill(join(f.workbench, 'skills/wewrite'), 'wewrite new');
  writeSkill(join(f.workbench, 'skills/wewrite/references'), 'tracked reference');
  git(f.workbench, 'add', '-A');
  git(f.workbench, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'wewrite');
  writeSkill(join(f.legacyRepo, 'skills/wewrite'), 'wewrite old');
  writeSkill(join(f.legacyRepo, 'skills/wewrite/references'), 'tracked reference');
  git(f.legacyRepo, 'add', '-A');
  git(f.legacyRepo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'wewrite');
  // Links into a notes vault this machine does not have, plus a virtualenv whose interpreter is gone.
  const vault = join(f.homeDir, 'Obsidian', 'missing-vault');
  const links = { corpus: join(vault, 'corpus'), lessons: join(vault, 'lessons'), 'references/exemplars': join(vault, 'exemplars') };
  for (const [rel, target] of Object.entries(links)) {
    mkdirSync(dirname(join(f.legacyRepo, 'skills/wewrite', rel)), { recursive: true });
    symlinkSync(target, join(f.legacyRepo, 'skills/wewrite', rel));
  }
  mkdirSync(join(f.legacyRepo, 'skills/wewrite/.venv/bin'), { recursive: true });
  symlinkSync(join(vault, 'python3.13'), join(f.legacyRepo, 'skills/wewrite/.venv/bin/python'));

  const res = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.deepEqual(res.report.errors, []);
  assert.equal(readlinkSync(f.claudeActive), f.installed, 'the machine switches');
  for (const [rel, target] of Object.entries(links)) {
    const moved = join(f.workbench, 'skills/wewrite', rel);
    assert.ok(lstatSync(moved).isSymbolicLink(), rel);
    assert.equal(readlinkSync(moved), target, `${rel} is the same link`);
    assert.ok(res.report.migrated.copied.includes(`skills/wewrite/${rel}`), rel);
  }
  assert.equal(readlinkSync(join(f.workbench, 'skills/wewrite/.venv/bin/python')), join(vault, 'python3.13'));
  assert.equal(readFileSync(join(f.claudeDir, 'skills/wewrite/SKILL.md'), 'utf8'), 'wewrite new\n');
  assert.equal(git(f.workbench, 'status', '--porcelain'), '', 'the live checkout stays clean');
  assert.ok(lstatSync(join(f.legacyRepo, 'skills/wewrite/corpus')).isSymbolicLink(), 'the old checkout keeps its links');
});

test('SC2: a copy that fails after a dangling link was moved removes that link too', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (context) => {
  const f = makeSkillsFixture(context);
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  for (const repo of [f.workbench, f.legacyRepo]) {
    writeSkill(join(repo, 'skills/wewrite'), 'wewrite');
    writeFileSync(join(repo, 'skills/wewrite/.gitignore'), 'history.yaml\n'); // as in the real skill
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'wewrite');
  }
  // corpus (a dangling link) is moved first; history.yaml sorts after it and cannot be read, so its copy throws EACCES.
  // A socket or FIFO would not do: cpSync skips them inside a directory and git does not list them on their own.
  symlinkSync(join(f.homeDir, 'Obsidian', 'missing-vault', 'corpus'), join(f.legacyRepo, 'skills/wewrite/corpus'));
  const history = join(f.legacyRepo, 'skills/wewrite/history.yaml');
  writeFileSync(history, 'runs: []\n');
  chmodSync(history, 0o000);
  context.after(() => { try { chmodSync(history, 0o600); } catch { /* fixture already removed */ } });

  const res = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.equal(res.report.errors.length, 1);
  assert.match(res.report.errors[0], /copy failed at skills\/wewrite\/history\.yaml \(EACCES\); partial copies removed\); kept the current install/);
  assert.equal(realOf(f.claudeActive), realOf(join(f.legacyRepo, 'skills')), 'claude-active stays on the old checkout');
  assert.equal(lstatSync(join(f.workbench, 'skills/wewrite/corpus'), { throwIfNoEntry: false }), undefined, 'the moved link is removed');
  assert.equal(git(f.workbench, 'status', '--porcelain', '--ignored'), '', 'no partial copy left in the new checkout');
  assert.ok(lstatSync(join(f.legacyRepo, 'skills/wewrite/corpus')).isSymbolicLink(), 'the old checkout keeps its link');
});

test('SC2: runtime files the repo would not ignore are not copied and the machine keeps its current skills', (context) => {
  const f = makeSkillsFixture(context);
  // e.g. a wewrite-style symlink whose ignore rule only matches a directory (trailing slash) in the new repo.
  writeFileSync(join(f.legacyRepo, 'skills/alpha/local-notes.md'), 'machine notes\n');
  const res = installSkills({ aiAgentDir: f.aiAgentDir, claudeDir: f.claudeDir, agentsSkillsDir: f.agentsSkillsDir, platform: 'linux' });
  assert.equal(res.report.errors.length, 1);
  assert.match(res.report.errors[0], /not covered by the new repo's ignore rules: skills\/alpha\/local-notes\.md/);
  assert.equal(realOf(f.claudeActive), realOf(join(f.legacyRepo, 'skills')), 'claude-active must stay on the old checkout');
  assert.equal(existsSync(join(f.workbench, 'skills/pr-merge/partner.json')), false, 'nothing is copied when any path is unignored');
  assert.equal(execFileSync('git', ['-C', f.workbench, 'status', '--porcelain'], { encoding: 'utf8' }), '');
});

test('#364 SC1: sanitizeLegacyAllowRules drops single-slash broken rules and duplicates while keeping valid allow rules', () => {
  const input = [
    'Read(/**/__pycache__/**)',
    'Edit(/**/__pycache__/**)',
    'Read(/**/node_modules/**)',
    'Read(/**/.venv/**)',
    'Read(/**/venv/**)',
    'Edit(/.claude/**)',
    'Read(/.claude/**)',
    'Write(/.claude/**)',
    'Read(/Users/p/.claude/**)',
    'Edit(/Users/p/.claude/**)',
    'Read(/home/cindy/.claude/**)',
    'Read(/root/.ssh/**)',
    'Read(C:/Users/Administrator/.claude/**)',
    'Edit(C:\\Users\\Administrator\\.claude/**)',
    'Read',
    'Edit(**/.claude/**)',
    'Read(**/.claude/**)',
    'Read(~/.claude/**)',
    'Edit(~/.claude/**)',
    'Read(//root/.ssh/**)',
    'Bash(git status)',
    'Edit(**/.claude/**)',
    'Read',
  ];
  const cleaned = sanitizeLegacyAllowRules(input);
  assert.deepEqual(cleaned, [
    'Read',
    'Edit(**/.claude/**)',
    'Read(**/.claude/**)',
    'Read(~/.claude/**)',
    'Edit(~/.claude/**)',
    'Read(//root/.ssh/**)',
    'Bash(git status)',
  ]);
  // Idempotent on second pass
  assert.deepEqual(sanitizeLegacyAllowRules(cleaned), cleaned);
});

test('#364 SC1: renderClaudeSettings cleans permissions.allow, injects envDefaults without overwriting non-empty env, and merges Edit credential deny locks', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const shared = JSON.parse(readFileSync(join(repoRoot, 'claude', 'settings.shared.json'), 'utf8'));

  // Case 1: missing env and dirty permissions.allow -> injects default and cleans allow idempotently
  const existing1 = {
    permissions: {
      allow: [
        'Read(/**/__pycache__/**)',
        'Edit(/.claude/**)',
        'Read(/Users/p/.claude/**)',
        'Edit(**/.claude/**)',
        'Bash(*)',
        'Bash(*)',
      ],
      deny: ['Edit(/Users/p/.ssh/id_*)'],
    },
  };
  const first = renderClaudeSettings(existing1, shared, { ...paths, platform: 'darwin' });
  assert.deepEqual(first.permissions.allow, ['Edit(**/.claude/**)', 'Bash(*)']);
  assert.equal(first.env.CLAUDE_CODE_THRIFTY_SONIC, '0');
  assert.ok(first.permissions.deny.includes('Edit(**/.env)'));
  assert.ok(first.permissions.deny.includes('Edit(~/.claude/.credentials.json*)'));
  assert.equal(first.permissions.deny.some((r) => r.startsWith('Write(')), false);
  assert.equal(first.permissions.deny.includes('Edit(/Users/p/.ssh/id_*)'), false);
  const second = renderClaudeSettings(first, shared, { ...paths, platform: 'darwin' });
  assert.deepEqual(second, first);

  // Case 2: empty/whitespace env value gets filled, while non-empty host env values are preserved
  const existing2 = {
    env: {
      ANTHROPIC_API_KEY: 'keep-secret',
      CLAUDE_CODE_THRIFTY_SONIC: '   ',
    },
  };
  const rendered2 = renderClaudeSettings(existing2, shared, { ...paths, platform: 'darwin' });
  assert.equal(rendered2.env.ANTHROPIC_API_KEY, 'keep-secret');
  assert.equal(rendered2.env.CLAUDE_CODE_THRIFTY_SONIC, '0');
  assert.equal(Object.prototype.hasOwnProperty.call(rendered2.permissions, 'allow'), false);

  // Case 3: existing non-empty CLAUDE_CODE_THRIFTY_SONIC must NOT be overwritten
  const existing3 = {
    env: {
      ANTHROPIC_API_KEY: 'keep-secret',
      CLAUDE_CODE_THRIFTY_SONIC: '1',
    },
  };
  const rendered3 = renderClaudeSettings(existing3, shared, { ...paths, platform: 'darwin' });
  assert.equal(rendered3.env.ANTHROPIC_API_KEY, 'keep-secret');
  assert.equal(rendered3.env.CLAUDE_CODE_THRIFTY_SONIC, '1');
});

test('#415: retires dead hooks, installer libs, archived agents and duplicate codex skills while preserving machine-local files', (t) => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  // Every entry in RETIRED_CLAUDE_FILES must be unique and absent from repo claude/
  assert.equal(new Set(RETIRED_CLAUDE_FILES).size, RETIRED_CLAUDE_FILES.length, 'RETIRED_CLAUDE_FILES must not contain duplicates');
  for (const rel of RETIRED_CLAUDE_FILES) {
    assert.equal(existsSync(join(repoRoot, 'claude', rel)), false, `retired file still exists in repo: claude/${rel}`);
  }
  for (const rel of RETIRED_CLAUDE_DIRS) {
    assert.equal(existsSync(join(repoRoot, 'claude', rel)), false, `retired dir still exists in repo: claude/${rel}`);
  }
  for (const sk of ['系统化QA', '设计方案评审']) {
    assert.ok(RETIRED_CODEX_SKILLS.includes(sk), `${sk} must be listed in RETIRED_CODEX_SKILLS`);
    assert.equal(existsSync(join(repoRoot, 'codex-skills', sk)), false, `retired codex skill still exists in repo: ${sk}`);
  }

  const root = mkdtempSync(join(tmpdir(), 'harness-retired-415-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const claudeDir = join(homeDir, '.claude');
  const codexSkillsDir = join(homeDir, '.codex', 'skills');

  const sampleRetiredFiles = [
    'scripts/hooks/akb-knowledge-gate.js',
    'scripts/hooks/auto-tmux-dev.js',
    'scripts/hooks/archived/post-edit-typecheck.js',
    'scripts/lib/install-executor.js',
    'scripts/lib/install/apply.js',
    'scripts/lib/install-targets/registry.js',
    'scripts/lib/skill-improvement/amendify.js',
    'agents/archived/cpp-reviewer.md',
    'agents/archived/rust-reviewer.md',
  ];
  for (const rel of sampleRetiredFiles) {
    assert.ok(RETIRED_CLAUDE_FILES.includes(rel), `${rel} must be listed in RETIRED_CLAUDE_FILES`);
    const p = join(claudeDir, ...rel.split('/'));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `// retired ${rel}\n`);
  }
  // Drop a macOS .DS_Store inside an otherwise-empty retired dir to verify junk-only dirs still clean up
  writeFileSync(join(claudeDir, 'scripts', 'hooks', 'archived', '.DS_Store'), 'junk');

  // Seed machine-local files in shared dirs and inside one retired subdir (agents/archived)
  const localHook = join(claudeDir, 'scripts', 'hooks', 'machine-local-hook.js');
  const localLib = join(claudeDir, 'scripts', 'lib', 'machine-local-lib.js');
  const localArchivedAgent = join(claudeDir, 'agents', 'archived', 'machine-local-agent.md');
  writeFileSync(localHook, '// local hook\n');
  writeFileSync(localLib, '// local lib\n');
  writeFileSync(localArchivedAgent, '# keep machine-local archived agent\n');

  // Seed retired duplicate codex skills
  for (const sk of ['系统化QA', '设计方案评审']) {
    mkdirSync(join(codexSkillsDir, sk), { recursive: true });
    writeFileSync(join(codexSkillsDir, sk, 'SKILL.md'), `# ${sk}\n`);
  }

  // Dry run reports removals accurately without mutating disk
  const dry = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, skillsRepoRoot: repoRoot, dryRun: true });
  for (const rel of sampleRetiredFiles) {
    assert.ok(dry.retiredClaudeFilesRemoved.includes(rel), `dryRun should report ${rel}`);
    assert.equal(existsSync(join(claudeDir, ...rel.split('/'))), true, `dryRun must not delete ${rel}`);
  }
  for (const dirRel of ['scripts/hooks/archived', 'scripts/lib/install', 'scripts/lib/install-targets', 'scripts/lib/skill-improvement']) {
    assert.ok(dry.retiredClaudeDirsRemoved.includes(dirRel), `dryRun should report empty retired dir ${dirRel}`);
    assert.equal(existsSync(join(claudeDir, ...dirRel.split('/'))), true, `dryRun must not delete ${dirRel}`);
  }
  assert.equal(dry.retiredClaudeDirsRemoved.includes('agents/archived'), false, 'dryRun must not remove non-empty agents/archived');
  for (const sk of ['系统化QA', '设计方案评审']) {
    assert.ok(dry.retiredCodexSkillsRemoved.includes(sk), `dryRun should report ${sk}`);
    assert.equal(existsSync(join(codexSkillsDir, sk)), true, `dryRun must not delete ${sk}`);
  }

  // Real run removes retired files, empty retired dirs, and duplicate codex skills while preserving machine-local & active files
  const res = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, skillsRepoRoot: repoRoot });
  for (const rel of sampleRetiredFiles) {
    assert.ok(res.retiredClaudeFilesRemoved.includes(rel), `${rel} must be reported as removed`);
    assert.equal(existsSync(join(claudeDir, ...rel.split('/'))), false, `${rel} must be deleted`);
  }
  for (const dirRel of ['scripts/hooks/archived', 'scripts/lib/install', 'scripts/lib/install-targets', 'scripts/lib/skill-improvement']) {
    assert.ok(res.retiredClaudeDirsRemoved.includes(dirRel), `${dirRel} must be reported as removed`);
    assert.equal(existsSync(join(claudeDir, ...dirRel.split('/'))), false, `empty retired dir ${dirRel} must be deleted`);
  }
  assert.equal(res.retiredClaudeDirsRemoved.includes('agents/archived'), false, 'non-empty agents/archived must not be removed');
  assert.equal(readFileSync(localHook, 'utf8'), '// local hook\n');
  assert.equal(readFileSync(localLib, 'utf8'), '// local lib\n');
  assert.equal(readFileSync(localArchivedAgent, 'utf8'), '# keep machine-local archived agent\n');
  assert.ok(existsSync(join(claudeDir, 'scripts', 'hooks', 'workspace-root-guard.js')), 'active hooks must stay installed');
  for (const sk of ['系统化QA', '设计方案评审']) {
    assert.ok(res.retiredCodexSkillsRemoved.includes(sk), `${sk} must be reported as removed`);
    assert.equal(existsSync(join(codexSkillsDir, sk)), false, `${sk} must be deleted`);
  }
  assert.ok(existsSync(join(codexSkillsDir, 'qa', 'SKILL.md')), 'canonical qa skill must be installed');
  assert.ok(existsSync(join(codexSkillsDir, 'plan-design-review', 'SKILL.md')), 'canonical plan-design-review skill must be installed');

  // Once the machine-local file in agents/archived is gone, a second run cleans the now-empty retired dir too
  rmSync(localArchivedAgent, { force: true });
  const res2 = applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
  assert.deepEqual(res2.retiredClaudeFilesRemoved, []);
  assert.deepEqual(res2.retiredClaudeDirsRemoved, ['agents/archived']);
  assert.equal(existsSync(join(claudeDir, 'agents', 'archived')), false);
});

const KEPT_COMMANDS_416 = [
  'goal-gd.md',
  'goal-review.md',
  'goal.md',
  'rc.md',
  'spec1.md',
  'spec2.md',
  'spec3.md',
  '收.md',
];

const RETIRED_COMMANDS_416 = [
  'commands/_backups/legacy-shims/agent-sort.md',
  'commands/_backups/legacy-shims/claw.md',
  'commands/_backups/legacy-shims/context-budget.md',
  'commands/_backups/legacy-shims/devfleet.md',
  'commands/_backups/legacy-shims/docs.md',
  'commands/_backups/legacy-shims/e2e.md',
  'commands/_backups/legacy-shims/eval.md',
  'commands/_backups/legacy-shims/orchestrate.md',
  'commands/_backups/legacy-shims/prompt-optimize.md',
  'commands/_backups/legacy-shims/rules-distill.md',
  'commands/_backups/legacy-shims/tdd.md',
  'commands/_backups/legacy-shims/verify.md',
  'commands/aside.md',
  'commands/build-fix.md',
  'commands/checkpoint.md',
  'commands/code-review.md',
  'commands/evolve.md',
  'commands/feature-dev.md',
  'commands/gan-build.md',
  'commands/gan-design.md',
  'commands/go-build.md',
  'commands/go-review.md',
  'commands/go-test.md',
  'commands/harness-audit.md',
  'commands/hookify-configure.md',
  'commands/hookify-help.md',
  'commands/hookify-list.md',
  'commands/hookify.md',
  'commands/instinct-export.md',
  'commands/instinct-import.md',
  'commands/instinct-status.md',
  'commands/jira.md',
  'commands/learn-eval.md',
  'commands/learn.md',
  'commands/loop-start.md',
  'commands/loop-status.md',
  'commands/multi-backend.md',
  'commands/multi-execute.md',
  'commands/multi-frontend.md',
  'commands/multi-plan.md',
  'commands/multi-workflow.md',
  'commands/plan.md',
  'commands/pm2.md',
  'commands/projects.md',
  'commands/promote.md',
  'commands/prp-commit.md',
  'commands/prp-implement.md',
  'commands/prp-plan.md',
  'commands/prp-pr.md',
  'commands/prp-prd.md',
  'commands/prune.md',
  'commands/python-review.md',
  'commands/quality-gate.md',
  'commands/refactor-clean.md',
  'commands/resume-session.md',
  'commands/review-pr.md',
  'commands/rust-build.md',
  'commands/rust-review.md',
  'commands/rust-test.md',
  'commands/santa-loop.md',
  'commands/save-session.md',
  'commands/sessions.md',
  'commands/setup-pm.md',
  'commands/skill-create.md',
  'commands/skill-health.md',
  'commands/test-coverage.md',
  'commands/update-codemaps.md',
  'commands/update-docs.md',
];

test('retires 68 unselected slash commands and commands/_backups while keeping the 8 selected commands and machine-local files (#416)', (t) => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const repoCommandsDir = join(repoRoot, 'claude', 'commands');

  // Repo claude/commands/ contains only the 8 user-selected command files (no retired files or nested shims)
  const walkFiles = (dir, prefix = '') => {
    const found = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) found.push(...walkFiles(join(dir, entry.name), rel));
      else found.push(rel);
    }
    return found;
  };
  assert.deepEqual(
    walkFiles(repoCommandsDir).sort(),
    [...KEPT_COMMANDS_416].sort(),
    'claude/commands must contain only the exact 8 user-selected command files',
  );
  for (const kept of KEPT_COMMANDS_416) {
    assert.equal(RETIRED_CLAUDE_FILES.includes(`commands/${kept}`), false, `kept command ${kept} must not be retired`);
  }
  const rcBody = readFileSync(join(repoCommandsDir, 'rc.md'), 'utf8');
  assert.equal(rcBody.includes('/code-review'), false, 'kept rc.md must not route PR reviews to retired /code-review');
  assert.equal(RETIRED_COMMANDS_416.length, 68);
  for (const rel of RETIRED_COMMANDS_416) {
    assert.ok(RETIRED_CLAUDE_FILES.includes(rel), `${rel} must be registered in RETIRED_CLAUDE_FILES`);
    assert.equal(existsSync(join(repoRoot, 'claude', ...rel.split('/'))), false, `${rel} must be deleted from repo`);
  }
  const legacyIdx = RETIRED_CLAUDE_DIRS.indexOf('commands/_backups/legacy-shims');
  const backupsIdx = RETIRED_CLAUDE_DIRS.indexOf('commands/_backups');
  assert.ok(legacyIdx >= 0 && backupsIdx > legacyIdx, 'commands/_backups/legacy-shims must precede commands/_backups in RETIRED_CLAUDE_DIRS');

  // Case 1: full cleanup (68 retired files + nested _backups dirs with OS junk) while keeping 8 kept commands & machine-local files
  const root = mkdtempSync(join(tmpdir(), 'harness-retired-416-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, 'home');
  const aiAgentDir = join(homeDir, 'AI-Agent');
  const claudeDir = join(homeDir, '.claude');
  const commandsDir = join(claudeDir, 'commands');

  for (const rel of RETIRED_COMMANDS_416) {
    const p = join(claudeDir, ...rel.split('/'));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `# retired ${rel}\n`);
  }
  writeFileSync(join(commandsDir, '_backups', 'legacy-shims', '.DS_Store'), 'junk');
  writeFileSync(join(commandsDir, '_backups', '.DS_Store'), 'junk');

  const localCmd = join(commandsDir, 'machine-local.md');
  const localBak = join(commandsDir, 'code-review.md.bak-severity-20261023');
  writeFileSync(localCmd, '# local custom command\n');
  writeFileSync(localBak, '# local backup\n');

  const dry = applyHarnessLive({ homeDir, aiAgentDir, repoRoot, dryRun: true });
  for (const rel of RETIRED_COMMANDS_416) {
    assert.ok(dry.retiredClaudeFilesRemoved.includes(rel), `dryRun must report ${rel}`);
    assert.equal(existsSync(join(claudeDir, ...rel.split('/'))), true, `dryRun must not delete ${rel}`);
  }
  assert.ok(dry.retiredClaudeDirsRemoved.includes('commands/_backups/legacy-shims'));
  assert.ok(dry.retiredClaudeDirsRemoved.includes('commands/_backups'));
  assert.equal(existsSync(join(commandsDir, '_backups', 'legacy-shims')), true);

  const res = applyHarnessLive({ homeDir, aiAgentDir, repoRoot });
  for (const rel of RETIRED_COMMANDS_416) {
    assert.ok(res.retiredClaudeFilesRemoved.includes(rel), `${rel} must be reported as removed`);
    assert.equal(existsSync(join(claudeDir, ...rel.split('/'))), false, `${rel} must be removed from ~/.claude`);
  }
  assert.ok(res.retiredClaudeDirsRemoved.includes('commands/_backups/legacy-shims'));
  assert.ok(res.retiredClaudeDirsRemoved.includes('commands/_backups'));
  assert.equal(existsSync(join(commandsDir, '_backups')), false);
  for (const kept of KEPT_COMMANDS_416) {
    assert.ok(existsSync(join(commandsDir, kept)), `kept command ${kept} must be installed`);
  }
  assert.equal(readFileSync(localCmd, 'utf8'), '# local custom command\n');
  assert.equal(readFileSync(localBak, 'utf8'), '# local backup\n');

  // Case 2: machine-local file inside commands/_backups/ keeps parent dir alive while still pruning empty legacy-shims/
  const root2 = mkdtempSync(join(tmpdir(), 'harness-retired-416-local-backup-'));
  t.after(() => rmSync(root2, { recursive: true, force: true }));
  const homeDir2 = join(root2, 'home');
  const aiAgentDir2 = join(homeDir2, 'AI-Agent');
  const commandsDir2 = join(homeDir2, '.claude', 'commands');
  mkdirSync(join(commandsDir2, '_backups', 'legacy-shims'), { recursive: true });
  writeFileSync(join(commandsDir2, '_backups', 'legacy-shims', 'agent-sort.md'), '# retired shim\n');
  const localInBackups = join(commandsDir2, '_backups', 'my-local-backup.md');
  writeFileSync(localInBackups, '# keep my local backup\n');

  const resLocal = applyHarnessLive({ homeDir: homeDir2, aiAgentDir: aiAgentDir2, repoRoot });
  assert.ok(resLocal.retiredClaudeFilesRemoved.includes('commands/_backups/legacy-shims/agent-sort.md'));
  assert.ok(resLocal.retiredClaudeDirsRemoved.includes('commands/_backups/legacy-shims'));
  assert.equal(resLocal.retiredClaudeDirsRemoved.includes('commands/_backups'), false);
  assert.equal(existsSync(join(commandsDir2, '_backups', 'legacy-shims')), false);
  assert.equal(readFileSync(localInBackups, 'utf8'), '# keep my local backup\n');

  // Removing the machine-local file allows the next sync to clean commands/_backups too
  rmSync(localInBackups, { force: true });
  const resLocal2 = applyHarnessLive({ homeDir: homeDir2, aiAgentDir: aiAgentDir2, repoRoot });
  assert.deepEqual(resLocal2.retiredClaudeDirsRemoved, ['commands/_backups']);
  assert.equal(existsSync(join(commandsDir2, '_backups')), false);

  // Case 3: symlinked commands/_backups pointing to an external archive must never be traversed or deleted
  const root3 = mkdtempSync(join(tmpdir(), 'harness-retired-416-symlink-backup-'));
  t.after(() => rmSync(root3, { recursive: true, force: true }));
  const homeDir3 = join(root3, 'home');
  const aiAgentDir3 = join(homeDir3, 'AI-Agent');
  const commandsDir3 = join(homeDir3, '.claude', 'commands');
  const externalArchive = join(root3, 'local-archives', 'previous');
  const legacyShimRels = RETIRED_COMMANDS_416.filter((rel) => rel.startsWith('commands/_backups/legacy-shims/'));
  assert.equal(legacyShimRels.length, 12);
  for (const rel of legacyShimRels) {
    const name = rel.slice('commands/_backups/legacy-shims/'.length);
    const p = join(externalArchive, 'legacy-shims', name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `# personal snapshot ${name}\n`);
  }
  mkdirSync(commandsDir3, { recursive: true });
  symlinkSync(externalArchive, join(commandsDir3, '_backups'), process.platform === 'win32' ? 'junction' : 'dir');

  for (const dryRun of [true, false]) {
    const out = applyHarnessLive({ homeDir: homeDir3, aiAgentDir: aiAgentDir3, repoRoot, dryRun });
    assert.deepEqual(
      out.retiredClaudeFilesRemoved.filter((rel) => rel.startsWith('commands/_backups/')),
      [],
      `dryRun=${dryRun} must not touch files inside symlinked _backups`,
    );
    assert.deepEqual(
      out.retiredClaudeDirsRemoved.filter((rel) => rel.startsWith('commands/_backups')),
      [],
      `dryRun=${dryRun} must not remove symlinked _backups or its subdirs`,
    );
  }
  assert.equal(lstatSync(join(commandsDir3, '_backups')).isSymbolicLink(), true);
  assert.equal(existsSync(join(externalArchive, 'legacy-shims')), true);
  for (const rel of legacyShimRels) {
    const name = rel.slice('commands/_backups/legacy-shims/'.length);
    assert.equal(readFileSync(join(externalArchive, 'legacy-shims', name), 'utf8'), `# personal snapshot ${name}\n`);
  }

  // Case 4: case-variant filename (AGENT-SORT.md) keeps dry-run and real run identical on case-insensitive volumes
  const root4 = mkdtempSync(join(tmpdir(), 'harness-retired-416-case-file-'));
  t.after(() => rmSync(root4, { recursive: true, force: true }));
  const homeDir4 = join(root4, 'home');
  const aiAgentDir4 = join(homeDir4, 'AI-Agent');
  const commandsDir4 = join(homeDir4, '.claude', 'commands');
  const shimsDir4 = join(commandsDir4, '_backups', 'legacy-shims');
  mkdirSync(shimsDir4, { recursive: true });
  writeFileSync(join(shimsDir4, 'AGENT-SORT.md'), '# case-variant local file\n');
  writeFileSync(join(shimsDir4, 'claw.md'), '# retired shim\n');

  const dry4 = applyHarnessLive({ homeDir: homeDir4, aiAgentDir: aiAgentDir4, repoRoot, dryRun: true });
  const real4 = applyHarnessLive({ homeDir: homeDir4, aiAgentDir: aiAgentDir4, repoRoot });
  assert.deepEqual(dry4.retiredClaudeFilesRemoved, ['commands/_backups/legacy-shims/claw.md']);
  assert.deepEqual(real4.retiredClaudeFilesRemoved, dry4.retiredClaudeFilesRemoved);
  assert.deepEqual(dry4.retiredClaudeDirsRemoved, []);
  assert.deepEqual(real4.retiredClaudeDirsRemoved, dry4.retiredClaudeDirsRemoved);
  assert.deepEqual(readdirSync(shimsDir4), ['AGENT-SORT.md']);
  assert.equal(readFileSync(join(shimsDir4, 'AGENT-SORT.md'), 'utf8'), '# case-variant local file\n');

  // Case 5: case-variant directory name (Legacy-Shims) keeps dry-run and real run identical on case-insensitive volumes
  const root5 = mkdtempSync(join(tmpdir(), 'harness-retired-416-case-dir-'));
  t.after(() => rmSync(root5, { recursive: true, force: true }));
  const homeDir5 = join(root5, 'home');
  const aiAgentDir5 = join(homeDir5, 'AI-Agent');
  const commandsDir5 = join(homeDir5, '.claude', 'commands');
  const shimsDir5 = join(commandsDir5, '_backups', 'Legacy-Shims');
  mkdirSync(shimsDir5, { recursive: true });
  writeFileSync(join(shimsDir5, 'agent-sort.md'), '# inside case-variant dir\n');

  const dry5 = applyHarnessLive({ homeDir: homeDir5, aiAgentDir: aiAgentDir5, repoRoot, dryRun: true });
  const real5 = applyHarnessLive({ homeDir: homeDir5, aiAgentDir: aiAgentDir5, repoRoot });
  assert.deepEqual(dry5.retiredClaudeFilesRemoved, []);
  assert.deepEqual(real5.retiredClaudeFilesRemoved, dry5.retiredClaudeFilesRemoved);
  assert.deepEqual(dry5.retiredClaudeDirsRemoved, []);
  assert.deepEqual(real5.retiredClaudeDirsRemoved, dry5.retiredClaudeDirsRemoved);
  assert.deepEqual(readdirSync(join(commandsDir5, '_backups')), ['Legacy-Shims']);
  assert.equal(readFileSync(join(shimsDir5, 'agent-sort.md'), 'utf8'), '# inside case-variant dir\n');
});
