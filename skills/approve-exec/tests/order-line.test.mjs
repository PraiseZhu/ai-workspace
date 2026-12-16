import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../scripts/order-line.mjs', import.meta.url));
const REPO = 'acme/app';
const ITEM = `${REPO}#11`;
const ROOT = `${REPO}#10`;
const PR = 5;
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const LOGIN = 'lead-account';
const commentsKey = (n) => `api repos/${REPO}/issues/${n}/comments?per_page=100&page=1`;
const prKey = `api repos/${REPO}/pulls/${PR}`;
const issueKey = `api repos/${REPO}/issues/${PR}`;
const PASS_NOTE = '审查通过；e2e 通过';

function event({ type, head = HEAD, note = null, id = 1, ref = ITEM } = {}) {
  const payload = { type, ref, pr: PR, head, at: `2026-12-12T14:00:0${id}.000Z`, id: `${type}-${id}` };
  if (note) payload.note = note;
  return {
    id,
    user: { login: LOGIN },
    body: `批准执行事件\n\n<!-- approve-exec:event v1 ${JSON.stringify(payload)} -->`,
  };
}

function charterComment(mode, id = 100) {
  const charter = {
    mode,
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: false,
    max_parallel: 2,
    manual_test: 'lead',
    user_words: '批准执行',
    lead_session: `${'c'.repeat(64)}::lead-session`,
  };
  return { id, user: { login: LOGIN }, body: `批准执行章程\n\n<!-- approve-exec:charter v1 ${JSON.stringify(charter)} -->` };
}

// 默认 lead 模式：总 issue #10 挂 lead 章程，事件在子 issue #11 上。direct 模式：章程和事件都在独立 issue #11 上，--root 就是它。
function fixture({ body = '正文', comments = [], head = HEAD, withComments = true, direct = false } = {}) {
  const itemComments = direct ? [charterComment('direct'), ...comments] : comments;
  return {
    'api user': { login: LOGIN },
    [prKey]: { number: PR, body, head: { sha: head } },
    [issueKey]: { number: PR, body },
    ...(direct ? {} : { [commentsKey(10)]: [charterComment('lead')] }),
    ...(withComments ? { [commentsKey(11)]: itemComments } : {}),
  };
}

function run(fixtureValue, { order = '无', root = null, direct = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'order-line-test-'));
  const path = join(dir, 'gh.json');
  writeFileSync(path, JSON.stringify(fixtureValue));
  const rootRef = root ?? (direct ? ITEM : ROOT);
  try {
    const result = spawnSync(process.execPath, [CLI, 'write', '--item', ITEM, '--root', rootRef, '--pr', String(PR), '--order', order, '--gh-fixture', path], { encoding: 'utf8' });
    return { result, fixture: JSON.parse(readFileSync(path, 'utf8')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('SC1 无 verdict_pass 或 prereview 时 exit 2 且正文不变', () => {
  const before = '正文';
  const { result, fixture: after } = run(fixture({ body: before }));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /没有 lead 的 verdict_pass/);
  assert.equal(after[issueKey].body, before);
});

test('SC2 判定 head 不是当前 PR head 时 exit 2 且正文不变', () => {
  const before = '正文';
  const { result, fixture: after } = run(fixture({ body: before, comments: [event({ type: 'verdict_pass', head: OTHER_HEAD })] }));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /没有 lead 的 verdict_pass/);
  assert.equal(after[issueKey].body, before);
});

test('SC3 verdict_pass 通过时只替换原行并输出一行 JSON', () => {
  const before = '前文\n合并顺序：等 #2 合入后\n后文';
  const { result, fixture: after } = run(fixture({ body: before, comments: [event({ type: 'verdict_pass' })] }));
  const line = `合并顺序：无（自检 ${HEAD}）`;
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, pr: PR, head: HEAD, line });
  assert.equal(after[issueKey].body, `前文\n${line}\n后文`);
});

test('SC3 direct 模式 prereview 写明审查与 e2e 通过时写入，没有原行就追加', () => {
  const { result, fixture: after } = run(fixture({ body: '前文', direct: true, comments: [event({ type: 'prereview', note: PASS_NOTE })] }), { order: '等 #9 合入后', direct: true });
  const line = `合并顺序：等 #9 合入后（自检 ${HEAD}）`;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(after[issueKey].body, `前文\n${line}`);
});

