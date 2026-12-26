import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {compare, checkAssets, nonempty, record} from './lib/compare.mjs';
import {decide} from './lib/decision.mjs';

const rules = JSON.parse(readFileSync(new URL('../config/media-routes.json', import.meta.url)));
const CAPABILITY_SCHEMA = 'mivo-capability/v1';
const REQUEST_FIELDS = ['schema','intent','capability','capabilityFile','capabilityRecord','runtime','actual','receipt','state'];
const fields = ['id','text','task','channel','refs','boundary','version','count','ratio','stop',
  'fee','visibility','instance','exactLogo','settings','requestedModel'];

// JS callers can supply an omitted JSON field as an explicit undefined.
function normalizeModel(value) {
  if (!record(value) || !Object.hasOwn(value, 'requestedModel') || value.requestedModel !== undefined) return value;
  const {requestedModel, ...rest} = value;
  return rest;
}

function resolveRouteForChannel(route, plan) {
  if (plan.channel !== 'chat' || !record(route.chat)) return route;
  const chat = route.chat;
  const versions = route.versions && chat.versions
    ? [...new Set([...route.versions, ...chat.versions])]
    : (chat.versions ?? route.versions);
  const max = (record(chat.maxByVersion) && nonempty(plan.version) && Number.isSafeInteger(chat.maxByVersion[plan.version]))
    ? chat.maxByVersion[plan.version]
    : (Number.isSafeInteger(chat.max) ? chat.max : route.max);
  // A wider inline claim cannot select a mode for a chat-specific version.
  const modeMax = chat.versions?.includes(plan.version) && record(chat.maxByMode)
    ? Math.min(...Object.values(chat.maxByMode)) : max;
  return {...route, ...(versions ? {versions} : {}), max: Math.min(max, modeMax)};
}

function validatePlan(plan, route, fail) {
  const effectiveRoute = resolveRouteForChannel(route, plan);
  if (!nonempty(plan.id) || !/^[a-zA-Z0-9_-]{1,96}$/.test(plan.id)) fail('id', 'invalid');
  for (const key of ['id','text','boundary','version','instance']) {
    if (!nonempty(plan[key])) fail(key, 'unverified');
  }
  if (!rules.channels.includes(plan.channel)) fail('channel', 'unsupported');
  if (!rules.visibility.includes(plan.visibility)) fail('visibility', 'unsupported');
  if (!Number.isSafeInteger(plan.fee) || plan.fee < 0) fail('fee', 'invalid');
  if (!Number.isSafeInteger(plan.count) || plan.count < 1 || plan.count > effectiveRoute.outputs) fail('count', 'invalid');
  if (effectiveRoute.versions && !effectiveRoute.versions.includes(plan.version)) fail('version', 'unsupported');
  if (plan.requestedModel !== undefined && plan.requestedModel !== effectiveRoute.model) fail('requestedModel', 'substitution');
  if (typeof plan.exactLogo !== 'boolean' || (plan.exactLogo && plan.task !== 'restore')) {
    fail('exactLogo', 'require-existing-layer');
  }
  if (!rules.stops.includes(plan.stop) || !['plan', effectiveRoute.stop].includes(plan.stop)) fail('stop', 'invalid');
  checkAssets(plan, effectiveRoute, fail);
  const ratios = effectiveRoute.frameRatio && plan.refs?.length ? [effectiveRoute.frameRatio] : rules.ratios;
  if (!ratios.includes(plan.ratio)) fail('ratio', 'unsupported');
  if (plan.task === 'sample') {
    const seconds = plan.settings?.seconds;
    if (!Number.isInteger(seconds) || seconds < effectiveRoute.seconds[0] || seconds > effectiveRoute.seconds[1]) {
      fail('settings.seconds', 'invalid');
    }
    compare({seconds:Number.isInteger(seconds) ? seconds : 0, resolution:effectiveRoute.resolution}, plan.settings, 'settings', fail);
  } else compare({}, plan.settings, 'settings', fail);
}

