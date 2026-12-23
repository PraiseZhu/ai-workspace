import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

for (const script of ['onboarding-pack', 'context-watch', 'weekly-scorecard', 'grade']) {
  test(script + ' 通过目录软链接启动会执行入口', t => {
    const dir = mkdtempSync(join(tmpdir(), 'decide-cli-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const link = join(dir, 'scripts');
    const folder = script === 'grade' ? import.meta.dirname : resolve(import.meta.dirname, '../../../skills/build-accept/scripts');
    symlinkSync(folder, link, 'junction');
    const run = (args, data) => execFileSync(process.execPath, [join(link, script + '.mjs'), ...args], {
      input: JSON.stringify(data), encoding: 'utf8', timeout: 10000,
    });
    const output = join(dir, 'out');
    if (script === 'grade') assert.equal(JSON.parse(run(['--paper'])).questions.length, 30);
    if (script === 'context-watch') assert.match(run([output], { tokens: 300000, running: false }), /换班/);
    if (script === 'weekly-scorecard') assert.match(run([], { roots: [], questions: [], mivo: [] }), /本周/);
    if (script === 'onboarding-pack') {
      const file = join(dir, 'source');
      writeFileSync(file, '脱敏样本');
      run([file, file, file, output]);
      assert.match(readFileSync(output, 'utf8'), /当前任务总表/);
    }
  });
}
