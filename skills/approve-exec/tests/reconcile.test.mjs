// reconcile-rules.mjs：阶段判定、期限、幂等、章程分路、广播、运行报告（PraiseZhu/approve-exec#103、#105、#108）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIVO_NEW_REPO as partnerRepo, ACTIONS, DEADLINES, NOTE_SUMMARY_MAX, ROOT_STAGES, STAGES, TERMINAL_STAGES, findUncoveredStages, hasValidMergeOrder, isMivoAutoQueued, reconcile, selectBuildAcceptAt, selectNotes, selectReminders, selectStage, toFacts, toReport } from '../scripts/lib/reconcile-rules.mjs';
import { remind, remindDone } from '../scripts/note.mjs';
import { containsSensitiveId } from '../scripts/lib/session-ref.mjs';
import { toCharter } from '../scripts/charter.mjs';
import { capture, toSlim } from '../scripts/replay-capture.mjs';
import { parseReconcileDevices, readFacts, readUnresolvedReviewThreads, reconcileSearch, searchRoots, shouldReadRootOnThisDevice } from '../scripts/reconcile.mjs';
import { DEFAULT_PERMISSIONS } from '../scripts/lib/app-token.mjs';
import { commentsKey as fixtureCommentsKey, ghFrom, parentFixture } from './fixtures/issues/build.mjs';

const CLI = fileURLToPath(new URL('../scripts/reconcile.mjs', import.meta.url));
const R = 'acme/app';
const ref = (n) => `${R}#${n}`;
const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const T = (hhmm) => `2026-11-14T${hhmm}:00Z`;
const CHARTER = toCharter({
  merge: { auto_request: true, bases: ['main', 'integration/*'] }, conflict: { same_file: 'parallel' }, prereview: 'feature',
  early_start: true, max_parallel: 6, manual_test: 'x', user_words: 'x', lead_session: `${'a'.repeat(64)}::lead-1`,
});

const ev = (type, at, extra = {}) => ({ type, ref: ref(11), at, pr: 5, head: H1, ...extra });
const pr = (over = {}) => ({ draft_green:true, number: 5, base: 'main', draft: true, merged: false, merged_at: null, head: H1, ready_at: null, label_at: null, first_label_at: null, commits: [{ sha: H1, at: T('01:00') }], reviews: [], pending_checks: false, ...over });
const child = (over = {}) => ({ ref: ref(11), closed: false, closed_at: null, events: [], pr: null, ...over });
const facts = (children, over = {}) => ({ root: ref(10), at: T('12:00'), charter: null, children, notes: [], ...over });
const stageOf = (c) => selectStage(c).stage;
const dueOf = (f) => reconcile(f).due.map((d) => `${d.action}@${d.ref.split('#')[1]}`);

test('9 种阶段各判一次', () => {
  const dispatch = ev('dispatch', T('00:00'), { session: 's11' });
  const cases = {
    not_started: child(),
    in_dev: child({ events: [dispatch] }),
    awaiting_verdict: child({ events: [dispatch, ev('ready_for_verdict', T('02:00'))], pr: pr() }),
    revising: child({ events: [dispatch, ev('ready_for_verdict', T('02:00')), ev('verdict_revise', T('02:10'))], pr: pr() }),
    accepted_draft: child({ events: [dispatch, ev('verdict_pass', T('02:10'))], pr: pr() }),
    in_review: child({ events: [dispatch, ev('verdict_pass', T('02:10'))], pr: pr({ draft: false, ready_at: T('02:20') }) }),
    merge_ready: child({ events: [dispatch, ev('verdict_pass', T('02:10'))], pr: pr({ draft: false, ready_at: T('02:20'), label_at: T('03:00') }) }),
    merged: child({ events: [dispatch], pr: pr({ draft: false, merged: true, merged_at: T('04:00') }) }),
    closed: child({ closed: true, closed_at: T('04:05'), events: [dispatch] }),
  };
  assert.deepEqual(Object.keys(cases), STAGES);
  for (const [want, c] of Object.entries(cases)) assert.equal(stageOf(c), want, want);
  // 要改之后又发了待验收 → 回到等 lead
  assert.equal(stageOf(child({ events: [dispatch, ev('verdict_revise', T('02:10')), ev('ready_for_verdict', T('03:00'))], pr: pr() })), 'awaiting_verdict');
  // 撤回后没有 PR → 回到没开始
  assert.equal(stageOf(child({ events: [dispatch, ev('withdraw', T('01:00'))] })), 'not_started');
});

test('SC9 对账按 PR 仓认放行与撤回，别仓的同类标签不改变阶段', () => {
  const readyAt = T('02:20');
  const labeledAt = T('03:00');
  const revokedAt = T('03:10');
  const oldLabel = 'review:merge-ready';
  const newLabel = 'mivo-review:merge-ready';
  const timeline = (label, event = 'labeled', at = labeledAt) => ({ event, at, label });
  const state = (repo, events, at = T('03:05'), mergeReady = null) => {
    const data = {
      root: { ref: ref(10) },
      children: [{ ref: ref(11) }],
      prs: [{ repo, task_ref: ref(11), number: 5, base: 'main', created_at: T('01:00'), head_sha: H1,
        events: [{ event: 'ready_for_review', at: readyAt }, ...events], merge_ready: mergeReady }],
    };
    const [item] = toFacts(data, at).children;
    const { stage, since } = selectStage(item);
    return { stage, since, firstLabel: item.pr.first_label_at };
  };
  const reviewing = { stage: 'in_review', since: readyAt, firstLabel: null };
  const ready = { stage: 'merge_ready', since: labeledAt, firstLabel: labeledAt };
  const oldRepo = 'xindong/mivo-canvas-plugin';
  const newRepo = 'Xindong/Cindy-Mivo-Plugin';
  const approval = { at: labeledAt, reason: null };
  assert.deepEqual(state(newRepo, [timeline(newLabel)], T('03:05'), approval), ready);
  assert.deepEqual(state(newRepo, [timeline(newLabel)]), { ...reviewing, firstLabel: labeledAt });
  assert.deepEqual(state(newRepo, [timeline(newLabel)], T('02:55'), approval), reviewing);
  assert.deepEqual(state(newRepo, [timeline(oldLabel)]), reviewing);
  assert.deepEqual(state(oldRepo, [timeline(oldLabel)]), ready);
  assert.deepEqual(state(oldRepo, [timeline(newLabel)]), reviewing);
  assert.deepEqual(state(newRepo, [timeline(newLabel), timeline(oldLabel, 'unlabeled', revokedAt)], T('03:15'), approval), ready);
  assert.deepEqual(state(newRepo, [timeline(newLabel), timeline(newLabel, 'unlabeled', revokedAt)], T('03:15')), {
    ...reviewing, firstLabel: labeledAt,
  });
});

test('期限：到期才产生动作，动作只有四种，等谁写得对', () => {
  const dispatch = ev('dispatch', T('00:00'), { session: 's11' });
  const waiting = child({ events: [dispatch, ev('ready_for_verdict', T('11:50'))], pr: pr() });
  assert.deepEqual(dueOf(facts([waiting])), [], '待验收 10 分钟，没到 15 分钟期限');
  assert.deepEqual(dueOf(facts([waiting], { at: T('12:06') })), ['wake_lead@11']);
  const accepted = child({ events: [dispatch, ev('verdict_pass', T('11:00'), { legacy: true })], pr: pr() });
  const out = reconcile(facts([accepted]));
  assert.deepEqual(out.due.map((d) => [d.action, d.target]), [['wake_owner', 'owner']]);
  assert.equal(out.children[0].waiting_on, 'owner');
  assert.equal(out.children[0].waited_min, 60);
  assert.equal(out.children[0].session, 's11');
  for (const d of out.due) assert.ok(ACTIONS.includes(d.action));
  assert.equal(DEADLINES.accepted_draft.minutes, 30);
});

test('#163 SC4 direct 模式只叫醒执行会话，不生成 lead 重判或派下一批提醒', () => {
  const direct = toCharter({ ...CHARTER, mode: 'direct', lead_session: `${'b'.repeat(64)}::owner-1` });
  const h = child({
    ref: ref(10),
    events: [ev('dispatch', T('00:00'), { ref: ref(10), session: 'owner-1' }), ev('ready_for_verdict', T('02:00'), { ref: ref(10) })],
    pr: pr({ number: 5 }),
  });
  const due = reconcile(facts([h], { root: ref(10), charter: direct, at: T('03:00') })).due;
  assert.deepEqual(due.map(({ action, target }) => [action, target]), [['wake_owner', 'owner']]);
  assert.doesNotMatch(due[0].reason, /lead|派下一批|重新判/);
});

test('#163 direct 对账从章程回退执行会话地址，并拒绝失败的自检记录', () => {
  const direct = toCharter({ ...CHARTER, mode: 'direct', lead_session: `${'b'.repeat(64)}::owner-1` });
  const h = child({
    ref: ref(10),
    events: [
      { type: 'prereview', ref: ref(10), pr: 5, head: H1, at: T('02:00'), note: '审查未通过；e2e 失败' },
    ],
    pr: pr({ number: 5, draft: false, ready_at: T('01:00'), checks_green: true }),
  });
  assert.equal(selectStage(h, ref(10), direct).stage, 'in_review');

  h.events[0].note = '审查通过；e2e 通过';
  assert.equal(selectStage(h, ref(10), direct).stage, 'merge_ready');
  const out = reconcile(facts([h], { root: ref(10), charter: direct, at: T('03:00') }));
  assert.equal(out.children[0].session, 'owner-1');
  assert.deepEqual(out.due.map(({ action, target }) => [action, target]), [['request_merge', 'owner']]);
});

test('开发中：6 小时内有新提交不算停滞；检查在跑时不催，卡住转给 lead', () => {
  const dispatch = ev('dispatch', T('00:00'), { session: 's11' });
  const at = T('07:00');
  assert.deepEqual(dueOf(facts([child({ events: [dispatch] })], { at })), ['wake_owner@11'], '7 小时没有任何动静');
  assert.deepEqual(dueOf(facts([child({ events: [dispatch], pr: pr({ commits: [{ sha: H1, at: T('05:00') }] }) })], { at })), []);
  assert.deepEqual(dueOf(facts([child({ events: [dispatch], pr: pr({ pending_checks: true }) })], { at })), []);
  assert.deepEqual(dueOf(facts([child({ events: [dispatch, ev('blocked', T('00:30'))] })], { at })), ['wake_lead@11']);
});

test('审查中：2 小时内有新提交或新审查结论不算停滞', () => {
  const events = [ev('dispatch', T('00:00'), { session: 's11' }), ev('verdict_pass', T('02:10'), { legacy: true })];
  const quiet = child({ events, pr: pr({ draft: false, ready_at: T('02:20') }) });
  assert.deepEqual(dueOf(facts([quiet], { at: T('04:30') })), ['wake_lead@11']);
  const active = child({ events, pr: pr({ draft: false, ready_at: T('02:20'), reviews: [{ at: T('03:30') }] }) });
  assert.deepEqual(dueOf(facts([active], { at: T('04:30') })), []);
});

test('审查停滞：Mivo 与默认提示一致', () => {
  const at = T('04:30');
  const factsFor = (ref) => toFacts({
    children: [{ ref }],
    prs: [{ task_ref: ref, number: 5, created_at: T('01:00'), events: [{ event: 'ready_for_review', at: T('02:20') }] }],
  }, at);
  const session = reconcile(factsFor(ref(11))).due;
  assert.equal(session.length, 1);
  assert.equal(session[0].reason, 'PR #5 转正式后 130 分钟没有新提交也没有新的审查结论（期限 120）：查审查机和本 PR 的跟进会话');
  const mivo = factsFor('xindong/mivo-canvas-plugin#11');
  assert.equal(reconcile(mivo).due[0].reason, session[0].reason);
});

test('幂等：同一份事实算两遍，输出逐字节相同', () => {
  const f = facts([
    child({ events: [ev('dispatch', T('00:00'), { session: 's11' }), ev('verdict_pass', T('02:00'), { legacy: true })], pr: pr() }),
    child({ ref: ref(12), events: [{ type: 'dispatch', ref: ref(12), at: T('00:00'), session: 's12' }] }),
  ]);
  assert.equal(JSON.stringify(reconcile(f)), JSON.stringify(reconcile(structuredClone(f))));
});

test('请示满 15 分钟叫醒 lead，答复只关闭对应的请示', () => {
  const request = ev('ask_lead', T('11:45'), { id: 'question-1' });
  const recent = ev('ask_lead', T('11:46'), { id: 'question-2' });
  const otherReply = ev('ask_lead', T('11:48'), { id: 'reply-2', resolves: recent.id });
  const reply = ev('ask_lead', T('12:00'), { id: 'reply-1', resolves: request.id });
  const pending = child({ events: [request, recent, otherReply] });
  assert.deepEqual(dueOf(facts([pending], { at: T('11:59') })), []);
  assert.deepEqual(dueOf(facts([pending])), ['wake_lead@11']);
  assert.deepEqual(dueOf(facts([{ ...pending, events: [...pending.events, reply] }])), []);
});

test('复核：只认 v3 事件里记的版本；旧手写裁决不产生复核；重新判通过后消失', () => {
  const dispatch = ev('dispatch', T('00:00'), { session: 's11' });
  const moved = pr({ draft: false, ready_at: T('02:20'), head: H2, commits: [{ sha: H1, at: T('01:00') }, { sha: H2, at: T('11:30') }] });
  assert.deepEqual(dueOf(facts([child({ events: [dispatch, ev('verdict_pass', T('02:10'))], pr: moved })])), ['recheck@11']);
  assert.deepEqual(dueOf(facts([child({ events: [dispatch, ev('verdict_pass', T('02:10'), { legacy: true })], pr: moved })])), []);
  assert.deepEqual(dueOf(facts([child({ events: [dispatch, ev('verdict_pass', T('02:10')), ev('verdict_pass', T('11:40'), { head: H2 })], pr: moved })])), []);
});

test('章程分路：没有章程任何时候都不交合并请求；授权且目标分支在范围内才交；有未复核的改动不交', () => {
  const events = [ev('dispatch', T('00:00'), { session: 's11' }), ev('verdict_pass', T('02:10'))];
  const ready = (over = {}) => child({ ref: 'xindong/mivo-canvas-plugin#11', events, pr: pr({ draft: false, ready_at: T('02:20'), label_at: T('11:00'), ...over }) });
  assert.deepEqual(dueOf(facts([ready()])), ['wake_lead@11']);
  assert.match(reconcile(facts([ready()])).due[0].reason, /没有运行章程/);
  assert.deepEqual(dueOf(facts([ready()], { charter: CHARTER })), ['request_merge@11']);
  assert.deepEqual(dueOf(facts([ready({ base: 'integration/s1' })], { charter: CHARTER })), ['request_merge@11']);
  const mainOnly = toCharter({ ...CHARTER, merge: { auto_request: true, bases: ['main'] } });
  const out = reconcile(facts([ready({ base: 'integration/s1' })], { charter: mainOnly }));
  assert.deepEqual(out.due.map((d) => d.action), ['wake_lead']);
  assert.match(out.due[0].reason, /integration\/s1/);
  const stale = ready({ head: H2, commits: [{ sha: H1, at: T('01:00') }, { sha: H2, at: T('10:00') }] });
  assert.deepEqual(dueOf(facts([stale], { charter: CHARTER })).sort(), ['recheck@11', 'wake_lead@11']);
});

test('暂缓转正式：章程是串行（或没有章程）时 lead 写了暂缓就不催；章程是并行时照常催', () => {
  const events = [ev('dispatch', T('00:00'), { session: 's11' }), ev('verdict_pass', T('02:10'), { note: '暂缓转正式：等 #12 先合，两个 PR 都改了基线文件' })];
  const held = child({ events, pr: pr() });
  assert.deepEqual(dueOf(facts([held])), []);
  assert.deepEqual(dueOf(facts([held], { charter: toCharter({ ...CHARTER, conflict: { same_file: 'serial' } }) })), []);
  assert.deepEqual(dueOf(facts([held], { charter: CHARTER })), ['wake_owner@11']);
});

test('广播笔记：敲还在开发或返工的兄弟会话各一次，发笔记的自己不敲，已转正式的不敲', () => {
  const d = (n) => ({ type: 'dispatch', ref: ref(n), at: T('11:00'), session: `s${n}` });
  const children = [
    child({ events: [d(11)] }),
    child({ ref: ref(12), events: [d(12)] }),
    child({ ref: ref(13), events: [d(13), { type: 'verdict_pass', ref: ref(13), at: T('11:30'), legacy: true }], pr: pr({ draft: false, ready_at: T('11:40') }) }),
  ];
  const note = { from: ref(11), kind: 'pitfall', broadcast: true, at: T('11:50'), id: 900 };
  const out = reconcile(facts(children, { notes: [note, { ...note, id: 901, broadcast: false }] }));
  assert.deepEqual(out.due.map((x) => [x.ref, x.action]), [[ref(12), 'wake_owner']]);
  assert.match(out.due[0].reason, /note\.mjs list/);
});

test('广播笔记（#320 SC1）：多行正文清洗内联、超长截断附完整提示、空正文与敏感 ID 安全兜底', () => {
  const d = (n) => ({ type: 'dispatch', ref: ref(n), at: T('11:00'), session: `s${n}` });
  const children = [
    child({ events: [d(11)] }),
    child({ ref: ref(12), events: [d(12)] }),
    child({ ref: ref(13), events: [d(13), { type: 'ready_for_verdict', ref: ref(13), at: T('11:10'), pr: 6, head: H1 }, { type: 'verdict_revise', ref: ref(13), at: T('11:15'), pr: 6, head: H1 }], pr: pr({ number: 6 }) }),
  ];
  const makeComment = (id, mark, bodyLines) => ({
    id,
    user: { login: 'PraiseZhu' },
    created_at: T('11:50'),
    body: `${bodyLines}\n\n<!-- approve-exec:note v1 ${JSON.stringify(mark)} -->`,
  });

  // 1) 多行正文：去首行标题和 HTML 注释，折叠多余空白，wake_owner 直接内联摘要且不要求先跑 note.mjs list
  const multiline = makeComment(
    910,
    { from: ref(11), kind: 'decision', broadcast: true, at: T('11:50') },
    `批准执行笔记：${ref(11)} 决定\n\n统一把 payload 升级到 v2\n  <!-- 内部注释不该出现 -->\n下游调用方需同步传   version 字段`,
  );
  const parsedMulti = selectNotes([multiline], 'PraiseZhu');
  assert.equal(parsedMulti.length, 1);
  assert.equal(parsedMulti[0].text, '统一把 payload 升级到 v2 下游调用方需同步传 version 字段');
  assert.equal(parsedMulti[0].truncated, false);
  const outMulti = reconcile(facts(children, { notes: parsedMulti }));
  assert.equal(outMulti.due.length, 2);
  for (const item of outMulti.due) {
    assert.equal(item.action, 'wake_owner');
    assert.equal(item.reason, `${ref(11)} 记了一条决定：统一把 payload 升级到 v2 下游调用方需同步传 version 字段`);
    assert.doesNotMatch(item.reason, /note\.mjs list/);
    assert.doesNotMatch(item.reason, /批准执行笔记|内部注释|<!--/);
  }

  // 2) 超长正文（>240 字）：按上限截断并标记，reason 带截断摘要和 note.mjs list 完整查看提示
  const longText = `开头标记${'字'.repeat(NOTE_SUMMARY_MAX + 20)}尾部标记`;
  const longComment = makeComment(
    911,
    { from: ref(11), kind: 'pitfall', broadcast: true, at: T('11:51') },
    `批准执行笔记：${ref(11)} 坑\n\n${longText}`,
  );
  const parsedLong = selectNotes([longComment], 'PraiseZhu');
  assert.equal(parsedLong[0].truncated, true);
  assert.ok([...parsedLong[0].text].length <= NOTE_SUMMARY_MAX);
  assert.ok(parsedLong[0].text.endsWith('…'));
  assert.doesNotMatch(parsedLong[0].text, /尾部标记/);
  const outLong = reconcile(facts(children, { notes: parsedLong }));
  assert.match(outLong.due[0].reason, new RegExp(`^${ref(11)} 记了一条坑：开头标记.*…（已截断，完整内容：node scripts/note\\.mjs list --root ${ref(10)}）$`));

  // 直接传入未经 selectNotes 的超长 note.text 同样截断并附提示
  const outRawLong = reconcile(facts(children, {
    notes: [{ from: ref(11), kind: 'decision', broadcast: true, at: T('11:52'), id: 912, text: 'x'.repeat(NOTE_SUMMARY_MAX + 15) }],
  }));
  assert.match(outRawLong.due[0].reason, /…（已截断，完整内容：node scripts\/note\.mjs list --root acme\/app#10）$/);

  // 3) 空正文安全兜底：仅有标题和标记时保留 note.mjs list 提示
  const emptyComment = makeComment(
    913,
    { from: ref(11), kind: 'pitfall', broadcast: true, at: T('11:53') },
    `批准执行笔记：${ref(11)} 坑\n\n   <!-- 仅注释 -->   `,
  );
  const parsedEmpty = selectNotes([emptyComment], 'PraiseZhu');
  assert.equal(parsedEmpty[0].text, '');
  assert.equal(parsedEmpty[0].truncated, false);
  const outEmpty = reconcile(facts(children, { notes: parsedEmpty }));
  assert.equal(outEmpty.due[0].reason, `${ref(11)} 记了一条坑，可能和你有关：node scripts/note.mjs list --root ${ref(10)}`);

  // 4) 敏感 ID 防护：64 位设备号、device::session 原始地址、UUID 均脱敏，保留 40 位 commit sha 与业务内容
  const dev64 = 'a'.repeat(64);
  const uuid = '11111111-2222-3333-4444-555555555555';
  const sensitiveComment = makeComment(
    914,
    { from: ref(11), kind: 'decision', broadcast: true, at: T('11:54') },
    `批准执行笔记：${ref(11)} 决定\n\n基线提交 ${H1}；旧地址 ${dev64}::secret-session 和设备 ${dev64} 与会话 ${uuid} 均不要复用`,
  );
  const parsedSensitive = selectNotes([sensitiveComment], 'PraiseZhu');
  assert.equal(containsSensitiveId(parsedSensitive[0].text), false);
  assert.doesNotMatch(parsedSensitive[0].text, /secret-session/);
  assert.match(parsedSensitive[0].text, new RegExp(H1));
  assert.match(parsedSensitive[0].text, /\[已脱敏\]/);
  const outSensitive = reconcile(facts(children, { notes: parsedSensitive }));
  assert.equal(containsSensitiveId(outSensitive.due[0].reason), false);
  assert.doesNotMatch(outSensitive.due[0].reason, /secret-session/);
  assert.match(outSensitive.due[0].reason, new RegExp(`基线提交 ${H1}`));
});

test('运行报告：各段用时、审查轮数、判通过后新增提交；没有数据的格子写「无记录」不写 0', () => {
  const c = child({
    events: [ev('dispatch', T('00:00'), { session: 's11' }), ev('verdict_pass', T('01:30')), ev('prereview', T('01:20'), { note: '2 轮，修了 3 条' })],
    pr: pr({ draft: false, merged: true, merged_at: T('09:00'), ready_at: T('02:00'), first_label_at: T('06:00'), reviews: [{ at: T('03:00') }, { at: T('05:00') }], commits: [{ sha: H1, at: T('01:00') }, { sha: H2, at: T('04:00') }] }),
  });
  const { rows, markdown } = toReport(facts([c, child({ ref: ref(12) })]));
  assert.deepEqual({ dev: rows[0].dev_h, ready: rows[0].to_ready_h, review: rows[0].review_h, merge: rows[0].merge_h }, { dev: 1.5, ready: 0.5, review: 4, merge: 3 });
  assert.equal(rows[0].review_rounds, 2);
  assert.equal(rows[0].commits_after_pass, 1);
  assert.equal(rows[0].prereview_rounds, 2);
  const emptyRow = markdown.split('\n').find((l) => l.startsWith(`| ${ref(12)} `));
  assert.equal((emptyRow.match(/无记录/g) ?? []).length, 9);
  assert.match(markdown, /从第一次派发到最后一次合入：9 小时/);
});

// 现读模式：只读 GitHub

function liveFixture() {
  const issue = (n, extra = {}) => ({ number: n, title: `t${n}`, body: 'b', state: 'open', state_reason: null, created_at: T('00:00'), closed_at: null, repository_url: `https://api.github.com/repos/${R}`, ...extra });
  const mark = (payload) => `x\n\n<!-- approve-exec:event v1 ${JSON.stringify(payload)} -->`;
  return {
    [`api repos/${R}/issues/10`]: issue(10, { title: '[总] x' }),
    [`api repos/${R}/issues/10/sub_issues?per_page=100`]: [issue(11)],
    'api user': { login: 'lead-account' },
    [`api repos/${R}/issues/10/comments?per_page=100&page=1`]: [],
    [`api repos/${R}/issues/11/comments?per_page=100&page=1`]: [
      { id: 1, user: { login: 'lead-account' }, created_at: T('00:10'), body: mark({ type: 'dispatch', ref: ref(11), session: 's11', at: T('00:10'), id: 'd' }) },
      { id: 2, user: { login: 'lead-account' }, created_at: T('01:00'), body: mark({ type: 'verdict_pass', ref: ref(11), pr: 5, head: H1, at: T('01:00'), id: 'v' }) },
    ],
    [`api repos/${R}/issues/11/timeline?per_page=100&page=1`]: [{ event: 'cross-referenced', created_at: T('00:20'), source: { issue: { number: 5, pull_request: {}, repository_url: `https://api.github.com/repos/${R}` } } }],
    [`api repos/${R}/pulls/5`]: { number: 5, title: 'pr', state: 'open', draft: true, body: `任务 issue：${ref(11)}`, base: { ref: 'main' }, head: { sha: H1 }, created_at: T('00:20'), closed_at: null, merged_at: null },
    [`api repos/${R}/issues/5/timeline?per_page=100&page=1`]: [],
    [`api repos/${R}/pulls/5/commits?per_page=100&page=1`]: [{ sha: H1, parents: [{}], commit: { committer: { date: T('00:30') }, message: 'feat: x' } }],
    [`api repos/${R}/pulls/5/reviews?per_page=100&page=1`]: [],
    [`api repos/${R}/commits/${H1}/check-runs?per_page=100`]: { check_runs: [{ status: 'completed' }] },
  };
}

test('现读：对账器只发读请求，一次写请求都没有；判出阶段和到期动作', () => {
  const fixture = liveFixture();
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(' '));
    const key = args.join(' ');
    if (!Object.hasOwn(fixture, key)) throw new Error(`gh 夹具缺少: ${key}`);
    return fixture[key];
  };
  gh.__login = 'lead-account';
  gh.owner = 'lead-account';
  const f = readFacts({ gh, rootRef: ref(10), now: T('02:00') });
  const out = reconcile(f);
  assert.equal(out.children[0].stage, 'accepted_draft');
  assert.deepEqual(out.due.map((d) => d.action), ['wake_owner']);
  assert.ok(calls.length > 5);
  assert.deepEqual(calls.filter((c) => /-X (POST|PATCH|PUT|DELETE)/.test(c)), []);
  // 轻量现读不逐个读提交的改动文件
  assert.equal(calls.some((c) => c === `api repos/${R}/commits/${H1}`), false);
  // 回放路径和现读路径是同一份数据结构
  assert.equal(toFacts(capture({ gh, rootRef: ref(10), light: true, now: T('02:00') }), T('02:00')).children[0].pr.number, 5);
});

const commentsKey = (repo, number) => `api repos/${repo}/issues/${number}/comments?per_page=100&page=1`;
const timelineKey = (repo, number) => `api repos/${repo}/issues/${number}/timeline?per_page=100&page=1`;
const listedIssue = (repo, number, extra = {}) => ({
  number, repository_url: `https://api.github.com/repos/${repo}`, state: 'open', body: '', ...extra,
});
const charterComment = { id: 1, user: { login: 'lead-account' }, created_at: T('00:01'), body: `<!-- approve-exec:charter v1 ${JSON.stringify(CHARTER)} -->` };
const searchKey = `api search/issues?q=${encodeURIComponent('is:issue is:open author:lead-account label:总issue')}&per_page=100`;
const standaloneSearchKey = `api search/issues?q=${encodeURIComponent('is:issue is:open author:lead-account -label:总issue -label:子issue "批准执行章程" in:comments')}&per_page=100`;
const closedSearchKey = `api search/issues?q=${encodeURIComponent('is:issue is:closed author:lead-account "批准执行章程" in:comments closed:>=2026-11-07')}&per_page=100`;

function searchFixture() {
  return {
    ...liveFixture(),
    'api rate_limit': { resources: { core: { remaining: 500, reset: Date.parse(T('04:00')) / 1000 }, graphql: { remaining: 0 } } },
    [searchKey]: { items: [listedIssue(R, 10)] },
    [standaloneSearchKey]: { items: [] },
    [closedSearchKey]: { items: [] },
    [commentsKey(R, 10)]: [charterComment],
  };
}

function runSearch(fixture, now = T('02:00')) {
  const filename = join(mkdtempSync(join(tmpdir(), 'reconcile-')), 'fixture.json');
  writeFileSync(filename, JSON.stringify(fixture));
  return spawnSync(process.execPath, [CLI, '--roots-from-search', '--now', now, '--gh-fixture', filename], { encoding: 'utf8' });
}

test('#88 SC3：搜索结果带搁置标签时整根跳过，去掉标签后恢复到期动作', () => {
  const active = searchFixture();
  const parked = {
    ...active,
    [searchKey]: { items: [listedIssue(R, 10, { labels: [{ name: '总issue' }, { name: '批准执行:搁置' }] })] },
  };
  delete parked[`api repos/${R}/issues/10/sub_issues?per_page=100`];
  const skipped = runSearch(parked);
  assert.equal(skipped.status, 0, skipped.stderr);
  const skippedRound = JSON.parse(skipped.stdout);
  assert.equal(skippedRound.parked, 1);
  assert.deepEqual(skippedRound.runs, []);
  assert.deepEqual(skippedRound.skipped, []);

  const resumed = runSearch(active);
  assert.equal(resumed.status, 0, resumed.stderr);
  const resumedRound = JSON.parse(resumed.stdout);
  assert.equal(resumedRound.parked, 0);
  assert.deepEqual(resumedRound.runs.flatMap((run) => run.due.map((action) => action.action)), ['wake_owner']);
});

test('SC1：仓读取失败和总 issue 读失败各自跳过，其余照常输出', () => {
  const fixture = searchFixture();
  const denied = 'acme/aborted';
  fixture[searchKey].items.push(listedIssue(denied, 20), listedIssue(R, 9));
  fixture[commentsKey(denied, 20)] = [charterComment];
  fixture[commentsKey(R, 9)] = [charterComment];
  fixture[`api repos/${denied}/issues/20/sub_issues?per_page=100`] = [listedIssue(denied, 21)];
  fixture[commentsKey(denied, 21)] = [];
  fixture[timelineKey(denied, 21)] = [
    { event: 'cross-referenced', source: { issue: listedIssue(denied, 5, { pull_request: {}, body: `任务 issue：${denied}#21` }) } },
  ];
  const run = runSearch(fixture);
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.runs.map((item) => item.root), [ref(10)]);
  assert.deepEqual(out.runs[0].due.map((item) => item.action), ['wake_owner']);
  assert.deepEqual(out.skipped.map((item) => item.root).sort(), [ref(9), `${denied}#20`].sort());
  const reasons = Object.fromEntries(out.skipped.map((item) => [item.root, item.reason]));
  assert.match(reasons[`${denied}#20`], /gh 夹具缺少: api repos\/acme\/aborted\/pulls\?state=open/);
  assert.match(reasons[ref(9)], /gh 夹具缺少: api repos\/acme\/app\/issues\/9\/sub_issues/);
});

test('SC3：core 低于阈值时只读一次 rate_limit，哪怕 GraphQL 额度充足', () => {
  const fixture = {
    'api rate_limit': { resources: { core: { remaining: 499, reset: Date.parse(T('04:00')) / 1000 }, graphql: { remaining: 5000 } } },
  };
  const run = runSearch(fixture);
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.calls, { total: 1, by_repo: {}, other: 1 });
  assert.deepEqual(out.runs, []);
  assert.deepEqual(out.rate_limit, { remaining: 499, threshold: 500, reset_at: '2026-11-14T04:00:00.000Z' });
});

test('SC3：HTTP 响应头显示共享 core 已到预留线时停止后续读取', { skip: process.platform === 'win32' }, () => {
  const temp = mkdtempSync(join(tmpdir(), 'reconcile-core-'));
  const script = `#!/bin/sh
set -eu
test "$1" = api
test "$3" = --include
case "$2" in
  rate_limit) remaining=500; resource=core; body='{"resources":{"core":{"remaining":500,"reset":1796304032}}}' ;;
  search/issues*user%3APraiseZhu*) test "$GH_TOKEN" = fixture-token; remaining=27; resource=search; body='{"items":[{"repository_url":"https://api.github.com/repos/PraiseZhu/app","number":10}]}' ;;
  search/issues*org%3Axindong*) test "$GH_TOKEN" = fixture-token; remaining=27; resource=search; body='{"items":[]}' ;;
  repos/PraiseZhu/app/issues/10/comments*) remaining=200; resource=core; body='${JSON.stringify([charterComment])}' ;;
  *) exit 23 ;;
esac
printf 'HTTP/2.0 200 OK\\r\\nx-ratelimit-resource: %s\\r\\nX-Ratelimit-Remaining: %s\\r\\n\\r\\n%s\\n' "$resource" "$remaining" "$body"
`;
  writeFileSync(join(temp, 'gh'), script, { mode: 0o700 });
  writeFileSync(join(temp, 'agent-secret'), '#!/bin/sh\ncat >/dev/null\nprintf \'%s\\n\' \'{"token":"fixture-token","expiresAt":4102444800000}\'\n', { mode: 0o700 });
  const sc3LvPath = join(temp, 'local-values.json');
  writeFileSync(sc3LvPath, JSON.stringify({ secret_names: { github_app_prefix_praisebuild: 'TEST_BUILD' } }));
  const run = spawnSync(process.execPath, [CLI, '--roots-from-search', '--now', T('02:00')], {
    encoding: 'utf8', env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: sc3LvPath, APPROVE_EXEC_OWNER: 'lead-account', APPROVE_EXEC_STATE_DIR: join(temp, 'state'), TEST_BUILD_APP_ID: '', TEST_BUILD_APP_KEY: '', PATH: `${temp}:${process.env.PATH}` },
  });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.runs, []);
  assert.deepEqual(out.calls, { total: 9, by_repo: { 'PraiseZhu/app': 1 }, other: 8 });
  assert.deepEqual(out.skipped.map((item) => item.root), ['PraiseZhu/app#10']);
  assert.match(out.skipped[0].reason, /200 次/);
});

test('#84 SC4：两个安装分别搜索，额度不足只跳过该安装', { skip: process.platform === 'win32' }, () => {
  const temp = mkdtempSync(join(tmpdir(), 'reconcile-installations-'));
  const owners = ['PraiseZhu', 'xindong'];
  const repos = ['PraiseZhu/app', 'xindong/mivo-canvas-plugin'];
  const scopes = ['user:PraiseZhu', 'org:xindong'];
  const permissionsKey = JSON.stringify(Object.fromEntries(Object.entries(DEFAULT_PERMISSIONS).sort()));
  const fixtures = Object.fromEntries(owners.map((owner, index) => {
    const repo = repos[index];
    const cache = `token-${owner.toLowerCase()}-${Buffer.from(permissionsKey).toString('base64url')}.json`;
    writeFileSync(join(temp, cache), JSON.stringify({ owner, permissionsKey, token: owner, expiresAt: Date.now() + 3_600_000 }), { mode: 0o600 });
    const query = encodeURIComponent(`is:issue is:open author:lead-account label:总issue ${scopes[index]}`);
    const standaloneQuery = encodeURIComponent(`is:issue is:open author:lead-account -label:总issue -label:子issue "批准执行章程" in:comments ${scopes[index]}`);
    const closedQuery = encodeURIComponent(`is:issue is:closed author:lead-account "批准执行章程" in:comments closed:>=2026-11-07 ${scopes[index]}`);
    return [owner, {
      [`search/issues?q=${query}&per_page=100`]: { items: [listedIssue(repo, 10)] },
      [`search/issues?q=${standaloneQuery}&per_page=100`]: { items: [] },
      [`search/issues?q=${closedQuery}&per_page=100`]: { items: [] },
      [commentsKey(repo, 10).slice(4)]: [charterComment],
      [`repos/${repo}/issues/10/sub_issues?per_page=100`]: [listedIssue(repo, 11)],
      [commentsKey(repo, 11).slice(4)]: [],
      [timelineKey(repo, 11).slice(4)]: [],
    }];
  }));
  writeFileSync(join(temp, 'gh'), '#!/bin/sh\nexec node "$FAKE_GH" "$@"\n', { mode: 0o700 });
  const fakeGh = join(temp, 'fake-gh.mjs');
  writeFileSync(fakeGh, [
    `const fixtures = ${JSON.stringify(fixtures)};`,
    'const owner = process.env.GH_TOKEN;',
    'const [, , command, endpoint, flag] = process.argv;',
    'if (command !== "api" || flag !== "--include" || !fixtures[owner]) process.exit(20);',
    'if (process.env.FAIL_OWNER === owner || process.env.FAIL_OWNER === "both") {',
    '  if (endpoint.startsWith(process.env.FAIL_ENDPOINT)) { console.error("fixture unavailable"); process.exit(22); }',
    '}',
    'const remaining = owner === process.env.LOW_OWNER ? 199 : 500;',
    'const body = endpoint === "rate_limit" ? { resources: { core: { remaining, reset: 1796304032 } } } : fixtures[owner][endpoint];',
    'if (body === undefined) process.exit(21);',
    'process.stdout.write("HTTP/2 200 OK\\r\\nx-ratelimit-resource: core\\r\\nx-ratelimit-remaining: " + remaining + "\\r\\n\\r\\n" + JSON.stringify(body));',
  ].join('\n'));
  for (const lowOwner of ['', ...owners]) {
    const run = spawnSync(process.execPath, [CLI, '--roots-from-search', '--owner', 'lead-account', '--now', T('02:00')], {
      encoding: 'utf8',
      env: { ...process.env, APPROVE_EXEC_STATE_DIR: temp, FAKE_GH: fakeGh, LOW_OWNER: lowOwner, PATH: `${temp}:${process.env.PATH}` },
    });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.deepEqual(result.runs.map((item) => item.root), repos.filter((_, index) => owners[index] !== lowOwner).map((repo) => `${repo}#10`));
    assert.deepEqual(result.skipped.map((item) => item.owner), lowOwner ? [lowOwner] : []);
    assert.equal(result.calls.other, lowOwner ? 5 : 8);
  }
  for (const endpoint of ['rate_limit', 'search/issues']) {
    for (const failedOwner of [...owners, 'both']) {
      const run = spawnSync(process.execPath, [CLI, '--roots-from-search', '--owner', 'lead-account', '--now', T('02:00')], {
        encoding: 'utf8',
        env: { ...process.env, APPROVE_EXEC_STATE_DIR: temp, FAKE_GH: fakeGh, FAIL_OWNER: failedOwner, FAIL_ENDPOINT: endpoint, PATH: `${temp}:${process.env.PATH}` },
      });
      if (failedOwner === 'both') {
        assert.equal(run.status, 2, run.stderr);
        assert.match(run.stderr, /PraiseZhu.*xindong/);
        continue;
      }
      assert.equal(run.status, 0, run.stderr);
      const result = JSON.parse(run.stdout);
      assert.deepEqual(result.runs.map((item) => item.root), repos.filter((_, index) => owners[index] !== failedOwner).map((repo) => `${repo}#10`));
      assert.equal(result.skipped.length, 1);
      assert.equal(result.skipped[0].owner, failedOwner);
      assert.match(result.skipped[0].reason, /fixture unavailable/);
    }
  }
});

