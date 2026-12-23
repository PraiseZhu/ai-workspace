import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watch } from '../scripts/context-watch.mjs';

test('运行时不插话，跨轮询只提醒一次，回落后可再发，状态不明报错', t => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'flag');
  const poll = (tokens, running = false) => watch({ tokens, running }, file);
  assert.equal(poll(299999), '');
  assert.equal(poll(300000, true), '');
  assert.equal(poll(310000, true), '');
  assert.match(poll(310000), /先更新任务总表再压缩/);
  for (const bad of [null, undefined, '300000', -1, NaN]) assert.throws(() => poll(bad), /用量/);
  assert.throws(() => poll(300000, null), /运行状态/);
  assert.equal(poll(320000, true), '');
  assert.equal(poll(330000), '');
  assert.equal(poll(0), '');
  assert.match(poll(300000), /换班/);
  writeFileSync(file, '?');
  assert.throws(() => poll(300000), /损坏/);
});
