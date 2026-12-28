import { spawnSync } from 'node:child_process';
import { installBindings, source, startReceiptArgs } from './lead-fixture.mjs';
import { REPO, parentFixture, commentsKey } from './fixtures/issues/build.mjs';

import { readRepoCard } from '../scripts/lib/repo-card.mjs';
import { RESUBMIT_INSTRUCTION } from '../scripts/lib/closeout.mjs';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const skillDoc = readFileSync(join(root, 'SKILL.md'), 'utf8');
const defaults = JSON.parse(readFileSync(join(root, 'config/defaults.json'), 'utf8'));
const defaultsKeys = [...Object.keys(defaults), ...Object.keys(defaults._comments)];
const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skillDoc)?.[1] ?? '';

const MARKERS = ['## ⓪ issue 入口', '## 执行会话的规矩', '## 加急合并', '## 合并红线（最高优先级）', '## 保证等级', '## 自进化'];
// #70 SC1：旧入口与钉死模型路由的词，不得出现在 SKILL.md、scripts/、config/。
const BANNED = ['grok-4.6', 'claude-fable', 'task-priority', 'context-intake', 'gate_goal', 'gate_routing', 'budgetPauseUsd', '800 行', '1600 行'];

function filesUnder(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]);
}


test('批准执行入口和专项规程可达', () => {
  assert.match(frontmatter, /^name: approve-exec$/m);
  assert.match(frontmatter, /description: .*批准执行/);
  for (const marker of MARKERS) assert.ok(skillDoc.includes(marker), marker);
  const details = readFileSync(join(root, 'references/operations.md'), 'utf8');
  for (const title of ['阶段同步', '交接验收', '合并通知', '会话失联', '对账运维']) {
    assert.ok(skillDoc.includes('references/operations.md#' + title), title);
    assert.ok(details.includes('## ' + title), title);
  }
});

test('派发、验收、交接与合并保留关键控制点', () => {
  for (const key of ['direct', 'dispatchable', 'needs_ui_confirm', 'claim', 'verify-pr.mjs',
    'to-build.mjs', 'schedule_list', 'owner-protocol.md', 'evolution-note']) {
    assert.ok(skillDoc.includes(key), key);
  }
  const rules = skillDoc.split('## 合并红线')[1].split('\n## ')[0];
  for (const key of ['不得合并', 'merge.auto_request', '当前 head', 'pr-merge', 'e2e', '当次点名']) {
    assert.ok(rules.includes(key), key);
  }
});

test('#70 SC1：SKILL.md、scripts/、config/ 里没有旧入口与钉死模型路由的词', () => {
  const hits = [];
  for (const rel of ['SKILL.md', 'references/operations.md', ...filesUnder('scripts'), ...filesUnder('config')]) {
    const text = readFileSync(join(root, rel), 'utf8');
    for (const word of BANNED) if (text.includes(word)) hits.push(`${rel}: ${word}`);
  }
  assert.deepEqual(hits, [], `出现了旧入口的词：${hits.join('；')}`);
});

