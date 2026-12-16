import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { collectContext, collectRelated, createGhRunner, filterComments, parseIssue } from './collect-context.mjs';
import { validate, render, coverageFacets, snapshotBlob, NON_PRODUCT_SECTION } from './validate-and-render.mjs';
import { checkStyle } from './style-check.mjs';
import { contextIndex, readSection } from './read-context.mjs';
import { snapshotHash, assertContext, githubRepo } from './context-integrity.mjs';

const sha = 'a'.repeat(40), cutoff = '2026-10-01T10:00:00Z';
const issueUrl = 'https://github.com/acme/app/issues/1';
function comment(id, created, updated, body='text', author='human') {
  return { id, created_at: created, updated_at: updated, body, user: { login: author }, html_url: `${issueUrl}#issuecomment-${id}` };
}
test('blind collection excludes reference, future and retrospectively edited comments', () => {
  const early='2026-10-01T09:00:00Z', late='2026-10-01T11:00:00Z';
  const r=filterComments([comment(1,early,early),comment(2,early,early,'answer','DASH-S-CINDY[BOT]'),comment(3,cutoff,cutoff),comment(4,early,late),comment(5,early,early,'<!-- slack-sync type=issue-analysis source-delivery=x -->')], { cutoff, excludeAuthors:['dash-s-cindy[bot]'] });
  assert.deepEqual(r.kept.map(c=>c.id),[1]);
  assert.deepEqual(r.excluded.map(c=>c.reason),['analysis-excluded','after-cutoff','edited-after-cutoff','analysis-excluded']);
});
test('URL parser rejects alternate hosts, PRs and injected path segments', () => {
  assert.equal(parseIssue(issueUrl).repo,'acme/app');
  for (const s of ['https://github.com.evil/acme/app/issues/1','https://github.com/acme/app/pull/1','https://github.com/acme/app/issues/1?cmd=x']) assert.throws(()=>parseIssue(s));
});
function fixtureApi({pages=1, edited=null, failEdit=false, drift=false}={}) {
  let reads=0;
  return args=>{
    if(args[1]==='graphql') { if(failEdit)throw new Error('network'); return {data:{repository:{issue:{lastEditedAt:edited}}}}; }
    const endpoint=args.at(-1);
    if(endpoint.includes('/comments?')) { const page=Number(endpoint.split('page=').at(-1)); return page<pages?Array.from({length:100},(_,i)=>comment(page*100+i,'2026-10-01T09:00:00Z','2026-10-01T09:00:00Z')):[]; }
    reads++;
    return {title:'reported issue',body:drift&&reads>1?'changed':'body',state:'open',created_at:'2026-10-01T08:00:00Z',updated_at:'2026-10-01T09:00:00Z',comments:(pages-1)*100,user:{login:'human'}};
  };
}
const opts={issueUrl,repoDir:'/unused',ref:sha,cutoff};
const fixtureGit=(_bin,args)=>args.includes('remote')?'git@github.com:acme/app.git':args.includes('status')?'':sha;
const seal=c=>({...c,snapshot_sha256:snapshotHash(c)});
test('pagination is completed and edit timestamp is distinct from updated_at',()=>{
  const r=collectContext(opts,fixtureApi({pages:3}),fixtureGit);
  assert.equal(r.comments.length,200); assert.equal(r.pagination.complete,true); assert.deepEqual(r.data_gaps,[]); assert.equal(r.issue.edit_history_known,true);
});
test('pagination cap, edited issue, inaccessible edit history and changing input remain visible',()=>{
  const r=collectContext({...opts,maxPages:1},fixtureApi({pages:3,edited:'2026-10-01T11:00:00Z',drift:true}),fixtureGit);
  assert.equal(r.pagination.complete,false); assert.equal(r.data_gaps.length,3);
  const unknown=collectContext(opts,fixtureApi({failEdit:true}),fixtureGit);
  assert.equal(unknown.issue.edit_history_known,false); assert.equal(unknown.data_gaps.length,2);
  assert.equal(r.issue.body,'');assert.equal(unknown.issue.body,'');
});
function assessment(commit=sha) {
  return {schema_version:3,kind:'standard',issue_url:issueUrl,baselines:[{repo:'acme/app',sha:commit,label:'main'}],judgement:'原因尚未证实；已有入口需要核对。',
    decision_basis:{finding_indexes:[0],conditions:['仅适用于固定源码。'],unknowns:['未执行运行验证。'],countercheck:'存在 read 函数不证明生产入口可达，尚待入口核查。'},
    action:{text:'请报告者补充一次故障版本和触发步骤',done_when:'拿到能复现的版本与步骤才算完成补证',basis:[0]},
    basis_sections:[{title:'关键依据',list:true,items:[{text:'[[E1]] 只说明快照里有 read 函数，不能证明生产入口会调用它。',finding_indexes:[0]}]}],
    closing:{method:'本轮仅静态核验，未运行复现',open_points:[]},
    findings:[{claim:'该快照存在 read 函数。',status:'observed',evidence_ids:['E1']}],
    evidence:[{id:'E1',type:'code',label:'read 函数定义',repo:'acme/app',sha:commit,path:'entry.js',line_start:1,line_end:1,quote:'export const read = () => 1;'}],related:[]};
}
function context(commit=sha) { return seal({schema_version:2,issue:{url:issueUrl,title:'reported issue',body:'caller reports a failure'},baseline:{repo:'acme/app',sha:commit,requested_ref:commit},scene:{source_scope:'committed_snapshot',reported_version:null,platform:null,deployment:'unknown',configuration:'unknown',local_changes_present:false,unknowns:['实际运行未核实。']},comments:[],related:[],analysis_policy:{execution:'none',allowed_run_urls:[]},data_gaps:['附件未读取。']}); }
test('real Git object quote is verified independently of dirty working tree',()=>{
  const dir=mkdtempSync(join(tmpdir(),'issue-assess-test-'));
  try {
    const git=(...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
    git('init','-q'); writeFileSync(join(dir,'entry.js'),'export const read = () => 1;\n'); git('add','entry.js');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','fixture'); // M3 MAX signs commits globally; the fixture must not wait on gpg
    const commit=git('rev-parse','HEAD'); writeFileSync(join(dir,'entry.js'),'dirty unrelated change\n');
    assert.equal(validate(assessment(commit),context(commit),{'acme/app':dir}).ok,true);
    const bad=assessment(commit); bad.evidence[0].quote='export const read = () => 999;';
    assert.equal(validate(bad,context(commit),{'acme/app':dir}).ok,false);
    const input=join(dir,'assessment.json'), ctx=join(dir,'context.json'), output=join(dir,'rendered-01');
    const before=JSON.stringify(assessment(commit));writeFileSync(input,before);writeFileSync(ctx,JSON.stringify(context(commit)));
    const command=[fileURLToPath(new URL('./validate-and-render.mjs',import.meta.url)),'--assessment',input,'--context',ctx,'--repo',`acme/app=${dir}`,'--task-dir',dir];
    execFileSync(process.execPath,command,{encoding:'utf8'});
    writeFileSync(input,JSON.stringify({...assessment(commit),judgement:'later revision'}));
    const receipt=JSON.parse(readFileSync(join(output,'validation.json'),'utf8'));
    assert.equal(readFileSync(join(output,'assessment.json'),'utf8'),before);
    assert.equal(receipt.assessment_sha256,createHash('sha256').update(before).digest('hex'));
    assert.equal(receipt.comment_sha256,createHash('sha256').update(readFileSync(join(output,'comment.md'))).digest('hex'));
    const second=JSON.parse(execFileSync(process.execPath,command,{encoding:'utf8'}));
    assert.equal(second.output,join(realpathSync(dir),'rendered-02'));
    assert.equal(readFileSync(join(output,'assessment.json'),'utf8'),before);
    assert.throws(()=>execFileSync(process.execPath,[...command,'--out-dir',join(dir,'../outside')],{stdio:'pipe'}));
    assert.throws(()=>execFileSync(process.execPath,[...command,'--out-dir',output],{stdio:'pipe'}));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('unknown baseline, dangling citations and fabricated runtime evidence are rejected',()=>{
  for(const mutate of [a=>a.baselines[0].sha='b'.repeat(40),a=>a.findings[0].evidence_ids=['missing'],a=>a.findings[0].status='tested',a=>a.evidence.push({id:'R',type:'run',url:'https://example.invalid/run',note:'alleged execution'})]) {
    const a=assessment(); mutate(a); assert.equal(validate(a,context(),{'acme/app':'/unused'},()=> 'export const read = () => 1;\n').ok,false);
  }
});
test('unsafe paths and mismatched line ranges are rejected',()=>{
  for(const path of ['../secret','/secret','entry.js:token','a\\b']) {
    const a=assessment();a.evidence[0].path=path;
    assert.equal(validate(a,context(),{'acme/app':'/unused'},()=> 'export const read = () => 1;\n').ok,false);
  }
  const a=assessment();a.evidence[0].line_start=9;a.evidence[0].line_end=9;
  assert.equal(validate(a,context(),{'acme/app':'/unused'},()=> 'export const read = () => 1;\n').ok,false);
});
test('rendered comment follows the Cindy layout and keeps conditions, unknowns and input gaps visible',()=>{
  const a=assessment(), c=context(), out=render(a,c);
  assert.ok(out.comment.startsWith('**判断：**'+a.judgement));
  assert.ok(out.comment.includes('**行动：**请报告者补充一次故障版本和触发步骤。拿到能复现的版本与步骤才算完成补证。'));
  assert.ok(out.comment.includes('### 关键依据\n\n- [read 函数定义](https://github.com/acme/app/blob/'+sha+'/entry.js#L1-L1)'));
  assert.ok(out.comment.includes('核查基线为 `'+sha+'`，当前 Issue 无评论；本轮仅静态核验，未运行复现。'));
  for(const body of Object.values(out)) { assert.ok(body.includes(a.judgement));assert.ok(body.includes('仅适用于固定源码'));assert.ok(body.includes('未执行运行验证')); }
  assert.ok(out.comment.includes('附件未读取'));assert.ok(out.summary.length<1000);
  assert.ok(!out.comment.includes('[[')&&!out.comment.includes(a.decision_basis.countercheck));
  assert.equal(checkStyle(out.comment).ok,true);
  assert.ok(render(a,c,{update:true}).comment.startsWith('**更新／判断：**'));
  assert.ok(render(a,{...c,comments:[{id:1},{id:2}]}).comment.includes('已读取当前 Issue 的 2 条评论'));
  // 2026-10-13 #909: the writer put the label into the text and the comment opened with 「**判断：****判断：**」.
  const labelled={...a,judgement:'**判断：** '+a.judgement,action:{...a.action,text:'行动：'+a.action.text}};
  const once=render(labelled,c).comment;
  assert.ok(once.startsWith('**判断：**'+a.judgement));assert.ok(once.includes('**行动：**请报告者'));assert.equal(checkStyle(once).ok,true);
  assert.ok(render(labelled,c,{update:true}).comment.startsWith('**更新／判断：**'+a.judgement));
});
test('schema v3 rejects old drafts, dangling links, unlabeled evidence and loose structure',()=>{
  const check=a=>validate(a,context(),{'acme/app':'/unused'},()=> 'export const read = () => 1;\n');
  assert.equal(check(assessment()).ok,true);
  for(const mutate of [a=>a.schema_version=2,a=>a.kind='essay',a=>a.basis_sections[0].items[0].text='[[E9]] 不存在',a=>delete a.evidence[0].label,
    a=>a.action.done_when='尽快处理',a=>a.judgement='一。二。三。四。',a=>a.basis_sections=[],a=>a.basis_sections=[1,2,3].map(()=>({...assessment().basis_sections[0]})),
    a=>a.basis_sections[0].items[0].finding_indexes=[],a=>a.basis_sections[0].list='yes',a=>delete a.closing,a=>a.action.basis=[]]) {
    const a=assessment();mutate(a);assert.equal(check(a).ok,false,String(mutate));
  }
  const n=assessment();n.kind='non_product';assert.equal(check(n).ok,false);
  n.basis_sections[0].title=NON_PRODUCT_SECTION;assert.equal(check(n).ok,true);
  n.basis_sections.push({...n.basis_sections[0],title:'另一节'});assert.equal(check(n).ok,false);
  const long=assessment();long.basis_sections[0].items[0].text='[[E1]] '+'很长的依据。'.repeat(500);
  assert.ok(check(long).errors.some(x=>x.includes('超过上限')));
});
test('style check accepts the layouts Cindy uses and rejects the old fixed-column draft',()=>{
  const tail='\n\n### 关键依据\n\n- `src/a.ts:1` 证明入口存在，不证明已部署。\n\n核查基线为 `'+sha+'`，本轮仅静态核验。';
  for(const body of ['**判断：** 需要修复。\n\n**行动：** 建议开发补最小修复，回归通过才算完成。'+tail+'\n\n<!-- slack-sync type=issue-analysis source-delivery=x -->',
    '**判断**：需要修复。\n\n**首要行动：**\n1. 建议开发补最小修复。\n2. 回归通过才算完成。',
    '## 判断\n\n需要修复。\n\n## 行动\n\n建议开发补最小修复，回归通过才算完成。',
    '<!-- mivo-issue-assessment:v1 repo=a/b issue=1 input=x round=1 report=y -->\n**更新／判断：**需要修复。\n\n**行动：**回归通过才算完成。'+tail+'\n\n<sub>自动评估，非人工结论</sub>'])
    assert.deepEqual(checkStyle(body).errors,[],body);
  const old='<!-- mivo-issue-assessment:v1 -->\n🤖 Mivo 自动评估（评估材料，不是人工批准）\n\n## 判断\n\n需要修复。\n\n支持结论：核实项 1\n\n## 现场\n\n受检源码。\n\n## 行动\n\n1. 修复（依据：核实项 1）';
  const r=checkStyle(old);
  assert.equal(r.ok,false);for(const k of ['判断开头','旧版固定栏目','核实项'])assert.ok(r.errors.some(x=>x.includes(k)),k);
  assert.ok(checkStyle('**判断：**x\n\n**行动：**y\n\n| a | b |\n|---|---|').errors.some(x=>x.includes('表格')));
  assert.ok(checkStyle('**判断：****判断：** x\n\n**行动：**y').errors.includes('判断标签重复'));
  assert.ok(checkStyle('**判断：**x\n\n**行动：****行动：**y').errors.includes('行动标签重复'));
  assert.ok(checkStyle('**判断：**'+'字'.repeat(1200)+'\n\n**行动：**y',{kind:'non_product'}).errors.some(x=>x.includes('超过上限')));
});
test('in-session check reads the materialized snapshot, writes nothing and is refused for rendering',()=>{
  const dir=mkdtempSync(join(tmpdir(),'issue-assess-check-'));
  try {
    const code=join(dir,'code'),task=join(dir,'task');
    execFileSync('mkdir',['-p',code,task]);writeFileSync(join(code,'entry.js'),'export const read = () => 1;\n');
    const input=join(task,'assessment.json'),ctx=join(dir,'context.json');
    writeFileSync(input,JSON.stringify(assessment()));writeFileSync(ctx,JSON.stringify(context()));
    const script=fileURLToPath(new URL('./validate-and-render.mjs',import.meta.url));
    const ok=JSON.parse(execFileSync(process.execPath,[script,'--check-only','--assessment',input,'--context',ctx,'--snapshot',`acme/app=${code}`],{encoding:'utf8'}));
    assert.equal(ok.ok,true);assert.equal(ok.citations_checked,1);
    assert.deepEqual(execFileSync('ls',[task],{encoding:'utf8'}).trim().split('\n'),['assessment.json']);
    const bad=assessment();bad.evidence[0].line_start=2;bad.evidence[0].line_end=2;writeFileSync(input,JSON.stringify(bad));
    assert.throws(()=>execFileSync(process.execPath,[script,'--check-only','--assessment',input,'--context',ctx,'--snapshot',`acme/app=${code}`],{stdio:'pipe'}),e=>e.status===1&&JSON.parse(e.stdout).errors.length>0);
    assert.throws(()=>execFileSync(process.execPath,[script,'--assessment',input,'--context',ctx,'--snapshot',`acme/app=${code}`,'--task-dir',task],{stdio:'pipe'}),e=>String(e.stderr).includes('--snapshot 只用于'));
    symlinkSync(join(code,'entry.js'),join(code,'link.js'));
    assert.throws(()=>snapshotBlob(code,sha,'link.js'));assert.throws(()=>snapshotBlob(code,sha,'../context.json'));
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('related PR collects human supplements, review bodies and inline findings while excluding reference answers',()=>{
  const early='2026-10-01T09:00:00Z';
  const api=args=>{
    if(args[1]==='graphql')return {data:{repository:{pullRequest:{lastEditedAt:null}}}};
    const url=args.at(-1);
    if(url.endsWith('/issues/2'))return {title:'PR',body:'proposal',pull_request:{},state:'open',created_at:early,user:{login:'author'}};
    if(url.endsWith('/pulls/2'))return {head:{sha},base:{sha},state:'open',updated_at:early,merged_at:null};
    if(url.includes('/issues/2/comments?'))return [comment(1,early,early,'response ID already supplied'),comment(2,early,early,'reference answer','dash-s-cindy[bot]')];
    if(url.includes('/reviews?'))return [{id:3,user:{login:'review-bot'},submitted_at:early,state:'COMMENTED',body:'async gate concern',commit_id:sha,html_url:'https://github.com/acme/app/pull/2#pullrequestreview-3'}];
    if(url.includes('/pulls/2/comments?'))return [{...comment(4,early,early,'inline concern','review-bot'),path:'entry.js',line:2,commit_id:sha}];
    throw new Error(url);
  };
  const r=collectRelated('https://github.com/acme/app/pull/2',{cutoff,excludeAuthors:['dash-s-cindy[bot]']},api);
  assert.deepEqual(r.discussions.map(x=>x.id),[1,3,4]);
  assert.equal(r.discussions[1].body,'async gate concern');
  assert.equal(r.discussions[1].commit_id,sha);assert.equal(r.discussions[2].path,'entry.js');
  assert.equal(r.excluded_comments[0].id,2);
  assert.equal(r.author,'author');
  assert.ok(r.data_gaps.some(x=>x.includes('编辑历史')));
});
test('related discussion failure is a gap, not evidence that there are no objections',()=>{
  const api=args=>{
    if(args[1]==='graphql')return {data:{repository:{issue:{lastEditedAt:null}}}};
    if(args.at(-1).includes('comments?'))throw new Error('denied');
    return {title:'issue',body:'report',created_at:'2026-10-01T08:00:00Z',state:'open'};
  };
  const r=collectRelated('https://github.com/acme/app/issues/3',{cutoff},api);
  assert.equal(r.discussions.length,0);assert.ok(r.data_gaps.some(x=>x.includes('不能声称没有反馈')));
});

test('coverage must point at actual output, and missing work remains visible',()=>{
  const a=assessment(), c=context();c.analysis_policy.require_coverage=true;
  c.snapshot_sha256=snapshotHash(c);
  const check=()=>validate(a,c,{'acme/app':'/unused'},()=> 'export const read = () => 1;\n');
  assert.equal(check().ok,false);
  a.coverage=coverageFacets.map(facet=>({facet,status:'checked',finding_indexes:[0],note:'见对应最终结论与证据'}));
  assert.equal(check().ok,true);
  a.coverage[0].finding_indexes=[99];assert.equal(check().ok,false);
  a.coverage[0].finding_indexes=[];assert.equal(check().ok,false);
  a.coverage[0]={facet:'problem',status:'missing',finding_indexes:[],note:'附件无法读取，现象未完整核实'};
  assert.equal(check().ok,true);
  assert.ok(render(a,c).comment.includes('附件无法读取，现象未完整核实'));
});

test('context navigation exposes every discussion without dumping bodies, and pages explicitly',()=>{
  const c={issue:{url:issueUrl,title:'issue',body:'123456789'},baseline:{sha},comments:[],related:[{url:'https://github.com/acme/app/issues/2',title:'related',body:'body',discussions:[{id:4,author:'human',created_at:'2026-10-01',body:'existing response ID'},{id:5,author:'review[bot]',created_at:'2026-10-02',body:'review content'}]}]};
  const index=contextIndex(c);
  assert.equal(index.records[1].discussions.length,2);
  assert.ok(!JSON.stringify(index).includes('existing response ID'));
  assert.deepEqual(index.records[1].suggested_discussion_order,[4,5]);
  assert.deepEqual(readSection(c,{limit:4}).body,'1234');
  assert.equal(readSection(c,{limit:4}).next_offset,4);
  assert.equal(readSection(c,{offset:8,limit:4}).next_offset,null);
  assert.equal(readSection(c,{record:c.related[0].url,discussion:4}).body,'existing response ID');
  assert.throws(()=>readSection(c,{discussion:4}));
});

test('context readers retain state, edit dates, provenance and exclusion metadata',()=>{
  const stamp='2026-10-01T00:00:00Z';
  const c={issue:{url:issueUrl,title:'issue',body:'body',state:'open',created_at:stamp,updated_at:stamp,last_edited_at:null,edit_history_known:true},comments:[],excluded_comments:[{id:2,reason:'analysis-excluded'}],analysis_policy:{require_coverage:true},pagination:{complete:true},related:[{url:'https://github.com/acme/app/issues/2',title:'related',body:'text',state:'closed',created_at:stamp,updated_at:stamp,last_edited_at:stamp,observed_at:stamp,discussions:[]}]};
  const index=contextIndex(c);
  assert.equal(index.records[0].state,'open');assert.equal(index.records[1].state,'closed');assert.equal(index.records[1].last_edited_at,stamp);
  assert.equal(index.excluded_comments.length,1);assert.equal(index.analysis_policy.require_coverage,true);
  assert.equal(readSection(c,{record:c.related[0].url}).observed_at,stamp);
  assert.equal(readSection(c).edit_history_known,true);
});

test('CLI helpers run through symlinked discovery entries, including preserve-symlinks-main',()=>{
  const dir=mkdtempSync(join(tmpdir(),'issue-assess-alias-'));
  try {
    const ctx=join(dir,'context.json');writeFileSync(ctx,JSON.stringify(context()));
    const aliasDir=join(dir,'skill-scripts');symlinkSync(dirname(fileURLToPath(import.meta.url)),aliasDir);
    const reader=join(aliasDir,'read-context.mjs');
    for(const flags of [[],['--preserve-symlinks-main']]){
      const result=JSON.parse(execFileSync(process.execPath,[...flags,reader,ctx,'--index'],{encoding:'utf8'}));
      assert.equal(result.issue,issueUrl);
    }
    for(const name of ['collect-context.mjs','validate-and-render.mjs']){
      const alias=join(aliasDir,name);
      for(const flags of [[],['--preserve-symlinks-main']])assert.throws(()=>execFileSync(process.execPath,[...flags,alias],{stdio:'pipe'}),e=>e.status===1);
    }
    const moduleUrl=new URL('./read-context.mjs',import.meta.url).href;
    assert.equal(execFileSync(process.execPath,['--input-type=module','-'],{input:`import { contextIndex } from '${moduleUrl}'; console.log(typeof contextIndex);`,encoding:'utf8'}).trim(),'function');
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('scene rejects wrong repository and exposes stale main and dirty worktree',()=>{
  assert.equal(githubRepo('https://github.com/Acme/App.git'),'acme/app');
  assert.equal(githubRepo('git@github.com:Acme/App.git'),'acme/app');
  assert.throws(()=>collectContext(opts,fixtureApi(),()=>sha),/origin/);
  const api=args=>args.at(-1).endsWith('/commits/main')?{sha:'b'.repeat(40)}:fixtureApi()(args);
  const git=(bin,args)=>args.includes('status')?'?? local.txt':fixtureGit(bin,args);
  const c=collectContext({...opts,ref:'origin/main',reportedVersion:'1.2',platform:'Windows'},api,git);
  assert.equal(c.scene.local_changes_present,true);assert.equal(c.scene.reported_version,'1.2');
  assert.ok(c.data_gaps.some(x=>x.includes('远端 main 不同')));assertContext(c);
});

test('tampered snapshot and unbound decisions/actions cannot pass',()=>{
  const check=(a,c=context())=>validate(a,c,{'acme/app':'/unused'},()=> 'export const read = () => 1;\n');
  const c=context();c.issue.body='changed';assert.equal(check(assessment(),c).ok,false);
  for(const mutate of [a=>delete a.decision_basis,a=>a.decision_basis.finding_indexes=[99],a=>a.action.basis=[],a=>a.decision_basis.countercheck='',a=>a.decision_basis.unknowns=[]]){
    const a=assessment();mutate(a);assert.equal(check(a).ok,false);
  }
});

test('external evidence needs a collected quote and PR state must match its observation',()=>{
  let c=context();c.related=[{url:'https://github.com/acme/app/pull/2',type:'pr',title:'PR',body:'implemented in this head',state:'open',pull:{head_sha:sha,base_sha:sha,merged_at:null},observed_at:'2026-10-01T09:00:00Z',discussions:[]}];c=seal(c);
  const a=assessment();a.evidence.push({id:'E2',type:'pr',url:c.related[0].url,quote:'implemented in this head',note:'作者描述，不证明已交付'});
  a.related=[{url:c.related[0].url,relationship:'待核实的实现提案',state:'open',as_of:c.related[0].observed_at}];
  const check=()=>validate(a,c,{'acme/app':'/unused'},()=> 'export const read = () => 1;\n');
  assert.equal(check().ok,true);
  a.evidence[1].url='https://example.invalid/never-collected';assert.equal(check().ok,false);
  a.evidence[1].url=c.related[0].url;a.evidence[1].quote='fabricated text';assert.equal(check().ok,false);
  a.evidence[1].quote='implemented in this head';a.related[0].state='merged';assert.equal(check().ok,false);
  a.related[0].state='open';a.related[0].as_of='2099-01-01';assert.equal(check().ok,false);
});

test('allowed run URL alone is not a result; scope and passing assertion are required',()=>{
  const a=assessment();let c=context();const url='https://example.invalid/run/42';
  c.analysis_policy={execution:'allowed',allowed_run_urls:[url]};
  a.evidence.push({id:'run',type:'run',url,check_id:'C1',quote:'restores one entry',note:'隔离场景'});
  a.findings.push({claim:'本次隔离场景恢复一个条目',status:'tested',evidence_ids:['run']});
  const check=()=>validate(a,seal(c),{'acme/app':'/unused'},()=> 'export const read = () => 1;\n');
  assert.equal(check().ok,false);
  c.run_receipts=[{url,executed_by:'this-task',command:'fixture-test',environment:'isolated fixture',executed_at:'2026-10-01T09:00:00Z',repo:'acme/app',sha,checks:[{id:'C1',assertion:'restores one entry',result:'pass'}]}];
  assert.equal(check().ok,true);c.run_receipts[0].checks[0].result='fail';assert.equal(check().ok,false);
});

test('related metadata drift is retained and oversized summaries fail without truncating conditions',()=>{
  let reads=0;const api=args=>args[1]==='graphql'?{data:{repository:{issue:{lastEditedAt:null}}}}:args.at(-1).includes('/comments?')?[]:{title:'title',body:++reads===1?'before':'after',state:'open',created_at:'2026-10-01T08:00:00Z'};
  const r=collectRelated('https://github.com/acme/app/issues/2',{},api);assert.ok(r.data_gaps.some(x=>x.includes('采集期间发生变化')));
  const a=assessment();a.decision_basis.conditions=['必须保留的条件。'.repeat(150)];
  const result=validate(a,context(),{'acme/app':'/unused'},()=> 'export const read = () => 1;\n');
  assert.equal(result.ok,false);assert.ok(result.errors.some(x=>x.includes('1000')));
  assert.ok(render(a,context()).summary.includes(a.decision_basis.conditions[0]));
});

test('stale main cannot hide exhausted discussion pages',()=>{
  const base=fixtureApi({pages:3});const api=args=>args.at(-1).endsWith('/commits/main')?{sha:'b'.repeat(40)}:base(args);
  const c=collectContext({...opts,ref:'origin/main',maxPages:1},api,fixtureGit);
  assert.equal(c.pagination.complete,false);
  assert.ok(c.data_gaps.some(x=>x.includes('远端 main 不同')));
  assert.ok(c.data_gaps.some(x=>x.includes('页上限')));
});

test('caller-collected web sources are frozen and later sources excluded from historical input',()=>{
  const web={url:'https://example.invalid/official-doc',title:'reference',body:'The limit is 42.',observed_at:'2026-10-01T09:00:00Z'};
  const c=collectContext({...opts,supplementalSources:[web]},fixtureApi(),fixtureGit);
  const a=assessment();a.evidence.push({id:'doc',type:'web',url:web.url,quote:'The limit is 42.',note:'文档声明，不证明已部署配置'});
  assert.equal(validate(a,c,{'acme/app':'/unused'},()=> 'export const read = () => 1;\n').ok,false);
  a.coverage=coverageFacets.map(facet=>({facet,status:'checked',finding_indexes:[0],note:'fixture'}));
  assert.equal(validate(a,c,{'acme/app':'/unused'},()=> 'export const read = () => 1;\n').ok,true);
  assert.equal(readSection(c,{record:web.url}).body,web.body);
  const late=collectContext({...opts,supplementalSources:[{...web,observed_at:'2026-10-01T11:00:00Z'}]},fixtureApi(),fixtureGit);
  assert.equal(late.sources.length,0);assert.ok(late.data_gaps.some(x=>x.includes('晚于 cutoff')));
});

test('explicit exclusions preserve human account comments and copied markers, scoped by repo and kind',()=>{
  const at='2026-10-01T09:00:00Z';
  const rows=[comment(1,at,at,'human','PraiseZhu'),comment(2,at,at,'<!-- mivo-issue-assessment:v1 copied -->','PraiseZhu'),comment(3,at,at,'<!-- slack-sync type=issue-analysis -->','bot'),{...comment(4,at,at),kind:'review'}];
  const opts={repo:'acme/app',exclusionMode:'explicit-ids',excludeAuthors:['PraiseZhu'],excludeCommentKeys:[{repo:'acme/app',kind:'discussion',id:2},{repo:'other/app',kind:'discussion',id:1},{repo:'acme/app',kind:'discussion',id:4}]};
  const selected=filterComments(rows,opts);
  assert.deepEqual(selected.kept.map(c=>c.id),[1,3,4]);
  assert.deepEqual(selected.excluded,[{id:2,reason:'verified-own-assessment'}]);
  assert.equal(filterComments(rows,{...opts,repo:'other/app'}).kept.some(c=>c.id===2),true);
  assert.throws(()=>filterComments(rows,{...opts,excludeCommentKeys:[{repo:'acme/app',kind:'invalid',id:1}]}));
});

test('#192 SC1 collect-context 全部 gh 读取走 PraiseTriage，makecindy/cindy 回退个人并留 1 行 personal_fallback', () => {
  const seen = [];
  const getToken = (owner, opts) => {
    if (owner === 'makecindy') {
      const err = new Error(`没有 owner ${owner} 的安装`);
      err.code = 'MISSING_INSTALLATION';
      throw err;
    }
    return `${opts.app}-${owner}-token`;
  };
  const spawn = (bin, args, opts) => {
    seen.push({ bin, args, env: opts.env });
    if (args[1] === 'graphql') return { status: 0, stdout: JSON.stringify({ data: { repository: { issue: { lastEditedAt: null } } } }) };
    if (args.at(-1).includes('/comments?')) return { status: 0, stdout: '[]' };
    if (args.at(-1).endsWith('/commits/main')) return { status: 0, stdout: JSON.stringify({ sha }) };
    return { status: 0, stdout: JSON.stringify({ title: 'bug', body: 'desc', state: 'open', comments: 0, user: { login: 'PraiseZhu' }, created_at: '2026-10-01T08:00:00Z', updated_at: '2026-10-01T08:00:00Z' }) };
  };
  const api = createGhRunner({ spawn, env: { PATH: process.env.PATH, GH_TOKEN: 'personal', GITHUB_TOKEN: 'personal2' }, getToken });
  const gitFor = (repo) => (bin, args) => args.includes('rev-parse') ? sha : args.includes('get-url') ? `https://github.com/${repo}.git` : '';

  collectContext({ issueUrl: 'https://github.com/PraiseZhu/project-skills/issues/192', repoDir: '/unused' }, api, gitFor('PraiseZhu/project-skills'));
  const praiseCount = seen.length;
  assert.ok(praiseCount >= 4);
  for (const call of seen) {
    assert.equal(call.env.GH_APP, 'PraiseTriage');
    assert.equal(call.env.GH_TOKEN, 'PraiseTriage-PraiseZhu-token');
    assert.equal(call.env.GITHUB_TOKEN, undefined);
  }

  collectContext({ issueUrl: 'https://github.com/xindong/mivo-canvas-plugin/issues/10', repoDir: '/unused' }, api, gitFor('xindong/mivo-canvas-plugin'));
  const xindongCalls = seen.slice(praiseCount);
  assert.ok(xindongCalls.length >= 4);
  for (const call of xindongCalls) {
    assert.equal(call.env.GH_APP, 'PraiseTriage');
    assert.equal(call.env.GH_TOKEN, 'PraiseTriage-xindong-token');
  }

  let stderrText = '';
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrText += String(chunk); return true; };
  try {
    collectContext({ issueUrl: 'https://github.com/makecindy/cindy/issues/9', repoDir: '/unused' }, api, gitFor('makecindy/cindy'));
  } finally {
    process.stderr.write = origWrite;
  }
  const cindyCalls = seen.slice(praiseCount + xindongCalls.length);
  assert.ok(cindyCalls.length >= 4);
  for (const call of cindyCalls) {
    assert.equal(call.env.GH_TOKEN, undefined);
    assert.equal(call.env.GH_APP, undefined);
    assert.equal(call.env.GITHUB_TOKEN, undefined);
  }
  const fallbackLines = stderrText.trim().split('\n').filter((line) => line.includes('personal_fallback'));
  assert.deepEqual(fallbackLines, ['personal_fallback: makecindy']);

  // 跨仓已装 App 签发失败（AppTokenError）直接抛错，不被 catch 掩盖成普通 data_gap
  const failingApi = createGhRunner({
    spawn,
    env: { PATH: process.env.PATH },
    getToken: (owner, opts) => {
      if (owner === 'xindong') {
        const err = new Error('令牌签发失败（owner xindong）');
        err.name = 'AppTokenError';
        throw err;
      }
      return `${opts.app}-${owner}-token`;
    },
  });
  assert.throws(
    () => collectContext({ issueUrl: 'https://github.com/PraiseZhu/project-skills/issues/192', repoDir: '/unused', codeRepo: 'xindong/cindy-mivo-plugin' }, failingApi, gitFor('xindong/cindy-mivo-plugin')),
    /令牌签发失败/,
  );
  assert.throws(
    () => collectContext({ issueUrl: 'https://github.com/PraiseZhu/project-skills/issues/192', repoDir: '/unused', relatedUrls: ['https://github.com/xindong/cindy-mivo-plugin/issues/1'] }, failingApi, gitFor('PraiseZhu/project-skills')),
    /令牌签发失败/,
  );
});
