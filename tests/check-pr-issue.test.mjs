// scripts/gates/check-pr-issue.sh：改存档、同步、删除、迁移的 issue 要写「绝不能发生的事」（PraiseZhu/ai-workspace#176）。
// 全部用 --file 读本地正文，不调 gh。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'gates', 'check-pr-issue.sh');
const NO_INVARIANT = join(REPO_ROOT, 'tests', 'fixtures', 'issue-persist-no-invariant.md');
const WITH_INVARIANT = join(REPO_ROOT, 'tests', 'fixtures', 'issue-persist-with-invariant.md');
const EXAMPLE = join(REPO_ROOT, 'templates', 'task', 'examples', 'task-issue-example.md');

const scratch = mkdtempSync(join(tmpdir(), 'check-pr-issue-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

function check(file) {
  const res = spawnSync('bash', [SCRIPT, 'o/r#1', '--file', file], { encoding: 'utf8' });
  assert.ifError(res.error);
  return res;
}

function save(name, body) {
  const path = join(scratch, name);
  writeFileSync(path, body);
  return path;
}

const withInvariant = readFileSync(WITH_INVARIANT, 'utf8');
const noInvariant = readFileSync(NO_INVARIANT, 'utf8');

test('a persist issue without 绝不能发生的事 is refused with an example', () => {
  const res = check(NO_INVARIANT);
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stderr, /绝不能发生的事/);
  assert.match(res.stderr, /提到「存档」/);
  assert.match(res.stderr, /读取失败时，绝不能把画布当成空的存回去/);
});

test('the same issue passes once 绝不能发生的事 has an item', () => {
  const res = check(WITH_INVARIANT);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^ok: o\/r#1/);
});

test('the section needs at least one filled - item; a heading or a placeholder alone is not enough', () => {
  for (const [name, replacement] of [
    ['heading-only.md', '## 绝不能发生的事\n\n无\n'],
    ['placeholder.md', '## 绝不能发生的事\n\n- <例：读取失败时，绝不能把画布当成空的存回去>\n'],
    ['empty-dash.md', '## 绝不能发生的事\n\n- \n'],
  ]) {
    const body = withInvariant.replace(/## 绝不能发生的事\n\n- .*\n/, replacement);
    assert.notEqual(body, withInvariant);
    const res = check(save(name, body));
    assert.equal(res.status, 1, `${name}: ${res.stdout}`);
    assert.match(res.stderr, /绝不能发生的事/);
  }
});

test('each trigger word in 目标 or 范围 requires the section, English ones case-insensitively', () => {
  const plainGoal = noInvariant.replace('画布存档在读取失败时会重试', '画布在读取失败时会重试');
  assert.equal(check(save('plain.md', plainGoal)).status, 0, 'without a trigger word the section is optional');
  for (const word of ['存档', '同步', '删除', '迁移', '写锁', 'persist', 'Sync', 'DELETE', 'migration']) {
    const inGoal = plainGoal.replace('画布在读取失败时会重试', `画布在读取失败时会重试（${word}）`);
    const goalRes = check(save('goal.md', inGoal));
    assert.equal(goalRes.status, 1, `${word} in 目标 must trigger`);
    const inScope = plainGoal.replace('读取失败时重试\n', `读取失败时重试，${word}\n`);
    assert.notEqual(inScope, plainGoal);
    const scopeRes = check(save('scope.md', inScope));
    assert.equal(scopeRes.status, 1, `${word} in 范围 must trigger`);
  }
});

test('trigger words outside 目标 and 范围 do not require the section', () => {
  const plainGoal = noInvariant.replace('画布存档在读取失败时会重试', '画布在读取失败时会重试');
  const body = plainGoal.replace('用户反馈画布内容丢失。', '用户反馈画布存档、同步后内容丢失。');
  assert.notEqual(body, plainGoal);
  const res = check(save('reason-only.md', body));
  assert.equal(res.status, 0, res.stderr);
});

test('the template example still passes', () => {
  const res = check(EXAMPLE);
  assert.equal(res.status, 0, res.stderr);
});

// PraiseZhu/ai-workspace#232：子 issue 模板和示例在「界面与交互预期」后有「界面稿」段，格式同总 issue 约定第 1 条。
const CHILD_TEMPLATE = join(REPO_ROOT, 'templates', 'task', 'task-issue-child.md');

function section(body, heading) {
  const lines = body.split('\n');
  const start = lines.indexOf(`## ${heading}`);
  if (start < 0) return null;
  const end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
  return { start, end, text: lines.slice(start + 1, end < 0 ? undefined : end).join('\n') };
}

for (const [label, file] of [['template', CHILD_TEMPLATE], ['example', EXAMPLE]]) {
  test(`the child issue ${label} has a 界面稿 section right after 界面与交互预期`, () => {
    const body = readFileSync(file, 'utf8');
    const expect = section(body, '界面与交互预期');
    const draft = section(body, '界面稿');
    assert.ok(expect, '界面与交互预期 missing');
    assert.ok(draft, '界面稿 missing');
    assert.equal(draft.start, expect.end, '界面稿 must be the next section after 界面与交互预期');
    const text = draft.text.replace(/<!--[\s\S]*?-->/g, '');
    assert.match(text, /^当前版本：v(\d+|<N>) · https:\/\/(?:<demo-site-host>|demo\.example\.invalid)\/#\/[^/\s]+\/[^/\s]+\/issue-[^/\s]+\/v(\d+|<N>)$/m);
    assert.match(text, /^请确认：\n- \S/m);
    assert.match(text, /^历史版本：\S/m);
  });
}

test('the example 界面稿 links to its own current version and has 1–5 points', () => {
  const text = section(readFileSync(EXAMPLE, 'utf8'), '界面稿').text;
  const m = text.match(/^当前版本：v(\d+) · \S+\/v(\d+)$/m);
  assert.ok(m, 'current version line missing');
  assert.equal(m[1], m[2]);
  const points = text.split('\n').filter((line) => line.startsWith('- '));
  assert.ok(points.length >= 1 && points.length <= 5, `请确认 needs 1–5 points, got ${points.length}`);
});

// PraiseZhu/ai-workspace#209：不带 --file 时经 gh-app 调 GitHub，缺 gh-app 或出错退回 gh，GH_TOKEN 透传且不泄露令牌。
const POSIX_SH = ['', 'bin', 'sh'].join('/');
const FAKE_TOKEN = 'ghs_FAKE_APP_TOKEN_CHECK_ISSUE_112233';

function setupGhSandbox(t, { installGhApp = true, ghAppMode = 'ok' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-pr-issue-ghapp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeHome = join(dir, 'home');
  const binDir = join(dir, 'bin');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const appLog = join(dir, 'gh-app.log');
  const ghLog = join(dir, 'gh.log');
  const issueJson = join(dir, 'issue.json');
  writeFileSync(issueJson, JSON.stringify({ state: 'OPEN', createdAt: '2026-12-21T00:00:00Z', body: readFileSync(EXAMPLE, 'utf8') }));

  writeFileSync(
    join(binDir, 'gh'),
    [
      `#!${POSIX_SH}`,
      `printf '%s|%s\\n' "\${GH_TOKEN:-}" "$*" >> "${ghLog}"`,
      `cat "${issueJson}"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  if (installGhApp) {
    const ghAppDir = join(fakeHome, '.claude', 'skills', 'approve-exec', 'scripts', 'bin');
    mkdirSync(ghAppDir, { recursive: true });
    const ghAppPath = join(ghAppDir, 'gh-app');
    if (ghAppMode === 'ok') {
      writeFileSync(
        ghAppPath,
        [
          `#!${POSIX_SH}`,
          `printf '%s\\n' "$*" >> "${appLog}"`,
          `cat "${issueJson}"`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    } else if (ghAppMode === 'error') {
      writeFileSync(
        ghAppPath,
        [
          `#!${POSIX_SH}`,
          `printf '%s\\n' "$*" >> "${appLog}"`,
          `printf 'gh-route: token error %s\\n' "${FAKE_TOKEN}" >&2`,
          'exit 2',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    }
  }
  return { dir, fakeHome, binDir, appLog, ghLog };
}

function readLogLines(filePath) {
  return existsSync(filePath) ? readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function runRemoteCheck(ctx, extraEnv = {}, scriptPath = SCRIPT) {
  const env = {
    ...process.env,
    HOME: ctx.fakeHome,
    USERPROFILE: ctx.fakeHome,
    PATH: `${ctx.binDir}${delimiter}${process.env.PATH || ''}`,
    ...extraEnv,
  };
  if (!('GH_TOKEN' in extraEnv)) delete env.GH_TOKEN;
  const res = spawnSync('bash', [scriptPath, 'PraiseZhu/demo#12'], { encoding: 'utf8', env });
  assert.ifError(res.error);
  return res;
}

test('SC1 & SC3: check-pr-issue.sh calls gh-app when installed (including via symlink) and never leaks tokens', (t) => {
  const ctx = setupGhSandbox(t, { installGhApp: true });
  const runtimeDir = join(ctx.dir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const linkedScript = join(runtimeDir, 'check-pr-issue.sh');
  symlinkSync(SCRIPT, linkedScript);

  const res = runRemoteCheck(ctx, {}, linkedScript);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.match(res.stdout, /^ok: PraiseZhu\/demo#12/);
  assert.equal(readLogLines(ctx.appLog).length, 1);
  assert.match(readLogLines(ctx.appLog)[0], /^issue view 12 -R PraiseZhu\/demo /);
  assert.equal(readLogLines(ctx.ghLog).length, 0);
  assert.ok(!res.stdout.includes(FAKE_TOKEN) && !res.stderr.includes(FAKE_TOKEN));
});

test('SC1 & SC3: check-pr-issue.sh falls back to gh with exactly one gh_app_missing line when absent', (t) => {
  const ctx = setupGhSandbox(t, { installGhApp: false });
  const res = runRemoteCheck(ctx);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr.trim(), 'gh_app_missing');
  assert.equal(readLogLines(ctx.ghLog).length, 1);
});

test('SC1 & SC3: check-pr-issue.sh calls gh directly when GH_TOKEN is set and does not leak token', (t) => {
  const ctx = setupGhSandbox(t, { installGhApp: true });
  const res = runRemoteCheck(ctx, { GH_TOKEN: FAKE_TOKEN });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.equal(readLogLines(ctx.appLog).length, 0);
  const ghCalls = readLogLines(ctx.ghLog);
  assert.equal(ghCalls.length, 1);
  assert.ok(ghCalls[0].startsWith(`${FAKE_TOKEN}|issue view 12 `));
  assert.ok(!res.stdout.includes(FAKE_TOKEN) && !res.stderr.includes(FAKE_TOKEN));
});

test('SC1 & SC3: check-pr-issue.sh falls back to gh when gh-app errors without leaking token', (t) => {
  const ctx = setupGhSandbox(t, { installGhApp: true, ghAppMode: 'error' });
  const res = runRemoteCheck(ctx);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr.trim(), 'gh_app_error');
  assert.equal(readLogLines(ctx.appLog).length, 1);
  assert.equal(readLogLines(ctx.ghLog).length, 1);
  assert.ok(!res.stdout.includes(FAKE_TOKEN) && !res.stderr.includes(FAKE_TOKEN));
});

test('SC1 新单每项必填一种验证层，分界前与无时间的离线检查兼容', () => {
  const run = (body, createdAt) => spawnSync('bash', [SCRIPT, 'o/r#1', '--file', save('layers.md', body)], {
    encoding: 'utf8', env: { ...process.env, CHECK_PR_ISSUE_CREATED_AT: createdAt },
  });
  const valid = readFileSync(EXAMPLE, 'utf8');
  const cutoff = '2026-12-21T00:00:00Z';
  assert.equal(run(valid, cutoff).status, 0);
  for (const replacement of ['', '验证：unknown', '验证：unit + static']) {
    const body = valid.replace('验证：unit', replacement);
    const result = run(body, cutoff);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SC1/);
    assert.equal(run(body, '2026-12-20T23:59:59Z').status, 0);
    assert.equal(run(body, '').status, 0);
  }
});

test('SC1 线上使用 GitHub 创建时间，离线覆盖值不能放行新单', (t) => {
  const ctx = setupGhSandbox(t);
  const body = readFileSync(EXAMPLE, 'utf8').replace('验证：static', '');
  writeFileSync(join(ctx.dir, 'issue.json'), JSON.stringify({ state: 'OPEN', createdAt: '2026-12-22T00:00:00Z', body }));
  const result = runRemoteCheck(ctx, { CHECK_PR_ISSUE_CREATED_AT: '2020-01-01T00:00:00Z' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SC4/);
  writeFileSync(join(ctx.dir, 'issue.json'), JSON.stringify({ state: 'OPEN', body }));
  assert.equal(runRemoteCheck(ctx).status, 1);
});

test('SC1 引用示例和自动验证说明不能冒充或覆盖实际验证层', () => {
  const valid = readFileSync(EXAMPLE, 'utf8');
  const run = (body) => spawnSync('bash', [SCRIPT, 'o/r#1', '--file', save('quoted.md', body)], {
    encoding: 'utf8', env: { ...process.env, CHECK_PR_ISSUE_CREATED_AT: '2026-12-21T00:00:00Z' },
  });
  for (const example of ['「验证：<层>」', '`验证：unit`', '自动验证：static', '“验证：contract”']) {
    const body = valid.replace('验证：unit', `${example}。验证：unit`);
    assert.equal(run(body).status, 0, example);
    assert.equal(run(valid.replace('验证：unit', example)).status, 1, example);
  }
  assert.equal(run(valid.replace('验证：unit', '验证：paid。验证：unit')).status, 1);
});

test('Bash 3.2 中文标点前的变量仍能输出缺段提示', () => {
  const file = join(scratch, 'empty.md');
  writeFileSync(file, '');
  const result = spawnSync('/bin/bash', [SCRIPT, 'demo/test#1', '--file', file], {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'en_US.UTF-8' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /缺「## 目标」段/);
  assert.doesNotMatch(result.stderr, /unbound variable/);
  assert.doesNotMatch(readFileSync(SCRIPT, 'utf8'), /\$[\w]+[^\x00-\x7f]/);
});
