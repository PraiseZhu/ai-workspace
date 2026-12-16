import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '../scripts/lib/film.mjs';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';

test('SC6 adopt generates film.json & shots.json without touching existing files and rejects ALREADY_FILM', () => {
  const tmp = createTempEnv('vs-adopt-');
  try {
    const projectDir = join(tmp.root, 'existing-project');
    mkdirSync(join(projectDir, 'docs'), { recursive: true });
    mkdirSync(join(projectDir, 'refs', 'keyframes'), { recursive: true });

    // Pre-existing files that MUST remain byte-for-byte identical
    const preFiles = [
      join(projectDir, '.gitignore'),
      join(projectDir, 'README.md'),
      join(projectDir, 'docs', 'notes.md'),
      join(projectDir, 'refs', 'keyframes', 'S01.png'),
    ];
    writeFileSync(preFiles[0], '# existing root gitignore\n*.tmp\n', 'utf8');
    writeFileSync(preFiles[1], '# Existing Project\nDo not modify.\n', 'utf8');
    writeFileSync(preFiles[2], 'Original storyboard notes.\n', 'utf8');
    writeSyntheticPng(preFiles[3], 1920, 1080, 'existing-s01');

    const beforeHashes = Object.fromEntries(preFiles.map((f) => [f, sha256File(f)]));
    const assetListPath = join(FIXTURES_DIR, 'asset-list.json');
    const assetList = JSON.parse(readFileSync(assetListPath, 'utf8'));

    // Run adopt
    const rAdopt = runVs(
      ['adopt', '--project', projectDir, '--asset-list', assetListPath, '--title', 'Adopted Film', '--json'],
      tmp.env,
    );
    assert.equal(rAdopt.status, 0, rAdopt.stderr);
    const adoptOut = JSON.parse(rAdopt.stdout);
    assert.equal(adoptOut.ok, true);
    assert.equal(adoptOut.shot_count, assetList.shots.length);

    assert.equal(existsSync(join(projectDir, 'film.json')), true);
    assert.equal(existsSync(join(projectDir, 'shots.json')), true);

    const generatedShots = JSON.parse(readFileSync(join(projectDir, 'shots.json'), 'utf8')).shots;
    assert.equal(generatedShots.length, assetList.shots.length);
    assert.deepEqual(
      generatedShots.map((s) => s.id),
      assetList.shots.map((s) => s.id),
    );

    // Verify EVERY pre-existing file sha256 is completely unchanged
    for (const f of preFiles) {
      assert.equal(sha256File(f), beforeHashes[f], `pre-existing file modified: ${f}`);
    }

    // Verify new subdirectories received their own .gitignore files
    assert.equal(existsSync(join(projectDir, 'shots', '.gitignore')), true);
    assert.equal(existsSync(join(projectDir, 'review', '.gitignore')), true);
    assert.equal(existsSync(join(projectDir, 'tmp', '.gitignore')), true);

    // Adopted film must pass validate
    const rVal = runVs(['validate', '--film', projectDir], tmp.env);
    assert.equal(rVal.status, 0, rVal.stderr);

    // Re-running adopt when film.json already exists MUST return exit 3 ALREADY_FILM
    const rAgain = runVs(
      ['adopt', '--project', projectDir, '--asset-list', assetListPath],
      tmp.env,
    );
    assert.equal(rAgain.status, 3);
    assert.match(rAgain.stderr, /ALREADY_FILM/);
  } finally {
    tmp.cleanup();
  }
});
