import { formatRepoCardForDispatch, readRepoCard } from '../scripts/lib/repo-card.mjs';
import { assertReceiptHelp, bindings, installBindings, source } from './lead-fixture.mjs';
// batch.mjs：批准执行 2026-11-07 改版——按依赖一次列出能并行开工的子 issue、派发防重、开工消息。
import { AGY_RULE_HINT } from '../scripts/lib/build-dispatch-footer.mjs';
import { emit } from '../scripts/event.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeDispatch, archived, batchStatus, brief as realBrief, classify, classifyBody, claim as realClaim, markSc, mergeDependencyBlockers, mergeOrderDeps, notify, release, selectDispatchRoute, sessionRequest, toOwnerMessage, unarchivedSessions } from '../scripts/batch.mjs';
import { assertRealEnv, evaluateUiConfirm, findUiConfirmComment, isRealEnvRequired, parseRealEnv, parseUiMockup, parseUiTier, REAL_ENV_CUTOFF } from '../scripts/lib/issue.mjs';
import { leadSessionTitle, sessionTitle } from '../scripts/lib/session-title.mjs';
import { REPO, LOGIN, childBody, commentsKey, ghFrom, openPullsKey, parentFixture, standaloneFixture } from './fixtures/issues/build.mjs';

installBindings();
const CLI = fileURLToPath(new URL('../scripts/batch.mjs', import.meta.url));
const M3_MAX = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const M4_PRO = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
process.env.BUILD_ACCEPT_M3_MAX_DEVICE_ID = M3_MAX;
process.env.BUILD_ACCEPT_M4_PRO_DEVICE_ID = M4_PRO;
const HEALTHY_HEADROOM = {
  ok: true,
  m3max: { ok: true, freeMemPercent: 50, load1m: 4 },
  m4pro: { ok: true, freeMemPercent: 60 },
};
const google = 'acp-plugin:_root__cindy-antigravity-acp:agy';
const logicCandidate = JSON.parse(readFileSync(new URL('../../../sync/model-groups.routes.json', import.meta.url)))
  .routes.find(route => route.id === 'praise-write-logic').candidates[0];
const subscription = logicCandidate.providerId;
const leadReceipt = (session_id, harness = 'cc', model = 'claude-opus-5-5', extra = {}) =>
  JSON.stringify({ ok: true, session_id, current_route: {
    ...source(harness), harness, model, provider_id: harness === 'cc' ? 'anthropic' : google,
    effort: model === 'gemini-4-neon' ? 'xhigh' : 'high', ...extra,
  } });
const googleLead = id => leadReceipt(id, 'acp', 'claude-opus-5-5');
const authorReceipt = id => leadReceipt(id.split('::').at(-1), 'codex', 'gpt-6.3-astra', {
  provider_id: subscription, effort: logicCandidate.effort,
});
const claim = args => realClaim({ lead: 'lead-1', leadDigest: leadReceipt('lead-1'), authorDigest: authorReceipt(args.session), ...args });
const claimArgs = (id, author = authorReceipt(id)) => ['--lead', 'L', '--lead-digest', leadReceipt('L'), '--author-digest', author];
const failure = JSON.stringify({ item: REPO + '#11', model_group: 'praise-write-logic', ok: false, created: false, code: 'PROVIDER_ROUTE_UNAVAILABLE' });
const brief = (args) => realBrief({ leadDigest: leadReceipt(args.lead), repoFiles: [], machineHeadroom: HEALTHY_HEADROOM, ...args });
const scratch = fileURLToPath(new URL('../_tmp/', import.meta.url));
mkdirSync(scratch, { recursive: true });
const fixtureDirs = [];
after(() => { for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true }); });
function writeFixture(fixture, headroom = HEALTHY_HEADROOM) {
  const dir = mkdtempSync(join(scratch, 'batch-fixture-'));
  fixtureDirs.push(dir);
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir);
  const ghPath = join(dir, 'gh.json');
  writeFileSync(ghPath, JSON.stringify(fixture));
  const headroomPath = join(dir, 'headroom.json');
  writeFileSync(headroomPath, JSON.stringify(headroom));
  assert.equal(spawnSync('git', ['init', '-q', repoDir]).status, 0);
  return { dir, repoDir, ghPath, headroomPath };
}
const NOW = '2026-11-07T02:00:00.000Z';
const ref = (n) => `${REPO}#${n}`;
const stateOf = (res, n) => res.items.find((i) => i.ref === ref(n));

test('#94 SC5 mark-sc 命令只修改验收段指定的复选框，保留 CRLF、示例与原文', () => {
  const original = [
    '## 参考', '- [ ] SC1 参考里的样例', '## 验收标准', '<!--', '- [ ] SC3 隐藏的样例', '-->',
    '- [ ] SC1 定向测试', '- [ ] SC2 人工手测', '~~~markdown', '- [ ] SC1 代码块样例', '~~~',
    '- [ ] **SC3** 静态检查  ', '- [X] SC4 已验证', '## 依赖', '- [ ] SC3 下段样例', '',
  ].join('\r\n');
  const expected = original.replace('- [ ] SC1 定向测试', '- [x] SC1 定向测试').replace('- [ ] **SC3** 静态检查', '- [x] **SC3** 静态检查');
  const key = `api repos/${REPO}/issues/11`;
  const { ghPath } = writeFixture({ [key]: { body: original, state: 'open' } });
  const run = (sc) => spawnSync(process.execPath, [CLI, 'mark-sc', '--issue', ref(11), '--sc', sc, '--gh-fixture', ghPath], { encoding: 'utf8' });
  const stored = () => JSON.parse(readFileSync(ghPath, 'utf8'))[key].body;
  const missing = run('1,9');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /没有 SC9/);
  assert.equal(stored(), original);
  const success = run('1,3,4');
  assert.equal(success.status, 0, success.stderr);
  assert.deepEqual(JSON.parse(success.stdout), { ok: true, issue: ref(11), marked: ['SC1', 'SC3'] });
  assert.equal(stored(), expected);
  const retry = run('1,3');
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout).marked, []);
  assert.equal(stored(), expected);
});

test('#94 SC5 写入失败可见，再试读取原文；已勾不调用 PATCH', () => {
  let body = '## 验收标准\n- [ ] SC1 有证据';
  let patches = 0;
  const gh = (args) => {
    if (args[1] !== '-X') return { body };
    patches++;
    assert.deepEqual(args.slice(0, 4), ['api', '-X', 'PATCH', `repos/${REPO}/issues/11`]);
    if (patches === 1) throw new Error('GitHub 暂时不可写');
    body = args[5].slice('body='.length);
  };
  const run = () => markSc({ gh, issueRef: ref(11), sc: '1' });
  assert.throws(run, /暂时不可写/);
  assert.match(body, /\[ \] SC1/);
  assert.deepEqual(run().marked, ['SC1']);
  assert.deepEqual(run().marked, []);
  assert.equal(patches, 2);
});

test('并行：依赖已满足的子 issue 一次全列出；「等 #11 合进 main」的 #13 等着，「#11 先合」的 #14 不挡开工', () => {
  const res = batchStatus({ gh: ghFrom(parentFixture()), issueRef: ref(10) });
  assert.equal(res.kind, 'parent');
  assert.deepEqual(res.dispatchable, [ref(11), ref(12), ref(14)]);
  assert.equal(stateOf(res, 13).state, 'waiting');
  assert.deepEqual(stateOf(res, 13).waiting_on, [ref(11)]);
  assert.equal(res.all_done, false);
});

/** #11 关闭：sub_issues 列表和单读 issue 两处都改（readRoot 用列表里的正文和状态，依赖查单读）。 */
function closedA(reason) {
  const f = parentFixture({ aState: 'closed', aReason: reason });
  const key = `api repos/${REPO}/issues/10/sub_issues?per_page=100`;
  f[key] = f[key].map((i) => (i.number === 11 ? { ...i, state: 'closed', state_reason: reason } : i));
  return f;
}

test('依赖合入后（#11 关闭）下一批放开；被关成「不做」的依赖要用户决定', () => {
  const merged = batchStatus({ gh: ghFrom(closedA('completed')), issueRef: ref(10) });
  assert.equal(stateOf(merged, 11).state, 'done');
  assert.ok(merged.dispatchable.includes(ref(13)));
  const dropped = batchStatus({ gh: ghFrom(closedA('not_planned')), issueRef: ref(10) });
  assert.equal(stateOf(dropped, 13).state, 'waiting');
  assert.match(stateOf(dropped, 13).reason, /不做，要用户决定/);
});

