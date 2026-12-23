import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, plan, snapshot } from '../scripts/inbox.mjs';

// 三日内制作会话的非关卡请求，仅保留按原序出现的类别词。
const requests = [
  '封卷 争议 只读 核定 验片',
  '争议 确认 镜头 放行 只读',
  '判读 争议 核定 登记 只读',
  '静帧 只读 回读 原卷 争议',
  '派工 开卷 包 登记 确认',
  '回读 登记 正式 正式 核定',
  '确认 包 登记 确认 开卷',
  '原席 开卷 开卷 包 复核',
  '考试 正式 封卷 开卷',
  '只读 核定 原卷 报告 包',
  '只读 核定 原席 报告 有效',
  '核定 帧 判定 原卷 只读',
  '封卷 报告 只读 核定 逐格',
  '只读 核定 原席 结果 报告',
  '只读 核定 原席 首帧 报告',
  '复核 报告 只读 核定 目视',
  '只读 核定 报告 包 确认',
  '只读 核实 原席 复核 报告',
  '核验 原席 报告 只读 核实',
  '核实 正式 确认 验片 正式',
  '动态 正式 核验 只读 核定',
  '原席 正式 实测 只读 核实',
  '原席 复核 只读 核实 正式',
  '只读 核定 双路 静帧 封卷',
  '签批 首帧 签批',
  '正式 建议 首帧 核定 首帧',
  '原卷 只读 核定 登记 双路',
  '登记 核验 帧 逐格 只读',
  '核实 登记 有效 原卷 只读',
  '逐格 动态 帧 登记 动态',
  '重构 核准 重构 镜头 核准',
  '原卷 人工 正式 有效 原卷',
  '动态 帧 原卷 登记 包',
  '包 复核 原卷 登记 原卷',
  '正式 登记 核准 原卷 动态',
  '有效 有效 包 复核 双路',
  '正式 只读 核实 正式 放行',
  '回读 登记 有效 双路 正式',
  '收齐 有效 核准 包 镜头',
  '包 包 静帧 包 正式',
  '考试 封卷 正式 有效 包',
  '动态 帧 只读 登记 原卷',
  '核准 正式',
  '核实 复核 目视 结果 结果',
  '核实 正式 双路 复核 正式',
  '包 裁决 正式 正式 正式',
  '包 放行 裁决 核实 正式',
  '回读 有效 正式 报告 静帧',
  '双路 正式 有效 正式 报告',
  '核实 建议 答卷 实测',
  '正式 确认 验片 签批',
  '确认 双路 验片 签批 正式',
];

test('制作来信交给主控，用户与来源不明的同文保留', () => {
  assert.equal(requests.length, 52);
  const films = [{ director_session: 'old', workers: [{ session_id: 'maker' }], lead: 'director' }];
  for (const text of requests) {
    assert.equal(classify({ text, source: 'session', sender: 'old' }, films), 'forward');
    assert.equal(classify({ text, source: 'user', sender: 'old' }), 'keep');
    assert.equal(classify({ text }), 'keep');
  }
  for (const kind of ['交接验收', '需要用户点名', '改总 issue 范围', '事故或卡住']) {
    assert.equal(classify({ source: 'session', text: '[批准执行] ' + kind + ' 逐镜' }), 'build');
  }
  for (const [text, category] of [['[巡检] 进展', 'build'], ['批准执行 app#1', 'dispatch'],
    ['[视频] 事故或卡住\n请判读', 'build'], ['批准执行待验收', 'forward']]) {
    assert.equal(classify({ text, source: 'session' }), category);
  }
});

test('积压阈值包含边界，跳过投递中与用户消息', () => {
  const row = { source: 'session', at: 0, id: 'a', text: '状态' };
  assert.equal(plan([row], 899999).busy, false);
  assert.equal(plan([row], 900000).busy, true);
  assert.equal(plan([{ ...row, consuming: true }], 900000).busy, false);
  const result = plan([{ ...row, source: 'user', text: '判读' }, { ...row, id: 'b' },
    { ...row, id: 'c', text: '派单' }], 1);
  assert.equal(result.busy, true);
  assert.deepEqual(result.actions, [{ id: 'c', op: 'move', position: 1 }]);
});

