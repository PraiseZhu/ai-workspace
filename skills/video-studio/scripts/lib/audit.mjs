import {
  appendFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { sha256File, toPosixRel } from './film.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';

// trim：视频单交回的片段按契约帧数裁出的派生片段（order trim），记在原视频单下，input_sha 指向原片段。
export const VALID_LINEAGE_SOURCES = Object.freeze(['collect', 'import', 'render', 'trim']);
export const VALID_IMPORT_SOURCES = Object.freeze(['flow', 'manual']);

const SHA256_RE = /^[0-9a-f]{64}$/i;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

function isInsideDir(parentReal, childReal) {
  const rel = relative(parentReal, childReal).replace(/\\/g, '/');
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
}

function isRelativeFilmPath(relPath) {
  if (typeof relPath !== 'string') return false;
  const trimmed = relPath.trim();
  if (!trimmed) return false;
  if (isAbsolute(trimmed) || WINDOWS_ABS_RE.test(trimmed)) return false;
  return true;
}

function normalizeFileRef(value, fallbackSha) {
  if (typeof value === 'string') {
    const filePath = value.trim() || null;
    const sha =
      typeof fallbackSha === 'string' && fallbackSha.trim()
        ? fallbackSha.trim().toLowerCase()
        : null;
    return { path: filePath, sha256: sha };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const filePath = typeof value.path === 'string' ? value.path.trim() || null : null;
    const rawSha =
      typeof value.sha256 === 'string'
        ? value.sha256
        : typeof fallbackSha === 'string'
          ? fallbackSha
          : '';
    return { path: filePath, sha256: rawSha.trim().toLowerCase() || null };
  }
  return null;
}

function isLegacyDerivedVideoRecord(doc) {
  return (
    Boolean(doc && typeof doc === 'object' && !Array.isArray(doc)) &&
    doc.type !== 'derive' &&
    doc.kind !== 'derive' &&
    Boolean(doc.source_video && typeof doc.source_video === 'object' && !Array.isArray(doc.source_video)) &&
    Boolean(doc.derived_video && typeof doc.derived_video === 'object' && !Array.isArray(doc.derived_video)) &&
    !Object.hasOwn(doc, 'source') &&
    !Object.hasOwn(doc, 'output') &&
    !Object.hasOwn(doc, 'output_sha256')
  );
}

function isExplicitDeriveRecord(filename, doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  const lower = filename.toLowerCase();
  if (lower === 'edl.json' || lower === 'assemble-check.json') return false;
  if (doc.type === 'assemble_check') return false;
  if (doc.type === 'derive' || doc.kind === 'derive') return true;
  return false;
}

function isSpliceRecordCandidate(filename, doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  const lower = filename.toLowerCase();
  if (lower === 'edl.json' || lower === 'assemble-check.json') return false;
  if (doc.type === 'assemble_check') return false;
  if (Object.hasOwn(doc, 'part_a') && Object.hasOwn(doc, 'part_b')) return true;
  if (
    lower.includes('splice') &&
    (Object.hasOwn(doc, 'part_a') ||
      Object.hasOwn(doc, 'part_b') ||
      Array.isArray(doc.parts) ||
      Array.isArray(doc.sources) ||
      (doc.output && typeof doc.output === 'object' && !Array.isArray(doc.output)) ||
      (typeof doc.output === 'string' && typeof doc.output_sha256 === 'string'))
  ) {
    return true;
  }
  return false;
}

function isDeriveRecordCandidate(filename, doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  const lower = filename.toLowerCase();
  if (lower === 'edl.json' || lower === 'assemble-check.json') return false;
  if (doc.type === 'assemble_check') return false;
  if (isLegacyDerivedVideoRecord(doc)) return false;
  if (isExplicitDeriveRecord(filename, doc)) return true;
  if (lower.includes('derive') && !lower.includes('splice')) return true;
  if (
    Object.hasOwn(doc, 'source') &&
    (Object.hasOwn(doc, 'output') || Object.hasOwn(doc, 'output_sha256'))
  ) {
    return true;
  }
  return false;
}

// 统一规范化拼接记录（audit.mjs 与 orders.mjs 共用）：
// 同时支持对象型 output: { path, sha256 } 与字符串型 output: "<path>" + output_sha256。
export function normalizeSpliceRecord(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const shot = typeof doc.shot === 'string' && doc.shot.trim() ? doc.shot.trim() : null;
  const output = normalizeFileRef(doc.output, doc.output_sha256);

  let parts = [];
  if (Object.hasOwn(doc, 'part_a') || Object.hasOwn(doc, 'part_b')) {
    parts = [doc.part_a, doc.part_b];
  } else if (Array.isArray(doc.segments)) {
    parts = doc.segments;
  } else if (Array.isArray(doc.parts)) {
    parts = doc.parts;
  } else if (Array.isArray(doc.sources)) {
    parts = doc.sources;
  }

  return { shot, output, parts };
}

// 统一规范化单稿本机派生记录（audit.mjs 与 orders.mjs 共用）：
// 只接受单份源稿，显式识别并拒绝两份原稿（应走拼接记录）；
// process 支持 { script, sha256 }（脚本相对路径+sha256）或 { command }（完整命令行原文）或非空命令行字符串。
export function normalizeDeriveRecord(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const shot = typeof doc.shot === 'string' && doc.shot.trim() ? doc.shot.trim() : null;
  const output = normalizeFileRef(doc.output, doc.output_sha256);

  let multiSourceReason = null;
  const rawSources = [];

  if (Object.hasOwn(doc, 'part_a') || Object.hasOwn(doc, 'part_b')) {
    multiSourceReason = '单稿派生记录不支持 part_a/part_b（两份原稿应走拼接记录）';
  } else if (Object.hasOwn(doc, 'source_a') || Object.hasOwn(doc, 'source_b')) {
    multiSourceReason = '单稿派生记录只能包含 1 份源稿（两份原稿应走拼接记录）';
  } else if (Object.hasOwn(doc, 'source_video') || Object.hasOwn(doc, 'derived_video')) {
    multiSourceReason = '单稿派生记录不得混写 source_video/derived_video 与多份源稿';
  }

  for (const field of ['sources', 'parts', 'segments']) {
    if (!Object.hasOwn(doc, field)) continue;
    const val = doc[field];
    if (Array.isArray(val)) {
      rawSources.push(...val);
    } else if (!multiSourceReason) {
      multiSourceReason = `单稿派生记录的 ${field} 字段格式无效（两份原稿应走拼接记录）`;
    }
  }

  if (Object.hasOwn(doc, 'source')) {
    if (Array.isArray(doc.source)) {
      rawSources.push(...doc.source);
    } else if (doc.source !== null && doc.source !== undefined) {
      rawSources.push(doc.source);
    }
  }

  if (!multiSourceReason && rawSources.length > 1) {
    multiSourceReason = `单稿派生记录只能包含 1 份源稿，当前为 ${rawSources.length} 份（两份原稿应走拼接记录）`;
  }

  const source =
    !multiSourceReason && rawSources.length === 1
      ? normalizeFileRef(rawSources[0], doc.source_sha256)
      : null;

  let rawProcess;
  if (Object.hasOwn(doc, 'process')) {
    rawProcess = doc.process;
  } else if (Object.hasOwn(doc, 'method')) {
    rawProcess = doc.method;
  } else if (
    Object.hasOwn(doc, 'script') ||
    Object.hasOwn(doc, 'script_path') ||
    Object.hasOwn(doc, 'command') ||
    Object.hasOwn(doc, 'cmd')
  ) {
    rawProcess = {
      ...(Object.hasOwn(doc, 'script') ? { script: doc.script } : {}),
      ...(Object.hasOwn(doc, 'script_path') ? { script_path: doc.script_path } : {}),
      ...(Object.hasOwn(doc, 'script_sha256') ? { script_sha256: doc.script_sha256 } : {}),
      ...(Object.hasOwn(doc, 'command') ? { command: doc.command } : {}),
      ...(Object.hasOwn(doc, 'cmd') ? { cmd: doc.cmd } : {}),
    };
  }

  let processInfo = null;
  let processInvalidReason = null;
  if (rawProcess !== undefined && rawProcess !== null) {
    if (typeof rawProcess === 'string') {
      const cmd = rawProcess.trim();
      if (cmd) {
        processInfo = { script: null, script_sha256: null, command: cmd, kind: null };
      }
    } else if (typeof rawProcess === 'object' && !Array.isArray(rawProcess)) {
      const checkStrField = (obj, key) => {
        if (!Object.hasOwn(obj, key) || obj[key] === null || obj[key] === undefined) return true;
        return typeof obj[key] === 'string';
      };
      const badKey = ['script', 'script_path', 'sha256', 'script_sha256', 'command', 'cmd', 'kind'].find(
        (k) => !checkStrField(rawProcess, k),
      );
      if (badKey) {
        processInvalidReason = `处理方式的 ${badKey} 字段必须为字符串`;
      } else {
        const script =
          (typeof rawProcess.script === 'string' && rawProcess.script.trim()) ||
          (typeof rawProcess.script_path === 'string' && rawProcess.script_path.trim()) ||
          null;
        const rawScriptSha =
          (typeof rawProcess.sha256 === 'string' && rawProcess.sha256.trim()) ||
          (typeof rawProcess.script_sha256 === 'string' && rawProcess.script_sha256.trim()) ||
          null;
        const command =
          (typeof rawProcess.command === 'string' && rawProcess.command.trim()) ||
          (typeof rawProcess.cmd === 'string' && rawProcess.cmd.trim()) ||
          null;
        const kind =
          typeof rawProcess.kind === 'string' && rawProcess.kind.trim()
            ? rawProcess.kind.trim()
            : null;
        if (script || command) {
          processInfo = {
            script,
            script_sha256: rawScriptSha ? rawScriptSha.toLowerCase() : null,
            command,
            kind,
          };
        }
      }
    } else {
      processInvalidReason = '处理方式字段格式无效';
    }
  }

  return {
    shot,
    output,
    source,
    sourceCount: rawSources.length,
    multiSourceReason,
    process: processInfo,
    processInvalidReason,
  };
}

function resolveFilmFile(dir, realDir, relPath, { requireRelative = false } = {}) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return { ok: false, reason: '缺少文件路径' };
  }
  const trimmed = relPath.trim();
  if (requireRelative && !isRelativeFilmPath(trimmed)) {
    return { ok: false, reason: `路径必须为片子目录内的相对路径：${relPath}` };
  }
  const abs = resolve(dir, trimmed);
  if (!existsSync(abs)) {
    return { ok: false, reason: `文件不存在：${relPath}` };
  }
  const realFile = realpathSync(abs);
  if (!isInsideDir(realDir, realFile) || !statSync(realFile).isFile()) {
    return { ok: false, reason: `文件不在片子目录内或不是普通文件：${relPath}` };
  }
  return { ok: true, abs, real: realFile, sha256: sha256File(abs) };
}

