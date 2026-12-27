// SC3: scripts/test/run.mjs runs tests in a throwaway HOME with outbound network blocked,
// and exits 3 when a test touches the first level of the real HOME.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUN_MJS = join(REPO_ROOT, 'scripts', 'test', 'run.mjs');

const PROBE = `
import assert from 'node:assert/strict';
import dns from 'node:dns';
import net from 'node:net';
import { writeFileSync } from 'node:fs';
import test from 'node:test';

test('probe', async () => {
  const out = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  };
  for (const [name, fn] of [
    ['connect', () => net.connect(443, '1.1.1.1')],
    ['connectOptions', () => net.connect({ host: '1.1.1.1', port: 443 })],
    ['lookup', () => dns.lookup('example.com', () => {})],
    ['connectEmptyPath', () => net.connect({ host: '1.1.1.1', port: 443, path: '' })],
  ]) {
    try { fn().destroy?.(); out[name] = 'not-blocked'; } catch (err) { out[name] = err.code; }
  }
  try { await dns.promises.lookup('example.com'); out.promisesLookup = 'not-blocked'; } catch (err) { out.promisesLookup = err.code; }
  const server = net.createServer((s) => s.end('pong'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  out.loopback = await new Promise((resolve) => {
    const sock = net.connect(server.address().port, '127.0.0.1');
    let data = '';
    sock.on('data', (d) => { data += d; });
    sock.on('end', () => resolve(data));
    sock.on('error', (err) => resolve('error:' + err.code));
  });
  server.close();
  writeFileSync(process.env.PROBE_OUT, JSON.stringify(out));
});
`;

const TOUCH_REAL_HOME = `
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
test('touches the pretend real HOME', () => {
  mkdirSync(join(process.env.PRETEND_REAL_HOME, 'created-by-test'));
});
`;

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'run-mjs-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Stand-in for the real HOME: run.mjs snapshots this directory instead of the real one.
  const pretendHome = join(dir, 'pretend-home');
  mkdirSync(join(pretendHome, 'existing'), { recursive: true });
  return { dir, pretendHome };
}

