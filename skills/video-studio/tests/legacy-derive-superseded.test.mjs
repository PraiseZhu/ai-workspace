import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { readOrders } from '../scripts/lib/audit.mjs';
import { readShots, sha256File } from '../scripts/lib/film.mjs';
import { appendRenderRecord, sceneSourceSha256 } from '../scripts/lib/render-record.mjs';
import { createTempEnv } from './fixtures/helpers.mjs';
import { buildLegacyV8Fixture, makeDecodableVideo } from './fixtures/legacy-v8/build.mjs';
import { runStep } from './fixtures/legacy-v8/harness.mjs';

// 无媒体工具时，legacy-v8 生成带标签的合成视频。只模拟媒体读写，
// 仍由真实 CLI 校验分镜、账本及来路，并在编码边界检查选中的裁片。
function installSyntheticMediaTools(v8, trimPath, oldPath) {
  if (existsSync(join(v8.safeBinDir, 'ffmpeg'))) return;
  const png = new URL('../scripts/lib/qc-vision.mjs', import.meta.url);
  const prelude = `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
`;
  const install = (name, script) => writeFileSync(join(v8.safeBinDir, name), prelude + script,
    { mode: 0o755, flag: 'wx' });
  install('ffprobe', `
const bytes = fs.readFileSync(args.at(-1));
assert.ok(bytes.includes('synthetic-video:'));
assert.ok(args.includes('-show_entries'));
console.log(JSON.stringify({ streams: [{ codec_type: 'video', width: 160, height: 90 },
  { codec_type: 'audio' }] }));
`);
  install('ffmpeg', `
if (args.includes('image2pipe')) {
  assert.ok(args.includes('pipe:0'));
  const bytes = fs.readFileSync(0);
  import(${JSON.stringify(png.href)}).then(({ decodePng }) => {
    const { width, height, data } = decodePng(bytes);
    assert.ok(width > 0 && height > 0 && data.length === width * height * 3);
  });
} else {
  assert.ok(args.includes('-filter_complex'));
  const inputs = args.filter((_, i) => args[i - 1] === '-i');
  assert.ok(inputs.includes(${JSON.stringify(trimPath)}));
  assert.ok(!inputs.includes(${JSON.stringify(oldPath)}));
  fs.copyFileSync(${JSON.stringify(trimPath)}, args.at(-1), fs.constants.COPYFILE_EXCL);
}
`);
}

