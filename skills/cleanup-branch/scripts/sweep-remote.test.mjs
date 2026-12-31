import { test } from 'node:test';
import assert from 'node:assert/strict';
import { symlinkSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./sweep-remote.mjs', import.meta.url));
const fixture = `#!/usr/bin/env python3
import sys, os, json
cmd, *args = sys.argv
sha = 'a'*40
def reply(x):
    print(json.dumps(x))
    sys.exit(0)
def record():
    with open(os.environ['WRITES'],'a') as f:
        print(' '.join(args),file=f)
if cmd.endswith('/git'):
    if args[0] in ['check-ref-format','init']: sys.exit(0)
    assert os.path.basename(os.getcwd()).startswith('remote-sweep-')
    assert args[0]=='push' and args[1]=='--force-with-lease='+args[-1][1:]+':'+sha
    record()
    sys.exit(int(args[-1].endswith('denied')))
assert args[:3]==['api','--hostname','github.com']
path=args[3]
mode=os.getenv('CASE')
if mode:
    with open(os.environ['READS'],'a') as f: print(path,file=f)
if path=='user': reply(dict(login='PraiseZhu'))
if path.startswith('user/repos'):
    names=['PraiseZhu/broken','PraiseZhu/home','PraiseZhu/fork','PraiseZhu/old'] if 'affiliation=owner' in path else ['xindong/team','outside/team']
    if mode: names=['PraiseZhu/fork'] if 'affiliation=owner' in path else []
    reply([dict(full_name=n) for n in names])
_,org,slug,*rest=path.split('/')
full=org+'/'+slug
fork=slug=='fork'
parent=dict(full_name='up/base')
if slug=='broken': sys.exit(1)
if not rest:
    if len(args)>4:
        assert full=='PraiseZhu/home' and args[4:]==['-X','PATCH','-F','delete_branch_on_merge=true']
        record()
        reply(dict(delete_branch_on_merge=True))
    reply(dict(full_name=full,id=1,default_branch='stable',archived=slug=='old',permissions=dict(push=True),fork=fork,parent=parent,source=parent,delete_branch_on_merge=False))
def branch(n):
    return dict(name=n,commit=dict(sha=sha),protected=n=='guard')
if rest[0]=='branches':
    b=branch(rest[1])
    if rest[1]=='race': b['commit']['sha']='b'*40
    reply(b)
names=['ok','other']
if slug=='home': names+=['stable','guard','main','master','release/a','integration/b','open','closed','advanced','missing','race','denied','late','stack','newbase']
if fork: names+=['copied']
if fork and mode:
    names={'empty':['stable'],'late404':['ok','other'],'push':['denied']}.get(mode,['ok'])
if slug=='base': names=['copied']
if rest[0].startswith('branches?'): reply([branch(n) for n in names])
assert rest[0].startswith('pulls?')
if 'state=open' in path: reply([{}] if 'late' in path or 'base=newbase' in path else [])
if fork: reply([])
if slug=='base':
    from urllib.parse import parse_qs
    query=parse_qs(path.split('?')[1])
    assert query['state']==['all']
    name=query['head'][0].split(':',1)[1]
    assert query['head']==['PraiseZhu:'+name]
    names=[name]
    if mode:
        count=open(os.environ['READS']).read().splitlines().count(path)
        if mode in ['404','502','empty'] or (mode=='late404' and name=='other') or (mode=='retry' and count==1):
            code=502 if mode in ['502','retry'] else 404
            print('gh: private-detail '+os.getcwd()+' (HTTP %d)'%code,file=sys.stderr)
            sys.exit(1)
        if mode=='invalid': reply({})
head='PraiseZhu/fork' if slug=='base' else full
reply([dict(head=dict(ref=n,repo=dict(full_name=head),sha='b'*40 if n=='advanced' else sha),
    user=dict(login='someone' if n=='other' else ('praise-qa[bot]' if slug=='team' else 'PraiseZhu')),
    base=dict(repo=dict(full_name=full),ref='stack' if n=='open' else 'stable'),state='open' if n=='open' else 'closed',
    created_at='2026-01-01',merged_at=None if n=='closed' else '2026-01-02') for n in names if n!='missing'])
`;

function run(t, ...flags) {
  const dir = mkdtempSync(join(tmpdir(), 'sweep-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const tool of ['gh', 'git']) writeFileSync(join(dir, tool), fixture, { mode: 0o755 });
  const log = join(dir, 'writes');
  writeFileSync(log, '');
  const link = join(dir, 'installed.mjs');
  symlinkSync(script, link);
  const result = spawnSync(process.execPath, [flags.includes('--daily') ? link : script, ...flags], {
    cwd: dir,
    env: { HOME: dir, PATH: dir + ':' + process.env.PATH, WRITES: log },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  const rows = Object.fromEntries(report.repositories.map(row => [row.repo, row]));
  assert.equal(rows['PraiseZhu/broken'].status, 'scanFailed');
  assert.equal(rows['PraiseZhu/old'].status, 'archived');
  assert.equal(rows['outside/team'], undefined);
  return { rows, writes: readFileSync(log, 'utf8').split('\n').filter(Boolean), report };
}

test('只读分类完整，错误隔离，零写入', t => {
  const { rows, writes } = run(t);
  assert.deepEqual(writes, []);
  assert.deepEqual(rows['PraiseZhu/home'].counts, {
    eligible: 5, other: 1, default: 1, protected: 1, reserved: 4,
    open: 2, unmerged: 1, advanced: 1, noPR: 1,
  });
  assert.deepEqual(rows['PraiseZhu/fork'].counts, { eligible: 1, other: 1, upstream: 1 });
  assert.deepEqual(rows['xindong/team'].counts, { eligible: 1, other: 1 });
});

for (const daily of [false, true]) {
  test(daily ? '每日只查设置并清扫' : '首次只开启自有仓设置并清扫', t => {
    const { rows, writes, report } = run(t, '--apply', ...(daily ? ['--daily'] : []));
    assert.equal(writes.filter(s => s.includes('PATCH')).length, daily ? 0 : 1);
    assert.equal(rows['PraiseZhu/home'].setting, daily ? 'disabled' : 'enabledNow');
    for (const name of ['PraiseZhu/home','PraiseZhu/fork','xindong/team']) {
      assert.equal(rows[name].counts.deleted, 1);
      assert.ok(writes.some(s => s.endsWith(name + '.git :refs/heads/ok')));
    }
    assert.equal(writes.filter(s => s.startsWith('push')).length, 4);
    assert.equal(rows['PraiseZhu/home'].counts.changed, 1);
    assert.equal(rows['PraiseZhu/home'].counts.open, 4);
    assert.ok(report.anomalies.some(a => a.failed === 1));
  });
}

test('从非仓库目录运行真实 Git，租约只删除末端一致的本地替身引用', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sweep-local-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = join(dir, 'home.git');
  const env = {
    HOME: dir, TMPDIR: dir, PATH: dir + ':' + process.env.PATH,
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', WRITES: join(dir, 'writes'),
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', input: '' }).trim();
  git('init', '--bare', '-q', remote);
  git('config', '--global', 'url.file://' + remote + '.insteadOf', 'https://github.com/PraiseZhu/home.git');
  const bare = (...args) => git('--git-dir=' + remote, ...args);
  const tree = bare('mktree');
  const expected = bare('commit-tree', tree, '-m', 'merged');
  const newer = bare('commit-tree', tree, '-p', expected, '-m', 'newer');
  bare('update-ref', 'refs/heads/ok', expected);
  bare('update-ref', 'refs/heads/denied', newer);
  writeFileSync(join(dir, 'gh'), fixture.replace("'a'*40", "'" + expected + "'"), { mode: 0o755 });
  const result = spawnSync(process.execPath, [script, '--apply'], { cwd: dir, env, encoding: 'utf8' });
  const row = JSON.parse(result.stdout).repositories.find(r => r.repo === 'PraiseZhu/home');
  assert.equal(row.counts.deleted, 1);
  assert.equal(row.counts.deleteFailed, 1);
  assert.equal(bare('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'), 'refs/heads/denied ' + newer);
});

function forkScan(t, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'fork-sweep-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const tool of ['gh', 'git']) writeFileSync(join(dir, tool), fixture, { mode: 0o755 });
  const reads = join(dir, 'reads');
  const writes = join(dir, 'writes');
  writeFileSync(writes, '');
  const result = spawnSync(process.execPath, [script, '--apply', '--daily'], {
    cwd: dir, encoding: 'utf8',
    env: { HOME: dir, TMPDIR: dir, PATH: dir + ':' + process.env.PATH, CASE: mode, READS: reads, WRITES: writes },
  });
  const report = JSON.parse(result.stdout);
  assert.ok(!result.stdout.includes(dir) && !result.stdout.includes('private-detail'));
  const pulls = readFileSync(reads, 'utf8').trim().split('\n').filter(p => p.includes('/pulls?'));
  return { row: report.repositories[0], anomalies: report.anomalies, pulls,
    writes: readFileSync(writes, 'utf8').split('\n').filter(Boolean) };
}

test('仅默认分支时不查询任何 PR', t => {
  const { row, anomalies, pulls } = forkScan(t, 'empty');
  assert.equal(row.status, 'ok');
  assert.deepEqual(anomalies, []);
  assert.deepEqual(pulls, []);
});

for (const [mode, status, reason, count] of [
  ['404', 'upstreamUnreadable', 'upstreamPullsNotFound', 1],
  ['late404', 'upstreamUnreadable', 'upstreamPullsNotFound', 2],
  ['502', 'scanFailed', 'apiError:502', 2],
  ['invalid', 'scanFailed', 'incomplete', 1],
]) {
  test('上游读取异常整仓零写入 ' + mode, t => {
    const { row, anomalies, pulls, writes } = forkScan(t, mode);
    assert.equal(row.status, status);
    assert.equal(row.reason, reason);
    assert.equal(anomalies[0].reason, reason);
    assert.equal(pulls.filter(p => p.startsWith('repos/up/')).length, count);
    assert.deepEqual(writes, []);
  });
}

test('按候选 head 查询上游，502 只重试一次', t => {
  const { row, pulls } = forkScan(t, 'retry');
  assert.equal(row.status, 'ok');
  const scans = pulls.filter(p => p.startsWith('repos/up/') && p.includes('state=all'));
  assert.equal(scans.length, 2);
  assert.ok(scans.every(p => new URLSearchParams(p.split('?')[1]).get('head') === 'PraiseZhu:ok'));
  assert.equal(row.counts.deleted, 1);
});

test('租约推送失败不重试', t => {
  const { row, writes } = forkScan(t, 'push');
  assert.equal(row.counts.deleteFailed, 1);
  assert.equal(writes.length, 1);
});
