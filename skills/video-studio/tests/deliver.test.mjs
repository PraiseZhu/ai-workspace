import test from 'node:test';
import assert from 'node:assert/strict';
import { destination, confirmation, verifyDelivery } from '../scripts/lib/deliver.mjs';

test('主控直送单段卡，按钮绑定卡号和分段', () => {
  const c = confirmation({card:'abc',segment:'2'},'draft.mp4',['first.png']);
  assert.equal(c.sender,'video-lead');
  assert.deepEqual(c.images,['first.png']);
  assert.equal(c.video,'draft.mp4');
  assert.deepEqual(c.buttons.map(b=>b.send),['通过 第2段 abc','要改 第2段 abc']);
});
test('最近本人私聊，电脑另核原片，不跨设备补发', () => {
  const phone = {role:'user',sender:'me',private:true,device:'mobile',platform:'phone'};
  const desktop = {...phone, device:'pc',platform:'windows'};
  const target = destination([phone,desktop,{role:'assistant'}],'me');
  assert.equal(target.device,'pc');
  assert.equal(destination([desktop,phone],'me').device,'mobile');
  assert.throws(() => destination([phone,{...desktop,sender:'other'}],'me'));
  const plan = {target,video:'preview',sha256:'a',original:'file',original_sha256:'b'};
  const receipt = {...target,ok:true,sha256:'a',original_sha256:'b'};
  assert(verifyDelivery(plan,receipt).ok);
  for (const key of ['user','device','sha256','original_sha256']) assert.throws(() => verifyDelivery(plan,{...receipt,[key]:'wrong'}));
  assert.match(verifyDelivery(plan,null).fallback,/私聊/);
});

test('送达拒绝非布尔成功、空身份和漏验原片', () => {
  const target = {user:'me',device:'pc',platform:'mac'};
  const plan = {target,sha256:'a',original:'movie',original_sha256:'b'};
  const receipt = {...target,ok:true,sha256:'a',original_sha256:'b'};
  assert.equal(verifyDelivery(plan,{...receipt,ok:'false'}).ok,false);
  for (const key of ['user','device']) assert.throws(() =>
    verifyDelivery({...plan,target:{...target,[key]:''}},{...receipt,[key]:''}));
  for (const key of ['sha256','original','original_sha256']) assert.throws(() =>
    verifyDelivery({...plan,[key]:''},{...receipt,[key]:''}));
});
