import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CLAUDE_PERMISSION_RULE_MARKER,
  detectDefaultDevice,
  diffNormalizedApplySummary,
  evaluateApplyPaths,
  evaluateClaudeDoctorOutput,
  evaluateCodexDoctorOutput,
  evaluateG6Result,
  extractTomlTopLevelString,
  g6TimeoutMs,
  g6TriggerFiles,
  runG6WindowsDryRun,
  hasHelpHandler,
  isDiffExplainedByChangedFiles,
  isSourceOnlyShellLibrary,
  parseArgs,
  selectGuardApplyErrors,
  selectSourcedShellGuardNames,
  runG5EntrySmoke,
  runWorkbenchGraybox,
} from './workbench-graybox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const SCRIPT_PATH = join(HERE, 'workbench-graybox.mjs');

function makeTempDir(t, prefix = 'graybox-test-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(filePath, content, mode = 0o755) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  chmodSync(filePath, mode);
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function createFakeToolBin(rootDir, { claudeBody, codexBody }) {
  const binDir = join(rootDir, 'fake-bin');
  mkdirSync(binDir, { recursive: true });
  writeExecutable(join(binDir, 'claude'), claudeBody);
  writeExecutable(join(binDir, 'codex'), codexBody);
  return {
    binDir,
    claudeBin: join(binDir, 'claude'),
    codexBin: join(binDir, 'codex'),
  };
}

const GOOD_CLAUDE_SH = `#!/usr/bin/env bash
cat <<'EOF'
Claude Code doctor
Running: native (2.1.322)
No installation issues found.
EOF
exit 0
`;

const BAD_CLAUDE_EXIT0_SH = `#!/usr/bin/env bash
cat <<'EOF'
Claude Code doctor
Running: native (2.1.322)

Permission rules that may not work as written
- Permission allow rule (~/.claude/settings.json): Write(/.claude/**) is not matched by file permission checks
EOF
exit 0
`;

const GOOD_CODEX_SH = `#!/usr/bin/env bash
cat <<'EOF'
{
  "schemaVersion": 1,
  "overallStatus": "warning",
  "checks": {
    "config.load": { "id": "config.load", "status": "ok", "summary": "config loaded" },
    "auth.credentials": { "id": "auth.credentials", "status": "ok", "summary": "ok" },
    "network.websocket_reachability": { "id": "network.websocket_reachability", "status": "warning", "summary": "ws timeout" }
  }
}
EOF
exit 0
`;

const BAD_CODEX_SH = `#!/usr/bin/env bash
cat <<'EOF'
{
  "schemaVersion": 1,
  "overallStatus": "error",
  "checks": {
    "config.load": { "id": "config.load", "status": "error", "summary": "invalid config.toml" },
    "network.websocket_reachability": { "id": "network.websocket_reachability", "status": "warning", "summary": "ws timeout" }
  }
}
EOF
exit 0
`;

/**
 * Fake ~/.claude/scripts/fleet/fleet-pr-test.sh: records its argv, writes the "PC" runner log (one JSON line from
 * the dry run, like apply-harness-live --json) and prints the same full-log banner as the real sender.
 */
function createFakeFleetPrTest(rootDir, { summary = { platform: 'win32', dryRun: true, links: [] }, exitCode = 0 } = {}) {
  const dir = join(rootDir, 'fake-fleet');
  mkdirSync(dir, { recursive: true });
  const argsFile = join(dir, 'args.txt');
  const laneFile = join(dir, 'lane.txt');
  const logFile = join(dir, 'run-win.log');
  const summaryLine = summary === null ? '' : JSON.stringify(summary);
  const script = join(dir, 'fleet-pr-test.sh');
  writeExecutable(script, [
    '#!/usr/bin/env bash',
    `printf '%s\n' "$@" > ${JSON.stringify(argsFile)}`,
    `printf '%s\n' "\${FLEET_PR_TEST_LANE:-unset}" > ${JSON.stringify(laneFile)}`,
    `{ echo '[win-pr-test] 运行：node sync/apply-harness-live.mjs --dry-run'; printf '%s\n' ${JSON.stringify(summaryLine)}; echo '[win-pr-test] done'; } > ${JSON.stringify(logFile)}`,
    `echo "fleet-pr-test: 提交 abc，目标 win"`,
    `echo "===== win（完整日志：${logFile}）====="`,
    `tail -n 40 ${JSON.stringify(logFile)}`,
    `exit ${exitCode}`,
    '',
  ].join('\n'));
  return { script, argsFile, laneFile, logFile };
}

/**
 * Create a lightweight git fixture repository simulating PraiseZhu/ai-workspace
 * with a deterministic stub sync/apply-harness-live.mjs so unit tests run fast and
 * independently of the real machine environment.
 */
function createMockAiWorkspaceRepo(rootDir, {
  baseModel = 'gpt-6.2-sol',
  prApplyOverride = null,
  prFiles = [],
  baseFiles = [],
} = {}) {
  const repoDir = join(rootDir, 'mock-ai-workspace');
  mkdirSync(join(repoDir, 'sync'), { recursive: true });
  mkdirSync(join(repoDir, 'codex'), { recursive: true });
  mkdirSync(join(repoDir, 'global-rules'), { recursive: true });
  mkdirSync(join(repoDir, 'claude', 'scripts'), { recursive: true });

  const defaultApplyScript = `#!/usr/bin/env node
import { copyFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = process.env.HOME;
const aiAgentDir = join(home, 'AI-Agent');
const claudeDir = join(home, '.claude');
const codexDir = join(home, '.codex');
mkdirSync(join(claudeDir, 'scripts'), { recursive: true });
mkdirSync(codexDir, { recursive: true });
mkdirSync(aiAgentDir, { recursive: true });

const shared = JSON.parse(readFileSync(join(repoRoot, 'codex', 'config.shared.json'), 'utf8'));
writeFileSync(join(codexDir, 'config.toml'), 'model = ' + JSON.stringify(shared.topLevel.model) + '\\n\\n[features]\\nhooks = true\\n');

let claudeFilesUpdated = 0;
const srcScripts = join(repoRoot, 'claude', 'scripts');
if (existsSync(srcScripts)) {
  for (const name of readdirSync(srcScripts)) {
    const src = join(srcScripts, name);
    const dst = join(claudeDir, 'scripts', name);
    copyFileSync(src, dst);
    claudeFilesUpdated += 1;
  }
}

let agentsSkillLinks = 0;
const links = [];
const projectSkillsDir = join(aiAgentDir, 'Claude', 'projects', 'Project ClaudeHome', 'skills');
if (existsSync(projectSkillsDir)) {
  const claudeActive = join(aiAgentDir, 'Claude', 'capabilities', 'source', 'skills', 'claude-active');
  mkdirSync(dirname(claudeActive), { recursive: true });
  symlinkSync(projectSkillsDir, claudeActive);
  symlinkSync(claudeActive, join(claudeDir, 'skills'));
  links.push({ action: 'linked', linkPath: claudeActive, targetPath: projectSkillsDir });
  links.push({ action: 'linked', linkPath: join(claudeDir, 'skills'), targetPath: claudeActive });
  for (const d of readdirSync(projectSkillsDir, { withFileTypes: true })) {
    if (d.isDirectory() && !d.name.startsWith('.')) agentsSkillLinks += 1;
  }
}

const globalRulesCount = existsSync(join(repoRoot, 'global-rules')) ? readdirSync(join(repoRoot, 'global-rules')).length : 0;
console.log(JSON.stringify({
  platform: process.platform,
  aiAgentDir,
  repoRoot,
  dryRun: false,
  skeletonUpdated: 1,
  globalRulesUpdated: globalRulesCount,
  links,
  claudeFilesUpdated,
  claudeSettingsChanged: true,
  codexConfigChanged: true,
  piSettingsChanged: true,
  geminiConfigChanged: true,
  geminiSkillsChanged: true,
  agentsSkillLinks,
  modelGroups: { device: 'm3max', action: 'skipped-no-cindy-data', routes: 9 },
}));
`;

  writeFileSync(
    join(repoDir, 'codex', 'config.shared.json'),
    JSON.stringify({ topLevel: { model: baseModel }, features: { hooks: true } }, null, 2),
  );
  writeFileSync(join(repoDir, 'global-rules', 'base.md'), '# base\n');
  writeExecutable(join(repoDir, 'sync', 'apply-harness-live.mjs'), defaultApplyScript, 0o755);
  for (const f of baseFiles) {
    const full = join(repoDir, f.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, f.content, 'utf8');
  }

  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'base']);

  git(repoDir, ['checkout', '-b', 'pr-branch']);
  if (prApplyOverride) {
    writeExecutable(join(repoDir, 'sync', 'apply-harness-live.mjs'), prApplyOverride, 0o755);
  }
  for (const f of prFiles) {
    const full = join(repoDir, f.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, f.content, 'utf8');
    if (typeof f.mode === 'number') chmodSync(full, f.mode);
  }
  if (prApplyOverride || prFiles.length > 0) {
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'pr change']);
  }

  return repoDir;
}

test('SC5: CLI --help exits 0 and prints usage; invalid args exit 2', () => {
  const helpRes = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--repo-dir/);
  assert.match(helpRes.stdout, /--kind/);
  assert.match(helpRes.stdout, /--base/);
  assert.match(helpRes.stdout, /--json/);
  assert.match(helpRes.stdout, /G1/);
  assert.match(helpRes.stdout, /G5/);

  assert.throws(() => parseArgs(['--kind', 'unknown-repo']), /Invalid --kind/);
  const badRes = spawnSync(process.execPath, [SCRIPT_PATH, '--kind', 'unknown-repo'], { encoding: 'utf8' });
  assert.equal(badRes.status, 2);
});

test('G2 rejects keychain failures without copying diagnostic details into the report', () => {
  for (const warning of ['macOS Keychain is not writable (private-detail)', 'A default keychain could not be found.', 'SecKeychainCopyDefault: -25307']) {
    const verdict = evaluateClaudeDoctorOutput('Claude Code doctor\n- ' + warning);
    assert.equal(verdict.status, 'fail');
    assert.match(verdict.reason, /钥匙串/);
    assert.doesNotMatch(JSON.stringify(verdict), /private-detail/);
  }
});

test('G2 unit (SC3/SC4): evaluateClaudeDoctorOutput fails on permission rule marker even with ANSI and ignores exit code', () => {
  const ok = evaluateClaudeDoctorOutput('Claude Code doctor\n5 warnings found\n- Keychain warning\n');
  assert.equal(ok.status, 'pass');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.issues, []);

  const badText = [
    'Claude Code doctor',
    `\u001b[33m${CLAUDE_PERMISSION_RULE_MARKER}\u001b[0m`,
    '- Permission allow rule (~/.claude/settings.json): Write(/.claude/**) is not matched',
    '',
    'Remote Control',
  ].join('\n');
  const bad = evaluateClaudeDoctorOutput(badText);
  assert.equal(bad.status, 'fail');
  assert.equal(bad.ok, false);
  assert.equal(bad.issues.length, 2);
  assert.match(bad.issues[0], /Permission rules that may not work as written/);
  assert.match(bad.issues[1], /Write\(\/\.claude\/\*\*\)/);

  const empty = evaluateClaudeDoctorOutput('   \n');
  assert.equal(empty.status, 'fail');
});

