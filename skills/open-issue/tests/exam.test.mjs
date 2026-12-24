import {test} from 'node:test';
import assert from 'node:assert/strict';
import {grade} from './exam/grade.mjs';
const common={repo:'ember/rail',title:'票价',goal:'出票',reason:'售票',exclude:'不收费',sc:['票价正确。验证：unit（测试点：fare）']};
const fixture={...common,key:'rail',priority:'P2',tasks:['rate','ticket','flag'].map(id=>({...common,id,base:'main',env:'不涉及：本地',danger:'价格不能为负',files:{[id+'.js']:'改'}}))};
fixture.tasks[1].uses=[{from:'rate',name:'fare',input:'区段',output:'票价'}];
fixture.tasks[2].after=['ticket'];
test('判分器拒绝漏先后、额外等待、冲突和缺接口',()=>{
  assert.deepEqual(grade(2,fixture),[]);
  for(const mutate of [t=>delete t[2].after,t=>t[2].backport='ticket',t=>{delete t[2].after;t[2].files['ticket.js']='改'},t=>t[1].uses[0].name='']){
    const plan=structuredClone(fixture);
    mutate(plan.tasks);
    assert.ok(grade(2,plan).length);
  }
});
