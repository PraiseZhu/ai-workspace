// charter.mjs：运行章程的校验、写入、读取，以及按章程交合并请求（PraiseZhu/approve-exec#105）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseAllowed, parseBuildStart, read, selectCharter, toCharter, write } from '../scripts/charter.mjs';
import { mergeRequest } from '../scripts/batch.mjs';
import { parseRepairRequest } from '../scripts/lib/issue.mjs';
import { startRequest } from '../../build-accept/scripts/start.mjs';
import { REPO, LOGIN, commentsKey, ghFrom, parentFixture } from './fixtures/issues/build.mjs';

const ROOT = `${REPO}#10`;
const LEAD = `${'a'.repeat(64)}::lead-1`;
const BUILD = `${'b'.repeat(64)}::build-1`;
export const CHARTER = {
  merge: { auto_request: true, bases: ['main', 'integration/*'] },
  conflict: { same_file: 'parallel' },
  prereview: 'feature',
  early_start: true,
  max_parallel: 6,
  manual_test: 'Orca Worker 在 Pro 上做 Mac 手测',
  user_words: '批准执行 acme/app#10，审查放行后自动合',
  lead_session: LEAD,
};

test('合法章程写入后读回，9 个字段逐一相等', () => {
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  write({ gh, rootRef: ROOT, raw: CHARTER, now: '2026-11-14T02:00:00.000Z' });
  assert.match(fixture[commentsKey(10)][0].body, /^批准执行章程：2026-11-14/);
  const { charter } = read({ gh, rootRef: ROOT });
  for (const k of Object.keys(CHARTER)) assert.deepEqual(charter[k], CHARTER[k], k);
  assert.equal(Object.keys(charter).length, 9, 'schema + 8 个业务字段');
});

test('#94 SC1 章程保留可选 BUILD 地址，拒绝错误类型、长度和字符', () => {
  const gh = ghFrom(parentFixture());
  write({ gh, rootRef: ROOT, raw: { ...CHARTER, acceptor_session: BUILD } });
  assert.equal(read({ gh, rootRef: ROOT }).charter.acceptor_session, BUILD);
  assert.equal(Object.hasOwn(toCharter(CHARTER), 'acceptor_session'), false);
  for (const value of [null, [BUILD], 'build-1', `${'x'.repeat(64)}::build-1`, `${'a'.repeat(64)}::`]) {
    assert.throws(() => toCharter({ ...CHARTER, acceptor_session: value }), /acceptor_session/);
  }
});

const USER_WORDS = '  批准执行 acme/app#10，保留我的原话  ';
const START = startRequest({ root: ROOT, device: 'a'.repeat(64), acceptor: BUILD, userWords: USER_WORDS, rootTitle: '[总] 试跑' }).message;
const REPAIR = `总 issue 修复要求 ${ROOT} · 第 2 次\n- SC1：缺少授权结果；证据：node test → exit 1\n- SC3：证据与目标不符；证据：https://github.com/acme/app/pull/9`;
const SC_FAILURES = [
  { id: 'SC1', problem: '缺少授权结果', evidence: 'node test → exit 1' },
  { id: 'SC3', problem: '证据与目标不符', evidence: 'https://github.com/acme/app/pull/9' },
];

test('#94 SC2 BUILD 的真实开工消息可直接写章程，保留用户原话并补 lead 地址', () => {
  const gh = ghFrom(parentFixture());
  const start = parseBuildStart(START.replaceAll('\n', '\r\n'), LEAD);
  assert.equal(start.root, ROOT);
  assert.equal(start.repair, null);
  write({ gh, rootRef: start.root, raw: start.charter });
  assert.deepEqual(read({ gh, rootRef: ROOT }).charter, {
    schema: 'approve-exec/charter@1', merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' }, prereview: 'feature', early_start: false, max_parallel: 4,
    manual_test: '用户', user_words: USER_WORDS, lead_session: LEAD, acceptor_session: BUILD,
  });
  const [header, , words] = START.split('\n');
  assert.throws(() => parseBuildStart(`${header}\n${words}`, LEAD), /第 2 行.*缺「章程：」/);
  assert.throws(() => parseBuildStart(`${header}\n章程：{\n${words}`, LEAD), /第 2 行.*合法 JSON/);
  assert.throws(() => parseBuildStart(START.replace(words, ''), LEAD), /第 3 行.*用户原话/);
});

