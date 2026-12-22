import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('#126 SC3 orca-fanout 主文档与参考文档写明建 Worker 时 working_dir 显式传目标仓项目目录', () => {
  const skill = read('../SKILL.md');
  for (const must of [
    'Worker 归入项目',
    '无论同电脑还是跨电脑 `execution_device_id`，也无论 lead 自己是否在项目里',
    '一律显式传 `working_dir` 为目标仓在 Worker 所在电脑上已登记、未隐藏的 Cindy 项目目录',
    'list_projects',
    'create_project',
    'workspaceKind="dialogue"',
    'list_projects({ device: execution_device_id })',
    '跨电脑 Worker 收尾补归档',
    '调 `archive_sessions` 归档，再回读确认 `status="archived"`',
  ]) {
    assert.ok(skill.includes(must), `orca-fanout/SKILL.md 缺少「${must}」`);
  }

  const routingDetail = read('../references/routing-detail.md');
  for (const must of [
    '`working_dir` 必须显式传目标仓在 Worker 所在电脑上已登记、未隐藏的 Cindy 项目目录',
    'list_projects',
    'workspaceKind="project"',
    'archive_sessions',
    'status="archived"',
  ]) {
    assert.ok(routingDetail.includes(must), `orca-fanout/references/routing-detail.md 缺少「${must}」`);
  }

  const taskKinds = read('../references/task-kinds.md');
  for (const must of [
    '目标仓项目 `project_path`',
    '目标仓在 Worker 所在电脑上已登记的项目目录 `working_dir`',
    '归到目标仓项目',
  ]) {
    assert.ok(taskKinds.includes(must), `orca-fanout/references/task-kinds.md 缺少「${must}」`);
  }
});

test('#126 SC3 下游 Worker 派工入口（pr-merge 与 approve-exec）同步写明 working_dir 传项目目录', () => {
  const prMerge = read('../../pr-merge/SKILL.md');
  assert.ok(
    prMerge.includes('`working_dir` 显式填目标仓在 Worker 所在电脑上已登记的项目目录'),
    'pr-merge/SKILL.md 应写明 Worker working_dir 填目标仓已登记项目目录',
  );
  assert.ok(
    prMerge.includes('归入目标仓项目而非「对话」'),
    'pr-merge/SKILL.md 应说明避免落入对话',
  );

  const approveExec = read('../../approve-exec/SKILL.md');
  assert.ok(
    approveExec.includes('`working_dir` 显式传目标仓在 Worker 所在电脑上已登记的项目目录'),
    'approve-exec/SKILL.md 应写明 Worker working_dir 传目标仓已登记项目目录',
  );
});

test('换家检查写清派前、登记前的两份真实回执', () => {
  const guide = read('../references/task-kinds.md');
  for (const key of ['--author-digest', '--reviewer-digest', 'review_route', '-agy', '同模型或同 harness']) {
    assert.ok(guide.includes(key), key);
  }
});
