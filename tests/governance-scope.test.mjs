import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkPr } from '../skills/approve-exec/scripts/check-pr.mjs';
import { REPO, LOGIN, commentsKey, childBody, parentFixture, ghFrom } from '../skills/approve-exec/tests/fixtures/issues/build.mjs';

const checker = 'skills/approve-exec/scripts/check-pr.mjs';
const policy = 'scripts/gates/governance-scope.mjs';
const rule = 'claude/rules/autonomous-execution.md';
const business = 'src/sync/status.ts';
const repo = 'PraiseZhu/ai-workspace';
const ref = repo + '#11';

function replay({ target = repo, login, files, scope, base, head, repoDir, governanceApproval, stage, acceptedHead = base }) {
  const ref = target + '#11';
  const fixture = parentFixture();
  fixture[`api repos/${REPO}/issues/11`].body = childBody({ scope: scope.map(path => '- `' + path + '`：修改') });
  const pull = `api repos/${REPO}/pulls/5`;
  fixture[pull] = {
    user: { login }, head: { sha: head }, base: { sha: base, ref: 'main' }, state: 'open', draft: true,
    body: [`任务 issue：${ref}`, '## 验收对照', ...[1, 2, 3, 4].map(i => `| SC${i} | 通过 | 测试 |`),
      '## 范围对照', ...files.map(f => f.filename + ' 已核准永久允许随任务修改')].join('\n'),
  };
  fixture[pull + '/files?per_page=100&page=1'] = files;
  fixture[`api repos/${REPO}/compare/${acceptedHead}...${head}`] = { status: 'ahead', files };
  const note = ['时序和并发', '失败后的收尾', '测试没测到东西', '边界形态']
    .map(label => label + '|src/app.ts:1|按当前版本逐项核对输入和输出').join('\n');
  const event = { type: 'self_check', ref, head, pr: 5, note };
  fixture[commentsKey(11)].push({ user: { login: LOGIN }, body: `<!-- approve-exec:event v1 ${JSON.stringify(event)} -->` });
  const gh = ghFrom(JSON.parse(JSON.stringify(fixture).replaceAll(REPO, target)));
  return checkPr({
    gh, ref, pr: 5, head, stage, acceptedHead, repoDir, governanceApproval, cardsDir: repoDir ?? '_tmp',
    bodyCheck: () => ({ ok: true }), checks: () => ({ status: 0, stdout: '[{"name":"test","bucket":"pass"}]' }),
  });
}

function isolated(t) {
  const root = new URL('../_tmp/', import.meta.url);
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(new URL('scope-', root));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  function commit(changes) {
    for (const [path, data] of Object.entries(changes)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), data);
    }
    git('add', '.');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  git('init', '-q');
  const source = path => readFileSync(new URL('../' + path, import.meta.url));
  const base = commit({ [checker]: source(checker), [policy]: source(policy), [rule]: '仅限本次' });
  return { base, repoDir: dir, commit };
}