test('#94 SC4 修复要求解析全部 SC，新 lead 接续时替换原地址并校验总 issue', () => {
  assert.deepEqual(parseRepairRequest(REPAIR), { root: ROOT, round: 2, sc: SC_FAILURES });
  const [header, jsonLine, words] = START.split('\n');
  const charter = JSON.parse(jsonLine.slice('章程：'.length));
  const restart = `${header}\n章程：${JSON.stringify({ ...charter, lead_session: LEAD })}\n${words}\n\n${REPAIR}`;
  const nextLead = `${'c'.repeat(64)}::lead-2`;
  const next = parseBuildStart(restart, nextLead);
  assert.deepEqual(next.repair, { root: ROOT, round: 2, sc: SC_FAILURES });
  assert.equal(next.charter.lead_session, nextLead);
  // #252：startRequest 输出自带统一尾注，末尾直接追加修复要求时 parseBuildStart 仍可正确剥离尾注并解析修复要求
  const restartWithFooter = `${START}\n\n${REPAIR}`;
  const parsedWithFooter = parseBuildStart(restartWithFooter, nextLead);
  assert.deepEqual(parsedWithFooter.repair, { root: ROOT, round: 2, sc: SC_FAILURES });
  assert.equal(parsedWithFooter.charter.lead_session, nextLead);
  assert.throws(() => parseBuildStart(restart.replace(`修复要求 ${ROOT}`, '修复要求 acme/app#8'), nextLead), /不是同一个总 issue/);
  assert.throws(() => parseRepairRequest(REPAIR.replace('第 2 次', '第 0 次')), /第 1 行/);
  assert.throws(() => parseRepairRequest(REPAIR.replace('；证据：node test → exit 1', '')), /第 2 行/);
  assert.throws(() => parseRepairRequest(REPAIR.replace('SC3：', 'SC1：')), /第 3 行.*重复/);
});

test('多一个未知字段、max_parallel 写 0、bases 含 release/x、地址格式不对都拒绝，消息里有字段名', () => {
  assert.throws(() => toCharter({ ...CHARTER, extra: 1 }), /清单外的字段：extra/);
  assert.throws(() => toCharter({ ...CHARTER, max_parallel: 0 }), /max_parallel/);
  assert.throws(() => toCharter({ ...CHARTER, merge: { auto_request: true, bases: ['release/x'] } }), /merge\.bases/);
  assert.throws(() => toCharter({ ...CHARTER, lead_session: 'lead-1' }), /lead_session/);
  assert.throws(() => toCharter({ ...CHARTER, prereview: 'sometimes' }), /prereview/);
  assert.throws(() => toCharter({ ...CHARTER, conflict: { same_file: 'maybe' } }), /conflict\.same_file/);
});

test('别人账号发的章程不采信；同一账号发两条取后一条；没有章程读回 null', () => {
  const gh = ghFrom(parentFixture());
  assert.equal(read({ gh, rootRef: ROOT }).charter, null);
  const mark = (c) => `批准执行章程：x\n\n<!-- approve-exec:charter v1 ${JSON.stringify(c)} -->`;
  const comments = [
    { id: 1, user: { login: LOGIN }, body: mark({ ...CHARTER, max_parallel: 2 }) },
    { id: 2, user: { login: LOGIN }, body: mark({ ...CHARTER, max_parallel: 4 }) },
    { id: 3, user: { login: 'someone-else' }, body: mark({ ...CHARTER, max_parallel: 9 }) },
  ];
  assert.equal(selectCharter(comments, LOGIN).max_parallel, 4);
});