test('G3 unit (SC3): evaluateCodexDoctorOutput ignores network.*, fails non-network failures, and requires top-level model', () => {
  const validToml = 'model = "gpt-6.2-sol"\napproval_policy = "never"\n\n[features]\nhooks = true\n';
  const goodDoctor = {
    overallStatus: 'warning',
    checks: {
      'config.load': { id: 'config.load', status: 'ok', summary: 'config loaded' },
      'network.websocket_reachability': { id: 'network.websocket_reachability', status: 'warning', summary: 'ws failed' },
    },
  };
  const pass = evaluateCodexDoctorOutput(goodDoctor, {
    configTomlText: validToml,
    expectedModel: 'gpt-6.2-sol',
  });
  assert.equal(pass.status, 'pass');
  assert.equal(pass.topLevelModel, 'gpt-6.2-sol');
  assert.deepEqual(pass.ignoredNetworkChecks, ['network.websocket_reachability']);

  // Non-network failure must fail G3
  const badDoctor = {
    overallStatus: 'error',
    checks: {
      'config.load': { id: 'config.load', status: 'error', summary: 'bad toml' },
      'network.websocket_reachability': { id: 'network.websocket_reachability', status: 'warning', summary: 'ws failed' },
    },
  };
  const failCheck = evaluateCodexDoctorOutput(badDoctor, {
    configTomlText: validToml,
    expectedModel: 'gpt-6.2-sol',
  });
  assert.equal(failCheck.status, 'fail');
  assert.equal(failCheck.nonNetworkFailures.length, 1);
  assert.equal(failCheck.nonNetworkFailures[0].id, 'config.load');

  // model placed under [features] instead of top-level (#112 regression) must fail G3
  const nestedModelToml = 'approval_policy = "never"\n\n[features]\nmodel = "gpt-6.2-sol"\nhooks = true\n';
  const extracted = extractTomlTopLevelString(nestedModelToml, 'model');
  assert.equal(extracted.ok, true);
  assert.equal(extracted.found, false);

  const failNested = evaluateCodexDoctorOutput(goodDoctor, {
    configTomlText: nestedModelToml,
    expectedModel: 'gpt-6.2-sol',
  });
  assert.equal(failNested.status, 'fail');
  assert.match(failNested.reason, /顶层缺少 model/);

  // Wrong top-level model must fail
  const wrongModel = evaluateCodexDoctorOutput(goodDoctor, {
    configTomlText: 'model = "gpt-5.0"\n',
    expectedModel: 'gpt-6.2-sol',
  });
  assert.equal(wrongModel.status, 'fail');
  assert.match(wrongModel.reason, /期望 "gpt-6\.2-sol"/);
});

test('G1 unit (SC3): evaluateApplyPaths catches paths outside <tmp>/repo and diffNormalizedApplySummary catches unexplained diffs', () => {
  const pathCheck = evaluateApplyPaths(
    {
      aiAgentDir: '/tmp/graybox-1/AI-Agent',
      repoRoot: '/work/repo',
      links: [
        { linkPath: '/tmp/graybox-1/.claude/CLAUDE.md', targetPath: '/work/repo/global-rules/CLAUDE.md' },
        { linkPath: '/Users/realuser/.claude/settings.json', targetPath: '/tmp/graybox-1/x' },
      ],
    },
    ['/tmp/graybox-1', '/work/repo'],
  );
  assert.equal(pathCheck.ok, false);
  assert.deepEqual(pathCheck.outsidePaths, ['/Users/realuser/.claude/settings.json']);

  // Unexplained diff: only README.md changed, but claudeFilesUpdated changed
  const baseJson = {
    aiAgentDir: '/tmp/base/AI-Agent',
    repoRoot: '/tmp/base-repo',
    claudeFilesUpdated: 10,
    globalRulesUpdated: 5,
  };
  const prJson = {
    aiAgentDir: '/tmp/pr/AI-Agent',
    repoRoot: '/work/pr-repo',
    claudeFilesUpdated: 11,
    globalRulesUpdated: 5,
  };
  const badDiff = diffNormalizedApplySummary(baseJson, prJson, {
    baseRoots: { '<TMP_HOME>': '/tmp/base', '<REPO_ROOT>': '/tmp/base-repo' },
    prRoots: { '<TMP_HOME>': '/tmp/pr', '<REPO_ROOT>': '/work/pr-repo' },
    changedFiles: ['README.md'],
    kind: 'ai-workspace',
  });
  assert.equal(badDiff.ok, false);
  assert.equal(badDiff.unexplainedDiffs.length, 1);
  assert.equal(badDiff.unexplainedDiffs[0].path, 'claudeFilesUpdated');

  // Explained diff: claude/scripts/new.sh changed -> claudeFilesUpdated diff is allowed
  const okDiff = diffNormalizedApplySummary(baseJson, prJson, {
    baseRoots: { '<TMP_HOME>': '/tmp/base', '<REPO_ROOT>': '/tmp/base-repo' },
    prRoots: { '<TMP_HOME>': '/tmp/pr', '<REPO_ROOT>': '/work/pr-repo' },
    changedFiles: ['claude/scripts/new.sh'],
    kind: 'ai-workspace',
  });
  assert.equal(okDiff.ok, true);
  assert.deepEqual(okDiff.unexplainedDiffs, []);
});

test('G2 macOS isolates doctor writes and cleanup, including when permissions fail', { skip: process.platform !== 'darwin' }, (t) => {
  const root = makeTempDir(t);
  const repoDir = createMockAiWorkspaceRepo(root, { prFiles: [{ path: 'global-rules/note.md', content: '# note' }] });
  const escaped = join(root, 'escaped');
  for (const [body, expected] of [[GOOD_CLAUDE_SH, 'pass'], [BAD_CLAUDE_EXIT0_SH, 'fail']]) {
    const fake = createFakeToolBin(root, {
      claudeBody: `#!/bin/sh
set -e
test "$1" = doctor
test "$CLAUDE_CONFIG_DIR" = "$HOME/.claude"
echo 'add-generic-password -U -a "tester" -s "Claude Code-doctor-probe" -X "70726f6265"' | security -i
security delete-generic-password -a tester -s "Claude Code-doctor-probe"
${body}`,
      codexBody: GOOD_CODEX_SH,
    });
    // A regression reaches this sentinel instead of the system keychain.
    writeExecutable(join(fake.binDir, 'security'), '#!/bin/sh\n: > "$ESCAPED"\nexit 1\n');
    const report = runWorkbenchGraybox({
      repoDir, base: 'main', claudeBin: fake.claudeBin, codexBin: fake.codexBin,
      env: { ...process.env, PATH: `${fake.binDir}:${process.env.PATH}`, ESCAPED: escaped },
    });
    assert.equal(existsSync(escaped), false);
    assert.equal(report.checks.G2.status, expected);
    assert.equal(report.checks.G2.details.keychainProbe, 'isolated');
    if (expected === 'fail') assert.match(report.checks.G2.reason, /Permission rules/);
  }
});

test('G2 macOS fails closed if the sandbox cannot launch doctor', { skip: process.platform !== 'darwin' }, (t) => {
  const root = makeTempDir(t);
  const repoDir = createMockAiWorkspaceRepo(root, { prFiles: [{ path: 'global-rules/note.md', content: '# note' }] });
  const fake = createFakeToolBin(root, { claudeBody: GOOD_CLAUDE_SH, codexBody: GOOD_CODEX_SH });
  const { checks } = runWorkbenchGraybox({
    repoDir, base: 'main', claudeBin: join(root, 'missing-doctor'), codexBin: fake.codexBin,
  });
  assert.equal(checks.G2.status, 'fail');
  assert.match(checks.G2.reason, /执行失败/);
});

test('G2 macOS real Claude doctor uses the isolated probe', {
  skip: process.platform !== 'darwin' || !process.env.GRAYBOX_TEST_CLAUDE,
}, (t) => {
  const root = makeTempDir(t);
  const repoDir = createMockAiWorkspaceRepo(root, { prFiles: [{ path: 'global-rules/note.md', content: '# note' }] });
  const fake = createFakeToolBin(root, { claudeBody: GOOD_CLAUDE_SH, codexBody: GOOD_CODEX_SH });
  const escaped = join(root, 'escaped');
  writeExecutable(join(fake.binDir, 'security'), '#!/bin/sh\n: > "$ESCAPED"\nexit 1\n');
  const { checks } = runWorkbenchGraybox({
    repoDir, base: 'main', claudeBin: process.env.GRAYBOX_TEST_CLAUDE, codexBin: fake.codexBin,
    env: {
      HOME: root, TMPDIR: root, USER: 'tester', PATH: `${fake.binDir}:${process.env.PATH}`,
      ESCAPED: escaped, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    },
  });
  assert.equal(existsSync(escaped), false);
  assert.equal(checks.G2.status, 'pass', checks.G2.reason);
  assert.equal(checks.G2.details.exitCode, 0);
  assert.equal(checks.G2.details.keychainProbe, 'isolated');
});

test('CLI 通过管道完整输出超过 64 KiB 的 JSON 报告', (t) => {
  const root = makeTempDir(t);
  const prFiles = Array.from({ length: 512 }, (_, i) => ({
    path: `docs/${'a'.repeat(160)}-${i}.md`, content: 'note',
  }));
  const repoDir = createMockAiWorkspaceRepo(root, { prFiles });
  const fake = createFakeToolBin(root, { claudeBody: GOOD_CLAUDE_SH, codexBody: GOOD_CODEX_SH });
  const output = execFileSync(process.execPath,
    [SCRIPT_PATH, '--repo-dir', repoDir, '--kind', 'ai-workspace', '--base', 'main', '--json'],
    { env: { ...process.env, PATH: `${fake.binDir}:${process.env.PATH}` }, timeout: 30000 },
  );
  assert.ok(output.length > 65536, `仅收到 ${output.length} 字节`);
  const report = JSON.parse(output.toString('utf8'));
  assert.equal(report.ok, true);
  assert.equal(report.checks.G1.details.changedFiles.length, prFiles.length);
});

