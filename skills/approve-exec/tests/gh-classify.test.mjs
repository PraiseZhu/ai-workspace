import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installBindings, source } from './lead-fixture.mjs';
import { REPO, parentFixture } from './fixtures/issues/build.mjs';
import { tmpdir } from 'node:os';
import { classifyGhArgs, ownerRepo } from '../scripts/lib/gh-classify.mjs';

test('gh 命令按职责分配 App', () => {
  const cases = [
    [['issue', 'list'], 'PraiseTriage'],
    [['search', 'issues', 'bug'], 'personal'],
    [['pr', 'view', '1'], 'Praise Reviewer'],
    [['pr', 'diff', '1'], 'Praise Reviewer'],
    [['pr', 'edit', '1'], 'PraiseDEVIN'],
    [['pr', 'comment', '1', '--body', 'ok'], 'PraiseDEVIN'],
    [['pr', 'checks', '1'], 'PraiseDEVIN'],
    [['api', 'repos/o/r/check-runs'], 'PraiseDEVIN'],
    [['api', 'repos/o/r/commits/sha/status'], 'PraiseDEVIN'],
    [['run', 'list'], 'Praise QA'],
    [['workflow', 'view', 'ci.yml'], 'Praise QA'],
    [['api', 'repos/o/r/actions/runs'], 'Praise QA'],
    [['api', 'repos/o/r/issues/1'], 'PraiseTriage'],
    [['api', 'repos/o/r/pulls/1'], 'Praise Reviewer'],
    [['api', 'repos/o/r/contents/a'], 'PraiseDEVIN'],
    [['api', 'repos/o/r/contents/b'], 'PraiseDEVIN'],
    [['api', 'graphql', '-f', 'query={ repository { name } }'], 'PraiseDEVIN'],
  ];
  for (const [args, app] of cases) assert.equal(classifyGhArgs(args).app, app, args.join(' '));
});

test('身份动作和未知写操作保留个人账号', () => {
  for (const args of [
    ['issue', 'create'], ['pr', 'create'], ['pr', 'merge', '1'], ['pr', 'review', '1', '--approve'],
    ['pr', 'ready', '1'], ['api', '-X', 'POST', 'repos/o/r/statuses/sha'],
    ['api', 'graphql', '-f', 'query=projectV2'], ['api', 'graphql', '-f', 'query=mutation { viewer { login } }'], ['api', 'graphql', '-F', 'query=mutation { viewer { login } }'], ['pr', 'view', '1', '--json', 'mergeStateStatus'],
  ]) {
    const result = classifyGhArgs(args);
    assert.equal(result.app, 'personal', args.join(' '));
    assert.equal(result.personal, true);
  }
  assert.equal(classifyGhArgs(['api', 'repos/o/r/things', '-X', 'POST']).reason, 'unclassified_write');
  assert.equal(classifyGhArgs(['api', 'repos/o/r/issues/1', '-f', 'body=x']).app, 'PraiseTriage');
});

test('方法参数、GraphQL 多字段和未知输入都按安全边界处理', () => {
  for (const [args, write] of [
    [['api', '--method=DELETE', 'repos/o/r/git/refs/heads/x'], true],
    [['api', '-XDELETE', 'repos/o/r/git/refs/heads/x'], true],
    [['api', '-X', 'GET', 'repos/o/r/pulls/1'], false],
  ]) assert.equal(classifyGhArgs(args).write, write, args.join(' '));
  assert.equal(classifyGhArgs(['api', '-XPOST', 'repos/o/r/issues/1/comments']).category, 'issue_write');
  assert.equal(classifyGhArgs(['api', '-XPOST', 'repos/o/r/issues/1/comments']).app, 'PraiseTriage');
  assert.equal(classifyGhArgs(['api', '-XGET', 'repos/o/r/issues/1']).app, 'PraiseTriage');
  for (const args of [
    ['api', 'graphql', '-F', 'owner=PraiseZhu', '-f', 'query=mutation { mergePullRequest(...) }'],
    ['api', 'graphql', '-F', 'id=x', '-f', 'query=mutation { resolveReviewThread(...) }'],
  ]) assert.equal(classifyGhArgs(args).app, 'personal', args.join(' '));
  assert.equal(classifyGhArgs(['api', 'graphql', '--input', 'q.json']).reason, 'graphql_query_unavailable');
});

