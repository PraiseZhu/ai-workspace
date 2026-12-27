import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, FIXTURES_DIR, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { appendOrderRecord, readOrders } from '../scripts/lib/audit.mjs';
import { assertRepairStrategy, draftAction, failOrder, legacyMapAction } from '../scripts/lib/orders.mjs';

test('升档按新时间落盘，不继承返修内容，失败后仅允许新单号重试', t => {
  const {root, env, cleanup} = createTempEnv();
  t.after(cleanup);
  const signing = createTestSigningEnv(root, env);
  const dir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, {recursive:true});
  writeFileSync(join(dir,'orders.jsonl'), '');
  grantSignedBudget(dir, signing, {gate:'g1',images:40,videos:10,videoSec:50,videoModel:'minimax-h3'});
  const defect = {shot:'S06', defect:'hands', method:'replace'};
  for (const row of [
    {type:'order',phase:'draft',step:'video',service:'mivo',video_model:'minimax-h3',segment:'1',
      order_id:'d',duration_sec:5,created_at:new Date(0).toISOString(),...defect,extra:true},
    {type:'collect',order_id:'d'}, {type:'preview',drafts:['d'],card:'sample',segment:'1'},
  ]) appendOrderRecord(dir,row);
  const reply = message_id => draftAction(dir,'reply',{reply:{role:'user',segment:'1',message_id,card:'sample',decision:'通过'}});
  assert.throws(() => reply('   '), {exitCode:2});
  reply('ok');
  const upgrade = order => draftAction(dir,'upgrade',{draft:'d',order},1000,{env:signing.envVerify,pubPath:signing.pubPath});
  const {order} = upgrade('first');
  assert.equal(order.codename, 'synth-film');
  assert.equal(order.created_at,new Date(1000).toISOString());
  assert.deepEqual(order,readOrders(dir).at(-1));
  for (const field of ['defect','method','extra']) assert.ok(!(field in order));
  assertRepairStrategy(readOrders(dir),{...defect,videoModel:'minimax-h3'});
  assert.throws(() => upgrade('second'), /重复/);
  failOrder(dir,{orderId:'first',reason:'timeout'});
  assert.throws(() => upgrade('first'), /重复/);
  assert.equal(upgrade('second').order.order_id, 'second');
  assert.throws(() => upgrade('third'), /重复/);
  failOrder(dir,{orderId:'second',reason:'timeout'});
  appendOrderRecord(dir,{type:'collect',order_id:'first'});
  assert.throws(() => upgrade('third'), /重复/);
});

import { execFileSync } from 'node:child_process';
import { run as board } from '../../film-board/scripts/lib/flow.mjs';
import { previewSegment } from '../scripts/lib/assemble.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { generateSmoothClip, skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';

const sent = '2026-12-23T11:00:55.089Z';
function replies(t, secondTime = sent) {
  const {root, cleanup} = createTempEnv();
  t.after(cleanup);
  for (const segment of ['1','2']) {
    appendOrderRecord(root, {type:'order', phase:'draft', order_id:segment, shot:'S' + segment, segment});
    appendOrderRecord(root, {type:'collect', order_id:segment});
    appendOrderRecord(root, {type:'preview', segment, card:'c' + segment, drafts:[segment],
      created_at:segment === '1' ? sent : secondTime});
  }
  const reply = (segment, extra) => draftAction(root, 'reply', {reply:{
    role:'user', message_id:'both', decision:'通过', segment, card:'c' + segment, ...extra,
  }});
  return {root, reply};
}

test('一条消息可通过两段，等于生成时间且时区等价，保留发送原文', t => {
  const {root, reply} = replies(t);
  reply('1', {sent_at:sent});
  reply('2', {sent_at:'2026-12-23T19:00:55.089+08:00'});
  assert.deepEqual(readOrders(root).filter(r => r.type === 'reply').map(r => [r.segment, r.message_id, r.sent_at]),
    [['1','both',sent], ['2','both','2026-12-23T19:00:55.089+08:00']]);
});

test('同卡换消息、同段换卡复用消息均拒收，已通过的段换卡换消息可重新确认', t => {
  const {root, reply} = replies(t);
  reply('1', {decision:'要改', redo:['S1'], sent_at:sent});
  assert.throws(() => reply('1', {message_id:'other'}), /重复/);
  const replace = card => appendOrderRecord(root, {type:'preview', segment:'1', card, drafts:['1'], created_at:sent});
  replace('new');
  assert.throws(() => reply('1', {card:'new', sent_at:sent}), /重复/);
  reply('1', {card:'new', message_id:'other'});
  replace('next');
  assert.equal(reply('1', {card:'next', message_id:'third'}).decision, '通过');
  replace('redo');
  assert.equal(reply('1', {card:'redo', message_id:'fourth', decision:'要改', redo:['S1']}).decision, '要改');
});