test('baseAllowed：integration/* 只认一层；单层具体集成分支只放行该分支；没授权时一律不允许', () => {
  const c = toCharter(CHARTER);
  assert.equal(baseAllowed(c, 'main'), true);
  assert.equal(baseAllowed(c, 'integration/canvas-bounds-s1'), true);
  assert.equal(baseAllowed(c, 'integration/a/b'), false);
  assert.equal(baseAllowed(c, 'release/1.0'), false);
  assert.equal(baseAllowed(toCharter({ ...CHARTER, merge: { auto_request: false, bases: ['main'] } }), 'main'), false);
  assert.equal(baseAllowed(null, 'main'), false);

  const specific = toCharter({ ...CHARTER, merge: { auto_request: true, bases: ['integration/issue-143', 'main'] } });
  assert.deepEqual(specific.merge.bases, ['integration/issue-143', 'main']);
  assert.equal(baseAllowed(specific, 'integration/issue-143'), true);
  assert.equal(baseAllowed(specific, 'main'), true);
  assert.equal(baseAllowed(specific, 'integration/issue-144'), false);
  for (const badBase of ['integration/a/b', 'integration/..', 'integration/.', 'integration/', 'integration/a*b', 'release/x']) {
    assert.throws(() => toCharter({ ...CHARTER, merge: { auto_request: true, bases: [badBase] } }), /merge\.bases/);
  }
});

test('#163 SC2 direct 章程可读写，非法 mode 拒绝，旧章程兼容 lead', () => {
  const direct = toCharter({ ...CHARTER, mode: 'direct' });
  assert.equal(direct.mode, 'direct');
  assert.throws(() => toCharter({ ...CHARTER, mode: 'other' }), /mode 只能是 lead 或 direct/);
  assert.throws(() => toCharter({ ...CHARTER, mode: null }), /mode 只能是 lead 或 direct/);
  const legacy = toCharter(CHARTER);
  assert.equal(legacy.mode, 'lead');
  assert.equal(Object.prototype.propertyIsEnumerable.call(legacy, 'mode'), false);
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  write({ gh, rootRef: ROOT, raw: direct });
  assert.equal(read({ gh, rootRef: ROOT }).charter.mode, 'direct');
});

const MIVO = 'xindong/mivo-canvas-plugin';
const MIVO_ROOT = MIVO + '#10';
const HEAD = 'a'.repeat(40);
const PASS = { type: 'verdict_pass', ref: `${REPO}#11`, pr: 7, head: HEAD, at: '2026-11-14T01:00:00Z', id: 'p' };
function prFixture({ charter, pr = {}, events = [PASS], repo = MIVO } = {}) {
  const fixture = parentFixture();
  fixture[`api repos/${REPO}/pulls/7`] = { state: 'open', draft: false, merged_at: null, base: { ref: 'main' }, head: { sha: HEAD }, body: `任务 issue：${REPO}#11`, labels: [{ name: 'review:merge-ready' }], ...pr };
  fixture[commentsKey(11)] = events.map((e, i) => ({ id: 50 + i, user: { login: LOGIN }, created_at: e.at, body: `x\n\n<!-- approve-exec:event v1 ${JSON.stringify(e)} -->` }));
  if (repo !== MIVO) {
    fixture[`api repos/${REPO}/issues/7/events?per_page=100&page=1`] = [
      { event: 'labeled', label: { name: 'mivo-review:merge-ready' }, actor: { login: 'praisebuild[bot]' }, created_at: '2026-11-14T01:10:00Z' },
    ];
    fixture[`api repos/${REPO}/activity?ref=refs%2Fheads%2Ffeature&per_page=100`] = [
      { after: HEAD, timestamp: '2026-11-14T00:30:00Z' },
    ];
  }
  const gh = ghFrom(JSON.parse(JSON.stringify(fixture).replaceAll(REPO, repo)));
  if (charter) write({ gh, rootRef: `${repo}#10`, raw: charter });
  return gh;
}