test('config 键名比对：SKILL.md 反引号里的 camelCase 键都真实存在于 defaults.json', () => {
  const backtickTokens = [...(skillDoc + operations).matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const camelCaseTokens = backtickTokens.filter((t) => /^[a-z][a-zA-Z0-9]*$/.test(t) && /[A-Z]/.test(t));
  const unknown = camelCaseTokens.filter((t) => !['isSelf', 'deviceId', 'targetSessionId', 'modelGroup', 'workingDir'].includes(t) && !defaultsKeys.includes(t));
  assert.deepEqual(unknown, [], `SKILL.md 引用了 defaults.json 中不存在的键: ${unknown.join(', ')}`);
});

test('收尾：祖先合并没有 PR 号时，唯一同仓同 SHA 的 PR 才能触发删除', (t) => {
  const doc = readFileSync(join(root, '../cleanup-branch/SKILL.md'), 'utf8');
  const block = doc.split('**远程删除**')[1].split('```bash')[1].split('```')[0];
  const dir = mkdtempSync(join(root, 'tests', 'cleanup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'cleanup-verdict2.json'), JSON.stringify({
    checks: { mergedVia: 'ancestor', merged: true, mergedPr: null, providerOk: true, openPrCount: 0 },
  }));
  const repo = { full_name: 'owner/project', default_branch: 'main' };
  const sha = 'a'.repeat(40);
  const pr = { number: 8, merged_at: '2026-01-01', merged: true, head: { ref: 'feature/a', sha, repo }, base: { ref: 'main', repo } };
  // 执行文档里的命令，所有 git/gh 调用均由 shell 函数截获。
  function run(pulls, extra = {}) {
    return execFileSync('bash', ['-c', `
      set -eu
      git() {
        case "$1" in
          remote) echo origin ;;
          ls-remote) printf '%s\\trefs/heads/feature/a\\n' "$V_HEAD" ;;
          push) echo "$*" ;;
          *) exit 10 ;;
        esac
      }
      gh() {
        case "$*" in
          "repo view "*) echo owner/project ;;
          "api --paginate --slurp repos/owner/project/commits/$V_HEAD/pulls?per_page=100") echo "$MATCHES" ;;
          "api repos/owner/project/pulls/8") echo "$DETAIL" ;;
          "api repos/owner/project/branches/feature%2Fa") echo '{"name":"feature/a","protected":false}' ;;
          "pr list "*) echo '[]' ;;
          *) exit 11 ;;
        esac
      }
      ${block}
    `], { encoding: 'utf8', env: {
      PATH: process.env.PATH, COMMON_DIR: dir, V_HEAD: sha, BASE_BRANCH: 'main', DELETED_BRANCH: 'feature/a',
      MATCHES: JSON.stringify([pulls]), DETAIL: JSON.stringify(pr), ...extra,
    } });
  }
  const push = `push --force-with-lease=refs/heads/feature/a:${sha} origin :refs/heads/feature/a\n`;
  assert.equal(run([pr]), push);
  assert.equal(run([pr], { DELETED_BRANCH: 'local', TRACKING_REF: 'origin/refs/heads/feature/a' }), push);
  assert.equal(run([pr], { KEEP_REMOTE: 'true' }), '');
  for (const pulls of [[], [pr, { ...pr, number: 9 }], [{ ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } }]]) {
    assert.match(run(pulls), /^未能唯一核实[^\n]+\n$/);
  }
});

test('入口大小限制为 56 KiB', () => {
  assert.ok(Buffer.byteLength(skillDoc) <= 56 * 1024);
});

const operations = readFileSync(join(root, 'references/operations.md'), 'utf8');
const directDocs = () => ({
  'SKILL.md': readFileSync(join(root, 'SKILL.md'), 'utf8'),
  'references/owner-protocol.md': readFileSync(join(root, 'references/owner-protocol.md'), 'utf8'),
});

test('#208 SC1、原技能仓 #248：两份文件里提到 acceptor_session 的行只在交接验收、需要用户点名、改总 issue 范围、事故或卡住的上下文', () => {
  const allowed = ['交接验收', '交接给 BUILD', '需要用户点名', '改总 issue 范围', '事故或卡住'];
  for (const [name, text] of Object.entries(directDocs())) {
    const lines = text.split('\n').map((line, index) => ({ line, no: index + 1 })).filter(({ line }) => line.includes('`acceptor_session`'));
    assert.ok(lines.length > 0, `${name} 应提到 acceptor_session`);
    for (const { line, no } of lines) {
      assert.ok(allowed.some((word) => line.includes(word)), `${name}:${no} 提到 acceptor_session 却不在四种消息的上下文`);
      for (const clause of line.split(/[。；，]/).filter((part) => part.includes('`acceptor_session`'))) {
        assert.doesNotMatch(clause, /回报|汇报|待验收|已合并/, `${name}:${no} 不应让执行会话向 acceptor_session 报进度：${clause}`);
      }
    }
    for (const old of ['向 BUILD 的 `acceptor_session` 回报', '向 BUILD 的 `acceptor_session` 汇报', 'direct 模式发给 `acceptor_session`']) {
      assert.equal(text.includes(old), false, `${name} 不应恢复旧要求：${old}`);
    }
  }
});