function failAllCapabilitiesUnverified(plan, fail, metaFields = []) {
  for (const field of ['provider','channel','instance','task','model','version',
    ...rules.locks, 'ratios','counts','visibility','maxInputs','roles','fee',
    ...(plan.task === 'sample' ? ['settings'] : []), ...metaFields]) {
    fail('capability.' + field, 'unverified');
  }
}

function validNamespace(value) {
  return value === null || nonempty(value);
}

function resolveCapability(plan, request, options, fail) {
  const capFile = options?.capabilityFile ?? request.capabilityFile;
  const capRecordInput = options?.capabilityRecord ?? request.capabilityRecord;
  const hasInline = request.capability !== undefined;
  const hasRecord = capFile !== undefined || capRecordInput !== undefined;

  if (hasInline && hasRecord) {
    fail('capability', 'ambiguous');
    return {checked: true, cap: null};
  }
  if (capFile !== undefined && capRecordInput !== undefined) {
    fail('capability', 'ambiguous');
    return {checked: true, cap: null};
  }
  if (!hasRecord) return {checked: false, cap: request.capability};

  let capRec = capRecordInput;
  if (capFile !== undefined) {
    if (!nonempty(capFile)) {
      failAllCapabilitiesUnverified(plan, fail);
      return {checked: true, cap: null};
    }
    try {
      capRec = JSON.parse(readFileSync(capFile, 'utf8'));
    } catch {
      failAllCapabilitiesUnverified(plan, fail);
      return {checked: true, cap: null};
    }
  }

  const runtime = options?.runtime ?? request.runtime;
  const metaFailures = [];
  const validRec = record(capRec)
    && capRec.schema === CAPABILITY_SCHEMA
    && record(capRec.capability)
    && record(capRec.evidence)
    && nonempty(capRec.pluginId)
    && capRec.pluginId === (runtime?.pluginId === undefined ? 'mivo' : runtime.pluginId)
    && capRec.capability.instance === capRec.pluginId + ':' + (capRec.namespace ?? 'root');
  const nsOk = validRec && validNamespace(capRec.namespace) && record(runtime)
    && validNamespace(runtime.namespace) && capRec.namespace === runtime.namespace;
  const verOk = validRec && nonempty(capRec.pluginVersion) && record(runtime)
    && nonempty(runtime.pluginVersion) && capRec.pluginVersion === runtime.pluginVersion;

  if (!nsOk) metaFailures.push('namespace');
  if (!verOk) metaFailures.push('pluginVersion');
  if (!validRec || !nsOk || !verOk) {
    failAllCapabilitiesUnverified(plan, fail, metaFailures);
    return {checked: true, cap: null};
  }

  const cap = structuredClone(capRec.capability);
  const ev = capRec.evidence;
  for (const key of rules.locks) {
    cap[key] = ev[key]?.result === true && cap[key] === true ? true : 'unverified';
  }
  if (ev.visibility?.result === true && Array.isArray(ev.visibility.value)) {
    const evVis = ev.visibility.value.filter(v => rules.visibility.includes(v));
    cap.visibility = Array.isArray(cap.visibility) ? cap.visibility.filter(v => evVis.includes(v)) : [];
  } else {
    cap.visibility = [];
  }
  if (ev.roles?.result === true && Array.isArray(ev.roles.value)) {
    const evRoles = ev.roles.value.filter(nonempty);
    cap.roles = Array.isArray(cap.roles) ? cap.roles.filter(r => evRoles.includes(r)) : [];
  } else {
    cap.roles = [];
  }
  if (ev.maxInputs?.result === true && Number.isSafeInteger(ev.maxInputs.value) && ev.maxInputs.value >= 0) {
    cap.maxInputs = Number.isSafeInteger(cap.maxInputs) && cap.maxInputs >= 0
      ? Math.min(cap.maxInputs, ev.maxInputs.value)
      : null;
  } else {
    cap.maxInputs = null;
  }
  const feeEv = ev.fee;
  if (!(feeEv?.result === true && Number.isSafeInteger(feeEv.value) && feeEv.value >= 0)) {
    fail('capability.fee', feeEv?.result === 'unsupported' ? 'unsupported' : 'unverified');
  } else if (feeEv.value !== plan.fee || (Object.hasOwn(feeEv, 'count') ? feeEv.count : 1) !== plan.count) {
    fail('capability.fee', 'mismatch');
  }
  return {checked: false, cap};
}