function checkNearestExistingAncestorInside(realDir, targetAbs) {
  let cur = dirname(targetAbs);
  while (true) {
    try {
      lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = dirname(cur);
        if (parent === cur) return { ok: false, reason: '处理脚本父目录不可达' };
        cur = parent;
        continue;
      }
      return { ok: false, reason: `无法检查处理脚本父目录（${err.message}）` };
    }
    let realCur;
    try {
      realCur = realpathSync(cur);
    } catch {
      return { ok: false, reason: '处理脚本父目录包含无效或悬空软链' };
    }
    if (realCur !== realDir && !isInsideDir(realDir, realCur)) {
      return { ok: false, reason: '处理脚本父目录通过软链越出片子目录' };
    }
    if (!statSync(realCur).isDirectory()) {
      return { ok: false, reason: '处理脚本父路径不是目录' };
    }
    return { ok: true };
  }
}

function verifyDeriveProcessScript(dir, realDir, scriptPath, declaredSha) {
  if (!isRelativeFilmPath(scriptPath)) {
    return { ok: false, reason: `处理脚本路径必须为片子目录内的相对路径：${scriptPath}` };
  }
  const abs = resolve(dir, scriptPath);
  const lexicalRel = relative(dir, abs).replace(/\\/g, '/');
  if (!lexicalRel || lexicalRel === '.' || lexicalRel === '..' || lexicalRel.startsWith('../') || isAbsolute(lexicalRel)) {
    return { ok: false, reason: `处理脚本路径不能越出片子目录：${scriptPath}` };
  }
  if (!declaredSha || !SHA256_RE.test(declaredSha)) {
    return { ok: false, reason: '处理方式写了脚本路径，须同时提供合法的 64 位脚本 sha256' };
  }
  const ancestorCheck = checkNearestExistingAncestorInside(realDir, abs);
  if (!ancestorCheck.ok) {
    return { ok: false, reason: `${ancestorCheck.reason}：${scriptPath}` };
  }
  let statEntry;
  try {
    statEntry = lstatSync(abs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: true, verified: false };
    }
    return { ok: false, reason: `无法读取处理脚本：${scriptPath}（${err.message}）` };
  }
  let realScript;
  try {
    realScript = realpathSync(abs);
  } catch {
    return { ok: false, reason: `处理脚本指向无效或悬空软链：${scriptPath}` };
  }
  if (!isInsideDir(realDir, realScript) || !statSync(realScript).isFile()) {
    return { ok: false, reason: `处理脚本不在片子目录内或不是普通文件：${scriptPath}` };
  }
  const actualSha = sha256File(abs);
  if (actualSha !== declaredSha) {
    return {
      ok: false,
      reason: `处理脚本哈希不符（记录 ${declaredSha}，实测 ${actualSha}）`,
    };
  }
  return { ok: true, verified: true, isSymlink: statEntry.isSymbolicLink() };
}

