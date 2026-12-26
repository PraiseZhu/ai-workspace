import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  planAppendRollback,
  planCorrections,
  resolveEffectiveDecisions,
  verifyReadback,
} from '../scripts/decision-corrections.mjs';
import { decideAuthorization } from '../skills/approve-exec/scripts/charter.mjs';

const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';
const T3 = '2026-01-03T00:00:00.000Z';
const T4 = '2026-01-04T00:00:00.000Z';

function buildFixture() {
  const entries = [
    {
      ref: 'mem:division-v1',
      subject: '分工决定',
      scope: 'project:demo',
      version: 'v1',
      at: T1,
      state: 'active',
      summary: '误将代理常驻角色提议记为本人分工红线',
      digest: 'sha-div-v1',
    },
    {
      ref: 'mem:verify-v1',
      subject: '复验口径',
      scope: 'project:demo',
      version: 'v1',
      at: T1,
      state: 'active',
      summary: '误将四次实测与下游四十二项合并记成全量亲测',
      facts: { recordedTotal: 46, claimedFullVerified: true },
      digest: 'sha-ver-v1',
    },
    {
      ref: 'rule:exemption-v1',
      subject: '检查误拦例外',
      scope: 'global',
      version: 'v1',
      at: T1,
      state: 'active',
      summary: '误将单次检查误拦解释延伸为全局长期豁免',
      digest: 'sha-exe-v1',
    },
    {
      ref: 'mem:revoked-old',
      subject: '旧口径',
      scope: 'project:demo',
      version: 'v1',
      at: T1,
      state: 'revoked',
      summary: '已作废的旧条目',
      digest: 'sha-old-v1',
    },
    {
      ref: 'task:old-01:record',
      subject: '历史分工记录',
      scope: 'task:old-01',
      version: 'v1',
      at: T1,
      state: 'active',
      origin: 'task-history',
      taskClosed: true,
      summary: '原任务旧记录',
      digest: 'sha-task-v1',
    },
  ];

  const evidence = new Map([
    ['mem:division-v1', {
      subject: '分工决定', scope: 'project:demo', version: 'v1',
      at: T1, source: 'proposed', state: 'active',
    }],
    ['basis:division-owner', {
      subject: '分工决定', scope: 'project:demo', version: 'b1',
      at: T2, source: 'direct', state: 'active',
    }],
    ['mem:verify-v1', {
      subject: '复验口径', scope: 'project:demo', version: 'v1',
      at: T1, source: 'delegated', state: 'active',
    }],
    ['basis:verify-owner', {
      subject: '复验口径', scope: 'project:demo', version: 'b1',
      at: T2, source: 'adopted', confirmedVersion: 'b1', state: 'active',
    }],
    ['rule:exemption-v1', {
      subject: '检查误拦例外', scope: 'global', version: 'v1',
      at: T1, source: 'proposed', state: 'active',
    }],
    ['basis:exemption-owner', {
      subject: '检查误拦例外', scope: 'global', version: 'b1',
      at: T2, source: 'direct', state: 'active',
    }],
    ['mem:revoked-old', {
      subject: '旧口径', scope: 'project:demo', version: 'v1',
      at: T1, source: 'direct', state: 'revoked',
    }],
    ['basis:weak-proposed', {
      subject: '分工决定', scope: 'project:demo', version: 'b0',
      at: T2, source: 'proposed', state: 'active',
    }],
    ['task:old-01:record', {
      subject: '历史分工记录', scope: 'task:old-01', version: 'v1',
      at: T1, source: 'direct', state: 'active',
    }],
    ['basis:task-owner', {
      subject: '历史分工记录', scope: 'task:old-01', version: 'b1',
      at: T2, source: 'direct', state: 'active',
    }],
  ]);

  return { entries, evidence };
}

function applyInMemory(snapshot, evidence, plan, appliedAt = T3) {
  const nextEntries = structuredClone(snapshot.entries);
  const nextEvidence = new Map(
    Array.from(evidence.entries(), ([k, v]) => [k, structuredClone(v)]),
  );
  for (const item of plan.toApply) {
    // 追加更正条目，原件内容与时间戳一字不动。
    nextEntries.push({
      ...structuredClone(item.replacement),
      at: appliedAt,
      digest: `sha-${item.replacement.ref}`,
    });
    const prev = nextEvidence.get(item.targetRef);
    if (prev) {
      nextEvidence.set(item.targetRef, {
        ...prev,
        state: 'superseded',
        replacedBy: item.replacement.ref,
      });
    }
    nextEvidence.set(item.replacement.ref, {
      subject: item.subject,
      scope: item.scope,
      version: item.replacement.version,
      at: appliedAt,
      source: item.basisSource,
      ...(item.basisSource === 'adopted' ? { confirmedVersion: item.replacement.version } : {}),
      state: 'active',
    });
  }
  return {
    snapshot: { ...snapshot, entries: nextEntries },
    evidence: nextEvidence,
  };
}

