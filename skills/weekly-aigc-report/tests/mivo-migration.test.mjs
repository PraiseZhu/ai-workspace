import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const run = (script, args) => JSON.parse(execFileSync(process.execPath, [join(root, 'scripts', script), ...args], { encoding: 'utf8' }));

test('两个 Mivo 仓共用周报一栏，PR 原仓仍可追溯', (context) => {
  const scratch = join(root, '_tmp');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'report-mivo-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'prs.json');
  const report = join(dir, 'report.json');
  const old = { number: 7, repo: 'xindong/mivo-canvas-plugin', state: 'MERGED', title: '老仓画布修复' };
  const newer = { number: 7, repo: 'xindong/cindy-mivo-plugin', state: 'MERGED', title: '新仓画布修复' };
  const other = { number: 8, repo: 'makecindy/cindy', state: 'OPEN', title: 'Cindy 修改' };
  const collect = (rows) => {
    writeFileSync(fixture, JSON.stringify(rows));
    return run('collect-prs.mjs', ['--from-fixture', fixture, '--out', report, '--now', '2026-12-02T08:00:00.000Z']);
  };
  assert.deepEqual(collect([old]).summary, { total: 1, byRepo: { 'mivo-canvas-plugin': 1 }, byState: { merged: 1 } });
  const collected = collect([old, newer, other]);
  assert.deepEqual(collected.summary, { total: 3, byRepo: { 'mivo-canvas-plugin': 2, cindy: 1 }, byState: { merged: 2, open: 1 } });
  assert.deepEqual(collected.prs.map(({ repo, number }) => [repo, number]), [[old.repo, 7], [newer.repo, 7], [other.repo, 8]]);
  run('render-report.mjs', ['--from', report, '--out-dir', dir]);
  const md = readFileSync(join(dir, 'prs.md'), 'utf8');
  assert.ok(md.includes('覆盖 3 个仓库。2 已合并'));
  assert.ok(md.includes('| mivo-canvas-plugin | 2 | 2 已合并。老仓画布修复；新仓画布修复 |'));
  assert.ok(md.includes('| cindy | 1 |'));
  assert.equal(md.includes('| cindy-mivo-plugin |'), false);
});
