import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { check, create } from '../../open-issue/scripts/plan.mjs';
import { mark, pending, registerSource } from '../scripts/backfill.mjs';

const ref='acme/app#10';
const source={channel:'slack',session:'fixture-destination',thread:'fixture-topic',url:'https://example.org/topic'};
const root=fileURLToPath(new URL('../../../',import.meta.url));
function setup(t) {
  mkdirSync(root+'_tmp',{recursive:true});
  const dir=mkdtempSync(root+'_tmp/backfill-');
  const old=process.env.BUILD_ACCEPT_STATE_DIR;
  process.env.BUILD_ACCEPT_STATE_DIR=dir;
  t.after(()=>{
    if (old===undefined) delete process.env.BUILD_ACCEPT_STATE_DIR;
    else process.env.BUILD_ACCEPT_STATE_DIR=old;
    rmSync(dir,{recursive:true});
  });
  return dir;
}
test('建单校验来源，只在 apply 后登记，公开请求和返回值不含地址',t=>{
  const dir=setup(t);
  const common={repo:'acme/app',goal:'读取价格',reason:'展示金额',exclude:'不改库存',sc:['读取价格正确。验证：unit（测试点：price）']};
  const plan={...common,key:'demo',title:'价格',priority:'P2（依据：改进）',source,
    tasks:[{...common,id:'a',title:'价格',base:'main',files:{'a.js':'计算'},danger:'不能丢失精度',env:'不涉及：本地计算'}]};
  for(const k of Object.keys(source)) {
    const broken={...source}; delete broken[k];
    assert.match(check({...plan,source:broken}).errors.join(),/source/);
  }
  const preview=create(plan);
  assert.throws(()=>pending(),/ENOENT/);
  const writes=[];
  const result=create(plan,{apply:true,request:(_,data)=>{
    if(!data) return [];
    writes.push(data); return {number:10};
  },status:()=>({ok:true,items:[{ref,state:'ready'}]}),register:r=>r});
  assert.equal(writes.length,1);
  assert.doesNotMatch(JSON.stringify({preview,result,writes}),/fixture-destination|fixture-topic|example\.org/);
  const file=dir+'/backfill/'+encodeURIComponent(ref)+'.json';
  assert.deepEqual(JSON.parse(readFileSync(file)).source,source);
  assert.throws(()=>registerSource(ref,{...source,session:'other'}),/不同/);
  writeFileSync(file,JSON.stringify({ref,source:{channel:'group'}}));
  assert.throws(()=>pending(),/source/);
  writeFileSync(file,'{');
  assert.throws(()=>pending(),/无法读取/);
});

function github(children=[]) {
  return ()=> ([,path])=>{
    if(path.endsWith('/issues/10')) return {number:10,state:'closed',body:'任务'};
    if(path.includes('/sub_issues')) return children.map(number=>({number,body:'子单',repository_url:'https://api.github.com/repos/acme/app'}));
    if(path.includes('/comments')) return ['other','praisebuild[bot]'].map((login,id)=>({
      id:id+1,user:{login},body:'[BUILD] 总 issue 验收 · 第 1 次：通过'}));
    if(path.includes('/timeline')) {
      const n=Number(path.match(/issues\/(\d+)/)[1]);
      if(children.length && n===10) return [];
      return [{event:'cross-referenced',source:{issue:{body:'任务 issue：acme/app#'+n,
        pull_request:{url:'https://api.github.com/repos/acme/app/pulls/'+(n+10)}}}}];
    }
    if(path.includes('/pulls/')) return {state:'closed',merged_at:'2030-01-01'};
    throw Error(path);
  };
}

