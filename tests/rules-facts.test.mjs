import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import test from 'node:test';

const repo = new URL('../', import.meta.url);
const ruleDirs = ['global-rules', 'claude/rules', 'claude/rules-lib', 'workspace-skeleton', 'templates'];
const obsolete = [
  /(?<![\w.-])routing\.json(?![\w.-])/,
  /以 `m1-max` 上的 `agent-secret`/,
  /Syncthing 同步/,
  /`m1-max`\/`m3max` 开发/,
  /\b(?:KEEL(?:_\w+)?|JEV(?:_\w+)?|pstack_start|pr_open|pr_wait|pr_threads|pr_status|pr_ready|report_mergeable|stopped_after_handoff|verify_current_head)\b/i,
];
const roles = /第一主力|第二主力|只做交互入口/;
const deferred = [
  ['global-rules/CLAUDE.md', '- **`m4-pro`（', '第二主力'],
  ['global-rules/CLAUDE.md', '- **`m3max`（', '第一主力'],
  ['global-rules/CLAUDE.md', '- **`m1-max`（', '只做交互入口'],
  ['global-rules/antigravity-AGENTS.md', '- **`m4-pro`（', '第二主力'],
  ['global-rules/antigravity-AGENTS.md', '- **`m3max`（', '第一主力'],
  ['global-rules/antigravity-AGENTS.md', '- **`m1-max`（', '只做交互入口'],
  ['workspace-skeleton/Antigravity/AGENTS.md', '- 向 Cindy / Orca 派发会话与 Worker（', '第一主力、第二主力、只做交互入口'],
];

function readRules(dir) {
  return readdirSync(new URL(dir + '/', repo), { withFileTypes: true }).flatMap((entry) => {
    const path = posix.join(dir, entry.name);
    if (entry.isDirectory()) return readRules(path);
    if (!entry.isFile() || !entry.name.endsWith('.md')) return [];
    return [{ path, lines: readFileSync(new URL(path, repo), 'utf8').split(/\r?\n/) }];
  });
}

test('rules and templates do not revive retired facts or workflows', () => {
  const failures = [];
  for (const { path, lines } of ruleDirs.flatMap(readRules)) {
    for (const [index, line] of lines.entries()) {
      for (const pattern of obsolete) {
        const match = line.match(pattern);
        if (match) failures.push(path + ':' + (index + 1) + ': ' + match[0]);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('device roles stay in fleet-topology and one CLAUDE summary, except known Step 2B duplicates', () => {
  const failures = [];
  const allowedLines = [
    ['global-rules/CLAUDE.md', '- 主控（lead）的模型由', '只做交互入口、第一主力、第二主力'],
    ...deferred,
  ];
  for (const { path, lines } of ruleDirs.flatMap(readRules)) {
    if (path === 'global-rules/fleet-topology.md') continue;
    for (const [index, line] of lines.entries()) {
      const keywords = Array.from(line.matchAll(new RegExp(roles, 'g')), ([word]) => word).join('、');
      if (!keywords) continue;
      const allowed = allowedLines.findIndex(([file, prefix, words]) =>
        path === file && line.trimStart().startsWith(prefix) && keywords === words);
      if (allowed >= 0) allowedLines.splice(allowed, 1);
      else failures.push(path + ':' + (index + 1) + ': ' + keywords);
    }
  }
  assert.deepEqual(failures, []);
});

for (const [path, , words] of deferred) {
  test.todo('Step 2B removes duplicate device roles from ' + path + ' (' + words + ')');
}