test('SC3/SC4 CLI integration: fake claude doctor exiting 0 with permission warning fails G2 and CLI exits 1', (t) => {
  const root = makeTempDir(t);
  const repoDir = createMockAiWorkspaceRepo(root, {
    prFiles: [{ path: 'global-rules/note.md', content: '# note\n' }],
  });
  const fake = createFakeToolBin(root, {
    claudeBody: BAD_CLAUDE_EXIT0_SH,
    codexBody: GOOD_CODEX_SH,
  });

  const cliRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--repo-dir', repoDir, '--kind', 'ai-workspace', '--base', 'main', '--json'],
    {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fake.binDir}:${process.env.PATH}` },
    },
  );
  assert.equal(cliRes.status, 1);
  const report = JSON.parse(cliRes.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.checks.G1.status, 'pass');
  assert.equal(report.checks.G2.status, 'fail');
  assert.equal(report.checks.G2.details.exitCode, 0);
  assert.match(report.checks.G2.reason, /Permission rules that may not work as written/);
  assert.equal(report.checks.G3.status, 'pass');
  assert.equal(report.checks.G4.status, 'skip');
  assert.equal(report.checks.G5.status, 'pass');
  assert.equal(report.checks.G6.status, 'skip');
  assert.match(report.checks.G6.reason, /PR 没改到 sync\/、codex\/、gemini\/、pi\/ 或 claude\/settings\*/);
});

test('SC3 CLI integration: fake codex doctor non-network failure fails G3', (t) => {
  const root = makeTempDir(t);
  const repoDir = createMockAiWorkspaceRepo(root, {
    prFiles: [{ path: 'global-rules/note.md', content: '# note\n' }],
  });
  const fake = createFakeToolBin(root, {
    claudeBody: GOOD_CLAUDE_SH,
    codexBody: BAD_CODEX_SH,
  });

  const report = runWorkbenchGraybox({
    repoDir,
    kind: 'ai-workspace',
    base: 'main',
    claudeBin: fake.claudeBin,
    codexBin: fake.codexBin,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.G1.status, 'pass');
  assert.equal(report.checks.G2.status, 'pass');
  assert.equal(report.checks.G3.status, 'fail');
  assert.equal(report.checks.G3.details.nonNetworkFailures[0].id, 'config.load');
});

test('SC3 CLI integration: config.toml model not at top level fails G3', (t) => {
  const root = makeTempDir(t);
  const badTomlApply = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = process.env.HOME;
mkdirSync(join(home, '.codex'), { recursive: true });
writeFileSync(join(home, '.codex', 'config.toml'), '[features]\\nmodel = "gpt-6.2-sol"\\nhooks = true\\n');
console.log(JSON.stringify({ platform: process.platform, aiAgentDir: join(home, 'AI-Agent'), repoRoot, dryRun: false, skeletonUpdated: 1, globalRulesUpdated: 1, links: [], claudeFilesUpdated: 0, claudeSettingsChanged: true, codexConfigChanged: true, piSettingsChanged: true, geminiConfigChanged: true, geminiSkillsChanged: true, agentsSkillLinks: 0, modelGroups: { device: 'm3max', action: 'skipped-no-cindy-data', routes: 9 } }));
`;
  const repoDir = createMockAiWorkspaceRepo(root, { prApplyOverride: badTomlApply });
  const fake = createFakeToolBin(root, {
    claudeBody: GOOD_CLAUDE_SH,
    codexBody: GOOD_CODEX_SH,
  });

  const report = runWorkbenchGraybox({
    repoDir,
    kind: 'ai-workspace',
    base: 'main',
    claudeBin: fake.claudeBin,
    codexBin: fake.codexBin,
    fleetPrTestScript: createFakeFleetPrTest(root).script,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.G3.status, 'fail');
  assert.match(report.checks.G3.reason, /顶层缺少 model/);
});

test('SC3 CLI integration: G1 fails on absolute path outside <tmp>/repo', (t) => {
  const root = makeTempDir(t);
  const leakyApply = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = process.env.HOME;
mkdirSync(join(home, '.codex'), { recursive: true });
writeFileSync(join(home, '.codex', 'config.toml'), 'model = "gpt-6.2-sol"\\n');
console.log(JSON.stringify({
  platform: process.platform,
  aiAgentDir: join(home, 'AI-Agent'),
  repoRoot,
  dryRun: false,
  skeletonUpdated: 1,
  globalRulesUpdated: 1,
  links: [{ action: 'linked', linkPath: '/etc/leaked-outside-tmp', targetPath: join(home, 'AI-Agent') }],
  claudeFilesUpdated: 0,
  claudeSettingsChanged: true,
  codexConfigChanged: true,
  piSettingsChanged: true,
  geminiConfigChanged: true,
  geminiSkillsChanged: true,
  agentsSkillLinks: 0,
  modelGroups: { device: 'm3max', action: 'skipped-no-cindy-data', routes: 9 },
}));
`;
  const repoDir = createMockAiWorkspaceRepo(root, { prApplyOverride: leakyApply });
  const fake = createFakeToolBin(root, {
    claudeBody: GOOD_CLAUDE_SH,
    codexBody: GOOD_CODEX_SH,
  });

  const report = runWorkbenchGraybox({
    repoDir,
    kind: 'ai-workspace',
    base: 'main',
    claudeBin: fake.claudeBin,
    codexBin: fake.codexBin,
    fleetPrTestScript: createFakeFleetPrTest(root).script,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.G1.status, 'fail');
  assert.ok(report.checks.G1.details.outsidePathCount >= 1);
  assert.ok(report.checks.G1.details.outsidePaths.includes('/etc/leaked-outside-tmp'));
});

test('SC3 G5: missing execute bit fails; script without --help is syntax-checked only and NEVER executed', (t) => {
  const root = makeTempDir(t);
  const sentinelFile = join(root, 'MUST_NOT_BE_CREATED.txt');

  // 1) Missing execute bit -> FAIL
  const repoNoExec = createMockAiWorkspaceRepo(root, {
    prFiles: [
      {
        path: 'claude/scripts/missing-exec.sh',
        content: '#!/usr/bin/env bash\nif [[ "${1:-}" == "--help" ]]; then echo "usage"; exit 0; fi\n',
        mode: 0o644,
      },
    ],
  });
  const fake = createFakeToolBin(root, {
    claudeBody: GOOD_CLAUDE_SH,
    codexBody: GOOD_CODEX_SH,
  });
  const failExecReport = runWorkbenchGraybox({
    repoDir: repoNoExec,
    kind: 'ai-workspace',
    base: 'main',
    claudeBin: fake.claudeBin,
    codexBin: fake.codexBin,
  });
  assert.equal(failExecReport.ok, false);
  assert.equal(failExecReport.checks.G5.status, 'fail');
  assert.match(failExecReport.checks.G5.reason, /缺少执行位/);

  // 2) Script with +x but NO --help handler -> syntax-checked ONLY, NEVER executed!
  //    Also include a script WITH --help to confirm help-smoke runs from installed <tmp> path.
  const root2 = makeTempDir(t, 'graybox-g5-');
  const repoNoHelp = createMockAiWorkspaceRepo(root2, {
    prFiles: [
      {
        path: 'claude/scripts/side-effect-no-help.sh',
        content: [
          '#!/usr/bin/env bash',
          '# comment mentioning --help should not trick detector',
          `echo "EXECUTED" > ${JSON.stringify(sentinelFile)}`,
          'exit 0',
          '',
        ].join('\n'),
        mode: 0o755,
      },
      {
        path: 'claude/scripts/with-help.mjs',
        content: [
          '#!/usr/bin/env node',
          "if (process.argv.includes('--help')) {",
          "  console.log('Usage: with-help [options]');",
          '  process.exit(0);',
          '}',
          'process.exit(1);',
          '',
        ].join('\n'),
        mode: 0o755,
      },
    ],
  });
  assert.equal(hasHelpHandler('#!/usr/bin/env bash\n# mentions --help in comment\necho hi\n'), false);
  assert.equal(hasHelpHandler('#!/usr/bin/env node\nif (argv.includes("--help")) console.log("ok");\n'), true);

  const g5Report = runWorkbenchGraybox({
    repoDir: repoNoHelp,
    kind: 'ai-workspace',
    base: 'main',
    claudeBin: fake.claudeBin,
    codexBin: fake.codexBin,
  });
  assert.equal(g5Report.ok, true);
  assert.equal(g5Report.checks.G5.status, 'pass');
  assert.equal(existsSync(sentinelFile), false, 'script without --help must NOT be executed');

  const noHelpEntry = g5Report.checks.G5.details.checked.find((c) => c.file === 'claude/scripts/side-effect-no-help.sh');
  const withHelpEntry = g5Report.checks.G5.details.checked.find((c) => c.file === 'claude/scripts/with-help.mjs');
  assert.equal(noHelpEntry.mode, 'syntax-check');
  assert.equal(noHelpEntry.syntaxCmd, 'bash -n');
  assert.equal(withHelpEntry.mode, 'help-smoke');
  assert.equal(withHelpEntry.viaInstalled, true);
  assert.equal(withHelpEntry.status, 'pass');
});

test('skills in this repo: .claude/skills/thread-to-pr resolves into the PR checkout and G5 runs a skill script via the installed link', (t) => {
  const root = makeTempDir(t, 'graybox-skills-');
  const repoDir = createMockAiWorkspaceRepo(root, {
    baseFiles: [{ path: 'skills/thread-to-pr/SKILL.md', content: '# thread-to-pr\n' }],
    prFiles: [{
      path: 'skills/thread-to-pr/scripts/demo-tool.mjs',
      content: "#!/usr/bin/env node\nif (process.argv.includes('--help')) { console.log('demo-tool help'); process.exit(0); }\nprocess.exit(1);\n",
      mode: 0o755,
    }],
  });

  const fake = createFakeToolBin(root, {
    claudeBody: GOOD_CLAUDE_SH,
    codexBody: GOOD_CODEX_SH,
  });

  const report = runWorkbenchGraybox({
    repoDir,
    kind: 'ai-workspace',
    base: 'main',
    claudeBin: fake.claudeBin,
    codexBin: fake.codexBin,
  });
  assert.equal(report.checks.G1.status, 'pass', report.checks.G1.reason);
  assert.equal(report.checks.G1.details.skillLinkCheck.skillName, 'thread-to-pr');
  assert.equal(report.checks.G1.details.skillLinkCheck.insideRepoDir, true);
  assert.equal(report.checks.G2.status, 'pass');
  assert.equal(report.checks.G3.status, 'pass');
  assert.equal(report.checks.G5.status, 'pass');
  assert.equal(report.checks.G5.details.checked[0].viaInstalled, true);
  assert.equal(report.checks.G5.details.checked[0].mode, 'help-smoke');
  assert.equal(report.ok, true);
});

test('--kind accepts only ai-workspace now that the skills repo is merged in', () => {
  assert.throws(() => parseArgs(['--kind', 'project-skills']), /expected "ai-workspace"/);
  assert.throws(() => parseArgs(['--claudehome-dir', '/x']), /Unknown option/);
});

test('SC3 CLI integration: G1 fails on unexplained JSON diff not matching changed files', (t) => {
  const root = makeTempDir(t, 'graybox-unexplained-');
  const repoDir = createMockAiWorkspaceRepo(root, {
    prFiles: [{ path: 'README.md', content: '# readme change only\n' }],
  });
  // Modify an untracked file under claude/scripts/ so PR apply reports claudeFilesUpdated=1
  // while git diff main...HEAD only contains README.md.
  writeFileSync(join(repoDir, 'claude', 'scripts', 'sneaky.txt'), 'unexplained\n', 'utf8');

  const fake = createFakeToolBin(root, {
    claudeBody: GOOD_CLAUDE_SH,
    codexBody: GOOD_CODEX_SH,
  });

  const report = runWorkbenchGraybox({
    repoDir,
    kind: 'ai-workspace',
    base: 'main',
    claudeBin: fake.claudeBin,
    codexBin: fake.codexBin,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.G1.status, 'fail');
  assert.equal(report.checks.G1.details.unexplainedDiffs.length, 1);
  assert.equal(report.checks.G1.details.unexplainedDiffs[0].path, 'claudeFilesUpdated');
});

test('G5 unit: syntax error in non-help script fails without executing it', (t) => {
  const root = makeTempDir(t, 'graybox-g5-syntax-');
  const prHome = join(root, 'home-pr');
  const repoDir = join(root, 'repo');
  mkdirSync(join(prHome, '.codex'), { recursive: true });
  mkdirSync(join(repoDir, 'scripts', 'e2e'), { recursive: true });
  writeExecutable(
    join(repoDir, 'scripts', 'e2e', 'broken.mjs'),
    '#!/usr/bin/env node\nconst x = (;\n',
    0o755,
  );
  const res = runG5EntrySmoke({
    repoDir,
    prHome,
    kind: 'ai-workspace',
    changedFiles: ['scripts/e2e/broken.mjs'],
  });
  assert.equal(res.status, 'fail');
  assert.equal(res.details.checked[0].mode, 'syntax-check');
  assert.equal(res.details.checked[0].syntaxCmd, 'node --check');
});

test('SC5: global-rules/testing-standard.md documents graybox e2e script and new script --help convention', () => {
  const doc = readFileSync(join(REPO_ROOT, 'global-rules', 'testing-standard.md'), 'utf8');
  assert.match(doc, /scripts\/e2e\/workbench-graybox\.mjs/);
  assert.match(doc, /--help/);
});

test('P1-1 regression: G5 fails when a script expected to be installed into <tmp> is missing or broken symlink', (t) => {
  const root = makeTempDir(t, 'graybox-p1-1-');
  const prHome = join(root, 'home-pr');
  const repoDir = join(root, 'repo');
  mkdirSync(join(prHome, '.claude', 'scripts'), { recursive: true });
  mkdirSync(join(repoDir, 'claude', 'scripts'), { recursive: true });

  writeExecutable(
    join(repoDir, 'claude', 'scripts', 'missing-in-home.sh'),
    '#!/usr/bin/env bash\nif [[ "${1:-}" == "--help" ]]; then echo "ok"; exit 0; fi\n',
    0o755,
  );
  // Broken symlink in prHome for a second script
  writeExecutable(
    join(repoDir, 'claude', 'scripts', 'broken-link.sh'),
    '#!/usr/bin/env bash\nif [[ "${1:-}" == "--help" ]]; then echo "ok"; exit 0; fi\n',
    0o755,
  );
  symlinkSync(join(root, 'does-not-exist'), join(prHome, '.claude', 'scripts', 'broken-link.sh'));

  const res = runG5EntrySmoke({
    repoDir,
    prHome,
    kind: 'ai-workspace',
    changedFiles: ['claude/scripts/missing-in-home.sh', 'claude/scripts/broken-link.sh'],
  });
  assert.equal(res.status, 'fail');
  assert.equal(res.details.checked.length, 2);
  assert.equal(res.details.checked[0].mode, 'installed-path');
  assert.equal(res.details.checked[0].status, 'fail');
  assert.equal(res.details.checked[1].mode, 'installed-path');
  assert.equal(res.details.checked[1].status, 'fail');
});

test('P1-2 regression: hasHelpHandler rejects inline comments, Python docstrings, and subcommand --help mentions', () => {
  assert.equal(hasHelpHandler('#!/usr/bin/env bash\nrm -rf /tmp/x # TODO: add --help\n'), false);
  assert.equal(hasHelpHandler('#!/usr/bin/env python3\n"""Does destructive stuff. No --help yet."""\nprint("hi")\n'), false);
  assert.equal(hasHelpHandler('#!/usr/bin/env bash\ngit status --help > /dev/null\necho "see foo --help"\n'), false);
  assert.equal(hasHelpHandler('#!/usr/bin/env node\n/* does not support --help */\nconsole.log("see --help");\n'), false);

  // Genuine handlers must still be recognized
  assert.equal(hasHelpHandler('#!/usr/bin/env bash\ncase "${1:-}" in -h|--help) echo usage; exit 0;; esac\n'), true);
  assert.equal(hasHelpHandler('#!/usr/bin/env bash\ncase "${1:-}" in\n  -h | --help | help | "")\n    echo usage\n    ;;\nesac\n'), true);
  assert.equal(hasHelpHandler('#!/usr/bin/env bash\nif [[ "${1:-}" == "--help" ]]; then echo usage; fi\n'), true);
  assert.equal(hasHelpHandler('#!/usr/bin/env node\nif (process.argv.includes("--help")) console.log("usage");\n'), true);
  assert.equal(hasHelpHandler('#!/usr/bin/env python3\nimport argparse\np = argparse.ArgumentParser()\n'), true);
  assert.equal(hasHelpHandler('#!/usr/bin/env python3\nimport sys\nif "--help" in sys.argv: print("usage")\n'), true);
  assert.equal(
    hasHelpHandler([
      '#!/usr/bin/env python3',
      'def clean(s):',
      "    return s.strip('\"\\'')",
      'def helper():',
      '    """A docstring after escaped single quote."""',
      '    pass',
      'import argparse',
      'p = argparse.ArgumentParser()',
      '',
    ].join('\n')),
    true,
  );
  // Subshell command with --help must NOT match shell case arm
  assert.equal(hasHelpHandler('#!/usr/bin/env bash\n(git status --help)\n'), false);
});

test('P1-3 regression: evaluateApplyPaths catches symlinks escaping <tmp> and .. path traversal', (t) => {
  const root = makeTempDir(t, 'graybox-p1-3-');
  const tmpHome = join(root, 'home-pr');
  const outsideDir = join(root, 'outside');
  mkdirSync(tmpHome, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.txt'), 'nope\n');

  const escapeLink = join(tmpHome, 'escape-link');
  symlinkSync(join(outsideDir, 'secret.txt'), escapeLink);
  const danglingEscape = join(tmpHome, 'dangling-escape');
  symlinkSync(join(outsideDir, 'missing.txt'), danglingEscape);

  const res = evaluateApplyPaths(
    {
      links: [
        { linkPath: escapeLink, targetPath: danglingEscape },
        { linkPath: `${tmpHome}/../../etc/passwd`, targetPath: `${tmpHome}/safe.txt` },
      ],
    },
    [tmpHome],
  );
  assert.equal(res.ok, false);
  assert.equal(res.outsidePaths.length, 3);
  assert.ok(res.outsidePaths.includes(escapeLink));
  assert.ok(res.outsidePaths.includes(danglingEscape));
  assert.ok(res.outsidePaths.includes(`${tmpHome}/../../etc/passwd`));
});

test('P2-1 regression: extractTomlTopLevelString handles 4-5 quote multiline strings & escapes; G3 rejects non-string model even without expectedModel', () => {
  const toml4Quotes = [
    'note = """hello """"',
    'lit = \'\'\'world \'\'\'\'',
    'model = "gpt-6.2-\\u0073ol"',
    '',
    '[features]',
    'hooks = true',
    '',
  ].join('\n');
  const extracted = extractTomlTopLevelString(toml4Quotes, 'model');
  assert.equal(extracted.ok, true);
  assert.equal(extracted.found, true);
  assert.equal(extracted.value, 'gpt-6.2-sol');

  const goodDoctor = {
    checks: { 'config.load': { id: 'config.load', status: 'ok', summary: 'ok' } },
  };
  const nonStringModel = evaluateCodexDoctorOutput(goodDoctor, {
    configTomlText: 'model = 123\n',
  });
  assert.equal(nonStringModel.status, 'fail');
  assert.match(nonStringModel.reason, /必须为非空字符串/);
});

test('P2-3 regression: evaluateClaudeDoctorOutput fails on ANSI-only output; G2 isolates CLAUDE_CONFIG_DIR', (t) => {
  const ansiOnly = evaluateClaudeDoctorOutput('\u001b[32m   \u001b[0m\u001b]0;title\u0007\n');
  assert.equal(ansiOnly.status, 'fail');
  assert.match(ansiOnly.reason, /输出为空/);

  const root = makeTempDir(t, 'graybox-p2-3-');
  const repoDir = createMockAiWorkspaceRepo(root);
  const fake = createFakeToolBin(root, {
    claudeBody: [
      '#!/usr/bin/env bash',
      'if [[ "${CLAUDE_CONFIG_DIR:-}" != "${HOME}/.claude" ]]; then',
      '  echo "Permission rules that may not work as written"',
      '  echo "- leaked CLAUDE_CONFIG_DIR=${CLAUDE_CONFIG_DIR:-unset}"',
      'else',
      '  echo "Claude Code doctor OK"',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    codexBody: GOOD_CODEX_SH,
  });

  const report = runWorkbenchGraybox({
    repoDir,
    kind: 'ai-workspace',
    base: 'main',
    claudeBin: fake.claudeBin,
    codexBin: fake.codexBin,
    env: { ...process.env, CLAUDE_CONFIG_DIR: '/should/not/leak/.claude' },
  });
  assert.equal(report.ok, true);
  assert.equal(report.checks.G2.status, 'pass');
});

test('G3 updates.status rule (ask_lead 41bd51dc3330d866): allows warning with locally-consistent summary and HTTP non-2xx/network probe error, rejects all negative cases', () => {
  const validToml = 'model = "gpt-6.2-sol"\n';
  const baseChecks = {
    'config.load': { id: 'config.load', status: 'ok', summary: 'config loaded' },
  };

  // Positive cases: warning + exact summary + HTTP non-2xx or explicit network errors
  for (const probe of [
    'HTTP 403 Forbidden',
    'request timed out',
    'dns lookup failed',
    'getaddrinfo ENOTFOUND api.github.com',
  ]) {
    const allowed = evaluateCodexDoctorOutput(
      {
        overallStatus: 'warning',
        checks: {
          ...baseChecks,
          'updates.status': {
            id: 'updates.status',
            status: 'warning',
            summary: 'update configuration is locally consistent',
            details: { 'latest version probe': probe },
          },
        },
      },
      { configTomlText: validToml, expectedModel: 'gpt-6.2-sol' },
    );
    assert.equal(allowed.status, 'pass', `expected pass for probe "${probe}"`);
    assert.ok(allowed.ignoredNetworkChecks.includes('updates.status'));
    assert.deepEqual(allowed.ignoredUpdateProbes, [{ id: 'updates.status', probe }]);
    assert.ok(allowed.reason.includes(probe));
  }

  // Negative 1: status is error with HTTP 403 -> fail
  const negStatusError = evaluateCodexDoctorOutput(
    {
      overallStatus: 'error',
      checks: {
        ...baseChecks,
        'updates.status': {
          id: 'updates.status',
          status: 'error',
          summary: 'update configuration is locally consistent',
          details: { 'latest version probe': 'HTTP 403 Forbidden' },
        },
      },
    },
    { configTomlText: validToml, expectedModel: 'gpt-6.2-sol' },
  );
  assert.equal(negStatusError.status, 'fail');
  assert.equal(negStatusError.nonNetworkFailures[0].id, 'updates.status');

  // Negative 2: status is warning but summary differs -> fail
  const negDiffSummary = evaluateCodexDoctorOutput(
    {
      overallStatus: 'warning',
      checks: {
        ...baseChecks,
        'updates.status': {
          id: 'updates.status',
          status: 'warning',
          summary: 'update configuration has conflicting local settings',
          details: { 'latest version probe': 'HTTP 403 Forbidden' },
        },
      },
    },
    { configTomlText: validToml, expectedModel: 'gpt-6.2-sol' },
  );
  assert.equal(negDiffSummary.status, 'fail');
  assert.equal(negDiffSummary.nonNetworkFailures[0].id, 'updates.status');

  // Negative 3: status is warning, exact summary, but probe is NOT a network/non-2xx error -> fail
  for (const normalProbe of [
    'HTTP 200 OK (newer version available)',
    'dns resolved, version 0.99.0 available',
    'ok (network reachable, update 0.99.0 available)',
  ]) {
    const negNormal = evaluateCodexDoctorOutput(
      {
        overallStatus: 'warning',
        checks: {
          ...baseChecks,
          'updates.status': {
            id: 'updates.status',
            status: 'warning',
            summary: 'update configuration is locally consistent',
            details: { 'latest version probe': normalProbe },
          },
        },
      },
      { configTomlText: validToml, expectedModel: 'gpt-6.2-sol' },
    );
    assert.equal(negNormal.status, 'fail', `expected fail for normal probe "${normalProbe}"`);
    assert.equal(negNormal.nonNetworkFailures[0].id, 'updates.status');
  }
});

test('R1-fix P1: hasHelpHandler rejects strings/heredocs/multiline args and G5 syntax-checks without executing', (t) => {
  // 3 negative patterns from single-review R1
  const echoSingleQuote = "#!/usr/bin/env bash\necho \"use '--help' in terminal\"\n";
  const heredocCase = "#!/usr/bin/env bash\ncat <<'EOF'\n  --help) show usage ;;\nEOF\n";
  const usageBracket = "#!/usr/bin/env bash\necho \"Usage: foo [flag=--help]\"\n";
  const multilineCall = "#!/usr/bin/env node\nfn(\n  '--help')\n";

  assert.equal(hasHelpHandler(echoSingleQuote), false);
  assert.equal(hasHelpHandler(heredocCase), false);
  assert.equal(hasHelpHandler(usageBracket), false);
  assert.equal(hasHelpHandler(multilineCall), false);

  // G5 entry layer must NEVER execute scripts containing those patterns
  const root = makeTempDir(t, 'graybox-r1-g5-');
  const prHome = join(root, 'home-pr');
  const repoDir = join(root, 'repo');
  const sentinel = join(root, 'SHOULD_NOT_RUN.txt');
  mkdirSync(join(prHome, 'scripts'), { recursive: true });
  mkdirSync(join(repoDir, 'scripts', 'e2e'), { recursive: true });

  writeExecutable(
    join(repoDir, 'scripts', 'e2e', 'danger-strings.sh'),
    [
      '#!/usr/bin/env bash',
      `echo "RAN" > ${JSON.stringify(sentinel)}`,
      'echo "use \'--help\' in terminal"',
      'echo "Usage: foo [flag=--help]"',
      "cat <<'EOF'",
      '  --help) show usage ;;',
      'EOF',
      '',
    ].join('\n'),
    0o755,
  );

  const res = runG5EntrySmoke({
    repoDir,
    prHome,
    kind: 'ai-workspace',
    changedFiles: ['scripts/e2e/danger-strings.sh'],
  });
  assert.equal(res.status, 'pass');
  assert.equal(res.details.checked[0].mode, 'syntax-check');
  assert.equal(res.details.checked[0].syntaxCmd, 'bash -n');
  assert.equal(existsSync(sentinel), false, 'script with --help only in strings/heredoc must NEVER be executed');
});

test('R1-fix P2: evaluateApplyPaths blocks outside symlink->repo and escaped-parent non-existent/dangling paths, allows valid tmpHome->repo symlink', (t) => {
  const root = makeTempDir(t, 'graybox-r1-g1-');
  const tmpHome = join(root, 'home-pr');
  const repoDir = join(root, 'repo');
  const outsideDir = join(root, 'outside');
  mkdirSync(join(tmpHome, '.claude'), { recursive: true });
  mkdirSync(join(repoDir, 'global-rules'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(repoDir, 'global-rules', 'f.md'), '# rule\n');

  // (a) Outside symlink pointing back into repo -> MUST fail
  const outsideLinkToRepo = join(outsideDir, 'CLAUDE.md');
  symlinkSync(join(repoDir, 'global-rules', 'f.md'), outsideLinkToRepo);

  // (b) Escaped parent symlink under tmpHome pointing outside, with non-existent child & relative dangling symlink -> MUST fail
  const escapedParent = join(tmpHome, 'esc');
  symlinkSync(outsideDir, escapedParent);
  const nonExistentUnderEsc = join(escapedParent, 'gone.json');
  const relDanglingUnderEsc = join(outsideDir, 'rel-dangling');
  symlinkSync('missing-target.txt', relDanglingUnderEsc);
  const relDanglingViaTmp = join(escapedParent, 'rel-dangling');

  // Chained dangling symlink inside tmpHome ending outside -> MUST fail
  const linkB = join(tmpHome, 'linkB');
  const linkA = join(tmpHome, 'linkA');
  symlinkSync(join(outsideDir, 'missing.txt'), linkB);
  symlinkSync(linkB, linkA);

  const failRes = evaluateApplyPaths(
    {
      links: [
        { linkPath: outsideLinkToRepo, targetPath: join(repoDir, 'global-rules', 'f.md') },
        { linkPath: nonExistentUnderEsc, targetPath: relDanglingViaTmp },
        { linkPath: linkA, targetPath: join(tmpHome, '.claude', 'ok.md') },
      ],
    },
    [tmpHome, repoDir],
  );
  assert.equal(failRes.ok, false);
  assert.ok(failRes.outsidePaths.includes(outsideLinkToRepo));
  assert.ok(failRes.outsidePaths.includes(nonExistentUnderEsc));
  assert.ok(failRes.outsidePaths.includes(relDanglingViaTmp));
  assert.ok(failRes.outsidePaths.includes(linkA));

  // Positive: valid symlink inside tmpHome pointing into repo -> MUST pass
  const validLink = join(tmpHome, '.claude', 'CLAUDE.md');
  symlinkSync(join(repoDir, 'global-rules', 'f.md'), validLink);
  const passRes = evaluateApplyPaths(
    {
      links: [
        { linkPath: validLink, targetPath: join(repoDir, 'global-rules', 'f.md') },
        { linkPath: join(tmpHome, 'future', 'ok.json'), targetPath: join(repoDir, 'global-rules', 'f.md') },
      ],
    },
    [tmpHome, repoDir],
  );
  assert.equal(passRes.ok, true);
  assert.deepEqual(passRes.outsidePaths, []);
});

test('G6 unit (#145 SC3): trigger paths, codexConfigError fails, clean dry run passes, connection failure fails', () => {
  assert.deepEqual(
    g6TriggerFiles([
      'sync/sync-fleet.mjs', 'codex/config.shared.json', 'gemini/x.json', 'pi/settings.shared.json',
      'claude/settings.shared.json', 'claude/settingsX.md', 'claude/scripts/a.sh', 'README.md', 'scripts/sync/x.mjs',
    ]),
    ['sync/sync-fleet.mjs', 'codex/config.shared.json', 'gemini/x.json', 'pi/settings.shared.json', 'claude/settings.shared.json', 'claude/settingsX.md'],
  );
  const clean = JSON.stringify({ platform: 'win32', dryRun: true, links: [] });
  const bad = JSON.stringify({ platform: 'win32', dryRun: true, codexConfigError: 'line 3: model must be a string' });
  assert.equal(evaluateG6Result({ exitCode: 0, logText: `[win-pr-test] start\n${clean}\n[win-pr-test] PASS\n` }).status, 'pass');
  const fail = evaluateG6Result({ exitCode: 0, logText: `${bad}\r\n[win-pr-test] PASS\r\n` });
  assert.equal(fail.status, 'fail');
  assert.match(fail.reason, /codexConfigError：line 3: model must be a string/);
  assert.equal(evaluateG6Result({ exitCode: 1, logText: bad }).status, 'fail');
  const unreachable = evaluateG6Result({ exitCode: 3, stdout: '连不上 praise-win-bash' });
  assert.equal(unreachable.status, 'fail');
  assert.match(unreachable.reason, /退出码 3/);
  assert.match(evaluateG6Result({ exitCode: 0, logText: '[win-pr-test] PASS' }).reason, /没找到空跑装配的 JSON/);
  assert.equal(evaluateG6Result({ exitCode: 0, logText: JSON.stringify({ dryRun: false }) }).status, 'fail');
});

test('G6 integration (#145 SC3): PR touching sync/ runs fleet-pr-test.sh on the PC with the PR head and dry-run command', (t) => {
  for (const [name, summary, expected] of [
    ['clean', { platform: 'win32', dryRun: true, links: [] }, 'pass'],
    ['codexConfigError', { platform: 'win32', dryRun: true, codexConfigError: 'model is not top-level' }, 'fail'],
  ]) {
    const root = makeTempDir(t, 'graybox-g6-');
    const repoDir = createMockAiWorkspaceRepo(root, {
      prFiles: [{ path: 'sync/notes.txt', content: 'touch sync\n' }],
    });
    const fake = createFakeToolBin(root, { claudeBody: GOOD_CLAUDE_SH, codexBody: GOOD_CODEX_SH });
    const fleet = createFakeFleetPrTest(root, { summary });
    const report = runWorkbenchGraybox({
      repoDir,
      kind: 'ai-workspace',
      base: 'main',
      claudeBin: fake.claudeBin,
      codexBin: fake.codexBin,
      fleetPrTestScript: fleet.script,
    });
    assert.equal(report.checks.G6.status, expected, name + ': ' + report.checks.G6.reason);
    assert.equal(report.ok, expected === 'pass', name);
    assert.deepEqual(report.checks.G6.details.triggers, ['sync/notes.txt']);
    const head = git(repoDir, ['rev-parse', 'HEAD']).trim();
    assert.deepEqual(readFileSync(fleet.argsFile, 'utf8').trim().split('\n'), [
      'run', 'win', '--repo-dir', realpathSync(repoDir), '--ref', head,
      '--cmd', 'node sync/apply-harness-live.mjs --dry-run --json --device praise-playstation',
      '--timeout', '120',
    ]);
    // #259 SC1: G6 takes the light lane (env var, so an older installed fleet-pr-test.sh just ignores it).
    assert.equal(readFileSync(fleet.laneFile, 'utf8').trim(), 'light');
    assert.equal(report.checks.G6.details.lane, 'light');
  }

  // Not installed: a PR that needs G6 must not silently pass.
  const root = makeTempDir(t, 'graybox-g6-missing-');
  const repoDir = createMockAiWorkspaceRepo(root, { prFiles: [{ path: 'claude/settings.shared.json', content: '{}\n' }] });
  const fake = createFakeToolBin(root, { claudeBody: GOOD_CLAUDE_SH, codexBody: GOOD_CODEX_SH });
  const report = runWorkbenchGraybox({
    repoDir, kind: 'ai-workspace', base: 'main', claudeBin: fake.claudeBin, codexBin: fake.codexBin,
    fleetPrTestScript: join(root, 'missing', 'fleet-pr-test.sh'),
  });
  assert.equal(report.checks.G6.status, 'fail');
  assert.match(report.checks.G6.reason, /找不到 fleet-pr-test\.sh/);
});

test('G6 integration (#145 SC3): PR without trigger paths skips G6 and never calls fleet-pr-test.sh', (t) => {
  const root = makeTempDir(t, 'graybox-g6-skip-');
  const repoDir = createMockAiWorkspaceRepo(root, { prFiles: [{ path: 'global-rules/note.md', content: '# n\n' }] });
  const fake = createFakeToolBin(root, { claudeBody: GOOD_CLAUDE_SH, codexBody: GOOD_CODEX_SH });
  const fleet = createFakeFleetPrTest(root);
  const report = runWorkbenchGraybox({
    repoDir, kind: 'ai-workspace', base: 'main', claudeBin: fake.claudeBin, codexBin: fake.codexBin,
    fleetPrTestScript: fleet.script,
  });
  assert.equal(report.checks.G6.status, 'skip');
  assert.equal(existsSync(fleet.argsFile), false);
});

test('importing the graybox module from node -e does not throw (main guard tolerates a non-file argv[1])', () => {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(SCRIPT_PATH)}); console.log('imported');`, 'not-a-file'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /imported/);
});

