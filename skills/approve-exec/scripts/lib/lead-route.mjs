// @ts-check
// 普通任务只采信 get_task_digest 的实际来源。路由名用于核对角色，不代替回执。
import { verifyPilot758, pilotModel } from './lead-pilot.mjs';
import { readFileSync } from 'node:fs';
import { deviceIdForAlias, loadLocalValues } from './session-ref.mjs';
import { assertRoleAllowed, seat } from './seat-check.mjs';

const agy = 'acp-plugin:_root__cindy-antigravity-acp:agy';
const opus = 'claude-opus-5-5';
const neon = 'gemini-4-neon';
const logic = 'praise-write-logic';
const ui = 'praise-write-ui';

const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];

const params = {
  start: '--build-session <派单会话> --build-digest <BUILD 回执>，直派补 --kind <类型>',
  write: '--build-session <派单会话> --build-digest <BUILD 回执> --lead-digest <新主控或直派作者回执>，直派补 --kind <类型>',
  brief: '--lead <主控会话> --lead-device <主控设备> --lead-digest <主控回执>',
  'session-request': '--lead <主控会话> --lead-device <主控设备> --lead-digest <主控回执>',
  claim: '--lead <主控会话> --lead-digest <主控回执> --session <实际作者会话> --author-digest <作者回执> --kind <实际类型>',
};

export function receiptHelp(cmd) {
  if (!Object.hasOwn(params, cmd)) return '';
  const retry = cmd === 'start' ? '--logic-failed' : '--logic-failed yes';
  return [
    '普通任务 ' + cmd + ' 请补齐 ' + params[cmd],
    '参数分工：start 与 charter write 用 --build-session、--build-digest，brief、claim 与 session-request 用 --lead、--lead-digest，claim 另用 --author-digest。--kind 填逻辑、界面或混合。',
    '用 get_current_session_id 确认自身会话，按实际会话分别调用 get_task_digest。回执传 JSON，保留 ok、session_id 和 current_route 的 harness、model、provider_id、provider_device_id、effort，存在时同时保留 source_kind、model_group。不要用请求或启动结果代替。',
    ...(cmd === 'session-request' ? ['此入口不支持 --logic-failure，改派请用 brief。'] : ['仅逻辑失败改派另传 ' + retry + ' --logic-failure <失败记录 JSON>，含 item、model_group、ok=false、created=false、code（例如 PROVIDER_ROUTE_UNAVAILABLE）。投递不明先对账。']),
  ].join('\n');
}

// 来源设备只从路由定义与本机绑定解析，不能凭显示名称或同名模型判定。
function checkSource(route, harness, group, role, takeover) {
  const spec = JSON.parse(readFileSync(new URL('../../../../sync/model-groups.routes.json', import.meta.url), 'utf8'));
  const local = loadLocalValues();
  const candidates = id => spec.routes.find(r => r.id === id)?.candidates ?? [];
  const sameSource = c => c.agentKind === harness && c.providerId === route.provider_id;
  const sameDevice = c => {
    const alias = /^<device-id:([\w-]+)>$/.exec(spec.cindyDevices[c.at])?.[1];
    const id = deviceIdForAlias(alias, local);
    return id && id === route.provider_device_id;
  };
  const author = group === ui || group === logic;
  const valid = candidates(group).some(c => {
    if (!sameSource(c)) return false;
    if (author && !takeover) {
      const minimum = efforts.indexOf(c.effort);
      if (c.model !== route.model || minimum < 0 || efforts.indexOf(route.effort) < minimum) return false;
    }
    if (sameDevice(c)) return true;
    // 旧主控的合并来源会从同一供应商选设备，展平后不再跨路由匹配。
    return group === 'praise-decide' && typeof c.merged === 'string' && c.merged.trim() !== '' &&
      candidates('praise-build').some(other => sameSource(other) && sameDevice(other));
  });
  if (!valid) throw new Error(role + '实际来源与受管路由或本机绑定不符');
}