test('SC4：同一仓的开放 PR 共用列表，已关闭 PR 不补历史，结果和逐 PR 读取一致', () => {
  const fixture = searchFixture();
  const root = listedIssue(R, 20);
  const first = listedIssue(R, 11);
  const second = listedIssue(R, 21);
  const closedAt = T('01:20');
  const closed = listedIssue(R, 12, { state: 'closed', closed_at: closedAt });
  const reference = (pr) => ({ event: 'cross-referenced', source: { issue: pr } });
  const openPr = fixture[`api repos/${R}/pulls/5`];
  const otherPr = { ...openPr, number: 7, body: `任务 issue：${ref(21)}`, draft: false };
  const closedPr = { ...openPr, number: 6, body: `任务 issue：${ref(12)}`, state: 'closed', closed_at: closedAt, merged_at: closedAt };
  fixture[searchKey].items.push(root, listedIssue(R, 99));
  fixture[commentsKey(R, 99)] = [];
  fixture[`api repos/${R}/issues/20`] = root;
  fixture[`api repos/${R}/issues/10/sub_issues?per_page=100`] = [first, closed];
  fixture[`api repos/${R}/issues/20/sub_issues?per_page=100`] = [second];
  fixture[commentsKey(R, 20)] = [charterComment];
  fixture[commentsKey(R, 21)] = [];
  fixture[commentsKey(R, 12)] = [];
  fixture[timelineKey(R, 11)] = [reference(listedIssue(R, 5, { pull_request: {}, body: openPr.body }))];
  fixture[timelineKey(R, 21)] = [reference(listedIssue(R, 7, { pull_request: {}, body: otherPr.body }))];
  fixture[timelineKey(R, 12)] = [reference(listedIssue(R, 6, { ...closedPr, pull_request: { merged_at: closedAt } }))];
  fixture[`api repos/${R}/pulls?state=open&per_page=100&page=1`] = [openPr, otherPr];
  for (const pr of [closedPr, otherPr]) {
    fixture[`api repos/${R}/pulls/${pr.number}`] = pr;
    fixture[timelineKey(R, pr.number)] = [];
    fixture[`api repos/${R}/pulls/${pr.number}/commits?per_page=100&page=1`] = [];
    fixture[`api repos/${R}/pulls/${pr.number}/reviews?per_page=100&page=1`] = [];
  }
  let baselineCalls = 5;
  const gh = (args) => {
    baselineCalls++;
    assert.ok(Object.hasOwn(fixture, args.join(' ')), args.join(' '));
    return fixture[args.join(' ')];
  };
  gh.__login = 'lead-account';
  gh.owner = 'lead-account';
  const baseline = [10, 20].map((number) => {
    const facts = readFacts({ gh, rootRef: ref(number), now: T('02:00') });
    return {
      ...reconcile(facts),
      mode: facts.charter.mode ?? 'lead',
      lead_session: facts.charter.lead_session,
      acceptor_session: facts.charter.acceptor_session ?? null,
    };
  });
  const run = runSearch(fixture);
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.skipped, []);
  assert.deepEqual(out.runs, baseline);
  // 列表不含冲突状态，两个开放 PR 各补一次详情，关闭的 PR 仍不查。
  assert.deepEqual([baselineCalls, out.calls.total], [31, 25]);
});

test('发过「卡住」之后又有新提交、再停滞：照常探活（单审 P2）', () => {
  const c = child({ events: [ev('dispatch', T('00:00'), { session: 's11' }), ev('blocked', T('01:00'))], pr: pr({ commits: [{ sha: H1, at: T('02:00') }] }) });
  assert.deepEqual(dueOf(facts([c], { at: T('10:00') })), ['wake_owner@11']);
});

test('唯一的 PR 关掉没合、标签还留着：不当成审查放行，不产生合并类动作（单审 P2）', () => {
  const data = {
    login: 'u', root: { ref: ref(10), comments: [] },
    children: [{ ref: ref(11), closed_at: null, comments: [
      { id: 1, user: 'u', created_at: T('00:00'), body: `批准执行派发：2026-11-14 ${ref(11)} → 会话 s11（t）` },
      { id: 2, user: 'u', created_at: T('01:00'), body: `批准执行通过 ${ref(11)} PR #5（head ${H1}）` },
    ] }],
    prs: [{ number: 5, task_ref: ref(11), base: 'main', draft: false, created_at: T('00:10'), closed_at: T('03:00'), merged_at: null,
      events: [{ event: 'ready_for_review', at: T('01:10') }, { event: 'labeled', at: T('02:00'), label: 'review:merge-ready' }], commits: [{ sha: H1, at: T('00:30') }], reviews: [] }],
  };
  const out = reconcile(toFacts(data, T('12:00'), { charter: CHARTER }));
  assert.equal(out.children[0].pr, null);
  assert.notEqual(out.children[0].stage, 'merge_ready');
  assert.equal(out.due.some((d) => d.action === 'request_merge'), false);
});

test('#112 运行报告使用最新一次派发的实际类型模型，旧事件未记录不倒推', () => {
  const events = [ev('dispatch', T('00:00'), { session: 'failed', route: { agent: 'claude-code', kind: '混合', model: 'old-model', route_index: 0 } }), ev('withdraw', T('00:01')), ev('dispatch', T('00:02'), { session: 'fallback', route: { agent: 'codex', kind: '逻辑', model: 'gpt-6.1-sol', route_index: 1 } })];
  const { rows, markdown } = toReport(facts([child({ events }), child({ ref: ref(12), events: [ev('dispatch', T('00:00'))] })]));
  assert.equal(rows[0].kind, '逻辑'); assert.equal(rows[0].model, 'gpt-6.1-sol');
  assert.equal(rows[1].model, '未记录'); assert.equal(rows[1].kind, '未记录');
  assert.match(markdown, /类型 \| 模型/); assert.match(markdown, /逻辑 \| gpt-6.1-sol/);
  const latestOld = toReport(facts([child({ events: [...events, ev('dispatch', T('00:03'))] })]));
  assert.equal(latestOld.rows[0].model, '未记录');
});

test('现读：当前 head 的 CI 和两类依赖共同决定是否叫醒 lead 交合并请求', () => {
  const repo = 'PraiseZhu/app';
  const item = `${repo}#11`;
  const fixture = JSON.parse(JSON.stringify(liveFixture()).replaceAll(R, repo));
  fixture[commentsKey(repo, 10)] = [charterComment];
  fixture[`api repos/${repo}/issues/11`] = { body: '## 依赖\n\n等 #12 合入 main' };
  const live = fixture[`api repos/${repo}/pulls/5`];
  live.draft = false;
  live.body = `任务 issue：${item}\n合并顺序：等 #8 合入后`;
  const upstream = { merged_at: null };
  fixture[`api repos/${repo.toLowerCase()}/pulls/8`] = { merged_at: null };
  fixture[timelineKey(repo, 12)] = [{ event: 'cross-referenced', source: { issue: {
    repository_url: `https://api.github.com/repos/${repo}`, body: `任务 issue：${repo}#12`, pull_request: upstream,
  } } }];
  const check = { status: 'completed', conclusion: 'success' };
  fixture[`api repos/${repo}/commits/${H1}/check-runs?per_page=100`] = { total_count: 1, check_runs: [check] };
  const status = { total_count: 0, state: 'pending' };
  fixture[`api repos/${repo}/commits/${H1}/status`] = status;
  const gh = (args) => {
    assert.ok(Object.hasOwn(fixture, args.join(' ')), args.join(' '));
    return fixture[args.join(' ')];
  };
  gh.__login = 'lead-account';
  const due = () => reconcile(readFacts({ gh, rootRef: `${repo}#10`, now: T('02:00') })).due;
  assert.deepEqual(due(), []);
  upstream.merged_at = T('01:15');
  assert.deepEqual(due(), [], '只合入硬依赖，PR 依赖仍阻塞');
  fixture[`api repos/${repo.toLowerCase()}/pulls/8`].merged_at = T('01:30');
  check.conclusion = 'failure';
  assert.deepEqual(due(), [], 'CI 失败');
  check.conclusion = 'success';
  status.total_count = 1;
  assert.deepEqual(due(), [], '旧式 commit status 仍在等待');
  status.state = 'success';
  assert.deepEqual(due().map((d) => d.action), ['request_merge']);

  const localReview = { name: 'local-review', app: { id: 5356740 }, head_sha: H1, external_id: 'tier=full', status: 'queued', conclusion: null };
  const runs = fixture[`api repos/${repo}/commits/${H1}/check-runs?per_page=100`];
  const setRuns = (...entries) => Object.assign(runs, { total_count: entries.length, check_runs: entries });
  status.total_count = 0;
  setRuns(check, localReview);
  assert.deepEqual(due().map((d) => d.action), ['request_merge'], 'CI 绿，lead 接手待写回的 full 审查');
  setRuns(check, { ...localReview, external_id: 'tier=single' });
  assert.deepEqual(due().map((d) => d.action), ['request_merge'], 'single 审查同样由 lead 接手');
  for (const [waitingCheck, reason] of [
    [{ ...localReview, app: { id: 123 } }, '其他 App 的同名检查'],
    [{ ...localReview, head_sha: H2 }, '另一 head 的同名检查'],
    [{ ...localReview, external_id: 'tier=none' }, '免审档仍排队'],
    [{ ...localReview, external_id: 'tier=none', status: 'completed', conclusion: 'neutral' }, '免审档没有成功'],
    [{ ...localReview, external_id: 'tier=single', status: 'completed', conclusion: 'neutral' }, '单审档没有成功'],
    [{ ...localReview, status: 'completed', conclusion: 'skipped' }, '全量审查被跳过'],
    [{ ...localReview, external_id: 'tier=unknown', status: 'completed', conclusion: 'success' }, '未知档位即使成功也不放行'],
    [{ ...localReview, external_id: 'tier=unknown', status: 'completed', conclusion: 'neutral' }, '未知档位未成功'],
    [{ ...localReview, status: 'completed', conclusion: 'failure' }, '本地审查已失败'],
  ]) {
    setRuns(check, waitingCheck);
    assert.deepEqual(due(), [], reason);
  }
  for (const tier of ['none', 'single', 'full']) {
    setRuns(check, { ...localReview, external_id: 'tier=' + tier, status: 'completed', conclusion: 'success' });
    assert.deepEqual(due().map((d) => d.action), ['request_merge'], tier + ' 档审核成功');
  }
  setRuns({ ...check, status: 'in_progress', conclusion: null }, localReview);
  assert.deepEqual(due(), [], '还有 CI 在跑');
  setRuns(localReview);
  assert.deepEqual(due(), [], '没有可核实的 CI');
  status.total_count = 1;
  assert.deepEqual(due().map((d) => d.action), ['request_merge'], '只用 commit status 报告 CI 的仓库');

  live.head.sha = H2;
  fixture[`api repos/${repo}/commits/${H2}/check-runs?per_page=100`] = { total_count: 0, check_runs: [] };
  fixture[`api repos/${repo}/commits/${H2}/status`] = { total_count: 0, state: 'pending' };
  assert.deepEqual(due().map((d) => d.action), ['wake_lead']);
  assert.match(due()[0].reason, /重新判/);
});

test('对账：head 更新的复核提醒按 head 去重，与章程阻断提醒互不影响', () => {
  const c = child({ ref: 'PraiseZhu/app#11', events: [ev('verdict_pass', T('01:00'))],
    pr: pr({ draft: false, ready_at: T('01:05'), checks_green: true }) });
  const charter = toCharter({ ...CHARTER, merge: { auto_request: false, bases: ['main'] } });
  const reminder = () => {
    const [action] = reconcile(facts([c], { charter })).due;
    assert.equal(action.action, 'wake_lead');
    return action;
  };
  const noAuth = reminder();
  assert.match(noAuth.reason, /章程没有授权/);
  c.pr.head = H2;
  c.pr.checks_green = false;
  const first = reminder();
  assert.match(first.reason, /重新判/);
  assert.notEqual(first.key, noAuth.key);
  assert.equal(reminder().key, first.key, '同一 head 的复核只提醒一次');
  c.pr.head = '3'.repeat(40);
  assert.notEqual(reminder().key, first.key, '再推新提交后可以重新提醒');
});

test('对账：自合子 PR 的 CI 全绿后才提醒章程缺项', () => {
  const disabled = toCharter({ ...CHARTER, merge: { auto_request: false, bases: ['main'] } });
  const cases = [
    [null, 'main', /没有运行章程/],
    [disabled, 'main', /章程没有授权/],
    [CHARTER, 'release/s1', /merge\.bases 不含目标分支/],
  ];
  for (const [charter, base, reason] of cases) {
    const c = child({ ref: 'PraiseZhu/app#11', events: [ev('verdict_pass', T('01:00'))],
      pr: pr({ base, draft: false, ready_at: T('01:05') }) });
    const due = () => reconcile(facts([c], { charter })).due;
    assert.deepEqual(due(), [], 'CI 状态未知');
    c.pr.checks_green = false;
    assert.deepEqual(due(), [], 'CI 未全绿');
    c.pr.checks_green = true;
    const [action] = due();
    assert.equal(action.action, 'wake_lead');
    assert.match(action.reason, reason);
  }
});

test('对账：Mivo 和 xindong 非 Mivo 的依赖没合入时不叫醒 lead', () => {
  for (const [repo, expected] of [['xindong/mivo-canvas-plugin', 'request_merge@11'], ['xindong/other', 'request_merge@11']]) {
    const c = child({ ref: `${repo}#11`, events: [ev('verdict_pass', T('01:00'))],
      pr: pr({ draft: false, label_at: T('11:00'), checks_green: true, merge_blockers: ['PR #8'] }) });
    assert.deepEqual(dueOf(facts([c], { charter: CHARTER })), []);
    c.pr.merge_blockers = [];
    assert.deepEqual(dueOf(facts([c], { charter: CHARTER })), [expected]);
  }
});

test('#118 Mivo PR 已交合并请求或带 review:merge-ready 自动进队列超 30 分钟仍未合入，叫醒 lead 并按起始时间去重', () => {
  assert.equal(DEADLINES.merge_queued.minutes, 30);
  const M = 'xindong/mivo-canvas-plugin';
  const mRef = `${M}#3145`;
  const pass = ev('verdict_pass', T('08:16'), { ref: mRef, pr: 3147, head: H1 });

  // 1) 仅带 review:merge-ready + auto_queued（类似 PR #3146 自动接单）：30 分钟内不敲，超 30 分钟叫醒 lead
  const autoPr = (over = {}) => child({
    ref: mRef,
    events: [ev('dispatch', T('07:46'), { ref: mRef, session: 's1' }), pass],
    pr: pr({ number: 3147, draft: false, ready_at: T('08:16'), label_at: T('08:27'), auto_queued: true, ...over }),
  });
  assert.deepEqual(reconcile(facts([autoPr()], { at: T('08:57'), charter: CHARTER })).due, [], '恰好 30 分钟不敲');
  const autoDue = reconcile(facts([autoPr()], { at: T('08:58'), charter: CHARTER })).due;
  assert.equal(autoDue.length, 1);
  assert.equal(autoDue[0].action, 'wake_lead');
  assert.equal(autoDue[0].target, 'lead');
  assert.equal(autoDue[0].key, `${mRef}|wake_lead|merge_queued:${T('08:27')}`);
  assert.match(autoDue[0].reason, /进入合并伙伴队列 31 分钟仍未合入.*查合并伙伴队列与车道状态/);
  // 后续轮次 key 保持不变，供 reconcile-tick.py「已敲过门」缓存去重，不每轮重复敲
  const autoLater = reconcile(facts([autoPr()], { at: T('09:20'), charter: CHARTER })).due;
  assert.equal(autoLater[0].key, autoDue[0].key);
  // 无章程时自动接单超时同样叫醒 lead
  assert.equal(reconcile(facts([autoPr()], { at: T('08:58'), charter: null })).due[0].key, autoDue[0].key);

  // 2) 已交合并请求（merge_requested）且同时自动接单（类似 PR #3147：08:27 进队、08:42 交请求）：从较早时间起算
  const both = autoPr();
  both.events.push(ev('merge_requested', T('08:42'), { ref: mRef, pr: 3147, head: H1 }));
  const bothDue = reconcile(facts([both], { at: T('08:58'), charter: CHARTER })).due;
  assert.equal(bothDue.length, 1);
  assert.equal(bothDue[0].action, 'wake_lead');
  assert.equal(bothDue[0].key, `${mRef}|wake_lead|merge_queued:${T('08:27')}`);
  assert.match(bothDue[0].reason, /已交合并请求并进入合并伙伴队列 31 分钟仍未合入/);

  // 3) 仅已交合并请求（无 auto_queued）：未满 30 分钟不敲、也不重发 request_merge；超 30 分钟叫醒 lead
  const reqOnly = child({
    ref: mRef,
    events: [pass, ev('merge_requested', T('08:42'), { ref: mRef, pr: 3147, head: H1 })],
    pr: pr({ number: 3147, draft: false, ready_at: T('08:16'), label_at: T('08:27') }),
  });
  assert.deepEqual(reconcile(facts([reqOnly], { at: T('09:12'), charter: CHARTER })).due, [], '交合并请求恰好 30 分钟不敲');
  const reqDue = reconcile(facts([reqOnly], { at: T('09:13'), charter: CHARTER })).due;
  assert.equal(reqDue.length, 1);
  assert.equal(reqDue[0].action, 'wake_lead');
  assert.equal(reqDue[0].key, `${mRef}|wake_lead|merge_queued:${T('08:42')}`);
  assert.match(reqDue[0].reason, /已交合并请求 31 分钟仍未合入/);

  // 4) 已交合并请求后标签被摘（如冲突态回到 in_review，head 未变且仍 OPEN）：超 30 分钟仍叫醒 lead
  const unlabeled = child({
    ref: mRef,
    events: [pass, ev('merge_requested', T('08:42'), { ref: mRef, pr: 3147, head: H1 })],
    pr: pr({ number: 3147, draft: false, ready_at: T('08:16'), label_at: null }),
  });
  assert.equal(reconcile(facts([unlabeled], { at: T('09:13'), charter: CHARTER })).due[0].key, `${mRef}|wake_lead|merge_queued:${T('08:42')}`);

  // 5) 边界不误报：有依赖、已合入、已关闭、head 变更、非 Mivo 仓
  assert.deepEqual(reconcile(facts([autoPr({ merge_blockers: ['PR #3100'] })], { at: T('09:30'), charter: CHARTER })).due, []);
  assert.deepEqual(reconcile(facts([autoPr({ merged: true, merged_at: T('08:50') })], { at: T('09:30'), charter: CHARTER })).due, []);
  assert.deepEqual(reconcile(facts([autoPr({ closed_unmerged: true })], { at: T('09:30'), charter: CHARTER })).due, []);
  assert.deepEqual(reconcile(facts([{ ...autoPr(), closed: true, closed_at: T('08:50') }], { at: T('09:30'), charter: CHARTER })).due.filter((d) => d.ref === mRef), []);
  const movedHead = child({
    ref: mRef,
    events: [pass, ev('merge_requested', T('08:42'), { ref: mRef, pr: 3147, head: H1 })],
    pr: pr({ number: 3147, draft: false, ready_at: T('08:16'), label_at: null, head: H2 }),
  });
  assert.deepEqual(reconcile(facts([movedHead], { at: T('09:30'), charter: CHARTER })).due, [], 'head 变更且在 in_review：不误报 merge_queued，也不在审查中反复 recheck');
  const movedHeadReady = { ...movedHead, pr: { ...movedHead.pr, label_at: T('09:25') } };
  assert.deepEqual(reconcile(facts([movedHeadReady], { at: T('09:30'), charter: CHARTER })).due.map((d) => d.action), ['recheck'], 'head 变更进入 merge_ready 后只触发 recheck，不误报 merge_queued');
  const nonMivo = child({
    ref: 'PraiseZhu/app#11',
    events: [ev('verdict_pass', T('08:16'), { ref: 'PraiseZhu/app#11', pr: 5, head: H1 }), ev('merge_requested', T('08:42'), { ref: 'PraiseZhu/app#11', pr: 5, head: H1 })],
    pr: pr({ draft: false, ready_at: T('08:16'), checks_green: true }),
  });
  assert.deepEqual(reconcile(facts([nonMivo], { at: T('09:30'), charter: CHARTER })).due.map((d) => d.action), ['request_merge']);
});

test('#118 现读路径：Mivo PR 带 review:merge-ready 与合法「合并顺序」自动识别为 auto_queued 并超 30 分钟叫醒 lead', async (t) => {
  const M = 'xindong/mivo-canvas-plugin';
  assert.equal(hasValidMergeOrder('任务 issue：x#1\n合并顺序：无\n', M, 5), true);
  assert.equal(hasValidMergeOrder('合并顺序：#4\n', M, 5), true);
  assert.equal(hasValidMergeOrder('合并顺序：#5\n', M, 5), false, '依赖自己无效');
  assert.equal(hasValidMergeOrder('<!-- 合并顺序：无 -->\n', M, 5), false, '注释里的不算');
  assert.equal(isMivoAutoQueued({ repo: M, number: 5, base: 'main', body: '合并顺序：无', author: 'PraiseZhu' }), true);
  assert.equal(isMivoAutoQueued({ repo: M, number: 5, base: 'integration/s1', body: '', author: 'praise-qa[bot]' }), true);
  assert.equal(isMivoAutoQueued({ repo: M, number: 5, base: 'release/1.0', body: '合并顺序：无', author: 'PraiseZhu' }), false);
  assert.equal(isMivoAutoQueued({ repo: M, number: 5, base: 'main', body: '合并顺序：无', author: 'outsider' }), false);
  assert.equal(isMivoAutoQueued({ repo: 'PraiseZhu/app', number: 5, base: 'main', body: '合并顺序：无', author: 'PraiseZhu' }), false);

  const issue = (n, extra = {}) => ({ number: n, title: `t${n}`, body: '## 依赖\n无', state: 'open', state_reason: null, created_at: T('00:00'), closed_at: null, repository_url: `https://api.github.com/repos/${M}`, ...extra });
  const mark = (payload) => `x\n\n<!-- approve-exec:event v1 ${JSON.stringify(payload)} -->`;
  const fixture = {
    [`api repos/${M}/issues/10`]: issue(10, { title: '[总] mivo' }),
    [`api repos/${M}/issues/10/sub_issues?per_page=100`]: [issue(11)],
    'api user': { login: 'PraiseZhu' },
    [`api repos/${M}/issues/10/comments?per_page=100&page=1`]: [
      { id: 1, user: { login: 'PraiseZhu' }, created_at: T('00:01'), body: `<!-- approve-exec:charter v1 ${JSON.stringify(CHARTER)} -->` },
    ],
    [`api repos/${M}/issues/11/comments?per_page=100&page=1`]: [
      { id: 2, user: { login: 'PraiseZhu' }, created_at: T('00:10'), body: mark({ type: 'dispatch', ref: `${M}#11`, session: 's11', at: T('00:10'), id: 'd' }) },
      { id: 3, user: { login: 'PraiseZhu' }, created_at: T('01:00'), body: mark({ type: 'verdict_pass', ref: `${M}#11`, pr: 5, head: H1, at: T('01:00'), id: 'v' }) },
    ],
    [`api repos/${M}/issues/11/timeline?per_page=100&page=1`]: [{ event: 'cross-referenced', created_at: T('00:20'), source: { issue: { number: 5, pull_request: {}, repository_url: `https://api.github.com/repos/${M}` } } }],
    [`api repos/${M}/pulls/5`]: { number: 5, title: 'pr', state: 'open', draft: false, user: { login: 'PraiseZhu' }, body: `任务 issue：${M}#11\n合并顺序：无`, base: { ref: 'main' }, head: { sha: H1 }, created_at: T('00:20'), closed_at: null, merged_at: null },
    [`api repos/${M}/issues/5/timeline?per_page=100&page=1`]: [
      { event: 'ready_for_review', created_at: T('01:05') },
      { event: 'labeled', created_at: T('01:10'), label: { name: 'review:merge-ready' } },
    ],
    [`api repos/${M}/pulls/5/commits?per_page=100&page=1`]: [{ sha: H1, parents: [{}], commit: { committer: { date: T('00:30') }, message: 'feat: x' } }],
    [`api repos/${M}/pulls/5/reviews?per_page=100&page=1`]: [],
    [`api repos/${M}/commits/${H1}/check-runs?per_page=100`]: { check_runs: [{ status: 'completed' }] },
    [`api repos/${M}/issues/11`]: issue(11),
  };
  const gh = (args) => {
    const key = args.join(' ');
    if (!Object.hasOwn(fixture, key)) throw new Error(`gh 夹具缺少: ${key}`);
    return fixture[key];
  };
  gh.__login = 'PraiseZhu';
  gh.owner = 'xindong';
  const liveFacts = readFacts({ gh, rootRef: `${M}#10`, now: T('01:45') });
  assert.equal(liveFacts.children[0].pr.auto_queued, true);
  const due = reconcile(liveFacts).due;
  assert.equal(due.length, 1);
  assert.equal(due[0].action, 'wake_lead');
  assert.equal(due[0].key, `${M}#11|wake_lead|merge_queued:${T('01:10')}`);


  const newRepo = 'xindong/cindy-mivo-plugin';
  const label = 'mivo-review:merge-ready';
  const modern = JSON.parse(JSON.stringify(fixture).replaceAll(M, newRepo).replaceAll('review:merge-ready', label));
  const charterComment = modern[`api repos/${newRepo}/issues/10/comments?per_page=100&page=1`][0];
  const buildCharter = { ...CHARTER, acceptor_session: `${'b'.repeat(64)}::build-1`, merge: { auto_request: true, bases: ['main', 'integration/*'] } };
  charterComment.body = `<!-- approve-exec:charter v1 ${JSON.stringify(buildCharter)} -->`;
  const pull = modern[`api repos/${newRepo}/pulls/5`];
  pull.labels = [{ name: label }];
  pull.head.ref = 'feature';
  const labeled = { event: 'labeled', label: { name: label }, actor: { login: 'praisebuild[bot]' }, created_at: T('01:10') };
  const activity = { after: H1, timestamp: T('00:30') };
  const eventsKey = `api repos/${newRepo}/issues/5/events?per_page=100&page=1`;
  const activityKey = `api repos/${newRepo}/activity?ref=refs%2Fheads%2Ffeature&per_page=100`;
  modern[eventsKey] = [labeled];
  modern[activityKey] = [activity];
  const modernGh = Object.assign((args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(modern, key), key);
    return modern[key];
  }, { __login: 'PraiseZhu', owner: 'xindong' });
  const prevAuthors = process.env.MIVO_NO_ORDER_AUTHORS;
  process.env.MIVO_NO_ORDER_AUTHORS = 'maintainer-c';
  try {
  for (const [author, base, autoQueued] of [
    ['PraiseZhu', 'main', true],
    ['praise-qa[bot]', 'main', false],
    ['maintainer-c', 'main', false],
    ['PraiseZhu', 'integration/s1', false],
  ]) {
    pull.user.login = author;
    pull.base.ref = base;
    const current = readFacts({ gh: modernGh, rootRef: `${newRepo}#10`, now: T('01:45') });
    assert.equal(current.children[0].pr.auto_queued, autoQueued, `${author} ${base}`);
    const [action] = reconcile(current).due;
    assert.equal(action.action, 'wake_lead');
    if (autoQueued) assert.match(action.key, /merge_queued:/);
    else assert.match(action.reason, /未满足新仓自动接单条件，等用户说「合并」/);
  }
  } finally {
    if (prevAuthors === undefined) delete process.env.MIVO_NO_ORDER_AUTHORS;
    else process.env.MIVO_NO_ORDER_AUTHORS = prevAuthors;
  }

  pull.base.ref = 'main';
  for (const [name, actor, pushedAt, reason] of [
    ['过期挂标', 'praisebuild[bot]', T('01:11'), /挂标时间未晚于/],
    ['非 PraiseBuild 挂标', 'github-actions[bot]', T('00:30'), /须由 praisebuild/],
    ['读不到推送时间', 'praisebuild[bot]', null, /读不到当前 head 的推送时间/],
  ]) {
    await t.test(`对账现读：新仓${name}时留在 in_review 且不催 BUILD`, () => {
      modern[eventsKey] = [{ ...labeled, actor: { login: actor } }];
      modern[activityKey] = [{ ...activity, timestamp: pushedAt }];
      const current = readFacts({ gh: modernGh, rootRef: `${newRepo}#10`, now: T('01:45') });
      const result = reconcile(current);
      assert.equal(result.children[0].stage, 'in_review');
      assert.match(result.children[0].merge_ready_label_reason, reason);
      assert.deepEqual(result.due, []);
    });
  }
});

test('#122 对账与运行报告：lead 章程下 xindong 非 Mivo 进入授权合并，Mivo 缺少顺序仍等用户', () => {
  const buildCharter = toCharter({
    ...CHARTER,
    acceptor_session: `${'b'.repeat(64)}::build-1`,
  });

  // 1) xindong 非 Mivo 子 PR（无 label_at，CI 绿）：进入 merge_ready 并交给 lead 授权合并
  const xindongRef = 'xindong/example#11';
  const xindongChild = child({
    ref: xindongRef,
    events: [ev('dispatch', T('00:00'), { ref: xindongRef, session: 's-exec-1' }), ev('verdict_pass', T('01:00'), { ref: xindongRef, pr: 5, head: H1 })],
    pr: pr({ draft: false, ready_at: T('01:05'), label_at: null, checks_green: true }),
  });
  const xindongDue = reconcile(facts([xindongChild], { root: 'xindong/example#10', at: T('01:20'), charter: buildCharter })).due;
  assert.equal(xindongDue.length, 1);
  assert.equal(xindongDue[0].action, 'request_merge');

  // 1b) 非 BUILD 章程下同 PR 保持原「等用户说「合并」」行为（有 label_at 时）
  const nonBuildDue = reconcile(facts([child({
    ref: xindongRef,
    events: [ev('verdict_pass', T('01:00'), { ref: xindongRef, pr: 5, head: H1 })],
    pr: pr({ draft: false, ready_at: T('01:05'), label_at: T('01:05'), checks_green: true }),
  })], { root: 'xindong/example#10', at: T('01:20'), charter: CHARTER })).due;
  assert.equal(nonBuildDue.length, 1);
  assert.equal(nonBuildDue[0].action, 'request_merge');

  // 2) Mivo 子 PR（新老两代仓）带各自放行标签但未写「合并顺序」（auto_queued=false）→ 等用户授权
  for (const mivoRepo of ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin']) {
    const mRef = `${mivoRepo}#11`;
    const mivoNoOrder = child({
      ref: mRef,
      events: [ev('dispatch', T('00:00'), { ref: mRef, session: 's-mivo-1' }), ev('verdict_pass', T('01:00'), { ref: mRef, pr: 6, head: H1 })],
      pr: pr({ number: 6, draft: false, ready_at: T('01:05'), label_at: T('01:06'), auto_queued: false }),
    });
    const mivoDue = reconcile(facts([mivoNoOrder], { root: `${mivoRepo}#10`, at: T('01:20'), charter: buildCharter })).due;
    assert.equal(mivoDue.length, 1, mivoRepo);
    assert.equal(mivoDue[0].action, 'wake_lead', mivoRepo);
    assert.match(mivoDue[0].reason, /等用户说「合并」/, mivoRepo);
  }

  // 3) 现读路径：BUILD 章程下 xindong 非 Mivo 子 PR（无 label）自动读 CI checks 并唤醒 lead 发给 BUILD
  const XR = 'xindong/example';
  const issue = (n, extra = {}) => ({ number: n, title: `t${n}`, body: '## 依赖\n无', state: 'open', state_reason: null, created_at: T('00:00'), closed_at: null, repository_url: `https://api.github.com/repos/${XR}`, ...extra });
  const mark = (payload) => `x\n\n<!-- approve-exec:event v1 ${JSON.stringify(payload)} -->`;
  const fixture = {
    [`api repos/${XR}/issues/10`]: issue(10, { title: '[总] cindy' }),
    [`api repos/${XR}/issues/10/sub_issues?per_page=100`]: [issue(11)],
    'api user': { login: 'PraiseZhu' },
    [`api repos/${XR}/issues/10/comments?per_page=100&page=1`]: [
      { id: 1, user: { login: 'PraiseZhu' }, created_at: T('00:01'), body: `<!-- approve-exec:charter v1 ${JSON.stringify(buildCharter)} -->` },
    ],
    [`api repos/${XR}/issues/11/comments?per_page=100&page=1`]: [
      { id: 2, user: { login: 'PraiseZhu' }, created_at: T('00:10'), body: mark({ type: 'dispatch', ref: `${XR}#11`, session: 's-exec-2', at: T('00:10'), id: 'd' }) },
      { id: 3, user: { login: 'PraiseZhu' }, created_at: T('01:00'), body: mark({ type: 'verdict_pass', ref: `${XR}#11`, pr: 5, head: H1, at: T('01:00'), id: 'v' }) },
    ],
    [`api repos/${XR}/issues/11/timeline?per_page=100&page=1`]: [{ event: 'cross-referenced', created_at: T('00:20'), source: { issue: { number: 5, pull_request: {}, repository_url: `https://api.github.com/repos/${XR}` } } }],
    [`api repos/${XR}/pulls/5`]: { number: 5, title: 'pr', state: 'open', draft: false, user: { login: 'PraiseZhu' }, body: `任务 issue：${XR}#11`, base: { ref: 'main' }, head: { sha: H1 }, created_at: T('00:20'), closed_at: null, merged_at: null },
    [`api repos/${XR}/issues/5/timeline?per_page=100&page=1`]: [{ event: 'ready_for_review', created_at: T('01:05') }],
    [`api repos/${XR}/pulls/5/commits?per_page=100&page=1`]: [{ sha: H1, parents: [{}], commit: { committer: { date: T('00:30') }, message: 'feat: x' } }],
    [`api repos/${XR}/pulls/5/reviews?per_page=100&page=1`]: [],
    [`api repos/${XR}/commits/${H1}/check-runs?per_page=100`]: { total_count: 1, check_runs: [{ status: 'completed', conclusion: 'success' }] },
    [`api repos/${XR}/commits/${H1}/status`]: { total_count: 0, state: 'pending' },
    [`api repos/${XR}/issues/11`]: issue(11),
  };
  const gh = (args) => {
    const key = args.join(' ');
    if (!Object.hasOwn(fixture, key)) throw new Error(`gh 夹具缺少: ${key}`);
    return fixture[key];
  };
  gh.__login = 'PraiseZhu';
  gh.owner = 'xindong';
  const liveFacts = readFacts({ gh, rootRef: `${XR}#10`, now: T('01:20') });
  assert.equal(liveFacts.children[0].pr.checks_green, true);
  const liveDue = reconcile(liveFacts).due;
  assert.equal(liveDue.length, 1);
  assert.equal(liveDue[0].action, 'request_merge');

  // 4) 运行报告包含本 run 会话 ID（lead + 执行会话）与 PR 链接
  const report = toReport(liveFacts);
  assert.deepEqual(report.sessions, ['lead-1', 's-exec-2']);
  assert.deepEqual(report.prs, [`https://github.com/${XR}/pull/5`]);
  assert.match(report.markdown, /本 run 会话 ID：lead-1、s-exec-2/);
  assert.match(report.markdown, new RegExp(`本 run PR 链接：https://github\\.com/${XR}/pull/5`));

  // 5) 排除名单仓与非 xindong 其他 owner 仓，即使带 BUILD 章程也不进 merge_ready 捷径、且仍提示「等用户说「合并」」
  for (const blockedRepo of ['xindong/mivo-canvas', 'xindong/xdmaker', 'makecindy/cindy', 'otherorg/app']) {
    const blockedRef = `${blockedRepo}#11`;
    const blockedRoot = `${blockedRepo}#10`;
    const noLabelChild = child({
      ref: blockedRef,
      events: [ev('dispatch', T('00:00'), { ref: blockedRef, session: 's-ex' }), ev('verdict_pass', T('01:00'), { ref: blockedRef, pr: 5, head: H1 })],
      pr: pr({ draft: false, ready_at: T('01:05'), checks_green: true }),
    });
    assert.equal(selectStage(noLabelChild, blockedRoot, buildCharter).stage, 'in_review', blockedRepo);
    const labeledChild = child({
      ref: blockedRef,
      events: [ev('dispatch', T('00:00'), { ref: blockedRef, session: 's-ex' }), ev('verdict_pass', T('01:00'), { ref: blockedRef, pr: 5, head: H1 })],
      pr: pr({ draft: false, ready_at: T('01:05'), label_at: T('01:05'), checks_green: true }),
    });
    const blockedDue = reconcile(facts([labeledChild], { root: blockedRoot, at: T('01:20'), charter: buildCharter })).due;
    assert.equal(blockedDue.length, 1, blockedRepo);
    assert.equal(blockedDue[0].action, 'wake_lead', blockedRepo);
    assert.match(blockedDue[0].reason, /等用户说「合并」/, blockedRepo);
    assert.doesNotMatch(blockedDue[0].reason, /发给 BUILD/, blockedRepo);
  }
});

