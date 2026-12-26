import { checkIntents } from '../../video-studio/scripts/lib/intent.mjs';
import { LEGACY_MIGRATION_MARKER, readLegacyMigration } from '../../video-studio/scripts/lib/film.mjs';
import { checkedFile } from '../../video-studio/scripts/lib/assets.mjs';
import { VsError } from '../../video-studio/scripts/lib/paths.mjs';

function requireRoll(ok, message) {
  if (!ok) throw new VsError(2, 'INVALID_ROLL', message);
}
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { run } from '../../film-board/scripts/lib/flow.mjs';
import { hash } from '../../film-cast/scripts/lib/trace.mjs';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
export const triggered = text => /^开拍[！!。]?$/.test(typeof text === 'string' ? text.trim() : '');
function cast(dir, kind) {
  const m = read(checkedFile(dir, 'manifest.json'));
  return m.kind === kind && m.phase === '已定稿' && typeof m.acceptance?.reply === 'string' && m.acceptance.reply.trim() &&
    m.acceptance.sha === hash(readFileSync(checkedFile(dir, m.preview.file))) &&
    Array.isArray(m.labels) && Array.isArray(m.images) && m.images.length > 0 &&
    m.images.length === m.labels.length && m.images.every(Boolean) && m.images.every(i => i.sha === hash(readFileSync(checkedFile(dir, i.file))));
}

function checkExistingFilmDir(filmDir, code) {
  requireRoll(typeof filmDir === 'string' && filmDir.trim(), '已有片子目录无效');
  let film;
  try {
    film = read(checkedFile(filmDir, 'film.json'));
  } catch {
    requireRoll(false, '已有片子目录缺少有效的 film.json');
  }
  requireRoll(typeof film?.codename === 'string' && film.codename.trim() && film.codename === code,
    '片子代号与 film.json 不一致');
  if (existsSync(join(filmDir, LEGACY_MIGRATION_MARKER))) {
    try {
      checkedFile(filmDir, LEGACY_MIGRATION_MARKER);
      readLegacyMigration(filmDir, { film, required: true });
    } catch (err) {
      requireRoll(false, `已有片子目录的迁入标记无效：${err.message}`);
    }
  }
}

export function check(input) {
  requireRoll(triggered(input.text), '仅明确的开拍指令可开单');
  const missing = [];
  function need(label, test) {
    try { if (test()) return; } catch {}
    missing.push(label);
  }
  let board;
  try { board = read(join(input.board, 'approved.json')); } catch {}
  for (const [key, label] of Object.entries({script:'故事脚本', dialogue:'台词', frames:'关键分镜', segments:'分段表'})) {
    need(label, () => board[key].approval?.approved === true && (key === 'script' ? board[key].data.shots.length :
      Array.isArray(board[key].data) && (key === 'dialogue' || board[key].data.length)));
  }
  need('角色图', () => cast(input.character, '角色'));
  need('道具和场景图', () => cast(input.props, '道具') && cast(input.scene, '场景'));
  need('规格', () => input.spec.model.trim() && /^[1-9]\d*:[1-9]\d*$/.test(input.spec.aspect) &&
    [input.newModel, input.newStyle].every(v => typeof v === 'boolean'));
  if (input.newModel !== false || input.newStyle !== false) {
    need('动态试片', () => statSync(input.sample).isFile() && statSync(input.sample).size);
  }
  requireRoll(!missing.length, '缺少或无效：' + missing.join('、'));
  run('check', input.board);
  requireRoll(typeof input.code === 'string' && /^[\w-]+$/.test(input.code), '缺少或无效的片子代号');
  if (input.film !== undefined && input.film !== null) {
    checkExistingFilmDir(input.film, input.code);
  }
  const intents = checkIntents(input.film ?? dirname(resolve(input.board)), 'g0');
  requireRoll(intents.ok, intents.issues.join('、'));
  return {
    code: input.code,
    revision: basename(input.board),
    segments: board.segments.data,
    ...(input.film !== undefined && input.film !== null ? { film: input.film } : {}),
  };
}

export function render({repo, code, revision, segments}, parent, numbers = []) {
  const fields = {repo, code, revision, parent, priority:'P2', reason:'开拍', destination:'当前用户设备',
    references: code + '/' + revision, duration: segments.at(-1).end_sec};
  const template = name => readFileSync(new URL('../../video-studio/templates/task/film-' + name + '.md', import.meta.url), 'utf8');
  const fill = (body, extra) => body.replace(/{{(\w+)}}/g, (_, k) => {
    const v = {...fields, ...extra}[k];
    requireRoll(v != null, '缺模板字段 ' + k);
    return String(v);
  });
  const rows = numbers.map((n, i) => '| #' + n + ' | 第 ' + (i+1) + ' 段 | ' + repo + ' | A | 无 |');
  const root = fill(template('parent').replace(/^\| #{{segmentIssue}}.*\n\| #{{cutIssue}}.*$/m, rows.join('\n')));
  const children = parent ? segments.map((s, i) => fill(template('segment'), {
    segment: String(i+1), interval: s.start_sec + '–' + s.end_sec + ' 秒，镜头 ' + s.ids.join('、'),
  })) : [];
  return { root: root + '\n## 授权单\n\n{"entries":[],"admin":false,"changeCI":false,"revoked":false}\n', children };
}

export function open(input, gh) {
  const plan = {...check(input), repo: input.repo};
  const { repo, code, revision } = plan;
  requireRoll(typeof repo === 'string' && /^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo), '仓库名无效');
  const repoMeta = gh('repos/' + repo);
  requireRoll(repoMeta?.private === true && repoMeta.full_name === repo, '只允许私有仓');
  const api = 'repos/' + repo + '/issues';
  const name = code + ' ' + revision;
  const existing = gh(api + '?state=all&per_page=100', undefined, 'pages');
  const duplicate = existing.flat().some(issue => {
    if (issue.pull_request || !issue.title.endsWith(name)) return false;
    const prefix = issue.title.slice(0, -name.length);
    return !prefix || /[：:\s]$/.test(prefix);
  });
  requireRoll(!duplicate, '已开单，核对原单后继续，禁止重复开单');
  // 最后才把标题切到总单，避免并行派单读到不完整的依赖关系。
  const parent = gh(api, { title: '[筹备] 视频开拍：' + name, body: render(plan).root });
  const route = api + '/' + parent.number;
  const ids = render(plan, parent.number).children.map((body, i) => {
    const child = gh(api, {title: '[子' + (i+1) + '/' + plan.segments.length + '] 第' + (i+1) + '段：' + name, body});
    gh(route + '/sub_issues', {sub_issue_id: child.id});
    return child.number;
  });
  gh(route, {title:'[总] 视频开拍：' + name, body:render(plan, parent.number, ids).root}, 'PATCH');
  return { message:'批准执行 ' + repo + '#' + parent.number, children:ids };
}

if (isMain(import.meta.url)) {
  const [, , command, file] = process.argv;
  requireRoll(['check', 'open'].includes(command), '需要 check 或 open');
  const gh = (path, data, mode) => JSON.parse(execFileSync('gh', ['api', path,
    ...(data ? ['-X', mode || 'POST', '--input', '-'] : mode === 'pages' ? ['--paginate','--slurp'] : [])],
    {input:JSON.stringify(data), encoding:'utf8'}));
  console.log(JSON.stringify(command === 'check' ? check(read(file)) : open(read(file), gh)));
}
