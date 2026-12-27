import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { checkView, fitKnowledge, mergeEvidence } from '../scripts/lib/knowledge-core.mjs';
import { recordKnowledge } from '../../build-accept/scripts/accept.mjs';

test('#821 分区后重放保留首份，冲突留双方，不按关键词归并', () => {
  const policy = { key: e => JSON.stringify([e.domain, e.id, e.cause]),
    equal: (a, b) => isDeepStrictEqual(a.facts, b.facts) };
  const first = { domain: 'visual', id: 3, cause: 'timing', facts: ['water'], receipt: 1 };
  const copies = [2,3,4,5,6].map(receipt => ({ ...first, receipt }));
  const other = { ...first, domain: 'engineering' };
  const cause = { ...first, cause: 'mapping' };
  const next = { ...first, facts: ['fire'] };
  assert.deepEqual(mergeEvidence([first], [...copies, next, other, cause], policy),
    { events: [first, other, cause], duplicates: copies, conflicts: [{ first, next }] });
  let writes = 0;
  assert.deepEqual(recordKnowledge([first], { ok: true }, {}, [], () => writes++), { status: '待核' });
  assert.equal(writes, 0);
});

test('#821 只复用同版同受众授权视图', () => {
  const view = { audience: 'shot', version: 'v1' };
  assert.equal(checkView(view, { ...view }), true);
  for (const stale of [null, {}, { ...view, version: 'v2' }, { ...view, audience: 'review' }])
    assert.equal(checkView(view, stale), false);
  assert.equal(checkView({}, {}), false);
});

test('#821 整项计入标题、提示和分隔，装不下首项时不跳项', () => {
  const items = ['镜头🎬', 'x'];
  const render = (prefix, omitted) => '未列' + omitted + ':' + prefix.join('/');
  const expected = '未列0:镜头🎬/x';
  const bytes = Buffer.byteLength(expected);
  assert.deepEqual(fitKnowledge(items, bytes, render), { items, text: expected, bytes, omitted: 0 });
  assert.equal(fitKnowledge(items, bytes - 1, render).text, '未列1:镜头🎬');
  assert.deepEqual(fitKnowledge(items, 10, render), { items: [], text: '未列2:', bytes: 8, omitted: 2 });
  assert.equal(fitKnowledge(items, 7, render), null);
});

test('#821 只读模块与断网脚本时仍能独立加载，不授予文件写入权限', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const url = new URL('../scripts/lib/knowledge-core.mjs', import.meta.url);
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + fileURLToPath(url),
    '--allow-fs-read=' + fileURLToPath(new URL('../../../scripts/test/no-network.mjs', import.meta.url)),
    '--allow-fs-read=' + fileURLToPath(new URL('../../../.github/ci/no-network.mjs', import.meta.url)),
    '--input-type=module', '-e', 'import * as core from ' + JSON.stringify(url.href) +
    '; console.log(Object.keys(core).join(","))'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'checkView,fitKnowledge,mergeEvidence');
});

test('#821 未列提示消失时，前缀超限仍可能完整装下', () => {
  const render = (prefix, omitted) => prefix.join('/') + (omitted ? '（另有未列项）' : '');
  const items = ['甲', '乙'];
  assert.deepEqual(fitKnowledge(items, 7, render), { items, text: '甲/乙', bytes: 7, omitted: 0 });
  assert.equal(fitKnowledge(items, 6, render), null);
});

test('#821 同一合成工程终验中，只接纳有原件的工程事实', async t => {
  const { BUILD_LOGIN } = await import('../../build-accept/scripts/accept.mjs');
  const old = process.env.APPROVE_EXEC_SPECIALTY;
  t.after(() => {
    if (old === undefined) delete process.env.APPROVE_EXEC_SPECIALTY;
    else process.env.APPROVE_EXEC_SPECIALTY = old;
  });
  process.env.APPROVE_EXEC_SPECIALTY = 'workspace';
  const head = 'f'.repeat(40), repo = 'PraiseZhu/ai-workspace', item = repo + '#11';
  const path = 'skills/approve-exec/scripts/batch.mjs', actor = 'executor', reference = 'run-31';
  const receipt = { id: 123, login: BUILD_LOGIN, state: 'closed', result: '通过' };
  const proof = { sc_id: 'SC1', result: '通过', claimant: 'build', actual_actor: actor, claim_mode: 'cited',
    cited_from: actor, original_verified: true, records: [{ actor, version: head, record_ref: reference,
      task: item, outcome: 'passed', scope: { executed: 1 } }] };
  const writes = [], reads = [];
  function run(kind, source) {
    const fact = { module: 'dispatch', head, observation: 'confirmed', kind, source, state: 'active',
      cause: 'b'.repeat(40), event: 31, trigger: 1, impact: 2, correction: 3, counterexample: 4, boundary: 5 };
    const row = { item, repo, issue: 11, pr: 12, head, author: 'PraiseZhu', paths: [path], scope: [path],
      record: { knowledge: { roles: { acceptance: { specialty: true } } },
        facts: [{ sc: 'SC1', actor, reference, path, fact }] } };
    return recordKnowledge([row], { ok: true, sc_results: [proof] }, receipt, ref => {
      reads.push(ref);
      return { facts: [{ path, fact }] };
    }, entry => { writes.push(entry); return true; });
  }
  assert.equal(run('visual', 'shot').status, '待核');
  // technical 是下游可识别的类型，可检出误删终验入口的工程限定。
  assert.equal(run('technical', 'decision').status, '待核');
  assert.equal(writes.length, 0);
  assert.equal(run('engineering', 'verification').status, '已核');
  assert.deepEqual(reads, [reference, reference, reference]);
  assert.equal(writes.length, 1);
});
