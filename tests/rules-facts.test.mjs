import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = new URL('../', import.meta.url);
const skillDirs = [
  'approve-exec', 'build-accept', 'pr-merge', 'open-issue',
  'thread-to-pr', 'cleanup-branch', 'create-pr', 'pr-progress',
].map((name) => 'skills/' + name);
const ruleDirs = [...skillDirs, 'global-rules', 'claude/rules', 'claude/rules-lib', 'workspace-skeleton', 'templates'];
const obsolete = [
  /(?<![\w.-])routing\.json(?![\w.-])/,
  /以 `m1-max` 上的 `agent-secret`/,
  /要用密钥时 `ssh m4-pro` 后用登录 shell 跑/,
  /agent-secret get\b|取值（`get`/,
  /Syncthing 同步/,
  /`m1-max`\/`m3max` 开发/,
  /\b(?:KEEL(?:_\w+)?|JEV(?:_\w+)?|pstack_start|pr_open|pr_wait|pr_threads|pr_status|pr_ready|report_mergeable|stopped_after_handoff|verify_current_head)\b/i,
  /默认不用\s*opus/i,
  /缺\s*GPT\s*单审/,
  /(?<!\w)(?!290989140\+PraiseZhu@users\.noreply\.github\.com)[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com|example\.(?:com|org|net|invalid)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i,
  /\b(?:todo-lifecycle|memory-zones|ingest-routing|akb-ingest-gate|akb-prefetch-protocol)(?:\.md)?\b/i,
  /\b(?:model-switch|project-ingest|file-ingest|research-ingest)\b|vault排版美化/i,
];
const roles = /第一主力|第二主力|只做交互入口/;

function readRules(dir) {
  return readdirSync(new URL(dir + '/', repo), { withFileTypes: true }).flatMap((entry) => {
    const path = posix.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir.startsWith('skills/') && ['docs', 'evolution'].includes(entry.name)) return [];
      return readRules(path);
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) return [];
    return [{ path, lines: readFileSync(new URL(path, repo), 'utf8').split(/\r?\n/) }];
  });
}

