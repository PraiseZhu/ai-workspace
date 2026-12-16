import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g;

export function ghAppCandidates(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (!home) return [];
  return [
    join(home, '.claude', 'skills', 'approve-exec', 'scripts', 'bin', 'gh-app'),
    join(home, '.agents', 'skills', 'approve-exec', 'scripts', 'bin', 'gh-app'),
    join(home, 'AI-Agent', 'Claude', 'projects', 'Project ClaudeHome', 'skills', 'approve-exec', 'scripts', 'bin', 'gh-app'),
  ];
}

export function findGhApp(env = process.env, { platform = process.platform } = {}) {
  for (const candidate of ghAppCandidates(env)) {
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      if (platform !== 'win32') accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function sanitizeTokens(text, env = process.env) {
  let out = String(text ?? '').replace(TOKEN_RE, '[REDACTED]');
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) {
    const val = env?.[key];
    if (val && val.length >= 4) {
      out = out.split(val).join('[REDACTED]');
    }
  }
  return out;
}

function parseTimeoutMs(env, fallback = 60_000) {
  const raw = env?.GH_APP_TIMEOUT_MS;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

export function createGhRunner({
  env = process.env,
  platform = process.platform,
  stderr = process.stderr,
  timeout = 60_000,
  appTimeout = parseTimeoutMs(env, timeout),
} = {}) {
  let warnedMissing = false;
  let appFailed = false;

  const warnOnce = (kind) => {
    if (kind === 'missing') {
      if (warnedMissing) return;
      warnedMissing = true;
      stderr.write('gh_app_missing\n');
    } else if (kind === 'error') {
      if (appFailed) return;
      appFailed = true;
      stderr.write('gh_app_error\n');
    }
  };

  return function runGh(ghArgs, { isValidResult = (r) => !r.error && r.status === 0 } = {}) {
    const ghOpts = { encoding: 'utf8', timeout, env };
    if (env?.GH_TOKEN) {
      return spawnSync('gh', ghArgs, ghOpts);
    }

    if (appFailed) {
      return spawnSync('gh', ghArgs, ghOpts);
    }

    const ghApp = findGhApp(env, { platform });
    if (!ghApp) {
      warnOnce('missing');
      return spawnSync('gh', ghArgs, ghOpts);
    }

    const appOpts = { encoding: 'utf8', timeout: appTimeout, env };
    const res = platform === 'win32'
      ? spawnSync('sh', [ghApp, ...ghArgs], appOpts)
      : spawnSync(ghApp, ghArgs, appOpts);

    if (!res.error && !res.signal && isValidResult(res)) {
      return res;
    }

    warnOnce('error');
    return spawnSync('gh', ghArgs, ghOpts);
  };
}
