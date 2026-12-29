import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTempEnv, SKILL_ROOT } from './fixtures/helpers.mjs';
import {
  assertChildTemplate, parseHeader, splitSections, sectionText, parseDeps, toScope, toScList, assertRealEnv,
} from '../../approve-exec/scripts/lib/issue.mjs';

test('四份视频模板通过任务解析及开单、转正式检查', t => {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  const repo = 'example/sample';
  const data = {
    repo, code: 'T01', parent: 1, issue: 3, segmentIssue: 2, cutIssue: 3,
    segment: 'S01', priority: 'P2', durationText: '5 秒视频', shotScope: '- `films/T01/shots/S01/**`：制作记录', status: '通过',
    checks: 'node scripts/vs.mjs assets check --project . → exit 0',
    evidence: 'https://example.org/checks/1，附件校验一致', criterion: '核对交付', unrun: '无',
  };
  const render = name => readFileSync(join(SKILL_ROOT, 'templates/task', name + '.md'), 'utf8')
    .replace(/{{(\w+)}}/g, (_, key) => data[key] ?? '模拟数据');
  const gates = join(SKILL_ROOT, '../../scripts/gates');
  const issue = join(tmp.root, 'issue.md');
  for (const [i, name] of ['film-parent', 'film-segment', 'film-cut'].entries()) {
    const ref = repo + '#' + (i + 1);
    const body = render(name);
    writeFileSync(issue, body);
    execFileSync('bash', [join(gates, 'check-pr-issue.sh'), ref, '--file', issue]);
    assertChildTemplate(body, ref);
    const sections = splitSections(body);
    const part = title => sectionText(sections, title);
    const { manual, sc } = toScList(part('验收标准'), ref);
    assert.equal(sc.length + manual.length, 1);
    assertRealEnv({ sections, manual, createdAt: '2027-01-01', ref });
    const scope = toScope(part('范围'), ref);
    if (name === 'film-segment') {
      assert.deepEqual(scope, ['films/T01/shots/S01/**']);
      assert.match(part('目标'), /vs.mjs.*--film.*片子工作目录/);
    }
    parseDeps(part('依赖'), repo, ref);
    assert.match(body, /执行类型 视频/);
    const header = parseHeader(splitSections(body), repo);
    if (i) assert.equal(header.parent, repo + '#1');
  }
  const pr = join(tmp.root, 'pr.md');
  writeFileSync(pr, render('pr-film'));
  for (const stage of ['open', 'ready']) {
    execFileSync('bash', [join(gates, 'check-pr-body.sh'), '--stage', stage, pr, repo + '#3', '--issue-file', issue]);
  }
});
