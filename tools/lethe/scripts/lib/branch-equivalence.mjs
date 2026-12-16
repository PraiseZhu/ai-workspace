// 全设备扫地僧核心裁决引擎：
//   1. evaluateBranchEquivalence：基于 git merge-tree --write-tree 精确识别 Squash/子分支并入，
//      同时数学级排除「刚建 0 提交空分支」与「合入后又被 main revert 的分支」。
//   2. evaluateSafetyGates：8 道防误删硬闸门（独立求 OR、收集全部理由、fail-closed）
//      + 6 路防漏删分类（PR_MERGED / PR_CLOSED / MERGED_EQUIVALENT / DETACHED_SCRATCH / ZOMBIE_REGISTRATION / EMPTY_ABANDONED）。
import { spawnSync } from 'node:child_process';
import { isForbiddenPath } from './cindy-profile.mjs';

const DEFAULT_PROTECTED_BRANCHES = new Set([
  'main',
  'master',
  'develop',
  'development',
  'release',
]);

const KEEP_NAME_RE = /(?:^|[/_.-])keep(?:[/_.-]|$)/i;
const PROTECTED_PREFIX_RE = /^(?:release\/|integration\/)/i;
const AUTOMATION_SEGMENTS = new Set(['_ops', 'state']);

const DEFAULT_GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  LC_ALL: 'C',
};

function defaultGit(repoRoot, args, { timeout = 20_000 } = {}) {
  const res = spawnSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    timeout,
    env: DEFAULT_GIT_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? -1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    error: res.error ? String(res.error.message || res.error) : null,
  };
}

export function isProtectedBranchName(branch, extraProtected = []) {
  if (!branch || typeof branch !== 'string') return false;
  if (DEFAULT_PROTECTED_BRANCHES.has(branch)) return true;
  if (PROTECTED_PREFIX_RE.test(branch)) return true;
  if (extraProtected.includes(branch)) return true;
  return false;
}

export function hasKeepName(name) {
  return Boolean(name && KEEP_NAME_RE.test(String(name)));
}

export function hasAutomationSegment(targetPath) {
  if (!targetPath) return false;
  return String(targetPath)
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => AUTOMATION_SEGMENTS.has(seg));
}

/**
 * 判断本地分支相对远端默认分支（如 origin/main）的等价关系。
 * 返回值 kind:
 *   - 'zero-ahead'        : 0 独有提交（刚建空分支或与基线完全相同，绝不按「已合并」处理）
 *   - 'ancestor-merged'   : 有独有提交但已普通合并（不会出现 ahead>=1 且 ancestor，仅作防御分支）
 *   - 'merged-equivalent' : ahead >= 1 且相对分叉点有真实 diff，且 git merge-tree(defaultRef, branch) === defaultRef^{tree}
 *                           （Squash 合并 / /swarm 子分支已并入且未被主线 revert）
 *   - 'noop-commits-only' : ahead >= 1 但相对分叉点零文件 diff（纯空提交/互相抵消提交，不按已合并删）
 *   - 'diverged'          : 有尚未并入默认分支的真实改动（或被主线 revert 了），必须保留
 *   - 'shallow-unproven'  : 浅克隆缺少祖先证据，保留并单次报告
 *   - 'error'             : git 探针失败，fail-closed 保留
 */
