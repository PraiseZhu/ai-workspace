import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {evaluateMediaPlan} from './media-plan.mjs';
import {nonempty, record} from './lib/compare.mjs';

const schema = 'kling-sample/v1';
const fields = ['schema','media','sample','current','confirmation','now','state','receipt'];
const stages = ['pending','accepted','upgrading','completed','failed'];
const positive = n => Number.isSafeInteger(n) && n > 0;

function checkUpgrade(input, plan, result, stop) {
  const {sample, current, confirmation, now, state, receipt} = input;
  if (!same(sample?.plan, plan)) return stop('sample.plan', 'new-sample-required');
  if (plan.stop !== 'sample' || ![sample.id, sample.cell, sample.account].every(nonempty)
      || !positive(sample.expiresAt)) return stop('sample', 'missing-evidence');
  const source = {sampleId:sample.id, cell:sample.cell, account:sample.account, instance:plan.instance};
  if (!same(current?.source, source) || current.replaced !== false) return stop('current', 'changed');
  if (!same(state?.source, source) || (!stages.includes(state.status) && state.status !== 'new')) {
    return stop('state', 'reconcile-only');
  }
  if (state.status === 'new') {
    if (receipt !== undefined || !same(state, {source, status:'new'})) return stop('state', 'reconcile-only');
    if (current.upgrade !== true) return stop('current.upgrade', 'unsupported');
    if (!positive(now) || now >= sample.expiresAt) return stop('sample.expiresAt', 'expired-or-unknown');
    const {quote} = current;
    if (!positive(quote?.fee) || !nonempty(quote.id) || !positive(quote.expiresAt)
        || now >= quote.expiresAt || quote.resolution !== '1080P') return stop('quote', 'invalid');
    if (!nonempty(confirmation?.id) || !same(confirmation, {
      id:confirmation.id, source, quote, viewed:true, approveCharge:true
    })) return stop('confirmation', 'explicit-consent-required');
    return result('reserve-upgrade', {source, status:'pending', confirmationId:confirmation.id, quote});
  }
  // A consumed approval can only be reconciled, even after its quote expires.
  if (!nonempty(state.confirmationId) || !positive(state.quote?.fee) || state.quote.resolution !== '1080P'
      || !nonempty(state.quote.id) || !positive(state.quote.expiresAt)) return stop('state', 'invalid');
  if (['completed','failed'].includes(state.status)) return result('stop', state);
  if (!receipt) return result('reconcile', state);
  const {status, jobId} = receipt;
  if (!same(receipt.source, source) || receipt.confirmationId !== state.confirmationId
      || receipt.quoteId !== state.quote.id || !nonempty(jobId)
      || ((state.status !== 'pending' || state.jobId !== undefined) && jobId !== state.jobId)
      || !stages.includes(status) || stages.indexOf(status) < stages.indexOf(state.status)
      || status === 'pending') return stop('receipt', 'unrelated-or-stale');
  const next = {...state, jobId, status};
  if (status === 'failed') return result('failed', next);
  if (status !== 'completed') return result(status, next);
  const {output} = receipt;
  if (!nonempty(output?.id) || output.id === sample.id || !same(output.source, source)
      || output.resolution !== state.quote.resolution || current.outputId !== output.id) {
    return stop('receipt.output', 'missing-or-mismatched-readback');
  }
  return result('verified', {...next, output});
}

export function evaluateKlingSample(input) {
  let plan = null;
  const result = (action, nextState = null, differences = []) =>
    ({schema, action, plan, nextState, differences, submitted:false});
  const stop = (path, code) => result('stop', null, [{path, code}]);
  if (input?.schema !== schema || Object.keys(input).some(k => !fields.includes(k))) {
    return stop('request', 'invalid');
  }
  const {media} = input;
  const intent = media?.intent;
  if (intent?.task !== 'sample' || intent.channel !== 'canvas'
      || (intent.settings !== undefined && !record(intent.settings))) return stop('intent', 'invalid');
  const settings = {seconds:5, resolution:'480P', ...intent.settings};
  const checked = evaluateMediaPlan({...media, intent:{...intent, settings}});
  plan = checked.plan;
  if (checked.differences.length || !plan) return result('stop', null, checked.differences);
  if (!fields.slice(2).some(key => Object.hasOwn(input, key))) {
    return result(checked.action, checked.nextState);
  }
  if (checked.action !== 'verified' || media.state?.status !== 'completed') return stop('media.receipt', 'verified-sample-required');
  return structuredClone(checkUpgrade(input, plan, result, stop));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const output = evaluateKlingSample(JSON.parse(readFileSync(0, 'utf8')));
    console.log(JSON.stringify(output));
    if (output.differences.length) process.exitCode = 1;
  } catch {
    console.error('Invalid kling-sample/v1 input');
    process.exitCode = 2;
  }
}