test('#208 SC2：owner-protocol.md 的 direct 一段写明自检后直接转正式、不发待验收、head 变化重做自检不回报', () => {
  const { 'SKILL.md': skill, 'references/owner-protocol.md': protocol } = directDocs();
  const direct = protocol.slice(protocol.indexOf('## direct 模式'), protocol.indexOf('## 红线'));
  for (const must of [
    '自检记录必须绑定当前 40 位 head，并同时写明审查与 e2e 的结论',
    '自检后直接转正式',
    '按 `pr-merge` 合并或交合并伙伴，不发「批准执行待验收」',
    'head 变化后重做自检（含修复后），重新记一条绑定新 head 的 `prereview`，不回报',
    '合并前、合并后都不给 BUILD 发进展、待验收或合并结果',
  ]) assert.ok(direct.includes(must), `owner-protocol.md direct 一段应写「${must}」`);
  const step6 = protocol.slice(protocol.indexOf('6. **叫 lead 验收。**'), protocol.indexOf('7. **lead 回复后：**'));
  assert.ok(step6.includes('**direct 模式不叫验收：**') && step6.includes('不记 `ready_for_verdict`、不发「待验收」'), '第 6 步应写 direct 不叫验收');
  for (const must of ['自检后直接转正式，不发「批准执行待验收」', '修复中不回报']) {
    assert.ok(skill.includes(must), `SKILL.md 应写「${must}」`);
  }
});

test('#208：owner-protocol.md 第 8 步写明 direct 不发已转正式、已合并、已关闭未合并', () => {
  const { 'references/owner-protocol.md': protocol } = directDocs();
  const step8 = protocol.slice(protocol.indexOf('8. **转正式后继续跟进。**'), protocol.indexOf('同步 PR 的外部验收写法'));
  const daily = step8.split('\n').find((line) => line.includes('**日常跟进：**')) ?? '';
  const notify = step8.split('\n').find((line) => line.includes('**结束前通知 lead。**')) ?? '';
  assert.ok(daily.includes('direct 模式接好跟进后不发「已转正式」'), '第 8 步「日常跟进」应写 direct 不发已转正式');
  for (const must of ['direct 模式例外：PR 合并、清理检查做完后不发「已合并」', '最后只发一条交接验收', 'PR 关闭未合并时不发「已关闭未合并」', '不向 BUILD 报进展']) {
    assert.ok(notify.includes(must), `第 8 步「结束前通知 lead」应写「${must}」`);
  }
});

test('#208：direct 关闭未合并按第 14 条归类，不自己另开 PR', () => {
  const { 'references/owner-protocol.md': protocol } = directDocs();
  const step8 = protocol.slice(protocol.indexOf('8. **转正式后继续跟进。**'), protocol.indexOf('同步 PR 的外部验收写法'));
  const notify = step8.split('\n').find((line) => line.includes('**结束前通知 lead。**')) ?? '';
  for (const must of [
    '按共用规则「任务 issue 范式」第 14 条「PR 没合就关了」归类处理',
    '只有「PR 做错了」才按 issue 重新开 PR',
    '「不做了 / 说不清」或要改范围或验收时在原 issue 记录差距',
  ]) assert.ok(notify.includes(must), `第 8 步「结束前通知 lead」应写「${must}」`);
  assert.equal(notify.includes('查明原因后另开 PR 接着做'), false, 'direct 关闭未合并不能绕开第 14 条直接另开 PR');
});

test('#208：第 8 步开头的 direct 总规则覆盖加急合并和独立任务跟进', () => {
  const { 'references/owner-protocol.md': protocol } = directDocs();
  const step8 = protocol.slice(protocol.indexOf('8. **转正式后继续跟进。**'), protocol.indexOf('同步 PR 的外部验收写法'));
  const bullets = step8.split('\n').filter((line) => line.startsWith('   - '));
  const rule = bullets[0] ?? '';
  assert.ok(rule.includes('**direct 模式总规则（本步所有分支都适用）：**'), '第 8 步第一条应是 direct 总规则');
  for (const must of [
    '本步任何分支都不发「已转正式」「已合并」「已关闭未合并」',
    '由本会话自己按 SKILL.md「加急合并」做',
    '合并、部署、首轮证据、五机同步、删本 run 定时任务和交接验收仍由本会话负责',
  ]) assert.ok(rule.includes(must), `direct 总规则应写「${must}」`);
  const urgent = bullets.find((line) => line.includes('**用户明确授权的加急合并：**')) ?? '';
  assert.ok(urgent.includes('总 issue 模式的执行会话直接发「已转正式」'), '加急合并发「已转正式」应限定总 issue 模式');
  const split = bullets.find((line) => line.includes('**pr 技能把跟进放进独立任务时**')) ?? '';
  assert.ok(split.includes('direct 模式按本步总规则'), '独立任务跟进应指向 direct 总规则');
});

