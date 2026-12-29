import { checkIntents } from '../../video-studio/scripts/lib/intent.mjs';
import { LEGACY_MIGRATION_MARKER, readLegacyMigration, readPauses } from '../../video-studio/scripts/lib/film.mjs';
import { checkedFile } from '../../video-studio/scripts/lib/assets.mjs';
import { VsError } from '../../video-studio/scripts/lib/paths.mjs';

function requireRoll(ok, message) {
  if (!ok) throw new VsError(2, 'INVALID_ROLL', message);
}
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { run } from '../../film-board/scripts/lib/flow.mjs';
import { hash } from '../../film-cast/scripts/lib/trace.mjs';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const BOARD_ITEMS = [
  ['script', '故事脚本'],
  ['dialogue', '台词'],
  ['frames', '关键分镜'],
  ['segments', '分段表'],
];
const PREFLIGHT_STATES = ['confirmed', 'convert', 'need_user', 'missing'];
export const triggered = text => /^开拍[！!。]?$/.test(typeof text === 'string' ? text.trim() : '');
function cast(dir, kind) {
  const m = read(checkedFile(dir, 'manifest.json'));
  return m.kind === kind && m.phase === '已定稿' && typeof m.acceptance?.reply === 'string' && m.acceptance.reply.trim() &&
    m.acceptance.sha === hash(readFileSync(checkedFile(dir, m.preview.file))) &&
    Array.isArray(m.labels) && Array.isArray(m.images) && m.images.length > 0 &&
    m.images.length === m.labels.length && m.images.every(Boolean) && m.images.every(i => i.sha === hash(readFileSync(checkedFile(dir, i.file))));
}

function isValidBoardEntry(board, key) {
  return board?.[key]?.approval?.approved === true && (
    key === 'script'
      ? Boolean(board[key].data?.shots?.length)
      : Array.isArray(board[key].data) && (key === 'dialogue' || board[key].data.length > 0)
  );
}

function hasValidSpec(input) {
  return Boolean(
    typeof input?.spec?.model === 'string' && input.spec.model.trim() &&
    typeof input?.spec?.aspect === 'string' && /^[1-9]\d*:[1-9]\d*$/.test(input.spec.aspect) &&
    [input?.newModel, input?.newStyle].every(v => typeof v === 'boolean')
  );
}

function needsSample(input) {
  return input?.newModel !== false || input?.newStyle !== false;
}

function hasValidSample(sample) {
  if (typeof sample !== 'string' || !sample.trim()) return false;
  const st = lstatSync(sample);
  return !st.isSymbolicLink() && st.isFile() && st.size > 0;
}

function safeLstat(target) {
  try {
    return { stat: lstatSync(target, { throwIfNoEntry: false }), error: null };
  } catch (error) {
    return { stat: null, error };
  }
}

function verifyDeclaredCastAssets(dir, m) {
  if (m.preview !== undefined) {
    if (!m.preview || typeof m.preview !== 'object' || typeof m.preview.file !== 'string' || !m.preview.file.trim()) {
      return '预览总图记录无效';
    }
    const bytes = readFileSync(checkedFile(dir, m.preview.file));
    if (m.preview.sha !== undefined && hash(bytes) !== m.preview.sha) {
      return '预览总图指纹不符';
    }
  }
  for (const [field, allowNull] of [['candidates', false], ['images', true]]) {
    if (m[field] === undefined) continue;
    if (!Array.isArray(m[field])) return `${field} 格式无效`;
    for (const entry of m[field]) {
      if (entry === null && allowNull) continue;
      if (!entry || typeof entry !== 'object') return `${field} 条目无效`;
      if (entry.file !== undefined) {
        if (typeof entry.file !== 'string' || !entry.file.trim()) return `${field} 文件路径无效`;
        const bytes = readFileSync(checkedFile(dir, entry.file));
        if (entry.sha !== undefined && hash(bytes) !== entry.sha) {
          return `${field} 素材指纹不符：${entry.file}`;
        }
      }
    }
  }
  return null;
}

