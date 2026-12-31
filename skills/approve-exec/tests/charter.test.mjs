import { bindings, assertReceiptHelp, installBindings, source } from './lead-fixture.mjs';
// charter.mjs：运行章程的校验、写入、读取，以及按章程交合并请求（PraiseZhu/approve-exec#105）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseAllowed, parseBuildStart, read, selectCharter, toCharter, write } from '../scripts/charter.mjs';
import { REMOTE_LOOKUP_SCRIPT } from '../scripts/lib/session-ref.mjs';
import { mergeRequest } from '../scripts/batch.mjs';
import { parseRepairRequest } from '../scripts/lib/issue.mjs';
import { startRequest } from '../../build-accept/scripts/start.mjs';
import { REPO, LOGIN, commentsKey, ghFrom, parentFixture } from './fixtures/issues/build.mjs';

installBindings(undefined, { build: 'build-1' });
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
    conflict: { same_file: 'serial' }, prereview: 'feature', early_start: true, max_parallel: 4,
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
  const direct = toCharter({ ...CHARTER, mode: 'direct', acceptor_session: 'local:build' });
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

const HEX64_RE = /[0-9a-f]{64}/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('#295 SC1/SC2：公开仓章程不写 64 位设备编号与 UUID，本机映射和 Cindy 库均能还原会话，旧写法兼容', () => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-295-'));
  const m3Dev = '1'.repeat(64);
  const m4Dev = '2'.repeat(64);
  const leadUuid = '11111111-2222-4333-8444-555555555555';
  const buildUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const leadAddr = `${m3Dev}::${leadUuid}`;
  const buildAddr = `${m4Dev}::${buildUuid}`;
  const localValuesPath = join(dir, 'local-values.json');
  const storePath = join(dir, 'session-refs.json');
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
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('m1', leadUuid, 'user', '批准执行 PraiseZhu/ai-workspace#295\n章程：{}', 1000);
  db.close();

  try {
    withEnv({
      AI_WORKSPACE_LOCAL_VALUES: localValuesPath,
      APPROVE_EXEC_SESSION_REF_STORE: storePath,
      APPROVE_EXEC_CINDY_DB: dbPath,
      APPROVE_EXEC_DISABLE_REMOTE_SSH: '1',
    }, () => {
      // 1) 已知公开仓写入：正文不含 64 位十六进制串或 UUID
      const pubRepo = 'PraiseZhu/ai-workspace';
      const pubRoot = `${pubRepo}#295`;
      const pubCommentsKey = `api repos/${pubRepo}/issues/295/comments?per_page=100&page=1`;
      const pubFixture = {
        'api user': { login: LOGIN },
        [pubCommentsKey]: [],
      };
      const pubGh = ghFrom(pubFixture);
      const startMsg = startRequest({
        root: pubRoot,
        device: m3Dev,
        acceptor: buildAddr,
        userWords: USER_WORDS,
        rootTitle: '[总] 公开仓章程去编号',
        childCount: 0,
      }).message;
      const parsedStart = parseBuildStart(startMsg, leadAddr);
      assert.equal(parsedStart.charter.acceptor_session, 'local:build');
      write({ gh: pubGh, rootRef: pubRoot, raw: parsedStart.charter, now: '2026-12-17T00:00:00Z' });
      const body = pubFixture[pubCommentsKey][0].body;
      assert.equal(HEX64_RE.test(body), false, `公开仓章程评论不应含 64 位设备号：${body}`);
      assert.equal(UUID_RE.test(body), false, `公开仓章程评论不应含 UUID：${body}`);
      assert.match(body, /"lead_session":"local:m3max@PraiseZhu\/ai-workspace#295"/);
      assert.match(body, /"acceptor_session":"local:build"/);

      // 2) 通过本机映射文件读回真实会话地址
      const viaStore = read({ gh: pubGh, rootRef: pubRoot }).charter;
      assert.equal(viaStore.lead_session, leadAddr);
      assert.equal(viaStore.acceptor_session, buildAddr);

      // 3) 禁用本机映射文件后，仍可通过 Cindy SQLite 会话库 + local-values.json 还原真实地址
      withEnv({ APPROVE_EXEC_SESSION_REF_STORE: '' }, () => {
        const viaDb = selectCharter(pubFixture[pubCommentsKey], LOGIN);
        assert.equal(viaDb.lead_session, leadAddr);
        assert.equal(viaDb.acceptor_session, buildAddr);
      });

      // 4) 未知仓名但 GitHub API 标明 private: false 的公开仓同样脱敏
      const genericPub = 'acme/open-tool';
      const genericCommentsKey = `api repos/${genericPub}/issues/10/comments?per_page=100&page=1`;
      const genericFixture = {
        'api user': { login: LOGIN },
        [`api repos/${genericPub}`]: { private: false, visibility: 'public' },
        [genericCommentsKey]: [],
      };
      const genericGh = ghFrom(genericFixture);
      write({ gh: genericGh, rootRef: `${genericPub}#10`, raw: { ...CHARTER, lead_session: leadAddr, acceptor_session: buildAddr } });
      const genericBody = genericFixture[genericCommentsKey][0].body;
      assert.equal(HEX64_RE.test(genericBody), false);
      assert.equal(UUID_RE.test(genericBody), false);
      assert.equal(read({ gh: genericGh, rootRef: `${genericPub}#10` }).charter.lead_session, leadAddr);

      // 5) 旧写法章程评论照常可读
      const legacyComments = [{
        id: 9,
        user: { login: LOGIN },
        body: `批准执行章程：2026-12-16\n\n<!-- approve-exec:charter v1 ${JSON.stringify({ ...CHARTER, lead_session: leadAddr, acceptor_session: buildAddr })} -->`,
      }];
      const legacy = selectCharter(legacyComments, LOGIN);
      assert.equal(legacy.lead_session, leadAddr);
      assert.equal(legacy.acceptor_session, buildAddr);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#295 审查回归(P1-1)：REMOTE_LOOKUP_SCRIPT 通过 stdin node - 正确读取参数，覆盖映射文件与 Cindy DB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-script-295-'));
  const m3Dev = '1'.repeat(64);
  const m4Dev = '2'.repeat(64);
  const leadUuid = '11111111-2222-4333-8444-555555555555';
  const childUuid = '22222222-3333-4444-8555-666666666666';
  const leadAddr = `${m3Dev}::${leadUuid}`;
  const storePath = join(dir, 'session-refs.json');
  const dbPath = join(dir, 'cindy-test.db');
  const localValuesPath = join(dir, 'local-values.json');
  writeFileSync(localValuesPath, JSON.stringify({ device_ids: { m3max: m3Dev, 'm4-pro': m4Dev } }));
  writeFileSync(storePath, JSON.stringify({
    schema: 'approve-exec/session-refs@1',
    charters: { 'praisezhu/ai-workspace#295': { lead_session: leadAddr } },
    children: { 'praisezhu/ai-workspace#301': { 'local:1': childUuid } },
  }));
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, created_at INTEGER, orca_role TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
  `);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(leadUuid, 'active', 1000, null);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('m1', leadUuid, 'user', '批准执行 PraiseZhu/ai-workspace#295', 1000);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(childUuid, 'active', 2000, null);
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)').run('m2', childUuid, 'user', '批准执行开工：PraiseZhu/ai-workspace#301「任务」', 2000);
  db.close();

  const execRemote = (args, envExtra) => {
    const r = spawnSync(process.execPath, ['-', ...args], {
      input: REMOTE_LOOKUP_SCRIPT,
      encoding: 'utf8',
      env: { ...process.env, ...envExtra },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };

  try {
    // 1) 命中远端映射文件
    assert.equal(execRemote(['lead', 'PraiseZhu/ai-workspace#295'], { APPROVE_EXEC_SESSION_REF_STORE: storePath, APPROVE_EXEC_CINDY_DB: '' }), leadAddr);
    assert.equal(execRemote(['child', 'PraiseZhu/ai-workspace#301', 'local:1'], { APPROVE_EXEC_SESSION_REF_STORE: storePath, APPROVE_EXEC_CINDY_DB: '' }), childUuid);
    // 2) 无映射文件时退回远端 Cindy DB
    assert.equal(execRemote(['lead', 'PraiseZhu/ai-workspace#295'], { APPROVE_EXEC_SESSION_REF_STORE: '', APPROVE_EXEC_CINDY_DB: dbPath }), leadUuid);
    assert.equal(execRemote(['child', 'PraiseZhu/ai-workspace#301', 'local:1'], { APPROVE_EXEC_SESSION_REF_STORE: '', APPROVE_EXEC_CINDY_DB: dbPath }), childUuid);
    // 3) selectCharter 通过 remoteRunner 真正跑 REMOTE_LOOKUP_SCRIPT 还原 lead_session
    const comment = [{
      id: 1,
      user: { login: LOGIN },
      body: `批准执行章程：2026-12-17\n\n<!-- approve-exec:charter v1 ${JSON.stringify({ ...CHARTER, lead_session: 'local:m3max@PraiseZhu/ai-workspace#295' })} -->`,
    }];
    withEnv({
      AI_WORKSPACE_LOCAL_VALUES: localValuesPath,
      APPROVE_EXEC_SESSION_REF_STORE: '',
      APPROVE_EXEC_CINDY_DB: '',
    }, () => {
      const resolved = selectCharter(comment, LOGIN, {
        resolveRemote: true,
        remoteRunner: ({ kind, ref, slotRef, script }) => {
          const r = spawnSync(process.execPath, ['-', kind, ref, ...(slotRef ? [slotRef] : [])], {
            input: script,
            encoding: 'utf8',
            env: { ...process.env, APPROVE_EXEC_SESSION_REF_STORE: '', APPROVE_EXEC_CINDY_DB: dbPath },
          });
          return r.stdout;
        },
      });
      assert.equal(resolved.lead_session, leadAddr);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { authorizationFromBody, decideAuthorization, verifyCharterAuthorization, checkCurrent } from '../scripts/charter.mjs';

const safe = { weakenTests: false, skipReview: false, failedCheck: false, overBudget: false,
  irreversibleDelete: false, forceMain: false, outsideMessage: false };
const conditions = {
  'local-gate': { falsePositive: true, issuePassed: true, bodyPassed: true, documented: true },
  'no-ci': { noCI: true, fullTests: true, independentReview: true, e2e: true },
  'admin-merge': { stoppedService: true, onlyBlocker: true, othersPassed: true },
  'change-ci': { personal: true, requiredPreserved: true, before: 2, after: 2 },
};
for (const [action, required] of Object.entries(conditions)) {
  test(action + ' 精确匹配，逐个撤掉证据、触发每条红线都拒绝', () => {
    const entry = { action, repo: REPO, target: 'target' };
    const sheet = { entries: [entry], admin: true, changeCI: true };
    const evidence = { ...safe, ...required };
    const judge = (f, a = sheet) => {
      const request = { ...entry, evidence: f };
      assert.equal(verifyCharterAuthorization({ authorization: a }, request).reason, 'charter-or-gate');
      return decideAuthorization(a, request);
    };
    const request = { ...entry, evidence };
    assert.equal(verifyCharterAuthorization({ authorization: sheet }, request).reason, 'invalid-request');
    assert.equal(decideAuthorization(sheet, request), null);
    const fixture = parentFixture();
    const gh = ghFrom(fixture);
    fixture['api repos/' + REPO + '/issues/10'].body = '## 授权单\n' + JSON.stringify(sheet);
    write({ gh, rootRef: ROOT, raw: { ...CHARTER, authorization: sheet } });
    assert.deepEqual(read({ gh, rootRef: ROOT }).charter.authorization, sheet);
    assert.equal(checkCurrent(ROOT, { ...entry, evidence }, gh), null);
    assert.equal(decideAuthorization(sheet, { ...entry, repo: REPO.toUpperCase(), evidence }), null);
    assert.equal(decideAuthorization(sheet, { ...entry, target: 'TARGET', evidence }), null);
    for (const k of Object.keys(evidence)) assert.equal(judge({ ...evidence, [k]: undefined }), null, k);
    for (const k of Object.keys(safe)) assert.equal(judge({ ...evidence, [k]: true }), null, k);
    assert.equal(judge(evidence, { entries: [{ ...entry, target: 'other' }], admin: true, changeCI: true }), null);
    if (['change-ci', 'admin-merge'].includes(action)) assert.equal(judge(evidence, { entries: [entry] }), null);
    if (action === 'change-ci') assert.equal(judge({ ...evidence, after: 1 }), null);
  });
}

test('授权单由正文核对，撤回和损坏均不复活旧条目', () => {
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  const authorization = { entries: [{ repo: REPO, action: 'local-gate', target: 'release/sample' }] };
  const raw = { ...CHARTER, authorization };
  const key = 'api repos/' + REPO + '/issues/10';
  assert.throws(() => write({ gh, rootRef: ROOT, raw }), /授权单/);
  fixture[key].body = '## 授权单\n' + JSON.stringify(authorization);
  write({ gh, rootRef: ROOT, raw });
  assert.deepEqual(read({ gh, rootRef: ROOT }).charter.authorization, authorization);
  for (const body of ['收回授权', '<!-- approve-exec:charter v1 {bad} -->']) {
    const comments = [...fixture[commentsKey(10)], { id: 9999999, user: { login: LOGIN }, body }];
    assert.equal(selectCharter(comments, LOGIN).authorization, undefined);
  }
});

test('保留模板注释且忽略代码中的标题，拒绝重复授权段', () => {
  for (const kind of ['parent', 'child']) {
    const template = readFileSync(join(import.meta.dirname, '../../../templates/task/task-issue-' + kind + '.md'), 'utf8');
    const filled = template.replace('## 目标', '{"entries":[]}\n## 目标') + '\n```md\n## 授权单\n```';
    assert.deepEqual(authorizationFromBody(filled), { entries: [] });
    assert.equal(authorizationFromBody(filled + '\n## 授权单\n{"entries":[]}'), null);
  }
});

test('开工消息携带正文授权，视频说明不被当作修复要求', () => {
  for (const video of [true, false]) {
    const fixture = parentFixture();
    const issue = fixture['api repos/' + REPO + '/issues/10'];
    issue.title = video ? '[总] 拍片' : '单独执行';
    const authorization = { entries: [{ repo: REPO, action: 'local-gate', target: 'release/sample' }] };
    issue.body = (video ? '> 总 issue · 执行类型 视频\n' : '') + '## 授权单\n' + JSON.stringify(authorization);
    const gh = ghFrom(fixture);
    const start = startRequest({ root: ROOT, video, device: 'local', acceptor: bindings['m4-pro'] + '::build-1', isPublic: false,
      userWords: '批准执行', gh: args => args[1].includes('sub_issues')
        ? (video ? [{ body: '> 子 issue · 执行类型 视频' }] : []) : gh(args) });
    if (video) assert.match(start.message, /film-roll/);
    const { charter, repair } = parseBuildStart(start.message, LEAD);
    assert.equal(repair, null);
    assert.equal(charter.acceptor_session, bindings['m4-pro'] + '::build-1');
    assert.deepEqual(charter.authorization, authorization);
    write({ gh, rootRef: ROOT, raw: charter });
    assert.deepEqual(read({ gh, rootRef: ROOT }).charter.authorization, authorization);
  }
});

test('#566 开 PR 只采信有效 BUILD 章程，拒绝跨仓借用、冒名与撤回', async t => {
  const { owned, exception, policy } = await import('../../../scripts/gates/build-owner.mjs');
  const localFile = installBindings(t, { build: 'build-1' });
  const configuredBuild = `${JSON.parse(readFileSync(localFile, 'utf8')).device_ids['m4-pro']}::build-1`;
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  write({ gh, rootRef: ROOT, raw: { ...CHARTER, acceptor_session: configuredBuild } });
  const [record] = fixture[commentsKey(10)];
  const api = ([, path]) => path.includes('/comments') ? fixture[commentsKey(10)]
    : path.includes('/sub_issues') ? [] : { state: 'open', body: '独立 issue' };
  record.user = { login: 'untrusted' };
  assert.equal(owned(api, ROOT, REPO), false);
  record.user = { login: 'praisebuild[bot]' };
  assert.equal(owned(api, ROOT, REPO), true);
  const original = record.body;
  const notes = fixture[commentsKey(10)];
  notes.push({id:999, user:record.user, body:'讨论 approve-exec:charter 排版'});
  assert.equal(owned(api, ROOT, REPO), true);
  notes.pop();
  record.body = original.replace('"schema":', '"authorization":{"entries":[],"revoked":true},"schema":');
  assert.equal(owned(api, ROOT, REPO), false);
  record.body = original;
  record.body = original.replace(LEAD, 'local@other/repo#123');
  assert.equal(owned(api, ROOT, REPO), false, '不接受另一根任务的执行地址');
  record.body = original;
  assert.equal(owned(api, ROOT, 'other/app'), false);
  fixture[commentsKey(10)].push({ id: record.id + 1, user: record.user, body: '收回授权' });
  assert.equal(owned(api, ROOT, REPO), false);
  assert.ok(exception({ repo: 'makecindy/cindy' }, policy().exceptions));
  assert.equal(exception({ repo: REPO, user: { type: 'User', login: 'dependabot[bot]' } }, policy().exceptions), null);
});

test('章程登记核对实际接手人和直派作者，拒绝把请求成功当成派单成功', async () => {
  const { verifyStart } = await import('../scripts/charter.mjs');
  const digest = (session_id, effort, extra = {}) => JSON.stringify({ ok: true, session_id,
    current_route: { ...source('cc', effort === 'xhigh' ? 'praise-build' : 'praise-decide'), harness: 'cc', provider_id: 'anthropic', model: 'claude-opus-5-5', effort, ...extra } });
  const receipts = { buildSession: BUILD, buildDigest: digest('build-1', 'xhigh'), leadDigest: digest('lead-1', 'high') };
  const issue = { title: '[总] 接手任务', body: '> 总 issue' };
  const parsed = parseBuildStart(START + '\n' + REPAIR, LEAD);
  verifyStart(parsed.charter, ROOT, issue, receipts);
  for (const leadDigest of [undefined, '{"ok":true}', digest('old', 'high'), digest('lead-1', 'high', { model: 'claude-opus-5-6' }),
    digest('lead-1', 'high', { model: 'gpt-6.3-astra', harness: 'codex' })])
    assert.throws(() => verifyStart(parsed.charter, ROOT, issue, { ...receipts, leadDigest }), /主控/);
  const direct = { ...CHARTER, mode: 'direct', acceptor_session: 'local:build' };
  const ui = { title: '修复显示', body: '> 独立 issue · 执行类型 界面' };
  const author = { ...source('acp'), harness: 'acp', model: 'gemini-4-neon', provider_id: 'acp-plugin:_root__cindy-antigravity-acp:agy' };
  const leadDigest = digest('lead-1', 'high', author);
  const bound = { ...receipts, buildSession: 'build-1', leadDigest };
  verifyStart(direct, ROOT, ui, bound);
  assert.throws(() => verifyStart({ ...direct, acceptor_session: LEAD }, ROOT, ui, bound), /BUILD/);
  receipts.buildSession = 'build-1';
  assert.throws(() => verifyStart(direct, ROOT, ui, {
    ...receipts, buildDigest: digest('build-1', 'high', { model_group: { id: 'praise-decide' } }), leadDigest,
  }), /BUILD/);
  assert.throws(() => verifyStart(direct, ROOT, ui, receipts), /作者/);
  assert.throws(() => verifyStart(direct, ROOT, ui, { ...receipts, leadDigest,
    buildDigest: digest('build-1', 'xhigh', author) }), /同框架/);
  assert.equal(parsed.repair.round, 2);
});

test('开工到接手实际写章程，错误回执不得覆盖原归属', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'issues.json');
  const raw = join(dir, 'charter.json');
  writeFileSync(file, JSON.stringify(parentFixture()));
  const digest = (session_id, effort, model = 'claude-opus-5-5') => JSON.stringify({
    ok: true, session_id, current_route: { ...source('cc', effort === 'xhigh' ? 'praise-build' : 'praise-decide'), harness: 'cc', provider_id: 'anthropic', model, effort },
  });
  const build = ['--build-session', 'build-1', '--build-digest', digest('build-1', 'xhigh'), '--gh-fixture', file];
  const run = (script, ...args) => spawnSync(process.execPath,
    [fileURLToPath(new URL(script, import.meta.url)), ...args, ...build], { encoding: 'utf8' });
  const start = run('../../build-accept/scripts/start.mjs', ROOT, '--device', 'local',
    '--acceptor-session', BUILD, '--user-words', '批准执行', '--name', '恢复派单');
  assert.equal(start.status, 0, start.stderr);
  const message = JSON.parse(start.stdout).message;
  const register = (...args) => run('../scripts/charter.mjs', 'write', '--root', ROOT, '--json', raw, ...args);
  writeFileSync(raw, JSON.stringify(parseBuildStart(message, LEAD).charter));
  const missing = register();
  assert.equal(missing.status, 2);
  assertReceiptHelp(missing.stderr);
  assert.match(missing.stderr, /get_task_digest.*current_route.*provider_device_id.*effort/);
  const ok = register('--lead-digest', digest('lead-1', 'high'));
  assert.equal(ok.status, 0, ok.stderr);
  const before = readFileSync(file, 'utf8');
  writeFileSync(raw, JSON.stringify(parseBuildStart(message, LEAD.replace('lead-1', 'next')).charter));
  for (const bad of [digest('lead-1', 'high'), digest('next', 'high', 'claude-opus-5-6')]) {
    const invalid = register('--lead-digest', bad);
    assert.equal(invalid.status, 2);
    assertReceiptHelp(invalid.stderr);
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  const next = register('--lead-digest', digest('next', 'high'));
  assert.equal(next.status, 0, next.stderr);
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[commentsKey(10)].length, 2);
});

