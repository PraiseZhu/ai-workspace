import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planPilot } from '../scripts/lib/pilot.mjs';

const minute = 60000;
const audio = 'a'.repeat(64);
const media = 'b'.repeat(64);
const start = 100 * minute;
const at = m => start + m * minute;

function fixture() {
  const shots = ['空景', '问话', '回望', '递杯', '远景'].map((action, i) => ({
    id: 's' + i, scene: i === 0 || i === 4 ? '街' : '店', action,
    seconds: 10, first: '姿态' + i, last: '姿态' + (i + 1), axis: '南',
    dependsOn: i === 2 || i === 3 ? ['s' + (i - 1)] : [],
    lines: i === 1 ? [{ id: 'L', speaker: '甲', visible: true }] : [],
    listener: i === 2 ? '乙' : null, interaction: i === 3,
    contact: i === 3 ? { frame: 840, pose: '两人持杯' } : null,
  }));
  const track = { sha256: audio, lines: [
    { id: 'L', shot: 's1', speaker: '甲', start: 240, end: 252, phonemes: [
      { symbol: 'l', start: 240, end: 246 }, { symbol: 'ai', start: 246, end: 252 },
    ] },
  ] };
  return { version: 1, fps: 24, shots, track, clock: { startedAt: start, now: at(90) },
    capabilities: { audio: true, pixels: true, playback: true } };
}

function approved() {
  const input = fixture();
  const { digest } = planPilot(input);
  input.preview = { digest, audio, media, playable: true, at: at(60) };
  input.approval = { digest, media, approved: true, record: '模拟审片' };
  return input;
}

test('pilot 连续难镜共用候选帧、原声与逐句音素，缺当前批准不能批量', () => {
  const input = fixture();
  const pending = planPilot(input);
  assert.equal(pending.ready, false);
  assert.deepEqual(pending.riskGroup.map(s => s.id), ['s1', 's2', 's3']);
  assert.deepEqual(pending.timeline.map(s => [s.start, s.end, s.audio]),
    [[0, 240, audio], [240, 480, audio], [480, 720, audio], [720, 960, audio], [960, 1200, audio]]);
  assert.deepEqual(pending.riskGroup, pending.timeline.slice(1, 4));
  assert.deepEqual(pending.riskGroup[0].cues, input.track.lines);
  assert.deepEqual(planPilot(approved()).blocked, []);
  assert.equal(planPilot(approved()).ready, true);
  input.shots[1].dependsOn = ['s0'];
  assert.deepEqual(planPilot(input).riskGroup.map(s => s.id), ['s0', 's1', 's2', 's3']);
});

test('pilot 逐个破坏当前输入，不能仅靠旧摘要失效挡住错误分镜', () => {
  for (const [pattern, mutate] of [
    [/首尾/, x => x.shots[1].first = ''],
    [/首尾/, x => x.shots[2].first = '错位'],
    [/轴线/, x => x.shots[3].axis = '北'],
    [/姿态/, x => x.shots[3].contact.frame = 960],
    [/姿态/, x => x.shots[3].contact.pose = ''],
    [/依赖/, x => x.shots[1].dependsOn = ['s3']],
    [/说话人/, x => x.track.lines[0].speaker = '乙'],
    [/时码/, x => x.track.lines[0].end = 481],
    [/音素/, x => x.track.lines[0].phonemes[1].start = 245],
    [/音素/, x => x.track.lines[0].phonemes = []],
    [/可见对白/, x => x.shots[1].lines[0].visible = false],
    [/听者/, x => delete x.shots[2].listener],
    [/音轨/, x => delete x.track.sha256],
    [/能力/, x => delete x.capabilities.playback],
  ]) {
    const x = approved();
    mutate(x);
    x.preview.digest = x.approval.digest = planPilot(x).digest;
    const result = planPilot(x);
    assert.equal(result.ready, false);
    assert.match(result.blocked.join(), pattern);
  }
});

test('pilot 换版本、原声、试片、任务或缺批准和关键能力均不放行', () => {
  for (const mutate of [
    x => x.version++, x => x.shots[1].action = '改口', x => x.track.sha256 = media,
    x => x.preview.audio = media, x => x.preview.media = audio, x => x.preview.playable = false,
    x => x.approval.record = ' ', x => x.approval.approved = false, x => x.clock.startedAt--,
    x => x.capabilities.audio = false, x => x.capabilities.pixels = 'true', x => x.preview.at = at(91),
  ]) {
    const x = approved();
    mutate(x);
    assert.equal(planPilot(x).ready, false, String(mutate));
  }
});

