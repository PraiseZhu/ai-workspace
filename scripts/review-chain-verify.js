'use strict';

// review-chain-verify.js — Core verification script for /review chain integrity.
//
// Usage:
//   node review-chain-verify.js --profile static --json
//   node review-chain-verify.js --profile required --write-marker --json
//
// Exit codes: 0=PASS, 1=FAIL, 2=BLOCKED

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execSync, spawnSync } = require('child_process');

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.claude', 'state', 'review-chain-verify');

const SENSITIVE_PATHS = [
  path.join(HOME, '.claude', 'handoff', 'bin', 'codex-watch'),
  path.join(HOME, '.claude', 'handoff', 'bin', 'watcher-alive'),
  path.join(HOME, '.claude', 'handoff', 'bin', 'codex-send-wait'),
  path.join(HOME, '.claude', 'handoff', 'lib', 'watch-state.sh'),
  path.join(HOME, '.claude', 'handoff', 'lib', 'state-paths.sh'),
  path.join(HOME, '.claude', 'scripts', 'review-result-writer.sh'),
  path.join(HOME, '.claude', 'commands', 'review.md'),
  path.join(HOME, '.claude', 'settings.json'),
  path.join(HOME, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Claude Code', 'settings.json'),
  path.join(HOME, '.claude', 'scripts', 'review-chain-verify.js'),
  // Execution contract additions
  path.join(HOME, '.claude', 'templates', 'execution-result-template.md'),
  path.join(HOME, '.claude', 'scripts', 'lib', 'execution-result-validate.js'),
  path.join(HOME, '.claude', 'scripts', 'lib', 'execution-result-mutation.js'),
  path.join(HOME, '.claude', 'scripts', 'execution-result-verify.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'execution-result-gate.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'execution-result-guard.js'),
  path.join(HOME, '.claude', 'commands', 'multi-execute.md'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-chain-touch-marker.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-chain-verify-gate.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-stop-marker.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-chain-session-init.js'),
  // Writer-required gate additions
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-intent-marker.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-writer-required-gate.js'),
];

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { profile: 'static', writeMarker: false, json: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--profile' && args[i + 1]) { opts.profile = args[++i]; }
    if (args[i] === '--write-marker') { opts.writeMarker = true; }
    if (args[i] === '--json') { opts.json = true; }
  }
  return opts;
}

function sha256(filePath) {
  try {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch {
    return 'MISSING';
  }
}

function collectFileHashes(paths) {
  const hashes = {};
  for (const p of paths) { hashes[p] = sha256(p); }
  return hashes;
}

function runCheck(id, fn) {
  try {
    const result = fn();
    return { id, status: result.status, evidence: result.evidence };
  } catch (err) {
    return { id, status: 'FAIL', evidence: err.message };
  }
}

function bashSyntaxCheck(filePath) {
  const r = spawnSync('bash', ['-n', filePath], { encoding: 'utf8', timeout: 10000 });
  if (r.status !== 0) throw new Error(`bash -n failed: ${(r.stderr || '').slice(0, 200)}`);
  return { status: 'PASS', evidence: `bash -n ${path.basename(filePath)} OK` };
}

function nodeSyntaxCheck(filePath) {
  const r = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8', timeout: 10000 });
  if (r.status !== 0) throw new Error(`node --check failed: ${(r.stderr || '').slice(0, 200)}`);
  return { status: 'PASS', evidence: `node --check ${path.basename(filePath)} OK` };
}

function grepCheck(filePath, pattern, description) {
  const content = fs.readFileSync(filePath, 'utf8');
  if (!content.includes(pattern)) throw new Error(`${description}: pattern not found in ${path.basename(filePath)}`);
  return { status: 'PASS', evidence: `${description}: found in ${path.basename(filePath)}` };
}

function staticChecks() {
  const checks = [];
  const codexWatch = path.join(HOME, '.claude', 'handoff', 'bin', 'codex-watch');
  const writer = path.join(HOME, '.claude', 'scripts', 'review-result-writer.sh');
  const touchHook = path.join(HOME, '.claude', 'scripts', 'hooks', 'review-chain-touch-marker.js');
  const gateHook = path.join(HOME, '.claude', 'scripts', 'hooks', 'review-chain-verify-gate.js');
  const verifier = path.join(HOME, '.claude', 'scripts', 'review-chain-verify.js');

  checks.push(runCheck('bash_syntax_codex_watch', () => bashSyntaxCheck(codexWatch)));
  checks.push(runCheck('bash_syntax_writer', () => bashSyntaxCheck(writer)));

  if (fs.existsSync(touchHook)) {
    checks.push(runCheck('node_syntax_touch_hook', () => nodeSyntaxCheck(touchHook)));
  }
  if (fs.existsSync(gateHook)) {
    checks.push(runCheck('node_syntax_gate_hook', () => nodeSyntaxCheck(gateHook)));
  }
  checks.push(runCheck('node_syntax_verifier', () => nodeSyntaxCheck(verifier)));

  checks.push(runCheck('codex_watch_reads_review_focus', () =>
    grepCheck(codexWatch, 'REVIEW_FOCUS', 'REVIEW_FOCUS injection')));

  checks.push(runCheck('writer_requires_findings', () =>
    grepCheck(writer, '## Findings', 'Findings section validation')));

  checks.push(runCheck('writer_requires_residual_risk', () =>
    grepCheck(writer, '## Residual Risk', 'Residual Risk section validation')));

  checks.push(runCheck('writer_malformed_verdict', () => {
    const content = fs.readFileSync(writer, 'utf8');
    const malformedBlock = content.includes('VERDICT="MALFORMED"');
    if (!malformedBlock) throw new Error('writer does not reset VERDICT to MALFORMED on malformed status');
    return { status: 'PASS', evidence: 'writer resets VERDICT to MALFORMED on malformed status' };
  }));

  // Execution contract static checks
  const claudeMd = path.join(HOME, '.claude', 'CLAUDE.md');
  const multiExecute = path.join(HOME, '.claude', 'commands', 'multi-execute.md');
  const execValidateLib = path.join(HOME, '.claude', 'scripts', 'lib', 'execution-result-validate.js');
  const execMutationLib = path.join(HOME, '.claude', 'scripts', 'lib', 'execution-result-mutation.js');
  const execVerifier = path.join(HOME, '.claude', 'scripts', 'execution-result-verify.js');
  const execGate = path.join(HOME, '.claude', 'scripts', 'hooks', 'execution-result-gate.js');
  const execGuard = path.join(HOME, '.claude', 'scripts', 'hooks', 'execution-result-guard.js');
  const stopMarker = path.join(HOME, '.claude', 'scripts', 'hooks', 'review-stop-marker.js');

  checks.push(runCheck('claude_md_has_execution_contract', () => {
    const content = fs.readFileSync(claudeMd, 'utf8');
    if (!content.includes('执行完成合约') && !content.includes('執行完成合約')) {
      throw new Error('CLAUDE.md missing “执行完成合约” / “執行完成合約” section — execution contract rule not enforced');
    }
    return { status: 'PASS', evidence: 'Execution contract rule found in CLAUDE.md' };
  }));

  checks.push(runCheck('multi_execute_has_canonical_template', () =>
    grepCheck(multiExecute, 'Code Review Handoff', 'Execution Complete canonical template in multi-execute.md')));

  checks.push(runCheck('multi_execute_no_old_audit_results', () => {
    const content = fs.readFileSync(multiExecute, 'utf8');
    if (content.includes('### Audit Results')) {
      throw new Error('multi-execute.md still contains old "### Audit Results" section — replace with canonical template');
    }
    return { status: 'PASS', evidence: 'old Audit Results section not found in multi-execute.md' };
  }));

  if (fs.existsSync(execValidateLib)) {
    checks.push(runCheck('node_syntax_exec_validate_lib', () => nodeSyntaxCheck(execValidateLib)));
  }
  if (fs.existsSync(execMutationLib)) {
    checks.push(runCheck('node_syntax_exec_mutation_lib', () => nodeSyntaxCheck(execMutationLib)));
  }

  // Behavioral smoke: mutation detection must flag write ops even when behind read-only prefix
  checks.push(runCheck('exec_mutation_bash_positive_cases', () => {
    const { isMutationBash } = require(execMutationLib);
    const cases = [
      ['printf hi > file', true],
      ['echo x >> /tmp/f', true],
      ['node -e "require(\'fs\').writeFileSync(\'a\',\'b\')"', true],
      ['cat foo | tee bar', true],
      ['rm /tmp/x', true],
    ];
    const failures = cases.filter(([cmd, expect]) => isMutationBash(cmd) !== expect);
    if (failures.length > 0) {
      throw new Error(`isMutationBash positive cases failed: ${failures.map(([c]) => c).join('; ')}`);
    }
    return { status: 'PASS', evidence: `all ${cases.length} positive cases correctly flagged as mutation` };
  }));

  checks.push(runCheck('exec_mutation_bash_negative_cases', () => {
    const { isMutationBash } = require(execMutationLib);
    const cases = [
      ['git diff HEAD', false],
      ['rg TODO src/', false],
      ['cat /etc/hosts', false],
      ['node --check foo.js', false],
      ['grep -r foo .', false],
    ];
    const failures = cases.filter(([cmd, expect]) => isMutationBash(cmd) !== expect);
    if (failures.length > 0) {
      throw new Error(`isMutationBash negative cases failed: ${failures.map(([c]) => c).join('; ')}`);
    }
    return { status: 'PASS', evidence: `all ${cases.length} negative cases correctly allowed` };
  }));

  // Behavioral smoke: hasMutationsSinceLastComplete covers both transcript schemas and read-only
  checks.push(runCheck('exec_mutation_transcript_schemas', () => {
    const { hasMutationsSinceLastComplete } = require(execMutationLib);

    const mkLine = (obj) => JSON.stringify(obj);
    const writeCmd = 'printf hi > /tmp/x';
    const readCmd = 'git diff HEAD';

    const topLevelWrite = mkLine({
      role: 'assistant',
      content: [{ type: 'tool_use', name: 'Bash', input: { command: writeCmd } }],
    });
    const msgContentWrite = mkLine({
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'Bash', input: { command: writeCmd } }],
      },
    });
    const msgContentReadOnly = mkLine({
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'Bash', input: { command: readCmd } }],
      },
    });

    const cases = [
      ['top-level msg.content Bash write', topLevelWrite, true],
      ['msg.message.content Bash write', msgContentWrite, true],
      ['msg.message.content read-only git diff', msgContentReadOnly, false],
    ];
    const failures = cases.filter(([, line, expect]) => hasMutationsSinceLastComplete(line) !== expect);
    if (failures.length > 0) {
      throw new Error(`hasMutationsSinceLastComplete transcript schema cases failed: ${failures.map(([label]) => label).join('; ')}`);
    }
    return { status: 'PASS', evidence: `all ${cases.length} transcript schema cases correct (top-level, msg.message.content, read-only)` };
  }));

  if (fs.existsSync(execVerifier)) {
    checks.push(runCheck('node_syntax_exec_verifier', () => nodeSyntaxCheck(execVerifier)));
  }
  if (fs.existsSync(execGate)) {
    checks.push(runCheck('node_syntax_exec_gate', () => nodeSyntaxCheck(execGate)));
  }
  if (fs.existsSync(execGuard)) {
    checks.push(runCheck('node_syntax_exec_guard', () => nodeSyntaxCheck(execGuard)));
  }

  checks.push(runCheck('exec_gate_registered_in_settings', () => {
    const settingsPath = path.join(HOME, '.claude', 'settings.json');
    return grepCheck(settingsPath, 'execution-result-gate.js', 'execution-result-gate registered in settings.json');
  }));

  checks.push(runCheck('exec_guard_registered_in_settings', () => {
    const settingsPath = path.join(HOME, '.claude', 'settings.json');
    return grepCheck(settingsPath, 'execution-result-guard.js', 'execution-result-guard registered in settings.json');
  }));

  checks.push(runCheck('stop_marker_supports_no_stop_marker', () =>
    grepCheck(stopMarker, '--no-stop-marker', '--no-stop-marker flag in review-stop-marker.js')));

  checks.push(runCheck('writer_supports_no_stop_marker', () =>
    grepCheck(writer, '--no-stop-marker', '--no-stop-marker flag in review-result-writer.sh')));

  // Writer-required gate static checks
  const intentMarker = path.join(HOME, '.claude', 'scripts', 'hooks', 'review-intent-marker.js');
  const writerGate   = path.join(HOME, '.claude', 'scripts', 'hooks', 'review-writer-required-gate.js');

  if (fs.existsSync(intentMarker)) {
    checks.push(runCheck('node_syntax_intent_marker', () => nodeSyntaxCheck(intentMarker)));
    checks.push(runCheck('intent_marker_regex_safe', () =>
      grepCheck(intentMarker, '/review\\b', '/review\\b regex in review-intent-marker.js')));
    checks.push(runCheck('intent_marker_status_intent', () =>
      grepCheck(intentMarker, "status: 'intent'", "status: 'intent' written by review-intent-marker.js")));
  }

  if (fs.existsSync(writerGate)) {
    checks.push(runCheck('node_syntax_writer_gate', () => nodeSyntaxCheck(writerGate)));
    checks.push(runCheck('writer_gate_checks_writer_called', () =>
      grepCheck(writerGate, 'writer_called', 'writer_called status check in review-writer-required-gate.js')));
  }

  checks.push(runCheck('writer_updates_intent_marker', () =>
    grepCheck(writer, 'writer_called', 'writer_called marker update in review-result-writer.sh')));

  checks.push(runCheck('intent_marker_registered_in_settings', () => {
    const settingsPath = path.join(HOME, '.claude', 'settings.json');
    return grepCheck(settingsPath, 'review-intent-marker.js', 'review-intent-marker registered in settings.json');
  }));

  checks.push(runCheck('writer_gate_registered_in_settings', () => {
    const settingsPath = path.join(HOME, '.claude', 'settings.json');
    return grepCheck(settingsPath, 'review-writer-required-gate.js', 'review-writer-required-gate registered in settings.json');
  }));

  // Watch state integrity static checks
  const watcherAlive  = path.join(HOME, '.claude', 'handoff', 'bin', 'watcher-alive');
  const codexSendWait = path.join(HOME, '.claude', 'handoff', 'bin', 'codex-send-wait');
  const watchStateSh  = path.join(HOME, '.claude', 'handoff', 'lib', 'watch-state.sh');

  checks.push(runCheck('bash_syntax_watcher_alive', () => bashSyntaxCheck(watcherAlive)));
  checks.push(runCheck('bash_syntax_codex_send_wait', () => bashSyntaxCheck(codexSendWait)));
  checks.push(runCheck('bash_syntax_watch_state_sh', () => bashSyntaxCheck(watchStateSh)));

  const statePathsSh = path.join(HOME, '.claude', 'handoff', 'lib', 'state-paths.sh');
  checks.push(runCheck('bash_syntax_state_paths_sh', () => bashSyntaxCheck(statePathsSh)));

  // state-paths.sh must use ${VAR:=...} so verifier isolated tests can inject
  // a temporary HANDOFF_ROOT without overwriting already-exported env vars.
  checks.push(runCheck('state_paths_respects_env_override', () => {
    const content = fs.readFileSync(statePathsSh, 'utf8');
    // Every HANDOFF_* assignment must be done via the no-op-if-set form: : "${VAR:=...}"
    // Reject bare unconditional assignments like: HANDOFF_ROOT="..."
    const bareAssignRe = /^(?!#)\s*HANDOFF_\w+\s*=(?!.*\$\{[A-Z_]+:-)/m;
    if (bareAssignRe.test(content)) {
      throw new Error(
        'state-paths.sh contains bare HANDOFF_* assignment — must use `: "${VAR:=...}"` form so env overrides are respected'
      );
    }
    if (!content.includes('HANDOFF_ROOT:=')) {
      throw new Error('state-paths.sh missing HANDOFF_ROOT:= default — env override pattern not implemented');
    }
    return { status: 'PASS', evidence: 'state-paths.sh uses ${VAR:=...} for all HANDOFF_* paths' };
  }));

  checks.push(runCheck('watcher_alive_no_side_effects', () => {
    const content = fs.readFileSync(watcherAlive, 'utf8');
    // watcher-alive must never delete the pidfile (no-side-effect contract)
    if (/rm\s+-f\s+[^\n]*HANDOFF_PID/.test(content)) {
      throw new Error('watcher-alive contains rm -f $HANDOFF_PID — violates read-only contract');
    }
    return { status: 'PASS', evidence: 'watcher-alive has no pidfile deletion (read-only)' };
  }));

  checks.push(runCheck('codex_watch_no_stderr_discard', () => {
    const content = fs.readFileSync(codexWatch, 'utf8');
    // The old pattern was: echo "$prompt" | codex ... 2>/dev/null
    // Match "| codex" (pipe into codex CLI) followed by 2>/dev/null on the same line.
    // This avoids matching pgrep -f 'codex-watch' 2>/dev/null which is benign.
    if (/\|\s*codex\b[^\n]*2>\/dev\/null/.test(content)) {
      throw new Error('codex-watch pipes into codex with 2>/dev/null — stderr is being discarded');
    }
    return { status: 'PASS', evidence: 'codex-watch does not discard codex exec stderr' };
  }));

  checks.push(runCheck('codex_watch_has_retry', () =>
    grepCheck(codexWatch, 'max_attempts', 'codex-watch retry logic (max_attempts)')));

  checks.push(runCheck('codex_watch_saves_stderr_artifact', () =>
    grepCheck(codexWatch, 'stderr_file', 'codex-watch saves .stderr artifact')));

  checks.push(runCheck('codex_watch_saves_exit_artifact', () =>
    grepCheck(codexWatch, 'exit_file', 'codex-watch saves .exit artifact')));

  checks.push(runCheck('codex_watch_saves_attempts_artifact', () =>
    grepCheck(codexWatch, 'attempts_file', 'codex-watch saves .attempts artifact')));

  checks.push(runCheck('codex_watch_has_timeout_runner', () =>
    grepCheck(codexWatch, 'run_codex_with_timeout', 'codex-watch uses run_codex_with_timeout')));

  checks.push(runCheck('codex_send_wait_handles_degraded', () =>
    grepCheck(codexSendWait, 'DEGRADED_HEARTBEAT_ONLY', 'codex-send-wait handles DEGRADED_HEARTBEAT_ONLY')));

  checks.push(runCheck('codex_send_wait_uses_watch_state', () =>
    grepCheck(codexSendWait, 'watch_state', 'codex-send-wait uses shared watch_state()')));

  return checks;
}

