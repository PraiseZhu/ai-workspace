import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createServer } from 'node:http';

const run = promisify(execFile);
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
function put(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function fixture(t) {
  mkdirSync('_tmp', { recursive: true });
  const base = mkdtempSync(join(realpathSync('_tmp'), 'demo-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const store = join(base, 'store');
  const origin = join(base, 'remote.git');
  const program = join(base, 'program');
  const bin = join(program, 'tools/pr-demos/bin/pr-demos.mjs');
  const out = join(store, '_tmp/pr-demos-site');
  const env = {
    PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1',
    PR_DEMOS_HOME: store, PR_DEMOS_ORIGIN: origin, PR_DEMOS_BY: 'fixture',
    PR_DEMOS_SKIP_ONLINE: '1', PR_DEMOS_SITE_URL: 'https://example.invalid',
    PR_DEMOS_GH: join(base, 'fake-gh'), PR_DEMOS_CONFIRM_AUTHOR: 'designer',
  };
  put(join(base, '.gitconfig'), '[user]\n name = Test\n email = test@example.invalid\n');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  for (const dir of [store, program]) git(base, 'init', '-q', '-b', 'main', dir);
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  chmodSync(origin, 0o700);
  for (const file of ['bin/pr-demos.mjs','src/lib.mjs','src/store.mjs','src/site.mjs']) {
    const dest = join(program, 'tools/pr-demos', file);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(resolve(import.meta.dirname, '..', file), dest);
  }
  git(program, 'add', '.');
  git(program, 'commit', '-qm', 'tool');
  put(join(store, '.gitignore'), '_tmp/\n.worktrees/\n');
  put(join(store, 'site/template.html'), '<script>const data=/*__PR_DEMOS_DATA__*/{}</script>');
  put(join(store, 'site/assets/test.css'), 'body{}');
  put(join(store, 'entries/a/b/issue-1.json'), JSON.stringify({
    owner:'a', repo:'b', issue:1, task:'示例', tier:'style', latest:1,
    versions:[{ v:1, date:'2026-01-01', by:'test', note:'第一稿' }],
  }));
  for (const name of ['demos/a/b/issue-1/v1', '_tmp/red', '_tmp/blue']) {
    put(join(store, name, 'index.html'), '<img src="sample.svg">');
    put(join(store, name, 'sample.svg'), '<svg><title>' + name + '</title></svg>');
  }
  git(store, 'remote', 'add', 'origin', origin);
  function publish() {
    git(store, 'add', '-A');
    git(store, 'commit', '-qm', 'fixture');
    git(store, 'push', '-q', 'origin', 'main');
  }
  publish();
  const cli = (args, extra = {}, entry = bin) => run(process.execPath, [entry, ...args], { cwd: store, env: { ...env, ...extra } });
  return { base, bin, store, origin, program, out, env, git, publish, cli };
}

const save = name => ['add','--issue','a/b#1','--demo','_tmp/' + name,'--note',name];

test('未配置、程序目录、软链、读写来源错配、空索引不改旧输出', async t => {
  const { cli, store, git, program, out, publish, origin } = fixture(t);
  await cli(['build']);
  const old = read(join(out, 'index.html'));
  const unchanged = () => assert.equal(read(join(out, 'index.html')), old);
  for (const home of ['', program, join(program, 'tools/pr-demos')]) {
    await assert.rejects(cli(save('red'), { PR_DEMOS_HOME: home }), /PR_DEMOS_HOME|独立目录/);
    unchanged();
  }
  symlinkSync(program, join(store, '_tmp/link'));
  await assert.rejects(cli(['build','--out','_tmp/link/site']), /软链|真实路径/);
  git(store,'remote','set-url','--push','origin','https://github.com/example/public.git');
  await assert.rejects(cli(save('red')), /来源必须唯一/);
  git(store,'remote','set-url','--push','origin',origin);
  git(store, 'rm', '-q', 'entries/a/b/issue-1.json');
  put(join(store,'entries/.keep'),'');
  publish();
  const before = git(origin,'rev-parse','main');
  for (const args of [['build'],save('red')]) await assert.rejects(cli(args), /索引为空/);
  assert.equal(git(origin,'rev-parse','main'), before);
  unchanged();
  assert.ok(!existsSync(join(store,'.git/pr-demos.lock')));
});

test('并发存稿、确认版、最新版、图片与旧链接分别可读', async t => {
  const { cli, out, env, program, git, origin } = fixture(t);
  const results = await Promise.all(['red','blue'].map(name => cli(save(name))));
  assert.deepEqual(results.map(r => r.stdout.match(/issue-1\/(v\d+)/)[1]).sort(), ['v2','v3']);
  put(env.PR_DEMOS_GH, `#!/bin/sh
if [ "$1" = pr ]; then
echo '{"closingIssuesReferences":[{"repository":{"owner":{"login":"a"},"name":"b"},"number":1}]}'
else
echo '{"comments":[{"author":{"login":"designer"},"body":"确认 v1"}]}'
fi
`);
  chmodSync(env.PR_DEMOS_GH, 0o700);
  await cli(['add','--repo','a/b','--pr','7','--demo','_tmp/red','--task','演示']);
  const entry = json(join(out,'entries/a/b/issue-1.json'));
  assert.equal(entry.latest, 3);
  assert.equal(json(join(out,'entries/a/b/pr-7.json')).confirmedVersion, 1);
  assert.match(read(join(out,'index.html')), /"v":1,"latest":3/);
  for (const {v,note} of entry.versions) {
    const path = join(out,'demos/a/b/issue-1/v'+v);
    assert.match(read(join(path,'index.html')), /src="sample.svg"/);
    assert.ok(read(join(path,'sample.svg')).includes(v === 1 ? 'issue-1/v1' : '_tmp/' + note));
  }
  const versions = json(join(out,'version.json'));
  assert.equal(versions.sha, git(origin,'rev-parse','main'));
  assert.equal(versions.toolSha, git(program,'rev-parse','HEAD'));
  assert.equal(versions.templateSha, git(origin,'rev-parse','main:site'));
  const server = createServer((req,res) => {
    const path = join(out,req.url);
    if (!existsSync(path)) res.writeHead(404).end();
    else res.end(read(path));
  });
  await new Promise(done => server.listen(0,'127.0.0.1',done));
  t.after(() => server.close());
  env.PR_DEMOS_SITE_URL = 'http://127.0.0.1:' + server.address().port;
  for (const v of ['1','2','3']) {
    const r = await cli(['check','--issue','a/b#1','--version',v]);
    assert.ok(r.stdout.includes('issue-1/v'+v));
  }
  assert.match((await cli(['check','a/b','7'])).stdout,/pr-7/);
  await assert.rejects(cli(['check','--issue','a/b#1','--version','4']),/没有 v4/);
});

test('原参数存稿后仅凭内容仓重建，页面、图片与条目逐字节一致', async t => {
  const { cli, store, out, base, program, bin } = fixture(t);
  const original = process.env.PR_DEMOS_LEGACY_BIN;
  const old = join(store, '_tmp/first');
  const args = [...save('blue'), '--out', '_tmp/first'];
  let first;
  if (original) {
    // 在原命令的进程里只将模板与静态资源读取重定向到合成目录。
    const preload = join(base, 'fixture.cjs');
    put(preload, `
      const fs = require('node:fs');
      const path = require('node:path');
      const site = path.resolve(path.dirname(process.argv[1]), '../site');
      for (const name of ['readFileSync','cpSync']) {
        const fn = fs[name];
        fs[name] = (file,...rest) => {
          if (typeof file === 'string' && file.startsWith(site + path.sep)) {
            file = path.join(process.cwd(), 'site', path.relative(site,file));
          }
          return fn(file,...rest);
        };
      }
      require('node:module').syncBuiltinESMExports();
    `);
    first = await cli(args, { NODE_OPTIONS: '--require=' + JSON.stringify(preload) }, original);
  } else {
    first = await cli(args);
  }
  assert.match(first.stdout,/issue-1\/v2/);
  assert.equal(existsSync(join(store, 'bin')),false);
  await cli(['build']);
  const index = read(join(out,'index.html'));
  assert.match(index, /"latest":2/);
  for (const path of ['index.html','entries/a/b/issue-1.json','assets/test.css','demos/a/b/issue-1/v2/sample.svg']) {
    assert.equal(read(join(out,path)),read(join(old,path)));
  }
  assert.equal(json(join(out,'version.json')).sha,json(join(old,'version.json')).sha);
  put(join(program,'tools/pr-demos/src/site.mjs'), read(join(program,'tools/pr-demos/src/site.mjs')) + '\n');
  await assert.rejects(cli(['build'],{},bin),/程序文件与提交不一致/);
  assert.equal(read(join(out,'index.html')), index);
});

test('公开远端在取回内容和写入前被拒绝', async t => {
  const { cli, env, base, git, store, out } = fixture(t);
  const url = 'https://github.com/example/public.git';
  git(store,'remote','set-url','origin', url);
  put(join(base,'gh'), '#!/bin/sh\necho \'{"visibility":"PUBLIC","nameWithOwner":"example/public"}\'\n');
  chmodSync(join(base,'gh'),0o700);
  await assert.rejects(cli(save('blue'), { PATH: base + ':' + env.PATH, PR_DEMOS_ORIGIN: url }), /只允许已核实的私有存储/);
  assert.equal(existsSync(out),false);
  assert.equal(existsSync(join(store,'.worktrees')),false);
});

test('调用方工作树允许显式输出，拒绝程序仓、嵌套仓、已跟踪路径和公开来源', async t => {
  const { base, bin, store, origin, program, git, env } = fixture(t);
  const caller = join(base, 'caller');
  const work = join(base, 'work');
  git(base, 'init', '-q', '-b', 'main', caller);
  put(join(caller, 'tracked/file'), 'keep');
  git(caller, 'add', '.');
  git(caller, 'commit', '-qm', 'caller');
  git(caller, 'worktree', 'add', '--detach', work, 'HEAD');
  const render = (cwd, out, extra = {}) => run(process.execPath, [
    bin, 'add', '--issue', 'a/b#1', '--demo', join(store, '_tmp/red'), '--out', out,
  ], { cwd, env: { ...env, ...extra } });
  for (const cwd of [caller, work]) {
    await render(cwd, '_tmp/site');
    assert.ok(read(join(cwd, '_tmp/site/index.html')).includes('示例'));
    assert.equal(git(cwd, 'status', '--porcelain'), '');
  }
  const before = git(origin, 'rev-parse', 'main');
  git(work, 'init', '-q', 'nested');
  await assert.rejects(render(work, 'nested/site'), /其他仓库/);
  await assert.rejects(render(work, 'tracked'), /受跟踪/);
  await assert.rejects(render(program, '_tmp/site'), /程序/);
  git(caller, 'remote', 'add', 'origin', 'https://github.com/example/public.git');
  put(join(base, 'gh'), '#!/bin/sh\necho \'{"visibility":"PUBLIC","nameWithOwner":"example/public"}\'\n');
  chmodSync(join(base, 'gh'), 0o700);
  await assert.rejects(render(work, '_tmp/site', { PATH: base + ':' + env.PATH }), /私有/);
  assert.equal(git(origin, 'rev-parse', 'main'), before);
  assert.equal(read(join(work, 'tracked/file')), 'keep');
  assert.equal(json(join(work, '_tmp/site/version.json')).sha, before);
  git(caller, 'remote', 'set-url', 'origin', 'https://github.com/example/private.git');
  put(join(base, 'gh'), `#!/bin/sh
echo '{"visibility":"PRIVATE","nameWithOwner":"example/private"}'
`);
  await render(work, '_tmp/site', { PATH: base + ':' + env.PATH });
  assert.equal(json(join(work, '_tmp/site/version.json')).sha, git(origin, 'rev-parse', 'main'));
  assert.equal(git(work, 'ls-files', '--others', '--exclude-standard', '--', '_tmp/site'), '');
});
