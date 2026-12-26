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

const PREFIX_VALUES = {
  env: ['-u', '--unset', '-C', '--chdir'],
  sudo: ['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '-D'],
  time: ['-f', '--format', '-o', '--output'],
  timeout: ['-k', '--kill-after', '-s', '--signal'],
  gtimeout: ['-k', '--kill-after', '-s', '--signal'],
  nice: ['-n', '--adjustment'],
  nohup: [],
  xargs: ['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-J', '-L', '-n', '--max-args',
    '-P', '--max-procs', '-s', '--max-chars', '--process-slot-var'],
  command: [],
  exec: ['-a'],
};

function commandIndex(words) {
  let i = 0;
  while (i < words.length) {
    if (/^(?:[A-Za-z_]\w*=|(?:then|do|if|else|elif|while|until|!|\{)$)/.test(words[i])) { i++; continue; }
    const prefix = path.basename(words[i]);
    if (!Object.hasOwn(PREFIX_VALUES, prefix)) break;
    i++;
    while (words[i]?.startsWith('-')) {
      const option = words[i++];
      if (option === '--') break;
      if (prefix === 'command' && /^-[vV]$/.test(option)) return words.length;
      if (PREFIX_VALUES[prefix].includes(option)) i++;
    }
    if (prefix === 'timeout' || prefix === 'gtimeout') i++;
  }
  return i;
}

const shellName = word => /^(?:ba|z|da|k)?sh$/.test(path.basename(word ?? ''));

// -c 的脚本、-s 的位置参数、选项值和脚本文件不能混为一谈。
function shellInput(words, program) {
  let stdin = false, inline = false, i = program + 1;
  for (; i < words.length; i++) {
    const flag = words[i];
    if (flag === '--') { i++; break; }
    if (flag === '-') { stdin = true; break; }
    if (!/^[-+]/.test(flag)) break;
    if (flag.startsWith('--')) {
      if (flag === '--rcfile' || flag === '--init-file') i++;
      continue;
    }
    if (flag.startsWith('-')) {
      if (flag.includes('c')) inline = true;
      if (flag.includes('s')) stdin = true;
    }
    if (/[oO]$/.test(flag)) i++;
  }
  if (inline) return { script: words[i] ?? '', stdin: false };
  return { stdin: stdin || i >= words.length };
}

function adminMerge(words, depth, strings) {
  let i = commandIndex(words);
  if (shellName(words[i])) {
    const input = shellInput(words, i);
    if (input.stdin) return strings.some(body => hasAdminMerge(body, depth + 1));
    return input.script !== undefined && hasAdminMerge(input.script, depth + 1);
  }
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
function hasAdminMerge(command, depth = 0, literalBody = false) {
  if (depth > 32) return command.includes('--admin');
  const words = [];
  let word = '', quote = '', started = false, redirect = false;
  let documents = [], strings = [], arithmetic = false;
  let delimiter = null, firstDocument = 0;
  function flush() {
    if (!started) return;
    if (delimiter) {
      documents.push({ ...delimiter, marker: word });
      delimiter = null;
    } else if (redirect === 'string') strings.push(word);
    else if (!redirect) words.push(word);
    redirect = false;
    word = '';
    started = false;
  }
  // 保存外层引号与参数，单独分析命令替换内部，避免将引用文字当命令。
  const frames = [];
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const end = frames.at(-1)?.end;
    // 未引用的 here-doc 只展开命令替换。普通示例文字不作为程序解析。
    if (literalBody && !frames.length) {
      if (c === '\\') { i++; continue; }
      if (c !== '\x60' && !(c === '$' && command[i + 1] === '(')) continue;
    }
    if (delimiter && (c === '\\' || c === "'" || c === '"')) delimiter.quoted = true;
    if (c === '\\' && quote !== "'" && i + 1 < command.length) {
      const next = command[++i];
      if (next !== '\n') { word += next; started = true; }
    } else if (!quote && c === end) {
      flush();
      if (adminMerge(words, depth, strings)) return true;
      const outer = frames.pop();
      words.length = 0;
      for (const arg of outer.words) words.push(arg);
      ({ word, quote, redirect, started, documents, firstDocument, delimiter, strings, arithmetic } = outer);
    } else if (quote !== "'" && (c === '\x60' || (c === '$' && command[i + 1] === '(') || (!quote && c === '('))) {
      const substitution = c !== '(';
      if (c === '$') i++;
      frames.push({ end: c === '\x60' ? c : ')', words: words.splice(0),
        documents, firstDocument, delimiter, strings, arithmetic,
        word: substitution ? word + '$()' : word, quote, redirect, started: substitution || started });
      arithmetic = c === '(' && (arithmetic || command[i + 1] === '(' || command[i - 1] === '(');
      documents = [];
      strings = [];
      firstDocument = 0;
      delimiter = null;
      word = quote = '';
      started = redirect = false;
    } else if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      started = true;
    } else if (c === '#' && !started) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
    } else if (arithmetic && (c === '<' || c === '>')) {
      // 算术移位不是重定向，不能消耗后续脚本行。
      continue;
    } else if (c === '>' || c === '<' || (c === '&' && command[i + 1] === '>')) {
      // 文件描述符、操作符和目标均不属于 gh 参数。2>&1 的 & 不分隔命令。
      if (/^\d+$/.test(word)) { started = false; word = ''; }
      flush();
      if (c === '&') i++;
      if (command.startsWith('<<<', i)) {
        redirect = 'string';
        i += 2;
        continue;
      }
      if (c === '<' && command[i + 1] === '<') {
        delimiter = { stripTabs: command[i + 2] === '-', quoted: false };
        i += delimiter.stripTabs ? 2 : 1;
      } else if (command[i + 1] === command[i]) i++;
      if (['&', '|'].includes(command[i + 1])) i++;
      redirect = true;
    } else if (/[\s;&|)\n]/.test(c)) {
      flush();
      if (/[;&|)\n]/.test(c)) {
        if (adminMerge(words, depth, strings)) return true;
        if (firstDocument < documents.length) {
          const program = commandIndex(words);
          const readsScript = shellName(words[program]) && shellInput(words, program).stdin;
          while (firstDocument < documents.length) documents[firstDocument++].shell = readsScript;
        }
        words.length = strings.length = 0;
        redirect = false;
        if (c === '\n' && documents.length) {
          for (const doc of documents) {
            const start = i + 1;
            let line = start;
            while (line < command.length) {
              const newline = command.indexOf('\n', line);
              i = newline < 0 ? command.length : newline;
              const text = command.slice(line, i);
              if ((doc.stripTabs ? text.replace(/^\t+/, '') : text) === doc.marker) break;
              line = i + 1;
            }
            if ((doc.shell || !doc.quoted) &&
                hasAdminMerge(command.slice(start, line), depth + 1, !doc.shell)) return true;
          }
          documents.length = firstDocument = 0;
        }
      }
    } else {
      word += c;
      started = true;
    }
  }
  flush();
  return adminMerge(words, depth, strings);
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
