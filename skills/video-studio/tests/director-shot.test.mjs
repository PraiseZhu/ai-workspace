import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseDigest, buildShot, createDirector, handoff, locateDeviation, invalidate } from '../scripts/lib/director-shot.mjs';
import { buildDispatchTemplate } from '../scripts/lib/dispatch.mjs';

function sample() {
  const input = JSON.parse(readFileSync(new URL('./fixtures/director/shot.json',import.meta.url)));
  input.draft.base_digest = baseDigest(input.base);
  return input;
}

test('SC1 只有底稿给出意图，未知值、错镜和旧摘要不能冒充定稿', () => {
  const input = sample();
  const { director,version } = buildShot(input);
  assert.deepEqual(director.intent,input.draft);
  for (const key of ['make','review','settlement']) assert.equal(director[key].version,version);
  director.make.events[0] = '改写';
  assert.equal(director.intent.before,'鞋悬于水面');
  for (const change of [{ shot:'x' },{ free:null },{ free:['未知'] },{ revision:0 },{ method:'JSON' },
    { goal:'?' },{ base_digest:'stale' },{ supplement:['a','b'] }]) {
    assert.throws(() => buildShot({ ...input,draft:{ ...input.draft,...change } }));
  }
});

test('SC2 六种主法只选一种，未核能力时不产出可交接任务', () => {
  const input = sample();
  const strategies = ['精确分镜','节拍','极简','物性','声音','连续长镜'].map(method =>
    buildShot({ ...input,draft:{ ...input.draft,method } }).director.make.strategy);
  assert.equal(new Set(strategies).size,6);
  assert.equal(buildShot({ ...input,draft:{ ...input.draft,method:undefined,risk:'声画' } }).director.intent.method,'声音');
  const pending = buildShot({ ...input,capability:'unknown' });
  assert.equal(pending.status,'needs_evidence');
  assert.throws(() => handoff(pending,'make'),/待核/);
});

test('SC2/4 真实 learn prepare 默认停在粗片，显式写入仅发布一份，拒绝链接', t => {
  const dir = mkdtempSync(join(tmpdir(),'rain-'));
  t.after(() => rmSync(dir,{ recursive:true,force:true }));
  const input = sample();
  const file = join(dir,'intent.json');
  writeFileSync(join(dir,'shots.json'),JSON.stringify({ schema:1,shots:[input.base] }));
  writeFileSync(file,JSON.stringify(input));
  function run(args = [], code = 0) {
    const r = spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/vs.mjs',import.meta.url)),
      'learn','prepare','--film',dir,'--shot','rain','--input',file,'--json',...args],{ encoding:'utf8' });
    assert.equal(r.status,code,r.stderr+r.stdout);
    return JSON.parse(r.stdout);
  }
  const before = readdirSync(dir);
  assert.equal(run().status,'draft');
  run(['--commit=false'],1);
  writeFileSync(file,JSON.stringify({ ...input,capability:null }));
  assert.equal(run(['--commit']).status,'needs_evidence');
  assert.deepEqual(readdirSync(dir),before);
  writeFileSync(file,JSON.stringify(input));
  const pkg = run(['--commit']);
  assert.equal(run(['--commit']).file,pkg.file);
  assert.deepEqual(readdirSync(join(dir,'director','packages')),[pkg.version+'.json']);
  assert.deepEqual(JSON.parse(readFileSync(pkg.file)),run());
  writeFileSync(pkg.file,'{}');
  run(['--commit'],2);
  assert.deepEqual(readdirSync(dir).sort(),[...before,'director'].sort());
  rmSync(join(dir,'director'),{ recursive:true });
  mkdirSync(join(dir,'outside'));
  symlinkSync(join(dir,'outside'),join(dir,'director'),'junction');
  run(['--commit'],2);
  assert.deepEqual(readdirSync(join(dir,'outside')),[]);
});

