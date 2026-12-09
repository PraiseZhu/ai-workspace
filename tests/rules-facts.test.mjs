import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import test from 'node:test';

const repo = new URL('../', import.meta.url);
const ruleDirs = ['global-rules', 'claude/rules', 'claude/rules-lib', 'workspace-skeleton', 'templates'];
const obsolete = [
  /(?<![\w.-])routing\.json(?![\w.-])/,
  /以 `m1-max` 上的 `agent-secret`/,
  /要用密钥时 `ssh m4-pro` 后用登录 shell 跑/,
  /agent-secret get\b|取值（`get`/,
  /Syncthing 同步/,
  /`m1-max`\/`m3max` 开发/,
  /\b(?:KEEL(?:_\w+)?|JEV(?:_\w+)?|pstack_start|pr_open|pr_wait|pr_threads|pr_status|pr_ready|report_mergeable|stopped_after_handoff|verify_current_head)\b/i,
  /默认不用\s*opus/i,
  /缺\s*GPT\s*单审/,
  /praisetodesign-stack|zhuzan@xd\.com/,
];
const roles = /第一主力|第二主力|只做交互入口/;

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

test('bwh-la SSH whitelists include the Aegis vault tunnel', () => {
  const lines = readFileSync(new URL('global-rules/fleet-topology.md', repo), 'utf8').split(/\r?\n/);
  const whitelists = lines.filter((line) => /SSH 例外仅限|只有上表 `bwh-la` 一行的例外/.test(line));
  assert.equal(whitelists.length, 2);
  for (const line of whitelists) assert.match(line, /Project Aegis 的密码箱只读通道/);
});

test('device role keywords appear only in fleet-topology and one CLAUDE summary', () => {
  const matches = [];
  for (const { path, lines } of ruleDirs.flatMap(readRules)) {
    if (path === 'global-rules/fleet-topology.md') continue;
    for (const line of lines) {
      const keywords = Array.from(line.matchAll(new RegExp(roles, 'g')), ([word]) => word);
      if (keywords.length) matches.push({ path, keywords });
    }
  }
  assert.deepEqual(matches, [{
    path: 'global-rules/CLAUDE.md',
    keywords: ['只做交互入口', '第一主力', '第二主力'],
  }]);
});

test('global-rules check-pr-body.sh --stage open includes both PR and issue args', () => {
  const hits = [];
  const failures = [];
  for (const { path, lines } of readRules('global-rules')) {
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(/check-pr-body\.sh --stage open([^\n`]*)/g)) {
        hits.push(path + ':' + (index + 1));
        if (!/^ <[^>]+> <[^>]+#[^>]+>/.test(match[1])) {
          failures.push(path + ':' + (index + 1) + ': ' + match[0]);
        }
      }
    }
  }
  assert.ok(hits.length > 0, 'expected at least one check-pr-body.sh --stage open reference in global-rules');
  assert.deepEqual(failures, []);
});

test('sessions.md enforces project binding for auto-created sessions and Orca Workers plus lead auto-pin', () => {
  const sessions = readFileSync(new URL('../claude/rules-lib/sessions.md', import.meta.url), 'utf8');
  for (const must of [
    '自动新建的会话与 Worker 必须归到目标仓项目',
    '用户自己手动建的会话不动',
    '显式传 `project_path`',
    '核对回执里的 `project_path` 与请求一致',
    '先归档再重派',
    'Orca Worker（`create_worker` / `create_workers`）',
    '无论同电脑还是跨电脑（`execution_device_id`），也无论 lead 自己是否在项目里',
    '显式传 `working_dir` 为目标仓在 Worker 所在电脑上已登记的项目目录',
    'list_projects({ device: execution_device_id })',
    'archive_sessions',
    'status="archived"',
    'lead 自动置顶',
    'pin_sessions',
    'get_task_digest',
    'unpin_sessions',
  ]) {
    assert.ok(sessions.includes(must), `claude/rules-lib/sessions.md 缺少「${must}」`);
  }
});
