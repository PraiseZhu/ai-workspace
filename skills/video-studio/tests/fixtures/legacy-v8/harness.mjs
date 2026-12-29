import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILLS_ROOT = resolve(HERE, '..', '..', '..', '..');

const TOOL_SCRIPTS = Object.freeze({
  'vs.mjs': (fixture) => fixture?.signing?.vsBin || join(SKILLS_ROOT, 'video-studio', 'scripts', 'vs.mjs'),
  vs: (fixture) => fixture?.signing?.vsBin || join(SKILLS_ROOT, 'video-studio', 'scripts', 'vs.mjs'),
  'roll.mjs': () => join(SKILLS_ROOT, 'film-roll', 'scripts', 'roll.mjs'),
  roll: () => join(SKILLS_ROOT, 'film-roll', 'scripts', 'roll.mjs'),
  'batch.mjs': () => join(SKILLS_ROOT, 'approve-exec', 'scripts', 'batch.mjs'),
  batch: () => join(SKILLS_ROOT, 'approve-exec', 'scripts', 'batch.mjs'),
  'board.mjs': () => join(SKILLS_ROOT, 'film-board', 'scripts', 'board.mjs'),
  board: () => join(SKILLS_ROOT, 'film-board', 'scripts', 'board.mjs'),
});

/**
 * Compute per-file SHA-256 snapshot of a directory tree.
 * Regular files map to 64-char hex SHA-256; symlinks map to "symlink:<target>".
 */
export function snapshot(dir, { ignore = null } = {}) {
  const root = resolve(dir);
  const out = {};
  const shouldIgnore = typeof ignore === 'function'
    ? ignore
    : ignore instanceof RegExp
      ? (rel) => ignore.test(rel)
      : () => false;

  const walk = (cur) => {
    const entries = readdirSync(cur).sort();
    for (const name of entries) {
      const full = join(cur, name);
      const rel = relative(root, full).split('\\').join('/');
      if (shouldIgnore(rel)) continue;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        out[rel] = `symlink:${readlinkSync(full)}`;
      } else if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
      }
    }
  };

  walk(root);
  return out;
}

export function diffSnapshots(before, after) {
  const changed = [];
  const added = [];
  const removed = [];
  let unchangedCount = 0;

  const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of [...allKeys].sort()) {
    const inBefore = Object.prototype.hasOwnProperty.call(before, key);
    const inAfter = Object.prototype.hasOwnProperty.call(after, key);
    if (!inBefore && inAfter) {
      added.push(key);
    } else if (inBefore && !inAfter) {
      removed.push(key);
    } else if (before[key] !== after[key]) {
      changed.push({ path: key, before: before[key], after: after[key] });
    } else {
      unchangedCount += 1;
    }
  }

  return {
    changed,
    added,
    removed,
    unchangedCount,
    identical: changed.length === 0 && added.length === 0 && removed.length === 0,
  };
}

function tryParseJson(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Run a video-studio / film-roll / approve-exec / film-board CLI subcommand against a fixture.
 *
 * @param {object} fixture - Return value of buildLegacyV8Fixture(tmpDir)
 * @param {string} command - 'vs.mjs' | 'vs' | 'roll.mjs' | 'roll' | 'batch.mjs' | 'batch' | 'board.mjs' | 'board'
 * @param {string[]} [args=[]] - CLI arguments passed to the script
 * @param {object} [options={}] - Optional overrides: { sign, env, cwd, timeoutMs, snapshotDir, input }
 */
export function runStep(fixture, command, args = [], options = {}) {
  const key = String(command || '').trim();
  const resolver = TOOL_SCRIPTS[key];
  if (!resolver) {
    throw new Error(
      `Unsupported harness command "${command}". Expected one of: ${Object.keys(TOOL_SCRIPTS).join(', ')}`,
    );
  }
  const scriptPath = resolver(fixture);
  const finalArgs = [...args];
  if (
    (key === 'batch' || key === 'batch.mjs') &&
    fixture?.fakeGh?.batchFixturePath &&
    !finalArgs.some((a) => a === '--gh-fixture' || String(a).startsWith('--gh-fixture='))
  ) {
    finalArgs.push('--gh-fixture', fixture.fakeGh.batchFixturePath);
  }
  const baseEnv = options.sign ? fixture.envSign : fixture.env;
  const env = options.env ? { ...baseEnv, ...options.env } : { ...baseEnv };
  const cwd = options.cwd || fixture.root;
  const snapTarget = options.snapshotDir || null;

  const before = snapTarget ? snapshot(snapTarget) : null;
  const startedAt = Date.now();
  const res = spawnSync(process.execPath, [scriptPath, ...finalArgs], {
    cwd,
    env,
    input: options.input,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const durationMs = Date.now() - startedAt;
  const after = snapTarget ? snapshot(snapTarget) : null;

  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  const status = res.error ? -1 : (res.status ?? -1);

  return {
    command: key,
    script: scriptPath,
    args: finalArgs,
    status,
    ok: !res.error && status === 0,
    stdout,
    stderr,
    json: tryParseJson(stdout),
    error: res.error ? res.error.message : null,
    durationMs,
    ...(snapTarget ? { before, after, diff: diffSnapshots(before, after) } : {}),
  };
}