function isolatedWriterCheck() {
  const checks = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-chain-verify-'));
  const fakeHome = tmpDir;
  const fakeBinDir = path.join(fakeHome, '.claude', 'handoff', 'bin');
  const fakeBaselineDir = path.join(fakeHome, '.claude', 'review-baselines');
  fs.mkdirSync(fakeBinDir, { recursive: true });
  fs.mkdirSync(fakeBaselineDir, { recursive: true });

  const malformedScript = `#!/usr/bin/env bash
echo "# Plan Review Result"
echo ""
echo "VERDICT: APPROVED"
echo ""
echo "Some text without proper structure"
`;
  const fakeSendWait = path.join(fakeBinDir, 'codex-send-wait');
  fs.writeFileSync(fakeSendWait, malformedScript, { mode: 0o755 });

  const validScript = `#!/usr/bin/env bash
echo "# Plan Review Result"
echo ""
echo "VERDICT: APPROVED"
echo "REVIEW_DOMAIN: ai_infra"
echo "REVIEW_MODE: single_pass"
echo "REVIEW_DELTA_SCOPE: full_matrix"
echo ""
echo "## Scope Checked"
echo ""
echo "| face | result | evidence |"
echo "|------|--------|----------|"
echo "| trigger surface | pass | verified |"
echo ""
echo "## Findings"
echo ""
echo "None"
echo ""
echo "## Residual Risk"
echo ""
echo "none"
`;
  const fakeSendWaitValid = path.join(tmpDir, 'codex-send-wait-valid');
  fs.writeFileSync(fakeSendWaitValid, validScript, { mode: 0o755 });

  const capsuleContent = `REVIEW_KIND: plan
REVIEW_DOMAIN: ai_infra
REVIEW_FOCUS: trigger surface; validation/runtime health
REVIEW_FOCUS_SOURCE: plan
PLAN_ALIGNMENT_PRESENT: true
PLAN_REVIEW_ALIGNMENT: test alignment
DOMAIN_OVERRIDE_REASON: N/A
REVIEW_MODE: single_pass
REVIEW_ROUND: initial
REVIEW_DELTA_SCOPE: full_matrix
PREVIOUS_FINDINGS: N/A
ONE_REVIEW_ONLY: true
PROJECT_ROOT: /tmp/test
`;
  const capsulePath = path.join(tmpDir, 'capsule.txt');
  fs.writeFileSync(capsulePath, capsuleContent);

  const writerPath = path.join(HOME, '.claude', 'scripts', 'review-result-writer.sh');

  // Test malformed: should output MALFORMED, not APPROVED
  checks.push(runCheck('isolated_writer_malformed', () => {
    const r = spawnSync('bash', [writerPath,
      '--capsule-file', capsulePath,
      '--baseline-key', 'test-malformed',
      '--review-kind', 'plan',
      '--cwd', tmpDir,
    ], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, HOME: fakeHome, PATH: process.env.PATH },
    });
    const out = (r.stdout || '') + (r.stderr || '');
    if (!out.includes('MALFORMED')) {
      throw new Error(`Expected MALFORMED in output, got: ${out.slice(0, 300)}`);
    }

    const baselineFile = path.join(fakeBaselineDir, 'test-malformed', 'latest-plan-baseline.json');
    if (fs.existsSync(baselineFile)) {
      const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
      if (baseline.verdict === 'APPROVED' || baseline.verdict === 'REQUIRES_CHANGES') {
        throw new Error(`Baseline verdict should be MALFORMED or N/A, got: ${baseline.verdict}`);
      }
    }
    return { status: 'PASS', evidence: 'malformed input produces MALFORMED verdict, not APPROVED' };
  }));

  // Test valid: should produce approved APPROVED
  checks.push(runCheck('isolated_writer_valid', () => {
    const fakeHome2 = fs.mkdtempSync(path.join(os.tmpdir(), 'review-chain-valid-'));
    const fakeBin2 = path.join(fakeHome2, '.claude', 'handoff', 'bin');
    const fakeBaseline2 = path.join(fakeHome2, '.claude', 'review-baselines');
    fs.mkdirSync(fakeBin2, { recursive: true });
    fs.mkdirSync(fakeBaseline2, { recursive: true });
    fs.copyFileSync(fakeSendWaitValid, path.join(fakeBin2, 'codex-send-wait'));
    fs.chmodSync(path.join(fakeBin2, 'codex-send-wait'), 0o755);

    const r = spawnSync('bash', [writerPath,
      '--capsule-file', capsulePath,
      '--baseline-key', 'test-valid',
      '--review-kind', 'plan',
      '--cwd', tmpDir,
    ], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, HOME: fakeHome2, PATH: process.env.PATH },
    });
    const out = (r.stdout || '') + (r.stderr || '');
    if (!out.includes('APPROVED')) {
      throw new Error(`Expected APPROVED in output, got: ${out.slice(0, 300)}`);
    }

    const baselineFile = path.join(fakeBaseline2, 'test-valid', 'latest-plan-baseline.json');
    if (fs.existsSync(baselineFile)) {
      const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
      if (baseline.verdict !== 'APPROVED') {
        throw new Error(`Baseline verdict should be APPROVED, got: ${baseline.verdict}`);
      }
      if (!baseline.last_review_focus || baseline.last_review_focus.length === 0) {
        throw new Error('Baseline should have saved last_review_focus');
      }
    }

    // cleanup
    try { fs.rmSync(fakeHome2, { recursive: true, force: true }); } catch {}
    return { status: 'PASS', evidence: 'valid input produces approved APPROVED with review_focus saved' };
  }));

  // cleanup
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  return checks;
}