export function loadSpliceLineage(filmDir, baseIndex) {
  const dir = resolve(filmDir);
  const editDir = join(dir, 'edit');
  const nodes = new Map();
  const errors = [];
  if (!existsSync(editDir) || !statSync(editDir).isDirectory()) {
    return { nodes, errors };
  }
  const realDir = realpathSync(dir);
  const realEditDir = realpathSync(editDir);
  if (!isInsideDir(realDir, realEditDir)) {
    return { nodes, errors };
  }
  const entries = readdirSync(editDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name));

  const seenByRealOut = new Map();
  const seenByShaOut = new Map();
  const seenLegacyByRealOut = new Map();
  const seenLegacyByShaOut = new Map();

  const registerNodeOrConflict = (kind, relRecord, shot, outFile, node) => {
    const prevByReal = seenByRealOut.get(outFile.real);
    const prevBySha = seenByShaOut.get(outFile.sha256);
    const prevLegacyByReal = seenLegacyByRealOut.get(outFile.real);
    const prevLegacyBySha = seenLegacyByShaOut.get(outFile.sha256);
    const conflict = prevByReal || prevBySha || prevLegacyByReal || prevLegacyBySha;
    if (conflict) {
      nodes.delete(outFile.sha256);
      if (conflict.sha256) nodes.delete(conflict.sha256);
      errors.push({
        kind,
        conflict: true,
        record: relRecord,
        shot,
        output_path: toPosixRel(dir, outFile.abs),
        output_sha256: outFile.sha256,
        actual_output_sha256: outFile.sha256,
        reason: `输出文件存在重复记录：${conflict.record} 与 ${relRecord}`,
      });
      return;
    }
    seenByRealOut.set(outFile.real, { kind, record: relRecord, shot, sha256: outFile.sha256, path: toPosixRel(dir, outFile.abs) });
    seenByShaOut.set(outFile.sha256, { kind, record: relRecord, shot, sha256: outFile.sha256, path: toPosixRel(dir, outFile.abs) });
    nodes.set(outFile.sha256, node);
  };

  for (const entry of entries) {
    const absRecord = join(editDir, entry.name);
    const relRecord = toPosixRel(dir, absRecord);
    const lowerName = entry.name.toLowerCase();
    let doc;
    try {
      doc = JSON.parse(readFileSync(absRecord, 'utf8'));
    } catch (error) {
      if (lowerName.includes('splice')) {
        errors.push({
          kind: 'splice',
          record: relRecord,
          shot: null,
          output_path: null,
          output_sha256: null,
          actual_output_sha256: null,
          reason: `拼接记录不是合法 JSON：${error.message}`,
        });
      } else if (lowerName.includes('derive')) {
        errors.push({
          kind: 'derive',
          record: relRecord,
          shot: null,
          output_path: null,
          output_sha256: null,
          actual_output_sha256: null,
          reason: `派生记录不是合法 JSON：${error.message}`,
        });
      }
      continue;
    }

    if (isLegacyDerivedVideoRecord(doc)) {
      const dv = doc.derived_video;
      const dvShaDecl =
        typeof dv.sha256 === 'string' && SHA256_RE.test(dv.sha256.trim())
          ? dv.sha256.trim().toLowerCase()
          : null;
      const dvFile =
        typeof dv.path === 'string' && dv.path.trim()
          ? resolveFilmFile(dir, realDir, dv.path)
          : { ok: false };
      const dvReal = dvFile.ok ? dvFile.real : null;
      const dvSha = dvFile.ok ? dvFile.sha256 : dvShaDecl;
      const legacyInfo = { record: relRecord, sha256: dvSha };
      if (dvReal) seenLegacyByRealOut.set(dvReal, legacyInfo);
      if (dvSha) seenLegacyByShaOut.set(dvSha, legacyInfo);
      if (dvShaDecl && dvShaDecl !== dvSha) seenLegacyByShaOut.set(dvShaDecl, legacyInfo);
      const conflict =
        (dvReal && seenByRealOut.get(dvReal)) ||
        (dvSha && seenByShaOut.get(dvSha)) ||
        (dvShaDecl && seenByShaOut.get(dvShaDecl));
      if (conflict) {
        if (conflict.sha256) nodes.delete(conflict.sha256);
        if (dvSha) nodes.delete(dvSha);
        errors.push({
          kind: conflict.kind || 'derive',
          conflict: true,
          record: conflict.record,
          shot: conflict.shot ?? null,
          output_path: conflict.path || (dvFile.ok ? toPosixRel(dir, dvFile.abs) : null),
          output_sha256: conflict.sha256 || dvSha || null,
          actual_output_sha256: conflict.sha256 || (dvFile.ok ? dvFile.sha256 : null),
          reason: `输出文件存在重复记录：${conflict.record} 与 ${relRecord}`,
        });
      }
      continue;
    }

    let recordKind = null;
    if (isExplicitDeriveRecord(entry.name, doc)) {
      recordKind = 'derive';
    } else if (isSpliceRecordCandidate(entry.name, doc)) {
      recordKind = 'splice';
    } else if (isDeriveRecordCandidate(entry.name, doc)) {
      recordKind = 'derive';
    }
    if (!recordKind) continue;

    if (recordKind === 'derive') {
      const normalized = normalizeDeriveRecord(doc);
      const output = normalized?.output;
      const outFile = output?.path
        ? resolveFilmFile(dir, realDir, output.path, { requireRelative: true })
        : { ok: false, reason: '缺少文件路径' };
      const actualOutSha = outFile.ok ? outFile.sha256 : null;
      const fail = (reason, extra = {}) => {
        errors.push({
          kind: 'derive',
          record: relRecord,
          shot: normalized?.shot ?? null,
          output_path: output?.path ?? null,
          output_sha256: output?.sha256 && SHA256_RE.test(output.sha256) ? output.sha256 : null,
          actual_output_sha256: actualOutSha,
          reason,
          ...extra,
        });
      };

      if (normalized?.multiSourceReason) {
        fail(normalized.multiSourceReason);
        continue;
      }
      if (!normalized?.shot) {
        fail('派生记录缺少本镜编号（shot）');
        continue;
      }
      if (!output) {
        fail('派生记录缺少有效的 output 字段');
        continue;
      }
      const declaredOutSha = output.sha256 || '';
      if (!SHA256_RE.test(declaredOutSha)) {
        fail('派生记录缺少合法的 output.sha256 / output_sha256');
        continue;
      }
      if (!outFile.ok) {
        fail(`输出文件校验失败：${outFile.reason}`);
        continue;
      }
      if (outFile.sha256 !== declaredOutSha) {
        fail(`输出哈希不符（记录 ${declaredOutSha}，实测 ${outFile.sha256}）`);
        continue;
      }

      const source = normalized.source;
      if (!source || !source.path) {
        fail('派生记录缺少有效的 source 字段');
        continue;
      }
      const declaredSrcSha = source.sha256 || '';
      if (!SHA256_RE.test(declaredSrcSha)) {
        fail('派生记录缺少合法的 source.sha256 / source_sha256');
        continue;
      }
      const srcFile = resolveFilmFile(dir, realDir, source.path, { requireRelative: true });
      if (!srcFile.ok) {
        fail(`源稿文件校验失败：${srcFile.reason}`);
        continue;
      }
      if (srcFile.sha256 !== declaredSrcSha) {
        fail(`源稿哈希不符（记录 ${declaredSrcSha}，实测 ${srcFile.sha256}）`);
        continue;
      }
      if (!baseIndex.has(srcFile.sha256)) {
        fail(`源稿在 orders.jsonl 中没有合法来路：${srcFile.sha256}`);
        continue;
      }
      const sourceNode = baseIndex.get(srcFile.sha256);
      if (sourceNode.shot && sourceNode.shot !== normalized.shot) {
        fail(`派生记录镜头（${normalized.shot}）与源稿账本镜头（${sourceNode.shot}）不符`);
        continue;
      }

      if (normalized.processInvalidReason) {
        fail(normalized.processInvalidReason);
        continue;
      }
      if (!normalized.process) {
        fail('派生记录处理方式为空：须写脚本相对路径与 sha256，或完整命令行原文');
        continue;
      }
      let scriptVerified = false;
      if (normalized.process.script) {
        const scriptRes = verifyDeriveProcessScript(
          dir,
          realDir,
          normalized.process.script,
          normalized.process.script_sha256,
        );
        if (!scriptRes.ok) {
          fail(scriptRes.reason);
          continue;
        }
        scriptVerified = scriptRes.verified;
      }

      const directOutNode =
        baseIndex._directReceipts?.get(outFile.sha256) ||
        (baseIndex.get(outFile.sha256)?.source !== 'import' ? baseIndex.get(outFile.sha256) : null);
      if (directOutNode) {
        fail(
          `派生输出与账本已有 ${directOutNode.source} 产物（${directOutNode.order_id || directOutNode.path || outFile.sha256.slice(0, 12)}）哈希冲突`,
        );
        continue;
      }

      registerNodeOrConflict('derive', relRecord, normalized.shot, outFile, {
        sha256: outFile.sha256,
        source: 'derive',
        step: 'derive',
        input_sha: srcFile.sha256,
        order_id: null,
        shot: normalized.shot,
        version: null,
        path: toPosixRel(dir, outFile.abs),
        credits: 0,
        derive_record: relRecord,
        process: {
          ...(normalized.process.kind ? { kind: normalized.process.kind } : {}),
          ...(normalized.process.script
            ? {
                script: normalized.process.script,
                sha256: normalized.process.script_sha256,
                script_verified: scriptVerified,
              }
            : {}),
          ...(normalized.process.command ? { command: normalized.process.command } : {}),
        },
        record: doc,
      });
      continue;
    }

    const normalized = normalizeSpliceRecord(doc);
    const fail = (reason, extra = {}) => {
      errors.push({
        kind: 'splice',
        record: relRecord,
        shot: normalized?.shot ?? null,
        output_path: normalized?.output?.path ?? null,
        output_sha256:
          normalized?.output?.sha256 && SHA256_RE.test(normalized.output.sha256)
            ? normalized.output.sha256
            : null,
        actual_output_sha256: null,
        reason,
        ...extra,
      });
    };

    const output = normalized?.output;
    if (!output) {
      fail('拼接记录缺少有效的 output 字段');
      continue;
    }
    const declaredOutSha = output.sha256 || '';
    const outFile = resolveFilmFile(dir, realDir, output.path);
    const actualOutSha = outFile.ok ? outFile.sha256 : null;
    if (!SHA256_RE.test(declaredOutSha)) {
      fail('拼接记录缺少合法的 output.sha256 / output_sha256', {
        actual_output_sha256: actualOutSha,
        legacy_missing_out_sha: true,
      });
      continue;
    }
    if (!outFile.ok) {
      fail(`输出文件校验失败：${outFile.reason}`, { actual_output_sha256: actualOutSha });
      continue;
    }
    if (outFile.sha256 !== declaredOutSha) {
      fail(`输出哈希不符（记录 ${declaredOutSha}，实测 ${outFile.sha256}）`, {
        actual_output_sha256: outFile.sha256,
      });
      continue;
    }

    const rawParts = normalized.parts;
    if (rawParts.length !== 2) {
      fail(`拼接记录必须包含两份原稿，当前为 ${rawParts.length} 份`, {
        actual_output_sha256: outFile.sha256,
      });
      continue;
    }

    const verifiedParts = [];
    let partErr = null;
    let partMissingSha = false;
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = rawParts[i];
      const label = i === 0 ? 'part_a' : 'part_b';
      if (!part || typeof part !== 'object' || Array.isArray(part)) {
        partErr = `缺少 ${label} 对象`;
        break;
      }
      const declaredPartSha = typeof part.sha256 === 'string' ? part.sha256.trim().toLowerCase() : '';
      if (!SHA256_RE.test(declaredPartSha)) {
        partErr = `${label} 缺少合法的 sha256`;
        partMissingSha = !part.sha256;
        break;
      }
      const partPath = part.path ?? part.source;
      const resolvedPart = resolveFilmFile(dir, realDir, partPath);
      if (!resolvedPart.ok) {
        partErr = `${label} 文件校验失败：${resolvedPart.reason}`;
        break;
      }
      if (resolvedPart.sha256 !== declaredPartSha) {
        partErr = `${label} 哈希不符（记录 ${declaredPartSha}，实测 ${resolvedPart.sha256}）`;
        break;
      }
      if (!baseIndex.has(resolvedPart.sha256)) {
        partErr = `${label} 原稿在 orders.jsonl 中没有合法来路：${resolvedPart.sha256}`;
        break;
      }
      verifiedParts.push({
        label,
        path: toPosixRel(dir, resolvedPart.abs),
        sha256: resolvedPart.sha256,
      });
    }

    if (partErr) {
      fail(partErr, {
        actual_output_sha256: outFile.sha256,
        ...(partMissingSha ? { legacy_missing_part_sha: true } : {}),
      });
      continue;
    }

    registerNodeOrConflict('splice', relRecord, normalized.shot, outFile, {
      sha256: outFile.sha256,
      source: 'splice',
      step: 'splice',
      input_sha: verifiedParts[0].sha256,
      input_shas: verifiedParts.map((p) => p.sha256),
      order_id: null,
      shot: typeof doc.shot === 'string' ? doc.shot : null,
      version: null,
      path: toPosixRel(dir, outFile.abs),
      credits: 0,
      splice_record: relRecord,
      record: doc,
    });
  }

  return { nodes, errors };
}

