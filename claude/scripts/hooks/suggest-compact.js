#!/usr/bin/env node
/**
 * Phase Handoff Suggester (formerly Strategic Compact Suggester)
 *
 * Cross-platform (Windows, macOS, Linux)
 *
 * Runs on PreToolUse (Edit|Write) to remind the agent at long-session
 * milestones to write a short phase handoff note and start a fresh/forked
 * session rather than triggering lossy mid-task /compact.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { getTempDir, writeFile, log } = require('../lib/utils');

const DEFAULT_THRESHOLD = 80;
const DEFAULT_INTERVAL = 40;

function parseBoundedInt(raw, fallback, max = 10000) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > max) return fallback;
  return parsed;
}

function resolveThreshold(env = process.env) {
  const raw = env && (env.HANDOFF_THRESHOLD ?? env.COMPACT_THRESHOLD);
  return parseBoundedInt(raw, DEFAULT_THRESHOLD);
}

function resolveInterval(env = process.env) {
  const raw = env && env.HANDOFF_INTERVAL;
  return parseBoundedInt(raw, DEFAULT_INTERVAL);
}

function resolveCounterPath(env = process.env, tempDir = getTempDir()) {
  const sessionId = String((env && env.CLAUDE_SESSION_ID) || 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  return path.join(tempDir, `claude-tool-count-${sessionId}`);
}

function incrementCounter(counterFile) {
  let count = 1;
  try {
    const fd = fs.openSync(counterFile, 'a+');
    try {
      const buf = Buffer.alloc(64);
      const bytesRead = fs.readSync(fd, buf, 0, 64, 0);
      if (bytesRead > 0) {
        const parsed = Number.parseInt(buf.toString('utf8', 0, bytesRead).trim(), 10);
        count = Number.isFinite(parsed) && parsed > 0 && parsed <= 1000000 ? parsed + 1 : 1;
      }
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, String(count), 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    writeFile(counterFile, String(count));
  }
  return count;
}

function formatHandoffSuggestion(count, threshold = DEFAULT_THRESHOLD, interval = DEFAULT_INTERVAL) {
  if (count === threshold) {
    return (
      `[PhaseHandoff] 已累计 ${threshold} 次编辑——若刚结束一个阶段（如查因→编码、编码→收尾），` +
      '请先运行 `node ~/.claude/scripts/handoff.mjs new <slug>` 写 ≤2 KB 交接单后开新会话，' +
      '避免中途压缩丢细节；仍在同一阶段请继续。'
    );
  }
  if (count > threshold && (count - threshold) % interval === 0) {
    return (
      `[PhaseHandoff] 已累计 ${count} 次编辑——切换阶段或出现支线任务时，` +
      '优先运行 `node ~/.claude/scripts/handoff.mjs new <slug>` 写交接单开新会话/分叉，' +
      '减少长会话自动压缩损耗。'
    );
  }
  return null;
}

function run(_rawInput, options = {}) {
  const env = options.env || process.env;
  const tempDir = options.tempDir || getTempDir();
  const threshold = resolveThreshold(env);
  const interval = resolveInterval(env);
  const counterFile = resolveCounterPath(env, tempDir);
  const count = incrementCounter(counterFile);
  const message = formatHandoffSuggestion(count, threshold, interval);
  if (message) {
    return { exitCode: 0, stderr: message };
  }
  return { exitCode: 0 };
}

function main() {
  const result = run('');
  if (result.stderr) {
    log(result.stderr);
  }
  process.exit(result.exitCode);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('[PhaseHandoff] Error:', err.message);
    process.exit(0);
  }
}

module.exports = {
  DEFAULT_THRESHOLD,
  DEFAULT_INTERVAL,
  resolveThreshold,
  resolveInterval,
  resolveCounterPath,
  incrementCounter,
  formatHandoffSuggestion,
  run,
};
