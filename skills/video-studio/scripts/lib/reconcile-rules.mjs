// 视频对账期限表与到期动作计算（纯函数，不读盘、不写盘、不调用网络）。
//
// 输入是 vs-reconcile.mjs 采集的「片子快照」，输出是按 key 排序的到期动作列表。
// 同一份快照 + 同一组选项（含 at）永远得到逐字节相同的输出。
import { effectiveOrders } from './audit.mjs';
import { createRequire } from 'node:module';
import { foldNextSteps } from './next-step.mjs';

const seatChecks = () => createRequire(import.meta.url)('../../../approve-exec/scripts/lib/seat-check.mjs');
const FALLBACK_OPUS_56_RE = /(?:^|[^a-z0-9])(?:claude[-_.\s/]*)?opus[-_.\s/]*5[-_.\s]?6(?=$|[^0-9])|(?:^|[^a-z0-9])claude[-_.\s/]*5[-_.\s]?6[-_.\s/]*opus(?=$|[^0-9])/i;

export const MINUTE = 60;
export const HOUR = 60 * MINUTE;

export const DEFAULT_QUEUE_TIMEOUT_SEC = 30 * MINUTE;
export const UNKNOWN_ACCEPTANCE_SEC = 2 * HOUR;
export const DISK_LOW_GB = 50;
export const BUDGET_WARN_RATIO = 0.8;
export const LATE_CLASH_REPEAT_SEC = 20 * MINUTE;

const IMAGE_STEP_RE = /^(gen|keyframe|polish|upscale)([_-].*)?$/;
const MEDIA_STEP_RE = /^(video|voice|tts|transcribe|audio)([_-].*)?$/;
const CLIP_STEP_RE = /^(video|render)([_-].*)?$/;
const PREVIEW_STEP_RE = /preview/;
const LOCAL_STEPS = new Set(['render']);
const STARTED_STATES = new Set(['running', 'started', 'generating', 'done']);

// 期限表：上一版工作流方案附 A.6 的 12 行，按方案 Step 6 第 2 点删 2 行（Colab 残留、渲染心跳：
// 做法 C 改为本机 three.js 同步渲染，没有心跳文件）、加 2 行（关卡 0 裁定、验片报告无效），
// 再加方案附 D.1「排队超时」、#338「干活的会话没登记」、#907「本版下一步到期」，共 15 行。顺序即文档顺序。
export const DEADLINE_TABLE = Object.freeze([
  {
    id: 'image_uncollected',
    wait: '出图（含润色、超分）已下单、没收取',
    role: 'owner',
    deadline_sec: 10 * MINUTE,
    action: 'collect',
    action_zh: '收取',
    origin: 'A.6',
  },
  {
    id: 'media_uncollected',
    wait: '视频、配音、转写已下单、没收取',
    role: 'owner',
    deadline_sec: 20 * MINUTE,
    repeat_sec: 20 * MINUTE,
    action: 'collect',
    action_zh: '收取',
    origin: 'A.6',
  },
  {
    id: 'external_stale',
    wait: '任一外部任务超过 2 小时没结果',
    role: 'director',
    deadline_sec: 2 * HOUR,
    action: 'check_order',
    action_zh: '查单（不重发）',
    origin: 'A.6',
  },
  {
    id: 'queue_timeout',
    wait: '已接单但排队超过 30 分钟（初值，试跑后调）',
    role: 'director',
    deadline_sec: DEFAULT_QUEUE_TIMEOUT_SEC,
    action: 'check_same_order_and_library',
    action_zh: '导演查同一单和素材库',
    origin: 'D.1',
  },
  {
    id: 'qc_missing',
    wait: '片段已到、没有验片报告',
    role: 'producer',
    deadline_sec: 10 * MINUTE,
    action: 'qc',
    action_zh: '验片',
    origin: 'A.6',
  },
  {
    id: 'owner_idle',
    wait: '执行会话 6 小时没有新产物',
    role: 'owner',
    deadline_sec: 6 * HOUR,
    action: 'probe',
    action_zh: '探活',
    origin: 'A.6',
  },
  {
    id: 'assemble_due',
    wait: '全部镜头验片通过、没有新母版',
    role: 'director',
    deadline_sec: 30 * MINUTE,
    action: 'assemble',
    action_zh: '合成',
    origin: 'A.6',
  },
  {
    id: 'gate_pending',
    wait: '关卡请求（关卡 1、2、3 与预算、外传、改范围）24 小时没结果',
    role: 'director',
    deadline_sec: 24 * HOUR,
    once: true,
    action: 'remind_gate',
    action_zh: '催关卡（导演经 BUILD 提醒用户 1 次）',
    origin: 'A.6',
  },
  {
    id: 'budget_80',
    wait: '已批件数或秒数用到 80%',
    role: 'director',
    deadline_sec: 0,
    once: true,
    action: 'budget',
    action_zh: '预算',
    origin: 'A.6',
  },
  {
    id: 'disk_low',
    wait: '本机剩余磁盘不足 50 GB',
    role: 'director',
    deadline_sec: 0,
    action: 'disk',
    action_zh: '磁盘',
    origin: 'A.6（M3 MAX 改为本机，附 E.4）',
  },
  {
    id: 'acceptance_pending',
    wait: '交片验收发出 2 小时没结果',
    role: 'build',
    deadline_sec: 2 * HOUR,
    action: 'acceptance',
    action_zh: '验收',
    origin: 'A.6',
  },
  {
    id: 'g0_ruling_pending',
    // 规则 id 沿用（门铃缓存与日志按它去重）；#338 起关卡 0 只剩发给用户的「定画风」卡，设定矛盾由导演自己裁定。
    wait: '关卡 0 定画风卡 24 小时没回复',
    role: 'director',
    deadline_sec: 24 * HOUR,
    once: true,
    action: 'remind_g0',
    action_zh: '经 BUILD 提醒用户 1 次',
    origin: 'Step 6 第 2 点',
  },
  {
    id: 'qc_report_invalid',
    wait: '验片报告无效后 30 分钟没有新报告',
    role: 'director',
    deadline_sec: 30 * MINUTE,
    action: 'requeue_qc',
    action_zh: '换候选重验',
    origin: 'Step 6 第 2 点',
  },
  {
    id: 'worker_unregistered',
    wait: 'shots.json 或 orders.jsonl 里的 owner 不在 workers.jsonl 里（派工没登记，路由和托管查不到）',
    role: 'director',
    deadline_sec: 0,
    repeat_sec: 30 * MINUTE,
    action: 'register_worker',
    action_zh: '补登记或重派（vs.mjs dispatch record；登记被拒就按 vs.mjs dispatch <角色> 的模板重派）',
    origin: '#338',
  },
  {
    id: 'next_step_due',
    wait: '片子有开着的下一步记录（next.jsonl）且已过 due_at',
    role: 'owner',
    deadline_sec: 0,
    action: 'continue_next_step',
    action_zh: '按本版下一步接续（先查回执，已送出的不重发）',
    origin: '#907',
  },
]);

