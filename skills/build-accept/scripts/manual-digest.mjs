import { parseArgs } from 'node:util';
import { activeDispatch, selectOpenTaskPrs } from '../../approve-exec/scripts/batch.mjs';
import { selectCharter } from '../../approve-exec/scripts/charter.mjs';
import { DEFAULT_OWNER, INSTALLATION_OWNERS } from '../../approve-exec/scripts/lib/app-token.mjs';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { ghRunner, readIssue, readIssueComments, readRoot } from '../../approve-exec/scripts/lib/github.mjs';
import { evaluateUiConfirm, parseIssueRef, parseUiTier, sectionText, splitSections } from '../../approve-exec/scripts/lib/issue.mjs';
import { history, linkedPulls, readAcceptanceCheckboxes } from './accept.mjs';
import { comparePageFor, demoBase, loadRealResult } from './confirm-pack.mjs';
import { isAssignedToOthers } from './lib/board-fields.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

function issueAssignees(issue) {
  if (Array.isArray(issue?.assignees) && issue.assignees.length > 0) return issue.assignees;
  return issue?.assignee ? [issue.assignee] : [];
}

function formatShanghaiDate(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function formatWaitDays(verdictAt, now) {
  if (!verdictAt) return '';
  const verdictMs = Date.parse(verdictAt);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(verdictMs) || !Number.isFinite(nowMs) || nowMs < verdictMs) return '';
  const days = Math.floor((nowMs - verdictMs) / DAY_MS);
  return days >= 1 ? `已等 ${days} 天` : '今天进入待手测';
}

function sortByUpdatedThenRef(items) {
  items.sort((a, b) => {
    const ta = Date.parse(a.updated_at);
    const tb = Date.parse(b.updated_at);
    const fa = Number.isFinite(ta);
    const fb = Number.isFinite(tb);
    if (fa && fb && ta !== tb) return ta - tb;
    if (fa !== fb) return fa ? -1 : 1;
    return a.ref.localeCompare(b.ref);
  });
  return items;
}