test('收件兼容无指纹旧申请，发件另行校验', () => {
  const scope = '[视频] 改范围签字 film\n原卷 封卷 开卷 原席 approvals/requests/s.json ';
  const source = 'session';
  assert.equal(classify({ source, text: scope + 'a'.repeat(64) }), 'build');
  assert.equal(classify({ source, text: scope }), 'build');
  assert.equal(classify({ source, text: '[视频] 成片终验 film\n原卷 acceptance/requests/a.json' }), 'build');
});

test('快照保留发送者，定时任务派单先办但不移动，读表异常上抛', () => {
  const items = [['scheduler', '批准执行 repo/name#1'], ['session', '核定'], ['user', '判读']];
  const payload = JSON.stringify(items.map(([kind, text], n) => ({ origin: { kind, senderSessionId: 'maker' },
    text, clientId: String(n), hostAcceptedAtMs: 1 })));
  const films = [{ ref: 'film', workers: [{ session_id: 'maker' }] }];
  const queue = snapshot({ prepare: () => ({ get: () => ({ payload }) }) }, 'build', films);
  const result = plan(queue, 1, films);
  assert.deepEqual(result.priority, ['0']);
  assert.deepEqual(result.actions, [{ op: 'forward', id: '1' }]);
  assert.equal(queue[2].text, '');
  assert.throws(() => snapshot({ prepare() { throw Error('missing'); } }, 'build', films), /missing/);
});

test('旧关卡与无标题申请归 BUILD，制作方不漏转', () => {
  const films = [{ ref: 'demo', makers: [{ id: 'remote::maker' }] }];
  const route = text => classify({ source: 'session', sender: 'remote::maker', text }, films);
  for (const file of ['budget', 'egress', 'scope', 'g0', 'g1', 'g2', 'g3']) {
    assert.equal(route('原卷补签 approvals/requests/' + file + '.json'), 'build');
  }
  for (const text of ['[视频] 需要你确认 demo 关卡1', '[视频] 需要你确认 demo 改范围',
    '[视频] 交片验收 demo', '答卷 acceptance/requests/交片.json']) assert.equal(route(text), 'build');
  for (const text of requests) assert.equal(route(text), 'forward');
});

test('管理消息转述视频词或子单标题时不转，只有固定首行触发子单验收', () => {
  const films = [{ director_session: 'maker' }];
  const route = text => classify({ source: 'session', sender: 'other', text }, films);
  for (const text of ['用户要求逐镜判读转给主控', '请不要验片争议', '转述\n批准执行待验收 app#2', '判读原卷']) {
    assert.equal(route(text), 'build');
  }
  assert.equal(route('批准执行待验收 app#2'), 'forward');
});

test('派单可在用户消息前的同一段提优，位置包含正在消费的消息', () => {
  const row = { at: 0, source: 'session', text: '巡检' };
  const queue = [{ ...row, id: 'a', consuming: true }, { ...row, id: 'b' },
    { ...row, id: 'c', text: '派单' }, { ...row, id: 'd', source: 'user' }];
  assert.deepEqual(plan(queue, 1).actions, [{ op: 'move', id: 'c', position: 1 }]);
  assert.equal(classify({ ...row, sender: 'maker', text: '[视频] 核准' },
    [{ director_session: 'maker' }]), 'forward');
});

test('制作方暂缓签发和撤回旧申请留给 BUILD，单纯引用版号或资产名仍转主控', () => {
  const route = text => classify({ source: 'session', sender: 'maker', text }, [{ director_session: 'maker' }]);
  for (const name of ['scope', 'budget', 'egress', 'shotmodel', 'g0', 'g1', 'g2', 'g3']) {
    for (const verb of ['请暂缓签发', '撤回', '冻结']) assert.equal(route(verb + name + '-v12'), 'build');
    assert.equal(route('参照 ' + name + '-v12 做逐镜判读'), 'forward');
  }
  for (const text of ['img0-v1 画面冻结，请判读', 'bg1-v2 暂缓渲染，请主控核定', 'fig2-v3 撤回重出']) {
    assert.equal(route(text), 'forward');
  }
});