test('SC3/6 同版交接只给本镜数据，保留原职责和指令，返修不换席位', () => {
  const input = sample();
  const { version } = buildShot(input);
  const original = { ...input.original,version,ledger:'工程台账' };
  const first = { ...input.deviation,version };
  const shot = { input,original,first,advice:() => '获准私有建议' };
  const params = { prompt:'只交雨夜镜头', message:'只交雨夜镜头' };
  const make = buildDispatchTemplate('make',params,{ shot });
  assert.equal(make.message.match(/只交雨夜镜头/g).length,1);
  assert.match(make.message,/获准私有建议/);
  assert.match(make.message,/下单前过门禁/);
  assert.throws(() => buildDispatchTemplate('make',{ ...params,message:'冲突' },{ shot }),/不一致/);
  const qc = buildDispatchTemplate('qc',params,{ shot }).create_worker.initial_task;
  assert.match(qc,/正常速度.*复述.*第一处偏差/);
  assert.doesNotMatch(qc,/工程台账|建议|物性|reason|refs/);
  assert.throws(() => handoff(buildShot(input),'qc',{ original:{ ...original,version:'old' } }));
  const repair = buildDispatchTemplate('make',params,{ shot:{ ...shot,repair:true } });
  assert.equal(repair.model_group,make.model_group);
  assert.match(repair.message,/落脚前溅水/);
  assert.doesNotMatch(repair.message,/建议|strategy|goal/);
  shot.advice = () => null;
  assert.doesNotMatch(buildDispatchTemplate('make',params,{ shot }).message,/获准私有建议/);
});

test('SC4 水花抢先先核剪点再查源，缺映射不猜，正确源只修接缝', () => {
  const { deviation,mapping } = sample();
  assert.equal(locateDeviation(deviation).action,'check_cut');
  const checked = { ...deviation,seamChecked:true };
  assert.equal(locateDeviation(checked).action,'needs_mapping');
  assert.deepEqual(locateDeviation({ ...checked,mapping }),{ action:'check_source',sourceFrame:22 });
  for (const [patch,expected] of [[{ speed:1 },17],[{ source:0 },10],[{ fps:30 },20]]) {
    assert.equal(locateDeviation({ ...checked,mapping:{ ...mapping,...patch } }).sourceFrame,expected);
  }
  assert.equal(locateDeviation({ ...checked,mapping,frame:80 }).action,'needs_mapping');
  assert.deepEqual(locateDeviation({ ...checked,mapping,sourceCorrect:true,spliceFailed:true }),
    { action:'repair_seam',sourceFrame:22,promote:false,blocked:true });
  assert.equal(locateDeviation({ ...checked,mapping,sourceCorrect:false }).action,'repair_source');
  for (const intentional of ['跳切','静默','错位']) assert.equal(locateDeviation({ intentional }).action,'preserve');
});

test('SC5 局部重核、A/C 同意图分版本、拒用推荐保留原流程', () => {
  const a = { id:'a',anchor:'old' }, b = { id:'b',depends_on:['a'] }, c = { id:'c' };
  const old = [a,b,c];
  assert.deepEqual(invalidate(old,[a,{ ...b,dialogue:'走' },c]),['lip:b','instruction:b']);
  assert.deepEqual(invalidate(old,[a,{ ...b,mix:'new' },c]),['mix:b']);
  assert.deepEqual(invalidate(old,[{ ...a,anchor:'new' },b,c]),['picture:a','picture:b']);
  assert.deepEqual(invalidate(old,[a,c]),['seam:a→c','final']);
  assert.deepEqual(invalidate(old,[c,a,b]),['seam:c→a','final']);
  const input = sample();
  const pkg = buildShot(input);
  input.base.mode = 'C';
  input.draft.base_digest = baseDigest(input.base);
  const other = buildShot({ ...input,capability:null });
  assert.notEqual(pkg.version,other.version);
  assert.equal(other.director.make.camera,'low');
  assert.deepEqual(other.director.make.events,pkg.director.make.events);
  assert.ok(!('prompt' in other.director.make));
  assert.equal(buildShot({ ...input,decline:true }).status,'draft');
  assert.doesNotMatch(buildDispatchTemplate('make').message,/本镜数据/);
});

