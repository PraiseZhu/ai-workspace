import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {nonempty, record} from './lib/compare.mjs';

const rules = JSON.parse(readFileSync(new URL('../config/media-routes.json', import.meta.url)));

export const CAPABILITY_SCHEMA = 'mivo-capability/v1';

const KNOWN_ROLES = new Set(
  Object.values(rules.routes).flatMap(route => Array.isArray(route.roles) ? route.roles : []),
);

const CAPABILITY_TO_ROUTE = Object.fromEntries(
  Object.entries(rules.routes)
    .filter(([, route]) => nonempty(route.chat?.capability))
    .map(([task, route]) => [route.chat.capability, {task, model: route.model}]),
);

const COMPLETED_STATUSES = new Set(['succeeded', 'completed']);
const IDEMPOTENCY_KEYS = ['idempotencyKey', 'idempotency_key', 'clientRequestId', 'intentId', 'dedupeKey'];
const NON_ORIGINAL_REPRS = new Set(['preview', 'thumbnail']);
const HEX64_RE = /^[a-f0-9]{64}$/i;

function unwrapPlugin(raw) {
  if (!record(raw)) return {};
  if (record(raw.ghost)) {
    const out = {
      ...raw.ghost,
      version: raw.ghost.version ?? raw.version ?? raw.pluginVersion ?? raw.runtimeVersion ?? raw.runtime?.version ?? null,
      runtimeStatus: raw.runtimeStatus ?? null,
      ability: raw.ability ?? raw.ghost.ability ?? null,
      abilities: raw.abilities ?? raw.ghost.abilities ?? null,
    };
    if (raw.ghost.ratios !== undefined || raw.ratios !== undefined) {
      out.ratios = raw.ghost.ratios ?? raw.ratios;
    }
    if (raw.ghost.counts !== undefined || raw.counts !== undefined) {
      out.counts = raw.ghost.counts ?? raw.counts;
    }
    return out;
  }
  return raw;
}

function unwrapAbility(raw, capabilityId) {
  if (!record(raw)) return null;
  let schema = null;
  if (record(raw.result?.schema)) schema = raw.result.schema;
  else if (record(raw.schema) && nonempty(raw.schema.id)) schema = raw.schema;
  else if (record(raw.request) && nonempty(raw.id)) schema = raw;
  else if (Array.isArray(raw.abilities)) {
    const match = nonempty(capabilityId)
      ? raw.abilities.find(a => (a?.id ?? a?.schema?.id) === capabilityId)
      : raw.abilities[0];
    return unwrapAbility(match, capabilityId);
  } else if (record(raw.abilities) && capabilityId && record(raw.abilities[capabilityId])) {
    return unwrapAbility(raw.abilities[capabilityId], capabilityId);
  }
  const ids = [raw.id, raw.result?.id, schema?.id].filter(nonempty);
  if (!ids.length || !nonempty(capabilityId) || ids.some(id => id !== capabilityId)) return null;
  return schema;
}

function unwrapReadback(raw) {
  if (!record(raw)) return {};
  if (record(raw.result) && ('status' in raw.result || 'task_id' in raw.result || 'capability' in raw.result)) {
    return raw.result;
  }
  return raw;
}

function resolvePluginIdentity(plugin, pluginId, explicitNamespace, explicitVersion) {
  const conflicts = [];
  const hasPluginNs = Object.hasOwn(plugin, 'namespace') && plugin.namespace !== undefined;
  let namespace;
  if (hasPluginNs && explicitNamespace !== undefined && plugin.namespace !== explicitNamespace) {
    conflicts.push('namespace');
    namespace = '';
  } else {
    namespace = hasPluginNs ? plugin.namespace : (explicitNamespace !== undefined ? explicitNamespace : null);
  }

  const detectedVersions = new Set();
  for (const candidate of [plugin.pluginVersion, plugin.runtimeVersion, plugin.version, plugin.runtime?.version]) {
    if (nonempty(candidate)) detectedVersions.add(candidate.trim());
  }
  const plugins = plugin.runtimeStatus?.plugins ?? plugin.plugins;
  if (Array.isArray(plugins) && !conflicts.includes('namespace')) {
    const expectedInstanceId = namespace === null
      ? `_root__${pluginId}`
      : nonempty(namespace) ? `_ns__${namespace}__${pluginId}` : null;
    const hit = plugins.find(p =>
      record(p) && p.id === pluginId && (!expectedInstanceId || p.instanceId === expectedInstanceId),
    );
    if (nonempty(hit?.version)) detectedVersions.add(hit.version.trim());
  }

  let pluginVersion = null;
  if (detectedVersions.size > 1) {
    conflicts.push('pluginVersion');
  } else if (detectedVersions.size === 1) {
    const [detected] = detectedVersions;
    if (nonempty(explicitVersion) && explicitVersion.trim() !== detected) {
      conflicts.push('pluginVersion');
    } else {
      pluginVersion = detected;
    }
  } else if (nonempty(explicitVersion)) {
    pluginVersion = explicitVersion.trim();
  }

  return {namespace, pluginVersion, conflicts};
}

function findTool(tools, names) {
  if (!Array.isArray(tools)) return null;
  for (const name of names) {
    const found = tools.find(t => record(t) && t.name === name);
    if (found) return found;
  }
  return null;
}

function settingsSources(readback) {
  return ['effectiveSettings', 'effectiveParams', 'actual', 'params', 'settings']
    .filter(key => record(readback[key])).map(key => [key, readback[key]]);
}