export function ordersFilePath(filmDir) {
  return join(resolve(filmDir), 'orders.jsonl');
}

export function readOrders(filmDir) {
  const filePath = ordersFilePath(filmDir);
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch (error) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CORRUPT_ORDERS',
        `orders.jsonl 第 ${i + 1} 行不是合法 JSON：${error.message}`,
      );
    }
  }
  return records;
}

// Strict append-only write: never rewrites or deletes existing lines.
export function appendOrderRecord(filmDir, record) {
  const filePath = ordersFilePath(filmDir);
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
}

export function buildLineageIndex(orders) {
  const orderById = new Map();
  for (const rec of orders) {
    if (rec && rec.type === 'order' && rec.order_id) {
      orderById.set(rec.order_id, rec);
    }
  }

  const bySha = new Map();
  const directReceipts = new Map();
  for (const rec of orders) {
    if (!rec || typeof rec !== 'object') continue;
    if (!VALID_LINEAGE_SOURCES.includes(rec.source)) continue;

    const orig = rec.order_id ? orderById.get(rec.order_id) : null;
    const step = rec.step || orig?.step || rec.source;
    const inputSha = rec.input_sha ?? rec.parent_sha ?? orig?.input_sha ?? null;
    const files = Array.isArray(rec.files)
      ? rec.files
      : rec.sha256
        ? [{ path: rec.path || '', sha256: rec.sha256 }]
        : [];

    for (const f of files) {
      if (!f || typeof f.sha256 !== 'string' || !f.sha256.trim()) continue;
      const sha = f.sha256.trim().toLowerCase();
      const entry = {
        sha256: sha,
        source: rec.source,
        step,
        input_sha: typeof inputSha === 'string' && inputSha.trim() ? inputSha.trim().toLowerCase() : null,
        order_id: rec.order_id || null,
        shot: rec.shot || orig?.shot || null,
        version: rec.version ?? orig?.version ?? null,
        path: f.path || '',
        credits: rec.credits ?? null,
        record: rec,
      };
      bySha.set(sha, entry);
      if (rec.source !== 'import') {
        directReceipts.set(sha, entry);
      }
    }
  }
  bySha._directReceipts = directReceipts;
  return bySha;
}

