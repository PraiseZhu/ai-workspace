import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkRemoteCrew, historicalRole } from '../scripts/lib/dispatch.mjs';

const {routes} = JSON.parse(readFileSync(new URL('../../../sync/video-routes.json', import.meta.url)));
const roster = ['lead','make','qc'].map(role => {
  const group = role === 'qc' ? 'video-qc-b' : 'video-' + role;
  const c = routes.find(r => r.id === group).candidates[0];
  return {role, session_id:'mock-' + role, model:c.model, provider_id:c.providerId, at:c.at, harness:c.agentKind};
});
const docs = roster.map(({role,session_id,...current_route},i) => ({
  ok:true, session_id, current_route, managed_by:'model-group',
  capabilities:[['dispatch','make','av'][i]], model_group:['video-lead','video-make','video-qc-b'][i]
}));
const wait = (slots, actual) => assert.throws(() => checkRemoteCrew(slots, actual), {ruleCode:'WAIT_FOR_CREW'});

test('SC1 主控唯一、全组最多四席、按实际会话匹配且不允许一人两席', () => {
  const extra = {...roster[1], session_id:'helper'};
  const extraDoc = {...docs[1], session_id:'helper'};
  assert.equal(checkRemoteCrew([...roster,extra], [extraDoc,...docs]).length, 4);
  wait([...roster, extra, {...extra,session_id:'more'}], [...docs,extraDoc,{...extraDoc,session_id:'more'}]);
  wait([...roster, {...roster[0],session_id:'boss'}], [...docs,{...docs[0],session_id:'boss'}]);
  wait(roster.slice(1), docs.slice(1));
  wait([...roster,roster[1]], [...docs,docs[1]]);
});

test('SC3 按实际来源与能力验整组，拒绝换席、缺能力和仅自报模型', () => {
  const crew = checkRemoteCrew(roster, docs);
  assert.deepEqual(crew.map(c => c.harness), ['codex','acp','pi']);
  wait(roster, docs.slice(0,2));
  for (const changes of [{ok:false},{session_id:'replacement'},{managed_by:''},{model_group:'video-qc'},
    {capabilities:['vision']},{current_route:null}, ...['at','model','provider_id','harness'].map(k =>
      ({current_route:{...docs[2].current_route,[k]:'wrong'}}))]) {
    wait(roster, [...docs.slice(0,2),{...docs[2],...changes}]);
  }
  const spoof = {...docs[2].current_route, provider_id:'unverified'};
  wait([...roster.slice(0,2),{...roster[2],...spoof}], [...docs.slice(0,2),{...docs[2],current_route:spoof}]);
  assert.deepEqual(['director','story','art','tweak','qc-b','other'].map(r => historicalRole('video-' + r)),
    ['lead','make','make','make','qc-b',null]);
});