test('#389 五份发送规程各自约束点名、去重、direct 和结案', () => {
  const baselineReleasePhrase = '规则内取舍不点名；同时满足三条（上游 main 同名复现、上游必需检查全绿、没用绕过本地钩子的开关）不算跳过门禁，由 BUILD 链路内判这个 PR 的一方（lead 或直派执行会话）按三条核对、写进 PR 正文即视为 BUILD 放行并事后报、不另发点名消息，三条缺一或用绕过开关仍须点名。';
  for (const path of ['README.md', 'SKILL.md', 'references/owner-protocol.md', '../build-accept/README.md', '../build-accept/SKILL.md']) {
    const doc = readFileSync(join(root, path), 'utf8');
    const section = doc.split('## 发给 BUILD 之前')[1]?.split('\n## ')[0];
    for (const rule of ['to-build.mjs', '本机 30 分钟内去重', '--reason', 'admin-merge', 'skip-gate', 'change-ci',
      'user-action', 'visual-confirm', baselineReleasePhrase, 'direct 模式禁发「改总 issue 范围」',
      '禁止发「已答复，结案」通知']) {
      assert.ok(section?.includes(rule), path + ' 缺 ' + rule);
    }
    assert.equal(section?.includes('基线旧测失败与规则内取舍不点名'), false, path + ' 不应保留旧句');
  }
  const acceptSec = readFileSync(join(root, '../build-accept/SKILL.md'), 'utf8').split('## 验收总 issue')[1]?.split('\n## ')[0] ?? '';
  assert.ok(acceptSec.includes('BUILD 验收时复核 PR 正文写明的三样证据') && acceptSec.includes('不符记不通过'),
    'build-accept/SKILL.md「验收总 issue」须写明 BUILD 验收时复核三样证据、不符记不通过');
  const watch = readFileSync(join(root, '../build-accept/SKILL.md'), 'utf8').split('## 会话看护')[1].split('\n## ')[0];
  assert.match(watch, /修复员.*事故或卡住.*to-build\.mjs --kind incident.*30 分钟去重.*退出码 2 不发送/);
});


test('仓库卡、审查包和执行会话保持交接约束', () => {
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  for (const must of ['**pr 技能把跟进放进独立任务时**', '把它写进「已转正式」消息第二行', '本会话不再为同一批事件推送', '由 lead 的合并对账代替', '然后按第 8 步接好跟进、发「已转正式」']) {
    assert.ok(protocol.includes(must), `owner-protocol.md 应写「${must}」`);
  }
  // SC2 顺序：链接要写进「已转正式」，所以先加载 pr 技能拿到回执，再发「已转正式」。
  const daily = protocol.split('\n').find((l) => l.trimStart().startsWith('- **日常跟进：**'));
  assert.ok(daily, 'owner-protocol.md 缺「日常跟进」那条');
  const load = daily.indexOf('加载 GitHub 插件的 `pr` 技能');
  const send = daily.indexOf('拿到技能的回执后再发「已转正式」');
  assert.ok(load >= 0 && send > load, '「日常跟进」应先加载 pr 技能、拿到回执，再发「已转正式」');
  assert.equal(protocol.includes('发完「已转正式」，在本会话加载'), false, '不得再写先发「已转正式」再加载 pr 技能');
  // SC4：仓库卡仍能读出，并写明检查脚本出错判不通过。
  const card = readRepoCard('PraiseZhu/ai-workspace');
  assert.ok(card.pitfalls.some((p) => p.includes('任一步出错都判不通过') && p.includes('不从包装层的退出码推断结果')), '工作台仓仓库卡 pitfalls 应写出错判不通过');
  // SC5：审查派工包要求每条 P0–P2 给调用路径和触发环境，否则标待核实。
  const fanout = readFileSync(join(root, '../orca-fanout/SKILL.md'), 'utf8');
  const reviewRow = fanout.split('\n').find((l) => l.startsWith('| 审查类的完成标准（reviewer） |'));
  assert.ok(reviewRow, 'orca-fanout/SKILL.md 缺「审查类的完成标准」一行');
  for (const must of ['从真实入口到出错点的调用路径', '触发它需要的环境', '写不出来就标「待核实」']) {
    assert.ok(reviewRow.includes(must), `「审查类的完成标准」应写「${must}」`);
  }
  // SC6：拿历史 PR 当样本先看文件列表。
  const openIssue = readFileSync(join(root, '../open-issue/SKILL.md'), 'utf8');
  assert.ok(openIssue.includes('拿历史 PR 当正例或反例样本时，先用 `gh pr view <号> --repo <owner/repo> --json files` 看它改了哪些文件'), 'open-issue/SKILL.md 应写历史样本先看文件列表');
});

