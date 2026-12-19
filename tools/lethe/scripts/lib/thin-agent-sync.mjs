#!/usr/bin/env node
// Linux 云主机薄代理同步器与安全执行前缀构造器：
//   - 按内容 SHA-256 增量同步 tools/lethe/scripts/ 到远端 /home/<serviceUser>/.local/share/lethe/scripts；
//   - 所有远端命令严格通过 serviceUser（绝不以 root 写用户文件）与可选 lowPriority（nice -n 19 ionice -c 3）包装；
//   - 动态探测满足 Node >= 22 且支持内置 SQLite 的 node 二进制，自动跳过系统老旧 Node（如 v18）。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildNodeSqliteProbeExpr } from './sqlite-readonly.mjs';

export const DEFAULT_THIN_AGENT_REL_DIR = '.local/share/lethe';

const SERVICE_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const SAFE_POSIX_DIR_RE = /^\/[\w./-]+$/;
const SAFE_SCRIPT_NAME_RE = /^[\w.-]+(?:\/[\w.-]+)*$/;
const SSH_COMMON_ARGS = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=5',
  '-o', 'ServerAliveInterval=10',
  '-o', 'ServerAliveCountMax=2',
];
const DEFAULT_NODE_CANDIDATES = [
  '$HOME/.config/CindyGlobal/remote-desktop-service/state/node',
  '$HOME/.config/Cindy/remote-desktop-service/state/node',
  '/usr/local/bin/node',
  '/usr/bin/node',
];

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function shQuoteNodeCandidate(candidate) {
  const str = String(candidate);
  if (str.startsWith('$HOME/')) {
    const rest = str.slice('$HOME/'.length).replace(/(["\\$`])/g, '\\$1');
    return `"$HOME/${rest}"`;
  }
  if (str.startsWith('~/')) {
    const rest = str.slice('~/'.length).replace(/(["\\$`])/g, '\\$1');
    return `"$HOME/${rest}"`;
  }
  return shQuote(str);
}

export function validateServiceUser(user) {
  if (typeof user !== 'string' || !SERVICE_USER_RE.test(user)) {
    throw new Error(`非法的 Linux serviceUser: ${JSON.stringify(user)}`);
  }
  return user;
}

export function remoteThinAgentDir(dev) {
  if (dev?.serviceUser !== undefined && dev?.serviceUser !== null && dev?.serviceUser !== '') {
    validateServiceUser(dev.serviceUser);
  }
  if (typeof dev?.thinAgentDir === 'string' && dev.thinAgentDir.trim()) {
    const dir = dev.thinAgentDir.trim().replace(/\/+$/, '');
    if (!SAFE_POSIX_DIR_RE.test(dir) || dir.split('/').includes('..')) {
      throw new Error(`非法的 thinAgentDir: ${JSON.stringify(dev.thinAgentDir)}`);
    }
    return dir;
  }
  const user = validateServiceUser(dev?.serviceUser);
  return `/home/${user}/${DEFAULT_THIN_AGENT_REL_DIR}`;
}

export function remoteThinScriptPath(dev, scriptName) {
  if (typeof scriptName !== 'string' || !SAFE_SCRIPT_NAME_RE.test(scriptName) || scriptName.split('/').includes('..')) {
    throw new Error(`非法的 scriptName: ${JSON.stringify(scriptName)}`);
  }
  return `${remoteThinAgentDir(dev)}/scripts/${scriptName}`;
}

function shouldSkipDigestEntry(name) {
  return name === '.DS_Store' || name.endsWith('.tmp') || name.endsWith('.partial');
}

export function computeScriptsDigest(scriptsDir) {
  const root = resolve(scriptsDir);
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (shouldSkipDigestEntry(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(root, full).replace(/\\/g, '/');
        files.push({ rel, full });
      }
    }
  };
  walk(root);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash('sha256');
  for (const { rel, full } of files) {
    hash.update(rel, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(readFileSync(full));
  }
  return hash.digest('hex');
}

export function buildLinuxExecPrefix(dev = {}) {
  const hasUser = dev?.serviceUser !== undefined && dev?.serviceUser !== null && dev?.serviceUser !== '';
  const user = hasUser ? validateServiceUser(dev.serviceUser) : null;
  const lowPriority = dev?.lowPriority === true;

  const shellWrap = (innerCmd) => {
    const quotedInner = shQuote(innerCmd);
    const lpInit = lowPriority
      ? 'if command -v ionice >/dev/null 2>&1 && ionice -c 3 true </dev/null >/dev/null 2>&1; then LP="nice -n 19 ionice -c 3"; else LP="nice -n 19"; fi; '
      : '';
    if (user) {
      const lpToken = lowPriority ? '$LP ' : '';
      return `${lpInit}if [ "$(id -un)" = ${shQuote(user)} ]; then env HOME="/home/${user}" XDG_CONFIG_HOME="/home/${user}/.config" ${lpToken}sh -c ${quotedInner}; else ${lpToken}sudo -n -u ${shQuote(user)} env HOME="/home/${user}" XDG_CONFIG_HOME="/home/${user}/.config" sh -c ${quotedInner}; fi`;
    }
    if (lowPriority) {
      return `${lpInit}$LP sh -c ${quotedInner}`;
    }
    return `sh -c ${quotedInner}`;
  };

  return { shellWrap };
}

export function buildNodeResolverSnippet(candidates = []) {
  const probeExpr = buildNodeSqliteProbeExpr();
  const seen = new Set();
  const ordered = [];
  for (const item of [...(Array.isArray(candidates) ? candidates : []), ...DEFAULT_NODE_CANDIDATES]) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const trimmed = item.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    ordered.push(trimmed);
  }
  const candArgs = [...ordered.map(shQuoteNodeCandidate), '"$(command -v node 2>/dev/null || true)"'].join(' ');
  return [
    'LETHE_NODE=""',
    `for cand in ${candArgs}; do`,
    `  if [ -n "$cand" ] && [ -x "$cand" ] && "$cand" -e ${shQuote(probeExpr)} </dev/null >/dev/null 2>&1; then LETHE_NODE="$cand"; break; fi`,
    'done',
    'if [ -z "$LETHE_NODE" ]; then printf \'%s\\n\' "lethe: no Node >= 22 with SQLite support found" >&2; exit 127; fi',
  ].join('\n');
}

function defaultRunAsync(cmd, args, { timeout = 30_000, input, env } = {}) {
  return new Promise((resolvePromise) => {
    const usePipe = input !== undefined;
    const child = spawn(cmd, args, {
      env: env ? { ...process.env, ...env } : process.env,
      stdio: [usePipe ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeout);
    const finish = (ok, status, errText = stderr) => {
      clearTimeout(timer);
      resolvePromise({ ok, status, stdout, stderr: errText, timedOut });
    };
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => finish(false, -1, `${stderr}\n${err.message}`.trim()));
    child.on('close', (code) => finish(!timedOut && code === 0, code ?? -1));
    if (usePipe) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function defaultPackScriptsTar(scriptsDir, timeout) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      'tar',
      ['--exclude=.DS_Store', '--exclude=*.tmp', '--exclude=*.partial', '-cf', '-', '-C', scriptsDir, '.'],
      {
        env: { ...process.env, COPYFILE_DISABLE: '1', COPY_EXTENDED_ATTRIBUTES_DISABLE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const chunks = [];
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeout);
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(new Error(`tar 打包失败: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!timedOut && code === 0) resolvePromise(Buffer.concat(chunks));
      else rejectPromise(new Error(`tar 打包失败 (exit=${code}): ${stderr.trim().slice(0, 160)}`));
    });
  });
}

async function runSshWithFallback(hosts, remoteCmd, { runAsyncFn, timeout, input }) {
  let last = null;
  let chosenHost = hosts[0];
  for (const host of hosts) {
    chosenHost = host;
    const res = await runAsyncFn('ssh', [...SSH_COMMON_ARGS, host, remoteCmd], { timeout, input });
    if (res.ok || !/Could not resolve hostname/i.test(String(res.stderr || ''))) {
      return { res, host };
    }
    last = res;
  }
  return { res: last || { ok: false, status: -1, stdout: '', stderr: 'no ssh host' }, host: chosenHost };
}

export async function syncThinAgent(dev, {
  scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  runAsyncFn = defaultRunAsync,
  packTarFn = defaultPackScriptsTar,
  timeout = 30_000,
  dryRun = false,
} = {}) {
  const remoteDir = remoteThinAgentDir(dev);
  const digest = computeScriptsDigest(scriptsDir);
  const hosts = [dev?.sshHost, dev?.sshHostAlt].filter(Boolean);

  if (dryRun) {
    return { ok: true, synced: false, dryRun: true, digest, remoteDir, host: hosts[0] || null };
  }
  if (hosts.length === 0) {
    return { ok: false, synced: false, digest, remoteDir, host: null, error: 'missing sshHost' };
  }

  const { shellWrap } = buildLinuxExecPrefix(dev);
  const checkInner = `if [ -f ${shQuote(`${remoteDir}/.sha256`)} ] && [ -f ${shQuote(`${remoteDir}/scripts/lethe-agent.mjs`)} ]; then cat ${shQuote(`${remoteDir}/.sha256`)}; fi`;
  const { res: checkRes, host } = await runSshWithFallback(hosts, shellWrap(checkInner), { runAsyncFn, timeout });
  if (!checkRes.ok) {
    return {
      ok: false,
      synced: false,
      digest,
      remoteDir,
      host,
      error: String(checkRes.stderr || (checkRes.timedOut ? 'timeout' : `exit=${checkRes.status}`)).trim().slice(0, 200),
    };
  }
  if (String(checkRes.stdout || '').trim() === digest) {
    return { ok: true, synced: false, digest, remoteDir, host };
  }

  let tarBuf;
  try {
    tarBuf = await packTarFn(scriptsDir, timeout);
  } catch (err) {
    return { ok: false, synced: false, digest, remoteDir, host, error: String(err.message || err).slice(0, 200) };
  }

  const suffix = `${process.pid}-${Date.now()}`;
  const stageDir = `${remoteDir}/.stage-${suffix}`;
  const prevDir = `${remoteDir}/.prev-${suffix}`;
  const digestTmp = `${remoteDir}/.sha256.tmp-${suffix}`;
  const uploadInner = [
    'set -eu',
    'umask 077',
    `mkdir -p ${shQuote(remoteDir)}`,
    `cleanup() { rm -rf ${shQuote(stageDir)} ${shQuote(digestTmp)}; }`,
    'trap cleanup EXIT',
    `rm -rf ${shQuote(stageDir)} ${shQuote(prevDir)} ${shQuote(digestTmp)}`,
    `mkdir -p ${shQuote(stageDir)}`,
    `tar -xf - -C ${shQuote(stageDir)}`,
    `test -f ${shQuote(`${stageDir}/lethe-agent.mjs`)}`,
    `if [ -d ${shQuote(`${remoteDir}/scripts`)} ]; then mv ${shQuote(`${remoteDir}/scripts`)} ${shQuote(prevDir)}; fi`,
    `mv ${shQuote(stageDir)} ${shQuote(`${remoteDir}/scripts`)}`,
    `rm -rf ${shQuote(prevDir)}`,
    `printf '%s\\n' ${shQuote(digest)} > ${shQuote(digestTmp)}`,
    `mv -f ${shQuote(digestTmp)} ${shQuote(`${remoteDir}/.sha256`)}`,
  ].join('\n');

  const uploadRes = await runAsyncFn('ssh', [...SSH_COMMON_ARGS, host, shellWrap(uploadInner)], {
    timeout,
    input: tarBuf,
  });
  if (!uploadRes.ok) {
    // 远端传输中断时再做一次兜底清理，确保不留 .stage-* 临时目录
    const cleanInner = `rm -rf ${shQuote(stageDir)} ${shQuote(digestTmp)}`;
    await runAsyncFn('ssh', [...SSH_COMMON_ARGS, host, shellWrap(cleanInner)], { timeout: Math.min(timeout, 10_000) }).catch(() => {});
    return {
      ok: false,
      synced: false,
      digest,
      remoteDir,
      host,
      error: String(uploadRes.stderr || (uploadRes.timedOut ? 'timeout' : `exit=${uploadRes.status}`)).trim().slice(0, 200),
    };
  }
  return { ok: true, synced: true, digest, remoteDir, host };
}

async function main() {
  const argv = process.argv.slice(2);
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null;
  };
  const defaultCfg = resolve(dirname(fileURLToPath(import.meta.url)), '../../config/fleet-sweeper.config.json');
  const configPath = getArg('--config') || defaultCfg;
  const onlyRaw = getArg('--only');
  const dryRun = argv.includes('--dry-run');
  const onlySet = onlyRaw ? new Set(onlyRaw.split(',').map((s) => s.trim()).filter(Boolean)) : null;

  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const devices = (config.workstations || []).filter((d) => (
    d && d.os === 'linux' && d.profile !== 'workstation' && (!onlySet || onlySet.has(d.id))
  ));

  let allOk = true;
  for (const dev of devices) {
    const res = await syncThinAgent(dev, { scriptsDir, dryRun });
    const status = !res.ok ? 'ERROR' : (dryRun ? 'DRY_RUN' : (res.synced ? 'SYNCED' : 'UP_TO_DATE'));
    const detail = res.ok ? `${res.host}:${res.remoteDir}` : (res.error || 'failed');
    process.stdout.write(`THIN_SYNC|${dev.id}|${status}|${String(res.digest || '').slice(0, 8)}|${detail}\n`);
    if (!res.ok) allOk = false;
  }
  if (!allOk) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`${err.message || err}\n`);
    process.exit(1);
  });
}