export function collectDigest(clientFor, { owners = INSTALLATION_OWNERS, onSkip = null, includeUi = true } = {}) {
  const manualPending = [];
  const uiWaitingConfirm = [];
  const uiMissingMockup = [];
  const seen = new Set();
  const skippedItems = [];
  let attempted = 0;
  const trustedDispatchAuthors = new Set([DEFAULT_OWNER.toLowerCase(), 'praisebuild[bot]']);

  for (const owner of owners) {
    const gh = clientFor(owner);
    const openByRepo = new Map();
    const openPrsFor = (repo) => {
      const key = repo.toLowerCase();
      if (!openByRepo.has(key)) openByRepo.set(key, selectOpenTaskPrs(gh, repo));
      return openByRepo.get(key);
    };
    const scope = owner.toLowerCase() === DEFAULT_OWNER.toLowerCase() ? 'user' : 'org';
    const search = encodeURIComponent(`author:${DEFAULT_OWNER} ${scope}:${owner} is:issue is:open`);
    for (let page = 1; page <= 10; page += 1) {
      const response = gh(['api', `search/issues?q=${search}&sort=updated&order=asc&per_page=100&page=${page}`]);
      if (!Array.isArray(response?.items) || response.incomplete_results) {
        throw new Error(`${owner} 的总 issue 搜索未完成`);
      }
      for (const issue of response.items) {
        if (issue.pull_request || (issue.state && issue.state !== 'open')) continue;
        if (issue.user?.login?.toLowerCase() !== DEFAULT_OWNER.toLowerCase()) continue;
        const isRoot = /^\[总\]/.test(issue.title ?? '');
        // 独立 issue（不是总 issue、也不是 [子…] 子 issue）可能带 direct 章程，读评论后再确认
        const maybeStandalone = !isRoot && !/^\[子/.test(issue.title ?? '') && issue.comments !== 0;
        if (!isRoot && !includeUi && !maybeStandalone) continue;
        const repo = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)$/.exec(issue.repository_url)?.[1];
        if (!repo) throw new Error(`总 issue #${issue.number} 的仓库地址无效`);
        const ref = `${repo}#${issue.number}`;
        if (seen.has(ref.toLowerCase())) continue;
        seen.add(ref.toLowerCase());

        const hasInlineBody = typeof issue.body === 'string';
        let body = hasInlineBody ? issue.body : null;
        let sections = hasInlineBody ? splitSections(body) : null;
        let uiTier = sections ? parseUiTier(sectionText(sections, '界面与交互预期')) : null;
        let assignedToOthers = isAssignedToOthers(issueAssignees(issue), DEFAULT_OWNER);
        const needsManualCheck = (isRoot && issue.comments !== 0) || maybeStandalone;
        let needsUiCheck = includeUi && !isRoot && !assignedToOthers && (uiTier === 'style' || uiTier === 'interaction');
        const needsLazyBodyForUi = includeUi && !hasInlineBody && !isRoot && !assignedToOthers;

        if (!needsManualCheck && !needsUiCheck && !needsLazyBodyForUi) continue;

        attempted += 1;
        try {
          if (needsLazyBodyForUi) {
            const fullIssue = readIssue(gh, repo, issue.number);
            assignedToOthers = isAssignedToOthers(issueAssignees(fullIssue ?? issue), DEFAULT_OWNER);
            body = fullIssue?.body ?? '';
            sections = splitSections(body);
            uiTier = parseUiTier(sectionText(sections, '界面与交互预期'));
            needsUiCheck = !assignedToOthers && (uiTier === 'style' || uiTier === 'interaction');
            if (!needsUiCheck && !needsManualCheck) {
              attempted -= 1;
              continue;
            }
          }

          const comments = issue.comments === 0 ? [] : readIssueComments(gh, repo, issue.number);

          // 独立 issue 只认 BUILD 或本人写的 direct 章程，其余独立 issue 不进手测汇总
          const manualScope = needsManualCheck
            && (isRoot || selectCharter(comments, trustedDispatchAuthors)?.mode === 'direct');
          if (manualScope) {
            const { verdicts } = history(comments);
            const latest = verdicts.at(-1);
            // 只列最新结论为「待人工手测」的 issue，「待上线后核」由 BUILD 自己按期核对，不进用户手测汇总
            if (latest?.result === '待人工手测') {
              const rootBody = typeof body === 'string'
                ? body
                : (readIssue(gh, repo, issue.number)?.body ?? '');
              const { items: checkboxes } = readAcceptanceCheckboxes(rootBody);
              const unchecked = checkboxes
                .filter((item) => !item.checked)
                .map(({ id, text }) => ({ id, text }));

              manualPending.push({
                root: ref,
                kind: isRoot ? 'root' : 'standalone',
                title: issue.title ?? '',
                url: issue.html_url ?? `https://github.com/${repo}/issues/${issue.number}`,
                verdict_number: latest.number,
                verdict_url: latest.comment.html_url ?? null,
                verdict_at: latest.comment.created_at ?? null,
                unchecked,
              });
            }
          }

          if (needsUiCheck) {
            const dispatched = activeDispatch(comments, ref, trustedDispatchAuthors);
            const openPrs = dispatched ? [] : (openPrsFor(repo)[ref] ?? []);
            if (!dispatched && openPrs.length === 0) {
              const uiCheck = evaluateUiConfirm({
                issue: { ...issue, body },
                sections,
                comments,
                owner: DEFAULT_OWNER,
              });
              if (uiCheck?.missing) {
                uiMissingMockup.push({
                  ref,
                  title: issue.title ?? '',
                  url: issue.html_url ?? `https://github.com/${repo}/issues/${issue.number}`,
                  tier: uiCheck.tier,
                  updated_at: issue.updated_at ?? null,
                });
              } else if (uiCheck && uiCheck.mockup) {
                uiWaitingConfirm.push({
                  ref,
                  title: issue.title ?? '',
                  url: issue.html_url ?? `https://github.com/${repo}/issues/${issue.number}`,
                  tier: uiCheck.tier,
                  version: uiCheck.mockup.version,
                  mockup_url: uiCheck.mockup.url ?? null,
                  points: uiCheck.mockup.points ?? [],
                  updated_at: issue.updated_at ?? null,
                });
              }
            }
          }
        } catch (error) {
          const skipped = { root: ref, reason: error.message };
          skippedItems.push(skipped);
          if (typeof onSkip === 'function') onSkip(skipped);
        }
      }
      if (response.items.length < 100 || page * 100 >= response.total_count) break;
      if (page === 10) throw new Error(`${owner} 的搜索超出 GitHub 的 1000 条上限`);
    }
  }

  if (attempted > 0 && skippedItems.length === attempted) {
    const summary = skippedItems.map(({ root: skippedRef, reason }) => `${skippedRef}: ${reason}`).join('；');
    throw new Error(`全部 ${skippedItems.length} 个总 issue 读取失败：${summary}`);
  }

  manualPending.sort((a, b) => {
    const ta = Date.parse(a.verdict_at);
    const tb = Date.parse(b.verdict_at);
    const fa = Number.isFinite(ta);
    const fb = Number.isFinite(tb);
    if (fa && fb && ta !== tb) return ta - tb;
    if (fa !== fb) return fa ? -1 : 1;
    return a.root.localeCompare(b.root);
  });
  sortByUpdatedThenRef(uiWaitingConfirm);
  sortByUpdatedThenRef(uiMissingMockup);

  return {
    manual_pending: manualPending,
    ui_waiting_confirm: uiWaitingConfirm,
    ui_missing_mockup: uiMissingMockup,
  };
}

