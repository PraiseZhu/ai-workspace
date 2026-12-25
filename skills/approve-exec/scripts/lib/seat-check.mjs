// @ts-check
import { readFileSync } from 'node:fs';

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
  if (digest?.ok !== true || typeof digest.session_id !== 'string' || !digest.session_id.trim() ||
      digest.session_id !== digest.session_id.trim() ||
      (expectedSession && digest.session_id !== expectedSession)) {
    throw new Error(`请用 get_task_digest 补齐${role}的真实会话回执和 current_route`);
  }
  return seat(digest.current_route, role);
}

const effortRank = new Map(['low', 'medium', 'high', 'xhigh', 'max'].map((name, index) => [name, index]));

// 强审只认目标路由的精确候选。点名入口合并了多个路由，须从原表恢复候选归属。
export function verifyCandidate(actual, group, routes, { namedReview = false, routeTable = undefined } = {}) {
  const review = /^praise-review(-light|-deep)?(-agy)?$/.exec(group);
  const strong = review && review[1] !== '-light';
  const role = review ? '审查员' : '测试员';
  const observed = seat(actual, role);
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