test('原技能仓 #252 SC4：SKILL.md 第 5 步与 owner-protocol.md direct 模式均写明交接前只读自检与退回后重交规范', () => {
  const flow = operations;
  const handoffStart = flow.indexOf('**交接给 BUILD。**');
  const markScStart = flow.indexOf('**勾选子 issue 验收项。**', handoffStart);
  assert.ok(handoffStart >= 0 && markScStart > handoffStart, 'SKILL.md 第 5 步缺少「交接给 BUILD」段');
  const handoffSection = flow.slice(handoffStart, markScStart);
  assert.ok(
    handoffSection.includes(RESUBMIT_INSTRUCTION),
    `SKILL.md 第 5 步「交接给 BUILD」必须写明退回重交说明：${RESUBMIT_INSTRUCTION}`,
  );
  for (const must of ['只读自检', 'result.closeout', 'result.automation_cleanup', '--resubmit', '--supplement-url', '补证评论', '已更新的交接评论']) {
    assert.ok(handoffSection.includes(must), `SKILL.md 第 5 步「交接给 BUILD」应写「${must}」`);
  }

  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  const direct = protocol.slice(protocol.indexOf('## direct 模式'), protocol.indexOf('## 红线'));
  assert.ok(
    direct.includes(RESUBMIT_INSTRUCTION),
    `owner-protocol.md「direct 模式」必须写明退回重交说明：${RESUBMIT_INSTRUCTION}`,
  );
  for (const must of ['只读自检', 'result.closeout', 'result.automation_cleanup', '--resubmit', '--supplement-url', '补证评论', '已更新的交接评论']) {
    assert.ok(direct.includes(must), `owner-protocol.md「direct 模式」应写「${must}」`);
  }
});

test('#238 SC4：owner-protocol.md 与 SKILL.md 写明新 Mivo 仓不预审、审查取审查机、只派 e2e、记录写法与两处例外', () => {
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  const direct = protocol.slice(protocol.indexOf('## direct 模式'), protocol.indexOf('## 红线'));
  const step55 = protocol.slice(protocol.indexOf('5.5 **预审**'), protocol.indexOf('6. **叫 lead 验收。**'));
  const step6 = protocol.slice(protocol.indexOf('6. **叫 lead 验收。**'), protocol.indexOf('7. **lead 回复后：**'));
  const mustCommon = [
    'xindong/cindy-mivo-plugin',
    '不派本地审查 Worker',
    '审查：放行（审查机，<review-pr 检查链接>）；e2e：通过（<Worker 或报告编号>）',
    '自动放行',
    '加急 admin 合并',
    '审查：通过（<Worker 或报告编号>）',
  ];
  for (const [label, text] of [
    ['owner-protocol.md direct 一段', direct],
    ['owner-protocol.md 第 5.5 步', step55],
    ['owner-protocol.md 第 6 步', step6],
  ]) {
    for (const token of mustCommon) {
      assert.ok(text.includes(token), `${label} 应写「${token}」`);
    }
    assert.match(text, /只派 e2e|只做 e2e/, `${label} 应写明只派/只做 e2e`);
  }
  assert.ok(step55.includes('不预审') && step55.includes('prereview: off'), '第 5.5 步应写明新 Mivo 仓不预审与 prereview: off');
  assert.ok(direct.includes('mivo-review:merge-ready') && step55.includes('mivo-review:merge-ready'), 'owner-protocol.md 应写明 mivo-review:merge-ready 标签条件');
  assert.ok(direct.includes('先完成 CI 与本地 e2e 后直接转正式') && step6.includes('先按第 7 步「通过」那条转正式触发审查机'), '新 Mivo 仓 direct 模式应先转正式触发审查机，再记 prereview，避免 Draft 死锁');
  const orderLineDirect = protocol.slice(protocol.indexOf('## 写「合并顺序」行'), protocol.indexOf('## 收到对账敲门'))
    .split('\n')
    .find((line) => line.startsWith('- direct 模式：')) ?? '';
  for (const [label, text] of [
    ['owner-protocol.md direct 一段', direct],
    ['owner-protocol.md 第 6 步', step6],
    ['owner-protocol.md 写「合并顺序」行 direct 条目', orderLineDirect],
  ]) {
    const checkPos = text.indexOf('check-pr.mjs --stage merge');
    const orderPos = text.indexOf('order-line.mjs write');
    assert.ok(checkPos >= 0 && orderPos > checkPos, `${label} 必须先跑 check-pr.mjs --stage merge 通过，再用 order-line.mjs write 写合并顺序`);
  }
  assert.ok(direct.indexOf('交合并伙伴', direct.indexOf('order-line.mjs write')) > direct.indexOf('order-line.mjs write'), 'owner-protocol.md direct 一段应在 order-line.mjs write 之后交合并伙伴');
  assert.ok(step6.indexOf('交合并伙伴', step6.indexOf('order-line.mjs write')) > step6.indexOf('order-line.mjs write'), 'owner-protocol.md 第 6 步应在 order-line.mjs write 之后交合并伙伴');

});