/**
 * 给每个待手测项附对照页链接：取该项的 PR（总 issue 取各子 issue 的关联 PR，独立 issue 取它自己的关联 PR），
 * 演示站上有 real/result.json 的才附。读不到的项只跳过链接，不影响汇总。
 */
export async function attachComparePages(digest, { base, prsFor, probe, onSkip = null }) {
  const items = Array.isArray(digest) ? digest : (digest?.manual_pending ?? []);
  if (!base) return digest;
  const skip = (root, reason) => { if (typeof onSkip === 'function') onSkip({ root, reason: `对照页：${reason}` }); };
  for (const item of items) {
    let prs;
    try {
      prs = [...new Set(await prsFor(item))];
    } catch (error) {
      skip(item.root, error.message);
      continue;
    }
    // 每个 PR 单独隔离：一个读不到不影响其他 PR 的链接
    const pages = [];
    for (const pr of prs) {
      const target = comparePageFor(base, pr);
      if (!target) continue;
      try {
        if (await probe(target.result)) pages.push(target.page);
      } catch (error) {
        skip(item.root, `${pr}：${error.message}`);
      }
    }
    if (pages.length) item.compare_pages = pages;
  }
  return digest;
}

/** 命令行用：按 GitHub 关联 PR 找待手测项的 PR 号。 */
export function prsForItem(gh, item) {
  const target = parseIssueRef(item.root);
  const tasks = item.kind === 'standalone'
    ? [target]
    : readRoot(gh, target.ref).children.map(({ repo, issue }) => parseIssueRef(`${repo}#${issue.number}`));
  // 关了没合的 PR 不算：它的对照页不代表最终交付
  return tasks.flatMap((task) => linkedPulls(gh, task).filter((pr) => pr.state !== 'closed' || pr.merged).map((pr) => pr.ref));
}

export function collectManualPending(clientFor, { owners = INSTALLATION_OWNERS, onSkip = null } = {}) {
  return collectDigest(clientFor, { owners, onSkip, includeUi: false }).manual_pending;
}