export function traceLineage(orders, targetSha, { index: prebuiltIndex } = {}) {
  const sha = String(targetSha ?? '').trim().toLowerCase();
  const index = prebuiltIndex || buildLineageIndex(orders);
  if (!index.has(sha)) {
    return {
      found: false,
      sha256: sha,
      steps: [],
      chain_display: '',
      chain: [],
    };
  }

  const chain = [];
  const visited = new Set();
  let current = index.get(sha);
  while (current && !visited.has(current.sha256)) {
    visited.add(current.sha256);
    chain.push(current);
    if (current.input_sha && index.has(current.input_sha)) {
      current = index.get(current.input_sha);
    } else {
      break;
    }
  }
  chain.reverse();
  const steps = chain.map((node) => node.step);
  const leaf = chain[chain.length - 1];
  const spliceInputs =
    leaf?.source === 'splice' && Array.isArray(leaf.input_shas)
      ? leaf.input_shas.map((inputSha) => traceLineage(orders, inputSha, { index }))
      : undefined;
  return {
    found: true,
    sha256: sha,
    steps,
    chain_display: steps.join(' → '),
    chain: chain.map((node) => ({
      sha256: node.sha256,
      source: node.source,
      step: node.step,
      order_id: node.order_id,
      path: node.path,
      ...(node.source === 'trim' && node.record?.trim ? { trim: node.record.trim } : {}),
      ...(node.source === 'splice'
        ? { splice_record: node.splice_record, input_shas: node.input_shas }
        : {}),
      ...(node.source === 'derive'
        ? {
            derive_record: node.derive_record,
            input_sha: node.input_sha,
            process: node.process,
          }
        : {}),
    })),
    ...(leaf?.source === 'splice'
      ? { splice_record: leaf.splice_record, splice_inputs: spliceInputs }
      : {}),
    ...(leaf?.source === 'derive'
      ? { derive_record: leaf.derive_record, process: leaf.process }
      : {}),
  };
}

