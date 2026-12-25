import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect, preflight } from '../scripts/preflight.mjs';

test('七项各有三态，查不到不能作为通过证据', () => {
  const ok = { files: ['src/a'], ci: true, quota: true, retired: false, base: 'main', branchExists: true,
    oversize: false, format: true, online: true, unlocked: true, account: true, access: true, budget: true };
  assert.deepEqual(preflight({}).map(x => x.result), Array(7).fill('查不到'));
  assert.deepEqual(preflight(ok).map(x => x.result), Array(7).fill('没事'));
  const bad = { files: ['.github/ci/run'], quota: false, retired: true, base: 'other',
    format: false, unlocked: false, access: false };
  assert.deepEqual(preflight(bad).map(x => x.result), Array(7).fill('要用户点'));
});

// 按脱敏统计逐次重建输入。文件名、检查名及接口响应是模拟值，不包含原始仓库记录。
test('十六次授权提问从 GitHub、文件系统与拟写正文回放', t => {
  mkdirSync('_tmp', { recursive: true });
  const dir = mkdtempSync('_tmp/preflight-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const large = dir + '/source.js';
  writeFileSync(large, Buffer.alloc(1024 * 1024 + 1));
  const none = { workflows: [], total_count: 0 };
  const active = { workflows: [{ state: 'active' }], total_count: 1 };
  const locked = { workflow_runs: [{ conclusion: 'startup_failure', check_suite_id: 1 }] };
  const branches = ['main', 'release/sample'];
  const samples = [
    ['公开脚本甲', 0, { files: ['.github/ci/test.py'] }],
    ['公开脚本乙', 0, { files: ['.github/ci/run.sh'] }],
    ['公开脚本丙', 0, { files: ['.github/ci/check.mjs'] }],
    ['公开工作流和脚本', 0, { files: ['.github/workflows/check.yml', 'scripts/run'] }],
    ['公开工作流多项', 0, { files: ['.github/workflows/test.yml', 'scripts/a', 'scripts/b'] }],
    ['组织工作流', 0, { files: ['.github/workflows/build.yml'] }],
    ['私有无检查甲', 1, { workflows: none }],
    ['私有无检查乙', 1, { workflows: none }],
    ['个人无检查', 1, { workflows: none }],
    ['私有无检查且锁定', 1, { workflows: none, runs: locked }],
    ['私有额度锁定', 1, { workflows: active, runs: locked }],
    ['组织单分支', 2, { bases: ['main'], contexts: ['legacy'] }],
    ['组织双分支甲', 2, { bases: branches, contexts: ['build', 'legacy'] }],
    ['组织双分支乙', 2, { bases: branches, contexts: ['legacy', 'tests'] }],
    ['组织源文件', 4, { files: [large] }],
    ['公开小修', 4, { files: ['a.js', 'b.js'], prBody: '## 改动\n多处小修' }],
  ];
  assert.equal(samples.length, 16);
  const missed = [];
  for (const [name, index, sample] of samples) {
    for (const base of sample.bases ?? ['main']) {
      const files = sample.files ?? ['src/main.js'];
      const body = '## 范围\n- 做：' + files.map(p => '`' + p + '`').join('、');
      const read = path => {
        if (path.endsWith('/issues/1')) return { state: 'open', body };
        if (path.endsWith('/branches/' + encodeURIComponent(base))) {
          return { name: base, protection: { required_status_checks: { contexts: sample.contexts ?? [] } } };
        }
        if (path.endsWith('/actions/workflows?per_page=100')) return sample.workflows ?? active;
        if (path.endsWith('/actions/runs?per_page=10')) return sample.runs ?? { workflow_runs: [] };
        if (path.endsWith('/check-suites/1/check-runs')) return { check_runs: [{ output: { summary: 'spending limit' } }] };
        throw new Error(path);
      };
      const facts = { base, retiredChecks: ['legacy'], prBody: sample.prBody };
      const hit = inspect('example/demo#1', facts, read)[index];
      if (hit.result !== '要用户点') missed.push({ name, base, ...hit });
    }
  }
  assert.deepEqual(missed, []);
});

test('开单前保留声明，开单后只认实际首行，范围不含排除项', () => {
  const base = 'release/sample';
  const read = path => path.includes('/branches/') ? { name: base }
    : path.includes('/issues/') ? { state: 'open', body: '## 范围\n- 做：`src/a`\n- 不做：`.github/workflows/run.yml`' } : null;
  const facts = { base, declared: base };
  assert.equal(inspect('example/demo', facts, read)[3].result, '没事');
  const result = inspect('example/demo#1', facts, read);
  assert.equal(result[3].result, '要用户点');
  assert.equal(result[0].result, '没事');
  for (const path of ['.github/**', '.github/*']) {
    assert.equal(inspect('example/demo', { files: [path] }, read)[0].result, '要用户点');
  }
});

test('真实接口形状，工作流、停运名单与额度来自不同证据', () => {
  const results = inspect('example/demo', { base: 'main', retiredChecks: ['old'] }, path => {
    if (path.includes('/branches/')) return { name: 'main', protection: { required_status_checks: { contexts: ['old'] } } };
    if (path.includes('/actions/workflows')) return { total_count: 1, workflows: [{ state: 'active' }] };
    if (path.includes('/actions/runs')) return { workflow_runs: [{ conclusion: 'startup_failure', check_suite_id: 1 }] };
    if (path.includes('/check-suites/')) return { check_runs: [{ output: { summary: 'billing' } }] };
  });
  assert.deepEqual(results.slice(1, 4).map(x => x.result), ['要用户点', '要用户点', '没事']);
});

test('不做和分工跳过整个缩进列表，再遇同级做项恢复扫描', () => {
  const lines = ['## 范围', '- 做：`src/a`', '- 不做：', '', '  - 不涉及自动检查',
    '    - `.github/**`', '- 分工：', '  - 对方负责 `.github/ci/outside`'];
  const read = path => path.includes('/issues/') ? { state: 'open', body: lines.join('\n') } : null;
  assert.equal(inspect('example/demo#1', {}, read)[0].result, '没事');
  lines.push('- 做：', '  - `.github/ci/inside`');
  assert.equal(inspect('example/demo#1', {}, read)[0].result, '要用户点');
});

test('通过软链执行预检也拒绝错误仓名', async t => {
  const { symlinkSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  mkdirSync('_tmp', { recursive: true });
  const dir = mkdtempSync('_tmp/preflight-link-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(new URL('../../', import.meta.url), dir + '/skills', 'dir');
  const link = dir + '/skills/open-issue/scripts/preflight.mjs';
  const run = spawnSync(process.execPath, [link, 'invalid'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /请指定 owner/);
  const preserved = spawnSync(process.execPath, ['--preserve-symlinks-main', link, 'invalid'], { encoding: 'utf8' });
  assert.equal(preserved.status, 1);
  assert.match(preserved.stderr, /请指定 owner/);
  const url = new URL('../scripts/preflight.mjs', import.meta.url);
  const imported = spawnSync(process.execPath, ['-e', 'import(' + JSON.stringify(url.href) + ')', 'nonexistent-arg']);
  assert.equal(imported.status, 0, imported.stderr.toString());
});

test('事实拼错和字符串布尔在读取远端之前报错，嵌套只读路径不算改自动检查',()=>{
  for (const facts of [{onilne:true},{access:'false'},{files:'a.js'},{retiredChecks:'ci'}]) {
    assert.throws(()=>inspect('example/demo',facts,()=>assert.fail('不应读取远端')),/未知字段|布尔|数组/);
  }
  const body='## 范围\n- 做：`src/a.js`\n- 只读：\n  - `.github/ci/run`';
  assert.equal(inspect('example/demo#1',{},url=>url.includes('/issues/')?{state:'open',body}:null)[0].result,'没事');
});