test('SC6 复用上游真实 resolve，角色、许可与代次变化时不沿用旧结果', () => {
  let reads = 0, loads = 0;
  const input = sample();
  const compile = createDirector(() => { loads++; return input.direction; });
  const host = { role:'creator',receiver:'maker',scope:'rain',round:'one',domains:['visual'],
    policy:'v1',modelVersion:input.capability,manifest:{ schema:1,version:'1',mode:'active',generation:'g1',models:[input.capability] },
    provider:{ kind:'query',schema:1,version:'1',generation:'g1',read:() => assert.fail(),
      search({ type }) {
        reads++;
        const ref = { type,id:'rain',revision:1,generation:'g1' };
        return { schema:1,generation:'g1',status:'ok',items:[{ ref,summary:'历史成败',limits:[] }] };
      } } };
  const pkg = compile(input,host);
  assert.equal(pkg.director.lock.refs.length,1);
  assert.deepEqual(compile(input,host),pkg);
  assert.equal(reads,1);
  const shot = { input,compile,host };
  const template = () => buildDispatchTemplate('make',{}, { shot }).message;
  assert.equal(template(),template());
  assert.equal(template().match(/video_prompt/g).length,1);
  assert.doesNotMatch(template(),/历史成败/);
  assert.equal(reads,1);
  assert.equal(loads,1);
  assert.equal(compile(input,{ ...host,role:'coordinator' }).version,pkg.version);
  assert.equal(reads,2);
  assert.deepEqual(compile(input,{ ...host,domains:[] }).director.lock.refs,[]);
  assert.deepEqual(compile(input,{ ...host,manifest:{ ...host.manifest,generation:'g2' } }).director.lock.refs,[]);
  assert.deepEqual(compile({ ...input,decline:true },host).director.lock.refs,[]);
  assert.equal(reads,2);
  host.blocked = ['rain'];
  assert.doesNotMatch(template(),/video_prompt/);
  assert.equal(reads,3);
  host.manifest.models = [];
  assert.equal(compile(input,host).status,'needs_evidence');
  assert.throws(template,/待核/);
  host.manifest.models = [input.capability];
  host.modelVersion = 'other';
  assert.throws(template,/待核/);
});

test('SC6 公共库离线只撤下引用，旧制作门槛不变，恢复后重新取数', () => {
  const input = sample();
  const compile = createDirector(() => input.direction);
  const host = { role:'creator',receiver:'maker',scope:'rain',round:'offline',domains:['visual'],
    policy:'v1',modelVersion:input.capability,
    manifest:{ schema:1,version:'1',mode:'active',generation:'g1',models:[input.capability] } };
  const template = () => buildDispatchTemplate('make',{ prompt:'原指令' },{ shot:{ input,compile,host } }).message;
  const legacy = template();
  assert.match(legacy,/下单前过门禁.*原指令/s);
  assert.doesNotMatch(legacy,/video_prompt/);
  let online = false;
  host.provider = { kind:'query',schema:1,version:'1',generation:'g1',read:() => assert.fail(),
    search({ type }) {
      if (!online) return { status:'unavailable' };
      const ref = { type,id:'rain',revision:1,generation:'g1' };
      return { schema:1,generation:'g1',status:'ok',items:[{ ref,summary:'雨夜',limits:[] }] };
    } };
  assert.equal(template(),legacy);
  host.manifest.models = [];
  assert.throws(template,/待核/);
  host.manifest.models = [input.capability];
  online = true;
  assert.match(template(),/video_prompt/);
});