test('未明确列出的写命令走个人，label 和 pr status 遵守分配表', () => {
  for (const args of [['release', 'create', 'v1'], ['release', 'delete', 'v1'], ['repo', 'edit', '--description', 'x'], ['pr', 'lock', '3'], ['workflow', 'run', 'ci.yml'], ['gist', 'create'], ['cache', 'delete']]) {
    const result = classifyGhArgs(args);
    assert.equal(result.app, 'personal', args.join(' '));
    assert.equal(result.reason, 'unclassified_write', args.join(' '));
  }
  assert.equal(classifyGhArgs(['label', 'list']).app, 'PraiseTriage');
  assert.equal(classifyGhArgs(['label', 'create', 'bug']).write, true);
  assert.equal(classifyGhArgs(['pr', 'status', '3']).app, 'personal');
  assert.equal(classifyGhArgs(['repo', 'rename', 'x']).reason, 'unclassified_write');
  assert.equal(classifyGhArgs(['ssh-key', 'add', 'k.pub']).reason, 'unclassified_write');
  assert.equal(classifyGhArgs(['codespace', 'create']).reason, 'unclassified_write');
  assert.equal(classifyGhArgs(['pr', '-R', 'o/r', 'view', '1']).app, 'Praise Reviewer');
  assert.equal(classifyGhArgs(['issue', '-R', 'o/r', 'list']).app, 'PraiseTriage');
  assert.equal(classifyGhArgs(['run', '-R', 'o/r', 'list']).app, 'Praise QA');
  assert.equal(classifyGhArgs(['pr', '-R', 'o/r', 'merge', '1']).reason, 'pr_merge');
  for (const [args, app] of [[['repo', 'view', 'PraiseZhu/ai-workspace'], 'PraiseDEVIN'], [['repo', 'list'], 'personal'], [['search', 'repos', 'foo'], 'personal'], [['search', 'prs', 'foo'], 'personal'], [['status'], 'personal'], [['org', 'list'], 'personal'], [['gist', 'list'], 'personal'], [['codespace', 'list'], 'personal'], [['extension', 'list'], 'PraiseDEVIN'], [['config', 'list'], 'PraiseDEVIN']]) assert.equal(classifyGhArgs(args).app, app, args.join(' '));
});

test('前置仓库选项、文件 GraphQL、hostname/header endpoint 和 ssh URL 都安全解析', () => {
  assert.equal(classifyGhArgs(['issue', '--repo', 'o/r', 'create']).app, 'personal');
  assert.equal(classifyGhArgs(['pr', '-R', 'o/r', 'merge', '1']).app, 'personal');
  assert.equal(classifyGhArgs(['pr', '-R', 'o/r', 'review', '1', '--approve']).app, 'personal');
  assert.equal(classifyGhArgs(['api', 'graphql', '-F', 'query=@q.txt']).reason, 'graphql_query_unavailable');
  assert.equal(classifyGhArgs(['api', 'graphql', '--field=query=@q.txt']).reason, 'graphql_query_unavailable');
  assert.equal(classifyGhArgs(['api', '--hostname', 'github.com', 'user']).app, 'personal');
  assert.equal(classifyGhArgs(['api', '-H', 'Accept: x', 'user']).app, 'personal');
  assert.equal(ownerRepo(['pr', 'view', '1'], { env: { GH_REPO: 'ssh://git@github.com/xindong/cindy-mivo-plugin.git' } }), 'xindong/cindy-mivo-plugin');
  for (const path of ['user/', 'user?foo=bar', '/user/repos', 'user/orgs', 'notifications/events']) assert.equal(classifyGhArgs(['api', path]).reason, 'caller_identity_api');
});

