#!/usr/bin/env node
/**
 * Gate 1: PostToolUse hook on TaskUpdate
 *
 * When TaskUpdate(status: "completed") fires, auto-match the task against
 * todo files from the last 3 days and mark matching items as [x].
 *
 * Stdin: JSON { tool_input, tool_output }
 * Stdout: pass-through (original stdin)
 * Stderr: [TODO-SYNC] messages (visible to Agent, non-blocking)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { extractKeywords, extractTodoKeywords } = require(
  path.join(os.homedir(), '.claude', 'scripts', 'lib', 'todo-keywords')
);

const TODOS_DIR = path.join(os.homedir(), '.claude', 'history', 'todos');
const MAX_STDIN = 512 * 1024;

function getRecentTodoFiles(days) {
  if (!fs.existsSync(TODOS_DIR)) return [];
  const now = Date.now();
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  try {
    return fs.readdirSync(TODOS_DIR)
      .filter(f => f.endsWith('.md'))
      .map(f => {
        const dateMatch = f.match(/(\d{4}-\d{2}-\d{2})/);
        const fileDate = dateMatch ? new Date(dateMatch[1]).getTime() : 0;
        return { name: f, path: path.join(TODOS_DIR, f), date: fileDate };
      })
      .filter(f => f.date >= cutoff)
      .sort((a, b) => b.date - a.date);
  } catch {
    return [];
  }
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function processTodoFile(filePath, taskKeywords, taskId) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  let changed = false;
  const updated = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Match [ ] or [>] todo items
    const todoMatch = line.match(/^- \[[ >]\] /);
    if (!todoMatch) continue;

    const todoKw = extractTodoKeywords(line);
    if (!todoKw || todoKw.size === 0) continue;
    const hasBraceKw = /\{[^}]+\}/.test(line);

    let totalIntersection = 0;
    for (const kw of todoKw) {
      if (taskKeywords.has(kw)) totalIntersection++;
    }

    let matched = false;
    if (hasBraceKw) {
      const braceMatch = line.match(/\{([^}]+)\}/);
      const braceKws = braceMatch[1].split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
      let braceHits = 0;
      for (const bk of braceKws) {
        if (taskKeywords.has(bk)) braceHits++;
      }
      matched = totalIntersection >= 3 && braceHits >= 1;
    } else {
      matched = totalIntersection >= 3;
    }

    if (matched) {
      const description = line.replace(/^- \[.\] /, '');
      lines[i] = `- [x] ${description}`;
      const nextLine = i + 1 < lines.length ? lines[i + 1] : '';
      const evidenceLine = `  completed: ${today()} | evidence: TaskUpdate #${taskId} completed`;
      if (nextLine.match(/^\s+(completed|started|cancelled):/)) {
        lines[i + 1] = evidenceLine;
      } else {
        lines.splice(i + 1, 0, evidenceLine);
      }
      changed = true;
      const summary = description.substring(0, 60).replace(/\{[^}]*\}/, '').trim();
      updated.push(summary);
    }
  }

  if (changed) {
    const tmpPath = filePath + '.tmp.' + process.pid;
    fs.writeFileSync(tmpPath, lines.join('\n'), 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  return updated;
}

// Main
let raw = '';
let size = 0;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  size += chunk.length;
  if (size <= MAX_STDIN) raw += chunk;
});

process.stdin.on('end', () => {
  try {
    const data = JSON.parse(raw);
    const input = data.tool_input || {};

    if (input.status !== 'completed') return;

    let subject = input.subject || '';
    let description = input.description || '';
    const taskId = input.taskId || '?';

    if (!subject && data.tool_output) {
      try {
        const outputStr = typeof data.tool_output === 'string'
          ? data.tool_output
          : JSON.stringify(data.tool_output);
        const subjectMatch = outputStr.match(/subject['":\s]+([^"'\n,}]+)/i);
        if (subjectMatch) subject = subjectMatch[1].trim();
      } catch { /* ignore parse errors */ }
    }

    if (!subject && !description) {
      process.stderr.write(`[TODO-SYNC] TaskUpdate #${taskId} completed but no subject/description — skipping\n`);
      return;
    }

    const taskKeywords = extractKeywords(`${subject} ${description}`);
    if (taskKeywords.size < 2) {
      process.stderr.write(`[TODO-SYNC] TaskUpdate #${taskId} — too few keywords (${taskKeywords.size}) — skipping\n`);
      return;
    }

    const todoFiles = getRecentTodoFiles(3);
    if (todoFiles.length === 0) return;

    const allUpdated = [];
    for (const tf of todoFiles) {
      const updated = processTodoFile(tf.path, taskKeywords, taskId);
      allUpdated.push(...updated);
    }

    if (allUpdated.length > 0) {
      process.stderr.write(`[TODO-SYNC] ${allUpdated.map(u => `"${u}" → [x]`).join('; ')}\n`);
    }
  } catch (err) {
    process.stderr.write(`[TODO-SYNC] Error: ${err.message}\n`);
  }
});