function gateEnums(gate) {
  const result = spawnSync('python3', ['-B', '-c', [
    'import json, runpy, sys',
    'gate = runpy.run_path(sys.argv[1])',
    'print(json.dumps([sorted(gate["STATUSES"]), sorted(gate["LAYERS"])]))',
  ].join('\n'), gate], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [statuses, layers] = JSON.parse(result.stdout);
  assert.ok(statuses.length && layers.length);
  return { statuses, layers };
}

// 按验收字段取值，子任务状态、GitHub issue 状态和 BUILD 裁决各有自己的词表。
const statusField = /(?:状态(?:列|词)\s*(?:填为?|写为?|为|[：:])\s*|状态\s*(?:填为?|写为?|记为|先是|[：:])\s*(?=[「“"])|(?:^\s*(?:-\s*)?|PR\s*|SC\s*|验收项|该项)状态(?:列|词)?\s*(?:填为?|写为?|为|[：:])\s*)/g;
const layerField = /(?:验证[：:]|验证层(?:为|[：（:]))\s*[「“"]?([\p{L}\d_-]+(?:\s*[、/]\s*[\p{L}\d_-]+)*)/gu;

function statusValues(line) {
  const row = line.match(/^\s*\|\s*SC\d+[^|]*\|\s*([^|]+)\|/);
  if (row) return [row[1].trim().replace(/^「|」$/g, '')];
  const values = [];
  for (const match of line.matchAll(statusField)) {
    const field = line.slice(match.index + match[0].length);
    if (field.startsWith('「在 owner/repo#PR号 上验收」')) continue;
    const list = field.split('、证据栏')[0].split(/[，。；（()|]/, 1)[0];
    for (const part of list.split(/\s*[、/]\s*/)) {
      const value = part.match(/^[「“"]?([\p{L}\d_-]+)/u)?.[1];
      if (value) values.push(value);
    }
  }
  return values;
}

function checkFields(files, { statuses, layers }) {
  const errors = [];
  for (const { path, lines } of files) {
    for (const [index, line] of lines.entries()) {
      const plain = line.replace(/`([\p{L}\d_-]+)`/gu, '「$1」');
      const check = (values, allowed) => {
        for (const value of values) {
          if (!allowed.includes(value)) errors.push(path + ':' + (index + 1) + ': ' + value);
        }
      };
      check(statusValues(plain), statuses);
      for (const [, list] of line.replace(/`/g, '').matchAll(layerField)) check(list.split(/\s*[、/]\s*/), layers);
    }
  }
  return errors;
}

test('核心技能引用的验收状态和验证层与 PR 门禁一致', () => {
  const enums = gateEnums(fileURLToPath(new URL('scripts/gates/pr-body.py', repo)));
  assert.deepEqual(checkFields(skillDirs.flatMap(readRules), enums), []);
});

test('技能夹具报出错误行，门禁枚举改名后同步接受新值、拒绝旧值', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-enums-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gate = join(dir, 'pr-body.py');
  const doc = join(dir, 'SKILL.md');
  const scan = () => checkFields([{ path: doc, lines: readFileSync(doc, 'utf8').split('\n') }], gateEnums(gate));
  writeFileSync(gate, 'STATUSES = {"原状态"}\nLAYERS = {"old-layer"}\n');
  writeFileSync(doc, '# SC\n状态列填「新状态」\n验证：new-layer\n');
  assert.deepEqual(scan(), [doc + ':2: 新状态', doc + ':3: new-layer']);
  writeFileSync(gate, 'STATUSES = {"新状态"}\nLAYERS = {"new-layer"}\n');
  assert.deepEqual(scan(), []);
  writeFileSync(doc, '| SC1 验证：old-layer | 原状态 | — |');
  assert.deepEqual(scan(), [doc + ':1: 原状态', doc + ':1: old-layer']);
});

test('rules and templates do not revive retired facts or workflows', () => {
  const failures = [];
  for (const { path, lines } of ruleDirs.flatMap(readRules)) {
    for (const [index, line] of lines.entries()) {
      // 生成台账和旧 PR 的非目标记载退役术语，不是操作指令。
      if (path === 'skills/approve-exec/EVOLUTION.md') continue;
      if (path === 'skills/approve-exec/.pr-intent.md' && line.startsWith('非目标:')) continue;
      for (const pattern of obsolete) {
        const match = line.match(pattern);
        if (match) failures.push(path + ':' + (index + 1) + ': ' + match[0]);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('bwh-la SSH whitelists include the vault read-only tunnel', () => {
  const lines = readFileSync(new URL('global-rules/fleet-topology.md', repo), 'utf8').split(/\r?\n/);
  const whitelists = lines.filter((line) => /SSH 例外仅限|只有上表 `bwh-la` 一行的例外/.test(line));
  assert.equal(whitelists.length, 2);
  for (const line of whitelists) assert.match(line, /`m4-pro` 上的密码箱只读通道/);
});

test('SG-Cindy (cindy-sg-cindy) alone may host panoptes post-merge and nightly test timers, within bounds', () => {
  const lines = readFileSync(new URL('global-rules/fleet-topology.md', repo), 'utf8').split(/\r?\n/);
  const redLine = '**不在** `praise-cloud`、`praise-playstation`、`bwh-la`、`praise-cloud-sg` 或 `cindy-sg-cindy` 上建常驻业务定时任务。';
  const ruleLines = lines.filter((line) => line.includes('**跑自动化与守护伙伴**'));
  assert.equal(ruleLines.length, 1);
  const [rule] = ruleLines;
  assert.ok(rule.includes(redLine), '五台机器的定时红线原文必须保留');
  const exception = rule.slice(rule.indexOf(redLine) + redLine.length);
  for (const must of [
    '唯一例外',
    '`cindy-sg-cindy`（`SG-Cindy`）后续承接 panoptes 合并后测试与夜间测试的定时（补漏、夜间、代码自动更新三条）',
    '只测新仓 `xindong/cindy-mivo-plugin`',
    '一次只跑一个测试',
    '和 `:99` 手测错开',
    '模型只用国模白名单 `deepseek/deepseek-flash:discount`',
    '`cindy-sg-cindy` 上其他业务定时仍不建',
    '`praise-cloud`、`praise-playstation`、`bwh-la`、`praise-cloud-sg` 均无常驻业务定时例外',
  ]) assert.ok(exception.includes(must), `例外缺少「${must}」`);

  const row = (host) => lines.find((line) => line.startsWith('| **`' + host + '`**'));
  assert.equal(row('cindy-cloud'), undefined, '退役节点 cindy-cloud 不应再出现在活跃节点表中');
  assert.match(row('praise-cloud'), /`US-Google`/);
  assert.match(row('praise-cloud'), /\*\*严禁\*\*派发任何 PR 测试/);
  assert.match(row('praise-cloud'), /严禁挂常驻业务定时任务/);
  assert.match(row('praise-cloud'), /严禁[^\n|]*`xd` 国模/);
  assert.match(row('bwh-la'), /`US-Linux`/);
  assert.match(row('bwh-la'), /仍\*\*严禁\*\*派发测试、`xd` 国模、重型构建、无头浏览器矩阵、Orca Worker、业务定时任务或非授权业务 SSH/);
  assert.doesNotMatch(row('bwh-la'), /Devin/, 'bwh-la 不应保留已删的 Devin 独占描述');
  assert.match(row('praise-cloud-sg'), /`SG-Google`/);
  assert.match(row('praise-cloud-sg'), /跑 Cindy AI（`xd`）国模/);
  assert.doesNotMatch(row('praise-cloud-sg'), /放行的非 Claude 模型|visionVerified/, 'SG-Google xd 规则不得混入非国模/visionVerified 放行');
  assert.match(row('praise-cloud-sg'), /严禁挂常驻业务定时任务/);
  assert.match(row('praise-cloud-sg'), /严禁[^\n|]*Claude/);
  for (const host of ['praise-cloud', 'bwh-la', 'praise-playstation', 'praise-cloud-sg']) {
    assert.doesNotMatch(row(host), /panoptes|合并后测试|夜间测试/, `${host} 不得出现测试定时放行`);
  }
  assert.match(row('cindy-sg-cindy'), /`SG-Cindy`/);
  assert.match(row('cindy-sg-cindy'), /只跑 Cindy AI（`xd`）国模白名单（`domesticOnly`）/);
  assert.match(row('cindy-sg-cindy'), /panoptes 合并后测试与夜间测试/);
  assert.match(row('cindy-sg-cindy'), /严禁非国产模型/);
  assert.match(row('cindy-sg-cindy'), /严禁[^\n|]*Claude[^\n|]*Antigravity/);
  assert.doesNotMatch(row('cindy-sg-cindy'), /放行的非 Claude 模型|visionVerified/, 'SG-Cindy 不得放行非国模或混入 visionVerified');
});

test('fleet-topology and testing-standard both record grokbot-box and cindy-cloud retirement and SG-Cindy / SG-Google test hosts', () => {
  const hostSentences = {
    'global-rules/fleet-topology.md': [
      '`SG-Cindy`（`cindy-sg-cindy`）',
      '`SG-Google`（`praise-cloud-sg`）',
      '`SG-Cindy`（`cindy-sg-cindy`）与 `SG-Google`（`praise-cloud-sg`）只放 `praise-handtest`',
      '`cindy-sg-cindy`（`SG-Cindy`）后续承接 panoptes 合并后测试与夜间测试的定时',
    ],
    'global-rules/testing-standard.md': [
      '`SG-Cindy`（`cindy-sg-cindy`）',
      '`SG-Google`（`praise-cloud-sg`）',
      '严禁派往 `US-Google`（`praise-cloud`）或 `US-Linux`（`bwh-la`）',
      '`US-Google`（`praise-cloud`）与 `US-Linux`（`bwh-la`）严禁跑测试',
      'panoptes 的合并后测试（补漏）与夜间测试后续改由 `SG-Cindy`（`cindy-sg-cindy`）承接',
    ],
  };
  for (const [path, sentences] of Object.entries(hostSentences)) {
    const text = readFileSync(new URL(path, repo), 'utf8');
    assert.match(text, /grokbot-box[^\n。]*已于\s*(?:\*\*)?2026-12-09(?:\*\*)?\s*退役/, `${path} 缺 grokbot-box 退役说明`);
    assert.match(text, /cindy-cloud[^\n。]*已于\s*(?:\*\*)?2026-12-15(?:\*\*)?\s*离线退役/, `${path} 缺 cindy-cloud 退役说明`);
    for (const sentence of sentences) assert.ok(text.includes(sentence), `${path} 缺测试机位置「${sentence}」`);
    assert.ok(text.includes('只测新仓 `xindong/cindy-mivo-plugin`'), `${path} 缺只测新仓`);
    assert.ok(text.includes('`deepseek/deepseek-flash:discount`'), `${path} 缺白名单模型`);
  }
  const testingText = readFileSync(new URL('global-rules/testing-standard.md', repo), 'utf8');
  const sec5 = testingText.slice(testingText.indexOf('## 五、电脑操控手测'));
  assert.match(sec5, /`SG-Cindy`（`cindy-sg-cindy`）只许 Cindy AI（`xd`）国模白名单（`domesticOnly`，严禁 Claude、Antigravity 与非国模）/);
  assert.doesNotMatch(sec5, /放行的非 Claude 模型|visionVerified/, 'testing-standard.md 第五节 SG-Cindy 护栏不得放行非国模');
});

test('device role keywords appear only in fleet-topology and one CLAUDE summary', () => {
  const matches = [];
  for (const { path, lines } of ruleDirs.flatMap(readRules)) {
    if (path === 'global-rules/fleet-topology.md') continue;
    // 生成文件：逐字拷贝 CLAUDE.md，一致性由 sync/build-codex-agents.test.mjs 保证，不算第二处说法。
    if (path === 'global-rules/codex-AGENTS.md') continue;
    for (const line of lines) {
      const keywords = Array.from(line.matchAll(new RegExp(roles, 'g')), ([word]) => word);
      if (keywords.length) matches.push({ path, keywords });
    }
  }
  assert.deepEqual(matches, [{
    path: 'global-rules/CLAUDE.md',
    keywords: ['只做交互入口', '第一主力', '第二主力'],
  }]);
});

test('global-rules check-pr-body.sh --stage open includes both PR and issue args', () => {
  const hits = [];
  const failures = [];
  for (const { path, lines } of readRules('global-rules')) {
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(/check-pr-body\.sh --stage open([^\n`]*)/g)) {
        hits.push(path + ':' + (index + 1));
        if (!/^ <[^>]+> <[^>]+#[^>]+>/.test(match[1])) {
          failures.push(path + ':' + (index + 1) + ': ' + match[0]);
        }
      }
    }
  }
  assert.ok(hits.length > 0, 'expected at least one check-pr-body.sh --stage open reference in global-rules');
  assert.deepEqual(failures, []);
});

test('env-pitfalls records that deny-read rules do not protect secrets in Cindy sessions', () => {
  const lines = readFileSync(new URL('claude/rules-lib/env-pitfalls.md', repo), 'utf8').split(/\r?\n/);
  const entries = lines.filter((line) => line.includes('PraiseZhu/ai-workspace#146'));
  assert.equal(entries.length, 1, 'env-pitfalls.md 应有且只有一条 #146 说明');
  const [entry] = entries;
  for (const must of [
    '`Read(**/.env)`',
    '只管 Claude Code 自带的工具',
    '`cindy_exec`',
    '完全访问档（`bypassPermissions`）下整段跳过',
    '不含 `<vault-path>`',
    'https://github.com/makecindy/cindy/issues/17331',
    '不用 Read、`cat`、`grep`、`sed`',
    '`.env`',
    '只走 `agent-secret run`',
  ]) assert.ok(entry.includes(must), `#146 说明缺少「${must}」`);
});

test('global rules register secret catalog entries via agent-secret catalog-put and forbid unlocking the vault', () => {
  const rules = readFileSync(new URL('global-rules/CLAUDE.md', repo), 'utf8');
  assert.ok(!rules.includes('先在 catalog 登记'), 'global-rules/CLAUDE.md 仍让 agent 手改 catalog 登记');
  for (const must of [
    'agent-secret catalog-put <名字> --from-file <yaml>',
    '不对密码箱文件和文件夹用 chflags 解锁',
    '存值、改值、改目录说明只走 `agent-secret`',
    '维护要解锁时找用户',
  ]) assert.ok(rules.includes(must), `global-rules/CLAUDE.md 缺少「${must}」`);
});

test('Cindy memory protocol is present in all runtime entries and Codex additions stay host-neutral', () => {
  const entries = ['global-rules/CLAUDE.md', 'global-rules/codex-AGENTS.md', 'global-rules/pi-AGENTS.md'];
  for (const rel of entries) {
    const text = readFileSync(new URL(rel, repo), 'utf8');
    assert.match(text, /Cindy 记忆与工作台共享/);
    assert.match(text, /cindy_memory/);
    assert.match(text, /memory 不可用或读取失败/);
    assert.match(text, /停止依赖 memory 的后续动作并报告失败/);
    assert.match(text, /任务完全不依赖 memory 时，明确标注未加载后再继续/);
    assert.match(text, /不能静默假定已继承/);
    assert.match(text, /被动便签/);
    assert.match(text, /多步骤进度.*不用 memory 代替状态机/);
    assert.match(text, /用户明确形成稳定、跨会话仍有价值的决定或纠正时，再写回/, `${rel} 写回时机须与其他入口一致`);
    assert.doesNotMatch(text, /动作完成后，只有明确稳定/, `${rel} 不得把写回推迟到动作完成后`);
  }

  const codex = readFileSync(new URL('global-rules/codex-AGENTS.md', repo), 'utf8');
  const memoryStart = codex.indexOf('### Cindy 记忆与工作台共享');
  const memoryEnd = codex.indexOf('\n## ', memoryStart);
  const memorySection = codex.slice(memoryStart, memoryEnd === -1 ? codex.length : memoryEnd);
  assert.ok(memoryStart >= 0, 'Codex memory section must be present');
  // 生成后 Codex 习惯在 codex/codex-only.md「Codex 执行习惯」，编号习惯的最后一条是第 4 条「阶段交接带来源」。
  const habitsEnd = codex.indexOf('\n4. **阶段交接带来源');
  assert.ok(habitsEnd >= 0, 'Codex numbered habits must be present');
  assert.ok(memoryStart > habitsEnd, 'Codex memory section must follow the numbered global habits');
  assert.doesNotMatch(memorySection, /\/Users\/praise/);
  assert.match(memorySection, /\$\{CODEX_HOME:-\$HOME\/\.codex\}\/skills/);
});

test('sessions.md enforces project binding for auto-created sessions and Orca Workers plus lead auto-pin', () => {
  const sessions = readFileSync(new URL('../claude/rules-lib/sessions.md', import.meta.url), 'utf8');
  for (const must of [
    '自动新建的会话与 Worker 必须归到目标仓项目',
    '用户自己手动建的会话不动',
    '显式传 `project_path`',
    '核对回执里的 `project_path` 与请求一致',
    '先归档再重派',
    'Orca Worker（`create_worker` / `create_workers`）',
    '无论同电脑还是跨电脑（`execution_device_id`），也无论 lead 自己是否在项目里',
    '显式传 `working_dir` 为目标仓在 Worker 所在电脑上已登记的项目目录',
    'list_projects({ device: execution_device_id })',
    'archive_sessions',
    'status="archived"',
    'lead 自动置顶',
    'pin_sessions',
    'get_task_digest',
    'unpin_sessions',
  ]) {
    assert.ok(sessions.includes(must), `claude/rules-lib/sessions.md 缺少「${must}」`);
  }
});

test('real-device-check.md documents all 6 steps plus uninstall and all entry points point to it without legacy contradictions (#248)', () => {
  const realCheck = readFileSync(new URL('global-rules/real-device-check.md', repo), 'utf8');
  for (const must of [
    '第 1 步：何时启用',
    '第 2 步：出测试包',
    '第 3 步：安装到测试机',
    '第 4 步：按清单逐项截图并存界面结构',
    '第 5 步：三层比对与随 PR 演示发布对照页',
    '第 6 步：结果写入 PR 正文与交接',
    '合并后卸载测试包',
    'skills/qa-hifi-demo/scripts/test-pack.mjs',
    'skills/qa-hifi-demo/scripts/real-compare.mjs',
    'list_machines',
    'ghost_forge_install',
    '权限清单',
    '形态清单',
    '流程清单',
    '只留插件区域',
    'pr-demos.mjs',
    'sites_publish_plan',
    'sites_static_deploy',
    'real/result.json',
    'real/index.html',
    '证据：自动',
    '请人看',
    '证据：看画面',
    '人工手测',
    'ghost_plugin_uninstall',
    'MUTATION_CANCELLED',
    '先在根目录放置入口 `index.html`',
    '脱敏后的 `test-pack.mjs` 输出 JSON',
  ]) {
    assert.ok(realCheck.includes(must), `global-rules/real-device-check.md 缺少「${must}」`);
  }

  const testingStandard = readFileSync(new URL('global-rules/testing-standard.md', repo), 'utf8');
  const sec2 = testingStandard.slice(
    testingStandard.indexOf('## 二、测试用例七要素契约'),
    testingStandard.indexOf('## 三、自动化测试编写'),
  );
  const sec5 = testingStandard.slice(testingStandard.indexOf('## 五、电脑操控手测'));
  assert.ok(sec2.includes('global-rules/real-device-check.md'), 'testing-standard.md 第二节缺少 real-device-check.md 指针');
  assert.ok(sec5.includes('global-rules/real-device-check.md'), 'testing-standard.md 第五节缺少 real-device-check.md 指针');

  const approveExec = readFileSync(new URL('skills/approve-exec/SKILL.md', repo), 'utf8');
  const markScStart = approveExec.indexOf('**勾选子 issue 验收项。**');
  const markScEnd = approveExec.indexOf('**收到修复要求。**', markScStart);
  const markSc = approveExec.slice(markScStart, markScEnd);
  for (const must of ['global-rules/real-device-check.md', '对照页地址', '测试包路径']) {
    assert.ok(markSc.includes(must), `skills/approve-exec/SKILL.md 交接段缺少「${must}」`);
  }
  assert.equal(approveExec.includes('只有代测也做不到时才在交接评论里标'), false, 'SKILL.md 不得保留旧句');
  assert.equal(approveExec.includes('只有判据要人看画面的真机项和 `paid` 层才走人工验收'), false, 'SKILL.md 第 2 步不得保留旧分流句');

  const ownerProtocol = readFileSync(new URL('skills/approve-exec/references/owner-protocol.md', repo), 'utf8');
  assert.ok(ownerProtocol.includes('global-rules/real-device-check.md'), 'owner-protocol.md 缺少 real-device-check.md 指针');
  assert.equal(ownerProtocol.includes('标了「证据：看画面」的真机项和 `paid` 层照旧留给用户'), false, 'owner-protocol.md 不得保留旧句');

  const threadSkill = readFileSync(new URL('skills/thread-to-pr/SKILL.md', repo), 'utf8');
  assert.ok(threadSkill.includes('global-rules/real-device-check.md'), 'thread-to-pr/SKILL.md 准备段缺少 real-device-check.md 指针');

  const threadPr = readFileSync(new URL('skills/thread-to-pr/pr.md', repo), 'utf8');
  const followUp = threadPr.slice(threadPr.indexOf('## 6. 跟进轮'));
  for (const must of ['global-rules/real-device-check.md', '对照页地址', 'test-pack.mjs']) {
    assert.ok(followUp.includes(must), `skills/thread-to-pr/pr.md 跟进段缺少「${must}」`);
  }
});

test('real-device flow runs before merge, asks before install outside approve-exec, and drops stale wording (#248 review)', () => {
  const read = (p) => readFileSync(new URL(p, repo), 'utf8');
  const realCheck = read('global-rules/real-device-check.md');
  for (const must of [
    '一律在合并前做完第 2–5 步',
    '准备段不做',
    '先问用户当次确认',
    '没有批准执行授权的会话先问',
    '跨机路由限制',
    'orca-model-routing-detail.md` 第 6 条',
  ]) {
    assert.ok(realCheck.includes(must), `global-rules/real-device-check.md 缺少「${must}」`);
  }
  assert.equal(realCheck.includes('在 PR 准备/跟进阶段完成第 2–6 步'), false, 'real-device-check.md 不得让准备段出测试包');
  assert.equal(realCheck.includes('由 lead 在交接给 BUILD 前按本流程补齐再交接'), false, 'real-device-check.md 不得让 lead 合并后补跑');

  const threadSkill = read('skills/thread-to-pr/SKILL.md');
  for (const must of [
    '准备段不出测试包、不触发装包、推送或部署',
    '把该项状态记为「待验证」，证据栏写明 PR 开出后在 `pr.md` 跟进段按 `global-rules/real-device-check.md` 交付测试包与对照页',
    '「待验证」（仅限准备段尚无 PR 号的界面档真机项',
  ]) {
    assert.ok(threadSkill.includes(must), `thread-to-pr/SKILL.md 缺少「${must}」`);
  }
  const threadPr = read('skills/thread-to-pr/pr.md');
  for (const must of [
    '装包和操控测试机前先问用户当次确认',
    'BUILD 分派的执行会话默认不得装包或操控测试机：只有派单明确带「批准执行」或覆盖该仓的看板常设授权时才装包、操控测试机',
    '否则须经 BUILD 作为「需要拍板」请用户当次确认，未确认不装、不操控，该项标「人工手测」并附脱敏后的测试包 JSON',
  ]) {
    assert.ok(threadPr.includes(must), `thread-to-pr/pr.md 缺少「${must}」`);
  }

  const approveExec = read('skills/approve-exec/SKILL.md');
  assert.ok(approveExec.includes('交接时 lead 只核对证据在不在，缺了打回执行会话补齐，不自己补跑'), 'approve-exec/SKILL.md 须写明 lead 交接只核对不补跑');

  const ownerProtocol = read('skills/approve-exec/references/owner-protocol.md');
  assert.ok(ownerProtocol.includes('**合并前、清工作树前**'), 'owner-protocol.md 须写明真机比对在合并前做完');

  const childTemplate = read('templates/task/task-issue-child.md');
  assert.ok(childTemplate.includes('global-rules/real-device-check.md'), 'task-issue-child.md 须指向 real-device-check.md');
  const buildAccept = read('skills/build-accept/SKILL.md');
  assert.ok(buildAccept.includes('global-rules/real-device-check.md') && buildAccept.includes('status: "review"'), 'build-accept/SKILL.md 须对齐界面档三层比对「请人看」规则');

  for (const [p, stale] of [
    ['skills/thread-to-pr/pr.md', 'BUILD 分派的执行会话按派单授权执行'],
    ['skills/thread-to-pr/SKILL.md', '把该项记为待真机验证'],
    ['skills/approve-exec/SKILL.md', '真机自动证据代测'],
    ['skills/approve-exec/references/owner-protocol.md', '真机自动证据代测'],
    ['skills/approve-exec/references/owner-protocol.md', '及未测真机项验证（界面档按'],
    ['skills/thread-to-pr/ui-evidence.md', '总站只放交互档的 demo。'],
    ['skills/qa-hifi-demo/SKILL.md', '总站只放交互档的 demo。'],
    ['global-rules/task-issue-detail.md', '判据属于看画面）和 `paid` 层才留给用户确认'],
    ['skills/spec/SKILL.md', '只有判据要人看画面的真机项和 paid 层才找用户'],
    ['skills/open-issue/SKILL.md', '只有判据要人看画面的真机项和 `paid` 层才交用户确认'],
    ['templates/task/task-issue-parent.md', '只有「看画面」的项和 paid 层等用户确认'],
    ['templates/task/task-issue-child.md', '验收方按证据判、不找用户；要人眼判断外观'],
    ['skills/build-accept/SKILL.md', '只有判据要人看画面的真机项和 `paid` 层记为待人工手测'],
  ]) {
    assert.equal(read(p).includes(stale), false, `${p} 不得保留旧句「${stale}」`);
  }

  const exampleBody = read('templates/task/examples/pr-body-example.md');
  const dir = mkdtempSync(join(tmpdir(), 'rules-facts-pr-body-'));
  try {
    const validPath = join(dir, 'open-valid.md');
    const invalidPath = join(dir, 'open-invalid.md');
    writeFileSync(
      validPath,
      exampleBody.replace('| 人工手测 | — |', '| 待验证 | PR 开出后按 `global-rules/real-device-check.md` 交付测试包与对照页 |'),
      'utf8',
    );
    writeFileSync(
      invalidPath,
      exampleBody.replace('| 人工手测 | — |', '| 待真机验证 | — |'),
      'utf8',
    );
    const runCheck = (bodyPath) => spawnSync(
      'python3',
      ['scripts/gates/pr-body.py', 'check', '--stage', 'open', bodyPath, 'example-org/demo-app#12', '--issue-file', 'templates/task/examples/task-issue-example.md'],
      { cwd: fileURLToPath(repo), encoding: 'utf8' },
    );
    const ok = runCheck(validPath);
    assert.ifError(ok.error);
    assert.equal(ok.status, 0, `open 档含「待验证」须退出码 0，实际 ${ok.status}：${ok.stderr}`);
    const bad = runCheck(invalidPath);
    assert.ifError(bad.error);
    assert.equal(bad.status, 1, `open 档含非法状态「待真机验证」须退出码 1，实际 ${bad.status}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('orca-model-routing keeps ops schedules off high-tier models (#351)', () => {
  const routing = readFileSync(new URL('claude/rules/orca-model-routing.md', repo), 'utf8');
  const clause = routing.split(/\r?\n/).find((line) => line.includes('运维定时档位红线'));
  assert.ok(clause, 'missing ops schedule tier clause in claude/rules/orca-model-routing.md');
  for (const marker of ['巡检', '归档', '记忆整理', '只读检查', '轻量国产模型', '`medium`',
    '无状态短会话', '不继承全局 `max`', '`praise-decide`', '`praise-write-*`', '高档订阅模型',
    '`praise-review` / `praise-review-deep`', '独立审查链路', '`sync/model-groups.routes.json`']) {
    assert.ok(clause.includes(marker), 'ops schedule clause missing: ' + marker);
  }
  assert.match(clause, /禁止走 `praise-decide`/);
  assert.match(clause, /禁止直连[^。；]*高档订阅模型/);
});

test('orca-model-routing locks praise-review-light boundary and zero-accuracy-loss red line (#354)', () => {
  const routing = readFileSync(new URL('claude/rules/orca-model-routing.md', repo), 'utf8');
  assert.match(routing, /\| reviewer：轻审[^|]*\| `praise-review-light`[^|]*\|/);
  assert.match(routing, /\| reviewer：日常审查 \| `praise-review` \|/);
  assert.match(routing, /\| reviewer：高风险审查[^|]*\| `praise-review-deep` \|/);

  const clause = routing.split(/\r?\n/).find((line) => line.includes('准确度零下降红线与轻审边界'));
  assert.ok(clause, 'missing zero-accuracy-loss & light review boundary clause in claude/rules/orca-model-routing.md');
  assert.match(clause, /^12\. \*\*准确度零下降红线与轻审边界\*\*/);
  for (const marker of [
    '`praise-review-light`',
    '零运行时风险',
    '可执行源码',
    '`SKILL.md`',
    '`sync/**`',
    '`praise-review`',
    '`praise-review-deep`',
    '只能升不能降',
    '`praise-write-ui`',
    '`praise-write-logic`',
    '`praise-small-ui`',
    '`praise-small-logic`',
    '`praise-im`',
    '`xhigh`',
    '绝不降档',
    '`praise-decide`',
    '`high`',
  ]) {
    assert.ok(clause.includes(marker), 'light-review/red-line clause missing: ' + marker);
  }
  assert.ok(clause.includes('`praise-decide` 默认 `xhigh`（其中 Opus 来源 `high`）'), 'clause 12 must document praise-decide xhigh/Opus high tier');
  const codex = readFileSync(new URL('global-rules/codex-AGENTS.md', repo), 'utf8');
  const claudeDoc = readFileSync(new URL('global-rules/CLAUDE.md', repo), 'utf8');
  assert.ok(clause.includes('主力不可用时，标准审和深审均认可本路由配置的兜底候选（2026-12-26 用户定），主力仍守原档位。'));
  assert.ok(codex.includes(clause), 'global-rules/codex-AGENTS.md must stay synced with clause 12');
  for (const doc of [routing, codex]) {
    for (const id of ['praise-build', 'praise-decide', 'praise-write-logic', '-agy']) assert.ok(doc.includes(id));
  }
  for (const doc of [routing, codex, claudeDoc]) {
    assert.match(doc, /Claude（仅限 Opus 5\.5）只给 BUILD 主会话（`praise-build`）和 PR lead（`praise-decide`）用/);
    assert.match(doc, /Opus 5\.6 禁任 BUILD、主控、导演、调度、独立审查与终验/);
    assert.doesNotMatch(doc, /Claude 只给 BUILD 主会话和 lead（`praise-decide`、`video-lead`）用/);
    assert.doesNotMatch(doc, /PC Opus 提前/);
    assert.doesNotMatch(doc, /Cindy AI 只用国模|Cindy AI（`xd`）只用国模/);
  }
  const fleet = readFileSync(new URL('global-rules/fleet-topology.md', repo), 'utf8');
  assert.doesNotMatch(fleet, /Cindy AI 只用国模|Cindy AI（`xd`）只用国模/);
  for (const doc of [claudeDoc, fleet]) {
    for (const marker of ['`visionVerified`', '`SG-Google`', '`praise-cloud-sg`', '`SG-Cindy`', '`cindy-sg-cindy`', '`US-Google`', '`US-Linux`']) {
      assert.ok(doc.includes(marker), `missing two-layer / four-cloud marker: ${marker}`);
    }
  }
  for (const gateway of ['praise-cloud', 'bwh-la', 'praise-playstation']) {
    const row = fleet.split('\n').find((line) => line.startsWith('| **`' + gateway + '`'));
    assert.match(row, gateway === 'praise-playstation'
      ? /所有 PR 总单走 `praise-decide`.*Opus 5\.5 high（合并池）→ PC Neon xhigh → 谷歌订阅 Opus 5\.5 high/
      : gateway === 'bwh-la' ? /不接 BUILD、测试与 xd/ : /仅供 BUILD 主会话与 `praise-decide` lead/);
  }
});

test('all active claude/agents/*.md frontmatter parses cleanly with Python yaml.safe_load (#363)', () => {
  const res = spawnSync(
    'python3',
    [
      '-c',
      [
        'import sys, yaml',
        'from pathlib import Path',
        'files = sorted(Path("claude/agents").glob("*.md"))',
        'assert files, "No active agent files found"',
        'errors = []',
        'for p in files:',
        '    text = p.read_text(encoding="utf-8")',
        '    if not text.startswith("---\\n"):',
        '        errors.append(f"{p}: missing frontmatter")',
        '        continue',
        '    parts = text.split("---", 2)',
        '    if len(parts) < 3:',
        '        errors.append(f"{p}: unclosed frontmatter")',
        '        continue',
        '    try:',
        '        data = yaml.safe_load(parts[1])',
        '        assert isinstance(data, dict) and data.get("name") and data.get("description"), "missing name/description"',
        '    except Exception as exc:',
        '        errors.append(f"{p}: {exc}")',
        'if errors:',
        '    print("\\n".join(errors), file=sys.stderr)',
        '    sys.exit(1)',
        'print(f"ok: {len(files)} agents")',
      ].join('\n'),
    ],
    { cwd: fileURLToPath(repo), encoding: 'utf8' },
  );
  assert.ifError(res.error);
  assert.equal(res.status, 0, `agent frontmatter YAML check failed:\n${res.stderr}`);
  assert.match(res.stdout, /ok: \d+ agents/);
});

test('总单决策表固定六列，便于按编号核对产品决定', () => {
  const template = readFileSync(new URL('templates/task/task-issue-parent.md', repo), 'utf8');
  assert.match(template, /^## 决策\s+\| 编号 \| 日期 \| 决策 \| 类型 \| 谁定 \| 依据 \|\s+\|(?:---\|){6}$/m);
});

test('Codex rules drop retired claude-mem, manual regen mantra, and move video-* routing details to video-studio SKILL.md (#419)', () => {
  const mem = readFileSync(new URL('claude/rules/memory-channel.md', repo), 'utf8');
  assert.equal(mem.includes('claude-mem'), false, 'memory-channel.md must not retain retired claude-mem wording');

  const claudeMd = readFileSync(new URL('global-rules/CLAUDE.md', repo), 'utf8');
  assert.equal(claudeMd.includes('node sync/build-codex-agents.mjs --write'), false, 'CLAUDE.md must not retain manual build-codex-agents --write mantra');

  const codex = readFileSync(new URL('global-rules/codex-AGENTS.md', repo), 'utf8');
  assert.equal(codex.includes('## Claude 专属'), false, 'codex-AGENTS.md must exclude ## Claude 专属');
  assert.equal(codex.includes('claude-mem'), false, 'codex-AGENTS.md must not contain retired claude-mem');

  const routing = readFileSync(new URL('claude/rules/orca-model-routing.md', repo), 'utf8');
  const videoClause = routing.split(/\r?\n/).find((line) => line.startsWith('4. '));
  assert.ok(videoClause, 'orca-model-routing.md must retain clause 4 pointer');
  assert.ok(videoClause.includes('skills/video-studio/SKILL.md'), 'clause 4 must point to skills/video-studio/SKILL.md');
  assert.equal(videoClause.includes('video-qc-b'), false, 'video-* details must be moved out of orca-model-routing.md');

  const videoSkill = readFileSync(new URL('skills/video-studio/SKILL.md', repo), 'utf8');
  for (const detail of [
    'sync/video-routes.json',
    '仅装 M4 PRO',
    '不与 PR 路由混用',
    'video-director',
    'video-story',
    'video-art',
    'video-make',
    'video-qc',
    'video-qc-b',
    '与 `video-qc` 均过才算过',
    'video-tweak',
    '视频工坊自身代码改走 PR',
    '代码执行会话不兼任',
    'vs.mjs dispatch',
    'dispatch record',
    '未列活停下问',
    '不借 `praise-*`',
  ]) {
    assert.ok(videoSkill.includes(detail), `skills/video-studio/SKILL.md missing moved video-* detail: ${detail}`);
  }
});

test('真机代看与自看例外在模板、交接和验收中一致', () => {
  for (const file of [
    'global-rules/real-device-check.md', 'global-rules/testing-standard.md', 'global-rules/task-issue-detail.md',
    'templates/task/task-issue-parent.md', 'templates/task/task-issue-child.md',
    'skills/build-accept/SKILL.md', 'skills/approve-exec/references/operations.md',
  ]) {
    const source = readFileSync(new URL(file, repo), 'utf8');
    for (const word of ['Opus 5.5', '校准', '人工确认', 'Muse', '我自己看', '请人看']) assert.ok(source.includes(word), file + ' 缺 ' + word);
    if (!file.endsWith('real-device-check.md')) assert.match(source, /演练步骤.*后台观察/, file);
  }
});

test('总单主控禁用 GPT，独立逻辑单可用 GPT', () => {
  for (const file of ['claude/rules/orca-model-routing.md', 'global-rules/fleet-topology.md']) {
    const rules = readFileSync(new URL(file, repo), 'utf8');
    assert.match(rules, /GPT 禁当 `praise-decide` 的 PR 总单主控。独立逻辑单走 `praise-write-logic`，可用 GPT/, file);
  }
});

test('开单只交 BUILD，保留总单 lead 对子单的验收职责', () => {
  const doc = file => readFileSync(new URL(file, repo), 'utf8');
  for (const file of ['claude/rules-lib/pr-discipline.md', 'claude/rules-lib/sessions.md',
    'global-rules/task-issue-detail.md', 'skills/open-issue/SKILL.md']) {
    assert.doesNotMatch(doc(file), /独立单主控|常驻主控|independent_lead|独立单的收件人/, file);
  }
  for (const name of ['approve-exec', 'open-issue']) {
    assert.match(doc(`skills/${name}/SKILL.md`), /开了 issue 的任务只由 BUILD 按批准执行派发。其他会话.*交 BUILD 后停止，不自派/, name);
  }
  const approval = doc('skills/approve-exec/SKILL.md');
  assert.match(approval, /## ⓪ issue 入口\s+[^\n]*既不是 BUILD 主会话，也不是该单章程里的 `lead_session`.*交 BUILD 后停止，不开工/);
  assert.match(approval, /总 issue 模式的执行会话向章程中的 `lead_session` 汇报/);
  assert.match(doc('global-rules/task-issue-detail.md'), /子 issue 的验收项由 lead 合并后勾掉自己验证过的项；总 issue 的验收项由 BUILD 验收时勾/);
  assert.doesNotMatch(doc('skills/open-issue/SKILL.md'), /批准执行 <o>\/<r>#/);
});

test('各工作入口都将已开 issue 交 BUILD，个人会话仅续办存量 PR', () => {
  for (const name of ['orca-fanout', 'thread-to-pr', 'create-pr', 'agy-swarm', 'agy-teamwork', 'goal']) {
    const doc = readFileSync(new URL(`skills/${name}/SKILL.md`, repo), 'utf8');
    assert.match(doc.split('\n---')[0], /description:.*(?:\n  .*)?开了 issue 交 BUILD/, name);
    assert.doesNotMatch(doc, /一个 issue 开一个独立 Cindy 会话|补齐准备包直接提交开 PR|推进继续走 `approve-exec`|→ `approve-exec`/, name);
  }
  const device = readFileSync(new URL('global-rules/real-device-check.md', repo), 'utf8');
  assert.match(device, /开了 issue 交 BUILD/);
  assert.doesNotMatch(device, /用户自己会话推进 PR/);
});

test('#691 共享规则与生成产物一致写明 Opus 5.6 禁任主控/审查/终验且禁碰工作台与已有 Skill', () => {
  const restricted = readFileSync(new URL('claude/rules/restricted-executor.md', repo), 'utf8');
  const routing = readFileSync(new URL('claude/rules/orca-model-routing.md', repo), 'utf8');
  const claudeDoc = readFileSync(new URL('global-rules/CLAUDE.md', repo), 'utf8');
  const codex = readFileSync(new URL('global-rules/codex-AGENTS.md', repo), 'utf8');
  const agy = readFileSync(new URL('global-rules/antigravity-AGENTS.md', repo), 'utf8');
  const pi = readFileSync(new URL('global-rules/pi-AGENTS.md', repo), 'utf8');
  const videoSkill = readFileSync(new URL('skills/video-studio/SKILL.md', repo), 'utf8');

  for (const marker of [
    'BUILD（`praise-build`）',
    'PR 主控（`praise-decide`）',
    '视频导演（`video-lead`',
    '任务调度',
    '独立审查',
    '终验',
    '工作台代码',
    '已有 Skill',
    '越界即停止并交回主控',
  ]) {
    assert.ok(restricted.includes(marker), `restricted-executor.md 缺 ${marker}`);
  }
  assert.ok(codex.includes(restricted.trim()), 'codex-AGENTS.md 必须包含 restricted-executor.md 原文');
  for (const doc of [routing, claudeDoc, codex]) {
    assert.ok(doc.includes('rules/restricted-executor.md'), '规则源须指向 rules/restricted-executor.md');
    assert.doesNotMatch(doc, /`video-lead`.*备用 Opus 5\.6|备用 Opus 5\.6/);
  }
  for (const doc of [agy, pi]) {
    assert.ok(doc.includes('rules/restricted-executor.md'), '端侧 AGENTS.md 须指向 rules/restricted-executor.md');
  }
  assert.doesNotMatch(videoSkill, /备用 Opus 5\.6/);
  assert.match(videoSkill, /Opus 5\.6 严禁担任新旧片导演/);
});

test('#691 回归：global-rules/CLAUDE.md 保留既有红线约束不因压缩被削弱', () => {
  const claudeDoc = readFileSync(new URL('global-rules/CLAUDE.md', repo), 'utf8');
  for (const must of [
    '（不落盘/打印/进参数）',
    '不同步 `<vault-path>`',
    '（禁跑测试与 `xd` 国模）',
  ]) {
    assert.ok(claudeDoc.includes(must), `global-rules/CLAUDE.md 缺少既有红线「${must}」`);
  }
  const deployLine = claudeDoc.split(/\r?\n/).find(l => l.includes('**生产服务部署**'));
  assert.ok(deployLine && deployLine.includes('须用户当次点名'), '生产服务部署须保留「须用户当次点名」');
  const locLine = claudeDoc.split(/\r?\n/).find(l => l.includes('**PC 定位保持关闭**'));
  assert.ok(
    locLine && locLine.includes('放宽或动 `\\Praise\\LocationLock` / `C:\\ProgramData\\LocationLock` 须用户当次点名授权'),
    'PC 定位保持关闭须保留「放宽或动 ... 须用户当次点名授权」',
  );
});

test('#878 上游原有失败满足三条由 BUILD 放行、不再找用户：全局规则与批准执行说明口径一致', () => {
  const claudeDoc = readFileSync(new URL('global-rules/CLAUDE.md', repo), 'utf8');
  const codexDoc = readFileSync(new URL('global-rules/codex-AGENTS.md', repo), 'utf8');
  const approveSkill = readFileSync(new URL('skills/approve-exec/SKILL.md', repo), 'utf8');
  const ownerProtocol = readFileSync(new URL('skills/approve-exec/references/owner-protocol.md', repo), 'utf8');
  const skipLine = claudeDoc.split(/\r?\n/).find(l => l.includes('**跳过门禁**'));
  assert.ok(skipLine, 'global-rules/CLAUDE.md 缺少「跳过门禁」行');
  const beforeBuild = approveSkill.split('## 发给 BUILD 之前')[1]?.split('\n## ')[0] ?? '';
  assert.ok(beforeBuild, 'skills/approve-exec/SKILL.md 缺少「发给 BUILD 之前」段');

  const sharedThree = ['上游 main 同名复现', '上游必需检查全绿', '没用绕过本地钩子的开关'];
  for (const clause of sharedThree) {
    assert.ok(skipLine.includes(clause), `global-rules/CLAUDE.md「跳过门禁」缺少「${clause}」`);
    assert.ok(beforeBuild.includes(clause), `skills/approve-exec/SKILL.md「发给 BUILD 之前」缺少「${clause}」`);
  }

  for (const must of [
    '跳本地/仓门禁（`PREFLIGHT_SKIP=1`/`--no-verify`/`SKIP_*`）须授权',
    '同时满足三条',
    '不算跳过门禁',
    '由 BUILD 放行并事后报、不找用户',
    '三条缺一或用绕过开关仍须点名',
  ]) {
    assert.ok(skipLine.includes(must), `global-rules/CLAUDE.md「跳过门禁」缺少「${must}」`);
  }
  assert.equal(skipLine.includes('无关固定失败先报用例与 main 证据等授权'), false, 'global-rules/CLAUDE.md 不应保留旧的无关固定失败等授权说法');

  for (const must of [
    '同时满足三条',
    '不算跳过门禁',
    'lead 或直派执行会话',
    '视为 BUILD 放行并事后报、不另发点名消息',
    '三条缺一或用绕过开关仍须点名',
  ]) {
    assert.ok(beforeBuild.includes(must), `skills/approve-exec/SKILL.md「发给 BUILD 之前」缺少「${must}」`);
  }
  assert.equal(beforeBuild.includes('基线旧测失败与规则内取舍不点名'), false, 'skills/approve-exec/SKILL.md 不应保留旧句');
  assert.equal(ownerProtocol.includes('要用户点名包括跳过门禁、上游原有失败拦住预检'), false, 'owner-protocol.md 不应保留「上游原有失败拦住预检」旧说法');
  assert.ok(claudeDoc.includes('GPT 只走用户订阅，Gemini 主力走用户订阅'), 'global-rules/CLAUDE.md 不得因压缩削弱 GPT 只走用户订阅限制');
  assert.ok(claudeDoc.includes('打包验版') && codexDoc.includes('打包验版'), '全局规则须保留 Mivo 打包验版触发项');
  assert.ok(codexDoc.includes(skipLine), 'global-rules/codex-AGENTS.md 必须与 global-rules/CLAUDE.md「跳过门禁」行同步');
});
