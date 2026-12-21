// @ts-check
import { execFileSync } from 'node:child_process';
import { FALLBACK_APPS } from './app-token.mjs';

const PERSONAL = 'personal';
const APP = Object.freeze({ issue: 'PraiseTriage', prRead: 'Praise Reviewer', prWrite: 'PraiseDEVIN', checks: 'PraiseDEVIN', actions: 'Praise QA', read: 'PraiseDEVIN' });

function apiPath(args) {
  const index = args.indexOf('api');
  if (index < 0) return '';
  const valueOptions = new Set(['-X','--method','-f','-F','--field','--raw-field','--input','--hostname','--header','-H','--preview','-p','--cache','-q','--jq','-t','--template']);
  const booleanOptions = new Set(['--paginate','--slurp','--include','--silent','--verbose','-i']);
  for (let i = index + 1; i < args.length; i++) {
    const value = String(args[i]);
    if (/^-X[A-Za-z]+$/.test(value) || /^--method=/.test(value)) continue;
    if (valueOptions.has(value)) { i += 1; continue; }
    if (booleanOptions.has(value)) continue;
    if (value.startsWith('-')) {
      if (value.includes('=')) continue;
      return null;
    }
    return value
      .replace(/^https?:\/\/(?:api\.)?github\.com\//i, '')
      .replace(/^\/+/, '')
      .replace(/[?#].*$/, '')
      .replace(/\/+$/, '');
  }
  return '';
}

function hasFlag(args, ...flags) {
  return args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
}

function hasValue(args, value) { return args.some((arg) => String(arg).toLowerCase().includes(value.toLowerCase())); }

function hasMe(args) { return args.some((arg) => /(^|[\s:@=])@me(?:$|[\s,])/i.test(String(arg))); }
function hasViewerField(args) {
  const fieldFlags = new Set(['--json', '--jq', '-q', '--template']);
  return args.some((arg, i) => {
    const text = String(arg);
    if (fieldFlags.has(text)) return /\bviewer[A-Za-z0-9_]*/i.test(String(args[i + 1] ?? ''));
    const equal = text.match(/^(--json|--jq|-q|--template)=(.*)$/i);
    return Boolean(equal && /\bviewer[A-Za-z0-9_]*/i.test(equal[2]));
  });
}

function methodOf(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === '-X' || arg === '--method') return String(args[i + 1] ?? 'GET').toUpperCase();
    if (arg.startsWith('-X') && arg.length > 2) return arg.slice(2).toUpperCase();
    if (arg.startsWith('--method=')) return arg.slice('--method='.length).toUpperCase();
  }
  return 'GET';
}

function graphqlQuery(args) {
  if (args.some((arg, i) => String(arg) === '--input' || String(arg).startsWith('--input=') || /^(?:-f|-F|--field|--raw-field)(?:=)?query=@(?:-|[^\s]+)/i.test(String(arg)) || String(arg) === 'query=@-' || /^(?:-f|-F|--field|--raw-field)$/i.test(String(arg)) && /^query=@(?:-|[^\s]+)/i.test(String(args[i + 1] ?? '')))) return null;
  const values = [];
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (/^(?:-f|-F|--field|--raw-field)=query=@/i.test(arg)) return null;
    if (/^(?:-f|-F|--field|--raw-field)=query=/i.test(arg)) values.push(arg.slice(arg.indexOf('=query=') + 7));
    else if (/^(?:-f|-F|--field|--raw-field)$/i.test(arg) && /^query=/i.test(String(args[i + 1] ?? ''))) values.push(String(args[i + 1]).slice(6));
  }
  return values.join('\n');
}

function commandParts(args) {
  const valueOptions = new Set(['--repo','-R','--hostname','--header','-H','--preview']);
  let i = 0;
  while (i < args.length && String(args[i]).startsWith('-')) {
    const arg = String(args[i]);
    i += 1;
    if (valueOptions.has(arg) && i < args.length) i += 1;
  }
  const command = String(args[i] ?? '');
  i += 1;
  while (i < args.length && String(args[i]).startsWith('-')) {
    const arg = String(args[i]);
    i += 1;
    if (valueOptions.has(arg) && i < args.length) i += 1;
  }
  return { command, sub: String(args[i] ?? '') };
}

