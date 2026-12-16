import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectCharter, toCharter } from '../scripts/charter.mjs';
import { parseEvents } from '../scripts/event.mjs';
import { selectChildEvents, selectNotes } from '../scripts/lib/reconcile-rules.mjs';
import { ghAuthors } from '../scripts/lib/github.mjs';

const authors = ghAuthors({}, 'PraiseZhu');
const ref = 'PraiseZhu/project#10';
const charter = toCharter({
  merge: { auto_request: true, bases: ['main'] },
  conflict: { same_file: 'parallel' },
  prereview: 'off',
  early_start: false,
  max_parallel: 1,
  manual_test: 'lead',
  user_words: 'authorized',
  lead_session: `${'a'.repeat(64)}::lead-1`,
});

test('PraiseBuild bot 与 owner 的章程、事件、笔记都可信，其他作者仍被忽略', () => {
  const event = { type: 'dispatch', ref, session: 's1', at: '2026-12-04T00:00:00Z', id: 'event-1' };
  const note = { from: ref, kind: 'decision', broadcast: false, at: '2026-12-04T00:00:00Z' };
  const comments = [
    { id: 1, user: { login: 'praisebuild[bot]' }, body: `<!-- approve-exec:charter v1 ${JSON.stringify(charter)} -->` },
    { id: 2, user: { login: 'praisebuild[bot]' }, body: `x\n\n<!-- approve-exec:event v1 ${JSON.stringify(event)} -->` },
    { id: 3, user: { login: 'praisebuild[bot]' }, body: `批准执行笔记：${ref} 决定\n\n选择 App\n\n<!-- approve-exec:note v1 ${JSON.stringify(note)} -->` },
    { id: 4, user: { login: 'someone-else' }, body: `<!-- approve-exec:charter v1 ${JSON.stringify({ ...charter, max_parallel: 9 })} -->` },
    { id: 5, user: { login: 'someone-else' }, body: `x\n\n<!-- approve-exec:event v1 ${JSON.stringify({ ...event, id: 'event-2' })} -->` },
  ];
  const human = { login: 'PraiseZhu' };
  comments.push(
    { id: 0, user: human, body: `<!-- approve-exec:charter v1 ${JSON.stringify({ ...charter, max_parallel: 2 })} -->` },
    { id: 6, user: human, body: `<!-- approve-exec:event v1 ${JSON.stringify({ ...event, id: 'human-event' })} -->` },
    { id: 7, user: human, body: `<!-- approve-exec:note v1 ${JSON.stringify(note)} -->` },
    { id: 8, user: { login: 'someone-else' }, body: `<!-- approve-exec:note v1 ${JSON.stringify(note)} -->` },
  );
  assert.equal(selectCharter(comments, authors).max_parallel, 1);
  assert.equal(selectCharter(comments.filter((comment) => comment.id !== 1), authors).max_parallel, 2);
  assert.deepEqual(parseEvents(comments, authors).events.map((item) => item.id), ['event-1', 'human-event']);
  assert.equal(selectNotes(comments, authors).length, 2);
  assert.equal(selectChildEvents(comments, ref, authors).length, 2);
});

