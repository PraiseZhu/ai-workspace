#!/usr/bin/env node
/**
 * PreCompact Hook - Save state before context compaction
 *
 * Cross-platform (Windows, macOS, Linux)
 *
 * Runs before Claude compacts context, giving you a chance to
 * preserve important state that might get lost in summarization.
 */

const path = require('path');
const fs   = require('fs');
const os   = require('os');
const {
  getSessionsDir,
  getDateTimeString,
  getTimeString,
  findFiles,
  ensureDir,
  appendFile,
  log
} = require('../lib/utils');

async function main() {
  const sessionsDir = getSessionsDir();
  const compactionLog = path.join(sessionsDir, 'compaction-log.txt');

  ensureDir(sessionsDir);

  // Log compaction event with timestamp
  const timestamp = getDateTimeString();
  appendFile(compactionLog, `[${timestamp}] Context compaction triggered\n`);

  // If there's an active session file, note the compaction
  const sessions = findFiles(sessionsDir, '*-session.tmp');

  if (sessions.length > 0) {
    const activeSession = sessions[0].path;
    const timeStr = getTimeString();
    appendFile(activeSession, `\n---\n**[Compaction occurred at ${timeStr}]** - Context was summarized\n`);
  }

  // --- Whitelist snapshot ---
  const home = os.homedir();
  const WHITELIST = [
    { path: path.join(home, '.claude', '.akb-gate-token'),          type: 'file' },
    { path: path.join(home, '.claude', '.session-notes.md'),        type: 'file' },
    { path: path.join(home, '.claude', 'history', 'todos'),        type: 'dir'  },
    // state.db removed from JSON whitelist — it's a binary SQLite file (373KB)
    // that corrupts when read as UTF-8 and bloats the JSON snapshot to 1.4MB.
    // Backed up separately as a binary copy below.
  ];

  const snapshot = { ts: new Date().toISOString(), files: {} };
  let savedCount = 0;

  for (const item of WHITELIST) {
    if (!fs.existsSync(item.path)) continue;

    if (item.type === 'file') {
      try {
        snapshot.files[item.path] = fs.readFileSync(item.path, 'utf8');
        savedCount++;
      } catch (_) { /* skip unreadable files */ }
    } else if (item.type === 'dir') {
      // Directory: only take the 2 most recently modified .md files
      try {
        const entries = fs.readdirSync(item.path)
          .filter(f => f.endsWith('.md'))
          .map(f => ({ name: f, mtime: fs.statSync(path.join(item.path, f)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime)
          .slice(0, 2);
        for (const entry of entries) {
          const full = path.join(item.path, entry.name);
          snapshot.files[full] = fs.readFileSync(full, 'utf8');
          savedCount++;
        }
      } catch (_) { /* skip on error */ }
    }
  }

  if (savedCount > 0) {
    const snapPath = path.join(home, '.claude', '.pre-compact-snapshot.json');
    fs.writeFileSync(snapPath, JSON.stringify(snapshot, null, 2), 'utf8');
    log(`[PreCompact] Snapshot saved: ${savedCount} files preserved → ${snapPath}`);
  }

  // --- Binary backup for state.db (separate from JSON snapshot) ---
  const stateDbSrc = path.join(home, '.claude', 'ecc', 'state.db');
  const stateDbDst = path.join(home, '.claude', '.pre-compact-state.db');
  try {
    if (fs.existsSync(stateDbSrc)) {
      fs.copyFileSync(stateDbSrc, stateDbDst);
    }
  } catch (_) { /* skip if copy fails */ }
  // --- End whitelist snapshot ---

  log('[PreCompact] State saved before compaction');
  process.exit(0);
}

main().catch(err => {
  console.error('[PreCompact] Error:', err.message);
  process.exit(0);
});
