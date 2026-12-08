#!/usr/bin/env node
'use strict';

/**
 * PostToolUse: 看到 gh pr create 成功后，把 PR 登记进本机短 PR 班车。
 * jump 用的是 Cindy business session id，不是 Claude Code transcript id。
 * 登记失败只打 stderr，绝不挡住开 PR。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const MAX_STDIN = 1024 * 1024;
const PR_URL_RE = /https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/;
const CREATE_CMD_RE = /\bgh\s+pr\s+create\b/;
const PYTHON = fs.existsSync(path.join(os.homedir(), '.pyenv', 'versions', '3.13.12', 'bin', 'python3')) ? path.join(os.homedir(), '.pyenv', 'versions', '3.13.12', 'bin', 'python3') : 'python3';
const WATCH = path.join(os.homedir(), 'AI-Agent', 'Claude', 'capabilities', 'source', 'tools', 'pr-lead-watch', 'watch.py');
function resolveDefaultCindyDb() {
  const base =
    process.platform === 'win32'
      ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
      : path.join(os.homedir(), 'Library', 'Application Support');
  const candidates = ['CindyGlobal', 'Cindy'].map((dir) =>
    path.join(base, dir, 'cindy-cmrufyk9401oiy701m6j70xee.db'),
  );
  let best = candidates[0];
  let bestMtime = -1;
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    let mtime = fs.statSync(p).mtimeMs;
    const wal = `${p}-wal`;
    if (fs.existsSync(wal)) mtime = Math.max(mtime, fs.statSync(wal).mtimeMs);
    if (mtime > bestMtime) {
      bestMtime = mtime;
      best = p;
    }
  }
  return best;
}

const DEFAULT_CINDY_DB = resolveDefaultCindyDb();

function collectText(value, depth = 0) {
  if (depth > 4 || value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((item) => collectText(item, depth + 1)).join('\n');
  if (typeof value === 'object') {
    return ['output', 'stdout', 'stderr', 'content', 'html_url', 'url', 'message']
      .map((key) => collectText(value[key], depth + 1))
      .concat(collectText(JSON.stringify(value), depth + 4))
      .join('\n');
  }
  return '';
}

function looksLikeCreate(input) {
  const toolName = String(input.tool_name || '');
  const command = String(input.tool_input?.command || '');
  if (CREATE_CMD_RE.test(command)) return true;
  if (/create_pull_request/i.test(toolName)) return true;
  const nested = input.tool_input && typeof input.tool_input === 'object'
    ? JSON.stringify(input.tool_input)
    : '';
  return /create_pull_request/i.test(nested);
}

function extractPrUrl(input) {
  const blobs = [
    collectText(input.tool_response),
    collectText(input.tool_output),
    String(input.tool_input?.command || ''),
  ];
  for (const blob of blobs) {
    const match = blob.match(PR_URL_RE);
    if (match) return match[0];
  }
  return null;
}

function resolveCindySessionId(sdkSessionId, dbPath = DEFAULT_CINDY_DB) {
  if (!sdkSessionId) return null;
  const py = `
import sqlite3, sys
db, sid = sys.argv[1], sys.argv[2]
con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
row = con.execute("select id from sessions where sdk_session_id=? and status='active' limit 1", (sid,)).fetchone()
if not row:
    row = con.execute("select id from sessions where id=? and status='active' limit 1", (sid,)).fetchone()
print(row[0] if row else "")
`;
  const result = spawnSync(PYTHON, ['-c', py, dbPath, sdkSessionId], {
    encoding: 'utf8',
    timeout: 5000,
  });
  if (result.status !== 0) return null;
  const id = String(result.stdout || '').trim();
  return id || null;
}

function registerWatch(prUrl, sessionId) {
  if (!fs.existsSync(WATCH)) {
    return { ok: false, detail: `watch.py missing: ${WATCH}` };
  }
  const result = spawnSync(
    PYTHON,
    [WATCH, 'add', '--pr', prUrl, '--session-id', sessionId, '--source', 'hook', '--note', 'post-bash-pr-created'],
    { encoding: 'utf8', timeout: 15000 },
  );
  const stdout = String(result.stdout || '').trim();
  const stderr = String(result.stderr || '').trim();
  if (result.status !== 0) {
    return { ok: false, detail: stderr || stdout || `exit ${result.status}` };
  }
  return { ok: true, detail: stdout };
}

function run(rawInput) {
  let input = {};
  try {
    input = rawInput && String(rawInput).trim() ? JSON.parse(rawInput) : {};
  } catch {
    return { exitCode: 0 };
  }
  if (!looksLikeCreate(input)) return { exitCode: 0 };

  const prUrl = extractPrUrl(input);
  if (!prUrl) {
    return { exitCode: 0, stderr: '[Hook] PR created but no github.com/.../pull/N in output' };
  }

  const sdkId = process.env.CLAUDE_CODE_SESSION_ID || input.session_id || '';
  const cindyId = resolveCindySessionId(sdkId);
  if (!cindyId) {
    return {
      exitCode: 0,
      stderr: `[Hook] PR ${prUrl} 未登记：找不到 Cindy session（sdk=${sdkId || 'empty'}）`,
    };
  }

  const registered = registerWatch(prUrl, cindyId);
  const line = registered.ok
    ? `[Hook] PR watch ${registered.detail}`
    : `[Hook] PR ${prUrl} 登记失败: ${registered.detail}`;
  return { exitCode: 0, stderr: line };
}

function mainFromStdin() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (raw.length < MAX_STDIN) {
      raw += chunk.substring(0, MAX_STDIN - raw.length);
    }
  });
  process.stdin.on('end', () => {
    const output = run(raw);
    if (output.stderr) process.stderr.write(output.stderr.endsWith('\n') ? output.stderr : `${output.stderr}\n`);
    process.exit(output.exitCode || 0);
  });
}

if (require.main === module) {
  mainFromStdin();
}

module.exports = {
  run,
  looksLikeCreate,
  extractPrUrl,
  PR_URL_RE,
};

if (typeof pathToFileURL === 'function') {
  // keep import.meta-style tests from needing extra exports
}