// 排队超时补单的硬约束（附 D.1）：随 queue_timeout 动作原样输出，导演照做。
export const SUPERSEDE_POLICY = Object.freeze({
  requires_approved_budget: true,
  record_field: 'supersedes',
  late_original: 'store_separately',
  steps: Object.freeze([
    '先查同一单（不重发）和素材库里是否已有可用结果',
    '要补单时用 vs.mjs order add --supersedes <原单号>：补单照常扣已批件数，没有余额就停在 NO_BUDGET',
    '原单晚到时另存，不覆盖补单结果，也不当作补单的同一张',
  ]),
});

const RULES_BY_ID = Object.freeze(Object.fromEntries(DEADLINE_TABLE.map((r) => [r.id, r])));

export function ruleById(id) {
  const rule = RULES_BY_ID[id];
  if (!rule) throw new Error(`未知期限规则：${id}`);
  return rule;
}

export function parseTime(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

export function splitAddress(address) {
  const raw = typeof address === 'string' ? address.trim() : '';
  if (!raw) return { device: null, session: null };
  const idx = raw.indexOf('::');
  if (idx === -1) return { device: null, session: raw };
  const device = raw.slice(0, idx).trim() || null;
  const session = raw.slice(idx + 2).trim() || null;
  return { device, session };
}

// 会话地址解析：写成 `<设备号>::<会话号>` 的按原样；只写会话号的视为在导演电脑上
// （总 issue 决定：导演会话的电脑用本机配置 device_ids["m4-pro"]）。导演电脑未知时设备号为 null，
// 由 vs-tick.py 当作「不是本机」处理：只上报，不叫醒。
export function resolveAddress(address, directorDevice) {
  const { device, session } = splitAddress(address);
  if (!session) return null;
  return { device: device || directorDevice || null, session };
}

function orderTime(line) {
  return (
    parseTime(line.created_at) ??
    parseTime(line.collected_at) ??
    parseTime(line.failed_at) ??
    parseTime(line.imported_at) ??
    parseTime(line.rendered_at) ??
    parseTime(line.at)
  );
}

// 视频单计入预算的秒数：请求时长与回执登记的实出时长（order collect 解码得出）取大。
// 旧回执没有实出时长时按请求时长计；改口径只会让已用秒数变多、不会变少。budget.mjs 与本文件共用这一份。
export function billedVideoSec(order, collect) {
  const requested = Number(order?.duration_sec);
  const actual = Number(collect?.actual_duration_sec);
  const req = Number.isFinite(requested) && requested > 0 ? requested : 0;
  const act = Number.isFinite(actual) && actual > 0 ? actual : 0;
  return Math.max(req, act);
}

function isPaidStep(step) {
  return typeof step === 'string' && !LOCAL_STEPS.has(step);
}

// 把 orders.jsonl 的行整理成按单号的视图。
export function indexOrders(lines) {
  lines = effectiveOrders(lines);
  const orders = new Map();
  const collects = new Map();
  const fails = new Map();
  const progress = new Map();
  const arrivals = [];
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    const id = typeof line.order_id === 'string' ? line.order_id : null;
    if (line.type === 'order' && id) {
      if (!orders.has(id)) orders.set(id, line);
    } else if ((line.type === 'collect' || line.source === 'collect') && id) {
      if (!collects.has(id)) collects.set(id, line);
      arrivals.push(line);
    } else if (line.type === 'fail' && id) {
      if (!fails.has(id)) fails.set(id, line);
    } else if (line.type === 'progress' && id) {
      const list = progress.get(id) || [];
      list.push(line);
      progress.set(id, list);
    } else if (line.type === 'import' || line.type === 'render' || line.source === 'import' || line.source === 'render') {
      arrivals.push(line);
    }
  }
  // 原单号 → 直接取代它的全部补单号（按下单顺序）；同一原单可以补多次（首张补单失败再补）。
  const supersededBy = new Map();
  for (const order of orders.values()) {
    if (typeof order.supersedes === 'string' && order.supersedes.trim()) {
      const orig = order.supersedes.trim();
      if (!supersededBy.has(orig)) supersededBy.set(orig, []);
      supersededBy.get(orig).push(order.order_id);
    }
  }
  return { orders, collects, fails, progress, arrivals, supersededBy };
}

// 沿补单链找出取代某单的全部后继补单（含补单的补单），按发现顺序去重。
export function supersedeDescendants(index, orderId) {
  const out = [];
  const seen = new Set([orderId]);
  const queue = [...(index.supersededBy.get(orderId) || [])];
  while (queue.length > 0) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    queue.push(...(index.supersededBy.get(id) || []));
  }
  return out;
}

function hasStarted(progressLines) {
  if (!Array.isArray(progressLines)) return false;
  return progressLines.some((p) => {
    const state = typeof p.state === 'string' ? p.state.toLowerCase() : '';
    const pct = Number(p.progress);
    return STARTED_STATES.has(state) || (Number.isFinite(pct) && pct > 0);
  });
}