function extractEffectiveSource(readback) {
  const candidates = settingsSources(readback);
  for (const [label, obj] of candidates) {
    if (record(obj)) return {label, obj};
  }
  const media0 = Array.isArray(readback.result?.media) ? readback.result.media[0] : null;
  const mp = media0?.mivoOutput?.mivo_payload;
  if (record(mp)) {
    const merged = {};
    if (record(mp.modelFormat)) Object.assign(merged, {modelFormat: mp.modelFormat});
    if (record(mp.payload)) Object.assign(merged, {payload: mp.payload});
    if (Object.keys(merged).length > 0) return {label: 'result.media[0].mivoOutput.mivo_payload', obj: merged};
  }
  return {label: null, obj: null};
}

function supplied(value) {
  return value != null && (typeof value !== 'string' || nonempty(value));
}

function hasValue(obj, key) {
  return record(obj) && Object.hasOwn(obj, key) && supplied(obj[key]);
}

function settingValues(obj, field) {
  if (!record(obj)) return [];
  const formats = [obj.modelFormat, obj.body?.modelFormat];
  const payloads = [obj.payload, obj.body?.payload];
  let values;
  if (field === 'version') {
    values = [obj.version, obj.modelVersion, ...formats.flatMap(f => [f?.version, f?.v, f?.niji])];
  } else if (field === 'ratio') {
    values = [obj.ratio, obj.imgRatio, obj.aspectRatio, obj.size, ...payloads.flatMap(p => [p?.imgRatio, p?.ratio])];
  } else {
    values = [obj.count, obj.n, ...payloads.flatMap(p => [p?.n, p?.count])];
  }
  return values
    .filter(supplied)
    .map(value => typeof value === 'string' ? value.trim() : value);
}

function pickVersion(obj) {
  return settingValues(obj, 'version').find(nonempty) ?? null;
}

// A pixel size can corroborate a ratio, but cannot supply a missing ratio.
function sameSetting(field, value, expected) {
  if (value === expected) return true;
  if (field !== 'ratio' || !nonempty(value) || !nonempty(expected)) return false;
  const size = /^([1-9]\d{0,6})[xX×]([1-9]\d{0,6})$/.exec(value);
  const ratio = /^([1-9]\d{0,6}):([1-9]\d{0,6})$/.exec(expected);
  return Boolean(size && ratio && Number(size[1]) * Number(ratio[2]) === Number(size[2]) * Number(ratio[1]));
}

// A request is a constraint, never a substitute for a missing effective setting.
function verifySettings(readback, effective) {
  const sources = [effective, readback.request, ...settingsSources(readback).map(([, obj]) => obj)];
  const verified = {};
  const conflicts = [];
  for (const field of ['version', 'ratio', 'count']) {
    const candidates = settingValues(effective, field);
    const value = field === 'ratio'
      ? candidates.find(v => nonempty(v) && !/^\d+[xX×]\d+$/.test(v))
      : candidates[0];
    const valid = field === 'count' ? Number.isSafeInteger(value) && value > 0 : nonempty(value);
    const mismatch = sources.some(obj => settingValues(obj, field).some(v => !sameSetting(field, v, value)));
    if (mismatch) conflicts.push('consistent ' + field);
    verified[field] = valid && !mismatch ? value : null;
  }
  return {...verified, conflicts};
}

function pickBindings(readback, effectiveObj) {
  const sources = [
    ['readback:bindings', readback.bindings],
    ['readback:refs', readback.refs],
    ['readback:inputs', readback.inputs],
    ['readback:resources', readback.resources],
    ['readback:effective.bindings', effectiveObj?.bindings],
    ['readback:effective.refs', effectiveObj?.refs],
    ['readback:effective.inputs', effectiveObj?.inputs],
    ['readback:effective.resources', effectiveObj?.resources],
    ['readback:effective.payload.images', effectiveObj?.payload?.images],
  ];
  for (const [label, value] of sources) {
    if (Array.isArray(value)) return {label, items: value};
  }
  return {label: null, items: null};
}

function pickIdempotency(readback, effectiveObj, allowedKeys = null) {
  const containers = [
    ['readback', readback],
    ['readback:effective', effectiveObj],
    ...settingsSources(readback),
  ];
  const requested = IDEMPOTENCY_KEYS.filter(k => hasValue(readback.request, k));
  const echoes = [];
  for (const [prefix, obj] of containers) {
    if (!record(obj)) continue;
    for (const key of IDEMPOTENCY_KEYS) {
      if (!hasValue(obj, key)) continue;
      if (!allowedKeys?.has(key) || !nonempty(obj[key])) return null;
      echoes.push({path: prefix + '.' + key, key, value: obj[key]});
    }
  }
  const first = echoes[0];
  if (!first || echoes.some(e => e.key !== first.key || e.value !== first.value)) return null;
  if (requested.some(k => k !== first.key || readback.request[k] !== first.value)) return null;
  return {path: first.path, key: first.key};
}

function pickVisibility(readback, effectiveObj) {
  const values = [readback, effectiveObj, ...settingsSources(readback).map(([, obj]) => obj), readback.request].filter(obj => hasValue(obj, 'visibility'));
  if (values.some(obj => obj.visibility !== values[0].visibility)) return null;
  for (const [prefix, container] of [
    ['readback', readback],
    ['readback:effective', effectiveObj],
    ...settingsSources(readback),
  ]) {
    if (!record(container)) continue;
    if (nonempty(container.visibility)) {
      return {path: `${prefix}.visibility`, value: container.visibility.trim()};
    }
  }
  return null;
}

