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

test('无依赖说明不允许夹带中英文等待项，待绑定不能当作无前置',()=>{
  const read=text=>orderInputs('## 依赖\n'+text,'org/app#1');
  for(const text of ['无（待绑定）','无，待绑定','无（等待其他任务）','none (wait for #2)',
    '待绑定','无（等 #3 合入）','无依赖（#4 先合）','无（先入）','无，合入后','NONE (pending)','none (after #2)',
    '无（#3）','等待前置','待绑定\n#2 先合','不必等 #2 合入\n待绑定'])
    assert.throws(()=>read(text),/依赖|上游/,text);
  for(const text of ['无（独立改动）','无，随时可开工','无。','none (standalone)','不用等 #2 合入','无（无需等待）'])
    assert.deepEqual(read(text).upstream,[],text);
});