export function formatManualDigest(input, { now = new Date() } = {}) {
  const manualPending = Array.isArray(input)
    ? input
    : (Array.isArray(input?.manual_pending) ? input.manual_pending : []);
  const uiWaitingConfirm = Array.isArray(input)
    ? []
    : (Array.isArray(input?.ui_waiting_confirm) ? input.ui_waiting_confirm : []);
  const uiMissingMockup = Array.isArray(input)
    ? []
    : (Array.isArray(input?.ui_missing_mockup) ? input.ui_missing_mockup : []);

  if (manualPending.length === 0 && uiWaitingConfirm.length === 0 && uiMissingMockup.length === 0) {
    return '';
  }

  const blocks = [];

  if (manualPending.length > 0) {
    const lines = [`待人工手测 issue 汇总（共 ${manualPending.length} 个）`];
    for (const item of manualPending) {
      const dateStr = formatShanghaiDate(item.verdict_at);
      const waitText = formatWaitDays(item.verdict_at, now);
      const meta = [
        `第 ${item.verdict_number} 次验收`,
        ...(dateStr ? [dateStr] : []),
        ...(waitText ? [waitText] : []),
      ].join('，');
      lines.push('');
      lines.push(`- ${item.root} ${item.title}（${meta}）`);
      if (item.url) lines.push(`  ${item.kind === 'standalone' ? '独立 issue' : '总 issue'}：${item.url}`);
      if (item.verdict_url) lines.push(`  验收评论：${item.verdict_url}`);
      for (const page of item.compare_pages ?? []) lines.push(`  对照页：${page}`);
      if (item.unchecked.length > 0) {
        lines.push('  未勾验收项：');
        for (const sc of item.unchecked) {
          lines.push(`  - [ ] ${sc.text}`);
        }
      } else {
        lines.push('  未勾验收项：无（正文已全勾，待确认关闭）');
      }
    }
    lines.push('');
    lines.push('操作：手测通过执行 `accept.mjs <issue> --manual-confirmed`；决定免测执行 `accept.mjs <issue> --apply --waive-manual`。');
    blocks.push(lines.join('\n'));
  }

  if (uiWaitingConfirm.length > 0) {
    const lines = [`等你确认的界面稿（共 ${uiWaitingConfirm.length} 个）`];
    for (const item of uiWaitingConfirm) {
      lines.push('');
      lines.push(`- ${item.ref} ${item.title}（v${item.version}）`);
      if (item.url) lines.push(`  issue：${item.url}`);
      if (item.mockup_url) lines.push(`  当前版本：${item.mockup_url}`);
      if (Array.isArray(item.points) && item.points.length > 0) {
        lines.push('  请确认：');
        for (const point of item.points) {
          lines.push(`  - ${point}`);
        }
      }
    }
    lines.push('');
    lines.push('操作：打开界面稿链接核对后，在对应 issue 回复首行「确认 v<N>」（或在 Cindy / 微信告诉 BUILD 代贴）。');
    blocks.push(lines.join('\n'));
  }

  if (uiMissingMockup.length > 0) {
    const tierLabel = (tier) => (tier === 'style' ? '样式档' : tier === 'interaction' ? '交互档' : '界面类');
    const lines = [`BUILD 在补稿（共 ${uiMissingMockup.length} 个）`];
    for (const item of uiMissingMockup) {
      lines.push('');
      lines.push(`- ${item.ref} ${item.title}（${tierLabel(item.tier)}，缺界面稿）`);
      if (item.url) lines.push(`  issue：${item.url}`);
    }
    blocks.push(lines.join('\n'));
  }

  return blocks.join('\n\n');
}

async function cli() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        owner: { type: 'string', multiple: true },
        'gh-fixture': { type: 'string' },
        now: { type: 'string' },
        json: { type: 'boolean' },
        'demo-base': { type: 'string' },
      },
    });
    if (positionals.length > 0) {
      throw new Error('用法：manual-digest.mjs [--owner <owner>] [--json] [--gh-fixture <路径>] [--now <时间>] [--demo-base <演示站根地址>]');
    }
    if (values.owner?.some((o) => !o.trim())) {
      throw new Error('--owner 需要非空的组织或用户名');
    }
    if (values['gh-fixture'] !== undefined && !values['gh-fixture'].trim()) {
      throw new Error('--gh-fixture 需要非空的夹具文件路径');
    }
    if (values.now !== undefined && (!values.now.trim() || Number.isNaN(Date.parse(values.now)))) {
      throw new Error('--now 必须是合法时间');
    }
    if (values['demo-base'] !== undefined && !/^https?:\/\/\S+$/.test(values['demo-base'].trim())) {
      throw new Error('--demo-base 需要 http(s) 开头的演示站根地址');
    }
    const owners = values.owner?.length ? values.owner.map((o) => o.trim()) : INSTALLATION_OWNERS;
    const fixtureClient = values['gh-fixture'] !== undefined ? ghRunner(values['gh-fixture'].trim()) : null;
    const now = values.now !== undefined ? new Date(values.now.trim()) : new Date();
    const clientFor = (owner) => fixtureClient ?? ghRunner(null, { owner, timeout: () => 30_000 });
    const onSkip = ({ root, reason }) => console.error(`[manual-digest] 跳过 ${root}：${reason}`);
    const digest = collectDigest(clientFor, { owners, onSkip });
    await attachComparePages(digest, {
      // 夹具模式只认显式 --demo-base，不读本机配置、不访问真实演示站
      base: fixtureClient ? (values['demo-base']?.trim() || null) : demoBase(values['demo-base']),
      prsFor: (item) => prsForItem(clientFor(item.root.split('/')[0]), item),
      probe: async (url) => Boolean(await loadRealResult(url, { onWarn: (msg) => { throw new Error(msg); } })),
      onSkip,
    });
    if (values.json) {
      console.log(JSON.stringify(digest, null, 2));
    } else {
      const text = formatManualDigest(digest, { now });
      if (text) process.stdout.write(`${text}\n`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

if (isMain(import.meta.url)) await cli();