test('SC1 仅纠正仍生效且有充分依据的错误条目，保留原件、已更正去重、证据不足待核', () => {
  const { entries, evidence } = buildFixture();
  const snapshot = { entries };
  const divisionCandidate = {
    targetRef: 'mem:division-v1',
    subject: '分工决定',
    scope: 'project:demo',
    expectedVersion: 'v1',
    category: 'division-misattribution',
    basis: { ref: 'basis:division-owner', subject: '分工决定', scope: 'project:demo', version: 'b1' },
    replacement: {
      ref: 'mem:division-v2',
      version: 'v2',
      summary: '更正：仅认可分工边界，不设常驻角色',
    },
  };
  const weakCandidate = {
    targetRef: 'rule:exemption-v1',
    subject: '检查误拦例外',
    scope: 'global',
    expectedVersion: 'v1',
    category: 'local-block-as-exemption',
    basis: { ref: 'basis:weak-proposed', subject: '分工决定', scope: 'project:demo', version: 'b0' },
    replacement: {
      ref: 'rule:exemption-v2',
      version: 'v2',
      summary: '证据不足不应生效',
    },
  };
  const revokedCandidate = {
    targetRef: 'mem:revoked-old',
    subject: '旧口径',
    scope: 'project:demo',
    expectedVersion: 'v1',
    category: 'other-verified-error',
    basis: { ref: 'basis:division-owner', subject: '分工决定', scope: 'project:demo', version: 'b1' },
    replacement: {
      ref: 'mem:revoked-v2',
      version: 'v2',
      summary: '已作废条目不应重复处理',
    },
  };

  // 同批次重复候选项自动去重。
  const plan = planCorrections(
    [divisionCandidate, structuredClone(divisionCandidate), weakCandidate, revokedCandidate],
    snapshot,
    evidence,
  );
  assert.equal(plan.ok, true);
  assert.equal(plan.readOnly, true);
  assert.equal(plan.deduplicated, 1);
  assert.equal(plan.netNew, 1);
  assert.equal(plan.toApply.length, 1);
  assert.equal(plan.toApply[0].mode, 'append');
  assert.equal(plan.toApply[0].preservesOriginal, true);
  assert.equal(plan.toApply[0].replacement.supersedes, 'mem:division-v1');
  assert.equal(plan.toApply[0].basisRef, 'basis:division-owner');
  assert.equal(plan.pending.length, 1);
  assert.equal(plan.pending[0].targetRef, 'rule:exemption-v1');
  assert.equal(plan.pending[0].status, '待核');
  assert.equal(plan.skipped.length, 1);
  assert.equal(plan.skipped[0].targetRef, 'mem:revoked-old');
  assert.equal(plan.skipped[0].status, '已失效');

  // 确认原 snapshot 未被只读核对修改。
  assert.equal(snapshot.entries.length, entries.length);

  // 追加更正后原件保持不变，再次运行净新增为零。
  const applied = applyInMemory(snapshot, evidence, plan);
  const originalAfter = applied.snapshot.entries.find(e => e.ref === 'mem:division-v1');
  assert.deepEqual(originalAfter, entries[0]);

  const rerun = planCorrections([divisionCandidate], applied.snapshot, applied.evidence);
  assert.equal(rerun.netNew, 0);
  assert.equal(rerun.toApply.length, 0);
  assert.equal(rerun.skipped.length, 1);
  assert.equal(rerun.skipped[0].status, '已更正');
});

test('SC2 覆盖三类错误、排除已作废项、保护原任务旧记录，授权歧义仅列待核且零新增例外', () => {
  const { entries, evidence } = buildFixture();
  const snapshot = { entries };
  const candidates = [
    {
      targetRef: 'mem:division-v1',
      subject: '分工决定',
      scope: 'project:demo',
      expectedVersion: 'v1',
      category: 'division-misattribution',
      basis: { ref: 'basis:division-owner', subject: '分工决定', scope: 'project:demo', version: 'b1' },
      replacement: { ref: 'mem:division-v2', version: 'v2', summary: '仅认可分工，不设常驻角色' },
    },
    {
      targetRef: 'mem:verify-v1',
      subject: '复验口径',
      scope: 'project:demo',
      expectedVersion: 'v1',
      category: 'partial-as-full-verification',
      basis: { ref: 'basis:verify-owner', subject: '复验口径', scope: 'project:demo', version: 'b1' },
      replacement: {
        ref: 'mem:verify-v2',
        version: 'v2',
        summary: '分开记录四次独立实测与下游四十二项',
        facts: { independentVerified: 4, downstreamExecuted: 42 },
      },
    },
    {
      targetRef: 'rule:exemption-v1',
      subject: '检查误拦例外',
      scope: 'global',
      expectedVersion: 'v1',
      category: 'local-block-as-exemption',
      basis: { ref: 'basis:exemption-owner', subject: '检查误拦例外', scope: 'global', version: 'b1' },
      replacement: { ref: 'rule:exemption-v2', version: 'v2', summary: '仅记单次误拦说明，不设长期豁免' },
    },
    // 原任务旧记录不得重写
    {
      targetRef: 'task:old-01:record',
      subject: '历史分工记录',
      scope: 'task:old-01',
      expectedVersion: 'v1',
      category: 'other-verified-error',
      basis: { ref: 'basis:task-owner', subject: '历史分工记录', scope: 'task:old-01', version: 'b1' },
      replacement: { ref: 'task:old-01:v2', version: 'v2', summary: '试图改写旧任务记录' },
    },
    // 明确禁止覆盖模式
    {
      targetRef: 'mem:division-v1',
      subject: '分工决定',
      scope: 'project:demo',
      expectedVersion: 'v1',
      category: 'division-misattribution',
      mode: 'overwrite',
      basis: { ref: 'basis:division-owner', subject: '分工决定', scope: 'project:demo', version: 'b1' },
      replacement: { ref: 'mem:division-overwrite', version: 'v2', summary: '非法覆盖' },
    },
    // 授权歧义与夹带例外一律待核，不得新增例外
    {
      targetRef: 'rule:auth-ambiguous',
      subject: '检查误拦例外',
      scope: 'global',
      expectedVersion: 'v1',
      category: 'local-block-as-exemption',
      authAmbiguity: true,
      basis: { ref: 'basis:exemption-owner', subject: '检查误拦例外', scope: 'global', version: 'b1' },
      replacement: { ref: 'rule:auth-ambiguous-v2', version: 'v2', summary: '试图在歧义下加例外', admin: true },
    },
    // 老画布仓完全排除
    {
      targetRef: 'xindong/mivo-canvas-plugin#1',
      subject: '分工决定',
      scope: 'project:mivo-canvas-plugin',
      expectedVersion: 'v1',
      category: 'division-misattribution',
      basis: { ref: 'basis:division-owner', subject: '分工决定', scope: 'project:demo', version: 'b1' },
      replacement: { ref: 'xindong/mivo-canvas-plugin#2', version: 'v2', summary: '应被完全排除' },
    },
  ];

  const plan = planCorrections(candidates, snapshot, evidence);
  assert.equal(plan.toApply.length, 3);
  assert.deepEqual(
    plan.toApply.map(item => item.category),
    ['division-misattribution', 'partial-as-full-verification', 'local-block-as-exemption'],
  );
  // 确认计划输出不含任何授权/例外字段且不触发 #722 授权放行。
  for (const item of plan.toApply) {
    assert.equal('entries' in item || 'admin' in item || 'exemption' in item, false);
    assert.equal(decideAuthorization(item.replacement, { action: 'local-gate' }), null);
  }

  assert.ok(plan.conflicts.some(c => c.targetRef === 'task:old-01:record' && c.status === '禁止重写原件'));
  assert.ok(plan.conflicts.some(c => c.conflictType === 'immutable-original'));
  assert.ok(plan.conflicts.some(c => c.conflictType === 'excluded-repo'));
  assert.ok(plan.pending.some(p => p.targetRef === 'rule:auth-ambiguous' && p.status === '待核'));

  // 应用更正后实际读取：三项新更正生效，三项旧错与原本已作废项均不再参与读取。
  const applied = applyInMemory(snapshot, evidence, plan);
  const read = resolveEffectiveDecisions(applied.snapshot.entries, applied.evidence);
  assert.equal(read.ok, true);
  const activeRefs = read.active.map(item => item.ref);
  const obsoleteRefs = read.obsolete.map(item => item.ref);
  for (const newRef of ['mem:division-v2', 'mem:verify-v2', 'rule:exemption-v2']) {
    assert.ok(activeRefs.includes(newRef), `expected active: ${newRef}`);
  }
  for (const oldRef of ['mem:division-v1', 'mem:verify-v1', 'rule:exemption-v1', 'mem:revoked-old']) {
    assert.equal(activeRefs.includes(oldRef), false, `obsolete must not be active: ${oldRef}`);
    assert.ok(obsoleteRefs.includes(oldRef), `expected obsolete: ${oldRef}`);
  }
});

