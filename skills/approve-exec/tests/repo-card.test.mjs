// repo-card.mjs：仓库卡的读取和校验（PraiseZhu/approve-exec#106 SC2）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startRequest } from '../../build-accept/scripts/start.mjs';
import { CARDS_DIR, formatRepoCardForDispatch, readRepoCard, selectAlwaysAllowed, selectReadyPendingAllowed, toRepoCard } from '../scripts/lib/repo-card.mjs';

test('仓里每张仓库卡都通过校验，文件名和 repo 字段对得上', () => {
  const files = readdirSync(CARDS_DIR).filter((f) => f.endsWith('.json'));
  assert.ok(files.includes('xindong__mivo-canvas-plugin.json'));
  for (const f of files) {
    const card = toRepoCard(JSON.parse(readFileSync(join(CARDS_DIR, f), 'utf8')));
    assert.equal(`${card.repo.toLowerCase().replace('/', '__')}.json`, f);
  }
});

test('第一张卡：交接目录自动放行，首屏体积基线是热点文件，审查规则有出处', () => {
  const card = readRepoCard('xindong/mivo-canvas-plugin');
  assert.deepEqual(selectAlwaysAllowed(card, 2141), ['docs/pr/2141/**', 'docs/product-rules/**', 'cindyplugin/design-inventory.md', 'scripts/fixtures/canvas-browser/cases/**']);
  assert.ok(card.hot_files.some((h) => h.path === 'scripts/ci/first-screen-size.baseline.json'));
  assert.ok(card.review_rules.includes('docs/review/severity.md'));
  assert.equal(readRepoCard('acme/app'), null, '没有卡的仓返回 null');
});