const priceKeys = ['fee', 'unitPrice', 'cost', 'credits'];

function feeFields(readback, effectiveObj) {
  const fields = [];
  for (const [prefix, obj] of [
    ['readback', readback], ['readback:billing', readback.billing],
    ['readback:usage', readback.usage], ['readback:effective', effectiveObj],
    ...settingsSources(readback), ['request', readback.request],
  ]) {
    if (!record(obj)) continue;
    for (const key of priceKeys) {
      if (!hasValue(obj, key)) continue;
      fields.push({path: prefix + '.' + key, key, value: obj[key]});
    }
  }
  return fields;
}

function pickFee(fields, count) {
  if (!count) return null;
  const totals = [];
  for (const {path, key, value} of fields) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    const total = key === 'unitPrice' ? value * count : value;
    if (!Number.isSafeInteger(total)) return null;
    totals.push({path, value: total});
  }
  const first = totals[0];
  if (!first || first.path.startsWith('request.') || totals.some(t => t.value !== first.value)) return null;
  return first;
}

// Never combine locks from different submission paths. Prefer the chat entry point.
function generationTools(tools) {
  const tool = findTool(tools, ['aigc_run', 'generate', 'aigc_immediately']);
  return tool ? [tool] : [];
}

function intersect(lists) {
  const [first, ...rest] = lists.filter(Array.isArray);
  return [...new Set(first)].filter(value => rest.every(list => list.includes(value)));
}

function extractToolVisibilityEnum(tools, ability) {
  const tool = generationTools(tools)[0];
  const declarations = [];
  const sources = [];
  const add = (prop, source) => {
    if (!record(prop) || (!Array.isArray(prop.enum) && !Object.hasOwn(prop, 'const'))) return;
    if (Object.hasOwn(prop, 'const')) declarations.push([prop.const]);
    if (Array.isArray(prop.enum)) declarations.push(prop.enum);
    sources.push(source);
  };
  if (tool) add(tool.parameters?.properties?.visibility, 'plugin:tools.' + tool.name + '.parameters.visibility.enum');
  for (const path of ['/payload/visibility', '/visibility']) {
    if (ability) add(ability.request?.parameters?.[path], 'ability:' + ability.id + '.request.parameters' + path);
  }
  return {values: intersect(declarations).filter(v => rules.visibility.includes(v)), sources};
}

function extractStructuredRoles(tools, ability) {
  const tool = generationTools(tools)[0];
  const role = tool?.parameters?.properties?.resources?.items?.properties?.role;
  const sources = [];
  const limits = [];
  if (role !== undefined) {
    if (!Array.isArray(role?.enum)) return {values: [], sources, hasFreeTextRole: true};
    limits.push(role.enum);
    sources.push('plugin:tools.' + tool.name + '.parameters.resources.items.role.enum');
  }
  if (Array.isArray(ability?.request?.resources)) {
    const slots = ability.request.resources.map(slot => slot?.id).filter(id => KNOWN_ROLES.has(id));
    if (slots.length) {
      limits.push(slots);
      sources.push('ability:' + ability.id + '.request.resources');
    }
  }
  return {values: intersect(limits).filter(id => KNOWN_ROLES.has(id)), sources};
}

function extractMaxInputs(tools, ability, modelVersion, task) {
  const caps = [];
  for (const tool of generationTools(tools)) {
    const maxItems = tool?.parameters?.properties?.resources?.maxItems;
    if (Number.isSafeInteger(maxItems) && maxItems >= 0) {
      caps.push({value: maxItems, source: `plugin:tools.${tool.name}.parameters.resources.maxItems(${maxItems})`});
    }
  }
  if (record(ability?.request)) {
    const imgParam = ability.request.parameters?.['/payload/images'] ?? ability.request.parameters?.['/image'];
    if (record(imgParam?.maxItemsByVersion) && nonempty(modelVersion)
        && Number.isSafeInteger(imgParam.maxItemsByVersion[modelVersion])) {
      const v = imgParam.maxItemsByVersion[modelVersion];
      caps.push({value: v, source: `ability:${ability.id}.request.parameters./payload/images.maxItemsByVersion.${modelVersion}(${v})`});
    }
    if (record(imgParam?.limitsByMode)) {
      const applicable = Object.entries(imgParam.limitsByMode);
      if (!applicable.length || applicable.some(([, limit]) => !Number.isSafeInteger(limit?.max) || limit.max < 0)) {
        return {value: null, sources: []};
      }
      for (const [, limit] of applicable) {
        caps.push({value: limit.max, source: 'ability:request.parameters.images.limitsByMode.max'});
      }
    }
    if (Number.isSafeInteger(imgParam?.maxItems) && imgParam.maxItems >= 0) {
      caps.push({value: imgParam.maxItems, source: `ability:${ability.id}.request.parameters./payload/images.maxItems(${imgParam.maxItems})`});
    }
    if (Array.isArray(ability.request.resources)) {
      const imgSlot = ability.request.resources.find(r => r?.id === 'images');
      if (Number.isSafeInteger(imgSlot?.maxItems) && imgSlot.maxItems >= 0) {
        caps.push({value: imgSlot.maxItems, source: `ability:${ability.id}.request.resources.images.maxItems(${imgSlot.maxItems})`});
      }
    }
  }
  if (!caps.length) return {value: null, sources: []};
  const modeLimits = rules.routes[task]?.chat?.maxByMode;
  if (record(modeLimits)) {
    const limit = Math.min(...Object.values(modeLimits));
    if (!Number.isSafeInteger(limit)) return {value: null, sources: []};
    caps.push({value: limit, source: 'config:chat.maxByMode'});
  }
  const minVal = Math.min(...caps.map(c => c.value));
  return {value: minVal, sources: caps.map(c => c.source)};
}

