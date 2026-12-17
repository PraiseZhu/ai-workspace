import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readFilm } from './film.mjs';
import { EXIT_CODES, VsError, resolveDirectorDeviceId } from './paths.mjs';

// 视频工坊 7 个角色 → video-* 路由。档位只认路由里写的，模板不另传 effort（导演也一样）。
export const VIDEO_ROLES = Object.freeze({
  director: {
    model_group: 'video-director',
    kind: 'session',
    note: '导演 lead（每部片子一个，开在 M4 PRO；档位以路由为准，不另设）',
  },
  story: {
    model_group: 'video-story',
    kind: 'session',
    note: '编剧：故事、剧本、对白、分镜文字',
  },
  art: {
    model_group: 'video-art',
    kind: 'session',
    note: '美术：出图、挑候选、首尾帧、润色超分',
  },
  make: {
    model_group: 'video-make',
    kind: 'session',
    note: '制作：出视频、代码渲染、剪辑合成、配乐',
  },
  qc: {
    model_group: 'video-qc',
    kind: 'worker',
    permission_mode: 'bypassPermissions',
    note: '首位看图验片员（不放导演所用模型家族）',
  },
  'qc-b': {
    model_group: 'video-qc-b',
    kind: 'worker',
    permission_mode: 'bypassPermissions',
    note: '第二位看图验片员（主角脸部特写双人复核，只验定稿版和样片）',
  },
  tweak: {
    model_group: 'video-tweak',
    kind: 'session',
    note: '小改：参数调整、单镜头小修、素材打标签',
  },
});

// 模板里绝不出现的参数：出现任一项就说明模型、引擎、电脑或档位被写死，路由托管失效。
// （导演会话的 device 是「开在哪台电脑」，不是模型位置，不在此列。）
export const FORBIDDEN_DISPATCH_FIELDS = Object.freeze([
  'model',
  'agent',
  'agent_kind',
  'provider_id',
  'provider_device_id',
  'agent_device_id',
  'effort',
]);

export const WORKERS_FILE = 'workers.jsonl';

export function assertVideoRoute(modelGroup) {
  const value = String(modelGroup ?? '').trim();
  if (!value.startsWith('video-') || value.startsWith('praise-')) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_VIDEO_ROUTE',
      `视频工坊只能使用 video-* 路由，禁止使用：${value}`,
      { model_group: value },
    );
  }
  return value;
}

function assertRole(role) {
  const spec = Object.prototype.hasOwnProperty.call(VIDEO_ROLES, role) ? VIDEO_ROLES[role] : null;
  if (!spec) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'UNKNOWN_VIDEO_ROLE',
      `未知的视频工坊角色：${role}（可用：${Object.keys(VIDEO_ROLES).join(', ')}）`,
    );
  }
  return spec;
}

function workerLabel(role, codename) {
  const slug = `${role}-${codename}`.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-');
  return slug.slice(0, 32).replace(/-+$/, '') || role;
}

