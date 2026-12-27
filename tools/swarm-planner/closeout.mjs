// 只核对原入口提供的脱敏快照。没有删除、解绑定或归档权限。
// created 和 observed 都以 run、lead、完整对象引用 ref 和执行端 device 对齐。
// items 包括须保留的关联对象，prs 列出所有挂接 PR。before 是操作前最后一次复查。
import { CLOSEOUT_STEPS, stepProblems } from '../../skills/approve-exec/scripts/lib/closeout.mjs';
import { hasCloseoutMarker, toGateDecision } from '../lethe/scripts/archive-gate.mjs';
import { evaluateSafetyGates, isCindyManagedWorktree } from '../lethe/scripts/lib/branch-equivalence.mjs';

const known = value => typeof value === 'string' && value.trim() !== '';
const same = (a, b, keys) => keys.every(k => known(a?.[k]) && a[k] === b?.[k]);
const off = (o, keys) => keys.every(k => o?.[k] === false);
const list = a => Array.isArray(a) ? Array.from(a) : [];
const unique = a => Array.isArray(a) && list(a).every(known) && new Set(a).size === a.length;
const evidence = o => known(o?.source) && known(o.checkedAt) && Number.isFinite(Date.parse(o.checkedAt));
const matches = (refs, rows) => unique(refs) && Array.isArray(rows) &&
  unique(list(rows).map(r => r?.ref)) && refs.length === rows.length &&
  rows.every(r => refs.includes(r.ref));
const terminal = p => ['MERGED', 'CLOSED'].includes(p?.state);
const gitKinds = ['worktree', 'localBranch', 'remoteBranch'];

function sessionProblem(item, read, prs, lead) {
  const b = read.before;
  if (!same(item, b, ['owner', 'device', 'ref']) || b.run !== read.run || b.status !== 'active' || b.origin !== 'dispatch' || b.queuedMessages !== 0 ||
      b.pinned_at !== null || b.running !== false || b.active_turn_pid !== null ||
      !off(b, ['primary', 'shared', 'scheduleBound', 'botLinked', 'userTakenOver', 'pendingInteraction',
        'pendingUserTurn', 'lastTurnErrored', 'workerBusy', 'worktreeDirty']) ||
      !Number.isSafeInteger(b.last_activity_at) || b.last_activity_at <= 0 ||
      !unique(item.prs) || !unique(b.prs) || !matches(item.prs, b.prs.map(ref => ({ ref }))) ||
      !item.prs.every(ref => terminal(prs.get(ref)))) return '复查会话保护项、挂接 PR 和活动状态';
  if (b.received !== true) return '等待派发方确认接报';
  if (item.kind === 'worker') {
    if (item.lead !== lead || b.reviewedBy !== lead || b.workerArchived !== true) return '所属主控复核并归档成员';
  } else if (item.kind === 'lead') {
    if (item.ref !== lead || b.lead !== lead || b.handoffAccepted !== true ||
        b.managedPinReleased !== true || b.pinOwner !== lead ||
        !(b.flow === 'closed' && b.issueClosed === true ||
          b.flow === 'postLaunch' && known(b.receiver) && b.receiver !== lead)) return '保留主控，复查交接、关单与置顶归属';
  } else if (!item.prs.length) {
    const last = list(b.messages).at(-1);
    if (item.markerRequired !== true || last?.role !== 'assistant' ||
        !hasCloseoutMarker(last.content)) return '复查派单要求及最后一条助手消息';
  }
  const gate = toGateDecision({
    session: b, kind: 'dispatched', closeout: true, scheduleBound: b.scheduleBound,
    queuedMessages: b.queuedMessages, prStates: item.prs.map(ref => prs.get(ref)),
    nowMs: Date.parse(read.checkedAt),
  });
  if (!gate.archive) return '原归档检查未通过';
  return read.status === 'archived' ? null : '等待执行端归档回读';
}

