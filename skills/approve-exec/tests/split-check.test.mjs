import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkSplit,splitRow} from '../scripts/lib/split-check.mjs';

const row = (n,dep='无',file='a.js') => splitRow('box/app#'+n,'box/app','## 范围\n- `'+file+'`：改\n## 依赖\n'+dep);
test('直接、间接先后，跨仓跨分支，通配和允许清单',()=>{
  const a=row(1), b=row(2);
  assert.match(checkSplit([a,b])[0].reason,/#1.*#2.*a.js.*合成.*先合/);
  for(const extra of [{repo:'box/b'},{base:'release/v1'},{after:[a.ref]}])
    assert.deepEqual(checkSplit([a,{...b,...extra}]),[]);
  assert.deepEqual(checkSplit([{...a,allowed:['a.js']},b]),[]);
  assert.ok(checkSplit([row(1,'无','tests/**'),row(2,'无','tests/a.js')])[0].hint);
  assert.deepEqual(checkSplit([a,row(2,'#1 先合'),row(3,'#2 先合')]),[]);
});
test('混合环、接口、硬依赖和回补',()=>{
  assert.equal(checkSplit([row(1,'#2 先合'),row(2,'等 #1 合入（需要基础代码）')]).length,2);
  for(const dep of ['基于 #1 的草稿开工（`x`）','等 #1 合入'])
    assert.ok(checkSplit([row(2,dep)]).length);
  for(const dep of ['基于 #1 的草稿开工（`x` 接收编号，返回价格）','等 #1 合入（回补：#1）'])
    assert.deepEqual(checkSplit([row(2,dep)]),[]);
});