test('SC3 带列表符号或半角冒号的旧行也被替换，多余的同名行删掉，结果过合并顺序解析器', async () => {
  const { hasValidMergeOrder } = await import('../scripts/lib/reconcile-rules.mjs');
  const before = '前文\n- 合并顺序: 等 #2 合入后\n中间\n合并顺序：无\n后文';
  const { result, fixture: after } = run(fixture({ body: before, comments: [event({ type: 'verdict_pass' })] }));
  const line = `合并顺序：无（自检 ${HEAD}）`;
  assert.equal(result.status, 0);
  assert.equal(after[issueKey].body, `前文\n- ${line}\n中间\n后文`);
  assert.equal(hasValidMergeOrder(after[issueKey].body, REPO, PR), true);
});

test('SC1 lead 模式只有执行会话的 prereview、没有 verdict_pass 时 exit 2 且正文不变', () => {
  const before = '正文';
  const { result, fixture: after } = run(fixture({ body: before, comments: [event({ type: 'prereview', note: PASS_NOTE })] }));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /没有 lead 的 verdict_pass/);
  assert.equal(after[issueKey].body, before);
});

test('SC1 --root 指向独立 issue 本身但章程不是 direct 时，prereview 也不放行', () => {
  const fx = fixture({ body: '正文', comments: [charterComment('lead'), event({ type: 'prereview', note: PASS_NOTE })] });
  const { result, fixture: after } = run(fx, { root: ITEM });
  assert.equal(result.status, 2);
  assert.equal(after[issueKey].body, '正文');
});

test('SC1 最新裁决是 verdict_revise 时，较早的 verdict_pass 不放行', () => {
  const comments = [event({ type: 'verdict_pass', id: 1 }), event({ type: 'verdict_revise', id: 2 })];
  const { result, fixture: after } = run(fixture({ body: '正文', comments }));
  assert.equal(result.status, 2);
  assert.equal(after[issueKey].body, '正文');
});

test('SC1 同 PR 同 head、但事件 ref 指向别的 issue 的 verdict_pass 不采信', () => {
  const { result, fixture: after } = run(fixture({ body: '正文', comments: [event({ type: 'verdict_pass', ref: `${REPO}#12` })] }));
  assert.equal(result.status, 2);
  assert.equal(after[issueKey].body, '正文');
});

test('SC1 手写的旧格式「批准执行通过」评论不采信', () => {
  const legacy = { id: 7, user: { login: LOGIN }, created_at: '2026-12-12T14:00:00Z', body: `批准执行通过 ${ITEM} PR #${PR} head ${HEAD}` };
  const { result, fixture: after } = run(fixture({ body: '正文', comments: [legacy] }));
  assert.equal(result.status, 2);
  assert.equal(after[issueKey].body, '正文');
});

test('SC1 direct 模式 prereview 没写明 e2e 通过时 exit 2', () => {
  const { result, fixture: after } = run(fixture({ body: '正文', direct: true, comments: [event({ type: 'prereview', note: '审查通过' })] }), { direct: true });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /direct 模式/);
  assert.equal(after[issueKey].body, '正文');
});

test('缺 --root 时 exit 2 且不读写 GitHub 正文', () => {
  const dir = mkdtempSync(join(tmpdir(), 'order-line-test-'));
  const path = join(dir, 'gh.json');
  writeFileSync(path, JSON.stringify(fixture({ body: '正文', comments: [event({ type: 'verdict_pass' })] })));
  try {
    const result = spawnSync(process.execPath, [CLI, 'write', '--item', ITEM, '--pr', String(PR), '--order', '无', '--gh-fixture', path], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--root/);
    assert.equal(JSON.parse(readFileSync(path, 'utf8'))[issueKey].body, '正文');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SC4 证据查询失败时 exit 2 且不写正文', () => {
  const before = '正文';
  const { result, fixture: after } = run(fixture({ body: before, withComments: false }));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /gh 夹具缺少/);
  assert.equal(after[issueKey].body, before);
});

