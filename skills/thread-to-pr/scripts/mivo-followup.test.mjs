import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('Mivo 转正式后保留跟进，合并或关闭才结束', () => {
  const mivo = readFileSync(new URL('../repos/mivo-plugin.md', import.meta.url), 'utf8');
  const workflow = readFileSync(new URL('../pr.md', import.meta.url), 'utf8');
  assert.doesNotMatch(mivo, /交给 Mini/);
  assert.doesNotMatch(workflow, /交给 Mini/);
  assert.match(mivo, /通知后保留跟进任务，由本会话继续跟进，直到 PR 被合并或关闭/);
  assert.match(workflow, /结束跟进：PR 已合并或已关闭/);
});