function inspectCast(dir, kind, label) {
  let m;
  try {
    m = read(checkedFile(dir, 'manifest.json'));
  } catch (err) {
    return { label, state: 'missing', detail: err?.message || `缺少有效的${label} manifest.json` };
  }
  if (!m || typeof m !== 'object' || Array.isArray(m) || m.kind !== kind) {
    return { label, state: 'missing', detail: `${label} manifest.json 无效或类型不符` };
  }
  try {
    if (cast(dir, kind)) {
      return { label, state: 'confirmed', detail: '已定稿并通过指纹校验' };
    }
  } catch (err) {
    return { label, state: 'missing', detail: err?.message || `${label}素材缺失或无效` };
  }
  if (typeof m.phase === 'string' && m.phase.trim() && m.phase !== '已定稿') {
    try {
      const assetErr = verifyDeclaredCastAssets(dir, m);
      if (assetErr) return { label, state: 'missing', detail: `${label}${assetErr}` };
    } catch (err) {
      return { label, state: 'missing', detail: err?.message || `${label}素材缺失或无效` };
    }
    return { label, state: 'need_user', detail: `当前阶段为「${m.phase}」，尚未定稿，需本人确认` };
  }
  if (m.phase === '已定稿' && (typeof m.acceptance?.reply !== 'string' || !m.acceptance.reply.trim())) {
    try {
      if (typeof m.preview?.file !== 'string' || !m.preview.file.trim()) {
        return { label, state: 'missing', detail: `${label}缺少预览总图` };
      }
      readFileSync(checkedFile(dir, m.preview.file));
      if (!Array.isArray(m.labels) || !Array.isArray(m.images) || !m.images.length ||
          m.images.length !== m.labels.length || !m.images.every(Boolean) ||
          !m.images.every(i => i.sha === hash(readFileSync(checkedFile(dir, i.file))))) {
        return { label, state: 'missing', detail: `${label}素材缺失或校验失败` };
      }
    } catch (err) {
      return { label, state: 'missing', detail: err?.message || `${label}素材缺失或无效` };
    }
    return { label, state: 'need_user', detail: '缺少本人确认回复' };
  }
  return { label, state: 'missing', detail: `${label}未通过定稿校验` };
}

function inspectLegacyMarker(filmDir, code) {
  if (!filmDir) return { state: 'none', error: null };
  const { stat, error } = safeLstat(join(filmDir, LEGACY_MIGRATION_MARKER));
  if (error) {
    return { state: 'invalid', error: error.message || '片子目录路径无效' };
  }
  if (!stat) {
    return { state: 'none', error: null };
  }
  try {
    const film = read(checkedFile(filmDir, 'film.json'));
    if (code !== undefined && code !== null && (typeof code !== 'string' || !code.trim() || film?.codename !== code)) {
      throw new VsError(2, 'INVALID_ROLL', '片子代号与 film.json 不一致');
    }
    checkedFile(filmDir, LEGACY_MIGRATION_MARKER);
    readLegacyMigration(filmDir, { film, required: true });
    return { state: 'valid', error: null };
  } catch (err) {
    return { state: 'invalid', error: err?.message || '迁入标记无效' };
  }
}

