import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';

test('#707 管道中的大 JSON 完整，成功与失败退出码不变', (t) => {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  const film = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), film, { recursive: true });
  const by = '甲'.repeat(26000);
  const ok = runVs(['pause', '--film', film, '--by', by, '--quote', '暂停', '--json'], tmp.env);
  assert.equal(ok.status, 0);
  assert.ok(Buffer.byteLength(ok.stdout) > 65536);
  assert.equal(JSON.parse(ok.stdout).by, by);
  const bad = runVs([by, '--json'], tmp.env);
  assert.equal(bad.status, 1);
  assert.ok(JSON.parse(bad.stdout).message.includes(by));
});