function gitProblem(item, read, prs, items) {
  const b = read.before;
  const keys = ['repoRoot', 'branch', 'head', 'manager', 'snapshot'];
  if (item.kind === 'worktree') keys.push('worktreePath', 'writeScope');
  if (!same(item, b, keys) || !same(item, read, keys) ||
      !['self', 'cindy'].includes(item.manager) || b.authorized !== true ||
      !known(b.defaultBranch) || b.sessionArchived !== true ||
      !/^[a-f0-9]{40}$/.test(item.head) || ![true, false].includes(b.onDefault) ||
      !same(item, b, ['owner', 'device', 'ref']) || b.run !== read.run ||
      ![true, false].includes(b.rework) || !known(b.upstreamDefaultBranch) ||
      !off(b, ['locked', 'keep', 'occupied', 'isPrimary', 'protected', 'orcaLedgerActive',
        'dirty', 'untracked', 'activeSession', 'referenced']) ||
      /^(main|master|release\/.*|integration\/.*)$/.test(item.branch)) return '复查归属、路径、提交、内容和占用';
  if (item.kind === 'worktree' && (item.purpose !== 'write' || b.isolated !== true ||
      b.uniqueWriter !== true || !['new', 'reuse', 'extra'].includes(item.creation) ||
      (item.creation === 'extra' && b.extraApproved !== true) ||
      (b.rework !== false && item.creation === 'new') ||
      items.some(x => x !== item && x?.kind === 'worktree' &&
        (x.writeScope === item.writeScope || x.worktreePath === item.worktreePath)))) return '核对隔离写入范围及返工复用';
  const worktreePath = item.kind === 'worktree' ? item.worktreePath : undefined;
  if (isCindyManagedWorktree(worktreePath, item.repoRoot) && item.manager !== 'cindy') {
    return '托管路径与自管声明冲突，复核托管归属';
  }
  const pr = prs.get(item.pr);
  if (item.pr !== null && (!pr || pr.state !== 'MERGED' || !same(item, pr, ['branch', 'head', 'repoRoot']))) {
    return '等待同仓同提交合并证明';
  }
  if (item.kind === 'remoteBranch' && (!pr || b.remoteHead !== item.head || b.remoteRepo !== item.repoRoot)) {
    return '复查同仓远端分支和提交';
  }
  if (b.onDefault !== true && !(same(item, b.backup, ['repoRoot', 'head', 'snapshot']) &&
      b.backup.restored === true && evidence(b.backup))) return '在目标仓保全并复验恢复';
  const gate = evaluateSafetyGates({
    kind: 'branch', branch: item.branch, repoRoot: item.repoRoot, worktreePath,
    defaultBranch: b.defaultBranch, upstreamDefaultBranch: b.upstreamDefaultBranch,
    occupied: b.occupied, dirty: b.dirty, locked: b.locked, isPrimary: b.isPrimary,
    sessionEvidence: { ok: true, active: b.activeSession, terminal: b.sessionArchived === true },
    runtimeReferenced: { ok: true, referenced: b.referenced },
    prLookup: { ok: true, open: false, state: pr?.state, head: pr?.head },
    idleHours: Number.isFinite(b.idleHours) ? b.idleHours : 0,
    archivedSessionOwnership: {
      ok: true, matched: b.sessionArchived, live: b.activeSession,
      allCommitsOnDefault: b.onDefault, worktreeCleanForDirectDelete: !b.dirty && !b.untracked,
    },
  });
  if (gate.decision !== 'reclaim' || (item.manager === 'cindy' && read.reclaimedBy !== 'cindy')) return '原回收规则或托管回执未通过';
  return read.status === 'absent' ? null : '等待执行端确认不存在';
}