export function buildDispatchTemplate(role, params = {}, opts = {}) {
  const spec = assertRole(role);
  assertVideoRoute(spec.model_group);

  const codename = params.codename || 'sample-film';
  const mmdd = params.mmdd || '0101';
  const projectPath = params.project_path || '';
  const record = `派完把回执交给 vs.mjs dispatch record --film <片子目录> --role ${role} --receipt <回执 JSON>，登记进 ${WORKERS_FILE}`;

  if (role === 'director') {
    const device = resolveDirectorDeviceId(opts);
    const title = params.title || `lead-${codename}丨${mmdd}`;
    const message =
      params.message ||
      [
        `视频开工：${params.film_title || codename}（${codename}）`,
        `设定：${params.setting || '按片子 film.json 与镜头契约执行'}`,
        `用户原话：${params.user_words || ''}`,
        '先把你的会话地址写进 film.json 的 director_session，status 改 active',
      ].join('\n');
    return {
      role,
      kind: spec.kind,
      note: spec.note,
      device,
      model_group: spec.model_group,
      title,
      project_path: projectPath,
      message,
      send_to_session: { device, model_group: spec.model_group, title, project_path: projectPath, message },
      forbidden: [...FORBIDDEN_DISPATCH_FIELDS],
      record,
    };
  }

  const label = params.label || workerLabel(role, codename);
  const workingDir = params.working_dir || projectPath;

  if (spec.kind === 'worker') {
    const prompt = params.prompt || `按验片包内 questions.json 完成 ${codename} 的独立看图验片并输出 vision.json`;
    return {
      role,
      kind: spec.kind,
      note: spec.note,
      model_group: spec.model_group,
      working_dir: workingDir,
      permission_mode: spec.permission_mode,
      prompt,
      create_worker: { role, label, model_group: spec.model_group, working_dir: workingDir, initial_task: prompt },
      forbidden: [...FORBIDDEN_DISPATCH_FIELDS],
      record,
    };
  }

  const title = params.title || `${role}-${codename}丨${mmdd}`;
  const message =
    params.message ||
    `视频开工：${codename}（角色 ${role}）\n按镜头契约执行；下单前过门禁，做完最后一行写【已收尾】。`;
  return {
    role,
    kind: spec.kind,
    note: spec.note,
    model_group: spec.model_group,
    title,
    project_path: projectPath,
    message,
    send_to_session: { model_group: spec.model_group, title, project_path: projectPath, message },
    create_worker: { role, label, model_group: spec.model_group, working_dir: workingDir, initial_task: message },
    forbidden: [...FORBIDDEN_DISPATCH_FIELDS],
    record,
  };
}

export function buildAllDispatchTemplates(params = {}, opts = {}) {
  const templates = {};
  for (const role of Object.keys(VIDEO_ROLES)) {
    templates[role] = buildDispatchTemplate(role, params, opts);
  }
  return templates;
}

export function shanghaiMmdd(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit' })
    .formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value || '00';
  return `${get('month')}${get('day')}`;
}

// 按片子目录出模板：代号与片名取 film.json，项目目录取片子目录，日期按 Asia/Shanghai。
export function buildFilmDispatchTemplate(filmDir, role, { now = new Date(), env = process.env, configPath, prompt, message } = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  return buildDispatchTemplate(
    role,
    {
      codename: film.codename,
      film_title: film.title,
      mmdd: shanghaiMmdd(now),
      project_path: dir,
      working_dir: dir,
      ...(prompt ? { prompt } : {}),
      ...(message ? { message } : {}),
    },
    { env, configPath },
  );
}

// ---------------------------------------------------------------- 回执登记

const ID_KEYS = [
  ['worker_id', 'worker_id'],
  ['workerId', 'worker_id'],
  ['session_id', 'session_id'],
  ['worker_session_id', 'session_id'],
  ['sessionId', 'session_id'],
];

// 路由托管时 get_session_runtime 读回 route_source.managed_by === 'model-group'；
// 为空或别的值都说明模型、电脑被写死，路由撞额度时不能接替。
export const ROUTE_MANAGED_BY = 'model-group';

// 回执可能是 create_worker / send_to_session 的返回，也可能是 get_task_digest 的读回；
// 字段位置不一，按广度优先找第一处同名键。
function findFirst(root, predicate, maxDepth = 6) {
  const queue = [{ node: root, depth: 0 }];
  const seen = new Set();
  while (queue.length > 0) {
    const { node, depth } = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    for (const [k, v] of Object.entries(node)) {
      const hit = predicate(k, v);
      if (hit !== undefined) return hit;
    }
    if (depth >= maxDepth) continue;
    for (const v of Object.values(node)) {
      if (v && typeof v === 'object') queue.push({ node: v, depth: depth + 1 });
    }
  }
  return undefined;
}

