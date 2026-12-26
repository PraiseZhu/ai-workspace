import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createRefresh, mergedKnowledge } from '../scripts/lib/knowledge-refresh.mjs';
import { delivery } from '../scripts/lib/knowledge-delivery.mjs';

const repo = 'PraiseZhu/ai-workspace', ref = repo + '#11', author = 'PraiseZhu';
const head = 'a'.repeat(40), upstream = 'b'.repeat(40), path = 'skills/approve-exec/scripts/batch.mjs';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const access = { product: true, specialty: true };
  const knowledge = { repo, ref, author, newTask: true, root, version: 'v1',
    roles: { lead: access, acceptance: access, executor: access }, named: [{ id: 'first', mode: '保持' }] };
  function install(revision, status = 'active') {
    const raw = JSON.stringify({ repo, version: 'v1', rules: [
      { id: 'first', file: 'a.md', paths: [path], revision, status },
      { id: 'second', file: 'b.md', paths: ['old.js'], revision: '1', status: 'active' },
    ] });
    writeFileSync(join(root, 'knowledge.json'), raw);
    knowledge.digest = createHash('sha256').update(raw).digest('hex');
    return delivery({ repo, ref, author, knowledge, setting: 'workspace', scope: [path], role: 'executor' });
  }
  const baseline = install('one');
  const release = { source: baseline.source, head, reviewed: head, merged: upstream, installed: upstream,
    status: 'active', expires: '2099-01-01T00:00:00Z' };
  const record = { baseline, knowledge, opening: structuredClone(knowledge), release, pr: 5 };
  const input = { repo, ref, author, record, role: 'lead', setting: 'workspace', scope: [path],
    head, upstream, pr: 5, entries: [{ filename: path, status: 'modified', sha: head }] };
  return { input, install, root, record, release };
}

test('开工来源与分角色查询分开，冷恢复一致，暖读不重解，换版只重验一项', t => {
  const { input, record, release, install } = fixture(t);
  const refresh = createRefresh();
  const first = refresh(input);
  assert.equal(first.ok, false);
  assert.equal(first.source, record.baseline.source);
  assert.deepEqual(createRefresh()(input), first);
  assert.deepEqual(refresh(input), first);
  record.previous = { lead: first };
  assert.throws(() => refresh(input));
  delete record.previous;
  record.confirmed = { lead: first.version };
  record.previous = { lead: refresh(input) };
  const warm = refresh(input);
  assert.equal(warm.ok, true);
  assert.equal(warm.parses, first.parses);
  assert.deepEqual(warm.affected, []);
  for (const patch of [{ head: upstream }, { upstream: head }, { scope: [path, 'x'] },
    { entries: [{ filename: path, previous_filename: 'old.js', status: 'renamed' }] },
    { entries: [{ filename: path, status: 'removed' }] }]) {
    const changed = refresh({ ...input, ...patch });
    assert.notEqual(changed.version, first.version);
    assert.equal(changed.ok, false);
  }
  release.source = install('two').source;
  const next = refresh(input);
  assert.equal(next.affected.length, 1);
  assert.equal(next.ok, false);
  assert.deepEqual(next.baseline, first.baseline);
  record.confirmed = { lead: next.version };
  assert.equal(refresh(input).ok, true);
  assert.equal(refresh({ ...input, role: 'acceptance' }).ok, false);
  assert.doesNotMatch(JSON.stringify(next), /batch\.mjs|first|PraiseZhu/);
});

test('撤回、过期、未审、未安装、跨主体、冲突和中断均不能复用暖缓存', t => {
  const { input, root, record, release, install } = fixture(t);
  const refresh = createRefresh();
  record.confirmed = { lead: refresh(input).version };
  for (const patch of [{ status: 'withdrawn' }, { status: 'rejected' }, { reviewed: null },
    { installed: head }, { expires: '2000-01-01' }, { source: head }]) {
    assert.throws(() => refresh({ ...input, record: { ...record, release: { ...release, ...patch } } }));
  }
  assert.throws(() => refresh({ ...input, author: 'unknown' }));
  assert.throws(() => refresh({ ...input, role: 'executor' }));
  writeFileSync(join(root, 'knowledge.json'), '{');
  assert.throws(() => refresh(input));
  release.source = install('two', 'withdrawn').source;
  assert.throws(() => refresh(input));
  release.source = install('one').source;
  record.opening.roles.lead.product = false;
  assert.throws(() => refresh(input));
  record.opening.roles.lead.product = true;
  record.knowledge.readOnly = ['a.md'];
  assert.throws(() => refresh(input));
  delete record.knowledge.readOnly;
  delete record.knowledge.roles.lead;
  assert.throws(() => refresh(input));
});

test('终验从真实文件列表重建，丢页和旧提交待核，开关关闭不读取', t => {
  const { input, record, root } = fixture(t);
  const file = join(root, 'manifest.json');
  const merged = [{ ref: repo + '#5', item: ref, head }];
  record.confirmed = { acceptance: createRefresh()({ ...input, role: 'acceptance' }).version };
  writeFileSync(file, JSON.stringify({ tasks: { [ref]: record } }));
  const pull = { user: { login: author }, head: { sha: head }, base: { sha: upstream }, merged_at: 'today', changed_files: 1 };
  const gh = ([method, url]) => {
    assert.equal(method, 'api');
    if (url.includes('/files?')) return input.entries;
    if (url.endsWith('/issues/11')) return { user: pull.user, body: '## 范围\n- `' + path + '`：入口' };
    return pull;
  };
  const env = process.env.APPROVE_EXEC_SPECIALTY;
  t.after(() => { if (env === undefined) delete process.env.APPROVE_EXEC_SPECIALTY; else process.env.APPROVE_EXEC_SPECIALTY = env; });
  delete process.env.APPROVE_EXEC_SPECIALTY;
  assert.deepEqual(mergedKnowledge(null, merged, file), []);
  process.env.APPROVE_EXEC_SPECIALTY = 'workspace';
  assert.equal(mergedKnowledge(gh, merged, file)[0].result.ok, true);
  pull.changed_files++;
  assert.throws(() => mergedKnowledge(gh, merged, file));
  pull.head.sha = upstream;
  assert.throws(() => mergedKnowledge(gh, merged, file));
});

test('跨语言环境重建中英文路径时版本和材料摘要一致', t => {
  const { input } = fixture(t);
  input.entries.push({ filename: 'skills/示例/SKILL.md', status: 'modified', sha: head });
  const url = new URL('../scripts/lib/knowledge-refresh.mjs', import.meta.url);
  const script = `import { createRefresh } from ${JSON.stringify(url.href)};
    import { readFileSync } from 'node:fs';
    console.log(JSON.stringify(createRefresh()(JSON.parse(readFileSync(0, 'utf8')))));`;
  const replay = lang => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, LANG: lang, LC_ALL: lang }, input: JSON.stringify(input), encoding: 'utf8',
  }));
  assert.deepEqual(replay('en_US.UTF-8'), replay('zh_CN.UTF-8'));
});