test('执行协议保留清理与代测要求', () => {
  const oldNoDeleteBranch = ['lead 不手工', '删分支'].join('');
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  assert.equal(protocol.includes(oldNoDeleteBranch), false, 'owner-protocol.md 不得出现旧的禁止手工删分支表述');
  const direct = protocol.slice(protocol.indexOf('## direct 模式'), protocol.indexOf('## 红线'));
  for (const must of [
    '清工作树',
    'git worktree list',
    'git branch',
    '_tmp/worktree-backup/',
    'git -C <路径> status --porcelain',
    'git -C <路径> diff --binary HEAD',
    'tracked.patch',
    'git worktree remove --force',
    '合并 head',
    'SHA 与合并 head 一致的远端分支', '平台已删',
    '本机绝对路径',
    '{target, source, checked_at}',
    '证据：自动',
    'praise-handtest',
    'list_machines',
    '1800',
    '不是用户所在电脑',
    '15 分钟',
    '不发起计费生成',
    '权限清单',
    '人工手测',
    '代测卡在哪',
  ]) {
    assert.ok(direct.includes(must), `owner-protocol.md「direct 模式」应同步写明「${must}」`);
  }
});

test('原技能仓 #248：SC 按原文做不到时不交简化版；direct 自己裁决等价替代；lead 核对证据对得上 SC 原文', () => {
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');

  // SC1：「不做的事」新增「不交简化版」，列四种简化方式，写「未达成」并附四项，发「卡住」。
  const dont = protocol.slice(protocol.indexOf('## 不做的事'), protocol.indexOf('## 步骤'));
  const rule = dont.split('\n').find((line) => line.startsWith('- 不交简化版'));
  assert.ok(rule, 'owner-protocol.md「不做的事」应有「不交简化版」一条');
  for (const must of ['更简单的输入或数据', '不换被测对象', '不只做一部分', '绕过原文要的行为', '状态列填「未通过」', '证据栏写「未达成」', '原文要什么', '做到哪', '差在哪', '试过什么', '发「卡住」']) {
    assert.ok(rule.includes(must), `「不交简化版」应写「${must}」`);
  }
  const step4 = protocol.split('\n').find((line) => line.startsWith('4. **写代码、测试、提交。**'));
  assert.ok(step4 && step4.includes('写「未达成」，不写通过'), 'owner-protocol.md 第 4 步应写做不到的 SC 写「未达成」不写通过');

  // SC2：direct 模式段写等价替代自己裁决并写进「已定」，改验收标准或缩小目标停在未通过。
  const direct = protocol.slice(protocol.indexOf('## direct 模式'), protocol.indexOf('## 红线'));
  for (const must of ['等价替代', '「已定」', '改验收标准或缩小目标', '停在未通过']) {
    assert.ok(direct.includes(must), `owner-protocol.md「direct 模式」应写「${must}」`);
  }

  // SC3：SKILL.md「待验收」核对证据对得上 SC 原文，对不上判要改。
  const pending = skillDoc.split('\n').find((line) => line.includes('- **待验收**：'));
  assert.ok(pending, 'SKILL.md 缺「待验收」那条');
  for (const must of ['对得上 SC 原文', '同一输入、同一对象、同一判据', '简化版', '判要改', '状态列填「未通过」', '证据栏写「未达成」']) {
    assert.ok(pending.includes(must), `SKILL.md「待验收」应写「${must}」`);
  }
});

test('#476 推送后并行，失败作废，转正式前单独登记四类自查', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  const owner = read('../references/owner-protocol.md');
  assert.match(owner, /非 Mivo 仓每次推送后立即.*独立审查和 e2e，与 CI 同时跑.*CI 失败或取消时.*结论作废/);
  assert.match(owner, /转正式前按 .*self-check.md.*emit --type self_check.*--stage acceptance/);
  assert.match(read('../../pr-merge/SKILL.md'), /非 Mivo 仓立即.*独立审查和 e2e，不等 CI/);
  assert.match(read('../../../claude/rules-lib/mivo.md'), /self_check.*不增设本地审查席位/);
});