export function evaluateBranchEquivalence(repoRoot, defaultRef, branchRef, { gitFn = defaultGit } = {}) {
  const counts = gitFn(repoRoot, ['rev-list', '--left-right', '--count', `${defaultRef}...${branchRef}`]);
  if (!counts.ok) {
    return { kind: 'error', reason: `rev-list 失败: ${counts.stderr || counts.error || counts.status}` };
  }
  const parts = counts.stdout.split(/\s+/);
  if (parts.length !== 2) {
    return { kind: 'error', reason: `rev-list 输出异常: ${counts.stdout}` };
  }
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (!Number.isFinite(behind) || !Number.isFinite(ahead)) {
    return { kind: 'error', reason: `rev-list 非数字: ${counts.stdout}` };
  }

  const baseRes = gitFn(repoRoot, ['merge-base', defaultRef, branchRef]);
  if (!baseRes.ok || !baseRes.stdout) {
    if (baseRes.status === 1 && !baseRes.error && !baseRes.stderr) {
      const shallow = gitFn(repoRoot, ['rev-parse', '--is-shallow-repository']);
      if (shallow.ok && shallow.stdout === 'true') {
        const ancestor = gitFn(repoRoot, ['merge-base', '--is-ancestor', branchRef, defaultRef]);
        if (ancestor.ok) return { kind: 'zero-ahead', ahead: 0, behind };
        if (ancestor.status === 1 && !ancestor.error && !ancestor.stderr) {
          return { kind: 'shallow-unproven', reason: '浅克隆缺少分支已并入默认分支的证据' };
        }
      }
      if (shallow.ok && shallow.stdout === 'false') return { kind: 'diverged', ahead, behind };
    }
    return { kind: 'error', reason: `merge-base 失败: ${baseRes.stderr || baseRes.error || baseRes.status}` };
  }
  const mergeBase = baseRes.stdout;

  if (ahead === 0) {
    return { kind: 'zero-ahead', ahead: 0, behind, mergeBase };
  }

  // 检查分支自身相对分叉点是否真改了文件（排除纯空提交）
  const diffRes = gitFn(repoRoot, ['diff', '--quiet', mergeBase, branchRef]);
  if (diffRes.error || (diffRes.status !== 0 && diffRes.status !== 1)) {
    return { kind: 'error', reason: `diff 校验失败: ${diffRes.stderr || diffRes.error || diffRes.status}` };
  }
  const hasRealDiff = diffRes.status === 1;
  if (!hasRealDiff) {
    return { kind: 'noop-commits-only', ahead, behind, mergeBase };
  }

  const defaultTreeRes = gitFn(repoRoot, ['rev-parse', `${defaultRef}^{tree}`]);
  if (!defaultTreeRes.ok || !defaultTreeRes.stdout) {
    return { kind: 'error', reason: `defaultRef tree 解析失败: ${defaultTreeRes.stderr || defaultTreeRes.error}` };
  }
  const defaultTreeOid = defaultTreeRes.stdout;

  // Git 2.38+ 纯内存三方合并：若合入最新默认分支后树 OID 与默认分支完全相等，
  // 则该分支的全部改动此刻已完整存在于默认分支中（未被主线 revert）。
  const mergeTreeRes = gitFn(repoRoot, ['merge-tree', '--write-tree', defaultRef, branchRef]);
  if (mergeTreeRes.error) {
    return { kind: 'error', reason: `merge-tree 不可用: ${mergeTreeRes.error}` };
  }
  if (mergeTreeRes.status === 0) {
    const mergedTreeOid = mergeTreeRes.stdout.split(/\r?\n/)[0]?.trim();
    if (mergedTreeOid && mergedTreeOid === defaultTreeOid) {
      return { kind: 'merged-equivalent', ahead, behind, mergeBase, treeOid: mergedTreeOid };
    }
  }
  return { kind: 'diverged', ahead, behind, mergeBase };
}

/**
 * 本地 git 是否已证明这个对象的内容全部在默认分支里（不依赖 GitHub）：
 *   - detached 工作树的提交是默认分支的祖先；
 *   - 命名分支 0 独有提交（zero-ahead），或 merge-tree 证实已等价并入（merged-equivalent）。
 * 工作区有未提交改动的不算，那部分内容 git 里没有。
 */
export function hasLocalContainmentProof(candidate) {
  if (!candidate || candidate.dirty) return false;
  if (candidate.kind === 'detached') return candidate.detachedOnDefault === true;
  if (candidate.kind === 'branch') {
    const kind = candidate.equivalence?.kind;
    if (hasUpstreamContainment(candidate)) return false;
    return kind === 'zero-ahead' || kind === 'merged-equivalent';
  }
  return false;
}

function hasUpstreamContainment(candidate) {
  const source = candidate.equivalence?.containedBy;
  return typeof source === 'string' && source.startsWith('upstream/');
}

