import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../claude/scripts/check-image-edges.py', import.meta.url));

// 只测判断逻辑，不依赖 Pillow；画面用带纹理的灰度行模拟。
function run(expression) {
  const code = `
import json, runpy
m = runpy.run_path(${JSON.stringify(SCRIPT)})
def picture(w=300, h=300):
    return [[80 + (x * 7 + y * 13) % 9 for x in range(w)] for y in range(h)]
def flat(w=300, h=300):
    return [[90] * w for _ in range(h)]
def band(rows, n, lift):
    return [[v + lift for v in row] if y < n else row for y, row in enumerate(rows)]
print(json.dumps(${expression}, ensure_ascii=False))
`;
  const result = spawnSync('python3', ['-B', '-c', code], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('半透明灰边（保留画面纹理）能报出所在边和宽度', () => {
  const hits = run("m['check'](band(picture(), 13, 60))");
  assert.deepEqual(Object.keys(hits), ['上']);
  assert.equal(hits['上'][0], 13);
});

test('下边和左右边同样能报', () => {
  assert.deepEqual(Object.keys(run("m['check'](band(picture(), 7, 60)[::-1])")), ['下']);
  assert.deepEqual(Object.keys(run("m['check']([list(c) for c in zip(*band(picture(), 5, 60))])")), ['左']);
});

test('干净画面和纯色背景的设定图不误报', () => {
  assert.deepEqual(run("m['check'](picture())"), {});
  assert.deepEqual(run("m['check'](flat())"), {});
});

test('读不到图片返回 2，不当成通过', () => {
  const result = spawnSync('python3', ['-B', SCRIPT, '/nonexistent/image.png'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
});