test('gh api 所有常见带值选项不会吞掉 endpoint', () => {
  for (const args of [
    ['api', '-p', 'nebula', 'user'], ['api', '--cache', '1h', 'user'], ['api', '-q', '.', 'user'],
    ['api', '--jq', '.', 'user'], ['api', '-t', '{}', 'user'], ['api', '--template', '{{.login}}', 'user'],
  ]) assert.equal(classifyGhArgs(args).app, 'personal', args.join(' '));
});

test('调用者身份相关命令和字段走个人，普通读取保持 App', () => {
  for (const args of [
    ['pr', 'list', '--author', '@me'], ['issue', 'list', '--assignee', '@me'], ['repo', 'view', 'o/r', '--json', 'viewerPermission'],
    ['issue', 'view', '1', '--json', 'viewerDidAuthor'], ['api', 'issues'], ['api', 'gists/starred'], ['api', 'search/issues'], ['api', 'feeds'],
  ]) assert.equal(classifyGhArgs(args).app, 'personal', args.join(' '));
  assert.equal(classifyGhArgs(['repo', 'view', 'o/r']).app, 'PraiseDEVIN');
  assert.equal(classifyGhArgs(['repo', 'list']).app, 'personal');
  assert.equal(classifyGhArgs(['repo', 'list', 'PraiseZhu']).app, 'personal');
  assert.equal(classifyGhArgs(['pr', 'list', '--author=@me']).app, 'personal');
  assert.equal(classifyGhArgs(['issue', 'list', '--assignee=@me']).app, 'personal');
  assert.equal(classifyGhArgs(['repo', 'view', 'X', '--json=viewerPermission']).app, 'personal');
  assert.equal(classifyGhArgs(['repo', 'view', 'X', '--jq=.viewerPermission']).app, 'personal');
  assert.equal(classifyGhArgs(['repo', 'view', 'X', '--template={{.viewerPermission}}']).app, 'personal');
  assert.equal(classifyGhArgs(['repo', 'view', 'X', '-R', 'PraiseZhu/image-viewer']).app, 'PraiseDEVIN');
  assert.equal(classifyGhArgs(['pr', 'list']).app, 'Praise Reviewer');
  assert.equal(classifyGhArgs(['issue', 'list']).app, 'PraiseTriage');
  assert.equal(classifyGhArgs(['api', 'repos/o/r/issues']).app, 'PraiseTriage');
});

test('ownerRepo 覆盖 gh 的仓库写法和环境回退', () => {
  assert.equal(ownerRepo(['pr', 'view', '5', '-R', 'xindong/mivo-canvas-plugin']), 'xindong/mivo-canvas-plugin');
  assert.equal(ownerRepo(['pr', 'view', '5', '--repo=xindong/x']), 'xindong/x');
  assert.equal(ownerRepo(['api', '/repos/xindong/x/pulls/1']), 'xindong/x');
  assert.equal(ownerRepo(['issue', 'view', 'https://github.com/xindong/x/issues/3']), 'xindong/x');
  assert.equal(ownerRepo(['pr', 'view', '5'], { env: { GH_REPO: 'xindong/x' } }), 'xindong/x');
  assert.equal(ownerRepo(['pr', 'view', '5'], { env: {}, cwd: process.cwd() }), 'PraiseZhu/ai-workspace');
});

