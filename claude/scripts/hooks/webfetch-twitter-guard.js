'use strict';

/**
 * PreToolUse hook: webfetch-twitter-guard.js
 *
 * Blocks WebFetch for x.com / twitter.com URLs.
 * Steers Claude to use x-dl CLI (video) or tweet skill (content) instead.
 */

const MAX_STDIN = 512 * 1024;
let raw = '';

// Match Twitter ecosystem hostnames (with or without www., no substring false-positives)
// 包含主站、媒体 CDN、短链、视频 CDN、镜像站 — 防止 Claude deny 后 fallback 到这些域名
const TWITTER_HOST_RE = /(?:^|\.)(?:x\.com|twitter\.com|twimg\.com|t\.co|nitter\.net)$/i;

function parseInput(s) {
  try { return JSON.parse(s); } catch { return {}; }
}

function extractHost(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { if (raw.length < MAX_STDIN) raw += c; });
process.stdin.on('end', () => {
  const input = parseInput(raw);
  const url = input?.tool_input?.url || '';
  if (!url) return;

  const host = extractHost(url);
  if (!TWITTER_HOST_RE.test(host)) return;

  const reason =
    '[WebFetchTwitterGuard] WebFetch 禁止访问 Twitter 生态域名（x.com / twitter.com / twimg.com / t.co / nitter.net）。\n' +
    '\n' +
    '替代方案：\n' +
    '  - 视频下载 → x-dl <URL>（工作区 bin/ 下的 CLI）\n' +
    '  - 推文内容 → 使用 tweet skill\n' +
    '\n' +
    '参考：~/.claude/rules-lib/agent-dispatch-detail.md「X / Twitter 工具」';

  process.stderr.write(reason + '\n');
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
});
