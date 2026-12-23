import test from 'node:test';
import assert from 'node:assert/strict';
import { open, triggered, render } from '../scripts/roll.mjs';
import { mergeVideo } from '../scripts/merge.mjs';
import { mapProjectItemNode } from '../../build-accept/scripts/board-sync.mjs';

test('独立开拍，缺定稿不能访问 GitHub，只有新画风或新模型要求试片', () => {
  assert(triggered('开拍'));
  for (const text of ['什么时候开拍','开拍前','开拍？']) assert(!triggered(text));
  for (const [newStyle,newModel] of [[true,false],[false,true],[false,false]]) {
    assert.throws(() => open({text:'开拍',newStyle,newModel},assert.fail), e => {
      for (const key of ['故事脚本','台词','分镜','角色图','道具和场景图','规格','分段表']) assert(e.message.includes(key));
      return e.message.includes('动态试片') === (newStyle || newModel);
    });
  }
});
test('按模板渲染总单和分段，看板只认首行视频声明', () => {
  const segment = {ids:['A'],start_sec:0,end_sec:10};
  const {root,children} = render({repo:'sample/demo',code:'sample',revision:'v1',segments:[segment]},1,[2]);
  const kind = body => mapProjectItemNode({content:{body,url:'example'}}).exec_kind;
  assert.equal(kind(root),'视频');
  assert.equal(kind(children[0]),'视频');
  assert.equal(kind('> 总 issue · 示例\n'+root),undefined);
  assert(!root.includes('{{'));
});
test('合并门禁逐项拒绝缺失、串段、同模型或同执行器', () => {
  const head = 'a'.repeat(40);
  const input = {head,segment:'1',card:'a',maker:{model:'m',harness:'h'},
    local:{head,context:'video/local',state:'success'},
    qc:{head,segment:'1',result:'pass',model:'q',harness:'k'},
    reply:{type:'reply',segment:'1',card:'a',message_id:'sample',decision:'通过'}};
  assert(mergeVideo(input));
  for (const key of ['local','qc','reply']) assert.throws(() => mergeVideo({...input,[key]:null}));
  for (const override of [{segment:'2'},{model:'m'},{harness:'h'}])
    assert.throws(() => mergeVideo({...input,qc:{...input.qc,...override}}));
});