export function classifyGhArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return { app: PERSONAL, category: 'unknown', reason: 'empty_command', personal: true };
  const { command, sub } = commandParts(args);
  if (hasMe(args) || hasViewerField(args)) return { app: PERSONAL, category: 'identity', reason: 'caller_identity_field', personal: true, write: false };
  if (command === 'auth' || command === 'secret' || command === 'variable' || (command === 'repo' && ['create', 'delete', 'fork'].includes(sub)) || command === 'project') return { app: PERSONAL, category: 'identity', reason: `${command}_${sub || 'management'}`, personal: true, write: true };
  if (args.some((arg) => /@codex\b/i.test(String(arg)))) return { app: PERSONAL, category: 'identity', reason: 'human_trigger_comment', personal: true, write: true };
  if (command === 'issue' && sub === 'create') return { app: PERSONAL, category: 'identity', reason: 'issue_create', personal: true, write: true };
  if (command === 'pr' && ['create', 'ready', 'merge', 'review', 'update-branch'].includes(sub)) {
    return { app: PERSONAL, category: 'identity', reason: `pr_${sub}`, personal: true, write: true };
  }
  if (command === 'pr' && sub === 'view' && (hasValue(args, 'mergeStateStatus') || hasValue(args, 'mergeable') || hasValue(args, 'viewer'))) {
    return { app: PERSONAL, category: 'identity', reason: 'caller_identity_field', personal: true, write: false };
  }
  if (command === 'api') {
    const path = apiPath(args);
    if (path === null) return { app: PERSONAL, category: 'identity', reason: 'api_endpoint_unavailable', personal: true, write: true };
    const method = methodOf(args);
    const firstPath = path.split('/')[0].toLowerCase();
    if (firstPath === 'user' || firstPath === 'notifications' || firstPath === 'issues' || firstPath === 'gists' || firstPath === 'search' || firstPath === 'feeds' || path.toLowerCase().includes('projectv2') || hasValue(args, 'projectv2')) return { app: PERSONAL, category: 'identity', reason: 'caller_identity_api', personal: true, write: true };
    if (path.toLowerCase() === 'graphql') {
      const query = graphqlQuery(args);
      if (query === null) return { app: PERSONAL, category: 'identity', reason: 'graphql_query_unavailable', personal: true, write: true };
      if (/\b(?:mutation|projectV2|mergeStateStatus|mergeable|viewer)\b/i.test(query) || method !== 'GET' && method !== 'POST') return { app: PERSONAL, category: 'identity', reason: 'caller_identity_graphql', personal: true, write: true };
      return { app: APP.read, category: 'read', reason: 'graphql_query', personal: false, write: false };
    }
    if (hasFlag(args, '-f', '-F', '--field', '--raw-field', '--input') || method !== 'GET') {
      if (path.includes('/statuses/') || path.includes('/status')) return { app: PERSONAL, category: 'identity', reason: 'merge_evidence', personal: true, write: true };
      if (path.includes('/issues') || path.includes('/labels') || path.includes('/sub_issues')) return { app: APP.issue, category: 'issue_write', reason: 'issue_api_write', personal: false, write: true };
      return { app: PERSONAL, category: 'write', reason: 'unclassified_write', personal: true, write: true };
    }
    if (path.includes('/check-runs') || path.includes('/check-suites') || path.includes('/commits/') && path.includes('/status')) return { app: APP.checks, category: 'checks', reason: 'checks_api_read', personal: false, write: false };
    if (path.includes('/actions/')) return { app: APP.actions, category: 'actions', reason: 'actions_api_read', personal: false, write: false };
    if (path.includes('/issues') || path.includes('/labels') || path.includes('/sub_issues')) return { app: APP.issue, category: 'issue', reason: 'issue_api_read', personal: false, write: false };
    if (path.includes('/pulls') || path.includes('/commits')) return { app: APP.prRead, category: 'pr_read', reason: 'pull_api_read', personal: false, write: false };
    return { app: APP.read, category: 'read', reason: 'other_api_read', personal: false, write: false };
  }
  if (command === 'issue') {
    const read = ['view', 'list', 'status'].includes(sub);
    if (sub === 'status') return { app: PERSONAL, category: 'identity', reason: 'caller_identity_status', personal: true, write: false };
    const write = ['comment', 'edit', 'close', 'reopen', 'label'].includes(sub);
    if (read || write) return { app: APP.issue, category: write ? 'issue_write' : 'issue', reason: `issue_${sub || 'read'}`, personal: false, write };
    return { app: PERSONAL, category: 'write', reason: 'unclassified_write', personal: true, write: true };
  }
  if (command === 'label') {
    const read = ['list', 'view'].includes(sub);
    const write = ['create', 'edit', 'delete'].includes(sub);
    if (read || write) return { app: APP.issue, category: write ? 'issue_write' : 'issue', reason: `label_${sub}`, personal: false, write };
    return { app: PERSONAL, category: 'write', reason: 'unclassified_write', personal: true, write: true };
  }
  if (command === 'pr') {
    if (['edit', 'comment'].includes(sub)) return { app: APP.prWrite, category: 'pr_write', reason: `pr_${sub}`, personal: false, write: true };
    if (sub === 'checks') return { app: APP.checks, category: 'checks', reason: 'pr_checks', personal: false, write: false };
    if (sub === 'status') return { app: PERSONAL, category: 'identity', reason: 'caller_identity_status', personal: true, write: false };
    if (['list', 'diff', 'view'].includes(sub)) return { app: APP.prRead, category: 'pr_read', reason: `pr_${sub}`, personal: false, write: false };
    return { app: PERSONAL, category: 'write', reason: 'unclassified_write', personal: true, write: true };
  }
  if (command === 'run') return { app: sub === 'list' || sub === 'view' || sub === 'watch' || sub === 'download' ? APP.actions : PERSONAL, category: sub === 'list' || sub === 'view' || sub === 'watch' || sub === 'download' ? 'actions' : 'write', reason: sub === 'list' || sub === 'view' || sub === 'watch' || sub === 'download' ? `run_${sub}` : 'unclassified_write', personal: !(sub === 'list' || sub === 'view' || sub === 'watch' || sub === 'download'), write: !(sub === 'list' || sub === 'view' || sub === 'watch' || sub === 'download') };
  if (command === 'workflow') return { app: ['list', 'view'].includes(sub) ? APP.actions : PERSONAL, category: ['list', 'view'].includes(sub) ? 'actions' : 'write', reason: ['list', 'view'].includes(sub) ? `workflow_${sub}` : 'unclassified_write', personal: !['list', 'view'].includes(sub), write: !['list', 'view'].includes(sub) };
  if (command === 'release') return { app: ['list', 'view', 'download'].includes(sub) ? APP.read : PERSONAL, category: ['list', 'view', 'download'].includes(sub) ? 'read' : 'write', reason: ['list', 'view', 'download'].includes(sub) ? `release_${sub}` : 'unclassified_write', personal: !['list', 'view', 'download'].includes(sub), write: !['list', 'view', 'download'].includes(sub) };
  if (command === 'repo' && sub === 'view') return { app: APP.read, category: 'read', reason: 'repo_view', personal: false, write: false };
  if (command === 'repo' && sub === 'list') return { app: PERSONAL, category: 'identity', reason: 'caller_identity_list', personal: true, write: false };
  if (command === 'status') return { app: PERSONAL, category: 'identity', reason: 'caller_identity_status', personal: true, write: false };
  if (command === 'org' && sub === 'list') return { app: PERSONAL, category: 'identity', reason: 'caller_identity_status', personal: true, write: false };
  if (command === 'gist' && sub === 'list') return { app: PERSONAL, category: 'identity', reason: 'caller_identity_status', personal: true, write: false };
  if (command === 'codespace' && sub === 'list') return { app: PERSONAL, category: 'identity', reason: 'caller_identity_status', personal: true, write: false };
  if (command === 'extension' && sub === 'list') return { app: APP.read, category: 'read', reason: 'extension_list', personal: false, write: false };
  if (command === 'config' && sub === 'list') return { app: APP.read, category: 'read', reason: 'config_list', personal: false, write: false };
  if (command === 'repo' && sub === 'edit') return { app: PERSONAL, category: 'write', reason: 'unclassified_write', personal: true, write: true };
  if (command === 'gist' || command === 'cache') return { app: PERSONAL, category: 'write', reason: 'unclassified_write', personal: true, write: true };
  if (command === 'search' && ['repos', 'prs', 'issues', 'code', 'commits'].includes(sub)) return { app: PERSONAL, category: 'identity', reason: 'caller_identity_search', personal: true, write: false };
  if (hasFlag(args, '-X', '--method', '-f', '-F', '--field', '--raw-field', '--input')) return { app: PERSONAL, category: 'write', reason: 'unclassified_write', personal: true, write: true };
  return { app: PERSONAL, category: 'write', reason: 'unclassified_write', personal: true, write: true };
}