function parameterLimits(plugin, ability, modelVersion) {
  const props = generationTools(plugin.tools)[0]?.parameters?.properties ?? {};
  const params = ability?.request?.parameters ?? {};
  const choices = prop => {
    const lists = [prop?.enum];
    if (record(prop) && Object.hasOwn(prop, 'const')) lists.push([prop.const]);
    if (record(prop?.enumByVersion)) lists.push(prop.enumByVersion[modelVersion] ?? []);
    return lists;
  };
  const versionFields = [props.version, params['/version'], params['/modelFormat/version']];
  const versions = versionFields.flatMap(choices).filter(Array.isArray);
  const ratioFields = [props.ratio, props.imgRatio, props.aspectRatio, params['/payload/imgRatio'], params['/payload/ratio']];
  const ratios = intersect([plugin.ratios, ...ratioFields.flatMap(choices)]).filter(r => rules.ratios.includes(r));
  const countFields = [props.count, props.n, params['/payload/n'], params['/payload/count']].filter(record);
  const countLists = [plugin.counts, ...countFields.flatMap(choices)];
  for (const {minimum, maximum} of countFields) {
    if (Number.isSafeInteger(minimum) && Number.isSafeInteger(maximum) && minimum >= 1 && maximum >= minimum && maximum <= 64) {
      countLists.push(Array.from({length: maximum - minimum + 1}, (_, i) => minimum + i));
    }
  }
  const counts = intersect(countLists).filter(n => Number.isSafeInteger(n) && n > 0
    && countFields.every(p => n >= (p.minimum ?? 1) && n <= (p.maximum ?? Infinity)));
  return {ratios, counts, versionAllowed: versions.every(list => list.includes(modelVersion))};
}

function pricingDeclarations(tools, ability) {
  const tool = generationTools(tools)[0];
  const props = tool?.parameters?.properties;
  const declarations = [];
  for (const [path, obj] of [
    ['plugin:parameters', props], ['plugin:pricing', props?.pricing?.properties],
    ['ability', ability], ['ability:pricing', ability?.pricing],
  ]) {
    if (!record(obj)) continue;
    for (const key of priceKeys) {
      if (Object.hasOwn(obj, key)) declarations.push({key, path: path + '.' + key, rule: obj[key]});
    }
  }
  return declarations;
}

function matchesPrice({key, rule}, total, count) {
  const amount = key === 'unitPrice' ? total / count : total;
  if (!Number.isSafeInteger(amount)) return false;
  if (Number.isSafeInteger(rule)) return rule === amount;
  if (!record(rule)) return false;
  if (rule.type !== undefined && !['integer', 'number'].includes(rule.type)) return false;
  if (!['type', 'const', 'enum', 'minimum', 'maximum'].some(k => Object.hasOwn(rule, k))) return false;
  return (!Object.hasOwn(rule, 'const') || rule.const === amount)
    && (!Object.hasOwn(rule, 'enum') || (Array.isArray(rule.enum) && rule.enum.includes(amount)))
    && (!Object.hasOwn(rule, 'minimum') || amount >= rule.minimum)
    && (!Object.hasOwn(rule, 'maximum') || amount <= rule.maximum)
    && (!Object.hasOwn(rule, 'exclusiveMinimum') || amount > rule.exclusiveMinimum)
    && (!Object.hasOwn(rule, 'exclusiveMaximum') || amount < rule.exclusiveMaximum)
    && (!Object.hasOwn(rule, 'multipleOf') || (rule.multipleOf > 0 && amount % rule.multipleOf === 0));
}

function hasStructuredParamSchema(tools, ability) {
  const sources = [];
  let primaryStructured = false;
  if (Array.isArray(tools)) {
    const primary = findTool(tools, ['aigc_run', 'generate']);
    const pProps = primary?.parameters?.properties;
    if (record(pProps) && Object.hasOwn(pProps, 'version')
        && (Object.hasOwn(pProps, 'ratio') || Object.hasOwn(pProps, 'imgRatio'))
        && (Object.hasOwn(pProps, 'count') || Object.hasOwn(pProps, 'n'))) {
      primaryStructured = true;
      sources.push(`plugin:tools.${primary.name}.parameters.{version,ratio,count}`);
    }
    const immediate = findTool(tools, ['aigc_immediately']);
    const params = ability?.request?.parameters;
    if (!primary && immediate?.parameters?.properties?.params?.properties?.body && record(params)
        && (record(params['/modelFormat/version']) || record(params['/version']))
        && (record(params['/payload/imgRatio']) || record(params['/payload/ratio']))
        && (record(params['/payload/n']) || record(params['/payload/count']))) {
      sources.push(`plugin:tools.aigc_immediately.parameters.params.body + ability:${ability.id}.request.parameters`);
    }
  }
  return {supported: sources.length > 0, primaryStructured, sources};
}

function hasBindingSchema(tools) {
  const sources = [];
  for (const tool of generationTools(tools)) {
    const props = tool?.parameters?.properties;
    if (!record(props)) continue;
    if (Array.isArray(props.resources?.items?.properties?.role?.enum)) {
      sources.push(`plugin:tools.${tool.name}.parameters.resources.items.role.enum`);
    }
    if (record(props.params?.properties?.resources)) {
      sources.push(`plugin:tools.${tool.name}.parameters.params.resources`);
    }
    if (record(props.bindings)) {
      sources.push(`plugin:tools.${tool.name}.parameters.bindings`);
    }
  }
  return sources;
}

