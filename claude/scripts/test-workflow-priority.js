'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const testHome = path.join(process.env.TMPDIR || '/tmp/claude', 'guard-test-' + Date.now());
fs.mkdirSync(testHome, { recursive: true });

process.env.HOME = testHome;
const lib = require('/Users/praise/.claude/scripts/lib/global-workflow-priority.js');

let passed = 0, failed = 0;

function ok(cond, label) {
  if (cond) { console.log('✓', label); passed++; }
  else { console.error('✗ FAIL:', label); failed++; }
}

// ── Marker lifecycle ─────────────────────────────────────────────────────────
const sid = 'test-session-abc123';
lib.writeWorkdayMarker(sid, 'workday-sod', '开工');
const m = lib.readWorkdayMarker(sid);
ok(m.active === true, 'readWorkdayMarker: active');
ok(m.workflow === 'workday-sod', 'readWorkdayMarker: workflow');
lib.clearWorkdayMarker(sid, 'test');
ok(lib.readWorkdayMarker(sid).active === false, 'clearWorkdayMarker: active=false');

// ── Expired marker ───────────────────────────────────────────────────────────
const expiredPath = path.join(lib.STATE_DIR, 'expired-session.json');
fs.writeFileSync(expiredPath, JSON.stringify({
  session_id: 'expired-session', workflow: 'workday-eod',
  started_at: new Date(Date.now() - 2*3600*1000).toISOString(),
  expires_at: new Date(Date.now() - 60*1000).toISOString(),
  prompt_head: '收工',
}));
const m3 = lib.readWorkdayMarker('expired-session');
ok(m3.active === false, 'expired marker: active=false');
ok(fs.existsSync(expiredPath) === false, 'expired marker: file cleaned up');

// ── buildNoToolUnlockInstruction ─────────────────────────────────────────────
const instr = lib.buildNoToolUnlockInstruction(['Live/Persistent State', 'Code Review Handoff']);
ok(instr.includes('WorkflowPriority'), 'instruction: mentions WorkflowPriority');
ok(instr.includes('Live/Persistent State'), 'instruction: lists missing fields');

// ── Guard workday bypass ─────────────────────────────────────────────────────
const guardStateDir = path.join(testHome, '.claude', 'state', 'execution-result-gate');
fs.mkdirSync(guardStateDir, { recursive: true });
fs.writeFileSync(path.join(guardStateDir, 'stop-bypass-session.json'),
  JSON.stringify({ session_id: 'bypass-session', blocked_at: new Date().toISOString(), missing: ['## Execution Complete section'] }));

const gwpStateDir = path.join(testHome, '.claude', 'state', 'global-workflow-priority');
fs.mkdirSync(gwpStateDir, { recursive: true });
fs.writeFileSync(path.join(gwpStateDir, 'bypass-session.json'), JSON.stringify({
  session_id: 'bypass-session', workflow: 'workday-sod',
  started_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 90*60*1000).toISOString(),
  prompt_head: '开工',
}));

const guardInput = JSON.stringify({
  session_id: 'bypass-session',
  tool_name: 'Write',
  tool_input: { file_path: '/tmp/test.md', content: 'hello' },
});
const gr = spawnSync('node', ['/Users/praise/.claude/scripts/hooks/execution-result-guard.js'], {
  input: guardInput, encoding: 'utf8',
  env: { ...process.env, HOME: testHome },
});
const grOut = gr.stdout.trim();
const grParsed = grOut ? JSON.parse(grOut) : null;
const denied = grParsed && grParsed.hookSpecificOutput && grParsed.hookSpecificOutput.permissionDecision === 'deny';
ok(!denied, 'guard workday bypass: not denied');
ok((gr.stderr || '').includes('workday bypass active'), 'guard workday bypass: stderr says bypass active');

// ── Guard blocks non-workday session with stop marker ────────────────────────
fs.writeFileSync(path.join(guardStateDir, 'stop-blocked-session.json'),
  JSON.stringify({ session_id: 'blocked-session', blocked_at: new Date().toISOString(), missing: ['## Execution Complete section'] }));
const br = spawnSync('node', ['/Users/praise/.claude/scripts/hooks/execution-result-guard.js'], {
  input: JSON.stringify({ session_id: 'blocked-session', tool_name: 'Write', tool_input: {} }),
  encoding: 'utf8', env: { ...process.env, HOME: testHome },
});
const brOut = br.stdout.trim();
const brParsed = brOut ? JSON.parse(brOut) : null;
const blockDenied = brParsed && brParsed.hookSpecificOutput && brParsed.hookSpecificOutput.permissionDecision === 'deny';
ok(blockDenied === true, 'guard blocks non-workday session: denied');

