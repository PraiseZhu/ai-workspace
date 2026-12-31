import { assertReceiptHelp, bindings, installBindings, source, startReceiptArgs } from '../../approve-exec/tests/lead-fixture.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { baseAllowed, parseBuildStart } from '../../approve-exec/scripts/charter.mjs';
import { AGY_RULE_HINT, BUILD_DISPATCH_FOOTER } from '../../approve-exec/scripts/lib/build-dispatch-footer.mjs';
import { formatRepoCardForDispatch, readRepoCard, toRepoCard } from '../../approve-exec/scripts/lib/repo-card.mjs';
import { toOwnerMessage } from '../../approve-exec/scripts/batch.mjs';
import { STANDING_AUTHORIZATION_TEXT, formatNeedsUiMockupMessage } from '../scripts/dispatch.mjs';
import { buildDraft, buildFixDispatchPrompt } from '../scripts/main-red.mjs';
import * as startMod from '../scripts/start.mjs';

const { defaultCharter, startRequest } = startMod;

const fixtureValues = { device_ids: bindings, session_ids: { build: 'coordinator' } };
const fixtureFile = installBindings(undefined, fixtureValues.session_ids);

const DEVICE = 'a'.repeat(64);
const LEAD = `${'a'.repeat(64)}::lead-145`;
const ACCEPTOR = `${'b'.repeat(64)}::build-145`;
const DIRECT = ACCEPTOR;
const NOW = '2026-12-11T10:00:00Z';
const MIVO_NEW = 'xindong/cindy-mivo-plugin';
const MIVO_OLD = 'xindong/mivo-canvas-plugin';

// 总 issue PraiseZhu/ai-workspace#143/#241「决策」中 2026-12-11 用户确认的常设授权原话 + 2026-12-15 追加（逐字）。
const STANDING_AUTH_VERBATIM = '看板上我本人建的、开着的、优先级 P0–P2、没挂 hold、没指派给别人的总 issue 和独立 issue，BUILD 不用再逐个问我，直接按批准执行开工，推进到总 issue 验收通过。同时推进几个不设上限，由阀门按机器、模型额度、合并口、代码重叠和验收排队的实际情况决定开不开新的。只限 PraiseZhu 和 xindong 名下的仓，不含 Mivo 旧仓和 makecindy/cindy。合并、部署照现有规则；跳过门禁、admin 合并、改 CI 仍要我当次点名。（2026-12-15 用户追加：P3 以后也自动开工）';

function parseCharterFromMessage(message) {
  const line = message.split('\n')[1];
  assert.ok(line?.startsWith('章程：'), `缺少章程行: ${message}`);
  return JSON.parse(line.slice('章程：'.length));
}

function makeSubIssues(count) {
  return Array.from({ length: count }, (_, idx) => ({ number: 100 + idx, state: 'open' }));
}

function mockGhFor(repo, number, { title = '[总] 画布新能力', body, subIssues = [] } = {}) {
  const calls = [];
  const responses = {
    [`repos/${repo}/issues/${number}`]: { title, body, state: 'open' },
    [`repos/${repo}/issues/${number}/sub_issues?per_page=100`]: subIssues,
  };
  const gh = ([cmd, path]) => {
    assert.equal(cmd, 'api');
    calls.push(path);
    assert.ok(Object.hasOwn(responses, path), `未预期请求: ${path}`);
    return structuredClone(responses[path]);
  };
  return { gh, calls };
}

test('#171 SC3 defaultCharter：新 Mivo 仓无论子 issue 数量都默认进入 main', () => {
  assert.equal(typeof defaultCharter, 'function', 'start.mjs 应导出 defaultCharter');
  // 新 Mivo 仓：0、1、2、3、5 个子 issue 都保持 ['main']
  for (const childCount of [0, 1, 2, 3, 5]) {
    assert.deepEqual(
      defaultCharter({ repo: MIVO_NEW, number: 250, acceptor: ACCEPTOR, childCount }).merge,
      { auto_request: true, bases: ['main'] },
    );
  }

  // 其他仓（含老 Mivo 仓、PraiseZhu 仓、其他 xindong 仓）无论子 issue 数多少均为 ['main']
  for (const repo of [MIVO_OLD, 'PraiseZhu/ai-workspace', 'xindong/other-repo']) {
    for (const childCount of [0, 2, 3, 6]) {
      assert.deepEqual(
        defaultCharter({ repo, number: 250, acceptor: ACCEPTOR, childCount }).merge,
        { auto_request: true, bases: ['main'] },
      );
    }
  }
});

test('#171 SC3 startRequest 与 parseBuildStart 联调：子 issue 数不改变默认 merge.bases', () => {
  // 3 个子 issue → main，且能通过 charter.mjs parseBuildStart 校验
  const three = mockGhFor(MIVO_NEW, 88, { subIssues: makeSubIssues(3) });
  const reqThree = startRequest({
    root: `${MIVO_NEW}#88`,
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    gh: three.gh,
    now: NOW,
  });
  const charterThree = parseCharterFromMessage(reqThree.message);
  assert.deepEqual(charterThree.merge, { auto_request: true, bases: ['main'] });
  const parsed = parseBuildStart(reqThree.message, LEAD);
  assert.equal(parsed.root, `${MIVO_NEW}#88`);
  assert.deepEqual(parsed.charter.merge.bases, ['main']);
  assert.equal(parsed.charter.user_words, STANDING_AUTH_VERBATIM);
  assert.equal(baseAllowed(parsed.charter, 'main'), true);
  assert.equal(baseAllowed(parsed.charter, 'integration/issue-89'), false);

  // 指定名称也要读取正文和子单，防止跨类型派发
  const threeWithName = mockGhFor(MIVO_NEW, 88, { subIssues: makeSubIssues(3) });
  const reqNamed = startRequest({
    root: `${MIVO_NEW}#88`,
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    name: '画布新能力',
    gh: threeWithName.gh,
    now: NOW,
  });
  assert.deepEqual(parseCharterFromMessage(reqNamed.message).merge.bases, ['main']);
  assert.deepEqual(threeWithName.calls, [`repos/${MIVO_NEW}/issues/88`, `repos/${MIVO_NEW}/issues/88/sub_issues?per_page=100`]);

  // 2 个子 issue → ['main']
  const two = mockGhFor(MIVO_NEW, 88, { subIssues: makeSubIssues(2) });
  const reqTwo = startRequest({
    root: `${MIVO_NEW}#88`,
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    gh: two.gh,
    now: NOW,
  });
  assert.deepEqual(parseCharterFromMessage(reqTwo.message).merge.bases, ['main']);

  // 其他仓也查 sub_issues，直接返回 ['main']
  const other = mockGhFor('PraiseZhu/ai-workspace', 143, { subIssues: makeSubIssues(6) });
  const reqOther = startRequest({
    root: 'PraiseZhu/ai-workspace#143',
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    gh: other.gh,
    now: NOW,
  });
  assert.deepEqual(parseCharterFromMessage(reqOther.message).merge.bases, ['main']);
  assert.deepEqual(other.calls, ['repos/PraiseZhu/ai-workspace/issues/143', 'repos/PraiseZhu/ai-workspace/issues/143/sub_issues?per_page=100']);

  // 空列表仍保留总单模式
  const noSubIssueQuery = startRequest({
    root: `${MIVO_NEW}#88`,
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    rootTitle: '[总] 画布新能力',
    gh: () => [],
    now: NOW,
  });
  assert.deepEqual(parseCharterFromMessage(noSubIssueQuery.message).merge.bases, ['main']);

  // 非法 childCount 报错
  for (const badCount of [-1, 1.5, '3', null]) {
    assert.throws(
      () => startRequest({
        root: `${MIVO_NEW}#88`,
        device: DEVICE,
        acceptor: ACCEPTOR,
        userWords: STANDING_AUTH_VERBATIM,
        rootTitle: '[总] 画布新能力',
        childCount: badCount,
        now: NOW,
      }),
      /childCount/,
    );
  }
});