function fakeWatchCheck() {
  const checks = [];
  const codexWatch = path.join(HOME, '.claude', 'handoff', 'bin', 'codex-watch');

  // Actually exercise codex-watch's build_review_prompt function — not just check
  // capsule strings. Source codex-watch (now guarded by BASH_SOURCE check) and
  // call build_review_prompt with a controlled capsule, asserting the prompt
  // contains the focus instruction line that codex-watch should inject.
  checks.push(runCheck('fake_watch_focus_injection', () => {
    const capsuleContent = `REVIEW_KIND: plan
REVIEW_DOMAIN: ai_infra
REVIEW_FOCUS: trigger surface; validation/runtime health
REVIEW_FOCUS_SOURCE: plan
REVIEW_DELTA_SCOPE: full_matrix
PLAN_ALIGNMENT_PRESENT: true
`;

    const r = spawnSync('bash', [
      '-c',
      `source "${codexWatch}"; build_review_prompt "$1"`,
      '_',
      capsuleContent,
    ], { encoding: 'utf8', timeout: 10000 });

    if (r.status !== 0) {
      throw new Error(`build_review_prompt failed (exit ${r.status}): ${(r.stderr || '').slice(0, 200)}`);
    }

    const prompt = r.stdout || '';
    const hasFocusLine = prompt.includes('REVIEW_FOCUS (source: plan): trigger surface; validation/runtime health');
    const hasMustUse = prompt.includes("MUST use these focus items");

    if (!hasFocusLine) {
      throw new Error('Real codex-watch prompt missing focus injection line');
    }
    if (!hasMustUse) {
      throw new Error('Real codex-watch prompt missing "MUST use these focus items" instruction');
    }
    return { status: 'PASS', evidence: 'codex-watch build_review_prompt injects focus line + MUST instruction' };
  }));

  // Negative test: when REVIEW_FOCUS is N/A, the focus instruction must NOT appear.
  // This catches a regression where the injection block becomes hardcoded and
  // ignores the absent/N-A case.
  checks.push(runCheck('fake_watch_focus_absent_when_na', () => {
    const capsuleContent = `REVIEW_KIND: code
REVIEW_DOMAIN: app_code
REVIEW_FOCUS: N/A
REVIEW_FOCUS_SOURCE: domain_matrix
REVIEW_DELTA_SCOPE: full_matrix
PLAN_ALIGNMENT_PRESENT: false
`;

    const r = spawnSync('bash', [
      '-c',
      `source "${codexWatch}"; build_review_prompt "$1"`,
      '_',
      capsuleContent,
    ], { encoding: 'utf8', timeout: 10000 });

    if (r.status !== 0) {
      throw new Error(`build_review_prompt failed (exit ${r.status}): ${(r.stderr || '').slice(0, 200)}`);
    }

    const prompt = r.stdout || '';
    if (prompt.includes("MUST use these focus items")) {
      throw new Error('Focus instruction leaked into prompt when REVIEW_FOCUS=N/A');
    }
    if (prompt.includes('REVIEW_FOCUS (source:')) {
      throw new Error('REVIEW_FOCUS line leaked into prompt when REVIEW_FOCUS=N/A');
    }
    return { status: 'PASS', evidence: 'no focus instruction when REVIEW_FOCUS=N/A' };
  }));

  return checks;
}

