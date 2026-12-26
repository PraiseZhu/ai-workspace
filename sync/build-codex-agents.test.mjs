// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyHarnessLive } from './apply-harness-live.mjs';
import {
  CLAUDE_ONLY_HEADINGS,
  CLAUDE_ONLY_RULES,
  CLAUDE_RULES_DIR,
  CODEX_ONLY_SOURCE,
  OUTPUT,
  SHARED_RULES_SOURCE,
  WRITE_COMMAND,
  buildCodexAgents,
  checkCodexAgents,
  listSharedRuleFiles,
  stripClaudeOnlySections,
} from './build-codex-agents.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (root, rel) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');

function runCli(root, ...args) {
  return spawnSync(process.execPath, [join(root, 'sync', 'build-codex-agents.mjs'), ...args], { encoding: 'utf8' });
}

test('checked-in global-rules/codex-AGENTS.md is exactly what the generator builds', () => {
  const { upToDate } = checkCodexAgents(repoRoot);
  assert.ok(upToDate, `${OUTPUT} 已过期，请运行 ${WRITE_COMMAND} 后一起提交`);
  const run = runCli(repoRoot, '--check');
  assert.equal(run.status, 0, run.stderr);
});

test('Codex rules contain shared CLAUDE.md (without Claude-only sections) and every shared claude/rules file verbatim', () => {
  const codex = read(repoRoot, OUTPUT);
  const sharedRaw = read(repoRoot, SHARED_RULES_SOURCE).trim();
  assert.ok(sharedRaw.includes('## Claude 专属'), 'source CLAUDE.md must keep ## Claude 专属 for Claude');
  assert.ok(codex.includes(stripClaudeOnlySections(sharedRaw)), 'shared CLAUDE.md (minus Claude-only sections) must be included verbatim');
  for (const heading of CLAUDE_ONLY_HEADINGS) {
    assert.equal(codex.includes(heading), false, `generated Codex rules must exclude ${heading}`);
  }
  assert.equal(codex.includes('check-projects-compliance.sh'), false, 'body of ## Claude 专属 must be stripped from Codex rules');
  assert.ok(codex.includes(read(repoRoot, CODEX_ONLY_SOURCE).trim()), 'Codex-only rules must be included verbatim');
  const shared = listSharedRuleFiles(repoRoot);
  assert.ok(shared.length >= 9, `expected the shared rule files, got ${shared.length}`);
  for (const name of shared) {
    assert.ok(codex.includes(read(repoRoot, `${CLAUDE_RULES_DIR}/${name}`).trim()), `${name} must be included verbatim`);
  }
  for (const name of CLAUDE_ONLY_RULES.keys()) {
    assert.ok(existsSync(join(repoRoot, CLAUDE_RULES_DIR, name)), `Claude-only list names a missing file: ${name}`);
    assert.equal(codex.includes(read(repoRoot, `${CLAUDE_RULES_DIR}/${name}`).trim()), false, `${name} is Claude-only`);
  }
});

test('stripClaudeOnlySections removes ## Claude 专属 blocks (including subheadings and EOF) without touching code fences', () => {
  const sample = [
    '# Global Rules',
    '',
    '## 保留段',
    '',
    '```md',
    '## Claude 专属',
    '示例里的标题不删',
    '```',
    '',
    '## Claude 专属',
    '',
    '- 仅 Claude 生效',
    '',
    '### 子标题',
    '',
    '```sh',
    '## 代码块里的伪标题不会提前结束剔除',
    '```',
    '',
    '## 后续共享段',
    '',
    '- 必须保留',
  ].join('\n');

  const stripped = stripClaudeOnlySections(sample);
  assert.ok(stripped.includes('示例里的标题不删'), 'fenced code block example must remain intact');
  assert.equal(stripped.includes('仅 Claude 生效'), false);
  assert.equal(stripped.includes('### 子标题'), false);
  assert.equal(stripped.includes('代码块里的伪标题不会提前结束剔除'), false);
  assert.ok(stripped.includes('## 后续共享段\n\n- 必须保留'));

  const atEof = '# Title\n\n## Keep\n\nok\n\n## Claude 专属\n\n- tail only\n';
  assert.equal(stripClaudeOnlySections(atEof), '# Title\n\n## Keep\n\nok');
});

test('Codex-only part keeps the rules that exist only for Codex', () => {
  const codexOnly = read(repoRoot, CODEX_ONLY_SOURCE);
  for (const heading of ['## 隐藏运行根', '## 硬安全边界', '## 内容隐私边界', '## Codex 执行习惯', '## 默认 Subagent 策略',
    '## 修改规则', '## 完成合约', '## Orca 跨 Agent 路由', '## Skill 触发']) {
    assert.ok(codexOnly.includes(`\n${heading}`), `missing Codex-only section ${heading}`);
  }
  for (const phrase of ['效率优先、主动并行', 'mcp__cindy_orca__create_worker', '确认返回模式仍是 `bypassPermissions`',
    '--from codex', '密钥不得提交到任何仓库',
    'rules-lib/skill-trigger-detail.md', '`issue 评估`（`issue-assess`）> 通用评估（`deep-research`）']) {
    assert.ok(codexOnly.includes(phrase), `missing Codex-only rule: ${phrase}`);
  }
});