test('新仓卡片放行本仓交接和产品规则，验证只调用 mise 任务', () => {
  const card = readRepoCard('xindong/cindy-mivo-plugin');
  assert.deepEqual(selectAlwaysAllowed(card, 23), ['modules/canvas/docs/pr/23/**', 'modules/canvas/docs/product-rules/**']);
  assert.deepEqual(selectReadyPendingAllowed(card), ['review-pr']);
  assert.equal(card.post_ready, 'session');
  assert.ok(card.review_rules.includes('modules/canvas/docs/review/severity.md'));
  assert.ok(card.ui_globs.includes('docs/design-system.md'));
  assert.ok(!card.ui_globs.some((glob) => /^modules\/canvas\/docs\/.*design\.md$/.test(glob)));
  const tasks = readFileSync(new URL('./fixtures/cindy-mivo-mise-tasks.txt', import.meta.url), 'utf8').trim().split('\n');
  assert.ok(card.verify.some(({ command }) => command === 'mise run test:canvas'));
  for (const { command } of card.verify) {
    const task = /^mise run ([\w:-]+)$/.exec(command)?.[1];
    assert.ok(tasks.includes(task), command);
  }
  const branchRules = card.pitfalls.filter((p) => p.includes('integration/issue-<总 issue 号>'));
  assert.ok(branchRules.length > 0, '新仓卡片 pitfalls 应说明集成分支规则');
  for (const branchRule of branchRules) {
    assert.match(branchRule, /默认每个子 PR 直接指向 main/);
    assert.match(branchRule, /只有明确的多人协作整合需求/);
    assert.match(branchRule, /不按同一总 issue 的子 issue 数量自动启用/);
    assert.match(branchRule, /阶段 PR 进 main/);
    assert.match(branchRule, /交合并伙伴/);
    assert.match(branchRule, /保留仓库现有门禁/);
    assert.match(branchRule, /每天把最新 main 同步进集成分支/);
    assert.match(branchRule, /xindong\/cindy-mivo-plugin#166/);
    assert.match(branchRule, /2026-12-12/);
    assert.match(branchRule, /maintainer-a/);
    assert.doesNotMatch(branchRule, /大功能（3 个及以上子 issue）默认走阶段集成分支/);
  }
  assert.doesNotMatch(card.pitfalls.join('\n'), /3 个及以上子 PR 必走集成分支/);
});

test('多一个未知字段、always_allowed 写成字符串、schema 不对都校验失败并指出字段名', () => {
  const good = JSON.parse(readFileSync(join(CARDS_DIR, 'xindong__mivo-canvas-plugin.json'), 'utf8'));
  assert.throws(() => toRepoCard({ ...good, owner: 'x' }), /清单外的字段：owner/);
  assert.throws(() => toRepoCard({ ...good, always_allowed: 'docs/**' }), /always_allowed/);
  assert.throws(() => toRepoCard({ ...good, schema: 'v0' }), /schema/);
  assert.throws(() => toRepoCard({ ...good, hot_files: [{ path: 'a' }] }), /hot_files/);
});

test('#111 ui_globs 可选，存在时必须为字符串数组，Mivo 卡覆盖通用与自有界面路径', () => {
  const card = readRepoCard('xindong/mivo-canvas-plugin');
  for (const glob of ['**/*.tsx', '**/*.jsx', '**/*.vue', '**/*.css', '**/*.scss', '**/*.html', '**/locales/**', '**/i18n/**', 'src/render/**', 'src/canvas/**', 'cindyplugin/DESIGN.md', 'docs/design.md']) assert.ok(card.ui_globs.includes(glob), glob);
  const { ui_globs, ...oldCard } = card;
  assert.equal(toRepoCard(oldCard).ui_globs, undefined);
  assert.deepEqual(toRepoCard({ ...card, ui_globs: [] }).ui_globs, []);
  for (const invalid of ['watcher', 'src/**', null, [1], ['']]) assert.throws(() => toRepoCard({ ...card, ui_globs: invalid }), /ui_globs/);
});

test('#121 ready_pending_allowed 可选：缺省为空数组，存在时必须为字符串数组；Mivo 卡列出 review-pr', () => {
  const card = readRepoCard('xindong/mivo-canvas-plugin');
  assert.deepEqual(selectReadyPendingAllowed(card), ['review-pr']);
  const { ready_pending_allowed, ...oldCard } = card;
  assert.deepEqual(selectReadyPendingAllowed(toRepoCard(oldCard)), []);
  assert.deepEqual(selectReadyPendingAllowed(null), []);
  for (const invalid of ['review-pr', null, [1], ['']]) assert.throws(() => toRepoCard({ ...card, ready_pending_allowed: invalid }), /ready_pending_allowed/);
});

test('#41 Mivo 仓库卡由原会话跟进，不再要求 Mini 盯梢', () => {
  const card = readRepoCard('xindong/mivo-canvas-plugin');
  assert.equal(card.post_ready, 'session');
  assert.doesNotMatch(JSON.stringify(card), /Mini 盯梢/);
});

test('#40 post_ready 只接受 session；非法值报出实际值和允许值', () => {
  const card = readRepoCard('xindong/mivo-canvas-plugin');
  assert.equal(toRepoCard({ ...card, post_ready: 'session' }).post_ready, 'session');
  for (const invalid of ['unknown', '', null, false, 1]) {
    assert.throws(() => toRepoCard({ ...card, post_ready: invalid }), {
      message: `post_ready 要是 session（当前：${JSON.stringify(invalid)}）`,
    });
  }
  assert.throws(() => toRepoCard({ ...card, post_ready: {} }), /当前：对象/);
});

test('#114 SC9：5 张仓库卡齐全且每条 verify 带出处；新字段可选并校验，旧格式卡照常通过', () => {
  const repos = [
    'xindong/mivo-canvas-plugin',
    'PraiseZhu/panoptes',
    'PraiseZhu/project-skills',
    'PraiseZhu/ai-workspace',
    'PraiseZhu/vigil',
  ];
  for (const repo of repos) {
    const card = readRepoCard(repo);
    assert.ok(card, `缺少仓库卡：${repo}`);
    assert.ok(card.verify.length > 0, `${repo} 的 verify 不应为空`);
    assert.ok(typeof card.targeted_test === 'string' && card.targeted_test.includes('{files}'), `${repo} 应有带 {files} 的 targeted_test`);
    for (const v of card.verify) {
      assert.ok(typeof v.source === 'string' && v.source.trim().length > 0, `${repo} 的 verify「${v.name}」缺少出处 source`);
    }
  }
  const mivo = readRepoCard('xindong/mivo-canvas-plugin');
  assert.equal(mivo.setup, 'npm ci');
  assert.equal(mivo.targeted_test, 'npm run test:unit -- {files}');
  // 没有新字段的旧格式卡照常通过校验
  const { setup, targeted_test, ...oldBase } = mivo;
  const oldCard = { ...oldBase, verify: mivo.verify.map(({ name, command }) => ({ name, command })) };
  assert.equal(toRepoCard(oldCard).repo, 'xindong/mivo-canvas-plugin');
  // 非法值校验
  for (const bad of ['', '   ', 123, null, []]) {
    assert.throws(() => toRepoCard({ ...oldCard, setup: bad }), /setup/);
  }
  for (const bad of ['', 'npm test', 123, null, []]) {
    assert.throws(() => toRepoCard({ ...oldCard, targeted_test: bad }), /targeted_test/);
  }
  for (const bad of [{ name: 'x', command: 'y', ci_check: '' }, { name: 'x', command: 'y', ci_check: 1 }, { name: 'x', command: 'y', source: '' }, { name: 'x', command: 'y', extra: 'z' }]) {
    assert.throws(() => toRepoCard({ ...oldCard, verify: [bad] }), /verify/);
  }
});

test('PraiseZhu/ai-workspace#242：旧技能仓卡标已归档，工作台仓卡带上技能和扫地僧的检查', () => {
  const old = readRepoCard('PraiseZhu/project-skills');
  assert.match(old.pitfalls[0], /^已归档（PraiseZhu\/ai-workspace#242）/);
  const card = readRepoCard('PraiseZhu/ai-workspace');
  const checks = card.verify.map((v) => v.ci_check);
  for (const c of ['workflow-validation', 'credential-scan', 'project-checks', 'lethe-checks']) assert.ok(checks.includes(c), `缺 ${c}`);
  assert.ok(card.verify.some((v) => v.command.includes('skills/approve-exec/scripts/run-tests.mjs')));
  assert.ok(card.hot_files.some((h) => h.path === 'skills/approve-exec/scripts/run-tests.mjs'));
  assert.ok(card.targeted_test.includes('{files}'));
});

test('#396 SC5：formatRepoCardForDispatch 逐字格式化仓库卡派单文字，无卡返回 null', () => {
  assert.equal(formatRepoCardForDispatch(null), null);
  assert.equal(formatRepoCardForDispatch(undefined), null);
  const sample = {
    repo: 'acme/app',
    hot_files: [{ path: 'scripts/ci/size.baseline.json', why: '每个加首屏 JS 的 PR 都要改' }],
    guards: [{ name: 'structure guard', rule: '单文件不超过 1200 行' }],
    pitfalls: ['集成分支 PR 不会被自动接单'],
  };
  assert.equal(
    formatRepoCardForDispatch(sample),
    [
      '仓库卡（acme/app）：',
      '- 热点文件 `scripts/ci/size.baseline.json`：每个加首屏 JS 的 PR 都要改',
      '- 检查「structure guard」：单文件不超过 1200 行',
      '- 坑：集成分支 PR 不会被自动接单',
    ].join('\n'),
  );
  const realCard = readRepoCard('PraiseZhu/ai-workspace');
  const formatted = formatRepoCardForDispatch(realCard);
  assert.ok(formatted.startsWith('仓库卡（PraiseZhu/ai-workspace）：\n'));
  assert.ok(formatted.includes('- 热点文件 `skills/approve-exec/scripts/run-tests.mjs`：'));
});

test('产品规则只允许仓内目录和对应校验器', () => {
  const card = readRepoCard('xindong/cindy-mivo-plugin');
  assert.ok(card.review_rules.includes(card.product_rules.dir + '/README.md'));
  for (const dir of ['../x', '/x', 'x/..', 'C:/x']) {
    assert.throws(() => toRepoCard({ ...card, product_rules: { dir, check: dir + '/check.mjs' } }), /product_rules/);
  }
});

// #417 仅回放已关闭独立单的仓名和编号，标题脱敏，不访问 GitHub 或创建会话。
for (const [repo, number] of [
  ['PraiseZhu/Review-PR', 304],
  ['PraiseZhu/project-iris', 18],
  ['PraiseZhu/project-aegis', 11],
  ['PraiseZhu/pr-demos', 3],
]) {
  test(`#417 SC1/SC2：${repo} 解析完整，直派只在第二条消息附卡`, () => {
    const acceptor = 'local:build';
    const card = readRepoCard(repo);
    assert.equal(card?.repo, repo);
    assert.deepEqual(card.always_allowed, []);
    for (const field of ['hot_files', 'guards', 'verify', 'review_rules', 'pitfalls']) {
      assert.ok(card[field].length > 0, field);
    }
    for (const entry of card.verify) assert.ok(entry.source?.trim());
    const root = `${repo}#${number}`;
    const request = startRequest({
      root, device: 'local', acceptor, userWords: '直派预演',
      rootTitle: '[独立] 仓库卡预演', childCount: 0, execKind: '逻辑',
    });
    assert.ok(request.message.startsWith(`批准执行 ${root}\n`));
    assert.doesNotMatch(request.message, /仓库卡（/);
    assert.equal(request.followup_message, formatRepoCardForDispatch(card));
    assert.ok(request.followup_message.startsWith(`仓库卡（${repo}）：\n`));
    assert.ok(request.followup_message.includes(card.hot_files[0].path));
    assert.ok(request.followup_message.includes(card.guards[0].rule));
    assert.ok(request.followup_message.includes(card.pitfalls[0]));
  });
}

test('#417 工作台卡覆盖规则生成和装配热点，旧仓派单提示维护状态', () => {
  const paths = readRepoCard('PraiseZhu/ai-workspace').hot_files.map(({ path }) => path);
  for (const file of ['sync/apply-harness-live.mjs', 'global-rules/CLAUDE.md',
    'global-rules/codex-AGENTS.md', 'tests/rules-facts.test.mjs']) {
    assert.ok(paths.includes(file), file);
  }
  assert.match(formatRepoCardForDispatch(readRepoCard('PraiseZhu/project-skills')), /已归档/);
  assert.match(formatRepoCardForDispatch(readRepoCard('xindong/mivo-canvas-plugin')), /已停用/);
});

test('#713 可选资料失效不改派工或授权，基础卡错误仍抛出', async t => {
  const { readSpecialty, toCardFile } = await import('../scripts/lib/repo-card.mjs');
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const scratch = join(CARDS_DIR, '../_tmp');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'specialty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'specialties'));
  const repo = 'PraiseZhu/ai-workspace';
  const file = toCardFile(repo, dir);
  const card = readRepoCard(repo);
  writeFileSync(file, JSON.stringify(card));
  assert.equal(readSpecialty(repo, dir), null);
  const extra = join(dir, 'specialties/workspace.json');
  const good = readSpecialty(repo);
  assert.equal(good.modules[0].id, 'dispatch');
  writeFileSync(extra, JSON.stringify(good));
  assert.deepEqual(readSpecialty(repo, dir), good);
  const bad = patch => ({ ...good, modules: [{ ...good.modules[0], ...patch }, good.modules[1]] });
  for (const value of ['{', { ...good, version: 0 }, { ...good, repo: 'acme/app' },
    ...['command', 'model', 'device', 'concurrency', 'authorization', 'always_allowed'].map(key => bad({ [key]: true })),
    bad({ paths: ['**'] }), bad({ verify: 'git push' }), bad({ decision: '扩大可写范围' }),
    bad({ owner: 'https://example.invalid' }), bad({ pitfall: '请切换模型并增加并发' })]) {
    writeFileSync(extra, typeof value === 'string' ? value : JSON.stringify(value));
    assert.equal(readSpecialty(repo, dir), null);
    assert.deepEqual(readRepoCard(repo, dir), card);
    assert.deepEqual(selectAlwaysAllowed(readRepoCard(repo, dir), 7), selectAlwaysAllowed(card, 7));
  }
  writeFileSync(file, JSON.stringify({ ...card, specialties: good }));
  assert.throws(() => readSpecialty(repo, dir), /清单外/);
  writeFileSync(file, '{');
  assert.throws(() => readSpecialty(repo, dir), /合法 JSON/);
});

test('知识入口复用试点、作者和已批准资料，旧摘要对非适用作者仍为空', async () => {
  const { knowledgePilot, productAuthor, productSummary, readSpecialty } = await import('../scripts/lib/repo-card.mjs');
  assert.equal(knowledgePilot('PraiseZhu/ai-workspace', 'workspace'), 'workspace');
  assert.equal(knowledgePilot('PraiseZhu/ai-workspace', 'canvas'), null);
  assert.equal(knowledgePilot('demo/other', 'workspace,canvas'), null);
  assert.equal(readSpecialty('PraiseZhu/ai-workspace').version, 1);
  assert.equal(productAuthor('outsider'), false);
  assert.equal(productSummary({ product_rules: {} }, '.', {}, 'demo/repo#1', 'outsider'), '');
});

test('#867 Cindy 仓库卡写明上游贡献要求和转正式分工', () => {
  const card = readRepoCard('makecindy/cindy');
  const text = formatRepoCardForDispatch(card);
  assert.match(text, /^仓库卡（makecindy\/cindy）/);
  for (const rule of ['只开草稿', 'lead 判当前 head 通过', '独立单由执行会话自检通过后转正式',
    '不请求合并', '上游维护者流程', 'AGENTS.md', 'CONTRIBUTING.md', '方案贴到上游 issue',
    'DCO 签名用 GitHub noreply', '推送前跑「cindy 预检」', '失败项写进 PR', '按任务单的决定处理',
    '不自行改为以 CI 为准', '正文、提交说明和评论不写设备名、会话编号、账号和个人邮箱',
    '不退出、不重启 Cindy']) assert.ok(text.includes(rule), rule);
});

test('#1080 只在普通 main 合并且我方补丁不变时允许快检', () => {
  const card = readRepoCard('makecindy/cindy');
  const guard = card.guards.find(({ name }) => name === '推送前检查');
  const skill = readFileSync(join(CARDS_DIR, '../../cindy-pr-preflight/SKILL.md'), 'utf8');
  const phases = skill.split(/^## Phase \d/m);
  for (const [source, text] of [['推送前检查', guard.rule], ['Phase 1', phases[1]], ['Phase 3', phases[3]]]) {
    for (const rule of ['全量，push 前必须', '只多一次普通', 'origin/main', 'git diff origin/main...HEAD | git patch-id --stable',
      'patch-id 相同', '只跑快检', 'preflight.sh --fast', '全量以该 head 的 PR CI 为准',
      '怎么验证的', '两次 patch-id', '上次全量通过的 head']) {
      assert.ok(text.includes(rule), `${source} 缺少「${rule}」`);
    }
  }
});

test('#1065 SC1：Cindy 仓库卡含 5 条上游规则事实且不含人名设备会话编号', () => {
  const card = toRepoCard(JSON.parse(readFileSync(join(CARDS_DIR, 'makecindy__cindy.json'), 'utf8')));
  const text = formatRepoCardForDispatch(card);
  const lines = text.split('\n');
  const factMatchers = [
    /只读协作者.*「更新分支」.*最新 main 普通合入 PR/,
    /不因推送新提交撤销已有批准.*dismiss_stale_reviews_on_push=false/,
    /所有评审讨论全部标为已解决.*required_review_thread_resolution=true.*决定不改的那条/,
    /请求评审后会自动获批.*合并由上游维护者执行/,
    /已批准、必需检查全绿且未解决讨论为 0 仍显示被挡.*再请求一次评审、不加评论/,
  ];
  for (const re of factMatchers) {
    assert.ok(lines.some((line) => re.test(line)), `缺少上游规则事实行: ${re}`);
  }
  assert.doesNotMatch(text, /[a-f0-9]{64}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|m3max|m4-pro|praise-playstation/i);
});

test('#1065 SC2：工作台仓卡新增视频工具单片子位置且保留原有条目，直派开工文本含该条', () => {
  const card = toRepoCard(JSON.parse(readFileSync(join(CARDS_DIR, 'praisezhu__ai-workspace.json'), 'utf8')));
  assert.ok(card.pitfalls.length >= 6);
  for (const oldFragment of [
    '5 台个人工作设备的权威配置总仓',
    'skills/ 是各机 ~/.claude/skills 逐个技能链接的来源',
    '已知失败测试列在 .github/ci/test-quarantine.txt',
    '本仓公开，推上去即公开',
    '检查脚本里子进程、解析、读文件任一步出错都判不通过',
  ]) {
    assert.ok(card.pitfalls.some((p) => p.includes(oldFragment)), `原有坑缺失: ${oldFragment}`);
  }
  const req = startRequest({
    root: 'PraiseZhu/ai-workspace#1065',
    device: 'local',
    acceptor: 'local:build',
    userWords: '直派预演',
    rootTitle: '视频工具单片子位置预演',
    childCount: 0,
    execKind: '逻辑',
  });
  assert.equal(req.followup_message, formatRepoCardForDispatch(card));
  assert.match(req.followup_message, /skills\/video-studio\/.*执行会话所在电脑.*~\/\.config\/ai-workspace\/local-values\.json.*paths\.video_library.*不问 BUILD/);
});

test('#1085 SC1：Mivo 新仓仓库卡画布检查作业名更新为三片分片与 Canvas checks and build，不再含旧作业名', () => {
  const card = readRepoCard('xindong/cindy-mivo-plugin');
  const dispatchText = formatRepoCardForDispatch(card);
  const canvasPitfall = card.pitfalls.find((p) => p.includes('画布和面板任务'));
  assert.ok(canvasPitfall, 'Mivo 新仓仓库卡应包含画布和面板任务说明');
  assert.doesNotMatch(canvasPitfall, /Canvas application tests and build/);
  assert.doesNotMatch(dispatchText, /Canvas application tests and build/);
  assert.match(canvasPitfall, /Canvas tests \(1\/3\).*Canvas tests \(3\/3\)/);
  assert.match(canvasPitfall, /Canvas checks and build/);
  assert.match(canvasPitfall, /mivo-verify/);
  assert.match(canvasPitfall, /Ownership and import boundaries/);
  assert.match(dispatchText, /Canvas tests \(1\/3\).*Canvas tests \(3\/3\)/);
  assert.match(dispatchText, /Canvas checks and build/);
  for (const preserved of [
    'M3 MAX 没有新仓 @xindong GitHub Packages 私有包读取权限',
    '在仓根用 mise run 调用仓内任务',
    '不要把老仓的独立画布后端迁进来',
    '默认每个子 PR 直接指向 main',
  ]) {
    assert.ok(card.pitfalls.some((p) => p.includes(preserved)), `原有坑缺失: ${preserved}`);
  }
});