function isolatedWatchChecks() {
  const checks = [];
  const codexWatchPath = path.join(HOME, '.claude', 'handoff', 'bin', 'codex-watch');

  const baseCapsule = [
    'REVIEW_KIND: code',
    'REVIEW_DOMAIN: other',
    'REVIEW_FOCUS: N/A',
    'REVIEW_FOCUS_SOURCE: test',
    'REVIEW_DELTA_SCOPE: full_matrix',
    'PLAN_ALIGNMENT_PRESENT: false',
    '',
  ].join('\n');

  const validReviewOutput = [
    '# Code Review Result',
    '',
    'VERDICT: APPROVED',
    'REVIEW_DOMAIN: other',
    'REVIEW_MODE: single_pass',
    'REVIEW_DELTA_SCOPE: full_matrix',
    '',
    '## Scope Checked',
    '',
    '| 检查面 | 结论 | 证据（≤30字） |',
    '|--------|------|--------------|',
    '| test   | pass | verified     |',
    '',
    '## Findings',
    '',
    'None',
    '',
    '## Residual Risk',
    '',
    'none',
  ].join('\n');

  // Test 1: codex exec fails → .stderr/.exit/.attempts created, status=failed
  checks.push(runCheck('isolated_watch_exec_fail_artifacts', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-fail-'));
    const activeDir  = path.join(tmpRoot, 'active');
    const archiveDir = path.join(tmpRoot, 'archive');
    const stateDir   = path.join(tmpRoot, 'state');
    const fakeBinDir = path.join(tmpRoot, 'bin');
    fs.mkdirSync(activeDir, { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });

    // fake codex: always fails with stderr
    const fakeCodex = path.join(fakeBinDir, 'codex');
    fs.writeFileSync(fakeCodex,
      '#!/bin/bash\necho "codex internal error" >&2\nexit 1\n',
      { mode: 0o755 });

    const jobId = `fail-${Date.now()}`;
    const capsulePath = path.join(activeDir, `${jobId}.capsule`);
    const metaPath    = path.join(activeDir, `${jobId}.meta`);
    const statusPath  = path.join(activeDir, `${jobId}.status`);
    fs.writeFileSync(capsulePath, baseCapsule);
    fs.writeFileSync(metaPath, `CWD=${os.tmpdir()}\nMODE=review-only\n`);
    fs.writeFileSync(statusPath, 'queued');

    const newPath = `${fakeBinDir}:${process.env.PATH}`;
    spawnSync('bash', ['-c', `
      export HANDOFF_ROOT="${tmpRoot}"
      export HANDOFF_BIN="${path.join(HOME, '.claude', 'handoff', 'bin')}"
      export HANDOFF_ACTIVE="${activeDir}"
      export HANDOFF_ARCHIVE="${archiveDir}"
      export HANDOFF_STATE="${stateDir}"
      export HANDOFF_PID="${stateDir}/codex-watch.pid"
      export HANDOFF_LOG="${stateDir}/codex-watch.log"
      export CODEX_EXEC_TIMEOUT=10
      source "${codexWatchPath}"
      process_capsule "${capsulePath}"
    `], { encoding: 'utf8', timeout: 60000, env: { ...process.env, PATH: newPath } });

    const statusFinal   = fs.existsSync(statusPath) ? fs.readFileSync(statusPath, 'utf8').trim() : 'missing';
    const stderrExists  = fs.existsSync(path.join(activeDir, `${jobId}.stderr`));
    const exitExists    = fs.existsSync(path.join(activeDir, `${jobId}.exit`));
    const attemptsExist = fs.existsSync(path.join(activeDir, `${jobId}.attempts`));

    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}

    if (statusFinal !== 'failed') throw new Error(`Expected status=failed, got '${statusFinal}'`);
    if (!stderrExists)  throw new Error('.stderr artifact not created on exec failure');
    if (!exitExists)    throw new Error('.exit artifact not created on exec failure');
    if (!attemptsExist) throw new Error('.attempts artifact not created on exec failure');

    return { status: 'PASS', evidence: 'codex exec fail: status=failed with .stderr/.exit/.attempts artifacts' };
  }));

  // Test 2: first attempt fails, second succeeds → status=done, 2 attempt records
  checks.push(runCheck('isolated_watch_retry_success', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-retry-'));
    const activeDir  = path.join(tmpRoot, 'active');
    const archiveDir = path.join(tmpRoot, 'archive');
    const stateDir   = path.join(tmpRoot, 'state');
    const fakeBinDir = path.join(tmpRoot, 'bin');
    fs.mkdirSync(activeDir, { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });

    const counterFile = path.join(tmpRoot, 'counter');
    fs.writeFileSync(counterFile, '0');

    // fake codex: exit 1 on attempt 1, valid review on attempt 2
    const fakeCodex = path.join(fakeBinDir, 'codex');
    fs.writeFileSync(fakeCodex,
      `#!/bin/bash
count=$(cat "${counterFile}" 2>/dev/null || echo 0)
count=$((count + 1))
echo "$count" > "${counterFile}"
if [[ $count -eq 1 ]]; then
  echo "transient error" >&2
  exit 1
fi
cat <<'REVIEW'
${validReviewOutput}
REVIEW
exit 0
`,
      { mode: 0o755 });

    const jobId = `retry-${Date.now()}`;
    const capsulePath = path.join(activeDir, `${jobId}.capsule`);
    const metaPath    = path.join(activeDir, `${jobId}.meta`);
    const statusPath  = path.join(activeDir, `${jobId}.status`);
    fs.writeFileSync(capsulePath, baseCapsule);
    fs.writeFileSync(metaPath, `CWD=${os.tmpdir()}\nMODE=review-only\n`);
    fs.writeFileSync(statusPath, 'queued');

    const newPath = `${fakeBinDir}:${process.env.PATH}`;
    spawnSync('bash', ['-c', `
      export HANDOFF_ROOT="${tmpRoot}"
      export HANDOFF_BIN="${path.join(HOME, '.claude', 'handoff', 'bin')}"
      export HANDOFF_ACTIVE="${activeDir}"
      export HANDOFF_ARCHIVE="${archiveDir}"
      export HANDOFF_STATE="${stateDir}"
      export HANDOFF_PID="${stateDir}/codex-watch.pid"
      export HANDOFF_LOG="${stateDir}/codex-watch.log"
      export CODEX_EXEC_TIMEOUT=10
      source "${codexWatchPath}"
      process_capsule "${capsulePath}"
    `], { encoding: 'utf8', timeout: 60000, env: { ...process.env, PATH: newPath } });

    const statusFinal    = fs.existsSync(statusPath) ? fs.readFileSync(statusPath, 'utf8').trim() : 'missing';
    const attemptsPath   = path.join(activeDir, `${jobId}.attempts`);
    const attemptsContent = fs.existsSync(attemptsPath) ? fs.readFileSync(attemptsPath, 'utf8') : '';
    const attemptLines   = (attemptsContent.match(/attempt=/g) || []).length;

    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}

    if (statusFinal !== 'done') throw new Error(`Expected status=done after retry, got '${statusFinal}'`);
    if (attemptLines < 2) throw new Error(`Expected 2 attempt records, got ${attemptLines}`);

    return { status: 'PASS', evidence: `retry success: status=done, ${attemptLines} attempt records` };
  }));

  // Test 3: codex timeout (short) → .exit=124, status=failed (queue not blocked)
  checks.push(runCheck('isolated_watch_timeout_no_block', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-timeout-'));
    const activeDir  = path.join(tmpRoot, 'active');
    const archiveDir = path.join(tmpRoot, 'archive');
    const stateDir   = path.join(tmpRoot, 'state');
    const fakeBinDir = path.join(tmpRoot, 'bin');
    fs.mkdirSync(activeDir, { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });

    // fake codex: sleeps forever
    const fakeCodex = path.join(fakeBinDir, 'codex');
    fs.writeFileSync(fakeCodex, '#!/bin/bash\nsleep 999\n', { mode: 0o755 });

    const jobId = `timeout-${Date.now()}`;
    const capsulePath = path.join(activeDir, `${jobId}.capsule`);
    const metaPath    = path.join(activeDir, `${jobId}.meta`);
    const statusPath  = path.join(activeDir, `${jobId}.status`);
    fs.writeFileSync(capsulePath, baseCapsule);
    fs.writeFileSync(metaPath, `CWD=${os.tmpdir()}\nMODE=review-only\n`);
    fs.writeFileSync(statusPath, 'queued');

    const newPath = `${fakeBinDir}:${process.env.PATH}`;
    const startMs = Date.now();
    // CODEX_EXEC_TIMEOUT=5 means 2 attempts * 5s each = max ~14s total
    spawnSync('bash', ['-c', `
      export HANDOFF_ROOT="${tmpRoot}"
      export HANDOFF_BIN="${path.join(HOME, '.claude', 'handoff', 'bin')}"
      export HANDOFF_ACTIVE="${activeDir}"
      export HANDOFF_ARCHIVE="${archiveDir}"
      export HANDOFF_STATE="${stateDir}"
      export HANDOFF_PID="${stateDir}/codex-watch.pid"
      export HANDOFF_LOG="${stateDir}/codex-watch.log"
      export CODEX_EXEC_TIMEOUT=5
      source "${codexWatchPath}"
      process_capsule "${capsulePath}"
    `], { encoding: 'utf8', timeout: 120000, env: { ...process.env, PATH: newPath } });
    const elapsed = Date.now() - startMs;

    const exitPath  = path.join(activeDir, `${jobId}.exit`);
    const exitCode  = fs.existsSync(exitPath) ? fs.readFileSync(exitPath, 'utf8').trim() : 'missing';
    const statusFinal = fs.existsSync(statusPath) ? fs.readFileSync(statusPath, 'utf8').trim() : 'missing';

    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}

    if (elapsed > 60000) throw new Error(`process_capsule took ${elapsed}ms — timeout not working`);
    if (exitCode !== '124') throw new Error(`Expected .exit=124 for timeout, got '${exitCode}'`);
    if (statusFinal !== 'failed') throw new Error(`Expected status=failed after timeout, got '${statusFinal}'`);

    return { status: 'PASS', evidence: `timeout: .exit=124, status=failed, elapsed=${Math.round(elapsed/1000)}s` };
  }));

  return checks;
}

