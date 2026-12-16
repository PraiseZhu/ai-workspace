import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const BUILD_SESSION_ID =
  '<device-id:m4-pro>::<session-id:build>';

const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
const prWorkflow = readFileSync(new URL('../pr.md', import.meta.url), 'utf8');
const uiEvidence = readFileSync(new URL('../ui-evidence.md', import.meta.url), 'utf8');
const qaHifiDemo = readFileSync(new URL('../../qa-hifi-demo/SKILL.md', import.meta.url), 'utf8');

test('Slack @Cindy 改动需求转交 BUILD 主会话并回帖停住，不再在线程里改代码或等「开 pr」', () => {
  assert.match(skill, /<thread_context>.*本会话来自 Slack/s);
  assert.ok(skill.includes(BUILD_SESSION_ID), 'SKILL.md 必须写明 BUILD 主会话地址');
  assert.match(skill, /send_to_session/);
  assert.match(skill, /\[转 BUILD\] 新需求/);
  assert.match(skill, /Slack 频道.*thread_ts.*链接/);
  assert.match(skill, /需求摘要/);
  assert.match(skill, /已定事项/);
  assert.match(skill, /待定问题/);
  assert.match(skill, /提需求的人/);
  assert.match(skill, /本线程会话 ID/);
  assert.match(skill, /已交给 BUILD 推进，进展会回到这里/);
  assert.match(skill, /不改代码/);
});

test('转 BUILD 正文含「分工」字段（说话人、原话、我们的范围只含/不含），字段数文字与条目数一致', () => {
  const block = /正文写齐以下([一二三四五六七八九十])项\*\*：\n((?:\s{5}- \*\*[^*]+\*\*：.*\n)+)/.exec(skill);
  assert.ok(block, 'SKILL.md 必须有「正文写齐以下 N 项」字段清单');
  const fields = [...block[2].matchAll(/- \*\*([^*]+)\*\*：(.*)/g)];
  const count = '一二三四五六七八九十'.indexOf(block[1]) + 1;
  assert.equal(fields.length, count, `字段数文字写「${block[1]}项」，实际 ${fields.length} 条`);
  const division = fields.find(([, name]) => name === '分工');
  assert.ok(division, '转 BUILD 正文字段必须含「分工」');
  assert.match(division[2], /说话人/);
  assert.match(division[2], /原话/);
  assert.match(division[2], /我们的范围只含：.*不含：/);
});

test('Slack 线程会话收到 BUILD 回填时原样发进线程，不加工不重做', () => {
  assert.match(skill, /收到 BUILD 回填/);
  assert.match(skill, /原样.*最终回复/);
  assert.match(skill, /不加工.*不重做/);
});

test('保留本机模式「提交 pr / 开 pr」与 deep-research 分流', () => {
  assert.match(skill, /本机模式/);
  assert.match(skill, /本机对话里用户说「提交 pr」或「开 pr」/);
  assert.match(skill, /deepresearch.*deep research.*评估.*深度评估.*调研/);
  assert.match(skill, /调用 `deep-research`/);
  assert.match(prWorkflow, /## 本机模式/);
  assert.match(prWorkflow, /## 执行会话模式/);
});

test('已移除 Slack 线程等用户本人说「开 pr」才提交的旧门禁表述', () => {
  for (const [name, content] of [
    ['SKILL.md', skill],
    ['pr.md', prWorkflow],
    ['ui-evidence.md', uiEvidence],
  ]) {
    assert.doesNotMatch(content, /用户本人说「开 pr」/, `${name} 不应残留旧门禁`);
    assert.doesNotMatch(content, /准备好了，说『开 pr』我就提交/, `${name} 不应残留旧停等回帖`);
    assert.doesNotMatch(content, /请再说一次『开 pr』/, `${name} 不应残留二次口令提示`);
    assert.doesNotMatch(content, /请在 Slack 里把目录选成/, `${name} Slack 模式不应因目录不对拒接`);
  }
  assert.match(qaHifiDemo, /thread-to-pr 本机模式用户说「开 pr」或 BUILD 分派执行即算确认/);
});
