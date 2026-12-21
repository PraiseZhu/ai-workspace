import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GUARD_SCRIPT = join(REPO_ROOT, 'shell', 'rm-guard.sh').replaceAll('\\', '/');

function hasShell(shellBin) {
  const res = spawnSync(shellBin, ['-c', 'exit 0'], { encoding: 'utf8' });
  return !res.error && res.status === 0;
}

function getShellsToTest() {
  const shells = ['bash'];
  if (hasShell('zsh')) {
    shells.push('zsh');
  } else if (process.platform === 'darwin') {
    throw new Error('zsh must be available on darwin to test shell/rm-guard.sh');
  }
  return shells;
}

function createSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), 'rm-guard-test-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const fakeHome = join(sandbox, 'fake-home');
  const outsideDir = join(sandbox, 'outside');
  const realHome = homedir();
  assert.notEqual(resolve(fakeHome), resolve(realHome), 'fakeHome must never equal real HOME');
  assert.notEqual(realpathSync(sandbox), realpathSync(realHome), 'sandbox must never equal real HOME');

  mkdirSync(join(fakeHome, 'Library'), { recursive: true });
  mkdirSync(join(fakeHome, 'Desktop'), { recursive: true });
  mkdirSync(join(fakeHome, 'a', 'b'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(join(fakeHome, 'keep.txt'), 'home-sentinel\n', 'utf8');
  writeFileSync(join(fakeHome, 'Library', 'keep-lib.txt'), 'lib-sentinel\n', 'utf8');
  writeFileSync(join(fakeHome, 'Desktop', 'keep-desk.txt'), 'desk-sentinel\n', 'utf8');
  writeFileSync(join(fakeHome, 'a', 'file.txt'), 'sub-file\n', 'utf8');
  writeFileSync(join(fakeHome, 'a', 'b', 'nested.txt'), 'nested-file\n', 'utf8');

  return { sandbox, fakeHome, outsideDir };
}

function assertFakeHomeIntact(fakeHome) {
  assert.equal(existsSync(fakeHome), true, 'fakeHome directory must still exist');
  assert.equal(readFileSync(join(fakeHome, 'keep.txt'), 'utf8'), 'home-sentinel\n');
  assert.equal(readFileSync(join(fakeHome, 'Library', 'keep-lib.txt'), 'utf8'), 'lib-sentinel\n');
  assert.equal(readFileSync(join(fakeHome, 'Desktop', 'keep-desk.txt'), 'utf8'), 'desk-sentinel\n');
}

function runWithGuard(shellBin, script, { fakeHome, cwd, extraEnv = {} }) {
  assert.ok(fakeHome && resolve(fakeHome) !== resolve(homedir()), 'runWithGuard requires isolated fakeHome');
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: fakeHome,
    ...extraEnv,
  };
  const preamble = `. "${GUARD_SCRIPT}"\n`;
  const args = shellBin === 'zsh' ? ['-f', '-c', `${preamble}${script}`] : ['--noprofile', '--norc', '-c', `${preamble}${script}`];
  return spawnSync(shellBin, args, {
    cwd: cwd || fakeHome,
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
}

for (const shellBin of getShellsToTest()) {
  test(`[${shellBin}] SC1: rejects rm -rf "$HOME", rm -rf ~, rm -rf ~/ and keeps fake HOME intact`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);

    for (const cmd of ['rm -rf "$HOME"', 'rm -rf ~', 'rm -rf ~/', 'rm -rf ~/.', 'cd "$HOME" && rm -rf .']) {
      const res = runWithGuard(shellBin, cmd, { fakeHome, cwd: outsideDir });
      assert.equal(res.status, 1, `${shellBin} (${cmd}) must exit 1; stdout=${res.stdout} stderr=${res.stderr}`);
      assert.match(res.stderr, /拒绝/, `${shellBin} (${cmd}) stderr must explain refusal`);
      assertFakeHomeIntact(fakeHome);
    }
  });

  test(`[${shellBin}] SC2: rejects first-level HOME entries, ~/foo/.., symlinks to HOME, and multi-target atomic reject`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);

    const linkToHome = join(outsideDir, 'link-to-home');
    symlinkSync(fakeHome, linkToHome);

    const relLinkToHome = join(outsideDir, 'rel-link-to-home');
    symlinkSync('../fake-home', relLinkToHome);

    const linkToSub = join(outsideDir, 'link-to-sub');
    symlinkSync(join(fakeHome, 'a'), linkToSub);

    const outTarget = join(outsideDir, 'real-target');
    mkdirSync(outTarget, { recursive: true });
    const firstLevelLink = join(fakeHome, 'first-level-link');
    symlinkSync(outTarget, firstLevelLink);

    const existingFoo = join(fakeHome, 'existing-foo');
    mkdirSync(existingFoo, { recursive: true });

    const cases = [
      'rm -rf ~/Library',
      'rm -rf ~/Library/',
      'rm -rf "$HOME/Desktop"',
      'rm -rf ~/foo/..',
      'rm -rf ~/existing-foo/..',
      'rm -rf -- "$HOME"',
      'rm -rf -- ~/Library',
      'rm -rf "$LINK_TO_HOME"',
      'rm -rf "$LINK_TO_HOME/"',
      'rm -rf "$REL_LINK_TO_HOME"',
      'rm -rf "$LINK_TO_SUB/.."',
      'rm -rf ~/first-level-link',
      'rm -rf "$LINK_TO_HOME/first-level-link"',
      'cd "$LINK_TO_HOME" && rm -rf first-level-link',
      'rm -rf ~/a/b "$HOME"',
    ];

    for (const cmd of cases) {
      const res = runWithGuard(shellBin, cmd, {
        fakeHome,
        cwd: outsideDir,
        extraEnv: {
          LINK_TO_HOME: linkToHome,
          REL_LINK_TO_HOME: relLinkToHome,
          LINK_TO_SUB: linkToSub,
        },
      });
      assert.equal(res.status, 1, `${shellBin} (${cmd}) must exit 1; stdout=${res.stdout} stderr=${res.stderr}`);
      assert.match(res.stderr, /拒绝/, `${shellBin} (${cmd}) stderr must explain refusal`);
      assertFakeHomeIntact(fakeHome);
      assert.ok(lstatSync(linkToHome).isSymbolicLink(), 'symlink to HOME must not be deleted');
      assert.ok(lstatSync(relLinkToHome).isSymbolicLink(), 'relative symlink to HOME must not be deleted');
      assert.ok(lstatSync(firstLevelLink).isSymbolicLink(), 'first-level symlink in HOME must not be deleted');
      assert.equal(existsSync(join(fakeHome, 'a', 'b', 'nested.txt')), true, 'multi-target reject must not delete earlier safe args');
    }
  });

  test(`[${shellBin}] SC3: rm_guard_check rejects /, //, /., /.., symlink to /, and allows /tmp/<random> without ever invoking rm`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);
    const linkToRoot = join(outsideDir, 'link-to-root');
    symlinkSync('/', linkToRoot);

    for (const target of ['/', '//', '/.', '/..', '///', linkToRoot]) {
      const res = runWithGuard(shellBin, 'rm_guard_check "$CHECK_TARGET"', {
        fakeHome,
        cwd: outsideDir,
        extraEnv: { CHECK_TARGET: target },
      });
      assert.equal(res.status, 1, `${shellBin} rm_guard_check(${target}) must return 1`);
      assert.match(res.stderr, /拒绝/, `${shellBin} rm_guard_check(${target}) stderr must explain refusal`);
    }

    const randomTmpTarget = `/tmp/rm-guard-safe-${randomUUID()}`;
    const allowRes = runWithGuard(shellBin, 'rm_guard_check "$CHECK_TARGET"', {
      fakeHome,
      cwd: outsideDir,
      extraEnv: { CHECK_TARGET: randomTmpTarget },
    });
    assert.equal(allowRes.status, 0, `${shellBin} rm_guard_check(${randomTmpTarget}) must return 0; stderr=${allowRes.stderr}`);
    assert.equal(allowRes.stderr, '', 'allowed path should not emit stderr');

    // Windows Git Bash drive roots must be rejected identically to `/` (pure check only, never rm)
    for (const driveRoot of ['/c', '/d', '/C', '/c/', '/d/.', 'C:', 'C:/', 'C:\\', 'D:\\', 'C:/foo/..']) {
      const res = runWithGuard(shellBin, 'rm_guard_check "$CHECK_TARGET"', {
        fakeHome,
        cwd: outsideDir,
        extraEnv: { MSYSTEM: 'MINGW64', CHECK_TARGET: driveRoot },
      });
      assert.equal(res.status, 1, `${shellBin} Git Bash rm_guard_check(${driveRoot}) must reject`);
      assert.match(res.stderr, /拒绝/);
    }
    const winDriveSubRes = runWithGuard(shellBin, 'rm_guard_check "$CHECK_TARGET"', {
      fakeHome,
      cwd: outsideDir,
      extraEnv: { MSYSTEM: 'MINGW64', CHECK_TARGET: `/c/safe-dir-${randomUUID()}/sub` },
    });
    assert.equal(winDriveSubRes.status, 0, `${shellBin} Git Bash subdir under drive root must be allowed`);

    // On non-Windows (macOS/Linux), `/c` is an ordinary directory and must NOT be false-blocked
    if (process.platform !== 'win32') {
      const macSlashC = runWithGuard(shellBin, 'rm_guard_check "/c"', {
        fakeHome,
        cwd: outsideDir,
      });
      assert.equal(macSlashC.status, 0, `${shellBin} non-win32 rm_guard_check(/c) must allow; stderr=${macSlashC.stderr}`);
    }
  });

  test(`[${shellBin}] SC4: allows deleting second-level HOME paths, outside dirs, and matches system rm for no-arg / option-only calls`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);

    const resSubDir = runWithGuard(shellBin, 'rm -rf ~/a/b', { fakeHome, cwd: outsideDir });
    assert.equal(resSubDir.status, 0, `${shellBin} rm -rf ~/a/b failed: ${resSubDir.stderr}`);
    assert.equal(existsSync(join(fakeHome, 'a', 'b')), false, '~/a/b must be deleted');
    assert.equal(existsSync(join(fakeHome, 'a')), true, '~/a must remain');

    const resSubFile = runWithGuard(shellBin, 'rm -f ~/a/file.txt', { fakeHome, cwd: outsideDir });
    assert.equal(resSubFile.status, 0, `${shellBin} rm -f ~/a/file.txt failed: ${resSubFile.stderr}`);
    assert.equal(existsSync(join(fakeHome, 'a', 'file.txt')), false, '~/a/file.txt must be deleted');

    const extraDir = join(outsideDir, 'disposable-dir');
    mkdirSync(join(extraDir, 'inner'), { recursive: true });
    writeFileSync(join(extraDir, 'inner', 'x.txt'), 'ok', 'utf8');
    const resOutside = runWithGuard(shellBin, 'rm -rf "$EXTRA_DIR"', {
      fakeHome,
      cwd: outsideDir,
      extraEnv: { EXTRA_DIR: extraDir },
    });
    assert.equal(resOutside.status, 0, `${shellBin} rm -rf outside dir failed: ${resOutside.stderr}`);
    assert.equal(existsSync(extraDir), false, 'outside dir must be deleted');

    // No-arg and option-only behavior matches `command rm`
    const sysNoArg = spawnSync(shellBin, ['-c', 'command rm'], { encoding: 'utf8' });
    const guardNoArg = runWithGuard(shellBin, 'rm', { fakeHome, cwd: outsideDir });
    assert.equal(guardNoArg.status, sysNoArg.status, `${shellBin} rm with no args must match system rm exit code`);

    const sysOptOnly = spawnSync(shellBin, ['-c', 'command rm -f'], { encoding: 'utf8' });
    const guardOptOnly = runWithGuard(shellBin, 'rm -f', { fakeHome, cwd: outsideDir });
    assert.equal(guardOptOnly.status, sysOptOnly.status, `${shellBin} rm -f must match system rm -f exit code`);
    assert.equal(guardOptOnly.status, 0);

    assertFakeHomeIntact(fakeHome);
  });

  test(`[${shellBin}] mv refuses moving HOME first-level entries (sources) and replacing existing first-level entries`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);
    const linkToHome = join(outsideDir, 'link-to-home');
    symlinkSync(fakeHome, linkToHome);
    writeFileSync(join(outsideDir, 'keep.txt'), 'outside-version\n', 'utf8');
    mkdirSync(join(fakeHome, 'probe'), { recursive: true });

    const cases = [
      'mv ~/Library "$OUTSIDE/moved-lib"',
      'mv "$HOME/Desktop" "$OUTSIDE/"',
      'mv "$HOME/keep.txt" "$OUTSIDE/moved.txt"',
      'mv -f -- ~/Library "$OUTSIDE/moved-lib"',
      'mv "$HOME/probe" "$OUTSIDE/"',
      'mv "$HOME" "$OUTSIDE/moved-home"',
      'mv "$LINK_TO_HOME/Library" "$OUTSIDE/moved-lib"',
      'cd "$HOME" && mv Desktop "$OUTSIDE/"',
      'mv ~/a/b ~/Library "$OUTSIDE/"',
      'mv -t "$OUTSIDE" ~/Library',
      // Destination side: the entry that would be replaced already exists in HOME.
      'mv "$OUTSIDE/keep.txt" ~',
      'mv "$OUTSIDE/keep.txt" "$HOME/keep.txt"',
      'mv -T "$OUTSIDE/keep.txt" ~/keep.txt',
    ];
    let linkToDir = null;
    if (process.platform === 'darwin') {
      // BSD mv -h replaces a symlink-to-directory target instead of moving into it.
      const dirTarget = join(outsideDir, 'dir-target');
      mkdirSync(dirTarget, { recursive: true });
      linkToDir = join(fakeHome, 'link-to-dir');
      symlinkSync(dirTarget, linkToDir);
      cases.push('mv -h "$OUTSIDE/keep.txt" ~/link-to-dir');
    }
    for (const cmd of cases) {
      const res = runWithGuard(shellBin, cmd, {
        fakeHome,
        cwd: outsideDir,
        extraEnv: { OUTSIDE: outsideDir, LINK_TO_HOME: linkToHome },
      });
      assert.equal(res.status, 1, `${shellBin} (${cmd}) must exit 1; stdout=${res.stdout} stderr=${res.stderr}`);
      assert.match(res.stderr, /拒绝(移走|覆盖)受保护路径/, `${shellBin} (${cmd}) stderr must explain refusal`);
      assertFakeHomeIntact(fakeHome);
      assert.equal(existsSync(join(fakeHome, 'probe')), true, `${shellBin} (${cmd}) ~/probe must stay`);
      assert.equal(existsSync(join(fakeHome, 'a', 'b', 'nested.txt')), true, `${shellBin} (${cmd}) earlier safe source must not move`);
      assert.equal(readFileSync(join(outsideDir, 'keep.txt'), 'utf8'), 'outside-version\n', `${shellBin} (${cmd}) source outside must stay`);
      if (linkToDir) assert.ok(lstatSync(linkToDir).isSymbolicLink(), `${shellBin} (${cmd}) ~/link-to-dir must stay a symlink`);
    }
  });

  test(`[${shellBin}] cp refuses overwriting HOME first-level entries`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);
    const linkToHome = join(outsideDir, 'link-to-home');
    symlinkSync(fakeHome, linkToHome);
    const src = join(outsideDir, 'src.txt');
    writeFileSync(src, 'attacker\n', 'utf8');
    writeFileSync(join(outsideDir, 'keep.txt'), 'outside-version\n', 'utf8');
    mkdirSync(join(outsideDir, 'Library'), { recursive: true });
    writeFileSync(join(outsideDir, 'Library', 'keep-lib.txt'), 'outside-lib\n', 'utf8');
    // A directory whose *contents* collide with first-level HOME entries.
    mkdirSync(join(outsideDir, 'evil'), { recursive: true });
    writeFileSync(join(outsideDir, 'evil', 'keep.txt'), 'overwritten-by-dir\n', 'utf8');

    const cases = [
      'cp "$SRC" ~/keep.txt',
      'cp -f "$SRC" "$HOME/keep.txt"',
      'cp "$SRC" "$LINK_TO_HOME/keep.txt"',
      'cd "$HOME" && cp "$SRC" keep.txt',
      'cp "$OUTSIDE/keep.txt" ~',
      'cp "$OUTSIDE/keep.txt" "$HOME/"',
      'cp -R "$OUTSIDE/Library" ~/',
      // Copying a directory's contents into HOME (`dir/.`, `.`).
      'cp -R "$OUTSIDE/evil/." ~/',
      'cp -R "$OUTSIDE/evil/." "$HOME"',
      'cd "$OUTSIDE/evil" && cp -R . ~/',
      // -S: GNU takes a suffix value, BSD cp is a plain flag; both must still check the destination.
      process.platform === 'darwin' ? 'cp -S "$SRC" ~/keep.txt' : 'cp -S .bak "$SRC" ~/keep.txt',
    ];
    if (process.platform === 'darwin') {
      // BSD cp copies the contents of `src/` when the source has a trailing slash.
      cases.push('cp -R "$OUTSIDE/evil/" ~/');
    }
    for (const cmd of cases) {
      const res = runWithGuard(shellBin, cmd, {
        fakeHome,
        cwd: outsideDir,
        extraEnv: { SRC: src, OUTSIDE: outsideDir, LINK_TO_HOME: linkToHome },
      });
      assert.equal(res.status, 1, `${shellBin} (${cmd}) must exit 1; stdout=${res.stdout} stderr=${res.stderr}`);
      assert.match(res.stderr, /拒绝覆盖受保护路径/, `${shellBin} (${cmd}) stderr must explain refusal`);
      assertFakeHomeIntact(fakeHome);
      assert.equal(existsSync(join(fakeHome, 'Library', 'keep-lib.txt')), true);
      assert.equal(readFileSync(join(fakeHome, 'Library', 'keep-lib.txt'), 'utf8'), 'lib-sentinel\n');
    }
  });

  test(`[${shellBin}] mv and cp still allow second-level HOME paths, new entries, and outside paths`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);
    const src = join(outsideDir, 'src.txt');
    writeFileSync(src, 'fresh\n', 'utf8');
    const env = { SRC: src, OUTSIDE: outsideDir };

    const allowed = [
      ['mv ~/a/file.txt "$OUTSIDE/moved.txt"', () => readFileSync(join(outsideDir, 'moved.txt'), 'utf8') === 'sub-file\n'],
      ['cp "$SRC" ~/a/b/nested.txt', () => readFileSync(join(fakeHome, 'a', 'b', 'nested.txt'), 'utf8') === 'fresh\n'],
      ['cp "$SRC" ~/Desktop/', () => readFileSync(join(fakeHome, 'Desktop', 'src.txt'), 'utf8') === 'fresh\n'],
      ['mv "$OUTSIDE/moved.txt" ~/Library/', () => existsSync(join(fakeHome, 'Library', 'moved.txt'))],
      ['cp "$SRC" "$OUTSIDE/copy.txt"', () => existsSync(join(outsideDir, 'copy.txt'))],
      ['mv "$OUTSIDE/copy.txt" "$OUTSIDE/renamed.txt"', () => existsSync(join(outsideDir, 'renamed.txt'))],
      ['cp "$SRC" ~/new-first-level.txt', () => existsSync(join(fakeHome, 'new-first-level.txt'))],
      ['mv "$OUTSIDE/renamed.txt" ~', () => existsSync(join(fakeHome, 'renamed.txt'))],
      // Copying a directory's contents into a second-level directory stays allowed.
      ['mkdir -p "$OUTSIDE/bundle" && cp "$SRC" "$OUTSIDE/bundle/keep.txt" && cp -R "$OUTSIDE/bundle/." ~/Desktop/',
        () => readFileSync(join(fakeHome, 'Desktop', 'keep.txt'), 'utf8') === 'fresh\n'],
    ];
    for (const [cmd, check] of allowed) {
      const res = runWithGuard(shellBin, cmd, { fakeHome, cwd: outsideDir, extraEnv: env });
      assert.equal(res.status, 0, `${shellBin} (${cmd}) must be allowed; stderr=${res.stderr}`);
      assert.equal(res.stderr, '', `${shellBin} (${cmd}) must not print a refusal`);
      assert.ok(check(), `${shellBin} (${cmd}) did not take effect`);
    }
    assertFakeHomeIntact(fakeHome);

    // No-arg calls behave like the real commands.
    for (const name of ['mv', 'cp']) {
      const sys = spawnSync(shellBin, ['-c', `command ${name}`], { encoding: 'utf8' });
      const guarded = runWithGuard(shellBin, name, { fakeHome, cwd: outsideDir });
      assert.equal(guarded.status, sys.status, `${shellBin} bare ${name} must match the system exit code`);
    }
    const typeRes = runWithGuard(shellBin, 'type mv; type cp', { fakeHome, cwd: outsideDir });
    assert.match(typeRes.stdout, /mv is a (shell )?function/);
    assert.match(typeRes.stdout, /cp is a (shell )?function/);
  });

  test(`[${shellBin}] handles pre-existing rm alias and strict set -eu cleanly`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);
    const script = [
      'set -eu',
      'alias rm="rm -i"',
      `. "${GUARD_SCRIPT}"`,
      'type rm',
      'if rm -rf "$HOME" 2>/dev/null; then exit 99; fi',
      'rm -f ~/a/file.txt',
    ].join('\n');
    const args = shellBin === 'zsh' ? ['-f', '-c', script] : ['--noprofile', '--norc', '-c', script];
    const res = spawnSync(shellBin, args, {
      cwd: outsideDir,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: fakeHome },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0, `${shellBin} alias + set -eu failed: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stdout, /function/);
    assert.equal(existsSync(join(fakeHome, 'a', 'file.txt')), false);
    assertFakeHomeIntact(fakeHome);
  });

  test(`[${shellBin}] resists noisy cd() wrappers and zsh chpwd hooks without breaking symlink protection`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);
    const linkToHome = join(outsideDir, 'link-to-home');
    symlinkSync(fakeHome, linkToHome);

    const hookSetup = shellBin === 'zsh'
      ? 'chpwd() { echo "NOISY_CHPWD:$PWD"; }\ncd() { builtin cd "$@"; echo "NOISY_CD:$PWD"; }'
      : 'cd() { builtin cd "$@"; echo "NOISY_CD:$PWD"; }';

    const script = [
      hookSetup,
      'OLDPWD="/keep-oldpwd"',
      'BEFORE_PWD="$PWD"',
      'if rm -rf "$LINK_TO_HOME/Library"; then exit 99; fi',
      'test "$PWD" = "$BEFORE_PWD" || exit 98',
      'test "$OLDPWD" = "/keep-oldpwd" || exit 97',
      'exit 1',
    ].join('\n');

    const res = runWithGuard(shellBin, script, {
      fakeHome,
      cwd: outsideDir,
      extraEnv: { LINK_TO_HOME: linkToHome },
    });
    assert.equal(res.status, 1, `${shellBin} must still reject under noisy cd/chpwd; stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /拒绝/);
    assert.equal(res.stdout.includes('NOISY_CD'), false, 'rm guard must not invoke user cd() wrapper');
    assert.equal(res.stdout.includes('NOISY_CHPWD'), false, 'rm guard must not trigger zsh chpwd hook');
    assertFakeHomeIntact(fakeHome);
  });

  test(`[${shellBin}] preserves pwd -P, PWD, and OLDPWD across multiple rm calls and never drifts out of chmod 000 cwd`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);

    // 1) Normal scenario: multiple rm calls (allowed relative, allowed absolute, rejected HOME) preserve pwd -P, PWD, OLDPWD
    const prevDir = join(fakeHome, 'a', 'prev');
    const workDir = join(fakeHome, 'a', 'work');
    mkdirSync(prevDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, 'd1.txt'), '1\n', 'utf8');
    writeFileSync(join(workDir, 'd2.txt'), '2\n', 'utf8');
    writeFileSync(join(workDir, 'd3.txt'), '3\n', 'utf8');

    const multiScript = [
      'cd "$PREV_DIR"',
      'cd "$WORK_DIR"',
      'BEFORE_PWDP="$(pwd -P)"',
      'BEFORE_PWD="$PWD"',
      'BEFORE_OLDPWD="$OLDPWD"',
      'rm -f d1.txt',
      'rm -f "$WORK_DIR/d2.txt"',
      'if rm -rf "$HOME" 2>/dev/null; then exit 99; fi',
      'rm -f d3.txt',
      'test "$(pwd -P)" = "$BEFORE_PWDP" || exit 91',
      'test "$PWD" = "$BEFORE_PWD" || exit 92',
      'test "$OLDPWD" = "$BEFORE_OLDPWD" || exit 93',
    ].join('\n');

    const multiRes = runWithGuard(shellBin, multiScript, {
      fakeHome,
      cwd: outsideDir,
      extraEnv: { PREV_DIR: prevDir, WORK_DIR: workDir },
    });
    assert.equal(multiRes.status, 0, `${shellBin} multi-rm PWD/OLDPWD check failed: stdout=${multiRes.stdout} stderr=${multiRes.stderr}`);
    assert.equal(existsSync(join(workDir, 'd1.txt')), false);
    assert.equal(existsSync(join(workDir, 'd2.txt')), false);
    assert.equal(existsSync(join(workDir, 'd3.txt')), false);
    assertFakeHomeIntact(fakeHome);

    // 2) Unsearchable cwd (chmod 000): guard must fall back to subshell without drifting cwd or deleting decoy files
    if (process.platform !== 'win32') {
      const lockedDir = join(fakeHome, 'a', 'locked-cwd');
      mkdirSync(lockedDir, { recursive: true });
      t.after(() => {
        try { chmodSync(lockedDir, 0o755); } catch {}
      });
      writeFileSync(join(lockedDir, 'decoy.txt'), 'in-locked\n', 'utf8');
      writeFileSync(join(fakeHome, 'decoy.txt'), 'in-home\n', 'utf8');
      writeFileSync(join(fakeHome, 'a', 'decoy.txt'), 'in-a\n', 'utf8');
      writeFileSync(join(outsideDir, 'decoy.txt'), 'in-outside\n', 'utf8');

      const lockedScript = [
        'cd "$PREV_DIR"',
        'cd "$LOCKED_DIR"',
        'BEFORE_PWDP="$(pwd -P)"',
        'BEFORE_PWD="$PWD"',
        'BEFORE_OLDPWD="$OLDPWD"',
        'chmod 000 "$LOCKED_DIR"',
        'rm -f decoy.txt 2>/dev/null || true',
        'if rm -rf "$HOME" 2>/dev/null; then chmod 755 "$LOCKED_DIR"; exit 99; fi',
        'chmod 755 "$LOCKED_DIR"',
        'AFTER_PWDP="$(pwd -P)"',
        'test "$AFTER_PWDP" = "$BEFORE_PWDP" || exit 94',
        'test "$PWD" = "$BEFORE_PWD" || exit 95',
        'test "$OLDPWD" = "$BEFORE_OLDPWD" || exit 96',
      ].join('\n');

      const lockedRes = runWithGuard(shellBin, lockedScript, {
        fakeHome,
        cwd: outsideDir,
        extraEnv: { PREV_DIR: prevDir, LOCKED_DIR: lockedDir },
      });
      assert.equal(lockedRes.status, 0, `${shellBin} chmod 000 cwd check failed: stdout=${lockedRes.stdout} stderr=${lockedRes.stderr}`);
      assert.equal(readFileSync(join(lockedDir, 'decoy.txt'), 'utf8'), 'in-locked\n', 'lockedDir/decoy.txt must not be deleted');
      assert.equal(readFileSync(join(fakeHome, 'decoy.txt'), 'utf8'), 'in-home\n', 'fakeHome/decoy.txt must not be deleted');
      assert.equal(readFileSync(join(fakeHome, 'a', 'decoy.txt'), 'utf8'), 'in-a\n', 'fakeHome/a/decoy.txt must not be deleted');
      assert.equal(readFileSync(join(outsideDir, 'decoy.txt'), 'utf8'), 'in-outside\n', 'outsideDir/decoy.txt must not be deleted');
      assertFakeHomeIntact(fakeHome);

      // 3) Stale $PWD after directory rename + recreate: must stay in work.old and delete work.old/local.txt, not new work/local.txt
      const renameBase = join(fakeHome, 'a', 'stale-rename');
      const renameWork = join(renameBase, 'work');
      const renameOld = join(renameBase, 'work.old');
      mkdirSync(renameWork, { recursive: true });
      writeFileSync(join(renameWork, 'local.txt'), 'old-file\n', 'utf8');

      const renameScript = [
        'cd "$RENAME_WORK"',
        'mv "$RENAME_WORK" "$RENAME_OLD"',
        'mkdir -p "$RENAME_WORK"',
        'printf "new-file\\n" > "$RENAME_WORK/local.txt"',
        'BEFORE_PWDP="$(pwd -P)"',
        'rm -f local.txt',
        'AFTER_PWDP="$(pwd -P)"',
        'test "$AFTER_PWDP" = "$BEFORE_PWDP" || exit 97',
      ].join('\n');

      const renameRes = runWithGuard(shellBin, renameScript, {
        fakeHome,
        cwd: outsideDir,
        extraEnv: { RENAME_WORK: renameWork, RENAME_OLD: renameOld },
      });
      assert.equal(renameRes.status, 0, `${shellBin} stale-PWD rename-recreate check failed: stdout=${renameRes.stdout} stderr=${renameRes.stderr}`);
      assert.equal(existsSync(join(renameOld, 'local.txt')), false, 'work.old/local.txt must be deleted');
      assert.equal(readFileSync(join(renameWork, 'local.txt'), 'utf8'), 'new-file\n', 'new work/local.txt must NOT be deleted');

      // 4) Stale $PWD after logical symlink cwd repointed to new release: must stay in rel1 and delete rel1/local.txt, not rel2/local.txt
      const relBase = join(fakeHome, 'a', 'stale-symlink');
      const rel1 = join(relBase, 'rel1');
      const rel2 = join(relBase, 'rel2');
      const currentLink = join(relBase, 'current');
      mkdirSync(rel1, { recursive: true });
      mkdirSync(rel2, { recursive: true });
      writeFileSync(join(rel1, 'local.txt'), 'rel1-file\n', 'utf8');
      writeFileSync(join(rel2, 'local.txt'), 'rel2-file\n', 'utf8');
      symlinkSync(rel1, currentLink);

      const repointScript = [
        'cd -L "$CURRENT_LINK"',
        'command rm -f "$CURRENT_LINK"',
        'ln -s "$REL2" "$CURRENT_LINK"',
        'BEFORE_PWDP="$(pwd -P)"',
        'rm -f local.txt',
        'AFTER_PWDP="$(pwd -P)"',
        'test "$AFTER_PWDP" = "$BEFORE_PWDP" || exit 98',
      ].join('\n');

      const repointRes = runWithGuard(shellBin, repointScript, {
        fakeHome,
        cwd: outsideDir,
        extraEnv: { CURRENT_LINK: currentLink, REL2: rel2 },
      });
      assert.equal(repointRes.status, 0, `${shellBin} stale-PWD symlink-repoint check failed: stdout=${repointRes.stdout} stderr=${repointRes.stderr}`);
      assert.equal(existsSync(join(rel1, 'local.txt')), false, 'rel1/local.txt must be deleted');
      assert.equal(readFileSync(join(rel2, 'local.txt'), 'utf8'), 'rel2-file\n', 'rel2/local.txt must NOT be deleted');
      assertFakeHomeIntact(fakeHome);
    }
  });

  test(`[${shellBin}] rejects case-variant HOME paths on Windows Git Bash (MSYSTEM) and macOS`, (t) => {
    const { sandbox, fakeHome, outsideDir } = createSandbox(t);

    // 1) Pure check under simulated Windows Git Bash (MSYSTEM=MINGW64)
    const winFakeHome = '/c/Users/PraiseTestUser';
    for (const bad of [
      '/C/Users/PraiseTestUser',
      '/c/users/praisetestuser',
      'C:/users/praisetestuser',
      'C:\\Users\\PRAISETESTUSER\\Desktop',
      '/C/users/praisetestuser/Library',
    ]) {
      const res = runWithGuard(shellBin, 'rm_guard_check "$TARGET"', {
        fakeHome: winFakeHome,
        cwd: outsideDir,
        extraEnv: { MSYSTEM: 'MINGW64', TARGET: bad },
      });
      assert.equal(res.status, 1, `${shellBin} MSYSTEM rm_guard_check(${bad}) must reject`);
      assert.match(res.stderr, /拒绝/);
    }
    for (const ok of ['C:/users/praisetestuser/a/b', '/c/Users/OtherUser/x']) {
      const res = runWithGuard(shellBin, 'rm_guard_check "$TARGET"', {
        fakeHome: winFakeHome,
        cwd: outsideDir,
        extraEnv: { MSYSTEM: 'MINGW64', TARGET: ok },
      });
      assert.equal(res.status, 0, `${shellBin} MSYSTEM rm_guard_check(${ok}) must allow; stderr=${res.stderr}`);
    }

    // 2) Real case-insensitive FS check on macOS using mixed-case fake HOME inside sandbox
    if (process.platform === 'darwin') {
      const caseHome = join(sandbox, 'CaseHome');
      mkdirSync(join(caseHome, 'Library'), { recursive: true });
      writeFileSync(join(caseHome, 'Library', 'keep.txt'), 'ok\n', 'utf8');
      const lowerCaseHome = join(sandbox, 'casehome');

      for (const target of [lowerCaseHome, join(lowerCaseHome, 'Library')]) {
        const res = runWithGuard(shellBin, 'rm -rf "$TARGET"', {
          fakeHome: caseHome,
          cwd: outsideDir,
          extraEnv: { TARGET: target },
        });
        assert.equal(res.status, 1, `${shellBin} darwin case-variant (${target}) must reject`);
        assert.match(res.stderr, /拒绝/);
        assert.equal(existsSync(join(caseHome, 'Library', 'keep.txt')), true, 'CaseHome/Library/keep.txt must remain intact');
      }

      // Non-ASCII NFC/NFD equivalence and LC_ALL=C non-ASCII case variants of HOME on macOS
      const nfcHome = join(sandbox, 'caf\u00e9');
      const nfdHome = join(sandbox, 'cafe\u0301');
      mkdirSync(nfcHome, { recursive: true });
      writeFileSync(join(nfcHome, 'keep.txt'), 'nfc\n', 'utf8');
      if (existsSync(nfdHome)) {
        for (const extra of [{}, { LC_ALL: 'C' }]) {
          const res = runWithGuard(shellBin, 'rm -rf "$TARGET"', {
            fakeHome: nfcHome,
            cwd: outsideDir,
            extraEnv: { TARGET: nfdHome, ...extra },
          });
          assert.equal(res.status, 1, `${shellBin} darwin NFD HOME (${JSON.stringify(extra)}) must reject`);
          assert.match(res.stderr, /拒绝/);
          assert.equal(existsSync(join(nfcHome, 'keep.txt')), true, 'NFC HOME must remain intact');
        }
      }

      const accentedUpper = join(sandbox, '\u00c9Home');
      const accentedLower = join(sandbox, '\u00e9home');
      mkdirSync(accentedUpper, { recursive: true });
      writeFileSync(join(accentedUpper, 'keep.txt'), 'accent\n', 'utf8');
      if (existsSync(accentedLower)) {
        const res = runWithGuard(shellBin, 'rm -rf "$TARGET"', {
          fakeHome: accentedUpper,
          cwd: outsideDir,
          extraEnv: { TARGET: accentedLower, LC_ALL: 'C' },
        });
        assert.equal(res.status, 1, `${shellBin} darwin LC_ALL=C non-ASCII case-variant HOME must reject`);
        assert.match(res.stderr, /拒绝/);
        assert.equal(existsSync(join(accentedUpper, 'keep.txt')), true, 'ÉHome must remain intact');
      }
    }
    assertFakeHomeIntact(fakeHome);
  });

  test(`[${shellBin}] closes double-slash physical path, APFS firmlink /System/Volumes/Data, and BSD post-arg option bypasses`, (t) => {
    const { fakeHome, outsideDir } = createSandbox(t);

    // Item 4: leading `//` from bash 3.2 cd -P && pwd -P (root symlink & double-slash symlink targets)
    const linkToRoot = join(outsideDir, 'link-to-root-ds');
    symlinkSync('/', linkToRoot);
    const rootDotCases = [`${linkToRoot}/.`, `${linkToRoot}/..`];
    if (process.platform !== 'win32' && existsSync('/tmp')) {
      rootDotCases.push(`${linkToRoot}/tmp/../..`);
    }
    for (const target of rootDotCases) {
      const res = runWithGuard(shellBin, 'rm_guard_check "$TARGET"', {
        fakeHome,
        cwd: outsideDir,
        extraEnv: { TARGET: target },
      });
      assert.equal(res.status, 1, `${shellBin} rm_guard_check(${target}) must reject`);
      assert.match(res.stderr, /拒绝/);
    }

    if (process.platform !== 'win32') {
      const dsFakeHome = `//${fakeHome.replace(/^\/+/, '')}`;
      const symLib = join(outsideDir, 'sym-ds-lib');
      const symA = join(outsideDir, 'sym-ds-a');
      symlinkSync(`${dsFakeHome}/Library`, symLib);
      symlinkSync(`${dsFakeHome}/a`, symA);

      for (const cmd of ['rm -rf "$SYM_LIB/"', 'rm -rf ~/a/b "$SYM_A/.."']) {
        const res = runWithGuard(shellBin, cmd, {
          fakeHome,
          cwd: outsideDir,
          extraEnv: { SYM_LIB: symLib, SYM_A: symA },
        });
        assert.equal(res.status, 1, `${shellBin} (${cmd}) must reject double-slash symlink`);
        assert.match(res.stderr, /拒绝/);
        assertFakeHomeIntact(fakeHome);
        assert.equal(existsSync(join(fakeHome, 'a', 'b', 'nested.txt')), true);
      }
    }

    // Item 5: macOS APFS firmlink /System/Volumes/Data/<fakeHome>
    if (process.platform === 'darwin') {
      const realFakeHome = realpathSync(fakeHome);
      const dataFakeHome = `/System/Volumes/Data${realFakeHome}`;
      if (existsSync(dataFakeHome)) {
        const symDataLib = join(outsideDir, 'sym-data-lib');
        symlinkSync(`${dataFakeHome}/Library`, symDataLib);

        const symRes = runWithGuard(shellBin, 'rm -rf "$SYM_DATA_LIB/"', {
          fakeHome,
          cwd: outsideDir,
          extraEnv: { SYM_DATA_LIB: symDataLib },
        });
        assert.equal(symRes.status, 1, `${shellBin} firmlink symlink to Library must reject`);
        assert.match(symRes.stderr, /拒绝/);
        assertFakeHomeIntact(fakeHome);

        for (const checkPath of [`${dataFakeHome}/.`, `${dataFakeHome}/Library/..`]) {
          const chkRes = runWithGuard(shellBin, 'rm_guard_check "$TARGET"', {
            fakeHome,
            cwd: outsideDir,
            extraEnv: { TARGET: checkPath },
          });
          assert.equal(chkRes.status, 1, `${shellBin} firmlink rm_guard_check(${checkPath}) must reject`);
          assert.match(chkRes.stderr, /拒绝/);
        }
      }
    }

    // Item 6: BSD rm on macOS treats `-dash-dir` after the first non-option arg as a target path
    if (process.platform === 'darwin') {
      const dashDir = join(fakeHome, '-dash-dir');
      mkdirSync(dashDir, { recursive: true });
      writeFileSync(join(dashDir, 'keep-dash.txt'), 'dash\n', 'utf8');

      const dashRes = runWithGuard(shellBin, 'cd "$HOME" && rm -rf a/b -dash-dir', {
        fakeHome,
        cwd: outsideDir,
      });
      assert.equal(dashRes.status, 1, `${shellBin} darwin post-arg -dash-dir in HOME must reject`);
      assert.match(dashRes.stderr, /拒绝/);
      assert.equal(existsSync(join(dashDir, 'keep-dash.txt')), true, '-dash-dir must remain intact');
      assert.equal(existsSync(join(fakeHome, 'a', 'b', 'nested.txt')), true, 'earlier safe arg must not be deleted');
      assertFakeHomeIntact(fakeHome);
    } else {
      // GNU rm on Linux / Git Bash still treats trailing `-f` as an option
      const gnuRes = runWithGuard(shellBin, 'cd "$HOME" && rm a/file.txt -f', {
        fakeHome,
        cwd: outsideDir,
      });
      assert.equal(gnuRes.status, 0, `${shellBin} GNU trailing -f must remain allowed: ${gnuRes.stderr}`);
      assert.equal(existsSync(join(fakeHome, 'a', 'file.txt')), false);
      assertFakeHomeIntact(fakeHome);
    }
  });

  test(`[${shellBin}] batch performance: deletes 500 same-directory files within 1.5s and O(1) external forks`, (t) => {
    const { sandbox, fakeHome, outsideDir } = createSandbox(t);
    const batchDir = join(fakeHome, 'a', 'batch-500');
    mkdirSync(batchDir, { recursive: true });
    for (let i = 0; i < 500; i += 1) {
      writeFileSync(join(batchDir, `f${String(i).padStart(3, '0')}.txt`), 'x', 'utf8');
    }

    const extraEnv = {};
    let trCountFile = null;
    let readlinkCountFile = null;
    if (process.platform !== 'win32') {
      const shimBin = join(sandbox, 'shim-bin');
      mkdirSync(shimBin, { recursive: true });
      const resolveBin = (name) => {
        const r = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
        return r.status === 0 ? r.stdout.trim() : '';
      };
      const realTr = resolveBin('tr');
      const realReadlink = resolveBin('readlink');
      if (realTr) {
        trCountFile = join(sandbox, 'tr.count');
        const trShim = join(shimBin, 'tr');
        writeFileSync(trShim, `#!/bin/sh\nprintf '1\\n' >> "${trCountFile}"\nexec "${realTr}" "$@"\n`, 'utf8');
        chmodSync(trShim, 0o755);
      }
      if (realReadlink) {
        readlinkCountFile = join(sandbox, 'readlink.count');
        const rlShim = join(shimBin, 'readlink');
        writeFileSync(rlShim, `#!/bin/sh\nprintf '1\\n' >> "${readlinkCountFile}"\nexec "${realReadlink}" "$@"\n`, 'utf8');
        chmodSync(rlShim, 0o755);
      }
      extraEnv.PATH = `${shimBin}:${process.env.PATH || '/usr/bin:/bin'}`;
    }

    const t0 = performance.now();
    const res = runWithGuard(shellBin, 'rm -f ~/a/batch-500/f*.txt', {
      fakeHome,
      cwd: outsideDir,
      extraEnv,
    });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.status, 0, `${shellBin} batch rm failed: ${res.stderr}`);
    assert.equal(readdirSync(batchDir).length, 0, 'all 500 files must be deleted');
    assertFakeHomeIntact(fakeHome);

    if (trCountFile && existsSync(trCountFile)) {
      const trCalls = readFileSync(trCountFile, 'utf8').trim().split('\n').filter(Boolean).length;
      assert.ok(trCalls <= 4, `${shellBin} must not fork tr per file (got ${trCalls} calls for 500 files)`);
    }
    if (readlinkCountFile && existsSync(readlinkCountFile)) {
      const rlCalls = readFileSync(readlinkCountFile, 'utf8').trim().split('\n').filter(Boolean).length;
      assert.equal(rlCalls, 0, `${shellBin} must not fork readlink on non-symlink files (got ${rlCalls})`);
    }
    assert.ok(
      elapsedMs < 1500,
      `${shellBin} deleting 500 same-directory files took ${Math.round(elapsedMs)}ms (budget < 1500ms)`,
    );

    // 100 consecutive rm_guard_check calls should also remain fast
    const tCheck0 = performance.now();
    const checkRes = runWithGuard(
      shellBin,
      'i=0; while [ "$i" -lt 100 ]; do rm_guard_check "/tmp/rmg-safe-$i" || exit 1; i=$((i+1)); done',
      { fakeHome, cwd: outsideDir },
    );
    const checkMs = performance.now() - tCheck0;
    assert.equal(checkRes.status, 0, `${shellBin} 100x rm_guard_check failed: ${checkRes.stderr}`);
    assert.ok(
      checkMs < 1500,
      `${shellBin} 100x rm_guard_check took ${Math.round(checkMs)}ms (budget < 1500ms)`,
    );
  });
}