export function preflight(input) {
  const data = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const items = [];
  const hasExplicitFilm = data.film !== undefined && data.film !== null;
  const filmDir = hasExplicitFilm
    ? (typeof data.film === 'string' && data.film.trim() ? data.film : null)
    : (typeof data.board === 'string' && data.board.trim() ? dirname(resolve(data.board)) : null);
  const legacy = inspectLegacyMarker(filmDir, data.code);

  let filmDirError = null;
  if (hasExplicitFilm) {
    try {
      if (!filmDir) throw new VsError(2, 'INVALID_ROLL', '已有片子目录无效');
      const film = read(checkedFile(filmDir, 'film.json'));
      if (data.code !== undefined && data.code !== null &&
          (typeof data.code !== 'string' || !data.code.trim() || film?.codename !== data.code)) {
        throw new VsError(2, 'INVALID_ROLL', '片子代号与 film.json 不一致');
      }
      if (legacy.state === 'invalid') {
        throw new VsError(2, 'INVALID_ROLL', `已有片子目录的迁入标记无效：${legacy.error}`);
      }
    } catch (err) {
      filmDirError = err?.message || '已有片子目录无效';
    }
  } else if (legacy.state === 'invalid') {
    filmDirError = `片子目录的迁入标记无效：${legacy.error}`;
  }

  // 1. 分镜四份
  if (typeof data.board !== 'string' || !data.board.trim()) {
    for (const [, label] of BOARD_ITEMS) {
      items.push({ label, state: 'missing', detail: '缺少有效的分镜版本目录' });
    }
  } else {
    const { stat: boardStat, error: boardStatErr } = safeLstat(data.board);
    const { stat: approvedStat, error: approvedStatErr } = boardStatErr
      ? { stat: null, error: boardStatErr }
      : safeLstat(join(data.board, 'approved.json'));
    if (boardStatErr || approvedStatErr || (boardStat && (boardStat.isSymbolicLink() || !boardStat.isDirectory()))) {
      const detail = (boardStatErr || approvedStatErr)?.message || '分镜版本目录无效或为链接';
      for (const [, label] of BOARD_ITEMS) {
        items.push({ label, state: 'missing', detail });
      }
    } else if (!approvedStat) {
      for (const [, label] of BOARD_ITEMS) {
        if (legacy.state === 'valid') {
          items.push({ label, state: 'convert', detail: '旧片已标记迁入且分镜目录缺 approved.json，待转档' });
        } else if (legacy.state === 'invalid') {
          items.push({ label, state: 'missing', detail: `旧片迁入标记无效：${legacy.error}` });
        } else {
          items.push({ label, state: 'missing', detail: '缺少 approved.json' });
        }
      }
    } else {
      let board = null;
      let readErr = null;
      try {
        board = read(checkedFile(data.board, 'approved.json'));
      } catch (err) {
        readErr = err;
      }
      if (readErr || !board || typeof board !== 'object') {
        for (const [, label] of BOARD_ITEMS) {
          items.push({ label, state: 'missing', detail: readErr?.message || 'approved.json 无效或不可读' });
        }
      } else {
        let boardCheckErr = null;
        try {
          run('check', data.board);
        } catch (err) {
          boardCheckErr = err;
        }
        for (const [key, label] of BOARD_ITEMS) {
          if (!isValidBoardEntry(board, key)) {
            items.push({ label, state: 'missing', detail: `${label}未确认或内容缺失` });
          } else if (boardCheckErr) {
            items.push({ label, state: 'missing', detail: `分镜一致性校验未通过：${boardCheckErr.message}` });
          } else {
            items.push({ label, state: 'confirmed', detail: '已定稿并通过分镜校验' });
          }
        }
      }
    }
  }

  // 2. 三组设定
  items.push(inspectCast(data.character, '角色', '角色图'));
  items.push(inspectCast(data.props, '道具', '道具图'));
  items.push(inspectCast(data.scene, '场景', '场景图'));

  // 3. 规格
  if (hasValidSpec(data)) {
    items.push({ label: '规格', state: 'confirmed', detail: `${data.spec.model.trim()}，${data.spec.aspect}` });
  } else {
    const reasons = [];
    if (typeof data?.spec?.model !== 'string' || !data.spec.model.trim()) reasons.push('缺 model');
    if (typeof data?.spec?.aspect !== 'string' || !/^[1-9]\d*:[1-9]\d*$/.test(data.spec.aspect)) reasons.push('缺有效 aspect');
    if (typeof data?.newModel !== 'boolean') reasons.push('缺 newModel 布尔值');
    if (typeof data?.newStyle !== 'boolean') reasons.push('缺 newStyle 布尔值');
    items.push({ label: '规格', state: 'missing', detail: reasons.join('、') });
  }

  // 4. 动态试片条件
  if (!needsSample(data)) {
    items.push({ label: '动态试片', state: 'confirmed', detail: '沿用已有模型和画风，无需动态试片' });
  } else {
    let sampleOk = false;
    try {
      sampleOk = hasValidSample(data.sample);
    } catch {}
    items.push(sampleOk
      ? { label: '动态试片', state: 'confirmed', detail: '已提供有效动态试片' }
      : { label: '动态试片', state: 'missing', detail: '新模型或新画风缺少有效动态试片' });
  }

  // 5. 意图核对 g0
  if (!filmDir) {
    items.push({ label: '意图核对', state: 'missing', detail: '缺少有效的片子目录，无法核对 g0 意图清单' });
  } else {
    const intents = checkIntents(filmDir, 'g0');
    items.push(intents.ok
      ? { label: '意图核对', state: 'confirmed', detail: `g0 意图核对通过（共 ${intents.items.length} 项）` }
      : { label: '意图核对', state: 'missing', detail: intents.issues.join('、') });
  }

  // 6. 片子暂停范围
  if (!filmDir) {
    items.push({ label: '暂停范围', state: 'missing', detail: '缺少有效的片子目录，无法核对暂停范围' });
  } else {
    try {
      checkedFile(filmDir, 'pauses.jsonl', { optional: true });
      const pauses = readPauses(filmDir);
      if (!pauses.current) {
        items.push({ label: '暂停范围', state: 'confirmed', detail: '未暂停' });
      } else if (pauses.preproduction_resumed) {
        items.push({ label: '暂停范围', state: 'confirmed', detail: '仅恢复开拍前；正式下单待开拍后完整恢复' });
      } else {
        items.push({ label: '暂停范围', state: 'need_user', detail: '整片暂停中，需本人恢复' });
      }
    } catch (err) {
      items.push({ label: '暂停范围', state: 'missing', detail: err?.message || '暂停记录无效' });
    }
  }

  if (filmDirError) {
    items.push({ label: '片子目录', state: 'missing', detail: filmDirError });
  }

  const counts = Object.fromEntries(PREFLIGHT_STATES.map(state => [state, 0]));
  for (const item of items) counts[item.state] += 1;
  return {
    ready: items.length > 0 && items.every(item => item.state === 'confirmed'),
    counts,
    items,
  };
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
  requireRoll(['check', 'open', 'preflight'].includes(command), '需要 check、open 或 preflight');
  if (command === 'preflight') {
    console.log(JSON.stringify(preflight(read(file))));
  } else {
    const gh = (path, data, mode) => JSON.parse(execFileSync('gh', ['api', path,
      ...(data ? ['-X', mode || 'POST', '--input', '-'] : mode === 'pages' ? ['--paginate','--slurp'] : [])],
      {input:JSON.stringify(data), encoding:'utf8'}));
    console.log(JSON.stringify(command === 'check' ? check(read(file)) : open(read(file), gh)));
  }
}
