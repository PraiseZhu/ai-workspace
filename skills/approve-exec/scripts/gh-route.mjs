#!/usr/bin/env node
import { isMain } from './lib/common.mjs';
import { appendFileSync, mkdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { APP_CONFIG, DEFAULT_OWNER, appReadPermissions, getInstallationToken } from './lib/app-token.mjs';
import { classifyGhArgs, ownerRepo, fallbackApps } from './lib/gh-classify.mjs';
import { ghEnvFor, personalGhEnv, selectAppForOwner } from './lib/github.mjs';

const CATEGORY_PERMISSIONS = Object.freeze({
  actions: Object.freeze({ actions: 'read', metadata: 'read' }),
  checks: Object.freeze({ checks: 'read', statuses: 'read', pull_requests: 'read', metadata: 'read' }),
});

// 权限裁剪只用于读操作。写操作要由 App 按写权限签发，套用只读分类会让写请求失败。
function permissionsForClassification(classification) {
  if (classification.write) return undefined;
  return CATEGORY_PERMISSIONS[classification.category];
}

const routeDir = (env = process.env) => env.GH_ROUTE_STATE_DIR || join(env.HOME || homedir(), '.claude', 'state', 'gh-route');
const today = () => new Date().toISOString().slice(0, 10);

function writeRouteLog(route, args, owner, env = process.env) {
  const dir = routeDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entry = { time: new Date().toISOString(), app: route.app, category: route.category, reason: route.reason, owner, repo: ownerRepo(args, { env }), host: env.HOSTNAME || env.COMPUTERNAME || hostname() };
  appendFileSync(join(dir, `route-${today()}.jsonl`), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

// 写操作降级到备选 App 时必须保留 write 标志。只有缺安装或权限才换 App，其他签发错误直接上抛。
// 自动路由无法确定 owner 或候选 App 全部不可用时才走个人兜底，清除 App 环境以免沿用错误身份。
// 明确要求个人身份的命令直接走个人环境，不经过 App 选择。
export function routeCommand(args, { env = process.env, cwd = process.cwd(), getToken = getInstallationToken } = {}) {
  const classification = classifyGhArgs(args);
  const repo = ownerRepo(args, { env, cwd });
  const owner = repo.split('/')[0] || env.APPROVE_EXEC_OWNER || null;
  if (!owner) {
    process.stderr.write('personal_fallback: unknown_owner\n');
    return { ...classification, app: 'personal', reason: 'owner_unresolved', personal: true, owner: null, env: personalGhEnv(env) };
  }
  if (classification.personal) return { ...classification, owner, env: personalGhEnv(env) };
  const permissions = permissionsForClassification(classification);
  const selectOptions = { app: classification.app, repository: repo, write: classification.write, env, getToken };
  if (permissions) selectOptions.permissions = permissions;
  const selected = selectAppForOwner(owner, selectOptions);
  if (!selected.app) {
    process.stderr.write(`personal_fallback: ${owner}\n`);
    return { ...classification, app: 'personal', reason: `personal_fallback:${owner}`, personal: true, owner, env: personalGhEnv(env) };
  }
  return { ...classification, app: selected.app, owner, token: selected.token, env: ghEnvFor(owner, { app: selected.app, token: selected.token, write: classification.write, env, fallback: false }) };
}

export function classify(args) {
  const result = classifyGhArgs(args);
  return `${result.app} ${result.category} ${result.reason}`;
}

function parseAfterDash(args) {
  const index = args.indexOf('--');
  return index < 0 ? args : args.slice(index + 1);
}

export function execute(args, { env = process.env, spawn = spawnSync, getToken = getInstallationToken } = {}) {
  let explicitApp = null;
  const filtered = [...args];
  const appIndex = filtered.indexOf('--app');
  if (appIndex >= 0) {
    explicitApp = filtered[appIndex + 1];
    filtered.splice(appIndex, 2);
  }
  const ghArgs = parseAfterDash(filtered);
  const classification = classifyGhArgs(ghArgs);
  if (explicitApp && classification.personal && explicitApp !== 'personal') {
    process.stderr.write('身份动作不能指定 GitHub App\n');
    return 2;
  }
  const route = explicitApp
    ? (explicitApp === 'personal'
      ? { ...classification, app: 'personal', personal: true, owner: ownerRepo(ghArgs).split('/')[0] || DEFAULT_OWNER, env: personalGhEnv(env) }
      : (() => {
        const repo = ownerRepo(ghArgs, { env });
        const owner = repo.split('/')[0];
        if (!owner) return { ...classification, app: 'personal', personal: true, owner: null, reason: 'owner_unresolved', env: personalGhEnv(env) };
        const permissions = permissionsForClassification(classification);
        const selectOptions = { app: explicitApp, repository: repo, write: classification.write, env, getToken };
        if (permissions) selectOptions.permissions = permissions;
        const selected = selectAppForOwner(owner, selectOptions);
        if (!selected.app) throw new Error(`没有可用的 GitHub App：${owner}`);
        return { ...classification, app: selected.app, personal: false, owner, token: selected.token, env: ghEnvFor(owner, { app: selected.app, token: selected.token, write: classification.write, env, fallback: false }) };
      })())
    : routeCommand(ghArgs, { env, getToken });
  writeRouteLog(route, ghArgs, route.owner || env.APPROVE_EXEC_OWNER || DEFAULT_OWNER, env);
  const childEnv = route.personal ? personalGhEnv(env) : route.env;
  if (spawn === spawnSync) {
    const result = spawn('gh', ghArgs, { env: childEnv, stdio: 'inherit' });
    if (result.error) throw result.error;
    return result.status ?? 1;
  }
  return spawn('gh', ghArgs, { env: childEnv, stdio: 'inherit' });
}

export function parseTokenArgs(args) {
  let app = null;
  let owner = null;
  let repo = '';
  let write = false;
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === '--write') {
      write = true;
    } else if (arg === '--app' || arg === '--owner' || arg === '--repo') {
      const value = args[i + 1];
      if (!value || String(value).startsWith('--')) throw new Error(`参数 ${arg} 缺少值`);
      i += 1;
      if (arg === '--app') app = String(value);
      else if (arg === '--owner') owner = String(value);
      else repo = String(value);
    } else if (arg.startsWith('--app=')) {
      app = arg.slice(6);
    } else if (arg.startsWith('--owner=')) {
      owner = arg.slice(8);
    } else if (arg.startsWith('--repo=')) {
      repo = arg.slice(7);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (repo && !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error(`--repo 格式无效：${repo}`);
  if (!owner && repo) owner = repo.split('/')[0];
  if (owner && repo && repo.split('/')[0].toLowerCase() !== owner.toLowerCase()) {
    throw new Error(`--owner (${owner}) 与 --repo (${repo}) 不一致`);
  }
  if (!app) throw new Error('token 子命令缺少 --app');
  if (!owner) throw new Error('token 子命令缺少 --owner');
  return { app, owner, repo, write };
}

export function token(app, owner, options = {}) {
  const {
    write = false,
    repo = '',
    repository = repo,
    env = process.env,
    getToken = getInstallationToken,
    ...rest
  } = options;
  if (repository) {
    const selected = selectAppForOwner(owner, { ...rest, app, repository, write, env, getToken });
    if (!selected.app || !selected.token) {
      throw new Error(`没有可用于 ${repository} 的 GitHub App（owner ${owner}）`);
    }
    return selected.token;
  }
  return getToken(owner, { ...rest, app, write, env });
}

export function quota({ env = process.env, owners = ['PraiseZhu', 'xindong'], request = null, getToken = getInstallationToken } = {}) {
  const rows = [];
  for (const app of Object.keys(APP_CONFIG)) {
    const permissions = appReadPermissions(app);
    for (const owner of owners) {
      try {
        const appToken = getToken(owner, { app, permissions, env });
        const response = request ? request({ app, owner, token: appToken }) : JSON.parse(execFileSync('gh', ['api', 'rate_limit'], { env: ghEnvFor(owner, { app, token: appToken, env }), encoding: 'utf8' }));
        const core = response?.resources?.core ?? response?.rate ?? {};
        rows.push({ app, owner, used: Number(core.limit ?? 0) - Number(core.remaining ?? 0), limit: Number(core.limit ?? 0), graphql: response?.resources?.graphql ? { used: Number(response.resources.graphql.limit ?? 0) - Number(response.resources.graphql.remaining ?? 0), limit: Number(response.resources.graphql.limit ?? 0) } : null });
      } catch (error) {
        rows.push({ app, owner, error: error.message });
      }
    }
  }
  return rows;
}

export function main(argv = process.argv.slice(2), { env = process.env, getToken = getInstallationToken, stdout = process.stdout, stderr = process.stderr, spawn = spawnSync, request = null } = {}) {
  const [command, ...args] = argv;
  try {
    if (command === 'classify') { stdout.write(`${classify(parseAfterDash(args))}\n`); return 0; }
    if (command === 'token') {
      const parsed = parseTokenArgs(args);
      const tokenOptions = { env, getToken };
      if (parsed.write) tokenOptions.write = true;
      if (parsed.repo) tokenOptions.repository = parsed.repo;
      stdout.write(`${token(parsed.app, parsed.owner, tokenOptions)}\n`);
      return 0;
    }
    if (command === 'exec') return execute(args, { env, spawn, getToken });
    if (command === 'quota') { stdout.write(`${JSON.stringify(quota({ env, request, getToken }))}\n`); return 0; }
    stderr.write('用法：gh-route.mjs classify|token|exec|quota\n');
    return 2;
  } catch (error) {
    stderr.write(`gh-route: ${error.message}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = main();
