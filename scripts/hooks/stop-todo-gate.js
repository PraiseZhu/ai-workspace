#!/usr/bin/env node
/**
 * Stop hook: 待办活性提醒（非阻塞）
 *
 * 两个分支：
 *   1. [>] 进行中提醒 — 兼容原 stop-todo-gate.sh 行为：检测到结束意图 + 有 [>] 条目时提醒
 *   2. [ ] 活性扫描（新）— 扫描本会话 transcript 中的 Bash/Read/Grep 痕迹，
 *      与 [ ] 待办的 keywords 做交集；命中阈值 → 提示 Agent 确认是否标 [x]
 *
 * 全部输出走 stderr（Agent 可见但不阻塞）。
 *
 * Stdin: JSON envelope from Claude Code (含 session_id / transcript_path)
 * Env:
 *   TODO_GATE_DRY_RUN=1 — 只打日志到 ~/.claude/logs/todo-gate-dryrun.log，不输出 stderr
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { extractKeywords, extractTodoKeywords, getBraceKeywords } = require(
  path.join(os.homedir(), '.claude', 'scripts', 'lib', 'todo-keywords')
);

const TODOS_DIR = path.join(os.homedir(), '.claude', 'history', 'todos');
const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const WORKDAY_STATUS = path.join(os.homedir(), '.claude', 'state', 'workday-status.json');
const DEBOUNCE_FLAG_PREFIX = path.join(os.tmpdir(), 'todo-gate-');
const MAX_REMIND_PER_SESSION = 2;
const MAX_TRANSCRIPT_BYTES = 1024 * 1024;   // 只看末尾 1MB
const MIN_KEYWORD_HITS = 3;                  // 与 post-taskupdate-todo-sync 一致
const MAX_SUGGESTIONS = 5;                   // 防刷屏
const DRY_RUN = process.env.TODO_GATE_DRY_RUN === '1';
const DRY_LOG = path.join(os.homedir(), '.claude', 'logs', 'todo-gate-dryrun.log');

function emit(text) {
  if (DRY_RUN) {
    try {
      fs.mkdirSync(path.dirname(DRY_LOG), { recursive: true });
      fs.appendFileSync(DRY_LOG, `[${new Date().toISOString()}] ${text}\n`);
    } catch { /* swallow */ }
  } else {
    process.stderr.write(text + '\n');
  }
}

function isOffHours() {
  try {
    if (!fs.existsSync(WORKDAY_STATUS)) return false;
    const txt = fs.readFileSync(WORKDAY_STATUS, 'utf8');
    return /"status"\s*:\s*"off"/.test(txt);
  } catch {
    return false;
  }
}

function findRecentTodoFiles(daysBack = 3) {
  // Returns files dated [today - daysBack, today], newest first.
  // Excludes future-dated files (e.g. pre-planned 2026-04-24 when today is 04-22).
  if (!fs.existsSync(TODOS_DIR)) return [];
  const today = new Date();
  today.setHours(23, 59, 59, 999);
  const cutoff = new Date(today);
  cutoff.setDate(cutoff.getDate() - daysBack);
  return fs.readdirSync(TODOS_DIR)
    .filter(f => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .map(f => ({ name: f, date: new Date(f.replace('.md', '')) }))
    .filter(x => x.date <= today && x.date >= cutoff)
    .sort((a, b) => b.date - a.date)
    .map(x => path.join(TODOS_DIR, x.name));
}

function readTranscriptTail(transcriptPath) {
  try {
    const stat = fs.statSync(transcriptPath);
    const fd = fs.openSync(transcriptPath, 'r');
    const len = Math.min(stat.size, MAX_TRANSCRIPT_BYTES);
    const start = stat.size - len;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

function buildSessionCorpus(transcriptText) {
  // 提取 Bash command / Read file_path / Grep pattern / Edit file_path
  // JSONL 每行一个事件，找 tool_use 块
  const corpusParts = [];
  for (const line of transcriptText.split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    // 简化提取：看 Bash command + 文件路径
    const bashCmd = line.match(/"name":"Bash"[^}]*"command":"((?:[^"\\]|\\.)*)"/);
    if (bashCmd) corpusParts.push(bashCmd[1].replace(/\\n/g, ' ').replace(/\\"/g, '"'));
    const readPath = line.match(/"name":"Read"[^}]*"file_path":"((?:[^"\\]|\\.)*)"/);
    if (readPath) corpusParts.push(readPath[1]);
    const editPath = line.match(/"name":"Edit"[^}]*"file_path":"((?:[^"\\]|\\.)*)"/);
    if (editPath) corpusParts.push(editPath[1]);
    const writePath = line.match(/"name":"Write"[^}]*"file_path":"((?:[^"\\]|\\.)*)"/);
    if (writePath) corpusParts.push(writePath[1]);
    const grepPat = line.match(/"name":"Grep"[^}]*"pattern":"((?:[^"\\]|\\.)*)"/);
    if (grepPat) corpusParts.push(grepPat[1]);
  }
  return corpusParts.join(' ');
}

function detectInProgressItems(filePath) {
  const items = [];
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    for (const line of lines) {
      if (line.startsWith('- [>] ')) items.push(line);
    }
  } catch { /* */ }
  return items;
}

function detectPendingItems(filePath) {
  const items = [];
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    for (const line of lines) {
      if (line.startsWith('- [ ] ')) items.push(line);
    }
  } catch { /* */ }
  return items;
}

