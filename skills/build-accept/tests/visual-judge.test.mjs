import test from 'node:test';
import assert from 'node:assert/strict';
import { papers, judge } from '../scripts/visual-judge.mjs';

const digest = (session_id, harness, model) => ({ session_id, ok: true, current_route: { harness, model } });
function sample() {
  const input = {
    revision: 'revision', id: 'SC1', images: ['https://example.org/a.png', 'https://example.org/b.png'],
    author: digest('writer', 'codex', 'gpt-test'),
    judges: [digest('one', 'cc', 'claude-opus-5-5'), digest('two', 'pi', 'meta/muse-ember-1.1')],
  };
  for (const person of input.judges) person.answer = {
    ticket: papers(input)[0].ticket, checks: input.images.map(image => ({ image, readable: true, match: true })),
  };
  return input;
}

test('两份同题，隔离答案与图片数组', () => {
  const input = sample();
  const [a, b] = papers(input);
  assert.deepEqual(a, b);
  assert.deepEqual(Object.keys(a).sort(), ['images', 'question', 'ticket']);
  a.images.pop();
  assert.equal(b.images.length, 2);
  assert.equal(judge(input).result, '待人工确认');
});

test('对三方的真实模型、执行端、会话两两排重', () => {
  for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
    for (const k of ['model', 'harness']) {
      const input = sample();
      const people = [input.author, ...input.judges];
      people[a].current_route[k] = people[b].current_route[k];
      assert.throws(() => papers(input), /撞车/);
    }
  }
  const input = sample();
  input.author.session_id = 'one';
  assert.throws(() => judge(input), /重复/);
});

test('单票否决，给出图和位置。未答、缺图、错题和读图失败均没验', () => {
  const input = sample();
  const answer = input.judges[1].answer;
  Object.assign(answer.checks[1], { match: false, location: '右上缺按钮' });
  assert.deepEqual(judge(input), { result: '不通过', differences: [{ image: input.images[1], location: '右上缺按钮' }], missing: [] });
  for (const invalid of [null, '正常', { ...answer, ticket: 'old' }, { ...answer, checks: [] }]) {
    input.judges[0].answer = invalid;
    input.judges[1].answer = sample().judges[1].answer;
    assert.equal(judge(input).result, '没验');
  }
  for (const edit of [{ readable: false }, { match: false }, { match: 'true' }, { image: 'other' }]) {
    const row = sample();
    Object.assign(row.judges[0].answer.checks[0], edit);
    assert.equal(judge(row).result, '没验');
  }
});

test('经验证的 Muse 与 Opus 回执顺序可交换，不接受未验证的型号', () => {
  const input = sample();
  input.judges.reverse();
  assert.equal(judge(input).result, '待人工确认');
  input.judges[0].current_route.model = 'meta/muse-ember';
  assert.throws(() => papers(input), /Muse/);
});

test('题面逐项核对且排除局部与占位图，清单隔离并绑定票据', () => {
  const input = sample();
  for (const points of [[], null, [' '], [2], 'x']) assert.throws(() => papers({ ...input, points }), /points/);
  input.points = ['角标', '分割线'];
  const [a, b] = papers(input);
  for (const word of ['逐项核对', '截断', '状态不对应', '未拍到', '只拍局部', '非真机', '占位图', 'readable: false', '严禁判 match: true', 'location'])
    assert.ok(a.question.includes(word));
  a.points.pop();
  assert.deepEqual(b.points, ['角标', '分割线']);
  assert.deepEqual(input.points, b.points);
  assert.equal(judge(input).result, '没验');
  input.points.reverse();
  assert.notEqual(papers(input)[0].ticket, b.ticket);
});
