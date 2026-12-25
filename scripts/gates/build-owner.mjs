import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ghRunner, readIssueComments, readRoot } from '../../skills/approve-exec/scripts/lib/github.mjs';
import { declaredParent, parseIssueRef } from '../../skills/approve-exec/scripts/lib/issue.mjs';
import { isBuildAcceptorRef, parseLeadSessionRef, resolveBuildAcceptorAddress } from '../../skills/approve-exec/scripts/lib/session-ref.mjs';
import { CHARTER_MARK_RE, selectCharter } from '../../skills/approve-exec/scripts/charter.mjs';

export function exception({ repo, user, head }, rules) {
  const name = repo.toLowerCase();
  if (name === 'makecindy/cindy') return rules[name];
  if (user?.type !== 'Bot') return null;
  if (['dependabot[bot]', 'renovate[bot]'].includes(user.login)) return rules[user.login];
  if (name !== 'praisezhu/ai-workspace' || user.login !== 'github-actions[bot]' ||
      head?.repo?.full_name?.toLowerCase() !== name) return null;
  if (/^daily-sync\/\d{4}-\d{2}-\d{2}$/.test(head.ref)) return rules.daily;
  if (/^pr-demos\/issue-\d+$/.test(head.ref)) return rules.demo;
  return null;
}

export function targetAllowed(repo, body, target) {
  const header = String(body ?? '').trim().split(/\r?\n/)[0];
  const declared = /^>\s*.*?\bPR\s+在\s+`?([\w.-]+\/[\w.-]+)`?(?=$|[\s，,。；;）)·])/i.exec(header);
  return [repo, declared?.[1]].some(r => r?.toLowerCase() === target.toLowerCase());
}

export function owned(gh, ref, target, readerFor = () => gh) {
  const { root } = readRoot(gh, ref);
  if (!targetAllowed(root.repo, root.issue.body, target) || root.issue.state !== 'open' || root.issue.pull_request) return false;
  const parent = declaredParent(root.issue.body, root.repo);
  if (parent) {
    const tree = readRoot(readerFor(parseIssueRef(parent).repo), parent);
    if (tree.root.issue.state !== 'open' || !tree.children.some(c =>
      c.repo.toLowerCase() === root.repo.toLowerCase() && c.issue.number === root.number)) return false;
  }
  const item = parseIssueRef(parent || ref);
  const trusted = new Set(['praisebuild[bot]', 'praisezhu']);
  const latest = readIssueComments(readerFor(item.repo), item.repo, item.number)
    .filter(c => trusted.has(c.user?.login?.toLowerCase()) && (CHARTER_MARK_RE.test(c.body) || /^收回授权$/m.test(c.body)))
    .sort((a,b) => a.id - b.id).at(-1);
  if (!latest || /^收回授权$/m.test(latest.body)) return false;
  const mark = CHARTER_MARK_RE.exec(latest.body);
  if (!mark) return false;
  let raw;
  try { raw = JSON.parse(mark[1]); } catch { return false; }
  const binding = parseLeadSessionRef(raw.lead_session);
  if (binding && binding.ref.toLowerCase() !== item.ref.toLowerCase()) return false;
  const charter = selectCharter([latest], trusted);
  const buildAddress = resolveBuildAcceptorAddress();
  // SC8 边界：门禁只校验章程 acceptor_session 必须等于本机配置的 BUILD 主会话地址（缺本机配置时仅接受 local:build），
  // 能挡住「验收人不是 BUILD」的章程，但同机器人令牌下挡不住非 BUILD 会话伪填 BUILD 地址；该边界由入口规则兜底，不宣称零误授权。
  const buildOwned = Boolean(
    buildAddress
      ? charter?.acceptor_session && charter.acceptor_session.toLowerCase() === buildAddress.toLowerCase()
      : isBuildAcceptorRef(raw.acceptor_session),
  );
  return Boolean(!charter?.authorization?.revoked && buildOwned && charter?.lead_session && (!parent || charter.mode !== 'direct'));
}

export function shouldBlock(ok, nowMs = Date.now(), enforceAt = policy().enforceAt) {
  return !ok && nowMs >= Date.parse(enforceAt);
}

export function policy() {
  const config = JSON.parse(readFileSync(new URL('./build-owner.json', import.meta.url), 'utf8'));
  if (!Number.isFinite(Date.parse(config.enforceAt)) || !config.exceptions) throw Error('归属配置无效');
  return config;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , ref, repo] = process.argv;
  let config;
  try { config = policy(); } catch { console.error('BUILD 归属配置不可读，只提示'); }
  if (config && !exception({ repo }, config.exceptions)) {
    let ok = false;
    try {
      const reader = name => ghRunner(null, { owner: name.split('/')[0] });
      ok = owned(reader(parseIssueRef(ref).repo), ref, repo, reader);
    }
    catch { console.error('无法核实任务归属'); }
    const block = shouldBlock(ok, Date.now(), config.enforceAt);
    console.error(`BUILD 归属 ${ref} ${ok ? '已核实' : block ? '拦截，请接管' : '观察，请接管'}`);
    if (block) process.exitCode = 1;
  }
}