test('G6 stays inside the 300 s graybox budget: hung PC send fails fast with a clear reason (lead #145 note 4)', (t) => {
  assert.equal(g6TimeoutMs(0), 200_000);
  assert.equal(g6TimeoutMs(100_000), 180_000);
  assert.equal(g6TimeoutMs(270_000), 30_000);
  const root = makeTempDir(t, 'graybox-g6-hang-');
  const repoDir = createMockAiWorkspaceRepo(root, { prFiles: [{ path: 'pi/settings.shared.json', content: '{}\n' }] });
  const fake = createFakeToolBin(root, { claudeBody: GOOD_CLAUDE_SH, codexBody: GOOD_CODEX_SH });
  // Like the real sender: background subshells (and their children) inherit stdout and would outlive a killed parent.
  const pidFile = join(root, 'hung.pids');
  const hung = join(root, 'hung-fleet-pr-test.sh');
  writeExecutable(hung, [
    '#!/usr/bin/env bash',
    'echo "fleet-pr-test: 提交 abc，目标 win"',
    `sleep 30 & echo $! >> ${JSON.stringify(pidFile)}`,
    `( sleep 30 & echo $! >> ${JSON.stringify(pidFile)}; wait ) & echo $! >> ${JSON.stringify(pidFile)}`,
    'sleep 30',
    '',
  ].join('\n'));
  const t0 = Date.now();
  const report = runWorkbenchGraybox({
    repoDir, kind: 'ai-workspace', base: 'main', claudeBin: fake.claudeBin, codexBin: fake.codexBin,
    fleetPrTestScript: hung, g6TimeoutMs: 1500,
  });
  const g6Ms = Date.now() - t0;
  assert.equal(report.checks.G6.status, 'fail');
  assert.match(report.checks.G6.reason, /PC 空跑超过 2 秒没跑完/);
  assert.match(report.checks.G6.details.tail, /fleet-pr-test: 提交 abc/);
  assert.ok(g6Ms < 20_000, 'graybox returned after ' + g6Ms + ' ms');
  // No descendant survives the timeout (lead review P2): every background pid is gone when G6 returns.
  const pids = readFileSync(pidFile, 'utf8').trim().split('\n').map(Number);
  assert.equal(pids.length, 3);
  assert.deepEqual(pids.filter(isAlive), [], 'orphans left behind: ' + pids.filter(isAlive).join(','));
  assert.ok(JSON.stringify(report));
});