export function fallbackApps() { return [...FALLBACK_APPS]; }

export function ownerRepo(args) {
  const env = arguments[1]?.env ?? process.env;
  const cwd = arguments[1]?.cwd ?? process.cwd();
  const parse = (value) => {
    const text = String(value ?? '').replace(/\.git$/, '');
    const apiUrl = text.match(/^https?:\/\/api\.github\.com\/repos\/([^/\s?#]+\/[^/\s?#]+)(?:$|[/?#])/i);
    if (apiUrl) return apiUrl[1];
    const url = text.match(/^ssh:\/\/[^@]+@github\.com\/([^/]+\/[^/]+)$/i);
    if (url) return url[1];
    const ssh = text.match(/github\.com:([^/\s]+\/[^/\s]+)$/i);
    if (ssh) return ssh[1];
    const match = text.match(/(?:github\.com[/:])?([^/\s]+\/[^/\s]+)(?:$|[/?#])/i);
    return match ? match[1] : '';
  };
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === '--repo' || arg === '-R') return parse(args[i + 1]);
    if (arg.startsWith('--repo=')) return parse(arg.slice(7));
    if (/^https?:\/\/api\.github\.com\/repos\/[^/\s?#]+\/[^/\s?#]+/i.test(arg)) return parse(arg);
    if (/^https?:\/\/github\.com\//i.test(arg)) return parse(arg);
    if (/^\/?repos\/[^/]+\/[^/]+/.test(arg)) return parse(arg.replace(/^\/?repos\//, ''));
  }
  if (env.GH_REPO) return parse(env.GH_REPO);
  try { return parse(execFileSync('git', ['-C', cwd, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); } catch { return ''; }
}