function runtimeChecks() {
  const checks = [];

  const activeDir = path.join(HOME, '.claude', 'handoff', 'active');
  if (fs.existsSync(activeDir)) {
    const jobs = fs.readdirSync(activeDir).filter(f => f.endsWith('.json'));
    for (const job of jobs) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(activeDir, job), 'utf8'));
        if (data.status === 'running' || data.status === 'pending') {
          return {
            checks: [{ id: 'active_job_check', status: 'BLOCKED', evidence: `Active job: ${job}` }],
            blocked: true,
            blockedReason: `Codex watch has active job: ${job}. Cannot restart.`,
          };
        }
      } catch {}
    }
  }

  const watcherAlive = path.join(HOME, '.claude', 'handoff', 'bin', 'watcher-alive');
  checks.push(runCheck('watcher_alive', () => {
    if (!fs.existsSync(watcherAlive)) {
      throw new Error('watcher-alive script not found');
    }
    const r = spawnSync('bash', [watcherAlive], { encoding: 'utf8', timeout: 15000 });
    if (r.status !== 0) {
      throw new Error(`watcher-alive returned ${r.status}: ${(r.stderr || r.stdout || '').slice(0, 200)}`);
    }
    return { status: 'PASS', evidence: 'watcher-alive returned 0' };
  }));

  return { checks, blocked: false };
}

