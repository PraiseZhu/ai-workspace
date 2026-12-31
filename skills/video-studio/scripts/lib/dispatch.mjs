import { loadQcPolicy } from './qc-policy.mjs';
import { hasLegacyDualQc, hasProduction } from './approvals.mjs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { preVersions } from './pre-budget.mjs';
import { buildShot, handoff } from './director-shot.mjs';
import { performancePlan } from './performance-plan.mjs';
import { readOrders } from './audit.mjs';
import { readPauses, checkOrderMapping, readFilm, readShots, findShot } from './film.mjs';
import { EXIT_CODES, VsError, resolveDirectorDeviceId } from './paths.mjs';

const seatChecks = () => createRequire(import.meta.url)('../../../approve-exec/scripts/lib/seat-check.mjs');
const FALLBACK_OPUS_56_RE = /(?:^|[^a-z0-9])(?:claude[-_.\s/]*)?opus[-_.\s/]*5[-_.\s]?6(?=$|[^0-9])|(?:^|[^a-z0-9])claude[-_.\s/]*5[-_.\s]?6[-_.\s/]*opus(?=$|[^0-9])/i;

function isOpus56Safe(entry) {
  try {
    return seatChecks().isOpus56(entry);
  } catch (err) {
    if (err?.code !== 'MODULE_NOT_FOUND') throw err;
    const values = [];
    if (typeof entry === 'string') values.push(entry);
    else if (entry && typeof entry === 'object') {
      if (typeof entry.model === 'string') values.push(entry.model);
      if (typeof entry.merged?.model === 'string') values.push(entry.merged.model);
      if (typeof entry.current_route?.model === 'string') values.push(entry.current_route.model);
      if (typeof entry.current_route?.merged?.model === 'string') values.push(entry.current_route.merged.model);
    }
    return values.some((v) => FALLBACK_OPUS_56_RE.test(v.trim()));
  }
}

// 未签生产定稿的旧片保留非冲突组合，禁用 Opus 5.6 主控。
const legacyCrew = {
  make: [{ model: 'gpt-6.3-astra', agentKind: 'codex' }, { model: 'gemini-4-neon', agentKind: 'acp' }],
  lead: [{ model: 'gpt-6.3-astra', agentKind: 'codex' }, { model: 'gemini-4-neon', agentKind: 'acp' }],
};
export function chooseCrew(unavailable = [], modern = false, opts = {}) {
  const routes = JSON.parse(readFileSync(new URL('../../../../sync/video-routes.json', import.meta.url)));
  const { seat, isOpus56 } = seatChecks();
  const blocked = unavailable.map(m => m.trim().toLowerCase().split('/').at(-1));
  const picks = role => ((!modern && legacyCrew[role]) || routes.routes.find(r => r.id === 'video-' + role).candidates)
    .filter(c => !isOpus56(c))
    .map(c => seat({ model: c.model, harness: c.agentKind }))
    .filter(c => !isOpus56(c) && !blocked.includes(c.model));
  const makeChoices = picks('make');
  const preferredMake = typeof opts?.makeModel === 'string' && opts.makeModel.trim()
    ? opts.makeModel.trim().toLowerCase().split('/').at(-1)
    : null;
  const make = preferredMake ? makeChoices.find(c => c.model === preferredMake) : makeChoices[0];
  const qc = picks(modern ? 'qc-b' : 'qc').filter(c => c.harness !== make?.harness);
  const lead = picks('lead').filter(c => c.harness !== make?.harness);
  if (!make || !qc.length || !lead.length) throw new VsError(2, 'WAIT_FOR_CREW', '没有完整的独立组合，等待恢复');
  return { make, qc, lead };
}

function dispatchCandidates(routeId) {
  const routes = JSON.parse(readFileSync(new URL('../../../../sync/video-routes.json', import.meta.url)));
  const { seat, isOpus56 } = seatChecks();
  const entry = routes.routes.find((r) => r.id === routeId);
  if (!entry || !Array.isArray(entry.candidates)) return [];
  return entry.candidates
    .filter((c) => !isOpus56(c))
    .map((c) => seat({ model: c.model, harness: c.agentKind }))
    .filter((c) => !isOpus56(c));
}

// 旧片裁定核验的是登记席位允许的全部来源。模板只读所选派工路由。
export function routeCandidates(routeId) {
  const candidates = dispatchCandidates(routeId);
  if (['video-qc', 'video-qc-b'].includes(routeId)) candidates.push(...dispatchCandidates('video-qc-q'));
  return candidates;
}

export function checkCrew(digests, expected = {}, modern = false, opts = {}) {
  const { digestRoute, assertIndependent } = seatChecks();
  const actual = {};
  for (const role of ['make', 'qc', 'lead']) {
    if (role !== 'make' && !digests?.[role] && !expected[role]) continue;
    const doc = digests?.[role];
    const route = digestRoute(JSON.stringify(doc), role, expected[role]?.session_id);
    if (role !== 'make') assertIndependent(actual.make, route);
    const makeModel = !modern ? (actual.make || route).model : undefined;
    const crew = chooseCrew([], modern, makeModel ? { makeModel } : {});
    const allowed =
      role === 'qc' && !modern && opts?.qcRoute === 'video-qc-b'
        ? dispatchCandidates('video-qc-b').filter((c) => c.harness !== actual.make.harness)
        : role === 'qc' && modern && opts?.legacyDualQc && opts?.qcRoute === 'video-qc'
          ? dispatchCandidates('video-qc').filter((c) => c.harness !== actual.make.harness)
          : [crew[role]].flat();
    if (role === 'qc' && (!modern || opts.legacyDualQc) && route.model === 'qwen4-35b-a3b') {
      allowed.push(...dispatchCandidates('video-qc-q'));
    }
    if (!allowed.some(c => c.model === route.model && c.harness === route.harness))
      throw new VsError(2, 'WAIT_FOR_CREW', '实际派工不在允许组合内，换人或等待');
    actual[role] = { ...route, session_id: doc.session_id };
    if (expected[role] && (expected[role].model !== route.model || expected[role].harness !== route.harness))
      throw new VsError(2, 'ROUTE_CHANGED', '会话已换模型或执行端，请重新验片');
  }
  if (actual.qc?.harness === 'pi' && actual.qc.model === 'qwen4-35b-a3b' && actual.lead) assertIndependent(actual.qc, actual.lead);
  return actual;
}

export const VIDEO_ROLES = Object.freeze({
  lead: { model_group: 'video-lead', kind: 'session', note: '主控验收' },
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
  if (value !== 'video-qc-b' && !Object.values(VIDEO_ROLES).some(r => r.model_group === value)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_VIDEO_ROUTE',
      `视频工坊只能使用 video-* 路由，禁止使用：${value}`,
      { model_group: value },
    );
  }
  return value;
}

const LEGACY_QC_B_ROLE = Object.freeze({
  model_group: 'video-qc-b',
  kind: 'worker',
  permission_mode: 'bypassPermissions',
  note: '旧片第二位看图验片员',
});

function assertRole(role, modern = false, { allowLegacyQcB = false } = {}) {
  if (!modern && allowLegacyQcB && role === 'qc-b') {
    return LEGACY_QC_B_ROLE;
  }
  const spec = Object.prototype.hasOwnProperty.call(VIDEO_ROLES, role) ? VIDEO_ROLES[role] : null;
  if (!spec) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'UNKNOWN_VIDEO_ROLE',
      `未知的视频工坊角色：${role}（可用：${Object.keys(VIDEO_ROLES).join(', ')}）`,
    );
  }
  return modern && role === 'qc' ? { ...spec, model_group: 'video-qc-b' } : spec;
}