test('#154 SC1：无「总issue」标签且评论有有效章程的独立 issue 进入对账，开发停滞产出与总 issue 子项相同类型的提醒', () => {
  const mark = (payload) => `x\n\n<!-- approve-exec:event v1 ${JSON.stringify(payload)} -->`;
  const standaloneCharter = {
    id: 101,
    user: { login: 'praisebuild[bot]' },
    created_at: T('00:00'),
    body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(CHARTER)} -->`,
  };
  const fixture = searchFixture();
  // 总 issue #10 的子项 #11 与独立 issue #30 同样在 00:00 派发、无提交，到 07:00 均停滞 420 分钟（> 360）
  fixture[commentsKey(R, 11)] = [
    { id: 11, user: { login: 'lead-account' }, created_at: T('00:00'), body: mark({ type: 'dispatch', ref: ref(11), session: 's11', at: T('00:00'), id: 'd11' }) },
  ];
  fixture[timelineKey(R, 11)] = [];
  fixture[standaloneSearchKey] = {
    items: [
      listedIssue(R, 30, { labels: [] }),
      listedIssue(R, 31, { labels: [] }),
    ],
  };
  fixture[`api repos/${R}/issues/30`] = listedIssue(R, 30, { labels: [] });
  fixture[`api repos/${R}/issues/30/sub_issues?per_page=100`] = [];
  fixture[commentsKey(R, 30)] = [
    standaloneCharter,
    { id: 102, user: { login: 'praisebuild[bot]' }, created_at: T('00:00'), body: mark({ type: 'dispatch', ref: ref(30), session: 's30', at: T('00:00'), id: 'd30' }) },
  ];
  fixture[timelineKey(R, 30)] = [];

  // 独立 issue #31：已提待验收超过 15 分钟，产出 wake_lead
  fixture[`api repos/${R}/issues/31`] = listedIssue(R, 31, { labels: [] });
  fixture[`api repos/${R}/issues/31/sub_issues?per_page=100`] = [];
  fixture[commentsKey(R, 31)] = [
    standaloneCharter,
    { id: 103, user: { login: 'praisebuild[bot]' }, created_at: T('00:00'), body: mark({ type: 'dispatch', ref: ref(31), session: 's31', at: T('00:00'), id: 'd31' }) },
    { id: 104, user: { login: 'praisebuild[bot]' }, created_at: T('06:30'), body: mark({ type: 'ready_for_verdict', ref: ref(31), pr: 310, head: H1, at: T('06:30'), id: 'rv31' }) },
  ];
  fixture[timelineKey(R, 31)] = [];

  const run = runSearch(fixture, T('07:00'));
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.skipped, []);
  assert.deepEqual(out.runs.map((item) => item.root), [ref(10), ref(30), ref(31)]);

  const rootRun = out.runs.find((item) => item.root === ref(10));
  const standaloneRun = out.runs.find((item) => item.root === ref(30));
  const verdictRun = out.runs.find((item) => item.root === ref(31));

  assert.equal(standaloneRun.lead_session, CHARTER.lead_session);
  assert.equal(standaloneRun.children.length, 1);
  assert.equal(standaloneRun.children[0].ref, ref(30));
  assert.equal(standaloneRun.children[0].stage, 'in_dev');
  assert.equal(standaloneRun.children[0].session, 's30');
  assert.equal(standaloneRun.due.length, 1);
  assert.equal(standaloneRun.due[0].action, rootRun.due[0].action);
  assert.equal(standaloneRun.due[0].target, rootRun.due[0].target);
  assert.equal(standaloneRun.due[0].reason, rootRun.due[0].reason);
  assert.equal(standaloneRun.due[0].action, 'wake_owner');

  assert.equal(verdictRun.children[0].stage, 'awaiting_verdict');
  assert.deepEqual(verdictRun.due.map((item) => [item.action, item.target]), [['wake_lead', 'lead']]);

  // 直接走 readFacts 路径：capture() 把独立 issue 评论放在 children[0].comments、root.comments 为空时，readFacts 仍能读出章程
  const gh = Object.assign((args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(fixture, key), key);
    return fixture[key];
  }, { __login: 'lead-account', owner: 'lead-account' });
  const rawCaptured = capture({ gh, rootRef: ref(30), light: true, now: T('07:00') });
  assert.deepEqual(rawCaptured.root.comments, []);
  assert.equal(rawCaptured.children.length, 1);
  assert.equal(rawCaptured.children[0].comments.length, 2);
  const directFacts = readFacts({ gh, rootRef: ref(30), now: T('07:00') });
  assert.deepEqual(directFacts.charter, CHARTER);
  assert.deepEqual(reconcile(directFacts).due.map((item) => item.action), ['wake_owner']);
});

test('#154 SC2：第二次搜索命中但评论读不到有效章程的 issue 记入 skipped 并写明原因，不进入对账', () => {
  const fixture = searchFixture();
  fixture[searchKey].items.push(listedIssue(R, 99));
  fixture[commentsKey(R, 99)] = [];
  fixture[standaloneSearchKey] = {
    items: [
      listedIssue(R, 41, { labels: [] }),
      listedIssue(R, 42, { labels: [] }),
      listedIssue(R, 43, { labels: [] }),
    ],
  };
  fixture[commentsKey(R, 41)] = [
    { id: 201, user: { login: 'lead-account' }, created_at: T('00:05'), body: '这里只是引用了「批准执行章程」几个字，没有机器标记' },
  ];
  fixture[commentsKey(R, 42)] = [
    { id: 202, user: { login: 'praisebuild[bot]' }, created_at: T('00:05'), body: '批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 {broken json} -->' },
  ];
  fixture[commentsKey(R, 43)] = [
    { id: 203, user: { login: 'outsider' }, created_at: T('00:05'), body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(CHARTER)} -->` },
  ];

  const run = runSearch(fixture);
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.runs.map((item) => item.root), [ref(10)]);
  assert.deepEqual(out.skipped.map((item) => item.root), [ref(41), ref(42), ref(43)]);
  for (const item of out.skipped) {
    assert.match(item.reason, /章程/);
  }
});

test('#154 SC3：同一个 issue 被两次搜索都命中时只处理一次，带「总issue」标签行为不变', () => {
  const fixture = searchFixture();
  fixture[searchKey].items.push(listedIssue(R, 99));
  fixture[commentsKey(R, 99)] = [];
  // 同一个 #10 与无章程的 #99 同时出现在第二次搜索中（含大小写差异）
  fixture[standaloneSearchKey] = {
    items: [
      listedIssue('Acme/App', 10),
      listedIssue(R, 99),
    ],
  };

  const baseline = runSearch(searchFixture());
  assert.equal(baseline.status, 0, baseline.stderr);
  const baseOut = JSON.parse(baseline.stdout);

  const run = runSearch(fixture);
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.runs, baseOut.runs);
  assert.deepEqual(out.skipped, []);
  assert.equal(out.calls.by_repo[R], baseOut.calls.by_repo[R] + 1); // 只多读了 #99 一次评论，#10 未重复处理
});

test('#154 SC4：独立 issue 挂 批准执行:搁置 标签时不发提醒，计入 parked', () => {
  const fixture = searchFixture();
  fixture[searchKey] = { items: [] };
  fixture[standaloneSearchKey] = {
    items: [listedIssue(R, 30, { labels: [{ name: '批准执行:搁置' }] })],
  };

  const run = runSearch(fixture, T('07:00'));
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.parked, 1);
  assert.deepEqual(out.runs, []);
  assert.deepEqual(out.skipped, []);
});

test('#188 SC1：可派未派在最后一个依赖合入（无依赖取章程时间）满 15 分钟产出 wake_lead，第 14 分钟与依赖未合入不产出', () => {
  assert.equal(DEADLINES.not_started.minutes, 15);
  assert.equal(DEADLINES.not_started.target, 'lead');

  // 1) 有依赖且全部合入：最后合入时间 01:00
  const withDeps = child({ ref: ref(12), deps: { ready: true, last_merged_at: T('01:00') } });
  assert.deepEqual(reconcile(facts([withDeps], { at: T('01:14'), charter: CHARTER, charter_at: T('00:00') })).due, []);
  const due15 = reconcile(facts([withDeps], { at: T('01:15'), charter: CHARTER, charter_at: T('00:00') })).due;
  assert.equal(due15.length, 1);
  assert.equal(due15[0].action, 'wake_lead');
  assert.equal(due15[0].target, 'lead');
  assert.equal(due15[0].ref, ref(12));
  assert.ok(due15[0].key.includes(T('01:00')), `key 应含最后依赖合入时间：${due15[0].key}`);

  // 2) 无依赖：取章程时间 00:30
  const noDeps = child({ ref: ref(13), deps: { ready: true, last_merged_at: null } });
  assert.deepEqual(reconcile(facts([noDeps], { at: T('00:44'), charter: CHARTER, charter_at: T('00:30') })).due, []);
  const dueCharter = reconcile(facts([noDeps], { at: T('00:45'), charter: CHARTER, charter_at: T('00:30') })).due;
  assert.equal(dueCharter.length, 1);
  assert.equal(dueCharter[0].action, 'wake_lead');
  assert.ok(dueCharter[0].key.includes(T('00:30')), `key 应含章程时间：${dueCharter[0].key}`);

  // 3) 仍有依赖未合入：永远不产出
  const blocked = child({ ref: ref(14), deps: { ready: false, blockers: [`issue ${ref(11)}`], last_merged_at: null } });
  assert.deepEqual(reconcile(facts([blocked], { at: T('12:00'), charter: CHARTER, charter_at: T('00:00') })).due, []);

  // 3b) 依赖早于章程合入（如跨总 issue 前置依赖或换 lead 写新章程）：取较晚的章程时间起算，满 15 分钟前不误报
  const preMerged = child({ ref: ref(15), deps: { ready: true, last_merged_at: T('00:00') } });
  assert.deepEqual(reconcile(facts([preMerged], { at: T('02:14'), charter: CHARTER, charter_at: T('02:00') })).due, []);
  const preMergedDue = reconcile(facts([preMerged], { at: T('02:15'), charter: CHARTER, charter_at: T('02:00') })).due;
  assert.equal(preMergedDue.length, 1);
  assert.ok(preMergedDue[0].key.includes(T('02:00')), `key 应取较晚的章程时间：${preMergedDue[0].key}`);

  // 4) 现读路径：readFacts 用 parseDeps / mergeDependencyBlockers 读依赖并算出最后合入时间
  const mergedAt = T('01:00');
  const fixture = {
    [`api repos/${R}/pulls?state=open&per_page=100&page=1`]: [],
    [`api repos/${R}/issues/10`]: listedIssue(R, 10),
    [`api repos/${R}/issues/10/sub_issues?per_page=100`]: [
      listedIssue(R, 11, { state: 'closed', closed_at: mergedAt, body: '## 依赖\n\n无\n' }),
      listedIssue(R, 12, { body: `## 依赖\n\n等 #11 合进 main 再开工\n` }),
      listedIssue(R, 13, { body: `## 依赖\n\n等 #99 合进 main 再开工\n` }),
    ],
    [commentsKey(R, 10)]: [{ ...charterComment, created_at: T('00:00') }],
    [commentsKey(R, 11)]: [],
    [commentsKey(R, 12)]: [],
    [commentsKey(R, 13)]: [],
    [timelineKey(R, 11)]: [{
      event: 'cross-referenced',
      source: {
        issue: {
          number: 5,
          repository_url: `https://api.github.com/repos/${R}`,
          body: `任务 issue：${ref(11)}`,
          state: 'closed',
          created_at: T('00:10'),
          closed_at: mergedAt,
          pull_request: { merged_at: mergedAt },
        },
      },
    }],
    [timelineKey(R, 12)]: [],
    [timelineKey(R, 13)]: [],
    [timelineKey(R, 99)]: [],
    [`api repos/${R}/pulls/5`]: {
      number: 5, state: 'closed', draft: false, body: `任务 issue：${ref(11)}`,
      base: { ref: 'main' }, head: { sha: H1 },
      created_at: T('00:10'), closed_at: mergedAt, merged_at: mergedAt,
    },
    [timelineKey(R, 5)]: [{ event: 'merged', created_at: mergedAt }],
    [`api repos/${R}/pulls/5/commits?per_page=100&page=1`]: [{ sha: H1, commit: { committer: { date: T('00:20') }, message: 'c1' }, parents: [{}] }],
    [`api repos/${R}/pulls/5/reviews?per_page=100&page=1`]: [],
  };
  const gh = Object.assign((args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(fixture, key), `缺少夹具：${key}`);
    return fixture[key];
  }, { __login: 'lead-account', owner: 'lead-account' });
  const liveAt14 = readFacts({ gh, rootRef: ref(10), now: T('01:14') });
  assert.deepEqual(reconcile(liveAt14).due, []);
  const liveAt15 = readFacts({ gh, rootRef: ref(10), now: T('01:15') });
  const liveDue = reconcile(liveAt15).due;
  assert.deepEqual(liveDue.map((d) => [d.ref, d.action, d.target]), [[ref(12), 'wake_lead', 'lead']]);
  assert.ok(liveDue[0].key.includes(mergedAt));

  const serial = { ...CHARTER, conflict: { same_file: 'serial' } };
  const rows = fixture[`api repos/${R}/issues/10/sub_issues?per_page=100`];
  rows[1].body = '## 依赖\n#11 先合';
  const serialFacts = readFacts({ gh, rootRef: ref(10), now: T('01:01'), online: { charter: serial } });
  assert.equal(serialFacts.children.find(c => c.ref === ref(12)).deps.last_merged_at, mergedAt);
  assert.deepEqual(reconcile(serialFacts).due, []);
  for (const row of rows) fixture[`api repos/${R}/issues/${row.number}`] = row;
  Object.assign(fixture[`api repos/${R}/pulls/5`], { merged: true, merge_commit_sha: H1 });
  const events = fixture[commentsKey(R, 12)];
  const record = e => events.push({ id: events.length + 2, user: { login: 'lead-account' }, created_at: T('01:00'),
    body: `<!-- approve-exec:event v1 ${JSON.stringify({ ref: ref(12), ...e })} -->` });
  record({ type: 'dispatch', session: 'owner', note: '预开工' });
  const ownerFacts = () => readFacts({ gh, rootRef: ref(10), now: T('01:01'), online: { ownerOnly: true, charter: serial } });
  const head = ownerFacts().children.find(c => c.ref === ref(12)).deps?.review;
  assert.match(head, /^[a-f0-9]{40}$/);
  record({ type: 'upstream_review', head, note: '不用改', id: 'decision' });
  const notices = () => reconcile(ownerFacts()).due.filter(d => d.action === 'wake_owner');
  assert.equal(notices().length, 1);
  record({ type: 'upstream_retry', head, note: 'decision', id: 'retry' });
  assert.match(notices()[0].key, /retry/);
  record({ type: 'upstream_ack', head, note: 'retry' });
  assert.deepEqual(notices(), []);
  events.length = 0;
  const task = fixture[`api repos/${R}/issues/12`];
  const before = task.body;
  task.body = '> 子 issue · PR 指向 integration/team\n## 依赖\n#99 先合';
  const openKey = `api repos/${R}/pulls?state=open&per_page=100&page=1`;
  fixture[`api repos/${R}/issues/99`] = {state:'open'};
  fixture[openKey] = [{number:8,body:'任务 issue：'+ref(99),draft:true,user:{login:'lead-account'},
    base:{ref:'integration/team'},head:{sha:H1,ref:'work',repo:{full_name:R}}}];
  record({ type:'dispatch',session:'owner',note:'预开工',drafts:[] });
  const pending = () => ownerFacts().children.find(c => c.ref===ref(12)).deps;
  assert.equal(pending().updates[0].pr,8);
  fixture[openKey][0].base.ref='other';
  assert.equal(pending().problems.length,1);
  task.body=before;
  fixture[openKey]=[];
  events.length = 0;

  fixture['api repos/' + R + '/issues/10/sub_issues?per_page=100'][1].body = '## 依赖\nPR #7 已合入';
  fixture['api repos/' + R + '/issues/7'] = { state: 'closed', pull_request: {} };
  fixture['api repos/' + R + '/pulls/7'] = { merged_at: mergedAt };
  const direct = readFacts({ gh, rootRef: ref(10), now: T('01:15') });
  assert.ok(reconcile(direct).due.some((d) => d.ref === ref(12) && d.key.includes(mergedAt)));
});

test('#188 SC2：开发中空闲（in_dev / revising / direct）在检查完成满 30 分钟产出 wake_owner，第 29 分钟与有在跑检查不产出', () => {
  assert.equal(DEADLINES.in_dev_idle.minutes, 30);
  assert.equal(DEADLINES.in_dev_idle.target, 'owner');
  const dispatch = ev('dispatch', T('00:00'), { session: 's11' });

  // 1) in_dev：最后提交 01:00，最后检查完成 01:05
  const inDevChild = child({
    events: [dispatch],
    pr: pr({ commits: [{ sha: H1, at: T('01:00') }], pending_checks: false, last_check_completed_at: T('01:05') }),
  });
  assert.deepEqual(reconcile(facts([inDevChild], { at: T('01:34') })).due, []);
  const dueInDev = reconcile(facts([inDevChild], { at: T('01:35') })).due;
  assert.equal(dueInDev.length, 1);
  assert.equal(dueInDev[0].action, 'wake_owner');
  assert.equal(dueInDev[0].target, 'owner');
  assert.ok(dueInDev[0].key.includes(T('01:05')));

  // 有在跑检查不产出
  const pendingChild = child({
    events: [dispatch],
    pr: pr({ commits: [{ sha: H1, at: T('01:00') }], pending_checks: true, last_check_completed_at: T('01:05') }),
  });
  assert.deepEqual(reconcile(facts([pendingChild], { at: T('02:00') })).due, []);

  // 2) revising：02:00 要改，02:10 提交，02:15 检查完成
  const revisingChild = child({
    events: [dispatch, ev('verdict_revise', T('02:00'))],
    pr: pr({ commits: [{ sha: H1, at: T('02:10') }], pending_checks: false, last_check_completed_at: T('02:15') }),
  });
  assert.deepEqual(reconcile(facts([revisingChild], { at: T('02:44') })).due, []);
  const dueRevising = reconcile(facts([revisingChild], { at: T('02:45') })).due;
  assert.equal(dueRevising.length, 1);
  assert.equal(dueRevising[0].action, 'wake_owner');

  // 3) 已有待验收：进入 awaiting_verdict，不走开发中空闲
  const awaitingChild = child({
    events: [dispatch, ev('ready_for_verdict', T('01:30'))],
    pr: pr({ commits: [{ sha: H1, at: T('01:00') }], pending_checks: false, last_check_completed_at: T('01:05') }),
  });
  assert.equal(selectStage(awaitingChild).stage, 'awaiting_verdict');
  assert.deepEqual(reconcile(facts([awaitingChild], { at: T('01:35') })).due, []);

  // 4) direct 模式同样适用
  const directCharter = toCharter({ ...CHARTER, mode: 'direct', lead_session: `${'b'.repeat(64)}::owner-1` });
  const directChild = child({
    ref: ref(10),
    events: [ev('dispatch', T('00:00'), { ref: ref(10), session: 'owner-1' })],
    pr: pr({ commits: [{ sha: H1, at: T('01:00') }], pending_checks: false, last_check_completed_at: T('01:05') }),
  });
  assert.deepEqual(reconcile(facts([directChild], { root: ref(10), charter: directCharter, at: T('01:34') })).due, []);
  const dueDirect = reconcile(facts([directChild], { root: ref(10), charter: directCharter, at: T('01:35') })).due;
  assert.deepEqual(dueDirect.map((d) => [d.ref, d.action, d.target]), [[ref(10), 'wake_owner', 'owner']]);
});

test('#188 SC3：总 issue 开着且全部子 issue 关闭满 30 分钟无交接评论时产出 wake_lead，有交接或总 issue 已关不产出', () => {
  assert.equal(DEADLINES.root_handoff.minutes, 30);
  assert.equal(DEADLINES.root_handoff.target, 'lead');
  const closedChildren = [
    child({ ref: ref(11), closed: true, closed_at: T('02:00') }),
    child({ ref: ref(12), closed: true, closed_at: T('03:00') }),
  ];

  // 第 29 分钟不产出
  assert.deepEqual(reconcile(facts(closedChildren, { at: T('03:29'), root_closed: false })).due, []);
  // 满 30 分钟产出 ref=总 issue、key=<总 issue>|handoff|<最后关闭时间>
  const due = reconcile(facts(closedChildren, { at: T('03:30'), root_closed: false })).due;
  assert.equal(due.length, 1);
  assert.equal(due[0].ref, ref(10));
  assert.equal(due[0].action, 'wake_lead');
  assert.equal(due[0].target, 'lead');
  assert.equal(due[0].key, `${ref(10)}|handoff|${T('03:00')}`);

  // 之后有「[批准执行] 交接验收」评论不产出
  assert.deepEqual(reconcile(facts(closedChildren, { at: T('04:00'), root_closed: false, handoff_at: T('03:05') })).due, []);
  // 之前的交接评论（第一轮退回后再关新子 issue）不阻断新一轮交接提醒
  const dueRound2 = reconcile(facts(closedChildren, { at: T('03:30'), root_closed: false, handoff_at: T('02:30') })).due;
  assert.equal(dueRound2.length, 1);
  assert.equal(dueRound2[0].key, `${ref(10)}|handoff|${T('03:00')}`);

  // 总 issue 已关不产出；0 个子 issue 不产出；还有未关子 issue 不产出
  assert.deepEqual(reconcile(facts(closedChildren, { at: T('04:00'), root_closed: true })).due, []);
  assert.deepEqual(reconcile(facts([], { at: T('04:00'), root_closed: false })).due, []);
  assert.deepEqual(reconcile(facts([closedChildren[0], child({ ref: ref(12), closed: false })], { at: T('04:00'), root_closed: false })).due, []);

  // toFacts 从 root.comments 提取交接评论
  const replayData = {
    login: 'lead-account',
    root: {
      ref: ref(10),
      state: 'open',
      closed_at: null,
      comments: [{ id: 1, user: 'lead-account', created_at: T('03:10'), body: '[批准执行] 交接验收 · 第 1 次\n\n验收清单' }],
    },
    children: [
      { ref: ref(11), closed_at: T('02:00'), comments: [] },
      { ref: ref(12), closed_at: T('03:00'), comments: [] },
    ],
    prs: [],
  };
  assert.equal(toFacts(replayData, T('03:40')).handoff_at, T('03:10'));
  assert.deepEqual(reconcile(toFacts(replayData, T('03:40'))).due, []);
});

test('#188 SC4：STAGES 除 merged/closed 外的每个阶段与总 issue 收尾都有期限和负责人，新增未配期限阶段会失败', () => {
  const activeStages = STAGES.filter((stage) => !TERMINAL_STAGES.includes(stage));
  for (const stage of [...activeStages, ...ROOT_STAGES]) {
    const rule = DEADLINES[stage];
    assert.ok(rule, `阶段 ${stage} 缺少 DEADLINES 配置`);
    assert.ok(Number.isFinite(rule.minutes) && rule.minutes > 0, `阶段 ${stage} 期限须为正数`);
    assert.ok(['lead', 'owner'].includes(rule.target), `阶段 ${stage} 负责人须为 lead 或 owner`);
  }
  assert.deepEqual(findUncoveredStages(STAGES, DEADLINES), []);
  assert.deepEqual(findUncoveredStages([...STAGES, 'phantom_stage'], DEADLINES), ['phantom_stage']);
});

test('#188 SC8：设 APPROVE_EXEC_SELF_DEVICE 时跳过异机总 issue（子 issue 和 PR 读取为 0），非对账集合设备由集合第一台读，未设时全读', () => {
  const devM3 = '1'.repeat(64);
  const devM4 = '2'.repeat(64);
  const devOther = '9'.repeat(64);
  const acceptor = `${devM4}::build-1`;
  const charterOn = (dev) => toCharter({ ...CHARTER, lead_session: `${dev}::lead-1`, acceptor_session: acceptor });
  const commentFor = (dev) => ({
    id: 100,
    user: { login: 'lead-account' },
    created_at: T('00:00'),
    body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(charterOn(dev))} -->`,
  });

  const makeFixture = () => {
    const base = searchFixture();
    base[searchKey] = { items: [listedIssue(R, 10), listedIssue(R, 20), listedIssue(R, 30)] };
    base[commentsKey(R, 10)] = [commentFor(devM3)];
    base[commentsKey(R, 20)] = [commentFor(devM4)];
    base[commentsKey(R, 30)] = [commentFor(devOther)];
    base[`api repos/${R}/issues/20`] = listedIssue(R, 20);
    base[`api repos/${R}/issues/20/sub_issues?per_page=100`] = [];
    base[timelineKey(R, 20)] = [];
    base[`api repos/${R}/issues/30`] = listedIssue(R, 30);
    base[`api repos/${R}/issues/30/sub_issues?per_page=100`] = [];
    base[timelineKey(R, 30)] = [];
    return base;
  };

  // 1) M4 PRO：只读 #20（本机），跳过 #10（M3）和 #30（不在对账集合，由集合第一台 M3 读）
  const callsM4 = [];
  const fixtureM4 = makeFixture();
  const ghM4 = Object.assign((args) => {
    const key = args.join(' ');
    callsM4.push(key);
    assert.ok(Object.hasOwn(fixtureM4, key), key);
    return fixtureM4[key];
  }, { __login: 'lead-account', owner: 'lead-account' });
  const resM4 = reconcileSearch({
    gh: ghM4,
    login: 'lead-account',
    installationOwner: null,
    now: T('02:00'),
    selfDevice: devM4,
    reconcileDevices: parseReconcileDevices(`${devM4},${devM3}`),
  });
  assert.deepEqual(resM4.runs.map((r) => r.root), [ref(20)]);
  assert.equal(resM4.runs[0].acceptor_session, acceptor);
  assert.deepEqual(resM4.other_device_roots, [ref(10), ref(30)]);
  assert.deepEqual(resM4.skipped, []);
  // #10 和 #30 只读了评论（章程），绝不读 sub_issues 或 PR
  assert.equal(callsM4.filter((c) => c.includes('/issues/10/sub_issues') || c.includes('/pulls')).length, 0);
  assert.equal(callsM4.filter((c) => c.includes('/issues/30/sub_issues')).length, 0);

  // 2) M3 MAX（集合第一台）：读 #10（本机）和 #30（不在对账集合的兜底），跳过 #20（M4）
  const callsM3 = [];
  const fixtureM3 = makeFixture();
  const ghM3 = Object.assign((args) => {
    const key = args.join(' ');
    callsM3.push(key);
    assert.ok(Object.hasOwn(fixtureM3, key), key);
    return fixtureM3[key];
  }, { __login: 'lead-account', owner: 'lead-account' });
  const resM3 = reconcileSearch({
    gh: ghM3,
    login: 'lead-account',
    installationOwner: null,
    now: T('02:00'),
    selfDevice: devM3,
    reconcileDevices: parseReconcileDevices(`${devM4},${devM3}`),
  });
  assert.deepEqual(resM3.runs.map((r) => r.root), [ref(10), ref(30)]);
  assert.deepEqual(resM3.other_device_roots, [ref(20)]);
  assert.equal(callsM3.filter((c) => c.includes('/issues/20/sub_issues')).length, 0);
  // 两个机器合起来全覆盖、零遗漏
  assert.deepEqual([...resM3.runs.map((r) => r.root), ...resM4.runs.map((r) => r.root)].sort(), [ref(10), ref(20), ref(30)]);

  // 3) CLI：未设 APPROVE_EXEC_SELF_DEVICE 时读全部且输出不含 other_device_roots；设了之后包含 other_device_roots
  const fixtureFile = join(mkdtempSync(join(tmpdir(), 'reconcile-sc8-')), 'fixture.json');
  writeFileSync(fixtureFile, JSON.stringify(makeFixture()));
  const envUnset = { ...process.env };
  delete envUnset.APPROVE_EXEC_SELF_DEVICE;
  delete envUnset.APPROVE_EXEC_RECONCILE_DEVICES;
  const runAll = spawnSync(process.execPath, [CLI, '--roots-from-search', '--now', T('02:00'), '--gh-fixture', fixtureFile], {
    encoding: 'utf8',
    env: { ...envUnset, APPROVE_EXEC_TICK_MODE: 'ring' },
  });
  assert.equal(runAll.status, 0, runAll.stderr);
  const outAll = JSON.parse(runAll.stdout);
  assert.ok(outAll.runs.every(run => Array.isArray(run.watch)), 'ring 命令应为每张总单生成巡检名单');
  assert.equal(Object.hasOwn(outAll, 'other_device_roots'), false);
  assert.deepEqual(outAll.runs.map((r) => r.root), [ref(10), ref(20), ref(30)]);

  const runM4Cli = spawnSync(process.execPath, [CLI, '--roots-from-search', '--now', T('02:00'), '--gh-fixture', fixtureFile], {
    encoding: 'utf8',
    env: { ...envUnset, APPROVE_EXEC_SELF_DEVICE: devM4, APPROVE_EXEC_RECONCILE_DEVICES: `${devM4},${devM3}` },
  });
  assert.equal(runM4Cli.status, 0, runM4Cli.stderr);
  const outM4 = JSON.parse(runM4Cli.stdout);
  assert.deepEqual(outM4.runs.map((r) => r.root), [ref(20)]);
  assert.deepEqual(outM4.other_device_roots, [ref(10), ref(30)]);
  assert.deepEqual(outM4.skipped, []);
  assert.equal(shouldReadRootOnThisDevice(charterOn(devM3), { selfDevice: devM4, reconcileDevices: [devM3, devM4] }), false);
});

test('#188 SC11：新增的依赖状态、交接评论与章程 acceptor_session 读取全部经 ghRunner 注入 PraiseBuild App 令牌', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'reconcile-sc11-'));
  const bin = join(dir, 'bin');
  const state = join(dir, 'state');
  const logFile = join(dir, 'gh-env.log');
  mkdirSync(bin);
  mkdirSync(state, { mode: 0o700 });

  const permissionsKey = JSON.stringify(Object.fromEntries(Object.entries(DEFAULT_PERMISSIONS).sort()));
  const tokenCache = (owner, token) => writeFileSync(
    join(state, `token-${owner.toLowerCase()}-${Buffer.from(permissionsKey).toString('base64url')}.json`),
    JSON.stringify({ owner, permissionsKey, token, expiresAt: Date.now() + 3_600_000 }),
    { mode: 0o600 },
  );
  tokenCache('PraiseZhu', 'fake-app-token-praisezhu');
  tokenCache('xindong', 'fake-app-token-xindong');

  const acceptor = `${'b'.repeat(64)}::build-1`;
  const charter = toCharter({ ...CHARTER, acceptor_session: acceptor });
  const rootComments = JSON.stringify([
    { id: 1, user: { login: 'PraiseZhu' }, created_at: T('00:00'), body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(charter)} -->` },
    { id: 2, user: { login: 'PraiseZhu' }, created_at: T('01:30'), body: '[批准执行] 交接验收 · 第 1 次\n\n收尾完成' },
  ]);
  const subIssues = JSON.stringify([
    { number: 11, repository_url: 'https://api.github.com/repos/PraiseZhu/app', state: 'closed', closed_at: T('01:00'), body: '## 依赖\n\n无\n' },
    { number: 12, repository_url: 'https://api.github.com/repos/PraiseZhu/app', state: 'open', closed_at: null, body: '## 依赖\n\n等 #11 合进 main 再开工\n' },
  ]);
  const timeline11 = JSON.stringify([{
    event: 'cross-referenced',
    source: {
      issue: {
        number: 5,
        repository_url: 'https://api.github.com/repos/PraiseZhu/app',
        body: '任务 issue：PraiseZhu/app#11',
        state: 'closed',
        created_at: T('00:10'),
        closed_at: T('01:00'),
        pull_request: { merged_at: T('01:00') },
      },
    },
  }]);
  const searchResp = JSON.stringify({
    items: [{ number: 10, repository_url: 'https://api.github.com/repos/PraiseZhu/app', state: 'open', labels: [{ name: '总issue' }], body: '总 issue' }],
  });

  const ghScript = [
    '#!/bin/sh',
    'set -eu',
    `printf '%s|%s|%s\\n' "\${GH_TOKEN:-}" "\${GITHUB_TOKEN:-}" "$*" >> "${logFile}"`,
    'endpoint="$2"',
    'headers="HTTP/2 200\r\nx-ratelimit-resource: core\r\nx-ratelimit-remaining: 4500\r\n\r\n"',
    'case "$endpoint" in',
    '  rate_limit) body=\'{"resources":{"core":{"remaining":4500,"reset":1893456000}}}\' ;;',
    `  search/issues*label%3A*user%3APraiseZhu*) body='${searchResp}' ;;`,
    '  search/issues*) body=\'{"items":[]}\' ;;',
    `  repos/PraiseZhu/app/issues/10/comments*) body='${rootComments}' ;;`,
    `  repos/PraiseZhu/app/issues/10/sub_issues*) body='${subIssues}' ;;`,
    `  repos/PraiseZhu/app/issues/11/timeline*) body='${timeline11}' ;;`,
    '  repos/PraiseZhu/app/issues/*/comments*) body=\'[]\' ;;',
    '  repos/PraiseZhu/app/issues/*/timeline*) body=\'[]\' ;;',
    '  *) echo "unexpected endpoint: $endpoint" >&2; exit 2 ;;',
    'esac',
    'printf "%b%s" "$headers" "$body"',
  ].join('\n');
  writeFileSync(join(bin, 'gh'), ghScript, { mode: 0o700 });

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    APPROVE_EXEC_STATE_DIR: state,
    GH_TOKEN: 'personal-token-must-not-be-used',
    GITHUB_TOKEN: 'personal-github-token-must-not-be-used',
  };
  delete env.APPROVE_EXEC_SELF_DEVICE;
  delete env.APPROVE_EXEC_RECONCILE_DEVICES;

  const run = spawnSync(process.execPath, [CLI, '--roots-from-search', '--now', T('01:20')], { encoding: 'utf8', env });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.runs.length, 1);
  assert.equal(out.runs[0].acceptor_session, acceptor);
  assert.deepEqual(out.runs[0].due.map((d) => [d.ref, d.action]), [['PraiseZhu/app#12', 'wake_lead']]);

  const lines = readFileSync(logFile, 'utf8').trim().split('\n');
  assert.ok(lines.length >= 6, `应记录全部 gh 调用（实际 ${lines.length}）`);
  for (const line of lines) {
    const [ghToken, githubToken, cmd] = line.split('|');
    assert.equal(githubToken, '', `不应透传 GITHUB_TOKEN：${cmd}`);
    if (cmd.startsWith('api rate_limit')) {
      assert.ok(['fake-app-token-praisezhu', 'fake-app-token-xindong'].includes(ghToken), `调用 ${cmd} 必须使用 App 令牌`);
    } else {
      const expected = cmd.includes('org%3Axindong') || cmd.includes('repos/xindong/') ? 'fake-app-token-xindong' : 'fake-app-token-praisezhu';
      assert.equal(ghToken, expected, `调用 ${cmd} 必须使用 App 令牌`);
    }
  }
});

