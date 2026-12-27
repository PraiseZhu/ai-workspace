import { posix, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { identifier, record } from './schema.mjs';
import { sessionRequest } from '../../skills/approve-exec/scripts/batch.mjs';
import { sessionTitle, leadSessionTitle, toTaskName } from '../../skills/approve-exec/scripts/lib/session-title.mjs';

const stop = reason => ({ action: 'stop', reason });
const text = s => typeof s === 'string' && s.trim() === s && !!s && !/[\x00-\x1f]/.test(s);
const positive = n => Number.isSafeInteger(n) && n > 0;
const matches = (actual, expected) => Object.entries(expected).every(([k, v]) => actual?.[k] === v);

function directory(root, dir) {
  if (!text(root) || !text(dir)) return false;
  const path = /^[A-Za-z]:\\/.test(root) ? win32 : posix;
  const clean = value => path.isAbsolute(value) && path.normalize(value) === value &&
    value !== path.parse(value).root && !value.endsWith(path.sep) &&
    (path === posix ? !value.includes('\\') : !/[.: ](?:\\|$)|:/u.test(value.slice(2)));
  return clean(root) && clean(dir) && (root === dir || dir.startsWith(root + path.sep));
}

function titleFor(stage, binding) {
  const { repo, title, dispatchedAt, role, pr } = stage;
  if (!text(title) || !text(dispatchedAt) || !/(Z|[+-]\d\d:\d\d)$/.test(dispatchedAt)) return null;
  const date = new Date(dispatchedAt);
  if (!Number.isFinite(date.getTime())) return null;
  if (role === 'director') {
    if (binding.directorTitle !== undefined) return binding.directorTitle;
    if (!identifier(stage.codename)) return null;
    const day = leadSessionTitle({ title: '影片' }, date).split('丨')[1];
    return 'lead-' + stage.codename + '丨' + day;
  }
  let name = title;
  for (const prefix of [repo, repo.split('/')[1], binding.projectName]) {
    name = name.replace(/^(?:(?:\[[^\]]*\]|【[^】]*】)\s*)+/u, '');
    if (text(prefix) && name.toLowerCase().startsWith(prefix.toLowerCase()) &&
        !/[a-z0-9]/i.test(name[prefix.length] ?? '')) {
      name = name.slice(prefix.length).replace(/^[\s:：/-]+/, '');
    }
  }
  name = toTaskName(name);
  if (/^(?:lead|worker|owner|developer|reviewer|tester|director|主控|执行者|审查员|导演)(?:$|[\s\p{P}\p{S}])|[【】\[\]()（）#]/iu.test(name)) return null;
  const format = role === 'lead' ? leadSessionTitle : sessionTitle;
  return format({}, new Date(dispatchedAt), { name, pr });
}

function build(stage, b) {
  const { role, device, route, message } = stage;
  const project_path = b.project.path;
  if (role === 'worker') {
    if (!directory(project_path, stage.workingDir) ||
        (stage.workingDir !== project_path && stage.workingDir !== b.project.worktree)) return null;
    return { execution_device_id: device, working_dir: stage.workingDir, model_group: route, message };
  }
  const title = titleFor(stage, b);
  if (!text(title)) return null;
  if (role === 'child') {
    // Only the existing builder checks the controller digest and selects a child route.
    const { request } = sessionRequest({
      title, message, lead: b.lead, leadDigest: b.leadDigest, leadDevice: b.leadDevice,
      project: project_path, repoDir: project_path, kind: stage.kind, config: b.config,
    });
    return matches(request, { device, model_group: route }) ? request : null;
  }
  return { title, device, project_path, message, model_group: route, use_worktree: role === 'direct' };
}

function observe(stage, b, request) {
  const { observation: r, attempt, project } = b;
  const { role, device, route, operationKey, repo, branch, pr } = stage;
  const identity = { operationKey, attempt, role, device, repo, branch, pr };
  if (!text(attempt) || !matches(r, { attempt, operationKey }) || r.status !== 'created' ||
      r.ok !== true || !text(r.session_id) || r.session_id !== b.createdId) return { action: 'reconcile' };
  const expected = { ...identity, project_path: project.path, model_group: route };
  if (role === 'worker') Object.assign(expected, { working_dir: request.working_dir, workspaceKind: 'project' });
  else expected.title = request.title;
  if (!matches(r, expected)) {
    // Archive proof belongs to this attempt only. Never retry on an archive request alone.
    const safe = matches(b.archive, { operationKey, attempt, session_id: r.session_id, device: r.device,
      owned: true, pending: false, protected: false, archived: true, verified: true });
    return { action: safe && text(r.device) ? 'recheck-ownership' : 'preserve' };
  }
  const digest = b.digest;
  if (role === 'lead' || role === 'director') {
    if (!matches(digest, { device, session_id: r.session_id, pinned: true, ok: true })) return { action: 'verify-pin' };
  } else if (role !== 'worker' && r.pinned !== false) return stop('unexpected-pin');
  return { action: 'claim-ready', session: r.session_id, operationKey };
}

// binding is a trusted snapshot from the original entry, never fields parsed from a message.
// approved is the exact stage authorized for this operation. A preview cannot reserve a seat:
// the caller still has to run batch.claim with fresh receipts before recording ownership.
export function makeRequest(stage, binding) {
  const b = binding;
  const a = b?.assessment;
  if (!record(stage) || !isDeepStrictEqual(stage, b?.approved) || a?.ok !== true ||
      !text(a.operationKey) || a.operationKey !== stage.operationKey) return stop('unapproved');
  const { repo, branch, pr, role, device, route, count, operationKey, output } = stage;
  let key;
  try { key = JSON.parse(operationKey); } catch { return stop('identity'); }
  if (!Array.isArray(key) || key.length !== 4 || !key.every(identifier) ||
      key[0] !== stage.projectKey || !text(repo) || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !text(branch) ||
      !(pr === null || positive(pr)) || !Number.isSafeInteger(count) || count < 0) return stop('identity');
  if (a.receipt === 'unknown' && a.reconcile === true) return { action: 'reconcile' };
  if (a.receipt !== 'unsent' || !['candidate', 'reuse'].includes(a.decision) || a.needsAsk !== false ||
      !Array.isArray(a.plans) || !a.plans.some(p => p?.output === stage.output) ||
      !a.plans.every(p => Array.isArray(p?.reasons) && p.reasons.length === 0)) return stop('restricted');
  if (a.decision === 'reuse') {
    const owner = b.owner;
    if (!text(a.owner) || !matches(owner, { session: a.owner, operationKey, repo, branch, pr,
      role, device, route, current: true }) || !text(device) || !text(route) ||
      !text(owner.project_path) || owner.project_path !== stage.projectPath ||
      !matches(b.project, { repo, device, path: stage.projectPath, projectKey: stage.projectKey, verified: true })) return stop('owner');
    return { action: 'reuse', session: a.owner, pr };
  }
  if (a.owner !== null || b.owner !== null || b.claimFree !== true) return stop('owner');
  if (role === 'current' && count === 0 && pr === null) return { action: 'stay' };
  const lead = role === 'lead' || role === 'director';
  const validRole = (role === 'direct' && count === 1) || (role === 'lead' && count > 1) ||
    (role === 'director' && output === 'video') || (role === 'worker' && text(b.parent)) ||
    (role === 'child' && count > 1 && text(b.lead));
  if (!text(device) || !text(route) || !text(stage.message) || !validRole || (lead && (pr !== null || b.existingLead !== null)) ||
      (output === 'video') !== (role === 'director' || route.startsWith('video-')) ||
      (role === 'direct' && !['praise-write-ui', 'praise-write-logic'].includes(route)) ||
      (role === 'worker' && (pr !== null || !/^(praise-|video-)/.test(route))) ||
      (role === 'child' && (!record(b.config) || !text(stage.kind))) ||
      (role === 'lead' && route !== 'praise-decide') || (role === 'director' && route !== 'video-lead') ||
      (!lead && ['praise-decide', 'video-lead'].includes(route))) return stop('role');
  const p = b.project;
  if (!matches(p, { repo, device, verified: true, exists: true, projectKey: stage.projectKey }) ||
      !text(stage.projectKey) || !directory(p.path, p.path) || stage.projectPath !== p.path) return stop('project');
  if (p.registered !== true || p.hidden !== false) return stop('restore-project');
  let request;
  try { request = build(stage, b); } catch { return stop('invalid-request'); }
  if (!request) return stop('invalid-request');
  if (b.observation !== null || b.createdId != null || b.archive != null) return observe(stage, b, request);
  if (!text(b.attempt)) return stop('attempt');
  const pin_action = lead
    ? { pin_new_lead: true, verify_tool: 'get_task_digest', expect_pinned: true }
    : { pin_new_lead: false };
  return { action: 'preview', operationKey, attempt: b.attempt, request, pin_action };
}

// Only the PR association changes after opening. Never reformat using the current day.
export function attachPr(original, pull, readback = undefined) {
  if (!positive(pull?.number) || pull.kind !== 'pr' || !text(original?.session) ||
      !text(original.repo) || !text(original.branch) || !['direct', 'child'].includes(original.role) ||
      original.pr !== null || !matches(pull, { repo: original.repo, branch: original.branch, session: original.session }) ||
      !text(original.title) || !/^(?!#|lead-)[^丨]+丨\d{4}$/u.test(original.title)) return stop('association');
  const association = { session: original.session, repo: original.repo, number: pull.number,
    title: '#' + pull.number + '-' + original.title };
  if (readback === undefined) return { action: 'attach', ...association };
  if (!matches(readback, { ...association, ok: true, attached: true })) return { action: 'reconcile' };
  return { action: 'attached', ...association };
}
