import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverCommands } from '../scripts/vs.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VS_SCRIPT = join(REPO_ROOT, 'skills', 'video-studio', 'scripts', 'vs.mjs');
const COMMANDS_DIR = join(REPO_ROOT, 'skills', 'video-studio', 'scripts', 'commands');
const BUILTIN_COMMANDS = new Set(['pause', 'resume', 'rehearse', 'replica']);

const DOC_FILES = {
  filmRoll: join(REPO_ROOT, 'skills', 'film-roll', 'SKILL.md'),
  buildAccept: join(REPO_ROOT, 'skills', 'build-accept', 'SKILL.md'),
  videoStudio: join(REPO_ROOT, 'skills', 'video-studio', 'SKILL.md'),
};

const readDoc = (key) => readFileSync(DOC_FILES[key], 'utf8');

function runVs(args) {
  return spawnSync(process.execPath, [VS_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

function extractVsCommands(text) {
  const names = new Set();
  for (const m of text.matchAll(/vs\.mjs["']?\s+([a-zA-Z][a-zA-Z0-9-]*)/g)) {
    names.add(m[1]);
  }
  return [...names].sort();
}

function extractCommandTableNames(videoStudioDoc) {
  const tableSection = videoStudioDoc.split('\n## 命令总表\n')[1]?.split('\n## ')[0] ?? '';
  assert.ok(tableSection.length > 0, 'video-studio/SKILL.md 缺少「## 命令总表」');
  const names = new Set();
  for (const line of tableSection.split('\n')) {
    if (!line.startsWith('| `')) continue;
    const firstCell = line.split('|')[1] ?? '';
    for (const m of firstCell.matchAll(/`([a-z][a-z0-9.-]*)(?:\s|`|,)/g)) {
      const token = m[1];
      // 跳过独立脚本文件名（如 vs-reconcile.mjs / vs-tick.py）
      if (token.endsWith('.mjs') || token.endsWith('.py')) continue;
      names.add(token);
    }
  }
  return [...names].sort();
}

test('SC1 三份说明不再出现旧口径（四段上限、每段草稿卡不回不升档、主控串行代登记）', () => {
  const bannedPatterns = [
    { label: '一次派最多四个', re: /一次派最多四个/ },
    { label: '同时最多派四段', re: /同时最多派四段/ },
    { label: '每段草稿卡', re: /每段草稿卡/ },
    { label: '单段草稿卡', re: /单段草稿卡/ },
    { label: '不回不升档', re: /不回不升档/ },
    { label: '无回复不升档', re: /无回复不升档/ },
    { label: '自己发草稿卡', re: /自己发草稿卡/ },
    { label: '主控直接向用户送每段草稿', re: /主控直接向用户送每段草稿/ },
    { label: '用户只需确认分段草稿和成片', re: /用户只需确认分段草稿和成片/ },
    { label: '由主控串行登记和去重', re: /由主控串行登记和去重/ },
    { label: '已撤回的 gate verify --shot', re: /gate\s+verify[^\n`]*--shot/ },
    { label: '误把 order remind 写成直接叫醒', re: /order remind[^。\n]*直接叫醒|到期提醒（`vs\.mjs order remind`）按升档单 `owner` 叫醒/ },
  ];

  const hits = [];
  for (const [key, filePath] of Object.entries(DOC_FILES)) {
    const text = readFileSync(filePath, 'utf8');
    for (const { label, re } of bannedPatterns) {
      if (re.test(text)) hits.push(`${key}: ${label}`);
    }
  }
  assert.deepEqual(hits, [], `三份说明仍残留旧口径或已撤回参数：${hits.join('；')}`);
});

test('SC1 三份说明里写到的 vs.mjs 命令名与命令总表全部与 commands/ 及 vs.mjs 实际命令一致', () => {
  const discovered = discoverCommands(COMMANDS_DIR);
  assert.ok(discovered.has('ready'), 'commands/ 目录缺少 ready.mjs');

  const helpRes = runVs(['--help', '--json']);
  assert.equal(helpRes.status, 0, `vs.mjs --help --json 失败：${helpRes.stderr}`);
  const helpJson = JSON.parse(helpRes.stdout);
  const helpCommands = new Set(helpJson.commands.map((c) => c.name));

  for (const name of discovered.keys()) {
    assert.ok(helpCommands.has(name), `vs.mjs --help --json 缺少已发现命令：${name}`);
  }
  for (const builtin of BUILTIN_COMMANDS) {
    assert.ok(helpCommands.has(builtin), `vs.mjs --help --json 缺少内建命令：${builtin}`);
  }

  for (const [key, filePath] of Object.entries(DOC_FILES)) {
    const text = readFileSync(filePath, 'utf8');
    const cited = extractVsCommands(text);
    assert.ok(cited.length > 0, `${key} 应引用至少一条 vs.mjs 命令`);
    assert.ok(cited.includes('ready'), `${key} 应引用 vs.mjs ready 命令`);
    for (const cmd of cited) {
      assert.ok(helpCommands.has(cmd), `${key} 引用了 vs.mjs 不存在的命令：${cmd}`);
      if (!BUILTIN_COMMANDS.has(cmd)) {
        assert.ok(
          discovered.has(cmd) && existsSync(join(COMMANDS_DIR, `${cmd}.mjs`)),
          `${key} 引用的命令 ${cmd} 在 commands/ 目录下没有对应 .mjs 文件`,
        );
      }
    }
  }

  const tableCommands = extractCommandTableNames(readDoc('videoStudio'));
  assert.ok(tableCommands.includes('ready'), 'video-studio/SKILL.md 命令总表必须包含 ready');
  for (const cmd of tableCommands) {
    assert.ok(helpCommands.has(cmd), `video-studio/SKILL.md 命令总表列出不存在的命令：${cmd}`);
    if (!BUILTIN_COMMANDS.has(cmd)) {
      assert.ok(
        discovered.has(cmd) && existsSync(join(COMMANDS_DIR, `${cmd}.mjs`)),
        `video-studio/SKILL.md 命令总表的 ${cmd} 在 commands/ 下不存在`,
      );
    }
  }
});

test('SC1 三份说明新增与更新引用的关键命令与参数在 vs.mjs --help 中真实存在', () => {
  const checks = [
    { cmd: 'ready', mustInclude: ['--film', '--gate g0'] },
    { cmd: 'order', mustInclude: ['order check', '--shot', 'order upgrade', '--owner', 'order remind', '--order', 'order reply'] },
    { cmd: 'egress', mustInclude: ['egress check', '--shot'] },
    { cmd: 'standing', mustInclude: ['standing check', '--shot'] },
    { cmd: 'dispatch', mustInclude: ['qc-b', '--dispatcher', '--shot', '--attempt', '--prompt-file', '--digests'] },
    { cmd: 'qc', mustInclude: ['qc pack', 'qc record', '--self-qc', '--void-request'] },
    { cmd: 'deliver', mustInclude: ['deliver prepare', 'deliver verify'] },
  ];

  for (const { cmd, mustInclude } of checks) {
    const res = runVs([cmd, '--help']);
    assert.equal(res.status, 0, `vs.mjs ${cmd} --help 应退出 0，实际 ${res.status}: ${res.stderr}`);
    const out = `${res.stdout}\n${res.stderr}`;
    for (const token of mustInclude) {
      assert.ok(out.includes(token), `vs.mjs ${cmd} --help 未包含说明引用的参数/子命令：${token}`);
    }
  }
});

test('SC2 film-roll/SKILL.md 第 3 步写明签开拍前跑 ready 退出 0 才签、按段数放开且等待中不占名额、段会话自派自收验片与按镜头指纹', () => {
  const doc = readDoc('filmRoll');
  const step3 = doc.match(/^3\. [^\n]+/m)?.[0] ?? '';
  assert.ok(step3.length > 0, 'film-roll/SKILL.md 缺少第 3 步');

  const intentIdx = step3.indexOf('vs.mjs intent check --film <目录> --gate g0');
  const readyIdx = step3.indexOf('vs.mjs ready --film <目录> --gate g0');
  const signIdx = step3.indexOf('签 g0');
  assert.ok(intentIdx >= 0, 'film-roll 第 3 步缺少 intent check g0');
  assert.ok(readyIdx > intentIdx, 'film-roll 第 3 步 ready 应在 intent check 之后');
  assert.ok(signIdx > readyIdx, 'film-roll 第 3 步 ready 应在签 g0 之前');

  for (const must of [
    '退出码 0 才签',
    '按段数放开',
    '最高 40 段',
    '不占名额',
    '自派自收',
    '固定派单正文',
    'vs.mjs qc-program',
    'vs.mjs qc pack',
    'vs.mjs dispatch qc',
    'dispatch qc-b',
    'vs.mjs dispatch record',
    'vs.mjs qc record --self-qc',
    '模型和运行框架必须均不同',
    '分歧',
    '作废',
    '待人工',
    '交主控裁定',
    'shot_fingerprints',
    '单镜升版只影响本镜',
  ]) {
    assert.ok(step3.includes(must), `film-roll/SKILL.md 第 3 步缺少「${must}」`);
  }
});

test('SC2 film-roll/SKILL.md 第 4 步写明各段自登记下单/收片/升档、全片粗剪一次确认后全片同时升 1080P', () => {
  const doc = readDoc('filmRoll');
  const step4 = doc.match(/^4\. [^\n]+/m)?.[0] ?? '';
  assert.ok(step4.length > 0, 'film-roll/SKILL.md 缺少第 4 步');

  for (const must of [
    '所属分段的已登记制作会话',
    'vs.mjs order add',
    'vs.mjs order collect',
    'vs.mjs order upgrade --owner',
    '自登记',
    'vs.mjs order remind',
    '列出到期应收取的提醒对象',
    '视频对账',
    'import-void',
    '只归主控',
    '480P 草稿',
    'vs.mjs deliver prepare',
    'film_wide: true',
    '全片粗剪',
    '一次确认',
    'vs.mjs order reply',
    '收到「通过」或「要改」任一有效回复后',
    '视频恢复制作',
    '全片同时升 1080P',
    '未被点名的段恢复后直接升 1080P',
    '单独发再确认卡',
  ]) {
    assert.ok(step4.includes(must), `film-roll/SKILL.md 第 4 步缺少「${must}」`);
  }

  const step5 = doc.match(/^5\. [^\n]+/m)?.[0] ?? '';
  assert.ok(step5.includes('全片 480P 粗剪和成片'), 'film-roll 第 5 步应写明用户只需确认全片 480P 粗剪和成片');
});

test('build-accept/SKILL.md 开拍（g0）条写明签前跑 ready 退出 0 才签、不限四段及主控新职责', () => {
  const doc = readDoc('buildAccept');
  const g0Line = doc.split('\n').find((line) => line.includes('**开拍（g0）**')) ?? '';
  assert.ok(g0Line.length > 0, 'build-accept/SKILL.md 缺少开拍（g0）条');

  const intentIdx = g0Line.indexOf('vs.mjs intent check --film <目录> --gate g0');
  const readyIdx = g0Line.indexOf('vs.mjs ready --film <目录> --gate g0');
  const rehearseIdx = g0Line.indexOf('vs.mjs rehearse verify --film <目录>');
  const signIdx = g0Line.indexOf('签 g0');
  assert.ok(intentIdx >= 0 && readyIdx > intentIdx && rehearseIdx > readyIdx && signIdx > rehearseIdx,
    'build-accept 开拍（g0）条顺序应为 intent check → ready → rehearse verify → 签 g0');

  for (const must of [
    '退出码 0 才签',
    '退出码 2 退回主控',
    '按段数放开',
    '最高 40 段',
    '不占名额',
    '自派自收',
    '自登记',
    '全片粗剪确认卡一次确认',
    '全片同时升 1080P',
    '分歧裁定',
    '跨段一致性',
    '分段验收与合成',
    'shot_fingerprints',
  ]) {
    assert.ok(g0Line.includes(must), `build-accept/SKILL.md 开拍（g0）条缺少「${must}」`);
  }
});

test('video-studio/SKILL.md 命令总表含 ready、角色与路由约定写明段会话自派自收验片', () => {
  const doc = readDoc('videoStudio');
  const cmdTable = doc.split('\n## 命令总表\n')[1]?.split('\n## ')[0] ?? '';
  const routing = doc.split('\n## 角色与路由约定\n')[1]?.split('\n## ')[0] ?? '';
  const segment = doc.split('\n## 开拍分段\n')[1]?.split('\n## ')[0] ?? '';

  assert.ok(cmdTable.includes('`ready --film <目录> --gate g0 [--json]`'), '命令总表缺少 ready 行');
  assert.ok(cmdTable.includes('docs/ready.md'), '命令总表 ready 行应链接 docs/ready.md');
  assert.ok(cmdTable.includes('`order upgrade --film <目录> --draft <草稿单号> --order <升档单号> [--owner <会话>] [--json]`'),
    '命令总表缺少 order upgrade --owner');
  assert.ok(cmdTable.includes('`deliver prepare\\|verify`'), '命令总表缺少 deliver prepare|verify');

  for (const must of [
    '段内自派自收验片',
    'vs.mjs qc-program',
    'vs.mjs qc pack',
    'vs.mjs dispatch qc',
    'vs.mjs dispatch qc-b',
    '固定派单正文',
    'vs.mjs dispatch record',
    'vs.mjs qc record --self-qc',
    '模型和运行框架均不同',
    '双路分歧',
    '作废请求',
    '待人工交主控裁定',
  ]) {
    assert.ok(routing.includes(must), `video-studio/SKILL.md「角色与路由约定」缺少「${must}」`);
  }

  for (const must of [
    '全片 480P 粗剪一次确认',
    'order upgrade --owner',
    '升 1080P',
  ]) {
    assert.ok(segment.includes(must), `video-studio/SKILL.md「开拍分段」缺少「${must}」`);
  }
});
