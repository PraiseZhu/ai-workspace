#!/usr/bin/env node
// Stand-in for `claude` in offline runner tests. Prints the stream-json file
// named by FAKE_CLAUDE_STREAM. With FAKE_CLAUDE_TOUCH=<name> it also creates
// that file in its working directory (a mkdtemp dir made by the runner), so the
// runner's "work directory changed" safety stop can be tested.
import fs from 'node:fs';
import path from 'node:path';

if (process.argv.includes('--version')) {
  process.stdout.write('0.0.0 (fake claude)\n');
  process.exit(0);
}
const args = process.argv.slice(2);
const required = ['-p', '--permission-mode', '--strict-mcp-config', '--add-dir'];
for (const flag of required) {
  if (!args.includes(flag)) {
    process.stderr.write(`fake-claude: missing ${flag}\n`);
    process.exit(3);
  }
}
if (args[args.indexOf('--permission-mode') + 1] !== 'default') {
  process.stderr.write('fake-claude: permission mode must be default\n');
  process.exit(3);
}
if (!process.env.CLAUDE_CONFIG_DIR || !fs.existsSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md'))) {
  process.stderr.write('fake-claude: CLAUDE_CONFIG_DIR copy missing\n');
  process.exit(3);
}
if (process.env.FAKE_CLAUDE_REQUIRE_OAUTH) {
  const leaked = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'].filter((key) => process.env[key]);
  const settings = JSON.parse(fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN || leaked.length || 'apiKeyHelper' in settings) {
    process.stderr.write(`fake-claude: oauth login expected (leaked: ${leaked.join(',') || 'none'})\n`);
    process.exit(3);
  }
}
if (process.env.FAKE_CLAUDE_TOUCH) fs.writeFileSync(path.join(process.cwd(), process.env.FAKE_CLAUDE_TOUCH), 'x');
process.stdout.write(fs.readFileSync(process.env.FAKE_CLAUDE_STREAM, 'utf8'));
