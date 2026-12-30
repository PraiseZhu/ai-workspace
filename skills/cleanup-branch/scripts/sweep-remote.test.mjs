import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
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
    if args[0]=='check-ref-format': sys.exit(0)
    assert args[0]=='push' and args[1]=='--force-with-lease='+args[-1][1:]+':'+sha
    record()
    sys.exit(int(args[-1].endswith('denied')))
assert args[:3]==['api','--hostname','github.com']
path=args[3]
if path=='user': reply(dict(login='PraiseZhu'))
if path.startswith('user/repos'):
    names=['PraiseZhu/broken','PraiseZhu/home','PraiseZhu/fork','PraiseZhu/old'] if 'affiliation=owner' in path else ['xindong/team','outside/team']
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
if slug=='home': names+=['stable','guard','main','master','release/a','integration/b','open','closed','advanced','missing','race','denied','late']
if fork: names+=['copied']
if slug=='base': names=['copied']
if rest[0].startswith('branches?'): reply([branch(n) for n in names])
assert rest[0].startswith('pulls?')
if 'state=open' in path: reply([{}] if 'late' in path else [])
if fork: reply([])
if slug=='base': names=['ok','other','copied']
head='PraiseZhu/fork' if slug=='base' else full
reply([dict(head=dict(ref=n,repo=dict(full_name=head),sha='b'*40 if n=='advanced' else sha),
    user=dict(login='someone' if n=='other' else ('praise-qa[bot]' if slug=='team' else 'PraiseZhu')),
    base=dict(repo=dict(full_name=full)),state='open' if n=='open' else 'closed',
    created_at='2026-01-01',merged_at=None if n=='closed' else '2026-01-02') for n in names if n!='missing'])
`;

function run(t, ...flags) {
  const dir = mkdtempSync(join(tmpdir(), 'sweep-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const tool of ['gh', 'git']) writeFileSync(join(dir, tool), fixture, { mode: 0o755 });
  const log = join(dir, 'writes');
  writeFileSync(log, '');
  const result = spawnSync(process.execPath, [script, ...flags], {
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
    eligible: 4, other: 1, default: 1, protected: 1, reserved: 4,
    open: 1, unmerged: 1, advanced: 1, noPR: 1,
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
    assert.equal(rows['PraiseZhu/home'].counts.open, 2);
    assert.ok(report.anomalies.some(a => a.failed === 1));
  });
}
