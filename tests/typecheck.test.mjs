import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = join(import.meta.dirname, '..');
const lib = 'skills/approve-exec/scripts/lib';

test('every core module opts into checking, without enabling imported scripts elsewhere', () => {
  const config = JSON.parse(readFileSync(join(root, 'jsconfig.json'), 'utf8'));
  const dirs = ['sync', lib, 'skills/build-accept/scripts/lib'];
  assert.deepEqual(config.include, dirs.map((dir) => dir + '/*.mjs'));
  assert.equal(config.compilerOptions.checkJs, false);
  for (const dir of dirs) {
    for (const file of readdirSync(join(root, dir)).filter((name) => name.endsWith('.mjs'))) {
      assert.match(readFileSync(join(root, dir, file), 'utf8'), /^(?:#!.*\r?\n)?\/\/ @ts-check\r?\n/, file);
    }
  }
});

test('tsc rejects a number passed to isMain and accepts the corrected call', (t) => {
  mkdirSync(join(root, '_tmp'), { recursive: true });
  const dir = mkdtempSync(join(root, '_tmp/typecheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, lib), { recursive: true });
  copyFileSync(join(root, 'jsconfig.json'), join(dir, 'jsconfig.json'));
  copyFileSync(join(root, lib, 'common.mjs'), join(dir, lib, 'common.mjs'));
  const check = (arg) => {
    writeFileSync(join(dir, lib, 'caller.mjs'),
      `// @ts-check\nimport { isMain } from './common.mjs';\nisMain(${arg});\n`);
    const result = spawnSync(process.execPath, [
      join(root, 'node_modules/typescript/bin/tsc'), '-p', 'jsconfig.json', '--noEmit', '--pretty', 'false',
    ], { cwd: dir, encoding: 'utf8' });
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    return result;
  };
  const wrong = check('42');
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stdout, /caller\.mjs\(3,8\): error TS2345: .*number.*string/);
  const fixed = check('import.meta.url');
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
});