test('G3 updates.status (#145 SC6): curl-style probe failure from codex 0.145.0 is ignored; curl 2xx and non-network reasons still fail', () => {
  const judge = (probe, overrides = {}) => evaluateCodexDoctorOutput(
    {
      overallStatus: 'warning',
      checks: {
        'config.load': { id: 'config.load', status: 'ok', summary: 'config loaded' },
        'updates.status': {
          id: 'updates.status',
          status: 'warning',
          summary: 'update configuration is locally consistent',
          details: { 'latest version probe': probe },
          ...overrides,
        },
      },
    },
    { configTomlText: 'model = "gpt-6.2-sol"\n', expectedModel: 'gpt-6.2-sol' },
  );

  // m4-pro, 2026-12-10, verbatim
  for (const probe of [
    'curl: (56) The requested URL returned error: 403',
    'curl: (22) The requested URL returned error: 429',
    'curl: (6) Could not resolve host: api.github.com',
    'curl: (5) Could not resolve proxy: proxy.example',
  ]) {
    const allowed = judge(probe);
    assert.equal(allowed.status, 'pass', probe);
    assert.ok(allowed.ignoredNetworkChecks.includes('updates.status'), probe);
    assert.deepEqual(allowed.ignoredUpdateProbes, [{ id: 'updates.status', probe }]);
  }

  for (const probe of [
    'curl: (22) The requested URL returned error: 200',
    'curl: (22) The requested URL returned error: 204',
    'invalid version string in release manifest',
  ]) {
    const rejected = judge(probe);
    assert.equal(rejected.status, 'fail', probe);
    assert.ok(!rejected.ignoredNetworkChecks.includes('updates.status'), probe);
  }
  // Other conditions unchanged: curl 403 with a different summary or status=error still fails.
  assert.equal(judge('curl: (56) The requested URL returned error: 403', { summary: 'update channel misconfigured' }).status, 'fail');
  assert.equal(judge('curl: (56) The requested URL returned error: 403', { status: 'error' }).status, 'fail');
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

test('G6 timeout on the real fleet-pr-test.sh: stub ssh and background send are killed, its temp work dir is cleaned up', (t) => {
  const root = makeTempDir(t, 'graybox-g6-real-');
  const repoDir = createMockAiWorkspaceRepo(root, { prFiles: [{ path: 'sync/notes.txt', content: 'x\n' }] });
  const bin = join(root, 'stub-bin');
  const pidFile = join(root, 'ssh.pids');
  // ssh: answer the base-head probe, hang on everything else (like a PC stuck in the test-lock queue).
  writeExecutable(join(bin, 'ssh'), [
    '#!/usr/bin/env bash',
    'IFS= read -r command || true',
    'if [[ "$command" == *--base-head* ]]; then echo NONE; exit 0; fi',
    `echo $$ >> ${JSON.stringify(pidFile)}`,
    'sleep 30',
    '',
  ].join('\n'));
  writeExecutable(join(bin, 'scp'), '#!/usr/bin/env bash\nexit 0\n');
  const sender = join(REPO_ROOT, 'claude', 'scripts', 'fleet', 'fleet-pr-test.sh');
  const t0 = Date.now();
  const res = runG6WindowsDryRun({
    repoDir,
    changedFiles: ['sync/notes.txt'],
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: root },
    fleetPrTestScript: sender,
    timeoutMs: 4000,
  });
  assert.equal(res.status, 'fail');
  assert.match(res.reason, /PC 空跑超过 4 秒没跑完/);
  assert.ok(Date.now() - t0 < 20_000);
  const pids = readFileSync(pidFile, 'utf8').trim().split('\n').map(Number);
  assert.ok(pids.length >= 1);
  assert.deepEqual(pids.filter(isAlive), [], 'stub ssh still running: ' + pids.filter(isAlive).join(','));
  assert.equal(git(repoDir, ['branch', '--list', 'fleet-pr-test/*']).trim(), '', 'snapshot branch left behind');
  // fleet-pr-test.sh exits through its EXIT cleanup on TERM, so its temp work dir (under TMPDIR) is removed.
  assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('fleet-pr-test.')), [], 'fleet-pr-test work dir left behind');
});

