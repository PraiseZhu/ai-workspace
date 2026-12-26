import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {compare, checkAssets, nonempty, record} from './lib/compare.mjs';
import {decide} from './lib/decision.mjs';

const rules = JSON.parse(readFileSync(new URL('../config/media-routes.json', import.meta.url)));
const fields = ['id','text','task','channel','refs','boundary','version','count','ratio','stop',
  'fee','visibility','instance','exactLogo','settings','requestedModel'];

// JS callers can supply an omitted JSON field as an explicit undefined.
function normalizeModel(value) {
  if (!record(value) || !Object.hasOwn(value, 'requestedModel') || value.requestedModel !== undefined) return value;
  const {requestedModel, ...rest} = value;
  return rest;
}

function validatePlan(plan, route, fail) {
  if (!nonempty(plan.id) || !/^[a-zA-Z0-9_-]{1,96}$/.test(plan.id)) fail('id', 'invalid');
  for (const key of ['id','text','boundary','version','instance']) {
    if (!nonempty(plan[key])) fail(key, 'unverified');
  }
  if (!rules.channels.includes(plan.channel)) fail('channel', 'unsupported');
  if (!rules.visibility.includes(plan.visibility)) fail('visibility', 'unsupported');
  if (!Number.isSafeInteger(plan.fee) || plan.fee < 0) fail('fee', 'invalid');
  if (!Number.isSafeInteger(plan.count) || plan.count < 1 || plan.count > route.outputs) fail('count', 'invalid');
  if (route.versions && !route.versions.includes(plan.version)) fail('version', 'unsupported');
  if (plan.requestedModel !== undefined && plan.requestedModel !== route.model) fail('requestedModel', 'substitution');
  if (typeof plan.exactLogo !== 'boolean' || (plan.exactLogo && plan.task !== 'restore')) {
    fail('exactLogo', 'require-existing-layer');
  }
  if (!rules.stops.includes(plan.stop) || !['plan', route.stop].includes(plan.stop)) fail('stop', 'invalid');
  checkAssets(plan, route, fail);
  const ratios = route.frameRatio && plan.refs?.length ? [route.frameRatio] : rules.ratios;
  if (!ratios.includes(plan.ratio)) fail('ratio', 'unsupported');
  if (plan.task === 'sample') {
    const seconds = plan.settings?.seconds;
    if (!Number.isInteger(seconds) || seconds < route.seconds[0] || seconds > route.seconds[1]) {
      fail('settings.seconds', 'invalid');
    }
    compare({seconds:Number.isInteger(seconds) ? seconds : 0, resolution:route.resolution}, plan.settings, 'settings', fail);
  } else compare({}, plan.settings, 'settings', fail);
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

export function evaluateMediaPlan(input) {
  const differences = [];
  const fail = (path, code) => differences.push({path, code});
  const request = record(input) ? input : {};
  if (request.schema !== rules.schema) fail('schema', 'unsupported');
  if (Object.keys(request).some(k => !['schema','intent','capability','actual','receipt','state'].includes(k))) {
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
    checkCapability(plan, request.capability, fail);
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const output = evaluateMediaPlan(JSON.parse(readFileSync(0, 'utf8')));
    console.log(JSON.stringify(output));
    if (output.differences.length) process.exitCode = 1;
  } catch {
    console.error('Invalid media-plan/v1 input');
    process.exitCode = 2;
  }
}