function hasIdempotencyParam(tools) {
  const sources = [];
  const keys = new Set();
  for (const tool of generationTools(tools)) {
    const props = tool?.parameters?.properties;
    if (!record(props)) continue;
    for (const key of IDEMPOTENCY_KEYS) {
      if (Object.hasOwn(props, key)) {
        keys.add(key);
        sources.push(`plugin:tools.${tool.name}.parameters.${key}`);
      }
    }
  }
  return {keys, sources};
}

function inferModelVersion(explicit, effectiveObj, ability, plugin) {
  if (nonempty(explicit)) return explicit.trim();
  const fromReadback = pickVersion(effectiveObj);
  if (fromReadback) return fromReadback;
  const fromAbility = pickVersion(ability?.request?.bodyTemplate);
  if (fromAbility) return fromAbility;
  if (nonempty(plugin.modelVersion)) return plugin.modelVersion.trim();
  return null;
}

export function buildCapabilityRecord(input) {
  const req = record(input) ? input : {};
  const plugin = unwrapPlugin(req.plugin);
  const readback = unwrapReadback(req.readback);
  const capabilityId = nonempty(readback.capability) ? readback.capability.trim()
    : nonempty(req.ability?.result?.id) ? req.ability.result.id.trim()
    : nonempty(req.ability?.id) ? req.ability.id.trim()
    : null;
  const rawAbility = req.ability ?? plugin.ability ?? plugin.abilities;
  const ability = unwrapAbility(rawAbility, capabilityId);

  const pluginId = nonempty(plugin.id) ? plugin.id.trim() : 'mivo';
  const {namespace, pluginVersion, conflicts} = resolvePluginIdentity(
    plugin,
    pluginId,
    req.namespace,
    req.pluginVersion,
  );
  const verifiedAt = nonempty(req.verifiedAt) ? req.verifiedAt.trim() : new Date().toISOString();
  const channel = nonempty(req.channel) ? req.channel.trim()
    : (nonempty(plugin.channel) ? plugin.channel.trim() : 'chat');
  const mapped = capabilityId ? CAPABILITY_TO_ROUTE[capabilityId] : null;
  if (mapped && nonempty(req.task) && req.task.trim() !== mapped.task) conflicts.push('task');
  if (mapped && nonempty(req.model) && req.model.trim() !== mapped.model) conflicts.push('model');
  const task = mapped?.task ?? (nonempty(req.task) ? req.task.trim()
    : nonempty(plugin.task) ? plugin.task.trim() : null);
  const model = mapped?.model ?? (nonempty(req.model) ? req.model.trim()
    : nonempty(plugin.model) ? plugin.model.trim()
    : (task && rules.routes[task]?.model) ?? null);
  const instance = nonempty(req.instance) ? req.instance.trim()
    : nonempty(plugin.instance) ? plugin.instance.trim()
    : `${pluginId}:${namespace === null ? 'root' : String(namespace)}`;

  const tools = Array.isArray(plugin.tools) ? plugin.tools : [];
  const readbackCompleted = nonempty(readback.status) && COMPLETED_STATUSES.has(readback.status);
  const {label: effLabel, obj: effObj} = extractEffectiveSource(readback);
  const verified = verifySettings(readback, readbackCompleted ? effObj : null);
  const {version: rbVersion, ratio: rbRatio, count: rbCount} = verified;
  if (rbVersion && nonempty(req.modelVersion) && req.modelVersion.trim() !== rbVersion) {
    conflicts.push('modelVersion');
  }
  const modelVersion = rbVersion ?? inferModelVersion(req.modelVersion, effObj, ability, plugin);

  if (channel === 'chat' && (!nonempty(readback.capability) || !mapped)) conflicts.push('capability');
  if (instance !== pluginId + ':' + (namespace ?? 'root')) {
    conflicts.push('instance');
  }
  if (req.plugin?.id !== undefined && req.plugin.id !== pluginId) conflicts.push('pluginId');
  if (rawAbility && !ability) conflicts.push('ability');
  for (const source of [req.plugin, plugin, req.readback, readback]) {
    if (!record(source)) continue;
    for (const [key, expected] of Object.entries({pluginId, namespace, channel, instance, task, model, modelVersion, pluginVersion})) {
      if (source[key] !== undefined && source[key] !== expected) conflicts.push(key);
    }
  }
  for (const source of [req.readback, readback]) {
    for (const version of [source?.runtimeVersion, source?.runtime?.version]) {
      if (nonempty(version) && version !== pluginVersion) conflicts.push('pluginVersion');
    }
  }
  for (const source of [req.plugin, plugin]) {
    if (!record(source)) continue;
    for (const version of [source.version, source.runtimeVersion, source.runtime?.version]) {
      if (nonempty(version) && version.trim() !== pluginVersion) conflicts.push('pluginVersion');
    }
  }
  if (conflicts.length > 0) {
    const reason = `conflicting ${[...new Set(conflicts)].join(', ')} between source detail and explicit argument`;
    const invalidatedBool = () => ({result: 'unverified', source: 'plugin:metadata', reason});
    const evidence = {
      parameters: invalidatedBool(),
      bindings: invalidatedBool(),
      originals: invalidatedBool(),
      readback: invalidatedBool(),
      idempotency: invalidatedBool(),
      visibility: {result: 'unverified', value: [], source: 'plugin:metadata', reason},
      roles: {result: 'unverified', value: [], source: 'plugin:metadata', reason},
      maxInputs: {result: 'unverified', value: null, source: 'plugin:metadata', reason},
      fee: {result: 'unverified', value: null, source: 'plugin:metadata', reason},
    };
    const capability = {
      provider: rules.provider,
      instance,
      channel,
      task,
      model,
      version: null,
      ratios: [],
      counts: [],
      visibility: [],
      roles: [],
      maxInputs: null,
      parameters: 'unverified',
      bindings: 'unverified',
      originals: 'unverified',
      readback: 'unverified',
      idempotency: 'unverified',
    };
    return {
      schema: CAPABILITY_SCHEMA,
      provider: rules.provider,
      pluginId,
      namespace: conflicts.includes('namespace') ? '' : namespace,
      pluginVersion: null,
      verifiedAt,
      channel,
      capabilityId,
      evidence,
      capability,
    };
  }

  // 1. parameters (参数可锁)
  const paramSchema = hasStructuredParamSchema(tools, ability);
  const {ratios, counts, versionAllowed} = parameterLimits(plugin, ability, modelVersion);
  const paramMissing = [...verified.conflicts];
  if (!versionAllowed) paramMissing.push('supported version');
  if (rbRatio && !ratios.includes(rbRatio)) paramMissing.push('supported ratio');
  if (rbCount && !counts.includes(rbCount)) paramMissing.push('supported count');
  if (!paramSchema.supported) paramMissing.push('plugin structured parameter schema');
  if (!readbackCompleted) paramMissing.push('completed task readback');
  else {
    if (!rbVersion) paramMissing.push('readback.version');
    if (!rbRatio) paramMissing.push('readback.ratio');
    if (!rbCount) paramMissing.push('readback.count');
  }
  const parametersEv = paramMissing.length === 0
    ? {
        result: true,
        source: `${paramSchema.sources.join('; ')} + readback:${effLabel}.{version,ratio,count}`,
        reason: 'plugin exposes structured parameter inputs and completed readback echoes version, ratio, and count',
      }
    : {
        result: 'unverified',
        source: paramSchema.sources.length ? paramSchema.sources.join('; ') : 'plugin:tools + readback',
        reason: `missing ${paramMissing.join(', ')}`,
      };

  // 2. bindings (逐图用途绑定)
  const roleSchema = extractStructuredRoles(tools, ability);
  const bindingSchema = hasBindingSchema(tools);
  const rbBindings = readbackCompleted ? pickBindings(readback, effObj) : {label: null, items: null};
  const bindingsValid = Array.isArray(rbBindings.items) && rbBindings.items.length > 0
    && rbBindings.items.every(item =>
      record(item)
      && [item.id, item.assetId, item.fileId, item.sha256, item.ref].some(nonempty)
      && [item.role, item.slot, item.target].some(nonempty)
      && roleSchema.values.includes(item.role ?? item.slot ?? item.target),
    );
  const bindingMissing = [];
  if (!bindingSchema.length) bindingMissing.push('plugin structured binding schema');
  if (!readbackCompleted) bindingMissing.push('completed task readback');
  else if (!Array.isArray(rbBindings.items) || rbBindings.items.length === 0) {
    bindingMissing.push('readback input bindings array (refs/inputs/bindings)');
  } else if (!bindingsValid) {
    bindingMissing.push('readback binding item asset id and role/slot');
  }
  const bindingsEv = bindingMissing.length === 0
    ? {
        result: true,
        source: `${bindingSchema.join('; ')} + ${rbBindings.label}`,
        reason: 'plugin declares binding mapping and completed readback echoes ordered asset ids with role/slot',
      }
    : {
        result: 'unverified',
        source: bindingSchema.length ? bindingSchema.join('; ') : 'plugin:tools + readback',
        reason: `missing ${bindingMissing.join(', ')}`,
      };

  // 3. originals (取原件)
  const origTool = findTool(tools, ['aigc_poll', 'aigc_asset_query', 'read_original']);
  const mediaList = Array.isArray(readback.result?.media) ? readback.result.media
    : Array.isArray(readback.media) ? readback.media
    : Array.isArray(readback.originals) ? readback.originals
    : null;
  const origMissing = [];
  if (!origTool) origMissing.push('plugin read/original tool (aigc_poll or aigc_asset_query)');
  if (!readbackCompleted) origMissing.push('completed task readback');
  else if (!Array.isArray(mediaList) || mediaList.length === 0) {
    origMissing.push('readback.result.media');
  } else {
    const hasBadKind = mediaList.some(m =>
      !record(m)
      || NON_ORIGINAL_REPRS.has(String(m.kind ?? '').toLowerCase())
      || NON_ORIGINAL_REPRS.has(String(m.representation ?? '').toLowerCase())
      || m.isPreview === true
      || m.isThumbnail === true,
    );
    const allSha = mediaList.every(m => record(m) && nonempty(m.sha256) && HEX64_RE.test(m.sha256));
    const allBytes = mediaList.every(m => record(m) && Number.isSafeInteger(m.bytes) && m.bytes > 0);
    const validUrl = value => nonempty(value) && /^(?:cindy-media:\/\/|library:|https:\/\/)\S+$/.test(value);
    const allLocator = mediaList.every(m => record(m) && (
      validUrl(m.url)
      || nonempty(m.mivoOutput?.fileId)
      || nonempty(m.fileId)
      || validUrl(m.originalUrl)
    ));
    if (hasBadKind) origMissing.push('original representation (not preview/thumbnail)');
    if (!allSha) origMissing.push('readback.result.media[].sha256');
    if (!allBytes) origMissing.push('readback.result.media[].bytes');
    if (!allLocator) origMissing.push('readback.result.media[].url|fileId');
  }
  const originalsEv = origMissing.length === 0
    ? {
        result: true,
        source: `plugin:tools.${origTool.name} + readback:result.media[0].{sha256,bytes,url,fileId}`,
        reason: 'completed readback provides original media bytes, 64-hex sha256, and original locator',
      }
    : {
        result: 'unverified',
        source: origTool ? `plugin:tools.${origTool.name} + readback` : 'plugin:tools + readback',
        reason: `missing ${origMissing.join(', ')}`,
      };

  // 4. readback (回读有效设置)
  const pollTool = findTool(tools, ['aigc_poll', 'read_task']);
  const rbInputsField = readbackCompleted ? pickBindings(readback, effObj) : {label: null, items: null};
  const readbackMissing = [...verified.conflicts];
  if (!pollTool) readbackMissing.push('plugin readback tool (aigc_poll)');
  if (!readbackCompleted) readbackMissing.push('completed task readback');
  else {
    if (!rbVersion) readbackMissing.push('readback.effective.version');
    if (!rbRatio) readbackMissing.push('readback.effective.ratio');
    if (!rbCount) readbackMissing.push('readback.effective.count');
    if (!Array.isArray(rbInputsField.items)) readbackMissing.push('readback.effective.refs|inputs|bindings');
  }
  const readbackEv = readbackMissing.length === 0
    ? {
        result: true,
        source: `plugin:tools.${pollTool.name} + readback:${effLabel}.{version,ratio,count} + ${rbInputsField.label}`,
        reason: 'readback tool returns completed effective settings (version, ratio, count, and input refs)',
      }
    : {
        result: 'unverified',
        source: pollTool ? `plugin:tools.${pollTool.name} + readback` : 'plugin:tools + readback',
        reason: `missing ${readbackMissing.join(', ')}`,
      };

  // 5. idempotency (按意图防重复提交)
  const idemSchema = hasIdempotencyParam(tools);
  const rbIdem = readbackCompleted ? pickIdempotency(readback, effObj, idemSchema.keys) : null;
  const idemMissing = [];
  if (!idemSchema.sources.length) idemMissing.push('plugin generation tool idempotency parameter (idempotencyKey/intentId)');
  if (!readbackCompleted) idemMissing.push('completed task readback');
  else if (!rbIdem) idemMissing.push('matching readback idempotency key (idempotencyKey/intentId)');
  const idempotencyEv = idemMissing.length === 0
    ? {
        result: true,
        source: `${idemSchema.sources.join('; ')} + ${rbIdem.path}`,
        reason: 'plugin generation tool declares idempotency key parameter and readback echoes matching key',
      }
    : {
        result: 'unverified',
        source: idemSchema.sources.length ? idemSchema.sources.join('; ') : 'plugin:tools + readback',
        reason: `missing ${idemMissing.join(', ')}`,
      };

  // 6. visibility (私有可见)
  const visSchema = extractToolVisibilityEnum(tools, ability);
  const rbVis = readbackCompleted ? pickVisibility(readback, effObj) : null;
  const rbVisMatches = Boolean(rbVis && rules.visibility.includes(rbVis.value) && visSchema.values.includes(rbVis.value));
  let visibilityEv;
  if (!visSchema.values.length) {
    visibilityEv = {
      result: 'unsupported',
      value: [],
      source: ability ? `plugin:tools + ability:${ability.id}.request.parameters` : 'plugin:tools',
      reason: 'plugin tools and ability schema declare no visibility/private control',
    };
  } else if (!readbackCompleted || !rbVis) {
    visibilityEv = {
      result: 'unverified',
      value: [],
      source: visSchema.sources.join('; '),
      reason: !readbackCompleted ? 'missing completed task readback' : 'missing readback.visibility',
    };
  } else if (!rbVisMatches) {
    visibilityEv = {
      result: 'unverified',
      value: [],
      source: `${visSchema.sources.join('; ')} + ${rbVis.path}`,
      reason: `readback visibility (${rbVis.value}) contradicts declared schema (${visSchema.values.join('/')})`,
    };
  } else {
    visibilityEv = {
      result: true,
      value: [rbVis.value],
      declared: visSchema.values,
      source: `${visSchema.sources.join('; ')} + ${rbVis.path}`,
      reason: 'plugin/ability declares visibility enum and completed readback confirms declared visibility',
    };
  }

  // 7. roles (逐图角色)
  let rolesEv;
  if (!roleSchema.values.length) {
    rolesEv = {
      result: 'unsupported',
      value: [],
      source: ability ? `plugin:tools + ability:${ability.id}.request.resources` : 'plugin:tools',
      reason: roleSchema.hasFreeTextRole
        ? 'resources[].role is unconstrained natural language; no structured per-image role enum or role slots declared'
        : 'plugin tools and ability schema declare no structured per-image role enum or role slots',
    };
  } else {
    rolesEv = {
      result: true,
      value: roleSchema.values,
      source: roleSchema.sources.join('; '),
      reason: 'structured per-image role enum or dedicated role slots declared',
    };
  }

  // 8. maxInputs (输入张数上限)
  // Plans do not lock a generation mode. A historical mode cannot widen the limit.
  const maxInputsInfo = extractMaxInputs(tools, ability, modelVersion, task);
  const maxInputsEv = maxInputsInfo.value !== null
    ? {
        result: true,
        value: maxInputsInfo.value,
        source: maxInputsInfo.sources.join(' ∩ '),
        reason: 'verified from plugin tool and/or ability schema maxItems declarations',
      }
    : {
        result: 'unverified',
        value: null,
        source: ability ? `plugin:tools + ability:${ability.id}` : 'plugin:tools',
        reason: 'missing maxItems declaration in plugin tools and ability schema',
      };

  // 9. fee (单价)
  const declarations = pricingDeclarations(tools, ability);
  const pricingSchema = declarations.map(d => d.path);
  const fields = feeFields(readback, effObj);
  const rbFee = readbackCompleted && !verified.conflicts.length ? pickFee(fields, rbCount) : null;
  const feeSources = [...new Set([...pricingSchema, ...fields.map(f => f.path)])].join('; ');
  const priceConflict = rbFee && declarations.some(d => !matchesPrice(d, rbFee.value, rbCount));
  let feeEv;
  if (!pricingSchema.length && !fields.length) {
    feeEv = {
      result: 'unsupported',
      value: null,
      source: ability ? `plugin:tools + ability:${ability.id} + readback` : 'plugin:tools + readback',
      reason: 'plugin detail, ability schema, and task readback expose no unit price or fee field',
    };
  } else if (!pricingSchema.length || !rbFee || priceConflict) {
    feeEv = {
      result: 'unverified',
      value: null,
      source: feeSources,
      reason: [
        !pricingSchema.length && 'missing pricing declaration',
        !readbackCompleted && 'missing completed task readback',
        ...verified.conflicts.map(field => 'missing ' + field),
        !fields.length && 'missing readback.fee',
        fields.length && !rbFee && !verified.conflicts.length && 'invalid or conflicting fee or count',
        priceConflict && 'fee conflicts with declared price',
      ].filter(Boolean).join('; '),
    };
  } else {
    feeEv = {
      result: true,
      value: rbFee.value,
      count: rbCount,
      source: feeSources,
      reason: 'pricing declaration and completed task readback provide a non-negative integer fee',
    };
  }

  const evidence = {
    parameters: parametersEv,
    bindings: bindingsEv,
    originals: originalsEv,
    readback: readbackEv,
    idempotency: idempotencyEv,
    visibility: visibilityEv,
    roles: rolesEv,
    maxInputs: maxInputsEv,
    fee: feeEv,
  };


  const capability = {
    provider: rules.provider,
    instance,
    channel,
    task,
    model,
    version: modelVersion,
    ratios,
    counts,
    visibility: visibilityEv.result === true ? visibilityEv.value : [],
    roles: rolesEv.result === true ? rolesEv.value : [],
    maxInputs: maxInputsEv.result === true ? maxInputsEv.value : null,
    parameters: parametersEv.result,
    bindings: bindingsEv.result,
    originals: originalsEv.result,
    readback: readbackEv.result,
    idempotency: idempotencyEv.result,
  };

  if (task === 'sample' && record(effObj?.settings)) {
    capability.settings = structuredClone(effObj.settings);
  }

  return {
    schema: CAPABILITY_SCHEMA,
    provider: rules.provider,
    pluginId,
    namespace,
    pluginVersion,
    verifiedAt,
    channel,
    capabilityId,
    evidence,
    capability,
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    const take = key => {
      const versionFlag = key === 'modelVersion' && /^--(?:v|niji) \d+(?:\.\d+)?$/.test(next);
      if (next === undefined || (next.startsWith('--') && !versionFlag)) throw new Error(`Missing value for ${arg}`);
      opts[key] = next;
      i++;
    };
    if (arg === '--plugin') take('pluginFile');
    else if (arg === '--readback') take('readbackFile');
    else if (arg === '--ability') take('abilityFile');
    else if (arg === '--namespace') take('namespace');
    else if (arg === '--plugin-version') take('pluginVersion');
    else if (arg === '--task') take('task');
    else if (arg === '--channel') take('channel');
    else if (arg === '--instance') take('instance');
    else if (arg === '--model') take('model');
    else if (arg === '--model-version') take('modelVersion');
    else if (arg === '--verified-at') take('verifiedAt');
    else if (arg === '--out') take('outFile');
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (!opts.pluginFile || !opts.readbackFile) {
      throw new Error('Required arguments: --plugin <file> --readback <file>');
    }
    const plugin = JSON.parse(readFileSync(opts.pluginFile, 'utf8'));
    const readback = JSON.parse(readFileSync(opts.readbackFile, 'utf8'));
    const ability = opts.abilityFile ? JSON.parse(readFileSync(opts.abilityFile, 'utf8')) : undefined;
    const namespace = opts.namespace === 'null' ? null : opts.namespace;
    const output = buildCapabilityRecord({
      plugin,
      readback,
      ability,
      namespace,
      pluginVersion: opts.pluginVersion,
      task: opts.task,
      channel: opts.channel,
      instance: opts.instance,
      model: opts.model,
      modelVersion: opts.modelVersion,
      verifiedAt: opts.verifiedAt,
    });
    const json = JSON.stringify(output, null, 2);
    if (opts.outFile) writeFileSync(opts.outFile, json + '\n', 'utf8');
    console.log(json);
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'Invalid capability input');
    process.exitCode = 2;
  }
}
