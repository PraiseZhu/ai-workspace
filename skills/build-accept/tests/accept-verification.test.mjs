import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  apply,
  CLOSEOUT_STEPS,
  inspect,
  waiveManual,
} from '../scripts/accept.mjs';
import {
  VERIFICATION_SCHEMA,
  checkVersionFreshness,
  deduplicateEvidenceRecords,
  evaluateVerificationBundle,
  formatHandoffVerificationMarker,
  formatVerdictVerificationMarker,
  normalizeVerificationRecord,
  parseHandoffVerification,
  parseVerdictVerification,
  sanitizeVerificationPayload,
  summarizeByActor,
  validateCorrection,
} from '../scripts/lib/verification.mjs';

const ROOT = 'xindong/example#724';
const ROOT_PATH = 'repos/xindong/example/issues/724';
const CHILD_PATH = 'repos/xindong/example/issues/725';
const PULL_PATH = 'repos/xindong/example/pulls/726';
const PR_REF = 'xindong/example#726';
const REPO_URL = 'https://api.github.com/repos/xindong/example';
const UNLINKED_SEARCH = `search/issues?q=${encodeURIComponent('is:issue is:open org:xindong in:body "总 issue" 724')}&per_page=100&page=1`;
const NOW = '2026-12-26T10:00:00Z';
const HEAD_V1 = 'a'.repeat(40);
const HEAD_V2 = 'b'.repeat(40);
const LEAD = `${'f'.repeat(64)}::lead-724`;
const USER = { login: 'PraiseZhu' };
const BOT = { login: 'praisebuild[bot]' };
const OK_NOTE = '审查：通过；e2e：通过';

const makeComment = (id, body, author = USER) => ({
  id,
  body,
  created_at: NOW,
  user: author,
  html_url: `https://github.com/xindong/example/issues/724#issuecomment-${id}`,
});

const makeEvent = (id, payload) => makeComment(id, [
  `批准执行 ${payload.type} ${payload.ref}`,
  '',
  `<!-- approve-exec:event v1 ${JSON.stringify({ at: NOW, id: String(id).padStart(16, '0'), ...payload })} -->`,
].join('\n'));

const makeCharter = (id) => makeComment(id, `批准执行章程：2026-12-26\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
  merge: { auto_request: true, bases: ['main'] },
  conflict: { same_file: 'serial' },
  prereview: 'feature',
  early_start: false,
  max_parallel: 4,
  manual_test: '用户',
  user_words: '批准执行 724',
  lead_session: LEAD,
})} -->`);

const step = (target) => ({ status: 'done', target, source: 'fixture-check', checked_at: NOW });
function makeCloseout() {
  const entry = Object.fromEntries(Object.keys(CLOSEOUT_STEPS).map((k) => [k, step(`${k}-ok`)]));
  entry.schedules_deleted = { status: 'not_needed', target: '0 条残留', source: 'schedule_list', checked_at: NOW };
  return { residual_schedules: 0, prs: { [PR_REF]: entry } };
}

function makeFixture({
  scLines = ['- [ ] SC1 契约与回归测试通过。验证：contract'],
  head = HEAD_V1,
  rootComments = [makeCharter(1)],
} = {}) {
  const calls = [];
  const comments = [...rootComments];
  const issue = {
    number: 724,
    title: '[总] 验收证据主体绑定测试',
    state: 'open',
    body: ['## 整体验收', ...scLines, '## 子 issue', '- [x] xindong/example#725', ''].join('\n'),
  };
  const childComments = [
    makeEvent(10, { type: 'verdict_pass', ref: 'xindong/example#725', pr: 726, head, note: OK_NOTE }),
  ];
  const responses = {
    [ROOT_PATH]: issue,
    [`${ROOT_PATH}/sub_issues?per_page=100`]: [{ number: 725, state: 'closed', body: '', repository_url: REPO_URL }],
    [`${ROOT_PATH}/comments?per_page=100&page=1`]: comments,
    [`${CHILD_PATH}/comments?per_page=100&page=1`]: childComments,
    [`${CHILD_PATH}/timeline?per_page=100&page=1`]: [{
      event: 'cross-referenced',
      source: { issue: { body: '任务 issue：xindong/example#725', pull_request: { url: `${REPO_URL}/pulls/726` } } },
    }],
    [PULL_PATH]: { state: 'closed', merged_at: NOW, head: { sha: head }, html_url: 'https://github.com/xindong/example/pull/726' },
    [UNLINKED_SEARCH]: { items: [], total_count: 0, incomplete_results: false },
  };
  return {
    calls,
    comments,
    issue,
    gh: ([command, path]) => {
      assert.equal(command, 'api');
      assert.ok(Object.hasOwn(responses, path), `unexpected gh api path: ${path}`);
      calls.push(['GET', path]);
      return structuredClone(responses[path]);
    },
    writer: () => (method, path, data) => {
      calls.push([method, path, data]);
      if (method === 'POST') {
        const posted = makeComment((comments.at(-1)?.id ?? 0) + 1, data.body, BOT);
        comments.push(posted);
        return posted;
      }
      Object.assign(issue, data);
      return issue;
    },
  };
}

function makeRecord(overrides = {}) {
  return {
    id: 'rec-exec-42',
    task: 'xindong/example#725',
    sc_id: 'SC1',
    version: HEAD_V1,
    actor: 'executor',
    method: 'contract',
    at: NOW,
    scope: { total: 42, executed: 42, passed: 42, failed: 0, timed_out: 0, cancelled: 0, skipped: 0, unverified: 0 },
    record_ref: 'https://github.com/xindong/example/runs/1001',
    outcome: 'passed',
    ...overrides,
  };
}

test('#724 SC1：执行者 42 项与 BUILD 4 项超时分开核验，禁止冒充 BUILD 完整独立复验、禁止相加，未完成保留未核', () => {
  const execRec = makeRecord();
  const buildPartialRec = makeRecord({
    id: 'rec-build-4',
    task: ROOT,
    actor: 'build',
    record_ref: 'https://github.com/xindong/example/runs/1002',
    outcome: 'timed_out',
    scope: { total: 42, executed: 4, passed: 4, failed: 0, timed_out: 38, cancelled: 0, skipped: 0, unverified: 38 },
  });
  const originals = {
    [execRec.record_ref]: execRec,
    [buildPartialRec.record_ref]: buildPartialRec,
  };

  // 1) BUILD 冒充 direct_run 通过 -> 必须拒绝
  const f1 = makeFixture();
  const rev1 = inspect(f1.gh, ROOT).revision;
  assert.throws(
    () => apply(f1.gh, ROOT, {
      revision: rev1,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{
        id: 'SC1',
        result: '通过',
        evidence: 'BUILD 完整独立复验全部 42 项通过',
        claim_mode: 'direct_run',
        independent_complete: true,
        evidence_records: [execRec, buildPartialRec],
      }],
    }, f1.writer, f1.gh, { originals }),
    /验收证据核验不通过[\s\S]*BUILD 完整独立复验[\s\S]*4\/42（未核 38）/,
  );

  // 2) BUILD 试图跨主体相加 42 + 4 = 46 -> 必须拒绝
  const bundleSum = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: rev1,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'SC1 契约测试。验证：contract', layer: 'contract' }],
    rows: [{
      id: 'SC1',
      result: '通过',
      evidence: '合计 46 项',
      claim_mode: 'direct_run',
      claimed_scope: { executed: 46, passed: 46 },
      evidence_records: [execRec, buildPartialRec],
    }],
    claimant: 'build',
    originals,
    requireOriginal: true,
  });
  assert.equal(bundleSum.ok, false);
  assert.ok(bundleSum.problems.some((p) => p.code === 'cross_actor_addition_forbidden'));
  assert.equal(bundleSum.by_actor.executor.direct_executed, 42);
  assert.equal(bundleSum.by_actor.build.direct_executed, 4);
  assert.equal(bundleSum.by_actor.build.unverified, 38);
  assert.equal(bundleSum.by_actor.build.complete, false);

  // 3) BUILD 如实引用执行者 42/42，同时单独保留 BUILD 4/42 与 38 未核 -> 通过且主体分别记录
  const f2 = makeFixture();
  const rev2 = inspect(f2.gh, ROOT).revision;
  const applied = apply(f2.gh, ROOT, {
    revision: rev2,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{
      id: 'SC1',
      result: '通过',
      evidence: '已核对执行者 42/42 原件，BUILD 抽跑 4/42 后超时，其余 38 项保留未核',
      claim_mode: 'cited',
      source_actor: 'executor',
      evidence_records: [execRec, buildPartialRec],
    }],
  }, f2.writer, f2.gh, { originals });

  assert.equal(applied.result, '通过');
  assert.equal(applied.verification.schema, VERIFICATION_SCHEMA);
  assert.equal(applied.verification.by_actor.executor.direct_executed, 42);
  assert.equal(applied.verification.by_actor.executor.direct_passed, 42);
  assert.equal(applied.verification.by_actor.build.direct_executed, 4);
  assert.equal(applied.verification.by_actor.build.direct_total, 42);
  assert.equal(applied.verification.by_actor.build.unverified, 38);
  assert.equal(applied.verification.by_actor.build.complete, false);
  const postedBody = f2.comments.at(-1).body;
  assert.match(postedBody, /引用执行者实测 42\/42；BUILD另跑 4\/42，未核 38/);
});