function routeIdOf(value) {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object' && typeof value.id === 'string') return value.id.trim();
  return '';
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function extractReceiptFields(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'BAD_RECEIPT', '回执必须是 JSON 对象');
  }
  // 键存在就取它的值（哪怕是空），不再往下找：空 managed_by 不能被更深处的同名键「补上」。
  const modelGroup = findFirst(receipt, (k, v) => (k === 'model_group' || k === 'modelGroup' ? routeIdOf(v) : undefined));
  const managedBy = findFirst(receipt, (k, v) =>
    k === 'managed_by' || k === 'managedBy' ? (typeof v === 'string' ? v.trim() : '') : undefined,
  );
  const ids = {};
  for (const [key, outKey] of ID_KEYS) {
    if (ids[outKey]) continue;
    const v = findFirst(receipt, (k, val) => (k === key ? nonEmptyString(val) : undefined));
    if (v) ids[outKey] = v;
  }
  const device = findFirst(receipt, (k, v) =>
    ['execution_device_id', 'execution_device', 'device_id', 'device'].includes(k) ? nonEmptyString(v) : undefined,
  );
  const label = findFirst(receipt, (k, v) => (k === 'label' ? nonEmptyString(v) : undefined));
  return {
    model_group: modelGroup || null,
    managed_by: managedBy || null,
    ids,
    device: device || null,
    label: label || null,
  };
}

function parseReceipt(raw) {
  if (raw && typeof raw === 'object') return raw;
  const text = String(raw ?? '').trim();
  if (!text || text === 'true') {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_RECEIPT', 'dispatch record 需要 --receipt <回执 JSON 文件或 JSON 文本>');
  }
  let body = text;
  if (!text.startsWith('{')) {
    const path = resolve(text);
    if (!existsSync(path)) throw new VsError(EXIT_CODES.ERROR, 'RECEIPT_NOT_FOUND', `回执文件不存在：${path}`);
    try {
      body = readFileSync(path, 'utf8');
    } catch (error) {
      throw new VsError(EXIT_CODES.ERROR, 'RECEIPT_READ_FAILED', `读取回执失败：${error.message}`);
    }
  }
  try {
    return JSON.parse(body);
  } catch (error) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'BAD_RECEIPT', `回执不是合法 JSON：${error.message}`);
  }
}

// 登记一条派工回执。路由不是该角色的 video-* 路由、或 managed_by 为空（模型或电脑被写死）一律拒收，退出码 2。
export function recordDispatchReceipt(filmDir, { role, receipt, now = new Date() } = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  if (!role || role === true) throw new VsError(EXIT_CODES.ERROR, 'MISSING_ROLE', 'dispatch record 需要 --role <角色>');
  const spec = assertRole(role);
  const doc = parseReceipt(receipt);
  const fields = extractReceiptFields(doc);

  if (!fields.model_group) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'NO_MODEL_GROUP', '回执里没有 model_group：说明派工没走路由，按写死处理', { role });
  }
  if (!fields.model_group.startsWith('video-') || fields.model_group !== spec.model_group) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'ROUTE_MISMATCH',
      `角色 ${role} 必须走 ${spec.model_group}，回执里是 ${fields.model_group}`,
      { role, expected: spec.model_group, model_group: fields.model_group },
    );
  }
  if (!fields.managed_by) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'MANAGED_BY_EMPTY',
      '回执里 managed_by 为空：模型或电脑被写死，路由不能接替；重派时只传 model_group',
      { role, model_group: fields.model_group },
    );
  }
  if (fields.managed_by !== ROUTE_MANAGED_BY) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NOT_ROUTE_MANAGED',
      `回执里 managed_by 是 ${fields.managed_by}，不是 ${ROUTE_MANAGED_BY}：没由路由托管；重派时只传 model_group`,
      { role, model_group: fields.model_group, managed_by: fields.managed_by },
    );
  }
  if (Object.keys(fields.ids).length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'NO_SESSION_ID', '回执里没有 worker_id 或 session_id，登记后对账认不出是谁', { role });
  }

  const line = {
    type: 'worker',
    role,
    model_group: fields.model_group,
    managed_by: fields.managed_by,
    ...fields.ids,
    ...(fields.device ? { device: fields.device } : {}),
    ...(fields.label ? { label: fields.label } : {}),
    film: film.codename,
    receipt_sha256: createHash('sha256').update(JSON.stringify(doc)).digest('hex'),
    recorded_at: now.toISOString(),
  };
  appendFileSync(join(dir, WORKERS_FILE), `${JSON.stringify(line)}\n`, 'utf8');
  return { ok: true, file: WORKERS_FILE, record: line };
}
