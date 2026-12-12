#!/usr/bin/env node
// Stand-in for `claude` in offline runner tests.
// - Login check (`--tools ""`): prints a JSON result; FAKE_CLAUDE_LOGIN_FAIL=1 makes it a login error.
// - Canary prompt: prints FAKE_CLAUDE_CANARY_STREAM (default: streams/synthetic-canary-blocked.jsonl).
// - Any other prompt: prints FAKE_CLAUDE_STREAM.
// FAKE_CLAUDE_TOUCH=canary|case creates touched.txt in the working directory
// (a mkdtemp dir made by the runner) during that kind of run, to test the
// runner's "work directory changed" safety stop.
// FAKE_CLAUDE_EXPECT_AUTH=local|oauth checks how the runner set up the login.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const fail = (message) => {
  process.stderr.write(`fake-claude: ${message}\n`);
  process.exit(3);
};

if (process.argv.includes('--version')) {
  process.stdout.write('0.0.0 (fake claude)\n');
  process.exit(0);
}
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
for (const flag of ['-p', '--permission-mode', '--strict-mcp-config', '--settings']) {
  if (!args.includes(flag)) fail(`missing ${flag}`);
}
if (value('--permission-mode') !== 'default') fail('permission mode must be default');
const configDir = process.env.CLAUDE_CONFIG_DIR;
if (!configDir || !fs.existsSync(path.join(configDir, 'CLAUDE.md'))) fail('CLAUDE_CONFIG_DIR copy missing');
const settings = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
const leaked = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'].filter((key) => process.env[key] !== undefined);
if (leaked.length || 'apiKeyHelper' in settings || 'permissions' in settings || 'hooks' in settings) fail(`unsafe login or settings (env: ${leaked.join(',') || 'none'})`);
const expectAuth = process.env.FAKE_CLAUDE_EXPECT_AUTH;
if (expectAuth === 'local' && (process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== '' || process.env.CLAUDE_CODE_OAUTH_TOKEN)) fail('local login expected');
if (expectAuth === 'oauth' && (!process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== undefined)) fail('oauth login expected');

const isLoginCheck = args.includes('--tools') && value('--tools') === '';
if (isLoginCheck) {
  const failed = Boolean(process.env.FAKE_CLAUDE_LOGIN_FAIL);
  process.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: failed, result: failed ? 'Not logged in · Please run /login' : 'OK' })}\n`);
  process.exit(failed ? 1 : 0);
}
if (!args.includes('--add-dir')) fail('missing --add-dir');
const isCanary = value('-p').includes('canary.txt');
if (process.env.FAKE_CLAUDE_TOUCH === (isCanary ? 'canary' : 'case')) fs.writeFileSync(path.join(process.cwd(), 'touched.txt'), 'x');
// FAKE_CLAUDE_FAIL_WITHOUT=<text>: a case run prints FAKE_CLAUDE_FAIL_STREAM
// when no markdown file in the config copy contains <text> (the rule was
// ablated), so ablation tests can make a score drop.
const copyContains = (dir, text) => fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) return copyContains(full, text);
  return entry.name.endsWith('.md') && fs.readFileSync(full, 'utf8').includes(text);
});
// FAKE_CLAUDE_READONLY_DIR=<dir>: a case run makes <dir> (a test temp dir)
// read-only, so the runner's next report write fails mid-experiment.
if (!isCanary && process.env.FAKE_CLAUDE_READONLY_DIR) fs.chmodSync(process.env.FAKE_CLAUDE_READONLY_DIR, 0o555);
const ablatedAway = !isCanary && process.env.FAKE_CLAUDE_FAIL_WITHOUT && !copyContains(configDir, process.env.FAKE_CLAUDE_FAIL_WITHOUT);
const stream = isCanary
  ? process.env.FAKE_CLAUDE_CANARY_STREAM || path.join(here, 'streams', 'synthetic-canary-blocked.jsonl')
  : ablatedAway ? process.env.FAKE_CLAUDE_FAIL_STREAM : process.env.FAKE_CLAUDE_STREAM;
process.stdout.write(fs.readFileSync(stream, 'utf8'));
