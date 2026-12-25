// @ts-check
// 普通任务只采信 get_task_digest 的实际来源。路由名用于核对角色，不代替回执。
import { readFileSync } from 'node:fs';
import { seat } from './seat-check.mjs';

const agy = 'acp-plugin:_root__cindy-antigravity-acp:agy';
const opus = 'claude-opus-5-5';
const neon = 'gemini-4-neon';
const logic = 'praise-write-logic';
const ui = 'praise-write-ui';

function parse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function receipt(raw, expected, role, group) {
  const digest = parse(raw);
  const route = digest?.current_route;
  const session = typeof expected === 'string' && /^(?:[a-f0-9]{64}::)?[\w-]+$/.test(expected)
    ? expected.split('::').at(-1) : null;
  if (!session || digest?.ok !== true || !route ||
      (digest.session_id !== session && digest.session_id !== expected) ||
      (route.source_kind != null && route.source_kind !== 'device')) {
    throw new Error('请用 get_task_digest 核实' + role + '的会话和 current_route');
  }
  const actualGroup = route.model_group?.id ?? route.model_group;
  if (actualGroup != null && actualGroup !== group)
    throw new Error(role + '回执路由与角色不符');
  const { harness, model } = seat(route, role);
  if (model !== route.model || typeof route.provider_id !== 'string' || !route.provider_id || !route.effort)
    throw new Error('请用 get_task_digest 核实' + role + '的型号、provider_id 和 effort');
  return { harness, model, provider: route.provider_id, effort: route.effort, session };
}

export function controller(raw, expected, role) {
  const build = role === 'BUILD';
  const actual = receipt(raw, expected, role, build ? 'praise-build' : 'praise-decide');
  const { harness, provider, model, effort } = actual;
  const native = harness === 'cc' && provider === 'anthropic' && model === opus &&
    effort === (build ? 'xhigh' : 'high');
  const google = harness === 'acp' && provider === agy &&
    ((model === neon && effort === 'xhigh') || (!build && model === opus && effort === 'high'));
  if (!native && !google) throw new Error('请核实' + role + '实际引擎、来源、型号和强度');
  return actual;
}

/** @param {{logicFailed?: boolean, failure?: string, item?: string}} [options] */
export function dispatchGroup(actual, kind, options = {}) {
  const { logicFailed, failure, item } = options;
  if (!['逻辑', '界面', '混合'].includes(kind)) throw new Error('普通派单类型无效');
  if (logicFailed) {
    if (kind !== '逻辑' || actual.harness !== 'cc')
      throw new Error('仅原生 Opus 5.5 可在逻辑单失败后改派');
    // 只接受确认没有创建会话的失败。超时、投递未知或已创建时先对账。
    const result = parse(failure);
    if (!item || result?.item !== item || result.model_group !== logic ||
        result.ok !== false || result.created !== false || result.target_session_id ||
        result.session_id || !['AGENT_NOT_READY', 'NO_AVAILABLE_MODEL', 'MODEL_GROUP_UNAVAILABLE'].includes(result.code))
      throw new Error('改派须提供本单未创建会话的逻辑派发失败回执 --logic-failure');
    return ui;
  }
  return actual.harness === 'acp' || kind === '逻辑' ? logic : ui;
}

export function verifyAuthor(actual, kind, raw, session, options) {
  const group = dispatchGroup(actual, kind, options);
  const author = receipt(raw, session, '作者', group);
  if (author.session === actual.session || author.harness === actual.harness || author.model === actual.model)
    throw new Error('作者与主控不能同会话、同框架或同模型');
  // 订阅来源随配置变更，不复制账号绑定。即使配置错误也不能引入低档或非订阅作者。
  const routes = JSON.parse(readFileSync(new URL('../../../../sync/model-groups.routes.json', import.meta.url), 'utf8')).routes;
  const candidates = routes.find(route => route.id === group)?.candidates;
  const gpt = author.harness === 'codex' && author.model === 'gpt-6.3-astra' && author.provider.startsWith('openai-sub-');
  const gemini = group === ui && author.harness === 'acp' && author.model === neon && author.provider === agy;
  if (!(gpt || gemini) || !['high', 'xhigh'].includes(author.effort) ||
      !candidates?.some(c => c.agentKind === author.harness && c.providerId === author.provider &&
        c.model === author.model && c.effort === author.effort))
    throw new Error('作者实际来源、型号或强度不符合派单路线');
  return { agent: author.harness, model: author.model, kind, route_index: 0 };
}