test('#201 SC3：完整 api.github.com URL 归一化为身份判定、App 路由和仓库提取', () => {
  for (const args of [
    ['api', 'https://api.github.com/user'],
    ['api', 'HTTPS://API.GITHUB.COM/user/repos?per_page=10'],
    ['api', 'https://api.github.com/notifications'],
    ['api', 'https://api.github.com/graphql', '-f', 'query=query{viewer{login}}'],
    ['api', 'HTTPS://API.GITHUB.COM/graphql?foo=1', '-f', 'query=query{viewer{login}}'],
  ]) {
    const result = classifyGhArgs(args);
    assert.equal(result.app, 'personal', args.join(' '));
    assert.equal(result.personal, true, args.join(' '));
  }

  const pulls = classifyGhArgs(['api', 'https://api.github.com/repos/PraiseZhu/ai-workspace/pulls']);
  assert.equal(pulls.app, 'Praise Reviewer');
  assert.equal(pulls.personal, false);
  assert.equal(pulls.write, false);

  assert.equal(
    classifyGhArgs(['api', 'https://api.github.com/repos/PraiseZhu/ai-workspace/issues/201']).app,
    'PraiseTriage',
  );
  assert.equal(
    classifyGhArgs(['api', 'https://api.github.com/graphql', '-f', 'query={ repository { name } }']).app,
    'PraiseDEVIN',
  );

  assert.equal(
    ownerRepo(['api', 'https://api.github.com/repos/PraiseZhu/ai-workspace/pulls'], { env: {}, cwd: tmpdir() }),
    'PraiseZhu/ai-workspace',
  );
  assert.equal(
    ownerRepo(['api', 'https://api.github.com/repos/PraiseZhu/ai-workspace?foo=bar'], { env: {}, cwd: tmpdir() }),
    'PraiseZhu/ai-workspace',
  );
  assert.equal(
    ownerRepo(['api', 'HTTPS://API.GITHUB.COM/repos/xindong/mivo-canvas-plugin/pulls?state=open'], { env: {}, cwd: tmpdir() }),
    'xindong/mivo-canvas-plugin',
  );
  assert.equal(
    ownerRepo(['api', 'https://api.github.com/user'], { env: {}, cwd: tmpdir() }),
    '',
  );
});

test('大仓的 classify 和 brief 读取同一份超过 1 MiB 的 Git 清单', async t => {
  installBindings(t);
  const scratch = fileURLToPath(new URL('../_tmp/', import.meta.url));
  const dir = mkdtempSync(join(scratch, 'repo-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: scratch };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  const git = (args, input) => execFileSync('git', args, { cwd: repo, env, input });
  git(['init', '-q']);
  // 只填索引，避免在磁盘创建两万个文件。
  const blob = git(['hash-object', '-w', '--stdin'], '').toString().trim();
  const rows = Array.from({ length: 20000 }, (_, i) =>
    `100644 ${blob}\tsrc/${'a'.repeat(48)}/${i}.ts\n`);
  git(['update-index', '--index-info'], rows.join(''));
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: repo, env, maxBuffer: 2 * 1024 * 1024 });
  assert.ok(files.length > 1024 * 1024);

  const fixture = join(dir, 'issues.json');
  const capacity = join(dir, 'capacity.json');
  writeFileSync(fixture, JSON.stringify(parentFixture()));
  writeFileSync(capacity, JSON.stringify({
    ok: true, m3max: { ok: true, freeMemPercent: 50, load1m: 4 }, m4pro: { ok: true, freeMemPercent: 60 },
  }));
  const cli = fileURLToPath(new URL('../scripts/batch.mjs', import.meta.url));
  const run = (cmd, cwd, ...args) => spawnSync(process.execPath, [cli, cmd, '--item', REPO + '#11',
    '--repo-dir', cwd, '--gh-fixture', fixture, ...args], { encoding: 'utf8', env });
  await t.test('classify 返回执行类型', () => {
    const result = run('classify', repo, '--repo', REPO);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).kind, '混合');
  });
  await t.test('brief 输出派单说明', () => {
    const lead = JSON.stringify({ ok: true, session_id: 'L', current_route: {
      ...source('cc'), harness: 'cc', model: 'claude-opus-5-5', provider_id: 'anthropic', effort: 'high',
    } });
    const result = run('brief', repo, '--root', REPO + '#10', '--project', repo, '--lead', 'L',
      '--lead-digest', lead, '--lead-device', 'a'.repeat(64), '--headroom-fixture', capacity);
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).request.message, /任务 issue：acme\/app#11/);
  });
  await t.test('非仓库目录保留 Git 退出码', () => {
    const result = run('classify', dir, '--repo', REPO);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /无法读取 --repo-dir .*git ls-files.*128/);
  });
});