function collectShotFiles(shotsRoot) {
  const found = [];
  if (!existsSync(shotsRoot)) return found;

  function walk(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.name === '.gitignore' || entry.name === '.DS_Store') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'scene') continue;
        walk(full);
      } else if (entry.isFile()) {
        found.push(full);
      }
    }
  }

  walk(shotsRoot);
  return found;
}

export function auditFilm(filmDir, { sha } = {}) {
  const dir = resolve(filmDir);
  const orders = readOrders(dir);
  const baseIndex = buildLineageIndex(orders);
  const splice = loadSpliceLineage(dir, baseIndex);
  const index = new Map(baseIndex);
  for (const [nodeSha, node] of splice.nodes.entries()) {
    const existing = index.get(nodeSha);
    if (!existing || (node.source === 'derive' && existing.source === 'import')) {
      index.set(nodeSha, node);
    }
  }

  if (sha) {
    const rawSha = String(sha).trim();
    let resolvedSha = rawSha;
    let requestedRel = null;
    if (!/^[0-9a-f]{64}$/i.test(resolvedSha)) {
      const candidatePath = isAbsolute(resolvedSha) ? resolvedSha : resolve(dir, resolvedSha);
      const cwdPath = resolve(resolvedSha);
      if (existsSync(candidatePath)) {
        resolvedSha = sha256File(candidatePath);
        requestedRel = toPosixRel(dir, candidatePath);
      } else if (existsSync(cwdPath)) {
        resolvedSha = sha256File(cwdPath);
        requestedRel = toPosixRel(dir, cwdPath);
      }
    }
    const normalizedSha = resolvedSha.toLowerCase();
    const matchedError = splice.errors.find(
      (err) =>
        err.output_sha256 === normalizedSha ||
        err.actual_output_sha256 === normalizedSha ||
        (requestedRel && err.output_path === requestedRel),
    );
    if (matchedError) {
      if (matchedError.kind === 'derive') {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'DERIVE_MISMATCH',
          `本机派生稿校验失败（${matchedError.record}）：${matchedError.reason}`,
          { sha256: normalizedSha, derive_error: matchedError },
        );
      }
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'SPLICE_MISMATCH',
        `本机拼接稿校验失败（${matchedError.record}）：${matchedError.reason}`,
        { sha256: normalizedSha, splice_error: matchedError },
      );
    }
    const lineage = traceLineage(orders, normalizedSha, { index });
    if (!lineage.found) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_LINEAGE',
        `在 orders.jsonl 中查不到该文件的合法来路（仅认 collect/import/render/trim 及已校验拼接/派生记录）：${resolvedSha}`,
        { sha256: resolvedSha },
      );
    }
    return {
      ok: true,
      mode: 'trace',
      ...lineage,
    };
  }

  if (splice.errors.length > 0) {
    const detail = splice.errors.map((err) => `${err.record}: ${err.reason}`).join('；');
    if (splice.errors.every((err) => err.kind === 'derive')) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'DERIVE_MISMATCH',
        `本机派生稿校验失败：${detail}`,
        { film_dir: dir, derive_errors: splice.errors },
      );
    }
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'SPLICE_MISMATCH',
      `本机拼接稿校验失败：${detail}`,
      { film_dir: dir, splice_errors: splice.errors },
    );
  }

  const shotFiles = collectShotFiles(join(dir, 'shots'));
  const traced = [];
  const untraced = [];

  for (const absPath of shotFiles) {
    const fileSha = sha256File(absPath);
    const relPath = toPosixRel(dir, absPath);
    if (index.has(fileSha)) {
      const node = index.get(fileSha);
      traced.push({
        path: relPath,
        sha256: fileSha,
        source: node.source,
        step: node.step,
        ...(node.splice_record ? { splice_record: node.splice_record } : {}),
        ...(node.derive_record ? { derive_record: node.derive_record } : {}),
      });
    } else {
      untraced.push({ path: relPath, sha256: fileSha });
    }
  }

  return {
    ok: untraced.length === 0,
    mode: 'scan',
    film_dir: dir,
    traced_count: traced.length,
    untraced_count: untraced.length,
    untraced,
    traced,
  };
}