function checkCapability(plan, cap, fail) {
  for (const field of ['provider','channel','instance','task','model','version']) {
    compare(plan[field], cap?.[field], 'capability.' + field, fail);
  }
  for (const key of rules.locks) {
    if (cap?.[key] !== true) fail('capability.' + key, 'unverified');
  }
  for (const [key, value] of [['ratios',plan.ratio], ['counts',plan.count], ['visibility',plan.visibility]]) {
    if (!Array.isArray(cap?.[key]) || !cap[key].includes(value)) fail('capability.' + key, 'unsupported');
  }
  if (!Number.isSafeInteger(cap?.maxInputs) || cap.maxInputs < plan.refs?.length || cap.maxInputs < 0) {
    fail('capability.maxInputs', 'unsupported');
  }
  if (!Array.isArray(cap?.roles) || (Array.isArray(plan.refs) && plan.refs.some(r => !cap.roles.includes(r?.role)))) {
    fail('capability.roles', 'unsupported');
  }
  if (plan.task === 'sample') compare(plan.settings, cap?.settings, 'capability.settings', fail);
}

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

export function evaluateMediaPlan(input, options = null) {
  const differences = [];
  const fail = (path, code) => differences.push({path, code});
  const request = record(input) ? input : {};
  if (request.schema !== rules.schema) fail('schema', 'unsupported');
  if (Object.keys(request).some(k => !REQUEST_FIELDS.includes(k))) {
    fail('request', 'unexpected');
  }
  const intent = normalizeModel(request.intent);
  const route = record(intent) && nonempty(intent.task) && Object.hasOwn(rules.routes, intent.task)
    ? rules.routes[intent.task] : null;
  let plan = null;
  if (!route) fail('task', 'unsupported');
  else {
    if (Object.keys(intent).some(key => !fields.includes(key))) fail('intent', 'unexpected');
    plan = structuredClone({...intent, provider:rules.provider, model:route.model});
    validatePlan(plan, route, fail);
    const resolved = resolveCapability(plan, request, record(options) ? options : null, fail);
    if (!resolved.checked) checkCapability(plan, resolved.cap, fail);
    // Do not use untrusted property names in the redacted report.
    if (!differences.length) {
      if (request.actual !== undefined) compare(plan, normalizeModel(request.actual), 'actual', fail);
      if (request.receipt !== undefined) {
        const receipt = request.receipt;
        const observed = record(receipt) ? {...receipt, plan:normalizeModel(receipt.plan)} : receipt;
        compare({status:'completed', plan}, observed, 'receipt', fail);
      }
    } else plan = null;
  }
  const decision = decide(request, plan, route, fail, differences);
  return freeze({schema:rules.schema, plan, differences, ...decision});
}

function parseCliArgs(argv) {
  const opts = {};
  let hasRuntime = false;
  const runtime = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--capability-file') opts.capabilityFile = next;
    else if (arg === '--namespace') {
      runtime.namespace = next === 'null' ? null : next;
      hasRuntime = true;
    } else if (arg === '--plugin-id') {
      runtime.pluginId = next;
      hasRuntime = true;
    } else if (arg === '--plugin-version') {
      runtime.pluginVersion = next;
      hasRuntime = true;
    } else throw new Error(`Unknown argument: ${arg}`);
    i++;
  }
  if (hasRuntime) opts.runtime = runtime;
  return Object.keys(opts).length ? opts : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    const output = evaluateMediaPlan(JSON.parse(readFileSync(0, 'utf8')), cliOptions);
    console.log(JSON.stringify(output));
    if (output.differences.length) process.exitCode = 1;
  } catch {
    console.error('Invalid media-plan/v1 input');
    process.exitCode = 2;
  }
}