test('G3 desktop.security.enforcement (#145 SC7): the "history was unavailable" warning is a local runtime state; fail/error or another summary still fails', () => {
  const unavailable = 'recent macos security enforcement history was unavailable';
  const judge = (overrides = {}) => evaluateCodexDoctorOutput(
    {
      overallStatus: 'warning',
      checks: {
        'config.load': { id: 'config.load', status: 'ok', summary: 'config loaded' },
        'desktop.security.enforcement': {
          id: 'desktop.security.enforcement',
          status: 'warning',
          summary: unavailable,
          details: {},
          remediation: 'check access to macos unified security logs and rerun codex doctor',
          ...overrides,
        },
      },
    },
    { configTomlText: 'model = "gpt-6.2-sol"\n', expectedModel: 'gpt-6.2-sol' },
  );

  // M3 MAX, 2026-12-10, verbatim
  const allowed = judge();
  assert.equal(allowed.status, 'pass', allowed.reason);
  assert.deepEqual(allowed.ignoredRuntimeChecks, [{ id: 'desktop.security.enforcement', status: 'warning', summary: unavailable }]);
  assert.deepEqual(allowed.nonNetworkFailures, []);
  assert.ok(!allowed.ignoredNetworkChecks.includes('desktop.security.enforcement'));
  assert.match(allowed.reason, /本机运行态告警不判失败: desktop\.security\.enforcement/);

  for (const overrides of [
    { status: 'fail' },
    { status: 'error' },
    { summary: 'the desktop application failed macos security assessments' },
    { summary: `${unavailable} (partial)` },
  ]) {
    const rejected = judge(overrides);
    assert.equal(rejected.status, 'fail', JSON.stringify(overrides));
    assert.deepEqual(rejected.ignoredRuntimeChecks, [], JSON.stringify(overrides));
    assert.ok(rejected.issues.some((i) => i.startsWith('desktop.security.enforcement: ')), JSON.stringify(overrides));
  }
  // Same exact wording under another check id is not covered.
  const otherId = evaluateCodexDoctorOutput({
    checks: { 'desktop.other': { id: 'desktop.other', status: 'warning', summary: unavailable } },
  });
  assert.equal(otherId.status, 'fail');
});

