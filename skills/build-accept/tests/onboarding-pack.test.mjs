import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPack } from '../scripts/onboarding-pack.mjs';

test('五份来源缺一不可，超限和疑似身份信息不落盘，重建不复用旧内容', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['设备红线', '授权原话', '当前任务总表'].map(name => join(dir, name));
  const output = join(dir, 'out');
  const guide = join(dir, 'guide');
  for (const [i, name] of ['设备红线', '授权原话', '当前任务总表'].entries()) {
    assert.throws(() => buildPack(...files, output), new RegExp(name));
    writeFileSync(files[i], '内容' + i);
  }
  for (const [title, missing] of [['先例表', /专属规矩/], ['Opus 5.6 专属规矩', /先例表/]]) {
    writeFileSync(guide, '## ' + title + '\n内容');
    assert.throws(() => buildPack(...files, output, guide), missing);
  }
  for (const [value, error] of [[' ', /任务总表/], ['字'.repeat(4001), /12 KB/], ['设备编号：占位', /脱敏/]]) {
    writeFileSync(files[2], value);
    assert.throws(() => buildPack(...files, output), error);
    assert.equal(existsSync(output), false);
  }
  for (const value of ['@name', 'user@example.org', '::1', 'fe80::1:', 'fd00::1', '2001:db8::2', 'ip:fd00::1', 'host:2001:db8::1', 'addr:fe80::1', 'fd00::1:', 'host:::1', 'device:::1', 'device: foo', '设备: 占位']) {
    writeFileSync(files[2], value);
    assert.throws(() => buildPack(...files, output), /脱敏/);
  }
  writeFileSync(files[2], '单个 @ 与 fc: 说明，地址写法用双冒号 :: 分隔，<device>::<session>');
  assert.throws(() => buildPack(...files, files[0]), /覆盖/);
  const folder = join(dir, 'folder');
  mkdirSync(folder);
  assert.throws(() => buildPack(...files, folder), /rename/);
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('folder.')), []);
  for (const task of ['待审', '已验收', 'lead::main', 'build::ready', 'node::fs', 'std::vector', 'my_lead::bad', 'device::session', 'session::main', '设备::会话']) {
    writeFileSync(files[2], task);
    buildPack(...files, output);
    const body = readFileSync(output, 'utf8');
    assert.ok(Buffer.byteLength(body) <= 12000);
    assert.ok(body.endsWith(task + '\n'));
    for (const s of ['内容0', '内容1', '先例表', '专属规矩', '同一个 Claude 账号', '3 分钟']) assert.ok(body.includes(s));
  }
});