/**
 * PR 查询失败是不是「再查也一样」的固定情况（App 没装到该账号、仓库解析不到、没有可用的查询通道）。
 * 网络、限流、5xx、超时这类临时故障不算：这时 PR 可能正开着只是看不见，照旧阻断，下一轮再查。
 */
export function isDeterministicLookupFailure(reason) {
  return /App 没装到账号|not installed on|Could not resolve to a Repository|没有可识别的|缺少可核实的 PR 关联/i.test(String(reason || ''));
}

export const DEFAULT_POLICY = {
  scratchIdleHours: 24,
  equivalentBranchIdleHours: 48,
  emptyBranchProtectHours: 72,
  protectedBranches: ['main', 'master', 'develop', 'development', 'release'],
};

/**
 * 8 道防误删硬闸门（独立求 OR，不短路，收集全部拒因）+ 6 路防漏删分类。
 *
 * candidate 结构：
 * {
 *   kind: 'branch' | 'detached' | 'zombie-registration',
 *   repoRoot: string,
 *   defaultBranch: string,
 *   branch?: string | null,
 *   headOid?: string | null,
 *   worktreePath?: string | null,
 *   isPrimary?: boolean,
 *   locked?: boolean,
 *   hasKeepSentinel?: boolean,
 *   dirty?: boolean,
 *   occupied?: boolean | 'unknown',      // true 或 'unknown' 均视为占用
 *   sessionEvidence?: { ok: boolean, active?: boolean, terminal?: boolean, reason?: string },
 *   runtimeReferenced?: { ok: boolean, referenced?: boolean, reason?: string },
 *   orcaLedgerActive?: boolean,
 *   prLookup?: { ok: boolean, open?: boolean, state?: 'MERGED' | 'CLOSED' | null, number?: number, reason?: string },
 *   equivalence?: { kind: string, ahead?: number, behind?: number, reason?: string },
 *   detachedOnDefault?: boolean,
 *   idleHours?: number,                  // 距离最近一次修改/reflog/mtime 的小时数
 * }
 */
export function isUntrackedOnlyCandidate(candidate) {
  if (!candidate || !candidate.dirty) return false;
  if (candidate.trackedDirty === true) return false;
  if (candidate.dirtyKind === 'tracked' || candidate.dirtyKind === 'unknown') return false;
  return candidate.untrackedOnly === true || candidate.dirtyKind === 'untracked-only';
}

/**
 * 按分支名查不到 PR 时，用分支/工作树末端提交精确匹配已合并 PR 的 head 提交。
 * 末端比该 head 多 1 个提交时 OID 不等，不会误判为已合并。
 */
export function resolveMergedPrByHead(headOid, mergedPrs) {
  if (!headOid || typeof headOid !== 'string' || !mergedPrs) return null;
  const list = mergedPrs instanceof Set
    ? [...mergedPrs]
    : mergedPrs instanceof Map
      ? [...mergedPrs.entries()].map(([head, pr]) => (typeof pr === 'object' && pr ? { head, ...pr } : { head, number: pr }))
      : Array.isArray(mergedPrs)
        ? mergedPrs
        : [];
  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string') {
      if (item === headOid) return { number: null, head: headOid };
      continue;
    }
    if (item.state && item.state !== 'MERGED') continue;
    const prHead = item.head ?? item.headSha ?? item.headRefOid ?? null;
    if (prHead && prHead === headOid) {
      return { number: item.number ?? null, head: prHead };
    }
  }
  return null;
}

export function resolveEffectivePrLookup(candidate) {
  const prLookup = candidate?.prLookup;
  if (!prLookup) return prLookup;
  if (!prLookup.ok || prLookup.open || prLookup.state) return prLookup;
  const mergedList = candidate.mergedPrs ?? candidate.mergedPrHeads ?? prLookup.mergedPrs ?? prLookup.mergedPrHeads;
  const matched = resolveMergedPrByHead(candidate.headOid, mergedList);
  if (!matched) return prLookup;
  return {
    ok: true,
    open: false,
    state: 'MERGED',
    number: matched.number,
    head: matched.head,
    matchedBy: 'head',
  };
}

