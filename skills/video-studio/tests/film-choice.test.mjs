import test from 'node:test';
import assert from 'node:assert/strict';
import { baseDigest, buildShot, handoff } from '../scripts/lib/director-shot.mjs';
import { blindView, compareChoice, firstRepair, recheck, reviewInput } from '../scripts/lib/studio-review.mjs';

const ends = [72, 132, 288, 348, 432];
const shots = ends.map((end, i) => ({
  id: '0' + (i + 1), cut: ends[i - 1] ?? 0, end, fps: 24, sourceFps: 24,
  speed: 1, source: i === 2 ? 12 : 0, anchor: '原动作', mix: '原声',
}));

test('无提示首看，保存同版原话后再核意图，返修不带导演取舍', () => {
  const base = { id: '03', mode: 'C', camera: '固定' };
  const pkg = buildShot({ base, draft: { shot: '03', revision: 1, base_digest: baseDigest(base),
    goal: '不代劳', risk: '接触', before: '伸手', trigger: '孩子捏起鞋带', response: '松手',
    after: '回膝', must: ['未触碰'], avoid: ['代系'], free: [], depends_on: [], reason: '结果未知' },
    direction: { style: '清晨', generation: '实拍', policy: '私有推荐', constraints: [] } });
  const original = { version: pkg.version, revision: 1, picture: '画面A', mix: '声音A' };
  const view = blindView(pkg, original, false);
  assert.deepEqual(view, { original: { version: pkg.version, picture: '画面A', mix: '声音A' },
    questions: ['发生了什么？', '你什么时候改变了预期？', '依据是什么？'] });
  assert.throws(() => blindView(pkg, original, true), /首看者/);
  assert.throws(() => compareChoice(view, { original, words: '' }), /复述/);
  assert.throws(() => compareChoice(view, { original: { ...original, mix: '旧' }, words: '系鞋' }), /同版/);
  assert.equal(compareChoice(view, { original, words: '有人系鞋' }), '未证实');
  assert.equal(compareChoice(view, { original, words: '大人帮忙系', contact: true }), '误读');
  const core = { original, words: '孩子还没系好，大人没碰就收回手', contact: false,
    withdrew: true, beforeSuccess: true };
  assert.equal(compareChoice(view, core), '核心成立');
  assert.equal(compareChoice(view, { ...core, openMeaning: true }), '允许歧义');
  const pilot = { choice: pkg, fps: 24, shots: [{ id: '03', lines: [] }] };
  const review = first => reviewInput(pilot, [{ id: '03', start: 0, end: 156 }], 'delivery',
    { digest: original.picture, mix: original.mix, first: { seenAnswer: false, ...first } });
  assert.equal(review(core).shots[0].master, original.picture);
  assert.throws(() => review({ ...core, contact: true }), /误读/);
  assert.throws(() => review({ ...core, original: { ...original, picture: '旧片' } }), /同版/);
  const first = { frame: 204, observed: '手消失' };
  assert.deepEqual(handoff(pkg, 'repair', { original, first: { ...first, version: pkg.version, reason: '猜测' } }),
    { original: view.original, first });
});

test('五镜 432 帧，先查剪点，F204 三因分流，缺映射不猜', () => {
  assert.equal(shots.reduce((n, s) => n + s.end - s.cut, 0), 432);
  const mapping = shots[2];
  const seen = { frame: 204, mapping, seamChecked: true, sourceCorrect: true };
  const replay = patch => firstRepair({ ...seen, ...patch });
  assert.equal(replay({ seamChecked: false }).action, 'check_cut');
  assert.equal(replay({ spliceFailed: true }).action, 'repair_seam');
  assert.equal(replay({ spliceFailed: false, soundWrong: true }).action, 'repair_mix');
  assert.deepEqual(replay({ sourceCorrect: false }), { action: 'repair_source', sourceFrame: 84, promote: false });
  assert.equal(replay({ mapping: { ...mapping, speed: 1.25 } }).sourceFrame, 102);
  assert.equal(replay({ mapping: { ...mapping, source: 24 } }).sourceFrame, 96);
  assert.equal(replay({ mapping: { ...mapping, cut: 144 } }).sourceFrame, 72);
  for (const patch of [{ mapping: null }, { mapping: { ...mapping, fps: undefined } }, { frame: 288 }])
    assert.equal(replay(patch).action, 'needs_mapping');
  for (const intentional of ['静默', '错位', '跳切']) assert.equal(replay({ intentional }).action, 'preserve');
  for (const patch of [{ speed: 1.25 }, { source: 24 }, { anchor: '收手' }, { mix: '脚步后移' }]) {
    const next = shots.map(s => s === mapping ? { ...s, ...patch } : s);
    assert.deepEqual(recheck(shots, next), [patch.mix ? 'mix:03' : 'picture:03', 'seam:02→03', 'seam:03→04', 'final']);
  }
  assert.deepEqual(recheck(shots, shots), ['final']);
});

import { firstListen, judgeLine } from '../scripts/lib/studio-review.mjs';

test('同词不同表演，独立听评区分单轨误导、遮蔽与多义', () => {
  const line = {id:'l',start:12,end:54,text:'我来吧',speaker:'父亲',intent:'体谅'};
  const original = {version:1,usage:'pilot',picture:'a',mix:'b',edit:'c'};
  const view = firstListen({...original,answer:line.intent},line);
  assert.doesNotMatch(JSON.stringify(view),/父亲|我来吧|体谅|不耐烦/);
  const first = {original,listener:'甲',start:12,end:54,frame:28,words:line.text,speaker:'父亲',
    attitude:'不耐烦',accent:'来字重读',listened:true,speed:1,seenAnswer:false};
  const compare = {basis:'催促孩子',matches:false,soloEvidence:'尾音急促',alternativeEvidence:'另版停了半拍',soloMatches:false};
  const judge = (patch,change) => judgeLine(view,line,{...first,...patch},{...compare,...change});
  assert.equal(judge().action,'repair_line');
  assert.equal(judge({},{soloMatches:true,soloEvidence:'停顿被配乐盖住'}).action,'repair_mix');
  assert.equal(judge({attitude:'既急又关心',accent:'来字前停顿'},{matches:true,ambiguity:true,basis:'关心成立'}).status,'pass');
  for (const patch of [{original:{...original,mix:'d'}},{seenAnswer:true},{listened:false},{accent:''},{frame:54},{speed:2}])
    assert.equal(judge(patch).status,'waiting');
  assert.equal(judgeLine(view,line,{words:line.text},compare).status,'waiting');
});

test('中段换源重查所有同物、两处剪点和声音，远端只复核不重下单', () => {
  const before = shots.map(s => ({...s,props:[{subject:s.id === '02' ? '门' : '灯'}],sha256:'a'}));
  const next = structuredClone(before);
  next[2].sha256 = 'b';
  const changes = recheck(before,next);
  for (const id of ['state:01:灯','state:05:灯','seam:02→03','seam:03→04','mix:03','final'])
    assert.ok(changes.includes(id),id);
  assert.ok(!changes.includes('picture:01') && !changes.includes('state:02:门'));
});