function setup(t) {
  const tmp = createTempEnv('vs-superseded-');
  t.after(tmp.cleanup);
  const v8 = buildLegacyV8Fixture(tmp.root);
  const { filmDir: dir, boardDir } = v8;
  const groups = JSON.parse(readFileSync(join(boardDir, 'approved.json'), 'utf8')).segments.data;
  const clip = join(boardDir, 'board', 'preview.mp4');
  const clipSha = sha256File(clip);
  const rows = readOrders(dir);
  const target = groups[0].ids.find(id => readShots(dir).find(s => s.id === id).mode !== 'C');
  const now = Date.now();
  const day = 86400000;
  for (const row of rows) {
    if (row.type === 'order') row.created_at = new Date(now - day).toISOString();
  }
  writeFileSync(join(dir, 'orders.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const entries = [];
  const items = [];
  const shots = readShots(dir);
  for (const [index, group] of groups.entries()) {
    for (const shot of group.ids) {
      const spec = shots.find((s) => s.id === shot);
      const local = spec.mode === 'C';
      const receipt = rows.findLast((row) => row.shot === shot && row.type === 'collect' && row.step === 'video');
      const render = rows.findLast((row) => row.shot === shot && row.step === 'render');
      const file = (local ? render : receipt).files[0];
      const draft = local
        ? null
        : {
            message_id: receipt.platform_order_id ?? receipt.order_id,
            source_draft: file.path,
            expires_utc: new Date(now + 5 * day).toISOString(),
          };
      items.push({ shot, mivo_drafts: local ? [] : [draft] });
      entries.push({
        shot,
        prod_segment: String(index + 1),
        card_segment: 'old',
        card: clipSha.slice(0, 12),
        cut_file: file.path,
        cut_sha256: file.sha256,
        ...(local
          ? { kind: 'local' }
          : {
              order_id: receipt.order_id,
              platform_draft_id: draft.message_id,
              source_draft: file.path,
              expires_utc: draft.expires_utc,
            }),
      });
      if (shot === target) {
        const entry = entries.at(-1);
        entry.cut_file = 'review/old-comp.mp4';
        writeFileSync(join(dir, entry.cut_file), makeDecodableVideo({ tag: 'old-comp' }));
        entry.cut_sha256 = sha256File(join(dir, entry.cut_file));
        mkdirSync(join(dir, 'edit'), { recursive: true });
        writeFileSync(join(dir, 'edit', shot + '-derive.json'), JSON.stringify({
          type: 'derive', shot, source: file,
          output: { path: entry.cut_file, sha256: entry.cut_sha256 },
          process: { command: 'ffmpeg -i original.mp4 old-comp.mp4' },
        }));
      }
      if (local) {
        const scene = join(dir, 'shots', shot, 'scene');
        appendRenderRecord(dir, {
          shot,
          version: spec.version,
          files: [render.files[0].path],
          frameCount: render.frame_count,
          sceneSha256: sceneSourceSha256(scene).sha256,
          chromeVersion: '1',
          threeVersion: '1',
        });
      }
    }
  }
  const mapPath = join(dir, 'map.json');
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(mapPath, JSON.stringify({ entries }));
  writeFileSync(
    manifestPath,
    JSON.stringify({ cards: [{ segment: 'old', sha256: clipSha, video: relative(dir, clip), shots: items.map((i) => i.shot), items }] }),
  );
  const reg = runStep(v8, 'vs.mjs', ['order', 'legacy-map', '--film', dir, '--map', mapPath, '--manifest', manifestPath, '--json']);
  assert.equal(reg.status, 0, reg.stderr || reg.stdout);

  const ledger = join(dir, 'orders.jsonl');
  const base = readOrders(dir);
  const entry = base.at(-1).entries.find(e => e.shot === target);
  const order = { type: 'order', step: 'video', phase: 'draft', shot: target, segment: '1', order_id: 'replacement' };
  function receipt(source, frames) {
    const path = 'shots/' + target + '/' + source + '.mp4';
    writeFileSync(join(dir, path), makeDecodableVideo({ frames, tag: source }));
    return { type: source, source, order_id: order.order_id, shot: target, step: 'video',
      files: [{ path, sha256: sha256File(join(dir, path)) }] };
  }
  const collect = receipt('collect', 48);
  const trim = receipt('trim', 24);
  installSyntheticMediaTools(v8, join(dir, trim.files[0].path), join(dir, entry.cut_file));
  const save = (records) => writeFileSync(ledger, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const preview = () => runStep(v8, 'vs.mjs', ['assemble', '--film', dir, '--board', boardDir, '--segment', '1', '--min-free-bytes', '1', '--json']);
  return { base, entry, order, collect, trim, save, preview, dir, v8 };
}

test('SC1 旧合成可追溯，分段预览采用替代草稿', t => {
  const { base, entry, order, collect, trim, save, preview, dir, v8 } = setup(t);
  save([...base, order, collect, trim]);
  const result = preview();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const card = readOrders(dir).at(-1);
  assert.ok(card.drafts.includes(order.order_id));
  assert.ok(!card.drafts.includes(entry.order_id));
  assert.equal(card.derives, undefined);
  const audit = runStep(v8, 'vs.mjs', ['audit', '--film', dir, '--sha', entry.cut_file, '--json']);
  assert.equal(audit.status, 0, audit.stderr || audit.stdout);
  assert.equal(JSON.parse(audit.stdout).steps.at(-1), 'derive');
});

test('SC2 旧映射、原单、替代草稿或新派生不完整均拒绝', t => {
  const { base, entry, order, collect, trim, save, preview, dir } = setup(t);
  const all = [...base, order, collect, trim];
  function reject(records) {
    save(records);
    const result = preview();
    assert.equal(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr + result.stdout, /派生记录|源稿/);
  }
  for (const field of ['source_sha256', 'cut_sha256']) {
    const original = entry[field];
    entry[field] = '0'.repeat(64);
    reject(all);
    entry[field] = original;
  }
  reject(all.filter(r => r.type !== 'order' || r.order_id !== entry.order_id));
  reject([...base, order]);
  writeFileSync(join(dir, 'edit', entry.shot + '-new-derive.json'), '{');
  reject(all);
});
