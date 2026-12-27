import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createTempEnv, runVs, SKILL_ROOT } from './fixtures/helpers.mjs';

test('清单按路径、大小和内容分别识别丢失、同长度改动和新增', t => {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  cpSync(join(SKILL_ROOT, 'templates/repo'), root, { recursive: true });
  const run = op => runVs(['assets', op, '--project', root]);
  const put = (name, data) => writeFileSync(join(root, name), data);
  put('films/a.MP4', 'a');
  put('lab/a.json', 'b');
  assert.equal(run('record').status, 0);
  const [row] = JSON.parse(readFileSync(join(root, 'assets.json')));
  assert.deepEqual(row, { name: 'a.MP4', path: 'films/a.MP4', size: 1,
    sha256: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb' });
  assert.equal(run('check').status, 0);
  for (const [key, path, change] of [
    ['changed', 'films/a.MP4', () => put('films/a.MP4', 'c')],
    ['missing', 'lab/a.json', () => unlinkSync(join(root, 'lab/a.json'))],
    ['extra', 'films/x.png', () => put('films/x.png', 'x')],
  ]) {
    change();
    const result = run('check');
    assert.equal(result.status, 2);
    assert.deepEqual(JSON.parse(result.stdout)[key], [path]);
    assert.equal(run('record').status, 0);
  }
});

test('普通添加忽略媒体，强制暂存后提交被钩子拒绝', t => {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  cpSync(join(SKILL_ROOT, 'templates/repo'), root, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  git('config', 'core.hooksPath', '.githooks');
  for (const file of ['films/v.Mp4', 'films/x.png']) {
    writeFileSync(join(root, file), 'x');
    git('check-ignore', file);
    git('add', '-f', file);
    const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
      'commit', '-m', 'fixture'], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /登记到清单/);
    git('rm', '--cached', file);
  }
});

import { mkdirSync } from 'node:fs';
import { assets } from '../scripts/lib/assets.mjs';

test('跳过临时媒体并登记大小写混合的参考照片目录', async t => {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  cpSync(join(SKILL_ROOT, 'templates/repo'), root, { recursive: true });
  for (const path of ['.previews','tmp','qc/sample/v1/pack','Refs/Photos']) {
    const dir = join(root,'films/demo',path);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,path === 'Refs/Photos' ? 'raw.data' : 'test.mp4'),'x');
  }
  assert.equal((await assets(root,'record')).count,1);
  assert.equal(JSON.parse(readFileSync(join(root,'assets.json')))[0].path,'films/demo/Refs/Photos/raw.data');
});

test('空目录不覆盖已有素材索引', async t => {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  for (const dir of ['films', 'lab']) mkdirSync(join(root, dir));
  const file = join(root, 'lab/unique.json');
  writeFileSync(file, 'unique');
  await assets(root, 'record');
  const index = join(root, 'assets.json');
  const before = readFileSync(index);
  unlinkSync(file);
  await assert.rejects(assets(root, 'record'), /空目录/);
  assert.deepEqual(readFileSync(index), before);
});
