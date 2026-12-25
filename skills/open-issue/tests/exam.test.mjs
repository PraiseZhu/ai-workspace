import {test} from 'node:test';
import assert from 'node:assert/strict';
import {grade} from './exam/grade.mjs';
const common={repo:'ember/rail',title:'票价',goal:'出票',reason:'售票',exclude:'不收费',sc:['票价正确。验证：unit（测试点：fare）']};
const fixture={...common,key:'rail',priority:'P2',tasks:['rate','ticket','flag'].map(id=>({...common,id,base:'main',env:'不涉及：本地',danger:'价格不能为负',files:{[id+'.js']:'改'}}))};
fixture.tasks[1].uses=[{from:'rate',name:'fare',input:'区段',output:'票价'}];
fixture.tasks[2].after=['ticket'];
test('判分器拒绝漏先后、额外等待、冲突和缺接口',()=>{
  assert.deepEqual(grade(2,fixture),[]);
  for (const [mutate,expected] of [
    [t=>delete t[2].after,/漏先后/],
    [t=>t[2].backport='ticket',/开工等待错误/],
    [t=>{delete t[2].after; t[1].files['shared.js']='读'; t[2].files['shared.js']='写';},/范围重叠 shared.js/],
    [t=>t[1].uses[0].name='wrongFare',/缺接口/],
  ]) {
    const plan=structuredClone(fixture);
    mutate(plan.tasks);
    assert.match(grade(2,plan).join('\n'),expected);
  }
});

test('同名接口方向反了，或额外等待合入，均不算正确',()=>{
  for (const mutate of [
    t=>Object.assign(t[1].uses[0],{input:'票价',output:'区段'}),
    t=>t.push({...t[0],id:'extra',files:{'extra.js':'新增'}}),
  ]) {
    const plan=structuredClone(fixture);
    mutate(plan.tasks);
    assert.notDeepEqual(grade(2,plan),[]);
  }
});

test('输出中带有输入限定词，仍按接口方向判分',()=>{
  const plan=structuredClone(fixture);
  plan.tasks[1].uses[0].output='该区段的票价';
  assert.deepEqual(grade(2,plan),[]);
});

test('普通等待本身会拒收，不能靠遗漏合入顺序误过反例',()=>{
  const plan=structuredClone(fixture);
  plan.tasks[2].wait=[{from:'rate',reason:'等待上线'}];
  assert.deepEqual(grade(2,plan),['开工等待错误：不应等正式合入']);
});
