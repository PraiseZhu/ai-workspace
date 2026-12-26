import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VS_SCRIPT = join(REPO_ROOT, 'skills', 'video-studio', 'scripts', 'vs.mjs');

const DOC_PATHS = {
  buildAccept: join(REPO_ROOT, 'skills', 'build-accept', 'SKILL.md'),
  filmRoll: join(REPO_ROOT, 'skills', 'film-roll', 'SKILL.md'),
  filmBoard: join(REPO_ROOT, 'skills', 'film-board', 'SKILL.md'),
  filmCast: join(REPO_ROOT, 'skills', 'film-cast', 'SKILL.md'),
  videoStudio: join(REPO_ROOT, 'skills', 'video-studio', 'SKILL.md'),
};

const readDoc = (key) => readFileSync(DOC_PATHS[key], 'utf8');

const FOUR_VIDEO_MESSAGES = [
  '[视频] 改范围签字 <片子代号>',
  '[视频] 开拍交定稿 <片子代号>',
  '[视频] 成片终验 <片子代号>',
  '[视频] 事故或卡住 <片子代号>',
];

function runVs(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [VS_SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

test('SC1 build-accept/SKILL.md「视频」一节写明三层分工、四类消息、g0/g3 方向验收并移除旧写法', () => {
  const doc = readDoc('buildAccept');
  const videoSection = doc.split('\n## 视频\n')[1]?.split('\n## 归属、接管和交付验收\n')[0] ?? '';
  assert.ok(videoSection.length > 0, 'build-accept/SKILL.md 缺少「## 视频」一节');

  for (const must of [
    '「视频开工」「定角色」「定分镜」',
    '只开',
    'video-lead',
    '置顶',
    'inbox.mjs --register',
    'makers: []',
    '不亲手推进开拍前工作',
    '只在开拍（g0）和成片（g3）',
    '不判单镜、单图和执行细节',
    'vs.mjs intent check --film <目录> --gate g0',
    'vs.mjs intent check --film <目录> --gate g3',
    'vs.mjs budget pre --film <目录>',
    'gate sign --pre-tasks <次数>',
    ...FOUR_VIDEO_MESSAGES,
  ]) {
    assert.ok(videoSection.includes(must), `build-accept/SKILL.md「视频」一节缺少「${must}」`);
  }

  for (const forbidden of [
    '视频线只接改范围签字、成片终验、事故或卡住',
    '导演定不了的交 BUILD 按同样依据定',
    '备用 Opus 5.6',
  ]) {
    assert.equal(doc.includes(forbidden), false, `build-accept/SKILL.md 不应再包含旧句「${forbidden}」`);
  }
});

test('SC1 film-roll/SKILL.md 第 3 步改为主控已在位并按意图核对 g0 签 g0，旧句不在', () => {
  const doc = readDoc('filmRoll');
  const step3 = doc.match(/^3\. [^\n]+/m)?.[0] ?? '';
  assert.ok(step3.length > 0, 'film-roll/SKILL.md 缺少第 3 步');

  assert.equal(
    doc.includes('按 build-accept 开 video-lead'),
    false,
    'film-roll/SKILL.md 不得保留旧句「按 build-accept 开 video-lead」',
  );
  assert.equal(doc.includes('备用 Opus 5.6'), false, 'film-roll/SKILL.md 不得写入 Opus 5.6 备用');

  for (const must of [
    '已在开工、定角色或定分镜阶段就位',
    '不再由 BUILD 另开主控',
    'vs.mjs intent check --film <目录> --gate g0',
    '签 g0',
  ]) {
    assert.ok(step3.includes(must), `film-roll/SKILL.md 第 3 步缺少「${must}」`);
  }

  for (const must of [
    'vs.mjs intent check --film <目录> --gate g3',
    '主控只向 BUILD 发 4 种消息',
    ...FOUR_VIDEO_MESSAGES,
  ]) {
    assert.ok(doc.includes(must), `film-roll/SKILL.md 缺少「${must}」`);
  }
});

test('SC1 film-board/SKILL.md 写明主控执行、私聊送卡、记用户原话、开拍前出图汇总与加预算卡', () => {
  const doc = readDoc('filmBoard');
  assert.match(doc, /^trigger: 定分镜$/m, 'film-board/SKILL.md 必须保留 trigger: 定分镜');
  assert.equal(doc.includes('备用 Opus 5.6'), false, 'film-board/SKILL.md 不得写入 Opus 5.6 备用');

  for (const must of [
    'BUILD 只为该片开视频主控（`video-lead`）、置顶并登记',
    '定分镜由该片视频主控执行',
    '在用户本人私聊送出',
    '按用户原话记录确认',
    'vs.mjs intent add',
    'vs.mjs budget pre --film <目录>',
    '超上限退出码 2',
    '发带画面的加预算卡',
    '主控只向 BUILD 发 4 种消息',
    ...FOUR_VIDEO_MESSAGES,
  ]) {
    assert.ok(doc.includes(must), `film-board/SKILL.md 缺少「${must}」`);
  }
});

test('SC1 film-cast/SKILL.md 写明主控执行、私聊送卡、记用户原话、开拍前出图汇总与加预算卡', () => {
  const doc = readDoc('filmCast');
  assert.equal(doc.includes('备用 Opus 5.6'), false, 'film-cast/SKILL.md 不得写入 Opus 5.6 备用');

  for (const must of [
    'BUILD 只为该片开视频主控（`video-lead`）、置顶并登记',
    '定角色由该片视频主控执行',
    '在用户本人私聊送出',
    '按用户原话记录确认',
    'vs.mjs intent add',
    'vs.mjs budget pre --film <目录>',
    '超上限退出码 2',
    '发带画面的加预算卡',
    '主控只向 BUILD 发 4 种消息',
    ...FOUR_VIDEO_MESSAGES,
  ]) {
    assert.ok(doc.includes(must), `film-cast/SKILL.md 缺少「${must}」`);
  }
});

for (const sentence of [
  '授权内的模型参数、选稿返修和镜头取舍由主控自己定，不报 BUILD。',
  '授权内不向 BUILD 请示。',
  '主控对照每项任务的验收标准逐项核验证据，不达标就返修并复验。',
  '只把需要用户本人看的新版成果送到本人私聊。',
  '一项阻塞不挂起其他项，继续推进不受影响的任务。',
  '派出和入队不算完成，以回执和验收证据为准。',
]) {
  test(`SC4 导演 lead：${sentence}`, () => {
    const lead = readDoc('videoStudio').split('\n### 导演 lead\n')[1]?.split(/\n#{1,3} /)[0] ?? '';
    assert.ok(lead.includes(sentence), `「导演 lead」缺少「${sentence}」`);
  });
}

test('SC1 video-studio/SKILL.md「三方协作规矩」和「主控给 BUILD 发消息」改为三层与 4 种消息', () => {
  const doc = readDoc('videoStudio');
  const collab = doc.split('\n## 三方协作规矩\n')[1]?.split('\n## 状态目录与本机配置\n')[0] ?? '';
  const leadSection = collab.split('\n### 导演 lead\n')[1]?.split('\n### 执行会话\n')[0] ?? '';
  const buildSection = collab.split('\n### BUILD 伙伴\n')[1] ?? '';
  const msgSection = doc.split('\n## 主控给 BUILD 发消息\n')[1] ?? '';

  assert.ok(leadSection.length > 0, 'video-studio/SKILL.md 缺少「### 导演 lead」');
  assert.ok(buildSection.length > 0, 'video-studio/SKILL.md 缺少「### BUILD 伙伴」');
  assert.ok(msgSection.length > 0, 'video-studio/SKILL.md 缺少「## 主控给 BUILD 发消息」');
  assert.equal(doc.includes('备用 Opus 5.6'), false, 'video-studio/SKILL.md 不得写入 Opus 5.6 备用');

  for (const must of [
    '「视频开工」「定角色」「定分镜」',
    '开拍前由主控推进定角色（`film-cast`）和定分镜（`film-board`）',
    '在用户本人私聊送出',
    'vs.mjs intent add',
    'vs.mjs budget pre --film <目录>',
    '发带画面的加预算卡',
    '由主控自己定，不报 BUILD',
  ]) {
    assert.ok(leadSection.includes(must), `video-studio/SKILL.md「导演 lead」缺少「${must}」`);
  }

  for (const must of [
    'BUILD 只开该片视频主控（`video-lead`）、置顶并登记',
    '不亲手推进开拍前工作',
    'BUILD 只在开拍（g0）和成片（g3）两处做方向验收',
    'vs.mjs intent check --film <目录> --gate g0',
    'vs.mjs intent check --film <目录> --gate g3',
    '不判单镜、单图和执行细节',
  ]) {
    assert.ok(buildSection.includes(must), `video-studio/SKILL.md「BUILD 伙伴」缺少「${must}」`);
  }

  for (const must of [
    '主控只向 BUILD 发 4 种消息',
    '其余消息由收件箱退回主控并附四种格式',
    ...FOUR_VIDEO_MESSAGES,
  ]) {
    assert.ok(msgSection.includes(must), `video-studio/SKILL.md「主控给 BUILD 发消息」缺少「${must}」`);
  }
  assert.equal(
    msgSection.includes('仅限改范围签字（video-scope，同批合成一份）、成片终验（video-final）和事故（video-incident）'),
    false,
    'video-studio/SKILL.md 不应再只限 3 种消息',
  );
});

test('SC2 说明引用的 vs.mjs intent check（g0/g3）按说明原样运行合成夹具，退出码与说明一致', (t) => {
  const buildDoc = readDoc('buildAccept');
  const g0Cmd = buildDoc.match(/node skills\/video-studio\/scripts\/vs\.mjs intent check --film <目录> --gate g0/)?.[0];
  const g3Cmd = buildDoc.match(/node skills\/video-studio\/scripts\/vs\.mjs intent check --film <目录> --gate g3/)?.[0];
  assert.ok(g0Cmd, 'build-accept/SKILL.md 必须按原样引用 g0 的 intent check 命令');
  assert.ok(g3Cmd, 'build-accept/SKILL.md 必须按原样引用 g3 的 intent check 命令');

  const dir = mkdtempSync(join(tmpdir(), 'three-tier-intent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const argsFromDoc = (cmd) => cmd.replace('<目录>', dir).split(/\s+/).slice(2);

  // 1. 清单为空：g0 / g3 均退出 2
  const emptyG0 = runVs(argsFromDoc(g0Cmd));
  assert.equal(emptyG0.status, 2, `空清单 g0 应退出 2，实际 ${emptyG0.status}: ${emptyG0.stdout}${emptyG0.stderr}`);
  const emptyG3 = runVs(argsFromDoc(g3Cmd));
  assert.equal(emptyG3.status, 2, `空清单 g3 应退出 2，实际 ${emptyG3.status}: ${emptyG3.stdout}${emptyG3.stderr}`);

  // 2. 登记合成原话后未答复：g0 退出 2
  const add = runVs([
    'intent', 'add', '--film', dir, '--id', 'req-1',
    '--quote', '开场保留三秒静默画面', '--message', 'syn-msg-1', '--at', '2026-01-01T00:00:00Z',
  ]);
  assert.equal(add.status, 0, add.stderr);
  const unanswered = runVs(argsFromDoc(g0Cmd));
  assert.equal(unanswered.status, 2, `未答复时 g0 应退出 2，实际 ${unanswered.status}`);
  assert.match(unanswered.stdout, /req-1/);

  // 3. 补齐片内合成证据文件并答复「已做」：g0 与 g3 均退出 0
  const evidencePath = join(dir, 'board.txt');
  writeFileSync(evidencePath, 'synthetic storyboard frame 1\n', 'utf8');
  const answerDone = runVs([
    'intent', 'answer', '--film', dir, '--id', 'req-1',
    '--status', '已做', '--evidence', 'board.txt', '--at', '2026-01-01T00:01:00Z',
  ]);
  assert.equal(answerDone.status, 0, answerDone.stderr);
  assert.equal(runVs(argsFromDoc(g0Cmd)).status, 0, '答复已做且证据匹配时 g0 应退出 0');
  assert.equal(runVs(argsFromDoc(g3Cmd)).status, 0, '答复已做且证据匹配时 g3 应退出 0');

  // 4. 证据文件改动导致哈希不符：g3 退出 2
  writeFileSync(evidencePath, 'mutated storyboard frame 1\n', 'utf8');
  const mismatch = runVs(argsFromDoc(g3Cmd));
  assert.equal(mismatch.status, 2, `证据哈希不符时 g3 应退出 2，实际 ${mismatch.status}`);

  // 5. 改为「用户改了」带合成原话和消息号：g3 恢复退出 0
  const answerChanged = runVs([
    'intent', 'answer', '--film', dir, '--id', 'req-1',
    '--status', '用户改了', '--quote', '开场直接切入主镜头', '--message', 'syn-msg-2', '--at', '2026-01-01T00:02:00Z',
  ]);
  assert.equal(answerChanged.status, 0, answerChanged.stderr);
  assert.equal(runVs(argsFromDoc(g3Cmd)).status, 0, '用户改了且附原话与消息号时 g3 应退出 0');
});

test('SC2 说明引用的 vs.mjs budget pre 按说明原样运行合成夹具，退出码与说明一致', (t) => {
  const boardDoc = readDoc('filmBoard');
  const castDoc = readDoc('filmCast');
  const preCmd = boardDoc.match(/node skills\/video-studio\/scripts\/vs\.mjs budget pre --film <目录>/)?.[0];
  assert.ok(preCmd, 'film-board/SKILL.md 必须按原样引用 budget pre 命令');
  assert.ok(castDoc.includes(preCmd), 'film-cast/SKILL.md 必须引用同一条 budget pre 命令');

  const dir = mkdtempSync(join(tmpdir(), 'three-tier-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const v1 = join(dir, 'v1');
  mkdirSync(v1, { recursive: true });

  const args = preCmd.replace('<目录>', dir).split(/\s+/).slice(2);

  // 1. 60 条有效唯一合成任务 + 1 条重复任务号 + 1 条明确未受理 → 已用 60、上限 60、退出码 0
  const rows = [];
  for (let i = 1; i <= 60; i += 1) {
    rows.push(JSON.stringify({ task_id: `syn-task-${i}`, accepted: true }));
  }
  rows.push(JSON.stringify({ task_id: 'syn-task-1', accepted: true }));
  rows.push(JSON.stringify({ task_id: 'syn-rejected-1', accepted: false }));
  writeFileSync(join(v1, 'receipts.jsonl'), rows.join('\n') + '\n', 'utf8');

  const within = runVs([...args, '--json']);
  assert.equal(within.status, 0, `未超上限时 budget pre 应退出 0，实际 ${within.status}: ${within.stdout}${within.stderr}`);
  const withinData = JSON.parse(within.stdout);
  assert.equal(withinData.used, 60);
  assert.equal(withinData.limit, 60);
  assert.equal(withinData.remaining, 0);

  // 2. 再加 1 条有效合成任务 → 已用 61 > 60，超上限退出码 2
  rows.push(JSON.stringify({ task_id: 'syn-task-61', accepted: true }));
  writeFileSync(join(v1, 'receipts.jsonl'), rows.join('\n') + '\n', 'utf8');

  const exceeded = runVs(args);
  assert.equal(exceeded.status, 2, `超上限时 budget pre 应退出 2，实际 ${exceeded.status}: ${exceeded.stdout}${exceeded.stderr}`);
});