test('#724 SC2：9 要素绑定、只读核验原件拒自填数字、覆盖 8 类非通过状态、更新提交失效及禁止重复计数', () => {
  // 1) 缺字段和本机绝对路径均拒
  for (const [field, patch] of [
    ['task', { task: '' }],
    ['sc_id', { sc_id: 'BAD' }],
    ['version', { version: 'not-a-sha' }],
    ['actor', { actor: 'bot-unknown' }],
    ['method', { method: '' }],
    ['at', { at: '2026-12-26' }],
    ['scope', { scope: null }],
    ['record_ref', { record_ref: '/Users/alice/tmp/log.txt' }],
    ['outcome', { outcome: 'maybe' }],
  ]) {
    const res = normalizeVerificationRecord(makeRecord(patch));
    assert.equal(res.ok, false, `field ${field} invalid should fail`);
  }

  // 2) 只读原件核验：原件缺失、读原件异常、自填数字与原件不符、篡改执行主体均拒
  const execRec = makeRecord();
  const f = makeFixture();
  const rev = inspect(f.gh, ROOT).revision;
  const scItems = [{ id: 'SC1', text: 'SC1 契约测试。验证：contract', layer: 'contract' }];

  const missingOrig = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: rev,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems,
    rows: [{ id: 'SC1', result: '通过', evidence: 'ok', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] }],
    originals: {},
    requireOriginal: true,
  });
  assert.equal(missingOrig.ok, false);
  assert.ok(missingOrig.problems.some((p) => p.code === 'original_not_found'));

  const readError = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: rev,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems,
    rows: [{ id: 'SC1', result: '通过', evidence: 'ok', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] }],
    readOriginal: () => { throw new Error('disk offline'); },
    requireOriginal: true,
  });
  assert.equal(readError.ok, false);
  assert.ok(readError.problems.some((p) => p.code === 'original_read_error'));

  const tamperedCount = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: rev,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems,
    rows: [{
      id: 'SC1',
      result: '通过',
      evidence: '自填 42/42',
      claim_mode: 'direct_run',
      evidence_records: [makeRecord({ actor: 'build', record_ref: 'https://github.com/xindong/example/runs/2001' })],
    }],
    originals: {
      'https://github.com/xindong/example/runs/2001': makeRecord({
        actor: 'build',
        record_ref: 'https://github.com/xindong/example/runs/2001',
        outcome: 'partial',
        scope: { total: 42, executed: 4, passed: 4, failed: 0, timed_out: 0, cancelled: 0, skipped: 0, unverified: 38 },
      }),
    },
    requireOriginal: true,
  });
  assert.equal(tamperedCount.ok, false);
  assert.ok(tamperedCount.problems.some((p) => p.code === 'self_reported_count_mismatch'));
  assert.ok(tamperedCount.problems.some((p) => p.code === 'outcome_mismatch_with_original'));

  const actorRewrite = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: rev,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems,
    rows: [{
      id: 'SC1',
      result: '通过',
      evidence: '冒充 BUILD 实测',
      claim_mode: 'direct_run',
      evidence_records: [makeRecord({ actor: 'build' })],
    }],
    originals: { [execRec.record_ref]: execRec },
    requireOriginal: true,
  });
  assert.equal(actorRewrite.ok, false);
  assert.ok(actorRewrite.problems.some((p) => p.code === 'actor_mismatch_with_original'));

  // 3) 覆盖 8 类非通过状态：零样本、部分、失败、取消、超时、模拟、豁免、未验证均不得标通过
  const nonPassCases = [
    ['zero_sample', { outcome: 'zero_sample', scope: { total: 0, executed: 0, passed: 0, failed: 0, timed_out: 0, cancelled: 0, skipped: 0, unverified: 0 } }],
    ['partial', { outcome: 'partial', scope: { total: 10, executed: 6, passed: 6, failed: 0, timed_out: 0, cancelled: 0, skipped: 0, unverified: 4 } }],
    ['failed', { outcome: 'failed', scope: { total: 10, executed: 10, passed: 9, failed: 1, timed_out: 0, cancelled: 0, skipped: 0, unverified: 0 } }],
    ['cancelled', { outcome: 'cancelled', scope: { total: 10, executed: 3, passed: 3, failed: 0, timed_out: 0, cancelled: 7, skipped: 0, unverified: 7 } }],
    ['timed_out', { outcome: 'timed_out', scope: { total: 10, executed: 4, passed: 4, failed: 0, timed_out: 6, cancelled: 0, skipped: 0, unverified: 6 } }],
    ['simulated', { outcome: 'simulated', method: 'simulated', scope: { total: 10, executed: 10, passed: 10, failed: 0, timed_out: 0, cancelled: 0, skipped: 0, unverified: 0 } }],
    ['waived', { outcome: 'waived', method: 'waive', scope: { total: 10, executed: 0, passed: 0, failed: 0, timed_out: 0, cancelled: 0, skipped: 0, unverified: 10 } }],
    ['unverified', { outcome: 'unverified', scope: { total: 10, executed: 0, passed: 0, failed: 0, timed_out: 0, cancelled: 0, skipped: 0, unverified: 10 } }],
  ];
  for (const [label, patch] of nonPassCases) {
    const rec = makeRecord({ id: `rec-${label}`, actor: 'build', record_ref: `https://github.com/xindong/example/runs/${label}`, ...patch });
    const res = evaluateVerificationBundle({
      rootRef: ROOT,
      revision: rev,
      mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
      scItems,
      rows: [{ id: 'SC1', result: '通过', evidence: `claim ${label}`, claim_mode: 'direct_run', evidence_records: [rec] }],
      originals: { [rec.record_ref]: rec },
      requireOriginal: true,
    });
    assert.equal(res.ok, false, `outcome ${label} must block pass`);
  }

  // 4) 更新提交（HEAD_V2）使旧提交（HEAD_V1）证据失效
  const staleCheck = checkVersionFreshness(normalizeVerificationRecord(execRec).record, new Set([HEAD_V2]));
  assert.equal(staleCheck.fresh, false);
  assert.equal(staleCheck.code, 'stale_version');
  const staleBundle = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: rev,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V2 }],
    scItems,
    rows: [{ id: 'SC1', result: '通过', evidence: '沿用旧提交结果', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] }],
    originals: { [execRec.record_ref]: execRec },
    requireOriginal: true,
  });
  assert.equal(staleBundle.ok, false);
  assert.ok(staleBundle.problems.some((p) => p.code === 'stale_version'));

  // 5) 禁止重复计数（同原件重复提交、重复 scope.items、同主体重叠 items 去重）
  const dupItems = normalizeVerificationRecord(makeRecord({
    scope: { total: 3, executed: 3, passed: 3, items: ['a', 'a', 'b'] },
  }));
  assert.equal(dupItems.ok, false);
  assert.ok(dupItems.errors.some((e) => e.code === 'duplicate_scope_items'));

  const norm1 = normalizeVerificationRecord(makeRecord({
    id: 'r1',
    record_ref: 'https://github.com/xindong/example/runs/3001',
    scope: { total: 4, executed: 2, passed: 2, items: ['t1', 't2'] },
    outcome: 'partial',
  })).record;
  const norm2 = normalizeVerificationRecord(makeRecord({
    id: 'r2',
    record_ref: 'https://github.com/xindong/example/runs/3002',
    scope: { total: 4, executed: 2, passed: 2, items: ['t2', 't3'] },
    outcome: 'partial',
  })).record;
  const deduped = deduplicateEvidenceRecords([norm1, norm1, norm2]);
  assert.equal(deduped.unique.length, 2);
  assert.equal(deduped.duplicates.length, 1);
  const actorSummary = summarizeByActor(deduped.unique);
  // t1, t2, t3 去重后为 3，绝不重复算成 4
  assert.equal(actorSummary.executor.direct_executed, 3);
  assert.equal(actorSummary.executor.unverified, 1);
});

