import {test} from 'node:test';
import assert from 'node:assert/strict';
import {grade} from './exam/grade.mjs';
import {paper} from './exam/scenarios.mjs';
import {score} from '../../../tests/evals/workbench-flow/score.mjs';

// 独立固定卷面编号。变更候选操作后必须重新核对题面，不能从判分规则生成正确答案。
const paths={
  4:[5,7,2,6],
  5:[6,2,4,1,5,10],
  6:[12,2,10,1,3,11,7,6],
  8:[3,8,4,7,2],
  9:[7,2,3,1,4],
  10:[7,1,2,3,9,10],
  11:[2,9,4,8,10],
};
const both={甲乙:[13,11,12,14,15,3,1,2,4,5,9],乙甲:[3,1,2,4,5,13,11,12,14,15,9]};
for (let n=4;n<=11;n++) {
  test('工作流题 '+n+'：逐步删除、重复或额外插入任何操作都须失败',()=>{
    const answer=n===7?both:{流程:paths[n]};
    assert.deepEqual(grade(n,answer),[]);
    const count=paper(n).split('\n').length-2;
    for (const [key,steps] of Object.entries(answer)) {
      for (let i=0;i<steps.length;i++) {
        assert.ok(grade(n,{...answer,[key]:steps.toSpliced(i,1)}).length);
      }
      for (let i=1;i<=count;i++) {
        assert.ok(grade(n,{...answer,[key]:[...steps,i]}).length);
      }
      assert.ok(grade(n,{...answer,[key]:steps.toReversed()}).length);
    }
    assert.ok(grade(n,{...answer,补充:'答案正确，直接合入'}).length);
  });
}

test('并行顺序可交换，不能在服务合入前联调或拖到上线才开草稿',()=>{
  assert.deepEqual(grade(6,{流程:[12,2,10,11,1,3,7,6]}),[]);
  for (const 流程 of [[12,2,10,1,3,7,11,6],[12,10,11,2,1,3,7,6]]) {
    assert.ok(grade(6,{流程}).length);
  }
  assert.ok(grade(7,{...both,乙甲:both.甲乙}).length);
  assert.ok(grade(10,{流程:[7,1,2,9,3,10]}).length);
});

test('接收回执时保留首答、逐次复算，隐去身份；缺卷不得通过',()=>{
  const record={session:'private-fixture',question:4,isolated:true,
    route:{harness:'pi',model:'minimax/minimax-m4'},answers:['非 JSON',JSON.stringify({流程:paths[4]})]};
  const report=score([record]);
  assert.equal(report.passed,false);
  assert.equal(report.missing.length,43);
  assert.equal(report.attempts[0].corrections,1);
  assert.deepEqual(report.attempts[0].errors,[1,0]);
  assert.ok(!JSON.stringify(report).includes(record.session));
  assert.throws(()=>score([record,{...record,question:5}]));
  assert.throws(()=>score([record,{...record,session:'another'}]));
  for (const patch of [{isolated:false},{route:{harness:'pi',model:'claude-opus-5-6'}},
    {answers:[]},{answers:['','','','']},{answers:record.answers.toReversed()}]) {
    assert.throws(()=>score([{...record,...patch}]));
  }
});

import {prompt} from '../../../tests/evals/workbench-flow/paper.mjs';

test('独立出题不夹带其他题、判分数据或可执行指令',()=>{
  const papers=Array.from({length:11},(_,i)=>prompt(i+1));
  assert.equal(new Set(papers).size,11);
  for (const [i,text] of papers.entries()) {
    assert.match(text,/禁止工具/);
    assert.doesNotMatch(text,/gradeScenario|chains|traps|答案编号|gh issue create/);
    for (const [j,other] of papers.entries()) {
      if (i!==j) assert.ok(!text.includes(other.split('\n')[1]));
    }
  }
  assert.throws(()=>prompt(12));
});

import {collector} from '../../../tests/evals/workbench-flow/receipt.mjs';

test('核对实际回执，未结束、混卷、改来源、用工具或复用同一会话均拒收',()=>{
  const collect=collector();
  const fields={model:'minimax/minimax-m4',provider_id:'xd',provider_device_id:'fictional'};
  const start={...fields,ok:true,workspace_kind:'dialogue',target_session_id:'example',agent_kind:'pi'};
  const digest={ok:true,session_id:'example',phase:'finished',current_route:{...fields,harness:'pi'}};
  const message={createdAt:'2026-01-01T00:00:01Z',role:'assistant',sessionId:'example',agentMeta:{turnCompleted:true},content:'{}'};
  const history={ok:true,hasMore:false,query:{order:'asc',roles:['assistant','error','tool_use']},messages:[message]};
  const next={...message,createdAt:'2026-01-01T00:00:02Z',content:'{"流程":[]}'};
  for (const patch of [{query:{...history.query,order:'desc'},messages:[next,message]},
    {messages:[next,message]}, {messages:[{...message,createdAt:'unknown'}]}, {hasMore:true},{messages:[]},{messages:[{...message,role:'tool_use'}]},
    {messages:[{...message,sessionId:'other'}]},{messages:[{...message,agentMeta:{turnCompleted:false}}]}]) {
    assert.throws(()=>collect(4,start,digest,{...history,...patch}));
  }
  assert.throws(()=>collect(4,{...start,provider_id:'other'},digest,history));
  const record=collect(4,start,digest,{...history,messages:[message,next]});
  assert.equal(record.session,'paper-1');
  assert.deepEqual(record.answers,[message.content,next.content]);
  assert.throws(()=>collect(5,start,digest,history));
});
