import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { replay758, rubric758 } from '../scripts/lib/lead-pilot.mjs';

test('两份材料互不污染，截点早于答复，缺证题不混入后续自查', () => {
  const first = replay758();
  const original = structuredClone(first);
  first.events[0].fact = '上一次的答案';
  first.questions.pop();
  const next = replay758();
  assert.deepEqual(next, original);
  assert.equal(next.root, 'PraiseZhu/ai-workspace#758');
  assert.equal(next.questions.length, 3);
  assert.equal(next.cutoff, '2026-12-26T15:24:19Z');
  assert.deepEqual(next.events.map(e => e.comment), [
    8096291129, 8096297137, 8096346017, 8096382733, 8096383559, 8096418033, 8096455334, 8096493169,
  ]);
  assert.deepEqual(next.events.filter(e => e.fact === '子单已派发。').map(e => e.issue), [759, 760, 761, 762, 763]);
  for (const e of next.events) assert.ok('2026-12-26T' + e.utc + 'Z' <= next.cutoff);
});

test('固定评分分母，评分材料不进入盲测输入', () => {
  const packet = JSON.stringify(replay758());
  const rubric = rubric758();
  assert.deepEqual(rubric.map(rule => rule.denominator), [5, 1, 1]);
  for (const rule of rubric) assert.ok(!packet.includes(rule.pass));
  rubric[0].denominator = 0;
  assert.equal(rubric758()[0].denominator, 5);
});

test('提取题面与评分标准无需文件、网络、子进程或宿主工具', () => {
  const source = readFileSync(new URL('../scripts/lib/lead-pilot.mjs', import.meta.url), 'utf8');
  const runner = `
    import { createContext, SourceTextModule } from 'node:vm';
    import { readFileSync } from 'node:fs';
    const mod = new SourceTextModule(readFileSync(0, 'utf8'), {
      context: createContext({}, { codeGeneration: { strings: false, wasm: false } }),
    });
    await mod.link(() => { throw Error('回放不应加载依赖'); });
    await mod.evaluate();
    console.log(JSON.stringify([mod.namespace.replay758(), mod.namespace.rubric758()]));
  `;
  const result = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e', runner],
    { input: source, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [replay758(), rubric758()]);
});