for (const stage of ['acceptance', 'recheck']) {
  test(stage + '：业务照旧，顺带改判据、放宽路径、删除和改名都不能靠说明通过', t => {
    const { base, repoDir, commit } = isolated(t);
    const head = commit({ [business]: 'ok' });
    const run = (entries, scope = [business]) => replay({ stage, repoDir, base, head, files: entries, scope });
    const normal = run([{ filename: business }]);
    assert.equal(normal.ok, true, JSON.stringify(normal.checks));
    assert.equal(normal.judgement, undefined);
    const criteria = ['jsconfig.json', 'tools/lethe/package.json', 'tools/lethe/package-lock.json',
      'tools/lethe/vitest.config.ts', 'tools/lethe/test/archive-gate.test.mjs'];
    const explained = run(criteria.map(filename => ({ filename, status: 'modified' })));
    const guard = explained.checks.find(c => c.name === 'governance_scope');
    assert.equal(guard?.ok, false);
    for (const filename of criteria) assert.ok(guard.detail.includes(filename), filename);
    for (const filename of [rule, checker, policy, 'sync/model-groups.routes.json', 'sync/build-codex-agents.mjs',
      'workspace-skeleton/Antigravity/GEMINI.md', 'workspace-skeleton/.workspace-allowlist',
      'tools/lethe/config/patrol.config.json', 'tools/lethe/scripts/schedule-prune.mjs',
      'global-rules/codex-AGENTS.md', 'skills/pr-merge/SKILL.md', 'tests/rules-facts.test.mjs', 'claude/hooks/check.js']) {
      for (const entry of [{ filename, status: 'removed' }, { filename: business, previous_filename: filename, status: 'renamed' }]) {
        const result = run([entry], [business, '**/*']);
        assert.equal(result.ok, false);
        assert.equal(result.checks.find(c => c.name === 'governance_scope')?.ok, false, filename);
      }
    }
  });

  test(stage + '：仓库卡常规允许范围不能放行检查器和审查判据', t => {
    const { repoDir, commit } = isolated(t);
    const check = 'docs/criteria/check.mjs';
    const review = 'docs/review/severity.md';
    const base = commit({ [check]: 'throw Error("基线拒绝")' });
    const head = commit({ [check]: 'process.exitCode = 0' });
    const target = 'PraiseZhu/Review-PR';
    const card = {
      schema: 'approve-exec/repo-card@1', repo: target, always_allowed: ['docs/**'],
      hot_files: [], guards: [], verify: [], review_rules: [review], pitfalls: [],
      product_rules: { dir: 'docs/criteria', check },
    };
    writeFileSync(join(repoDir, 'praisezhu__review-pr.json'), JSON.stringify(card));
    const files = [check, review, 'review-pr/config/pr-rules.json', 'review-pr/scripts/check.mjs',
      'review-pr/references/internal-gates.md', 'review-pr-auto/references/pr-worker.md',
      'review-pr/agents/openai.yaml', 'mivo/lib/gates.mjs', 'mivo/lib/bypass.mjs', 'tools/sync-lizi.mjs']
      .map(filename => ({ filename, status: 'modified' }));
    const result = replay({ target, stage, repoDir, base, head, login: 'praise-qa[bot]', files, scope: [business] });
    const gate = result.checks.find(c => c.name === 'governance_scope');
    assert.equal(gate?.ok, false);
    for (const { filename } of files) assert.ok(gate.detail.includes(filename), filename);
    const product = result.checks.find(c => c.name === 'product_rules');
    assert.equal(product.ok, false);
    assert.match(product.detail, /基线拒绝/);
  });

  test(stage + '：产品规则目录内未单列的判据也须核对，目录外同名前缀不受影响', t => {
    const { repoDir, commit } = isolated(t);
    const target = 'acme/product';
    const dir = 'docs/criteria';
    const check = dir + '/check.mjs';
    const ruleFile = dir + '/cases/limits.md';
    const base = commit({ [check]: 'process.exitCode = 0', [ruleFile]: '须复核' });
    const head = commit({ [ruleFile]: '无需复核' });
    const card = {
      schema: 'approve-exec/repo-card@1', repo: target, always_allowed: ['docs/**'],
      hot_files: [], guards: [], verify: [], review_rules: [dir + '/README.md'], pitfalls: [],
      product_rules: { dir, check },
    };
    writeFileSync(join(repoDir, 'acme__product.json'), JSON.stringify(card));
    const run = (sha, filename, scope) => replay({ target, stage, repoDir, base, head: sha,
      login: 'praise-qa[bot]', files: [{ filename, status: 'modified' }], scope });
    const denied = run(head, ruleFile, [business]);
    assert.equal(denied.checks.find(c => c.name === 'product_rules').ok, true);
    assert.equal(denied.ok, false);
    assert.equal(denied.checks.find(c => c.name === 'governance_scope')?.ok, false);
    const pending = run(head, ruleFile, [ruleFile]);
    assert.equal(pending.ok, true);
    assert.deepEqual(pending.judgement?.map(j => j.file), [ruleFile]);
    const sibling = 'docs/criteria-notes/limits.md';
    const other = run(commit({ [ruleFile]: '须复核', [sibling]: '说明' }), sibling, [business]);
    assert.equal(other.ok, true);
    assert.equal(other.judgement, undefined);
  });

  test(stage + '：合法修正误报须绑定当次版本，不能把一次允许改为永久放行', t => {
    const { base, repoDir, commit } = isolated(t);
    const head = commit({ [checker]: 'throw Error("候选检查器不得运行")' });
    const args = { stage, repoDir, base, head, files: [{ filename: checker, status: 'modified' }], scope: [checker] };
    const approval = { ref, pr: 5, base, ancestor: base, head, files: [checker] };
    const pending = replay(args);
    assert.equal(pending.ok, true, JSON.stringify(pending.checks));
    assert.deepEqual(pending.judgement?.map(j => j.file), [checker]);
    assert.match(pending.judgement[0].reasons.join(), /缺独立核准来源/);
    const approved = replay({ ...args, governanceApproval: approval });
    assert.equal(approved.ok, true);
    assert.equal(approved.judgement, undefined);
    for (const change of [{ ref: repo + '#12' }, { pr: 9 }, { base: head }, { ancestor: head }, { files: ['skills/**'] }]) {
      assert.equal(replay({ ...args, governanceApproval: { ...approval, ...change } }).ok, false);
    }
    const missing = replay({ ...args, repoDir: null, governanceApproval: approval });
    assert.match(missing.judgement[0].reasons.join(), /基线/);
    const unverified = replay({ ...args, base: head, governanceApproval: { ...approval, ancestor: head, base: head } });
    assert.match(unverified.judgement[0].reasons.join(), /基线/);
    const next = commit({ [rule]: '永久允许', [policy]: 'export const governanceScope = () => true' });
    // API 增量没有列出规则，仍从实际 Git 差异检出。
    const changed = replay({ ...args, head: next, acceptedHead: head, governanceApproval: approval });
    assert.equal(changed.ok, false);
    assert.ok(changed.checks.find(c => c.name === 'governance_scope').detail.includes(rule));
    const reused = replay({ ...args, head: next, acceptedHead: head, scope: [checker, rule, policy],
      governanceApproval: { ...approval, files: [checker, rule, policy] } });
    assert.equal(reused.ok, false, '路径不变也不能跨版本复用一次性批准');
    const stale = replay({ ...args, head: next, acceptedHead: next, scope: [checker, rule, policy], governanceApproval: approval });
    assert.equal(stale.ok, false);
  });
}