function exampleDir(t) {
  installBindings(t);
  const dir = mkdtempSync(join(root, '_tmp', 'doc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('#660 点名示例生成消息，漏填三问时给出可复制的参数', t => {
  const dir = exampleDir(t);
  const doc = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  const command = doc.match(/`node (skills\/approve-exec\/scripts\/to-build\.mjs [^`]*--kind need-user[^`]*)`/)?.[1];
  assert.ok(command);
  const args = command.split(' ').map(part => part.replace(/^'(.*)'$/, '$1'));
  const index = args.indexOf('--answers');
  assert.ok(index > 0);
  const run = argv => spawnSync(process.execPath, argv, {
    cwd: resolve(root, '../..'), encoding: 'utf8', env: { ...process.env, APPROVE_EXEC_STATE_DIR: dir },
  });
  const missing = run(args.filter((_, i) => i !== index && i !== index + 1));
  assert.equal(missing.status, 2);
  assert.ok(missing.stderr.includes(`--answers '${args[index + 1]}'`), missing.stderr);
  const result = run(args);
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).message, /已批、真跳过、仅本人：否、否、是/);
});

test('#660 按文档回执参数写入章程并登记子任务', t => {
  const dir = exampleDir(t);
  const fixture = join(dir, 'issues.json');
  writeFileSync(fixture, JSON.stringify(parentFixture()));
  const [ , BUILD_SESSION, , BUILD_DIGEST] = startReceiptArgs();
  const lead = 'a'.repeat(64) + '::lead-1';
  const logic = JSON.parse(readFileSync(join(root, '../../sync/model-groups.routes.json')))
    .routes.find(route => route.id === 'praise-write-logic').candidates[0];
  const vars = {
    ROOT: REPO + '#10', CHARTER_FILE: join(dir, 'charter.json'), BUILD_SESSION, BUILD_DIGEST,
    LEAD: 'lead-1', LEAD_DIGEST: JSON.stringify({ ok: true, session_id: 'lead-1', current_route: {
      ...source('cc'), harness: 'cc', provider_id: 'anthropic', model: 'claude-opus-5-5', effort: 'high',
    } }),
    ITEM: REPO + '#11', TITLE: '文档示例丨1225', SESSION: 'author', KIND: '混合',
    EXPECTED_PROJECT: dir, ACTUAL_PROJECT: dir,
    AUTHOR_DIGEST: JSON.stringify({ ok: true, session_id: 'author', current_route: {
      ...source('codex'), harness: 'codex', provider_id: logic.providerId, model: logic.model, effort: logic.effort,
    } }),
  };
  writeFileSync(vars.CHARTER_FILE, JSON.stringify({
    merge: { auto_request: true, bases: ['main'] }, conflict: { same_file: 'parallel' },
    prereview: 'feature', early_start: true, max_parallel: 6, manual_test: '按需手测',
    user_words: '批准执行', lead_session: lead,
  }));
  for (const [prefix, number] of [['node scripts/charter.mjs write ', 10], ['node scripts/batch.mjs claim ', 11]]) {
    const command = skillDoc.split('`').find(text => text.startsWith(prefix));
    assert.ok(command, prefix);
    const args = command.split(' ').slice(1).map(word => word.replace(/^"\$(\w+)"$/, (_, key) => {
      assert.ok(Object.hasOwn(vars, key), key);
      return vars[key];
    }));
    const result = spawnSync(process.execPath, [...args, '--gh-fixture', fixture], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(fixture))[commentsKey(number)].length, 1);
  }
});

test('#660 审查回报只接受完整提交号', () => {
  const doc = readFileSync(join(root, '../pr-merge/SKILL.md'), 'utf8');
  const line = doc.split('\n').find(row => row.includes('local-review reviewer <head> success'));
  assert.match(line, /head 只写当前 40 位完整提交号/);
  assert.doesNotMatch(line, /7\s*位|前缀/);
});

