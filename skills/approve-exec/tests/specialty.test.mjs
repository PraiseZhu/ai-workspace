import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { recommend } from '../scripts/lib/specialty.mjs';
import { simulate } from '../scripts/simulate-specialty.mjs';

const cases = name => JSON.parse(readFileSync(new URL('./fixtures/specialty/' + name + '.json', import.meta.url)));
const [workspace, canvas] = cases('history');

test('#713 SC1 双入口真实请求逐字段相同，进程只允许读取仓内文件', () => {
  const input = [workspace, canvas, { ...workspace, entry: 'direct', openPr: null }, { ...canvas, entry: 'child' },
    ...cases('exceptions')];
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const cli = fileURLToPath(new URL('../scripts/simulate-specialty.mjs', import.meta.url));
  const run = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + root, cli], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 15000, env: { PATH: '' },
  });
  assert.equal(run.status, 0, run.stderr);
  const reports = JSON.parse(run.stdout);
  assert.equal(reports.length, input.length);
  for (const [index, report] of reports.entries()) {
    const item = input[index];
    assert.deepEqual(report.after, report.original);
    assert.deepEqual(report.changedFields, []);
    assert.equal(report.extraPeople, 0);
    if (item.missingRoute) {
      assert.equal(report.original.error, 'missing-route');
      assert.equal(report.after.request, undefined);
      continue;
    }
    const { request } = report.original;
    assert.ok(request.model_group);
    assert.ok(!request.message.includes('画布交互维护者'));
    if (item.entry === 'child') {
      assert.equal(request.use_worktree, true);
      assert.match(request.message, /^批准执行开工/);
    } else {
      assert.match(request.message, /^批准执行 /);
      assert.match(request.message, /"mode":"direct"/);
      assert.equal(request.pin_action.pin_new_lead, false);
    }
  }
  assert.equal(reports[0].original.open_pr, 7);
  assert.deepEqual(reports[0].baselineIssues, ['existing-pr']);
  for (const [i, item] of input.slice(0, 4).entries()) {
    assert.deepEqual(reports[i].advice.suggestions.map(s => s.id), item.expected);
    assert.deepEqual(reports[i].advice.readOnly, item.dependencies);
    for (const s of reports[i].advice.suggestions) {
      assert.ok(s.owner && s.interface && s.verify && s.evidence.length);
      assert.ok(s.evidence.every(p => item.scope.includes(p)));
    }
  }
});

test('#713 SC3 身份、工作流、版本、目录边界与只读依赖', () => {
  for (const patch of [{ repo: 'xindong/mivo-canvas-plugin' }, { repo: workspace.repo }, { repo: 'acme/app' },
    { workflow: 'video' }, { workflow: null }, { version: 0 }, { version: undefined },
    { scope: [] }, { scope: ['modules/canvas/src/workspace/editor2/a.ts'] },
    { scope: [canvas.scope[0] + '/../x'] }, { scope: ['modules/canvas/**'] }, { dependencies: canvas.scope }]) {
    const result = recommend({ ...canvas, ...patch });
    assert.deepEqual(result.suggestions, []);
    assert.ok(result.uncertain.length);
  }
  assert.equal(recommend(workspace).conflicts[0].type, 'interface-review');
  assert.deepEqual(recommend({ ...workspace, scope: [workspace.scope[0]], dependencies: [workspace.scope[1]] })
    .suggestions.map(s => s.id), ['dispatch']);
});

test('#713 SC4 源冲突、资源未知、送达不明、缺路由和错仓均单列', () => {
  const [overlap, missing, none] = cases('exceptions').map(simulate);
  assert.deepEqual(overlap.advice.conflicts.map(c => c.type), ['same-file', 'shared-source']);
  assert.deepEqual(overlap.baselineIssues, ['unknown-resources', 'unknown-receipt']);
  assert.deepEqual(overlap.missed, ['recovery']);
  assert.deepEqual(overlap.unexpected, ['dispatch']);
  assert.deepEqual(missing.baselineIssues, ['missing-route']);
  assert.deepEqual(missing.advice.suggestions.map(s => s.id), ['canvas']);
  assert.deepEqual(none.advice.suggestions, []);
  assert.deepEqual(none.missed, []);
  assert.deepEqual(none.unexpected, []);
});

test('#713 回放输入不能提供请求、执行参数、地址或绕过文件边界', () => {
  for (const patch of [{ request: {} }, { device: 'local' }, { scope: ['../outside'] },
    { dependencies: ['https://example.invalid'] }, { sources: { file: '../outside' } }])
    assert.throws(() => simulate({ ...workspace, ...patch }), /回放/);
});

test('#714 SC2 已审资料按仓使用，候选与旧版本不能覆盖，撤回立即生效', async () => {
  const { specialtySuffix, specialtyProposal } = await import('../scripts/lib/specialty.mjs');
  for (const input of [workspace, canvas]) {
    const { repo, scope } = input;
    const args = { repo, ref: repo + '#11', setting: 'workspace,canvas',
      body: '## 范围（可改）\n- `' + scope[0] + '`：复核' };
    const approved = specialtySuffix(args);
    assert.ok(approved.includes('【' + input.expected[0] + '】'));
    const accepted = { ...input, scope: [scope[0]], verdict: 'pass', notes: ['接口 PRIVATE_EXAMPLE'] };
    assert.equal(specialtyProposal(accepted, args.setting), null);
    const head = 'a'.repeat(40);
    Object.assign(accepted, { author: 'PraiseZhu', issue: 11, head,
      acceptance: { type: 'verdict_pass', head, ref: 12 },
      facts: [{ module: input.expected[0], head, observation: 'confirmed', state: 'active',
        kind: 'engineering', source: 'verification', cause: head, event: 5,
        trigger: 1, impact: 2, correction: 3, counterexample: 4, boundary: 5 }] });
    const proposal = specialtyProposal(accepted, args.setting);
    assert.ok(proposal.proposal.includes('纠正'));
    assert.equal(specialtyProposal({ ...accepted, author: 'other' }, args.setting), null);
    assert.equal(specialtySuffix({ ...args, ...{ candidates: [proposal] } }), approved);
    assert.doesNotMatch(JSON.stringify(proposal), /PRIVATE_EXAMPLE/);
    assert.equal(specialtyProposal({ ...accepted, version: 0 }, args.setting), null);
    const other = input === canvas ? workspace.repo : canvas.repo;
    assert.equal(specialtyProposal({ ...accepted, repo: other }, args.setting), null);
    assert.equal(specialtySuffix({ ...args, repo: other }), '');
    assert.equal(specialtySuffix({ ...args, setting: '*' }), '');
    assert.equal(specialtySuffix({ ...args, body: args.body + '\n' + args.body }), '');
    assert.equal(specialtySuffix(args), approved);
    assert.equal(specialtySuffix({ ...args, setting: '' }), '');
  }
});