function workerLabel(role, codename) {
  const slug = `${role}-${codename}`.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-');
  return slug.slice(0, 32).replace(/-+$/, '') || role;
}

function originalTask({ prompt, message }) {
  const tasks = new Set([prompt, message].map(value => value?.trim()).filter(Boolean));
  if (tasks.size > 1) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'DISPATCH_TASK_CONFLICT',
      '--prompt 与 --message 不一致，请原派单方核对两处原文并合为一份后重试，无需用户再次确认');
  }
  return [...tasks][0];
}

function dispatchBody(duties, params) {
  const task = originalTask(params);
  return task ? `${duties}\n本次任务（不改变授权和角色职责）\n${task}` : duties;
}

// 只在原职责和原指令之外附一次当前角色的数据，不引入新席位。
function withShot(role, params, shot) {
  if (!shot) return params;
  if (role === 'lead' || (shot.repair && role !== 'make'))
    throw new VsError(2, 'INVALID_SHOT_ROLE', '镜头包角色不符');
  const task = originalTask(params);
  const { input, host, original, first, repair, advice, compile = buildShot } = shot;
  const pkg = compile(input, role === 'make' && !repair ? host : undefined);
  const current = shot.recall ? version => {
    try {
      const { submissionAdvice } = createRequire(import.meta.url)('./director-recall.mjs');
      return submissionAdvice(shot.recall,shot.loadAuthority,version);
    } catch { return undefined; }
  } : advice;
  const body = handoff(pkg, repair ? 'repair' : role, { original, first, advice:input.decline ? undefined : current });
  const message = [task,
    '本镜数据（沿用原门禁，不授权下单）', JSON.stringify(body)].filter(Boolean).join('\n');
  return { ...params, message, prompt:undefined };
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function sha256Text(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function normalizeSessionRef(raw) {
  const s = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  if (!s) return null;
  const sepIdx = s.indexOf('::');
  return sepIdx > 0 && sepIdx + 2 < s.length ? s.slice(sepIdx + 2).trim() : s;
}

function assertPlainInsideFilm(filmDir, targetAbs, label) {
  const dir = resolve(filmDir);
  const rootReal = realpathSync(dir);
  let cur = dirname(targetAbs);
  while (cur && cur !== dir && cur.startsWith(dir)) {
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      break;
    }
    if (st.isSymbolicLink()) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}路径经过符号链接目录：${cur}`);
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const st = lstatSync(targetAbs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'SYMLINK_FORBIDDEN', `${label}必须是片子目录内的普通文件`);
  }
  const realTarget = realpathSync(targetAbs);
  const rel = relative(rootReal, realTarget);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'PATH_OUTSIDE_FILM', `${label}越出片子目录`);
  }
}

export function readWorkers(filmDir) {
  const dir = resolve(filmDir);
  const workersPath = join(dir, WORKERS_FILE);
  if (!existsSync(workersPath)) return [];
  assertPlainInsideFilm(dir, workersPath, WORKERS_FILE);
  return readFileSync(workersPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new VsError(EXIT_CODES.ERROR, 'CORRUPT_WORKERS', `${WORKERS_FILE} 第 ${idx + 1} 行不是合法 JSON：${err.message}`);
      }
    });
}

export function defaultVisionOutputPath(packPath, route, seat) {
  const cleanPackPath = typeof packPath === 'string' && packPath.trim() ? packPath.trim() : '';
  const cleanRoute = typeof route === 'string' && route.trim()
    ? route.trim().replace(/[^a-zA-Z0-9._-]+/g, '-')
    : '';
  if (!cleanRoute) return `${cleanPackPath}/out/vision.json`;
  return `${cleanPackPath}/out/vision-${cleanRoute}${seat ? '-' + seat : ""}.json`;
}

export function readQcPackMeta(filmDir, shotId, attempt, route = null) {
  const dir = resolve(filmDir);
  const cleanShot = typeof shotId === 'string' && shotId.trim() ? shotId.trim() : '';
  if (!cleanShot || /[\\/]/.test(cleanShot) || cleanShot === '.' || cleanShot === '..') {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_SHOT', `镜头号无效：${String(shotId ?? '')}`);
  }
  const att = Number(attempt);
  if (!Number.isInteger(att) || att < 1) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_ATTEMPT', '--attempt 必须是正整数');
  }
  const shot = findShot(readShots(dir), cleanShot);
  const packPath = `qc/${cleanShot}/v${att}/pack`;
  const visionPath = defaultVisionOutputPath(packPath, route);
  const questionsAbs = join(dir, 'qc', cleanShot, `v${att}`, 'pack', 'questions.json');
  if (!existsSync(questionsAbs)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'PACK_NOT_FOUND', `找不到验片包：${packPath}（请先运行 vs.mjs qc pack）`, {
      shot: cleanShot,
      attempt: att,
      pack_path: packPath,
    });
  }
  assertPlainInsideFilm(dir, questionsAbs, `${packPath}/questions.json`);
  let qDoc;
  try {
    qDoc = JSON.parse(readFileSync(questionsAbs, 'utf8'));
  } catch (err) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'BAD_PACK', `验片包 questions.json 不是合法 JSON：${err.message}`);
  }
  const packId = typeof qDoc?.pack_id === 'string' && qDoc.pack_id.trim() ? qDoc.pack_id.trim() : '';
  if (!packId) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'BAD_PACK', `验片包 ${packPath}/questions.json 缺少 pack_id`);
  }
  return {
    shot: cleanShot,
    shot_obj: shot,
    attempt: att,
    pack_id: packId,
    pack_path: packPath,
    vision_path: visionPath,
  };
}

export function buildFixedQcPrompt({ codename, route, shotId, attempt, packId, packPath, visionPath }) {
  const cleanCode = typeof codename === 'string' && codename.trim() ? codename.trim() : '';
  const cleanRoute = typeof route === 'string' && route.trim() ? route.trim() : '';
  const cleanShot = typeof shotId === 'string' && shotId.trim() ? shotId.trim() : '';
  const att = Number(attempt);
  if (!cleanCode || !cleanRoute || !cleanShot || !Number.isInteger(att) || att < 1) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_QC_PROMPT_ARGS', '生成固定验片派单正文需要 codename、route、shotId 与正整数 attempt');
  }
  const cleanPackPath = typeof packPath === 'string' && packPath.trim() ? packPath.trim() : `qc/${cleanShot}/v${att}/pack`;
  const cleanVisionPath = typeof visionPath === 'string' && visionPath.trim() ? visionPath.trim() : defaultVisionOutputPath(cleanPackPath, cleanRoute);
  const cleanPackId = typeof packId === 'string' && packId.trim() ? packId.trim() : '';
  return [
    `按验片包内 questions.json 完成 ${cleanCode} 的独立看图验片并输出 vision.json`,
    '派单方：本段制作会话（仅照模板原文派发，严禁改动派单正文）',
    `验片路由：${cleanRoute}`,
    `镜头与尝试：${cleanShot} / v${att}`,
    ...(cleanPackId ? [`验片包编号：${cleanPackId}`] : []),
    `验片包路径：${cleanPackPath}`,
    `答卷输出路径：${cleanVisionPath}`,
    ...(/vision-video-qc-b-[12]\.json$/.test(cleanVisionPath)
      ? ['使用新会话，独占创建答卷文件（wx），已存在则报错退出，禁止覆盖。'] : []),
    '仅读取上述验片包目录内的文件并按 questions.json 规则作答，将结果写入上述答卷输出路径（以本路径为准）；不读包外文件，不询问确认。',
  ].join('\n');
}

export function buildDispatchTemplate(role, params = {}, opts = {}) {
  const spec = assertRole(role, opts.modern, { allowLegacyQcB: Boolean(opts.allowLegacyQcB) });
  assertVideoRoute(spec.model_group);
  params = withShot(role, params, opts.shot);

  const codename = params.codename || 'sample-film';
  const mmdd = params.mmdd || '0101';
  const projectPath = params.project_path || '';
  const record = `派完把回执交给 vs.mjs dispatch record --film <片子目录> --role ${role} --receipt <回执 JSON>，登记进 ${WORKERS_FILE}`;

  if (role === 'lead') {
    const device = resolveDirectorDeviceId(opts);
    const title = params.title || `lead-${codename}丨${mmdd}`;
    const message = dispatchBody([
      `视频开工：${params.film_title || codename}（${codename}）`,
      `设定：${params.setting || '按片子 film.json 与镜头契约执行'}`,
      `用户原话：${params.user_words || ''}`,
      '先把你的会话地址写进 film.json 的 director_session，status 改 active',
    ].join('\n'), params);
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
    const packShot = nonEmptyString(params.shot_id ?? params.shot);
    const hasPackDispatch = Boolean(
      packShot || params.attempt !== undefined || nonEmptyString(params.pack_path) || nonEmptyString(params.vision_path),
    );
    const dispatcherSession = nonEmptyString(params.dispatcher_session);
    if (hasPackDispatch) {
      if (originalTask(params)) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'FIXED_QC_PROMPT_FORBIDDEN',
          '段内验片派单正文固定，禁止通过 --prompt 或 --message 修改派单正文',
        );
      }
      const att = Number(params.attempt);
      if (!packShot || !Number.isInteger(att) || att < 1) {
        throw new VsError(EXIT_CODES.ERROR, 'INVALID_QC_PROMPT_ARGS', '段内验片派单需要 shot 与正整数 attempt');
      }
      const packPath = nonEmptyString(params.pack_path) || `qc/${packShot}/v${att}/pack`;
      const visionPath = nonEmptyString(params.vision_path) || defaultVisionOutputPath(packPath, spec.model_group);
      const packId = nonEmptyString(params.pack_id);
      const prompt = buildFixedQcPrompt({
        codename,
        route: spec.model_group,
        shotId: packShot,
        attempt: att,
        packId,
        packPath,
        visionPath,
      });
      const promptSha256 = sha256Text(prompt);
      const fixedRecord = `派完把回执与实际派单正文交给 vs.mjs dispatch record --film <片子目录> --role ${role} --receipt <回执 JSON> --dispatcher <制作会话> --shot ${packShot} --attempt ${att} --prompt-file <实际派单正文文件> --digests <回执 JSON>，登记进 ${WORKERS_FILE}`;
      return {
        role,
        kind: spec.kind,
        note: spec.note,
        dispatcher_role: 'make',
        dispatcher: '本段制作会话',
        ...(dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
        fixed_prompt: true,
        prompt_sha256: promptSha256,
        shot: packShot,
        attempt: att,
        ...(packId ? { pack_id: packId } : {}),
        pack_path: packPath,
        vision_path: visionPath,
        model_group: spec.model_group,
        working_dir: workingDir,
        permission_mode: spec.permission_mode,
        prompt,
        create_worker: { role, label, model_group: spec.model_group, working_dir: workingDir, initial_task: prompt },
        forbidden: [...FORBIDDEN_DISPATCH_FIELDS],
        record: fixedRecord,
      };
    }
    const prompt = dispatchBody(`按验片包内 questions.json 完成 ${codename} 的独立看图验片并输出 vision.json\n派单方：本段制作会话`, params);
    return {
      role,
      kind: spec.kind,
      note: spec.note,
      dispatcher_role: 'make',
      dispatcher: '本段制作会话',
      ...(dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
      prompt_sha256: sha256Text(prompt),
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
  const message = dispatchBody(
    `视频开工：${codename}（角色 ${role}）\n按镜头契约执行；下单前过门禁，做完最后一行写【已收尾】。`, params);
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
export function buildFilmDispatchTemplate(
  filmDir,
  role,
  { now = new Date(), env = process.env, configPath, pubPath, prompt, message, digests, shot, shotId, attempt, packId, dispatcher, plan, qwen = false, unavailable = [] } = {},
) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  if (Object.hasOwn(film, 'remote'))
    throw new VsError(2, 'WAIT_FOR_CREW', '云端模式只按整组实际回执核验，不通过旧片入口另派');
  if (role !== 'qc-b') assertRole(role);
  const approvalOpts = { env, configPath, ...(pubPath ? { pubPath } : {}) };
  const modern = hasProduction(dir, approvalOpts);
  const legacyDualQc = modern && hasLegacyDualQc(dir, approvalOpts);
  const isLegacyFilm = !modern || legacyDualQc;
  const alternate = qwen && isLegacyFilm && ['qc', 'qc-b'].includes(role);
  if (qwen && !alternate) throw new VsError(2, 'INVALID_VIDEO_ROUTE', 'Qwen4 仅供旧片 qc 或 qc-b 改派');
  const isDualQcRole = legacyDualQc && (role === 'qc' || role === 'qc-b');
  const roleSpec = assertRole(role, isDualQcRole ? false : modern, { allowLegacyQcB: (isLegacyFilm && role === 'qc-b') || alternate });
  const checkOpts = isDualQcRole
    ? { legacyDualQc: true, qcRoute: role === 'qc-b' ? 'video-qc-b' : 'video-qc' }
    : !modern && role === 'qc-b'
      ? { qcRoute: 'video-qc-b' }
      : {};
  const actual = role === 'qc' || role === 'qc-b' || digests ? checkCrew(digests, {}, modern, checkOpts) : null;
  // 开拍前没有制作回执时，不用假设的制作席位排除主控。
  const preLead = !modern && role === 'lead' && preVersions(dir).length > 0;
  const crew = preLead || alternate ? null : chooseCrew(
    unavailable,
    modern,
    !modern && actual?.make?.model ? { makeModel: actual.make.model } : {},
  );
  if (shot) {
    const base = findShot(readShots(dir), shot.input.draft.shot);
    shot = { ...shot,input:{ ...shot.input,base } };
  }
  const hasPackRef = shotId !== undefined || attempt !== undefined || packId !== undefined;
  let packMeta = null;
  if (hasPackRef) {
    if (role !== 'qc' && role !== 'qc-b') {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_PACK_ROLE', '--shot / --attempt / --pack-id 仅限 qc 或 qc-b 派单使用');
    }
    if (!nonEmptyString(shotId) || attempt === undefined) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_PACK_REF', '段内验片派单需要同时提供 --shot 与正整数 --attempt');
    }
    packMeta = readQcPackMeta(dir, shotId, attempt, roleSpec.model_group);
    if (nonEmptyString(packId) && nonEmptyString(packId) !== packMeta.pack_id) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'PACK_ID_MISMATCH', `验片包编号不符（期望 ${packMeta.pack_id}，传入 ${packId}）`);
    }
  }
  const dispatcherSession = nonEmptyString(dispatcher) || nonEmptyString(actual?.make?.session_id) || nonEmptyString(packMeta?.shot_obj?.owner);
  const baseParams = {
    codename: film.codename,
    film_title: film.title,
    mmdd: shanghaiMmdd(now),
    project_path: dir,
    working_dir: dir,
    ...(prompt ? { prompt } : {}),
    ...(message ? { message } : {}),
    ...(dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
    ...(packMeta ? {
      shot_id: packMeta.shot,
      attempt: packMeta.attempt,
      pack_id: packMeta.pack_id,
      pack_path: packMeta.pack_path,
    } : {}),
  };
  const routeAllowed = (routeId) => {
    const blockedModels = unavailable.map((m) => String(m).trim().toLowerCase().split('/').at(-1));
    const cands = dispatchCandidates(routeId).filter(
      (c) => (!actual?.make || (c.harness !== actual.make.harness && (!preLead || c.model !== actual.make.model))) && !blockedModels.includes(c.model),
    );
    if (!cands.length) throw new VsError(2, 'WAIT_FOR_CREW', '没有完整的独立组合，等待恢复');
    return cands.map((c) => `${c.harness}/${c.model}`);
  };
  if (plan !== undefined && role !== 'make') throw new VsError(2, 'INVALID_PLAN_ROLE', '计划仅供 make');
  if (alternate) {
    const allowed = routeAllowed('video-qc-q');
    const tpl = buildDispatchTemplate(role, baseParams, { shot, env, configPath, allowLegacyQcB: true });
    return {
      ...tpl, model_group: 'video-qc-q', route: tpl.model_group, allowed_readbacks: allowed,
      create_worker: { ...tpl.create_worker, model_group: 'video-qc-q' },
    };
  }
  const assertVacant = path => {
    if (lstatSync(join(dir, path), { throwIfNoEntry: false }))
      throw new VsError(2, 'VISION_OUTPUT_EXISTS', '答卷已存在，禁止覆盖：' + path);
  };
  if (isLegacyFilm && role === 'qc-b') {
    if (packMeta) assertVacant(packMeta.vision_path);
    return {
      allowed_readbacks: routeAllowed('video-qc-b'),
      ...buildDispatchTemplate('qc-b', baseParams, { shot, env, configPath, modern: false, allowLegacyQcB: true }),
    };
  }
  if (plan !== undefined) {
    if (shot || !plan)
      throw new VsError(2, 'INVALID_PLAN_ROLE', '制作计划仅供 make 单独使用');
    const rows = readOrders(dir);
    checkOrderMapping(film.codename, rows);
    if (rows.some(r => r.type === 'remote-order' || r.type === 'remote-ledger'))
      throw new VsError(2, 'REMOTE_REQUIRED', '远程回执不能回退本地派发');
    const { batches, ...progress } = performancePlan(plan, {
      film, board:readShots(dir), rows, paused:readPauses(dir).current || film.status === 'paused',
    });
    const task = originalTask(baseParams);
    const templates = batches.map(work => {
      const segment = work[0].group.segment;
      const message = [task, '仅做本段所列工作，准备不下单，量产仍须通过原门禁。', JSON.stringify(work)]
        .filter(Boolean).join('\n');
      return { segment, allowed_readbacks:[crew.make].flat().map(c => c.harness + '/' + c.model),
        ...buildDispatchTemplate(role, { ...baseParams, prompt:undefined, message,
          title:'make-' + film.codename + '-' + segment + '丨' + baseParams.mmdd }, { modern }) };
    });
    return { ...progress, templates };
  }
  if (isDualQcRole && role === 'qc' && packMeta) {
    const first = dispatchCandidates('video-qc')[0];
    const allowed = routeAllowed('video-qc');
    // 无签署策略的旧迁入包保留原组合模板。
    if (!allowed.includes(first.harness + '/' + first.model)) {
      const policy = loadQcPolicy(dir, approvalOpts);
      if (policy) {
        if (!policy.same_model_arbiter_shots.includes(packMeta.shot)) {
          throw new VsError(2, 'WAIT_FOR_CREW', 'video-qc 首选候选与制作同框架，托管派发排除不了');
        }
        const route = 'video-qc-b';
        const readers = routeAllowed(route);
        const head = dispatchCandidates(route)[0];
        if (!readers.includes(head.harness + '/' + head.model) || head.model === actual.make.model)
          throw new VsError(2, 'WAIT_FOR_CREW', 'video-qc-b 首选候选不可用');
        const buildSeat = seat => {
          const vision_path = defaultVisionOutputPath(packMeta.pack_path, route, seat);
          assertVacant(vision_path);
          const label = workerLabel('qc-b-' + seat, film.codename);
          return {
            allowed_readbacks: readers,
            ...buildDispatchTemplate('qc-b', { ...baseParams, label, vision_path },
              { shot, env, configPath, modern: false, allowLegacyQcB: true }),
          };
        };
        return { ...buildSeat(1), dual_qc: true, required_routes: [route, route], secondary: buildSeat(2) };
      }
    }
  }
  if (isDualQcRole && packMeta) {
    assertVacant(packMeta.vision_path);
    assertVacant(defaultVisionOutputPath(packMeta.pack_path, 'video-qc-b'));
  }
  const primary = {
    allowed_readbacks: preLead ? routeAllowed('video-lead') : isDualQcRole
      ? routeAllowed('video-qc')
      : [crew[role]].flat().map((c) => `${c.harness}/${c.model}`),
    ...buildDispatchTemplate(role, baseParams, { shot, env, configPath, modern: isDualQcRole ? false : modern }),
  };
  if (isDualQcRole && role === 'qc') {
    const secondary = {
      allowed_readbacks: routeAllowed('video-qc-b'),
      ...buildDispatchTemplate('qc-b', baseParams, { shot, env, configPath, modern: false, allowLegacyQcB: true }),
    };
    return {
      ...primary,
      dual_qc: true,
      required_routes: ['video-qc', 'video-qc-b'],
      secondary,
    };
  }
  return primary;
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

// ---------------------------------------------------------------- 本机路由绑定只读读回（ACP 回执缺 model_group 兜底）

export const BINDINGS_FILE_NAME = 'model-group-session-bindings.json';
const CINDY_DB_NAME_RE = /^cindy-[^.]+\.db$/;

function defaultCindyAppDataDir(env = process.env) {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support');
  if (process.platform === 'win32') return env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return env.XDG_CONFIG_HOME || join(homedir(), '.config');
}

function isPlainRegularFile(filePath) {
  try {
    const st = lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function collectCandidateDataDirs({ env = process.env, cindyDataDir } = {}) {
  const explicitDir = cindyDataDir || env?.VIDEO_STUDIO_CINDY_DATA_DIR;
  if (explicitDir && String(explicitDir).trim()) {
    return [resolve(String(explicitDir).trim())];
  }
  const appData = defaultCindyAppDataDir(env);
  return [join(appData, 'CindyGlobal'), join(appData, 'Cindy')];
}

function discoverBindingFiles({ env = process.env, configPath, bindingsPath, cindyDataDir } = {}) {
  const explicitBindings = bindingsPath || env?.VIDEO_STUDIO_CINDY_BINDINGS_PATH;
  if (explicitBindings && String(explicitBindings).trim()) {
    const abs = resolve(String(explicitBindings).trim());
    return isPlainRegularFile(abs) ? [abs] : [];
  }
  const files = [];
  for (const dataDir of collectCandidateDataDirs({ env, cindyDataDir })) {
    const direct = join(dataDir, BINDINGS_FILE_NAME);
    if (isPlainRegularFile(direct)) files.push(direct);
    const ownersDir = join(dataDir, 'owners');
    let entries = [];
    try {
      entries = readdirSync(ownersDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      const candidate = join(ownersDir, ent.name, BINDINGS_FILE_NAME);
      if (isPlainRegularFile(candidate)) files.push(candidate);
    }
  }
  return files;
}

export function discoverCindyDbFile({ env = process.env, cindyDataDir, cindyDbPath } = {}) {
  if (cindyDbPath && String(cindyDbPath).trim()) {
    const abs = resolve(String(cindyDbPath).trim());
    return isPlainRegularFile(abs) ? abs : null;
  }
  const explicitDataDir = cindyDataDir || env?.VIDEO_STUDIO_CINDY_DATA_DIR;
  if (!explicitDataDir && env?.CINDY_DB_PATH && String(env.CINDY_DB_PATH).trim()) {
    const abs = resolve(String(env.CINDY_DB_PATH).trim());
    return isPlainRegularFile(abs) ? abs : null;
  }
  for (const dataDir of collectCandidateDataDirs({ env, cindyDataDir })) {
    let names = [];
    try {
      names = readdirSync(dataDir);
    } catch {
      continue;
    }
    const found = names
      .filter((name) => CINDY_DB_NAME_RE.test(name))
      .map((name) => join(dataDir, name))
      .filter((p) => isPlainRegularFile(p) && lstatSync(p).size > 0);
    if (found.length > 1) throw new VsError(EXIT_CODES.CHECK_FAILED, 'db_ambiguous', '找到多个 Cindy 会话库');
    if (found.length === 1) return found[0];
  }
  return null;
}

function lookupWorkerSessionIdsFromDb(workerId, opts = {}) {
  const dbFile = discoverCindyDbFile(opts);
  if (!dbFile) return [];
  const auxSize = (suffix) => {
    try {
      const st = lstatSync(`${dbFile}${suffix}`);
      return st.isFile() ? st.size : -1;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      return -1;
    }
  };
  if (auxSize('-journal')) return [];
  const wal = auxSize('-wal');
  const immutable = !wal;
  if (!immutable && auxSize('-shm') == null) return [];

  let DatabaseSync;
  const origEmit = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const msg = typeof warning === 'string' ? warning : warning?.message;
    if (/SQLite/i.test(String(msg ?? ''))) return;
    return origEmit.call(process, warning, ...args);
  };
  try {
    DatabaseSync = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
  } catch {
    return [];
  } finally {
    process.emitWarning = origEmit;
  }

  let db;
  try {
    const location = immutable ? `${pathToFileURL(dbFile).href}?mode=ro&immutable=1` : dbFile;
    db = new DatabaseSync(location, { readOnly: true, timeout: 3000 });
    const cols = new Set(db.prepare('PRAGMA table_info("orca_workers")').all().map((r) => r.name));
    if (!cols.has('id') || !cols.has('session_id')) return [];
    const selectCols = cols.has('remote_session_id') ? 'session_id, remote_session_id' : 'session_id';
    const row = db.prepare(`SELECT ${selectCols} FROM orca_workers WHERE id = ?`).get(workerId);
    if (!row) return [];
    const out = [];
    if (typeof row.session_id === 'string' && row.session_id.trim()) out.push(row.session_id.trim());
    if (typeof row.remote_session_id === 'string' && row.remote_session_id.trim()) {
      out.push(row.remote_session_id.trim());
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on read-only db
    }
  }
}

function safeFiniteNumber(v, fallback = null) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function addCandidateSessionIds(set, rawId) {
  const s = nonEmptyString(rawId);
  if (!s) return;
  set.add(s);
  const sepIdx = s.indexOf('::');
  if (sepIdx > 0 && sepIdx + 2 < s.length) {
    set.add(s.slice(sepIdx + 2).trim());
  }
}

// 只读本机 Cindy 的 model-group-session-bindings.json（必要时辅以只读 SQLite 从 worker_id 找 session_id）。
// 仅认 selection.type === 'route' 且未被 detached 的记录；
// worker_id 与 session_id 关联冲突、或不同会话读出不同路由时一律返回 null（保守拒收）。
export function lookupLocalSessionModelGroup(ids = {}, opts = {}) {
  const receiptSessionCandidates = new Set();
  addCandidateSessionIds(receiptSessionCandidates, ids?.session_id);

  const workerSessionCandidates = new Set();
  if (ids?.worker_id) {
    addCandidateSessionIds(workerSessionCandidates, ids.worker_id);
    const dbSessions = lookupWorkerSessionIdsFromDb(ids.worker_id, opts);
    if (dbSessions.length > 0 && receiptSessionCandidates.size > 0) {
      const dbSet = new Set();
      for (const sid of dbSessions) addCandidateSessionIds(dbSet, sid);
      const linked = [...receiptSessionCandidates].some((sid) => dbSet.has(sid));
      if (!linked) return null;
    }
    for (const sid of dbSessions) {
      addCandidateSessionIds(workerSessionCandidates, sid);
    }
  }

  const candidates = new Set([...receiptSessionCandidates, ...workerSessionCandidates]);
  if (candidates.size === 0) return null;

  const files = discoverBindingFiles(opts);
  const matchesBySid = new Map();
  for (const filePath of files) {
    let doc;
    try {
      doc = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
    const bindings = doc?.bindings;
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) continue;
    const detached = doc?.detached && typeof doc.detached === 'object' && !Array.isArray(doc.detached) ? doc.detached : {};

    for (const sid of candidates) {
      if (!Object.prototype.hasOwnProperty.call(bindings, sid)) continue;
      const entry = bindings[sid];
      if (!entry || typeof entry !== 'object') continue;
      const boundAt = entry.at === undefined ? 0 : safeFiniteNumber(entry.at, null);
      if (boundAt === null) continue;
      if (Object.prototype.hasOwnProperty.call(detached, sid)) {
        const detachedAt = safeFiniteNumber(detached[sid], null);
        if (detachedAt === null || detachedAt >= boundAt) continue;
      }
      const sel = entry.selection;
      if (!sel || typeof sel !== 'object' || sel.type !== 'route') continue;
      const routeId = nonEmptyString(sel.id);
      if (!routeId) continue;
      const list = matchesBySid.get(sid) || [];
      list.push({ model_group: routeId, at: boundAt, file: filePath });
      matchesBySid.set(sid, list);
    }
  }

  if (matchesBySid.size === 0) return null;
  const resolvedRoutes = new Set();
  for (const list of matchesBySid.values()) {
    list.sort((a, b) => b.at - a.at);
    const top = list[0];
    if (list.some((m) => m.at === top.at && m.model_group !== top.model_group)) {
      return null;
    }
    resolvedRoutes.add(top.model_group);
  }
  if (resolvedRoutes.size !== 1) return null;
  return { model_group: [...resolvedRoutes][0], source: 'local_bindings' };
}

const RECEIPT_MODEL_KEYS = new Set(['model', 'model_id', 'modelId', 'actual_model', 'selected_model']);
const RECEIPT_ROUTE_KEYS = new Set(['current_route', 'route', 'merged']);

function hasForbiddenReceiptModel(root, maxDepth = 12) {
  if (!root || typeof root !== 'object') return isOpus56Safe(root);
  const queue = [{ node: root, depth: 0 }];
  const seen = new Set();
  while (queue.length > 0) {
    const { node, depth } = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (!Array.isArray(node) && isOpus56Safe(node)) return true;
    if (Array.isArray(node)) {
      if (depth < maxDepth) {
        for (const item of node) {
          if (item && typeof item === 'object') queue.push({ node: item, depth: depth + 1 });
        }
      }
      continue;
    }
    for (const [k, v] of Object.entries(node)) {
      if (RECEIPT_MODEL_KEYS.has(k) && typeof v === 'string' && isOpus56Safe(v)) return true;
      if (RECEIPT_ROUTE_KEYS.has(k) && v && typeof v === 'object' && isOpus56Safe(v)) return true;
      if (depth < maxDepth && v && typeof v === 'object') {
        queue.push({ node: v, depth: depth + 1 });
      }
    }
  }
  return false;
}

const RECEIPT_PROMPT_KEYS = new Set(['initial_task', 'prompt', 'first_message', 'last_user_ask']);

export function collectReceiptPromptTexts(root, maxDepth = 8) {
  const found = [];
  if (!root || typeof root !== 'object') return found;
  const queue = [{ node: root, depth: 0 }];
  const seen = new Set();
  while (queue.length > 0) {
    const { node, depth } = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      if (depth < maxDepth) {
        for (const item of node) {
          if (item && typeof item === 'object') queue.push({ node: item, depth: depth + 1 });
        }
      }
      continue;
    }
    for (const [k, v] of Object.entries(node)) {
      if (RECEIPT_PROMPT_KEYS.has(k) && typeof v === 'string' && v.trim()) {
        found.push({ key: k, value: v });
      } else if (depth < maxDepth && v && typeof v === 'object') {
        queue.push({ node: v, depth: depth + 1 });
      }
    }
  }
  return found;
}

// 宿主摘要会折叠空白并可能截断，只校对展示内容，不代替原文指纹。
export function matchesPromptSummary(prompt, summary) {
  const expected = prompt.replace(/\s+/g, ' ').trim();
  const actual = summary.replace(/\s+/g, ' ').trim();
  if (!actual.endsWith('…')) return actual === expected;
  const prefix = actual.slice(0, -1);
  return prefix.length > 0 && expected.startsWith(prefix);
}

function resolvePromptEvidence({ prompt, promptFile, promptSha256, receiptPrompts = [] }) {
  const fullHashes = [];
  const summaries = [];
  const textSources = new Set();
  for (const item of receiptPrompts) {
    if (item.key === 'last_user_ask') {
      summaries.push(item.value);
      continue;
    }
    fullHashes.push(sha256Text(item.value));
    textSources.add('receipt');
  }
  if (prompt !== undefined && prompt !== true) {
    fullHashes.push(sha256Text(String(prompt)));
    textSources.add('text');
  }
  if (nonEmptyString(promptFile)) {
    const abs = resolve(promptFile);
    if (!existsSync(abs)) throw new VsError(EXIT_CODES.ERROR, 'PROMPT_FILE_NOT_FOUND', `派单正文文件不存在：${abs}`);
    fullHashes.push(sha256Text(readFileSync(abs, 'utf8')));
    textSources.add('text');
  }
  let explicitSha = null;
  if (nonEmptyString(promptSha256)) {
    const clean = promptSha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(clean)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'BAD_PROMPT_SHA256', `派单正文指纹不是合法 64 位 SHA-256：${promptSha256}`);
    }
    explicitSha = clean;
  }
  const allHashes = [...fullHashes, ...(explicitSha ? [explicitSha] : [])];
  if (allHashes.length === 0 && summaries.length === 0) {
    return { sha256: null, source: null, summaries };
  }
  if (new Set(allHashes).size > 1) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'PROMPT_SHA_CONFLICT', '实际派单正文与传入的派单指纹不一致');
  }
  const source =
    textSources.size === 0
      ? 'sha_only'
      : textSources.has('receipt') && textSources.has('text')
        ? 'receipt+text'
        : textSources.has('receipt')
          ? 'receipt'
          : 'text';
  return { sha256: allHashes[0] || null, source, summaries };
}

// 登记一条派工回执。路由不是该角色的 video-* 路由、或 managed_by 为空（模型或电脑被写死）一律拒收，退出码 2。
// ACP 等引擎回执缺 model_group 但带 managed_by=model-group 与执行者/会话编号时，只读本机绑定文件读回路由后再校验。
export function recordDispatchReceipt(
  filmDir,
  {
    role,
    receipt,
    dispatcher,
    shot,
    shotId,
    attempt,
    packId,
    prompt,
    promptFile,
    promptSha256,
    digests,
    now = new Date(),
    env = process.env,
    configPath,
    pubPath,
    bindingsPath,
    cindyDataDir,
    cindyDbPath,
  } = {},
) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  if (Object.hasOwn(film, 'remote'))
    throw new VsError(2, 'WAIT_FOR_CREW', '云端模式只按整组实际回执核验，不通过旧片入口另派');
  if (!role || role === true) throw new VsError(EXIT_CODES.ERROR, 'MISSING_ROLE', 'dispatch record 需要 --role <角色>');
  const approvalOpts = { env, configPath, ...(pubPath ? { pubPath } : {}) };
  const modern = hasProduction(dir, approvalOpts);
  const legacyDualQc = modern && hasLegacyDualQc(dir, approvalOpts);
  const spec = assertRole(role, legacyDualQc ? false : modern, { allowLegacyQcB: true });
  const doc = parseReceipt(receipt);
  if (hasForbiddenReceiptModel(doc)) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'FORBIDDEN_MODEL_ROLE',
      `Opus 5.6 禁止担任视频工坊角色 ${role}`,
      { role },
    );
  }
  const fields = extractReceiptFields(doc);

  if (!fields.managed_by) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'MANAGED_BY_EMPTY',
      '回执里 managed_by 为空：模型或电脑被写死，路由不能接替；重派时只传 model_group',
      { role, ...(fields.model_group ? { model_group: fields.model_group } : {}) },
    );
  }
  if (fields.managed_by !== ROUTE_MANAGED_BY) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NOT_ROUTE_MANAGED',
      `回执里 managed_by 是 ${fields.managed_by}，不是 ${ROUTE_MANAGED_BY}：没由路由托管；重派时只传 model_group`,
      { role, ...(fields.model_group ? { model_group: fields.model_group } : {}), managed_by: fields.managed_by },
    );
  }

  let modelGroup = fields.model_group;
  let modelGroupSource = modelGroup ? 'receipt' : null;
  if (!modelGroup && Object.keys(fields.ids).length > 0) {
    const readback = lookupLocalSessionModelGroup(fields.ids, {
      env,
      bindingsPath,
      cindyDataDir,
      cindyDbPath,
    });
    if (readback?.model_group) {
      modelGroup = readback.model_group;
      modelGroupSource = readback.source;
    }
  }

  if (!modelGroup) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'NO_MODEL_GROUP',
      '回执里没有 model_group，且本机路由绑定也未读回：说明派工没走路由，按写死处理',
      { role },
    );
  }
  const alternate = modelGroup === 'video-qc-q' && (!modern || legacyDualQc) && ['qc', 'qc-b'].includes(role);
  if (!alternate && modelGroup !== spec.model_group) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'ROUTE_MISMATCH',
      `角色 ${role} 必须走 ${spec.model_group}，实际读到的是 ${modelGroup}`,
      { role, expected: spec.model_group, model_group: modelGroup, ...(modelGroupSource ? { model_group_source: modelGroupSource } : {}) },
    );
  }
  if (Object.keys(fields.ids).length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'NO_SESSION_ID', '回执里没有 worker_id 或 session_id，登记后对账认不出是谁', { role });
  }

  const isQcRole = role === 'qc' || role === 'qc-b';
  const targetShot = nonEmptyString(shot ?? shotId);
  const hasPackRef = Boolean(targetShot || attempt !== undefined || nonEmptyString(packId));
  const explicitDispatcher = nonEmptyString(dispatcher);
  const parsedDigests = digests ? parseReceipt(digests) : null;
  const verifierDigestForPrompt = parsedDigests
    ? (role === 'qc-b' ? parsedDigests.qc_b || parsedDigests['qc-b'] || parsedDigests.qc : parsedDigests.qc) || null
    : null;
  const receiptPrompts = isQcRole && hasPackRef ? [
    ...collectReceiptPromptTexts(doc),
    ...(verifierDigestForPrompt ? collectReceiptPromptTexts(verifierDigestForPrompt) : []),
  ] : [];
  const promptEvidence = resolvePromptEvidence({ prompt, promptFile, promptSha256, receiptPrompts });
  const promptSha = promptEvidence.sha256;
  const promptSource = promptEvidence.source;
  const hasSegmentQcFields = Boolean(hasPackRef || promptSha || explicitDispatcher || parsedDigests);

  let packMeta = null;
  let dispatcherSession = null;
  let verifierSession = null;
  let makerRoute = null;
  let verifierRoute = null;
  let expectedPromptText = null;
  let expectedPromptSha = null;

  if (hasSegmentQcFields) {
    if (!isQcRole) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SEGMENT_QC_ROLE', '段内验片派单登记仅适用于 qc 或 qc-b 角色');
    }
    if (hasPackRef) {
      if (!targetShot || attempt === undefined) {
        throw new VsError(EXIT_CODES.ERROR, 'MISSING_PACK_REF', '段内验片登记需要同时提供 --shot 与正整数 --attempt');
      }
      packMeta = readQcPackMeta(dir, targetShot, attempt, spec.model_group);
      if (nonEmptyString(packId) && nonEmptyString(packId) !== packMeta.pack_id) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'PACK_ID_MISMATCH', `验片包编号不符（期望 ${packMeta.pack_id}，传入 ${packId}）`);
      }
      if (!promptSha) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'MISSING_PROMPT_SHA256', '段内验片登记必须提供实际派单正文（回执内 initial_task 或 --prompt / --prompt-file）');
      }
      if (promptSource === 'sha_only') {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'PROMPT_TEXT_REQUIRED',
          '段内验片登记必须核对实际派单正文（回执内 initial_task 或 --prompt / --prompt-file），禁止仅传 --prompt-sha256',
        );
      }
    }

    const digestMakeSid = nonEmptyString(parsedDigests?.make?.session_id);
    if (explicitDispatcher && digestMakeSid && normalizeSessionRef(explicitDispatcher) !== normalizeSessionRef(digestMakeSid)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'DISPATCHER_MISMATCH',
        `派单方会话 ${explicitDispatcher} 与 digests.make.session_id（${digestMakeSid}）不一致`,
      );
    }
    dispatcherSession = explicitDispatcher || digestMakeSid || null;
    if (packMeta && !dispatcherSession) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'MISSING_DISPATCHER', '段内验片登记必须提供派单方制作会话（--dispatcher 或 digests.make.session_id）');
    }
    if (packMeta && nonEmptyString(packMeta.shot_obj?.owner) && normalizeSessionRef(packMeta.shot_obj.owner) !== normalizeSessionRef(dispatcherSession)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'DISPATCHER_NOT_SHOT_OWNER',
        `派单方会话 ${dispatcherSession} 不是镜头 ${packMeta.shot} 的制作会话（${packMeta.shot_obj.owner}）`,
      );
    }

    verifierSession = fields.ids.session_id || fields.ids.worker_id;
    if (dispatcherSession && normalizeSessionRef(verifierSession) === normalizeSessionRef(dispatcherSession)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'NOT_INDEPENDENT', '验片员会话不能与派单方制作会话相同');
    }

    const makerDigest = parsedDigests?.make || null;
    const verifierDigest =
      (role === 'qc-b'
        ? parsedDigests?.qc_b || parsedDigests?.['qc-b'] || parsedDigests?.qc
        : parsedDigests?.qc) || (doc?.current_route ? { ok: true, session_id: verifierSession, current_route: doc.current_route } : null);

    if (packMeta && (!makerDigest || !verifierDigest)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'NOT_INDEPENDENT',
        '段内验片登记必须提供制作会话与验片员的实际运行回执（--digests），以核验模型和运行框架均不同',
      );
    }
    if (makerDigest || verifierDigest) {
      if (!makerDigest || !verifierDigest) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'NOT_INDEPENDENT', '核验独立性需要同时提供制作会话与验片员回执');
      }
      const { digestRoute, assertIndependent } = seatChecks();
      try {
        makerRoute = digestRoute(JSON.stringify(makerDigest), 'make', makerDigest.session_id || dispatcherSession);
        verifierRoute = digestRoute(JSON.stringify(verifierDigest), role, verifierDigest.session_id || fields.ids.session_id);
      } catch (err) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'NOT_INDEPENDENT', err.message);
      }
      if (
        fields.ids.session_id &&
        nonEmptyString(verifierDigest.session_id) &&
        normalizeSessionRef(fields.ids.session_id) !== normalizeSessionRef(verifierDigest.session_id)
      ) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'VERIFIER_SESSION_MISMATCH', '回执中的验片员会话号与 digests 不一致');
      }
      try {
        assertIndependent(makerRoute, verifierRoute);
      } catch (err) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'NOT_INDEPENDENT', err.message, {
          maker: makerRoute,
          verifier: verifierRoute,
        });
      }
    }

    if (packMeta) {
      const seatPrompt = visionPath => buildFixedQcPrompt({
        codename: film.codename,
        route: spec.model_group,
        shotId: packMeta.shot,
        attempt: packMeta.attempt,
        packId: packMeta.pack_id,
        packPath: packMeta.pack_path,
        visionPath,
      });
      if (legacyDualQc && role === 'qc-b' && !alternate &&
          loadQcPolicy(dir, approvalOpts)?.same_model_arbiter_shots.includes(packMeta.shot)) {
        for (const seat of [1, 2]) {
          const path = defaultVisionOutputPath(packMeta.pack_path, spec.model_group, seat);
          if (sha256Text(seatPrompt(path)) === promptSha) packMeta.vision_path = path;
        }
      }
      expectedPromptText = seatPrompt(packMeta.vision_path);
      expectedPromptSha = sha256Text(expectedPromptText);
      for (const summary of promptEvidence.summaries) {
        if (!matchesPromptSummary(expectedPromptText, summary)) {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'PROMPT_SHA_CONFLICT', '回执摘要中的实际派单正文与固定模板不一致');
        }
      }
    }
  }

  const workersPath = join(dir, WORKERS_FILE);
  if (existsSync(workersPath)) assertPlainInsideFilm(dir, workersPath, WORKERS_FILE);

  const line = {
    type: 'worker',
    role,
    model_group: modelGroup,
    ...(alternate ? { route: spec.model_group } : {}),
    ...(modelGroupSource === 'local_bindings' ? { model_group_source: modelGroupSource } : {}),
    managed_by: fields.managed_by,
    ...fields.ids,
    ...(fields.device ? { device: fields.device } : {}),
    ...(fields.label ? { label: fields.label } : {}),
    ...(dispatcherSession ? { dispatcher_session: dispatcherSession } : {}),
    ...(verifierSession ? { verifier_session: verifierSession } : {}),
    ...(packMeta ? {
      shot: packMeta.shot,
      attempt: packMeta.attempt,
      pack_id: packMeta.pack_id,
      pack_path: packMeta.pack_path,
      vision_path: packMeta.vision_path,
    } : {}),
    ...(promptSha ? { prompt_sha256: promptSha } : {}),
    ...(promptSource ? { prompt_source: promptSource } : {}),
    ...(makerRoute ? { maker_route: makerRoute } : {}),
    ...(verifierRoute ? { verifier_route: verifierRoute } : {}),
    film: film.codename,
    receipt_sha256: createHash('sha256').update(JSON.stringify(doc)).digest('hex'),
    recorded_at: now.toISOString(),
  };
  appendFileSync(workersPath, `${JSON.stringify(line)}\n`, 'utf8');
  return {
    ok: true,
    file: WORKERS_FILE,
    record: line,
    ...(expectedPromptSha ? { expected_prompt_sha256: expectedPromptSha, prompt_matches_template: promptSha === expectedPromptSha } : {}),
  };
}

// 旧名只用于读历史，不能拿合并前的角色名派新任务。
export function historicalRole(group) {
  const roles = { 'video-director':'lead', 'video-story':'make', 'video-art':'make', 'video-tweak':'make',
    'video-lead':'lead', 'video-make':'make', 'video-qc':'qc', 'video-qc-b':'qc-b' };
  return Object.hasOwn(roles, group) ? roles[group] : null;
}

// roster 是订单钉住的席位，digests 是本次逐席回读。换席后须另行核准，禁止自动选备用。
export function checkRemoteCrew(roster, digests) {
  const wait = () => { throw new VsError(2, 'WAIT_FOR_CREW', '等待完整且独立的实际派工与能力回执'); };
  if (!Array.isArray(roster) || !Array.isArray(digests) || digests.length !== roster.length ||
      roster.length > 4 || roster.filter(r => r?.role === 'lead').length !== 1 ||
      !roster.some(r => r?.role === 'make') || roster.filter(r => r?.role === 'qc').length !== 1) wait();
  const routes = JSON.parse(readFileSync(new URL('../../../../sync/video-routes.json', import.meta.url)));
  const { digestRoute, assertIndependent } = seatChecks();
  const seen = new Set();
  const actual = roster.map(slot => {
    if (!['lead','make','qc'].includes(slot?.role) || !nonEmptyString(slot.session_id) ||
        seen.has(slot.session_id)) wait();
    seen.add(slot.session_id);
    const doc = digests.find(d => d?.session_id === slot.session_id);
    const route = doc?.current_route;
    const group = assertRole(slot.role, true).model_group;
    if (doc?.managed_by !== ROUTE_MANAGED_BY || doc.model_group !== group ||
        !Array.isArray(doc.capabilities) || !doc.capabilities.includes(
          { lead:'dispatch', make:'make', qc:'av' }[slot.role]) ||
        !route || !['provider_id','model','harness','at'].every(key => route[key] === slot[key])) wait();
    let observed;
    try { observed = digestRoute(JSON.stringify(doc), slot.role, slot.session_id); }
    catch { wait(); }
    const match = routes.routes.find(r => r.id === group)?.candidates.some(c =>
      c.agentKind === observed.harness && c.providerId === route.provider_id &&
      c.model === route.model && c.at === route.at);
    if (!match || (slot.role !== 'lead' && !routes.visionVerified.includes(route.model + '@' + route.at))) wait();
    return { role:slot.role, session_id:slot.session_id, model_group:group, ...observed,
      provider_id:route.provider_id, at:route.at };
  });
  for (const maker of actual.filter(s => s.role === 'make')) {
    for (const other of actual.filter(s => s.role !== 'make')) {
      try { assertIndependent(maker, other); } catch { wait(); }
    }
  }
  return actual;
}

// ---------------------------------------------------------------- 受限创作任务隔离制作入口（#692）

export const RESTRICTED_MAKE_ROLE = 'restricted-make';

const FILM_PROTECTED_FILES = Object.freeze([
  'film.json',
  'shots.json',
  'bible.json',
  'orders.jsonl',
  'workers.jsonl',
  'pauses.jsonl',
  'approvals',
  'acceptance',
]);

function loadRestrictedExecutor() {
  try {
    return createRequire(import.meta.url)('../../../../scripts/restricted-executor/index.mjs');
  } catch (err) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'ISOLATION_UNAVAILABLE',
      `受限隔离模块不可用，保持受限制作入口关闭：${err?.code || err?.message}`,
    );
  }
}

function rethrowRestrictedError(err) {
  if (err instanceof VsError) throw err;
  if (err && typeof err === 'object' && typeof err.code === 'string' && typeof err.exitCode === 'number') {
    const exit = err.exitCode === 2 ? EXIT_CODES.CHECK_FAILED : EXIT_CODES.RULE_REJECTED;
    throw new VsError(exit, err.code, err.message, err.details || {});
  }
  throw err;
}

/**
 * 仅检查明确指定的受限制作任务，返回停用原因，不生成启动命令：
 * - 拒绝非 restricted-make 角色（含 lead/qc/qc-b/普通 make）
 * - 拒绝与片子控制文件或原始资产目录重叠的输出路径
 * - 隔离未就绪、身份不可证或清单缺项时在暴露资料前即拒绝
 * - 绝不返回 bypassPermissions 或普通高权限 Worker 派工模板
 */
export function buildRestrictedMakeDispatch(
  filmDir,
  {
    role = RESTRICTED_MAKE_ROLE,
    manifest,
    executorDigest,
    controllerDigest,
    command,
    isolationProbe,
    extraProtectedPaths = [],
    checkInputExists = true,
  } = {},
) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  if (Object.hasOwn(film, 'remote')) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'WAIT_FOR_CREW', '云端模式不通过本地受限制作入口派发');
  }
  if (role !== RESTRICTED_MAKE_ROLE) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'FORBIDDEN_RESTRICTED_ROLE',
      `受限执行仅限明确指定的 ${RESTRICTED_MAKE_ROLE} 创作任务，拒绝角色：${String(role)}`,
      { role },
    );
  }
  if (!manifest || typeof manifest !== 'object') {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'MISSING_MANIFEST', '受限制作任务必须提供完整任务清单（manifest）');
  }

  const re = loadRestrictedExecutor();
  const filmProtected = [
    ...FILM_PROTECTED_FILES.map((name) => join(dir, name)),
    ...extraProtectedPaths,
  ];
  // 禁止输出目录直接落在片子根目录或覆盖原始资产/账本
  if (manifest.writable_output_dir) {
    const outAbs = resolve(String(manifest.writable_output_dir));
    if (re.pathsOverlap(outAbs, dir)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'OUTPUT_DIR_IN_FILM_ROOT',
        '受限制作任务的可写输出目录必须独立于片子目录之外，不得原地改写片子文件或原始素材',
      );
    }
  }

  let admission;
  try {
    admission = re.admitRestrictedExecution({
      manifest,
      executorDigest,
      controllerDigest,
      command,
      extraProtectedPaths: filmProtected,
      checkInputExists,
      isolationProbe,
    });
  } catch (err) {
    rethrowRestrictedError(err);
  }

  return {
    role: RESTRICTED_MAKE_ROLE,
    mode: 'disabled',
    available: false,
    gap: 'HOST_ATTESTATION_UNAVAILABLE',
    film: film.codename,
    manifest_sha256: admission.validated.manifest_sha256,
    isolation: {
      backend: admission.isolation.backend,
      platform: admission.isolation.platform,
      enforced: true,
    },
    executor: admission.executor,
    controller: admission.controller,
    forbidden: [...FORBIDDEN_DISPATCH_FIELDS, 'bypassPermissions', 'create_worker', 'send_to_session'],
    note: '真实派工与接收已关闭，须由可信宿主绑定实际执行会话并提供派工拒绝证据后才能开放。',
  };
}

/**
 * 独立主控复核受限制作交付并选择性导入批准产物。
 * 绝不覆盖片子核心控制文件（film.json / shots.json / bible.json / orders.jsonl / approvals 等）。
 */
export function acceptRestrictedMakeDelivery(
  filmDir,
  {
    manifest,
    executionReceipt,
    controllerDigest,
    executorDigest,
    deliveryManifest,
    review,
    importTargetDir,
    extraProtectedPaths = [],
  } = {},
) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const re = loadRestrictedExecutor();
  const filmProtected = [
    ...FILM_PROTECTED_FILES.map((name) => join(dir, name)),
    ...extraProtectedPaths,
  ];

  try {
    const result = re.verifyAndAcceptDelivery({
      manifest,
      executionReceipt,
      controllerDigest,
      executorDigest,
      deliveryManifest,
      review,
      importTargetDir,
      extraProtectedPaths: filmProtected,
    });
    return { ...result, film: film.codename };
  } catch (err) {
    rethrowRestrictedError(err);
  }
}