test('#188 预审回归：readFacts 遇 GitHub/额度异常时不吞错，reconcileSearch 将该总 issue 记入 skipped 保护门铃缓存', () => {
  const fixture = searchFixture();
  fixture[`api repos/${R}/issues/10/sub_issues?per_page=100`] = [
    listedIssue(R, 12, { body: '## 依赖\n\n等 #99 合进 main 再开工\n' }),
  ];
  fixture[commentsKey(R, 12)] = [];
  fixture[timelineKey(R, 12)] = [];
  const gh = Object.assign((args) => {
    const key = args.join(' ');
    if (key === timelineKey(R, 99)) throw new Error('API rate limit exceeded');
    assert.ok(Object.hasOwn(fixture, key), key);
    return fixture[key];
  }, { __login: 'lead-account', owner: 'lead-account' });
  const res = reconcileSearch({ gh, login: 'lead-account', installationOwner: null, now: T('02:00') });
  assert.deepEqual(res.runs, []);
  assert.equal(res.skipped.length, 1);
  assert.equal(res.skipped[0].root, ref(10));
  assert.match(res.skipped[0].reason, /API rate limit exceeded/);

  // 单条 PR「合并顺序」格式错（BatchError）只记该 PR 的 merge_blockers，不跳过整棵总 issue
  const badOrderFixture = searchFixture();
  const readyPr = {
    ...badOrderFixture[`api repos/${R}/pulls/5`],
    draft: false,
    body: `任务 issue：${ref(11)}\n合并顺序：TBD\n`,
  };
  badOrderFixture[`api repos/${R}/pulls/5`] = readyPr;
  badOrderFixture[`api repos/${R}/pulls?state=open&per_page=100&page=1`] = [readyPr];
  badOrderFixture[timelineKey(R, 5)] = [
    { event: 'ready_for_review', created_at: T('01:00') },
    { event: 'labeled', created_at: T('01:10'), label: { name: 'review:merge-ready' } },
  ];
  badOrderFixture[`api repos/${R}/issues/11`] = listedIssue(R, 11, { body: '## 依赖\n\n无\n' });
  const badOrderGh = Object.assign((args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(badOrderFixture, key), key);
    return badOrderFixture[key];
  }, { __login: 'lead-account', owner: 'lead-account' });
  const badOrderRes = reconcileSearch({ gh: badOrderGh, login: 'lead-account', installationOwner: null, now: T('02:00') });
  assert.deepEqual(badOrderRes.skipped, []);
  assert.equal(badOrderRes.runs.length, 1);
  assert.match(badOrderRes.runs[0].children[0].merge_blockers[0], /合并顺序/);
});

test('#188 回归2：可派未派遵守章程 max_parallel，名额满时不催，名额空出后从空出时间起算 15 分钟', () => {
  const limit2 = toCharter({ ...CHARTER, max_parallel: 2 });
  const running11 = child({ ref: ref(11), events: [ev('dispatch', T('00:01'), { ref: ref(11), session: 's11' })] });
  const running12 = child({ ref: ref(12), events: [ev('dispatch', T('00:01'), { ref: ref(12), session: 's12' })] });
  const ready13 = child({ ref: ref(13), deps: { ready: true, last_merged_at: null } });

  // 1) 在跑数已达 max_parallel=2：满 15 分钟也不产出 not_started wake_lead
  assert.deepEqual(reconcile(facts([running11, running12, ready13], { at: T('00:15'), charter: limit2, charter_at: T('00:00') })).due, []);
  assert.deepEqual(reconcile(facts([running11, running12, ready13], { at: T('00:45'), charter: limit2, charter_at: T('00:00') })).due, []);

  // 2) #11 在 01:00 关闭释放名额：空出当刻及第 14 分钟不催，满 15 分钟（01:15）才催且 key 含 01:00
  const closed11 = child({
    ref: ref(11),
    closed: true,
    closed_at: T('01:00'),
    events: [ev('dispatch', T('00:01'), { ref: ref(11), session: 's11' })],
  });
  assert.deepEqual(reconcile(facts([closed11, running12, ready13], { at: T('01:00'), charter: limit2, charter_at: T('00:00') })).due, []);
  assert.deepEqual(reconcile(facts([closed11, running12, ready13], { at: T('01:14'), charter: limit2, charter_at: T('00:00') })).due, []);
  const freedDue = reconcile(facts([closed11, running12, ready13], { at: T('01:15'), charter: limit2, charter_at: T('00:00') })).due;
  assert.equal(freedDue.length, 1);
  assert.equal(freedDue[0].ref, ref(13));
  assert.equal(freedDue[0].action, 'wake_lead');
  assert.ok(freedDue[0].key.includes(T('01:00')), `key 应从名额空出时间 01:00 起算：${freedDue[0].key}`);

  // 3) #11 在 00:40 撤回释放名额：从 00:40 起算 15 分钟（00:54 不催，00:55 催）
  const withdrawn11 = child({
    ref: ref(11),
    events: [
      ev('dispatch', T('00:01'), { ref: ref(11), session: 's11' }),
      ev('withdraw', T('00:40'), { ref: ref(11) }),
    ],
  });
  assert.deepEqual(reconcile(facts([withdrawn11, running12, ready13], { at: T('00:54'), charter: limit2, charter_at: T('00:00') })).due, []);
  const withdrawFreed = reconcile(facts([withdrawn11, running12, ready13], { at: T('00:55'), charter: limit2, charter_at: T('00:00') })).due;
  assert.equal(withdrawFreed.length, 1);
  assert.ok(withdrawFreed[0].key.includes(T('00:40')), `撤回释放名额应从 00:40 起算：${withdrawFreed[0].key}`);

  // 4) 与 batch.mjs in_progress 一致：有开着 PR 但无有效 dispatch（needs_owner）不占名额；已合 PR 但子 issue 未关闭且有 dispatch 仍占名额
  const needsOwner11 = child({ ref: ref(11), pr: pr({ draft: true }) });
  const dueWithNeedsOwner = reconcile(facts([needsOwner11, running12, ready13], { at: T('00:15'), charter: limit2, charter_at: T('00:00') })).due;
  assert.equal(dueWithNeedsOwner.length, 1);
  assert.equal(dueWithNeedsOwner[0].ref, ref(13));

  const openMerged11 = child({
    ref: ref(11),
    closed: false,
    events: [ev('dispatch', T('00:01'), { ref: ref(11), session: 's11' })],
    pr: pr({ merged: true, merged_at: T('00:10'), draft: false }),
  });
  assert.deepEqual(reconcile(facts([openMerged11, running12, ready13], { at: T('00:30'), charter: limit2, charter_at: T('00:00') })).due, []);

  // 5) 名额从未满过（1 < max_parallel=2）：#11 关闭不重置 #13 的计时
  const neverFullClosed = child({
    ref: ref(11),
    closed: true,
    closed_at: T('00:10'),
    events: [ev('dispatch', T('00:01'), { ref: ref(11), session: 's11' })],
  });
  const neverFullDue = reconcile(facts([neverFullClosed, ready13], { at: T('00:15'), charter: limit2, charter_at: T('00:00') })).due;
  assert.equal(neverFullDue.length, 1);
  assert.ok(neverFullDue[0].key.includes(T('00:00')), `从未满额时应保持章程时间 00:00：${neverFullDue[0].key}`);
});

test('#188 回归3：新 Mivo 仓 readNewMivoMergeReady 内部 gh 读错或额度停读时，总 issue 进 skipped 不进 runs，正常 200 不受影响', () => {
  const newRepo = 'xindong/cindy-mivo-plugin';
  const label = 'mivo-review:merge-ready';
  const mivoCharter = toCharter({
    ...CHARTER,
    merge: { auto_request: true, bases: ['main', 'integration/*'] },
    acceptor_session: `${'b'.repeat(64)}::build-1`,
  });
  const eventsKey = `api repos/${newRepo}/issues/5/events?per_page=100&page=1`;
  const activityKey = `api repos/${newRepo}/activity?ref=refs%2Fheads%2Ffeature&per_page=100`;
  const prObj = {
    number: 5, state: 'open', draft: false,
    body: `任务 issue：${newRepo}#11\n合并顺序：无\n`,
    user: { login: 'PraiseZhu' },
    base: { ref: 'main' },
    head: { sha: H1, ref: 'feature', repo: { full_name: newRepo } },
    labels: [{ name: label }],
    created_at: T('00:10'), closed_at: null, merged_at: null,
  };
  const baseFixture = {
    [`api search/issues?q=${encodeURIComponent('is:issue is:open author:PraiseZhu label:总issue')}&per_page=100`]: {
      items: [listedIssue(newRepo, 10, { labels: [{ name: '总issue' }] })],
    },
    [`api search/issues?q=${encodeURIComponent('is:issue is:open author:PraiseZhu -label:总issue -label:子issue "批准执行章程" in:comments')}&per_page=100`]: { items: [] },
    [`api search/issues?q=${encodeURIComponent('is:issue is:closed author:PraiseZhu "批准执行章程" in:comments closed:>=2026-11-07')}&per_page=100`]: { items: [] },
    [`api repos/${newRepo}/issues/10`]: listedIssue(newRepo, 10, { labels: [{ name: '总issue' }] }),
    [`api repos/${newRepo}/issues/10/sub_issues?per_page=100`]: [listedIssue(newRepo, 11, { body: '## 依赖\n\n无\n' })],
    [`api repos/${newRepo}/issues/11`]: listedIssue(newRepo, 11, { body: '## 依赖\n\n无\n' }),
    [commentsKey(newRepo, 10)]: [{ id: 1, user: { login: 'PraiseZhu' }, created_at: T('00:00'), body: `<!-- approve-exec:charter v1 ${JSON.stringify(mivoCharter)} -->` }],
    [commentsKey(newRepo, 11)]: [{
      id: 2, user: { login: 'PraiseZhu' }, created_at: T('00:05'),
      body: `<!-- approve-exec:event v1 {"type":"dispatch","ref":"${newRepo}#11","pr":null,"head":null,"session":"s11","at":"${T('00:05')}","id":"d1"} -->`,
    }],
    [timelineKey(newRepo, 11)]: [{
      event: 'cross-referenced',
      source: { issue: { ...prObj, repository_url: `https://api.github.com/repos/${newRepo}`, pull_request: { merged_at: null } } },
    }],
    [`api repos/${newRepo}/pulls?state=open&per_page=100&page=1`]: [prObj],
    [`api repos/${newRepo}/pulls/5`]: prObj,
    [timelineKey(newRepo, 5)]: [
      { event: 'ready_for_review', created_at: T('00:20') },
      { event: 'labeled', created_at: T('01:00'), label: { name: label } },
    ],
    [`api repos/${newRepo}/pulls/5/commits?per_page=100&page=1`]: [{ sha: H1, commit: { committer: { date: T('00:15') }, message: 'c1' }, parents: [{}] }],
    [`api repos/${newRepo}/pulls/5/reviews?per_page=100&page=1`]: [],
    [`api repos/${newRepo}/commits/${H1}/check-runs?per_page=100`]: {
      total_count: 1,
      check_runs: [{ status: 'completed', conclusion: 'success', completed_at: T('00:25') }],
    },
    [eventsKey]: [{ event: 'labeled', label: { name: label }, actor: { login: 'praisebuild[bot]' }, created_at: T('01:00') }],
    [activityKey]: [{ after: H1, timestamp: T('00:30') }],
  };

  let failEndpoint = null;
  let failMessage = 'API rate limit exceeded';
  const gh = Object.assign((args) => {
    const key = args.join(' ');
    if (failEndpoint && key === failEndpoint) throw new Error(failMessage);
    assert.ok(Object.hasOwn(baseFixture, key), `missing ${key}`);
    return baseFixture[key];
  }, { __login: 'PraiseZhu', owner: 'xindong' });

  // 1) 正常 200：进入 runs 并产出 merge_queued 提醒
  const rOk = reconcileSearch({ gh, login: 'PraiseZhu', installationOwner: null, now: T('01:40') });
  assert.deepEqual(rOk.skipped, []);
  assert.equal(rOk.runs.length, 1);
  assert.match(rOk.runs[0].due[0].key, /merge_queued:/);

  // 2) events 读错（readNewMivoMergeReady 内部吞掉）：总 issue 必须进 skipped，不能进 runs 清门铃缓存
  failEndpoint = eventsKey;
  failMessage = 'API rate limit exceeded';
  const rEventsErr = reconcileSearch({ gh, login: 'PraiseZhu', installationOwner: null, now: T('01:55') });
  assert.deepEqual(rEventsErr.runs, []);
  assert.equal(rEventsErr.skipped.length, 1);
  assert.equal(rEventsErr.skipped[0].root, `${newRepo}#10`);
  assert.match(rEventsErr.skipped[0].reason, /API rate limit exceeded/);

  // 3) activity 额度停读（readNewMivoMergeReady 内部吞掉）：同样进 skipped 不进 runs
  failEndpoint = activityKey;
  failMessage = 'owner xindong 接近 GitHub core 额度预留线（200 次），停止读取';
  const rActivityErr = reconcileSearch({ gh, login: 'PraiseZhu', installationOwner: null, now: T('01:55') });
  assert.deepEqual(rActivityErr.runs, []);
  assert.equal(rActivityErr.skipped.length, 1);
  assert.equal(rActivityErr.skipped[0].root, `${newRepo}#10`);
  assert.match(rActivityErr.skipped[0].reason, /预留线/);

  // 4) 正常 200 但 activity 为空数组（合法业务结果，不是 gh 报错）：仍进 runs，不进 skipped
  failEndpoint = null;
  baseFixture[activityKey] = [];
  const rNormalEmpty = reconcileSearch({ gh, login: 'PraiseZhu', installationOwner: null, now: T('01:55') });
  assert.deepEqual(rNormalEmpty.skipped, []);
  assert.equal(rNormalEmpty.runs.length, 1);
  assert.equal(rNormalEmpty.runs[0].children[0].stage, 'in_review');
});

test('#188 回归4：子 issue 正文被 toSafeText 脱敏（[REDACTED]）或截断时改读原始正文解析依赖，不误判可派', () => {
  const redactedBody = `## 背景\n示例密钥 ${'sk'}-${'1234567890abcdef1234'}\n\n## 依赖\n\n等 #99 合进 main 再开工\n`;
  const longBody = `## 背景\n${'a'.repeat(4200)}\n\n## 依赖\n\n等 #99 合进 main 再开工\n`;
  const fixture = {
    [`api repos/${R}/pulls?state=open&per_page=100&page=1`]: [],
    [`api repos/${R}/issues/10`]: listedIssue(R, 10),
    [`api repos/${R}/issues/10/sub_issues?per_page=100`]: [
      listedIssue(R, 12, { body: redactedBody }),
      listedIssue(R, 13, { body: longBody }),
    ],
    [commentsKey(R, 10)]: [{ ...charterComment, created_at: T('00:00') }],
    [commentsKey(R, 12)]: [],
    [commentsKey(R, 13)]: [],
    [timelineKey(R, 12)]: [],
    [timelineKey(R, 13)]: [],
    [timelineKey(R, 99)]: [],
    [`api repos/${R}/issues/12`]: listedIssue(R, 12, { body: redactedBody }),
    [`api repos/${R}/issues/13`]: listedIssue(R, 13, { body: longBody }),
  };
  const gh = Object.assign((args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(fixture, key), `missing ${key}`);
    return fixture[key];
  }, { __login: 'lead-account', owner: 'lead-account' });

  const f = readFacts({ gh, rootRef: ref(10), now: T('00:20') });
  const c12 = f.children.find((c) => c.ref === ref(12));
  const c13 = f.children.find((c) => c.ref === ref(13));
  assert.equal(c12.deps.ready, false);
  assert.ok(c12.deps.blockers.some((b) => b.includes(`${R}#99`)), `脱敏正文应读原正文识别 #99 阻塞：${JSON.stringify(c12.deps)}`);
  assert.equal(c13.deps.ready, false);
  assert.ok(c13.deps.blockers.some((b) => b.includes(`${R}#99`)), `截断正文应读原正文识别 #99 阻塞：${JSON.stringify(c13.deps)}`);
  assert.deepEqual(reconcile(f).due, []);
});

test('#188 回归5：设了 APPROVE_EXEC_SELF_DEVICE 但 APPROVE_EXEC_RECONCILE_DEVICES 为空时，不漏读第三台设备的总 issue', () => {
  const devM3 = '1'.repeat(64);
  const devM4 = '2'.repeat(64);
  const dev3 = '3'.repeat(64);
  const charterOn = (dev) => toCharter({ ...CHARTER, lead_session: `${dev}::lead-1` });

  // 1) 纯函数：集合为空时退回读全部，第三台设备的总 issue 不会被两台同时跳过
  assert.equal(shouldReadRootOnThisDevice(charterOn(dev3), { selfDevice: devM3, reconcileDevices: [] }), true);
  assert.equal(shouldReadRootOnThisDevice(charterOn(dev3), { selfDevice: devM4, reconcileDevices: [] }), true);
  assert.equal(shouldReadRootOnThisDevice(charterOn(devM3), { selfDevice: devM4, reconcileDevices: [] }), true);

  // 2) CLI 路径：设了 APPROVE_EXEC_SELF_DEVICE 但未设 APPROVE_EXEC_RECONCILE_DEVICES，仍能读到第三台设备的总 issue
  const makeComment = (dev) => [{ id: 1, user: { login: 'lead-account' }, created_at: T('00:00'), body: `<!-- approve-exec:charter v1 ${JSON.stringify(charterOn(dev))} -->` }];
  const fixture = {
    'api rate_limit': { resources: { core: { remaining: 4000, reset: 1893456000 } } },
    [searchKey]: { items: [listedIssue(R, 10), listedIssue(R, 20), listedIssue(R, 30)] },
    [standaloneSearchKey]: { items: [] },
    [closedSearchKey]: { items: [] },
    [commentsKey(R, 10)]: makeComment(devM3),
    [commentsKey(R, 20)]: makeComment(devM4),
    [commentsKey(R, 30)]: makeComment(dev3),
    [`api repos/${R}/issues/10/sub_issues?per_page=100`]: [],
    [`api repos/${R}/issues/20/sub_issues?per_page=100`]: [],
    [`api repos/${R}/issues/30/sub_issues?per_page=100`]: [],
    [timelineKey(R, 10)]: [],
    [timelineKey(R, 20)]: [],
    [timelineKey(R, 30)]: [],
  };
  const fixtureFile = join(mkdtempSync(join(tmpdir(), 'reconcile-reg5-')), 'fixture.json');
  writeFileSync(fixtureFile, JSON.stringify(fixture));

  for (const selfDevice of [devM3, devM4]) {
    const env = { ...process.env, APPROVE_EXEC_SELF_DEVICE: selfDevice, APPROVE_EXEC_OWNER: 'lead-account' };
    delete env.APPROVE_EXEC_RECONCILE_DEVICES;
    const run = spawnSync(process.execPath, [CLI, '--roots-from-search', '--now', T('02:00'), '--gh-fixture', fixtureFile], {
      encoding: 'utf8',
      env,
    });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.deepEqual(out.runs.map((r) => r.root), [ref(10), ref(20), ref(30)]);
    assert.deepEqual(out.other_device_roots, []);
  }
});

test('#229 验收修复：对账认 needs_ui_confirm，未确认界面稿不出 not_started wake_lead，确认后或不受关卡管照旧出', () => {
  const charterComment = {
    id: 1,
    user: { login: 'PraiseZhu' },
    created_at: T('00:00'),
    body: `批准执行章程\n\n<!-- approve-exec:charter v1 ${JSON.stringify(CHARTER)} -->`,
  };
  const makeChildIssue = (number, { author = 'PraiseZhu', tierLine = '交互', mockup = '' } = {}) => ({
    number,
    title: `[子] 任务 ${number}`,
    state: 'open',
    user: { login: author },
    created_at: T('00:00'),
    closed_at: null,
    repository_url: `https://api.github.com/repos/${R}`,
    body: [
      '## 依赖',
      '无，随时可开工',
      '',
      '## 界面与交互预期',
      tierLine,
      ...(mockup ? ['', '## 界面稿', mockup] : []),
    ].join('\n'),
  });
  const v2Mockup = [
    '当前版本：v2 · https://demo.example.invalid/#/acme/app/issue-12/v2',
    '请确认：',
    '- 按钮排布',
  ].join('\n');

  const sub11Missing = makeChildIssue(11, { tierLine: '交互', mockup: '' });
  const sub12OnlyV1 = makeChildIssue(12, { tierLine: '交互', mockup: v2Mockup });
  const sub13ConfirmedV2 = makeChildIssue(13, { tierLine: '交互', mockup: v2Mockup });
  const sub14NoneTier = makeChildIssue(14, { tierLine: '不涉及：纯逻辑', mockup: '' });
  const sub15OtherAuthor = makeChildIssue(15, { author: 'collaborator', tierLine: '交互', mockup: '' });
  const sub16JustConfirmed = makeChildIssue(16, { tierLine: '样式', mockup: v2Mockup });

  const fixture = {
    [`api repos/${R}/issues/10`]: {
      number: 10,
      title: '[总] 界面稿对账测试',
      state: 'open',
      user: { login: 'PraiseZhu' },
      created_at: T('00:00'),
      closed_at: null,
      repository_url: `https://api.github.com/repos/${R}`,
      body: '总 issue',
    },
    [`api repos/${R}/issues/10/sub_issues?per_page=100`]: [
      sub11Missing,
      sub12OnlyV1,
      sub13ConfirmedV2,
      sub14NoneTier,
      sub15OtherAuthor,
      sub16JustConfirmed,
    ],
    [`api repos/${R}/issues/10/comments?per_page=100&page=1`]: [charterComment],
    [`api repos/${R}/issues/11/comments?per_page=100&page=1`]: [],
    [`api repos/${R}/issues/12/comments?per_page=100&page=1`]: [
      { id: 121, user: { login: 'PraiseZhu' }, created_at: T('00:02'), body: '确认 v1' },
    ],
    [`api repos/${R}/issues/13/comments?per_page=100&page=1`]: [
      { id: 131, user: { login: 'PraiseZhu' }, created_at: T('00:02'), body: '确认 v2' },
    ],
    [`api repos/${R}/issues/14/comments?per_page=100&page=1`]: [],
    [`api repos/${R}/issues/15/comments?per_page=100&page=1`]: [],
    [`api repos/${R}/issues/16/comments?per_page=100&page=1`]: [
      { id: 161, user: { login: 'PraiseZhu' }, created_at: T('00:25'), body: '确认 v2' },
    ],
    [`api repos/${R}/issues/11/timeline?per_page=100&page=1`]: [],
    [`api repos/${R}/issues/12/timeline?per_page=100&page=1`]: [],
    [`api repos/${R}/issues/13/timeline?per_page=100&page=1`]: [],
    [`api repos/${R}/issues/14/timeline?per_page=100&page=1`]: [],
    [`api repos/${R}/issues/15/timeline?per_page=100&page=1`]: [],
    [`api repos/${R}/issues/16/timeline?per_page=100&page=1`]: [],
  };
  const gh = Object.assign((args) => {
    const key = args.join(' ');
    assert.ok(Object.hasOwn(fixture, key), `missing ${key}`);
    return fixture[key];
  }, { __login: 'PraiseZhu', owner: 'PraiseZhu' });

  // T('00:30')：距章程 30 分钟（> 15 分钟期限）；#16 在 00:25 刚确认（仅 5 分钟）
  const f = readFacts({ gh, rootRef: ref(10), now: T('00:30') });
  const out = reconcile(f);
  const wakeRefs = out.due.filter((d) => d.action === 'wake_lead').map((d) => d.ref);

  assert.equal(wakeRefs.includes(ref(11)), false, '① 交互档缺稿不出 wake_lead');
  assert.equal(wakeRefs.includes(ref(12)), false, '② 稿 v2 只有确认 v1 不出 wake_lead');
  assert.equal(wakeRefs.includes(ref(13)), true, '③ PraiseZhu 确认 v2 满 15 分钟照旧出 wake_lead');
  assert.equal(wakeRefs.includes(ref(14)), true, '④ 不涉及档照旧出 wake_lead');
  assert.equal(wakeRefs.includes(ref(15)), true, '⑤ 作者不是 PraiseZhu 照旧出 wake_lead');
  assert.equal(wakeRefs.includes(ref(16)), false, '刚确认不满 15 分钟从确认时间起算，不提前误报');
  assert.equal(f.children.find((c) => c.ref === ref(11)).ui_confirm?.reason, '缺界面稿');
  assert.equal(f.children.find((c) => c.ref === ref(12)).ui_confirm?.reason, '等确认 v2');

  // 到 T('00:40')：#16 确认已满 15 分钟，应出 wake_lead；#11、#12 仍不出
  const later = reconcile(readFacts({ gh, rootRef: ref(10), now: T('00:40') }));
  const laterWakeRefs = later.due.filter((d) => d.action === 'wake_lead').map((d) => d.ref);
  assert.equal(laterWakeRefs.includes(ref(16)), true, '确认满 15 分钟后出 wake_lead');
  assert.equal(laterWakeRefs.includes(ref(11)), false);
  assert.equal(laterWakeRefs.includes(ref(12)), false);
});

test('#261 SC2：对账在「先合」依赖未合时不产生 request_merge，合入后下一轮产生；未开工子 issue 不挡派发', () => {
  const repo = 'PraiseZhu/app';
  const r = (n) => `${repo}#${n}`;
  const mark = (payload) => `x\n\n<!-- approve-exec:event v1 ${JSON.stringify(payload)} -->`;
  const mergedAt = T('01:10');
  let bMerged = false;

  const sub11 = {
    number: 11, title: '[子1/3] 先合上游', state: 'open', state_reason: null,
    user: { login: 'PraiseZhu' }, created_at: T('00:00'), closed_at: null,
    repository_url: `https://api.github.com/repos/${repo}`,
    body: '## 依赖\n\n无\n',
  };
  const sub12 = {
    number: 12, title: '[子2/3] 等先合再合', state: 'open', state_reason: null,
    user: { login: 'PraiseZhu' }, created_at: T('00:00'), closed_at: null,
    repository_url: `https://api.github.com/repos/${repo}`,
    body: '## 依赖\n\n#11 先合\n',
  };
  const sub13 = {
    number: 13, title: '[子3/3] 未开工但只写了先合', state: 'open', state_reason: null,
    user: { login: 'PraiseZhu' }, created_at: T('00:00'), closed_at: null,
    repository_url: `https://api.github.com/repos/${repo}`,
    body: '## 依赖\n\n#11 先合\n',
  };
  const pr5 = {
    number: 5, title: 'feat: sub12', state: 'open', draft: false,
    user: { login: 'PraiseZhu' }, body: `任务 issue：${r(12)}\n`,
    base: { ref: 'main' }, head: { sha: H1, ref: 'feat/12' },
    created_at: T('00:20'), closed_at: null, merged_at: null, labels: [],
  };

  const gh = Object.assign((args) => {
    const key = args.join(' ');
    if (key === `api repos/${repo}/issues/11/timeline?per_page=100&page=1`) {
      return bMerged
        ? [{
          event: 'cross-referenced',
          source: {
            issue: {
              number: 4,
              repository_url: `https://api.github.com/repos/${repo}`,
              body: `任务 issue：${r(11)}`,
              pull_request: { merged_at: mergedAt },
            },
          },
        }]
        : [];
    }
    const fixture = {
      [`api repos/${repo}/issues/10`]: {
        number: 10, title: '[总] 先合依赖对账', state: 'open', state_reason: null,
        user: { login: 'PraiseZhu' }, created_at: T('00:00'), closed_at: null,
        repository_url: `https://api.github.com/repos/${repo}`, body: '总 issue',
      },
      [`api repos/${repo}/issues/10/sub_issues?per_page=100`]: [sub11, sub12, sub13],
      [`api repos/${repo}/issues/10/comments?per_page=100&page=1`]: [
        { id: 1, user: { login: 'PraiseZhu' }, created_at: T('00:00'), body: `<!-- approve-exec:charter v1 ${JSON.stringify(CHARTER)} -->` },
      ],
      [`api repos/${repo}/issues/11/comments?per_page=100&page=1`]: [
        { id: 2, user: { login: 'PraiseZhu' }, created_at: T('00:05'), body: mark({ type: 'dispatch', ref: r(11), session: 's11', at: T('00:05'), id: 'd11' }) },
      ],
      [`api repos/${repo}/issues/12/comments?per_page=100&page=1`]: [
        { id: 3, user: { login: 'PraiseZhu' }, created_at: T('00:10'), body: mark({ type: 'dispatch', ref: r(12), session: 's12', at: T('00:10'), id: 'd12' }) },
        { id: 4, user: { login: 'PraiseZhu' }, created_at: T('01:00'), body: mark({ type: 'verdict_pass', ref: r(12), pr: 5, head: H1, at: T('01:00'), id: 'v12' }) },
      ],
      [`api repos/${repo}/issues/13/comments?per_page=100&page=1`]: [],
      [`api repos/${repo}/issues/12/timeline?per_page=100&page=1`]: [{
        event: 'cross-referenced',
        created_at: T('00:20'),
        source: { issue: { number: 5, pull_request: {}, repository_url: `https://api.github.com/repos/${repo}` } },
      }],
      [`api repos/${repo}/issues/13/timeline?per_page=100&page=1`]: [],
      [`api repos/${repo}/pulls/4`]: {
        number: 4, title: 'feat: sub11', state: 'closed', draft: false,
        user: { login: 'PraiseZhu' }, body: `任务 issue：${r(11)}\n`,
        base: { ref: 'main' }, head: { sha: H1, ref: 'feat/11' },
        created_at: T('00:10'), closed_at: mergedAt, merged_at: mergedAt, labels: [],
      },
      [`api repos/${repo}/issues/4/timeline?per_page=100&page=1`]: [
        { event: 'merged', created_at: mergedAt },
      ],
      [`api repos/${repo}/pulls/4/commits?per_page=100&page=1`]: [
        { sha: H1, parents: [{}], commit: { committer: { date: T('00:20') }, message: 'feat: sub11' } },
      ],
      [`api repos/${repo}/pulls/4/reviews?per_page=100&page=1`]: [],
      [`api repos/${repo}/pulls/5`]: pr5,
      [`api repos/${repo}/issues/5/timeline?per_page=100&page=1`]: [
        { event: 'ready_for_review', created_at: T('01:05') },
      ],
      [`api repos/${repo}/pulls/5/commits?per_page=100&page=1`]: [
        { sha: H1, parents: [{}], commit: { committer: { date: T('00:30') }, message: 'feat: sub12' } },
      ],
      [`api repos/${repo}/pulls/5/reviews?per_page=100&page=1`]: [],
      [`api repos/${repo}/commits/${H1}/check-runs?per_page=100`]: {
        total_count: 1,
        check_runs: [{ status: 'completed', conclusion: 'success', completed_at: T('01:02') }],
      },
      [`api repos/${repo}/commits/${H1}/status`]: { total_count: 0, state: 'pending', statuses: [] },
      [`api repos/${repo}/issues/12`]: sub12,
    };
    assert.ok(Object.hasOwn(fixture, key), `missing ${key}`);
    return fixture[key];
  }, { __login: 'PraiseZhu', owner: 'PraiseZhu' });

  // 1) #11 未合入：#12 阻塞在 merge_blockers，本轮不产生 request_merge；#13（未开工）仍可派发
  const factsBlocked = readFacts({ gh, rootRef: r(10), now: T('01:20') });
  const c12Blocked = factsBlocked.children.find((c) => c.ref === r(12));
  const c13Blocked = factsBlocked.children.find((c) => c.ref === r(13));
  assert.deepEqual(c12Blocked.pr.merge_blockers, [`issue ${r(11)}`]);
  assert.equal(c13Blocked.deps?.ready, true, '未开工子 issue 的「先合」依赖不应阻塞派发');
  const dueBlocked = reconcile(factsBlocked).due;
  assert.equal(dueBlocked.some((d) => d.ref === r(12) && d.action === 'request_merge'), false);
  assert.equal(dueBlocked.some((d) => d.ref === r(13) && d.action === 'wake_lead'), true);

  // 2) #11 合入后的下一轮：#12 不再阻塞，产生 request_merge
  bMerged = true;
  const factsUnblocked = readFacts({ gh, rootRef: r(10), now: T('01:25') });
  const c12Unblocked = factsUnblocked.children.find((c) => c.ref === r(12));
  assert.deepEqual(c12Unblocked.pr.merge_blockers, []);
  const dueUnblocked = reconcile(factsUnblocked).due;
  assert.deepEqual(
    dueUnblocked.filter((d) => d.ref === r(12)).map((d) => [d.ref, d.action, d.target]),
    [[r(12), 'request_merge', 'lead']],
  );
});