test('#724 SC3：合法下游引用免重跑、本人/独立验证不可替代、矛盾阻塞、免测关单不改写为实测、追加更正保留历史', () => {
  const execRec = makeRecord();
  const originals = { [execRec.record_ref]: execRec };

  // 1) 合法下游引用免重跑（BUILD 零实跑即可引用执行者 42/42 通过）
  const fCite = makeFixture();
  const revCite = inspect(fCite.gh, ROOT).revision;
  const resCite = apply(fCite.gh, ROOT, {
    revision: revCite,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{
      id: 'SC1',
      result: '通过',
      evidence: '复核执行者 42/42 契约测试原件有效，直接引用不重复重跑',
      claim_mode: 'cited',
      source_actor: 'executor',
      evidence_records: [execRec],
    }],
  }, fCite.writer, fCite.gh, { originals });
  assert.equal(resCite.result, '通过');
  assert.equal(resCite.verification.by_actor.executor.direct_passed, 42);
  assert.equal(resCite.verification.by_actor.build.direct_executed, 0);
  assert.equal(resCite.verification.by_actor.build.cited_records.length, 1);

  // 2) 要求本人独立验证（我自己看）或要求 BUILD 独立复验时，下游引用不得替代
  const fIndep = makeFixture({
    scLines: [
      '- [ ] SC1 要求 BUILD 独立复验核心链路。验证：contract',
      '- [ ] SC2 关键交互由我自己看。验证：cindy-mac',
    ],
  });
  const revIndep = inspect(fIndep.gh, ROOT).revision;
  const indepCheck = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: revIndep,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems: inspect(fIndep.gh, ROOT).sc,
    rows: [
      { id: 'SC1', result: '通过', evidence: '引用执行者', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] },
      {
        id: 'SC2',
        result: '通过',
        evidence: '引用执行者',
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [makeRecord({ id: 'rec-sc2', sc_id: 'SC2', record_ref: 'https://github.com/xindong/example/runs/4002' })],
      },
    ],
    originals: {
      [execRec.record_ref]: execRec,
      'https://github.com/xindong/example/runs/4002': makeRecord({ id: 'rec-sc2', sc_id: 'SC2', record_ref: 'https://github.com/xindong/example/runs/4002' }),
    },
    requireOriginal: true,
  });
  assert.equal(indepCheck.ok, false);
  assert.ok(indepCheck.problems.some((p) => p.sc_id === 'SC1' && p.code === 'independent_verification_required'));
  assert.ok(indepCheck.problems.some((p) => p.sc_id === 'SC2' && p.code === 'personal_verification_required'));

  // 3) 相互矛盾（同一版本同时有通过与失败记录）必须阻止通过
  const leadFail = makeRecord({
    id: 'rec-lead-fail',
    actor: 'lead',
    record_ref: 'https://github.com/xindong/example/runs/4003',
    outcome: 'failed',
    scope: { total: 42, executed: 42, passed: 41, failed: 1, timed_out: 0, cancelled: 0, skipped: 0, unverified: 0 },
  });
  const conflictBundle = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: revCite,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'SC1 契约测试。验证：contract', layer: 'contract' }],
    rows: [{
      id: 'SC1',
      result: '通过',
      evidence: '引用执行者通过',
      claim_mode: 'cited',
      source_actor: 'executor',
      evidence_records: [execRec, leadFail],
    }],
    originals: { [execRec.record_ref]: execRec, [leadFail.record_ref]: leadFail },
    requireOriginal: true,
  });
  assert.equal(conflictBundle.ok, false);
  assert.ok(conflictBundle.problems.some((p) => p.code === 'contradictory_evidence'));

  // 4) 允许按原规则记录人工手测并免测关单，且关单不得改写为实测
  const fWaive = makeFixture({
    scLines: [
      '- [ ] SC1 契约测试通过。验证：contract',
      '- [ ] SC2 真机画面确认（证据：看画面）。验证：cindy-mac',
    ],
  });
  const revWaive = inspect(fWaive.gh, ROOT).revision;
  // 先验证 claim_mode=waived 不能标为通过
  assert.throws(
    () => apply(fWaive.gh, ROOT, {
      revision: revWaive,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [
        { id: 'SC1', result: '通过', evidence: '引用执行者', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] },
        { id: 'SC2', result: '通过', evidence: '豁免关单写为通过', claim_mode: 'waived' },
      ],
    }, fWaive.writer, fWaive.gh, { originals }),
    /豁免|看画面/,
  );
  // 合法走待人工手测 -> 免测关闭，未验证项保持不打勾且显式标明非实测
  const pendingRes = apply(fWaive.gh, ROOT, {
    revision: revWaive,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [
      { id: 'SC1', result: '通过', evidence: '引用执行者 42/42', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] },
      { id: 'SC2', result: '人工手测', evidence: '等待用户看画面确认', claim_mode: 'unverified' },
    ],
  }, fWaive.writer, fWaive.gh, { originals });
  assert.equal(pendingRes.result, '待人工手测');
  const waivedRes = waiveManual(fWaive.gh, ROOT, { writer: fWaive.writer, decision: '用户决定免测关单', now: NOW });
  assert.equal(waivedRes.state, 'closed');
  assert.match(fWaive.issue.body, /- \[x\] SC1/);
  assert.match(fWaive.issue.body, /- \[ \] SC2/);
  assert.match(fWaive.comments.at(-1).body, /关单性质：豁免关单（非实测，未验证项不改写为实测通过）/);

  // 5) 追加式更正不覆盖已有历史，且 inspect 回读前后可追溯
  const fCorr = makeFixture();
  const revCorr = inspect(fCorr.gh, ROOT).revision;
  const firstVerdict = apply(fCorr.gh, ROOT, {
    revision: revCorr,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{ id: 'SC1', result: '不通过', problem: '首轮暂未完成独立复核', evidence: 'BUILD 抽跑 4/42 超时，待核对执行者原件', claim_mode: 'unverified' }],
  }, fCorr.writer, fCorr.gh, { originals });
  assert.equal(firstVerdict.number, 1);
  const firstCommentSnapshot = fCorr.comments.at(-1).body;

  // 禁止覆盖历史
  const overwriteAttempt = validateCorrection({
    supersedes_verdict: 1,
    overwrite: true,
    corrected_by: 'build',
    corrected_at: NOW,
    reason: '更正归属',
    before: '第 1 次未引用执行者 42/42',
    after: '第 2 次补充引用执行者 42/42 原件',
  }, { priorVerdicts: [{ number: 1 }] });
  assert.equal(overwriteAttempt.ok, false);
  assert.ok(overwriteAttempt.errors.some((e) => e.code === 'correction_must_be_append_only'));

  // 追加第 2 次更正验收
  const secondVerdict = apply(fCorr.gh, ROOT, {
    revision: revCorr,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{ id: 'SC1', result: '通过', evidence: '核对执行者 42/42 原件并保留 BUILD 4/42 未核 38', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] }],
    correction: {
      supersedes_verdict: 1,
      corrected_by: 'build',
      corrected_at: NOW,
      reason: '补充核验执行者 42/42 有效原件并分开记录 BUILD 抽跑范围',
      before: '第 1 次因 BUILD 仅完成 4/42 超时判不通过',
      after: '第 2 次如实引用执行者 42/42 实测并通过，BUILD 实跑仍记 4/42',
      affected_sc: ['SC1'],
    },
  }, fCorr.writer, fCorr.gh, { originals });
  assert.equal(secondVerdict.number, 2);
  assert.equal(secondVerdict.result, '通过');
  // 历史评论原样保留，未发生 PATCH/覆盖
  assert.equal(fCorr.comments.find((c) => c.body.startsWith('[BUILD] 总 issue 验收 · 第 1 次')).body, firstCommentSnapshot);
  assert.equal(fCorr.calls.filter(([m, p]) => m === 'PATCH' && p.includes('/comments')).length, 0);

  const reread = inspect(fCorr.gh, ROOT);
  assert.equal(reread.acceptance_count, 2);
  assert.equal(reread.verification_history.length, 2);
  assert.equal(reread.corrections.length, 1);
  assert.equal(reread.corrections[0].supersedes_verdict, 1);
  assert.equal(reread.corrections[0].append_only, true);
  assert.match(reread.corrections[0].before, /4\/42/);
  assert.match(reread.corrections[0].after, /42\/42/);

  // 6) 交接含主体标记时，inspect 回读且脱敏输出不含本机路径/敏感标识
  const handoffBundle = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: revCorr,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'SC1 契约测试。验证：contract', layer: 'contract' }],
    rows: [{ id: 'SC1', result: '通过', evidence: '引用执行者', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] }],
    claimant: 'lead',
    originals,
  });
  const marker = formatHandoffVerificationMarker(handoffBundle);
  assert.match(marker, /<!-- approve-exec:verification v1 /);
  const sanitized = sanitizeVerificationPayload({
    note: 'dev ' + 'a'.repeat(64) + '::sess-1 user@example.com 10.0.0.1 /Users/secret/file.txt',
    version: HEAD_V1,
    revision: 'e'.repeat(64),
  });
  assert.doesNotMatch(sanitized.note, /\/Users\/secret|user@example\.com|10\.0\.0\.1/);
  assert.equal(sanitized.version, HEAD_V1);
  assert.equal(sanitized.revision, 'e'.repeat(64));
});

