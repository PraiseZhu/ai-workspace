#!/usr/bin/env node
// Stop Hook — Skill Outcome Auto-Backfill
// For pending entries in ~/.claude/state/skill-runs.jsonl whose session_id matches
// the current session, scans the transcript AFTER each skill invocation and
// classifies outcome (success/failure/partial) + user_feedback (accepted/corrected/rejected).
//
// stdin: hook JSON { session_id, transcript_path, ... }
// stdout: forward stdin (Stop hook contract)
// exit 0 always (never block end-of-turn)
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const RUNS_FILE = path.join(os.homedir(), '.claude', 'state', 'skill-runs.jsonl');
const MAX_LOOKAHEAD_MESSAGES = 8;

// --- Signal patterns -------------------------------------------------------
const REJECTION_PATTERNS = [
  /撤回/, /删掉/, /取消/, /\brevert\b/i, /\bundo\b/i,
];
const CORRECTION_PATTERNS = [
  /以后别/, /不要再/, /不对/, /搞错/, /搞砸/, /又没/, /怎么不/, /错了/, /不该/,
  /\bdon'?t\b/i, /\bwrong\b/i, /\bstop doing\b/i, /\bnot like that\b/i, /\bno,?\s+not\b/i,
];
const FAILURE_PATTERNS = [
  /\berror\b/i, /\bfailed\b/i, /\bexception\b/i, /\bdoes\s*n'?t\s+work\b/i,
  /\bcrashed\b/i, /\bbroke\b/i, /Traceback/i, /SyntaxError/, /TypeError/,
  /失败/, /报错/, /崩了/, /不工作/,
];

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.on('data', (c) => { raw += c; });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(''));
  });
}

function loadJsonlLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

function safeParse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

// Extract text content from a transcript entry (Claude Code JSONL shape varies)
function extractText(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const msg = entry.message;
  if (msg && typeof msg === 'object') {
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((c) => (typeof c === 'string' ? c : (c && typeof c.text === 'string' ? c.text : '')))
        .join('\n');
    }
  }
  if (typeof entry.content === 'string') return entry.content;
  if (typeof entry.text === 'string') return entry.text;
  return '';
}

function entryRole(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return String(entry.role || entry.type || (entry.message && entry.message.role) || '').toLowerCase();
}

function entryTimestamp(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const t = entry.timestamp || entry.recorded_at || (entry.message && entry.message.timestamp);
  if (!t) return null;
  const d = new Date(t);
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
}

function classify(textBlocks, skillId) {
  // textBlocks: ordered array of { role, text } AFTER the skill invocation
  let userCorrection = null;
  let assistantFailure = false;

  for (const blk of textBlocks) {
    const t = blk.text || '';
    if (!t) continue;
    if (blk.role === 'user') {
      if (REJECTION_PATTERNS.some((re) => re.test(t))) {
        userCorrection = 'rejected';
        break;
      }
      if (CORRECTION_PATTERNS.some((re) => re.test(t))) {
        userCorrection = userCorrection || 'corrected';
      }
    } else if (blk.role === 'assistant') {
      if (FAILURE_PATTERNS.some((re) => re.test(t))) {
        assistantFailure = true;
      }
    }
  }

  if (userCorrection === 'rejected') return { outcome: 'failure', user_feedback: 'rejected' };
  if (userCorrection === 'corrected') return { outcome: 'partial', user_feedback: 'corrected' };
  if (assistantFailure) return { outcome: 'failure', user_feedback: null };
  return { outcome: 'success', user_feedback: 'accepted' };
}

async function main() {
  const raw = await readStdin();
  let input = {};
  try { input = JSON.parse(raw.trim() || '{}'); } catch { /* keep going */ }

  const sessionId = String(input.session_id || '').trim();
  const transcriptPath = String(input.transcript_path || '').trim();
  if (!sessionId || !transcriptPath || !fs.existsSync(transcriptPath)) return;

  const runLines = loadJsonlLines(RUNS_FILE);
  if (!runLines.length) return;

  const records = runLines.map(safeParse);
  const pendingIdx = [];
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    if (r && r.outcome === 'pending' && r.session_id === sessionId) pendingIdx.push(i);
  }
  if (!pendingIdx.length) return;

  // Load transcript entries (parse all then index by timestamp)
  const transcriptEntries = loadJsonlLines(transcriptPath)
    .map(safeParse)
    .filter(Boolean);

  let updated = 0;
  for (const idx of pendingIdx) {
    const rec = records[idx];
    const recordedAt = new Date(rec.recorded_at).getTime();
    if (!Number.isFinite(recordedAt)) continue;

    // Find transcript entries after the skill invocation
    const after = [];
    for (const ent of transcriptEntries) {
      const ts = entryTimestamp(ent);
      if (ts && ts >= recordedAt) {
        const role = entryRole(ent);
        const text = extractText(ent);
        if (text && (role === 'user' || role === 'assistant')) {
          after.push({ role, text });
          if (after.length >= MAX_LOOKAHEAD_MESSAGES) break;
        }
      }
    }

    if (!after.length) continue; // nothing to classify yet, leave pending

    const verdict = classify(after, rec.skill_id);
    records[idx] = {
      ...rec,
      outcome: verdict.outcome,
      user_feedback: verdict.user_feedback,
      backfilled_at: new Date().toISOString(),
      backfill_source: 'stop-skill-outcome-backfill',
    };
    updated += 1;
  }

  if (!updated) return;

  // Atomic rewrite
  const tmp = `${RUNS_FILE}.tmp.${process.pid}`;
  const out = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(tmp, out, 'utf8');
  fs.renameSync(tmp, RUNS_FILE);
  process.stderr.write(`[skill-outcome-backfill] ${updated} pending → backfilled\n`);
}

main().catch(() => { /* never fail */ });
