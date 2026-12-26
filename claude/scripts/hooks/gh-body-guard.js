'use strict';

/**
 * PreToolUse hook: gh-body-guard.js
 *
 * 拦住会把 issue / PR 正文写空或写坏的 gh 命令（`gh issue|pr edit|create`）：
 *   - `--body ""`：空正文。
 *   - `--body "$(...)"`、`--body "$X"`：正文在运行时才生成，生成失败就是空串，钩子看不到。
 *   - `--body-file -`、带变量的路径、运行前还不存在的文件：同理看不到内容。
 *   - `--body-file` 指向空文件；edit 时文件里没有二级标题（`## `）。
 * 做法：先单独一步把正文写进文件，再 `--body-file <文件>`，钩子在运行前读文件检查。
 *
 * 来源：2026-11-01 mivo#1326，heredoc 里的 Python 报错输出为空，`gh issue edit --body ""` 清空了总 issue 正文。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_STDIN = 512 * 1024;
const GH_RE = /\bgh\s+(issue|pr)\s+(edit|create)\b/;

function parseInput(s) {
  try { return JSON.parse(s); } catch { return {}; }
}

// helpers

/** 取出 flag 后面的一个 shell 词（保留引号，方便判断是否在运行时展开）。 */
function flagValues(segment, names) {
  const alt = names.map((n) => n.replace(/-/g, '\\-')).join('|');
  const re = new RegExp(`(?:^|\\s)(?:${alt})(?:=|\\s+)("(?:[^"\\\\]|\\\\.)*"|'[^']*'|\\S+)`, 'g');
  return [...segment.matchAll(re)].map((m) => m[1]);
}

const unquote = (v) => (/^(["']).*\1$/s.test(v) ? v.slice(1, -1) : v);
const isDynamic = (v) => !v.startsWith("'") && /[$`]/.test(v);

function resolvePath(raw, cwd) {
  let p = unquote(raw).replace(/^~(?=\/|$)/, os.homedir()).replace(/^\$HOME(?=\/|$)/, os.homedir()).replace(/^\$\{HOME\}(?=\/|$)/, os.homedir());
  if (/[$`]/.test(p)) return null;
  return path.isAbsolute(p) ? p : path.resolve(cwd || process.cwd(), p);
}

const MERGE_VALUES = new Set([
  '-A', '--author-email', '-b', '--body', '-F', '--body-file',
  '--match-head-commit', '-t', '--subject', '-R', '--repo',
]);

function adminMerge(words) {
  let i = 0;
  while (/^(?:[A-Za-z_]\w*=|(?:env|command|exec|then|do|if|!)$)/.test(words[i] ?? '')) i++;
  if (!/(?:^|\/)gh$/.test(words[i++] ?? '')) return false;
  for (const verb of ['pr', 'merge']) {
    while (/^(?:-R|--repo(?:=|$))/.test(words[i] ?? '')) {
      i += ['-R', '--repo'].includes(words[i]) ? 2 : 1;
    }
    if (words[i++] !== verb) return false;
  }
  let enabled = false;
  for (; i < words.length && words[i] !== '--'; i++) {
    const arg = words[i];
    if (MERGE_VALUES.has(arg)) i++;
    else if (/^--admin(?:=|$)/.test(arg)) enabled = !/^--admin=(0|f|false)$/i.test(arg);
  }
  return enabled;
}

// 仅检查静态命令。引号内的分隔符与参数文本不产生新命令，不求值变量或脚本。
function hasAdminMerge(command) {
  const words = [];
  let word = '', quote = '', started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && quote !== "'" && i + 1 < command.length) {
      const next = command[++i];
      if (next !== '\n') { word += next; started = true; }
    } else if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      started = true;
    } else if (c === '#' && !started) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
    } else if (/[\s;&|()<>]/.test(c)) {
      if (started) words.push(word);
      word = '';
      started = false;
      if (/[;&|()\n]/.test(c)) {
        if (adminMerge(words)) return true;
        words.length = 0;
      }
    } else {
      word += c;
      started = true;
    }
  }
  if (started) words.push(word);
  return adminMerge(words);
}

/** 返回拒绝原因；没问题返回 null。 */
function check(command, cwd) {
  if (hasAdminMerge(command)) {
    return '管理员合并缺少受信宿主回读的当次授权，暂停执行。';
  }
  const segments = command.split(/&&|\|\||;|\n|\|/);
  for (const seg of segments) {
    const m = GH_RE.exec(seg);
    if (!m) continue;
    const verb = m[2];
    for (const v of flagValues(seg, ['--body', '-b'])) {
      if (unquote(v).trim() === '') return `--body 是空串，会把正文写成空。`;
      if (isDynamic(v)) return `--body ${v.slice(0, 40)} 在运行时才展开，生成失败就会写成空正文。`;
    }
    for (const v of flagValues(seg, ['--body-file', '-F'])) {
      if (unquote(v) === '-') return '--body-file - 从标准输入读正文，运行前看不到内容。';
      const file = resolvePath(v, cwd);
      if (!file) return `--body-file ${v} 带变量，运行前看不到是哪个文件。`;
      if (!fs.existsSync(file)) return `--body-file ${v} 运行前还不存在（多半是同一条命令里现生成的），钩子没法检查内容。`;
      const text = fs.readFileSync(file, 'utf8');
      if (text.trim() === '') return `--body-file ${v} 是空文件。`;
      if (verb === 'edit' && !/^##\s/m.test(text)) return `--body-file ${v} 里没有二级标题（## ），不像完整正文，edit 会整段覆盖原正文。`;
    }
  }
  return null;
}

module.exports = { check };

if (require.main === module) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { if (raw.length < MAX_STDIN) raw += c; });
  process.stdin.on('end', () => {
    const input = parseInput(raw);
    const command = input?.tool_input?.command || '';

    const why = check(command, input?.cwd);
    if (!why) return;
    const reason = why.includes('管理员合并') ? why :
      `[GhBodyGuard] ${why}\n` +
      '做法：先单独一步把正文写进文件，确认非空、有二级标题，再用 gh … --body-file <文件>。\n' +
      '无法核验时暂停并报告。';
    process.stderr.write(reason + '\n');
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    }));
  });
}
