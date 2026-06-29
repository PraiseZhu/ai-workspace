#!/usr/bin/env node
// PostToolUse Hook — Skill Execution Tracker
// Records every Skill tool invocation to ~/.claude/state/skill-runs.jsonl
// for downstream health checks (EOD-5.6b) and refinement triggers.
//
// stdin: JSON { tool_name: "Skill", tool_input: { skill: "..." }, ... }
// stdout: ignored (PostToolUse)
// exit 0 always (never block)

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const RUNS_FILE = path.join(os.homedir(), '.claude', 'state', 'skill-runs.jsonl');

async function run() {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
  }

  let input;
  try {
    input = JSON.parse(raw.trim());
  } catch {
    return; // malformed input, skip silently
  }

  const toolName = String(input?.tool_name || '');
  if (toolName !== 'Skill') return;

  const skillId = String(input?.tool_input?.skill || '').trim();
  if (!skillId) return;

  // Resolve session_id: prefer hook stdin JSON, fall back to parsing transcript_path UUID, then env vars.
  let sessionId = String(input?.session_id || '').trim();
  if (!sessionId && input?.transcript_path) {
    const m = String(input.transcript_path).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (m) sessionId = m[1];
  }
  if (!sessionId) sessionId = process.env.CLAUDE_SESSION_ID || process.env.SESSION_ID || 'unknown';

  const record = {
    skill_id: skillId,
    skill_version: 'current',
    task_description: `Skill invoked: ${skillId}`,
    outcome: 'pending', // will be updated by checkpoint 1b
    recorded_at: new Date().toISOString(),
    session_id: sessionId,
    source: 'post-skill-track-hook',
  };

  // Ensure directory exists
  const dir = path.dirname(RUNS_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Append to JSONL
  fs.appendFileSync(RUNS_FILE, JSON.stringify(record) + '\n', 'utf8');
}

run().catch(() => {});