// ── Gate workday bypass (no stop marker written when workday active) ──────────
const gateInput = JSON.stringify({
  session_id: 'gated-bypass-session',
  assistant_response: 'here is my response with no template',
});
// Write workday marker for gated-bypass-session
fs.writeFileSync(path.join(gwpStateDir, 'gated-bypass-session.json'), JSON.stringify({
  session_id: 'gated-bypass-session', workflow: 'workday-sod',
  started_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 90*60*1000).toISOString(),
  prompt_head: '开工',
}));
const gateR = spawnSync('node', ['/Users/praise/.claude/scripts/hooks/execution-result-gate.js'], {
  input: gateInput, encoding: 'utf8',
  env: { ...process.env, HOME: testHome },
});
const gateStopPath = path.join(guardStateDir, 'stop-gated-bypass-session.json');
ok(fs.existsSync(gateStopPath) === false, 'gate workday bypass: no stop marker written');
ok((gateR.stderr || '').includes('workday bypass active'), 'gate workday bypass: stderr says bypass active');

// ── Gate completion signal: no stop marker when response contains 开工简报 ────
// Regression for P1 bug: clearWorkdayMarker was called without return, causing
// gate to continue into mutation check and write a stop marker.
const completionSession = 'completion-signal-session';
// Write workday marker (active)
fs.writeFileSync(path.join(gwpStateDir, `${completionSession}.json`), JSON.stringify({
  session_id: completionSession, workflow: 'workday-sod',
  started_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 90*60*1000).toISOString(),
  prompt_head: '开工',
}));
// Simulate a fake transcript with a Write mutation (workday-status.json)
const fakeTranscriptPath = path.join(testHome, '.claude', 'projects', completionSession + '.jsonl');
fs.mkdirSync(path.dirname(fakeTranscriptPath), { recursive: true });
fs.writeFileSync(fakeTranscriptPath, JSON.stringify({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/tmp/workday-status.json', content: '{}' } }] }
}) + '\n');
const completionGateInput = JSON.stringify({
  session_id: completionSession,
  assistant_response: '## 开工简报 — 2026-04-28 | Test\n\n状态: working',
  transcript_path: fakeTranscriptPath,
});
const completionGateR = spawnSync('node', ['/Users/praise/.claude/scripts/hooks/execution-result-gate.js'], {
  input: completionGateInput, encoding: 'utf8',
  env: { ...process.env, HOME: testHome },
});
const completionStopPath = path.join(guardStateDir, `stop-${completionSession}.json`);
ok(fs.existsSync(completionStopPath) === false, 'gate completion signal: no stop marker written after 开工简报 with mutation');
ok((completionGateR.stderr || '').includes('skipping mutation gate'), 'gate completion signal: stderr says skipping mutation gate');

ok(lib.detectWorkflow('开工') === null, 'detectWorkflow: 开工 is not a skill');
ok(lib.detectWorkflow('收工') === null, 'detectWorkflow: 收工 is not a skill');
ok(lib.detectWorkflow('workday-sod') === null, 'detectWorkflow: workday-sod name is not a skill');
ok(lib.detectWorkflow('提交代码') === 'commit', 'detectWorkflow: 提交代码 still commit');

const upInput = JSON.stringify({ session_id: 'hook-test-session', prompt: '开工' });
const upR = spawnSync('node', ['/Users/praise/.claude/scripts/hooks/user-prompt-workflow-priority.js'], {
  input: upInput, encoding: 'utf8',
  env: { ...process.env, HOME: testHome },
});
ok((upR.stdout || '').trim() === '', 'hook 开工: no stdout (skill deleted)');
ok(lib.readWorkdayMarker('hook-test-session').active === false, 'hook 开工: no workday marker');

// ── UserPromptSubmit hook: commit with stop marker injects instruction ────────
fs.writeFileSync(path.join(guardStateDir, 'stop-commit-session.json'),
  JSON.stringify({ session_id: 'commit-session', blocked_at: new Date().toISOString(), missing: ['Code Review Handoff'] }));
const comInput = JSON.stringify({ session_id: 'commit-session', prompt: '提交代码' });
const comR = spawnSync('node', ['/Users/praise/.claude/scripts/hooks/user-prompt-workflow-priority.js'], {
  input: comInput, encoding: 'utf8',
  env: { ...process.env, HOME: testHome },
});
const comOut = JSON.parse(comR.stdout.trim());
ok(comOut.hookSpecificOutput.additionalContext && comOut.hookSpecificOutput.additionalContext.includes('WorkflowPriority'),
   'hook commit: injects WorkflowPriority instruction when stop marker exists');

// ── Cleanup ──────────────────────────────────────────────────────────────────
require('child_process').execSync('rm -rf "' + testHome + '"');

console.log('\n' + passed + '/' + (passed + failed) + ' tests passed');
if (failed > 0) process.exit(1);
