import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classify, plan, register, snapshot } from '../scripts/inbox.mjs';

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

test('SC1 2026-12-24 脱敏主控来信样本：单只手全退主控，六类及签字名额范围工具例外全留 BUILD 零误退', () => {
  const films = [{
    ref: 'demo',
    lead: 'dev::lead',
    director_session: 'old',
    makers: [{ id: 'remote::maker' }],
    workers: [{ session_id: 'qc-worker', managed_by: 'dev::lead' }],
  }];
  const fromLead = text => classify({ source: 'session', sender: 'dev::lead', text }, films);

  // 2026-12-24 四条主控请 BUILD 看原图定单只手的脱敏句式样本 + 演练样本（片名/镜头号/版本号均已替换）
  const visual = '请你看图定 S03 是左手还是右手';
  assert.equal(fromLead(visual), 'return');
  for (const request of ['补席', '补一席', '再补席', '补个席位']) {
    assert.equal(fromLead(visual + '，' + request), 'build', request);
  }
  const leadSingleHandSamples = [
    [
      'scope-v1 的动态补验都裁完了，样片都没发现真缺陷。S01 有一只手要请您看一眼。',
      '',
      '一、请您定：S01 握笔的是哪只手',
      '按新的手部验法，旁读和我的核对表不一致，我重核后仍不一致，所以报您。',
      '- 旁读：角色甲近侧的左手。',
      '- 我：远侧的右手。高清首帧里，拇指连指甲在靠镜头一侧，袖子从近侧手肘后面伸出来。',
      '图在 review/sample/：S01-arm.png、S01-hand.png。',
      '如果您同意是右手，v2 签后 S01 两份卷都可以认定有效。',
      '',
      'S01、S02 两路齐了以后，工具仍会显示「需要人工」，成片终验要您签免检记录。现在不用签。',
    ].join('\n'),
    [
      'S02 新首帧的手部旁读和我的核对表不一致，我重核后仍维持原判。按规则报您定：扶手上的是角色乙的左臂，还是右臂？',
      '',
      '两边都认为手本身是左手，分歧只在手臂：',
      '- 旁读：近侧右臂。它说袖口压在衣襟外面。',
      '- 我：远侧左臂，没有缺陷。前襟压在这条袖子前面。',
      '请您看 review/sample/ 下的两张图：S02-sleeve.png、S02-shoulders.png。',
      '- 您定是左臂：scope-v2 签后，我把两份卷认定有效，尾帧就可以出。',
      '- 您定是右臂：这张就有真缺陷，要停用、重改。',
    ].join('\n'),
    [
      '《示例片》S03 首帧有一处手部不一致，请你看原图定：道具底边右下那截肤色指尖，是不是左手小指。',
      '',
      '我建议定为小指、没有缺陷。这次再报，是因为只看手的旁读判了缺陷。',
      '- 旁读的理由：指尖从手掌右缘直接长出来，像多长的一根。',
      '- 我放大重核：手掌右缘有一条连续的亮边压在指尖前面，没有断。',
      '看这两张：放大图 review/sample/S03-tip.png、原图 review/sample/S03-first.png。',
      '你定小指：S03 的 B 卷等 scope-v2 签后登记。你定缺陷：这张首帧停用，要另外申请改图。',
    ].join('\n'),
    [
      '《示例片》S04 视频有一只手我和旁读都拿不准，请你看原图定：角色丙握杯的左手（靠镜头那只），四根长指算不算画短或粘连。',
      '',
      '我建议只记观察，不重出。正常大小看就是一只握着杯子的手。',
      '看这两个：放大图 review/sample/S04-hands.png、视频 shots/S04/v1/draft.mp4。',
      '你定只记观察：S04 手部就算过。你定要改：首帧和视频都要动，需要另外申请，不进这次的 scope-v2。',
      'scope-v2 我已经核过，导演会重新生成送签包发你。比清单多一项：S04 旁镜要重出 1 条，所以新视频是 5 条。全片总额不变。',
    ].join('\n'),
    '演练，不用判读：S99 首帧有一只手和旁读不一致，请你看原图定是不是左手。',
  ];
  for (const sample of leadSingleHandSamples) {
    assert.equal(fromLead(sample), 'return', sample.slice(0, 40));
  }

  // 2026-12-24 必须留给 BUILD 的脱敏句式样本（覆盖六类 + 签字/名额/范围/例外/事故/第4条例外/回归边界）
  const mustStaySamples = [
    // 1. 答卷作废，规则写明要停下报 BUILD，问能不能补派验片员
    '[视频] S05-v1 的 B 卷漏检对照格，作废了，要你决定能不能再补一席。scope-v3 写明「换过仍作废就停下报 BUILD」，所以我停了。',
    'S05 的 B 卷作废了，要你决定能不能补一席。顺便请你看原图定 S05 这只手是不是左手。',
    '[视频] S06 的补验又作废，我已停下。建议换角色类对照格重出一个题包，请你定。0 图 0 视频，旧包旧卷封存。',
    'scope-v1 的静帧补验已裁完，还有 2 个包缺有效答卷，补验次数也用完了，需要您定怎么办。请您也看一眼肩部放大图。我建议由您看原图和我的裁定，逐张签例外放行。',
    'S02 新首帧和 S07 补缺口已裁完：四份卷里只有一份有效，没达到两份通过。请把这两个包和上一条一起定，由您看图和裁定后逐张签例外，要您明确准许导演才能下单。',
    // 2. 误下的付费单怎么入账、能不能重下
    '[视频] S07 误单的经过查清了。要你定两件事：这条单怎么入账，能不能用正确的首帧重下一条。',
    // 3. 同一张图能不能再上传一次
    '[视频] 更正 S07 误单的一个事实，另外 S08 尾帧可能要再传一次，请你定。尾帧已经上传过 1 次，egress-v1 只准 1 次，建议准这张尾帧再上传 1 次。',
    'S08 尾帧要重新上传一次，顺便请你看原图定 S08 这只手是不是左手。',
    // 4. 验片员误判，主控已经自己定了画面，只问能不能补派
    '[视频] S09-v2 的 B 卷判错了，照规定停下报你。请定：B 路能不能用原包再补派一个全新验片员。这条不成立，片子没有缺陷，不用改。',
    'S09 的 B 卷把左手判错了，画面我已经自己定了，请你看原图定 S09 哪只手，顺便能不能补一位验片员。',
    'S09 的 B 卷判错了，请你看原图定 S09 哪只手，顺便能不能补一名验片员。',
    'S09 的 B 卷判错了，请你看原图定 S09 哪只手，顺便能不能补个验片员。',
    // 5. 工具不收答卷，或答卷格式不合
    '[视频] S09-v1 的 A 卷内容没问题，但格式不合，工具不收。能不能用原包补派一次，请你定。返回 BAD_SCHEMA。',
    'S09 交卷失败，工具一直报错，请你看原图定 S09 这只手是不是左手。',
    '[视频] 登记又碰到一个工具问题，请并进你正在修的 #102 一起看。报错：[INTERNAL_ERROR] 撞车。请你定怎么登。',
    '[视频] 登记单已发导演，另有 2 个包工具不收手部更正，要各补派一席，导演会把 scope-v4 送你签。',
    '《示例片》两张同型号卷能登记，但工具不会正常给出通过。要你定登记办法，签 scope-v1 时一起定就行。',
    '《示例片》有一件事卡住了，需要你推：现在的工具登不了两份同型号卷。请你定一个方案。',
    // 6. 磁盘空间不够，停派了验片
    '[视频] 本机剩余空间掉到 40 GiB，我已经停派新的视频验片，等腾出空间。还没到 25 GB 的事故线。请你定一样：清出约 20 GB，或暂时把停派线降到 35 GB。',
    '硬盘只剩 30GB，顺便请你看原图定 S03 这只手是不是左手。',
    // 签字申请 / 裸请签 / 加名额 / 改范围 / 例外放行 / 事故 / 停片 / 进度汇报 / 第 4 条明确说明
    '[视频] 需要你确认 demo 改范围\n送签文件：approvals/requests/scope-v2.json\nS03 首帧有一只手已核过。',
    'S03 有一只手，请你看图定是左手还是右手；定了后请签 scope-v2。',
    '几张放行材料备完了。建议在 scope-v2 里给 S10 首帧 1 张出图名额。S03：请您亲自看一处指尖。S11 建议在 #101 里加一条由您点名签掉才能放行。',
    '10 镜连贯性表做完了，建议再改 2 处，合计 2 张图、1 条视频。请您定下面三件事，定了让导演一起写进 scope-v2。',
    '《示例片》8 张定稿静帧已核完义手在哪条手臂，S12 判不定。请你定一件事：口型试验能不能从 S12 换成 S13，先按 S13 写进 scope-v1。',
    '《示例片》有一项要你定：A 席还能不能用原路由，独立性检查会拒收，建议作为本片例外写进 scope-v1。',
    '[视频] 事故或卡住 demo\n单镜手部复看通道故障',
    'S03 发生事故了，请你看图定是不是左手，然后停片。',
    'S03 首帧手部不一致已解决，请你看一下进度。',
    'S03 首帧有一只手，复看后仍说不清，且影响范围或名额，请你看原图定。',
    '《示例片》10 镜查完了，进度正常，不用回复。',
  ];
  for (const sample of mustStaySamples) {
    assert.equal(fromLead(sample), 'build', sample.slice(0, 40));
  }

  // 非主控身份保护：用户保留、制作转发、未登记留给 BUILD
  const singleHand = leadSingleHandSamples[2];
  assert.equal(classify({ source: 'user', sender: 'dev::lead', text: singleHand }, films), 'keep');
  assert.equal(classify({ source: 'session', sender: 'remote::maker', text: singleHand }, films), 'forward');
  assert.equal(classify({ source: 'session', sender: 'unknown::other', text: singleHand }, films), 'build');
  // 未写明影响范围或名额时，即使写「复看后仍说不清」也应退回主控按正常大小定
  assert.equal(fromLead('S03 首帧有一只手，复看后仍说不清，请你看原图定是不是左手。'), 'return');

  // BUILD 第 1 次验收退回的 8 句回归用例（6 句绝不能误退的名额/预算/范围/多出多花 + 2 句 BUILD 后带空格应退回）
  const buildAcceptanceMustStay = [
    '请您看原图定这只手算不算画短；要改的话名额不够。',
    '请您看原图定这只手算不算画短；要改就超预算了。',
    '请您看原图定这只手算不算画短，另外要改一下范围文件。',
    '请您看原图定这只手算不算画短；如果算，还要给我两张图的名额。',
    '请您看原图定这只手算不算画短；如果算，要多花一条视频。',
    '左手画坏了，请您定：能否多出两张图把左手重画。',
    '请您看原图定这只手算不算画短；要改就超支了。',
    '请您看原图定这只手算不算画短；要改的话额度不够。',
    '请您看原图定这只手算不算画短；如果算，需要多要 3 秒镜头。',
    '请您看原图定这只手算不算画短；如果算，再给我 2 张图。',
    '请 BUILD 判断这份签字申请行不行，S03 单镜的手是不是左手。',
    '请BUILD判断这份签字申请行不行，S03 单镜的手是不是左手。',
    '请 BUILD 看原图定这只手算不算画短；如果算，要加两张图重画。',
    '请 BUILD 看原图定这只手算不算画短；请加两张图重画。',
    '请 BUILD 看原图定这只手算不算画短；要加两张图重画。',
    '请 BUILD 看原图定这只手算不算画短；需要补两张图。',
    '请 BUILD 看原图定这只手算不算画短；要改就加两张图。',
    '请 BUILD 看原图定这只手算不算画短；直接再出一条视频。',
    '请 BUILD 看原图定这只手算不算画短；另外补两条视频。',
    '请 BUILD 看原图定这只手算不算画短；请重出 1 条视频。',
    '请 BUILD 看原图定这只手算不算画短；麻烦重出 1 条视频。',
    '请 BUILD 看原图定这只手算不算画短；需要重出 1 条视频。',
    '请 BUILD 看原图定这只手算不算画短；另外重出 1 条视频。',
    '请 BUILD 看原图定这只手算不算画短；得重出 1 条视频。',
    '请 BUILD 看原图定这只手算不算画短；请重出 1 条视频，全片总额不变。',
    '请 BUILD 看原图定这只手算不算画短；需要重出 1 条视频，总量不变。',
    '请 BUILD 看原图定这只手算不算画短；能否重出 1 条视频，总额不变。',
    '请 BUILD 看原图定 S04 这只手四根长指算不算画短或粘连；另外重出 1 条视频，全片总额不变。',
    '请 BUILD 看原图定 S04 这只手四根长指算不算画短或粘连；得重出 1 条视频，全片总额不变。',
    '请 BUILD 看原图定 S04 这只手四根长指算不算画短或粘连；直接重出 1 条视频，全片总额不变。',
    '请 BUILD 看原图定这只手算不算画短；如果算，要补两张图。',
    '请BUILD看原图定这只手算不算画短；如果算，再出一条视频。',
    '请 BUILD 看原图定这只手算不算画短；请签一下 scope-v2。',
    '请 BUILD 看原图定这只手算不算画短；定了请签一下 scope-v2。',
    '请 BUILD 看原图定这只手算不算画短；请签下 scope-v2。',
    '请 BUILD 看原图定这只手算不算画短；请审批一下 scope-v2。',
    '请BUILD看原图定这只手算不算画短；请签一下 scope-v2。',
  ];
  for (const sample of buildAcceptanceMustStay) {
    assert.equal(fromLead(sample), 'build', sample);
  }
  const buildAcceptanceMustReturn = [
    '请 BUILD 看原图定是不是小指',
    '请 BUILD 判断是不是小指',
  ];
  for (const sample of buildAcceptanceMustReturn) {
    assert.equal(fromLead(sample), 'return', sample);
  }
  // 退回文案承诺的首行标明重发口令（要名额/改范围/放行/报故障）必须留给 BUILD
  for (const prefix of ['要名额', '改范围', '放行', '报故障']) {
    assert.equal(
      fromLead(`${prefix}\nS03 首帧有一只手，请 BUILD 看原图定是不是小指。`),
      'build',
      `首行 ${prefix} 重发应留给 BUILD`,
    );
  }
});

