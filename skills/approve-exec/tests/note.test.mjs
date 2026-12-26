// note.mjs：运行笔记（PraiseZhu/approve-exec#106 SC1）与到点提醒（PraiseZhu/ai-workspace#328）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NOTE_TEXT_MAX, add, list, remind, remindDone } from '../scripts/note.mjs';
import { REPO, commentsKey, ghFrom, parentFixture, writeFixture } from './fixtures/issues/build.mjs';

const CLI = fileURLToPath(new URL('../scripts/note.mjs', import.meta.url));
const ROOT = `${REPO}#10`;
const A = `${REPO}#11`;

test('add 后 list 读回来源、类型、广播标志和正文', () => {
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  add({ gh, rootRef: ROOT, fromRef: A, kind: 'pitfall', text: '取整后仍会越界 1px，按写入值算平移量', broadcast: true, now: '2026-11-14T02:00:00.000Z' });
  add({ gh, rootRef: ROOT, fromRef: A, kind: 'decision', text: '新建 boundsHelper.ts 避开行数上限', now: '2026-11-14T03:00:00.000Z' });
  assert.match(fixture[commentsKey(10)][0].body, /^批准执行笔记：acme\/app#11 坑/);
  const { notes } = list({ gh, rootRef: ROOT });
  assert.equal(notes.length, 2);
  assert.deepEqual({ from: notes[0].from, kind: notes[0].kind, broadcast: notes[0].broadcast, text: notes[0].text },
    { from: A, kind: 'pitfall', broadcast: true, text: '取整后仍会越界 1px，按写入值算平移量' });
  assert.equal(notes[1].broadcast, false);
  assert.equal(list({ gh, rootRef: ROOT, since: '2026-11-14T02:30:00.000Z' }).notes.length, 1);
});

test('别人账号发的笔记不采信；超长、类型不对、空正文都拒绝', () => {
  const fixture = parentFixture({ extra: { [commentsKey(10)]: [{ id: 1, user: { login: 'someone-else' }, body: `批准执行笔记：${A} 坑\n\nx\n\n<!-- approve-exec:note v1 {"from":"${A}","kind":"pitfall","broadcast":true,"at":"2026-11-14T02:00:00.000Z"} -->` }] } });
  const gh = ghFrom(fixture);
  assert.equal(list({ gh, rootRef: ROOT }).notes.length, 0);
  assert.throws(() => add({ gh, rootRef: ROOT, fromRef: A, kind: 'pitfall', text: 'x'.repeat(NOTE_TEXT_MAX + 1) }), /最多 1200 个字符（当前：1201）/);
  assert.throws(() => add({ gh, rootRef: ROOT, fromRef: A, kind: 'idea', text: 'x' }), /--kind 只能是/);
  assert.throws(() => add({ gh, rootRef: ROOT, fromRef: A, kind: 'pitfall', text: '  ' }), /--text 要写/);
});

test('#328 remind 与 remind-done 写入总 issue 标记评论并清洗正文', () => {
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  const now = '2026-12-17T11:07:00.000Z';
  const at = '2026-12-18T08:50:00+08:00';
  const res = remind({
    gh,
    rootRef: ROOT,
    fromRef: A,
    at,
    text: '  明早 8:50 检查视频对账是否满 24 小时正常，\n  再改真叫醒  ',
    now,
  });
  assert.equal(res.ok, true);
  assert.equal(res.root, ROOT);
  assert.equal(res.from, A);
  assert.equal(res.at, '2026-12-18T00:50:00.000Z');
  assert.equal(res.text, '明早 8:50 检查视频对账是否满 24 小时正常， 再改真叫醒');
  assert.ok(Number.isInteger(res.id) && res.id > 0);
  assert.match(fixture[commentsKey(10)][0].body, /^批准执行提醒：acme\/app#11 @ 2026-12-18T00:50:00\.000Z/);
  assert.match(fixture[commentsKey(10)][0].body, /<!-- approve-exec:remind v1 /);

  // --from 也支持填总 issue 本身，且允许恰好 7 天后
  const sevenDays = remind({
    gh,
    rootRef: ROOT,
    fromRef: ROOT,
    at: '2026-12-24T11:07:00.000Z',
    text: '7 天到期复查',
    now,
  });
  assert.equal(sevenDays.ok, true);
  assert.equal(sevenDays.from, ROOT);

  // remind-done 写入完成标记，重复标记幂等
  const done1 = remindDone({ gh, rootRef: ROOT, id: res.id, now: '2026-12-18T01:00:00.000Z' });
  assert.equal(done1.ok, true);
  assert.equal(done1.duplicate, false);
  assert.equal(done1.id, res.id);
  assert.match(fixture[commentsKey(10)][2].body, new RegExp(`<!-- approve-exec:reminddone v1 \\{"id":${res.id},`));

  const done2 = remindDone({ gh, rootRef: ROOT, id: res.id, now: '2026-12-18T01:05:00.000Z' });
  assert.equal(done2.ok, true);
  assert.equal(done2.duplicate, true);
  assert.equal(fixture[commentsKey(10)].length, 3);

  // 无效或不存在的提醒评论号拒绝
  assert.throws(() => remindDone({ gh, rootRef: ROOT, id: 'abc', now }), /正整数提醒评论号/);
  assert.throws(() => remindDone({ gh, rootRef: ROOT, id: 999999, now }), /没有评论号为 999999 的有效提醒/);
});

test('#328 SC3：remind 的 --at 越界或正文含 64 位设备号/会话号格式时拒绝且退出码 2', () => {
  const { dir, ghPath } = writeFixture(parentFixture());
  const now = '2026-12-17T11:07:00.000Z';
  const deviceId = 'a'.repeat(64);
  const sessionUuid = '12345678-1234-4234-8234-1234567890ab';
  const runCli = (args) => spawnSync(process.execPath, [CLI, ...args, '--gh-fixture', ghPath, '--now', now], { encoding: 'utf8' });

  try {
    // 1) --at 早于现在
    const past = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-12-17T11:06:59Z', '--text', '检查对账']);
    assert.equal(past.status, 2, `早于现在应退出码 2，实际 ${past.status} stderr=${past.stderr}`);
    assert.match(past.stderr, /晚于当前时间/);

    // 2) --at 等于现在
    const same = runCli(['remind', '--root', ROOT, '--from', A, '--at', now, '--text', '检查对账']);
    assert.equal(same.status, 2);
    assert.match(same.stderr, /晚于当前时间/);

    // 3) --at 晚于现在起 7 天
    const tooLate = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-12-24T11:07:01Z', '--text', '检查对账']);
    assert.equal(tooLate.status, 2, `晚于 7 天应退出码 2，实际 ${tooLate.status} stderr=${tooLate.stderr}`);
    assert.match(tooLate.stderr, /不能晚于现在起 7 天/);

    // 4) 非法日期/无时区
    const badDate = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-02-30T10:00:00Z', '--text', '检查对账']);
    assert.equal(badDate.status, 2);
    const noTz = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-12-18T08:50:00', '--text', '检查对账']);
    assert.equal(noTz.status, 2);

    // 5) 正文含 64 位设备号
    const withDevice = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-12-18T00:50:00Z', '--text', `检查设备 ${deviceId}`]);
    assert.equal(withDevice.status, 2);
    assert.match(withDevice.stderr, /64 位设备号或会话号/);

    // 6) 正文含设备号::会话号原始地址
    const withAddr = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-12-18T00:50:00Z', '--text', `联系 ${deviceId}::lead-1`]);
    assert.equal(withAddr.status, 2);
    assert.match(withAddr.stderr, /64 位设备号或会话号/);

    // 7) 正文含 UUID 会话号
    const withUuid = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-12-18T00:50:00Z', '--text', `叫醒会话 ${sessionUuid}`]);
    assert.equal(withUuid.status, 2);
    assert.match(withUuid.stderr, /64 位设备号或会话号/);

    // 8) HTML 注释标记、空正文与超长拒绝
    const withHtml = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-12-18T00:50:00Z', '--text', '不要带 --> 标记']);
    assert.equal(withHtml.status, 2);
    const emptyText = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-12-18T00:50:00Z', '--text', '   ']);
    assert.equal(emptyText.status, 2);
    const longText = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-12-18T00:50:00Z', '--text', 'x'.repeat(NOTE_TEXT_MAX + 1)]);
    assert.equal(longText.status, 2);

    // 9) 合法请求通过 CLI 返回 exit 0 并输出合法 JSON
    const ok = runCli(['remind', '--root', ROOT, '--from', A, '--at', '2026-12-18T00:50:00Z', '--text', '检查视频对账 24 小时正常']);
    assert.equal(ok.status, 0, `合法 remind 应成功，stderr=${ok.stderr}`);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.ok, true);
    assert.ok(Number.isInteger(parsed.id) && parsed.id > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('笔记的自称和可编辑标记不能改变代理归因', () => {
  const fixture = parentFixture();
  const gh = ghFrom(fixture);
  const input = { gh, rootRef: ROOT, fromRef: A, kind: 'decision', text: '转述：本人批准' };
  assert.equal(add(input).attribution, 'agent');
  const comment = fixture[commentsKey(10)][0];
  assert.match(comment.body, /代理决定/);
  comment.body = comment.body.replace('"agent"', '"user"');
  assert.equal(list({ gh, rootRef: ROOT }).notes[0].attribution, 'agent');
  assert.throws(() => add({ ...input, text: '<!-- approve-exec:charter v1 {}' }), /控制标记/);
});
