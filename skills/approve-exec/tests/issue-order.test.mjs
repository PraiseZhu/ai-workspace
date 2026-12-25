import {test} from 'node:test';
import assert from 'node:assert/strict';
import {orderInputs} from '../scripts/lib/issue.mjs';

test('顺序与执行解析同源，保留先合与已合入的前置',()=>{
  const read=text=>orderInputs('> 子 issue（PR 指向 release/2）\n## 依赖\n'+text,'org/app#2');
  assert.deepEqual(read('等 #3 合入（接口）\norg/lib#4 先合\n#5 已合入'),
    {base:'release/2',upstream:['org/app#3','org/app#5','org/lib#4']});
  for(const text of ['无，等 #3 合入','无依赖\n#4 先合','等接口合入','无\n## 依赖\n#4 先合'])
    assert.throws(()=>read(text),/依赖|上游/);
});