function liveSmokeCheck() {
  const checks = [];
  const codexSendWait = path.join(HOME, '.claude', 'handoff', 'bin', 'codex-send-wait');

  checks.push(runCheck('live_smoke', () => {
    if (!fs.existsSync(codexSendWait)) {
      throw new Error('codex-send-wait not found');
    }

    const minCapsule = `REVIEW_KIND: plan
REVIEW_DOMAIN: other
REVIEW_FOCUS: smoke test
REVIEW_FOCUS_SOURCE: reviewer_inferred
PLAN_ALIGNMENT_PRESENT: false
PLAN_REVIEW_ALIGNMENT: N/A
DOMAIN_OVERRIDE_REASON: N/A
REVIEW_MODE: single_pass
REVIEW_ROUND: initial
REVIEW_DELTA_SCOPE: full_matrix
PREVIOUS_FINDINGS: N/A
ONE_REVIEW_ONLY: true
PROJECT_ROOT: /tmp/smoke
PROJECT_GOAL: Smoke test for review chain verification
PROJECT_GOAL_SOURCE: claude_summary
CURRENT_TASK_GOAL: Verify review chain is functional
SUCCESS_CRITERIA: Codex returns structured review result
IN_SCOPE: smoke test only
OUT_OF_SCOPE: everything else
USER_ACCEPTED_DECISIONS: N/A
CHANGESET_OR_PLAN: This is a smoke test capsule. No actual changes to review.
VALIDATION_EVIDENCE: N/A
KNOWN_LIMITATIONS: smoke test only
BASELINE_CONFIDENCE: low
BASELINE: Smoke test baseline — no real project
REVIEW_RULES: Standard review rules apply
`;
    const tmpCapsule = path.join(os.tmpdir(), `review-chain-smoke-${Date.now()}.txt`);
    fs.writeFileSync(tmpCapsule, minCapsule);

    const r = spawnSync(codexSendWait, [
      '--cwd', '/tmp',
      '--mode', 'review-only',
      '--payload-file', tmpCapsule,
    ], { encoding: 'utf8', timeout: 120000 });

    try { fs.unlinkSync(tmpCapsule); } catch {}

    // Build diagnostic info for failure messages
    const diagExit   = `exit=${r.status}`;
    const diagStderr = (r.stderr || '').slice(0, 300).trim();
    const diagStdout = (r.stdout || '').slice(0, 300).trim();
    const diagSuffix = ` | ${diagExit}${diagStderr ? ' | stderr: ' + diagStderr : ''}${diagStdout ? ' | stdout: ' + diagStdout : ''}`;

    if (r.status !== 0) {
      throw new Error(`Live smoke: codex-send-wait returned non-zero${diagSuffix}`);
    }

    const out = r.stdout || '';
    const hasHeader = out.includes('# Plan Review Result') || out.includes('# Code Review Result');
    const hasVerdict = /VERDICT:\s*(APPROVED|REQUIRES_CHANGES)/i.test(out);
    const hasScopeChecked = out.includes('Scope Checked');
    const hasFindings = out.includes('## Findings');
    const hasResidualRisk = out.includes('## Residual Risk');

    if (!hasHeader) throw new Error(`Live smoke: missing Review Result header${diagSuffix}`);
    if (!hasVerdict) throw new Error(`Live smoke: missing VERDICT${diagSuffix}`);
    if (!hasScopeChecked) throw new Error(`Live smoke: missing Scope Checked${diagSuffix}`);
    if (!hasFindings) throw new Error(`Live smoke: missing Findings section${diagSuffix}`);
    if (!hasResidualRisk) throw new Error(`Live smoke: missing Residual Risk section${diagSuffix}`);

    return { status: 'PASS', evidence: 'live smoke returned structured review result with all required sections' };
  }));

  return checks;
}

