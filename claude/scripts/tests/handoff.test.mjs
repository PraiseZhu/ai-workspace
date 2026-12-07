import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MAX_BYTES,
  REQUIRED_HEADINGS,
  createHandoff,
  detectRuntime,
  listHandoffs,
  resolveHandoffDir,
  runCli,
  toSafeSlug,
  validateHandoffText,
} from '../handoff.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const require = createRequire(import.meta.url);
const SUGGEST_COMPACT_PATH = join(REPO_ROOT, 'claude', 'scripts', 'hooks', 'suggest-compact.js');

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function initTempGitRepo(repoDir) {
  execFileSync('git', ['init', '-b', 'feat/demo'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  // Fixture commits must not depend on the machine's global git config: M3 MAX sets commit.gpgsign=true,
  // and a signed commit waits on gpg's passphrase prompt until the test times out.
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'app.js'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.js'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'app.js'), 'export const v = 2;\n', 'utf8');
}

test('resolveHandoffDir supports macOS, Windows, AI_AGENT_ROOT, AI_AGENT_HANDOFF_DIR, and explicit --dir', () => {
  assert.equal(
    resolveHandoffDir({ platform: 'darwin', homeDir: '/Users/praise', env: {} }),
    join('/Users/praise', 'AI-Agent', 'Codex', 'history', 'handoffs'),
  );
  assert.equal(
    resolveHandoffDir({
      platform: 'win32',
      homeDir: 'C:\\Users\\praise',
      env: {},
      exists: (p) => p === 'D:/Users/praise/AI-Agent',
    }),
    join('D:/Users/praise/AI-Agent', 'Codex', 'history', 'handoffs'),
  );
  assert.equal(
    resolveHandoffDir({ platform: 'linux', homeDir: '/home/cindy', env: { AI_AGENT_ROOT: '/srv/ai' } }),
    join('/srv/ai', 'Codex', 'history', 'handoffs'),
  );
  assert.equal(
    resolveHandoffDir({ env: { AI_AGENT_HANDOFF_DIR: '/tmp/custom-handoffs' } }),
    resolve('/tmp/custom-handoffs'),
  );
  assert.equal(
    resolveHandoffDir({ dir: '/tmp/explicit-handoffs', env: { AI_AGENT_HANDOFF_DIR: '/tmp/ignored' } }),
    resolve('/tmp/explicit-handoffs'),
  );
});

test('detectRuntime recognizes all 4 runtimes (claude, codex, antigravity, pi) and falls back cleanly', () => {
  assert.equal(detectRuntime({ CLAUDE_SESSION_ID: 's1' }), 'claude');
  assert.equal(detectRuntime({ CODEX_THREAD_ID: 't1' }), 'codex');
  assert.equal(detectRuntime({ ANTIGRAVITY_CLI: '1' }), 'antigravity');
  assert.equal(detectRuntime({ GEMINI_CLI: '1' }), 'antigravity');
  assert.equal(detectRuntime({ PI_SESSION_ID: 'p1' }), 'pi');
  assert.equal(detectRuntime({ HANDOFF_RUNTIME: 'pi', CLAUDE_SESSION_ID: 's1' }), 'pi');
  assert.equal(detectRuntime({}), 'unknown');
});

test('toSafeSlug rejects path traversal, separators, leading dots, and empty values', () => {
  assert.equal(toSafeSlug('phase handoff v1'), 'phase-handoff-v1');
  assert.equal(toSafeSlug('修复-登录-bug'), '修复-登录-bug');
  for (const bad of ['', '   ', '../escape', 'a/b', 'a\\b', '.hidden', '...']) {
    assert.throws(() => toSafeSlug(bad), /Invalid slug/);
  }
});

test('createHandoff collects git context, avoids filename collision, and works across all 4 runtimes', () => {
  withTempDir((tmp) => {
    const repoDir = join(tmp, 'repo');
    const outDir = join(tmp, 'handoffs');
    execFileSync('mkdir', ['-p', repoDir]);
    initTempGitRepo(repoDir);

    const fixedNow = new Date(2026, 10, 26, 14, 30);
    const runtimes = ['claude', 'codex', 'antigravity', 'pi'];
    const created = [];

    for (const rt of runtimes) {
      const res = createHandoff({
        slug: 'relay-check',
        cwd: repoDir,
        dir: outDir,
        fromRuntime: rt,
        phase: 'investigate-to-code',
        goal: `验证 ${rt} 生成阶段交接单`,
        decisions: ['采用 2 KB 硬上限'],
        verified: ['git status 已采集'],
        nextSteps: ['打开 app.js 第 1 行继续实现'],
        files: [`${repoDir}/app.js:1`],
        pending: ['等用户确认是否合入'],
        strict: true,
        now: fixedNow,
      });
      assert.equal(res.validation.ok, true);
      assert.equal(res.withinLimit, true);
      assert.equal(res.runtime, rt);
      assert.equal(existsSync(res.filePath), true);
      const body = readFileSync(res.filePath, 'utf8');
      assert.match(body, new RegExp(`来源端：\`${rt}\``));
      assert.match(body, /feat\/demo/);
      assert.match(body, /M app\.js/);
      assert.match(body, /## 待回应请求/);
      created.push(res.filePath);
    }

    // All 4 creations in the same minute got distinct filenames
    assert.equal(new Set(created).size, 4);
    assert.equal(created[0].endsWith('2026-11-26-1430-relay-check.md'), true);
    assert.equal(created[1].endsWith('2026-11-26-1430-relay-check-2.md'), true);
  });
});

test('listHandoffs returns the newest handoff first when several share the same minute', () => {
  withTempDir((tmp) => {
    const outDir = join(tmp, 'handoffs');
    execFileSync('mkdir', ['-p', outDir]);
    const write = (name, mtimeSec) => {
      const p = join(outDir, name);
      writeFileSync(p, `# ${name}\n`, 'utf8');
      utimesSync(p, mtimeSec, mtimeSec);
    };
    // Older minute, written last on disk: must still rank below the newer minute.
    write('2026-11-26-1429-old.md', 3000);
    // Same minute: "-2" suffix sorts before the base name, and "aaa" before "zzz".
    write('2026-11-26-1430-same.md', 1000);
    write('2026-11-26-1430-same-2.md', 1100);
    write('2026-11-26-1430-zzz.md', 1200);
    write('2026-11-26-1430-aaa.md', 1300);

    const names = listHandoffs({ dir: outDir, limit: 10 }).map((e) => e.name);
    assert.deepEqual(names, [
      '2026-11-26-1430-aaa.md',
      '2026-11-26-1430-zzz.md',
      '2026-11-26-1430-same-2.md',
      '2026-11-26-1430-same.md',
      '2026-11-26-1429-old.md',
    ]);
    assert.equal(listHandoffs({ dir: outDir, limit: 1 })[0].name, '2026-11-26-1430-aaa.md');
  });
});

test('validateHandoffText catches missing headings, empty sections, TODO placeholders, and > 2 KB bloat', () => {
  const valid = [
    '# 阶段交接 · ok',
    '',
    '## 目标',
    '修复交接单校验。',
    '',
    '## 已定结论',
    '- 用 2 KB 上限。',
    '',
    '## 当前现场',
    '- 分支：feat/demo',
    '',
    '## 验证状态',
    '- 单测已通过。',
    '',
    '## 下一步',
    '- 跑 CI 校验。',
  ].join('\n');

  assert.equal(validateHandoffText(valid).ok, true);

  // Missing required heading
  const missingHeading = valid.replace('## 下一步\n- 跑 CI 校验。', '');
  const resMissing = validateHandoffText(missingHeading);
  assert.equal(resMissing.ok, false);
  assert.match(resMissing.errors.join('\n'), /缺少必填段落：## 下一步/);

  // Unfilled TODO marker
  const withTodo = valid.replace('修复交接单校验。', '<TODO: 补目标>');
  const resTodo = validateHandoffText(withTodo);
  assert.equal(resTodo.ok, false);
  assert.match(resTodo.errors.join('\n'), /TODO/);

  // Over 2 KB byte limit
  const bloated = `${valid}\n${'x'.repeat(DEFAULT_MAX_BYTES + 100)}`;
  const resBloated = validateHandoffText(bloated);
  assert.equal(resBloated.ok, false);
  assert.match(resBloated.errors.join('\n'), /体积超限/);

  // Strict create rejects incomplete content without writing a broken file
  withTempDir((tmp) => {
    const outDir = join(tmp, 'strict-out');
    assert.throws(
      () => createHandoff({ slug: 'incomplete', cwd: tmp, dir: outDir, strict: true }),
      /Strict handoff validation failed/,
    );
    assert.equal(listHandoffs({ dir: outDir }).length, 0);
  });
});

test('CLI end-to-end flow: new -> check -> latest -> show -> help -> invalid args', () => {
  withTempDir((tmp) => {
    const outDir = join(tmp, 'handoffs');
    const outLines = [];
    const errLines = [];
    const io = {
      stdout: (s) => outLines.push(s),
      stderr: (s) => errLines.push(s),
    };

    // new --json
    const rcNew = runCli(
      [
        'new',
        'cli-smoke',
        '--dir',
        outDir,
        '--cwd',
        tmp,
        '--from',
        'antigravity',
        '--phase',
        'code-to-pr',
        '--goal',
        '验证命令行完整流程',
        '--decision',
        '统一使用 Codex/history/handoffs/',
        '--verified',
        'node --test 全部通过',
        '--next',
        '开新会话检查 PR',
        '--json',
      ],
      io,
    );
    assert.equal(rcNew, 0, errLines.join('\n'));
    const created = JSON.parse(outLines.pop());
    assert.equal(existsSync(created.filePath), true);

    // check passes on complete file
    const rcCheck = runCli(['check', created.filePath], io);
    assert.equal(rcCheck, 0);
    assert.match(outLines.pop(), /\[handoff\] OK:/);

    // latest finds the file
    const rcLatest = runCli(['latest', '--dir', outDir, '--json'], io);
    assert.equal(rcLatest, 0);
    const items = JSON.parse(outLines.pop());
    assert.equal(items.length, 1);
    assert.equal(items[0].filePath, created.filePath);

    // show prints latest when no file arg is passed
    const rcShow = runCli(['show', '--dir', outDir], io);
    assert.equal(rcShow, 0);
    const shown = outLines.pop();
    for (const heading of REQUIRED_HEADINGS) {
      assert.equal(shown.includes(heading), true, `Missing heading ${heading}`);
    }

    // --help exits 0; unknown flag / unknown command exits 2
    assert.equal(runCli(['--help'], io), 0);
    assert.equal(runCli(['new', 'x', '--bogus'], io), 2);
    assert.equal(runCli(['unknown-cmd'], io), 2);
  });
});

test('suggest-compact hook guides phase handoff at threshold 80 (repeat 40) instead of pushing /compact', () => {
  // Verify via run-with-flags.js child process first so a legacy top-level process.exit(0) cannot short-circuit node:test
  withTempDir((tmp) => {
    const runWithFlags = join(REPO_ROOT, 'claude', 'scripts', 'hooks', 'run-with-flags.js');
    const env = {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: join(REPO_ROOT, 'claude'),
      CLAUDE_SESSION_ID: 'rwf-test',
      HANDOFF_THRESHOLD: '1',
      COMPACT_THRESHOLD: '1',
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
    };
    const res = spawnSync(
      process.execPath,
      [runWithFlags, 'pre:edit-write:suggest-compact', 'scripts/hooks/suggest-compact.js', 'standard,strict'],
      { input: '{}', encoding: 'utf8', env },
    );
    assert.equal(res.status, 0);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /\[PhaseHandoff\]/);
    assert.match(res.stderr, /handoff\.mjs/);
    assert.doesNotMatch(res.stderr, /\/compact/);
  });

  // Verify run() export exists before require() so legacy top-level main() cannot exit the test process
  const hookSrc = readFileSync(SUGGEST_COMPACT_PATH, 'utf8');
  assert.match(hookSrc, /\bmodule\.exports\b/, 'suggest-compact.js must export run() for in-process execution');
  const suggestCompact = require(SUGGEST_COMPACT_PATH);
  assert.equal(typeof suggestCompact.run, 'function');

  assert.equal(suggestCompact.DEFAULT_THRESHOLD, 80);
  assert.equal(suggestCompact.DEFAULT_INTERVAL, 40);
  assert.equal(suggestCompact.resolveThreshold({}), 80);
  assert.equal(suggestCompact.resolveThreshold({ HANDOFF_THRESHOLD: '60' }), 60);
  assert.equal(suggestCompact.resolveThreshold({ COMPACT_THRESHOLD: '55' }), 55);
  assert.equal(suggestCompact.resolveThreshold({ HANDOFF_THRESHOLD: '70', COMPACT_THRESHOLD: '55' }), 70);

  // Before threshold: silent
  assert.equal(suggestCompact.formatHandoffSuggestion(50, 80, 40), null);
  assert.equal(suggestCompact.formatHandoffSuggestion(79, 80, 40), null);

  // At threshold and subsequent interval: points to handoff.mjs, does NOT tell agent to run /compact
  const at80 = suggestCompact.formatHandoffSuggestion(80, 80, 40);
  assert.ok(at80);
  assert.match(at80, /handoff\.mjs/);
  assert.doesNotMatch(at80, /\/compact/);

  const at120 = suggestCompact.formatHandoffSuggestion(120, 80, 40);
  assert.ok(at120);
  assert.match(at120, /handoff\.mjs/);
  assert.doesNotMatch(at120, /\/compact/);
  assert.equal(suggestCompact.formatHandoffSuggestion(105, 80, 40), null);

  // In-process run() honors isolated tempDir and emits stderr only at threshold
  withTempDir((tmp) => {
    const env = { CLAUDE_SESSION_ID: 'sess-handoff-test', HANDOFF_THRESHOLD: '3', HANDOFF_INTERVAL: '2' };
    assert.deepEqual(suggestCompact.run('', { env, tempDir: tmp }), { exitCode: 0 });
    assert.deepEqual(suggestCompact.run('', { env, tempDir: tmp }), { exitCode: 0 });
    const third = suggestCompact.run('', { env, tempDir: tmp });
    assert.equal(third.exitCode, 0);
    assert.match(third.stderr, /\[PhaseHandoff\]/);
    assert.match(third.stderr, /handoff\.mjs/);
    assert.deepEqual(suggestCompact.run('', { env, tempDir: tmp }), { exitCode: 0 });
    const fifth = suggestCompact.run('', { env, tempDir: tmp });
    assert.equal(fifth.exitCode, 0);
    assert.match(fifth.stderr, /已累计 5 次编辑/);
  });
});

test('all 4 runtime global entries and context rules align on handoff.mjs and remove legacy weighted-count checkpoint', () => {
  const fourEntries = [
    'global-rules/CLAUDE.md',
    'global-rules/codex-AGENTS.md',
    'global-rules/antigravity-AGENTS.md',
    'global-rules/pi-AGENTS.md',
  ];
  for (const rel of fourEntries) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.match(text, /handoff\.mjs/, `${rel} must reference handoff.mjs`);
    assert.match(text, /Codex\/history\/handoffs/, `${rel} must reference Codex/history/handoffs`);
    assert.match(text, /context-checkpoint\.md/, `${rel} must reference context-checkpoint.md`);
  }

  // Antigravity entry must remain well below 24,000 bytes single-file truncation cap
  const agyBytes = Buffer.byteLength(readFileSync(join(REPO_ROOT, 'global-rules/antigravity-AGENTS.md'), 'utf8'), 'utf8');
  assert.ok(agyBytes < 24000, `antigravity-AGENTS.md (${agyBytes} bytes) must stay below 24000 bytes`);

  const checkpointDoc = readFileSync(join(REPO_ROOT, 'claude/rules-lib/context-checkpoint.md'), 'utf8');
  assert.match(checkpointDoc, /handoff\.mjs/);
  assert.match(checkpointDoc, /Codex\/history\/handoffs\//);
  assert.match(checkpointDoc, /Claude、Codex、Antigravity、Pi/);
  assert.doesNotMatch(checkpointDoc, /加权值 >= 25/);
  assert.doesNotMatch(checkpointDoc, /写入 `~\/\.claude\/history\/checkpoints\//);

  const guardDoc = readFileSync(join(REPO_ROOT, 'claude/rules/context-guard.md'), 'utf8');
  assert.match(guardDoc, /handoff\.mjs/);

  const indexDoc = readFileSync(join(REPO_ROOT, 'claude/rules-lib/_index.md'), 'utf8');
  assert.match(indexDoc, /handoff\.mjs/);
});
