#!/usr/bin/env node
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = os.homedir();
const claudeDir = path.join(home, '.claude');
const statusPath = path.join(claudeDir, 'state', 'workday-status.json');
const pendingPath = path.join(claudeDir, 'state', 'harvest-pending.json');

const aiAgentRoot = path.join(os.homedir(), 'AI-Agent', 'Claude');
const oldCloudDocsRoot = path.join(os.homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
const oldIcloudRoot = path.join(oldCloudDocsRoot, 'Claude Code');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function classifyCwd(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  if (resolved === aiAgentRoot || resolved.startsWith(`${aiAgentRoot}/`)) {
    return {
      cwd: resolved,
      cwd_kind: 'ai_agent',
      recommended_cwd: resolved,
      legacy_cwd: null,
    };
  }
  if (resolved === oldIcloudRoot || resolved.startsWith(`${oldIcloudRoot}/`)) {
    return {
      cwd: resolved,
      cwd_kind: 'legacy_icloud',
      recommended_cwd: resolved.replace(oldIcloudRoot, aiAgentRoot),
      legacy_cwd: resolved,
    };
  }
  return {
    cwd: resolved,
    cwd_kind: 'outside_ai_agent',
    recommended_cwd: aiAgentRoot,
    legacy_cwd: null,
  };
}

function main() {
  const status = readJson(statusPath);
  if (status && status.status === 'off') {
    return;
  }

  const classified = classifyCwd(process.cwd());
  const payload = {
    schema_version: 2,
    needs_harvest: true,
    timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    source: 'stop:harvest-pending-writer',
    ...classified,
  };

  fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
  fs.writeFileSync(pendingPath, `${JSON.stringify(payload, null, 2)}\n`);
}

main();