test('返工闭环：同段新草稿须新卡通过后才能再次升档', t => {
  const {root, env, cleanup} = createTempEnv();
  t.after(cleanup);
  const signing = createTestSigningEnv(root, env);
  const dir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, {recursive:true});
  writeFileSync(join(dir,'orders.jsonl'), '');
  grantSignedBudget(dir, signing, {gate:'g1',images:40,videos:10,videoSec:50,videoModel:'minimax-h3'});
  for (const version of [1, 2]) {
    const draft = 'draft-' + version;
    const card = 'card-' + version;
    appendOrderRecord(dir, {type:'order', phase:'draft', step:'video', service:'mivo', video_model:'minimax-h3',
      shot:'S06', segment:'1', version, order_id:draft, duration_sec:5, created_at:new Date(0).toISOString()});
    appendOrderRecord(dir, {type:'collect', order_id:draft});
    appendOrderRecord(dir, {type:'preview', segment:'1', drafts:[draft], card, created_at:new Date(500).toISOString()});
    const upgrade = () => draftAction(dir, 'upgrade', {draft, order:'up-' + version}, 2000,
      {env:signing.envVerify, pubPath:signing.pubPath});
    assert.throws(upgrade, /尚无用户通过/);
    draftAction(dir, 'reply', {reply:{role:'user', segment:'1', card, message_id:'msg-' + version, decision:'通过'}}, 1000);
    const {order} = upgrade();
    assert.equal(order.draft_id, draft);
    assert.equal(order.card, card);
  }
  assert.deepEqual(readOrders(dir).filter(r => r.phase === 'upgrade').map(r => r.order_id), ['up-1','up-2']);
});

for (const [reason, created_at] of [
  ['晚于消息', '2026-12-23T12:00:00Z'], ['缺制卡时间', undefined], ['时间非法', 'invalid'],
]) test('复用时回溯首段卡片，' + reason + '拒收且账本不变', t => {
  const {root, reply} = replies(t, '2026-12-23T10:00:00Z');
  appendOrderRecord(root, {type:'preview', segment:'1', card:'first', drafts:['1'], created_at});
  reply('1', {card:'first'});
  const before = readOrders(root);
  assert.throws(() => reply('2', {sent_at:'2026-12-23T11:00:00Z'}), {ruleCode:'INVALID_ORDER'});
  assert.deepEqual(readOrders(root), before);
});

test('复用时找不到历史回复绑定的卡，拒收且账本不变', t => {
  const {root, reply} = replies(t);
  appendOrderRecord(root, {type:'reply', segment:'1', card:'missing', message_id:'both', decision:'通过'});
  const before = readOrders(root);
  assert.throws(() => reply('2', {sent_at:sent}), {ruleCode:'INVALID_ORDER'});
  assert.deepEqual(readOrders(root), before);
});

test('首段和复用消息均拒绝非法时间，复用还拒绝缺失或篡改的时间', t => {
  const {root, reply} = replies(t);
  const invalid = [null, 123, '', ' ', sent + ' ', sent.slice(0,-1), '2026-02-29T12:00:00Z',
    '2026-13-01T12:00:00Z', '2026-02-01T24:00:00Z', '2026-02-01T12:00:00+24:00'];
  for (const sent_at of invalid) assert.throws(() => reply('1', {sent_at}), /ISO/);
  assert.throws(() => reply('1', {sent_at:'2026-12-23T11:00:55.088Z'}), /早于/);
  reply('1', {sent_at:sent});
  const before = readOrders(root);
  for (const sent_at of invalid) assert.throws(() => reply('2', {sent_at}), /ISO/);
  assert.throws(() => reply('2'), /ISO/);
  assert.throws(() => reply('2', {sent_at:'2026-12-23T11:00:55.090Z'}), /不一致/);
  assert.deepEqual(readOrders(root), before);
});