test('制作包重建、验片与返修交接不改独立报告，重放只计一次有效证据', async t => {
  const { prepare } = await import('../scripts/lib/director-shot.mjs');
  const { recordRecipe } = await import('../scripts/lib/learn.mjs');
  const { readRecipes, summarizeRecipesForShotType } = await import('../scripts/lib/plan.mjs');
  const { createTempEnv } = await import('./fixtures/helpers.mjs');
  const tmp = createTempEnv('vs-shot-evidence-');
  t.after(() => tmp.cleanup());
  const dir = join(tmp.root,'film'), libDir = join(tmp.root,'lib');
  const input = sample();
  const { valid } = JSON.parse(readFileSync(new URL('./fixtures/director/evidence.json',import.meta.url)));
  const opts = { shot:input.base.id, libDir, shotType:valid.shot_type, env:tmp.env };
  const report = join(dir,'qc',opts.shot,'v1','report.json');
  mkdirSync(join(dir,'qc',opts.shot,'v1'),{ recursive:true });
  writeFileSync(join(dir,'film.json'),JSON.stringify({ schema:1,codename:'rain' }));
  writeFileSync(join(dir,'shots.json'),JSON.stringify({ schema:1,shots:[input.base] }));
  const rebuild = () => {
    const pkg = prepare(dir,opts.shot,input,true);
    const original = { ...input.original,version:pkg.version };
    const first = { ...input.deviation,version:pkg.version };
    handoff(pkg,'qc',{ original });
    handoff(pkg,'repair',{ original,first });
    return pkg.file;
  };
  const file = rebuild();
  const saved = readFileSync(file);
  assert.equal(recordRecipe(dir,opts).record.verified,false);
  const data = JSON.stringify({ shot:opts.shot,kind:'video',result:'pass',evidence:valid });
  writeFileSync(report,data);
  for (let i = 0; i < 2; i++) {
    assert.equal(rebuild(),file);
    assert.equal(recordRecipe(dir,opts).record.verified,true);
  }
  const stats = summarizeRecipesForShotType(readRecipes(libDir),opts.shotType);
  assert.equal(stats.raw_count,3);
  assert.equal(stats.eligible_count,1);
  assert.equal(stats.verified.count,1);
  assert.equal(stats.film_count,1);
  assert.equal(readFileSync(report,'utf8'),data);
  assert.deepEqual(readFileSync(file),saved);
});