function writePassMarker(result, fileHashes, sessionId) {
  const markerDir = path.join(STATE_DIR, 'pass');
  fs.mkdirSync(markerDir, { recursive: true });

  const marker = {
    schema_version: 1,
    status: 'PASS',
    session_id: sessionId,
    created_at: new Date().toISOString(),
    profile: 'required',
    file_hashes: fileHashes,
    checks: result.checks,
    live_smoke: result.liveSmoke || { status: 'N/A', job_id: null, evidence: 'not run' },
  };

  const markerPath = path.join(markerDir, `${sessionId}.json`);
  const tmp = markerPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(marker, null, 2));
  fs.renameSync(tmp, markerPath);
  return markerPath;
}

function main() {
  const opts = parseArgs();
  const sessionId = process.env.CLAUDE_SESSION_ID || `manual-${Date.now()}`;
  const result = { status: 'PASS', checks: [], marker_path: null, file_hashes: {}, blocked_reason: null, liveSmoke: null };

  // Static checks (always run)
  const staticResults = staticChecks();
  result.checks.push(...staticResults);

  if (opts.profile === 'static') {
    const failed = result.checks.filter(c => c.status === 'FAIL');
    result.status = failed.length > 0 ? 'FAIL' : 'PASS';
    result.file_hashes = collectFileHashes(SENSITIVE_PATHS);
    output(result, opts);
    process.exit(result.status === 'PASS' ? 0 : 1);
  }

  // Required profile: add isolated writer, fake watch, runtime, live smoke
  const writerChecks = isolatedWriterCheck();
  result.checks.push(...writerChecks);

  const watchChecks = fakeWatchCheck();
  result.checks.push(...watchChecks);

  const isolatedWatchResults = isolatedWatchChecks();
  result.checks.push(...isolatedWatchResults);

  const rtResult = runtimeChecks();
  result.checks.push(...rtResult.checks);

  if (rtResult.blocked) {
    result.status = 'BLOCKED';
    result.blocked_reason = rtResult.blockedReason;
    result.file_hashes = collectFileHashes(SENSITIVE_PATHS);
    output(result, opts);
    process.exit(2);
  }

  // Live smoke
  const smokeChecks = liveSmokeCheck();
  result.checks.push(...smokeChecks);
  result.liveSmoke = smokeChecks[0] || { status: 'N/A', evidence: 'not run' };

  result.file_hashes = collectFileHashes(SENSITIVE_PATHS);

  const failed = result.checks.filter(c => c.status === 'FAIL');
  const blocked = result.checks.filter(c => c.status === 'BLOCKED');

  if (blocked.length > 0) {
    result.status = 'BLOCKED';
    result.blocked_reason = blocked.map(c => c.evidence).join('; ');
  } else if (failed.length > 0) {
    result.status = 'FAIL';
  } else {
    result.status = 'PASS';
  }

  if (result.status === 'PASS' && opts.writeMarker) {
    result.marker_path = writePassMarker(result, result.file_hashes, sessionId);
  }

  output(result, opts);
  process.exit(result.status === 'PASS' ? 0 : (result.status === 'BLOCKED' ? 2 : 1));
}

function output(result, opts) {
  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(`${result.status}\n`);
    for (const c of result.checks) {
      process.stdout.write(`  ${c.status} ${c.id}: ${c.evidence}\n`);
    }
    if (result.marker_path) {
      process.stdout.write(`Marker: ${result.marker_path}\n`);
    }
    if (result.blocked_reason) {
      process.stdout.write(`Blocked: ${result.blocked_reason}\n`);
    }
  }
}

main();