test('#724 预审回归：防绕过原件核验、省略 claim_mode 不误标亲测、大小写版本、对称原件校验、别名去重与多层 paid', () => {
  const execRec = makeRecord();

  // P0-1: 传结构化字段但不传 verification_schema 和 originals -> 必须拒绝（不得静默跳过原件核验）
  const fNoOrig = makeFixture();
  const revNoOrig = inspect(fNoOrig.gh, ROOT).revision;
  assert.throws(
    () => apply(fNoOrig.gh, ROOT, {
      revision: revNoOrig,
      closeout_schema: 1,
      closeout: makeCloseout(),
      sc: [{ id: 'SC1', result: '通过', evidence: '自填证据', claim_mode: 'direct_run', evidence_records: [makeRecord({ actor: 'build' })] }],
    }, fNoOrig.writer, fNoOrig.gh),
    /缺少只读原件核验来源/,
  );

  // P0-1 路径 C: 交接含过期 approve-exec:verification 标记，BUILD 省略 claim_mode/evidence_records 企图直接标通过 -> 必须拒绝
  const staleHandoffMarker = formatHandoffVerificationMarker({
    claimant: 'lead',
    by_actor: { executor: { direct_executed: 42, direct_passed: 42, direct_total: 42, complete: true } },
    sc_results: [{
      sc_id: 'SC1',
      result: '通过',
      claim_mode: 'cited',
      actual_actor: 'executor',
      cited_from: 'executor',
      records: [{ id: 'old-rec', actor: 'executor', version: HEAD_V1, method: 'contract', outcome: 'passed', scope: { executed: 42, total: 42, unverified: 0 }, record_ref: execRec.record_ref }],
    }],
  });
  const fStaleHandoff = makeFixture({
    head: HEAD_V2,
    rootComments: [
      makeCharter(1),
      makeComment(2, `[批准执行] 交接验收 · 第 1 次\n总 issue：${ROOT}\n\n${staleHandoffMarker}`),
    ],
  });
  const revStaleHandoff = inspect(fStaleHandoff.gh, ROOT).revision;
  assert.throws(
    () => apply(fStaleHandoff.gh, ROOT, {
      revision: revStaleHandoff,
      closeout_schema: 1,
      closeout: makeCloseout(),
      sc: [{ id: 'SC1', result: '通过', evidence: '通过' }],
    }, fStaleHandoff.writer, fStaleHandoff.gh),
    /交接记录版本已过期|缺少有效原件记录/,
  );

  // P0-2: 省略 claim_mode 时，BUILD partial (4/42) 与 executor passed (42/42) 并存 -> 拒绝且绝不推成 direct_run
  const buildPartial = makeRecord({
    id: 'build-partial-4',
    task: ROOT,
    actor: 'build',
    record_ref: 'https://github.com/xindong/example/runs/5002',
    outcome: 'partial',
    scope: { total: 42, executed: 4, passed: 4, failed: 0, timed_out: 0, cancelled: 0, skipped: 0, unverified: 38 },
  });
  const omitModeBundle = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: revNoOrig,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'SC1 契约测试。验证：contract', layer: 'contract' }],
    rows: [{ id: 'SC1', result: '通过', evidence: 'ok', evidence_records: [execRec, buildPartial] }],
    claimant: 'build',
    originals: { [execRec.record_ref]: execRec, [buildPartial.record_ref]: buildPartial },
    requireOriginal: true,
  });
  assert.equal(omitModeBundle.ok, false);
  assert.ok(omitModeBundle.problems.some((p) => p.code === 'incomplete_evidence_requires_explicit_mode'));
  assert.notEqual(omitModeBundle.sc_results[0].claim_mode, 'direct_run');

  // P1-4: 大小写混合仓名 owner/repo#pr@sha 版本可正常通过新鲜度与原件校验
  const mixedVersion = `PraiseZhu/ai-workspace#728@${HEAD_V1}`;
  const mixedRec = makeRecord({
    id: 'mixed-ver',
    task: 'PraiseZhu/ai-workspace#724',
    version: mixedVersion,
    record_ref: 'https://github.com/PraiseZhu/ai-workspace/runs/5003',
  });
  const mixedBundle = evaluateVerificationBundle({
    rootRef: 'PraiseZhu/ai-workspace#722',
    revision: revNoOrig,
    mergedPrs: [{ item: 'PraiseZhu/ai-workspace#724', ref: 'PraiseZhu/ai-workspace#728', head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'SC1 测试。验证：contract', layer: 'contract' }],
    rows: [{ id: 'SC1', result: '通过', evidence: '引用执行者', claim_mode: 'cited', source_actor: 'executor', evidence_records: [mixedRec] }],
    originals: { [mixedRec.record_ref]: mixedRec },
    requireOriginal: true,
  });
  assert.equal(mixedBundle.ok, true, mixedBundle.problems.map((p) => p.message).join('\n'));

  // P1-5: 篡改时间戳 at、伪造 scope.items、数组型原件同 record_ref 多 SC 不互相覆盖
  const origNoItems = makeRecord({ id: 'no-items', record_ref: 'https://github.com/xindong/example/runs/5004' });
  const tamperedAtAndItems = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: revNoOrig,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'SC1 测试。验证：contract', layer: 'contract' }],
    rows: [{
      id: 'SC1',
      result: '通过',
      evidence: 'ok',
      claim_mode: 'cited',
      source_actor: 'executor',
      evidence_records: [{
        ...origNoItems,
        at: '2026-12-26T12:00:00Z',
        scope: { total: 2, executed: 2, passed: 2, items: ['a', 'b'] },
      }],
    }],
    originals: { [origNoItems.record_ref]: { ...origNoItems, scope: { total: 2, executed: 2, passed: 2 } } },
    requireOriginal: true,
  });
  assert.equal(tamperedAtAndItems.ok, false);
  assert.ok(tamperedAtAndItems.problems.some((p) => p.code === 'timestamp_mismatch_with_original'));
  assert.ok(tamperedAtAndItems.problems.some((p) => p.code === 'scope_items_not_in_original'));

  const sharedUrl = 'https://github.com/xindong/example/runs/shared-ci';
  const origSc1 = makeRecord({ id: 'ci-sc1', sc_id: 'SC1', record_ref: sharedUrl });
  const origSc2 = makeRecord({ id: 'ci-sc2', sc_id: 'SC2', record_ref: sharedUrl, scope: { total: 3, executed: 3, passed: 3 } });
  const arrayOriginalsBundle = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: revNoOrig,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems: [
      { id: 'SC1', text: 'SC1。验证：contract', layer: 'contract' },
      { id: 'SC2', text: 'SC2。验证：unit', layer: 'unit' },
    ],
    rows: [
      { id: 'SC1', result: '通过', evidence: 'ok', claim_mode: 'cited', source_actor: 'executor', evidence_records: [origSc1] },
      { id: 'SC2', result: '通过', evidence: 'ok', claim_mode: 'cited', source_actor: 'executor', evidence_records: [origSc2] },
    ],
    originals: [origSc1, origSc2],
    requireOriginal: true,
  });
  assert.equal(arrayOriginalsBundle.ok, true, arrayOriginalsBundle.problems.map((p) => p.message).join('\n'));

  // P1-6: 同一提交以裸 sha40 与 pr@sha40 两种版本写法提交，绝不重复计数为 84
  const aliasA = makeRecord({ id: 'alias-a', version: HEAD_V1, record_ref: 'https://github.com/xindong/example/runs/6001' });
  const aliasB = makeRecord({ id: 'alias-b', version: `${PR_REF}@${HEAD_V1}`, record_ref: 'https://github.com/xindong/example/runs/6002' });
  const aliasBundle = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: revNoOrig,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'SC1。验证：contract', layer: 'contract' }],
    rows: [{ id: 'SC1', result: '通过', evidence: 'ok', claim_mode: 'cited', source_actor: 'executor', evidence_records: [aliasA, aliasB] }],
    originals: [aliasA, aliasB],
    requireOriginal: true,
  });
  assert.equal(aliasBundle.ok, true, aliasBundle.problems.map((p) => p.message).join('\n'));
  assert.equal(aliasBundle.by_actor.executor.direct_executed, 42);

  // P1-7 & P2-10: 无 sc.layer 的多层 cindy-mac、paid 仍判本人独立验证；cited 同主体含 simulated 时拦截
  const paidNoLayer = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: revNoOrig,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'SC1 真机付费扣款。验证：cindy-mac、paid' }],
    rows: [{ id: 'SC1', result: '通过', evidence: 'ok', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec] }],
    originals: [execRec],
    requireOriginal: true,
  });
  assert.equal(paidNoLayer.ok, false);
  assert.ok(paidNoLayer.problems.some((p) => p.code === 'personal_verification_required'));

  const simRec = makeRecord({
    id: 'exec-sim',
    record_ref: 'https://github.com/xindong/example/runs/7001',
    method: 'simulated',
    outcome: 'simulated',
  });
  const mixedCited = evaluateVerificationBundle({
    rootRef: ROOT,
    revision: revNoOrig,
    mergedPrs: [{ item: 'xindong/example#725', ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'SC1。验证：contract', layer: 'contract' }],
    rows: [{ id: 'SC1', result: '通过', evidence: 'ok', claim_mode: 'cited', source_actor: 'executor', evidence_records: [execRec, simRec] }],
    originals: [execRec, simRec],
    requireOriginal: true,
  });
  assert.equal(mixedCited.ok, false);
  assert.ok(mixedCited.problems.some((p) => p.code === 'cited_evidence_not_passed'));
});

