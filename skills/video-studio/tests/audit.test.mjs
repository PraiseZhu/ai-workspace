import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '../scripts/lib/film.mjs';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';

test('SC7 audit lists untraced files, traces full gen -> polish_sunburst -> upscale_4k chain, and recognizes only collect/import/render', () => {
  const tmp = createTempEnv('vs-audit-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const runVs = signing.runVs;
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10, videos: 0, videoSec: 0 });

    const imgGen = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', '01_gen.png'), 1920, 1080, 'gen');
    const imgPolish = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', '02_polish.png'), 1920, 1080, 'polish');
    const img4k = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', '03_4k.png'), 3840, 2160, '4k');
    const imgUntraced = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', 'untraced.png'), 1920, 1080, 'untraced');
    const imgRender = writeSyntheticPng(join(filmDir, 'shots', 'S07', 'v1', 'frame_000.png'), 1920, 1080, 'render');
    const imgBadSource = writeSyntheticPng(join(filmDir, 'shots', 'S07', 'v1', 'bad_source.png'), 1920, 1080, 'bad');

    // Build collect chain: gen -> polish_sunburst -> upscale_4k
    assert.equal(
      runVs(['order', 'add', '--film', filmDir, '--order', 'a1', '--shot', 'S06', '--step', 'gen', '--maker-model', 'm'], signing.envVerify).status,
      0,
    );
    assert.equal(runVs(['order', 'collect', '--film', filmDir, '--order', 'a1', '--files', imgGen], signing.envVerify).status, 0);

    assert.equal(
      runVs(['order', 'add', '--film', filmDir, '--order', 'a2', '--shot', 'S06', '--step', 'polish_sunburst', '--maker-model', 'm', '--input', imgGen], signing.envVerify).status,
      0,
    );
    assert.equal(runVs(['order', 'collect', '--film', filmDir, '--order', 'a2', '--files', imgPolish], signing.envVerify).status, 0);

    assert.equal(
      runVs(['order', 'add', '--film', filmDir, '--order', 'a3', '--shot', 'S06', '--step', 'upscale_4k', '--maker-model', 'm', '--input', imgPolish], signing.envVerify).status,
      0,
    );
    assert.equal(runVs(['order', 'collect', '--film', filmDir, '--order', 'a3', '--files', img4k], signing.envVerify).status, 0);

    // Valid render record (source: "render") -> MUST be recognized
    appendFileSync(
      join(filmDir, 'orders.jsonl'),
      `${JSON.stringify({
        type: 'render',
        source: 'render',
        shot: 'S07',
        version: 1,
        step: 'render',
        credits: 0,
        files: [{ path: 'shots/S07/v1/frame_000.png', sha256: sha256File(imgRender) }],
      })}\n`,
    );

    // Invalid source record (source: "unknown_channel") -> MUST NOT be recognized
    appendFileSync(
      join(filmDir, 'orders.jsonl'),
      `${JSON.stringify({
        type: 'custom',
        source: 'unknown_channel',
        shot: 'S07',
        version: 1,
        step: 'gen',
        files: [{ path: 'shots/S07/v1/bad_source.png', sha256: sha256File(imgBadSource) }],
      })}\n`,
    );

    // 1. audit --sha <file> prints full chain "gen → polish_sunburst → upscale_4k"
    const traceByFile = runVs(['audit', '--film', filmDir, '--sha', img4k], tmp.env);
    assert.equal(traceByFile.status, 0, traceByFile.stderr);
    assert.equal(traceByFile.stdout.trim(), 'gen → polish_sunburst → upscale_4k');

    // Also works when passing raw sha256
    const traceBySha = runVs(['audit', '--film', filmDir, '--sha', sha256File(img4k), '--json'], tmp.env);
    assert.equal(traceBySha.status, 0);
    assert.deepEqual(JSON.parse(traceBySha.stdout).steps, ['gen', 'polish_sunburst', 'upscale_4k']);

    // 2. audit --film lists untraced.png AND bad_source.png (not imgRender)
    const scan = runVs(['audit', '--film', filmDir, '--json'], tmp.env);
    assert.equal(scan.status, 2);
    const scanData = JSON.parse(scan.stdout);
    const untracedPaths = scanData.untraced.map((u) => u.path).sort();
    assert.deepEqual(untracedPaths, ['shots/S06/v1/untraced.png', 'shots/S07/v1/bad_source.png']);
    assert.equal(scanData.traced_count, 4);

    // 3. audit --sha on unrecognized source returns exit 3 NO_LINEAGE
    const badTrace = runVs(['audit', '--film', filmDir, '--sha', sha256File(imgBadSource)], tmp.env);
    assert.equal(badTrace.status, 3);
    assert.match(badTrace.stderr, /NO_LINEAGE/);
  } finally {
    tmp.cleanup();
  }
});