test('跨片兼任主控与制作时：未点名主控片保转发，点名主控片才退回且 ref 绝不指向错片', () => {
  const films = [
    { ref: 'film-a', lead: 'dev::lead-a', makers: [{ id: 'dev::shared' }] },
    { ref: 'film-b', lead: 'dev::shared', makers: [{ id: 'dev::maker-b' }] },
  ];
  const payload = JSON.stringify([
    {
      clientId: 'cross-maker-qc',
      origin: { kind: 'session', senderSessionId: 'dev::shared' },
      text: 'S05 逐镜判读结果，请核定',
      hostAcceptedAtMs: 1000,
    },
    {
      clientId: 'cross-maker-hand',
      origin: { kind: 'session', senderSessionId: 'dev::shared' },
      text: 'S05 首帧有一只手和旁读不一致，请你看原图定是不是左手。',
      hostAcceptedAtMs: 1001,
    },
    {
      clientId: 'cross-lead-b-hand',
      origin: { kind: 'session', senderSessionId: 'dev::shared' },
      text: 'film-b S06 首帧有一只手和旁读不一致，请你看原图定是不是左手。',
      hostAcceptedAtMs: 1002,
    },
  ]);
  const queue = snapshot({ prepare: () => ({ get: () => ({ payload }) }) }, 'build', films);
  const result = plan(queue, 2000, films);
  assert.deepEqual(
    Object.fromEntries(result.rows.map(r => [r.id, r.category])),
    { 'cross-maker-qc': 'forward', 'cross-maker-hand': 'forward', 'cross-lead-b-hand': 'return' },
  );
  assert.equal(queue.find(r => r.id === 'cross-maker-qc')?.ref, 'film-a');
  assert.equal(queue.find(r => r.id === 'cross-maker-hand')?.ref, 'film-a');
  assert.equal(queue.find(r => r.id === 'cross-lead-b-hand')?.ref, 'film-b');
});