test('独立单由 BUILD 直派，direct 章程与最终验收指向 BUILD', () => {
  for (const file of [
    'SKILL.md', 'README.md', 'references/owner-protocol.md', 'references/operations.md',
    '../build-accept/SKILL.md', '../build-accept/README.md', '../build-accept/references/onboarding.md',
  ]) {
    const doc = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(doc, /独立单主控|常驻主控|independent_lead|独立单的收件人/, file);
    assert.match(doc, /独立单由 BUILD 直派/, file);
    assert.match(doc, /direct[^。\n]*`acceptor_session` 填为? BUILD 地址/, file);
    assert.match(doc, /执行会话[^。\n]*交 BUILD 验收/, file);
  }
});

test('建单只入板，只有看板派单向 BUILD 投递开工消息', () => {
  const openIssue = readFileSync(join(root, '../open-issue/SKILL.md'), 'utf8');
  assert.doesNotMatch(openIssue, /board-handoff|send_to_session|--receipt|交接根单|(?:发送|发出|投递|转发|补发)[^。\n]*(?:message|开工消息|开工指令)/i);
  assert.match(openIssue.split('\n---')[0], /建单后只入板，由看板派单统一发给 BUILD/);
  for (const file of ['SKILL.md', '../build-accept/SKILL.md', '../thread-to-pr/SKILL.md',
    '../create-pr/SKILL.md', '../../claude/rules-lib/pr-discipline.md', '../../global-rules/task-issue-detail.md']) {
    const doc = readFileSync(join(root, file), 'utf8');
    assert.match(doc, /建单后只入板，由看板派单统一发给 BUILD/, file);
    assert.doesNotMatch(doc, /board-handoff|(?:开单者|建单者|建单后|开单后)[^。\n]*(?:send_to_session|发送开工消息|发送 message)/i, file);
  }
  for (const section of ['4', '6']) {
    const part = openIssue.split('## ' + section + '.')[1]?.split('\n## ')[0];
    assert.match(part, /建单后只入板，由看板派单统一发给 BUILD/, '第 ' + section + ' 节');
  }
});

test('#647 合并后归档先删跟进定时并回读、先结束本主控 Orca 团队并回读 orcaOrphans', () => {
  const mergedStep = skillDoc.split('- **已合并 PR #N**')[1]?.split('\n   - **PR #N 已关闭未合并**')[0] ?? '';
  assert.match(mergedStep, /按会话 id（`targetSessionId`）和 PR 链接查定时/, 'SC1: 须写明按 targetSessionId 和 PR 链接查定时');
  assert.ok(mergedStep.includes('schedule_delete') && mergedStep.includes('回查确认为零'), 'SC1: 须写明删定时并回查为零');
  assert.match(mergedStep, /保留仍在执行、已暂停 `paused`、状态不明或无关的定时[^。\n]*跳过归档/, 'SC1 边界: 不删暂停/执行中/不明定时，保留并跳过归档');
  assert.ok(mergedStep.includes('list_sessions') && mergedStep.includes('get_task_digest') && mergedStep.includes('回读确认是已归档'), 'SC1: 须写明归档后回读确认');
  assert.ok(mergedStep.includes('重复一次删定时和归档') && mergedStep.includes('总 issue 评论'), 'SC1: 须写明回读失败处理');
  assert.ok(mergedStep.includes('执行会话上直接挂跟进定时'), 'SC1: 须补上插件直接在执行会话挂定时说明');
  assert.match(mergedStep, /为本 PR 开的已完成、未置顶 Worker 逐个调 `archive_worker`[^。\n]*无其他在途子 PR 成员且全队可收时才调 `end_team`/, 'SC7 边界: 并行子 PR 时只收本 PR Worker，不误结束在用团队');
  assert.ok(mergedStep.includes('orcaOrphans'), 'SC7: 合并后归档须写明回读 orcaOrphans');

  const closeoutStep = skillDoc.split('5. **收工。**')[1]?.split('\n**交接验收。**')[0] ?? '';
  assert.ok(closeoutStep.includes('end_team') && closeoutStep.includes('archive_worker') && closeoutStep.includes('orcaOrphans'), 'SC7: 收工须写明先结束 Orca 团队并回读 orcaOrphans');
});

test('#714 SC2 SC4 试点记录不替代独立审查和验收', () => {
  const protocol = readFileSync(join(root, 'references/owner-protocol.md'), 'utf8');
  assert.match(skillDoc, /试点默认关闭.*资料不授权.*独立审查.*APPROVE_EXEC_SPECIALTY/);
  assert.match(protocol, /verdict_pass.*BUILD 核对终验通过.*evolution-note.mjs accepted/);
  assert.match(protocol, /候选不参与匹配，不能自批/);
});