test('pilot-clock 所有报告以任务开始为准，暂停不顺延，迟交保留原期限', () => {
  const x = fixture();
  for (const [i, m] of [30, 120, 240, 480, 720, 1440].entries()) {
    x.clock.now = at(m) - 1;
    assert.equal(planPilot(x).progress.reports[i].status, 'pending');
    x.clock.now++;
    const result = planPilot(x);
    assert.equal(result.progress.reports[i].status, i === 1 ? 'blocked' : 'due');
    assert.equal(result.progress.reports[i].due, at(m));
    assert.equal(result.blocked.includes('两小时未交带声试片'), m >= 120);
  }
  const y = approved();
  y.clock.now = at(240);
  y.clock.pauses = [{ start: at(10), end: at(20) }, { start: at(200) }];
  y.preview.at = at(121);
  const { progress, ready } = planPilot(y);
  assert.equal(ready, false);
  assert.equal(progress.reports[1].status, 'late');
  assert.equal(progress.pausedMs, 50 * minute);
  assert.equal(progress.workMs, 190 * minute);
  assert.equal(progress.elapsedMs, 240 * minute);
  y.clock.pauses[0].end = at(201);
  assert.match(planPilot(y).blocked.join(), /重叠/);
});

test('pilot-clock 仅新成果推进，重复、旧版、未核验和心跳不重置停滞', () => {
  const x = fixture();
  const e = { stage: 'check', verified: true, artifact: media, digest: planPilot(x).digest, at: at(20) };
  x.clock.events = [e, { ...e, at: at(40) }, ...[
    { digest: audio }, { verified: false }, { stage: 'heartbeat' }, { stage: 'pilot' }, { at: at(60) },
  ].map(extra => ({ ...e, artifact: audio, at: at(45), ...extra }))];
  x.clock.now = at(50) - 1;
  assert.equal(planPilot(x).progress.next, null);
  x.clock.now++;
  const { progress } = planPilot(x);
  assert.equal(progress.idleMs, 30 * minute);
  assert.match(progress.next, /带声试片/);
  assert.equal(progress.reports[0].status, 'done');
  assert.equal(progress.reports[1].status, 'pending');
});

test('pilot 命令离线复跑，阻断与通过有不同退出码', t => {
  mkdirSync('_tmp', { recursive: true });
  const dir = mkdtempSync(resolve('_tmp', 'pilot-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = resolve(dir, 'input.json');
  const cli = fileURLToPath(new URL('../scripts/vs.mjs', import.meta.url));
  for (const x of [fixture(), approved()]) {
    writeFileSync(file, JSON.stringify(x));
    const r = spawnSync(process.execPath, [cli, 'pilot', '--input', file, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, x.preview ? 0 : 2, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), planPilot(x));
  }
});

test('pilot-clock 缺音轨或播放能力仍要报告两小时阻断，不能凭文件登记交付', () => {
  for (const remove of [x => delete x.track, x => delete x.capabilities.audio]) {
    const x = approved();
    x.clock.now = at(120);
    remove(x);
    const result = planPilot(x);
    assert.equal(result.progress.reports[1].status, 'blocked');
    assert.ok(result.blocked.includes('两小时未交带声试片'));
  }
});

test('pilot-clock 无暂停且已批准，恰好两小时可交，迟一毫秒仍阻断', () => {
  const x = approved();
  x.clock.now = at(121);
  x.preview.at = at(120);
  assert.equal(planPilot(x).ready, true);
  x.preview.at++;
  const result = planPilot(x);
  assert.equal(result.progress.reports[1].status, 'late');
  assert.equal(result.ready, false);
  assert.ok(result.blocked.includes('两小时未交带声试片'));
});

test('pilot-clock 乱序重试中夹有无效事件时仍取首次有效时间', () => {
  const x = fixture();
  x.clock.now = at(50);
  const e = { stage: 'check', verified: true, artifact: media, digest: planPilot(x).digest, at: at(20) };
  for (const invalid of [{ stage: 'heartbeat' }, { ...e, at: '无效' }, null]) {
    x.clock.events = [{ ...e, at: at(40) }, invalid, e];
    const { progress } = planPilot(x);
    assert.equal(progress.reports[0].at, at(20));
    assert.equal(progress.reports[0].status, 'done');
    assert.equal(progress.idleMs, 30 * minute);
    assert.match(progress.next, /带声试片/);
  }
});

test('pilot-clock 试片不能重复登记为候选，独立成果仍能推进', () => {
  const x = approved();
  const e = { stage: 'candidate', verified: true, artifact: x.preview.media,
    digest: x.preview.digest, at: at(89) };
  x.clock.events = [e];
  const { progress } = planPilot(x);
  assert.equal(progress.reports[3].status, 'pending');
  assert.equal(progress.idleMs, 30 * minute);
  assert.ok(progress.next);
  x.clock.events.push({ ...e, artifact: 'c'.repeat(64) });
  const updated = planPilot(x).progress;
  assert.equal(updated.reports[3].status, 'done');
  assert.equal(updated.idleMs, minute);
});