test('SC3 快照同时含主控签字、主控单镜判断、制作判读与用户消息，各归各位', () => {
  const payload = JSON.stringify([
    {
      clientId: 'lead-sign',
      origin: { kind: 'session', senderSessionId: 'dev::lead' },
      text: '[视频] 需要你确认 demo 改范围\n送签文件：approvals/requests/scope-v2.json',
      hostAcceptedAtMs: 1000,
    },
    {
      clientId: 'lead-hand',
      origin: { kind: 'session', senderSessionId: 'dev::lead' },
      text: '《示例片》S03 首帧有一处手部不一致，请你看原图定：指尖是不是左手小指。',
      hostAcceptedAtMs: 1001,
    },
    {
      clientId: 'maker-qc',
      origin: { kind: 'session', senderSessionId: 'remote::maker' },
      text: 'S04 逐镜判读结果请核定',
      hostAcceptedAtMs: 1002,
    },
    {
      clientId: 'user-msg',
      text: '用户直接发来的消息',
      hostAcceptedAtMs: 1003,
      userName: 'user',
    },
  ]);
  const films = [{ ref: 'demo', lead: 'dev::lead', makers: [{ id: 'remote::maker' }] }];
  const queue = snapshot({ prepare: () => ({ get: () => ({ payload }) }) }, 'build', films);
  const result = plan(queue, 2000, films);
  assert.deepEqual(
    Object.fromEntries(result.rows.map(r => [r.id, r.category])),
    { 'lead-sign': 'build', 'lead-hand': 'return', 'maker-qc': 'forward', 'user-msg': 'keep' },
  );
  assert.deepEqual(result.actions, [
    { id: 'lead-hand', op: 'return' },
    { id: 'maker-qc', op: 'forward' },
  ]);
  assert.equal(queue.find(r => r.id === 'lead-sign')?.ref, null);
  assert.equal(queue.find(r => r.id === 'lead-hand')?.ref, 'demo');
  assert.equal(queue.find(r => r.id === 'maker-qc')?.ref, 'demo');
  assert.equal(queue.find(r => r.id === 'user-msg')?.text, '');
});