function runRunner(args, env, runner = RUN_MJS) {
  // NODE_TEST_CONTEXT marks this process as a test child; a nested `node --test` would skip its files.
  const { NODE_TEST_CONTEXT, ...base } = process.env;
  const res = spawnSync(process.execPath, [runner, ...args], {
    cwd: REPO_ROOT,
    env: { ...base, ...env },
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(res.error, undefined, `run.mjs failed to start: ${res.error}`);
  assert.notEqual(res.status, null, `run.mjs was killed by ${res.signal}`);
  return res;
}

function underTmp(p) {
  const tmpReal = realpathSync(tmpdir());
  const real = realpathSync(p);
  return real.startsWith(tmpReal + sep);
}

test('SC3: tests run with HOME/USERPROFILE/XDG_* in a temp dir, outbound network blocked, loopback allowed', (t) => {
  const { dir, pretendHome } = sandbox(t);
  const probe = join(dir, 'probe.mjs');
  writeFileSync(probe, PROBE, 'utf8');
  const out = join(dir, 'probe-out.json');

  const res = runRunner([probe], { RUN_MJS_REAL_HOME: pretendHome, PROBE_OUT: out });
  assert.equal(res.status, 0, `run.mjs must pass the probe; stdout=${res.stdout} stderr=${res.stderr}`);
  const got = JSON.parse(readFileSync(out, 'utf8'));

  const realHome = userInfo().homedir;
  assert.ok(got.HOME, 'HOME must be set');
  assert.notEqual(resolve(got.HOME), resolve(realHome), 'HOME must not be the real home');
  assert.match(got.HOME.split(/[\\/]/).pop(), /^cw-test-/);
  assert.equal(existsSync(got.HOME), false, 'run.mjs must delete the fake HOME afterwards');
  assert.equal(resolve(dirname(got.HOME)), resolve(tmpdir()), 'fake HOME must live directly under the system temp dir');
  assert.equal(got.USERPROFILE, got.HOME);
  assert.equal(got.XDG_CONFIG_HOME, join(got.HOME, '.config'));
  assert.equal(got.XDG_CACHE_HOME, join(got.HOME, '.cache'));
  assert.equal(got.XDG_DATA_HOME, join(got.HOME, '.local', 'share'));

  assert.equal(got.connect, 'ERR_TEST_NETWORK_BLOCKED', 'connecting to 1.1.1.1:443 must throw ERR_TEST_NETWORK_BLOCKED');
  assert.equal(got.connectOptions, 'ERR_TEST_NETWORK_BLOCKED');
  assert.equal(got.lookup, 'ERR_TEST_NETWORK_BLOCKED', 'dns.lookup of a public name must throw');
  assert.equal(got.promisesLookup, 'ERR_TEST_NETWORK_BLOCKED', 'dns.promises.lookup of a public name must throw');
  assert.equal(got.connectEmptyPath, 'ERR_TEST_NETWORK_BLOCKED', "path: '' still dials host:port and must be blocked");
  assert.equal(got.loopback, 'pong', 'connecting to 127.0.0.1 must work');
});

test('SC3: run.mjs exits 3 and names the entry when a test creates something in the (pretend) real HOME', (t) => {
  const { dir, pretendHome } = sandbox(t);
  const touch = join(dir, 'touch.mjs');
  writeFileSync(touch, TOUCH_REAL_HOME, 'utf8');
  const before = readdirSync(pretendHome);

  const res = runRunner([touch], { RUN_MJS_REAL_HOME: pretendHome, PRETEND_REAL_HOME: pretendHome });
  assert.equal(res.status, 3, `run.mjs must exit 3; stdout=${res.stdout} stderr=${res.stderr}`);
  assert.match(res.stderr, /新增：created-by-test/);
  assert.deepEqual(readdirSync(pretendHome).sort(), [...before, 'created-by-test'].sort());
});

test('run.mjs passes a failing test status through and keeps exit 0 for a clean run', (t) => {
  const { dir, pretendHome } = sandbox(t);
  const failing = join(dir, 'failing.mjs');
  writeFileSync(failing, "import test from 'node:test';\ntest('fails', () => { throw new Error('boom'); });\n", 'utf8');
  const res = runRunner([failing], { RUN_MJS_REAL_HOME: pretendHome });
  assert.equal(res.status, 1, `failing test must make run.mjs exit 1; stderr=${res.stderr}`);

  const usage = runRunner([], { RUN_MJS_REAL_HOME: pretendHome });
  assert.equal(usage.status, 2, 'no test files is a usage error');

  const help = runRunner(['--help'], { RUN_MJS_REAL_HOME: pretendHome });
  assert.equal(help.status, 0, '--help exits 0');
  assert.match(help.stdout, /用法：node scripts\/test\/run\.mjs/);
});

test('run.mjs still runs (no silent exit 0) when started through a symlinked path', (t) => {
  const { dir, pretendHome } = sandbox(t);
  const failing = join(dir, 'failing.mjs');
  writeFileSync(failing, "import test from 'node:test';\ntest('fails', () => { throw new Error('boom'); });\n", 'utf8');
  const linkScripts = join(dir, 'link-scripts');
  symlinkSync(join(REPO_ROOT, 'scripts'), linkScripts);
  const res = runRunner([failing], { RUN_MJS_REAL_HOME: pretendHome }, join(linkScripts, 'test', 'run.mjs'));
  assert.equal(res.status, 1, `symlinked run.mjs must run the tests and fail; stdout=${res.stdout} stderr=${res.stderr}`);
});

test('run.mjs removes its fake HOME even when TMPDIR has trailing slashes', (t) => {
  const { dir, pretendHome } = sandbox(t);
  const passing = join(dir, 'passing.mjs');
  writeFileSync(passing, "import test from 'node:test';\ntest('ok', () => {});\n", 'utf8');
  const tmp2 = join(dir, 'tmp2');
  mkdirSync(tmp2);
  const res = runRunner([passing], { RUN_MJS_REAL_HOME: pretendHome, TMPDIR: `${tmp2}//` });
  assert.equal(res.status, 0, `stderr=${res.stderr}`);
  assert.deepEqual(readdirSync(tmp2).filter((n) => n.startsWith('cw-test-')), [], 'fake HOME must be removed');
});

test('run.mjs exits 3 when a test deletes the whole (pretend) real HOME', (t) => {
  const { dir, pretendHome } = sandbox(t);
  const wipe = join(dir, 'wipe.mjs');
  // Only ever removes the pretend HOME that sandbox() created inside a fresh mkdtemp directory.
  writeFileSync(
    wipe,
    "import { rmSync } from 'node:fs';\nimport test from 'node:test';\ntest('wipes', () => { rmSync(process.env.PRETEND_REAL_HOME, { recursive: true, force: true }); });\n",
    'utf8',
  );
  const res = runRunner([wipe], { RUN_MJS_REAL_HOME: pretendHome, PRETEND_REAL_HOME: pretendHome });
  assert.equal(res.status, 3, `run.mjs must exit 3; stderr=${res.stderr}`);
  assert.match(res.stderr, /读不了真家目录/);
});

test('this test file itself runs isolated when started through run.mjs', (t) => {
  if (!process.env.RUN_MJS_FAKE_HOME) {
    t.skip('not started through scripts/test/run.mjs');
    return;
  }
  assert.equal(process.env.HOME, process.env.RUN_MJS_FAKE_HOME);
  assert.notEqual(resolve(process.env.HOME), resolve(userInfo().homedir));
  assert.ok(underTmp(process.env.HOME), 'HOME must be inside the system temp dir');
});


test('Git discovery stops at the temporary root and preserves caller ceilings and checkout access', (t) => {
  const { dir, pretendHome } = sandbox(t);
  const caller = realpathSync(dir);
  const outer = join(caller, 'outer');
  const temp = join(outer, 'temp');
  const nested = join(temp, 'uninitialized');
  mkdirSync(nested, { recursive: true });
  const probe = join(dir, 'git-probe.mjs');
  const out = join(dir, 'git.json');
  writeFileSync(probe, `
    import { spawnSync } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';

    function git(cwd, ...args) {
      const { status, stdout, stderr, error } = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (error) throw error;
      return { status, stdout: stdout.trim(), stderr };
    }
    // Ignore repository overrides inherited from Git hooks before initializing the fixture.
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete process.env[key];
    const init = git(process.env.OUTER_REPO, 'init', '-q');
    if (init.status !== 0) throw new Error(init.stderr);
    const top = cwd => git(cwd, 'rev-parse', '--show-toplevel');
    writeFileSync(process.env.PROBE_OUT, JSON.stringify({
      nested: top(join(tmpdir(), 'uninitialized')),
      checkout: top(process.cwd()),
      ceilings: process.env.GIT_CEILING_DIRECTORIES,
    }));
  `);
  const res = runRunner([probe], {
    RUN_MJS_REAL_HOME: pretendHome, PROBE_OUT: out, OUTER_REPO: outer, TMPDIR: temp, TEMP: temp, TMP: temp,
    GIT_CEILING_DIRECTORIES: caller,
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const { nested: result, checkout, ceilings } = JSON.parse(readFileSync(out, 'utf8'));
  assert.ok(result.status > 0, JSON.stringify(result));
  assert.ok(!result.stdout.includes(outer));
  assert.ok(ceilings.split(delimiter).includes(caller));
  assert.ok(ceilings.split(delimiter).includes(realpathSync(temp)));
  assert.equal(checkout.status, 0, checkout.stderr);
  assert.equal(realpathSync(checkout.stdout), realpathSync(REPO_ROOT));
});
