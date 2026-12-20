import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const skillDoc = readFileSync(join(root, 'SKILL.md'), 'utf8');
const defaults = JSON.parse(readFileSync(join(root, 'config/defaults.json'), 'utf8'));
const defaultsKeys = [...Object.keys(defaults), ...Object.keys(defaults._comments)];
const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skillDoc)?.[1] ?? '';

const MARKERS = ['## ⓪ issue 入口', '## 执行会话的规矩', '## 加急合并', '## 合并红线（最高优先级）', '## 保证等级', '## 自进化'];
// #70 SC1：旧入口与钉死模型路由的词，不得出现在 SKILL.md、scripts/、config/。
const BANNED = ['grok-4.6', 'claude-fable', 'task-priority', 'context-intake', 'gate_goal', 'gate_routing', 'budgetPauseUsd', '800 行', '1600 行'];

function filesUnder(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]);
}


test('批准执行入口和专项规程可达', () => {
  assert.match(frontmatter, /^name: approve-exec$/m);
  assert.match(frontmatter, /description: .*批准执行/);
  for (const marker of MARKERS) assert.ok(skillDoc.includes(marker), marker);
  const details = readFileSync(join(root, 'references/operations.md'), 'utf8');
  for (const title of ['阶段同步', '交接验收', '合并通知', '会话失联', '对账运维']) {
    assert.ok(skillDoc.includes('references/operations.md#' + title), title);
    assert.ok(details.includes('## ' + title), title);
  }
});

test('派发、验收、交接与合并保留关键控制点', () => {
  for (const key of ['direct', 'dispatchable', 'needs_ui_confirm', 'claim', 'verify-pr.mjs',
    'to-build.mjs', 'schedule_list', 'owner-protocol.md', 'evolution-note']) {
    assert.ok(skillDoc.includes(key), key);
  }
  const rules = skillDoc.split('## 合并红线')[1].split('\n## ')[0];
  for (const key of ['不得合并', 'merge.auto_request', '当前 head', 'pr-merge', 'e2e', '当次点名']) {
    assert.ok(rules.includes(key), key);
  }
});

test('#70 SC1：SKILL.md、scripts/、config/ 里没有旧入口与钉死模型路由的词', () => {
  const hits = [];
  for (const rel of ['SKILL.md', ...filesUnder('scripts'), ...filesUnder('config')]) {
    const text = readFileSync(join(root, rel), 'utf8');
    for (const word of BANNED) if (text.includes(word)) hits.push(`${rel}: ${word}`);
  }
  assert.deepEqual(hits, [], `出现了旧入口的词：${hits.join('；')}`);
});

test('config 键名比对：SKILL.md 反引号里的 camelCase 键都真实存在于 defaults.json', () => {
  const backtickTokens = [...skillDoc.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const camelCaseTokens = backtickTokens.filter((t) => /^[a-z][a-zA-Z0-9]*$/.test(t) && /[A-Z]/.test(t));
  const unknown = camelCaseTokens.filter((t) => !['isSelf', 'deviceId', 'targetSessionId', 'modelGroup', 'workingDir'].includes(t) && !defaultsKeys.includes(t));
  assert.deepEqual(unknown, [], `SKILL.md 引用了 defaults.json 中不存在的键: ${unknown.join(', ')}`);
});

test('收尾：祖先合并没有 PR 号时，唯一同仓同 SHA 的 PR 才能触发删除', (t) => {
  const doc = readFileSync(join(root, '../cleanup-branch/SKILL.md'), 'utf8');
  const block = doc.split('**远程删除**')[1].split('```bash')[1].split('```')[0];
  const dir = mkdtempSync(join(root, 'tests', 'cleanup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'cleanup-verdict2.json'), JSON.stringify({
    checks: { mergedVia: 'ancestor', merged: true, mergedPr: null, providerOk: true, openPrCount: 0 },
  }));
  const repo = { full_name: 'owner/project', default_branch: 'main' };
  const sha = 'a'.repeat(40);
  const pr = { number: 8, merged_at: '2026-01-01', merged: true, head: { ref: 'feature/a', sha, repo }, base: { ref: 'main', repo } };
  // 执行文档里的命令，所有 git/gh 调用均由 shell 函数截获。
  function run(pulls, extra = {}) {
    return execFileSync('bash', ['-c', `
      set -eu
      git() {
        case "$1" in
          remote) echo origin ;;
          ls-remote) printf '%s\\trefs/heads/feature/a\\n' "$V_HEAD" ;;
          push) echo "$*" ;;
          *) exit 10 ;;
        esac
      }
      gh() {
        case "$*" in
          "repo view "*) echo owner/project ;;
          "api --paginate --slurp repos/owner/project/commits/$V_HEAD/pulls?per_page=100") echo "$MATCHES" ;;
          "api repos/owner/project/pulls/8") echo "$DETAIL" ;;
          "api repos/owner/project/branches/feature%2Fa") echo '{"name":"feature/a","protected":false}' ;;
          "pr list "*) echo '[]' ;;
          *) exit 11 ;;
        esac
      }
      ${block}
    `], { encoding: 'utf8', env: {
      PATH: process.env.PATH, COMMON_DIR: dir, V_HEAD: sha, BASE_BRANCH: 'main', DELETED_BRANCH: 'feature/a',
      MATCHES: JSON.stringify([pulls]), DETAIL: JSON.stringify(pr), ...extra,
    } });
  }
  const push = `push --force-with-lease=refs/heads/feature/a:${sha} origin :refs/heads/feature/a\n`;
  assert.equal(run([pr]), push);
  assert.equal(run([pr], { DELETED_BRANCH: 'local', TRACKING_REF: 'origin/refs/heads/feature/a' }), push);
  assert.equal(run([pr], { KEEP_REMOTE: 'true' }), '');
  for (const pulls of [[], [pr, { ...pr, number: 9 }], [{ ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } }]]) {
    assert.match(run(pulls), /^未能唯一核实[^\n]+\n$/);
  }
});

test('入口大小限制为 56 KiB', () => {
  assert.ok(Buffer.byteLength(skillDoc) <= 56 * 1024);
});
