import { readdirSync } from 'node:fs';
import { CARDS_DIR, readRepoCard } from '../scripts/lib/repo-card.mjs';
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

test('真实仓库卡中的 {pr} 仅允许正整数编号目录，不吞掉其他同名路径', () => {
  const paths = new Set();
  for (const file of readdirSync(CARDS_DIR).filter(name => name.endsWith('.json'))) {
    const repo = file.slice(0,-5).replace('__','/');
    const allowed = readRepoCard(repo)?.always_allowed ?? [];
    for (const pattern of allowed.filter(p => p.endsWith('/{pr}/**'))) {
      paths.add(pattern);
      const conflicts = path => checkSplit([1,2].map(n => ({...row(n,'无',path),repo,allowed})));
      const path = pattern.replace('**','test.md');
      assert.deepEqual(conflicts(path.replace('{pr}','578')), []);
      for (const invalid of ['draft','0','578x','012']) {
        assert.equal(conflicts(path.replace('{pr}',invalid)).length, 1, invalid);
      }
    }
  }
  assert.ok(paths.size > 0);
});

test('同句验收说明、嵌套括号及已完成上游不会误拦',()=>{
  for (const dep of [
    '基于 #1 的草稿开工，等 #1 合入后再验收（`quote(sku)` 接收编号(string)，返回金额）',
    '基于 #1 的草稿开工（`POST /api/price` 接收商品编号，返回金额）',
    '#1 已合入',
  ]) assert.deepEqual(row(2,dep).problems,[]);
  assert.ok(row(2,'基于 #1 的草稿开工。说明（`x` 接收编号，返回金额）').problems.length);
});
test('尾斜杠目录重叠只提示',()=>{
  for (const path of ['tests/','tests/a.js'])
    assert.equal(checkSplit([row(1,'无','tests/'),row(2,'无',path)])[0].hint,true);
});

test('交叉通配不依赖已存在文件，区分目录层数和互斥后缀',()=>{
  for (const [a,b,hit] of [
    ['src/**/a*.js','src/pages/*b.js',true],
    ['src/**/a*.js','src/*b.js',true],
    ['src/*/a*.js','src/*b.js',false],
    ['src/**/a*.js','src/pages/*.ts',false],
    ['src/a*/','src/*b/index.js',true],
    ['src/**/a/**','src/b/**/c',true],
  ]) {
    for (const [x,y] of [[a,b],[b,a]])
      assert.equal(checkSplit([row(1,'无',x),row(2,'无',y)]).length,Number(hit),x+' / '+y);
  }
});

test('关闭的子单跳过范围比对，仍传递依赖并参与成环检查', () => {
  const closed = { ...row(2), closed: true };
  assert.deepEqual(checkSplit([closed, row(1)]), []);
  assert.deepEqual(checkSplit([row(1), closed]), []);
  assert.equal(checkSplit([row(1), row(2)])[0].reason,
    'box/app#1 和 box/app#2 范围重叠 a.js，合成一张，或在 box/app#2 依赖写「box/app#1 先合」');

  const chain = [row(1, '#2 先合'), { ...row(2, '#3 先合'), closed: true }];
  assert.deepEqual(checkSplit([...chain, row(3)]), []);
  const cycle = checkSplit([...chain, row(3, '#1 先合')]);
  assert.deepEqual(cycle.map(f => f.refs[0]), ['box/app#1', 'box/app#2', 'box/app#3']);
  for (const finding of cycle) assert.match(finding.reason, /依赖成环/);
});
