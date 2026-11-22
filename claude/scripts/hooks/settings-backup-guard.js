'use strict';

/**
 * PreToolUse hook: settings-backup-guard.js
 *
 * Before Write/Edit to settings.json or settings.local.json,
 * backs up the current file to ~/.claude/backups/settings/<basename>-<timestamp>.json.
 * Always allows the edit — never outputs permissionDecision (exit 0 = passthrough).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const BACKUP_DIR = path.join(os.homedir(), '.claude', 'backups', 'settings');
const MAX_STDIN = 512 * 1024;
let raw = '';

function parseInput(s) {
  try { return JSON.parse(s); } catch { return {}; }
}

function run(rawInput) {
  const input = parseInput(rawInput);
  const fp = (input?.tool_input?.file_path || '').replace(/^~\//, os.homedir() + '/');

  // Fast-path: only handle settings.json and settings.local.json
  const base = path.basename(fp);
  if (base !== 'settings.json' && base !== 'settings.local.json') return;

  // Only backup if file already exists (new-file creation has nothing to backup)
  if (!fs.existsSync(fp)) return;

  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });

    // <basename>-<ISO-timestamp-ms>.json  e.g. settings-2026-05-27T14-30-00-123.json
    // ms 精度防止同秒覆盖（连续 Edit 微调时保留所有中间态）
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
    const backupName = `${path.basename(fp, '.json')}-${ts}.json`;
    const dest = path.join(BACKUP_DIR, backupName);

    fs.copyFileSync(fp, dest);
    process.stderr.write(`[SettingsBackup] ${fp} → ${dest}\n`);
  } catch (err) {
    process.stderr.write(`[SettingsBackup] 备份失败: ${err.message}\n`);
    // Never block — backup failure must not prevent the edit
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { if (raw.length < MAX_STDIN) raw += c; });
process.stdin.on('end', () => { run(raw); });
