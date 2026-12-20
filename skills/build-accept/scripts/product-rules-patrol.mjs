// 每天 10:00 由 Cindy 脚本模式运行。只读 main 和指定的落地单、本人待讨论规则 PR。
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { resolveRepoDirs } from '../../approve-exec/scripts/closeout-preflight.mjs';
import { MIVO_NEW_REPO as repo } from '../../approve-exec/scripts/lib/reconcile-rules.mjs';
import { PRODUCT_AUTHORS, productAuthor, readRepoCard, runProductCheck, withProductTree } from '../../approve-exec/scripts/lib/repo-card.mjs';
import {
  DEFAULT_BUILD_SESSION_ID, DEFAULT_STATE_DIR, DEFAULT_QUIET_WINDOW, DEFAULT_QUIET_TZ,
  acquireLock, completionFrame, dispatchViaProtocol, quietWindowStatus, writeStateAtomic,
} from './deploy-drift.mjs';

const card = readRepoCard(repo);
const ghJson = args => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', timeout: 60000, stdio: 'pipe' }));

// --list-landings 也列出已废止的规则，只保留至少有一条非废止规则引用的落地单。
export function activeLandings(text) {
  return text.split(/^###\s+/m).slice(1).flatMap(block => {
    if (block.split('\n', 1)[0].includes('（已废止，见 ')) return [];
    const ref = /^- 落地[：:]\s*(\S+\/\S+#\d+)\s*$/m.exec(block)?.[1];
    return ref ? [ref] : [];
  });
}

function baseline() {
  const dir = resolveRepoDirs([repo]).get(repo)?.dir;
  return withProductTree(dir, 'main', root => {
    try {
      const refs = runProductCheck(card, root, ['--list-landings']);
      const directory = join(root, card.product_rules.dir);
      const active = new Set(readdirSync(directory).filter(name => name.endsWith('.md') && name !== 'README.md')
        .flatMap(name => activeLandings(readFileSync(join(directory, name), 'utf8'))));
      return { refs: refs.split(/\r?\n/).filter(ref => active.has(ref)) };
    } catch (error) {
      return { refs: [], drift: error.message.replaceAll(root, '.') };
    }
  });
}

export function collectAlerts({ readMain = baseline, gh = ghJson } = {}) {
  const { refs, drift } = readMain();
  const alerts = drift ? ['main 校验失败，需核对路径和格式：' + drift] : [];
  for (const ref of new Set(refs)) {
    const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref);
    if (!match) throw new Error('落地单引用无效');
    const issue = gh(['issue', 'view', match[2], '--repo', match[1], '--json', 'state,stateReason']);
    if (!['OPEN', 'CLOSED', 'MERGED'].includes(issue.state)) throw new Error('落地单状态未知');
    if (issue.state === 'CLOSED' && issue.stateReason === 'NOT_PLANNED') alerts.push(ref + ' 已关闭为 NOT_PLANNED');
  }
  for (const author of PRODUCT_AUTHORS) {
    const prs = gh(['pr', 'list', '--repo', repo, '--author', author, '--state', 'open',
      '--label', 'awaiting-discussion', '--json', 'author,number,files', '--limit', '100']);
    for (const pr of prs) {
      // gh pr list 把 REST 的 praise-qa[bot] 显示为 app/praise-qa。只映射这个精确别名。
      const login = pr.author?.login;
      if (!productAuthor(login === 'app/praise-qa' ? 'praise-qa[bot]' : login)) continue;
      if (pr.files.some(file => file.path.startsWith(card.product_rules.dir + '/'))) {
        alerts.push(repo + '#' + pr.number + ' 规则变更待本人确认');
      }
    }
  }
  return [...new Set(alerts)].sort();
}

export async function patrol({
  dryRun = true, dispatch, collect = collectAlerts, now = Date.now(),
  stateDir = process.env.BUILD_ACCEPT_STATE_DIR || DEFAULT_STATE_DIR,
  quiet = process.env.BUILD_ACCEPT_QUIET_WINDOW || DEFAULT_QUIET_WINDOW,
  zone = process.env.BUILD_ACCEPT_QUIET_TZ || DEFAULT_QUIET_TZ,
} = {}) {
  const file = join(stateDir, 'product-rules-patrol.json');
  const lock = dryRun ? null : acquireLock(file + '.lock');
  if (lock && !lock.acquired) return { ok: true, status: 'BUSY' };
  try {
    const alerts = collect();
    let sent = [];
    try { sent = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const fresh = alerts.filter(alert => !sent.includes(alert));
    const muted = quietWindowStatus(now, quiet, zone).active;
    const message = fresh.length ? '[产品规则巡检]\n' + fresh.join('\n') : '';
    if (!dryRun && !muted && message) await dispatch(message);
    if (!dryRun) writeStateAtomic(file, muted ? alerts.filter(a => sent.includes(a)) : alerts);
    return { ok: true, dryRun, alerts, muted, message };
  } finally { lock?.release(); }
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, 'cindy-script': { type: 'boolean' } } });
  const lines = values['cindy-script'] ? createInterface({ input: process.stdin }) : null;
  const input = lines?.[Symbol.asyncIterator]();
  const write = frame => console.log(JSON.stringify(frame));
  try {
    if (input && JSON.parse((await input.next()).value)?.type !== 'start') throw new Error('缺少 start 帧');
    const result = await patrol({
      dryRun: !input || values['dry-run'] === true,
      dispatch: message => dispatchViaProtocol({
        targetSessionId: process.env.BUILD_ACCEPT_TARGET_SESSION_ID || DEFAULT_BUILD_SESSION_ID,
        message, callId: 'product-rules', input, write,
      }),
    });
    write(input ? completionFrame(result) : result);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally { lines?.close(); }
}