test('a shared rule edited or added without regenerating fails the check with the fix command', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codex-agents-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['sync', 'codex', 'global-rules', CLAUDE_RULES_DIR]) mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(join(repoRoot, 'sync', 'build-codex-agents.mjs'), join(root, 'sync', 'build-codex-agents.mjs'));
  const lib = 'skills/approve-exec/scripts/lib';
  mkdirSync(join(root, lib), { recursive: true });
  copyFileSync(join(repoRoot, lib, 'common.mjs'), join(root, lib, 'common.mjs'));
  writeFileSync(join(root, CODEX_ONLY_SOURCE), '# Codex 专属规则\n\nCodex only.\n');
  writeFileSync(join(root, SHARED_RULES_SOURCE), '# Global Rules\n\n- 第一条。\n\n## Claude 专属\n\n- 仅 Claude。\n\n## 共享尾段\n\n- 仍共享。\n');
  writeFileSync(join(root, CLAUDE_RULES_DIR, 'b-rule.md'), '# B\n\nrule b\n');
  writeFileSync(join(root, CLAUDE_RULES_DIR, 'agent-dispatch.md'), '# Claude only\n\nhaiku sonnet opus\n');

  const written = runCli(root, '--write');
  assert.equal(written.status, 0, written.stderr);
  assert.match(written.stdout, /已生成/, 'the CLI must really run, not silently skip');
  const fresh = runCli(root, '--check');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.stdout, /是最新的/);
  const first = read(root, OUTPUT);
  assert.ok(first.includes('rule b') && first.includes('第一条') && first.includes('Codex only.') && first.includes('仍共享'));
  assert.equal(first.includes('haiku sonnet opus'), false);
  assert.equal(first.includes('## Claude 专属'), false);
  assert.equal(first.includes('仅 Claude'), false);

  writeFileSync(join(root, CLAUDE_RULES_DIR, 'a-new-rule.md'), '# A\n\nnew shared rule\n');
  let stale = runCli(root, '--check');
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, new RegExp(WRITE_COMMAND.replaceAll('.', '\\.')));
  assert.equal(runCli(root, '--write').status, 0);
  const second = read(root, OUTPUT);
  assert.ok(second.indexOf('new shared rule') < second.indexOf('rule b'), 'rule files are concatenated in name order');

  writeFileSync(join(root, SHARED_RULES_SOURCE), '# Global Rules\n\n- 第一条（改过）。\n');
  stale = runCli(root, '--check');
  assert.equal(stale.status, 1);
  assert.equal(runCli(root, '--write').status, 0);
  assert.ok(read(root, OUTPUT).includes('第一条（改过）'));
  assert.equal(runCli(root, '--check').status, 0);
});

test('applyHarnessLive installs the generated rules as ~/.codex/AGENTS.md and sets project_doc_max_bytes = 98304', (t) => {
  const sharedCodexConfig = JSON.parse(read(repoRoot, 'codex/config.shared.json'));
  assert.equal(sharedCodexConfig.topLevel?.project_doc_max_bytes, 98304, 'codex/config.shared.json must set topLevel.project_doc_max_bytes = 98304');
  const homeDir = mkdtempSync(join(tmpdir(), 'codex-agents-home-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), repoRoot });
  const installed = readFileSync(join(homeDir, '.codex', 'AGENTS.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(installed, buildCodexAgents(repoRoot));
  const installedConfig = readFileSync(join(homeDir, '.codex', 'config.toml'), 'utf8');
  assert.match(installedConfig, /^project_doc_max_bytes\s*=\s*98304$/m, '~/.codex/config.toml must contain project_doc_max_bytes = 98304');
});

test('Cindy 媒体动作从各端回到同一计划和技能', () => {
  const source = read(repoRoot, SHARED_RULES_SOURCE);
  const entry = source.split('\n').find(line => line.includes('对话/画布图像视频操作'));
  assert.ok(entry?.includes('Mivo') && entry.includes('rules-lib/mivo.md'));
  assert.ok(read(repoRoot, OUTPUT).includes(entry));
  const rule = read(repoRoot, 'claude/rules-lib/mivo.md');
  assert.ok(rule.includes('skills/mivo/SKILL.md') && rule.includes('media-plan/v1'));
  for (const agent of ['pi','claude','antigravity']) {
    assert.ok(read(repoRoot, 'global-rules/' + agent + '-AGENTS.md').includes(SHARED_RULES_SOURCE));
  }
  for (const skill of ['midjourney','mivo']) {
    const file = join(repoRoot,'skills',skill,'SKILL.md');
    const body = readFileSync(file,'utf8');
    assert.match(body,/默认走 Mivo/);
    assert.doesNotMatch(body,/默认按网页版|旧版仍用|只有指定 Mivo/);
    for (const [,link] of body.matchAll(/\]\((\.\.?\/[^)]+|(?:references|workflows|config)\/[^)]+)\)/g)) {
      assert.ok(existsSync(resolve(dirname(file),link)),link);
    }
  }
});