test('#295 SC1/SC2：公开仓运行报告不含编号，对账解析同时兼容新写法与旧写法并支持按设备跳过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reconcile-295-'));
  const m3Dev = '1'.repeat(64);
  const m4Dev = '2'.repeat(64);
  const leadUuid = '11111111-2222-4333-8444-555555555555';
  const childUuid = '22222222-3333-4444-8555-666666666666';
  const buildUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const localValuesPath = join(dir, 'local-values.json');
  const dbPath = join(dir, 'cindy-test.db');
  writeFileSync(localValuesPath, JSON.stringify({
    device_ids: { m3max: m3Dev, 'm4-pro': m4Dev },
    session_ids: { build: buildUuid },
  }));
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, created_at INTEGER, orca_role TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
  `);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(leadUuid, 'active', 1000, null);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('m1', leadUuid, 'user', '批准执行 PraiseZhu/ai-workspace#10', 1000);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(childUuid, 'active', 2000, null);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('m2', childUuid, 'user', '批准执行开工：PraiseZhu/ai-workspace#11「测试」', 2000);
  db.close();

  const prevVals = process.env.AI_WORKSPACE_LOCAL_VALUES;
  const prevStore = process.env.APPROVE_EXEC_SESSION_REF_STORE;
  const prevDb = process.env.APPROVE_EXEC_CINDY_DB;
  const prevSsh = process.env.APPROVE_EXEC_DISABLE_REMOTE_SSH;
  process.env.AI_WORKSPACE_LOCAL_VALUES = localValuesPath;
  process.env.APPROVE_EXEC_SESSION_REF_STORE = '';
  process.env.APPROVE_EXEC_CINDY_DB = dbPath;
  process.env.APPROVE_EXEC_DISABLE_REMOTE_SSH = '1';
  try {
    const pubRoot = 'PraiseZhu/ai-workspace#10';
    const pubChild = 'PraiseZhu/ai-workspace#11';
    const newFormatData = {
      login: 'PraiseZhu',
      captured_at: T('02:00'),
      root: {
        ref: pubRoot,
        state: 'open',
        comments: [{
          id: 1,
          user: 'PraiseZhu',
          created_at: T('00:00'),
          body: `批准执行章程：2026-12-17\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
            schema: 'approve-exec/charter@1',
            merge: { auto_request: true, bases: ['main'] },
            conflict: { same_file: 'serial' },
            prereview: 'feature',
            early_start: true,
            max_parallel: 4,
            manual_test: '用户',
            user_words: '批准执行',
            lead_session: `local:m3max@${pubRoot}`,
            acceptor_session: 'local:build',
          })} -->`,
        }],
      },
      children: [{
        ref: pubChild,
        closed_at: null,
        comments: [{
          id: 2,
          user: 'PraiseZhu',
          created_at: T('00:10'),
          body: `批准执行派发：2026-12-17 ${pubChild} → 本地会话 #1（测试丨1217）\n\n<!-- approve-exec:event v1 ${JSON.stringify({
            type: 'dispatch',
            ref: pubChild,
            pr: null,
            head: null,
            session: 'local:1',
            at: T('00:10'),
            id: '0123456789abcdef',
          })} -->`,
        }],
      }],
      prs: [],
    };

    const newFacts = toFacts(newFormatData, T('02:00'));
    assert.equal(newFacts.charter.lead_session, `${m3Dev}::${leadUuid}`);
    assert.equal(newFacts.charter.acceptor_session, `${m4Dev}::${buildUuid}`);
    assert.equal(newFacts.children[0].events[0].session, childUuid);
    const stageNew = selectStage(newFacts.children[0], pubRoot, newFacts.charter);
    assert.equal(stageNew.stage, 'in_dev');
    assert.equal(stageNew.session, childUuid);
    assert.equal(shouldReadRootOnThisDevice(newFacts.charter, { selfDevice: m3Dev, reconcileDevices: [m3Dev, m4Dev] }), true);
    assert.equal(shouldReadRootOnThisDevice(newFacts.charter, { selfDevice: m4Dev, reconcileDevices: [m3Dev, m4Dev] }), false);

    // 公开仓运行报告正文不含 64 位十六进制或 UUID
    const pubReport = toReport(newFacts);
    assert.equal(/[0-9a-f]{64}/i.test(pubReport.markdown), false);
    assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(pubReport.markdown), false);
    assert.match(pubReport.markdown, /本 run 会话：2 个（公开仓不列编号）/);

    // 泛型 repo_public: true 独立测试（使用未脱敏的短会话 ID 夹具，不含 __redacted 或 local:<n>，确保不靠其他分支掩盖）
    const unredactedFacts = {
      root: 'acme/open-repo#10',
      at: T('02:00'),
      charter: toCharter({
        merge: { auto_request: true, bases: ['main'] },
        conflict: { same_file: 'serial' },
        prereview: 'feature',
        early_start: true,
        max_parallel: 4,
        manual_test: '用户',
        user_words: '批准执行',
        lead_session: `${m3Dev}::lead-short`,
      }),
      children: [{
        ref: 'acme/open-repo#11',
        events: [{ type: 'dispatch', ref: 'acme/open-repo#11', session: 'exec-short', at: T('00:10') }],
        pr: null,
      }],
      notes: [],
    };
    const genericPubReport = toReport({ ...unredactedFacts, repo_public: true });
    assert.match(genericPubReport.markdown, /本 run 会话：2 个（公开仓不列编号）/);
    assert.doesNotMatch(genericPubReport.markdown, /lead-short|exec-short/);
    const genericPrivReport = toReport({ ...unredactedFacts, repo_public: false });
    assert.match(genericPrivReport.markdown, /本 run 会话 ID：lead-short、exec-short/);

    // 非白名单公开仓带旧格式 UUID 评论跑 toReport（未显式传 repo_public）同样不泄露 UUID
    const unknownPubLegacyFacts = {
      root: 'acme/open-tool#10',
      at: T('02:00'),
      charter: toCharter({
        merge: { auto_request: true, bases: ['main'] },
        conflict: { same_file: 'serial' },
        prereview: 'feature',
        early_start: true,
        max_parallel: 4,
        manual_test: '用户',
        user_words: '批准执行',
        lead_session: `${m3Dev}::${leadUuid}`,
      }),
      children: [{
        ref: 'acme/open-tool#11',
        events: [{ type: 'dispatch', ref: 'acme/open-tool#11', session: childUuid, at: T('00:10') }],
        pr: null,
      }],
      notes: [],
    };
    const unknownPubReport = toReport(unknownPubLegacyFacts);
    assert.equal(/[0-9a-f]{64}/i.test(unknownPubReport.markdown), false);
    assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(unknownPubReport.markdown), false);
    assert.match(unknownPubReport.markdown, /本 run 会话：2 个（公开仓不列编号）/);

    // P1-3 回归：非对账机（m1-max）由对账集合第一台（m3max）兜底时，不伪造 unresolved-remote / skip-peer-reconcile
    const m1Dev = '3'.repeat(64);
    writeFileSync(localValuesPath, JSON.stringify({
      device_ids: { m3max: m3Dev, 'm4-pro': m4Dev, 'm1-max': m1Dev },
      session_ids: { build: buildUuid },
    }));
    const prevSelf = process.env.APPROVE_EXEC_SELF_DEVICE;
    const prevRecDevs = process.env.APPROVE_EXEC_RECONCILE_DEVICES;
    try {
      process.env.APPROVE_EXEC_SELF_DEVICE = m3Dev;
      process.env.APPROVE_EXEC_RECONCILE_DEVICES = `${m3Dev},${m4Dev}`;
      // (a) 另一台在册对账机 m4-pro：跳过占位且 shouldReadRootOnThisDevice 返回 false
      const m4CommentData = {
        ...newFormatData,
        root: {
          ...newFormatData.root,
          comments: [{
            id: 1,
            user: 'PraiseZhu',
            created_at: T('00:00'),
            body: `批准执行章程：2026-12-17\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
              schema: 'approve-exec/charter@1',
              merge: { auto_request: true, bases: ['main'] },
              conflict: { same_file: 'serial' },
              prereview: 'feature',
              early_start: true,
              max_parallel: 4,
              manual_test: '用户',
              user_words: '批准执行',
              lead_session: `local:m4-pro@${pubRoot}`,
              acceptor_session: 'local:build',
            })} -->`,
          }],
        },
      };
      const m4Facts = toFacts(m4CommentData, T('02:00'));
      assert.equal(shouldReadRootOnThisDevice(m4Facts.charter, { selfDevice: m3Dev, reconcileDevices: [m3Dev, m4Dev] }), false);

      // (b) 非对账机 m1-max，本机是 reconcileDevices[0] 兜底方：不得伪造 unresolved-remote / skip-peer-reconcile
      const m1CommentData = {
        ...newFormatData,
        root: {
          ...newFormatData.root,
          comments: [{
            id: 1,
            user: 'PraiseZhu',
            created_at: T('00:00'),
            body: `批准执行章程：2026-12-17\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
              schema: 'approve-exec/charter@1',
              merge: { auto_request: true, bases: ['main'] },
              conflict: { same_file: 'serial' },
              prereview: 'feature',
              early_start: true,
              max_parallel: 4,
              manual_test: '用户',
              user_words: '批准执行',
              lead_session: `local:m1-max@${pubRoot}`,
              acceptor_session: 'local:build',
            })} -->`,
          }],
        },
      };
      const m1Facts = toFacts(m1CommentData, T('02:00'));
      assert.equal(String(m1Facts.charter.lead_session).includes('unresolved-remote'), false);
      assert.equal(String(m1Facts.charter.lead_session).includes('skip-peer-reconcile'), false);
    } finally {
      if (prevSelf === undefined) delete process.env.APPROVE_EXEC_SELF_DEVICE;
      else process.env.APPROVE_EXEC_SELF_DEVICE = prevSelf;
      if (prevRecDevs === undefined) delete process.env.APPROVE_EXEC_RECONCILE_DEVICES;
      else process.env.APPROVE_EXEC_RECONCILE_DEVICES = prevRecDevs;
    }

    // 旧写法（含手写首行无标记）在同一函数下照常解析
    const legacyData = {
      ...newFormatData,
      root: {
        ...newFormatData.root,
        comments: [{
          id: 1,
          user: 'PraiseZhu',
          created_at: T('00:00'),
          body: `批准执行章程：2026-12-10\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
            schema: 'approve-exec/charter@1',
            merge: { auto_request: true, bases: ['main'] },
            conflict: { same_file: 'serial' },
            prereview: 'feature',
            early_start: true,
            max_parallel: 4,
            manual_test: '用户',
            user_words: '批准执行',
            lead_session: `${m3Dev}::${leadUuid}`,
            acceptor_session: `${m4Dev}::${buildUuid}`,
          })} -->`,
        }],
      },
      children: [{
        ref: pubChild,
        closed_at: null,
        comments: [{
          id: 2,
          user: 'PraiseZhu',
          created_at: T('00:10'),
          body: `批准执行派发：2026-12-10 ${pubChild} → 会话 ${childUuid}（旧派发丨1210）`,
        }],
      }],
    };
    const legacyFacts = toFacts(legacyData, T('02:00'));
    assert.equal(legacyFacts.charter.lead_session, `${m3Dev}::${leadUuid}`);
    assert.equal(selectStage(legacyFacts.children[0], pubRoot, legacyFacts.charter).session, childUuid);
  } finally {
    if (prevVals === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevVals;
    if (prevStore === undefined) delete process.env.APPROVE_EXEC_SESSION_REF_STORE;
    else process.env.APPROVE_EXEC_SESSION_REF_STORE = prevStore;
    if (prevDb === undefined) delete process.env.APPROVE_EXEC_CINDY_DB;
    else process.env.APPROVE_EXEC_CINDY_DB = prevDb;
    if (prevSsh === undefined) delete process.env.APPROVE_EXEC_DISABLE_REMOTE_SSH;
    else process.env.APPROVE_EXEC_DISABLE_REMOTE_SSH = prevSsh;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#315 SC1/SC2：direct 独立 issue 关闭（或 PR 合并）满 30 分钟未交接时产出 wake_owner，有交接或 BUILD 验收评论后不再产出，同一次关闭 key 相同', () => {
  const evMark = (e) => `<!-- approve-exec:event v1 ${JSON.stringify(e)} -->`;
  const directCharter = toCharter({ ...CHARTER, mode: 'direct' });
  const closedAt = T('03:00');
  const mergedPr = pr({ number: 299, draft: false, merged: true, merged_at: closedAt });
  const directChild = child({
    ref: ref(10),
    closed: true,
    closed_at: closedAt,
    events: [ev('dispatch', T('00:00'), { ref: ref(10), session: 's10' })],
    pr: mergedPr,
  });

  // SC1: T + 29 分钟 due 为空
  assert.deepEqual(
    reconcile(facts([directChild], {
      at: T('03:29'),
      charter: directCharter,
      root_closed: true,
      root_closed_at: closedAt,
    })).due,
    [],
  );

  // SC1: T + 31 分钟 due 恰好 1 条：wake_owner / owner / reason 含「交接验收」
  const due31 = reconcile(facts([directChild], {
    at: T('03:31'),
    charter: directCharter,
    root_closed: true,
    root_closed_at: closedAt,
  })).due;
  assert.equal(due31.length, 1);
  assert.equal(due31[0].ref, ref(10));
  assert.equal(due31[0].action, 'wake_owner');
  assert.equal(due31[0].target, 'owner');
  assert.match(due31[0].reason, /交接验收/);
  assert.ok(due31[0].key.includes(closedAt), `key 应含关闭时间：${due31[0].key}`);

  // SC2: 连续两轮都满足 SC1 条件时，两轮的 key 相同（同一次关闭只叫一次）
  const due45 = reconcile(facts([directChild], {
    at: T('03:45'),
    charter: directCharter,
    root_closed: true,
    root_closed_at: closedAt,
  })).due;
  assert.equal(due45.length, 1);
  assert.equal(due45[0].key, due31[0].key);

  // SC2: T + 10 分钟有「[批准执行] 交接验收」评论，T + 60 分钟 due 为空
  const replayBase = (extraComments = []) => ({
    login: 'lead-account',
    root: {
      ref: ref(10),
      state: 'closed',
      state_reason: 'completed',
      closed_at: closedAt,
      comments: [
        { id: 1, user: 'praisebuild[bot]', created_at: T('00:00'), body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(directCharter)} -->` },
        ...extraComments,
      ],
    },
    children: [{
      ref: ref(10),
      state: 'closed',
      state_reason: 'completed',
      closed_at: closedAt,
      comments: [
        { id: 2, user: 'praisebuild[bot]', created_at: T('00:01'), body: evMark({ type: 'dispatch', ref: ref(10), session: 's10', at: T('00:01'), id: 'd10' }) },
      ],
    }],
    prs: [{
      repo: R,
      number: 299,
      task_ref: ref(10),
      state: 'closed',
      draft: false,
      base: 'main',
      head_sha: H1,
      created_at: T('00:20'),
      closed_at: closedAt,
      merged_at: closedAt,
      events: [{ event: 'merged', at: closedAt }],
      commits: [{ sha: H1, at: T('00:30') }],
      reviews: [],
    }],
  });

  const withHandoff = toFacts(replayBase([
    { id: 3, user: 'lead-account', created_at: T('03:10'), body: '[批准执行] 交接验收 · 第 1 次\n\n完成收尾' },
  ]), T('04:00'));
  assert.equal(withHandoff.handoff_at, T('03:10'));
  assert.deepEqual(reconcile(withHandoff).due, []);

  // SC2: T + 10 分钟有「[BUILD] 总 issue 验收」评论，T + 60 分钟 due 为空
  const withBuildAccept = toFacts(replayBase([
    { id: 4, user: 'praisebuild[bot]', created_at: T('03:10'), body: '[BUILD] 总 issue 验收 · 第 1 次：通过\n- SC1 通过：ok' },
  ]), T('04:00'));
  assert.equal(withBuildAccept.build_accept_at, T('03:10'));
  assert.deepEqual(reconcile(withBuildAccept).due, []);
  assert.equal(selectBuildAcceptAt([{ id: 4, user: { login: 'outsider' }, created_at: T('03:10'), body: '[BUILD] 总 issue 验收 · 第 1 次：通过' }], 'lead-account'), null);

  // 边界1：PR 已合并但 issue 未关闭，满 30 分钟照常叫醒执行会话
  const openMergedChild = child({
    ref: ref(10),
    closed: false,
    closed_at: null,
    events: [ev('dispatch', T('00:00'), { ref: ref(10), session: 's10' })],
    pr: mergedPr,
  });
  const dueOpenMerged = reconcile(facts([openMergedChild], {
    at: T('03:31'),
    charter: directCharter,
    root_closed: false,
  })).due;
  assert.equal(dueOpenMerged.length, 1);
  assert.equal(dueOpenMerged[0].action, 'wake_owner');
  assert.equal(dueOpenMerged[0].target, 'owner');
  assert.match(dueOpenMerged[0].reason, /交接验收/);

  // 边界2：issue 关成 not_planned 且无已合并 PR，不误叫醒
  const cancelledFacts = toFacts({
    ...replayBase(),
    root: { ...replayBase().root, state_reason: 'not_planned' },
    children: [{ ...replayBase().children[0], state_reason: 'not_planned' }],
    prs: [],
  }, T('04:00'));
  assert.deepEqual(reconcile(cancelledFacts).due, []);

  // 边界3：BUILD 先发「通过」或「待人工手测」验收评论、随后关闭 issue（accept.mjs 顺序）不误叫醒；
  // 但之前「不通过」退回后重新合入关闭、未再交接仍会叫醒
  const acceptThenClose = toFacts({
    ...replayBase([
      { id: 5, user: 'praisebuild[bot]', created_at: '2026-11-14T02:59:58Z', body: '[BUILD] 总 issue 验收 · 第 1 次：通过\n- SC1 通过：ok' },
    ]),
    prs: [],
  }, T('04:00'));
  assert.deepEqual(reconcile(acceptThenClose).due, []);

  const rejectedThenClosed = toFacts(replayBase([
    { id: 6, user: 'praisebuild[bot]', created_at: T('01:00'), body: '[BUILD] 总 issue 验收 · 第 1 次：不通过\n- SC1 不通过：补测' },
  ]), T('03:31'));
  assert.equal(reconcile(rejectedThenClosed).due.length, 1);
  assert.equal(reconcile(rejectedThenClosed).due[0].action, 'wake_owner');
});

test('#315 SC3：searchRoots 只带回 7 天内关闭的带章程 issue，排除 8 天前关闭；已关闭总 issue 不触发开发规则', () => {
  const evMark = (e) => `<!-- approve-exec:event v1 ${JSON.stringify(e)} -->`;
  const now = '2026-11-14T12:00:00Z';
  const directCharter = toCharter({ ...CHARTER, mode: 'direct' });
  const leadCharter = toCharter({ ...CHARTER, mode: 'lead' });
  const closedWithin7d = '2026-11-14T11:00:00Z'; // 1 小时前关闭
  const closed8dAgo = '2026-11-06T11:59:00Z'; // 超过 7 天前关闭

  const openRootQ = `api search/issues?q=${encodeURIComponent('is:issue is:open author:lead-account label:总issue')}&per_page=100`;
  const openStandaloneQ = `api search/issues?q=${encodeURIComponent('is:issue is:open author:lead-account -label:总issue -label:子issue "批准执行章程" in:comments')}&per_page=100`;
  const closed7dQ = `api search/issues?q=${encodeURIComponent('is:issue is:closed author:lead-account "批准执行章程" in:comments closed:>=2026-11-07')}&per_page=100`;

  const calls = [];
  const fixture = {
    [openRootQ]: { items: [] },
    [openStandaloneQ]: { items: [] },
    [closed7dQ]: {
      items: [
        listedIssue(R, 301, { state: 'closed', state_reason: 'completed', closed_at: closedWithin7d, labels: [] }),
        listedIssue(R, 302, { state: 'closed', state_reason: 'completed', closed_at: closed8dAgo, labels: [] }),
        listedIssue(R, 303, { state: 'closed', state_reason: 'completed', closed_at: closedWithin7d, labels: [{ name: '总issue' }] }),
        listedIssue(R, 304, { state: 'closed', state_reason: 'completed', closed_at: closedWithin7d, labels: [] }),
        listedIssue(R, 305, { state: 'closed', state_reason: 'completed', closed_at: closedWithin7d, labels: [] }),
      ],
    },
    [commentsKey(R, 301)]: [
      { id: 1, user: { login: 'praisebuild[bot]' }, created_at: '2026-11-14T08:00:00Z', body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(directCharter)} -->` },
      { id: 2, user: { login: 'praisebuild[bot]' }, created_at: '2026-11-14T08:01:00Z', body: evMark({ type: 'dispatch', ref: ref(301), session: 's301', at: '2026-11-14T08:01:00Z', id: 'd301' }) },
    ],
    [commentsKey(R, 303)]: [
      { id: 3, user: { login: 'praisebuild[bot]' }, created_at: '2026-11-14T08:00:00Z', body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(leadCharter)} -->` },
    ],
    // P2-1 回归：已交接/结单的 7 天内关闭 direct 单（due 为空）不得进入 runs 污染 watch-list
    [commentsKey(R, 304)]: [
      { id: 4, user: { login: 'praisebuild[bot]' }, created_at: '2026-11-14T08:00:00Z', body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(directCharter)} -->` },
      { id: 5, user: { login: 'praisebuild[bot]' }, created_at: '2026-11-14T08:01:00Z', body: evMark({ type: 'dispatch', ref: ref(304), session: 's304', at: '2026-11-14T08:01:00Z', id: 'd304' }) },
      { id: 6, user: { login: 'lead-account' }, created_at: '2026-11-14T11:10:00Z', body: '[批准执行] 交接验收 · 第 1 次\n\n已完成' },
    ],
    // P2-2 回归：此前「待人工手测」后同一会话补提 prereview 并合入自动关单（无新章程/dispatch/不通过），线上闭单路径仍须叫醒
    [commentsKey(R, 305)]: [
      { id: 7, user: { login: 'praisebuild[bot]' }, created_at: '2026-11-14T08:00:00Z', body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(directCharter)} -->` },
      { id: 8, user: { login: 'praisebuild[bot]' }, created_at: '2026-11-14T08:01:00Z', body: evMark({ type: 'dispatch', ref: ref(305), session: 's305', at: '2026-11-14T08:01:00Z', id: 'd305' }) },
      { id: 9, user: { login: 'praisebuild[bot]' }, created_at: '2026-11-14T09:00:00Z', body: '[BUILD] 总 issue 验收 · 第 1 次：待人工手测\n- SC1 人工手测：待测' },
      { id: 10, user: { login: 'praisebuild[bot]' }, created_at: '2026-11-14T10:50:00Z', body: evMark({ type: 'prereview', ref: ref(305), pr: 305, head: H2, at: '2026-11-14T10:50:00Z', id: 'p305', note: '审查：通过；e2e：通过' }) },
    ],
  };
  const gh = Object.assign((args) => {
    const key = args.join(' ');
    calls.push(key);
    assert.ok(Object.hasOwn(fixture, key), `缺少夹具：${key}`);
    return fixture[key];
  }, { __login: 'lead-account', owner: 'lead-account' });

  // 1) searchRoots 发出含 closed:>=YYYY-MM-DD（7 天前）的搜索，并过滤掉关闭超过 7 天的 #302
  const candidates = searchRoots(gh, 'lead-account', null, now);
  assert.ok(calls.includes(closed7dQ), '应发出 7 天内关闭 issue 的搜索请求');
  assert.deepEqual(candidates.map((c) => c.ref), [ref(301), ref(303), ref(304), ref(305)]);
  assert.equal(candidates.some((c) => c.ref === ref(302)), false, '关闭 8 天的 issue 不应进候选');

  // 2) reconcileSearch：#301（closed direct）与 #305（待手测后同会话新 prereview 关单）产出 wake_owner；
  //    #302 不进候选也不读评论；#303（已关闭总 issue）与 #304（已交接结单 direct）不进 runs、不触发开发规则
  calls.length = 0;
  const out = reconcileSearch({ gh, login: 'lead-account', installationOwner: null, now });
  assert.deepEqual(out.skipped, []);
  assert.equal(calls.some((c) => c.includes('/issues/302/')), false, '关闭 8 天的 issue 不应读评论');
  assert.equal(calls.some((c) => c.includes('/sub_issues')), false, '已关闭候选不应走开发中 sub_issues 读取');

  const directRun = out.runs.find((r) => r.root === ref(301));
  assert.ok(directRun, '7 天内关闭未交接的 direct issue 应进入 runs');
  assert.equal(directRun.due.length, 1);
  assert.equal(directRun.due[0].action, 'wake_owner');
  assert.equal(directRun.due[0].target, 'owner');
  assert.equal(directRun.children[0].session, 's301');
  assert.match(directRun.due[0].reason, /交接验收/);

  assert.equal(out.runs.find((r) => r.root === ref(304)), undefined, '已交接结单（due 为空）的闭单 direct 不应进入 runs');
  const reworkRun = out.runs.find((r) => r.root === ref(305));
  assert.ok(reworkRun, '待手测后同会话发新 prereview 再关单且未交接应叫醒');
  assert.equal(reworkRun.due.length, 1);
  assert.equal(reworkRun.due[0].action, 'wake_owner');
  assert.equal(reworkRun.due[0].target, 'owner');

  const closedRootRun = out.runs.find((r) => r.root === ref(303));
  assert.equal(closedRootRun, undefined, '已关闭总 issue 不应进入 runs 干扰 watch-list 或触发开发规则');
  assert.equal(out.runs.flatMap((r) => r.due).some((d) => ['wake_lead', 'recheck', 'request_merge'].includes(d.action)), false);

  // 3) 防御校验：即便直接对已关闭总 issue 传入带未关子项的 facts，也不触发 wake_lead / recheck / request_merge
  const closedRootWithActiveChildren = facts([
    child({ ref: ref(11), closed: false, deps: { ready: true, last_merged_at: T('00:00') } }),
    child({
      ref: ref(12),
      closed: false,
      events: [
        ev('dispatch', T('00:00'), { ref: ref(12), session: 's12' }),
        ev('verdict_pass', T('01:00'), { ref: ref(12), pr: 12, head: H1 }),
      ],
      pr: pr({ number: 12, draft: false, head: H2, ready_at: T('01:05'), label_at: T('01:10'), checks_green: true }),
    }),
  ], {
    at: T('12:00'),
    charter: leadCharter,
    charter_at: T('00:00'),
    root_closed: true,
    root_closed_at: T('02:00'),
  });
  const closedRootDue = reconcile(closedRootWithActiveChildren).due;
  assert.deepEqual(closedRootDue, []);
  for (const forbidden of ['wake_lead', 'recheck', 'request_merge']) {
    assert.equal(closedRootDue.some((d) => d.action === forbidden), false);
  }
});

test('#319 SC1：合并伙伴路线在 in_review 推新提交不产出 recheck，审查停滞超 120 分钟照常 wake_lead', () => {
  const H3 = '3'.repeat(40);
  for (const repo of ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin']) {
    const itemRef = `${repo}#11`;
    const rootRef = `${repo}#10`;
    const events = [
      ev('dispatch', T('00:00'), { ref: itemRef, session: 's11' }),
      ev('verdict_pass', T('02:10'), { ref: itemRef, pr: 5, head: H1 }),
    ];
    const inReviewMoved = child({
      ref: itemRef,
      events,
      pr: pr({
        number: 5,
        draft: false,
        ready_at: T('02:20'),
        label_at: null,
        head: H2,
        commits: [{ sha: H1, at: T('01:00') }, { sha: H2, at: T('03:00') }],
      }),
    });
    const out1 = reconcile(facts([inReviewMoved], { root: rootRef, at: T('03:05'), charter: CHARTER }));
    assert.equal(out1.children[0].stage, 'in_review', repo);
    assert.equal(out1.due.some((d) => d.action === 'recheck'), false, `${repo}: in_review 推新提交不应产出 recheck`);
    assert.deepEqual(out1.due, [], repo);

    // 连续再推一次提交仍不产出 recheck
    const inReviewMovedAgain = {
      ...inReviewMoved,
      pr: {
        ...inReviewMoved.pr,
        head: H3,
        commits: [...inReviewMoved.pr.commits, { sha: H3, at: T('03:30') }],
      },
    };
    const out2 = reconcile(facts([inReviewMovedAgain], { root: rootRef, at: T('04:00'), charter: CHARTER }));
    assert.deepEqual(out2.due, [], `${repo}: 多次中间提交不触发 recheck`);

    // 停滞恰好 120 分钟不敲；超 120 分钟且无运行中检查照常触发 wake_lead 停滞提醒（不含 recheck）
    const atLimit = reconcile(facts([inReviewMovedAgain], { root: rootRef, at: T('05:30'), charter: CHARTER }));
    assert.deepEqual(atLimit.due, [], `${repo}: 恰好 120 分钟不触发停滞`);
    const stalled = reconcile(facts([inReviewMovedAgain], { root: rootRef, at: T('05:31'), charter: CHARTER }));
    assert.equal(stalled.due.some((d) => d.action === 'recheck'), false, `${repo}: 停滞时仍不附带 recheck`);
    assert.deepEqual(stalled.due.map(({ action, target }) => [action, target]), [['wake_lead', 'lead']], repo);
    assert.match(stalled.due[0].reason, /121 分钟没有新提交/);

    // 有在跑检查时不触发停滞
    const runningChecks = { ...inReviewMovedAgain, pr: { ...inReviewMovedAgain.pr, pending_checks: true } };
    assert.deepEqual(reconcile(facts([runningChecks], { root: rootRef, at: T('05:31'), charter: CHARTER })).due, [], repo);
  }
});

test('#319 SC2：合并伙伴路线进入 merge_ready 且 stale 立即 recheck 并阻断 request_merge；accepted_draft 照常 recheck', () => {
  for (const repo of ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin']) {
    const itemRef = `${repo}#11`;
    const rootRef = `${repo}#10`;
    const events = [
      ev('dispatch', T('00:00'), { ref: itemRef, session: 's11' }),
      ev('verdict_pass', T('02:10'), { ref: itemRef, pr: 5, head: H1 }),
    ];
    const readyStale = child({
      ref: itemRef,
      events,
      pr: pr({
        number: 5,
        draft: false,
        ready_at: T('02:20'),
        label_at: T('04:00'),
        head: H2,
        commits: [{ sha: H1, at: T('01:00') }, { sha: H2, at: T('03:00') }],
      }),
    });

    // 刚拿到审查放行（waited === 0）立即产出 recheck，不产出 request_merge
    const immediate = reconcile(facts([readyStale], { root: rootRef, at: T('04:00'), charter: CHARTER }));
    assert.equal(immediate.children[0].stage, 'merge_ready', repo);
    assert.deepEqual(immediate.due.map(({ action, target }) => [action, target]), [['recheck', 'lead']], repo);

    // 超过 10 分钟仍未重新 verdict_pass：照常 recheck，且不产出 request_merge，wake_lead 原因含未复核阻断
    const afterDeadline = reconcile(facts([readyStale], { root: rootRef, at: T('04:11'), charter: CHARTER }));
    assert.equal(afterDeadline.due.some((d) => d.action === 'request_merge'), false, `${repo}: 未复核不得 request_merge`);
    assert.deepEqual(afterDeadline.due.map((d) => d.action).sort(), ['recheck', 'wake_lead'], repo);
    const wake = afterDeadline.due.find((d) => d.action === 'wake_lead');
    assert.match(wake.reason, /判通过后的改动还没复核/, repo);

    // 重新 verdict_pass 覆盖新 head 后，recheck 消失并按原 10 分钟期限产出 request_merge
    const rePassed = {
      ...readyStale,
      events: [...events, ev('verdict_pass', T('04:05'), { ref: itemRef, pr: 5, head: H2 })],
    };
    const afterRepass = reconcile(facts([rePassed], { root: rootRef, at: T('04:11'), charter: CHARTER }));
    assert.deepEqual(afterRepass.due.map((d) => d.action), ['request_merge'], repo);

    // accepted_draft 阶段 stale 照常产出 recheck
    const draftStale = child({
      ref: itemRef,
      events,
      pr: pr({
        number: 5,
        draft: true,
        head: H2,
        commits: [{ sha: H1, at: T('01:00') }, { sha: H2, at: T('02:15') }],
      }),
    });
    const draftOut = reconcile(facts([draftStale], { root: rootRef, at: T('02:16'), charter: CHARTER }));
    assert.equal(draftOut.children[0].stage, 'revising', repo);
    assert.deepEqual(draftOut.due.map(({ action, target }) => [action, target]), [['recheck', 'lead']], repo);
  }
});

test('#319 SC3：自合并路线进入 merge_ready 且 checks_green 时 waited === 0 立即触发 request_merge 或 recheck 提醒', () => {
  const directCharter = toCharter({ ...CHARTER, mode: 'direct', lead_session: `${'b'.repeat(64)}::owner-1` });
  for (const repo of ['PraiseZhu/ai-workspace', 'xindong/other-tool']) {
    const rootRef = `${repo}#10`;
    const subRef = `${repo}#11`;
    const subPass = [
      ev('dispatch', T('09:00'), { ref: subRef, session: 's11' }),
      ev('verdict_pass', T('09:50'), { ref: subRef, pr: 5, head: H1 }),
    ];

    // 1) 子 PR：waited === 0 且 checks_green === true 立即产出 request_merge
    const subReady = child({
      ref: subRef,
      events: subPass,
      pr: pr({ number: 5, draft: false, ready_at: T('10:00'), head: H1, checks_green: true }),
    });
    const subAt0 = reconcile(facts([subReady], { root: rootRef, at: T('10:00'), charter: CHARTER }));
    assert.equal(subAt0.children[0].stage, 'merge_ready', repo);
    assert.equal(subAt0.children[0].waited_min, 0, repo);
    assert.deepEqual(subAt0.due.map(({ action, target }) => [action, target]), [['request_merge', 'lead']], repo);

    // 时钟早于 ready_at（waited < 0）不触发
    const subBefore = reconcile(facts([subReady], { root: rootRef, at: T('09:59'), charter: CHARTER }));
    assert.deepEqual(subBefore.due, [], repo);

    // checks_green !== true（false 或未知）不触发
    for (const checksGreen of [false, undefined]) {
      const notGreen = { ...subReady, pr: { ...subReady.pr, checks_green: checksGreen } };
      assert.deepEqual(reconcile(facts([notGreen], { root: rootRef, at: T('10:00'), charter: CHARTER })).due, [], `${repo}: checks_green=${checksGreen}`);
    }

    // 缺少当前 head 裁决（head 变更）在 waited === 0 立即产出 recheck 提醒
    const subStale = { ...subReady, pr: { ...subReady.pr, head: H2, checks_green: false } };
    const subStaleOut = reconcile(facts([subStale], { root: rootRef, at: T('10:00'), charter: CHARTER }));
    assert.deepEqual(subStaleOut.due.map(({ action, target }) => [action, target]), [['wake_lead', 'lead']], repo);
    assert.equal(subStaleOut.due[0].key, `${subRef}|wake_lead|recheck:${H2}`, repo);
    assert.match(subStaleOut.due[0].reason, /check-pr\.mjs --stage recheck/, repo);

    // 2) direct 模式 PR：waited === 0 且 checks_green === true 立即产出 request_merge；checks_green !== true 不触发
    const directReady = child({
      ref: rootRef,
      events: [
        ev('dispatch', T('09:00'), { ref: rootRef, session: 'owner-1' }),
        { type: 'prereview', ref: rootRef, pr: 5, head: H1, at: T('10:00'), note: '审查：通过；e2e：通过' },
      ],
      pr: pr({ number: 5, draft: false, ready_at: T('10:00'), head: H1, checks_green: true }),
    });
    const directAt0 = reconcile(facts([directReady], { root: rootRef, at: T('10:00'), charter: directCharter }));
    assert.equal(directAt0.children[0].stage, 'merge_ready', repo);
    assert.equal(directAt0.children[0].waited_min, 0, repo);
    assert.deepEqual(directAt0.due.map(({ action, target }) => [action, target]), [['request_merge', 'owner']], repo);

    const directNotGreen = { ...directReady, pr: { ...directReady.pr, checks_green: false } };
    assert.deepEqual(reconcile(facts([directNotGreen], { root: rootRef, at: T('10:00'), charter: directCharter })).due, [], `${repo}: direct checks_green=false`);
  }
});

test('#319 SC4：合并伙伴路线与无路由仓在 merge_ready 保持 10 分钟期限（waited <= 10 不触发，> 10 与改前一致）', () => {
  assert.equal(DEADLINES.merge_ready.minutes, 10);

  // 1) 合并伙伴路线
  for (const repo of ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin']) {
    const itemRef = `${repo}#11`;
    const rootRef = `${repo}#10`;
    const c = child({
      ref: itemRef,
      events: [
        ev('dispatch', T('09:00'), { ref: itemRef, session: 's11' }),
        ev('verdict_pass', T('09:30'), { ref: itemRef, pr: 5, head: H1 }),
      ],
      pr: pr({ number: 5, draft: false, ready_at: T('09:40'), label_at: T('10:00'), head: H1, checks_green: true }),
    });
    assert.deepEqual(reconcile(facts([c], { root: rootRef, at: T('10:00'), charter: CHARTER })).due, [], `${repo}: waited=0`);
    assert.deepEqual(reconcile(facts([c], { root: rootRef, at: T('10:10'), charter: CHARTER })).due, [], `${repo}: waited=10`);
    const after10 = reconcile(facts([c], { root: rootRef, at: T('10:11'), charter: CHARTER })).due;
    assert.deepEqual(after10.map(({ action, target }) => [action, target]), [['request_merge', 'lead']], `${repo}: waited=11`);
  }

  // 2) 无路由仓（含排除名单仓与非 PraiseZhu/xindong 仓）
  for (const repo of ['acme/app', 'makecindy/cindy', 'xindong/mivo-canvas']) {
    const itemRef = `${repo}#11`;
    const rootRef = `${repo}#10`;
    const c = child({
      ref: itemRef,
      events: [
        ev('dispatch', T('09:00'), { ref: itemRef, session: 's11' }),
        ev('verdict_pass', T('09:30'), { ref: itemRef, pr: 5, head: H1 }),
      ],
      pr: pr({ number: 5, draft: false, ready_at: T('09:40'), label_at: T('10:00'), head: H1, checks_green: true }),
    });
    assert.deepEqual(reconcile(facts([c], { root: rootRef, at: T('10:00'), charter: CHARTER })).due, [], `${repo}: waited=0`);
    assert.deepEqual(reconcile(facts([c], { root: rootRef, at: T('10:10'), charter: CHARTER })).due, [], `${repo}: waited=10`);
    const after10 = reconcile(facts([c], { root: rootRef, at: T('10:11'), charter: CHARTER })).due;
    assert.deepEqual(after10.map(({ action, target }) => [action, target]), [['wake_lead', 'lead']], `${repo}: waited=11`);
    assert.match(after10[0].reason, /等用户说「合并」/, repo);
  }
});

