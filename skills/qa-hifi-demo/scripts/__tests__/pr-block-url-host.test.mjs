// pr-block --url 只放行 XD Sites 部署域（迁移前后两个域都认，含子域）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
process.env.QA_HIFI_DEMO_HUB_HOST ??= 'pr-demos.demo.example.invalid';
process.env.QA_HIFI_DEPLOY_DOMAINS ??= 'legacy-demo.example.invalid,demo.example.invalid';


const PR_BLOCK = fileURLToPath(new URL('../pr-block.mjs', import.meta.url));
const run = (url) => spawnSync(process.execPath, [PR_BLOCK, '--demo', '/nonexistent-qa-demo', '--url', url], {
  encoding: 'utf8',
  env: { ...process.env, QA_HIFI_URL_ALLOW: '' },
});

test('拒绝非部署域', () => {
  const r = run('https://demo.example.com');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--url 只允许 legacy-demo\.example\.invalid \/ demo\.example\.invalid/);
});

test('放行迁移前后两个部署域的子域', () => {
  for (const url of ['https://pr-demos.demo.example.invalid/cindy-x/index.html', 'https://demo.legacy-demo.example.invalid']) {
    const r = run(url);
    assert.doesNotMatch(r.stderr, /--url 只允许/, url);
  }
});
