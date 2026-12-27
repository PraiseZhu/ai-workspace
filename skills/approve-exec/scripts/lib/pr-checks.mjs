// @ts-check
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { ghAppEnv, ghEnvFor } from './github.mjs';

export const TEST_GLOBS = ['**/*.test.*', '**/__tests__/**', 'tests/**', '**/fixtures/**'];
export const DOC_GLOBS = ['**/*.md', 'docs/**'];

function globToRegExp(pattern) {
  const escaped = pattern.replace(/\\/g, '/').replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = escaped.replace(/\*\*\//g, '\0').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\0/g, '(?:.*/)?');
  return new RegExp(`^${body}$`);
}

export function matchScopeGlob(file, pattern) {
  const f = file.replace(/^\.\//, '');
  const p = pattern.replace(/\\/g, '/');
  if (p.endsWith('/')) return f === p.slice(0, -1) || f.startsWith(p);
  if (p.endsWith('/**')) {
    const root = p.slice(0, -3);
    return f === root || f.startsWith(`${root}/`);
  }
  return globToRegExp(p).test(f);
}

/** 兼容前面含 ** 的目录 glob（如 `**\/__tests__/**`），与 exec-kind.mjs 保持一致。 */
export function matchGlob(file, glob) {
  return matchScopeGlob(file, glob.endsWith('/**') ? `${glob}/*` : glob);
}

export function outOfScope(files, scope) {
  return files.filter((f) => !(f === 'node_modules' || f.startsWith('node_modules/')) && !scope.some((g) => matchScopeGlob(f, g)));
}

/**
 * 范围外且已写说明的文件做撞车判定（纯函数，原技能仓 #114）：
 * 三种撞车来源：1) 同一总 issue 下未关闭兄弟子 issue 的范围；2) 同仓另一个开着的任务 PR 改动文件；3) 仓库卡 hot_files。
 * 任一来源读不到（lookupErrors 非空）时 fail-closed，所有待判文件都进 colliding 交 lead。
 */
export function detectScopeCollisions({ files, siblings = [], openPrFiles = [], hotFiles = [], lookupErrors = [] }) {
  const safe = [];
  const colliding = [];
  for (const rawFile of files) {
    const file = rawFile.replace(/^\.\//, '');
    const reasons = [];
    for (const s of siblings) {
      if ((s.scope ?? []).some((g) => matchGlob(file, g))) {
        reasons.push(`与兄弟子 issue ${s.ref} 范围重叠`);
      }
    }
    for (const p of openPrFiles) {
      if ((p.files ?? []).some((pf) => pf.replace(/^\.\//, '') === file)) {
        reasons.push(`与同仓开着的任务 PR #${p.pr}${p.ref ? `（${p.ref}）` : ''} 改动同一文件`);
      }
    }
    for (const h of hotFiles) {
      if (matchGlob(file, h.path)) {
        reasons.push(`命中仓库卡热点文件 ${h.path}`);
      }
    }
    for (const err of lookupErrors) {
      reasons.push(`无法核对撞车：${err}`);
    }
    if (reasons.length) colliding.push({ file: rawFile, reasons });
    else safe.push(rawFile);
  }
  return { safe, colliding };
}

function normalizePatch(patch) {
  if (typeof patch !== 'string' || !patch.trim()) return null;
  return patch.replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@.*$/gm, '@@').trim();
}

const fileRecordKey = (f) => `${f.filename}\0${f.previous_filename ?? ''}`;

/**
 * 复核档只算 PR 自己相对目标分支的改动（原技能仓 #114 SC1）：
 * 过滤掉同步目标分支带进来的其他 PR 的文件；prOwnFiles 读不到时保守回退到全量 comparedFiles。
 * 只有路径完全一致（改动后路径一致，改名时改名前路径也一致）的记录才用于「与 acceptedHead 一致」排除或给删行数封顶；
 * 路径记录对不上的（例如 compare 报 removed+added 而 PR 整体报 renamed）按对比条目原样保留，不封顶删行数。
 */
export function filterRecheckOwnFiles({ comparedFiles, prOwnFiles, acceptedBaseFiles = null }) {
  if (!Array.isArray(prOwnFiles)) return { files: comparedFiles, syncedCount: 0, fallback: true };
  const ownPaths = new Set();
  const ownExactMap = new Map();
  for (const f of prOwnFiles) {
    ownPaths.add(f.filename);
    if (f.previous_filename) ownPaths.add(f.previous_filename);
    ownExactMap.set(fileRecordKey(f), f);
  }
  const acceptedExactMap = new Map();
  if (Array.isArray(acceptedBaseFiles)) {
    for (const f of acceptedBaseFiles) acceptedExactMap.set(fileRecordKey(f), f);
  }
  const files = [];
  let syncedCount = 0;
  for (const f of comparedFiles) {
    const touchedByPr = ownPaths.has(f.filename) || (Boolean(f.previous_filename) && ownPaths.has(f.previous_filename));
    if (!touchedByPr) {
      syncedCount += 1;
      continue;
    }
    const key = fileRecordKey(f);
    const exactOwn = ownExactMap.get(key);
    if (!exactOwn) {
      // PR 碰了这个路径，但整体对比里的记录形态/路径对不上（如 removed+added 对上 renamed），按原对比条目保守保留。
      files.push(f);
      continue;
    }
    const exactAcc = acceptedExactMap.get(key);
    if (exactAcc && exactOwn.filename === exactAcc.filename && (exactOwn.previous_filename ?? null) === (exactAcc.previous_filename ?? null)) {
      const npOwn = normalizePatch(exactOwn.patch);
      const npAcc = normalizePatch(exactAcc.patch);
      if (npOwn !== null && npAcc !== null && npOwn === npAcc && exactOwn.status === exactAcc.status) {
        syncedCount += 1;
        continue;
      }
    }
    const deletions = typeof exactOwn.deletions === 'number' ? Math.min(f.deletions ?? 0, exactOwn.deletions) : (f.deletions ?? 0);
    files.push({ ...f, deletions });
  }
  return { files, syncedCount, fallback: false };
}

// github

/** `gh pr checks` 在有失败或进行中时退出码非 0，没有必需检查时退出码 1 且只打印一句话；这里都要拿到原样结果。 */
export function ghChecksRunner(fixturePath, issueOwner = null) {
  if (fixturePath) {
    return (args) => {
      const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
      const key = args.join(' ');
      if (!Object.hasOwn(fixture, key)) throw new Error(`gh 夹具缺少: ${key}`);
      return fixture[key];
    };
  }
  return (args) => {
    const repoIndex = args.indexOf('--repo');
    const owner = args[repoIndex + 1]?.split('/')[0];
    if (repoIndex < 0 || !owner) throw new Error('PR 检查缺少 --repo owner/repo');
    const external = issueOwner && owner.toLowerCase() !== issueOwner.toLowerCase();
    const env = external && args[0] === 'pr' && args[1] === 'checks' ? ghEnvFor(owner) : ghAppEnv(owner);
    try {
      return { status: 0, stdout: execFileSync('gh', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      }) };
    } catch (err) {
      return { status: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
    }
  };
}

function parseChecks(res) {
  const r = Array.isArray(res) ? { status: 0, stdout: JSON.stringify(res) } : res;
  const text = String(r?.stdout ?? '').trim();
  if (!text.startsWith('[')) return { none: /no required checks reported/i.test(`${text} ${r?.stderr ?? ''}`), list: [] };
  return { none: false, list: JSON.parse(text) };
}

/** 有必需检查就只看必需检查；仓库没设必需检查时看全部检查；一项检查都没有判失败。 */
export function ciVerdict(checks, repo, pr) {
  const requiredRes = checks(['pr', 'checks', String(pr), '--repo', repo, '--required', '--json', 'name,bucket']);
  const required = parseChecks(requiredRes);
  let list = required.list;
  let basis = 'required';
  if (list.length === 0 && !required.none) {
    const why = String(requiredRes?.stderr ?? requiredRes?.stdout ?? '').trim().split('\n')[0] || '没有输出';
    return { ok: false, detail: `读不到必需检查（${why}），无法确认 CI 全绿` };
  }
  if (list.length === 0) {
    list = parseChecks(checks(['pr', 'checks', String(pr), '--repo', repo, '--json', 'name,bucket'])).list;
    basis = 'all';
  }
  if (list.length === 0) return { ok: false, detail: '这个 PR 上没有任何检查，无法确认 CI 全绿' };
  const bad = list.filter((c) => !['pass', 'skipping'].includes(c.bucket));
  return bad.length
    ? { ok: false, detail: `${basis === 'required' ? '必需' : '全部'}检查未全绿：${bad.map((c) => `${c.name}=${c.bucket}`).join('、')}` }
    : { ok: true, detail: `${basis === 'required' ? '必需' : '全部（仓库未设必需检查）'}检查 ${list.length} 项全绿` };
}

/** PR 正文「验收对照」一节（到下一个标题为止）的表格里出现过的 SC 编号。 */
export function scRowsInBody(body) {
  const ids = new Set();
  let inSection = false;
  for (const line of String(body ?? '').split('\n')) {
    if (/^#{1,6}\s/.test(line)) { inSection = /^#{1,6}\s*验收对照\s*$/.test(line.trim()); continue; }
    if (!inSection) continue;
    const m = /^\s*\|\s*(?:\*\*)?(SC\d+)\b/.exec(line);
    if (m) ids.add(m[1]);
  }
  return ids;
}