test('旧消息不能批新卡，复用时拒绝缺失或非法的制卡时间', t => {
  for (const created of ['2026-12-23T11:00:55.090Z', '2026-02-30T00:00:00Z', null]) {
    const {root, reply} = replies(t, created);
    if (created === null) appendOrderRecord(root, {type:'preview', segment:'2', card:'c2', drafts:['2']});
    reply('1', {sent_at:sent});
    assert.throws(() => reply('2', {sent_at:sent}), created?.includes('.090') ? /早于/ : /ISO/);
    assert.equal(readOrders(root).at(-1).segment, '1');
  }
});

test('首段未记录时间时，复用仍需补上消息发送时间', t => {
  const {reply} = replies(t);
  assert(!('sent_at' in reply('1')));
  assert.throws(() => reply('2'), /ISO/);
  assert.equal(reply('2', {sent_at:sent}).sent_at, sent);
});

test('previewSegment 实拼草稿并将制卡时间写入账本', async t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const {root, cleanup} = createTempEnv();
  t.after(cleanup);
  const dir = join(root, 'v1');
  board('start', dir, ['甲','乙','丙']);
  board('pick', dir, {choice:1, record:'模拟选择'});
  const audio = join(dir,'tone.wav');
  const ff = (...args) => execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i', ...args]);
  ff('sine=duration=1', audio);
  const images = ['red','blue'].map(color => {
    const file = join(dir, color + '.png');
    ff('color=c=' + color + ':s=64x64', '-frames:v','1', file);
    return {file, final:true};
  });
  board('preview', dir, {shots:[{id:'S1', scene:'A', action:'变色', seconds:10, lines:[], images, audio}]});
  board('approve', dir, {approved:true, record:'模拟确认', version:1});
  const path = 'draft.mp4';
  generateSmoothClip(join(root,path), {frames:6});
  appendOrderRecord(root, {type:'order', phase:'draft', order_id:'d', shot:'S1', segment:'1'});
  appendOrderRecord(root, {type:'collect', order_id:'d', files:[{path, sha256:sha256File(join(root,path))}]});
  const start = Date.now();
  const preview = await previewSegment(root, dir, '1');
  assert.deepEqual(readOrders(root).at(-1), preview);
  const time = Date.parse(preview.created_at);
  assert(time >= start && time <= Date.now());
  assert.equal(preview.created_at, new Date(time).toISOString());
});

test('回切只带回原单晚到回执，重复回放不追加，风格分叉和外部编号冲突均不写', async t => {
  const { replayFilmReceipts, collectOrder } = await import('../scripts/lib/orders.mjs');
  const {root,cleanup} = createTempEnv();
  t.after(cleanup);
  const old = join(root,'old'), next = join(root,'next');
  cpSync(join(FIXTURES_DIR,'film-sample'), old, {recursive:true});
  const orders = ['one','two'].map(order_id => ({type:'order', order_id, step:'gen', shot:order_id, version:1}));
  writeFileSync(join(old,'orders.jsonl'), orders.map(r => JSON.stringify(r)).join('\n') + '\n');
  cpSync(old,next,{recursive:true});
  const late = {type:'collect', order_id:'one', platform_order_id:'external', shot:'one'};
  appendOrderRecord(next,late);
  assert.equal(replayFilmReceipts(next,old).appended,1);
  assert.equal(replayFilmReceipts(next,old).appended,0);
  assert.deepEqual(readOrders(old), [...orders,late]);
  assert.throws(() => collectOrder(old,{orderId:'two',platformId:'external'}), {ruleCode:'FILM_MAPPING_CONFLICT'});
  assert.throws(() => collectOrder(old,{orderId:'one',platformId:'wrong'}), {ruleCode:'FILM_MAPPING_CONFLICT'});
  appendOrderRecord(next,{...late,order_id:'two',shot:'two',platform_order_id:'second'});
  writeFileSync(join(next,'bible.json'),'{"version":99}');
  assert.throws(() => replayFilmReceipts(next,old), {ruleCode:'FILM_MAPPING_CONFLICT'});
  assert.deepEqual(readOrders(old), [...orders,late]);
});


test('错片账本拒绝本地升档、回复、提醒、旧片登记与失败写入', t => {
  const {root,cleanup} = createTempEnv();
  t.after(cleanup);
  writeFileSync(join(root,'film.json'), JSON.stringify({codename:'current'}));
  const draft = {type:'order', order_id:'d', phase:'draft', codename:'other'};
  appendOrderRecord(root,draft);
  for (const run of [
    () => failOrder(root,{orderId:'d',reason:'timeout'}),
    () => legacyMapAction(root),
    ...['upgrade','reply','remind','legacy-preview'].map(action =>
      () => draftAction(root,action,{draft:'d',order:'up'})),
  ]) {
    assert.throws(run,{ruleCode:'FILM_MAPPING_CONFLICT'});
    assert.deepEqual(readOrders(root),[draft]);
  }
});