test('独立单四时刻按事实去重，提醒送达不代替原线程回执',t=>{
  setup(t);
  registerSource(ref,source);
  const rows=pending(github());
  assert.deepEqual(rows.map(r=>r.moment),['opened:acme/app#20','merged:acme/app#20','verdict:2','closed']);
  assert.ok(rows.every(r=>r.ref===ref && r.summary && !r.notified));
  mark(ref,'closed','sent');
  assert.equal(pending(github()).at(-1).notified,true);
  for(const row of rows) mark(ref,row.moment);
  registerSource(ref,source);
  assert.deepEqual(pending(github()),[]);
});
test('总单分别跟进每个子 PR',t=>{
  setup(t); registerSource(ref,source);
  mark(ref,'merged:acme/app#21');
  assert.deepEqual(pending(github([11,12])).map(r=>r.moment),
    ['opened:acme/app#21','opened:acme/app#22','merged:acme/app#22','verdict:2','closed']);
});
test('派单只唤醒 BUILD，失败重试，真实回执文件防重，空跑不投递',t=>{
  setup(t); registerSource(ref,source);
  execFileSync('python3',['-B','-c',`
import importlib.util, json, subprocess, os
from pathlib import Path
spec=importlib.util.spec_from_file_location("dispatch","skills/build-accept/scripts/dispatch-run.py")
mod=importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
seen=[]
class Client:
    def call(self,method,data):
        if method=="host.capabilities": return {"granted":["sessions.dispatch"]}
        assert method=="sessions.dispatch" and data["target_session_id"]=="build"
        assert data["message"].startswith("[回填] acme/app#10 ")
        seen.append(data["message"].splitlines()[0])
        if len(seen)==1: return {"ok":False}
        return {"target_session_id":"build","wake_kind":"queued"}
def runner(cmd,**kwargs):
    if cmd[2]=="pending":
        files=list((Path(os.environ["BUILD_ACCEPT_STATE_DIR"])/"backfill"/"receipts").iterdir())
        data=[dict(ref="acme/app#10",moment=m,summary="事实",notified=any(m in f.name for f in files)) for m in ["closed","verdict:2"]]
        data[1]["notified"]=any("verdict%3A2" in f.name for f in files)
        return subprocess.CompletedProcess(cmd,0,json.dumps(data))
    if cmd[2] in ("active","sent"): return subprocess.run(cmd,**kwargs)
    return subprocess.CompletedProcess(cmd,0,"{}")
def run(dry=False):
    return mod.run_once(client=Client(),target_session_id="build",runner=runner,dry_run=dry)
run(True)
assert not seen
assert len(run()["failed"])==1 and len(seen)==2
assert len(run()["backfill"])==1 and seen[0]==seen[2]
assert not run()["backfill"] and len(seen)==3
original=runner
def runner(cmd,**kwargs):
    if cmd[2]=="active": return subprocess.CompletedProcess(cmd,0,'["other/repo#1","acme/app#10"]')
    if cmd[2]=="pending":
        if cmd[3]=="other/repo#1": raise subprocess.TimeoutExpired(cmd,120)
        return subprocess.CompletedProcess(cmd,0,json.dumps([dict(ref=cmd[3],moment="verdict:3",summary="事实",notified=False)]))
    return original(cmd,**kwargs)
result=run()
assert result["failed"]==[dict(kind="backfill",ref="other/repo#1",error="TimeoutExpired")]
assert result["backfill"]==["acme/app#10 verdict:3"] and len(seen)==4
`],{cwd:root});
});
test('回填写明收件人、格式和送达后标记',()=>{
  const doc=readFileSync(new URL('../SKILL.md',import.meta.url),'utf8');
  assert.match(doc,/## 回填[^]*?\[回填\][^]*?第 8 节[^]*?来源渠道会话[^]*?送达后[^]*?backfill.mjs mark/);
});

test('演练删完最后一张登记仍能派单，回执目录损坏则报错',t=>{
  const dir=setup(t);
  registerSource(ref,source);
  rmSync(dir+'/backfill/'+encodeURIComponent(ref)+'.json');
  assert.deepEqual(pending(),[]);
  rmSync(dir+'/backfill/receipts',{recursive:true});
  assert.throws(()=>pending(),/receipts|回执/);
});

test('全部回填后停止轮询，单独标记关闭不能漏掉验收或 PR',t=>{
  setup(t);
  registerSource(ref,source);
  mark(ref,'closed');
  const rows=pending(github());
  assert.equal(rows.length,3);
  for (const row of rows) mark(ref,row.moment);
  assert.deepEqual(pending(github()),[]);
  let calls=0;
  pending(()=>{calls++; return github()();});
  assert.equal(calls,0);
});

test('单个仓库读取失败保留失败单号，另一仓仍列出四项',t=>{
  setup(t);
  registerSource('aaa/example#1',source);
  registerSource(ref,source);
  const failures=[];
  const rows=pending(owner=>{
    if (owner==='aaa') throw Error('模拟读取失败');
    return github()();
  },failures);
  assert.deepEqual(failures,['aaa/example#1']);
  assert.equal(rows.length,4);
  assert.ok(rows.every(row=>row.ref===ref));
});
