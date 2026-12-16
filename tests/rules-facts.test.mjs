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
  /(?<!\w)(?!290989140\+PraiseZhu@users\.noreply\.github\.com)[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com|example\.(?:com|org|net|invalid)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i,
  /\b(?:todo-lifecycle|memory-zones|ingest-routing|akb-ingest-gate|akb-prefetch-protocol)(?:\.md)?\b/i,
  /\b(?:model-switch|project-ingest|file-ingest|research-ingest)\b|vault排版美化/i,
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

test('bwh-la SSH whitelists include the vault read-only tunnel', () => {
  const lines = readFileSync(new URL('global-rules/fleet-topology.md', repo), 'utf8').split(/\r?\n/);
  const whitelists = lines.filter((line) => /SSH 例外仅限|只有上表 `bwh-la` 一行的例外/.test(line));
  assert.equal(whitelists.length, 2);
  for (const line of whitelists) assert.match(line, /`m4-pro` 上的密码箱只读通道/);
});

test('cindy-cloud alone may host panoptes post-merge and nightly test timers, within bounds', () => {
  const lines = readFileSync(new URL('global-rules/fleet-topology.md', repo), 'utf8').split(/\r?\n/);
  const redLine = '**不在** `praise-cloud`、`praise-playstation`、`bwh-la` 或 `cindy-cloud` 上建常驻业务定时任务。';
  const ruleLines = lines.filter((line) => line.includes('**跑自动化与守护伙伴**'));
  assert.equal(ruleLines.length, 1);
  const [rule] = ruleLines;
  assert.ok(rule.includes(redLine), '四台机器的定时红线原文必须保留');
  const exception = rule.slice(rule.indexOf(redLine) + redLine.length);
  for (const must of [
    '唯一例外',
    '`cindy-cloud` 可挂 panoptes 合并后测试与夜间测试的定时（补漏、夜间、代码自动更新三条）',
    '只测新仓 `xindong/cindy-mivo-plugin`',
    '一次只跑一个测试',
    '和 `:99` 手测错开',
    '模型只用 `cindy-cloud` 白名单',
    '`deepseek/deepseek-flash:discount`',
    '`cindy-cloud` 上其他业务定时仍不建',
    '`praise-cloud`、`praise-playstation`、`bwh-la` 没有例外',
  ]) assert.ok(exception.includes(must), `例外缺少「${must}」`);

  const row = (host) => lines.find((line) => line.startsWith('| **`' + host + '`**'));
  assert.match(row('praise-cloud'), /严禁挂常驻业务定时任务/);
  assert.match(row('bwh-la'), /仍\*\*严禁\*\*派发重型构建、无头浏览器矩阵、Orca Worker、业务定时任务或非授权业务 SSH/);
  for (const host of ['praise-cloud', 'bwh-la', 'praise-playstation']) {
    assert.doesNotMatch(row(host), /panoptes|合并后测试|夜间测试/, `${host} 不得出现测试定时放行`);
  }
  assert.match(row('cindy-cloud'), /panoptes 合并后测试与夜间测试/);
});

test('fleet-topology and testing-standard both record grokbot-box retirement and cindy-cloud test host', () => {
  const hostSentences = {
    'global-rules/fleet-topology.md': [
      'panoptes 合并后测试与夜间测试改跑 `cindy-cloud`',
      'panoptes 合并后测试与夜间测试改在 `cindy-cloud` 跑',
      '`cindy-cloud` 可挂 panoptes 合并后测试与夜间测试的定时',
    ],
    'global-rules/testing-standard.md': [
      'panoptes 合并后测试与夜间测试改跑 `cindy-cloud`',
      'panoptes 的合并后测试（补漏）与夜间测试改在 `cindy-cloud` 跑',
    ],
  };
  for (const [path, sentences] of Object.entries(hostSentences)) {
    const text = readFileSync(new URL(path, repo), 'utf8');
    assert.match(text, /grokbot-box[^\n。]*已于 2026-12-09 退役/, `${path} 缺退役说明`);
    for (const sentence of sentences) assert.ok(text.includes(sentence), `${path} 缺测试机位置「${sentence}」`);
    assert.ok(text.includes('只测新仓 `xindong/cindy-mivo-plugin`'), `${path} 缺只测新仓`);
    assert.ok(text.includes('`deepseek/deepseek-flash:discount`'), `${path} 缺白名单模型`);
  }
});

test('device role keywords appear only in fleet-topology and one CLAUDE summary', () => {
  const matches = [];
  for (const { path, lines } of ruleDirs.flatMap(readRules)) {
    if (path === 'global-rules/fleet-topology.md') continue;
    // 生成文件：逐字拷贝 CLAUDE.md，一致性由 sync/build-codex-agents.test.mjs 保证，不算第二处说法。
    if (path === 'global-rules/codex-AGENTS.md') continue;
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

test('env-pitfalls records that deny-read rules do not protect secrets in Cindy sessions', () => {
  const lines = readFileSync(new URL('claude/rules-lib/env-pitfalls.md', repo), 'utf8').split(/\r?\n/);
  const entries = lines.filter((line) => line.includes('PraiseZhu/ai-workspace#146'));
  assert.equal(entries.length, 1, 'env-pitfalls.md 应有且只有一条 #146 说明');
  const [entry] = entries;
  for (const must of [
    '`Read(**/.env)`',
    '只管 Claude Code 自带的工具',
    '`cindy_exec`',
    '完全访问档（`bypassPermissions`）下整段跳过',
    '不含 `<vault-path>`',
    'https://github.com/makecindy/cindy/issues/17331',
    '不用 Read、`cat`、`grep`、`sed`',
    '`.env`',
    '只走 `agent-secret run`',
  ]) assert.ok(entry.includes(must), `#146 说明缺少「${must}」`);
});

test('global rules register secret catalog entries via agent-secret catalog-put and forbid unlocking the vault', () => {
  const rules = readFileSync(new URL('global-rules/CLAUDE.md', repo), 'utf8');
  assert.ok(!rules.includes('先在 catalog 登记'), 'global-rules/CLAUDE.md 仍让 agent 手改 catalog 登记');
  for (const must of [
    'agent-secret catalog-put <名字> --from-file <yaml>',
    '不对密码箱文件和文件夹用 chflags 解锁',
    '存值、改值、改目录说明只走 `agent-secret`',
    '维护要解锁时找用户',
  ]) assert.ok(rules.includes(must), `global-rules/CLAUDE.md 缺少「${must}」`);
});

test('Cindy memory protocol is present in all runtime entries and Codex additions stay host-neutral', () => {
  const entries = ['global-rules/CLAUDE.md', 'global-rules/codex-AGENTS.md', 'global-rules/pi-AGENTS.md'];
  for (const rel of entries) {
    const text = readFileSync(new URL(rel, repo), 'utf8');
    assert.match(text, /Cindy 记忆与工作台共享/);
    assert.match(text, /cindy_memory/);
    assert.match(text, /memory 不可用或读取失败/);
    assert.match(text, /停止依赖 memory 的后续动作并报告失败/);
    assert.match(text, /任务完全不依赖 memory 时，明确标注未加载后再继续/);
    assert.match(text, /不能静默假定已继承/);
    assert.match(text, /被动便签/);
    assert.match(text, /多步骤进度.*不用 memory 代替状态机/);
    assert.match(text, /用户明确形成稳定、跨会话仍有价值的决定或纠正时，再写回/, `${rel} 写回时机须与其他入口一致`);
    assert.doesNotMatch(text, /动作完成后，只有明确稳定/, `${rel} 不得把写回推迟到动作完成后`);
  }

  const codex = readFileSync(new URL('global-rules/codex-AGENTS.md', repo), 'utf8');
  const memoryStart = codex.indexOf('### Cindy 记忆与工作台共享');
  const memoryEnd = codex.indexOf('\n## ', memoryStart);
  const memorySection = codex.slice(memoryStart, memoryEnd === -1 ? codex.length : memoryEnd);
  assert.ok(memoryStart >= 0, 'Codex memory section must be present');
  // 生成后 Codex 习惯在 codex/codex-only.md「Codex 执行习惯」，编号习惯的最后一条是第 4 条「阶段交接带来源」。
  const habitsEnd = codex.indexOf('\n4. **阶段交接带来源');
  assert.ok(habitsEnd >= 0, 'Codex numbered habits must be present');
  assert.ok(memoryStart > habitsEnd, 'Codex memory section must follow the numbered global habits');
  assert.doesNotMatch(memorySection, /\/Users\/praise/);
  assert.match(memorySection, /\$\{CODEX_HOME:-\$HOME\/\.codex\}\/skills/);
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