function matchPendingAgainstCorpus(pendingLines, corpusKeywords) {
  const suggestions = [];
  for (const line of pendingLines) {
    const todoKw = extractTodoKeywords(line);
    if (!todoKw || todoKw.size === 0) continue;
    let totalHits = 0;
    for (const kw of todoKw) {
      if (corpusKeywords.has(kw)) totalHits++;
    }
    let braceHits = 0;
    const braceKws = getBraceKeywords(line);
    if (braceKws) {
      for (const bk of braceKws) {
        if (corpusKeywords.has(bk)) braceHits++;
      }
    }
    let matched;
    if (braceKws) {
      matched = totalHits >= MIN_KEYWORD_HITS && braceHits >= 1;
    } else {
      matched = totalHits >= MIN_KEYWORD_HITS;
    }
    if (matched) {
      const summary = line.replace(/^- \[ \] /, '').replace(/\{[^}]*\}/, '').trim().substring(0, 80);
      suggestions.push({ summary, hits: totalHits, braceHits });
    }
  }
  return suggestions;
}

function detectEndIntent(response) {
  if (!response) return false;
  if (/(完成|搞定|已完成|做完了|处理完|结束|收工|以上是|就这些)/.test(response)) return true;
  if (/(done|finished|completed|all set|that.s it|wrapped up)/i.test(response)) return true;
  const tail = response.split('\n').slice(-5).join('\n');
  if (/[？?]\s*$/.test(tail)) return true;
  if (response.length < 200 && response.length > 0) return true;
  return false;
}

function debounceCheck(sessionId) {
  const safeId = (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const flag = `${DEBOUNCE_FLAG_PREFIX}${safeId}.flag`;
  let count = 0;
  try { count = parseInt(fs.readFileSync(flag, 'utf8'), 10) || 0; } catch { /* */ }
  if (count >= MAX_REMIND_PER_SESSION) return null;
  count++;
  try { fs.writeFileSync(flag, String(count)); } catch { /* */ }
  return count;
}

// --- Main ---
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    if (isOffHours()) return;

    let payload = {};
    let response = '';
    try {
      payload = JSON.parse(raw);
      // Some Claude Code stop payloads stash the assistant reply, others don't.
      // Best effort: look for typical fields.
      response = payload.assistant_response || payload.response || raw;
    } catch {
      // Non-JSON stdin = legacy/raw response text
      response = raw;
    }

    const sessionId = payload.session_id || payload.sessionId || process.env.CLAUDE_SESSION_ID;
    const transcriptPath = payload.transcript_path || (sessionId
      ? path.join(PROJECTS_DIR, '-Users-praise', `${sessionId}.jsonl`)
      : null);

    const todoFiles = findRecentTodoFiles(3);
    if (todoFiles.length === 0) return;

    // Aggregate across recent files (newest first); for messaging, point to newest
    const todoFile = todoFiles[0];
    const inProgress = todoFiles.flatMap(f => detectInProgressItems(f));
    const pending = todoFiles.flatMap(f => detectPendingItems(f));

    // --- Branch 1: [>] reminder (preserved behavior) ---
    let inProgressMsg = null;
    if (inProgress.length > 0 && detectEndIntent(response)) {
      const items = inProgress.slice(0, 5).map(l => `  - ${l.replace(/^- \[>\] /, '')}`).join('\n');
      inProgressMsg = `[TODO-GATE] 检测到结束意图，但有 ${inProgress.length} 条待办仍标记 [>]：\n${items}\n\n操作：已完成的改为 [x]（附 evidence），未完成的改回 [ ]。\n文件: ${todoFile}`;
    }

    // --- Branch 2: [ ] activity scan (new) ---
    let pendingMsg = null;
    if (pending.length > 0 && transcriptPath && fs.existsSync(transcriptPath)) {
      const transcriptText = readTranscriptTail(transcriptPath);
      const sessionCorpus = buildSessionCorpus(transcriptText);
      if (sessionCorpus.length > 0) {
        const corpusKeywords = extractKeywords(sessionCorpus);
        const suggestions = matchPendingAgainstCorpus(pending, corpusKeywords);
        if (suggestions.length > 0) {
          const lines = suggestions.slice(0, MAX_SUGGESTIONS).map(s =>
            `  - ${s.summary} [命中 ${s.hits} 个关键词${s.braceHits > 0 ? `, ${s.braceHits} brace tag` : ''}]`
          ).join('\n');
          const more = suggestions.length > MAX_SUGGESTIONS
            ? `\n  ... 还有 ${suggestions.length - MAX_SUGGESTIONS} 条未列出` : '';
          pendingMsg = `[TODO-GATE] 疑似已动 ${suggestions.length} 条 [ ] 待办（基于本会话 Bash/Read/Grep 痕迹匹配）：\n${lines}${more}\n\n请确认是否改为 [x]，或忽略此提示。\n文件: ${todoFile}`;
        }
      }
    }

    // --- Combine + debounce ---
    if (!inProgressMsg && !pendingMsg) return;
    const count = debounceCheck(sessionId);
    if (count === null) return;  // hit debounce limit

    if (inProgressMsg) emit(inProgressMsg);
    if (pendingMsg) emit(pendingMsg);
    emit(`(本会话已提醒 ${count}/${MAX_REMIND_PER_SESSION} 次)`);
  } catch (err) {
    process.stderr.write(`[TODO-GATE] Error: ${err.message}\n`);
  }
});
