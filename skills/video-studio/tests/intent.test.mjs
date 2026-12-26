import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { VS_BIN } from './fixtures/helpers.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  mkdirSync('_tmp', { recursive: true });
  const dir = mkdtempSync(resolve('_tmp', 'intent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'intent/ledger.jsonl');
  const file = join(dir, 'board.txt');
  writeFileSync(file, '留白');
  function run(code, ...args) {
    const r = spawnSync(process.execPath, [VS_BIN, 'intent', ...args, '--film', dir], { encoding: 'utf8' });
    assert.equal(r.status, code, r.stdout + r.stderr);
    return args.includes('--json') ? JSON.parse(r.stdout) : r.stdout.trim();
  }
  const add = id => run(0, 'add', '--id', id, '--quote', '片尾留白', '--message', 'm1');
  const answer = (id, status, ...rest) => run(0, 'answer', '--id', id, '--status', status, ...rest);
  return { ledger, file, run, add, answer };
}

test('SC1 开拍只列待办，补答后通过，JSON 保留逐条原话和证据', t => {
  const { add, answer, run } = fixture(t);
  for (const id of ['a', 'b', 'c']) add(id);
  answer('a', '已做', '--evidence', 'board.txt');
  answer('b', '用户改了', '--quote', '改成黑场', '--message', 'm2');
  assert.equal(run(2, 'check', '--gate', 'g0'), 'c 未答复');
  answer('c', '用户不要了', '--quote', '不用留白', '--message', 'm3');
  const result = run(0, 'check', '--gate', 'g0', '--json');
  assert.deepEqual(result.issues, []);
  assert.equal(result.items.length, 3);
  assert.equal(result.items[0].answer.sha256, digest('留白'));
  assert.equal(result.items[1].answer.quote, '改成黑场');
  assert.equal(result.items[2].answer.message, 'm3');
});

test('SC2 两次检查重读证据，拒绝缺失和变更', t => {
  const { file, add, answer, run } = fixture(t);
  add('a');
  answer('a', '已做', '--evidence', 'board.txt');
  writeFileSync(file, '已改');
  assert.match(run(2, 'check', '--gate', 'g3'), /a .*SHA-256/);
  rmSync(file);
  assert.match(run(2, 'check', '--gate', 'g0'), /a .*证据文件缺失/);
});

test('SC2 拒绝无依据的偏离，即使旧数据摘要有效也逐项报告', t => {
  const { ledger, add, answer, run } = fixture(t);
  add('b');
  run(2, 'answer', '--id', 'b', '--status', '用户改了', '--message', 'm2');
  answer('b', '用户改了', '--quote', '改成黑场', '--message', 'm2');
  const [first, last] = readFileSync(ledger, 'utf8').trimEnd().split('\n');
  for (const key of ['quote', 'message']) {
    const { hash, ...row } = JSON.parse(last);
    delete row[key];
    row.hash = digest(JSON.stringify(row));
    writeFileSync(ledger, first + '\n' + JSON.stringify(row) + '\n');
    assert.equal(run(2, 'check', '--gate', 'g3'), key === 'quote' ? 'b 缺用户原话' : 'b 缺消息号');
  }
});

test('SC3 改答只追加，最新答复生效，旧行重算自身摘要仍断链', t => {
  const { ledger, add, answer, run } = fixture(t);
  add('a');
  answer('a', '已做', '--evidence', 'board.txt');
  const original = readFileSync(ledger, 'utf8');
  answer('a', '用户不要了', '--quote', '去掉片尾', '--message', 'm2');
  const updated = readFileSync(ledger, 'utf8');
  assert.ok(updated.startsWith(original));
  const lines = updated.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[2]).prev, digest(lines[1]));
  assert.equal(run(0, 'list', '--json').items[0].answer.status, '用户不要了');
  const { hash, ...first } = JSON.parse(lines[0]);
  first.quote = '另一条要求';
  lines[0] = JSON.stringify({ ...first, hash: digest(JSON.stringify(first)) });
  writeFileSync(ledger, lines.join('\n') + '\n');
  assert.match(run(2, 'check', '--gate', 'g0'), /哈希链/);
  run(2, 'add', '--id', 'd', '--quote', '留白', '--message', 'm4');
  assert.equal(readFileSync(ledger, 'utf8'), lines.join('\n') + '\n');
});