function parse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function receipt(raw, expected, role, group, parent = null, takeover = false) {
  const digest = parse(raw);
  const route = digest?.current_route;
  const session = typeof expected === 'string' && /^(?:[a-f0-9]{64}::)?[\w-]+$/.test(expected)
    ? expected.split('::').at(-1) : null;
  if (!session || digest?.ok !== true || !route ||
      (digest.session_id !== session && digest.session_id !== expected) ||
      (route.source_kind !== undefined && route.source_kind !== 'device')) {
    throw new Error('请用 get_task_digest 核实' + role + '的会话和 current_route');
  }
  const actualGroup = route.model_group?.id ?? route.model_group;
  if (actualGroup != null && actualGroup !== group)
    throw new Error(role + '回执路由与角色不符');
  const { harness, model } = seat(route, role);
  assertRoleAllowed(route, role);
  if (model !== route.model || typeof route.provider_id !== 'string' || !route.provider_id || !route.effort)
    throw new Error('请用 get_task_digest 核实' + role + '的型号、provider_id 和 effort');
  if (parent && (session === parent.session || harness === parent.harness || model === parent.model))
    throw new Error('作者与主控不能同会话、同框架或同模型');
  checkSource(route, harness, group, role, takeover);
  return { harness, model, provider: route.provider_id, effort: route.effort, session };
}

// 仅校验切换后的候选回执。此函数不授予主控资格。
export function verifyPilotCandidate(raw, expected) {
  const actual = receipt(raw, expected, '主控', 'praise-decide');
  const route = parse(raw).current_route;
  if (actual.model !== pilotModel || actual.provider !== 'anthropic' || actual.effort !== 'high' ||
      route.harness !== 'claude-code' || route.model_group != null || route.source_kind !== 'device')
    throw new Error('试点主控身份不符');
}

/** @param {any} [pilot] */
export function controller(raw, expected, role, pilot = undefined) {
  const build = role === 'BUILD';
  const actual = receipt(raw, expected, role, build ? 'praise-build' : 'praise-decide');
  const { harness, provider, model, effort } = actual;
  const native = harness === 'cc' && provider === 'anthropic' && model === opus &&
    (build ? effort === 'xhigh' || effort === 'max' : effort === 'high');
  const google = harness === 'acp' && provider === agy &&
    ((model === neon && effort === 'xhigh') || (!build && model === opus && effort === 'high'));
  if (role === '主控' && harness === 'cc' && provider === 'anthropic' &&
      model === pilotModel && effort === 'high' && pilot?.current) {
    verifyPilot758({ ...pilot, lead: expected }, parse(raw));
    return actual;
  }
  if (!native && !google) throw new Error('请核实' + role + '实际引擎、来源、型号和强度');
  return actual;
}

/** @param {{logicFailed?: boolean, failure?: string, item?: string}} [options] */
export function dispatchGroup(actual, kind, options = {}) {
  const { logicFailed, failure, item } = options;
  if (!['逻辑', '界面', '混合'].includes(kind)) throw new Error('普通派单类型无效');
  if (logicFailed) {
    if (kind !== '逻辑' || actual.harness !== 'cc' || actual.provider !== 'anthropic' || actual.model !== opus)
      throw new Error('仅原生 Opus 5.5 可在逻辑单失败后改派');
    // 只接受确认没有创建会话的失败。超时、投递未知或已创建时先对账。
    const result = parse(failure);
    if (!item || result?.item !== item || result.model_group !== logic ||
        result.ok !== false || result.created !== false || result.target_session_id ||
        result.session_id || !['AGENT_NOT_READY', 'PROVIDER_ROUTE_UNAVAILABLE', 'NO_AVAILABLE_MODEL', 'MODEL_GROUP_UNAVAILABLE'].includes(result.code))
      throw new Error('改派须提供本单未创建会话的逻辑派发失败回执 --logic-failure');
    return ui;
  }
  return actual.harness === 'acp' || kind === '逻辑' ? logic : ui;
}

export function verifyAuthor(actual, kind, raw, session, options) {
  const group = dispatchGroup(actual, kind, options);
  const takeover = options?.takeover === true;
  const author = receipt(raw, session, '作者', group, actual, takeover);
  // 存量作者仍核实受管订阅。新派单还须满足型号和各自的最低强度。
  const gpt = author.harness === 'codex' && author.provider.startsWith('openai-sub-');
  const gemini = group === ui && author.harness === 'acp' && author.provider === agy;
  const eligible = gpt ? author.model === 'gpt-6.3-astra' && efforts.slice(1).includes(author.effort)
    : author.model === neon && efforts.slice(2).includes(author.effort);
  if (!(gpt || gemini) || (!takeover && !eligible))
    throw new Error('作者实际来源、型号或强度不符合派单路线');
  return { agent: author.harness, model: author.model, kind, route_index: 0 };
}