test('SC5 文档写「合并顺序」的地方只指向 order-line.mjs', () => {
  const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const skill = read('../SKILL.md');
  for (const line of skill.split('\n').filter((l) => l.includes('合并顺序'))) {
    assert.match(line, /order-line\.mjs/, `SKILL.md 这行提到「合并顺序」却没指向 order-line.mjs：${line}`);
  }
  const protocol = read('../references/owner-protocol.md');
  const section = protocol.split(/^## /m).find((s) => s.startsWith('写「合并顺序」行'));
  assert.ok(section, 'owner-protocol.md 缺「写「合并顺序」行」一节');
  assert.match(section, /order-line\.mjs write --item <子 issue> --root <总 issue> --pr <号> --order/);
  assert.match(section, /不手写/);
  const outside = protocol.split(/^## /m).filter((s) => s !== section).join('\n');
  assert.doesNotMatch(outside, /合并顺序/, 'owner-protocol.md 其他段落不该再写「合并顺序」');
});

const NEW_MIVO = 'xindong/cindy-mivo-plugin';
const OLD_MIVO = 'xindong/mivo-canvas-plugin';

function runForRepo(repo, {
  rootRepo = repo,
  body = '正文',
  comments = [],
  head = HEAD,
  direct = false,
  order = '无',
  pr = PR,
} = {}) {
  const itemRef = `${repo}#11`;
  const rootRef = direct ? itemRef : `${rootRepo}#10`;
  const repoCommentsKey = (r, n) => `api repos/${r}/issues/${n}/comments?per_page=100&page=1`;
  const repoPrKey = `api repos/${repo}/pulls/${pr}`;
  const repoIssueKey = `api repos/${repo}/issues/${pr}`;
  const ev = (spec) => ({
    id: spec.id ?? 1,
    user: { login: LOGIN },
    body: `批准执行事件\n\n<!-- approve-exec:event v1 ${JSON.stringify({
      type: spec.type,
      ref: spec.ref ?? itemRef,
      pr: spec.pr ?? pr,
      head: spec.head ?? HEAD,
      at: `2026-12-12T14:00:0${spec.id ?? 1}.000Z`,
      id: `${spec.type}-${spec.id ?? 1}`,
      ...(spec.note ? { note: spec.note } : {}),
    })} -->`,
  });
  const builtComments = comments.map((c) => (c.body ? c : ev(c)));
  const itemComments = direct ? [charterComment('direct'), ...builtComments] : builtComments;
  const fx = {
    'api user': { login: LOGIN },
    [repoPrKey]: { number: pr, body, head: { sha: head } },
    [repoIssueKey]: { number: pr, body },
    ...(direct ? {} : { [repoCommentsKey(rootRepo, 10)]: [charterComment('lead')] }),
    [repoCommentsKey(repo, 11)]: itemComments,
  };
  const dir = mkdtempSync(join(tmpdir(), 'order-line-test-'));
  const path = join(dir, 'gh.json');
  writeFileSync(path, JSON.stringify(fx));
  try {
    const result = spawnSync(process.execPath, [CLI, 'write', '--item', itemRef, '--root', rootRef, '--pr', String(pr), '--order', order, '--gh-fixture', path], { encoding: 'utf8' });
    const after = JSON.parse(readFileSync(path, 'utf8'));
    return { result, afterBody: after[repoIssueKey].body };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('#250 SC1 新 Mivo 仓 lead 模式只有 verdict_pass 缺 e2e 记录时 exit 2 且正文不变', () => {
  const cases = [
    ['无备注', [{ type: 'verdict_pass', id: 1 }]],
    ['只写审查通过', [{ type: 'verdict_pass', id: 1, note: '审查通过' }]],
    ['e2e 未通过', [{ type: 'verdict_pass', id: 1, note: 'e2e：未通过' }]],
    ['含未豁免失败词', [{ type: 'verdict_pass', id: 1, note: 'e2e：通过；单测失败' }]],
    ['e2e 仅在旧 head', [{ type: 'verdict_pass', id: 1 }, { type: 'prereview', id: 2, head: OTHER_HEAD, note: 'e2e：通过' }]],
    ['e2e 记在非通过事件上', [{ type: 'verdict_pass', id: 1 }, { type: 'ready', id: 2, note: 'e2e：通过' }]],
    ['e2e 记在别的 PR 号上', [{ type: 'verdict_pass', id: 1 }, { type: 'prereview', id: 2, pr: PR + 1, note: 'e2e：通过' }]],
  ];
  for (const [label, comments] of cases) {
    const before = '正文';
    const { result, afterBody } = runForRepo(NEW_MIVO, { body: before, comments });
    assert.equal(result.status, 2, `${label} 应退出码 2，实际 ${result.status}，stderr=${result.stderr}`);
    assert.match(result.stderr, /e2e/i, `${label} stderr 应说明缺 e2e：${result.stderr}`);
    assert.equal(afterBody, before, `${label} 正文应不变`);
  }
  // 跨仓总 issue（例如总 issue 在另一个仓）同样拦截新 Mivo 仓子 PR
  const cross = runForRepo(NEW_MIVO, { rootRepo: 'PraiseZhu/project-skills', body: '正文', comments: [{ type: 'verdict_pass', id: 1 }] });
  assert.equal(cross.result.status, 2);
  assert.match(cross.result.stderr, /e2e/i);
  assert.equal(cross.afterBody, '正文');
});

test('#250 SC2 新 Mivo 仓 lead 模式当前 head 有 verdict_pass 且有 e2e 通过记录时照常写入 exit 0', () => {
  const cases = [
    ['verdict_pass 备注写 e2e 通过', [{ type: 'verdict_pass', id: 1, note: 'e2e：通过（worker-1）' }]],
    ['同 head 的 prereview 写 e2e 通过', [{ type: 'verdict_pass', id: 1 }, { type: 'prereview', id: 2, note: 'e2e：通过（worker-2）' }]],
    ['同 head 的 prereview 写审查放行+e2e 通过', [{ type: 'verdict_pass', id: 1 }, { type: 'prereview', id: 2, note: '审查：放行（审查机，https://example.com）；e2e：通过（worker-3）' }]],
    ['含反证豁免的失败词仍放行（与 pass-record.mjs 口径一致）', [{ type: 'verdict_pass', id: 1 }, { type: 'prereview', id: 2, note: 'e2e：通过；反证：撤掉修复后失败' }]],
  ];
  const line = `合并顺序：无（自检 ${HEAD}）`;
  for (const [label, comments] of cases) {
    const { result, afterBody } = runForRepo(NEW_MIVO, { body: '前文', comments });
    assert.equal(result.status, 0, `${label} 应退出码 0，stderr=${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, pr: PR, head: HEAD, line });
    assert.equal(afterBody, `前文\n${line}`);
  }
  // 仓库名大小写变体同样按新 Mivo 仓判定
  const mixedBlocked = runForRepo('Xindong/Cindy-Mivo-Plugin', { body: '正文', comments: [{ type: 'verdict_pass', id: 1 }] });
  assert.equal(mixedBlocked.result.status, 2);
  assert.match(mixedBlocked.result.stderr, /e2e/i);
  const mixedPass = runForRepo('Xindong/Cindy-Mivo-Plugin', { body: '前文', comments: [{ type: 'verdict_pass', id: 1, note: 'e2e：通过' }] });
  assert.equal(mixedPass.result.status, 0);
});

test('#250 SC3 老仓 xindong/mivo-canvas-plugin 与新 Mivo 仓 direct 模式行为不变', () => {
  const line = `合并顺序：无（自检 ${HEAD}）`;
  // 老仓 lead 模式：只有 verdict_pass 无 e2e 备注仍照常写入
  const oldMivo = runForRepo(OLD_MIVO, { body: '前文', comments: [{ type: 'verdict_pass', id: 1 }] });
  assert.equal(oldMivo.result.status, 0, oldMivo.result.stderr);
  assert.equal(oldMivo.afterBody, `前文\n${line}`);
  // 新 Mivo 仓 direct 模式：照旧看 prereview（含审查与 e2e）
  const newMivoDirectOk = runForRepo(NEW_MIVO, { body: '前文', direct: true, comments: [{ type: 'prereview', id: 1, note: PASS_NOTE }] });
  assert.equal(newMivoDirectOk.result.status, 0, newMivoDirectOk.result.stderr);
  assert.equal(newMivoDirectOk.afterBody, `前文\n${line}`);
  const newMivoDirectNoE2e = runForRepo(NEW_MIVO, { body: '正文', direct: true, comments: [{ type: 'prereview', id: 1, note: '审查通过' }] });
  assert.equal(newMivoDirectNoE2e.result.status, 2);
  assert.match(newMivoDirectNoE2e.result.stderr, /direct 模式/);
  assert.equal(newMivoDirectNoE2e.afterBody, '正文');
});

test('#250 SC5 owner-protocol.md「写「合并顺序」行」总 issue 模式条目写明新 Mivo 仓要先有 e2e 通过记录', () => {
  const protocol = readFileSync(fileURLToPath(new URL('../references/owner-protocol.md', import.meta.url)), 'utf8');
  const section = protocol.split(/^## /m).find((s) => s.startsWith('写「合并顺序」行'));
  assert.ok(section, 'owner-protocol.md 缺「写「合并顺序」行」一节');
  const leadLine = section.split('\n').find((l) => l.startsWith('- 总 issue 模式：')) ?? '';
  assert.ok(leadLine, '缺「- 总 issue 模式：」条目');
  assert.match(leadLine, /xindong\/cindy-mivo-plugin/, '总 issue 模式条目应点明新 Mivo 仓');
  assert.match(leadLine, /e2e/i, '总 issue 模式条目应写明 e2e 通过记录前置');
});