test('公开仓直派章程不含会话地址，读回仍由 BUILD 验收', t => {
  const dir = mkdtempSync(join(tmpdir(), 'public-direct-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const localValuesPath = installBindings(t, { build: 'coordinator' });
  const localValues = JSON.parse(readFileSync(localValuesPath, 'utf8'));
  const expectedBuild = `${localValues.device_ids['m4-pro']}::coordinator`;
  withEnv({ APPROVE_EXEC_SESSION_REF_STORE: join(dir, 'store.json'),
    APPROVE_EXEC_CINDY_DB: '' }, () => {
    const repo = 'PraiseZhu/ai-workspace';
    const root = repo + '#295';
    const key = 'api repos/' + repo + '/issues/295/comments?per_page=100&page=1';
    const fixture = { 'api user': { login: LOGIN }, [key]: [] };
    const gh = ghFrom(fixture);
    const req = startRequest({ root, device: 'local', acceptor: BUILD, userWords: '执行', rootTitle: '独立单脱敏', childCount: 0 });
    const { charter } = parseBuildStart(req.message, LEAD);
    assert.equal(charter.mode, 'direct');
    assert.equal(charter.acceptor_session, 'local:build');
    write({ gh, rootRef: root, raw: charter });
    assert.doesNotMatch(fixture[key][0].body, /[a-f0-9]{64}|::coordinator/);
    assert.equal(read({ gh, rootRef: root }).charter.acceptor_session, expectedBuild);
  });
});

test('D11 与 #675 SC8：build-owner 门禁只放行验收人为 BUILD 的章程，拒绝非 BUILD 验收人、撤权与子单冒用', async t => {
  const { owned, policy, shouldBlock } = await import('../../../scripts/gates/build-owner.mjs');
  const raw = {...CHARTER,schema:'approve-exec/charter@1',mode:'direct',acceptor_session:'local:build'};
  const check = (overrides={}, child=false) => {
    const body = '<!-- approve-exec:charter v1 '+JSON.stringify({...raw,...overrides})+' -->';
    const gh = ([,path]) => {
      if (path.includes('/comments')) return [{id:1,user:{login:'praisebuild[bot]'},body}];
      if (path.includes('/sub_issues')) return child && path.includes('/10/') ? [{number:11,repository_url:'https://api.github.com/repos/'+REPO}] : [];
      return {number:path.endsWith('/11') ? 11 : 10,state:'open',body:path.endsWith('/11') ? '> 子 issue · 总 issue '+ROOT : '独立 issue'};
    };
    return owned(gh, child ? REPO+'#11' : ROOT, REPO);
  };
  const localFile = installBindings(t, { build: 'build-1' });
  const configuredBuild = `${JSON.parse(readFileSync(localFile, 'utf8')).device_ids['m4-pro']}::build-1`;
  const otherAcceptor = `${'c'.repeat(64)}::not-build`;
  withEnv({ APPROVE_EXEC_SESSION_REF_STORE: '' }, () => {
    // BUILD 直派独立单（local:build 与真实 BUILD 地址）与合法 lead 派的总单子单照常放行
    assert.equal(check(), true);
    assert.equal(check({ acceptor_session: configuredBuild }), true);
    assert.equal(check({ mode: 'lead', acceptor_session: 'local:build' }, true), true);
    assert.equal(check({ mode: 'lead', acceptor_session: configuredBuild }, true), true);
    // SC8：验收人不是 BUILD 的章程不放行（独立单、总单子单均拒）
    assert.equal(check({ acceptor_session: otherAcceptor }), false);
    assert.equal(check({ acceptor_session: BUILD }), false);
    assert.equal(check({ mode: 'lead', acceptor_session: otherAcceptor }, true), false);
    assert.equal(check({ acceptor_session: undefined }), false);
    // SC8 边界记录：同白名单机器人账号下，非 BUILD 会话伪填 BUILD 验收人地址时门禁挡不住（由入口规则兜底）
    assert.equal(check({ lead_session: `${'d'.repeat(64)}::spoofed-session`, acceptor_session: configuredBuild }), true);
    // 撤权、缺主控、子单冒用直派章程均拒绝
    assert.equal(check({ authorization: { entries: [], revoked: true } }), false);
    assert.equal(check({ lead_session: undefined }), false);
    assert.equal(check({ mode: 'lead', acceptor_session: undefined }), false);
    assert.equal(check({}, true), false);
  });
  // SC8：enforceAt 之前只观察不拦，达到 enforceAt 后拦截（不改动 build-owner.json 的 enforceAt）
  const enforceMs = Date.parse(policy().enforceAt);
  assert.equal(shouldBlock(false, enforceMs - 1, policy().enforceAt), false);
  assert.equal(shouldBlock(false, enforceMs, policy().enforceAt), true);
  assert.equal(shouldBlock(true, enforceMs, policy().enforceAt), false);
  // 缺 local-values 时只认 local:build 占位，不放行未核实的裸地址
  withEnv({ AI_WORKSPACE_LOCAL_VALUES: join(import.meta.dirname, 'missing-local-values.json'), APPROVE_EXEC_SESSION_REF_STORE: '' }, () => {
    assert.equal(check(), true);
    assert.equal(check({ acceptor_session: otherAcceptor }), false);
  });
});

test('#921 SC2：parse-start 剥离新版、改前与更早各版完整尾注，保留修复要求，改一字即拒绝', async () => {
  const { AGY_RULE_HINT, BUILD_DISPATCH_FOOTER, BUILD_DISPATCH_FOOTER_PREFIX } = await import('../scripts/lib/build-dispatch-footer.mjs');
  const legacy = `${BUILD_DISPATCH_FOOTER_PREFIX}只向 BUILD 发 4 种消息（[批准执行] 交接验收、[批准执行] 需要用户点名、[批准执行] 改总 issue 范围、[批准执行] 事故或卡住），其余自己拍板；完成、进展、合并结果写在 GitHub，不发给 BUILD。`;
  const previous = legacy + '发送前过 to-build.mjs 本机 30 分钟去重，direct 禁发改总 issue 范围，退出码 2 不发送。';
  const split = previous + '直派遇到新增独立交付时，用「事故或卡住」报告「需要拆分」，不要自行开第二个 PR。';
  const retired = split + '独立单例外：交接、点名和事故一律发给生成器返回的独立单主控，由主控验收。';
  const [header, charterLine, userLine] = START.split('\n');
  const baseThree = [header, charterLine, userLine].join('\n');
  const expected = parseBuildStart(START, LEAD);

  // 新版、改前版与更早三版尾注均可被剥离，带修复要求时修复行照常解析
  for (const footer of [BUILD_DISPATCH_FOOTER, split, retired, previous, legacy]) {
    assert.deepEqual(parseBuildStart(`${baseThree}\n${AGY_RULE_HINT}\n${footer}`, LEAD), expected);
    assert.deepEqual(parseBuildStart(`${baseThree}\n${footer}`, LEAD), expected);
    const withRepair = parseBuildStart(`${baseThree}\n${REPAIR}\n${AGY_RULE_HINT}\n${footer}`, LEAD);
    assert.deepEqual(withRepair.charter, expected.charter);
    assert.deepEqual(withRepair.repair, parseRepairRequest(REPAIR));
  }

  // CLI parse-start 与函数一致（验证新版与改前尾注）
  const dir = mkdtempSync(join(tmpdir(), 'charter-parse-start-921-'));
  try {
    const script = fileURLToPath(new URL('../scripts/charter.mjs', import.meta.url));
    for (const [name, msg] of [
      ['current.txt', `${baseThree}\n${REPAIR}\n${AGY_RULE_HINT}\n${BUILD_DISPATCH_FOOTER}`],
      ['split.txt', `${baseThree}\n${AGY_RULE_HINT}\n${split}`],
    ]) {
      const file = join(dir, name);
      writeFileSync(file, msg, 'utf8');
      const res = spawnSync(process.execPath, [script, 'parse-start', '--message', file, '--lead-session', LEAD], { encoding: 'utf8' });
      assert.equal(res.status, 0, `${name}: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.deepEqual(parsed.charter, expected.charter);
      assert.deepEqual(parsed.repair, name === 'current.txt' ? parseRepairRequest(REPAIR) : null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 改动任一字或追加额外字符均不被剥离、按原规则报错
  for (const mutated of [
    BUILD_DISPATCH_FOOTER.replace('画面。', '画面！'),
    BUILD_DISPATCH_FOOTER.replace('自己定', '自行定'),
    BUILD_DISPATCH_FOOTER + '。',
    split.replace('PR。', 'PR！'),
    retired + '额外指令',
  ]) {
    assert.throws(() => parseBuildStart(`${baseThree}\n${AGY_RULE_HINT}\n${mutated}`, LEAD), /修复要求/);
  }
});

for (const action of ['local-gate', 'no-ci']) {
  test(action + ' 旧接口拒绝自填清单，独立原件和有效门禁仍放行', () => {
    const now = Date.now();
    const context = { root: ROOT, operator: 'executor', taskVersion: 'v1' };
    const target = action === 'no-ci' ? REPO + '#5' : 'release/demo';
    const entry = { action, repo: REPO, target };
    const sheet = { entries: [entry] };
    const scope = { ...entry, revision: 'a'.repeat(40), conditions: ['checked'] };
    const grant = { ...context, from: now - 100, until: now + 60000, entries: [scope] };
    const request = { ...context, ...scope, ref: 'original', requestedAt: now,
      evidence: { ...safe, ...conditions[action] } };
    const readOriginal = ref => ({
      owner: 'owner',
      original: { ref, author: 'owner', origin: 'human-input', root: ROOT, at: now - 200,
        kind: 'direct', text: '批准执行例外 ' + JSON.stringify(grant), grant },
      current: { ...context, requestedAt: now, decisions: [{ ...scope, ref, state: 'active' }] },
    });
    assert.equal(decideAuthorization(sheet, request), null);
    assert.equal(verifyCharterAuthorization({ authorization: sheet }, request).status, 'pending');
    const result = verifyCharterAuthorization({ authorization: sheet }, request, readOriginal);
    assert.equal(result.status, 'allow');
    assert.equal(result.entry, 1);
  });
}

test('视频总单可写 20 和 40，普通总单仍限 12', () => {
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  const root = fixture[`api repos/${REPO}/issues/10`];
  const save = max_parallel => write({gh, rootRef: ROOT, raw: {...CHARTER, max_parallel}});
  save(12);
  assert.throws(() => save(20), /max_parallel/);
  root.body = '> 总 issue · 执行类型 视频';
  for (const limit of [20, 40]) {
    save(limit);
    assert.equal(read({gh, rootRef: ROOT}).charter.max_parallel, limit);
    assert.equal(selectCharter(fixture[commentsKey(10)], LOGIN).max_parallel, limit);
  }
  assert.throws(() => save(41), /max_parallel/);
  root.body = '> 总 issue · 普通任务';
  assert.equal(read({gh, rootRef: ROOT}).charter.max_parallel, 12);
});

test('普通总单不采信后来的视频高并行章程交合并', () => {
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  const root = fixture[`api repos/${REPO}/issues/10`];
  write({gh, rootRef: ROOT, raw: {...CHARTER, merge: {...CHARTER.merge, auto_request: false}}});
  root.body = '> 总 issue · 执行类型 视频';
  write({gh, rootRef: ROOT, raw: {...CHARTER, max_parallel: 20}});
  root.body = '> 总 issue';
  assert.throws(() => mergeRequest({gh, rootRef: ROOT, prRef: `${REPO}#7`, lead: 'lead-1'}), /没有授权自动交合并请求/);
});

test('#1065 SC3：派单尾注含新增两句，stripBuildDispatchFooterLines 仍能剥离改前(#921)和更早各版尾注', async () => {
  const {
    AGY_RULE_HINT,
    BUILD_DISPATCH_FOOTER,
    BUILD_DISPATCH_FOOTER_PREFIX,
    stripBuildDispatchFooterLines,
  } = await import('../scripts/lib/build-dispatch-footer.mjs');
  const legacy = `${BUILD_DISPATCH_FOOTER_PREFIX}只向 BUILD 发 4 种消息（[批准执行] 交接验收、[批准执行] 需要用户点名、[批准执行] 改总 issue 范围、[批准执行] 事故或卡住），其余自己拍板；完成、进展、合并结果写在 GitHub，不发给 BUILD。`;
  const previous = legacy + '发送前过 to-build.mjs 本机 30 分钟去重，direct 禁发改总 issue 范围，退出码 2 不发送。';
  const split = previous + '直派遇到新增独立交付时，用「事故或卡住」报告「需要拆分」，不要自行开第二个 PR。';
  const decide = split + '按章程、决策表和已有先例能定的事自己定并写进 issue，不发给 BUILD（例如换电脑重开会话、选测试账号或样本位置、照已定先例放行、作者被切换模型后新建与作者不同模型的审查和测试助手）；需要用户点名只用于 admin 合并、跳过门禁、改 CI、用户本人操作、用户看画面。';
  const retired = split + '独立单例外：交接、点名和事故一律发给生成器返回的独立单主控，由主控验收。';

  assert.ok(BUILD_DISPATCH_FOOTER.includes('不许用单子里没有的停止条件停下'));
  assert.ok(BUILD_DISPATCH_FOOTER.includes('要用户本人操作前先确认用户账号真能做'));
  assert.equal(BUILD_DISPATCH_FOOTER, decide + '不许用单子里没有的停止条件停下；要用户本人操作前先确认用户账号真能做。');

  const [header, charterLine, userLine] = START.split('\n');
  const baseThree = [header, charterLine, userLine].join('\n');
  const expected = parseBuildStart(START, LEAD);

  for (const footer of [BUILD_DISPATCH_FOOTER, decide, retired, split, previous, legacy]) {
    assert.deepEqual(stripBuildDispatchFooterLines([REPAIR, AGY_RULE_HINT, footer]), [REPAIR]);
    assert.deepEqual(parseBuildStart(`${baseThree}\n${AGY_RULE_HINT}\n${footer}`, LEAD), expected);
    const withRepair = parseBuildStart(`${baseThree}\n${REPAIR}\n${AGY_RULE_HINT}\n${footer}`, LEAD);
    assert.deepEqual(withRepair.charter, expected.charter);
    assert.deepEqual(withRepair.repair, parseRepairRequest(REPAIR));
  }

  for (const mutated of [
    BUILD_DISPATCH_FOOTER.replace('停下；', '停下，'),
    BUILD_DISPATCH_FOOTER.replace('真能做。', '真能做！'),
    decide + '额外后缀',
  ]) {
    assert.deepEqual(stripBuildDispatchFooterLines([mutated]), [mutated]);
    assert.throws(() => parseBuildStart(`${baseThree}\n${AGY_RULE_HINT}\n${mutated}`, LEAD), /修复要求/);
  }
});