export function importAsset(
  filmDir,
  { shot, file, source, note = '', step = 'import', version = 1 },
) {
  const dir = resolve(filmDir);
  if (!shot || !String(shot).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'import 需要提供 --shot');
  }
  if (!file || !String(file).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILE', 'import 需要提供 --file');
  }
  const importSource = String(source ?? '').trim();
  if (!VALID_IMPORT_SOURCES.includes(importSource)) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'BAD_IMPORT_SOURCE',
      `import 的 --source 仅允许 flow 或 manual，当前：${importSource}`,
    );
  }
  const absFile = isAbsolute(file)
    ? resolve(file)
    : existsSync(resolve(dir, file))
      ? resolve(dir, file)
      : resolve(file);
  if (!existsSync(absFile)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到待登记文件：${file}`);
  }

  const fileSha = sha256File(absFile);
  const relPath = toPosixRel(dir, absFile);
  const record = {
    type: 'import',
    source: 'import',
    import_source: importSource,
    shot: String(shot).trim(),
    version: Number(version) || 1,
    step: String(step || 'import').trim(),
    credits: 0,
    files: [{ path: relPath, sha256: fileSha }],
    note: String(note || '').trim(),
    imported_at: new Date().toISOString(),
  };
  appendOrderRecord(dir, record);
  return { ok: true, record };
}