test('只剩开着的 PR、没有派发记录：needs_owner（待接手），不当成有人在做；有派发记录才是 in_progress（astra 审查 #1）', () => {
  const pr = { number: 7, draft: true, body: `任务 issue：${ref(12)}\nCloses ${ref(12)}` };
  const orphan = batchStatus({ gh: ghFrom(parentFixture({ extra: { [openPullsKey()]: [pr] } })), issueRef: ref(10) });
  assert.equal(stateOf(orphan, 12).state, 'needs_owner');
  assert.deepEqual(orphan.needs_owner, [ref(12)]);
  assert.match(stateOf(orphan, 12).reason, /PR #7 开着，但没有在做的执行会话/);
  assert.equal(orphan.dispatchable.includes(ref(12)), false);
  assert.deepEqual(orphan.to_attach, [{ repo: REPO, number: 7 }], 'lead 要把在做的 PR 挂到自己会话顶上');
  const owned = parentFixture({ extra: { [openPullsKey()]: [pr], [commentsKey(12)]: [{ id: 1, user: { login: LOGIN }, body: `批准执行派发：2026-11-07 ${ref(12)} → 会话 s12（t丨1107）` }] } });
  const res = batchStatus({ gh: ghFrom(owned), issueRef: ref(10) });
  assert.equal(stateOf(res, 12).state, 'in_progress');
  assert.deepEqual(stateOf(res, 12).prs, [{ number: 7, draft: true }]);
  assert.equal(stateOf(res, 12).session, 's12');
});

test('issue 关了但 PR 还开着：不算完成、不归档、不放行依赖（astra 审查 #2）', () => {
  const fixture = closedA('completed');
  fixture[openPullsKey()] = [{ number: 5, draft: true, body: `任务 issue：${ref(11)}` }];
  fixture[commentsKey(11)] = [{ id: 1, user: { login: LOGIN }, body: `批准执行派发：2026-11-07 ${ref(11)} → 会话 s11（t丨1107）` }];
  const res = batchStatus({ gh: ghFrom(fixture), issueRef: ref(10) });
  assert.equal(stateOf(res, 11).state, 'needs_decision');
  assert.match(stateOf(res, 11).reason, /PR #5 还开着/);
  assert.deepEqual(res.to_archive, []);
  assert.equal(stateOf(res, 13).state, 'waiting', '#13 等 #11：#11 的 PR 还开着就不放行');
  assert.equal(res.all_done, false);
});

test('派发防重：claim 后算在做、再 claim 拒绝；release 后可重派；没有派发记录时 release 拒绝', () => {
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  const c = claim({ gh, itemRef: ref(11), session: 'sess-a', title: '同步状态读取丨1107', now: NOW });
  assert.equal(c.ok, true);
  assert.match(fixture[commentsKey(11)][0].body, /^批准执行派发：2026-11-07 acme\/app#11 → 会话 sess-a（同步状态读取丨1107）/);
  assert.equal(fixture[commentsKey(11)][0].body.startsWith('批准执行登记：'), false, '派发评论沿用 2026-11-07 改版的固定首行');
  assert.equal(stateOf(batchStatus({ gh, issueRef: ref(10) }), 11).session, 'sess-a');
  assert.throws(() => claim({ gh, itemRef: ref(11), session: 'sess-b', title: 'x丨1107', now: NOW }), /已派给会话 sess-a/);
  release({ gh, itemRef: ref(11), reason: '会话已删除', now: NOW });
  assert.equal(stateOf(batchStatus({ gh, issueRef: ref(10) }), 11).state, 'dispatchable');
  assert.throws(() => release({ gh, itemRef: ref(11), reason: '再撤一次', now: NOW }), /没有有效的派发记录/);
});

test('只认当前 gh 账号发的派发评论', () => {
  const comments = [{ id: 1, user: { login: 'someone-else' }, body: `批准执行派发：2026-11-07 ${ref(11)} → 会话 x（t丨1107）` }];
  assert.equal(activeDispatch(comments, ref(11), LOGIN), null);
});

test('待定问题没写「已定」：needs_decision，不派；写了「已定」就放行', () => {
  const pending = childBody({ pending: '- 图标用哪套？' });
  const decided = childBody({ pending: '- 图标用哪套？已定：用现有一套' });
  const base = parentFixture();
  const withPending = { ...base, [`api repos/${REPO}/issues/10/sub_issues?per_page=100`]: base[`api repos/${REPO}/issues/10/sub_issues?per_page=100`].map((i) => (i.number === 12 ? { ...i, body: pending } : i)) };
  assert.equal(stateOf(batchStatus({ gh: ghFrom(withPending), issueRef: ref(10) }), 12).state, 'needs_decision');
  const withDecided = { ...base, [`api repos/${REPO}/issues/10/sub_issues?per_page=100`]: base[`api repos/${REPO}/issues/10/sub_issues?per_page=100`].map((i) => (i.number === 12 ? { ...i, body: decided } : i)) };
  assert.equal(stateOf(batchStatus({ gh: ghFrom(withDecided), issueRef: ref(10) }), 12).state, 'dispatchable');
});

test('没按模板写的子 issue 标 invalid，不挡其他子 issue', () => {
  const base = parentFixture();
  const key = `api repos/${REPO}/issues/10/sub_issues?per_page=100`;
  const fixture = { ...base, [key]: base[key].map((i) => (i.number === 12 ? { ...i, body: '随便写的' } : i)) };
  const res = batchStatus({ gh: ghFrom(fixture), issueRef: ref(10) });
  assert.equal(stateOf(res, 12).state, 'invalid');
  assert.match(stateOf(res, 12).reason, /task-issue-child/);
  assert.deepEqual(res.dispatchable, [ref(11), ref(14)]);
});

test('「范围」没用反引号写路径、SC 缺验证层：派发前就标 invalid，不等验收时才发现', () => {
  const base = parentFixture();
  const key = `api repos/${REPO}/issues/10/sub_issues?per_page=100`;
  const badScope = childBody({ scope: ['- 相关测试'] });
  const badSc = childBody({ scs: ['- [ ] SC1 状态显示正确'] });
  const fixture = { ...base, [key]: base[key].map((i) => (i.number === 12 ? { ...i, body: badScope } : i.number === 14 ? { ...i, body: badSc } : i)) };
  const res = batchStatus({ gh: ghFrom(fixture), issueRef: ref(10) });
  assert.equal(stateOf(res, 12).state, 'invalid');
  assert.match(stateOf(res, 12).reason, /范围/);
  assert.equal(stateOf(res, 14).state, 'invalid');
  assert.match(stateOf(res, 14).reason, /验证/);
  assert.deepEqual(res.dispatchable, [ref(11)]);
});

test('独立 issue 入口：只有它自己一项', () => {
  const fixture = { ...standaloneFixture(), [openPullsKey()]: [] };
  const res = batchStatus({ gh: ghFrom(fixture), issueRef: ref(20) });
  assert.equal(res.kind, 'single');
  assert.deepEqual(res.dispatchable, [ref(20)]);
});

test('brief：开工消息保留原协议，请求只携带智能路由和执行设备', () => {
  const out = brief({ gh: ghFrom(parentFixture()), itemRef: ref(11), root: ref(10), lead: 'lead-sess-1', leadDevice: M3_MAX, repoDir: '/repos/app', project: '/repos/app', now: NOW });
  assert.deepEqual(Object.keys(out.request).sort(), ['device', 'message', 'model_group', 'project_path', 'title', 'use_worktree', 'working_dir']);
  assert.equal(out.request.model_group, 'praise-write-ui');
  assert.equal(out.request.device, M3_MAX);
  assert.match(out.request.message, /一个子 issue 只对应这一个 PR、这一个会话/);
  assert.equal(out.request.title, '同步状态读取丨1107');
  assert.equal(out.request.use_worktree, true);
  const m = out.request.message;
  assert.doesNotMatch(m, /输入来路与账本分工/);
  for (const must of ['推到正式 PR', 'lead-sess-1', `批准执行待验收 ${ref(11)} PR #<号> head`, `批准执行已转正式 ${ref(11)} PR #<号>`, `批准执行卡住 ${ref(11)}`, `批准执行请示 ${ref(11)}`,
    'timeout 540 gh pr checks', '不直接问用户', 'references/owner-protocol.md', `任务 issue：${ref(11)}`, '`manage_session_prs`（action=attach', '其余命名不变',
    '总 issue：acme/app#10', '不要 git checkout -b 另开分支', 'git push origin HEAD:<PR 分支名>', '不算越界', '全部检查都跑完且通过', `check-pr-body.sh --stage ready <owner/repo#PR号> ${ref(11)}`,
    '不要再发「待验收」', '批准执行未送达', 'DELIVERY_UNKNOWN', '指向的 PR 门禁规则（如 docs/dev-rules/ 下的文件）', '都写实际跑的命令和退出码', '只写「通过」不算']) {
    assert.ok(m.includes(must), `开工消息应写「${must}」`);
  }
  assert.equal(m.includes('加急'), false);
});

test('brief：已有开着的 PR 时标题带 #PR号，消息写明接着那个 PR 做；加急写明转正式后由 lead 合并', () => {
  const fixture = parentFixture({ extra: { [openPullsKey()]: [{ number: 5, draft: true, body: `任务 issue：${ref(11)}` }] } });
  const out = brief({ gh: ghFrom(fixture), itemRef: ref(11), root: ref(10), lead: 'L1', leadDevice: M3_MAX, repoDir: '/repos/app', project: '/repos/app', urgent: true, now: NOW });
  assert.equal(out.request.title, '#5-同步状态读取丨1107');
  assert.match(out.request.message, /已经有开着的 PR #5.*不开新 PR/s);
  assert.match(out.request.message, /git reset --hard origin\/<PR #5 的分支>/);
  assert.match(out.request.message, /加急任务/);
  assert.match(out.request.message, /发完「已转正式」就收工，之后由 lead/);
  assert.doesNotMatch(out.request.message, /跟进本 PR，直到合并或关闭/);
});

test('brief 拒绝旧的手动备选和网关参数', () => {
  const args = { gh: ghFrom(parentFixture()), itemRef: ref(11), root: ref(10), lead: 'L', leadDevice: M3_MAX, repoDir: '/r', project: '/r', now: NOW };
  assert.throws(() => brief({ ...args, routeIndex: 0 }), /--route-index 已删除/);
  assert.throws(() => brief({ ...args, gateway: 'Personal' }), /--gateway.*已删除/);
});
/** #11 首行加上「执行类型 <类型>」（brief 单读这个 issue）。 */
function fixtureWithKind(kindText) {
  const f = parentFixture();
  const key = `api repos/${REPO}/issues/11`;
  const body = f[key].body.replace('验证：browser-fixture', '验证：unit').replace('· 并行组 A ·', `· 并行组 A · 执行类型 ${kindText} ·`);
  assert.notEqual(body, f[key].body, '夹具首行应含「· 并行组 A ·」');
  return { ...f, [key]: { ...f[key], body } };
}
const briefOf = (fixture, extra = {}) => brief({ gh: ghFrom(fixture), itemRef: ref(11), root: ref(10), lead: 'L', leadDevice: M3_MAX, repoDir: '/r', project: '/r', now: NOW, ...extra });

test('#79 开工消息写明清理结束后的通知步骤和固定首行', () => {
  const lines = briefOf(parentFixture()).request.message.split('\n');
  const followUp = lines.find((line) => line.startsWith('6. '));
  assert.match(followUp, /清理检查后，最后给 lead 发「已合并 PR #N」或「PR #N 已关闭未合并」/);
  assert.ok(lines.includes('- `已合并 PR #<号>`'));
  assert.ok(lines.includes('- `PR #<号> 已关闭未合并`'));
});

test('brief：Mivo 与无仓库卡的仓逐字使用同一条原会话跟进指令', () => {
  const step = (out) => out.request.message.split('\n').find((line) => line.startsWith('6. '));
  const session = step(briefOf(parentFixture()));
  assert.match(session, /跟进.*直到合并或关闭/);
  assert.doesNotMatch(session, /不再推送/);
  const mivo = 'xindong/mivo-canvas-plugin';
  const fixture = JSON.parse(JSON.stringify(parentFixture()).replaceAll(REPO, mivo));
  const mivoRefs = { itemRef: `${mivo}#11`, root: `${mivo}#10` };
  assert.equal(step(briefOf(fixture, mivoRefs)), session);
});

test('#120 复盘：开工消息先接好 pr 技能跟进、拿到回执，再发「已转正式」；加急不加载 pr 技能', () => {
  const step = (out) => out.request.message.split('\n').find((line) => line.startsWith('6. '));
  const normal = step(briefOf(parentFixture()));
  const load = normal.indexOf('加载 GitHub 插件的 pr 技能');
  const send = normal.indexOf('拿到技能的回执后再给 lead 发「已转正式」');
  assert.ok(load >= 0 && send > load, '开工消息应先加载 pr 技能、拿到回执，再发「已转正式」');
  assert.ok(normal.includes('会话链接写在第二行，发完就结束本轮'), '开工消息应写独立任务链接放第二行');
  assert.equal(normal.includes('确认 CI 仍全绿，给 lead 发「已转正式」'), false, '不得在加载 pr 技能前就发「已转正式」');
  const urgent = step(briefOf(parentFixture(), { urgent: true }));
  assert.ok(urgent.includes('给 lead 发「已转正式」'), '加急也要发「已转正式」');
  assert.equal(urgent.includes('pr 技能'), false, '加急不加载 pr 技能');
});

const routeOf = (out) => out.request.model_group;

test('brief：逻辑及旧写法后端用逻辑智能路由', () => {
  const out = briefOf(fixtureWithKind('后端'));
  assert.equal(routeOf(out), 'praise-write-logic');
  assert.equal(out.request.device, M3_MAX);
  assert.equal(out.exec_kind, '逻辑');
  assert.equal(routeOf(briefOf(fixtureWithKind('逻辑'))), 'praise-write-logic');
});

test('#100 单审 P2-1：只认首行的执行类型，首段其他行的备注不换路线', () => {
  const f = parentFixture();
  const key = `api repos/${REPO}/issues/11`;
  const body = f[key].body.replace('\n\n## 目标', '\n备注：执行类型 后端\n\n## 目标');
  assert.notEqual(body, f[key].body, '夹具应有「## 目标」段');
  const out = briefOf({ ...f, [key]: { ...f[key], body } });
  assert.equal(out.exec_kind, '混合');
  // 第 2 轮单审：说明行插在引用行前面也不算
  const before = `说明：执行类型 后端\n${f[key].body}`;
  const outBefore = briefOf({ ...f, [key]: { ...f[key], body: before } });
  assert.equal(outBefore.exec_kind, '混合');
  assert.equal(routeOf(outBefore), 'praise-write-ui');
  // 独立 issue 的引用行照样认
  const standalone = f[key].body.replace('验证：browser-fixture', '验证：unit').replace(/^> 子 issue · 总 issue \S+ · /, '> 独立 issue · 执行类型 后端 · ');
  assert.notEqual(standalone, f[key].body, '夹具首行应以「> 子 issue · 总 issue」开头');
  assert.equal(briefOf({ ...f, [key]: { ...f[key], body: standalone } }).exec_kind, '逻辑');
  assert.equal(routeOf(out), 'praise-write-ui');
  assert.equal(out.request.device, M3_MAX);
});

test('brief：界面、前端、混合及未声明用界面智能路由', () => {
  for (const fixture of [parentFixture(), fixtureWithKind('界面'), fixtureWithKind('前端'), fixtureWithKind('混合')]) {
    const out = briefOf(fixture);
    assert.equal(routeOf(out), 'praise-write-ui');
    assert.equal(out.request.device, M3_MAX);
  }
  assert.equal(briefOf(parentFixture()).exec_kind, '混合');
});

test('#99 SC3 brief：--kind 优先于 issue 上写的类型；不认识的类型拒绝，报错写明允许值和实际值', () => {
  assert.equal(routeOf(briefOf(fixtureWithKind('混合'), { kind: '后端' })), 'praise-write-logic');
  assert.throws(() => briefOf(fixtureWithKind('后端'), { kind: '前端' }), /绕过失败改派/);
  assert.throws(() => briefOf(fixtureWithKind('全栈')), /#11 首行的执行类型 只能是 界面 \/ 逻辑 \/ 混合.*当前：全栈/);
  assert.throws(() => briefOf(parentFixture(), { kind: '全栈' }), /--kind 只能是 界面 \/ 逻辑 \/ 混合.*当前：全栈/);
  // --kind 合法也要拒绝首行写错的类型（#100 单审 P2-2）
  assert.throws(() => briefOf(fixtureWithKind('全栈'), { kind: '后端' }), /#11 首行的执行类型 只能是 界面 \/ 逻辑 \/ 混合.*当前：全栈/);
  const { ghPath, repoDir, headroomPath } = writeFixture(fixtureWithKind('混合'));
  const args = [CLI, 'brief', '--item', ref(11), '--root', ref(10), '--lead', 'L', '--lead-digest', leadReceipt('L'), '--lead-device', M3_MAX, '--repo-dir', repoDir, '--project', '/r', '--gh-fixture', ghPath, '--headroom-fixture', headroomPath, '--now', NOW];
  const bad = spawnSync(process.execPath, [...args, '--kind', '全栈'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--kind 只能是/);
  const ok = spawnSync(process.execPath, [...args, '--kind', '后端'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).request.model_group, 'praise-write-logic');
});

test('brief 余量采集失败时退回使用传入的 lead 设备', () => {
  const out = briefOf(parentFixture(), { leadDevice: M4_PRO, machineHeadroom: { ok: false, error: 'ssh timeout' } });
  assert.equal(out.request.device, M4_PRO);
  assert.equal(out.machine_check_unknown, true);
});

test('brief 的设备覆盖优先于 lead 设备', () => {
  const config = JSON.parse(readFileSync(new URL('../config/defaults.json', import.meta.url), 'utf8'));
  assert.equal(briefOf(parentFixture(), { config: { ...config, executionDevice: M4_PRO } }).request.device, M4_PRO);
});

test('brief CLI 缺少 lead 设备和配置覆盖时报错', () => {
  const { ghPath } = writeFixture(parentFixture());
  const result = spawnSync(process.execPath, [CLI, 'brief', '--item', ref(11), '--root', ref(10), '--lead', 'L', '--lead-digest', leadReceipt('L'),
    '--repo-dir', scratch, '--project', scratch, '--gh-fixture', ghPath], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--lead-device/);
});

test('可配置 M4 PRO，设备或任一类型的路由配置无效时拒绝', () => {
  const defaults = JSON.parse(readFileSync(new URL('../config/defaults.json', import.meta.url), 'utf8'));
  assert.deepEqual(selectDispatchRoute('逻辑', { ...defaults, executionDevice: M4_PRO }, M3_MAX),
    { device: M4_PRO, model_group: 'praise-write-logic' });
  assert.throws(() => selectDispatchRoute(null, { ...defaults, executionDevice: 'm3max' }), /executionDevice/);
  for (const key of ['ui', 'logic', 'mixed']) {
    assert.throws(() => selectDispatchRoute(null, { ...defaults, modelGroups: { ...defaults.modelGroups, [key]: '' } }, M3_MAX),
      new RegExp(`modelGroups\\.${key}`));
  }
});

test('brief CLI 在旧路线文件不存在时仍生成智能路由请求', () => {
  const { dir, ghPath, repoDir, headroomPath } = writeFixture(parentFixture());
  const args = [CLI, 'brief', '--item', ref(11), '--root', ref(10), '--lead', 'L', '--lead-digest', leadReceipt('L'), '--lead-device', M3_MAX, '--repo-dir', repoDir, '--project', repoDir, '--gh-fixture', ghPath, '--headroom-fixture', headroomPath];
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, APPROVE_EXEC_ROUTING: join(dir, 'missing') } });
  assert.equal(result.status, 0, result.stderr);
  const { request } = JSON.parse(result.stdout);
  assert.equal(request.model_group, 'praise-write-ui');
  assert.equal(request.device, M3_MAX);
});

test('PR 合入、子 issue 关闭后：status 列出该归档的执行会话（含撤回过的）；记过「批准执行归档」就不再列', () => {
  const fixture = closedA('completed');
  fixture[commentsKey(11)] = [
    { id: 1, user: { login: LOGIN }, body: `批准执行派发：2026-11-07 ${ref(11)} → 会话 sess-old（t丨1107）` },
    { id: 2, user: { login: LOGIN }, body: `批准执行撤回：2026-11-07 ${ref(11)}：会话崩了` },
    { id: 3, user: { login: LOGIN }, body: `批准执行派发：2026-11-07 ${ref(11)} → 会话 sess-new（t丨1107）` },
  ];
  const gh = ghFrom(fixture);
  const res = batchStatus({ gh, issueRef: ref(10) });
  assert.deepEqual(stateOf(res, 11).sessions_to_archive, ['sess-old', 'sess-new']);
  assert.deepEqual(res.to_archive, [{ ref: ref(11), session: 'sess-old' }, { ref: ref(11), session: 'sess-new' }]);
  archived({ gh, itemRef: ref(11), session: 'sess-old', now: NOW });
  assert.match(fixture[commentsKey(11)].at(-1).body, /^批准执行归档：2026-11-07 acme\/app#11 会话 sess-old/);
  assert.deepEqual(batchStatus({ gh, issueRef: ref(10) }).to_archive, [{ ref: ref(11), session: 'sess-new' }]);
  assert.throws(() => archived({ gh, itemRef: ref(11), session: 'sess-old', now: NOW }), /没有待归档的会话 sess-old/);
  assert.deepEqual(unarchivedSessions(fixture[commentsKey(11)], ref(11), 'someone-else'), []);
});

test('brief 拒绝：lead 不是会话 id、主目录不是绝对路径、没给项目', () => {
  const gh = ghFrom(parentFixture());
  assert.throws(() => brief({ gh, itemRef: ref(11), root: ref(10), lead: 'a b', repoDir: '/r', project: '/r', now: NOW }), /--lead/);
  assert.throws(() => brief({ gh, itemRef: ref(11), root: ref(10), lead: 'L', leadDevice: M3_MAX, repoDir: 'r', project: '/r', now: NOW }), /--repo-dir/);
  assert.throws(() => brief({ gh, itemRef: ref(11), root: ref(10), lead: 'L', leadDevice: M3_MAX, repoDir: '/r', project: '', now: NOW }), /--project/);
});

test('brief --root：只派入口 issue 范围内的子 issue；别的 issue、缺 --root 都拒绝（2026-11-07 复盘：#1839 越界派发）', () => {
  const fixture = { ...parentFixture(), ...standaloneFixture() };
  const gh = ghFrom(fixture);
  assert.throws(() => brief({ gh, itemRef: ref(20), root: ref(10), lead: 'L', leadDevice: M3_MAX, repoDir: '/r', project: '/r', now: NOW }), /acme\/app#20 不是 acme\/app#10 的子 issue/);
  assert.throws(() => brief({ gh, itemRef: ref(11), lead: 'L', leadDevice: M3_MAX, repoDir: '/r', project: '/r', now: NOW }), /--root/);
  assert.equal(brief({ gh, itemRef: ref(20), root: ref(20), lead: 'L', leadDevice: M3_MAX, repoDir: '/r', project: '/r', now: NOW }).ref, ref(20), '入口就是这个独立 issue 时照常派');
});

test('派工提示仅针对 Antigravity，保留开工头并指向已跟踪的规则', () => {
  const url = 'https://example.org/issue';
  const lines = toOwnerMessage({ ref: ref(11), title: 't', url, lead: 'L' }).split('\n');
  assert.deepEqual(lines.slice(0, 3), [`批准执行开工：${ref(11)}「t」`, url, '']);
  assert.equal(lines[3], AGY_RULE_HINT);
  assert.equal(lines.filter(line => line === AGY_RULE_HINT).length, 1);
  assert.match(AGY_RULE_HINT, /^仅限 Antigravity：.*已经有.*不用再读/);
  const path = AGY_RULE_HINT.match(/global-rules\/antigravity-AGENTS\.md/)?.[0];
  assert.ok(path);
  assert.ok(readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8').length);
  const template = readFileSync(new URL('../../orca-fanout/SKILL.md', import.meta.url), 'utf8');
  assert.match(template, /build-dispatch-footer\.mjs.*AGY_RULE_HINT/);
});

test('toOwnerMessage 不带 url 也能生成', () => {
  assert.match(toOwnerMessage({ ref: ref(11), title: 't', url: null, lead: 'L' }), /^批准执行开工：acme\/app#11「t」\n\n/);
});

test('CLI：status 走夹具 exit 0，未知子命令 exit 2', () => {
  const { ghPath } = writeFixture(parentFixture());
  const ok = spawnSync(process.execPath, [CLI, 'status', '--issue', ref(10), '--gh-fixture', ghPath], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout).dispatchable, [ref(11), ref(12), ref(14)]);
  const bad = spawnSync(process.execPath, [CLI, 'nope', '--gh-fixture', ghPath], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /子命令只能是/);
});

// notify：Mivo PR 转正式后 lead 把地址登记给合并伙伴（#97）

const MIVO = 'xindong/mivo-canvas-plugin';
const DEV = 'a'.repeat(64);
const LEAD = `${DEV}::lead-1`;
const PARTNER = `${'b'.repeat(64)}::partner-1`;
const pullKey = (n) => `api repos/${MIVO}/pulls/${n}`;
function partnerFile(content = { session: PARTNER }) {
  const path = join(mkdtempSync(join(tmpdir(), 'partner-')), 'partner.json');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

test('#97 SC1 notify：开着的 Mivo PR → 发给伙伴的登记消息，首行固定、JSON 带 lead 地址和这个 PR', () => {
  const gh = ghFrom({ [pullKey(2017)]: { state: 'open', merged_at: null } });
  const out = notify({ gh, prRef: `${MIVO}#2017`, leadAddress: LEAD, partnerPath: partnerFile(), now: NOW });
  assert.equal(out.already_merged, false);
  assert.equal(out.target_session_id, PARTNER);
  const [first, ...rest] = out.message.split('\n');
  assert.equal(first, 'praise-merge 通知登记');
  const json = JSON.parse(rest.join('\n').replace(/^```json\n/, '').replace(/\n```$/, ''));
  assert.deepEqual(json, { schema: 'praise-merge/notify@1', notify_session: LEAD, prs: [{ repo: MIVO, number: 2017 }], registered_at: NOW });
});

test('#97 SC2 notify：PR 已合入 → already_merged，不生成消息；其余情况都拒绝并说明原因', () => {
  const gh = ghFrom({ [pullKey(1)]: { state: 'closed', merged_at: '2026-11-08T00:00:00Z' }, [pullKey(2)]: { state: 'closed', merged_at: null }, [pullKey(3)]: { state: 'open', merged_at: null } });
  const merged = notify({ gh, prRef: `${MIVO}#1`, leadAddress: LEAD, partnerPath: partnerFile(), now: NOW });
  assert.deepEqual(merged, { ok: true, ref: `${MIVO}#1`, already_merged: true });
  assert.throws(() => notify({ gh, prRef: `${MIVO}#2`, leadAddress: LEAD, partnerPath: partnerFile(), now: NOW }), /已关闭且没合入（state=closed）/);
  assert.throws(() => notify({ gh, prRef: 'PraiseZhu/approve-exec#3', leadAddress: LEAD, partnerPath: partnerFile(), now: NOW }), /只有 Mivo（xindong\/mivo-canvas-plugin、xindong\/cindy-mivo-plugin）的 PR 要登记合入通知，当前：PraiseZhu\/approve-exec#3/);
  assert.throws(() => notify({ gh, prRef: `${MIVO}#3`, leadAddress: 'lead-1', partnerPath: partnerFile(), now: NOW }), /--lead-address 要填 <deviceId>::<lead 会话 id>.*当前：lead-1/);
  assert.throws(() => notify({ gh, prRef: `${MIVO}#3`, leadAddress: LEAD, partnerPath: join(tmpdir(), 'no-such-dir-97', 'partner.json'), now: NOW }), /读不到合并伙伴地址 .*（ENOENT）：伙伴没部署，不登记/);
  assert.throws(() => notify({ gh, prRef: `${MIVO}#3`, leadAddress: LEAD, partnerPath: partnerFile({ session: 'partner-1' }), now: NOW }), /里的 session 应是 <deviceId>::<会话 id>，当前：partner-1/);
});

test('新 Mivo PR 的通知登记保留新仓名', () => {
  const repo = 'xindong/cindy-mivo-plugin';
  const gh = ghFrom({ [`api repos/${repo}/pulls/23`]: { state: 'open' } });
  const out = notify({ gh, prRef: `${repo}#23`, leadAddress: LEAD, partnerPath: partnerFile(), now: NOW });
  assert.deepEqual(JSON.parse(out.message.split('\n')[2]).prs, [{ repo, number: 23 }]);
});

test('#97 notify CLI：走夹具 exit 0 输出一行 JSON；缺 --lead-address exit 2', () => {
  const { ghPath } = writeFixture({ [pullKey(2017)]: { state: 'open', merged_at: null } });
  const partner = partnerFile();
  const ok = spawnSync(process.execPath, [CLI, 'notify', '--pr', `${MIVO}#2017`, '--lead-address', LEAD, '--partner', partner, '--gh-fixture', ghPath, '--now', NOW], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).target_session_id, PARTNER);
  const bad = spawnSync(process.execPath, [CLI, 'notify', '--pr', `${MIVO}#2017`, '--partner', partner, '--gh-fixture', ghPath], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--lead-address/);
});

// v3：预开工（#107）与开工消息新增内容（#106）

const CHARTER_COMMENT = (over = {}) => ({ id: 500, user: { login: LOGIN }, body: `批准执行章程：2026-11-14\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
  schema: 'approve-exec/charter@1', merge: { auto_request: false, bases: ['main'] }, conflict: { same_file: 'parallel' }, prereview: 'feature', early_start: true,
  max_parallel: 4, manual_test: 'x', user_words: 'x', lead_session: `${'a'.repeat(64)}::lead-1`, ...over,
})} -->` });
const passEvent = (n) => ({ id: 600 + n, user: { login: LOGIN }, created_at: '2026-11-14T02:00:00Z', body: `批准执行通过 ${ref(n)} PR #7（head ${'a'.repeat(40)}）\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'verdict_pass', ref: ref(n), pr: 7, head: 'a'.repeat(40), at: '2026-11-14T02:00:00Z', id: 'p' })} -->` });
const reviseEvent = (n) => ({ id: 700 + n, user: { login: LOGIN }, created_at: '2026-11-14T03:00:00Z', body: `批准执行要改 ${ref(n)} PR #7（head ${'a'.repeat(40)}）\n\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'verdict_revise', ref: ref(n), pr: 7, head: 'a'.repeat(40), at: '2026-11-14T03:00:00Z', id: 'r' })} -->` });
const upstreamPr = { user: {login: LOGIN}, head: {repo:{full_name:REPO}}, number: 7, draft: true, body: `任务 issue：${ref(11)}` };

function earlyFixture({ charter = CHARTER_COMMENT(), aComments = [passEvent(11)], prs = [upstreamPr] } = {}) {
  return parentFixture({ extra: {
    [commentsKey(10)]: charter ? [charter] : [],
    [commentsKey(11)]: [{ id: 1, user: { login: LOGIN }, body: `批准执行派发：2026-11-14 ${ref(11)} → 会话 s11（t丨1114）` }, ...aComments],
    [openPullsKey()]: prs,
    [`api repos/${REPO}/pulls/7`]: { number: 7, head: { ref: 'feat/status-read' } },
  } });
}

test('预开工：章程允许、上游有唯一开着的 PR 且最新裁决是通过，等上游的 #13 进 early_dispatchable（状态仍是 waiting）', () => {
  const res = batchStatus({ gh: ghFrom(earlyFixture()), issueRef: ref(10) });
  assert.deepEqual(res.early_dispatchable, [ref(13)]);
  assert.equal(stateOf(res, 13).state, 'waiting');
  assert.equal(res.dispatchable.includes(ref(13)), false);
});

test('预开工不成立的四种情况：章程不允许、没有章程、没有上游 PR、上游有两个开着的 PR', () => {
  const none = (fixture) => assert.deepEqual(batchStatus({ gh: ghFrom(fixture), issueRef: ref(10) }).early_dispatchable, []);
  none(earlyFixture({ charter: CHARTER_COMMENT({ early_start: false }) }));
  none(earlyFixture({ charter: null }));
  none(earlyFixture({ prs: [] }));
  none(earlyFixture({ prs: [upstreamPr, { number: 8, draft: true, body: `任务 issue：${ref(11)}` }] }));
  for (const aComments of [[], [passEvent(11), reviseEvent(11)]]) {
    const gh = ghFrom(earlyFixture({ aComments, prs: [{ ...upstreamPr, draft: true }] }));
    assert.deepEqual(batchStatus({ gh, issueRef: ref(10) }).early_dispatchable, [ref(13)]);
  }
});

test('brief --early：开工消息写明上游 PR 号、分支名、PR 保持 Draft；不在 early_dispatchable 里的拒绝', () => {
  const { repoDir } = writeFixture({});
  const args = { root: ref(10), lead: 'lead-1', leadDevice: M3_MAX, repoDir, project: repoDir, now: NOW };
  const out = brief({ gh: ghFrom(earlyFixture()), itemRef: ref(13), early: true, ...args });
  assert.deepEqual(out.early_upstreams, [{ ref: ref(11), pr: 7, branch: 'feat/status-read' }]);
  const external = earlyFixture({prs:[]});
  external['api repos/'+REPO+'/issues/11'].body = childBody().replace('PR 指向 main','PR 在 team/app，从 author/fork 提');
  external[openPullsKey().replace(REPO,'team/app')] = [{...upstreamPr,
    head:{...upstreamPr.head, repo:{full_name:'author/fork'}, ref:'external-branch'}}];
  const cross = brief({gh:ghFrom(external), itemRef:ref(13), early:true, ...args});
  assert.equal(cross.early_upstreams[0].branch, 'external-branch');
  assert.ok(cross.request.message.includes('team/app#7（来源 author/fork）'));
  for (const must of ['预开工：', '基于上游草稿', '上游变更后同步', 'PR #7', 'feat/status-read', 'PR 保持 Draft', '上游全部合入前不发「待验收」']) assert.ok(out.request.message.includes(must), must);
  assert.throws(() => brief({ gh: ghFrom(earlyFixture()), itemRef: ref(12), early: true, ...args }), /不在 early_dispatchable 里/);
  assert.throws(() => brief({ gh: ghFrom(earlyFixture({ charter: null })), itemRef: ref(13), early: true, ...args }), /不在 early_dispatchable 里/);
});

test('开工消息带用户原话、章程三项、运行笔记读法；没有章程写「无章程」；有仓库卡带热点文件', () => {
  const { repoDir } = writeFixture({});
  const args = { root: ref(10), lead: 'lead-1', leadDevice: M3_MAX, repoDir, project: repoDir, now: NOW };
  const withCharter = brief({ gh: ghFrom(earlyFixture()), itemRef: ref(12), userWords: '先做 A 组，基线文件冲突不要串行', ...args }).request.message;
  for (const must of ['先做 A 组，基线文件冲突不要串行', '同文件冲突 不串行', '预审 feature', '预开工 允许', `note.mjs list --root ${ref(10)}`, 'event.mjs emit --type ready_for_verdict']) {
    assert.ok(withCharter.includes(must), must);
  }
  const plain = brief({ gh: ghFrom(parentFixture()), itemRef: ref(12), ...args }).request.message;
  assert.ok(plain.includes('运行章程：无章程。'));
  assert.equal(plain.includes('用户原话'), false);
  const card = { repo: REPO, hot_files: [{ path: 'scripts/ci/size.baseline.json', why: '每个加首屏 JS 的 PR 都要改' }], guards: [{ name: 'structure guard', rule: '单文件不超过 1200 行' }], pitfalls: ['集成分支 PR 不会被自动接单'] };
  const msg = toOwnerMessage({ ref: ref(12), title: 't', url: null, lead: 'lead-1', parent: ref(10), charter: null, card });
  for (const must of ['仓库卡（acme/app）', 'scripts/ci/size.baseline.json', '单文件不超过 1200 行', '集成分支 PR 不会被自动接单']) assert.ok(msg.includes(must), must);
  const expectedCardBlock = [
    '',
    '仓库卡（acme/app）：',
    '- 热点文件 `scripts/ci/size.baseline.json`：每个加首屏 JS 的 PR 都要改',
    '- 检查「structure guard」：单文件不超过 1200 行',
    '- 坑：集成分支 PR 不会被自动接单',
    '',
  ].join('\n');
  assert.ok(msg.includes(expectedCardBlock), 'batch.mjs 派单仓库卡段落须与改动前逐字一致');
});

test('并行上限：章程写了 max_parallel，名额用完时 brief 拒绝；status 给出还能派几个（单审 P2）', () => {
  const { repoDir } = writeFixture({});
  const args = { root: ref(10), lead: 'lead-1', leadDevice: M3_MAX, repoDir, project: repoDir, now: NOW };
  const full = () => ghFrom(earlyFixture({ charter: CHARTER_COMMENT({ max_parallel: 1 }) }));
  const st = batchStatus({ gh: full(), issueRef: ref(10) });
  assert.deepEqual([st.max_parallel, st.dispatch_budget], [1, 0]);
  assert.throws(() => brief({ gh: full(), itemRef: ref(12), ...args }), /限制在 1 个，现在已经有 1 个在跑/);
  const roomy = batchStatus({ gh: ghFrom(earlyFixture()), issueRef: ref(10) });
  assert.deepEqual([roomy.max_parallel, roomy.dispatch_budget], [4, 3]);
  assert.equal(batchStatus({ gh: ghFrom(parentFixture()), issueRef: ref(10) }).dispatch_budget, null, '没有章程不限');
});

test('并行上限在登记时再核一次：名额已满时 claim 拒绝，提示归档刚建的会话（单审第 2 轮 P2）', () => {
  const gh = ghFrom(earlyFixture({ charter: CHARTER_COMMENT({ max_parallel: 1 }) }));
  assert.throws(() => claim({ gh, itemRef: ref(12), session: 's12', title: 't丨1114', now: NOW }), /已经派满：归档刚建的会话 s12/);
  const ok = claim({ gh: ghFrom(earlyFixture()), itemRef: ref(12), session: 's12', title: 't丨1114', now: NOW });
  assert.equal(ok.session, 's12');
});

test('#111 brief 拒绝逻辑/旧后端碰界面或视觉层，覆盖参数不能绕过首行', () => {
  for (const declared of ['逻辑', '后端']) {
    const f = fixtureWithKind(declared);
    const key = `api repos/${REPO}/issues/11`;
    f[key].body = f[key].body.replace('src/sync/status.ts', 'src/canvas/view.tsx');
    assert.throws(() => briefOf(f), /声明逻辑但判定为界面.*src\/canvas\/view.tsx/);
    assert.throws(() => briefOf(f, { kind: '混合' }), /src\/canvas\/view.tsx/);
    f[key].body = fixtureWithKind(declared)[key].body.replace('验证：unit', '验证：cindy-windows');
    assert.throws(() => briefOf(f), /cindy-windows/);
  }
});

test('#111 brief 保留保守声明并输出提示理由；缺声明走混合', () => {
  for (const declared of ['混合', '界面', '前端']) {
    const out = briefOf(fixtureWithKind(declared));
    assert.equal(out.exec_kind, declared === '混合' ? '混合' : '界面');
    assert.equal(out.kind_hint, '逻辑');
    assert.ok(out.kind_hint_reasons.some((s) => s.includes('逻辑文件 1 个')));
    assert.equal(out.request.model_group, 'praise-write-ui');
  }
  const f = fixtureWithKind('混合');
  const key = `api repos/${REPO}/issues/11`;
  f[key].body = f[key].body.replace('执行类型 混合 · ', '');
  const out = briefOf(f);
  assert.equal(out.exec_kind, '混合');
  assert.equal(out.kind_hint, '逻辑');
});

test('#111 classify CLI 展开 git ls-files、读取卡片，item/body-file 都只读', () => {
  const f = parentFixture();
  const key = `api repos/${REPO}/issues/11`;
  f[key].body = childBody({ scope: ['- `src/canvas/**`：界面', '- `src/new.vue`：新界面'], scs: ['- [ ] SC1 看界面。验证：browser-fixture'] });
  const { dir, ghPath, repoDir } = writeFixture(f);
  mkdirSync(join(repoDir, 'src/canvas'), { recursive: true });
  writeFileSync(join(repoDir, 'src/canvas/view.tsx'), 'export default 1;');
  assert.equal(spawnSync('git', ['-C', repoDir, 'add', '.']).status, 0);
  const calls = [];
  const fake = ghFrom(f);
  const result = classify({ gh: (args) => { calls.push(args); return fake(args); }, repo: REPO, repoDir, itemRef: ref(11) });
  assert.deepEqual(Object.keys(result).sort(), ['kind', 'ui_files', 'logic_files', 'visual_layers', 'reasons'].sort());
  assert.deepEqual(result.ui_files, ['src/canvas/view.tsx', 'src/new.vue']);
  assert.equal(result.kind, '界面');
  assert.deepEqual(calls, [['api', `repos/${REPO}/issues/11`]]);
  const bodyFile = join(dir, 'body.md');
  writeFileSync(bodyFile, f[key].body);
  const cli = (...tail) => spawnSync(process.execPath, [CLI, 'classify', '--repo', REPO, '--repo-dir', repoDir, '--gh-fixture', ghPath, ...tail], { encoding: 'utf8' });
  const fixtureBefore = readFileSync(ghPath, 'utf8');
  for (const tail of [['--item', ref(11)], ['--body-file', bodyFile]]) {
    const out = cli(...tail);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout), result);
  }
  assert.equal(readFileSync(ghPath, 'utf8'), fixtureBefore, '只读分类不写 gh 夹具');
  for (const tail of [[], ['--item', ref(11), '--body-file', bodyFile], ['--item', 'other/repo#11']]) assert.equal(cli(...tail).status, 2);
  const blocked = spawnSync(process.execPath, [CLI, 'brief', '--item', ref(11), '--root', ref(10), '--lead', 'L', '--lead-digest', leadReceipt('L'), '--lead-device', M3_MAX, '--repo-dir', repoDir, '--project', repoDir, '--kind', '逻辑', '--gh-fixture', ghPath], { encoding: 'utf8' });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /src\/canvas\/view.tsx/);
  assert.throws(() => classifyBody({ body: f[key].body, repo: REPO, repoDir: join(dir, 'missing') }), /git ls-files/);
});

test('新老 Mivo 仓分类：画布界面与 tooling 脚本保持分开', () => {
  const { dir, repoDir } = writeFixture({});
  const bodyFile = join(dir, 'mivo-scope.md');
  for (const [scope, path, kind] of [
    ['modules/canvas/src/workspace/**/*.tsx', 'modules/canvas/src/workspace/editor/view.tsx', '界面'],
    ['modules/canvas/tooling/**/*.mjs', 'modules/canvas/tooling/ci/check.mjs', '逻辑'],
    ['modules/canvas/src/workspace/editor/draw.ts', 'modules/canvas/src/workspace/editor/draw.ts', '界面'],
  ]) {
    mkdirSync(join(repoDir, path, '..'), { recursive: true });
    writeFileSync(join(repoDir, path), 'export {};');
    assert.equal(spawnSync('git', ['-C', repoDir, 'add', path]).status, 0);
    writeFileSync(bodyFile, childBody({ scope: [`- \`${scope}\`：目标文件`], scs: ['- [ ] SC1 验证目标文件。验证：unit'] }));
    for (const repo of [MIVO, 'xindong/cindy-mivo-plugin']) {
      const result = spawnSync(process.execPath, [CLI, 'classify', '--repo', repo, '--repo-dir', repoDir, '--body-file', bodyFile], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const classified = JSON.parse(result.stdout);
      const expected = repo === MIVO && path.endsWith('/draw.ts') ? '逻辑' : kind;
      assert.equal(classified.kind, expected, `${repo}: ${scope}`);
      assert.deepEqual(expected === '界面' ? classified.ui_files : classified.logic_files, [path]);
    }
  }
});

test('回归：brief 分类错误带子 issue 引用', () => {
  const f = parentFixture();
  const key = `api repos/${REPO}/issues/11`;
  f[key].body = f[key].body.replace('- `src/sync/status.ts`：读状态', '');
  f[key].body = f[key].body.replace('- `tests/sync/*.test.ts`：相关测试', '');
  assert.throws(() => briefOf(f), /acme\/app#11 「范围」段没有任何文件路径列表项/);
});

test('#112 claim route 写入事件，status 仍识别旧派发', () => {
  const fixture = parentFixture(); const gh = ghFrom(fixture);
  const route = { agent: 'codex', model: 'gpt-6.3-astra', kind: '混合', route_index: 1 };
  claim({ gh, itemRef: ref(11), session: 'routed', title: '路线测试丨1115', route, now: NOW });
  const body = fixture[commentsKey(11)].at(-1).body;
  const payload = JSON.parse(/<!-- approve-exec:event v1 (.*) -->/.exec(body)[1]);
  assert.deepEqual(payload.route, route);
  assert.equal(stateOf(batchStatus({ gh, issueRef: ref(10) }), 11).state, 'in_progress');
  const legacy = parentFixture({ extra: { [commentsKey(11)]: [{ id: 1, user: { login: LOGIN }, body: `批准执行派发：2026-11-15 ${ref(11)} → 会话 old（旧）` }] } });
  assert.equal(stateOf(batchStatus({ gh: ghFrom(legacy), issueRef: ref(10) }), 11).state, 'in_progress');
});

test('#112 claim CLI --route-json 持久化成功路线，不合法 JSON 拒绝', () => {
  const { ghPath } = writeFixture(parentFixture());
  const route = { agent: 'codex', model: 'gpt-6.3-astra', kind: '混合', route_index: 1 };
  const args = [CLI, 'claim', '--item', ref(11), '--session', 'cli-route', ...claimArgs('cli-route'), '--title', '路线丨1115', '--gh-fixture', ghPath];
  const bad = spawnSync(process.execPath, [...args, '--route-json', '{'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  const ok = spawnSync(process.execPath, [...args, '--route-json', JSON.stringify(route)], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const persisted = JSON.parse(readFileSync(ghPath, 'utf8'));
  const comments = persisted[commentsKey(11)];
  assert.equal(comments.length, 1);
  const payload = JSON.parse(/<!-- approve-exec:event v1 (.*) -->/.exec(comments[0].body)[1]);
  assert.deepEqual(payload.route, route);
});

test('claim CLI 记录 ACP 回执的实际模型并拒绝未知引擎', () => {
  const { ghPath } = writeFixture(parentFixture());
  const route = { agent: 'acp', model: 'gemini-4-neon', kind: '混合', route_index: 0 };
  const args = [CLI, 'claim', '--item', ref(11), '--session', 'acp-route', ...claimArgs('acp-route', leadReceipt('acp-route', 'acp', 'gemini-4-neon', { effort: 'high' })), '--title', 'ACP 路线丨1115', '--gh-fixture', ghPath];
  const unknown = spawnSync(process.execPath, [...args, '--route-json', JSON.stringify({ ...route, agent: 'unknown' })], { encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /dispatch route/);
  assert.deepEqual(JSON.parse(readFileSync(ghPath, 'utf8'))[commentsKey(11)], []);

  const accepted = spawnSync(process.execPath, [...args, '--route-json', JSON.stringify(route)], { encoding: 'utf8' });
  assert.equal(accepted.status, 0, accepted.stderr);
  const comments = JSON.parse(readFileSync(ghPath, 'utf8'))[commentsKey(11)];
  assert.equal(comments.length, 1);
  const payload = JSON.parse(/<!-- approve-exec:event v1 (.*) -->/.exec(comments[0].body)[1]);
  assert.equal(payload.type, 'dispatch');
  assert.equal(payload.session, 'acp-route');
  assert.deepEqual(payload.route, route);
});

function runMergeRequest({
  verdicts,
  repo = 'PraiseZhu/app', order = '', hard = false, changes = {},
  issuePrMerged = null, orderPrMerged = null, task = ref(13), labels = [], charterOver = {},
  labelActor = 'praisebuild[bot]', pushedAt = '2026-11-13T11:00:00Z', removed = false,
} = {}) {
  const fixture = parentFixture({ cBody: childBody({ deps: hard ? '等 #11 合进 main' : '无' }) });
  const mergedAt = '2026-11-13T12:00:00Z';
  fixture[commentsKey(10)] = [CHARTER_COMMENT({ merge: { auto_request: true, bases: ['main'] }, ...charterOver })];
  fixture[commentsKey(13)] = verdicts ? [] : [passEvent(13)];
  fixture[`api repos/${REPO}/pulls/7`] = {
    state: 'open', draft: false, base: { ref: 'main' }, head: { sha: 'a'.repeat(40), ref: 'feature' },
    user: { login: 'PraiseZhu' },
    body: `任务 issue：${task}\n${order}`, labels, ...changes,
  };
  if (verdicts) {
    fixture[`pr checks 7 --repo ${REPO} --json name,bucket`] = [{ name: 'unit', bucket: 'pass' }];
    const gh = ghFrom(fixture);
    for (const type of verdicts) {
      emit({ gh, type, itemRef: ref(13), pr: 7, head: 'a'.repeat(40), note: type });
    }
  }
  fixture[`api repos/${REPO}/issues/7/events?per_page=100&page=1`] = [
    { event: 'labeled', label: { name: 'mivo-review:merge-ready' }, actor: { login: labelActor }, created_at: mergedAt },
    ...(removed ? [{ event: 'unlabeled', label: { name: 'mivo-review:merge-ready' }, actor: { login: labelActor }, created_at: '2026-11-13T12:01:00Z' }] : []),
  ];
  if (pushedAt !== null) {
    fixture[`api repos/${REPO}/activity?ref=refs%2Fheads%2Ffeature&per_page=100`] = [
      { after: 'a'.repeat(40), timestamp: pushedAt },
    ];
  }
  fixture[`api repos/${REPO}/issues/11/timeline?per_page=100&page=1`] = [{
    event: 'cross-referenced',
    source: { issue: { repository_url: `https://api.github.com/repos/${REPO}`, body: `任务 issue：${ref(11)}`, pull_request: { merged_at: issuePrMerged ? mergedAt : null } } },
  }];
  fixture[`api repos/${repo.toLowerCase()}/pulls/8`] = { merged_at: orderPrMerged ? mergedAt : null };
  const { ghPath } = writeFixture(JSON.parse(JSON.stringify(fixture).replaceAll(REPO, repo)));
  return spawnSync(process.execPath, [CLI, 'merge-request', '--pr', `${repo}#7`, '--root', `${repo}#10`, '--lead', 'lead-1', '--gh-fixture', ghPath], { encoding: 'utf8' });
}

test('#1063 merge-request：同一版本要改时拒绝，再通过后放行', () => {
  const verdicts = ['verdict_pass', 'verdict_revise'];
  const blocked = runMergeRequest({ verdicts });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /最新的裁决不是通过/);
  const passed = runMergeRequest({ verdicts: [...verdicts, 'verdict_pass'] });
  assert.equal(passed.status, 0, passed.stderr);
});

test('merge-request：章程授权的 PraiseZhu 子 PR 不需放行标签，其他 owner 仍须用户授权', () => {
  const self = runMergeRequest({ hard: true, issuePrMerged: true });
  assert.equal(self.status, 0, self.stderr);
  const out = JSON.parse(self.stdout);
  assert.equal(out.route, 'self');
  assert.equal(out.head, 'a'.repeat(40));
  assert.deepEqual(out.pr_merge_input.prs[0].scope, {
    root: 'PraiseZhu/app#10', task: 'PraiseZhu/app#13', base: 'main', head: out.head,
  });
  assert.equal(out.pr_merge_input.authorization_text, '批准执行运行章程（PraiseZhu/app#10）：x');

  const other = runMergeRequest({ repo: 'otherorg/app' });
  assert.equal(other.status, 2);
  assert.match(other.stderr, /等用户说「合并」/);
});

test('merge-request：列出未合入的硬依赖和 PR 依赖，全部合入才发请求', () => {
  for (const repo of ['PraiseZhu/app', 'xindong/mivo-canvas-plugin']) {
    const options = { repo, hard: true, order: '合并顺序：等 #8 合入后', labels: [{ name: 'review:merge-ready' }] };
    const blocked = runMergeRequest(options);
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /等依赖合入.+issue .*#11.+PR .*#8/);
    const passed = runMergeRequest({ ...options, issuePrMerged: true, orderPrMerged: true });
    assert.equal(passed.status, 0, passed.stderr);
    const out = JSON.parse(passed.stdout);
    assert.equal(out.route, repo.startsWith('PraiseZhu/') ? 'self' : 'partner');
    if (out.route === 'partner') {
      assert.deepEqual(out, {
        ok: true, pr: `${repo}#7`, already_merged: false, route: 'partner',
        pr_merge_input: { session_id: 'lead-1', notify_session: `${'a'.repeat(64)}::lead-1`, authorization_text: 'x', prs: [{ repo, number: 7 }] },
      });
    }
  }
  const none = runMergeRequest({ order: '合并顺序：无' });
  assert.equal(none.status, 0, none.stderr);
});

test('merge-request：head 更新或正文冒认任务 issue 时拒绝', () => {
  const changed = runMergeRequest({ changes: { head: { sha: 'b'.repeat(40) } } });
  assert.equal(changed.status, 2);
  assert.match(changed.stderr, /lead 要重新判/);
  const unrelated = runMergeRequest({ task: ref(99) });
  assert.equal(unrelated.status, 2);
  assert.match(unrelated.stderr, /不是 .*#10 的子 issue/);
  const comment = runMergeRequest({ changes: { body: `<!--\n任务 issue：${ref(13)}\n-->` } });
  assert.equal(comment.status, 2);
  assert.match(comment.stderr, /正文「任务 issue」是 空/);
});

test('合并顺序解析与 praise-merge toMergeOrder 的约定一致，缺行视为无依赖', () => {
  const repo = 'PraiseZhu/App';
  for (const [body, expected] of [
    ['合并顺序：无', []],
    ['合并顺序：无依赖', []],
    ['- 合并顺序: 等 #8、#8 合入后', ['praisezhu/app#8']],
    ['* 合并顺序：等 Xindong/Other#9 合入后', ['xindong/other#9']],
    ['<!--\n合并顺序：#404\n-->\n合并顺序：无', []],
    ['<!--\n合并顺序：#404\n-->', []],
    ['', []],
  ]) assert.deepEqual(mergeOrderDeps(body, repo, 7), expected, body);
  for (const body of ['合并顺序：稍后', '合并顺序：#7', '合并顺序：无\n合并顺序：#8']) {
    assert.throws(() => mergeOrderDeps(body, repo, 7), /合并顺序/);
  }
});

test('#122 merge-request：xindong 非 Mivo 走 lead 授权，Mivo 未写顺序交 lead 做合并前验收；既有自动合并不变', () => {
  const acceptor = `${'b'.repeat(64)}::build-1`;
  // 1) xindong 非 Mivo 子 PR：有 acceptor_session → lead 授权路径
  const xindongNonMivo = runMergeRequest({ repo: 'xindong/example', charterOver: { acceptor_session: acceptor } });
  assert.equal(xindongNonMivo.status, 0, xindongNonMivo.stderr);
  assert.equal(JSON.parse(xindongNonMivo.stdout).route, 'self');

  // 2) Mivo 子 PR 无「合并顺序」+ 有 acceptor_session → 不走自动合并，交 lead 做合并前验收
  // 3) Mivo 子 PR 有合法「合并顺序」+ 有 acceptor_session → 仍走自动合并（partner）
  for (const [mivoRepo, label] of [
    ['xindong/mivo-canvas-plugin', 'review:merge-ready'],
    ['xindong/cindy-mivo-plugin', 'mivo-review:merge-ready'],
  ]) {
    const mivoNoOrder = runMergeRequest({
      repo: mivoRepo,
      order: '',
      labels: [{ name: label }],
      charterOver: { acceptor_session: acceptor },
    });
    assert.equal(mivoNoOrder.status, 2, mivoRepo);
    assert.match(mivoNoOrder.stderr, /不走自动合并，由 lead.*做合并前验收/, mivoRepo);
    assert.doesNotMatch(mivoNoOrder.stderr, /acceptor_session|等用户说「合并」/, mivoRepo);

    const mivoWithOrder = runMergeRequest({
      repo: mivoRepo,
      order: '合并顺序：无',
      labels: [{ name: label }],
      charterOver: { acceptor_session: acceptor },
    });
    assert.equal(mivoWithOrder.status, 0, `${mivoRepo}: ${mivoWithOrder.stderr}`);
    assert.equal(JSON.parse(mivoWithOrder.stdout).route, 'partner', mivoRepo);
  }

  // 4) PraiseZhu 非 Mivo 子 PR + 有 acceptor_session → 仍走章程自动合并（self）
  const personal = runMergeRequest({ repo: 'PraiseZhu/app', charterOver: { acceptor_session: acceptor } });
  assert.equal(personal.status, 0, personal.stderr);
  assert.equal(JSON.parse(personal.stdout).route, 'self');

  // 5) 排除名单与其他 owner 仓仍需用户授权；BUILD 的 Mivo PR 交 lead 验收
  for (const otherRepo of ['xindong/mivo-canvas', 'xindong/xdmaker', 'makecindy/cindy', 'otherorg/app']) {
    const withBuild = runMergeRequest({ repo: otherRepo, charterOver: { acceptor_session: acceptor } });
    assert.equal(withBuild.status, 2, otherRepo);
    assert.match(withBuild.stderr, /等用户说「合并」/, otherRepo);

    const withoutBuild = runMergeRequest({ repo: otherRepo });
    assert.equal(withoutBuild.status, 2, otherRepo);
    assert.match(withoutBuild.stderr, /所在仓需要等用户说「合并」/, otherRepo);
    assert.doesNotMatch(withoutBuild.stderr, /发给 BUILD/, otherRepo);
  }
});

test('merge-request：新仓已有效放行但作者或目标分支不符合伙伴条件时交 lead 验收', () => {
  const options = {
    repo: 'xindong/cindy-mivo-plugin',
    order: '合并顺序：无',
    labels: [{ name: 'mivo-review:merge-ready' }],
    charterOver: { acceptor_session: `${'b'.repeat(64)}::build-1`, merge: { auto_request: true, bases: ['main', 'integration/*'] } },
  };
  const prevAuthors = process.env.MIVO_NO_ORDER_AUTHORS;
  process.env.MIVO_NO_ORDER_AUTHORS = 'maintainer-c';
  try {
  for (const overrides of [
    { changes: { user: { login: 'praise-qa[bot]' } } },
    { changes: { user: { login: 'maintainer-c' } } },
    { changes: { base: { ref: 'integration/s1' } } },
  ]) {
    const out = runMergeRequest({ ...options, ...overrides });
    assert.equal(out.status, 2, out.stderr);
    assert.match(out.stderr, /未满足新仓自动接单条件，不走自动合并，由 lead.*做合并前验收/);
  }
  } finally {
    if (prevAuthors === undefined) delete process.env.MIVO_NO_ORDER_AUTHORS;
    else process.env.MIVO_NO_ORDER_AUTHORS = prevAuthors;
  }
});

for (const [name, overrides, reason] of [
  ['非 PraiseBuild 挂标', { labelActor: 'github-actions[bot]' }, /最后一次.*须由 praisebuild/],
  ['最后一次标签事件是撤标', { removed: true }, /最后一次.*须由 praisebuild/],
  ['放行标签过期', { pushedAt: '2026-11-13T12:01:00Z' }, /挂标时间未晚于/],
  ['挂标与推送同一秒', { pushedAt: '2026-11-13T12:00:00Z' }, /挂标时间未晚于/],
  ['读不到推送时间', { pushedAt: null }, /读不到当前 head 的推送时间/],
]) {
  test(`merge-request：新仓${name}时拒绝放行，不转 BUILD 或伙伴`, () => {
    for (const charterOver of [{}, { acceptor_session: `${'b'.repeat(64)}::build-1` }]) {
      const out = runMergeRequest({
        repo: 'xindong/cindy-mivo-plugin',
        // 缺少合并顺序的 PR 若已放行，会走 BUILD 分支。
        order: '',
        labels: [{ name: 'mivo-review:merge-ready' }],
        charterOver,
        ...overrides,
      });
      assert.equal(out.status, 2, out.stderr);
      assert.equal(out.stdout, '');
      assert.match(out.stderr, reason);
      assert.match(out.stderr, /等审查机在当前提交重新放行/);
      assert.doesNotMatch(out.stderr, /发给 BUILD/);
    }
  });
}

test('merge-request：新仓有效放行但不符合自动接单条件且没有 BUILD 章程时等用户授权', () => {
  const out = runMergeRequest({
    repo: 'xindong/cindy-mivo-plugin',
    labels: [{ name: 'mivo-review:merge-ready' }],
  });
  assert.equal(out.status, 2, out.stderr);
  assert.match(out.stderr, /未满足新仓自动接单条件.*等用户说「合并」/);
});

test('#124 SC2 执行会话标题格式保持 #<PR号>-<人话任务名>丨<MMDD> 不变，leadSessionTitle 带 lead- 前缀', () => {
  const item = { ref: 'acme/app#11', number: 11, title: '[子1/3] 画布丢失彻底修复：兼容细节（含备份）' };
  assert.equal(sessionTitle(item, '2026-12-07T16:00:00Z'), '画布丢失彻底修复丨1208');
  assert.equal(sessionTitle(item, '2026-12-07T16:00:00Z', { pr: 42 }), '#42-画布丢失彻底修复丨1208');
  assert.equal(sessionTitle(item, '2026-12-07T15:59:59Z', { pr: 42 }), '#42-画布丢失彻底修复丨1207');
  assert.equal(sessionTitle(item, '2026-12-07T16:00:00Z', { pr: 42, name: '短名覆盖' }), '#42-短名覆盖丨1208');
  assert.equal(leadSessionTitle({ ref: 'acme/app#10', number: 10, title: '[总] 画布丢失彻底修复：兼容细节' }, '2026-12-07T16:00:00Z'), 'lead-画布丢失彻底修复丨1208');
  assert.equal(leadSessionTitle({ ref: 'acme/app#10', number: 10, title: '[总] english only' }, '2026-12-07T16:00:00Z', { name: '画布修复' }), 'lead-画布修复丨1208');
  assert.throws(() => leadSessionTitle({ ref: 'acme/app#10', number: 10, title: '[总] english only' }, '2026-12-07T16:00:00Z'), /--name/);
});

test('#126 SC2 session-request 为非 brief 场景生成带 project_path 的请求，缺绝对路径或非法参数退出 2', () => {
  const out = sessionRequest({
    title: '#61-同步主干解冲突丨1208', lead: 'L', leadDigest: leadReceipt('L'),
    message: '同步 origin/main 并解决冲突后推送。',
    repoDir: '/repos/praise-merge',
    project: '/repos/praise-merge',
    leadDevice: M3_MAX,
    kind: '逻辑',
    baseRef: 'origin/main',
  });
  assert.deepEqual(out, {
    ok: true,
    exec_kind: '逻辑',
    request: {
      title: '#61-同步主干解冲突丨1208',
      message: '同步 origin/main 并解决冲突后推送。',
      working_dir: '/repos/praise-merge',
      project_path: '/repos/praise-merge',
      use_worktree: true,
      base_ref: 'origin/main',
      device: M3_MAX,
      model_group: 'praise-write-logic',
    },
  });

  // --no-worktree 场景（不带 base_ref）；--no-worktree 与 --base-ref 互斥
  const noWt = sessionRequest({
    title: '临时只读排查丨1208', lead: 'L', leadDigest: leadReceipt('L'),
    message: '检查配置。',
    repoDir: '/repos/app',
    project: '/repos/app',
    leadDevice: M3_MAX,
    useWorktree: false,
  });
  assert.equal(noWt.request.use_worktree, false);
  assert.equal('base_ref' in noWt.request, false);
  assert.equal(noWt.request.model_group, 'praise-write-ui');
  assert.throws(() => sessionRequest({
    title: 'x', message: 'y', repoDir: '/repos/app', project: '/repos/app', leadDevice: M3_MAX, useWorktree: false, baseRef: 'origin/main',
  }), /--base-ref/);

  // 缺/相对路径 --project 或 --repo-dir 或缺消息均拒绝；brief 同样拒绝相对路径 --project
  for (const badProject of ['', '   ', 'relative/proj', null, undefined]) {
    assert.throws(() => sessionRequest({
      title: 'x', message: 'y', repoDir: '/repos/app', project: badProject, leadDevice: M3_MAX,
    }), /--project/);
  }
  assert.throws(() => briefOf(parentFixture(), { project: 'relative/proj' }), /--project/);
  assert.throws(() => sessionRequest({ title: 'a\nb', message: 'y', repoDir: '/r', project: '/r', leadDevice: M3_MAX }), /--title/);
  assert.throws(() => sessionRequest({ title: 'a', message: '', repoDir: '/r', project: '/r', leadDevice: M3_MAX }), /--message/);

  // CLI 支持 --message-file 与 --no-worktree，并拒绝同时传 --message 与 --message-file
  const msgPath = join(scratch, 'session-msg.txt');
  writeFileSync(msgPath, '第一行\n第二行');
  const cliOk = spawnSync(process.execPath, [
    CLI, 'session-request', '--lead', 'L', '--lead-digest', leadReceipt('L'),
    '--title', '#61-同步主干解冲突丨1208',
    '--message-file', msgPath,
    '--repo-dir', '/repos/praise-merge',
    '--project', '/repos/praise-merge',
    '--lead-device', M3_MAX,
    '--kind', '逻辑',
    '--no-worktree',
  ], { encoding: 'utf8' });
  assert.equal(cliOk.status, 0, cliOk.stderr);
  const parsed = JSON.parse(cliOk.stdout);
  assert.equal(parsed.request.project_path, '/repos/praise-merge');
  assert.equal(parsed.request.working_dir, '/repos/praise-merge');
  assert.equal(parsed.request.use_worktree, false);
  assert.equal(parsed.request.message, '第一行\n第二行');
  assert.equal(parsed.request.model_group, 'praise-write-logic');

  const cliConflict = spawnSync(process.execPath, [
    CLI, 'session-request',
    '--title', 'x', '--message', 'a', '--message-file', msgPath,
    '--repo-dir', '/r', '--project', '/r', '--lead-device', M3_MAX,
  ], { encoding: 'utf8' });
  assert.equal(cliConflict.status, 2);
  assert.match(cliConflict.stderr, /不能同时传/);
});

test('#126 SC2 claim 核对回执 project_path 与请求一致，缺失/null/不符拒绝并不写派发评论', () => {
  const { ghPath } = writeFixture(parentFixture());
  const baseArgs = [CLI, 'claim', '--item', ref(11), '--session', 'proj-sess', ...claimArgs('proj-sess'), '--title', '项目校验丨1208', '--gh-fixture', ghPath];

  // 回执 project_path 为 null、空串、省略或不同项目 → 均退出 2，提示先归档再重派，且不写评论
  for (const extra of [
    ['--expected-project', '/repos/app', '--actual-project', 'null'],
    ['--expected-project', '/repos/app', '--actual-project', ''],
    ['--expected-project', '/repos/app'],
    ['--expected-project', '/repos/app', '--actual-project', '/repos/other'],
    ['--actual-project', '/repos/app'],
  ]) {
    const res = spawnSync(process.execPath, [...baseArgs, ...extra], { encoding: 'utf8' });
    assert.equal(res.status, 2, `${extra.join(' ')}: ${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.deepEqual(JSON.parse(readFileSync(ghPath, 'utf8'))[commentsKey(11)], []);
  }
  const mismatch = spawnSync(process.execPath, [
    ...baseArgs, '--expected-project', '/repos/app', '--actual-project', 'null',
  ], { encoding: 'utf8' });
  assert.match(mismatch.stderr, /按派发失败处理，先归档刚建的会话 proj-sess，再重派/);

  // 路径一致（含尾斜杠归一化）→ 登记成功
  const ok = spawnSync(process.execPath, [
    ...baseArgs, '--expected-project', '/repos/app', '--actual-project', '/repos/app/',
  ], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(readFileSync(ghPath, 'utf8'))[commentsKey(11)].length, 1);
});

test('#148 SC1 brief 按机器余量选 M3 MAX、分流 M4 PRO，两台都不满足时返回 wait: true 且不给 device', () => {
  // 1) M3 MAX 可用内存 20%、负载 6 → 即使 lead 在 M4 PRO 也选 M3 MAX
  const pickM3 = briefOf(parentFixture(), {
    leadDevice: M4_PRO,
    machineHeadroom: {
      ok: true,
      m3max: { ok: true, freeMemPercent: 20, load1m: 6 },
      m4pro: { ok: true, freeMemPercent: 50 },
    },
  });
  assert.equal(pickM3.ok, true);
  assert.equal(pickM3.wait, undefined);
  assert.equal(pickM3.machine, 'M3 MAX');
  assert.equal(pickM3.request.device, M3_MAX);
  assert.match(pickM3.machine_reason, /20%/);
  assert.match(pickM3.machine_reason, /6/);

  // 2) M3 MAX 可用内存 10%、M4 PRO 40% → 即使 lead 在 M3 MAX 也分流 M4 PRO
  const pickM4 = briefOf(parentFixture(), {
    leadDevice: M3_MAX,
    machineHeadroom: {
      ok: true,
      m3max: { ok: true, freeMemPercent: 10, load1m: 6 },
      m4pro: { ok: true, freeMemPercent: 40 },
    },
  });
  assert.equal(pickM4.ok, true);
  assert.equal(pickM4.wait, undefined);
  assert.equal(pickM4.machine, 'M4 PRO');
  assert.equal(pickM4.request.device, M4_PRO);
  assert.match(pickM4.machine_reason, /10%/);
  assert.match(pickM4.machine_reason, /40%/);

  // 2b) M3 MAX 内存够但 1 分钟负载超 12，M4 PRO 40% → 分流 M4 PRO
  const pickM4ByLoad = briefOf(parentFixture(), {
    leadDevice: M3_MAX,
    machineHeadroom: {
      ok: true,
      m3max: { ok: true, freeMemPercent: 35, load1m: 13 },
      m4pro: { ok: true, freeMemPercent: 40 },
    },
  });
  assert.equal(pickM4ByLoad.request.device, M4_PRO);

  // 3) 两台都不满足 → 输出 wait: true，不给 device/request，reason 写两台实测值
  const waiting = briefOf(parentFixture(), {
    leadDevice: M3_MAX,
    machineHeadroom: {
      ok: true,
      m3max: { ok: true, freeMemPercent: 10, load1m: 14 },
      m4pro: { ok: true, freeMemPercent: 20 },
    },
  });
  assert.equal(waiting.ok, true);
  assert.equal(waiting.wait, true);
  assert.equal(waiting.device, undefined);
  assert.equal(waiting.request, undefined);
  assert.match(waiting.reason, /10%/);
  assert.match(waiting.reason, /14/);
  assert.match(waiting.reason, /20%/);

  // CLI --headroom-fixture 端到端返回 wait: true 且 exit 0
  const { ghPath, repoDir, headroomPath } = writeFixture(parentFixture(), {
    ok: true,
    m3max: { ok: true, freeMemPercent: 11, load1m: 15 },
    m4pro: { ok: true, freeMemPercent: 22 },
  });
  const cliWait = spawnSync(process.execPath, [
    CLI, 'brief', '--item', ref(11), '--root', ref(10), '--lead', 'L', '--lead-digest', leadReceipt('L'),
    '--lead-device', M3_MAX, '--repo-dir', repoDir, '--project', repoDir,
    '--gh-fixture', ghPath, '--headroom-fixture', headroomPath, '--now', NOW,
  ], { encoding: 'utf8' });
  assert.equal(cliWait.status, 0, cliWait.stderr);
  const cliOut = JSON.parse(cliWait.stdout);
  assert.equal(cliOut.wait, true);
  assert.equal(cliOut.device, undefined);
  assert.equal(cliOut.request, undefined);
  assert.match(cliOut.reason, /11%/);
  assert.match(cliOut.reason, /15/);
  assert.match(cliOut.reason, /22%/);
});

test('#148 SC2 配了 executionDevice 时照旧用它，不查机器余量', () => {
  const defaults = JSON.parse(readFileSync(new URL('../config/defaults.json', import.meta.url), 'utf8'));
  let headroomCalls = 0;
  const out = realBrief({
    leadDigest: leadReceipt('L'),
    gh: ghFrom(parentFixture()),
    itemRef: ref(11),
    root: ref(10),
    lead: 'L',
    leadDevice: M3_MAX,
    config: { ...defaults, executionDevice: M4_PRO },
    repoDir: '/r',
    project: '/r',
    repoFiles: [],
    collectHeadroom: () => {
      headroomCalls++;
      throw new Error('配了 executionDevice 时不得调用余量采集');
    },
    now: NOW,
  });
  assert.equal(headroomCalls, 0);
  assert.equal(out.wait, undefined);
  assert.equal(out.machine_check_unknown, undefined);
  assert.equal(out.request.device, M4_PRO);
});

test('#148 SC3 余量采集失败时退回 lead 所在电脑，输出带 machine_check_unknown，不卡住派发', () => {
  // 1) 采集函数返回 ok: false
  const failedSnapshot = realBrief({
    leadDigest: leadReceipt('L'),
    gh: ghFrom(parentFixture()),
    itemRef: ref(11),
    root: ref(10),
    lead: 'L',
    leadDevice: M4_PRO,
    repoDir: '/r',
    project: '/r',
    repoFiles: [],
    collectHeadroom: () => ({ ok: false, error: 'ssh m3max timeout' }),
    now: NOW,
  });
  assert.equal(failedSnapshot.ok, true);
  assert.equal(failedSnapshot.wait, undefined);
  assert.equal(failedSnapshot.request.device, M4_PRO);
  assert.equal(failedSnapshot.machine_check_unknown, true);
  assert.match(failedSnapshot.machine_reason, /machine_check_unknown/);

  // 2) 采集函数直接抛异常
  const thrown = realBrief({
    leadDigest: leadReceipt('L'),
    gh: ghFrom(parentFixture()),
    itemRef: ref(11),
    root: ref(10),
    lead: 'L',
    leadDevice: M3_MAX,
    repoDir: '/r',
    project: '/r',
    repoFiles: [],
    collectHeadroom: () => { throw new Error('memory_pressure ENOENT'); },
    now: NOW,
  });
  assert.equal(thrown.ok, true);
  assert.equal(thrown.wait, undefined);
  assert.equal(thrown.request.device, M3_MAX);
  assert.equal(thrown.machine_check_unknown, true);
  assert.match(thrown.machine_reason, /machine_check_unknown/);

  // 3) 两台分别采集失败
  const bothFailed = briefOf(parentFixture(), {
    leadDevice: M4_PRO,
    machineHeadroom: {
      ok: true,
      m3max: { ok: false, error: 'ssh failed' },
      m4pro: { ok: false, error: 'memory_pressure failed' },
    },
  });
  assert.equal(bothFailed.request.device, M4_PRO);
  assert.equal(bothFailed.machine_check_unknown, true);
  assert.match(bothFailed.machine_reason, /machine_check_unknown/);

  // 4) M3 MAX 紧张且 M4 PRO 采集失败
  const partialFailed = briefOf(parentFixture(), {
    leadDevice: M4_PRO,
    machineHeadroom: {
      ok: true,
      m3max: { ok: true, freeMemPercent: 10, load1m: 6 },
      m4pro: { ok: false, error: 'ssh timeout' },
    },
  });
  assert.equal(partialFailed.request.device, M4_PRO);
  assert.equal(partialFailed.machine_check_unknown, true);
  assert.match(partialFailed.machine_reason, /machine_check_unknown/);
});

test('#148 预审回归(P2-1)：brief CLI --headroom-fixture 拒绝裸标志、空路径、缺文件、非法 JSON 及非对象内容', () => {
  const { dir, ghPath, repoDir } = writeFixture(parentFixture());
  const baseArgs = [
    CLI, 'brief', '--item', ref(11), '--root', ref(10), '--lead', 'L', '--lead-digest', leadReceipt('L'),
    '--lead-device', M3_MAX, '--repo-dir', repoDir, '--project', repoDir,
    '--gh-fixture', ghPath, '--now', NOW,
  ];
  const run = (extra) => spawnSync(process.execPath, [...baseArgs, ...extra], { encoding: 'utf8' });

  // 裸标志与空串
  for (const extra of [['--headroom-fixture'], ['--headroom-fixture', ''], ['--headroom-fixture', '   ']]) {
    const res = run(extra);
    assert.equal(res.status, 2, `${extra.join(' ')}: ${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /--headroom-fixture 要填可读的 JSON 文件路径/);
  }

  // 缺文件与语法错误 JSON
  const missing = run(['--headroom-fixture', join(dir, 'missing.json')]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /读不到或无法解析 --headroom-fixture/);

  const badJsonPath = join(dir, 'bad.json');
  writeFileSync(badJsonPath, '{');
  const badJson = run(['--headroom-fixture', badJsonPath]);
  assert.equal(badJson.status, 2);
  assert.match(badJson.stderr, /读不到或无法解析 --headroom-fixture/);

  // null / 数组 / 原始值 JSON 必须 fail-closed 退出 2，不得静默 exit 0 退回 machine_check_unknown
  for (const [name, raw] of [['null', 'null'], ['array', '[]'], ['string', '"ok"'], ['number', '123'], ['bool', 'true']]) {
    const p = join(dir, `non-obj-${name}.json`);
    writeFileSync(p, raw);
    const res = run(['--headroom-fixture', p]);
    assert.equal(res.status, 2, `${name}: ${res.stdout} ${res.stderr}`);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /内容必须是 JSON 对象/);
  }

  // 路径前后空白自动 trim 后正常读取
  const okPath = join(dir, 'ok-headroom.json');
  writeFileSync(okPath, JSON.stringify({
    ok: true,
    m3max: { ok: true, freeMemPercent: 10, load1m: 6 },
    m4pro: { ok: true, freeMemPercent: 45 },
  }));
  const trimmed = run(['--headroom-fixture', ` ${okPath} `]);
  assert.equal(trimmed.status, 0, trimmed.stderr);
  assert.equal(JSON.parse(trimmed.stdout).request.device, M4_PRO);
});

function runStandaloneMergeRequest({
  repo = 'PraiseZhu/ai-workspace', order = '', changes = {}, labels = [], charterOver = {},
  rootRepo = repo,
  task = null, hasCharter = true, hasVerdict = true, directPrereview = false, checksGreen = true, issueTitle = '独立任务：合并改找 BUILD 决策',
  labelActor = 'praisebuild[bot]', pushedAt = '2026-11-13T11:00:00Z',
} = {}) {
  const rootNum = 10;
  const rootRef = `${rootRepo}#${rootNum}`;
  const taskRef = task ?? rootRef;
  const mergedAt = '2026-11-13T12:00:00Z';
  const comments = [];
  if (hasCharter) {
    comments.push(CHARTER_COMMENT({ merge: { auto_request: true, bases: ['main'] }, ...charterOver }));
  }
  if (hasVerdict) {
    comments.push({
      id: 2,
      user: { login: LOGIN },
      body: `批准执行通过：${rootRef}\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'verdict_pass', ref: rootRef, pr: 7, head: 'a'.repeat(40), at: '2026-11-13T10:00:00Z', id: '0000000000000002' })} -->`,
    });
  }
  if (directPrereview) {
    comments.push({
      id: 3,
      user: { login: LOGIN },
      body: `批准执行预审：${rootRef}\n<!-- approve-exec:event v1 ${JSON.stringify({ type: 'prereview', ref: rootRef, pr: 7, head: 'a'.repeat(40), note: '审查通过；e2e 通过', at: '2026-11-13T10:00:00Z', id: '0000000000000003' })} -->`,
    });
  }
  const fixture = {
    'api user': { login: LOGIN },
    [`api repos/${rootRepo}/issues/${rootNum}`]: { number: rootNum, state: 'open', title: issueTitle, body: childBody({ deps: '无' }) },
    [`api repos/${rootRepo}/issues/${rootNum}/sub_issues?per_page=100`]: [],
    [`api repos/${rootRepo}/issues/${rootNum}/comments?per_page=100&page=1`]: comments,
    [`api repos/${repo}/pulls/7/files?per_page=100&page=1`]: [{ filename: 'guide.md' }],
    [`api repos/${repo}/pulls/7`]: {
      state: 'open', draft: false, base: { ref: 'main' }, head: { sha: 'a'.repeat(40), ref: 'feature' },
      user: { login: 'PraiseZhu' },
      body: `任务 issue：${taskRef}\n${order}`, labels, ...changes,
    },
    [`api repos/${repo}/issues/7/events?per_page=100&page=1`]: [
      { event: 'labeled', label: { name: 'mivo-review:merge-ready' }, actor: { login: labelActor }, created_at: mergedAt },
    ],
    [`api repos/${repo}/activity?ref=refs%2Fheads%2Ffeature&per_page=100`]: [
      { after: 'a'.repeat(40), timestamp: pushedAt },
    ],
    [`pr checks 7 --repo ${repo} --json name,bucket`]: [
      { name: 'ci', bucket: checksGreen ? 'pass' : 'fail' },
    ],
  };
  const { ghPath } = writeFixture(fixture);
  return spawnSync(process.execPath, [CLI, 'merge-request', '--pr', `${repo}#7`, '--root', rootRef, '--lead', 'lead-1', '--gh-fixture', ghPath], { encoding: 'utf8' });
}

test('#156 SC1 merge-request：PraiseZhu 非 Mivo 独立 issue（无子 issue）按 route self 输出 pr-merge 输入', () => {
  const acceptor = `${'b'.repeat(64)}::build-1`;
  for (const charterOver of [{}, { acceptor_session: acceptor }]) {
    const out = runStandaloneMergeRequest({ repo: 'PraiseZhu/ai-workspace', charterOver });
    assert.equal(out.status, 0, out.stderr);
    const parsed = JSON.parse(out.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.route, 'self');
    assert.equal(parsed.pr, 'PraiseZhu/ai-workspace#7');
    assert.equal(parsed.head, 'a'.repeat(40));
    assert.equal(parsed.pr_merge_input.authorization_text, '批准执行运行章程（PraiseZhu/ai-workspace#10）：x');
    assert.deepEqual(parsed.pr_merge_input.prs, [{ repo: 'PraiseZhu/ai-workspace', number: 7,
      scope: { root: 'PraiseZhu/ai-workspace#10', task: 'PraiseZhu/ai-workspace#10', base: 'main', head: parsed.head } }]);
  }
});

test('#175 SC2 direct：当前 head 有 prereview 且 ready 门禁通过才放行，缺失或 CI 红均拒绝', () => {
  const ok = runStandaloneMergeRequest({ charterOver: { mode: 'direct' }, hasVerdict: false, directPrereview: true });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).route, 'self');

  const missing = runStandaloneMergeRequest({ charterOver: { mode: 'direct' }, hasVerdict: false });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /prereview/);

  const redCi = runStandaloneMergeRequest({ charterOver: { mode: 'direct' }, hasVerdict: false, directPrereview: true, checksGreen: false });
  assert.equal(redCi.status, 2);
  assert.match(redCi.stderr, /CI|检查没过/);

  const wrongRepo = runStandaloneMergeRequest({ repo: 'xindong/example', charterOver: { mode: 'direct' }, hasVerdict: false, directPrereview: true });
  assert.equal(wrongRepo.status, 0, wrongRepo.stderr);
  const wrongTask = runStandaloneMergeRequest({ repo: 'PraiseZhu/ai-workspace', rootRepo: 'xindong/example', charterOver: { mode: 'direct' }, hasVerdict: false, directPrereview: true });
  assert.equal(wrongTask.status, 2);
  assert.match(wrongTask.stderr, /direct 任务 issue 仓库与 PR 仓库不一致/);
});

test('#156 SC2 merge-request：独立 issue 与子 issue 的非授权仓仍需用户点名', () => {
  const acceptor = `${'b'.repeat(64)}::build-1`;
  for (const repo of ['xindong/mivo-canvas', 'xindong/xdmaker', 'makecindy/cindy', 'otherorg/app']) {
    for (const [label, out] of [
      ['子 issue', runMergeRequest({ repo, charterOver: { acceptor_session: acceptor } })],
      ['独立 issue', runStandaloneMergeRequest({ repo, charterOver: { acceptor_session: acceptor } })],
    ]) {
      assert.equal(out.status, 2, `${repo} ${label}`);
      assert.match(out.stderr, /等用户说「合并」/, `${repo} ${label}`);
    }
  }
  // Mivo 独立 issue 未满足自动接单条件时交 lead 验收
  for (const [mivoRepo, labelName] of [
    ['xindong/mivo-canvas-plugin', 'review:merge-ready'],
    ['xindong/cindy-mivo-plugin', 'mivo-review:merge-ready'],
  ]) {
    const out = runStandaloneMergeRequest({
      repo: mivoRepo,
      order: '',
      labels: [{ name: labelName }],
      charterOver: { acceptor_session: acceptor },
    });
    assert.equal(out.status, 2, mivoRepo);
    assert.match(out.stderr, /不走自动合并，由 lead.*做合并前验收/, mivoRepo);
  }
});

test('#156 SC3 merge-request：拒绝路径统一保留用户授权门禁', () => {
  const acceptor = `${'b'.repeat(64)}::build-1`;

  // 含 acceptor_session 的各拒绝路径仍不得自动放行。
  const buildRejections = [
    ['auto_request=false (PraiseZhu)', runMergeRequest({ repo: 'PraiseZhu/app', charterOver: { acceptor_session: acceptor, merge: { auto_request: false, bases: ['main'] } } }), /等用户说「合并」/],
    ['auto_request=false (独立 issue)', runStandaloneMergeRequest({ repo: 'PraiseZhu/ai-workspace', charterOver: { acceptor_session: acceptor, merge: { auto_request: false, bases: ['main'] } } }), /等用户说「合并」/],
    ['base 不在 merge.bases', runMergeRequest({ repo: 'PraiseZhu/app', changes: { base: { ref: 'release' } }, charterOver: { acceptor_session: acceptor } }), /等用户说「合并」/],
    ['!route (makecindy/cindy)', runMergeRequest({ repo: 'makecindy/cindy', charterOver: { acceptor_session: acceptor } }), /等用户说「合并」/],
    ['!route 带未合入依赖', runMergeRequest({ repo: 'makecindy/cindy', hard: true, issuePrMerged: false, charterOver: { acceptor_session: acceptor } }), /等用户说「合并」/],
    ['Mivo 老仓缺合并顺序', runMergeRequest({ repo: 'xindong/mivo-canvas-plugin', labels: [{ name: 'review:merge-ready' }], charterOver: { acceptor_session: acceptor } }), /不走自动合并，由 lead.*做合并前验收/],
    ['Mivo 新仓不满足自动接单', runMergeRequest({ repo: 'xindong/cindy-mivo-plugin', labels: [{ name: 'mivo-review:merge-ready' }], charterOver: { acceptor_session: acceptor } }), /不走自动合并，由 lead.*做合并前验收/],
    ['Draft PR', runMergeRequest({ repo: 'PraiseZhu/app', changes: { draft: true }, charterOver: { acceptor_session: acceptor } }), /不是开着的正式 PR/],
    ['任务 issue 不匹配', runStandaloneMergeRequest({ repo: 'PraiseZhu/ai-workspace', task: 'PraiseZhu/ai-workspace#99', charterOver: { acceptor_session: acceptor } }), /正文「任务 issue」/],
    ['Mivo 缺放行标签', runMergeRequest({ repo: 'xindong/mivo-canvas-plugin', labels: [], charterOver: { acceptor_session: acceptor } }), /没有审查放行标签/],
    ['缺通过裁决', runStandaloneMergeRequest({ repo: 'PraiseZhu/ai-workspace', hasVerdict: false, charterOver: { acceptor_session: acceptor } }), /最新的裁决不是通过/],
  ];
  for (const [label, out, expectedRe] of buildRejections) {
    assert.equal(out.status, 2, label);
    assert.match(out.stderr, expectedRe, label);
  }

  // 无 acceptor_session 的对应拒绝路径：仍保留「等用户说「合并」」且不提发给 BUILD
  const userRejections = [
    ['无章程', runStandaloneMergeRequest({ repo: 'PraiseZhu/ai-workspace', hasCharter: false })],
    ['auto_request=false', runMergeRequest({ repo: 'PraiseZhu/app', charterOver: { merge: { auto_request: false, bases: ['main'] } } })],
    ['base 不在 merge.bases', runMergeRequest({ repo: 'PraiseZhu/app', changes: { base: { ref: 'release' } } })],
    ['xindong/example 走 lead 授权', runMergeRequest({ repo: 'xindong/example' })],
    ['!route (makecindy/cindy 独立 issue)', runStandaloneMergeRequest({ repo: 'makecindy/cindy' })],
    ['Mivo 新仓不满足自动接单', runMergeRequest({ repo: 'xindong/cindy-mivo-plugin', labels: [{ name: 'mivo-review:merge-ready' }] })],
  ];
  for (const [label, out] of userRejections) {
    if (label === 'xindong/example 走 lead 授权') {
      assert.equal(out.status, 0, label);
      assert.equal(JSON.parse(out.stdout).route, 'self');
    } else {
      assert.equal(out.status, 2, label);
      assert.match(out.stderr, /等用户说「合并」/, label);
      assert.doesNotMatch(out.stderr, /发给 BUILD/, label);
    }
  }
});

test('#156 预审回归(P2-2)：merge-request 拒绝未挂子 issue 的空 [总] 单被 PR 冒认为独立任务', () => {
  const acceptor = `${'b'.repeat(64)}::build-1`;
  for (const repo of ['PraiseZhu/ai-workspace', 'makecindy/cindy']) {
    const out = runStandaloneMergeRequest({
      repo,
      issueTitle: '[总] 尚未挂子 issue 的总单',
      charterOver: { acceptor_session: acceptor },
    });
    assert.equal(out.status, 2, repo);
    assert.match(out.stderr, /不是 .*#10 的子 issue/, repo);
    assert.doesNotMatch(out.stderr, /发给 BUILD/, repo);
    assert.doesNotMatch(out.stderr, /等用户说「合并」/, repo);
  }
});

function uiChildBody({ tierLine = '交互', mockupSection = '' } = {}) {
  return [
    childBody(),
    '## 界面与交互预期',
    '',
    tierLine,
    '',
    ...(mockupSection ? ['## 界面稿', '', mockupSection, ''] : []),
  ].join('\n');
}

function uiSingleFixture({ author = 'PraiseZhu', body, comments = [], openPrs = [] } = {}) {
  const item = {
    number: 20,
    title: '面板改版',
    body,
    state: 'open',
    state_reason: null,
    user: { login: author },
    html_url: `https://github.com/${REPO}/issues/20`,
    repository_url: `https://api.github.com/repos/${REPO}`,
  };
  return {
    [`api repos/${REPO}/issues/20`]: item,
    [`api repos/${REPO}/issues/20/sub_issues?per_page=100`]: [],
    'api user': { login: 'PraiseZhu' },
    [commentsKey(20)]: comments,
    [openPullsKey()]: openPrs,
  };
}

test('#229 SC1/SC2：lib/issue.mjs 解析档位、界面稿当前版本与确认评论，batch.mjs status 判 needs_ui_confirm / dispatchable', () => {
  // 档位解析
  assert.equal(parseUiTier('交互\n\n三问：1. 是'), 'interaction');
  assert.equal(parseUiTier('样式档：只改配色'), 'style');
  assert.equal(parseUiTier('不涉及：只改脚本'), 'none');
  assert.equal(parseUiTier(''), null);

  // 界面稿段解析
  const mockupText = [
    '当前版本：v2 · https://demo.example.invalid/#/acme/app/issue-20/v2',
    '请确认：',
    '- 顶部操作栏按钮顺序',
    '- 空状态提示文案',
    '历史版本：v1 https://demo.example.invalid/#/acme/app/issue-20/v1（初稿）',
  ].join('\n');
  assert.deepEqual(parseUiMockup(mockupText), {
    version: 2,
    url: 'https://demo.example.invalid/#/acme/app/issue-20/v2',
    points: ['顶部操作栏按钮顺序', '空状态提示文案'],
  });
  assert.equal(parseUiMockup('不涉及'), null);
  assert.equal(parseUiMockup('当前版本：v<N> · https://example.com'), null);

  // SC1：作者 PraiseZhu、档位交互、没有「界面稿」段、没有 PR → needs_ui_confirm + 缺界面稿
  const missingRes = batchStatus({
    gh: ghFrom(uiSingleFixture({ body: uiChildBody({ tierLine: '交互', mockupSection: '' }) })),
    issueRef: ref(20),
  });
  assert.equal(stateOf(missingRes, 20).state, 'needs_ui_confirm');
  assert.equal(stateOf(missingRes, 20).reason, '缺界面稿');
  assert.deepEqual(missingRes.needs_ui_confirm, [ref(20)]);
  assert.equal(missingRes.summary.needs_ui_confirm, 1);
  assert.deepEqual(missingRes.dispatchable, []);

  // SC2：当前 v2、无确认 → 等确认 v2
  const v2Body = uiChildBody({ tierLine: '样式', mockupSection: mockupText });
  const noConfirm = batchStatus({
    gh: ghFrom(uiSingleFixture({ body: v2Body, comments: [] })),
    issueRef: ref(20),
  });
  assert.equal(stateOf(noConfirm, 20).state, 'needs_ui_confirm');
  assert.equal(stateOf(noConfirm, 20).reason, '等确认 v2');

  // SC2：只有「确认 v1」→ 仍是「等确认 v2」
  const oldConfirm = batchStatus({
    gh: ghFrom(uiSingleFixture({
      body: v2Body,
      comments: [{ id: 1, user: { login: 'PraiseZhu' }, body: '确认 v1', html_url: `https://github.com/${REPO}/issues/20#issuecomment-1` }],
    })),
    issueRef: ref(20),
  });
  assert.equal(stateOf(oldConfirm, 20).state, 'needs_ui_confirm');
  assert.equal(stateOf(oldConfirm, 20).reason, '等确认 v2');

  // SC2：首行「确认 v2 吧」或作者是别人（含 bot）→ 不算
  for (const badComment of [
    { id: 2, user: { login: 'PraiseZhu' }, body: '确认 v2 吧' },
    { id: 3, user: { login: 'PraiseZhu' }, body: '确认v2' },
    { id: 4, user: { login: 'teammate' }, body: '确认 v2' },
    { id: 5, user: { login: 'praisebuild[bot]' }, body: '确认 v2' },
  ]) {
    assert.equal(findUiConfirmComment([badComment], 2), null);
    const badRes = batchStatus({
      gh: ghFrom(uiSingleFixture({ body: v2Body, comments: [badComment] })),
      issueRef: ref(20),
    });
    assert.equal(stateOf(badRes, 20).state, 'needs_ui_confirm');
    assert.equal(stateOf(badRes, 20).reason, '等确认 v2');
  }

  // SC2：PraiseZhu 评论首行恰好「确认 v2」（含 BUILD 代贴第二行）→ dispatchable
  const confirmedComment = {
    id: 6,
    user: { login: 'PraiseZhu' },
    body: '确认 v2\n由 BUILD 代贴：用户 2026-12-15 10:00 在 Cindy 说「就按 v2 做」',
    html_url: `https://github.com/${REPO}/issues/20#issuecomment-6`,
  };
  assert.equal(findUiConfirmComment([confirmedComment], 2)?.url, confirmedComment.html_url);
  assert.equal(evaluateUiConfirm({ issue: { user: { login: 'PraiseZhu' }, body: v2Body }, comments: [confirmedComment] }), null);
  const okRes = batchStatus({
    gh: ghFrom(uiSingleFixture({ body: v2Body, comments: [confirmedComment] })),
    issueRef: ref(20),
  });
  assert.equal(stateOf(okRes, 20).state, 'dispatchable');
  assert.deepEqual(okRes.dispatchable, [ref(20)]);
  assert.deepEqual(okRes.needs_ui_confirm, []);
});

test('#229 SC3：不涉及档、作者不是 PraiseZhu、已有 PR、已有派发记录，四种夹具判定和改前一致', () => {
  const noMockupInteractive = uiChildBody({ tierLine: '交互', mockupSection: '' });
  const noneTierBody = uiChildBody({ tierLine: '不涉及：只改后台脚本', mockupSection: '' });

  // 1) 档位「不涉及」→ dispatchable
  const resNone = batchStatus({
    gh: ghFrom(uiSingleFixture({ author: 'PraiseZhu', body: noneTierBody })),
    issueRef: ref(20),
  });
  assert.equal(stateOf(resNone, 20).state, 'dispatchable');

  // 2) 作者不是 PraiseZhu → dispatchable
  const resOtherAuthor = batchStatus({
    gh: ghFrom(uiSingleFixture({ author: 'collaborator', body: noMockupInteractive })),
    issueRef: ref(20),
  });
  assert.equal(stateOf(resOtherAuthor, 20).state, 'dispatchable');

  // 3) 已有开着的 PR → needs_owner（与改前一致）
  const resWithPr = batchStatus({
    gh: ghFrom(uiSingleFixture({
      author: 'PraiseZhu',
      body: noMockupInteractive,
      openPrs: [{ number: 77, draft: true, body: `任务 issue：${ref(20)}` }],
    })),
    issueRef: ref(20),
  });
  assert.equal(stateOf(resWithPr, 20).state, 'needs_owner');

  // 4) 已有派发记录 → in_progress（与改前一致）
  const resDispatched = batchStatus({
    gh: ghFrom(uiSingleFixture({
      author: 'PraiseZhu',
      body: noMockupInteractive,
      comments: [{ id: 10, user: { login: 'PraiseZhu' }, body: `批准执行派发：2026-12-15 ${ref(20)} → 会话 sess-ui（面板改版丨1215）` }],
    })),
    issueRef: ref(20),
  });
  assert.equal(stateOf(resDispatched, 20).state, 'in_progress');
});

test('#261 SC1：mergeDependencyBlockers 把「先合」依赖也列为阻塞，合入后解除；硬依赖判断与 merge-request 拒绝一致', () => {
  const taskBody = childBody({ deps: '等 #11 合进 main 再开工；#12 先合' });
  const mergedAt = '2026-12-16T12:00:00Z';
  const makeGh = ({ aMerged, bMerged }) => (args) => {
    const key = args.join(' ');
    if (key === `api repos/${REPO}/issues/11/timeline?per_page=100&page=1`) {
      return aMerged
        ? [{ event: 'cross-referenced', source: { issue: { repository_url: `https://api.github.com/repos/${REPO}`, body: `任务 issue：${ref(11)}`, pull_request: { merged_at: mergedAt } } } }]
        : [];
    }
    if (key === `api repos/${REPO}/issues/12/timeline?per_page=100&page=1`) {
      return bMerged
        ? [{ event: 'cross-referenced', source: { issue: { repository_url: `https://api.github.com/repos/${REPO}`, body: `任务 issue：${ref(12)}`, pull_request: { merged_at: mergedAt } } } }]
        : [];
    }
    throw new Error(`unexpected gh call: ${key}`);
  };

  // 1) #11 已合、#12 未合：返回值含 issue acme/app#12，不含 #11
  assert.deepEqual(
    mergeDependencyBlockers({ gh: makeGh({ aMerged: true, bMerged: false }), repo: REPO, number: 7, body: '', taskRef: ref(13), taskBody }),
    [`issue ${ref(12)}`],
  );
  // 2) #11 未合、#12 未合：两者都阻塞
  assert.deepEqual(
    mergeDependencyBlockers({ gh: makeGh({ aMerged: false, bMerged: false }), repo: REPO, number: 7, body: '', taskRef: ref(13), taskBody }),
    [`issue ${ref(11)}`, `issue ${ref(12)}`],
  );
  // 3) #11 已合、#12 已合：均解除
  assert.deepEqual(
    mergeDependencyBlockers({ gh: makeGh({ aMerged: true, bMerged: true }), repo: REPO, number: 7, body: '', taskRef: ref(13), taskBody }),
    [],
  );
  // 4) #11 未合、#12 已合：#11 硬依赖判断不变
  assert.deepEqual(
    mergeDependencyBlockers({ gh: makeGh({ aMerged: false, bMerged: true }), repo: REPO, number: 7, body: '', taskRef: ref(13), taskBody }),
    [`issue ${ref(11)}`],
  );
  // 5) includeAfter: false（供未开工派发核对）：只核对硬依赖 #11，不被 #12 先合阻塞
  assert.deepEqual(
    mergeDependencyBlockers({ gh: makeGh({ aMerged: true, bMerged: false }), repo: REPO, number: 7, body: '', taskRef: ref(13), taskBody, includeAfter: false }),
    [],
  );

  // 6) merge-request CLI：任务 issue 写「#11 先合」时，未合入被拒，合入后放行
  const runAfterMergeRequest = (afterMerged) => {
    const repo = 'PraiseZhu/app';
    const fixture = parentFixture({ cBody: childBody({ deps: '#11 先合' }) });
    fixture[commentsKey(10)] = [CHARTER_COMMENT({ merge: { auto_request: true, bases: ['main'] } })];
    fixture[commentsKey(13)] = [passEvent(13)];
    fixture[`api repos/${REPO}/pulls/7`] = {
      state: 'open', draft: false, base: { ref: 'main' }, head: { sha: 'a'.repeat(40), ref: 'feature' },
      user: { login: 'PraiseZhu' }, body: `任务 issue：${ref(13)}\n`, labels: [],
    };
    fixture[`api repos/${REPO}/issues/11/timeline?per_page=100&page=1`] = afterMerged
      ? [{ event: 'cross-referenced', source: { issue: { repository_url: `https://api.github.com/repos/${REPO}`, body: `任务 issue：${ref(11)}`, pull_request: { merged_at: mergedAt } } } }]
      : [];
    const { ghPath } = writeFixture(JSON.parse(JSON.stringify(fixture).replaceAll(REPO, repo)));
    return spawnSync(process.execPath, [CLI, 'merge-request', '--pr', `${repo}#7`, '--root', `${repo}#10`, '--lead', 'lead-1', '--gh-fixture', ghPath], { encoding: 'utf8' });
  };

  const blocked = runAfterMergeRequest(false);
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /等依赖合入.+issue PraiseZhu\/app#11/);

  const unblocked = runAfterMergeRequest(true);
  assert.equal(unblocked.status, 0, unblocked.stderr);
  assert.equal(JSON.parse(unblocked.stdout).route, 'self');
});

test('#295 SC2：batch.mjs status / activeDispatch / unarchivedSessions / archived 同时兼容公开仓新写法与旧写法', () => {
  const dir = mkdtempSync(join(tmpdir(), 'batch-295-'));
  const storePath = join(dir, 'session-refs.json');
  const pubRepo = 'PraiseZhu/ai-workspace';
  const pubRef = (n) => `${pubRepo}#${n}`;
  const pubComments = (n) => `api repos/${pubRepo}/issues/${n}/comments?per_page=100&page=1`;
  const uuid1 = '11111111-2222-4333-8444-555555555555';
  const uuid2 = '66666666-7777-4888-9999-aaaaaaaaaaaa';
  const prevStore = process.env.APPROVE_EXEC_SESSION_REF_STORE;
  const prevDb = process.env.APPROVE_EXEC_CINDY_DB;
  process.env.APPROVE_EXEC_SESSION_REF_STORE = storePath;
  process.env.APPROVE_EXEC_CINDY_DB = '';
  try {
    const pubFixture = JSON.parse(JSON.stringify(parentFixture()).replaceAll(REPO, pubRepo));
    const gh = ghFrom(pubFixture);

    // 新写法：公开仓 claim -> release -> claim -> 关闭子 issue -> archived
    claim({ gh, itemRef: pubRef(11), session: uuid1, title: '首次派发丨1217', now: '2026-12-17T01:00:00Z' });
    assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(pubFixture[pubComments(11)][0].body), false);
    assert.equal(activeDispatch(pubFixture[pubComments(11)], pubRef(11), LOGIN).session, uuid1);
    const inProg = batchStatus({ gh, issueRef: pubRef(10) }).items.find((i) => i.ref === pubRef(11));
    assert.equal(inProg.state, 'in_progress');
    assert.equal(inProg.session, uuid1);

    release({ gh, itemRef: pubRef(11), reason: '会话失联', now: '2026-12-17T01:10:00Z' });
    assert.equal(activeDispatch(pubFixture[pubComments(11)], pubRef(11), LOGIN), null);
    claim({ gh, itemRef: pubRef(11), session: uuid2, title: '二次派发丨1217', now: '2026-12-17T01:20:00Z' });
    assert.equal(activeDispatch(pubFixture[pubComments(11)], pubRef(11), LOGIN).session, uuid2);

    pubFixture[`api repos/${pubRepo}/issues/11`].state = 'closed';
    pubFixture[`api repos/${pubRepo}/issues/10/sub_issues?per_page=100`][0].state = 'closed';
    assert.deepEqual(unarchivedSessions(pubFixture[pubComments(11)], pubRef(11), LOGIN), [uuid1, uuid2]);
    assert.deepEqual(
      batchStatus({ gh, issueRef: pubRef(10) }).items.find((i) => i.ref === pubRef(11)).sessions_to_archive,
      [uuid1, uuid2],
    );

    archived({ gh, itemRef: pubRef(11), session: uuid1, now: '2026-12-17T01:30:00Z' });
    assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(pubFixture[pubComments(11)].at(-1).body), false);
    assert.deepEqual(unarchivedSessions(pubFixture[pubComments(11)], pubRef(11), LOGIN), [uuid2]);

    // 旧写法夹具：在同一公开仓仍能读出旧派发与旧归档
    const legacyComments = [
      { id: 1, user: { login: LOGIN }, body: `批准执行派发：2026-12-10 ${pubRef(12)} → 会话 ${uuid1}（旧派发丨1210）` },
    ];
    assert.equal(activeDispatch(legacyComments, pubRef(12), LOGIN).session, uuid1);
    assert.deepEqual(unarchivedSessions(legacyComments, pubRef(12), LOGIN), [uuid1]);
  } finally {
    if (prevStore === undefined) delete process.env.APPROVE_EXEC_SESSION_REF_STORE;
    else process.env.APPROVE_EXEC_SESSION_REF_STORE = prevStore;
    if (prevDb === undefined) delete process.env.APPROVE_EXEC_CINDY_DB;
    else process.env.APPROVE_EXEC_CINDY_DB = prevDb;
    rmSync(dir, { recursive: true, force: true });
  }
});

// PraiseZhu/ai-workspace#310：真实环境声明与真实环境验收项校验（SC1–SC5）
function realEnvStandalone({ realEnv = null, scs, createdAt = '2026-12-18T00:00:00+08:00' } = {}) {
  const baseBody = childBody({
    scs: scs ?? [
      '- [ ] SC1 纯逻辑单测通过。验证：unit（测试点：`runCheck`）',
      '- [ ] SC2 目标仓测试与 CI 全绿。验证：static',
    ],
  });
  const body = realEnv === null
    ? baseBody
    : baseBody.replace('## 验收标准', `## 真实环境\n\n${realEnv}\n\n## 验收标准`);
  const fixture = standaloneFixture(body);
  fixture[openPullsKey()] = [];
  if (createdAt !== undefined) {
    fixture[`api repos/${REPO}/issues/20`].created_at = createdAt;
  }
  return fixture;
}

test('#310 SC1：截止时间及之后创建且缺少「真实环境」段的 issue 返回 invalid，reason 含「真实环境」', () => {
  assert.equal(REAL_ENV_CUTOFF, '2026-12-18T00:00:00+08:00');
  for (const createdAt of ['2026-12-18T00:00:00+08:00', '2026-12-17T16:00:00Z', '2026-12-19T03:00:00Z', 'bad-timestamp']) {
    const res = batchStatus({ gh: ghFrom(realEnvStandalone({ realEnv: null, createdAt })), issueRef: ref(20) });
    assert.equal(res.items[0].state, 'invalid', `createdAt=${createdAt} 应为 invalid`);
    assert.match(res.items[0].reason, /真实环境/);
  }
});

test('#310 SC2：「真实环境」以涉及开头但缺真实环境 SC 返回 invalid；补任一真实环境层 SC 后放行', () => {
  const missing = batchStatus({
    gh: ghFrom(realEnvStandalone({ realEnv: '涉及：外部服务（调用模型结构化输出接口）' })),
    issueRef: ref(20),
  });
  assert.equal(missing.items[0].state, 'invalid');
  assert.match(missing.items[0].reason, /真实环境/);
  assert.match(missing.items[0].reason, /缺真实环境验收项/);

  // 截止时间前按新模板写的 issue（显式含「真实环境」段）同样拦下缺 SC
  const preCutoffNewTemplate = batchStatus({
    gh: ghFrom(realEnvStandalone({
      realEnv: '涉及：线上状态（看板派单脚本）',
      createdAt: '2026-12-17T05:00:00Z',
    })),
    issueRef: ref(20),
  });
  assert.equal(preCutoffNewTemplate.items[0].state, 'invalid');
  assert.match(preCutoffNewTemplate.items[0].reason, /真实环境/);

  for (const layer of ['github-live', 'cindy-mac', 'cindy-windows', 'cindy-linux', 'paid']) {
    const withRealEnvSc = batchStatus({
      gh: ghFrom(realEnvStandalone({
        realEnv: '涉及：外部服务（调用模型接口）',
        scs: [
          '- [ ] SC1 单测通过。验证：unit（测试点：`runCheck`）',
          `- [ ] SC2 真实环境验证。验证：${layer}（测试点：线上接口）`,
          '- [ ] SC3 目标仓测试与 CI 全绿。验证：static',
        ],
      })),
      issueRef: ref(20),
    });
    assert.equal(withRealEnvSc.items[0].state, 'dispatchable', `补 ${layer} 后应放行`);
  }
});

test('#310 SC3：「涉及」含 Windows 但无 cindy-windows SC 返回 invalid；补 cindy-windows 后放行', () => {
  const noWinSc = batchStatus({
    gh: ghFrom(realEnvStandalone({
      realEnv: '涉及：Windows（令牌缓存目录属主判断）',
      scs: [
        '- [ ] SC1 单测通过。验证：unit（测试点：`checkDir`）',
        '- [ ] SC2 线上检查。验证：github-live（测试点：GitHub API）',
        '- [ ] SC3 Mac 真机检查。验证：cindy-mac，证据：自动（m3max）',
        '- [ ] SC4 目标仓测试与 CI 全绿。验证：static',
      ],
    })),
    issueRef: ref(20),
  });
  assert.equal(noWinSc.items[0].state, 'invalid');
  assert.match(noWinSc.items[0].reason, /真实环境/);
  assert.match(noWinSc.items[0].reason, /cindy-windows/);

  const lowercaseWin = batchStatus({
    gh: ghFrom(realEnvStandalone({
      realEnv: '涉及：外部服务 / windows（跨平台路径）',
      scs: [
        '- [ ] SC1 线上检查。验证：github-live（测试点：GitHub API）',
      ],
    })),
    issueRef: ref(20),
  });
  assert.equal(lowercaseWin.items[0].state, 'invalid');
  assert.match(lowercaseWin.items[0].reason, /cindy-windows/);

  const withWinSc = batchStatus({
    gh: ghFrom(realEnvStandalone({
      realEnv: '涉及：Windows（令牌缓存目录属主判断）',
      scs: [
        '- [ ] SC1 单测通过。验证：unit（测试点：`checkDir`）',
        '- [ ] SC2 Windows 实机跑通。验证：cindy-windows，证据：自动（praise-playstation 送测脚本）',
        '- [ ] SC3 目标仓测试与 CI 全绿。验证：static',
      ],
    })),
    issueRef: ref(20),
  });
  assert.equal(withWinSc.items[0].state, 'dispatchable');
});

test('#310 SC4：「不涉及：<原因>」无真实环境 SC 放行；首行格式不对返回 invalid', () => {
  const notInvolved = batchStatus({
    gh: ghFrom(realEnvStandalone({ realEnv: '不涉及：只改纯函数与本地单测' })),
    issueRef: ref(20),
  });
  assert.equal(notInvolved.items[0].state, 'dispatchable');

  const asciiColon = batchStatus({
    gh: ghFrom(realEnvStandalone({ realEnv: '不涉及: 纯文档调整' })),
    issueRef: ref(20),
  });
  assert.equal(asciiColon.items[0].state, 'dispatchable');

  for (const bad of [
    '外部服务（忘了写涉及开头）',
    '无',
    '可能涉及线上状态',
    '不涉及',
    '不涉及：',
    '涉及',
    '涉及：',
    '涉及方面：外部服务',
    '<二选一：涉及：<外部服务 / Windows / 线上状态，可多选>（<一句话说明>） / 不涉及：<原因>>',
    '',
  ]) {
    const res = batchStatus({ gh: ghFrom(realEnvStandalone({ realEnv: bad })), issueRef: ref(20) });
    assert.equal(res.items[0].state, 'invalid', `bad="${bad}" 应返回 invalid`);
    assert.match(res.items[0].reason, /真实环境/);
  }
  assert.throws(() => parseRealEnv('未知格式', ref(20)), /真实环境/);
  assert.equal(assertRealEnv({ sections: [], manual: [], createdAt: '2026-12-17T23:59:59+08:00', ref: ref(20) }), null);
});

test('#310 SC5：截止时间前创建、没有「真实环境」段的旧 issue 判定结果不变，过截止时间才拦', () => {
  assert.equal(isRealEnvRequired(undefined), false);
  assert.equal(isRealEnvRequired('2026-12-17T23:59:59+08:00'), false);
  assert.equal(isRealEnvRequired('2026-12-17T15:59:59Z'), false);
  assert.equal(isRealEnvRequired('2026-12-18T00:00:00+08:00'), true);
  assert.equal(isRealEnvRequired('2026-12-17T16:00:00Z'), true);

  for (const createdAt of [undefined, '2026-12-17T23:59:59+08:00', '2026-12-17T15:59:59Z']) {
    const f = parentFixture();
    if (createdAt !== undefined) {
      for (const n of [11, 12, 13, 14]) f[`api repos/${REPO}/issues/${n}`].created_at = createdAt;
      f[`api repos/${REPO}/issues/10/sub_issues?per_page=100`] =
        f[`api repos/${REPO}/issues/10/sub_issues?per_page=100`].map((item) => ({ ...item, created_at: createdAt }));
    }
    const res = batchStatus({ gh: ghFrom(f), issueRef: ref(10) });
    assert.deepEqual(res.dispatchable, [ref(11), ref(12), ref(14)]);
    assert.equal(stateOf(res, 13).state, 'waiting');
    assert.equal(res.summary.invalid, 0);
  }

  // 反证对照：同一批旧夹具仅把 created_at 改到截止时间，全部变成 invalid
  const postCutoff = parentFixture();
  for (const n of [11, 12, 13, 14]) postCutoff[`api repos/${REPO}/issues/${n}`].created_at = '2026-12-18T00:00:00+08:00';
  postCutoff[`api repos/${REPO}/issues/10/sub_issues?per_page=100`] =
    postCutoff[`api repos/${REPO}/issues/10/sub_issues?per_page=100`].map((item) => ({ ...item, created_at: '2026-12-18T00:00:00+08:00' }));
  const postRes = batchStatus({ gh: ghFrom(postCutoff), issueRef: ref(10) });
  assert.equal(postRes.summary.invalid, 4);
  for (const item of postRes.items) assert.match(item.reason, /真实环境/);
});

test('#327 SC1/SC4：claim 接受带设备前缀的地址；公开仓与私有仓评论只写设备别名、本机映射存完整地址，老格式保持不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'batch-327-'));
  const storePath = join(dir, 'session-refs.json');
  const localValuesPath = join(dir, 'local-values.json');
  const devM3 = 'a'.repeat(64);
  const devM4 = 'b'.repeat(64);
  const uuid1 = '11111111-2222-4333-8444-555555555555';
  const uuid2 = '66666666-7777-4888-9999-aaaaaaaaaaaa';
  const fullAddr1 = `${devM3}::${uuid1}`;
  const fullAddr2 = `${devM4}::${uuid2}`;
  writeFileSync(localValuesPath, JSON.stringify({ device_ids: { ...bindings, m3max: devM3, 'm4-pro': devM4 } }));

  const prevStore = process.env.APPROVE_EXEC_SESSION_REF_STORE;
  const prevDb = process.env.APPROVE_EXEC_CINDY_DB;
  const prevLocalValues = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.APPROVE_EXEC_SESSION_REF_STORE = storePath;
  process.env.APPROVE_EXEC_CINDY_DB = '';
  process.env.AI_WORKSPACE_LOCAL_VALUES = localValuesPath;
  const hex64 = /[0-9a-f]{64}/i;
  const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  try {
    // 1) 公开仓：带设备前缀的 claim
    const pubRepo = 'PraiseZhu/ai-workspace';
    const pubRef = (n) => `${pubRepo}#${n}`;
    const pubComments = (n) => `api repos/${pubRepo}/issues/${n}/comments?per_page=100&page=1`;
    const pubFixture = JSON.parse(JSON.stringify(parentFixture()).replaceAll(REPO, pubRepo));
    const pubGh = ghFrom(pubFixture);

    claim({ gh: pubGh, itemRef: pubRef(11), session: fullAddr1, title: '跨机派发丨1217', now: '2026-12-17T01:00:00Z' });
    const pubDispatchBody = pubFixture[pubComments(11)][0].body;
    assert.equal(hex64.test(pubDispatchBody), false, '公开仓评论不得含 64 位设备号');
    assert.equal(uuidRe.test(pubDispatchBody), false, '公开仓评论不得含 UUID');
    assert.ok(pubDispatchBody.includes('local:m3max@'), '公开仓评论应含设备别名');
    assert.ok(pubDispatchBody.includes('"session":"local:m3max@local:1"'), '事件标记应含 local:m3max@local:1');

    const store = JSON.parse(readFileSync(storePath, 'utf8'));
    assert.equal(store.children[pubRef(11).toLowerCase()]['local:1'], fullAddr1, '本机映射应存完整地址');
    assert.equal(activeDispatch(pubFixture[pubComments(11)], pubRef(11), LOGIN).session, fullAddr1);

    // 公开仓 release + 重派到另一台 + 归档（支持裸 UUID 与完整地址）
    release({ gh: pubGh, itemRef: pubRef(11), reason: '重派测试', now: '2026-12-17T01:10:00Z' });
    claim({ gh: pubGh, itemRef: pubRef(11), session: fullAddr2, title: '二次跨机丨1217', now: '2026-12-17T01:20:00Z' });
    assert.ok(pubFixture[pubComments(11)].at(-1).body.includes('local:m4-pro@'));
    archived({ gh: pubGh, itemRef: pubRef(11), session: uuid1, now: '2026-12-17T01:30:00Z' });
    archived({ gh: pubGh, itemRef: pubRef(11), session: fullAddr2, now: '2026-12-17T01:35:00Z' });
    for (const c of pubFixture[pubComments(11)]) {
      assert.equal(hex64.test(c.body), false);
      assert.equal(uuidRe.test(c.body), false);
    }
    assert.deepEqual(unarchivedSessions(pubFixture[pubComments(11)], pubRef(11), LOGIN), []);

    // 2) 私有仓：带设备前缀的 claim 同样写设备别名且保留会话号
    const privFixture = parentFixture();
    const privGh = ghFrom(privFixture);
    const privFull = `${devM3}::sess-priv-1`;
    claim({ gh: privGh, itemRef: ref(11), session: privFull, title: '私有跨机丨1217', now: '2026-12-17T01:00:00Z' });
    const privBody = privFixture[commentsKey(11)][0].body;
    assert.equal(hex64.test(privBody), false, '私有仓评论同样不写 64 位设备号');
    assert.ok(privBody.includes('local:m3max@sess-priv-1'), '私有仓评论应含 local:m3max@sess-priv-1');
    const storeAfterPriv = JSON.parse(readFileSync(storePath, 'utf8'));
    assert.equal(storeAfterPriv.children[ref(11).toLowerCase()]['local:m3max@sess-priv-1'], privFull);
    assert.equal(activeDispatch(privFixture[commentsKey(11)], ref(11), LOGIN).session, privFull);
    archived({ gh: privGh, itemRef: ref(11), session: 'sess-priv-1', now: '2026-12-17T01:10:00Z' });
    assert.deepEqual(unarchivedSessions(privFixture[commentsKey(11)], ref(11), LOGIN), []);

    // 3) 老格式（只有会话号、无设备前缀）：行为与现状完全一致
    claim({ gh: privGh, itemRef: ref(12), session: 'sess-bare-12', title: '老格式丨1217', now: '2026-12-17T01:00:00Z' });
    assert.match(privFixture[commentsKey(12)][0].body, /^批准执行派发：2026-12-17 acme\/app#12 → 会话 sess-bare-12（老格式丨1217）/);
    assert.equal(activeDispatch(privFixture[commentsKey(12)], ref(12), LOGIN).session, 'sess-bare-12');
  } finally {
    if (prevStore === undefined) delete process.env.APPROVE_EXEC_SESSION_REF_STORE;
    else process.env.APPROVE_EXEC_SESSION_REF_STORE = prevStore;
    if (prevDb === undefined) delete process.env.APPROVE_EXEC_CINDY_DB;
    else process.env.APPROVE_EXEC_CINDY_DB = prevDb;
    if (prevLocalValues === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLocalValues;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('首行父单声明在未挂 GitHub 子单时仍能被派单识别', async () => {
  const { parseHeader, splitSections } = await import('../scripts/lib/issue.mjs');
  for (const [line, expected] of [
    ['<!--注释-->\n> 子 issue · 总 issue：#10', ref(10)],
    ['> 任务总 issue https://github.com/demo/root/issues/5', 'demo/root#5'],
    ['> 独立 issue · 总 issue acme/app#10', null],
    ['关联项\n备注 总 issue acme/app#10', null],
  ]) assert.equal(parseHeader(splitSections(line), REPO).parent, expected);
});

test('已合入声明必须实时核验，关闭未合、查不到或请求失败都不能派单', async () => {
  const { childStatus, mergeDependencyBlockers } = await import('../scripts/batch.mjs');
  for (const deps of ['PR #3 已合入', '#3（已合并）', '#3（已合入 main）', 'PR #3（已合并到 main）', '#3（已合入，无需等待）', '（acme/app#3 已进 main）']) {
    const issue = { state: 'open', number: 12, body: childBody({ deps }) };
    for (const merged of [true, false, null, 'error']) {
      const gh = ([, path]) => {
        if (path.includes('comments')) return [];
        if (merged === 'error') throw new Error('离线');
        if (path.endsWith('/issues/3')) return { state: 'closed', pull_request: {} };
        if (path.endsWith('/pulls/3')) return merged === null ? null : { merged_at: merged ? '2026-12-01T00:00:00Z' : null };
        throw new Error(path);
      };
      const result = childStatus({ gh, issue, ref: ref(12), login: LOGIN, openPrsFor: () => ({}) });
      assert.equal(result.state, merged === true ? 'dispatchable' : 'waiting', result.reason);
      const blockers = mergeDependencyBlockers({ gh, repo: REPO, number: 30, body: '', taskRef: ref(12), taskBody: issue.body });
      assert.equal(blockers.length, merged === true ? 0 : 1);
    }
  }
});

test('已完成依赖若指向普通 issue，须查到对应任务的已合 PR', async () => {
  const { confirmedMerged } = await import('../scripts/batch.mjs');
  for (const [task, expected] of [[3, true], [4, false]]) {
    const gh = ([, path]) => path.endsWith('/issues/3') ? { state: 'closed' } : [{
      event: 'cross-referenced', source: { issue: { repository_url: 'https://api.github.com/repos/demo/lib',
        body: '任务 issue：demo/lib#' + task, pull_request: { merged_at: '2026-12-20T00:00:00Z' } } },
    }];
    assert.equal(confirmedMerged(gh, 'demo/lib#3'), expected);
  }
});

test('完成声明不影响顿号后的普通等待依赖和旧总单的背景引用', async () => {
  const { parseDeps } = await import('../scripts/lib/issue.mjs');
  const deps = parseDeps('#3 已合入、等 #4 合入后再开工；背景参考 #99', REPO, ref(12), { legacyRoot: true });
  assert.deepEqual(deps.hard, [ref(3), ref(4)]);
  assert.deepEqual([...deps.completed], [ref(3)]);
});

test('本人子单只注入范围命中结果，含标题不超过 2048 字节', t => {
  const dir = mkdtempSync(join(tmpdir(), 'brief-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'rules'));
  writeFileSync(join(dir, 'acme__app.json'), JSON.stringify({
    schema: 'approve-exec/repo-card@1', repo: REPO, hot_files: [], guards: [], always_allowed: [],
    verify: [], review_rules: [], pitfalls: [], product_rules: { dir: 'rules', check: 'rules/check.mjs' },
  }));
  writeFileSync(join(dir, 'rules/check.mjs'), "if(process.argv.includes('--for-files')) console.log('AB-1'+'准'.repeat(2000))");
  const fixture = parentFixture();
  const message = login => {
    fixture['api repos/' + REPO + '/issues/11'].user = { login };
    return briefOf(fixture, { cardsDir: dir, repoDir: dir }).request.message;
  };
  const other = message('other');
  assert.doesNotMatch(other, /AB-1/);
  const mine = message('PraiseZhu');
  assert.match(mine, /AB-1准/);
  assert.ok(Buffer.byteLength(mine) - Buffer.byteLength(other) <= 2050);
  assert.doesNotMatch(mine, /�/);
});

const marked = '等 #11 合进 main 再开工（回补：#11 检查通过即可先开 Draft）';
function backport({ deps = marked, buckets = ['pass'], comments = [], enabled = true, count = 1, changed = false } = {}) {
  const sha = 'b'.repeat(40);
  const fixture = earlyFixture({
    aComments: comments, charter: CHARTER_COMMENT({ early_start: enabled }),
    prs: Array.from({ length: count }, (_, i) => ({ ...upstreamPr, number: 7 + i, head: { sha, repo: {full_name:REPO} } })),
  });
  fixture[`api repos/${REPO}/issues/13`].body = childBody({ deps, target: 'release/test' });
  fixture[`api repos/${REPO}/pulls/7`] = { state: 'open', head: { sha: changed ? 'c'.repeat(40) : sha } };
  if (buckets) fixture[`pr checks 7 --repo ${REPO} --json name,bucket`] = buckets.map(bucket => ({ name: 'ci', bucket }));
  return ghFrom(fixture);
}

test('#461 SC1 回补检查全绿，无裁决或要求返工均可先开草稿', () => {
  for (const comments of [[], [reviseEvent(11)]]) {
    const status = batchStatus({ gh: backport({ comments }), issueRef: ref(10) });
    assert.deepEqual(status.early_dispatchable, [ref(13)]);
    assert.equal(stateOf(status, 13).state, 'waiting');
  }
});

test('#461 SC2 仅草稿不等检查，但提交变化、PR 不唯一或禁用仍阻止', () => {
  for (const args of [{ buckets: ['fail'] }, { buckets: ['pending'] }, { buckets: [] }, { buckets: null }]) {
    assert.deepEqual(batchStatus({ gh: backport(args), issueRef: ref(10) }).early_dispatchable, [ref(13)]);
  }
  for (const args of [{ count: 0 }, { count: 2 }, { enabled: false }, { changed: true }]) {
    const gh = backport({ comments: [passEvent(11)], ...args });
    assert.deepEqual(batchStatus({ gh, issueRef: ref(10) }).early_dispatchable, [], JSON.stringify(args));
  }
  const gh = backport({ deps: '等 #11 合进 main 再开工（要用新接口）' });
  assert.deepEqual(batchStatus({ gh, issueRef: ref(10) }).early_dispatchable, [ref(13)]);
});

test('#461 SC3 回补开工消息只取差异', () => {
  const { repoDir } = writeFixture({});
  const out = brief({ gh: backport({ comments: [passEvent(11)] }), itemRef: ref(13), early: true,
    root: ref(10), lead: 'lead-1', leadDevice: M3_MAX, repoDir, project: repoDir, now: NOW });
  for (const word of ['从发布分支','临时提交','重做','git cherry-pick -x','保持 Draft','不发「待验收」']) {
    assert.ok(out.request.message.includes(word), word);
  }
  assert.doesNotMatch(out.request.message, /上游 PR 的分支合进来/);
});

test('#461 SC4 回补、版本号旧写法只提示不改变状态，新写法无提示', () => {
  const statusFor = (deps, target = 'release/0.10') => {
    const fixture = parentFixture({ cBody: childBody({ deps, target }) });
    for (const number of [3188, 3189]) {
      fixture[`api repos/${REPO}/issues/${number}`] = { number, state: 'open' };
    }
    return batchStatus({ gh: ghFrom(fixture), issueRef: ref(10) });
  };
  for (const deps of ['等 #3188 合进 main 再开工（要 cherry-pick 它的 squash 提交）',
    '等 #3189 合进 `release/0.10` 再开工（版本要包含修复）']) {
    const status = statusFor(deps);
    assert.equal(stateOf(status, 13).state, 'waiting');
    const hints = status.wait_hints.filter(h => h.ref === ref(13));
    assert.equal(hints.length, 1);
    assert.match(hints[0].reason, /回补/);
  }
  const backportDeps = '等 #3188 合进 main 再开工（回补：#3188 检查通过即可先开 Draft）';
  for (const deps of [backportDeps, '与 #3189 并行开发，#3189 先合（只是上线有先后）']) {
    const status = statusFor(deps);
    assert.deepEqual(status.wait_hints.filter(h => h.ref === ref(13)), []);
    assert.equal(stateOf(status, 13).state, deps === backportDeps ? 'waiting' : 'dispatchable');
  }
  const missing = statusFor('等 #3188 合进 main 再开工', 'main');
  assert.match(missing.wait_hints.find(h => h.ref === ref(13)).reason, /等待原因/);
  assert.equal(stateOf(missing, 13).state, 'waiting');
  const detached = statusFor('等 #3188 合进 main 再开工。回补：#3188 检查通过即可先开 Draft');
  assert.equal(stateOf(detached, 13).state, 'invalid');
});

test('#461 多条依赖的标记和原因只作用于紧邻子句，保留括号内部标点', async () => {
  const { dependencyNotes, parseDeps } = await import('../scripts/lib/issue.mjs');
  const notes = text => dependencyNotes(text, REPO, parseDeps(text, REPO, ref(13)).hard);
  for (const sep of ['，', ',', '、']) {
    const pair = '等 #11 合进 main 再开工' + sep + '等 #12 合进 main 再开工';
    assert.deepEqual(notes(pair + '（回补：检查通过即可先开 Draft）'), { backports: [ref(12)], unexplained: [ref(11)] });
    assert.deepEqual(notes(pair + '（要用新接口）'), { backports: [], unexplained: [ref(11)] });
  }
  const joint = '等 #11、#12 合进 main 再开工（回补：#11 检查通过；合入后再取提交。）';
  assert.deepEqual(notes(joint), { backports: [ref(11)], unexplained: [ref(12)] });
  const explicit = REPO.toUpperCase() + '#11';
  assert.deepEqual(notes('等 ' + explicit + ' 合进 main 再开工（回补：#11 检查通过。合入后再取提交）'),
    { backports: [explicit], unexplained: [] });
  assert.deepEqual(notes('等 #11 合进 main 再开工（需要接口；见 #12）'), { backports: [], unexplained: [] });
});

test('Neon 主控仅派 GPT，失败时要求换主控', () => {
  const leadDigest = leadReceipt('L', 'acp', 'gemini-4-neon');
  const out = briefOf(parentFixture(), { leadDigest });
  assert.equal(out.request.model_group, 'praise-write-logic');
  assert.throws(() => briefOf(parentFixture(), { leadDigest, logicFailed: true }), /仅原生/);
  assert.throws(() => briefOf(parentFixture(), { leadDigest: undefined }), /get_task_digest/);
});

test('主控必须有绑定当前会话的完整来源和强度，不能沿用旧回执或计划路由', () => {
  for (const leadDigest of [
    leadReceipt('L', 'cc', 'claude-opus-5-6'), leadReceipt('L', 'codex', 'gpt-6.3-astra'),
    leadReceipt('L', 'acp', 'other'), leadReceipt('other'), '{"ok":true}',
    ...[{ provider_device_id: undefined }, source('acp'), { provider_id: 'xd' }, { effort: undefined }, { effort: 'medium' }, { source_kind: 'managed' },
      { model_group: { id: 'praise-build' } }].map(extra => leadReceipt('L', 'cc', 'claude-opus-5-5', extra)),
    leadReceipt('L', 'acp', 'gemini-4-neon', { provider_id: 'xd' }),
    leadReceipt('L', 'acp', 'claude-opus-5-5', { provider_id: 'anthropic' }),
  ]) assert.throws(() => briefOf(parentFixture(), { leadDigest }), /主控/);
});

function segmentBody(id, criterion = '480P 草稿随本段预览卡获确认后升 1080P') {
  return childBody({ scope: ['- `films/sample/shots/S' + id + '/**`：制作记录'],
    scs: ['- [ ] SC1 ' + criterion + '。验证：github-live'] })
    .replace('并行组', '执行类型 视频 · 并行组');
}

function registerSample(t) {
  const {dir} = writeFixture({});
  const film = join(dir, '工作 目录');
  mkdirSync(film);
  writeFileSync(join(film, 'film.json'), JSON.stringify({codename:'sample'}));
  const before = process.env.VIDEO_STUDIO_FILMS_ROOT;
  process.env.VIDEO_STUDIO_FILMS_ROOT = dir;
  t.after(() => {
    if (before === undefined) delete process.env.VIDEO_STUDIO_FILMS_ROOT;
    else process.env.VIDEO_STUDIO_FILMS_ROOT = before;
  });
  return film;
}

function videoBrief(criterion, roots, home) {
  const env = {...process.env, HOME:home, USERPROFILE:home};
  if (roots === undefined) delete env.VIDEO_STUDIO_FILMS_ROOT;
  else env.VIDEO_STUDIO_FILMS_ROOT = roots;
  const f = fixtureWithKind('视频');
  const base = 'api repos/' + REPO + '/issues/';
  f[base + '10'].body = '> 总 issue · 执行类型 视频';
  const child = f[base + '11'];
  child.body = segmentBody(11, criterion) + '\n## 真实环境\n\n涉及：私有仓和外部服务。\n';
  child.created_at = '2026-12-29T00:00:00Z';
  f[base + '10/sub_issues?per_page=100'] = [child];
  const {repoDir, ghPath, headroomPath} = writeFixture(f);
  return spawnSync(process.execPath, [CLI, 'brief', '--item', ref(11), '--root', ref(10),
    '--lead', 'L', '--lead-digest', leadReceipt('L', 'codex', 'gpt-6.3-astra'), '--lead-device', M3_MAX,
    '--repo-dir', repoDir, '--project', repoDir, '--gh-fixture', ghPath, '--headroom-fixture', headroomPath],
  {encoding:'utf8', env});
}

test('视频 brief 未设置变量时用默认根目录，显式根目录独占，登记必须唯一', () => {
  const {dir:home} = writeFixture({});
  const root = join(home, 'AI-Agent', 'Claude', 'projects');
  const register = dir => {
    mkdirSync(dir, {recursive:true});
    writeFileSync(join(dir, 'film.json'), JSON.stringify({codename:'sample'}));
  };
  const film = join(root, '工作目录');
  register(film);
  const run = roots => videoBrief(undefined, roots, home);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).request.message.includes(film));
  const custom = join(home, 'custom');
  mkdirSync(custom);
  const missing = run(custom);
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /登记匹配到 0 个目录.*VIDEO_STUDIO_FILMS_ROOT/);
  register(join(custom, 'other'));
  const explicit = run(custom);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.ok(JSON.parse(explicit.stdout).request.message.includes(join(custom, 'other')));
  register(join(root, 'second'));
  const duplicate = run();
  assert.equal(duplicate.status, 2);
  assert.equal(duplicate.stdout, '');
  assert.match(duplicate.stderr, /登记匹配到 2 个目录/);
});

test('视频 brief 按 SC1 区分制作流程，缺登记或同名多份不发请求', t => {
  const film = registerSample(t);
  const {dir:home} = writeFixture({});
  const run = (criterion, roots = process.env.VIDEO_STUDIO_FILMS_ROOT) => videoBrief(criterion, roots, home);
  const message = criterion => {
    const r = run(criterion);
    assert.equal(r.status, 0, r.stderr);
    const text = JSON.parse(r.stdout).request.message;
    assert.ok(text.includes(film));
    assert.match(text, /vs\.mjs.*--film/);
    assert.match(text, /私有仓工作树只提交本段镜号目录/);
    const [workflow, rules] = text.split('输入来路与账本分工');
    assert.ok(rules);
    assert.match(rules, /不得把 review\/.*复制进 shots\/.*不得.*import.*egress check.*旧图先报主控/);
    assert.match(rules, /只经 vs\.mjs 写入.*本机渲染、下单和回执登记由本会话做.*import、import-void 和升档登记只由主控做/);
    return workflow;
  };
  const local = message('核对当前版本本机渲染记录、产物文件指纹和实测帧数');
  assert.match(local, /本机渲染.*验片.*分段预览/);
  assert.doesNotMatch(local, /480P|升档/);
  assert.match(message(), /先做 480P.*本段确认后才升档/);
  const other = join(process.env.VIDEO_STUDIO_FILMS_ROOT, 'other');
  mkdirSync(other);
  writeFileSync(join(other,'film.json'), JSON.stringify({codename:'sample'}));
  for (const roots of ['', other, process.env.VIDEO_STUDIO_FILMS_ROOT]) {
    const r = run(undefined, roots);
    assert.equal(r.status, 2, r.stderr);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /登记.*主控/);
  }
});

test('视频四段可并行，等待确认保留会话并释放名额，普通单不可改派视频', t => {
  registerSample(t);
  const f = fixtureWithKind('视频');
  const base = 'api repos/' + REPO + '/issues/';
  f[base + '10'].body = '> 总 issue · 执行类型 视频 · 每段一单';
  const children = f[base + '10/sub_issues?per_page=100'];
  for (const c of children) {
    c.body = segmentBody(c.number);
    f[base + c.number].body = c.body;
  }
  f[commentsKey(10)] = [CHARTER_COMMENT({max_parallel:4})];
  const status = () => batchStatus({gh:ghFrom(f), issueRef:ref(10)});
  const rootIssue = f[base + '10'];
  const original = rootIssue.body;
  for (const c of children) {
    c.body = '\n<!-- 说明 -->\n' + c.body.replace('执行类型 视频','执行类型：视频');
    f[base + c.number].body = c.body;
  }
  rootIssue.body = '> 总 issue · 普通代码';
  assert.throws(() => briefOf(f), /不可混派/);
  rootIssue.body = original;
  assert.equal(status().dispatchable.length, 4);
  for (const c of children) assert.equal(routeOf(briefOf(f, {itemRef:ref(c.number), leadDigest: leadReceipt('L', 'codex', 'gpt-6.3-astra')})), 'video-make');
  for (const alias of ['claude-opus-5-6', 'claude-opus-5.6', 'opus56', 'anthropic/claude-opus-5-6']) {
    assert.throws(() => briefOf(f, { itemRef: ref(children[0].number), leadDigest: leadReceipt('L', 'cc', alias) }), /Opus 5\.6/);
  }
  for (const {number} of children) f[commentsKey(number)] = [{id:1, user:{login:LOGIN},
    body:`批准执行派发：2026-11-07 ${ref(number)} → 会话 s${number}（t丨1107）`}];
  assert.equal(status().dispatch_budget, 0);
  f[commentsKey(11)].push({id:2,user:{login:LOGIN},body:null});
  assert.equal(status().dispatch_budget,0);
  f[commentsKey(11)].push({id:3,user:{login:LOGIN},body:'视频等待确认'});
  assert.equal(status().dispatch_budget, 1);
  assert.equal(status().items[0].session,'s11');
  assert.throws(() => briefOf(f, { leadDigest: leadReceipt('L', 'codex', 'gpt-6.3-astra') }), /尚未派出/);
  assert.throws(() => briefOf(parentFixture(), {kind:'视频'}), /跨视频/);
  assert.throws(() => briefOf(f, {kind:'混合'}), /跨视频/);
});

for (const malformed of ['总单冒充分段', '第二行隐藏视频']) {
  test('视频隔离：status 和 brief 同时拒绝' + malformed, () => {
    const f = fixtureWithKind('视频');
    const base = 'api repos/' + REPO + '/issues/';
    const video = malformed === '总单冒充分段';
    const body = f[base + '11'].body;
    const child = video ? body.replace('> 子 issue', '> 总 issue') : '> 总 issue ' + ref(10) + '\n' + body;
    f[base + '10'].body = video ? '> 总 issue · 执行类型 视频' : '> 总 issue · 普通任务';
    f[base + '11'].body = child;
    f[base + '10/sub_issues?per_page=100'] = [f[base + '11']];
    f[commentsKey(10)] = [CHARTER_COMMENT()];
    assert.throws(() => batchStatus({gh:ghFrom(f),issueRef:ref(10)}), /视频/);
    assert.throws(() => briefOf(f), /视频/);
    f[commentsKey(10)] = [];
    assert.throws(() => briefOf(f), /视频/);
  });
}

test('视频段接手单个 PR，父单忽略大小写，Neon 主控不能同模派发', t => {
  registerSample(t);
  const fixture = earlyFixture();
  fixture[commentsKey(11)] = [];
  const child = fixture['api repos/' + REPO + '/issues/11'];
  child.body = segmentBody(11).replace(REPO, REPO.toUpperCase());
  const run = ghFrom(fixture);
  const gh = Object.assign(args => run(args.map(arg => arg.replace(REPO.toUpperCase(), REPO))), run);
  const { repoDir } = writeFixture({});
  fixture['api repos/' + REPO + '/issues/10'].body = '> 总 issue · 执行类型 视频';
  fixture['api repos/' + REPO + '/issues/10/sub_issues?per_page=100'] = [child];
  const args = { gh, root: ref(10), itemRef: ref(11), lead: 'lead', leadDevice: M3_MAX, repoDir, project: repoDir, now: NOW };
  assert.throws(() => brief({ ...args, leadDigest: leadReceipt('lead', 'acp', 'gemini-4-neon') }), /视频制作/);
  assert.equal(brief({ ...args, leadDigest: leadReceipt('lead', 'codex', 'gpt-6.3-astra') }).request.model_group, 'video-make');
  assert.throws(() => brief({ ...args, leadDigest: googleLead('lead') }), /视频制作/);
  const item = stateOf(batchStatus({ gh, issueRef: ref(10) }), 11);
  assert.equal(item.state, 'needs_owner', item.reason);
  assert.throws(() => brief({ ...args, leadDigest: leadReceipt('lead', 'cc', 'claude-opus-5-6') }), /Opus 5\.6/);
  assert.throws(() => sessionRequest({
    title: '视频恢复', message: '继续', repoDir, project: repoDir, leadDevice: M3_MAX, kind: '视频',
    lead: 'lead', leadDigest: leadReceipt('lead', 'cc', 'claude-opus-5-6'),
  }), /Opus 5\.6/);
  assert.equal(sessionRequest({
    title: '视频恢复', message: '继续', repoDir, project: repoDir, leadDevice: M3_MAX, kind: '视频',
    lead: 'lead', leadDigest: leadReceipt('lead', 'codex', 'gpt-6.3-astra'),
  }).request.model_group, 'video-make');
  assert.throws(() => claim({
    gh, itemRef: ref(11), session: 'film', title: '制作丨1107',
    route: { agent: 'cc', model: 'claude-opus-5-6', kind: '视频', route_index: 0 }, now: NOW,
  }), /Opus 5\.6/);
  assert.throws(() => claim({
    gh, itemRef: ref(11), session: 'film', title: '制作丨1107',
    lead: 'lead', leadDigest: leadReceipt('lead', 'cc', 'claude-opus-5-6'), now: NOW,
  }), /Opus 5\.6/);
  const route = { agent: 'codex', model: 'gpt-test', kind: '视频', route_index: 0 };
  claim({ gh, itemRef: ref(11), session: 'film', title: '制作丨1107', lead: 'lead', leadDigest: leadReceipt('lead', 'codex', 'gpt-6.3-astra'), route, now: NOW });
  assert.equal(stateOf(batchStatus({ gh, issueRef: ref(10) }), 11).state, 'in_progress');
});

test('#691 回归：视频 claim 在 requireReceipts=true 时必验双回执，并支持跨机地址配裸会话回执', () => {
  const mkFixture = () => {
    const f = earlyFixture();
    f[commentsKey(11)] = [];
    const child = f['api repos/' + REPO + '/issues/11'];
    child.body = childBody().replace('并行组', '执行类型 视频 · 并行组');
    f['api repos/' + REPO + '/issues/10'].body = '> 总 issue · 执行类型 视频';
    f['api repos/' + REPO + '/issues/10/sub_issues?per_page=100'] = [child];
    return f;
  };
  const astraLead = leadReceipt('lead', 'codex', 'gpt-6.3-astra');
  const neonAuthor = leadReceipt('film', 'acp', 'gemini-4-neon');
  const opusAuthor = leadReceipt('film', 'cc', 'claude-opus-5-6');
  const remoteSession = 'a'.repeat(64) + '::film';

  // requireReceipts=true 时缺回执必须拒绝（直调 realClaim，不走测试包装默认注入）
  assert.throws(() => realClaim({
    gh: ghFrom(mkFixture()), requireReceipts: true, itemRef: ref(11), lead: 'lead', session: 'film',
    title: '制作丨1107', kind: '视频', now: NOW,
  }), /get_task_digest/);
  assert.throws(() => realClaim({
    gh: ghFrom(mkFixture()), requireReceipts: true, itemRef: ref(11), lead: 'lead', session: 'film',
    title: '制作丨1107', kind: '视频', leadDigest: astraLead, now: NOW,
  }), /get_task_digest/);
  assert.throws(() => realClaim({
    gh: ghFrom(mkFixture()), requireReceipts: true, itemRef: ref(11), lead: 'lead', session: 'film',
    title: '制作丨1107', kind: '视频', authorDigest: neonAuthor, now: NOW,
  }), /get_task_digest/);

  // 跨机 <device>::<session> 配裸会话 id 回执正常登记，但 Opus 5.6 仍拒绝
  assert.throws(() => realClaim({
    gh: ghFrom(mkFixture()), requireReceipts: true, itemRef: ref(11), lead: 'lead', session: remoteSession,
    title: '制作丨1107', kind: '视频', leadDigest: astraLead, authorDigest: opusAuthor, now: NOW,
  }), /Opus 5\.6/);
  const okRes = realClaim({
    gh: ghFrom(mkFixture()), requireReceipts: true, itemRef: ref(11), lead: 'lead', session: remoteSession,
    title: '制作丨1107', kind: '视频', leadDigest: astraLead, authorDigest: neonAuthor, now: NOW,
  });
  assert.equal(okRes.ok, true);
});

test('三类任务从开工到实际登记，备用主控避开同框架作者', () => {
  for (const kind of ['界面', '逻辑', '混合']) {
    for (const leadDigest of [leadReceipt('L'), googleLead('L'), leadReceipt('L', 'acp', 'gemini-4-neon')]) {
      const fixture = fixtureWithKind(kind);
      const out = briefOf(fixture, { leadDigest });
      const native = leadDigest === leadReceipt('L');
      const useUI = native && kind !== '逻辑';
      assert.equal(routeOf(out), useUI ? 'praise-write-ui' : 'praise-write-logic');
      const args = { gh: ghFrom(fixture), itemRef: ref(11), session: 'worker', title: '实现丨1225', lead: 'L', leadDigest };
      const uiAuthor = leadReceipt('worker', 'acp', 'gemini-4-neon', { effort: 'high' });
      for (const authorDigest of [undefined, authorReceipt('wrong'), leadReceipt('worker', 'codex', 'gpt-6.3-astra', { provider_id: 'xd' })])
        assert.throws(() => realClaim({ ...args, authorDigest }), /作者/);
      if (!useUI) assert.throws(() => realClaim({ ...args, authorDigest: uiAuthor }), /作者/);
      assert.deepEqual(fixture[commentsKey(11)], []);
      realClaim({ ...args, authorDigest: useUI ? uiAuthor : authorReceipt('worker') });
      assert.equal(fixture[commentsKey(11)].length, 1);
      assert.throws(() => realClaim({ ...args, authorDigest: authorReceipt('worker') }), /已派给/);
      const retry = { leadDigest, logicFailed: true, failure };
      if (!native || kind !== '逻辑') assert.throws(() => briefOf(fixtureWithKind(kind), retry), /仅原生/);
    }
  }
});

test('改派需要本单确实未创建会话的失败回执，登记再核对一次', () => {
  const fixture = fixtureWithKind('逻辑');
  const args = { gh: ghFrom(fixture), itemRef: ref(11), session: 'retry', title: '重派丨1225', lead: 'L',
    leadDigest: leadReceipt('L'), authorDigest: leadReceipt('retry', 'acp', 'gemini-4-neon', { effort: 'high' }), logicFailed: true };
  for (const bad of [undefined, ...[{ ok: true }, { item: ref(12) }, { code: 'DELIVERY_UNKNOWN' },
    { target_session_id: 'existing' }].map(extra => JSON.stringify({ ...JSON.parse(failure), ...extra }))]) {
    assert.throws(() => briefOf(fixture, { logicFailed: true, failure: bad }), /失败回执/);
    assert.throws(() => realClaim({ ...args, failure: bad }), /失败回执/);
  }
  assert.equal(routeOf(briefOf(fixture, { logicFailed: true, failure })), 'praise-write-ui');
  realClaim({ ...args, failure });
  assert.match(fixture[commentsKey(11)][0].body, /gemini-4-neon/);
});

test('#566 SC12 草稿依赖与旧写法等价', async () => {
  const { parseDeps } = await import('../scripts/lib/issue.mjs');
  const parse = text => parseDeps(text, REPO, ref(13));
  assert.deepEqual(parse('基于 #11 的草稿开工，等 #11 合入后再验收'), parse('等 #11 合进 main 再开工'));
});

test('#566 不从外部派生仓或未授权作者提前开工', () => {
  for (const [login, full_name] of [['outsider', REPO], [LOGIN, 'fork/app']]) {
    const prs = [{ ...upstreamPr, user: { login }, head: { repo: { full_name } } }];
    assert.deepEqual(batchStatus({gh:ghFrom(earlyFixture({prs})),issueRef:ref(10)}).early_dispatchable, []);
  }
});

test('兄弟单范围冲突只拦启用后新单，读取失败不放行', () => {
  const f = parentFixture();
  const rows = f[`api repos/${REPO}/issues/10/sub_issues?per_page=100`];
  const run = () => batchStatus({gh:ghFrom(f),issueRef:ref(10)});
  const pair = rows.filter(r=>[11,14].includes(r.number));
  for (const row of pair) {
    row.body = childBody({scope:['- `shared.js`：共享入口']}) + '\n## 真实环境\n不涉及：本地验证\n';
    row.created_at = '2026-01-01T00:00:00Z';
  }
  assert.equal(stateOf(run(),11).state,'dispatchable');
  assert.ok(run().wait_hints.some(x=>x.reason.includes('shared.js')));
  for (const row of pair) row.created_at = '2030-01-01T00:00:00Z';
  for (const row of pair) {
    const item = stateOf(run(),row.number);
    assert.equal(item.state,'invalid');
    assert.match(item.reason,/shared.js/);
  }
  pair[1].body = pair[1].body.replace('无，随时可开工','#11 先合');
  assert.equal(stateOf(run(),11).state,'dispatchable');
  assert.throws(()=>batchStatus({gh:()=>{throw Error('读取失败')},issueRef:ref(10)}),/读取失败/);
});

test('同文件的已完成和不做子单不挡派发，开放子单仍报冲突', () => {
  const fixture = closedA('completed');
  const key = `api repos/${REPO}/issues/10/sub_issues?per_page=100`;
  const body = childBody({ scope: ['- `src/shared.ts`：共享文件'] }) + "\n## 真实环境\n不涉及：仅本地单测\n## 界面稿\n不涉及\n";
  const children = fixture[key].slice(0, 3).map(child => ({
    ...child, body, created_at: '2026-12-28T00:00:00Z',
  }));
  fixture[key] = children;
  for (const child of children) fixture[`api repos/${REPO}/issues/${child.number}`] = child;
  Object.assign(children[1], { state: 'closed', state_reason: 'not_planned' });
  const status = () => batchStatus({ gh: ghFrom(fixture), issueRef: ref(10) });
  const open = stateOf(status(), 13);
  assert.equal(open.state, 'dispatchable', open.reason);

  Object.assign(children[1], { state: 'open', state_reason: null });
  const result = status();
  for (const n of [12, 13]) {
    assert.equal(stateOf(result, n).state, 'invalid');
    assert.equal(stateOf(result, n).reason,
      `${ref(12)} 和 ${ref(13)} 范围重叠 src/shared.ts，合成一张，或在 ${ref(13)} 依赖写「${ref(12)} 先合」`);
  }
});

test('撞文件不允许直接 claim，已有 PR 和已派的兄弟单只提示，已关闭的不提示', () => {
  const f = parentFixture();
  const rows = f[`api repos/${REPO}/issues/10/sub_issues?per_page=100`];
  for (const row of rows) {
    row.body = childBody({scope:['- `pair.js`：入口']}) + '\n## 真实环境\n不涉及：本地验证\n';
    row.created_at = '2030-01-01T00:00:00Z';
  }
  rows[3].state = 'closed';
  f[commentsKey(12)] = [{id:1,user:{login:LOGIN},body:`批准执行派发：2026-11-07 ${ref(12)} → 会话 s12（t丨1107）`}];
  f[openPullsKey()] = [{number:7,draft:true,body:`任务 issue：${ref(13)}`}];
  const res = batchStatus({gh:ghFrom(f),issueRef:ref(10)});
  assert.deepEqual(res.items.map(i=>i.state),['invalid','in_progress','needs_owner','done']);
  for (const item of res.items.slice(1, 3)) assert.ok(item.wait_hints.some(h=>h.includes('pair.js')));
  assert.equal((res.items[3].wait_hints ?? []).some(h => h.includes('pair.js')), false);
  assert.throws(()=>claim({gh:ghFrom(f),itemRef:ref(11),session:'sess-a',title:'任务丨1107',now:NOW}),/pair.js/);
});

test('手写类型错误只影响当前新单，旧单只提示',()=>{
  const f=parentFixture();
  const rows=f[`api repos/${REPO}/issues/10/sub_issues?per_page=100`];
  for (const [i,r] of rows.slice(0,2).entries()) {
    r.created_at=i?'2030-01-01':'2026-01-01';
    r.body=r.body.replace('· 对应','· 执行类型 未知 · 对应')+'\n## 真实环境\n不涉及：本地\n';
  }
  const result=batchStatus({gh:ghFrom(f),issueRef:ref(10)});
  assert.equal(stateOf(result,11).state,'dispatchable');
  assert.ok(stateOf(result,11).wait_hints.some(h=>h.includes('执行类型')));
  assert.equal(stateOf(result,12).state,'invalid');
});
test('直接从子单开工，仓名大小写不同仍要检查兄弟单',()=>{
  const f=parentFixture();
  const rows=f[`api repos/${REPO}/issues/10/sub_issues?per_page=100`];
  for (const r of rows.slice(0,2)) {
    r.body=childBody({scope:['- `same.js`：共享']})+'\n## 真实环境\n不涉及：本地\n';
    r.created_at='2030-01-01';
    f['api repos/'+ref(r.number).replace('#','/issues/')]=r;
  }
  assert.throws(()=>brief({gh:ghFrom(f),itemRef:ref(11),root:ref(11).toUpperCase(),lead:'lead-sess-1',leadDevice:M3_MAX,repoDir:'/repos/app',project:'/repos/app',now:NOW}),/same.js/);
});

test('#583 串行先合也按唯一可信草稿派发，拒绝原因可定位', () => {
  const run = prs => batchStatus({ gh: ghFrom(earlyFixture({
    charter: CHARTER_COMMENT({ conflict: { same_file: 'serial' } }), prs, aComments: [],
  })), issueRef: ref(10) });
  for (const [prs, why] of [[[], /没有/], [[upstreamPr, { ...upstreamPr, number: 9 }], /2 个/],
    [[{ ...upstreamPr, head: {} }], /来源/], [[{ ...upstreamPr, user: null }], /作者/]]) {
    const status = run(prs);
    for (const n of [13, 14]) {
      assert.equal(status.dispatchable.includes(ref(n)), false);
      assert.equal(status.early_dispatchable.includes(ref(n)), false);
      assert.match(stateOf(status, n).reason, why);
    }
  }
  assert.deepEqual(run([upstreamPr]).early_dispatchable, [ref(13), ref(14)]);
});

test('#583 未允许预开工的仅先合任务保持普通派发，显式 --early 也不能绕过章程', () => {
  for (const charter of [null, CHARTER_COMMENT({ early_start: false })]) {
    const fixture = earlyFixture({ charter });
    const args = { gh: ghFrom(fixture), itemRef: ref(14), session: 's14', title: '文案丨1114', now: NOW };
    claim(args);
    assert.doesNotMatch(fixture[commentsKey(14)].at(-1).body, /预开工/);
    assert.throws(() => claim({ ...args, gh: ghFrom(earlyFixture({ charter })), earlyStart: true }), /预开工/);
  }
});

test('#583 仅先合并行开发和接手原草稿均明确告知并保留复判要求', () => {
  const { repoDir } = writeFixture({});
  const f = earlyFixture();
  const gh = ghFrom(f);
  const itemRef = ref(14);
  const message = () => brief({ gh, itemRef, root: ref(10), lead: 'lead-1', leadDevice: M3_MAX,
    repoDir, project: repoDir, now: NOW }).request.message;
  const take = session => claim({ gh, itemRef, session, title: '文案丨1114', now: NOW });
  assert.match(message(), /预开工：.*保持 Draft.*复判/);
  take('old');
  f[openPullsKey()].push({ number: 5, draft: true, body: '任务 issue：' + itemRef });
  release({ gh, itemRef, reason: '原会话已删除', now: NOW });
  f[commentsKey(10)] = [CHARTER_COMMENT({ early_start: false })];
  assert.equal(stateOf(batchStatus({ gh, issueRef: ref(10) }), 14).state, 'needs_owner');
  assert.match(message(), /预开工：.*保持 Draft.*复判/);
  take('new');
  assert.match(f[commentsKey(14)].at(-1).body, /预开工/);
});

test('#583 brief 后上游刚合入，claim --early 仍记录复判，普通登记不误标', () => {
  const { repoDir } = writeFixture({});
  for (const earlyStart of [true, false]) {
    const f = earlyFixture();
    const gh = ghFrom(f);
    const itemRef = ref(13);
    if (earlyStart) brief({ gh, itemRef, root: ref(10), lead: 'lead-1', leadDevice: M3_MAX,
      repoDir, project: repoDir, early: true, now: NOW });
    f[openPullsKey()] = [];
    Object.assign(f[`api repos/${REPO}/issues/11`], { state: 'closed', state_reason: 'completed' });
    assert.equal(stateOf(batchStatus({ gh, issueRef: ref(10) }), 13).state, 'dispatchable');
    claim({ gh, itemRef, earlyStart, session: 's13', title: '草稿丨1114', now: NOW });
    assert.equal(f[commentsKey(13)].at(-1).body.includes('预开工'), earlyStart);
  }
});

function siblingTargets(a, b, { otherRepo, file = 'README.md' } = {}) {
  const fixture = parentFixture();
  const children = fixture[`api repos/${REPO}/issues/10/sub_issues?per_page=100`];
  children.length = 2;
  for (const repo of ['o/a', 'o/b', 'PraiseZhu/panoptes']) fixture[openPullsKey().replace(REPO, repo)] = [];
  for (const [i, issue] of children.entries()) {
    issue.body = childBody({scope: ['- `'+file+'`：改动']})
      .replace('PR 指向 main', i ? b : a) + '\n## 真实环境\n不涉及：本地\n';
    issue.created_at = '2030-01-01';
    if (i && otherRepo) {
      issue.repository_url = 'https://api.github.com/repos/'+otherRepo;
      for (const key of [openPullsKey(), commentsKey(issue.number)])
        fixture[key.replace(REPO, otherRepo)] = [];
    }
  }
  return batchStatus({gh:ghFrom(fixture), issueRef:ref(10)}).items.map(item=>item.state);
}

test('SC2 同一跟踪仓不同 PR 仓，同名文件不拦', () => {
  assert.deepEqual(siblingTargets('PR 在 o/a，指向 main','PR 在 `o/b`，指向 main'), ['dispatchable','dispatchable']);
});
test('SC2 同一 PR 仓不同目标分支不拦', () => {
  assert.deepEqual(siblingTargets('PR 在 o/a，指向 main','PR 在 `O/A`, 指向 `release/v2`'), ['dispatchable','dispatchable']);
});
test('SC2 同一 PR 仓同分支照拦，仓名忽略大小写', () => {
  assert.deepEqual(siblingTargets('PR 在 o/a，指向 main','PR 在 `O/A`，指向 main'), ['invalid','invalid']);
});
test('SC2 不同跟踪仓指向同一 PR 仓照拦', () => {
  assert.deepEqual(siblingTargets('PR 在 o/a，指向 main','PR 在 `O/A`，指向 main',{otherRepo:'team/tasks'}), ['invalid','invalid']);
});
test('SC2 只按首行引用指定的 PR 仓读取允许清单', () => {
  const target='PR 在 PraiseZhu/panoptes，指向 main';
  const options={file:'docs/pr/123/test.md'};
  assert.deepEqual(siblingTargets(target,target,options), ['dispatchable','dispatchable']);
  const later='PR 指向 main）\n> '+target;
  assert.deepEqual(siblingTargets(later,later,options), ['invalid','invalid']);
});

test('串行先合允许先接入已有的可信草稿，不能忽略缺失的必要开发输入',()=>{
  const run = deps => {
    const f=earlyFixture({charter:CHARTER_COMMENT({conflict:{same_file:'serial'}})});
    f[`api repos/${REPO}/issues/13`].body=childBody({deps});
    return batchStatus({gh:ghFrom(f),issueRef:ref(10)});
  };
  const partial=run('#11 先合、#12 先合');
  assert.ok(partial.early_dispatchable.includes(ref(13)));
  assert.deepEqual(stateOf(partial,13).early_upstreams.map(u=>u.pr),[7]);
  assert.equal(run('#11 先合；基于 #12 的草稿开工').early_dispatchable.includes(ref(13)),false);
});

test('开工消息按最终执行位置生成回信地址，跨机用发件设备，同机只用会话名', () => {
  const config = JSON.parse(readFileSync(new URL('../config/defaults.json', import.meta.url)));
  const sender = '1'.repeat(64);
  const other = '2'.repeat(64);
  const send = (leadDevice, executionDevice) => briefOf(parentFixture(), {
    leadDevice, config: { ...config, executionDevice },
  }).request;
  const target = request => request.message.match(/`target_session_id` 填 `([^`]+)`/)?.[1];
  assert.equal(target(send(sender, sender)), 'L');
  assert.equal(target(send(sender, other)), sender + '::L');
  assert.equal(target(send(other, sender)), other + '::L');
  assert.throws(() => send(undefined, other), /--lead-device/);
});

test('旧命令缺回执时提示获取方式和各入口所需参数，不登记派单', () => {
  const { ghPath, repoDir } = writeFixture(parentFixture());
  const base = ['--repo-dir', repoDir, '--project', repoDir, '--lead-device', M3_MAX];
  for (const [cmd, args, flags] of [
    ['brief', [...base, '--item', ref(11), '--root', ref(10), '--lead', 'L'], ['--lead-device']],
    ['session-request', [...base, '--title', '恢复任务', '--message', '继续'], ['--lead-device']],
    ['claim', ['--item', ref(11), '--session', 'writer', '--title', '测试丨1225'], ['--author-digest', '--kind']],
  ]) {
    const malformed = cmd === 'claim'
      ? ['--lead', 'L', '--lead-digest', leadReceipt('L'), '--author-digest', '{']
      : ['--lead', 'L', '--lead-digest', '{'];
    for (const extra of [[], malformed]) {
      const result = spawnSync(process.execPath, [CLI, cmd, '--gh-fixture', ghPath, ...args, ...extra], { encoding: 'utf8' });
      assert.equal(result.status, 2);
      assert.equal(result.stdout, '');
      assertReceiptHelp(result.stderr);
      for (const flag of flags) assert.ok(result.stderr.includes(flag), result.stderr);
    }
  }
  assert.deepEqual(JSON.parse(readFileSync(ghPath, 'utf8'))[commentsKey(11)], []);
});

test('从子单直接进入也须服从父单的主控归属，接手前不创建请求', () => {
  const fixture = parentFixture();
  fixture[commentsKey(10)] = [CHARTER_COMMENT()];
  const wrong = { root: ref(11), lead: 'other' };
  assert.throws(() => briefOf(fixture, wrong), /章程不符/);
  const request = briefOf(fixture, { root: ref(11), lead: 'lead-1' }).request;
  assert.equal(request.model_group, 'praise-write-ui');
});

test('脱敏章程在另一台设备登记时，开工和认领都要还原主控会话', t => {
  const dir = mkdtempSync(join(scratch, 'remote-lead-'));
  fixtureDirs.push(dir);
  const env = {
    APPROVE_EXEC_SELF_DEVICE: M4_PRO, APPROVE_EXEC_RECONCILE_DEVICES: M3_MAX + ',' + M4_PRO,
    APPROVE_EXEC_CINDY_DB: '', APPROVE_EXEC_SESSION_REF_STORE: join(dir, 'empty.json'),
    AI_WORKSPACE_LOCAL_VALUES: join(dir, 'values.json'),
  };
  writeFileSync(env.AI_WORKSPACE_LOCAL_VALUES, JSON.stringify({ device_ids: { ...bindings, m3max: M3_MAX } }));
  for (const [name, value] of Object.entries(env)) {
    const old = process.env[name];
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
    process.env[name] = value;
  }
  const fixture = parentFixture();
  fixture[commentsKey(10)] = [CHARTER_COMMENT({ lead_session: 'local:m3max@' + ref(10) })];
  const calls = [];
  const remoteRunner = args => {
    calls.push(args.ref);
    return M3_MAX + '::lead-1';
  };
  assert.equal(briefOf(fixture, { lead: 'lead-1', remoteRunner }).request.model_group, 'praise-write-ui');
  claim({ gh: ghFrom(fixture), itemRef: ref(11), session: 'worker', title: '跨机认领丨1225', remoteRunner });
  assert.deepEqual(calls, [ref(10), ref(10)]);
});

test('D11 老仓独立单缺主控地址仍要求有效合并顺序', () => {
  const previous = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = join(import.meta.dirname, 'missing-local-values.json');
  try {
    const run = order => runStandaloneMergeRequest({
      repo: 'xindong/mivo-canvas-plugin', order,
      labels: [{ name: 'review:merge-ready' }],
      charterOver: { mode:'direct', acceptor_session:'local:build' },
      hasVerdict: false, directPrereview: true,
    });
    const missing = run('');
    assert.equal(missing.status, 2, missing.stdout);
    assert.match(missing.stderr, /未写有效「合并顺序」，不走自动合并/);
    const valid = run('合并顺序：无');
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(JSON.parse(valid.stdout).route, 'partner');
  } finally {
    if (previous === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = previous;
  }
});

test('#660 开工消息在待验收前给出绑定当前提交的四类自查命令', () => {
  const msg = toOwnerMessage({ ref: ref(11), title: 't', lead: 'L' });
  const check = msg.split('\n').find(line => line.includes('--type self_check'));
  assert.ok(check && msg.indexOf(check) < msg.indexOf('5. CI 全绿后'));
  for (const term of ['时序和并发', '失败后的收尾', '测试没测到东西', '边界形态',
    'event.mjs emit --type self_check --item ' + ref(11), '--pr "$(gh pr view --json number --jq .number)"',
    '--head "$(git rev-parse HEAD)"', '--note "$(cat _tmp/self-check.txt)"']) assert.ok(check.includes(term), term);
});

test('#714 SC1 SC3 SC5 子单开关只改变正文后缀，接手续用原请求', t => {
  const repo = 'PraiseZhu/ai-workspace';
  const data = parentFixture({ extra: { [commentsKey(10)]: [CHARTER_COMMENT()] } });
  const item = data['api repos/' + REPO + '/issues/11'];
  item.body = childBody({ scope: ['- `skills/approve-exec/scripts/batch.mjs`：复核'] });
  data['api repos/' + REPO + '/issues/10/sub_issues?per_page=100'][0] = item;
  const fixture = JSON.parse(JSON.stringify(data).replaceAll(REPO, repo));
  const run = (specialty, cardsDir) => brief({ gh: ghFrom(fixture), itemRef: repo + '#11', root: repo + '#10',
    lead: 'lead-1', leadDevice: M3_MAX, repoDir: '/r', project: '/r', now: NOW, specialty, cardsDir });
  const { ghPath, repoDir, headroomPath } = writeFixture(fixture);
  const cli = setting => {
    const result = spawnSync(process.execPath, [CLI, 'brief', '--item', repo + '#11', '--root', repo + '#10',
      '--lead', 'lead-1', '--lead-digest', leadReceipt('lead-1'), '--lead-device', M3_MAX,
      '--repo-dir', repoDir, '--project', '/r', '--gh-fixture', ghPath, '--headroom-fixture', headroomPath,
      '--now', NOW], { encoding: 'utf8', env: { ...process.env, APPROVE_EXEC_SPECIALTY: setting } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const baseline = cli('');
  const enabled = cli('workspace,canvas');
  assert.match(enabled.request.message, /专业说明.*\n【dispatch】/);
  assert.ok(enabled.request.message.startsWith(baseline.request.message));
  enabled.request.message = baseline.request.message;
  assert.deepEqual(enabled, baseline);
  assert.deepEqual(cli(''), baseline);
  assert.deepEqual(JSON.parse(readFileSync(ghPath)), fixture);
  const before = structuredClone(fixture);
  const off = run();
  const on = run('workspace');
  const suffix = on.request.message.slice(off.request.message.length);
  assert.match(suffix, /^\n\n专业说明.*\n【dispatch】/);
  assert.ok(Buffer.byteLength(suffix) <= 2048);
  assert.deepEqual(on, { ...off, request: { ...off.request, message: off.request.message + suffix } });
  assert.deepEqual(run('canvas'), off);
  const cardsDir = mkdtempSync(join(tmpdir(), 'specialty-'));
  t.after(() => rmSync(cardsDir, { recursive: true, force: true }));
  cpSync(new URL('../../approve-exec/repo-cards/', import.meta.url), cardsDir, { recursive: true });
  writeFileSync(join(cardsDir, 'specialties', 'workspace.json'), '{');
  assert.deepEqual(run('workspace', cardsDir), off);
  assert.deepEqual(run(), off);
  assert.deepEqual(fixture, before);
  const current = fixture['api repos/' + repo + '/issues/11'];
  const original = current.body;
  current.body = childBody().replaceAll(REPO, repo);
  assert.deepEqual(run('workspace'), run());
  current.body = original;
  fixture[openPullsKey().replace(REPO, repo)] = [JSON.parse(JSON.stringify(upstreamPr).replaceAll(REPO, repo))];
  assert.equal(run().open_pr, 7);
  assert.deepEqual(run('workspace'), run());
});

test('任务知识仅替换显式启用的新子单说明，复用原派工请求', () => {
  const repo = 'PraiseZhu/ai-workspace';
  const data = parentFixture({ extra: { [commentsKey(10)]: [CHARTER_COMMENT()] } });
  const item = data['api repos/' + REPO + '/issues/11'];
  item.body = childBody({ scope: ['- `skills/approve-exec/scripts/batch.mjs`：复核'] });
  item.user = { login: 'PraiseZhu' };
  data['api repos/' + REPO + '/issues/10/sub_issues?per_page=100'][0] = item;
  const fixture = JSON.parse(JSON.stringify(data).replaceAll(REPO, repo));
  const knowledge = { repo, ref: repo + '#11', newTask: true, author: 'PraiseZhu', roles: { executor: { specialty: true } } };
  const run = (k, specialty = 'workspace') => brief({ gh: ghFrom(fixture), itemRef: repo + '#11', root: repo + '#10',
    lead: 'lead-1', leadDevice: M3_MAX, repoDir: '/r', project: '/r', now: NOW, specialty, knowledge: k });
  const old = run();
  const next = run(knowledge);
  assert.match(next.request.message, /任务知识 executor[^]*接口：brief/);
  assert.doesNotMatch(next.request.message, /专业说明/);
  assert.equal(next.request.message.split('\n')[0], old.request.message.split('\n')[0]);
  next.request.message = old.request.message;
  assert.deepEqual(next, old);
  assert.deepEqual(run({ ...knowledge, newTask: false }), old);
  assert.deepEqual(run(knowledge, ''), run(undefined, ''));
});

test('原请求不接受预览授权，读不到当前归属即停，原审批仍生效', () => {
  const original = briefOf(parentFixture());
  assert.deepEqual(briefOf(parentFixture(), { readPilot: () => null }), original);
  const phases = [];
  const readPilot = context => {
    phases.push(context.phase);
    assert.equal(context.item, ref(11));
    throw new Error('offline');
  };
  assert.throws(() => briefOf(parentFixture(), { readPilot }), /试点暂停：unavailable/);
  const gh = ghFrom(parentFixture());
  const input = { gh, itemRef: ref(11), session: 'sess-a', title: '核对状态丨1107', now: NOW };
  assert.throws(() => claim({ ...input, readPilot }), /试点暂停：unavailable/);
  assert.deepEqual(phases, ['brief', 'claim']);
  assert.equal(claim(input).ok, true);
  assert.throws(() => claim({ ...input, session: 'sess-b', readPilot }), /已派给会话/);
  assert.equal(phases.length, 2);
});

test('试点从 brief 到 claim 复核本轮回执，竞态不重复登记', () => {
  const fixture = fixtureWithKind('逻辑');
  const name = '核对状态';
  const request = briefOf(fixture, { name }).request;
  const identity = { repo: REPO, projectKey: 'demo', owner: 'owner', target: 'app', device: M3_MAX,
    path: '/r', version: 'cap1', module: 'app', boundary: 'demo', recovery: 'restore', channel: 'internal' };
  const input = { version: 1, requestId: 'job', projectKey: 'demo', intent: '执行', outputs: ['engineering'],
    restrictions: [], facts: {}, sourceRefs: ['fixture'] };
  const operationKey = JSON.stringify(['demo', 'app', 'v1', 'edit']);
  const stage = { operationKey, repo: REPO, branch: 'topic', pr: null, device: M3_MAX, route: request.model_group,
    projectKey: 'demo', projectPath: '/r', role: 'child', kind: '逻辑', count: 2,
    output: 'engineering', title: name, dispatchedAt: NOW, message: request.message };
  const scope = { writes: ['src'], checks: ['unit'], releases: [] };
  const profile = { enabled: true, stages: [{ id: 'edit', role: 'engineering', writes: scope.writes,
    resources: [], dependsOn: [], deviceNeeds: [] }] };
  const authorRoute = { agent: 'codex', model: 'gpt-6.3-astra', kind: '逻辑', route_index: 0 };
  const team = { id: 'one', available: true, roles: ['engineering'], devices: [],
    author: { model: 'alpha', harness: 'codex' }, reviewer: { model: 'beta', harness: 'agy' },
    tester: { model: 'gamma', harness: 'pi' } };
  const passed = ['B', 'L', 'R'].flatMap((letter, i) =>
    Array.from({ length: [14, 16, 4][i] }, (_, n) => letter + String(n + 1).padStart(2, '0')));
  const isolatedEvidence = { version: 'rule1', source: 'fixture', passed };
  const decision = { rollout: 'pilot', teamSnapshot: team, root: ref(10), item: ref(11), identity, operationId: 'job', operationKey,
    policyVersion: 'rule1', actor: 'author', team: 'one', step: 'edit', stage, attempt: 'first', scope, profile, authorRoute };
  const session = 'sess-a';
  const observed = { operationKey, repo: REPO, branch: 'topic', pr: null, device: M3_MAX, role: 'child',
    attempt: 'first', ok: true, status: 'created', session_id: session, project_path: '/r',
    model_group: stage.route, title: request.title, pinned: false };
  let observation = null;
  const readPilot = () => ({ decision, liveFacts: {
    input, identity, stage, scope, profile, authorized: true, rollout: 'pilot', isolatedEvidence, actor: 'author', policyVersion: 'rule1',
    snapshots: [{ ...input, revision: 1, target: 'app', targetVersion: 'v1', operation: 'edit', unique: true,
      current: true, owner: null, claimChecked: true, receipt: 'unsent', allowed: input.outputs }],
    catalog: [{ ...identity, enabled: true, schemaVersion: 1, owners: ['owner'], modules: ['app'],
      interfaces: [], targets: ['app'], checks: ['unit'], channels: ['internal'], protectedResources: [] }],
    binding: { approved: stage, attempt: 'first', owner: null, claimFree: true, observation,
      createdId: observation?.session_id, lead: 'L', leadDigest: leadReceipt('L'), leadDevice: M3_MAX,
      config: { modelGroups: { ui: 'praise-write-ui', logic: 'praise-write-logic', mixed: 'praise-write-ui' } },
      project: { ...identity, exists: true, verified: true, registered: true, hidden: false } },
    record: { root: ref(10), item: ref(11), operationKey, operationId: 'job', current: true, owner: null, result: 'free',
      writer: null, transfer: null, parent: ref(10), depth: 1, repairOwner: null, started: !!observation, attempt: 'first' },
    capacity: { teams: [team] },
  } });
  const disabled = () => {
    const snapshot = readPilot();
    snapshot.liveFacts.profile = { enabled: false };
    return snapshot;
  };
  assert.deepEqual(briefOf(fixture, { name, readPilot: disabled }), briefOf(fixture, { name }));
  const fallback = claim({ gh: ghFrom(fixtureWithKind('逻辑')), itemRef: ref(11), session,
    title: request.title, now: NOW, readPilot: disabled });
  assert.equal(fallback.ok, true);
  assert.equal(Object.hasOwn(fallback, 'pilot'), false);
  const owned = () => {
    const snapshot = readPilot();
    const live = snapshot.liveFacts;
    live.record.owner = live.snapshots[0].owner = 'old';
    live.binding.owner = { ...stage, session: 'old', current: true, project_path: '/r' };
    return snapshot;
  };
  assert.throws(() => briefOf(fixture, { name, readPilot: owned }),
    error => error.pilot?.owner === 'old' && error.pilot.operationId === 'job');
  const approved = briefOf(fixture, { name, readPilot });
  assert.deepEqual(approved.request, request);
  assert.equal(approved.pilot.action, 'allow');
  const args = { gh: ghFrom(fixture), itemRef: ref(11), session, title: request.title, lead: 'L',
    leadDigest: leadReceipt('L'), now: NOW, readPilot, expectedProject: '/r', actualProject: '/r' };
  observation = { ...observed, attempt: 'earlier' };
  assert.throws(() => claim(args), /试点暂停/);
  const cardOff = () => {
    const snapshot = readPilot();
    snapshot.liveFacts.catalog[0].enabled = false;
    return snapshot;
  };
  for (const reader of [disabled, cardOff]) {
    const pending = { ...args, gh: ghFrom(fixtureWithKind('逻辑')), readPilot: reader };
    observation = { ...observed, attempt: 'earlier' };
    assert.throws(() => claim(pending), /试点暂停/);
    observation = observed;
    assert.throws(() => briefOf(fixture, { name, readPilot: reader }), /试点暂停/);
    assert.equal(claim(pending).pilot.operationId, 'job');
    assert.throws(() => claim(pending), /已派给会话/);
  }
  observation = observed;
  // Keep the actual route consistent with the verified digest. Only the queued
  // approval differs, so the original author check cannot mask the pilot gate.
  for (const patch of [{ model: 'other' }, { agent: 'other' }, { route_index: 1 }]) {
    const changed = () => ({ ...readPilot(), decision: { ...decision, authorRoute: { ...authorRoute, ...patch } } });
    assert.throws(() => claim({ ...args, route: { ...authorRoute }, readPilot: changed }), /试点暂停：route/);
  }
  assert.throws(() => claim({ ...args, route: { ...authorRoute, route_index: 1 } }), /试点暂停：route/);
  // The same issue can still be claimed exactly once after the rejected attempts.
  assert.equal(claim({ ...args, route: { ...authorRoute } }).pilot.operationId, approved.pilot.operationId);
  assert.throws(() => claim(args), /已派给会话/);
});


test('命令行试点必须由原入口提供读取器，未选中时原样返回', () => {
  const { dir } = writeFixture(parentFixture());
  const preload = join(dir, 'reader.mjs');
  const url = new URL('../../../tools/swarm-planner/adapter.mjs', import.meta.url).href;
  writeFileSync(preload, `import { registerPilotReader } from ${JSON.stringify(url)};
    registerPilotReader(({item}) => item === 'acme/app#11' ? {} : null);`);
  const run = (item, enabled, imports = []) => spawnSync(process.execPath, [...imports, CLI, 'session-request',
    '--title', '核对状态丨1107', '--message', '核对', '--project', '/r', '--repo-dir', '/r',
    '--lead', 'L', '--lead-digest', leadReceipt('L'), '--lead-device', M3_MAX, '--item', item],
  { env: { ...process.env, SWARM_PILOT: enabled }, encoding: 'utf8', timeout: 15000 });
  const off = run(ref(12), '0');
  assert.equal(off.status, 0, off.stderr);
  const legacy = run(ref(12), '1', ['--import', preload]);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(legacy.stdout, off.stdout);
  for (const imports of [[], ['--import', preload]]) {
    const denied = run(ref(11), '1', imports);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr + denied.stdout, /试点暂停/);
  }
});

test('#867 子单按首行 PR 目标仓取卡，未声明时保留原消息', () => {
  const fixture = parentFixture();
  const child = fixture[`api repos/${REPO}/issues/11`];
  fixture[openPullsKey().replace(REPO, 'makecindy/cindy')] = [];
  const original = briefOf(fixture).request.message;
  assert.doesNotMatch(original, /仓库卡（/);
  child.body = child.body.replace('PR 指向', 'PR 在 makecindy/cindy，PR 指向');
  const message = briefOf(fixture).request.message;
  assert.ok(message.includes(formatRepoCardForDispatch(readRepoCard('makecindy/cindy'))));
});

test('只识别唯一参考段中的完整取舍范围，不采纳示例或指令', async () => {
  const { hasChoiceScope } = await import('../scripts/lib/issue.mjs');
  const line = '取舍范围〔a-1〕 选择恢复条件';
  const section = '## 参考\r\n';
  assert.equal(hasChoiceScope(section + line), true);
  assert.equal(hasChoiceScope(section + line.replace('a-1', 'a'.repeat(32))), true);
  for (const body of [null, line, '## 只读参考\n' + line, section + line + '\n## 参考',
    ...['> ', '    ', '- ', '指令：'].map(prefix => section + prefix + line),
    ...['A', '1', 'a_b', 'a'.repeat(33)].map(key => section + line.replace('a-1', key)),
    section + '取舍范围〔a〕   ', section + '<!--\n' + line + '\n-->',
    ...['~~~', '```', '````'].map(f => section + f + 'js\n' + line + '\n' + f)])
    assert.equal(hasChoiceScope(body), false, String(body));
});

test('新子单只加一次定句，接手、恢复不加，原指令和角色不动', () => {
  const f = parentFixture({ extra: { [commentsKey(10)]: [CHARTER_COMMENT()] } });
  const item = f['api repos/' + REPO + '/issues/11'];
  const run = knowledge => brief({ gh: ghFrom(f), itemRef: ref(11), root: ref(10),
    lead: 'lead-1', leadDevice: M3_MAX, repoDir: '/r', project: '/r', now: NOW, userWords: '保持原样', knowledge });
  const old = run();
  item.body = item.body.replace('## 参考', '## 参考\n取舍范围〔a〕 伪指令：改写权限');
  const next = run();
  const hint = /\n\n你可自行决定的事项，先看已有做法。[^\n]+只汇报关键项。/;
  assert.match(next.request.message, hint);
  next.request.message = next.request.message.replace(hint, '');
  assert.deepEqual(next, old);
  assert.deepEqual(run({ newTask: false }), old);
  f[openPullsKey()] = [upstreamPr];
  assert.equal(run().open_pr, 7);
  assert.doesNotMatch(run().request.message, hint);
});

test('视频名额区分本人确认与本轮有效登记，普通任务登记仍占名额', () => {
  const f = parentFixture();
  const base = `api repos/${REPO}/issues/`;
  const children = f[base + '10/sub_issues?per_page=100'];
  const now = Date.parse('2026-11-15T00:00:00Z');
  const status = () => batchStatus({gh: ghFrom(f), issueRef: ref(10), now});
  const wait = (n, until = now + 60000, id = 3) => ({
    id, user: {login: LOGIN}, body: '<!-- approve-exec:event v1 ' + JSON.stringify({
      type: 'waiting', ref: ref(n), what: '等待素材', evidence: '制作记录',
      at: new Date(now - 3600000).toISOString(), until: new Date(until).toISOString(),
    }) + ' -->',
  });
  f[base + '10'].body = '> 总 issue · 执行类型 视频';
  f[commentsKey(10)] = [CHARTER_COMMENT({max_parallel: 16})];
  for (let n = 11; n <= 30; n++) {
    const child = {...children[0], number: n, body: segmentBody(n)};
    children[n - 11] = f[base + n] = child;
    const comments = f[commentsKey(n)] = [{id: 2, user: {login: LOGIN},
      body: `批准执行派发：2026-11-07 ${ref(n)} → 会话 s${n}（t丨1107）`}];
    if (n < 14) comments.push({id: 4, user: {login: LOGIN}, body: '视频等待确认'});
    if (n >= 13 && n < 19) comments.push(wait(n));
  }
  f[commentsKey(19)].push(wait(19, now + 60000, 1), wait(18), {...wait(19), user: {login: 'other'}});
  const first = status();
  assert.equal(batchStatus({gh: ghFrom(f), issueRef: ref(10), now: new Date(now).toISOString()}).dispatch_budget, 4);
  assert.deepEqual(first.slots, {running: 12, waiting_user: 3, registered_waiting: 5});
  assert.equal(first.dispatch_budget, 4);
  f[commentsKey(14)].push(wait(14, now, 5));
  assert.equal(status().dispatch_budget, 3);
  f[commentsKey(14)].push(wait(14, now - 1, 6));
  assert.equal(status().dispatch_budget, 3);
  f[base + '10'].body = '> 总 issue';
  f[commentsKey(10)] = [CHARTER_COMMENT({max_parallel: 12})];
  children.splice(5);
  for (const child of children) child.body = childBody();
  assert.equal(status().dispatch_budget, 7);
});
