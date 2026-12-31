import { execFileSync } from 'node:child_process';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const owner = 'PraiseZhu';
const authors = new Set([owner, 'praise-qa[bot]']);
const sha = /^[a-f0-9]{40}$/;
const validRepo = /^(?![^/]+\/\.{1,2}$)[\w.-]+\/[\w.-]+$/;

function run(command, args, cwd) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };
  if (cwd) {
    for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) {
      delete env[key];
    }
  }
  return execFileSync(command, args, {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 90000,
    env, cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

class ScanError extends Error {}

function api(path, ...args) {
  for (let attempt = 0; ; attempt++) {
    try {
      return JSON.parse(run('gh', ['api', '--hostname', 'github.com', path, ...args]));
    } catch (error) {
      const status = /\(HTTP ([45]\d\d)\)\s*$/.exec(error.stderr)?.[1];
      const timeout = error.code === 'ETIMEDOUT' || /timed out|timeout|deadline exceeded/i.test(error.stderr);
      const reason = status ? 'apiError:' + status : timeout ? 'timeout' : 'incomplete';
      if (!args.length && !attempt && (reason === 'timeout' || status?.startsWith('5'))) continue;
      throw new ScanError(reason);
    }
  }
}

function list(path) {
  const rows = [];
  for (let page = 1; ; page++) {
    const batch = api(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
    if (!Array.isArray(batch)) throw Error('列表响应不完整');
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

function exclusion(repo, branch, inherited) {
  const { name, protected: guarded } = branch;
  if (name === repo.default_branch) return 'default';
  if (guarded !== false) return 'protected';
  if (/^(main$|master$|release\/|integration\/)/.test(name)) return 'reserved';
  if (inherited.has(name)) return 'upstream';
}

function classify(repo, branch, pulls) {
  const { name, commit } = branch;
  if (!sha.test(commit?.sha)) return 'unknown';
  if (pulls.some(p => p.state === 'open' && p.base?.ref === name &&
      p.base.repo?.full_name === repo.full_name)) return 'open';
  const matches = pulls.filter(p => p.head?.ref === name && p.head.repo?.full_name === repo.full_name);
  if (!matches.length) return 'noPR';
  if (matches.some(p => p.state === 'open')) return 'open';
  if (matches.some(p => !authors.has(p.user?.login))) return 'other';
  const latest = matches.sort((a,b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  if (latest.state !== 'closed' || !latest.merged_at) return 'unmerged';
  if (repo.fork && latest.base?.repo?.full_name !== repo.parent.full_name) return 'notUpstreamPR';
  return latest.head.sha === commit.sha ? 'eligible' : 'advanced';
}

function inspect(full) {
  const repo = api('repos/' + full);
  if (repo.full_name !== full || !repo.default_branch || typeof repo.fork !== 'boolean'
      || typeof repo.archived !== 'boolean') throw Error('仓库状态不完整');
  return repo;
}

function targets(repo) {
  const names = [repo.full_name];
  if (repo.fork) {
    for (const upstream of [repo.parent, repo.source]) {
      if (!validRepo.test(upstream?.full_name)) throw Error('上游信息缺失');
      if (!names.includes(upstream.full_name)) names.push(upstream.full_name);
    }
  }
  return names;
}

function remove(repo, branch, bases) {
  const full = repo.full_name;
  const ref = 'refs/heads/' + branch.name;
  const expected = branch.commit.sha;
  run('git', ['check-ref-format', ref]);
  const fresh = inspect(full);
  if (fresh.archived || fresh.id !== repo.id || fresh.default_branch === branch.name ||
      fresh.permissions?.push !== true || targets(fresh).join() !== bases.join()) return 'changed';
  for (const base of bases) {
    const head = encodeURIComponent(full.split('/')[0] + ':' + branch.name);
    if (list('repos/' + base + '/pulls?state=open&head=' + head).length) return 'open';
  }
  if (list('repos/' + full + '/pulls?state=open&base=' + encodeURIComponent(branch.name)).length) return 'open';
  const last = api('repos/' + full + '/branches/' + encodeURIComponent(branch.name));
  if (last.name !== branch.name || last.protected !== false || last.commit?.sha !== expected) return 'changed';
  // 由接收端比较旧值，覆盖最后一次读取与实际删除之间的竞态。
  const dir = mkdtempSync(join(tmpdir(), 'remote-sweep-'));
  try {
    run('git', ['init', '--bare', '--quiet', '.'], dir);
    run('git', ['push', '--force-with-lease=' + ref + ':' + expected,
      'https://github.com/' + full + '.git', ':' + ref], dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return 'deleted';
}

function scan(row, apply, daily) {
  const full = row.repo;
  const repo = inspect(full);
  const own = full.startsWith(owner + '/') && !repo.fork;
  if (repo.archived) return row.status = 'archived';
  if (repo.permissions?.push !== true) return row.status = 'noWrite';
  if (own) {
    if (typeof repo.delete_branch_on_merge !== 'boolean') throw Error('无法读取设置');
    row.setting = repo.delete_branch_on_merge ? 'enabled' : 'disabled';
    if (row.setting === 'disabled' && apply && !daily) {
      const updated = api('repos/' + full, '-X', 'PATCH', '-F', 'delete_branch_on_merge=true');
      if (updated.delete_branch_on_merge !== true) throw Error('设置失败');
      row.setting = 'enabledNow';
    }
  }
  const bases = targets(repo);
  const branches = list('repos/' + full + '/branches');
  if (!branches.length) return;
  const inherited = new Set(bases.slice(1).flatMap(base =>
    list('repos/' + base + '/branches').map(b => b.name)));
  const excluded = branches.map(branch => exclusion(repo, branch, inherited));
  const candidates = branches.filter((_, i) => !excluded[i]);
  // 本仓还要查以候选分支为目标的在途 PR。所有上游查询完成前不执行删除。
  const local = candidates.length ? list('repos/' + full + '/pulls?state=all') : [];
  const upstream = new Map();
  for (const branch of candidates) {
    const head = encodeURIComponent(full.split('/')[0] + ':' + branch.name);
    try {
      upstream.set(branch.name, bases.slice(1).flatMap(base =>
        list('repos/' + base + '/pulls?state=all&head=' + head)));
    } catch (error) {
      if (!(error instanceof ScanError && error.message === 'apiError:404')) throw error;
      row.reason = 'upstreamPullsNotFound';
      return row.status = 'upstreamUnreadable';
    }
  }
  for (const [i, branch] of branches.entries()) {
    let status = excluded[i] ?? classify(repo, branch, local.concat(upstream.get(branch.name)));
    if (apply && status === 'eligible') {
      try { status = remove(repo, branch, bases); }
      catch { status = 'deleteFailed'; }
    }
    row.counts[status] = (row.counts[status] ?? 0) + 1;
    row.branches.push({ name: branch.name, sha: branch.commit?.sha, status });
  }
}

export function sweep({ apply = false, daily = false } = {}) {
  if (api('user').login !== owner) throw Error('当前身份不匹配');
  const report = { apply, daily, repositories: [], anomalies: [] };
  const seen = new Set();
  for (const [org, affiliation] of [[owner, 'owner'], ['xindong', 'organization_member,collaborator']]) {
    let repos;
    try { repos = list('user/repos?affiliation=' + affiliation + '&sort=full_name'); }
    catch { report.anomalies.push({ org, reason: 'listFailed' }); continue; }
    for (const item of repos) {
      const full = item.full_name;
      if (!validRepo.test(full) || !full.startsWith(org + '/') || seen.has(full)) continue;
      seen.add(full);
      const row = { repo: full, status: 'ok', counts: {}, branches: [] };
      report.repositories.push(row);
      try { scan(row, apply, daily); }
      catch (error) {
        row.status = 'scanFailed';
        row.reason = error instanceof ScanError ? error.message : 'incomplete';
      }
      if (row.reason || row.counts.deleteFailed || row.setting === 'disabled'
          || (org === owner && row.status === 'noWrite')) {
        report.anomalies.push({ repo: full, status: row.status, reason: row.reason, setting: row.setting, failed: row.counts.deleteFailed });
      }
    }
  }
  return report;
}

if (isMain(import.meta.url)) {
  const flags = process.argv.slice(2);
  if (flags.some(f => !['--apply', '--daily'].includes(f))) throw Error('未知参数');
  try {
    const result = sweep({ apply: flags.includes('--apply'), daily: flags.includes('--daily') });
    console.log(JSON.stringify(result));
    if (result.anomalies.length) process.exitCode = 1;
  } catch {
    console.log(JSON.stringify({ anomalies: [{ reason: 'identityFailed' }] }));
    process.exitCode = 1;
  }
}
