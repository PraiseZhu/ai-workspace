import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';

test('SC5 contract outputs required fields, mode C expected_events, deterministic sha256, and reacts to 1-char iron_rule edit', () => {
  const tmp = createTempEnv('vs-contract-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

    // Run twice on S06 (mode A)
    const r1 = runVs(['contract', '--film', filmDir, '--shot', 'S06', '--json'], tmp.env);
    assert.equal(r1.status, 0, r1.stderr);
    const c1 = JSON.parse(r1.stdout);

    const r2 = runVs(['contract', '--film', filmDir, '--shot', 'S06', '--json'], tmp.env);
    assert.equal(r2.status, 0, r2.stderr);
    const c2 = JSON.parse(r2.stdout);

    assert.equal(c1.shot, 'S06');
    assert.equal(typeof c1.contract_sha256, 'string');
    assert.equal(c1.contract_sha256, 'bf178b559438a186a808c4a1532b8b19dff01f7f48ea64dfd136f9c49c1fed71');
    assert.equal(c1.contract_sha256, c2.contract_sha256);

    assert.equal(typeof c1.action_by_sec, 'number');
    assert.equal(c1.action_by_sec, 2.5);
    assert.ok(Array.isArray(c1.props));
    assert.equal(c1.props.length, 2);

    assert.ok(Array.isArray(c1.items) && c1.items.length > 0);
    for (const item of c1.items) {
      assert.equal(typeof item.id, 'string');
      assert.ok(item.id.length > 0);
      assert.ok(item.kind === 'must' || item.kind === 'never', `unexpected kind: ${item.kind}`);
      assert.ok(item.detector === 'program' || item.detector === 'vision', `unexpected detector: ${item.detector}`);
      assert.equal(typeof item.question, 'string');
      assert.ok(item.question.length > 0, `empty question on ${item.id}`);
    }

    // Mode C shot (S07) MUST include expected_events
    const rc = runVs(['contract', '--film', filmDir, '--shot', 'S07', '--json'], tmp.env);
    assert.equal(rc.status, 0, rc.stderr);
    const cModeC = JSON.parse(rc.stdout);
    assert.equal(cModeC.mode, 'C');
    assert.ok(Array.isArray(cModeC.expected_events));
    assert.equal(cModeC.expected_events.length, 2);
    assert.equal(typeof cModeC.action_by_sec, 'number');
    assert.ok(Array.isArray(cModeC.props));

    // Modify 1 character in film.json iron_rules -> contract_sha256 MUST change
    const filmJsonPath = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(filmJsonPath, 'utf8'));
    film.style.iron_rules[0] = `${film.style.iron_rules[0]}!`;
    writeFileSync(filmJsonPath, JSON.stringify(film, null, 2));

    const r3 = runVs(['contract', '--film', filmDir, '--shot', 'S06', '--json'], tmp.env);
    assert.equal(r3.status, 0, r3.stderr);
    const c3 = JSON.parse(r3.stdout);
    assert.notEqual(c3.contract_sha256, c1.contract_sha256);
  } finally {
    tmp.cleanup();
  }
});
