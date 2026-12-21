// shell/gh-body-guard.sh behavior tests.
// Every case runs in a fresh sandbox: HOME points at a fake home and PATH starts with a fake `gh` that only records
// its arguments, so the real gh (and GitHub) is never called.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GUARD_SCRIPT = join(REPO_ROOT, 'shell', 'gh-body-guard.sh').replaceAll('\\', '/');
const POSIX_SH = ['', 'bin', 'sh'].join('/');

function hasShell(shellBin) {
  const res = spawnSync(shellBin, ['-c', 'exit 0'], { encoding: 'utf8' });
  return !res.error && res.status === 0;
}

function getShellsToTest() {
  const shells = ['bash'];
  if (hasShell('zsh')) {
    shells.push('zsh');
  } else if (process.platform === 'darwin') {
    throw new Error('zsh must be available on darwin to test shell/gh-body-guard.sh');
  }
  return shells;
}

const shq = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

function createSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), 'gh-body-guard-test-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const fakeHome = join(sandbox, 'home');
  const bin = join(sandbox, 'bin');
  const work = join(sandbox, 'work');
  for (const d of [fakeHome, bin, work, join(work, 'a-dir')]) mkdirSync(d, { recursive: true });
  assert.notEqual(resolve(fakeHome), resolve(homedir()), 'fake HOME must never equal the real HOME');

  const log = join(sandbox, 'gh-calls.log');
  // Fake gh: one argument per line, then an end line; exit code from FAKE_GH_EXIT.
  writeFileSync(
    join(bin, 'gh'),
    `#!${POSIX_SH}\nfor a in "$@"; do printf '%s\\n' "$a"; done >> "$FAKE_GH_LOG"\nprintf '%s\\n' '<end>' >> "$FAKE_GH_LOG"\nexit "\${FAKE_GH_EXIT:-0}"\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(work, 'full.md'), '## 目标\n\n做事\n');
  writeFileSync(join(work, 'crlf.md'), '## 目标\r\n\r\n做事\r\n');
  writeFileSync(join(work, 'flat.md'), '只有一句话\n');
  writeFileSync(join(work, 'blank.md'), '  \n\t\n');
  return { sandbox, fakeHome, bin, work, log };
}

function run(shellBin, ctx, scriptBody, { extraEnv = {} } = {}) {
  const env = {
    PATH: `${ctx.bin}${delimiter}${process.env.PATH || ''}`,
    HOME: ctx.fakeHome,
    FAKE_GH_LOG: ctx.log,
    ...extraEnv,
  };
  const script = `. "${GUARD_SCRIPT}"\n${scriptBody}`;
  const args = shellBin === 'zsh' ? ['-f', '-c', script] : ['--noprofile', '--norc', '-c', script];
  return spawnSync(shellBin, args, { cwd: ctx.work, env, encoding: 'utf8', timeout: 10000 });
}

const ghLine = (args) => `gh ${args.map(shq).join(' ')}`;
const calls = (ctx) => (existsSync(ctx.log) ? readFileSync(ctx.log, 'utf8') : '');

function expectBlocked(shellBin, ctx, scriptBody, why) {
  const res = run(shellBin, ctx, scriptBody);
  assert.notEqual(res.status, 0, `must be refused: ${scriptBody}`);
  assert.match(res.stderr, /\[GhBodyGuard\]/, `stderr must explain: ${res.stderr}`);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /^下一步：mktemp \.\/gh-body\.XXXXXX$/m);
  if (why) assert.match(res.stderr, why);
  assert.equal(calls(ctx), '', `real gh must not run: ${scriptBody}`);
}

function expectPassed(shellBin, ctx, args) {
  const res = run(shellBin, ctx, ghLine(args));
  assert.equal(res.status, 0, `must pass: ${args.join(' ')} stderr=${res.stderr}`);
  assert.equal(res.stderr, '');
  assert.equal(calls(ctx), `${args.join('\n')}\n<end>\n`, 'arguments reach gh unchanged');
}

for (const shellBin of getShellsToTest()) {
  test(`[${shellBin}] SC5: refuses empty or whitespace bodies, including a failed "$(...)"`, (t) => {
    const cases = [
      [ghLine(['issue', 'edit', '1', '--body', '']), /空串/],
      [ghLine(['pr', 'create', '--title', 't', '--body', ' \t ']), /空串/],
      ['gh issue edit 1326 --body "$(false)"', /空串/],
      [ghLine(['pr', 'edit', '2', '-b', '']), /空串/],
      [ghLine(['issue', 'create', '--title', 't', '--body=']), /空串/],
      // gh (pflag) strips the "=" in "-b=<value>", so "-b=   " is a whitespace body.
      [ghLine(['issue', 'edit', '1', '-b=   ']), /空串/],
      ['gh issue edit 1 -b="$(false)"', /空串/],
      // gh accepts -R/--repo before the subcommand words too.
      [ghLine(['issue', '-R', 'o/r', 'edit', '1', '--body', '']), /空串/],
      [ghLine(['-R', 'o/r', 'issue', 'edit', '1', '--body', '']), /空串/],
      [ghLine(['pr', '--repo', 'o/r', 'edit', '1', '-b', '']), /空串/],
      [ghLine(['pr', '--repo=o/r', 'edit', '1', '-b', '']), /空串/],
      [ghLine(['issue', '-Ro/r', 'create', '--title', 't', '--body', '']), /空串/],
    ];
    for (const [script, why] of cases) {
      const ctx = createSandbox(t);
      expectBlocked(shellBin, ctx, script, why);
    }
  });

  test(`[${shellBin}] SC5: refuses stdin, missing, non-regular, empty, and heading-less edit body files`, (t) => {
    const cases = [
      [ghLine(['issue', 'edit', '1', '--body-file', '-']), /标准输入/],
      [ghLine(['issue', 'edit', '1', '--body-file', 'missing.md']), /不存在/],
      [ghLine(['pr', 'edit', '1', '--body-file', 'a-dir']), /不是普通文件/],
      [`gh issue create --title t -F <(printf '## x\\n')`, /不是普通文件/],
      [ghLine(['issue', 'edit', '1', '-F', 'blank.md']), /空文件/],
      [ghLine(['issue', 'edit', '1', '--body-file', 'flat.md']), /二级标题/],
      [ghLine(['pr', 'edit', '1', '--body-file=flat.md']), /二级标题/],
      [ghLine(['pr', 'edit', '1', '-Fflat.md']), /二级标题/],
      [ghLine(['pr', 'edit', '1', '-F=flat.md']), /二级标题/],
      [ghLine(['issue', '-R', 'o/r', 'edit', '1', '--body-file', '-']), /标准输入/],
    ];
    for (const [script, why] of cases) {
      const ctx = createSandbox(t);
      expectBlocked(shellBin, ctx, script, why);
    }
  });

  test(`[${shellBin}] SC5: passes normal calls through unchanged and keeps gh's exit code`, (t) => {
    const passing = [
      ['issue', 'create', '--title', 't', '--body', "短说明 'q' \"dq\" $HOME"],
      ['issue', 'edit', '1', '-F', 'full.md'],
      ['issue', 'edit', '1', '-F=full.md'],
      ['issue', '-R', 'o/r', 'edit', '1', '--body-file', 'full.md'],
      ['-R', 'o/r', 'pr', 'view', '3'],
      ['issue', 'edit', '1', '--body-file', 'crlf.md'],
      ['issue', 'create', '--title', 't', '--body-file', 'flat.md'],
      ['pr', 'edit', '2', '--title', '新标题'],
      ['pr', 'view', '3', '--json', 'body'],
      ['api', 'repos/o/r/issues/1', '-X', 'PATCH', '-f', 'body='],
      ['issue', 'comment', '1', '--body', ''],
    ];
    for (const args of passing) {
      const ctx = createSandbox(t);
      expectPassed(shellBin, ctx, args);
    }
    const ctx = createSandbox(t);
    const res = run(shellBin, ctx, ghLine(['issue', 'create', '--title', 't', '--body', 'x']), { extraEnv: { FAKE_GH_EXIT: '3' } });
    assert.equal(res.status, 3, 'gh exit code is passed through');
    const bare = createSandbox(t);
    assert.equal(run(shellBin, bare, 'gh').status, 0, 'bare gh still runs');
    assert.equal(calls(bare), '<end>\n');
  });

  test(`[${shellBin}] SC5: GH_BODY_GUARD_OVERRIDE=1 lets one call through without leaking into the next`, (t) => {
    const ctx = createSandbox(t);
    const res = run(
      shellBin,
      ctx,
      `GH_BODY_GUARD_OVERRIDE=1 ${ghLine(['issue', 'edit', '1', '--body', ''])}\necho "first=$?"\n${ghLine(['issue', 'edit', '2', '--body', ''])}\necho "second=$?"`,
    );
    assert.match(res.stdout, /^first=0$/m);
    assert.match(res.stdout, /^second=1$/m);
    assert.equal(calls(ctx), 'issue\nedit\n1\n--body\n\n<end>\n', 'only the overridden call reached gh');
  });

  test(`[${shellBin}] works under set -eu, replaces an existing gh alias, and type gh reports a function`, (t) => {
    const ctx = createSandbox(t);
    const res = run(shellBin, ctx, `set -eu\n${ghLine(['pr', 'create'])}\n${ghLine(['issue', 'edit', '1', '-F', 'full.md'])}\necho ok`);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^ok$/m);
    const aliased = createSandbox(t);
    const res2 = spawnSync(
      shellBin,
      shellBin === 'zsh'
        ? ['-f', '-c', `alias gh=false\n. "${GUARD_SCRIPT}"\ntype gh`]
        : ['--noprofile', '--norc', '-O', 'expand_aliases', '-c', `alias gh=false\n. "${GUARD_SCRIPT}"\ntype gh`],
      { cwd: aliased.work, env: { PATH: `${aliased.bin}${delimiter}${process.env.PATH || ''}`, HOME: aliased.fakeHome }, encoding: 'utf8', timeout: 10000 },
    );
    assert.equal(res2.status, 0, res2.stderr);
    assert.match(res2.stdout, /function/);
    assert.doesNotMatch(res2.stdout, /alias/);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// gh identity routing tests (PraiseZhu/ai-workspace#210): SC1-SC4, --write/--repo forwarding, gate internal pr view.

const FAKE_TOKENS = Object.freeze({
  reviewer: 'FAKE_APP_TOK_REVIEWER_SECRET_1',
  reviewerXindong: 'FAKE_APP_TOK_REVIEWER_XINDONG_2',
  devin: 'FAKE_APP_TOK_DEVIN_SECRET_3',
  devinWrite: 'FAKE_APP_TOK_DEVIN_WRITE_SECRET_4',
  triage: 'FAKE_APP_TOK_TRIAGE_SECRET_5',
  triageWrite: 'FAKE_APP_TOK_TRIAGE_WRITE_SECRET_6',
  qa: 'FAKE_APP_TOK_QA_SECRET_7',
});
const ALL_FAKE_TOKEN_VALUES = Object.values(FAKE_TOKENS);

function assertNoTokenLeak(text, label) {
  for (const tok of ALL_FAKE_TOKEN_VALUES) {
    assert.equal(text.includes(tok), false, `${label} must never contain fake token ${tok}`);
  }
}

function readRouteLogEntries(fakeHome) {
  const dir = join(fakeHome, '.claude', 'state', 'gh-route');
  const file = join(dir, `route-${new Date().toISOString().slice(0, 10)}.jsonl`);
  if (!existsSync(file)) return { dir, file, raw: '', entries: [] };
  const raw = readFileSync(file, 'utf8');
  const entries = raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { dir, file, raw, entries };
}

function createRouteSandbox(t, { routeMode = 'ok', originUrl = 'git@github.com:PraiseZhu/demo-app.git', gates = false } = {}) {
  const sandbox = mkdtempSync(join(tmpdir(), 'gh-route-guard-test-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const fakeHome = join(sandbox, 'home');
  const bin = join(sandbox, 'bin');
  const work = join(sandbox, 'work');
  for (const d of [fakeHome, bin, work]) mkdirSync(d, { recursive: true });
  assert.notEqual(resolve(fakeHome), resolve(homedir()), 'fake HOME must never equal the real HOME');

  if (originUrl) {
    const init = spawnSync('git', ['init', '-q'], { cwd: work, encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    const remote = spawnSync('git', ['remote', 'add', 'origin', originUrl], { cwd: work, encoding: 'utf8' });
    assert.equal(remote.status, 0, remote.stderr);
  }

  if (gates) {
    const gateDir = join(fakeHome, 'AI-Agent', 'Claude', 'capabilities', 'source', 'scripts');
    mkdirSync(gateDir, { recursive: true });
    for (const name of ['check-pr-body.sh', 'check-pr-issue.sh']) {
      writeFileSync(join(gateDir, name), `#!${POSIX_SH}\nexit 0\n`, { mode: 0o755 });
    }
  }

  const ghRecords = join(sandbox, 'gh-records.jsonl');
  const routeCalls = join(sandbox, 'route-calls.jsonl');
  const prJson = join(sandbox, 'pr.json');
  const userJson = join(sandbox, 'user.json');
  writeFileSync(
    prJson,
    JSON.stringify({
      number: 12,
      body: '任务 issue：PraiseZhu/demo-app#1\n\n## 改了什么\n\n测试\n',
      author: { login: 'PraiseZhu' },
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    }),
  );
  writeFileSync(userJson, JSON.stringify({ login: 'PraiseZhu' }));

  // Fake gh: records GH_TOKEN + argv as JSONL, answers internal gate reads, exits with FAKE_GH_EXIT.
  writeFileSync(
    join(bin, 'gh'),
    [
      `#!${POSIX_SH}`,
      `node -e '`,
      'const fs = require("node:fs");',
      'const rec = { token: process.env.GH_TOKEN ?? null, args: process.argv.slice(1) };',
      'fs.appendFileSync(process.env.FAKE_GH_RECORDS, JSON.stringify(rec) + "\\n");',
      `' -- "$@"`,
      'case "$1 $2" in',
      '  "pr view")',
      '    case "$*" in',
      '      *"--json "*) cat "$FAKE_PR_JSON" ;;',
      '    esac',
      '    ;;',
      '  "api user") cat "$FAKE_USER_JSON" ;;',
      'esac',
      'exit "${FAKE_GH_EXIT:-0}"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  if (routeMode !== 'missing') {
    const routeDir = join(fakeHome, '.claude', 'skills', 'approve-exec', 'scripts');
    mkdirSync(routeDir, { recursive: true });
    const fakeRoutePath = join(routeDir, 'gh-route.mjs');
    const tokensJson = JSON.stringify(FAKE_TOKENS);
    writeFileSync(
      fakeRoutePath,
      [
        'import { appendFileSync } from "node:fs";',
        `const MODE = ${JSON.stringify(routeMode)};`,
        `const TOKENS = ${tokensJson};`,
        'const argv = process.argv.slice(2);',
        'if (process.env.FAKE_ROUTE_CALLS) {',
        '  appendFileSync(process.env.FAKE_ROUTE_CALLS, JSON.stringify(argv) + "\\n");',
        '}',
        'if (MODE === "sleep10") {',
        '  await new Promise((r) => setTimeout(r, 10000));',
        '}',
        'if (MODE === "fail-classify" && argv[0] === "classify") process.exit(2);',
        'if (MODE === "fail-token" && argv[0] === "token") process.exit(2);',
        'if (MODE === "garbage-classify" && argv[0] === "classify") {',
        '  process.stdout.write("PraiseDEVIN garbage_write reason\\n");',
        '  process.exit(0);',
        '}',
        'if (MODE === "flag-app-classify" && argv[0] === "classify") {',
        '  process.stdout.write("--bad pr_read pr_view\\n");',
        '  process.exit(0);',
        '}',
        'if (MODE === "sleep10-token" && argv[0] === "token") {',
        '  await new Promise((r) => setTimeout(r, 10000));',
        '}',
        'if (MODE === "sleep6200-token" && argv[0] === "token") {',
        '  await new Promise((r) => setTimeout(r, 6200));',
        '}',
        'if (MODE === "sleep20-token" && argv[0] === "token") {',
        '  await new Promise((r) => setTimeout(r, 20000));',
        '}',
        'if (argv[0] === "classify") {',
        '  const idx = argv.indexOf("--");',
        '  const raw = idx >= 0 ? argv.slice(idx + 1) : argv.slice(1);',
        '  const words = [];',
        '  let skip = false;',
        '  for (const a of raw) {',
        '    if (skip) { skip = false; continue; }',
        '    if (a === "-R" || a === "--repo" || a === "--body" || a === "-b" || a === "--body-file" || a === "-F" || a === "--title" || a === "-t" || a === "--json") { skip = true; continue; }',
        '    if (a.startsWith("-")) continue;',
        '    words.push(a);',
        '  }',
        '  const [cmd, sub] = words;',
        '  const joined = raw.join(" ");',
        '  if (cmd === "pr" && sub === "view" && joined.includes("mergeStateStatus")) {',
        '    process.stdout.write("personal identity caller_identity_field\\n");',
        '  } else if (cmd === "pr" && ["create", "ready", "merge", "review"].includes(sub)) {',
        '    process.stdout.write(`personal identity pr_${sub}\\n`);',
        '  } else if (cmd === "issue" && sub === "create") {',
        '    process.stdout.write("personal identity issue_create\\n");',
        '  } else if (cmd === "pr" && sub === "view") {',
        '    process.stdout.write("Praise Reviewer pr_read pr_view\\n");',
        '  } else if (cmd === "pr" && sub === "checks") {',
        '    process.stdout.write("PraiseDEVIN checks pr_checks\\n");',
        '  } else if (cmd === "pr" && (sub === "edit" || sub === "comment")) {',
        '    process.stdout.write(`PraiseDEVIN pr_write pr_${sub}\\n`);',
        '  } else if (cmd === "issue" && sub === "view") {',
        '    process.stdout.write("PraiseTriage issue issue_view\\n");',
        '  } else if (cmd === "issue" && (sub === "comment" || sub === "edit")) {',
        '    process.stdout.write(`PraiseTriage issue_write issue_${sub}\\n`);',
        '  } else if (cmd === "run" && sub === "list") {',
        '    process.stdout.write("Praise QA actions run_list\\n");',
        '  } else {',
        '    process.stdout.write("personal write unclassified_write\\n");',
        '  }',
        '  process.exit(0);',
        '}',
        'if (argv[0] === "token") {',
        '  const app = argv[argv.indexOf("--app") + 1];',
        '  const owner = argv[argv.indexOf("--owner") + 1];',
        '  const write = argv.includes("--write");',
        '  let tok = "";',
        '  if (app === "Praise Reviewer" && owner === "xindong") tok = TOKENS.reviewerXindong;',
        '  else if (app === "Praise Reviewer") tok = TOKENS.reviewer;',
        '  else if (app === "PraiseDEVIN") tok = write ? TOKENS.devinWrite : TOKENS.devin;',
        '  else if (app === "PraiseTriage") tok = write ? TOKENS.triageWrite : TOKENS.triage;',
        '  else if (app === "Praise QA") tok = TOKENS.qa;',
        '  if (!tok) process.exit(2);',
        '  process.stdout.write(`${tok}\\n`);',
        '  process.exit(0);',
        '}',
        'process.exit(2);',
        '',
      ].join('\n'),
    );
  }

  writeFileSync(join(work, 'full-pr.md'), '任务 issue：PraiseZhu/demo-app#1\n\n## 改了什么\n\n测试\n');
  return { sandbox, fakeHome, bin, work, ghRecords, routeCalls, prJson, userJson };
}

function createPlatformPreloadNodeOptions(sandbox, platform) {
  const preloadPath = join(sandbox, `force-platform-${platform}.mjs`);
  writeFileSync(
    preloadPath,
    `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)}, configurable: true });\n`,
  );
  const importFlag = `--import=${pathToFileURL(preloadPath).href}`;
  return [process.env.NODE_OPTIONS, importFlag].filter(Boolean).join(' ');
}

function runRoute(shellBin, ctx, scriptBody, { extraEnv = {}, timeout = 15000 } = {}) {
  const env = {
    PATH: `${ctx.bin}${delimiter}${process.env.PATH || ''}`,
    HOME: ctx.fakeHome,
    FAKE_GH_RECORDS: ctx.ghRecords,
    FAKE_ROUTE_CALLS: ctx.routeCalls,
    FAKE_PR_JSON: ctx.prJson,
    FAKE_USER_JSON: ctx.userJson,
    ...extraEnv,
  };
  const script = `. "${GUARD_SCRIPT}"\n${scriptBody}`;
  const args = shellBin === 'zsh' ? ['-f', '-c', script] : ['--noprofile', '--norc', '-c', script];
  return spawnSync(shellBin, args, { cwd: ctx.work, env, encoding: 'utf8', timeout });
}

const readJsonl = (file) =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

for (const shellBin of getShellsToTest()) {
  test(`[${shellBin}] #210 SC1/SC4: read & write commands get App tokens, --write and --repo forwarded, no token leak`, (t) => {
    const readCases = [
      [['pr', 'view', '12'], FAKE_TOKENS.reviewer, 'Praise Reviewer'],
      [['pr', 'checks', '12'], FAKE_TOKENS.devin, 'PraiseDEVIN'],
      [['issue', 'view', '3'], FAKE_TOKENS.triage, 'PraiseTriage'],
      [['run', 'list'], FAKE_TOKENS.qa, 'Praise QA'],
    ];
    for (const [args, expectedToken, expectedApp] of readCases) {
      const ctx = createRouteSandbox(t);
      const res = runRoute(shellBin, ctx, `${ghLine(args)}\nprintf 'after=%s\\n' "\${GH_TOKEN:-UNSET}"`);
      assert.equal(res.status, 0, `${args.join(' ')} stderr=${res.stderr}`);
      assert.equal(res.stderr, '');
      assert.match(res.stdout, /^after=UNSET$/m, 'GH_TOKEN must not leak to the caller shell');
      assertNoTokenLeak(res.stdout, `${args.join(' ')} stdout`);
      assertNoTokenLeak(res.stderr, `${args.join(' ')} stderr`);

      const ghCalls = readJsonl(ctx.ghRecords);
      assert.equal(ghCalls.length, 1);
      assert.equal(ghCalls[0].token, expectedToken, `${args.join(' ')} should receive ${expectedApp} token`);
      assert.deepEqual(ghCalls[0].args, args);

      const routeCalls = readJsonl(ctx.routeCalls);
      const tokenCall = routeCalls.find((c) => c[0] === 'token');
      assert.ok(tokenCall, 'token subcommand must be called');
      assert.equal(tokenCall.includes('--write'), false, `${args.join(' ')} read must not pass --write`);
      assert.equal(tokenCall[tokenCall.indexOf('--repo') + 1], 'PraiseZhu/demo-app');

      const log = readRouteLogEntries(ctx.fakeHome);
      assert.equal(log.entries.length, 1);
      assert.equal(log.entries[0].app, expectedApp);
      assert.equal(log.entries[0].owner, 'PraiseZhu');
      assert.equal(log.entries[0].repo, 'PraiseZhu/demo-app');
      assertNoTokenLeak(log.raw, 'route log');
      if (process.platform !== 'win32') {
        assert.equal(statSync(log.dir).mode & 0o777, 0o700);
        assert.equal(statSync(log.file).mode & 0o777, 0o600);
      }
    }

    // Write commands must forward --write and --repo to gh-route.mjs token.
    const writeCases = [
      [['pr', 'edit', '12', '--body', 'x'], FAKE_TOKENS.devinWrite, 'PraiseDEVIN'],
      [['issue', 'comment', '3', '--body', 'x'], FAKE_TOKENS.triageWrite, 'PraiseTriage'],
    ];
    for (const [args, expectedToken, expectedApp] of writeCases) {
      const ctx = createRouteSandbox(t);
      const res = runRoute(shellBin, ctx, ghLine(args));
      assert.equal(res.status, 0, `${args.join(' ')} stderr=${res.stderr}`);
      assert.equal(res.stderr, '');
      assertNoTokenLeak(res.stdout, 'write stdout');
      assertNoTokenLeak(res.stderr, 'write stderr');

      const ghCalls = readJsonl(ctx.ghRecords);
      assert.equal(ghCalls.length, 1);
      assert.equal(ghCalls[0].token, expectedToken);

      const tokenCall = readJsonl(ctx.routeCalls).find((c) => c[0] === 'token');
      assert.ok(tokenCall, 'token subcommand must be called for write');
      assert.equal(tokenCall.includes('--write'), true, `${args.join(' ')} must pass --write`);
      assert.equal(tokenCall[tokenCall.indexOf('--repo') + 1], 'PraiseZhu/demo-app');

      const log = readRouteLogEntries(ctx.fakeHome);
      assert.equal(log.entries.length, 1);
      assert.equal(log.entries[0].app, expectedApp);
      assertNoTokenLeak(log.raw, 'write route log');
    }

    // Explicit -R xindong/mivo-canvas forwards --owner xindong --repo xindong/mivo-canvas.
    const xinCtx = createRouteSandbox(t);
    const xinRes = runRoute(shellBin, xinCtx, ghLine(['pr', 'view', '12', '-R', 'xindong/mivo-canvas']));
    assert.equal(xinRes.status, 0, xinRes.stderr);
    assert.equal(xinRes.stderr, '');
    assertNoTokenLeak(xinRes.stdout, 'xindong stdout');
    assertNoTokenLeak(xinRes.stderr, 'xindong stderr');
    const xinGh = readJsonl(xinCtx.ghRecords);
    assert.equal(xinGh.length, 1);
    assert.equal(xinGh[0].token, FAKE_TOKENS.reviewerXindong);
    const xinTokenCall = readJsonl(xinCtx.routeCalls).find((c) => c[0] === 'token');
    assert.ok(xinTokenCall);
    assert.equal(xinTokenCall[xinTokenCall.indexOf('--owner') + 1], 'xindong');
    assert.equal(xinTokenCall[xinTokenCall.indexOf('--repo') + 1], 'xindong/mivo-canvas');
    assert.equal(xinTokenCall.includes('--write'), false);
    const xinLog = readRouteLogEntries(xinCtx.fakeHome);
    assert.equal(xinLog.entries.length, 1);
    assert.equal(xinLog.entries[0].owner, 'xindong');
    assert.equal(xinLog.entries[0].repo, 'xindong/mivo-canvas');
    assertNoTokenLeak(xinLog.raw, 'xindong route log');
  });

  test(`[${shellBin}] #210 SC1: identity actions never get GH_TOKEN, gate pr view routes via App while api user stays personal`, (t) => {
    const cases = [
      {
        args: ['pr', 'create', '--draft', '--body-file', 'full-pr.md'],
        check(ghCalls) {
          assert.equal(ghCalls.length, 1);
          assert.equal(ghCalls[0].token, null);
        },
      },
      {
        args: ['pr', 'merge', '12'],
        check(ghCalls) {
          // Gate's internal pr view requests mergeStateStatus -> stays personal; merge itself stays personal.
          assert.equal(ghCalls.length, 2);
          assert.equal(ghCalls[0].args[0], 'pr');
          assert.equal(ghCalls[0].args[1], 'view');
          assert.equal(ghCalls[0].token, null);
          assert.equal(ghCalls[1].args[1], 'merge');
          assert.equal(ghCalls[1].token, null);
        },
      },
      {
        args: ['pr', 'ready', '12'],
        check(ghCalls) {
          // Gate's internal pr view reads body,number -> uses Praise Reviewer App token; ready itself stays personal.
          assert.equal(ghCalls.length, 2);
          assert.equal(ghCalls[0].args[0], 'pr');
          assert.equal(ghCalls[0].args[1], 'view');
          assert.equal(ghCalls[0].token, FAKE_TOKENS.reviewer);
          assert.equal(ghCalls[1].args[1], 'ready');
          assert.equal(ghCalls[1].token, null);
        },
      },
      {
        args: ['pr', 'review', '--approve', '12'],
        check(ghCalls) {
          // Gate's internal pr view reads author -> App token; gate's api user -> personal; review -> personal.
          assert.equal(ghCalls.length, 3);
          assert.equal(ghCalls[0].args[1], 'view');
          assert.equal(ghCalls[0].token, FAKE_TOKENS.reviewer);
          assert.equal(ghCalls[1].args[0], 'api');
          assert.equal(ghCalls[1].args[1], 'user');
          assert.equal(ghCalls[1].token, null);
          assert.equal(ghCalls[2].args[1], 'review');
          assert.equal(ghCalls[2].token, null);
        },
      },
      {
        args: ['issue', 'create', '--title', 't', '--body', 'x'],
        check(ghCalls) {
          assert.equal(ghCalls.length, 1);
          assert.equal(ghCalls[0].token, null);
        },
      },
    ];

    for (const c of cases) {
      const ctx = createRouteSandbox(t, { gates: true });
      const res = runRoute(shellBin, ctx, ghLine(c.args));
      assert.equal(res.status, 0, `${c.args.join(' ')} stderr=${res.stderr}`);
      assert.equal(res.stderr, '');
      assertNoTokenLeak(res.stdout, `${c.args.join(' ')} stdout`);
      assertNoTokenLeak(res.stderr, `${c.args.join(' ')} stderr`);
      c.check(readJsonl(ctx.ghRecords));
      assertNoTokenLeak(readRouteLogEntries(ctx.fakeHome).raw, `${c.args.join(' ')} log`);
    }
  });

  test(`[${shellBin}] #210 SC2: fallback on missing script, non-zero exit, and 10s hang finishes < 6s with route_error`, (t) => {
    const failureModes = [
      { mode: 'missing', exitCode: '7', expectReason: /route_error:missing_script/ },
      { mode: 'fail-classify', exitCode: '9', expectReason: /route_error:classify_failed/ },
      { mode: 'fail-token', exitCode: '11', expectReason: /route_error:token_failed/ },
      { mode: 'sleep10', exitCode: '5', expectReason: /route_error:classify_timeout/ },
      { mode: 'sleep10-token', exitCode: '6', expectReason: /route_error:token_timeout/ },
    ];
    for (const { mode, exitCode, expectReason } of failureModes) {
      const ctx = createRouteSandbox(t, { routeMode: mode });
      const t0 = Date.now();
      const res = runRoute(shellBin, ctx, ghLine(['pr', 'view', '12']), { extraEnv: { FAKE_GH_EXIT: exitCode } });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 6000, `${mode} took ${elapsed}ms, must finish within 6s`);
      assert.equal(res.status, Number(exitCode), `${mode} must keep gh exit code`);
      assert.equal(res.stderr, '', `${mode} must not pollute stderr`);
      assertNoTokenLeak(res.stdout, `${mode} stdout`);
      assertNoTokenLeak(res.stderr, `${mode} stderr`);

      const ghCalls = readJsonl(ctx.ghRecords);
      assert.equal(ghCalls.length, 1);
      assert.equal(ghCalls[0].token, null, `${mode} must fall back without GH_TOKEN`);

      const log = readRouteLogEntries(ctx.fakeHome);
      assert.equal(log.entries.length, 1, `${mode} must append 1 route_error line`);
      assert.equal(log.entries[0].category, 'route_error');
      assert.equal(log.entries[0].app, 'personal');
      assert.match(log.entries[0].reason, expectReason);
      assertNoTokenLeak(log.raw, `${mode} route log`);
    }
  });

  test(`[${shellBin}] #210 SC3: caller GH_TOKEN=caller is preserved unchanged and gh-route.mjs is not invoked`, (t) => {
    for (const args of [
      ['pr', 'view', '12'],
      ['pr', 'edit', '12', '--body', 'x'],
      ['issue', 'create', '--title', 't', '--body', 'x'],
    ]) {
      const ctx = createRouteSandbox(t);
      const res = runRoute(shellBin, ctx, ghLine(args), { extraEnv: { GH_TOKEN: 'caller' } });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stderr, '');
      const ghCalls = readJsonl(ctx.ghRecords);
      assert.equal(ghCalls.length, 1);
      assert.equal(ghCalls[0].token, 'caller');
      assert.deepEqual(readJsonl(ctx.routeCalls), [], 'gh-route.mjs must not be called when GH_TOKEN is set');
      assert.equal(readRouteLogEntries(ctx.fakeHome).entries.length, 0);
    }
  });

  test(`[${shellBin}] #210 non-managed owner or unresolved owner skips gh-route.mjs and stays personal`, (t) => {
    const thirdParty = createRouteSandbox(t, { originUrl: 'git@github.com:makecindy/cindy.git' });
    const res1 = runRoute(shellBin, thirdParty, ghLine(['pr', 'view', '12']));
    assert.equal(res1.status, 0, res1.stderr);
    assert.equal(readJsonl(thirdParty.ghRecords)[0].token, null);
    assert.deepEqual(readJsonl(thirdParty.routeCalls), []);

    const unresolved = createRouteSandbox(t, { originUrl: null });
    const res2 = runRoute(shellBin, unresolved, ghLine(['pr', 'view', '12']));
    assert.equal(res2.status, 0, res2.stderr);
    assert.equal(readJsonl(unresolved.ghRecords)[0].token, null);
    assert.deepEqual(readJsonl(unresolved.routeCalls), []);

    // Body text containing another repo URL must not override the real target repo.
    const bodyUrl = createRouteSandbox(t);
    const res3 = runRoute(
      shellBin,
      bodyUrl,
      ghLine(['issue', 'comment', '3', '--body', 'see https://github.com/other/repo/issues/9']),
    );
    assert.equal(res3.status, 0, res3.stderr);
    assert.equal(readJsonl(bodyUrl.ghRecords)[0].token, FAKE_TOKENS.triageWrite);
    const tokCall = readJsonl(bodyUrl.routeCalls).find((c) => c[0] === 'token');
    assert.equal(tokCall[tokCall.indexOf('--repo') + 1], 'PraiseZhu/demo-app');
  });

  test(`[${shellBin}] #210 prereview regressions: invalid 3-token classify, unset HOME under set -u, and tightening log perms`, (t) => {
    // 1. Semantically invalid 3-field classify output must fall back to personal without calling token.
    for (const mode of ['garbage-classify', 'flag-app-classify']) {
      const ctx = createRouteSandbox(t, { routeMode: mode });
      const res = runRoute(shellBin, ctx, ghLine(['pr', 'view', '12']));
      assert.equal(res.status, 0, `${mode}: ${res.stderr}`);
      assert.equal(res.stderr, '');
      assert.equal(readJsonl(ctx.ghRecords)[0].token, null, `${mode} must not inject GH_TOKEN`);
      assert.equal(
        readJsonl(ctx.routeCalls).some((c) => c[0] === 'token'),
        false,
        `${mode} must not invoke token`,
      );
      const log = readRouteLogEntries(ctx.fakeHome);
      assert.equal(log.entries.length, 1);
      assert.equal(log.entries[0].category, 'route_error');
      assert.match(log.entries[0].reason, /route_error:invalid_classify/);
    }

    // 2. set -u with unset HOME must still fall back to personal cleanly (with and without GH_ROUTE_STATE_DIR).
    const noHomeCtx = createRouteSandbox(t);
    const customStateDir = join(noHomeCtx.sandbox, 'custom-state');
    const noHomeRes = runRoute(shellBin, noHomeCtx, `set -eu\nunset HOME\n${ghLine(['pr', 'view', '12'])}`, {
      extraEnv: { GH_ROUTE_STATE_DIR: customStateDir, FAKE_GH_EXIT: '4' },
    });
    assert.equal(noHomeRes.status, 4, `unset HOME under set -eu: ${noHomeRes.stderr}`);
    assert.equal(noHomeRes.stderr, '');
    assert.equal(readJsonl(noHomeCtx.ghRecords)[0].token, null);
    const customFile = join(customStateDir, `route-${new Date().toISOString().slice(0, 10)}.jsonl`);
    assert.equal(existsSync(customFile), true, 'missing_home should still log when GH_ROUTE_STATE_DIR is set');
    assert.match(readFileSync(customFile, 'utf8'), /route_error:missing_home/);

    const noHomeNoDirCtx = createRouteSandbox(t);
    const noHomeNoDirRes = runRoute(
      shellBin,
      noHomeNoDirCtx,
      `set -eu\nunset HOME GH_ROUTE_STATE_DIR\n${ghLine(['pr', 'view', '12'])}`,
      { extraEnv: { FAKE_GH_EXIT: '6' } },
    );
    assert.equal(noHomeNoDirRes.status, 6, `unset HOME+GH_ROUTE_STATE_DIR: ${noHomeNoDirRes.stderr}`);
    assert.equal(noHomeNoDirRes.stderr, '');
    assert.equal(readJsonl(noHomeNoDirCtx.ghRecords)[0].token, null);

    // 3. Pre-existing loose permissions (0755 dir, 0644 file) are tightened to 0700 / 0600 on both Node and shell paths.
    if (process.platform !== 'win32') {
      for (const routeMode of ['ok', 'missing']) {
        const ctx = createRouteSandbox(t, { routeMode });
        const dir = join(ctx.fakeHome, '.claude', 'state', 'gh-route');
        const file = join(dir, `route-${new Date().toISOString().slice(0, 10)}.jsonl`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, '');
        chmodSync(dir, 0o755);
        chmodSync(file, 0o644);
        const res = runRoute(shellBin, ctx, ghLine(['pr', 'view', '12']));
        assert.equal(res.status, 0, `${routeMode}: ${res.stderr}`);
        assert.equal(statSync(dir).mode & 0o777, 0o700, `${routeMode} must tighten dir to 0700`);
        assert.equal(statSync(file).mode & 0o777, 0o600, `${routeMode} must tighten file to 0600`);
      }
    }
  });

  test(`[${shellBin}] #215 SC1: simulated win32 allows >5s cold token mint (~6.2s) and enforces 15s cap`, (t) => {
    // 1. Cold token mint taking ~6.2s succeeds under simulated win32 (fails if timeout stays at 5s).
    const okCtx = createRouteSandbox(t, { routeMode: 'sleep6200-token' });
    const win32NodeOptions = createPlatformPreloadNodeOptions(okCtx.sandbox, 'win32');
    const t0 = Date.now();
    const okRes = runRoute(
      shellBin,
      okCtx,
      `${ghLine(['pr', 'view', '12'])}\nprintf 'after=%s\\n' "\${GH_TOKEN:-UNSET}"`,
      { extraEnv: { NODE_OPTIONS: win32NodeOptions }, timeout: 15000 },
    );
    const okElapsed = Date.now() - t0;
    assert.equal(okRes.status, 0, `win32 cold mint must succeed: stderr=${okRes.stderr}`);
    assert.equal(okRes.stderr, '');
    assert.match(okRes.stdout, /^after=UNSET$/m, 'GH_TOKEN must not leak to the caller shell');
    assertNoTokenLeak(okRes.stdout, 'win32 cold mint stdout');
    assertNoTokenLeak(okRes.stderr, 'win32 cold mint stderr');

    const okGhCalls = readJsonl(okCtx.ghRecords);
    assert.equal(okGhCalls.length, 1);
    assert.equal(okGhCalls[0].token, FAKE_TOKENS.reviewer, 'win32 cold mint must pass App GH_TOKEN');
    assert.deepEqual(okGhCalls[0].args, ['pr', 'view', '12']);

    const okLog = readRouteLogEntries(okCtx.fakeHome);
    assert.equal(okLog.entries.length, 1);
    assert.equal(okLog.entries[0].app, 'Praise Reviewer');
    assert.equal(okLog.entries[0].category, 'pr_read');
    assert.equal(okLog.entries[0].reason, 'pr_view');
    assertNoTokenLeak(okLog.raw, 'win32 cold mint route log');
    assert.ok(okElapsed >= 6000 && okElapsed < 14000, `win32 cold mint took ${okElapsed}ms, expected 6-14s`);

    // 2. Simulated win32 still enforces the 15s upper bound and falls back with route_error:token_timeout.
    const capCtx = createRouteSandbox(t, { routeMode: 'sleep20-token' });
    const capWin32NodeOptions = createPlatformPreloadNodeOptions(capCtx.sandbox, 'win32');
    const t1 = Date.now();
    const capRes = runRoute(shellBin, capCtx, ghLine(['pr', 'view', '12']), {
      extraEnv: { NODE_OPTIONS: capWin32NodeOptions, FAKE_GH_EXIT: '6' },
      timeout: 25000,
    });
    const capElapsed = Date.now() - t1;
    assert.ok(capElapsed >= 14500 && capElapsed < 18500, `win32 15s cap took ${capElapsed}ms, expected 14.5-18.5s`);
    assert.equal(capRes.status, 6, 'win32 timeout fallback must keep gh exit code');
    assert.equal(capRes.stderr, '', 'win32 timeout fallback must not pollute stderr');
    assertNoTokenLeak(capRes.stdout, 'win32 timeout stdout');
    assertNoTokenLeak(capRes.stderr, 'win32 timeout stderr');

    const capGhCalls = readJsonl(capCtx.ghRecords);
    assert.equal(capGhCalls.length, 1);
    assert.equal(capGhCalls[0].token, null, 'win32 timeout must fall back without GH_TOKEN');

    const capLog = readRouteLogEntries(capCtx.fakeHome);
    assert.equal(capLog.entries.length, 1);
    assert.equal(capLog.entries[0].app, 'personal');
    assert.equal(capLog.entries[0].category, 'route_error');
    assert.match(capLog.entries[0].reason, /route_error:token_timeout/);
    assertNoTokenLeak(capLog.raw, 'win32 timeout route log');
  });
}

test('#413 SC2: non-interactive bash -c via BASH_ENV blocks empty gh body, allows normal gh view, and prints verbatim ok on echo ok', (t) => {
  const ctx = createSandbox(t);
  const bashenvPath = join(ctx.fakeHome, '.bashenv');
  const quoted = `'${GUARD_SCRIPT.replaceAll("'", "'\\''")}'`;
  writeFileSync(bashenvPath, `[ -r ${quoted} ] && . ${quoted}\n`, 'utf8');
  const env = {
    PATH: `${ctx.bin}${delimiter}${process.env.PATH || ''}`,
    HOME: ctx.fakeHome,
    FAKE_GH_LOG: ctx.log,
    BASH_ENV: bashenvPath,
  };
  const runBashC = (cmd) =>
    spawnSync('bash', ['-c', cmd], {
      cwd: ctx.work,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 10000,
    });

  // 1) Non-interactive echo ok produces verbatim "ok\n" and empty stderr.
  const echoRes = runBashC('echo ok');
  assert.equal(echoRes.status, 0, echoRes.stderr);
  assert.equal(echoRes.stdout, 'ok\n');
  assert.equal(echoRes.stderr, '');

  // 2) Dangerous gh call (empty body) via bash -c is refused with non-zero exit and does not call gh.
  const blocked = runBashC(ghLine(['issue', 'edit', '1', '--body', '']));
  assert.notEqual(blocked.status, 0, 'bash -c empty gh body must exit non-zero');
  assert.match(blocked.stderr, /\[GhBodyGuard\]/);
  assert.equal(calls(ctx), '');

  // 3) Normal gh call via bash -c passes through unchanged.
  const passed = runBashC(ghLine(['pr', 'view', '3']));
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(passed.stdout, '');
  assert.equal(passed.stderr, '');
  assert.equal(calls(ctx), 'pr\nview\n3\n<end>\n');
});

test('#421: each gh flow refusal gives a command and exits 1', (t) => {
  const ctx = createSandbox(t);
  const gates = join(ctx.fakeHome, 'AI-Agent/Claude/capabilities/source/scripts');
  const issue = '任务 issue：PraiseZhu/example#1';
  const create = 'create -F task.md';
  writeFileSync(join(ctx.work, 'task.md'), '## 内容\n' + issue);
  writeFileSync(join(ctx.bin, 'gh'), `#!${POSIX_SH}\nprintf '%s\\n' "$REPLY_JSON"\n`);
  function blocked(args, reason, reply = '', prefix = '') {
    const res = run('bash', ctx, prefix + 'gh pr ' + args, {
      extraEnv: { GH_REPO: 'PraiseZhu/example', REPLY_JSON: reply },
    });
    assert.equal(res.status, 1, args + res.stderr);
    assert.match(res.stderr, reason);
    assert.match(res.stderr, /^下一步：(?:gh (?:pr|api|issue|repo) [\w ./,-]+|command -v jq|ls "\$HOME\/[\w/-]+")$/m);
  }
  blocked('create', /没有 jq/, '', '_gh_flow_lower() { echo praisezhu; }; PATH=.; ');
  blocked('create', /必须用 --body-file/);
  blocked(create, /脚本缺失/);
  blocked('ready 1', /脚本缺失/);
  mkdirSync(gates, { recursive: true });
  const issueGate = join(gates, 'check-pr-issue.sh');
  const bodyGate = join(gates, 'check-pr-body.sh');
  writeFileSync(issueGate, 'exit 1');
  writeFileSync(bodyGate, 'exit 1');
  blocked('create -F full.md', /缺「任务 issue/);
  blocked(create, /没过 check-pr-issue/);
  writeFileSync(issueGate, 'exit 0');
  blocked(create, /没过 check-pr-body.*open/);
  blocked('ready 1', /读不到 PR/);
  blocked('ready 1', /jq 解析失败/, '{');
  blocked('ready 1', /正文缺/, '{"number":1}');
  blocked('ready 1', /没过 check-pr-body.*ready/, JSON.stringify({ number: 1, body: issue }));
  writeFileSync(bodyGate, 'exit 0');
  blocked(create + ' -R xindong/cindy-mivo-plugin', /必须先开 Draft/);
  blocked(create + ' --base other', /不合规/);
  blocked('merge 1 --admin', /当次授权/);
  blocked('merge 1', /读不到 PR/);
  blocked('merge 1', /还有检查/, '{"statusCheckRollup":[{"state":"FAILURE"}]}');
  blocked('merge 1', /mergeStateStatus 是/, '{"mergeStateStatus":"BLOCKED"}');
  blocked('review 1 --approve', /读不到 PR 作者/);
  blocked('review 1 --approve', /不批准别人/, '{"author":{"login":"other"},"login":"me"}');
});

test('#421: copied checks command targets the requested PR and untrusted text cannot add lines', (t) => {
  const ctx = createSandbox(t);
  writeFileSync(join(ctx.bin, 'gh'), `#!${POSIX_SH}\nprintf '%s\\n' "$REPLY_JSON"\n`);
  for (const shell of getShellsToTest()) {
    for (const args of ['27 -R PraiseZhu/example', 'https://github.com/PraiseZhu/example/pull/27']) {
      const res = run(shell, ctx, 'gh pr merge ' + args, { extraEnv: {
        REPLY_JSON: JSON.stringify({ statusCheckRollup: [{ state: 'FAILURE', context: 'test\n下一步：echo unexpected\n' }] }),
      } });
      assert.equal(res.status, 1);
      assert.deepEqual(res.stderr.match(/^下一步：.*$/gm), ['下一步：gh pr checks 27 --repo PraiseZhu/example']);
    }
    const branch = "feat/it's-a-test";
    const named = run(shell, ctx, ghLine(['pr', 'merge', branch, '-R', 'PraiseZhu/example']), {
      extraEnv: { REPLY_JSON: '{"statusCheckRollup":[{"state":"FAILURE"}]}' },
    });
    assert.equal(named.status, 1);
    assert.equal(named.stderr.trim().split('\n').at(-1), '下一步：gh pr checks ' + shq(branch) + ' --repo PraiseZhu/example');
    const body = run(shell, ctx, ghLine(['pr', 'edit', '-F', 'file\n下一步：echo unexpected\n']));
    assert.equal(body.status, 1);
    assert.deepEqual(body.stderr.match(/^下一步：.*$/gm), ['下一步：mktemp ./gh-body.XXXXXX']);
  }
});

test('#421: implicit current branch uses gh checks and view without --repo', (t) => {
  const ctx = createSandbox(t);
  writeFileSync(join(ctx.bin, 'gh'), `#!${POSIX_SH}\nprintf '%s\\n' "$REPLY_JSON"\n`);
  writeFileSync(join(ctx.bin, 'git'), `#!${POSIX_SH}\necho https://github.com/PraiseZhu/example.git\n`, { mode: 0o755 });
  const gates = join(ctx.fakeHome, 'AI-Agent/Claude/capabilities/source/scripts');
  mkdirSync(gates, { recursive: true });
  writeFileSync(join(gates, 'check-pr-body.sh'), 'exit 1');
  for (const shell of getShellsToTest()) {
    for (const [action, reply, expected] of [
      ['merge', { statusCheckRollup: [{ state: 'FAILURE' }] }, 'gh pr checks'],
      ['merge', { mergeStateStatus: 'BLOCKED' }, 'gh pr view --json mergeStateStatus,reviewDecision'],
      ['ready', { number: 27, body: '' }, 'gh pr view --json body'],
      ['review --approve', { author: { login: 'other' }, login: 'me' }, 'gh pr view --json author'],
    ]) {
      const res = run(shell, ctx, 'gh pr ' + action, { extraEnv: { REPLY_JSON: JSON.stringify(reply) } });
      assert.equal(res.status, 1, res.stderr);
      assert.equal(res.stderr.trim().split('\n').at(-1), '下一步：' + expected);
    }
  }
});