export function isCindyManagedWorktree(worktreePath, repoRoot) {
  if (!worktreePath) return false;
  const path = worktreePath.replaceAll('\\', '/');
  const root = repoRoot?.replaceAll('\\', '/').replace(/\/+$/, '');
  // The owning checkout can itself sit inside an unrelated Cindy worktree.
  const location = root && path.startsWith(`${root}/`) ? path.slice(root.length) : path;
  return /(?:^|\/)\.cindy-worktrees(?:$|\/)/i.test(location);
}

function allowsArchivedSessionManagedWorktree(candidate, prLookup) {
  const ownership = candidate?.archivedSessionOwnership;
  if (!ownership) return false;
  if (!ownership.ok) return true;
  if (!ownership.matched) return false;
  const hasPrTerminal = Boolean(
    prLookup?.ok && !prLookup.open
      && (prLookup.state === 'MERGED' || prLookup.state === 'CLOSED'),
  );
  return !hasPrTerminal;
}

function allowsMergedPrManagedWorktree(candidate, prLookup) {
  if (!prLookup?.ok || prLookup.open || prLookup.state !== 'MERGED') return false;
  if (candidate.kind === 'detached') return true;
  const ownership = candidate?.archivedSessionOwnership;
  if (ownership?.ok === true && !ownership.live && (ownership.matched === false || (candidate.idleHours ?? 0) >= 24)) {
    return true;
  }
  return false;
}

export function evaluateSafetyGates(candidate, policy) {
  const effectivePr = resolveEffectivePrLookup(candidate);
  const normalized = effectivePr !== candidate?.prLookup ? { ...candidate, prLookup: effectivePr } : candidate;
  const managedWorktree = isCindyManagedWorktree(normalized.worktreePath, normalized.repoRoot);
  const allowedByMergedPr = managedWorktree && allowsMergedPrManagedWorktree(normalized, effectivePr);
  if (managedWorktree
      && !allowsArchivedSessionManagedWorktree(normalized, effectivePr)
      && !allowedByMergedPr) {
    return { decision: 'keep', action: 'none', pathKind: null, reasons: ['Cindy 会话工作树由 Cindy 回收'] };
  }
  const verdict = evaluateCleanupEligibility(normalized, policy);
  if (allowedByMergedPr && verdict.decision === 'reclaim') {
    return { ...verdict, allowCindyManaged: true };
  }
  return verdict;
}

/** Use the ordinary eligibility checks when considering archiving the owning sessions. */
export function canArchiveWorktreeSessions(candidate, policy) {
  const effectivePr = resolveEffectivePrLookup(candidate);
  const afterArchive = {
    ...candidate,
    ...(effectivePr !== candidate?.prLookup ? { prLookup: effectivePr } : {}),
    sessionEvidence: { ok: true, active: false, terminal: true },
    ...(candidate?.archivedSessionOwnership?.ok === true ? { archivedSessionOwnership: null } : {}),
  };
  return evaluateCleanupEligibility(afterArchive, policy).decision === 'reclaim';
}