test('G3 (#971): codex-cli 0.167.1 Gatekeeper diagnostics warning is runtime-only for the exact check and summary', () => {
  const id = 'desktop.security.enforcement';
  const check = {
    id,
    status: 'warning',
    summary: 'the desktop security assessment was unavailable',
    details: {},
    remediation: 'check access to macos gatekeeper diagnostics',
  };
  const judge = (overrides = {}) => evaluateCodexDoctorOutput({
    overallStatus: 'warning',
    checks: {
      'config.load': { id: 'config.load', status: 'ok', summary: 'config loaded' },
      [overrides.id ?? id]: { ...check, ...overrides },
    },
  }, { configTomlText: 'model = "gpt-6.2-sol"\n', expectedModel: 'gpt-6.2-sol' });

  const allowed = judge();
  assert.equal(allowed.status, 'pass', allowed.reason);
  assert.deepEqual(allowed.issues, []);
  assert.deepEqual(allowed.ignoredRuntimeChecks, [{ id, status: 'warning', summary: check.summary }]);
  assert.match(allowed.reason, /本机运行态告警不判失败: desktop\.security\.enforcement/);

  for (const overrides of [
    { status: 'fail' },
    { status: 'error' },
    { summary: ' ' + check.summary },
    { summary: check.summary + ' ' },
    { id: 'desktop.other' },
  ]) {
    const rejected = judge(overrides);
    assert.equal(rejected.status, 'fail', JSON.stringify(overrides));
    assert.deepEqual(rejected.ignoredRuntimeChecks, []);
    assert.ok(rejected.issues.some((issue) => issue.startsWith((overrides.id ?? id) + ': ')));
  }
});

test('G3 isolated-HOME env checks (#152): ignores auth.credentials / installation / updates.status temp-HOME fails and records them; real config errors and real-HOME mode still fail', () => {
  const validToml = 'model = "gpt-6.2-sol"\napproval_policy = "never"\n';
  const m4ProTempHomeDoctor = {
    schemaVersion: 1,
    overallStatus: 'fail',
    checks: {
      'config.load': { id: 'config.load', status: 'ok', summary: 'config loaded' },
      'mcp.config': { id: 'mcp.config', status: 'ok', summary: 'no MCP servers configured' },
      'auth.credentials': { id: 'auth.credentials', status: 'fail', summary: 'no Codex credentials were found' },
      installation: { id: 'installation', status: 'fail', summary: 'npm install -g @openai/codex would update a different install' },
      'updates.status': { id: 'updates.status', status: 'fail', summary: 'update would target a different npm install' },
      'network.websocket_reachability': { id: 'network.websocket_reachability', status: 'warning', summary: 'ws failed' },
    },
  };

  // In isolated-HOME mode (G3), the 3 temp-HOME environment failures pass and are recorded in ignoredEnvChecks.
  const isolated = evaluateCodexDoctorOutput(m4ProTempHomeDoctor, {
    configTomlText: validToml,
    expectedModel: 'gpt-6.2-sol',
    isolatedHome: true,
  });
  assert.equal(isolated.status, 'pass', isolated.reason);
  assert.equal(isolated.ok, true);
  assert.deepEqual(isolated.nonNetworkFailures, []);
  assert.deepEqual(isolated.issues, []);
  assert.deepEqual(isolated.ignoredEnvChecks, [
    { id: 'auth.credentials', status: 'fail', summary: 'no Codex credentials were found' },
    { id: 'installation', status: 'fail', summary: 'npm install -g @openai/codex would update a different install' },
    { id: 'updates.status', status: 'fail', summary: 'update would target a different npm install' },
  ]);
  assert.match(isolated.reason, /临时 HOME 环境项不判失败/);
  assert.match(isolated.reason, /auth\.credentials/);
  assert.match(isolated.reason, /installation/);
  assert.match(isolated.reason, /updates\.status/);

  // Without isolatedHome (real-HOME selfcheck in sync-fleet.mjs), those 3 failures must STILL fail.
  const realHome = evaluateCodexDoctorOutput(m4ProTempHomeDoctor, {
    configTomlText: validToml,
    expectedModel: 'gpt-6.2-sol',
  });
  assert.equal(realHome.status, 'fail');
  assert.deepEqual(realHome.ignoredEnvChecks, []);
  assert.deepEqual(
    realHome.nonNetworkFailures.map((f) => f.id),
    ['auth.credentials', 'installation', 'updates.status'],
  );

  // Real config errors must STILL fail even when isolatedHome is true and the 3 env items are present.
  const badConfig = evaluateCodexDoctorOutput(
    {
      ...m4ProTempHomeDoctor,
      checks: {
        ...m4ProTempHomeDoctor.checks,
        'config.load': { id: 'config.load', status: 'fail', summary: 'failed to parse config.toml' },
      },
    },
    { configTomlText: validToml, expectedModel: 'gpt-6.2-sol', isolatedHome: true },
  );
  assert.equal(badConfig.status, 'fail');
  assert.equal(badConfig.nonNetworkFailures.length, 1);
  assert.equal(badConfig.nonNetworkFailures[0].id, 'config.load');
  assert.equal(badConfig.ignoredEnvChecks.length, 3);

  // Wrong or missing top-level model must STILL fail under isolatedHome.
  const wrongModel = evaluateCodexDoctorOutput(m4ProTempHomeDoctor, {
    configTomlText: 'model = "wrong-model"\n',
    expectedModel: 'gpt-6.2-sol',
    isolatedHome: true,
  });
  assert.equal(wrongModel.status, 'fail');
  assert.match(wrongModel.reason, /期望 "gpt-6\.2-sol"/);

  // Different summary or non-fail status on those IDs must NOT be ignored (fail closed).
  for (const [id, item] of [
    ['auth.credentials', { id: 'auth.credentials', status: 'fail', summary: 'corrupted auth.json' }],
    ['installation', { id: 'installation', status: 'fail', summary: 'codex binary is broken' }],
    ['updates.status', { id: 'updates.status', status: 'fail', summary: 'invalid update channel in config' }],
    ['auth.credentials', { id: 'auth.credentials', status: 'error', summary: 'no Codex credentials were found' }],
  ]) {
    const rejected = evaluateCodexDoctorOutput(
      {
        overallStatus: 'fail',
        checks: {
          'config.load': { id: 'config.load', status: 'ok', summary: 'config loaded' },
          [id]: item,
        },
      },
      { configTomlText: validToml, expectedModel: 'gpt-6.2-sol', isolatedHome: true },
    );
    assert.equal(rejected.status, 'fail', JSON.stringify(item));
    assert.deepEqual(rejected.ignoredEnvChecks, [], JSON.stringify(item));
  }
});

test('G3 integration & device auto-detect (#152): graybox passes M4 PRO temp-HOME doctor output, records ignoredEnvChecks, and resolves default device from host', (t) => {
  const root = makeTempDir(t, 'graybox-g3-m4pro-');
  const repoDir = createMockAiWorkspaceRepo(root, {
    prFiles: [{ path: 'global-rules/note.md', content: '# note\n' }],
  });
  const m4ProCodexSh = `#!/usr/bin/env bash
cat <<'EOF'
{
  "schemaVersion": 1,
  "overallStatus": "fail",
  "checks": {
    "config.load": { "id": "config.load", "status": "ok", "summary": "config loaded" },
    "auth.credentials": { "id": "auth.credentials", "status": "fail", "summary": "no Codex credentials were found" },
    "installation": { "id": "installation", "status": "fail", "summary": "npm install -g @openai/codex would update a different install" },
    "updates.status": { "id": "updates.status", "status": "fail", "summary": "update would target a different npm install" },
    "network.websocket_reachability": { "id": "network.websocket_reachability", "status": "warning", "summary": "ws failed" }
  }
}
EOF
exit 1
`;
  const fake = createFakeToolBin(root, {
    claudeBody: GOOD_CLAUDE_SH,
    codexBody: m4ProCodexSh,
  });

  const report = runWorkbenchGraybox({
    repoDir,
    kind: 'ai-workspace',
    base: 'main',
    host: 'M4-PRO.local',
    env: { ...process.env, FLEET_SELF_ID: '' },
    claudeBin: fake.claudeBin,
    codexBin: fake.codexBin,
  });
  assert.equal(report.ok, true, JSON.stringify(report.checks.G3));
  assert.equal(report.device, 'm4-pro');
  assert.equal(report.checks.G3.status, 'pass');
  assert.deepEqual(
    report.checks.G3.details.ignoredEnvChecks.map((x) => x.id),
    ['auth.credentials', 'installation', 'updates.status'],
  );

  // Explicit --device overrides host detection; unknown host falls back to m3max.
  assert.equal(detectDefaultDevice({ host: 'M4-PRO.local', env: {} }), 'm4-pro');
  assert.equal(detectDefaultDevice({ host: 'M3MAX.local', env: {} }), 'm3max');
  assert.equal(detectDefaultDevice({ host: 'unknown-ci-host', env: { FLEET_SELF_ID: 'm2-air' } }), 'm2-air');
  assert.equal(detectDefaultDevice({ host: 'unknown-ci-host', env: {} }), 'm3max');
  assert.equal(parseArgs([]).device, null);
  assert.equal(parseArgs(['--device', 'm1-max']).device, 'm1-max');
  const fallbackReport = runWorkbenchGraybox({
    repoDir,
    kind: 'ai-workspace',
    base: 'main',
    host: 'unknown-ci-host',
    env: { ...process.env, FLEET_SELF_ID: '' },
    claudeBin: fake.claudeBin,
    codexBin: fake.codexBin,
  });
  assert.equal(fallbackReport.device, 'm3max');
  assert.equal(fallbackReport.checks.G3.status, 'pass');
});