test('#724 独立单审回归：原件独立绑定任务与 SC、同引用先后冲突、交接同版本失败、任务版本绑定、本人要求禁放宽、诚实部分文案与历史更正', () => {
  const pass = makeRecord({ id: 'rec-pass', at: '2026-12-26T10:00:00Z' });
  const fail = makeRecord({
    id: 'rec-fail',
    at: '2026-12-26T11:00:00Z',
    outcome: 'failed',
    scope: { total: 42, executed: 42, passed: 41, failed: 1 },
  });

  // 1. P1: 缺 task / sc_id 的无归属原件不得从申报补齐并复用到 SC1、SC2 凑 84 项
  const { id: _oid, task: _otask, sc_id: _osc, ...orphanOriginal } = pass;
  const fOrphan = makeFixture({
    scLines: ['- [ ] SC1 A。验证：contract', '- [ ] SC2 B。验证：contract'],
  });
  assert.throws(
    () => apply(fOrphan.gh, ROOT, {
      revision: inspect(fOrphan.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [
        { id: 'SC1', result: '通过', evidence: '引用执行者', claim_mode: 'cited', source_actor: 'executor', evidence_records: [pass] },
        { id: 'SC2', result: '通过', evidence: '引用执行者', claim_mode: 'cited', source_actor: 'executor', evidence_records: [{ ...pass, id: 'rec-sc2', sc_id: 'SC2' }] },
      ],
    }, fOrphan.writer, fOrphan.gh, { originals: [orphanOriginal] }),
    /原件.*自身结构无效|缺合法任务引用|缺合法验收项编号/,
  );

  // 2. P1: 同引用下 [pass, fail] 与 [fail, pass] 两种顺序都必须检测到冲突并拦截，绝不按顺序吞掉失败
  for (const ordered of [[pass, fail], [fail, pass]]) {
    const fOrder = makeFixture();
    assert.throws(
      () => apply(fOrder.gh, ROOT, {
        revision: inspect(fOrder.gh, ROOT).revision,
        closeout_schema: 1,
        closeout: makeCloseout(),
        verification_schema: 1,
        sc: [{
          id: 'SC1',
          result: '通过',
          evidence: '引用执行者',
          claim_mode: 'cited',
          source_actor: 'executor',
          evidence_records: ordered,
        }],
      }, fOrder.writer, fOrder.gh, { originals: [pass, fail] }),
      /相互矛盾|存在失败记录/,
    );
  }

  // 3. P1: inspect 读到同版本交接失败时，BUILD 提交更早的通过记录必须被拦截；晚于失败且有依据的独立复测通过可放行
  const earlierPass = makeRecord({
    id: 'rec-exec-earlier-pass',
    at: '2026-12-26T10:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9099',
    outcome: 'passed',
  });
  const handoffMarker = formatHandoffVerificationMarker({
    claimant: 'lead',
    by_actor: {},
    sc_results: [{ sc_id: 'SC1', result: '人工手测', claim_mode: 'unverified', records: [fail] }],
  });
  const fHandoffFail = makeFixture({
    rootComments: [
      makeCharter(1),
      makeComment(2, `[批准执行] 交接验收 · 第 1 次\n总 issue：${ROOT}\n\n${handoffMarker}`),
    ],
  });
  assert.throws(
    () => apply(fHandoffFail.gh, ROOT, {
      revision: inspect(fHandoffFail.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{
        id: 'SC1',
        result: '通过',
        evidence: '引用更早执行者通过记录',
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [earlierPass],
      }],
    }, fHandoffFail.writer, fHandoffFail.gh, { originals: [earlierPass, fail] }),
    /交接记录在当前版本存在失败证据/,
  );

  const laterBuildPass = makeRecord({
    id: 'rec-build-retest',
    actor: 'build',
    at: '2026-12-26T12:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9100',
    supersedes_id: fail.id,
  });
  const retestRes = apply(fHandoffFail.gh, ROOT, {
    revision: inspect(fHandoffFail.gh, ROOT).revision,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{
      id: 'SC1',
      result: '通过',
      evidence: 'BUILD 后续完整复测通过',
      claim_mode: 'direct_run',
      evidence_records: [laterBuildPass],
    }],
  }, fHandoffFail.writer, fHandoffFail.gh, { originals: [laterBuildPass, fail] });
  assert.equal(retestRes.result, '通过');

  // 4. P1: 任务与版本必须按子任务绑定，子任务 A 引用子任务 B 的 PR@SHA 在 A 更新前后均不得通过
  const wrongPrRecord = makeRecord({
    id: 'rec-wrong-pr',
    task: 'xindong/example#725',
    version: `xindong/example#799@${HEAD_V2}`,
  });
  for (const childAHead of [HEAD_V1, 'c'.repeat(40)]) {
    const crossTaskBundle = evaluateVerificationBundle({
      rootRef: ROOT,
      mergedPrs: [
        { item: 'xindong/example#725', ref: PR_REF, head: childAHead },
        { item: 'xindong/example#798', ref: 'xindong/example#799', head: HEAD_V2 },
      ],
      scItems: [{ id: 'SC1', text: 'A。验证：contract' }],
      rows: [{
        id: 'SC1',
        result: '通过',
        evidence: '引用执行者',
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [wrongPrRecord],
      }],
      originals: [wrongPrRecord],
      requireOriginal: true,
    });
    assert.equal(crossTaskBundle.ok, false);
    assert.ok(crossTaskBundle.problems.some((p) => p.code === 'stale_version'));
  }

  // 5. P1: SC 原文要求本人独立复验时，结果行加 require_independent:true 或 independent_actor:'build' 均不得覆盖放宽
  const ownBuildRec = makeRecord({ id: 'rec-build-own', actor: 'build' });
  for (const overrideFlags of [{}, { require_independent: true }, { independent_actor: 'build' }]) {
    const fUserOnly = makeFixture({ scLines: ['- [ ] SC1 须本人独立复验。验证：contract'] });
    assert.throws(
      () => apply(fUserOnly.gh, ROOT, {
        revision: inspect(fUserOnly.gh, ROOT).revision,
        closeout_schema: 1,
        closeout: makeCloseout(),
        verification_schema: 1,
        sc: [{
          id: 'SC1',
          result: '通过',
          evidence: 'BUILD 独立实测',
          claim_mode: 'direct_run',
          evidence_records: [ownBuildRec],
          ...overrideFlags,
        }],
      }, fUserOnly.writer, fUserOnly.gh, { originals: [ownBuildRec] }),
      /本人独立验证|不得由代理实测/,
    );
  }

  // 6. P2: 诚实描述部分复验或未完整复验的文案不得被误拦；宣称完整/全部复验仍拦
  const partialBuildRec = makeRecord({
    id: 'rec-build-4',
    actor: 'build',
    record_ref: 'https://github.com/xindong/example/runs/9200',
    scope: { total: 42, executed: 4, passed: 4, timed_out: 38 },
    outcome: 'timed_out',
  });
  for (const honestText of [
    '执行者 42/42，BUILD 未完整复验',
    '执行者 42/42，BUILD 复验 4/42 后超时，余 38 未核',
  ]) {
    const fHonest = makeFixture();
    const res = apply(fHonest.gh, ROOT, {
      revision: inspect(fHonest.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{
        id: 'SC1',
        result: '通过',
        evidence: honestText,
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [pass, partialBuildRec],
      }],
    }, fHonest.writer, fHonest.gh, { originals: [pass, partialBuildRec] });
    assert.equal(res.result, '通过');
    assert.equal(res.verification.by_actor.executor.direct_executed, 42);
    assert.equal(res.verification.by_actor.build.direct_executed, 4);
    assert.equal(res.verification.by_actor.build.unverified, 38);
  }

  // 7. P2: 首轮无历史时，supersedes_record_id 指向本次新提交记录必须被拒
  const fSelfCorr = makeFixture();
  assert.throws(
    () => apply(fSelfCorr.gh, ROOT, {
      revision: inspect(fSelfCorr.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{
        id: 'SC1',
        result: '通过',
        evidence: '引用执行者',
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [pass],
      }],
      correction: {
        supersedes_record_id: pass.id,
        corrected_by: 'build',
        corrected_at: NOW,
        reason: '首轮自指更正',
        before: '旧',
        after: '新',
      },
    }, fSelfCorr.writer, fSelfCorr.gh, { originals: [pass] }),
    /找不到原证据记录/,
  );

  // R2-1 P1: 交接存在任务 A 42 项失败时，任务 B 另一 SHA 的 1/1 单测或同任务缩水 1/1 单测均不得抵消失败
  const taskBSmall = makeRecord({
    id: 'rec-taskb-small',
    task: 'xindong/example#798',
    version: HEAD_V2,
    actor: 'build',
    method: 'unit',
    at: '2026-12-26T12:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9301',
    scope: { total: 1, executed: 1, passed: 1 },
  });
  const crossTaskRetest = evaluateVerificationBundle({
    rootRef: ROOT,
    mergedPrs: [
      { item: fail.task, ref: PR_REF, head: HEAD_V1 },
      { item: 'xindong/example#798', ref: 'xindong/example#799', head: HEAD_V2 },
    ],
    scItems: [{ id: 'SC1', text: '两项交付均完成。验证：contract' }],
    rows: [{ id: 'SC1', result: '通过', evidence: 'BUILD 复测', claim_mode: 'direct_run', evidence_records: [taskBSmall] }],
    originals: [taskBSmall, fail],
    requireOriginal: true,
    handoffVerification: { sc_results: [{ sc_id: 'SC1', records: [fail] }] },
  });
  assert.equal(crossTaskRetest.ok, false);
  assert.ok(crossTaskRetest.problems.some((p) => p.code === 'handoff_contradictory_evidence'));

  const shrunkSameTask = makeRecord({
    id: 'rec-shrunk-1',
    actor: 'build',
    at: '2026-12-26T12:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9302',
    scope: { total: 1, executed: 1, passed: 1 },
  });
  const shrunkRetest = evaluateVerificationBundle({
    rootRef: ROOT,
    mergedPrs: [{ item: fail.task, ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'A。验证：contract' }],
    rows: [{ id: 'SC1', result: '通过', evidence: 'BUILD 缩水复测', claim_mode: 'direct_run', evidence_records: [shrunkSameTask] }],
    originals: [shrunkSameTask, fail],
    requireOriginal: true,
    handoffVerification: { sc_results: [{ sc_id: 'SC1', records: [fail] }] },
  });
  assert.equal(shrunkRetest.ok, false);
  assert.ok(shrunkRetest.problems.some((p) => p.code === 'handoff_contradictory_evidence'));

  // R2-2 P1: 同 id 冲突原件 [fail, pass] 与 [pass, fail] 两种数组顺序均拒绝（不按数组顺序覆写）
  const sameIdPass = makeRecord({ id: 'dup-id-1', at: '2026-12-26T10:00:00Z', outcome: 'passed' });
  const sameIdFail = makeRecord({
    id: 'dup-id-1',
    at: '2026-12-26T11:00:00Z',
    outcome: 'failed',
    scope: { total: 42, executed: 42, passed: 41, failed: 1 },
  });
  for (const origArr of [[sameIdFail, sameIdPass], [sameIdPass, sameIdFail]]) {
    const dupIdBundle = evaluateVerificationBundle({
      rootRef: ROOT,
      mergedPrs: [{ item: sameIdPass.task, ref: PR_REF, head: HEAD_V1 }],
      scItems: [{ id: 'SC1', text: 'A。验证：contract' }],
      rows: [{ id: 'SC1', result: '通过', evidence: '引用执行者', claim_mode: 'cited', source_actor: 'executor', evidence_records: [sameIdPass] }],
      originals: origArr,
      requireOriginal: true,
    });
    assert.equal(dupIdBundle.ok, false);
    assert.ok(dupIdBundle.problems.some((p) => p.code === 'original_read_error'));
  }

  // R2-3 P2: 执行者同任务同版本换引用完整复测 42/42 并携带原件 supersedes_id 时，BUILD 合法引用不得被误拒
  const execRetest = makeRecord({
    id: 'rec-exec-retest',
    actor: 'executor',
    at: '2026-12-26T12:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9303',
    supersedes_id: fail.id,
  });
  const fExecRetest = makeFixture({
    rootComments: [
      makeCharter(1),
      makeComment(2, `[批准执行] 交接验收 · 第 1 次\n总 issue：${ROOT}\n\n${handoffMarker}`),
    ],
  });
  const execRetestRes = apply(fExecRetest.gh, ROOT, {
    revision: inspect(fExecRetest.gh, ROOT).revision,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{
      id: 'SC1',
      result: '通过',
      evidence: '引用执行者完整复测 42/42',
      claim_mode: 'cited',
      source_actor: 'executor',
      evidence_records: [execRetest],
    }],
  }, fExecRetest.writer, fExecRetest.gh, { originals: [execRetest, fail] });
  assert.equal(execRetestRes.result, '通过');

  // R2-4 P2: 人工手测且无原件时，即使显式传 direct_run 或 cited 也不得在评论写出「BUILD实测」或「引用执行者实测」
  for (const mode of ['direct_run', 'cited']) {
    const fManual = makeFixture();
    const mRes = apply(fManual.gh, ROOT, {
      revision: inspect(fManual.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{
        id: 'SC1',
        result: '人工手测',
        evidence: '尚未执行',
        claim_mode: mode,
        ...(mode === 'cited' ? { source_actor: 'executor' } : {}),
      }],
    }, fManual.writer, fManual.gh, { originals: [] });
    assert.equal(mRes.result, '待人工手测');
    const postBody = fManual.calls.find((c) => c[0] === 'POST')?.[2]?.body ?? '';
    assert.doesNotMatch(postBody, /BUILD实测|引用执行者实测/);
  }

  // R2-5 P2: 「BUILD 独立复验 4/42 后超时，余 38 未核」和「并非由 BUILD 完整复验」均不得误报完整独立复验
  for (const honestText2 of [
    '执行者 42/42，BUILD 独立复验 4/42 后超时，余 38 未核',
    '执行者 42/42，并非由 BUILD 完整复验',
  ]) {
    const fHonest2 = makeFixture();
    const r2 = apply(fHonest2.gh, ROOT, {
      revision: inspect(fHonest2.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{
        id: 'SC1',
        result: '通过',
        evidence: honestText2,
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [pass, partialBuildRec],
      }],
    }, fHonest2.writer, fHonest2.gh, { originals: [pass, partialBuildRec] });
    assert.equal(r2.result, '通过');
  }

  // R3-1 P1: 同 ID 的一过一败原件指向不同 run，即使申报省略 id 按唯一 record_ref 命中，仍须检查命中原件自身 ID 歧义并拒收
  const dupIdRun1Pass = makeRecord({ id: 'shared-dup-id', record_ref: 'https://github.com/xindong/example/runs/9401', outcome: 'passed' });
  const dupIdRun2Fail = makeRecord({
    id: 'shared-dup-id',
    record_ref: 'https://github.com/xindong/example/runs/9402',
    outcome: 'failed',
    scope: { total: 42, executed: 42, passed: 41, failed: 1 },
  });
  const { id: _omitId, ...claimWithoutId } = dupIdRun1Pass;
  const omitIdBundle = evaluateVerificationBundle({
    rootRef: ROOT,
    mergedPrs: [{ item: dupIdRun1Pass.task, ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'A。验证：contract' }],
    rows: [{ id: 'SC1', result: '通过', evidence: '引用执行者', claim_mode: 'cited', source_actor: 'executor', evidence_records: [claimWithoutId] }],
    originals: [dupIdRun1Pass, dupIdRun2Fail],
    requireOriginal: true,
  });
  assert.equal(omitIdBundle.ok, false);
  assert.ok(omitIdBundle.problems.some((p) => p.code === 'original_read_error'));

  // R3-2 P1: 交接失败带 scope.items=[A,B] 时，BUILD 只跑 [C,D] 2/2 不得认作覆盖失败；完整重跑 [A,B] 2/2 放行
  const itemsFail = makeRecord({
    id: 'rec-items-fail',
    at: '2026-12-26T11:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9403',
    outcome: 'failed',
    scope: { total: 2, executed: 2, passed: 1, failed: 1, items: ['A', 'B'] },
  });
  const itemsHandoffMarker = formatHandoffVerificationMarker({
    claimant: 'lead',
    by_actor: {},
    sc_results: [{ sc_id: 'SC1', result: '人工手测', claim_mode: 'unverified', records: [itemsFail] }],
  });
  const disjointBuild = makeRecord({
    id: 'rec-items-cd',
    actor: 'build',
    at: '2026-12-26T12:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9404',
    outcome: 'passed',
    scope: { total: 2, executed: 2, passed: 2, items: ['C', 'D'] },
  });
  const fItems = makeFixture({
    rootComments: [
      makeCharter(1),
      makeComment(2, `[批准执行] 交接验收 · 第 1 次\n总 issue：${ROOT}\n\n${itemsHandoffMarker}`),
    ],
  });
  assert.throws(
    () => apply(fItems.gh, ROOT, {
      revision: inspect(fItems.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{ id: 'SC1', result: '通过', evidence: 'BUILD 复测', claim_mode: 'direct_run', evidence_records: [disjointBuild] }],
    }, fItems.writer, fItems.gh, { originals: [itemsFail, disjointBuild] }),
    /交接记录在当前版本存在失败证据/,
  );
  const coveredBuild = makeRecord({
    id: 'rec-items-ab',
    actor: 'build',
    at: '2026-12-26T12:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9405',
    outcome: 'passed',
    scope: { total: 2, executed: 2, passed: 2, items: ['A', 'B'] },
  });
  const coveredRes = apply(fItems.gh, ROOT, {
    revision: inspect(fItems.gh, ROOT).revision,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{ id: 'SC1', result: '通过', evidence: 'BUILD 完整重跑 A/B', claim_mode: 'direct_run', evidence_records: [coveredBuild] }],
  }, fItems.writer, fItems.gh, { originals: [itemsFail, coveredBuild] });
  assert.equal(coveredRes.result, '通过');

  // R3-3 P2: 人工手测行声明 direct_run 并附 BUILD waived 原件（0/42），不得写成「BUILD实测 0/42」
  const waivedRec = makeRecord({
    id: 'rec-build-waived',
    actor: 'build',
    record_ref: 'https://github.com/xindong/example/runs/9406',
    outcome: 'waived',
    scope: { total: 42, executed: 0, passed: 0 },
  });
  const fWaivedTag = makeFixture();
  const waivedTagRes = apply(fWaivedTag.gh, ROOT, {
    revision: inspect(fWaivedTag.gh, ROOT).revision,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{ id: 'SC1', result: '人工手测', evidence: '核对记录', claim_mode: 'direct_run', evidence_records: [waivedRec] }],
  }, fWaivedTag.writer, fWaivedTag.gh, { originals: [waivedRec] });
  assert.equal(waivedTagRes.result, '待人工手测');
  const waivedBody = fWaivedTag.calls.find((c) => c[0] === 'POST')?.[2]?.body ?? '';
  assert.doesNotMatch(waivedBody, /BUILD实测/);

  // R3-4 P2: 逗号分隔的诚实部分复验「BUILD 独立复验，4/42 后超时，剩余 38 项未核」放行；「BUILD 完整独立复验 42/42 无失败」仍拦
  const fCommaHonest = makeFixture();
  const commaRes = apply(fCommaHonest.gh, ROOT, {
    revision: inspect(fCommaHonest.gh, ROOT).revision,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{
      id: 'SC1',
      result: '通过',
      evidence: '执行者 42/42，BUILD 独立复验，4/42 后超时，剩余 38 项未核',
      claim_mode: 'cited',
      source_actor: 'executor',
      evidence_records: [pass, partialBuildRec],
    }],
  }, fCommaHonest.writer, fCommaHonest.gh, { originals: [pass, partialBuildRec] });
  assert.equal(commaRes.result, '通过');

  const fNoFailClaim = makeFixture();
  assert.throws(
    () => apply(fNoFailClaim.gh, ROOT, {
      revision: inspect(fNoFailClaim.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{
        id: 'SC1',
        result: '通过',
        evidence: 'BUILD 完整独立复验 42/42 无失败',
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [pass, partialBuildRec],
      }],
    }, fNoFailClaim.writer, fNoFailClaim.gh, { originals: [pass, partialBuildRec] }),
    /BUILD 完整独立复验/,
  );

  // R4-1 P2: UUID 作为 scope.items 时，脱敏 marker 存不可逆摘要（不含裸 UUID），同 UUID 复测放行、不同 UUID 拦截
  const uuidA = '11111111-1111-4111-8111-111111111111';
  const uuidB = '22222222-2222-4222-8222-222222222222';
  const uuidFail = makeRecord({
    id: 'rec-uuid-fail',
    at: '2026-12-26T11:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9501',
    outcome: 'failed',
    scope: { total: 1, executed: 1, passed: 0, failed: 1, items: [uuidA] },
  });
  const uuidMarker = formatHandoffVerificationMarker({
    claimant: 'lead',
    by_actor: {},
    sc_results: [{ sc_id: 'SC1', result: '人工手测', claim_mode: 'unverified', records: [uuidFail] }],
  });
  assert.equal(uuidMarker.includes(uuidA), false);
  const fUuid = makeFixture({
    rootComments: [
      makeCharter(1),
      makeComment(2, `[批准执行] 交接验收 · 第 1 次\n总 issue：${ROOT}\n\n${uuidMarker}`),
    ],
  });
  const uuidWrong = makeRecord({
    id: 'rec-uuid-wrong',
    actor: 'build',
    at: '2026-12-26T12:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9502',
    outcome: 'passed',
    scope: { total: 1, executed: 1, passed: 1, items: [uuidB] },
  });
  assert.throws(
    () => apply(fUuid.gh, ROOT, {
      revision: inspect(fUuid.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{ id: 'SC1', result: '通过', evidence: 'BUILD 复测', claim_mode: 'direct_run', evidence_records: [uuidWrong] }],
    }, fUuid.writer, fUuid.gh, { originals: [uuidFail, uuidWrong] }),
    /交接记录在当前版本存在失败证据/,
  );
  const uuidRight = makeRecord({
    id: 'rec-uuid-right',
    actor: 'build',
    at: '2026-12-26T12:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9503',
    outcome: 'passed',
    scope: { total: 1, executed: 1, passed: 1, items: [uuidA] },
  });
  const uuidOkRes = apply(fUuid.gh, ROOT, {
    revision: inspect(fUuid.gh, ROOT).revision,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{ id: 'SC1', result: '通过', evidence: 'BUILD 完整复测同 UUID', claim_mode: 'direct_run', evidence_records: [uuidRight] }],
  }, fUuid.writer, fUuid.gh, { originals: [uuidFail, uuidRight] });
  assert.equal(uuidOkRes.result, '通过');

  // R4-2 P2: 人工手测行附 BUILD simulated 42/42 原件，不得渲染「BUILD实测 42/42」
  const simBuildRec = makeRecord({
    id: 'rec-build-sim',
    actor: 'build',
    method: 'simulated',
    outcome: 'simulated',
    record_ref: 'https://github.com/xindong/example/runs/9504',
    scope: { total: 42, executed: 42, passed: 42 },
  });
  const fSimTag = makeFixture();
  const simTagRes = apply(fSimTag.gh, ROOT, {
    revision: inspect(fSimTag.gh, ROOT).revision,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{ id: 'SC1', result: '人工手测', evidence: '核对记录', claim_mode: 'direct_run', evidence_records: [simBuildRec] }],
  }, fSimTag.writer, fSimTag.gh, { originals: [simBuildRec] });
  assert.equal(simTagRes.result, '待人工手测');
  const simPostBody = fSimTag.calls.find((c) => c[0] === 'POST')?.[2]?.body ?? '';
  assert.doesNotMatch(simPostBody, /BUILD实测/);

  // R4 中文主体切换边界：「BUILD 完整独立复验 42/42，执行者仅负责提供环境」不得被后续「执行者仅」豁免
  const fChineseSwitch = makeFixture();
  assert.throws(
    () => apply(fChineseSwitch.gh, ROOT, {
      revision: inspect(fChineseSwitch.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{
        id: 'SC1',
        result: '通过',
        evidence: 'BUILD 完整独立复验 42/42，执行者仅负责提供环境',
        claim_mode: 'cited',
        source_actor: 'executor',
        evidence_records: [pass, partialBuildRec],
      }],
    }, fChineseSwitch.writer, fChineseSwitch.gh, { originals: [pass, partialBuildRec] }),
    /BUILD 完整独立复验/,
  );

  // R5-1 P2: 经 evaluateVerificationBundle 脱敏后生成的交接 marker 仍保留原始 UUID 哈希，即使缺少旧失败原件，同 UUID 复测放行、不同 UUID 拦截
  const handoffBundleUuid = evaluateVerificationBundle({
    rootRef: ROOT,
    mergedPrs: [{ item: uuidFail.task, ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'A。验证：contract' }],
    rows: [{ id: 'SC1', result: '人工手测', evidence: '失败待复测', claim_mode: 'unverified', evidence_records: [uuidFail] }],
    originals: [uuidFail],
    requireOriginal: true,
    claimant: 'lead',
  });
  assert.equal(handoffBundleUuid.ok, true);
  const sanitizedUuidMarker = formatHandoffVerificationMarker(handoffBundleUuid);
  assert.equal(sanitizedUuidMarker.includes(uuidA), false);
  const fSanitizedUuid = makeFixture({
    rootComments: [
      makeCharter(1),
      makeComment(2, `[批准执行] 交接验收 · 第 1 次\n总 issue：${ROOT}\n\n${sanitizedUuidMarker}`),
    ],
  });
  // 注意：originals 中故意不含旧失败原件 uuidFail，只靠 marker 的 item_hashes 校验
  assert.throws(
    () => apply(fSanitizedUuid.gh, ROOT, {
      revision: inspect(fSanitizedUuid.gh, ROOT).revision,
      closeout_schema: 1,
      closeout: makeCloseout(),
      verification_schema: 1,
      sc: [{ id: 'SC1', result: '通过', evidence: 'BUILD 复测', claim_mode: 'direct_run', evidence_records: [uuidWrong] }],
    }, fSanitizedUuid.writer, fSanitizedUuid.gh, { originals: [uuidWrong] }),
    /交接记录在当前版本存在失败证据/,
  );
  const sanitizedUuidOk = apply(fSanitizedUuid.gh, ROOT, {
    revision: inspect(fSanitizedUuid.gh, ROOT).revision,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{ id: 'SC1', result: '通过', evidence: 'BUILD 完整复测同 UUID', claim_mode: 'direct_run', evidence_records: [uuidRight] }],
  }, fSanitizedUuid.writer, fSanitizedUuid.gh, { originals: [uuidRight] });
  assert.equal(sanitizedUuidOk.result, '通过');

  // R5-2 P2: BUILD 先实跑 4/42 后再跑 simulated 42/42，汇总与标签只计实跑 4/42，绝不误标「BUILD实测 42/42」
  const realPartial4 = makeRecord({
    id: 'rec-build-real-4',
    actor: 'build',
    at: '2026-12-26T10:30:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9505',
    outcome: 'timed_out',
    scope: { total: 42, executed: 4, passed: 4, timed_out: 38 },
  });
  const laterSim42 = makeRecord({
    id: 'rec-build-later-sim-42',
    actor: 'build',
    at: '2026-12-26T11:30:00Z',
    method: 'simulated',
    outcome: 'simulated',
    record_ref: 'https://github.com/xindong/example/runs/9506',
    scope: { total: 42, executed: 42, passed: 42 },
  });
  const fRealThenSim = makeFixture();
  const realThenSimRes = apply(fRealThenSim.gh, ROOT, {
    revision: inspect(fRealThenSim.gh, ROOT).revision,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{ id: 'SC1', result: '人工手测', evidence: '实跑 4/42 超时，后续模拟不计实测', claim_mode: 'direct_run', evidence_records: [realPartial4, laterSim42] }],
  }, fRealThenSim.writer, fRealThenSim.gh, { originals: [realPartial4, laterSim42] });
  assert.equal(realThenSimRes.result, '待人工手测');
  assert.equal(realThenSimRes.verification.by_actor.build.direct_executed, 4);
  assert.equal(realThenSimRes.verification.by_actor.build.unverified, 38);
  const realThenSimBody = fRealThenSim.calls.find((c) => c[0] === 'POST')?.[2]?.body ?? '';
  assert.doesNotMatch(realThenSimBody, /BUILD实测 42\/42/);
  assert.match(realThenSimBody, /BUILD实测 4\/42/);

  // R6-1 P2: 共用原件 record_ref 且其他条目带不同 items 时，不得干扰 SC1 的 UUID 复测判定
  const otherScSameRef = makeRecord({
    id: 'rec-other-sc2',
    sc_id: 'SC2',
    record_ref: uuidFail.record_ref,
    outcome: 'passed',
    scope: { total: 1, executed: 1, passed: 1, items: ['unrelated-item'] },
  });
  const fSharedRefUuid = makeFixture({
    rootComments: [
      makeCharter(1),
      makeComment(2, `[批准执行] 交接验收 · 第 1 次\n总 issue：${ROOT}\n\n${sanitizedUuidMarker}`),
    ],
  });
  const sharedRefUuidRes = apply(fSharedRefUuid.gh, ROOT, {
    revision: inspect(fSharedRefUuid.gh, ROOT).revision,
    closeout_schema: 1,
    closeout: makeCloseout(),
    verification_schema: 1,
    sc: [{ id: 'SC1', result: '通过', evidence: 'BUILD 完整复测同 UUID', claim_mode: 'direct_run', evidence_records: [uuidRight] }],
  }, fSharedRefUuid.writer, fSharedRefUuid.gh, { originals: [otherScSameRef, uuidRight] });
  assert.equal(sharedRefUuidRes.result, '通过');

  // R6-2 P2: 带 scope.items 的超时记录（total=2, executed=2, passed=1, timed_out=1, unverified=1），未核数必须保留为 1 而非 0
  const timedOutWithItems = makeRecord({
    id: 'rec-timeout-items',
    actor: 'build',
    record_ref: 'https://github.com/xindong/example/runs/9507',
    outcome: 'timed_out',
    scope: { total: 2, executed: 2, passed: 1, timed_out: 1, unverified: 1, items: ['case-a', 'case-b'] },
  });
  const timedOutItemsSummary = summarizeByActor([timedOutWithItems]);
  assert.equal(timedOutItemsSummary.build.unverified, 1);
  assert.equal(timedOutItemsSummary.build.timed_out, 1);
  assert.equal(timedOutItemsSummary.build.complete, false);

  // R7-1 P2: 实跑并通过 4/42 项带条目清单且其余 38 项超时，未核数必须为 38（而非误加为 42）
  const partial4WithItems = normalizeVerificationRecord(makeRecord({
    id: 'rec-4-of-42-items',
    actor: 'build',
    record_ref: 'https://github.com/xindong/example/runs/9508',
    outcome: 'timed_out',
    scope: { total: 42, executed: 4, passed: 4, timed_out: 38, items: ['i1', 'i2', 'i3', 'i4'] },
  })).record;
  const sum4of42 = summarizeByActor([partial4WithItems]);
  assert.equal(sum4of42.build.direct_executed, 4);
  assert.equal(sum4of42.build.direct_passed, 4);
  assert.equal(sum4of42.build.timed_out, 38);
  assert.equal(sum4of42.build.unverified, 38);

  // R7-2 P2: 两段无交集条目清单记录分别超时不同条目时，超时与未核数汇总应为 2（而非 1）
  const disjointToA = normalizeVerificationRecord(makeRecord({
    id: 'rec-disjoint-to-a',
    actor: 'build',
    record_ref: 'https://github.com/xindong/example/runs/9509',
    outcome: 'timed_out',
    scope: { total: 2, executed: 1, passed: 0, timed_out: 1, items: ['item-a'] },
  })).record;
  const disjointToB = normalizeVerificationRecord(makeRecord({
    id: 'rec-disjoint-to-b',
    actor: 'build',
    record_ref: 'https://github.com/xindong/example/runs/9510',
    outcome: 'timed_out',
    scope: { total: 2, executed: 1, passed: 0, timed_out: 1, items: ['item-b'] },
  })).record;
  const sumDisjointTo = summarizeByActor([disjointToA, disjointToB]);
  assert.equal(sumDisjointTo.build.direct_executed, 2);
  assert.equal(sumDisjointTo.build.timed_out, 2);
  assert.equal(sumDisjointTo.build.unverified, 2);

  // R8-1 P2: 部分重叠的执行记录 [a,b] 与 [b,c] 均全失败/全超时时，汇总不得少计为 2 而应为 3
  const overlapFail1 = normalizeVerificationRecord(makeRecord({
    id: 'rec-ov-f1',
    actor: 'build',
    at: '2026-12-26T10:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9511',
    outcome: 'failed',
    scope: { total: 3, executed: 2, passed: 0, failed: 2, items: ['a', 'b'] },
  })).record;
  const overlapFail2 = normalizeVerificationRecord(makeRecord({
    id: 'rec-ov-f2',
    actor: 'build',
    at: '2026-12-26T10:05:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9512',
    outcome: 'failed',
    scope: { total: 3, executed: 2, passed: 0, failed: 2, items: ['b', 'c'] },
  })).record;
  const sumOverlapFail = summarizeByActor([overlapFail1, overlapFail2]);
  assert.equal(sumOverlapFail.build.failed, 3);

  const overlapTo1 = normalizeVerificationRecord(makeRecord({
    id: 'rec-ov-to1',
    actor: 'build',
    at: '2026-12-26T10:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9513',
    outcome: 'timed_out',
    scope: { total: 3, executed: 2, passed: 0, timed_out: 2, items: ['a', 'b'] },
  })).record;
  const overlapTo2 = normalizeVerificationRecord(makeRecord({
    id: 'rec-ov-to2',
    actor: 'build',
    at: '2026-12-26T10:05:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9514',
    outcome: 'timed_out',
    scope: { total: 3, executed: 2, passed: 0, timed_out: 2, items: ['b', 'c'] },
  })).record;
  const sumOverlapTo = summarizeByActor([overlapTo1, overlapTo2]);
  assert.equal(sumOverlapTo.build.timed_out, 3);
  assert.equal(sumOverlapTo.build.unverified, 3);

  // R8-2 P2: 无条目清单时，已启动但超时的项（total=10, executed=10, passed=8, timed_out=2）未核数须记为 2
  const noItemsStartedTo = normalizeVerificationRecord(makeRecord({
    id: 'rec-no-items-to',
    actor: 'build',
    record_ref: 'https://github.com/xindong/example/runs/9515',
    outcome: 'timed_out',
    scope: { total: 10, executed: 10, passed: 8, timed_out: 2 },
  })).record;
  const sumNoItemsTo = summarizeByActor([noItemsStartedTo]);
  assert.equal(sumNoItemsTo.build.unverified, 2);
  assert.equal(sumNoItemsTo.build.timed_out, 2);

  // R9-1 P2: 混合失败、跳过与超时的重叠记录 [a,b](failed=1,timed_out=1) 与 [b,c](skipped=1,timed_out=1)，未核数须为 2
  const mixedOv1 = normalizeVerificationRecord(makeRecord({
    id: 'rec-mix-ov1',
    actor: 'build',
    at: '2026-12-26T10:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9516',
    outcome: 'timed_out',
    scope: { total: 3, executed: 2, passed: 0, failed: 1, timed_out: 1, items: ['a', 'b'] },
  })).record;
  const mixedOv2 = normalizeVerificationRecord(makeRecord({
    id: 'rec-mix-ov2',
    actor: 'build',
    at: '2026-12-26T10:05:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9517',
    outcome: 'timed_out',
    scope: { total: 3, executed: 2, passed: 0, skipped: 1, timed_out: 1, items: ['b', 'c'] },
  })).record;
  const sumMixedOv = summarizeByActor([mixedOv1, mixedOv2]);
  assert.equal(sumMixedOv.build.unverified, 2);
  assert.equal(sumMixedOv.build.timed_out, 2);

  // R9-2 P2: 已启动但超时的记录，单条 scope.unverified、主体汇总及交接/验收 marker 回读均一致为 2
  assert.equal(noItemsStartedTo.scope.unverified, 2);
  const startedToBundle = evaluateVerificationBundle({
    rootRef: ROOT,
    mergedPrs: [{ item: noItemsStartedTo.task, ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'A。验证：contract' }],
    rows: [{ id: 'SC1', result: '人工手测', evidence: '超时待核', claim_mode: 'direct_run', evidence_records: [noItemsStartedTo] }],
    originals: [noItemsStartedTo],
    requireOriginal: true,
    claimant: 'build',
  });
  const startedToHandoff = parseHandoffVerification(formatHandoffVerificationMarker(startedToBundle));
  const startedToVerdict = parseVerdictVerification(formatVerdictVerificationMarker(startedToBundle));
  assert.equal(startedToBundle.by_actor.build.unverified, 2);
  assert.equal(startedToHandoff.sc_results[0].records[0].unverified, 2);
  assert.equal(startedToVerdict.verification.sc_results[0].records[0].unverified, 2);

  // R10-1 P1: 原件库同一 record_ref 同时存在通过与失败（不同 id），只申报通过 id 也必须拦截，禁止择优单报与错误背书
  for (const origContainer of [
    [pass, fail],
    [fail, pass],
    { [pass.id]: pass, [fail.id]: fail },
    new Map([[pass.id, pass], [fail.id, fail]]),
  ]) {
    const fCherry = makeFixture();
    assert.throws(
      () => apply(fCherry.gh, ROOT, {
        revision: inspect(fCherry.gh, ROOT).revision,
        closeout_schema: 1,
        closeout: makeCloseout(),
        verification_schema: 1,
        sc: [{
          id: 'SC1',
          result: '通过',
          evidence: '引用执行者',
          claim_mode: 'cited',
          source_actor: 'executor',
          evidence_records: [pass],
        }],
      }, fCherry.writer, fCherry.gh, { originals: origContainer }),
      /相互矛盾的结果|禁止择优单报/,
    );
    assert.equal(fCherry.issue.state, 'open');
  }

  // R10-2 P2: 两段互不相交清单各 skipped=1, timed_out=1 时，summarizeByActor.skipped 必须汇总为 2
  const disjointSkip1 = normalizeVerificationRecord(makeRecord({
    id: 'disjoint-skip-1',
    actor: 'build',
    at: '2026-12-26T10:00:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9520',
    outcome: 'timed_out',
    scope: { total: 4, executed: 2, passed: 0, skipped: 1, timed_out: 1, items: ['a1', 'a2'] },
  })).record;
  const disjointSkip2 = normalizeVerificationRecord(makeRecord({
    id: 'disjoint-skip-2',
    actor: 'build',
    at: '2026-12-26T10:01:00Z',
    record_ref: 'https://github.com/xindong/example/runs/9521',
    outcome: 'timed_out',
    scope: { total: 4, executed: 2, passed: 0, skipped: 1, timed_out: 1, items: ['b1', 'b2'] },
  })).record;
  const disjointSkipBundle = evaluateVerificationBundle({
    rootRef: ROOT,
    mergedPrs: [{ item: disjointSkip1.task, ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'A。验证：contract' }],
    rows: [{ id: 'SC1', result: '人工手测', evidence: '超时待核', claim_mode: 'direct_run', evidence_records: [disjointSkip1, disjointSkip2] }],
    originals: [disjointSkip1, disjointSkip2],
    requireOriginal: true,
    claimant: 'build',
  });
  assert.equal(disjointSkipBundle.ok, true);
  assert.equal(disjointSkipBundle.by_actor.build.direct_executed, 4);
  assert.equal(disjointSkipBundle.by_actor.build.skipped, 2);
  assert.equal(disjointSkipBundle.by_actor.build.timed_out, 2);
  assert.equal(disjointSkipBundle.by_actor.build.unverified, 2);
});