test('#327 SC2/SC3/SC4：lead 在 A、执行会话在 B 时，B 只算本机 owner 动作（含广播笔记），A 标注子 issue 设备；老格式与无本机子 issue 不被 B 接管', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reconcile-327-'));
  const localValuesPath = join(dir, 'local-values.json');
  const devA = '4'.repeat(64);
  const devB = '3'.repeat(64);
  writeFileSync(localValuesPath, JSON.stringify({ device_ids: { 'm4-pro': devA, m3max: devB } }));

  const prevLocalValues = process.env.AI_WORKSPACE_LOCAL_VALUES;
  const prevDb = process.env.APPROVE_EXEC_CINDY_DB;
  const prevStore = process.env.APPROVE_EXEC_SESSION_REF_STORE;
  process.env.AI_WORKSPACE_LOCAL_VALUES = localValuesPath;
  process.env.APPROVE_EXEC_CINDY_DB = '';
  process.env.APPROVE_EXEC_SESSION_REF_STORE = join(dir, 'session-refs.json');
  try {
    const charterA = toCharter({ ...CHARTER, lead_session: `${devA}::lead-a`, acceptor_session: `${devA}::build-1` });
    const broadcastNote = {
      id: 101,
      user: { login: 'lead-account' },
      created_at: T('01:00'),
      body: `运行笔记\n\n<!-- approve-exec:note v1 ${JSON.stringify({ id: 'n1', from: ref(12), kind: 'decision', text: '接口字段改为 camelCase', broadcast: true, at: T('01:00') })} -->`,
    };
    const sub11 = { number: 11, title: 'child-on-B', state: 'open', repository_url: `https://api.github.com/repos/${R}`, created_at: T('00:00'), closed_at: null, body: '' };
    const sub12 = { number: 12, title: 'child-on-A', state: 'open', repository_url: `https://api.github.com/repos/${R}`, created_at: T('00:00'), closed_at: null, body: '' };
    const sub13 = { number: 13, title: 'child-legacy', state: 'open', repository_url: `https://api.github.com/repos/${R}`, created_at: T('00:00'), closed_at: null, body: '' };
    const sub14 = { number: 14, title: 'child-closed', state: 'closed', repository_url: `https://api.github.com/repos/${R}`, created_at: T('00:00'), closed_at: T('00:30'), body: '' };
    const makeDispatchComment = (id, itemRef, session, at) => ({
      id,
      user: { login: 'lead-account' },
      created_at: at,
      body: `批准执行派发：2026-11-14 ${itemRef} → 会话 ${session}（t丨1114）\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'dispatch', ref: itemRef, pr: null, head: null, session, at, id: `${id}`.padStart(16, '0') })} -->`,
    });

    const fixture = searchFixture();
    fixture[searchKey] = { items: [listedIssue(R, 10), listedIssue(R, 20)] };
    // #10：lead 在 A，#11 在 B（停滞 + 收到广播笔记），#12 在 A（awaiting_verdict 触发 wake_lead），#13 老格式无设备，#14 已关闭
    fixture[commentsKey(R, 10)] = [
      { id: 100, user: { login: 'lead-account' }, created_at: T('00:00'), body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(charterA)} -->` },
      broadcastNote,
    ];
    fixture[`api repos/${R}/issues/10/sub_issues?per_page=100`] = [sub11, sub12, sub13, sub14];
    fixture[commentsKey(R, 11)] = [makeDispatchComment(110, ref(11), 'local:m3max@s11', T('00:00'))];
    fixture[commentsKey(R, 12)] = [
      makeDispatchComment(120, ref(12), 'local:m4-pro@s12', T('00:00')),
      { id: 121, user: { login: 'lead-account' }, created_at: T('06:00'), body: `批准执行待验收 ${ref(12)} PR #5 head ${H1}\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'ready_for_verdict', ref: ref(12), pr: 5, head: H1, session: null, at: T('06:00'), id: '121'.padStart(16, '0') })} -->` },
    ];
    fixture[commentsKey(R, 13)] = [makeDispatchComment(130, ref(13), 's13-legacy', T('00:00'))];
    fixture[commentsKey(R, 14)] = [makeDispatchComment(140, ref(14), 'local:m3max@s14', T('00:00'))];
    fixture[timelineKey(R, 11)] = [];
    fixture[timelineKey(R, 12)] = [];
    fixture[timelineKey(R, 13)] = [];
    fixture[timelineKey(R, 14)] = [];
    // #20：lead 在 A，只有老格式子 issue（无本机子 issue）
    fixture[commentsKey(R, 20)] = [
      { id: 200, user: { login: 'lead-account' }, created_at: T('00:00'), body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify(charterA)} -->` },
    ];
    const sub21 = { number: 21, title: 'legacy-only', state: 'open', repository_url: `https://api.github.com/repos/${R}`, created_at: T('00:00'), closed_at: null, body: '' };
    fixture[`api repos/${R}/issues/20/sub_issues?per_page=100`] = [sub21];
    fixture[commentsKey(R, 21)] = [makeDispatchComment(210, ref(21), 's21-legacy', T('00:00'))];
    fixture[timelineKey(R, 21)] = [];

    const makeGh = (calls) => Object.assign((args) => {
      const key = args.join(' ');
      calls.push(key);
      assert.ok(Object.hasOwn(fixture, key), `unexpected gh call: ${key}`);
      return fixture[key];
    }, { __login: 'lead-account', owner: 'lead-account' });

    const callsA = [];
    const resA = reconcileSearch({
      gh: makeGh(callsA),
      login: 'lead-account',
      installationOwner: null,
      now: T('07:00'),
      selfDevice: devA,
      reconcileDevices: parseReconcileDevices(`${devA},${devB}`),
    });
    const run10A = resA.runs.find((r) => r.root === ref(10));
    assert.ok(run10A);
    const child11A = run10A.children.find((c) => c.ref === ref(11));
    assert.equal(child11A.session, `${devB}::s11`);
    assert.equal(child11A.device, devB);
    assert.equal(child11A.device_alias, 'm3max');
    const child13A = run10A.children.find((c) => c.ref === ref(13));
    assert.equal(child13A.session, 's13-legacy');
    assert.equal(child13A.device, undefined);
    assert.equal(child13A.device_alias, undefined);

    const callsB = [];
    const resB = reconcileSearch({
      gh: makeGh(callsB),
      login: 'lead-account',
      installationOwner: null,
      now: T('07:00'),
      selfDevice: devB,
      reconcileDevices: parseReconcileDevices(`${devA},${devB}`),
    });
    // B 只接管 #10（owner_only），#20（只有老格式子 issue）进 other_device_roots
    assert.deepEqual(resB.runs.map((r) => r.root), [ref(10)]);
    assert.deepEqual(resB.other_device_roots, [ref(20)]);
    const run10B = resB.runs[0];
    assert.equal(run10B.owner_only, true);
    assert.deepEqual(run10B.children.map((c) => c.ref), [ref(11)]);
    assert.equal(run10B.children[0].session, `${devB}::s11`);
    assert.equal(run10B.children[0].device, devB);
    assert.equal(run10B.children[0].device_alias, 'm3max');
    // B 只产出 #11 的 target === 'owner' 动作（停滞提醒 + 广播笔记），不含 wake_lead 也不含 #12/#13
    assert.ok(run10B.due.length >= 2);
    assert.ok(run10B.due.every((d) => d.target === 'owner' && d.ref === ref(11)));
    assert.ok(run10B.due.some((d) => d.key === `${ref(11)}|note|101`));
    // B 不读非本机子 issue #12/#13/#21 的 timeline 或已关闭 #14 的评论
    assert.equal(callsB.some((c) => c.includes('/issues/12/timeline') || c.includes('/issues/13/timeline') || c.includes('/issues/21/timeline')), false);
    assert.equal(callsB.some((c) => c.includes('/issues/14/comments')), false);
    // #10 的子 issue 评论在探查阶段已缓存，不重复读
    assert.equal(callsB.filter((c) => c === commentsKey(R, 11)).length, 1);
  } finally {
    if (prevLocalValues === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLocalValues;
    if (prevDb === undefined) delete process.env.APPROVE_EXEC_CINDY_DB;
    else process.env.APPROVE_EXEC_CINDY_DB = prevDb;
    if (prevStore === undefined) delete process.env.APPROVE_EXEC_SESSION_REF_STORE;
    else process.env.APPROVE_EXEC_SESSION_REF_STORE = prevStore;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#327 审查回归(P1-1/P1-2)：公开仓 owner_only 远端还原真实 lead_session（不泄 skip-peer-reconcile）及重派 slot>=2 子会话', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reconcile-327-p1-'));
  const localValuesPath = join(dir, 'local-values.json');
  const dbPath = join(dir, 'cindy-b.db');
  const devA = '4'.repeat(64);
  const devB = '3'.repeat(64);
  const leadUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const childUuid2 = '22222222-3333-4444-8555-666666666666';
  writeFileSync(localValuesPath, JSON.stringify({ device_ids: { 'm4-pro': devA, m3max: devB }, session_ids: { build: 'build-1' } }));

  const pubRepo = 'PraiseZhu/ai-workspace';
  const pubRef = (n) => `${pubRepo}#${n}`;
  // 设备 B 的本地 SQLite 只有 1 条会话（local:1 在 A，重派给 B 的是 local:2）
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, created_at INTEGER, orca_role TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
  `);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(childUuid2, 'active', 2000, null);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('m2', childUuid2, 'user', `批准执行开工：${pubRef(11)}「重派」`, 2000);
  db.close();

  const prevLocalValues = process.env.AI_WORKSPACE_LOCAL_VALUES;
  const prevDb = process.env.APPROVE_EXEC_CINDY_DB;
  const prevStore = process.env.APPROVE_EXEC_SESSION_REF_STORE;
  const prevSelf = process.env.APPROVE_EXEC_SELF_DEVICE;
  const prevDevs = process.env.APPROVE_EXEC_RECONCILE_DEVICES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = localValuesPath;
  process.env.APPROVE_EXEC_CINDY_DB = dbPath;
  process.env.APPROVE_EXEC_SESSION_REF_STORE = join(dir, 'empty-store.json');
  process.env.APPROVE_EXEC_SELF_DEVICE = devB;
  process.env.APPROVE_EXEC_RECONCILE_DEVICES = `${devA},${devB}`;
  try {
    const fixture = searchFixture();
    fixture[searchKey] = { items: [listedIssue(pubRepo, 10)] };
    fixture[commentsKey(pubRepo, 10)] = [{
      id: 100,
      user: { login: 'lead-account' },
      created_at: T('00:00'),
      body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
        ...CHARTER,
        lead_session: `local:m4-pro@${pubRef(10)}`,
        acceptor_session: 'local:build',
      })} -->`,
    }];
    fixture[`api repos/${pubRepo}/issues/10/sub_issues?per_page=100`] = [
      { number: 11, title: 'reassigned', state: 'open', repository_url: `https://api.github.com/repos/${pubRepo}`, created_at: T('00:00'), closed_at: null, body: '' },
    ];
    fixture[commentsKey(pubRepo, 11)] = [
      {
        id: 110,
        user: { login: 'lead-account' },
        created_at: T('00:00'),
        body: `批准执行派发：2026-11-14 ${pubRef(11)} → local:m4-pro@本地会话 #1（旧丨1114）\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'dispatch', ref: pubRef(11), pr: null, head: null, session: 'local:m4-pro@local:1', at: T('00:00'), id: '110'.padStart(16, '0') })} -->`,
      },
      {
        id: 111,
        user: { login: 'lead-account' },
        created_at: T('00:05'),
        body: `批准执行撤回：2026-11-14 ${pubRef(11)}：重派\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'withdraw', ref: pubRef(11), pr: null, head: null, session: 'local:m4-pro@local:1', at: T('00:05'), id: '111'.padStart(16, '0'), note: '重派' })} -->`,
      },
      {
        id: 112,
        user: { login: 'lead-account' },
        created_at: T('00:10'),
        body: `批准执行派发：2026-11-14 ${pubRef(11)} → local:m3max@本地会话 #2（重派丨1114）\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'dispatch', ref: pubRef(11), pr: null, head: null, session: 'local:m3max@local:2', at: T('00:10'), id: '112'.padStart(16, '0') })} -->`,
      },
    ];
    fixture[timelineKey(pubRepo, 11)] = [];

    const gh = Object.assign((args) => {
      const key = args.join(' ');
      assert.ok(Object.hasOwn(fixture, key), `unexpected gh call: ${key}`);
      return fixture[key];
    }, { __login: 'lead-account', owner: 'lead-account' });

    // 1) 远端回查成功：lead_session 还原为真实 UUID，子会话 local:2 经 m4-pro 还原为真实 UUID
    const remoteCalls = [];
    const res = reconcileSearch({
      gh,
      login: 'lead-account',
      installationOwner: null,
      now: T('07:00'),
      selfDevice: devB,
      reconcileDevices: parseReconcileDevices(`${devA},${devB}`),
      remoteRunner: ({ deviceAlias, kind, ref: r, slotRef }) => {
        remoteCalls.push({ deviceAlias, kind, ref: r, slotRef });
        if (deviceAlias === 'm4-pro' && kind === 'lead' && r === pubRef(10)) return `${devA}::${leadUuid}`;
        if (deviceAlias === 'm4-pro' && kind === 'child' && r === pubRef(11) && slotRef === 'local:2') return `${devB}::${childUuid2}`;
        return '';
      },
    });
    assert.equal(res.runs.length, 1);
    assert.equal(res.runs[0].lead_session, `${devA}::${leadUuid}`);
    assert.equal(res.runs[0].children[0].session, `${devB}::${childUuid2}`);
    assert.ok(remoteCalls.some((c) => c.deviceAlias === 'm4-pro' && c.kind === 'child' && c.slotRef === 'local:2'));

    // 2) 远端回查失败：绝不泄露 ::skip-peer-reconcile 或 local:m4-pro@... 占位符
    const resOffline = reconcileSearch({
      gh,
      login: 'lead-account',
      installationOwner: null,
      now: T('07:00'),
      selfDevice: devB,
      reconcileDevices: parseReconcileDevices(`${devA},${devB}`),
      remoteRunner: () => '',
    });
    assert.equal(resOffline.runs.length, 1);
    assert.equal(resOffline.runs[0].lead_session, null);
  } finally {
    if (prevLocalValues === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLocalValues;
    if (prevDb === undefined) delete process.env.APPROVE_EXEC_CINDY_DB;
    else process.env.APPROVE_EXEC_CINDY_DB = prevDb;
    if (prevStore === undefined) delete process.env.APPROVE_EXEC_SESSION_REF_STORE;
    else process.env.APPROVE_EXEC_SESSION_REF_STORE = prevStore;
    if (prevSelf === undefined) delete process.env.APPROVE_EXEC_SELF_DEVICE;
    else process.env.APPROVE_EXEC_SELF_DEVICE = prevSelf;
    if (prevDevs === undefined) delete process.env.APPROVE_EXEC_RECONCILE_DEVICES;
    else process.env.APPROVE_EXEC_RECONCILE_DEVICES = prevDevs;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#328 SC1/SC2/SC4：到点提醒按时间触发、同一提醒去重、remind-done 消警、direct 路由给 owner', () => {
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  const remindText = '明早 8:50 检查视频对账是否满 24 小时正常，再改真叫醒';
  const posted = remind({
    gh,
    rootRef: ref(10),
    fromRef: ref(11),
    at: '2026-11-14T08:50:00Z',
    text: remindText,
    now: '2026-11-14T01:00:00Z',
  });
  // 给夹具评论补 created_at（fixturePost 默认不写 created_at）
  fixture[fixtureCommentsKey(10)][0].created_at = '2026-11-14T01:00:00Z';
  const replayData = {
    login: 'lead-account',
    root: { ref: ref(10), state: 'open', comments: fixture[fixtureCommentsKey(10)] },
    children: [],
    prs: [],
  };

  // SC1-1：at = T - 1 分钟，due 为空
  const before = reconcile(toFacts(replayData, '2026-11-14T08:49:00Z', { charter: CHARTER }));
  assert.deepEqual(before.due, []);

  // SC1-2：at = T + 1 分钟，due 恰好 1 条，target 为 lead，reason 含登记原话，key 带提醒评论号
  const after = reconcile(toFacts(replayData, '2026-11-14T08:51:00Z', { charter: CHARTER }));
  assert.equal(after.due.length, 1);
  assert.equal(after.due[0].target, 'lead');
  assert.equal(after.due[0].action, 'wake_lead');
  assert.equal(after.due[0].ref, ref(10));
  assert.equal(after.due[0].key, `${ref(10)}|remind|${posted.id}`);
  assert.ok(after.due[0].reason.includes(remindText), `reason 应含原话：${after.due[0].reason}`);

  // SC1-3：后续轮次 key 保持不变；经 reconcile-tick.py 跑两轮，第二轮同一 key 不再叫醒/不新出记录
  const afterLater = reconcile(toFacts(replayData, '2026-11-14T08:56:00Z', { charter: CHARTER }));
  assert.equal(afterLater.due.length, 1);
  assert.equal(afterLater.due[0].key, after.due[0].key);

  const tickDir = mkdtempSync(join(tmpdir(), 'remind-tick-'));
  try {
    const tickPath = fileURLToPath(new URL('../scripts/reconcile-tick.py', import.meta.url));
    const devId = 'a'.repeat(64);
    const runPayload = {
      ok: true,
      at: '2026-11-14T08:51:00Z',
      runs: [{
        ...after,
        mode: 'lead',
        lead_session: `${devId}::lead-1`,
        acceptor_session: null,
      }],
    };
    const pyCode = [
      'import importlib.util, json, os, sys',
      'from pathlib import Path',
      'tick_path, state_dir, payload_json, dev_id = sys.argv[1:5]',
      'os.environ["APPROVE_EXEC_SELF_DEVICE"] = dev_id',
      'os.environ["APPROVE_EXEC_RECONCILE_DEVICES"] = dev_id',
      'spec = importlib.util.spec_from_file_location("reconcile_tick", tick_path)',
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'calls = []',
      'class FakeClient:',
      '    def call(self, method, params):',
      '        calls.append((method, params))',
      '        return {"ok": True}',
      'payload = json.loads(payload_json)',
      'r1 = mod.run_once(client=FakeClient(), reconcile=lambda: payload, mode="ring", now=1000.0, directory=Path(state_dir))',
      'r2 = mod.run_once(client=FakeClient(), reconcile=lambda: payload, mode="ring", now=1300.0, directory=Path(state_dir))',
      'log_lines = (Path(state_dir) / "due-log.jsonl").read_text(encoding="utf-8").strip().splitlines()',
      'print(json.dumps({"r1": r1, "r2": r2, "calls": calls, "log_count": len(log_lines)}))',
    ].join('\n');
    const py = spawnSync(
      process.platform === 'win32' ? 'python' : 'python3',
      ['-B', '-c', pyCode, tickPath, tickDir, JSON.stringify(runPayload), devId],
      { encoding: 'utf8' },
    );
    assert.equal(py.status, 0, `reconcile-tick 演练失败：${py.stderr}`);
    const out = JSON.parse(py.stdout);
    assert.equal(out.r1.rung, 1);
    assert.equal(out.r1.fresh, 1);
    assert.equal(out.r2.rung, 0);
    assert.equal(out.r2.fresh, 0);
    assert.equal(out.log_count, 1);
    assert.equal(out.calls.length, 1);
    assert.ok(out.calls[0][1].message.includes(remindText));
  } finally {
    rmSync(tickDir, { recursive: true, force: true });
  }

  // SC4：direct 章程的提醒到点，target 为 owner、action 为 wake_owner
  const directCharter = toCharter({
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: true,
    max_parallel: 4,
    manual_test: '用户',
    user_words: 'x',
    lead_session: `${'a'.repeat(64)}::direct-1`,
    mode: 'direct',
  });
  const directData = {
    login: 'lead-account',
    root: { ref: ref(10), state: 'open', comments: [] },
    children: [{
      ref: ref(10),
      state: 'open',
      closed_at: null,
      comments: [
        ...fixture[fixtureCommentsKey(10)],
        {
          id: 9001,
          user: 'praisebuild[bot]',
          created_at: '2026-11-14T08:00:00Z',
          body: `批准执行派发：2026-11-14 ${ref(10)} → 会话 direct-1\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'dispatch', ref: ref(10), pr: null, head: null, session: 'direct-1', at: '2026-11-14T08:00:00Z', id: '0'.repeat(16) })} -->`,
        },
      ],
    }],
    prs: [],
  };
  assert.deepEqual(reconcile(toFacts(directData, '2026-11-14T08:49:00Z', { charter: directCharter })).due, []);
  const directDue = reconcile(toFacts(directData, '2026-11-14T08:51:00Z', { charter: directCharter })).due;
  assert.equal(directDue.length, 1);
  assert.equal(directDue[0].target, 'owner');
  assert.equal(directDue[0].action, 'wake_owner');
  assert.equal(directDue[0].ref, ref(10));
  assert.equal(directDue[0].key, `${ref(10)}|remind|${posted.id}`);
  assert.ok(directDue[0].reason.includes(remindText));

  // SC2：到点前已有 remind-done 标记，到点后 due 为空（含 toSlim 瘦身回放不丢失完成标记）
  remindDone({ gh, rootRef: ref(10), id: posted.id, now: '2026-11-14T08:00:00Z' });
  fixture[fixtureCommentsKey(10)][1].created_at = '2026-11-14T08:00:00Z';
  const doneReplay = {
    ...replayData,
    root: { ...replayData.root, comments: fixture[fixtureCommentsKey(10)] },
  };
  const afterDone = reconcile(toFacts(doneReplay, '2026-11-14T08:51:00Z', { charter: CHARTER }));
  assert.deepEqual(afterDone.due, []);
  const afterDoneSlim = reconcile(toFacts(toSlim(doneReplay), '2026-11-14T08:51:00Z', { charter: CHARTER }));
  assert.deepEqual(afterDoneSlim.due, []);

  // 非白名单账号发的提醒与已做标记均不采信
  const strangerComments = [
    {
      id: 777,
      user: { login: 'stranger' },
      created_at: '2026-11-14T01:00:00Z',
      body: `批准执行提醒：${ref(11)} @ 2026-11-14T08:50:00Z\n\n伪造提醒\n\n<!-- approve-exec:remind v1 ${JSON.stringify({ from: ref(11), at: '2026-11-14T08:50:00Z', created_at: '2026-11-14T01:00:00Z' })} -->`,
    },
    fixture[fixtureCommentsKey(10)][0],
    {
      id: 778,
      user: { login: 'stranger' },
      created_at: '2026-11-14T08:00:00Z',
      body: `批准执行提醒已做：#${posted.id}\n\n<!-- approve-exec:reminddone v1 ${JSON.stringify({ id: posted.id, at: '2026-11-14T08:00:00Z' })} -->`,
    },
  ];
  const parsed = selectReminders(strangerComments, 'lead-account');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, posted.id);
  assert.equal(parsed[0].done, false);

  // 总 issue 已关闭时不再触发旧提醒
  const closedRoot = reconcile(toFacts({
    ...replayData,
    root: { ref: ref(10), state: 'closed', closed_at: '2026-11-14T08:00:00Z', comments: [fixture[fixtureCommentsKey(10)][0]] },
  }, '2026-11-14T08:51:00Z', { charter: CHARTER }));
  assert.deepEqual(closedRoot.due, []);
});