test('主控来信归 BUILD 不转回自己，orca 来源按身份分类', () => {
  const films = [{
    ref: 'demo',
    lead: 'dev::lead',
    director_session: 'old',
    makers: [{ id: 'remote::maker' }],
    workers: [{ session_id: 'qc-worker', managed_by: 'dev::lead' }],
  }];
  assert.equal(classify({ source: 'session', sender: 'dev::lead', text: '主控回报：进度正常' }, films), 'build');
  assert.equal(classify({ source: 'session', sender: 'lead', text: '请确认下一步安排' }, films), 'build');
  assert.equal(classify({ source: 'orca', sender: 'build-worker', text: 'Worker 审查完成' }, films), 'build');
  assert.equal(classify({ source: 'orca', sender: 'qc-worker', text: '镜头逐格复核结果' }, films), 'forward');
  assert.equal(classify({ source: 'session', sender: 'remote::maker', text: '逐镜判读' }, films), 'forward');
});

test('快照过滤宿主控制记录，单条字段异常保留原处并上报且不影响其他消息', () => {
  const payload = JSON.stringify([
    { type: 'orca-report-stop', version: 1 },
    {
      clientId: 'msg-drill',
      origin: { kind: 'session', senderSessionId: 'remote::maker', senderSessionTitle: '制作', displayText: '演练', senderMessageClientId: 'c1' },
      text: '演练，不用判读\n请判读镜头',
      hostAcceptedAtMs: 1000,
      chatMessage: { createdAt: '2026-12-23T18:34:23Z' },
    },
    { type: 'local-task-action-auth', version: 1, clientId: 'msg-drill', auth: { mode: 'local' } },
    { type: 'future-control-event', version: 2, clientId: 'msg-drill' },
    {
      clientId: 'msg-lead',
      origin: { kind: 'session', senderSessionId: 'dev::lead', senderSessionTitle: '主控', displayText: '回报', senderMessageClientId: 'c2' },
      text: '主控正常回报',
      hostAcceptedAtMs: 1001,
    },
    {
      clientId: 'msg-orca',
      origin: { kind: 'orca', senderSessionId: 'build-worker', senderLabel: 'reviewer', displayText: '完成', senderMessageClientId: 'c3' },
      text: 'Worker 回报',
      hostAcceptedAtMs: 1002,
    },
    {
      clientId: 'msg-user',
      text: '用户手打消息',
      hostAcceptedAtMs: 1003,
      userName: 'user',
    },
    {
      clientId: 'msg-bad',
      origin: { kind: 'session', senderSessionId: 'remote::maker' },
      text: '缺时间的消息',
    },
  ]);
  const films = [{ ref: 'demo', lead: 'dev::lead', makers: [{ id: 'remote::maker' }] }];
  const warnings = [];
  const queue = snapshot({ prepare: () => ({ get: () => ({ payload }) }) }, 'build', films, warnings);
  assert.equal(queue.length, 5);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /时间字段缺失/);
  const result = plan(queue, 2000, films);
  assert.deepEqual(result.actions, [{ id: 'msg-drill', op: 'forward' }]);
  assert.equal(queue.find(r => r.id === 'msg-lead')?.ref, null);
  assert.equal(queue.find(r => r.id === 'msg-user')?.text, '');
  assert.equal(result.rows.find(r => r.id === 'msg-lead')?.category, 'build');
  assert.equal(result.rows.find(r => r.id === 'msg-orca')?.category, 'build');
  assert.equal(result.rows.find(r => r.id === 'msg-user')?.category, 'keep');
  assert.equal(result.rows.find(r => r.id.startsWith('__malformed_'))?.category, 'keep');
});