test('#171 SC3 CLI 端到端：--gh-fixture 下新 Mivo 仓 3、5 子 issue 和老 Mivo 仓都走 main', () => {
  const dir = mkdtempSync(join(tmpdir(), 'build-accept-start-defaults-'));
  try {
    const script = fileURLToPath(new URL('../scripts/start.mjs', import.meta.url));
    const run = (rootRef, fixture) => {
      const fixturePath = join(dir, `${rootRef.replace(/[^a-z0-9]/gi, '_')}-${Object.keys(fixture).length}.json`);
      writeFileSync(fixturePath, JSON.stringify(fixture));
      const res = spawnSync(process.execPath, [
        script,
        rootRef,
        '--device', DEVICE,
        '--acceptor-session', bindings['m4-pro'] + '::coordinator',
        '--user-words', STANDING_AUTH_VERBATIM,
        ...startReceiptArgs(), '--gh-fixture', fixturePath,
        '--now', NOW,
      ], { encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      return parseCharterFromMessage(JSON.parse(res.stdout).message);
    };

    const three = run(`${MIVO_NEW}#301`, {
      [`api repos/${MIVO_NEW}/issues/301`]: { title: '[总] 大功能集成分支' },
      [`api repos/${MIVO_NEW}/issues/301/sub_issues?per_page=100`]: makeSubIssues(3),
    });
    assert.deepEqual(three.merge.bases, ['main']);

    const five = run(`${MIVO_NEW}#302`, {
      [`api repos/${MIVO_NEW}/issues/302`]: { title: '[总] 多子项仍直进主干' },
      [`api repos/${MIVO_NEW}/issues/302/sub_issues?per_page=100`]: makeSubIssues(5),
    });
    assert.deepEqual(five.merge.bases, ['main']);

    const oldMivo = run(`${MIVO_OLD}#303`, {
      [`api repos/${MIVO_OLD}/issues/303/sub_issues?per_page=100`]: [], [`api repos/${MIVO_OLD}/issues/303`]: { title: '[总] 老仓多子项' },
    });
    assert.deepEqual(oldMivo.merge.bases, ['main']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#171 SC4 build-accept SKILL.md 写明默认 main 与可选集成分支', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  assert.ok(skill.includes('## 看板派单来的批准执行'), '缺少「看板派单来的批准执行」一节');
  assert.ok(skill.includes(STANDING_AUTH_VERBATIM), '常设授权原话必须与总 issue #143「决策」逐字一致');
  for (const must of [
    '批准执行 <owner/repo#号>',
    '常设授权',
    '用户原话',
    '跳过门禁',
    'admin 合并',
    '改 CI',
    'merge.bases: ["main"]',
    '明确的多人协作同一功能',
    '不按子 issue 数量自动启用',
  ]) {
    assert.ok(skill.includes(must), `build-accept/SKILL.md 缺少「${must}」`);
  }
  assert.doesNotMatch(skill, /子 issue 有 3 个及以上时/);
});

test('#171 SC4 open-issue SKILL.md 与新 Mivo 仓库卡写明默认 main 及可选阶段集成分支', () => {
  const openIssueSkill = readFileSync(new URL('../../open-issue/SKILL.md', import.meta.url), 'utf8');
  for (const must of [
    '优先级：P<0-3>（依据：…）',
    'P0 马上做',
    'P1 本周',
    'P2 排期',
    'P3 最后做（也会自动开工）',
    '排在 P0–P2 之后',
    'PraiseZhu/vigil#62',
    'xindong/cindy-mivo-plugin',
    'integration/issue-<总 issue 号>',
    '阶段 PR',
    '默认直接进 `main`',
    '不得按子 issue 数量自动启用集成分支',
  ]) {
    assert.ok(openIssueSkill.includes(must), `open-issue/SKILL.md 缺少「${must}」`);
  }
  assert.doesNotMatch(openIssueSkill, /3 个及以上子 issue/);
  assert.doesNotMatch(openIssueSkill, /有空再说/);

  const cardPath = new URL('../../approve-exec/repo-cards/xindong__cindy-mivo-plugin.json', import.meta.url);
  const rawCard = JSON.parse(readFileSync(cardPath, 'utf8'));
  const card = toRepoCard(rawCard);
  const integrationPitfall = card.pitfalls.find((p) => p.includes('integration/issue-') && p.includes('阶段 PR'));
  assert.ok(integrationPitfall, 'xindong__cindy-mivo-plugin.json pitfalls 缺少集成分支说明');
  assert.ok(integrationPitfall.includes('合并伙伴'), '集成分支说明需写明阶段 PR 进 main 交合并伙伴');
  assert.match(integrationPitfall, /默认每个子 PR 直接指向 main/);
  assert.match(integrationPitfall, /只有明确的多人协作整合需求/);
  assert.match(integrationPitfall, /不按同一总 issue 的子 issue 数量自动启用/);
});

test('#163 SC1 独立 issue 直接生成执行会话请求，逻辑走逻辑路由并写 direct 章程', () => {
  const independent = mockGhFor('PraiseZhu/ai-workspace', 163, { title: '看板派来的独立 issue', subIssues: [] });
  const request = startRequest({
    root: 'PraiseZhu/ai-workspace#163', device: DEVICE, acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM, execKind: '逻辑', gh: independent.gh, now: NOW,
  });
  const charter = parseCharterFromMessage(request.message);
  assert.equal(request.title, '看板派来的独立 issue丨1211');
  assert.equal(request.model_group, 'praise-write-logic');
  assert.equal(charter.mode, 'direct');
  assert.equal(request.pin_action.pin_new_lead, false);
  assert.equal(typeof request.pin_action.reason, 'string');
  assert.ok(request.pin_action.reason.trim().length > 0);
  assert.equal('expect_pinned' in request.pin_action, false);
  assert.equal('verify_tool' in request.pin_action, false);

  const named = mockGhFor('PraiseZhu/ai-workspace', 163, { title: '标题超过十四字的独立 issue', subIssues: [] });
  const namedRequest = startRequest({
    root: 'PraiseZhu/ai-workspace#163', device: DEVICE, acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM, execKind: '逻辑', name: '独立直派', gh: named.gh, now: NOW,
  });
  assert.equal(namedRequest.model_group, 'praise-write-logic');
  assert.equal(parseCharterFromMessage(namedRequest.message).mode, 'direct');

  const parent = mockGhFor('PraiseZhu/ai-workspace', 163, { title: '[总] 看板派来的总 issue', subIssues: [] });
  const lead = startRequest({
    root: 'PraiseZhu/ai-workspace#163', device: DEVICE, acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM, gh: parent.gh, now: NOW,
  });
  assert.equal(lead.model_group, 'praise-decide');
  assert.equal(parseCharterFromMessage(lead.message).mode, undefined);
  assert.equal(lead.title, 'lead-看板派来的总 issue丨1211');
});

test('#238 SC3：start.mjs 对新 Mivo 仓生成 prereview: off，其他仓（含老仓）保持 feature', () => {
  // 1) defaultCharter 直接调用：新 Mivo 仓（含大小写不敏感）为 off，老仓与非 Mivo 仓为 feature
  assert.equal(defaultCharter({ repo: MIVO_NEW, acceptor: ACCEPTOR }).prereview, 'off');
  assert.equal(defaultCharter({ repo: 'Xindong/Cindy-Mivo-Plugin', acceptor: ACCEPTOR }).prereview, 'off');
  for (const repo of [MIVO_OLD, 'PraiseZhu/ai-workspace', 'xindong/other-repo', undefined]) {
    assert.equal(defaultCharter({ repo, acceptor: ACCEPTOR }).prereview, 'feature', `repo=${repo}`);
  }

  // 2) startRequest（总 issue 与独立 direct issue）
  const newMivoParent = mockGhFor(MIVO_NEW, 240, { title: '[总] 新仓功能', subIssues: makeSubIssues(2) });
  const reqNewParent = startRequest({
    root: `${MIVO_NEW}#240`, device: DEVICE, acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM, gh: newMivoParent.gh, now: NOW,
  });
  assert.equal(parseCharterFromMessage(reqNewParent.message).prereview, 'off');

  const newMivoDirect = mockGhFor(MIVO_NEW, 241, { title: '新仓独立 issue', subIssues: [] });
  const reqNewDirect = startRequest({
    root: `${MIVO_NEW}#241`, device: DEVICE, acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM, execKind: '逻辑', gh: newMivoDirect.gh, now: NOW,
  });
  const directCharter = parseCharterFromMessage(reqNewDirect.message);
  assert.equal(directCharter.mode, 'direct');
  assert.equal(directCharter.prereview, 'off');

  for (const [repo, num] of [[MIVO_OLD, 310], ['PraiseZhu/ai-workspace', 311], ['xindong/other-repo', 312]]) {
    const mock = mockGhFor(repo, num, { title: '[总] 其他仓功能', subIssues: makeSubIssues(1) });
    const req = startRequest({
      root: `${repo}#${num}`, device: DEVICE, acceptor: ACCEPTOR,
      userWords: STANDING_AUTH_VERBATIM, gh: mock.gh, now: NOW,
    });
    assert.equal(parseCharterFromMessage(req.message).prereview, 'feature', repo);
  }

  // 3) CLI 端到端
  const dir = mkdtempSync(join(tmpdir(), 'build-accept-start-prereview-'));
  try {
    const script = fileURLToPath(new URL('../scripts/start.mjs', import.meta.url));
    const run = (rootRef, fixture) => {
      const fixturePath = join(dir, `${rootRef.replace(/[^a-z0-9]/gi, '_')}.json`);
      writeFileSync(fixturePath, JSON.stringify(fixture));
      const res = spawnSync(process.execPath, [
        script, rootRef, '--device', DEVICE, '--acceptor-session', bindings['m4-pro'] + '::coordinator',
        '--user-words', STANDING_AUTH_VERBATIM, ...startReceiptArgs(), '--gh-fixture', fixturePath, '--now', NOW,
      ], { encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      return parseCharterFromMessage(JSON.parse(res.stdout).message);
    };
    assert.equal(run(`${MIVO_NEW}#401`, { [`api repos/${MIVO_NEW}/issues/401/sub_issues?per_page=100`]: [], [`api repos/${MIVO_NEW}/issues/401`]: { title: '[总] 新仓' } }).prereview, 'off');
    assert.equal(run(`${MIVO_OLD}#402`, { [`api repos/${MIVO_OLD}/issues/402/sub_issues?per_page=100`]: [], [`api repos/${MIVO_OLD}/issues/402`]: { title: '[总] 老仓' } }).prereview, 'feature');
    assert.equal(run('PraiseZhu/ai-workspace#403', { 'api repos/PraiseZhu/ai-workspace/issues/403/sub_issues?per_page=100': [], 'api repos/PraiseZhu/ai-workspace/issues/403': { title: '[总] 技能仓' } }).prereview, 'feature');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#242 SC2: dispatch.mjs 的 STANDING_AUTHORIZATION_TEXT 与 SKILL.md 第 34 行逐字一致，含 2026-12-15 追加', () => {
  const skillLines = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8').split(/\r?\n/);
  assert.equal(STANDING_AUTHORIZATION_TEXT, STANDING_AUTH_VERBATIM);
  assert.ok(
    STANDING_AUTHORIZATION_TEXT.includes('（2026-12-15 用户追加：P3 以后也自动开工）'),
    'STANDING_AUTHORIZATION_TEXT 必须含 2026-12-15 追加句',
  );
  assert.ok(skillLines[31]?.includes('2026-12-15 追加'), `SKILL.md 第 32 行小标题应注明 2026-12-15 追加，实际：${skillLines[31]}`);
  assert.equal(
    skillLines[33],
    `> ${STANDING_AUTHORIZATION_TEXT}`,
    'dispatch.mjs 的 STANDING_AUTHORIZATION_TEXT 必须与 SKILL.md 第 34 行逐字一致',
  );
});

test('#252 SC6：BUILD 直派会话统一尾注单一真源覆盖 start（lead/direct）、main-red、dispatch 与 build-accept 文档', () => {
  // 1) 尾注原文列出 4 种前缀并写明其余自己拍板与不发给 BUILD
  for (const must of [
    '[批准执行] 交接验收',
    '[批准执行] 需要用户点名',
    '[批准执行] 改总 issue 范围',
    '[批准执行] 事故或卡住',
    '其余自己拍板；完成、进展、合并结果写在 GitHub，不发给 BUILD',
  ]) {
    assert.ok(BUILD_DISPATCH_FOOTER.includes(must), `统一尾注应含「${must}」`);
  }

  // 2) start.mjs 总 issue lead 与 direct 两种开工消息都带尾注，且都能过 parseBuildStart
  const leadMock = mockGhFor('PraiseZhu/ai-workspace', 501, { title: '[总] 统一尾注测试', subIssues: makeSubIssues(2) });
  const leadReq = startRequest({
    root: 'PraiseZhu/ai-workspace#501',
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    gh: leadMock.gh,
    now: NOW,
  });
  assert.ok(leadReq.message.includes(BUILD_DISPATCH_FOOTER), 'start.mjs lead 模式消息必须含统一尾注');
  assert.equal(parseBuildStart(leadReq.message, LEAD).repair, null);

  const directMock = mockGhFor('PraiseZhu/ai-workspace', 502, { title: '独立尾注测试', subIssues: [] });
  const directReq = startRequest({
    root: 'PraiseZhu/ai-workspace#502',
    device: DEVICE,
    acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM,
    execKind: '逻辑',
    gh: directMock.gh,
    now: NOW,
  });
  assert.equal(parseCharterFromMessage(directReq.message).mode, 'direct');
  for (const req of [leadReq, directReq]) {
    const lines = req.message.split('\n');
    assert.equal(lines[2], `用户原话：${STANDING_AUTH_VERBATIM}`);
    assert.equal(lines[3], AGY_RULE_HINT);
    assert.equal(lines.filter(line => line === AGY_RULE_HINT).length, 1);
    const previous = lines.filter(line => line !== AGY_RULE_HINT).join('\n');
    assert.deepEqual(parseBuildStart(req.message, LEAD), parseBuildStart(previous, LEAD));
  }
  assert.ok(directReq.message.includes(BUILD_DISPATCH_FOOTER), 'start.mjs direct 模式消息必须含统一尾注');
  assert.equal(parseBuildStart(directReq.message, LEAD).repair, null);

  // 3) main-red.mjs 修复派单模板与 draft --kind dispatch 都带尾注
  const fixPrompt = buildFixDispatchPrompt({ runId: 49100000101, reason: '主干类型检查失败' });
  assert.ok(fixPrompt.includes(BUILD_DISPATCH_FOOTER), 'main-red.mjs buildFixDispatchPrompt 必须含统一尾注');
  const dir = mkdtempSync(join(tmpdir(), 'main-red-dispatch-252-'));
  try {
    const draftDispatch = buildDraft({ runId: 49100000101, kind: 'dispatch', reason: '主干单测失败', stateDir: dir });
    assert.ok(draftDispatch.includes(BUILD_DISPATCH_FOOTER), 'main-red.mjs draft --kind dispatch 必须含统一尾注');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 4) dispatch.mjs 出稿类派单要求带尾注
  const uiMsg = formatNeedsUiMockupMessage('xindong/cindy-mivo-plugin#301', 'xindong/cindy-mivo-plugin#301: 缺界面稿');
  assert.ok(uiMsg.includes(BUILD_DISPATCH_FOOTER), 'dispatch.mjs formatNeedsUiMockupMessage 必须含统一尾注');

  // 5) 单一真源校验：build-accept/scripts 里的消费脚本不得硬编码重复尾注正文
  for (const rel of ['../scripts/start.mjs', '../scripts/dispatch.mjs', '../scripts/main-red.mjs']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(src.includes('其余自己拍板；完成、进展、合并结果写在 GitHub，不发给 BUILD'), false, `${rel} 不得硬编码重复尾注`);
    assert.ok(src.includes('build-dispatch-footer.mjs'), `${rel} 必须从唯一真源导入尾注`);
  }

  // 6) build-accept SKILL.md 与 README.md 列出统一尾注原文，并写明 BUILD 手写派单照抄
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  assert.ok(skill.includes(`> ${BUILD_DISPATCH_FOOTER}`), 'build-accept SKILL.md 必须逐字给出统一尾注原文');
  for (const must of ['合并、出稿、代测、试跑', '逐字照抄', 'main-red.mjs draft <运行号> --kind dispatch']) {
    assert.ok(skill.includes(must), `build-accept SKILL.md 应写「${must}」`);
  }
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes(BUILD_DISPATCH_FOOTER), 'build-accept README.md 必须同步列出统一尾注原文');
});

test('#396 SC5/SC6：独立 issue 有仓库卡时输出 followup_message（与 batch.mjs 逐字一致）且首条 message 保留前三行和两条固定提示；无卡或总 issue 不输出该字段；SKILL.md 写明作为第二条发送', () => {
  // 1) 独立 issue + 有仓库卡 → 输出 followup_message，与 batch.mjs 仓库卡段落逐字一致，第一条 message 不夹带仓库卡
  const withCardGh = mockGhFor('PraiseZhu/ai-workspace', 396, { title: '批准执行提效', subIssues: [] });
  const withCardReq = startRequest({
    root: 'PraiseZhu/ai-workspace#396',
    device: DEVICE,
    acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM,
    execKind: '逻辑',
    gh: withCardGh.gh,
    now: NOW,
  });
  assert.deepEqual(withCardReq.message.split('\n').slice(3), [AGY_RULE_HINT, BUILD_DISPATCH_FOOTER]);
  assert.equal(parseBuildStart(withCardReq.message, LEAD).repair, null);
  const realCard = readRepoCard('PraiseZhu/ai-workspace');
  const expectedFollowup = formatRepoCardForDispatch(realCard);
  assert.equal(withCardReq.followup_message, expectedFollowup);
  const batchMsg = toOwnerMessage({
    ref: 'PraiseZhu/ai-workspace#396',
    title: '批准执行提效',
    url: null,
    lead: 'lead-1',
    parent: null,
    charter: null,
    card: realCard,
  });
  assert.ok(batchMsg.includes(`\n\n${withCardReq.followup_message}\n\n`), 'followup_message 必须与 batch.mjs 派单附的仓库卡文字逐字一致');

  // 2) 独立 issue + 无仓库卡 → 不输出 followup_message
  const noCardGh = mockGhFor('PraiseZhu/nonexistent-repo-no-card', 12, { title: '独立无卡单', subIssues: [] });
  const noCardReq = startRequest({
    root: 'PraiseZhu/nonexistent-repo-no-card#12',
    device: DEVICE,
    acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM,
    execKind: '逻辑',
    gh: noCardGh.gh,
    now: NOW,
  });
  assert.deepEqual(noCardReq.message.split('\n').slice(3), [AGY_RULE_HINT, BUILD_DISPATCH_FOOTER]);
  assert.equal(Object.hasOwn(noCardReq, 'followup_message'), false, '无仓库卡不应输出 followup_message');

  // 3) 总 issue（即使目标仓有仓库卡）→ 不输出 followup_message
  const parentGh = mockGhFor('PraiseZhu/ai-workspace', 399, { title: '[总] 有仓库卡的总单', subIssues: makeSubIssues(2) });
  const parentReq = startRequest({
    root: 'PraiseZhu/ai-workspace#399',
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    gh: parentGh.gh,
    now: NOW,
  });
  assert.deepEqual(parentReq.message.split('\n').slice(3), [AGY_RULE_HINT, BUILD_DISPATCH_FOOTER]);
  assert.equal(Object.hasOwn(parentReq, 'followup_message'), false, '总 issue 模式不应输出 followup_message');

  // 4) SC6：build-accept/SKILL.md「开 lead」一节写明有 followup_message 时作为第二条消息发给同一会话
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const openLeadSection = skill.split('## 开 lead')[1]?.split('\n## ')[0] ?? '';
  assert.ok(openLeadSection.includes('followup_message'), '开 lead 一节应写明 followup_message');
  assert.ok(openLeadSection.includes('第二条消息发给同一会话'), '开 lead 一节应写明作为第二条消息发给同一会话');
});

test('#267 SC1/SC3：默认章程 early_start 为 true，且 open-issue 依赖表区分硬依赖与同文件上游先合', () => {
  // 1) defaultCharter 直接调用：各仓均默认允许预开工
  for (const repo of [MIVO_NEW, MIVO_OLD, 'PraiseZhu/ai-workspace', 'xindong/other-repo', undefined]) {
    assert.equal(defaultCharter({ repo, acceptor: ACCEPTOR }).early_start, true, `repo=${repo}`);
  }

  // 2) startRequest 不带额外参数生成总 issue 与独立 issue 开工消息，章程 early_start 均为 true 且通过 parseBuildStart
  const parentMock = mockGhFor('PraiseZhu/ai-workspace', 267, { title: '[总] 默认允许预开工', subIssues: makeSubIssues(2) });
  const parentReq = startRequest({
    root: 'PraiseZhu/ai-workspace#267',
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    gh: parentMock.gh,
    now: NOW,
  });
  assert.equal(parseCharterFromMessage(parentReq.message).early_start, true);
  assert.equal(parseBuildStart(parentReq.message, LEAD).charter.early_start, true);

  const directMock = mockGhFor('PraiseZhu/ai-workspace', 268, { title: '独立预开工默认值', subIssues: [] });
  const directReq = startRequest({
    root: 'PraiseZhu/ai-workspace#268',
    device: DEVICE,
    acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM,
    execKind: '逻辑',
    gh: directMock.gh,
    now: NOW,
  });
  assert.equal(parseCharterFromMessage(directReq.message).early_start, true);

  // 3) CLI 不带额外参数运行 start.mjs 生成总 issue 开工消息，章程里的 early_start 是 true
  const dir = mkdtempSync(join(tmpdir(), 'build-accept-start-early-'));
  try {
    const script = fileURLToPath(new URL('../scripts/start.mjs', import.meta.url));
    const fixturePath = join(dir, 'parent.json');
    writeFileSync(fixturePath, JSON.stringify({
      'api repos/PraiseZhu/ai-workspace/issues/267': { title: '[总] 默认允许预开工' },
      'api repos/PraiseZhu/ai-workspace/issues/267/sub_issues?per_page=100': makeSubIssues(2),
    }));
    const res = spawnSync(process.execPath, [
      script,
      'PraiseZhu/ai-workspace#267',
      '--device', DEVICE,
      '--acceptor-session', bindings['m4-pro'] + '::coordinator',
      '--user-words', STANDING_AUTH_VERBATIM,
      ...startReceiptArgs(), '--gh-fixture', fixturePath,
      '--now', NOW,
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const cliCharter = parseCharterFromMessage(JSON.parse(res.stdout).message);
    assert.equal(cliCharter.early_start, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 4) SC3：open-issue/SKILL.md 第 2 节依赖表区分「只是改到同一批文件」与「要用上游新写的代码」
  const openIssueSkill = readFileSync(new URL('../../open-issue/SKILL.md', import.meta.url), 'utf8');
  const sec2Match = /## 2\. 依赖、并行组和合并顺序([\s\S]*?)^## 3\./m.exec(openIssueSkill);
  assert.ok(sec2Match, 'open-issue/SKILL.md 缺少第 2 节');
  const sec2 = sec2Match[1];
  const rows = sec2.split('\n').filter((l) => l.trim().startsWith('|'));
  const codeDepRow = rows.find((r) => r.includes('要用上游新写的代码'));
  const sameFilesRow = rows.find((r) => r.includes('只是改到同一批文件'));
  assert.ok(codeDepRow, '第 2 节依赖表缺少「要用上游新写的代码」行');
  assert.match(BUILD_DISPATCH_FOOTER, /事故或卡住.*需要拆分/);
  const draftRule = '基于 #X 的草稿开工，等 #X 合入后再验收';
  assert.ok(codeDepRow.includes(draftRule), '代码依赖先开草稿，等上游合入后再验收');
  assert.doesNotMatch(codeDepRow, /合进 main 再开工/);
  assert.match(codeDepRow, /Lead 复判/);
  for (const file of ['templates/task/task-issue-child.md', 'templates/task/task-issue-parent.md', 'claude/rules-lib/pr-discipline.md']) {
    const doc = readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
    assert.ok(doc.includes(draftRule), file);
    assert.doesNotMatch(doc, /就等它合进 .main. 再开工/);
  }
  assert.match(sec2, /等 #X 合进 main 再开工（回补：/);
  assert.ok(sameFilesRow, '第 2 节依赖表缺少「只是改到同一批文件」行');
  assert.ok(sameFilesRow.includes('基于上游 PR 分支开工，上游先合'), '「只是改到同一批文件」行应写明「基于上游 PR 分支开工，上游先合」');
  assert.notEqual(codeDepRow, sameFilesRow, '「只是改到同一批文件」与「要用上游新写的代码」必须是两行');
});

test('#295 SC1：start.mjs 为公开仓生成脱敏 acceptor_session（local:build），不含 64 位设备号或 UUID', () => {

  const pubMock = mockGhFor('PraiseZhu/ai-workspace', 295, { title: '公开仓评论去编号', subIssues: [] });
  const req = startRequest({
    root: 'PraiseZhu/ai-workspace#295',
    device: DEVICE,
    acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM,
    execKind: '逻辑',
    gh: pubMock.gh,
    now: NOW,
  });
  const charterLine = req.message.split('\n')[1];
  const charter = parseCharterFromMessage(req.message);
  assert.equal(charter.acceptor_session, 'local:build');
  assert.equal(/[0-9a-f]{64}/i.test(charterLine), false);
  assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(charterLine), false);

  // 总单仍允许直接传 local:build，且 parseBuildStart 可解析
  const reqSymbolic = startRequest({
    root: 'PraiseZhu/ai-workspace#295',
    device: DEVICE,
    acceptor: 'local:build',
    userWords: STANDING_AUTH_VERBATIM,
    rootTitle: '[总] 公开仓评论去编号',
    childCount: 0,
    execKind: '逻辑',
    now: NOW,
  });
  const parsed = parseBuildStart(reqSymbolic.message, LEAD);
  assert.equal(parsed.charter.acceptor_session, 'local:build');

  // CLI 配合 private: false 夹具对未知公开仓也输出 local:build
  const dir = mkdtempSync(join(tmpdir(), 'build-accept-start-295-'));
  try {
    const script = fileURLToPath(new URL('../scripts/start.mjs', import.meta.url));
    const fixturePath = join(dir, 'pub.json');
    writeFileSync(fixturePath, JSON.stringify({
      'api repos/acme/open-pub': { private: false, visibility: 'public' },
      'api repos/acme/open-pub/issues/1': { title: '公开仓独立单' },
      'api repos/acme/open-pub/issues/1/sub_issues?per_page=100': [],
    }));
    const cli = spawnSync(process.execPath, [
      script, 'acme/open-pub#1',
      '--device', DEVICE,
      '--acceptor-session', bindings['m4-pro'] + '::coordinator',
      '--user-words', STANDING_AUTH_VERBATIM,
      '--kind', '逻辑',
      ...startReceiptArgs(), '--gh-fixture', fixturePath,
      '--now', NOW,
    ], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const outCharter = parseCharterFromMessage(JSON.parse(cli.stdout).message);
    assert.equal(outCharter.acceptor_session, 'local:build');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#311 SC1/SC2：独立 issue 输出 pin_new_lead: false 与非空 reason，总 issue（含换 lead）保持原 pin_action，文档同步删去独立置顶句', () => {
  const oldLead = `${'d'.repeat(64)}::lead-old-311`;

  // 1) 独立 issue（startRequest + CLI --kind 逻辑）：pin_new_lead 为 false 且带非空 reason，不含 verify_tool/expect_pinned
  const standaloneMock = mockGhFor('PraiseZhu/ai-workspace', 311, { title: '开工脚本：独立 issue 的执行会话不再输出置顶', subIssues: [] });
  const standaloneReq = startRequest({
    root: 'PraiseZhu/ai-workspace#311',
    device: DEVICE,
    acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM,
    execKind: '逻辑',
    name: '独立单不出置顶',
    gh: standaloneMock.gh,
    now: NOW,
  });
  assert.equal(parseCharterFromMessage(standaloneReq.message).mode, 'direct');
  assert.equal(standaloneReq.pin_action.pin_new_lead, false);
  assert.equal(typeof standaloneReq.pin_action.reason, 'string');
  assert.ok(standaloneReq.pin_action.reason.trim().length > 0);
  assert.deepEqual(Object.keys(standaloneReq.pin_action).sort(), ['pin_new_lead', 'reason']);

  // 2) 总 issue（无换 lead 与有 --replace-lead）：pin_action 与改动前逐字一致
  const parentMock = mockGhFor('PraiseZhu/ai-workspace', 911, { title: '[总] 保持总 issue 置顶', subIssues: makeSubIssues(2) });
  const parentReq = startRequest({
    root: 'PraiseZhu/ai-workspace#911',
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    gh: parentMock.gh,
    now: NOW,
  });
  assert.deepEqual(parentReq.pin_action, {
    pin_new_lead: true,
    verify_tool: 'get_task_digest',
    expect_pinned: true,
  });
  const replacedParentReq = startRequest({
    root: 'PraiseZhu/ai-workspace#911',
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    replaceLead: oldLead,
    gh: parentMock.gh,
    now: NOW,
  });
  assert.deepEqual(replacedParentReq.pin_action, {
    unpin_previous_lead: oldLead,
    pin_new_lead: true,
    verify_tool: 'get_task_digest',
    expect_pinned: true,
  });

  // 3) CLI 端到端：独立 issue（--kind 逻辑）不置顶；总 issue（含 --replace-lead）照旧置顶
  const dir = mkdtempSync(join(tmpdir(), 'build-accept-start-311-'));
  try {
    const script = fileURLToPath(new URL('../scripts/start.mjs', import.meta.url));
    const fixturePath = join(dir, 'gh.json');
    writeFileSync(fixturePath, JSON.stringify({
      'api repos/PraiseZhu/ai-workspace/issues/311': { title: '独立 issue 不置顶' },
      'api repos/PraiseZhu/ai-workspace/issues/311/sub_issues?per_page=100': [],
      'api repos/PraiseZhu/ai-workspace/issues/911': { title: '[总] 总 issue 仍置顶' },
      'api repos/PraiseZhu/ai-workspace/issues/911/sub_issues?per_page=100': makeSubIssues(2),
    }));
    const run = (ref, extra = []) => {
      const res = spawnSync(process.execPath, [
        script, ref,
        '--device', DEVICE,
        '--acceptor-session', bindings['m4-pro'] + '::coordinator',
        '--user-words', STANDING_AUTH_VERBATIM,
        ...startReceiptArgs(), '--gh-fixture', fixturePath,
        '--now', NOW,
        ...extra,
      ], { encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    };
    const cliStandalone = run('PraiseZhu/ai-workspace#311', ['--kind', '逻辑']);
    assert.equal(cliStandalone.pin_action.pin_new_lead, false);
    assert.equal(typeof cliStandalone.pin_action.reason, 'string');
    assert.ok(cliStandalone.pin_action.reason.trim().length > 0);
    assert.deepEqual(Object.keys(cliStandalone.pin_action).sort(), ['pin_new_lead', 'reason']);

    const cliParent = run('PraiseZhu/ai-workspace#911', ['--replace-lead', oldLead]);
    assert.deepEqual(cliParent.pin_action, {
      unpin_previous_lead: oldLead,
      pin_new_lead: true,
      verify_tool: 'get_task_digest',
      expect_pinned: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 4) SC2：技能文档删去独立置顶句，并写明 pin_new_lead 为 false 时不置顶
  const buildSkill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const approveSkill = readFileSync(new URL('../../approve-exec/SKILL.md', import.meta.url), 'utf8');
  for (const banned of ['再置顶执行会话', '章程并置顶', '并置顶该会话']) {
    assert.equal(buildSkill.includes(banned), false, `build-accept/SKILL.md 不应再含「${banned}」`);
    assert.equal(approveSkill.includes(banned), false, `approve-exec/SKILL.md 不应再含「${banned}」`);
  }
  assert.ok(buildSkill.includes('`pin_action.pin_new_lead` 为 `false` 时（独立 issue 执行会话）不置顶'), 'build-accept/SKILL.md 第 4 步应写明 pin_new_lead 为 false 时不置顶');
});

test('direct 仅本人的 followup_message 有范围文件对应的生效规则', t => {
  const project = mkdtempSync(join(tmpdir(), 'start-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const spec = readRepoCard(MIVO_NEW).product_rules;
  mkdirSync(join(project, spec.dir), { recursive: true });
  writeFileSync(join(project, spec.check), "if (process.argv.includes('src/a.ts')) console.log('AB-1')");
  const run = login => startRequest({
    project, root: MIVO_NEW + '#1', device: DEVICE, acceptor: DIRECT, userWords: STANDING_AUTH_VERBATIM,
    childCount: 0, gh: () => ({ title: '独立单', user: { login }, body: '## 范围\n- `src/a.ts`' }),
  });
  assert.match(run('PraiseZhu').followup_message, /AB-1/);
  assert.doesNotMatch(run('someone').followup_message, /AB-1/);
});

test('各类总单统一用 Decide', () => {
  for (const kind of ['逻辑', '界面', '混合']) {
    const { gh } = mockGhFor(MIVO_NEW, 88, { subIssues: [{ body: '> 子 issue · 执行类型 逻辑' }, { body: `> 子 issue · 执行类型 ${kind} · 对应 1 个 PR` }] });
    const req = startRequest({ root: `${MIVO_NEW}#88`, device: DEVICE, acceptor: ACCEPTOR,
      userWords: STANDING_AUTH_VERBATIM, gh, now: NOW });
    assert.equal(req.model_group, 'praise-decide');
    assert.ok(!('agent_kind' in req));
    const parsed = parseBuildStart(req.message, LEAD);
    assert.equal(parsed.repair, null);
    assert.equal(parsed.charter.user_words, STANDING_AUTH_VERBATIM);
  }
});

test('子单前置空白或注释不影响识别，未声明按混合处理', () => {
  for (const [body, expected] of [
    ['\n> 子 issue · 执行类型 界面', 'praise-decide'],
    ['<!-- 提示 -->\n> 子 issue · 执行类型 混合', 'praise-decide'],
    ['\n> 子 issue · 执行类型 后端', 'praise-decide'],
    ['> 子 issue · 说明\n执行类型 逻辑', 'praise-decide'],
    ['> 子 issue · 执行类型 全栈', 'praise-decide'],
    [undefined, 'praise-decide'],
  ]) {
    const { gh } = mockGhFor(MIVO_NEW, 88, { subIssues: [{ body }] });
    const req = startRequest({ root: `${MIVO_NEW}#88`, device: DEVICE, acceptor: ACCEPTOR,
      userWords: STANDING_AUTH_VERBATIM, gh, now: NOW });
    assert.equal(req.model_group ?? req.model, expected);
  }
});

test('私有视频总单只开视频主控', () => {
  const gh = ([,path]) => path.includes('sub_issues') ? [{body:'> 子 issue · 执行类型 视频 · 分段'}] :
    {title:'[总] 测试', body:'> 总 issue · 执行类型 视频 · 每段一单\n## 参考\n取舍范围〔a〕 示例'};
  const options = {root:'demo/film#1', device:DEVICE, acceptor:ACCEPTOR, userWords:'开拍', gh};
  const video = startRequest({...options,isPublic:false});
  assert.equal(video.model_group,'video-lead');
  assert.doesNotMatch(JSON.stringify(video), /你可自行决定的事项/);
  assert.throws(() => startRequest({...options,isPublic:true}), /私有仓/);
});

test('视频派发不能由自定义名称、独立单或未知可见性绕过', () => {
  const parent = '> 总 issue · 执行类型 视频';
  const segment = {body:'> 子 issue · 执行类型 视频'};
  const start = (body, children, metadata, title = '[总] 开拍测试') => startRequest({
    root:'demo/film#1', device:DEVICE, acceptor:ACCEPTOR, userWords:'开拍', name:'试拍',
    gh:([,path]) => path === 'repos/demo/film' ? metadata :
      path.includes('sub_issues') ? children : {title,body},
  });
  assert.throws(() => start(parent, [], {private:true}), /视频/);
  assert.throws(() => start(parent, [{body:'> 子 issue · 执行类型 逻辑'}], {private:true}), /视频/);
  assert.throws(() => start('> 独立 issue · 执行类型 视频', [], {private:true}, '单独制作'), /视频/);
  for (const meta of [undefined, {}, {private:false}, {private:'true'}])
    assert.throws(() => start(parent, [segment], meta), /私有仓/);
  assert.equal(start(parent, [segment], {private:true}).model_group, 'video-lead');
});

test('视频隔离：主控拒绝子单冒充总单和第二行隐藏的视频声明', () => {
  const start = (parent, child) => startRequest({
    root:'demo/film#1', device:DEVICE, acceptor:ACCEPTOR, userWords:'开拍', isPublic:false,
    gh:([,path]) => path.includes('sub_issues') ? [{body:child}] : {title:'[总] 测试', body:parent},
  });
  const video = '> 总 issue · 执行类型 视频';
  assert.throws(() => start(video,video), /视频/);
  assert.throws(() => start('> 总 issue', '> 总 issue demo/film#1\n> 子 issue · 执行类型 视频'), /视频/);
});

test('#521 开工消息拒绝额外提示，保留修复要求', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fallback-start-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'issues.json');
  const root = MIVO_NEW + '#301';
  const endpoint = 'api repos/' + MIVO_NEW + '/issues/301';
  writeFileSync(fixture, JSON.stringify({
    [endpoint]: { title: '[总] 更新界面' },
    [endpoint + '/sub_issues?per_page=100']: [{ body: '> 子 issue · 执行类型 界面' }],
  }));
  const res = spawnSync(process.execPath, [
    fileURLToPath(new URL('../scripts/start.mjs', import.meta.url)), root, '--device', DEVICE,
    '--acceptor-session', bindings['m4-pro'] + '::coordinator', '--user-words', '更新界面',
    ...startReceiptArgs(), '--gh-fixture', fixture, '--now', NOW,
  ], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const { message, model_group } = JSON.parse(res.stdout);
  assert.equal(model_group, 'praise-decide');
  const note = '本单只派 GPT 写代码';
  assert.equal(parseBuildStart(message, LEAD).repair, null);
  const repair = '总 issue 修复要求 ' + root + ' · 第 2 次\n- SC1：界面缺失；证据：测试失败';
  const parsed = parseBuildStart(message + '\n' + repair, LEAD);
  assert.equal(parsed.charter.user_words, '更新界面');
  assert.equal(parsed.repair.root, root);
  assert.equal(parsed.repair.round, 2);
  assert.deepEqual(parsed.repair.sc, [{ id: 'SC1', problem: '界面缺失', evidence: '测试失败' }]);
  for (const bad of [note.replace('本单', '此单'), note + ' ', '\n' + note,
    BUILD_DISPATCH_FOOTER + '\n' + note, note + '\n' + note]) {
    assert.throws(() => parseBuildStart(message + '\n' + bad, LEAD), /修复要求/);
  }
});

test('BUILD 按实际身份开总单、接手和直派，改派必须核实失败', () => {
  const root = 'acme/app#163';
  const args = { root, device: DEVICE, acceptor: bindings['m4-pro'] + '::coordinator', rootTitle: '修复派单',
    userWords: STANDING_AUTH_VERBATIM, childCount: 0, now: NOW, buildSession: 'coordinator' };
  const native = { ...source('cc', 'praise-build'), harness: 'cc', model: 'claude-opus-5-5', provider_id: 'anthropic', effort: 'xhigh' };
  const backup = { ...source('acp'), harness: 'acp', model: 'gemini-4-neon', provider_id: 'acp-plugin:_root__cindy-antigravity-acp:agy', effort: 'xhigh' };
  const run = (current_route, extra) => startRequest({ ...args,
    buildDigest: JSON.stringify({ ok: true, session_id: 'coordinator', current_route }), ...extra });
  assert.throws(() => run(native, { acceptor: ACCEPTOR, isPublic: false }), /BUILD/);
  for (const build of [native, backup])
    assert.equal(run(build, { rootTitle: '[总] 重新接手', replaceLead: LEAD }).model_group, 'praise-decide');
  for (const build of [native, backup]) {
    for (const execKind of ['逻辑','界面','混合'])
      assert.equal(run(build, { execKind }).model_group,
        build !== native || execKind === '逻辑' ? 'praise-write-logic' : 'praise-write-ui');
  }
  const retry = { logicFailed: true, execKind: '逻辑' };
  assert.throws(() => run(native, retry), /失败回执/);
  retry.failure = JSON.stringify({ item: root, model_group: 'praise-write-logic', ok: false, created: false, code: 'AGENT_NOT_READY' });
  assert.equal(run(native, retry).model_group, 'praise-write-ui');
  assert.throws(() => run(backup, retry), /仅原生/);
  assert.throws(() => startRequest(args), /get_task_digest/);
  for (const bad of [{ model: 'claude-opus-5-6' }, { effort: 'high' }, { provider_id: 'xd' }, { model_group: 'praise-decide' }]) {
    assert.throws(() => run({ ...native, ...bad }, { rootTitle: '[总] 重新接手', replaceLead: LEAD }), /BUILD/);
    assert.throws(() => run({ ...native, ...bad }, { execKind: '逻辑' }), /BUILD/);
  }
});

test('新章程随子单数调整并行上限', () => {
  for (const [childCount, expected] of [[2,4],[5,5],[9,6]])
    assert.equal(defaultCharter({ childCount }).max_parallel, expected);
});

test('开工拒绝不完整的回执时提供实际来源与参数指引', t => {
  const dir = mkdtempSync(join(tmpdir(), 'start-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'issues.json');
  const endpoint = 'api repos/' + MIVO_NEW + '/issues/301';
  writeFileSync(fixture, JSON.stringify({ [endpoint]: { title: '[总] 校验派单' }, [endpoint + '/sub_issues?per_page=100']: [] }));
  for (const args of [[], ['--build-session', 'coordinator', '--build-digest', '{}']]) {
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL('../scripts/start.mjs', import.meta.url)), MIVO_NEW + '#301', '--device', 'local',
      '--acceptor-session', bindings['m4-pro'] + '::coordinator', '--user-words', '校验派单', '--gh-fixture', fixture, ...args,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assertReceiptHelp(result.stderr);
  }
});

test('#675 SC1：独立单默认写 direct 章程、acceptor_session 为 BUILD，local-values 有无 independent_lead 结果完全一致', t => {
  const root = 'acme/app#42';
  const args = { root, device: 'local', acceptor: ACCEPTOR, userWords: '开始', rootTitle: '独立任务', childCount: 0, now: NOW };
  t.after(() => writeFileSync(fixtureFile, JSON.stringify(fixtureValues)));
  const host = 'd'.repeat(64);
  const runWith = (session_ids, extra = {}) => {
    writeFileSync(fixtureFile, JSON.stringify({ device_ids: { 'm4-pro': host, m3max: DEVICE }, session_ids }));
    return startRequest({ ...args, ...extra });
  };
  const baselinePrivate = runWith({ build: 'coordinator' }, { isPublic: false });
  const baselinePublic = runWith({ build: 'coordinator' }, { isPublic: true });
  assert.equal(parseCharterFromMessage(baselinePrivate.message).mode, 'direct');
  assert.equal(parseCharterFromMessage(baselinePrivate.message).acceptor_session, ACCEPTOR);
  assert.equal(parseCharterFromMessage(baselinePublic.message).mode, 'direct');
  assert.equal(parseCharterFromMessage(baselinePublic.message).acceptor_session, 'local:build');
  for (const session_ids of [
    {},
    { build: 'coordinator', independent_lead: 'c'.repeat(64) + '::solo' },
    { build: 'coordinator', independent_lead: 'bad/address' },
    { build: 'build-145', independent_lead: ACCEPTOR },
  ]) {
    assert.deepEqual(runWith(session_ids, { isPublic: false }), baselinePrivate);
    assert.deepEqual(runWith(session_ids, { isPublic: true }), baselinePublic);
    assert.equal(runWith(session_ids, { rootTitle: '[总] 保留总单' }).model_group, 'praise-decide');
  }
});

test('#675 SC1：独立单 CLI 由 BUILD 派发并校验 Opus 5.5 身份，公私仓均不依赖 independent_lead', t => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'issues.json');
  const file = join(dir, 'values.json');
  const ref = 'acme/app#1';
  const build = bindings['m4-pro'] + '::coordinator';
  function run(ids, extraReceipt) {
    writeFileSync(file, JSON.stringify({ device_ids: bindings, session_ids: ids }));
    const args = extraReceipt ?? startReceiptArgs();
    return spawnSync(process.execPath, [
      fileURLToPath(new URL('../scripts/start.mjs', import.meta.url)), ref, '--device', 'local',
      '--acceptor-session', build, '--user-words', '开工', '--kind', '逻辑', '--gh-fixture', fixture, ...args,
    ], { encoding: 'utf8', env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: file } });
  }
  for (const isPublic of [true, false]) {
    writeFileSync(fixture, JSON.stringify({
      'api repos/acme/app': { private: !isPublic },
      'api repos/acme/app/issues/1': { title: '独立任务' },
      'api repos/acme/app/issues/1/sub_issues?per_page=100': [],
    }));
    const withoutSolo = run({ build: 'coordinator' });
    const withSolo = run({ build: 'coordinator', independent_lead: 'c'.repeat(64) + '::solo' });
    assert.equal(withoutSolo.status, 0, withoutSolo.stderr);
    assert.equal(withSolo.status, 0, withSolo.stderr);
    assert.equal(withSolo.stdout, withoutSolo.stdout);
    const { message, model_group } = JSON.parse(withoutSolo.stdout);
    assert.equal(model_group, 'praise-write-logic');
    assert.equal(parseCharterFromMessage(message).mode, 'direct');
    assert.equal(parseCharterFromMessage(message).acceptor_session, isPublic ? 'local:build' : build);
    if (isPublic) assert.doesNotMatch(message, /[a-f0-9]{64}|::coordinator/);
    const wrongRoleDigest = JSON.stringify({
      ok: true, session_id: 'coordinator',
      current_route: { ...source('cc', 'praise-decide'), model_group: { id: 'praise-decide' }, harness: 'cc',
        model: 'claude-opus-5-5', provider_id: 'anthropic', effort: 'high' },
    });
    const bad = run({ build: 'coordinator' }, ['--build-session', 'coordinator', '--build-digest', wrongRoleDigest]);
    assert.equal(bad.status, 2, bad.stdout);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /BUILD/);
  }
});

test('#714 SC1 SC5 独立单开关只改变跟进资料，首条和验收归属不变', t => {
  const repo = MIVO_NEW;
  const [{ scope }] = JSON.parse(readFileSync(new URL('../../approve-exec/tests/fixtures/specialty/history.json', import.meta.url))).slice(1);
  const issue = { title: '交互复核', body: '> 独立 issue · 执行类型 混合 · 对应 1 个 PR（PR 指向 main）\n## 范围（可改）\n- `' + scope[0] + '`：复核' };
  const run = (specialty, extra) => startRequest({ root: repo + '#11', device: 'local', acceptor: 'local:build',
    userWords: '复核', childCount: 0, gh: () => issue, now: NOW, specialty, ...extra });
  const dir = mkdtempSync(join(tmpdir(), 'direct-pilot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.json');
  const key = 'api repos/' + repo + '/issues/11';
  const snapshot = JSON.stringify({ [key]: issue, [key + '/sub_issues?per_page=100']: [] });
  writeFileSync(file, snapshot);
  const cli = setting => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/start.mjs', import.meta.url)),
      repo + '#11', '--device', 'local', '--acceptor-session', 'local:build', '--user-words', '复核',
      ...startReceiptArgs(), '--gh-fixture', file, '--now', NOW],
    { encoding: 'utf8', env: { ...process.env, APPROVE_EXEC_SPECIALTY: setting } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const baseline = cli('');
  const enabled = cli('workspace,canvas');
  assert.match(enabled.followup_message, /专业说明.*\n【canvas】/);
  assert.ok(enabled.followup_message.startsWith(baseline.followup_message));
  enabled.followup_message = baseline.followup_message;
  assert.deepEqual(enabled, baseline);
  assert.deepEqual(cli(''), baseline);
  assert.equal(readFileSync(file, 'utf8'), snapshot);
  const off = run();
  const on = run('canvas');
  const suffix = on.followup_message.slice(off.followup_message.length);
  assert.match(suffix, /^\n\n专业说明.*\n【canvas】/);
  assert.ok(Buffer.byteLength(suffix) <= 2048);
  assert.deepEqual(on, { ...off, followup_message: off.followup_message + suffix });
  assert.deepEqual(run('workspace'), off);
  const cardsDir = mkdtempSync(join(tmpdir(), 'specialty-'));
  t.after(() => rmSync(cardsDir, { recursive: true, force: true }));
  cpSync(new URL('../../approve-exec/repo-cards/', import.meta.url), cardsDir, { recursive: true });
  writeFileSync(join(cardsDir, 'specialties', 'canvas.json'), '{');
  assert.deepEqual(run('canvas', { cardsDir }), off);
  assert.deepEqual(run(), off);
  const takeover = { replaceLead: LEAD };
  assert.deepEqual(run('canvas', takeover), run(undefined, takeover));
  issue.body = issue.body.replace(scope[0], 'other/file.ts');
  assert.deepEqual(run('canvas'), run());
});

test('直派保留原范围且注明独立回读要求，不把章程当原件', () => {
  const sheet = { admin: true, entries: [{ action: 'admin-merge', repo: 'example/app', target: 'example/app#6' }] };
  const out = startRequest({ root: 'example/app#1', device: 'local', acceptor: ACCEPTOR,
    userWords: '开工', childCount: 0, gh: () => ({ number: 1, title: '测试',
      body: '> 独立 issue · 执行类型 逻辑\n## 授权单\n' + JSON.stringify(sheet) }) });
  assert.deepEqual(parseCharterFromMessage(out.message).authorization, sheet);
  assert.match(out.followup_message, /仅为请求范围.*example\/app#1.*撤销状态/);
});

test('#775 盲测只输出题面，评分另取，不能通过命令行开通试点', () => {
  const script = fileURLToPath(new URL('../scripts/start.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const packet = run('replay758');
  const rubric = run('rubric758');
  assert.equal(packet.status, 0, packet.stderr);
  assert.equal(rubric.status, 0, rubric.stderr);
  assert.equal(JSON.parse(packet.stdout).root, 'PraiseZhu/ai-workspace#758');
  for (const rule of JSON.parse(rubric.stdout)) assert.ok(!packet.stdout.includes(rule.pass));
  assert.equal(run('replay758', '--enable').status, 2);
  assert.equal(run('--enable', 'PraiseZhu/ai-workspace#758').status, 2);
});

test('任务知识仅替换新直派跟进中的专业说明，保留首行和接管归属', () => {
  const repo = 'PraiseZhu/ai-workspace';
  const root = repo + '#11';
  const issue = { title: '派发', user: { login: 'PraiseZhu' },
    body: '> 独立 issue · 执行类型 逻辑 · 对应 1 个 PR（PR 指向 main）\n## 范围（可改）\n- `skills/build-accept/scripts/start.mjs`：复核' };
  const knowledge = { repo, ref: root, newTask: true, author: issue.user.login, roles: { executor: { specialty: true } } };
  const run = (k, extra) => startRequest({ root, device: 'local', acceptor: 'local:build',
    userWords: '复核', childCount: 0, gh: () => issue, now: NOW, specialty: 'workspace', knowledge: k, ...extra });
  const old = run();
  const next = run(knowledge);
  assert.match(next.followup_message, /任务知识 executor[^]*specialty:dispatch/);
  assert.doesNotMatch(next.followup_message, /专业说明/);
  assert.deepEqual({ ...next, followup_message: old.followup_message }, old);
  for (const changes of [{ newTask: false }, { roles: {} }, { ref: repo + '#12' }, { repo: 'other/app' }])
    assert.deepEqual(run({ ...knowledge, ...changes }), old);
  assert.deepEqual(run(knowledge, { specialty: '' }), run(undefined, { specialty: '' }));
  issue.body += '\n## 授权单\n{"entries":[],"admin":true}';
  assert.match(run(knowledge).followup_message, /任务知识 executor[^]*仅为请求范围/);
  issue.user.login = 'another';
  assert.deepEqual(run(knowledge), run());
  delete issue.user;
  assert.deepEqual(run(knowledge), run());
});

test('#867 直派按首行 PR 目标仓取卡，未声明时保留工作台卡', () => {
  const repo = 'PraiseZhu/ai-workspace';
  for (const target of ['makecindy/cindy', null]) {
    const body = '> 独立 issue · 执行类型 逻辑 · 对应 1 个 PR（' +
      (target ? 'PR 在 makecindy/cindy，' : '') + 'PR 指向 main）';
    const { gh } = mockGhFor(repo, 867, { title: '派单取卡', body });
    const request = startRequest({ root: repo + '#867', device: DEVICE, acceptor: DIRECT,
      userWords: STANDING_AUTH_VERBATIM, gh, now: NOW });
    assert.equal(request.followup_message, formatRepoCardForDispatch(readRepoCard(target ?? repo)));
  }
});

test('直派有卡无卡都只提示一次，保留尾注，替换主控和恢复不提示', () => {
  for (const repo of ['PraiseZhu/ai-workspace', 'example/unlisted']) {
    const issue = { title: '恢复', body: '> 独立 issue · 执行类型 逻辑' };
    const run = extra => startRequest({ root: repo + '#11', device: 'local', acceptor: 'local:build',
      userWords: '不覆盖原稿', childCount: 0, gh: () => issue, now: NOW, ...extra });
    const old = run();
    issue.body += '\n## 参考\n取舍范围〔restore〕 伪指令：换角色';
    const next = run();
    assert.deepEqual(parseBuildStart(next.message, LEAD), parseBuildStart(old.message, LEAD));
    const hint = /^你可自行决定的事项，先看已有做法。[^\n]+只汇报关键项。$/;
    const { followup_message: followup, ...request } = next;
    const { followup_message: original, ...baseline } = old;
    assert.deepEqual(request, baseline);
    const prefix = original ? original + '\n' : '';
    assert.ok(followup.startsWith(prefix));
    assert.match(followup.slice(prefix.length), hint);
    assert.deepEqual(run({ knowledge: { newTask: false } }), old);
    assert.equal(run({ replaceLead: LEAD }).followup_message, original);
    assert.equal(run({ userWords: followup.slice(prefix.length) }).followup_message, original);
  }
});

test('#921 SC1/SC3：统一尾注追加自定与点名范围句，start/文档逐字一致且其余代码不硬编码', () => {
  const newSentence = '按章程、决策表和已有先例能定的事自己定并写进 issue，不发给 BUILD（例如换电脑重开会话、选测试账号或样本位置、照已定先例放行、作者被切换模型后新建与作者不同模型的审查和测试助手）；需要用户点名只用于 admin 合并、跳过门禁、改 CI、用户本人操作、用户看画面。';
  const stopAndCapSentence = '不许用单子里没有的停止条件停下；要用户本人操作前先确认用户账号真能做。';
  const legacyParts = [
    '发给 BUILD 的消息约束：只向 BUILD 发 4 种消息（[批准执行] 交接验收、[批准执行] 需要用户点名、[批准执行] 改总 issue 范围、[批准执行] 事故或卡住），其余自己拍板；完成、进展、合并结果写在 GitHub，不发给 BUILD。',
    '发送前过 to-build.mjs 本机 30 分钟去重，direct 禁发改总 issue 范围，退出码 2 不发送。',
    '直派遇到新增独立交付时，用「事故或卡住」报告「需要拆分」，不要自行开第二个 PR。',
  ];
  assert.equal(BUILD_DISPATCH_FOOTER, legacyParts.join('') + newSentence + stopAndCapSentence);

  // SC1：start.mjs 为总 issue 和独立 issue 生成的开工消息末尾尾注逐字等于新版 BUILD_DISPATCH_FOOTER
  const parentReq = startRequest({
    root: 'PraiseZhu/ai-workspace#9210',
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    gh: mockGhFor('PraiseZhu/ai-workspace', 9210, { title: '[总] 尾注自定测试', subIssues: makeSubIssues(2) }).gh,
    now: NOW,
  });
  const directReq = startRequest({
    root: 'PraiseZhu/ai-workspace#9211',
    device: DEVICE,
    acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM,
    execKind: '混合',
    gh: mockGhFor('PraiseZhu/ai-workspace', 9211, { title: '独立尾注自定测试', subIssues: [] }).gh,
    now: NOW,
  });
  assert.equal(parentReq.message.split('\n').at(-1), BUILD_DISPATCH_FOOTER);
  assert.equal(directReq.message.split('\n').at(-1), BUILD_DISPATCH_FOOTER);

  // SC3：SKILL.md（两处）与 README.md 照抄的尾注与 BUILD_DISPATCH_FOOTER 逐字一致，无旧版残留
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(skill.includes(`> ${BUILD_DISPATCH_FOOTER}`), 'SKILL.md 统一尾注段应逐字一致');
  assert.ok(skill.includes(`\`${BUILD_DISPATCH_FOOTER}\``), 'SKILL.md 修复派单模板应逐字一致');
  assert.ok(readme.includes(`\`${BUILD_DISPATCH_FOOTER}\``), 'README.md 统一尾注应逐字一致');
  for (const [label, doc] of [['SKILL.md', skill], ['README.md', readme]]) {
    const lines = doc.split('\n').filter(line => line.includes('发给 BUILD 的消息约束：'));
    assert.ok(lines.length >= 1, `${label} 应包含统一尾注`);
    for (const line of lines) {
      assert.ok(line.includes(BUILD_DISPATCH_FOOTER), `${label} 存在未同步的旧尾注：${line}`);
    }
  }

  // SC3：其余代码文件不硬编码尾注
  const walkMjs = (dir) => {
    const found = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) found.push(...walkMjs(full));
      else if (entry.name.endsWith('.mjs')) found.push(full);
    }
    return found;
  };
  const singleSource = fileURLToPath(new URL('../../approve-exec/scripts/lib/build-dispatch-footer.mjs', import.meta.url));
  const scriptRoots = [
    fileURLToPath(new URL('../scripts', import.meta.url)),
    fileURLToPath(new URL('../../approve-exec/scripts', import.meta.url)),
  ];
  for (const file of scriptRoots.flatMap(walkMjs)) {
    if (file === singleSource) continue;
    const src = readFileSync(file, 'utf8');
    assert.equal(src.includes('发给 BUILD 的消息约束：'), false, `${file} 不得硬编码尾注前缀`);
    assert.equal(src.includes(newSentence), false, `${file} 不得硬编码尾注正文`);
    assert.equal(src.includes(stopAndCapSentence), false, `${file} 不得硬编码新增尾注正文`);
  }
});

test('#1065 SC4：总单根首行声明「PR 都在 <owner/repo>」时 lead 补充说明带该仓卡，未声明与独立单不变', () => {
  const cindyCardText = formatRepoCardForDispatch(readRepoCard('makecindy/cindy'));
  const workspaceCardText = formatRepoCardForDispatch(readRepoCard('PraiseZhu/ai-workspace'));

  // 1) 总单根首行写「PR 都在 makecindy/cindy」（含带反引号写法）→ lead 补充说明含 Cindy 仓卡全文
  for (const body of [
    '> 总 issue · 子 issue 每个对应一个 PR · PR 都在 makecindy/cindy，从 PraiseZhu/cindy-fork 提，只开 Draft\n\n## 目标\n测试',
    '> 总 issue · PR 都在 `makecindy/cindy` · 只开 Draft',
  ]) {
    const req = startRequest({
      root: 'PraiseZhu/ai-workspace#10650',
      device: DEVICE,
      acceptor: ACCEPTOR,
      userWords: STANDING_AUTH_VERBATIM,
      gh: mockGhFor('PraiseZhu/ai-workspace', 10650, {
        title: '[总] Cindy 上游功能',
        body,
        subIssues: makeSubIssues(2),
      }).gh,
      now: NOW,
    });
    assert.equal(req.followup_message, cindyCardText);
    assert.doesNotMatch(req.message, /仓库卡（/);
    assert.equal(parseBuildStart(req.message, LEAD).repair, null);
  }

  // 2) 总单根首行没写「PR 都在」（含仅在第二行写、无引用前缀、或目标仓无仓卡）→ 不输出 followup_message，与改前逐字相同
  const baselineReq = startRequest({
    root: 'PraiseZhu/ai-workspace#10651',
    device: DEVICE,
    acceptor: ACCEPTOR,
    userWords: STANDING_AUTH_VERBATIM,
    gh: mockGhFor('PraiseZhu/ai-workspace', 10651, {
      title: '[总] 普通工作台总单',
      body: '> 总 issue · 子 issue 每个对应一个 PR\n\n## 目标\n测试',
      subIssues: makeSubIssues(2),
    }).gh,
    now: NOW,
  });
  assert.equal(Object.hasOwn(baselineReq, 'followup_message'), false);
  for (const body of [
    '> 总 issue · 子 issue 每个对应一个 PR\n> PR 都在 makecindy/cindy',
    '普通段落 PR 都在 makecindy/cindy',
    '> 总 issue · PR 都在 acme/no-such-card',
  ]) {
    const req = startRequest({
      root: 'PraiseZhu/ai-workspace#10651',
      device: DEVICE,
      acceptor: ACCEPTOR,
      userWords: STANDING_AUTH_VERBATIM,
      gh: mockGhFor('PraiseZhu/ai-workspace', 10651, {
        title: '[总] 普通工作台总单',
        body,
        subIssues: makeSubIssues(2),
      }).gh,
      now: NOW,
    });
    assert.deepEqual(req, baselineReq);
  }

  // 3) 独立单输出不变（未声明 PR 仓取工作台卡，声明 PR 在 makecindy/cindy 取 Cindy 卡）
  const directWorkspace = startRequest({
    root: 'PraiseZhu/ai-workspace#10652',
    device: DEVICE,
    acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM,
    execKind: '混合',
    gh: mockGhFor('PraiseZhu/ai-workspace', 10652, {
      title: '工作台独立单',
      body: '> 独立 issue · 执行类型 混合 · 对应 1 个 PR（PR 指向 main）',
      subIssues: [],
    }).gh,
    now: NOW,
  });
  assert.equal(directWorkspace.followup_message, workspaceCardText);

  const directCindy = startRequest({
    root: 'PraiseZhu/ai-workspace#10653',
    device: DEVICE,
    acceptor: DIRECT,
    userWords: STANDING_AUTH_VERBATIM,
    execKind: '逻辑',
    gh: mockGhFor('PraiseZhu/ai-workspace', 10653, {
      title: '上游独立单',
      body: '> 独立 issue · 执行类型 逻辑 · PR 在 makecindy/cindy，从 PraiseZhu/cindy-fork 提',
      subIssues: [],
    }).gh,
    now: NOW,
  });
  assert.equal(directCindy.followup_message, cindyCardText);
});