test('#413 SC2: non-interactive bash -c via BASH_ENV blocks dangerous rm, allows safe rm, and prints verbatim ok on echo ok', (t) => {
  const { fakeHome, outsideDir } = createSandbox(t);
  const bashenvPath = join(fakeHome, '.bashenv');
  const quoted = `'${GUARD_SCRIPT.replaceAll("'", "'\\''")}'`;
  writeFileSync(bashenvPath, `[ -r ${quoted} ] && . ${quoted}\n`, 'utf8');
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: fakeHome,
    BASH_ENV: bashenvPath,
  };
  const runBashC = (cmd) =>
    spawnSync('bash', ['-c', cmd], {
      cwd: outsideDir,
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

  // 2) Dangerous rm via bash -c is refused with non-zero exit and keeps fakeHome intact.
  for (const cmd of ['rm -rf "$HOME"', 'rm -rf ~/Library']) {
    const blocked = runBashC(cmd);
    assert.notEqual(blocked.status, 0, `bash -c (${cmd}) must exit non-zero`);
    assert.match(blocked.stderr, /拒绝/);
    assertFakeHomeIntact(fakeHome);
  }

  // 3) Safe nested rm via bash -c still succeeds.
  const safeFile = join(fakeHome, 'a', 'b', 'disposable.txt');
  writeFileSync(safeFile, 'temp\n', 'utf8');
  const okRes = runBashC(`rm '${safeFile.replaceAll("'", "'\\''")}'`);
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.equal(okRes.stdout, '');
  assert.equal(okRes.stderr, '');
  assert.equal(existsSync(safeFile), false);
  assertFakeHomeIntact(fakeHome);
});
