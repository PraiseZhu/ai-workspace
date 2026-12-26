// 输入只来自标准输入。没有提交、认领、接管或远程查询入口。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import { brief } from './batch.mjs';
import { startRequest } from '../../build-accept/scripts/start.mjs';
import { isMain } from './lib/common.mjs';
import { concrete, recommend } from './lib/specialty.mjs';

const now = '2026-12-25T00:00:00Z';
const device = '0'.repeat(64);
const fixture = fileURLToPath(new URL('../tests/fixtures/specialty/bindings.json', import.meta.url));
const defaults = JSON.parse(readFileSync(new URL('../config/defaults.json', import.meta.url), 'utf8'));

function baseline({ repo, scope, entry, openPr, missingRoute, unknownResources }) {
  const ref = repo + '#11';
  const root = repo + '#10';
  const title = '离线复核模块变更';
  const header = entry === 'child' ? '子 issue · 总 issue ' + root + ' · 并行组 A' : '独立 issue';
  const body = ['> ' + header + ' · 执行类型 混合 · 对应 1 个 PR（PR 指向 main）',
    '## 范围（可改）', ...scope.map(p => '- `' + p + '`：复核'),
    '## 验收标准', '- [ ] SC1 复核模块边界。验证：contract（测试点：交互与归属）'].join('\n\n');
  // 无产品作者，无真实项目目录。即使卡中有产品检查，也不会启动子进程。
  const item = { number: 11, repository_url: 'repos/' + repo, title, body, state: 'open' };
  const replies = new Map([
    ['issues/10', { number: 10, body: '总 issue' }],
    ['issues/11', item],
    ['issues/10/sub_issues?per_page=100', [item]],
    ['issues/10/comments?per_page=100&page=1', []],
    ['pulls?state=open&per_page=100&page=1', openPr ? [{ number: openPr, body: '任务 issue：' + ref }] : []],
  ]);
  const gh = args => {
    const prefix = 'api repos/' + repo + '/';
    const key = args.join(' ');
    if (!key.startsWith(prefix) || !replies.has(key.slice(prefix.length))) throw new Error('非夹具读取');
    return replies.get(key.slice(prefix.length));
  };
  if (entry === 'direct') {
    return { request: startRequest({ root: ref, device: 'local', acceptor: 'local:build', userWords: '离线对照',
      childCount: 0, isPublic: repo === 'PraiseZhu/ai-workspace', gh, now }) };
  }
  const config = { modelGroups: missingRoute ? {} : defaults.modelGroups, executionDevice: unknownResources ? null : device };
  const leadDigest = JSON.stringify({ ok: true, session_id: 'fixture', current_route: {
    source_kind: 'device', provider_device_id: device, harness: 'cc', provider_id: 'anthropic',
    model: 'claude-opus-5-5', effort: 'high',
  } });
  const repoDir = resolve('/offline');
  return brief({ gh, root, itemRef: ref, lead: 'fixture', leadDevice: device, leadDigest, config,
    repoDir, project: repoDir, repoFiles: scope, machineHeadroom: { ok: false }, now });
}

export function simulate(input) {
  const { repo, scope, entry, expected, openPr, unknownReceipt, dependencies = [], peers = [], sources = {} } = input;
  const keys = ['repo', 'scope', 'entry', 'expected', 'openPr', 'unknownReceipt', 'dependencies',
    'peers', 'sources', 'missingRoute', 'unknownResources', 'workflow', 'version'];
  const paths = list => Array.isArray(list) && list.length <= 200 && list.every(concrete);
  if (Object.keys(input).some(k => !keys.includes(k)) ||
      !paths(dependencies) || !paths(peers) || !sources || typeof sources !== 'object' || Array.isArray(sources) ||
      !paths(Object.keys(sources)) || !paths(Object.values(sources)) ||
      ['unknownReceipt', 'missingRoute', 'unknownResources'].some(k => k in input && typeof input[k] !== 'boolean') ||
      (entry === 'direct' && (openPr || input.missingRoute || input.unknownResources)))
    throw new Error('回放参数越界');
  if (!/^[\w-]+\/[\w.-]+$/.test(repo) || !['child', 'direct'].includes(entry) ||
      !paths(scope) || !scope.length || !Array.isArray(expected) || !expected.every(id => /^[a-z]+$/.test(id)) ||
      (openPr != null && (!Number.isSafeInteger(openPr) || openPr < 1))) throw new Error('回放输入无效');
  const before = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = fixture;
  try {
    const baselineIssues = [];
    const replay = () => {
      try { return baseline(input); }
      catch (error) {
        if (entry === 'child' && input.missingRoute && /modelGroups/.test(error.message))
          return { error: 'missing-route' };
        throw error;
      }
    };
    const original = replay();
    if (original.error) baselineIssues.push(original.error);
    if (original.machine_check_unknown) baselineIssues.push('unknown-resources');
    if (unknownReceipt) baselineIssues.push('unknown-receipt');
    if (openPr) baselineIssues.push('existing-pr');
    const advice = recommend(input);
    const actual = advice.suggestions.map(s => s.id);
    const after = replay();
    const changedFields = [...new Set([...Object.keys(original), ...Object.keys(after)])]
      .filter(key => !isDeepStrictEqual(original[key], after[key]));
    const extraPeople = Number(Boolean(after.request)) - Number(Boolean(original.request));
    return { original, after, changedFields, advice, baselineIssues, extraPeople,
      missed: expected.filter(id => !actual.includes(id)), unexpected: actual.filter(id => !expected.includes(id)) };
  } finally {
    if (before === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = before;
  }
}

if (isMain(import.meta.url)) console.log(JSON.stringify(JSON.parse(readFileSync(0, 'utf8')).map(simulate)));
