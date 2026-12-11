// shell/gh-body-guard.sh behavior tests.
// Every case runs in a fresh sandbox: HOME points at a fake home and PATH starts with a fake `gh` that only records
// its arguments, so the real gh (and GitHub) is never called.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
