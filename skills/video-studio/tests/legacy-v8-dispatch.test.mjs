import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep } from './fixtures/legacy-v8/harness.mjs';
import { classify } from '../../approve-exec/scripts/batch.mjs';
import { sectionText, splitSections, toScope } from '../../approve-exec/scripts/lib/issue.mjs';

test('迁入开单后 20 段全部可派，每段只命中自己的镜号目录', t => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-dispatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = buildLegacyV8Fixture(dir);
  // 无 ffmpeg 的 CI 也执行完整开单。只适配本夹具的 PNG 管道解码，其他调用一律失败。
  const decoder = join(fx.safeBinDir, 'ffmpeg');
  if (!existsSync(decoder)) {
    const moduleUrl = new URL('../scripts/lib/qc-vision.mjs', import.meta.url);
    writeFileSync(decoder, `#!/usr/bin/env node
const assert = require('node:assert/strict');
assert.ok(process.argv.includes('image2pipe') && process.argv.includes('pipe:0'));
const bytes = require('node:fs').readFileSync(0);
import(${JSON.stringify(moduleUrl.href)}).then(({decodePng}) => {
  const {width, height, data} = decodePng(bytes);
  assert.ok(width > 0 && height > 0 && data.length === width * height * 3);
});
`, {mode: 0o755, flag: 'wx'});
  }
  const run = (command, args) => {
    const result = runStep(fx, command, args);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.json;
  };
  run('vs.mjs', ['adopt', 'rebase', '--project', fx.filmDir, '--character-map', fx.characterMapPath,
    '--board', fx.boardDir, '--reason', '合成分段派工', '--json']);
  const opened = run('roll.mjs', ['open', fx.rollInputPath]);
  const root = opened.message.split(' ').at(-1);
  // 假 gh 未提供创建时间时，补足新单时间，否则范围重叠只会提示。
  const mirror = JSON.parse(readFileSync(fx.fakeGh.batchFixturePath));
  for (const value of Object.values(mirror)) {
    for (const issue of Array.isArray(value) ? value : [value]) {
      if (issue.number && issue.body) issue.created_at ??= '2026-12-29T00:00:00Z';
    }
  }
  writeFileSync(fx.fakeGh.batchFixturePath, JSON.stringify(mirror));
  const status = run('batch.mjs', ['status', '--issue', root]);
  assert.deepEqual(status.items.filter(item => item.state === 'invalid').map(item => item.ref), []);
  assert.equal(status.dispatchable.length, 20);
  const { issues } = fx.fakeGh.readState();
  const [parent, ...children] = issues;
  assert.match(parent.body, /剧情 329\.235011 秒、尾卡 2 秒、含尾合计 331\.235011 秒/);
  const segments = JSON.parse(readFileSync(join(fx.boardDir, 'approved.json'))).segments.data;
  const paths = segments.map(s => s.ids.map(id => 'films/' + fx.codename + '/shots/' + id));
  const repoFiles = paths.flat().map(path => path + '/render.mjs');
  assert.equal(children.length, 20);
  for (const [i, child] of children.entries()) {
    const itemRef = fx.repo + '#' + child.number;
    assert.ok(status.dispatchable.includes(itemRef));
    const scope = sectionText(splitSections(child.body), '范围');
    assert.deepEqual(toScope(scope, itemRef), paths[i].map(path => path + '/**'));
    assert.doesNotMatch(scope, /orders\.jsonl|assets\.json/);
    const result = classify({ repo: fx.repo, repoFiles, itemRef, gh: () => child });
    assert.deepEqual(result.logic_files, paths[i].map(path => path + '/render.mjs').sort());
  }
  assert.equal(fx.fakeGh.realNetworkCalls(), 0);
});
