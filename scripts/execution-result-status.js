#!/usr/bin/env node
'use strict';

/**
 * execution-result-status.js — diagnostic tool
 *
 * Prints the current state of execution-result-gate stop markers and
 * global-workflow-priority workday markers.
 *
 * Usage:
 *   node ~/.claude/scripts/execution-result-status.js
 *   node ~/.claude/scripts/execution-result-status.js --json
 *   node ~/.claude/scripts/execution-result-status.js --clear <sessionId>
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const GATE_DIR = path.join(HOME, '.claude', 'state', 'execution-result-gate');
const GWP_DIR  = path.join(HOME, '.claude', 'state', 'global-workflow-priority');

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const clearIdx = args.indexOf('--clear');
const clearSid  = clearIdx !== -1 ? args[clearIdx + 1] : null;

if (clearSid) {
  const stopPath = path.join(GATE_DIR, `stop-${clearSid}.json`);
  if (fs.existsSync(stopPath)) {
    fs.unlinkSync(stopPath);
    console.log(`Cleared stop marker for session: ${clearSid}`);
  } else {
    console.log(`No stop marker found for session: ${clearSid}`);
  }
  process.exit(0);
}

function readDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.json'));
}

// ── Stop markers ──────────────────────────────────────────────────────────────
const stopFiles = readDir(GATE_DIR).filter(f => f.startsWith('stop-'));
const auditFiles = readDir(GATE_DIR).filter(f => f.startsWith('audit-'));

const stops = stopFiles.map(f => {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(GATE_DIR, f), 'utf8'));
    return { file: f, ...data };
  } catch { return { file: f, error: 'parse error' }; }
});

const audits = auditFiles.map(f => {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(GATE_DIR, f), 'utf8'));
    // Extract session_id from filename: audit-<sessionId>.json
    const sessionId = f.slice('audit-'.length, -'.json'.length);
    return { file: f, session_id: sessionId, ...data };
  } catch { return { file: f, error: 'parse error' }; }
});

// ── Workday markers ───────────────────────────────────────────────────────────
const workdayFiles = readDir(GWP_DIR);
const now = Date.now();

const workdays = workdayFiles.map(f => {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(GWP_DIR, f), 'utf8'));
    const expired = new Date(data.expires_at).getTime() < now;
    return { file: f, ...data, expired };
  } catch { return { file: f, error: 'parse error' }; }
});

if (jsonMode) {
  console.log(JSON.stringify({ stops, audits, workdays }, null, 2));
  process.exit(0);
}

// ── Human-readable output ─────────────────────────────────────────────────────
console.log('┌─ Execution Result Gate Status ──────────────────────────────┐');

if (stops.length === 0) {
  console.log('│  Stop markers: none (all sessions clear)');
} else {
  console.log(`│  Stop markers: ${stops.length} active`);
  for (const s of stops) {
    console.log(`│    • Session: ${s.session_id}`);
    console.log(`│      Blocked at: ${s.blocked_at}`);
    console.log(`│      Missing: ${(s.missing || []).join(', ')}`);
    console.log(`│      To clear: node ~/.claude/scripts/execution-result-status.js --clear ${s.session_id}`);
  }
}

if (workdays.length === 0) {
  console.log('│  Workday markers: none');
} else {
  console.log(`│  Workday markers: ${workdays.length}`);
  for (const w of workdays) {
    const status = w.expired ? '(EXPIRED)' : '(ACTIVE)';
    console.log(`│    • Session: ${w.session_id} ${status}`);
    console.log(`│      Workflow: ${w.workflow}  expires: ${w.expires_at}`);
  }
}

if (audits.length > 0) {
  console.log(`│  Audit records: ${audits.length}`);
  for (const a of audits) {
    console.log(`│    • ${a.session_id}: block_count=${a.block_count} last_status=${a.last_status}`);
  }
}

console.log('└─────────────────────────────────────────────────────────────┘');
