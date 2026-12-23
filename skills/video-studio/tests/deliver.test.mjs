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

import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, runVs } from './fixtures/helpers.mjs';
import { prepare } from '../scripts/lib/deliver.mjs';
import { sha256File } from '../scripts/lib/film.mjs';

test('送达拒绝空白身份、越界路径以及输入输出链接', t => {
  const {root, env, stateDir, cleanup} = createTempEnv();
  t.after(cleanup);
  const dir = join(root,'film');
  mkdirSync(dir);
  const path = join(dir,'sample.mp4');
  writeFileSync(path,'sample');
  symlinkSync(path,join(dir,'link'));
  const msg = {role:'user',private:true,platform:'phone',device:'mobile',sender:'me'};
  assert.throws(() => destination([{...msg,device:' '}],'me'),{exitCode:2});
  assert.throws(() => destination([{...msg,sender:' '}],' '),{exitCode:2});
  const send = video => prepare(dir,{user:'me',messages:[msg],final:{video,sha256:sha256File(path)}},env);
  for (const video of ['link',path,'../film/sample.mp4'])
    assert.throws(() => send(video),{ruleCode:'INVALID_ASSET'});
  symlinkSync(dir,join(stateDir,'.previews'));
  assert.throws(() => send('sample.mp4'),{ruleCode:'INVALID_ASSET'});
});

test('五个 CLI 的帮助覆盖分段与升档，业务错误以结构化结果退出', t => {
  const {env,cleanup} = createTempEnv();
  t.after(cleanup);
  for (const [name, pattern] of Object.entries({assets:/record/,deliver:/verify/,'pr-check':/--repo/,assemble:/--board.*--segment/,order:/upgrade.*--draft/})) {
    const r = runVs([name,'--help'],env);
    assert.equal(r.status,0,r.stderr);
    assert.match(r.stdout,pattern);
  }
  for (const args of [['deliver','prepare'],['assets','check'],['pr-check'],['assemble','--segment','1'],['order','reply','--film','.']]) {
    const r = runVs([...args,'--json'],env);
    assert.equal(r.status,2,r.stdout+r.stderr);
    assert.doesNotMatch(r.stdout,/INTERNAL_ERROR/);
  }
});

import { checkedDirectory } from '../scripts/lib/assets.mjs';
import { realpathSync } from 'node:fs';

test('macOS 系统别名本身可以作为送达 JSON 的所在目录', {skip: process.platform !== 'darwin'}, () => {
  for (const dir of ['/tmp','/var']) assert.equal(checkedDirectory(dir), realpathSync(dir));
});

import { generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { renderCindyUi } from '../scripts/lib/deliver.mjs';

function checkUi(card, {video = card.video, images = card.images ?? []} = {}) {
  const lines = card.cindy_ui.split('\n');
  assert.equal(lines.shift(), '```cindy-ui');
  assert.equal(lines.pop(), '```');
  const nodes = lines.map(line => JSON.parse(line));
  const parents = new Map();
  assert.equal(nodes[0].version, 1);
  assert.equal(nodes[0].kind, 'stack');
  assert.deepEqual(nodes[0].props, {gap:12});
  for (const [i, node] of nodes.entries()) {
    assert.equal(node.seq, i + 1);
    assert.equal(node.op, 'create');
    assert.match(node.id, /^[A-Za-z0-9_-]{1,80}$/);
    assert(!parents.has(node.id));
    if (i === 0) assert(!('parent' in node));
    else assert.equal(parents.get(node.parent)?.kind, ['button','image'].includes(node.kind) ? 'row' : 'stack');
    parents.set(node.id, node);
  }
  const props = kind => nodes.filter(n => n.kind === kind).map(n => n.props);
  assert.deepEqual(props('heading'), [{text:card.title}]);
  assert.deepEqual(props('video'), [{src:video, alt:card.title, caption:card.title}]);
  assert.deepEqual(props('image').map(i => i.src), images);
  for (const image of props('image')) assert.ok(image.alt.trim());
  assert.deepEqual(props('button'), card.buttons);
  assert.deepEqual(props('button').map(b => b.label), ['通过','要改']);
  assert.equal(props('row').length, images.length ? 2 : 1);
  for (const node of nodes.filter(n => ['button','image'].includes(n.kind)))
    assert.deepEqual(parents.get(node.parent).props, {columns:2, mobileColumns:node.kind === 'image' ? 1 : 2, gap:8});
}

for (const final of [false, true]) test('prepare 真实转码并渲染' + (final ? '成片卡' : '草稿卡'), t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const {root, env, cleanup} = createTempEnv();
  t.after(cleanup);
  const video = 'sample.mp4';
  generateSmoothClip(join(root, video), {frames:6});
  const sha256 = sha256File(join(root, video));
  const images = ['first.png','last.png'].map(file => {
    writeFileSync(join(root, file), file);
    return {file, sha256:sha256File(join(root, file))};
  });
  const preview = {type:'preview', segment:'2', card:'abc', video, sha256, images};
  writeFileSync(join(root,'orders.jsonl'), JSON.stringify(preview) + '\n');
  const messages = [{role:'user', private:true, sender:'me', device:'pc', platform:'mac'}];
  const send = media => prepare(root, {messages, user:'me', media, segment:'2', final:final ? {video, sha256} : undefined}, env);
  const mapped = {video:'cindy-media://sample', images:final ? [] : ['cindy-media://first','cindy-media://last']};
  for (const media of [undefined, mapped]) {
    const plan = send(media);
    const {card} = plan;
    assert.equal(plan.cindy_ui, card.cindy_ui);
    assert.equal(card.video, plan.video);
    assert.notEqual(plan.video, plan.original);
    assert.equal(plan.sha256, sha256File(plan.video));
    assert.equal(plan.original_sha256, sha256);
    assert.equal(card.sender, final ? 'BUILD' : 'video-lead');
    assert.equal(card.title, final ? '最终成片' : '第 2 段');
    assert.deepEqual(card.images, final ? undefined : images.map(i => join(root, i.file)));
    assert.deepEqual(card.buttons.map(b => b.send), final ?
      ['通过 成片 ' + sha256, '要改 成片 ' + sha256] : ['通过 第2段 abc','要改 第2段 abc']);
    checkUi(card, media);
  }
  assert.throws(() => send({video:' data:video/mp4;base64,AA=='}), {ruleCode:'INVALID_DELIVERY'});
});

test('媒体地址不得为空、内嵌数据或丢失参考图', () => {
  const card = confirmation({card:'abc', segment:'2'}, 'draft.mp4', ['first.png']);
  checkUi(card);
  for (const media of [null, [], {video:' '}, {video:123}, {images:[]}, {images:['']}, {images:['DATA:image/png;base64,AA==']}])
    assert.throws(() => renderCindyUi(card, media), {ruleCode:'INVALID_DELIVERY'});
});
