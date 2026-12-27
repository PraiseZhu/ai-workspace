import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (!process.env.RUN_MJS_FAKE_HOME) {
  test('SC5 isolated L01–L06', () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const runner = fileURLToPath(new URL('../../../scripts/test/run.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [runner, fileURLToPath(import.meta.url)], {
      env, encoding: 'utf8', timeout: 30000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stdout + child.stderr);
    for (const id of ['L01', 'L02', 'L03', 'L04', 'L05', 'L06']) assert.ok(child.stdout.includes(id));
    assert.match(child.stdout, /skipped 0/);
  });
} else {
  await cases();
}

async function cases() {
  const { assess } = await import('../intake.mjs');
  const { makeRequest, attachPr } = await import('../session.mjs');
  const { source, installBindings } = await import('../../../skills/approve-exec/tests/lead-fixture.mjs');
  installBindings();
  const device = 'a'.repeat(64);
  const path = '/demo/app';
  const repo = 'demo/app';
  const branch = 'feature';
  function intake(patch = {}, output = 'engineering', requestId = 'chat') {
    const input = { version: 1, requestId, projectKey: 'demo', intent: '执行', outputs: [output],
      restrictions: [], facts: {}, sourceRefs: ['fixture'] };
    return assess(input, [{ ...input, revision: 1, target: repo, targetVersion: 'v2',
      operation: 'edit', unique: true, current: true, owner: null, claimChecked: true,
      receipt: 'unsent', allowed: [output], finalized: true, ...patch }]);
  }
  const assessment = intake();
  const { operationKey } = assessment;
  const direct = { operationKey, repo, branch, pr: null, device, route: 'praise-write-logic',
    projectKey: 'demo', projectPath: path, role: 'direct', count: 1, output: 'engineering',
    title: '[子1/2] app：调整导出（补充）', dispatchedAt: '2026-03-31T15:59:59Z', message: '调整导出' };
  const project = { projectKey: 'demo', repo, device, path, exists: true, registered: true,
    verified: true, hidden: false, worktree: path + '/tree' };
  const common = { assessment, project, owner: null, claimFree: true, existingLead: null,
    attempt: 'first', observation: null };
  const plan = (s, patch = {}) => makeRequest(s, { ...common, approved: structuredClone(s), ...patch });
  const lead = { ...direct, role: 'lead', route: 'praise-decide', count: 2 };
  const worker = { ...direct, role: 'worker', workingDir: project.worktree };
  const observed = { operationKey, repo, branch, pr: null, device, role: 'direct', attempt: 'first',
    ok: true, status: 'created', session_id: 'new', project_path: path, model_group: direct.route,
    title: '调整导出丨0331', pinned: false };
  const result = (patch, extra = {}) => plan(direct, { observation: { ...observed, ...patch },
    createdId: 'new', ...extra });

  test('SC1 L01 original claim wins across chat/board, rework and verification', () => {
    assert.equal(plan({ ...direct, role: 'current', count: 0 }).action, 'stay');
    const s = { ...direct, pr: 7 };
    const owner = { ...s, session: 'old', current: true, project_path: path };
    const prior = intake({ owner: 'old' }, 'engineering', 'board');
    assert.equal(prior.operationKey, operationKey);
    assert.deepEqual(plan(s, { assessment: prior, owner }), { action: 'reuse', session: 'old', pr: 7 });
    for (const key of ['repo', 'branch', 'session', 'operationKey', 'pr', 'project_path', 'device', 'role', 'route']) {
      assert.equal(plan(s, { assessment: prior, owner: { ...owner, [key]: null } }).action, 'stop', key);
    }
    for (const patch of [{ claimFree: false }, { owner }, { assessment: intake({ current: false }) },
      { assessment: intake({ allowed: [] }) }, { approved: { ...direct, branch: 'other' } }]) {
      assert.equal(plan(direct, patch).action, 'stop');
    }
  });

  test('SC1 SC2 SC4 L02 direct, sole lead and device-specific pin readback', () => {
    assert.equal(plan(direct).pin_action.pin_new_lead, false);
    assert.equal(plan(lead).request.title, 'lead-调整导出丨0331');
    assert.equal(plan(lead).pin_action.verify_tool, 'get_task_digest');
    assert.equal(plan(lead, { existingLead: 'busy' }).action, 'stop');
    for (const s of [{ ...lead, count: 1 }, { ...direct, count: 2 }, { ...lead, route: direct.route }]) {
      assert.equal(plan(s).action, 'stop');
    }
    const observation = { ...observed, role: 'lead', model_group: lead.route, title: 'lead-调整导出丨0331' };
    const digest = { ok: true, device, session_id: 'new', pinned: true };
    for (const change of [{ device: 'other' }, { session_id: 'old' }, { pinned: false }, { ok: false }, {}]) {
      const out = plan(lead, { observation, createdId: 'new', digest: { ...digest, ...change } });
      assert.equal(out.action, Object.keys(change).length ? 'verify-pin' : 'claim-ready');
    }
    const child = { ...direct, role: 'child', count: 2, kind: '逻辑' };
    const leadDigest = { ok: true, session_id: 'parent', current_route: { ...source('cc'),
      harness: 'cc', model: 'claude-opus-5-5', provider_id: 'anthropic', effort: 'high' } };
    const config = { modelGroups: { ui: 'praise-write-ui', mixed: 'praise-write-ui', logic: direct.route } };
    const binding = { lead: 'parent', leadDevice: device, leadDigest: JSON.stringify(leadDigest), config };
    assert.equal(plan(child, binding).request.project_path, path);
    assert.equal(plan(child, { ...binding, lead: 'other' }).action, 'stop');

    for (const stage of [direct, child]) {
      const receipt = { ...observed, role: stage.role };
      const read = observation => plan(stage, { ...binding, createdId: 'new', observation });
      assert.equal(read(receipt).action, 'claim-ready', stage.role);
      assert.equal(read({ ...receipt, pinned: true }).action, 'stop', stage.role + ' pinned');
      delete receipt.pinned;
      assert.equal(read(receipt).action, 'stop', stage.role + ' missing pin');
    }

    // Keep the stage and project aligned. Only the builder's selection differs.
    assert.equal(plan({ ...child, route: config.modelGroups.ui }, binding).action, 'stop', 'child route');
    const otherDevice = { ...config, executionDevice: 'b'.repeat(64) };
    assert.equal(plan(child, { ...binding, config: otherDevice }).action, 'stop', 'child device');
  });

  test('SC2 SC4 L03 verified project, visibility and worker containment', () => {
    assert.equal(plan(direct).request.project_path, path);
    for (const change of [{ repo: 'other/app' }, { device: 'wrong' }, { path: '/other/app' },
      { verified: false }, { exists: false }, { hidden: true }, { registered: false }]) {
      assert.equal(plan(direct, { project: { ...project, ...change } }).action, 'stop');
    }
    const parent = 'parent';
    const { request } = plan(worker, { parent });
    assert.equal(request.working_dir, project.worktree);
    assert.equal(request.execution_device_id, device);
    assert.equal('title' in request, false);
    for (const workingDir of [path + '2', path + '/../other', path + '/unknown', '/other', null]) {
      assert.equal(plan({ ...worker, workingDir }, { parent }).action, 'stop');
    }
    const observation = { ...observed, role: 'worker', working_dir: project.worktree, workspaceKind: 'project' };
    const read = workspaceKind => plan(worker, { parent, createdId: 'new', observation: { ...observation, workspaceKind } });
    assert.equal(read('project').action, 'claim-ready');
    assert.equal(read('chat').action, 'preserve');
  });

  test('SC2 SC4 L04 stale, unknown and wrong receipts never cause automatic resend', () => {
    assert.equal(result({}).action, 'claim-ready');
    for (const key of ['role', 'repo', 'branch', 'device', 'model_group', 'project_path', 'title', 'pr']) {
      assert.equal(result({ [key]: 'wrong' }).action, 'preserve', key);
    }
    for (const change of [{ attempt: 'previous' }, { status: 'timeout' }, { ok: false }, { session_id: 'old' }]) {
      assert.equal(result(change).action, 'reconcile');
    }
    const unknown = { receipt: 'unknown', mayReconcile: true };
    assert.equal(plan(direct, { assessment: intake(unknown) }).action, 'reconcile');
    for (const patch of [{ mayReconcile: false }, { mayReconcile: undefined }, { current: false },
      { intent: '无关任务' }]) {
      const restricted = intake({ ...unknown, ...patch });
      assert.equal(restricted.reconcile, false);
      assert.equal(plan(direct, { assessment: restricted }).action, 'stop');
    }
    const archive = { operationKey, attempt: 'first', session_id: 'new', device, owned: true,
      pending: false, protected: false, archived: true, verified: true };
    for (const key of Object.keys(archive)) {
      assert.equal(result({ project_path: null }, { archive: { ...archive, [key]: null } }).action, 'preserve');
    }
    assert.equal(result({ project_path: null }, { archive }).action, 'recheck-ownership');
  });

  test('SC3 L05 Shanghai midnight, short names and dedicated director title', () => {
    assert.equal(plan(direct).request.title, '调整导出丨0331');
    assert.equal(plan({ ...direct, dispatchedAt: '2026-03-31T16:00:00Z' }).request.title, '调整导出丨0401');
    for (const title of ['主控', '审查员', '主控：调整导出', '执行者：调整导出', 'lead_调整导出',
      '主控_调整导出', '导演-调整导出', 'director—调整导出', '【回归】主控（补充）',
      'English', '长'.repeat(15), 'lead-任务', '任务丨0101', '#2-任务', '任务\n标题']) {
      assert.equal(plan({ ...direct, title }).action, 'stop', title);
    }
    const director = { ...direct, output: 'video', role: 'director', route: 'video-lead' };
    assert.equal(plan({ ...director, codename: 'demo-film' }, { assessment: intake({}, 'video') }).request.title,
      'lead-demo-film丨0331');
    assert.equal(plan(director, { assessment: intake({}, 'video'), directorTitle: 'Film A' }).request.title, 'Film A');
  });

  test('SC1 SC3 L06 attach only a matching PR, retain dispatch day and check readback', () => {
    const original = { ...direct, session: 'old', title: plan(direct).request.title };
    const pull = { kind: 'pr', number: 9, repo, branch, session: 'old' };
    const attached = attachPr(original, pull);
    assert.equal(attached.title, '#9-调整导出丨0331');
    for (const change of [{ kind: 'issue' }, { session: 'other' }, { branch: 'other' }, { number: 0 }]) {
      assert.equal(attachPr(original, { ...pull, ...change }).action, 'stop');
    }
    const readback = { ...attached, ok: true, attached: true };
    assert.equal(attachPr(original, pull, readback).action, 'attached');
    for (const key of ['title', 'session', 'number', 'repo', 'attached', 'ok']) {
      assert.equal(attachPr(original, pull, { ...readback, [key]: null }).action, 'reconcile');
    }
    const takeover = { ...direct, pr: 9 };
    assert.equal(plan(takeover).request.title, attached.title);
    const read = pr => plan(takeover, { createdId: 'new', observation: { ...observed, title: attached.title, pr } });
    assert.equal(read(null).action, 'preserve');
    assert.equal(read(9).action, 'claim-ready');
  });
}