const STRICT_ISO_TS_RE = /^(\d{4}-\d{2}-\d{2})[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

// 仅用于原单与直接补单的先后比较：拒绝缺时区、纯日期与不存在的日历日期（避免 Date.parse 把 2 月 30 日滚到 3 月 2 日而漏报晚到）。
function parseStrictIsoTime(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = STRICT_ISO_TS_RE.exec(trimmed);
  if (!match) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  const datePart = match[1];
  const calendar = new Date(`${datePart}T00:00:00.000Z`);
  if (!Number.isFinite(calendar.getTime()) || !calendar.toISOString().startsWith(datePart)) return null;
  return ms;
}

function earliestDirectSupersedeTime(index, direct) {
  if (!Array.isArray(direct) || direct.length === 0) return null;
  let earliest = Infinity;
  for (const id of direct) {
    const ms = parseStrictIsoTime(index.orders.get(id)?.created_at);
    if (ms === null) return null;
    if (ms < earliest) earliest = ms;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

// 原单被补单取代且有收图记录：按原单收图时间与直接补单最早下单时间区分「收图后返修」和「晚到原单」，
// 并检查它是否和补单链结果撞了同一路径或同一指纹。
// 撞了就是「原单覆盖补单结果」或「被当成同一张」，不论先后导演都必须立即另存并恢复补单结果。
export function classifyLateOriginals(index) {
  const out = [];
  for (const [origId, direct] of index.supersededBy) {
    const origCollect = index.collects.get(origId);
    if (!origCollect) continue;
    const descendants = supersedeDescendants(index, origId);
    const origFiles = Array.isArray(origCollect.files) ? origCollect.files : [];
    const supFiles = descendants.flatMap((id) => {
      const c = index.collects.get(id);
      return c && Array.isArray(c.files) ? c.files : [];
    });
    const supPaths = new Set(supFiles.map((f) => f && f.path).filter(Boolean));
    const supShas = new Set(supFiles.map((f) => f && f.sha256).filter(Boolean));
    const clashes = [];
    for (const f of origFiles) {
      if (!f) continue;
      if (f.path && supPaths.has(f.path)) clashes.push({ path: f.path, kind: 'same_path' });
      else if (f.sha256 && supShas.has(f.sha256)) clashes.push({ path: f.path || null, kind: 'same_sha256' });
    }
    const origCollectedMs = parseStrictIsoTime(origCollect.collected_at);
    const earliestSupersededMs = earliestDirectSupersedeTime(index, direct);
    const classification = origCollectedMs !== null && earliestSupersededMs !== null && origCollectedMs < earliestSupersededMs
      ? 'rework_after_collect'
      : 'late';
    out.push({
      original: origId,
      superseded_by: direct[0],
      superseded_by_all: descendants,
      shot: index.orders.get(origId)?.shot ?? origCollect.shot ?? null,
      arrived_at: origCollect.collected_at ?? null,
      files: origFiles.map((f) => f?.path ?? null),
      clashes,
      classification,
    });
  }
  out.sort((a, b) => (a.original < b.original ? -1 : a.original > b.original ? 1 : 0));
  return out;
}

// 已签批件数（只用于提醒，不验签；下单时的真门禁在 order add 的 NO_BUDGET）与已占用件数。
export function budgetUsage(film) {
  const approved = { images: 0, videos: 0, video_sec: 0 };
  // 与 budget.mjs 同口径：budget 关卡各版累加；其他关卡只看最新版本号那一份（不论决定），
  // 最新版不是 pass 或不带预算就不计，绝不回退去算被取代的旧版。
  const counts = (d) => d && d.decision === 'pass' && d.budget && typeof d.budget === 'object';
  const latestByGate = new Map();
  const seenBudget = new Set();
  for (const d of film.approvals?.decisions || []) {
    if (!d || typeof d.gate !== 'string') continue;
    if (d.gate === 'budget') {
      const key = `${d.gate}#${d.version}`;
      if (seenBudget.has(key)) continue; // 同一 gate+version 不重复计
      seenBudget.add(key);
      if (counts(d)) for (const k of Object.keys(approved)) approved[k] += Number(d.budget[k]) || 0;
    } else {
      const prev = latestByGate.get(d.gate);
      if (!prev || Number(d.version) > Number(prev.version)) latestByGate.set(d.gate, d);
    }
  }
  for (const d of latestByGate.values()) {
    if (counts(d)) for (const k of Object.keys(approved)) approved[k] += Number(d.budget[k]) || 0;
  }
  const index = indexOrders(film.orders || []);
  const used = { images: 0, videos: 0, video_sec: 0 };
  for (const order of index.orders.values()) {
    if (!isPaidStep(order.step)) continue;
    if (index.fails.has(order.order_id) && !index.collects.has(order.order_id)) continue;
    if (/^video([_-].*)?$/.test(order.step)) {
      used.videos += 1;
      used.video_sec += billedVideoSec(order, index.collects.get(order.order_id));
    } else if (IMAGE_STEP_RE.test(order.step)) {
      used.images += 1;
    }
  }
  return { approved, used };
}

function makeAction(ctx, rule, fields) {
  const { film, at, directorDevice, buildSession } = ctx;
  let address = null;
  let role = fields.role ?? rule.role;
  let fallback = null;
  if (role === 'build') {
    address = resolveAddress(buildSession, directorDevice);
  } else if (role === 'director') {
    address = resolveAddress(fields.owner ?? film.director_session, directorDevice);
  } else {
    address = resolveAddress(fields.owner, directorDevice);
    if (!address) {
      address = resolveAddress(film.director_session, directorDevice);
      fallback = 'NO_OWNER_SESSION';
      role = 'director';
    }
  }
  const upperRole = role === 'build' ? null : role === 'director' ? 'build' : 'director';
  const upperAddress = upperRole === 'build'
    ? resolveAddress(buildSession, directorDevice)
    : upperRole === 'director'
      ? resolveAddress(film.director_session, directorDevice)
      : null;
  const keyParts = [film.codename, fields.keyRule || rule.id, fields.subject];
  const action = {
    key: keyParts.join('|'),
    film: film.codename,
    rule: rule.id,
    action: rule.action,
    action_zh: rule.action_zh,
    role,
    target: address ? address.session : null,
    target_device: address ? address.device : null,
    upper_role: upperRole,
    upper: upperAddress ? upperAddress.session : null,
    upper_device: upperAddress ? upperAddress.device : null,
    subject: fields.subject,
    shot: fields.shot ?? null,
    since: fields.since != null ? iso(fields.since) : null,
    due_at: fields.due_at != null
      ? iso(fields.due_at)
      : fields.since != null
        ? iso(at + (rule.deadline_sec - elapsedSec(ctx, fields.since)) * 1000)
        : iso(at),
    once: Boolean(rule.once),
    repeat_sec: rule.repeat_sec ?? null,
    reason: fields.reason,
  };
  if (fallback) action.fallback = fallback;
  if (fields.details) action.details = fields.details;
  return action;
}

function elapsedSec({ film, at }, since) {
  let elapsed = at - since;
  for (const [start, end] of film.intervals ?? []) {
    elapsed -= Math.max(0, Math.min(at, end) - Math.max(since, start));
  }
  return elapsed / 1000;
}

function ruleOrderAge(ctx, rule, since) {
  return since != null && elapsedSec(ctx, since) >= rule.deadline_sec;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasPlatformOrderId(order, progressLines) {
  if (nonEmptyString(order?.platform_order_id)) return true;
  if (!Array.isArray(progressLines)) return false;
  return progressLines.some((p) => nonEmptyString(p?.platform_order_id));
}

function isUnknownAcceptance(ctx, order, progressLines, since) {
  const step = typeof order?.step === 'string' ? order.step : '';
  if (!isPaidStep(step)) return false;
  if (hasPlatformOrderId(order, progressLines)) return false;
  if (hasStarted(progressLines)) return false;
  return since != null && elapsedSec(ctx, since) >= UNKNOWN_ACCEPTANCE_SEC;
}

function evaluateOrders(ctx, index, push) {
  const { film } = ctx;
  for (const order of index.orders.values()) {
    const id = order.order_id;
    if (index.collects.has(id) || index.fails.has(id)) continue;
    if (index.supersededBy.has(id)) continue; // 已被补单取代：等待交给补单，原单晚到另行处理
    const since = parseTime(order.created_at);
    if (since == null) {
      ctx.warnings.push({ film: film.codename, code: 'NO_TIMESTAMP', subject: id });
      continue;
    }
    const step = typeof order.step === 'string' ? order.step : '';
    const base = { subject: id, shot: order.shot ?? null, since, owner: order.owner };
    const progressLines = index.progress.get(id);

    if (IMAGE_STEP_RE.test(step)) {
      const rule = ruleById('image_uncollected');
      if (ruleOrderAge(ctx, rule, since)) {
        push(makeAction(ctx, rule, { ...base, reason: `单 ${id}（${step}）下单 ${fmtAge(ctx, since)} 还没收取` }));
      }
    } else if (MEDIA_STEP_RE.test(step)) {
      const rule = ruleById('media_uncollected');
      if (ruleOrderAge(ctx, rule, since)) {
        push(makeAction(ctx, rule, { ...base, reason: `单 ${id}（${step}）下单 ${fmtAge(ctx, since)} 还没收取` }));
      }
    }

    if (!isPaidStep(step)) continue;

    const stale = ruleById('external_stale');
    if (ruleOrderAge(ctx, stale, since)) {
      push(makeAction(ctx, stale, {
        ...base,
        owner: undefined,
        reason: `外部任务 ${id}（${step}）${fmtAge(ctx, since)} 没结果：查单，不重发`,
      }));
    }

    const queue = { ...ruleById('queue_timeout'), deadline_sec: ctx.queueTimeoutSec };
    if (!hasStarted(progressLines) && ruleOrderAge(ctx, queue, since)) {
      // 下单满 2 小时仍无平台单号且未开始生成：只把原「已接单、排队」提醒改为一条一次性「受理未知」提醒，
      // 不压掉 image_uncollected / media_uncollected / external_stale。
      if (isUnknownAcceptance(ctx, order, progressLines, since)) {
        const unknownRule = {
          ...ruleById('queue_timeout'),
          deadline_sec: Math.max(UNKNOWN_ACCEPTANCE_SEC, ctx.queueTimeoutSec),
          once: true,
          repeat_sec: null,
          action: 'check_order',
          action_zh: '核对受理未知订单（只查不重下）',
        };
        push(makeAction(ctx, unknownRule, {
          ...base,
          owner: undefined,
          keyRule: 'unknown_acceptance',
          subject: id,
          reason: `单 ${id}（${step}）下单 ${fmtAge(ctx, since)} 仍无平台单号，受理未知：只查平台历史和素材库核对，不重下、不自动催收`,
          details: {
            order_id: id,
            step,
            state: 'unknown_acceptance',
            unknown_acceptance_sec: UNKNOWN_ACCEPTANCE_SEC,
            no_reorder: true,
          },
        }));
      } else {
        push(makeAction(ctx, queue, {
          ...base,
          owner: undefined,
          reason: `单 ${id}（${step}）已接单、排队 ${fmtAge(ctx, since)} 仍未开始：查同一单和素材库，补单须动用已批件数并记 supersedes，原单晚到另存`,
          details: {
            order_id: id,
            step,
            queue_timeout_sec: ctx.queueTimeoutSec,
            supersede: SUPERSEDE_POLICY,
          },
        }));
      }
    }
  }

  // 原单晚到：收图后返修且无撞车不提醒；撞路径或指纹时不论先后立即叫导演另存；真晚到（含时间缺失）没撞也提醒一次「另存、不当同一张」。
  const lateRule = ruleById('queue_timeout');
  for (const late of classifyLateOriginals(index)) {
    const clash = late.clashes.length > 0;
    if (late.classification === 'rework_after_collect' && !clash) continue;
    const arrived = parseTime(late.arrived_at);
    const { classification: _classification, ...lateDetail } = late;
    // 撞了：动作不是「只 1 次」，并带 20 分钟重敲间隔，导演不另存就一直提醒（升级照常走）。
    push(makeAction(ctx, { ...lateRule, deadline_sec: 0, once: !clash, repeat_sec: clash ? LATE_CLASH_REPEAT_SEC : undefined }, {
      subject: `${late.original}>late${clash ? '>clash' : ''}`,
      shot: late.shot,
      since: arrived,
      reason: clash
        ? `原单 ${late.original} 晚到，和补单 ${late.superseded_by} 的结果撞了（${late.clashes.map((c) => `${c.kind}:${c.path}`).join('，')}）：立即另存原单，恢复补单结果`
        : `原单 ${late.original} 晚到：另存为原单结果，不覆盖补单 ${late.superseded_by}，也不当作它的同一张`,
      details: { late_original: lateDetail, policy: 'store_separately' },
    }));
  }
}

function qcAttemptsFor(film, shotId) {
  return (film.qc || [])
    .filter((r) => r && r.shot === shotId)
    .map((r) => ({ ...r, at: parseTime(r.at) }))
    .sort((a, b) => (Number(a.attempt) || 0) - (Number(b.attempt) || 0));
}

function isInvalidReport(r) {
  return r.result !== 'needs_human' && (r.result === 'invalid' || r.valid === false);
}

// 最新一份报告：时间最晚的；时间相同取版本号大的（reports 已按 attempt 升序）。
function latestReport(reports) {
  if (reports.length === 0) return null;
  return reports.reduce((a, b) => (b.at >= a.at ? b : a));
}

function isValidVideoPass(r) {
  return Boolean(r) && r.kind === 'video' && r.result === 'pass' && !isInvalidReport(r) && r.final_review_required !== true;
}

function currentWorkers(workers) {
  const latest = new Map();
  for (const w of workers ?? []) latest.set(w.worker_id || w.session_id, w);
  return [...latest.values()].filter(w => !w.archived &&
    !['archived', 'closed', 'replaced', 'inactive', 'released', 'finished', 'removed'].includes(w.status));
}

function isClip(line, index) {
  const order = index.orders.get(line.order_id);
  return CLIP_STEP_RE.test(line.step) && !line.preview && !PREVIEW_STEP_RE.test(line.step)
    && !index.supersededBy.has(line.order_id) && line.phase !== 'draft' && order?.phase !== 'draft';
}

function latestClips(index) {
  // 片段已到、没有验片报告：每个镜头只看最新到达的片段。
  const latestClip = new Map();
  for (const line of index.arrivals) {
    if (!isClip(line, index)) continue;
    const t = orderTime(line);
    if (t == null || !line.shot) continue;
    const prev = latestClip.get(line.shot);
    if (!prev || t > prev.t) latestClip.set(line.shot, { t, line });
  }
  return latestClip;
}

function evaluateQc(ctx, index, push) {
  const { film } = ctx;
  const shotOwner = new Map((film.shots || []).map((s) => [s.id, s.owner || '']));

  const latestClip = latestClips(index);
  const qcRule = ruleById('qc_missing');
  for (const [shotId, { t, line }] of [...latestClip.entries()].sort()) {
    const reports = qcAttemptsFor(film, shotId).filter((r) => r.kind !== 'keyframe' && r.at != null && r.at >= t);
    if (reports.length > 0) continue;
    if (!ruleOrderAge(ctx, qcRule, t)) continue;
    const producer = (line.order_id && index.orders.get(line.order_id)?.owner) || shotOwner.get(shotId) || '';
    push(makeAction(ctx, qcRule, {
      subject: `${shotId}@${iso(t)}`,
      shot: shotId,
      since: t,
      owner: producer,
      reason: `镜头 ${shotId} 的片段 ${fmtAge(ctx, t)} 前已到，还没有验片报告`,
    }));
  }

  // 验片报告无效后 30 分钟没有新报告。
  const invalidRule = ruleById('qc_report_invalid');
  const shotIds = [...new Set((film.qc || []).map((r) => r.shot).filter(Boolean))].sort();
  for (const shotId of shotIds) {
    const reports = qcAttemptsFor(film, shotId).filter((r) => r.at != null);
    if (reports.length === 0) continue;
    const latest = latestReport(reports);
    if (!isInvalidReport(latest)) continue;
    if (!ruleOrderAge(ctx, invalidRule, latest.at)) continue;
    push(makeAction(ctx, invalidRule, {
      subject: `${shotId}@v${latest.attempt}`,
      shot: shotId,
      since: latest.at,
      reason: `镜头 ${shotId} 第 ${latest.attempt} 份验片报告无效（${latest.invalid_reason || '无效'}），${fmtAge(ctx, latest.at)} 没有新报告：换候选重验`,
      details: { attempt: latest.attempt, invalid_reason: latest.invalid_reason ?? null },
    }));
  }
}

function evaluateOwners(ctx, index, push) {
  const { film } = ctx;
  const rule = ruleById('owner_idle');
  const passed = new Set();
  for (const shot of film.shots || []) {
    const reports = qcAttemptsFor(film, shot.id).filter((r) => r.at != null);
    if (isValidVideoPass(latestReport(reports))) passed.add(shot.id);
  }
  const owners = new Map();
  for (const shot of film.shots || []) {
    if (!shot.owner || passed.has(shot.id)) continue;
    if (!owners.has(shot.owner)) owners.set(shot.owner, []);
    owners.get(shot.owner).push(shot.id);
  }
  const orderOwner = (line) => (line.order_id ? index.orders.get(line.order_id)?.owner : line.owner) || '';
  const shotOf = new Map((film.shots || []).map((s) => [s.id, s.owner || '']));
  for (const [owner, shots] of [...owners.entries()].sort()) {
    let last = null;
    for (const line of effectiveOrders(film.orders || [])) {
      const who = orderOwner(line) || shotOf.get(line.shot) || '';
      if (who !== owner) continue;
      const t = orderTime(line);
      if (t != null && (last == null || t > last)) last = t;
    }
    if (last == null) continue; // 还没开始干活：不算「没有新产物」
    if (!ruleOrderAge(ctx, rule, last)) continue;
    push(makeAction(ctx, rule, {
      subject: owner,
      owner,
      since: last,
      reason: `执行会话负责的镜头 ${shots.join('、')} 还没过，${fmtAge(ctx, last)} 没有新产物`,
      details: { shots },
    }));
  }
  return passed;
}

function evaluateAssemble(ctx, passed, push) {
  const { film } = ctx;
  const shots = film.shots || [];
  if (shots.length === 0 || !shots.every((s) => passed.has(s.id))) return;
  let lastPass = null;
  for (const shot of shots) {
    for (const r of qcAttemptsFor(film, shot.id)) {
      if (r.at != null && isValidVideoPass(r) && (lastPass == null || r.at > lastPass)) lastPass = r.at;
    }
  }
  if (lastPass == null) return;
  const masterAt = film.master ? parseTime(film.master.mtime) : null;
  if (masterAt != null && masterAt >= lastPass) return;
  const rule = ruleById('assemble_due');
  if (!ruleOrderAge(ctx, rule, lastPass)) return;
  push(makeAction(ctx, rule, {
    subject: `master@${iso(lastPass)}`,
    since: lastPass,
    reason: `全部 ${shots.length} 个镜头验片已过，${fmtAge(ctx, lastPass)} 没有新母版`,
  }));
}

function evaluateGates(ctx, push) {
  const { film } = ctx;
  const decided = new Set((film.approvals?.decisions || []).map((d) => `${d.gate}|${d.version}`));
  const latest = new Map();
  for (const req of film.approvals?.requests || []) {
    if (!req || !req.gate) continue;
    const prev = latest.get(req.gate);
    if (!prev || Number(req.version) > Number(prev.version)) latest.set(req.gate, req);
  }
  for (const [gate, req] of [...latest.entries()].sort()) {
    if (decided.has(`${gate}|${req.version}`)) continue;
    const since = parseTime(req.created_at);
    if (since == null) {
      ctx.warnings.push({ film: film.codename, code: 'NO_TIMESTAMP', subject: `${gate}-v${req.version}` });
      continue;
    }
    const rule = ruleById(gate === 'g0' ? 'g0_ruling_pending' : 'gate_pending');
    if (!ruleOrderAge(ctx, rule, since)) continue;
    push(makeAction(ctx, rule, {
      subject: `${gate}-v${req.version}`,
      since,
      reason: gate === 'g0'
        ? `关卡 0 定画风卡 ${gate}-v${req.version} 发出 ${fmtAge(ctx, since)} 没有回复：经 BUILD 提醒用户 1 次`
        : `关卡请求 ${gate}-v${req.version} 发出 ${fmtAge(ctx, since)} 没有结果：经 BUILD 提醒用户 1 次`,
      details: { gate, version: req.version },
    }));
  }
}

function evaluateBudget(ctx, push) {
  const { approved, used } = budgetUsage(ctx.film);
  const rule = ruleById('budget_80');
  for (const k of Object.keys(approved)) {
    if (!(approved[k] > 0)) continue;
    const ratio = used[k] / approved[k];
    if (ratio < BUDGET_WARN_RATIO) continue;
    push(makeAction(ctx, rule, {
      subject: `${k}@${approved[k]}`,
      reason: `已批 ${k} ${approved[k]}，已用 ${used[k]}（${Math.round(ratio * 100)}%）`,
      details: { dimension: k, approved: approved[k], used: used[k] },
    }));
  }
}

function evaluateDisk(ctx, push) {
  const free = ctx.film.disk_free_gb;
  if (typeof free !== 'number' || !Number.isFinite(free) || free >= DISK_LOW_GB) return;
  push(makeAction(ctx, ruleById('disk_low'), {
    subject: 'disk',
    reason: `片子所在磁盘剩余 ${free.toFixed(1)} GB，不足 ${DISK_LOW_GB} GB`,
    details: { free_gb: Math.round(free * 10) / 10 },
  }));
}

function evaluateAcceptance(ctx, push) {
  const acc = ctx.film.acceptance || {};
  const reqs = (acc.requests || []).map((r) => ({ ...r, t: parseTime(r.created_at) })).filter((r) => r.t != null);
  if (reqs.length === 0) return;
  const latest = reqs.reduce((a, b) => (b.t > a.t ? b : a));
  const answered = (acc.results || []).some((r) => {
    const t = parseTime(r.at);
    return t != null && t >= latest.t;
  });
  if (answered) return;
  const rule = ruleById('acceptance_pending');
  if (!ruleOrderAge(ctx, rule, latest.t)) return;
  push(makeAction(ctx, rule, {
    subject: latest.name,
    since: latest.t,
    reason: `交片验收 ${latest.name} 发出 ${fmtAge(ctx, latest.t)} 没有结果`,
  }));
}

// 干活的会话（镜头 owner、下单 owner）必须在 workers.jsonl 里登记过；没登记就叫醒导演补登记或重派。
// 快照没有 workers 字段（#338 之前的旧快照）时不查。
// 只查还在进行的对象：已收货或已失败的单、最新视频验片已 pass（定稿，含双人复核）的镜头不报，
// 避免 orders.jsonl 里改不了的历史单（旧的自由文本 owner）每 30 分钟叫醒导演。
function evaluateWorkers(ctx, index, passed, push) {
  const { film } = ctx;
  if (!Array.isArray(film.workers)) return;
  const registered = new Set();
  for (const w of currentWorkers(film.workers)) {
    if (!w || typeof w !== 'object') continue;
    for (const key of ['session_id', 'worker_id']) {
      const { session } = splitAddress(w[key]);
      if (session) registered.add(session);
    }
  }
  const owners = new Map(); // owner 原文 → { shots, orders }
  const note = (owner, kind, id) => {
    const raw = typeof owner === 'string' ? owner.trim() : '';
    if (!raw) return;
    if (!owners.has(raw)) owners.set(raw, { shots: [], orders: [] });
    owners.get(raw)[kind].push(id);
  };
  for (const shot of film.shots || []) {
    if (passed.has(shot.id)) continue;
    note(shot.owner, 'shots', shot.id);
  }
  for (const order of index.orders.values()) {
    if (index.supersededBy.has(order.order_id) || index.collects.has(order.order_id) || index.fails.has(order.order_id)) continue;
    note(order.owner, 'orders', order.order_id);
  }
  const rule = ruleById('worker_unregistered');
  for (const [owner, refs] of [...owners.entries()].sort()) {
    const { session } = splitAddress(owner);
    if (session && registered.has(session)) continue;
    const where = [
      refs.shots.length > 0 ? `镜头 ${refs.shots.join('、')}` : '',
      refs.orders.length > 0 ? `下单 ${refs.orders.join('、')}` : '',
    ].filter(Boolean).join('，');
    push(makeAction(ctx, rule, {
      subject: owner,
      reason: `会话 ${owner} 负责${where}，但 workers.jsonl 里没有它的派工登记：用 vs.mjs dispatch record 补登记；登记被拒（不是 video-* 路由或 managed_by 为空）就按 vs.mjs dispatch <角色> 的模板重派`,
      details: { owner, shots: refs.shots, orders: refs.orders },
    }));
  }
}

function evaluateNextSteps(ctx, push) {
  const { film, at, directorDevice } = ctx;
  if (!Array.isArray(film.next_steps) || film.next_steps.length === 0) return;
  const folded = foldNextSteps(film.next_steps, { strict: false });
  const openItems = [...folded.values()]
    .filter((item) => item.status === 'open')
    .sort((a, b) => (a.version !== b.version ? (a.version < b.version ? -1 : 1) : (a.step < b.step ? -1 : a.step > b.step ? 1 : 0)));
  if (openItems.length === 0) return;

  const rule = ruleById('next_step_due');
  const dirAddr = resolveAddress(film.director_session, directorDevice);
  for (const item of openItems) {
    const dueMs = parseTime(item.due_at);
    const baseSubject = `${item.version}/${item.step}`;
    if (dueMs == null) {
      ctx.warnings.push({ film: film.codename, code: 'NO_TIMESTAMP', subject: baseSubject });
      continue;
    }
    if (at < dueMs) continue;
    const ownerAddr = resolveAddress(item.owner, directorDevice);
    const isDirector = Boolean(
      ownerAddr &&
      dirAddr &&
      ownerAddr.session === dirAddr.session &&
      (!ownerAddr.device || !dirAddr.device || ownerAddr.device === dirAddr.device),
    );
    const targetAddr = ownerAddr || dirAddr;
    const targetTag = targetAddr
      ? (targetAddr.device ? `${targetAddr.device}::${targetAddr.session}` : targetAddr.session)
      : 'unassigned';
    const subject = `${baseSubject}@${targetTag}`;
    const receipts = Array.isArray(item.receipts) ? [...item.receipts] : [];
    const receiptsText = receipts.length > 0 ? receipts.join('、') : '无';
    const reason = `版本 ${item.version} 下一步「${item.step}」已到期（${iso(dueMs)}）；已登记回执：${receiptsText}。请先查回执，已送出的不重发，确认后接续推进。`;
    push(makeAction(ctx, rule, {
      role: isDirector ? 'director' : 'owner',
      owner: item.owner,
      subject,
      since: parseTime(item.recorded_at),
      due_at: dueMs,
      reason,
      details: {
        version: item.version,
        step: item.step,
        receipts,
        due_at: iso(dueMs),
      },
    }));
  }
}

function fmtAge(ctx, since) {
  const sec = Math.max(0, Math.floor(elapsedSec(ctx, since)));
  if (sec >= HOUR) return `${Math.floor(sec / HOUR)} 小时 ${Math.floor((sec % HOUR) / MINUTE)} 分钟`;
  return `${Math.floor(sec / MINUTE)} 分钟`;
}

// 主入口：快照 → 到期动作。
export function computeDue(snapshot, options = {}) {
  const at = parseTime(options.at);
  if (at == null) throw new Error('computeDue 需要 ISO 格式的 at');
  const queueTimeoutSec = Number.isFinite(options.queueTimeoutSec) && options.queueTimeoutSec > 0
    ? options.queueTimeoutSec
    : DEFAULT_QUEUE_TIMEOUT_SEC;
  const directorDevice = options.directorDevice || null;
  const buildSession = options.buildSession || null;
  const warnings = [...(snapshot.warnings || [])];
  const actions = [];
  const films = [];
  for (const film of snapshot.films || []) {
    if (!film || film.status !== 'active') continue;
    if (film.paused && film.preproduction_resumed !== true) continue;
    films.push(film.codename);
    const ctx = { film, at, directorDevice, buildSession, queueTimeoutSec, warnings };
    const push = (a) => actions.push(a);
    if (film.paused) {
      evaluateNextSteps(ctx, push);
      continue;
    }
    const index = indexOrders(film.orders || []);
    evaluateOrders(ctx, index, push);
    evaluateQc(ctx, index, push);
    const passed = evaluateOwners(ctx, index, push);
    evaluateAssemble(ctx, passed, push);
    evaluateGates(ctx, push);
    evaluateBudget(ctx, push);
    evaluateDisk(ctx, push);
    evaluateAcceptance(ctx, push);
    evaluateWorkers(ctx, index, passed, push);
    evaluateNextSteps(ctx, push);
  }
  actions.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const seen = new Set();
  const unique = actions.filter((a) => (seen.has(a.key) ? false : (seen.add(a.key), true)));
  return {
    schema: 1,
    at: iso(at),

    films: films.sort(),
    due: unique,
    warnings,
  };
}

// 只看已登记会话。订单 owner 可能只是旧版自由文本，不能当宿主地址。
export function filmWatch(film, device, build) {
  if (film.paused || film.status !== 'active') return [];
  const lines = effectiveOrders(film.orders || []);
  const previews = new Map();
  for (const line of lines) {
    if (line.type === 'preview') previews.set(line.segment, line);
    if (line.type === 'reply' && previews.get(line.segment)?.card === line.card) previews.delete(line.segment);
  }
  const index = indexOrders(lines);
  const { orders, collects, fails, supersededBy } = index;
  // 一张确认卡只约束所列草稿对应的镜头，其他段共用同一账本。
  const paused = new Set();
  for (const card of previews.values()) {
    for (const id of card.drafts ?? []) {
      const shot = orders.get(id)?.shot || collects.get(id)?.shot;
      if (shot) paused.add(shot);
    }
  }
  const pending = [...orders.values()].filter(o =>
    isPaidStep(o.step) && !paused.has(o.shot) && !supersededBy.has(o.order_id) && !collects.has(o.order_id) && !fails.has(o.order_id));
  const decisions = film.approvals?.decisions || [];
  const waiting = (film.approvals?.requests || []).some(r =>
    !decisions.some(d => d.gate === r.gate && d.version >= r.version)) ||
    (film.acceptance?.requests || []).some(r =>
      !(film.acceptance.results || []).some(a => Date.parse(a.at) >= Date.parse(r.created_at)));
  if (waiting) return [];
  const jobs = [];
  const context = `原片目录 ${film.directory || film.codename}；未收付费单 ${pending.map(o => o.order_id).join('、') || '无'}。先查原单回执和素材库，只收取，不重新下单。`;
  const add = (address, role, expected, route, progress, host = device) => {
    if (address && address !== build) jobs.push({ address, role, device: host, build, route, progress, dispatched: role !== 'lead',
      ref: film.codename, directory: film.directory, context, expected, lead: film.director_session });
  };
  const open = (film.shots || []).filter(s => !paused.has(s.id) && !isValidVideoPass(latestReport(qcAttemptsFor(film, s.id))));
  const report = s => latestReport(qcAttemptsFor(film, s.id));
  const waitingFor = s => report(s)?.result === 'pending' ? report(s).awaiting_routes ?? [] : [];
  const progress = shots => shots.map(s => [s.id, report(s)?.at, report(s)?.result,
    [...orders.values()].filter(o => o.shot === s.id && !supersededBy.has(o.order_id))
      .map(o => [o.order_id, collects.has(o.order_id), fails.has(o.order_id)])]);
  const workers = currentWorkers(film.workers).filter(w =>
    w.managed_by && w.model_group?.startsWith('video-') && !['lead', 'director'].includes(w.role));
  const leadShots = open.filter(s => waitingFor(s).includes('video-lead'));
  add(film.director_session, 'lead', leadShots.length > 0 ||
    open.some(s => !s.owner && !waitingFor(s).length) || (!open.length && !previews.size && !pending.length),
    'video-lead', progress(leadShots.length ? leadShots : open));
  for (const w of workers) {
    const owns = value => [w.worker_id, w.session_id].some(id => {
      const left = splitAddress(value);
      const right = splitAddress(id);
      return left.session && left.session === right.session &&
        (!left.device || !right.device || left.device === right.device);
    });
    const work = open.filter(s => owns(s.owner));
    const collecting = pending.some(o => owns(o.owner));
    const qc = w.role?.startsWith('qc');
    // 片段到达后由制作或主控出包，盲审只处理待审报告点名的路线。
    const seat = w.model_group === 'video-qc-q' ? w.route : w.model_group;
    const needsQc = qc && open.some(s => waitingFor(s).includes(seat));
    if (work.length || collecting || (qc && open.length)) {
      const expected = qc ? needsQc : !collecting && work.some(s => !waitingFor(s).length);
      add(w.session_id || w.worker_id, w.role, expected, w.model_group,
        [progress(qc ? open : work), pending.filter(o => owns(o.owner)).map(o => o.order_id)], w.device || device);
    }
  }
  return jobs;
}

// 定时宿主只允许投递。静默检查员回传 get_task_digest 的状态字段，
// 这里不推测最后一句对话的含义，也不把一次查询失败等同于空闲。
export function sessionDecision(digest, job, state = {}, detail = {}) {
  const action = candidateAction(digest, job, state);
  if ((action === 'switch' || action === 'replace') && job.dispatched !== true) {
    if (state.reported) return 'hold';
    detail.reason = 'missing_dispatch_record';
    return 'report';
  }
  return action;
}

function candidateAction(digest, job, state) {
  if (!digest || digest.ok !== true || digest.session_id !== job.session) return 'missing';
  const { phase, error } = digest;
  if (digest.archived || digest.closed || digest.concluded || digest.pending_question || digest.waiting_user ||
      ['waiting-permission', 'waiting-answer', 'archived'].includes(phase)) return 'rest';
  if (phase === 'running' || phase === 'provisioning' || digest.tool_in_flight || digest.running) return 'busy';
  if (!['idle', 'finished', 'completed', 'errored', 'usage-limit'].includes(phase)) return 'missing';
  if (digest.queue_paused || digest.queue_block || digest.queued_count > 0) return 'busy';
  if (digest.queued_count !== 0 || (digest.queue_paused != null && digest.queue_paused !== false)) return 'missing';
  if (['idle', 'finished', 'completed'].includes(phase)) return job.expected && !state.idleSent ? 'resume' : 'rest';
  if (phase === 'usage-limit' || /quota|usage[-_ ]limit|insufficient[-_ ]balance|balance[-_ ]exhausted|unauthori[sz]ed|invalid.api.key|auth.*(fail|expired)|\b401\b|额度|账号失效|登录过期/i.test(JSON.stringify(error))) {
    if (state.reported) return 'hold';
    return digest.suggested_route && !state.switched ? 'switch' : 'report';
  }
  if ((state.attempts || 0) < 2) return 'resume';
  if (state.reported) return 'hold';
  return digest.pinned ? 'report' : 'replace';
}

// 独立安装也要能对账。与 approve-exec 的 seat 统一型号及框架别名。
function seat(route, role = '作者') {
  const clean = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
  const raw = clean(route?.model);
  const model = raw === 'n/a' ? '' : raw.split('/').at(-1);
  const harness = clean(route?.harness).replace(/^claude-code$/, 'cc').replace(/^(antigravity|agy)$/, 'acp');
  if (!['acp', 'codex', 'pi', 'cc'].includes(harness) ||
      !model || /^(unknown|null|undefined|auto|default|n\/a|-)$/.test(model)) {
    throw new Error(`缺少${role}真实模型或 harness，请用 get_task_digest 补齐 current_route`);
  }
  return { model, harness };
}

function leadAllowedBySeat(route) {
  try {
    return seatChecks().checkSeatRole(route, '视频主控').allowed;
  } catch (err) {
    if (err?.code !== 'MODULE_NOT_FOUND') throw err;
    const observed = seat(route, '视频主控');
    const raw = [route?.model, route?.merged?.model, observed.model].filter((v) => typeof v === 'string');
    return !raw.some((v) => FALLBACK_OPUS_56_RE.test(v.trim()));
  }
}

// 既有验收主控优先于片子登记的导演。缺少回执与确证离线分开处理。
export function checkLead({ candidates, makers, complete }) {
  if (!complete || !Array.isArray(makers) || !Array.isArray(candidates)
      || [...makers, ...candidates].some(x => typeof x?.id !== 'string' || !x.id.trim())) return { action: 'verify' };
  const valid = [];
  const bare = id => id.split('::').at(-1);
  for (const lead of candidates) {
    if (lead.online === false || lead.producing === true ||
        makers.some(m => bare(m.id) === bare(lead.id))) continue;
    if (!lead.id || lead.online !== true || lead.producing !== false) return { action: 'verify' };
    try {
      const route = seat(lead.current_route);
      if (!leadAllowedBySeat(lead.current_route)) continue;
      if (makers.some(m => {
        const other = seat(m.current_route);
        return route.harness === other.harness || route.model === other.model;
      })) continue;
    } catch {
      return { action: 'verify' };
    }
    valid.push(lead.id);
  }
  if (new Set(valid.map(bare)).size > 1) return { action: 'verify' };
  return valid.length ? { action: 'use', id: valid[0] } : { action: 'request' };
}