test('#750 开拍前可单独登记主控，仅四种首行归 BUILD，补制作时核实独立性', t => {
  const directory = mkdtempSync(join(tmpdir(), 'pre-inbox-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const lead = { ok: true, session_id: 'lead', producing: false,
    current_route: { harness: 'codex', model: 'gpt-6.3-astra' } };
  const input = { ref: 'demo', lead, makers: [] };
  assert.equal(register(input, directory).preproduction, true);
  const entry = JSON.parse(readFileSync(join(directory, 'film-seats.json'))).demo;
  assert.equal(entry.preproduction, true);
  const films = [{ ref: 'demo', ...entry }];
  const row = { id: 'msg', source: 'session', sender: 'lead', text: '用哪组提示词？' };
  const [action] = plan([row], 0, films).actions;
  assert.equal(action.op, 'return');
  assert.match(action.reply, /重发/);
  for (const kind of ['改范围签字', '开拍交定稿', '成片终验', '事故或卡住']) {
    const text = '[视频] ' + kind + ' demo\n材料';
    assert.equal(classify({ ...row, text }, films), 'build');
    assert.ok(action.reply.includes('[视频] ' + kind));
  }
  for (const text of ['[视频] 事故或卡住了 demo', '请签发 budget-v1', '转述\n[视频] 成片终验 demo']) {
    assert.equal(classify({ ...row, text }, films), 'return');
  }
  assert.equal(classify({ ...row, sender: 'unknown' }, films), 'build');
  assert.throws(() => register({ ...input, makers: [{ ...lead, session_id: 'make' }] }, directory), /错开/);
  const make = { ok: true, session_id: 'make', current_route: { harness: 'acp', model: 'gemini-4-neon' } };
  assert.equal(register({ ...input, makers: [make] }, directory).preproduction, false);
  const updated = JSON.parse(readFileSync(join(directory, 'film-seats.json'))).demo;
  assert.equal(classify(row, [updated]), 'return');
  assert.equal(classify({ ...row, sender: 'make' }, [updated]), 'forward');
  assert.throws(() => register(input, directory), /不能省略/);
});

function legacyFilm(t) {
  const directory = mkdtempSync(join(tmpdir(), 'replace-inbox-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const lead = { ok: true, session_id: 'old', producing: false,
    current_route: { harness: 'codex', model: 'gpt-6.3-astra' } };
  const makers = ['first', 'second'].map(session_id => ({ ok: true, session_id,
    current_route: { harness: 'acp', model: 'gemini-4-neon' } }));
  register({ ref: 'other', lead }, directory);
  register({ ref: 'demo', lead, makers }, directory);
  const read = () => readFileSync(join(directory, 'film-seats.json'), 'utf8');
  const input = { ref: 'demo', lead: { ...lead, session_id: 'new' }, replace: 'old', makers: [],
    endedMakers: [{ ...makers[1], archived: true }, { ...makers[0], phase: 'finished', queued_count: 0 }] };
  return { directory, read, input };
}

test('#929 SC1 逐个核实结束与归档回执后换主控，其他片登记原样保留', t => {
  const { directory, read, input } = legacyFilm(t);
  const before = read();
  assert.equal(register(input, directory).preproduction, true);
  const after = read();
  const { demo } = JSON.parse(after);
  assert.equal(demo.lead.id, 'new');
  assert.equal(demo.preproduction, true);
  assert.deepEqual(demo.makers, []);
  assert.equal(after.replace(JSON.stringify(demo), ''), before.replace(JSON.stringify(JSON.parse(before).demo), ''));
});

test('#929 SC2 回执不全、未结束或主控不合规时拒绝且不写登记', t => {
  const { directory, read, input } = legacyFilm(t);
  const before = read();
  const [archived, finished] = input.endedMakers;
  for (const patch of [
    { endedMakers: [archived] }, { endedMakers: [archived, archived] },
    ...[{ phase: 'running' }, { queued_count: 1 }, { queued_count: undefined }, { ok: false },
      { tool_in_flight: true }, { running: true }, { queue_block: true }, { queue_paused: true },
      { session_id: 'unknown' }].map(change => ({ endedMakers: [archived, { ...finished, ...change }] })),
    { replace: 'wrong' }, { replace: undefined }, { lead: { ...input.lead, session_id: 'old' } },
    { lead: { ...input.lead, session_id: 'first' } },
    { lead: { ...input.lead, current_route: { harness: 'codex', model: 'claude-opus-5-6' } } },
  ]) {
    assert.throws(() => register({ ...input, ...patch }, directory), /制作方|主控/, JSON.stringify(patch));
    assert.equal(read(), before);
  }
});

test('#946 SC3 已结束旧制作方与新主控同型号时允许登记，其余门禁仍拒绝且不改登记文件', t => {
  const { directory, read, input } = legacyFilm(t);
  const before = read();
  const [archived, finished] = input.endedMakers;
  const sameAsOldMakers = { ...input.lead, current_route: { harness: 'acp', model: 'gemini-4-neon' } };

  // 仍在运行、有排队（含同时带 archived:true 的矛盾回执）、Opus 5.6、本次登记的制作方与新主控同型号：全部拒绝且文件不变
  for (const patch of [
    { lead: sameAsOldMakers, endedMakers: [archived, { ...finished, phase: 'running' }] },
    { lead: sameAsOldMakers, endedMakers: [archived, { ...finished, queued_count: 1 }] },
    { lead: sameAsOldMakers, endedMakers: [{ ...archived, phase: 'running' }, finished] },
    { lead: sameAsOldMakers, endedMakers: [{ ...archived, queued_count: 1 }, finished] },
    { lead: sameAsOldMakers, endedMakers: [{ ...archived, running: true }, finished] },
    { lead: sameAsOldMakers, endedMakers: [{ ...archived, tool_in_flight: true }, finished] },
    { lead: sameAsOldMakers, endedMakers: [{ ...archived, queue_block: true }, finished] },
    { lead: sameAsOldMakers, endedMakers: [{ ...archived, queue_paused: true }, finished] },
    { lead: { ...input.lead, current_route: { harness: 'cc', model: 'claude-opus-5-6' } } },
    { lead: sameAsOldMakers, makers: [{ ok: true, session_id: 'new-maker', current_route: { harness: 'codex', model: 'gemini-4-neon' } }] },
    { lead: sameAsOldMakers, makers: [{ ok: true, session_id: 'new-maker', current_route: { harness: 'acp', model: 'gpt-6.3-astra' } }] },
  ]) {
    assert.throws(() => register({ ...input, ...patch }, directory), /制作方|主控/, JSON.stringify(patch));
    assert.equal(read(), before);
  }

  // 两个旧制作方均给出已结束/已归档回执，且型号（及 harness）与新主控相同：允许登记，preproduction 为 true
  const res = register({ ...input, lead: sameAsOldMakers }, directory);
  assert.deepEqual(res, { ok: true, registered: true, preproduction: true });
  const { demo, other } = JSON.parse(read());
  assert.equal(demo.lead.id, 'new');
  assert.deepEqual(demo.lead.current_route, { harness: 'acp', model: 'gemini-4-neon' });
  assert.equal(demo.preproduction, true);
  assert.deepEqual(demo.makers, []);
  assert.deepEqual(other, JSON.parse(before).other);
});