function checkExecutorCitation(records, originals, count) {
  return evaluateVerificationBundle({
    rootRef: ROOT,
    mergedPrs: [{ item: records[0].task, ref: PR_REF, head: HEAD_V1 }],
    scItems: [{ id: 'SC1', text: 'A。验证：contract' }],
    rows: [{ id: 'SC1', result: '通过', evidence: '引用执行者', claimed_scope: { executed: count, passed: count, total: count }, claim_mode: 'cited', source_actor: 'executor', evidence_records: records }],
    originals,
    requireOriginal: true,
    claimant: 'build',
  });
}

test('同一次运行中其他任务失败不影响合法引用，同任务大小写不同仍须拦截冲突', () => {
  const pass = makeRecord();
  const fail = makeRecord({
    id: 'other', task: 'xindong/example#999', outcome: 'failed',
    scope: { total: 42, executed: 42, passed: 41, failed: 1 },
  });
  for (const claim of [pass, { ...pass, id: undefined }]) {
    const bundle = checkExecutorCitation([claim], [fail, pass], 42);
    assert.equal(bundle.ok, true, JSON.stringify(bundle.problems));
  }
  const conflict = checkExecutorCitation([pass], [pass, { ...fail, task: pass.task.toUpperCase() }], 42);
  assert.ok(conflict.problems.some((p) => p.code === 'original_read_error'));
});

test('分段实测以唯一条目为分母下限，不能截成单段数量', () => {
  const records = [['a1', 'a2'], ['b1', 'b2']].map((items, i) => makeRecord({
    id: 'segment-' + i, record_ref: 'https://github.com/xindong/example/runs/960' + i,
    scope: { total: 2, executed: 2, passed: 2, items },
  }));
  const bundle = checkExecutorCitation(records, records, 4);
  assert.equal(bundle.ok, true, JSON.stringify(bundle.problems));
  const stats = bundle.by_actor.executor;
  assert.deepEqual([stats.direct_total, stats.direct_executed, stats.direct_passed, stats.complete], [4, 4, 4, true]);
  assert.equal(checkExecutorCitation(records, records, 2).ok, false);
});