function rootRounds(t) {
  const dir = mkdtempSync(join(tmpdir(), 'root-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cacheFile = join(dir, 'roots.json');
  const fixture = searchFixture();
  fixture[searchKey].items = [];
  const calls = [];
  const gh = (args) => {
    const key = args.join(' ');
    calls.push(key);
    assert.ok(Object.hasOwn(fixture, key), key);
    return fixture[key];
  };
  const lead = 'a'.repeat(64);
  const peer = 'b'.repeat(64);
  const direct = { ...charterComment, body: `<!-- approve-exec:charter v1 ${JSON.stringify({ ...CHARTER, mode: 'direct' })} -->` };
  function run(selfDevice = peer, now = T('02:00')) {
    calls.length = 0;
    return reconcileSearch({ gh, login: 'lead-account', now, selfDevice, reconcileDevices: [lead, peer], cacheFile });
  }
  return { fixture, calls, cacheFile, run, lead, direct };
}

test('#369 SC1/2：50 个异机根只重读更新的一个', (t) => {
  const { fixture, calls, run, direct } = rootRounds(t);
  const roots = fixture[standaloneSearchKey].items;
  for (let n = 10; n < 60; n++) {
    roots.push(listedIssue(R, n, { updated_at: T('01:00') }));
    fixture[commentsKey(R, n)] = [direct];
  }
  const first = run();
  assert.deepEqual(first.other_device_roots, roots.map((r) => ref(r.number)));
  assert.equal(first.cache_hits, 0);
  assert.equal(calls.length, 53);
  assert.deepEqual(run(), { ...first, cache_hits: 50 });
  assert.deepEqual(calls, [searchKey, standaloneSearchKey, closedSearchKey]);
  roots[7].updated_at = T('01:30');
  assert.deepEqual(run(), { ...first, cache_hits: 49 });
  assert.deepEqual(calls.slice(3), [commentsKey(R, 17)]);
});

test('#369 SC3：闭单不漏交接期限、评论更新与设备切换', (t) => {
  const { fixture, calls, run, lead, direct } = rootRounds(t);
  const issue = listedIssue(R, 10, { state: 'closed', closed_at: T('01:00'), updated_at: T('01:00') });
  fixture[closedSearchKey].items = [issue];
  fixture[commentsKey(R, 10)] = [direct];
  assert.deepEqual(run().other_device_roots, [ref(10)]);
  assert.deepEqual(run(lead, T('01:25')).runs, []);
  assert.equal(calls.length, 4);
  assert.deepEqual(run(lead, T('01:29')).runs, []);
  assert.equal(calls.length, 3);
  assert.equal(run(lead, T('01:30')).runs[0].due[0].action, 'wake_owner');
  issue.state_reason = 'not_planned';
  issue.updated_at = T('01:35');
  assert.deepEqual(run(lead).runs, []);
  assert.deepEqual(run(lead).runs, []);
  assert.equal(calls.length, 3);
  issue.state_reason = 'completed';
  issue.updated_at = T('01:50');
  assert.equal(run(lead).runs[0].due[0].action, 'wake_owner');
  assert.deepEqual(calls.slice(3), [commentsKey(R, 10)]);
});

test('#369 SC4：损坏缓存回退，缺章程保留跳过原因，缺时间不复用', (t) => {
  const { fixture, calls, run, cacheFile } = rootRounds(t);
  const issue = listedIssue(R, 10, { updated_at: T('01:00') });
  fixture[standaloneSearchKey].items = [issue];
  fixture[commentsKey(R, 10)] = [];
  const first = run();
  assert.deepEqual(first.skipped, [{ root: ref(10), reason: '评论中未读到有效运行章程' }]);
  for (const bad of ['', '{', 'null', '{"entries":42}']) {
    writeFileSync(cacheFile, bad);
    assert.deepEqual(run(), first);
    assert.equal(calls.length, 4);
  }
  assert.deepEqual(run(), { ...first, cache_hits: 1 });
  assert.equal(calls.length, 3);
  delete issue.updated_at;
  assert.deepEqual(run(), first);
  assert.equal(calls.length, 4);
});

test('#369 SC5：本机开放总单每轮读评论和子单', (t) => {
  const { fixture, calls, run, lead } = rootRounds(t);
  fixture[searchKey].items = [listedIssue(R, 10, { updated_at: T('01:00') })];
  for (let i = 0; i < 2; i++) {
    assert.equal(run(lead).runs[0].root, ref(10));
    assert.ok(calls.includes(commentsKey(R, 10)));
    assert.ok(calls.includes(`api repos/${R}/issues/10/sub_issues?per_page=100`));
  }
});

test('#369 SC5：四个本机直派根在异机缓存命中时仍能按时叫醒', (t) => {
  const { fixture, calls, run, lead, direct } = rootRounds(t);
  const local = [367, 368, 369, 370];
  const roots = fixture[standaloneSearchKey].items;
  for (const n of local) {
    roots.push(listedIssue(R, n, { updated_at: T('00:00') }));
    const event = { type: 'dispatch', ref: ref(n), session: 'owner', at: T('00:00'), id: 'dispatch' };
    fixture[commentsKey(R, n)] = [direct, {
      ...charterComment, id: 2, created_at: T('00:00'),
      body: `<!-- approve-exec:event v1 ${JSON.stringify(event)} -->`,
    }];
    fixture[timelineKey(R, n)] = [];
    fixture[`api repos/${R}/issues/${n}/sub_issues?per_page=100`] = [];
  }
  roots.push(listedIssue(R, 371, { updated_at: T('00:00') }));
  fixture[commentsKey(R, 371)] = [{ ...direct, body: direct.body.replace(lead, 'b'.repeat(64)) }];
  const before = run(lead, T('00:05'));
  assert.deepEqual(before.skipped, []);
  assert.deepEqual(before.runs.flatMap((r) => r.due), []);
  const after = run(lead, T('07:00'));
  assert.equal(after.cache_hits, 1);
  assert.deepEqual(after.other_device_roots, [ref(371)]);
  assert.deepEqual(after.runs.flatMap((r) => r.due.map((d) => [d.ref, d.action])), local.map((n) => [ref(n), 'wake_owner']));
  assert.deepEqual(calls.filter((c) => c.includes('/comments?')), local.map((n) => commentsKey(R, n)));
});

test('#461 SC5 有名额才提醒预开工，按提交去重，已派不叫', () => {
  const pending = child({ deps: { ready: false, early_heads: [H1] } });
  const active = child({ ref: ref(12), events: [ev('dispatch', T('11:59'), { session: 's12' })] });
  const run = children => reconcile(facts(children, { charter: { ...CHARTER, max_parallel: 1 } })).due;
  assert.deepEqual(run([pending]).map(a => a.key), [ref(11) + '|wake_lead|early:' + H1]);
  assert.deepEqual(run([pending, active]), []);
  assert.deepEqual(run([{ ...pending, events: active.events }]), []);
});

test('#566 对账在回补检查尚未完成时也生成绑定当前提交的草稿提醒', async () => {
  const { childBody } = await import('./fixtures/issues/build.mjs');
  const fixture = searchFixture();
  const upstream = fixture[`api repos/${R}/pulls/5`];
  upstream.user = {login:'lead-account'};
  upstream.head.repo = {full_name:R};
  fixture[`api repos/${R}/issues/10/sub_issues?per_page=100`].push(listedIssue(R, 12, {
    body: childBody({ target: 'release/test', deps: '等 #11 合进 main 再开工（回补：#11 检查通过即可先开 Draft）' }),
  }));
  fixture[commentsKey(R, 10)] = [charterComment];
  fixture[commentsKey(R, 12)] = [];
  fixture[timelineKey(R, 12)] = [];
  fixture[`api repos/${R}/issues/11`] = listedIssue(R, 11);
  fixture[`api repos/${R}/issues/12`] = fixture[`api repos/${R}/issues/10/sub_issues?per_page=100`][1];
  fixture[`api repos/${R}/pulls?state=open&per_page=100&page=1`] = [upstream];
  const gh = Object.assign(args => {
    assert.ok(Object.hasOwn(fixture, args.join(' ')), args.join(' '));
    return fixture[args.join(' ')];
  }, { __login: 'lead-account' });
  for (const bucket of ['pass', 'pending']) {
    fixture[`pr checks 5 --repo ${R} --json name,bucket`] = [{ name: 'ci', bucket }];
    const result = runSearch(fixture);
    assert.equal(result.status, 0, result.stderr);
    const searched = JSON.parse(result.stdout);
    assert.deepEqual(searched.skipped, []);
    assert.deepEqual(searched.runs.flatMap(run => run.due).filter(a => a.ref === ref(12)).map(a => a.key),
      [ref(12) + '|wake_lead|early:' + H1]);
    const actions = reconcile(readFacts({ gh, rootRef: ref(10), now: T('02:00') })).due;
    assert.deepEqual(actions.filter(a => a.ref === ref(12)).map(a => a.key),
      [ref(12) + '|wake_lead|early:' + H1]);
  }
});

import { sessionDecision } from '../scripts/lib/reconcile-rules.mjs';
import { emit, list } from '../scripts/event.mjs';
import { prWatch } from '../scripts/reconcile.mjs';

test('只续已派工的当前会话，提示未合 PR 和审查，不动撤回或已合并项', () => {
  const child = { ref: ref(2), session: 'owner', stage: 'in_dev', waiting_on: 'owner', pr: 9 };
  const run = { root: ref(1), lead_session: 'local::lead', children: [child] };
  const facts = { children: [{ ref: ref(2), events: [{ type: 'dispatch' }], pr: { reviews: [{}] } }] };
  const [lead, owner] = prWatch(run, facts);
  assert.equal('queue_watch' in lead, false);
  assert.equal('queue_watch' in owner, false);
  const direct = prWatch({ ...run, mode: 'direct', acceptor_session: 'local::build' }, facts);
  assert.equal(direct.find(j => j.role === 'owner').build, 'local::build');
  assert.ok(direct.every(j => !('queue_watch' in j)));
  assert.equal(lead.expected, false);
  assert.match(owner.context, /未合 PR #9.*审查记录 1.*未解决/);
  assert.equal(owner.expected, true);
  facts.children[0].events.push({ type: 'withdraw' });
  assert.deepEqual(prWatch(run, facts).map(j => j.role), ['lead']);
  child.stage = 'merged';
  assert.equal(prWatch(run, facts)[0].context, '');
  assert.deepEqual(prWatch(run, { ...facts, root_closed: true }), []);
});

test('状态不明不唤醒，连续两次失败才换人，额度和账号故障单独处理', () => {
  const job = { session: 'owner', expected: true, dispatched: true };
  const decide = (phase, extra = {}, state = {}) => sessionDecision({
    ok: true, session_id: 'owner', phase, queued_count: 0, queue_paused: false, ...extra,
  }, job, state);
  assert.equal(decide('idle'), 'resume');
  assert.equal(decide('idle', { tool_in_flight: true }), 'busy');
  assert.equal(decide('errored', { queued_count: 1 }), 'busy');
  assert.equal(decide('unknown'), 'missing');
  for (const phase of ['waiting-answer', 'waiting-permission', 'archived']) assert.equal(decide(phase), 'rest');
  assert.equal(decide('running'), 'busy');
  assert.equal(decide('errored', {}, { attempts: 1 }), 'resume');
  assert.equal(decide('errored', {}, { attempts: 2 }), 'replace');
  assert.equal(decide('usage-limit', { suggested_route: true }), 'switch');
  assert.equal(decide('errored', { error: '401' }), 'report');
  assert.equal(decide('usage-limit', { suggested_route: true }, { switched: true }), 'report');
});

import { resumeContext } from '../scripts/reconcile.mjs';

test('续跑消息带跨页未解决意见、位置和链接，查询失败不等于没有意见', () => {
  const job = { context: '未合 PR #9', pulls: [{ repo: R, number: 9 }] };
  const text = resumeContext(job, args => {
    const second = args.includes('cursor=next');
    const thread = { isResolved: !second, path: 'a.js', line: 8,
      comments: { nodes: [{ url: 'https://example.org/issue/3', bodyText: second ? '缺边界判断' : '已修复' }] } };
    const reviewThreads = { nodes: [thread], pageInfo: { hasNextPage: !second, endCursor: 'next' } };
    return { data: { repository: { pullRequest: { reviewThreads } } } };
  });
  assert.match(text, /a.js:8 .*issue\/3 缺边界判断/);
  assert.doesNotMatch(text, /已修复/);
  assert.match(resumeContext(job, () => ({})), /未查到完整/);
});

test('等依赖或并发名额、CI、暂停转正式时不催空闲会话', () => {
  const AT = '2026-12-01T00:00:00Z';
  const pending = { ref: ref(2), stage: 'not_started', waiting_on: 'lead' };
  const owner = { ref: ref(3), stage: 'in_dev', session: 's', waiting_on: 'owner' };
  const run = { root: ref(1), lead_session: 'd::lead', children: [pending, owner], at: AT };
  const facts = { charter: {}, children: [{ ref: pending.ref, deps: { ready: false } },
    { ref: owner.ref, events: [{ type: 'dispatch', at: AT }], pr: { pending_checks: true } }] };
  assert.deepEqual(prWatch(run, facts).map(j => j.expected), [false, false]);
  facts.children[0].deps.ready = true;
  facts.charter.max_parallel = 1;
  facts.children[1].pr.pending_checks = false;
  owner.stage = 'accepted_draft';
  facts.children[1].events.push({ type: 'verdict_pass', note: '暂缓转正式：等前序' });
  assert.deepEqual(prWatch(run, facts).map(j => j.expected), [false, false]);
});

test('卡住后有新提交恢复探活，提交早于或等于卡住时间仍等待', () => {
  const child = { ref: ref(2), stage: 'in_dev', session: 's', waiting_on: 'owner' };
  const run = { root: ref(1), lead_session: 'd::lead', children: [child] };
  const commits = [{ at: '2026-12-01T01:00:00Z' }];
  const facts = { children: [{ ref: child.ref, events: [{ type: 'dispatch' },
    { type: 'blocked', at: '2026-12-01T02:00:00Z' }], pr: { commits } }] };
  assert.equal(prWatch(run, facts)[1].expected, false);
  commits.push({ at: '2026-12-01T02:00:00Z' });
  assert.equal(prWatch(run, facts)[1].expected, false);
  commits.push({ at: '2026-12-01T03:00:00Z' });
  assert.equal(prWatch(run, facts)[1].expected, true);
});

import { parallelSlotState } from '../scripts/lib/reconcile-rules.mjs';

test('视频确认只认派发后的授权评论，等待释放名额，恢复重新占用', () => {
  const comments = [{ id: 1, user: 'u', created_at: T('00:00'), body: `批准执行派发：2026-11-14 ${ref(11)} → 会话 s11（t）` },
    { id: 2, user: 'u', created_at: T('00:01'), body: '视频等待确认' },
    { id: 3, user: 'other', created_at: T('00:02'), body: '视频恢复制作' }];
  const data = { login: 'u', root: { ref: ref(10) }, children: [{ ref: ref(11), body: '> 子 issue · 执行类型 视频 · 每段一单', comments }] };
  for (const expected of [false, true]) {
    const f = toFacts(data, T('01:00'), { charter: { ...CHARTER, max_parallel: 1 } });
    assert.equal(parallelSlotState(f.children, f.charter, f.at).full, expected);
    assert.equal(prWatch(reconcile(f), f).at(-1).expected, expected);
    comments.push({ ...comments[2], id: 4, user: 'u' });
  }
});

test('直派和请示按当前责任人续跑，指纹反映新提交，合并队列不催促', () => {
  const c = child({ events: [ev('dispatch', T('00:00'))], pr: pr() });
  const f = facts([c], { charter: CHARTER });
  const row = { ref: c.ref, session: 'owner', waiting_on: 'lead' };
  const run = { mode: 'direct', children: [row], lead_session: 'bare' };
  for (const stage of ['not_started', 'awaiting_verdict', 'merge_ready']) {
    row.stage = stage;
    const [job] = prWatch(run, f);
    assert.equal(job.expected, true);
    assert.equal(job.device, null);
  }
  const old = prWatch(run, f)[0].progress;
  c.pr.head = H2;
  assert.notDeepEqual(prWatch(run, f)[0].progress, old);
  for (const patch of [{ merge_blockers: ['ci'] }, { auto_queued: true }]) {
    c.pr = pr(patch);
    assert.equal(prWatch(run, f)[0].expected, false);
  }
  c.pr = pr();
  run.mode = 'batch';
  row.stage = 'accepted_draft';
  row.waiting_on = 'owner';
  c.events.push({ type: 'verdict_pass', note: '暂缓转正式：前序' });
  assert.equal(prWatch(run, f)[1].expected, true);
  c.events.push({ type: 'ask_lead', id: 'q' });
  assert.deepEqual(prWatch(run, f).map(j => [j.role, j.expected]), [['lead', true]]);
});

test('4010 和普通用量描述不按鉴权或欠费处理', () => {
  const job = { session: 's' };
  const digest = { ok: true, phase: 'errored', session_id: 's', queued_count: 0, queue_paused: false };
  assert.equal(sessionDecision({ ...digest, error: 'usage balance 4010' }, job), 'resume');
  assert.equal(sessionDecision({ ...digest, error: 'HTTP 401' }, job), 'report');
});

test('一轮结束仍可续跑，先核实身份、等待、活动与队列状态', () => {
  const job = { session: 'owner', expected: true };
  const decide = (extra, state) => sessionDecision({
    ok: true, session_id: job.session, phase: 'finished', queued_count: 0, ...extra,
  }, job, state);
  for (const phase of ['idle', 'finished', 'completed']) {
    assert.equal(decide({ phase }), 'resume');
    assert.equal(decide({ phase, queue_paused: null }), 'resume');
    assert.equal(decide({ phase }, { idleSent: true }), 'rest');
  }
  assert.equal(decide({ session_id: 'other', concluded: true }), 'missing');
  for (const key of ['archived', 'closed', 'concluded', 'pending_question', 'waiting_user']) {
    assert.equal(decide({ [key]: true, running: true }), 'rest');
  }
  assert.equal(decide({ phase: 'unknown', tool_in_flight: true }), 'busy');
  assert.equal(decide({ phase: 'unknown', queued_count: 1 }), 'missing');
  for (const extra of [{ queued_count: 1 }, { queue_paused: true }, { queue_block: true }, { running: true }]) {
    assert.equal(decide(extra), 'busy');
  }
  for (const extra of [{ queued_count: null }, { queued_count: undefined }, { queue_paused: 0 }]) {
    assert.equal(decide(extra), 'missing');
  }
});

test('合作仓直派等待审查不催，有新意见或放行才续，入队后停止', () => {
  const c = child({ ref: partnerRepo + '#11', pr: pr({ draft: false }) });
  const f = facts([c], { charter: CHARTER });
  const run = { mode: 'direct', lead_session: 'owner', children: [{ ref: c.ref, stage: 'in_review' }] };
  const check = expected => {
    const [job] = prWatch(run, f);
    assert.equal(job.expected, expected);
    assert.equal(sessionDecision({ ok: true, session_id: 'owner', phase: 'finished', queued_count: 0 },
      { ...job, session: 'owner' }), expected ? 'resume' : 'rest');
  };
  c.pr.reviews.push({ at: T('00:50') });
  check(false);
  c.pr.reviews.push({ at: T('01:10') });
  check(true);
  c.events.push(ev('merge_requested', T('01:15')));
  check(false);
  c.pr.head = H2;
  c.pr.commits.push({ at: T('01:20'), sha: H2 });
  check(false);
  c.pr.label_at = T('01:30');
  c.pr.auto_queued = true;
  check(true);
  c.pr.auto_queued = false;
  c.events.push(ev('merge_requested', T('01:40'), { head: H2 }));
  check(false);
});

test('合作仓非直派放行并自动入队后不催主控', () => {
  const c = child({ ref: partnerRepo + '#11', pr: pr({ draft: false, auto_queued: true }) });
  const f = facts([c], { charter: CHARTER });
  const run = { mode: 'batch', lead_session: 'lead', children: [{ ref: c.ref, stage: 'merge_ready', waiting_on: 'lead' }] };
  assert.equal(prWatch(run, f)[0].expected, false);
  c.pr.auto_queued = false;
  assert.equal(prWatch(run, f)[0].expected, true);
});

test('直派缺少提交时间时按转正式时间筛审查，时间均缺仍处理有效意见', () => {
  const c = child({ ref: partnerRepo + '#11', pr: pr({ draft: false, commits: [], reviews: [{ at: T('01:10') }] }) });
  const f = facts([c], { charter: CHARTER });
  const run = { mode: 'direct', lead_session: 'owner', children: [{ ref: c.ref, stage: 'in_review' }] };
  assert.equal(prWatch(run, f)[0].expected, true);
  c.pr.ready_at = T('01:20');
  assert.equal(prWatch(run, f)[0].expected, false);
  c.pr.reviews.push({ at: T('01:30') });
  assert.equal(prWatch(run, f)[0].expected, true);
});

test('派单以最后一条为准，未派和撤回不入表，主控和无派单直派只可续跑', () => {
  const child = { ref: ref(11), session: 'owner', stage: 'in_dev', waiting_on: 'owner' };
  const run = { root: ref(1), lead_session: 'lead', children: [child] };
  const events = [];
  const watch = () => prWatch(run, { children: [{ ref: child.ref, events }] }).map(j => [j.address, j.dispatched]);
  assert.deepEqual(watch(), [['lead', false]]);
  const gh = ghFrom(parentFixture());
  const route = { agent: 'codex', model: 'test-model', kind: '逻辑', route_index: 0 };
  emit({ gh, type: 'dispatch', itemRef: ref(11), session: 'owner', route });
  events.push(list({ gh, itemRef: ref(11) }).events.at(-1));
  assert.deepEqual(watch(), [['lead', false], ['owner', true]]);
  for (const valid of ['praise-write-logic', { agent: 'codex', model: 'test-model' }]) {
    events.push({ type: 'dispatch', session: 'owner', route: valid });
    assert.deepEqual(watch(), [['lead', false], ['owner', true]]);
  }
  for (const broken of ['', '   ', {}, null, [], { agent: 'codex' }, { ...route, model: '' }]) {
    events.push({ type: 'dispatch', session: 'owner', route: broken });
    assert.deepEqual(watch(), [['lead', false], ['owner', false]]);
  }
  events.push({ type: 'dispatch', session: 'owner' });
  assert.deepEqual(watch(), [['lead', false], ['owner', false]]);
  events.push({ type: 'withdraw' });
  assert.deepEqual(watch(), [['lead', false]]);
  events.length = 0;
  run.mode = 'direct';
  assert.deepEqual(watch(), [['lead', false]]);
});

test('缺明确派单时只允许续跑，切换与换人改为上报一次', () => {
  const digest = { ok: true, session_id: 'worker', queued_count: 0 };
  for (const [phase, action] of [['usage-limit', 'switch'], ['errored', 'replace']]) {
    const error = { ...digest, phase, suggested_route: true };
    const state = { attempts: 2 };
    const base = { session: 'worker', expected: true };
    assert.equal(sessionDecision(error, { ...base, dispatched: true }, state), action);
    for (const job of [base, { ...base, dispatched: false }, { ...base, dispatched: 'true' }]) {
      assert.equal(sessionDecision({ ...digest, phase: 'idle' }, job), 'resume');
      assert.equal(sessionDecision(error, job, state), 'report');
      assert.equal(sessionDecision(error, job, { ...state, reported: true }), 'hold');
    }
  }
});

test('从未被进展覆盖的首条阻塞计时，重复阻塞不改变续跑标记', () => {
  const c = child({ events: [ev('dispatch', T('00:00'), { session: 'owner' }), ev('blocked', T('00:01'))] });
  const run = { children: [{ ref: c.ref, session: 'owner', stage: 'in_dev', waiting_on: 'owner' }] };
  const check = at => prWatch({ ...run, at }, facts([c]))[0];
  assert.equal(check().expected, false);
  assert.equal(check('invalid').expected, false);
  assert.equal(check(T('00:30')).expected, false);
  const first = check(T('00:31'));
  assert.equal(first.expected, true);
  c.events.push(ev('blocked', T('00:32')));
  for (const at of ['00:33', '01:02', '01:32']) assert.deepEqual(check(T(at)), first);
  c.events.push(ev('ask_lead', T('01:33'), { resolves: 'question' }));
  assert.notDeepEqual(check(T('01:33')).progress, first.progress);
  c.events.push(ev('blocked', T('01:34')));
  assert.equal(check(T('01:35')).expected, false);
  for (const type of ['ask_lead', 'dispatch', 'self_check', 'prereview', 'ready_for_verdict',
    'verdict_pass', 'verdict_revise', 'ready']) {
    c.events.push(ev(type, T('01:35'), { resolves: 'question', session: 'owner' }));
    assert.equal(check(T('01:35')).expected, true, type);
    c.events.pop();
  }
});

test('#441 交接后旧阻塞不再叫醒，打回、重新派单和新提交恢复续跑', () => {
  const c = child({ events: [ev('dispatch', T('00:00'), { session: 'owner' }), ev('blocked', T('00:01'))] });
  const row = { ref: c.ref, session: 'owner', stage: 'in_dev', waiting_on: 'owner' };
  const run = { at: T('04:00'), lead_session: 'lead', children: [row] };
  const f = facts([c], { handoff_at: T('01:00') });
  const check = () => prWatch(run, f).map(j => j.expected);
  assert.deepEqual(check(), [false, false]);
  for (const result of ['待上线后核', '通过', '待人工手测', '打回要改']) {
    const comments = ['[批准执行] 交接验收', `[BUILD] 总 issue 验收 · 第 1 次：${result}`]
      .map((body, i) => ({ id: i + 1, user: 'praisebuild[bot]', created_at: T(`0${i + 1}:00`), body }));
    const parsed = toFacts({ root: { ref: ref(10), state: 'open', comments }, children: [], prs: [] }, run.at);
    assert.equal(parsed.handoff_at, f.handoff_at);
    assert.equal(parsed.build_accept_at, T('02:00'));
    f.build_accept_at = parsed.build_accept_at;
    f.build_accept_settled = parsed.build_accept_settled;
    const revise = result === '打回要改';
    assert.deepEqual(check(), [false, revise]);
    const finished = { ...run, children: [{ ...row, stage: 'merged' }] };
    const roles = patch => prWatch(finished, { ...f, ...patch }).map(j => j.role);
    assert.deepEqual(roles({}), revise ? ['lead'] : [], result);
    assert.deepEqual(roles({ handoff_at: T('03:00') }), ['lead']);
    assert.deepEqual(roles({ build_accept_at: undefined }), ['lead']);
    assert.deepEqual(prWatch(run, f).map(j => j.role), ['lead', 'owner']);
    c.events.push(ev('ask_lead', T('00:30'), { id: 'question' }));
    assert.deepEqual(check(), [revise]);
    c.events.pop();
  }
  f.handoff_at = f.build_accept_at;
  assert.deepEqual(check(), [false, true]);
  f.handoff_at = T('02:30');
  assert.deepEqual(check(), [false, false]);
  c.events.push(ev('ask_lead', T('03:00'), { id: 'new' }));
  assert.deepEqual(check(), [true]);
  c.events.pop();
  c.events.push(ev('dispatch', T('03:00'), { session: 'owner' }));
  assert.deepEqual(check(), [false, true]);
  c.events.pop();
  c.pr = { commits: [{ at: T('03:00') }] };
  assert.deepEqual(check(), [false, true]);
});

test('#566 SC11 上游合入提醒 Lead，补合后提醒键改变', () => {
  const c = child({ pr: pr(), events: [ev('dispatch', T('01:00'), { note: '预开工' })], deps: { review: H1 } });
  const due = () => reconcile(facts([c], { charter: CHARTER })).due;
  const [first] = due();
  assert.equal(first.target, 'lead');
  assert.match(first.reason, /复判/);
  assert.equal(due()[0].key, first.key);
  c.deps.review = H2;
  assert.notEqual(due()[0].key, first.key);
});

test('#583 复判结论投给原执行会话，重试键稳定，补合换键', () => {
  const c = child({ pr: pr(), events: [ev('dispatch', T('01:00'), { session: 'owner', note: '预开工' })],
    deps: { decision: { head: H1, note: '要改：接口', id: 'first' } } });
  const due = () => reconcile(facts([c], { charter: CHARTER })).due[0];
  const first = due();
  assert.equal(first.target, 'owner');
  assert.match(first.reason, /要改：接口/);
  assert.doesNotMatch(first.key, /\|note\|/);
  assert.match(first.reason, /upstream_ack/);
  assert.equal(due().key, first.key);
  c.deps.deliveryId = 'retry1';
  const retried = due();
  assert.notEqual(retried.key, first.key);
  assert.equal(retried.target, first.target);
  assert.match(retried.reason, /retry1/);
  assert.equal(due().key, retried.key);
  c.deps.decision.head = H2;
  assert.notEqual(due().key, first.key);
});

const waitingDeps = () => ({ ready: false, pending: [ref(12)], reviews: [], problems: [] });
const earlyDispatch = ev('dispatch', T('00:00'), { session: 's11', note: '预开工' });

test('#657 SC1：现读失败检查，开发和返工草稿立即提醒，正常检查不误报', () => {
  const fixture = liveFixture();
  fixture[`api repos/${R}/issues/11/comments?per_page=100&page=1`].pop();
  const gh = Object.assign(args => fixture[args.join(' ')], { __login: 'lead-account', owner: 'lead-account' });
  for (const conclusion of ['success', 'skipped', 'failure']) {
    fixture[`api repos/${R}/commits/${H1}/check-runs?per_page=100`].check_runs = [
      { status: 'completed', conclusion, completed_at: T('00:35') },
    ];
    const f = readFacts({ gh, rootRef: ref(10), now: T('00:36') });
    const c = f.children[0];
    c.deps = waitingDeps();
    for (const events of [[earlyDispatch], [earlyDispatch, ev('verdict_revise', T('00:31'))]]) {
      c.events = events;
      assert.deepEqual(dueOf(f), conclusion === 'failure' ? ['wake_owner@11'] : []);
    }
    c.deps.ready = true;
    assert.deepEqual(dueOf(f), []);
  }
});

test('#657 SC2：上游未合 7140 分钟无提交，仍看护开发和返工会话', () => {
  for (const events of [[earlyDispatch], [earlyDispatch, ev('verdict_revise', T('00:30'))]]) {
    const c = child({ events, pr: pr(), deps: waitingDeps() });
    const f = facts([c], { at: '2026-11-19T00:00:00Z', charter: CHARTER });
    assert.deepEqual(dueOf(f), ['wake_owner@11']);
    assert.match(reconcile(f).due[0].reason, /7140 分钟/);
    assert.equal(prWatch(reconcile(f), f).find(j => j.role === 'owner').expected, true);
    c.deps.reviews.push({ ok: true });
    assert.deepEqual(dueOf(f), ['wake_owner@11']);
    c.pr.pending_checks = true;
    assert.deepEqual(dueOf(f), []);
    assert.equal(prWatch(reconcile(f), f).find(j => j.role === 'owner').expected, false);
  }
});

test('#657 SC3：上游未合不催验收、转正式、复核或合并', () => {
  for (const [event, overrides] of [
    ['ready_for_verdict', {}], ['verdict_pass', {}], ['verdict_pass', { head: H2 }],
    ['verdict_pass', { draft: false, ready_at: T('02:00'), label_at: T('03:00') }],
  ]) {
    const c = child({ events: [earlyDispatch, ev(event, T('01:30'))], pr: pr(overrides), deps: waitingDeps() });
    const f = facts([c], { charter: CHARTER });
    assert.deepEqual(dueOf(f), []);
    assert.ok(prWatch(reconcile(f), f).every(j => !j.expected));
  }
});

for (const minutes of [29, 30, 359, 360, 361]) {
  test(`#657 绿 CI 边界：上游未合，开发或返工 ${minutes} 分钟不催待验收`, () => {
    const at = new Date(Date.parse(T('01:00')) + minutes * 60_000).toISOString();
    for (const events of [[earlyDispatch], [earlyDispatch, ev('verdict_revise', T('00:30'))]]) {
      const c = child({ events, deps: waitingDeps(), pr: pr({
        failed_checks: false, last_check_completed_at: T('01:00'),
      }) });
      const f = facts([c], { at, charter: CHARTER });
      assert.deepEqual(dueOf(f), minutes > 360 ? ['wake_owner@11'] : []);
      if (minutes > 360) {
        const [notice] = reconcile(f).due;
        assert.match(notice.reason, /361 分钟没有新提交/);
        assert.doesNotMatch(notice.reason, /待验收/);
      }
    }
  });
}

test('#675 SC11：searchRoots 独立单章程搜索排除子 issue（-label:子issue 且跳过 declaredParent），真独立单缺章程照报、真总单照常', () => {
  const fixture = searchFixture();
  const realRoot = listedIssue(R, 400, {
    labels: [{ name: '总issue' }],
    body: '> 总 issue',
  });
  fixture[searchKey].items = [realRoot];
  fixture[commentsKey(R, 400)] = [charterComment];
  fixture[timelineKey(R, 400)] = [];
  fixture[`api repos/${R}/issues/400/sub_issues?per_page=100`] = [];
  const childByLabel = listedIssue(R, 401, {
    labels: [{ name: '子issue' }],
    body: '普通正文',
  });
  const childByParent = listedIssue(R, 402, {
    labels: [],
    body: `> 子 issue · 总 issue：${ref(400)} · 目标分支：main`,
  });
  const closedChildByParent = listedIssue(R, 403, {
    state: 'closed',
    closed_at: T('01:00'),
    labels: [],
    body: `> 子 issue · 总 issue：${ref(400)}`,
  });
  const realStandaloneWithCharter = listedIssue(R, 404, {
    labels: [],
    body: '> 独立 issue · 目标分支：main',
  });
  const realStandaloneMissingCharter = listedIssue(R, 405, {
    labels: [],
    body: '> 独立 issue · 目标分支：main',
  });
  fixture[standaloneSearchKey].items = [childByLabel, childByParent, realStandaloneWithCharter, realStandaloneMissingCharter];
  fixture[closedSearchKey].items = [closedChildByParent];
  fixture[commentsKey(R, 404)] = [{
    ...charterComment,
    body: `<!-- approve-exec:charter v1 ${JSON.stringify({ ...CHARTER, mode: 'direct' })} -->`,
  }];
  fixture[timelineKey(R, 404)] = [];
  fixture[`api repos/${R}/issues/404/sub_issues?per_page=100`] = [];
  // 真独立单评论里提到「批准执行章程」但没有有效章程标记，应照常报缺章程
  fixture[commentsKey(R, 405)] = [{
    id: 4051,
    user: { login: 'lead-account' },
    created_at: T('01:00'),
    body: '讨论批准执行章程格式，但还没落盘',
  }];

  const calls = [];
  const gh = Object.assign((args) => {
    const key = args.join(' ');
    calls.push(key);
    assert.ok(Object.hasOwn(fixture, key), `unexpected gh call: ${key}`);
    return fixture[key];
  }, { __login: 'lead-account', owner: 'lead-account' });

  const candidates = searchRoots(gh, 'lead-account', null, T('02:00'));
  assert.ok(calls.some((c) => c.includes(encodeURIComponent('-label:子issue'))), '独立单搜索须带 -label:子issue');
  assert.deepEqual(candidates.map((c) => c.ref), [ref(400), ref(404), ref(405)]);

  calls.length = 0;
  const out = reconcileSearch({ gh, login: 'lead-account', installationOwner: null, now: T('02:00') });
  assert.deepEqual(out.skipped, [{ root: ref(405), reason: '评论中未读到有效运行章程' }]);
  assert.deepEqual(out.runs.map((r) => r.root), [ref(400), ref(404)]);
  assert.equal(calls.some((c) => /\/issues\/40[123]\//.test(c)), false);
});

function stalledRun() {
  const fixture = searchFixture();
  const comments = fixture[commentsKey(R, 11)];
  comments.pop();
  const pull = fixture[`api repos/${R}/pulls/5`];
  const checks = fixture[`api repos/${R}/commits/${H1}/check-runs?per_page=100`].check_runs;
  checks.push({ name: 'local-review', status: 'queued', started_at: T('01:00'), app: { id: 5356740 }, head_sha: H1 });
  const gh = Object.assign(args => fixture[args.join(' ')], { __login: 'lead-account', owner: 'lead-account' });
  const read = time => readFacts({ gh, rootRef: ref(10), now: T(time) });
  return { read, checks, pull, gh, comments, fixture };
}

test('#711 SC1 本地审查单独计时，真实 CI 未结束时不催', () => {
  const { read, checks } = stalledRun();
  checks[0].completed_at = T('00:35');
  for (const status of ['queued', 'in_progress']) {
    checks[1].status = status;
    assert.deepEqual(dueOf(read('01:29')), []);
    const f = read('01:31');
    assert.equal(f.children[0].pr.pending_checks, false);
    assert.deepEqual(dueOf(f), ['wake_owner@11']);
    assert.match(reconcile(f).due[0].reason, /派审查/);
  }
  checks.push({ status: 'in_progress', name: 'test' });
  assert.deepEqual(dueOf(read('02:00')), []);
});

test('#711 SC2 冲突观察满 15 分钟，草稿和正式版都只催当前提交', () => {
  for (const draft of [true, false]) {
    const c = child({ pr: pr({ draft, conflict_since: T('01:01') }) });
    assert.deepEqual(dueOf(facts([c], { at: T('01:15') })), []);
    const due = reconcile(facts([c], { at: T('01:17') })).due;
    assert.deepEqual(due.map(a => a.target), ['owner']);
    assert.match(due[0].reason, /合并 main 解冲突后复测/);
    c.pr.commits.push({ sha: H2, at: T('01:16') });
    c.pr.head = H2;
    assert.deepEqual(dueOf(facts([c], { at: T('01:17') })), []);
  }
});

test('#711 SC3 卡住转交附原文，进展取消，直派交 BUILD', () => {
  const blocked = ev('blocked', T('01:00'), { id: 'b', note: '工具 connection closed' });
  const c = child({ events: [ev('dispatch', T('00:01')), blocked], pr: pr() });
  const f = facts([c], { at: T('01:29') });
  assert.deepEqual(dueOf(f), []);
  f.at = T('01:31');
  const [a] = reconcile(f).due;
  assert.equal(a.target, 'lead');
  assert.match(a.reason, /工具 connection closed.*按会话失联接手/);
  f.at = T('01:36');
  assert.equal(reconcile(f).due[0].key, a.key);
  f.root = c.ref;
  f.charter = { ...CHARTER, mode: 'direct' };
  blocked.note = '缺依赖';
  assert.equal(reconcile(f).due[0].target, 'build');
  assert.doesNotMatch(reconcile(f).due[0].reason, /按会话失联接手/);
  c.events.push(ev('upstream_ack', T('01:35')));
  assert.deepEqual(reconcile(f).due, []);
});

test('#711 SC4 回放 #691，首次冲突跨轮计时，同一状态每个收件人只敲一次', t => {
  const { gh, comments, pull } = stalledRun();
  pull.mergeable = false;
  const event = ev('blocked', T('01:00'), { id: 'b', note: 'MCP_CONNECTION_CLOSED' });
  comments.push({ id: 3, user: { login: 'lead-account' }, created_at: event.at,
    body: `<!-- approve-exec:event v1 ${JSON.stringify(event)} -->` });
  const dir = mkdtempSync(join(tmpdir(), 'stall-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = new Set();
  function ring(time) {
    const result = reconcileSearch({ gh, login: 'lead-account', now: T(time), cacheFile: join(dir, 'roots.json') });
    assert.deepEqual(result.skipped, []);
    const fresh = result.runs[0].due.filter(a => !seen.has(a.key));
    for (const a of fresh) seen.add(a.key);
    return fresh;
  }
  assert.deepEqual(ring('01:15'), []);
  const due = ring('01:31');
  assert.deepEqual(due.map(a => a.target).sort(), ['lead', 'owner']);
  assert.match(due.find(a => a.target === 'lead').reason, /按会话失联接手/);
  assert.match(due.find(a => a.target === 'owner').reason, /解冲突/);
  assert.deepEqual(ring('01:36'), []);
});

test('#711 SC3 异机直派只由 BUILD 所在机投递卡住事件，投递地址与作者隔离', () => {
  const { fixture, gh, comments } = stalledRun();
  const owner = 'a'.repeat(64);
  const build = 'b'.repeat(64);
  const charter = { ...CHARTER, mode: 'direct', acceptor_session: build + '::accept' };
  fixture[searchKey].items = [];
  fixture[standaloneSearchKey].items = [listedIssue(R, 11)];
  fixture[`api repos/${R}/issues/11`] = listedIssue(R, 11);
  fixture[`api repos/${R}/issues/11/sub_issues?per_page=100`] = [];
  comments.unshift({ ...charterComment, body: `<!-- approve-exec:charter v1 ${JSON.stringify(charter)} -->` });
  const event = ev('blocked', T('01:00'), { id: 'b', note: '缺依赖' });
  comments.push({ id: 3, user: { login: 'lead-account' }, created_at: event.at,
    body: `<!-- approve-exec:event v1 ${JSON.stringify(event)} -->` });
  const deliveries = selfDevice => {
    const result = reconcileSearch({ gh, login: 'lead-account', now: T('01:31'), selfDevice, reconcileDevices: [owner, build] });
    assert.deepEqual(result.skipped, []);
    return result.runs.flatMap(run => run.due.map(a => [a.target, run.lead_session]));
  };
  assert.deepEqual(deliveries(owner), []);
  assert.deepEqual(deliveries(build), [['build', charter.acceptor_session]]);
});

test('#711 SC3 同一提交的新卡住事件独立计时，断连提示不被旧原因遮住', () => {
  const c = child({ pr: pr(), events: [
    ev('dispatch', T('00:10'), { session: 'owner' }),
    ev('blocked', T('01:00'), { id: 'a', note: '缺依赖' }),
    ev('blocked', T('01:20'), { id: 'b', note: 'MCP_CONNECTION_CLOSED' }),
  ] });
  const due = time => reconcile(facts([c], { at: T(time) })).due;
  const [first] = due('01:30');
  assert.match(first.reason, /缺依赖/);
  assert.equal(due('01:49')[0].key, first.key);
  const [next] = due('01:50');
  assert.notEqual(next.key, first.key);
  assert.match(next.reason, /MCP_CONNECTION_CLOSED.*按会话失联接手/);
  assert.equal(due('01:55')[0].key, next.key);
});

test('#711 SC1 预开工草稿等待依赖时只探活，依赖齐备才派审', () => {
  const c = child({ events: [earlyDispatch], deps: waitingDeps(), pr: pr({
    review_since: T('01:00'), last_check_completed_at: T('01:00'),
  }) });
  const f = facts([c], { at: T('01:30'), charter: CHARTER });
  assert.deepEqual(dueOf(f), []);
  f.at = T('07:01');
  assert.match(reconcile(f).due[0].reason, /361 分钟没有新提交/);
  c.deps.ready = true;
  assert.match(reconcile(f).due[0].reason, /派审查/);
});

test('#711 SC5 回放 #777：上游复判已升级但未签收，卡住仍单独叫醒 lead 一次', () => {
  const reviews = [H1, H2].map(head => ({
    head, decision: { head, note: '不用改：已核实' }, delivery: { id: head.slice(0, 16), received: false },
  }));
  const c = child({
    deps: { ready: false, pending: [], reviews },
    events: [ev('dispatch', T('17:00'))],
    pr: pr({ review_since: T('17:35') }),
  });
  const f = facts([c], { at: T('18:10') });
  c.events.push(ev('blocked', T('17:48'), { id: 'b', note: 'MCP_CONNECTION_CLOSED' }));
  const escalated = reconcile(f).due;
  assert.equal(escalated.length, 2);
  for (const a of escalated) assert.match(a.key, /wake_owner\|review:/);
  const seen = new Set(escalated.map(a => a.key));
  function ring(time) {
    f.at = T(time);
    const fresh = reconcile(f).due.filter(a => !seen.has(a.key));
    for (const a of fresh) seen.add(a.key);
    return fresh;
  }
  const due = ring('18:18');
  assert.deepEqual(due.map(a => a.target), ['lead']);
  assert.match(due[0].reason, /MCP_CONNECTION_CLOSED.*按会话失联接手/);
  assert.deepEqual(ring('18:23'), []);
  c.events.pop();
  assert.match(ring('18:28')[0].key, /wake_owner\|local-review:/);
  c.pr.conflict_since = T('18:15');
  assert.match(ring('18:30')[0].key, /wake_owner\|conflict:/);
});

test('#711 SC5 上游结论未明确、要求修改或刚签收时，排队不催派审，卡住仍交 lead', () => {
  const sent = { head: H1, decision: { head: H1, note: '不用改：已核实' }, delivery: { id: 'a', received: false } };
  const received = { ...sent, delivery: { id: 'a', received: true, receipt: { at: T('01:55') } } };
  for (const deps of [
    { review: H1 },
    { reviews: [sent, { head: H2 }] },
    { problems: ['暂时无法核实上游合入记录'] },
    { problems: ['前置撤回'], reviews: [sent] },
    { reviews: [{ ...sent, needsChange: true, decision: { head: H1, note: '要改：补测' } }] },
    { reviews: [received] },
  ]) {
    const c = child({ deps: { ...deps, ready: false }, pr: pr({ review_since: T('01:05') }),
      events: [ev('dispatch', T('00:01'))] });
    const f = facts([c], { at: T('02:00') });
    assert.equal(reconcile(f).due.some(a => a.key.includes('|local-review:')), false, JSON.stringify(deps));
    c.events.push(ev('blocked', T('01:15'), { id: 'b', note: '断连' }));
    assert.ok(reconcile(f).due.some(a => a.target === 'lead' && a.key.includes('|blocked:')));
  }
});

test('#852 卡住满半小时才提醒，类型不参与去重，也不从原因猜测', () => {
  for (const [blocker, label] of [['tech', '技术卡住'], ['need-user', '要用户点名'], [undefined, '未注明']]) {
    const c = child({ events: [ev('dispatch', T('00:01')),
      ev('blocked', T('01:00'), { id: 'b', blocker, note: '缺依赖' })], pr: pr() });
    const f = facts([c], { at: T('01:29') });
    assert.deepEqual(reconcile(f).due, []);
    f.at = T('01:30');
    const [lead] = reconcile(f).due;
    assert.equal(lead.target, 'lead');
    assert.equal(lead.reason, `卡住类型：${label}\n执行会话卡住已满 30 分钟：缺依赖`);
    f.root = c.ref;
    f.charter = { ...CHARTER, mode: 'direct' };
    const [build] = reconcile(f).due;
    assert.equal(build.target, 'build');
    assert.equal(build.blocker, blocker);
    assert.equal(build.reason, lead.reason);
    assert.equal(build.key, `${c.ref}|wake_lead|blocked:${c.pr.head}:b`);
  }
});

test('#852 异机投递保留原执行地址，BUILD 只作为收件人', () => {
  const { fixture, gh, comments } = stalledRun();
  const owner = 'a'.repeat(64);
  const build = 'b'.repeat(64);
  const charter = { ...CHARTER, mode: 'direct', acceptor_session: build + '::accept' };
  fixture[searchKey].items = [];
  fixture[standaloneSearchKey].items = [listedIssue(R, 11)];
  fixture[`api repos/${R}/issues/11`] = listedIssue(R, 11);
  fixture[`api repos/${R}/issues/11/sub_issues?per_page=100`] = [];
  comments.unshift({ ...charterComment, body: `<!-- approve-exec:charter v1 ${JSON.stringify(charter)} -->` });
  const event = ev('blocked', T('01:00'), { id: 'b', blocker: 'tech', note: '缺依赖' });
  comments.push({ id: 3, user: { login: 'lead-account' }, created_at: event.at,
    body: `<!-- approve-exec:event v1 ${JSON.stringify(event)} -->` });
  const result = reconcileSearch({ gh, login: 'lead-account', now: T('01:31'), selfDevice: build, reconcileDevices: [owner, build] });
  const [run] = result.runs;
  assert.equal(run.lead_session, charter.acceptor_session);
  assert.equal(run.due[0].owner_session, charter.lead_session);
  assert.equal(run.due[0].blocker, 'tech');
});

test('#852 公开仓异机直派缺本地映射时还原执行地址，离线不发送占位符', t => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-852-'));
  const owner = 'a'.repeat(64);
  const build = 'b'.repeat(64);
  const env = {
    AI_WORKSPACE_LOCAL_VALUES: join(dir, 'local-values.json'),
    APPROVE_EXEC_SESSION_REF_STORE: join(dir, 'empty.json'),
    HOME: dir, PATH: dir, APPROVE_EXEC_STATE_DIR: dir,
    APPROVE_EXEC_SELF_DEVICE: build,
    APPROVE_EXEC_RECONCILE_DEVICES: [owner, build].join(','),
  };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(env.AI_WORKSPACE_LOCAL_VALUES, JSON.stringify({
    device_ids: { m3max: owner, 'm4-pro': build }, session_ids: { build: 'accept' },
  }));
  const { fixture, comments } = stalledRun();
  const charter = { ...CHARTER, mode: 'direct', lead_session: `local:m3max@${ref(11)}`, acceptor_session: 'local:build' };
  fixture[searchKey].items = [];
  fixture[standaloneSearchKey].items = [listedIssue(R, 11)];
  fixture[`api repos/${R}/issues/11`] = listedIssue(R, 11);
  fixture[`api repos/${R}/issues/11/sub_issues?per_page=100`] = [];
  comments.length = 0;
  comments.push({ ...charterComment, body: `<!-- approve-exec:charter v1 ${JSON.stringify(charter)} -->` });
  for (const event of [ev('dispatch', T('00:02'), { session: 'local:m3max@local:1' }),
    ev('blocked', T('01:00'), { id: 'b', blocker: 'tech', note: '缺依赖' })]) {
    comments.push({ id: comments.length + 1, user: charterComment.user, created_at: event.at,
      body: `<!-- approve-exec:event v1 ${JSON.stringify(event)} -->` });
  }
  // 走 CLI 默认的双机分工。只替换 ssh 可执行文件，避免 remoteRunner 改变跳过同伴查询的条件。
  const file = join(dir, 'fixture.json');
  writeFileSync(file, JSON.stringify(fixture));
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh
case "$*" in
  *"'lead' '${ref(11)}'"*) [ "$SOURCE" = lead ] && echo '${owner}::exec' ;;
  *"'child' '${ref(11)}' 'local:1'"*)
    case "$SOURCE" in
      child) echo '${owner}::exec' ;;
      bare) echo exec ;;
      other) echo '${build}::exec' ;;
    esac ;;
esac
exit 0
`, { mode: 0o755 });
  for (const source of ['lead', 'child', 'bare', 'other', 'offline']) {
    const cli = spawnSync(process.execPath, [CLI, '--roots-from-search', '--now', T('01:31'), '--gh-fixture', file],
      { encoding: 'utf8', env: { ...env, SOURCE: source } });
    assert.equal(cli.status, 0, cli.stderr);
    const result = JSON.parse(cli.stdout);
    assert.deepEqual(result.skipped, []);
    const [run] = result.runs;
    assert.equal(run.lead_session, build + '::accept');
    assert.equal(run.due[0].owner_session, ['other', 'offline'].includes(source) ? null : owner + '::exec', source);
  }
});

const waiting = ev('waiting', T('11:00'), { what: '等上游合入', until: T('13:00'), evidence: 'reminder-42' });

test('#879 子单到点前不催，过点沿用原期限并附等待原文', () => {
  const c = child({ pr: pr(), events: [waiting] });
  assert.deepEqual(dueOf(facts([c])), []);
  const [job] = reconcile(facts([c], { at: T('13:01') })).due;
  assert.equal(job.action, 'wake_owner');
  for (const field of ['what', 'until', 'evidence']) assert.ok(job.reason.includes(waiting[field]));
  c.pr.commits.push({ sha: H2, at: T('12:59') });
  assert.deepEqual(dueOf(facts([c], { at: T('13:01') })), []);
});

test('#879 回放总单等到当地 11 点，11 点半仍未交接叫醒 lead', () => {
  const at = '2026-12-28T09:00:00+08:00';
  const event = { ...waiting, ref: ref(10), at, until: '2026-12-28T11:00:00+08:00' };
  const comment = { id: 9, user: 'owner', created_at: at, body: '<!-- approve-exec:event v1 ' + JSON.stringify(event) + ' -->' };
  const data = { login: 'owner', root: { ref: ref(10), comments: [comment] },
    children: [{ ref: ref(11), closed_at: at, comments: [] }] };
  const replay = time => toFacts(data, '2026-12-28T' + time + ':00+08:00');
  assert.deepEqual(dueOf(replay('10:59')), []);
  assert.deepEqual(dueOf(replay('11:30')), ['wake_lead@10']);
  assert.ok(reconcile(replay('11:30')).due[0].reason.includes(event.evidence));
});

test('#879 等待不压住冲突、检查失败、卡住和请示', () => {
  const c = child({ pr: pr({ conflict_since: T('11:45') }), events: [waiting] });
  assert.match(reconcile(facts([c])).due[0].reason, /冲突/);
  c.pr = pr({ failed_checks: true });
  c.deps = { ready: false, pending: ['upstream'] };
  assert.match(reconcile(facts([c])).due[0].reason, /检查失败/);
  c.events.push(ev('blocked', T('11:30')), ev('ask_lead', T('11:01'), { id: 'ask' }));
  assert.deepEqual(dueOf(facts([c])), ['wake_lead@11', 'wake_lead@11']);
});

test('#879 新提交、转阶段或完成合入后，开发期等待不再压住后续动作', () => {
  const old = { ...waiting, at: T('02:00') };
  const cases = [
    child({ pr: pr({ commits: [{ at: T('03:00'), sha: H2 }] }), events: [ev('dispatch', T('01:00'))] }),
    child({ pr: pr(), events: [ev('ready_for_verdict', T('03:00'))] }),
    child({ ref: partnerRepo + '#11', pr: pr({ draft: false, ready_at: T('04:00'), label_at: T('05:00') }),
      events: [ev('verdict_pass', T('03:00'))] }),
  ];
  for (const c of cases) {
    const f = facts([c], { charter: CHARTER });
    const expected = reconcile(f).due;
    assert.equal(expected.length, 1);
    if (c === cases[2]) assert.equal(expected[0].action, 'request_merge');
    c.events.push(old);
    assert.deepEqual(reconcile(f).due, expected);
  }
});

test('#879 直派合入后不沿用开发期等待', () => {
  const c = child({ events: [waiting], pr: pr({ merged: true, merged_at: T('11:20') }) });
  const f = facts([c], { root: c.ref, charter: { ...CHARTER, mode: 'direct' } });
  assert.deepEqual(dueOf(f), ['wake_owner@11']);
});

test('#879 直派闭单等待跨过截止时间，缓存不能漏掉交接提醒', t => {
  const { fixture, run, lead, direct } = rootRounds(t);
  const event = { ...waiting, ref: ref(10), at: T('09:05'), until: T('11:00') };
  fixture[closedSearchKey].items = [listedIssue(R, 10, { state: 'closed', closed_at: T('09:00'), updated_at: event.at })];
  fixture[commentsKey(R, 10)] = [direct, { id: 2, user: direct.user, created_at: event.at,
    body: `<!-- approve-exec:event v1 ${JSON.stringify(event)} -->` }];
  assert.deepEqual(run(lead, T('09:35')).runs, []);
  const after = run(lead, T('11:30'));
  assert.deepEqual(after.runs.flatMap(r => r.due.map(d => d.action)), ['wake_owner']);
  assert.ok(after.runs[0].due[0].reason.includes(event.evidence));
});

test('#879 普通闭单仍复用已交接缓存，满七天后不追加读取', t => {
  const { fixture, run, lead, direct, calls } = rootRounds(t);
  const issue = listedIssue(R, 10, { state: 'closed', closed_at: '2026-11-07T11:30:00Z', updated_at: T('09:10') });
  fixture[closedSearchKey].items = [issue];
  fixture[commentsKey(R, 10)] = [direct, { ...direct, id: 2, created_at: issue.updated_at,
    body: '[批准执行] 交接验收 ' + ref(10) }];
  assert.deepEqual(run(lead, T('10:00')).runs, []);
  assert.equal(run(lead, T('11:00')).cache_hits, 1);
  assert.deepEqual(calls, [searchKey, standaloneSearchKey, closedSearchKey]);
  assert.deepEqual(run(lead, T('12:00')).runs, []);
  assert.deepEqual(calls, [searchKey, standaloneSearchKey, closedSearchKey]);
});

test('#879 闭单等待跨越七天搜索窗口，复查失败要重试，成功后不再追加查询', t => {
  const { fixture, run, lead, direct, calls } = rootRounds(t);
  const event = { ...waiting, ref: ref(10), at: T('09:05'), until: T('11:00') };
  const issue = listedIssue(R, 10, { state: 'closed', closed_at: '2026-11-07T10:00:00Z', updated_at: event.at });
  fixture[closedSearchKey].items = [issue];
  fixture[commentsKey(R, 10)] = [direct, { id: 2, user: direct.user, created_at: event.at,
    body: `<!-- approve-exec:event v1 ${JSON.stringify(event)} -->` }];
  assert.deepEqual(run(lead, T('09:35')).runs, []);
  fixture[closedSearchKey].items = [];
  const lookup = 'api repos/' + R + '/issues/10';
  fixture[lookup] = issue;
  assert.deepEqual(run(lead, T('10:30')).runs, []);
  assert.ok(calls.includes(lookup));
  delete fixture[lookup];
  assert.equal(run(lead, T('11:05')).skipped.length, 1);
  fixture[lookup] = issue;
  assert.deepEqual(run(lead, T('11:30')).runs.flatMap(r => r.due.map(d => d.action)), ['wake_owner']);
  assert.deepEqual(run(lead, T('11:45')).runs, []);
  assert.ok(!calls.includes(lookup));
});

test('#997 答复后不再叫醒，新的卡住独立计满 30 分钟', () => {
  const gh = ghFrom(parentFixture());
  const itemRef = ref(11);
  const send = (type, at, fields) => emit({ gh, itemRef, type, now: T(at), ...fields });
  const wakes = at => {
    const events = list({ gh, itemRef }).events;
    return reconcile(facts([child({ events })], { at: T(at) })).due.filter(d => d.action === 'wake_lead');
  };
  send('dispatch', '00:00', { session: 's11' });
  const first = send('blocked', '01:00', { note: '测试超时' });
  assert.equal(wakes('01:40').length, 1);
  send('ask_lead', '01:05', { resolves: first.id, note: '跑对照测试' });
  assert.deepEqual(wakes('01:40'), []);
  const next = send('blocked', '01:50', { note: '测试超时' });
  assert.notEqual(next.id, first.id);
  const retry = send('blocked', '01:51', { note: '测试超时' });
  assert.equal(retry.id, next.id);
  assert.equal(retry.duplicate, true);
  assert.deepEqual(wakes('02:19'), []);
  assert.equal(wakes('02:20').length, 1);
  send('ask_lead', '01:50', { resolves: next.id, note: '改用备用样本' });
  assert.deepEqual(wakes('02:30'), []);
});

test('#1066 SC1：分页读 makecindy/cindy 非草稿在途 PR 的未解决讨论数；失败或分页不全记为未知；草稿 PR 和其他仓不读', () => {
  const upstreamRepo = 'makecindy/cindy';
  const now = '2026-12-30T12:30:00Z';
  const readyAt = '2026-12-29T07:32:17Z';
  const passAt = '2026-12-30T05:26:33Z';

  // 1) 同仓 makecindy/cindy 非草稿 PR：分页读全写进 PR 事实
  const makeSameRepoFixture = ({ repo = upstreamRepo, draft = false, graphql }) => {
    const graphqlCalls = [];
    const rootIssue = {
      number: 440,
      repository_url: `https://api.github.com/repos/${repo}`,
      title: 'root',
      body: 'root',
      state: 'open',
      user: { login: 'owner' },
      created_at: '2026-12-28T00:00:00Z',
    };
    const subIssue = {
      number: 897,
      repository_url: `https://api.github.com/repos/${repo}`,
      title: 'child',
      body: `> 子 issue · 总 issue ${repo}#440 · 并行组 A · 执行类型 逻辑 · 对应 1 个 PR（PR 指向 main）`,
      state: 'open',
      user: { login: 'owner' },
      created_at: '2026-12-28T01:00:00Z',
    };
    const prObj = {
      number: 28114,
      state: 'open',
      draft,
      title: 'pr',
      body: `任务 issue：${repo}#897`,
      base: { ref: 'main' },
      head: { sha: H1 },
      created_at: '2026-12-28T15:00:00Z',
      closed_at: null,
      merged_at: null,
      user: { login: 'owner' },
      mergeable: true,
    };
    const gh = Object.assign((args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        graphqlCalls.push(args);
        return graphql(args);
      }
      const path = args[1];
      if (path === `repos/${repo}/issues/440`) return rootIssue;
      if (path === `repos/${repo}/issues/440/sub_issues?per_page=100`) return [subIssue];
      if (path.startsWith(`repos/${repo}/issues/440/comments`)) return [];
      if (path.startsWith(`repos/${repo}/issues/897/comments`)) return [];
      if (path.startsWith(`repos/${repo}/issues/897/timeline`)) {
        return [{
          event: 'cross-referenced',
          source: {
            issue: {
              number: 28114,
              repository_url: `https://api.github.com/repos/${repo}`,
              state: 'open',
              draft,
              body: prObj.body,
              pull_request: { merged_at: null },
            },
          },
        }];
      }
      if (path === `repos/${repo}/pulls/28114`) return prObj;
      if (path.startsWith(`repos/${repo}/issues/28114/timeline`)) {
        return draft ? [] : [{ event: 'ready_for_review', created_at: readyAt }];
      }
      if (path.startsWith(`repos/${repo}/pulls/28114/commits`)) {
        return [{ sha: H1, parents: [{ sha: '0'.repeat(40) }], commit: { committer: { date: passAt }, message: 'feat' } }];
      }
      if (path.startsWith(`repos/${repo}/pulls/28114/reviews`)) return [];
      if (path === `repos/${repo}/commits/${H1}/check-runs?per_page=100`) {
        return { total_count: 1, check_runs: [{ status: 'completed', conclusion: 'success', completed_at: passAt, head_sha: H1 }] };
      }
      if (path === 'user') return { login: 'owner' };
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    }, { owner: repo.split('/')[0], __login: 'owner' });
    return { gh, graphqlCalls };
  };

  // 分页读全（2 页合计 2 条未解决）
  {
    const { gh, graphqlCalls } = makeSameRepoFixture({
      graphql: (args) => {
        const isPage2 = args.includes('cursor=c1');
        return {
          data: {
            repository: {
              pullRequest: {
                state: 'OPEN',
                isDraft: false,
                headRefOid: H1,
                reviewThreads: isPage2
                  ? { pageInfo: { hasNextPage: false, endCursor: 'c2' }, nodes: [{ isResolved: false }, { isResolved: true }] }
                  : { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [{ isResolved: true }, { isResolved: false }] },
              },
            },
          },
        };
      },
    });
    const out = readFacts({ gh, rootRef: `${upstreamRepo}#440`, now, online: { login: 'owner', openPull: () => null } });
    assert.equal(graphqlCalls.length, 2);
    assert.equal(out.children[0].pr.unresolved_review_threads, 2);
  }

  // 2) 读取失败与分页不完整记为未知（null，不当成 0），且在线模式不中断对账
  for (const [label, graphql] of [
    ['请求抛错', () => { throw new Error('network error'); }],
    ['GraphQL errors', () => ({ errors: [{ message: 'rate limited' }] })],
    ['分页缺 endCursor', () => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } } } })],
    ['分页 cursor 循环', () => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: 'loop' }, nodes: [{ isResolved: true }] } } } } })],
    ['线程缺少布尔 isResolved', () => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: 'e' }, nodes: [{ isResolved: null }] } } } } })],
  ]) {
    const { gh } = makeSameRepoFixture({ graphql });
    const out = readFacts({ gh, rootRef: `${upstreamRepo}#440`, now, online: { login: 'owner', openPull: () => null } });
    assert.equal(out.children[0].pr.unresolved_review_threads, null, `${label} 应记为未知 null，不得当成 0`);
  }

  // 超过页数上限仍 hasNextPage=true：记为未知
  {
    let page = 0;
    const res = readUnresolvedReviewThreads(() => ({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: true, endCursor: `c${++page}` },
              nodes: [{ isResolved: true }],
            },
          },
        },
      },
    }), upstreamRepo, 28114);
    assert.deepEqual(res, { ok: false, count: null });
  }

  // 3) makecindy/cindy 草稿 PR 与其他仓非草稿 PR：完全不读 GraphQL
  for (const [label, opts] of [
    ['makecindy/cindy 草稿 PR', { repo: upstreamRepo, draft: true }],
    ['PraiseZhu/ai-workspace 正式 PR', { repo: 'PraiseZhu/ai-workspace', draft: false }],
    ['xindong/cindy-mivo-plugin 正式 PR', { repo: partnerRepo, draft: false }],
  ]) {
    const { gh, graphqlCalls } = makeSameRepoFixture({ ...opts, graphql: () => { throw new Error('should not be called'); } });
    const out = readFacts({ gh, rootRef: `${opts.repo}#440`, now });
    assert.equal(graphqlCalls.length, 0, `${label} 不应发 GraphQL 读取`);
    assert.equal(out.children[0].pr.unresolved_review_threads, undefined, `${label} 不应写入未解决讨论数`);
  }

  // 4) 跨仓跟踪单（PraiseZhu/ai-workspace 子单声明 PR 在 makecindy/cindy）：复用时间线仅对非草稿 PR 读讨论数，草稿不读
  for (const [draft, expectCalls, expectCount] of [[false, 1, 1], [true, 0, undefined]]) {
    const graphqlCalls = [];
    const repo = 'PraiseZhu/ai-workspace';
    const subBody = `> 子 issue · 总 issue ${repo}#440 · 并行组 A · 执行类型 逻辑 · 对应 1 个 PR（PR 在 makecindy/cindy，从 PraiseZhu/cindy-fork 提，指向 main，只开 Draft）`;
    const evComment = (id, created_at, payload) => ({
      id,
      user: { login: 'owner' },
      created_at,
      body: `<!-- approve-exec:event v1 ${JSON.stringify({ ref: `${repo}#897`, ...payload })} -->`,
    });
    const subComments = [
      evComment(1, '2026-12-28T15:03:55Z', { type: 'dispatch', session: 's897', at: '2026-12-28T15:03:55Z' }),
      evComment(2, passAt, { type: 'verdict_pass', pr: 28114, head: H1, at: passAt }),
      evComment(3, '2026-12-30T12:25:07Z', {
        type: 'waiting',
        what: '等上游维护者合并 makecindy/cindy#28114',
        until: '2027-01-05T18:00:00+08:00',
        evidence: 'https://github.com/makecindy/cindy/pull/28114',
        at: '2026-12-30T12:25:07Z',
      }),
    ];
    const gh = Object.assign((args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        graphqlCalls.push(args);
        return {
          data: {
            repository: {
              pullRequest: {
                state: 'OPEN',
                isDraft: false,
                headRefOid: H1,
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: 'end' },
                  nodes: [{ isResolved: true }, { isResolved: false }],
                },
              },
            },
          },
        };
      }
      const path = args[1];
      if (path === `repos/${repo}/issues/440`) return { number: 440, repository_url: `https://api.github.com/repos/${repo}`, title: 'root', body: 'root', state: 'open', user: { login: 'owner' } };
      if (path === `repos/${repo}/issues/440/sub_issues?per_page=100`) return [{ number: 897, repository_url: `https://api.github.com/repos/${repo}`, title: 'child', body: subBody, state: 'open', user: { login: 'owner' } }];
      if (path.startsWith(`repos/${repo}/issues/440/comments`)) return [];
      if (path.startsWith(`repos/${repo}/issues/897/comments`)) return subComments;
      if (path.startsWith(`repos/${repo}/issues/897/timeline`)) {
        return [{
          event: 'cross-referenced',
          source: {
            issue: {
              number: 28114,
              repository_url: 'https://api.github.com/repos/makecindy/cindy',
              state: 'open',
              draft,
              body: `任务 issue：${repo}#897`,
              pull_request: { merged_at: null },
            },
          },
        }];
      }
      if (path.startsWith('repos/makecindy/cindy/')) return upstreamResponse(path, draft);
      if (path === 'user') return { login: 'owner' };
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    }, { owner: 'PraiseZhu', __login: 'owner' });
    const out = readFacts({ gh, rootRef: `${repo}#440`, now });
    assert.equal(graphqlCalls.length, expectCalls, `cross-repo draft=${draft}`);
    assert.equal(out.children[0].pr?.unresolved_review_threads, expectCount);
    const rec = reconcile(out);
    assert.equal(rec.children[0].unresolved_review_threads, expectCount);
    if (!draft) {
      assert.equal(rec.due.length, 1);
      assert.equal(rec.due[0].action, 'wake_lead');
      assert.match(rec.due[0].reason, /1 条讨论没标已解决/);
      assert.match(rec.due[0].reason, /上游要求讨论全部解决才能合/);
    } else {
      assert.deepEqual(rec.due, []);
    }
  }
});