function evaluateCleanupEligibility(candidate, policyInput = {}) {
  const policy = { ...DEFAULT_POLICY, ...policyInput };
  const reasons = [];
  const blocked = [];
  const hasPrTerminal = Boolean(
    candidate.prLookup?.ok && !candidate.prLookup.open
      && (candidate.prLookup.state === 'MERGED' || candidate.prLookup.state === 'CLOSED'),
  );
  const ownership = candidate.archivedSessionOwnership || null;
  const isArchivedSessionCandidate = Boolean(
    candidate.kind === 'branch' && ownership && (!ownership.ok || ownership.matched) && !hasPrTerminal,
  );
  const archivedMeta = isArchivedSessionCandidate ? { archivedSession: true } : {};

  // Gate 0: 硬黑名单与系统红线（含 Windows LocationLock）
  if (isForbiddenPath(candidate.repoRoot) || isForbiddenPath(candidate.worktreePath)) {
    reasons.push('命中系统/定位锁硬黑名单路径，严禁触碰');
    return { decision: 'keep', action: 'none', pathKind: null, ...archivedMeta, reasons };
  }

  // Path 4 专用：物理目录已消失的僵尸 worktree 注册残根
  if (candidate.kind === 'zombie-registration') {
    if (candidate.isPrimary) reasons.push('主仓库检出根不可清理');
    if (candidate.locked) reasons.push('工作树处于 locked 状态');
    if (hasKeepName(candidate.worktreePath) || hasKeepName(candidate.branch)) reasons.push('名称含 keep 保留标记');
    if (hasAutomationSegment(candidate.worktreePath)) reasons.push('位于 _ops/state 自动化目录下');
    if (candidate.sessionEvidence && (!candidate.sessionEvidence.ok || candidate.sessionEvidence.active)) {
      blocked.push(candidate.sessionEvidence.reason || '存在未归档或状态未知的关联会话');
    }
    if (candidate.runtimeReferenced && (!candidate.runtimeReferenced.ok || candidate.runtimeReferenced.referenced)) {
      blocked.push(candidate.runtimeReferenced.reason || '存在运行态引用');
    }
    if (candidate.orcaLedgerActive) reasons.push('仍在 Orca worktree-ledger 活跃台账中');

    if (reasons.length || blocked.length) {
      return { decision: blocked.length ? 'blocked' : 'keep', action: 'none', pathKind: 'ZOMBIE_REGISTRATION', reasons: [...reasons, ...blocked] };
    }
    return { decision: 'reclaim', action: 'prune-zombie-registration', pathKind: 'ZOMBIE_REGISTRATION', reasons: ['物理目录已缺失且无锁/无活跃会话引用，可安全清理僵尸登记'] };
  }

  // Gate 1: 保护分支与主检出保护
  if (candidate.branch && (candidate.branch === candidate.defaultBranch || candidate.branch === candidate.upstreamDefaultBranch
      || isProtectedBranchName(candidate.branch, policy.protectedBranches))) {
    reasons.push(`受保护分支（${candidate.branch}）永不删除`);
  }
  if (candidate.isPrimary && !candidate.branch) {
    reasons.push('主仓库检出根不可删除');
  }

  // Gate 2: 人工与自动化保留哨兵
  if (candidate.hasKeepSentinel) reasons.push('存在 .worktree-keep 哨兵文件');
  if (hasKeepName(candidate.branch) || hasKeepName(candidate.worktreePath)) reasons.push('分支或路径名包含 keep 保留标记');
  if (candidate.locked) reasons.push('工作树处于 git locked 状态');
  if (hasAutomationSegment(candidate.worktreePath)) reasons.push('位于 _ops/state 自动化目录下');

  // Gate 5: 活跃会话、运行态依赖与 Orca 台账
  if (!candidate.sessionEvidence || !candidate.sessionEvidence.ok) {
    blocked.push(candidate.sessionEvidence?.reason || 'Cindy 会话状态不可读（fail-closed）');
  } else if (candidate.sessionEvidence.active) {
    reasons.push('存在未归档的活跃关联会话');
  }
  if (ownership) {
    if (!ownership.ok) {
      const msg = ownership.reason || '本机会话记录读不到，暂缓收尾';
      if (!blocked.includes(msg)) blocked.push(msg);
    } else if (ownership.matched && ownership.live && !reasons.includes('存在未归档的活跃关联会话')) {
      reasons.push('用过这个工作树的会话还没归档');
    }
  }
  if (candidate.runtimeReferenced && (!candidate.runtimeReferenced.ok || candidate.runtimeReferenced.referenced)) {
    blocked.push(candidate.runtimeReferenced.reason || '存在运行依赖引用或运行依赖配置不可读');
  }
  if (candidate.orcaLedgerActive) {
    reasons.push('位于 Orca worktree-ledger 活跃台账中');
  }

  // Gate 6: 进程占用门（macOS lsof/ps 与 Windows Win32_Process，unknown 也视为占用）
  if (candidate.occupied === true) {
    reasons.push('检测到本机进程正在占用该工作树');
  } else if (candidate.occupied === 'unknown' || candidate.occupied === undefined) {
    if (candidate.worktreePath) blocked.push('进程占用探针不可用或超时（fail-closed 保留）');
  }

  // Gate 4: GitHub PR 在途门（App 未装到该组织时属于已知只读跳过，走 keep 不计故障阻塞）
  // PR 因固定原因查不到、且本地 git 已证明内容全在默认分支里时，不再阻断，交给下面的冷却规则。
  // 临时故障（网络、限流等）不放行：PR 可能正开着只是这一轮看不见。
  if (hasUpstreamContainment(candidate) && (candidate.equivalence.upstreamVerified !== true
      || candidate.prLookup?.ok !== true || candidate.prLookup.open !== false)) {
    reasons.push('upstream 来源或 origin PR 状态未获确认，保留分支');
  } else if (candidate.prLookup) {
    if (!candidate.prLookup.ok) {
      if (!isArchivedSessionCandidate && hasLocalContainmentProof(candidate) && isDeterministicLookupFailure(candidate.prLookup.reason)) {
        // 内容已在默认分支：不记拒因
      } else if (/App 没装到账号|not installed on/i.test(String(candidate.prLookup.reason || ''))) {
        reasons.push('GitHub App 未安装至该仓库所属账号，保守保留本地分支（已知只读跳过）');
      } else {
        blocked.push(candidate.prLookup.reason || 'GitHub PR 查询失败（fail-closed 保留）');
      }
    } else if (candidate.prLookup.open) {
      reasons.push(candidate.prLookup.reason || '存在尚未关闭的 OPEN PR');
    }
  }

  // 主仓库停在非默认分支时必须完全干净才允许切回默认分支；无 PR 的已归档会话分支在主检出上一律保留
  if (isArchivedSessionCandidate && candidate.isPrimary) {
    reasons.push('主检出当前分支，保留');
  } else if (candidate.isPrimary && candidate.dirty) {
    reasons.push('主仓库存在未提交改动，保留现场与当前分支');
  }
  if (isArchivedSessionCandidate && ownership?.ok && ownership.matched) {
    if (ownership.pathAlias) {
      blocked.push('工作树路径存在别名，需核实身份');
    }
    if (candidate.platform === 'win32' && candidate.worktreePath && ownership.worktreeCleanForDirectDelete === false) {
      reasons.push('Windows 工作树存在未提交改动，暂不自动回收以防丢数据');
    }
  }

  // 若 8 道硬门中已有任意命中，直接拒绝（不短路，已收集全量理由）
  if (reasons.length || blocked.length) {
    return {
      decision: blocked.length ? 'blocked' : 'keep',
      action: 'none',
      pathKind: null,
      ...archivedMeta,
      reasons: [...reasons, ...blocked],
    };
  }

  const idleHours = typeof candidate.idleHours === 'number' && Number.isFinite(candidate.idleHours) ? candidate.idleHours : 0;

  // ── 路径分类（6 路防漏删矩阵） ─────────────────────────────────────────────

  // Path 3: 无分支 detached 工作树（含已合并 PR 审查/临时检出）
  if (candidate.kind === 'detached') {
    const prMerged = Boolean(candidate.prLookup?.ok && !candidate.prLookup.open && candidate.prLookup.state === 'MERGED');
    const untrackedOnly = isUntrackedOnlyCandidate(candidate);
    if (candidate.dirty) {
      if (prMerged && untrackedOnly) {
        if (!candidate.sessionEvidence.terminal && idleHours < policy.scratchIdleHours) {
          return { decision: 'keep', action: 'none', pathKind: null, reasons: [`无归档会话的 detached 工作树静默不足 ${policy.scratchIdleHours} 小时（当前 ${idleHours.toFixed(1)}h）`] };
        }
        const prLabel = candidate.prLookup.number ? ` #${candidate.prLookup.number}` : '';
        return {
          decision: 'reclaim',
          action: 'remove-detached-worktree',
          pathKind: 'DETACHED_PR_MERGED',
          untrackedOnly: true,
          preserveRecovery: true,
          reasons: [`detached 工作树 HEAD 对应已合并 PR${prLabel}，仅含未跟踪文件，先存恢复包再回收`],
        };
      }
      return {
        decision: 'keep',
        action: 'none',
        pathKind: null,
        reasons: [untrackedOnly ? 'detached 工作树有未跟踪文件且无已合并 PR，保留' : 'detached 工作树有已跟踪改动，保留'],
      };
    }
    // 临时检出删的时候不留恢复包，所以只认已合并的 PR：关闭未合并的 PR 内容不在默认分支里。
    const contentSafe = Boolean(candidate.detachedOnDefault || prMerged || candidate.equivalence?.kind === 'merged-equivalent');
    if (!contentSafe) {
      return { decision: 'keep', action: 'none', pathKind: null, reasons: ['detached 工作树含未并入默认分支的提交，保留'] };
    }
    if (!candidate.sessionEvidence.terminal && idleHours < policy.scratchIdleHours) {
      return { decision: 'keep', action: 'none', pathKind: null, reasons: [`无归档会话的 detached 工作树静默不足 ${policy.scratchIdleHours} 小时（当前 ${idleHours.toFixed(1)}h）`] };
    }
    if (prMerged) {
      const prLabel = candidate.prLookup.number ? ` #${candidate.prLookup.number}` : '';
      return {
        decision: 'reclaim',
        action: 'remove-scratch-worktree',
        pathKind: 'DETACHED_PR_MERGED',
        reasons: [`detached 工作树 HEAD 对应已合并 PR${prLabel}、工作区干净且无活跃会话占用`],
      };
    }
    return {
      decision: 'reclaim',
      action: 'remove-scratch-worktree',
      pathKind: 'DETACHED_SCRATCH',
      reasons: ['detached 临时工作树干净、提交已进入默认分支且满足冷却条件'],
    };
  }

  // 命名分支的动作选择
  const branchAction = candidate.isPrimary
    ? 'switch-primary-and-delete-branch'
    : candidate.worktreePath
      ? 'remove-worktree-and-branch'
      : 'delete-branch';

  // Path 1: PR 已合并或已关闭
  if (hasPrTerminal) {
    const prMerged = candidate.prLookup.state === 'MERGED';
    const untrackedOnly = isUntrackedOnlyCandidate(candidate);
    const prLabel = candidate.prLookup.number ? ` #${candidate.prLookup.number}` : '';
    if (candidate.worktreePath && candidate.dirty && !policy.allowDirtyMergedWorktree) {
      if (prMerged && untrackedOnly) {
        if (!candidate.sessionEvidence.terminal && idleHours < policy.scratchIdleHours) {
          return { decision: 'keep', action: 'none', pathKind: null, reasons: [`无明确终态会话的工作树静默不足 ${policy.scratchIdleHours} 小时，延后回收`] };
        }
        return {
          decision: 'reclaim',
          action: branchAction,
          pathKind: 'PR_MERGED',
          untrackedOnly: true,
          preserveRecovery: true,
          reasons: [`关联 PR${prLabel} 已合并，工作树仅含未跟踪文件，先存恢复包再回收`],
        };
      }
      return {
        decision: 'keep',
        action: 'none',
        pathKind: null,
        reasons: [
          untrackedOnly
            ? '已关未合并 PR 对应工作树仍有未跟踪文件，保守保留并计入积压提醒'
            : '已合/已关 PR 对应工作树有已跟踪改动，保守保留并计入积压提醒',
        ],
      };
    }
    // 若关联工作树不在 Cindy 已归档会话名下（例如外部 CLI / Antigravity 创建），仍要求最小 24h 冷却或仅分支无工作树
    if (candidate.worktreePath && !candidate.sessionEvidence.terminal && idleHours < policy.scratchIdleHours) {
      return { decision: 'keep', action: 'none', pathKind: null, reasons: [`无明确终态会话的工作树静默不足 ${policy.scratchIdleHours} 小时，延后回收`] };
    }
    return {
      decision: 'reclaim',
      action: branchAction,
      pathKind: prMerged ? 'PR_MERGED' : 'PR_CLOSED',
      reasons: [`关联 PR${prLabel} 已${prMerged ? '合并' : '关闭'}`],
    };
  }

  // Path 6: 所属会话已归档/已删除且无关联 PR 的本地分支和工作树（复用 PR #28 归属与直删/存包口径）
  if (ownership?.ok && ownership.matched && !ownership.live
      && (!candidate.prLookup || (candidate.prLookup.ok && !candidate.prLookup.open && !candidate.prLookup.state))) {
    if (candidate.isPrimary) {
      return { decision: 'keep', action: 'none', pathKind: null, archivedSession: true, reasons: ['主检出当前分支，保留'] };
    }
    const skipRecovery = Boolean(
      !candidate.dirty
        && ownership.allCommitsOnDefault === true
        && ownership.worktreeCleanForDirectDelete === true,
    );
    return {
      decision: 'reclaim',
      action: candidate.worktreePath ? 'remove-worktree-and-branch' : 'delete-branch',
      pathKind: 'ARCHIVED_SESSION',
      skipRecovery,
      archivedSession: true,
      reasons: [
        skipRecovery
          ? '所属会话已归档且无 PR，内容已在默认分支且工作树干净，直接删除'
          : '所属会话已归档且无 PR，先存恢复包并复验再删除',
      ],
    };
  }

  // 以下为「无关联 PR」的命名分支，依赖 equivalence 精确甄别
  const eq = candidate.equivalence;
  if (eq?.kind === 'shallow-unproven') {
    return { decision: 'keep', action: 'none', pathKind: null, reasons: [eq.reason] };
  }
  if (!eq || eq.kind === 'error') {
    return { decision: 'blocked', action: 'none', pathKind: null, reasons: [eq?.reason || '分支等价性探针失败（fail-closed）'] };
  }

  // Gate 3 + Path 5: 0 独有提交新分支保护（防误杀刚建的空分支）
  if (eq.kind === 'zero-ahead') {
    if (candidate.dirty) {
      return { decision: 'keep', action: 'none', pathKind: null, reasons: ['0 提交分支工作区存在未提交改动，保留'] };
    }
    if (idleHours < policy.emptyBranchProtectHours) {
      return { decision: 'keep', action: 'none', pathKind: null, reasons: [`新建 0 提交空分支保护期内（${idleHours.toFixed(1)}h < ${policy.emptyBranchProtectHours}h），防止误删待开工分支`] };
    }
    const zeroReason = eq.containedBy
      ? `分支尖端已在 ${eq.containedBy}，静默超过 ${policy.emptyBranchProtectHours} 小时，无未提交改动与活跃引用`
      : (eq.behind ?? 0) > 0
      ? `分支提交已全部并入默认分支（ahead=0, behind=${eq.behind}）且静默超过 ${policy.emptyBranchProtectHours} 小时，无未提交改动与活跃引用`
      : `0 提交空壳分支已静默超过 ${policy.emptyBranchProtectHours} 小时且无未提交改动与活跃引用`;
    return {
      decision: 'reclaim',
      action: branchAction,
      pathKind: 'EMPTY_ABANDONED',
      reasons: [zeroReason],
    };
  }

  // Path 2: Squash / /swarm 子分支等价已并入默认分支（且未被 main revert）
  if (eq.kind === 'merged-equivalent') {
    if (candidate.dirty) {
      return { decision: 'keep', action: 'none', pathKind: null, reasons: ['已等价并入分支的工作树仍有未提交改动，保留待确认'] };
    }
    if (idleHours < policy.equivalentBranchIdleHours) {
      return { decision: 'keep', action: 'none', pathKind: null, reasons: [`无 PR 已等价并入分支静默不足 ${policy.equivalentBranchIdleHours} 小时（当前 ${idleHours.toFixed(1)}h），等待冷却窗`] };
    }
    return {
      decision: 'reclaim',
      action: branchAction,
      pathKind: 'MERGED_EQUIVALENT',
      reasons: [`merge-tree 证实分支改动已完整并入默认分支（ahead=${eq.ahead}）且静默超过 ${policy.equivalentBranchIdleHours}h`],
    };
  }

  if (eq.kind === 'noop-commits-only') {
    return { decision: 'keep', action: 'none', pathKind: null, reasons: ['分支仅含空提交/零 diff 提交且无关联 PR，保守保留'] };
  }

  // diverged：含未并入主线的真实改动（或主线已 revert），坚决保留
  return { decision: 'keep', action: 'none', pathKind: null, reasons: [`含未并入默认分支的独有改动（ahead=${eq.ahead}）且无已合并/已关闭 PR，保留`] };
}
