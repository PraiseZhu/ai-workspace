// @ts-check
import { readFileSync } from 'node:fs';

const OPUS_56_RE = /(?:^|[^a-z0-9])(?:claude[-_.\s/]*)?opus[-_.\s/]*5[-_.\s]?6(?=$|[^0-9])|(?:^|[^a-z0-9])claude[-_.\s/]*5[-_.\s]?6[-_.\s/]*opus(?=$|[^0-9])/i;

function modelCandidates(input) {
  if (typeof input === 'string') return [input];
  if (!input || typeof input !== 'object') return [];
  const out = [];
  if (typeof input.model === 'string') out.push(input.model);
  if (typeof input.merged?.model === 'string') out.push(input.merged.model);
  if (input.current_route && typeof input.current_route === 'object') {
    if (typeof input.current_route.model === 'string') out.push(input.current_route.model);
    if (typeof input.current_route.merged?.model === 'string') out.push(input.current_route.merged.model);
  }
  return out;
}

export function isOpus56(input) {
  return modelCandidates(input).some(value => OPUS_56_RE.test(value.trim()));
}

function classifyRole(role) {
  const clean = typeof role === 'string' ? role.trim().toLowerCase() : '';
  if (/^(?:restricted[-_\s]?exec(?:utor)?|受限执行|isolated[-_\s]?creative)$/.test(clean)) return 'restricted-exec';
  if (/^(?:build|lead|director|controller|scheduler|dispatcher|backup[-_\s]?lead|主控|派工主控|视频主控|总控|导演|备用主控|调度)$/.test(clean)) {
    return 'controller';
  }
  if (/^(?:reviewer?|qc|qc[-_]?b|verifier|acceptor|审查员?|独立审查|首位验片员|第二位验片员|验片员|终验|验收)$/.test(clean)) {
    return 'reviewer';
  }
  if (/^(?:author|make|maker|tester|e2e|handtest|作者|制作|测试员)$/.test(clean)) return 'author';
  return 'other';
}

// 只消费 get_task_digest 的 current_route，不能从计划路由推断实际来源。
export function seat(route, role = '作者') {
  const clean = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
  const raw = clean(route?.model);
  const model = raw === 'n/a' ? '' : raw.split('/').at(-1);
  const harness = clean(route?.harness).replace(/^claude-code$/, 'cc').replace(/^(antigravity|agy)$/, 'acp');
  if (!['acp', 'codex', 'pi', 'cc'].includes(harness) ||
      !model || /^(unknown|null|undefined|auto|default|n\/a|-)$/.test(model)) {
    throw new Error(`缺少${role}真实模型或 harness，请用 get_task_digest 补齐 current_route`);
  }
  return { model, harness };
}

/**
 * 统一实际身份与角色裁决：接收派工回执或 current_route 与角色，返回是否允许当主控或受限执行。
 * Opus 5.6 永远不能担任主控、备用主控、调度、独立审查、终验或工作台作者；仅受限执行角色在技术隔离下可进一步核验。
 */
export function checkSeatRole(input, role = '主控') {
  let route = input;
  if (typeof input === 'string') {
    let parsed;
    try { parsed = JSON.parse(input); } catch {
      throw new Error(`请用 get_task_digest 补齐${role}的真实会话回执和 current_route`);
    }
    route = parsed?.current_route ?? parsed;
  } else if (input && typeof input === 'object' && 'current_route' in input) {
    route = input.current_route;
  }
  const observed = seat(route, role);
  const restricted = isOpus56(route) || isOpus56(observed.model);
  const roleKind = classifyRole(role);
  if (restricted) {
    const allowed = roleKind === 'restricted-exec';
    return {
      ...observed,
      restricted: true,
      role: roleKind,
      allowController: false,
      allowRestrictedExec: true,
      allowed,
      reason: allowed ? null : `Opus 5.6 禁止担任${role}（仅允许在技术隔离下执行既定受限任务）`,
    };
  }
  return {
    ...observed,
    restricted: false,
    role: roleKind,
    allowController: true,
    allowRestrictedExec: false,
    allowed: true,
    reason: null,
  };
}

export function assertRoleAllowed(input, role = '主控') {
  const verdict = checkSeatRole(input, role);
  if (!verdict.allowed) throw new Error(verdict.reason || `模型禁止担任${role}`);
  return verdict;
}

export function assertIndependent(author, reviewer) {
  const a = seat(author);
  const b = seat(reviewer, '审查员');
  const conflicts = ['model', 'harness'].filter(k => a[k] === b[k]);
  if (conflicts.length) {
    const next = a.harness === 'codex' ? 'Antigravity' : 'Codex';
    throw new Error(`撞车：${conflicts.join('、')} 相同，请换 ${next} 的不同模型再审`);
  }
}

export function reviewSuffix(route) {
  const { harness, model } = seat(route);
  if (harness === 'codex' && /^gpt-/.test(model)) return '-agy';
  if (harness === 'acp' && !/^gpt-/.test(model)) return '';
  // 兼容存量作者。两侧都不同的运行工具，按真实模型避开同型号主候选。
  if (harness === 'cc' || harness === 'pi') return /^gpt-/.test(model) ? '-agy' : '';
  throw new Error('作者型号与执行端不符，请重新用 get_task_digest 核实 current_route');
}

export function digestRoute(raw, role, expectedSession) {
  let digest;
  try { digest = JSON.parse(raw); } catch { /* 下方统一报错 */ }
  const expectedBare = typeof expectedSession === 'string' && /^[a-f0-9]{64}::[\w-]+$/.test(expectedSession)
    ? expectedSession.split('::').at(-1)
    : expectedSession;
  const sessionMatches = !expectedSession ||
    digest?.session_id === expectedSession ||
    (expectedBare && digest?.session_id === expectedBare);
  if (digest?.ok !== true || typeof digest.session_id !== 'string' || !digest.session_id.trim() ||
      digest.session_id !== digest.session_id.trim() || !sessionMatches) {
    throw new Error(`请用 get_task_digest 补齐${role}的真实会话回执和 current_route`);
  }
  const observed = seat(digest.current_route, role);
  assertRoleAllowed(digest.current_route, role);
  return observed;
}

const effortRank = new Map(['low', 'medium', 'high', 'xhigh', 'max'].map((name, index) => [name, index]));

// 强审只认目标路由的精确候选。点名入口合并了多个路由，须从原表恢复候选归属。
export function verifyCandidate(actual, group, routes, { namedReview = false, routeTable = undefined } = {}) {
  const review = /^praise-review(-light|-deep)?(-agy)?$/.exec(group);
  const strong = review && review[1] !== '-light';
  const role = review ? '审查员' : '测试员';
  const observed = seat(actual, role);
  assertRoleAllowed(actual, role);
  const source = strong && namedReview
    ? routeTable ?? JSON.parse(readFileSync(new URL('../../../../sync/model-groups.routes.json', import.meta.url), 'utf8')).routes
    : routes;
  const expected = source.find(route => route.id === group);
  const minimum = review?.[1] === '-deep' ? 'xhigh' : strong ? 'high' : 'medium';
  const rank = effortRank.get(actual.effort);
  const candidate = expected?.candidates.find(item =>
    item.agentKind === observed.harness && item.providerId === actual.provider_id &&
    typeof item.providerId === 'string' && item.providerId.trim() && !item.providerId.includes('<') &&
    ((review && !strong && namedReview) || item.model === actual.model));
  if (!candidate || rank == null || !(rank >= effortRank.get(minimum))) {
    throw new Error(strong ? '强审来源或强度不合格，请排队等待合格来源' : role + '实际来源或强度不合格');
  }
}