test('#1066 SC2 & SC3：makecindy/cindy#28114 登记等待后，未解决讨论 > 0 照样叫醒主控并单独去重，0 静默，未知与改前逐字相同', () => {
  const readyAt = '2026-12-29T07:32:17Z';
  const passAt = '2026-12-30T05:26:33Z';
  const waitAt = '2026-12-30T12:25:07Z';
  const waitEvent = {
    type: 'waiting',
    ref: 'PraiseZhu/ai-workspace#897',
    at: waitAt,
    what: '等上游维护者合并 makecindy/cindy#28114（已判通过，正式 PR，按章程不请求合并）',
    until: '2027-01-05T18:00:00+08:00',
    evidence: 'https://github.com/makecindy/cindy/pull/28114 OPEN 非 Draft',
  };
  const make28114 = ({ unresolved, at = '2026-12-30T12:30:00Z', crossRepo = false, withWaiting = true, pendingChecks = false } = {}) => {
    const taskRepo = crossRepo ? 'PraiseZhu/ai-workspace' : 'makecindy/cindy';
    const itemRef = `${taskRepo}#897`;
    const rootRef = `${taskRepo}#440`;
    const events = [
      { type: 'dispatch', ref: itemRef, at: '2026-12-28T15:03:55Z', session: 's897' },
      { type: 'ready', ref: itemRef, at: readyAt, pr: 28114, head: H1 },
      { type: 'verdict_pass', ref: itemRef, at: passAt, pr: 28114, head: H1 },
      ...(withWaiting ? [{ ...waitEvent, ref: itemRef }] : []),
    ];
    const basePr = {
      repo: 'makecindy/cindy',
      number: 28114,
      base: 'main',
      draft: false,
      merged: false,
      merged_at: null,
      head: H1,
      ready_at: readyAt,
      label_at: null,
      first_label_at: null,
      commits: [{ sha: H1, at: '2026-12-30T05:10:00Z' }],
      reviews: [{ at: '2026-12-29T08:00:00Z', user: 'reviewer' }],
      pending_checks: pendingChecks,
      failed_checks: false,
      ...(unresolved !== undefined ? { unresolved_review_threads: unresolved } : {}),
    };
    const c = crossRepo
      ? {
        ref: itemRef,
        closed: false,
        closed_at: null,
        events,
        pr: null,
        upstream_pr: {
          repo: 'makecindy/cindy',
          number: 28114,
          draft: false,
          head: H1,
          ...(unresolved !== undefined ? { unresolved_review_threads: unresolved } : {}),
        },
      }
      : { ref: itemRef, closed: false, closed_at: null, events, pr: basePr };
    return facts([c], { root: rootRef, at, charter: CHARTER });
  };

  for (const crossRepo of [false, true]) {
    // SC2：1 条未解决讨论 → 下一轮发 wake_lead，理由含 1 条讨论没标已解决 与 上游要求讨论全部解决才能合
    const round1 = reconcile(make28114({ unresolved: 1, at: '2026-12-30T12:30:00Z', crossRepo }));
    assert.equal(round1.due.length, 1, `crossRepo=${crossRepo}`);
    assert.equal(round1.due[0].action, 'wake_lead');
    assert.equal(round1.due[0].target, 'lead');
    assert.match(round1.due[0].reason, /1 条讨论没标已解决/);
    assert.match(round1.due[0].reason, /上游要求讨论全部解决才能合/);
    assert.match(round1.due[0].key, /unresolved_threads/);
    // 去重键与等待前普通 in_review 叫醒键不同
    const normalWake = reconcile(make28114({ unresolved: 0, at: '2026-12-30T12:20:00Z', crossRepo, withWaiting: false }));
    if (normalWake.due.length) assert.notEqual(round1.due[0].key, normalWake.due[0].key);

    // 同一组讨论再跑一轮：去重键完全一致（门铃不重复叫醒）
    const round2 = reconcile(make28114({ unresolved: 1, at: '2026-12-30T12:35:00Z', crossRepo }));
    assert.equal(round2.due.length, 1);
    assert.equal(round2.due[0].key, round1.due[0].key);

    // 讨论数变化（1 → 2）：去重键变化，再叫一次
    const round3 = reconcile(make28114({ unresolved: 2, at: '2026-12-30T12:40:00Z', crossRepo }));
    assert.equal(round3.due.length, 1);
    assert.notEqual(round3.due[0].key, round1.due[0].key);
    assert.match(round3.due[0].reason, /2 条讨论没标已解决/);

    // SC3：未解决讨论为 0 → 照旧按等待静默
    const resolved = reconcile(make28114({ unresolved: 0, at: '2026-12-30T12:30:00Z', crossRepo }));
    assert.deepEqual(resolved.due, []);
    assert.equal(resolved.children[0].unresolved_review_threads, 0);

    // SC3：读取未知（null）→ 输出与改前基线逐字相同（显式校验真实 origin/main 基线对象）
    const unknown = reconcile(make28114({ unresolved: null, at: '2026-12-30T12:30:00Z', crossRepo }));
    const baseline = reconcile(make28114({ unresolved: undefined, at: '2026-12-30T12:30:00Z', crossRepo }));
    const expectedMainBaseline = {
      ok: true,
      root: crossRepo ? 'PraiseZhu/ai-workspace#440' : 'makecindy/cindy#440',
      at: '2026-12-30T12:30:00Z',
      children: [{
        ref: crossRepo ? 'PraiseZhu/ai-workspace#897' : 'makecindy/cindy#897',
        stage: crossRepo ? 'revising' : 'in_review',
        waiting_on: crossRepo ? 'owner' : 'reviewer',
        since: passAt,
        waited_min: 423,
        pr: crossRepo ? null : 28114,
        session: 's897',
      }],
      due: [],
    };
    assert.equal(JSON.stringify(unknown), JSON.stringify(expectedMainBaseline));
    assert.equal(JSON.stringify(unknown), JSON.stringify(baseline));
  }

  // 检查仍在跑时不提前叫醒；未登记等待时也不多发额外叫醒
  assert.deepEqual(reconcile(make28114({ unresolved: 1, pendingChecks: true })).due, []);
  assert.deepEqual(reconcile(make28114({ unresolved: 1, at: '2026-12-30T06:00:00Z', withWaiting: false })).due, []);
});

test('#1066 审查回归：非目标仓异常首行不中断对账，跨仓多个匹配须交原执行方核实', () => {
  const repo = 'PraiseZhu/ai-workspace';
  const now = '2026-12-30T12:30:00Z';
  const passAt = '2026-12-30T05:26:33Z';
  const evComment = (id, refStr, created_at, payload) => ({
    id,
    user: { login: 'owner' },
    created_at,
    body: `<!-- approve-exec:event v1 ${JSON.stringify({ ref: refStr, ...payload })} -->`,
  });

  // P2-3：非目标仓子单首行含未知执行类型「未分类」时不抛错、不跳过整根，不发 GraphQL
  {
    const graphqlCalls = [];
    const subRef = `${repo}#901`;
    const gh = Object.assign((args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        graphqlCalls.push(args);
        throw new Error('should not query graphql');
      }
      const path = args[1];
      if (path === `repos/${repo}/issues/440`) return { number: 440, repository_url: `https://api.github.com/repos/${repo}`, title: 'root', body: 'root', state: 'open', user: { login: 'owner' } };
      if (path === `repos/${repo}/issues/440/sub_issues?per_page=100`) {
        return [{ number: 901, repository_url: `https://api.github.com/repos/${repo}`, title: 'child', body: `> 子 issue · 总 issue ${repo}#440 · 执行类型 未分类 · 对应 1 个 PR（PR 指向 main）`, state: 'open', user: { login: 'owner' } }];
      }
      if (path.startsWith(`repos/${repo}/issues/440/comments`)) return [];
      if (path.startsWith(`repos/${repo}/issues/901/comments`)) {
        return [
          evComment(1, subRef, '2026-12-28T15:03:55Z', { type: 'dispatch', session: 's901', at: '2026-12-28T15:03:55Z' }),
          evComment(2, subRef, passAt, { type: 'verdict_pass', pr: 99, head: H1, at: passAt }),
        ];
      }
      if (path.startsWith(`repos/${repo}/issues/901/timeline`)) return [];
      if (path === 'user') return { login: 'owner' };
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    }, { owner: 'PraiseZhu', __login: 'owner' });
    const out = readFacts({ gh, rootRef: `${repo}#440`, now });
    assert.equal(graphqlCalls.length, 0);
    assert.equal(reconcile(out).children[0].stage, 'revising');
  }

  // P2-4：时间线有多个跨仓开放 PR（#28114 与更大的 #28115，无论 #28115 是草稿还是正式），新规则要求停止推进并复判
  for (const extraDraft of [false, true]) {
    const queriedNumbers = [];
    const subRef = `${repo}#897`;
    const subBody = `> 子 issue · 总 issue ${repo}#440 · 并行组 A · 执行类型 逻辑 · 对应 1 个 PR（PR 在 makecindy/cindy，从 PraiseZhu/cindy-fork 提，指向 main，只开 Draft）`;
    const gh = Object.assign((args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        const numArg = args.find((a) => a.startsWith('number='));
        const num = Number(numArg.split('=')[1]);
        queriedNumbers.push(num);
        return {
          data: {
            repository: {
              pullRequest: {
                state: 'OPEN',
                isDraft: false,
                headRefOid: H1,
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: 'end' },
                  nodes: num === 28114 ? [{ isResolved: false }] : [{ isResolved: false }, { isResolved: false }],
                },
              },
            },
          },
        };
      }
      const path = args[1];
      if (path === `repos/${repo}/issues/440`) return { number: 440, repository_url: `https://api.github.com/repos/${repo}`, title: 'root', body: 'root', state: 'open', user: { login: 'owner' } };
      if (path === `repos/${repo}/issues/440/sub_issues?per_page=100`) {
        return [{ number: 897, repository_url: `https://api.github.com/repos/${repo}`, title: 'child', body: subBody, state: 'open', user: { login: 'owner' } }];
      }
      if (path.startsWith(`repos/${repo}/issues/440/comments`)) return [];
      if (path.startsWith(`repos/${repo}/issues/897/comments`)) {
        return [
          evComment(1, subRef, '2026-12-28T15:03:55Z', { type: 'dispatch', session: 's897', at: '2026-12-28T15:03:55Z' }),
          evComment(2, subRef, passAt, { type: 'verdict_pass', pr: 28114, head: H1, at: passAt }),
          evComment(3, subRef, '2026-12-30T12:25:07Z', { type: 'waiting', what: '等合并 #28114', until: '2027-01-05T18:00:00+08:00', evidence: 'pr-28114', at: '2026-12-30T12:25:07Z' }),
        ];
      }
      if (path.startsWith(`repos/${repo}/issues/897/timeline`)) {
        return [
          { event: 'cross-referenced', source: { issue: { number: 28114, repository_url: 'https://api.github.com/repos/makecindy/cindy', state: 'open', draft: false, body: `任务 issue：${subRef}`, pull_request: { merged_at: null } } } },
          { event: 'cross-referenced', source: { issue: { number: 28115, repository_url: 'https://api.github.com/repos/makecindy/cindy', state: 'open', draft: extraDraft, body: `任务 issue：${subRef}`, pull_request: { merged_at: null } } } },
        ];
      }
      if (path.startsWith('repos/makecindy/cindy/')) return upstreamResponse(path, path.endsWith('28115') && extraDraft);
      if (path === 'user') return { login: 'owner' };
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    }, { owner: 'PraiseZhu', __login: 'owner' });
    const out = readFacts({ gh, rootRef: `${repo}#440`, now });
    assert.deepEqual(queriedNumbers, []);
    assert.match(out.children[0].pr_problem, /多个候选/);
    const rec = reconcile(out);
    assert.deepEqual(rec.due.map(d=>d.target), ['owner']);
  }
});

test('#1066 SC4：PraiseZhu 与 xindong 名下仓登记等待时输出不变，不因未解决讨论绕过等待', () => {
  for (const repo of ['PraiseZhu/ai-workspace', partnerRepo]) {
    const itemRef = `${repo}#11`;
    const rootRef = `${repo}#10`;
    const baseChild = (extraPr = {}) => child({
      ref: itemRef,
      events: [
        ev('dispatch', T('00:00'), { ref: itemRef, session: 's11' }),
        ev('verdict_pass', T('02:00'), { ref: itemRef, pr: 5, head: H1 }),
        ev('waiting', T('05:00'), { ref: itemRef, what: '等合并窗口', until: T('18:00'), evidence: 'r-1' }),
      ],
      pr: pr({ repo, draft: false, ready_at: T('02:10'), head: H1, failed_checks: false, ...extraPr }),
    });
    const before = reconcile(facts([baseChild()], { root: rootRef, at: T('12:00'), charter: CHARTER }));
    const after = reconcile(facts([baseChild({ unresolved_review_threads: 3 })], { root: rootRef, at: T('12:00'), charter: CHARTER }));
    assert.deepEqual(after.due, []);
    assert.equal(JSON.stringify(after), JSON.stringify(before), repo);
  }
});

test('跨仓双草稿按同一上游修复恢复，换版不催转正式', () => {
  const t = hm => '2027-01-01T' + hm + ':00Z';
  const samples = [[1094,29588,'05:54','68e5c347','09:47'],[1102,29641,'07:32','932d24e9','10:02']];
  const children = samples.map(([n,number,start,prefix,end],i) => {
    const head = prefix.padEnd(40,'0');
    const task = ref(n);
    return child({ref:task, events:[
      ev('dispatch',t('05:00'),{session:'worker'+i}),
      ev(i?'verdict_pass':'verdict_revise',t(start),{pr:number,head:'16eb759f'.padEnd(40,'0')}),
      ev('waiting',t('10:03'),{id:'wait'+i,pr:number,head,until:t('14:00'),external:{repo:'team/code'}})
    ],pr:pr({number,head,repo:'team/code',failed_checks:true,last_check_completed_at:t(end)}),
    recovery:{state:'resolved',at:t('10:04')}});
  });
  const before = children.map(c=>({...c,pr:null,recovery:null,events:c.events.slice(0,-1)}));
  assert.deepEqual(dueOf(facts(before,{at:t('10:05')})),[]);
  assert.deepEqual(dueOf(facts(before,{at:t('12:00')})),['wake_owner@1094']);
  const run = () => reconcile(facts(children,{at:t('10:05'),charter:CHARTER})).due;
  assert.deepEqual(run().map(d=>d.action),['wake_owner','wake_owner']);
  assert.ok(run().every(d=>d.key.includes('recovery:') && !d.reason.includes('转正式')));
  assert.deepEqual(run().map(d=>d.key),run().map(d=>d.key));
  for (const c of children) c.pr.pending_checks=true;
  assert.deepEqual(run(),[]);
});

function upstreamResponse(path, draft) {
  if (path.endsWith('/status')) return { total_count:0 };
  if (path.includes('/check-runs')) return {total_count:1,check_runs:[{head_sha:H1,status:'completed',conclusion:'success'}]};
  if (path.includes('?')) return [];
  return {number:Number(path.split('/').at(-1)),user:{login:'owner'}, body:'任务 issue：PraiseZhu/ai-workspace#897',
    state:'open',draft,mergeable:true,created_at:'2026-12-28T15:03:55Z',
    head:{ref:'topic',sha:H1,repo:{full_name:'PraiseZhu/cindy-fork'}},
    base:{ref:'main',repo:{full_name:'makecindy/cindy'}}};
}

test('分页时间线到真实判定：两条草稿同轮恢复，旧检查、重复报卡住不算推进', () => {
  const t = hm => '2027-01-01T' + hm + ':00Z';
  const samples = [[1094,29588,'05:54','68e5c347','09:47'],[1102,29641,'07:32','932d24e9','10:02']];
  const checks = ['devices','devices-2','devices-3','summary','summary-2'];
  const external = {repo:'team/code',base:'main',fix:29671,replacement:29681,checks,owner:'dispatch'};
  const base = {repo:{full_name:external.repo},ref:'main'};
  const tasks = samples.map(([number,pr,start,prefix,end],i) => {
    const head = prefix.padEnd(40,'0');
    const events = [
      {type:'dispatch',session:'worker'+i,at:t('05:00')},
      {type:i?'verdict_pass':'verdict_revise',pr,head:'16eb759f'.padEnd(40,'0'),at:t(start)},
      {type:'waiting',id:'wait'+i,pr,head,external,at:t('10:03'),what:'上游修复',evidence:'upstream',until:t('14:00')},
      {type:'blocked',at:t('10:04'),note:'仍卡住'},
    ];
    return {number,pr,head,end,events,repository_url:'https://api.github.com/repos/'+R,
      body:'> 子 issue · 对应 1 个 PR（PR 在 team/code，从 team/fork 提，指向 main）',state:'open'};
  });
  let fixed = false;
  const gh = Object.assign(([method,path])=>{
    assert.equal(method,'api');
    if (path==='repos/acme/app/issues/440') return {number:440,state:'open',body:'root'};
    if (path.includes('/sub_issues')) return tasks;
    if (path.includes('/440/comments')) return [];
    const task = tasks.find(c=>path.includes('/'+c.number+'/'));
    if (task && path.includes('/comments')) return task.events.map((e,id)=>({id:id+1,user:{login:'owner'},
      created_at:e.at,body:'<!-- approve-exec:event v1 '+JSON.stringify({...e,ref:ref(task.number)})+' -->'}));
    if (task && path.includes('/timeline')) return path.endsWith('page=1') ? Array(100).fill({event:'mentioned'}) :
      [{event:'cross-referenced',source:{issue:{number:task.pr,state:'open',body:'任务 issue：'+ref(task.number),
        repository_url:'https://api.github.com/repos/team/code',pull_request:{}}}}];
    if (!path.startsWith('repos/team/code/')) throw Error(path);
    if (path.endsWith('/29671')) return {number:29671,state:'closed',merged_at:null,base};
    if (path.endsWith('/29681')) return {number:29681,state:'closed',merged_at:t('10:04'),merge_commit_sha:H2,base};
    if (path.includes('/compare/')) return {status:'identical',merge_base_commit:{sha:H2}};
    const row = tasks.find(c=>path.endsWith('/'+c.pr) || path.includes(c.head));
    if (path.includes('/check-runs')) return {total_count:5,check_runs:!row && !fixed ? [] : checks.map(name=>({
      name,head_sha:row?.head ?? H2,status:'completed',conclusion:row?'failure':'success',completed_at:t(row?.end ?? '10:04')}))};
    if (path.includes('?')) return [];
    return {number:row.pr,body:'任务 issue：'+ref(row.number),user:{login:'owner'},draft:true,state:'open',base,
      created_at:t('05:00'),head:{ref:'topic',repo:{full_name:'team/fork'},sha:row.head}};
  },{__login:'owner'});
  const run = () => reconcile(readFacts({gh,rootRef:ref(440),now:t('10:05')}));
  assert.deepEqual(run().children.map(c=>c.pr),[29588,29641]);
  assert.deepEqual(run().due.map(d=>d.target),['lead','lead']);
  fixed=true;
  const due=run().due;
  assert.deepEqual(due.map(d=>d.ref),[ref(1094),ref(1102)]);
  assert.ok(due.every(d=>d.key.includes('|wake_owner|recovery:')));
  assert.deepEqual(run().due,due);
});

test('外仓直派不得借任务仓授权请求合并，旧通过遇到冲突不得复用', () => {
  const task = 'PraiseZhu/example#8';
  const charter = toCharter({...CHARTER,mode:'direct',lead_session:'a'.repeat(64)+'::owner-1'});
  const c = child({ref:task,pr:pr({repo:'makecindy/cindy',draft:false,checks_green:true,ready_at:T('01:20')}),
    events:[ev('prereview',T('01:30'),{note:'审查：通过；e2e：通过'})]});
  const f = facts([c],{root:task,charter});
  assert.equal(reconcile(f).due.some(d=>d.action==='request_merge'),false);
  c.pr.draft=true;
  c.pr.conflict_since=T('02:00');
  c.events.push(ev('verdict_pass',T('01:30')));
  assert.equal(reconcile(f).children[0].stage,'revising');
  assert.ok(reconcile(f).due.every(d=>!d.reason.includes('还是 Draft')));
});

test('冲突解除或检查完成后按最新观察叫醒，重复巡检保持键不变', () => {
  for (const change of ['conflict','ci']) {
    const c = child({events:[ev('verdict_revise',T('11:58'))],pr:pr({change,changed_at:T('11:59')})});
    const due = reconcile(facts([c])).due;
    assert.equal(due.length,1);
    assert.equal(due[0].target,'owner');
    assert.deepEqual(reconcile(facts([c],{at:T('12:05')})).due,due);
    c.events.push(ev('ready_for_verdict',T('12:00')));
    assert.deepEqual(reconcile(facts([c],{at:T('12:05')})).due,[]);
  }
});

test('连续观察两轮，真实检查从运行中到完成只生成同一条恢复提醒', () => {
  const fixture = liveFixture();
  fixture['api repos/acme/app/issues/11/comments?per_page=100&page=1'].pop();
  const pull = fixture['api repos/acme/app/pulls/5'];
  pull.mergeable=true;
  const checks = {total_count:1,check_runs:[{status:'in_progress',head_sha:H1}]};
  fixture['api repos/acme/app/commits/'+H1+'/check-runs?per_page=100']=checks;
  fixture['api repos/acme/app/commits/'+H1+'/status']={total_count:0};
  let previous={};
  const poll = now => {
    const observations={};
    const gh = args => {
      const key=args.join(' ');
      assert.ok(Object.hasOwn(fixture,key),key);
      return fixture[key];
    };
    const f = readFacts({gh,rootRef:ref(10),now,online:{login:'lead-account',observations,previous,openPull:()=>pull}});
    previous=observations;
    return reconcile(f).due;
  };
  assert.deepEqual(poll(T('01:05')),[]);
  Object.assign(checks.check_runs[0],{status:'completed',conclusion:'success',completed_at:T('01:07')});
  pull.mergeable=null;
  assert.deepEqual(poll(T('01:09')),[]);
  pull.mergeable=true;
  const actions=poll(T('01:10'));
  assert.equal(actions.length,1);
  assert.match(actions[0].key,/changed:ci/);
  assert.deepEqual(poll(T('01:15')),actions);
});

test('排队的本仓审查不误催，换版交复核，短暂未知不打断暂缓', () => {
  const fixture = liveFixture();
  const pull = fixture['api repos/acme/app/pulls/5'];
  const rows = fixture['api repos/acme/app/issues/11/comments?per_page=100&page=1'];
  const gh = Object.assign(args=>fixture[args.join(' ')],{__login:'lead-account'});
  const poll = now=>reconcile(readFacts({gh,rootRef:ref(10),now})).due;
  pull.mergeable=true;
  fixture['api repos/acme/app/commits/'+H1+'/check-runs?per_page=100']={total_count:2,check_runs:[
    {head_sha:H1,name:'test',status:'completed',conclusion:'success'},
    {head_sha:H1,name:'local-review',status:'queued',conclusion:null,external_id:'tier=full',app:{id:5356740}}
  ]};
  fixture['api repos/acme/app/commits/'+H1+'/status']={total_count:0};
  assert.deepEqual(poll(T('01:01')),[]);
  assert.match(poll(T('01:31'))[0].reason,/还是 Draft/);
  const original=rows[1].body;
  rows[1].body=original.replace(H1,H2);
  assert.deepEqual(poll(T('01:01')).map(d=>d.action),['recheck']);
  rows[1].body=original.replace('"id":"v"','"id":"v","note":"暂缓转正式：等前置"');
  pull.mergeable=null;
  assert.deepEqual(poll(T('01:40')),[]);
});