test('按章程生成合并请求：两代 Mivo 都交伙伴，只认各自的放行标签', () => {
  for (const [repo, label, wrongLabel] of [
    ['xindong/mivo-canvas-plugin', 'review:merge-ready', 'mivo-review:merge-ready'],
    ['xindong/cindy-mivo-plugin', 'mivo-review:merge-ready', 'review:merge-ready'],
  ]) {
    const args = { prRef: `${repo}#7`, rootRef: `${repo}#10`, lead: 'lead-1' };
    const fixture = (name) => prFixture({
      repo, charter: CHARTER, pr: {
        labels: [{ name }], head: { sha: HEAD, ref: 'feature' }, user: { login: 'PraiseZhu' },
        body: `任务 issue：${REPO}#11\n合并顺序：无`,
      },
    });
    const out = mergeRequest({ ...args, gh: fixture(label) });
    assert.equal(out.route, 'partner');
    assert.deepEqual(out.pr_merge_input.prs, [{ repo, number: 7 }]);
    const message = repo === MIVO
      ? `${repo}#7 没有审查放行标签 ${label}：审查放行后才交合并请求`
      : `${repo}#7 审查放行无效（缺少 ${label}），等审查机在当前提交重新放行`;
    assert.throws(() => mergeRequest({ ...args, gh: fixture(wrongLabel) }), { message });
  }
});

test('merge-request：章程授权且目标分支在范围内才生成 pr-merge 的输入，带通知地址和用户原话', () => {
  const out = mergeRequest({ gh: prFixture({ charter: CHARTER }), prRef: `${MIVO}#7`, rootRef: MIVO_ROOT, lead: 'lead-1' });
  assert.equal(out.route, 'partner', 'Mivo 仓交合并伙伴');
  assert.deepEqual(out.pr_merge_input.prs, [{ repo: MIVO, number: 7 }]);
  assert.equal(out.pr_merge_input.notify_session, LEAD);
  assert.equal(out.pr_merge_input.authorization_text, CHARTER.user_words);
  assert.equal(mergeRequest({ gh: prFixture({ charter: CHARTER, pr: { merged_at: '2026-11-14T03:00:00Z' } }), prRef: `${MIVO}#7`, rootRef: MIVO_ROOT, lead: 'lead-1' }).already_merged, true);
});

test('merge-request：没有章程、章程没授权、目标分支不在范围、PR 还是 Draft 都拒绝', () => {
  const call = (gh) => () => mergeRequest({ gh, prRef: `${MIVO}#7`, rootRef: MIVO_ROOT, lead: 'lead-1' });
  assert.throws(call(prFixture()), /没有运行章程/);
  assert.throws(call(prFixture({ charter: { ...CHARTER, merge: { auto_request: false, bases: ['main'] } } })), /没有授权自动交合并请求/);
  assert.throws(call(prFixture({ charter: { ...CHARTER, merge: { auto_request: true, bases: ['main'] } }, pr: { base: { ref: 'integration/s1' } } })), /不含 .* 的目标分支 integration\/s1/);
  assert.throws(call(prFixture({ charter: CHARTER, pr: { draft: true } })), /不是开着的正式 PR/);
});

test('merge-request 只对本次 run 里审查放行、且判通过后没变过的 PR 生成输入（单审 P1）', () => {
  const call = (opts) => () => mergeRequest({ gh: prFixture({ charter: CHARTER, ...opts }), prRef: `${MIVO}#7`, rootRef: MIVO_ROOT, lead: 'lead-1' });
  assert.throws(call({ pr: { body: '任务 issue：acme/app#99' } }), /不是 xindong\/mivo-canvas-plugin#10 的子 issue/);
  assert.throws(call({ pr: { body: '没有任务 issue 行' } }), /不是 xindong\/mivo-canvas-plugin#10 的子 issue/);
  assert.throws(call({ pr: { labels: [] } }), /没有审查放行标签/);
  assert.throws(call({ events: [] }), /最新的裁决不是通过/);
  assert.throws(call({ events: [PASS, { ...PASS, type: 'verdict_revise', at: '2026-11-14T02:00:00Z', id: 'r' }] }), /最新的裁决不是通过/);
  assert.throws(call({ pr: { head: { sha: 'b'.repeat(40) } } }), /判通过后代码变了/);
});

test('通过事件没记代码版本（手写或损坏的标记）：不采信，merge-request 拒绝（单审第 2 轮 P2）', () => {
  const noHead = { type: 'verdict_pass', ref: `${REPO}#11`, at: '2026-11-14T01:00:00Z', id: 'p' };
  assert.throws(() => mergeRequest({ gh: prFixture({ charter: CHARTER, events: [noHead] }), prRef: `${MIVO}#7`, rootRef: MIVO_ROOT, lead: 'lead-1' }), /最新的裁决不是通过/);
});