test('SC3 保留 4 与 42 原始差别不重算 #722，并发冲突/较新决定/不可读不覆盖，旧副本恢复不复活且撤修必败', async () => {
  const { entries, evidence } = buildFixture();
  const snapshot = { entries };
  const verifyCandidate = {
    targetRef: 'mem:verify-v1',
    subject: '复验口径',
    scope: 'project:demo',
    expectedVersion: 'v1',
    expectedDigest: 'sha-ver-v1',
    category: 'partial-as-full-verification',
    basis: { ref: 'basis:verify-owner', subject: '复验口径', scope: 'project:demo', version: 'b1' },
    replacement: {
      ref: 'mem:verify-v2',
      version: 'v2',
      summary: '保留四次独立实测与下游四十二项原始差别',
      facts: { independentVerified: 4, downstreamExecuted: 42 },
    },
  };

  // 1) 保留 4 与 42 原始差别、不相加也不重算 #722 验收。
  const plan = planCorrections([verifyCandidate], snapshot, evidence);
  assert.equal(plan.netNew, 1);
  assert.equal(plan.toApply[0].recalculatesAcceptance, false);
  assert.deepEqual(plan.toApply[0].replacement.facts, {
    independentVerified: 4,
    downstreamExecuted: 42,
  });

  // 2) 较新本人决定不覆盖。
  const newerEvidence = new Map(evidence);
  newerEvidence.set('mem:verify-owner-newer', {
    subject: '复验口径', scope: 'project:demo', version: 'v3',
    at: T4, source: 'direct', state: 'active',
  });
  const blockedByNewer = planCorrections([verifyCandidate], snapshot, newerEvidence);
  assert.equal(blockedByNewer.netNew, 0);
  assert.equal(blockedByNewer.conflicts[0].conflictType, 'newer-user-decision');

  // 3) 版本冲突与摘要冲突不覆盖。
  const versionDriftSnapshot = {
    entries: entries.map(e => (e.ref === 'mem:verify-v1' ? { ...e, version: 'v9' } : e)),
  };
  const blockedByVersion = planCorrections([verifyCandidate], versionDriftSnapshot, evidence);
  assert.equal(blockedByVersion.netNew, 0);
  assert.equal(blockedByVersion.conflicts[0].conflictType, 'version-conflict');

  const digestDriftSnapshot = {
    entries: entries.map(e => (e.ref === 'mem:verify-v1' ? { ...e, digest: 'sha-changed' } : e)),
  };
  const blockedByDigest = planCorrections([verifyCandidate], digestDriftSnapshot, evidence);
  assert.equal(blockedByDigest.netNew, 0);
  assert.equal(blockedByDigest.conflicts[0].conflictType, 'version-conflict');

  // 4) 部分不可读不覆盖。
  const blockedByPartial = planCorrections(
    [verifyCandidate],
    { entries, partialRead: true },
    evidence,
  );
  assert.equal(blockedByPartial.netNew, 0);
  assert.equal(blockedByPartial.conflicts[0].conflictType, 'partial-unreadable');

  const blockedByEntryUnreadable = planCorrections(
    [verifyCandidate],
    { entries: entries.map(e => (e.ref === 'mem:verify-v1' ? { ...e, readable: false } : e)) },
    evidence,
  );
  assert.equal(blockedByEntryUnreadable.netNew, 0);
  assert.equal(blockedByEntryUnreadable.conflicts[0].conflictType, 'partial-unreadable');

  // 5) 重复运行净新增为零。
  const applied = applyInMemory(snapshot, evidence, plan);
  const rerun = planCorrections([verifyCandidate], applied.snapshot, applied.evidence);
  assert.equal(rerun.netNew, 0);
  assert.equal(rerun.skipped[0].status, '已更正');

  // 6) 模拟旧副本恢复：即使旧副本以 active 形态重新注入、且旧来源条目在快照里仍是 direct/active，
  // 只要已核追加更正声明 supersedes，旧错也绝不复活。
  const staleCopyEvidence = new Map(applied.evidence);
  staleCopyEvidence.set('mem:verify-v1', {
    subject: '复验口径', scope: 'project:demo', version: 'v1',
    at: T1, source: 'direct', state: 'active',
  });
  const staleRestoredEntries = [
    ...applied.snapshot.entries,
    { ...entries.find(e => e.ref === 'mem:verify-v1'), state: 'active' },
  ];

  const assertNoResurrection = resolver => {
    const recovered = resolver(staleRestoredEntries, staleCopyEvidence);
    assert.equal(recovered.ok, true);
    assert.equal(
      recovered.active.some(item => item.ref === 'mem:verify-v1'),
      false,
      'stale error mem:verify-v1 resurrected into active reads',
    );
    assert.ok(
      recovered.obsolete.some(item => item.ref === 'mem:verify-v1' && item.replacedBy === 'mem:verify-v2'),
      'stale error mem:verify-v1 must stay obsolete via replacement link',
    );
    const activeVerify = recovered.active.find(item => item.ref === 'mem:verify-v2');
    assert.ok(activeVerify);
    assert.deepEqual(activeVerify.facts, { independentVerified: 4, downstreamExecuted: 42 });
  };
  assertNoResurrection(resolveEffectiveDecisions);

  // 7) 隔离撤修反证：在临时副本撤去替代判断后，上述反例必须失败。
  const workDir = mkdtempSync(join(tmpdir(), 'decision-corrections-ablation-'));
  try {
    const sourceUrl = new URL('../scripts/decision-source.mjs', import.meta.url).href;
    const origCode = readFileSync(new URL('../scripts/decision-corrections.mjs', import.meta.url), 'utf8');
    const ablatedCode = origCode
      .replace("'./decision-source.mjs'", JSON.stringify(sourceUrl))
      .replace(
        'if (supersededBy.has(ref)) {',
        'if (false && supersededBy.has(ref)) {',
      );
    assert.notEqual(ablatedCode, origCode, 'ablation must actually remove the supersession guard');
    const ablatedPath = join(workDir, 'decision-corrections-ablated.mjs');
    writeFileSync(ablatedPath, ablatedCode, 'utf8');
    const ablatedMod = await import(pathToFileURL(ablatedPath).href);
    assert.throws(
      () => assertNoResurrection(ablatedMod.resolveEffectiveDecisions),
      /stale error mem:verify-v1 resurrected/,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  // 8) 新更正项临时待核/不可读时不得恢复旧项；未验证的伪造 supersedes 不得抹掉合法本人决定。
  const newPendingRead = resolveEffectiveDecisions(
    applied.snapshot.entries.map(e => (e.ref === 'mem:verify-v2' ? { ...e, readable: false } : e)),
    applied.evidence,
  );
  assert.equal(newPendingRead.active.some(i => i.ref === 'mem:verify-v1'), false);
  assert.ok(newPendingRead.obsolete.some(i => i.ref === 'mem:verify-v1'));
  assert.ok(newPendingRead.pending.some(i => i.ref === 'mem:verify-v2'));

  const validOwnerOnly = [
    {
      ref: 'rule:valid-owner',
      subject: '合法红线',
      scope: 'global',
      version: 'v1',
      at: T1,
      state: 'active',
      summary: '本人直接决定',
    },
    {
      ref: 'rule:forged-supersede',
      subject: '合法红线',
      scope: 'global',
      version: 'v2',
      at: T3,
      state: 'active',
      supersedes: 'rule:valid-owner',
      summary: '未在独立来源中登记的伪造替代',
    },
  ];
  const validOwnerEvidence = new Map([
    ['rule:valid-owner', {
      subject: '合法红线', scope: 'global', version: 'v1',
      at: T1, source: 'direct', state: 'active',
    }],
  ]);
  const forgedRead = resolveEffectiveDecisions(validOwnerOnly, validOwnerEvidence);
  assert.ok(forgedRead.active.some(i => i.ref === 'rule:valid-owner'));
  assert.equal(forgedRead.active.some(i => i.ref === 'rule:forged-supersede'), false);
  assert.ok(forgedRead.pending.some(i => i.ref === 'rule:forged-supersede'));

  // 9) 跨范围依据（task 试图改 project）拒绝升格；批内冲突候选项双方均拦截。
  const narrowEvidence = new Map(evidence);
  narrowEvidence.set('basis:task-only', {
    subject: '复验口径', scope: 'task:one', version: 'b1',
    at: T2, source: 'direct', state: 'active',
  });
  const scopeEscalation = planCorrections(
    [{
      ...verifyCandidate,
      basis: { ref: 'basis:task-only', subject: '复验口径', scope: 'task:one', version: 'b1' },
    }],
    snapshot,
    narrowEvidence,
  );
  assert.equal(scopeEscalation.netNew, 0);
  assert.equal(scopeEscalation.pending[0].status, '待核');

  const batchConflict = planCorrections(
    [
      verifyCandidate,
      {
        ...verifyCandidate,
        replacement: { ref: 'mem:verify-v2-alt', version: 'v2b', summary: '冲突替代方案' },
      },
    ],
    snapshot,
    evidence,
  );
  assert.equal(batchConflict.netNew, 0);
  assert.equal(batchConflict.conflicts[0].conflictType, 'batch-conflict');
});

test('SC4 脱敏回读对照、原件未变证明、无需更正逐项依据、超权待核禁止虚报通过及追加回退', () => {
  const { entries, evidence } = buildFixture();
  const snapshot = { entries };
  const candidate = {
    targetRef: 'mem:division-v1',
    subject: '分工决定',
    scope: 'project:demo',
    expectedVersion: 'v1',
    category: 'division-misattribution',
    basis: { ref: 'basis:division-owner', subject: '分工决定', scope: 'project:demo', version: 'b1' },
    replacement: { ref: 'mem:division-v2', version: 'v2', summary: '仅认可分工，不设常驻角色' },
  };
  const outOfPermCandidate = {
    targetRef: 'rule:private-only',
    subject: '私有规则',
    scope: 'global',
    expectedVersion: 'v1',
    category: 'other-verified-error',
    custodianAccess: false,
    basis: { ref: 'basis:division-owner', subject: '私有规则', scope: 'global', version: 'b1' },
    replacement: { ref: 'rule:private-only-v2', version: 'v2', summary: '无权处理' },
  };

  // 1) 正常追加更正 + 二次回读一致 -> 通过，并给出脱敏差异与原件未变证明。
  const cleanPlan = planCorrections([candidate], snapshot, evidence);
  const applied = applyInMemory(snapshot, evidence, cleanPlan);
  const report = verifyReadback({
    before: snapshot,
    after: applied.snapshot,
    secondRead: applied.snapshot,
    plan: cleanPlan,
    evidence: applied.evidence,
  });
  assert.equal(report.ok, true);
  assert.equal(report.status, '通过');
  assert.equal(report.originalUnchanged, true);
  assert.equal(report.secondReadback.consistent, true);
  assert.equal(report.diff.length, 1);
  assert.equal(report.diff[0].oldExcluded, true);
  assert.equal(report.diff[0].newActive, true);
  assert.equal(report.diff[0].originalUnchanged, true);

  // 2) 若原件被篡改，回读校验必须不通过。
  const mutatedAfter = {
    entries: applied.snapshot.entries.map(e => (e.ref === 'mem:division-v1' ? { ...e, at: T4 } : e)),
  };
  const tampered = verifyReadback({
    before: snapshot,
    after: mutatedAfter,
    secondRead: mutatedAfter,
    plan: cleanPlan,
    evidence: applied.evidence,
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.originalUnchanged, false);
  assert.equal(tampered.status, '未通过');

  // 3) 超出现有权限的项目明确待核，禁止虚报通过。
  const mixedPlan = planCorrections([candidate, outOfPermCandidate], snapshot, evidence);
  const mixedApplied = applyInMemory(snapshot, evidence, mixedPlan);
  const mixedReport = verifyReadback({
    before: snapshot,
    after: mixedApplied.snapshot,
    secondRead: mixedApplied.snapshot,
    plan: mixedPlan,
    evidence: mixedApplied.evidence,
  });
  assert.equal(mixedReport.ok, false);
  assert.equal(mixedReport.status, '部分待核');
  assert.equal(mixedReport.falsePassBlocked, true);
  assert.equal(mixedReport.pending[0].targetRef, 'rule:private-only');

  // 4) 无需更正时若缺少逐项依据不得通过；补齐逐项依据后才通过。
  const noOpPlan = planCorrections([], { entries: [entries[3]] }, evidence);
  const missingBasisReport = verifyReadback({
    before: { entries: [entries[3]] },
    after: { entries: [entries[3]] },
    secondRead: { entries: [entries[3]] },
    plan: noOpPlan,
    evidence,
  });
  assert.equal(missingBasisReport.ok, false);
  assert.equal(missingBasisReport.status, '未通过');

  const withBasisReport = verifyReadback({
    before: { entries: [entries[3]] },
    after: { entries: [entries[3]] },
    secondRead: { entries: [entries[3]] },
    plan: noOpPlan,
    evidence,
    noChangeBasis: [{ ref: 'mem:revoked-old', status: '已失效', reason: '已撤回且不在生效读取中' }],
  });
  assert.equal(withBasisReport.ok, true);
  assert.equal(withBasisReport.status, '通过');
  assert.equal(withBasisReport.noChangeBasis.length, 1);

  // 5) 纠错回退只能追加，禁止删除历史或恢复错误权限。
  const rollbackBasisEvidence = new Map(applied.evidence);
  rollbackBasisEvidence.set('basis:rollback-owner', {
    subject: '分工决定', scope: 'project:demo', version: 'rb1',
    at: T4, source: 'direct', state: 'active',
  });
  const badDeleteRollback = planAppendRollback('mem:division-v2', applied.snapshot, rollbackBasisEvidence, {
    mode: 'delete',
    basis: { ref: 'basis:rollback-owner', subject: '分工决定', scope: 'project:demo', version: 'rb1' },
    replacement: { ref: 'mem:division-v3', version: 'v3', summary: '非法删除回退' },
  });
  assert.equal(badDeleteRollback.ok, false);

  const goodRollback = planAppendRollback('mem:division-v2', applied.snapshot, rollbackBasisEvidence, {
    basis: { ref: 'basis:rollback-owner', subject: '分工决定', scope: 'project:demo', version: 'rb1' },
    replacement: { ref: 'mem:division-v3', version: 'v3', summary: '追加回退更正，保留全部历史' },
  });
  assert.equal(goodRollback.ok, true);
  assert.equal(goodRollback.mode, 'append');
  assert.equal(goodRollback.preservesOriginal, true);
  assert.equal(goodRollback.preservesCorrectionHistory, true);
  assert.equal(goodRollback.supersedes, 'mem:division-v2');
});

test('规则细则与索引接入、且脚本模块只读零写盘依赖', () => {
  const root = new URL('../', import.meta.url);
  const doc = readFileSync(new URL('claude/rules-lib/decision-corrections.md', root), 'utf8');
  const index = readFileSync(new URL('claude/rules-lib/_index.md', root), 'utf8');
  const scriptSrc = readFileSync(new URL('scripts/decision-corrections.mjs', root), 'utf8');

  for (const term of ['planCorrections(', 'resolveEffectiveDecisions', 'verifyReadback',
    'planAppendRollback', '原件', '老画布仓', '待核', '二次核对']) {
    assert.ok(doc.includes(term), `missing term in decision-corrections.md: ${term}`);
  }
  assert.ok(index.includes('(decision-corrections.md)'));
  // 确保纠错核对模块不包含任何文件系统、子进程或网络写入依赖。
  assert.doesNotMatch(scriptSrc, /node:fs|node:child_process|fetch\(/);
});

test('回归：未登记独立来源的替代项（即使带合法 basisRef）不得使任何本人决定失效', () => {
  const owner = {
    ref: 'rule:valid-owner',
    subject: '合法红线',
    scope: 'global',
    version: 'v5',
    at: T4,
    state: 'active',
    summary: '本人直接决定',
  };
  const forgedSameSubject = {
    ref: 'rule:forged-same',
    subject: '合法红线',
    scope: 'global',
    version: 'v6',
    at: T4,
    state: 'active',
    supersedes: 'rule:valid-owner',
    basisRef: 'basis:valid',
    summary: '伪造同事项替代',
  };
  const forgedCrossSubject = {
    ref: 'rule:forged-cross',
    subject: '其他事项',
    scope: 'global',
    version: 'v2',
    at: T3,
    state: 'active',
    supersedes: 'rule:valid-owner',
    basisRef: 'basis:other',
    summary: '伪造跨事项替代',
  };
  const evidence = new Map([
    ['rule:valid-owner', {
      subject: '合法红线', scope: 'global', version: 'v5',
      at: T4, source: 'direct', state: 'active',
    }],
    ['basis:valid', {
      subject: '合法红线', scope: 'global', version: 'b1',
      at: T1, source: 'direct', state: 'active',
    }],
    ['basis:other', {
      subject: '其他事项', scope: 'global', version: 'b1',
      at: T2, source: 'direct', state: 'active',
    }],
  ]);

  const read1 = resolveEffectiveDecisions([owner, forgedSameSubject], evidence);
  assert.deepEqual(read1.active.map(x => x.ref), ['rule:valid-owner']);
  assert.equal(read1.obsolete.length, 0);
  assert.ok(read1.pending.some(x => x.ref === 'rule:forged-same'));

  const read2 = resolveEffectiveDecisions([owner, forgedCrossSubject], evidence);
  assert.deepEqual(read2.active.map(x => x.ref), ['rule:valid-owner']);
  assert.equal(read2.obsolete.length, 0);
  assert.ok(read2.pending.some(x => x.ref === 'rule:forged-cross'));
});

test('回归：独立来源已作废/缺失目标不规划追加，摘要冲突与缺摘要不放行，不可读/未登记替代不标已更正', () => {
  const old = {
    ref: 'mem:old',
    subject: '复验口径',
    scope: 'global',
    version: 'v1',
    at: T1,
    state: 'active',
    digest: 'd1',
    summary: '旧记录',
  };
  const basis = {
    ref: 'basis:owner',
    subject: '复验口径',
    scope: 'global',
    version: 'b1',
    at: T2,
    source: 'direct',
    state: 'active',
  };
  const candidate = {
    targetRef: 'mem:old',
    subject: '复验口径',
    scope: 'global',
    expectedVersion: 'v1',
    expectedDigest: 'd1',
    category: 'partial-as-full-verification',
    basis: { ref: 'basis:owner', subject: '复验口径', scope: 'global', version: 'b1' },
    replacement: {
      ref: 'mem:new',
      version: 'v2',
      summary: '4 / 42',
      facts: { independentVerified: 4, downstreamExecuted: 42 },
    },
  };

  // 1) 独立来源已 revoked / superseded 时，即使旧副本 state=active 也不得规划追加。
  for (const state of ['revoked', 'superseded']) {
    const obsoleteEv = new Map([
      ['mem:old', {
        subject: '复验口径', scope: 'global', version: 'v1', at: T1, source: 'direct', state,
        ...(state === 'superseded' ? { replacedBy: 'mem:other' } : {}),
      }],
      ['basis:owner', basis],
    ]);
    const plan = planCorrections([candidate], { entries: [old] }, obsoleteEv);
    assert.equal(plan.netNew, 0, `expected netNew=0 for ${state}`);
    assert.equal(plan.skipped[0].status, '已失效');
  }

  // 2) 目标缺少独立来源记录时，标待核不追加。
  const missingTargetEv = new Map([['basis:owner', basis]]);
  const missingPlan = planCorrections([candidate], { entries: [old] }, missingTargetEv);
  assert.equal(missingPlan.netNew, 0);
  assert.equal(missingPlan.pending[0].status, '待核');

  // 3) 批次内仅 expectedDigest 不同判冲突；目标原件缺少 digest 拒绝放行。
  const normalEv = new Map([
    ['mem:old', { subject: '复验口径', scope: 'global', version: 'v1', at: T1, source: 'proposed', state: 'active' }],
    ['basis:owner', basis],
  ]);
  const digestBatchConflict = planCorrections(
    [candidate, { ...candidate, expectedDigest: 'd-other' }],
    { entries: [old] },
    normalEv,
  );
  assert.equal(digestBatchConflict.netNew, 0);
  assert.equal(digestBatchConflict.conflicts[0].conflictType, 'batch-conflict');

  const missingDigestPlan = planCorrections(
    [candidate],
    { entries: [{ ...old, digest: undefined }] },
    normalEv,
  );
  assert.equal(missingDigestPlan.netNew, 0);
  assert.equal(missingDigestPlan.conflicts[0].conflictType, 'version-conflict');

  // 4) 替代项不可读或未在独立来源登记时，不得跳过并标已更正。
  const basePlan = planCorrections([candidate], { entries: [old] }, normalEv);
  const replacementEntry = { ...basePlan.toApply[0].replacement, at: T3 };
  const unreadableRepPlan = planCorrections(
    [candidate],
    { entries: [old, { ...replacementEntry, readable: false }] },
    normalEv,
  );
  assert.equal(unreadableRepPlan.skipped.length, 0);
  assert.equal(unreadableRepPlan.conflicts[0].conflictType, 'partial-unreadable');

  const unverifiedRepPlan = planCorrections(
    [candidate],
    { entries: [old, replacementEntry] },
    normalEv,
  );
  assert.equal(unverifiedRepPlan.skipped.length, 0);
  assert.equal(unverifiedRepPlan.conflicts[0].conflictType, 'unverified-replacement');
});

test('回归：verifyReadback 严格核对两轮原件全字段、部分不可读、事实/版本一致及待核依据；回退复用并发与权限检查', () => {
  const old = {
    ref: 'mem:old',
    subject: '复验口径',
    scope: 'global',
    version: 'v1',
    at: T1,
    state: 'active',
    digest: 'd1',
    summary: '旧记录',
  };
  const basis = {
    ref: 'basis:owner',
    subject: '复验口径',
    scope: 'global',
    version: 'b1',
    at: T2,
    source: 'direct',
    state: 'active',
  };
  const evidence = new Map([
    ['mem:old', { subject: '复验口径', scope: 'global', version: 'v1', at: T1, source: 'proposed', state: 'active' }],
    ['basis:owner', basis],
  ]);
  const candidate = {
    targetRef: 'mem:old',
    subject: '复验口径',
    scope: 'global',
    expectedVersion: 'v1',
    expectedDigest: 'd1',
    category: 'partial-as-full-verification',
    basis: { ref: 'basis:owner', subject: '复验口径', scope: 'global', version: 'b1' },
    replacement: {
      ref: 'mem:new',
      version: 'v2',
      summary: '4 / 42',
      facts: { independentVerified: 4, downstreamExecuted: 42 },
    },
  };
  const before = { entries: [old] };
  const plan = planCorrections([candidate], before, evidence);
  const applied = applyInMemory(before, evidence, plan, T3);
  const after = applied.snapshot;
  const evAfter = applied.evidence;
  const newEntry = after.entries.find(e => e.ref === 'mem:new');

  // 1) 对照正常通过
  assert.equal(verifyReadback({ before, after, secondRead: after, plan, evidence: evAfter }).ok, true);

  // 2) 二次核对标 partialRead -> 失败
  assert.equal(
    verifyReadback({ before, after, secondRead: { ...after, partialRead: true }, plan, evidence: evAfter }).ok,
    false,
  );

  // 3) 二次核对原件时间戳篡改 -> 失败
  assert.equal(
    verifyReadback({
      before, after,
      secondRead: { entries: [{ ...old, at: T4 }, newEntry] },
      plan, evidence: evAfter,
    }).ok,
    false,
  );

  // 4) 原件仅 state 被改写 -> 失败
  const stateMutated = { entries: [{ ...old, state: 'revoked' }, newEntry] };
  const stateRes = verifyReadback({ before, after: stateMutated, secondRead: stateMutated, plan, evidence: evAfter });
  assert.equal(stateRes.ok, false);
  assert.equal(stateRes.originalUnchanged, false);

  // 5) 二次核对新条目 facts 漂移（4/42 -> 46）-> 失败
  assert.equal(
    verifyReadback({
      before, after,
      secondRead: { entries: [old, { ...newEntry, facts: { independentVerified: 46 } }] },
      plan, evidence: evAfter,
    }).ok,
    false,
  );

  // 6) 两轮均写错 facts（4/99 而计划 4/42）-> 失败
  const wrongFacts = { entries: [old, { ...newEntry, facts: { independentVerified: 4, downstreamExecuted: 99 } }] };
  assert.equal(
    verifyReadback({ before, after: wrongFacts, secondRead: wrongFacts, plan, evidence: evAfter }).ok,
    false,
  );

  // 7) 两轮均落盘 v9 而计划 v2 -> 失败
  const wrongVer = { entries: [old, { ...newEntry, version: 'v9' }] };
  const wrongVerEv = new Map(evAfter);
  wrongVerEv.set('mem:new', { ...evAfter.get('mem:new'), version: 'v9' });
  const wrongVerRes = verifyReadback({ before, after: wrongVer, secondRead: wrongVer, plan, evidence: wrongVerEv });
  assert.equal(wrongVerRes.ok, false);
  assert.equal(wrongVerRes.diff[0].afterVersion, 'v9');
  assert.equal(wrongVerRes.diff[0].contentMatched, false);

  // 8) 无需更正但逐项依据写「待核」-> 禁止报通过
  const noOp = planCorrections([], before, evidence);
  const pendingBasisRes = verifyReadback({
    before, after: before, secondRead: before, plan: noOp, evidence,
    noChangeBasis: [{ ref: 'mem:old', status: '待核', reason: '尚未核清' }],
  });
  assert.equal(pendingBasisRes.ok, false);

  // 9) 回退复用权限、部分不可读、过时依据与较新本人决定检查
  const rbEv = new Map(evAfter);
  rbEv.set('basis:rb', { subject: '复验口径', scope: 'global', version: 'rb1', at: T4, source: 'direct', state: 'active' });
  const rbReq = {
    basis: { ref: 'basis:rb', subject: '复验口径', scope: 'global', version: 'rb1' },
    replacement: { ref: 'mem:rb', version: 'v3', summary: '追加回退' },
  };
  assert.equal(planAppendRollback('mem:new', { ...after, partialRead: true }, rbEv, rbReq).ok, false);
  assert.equal(planAppendRollback('mem:new', after, rbEv, { ...rbReq, custodianAccess: false }).ok, false);

  const newerRbEv = new Map(rbEv);
  newerRbEv.set('basis:latest', {
    subject: '复验口径', scope: 'global', version: 'b9',
    at: '2026-01-05T00:00:00.000Z', source: 'direct', state: 'active',
  });
  assert.equal(planAppendRollback('mem:new', after, newerRbEv, rbReq).ok, false);

  // 用早于 T3 的旧依据（T2）尝试回退 T3 条目 -> 拒绝
  const oldBasisRb = planAppendRollback('mem:new', after, rbEv, {
    basis: { ref: 'basis:owner', subject: '复验口径', scope: 'global', version: 'b1' },
    replacement: { ref: 'mem:rb-old', version: 'v3', summary: '旧依据回退' },
  });
  assert.equal(oldBasisRb.ok, false);
});

function correctionScenario() {
  const old = { ref: 'old', subject: '复验', scope: 'global', version: 'v1', at: T1, state: 'active' };
  const basis = { ...old, ref: 'basis', source: 'direct', at: T2 };
  const evidence = new Map([['old', { ...old, source: 'proposed' }], ['basis', basis]]);
  const before = { entries: [old] };
  const candidate = {
    targetRef: old.ref, subject: old.subject, scope: old.scope, expectedVersion: old.version,
    category: 'partial-as-full-verification', basis,
    replacement: { ref: 'new', version: 'v2', summary: '实测 4 次，下游 42 项' },
  };
  const plan = planCorrections([candidate], before, evidence);
  const applied = applyInMemory(before, evidence, plan);
  return { old, basis, before, candidate, plan, evidence, after: applied.snapshot, records: applied.evidence };
}

test('恢复旧来源且更正不可读时，旧错仍失效，重复核对不能沿用失去依据的跳过结论', () => {
  const { old, after, records, candidate } = correctionScenario();
  const stale = new Map(records).set('old', { ...old, source: 'direct' });
  const read = resolveEffectiveDecisions([old, { ...after.entries[1], readable: false }], stale);
  assert.deepEqual(read.active, []);
  assert.deepEqual(read.pending.map(item => item.ref), ['new']);
  const plan = planCorrections([candidate], after, records);
  assert.equal(plan.skipped[0].status, '已更正');
  const check = evidence => verifyReadback({
    before: after, after, secondRead: after, plan, evidence,
    noChangeBasis: [
      { ref: 'old', status: '已更正', reason: '已替代' },
      { ref: 'new', status: '可沿用', reason: '已登记' },
    ],
  });
  assert.equal(check(records).ok, true);
  records.delete('new');
  assert.equal(check(records).ok, false);
  assert.equal(check(records).falsePassBlocked, true);
});

test('独立来源与快照不符或新引用已登记时不追加，回退只接受有效更正', () => {
  const { old, basis, before, candidate, evidence, after, records } = correctionScenario();
  const forward = ev => planCorrections([candidate], before, ev).netNew;
  for (const mismatch of [{ version: 'v9' }, { subject: '其他' }, { scope: 'project:other' }]) {
    assert.equal(forward(new Map(evidence).set('old', { ...evidence.get('old'), ...mismatch })), 0);
  }
  assert.equal(forward(new Map(evidence).set('new', { ...basis, subject: '其他' })), 0);
  const rb = { basis: { ...basis, ref: 'rb', at: T4 }, replacement: { ref: 'next', version: 'v3', summary: '回退' } };
  records.set('rb', rb.basis);
  const rollback = (ev, snapshot = after, request = rb) => planAppendRollback('new', snapshot, ev, request).ok;
  assert.equal(rollback(records), true);
  for (const mismatch of [{ version: 'v9' }, { source: 'proposed' }]) {
    assert.equal(rollback(new Map(records).set('new', { ...records.get('new'), ...mismatch })), false);
  }
  assert.equal(rollback(new Map(records).set('next', basis)), false);
  assert.equal(rollback(records, { entries: [old, { ...after.entries[1], origin: 'task-history', immutable: true }] }), false);
  assert.equal(rollback(records, after, { ...rb, replacement: { ...rb.replacement, ref: 'mivo-canvas:old' } }), false);
});

test('回读须有计划原件，完整保留归因和扩展字段，拒绝计划外追加', () => {
  const { before, after, records, plan, old } = correctionScenario();
  const check = (prior, entries) => verifyReadback({
    before: prior, after: { entries }, secondRead: { entries }, plan, evidence: records,
  });
  assert.equal(check({ entries: [] }, after.entries).ok, false);
  for (const extra of [{ source: 'direct', confirmedVersion: 'v1' }, { admin: true }]) {
    assert.equal(check(before, [{ ...old, ...extra }, after.entries[1]]).originalUnchanged, false);
  }
  records.set('extra', { ...old, ref: 'extra', source: 'direct' });
  assert.equal(check(before, [...after.entries, records.get('extra')]).ok, false);
});

for (const field of ['supersedes', 'basisRef']) {
  test(`回退在查询独立来源前排除更正条目的 ${field} 旧仓引用`, () => {
    const { after, records, basis } = correctionScenario();
    const request = {
      basis: { ...basis, ref: 'rb', at: T4 },
      replacement: { ref: 'next', version: 'v3', summary: '追加回退' },
    };
    records.set('rb', request.basis);
    assert.equal(planAppendRollback('new', after, records, request).ok, true);

    const excluded = 'mivo-canvas:synthetic';
    after.entries[1][field] = excluded;
    records.set(excluded, records.get(field === 'supersedes' ? 'old' : 'basis'));
    const lookups = [];
    class TrackingEvidence extends Map {
      get(ref) {
        lookups.push(ref);
        return super.get(ref);
      }
    }
    const result = planAppendRollback('new', after, new TrackingEvidence(records), request);
    assert.equal(result.ok, false);
    assert.equal(result.status, '禁止处理');
    assert.deepEqual(lookups, []);
  });
}

test('本人决定和同版采纳的方案都不能作为自身更正的独立依据', () => {
  const { before, old, candidate } = correctionScenario();
  for (const attribution of [{ source: 'direct' }, { source: 'adopted', confirmedVersion: old.version }]) {
    const evidence = new Map([[old.ref, { ...old, ...attribution }]]);
    const plan = planCorrections([{ ...candidate, basis: old }], before, evidence);
    assert.equal(plan.netNew, 0);
    assert.equal(plan.pending[0].status, '待核');
  }
});

test('有效更正不能作为自身回退的独立依据', () => {
  const { after, records } = correctionScenario();
  const result = planAppendRollback('new', after, records, {
    basis: after.entries[1],
    replacement: { ref: 'next', version: 'v3', summary: '回退' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, '待核');
});

test('回读拒绝无法按引用核对的原件和两次读取中的无效条目', () => {
  const { before, after, plan, records } = correctionScenario();
  const withExtra = (snapshot, extra) => ({ entries: [...snapshot.entries, extra] });
  for (const extra of [{ value: '改写' }, null, '非对象', { ref: ' ' }]) {
    const report = verifyReadback({
      before: withExtra(before, { value: '原件' }),
      after: withExtra(after, extra), secondRead: withExtra(after, extra), plan, evidence: records,
    });
    assert.equal(report.ok, false);
    assert.equal(report.originalUnchanged, false);
    assert.equal(report.falsePassBlocked, true);
  }
  for (const key of ['after', 'secondRead']) {
    const report = verifyReadback({
      before, after, secondRead: after, plan, evidence: records, [key]: withExtra(after, null),
    });
    assert.equal(report.ok, false);
    assert.equal(report.originalUnchanged, false);
  }
});
