import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import handoff from '../claude/scripts/hooks/suggest-compact.js';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('edit milestones only suggest a handoff for an actual transfer', () => {
  for (const n of [79, 81, 119, 121]) assert.equal(handoff.formatHandoffSuggestion(n), null);
  for (const n of [80, 120]) {
    const message = handoff.formatHandoffSuggestion(n);
    assert.match(message, /当前会话/);
    assert.match(message, /handoff\.mjs/);
    assert.doesNotMatch(message, /切换阶段|查因→编码|开新会话/);
  }
});

// Static checks on the published instructions. They do not measure model behavior.
test('shared instructions separate local commits from pushing and preserve verification', () => {
  const rules = read('global-rules/CLAUDE.md');
  assert.doesNotMatch(rules, /直接修复提交.*提交推送/);
  assert.match(rules, /本地提交.{0,20}推送.{0,12}授权/);
  assert.match(rules, /验收条件/);
  assert.match(rules, /未验证/);
  for (const name of ['CLAUDE', 'pi-AGENTS', 'antigravity-AGENTS']) {
    const entry = read('global-rules/' + name + '.md');
    assert.match(entry, /当前会话/);
    assert.doesNotMatch(entry, /查因→编码.*开新会话/);
  }
});

test('goal distinguishes retired input from a complete current assignment', () => {
  const goal = read('skills/goal/SKILL.md');
  assert.doesNotMatch(goal, /判据：同一条消息里同时给出了 SC/);
  assert.match(goal, /五要素.{0,18}不能.{0,15}旧/);
  for (const marker of ['task-priority:projection', 'task-manifest.json', 'sc-manifest',
    'allowed_paths', 'OWNER_STANDING_AUTH: PR_PUSH_AND_REPLY', '$30', '零增量']) {
    assert.ok(goal.includes(marker), 'missing goal boundary: ' + marker);
  }
});

test('ordinary research can use available sources and a requested output format', () => {
  const research = read('skills/research-ops/SKILL.md');
  assert.doesNotMatch(research, /keep the four labeled sections|use `exa-search`/);
  assert.match(research, /来源/);
  assert.match(research, /日期/);
  assert.match(research, /指定.{0,6}格式/);
  assert.doesNotMatch(read('claude/rules/conclusion-first.md'), /把最多 10 行/);
});

// #351: ops schedules stay on light models while review routes keep their tier.
test('ops schedule tier guard is not removed or weakened and review routes keep their tier', () => {
  const routing = read('claude/rules/orca-model-routing.md');
  const clauses = routing.split(/\r?\n/).filter((line) => line.includes('运维定时档位红线'));
  assert.equal(clauses.length, 1, 'expected exactly one ops schedule tier clause');
  const [clause] = clauses;
  assert.match(clause, /^11\. \*\*运维定时档位红线\*\*/);
  assert.match(clause, /一律用轻量国产模型/);
  assert.match(clause, /显式写 `medium` 档位/);
  assert.doesNotMatch(clause, /可以|可用|允许|酌情|尽量|优先|建议/,
    'ops schedule clause must stay a hard rule, not a suggestion');
  assert.doesNotMatch(clause.replace('不继承全局 `max`', ''), /`max`|xhigh|ultra/,
    'ops schedule clause must not allow max/xhigh/ultra');
  assert.match(clause, /不随本条降档/);
  assert.match(routing, /\| reviewer：日常审查 \| `praise-review` \|/);
  assert.match(routing, /\| reviewer：高风险审查[^|]*\| `praise-review-deep` \|/);
});

test('generated Codex rules stay within 25600 bytes while keeping non-Claude shared rules (#419)', () => {
  const codex = read('global-rules/codex-AGENTS.md');
  const bytes = Buffer.byteLength(codex, 'utf8');
  assert.ok(bytes <= 25600, `global-rules/codex-AGENTS.md is ${bytes} bytes (target: <= 25600)`);
  assert.equal(codex.includes('## Claude 专属'), false);
  for (const section of ['## 委派', '## 统一审查分级与修复范围', '## Cindy 记忆与工作台共享', '## 公开仓防护']) {
    assert.ok(codex.includes(section), `codex-AGENTS.md lost shared section: ${section}`);
  }
});