async function choiceScene(t) {
  const { exportShots } = await import('../../film-board/scripts/lib/segments.mjs');
  const { prepare } = await import('../scripts/lib/director-shot.mjs');
  const dir = mkdtempSync(join(tmpdir(),'choice-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const script = readFileSync(new URL('../../film-board/references/script.md',import.meta.url),'utf8');
  const shots = [...script.matchAll(/^([1-5])\. (.+)$/gm)].map(([,n,action],i) => ({
    id:'S0'+n,scene:'entry',action,lines:[],seconds:[3,2.5,6.5,2.5,3.5][i],
    direction:{hands_visible:i===2}
  }));
  const exported = exportShots({shots},shots.map(s=>({images:[{file:s.id+'.png'}]})),1);
  writeFileSync(join(dir,'shots.json'),JSON.stringify(exported));
  const base = exported.shots[2];
  assert.equal(base.start_sec*24,132);
  const doc = readFileSync(new URL('../docs/director.md',import.meta.url),'utf8');
  const scene = JSON.parse(doc.split('## 《等一下》')[1].split('```json')[1].split('```')[0]);
  const draft = {...scene,shot:base.id,revision:1,base_digest:baseDigest(base)};
  const input = {draft,direction:{style:'晨光',generation:'g',policy:'v',constraints:[]},capability:'tested'};
  return {dir,base,input,draft,prepare};
}

test('等一下：导出镜头经 prepare 交给制作员，旧包和新包的盲验都不带答案', async t => {
  const {dir,base,input,draft,prepare} = await choiceScene(t);
  const pkg = prepare(dir,base.id,input);
  assert.deepEqual(pkg,buildShot({...input,base}));
  assert.throws(()=>prepare(dir,base.id,{...input,draft:{...draft,base_digest:'old'}}),/版本/);
  const make = handoff(pkg,'make');
  assert.deepEqual(make.events,[draft.before,draft.trigger,draft.response,draft.after]);
  for (const key of ['must','free','avoid','supplement']) assert.deepEqual(make[key],draft[key]);
  assert.doesNotMatch(JSON.stringify(make),/reason|结局未知|S02/);
  const original = {revision:1,version:pkg.version,picture:'scene.mov',mix:'scene.wav'};
  for (const role of ['qc','qc-b']) {
    const blind = handoff(pkg,role,{original});
    assert.match(blind.questions.join(' '),/正常速度.*复述.*第一处偏差/);
    assert.deepEqual(Object.keys(blind).sort(),['goal','original','questions','shot','version']);
    assert.equal(blind.goal,'按原速独立复述所见所闻');
    assert.deepEqual(blind.original,{version:pkg.version,picture:original.picture,mix:original.mix});
    assert.doesNotMatch(JSON.stringify(blind),/reason|衣褶|同框|鞋带|承重|代系|催促|等待/);
    assert.throws(()=>handoff(pkg,role,{original:{...original,revision:2}}),/同版/);
    assert.throws(()=>handoff(pkg,role,{original:{...original,version:'old'}}),/同版/);
  }
  const shot = {input:{...input,base},original};
  const message = buildDispatchTemplate('qc',{}, {shot}).create_worker.initial_task;
  const makeTemplate = () => buildDispatchTemplate('make',{}, {shot}).message;
  const baseline = makeTemplate();
  assert.equal(baseline.match(/本镜数据/g).length,1);
  assert.equal(baseline.match(/孩子再试后才撤手/g).length,1);
  assert.doesNotMatch(baseline,/结局未知/);
  shot.host = {role:'creator',policy:'v',modelVersion:'tested',manifest:{schema:1,generation:'g',mode:'off'},
    provider:{search:()=>assert.fail('关闭时不查库')}};
  assert.equal(makeTemplate(),baseline);
  shot.input.decline = true;
  shot.advice = () => assert.fail('拒用后不再取建议');
  assert.equal(makeTemplate(),baseline);
  assert.doesNotMatch(message,/结局未知|大手的新落点|再试后才撤手/);
});

test('等一下：提前撤回核对时序，手部重叠核对构图，返修只发同版首偏差', async t => {
  const {dir,base,input,draft,prepare} = await choiceScene(t);
  const pkg = prepare(dir,base.id,input);
  const make = handoff(pkg,'make');
  const original = {revision:draft.revision,version:pkg.version,picture:'scene.mov',mix:'scene.wav'};
  // 首看记录由人提供。主控对照本镜合同选风险，不把画面判断交给自动分类器。
  for (const {frame,observed,risk,method,strategy} of [
    {frame:160,observed:'大手已经撤回，孩子到 F166 才再试',risk:'时序',
      method:'节拍',strategy:'按节拍依次标出转折'},
    {frame:196,observed:'两手重叠，看不出指尖与鞋带之间的空隙',risk:'构图',
      method:'精确分镜',strategy:'按画面位置核对起止构图'}
  ]) {
    const first = {version:pkg.version,frame,observed};
    const repair = handoff(pkg,'repair',{original,first});
    assert.deepEqual(repair.first,{frame,observed});
    assert.deepEqual(repair.original,{version:pkg.version,picture:'scene.mov',mix:'scene.wav'});
    const message = buildDispatchTemplate('make',{},{
      shot:{input:{...input,base},original,first,repair:true}
    }).message;
    assert.ok(message.includes(JSON.stringify(repair)));
    assert.doesNotMatch(message,/strategy|结局未知|reason/);

    // 从真实交接包核对被破坏的约束。独立试排下一版，不能覆盖原版返修凭据。
    if (risk === '时序') {
      assert.match(make.must.join(' '),/孩子再试后才撤手/);
      assert.match(make.events[1],/孩子重新捏住鞋带/);
      assert.match(make.events[2],/减速.*停住.*撤回/);
    } else {
      assert.match(make.goal,/两双手之间的空隙/);
      assert.match(make.supplement,/父左孩右.*鞋带、指尖、膝盖分离/);
    }
    const next = prepare(dir,base.id,{...input,draft:{...draft,revision:2,risk,method:undefined}});
    assert.equal(next.director.intent.method,method);
    assert.equal(handoff(next,'make').strategy,strategy);
    assert.throws(()=>handoff(next,'repair',{original:{...original,revision:2,version:next.version},first}),/同版首偏差/);
  }
});