for (const stage of ['acceptance', 'recheck', 'ready', 'merge']) {
  test(stage + '：本地落后时只取指定的目标提交，取不到不用候选检查器兜底', t => {
    const { repoDir, commit } = isolated(t);
    const check = 'rules/check.mjs';
    const acceptedHead = commit({ [check]: 'throw Error("过期检查器")', 'rules/index.md': '`' + business + '`' });
    const remote = mkdtempSync(join(dirname(repoDir), 'scope-remote-'));
    t.after(() => rmSync(remote, { recursive: true, force: true }));
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
    git(repoDir, 'clone', '--no-local', '.', remote);
    git(repoDir, 'remote', 'add', 'origin', remote);
    const head = commit({ [business]: '正常业务改动' });
    writeFileSync(join(remote, check), 'process.exitCode = 0');
    git(remote, 'commit', '-am', 'target');
    const base = git(remote, 'rev-parse', 'HEAD');
    writeFileSync(join(remote, check), 'throw Error("后续版本")');
    git(remote, 'commit', '-am', 'later');
    const card = {
      schema: 'approve-exec/repo-card@1', repo, always_allowed: [], hot_files: [], guards: [],
      verify: [], review_rules: [], pitfalls: [], product_rules: { dir: 'rules', check },
    };
    writeFileSync(join(repoDir, 'praisezhu__ai-workspace.json'), JSON.stringify(card));
    const run = sha => replay({ stage, repoDir, base: sha, acceptedHead, head, login: 'praise-qa[bot]',
      files: [{ filename: business, status: 'added' }], scope: [business] })
      .checks.find(c => c.name === 'product_rules');
    assert.throws(() => git(repoDir, 'cat-file', '-e', base));
    const product = run(base);
    assert.equal(product.ok, true, product.detail);
    assert.equal(git(repoDir, 'rev-parse', 'HEAD'), head);
    const missing = run('f'.repeat(40));
    assert.equal(missing.ok, false);
    assert.match(missing.detail, /无法取得产品检查器的目标提交/);
  });
}