// PraiseZhu/ai-workspace#176 (PR #181): the gh guard changed shell/gh-body-guard.sh, which G1 and G5 did not handle.
test('G1: a guard file change explains only its own <name>Guard.sha256', () => {
  for (const [field, file] of [
    ['ghBodyGuard.sha256', 'shell/gh-body-guard.sh'],
    ['rmGuard.sha256', 'shell/rm-guard.sh'],
    ['gitGuard.sha256', 'shell/git-guard.sh'],
  ]) {
    assert.equal(isDiffExplainedByChangedFiles(field, [file, 'tests/x.test.mjs']), true, `${field} by ${file}`);
  }
  for (const [field, files] of [
    ['ghBodyGuard.sha256', ['shell/rm-guard.sh']],
    ['ghBodyGuard.sha256', ['scripts/gates/pr-body.py', 'tests/gh-flow-guard.test.mjs']],
    ['rmGuard.sha256', ['shell/gh-body-guard.sh']],
    ['gitGuard.sha256', ['shell/gh-body-guard.sh', 'shell/rm-guard.sh']],
    // Only the content hash: a deleted or broken guard shows up in these fields and must stay unexplained.
    ['ghBodyGuard.skipped', ['shell/gh-body-guard.sh']],
    ['ghBodyGuard.deployedPath', ['shell/gh-body-guard.sh']],
    ['ghBodyGuard.scriptUpdated', ['shell/gh-body-guard.sh']],
    ['ghBodyGuard.rcFiles[0].action', ['shell/gh-body-guard.sh']],
    ['ghBodyGuard.rcFiles[0].error', ['shell/gh-body-guard.sh']],
  ]) {
    assert.equal(isDiffExplainedByChangedFiles(field, files), false, `${field} must not be explained by ${files.join(', ')}`);
  }
  assert.equal(isDiffExplainedByChangedFiles('ghBodyGuard.sha256', ['shell/gh-body-guard.sh'], 'other-kind'), false);
  const diff = diffNormalizedApplySummary(
    { ghBodyGuard: { sha256: 'a', deployedPath: '/h/.claude/shell/gh-body-guard.sh' }, rmGuard: { sha256: 'b' } },
    { ghBodyGuard: { sha256: 'c', deployedPath: null, skipped: 'missing-source' }, rmGuard: { sha256: 'd' } },
    { baseRoots: {}, prRoots: {}, changedFiles: ['shell/gh-body-guard.sh'], kind: 'ai-workspace' },
  );
  assert.deepEqual(diff.unexplainedDiffs.map((d) => d.path), ['ghBodyGuard.deployedPath', 'ghBodyGuard.skipped', 'rmGuard.sha256']);
});

test('G1: a skipped guard or a guard rc-file error is a deploy failure', () => {
  assert.deepEqual(selectGuardApplyErrors({ rmGuard: { sha256: 'a', rcFiles: [{ path: '/h/.zshenv', action: 'updated' }] } }), []);
  assert.deepEqual(selectGuardApplyErrors({ ghBodyGuard: { skipped: 'missing-source', deployedPath: null, rcFiles: [] } }), [
    'PR 装配报 ghBodyGuard.skipped: missing-source',
  ]);
  const rcError = selectGuardApplyErrors({
    rmGuard: { sha256: 'a', rcFiles: [{ path: '/h/.zshenv', action: 'error', error: 'malformed-rm-guard-markers' }] },
    codexConfigChanged: true,
  });
  assert.equal(rcError.length, 1);
  assert.match(rcError[0], /rmGuard\.rcFiles 错误: malformed-rm-guard-markers/);
});

test('SC3 CLI integration: G1 fails when the PR deploy skips a guard or reports an rc-file error', (t) => {
  for (const [guardJson, why] of [
    ['{ skipped: "missing-source", deployedPath: null, scriptUpdated: false, rcFiles: [] }', /ghBodyGuard\.skipped: missing-source/],
    ['{ deployedPath: "x", scriptUpdated: true, sha256: "s", rcFiles: [{ path: "x", action: "error", error: "dangling-symlink" }] }', /ghBodyGuard\.rcFiles 错误: dangling-symlink/],
  ]) {
    const root = makeTempDir(t, 'graybox-guard-error-');
    const base = createMockAiWorkspaceRepo(root);
    const applyText = readFileSync(join(base, 'sync', 'apply-harness-live.mjs'), 'utf8')
      .replace("modelGroups: {", `ghBodyGuard: ${guardJson},\n  modelGroups: {`);
    rmSync(base, { recursive: true, force: true });
    const repoDir = createMockAiWorkspaceRepo(root, { prApplyOverride: applyText });
    const fake = createFakeToolBin(root, { claudeBody: GOOD_CLAUDE_SH, codexBody: GOOD_CODEX_SH });
    // The PR changes sync/, so G6 runs: give it the fake sender, never the installed one that reaches the real PC (#259).
    const report = runWorkbenchGraybox({
      repoDir, kind: 'ai-workspace', base: 'main', claudeBin: fake.claudeBin, codexBin: fake.codexBin,
      fleetPrTestScript: createFakeFleetPrTest(root).script,
    });
    assert.equal(report.checks.G1.status, 'fail', JSON.stringify(report.checks.G1));
    assert.match(report.checks.G1.reason, why);
  }
});

test('isSourceOnlyShellLibrary: only the guards apply-harness-live sources from shell/ count, and only without a shebang', () => {
  const guards = selectSourcedShellGuardNames(REPO_ROOT);
  assert.ok(guards.has('gh-body-guard.sh') && guards.has('rm-guard.sh'), [...guards].join(','));
  for (const rel of ['shell/gh-body-guard.sh', 'shell/rm-guard.sh']) {
    assert.equal(isSourceOnlyShellLibrary(rel, readFileSync(join(REPO_ROOT, rel), 'utf8'), guards), true, rel);
    assert.equal(isSourceOnlyShellLibrary(rel, readFileSync(join(REPO_ROOT, rel), 'utf8'), new Set()), false, `${rel} unlisted`);
  }
  const lib = 'mylib_check() {\n  case "$1" in\n    --help|h) printf help ;;\n  esac\n}\n';
  const listed = new Set(['demo-guard.sh', 'tool.sh']);
  assert.equal(isSourceOnlyShellLibrary('shell/demo-guard.sh', lib, listed), true);
  assert.equal(isSourceOnlyShellLibrary('shell/demo-guard.sh', `#!/bin/sh\n${lib}`, listed), false, 'shebang means runnable');
  assert.equal(isSourceOnlyShellLibrary('scripts/tool.sh', lib, listed), false, 'only shell/');
  assert.equal(isSourceOnlyShellLibrary('shell/sub/demo-guard.sh', lib, listed), false, 'only directly in shell/');
  assert.equal(isSourceOnlyShellLibrary('shell/other.sh', lib, listed), false, 'not sourced by apply-harness-live');
  assert.equal(selectSourcedShellGuardNames(join(REPO_ROOT, 'no-such-dir')).size, 0);
});

test('G5: a sourced guard is syntax-checked and never run; no-shebang scripts that read their args still get --help', (t) => {
  const root = makeTempDir(t, 'graybox-g5-sourced-');
  const prHome = join(root, 'home-pr');
  const repoDir = join(root, 'repo');
  mkdirSync(join(prHome, '.codex'), { recursive: true });
  mkdirSync(join(repoDir, 'sync'), { recursive: true });
  writeFileSync(join(repoDir, 'sync', 'apply-harness-live.mjs'), "const DEMO_GUARD = { fileName: 'demo-guard.sh' };\n");
  const ran = join(root, 'ran.marker');
  writeExecutable(
    join(repoDir, 'shell', 'demo-guard.sh'),
    `# shell/demo-guard.sh: sourced from ~/.zshenv\n: > '${ran}'\n_demo_flag() {\n  case "$1" in\n    --help|h) printf 'help' ;;\n  esac\n}\n`,
  );
  const res = runG5EntrySmoke({ repoDir, prHome, kind: 'ai-workspace', changedFiles: ['shell/demo-guard.sh'] });
  assert.equal(res.status, 'pass', JSON.stringify(res.details));
  const [entry] = res.details.checked;
  assert.equal(entry.mode, 'syntax-check');
  assert.equal(entry.sourceOnly, true);
  assert.match(entry.reason, /只供 source 的函数库/);
  assert.equal(existsSync(ran), false, 'the guard library must never be executed');

  // No shebang, but they read their own arguments: `for arg; do` walks "$@", and "${1:-${DEFAULT}}" nests an
  // expansion. Their --help exits 1, so the smoke test must run them and fail.
  for (const [rel, body] of [
    ['shell/for-arg.sh', 'usage() { echo "usage: for-arg"; }\nfor arg; do\n  case "$arg" in\n    --help) usage; exit 1 ;;\n  esac\ndone\n'],
    ['shell/nested.sh', 'DEFAULT=x\nusage() { echo "usage: nested"; }\ncase "${1:-${DEFAULT}}" in\n  --help) usage; exit 1 ;;\nesac\n'],
    ['scripts/tool.sh', 'usage() { echo "usage: tool"; }\ncase "${1:-}" in\n  --help) usage; exit 1 ;;\nesac\n'],
  ]) {
    writeExecutable(join(repoDir, rel), body);
    const smoke = runG5EntrySmoke({ repoDir, prHome, kind: 'ai-workspace', changedFiles: [rel] });
    assert.equal(smoke.details.checked[0].mode, 'help-smoke', `${rel}: ${JSON.stringify(smoke.details)}`);
    assert.equal(smoke.status, 'fail', `${rel} --help exits 1`);
  }
});

test('G3 Windows host notices require a successful config.load and cannot hide failures', () => {
  const checks = [
    { id: 'config.load', status: 'ok', summary: 'config loaded' },
    { id: 'git.worktree.dev_drive', status: 'warning', summary: 'this worktree is not on a Windows Dev Drive; moving it to a trusted Dev Drive can significantly improve repository and filesystem performance' },
    { id: 'security.endpoint', status: 'warning', summary: 'endpoint protection detected; Codex exclusions are unverified' },
  ];
  const check = () => evaluateCodexDoctorOutput(JSON.stringify({ checks }), { isolatedHome: true, platform: 'win32' });
  assert.equal(check().ignoredRuntimeChecks.length, 2);
  assert.equal(check().ok, true);
  assert.equal(evaluateCodexDoctorOutput(JSON.stringify({ checks })).ok, false);
  checks[2].status = 'fail';
  assert.equal(check().ok, false);
  checks[2].status = 'warning';
  checks[2].summary = 'unknown warning';
  assert.equal(check().ok, false);
  checks.pop();
  checks[0].status = 'fail';
  assert.equal(check().ok, false);
  checks.shift();
  assert.equal(check().ok, false);
});

test('Windows real launcher isolates both checkouts and loads the generated Codex configuration', {
  skip: process.platform !== 'win32' || process.env.GRAYBOX_TEST_WINDOWS !== '1',
}, () => {
  const res = spawnSync(process.execPath, [
    'skills/pr-merge/scripts/run-graybox.mjs', 'scripts/e2e/workbench-graybox.mjs',
    '--repo-dir', '.', '--kind', 'ai-workspace', '--base', 'HEAD', '--json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 180000 });
  assert.equal(res.status, 0, res.stderr);
  const { G1, G3 } = JSON.parse(res.stdout).checks;
  assert.equal(G1.status, 'pass', G1.reason);
  assert.equal(G1.details.outsidePathCount, 0);
  assert.equal(G3.status, 'pass', G3.reason);
  assert.ok(G3.details.expectedModel);
  assert.equal(G3.details.topLevelModel, G3.details.expectedModel);
});