function videoOrders(t, shot = 'S06') {
  const {root, env, cleanup} = createTempEnv();
  t.after(cleanup);
  const signing = createTestSigningEnv(root, env);
  const dir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, {recursive:true});
  writeFileSync(join(dir, 'orders.jsonl'), '');
  grantSignedBudget(dir, signing, {gate:'g1', images:40, videos:10, videoSec:50, videoModel:'minimax-h3'});
  const run = (...args) => {
    const res = signing.runVs([...args, '--film', dir, '--json']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  };
  const last = writeSyntheticPng(join(dir, 'end.png'), 320, 180, 'end');
  const first = writeSyntheticPng(join(dir, 'start.png'), 320, 180, 'start');
  const input = sha256File(first);
  appendOrderRecord(dir, {type:'collect', source:'collect', step:'polish_sunburst', sha256:sha256File(last)});
  appendOrderRecord(dir, {type:'collect', source:'collect', step:'upscale_4k', input_sha:sha256File(last), sha256:input});
  const qc = join(dir, 'qc', shot, 'v1');
  mkdirSync(qc, {recursive:true});
  writeFileSync(join(qc, 'report.json'), JSON.stringify({
    schema:1, shot, attempt:1, kind:'keyframe', result:'pass', inputs:[{sha256:input}],
    contract_sha256:run('contract', '--shot', shot).contract_sha256,
  }));
  function add(version, ...flags) {
    const result = run('order', 'add', '--shot', shot, '--step', 'video', '--input', first,
      '--version', String(version), '--order', 'v'+version, '--maker-model', 'gpt-test',
      '--video-model', 'minimax-h3', '--capability', 'mivo.video.minimax-h3', ...flags);
    assert.deepEqual(readOrders(dir).at(-1), result.order);
    assert.equal(result.order.dedupe_key, [shot, version, 'video', input].join('|'));
    return result;
  }
  return {add, run, dir, last};
}

test('尾图按文件内容记指纹，有无来路均能下单', t => {
  const {add, dir, last} = videoOrders(t);
  const other = writeSyntheticPng(join(dir, 'other.png'), 320, 180, 'other');
  for (const [version, path, known] of [[1, last, true], [2, other, false]]) {
    const {order, warnings} = add(version, '--last', path);
    assert.equal(order.last_sha, sha256File(path));
    assert.equal(order.last_lineage, known);
    assert.equal(warnings, undefined);
  }
});

test('尾图跳过原因保留原文，缺原因只提示', t => {
  const {add} = videoOrders(t);
  const reason = ' 模型不支持尾帧 ';
  const {order} = add(1, '--last-skip-reason', reason);
  assert.equal(order.last, null);
  assert.equal(order.last_skipped_reason, reason);
  const missing = add(2);
  assert.equal(missing.order.last_reason_missing, true);
  assert.deepEqual(missing.warnings, ['LAST_FRAME_REASON_MISSING']);
  const unreadable = add(3, '--last', 'missing-frame.png', '--last-skip-reason', '   ');
  assert.equal(unreadable.order.last_reason_missing, true);
  assert.equal(unreadable.order.last_sha, undefined);
});

test('尾图原因补在收取行，重复收取不改账', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const {add, run, dir} = videoOrders(t);
  const {order} = add(1);
  const file = join(dir, 'clip.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=320x180:d=1', file]);
  const collect = reason => run('order', 'collect', '--order', 'v1', '--file', file, '--last-skip-reason', reason);
  const reason = '模型不支持尾帧';
  assert.equal(collect(reason).record.last_skipped_reason, reason);
  assert.equal(collect('另一个原因').already_collected, true);
  const rows = readOrders(dir).filter(row => row.order_id === 'v1');
  assert.deepEqual(rows.map(row => row.type), ['order', 'collect']);
  assert.deepEqual(rows[0], order);
  assert.equal(rows[1].last_skipped_reason, reason);
});

test('尾图参数对仅首帧镜头无影响', t => {
  const {add, last} = videoOrders(t, 'S07');
  for (const result of [add(1), add(2, '--last', last, '--last-skip-reason', '忽略')]) {
    assert.deepEqual(Object.keys(result.order).filter(k => k.startsWith('last')), []);
    assert.equal(result.warnings, undefined);
  }
});