function problem(item, read, ctx) {
  if (item.kind === 'automation') {
    if (item.scope !== 'temporary' || !same(item, read, ['session', 'scope']) ||
        !ctx.items.some(x => x?.ref === item.session && x.device === item.device &&
          ['worker', 'session', 'lead'].includes(x.kind) && unique(x.prs) && (item.pr === null ? !x.prs.length : x.prs.includes(item.pr))) ||
        read.pr !== item.pr || (item.pr !== null && !terminal(ctx.prs.get(item.pr))) ||
        read.status !== 'absent') return '按执行端、完整会话和 PR 复查临时任务';
    return null;
  }
  if (gitKinds.includes(item.kind)) return gitProblem(item, read, ctx.prs, ctx.items);
  if (item.kind === 'team') {
    const workers = ctx.items.filter(x => x?.kind === 'worker' && x.team === item.ref);
    return item.lead === ctx.lead && read.endedBy === ctx.lead && read.status === 'ended' &&
      matches(read.workers, workers) && workers.every(x => ctx.cleared.has(x.ref)) ? null : '所属主控核对成员归档与团队结束';
  }
  if (item.kind === 'worker' && !ctx.items.some(x => x?.kind === 'team' && x.ref === item.team &&
      x.lead === ctx.lead && read.team === x.ref)) return '核对成员所属团队';
  if (['session', 'worker', 'lead'].includes(item.kind)) return sessionProblem(item, read, ctx.prs, ctx.lead);
  return '核对未知资源类型';
}

export function assessCloseout(created, observed, protectedRefs) {
  const items = list(created?.items);
  const rows = list(observed?.items);
  const prs = new Map(list(observed?.prs).map(p => [p?.ref, p]));
  const bound = same(created, observed, ['run', 'lead']) && evidence(observed);
  const delivered = bound && observed.delivery === 'accepted';
  const gaps = [];
  if (!bound || created.complete !== true || observed.complete !== true || !Array.isArray(created.items) ||
      !matches(items.map(x => x?.ref), observed.items) || !unique(protectedRefs)) gaps.push('核对本轮完整清单、归属与保护项');
  if (!matches(created?.prs, observed?.prs) || [...prs.values()].some(p => !terminal(p) ||
      p.run !== created?.run || !evidence(p) || !Object.keys(CLOSEOUT_STEPS).every(key => {
        const step = p.steps?.[key];
        return ['done', 'not_needed'].includes(step?.status) && !stepProblems(p.ref, key, step).length;
      }))) gaps.push('复查全部 PR 终态和五步证据');
  if (observed?.remoteKnown !== true || observed.orphanWorkers !== 0 ||
      observed.temporaryRemaining !== 0) gaps.push('等待执行端核清成员与临时项');
  const ctx = { items, prs, lead: created?.lead, cleared: new Set() };
  function check(item) {
    const read = rows.find(r => r?.ref === item?.ref);
    const result = (status, reason) => ({
      ref: item?.ref ?? null, status, reason, owner: item?.owner ?? null,
      source: read?.source ?? null, checkedAt: read?.checkedAt ?? null,
      recheck: status === 'pending' ? reason : '归属、版本或状态变化时复核',
    });
    if (!bound || !unique(protectedRefs) || !known(item?.owner) || !known(item.ref) ||
        !same(item, read, ['ref', 'device', 'owner', 'kind']) || read.run !== created.run ||
        !evidence(read) || read.online !== true || rows.filter(r => r?.ref === item.ref).length !== 1) {
      return result('pending', '补齐本轮唯一归属与执行端回读');
    }
    if (protectedRefs.includes(item.ref)) {
      if (item.kind === 'automation' && ['shared', 'user', 'other'].includes(item.scope) &&
          read.scope === item.scope && read.bindingVerified === true && read.status === 'unchanged') return result('retained', '保留共用或他人绑定');
      return result('pending', '保持保护，等待所属方复核');
    }
    if (read.authorized !== true || read.revoked !== false) return result('pending', '复查本轮授权或撤回限制');
    const reason = problem(item, read, ctx);
    if (reason) return result('pending', reason);
    ctx.cleared.add(item.ref);
    return result('cleared', '已核清执行端回读');
  }
  const results = items.map(x => x?.kind === 'team' ? null : check(x));
  results.forEach((r, i) => { if (!r) results[i] = check(items[i]); });
  const clean = !gaps.length && results.every(r => r.status !== 'pending');
  return { delivered, clean, complete: delivered && clean, items: results, gaps };
}
