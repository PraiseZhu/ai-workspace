import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

test('安装报告区分来源核验器和执行模块，缺文件或版本漂移不能报一致', t => {
  const home = mkdtempSync(join(tmpdir(), 'gate-report-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const install = name => {
    const dest = join(home, '.claude', name.replace(/^claude\//, ''));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(new URL('../' + name, import.meta.url), dest);
    return dest;
  };
  const run = (code, execution) => {
    const out = spawnSync(process.execPath, ['scripts/gates/authorization-report.mjs'], {
      cwd: dirname(import.meta.dirname), env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8',
    });
    assert.equal(out.status, code, out.stderr + out.stdout);
    const report = JSON.parse(out.stdout);
    assert.equal(report.verifier, 'same');
    assert.equal(report.execution, execution);
    assert.equal(report.invocation, 'unverified');
    assert.ok(!out.stdout.includes(home));
  };
  install('shell/gh-body-guard.sh');
  install('claude/scripts/hooks/gh-body-guard.js');
  install('skills/approve-exec/scripts/lib/authorization.mjs');
  run(1, 'unknown');
  const path = install('skills/approve-exec/scripts/lib/authorization-execution.mjs');
  run(0, 'same');
  writeFileSync(path, '// old version');
  run(1, 'different');
});
