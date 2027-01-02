import { quarantinedOrders, rejectQuarantined, rejectQuarantinedSource } from './quarantine.mjs';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  egressRules,
  hasExactMivoRule,
  hasExactServiceRule,
  imageReceiptSteps,
  readFilm,
  sha256File,
  sha256Json,
  toPosixRel,
} from './film.mjs';
import { VALID_GATES, verifyGate } from './approvals.mjs';
import { isVerifiedDeriveProof, verifyDerivedImport } from './derive-verify.mjs';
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
    !Object.hasOwn(doc, 'primary_source') &&
    !Object.hasOwn(doc, 'auxiliary_sources') &&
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
    (Object.hasOwn(doc, 'source') ||
      Object.hasOwn(doc, 'primary_source') ||
      Object.hasOwn(doc, 'auxiliary_sources')) &&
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

// 统一规范化本机派生记录（audit.mjs 与 orders.mjs 共用）：
// 1. 单稿派生：1 份源稿（source）+ 脚本相对路径与 sha256 或完整命令行原文；
// 2. 多源合成：1 份主源稿（source / primary_source）+ 若干辅助源稿（auxiliary_sources）；
//    仍显式识别并拒绝 part_a/part_b、sources 等扁平多源写法（两份本镜原稿应走拼接记录）；
// 3. 无脚本手修：处理方式写参数文件（params_file，带 sha256）+ 蒙版目录清单（masks，逐个文件带 sha256），
//    并明标「无脚本手修」（manual_no_script: true），不得混写脚本或命令。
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
  } else if (Object.hasOwn(doc, 'source') && Object.hasOwn(doc, 'primary_source')) {
    multiSourceReason = '派生记录不能同时填写 source 与 primary_source';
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

  let primaryFallbackSha = doc.source_sha256;
  if (Object.hasOwn(doc, 'primary_source')) {
    primaryFallbackSha = doc.primary_source_sha256 ?? doc.source_sha256;
    if (Array.isArray(doc.primary_source)) {
      rawSources.push(...doc.primary_source);
    } else if (doc.primary_source !== null && doc.primary_source !== undefined) {
      rawSources.push(doc.primary_source);
    }
  } else if (Object.hasOwn(doc, 'source')) {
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
      ? normalizeFileRef(rawSources[0], primaryFallbackSha)
      : null;

  let auxiliarySources = [];
  let auxiliaryInvalidReason = null;
  if (Object.hasOwn(doc, 'auxiliary_sources')) {
    const rawAux = doc.auxiliary_sources;
    if (!Array.isArray(rawAux) || rawAux.length === 0) {
      auxiliaryInvalidReason = '多源派生记录的 auxiliary_sources 必须为非空数组（单稿派生请省略该字段）';
    } else {
      for (let i = 0; i < rawAux.length; i += 1) {
        const item = rawAux[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          auxiliaryInvalidReason = `辅助源稿 #${i + 1} 格式无效（须为含 path 与 sha256 的对象）`;
          break;
        }
        const ref = normalizeFileRef(item);
        if (!ref || !ref.path) {
          auxiliaryInvalidReason = `辅助源稿 #${i + 1} 缺少有效路径（path）`;
          break;
        }
        if (Object.hasOwn(item, 'shot') && item.shot !== null && item.shot !== undefined) {
          if (typeof item.shot !== 'string' || !item.shot.trim()) {
            auxiliaryInvalidReason = `辅助源稿 #${i + 1} 的 shot 字段必须为非空字符串`;
            break;
          }
        }
        if (Object.hasOwn(item, 'order_id') && item.order_id !== null && item.order_id !== undefined) {
          if (typeof item.order_id !== 'string' || !item.order_id.trim()) {
            auxiliaryInvalidReason = `辅助源稿 #${i + 1} 的 order_id 字段必须为非空字符串`;
            break;
          }
        }
        auxiliarySources.push({
          path: ref.path,
          sha256: ref.sha256,
          shot: typeof item.shot === 'string' && item.shot.trim() ? item.shot.trim() : null,
          order_id: typeof item.order_id === 'string' && item.order_id.trim() ? item.order_id.trim() : null,
        });
      }
      if (auxiliaryInvalidReason) auxiliarySources = [];
    }
  }

  let rawProcess;
  if (Object.hasOwn(doc, 'process')) {
    rawProcess = doc.process;
  } else if (Object.hasOwn(doc, 'method')) {
    rawProcess = doc.method;
  } else if (
    Object.hasOwn(doc, 'script') ||
    Object.hasOwn(doc, 'script_path') ||
    Object.hasOwn(doc, 'command') ||
    Object.hasOwn(doc, 'cmd') ||
    Object.hasOwn(doc, 'manual_no_script') ||
    Object.hasOwn(doc, 'params_file') ||
    Object.hasOwn(doc, 'masks') ||
    Object.hasOwn(doc, 'mask_manifest')
  ) {
    rawProcess = {
      ...(Object.hasOwn(doc, 'script') ? { script: doc.script } : {}),
      ...(Object.hasOwn(doc, 'script_path') ? { script_path: doc.script_path } : {}),
      ...(Object.hasOwn(doc, 'script_sha256') ? { script_sha256: doc.script_sha256 } : {}),
      ...(Object.hasOwn(doc, 'command') ? { command: doc.command } : {}),
      ...(Object.hasOwn(doc, 'cmd') ? { cmd: doc.cmd } : {}),
      ...(Object.hasOwn(doc, 'manual_no_script') ? { manual_no_script: doc.manual_no_script } : {}),
      ...(Object.hasOwn(doc, 'params_file') ? { params_file: doc.params_file } : {}),
      ...(Object.hasOwn(doc, 'params_sha256') ? { params_sha256: doc.params_sha256 } : {}),
      ...(Object.hasOwn(doc, 'masks') ? { masks: doc.masks } : {}),
      ...(Object.hasOwn(doc, 'mask_manifest') ? { mask_manifest: doc.mask_manifest } : {}),
    };
  }

  let processInfo = null;
  let processInvalidReason = null;
  if (rawProcess !== undefined && rawProcess !== null) {
    if (typeof rawProcess === 'string') {
      const cmd = rawProcess.trim();
      if (Object.hasOwn(doc, 'manual_no_script') && doc.manual_no_script !== undefined) {
        if (typeof doc.manual_no_script !== 'boolean') {
          processInvalidReason = 'manual_no_script 必须为布尔值';
        } else if (doc.manual_no_script === true && cmd) {
          processInvalidReason = '无脚本手修记录不得同时填写脚本或命令（不补写未留下的脚本或命令）';
        }
      }
      if (!processInvalidReason && cmd) {
        processInfo = {
          script: null,
          script_sha256: null,
          command: cmd,
          kind: null,
          manual_no_script: false,
          reproducible: true,
        };
      }
    } else if (typeof rawProcess === 'object' && !Array.isArray(rawProcess)) {
      const checkStrField = (obj, key) => {
        if (!Object.hasOwn(obj, key) || obj[key] === null || obj[key] === undefined) return true;
        return typeof obj[key] === 'string';
      };
      const badKey = [
        'script',
        'script_path',
        'sha256',
        'script_sha256',
        'command',
        'cmd',
        'kind',
        'mode',
        'label',
        'params_sha256',
        'params_file_sha256',
      ].find((k) => !checkStrField(rawProcess, k));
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
        const modeText =
          typeof rawProcess.mode === 'string' && rawProcess.mode.trim()
            ? rawProcess.mode.trim()
            : null;
        const labelText =
          typeof rawProcess.label === 'string' && rawProcess.label.trim()
            ? rawProcess.label.trim()
            : null;

        const hasTopManual = Object.hasOwn(doc, 'manual_no_script') && doc.manual_no_script !== undefined;
        const hasProcManual =
          Object.hasOwn(rawProcess, 'manual_no_script') && rawProcess.manual_no_script !== undefined;
        if (hasTopManual && typeof doc.manual_no_script !== 'boolean') {
          processInvalidReason = 'manual_no_script 必须为布尔值';
        } else if (hasProcManual && typeof rawProcess.manual_no_script !== 'boolean') {
          processInvalidReason = 'manual_no_script 必须为布尔值';
        } else if (hasTopManual && hasProcManual && doc.manual_no_script !== rawProcess.manual_no_script) {
          processInvalidReason = '顶层与 process.manual_no_script 标记冲突';
        }

        const manualFlag = hasProcManual
          ? rawProcess.manual_no_script
          : hasTopManual
            ? doc.manual_no_script
            : undefined;
        const hasParamsField =
          Object.hasOwn(rawProcess, 'params_file') &&
          rawProcess.params_file !== undefined &&
          rawProcess.params_file !== null;
        const hasMasksKey =
          Object.hasOwn(rawProcess, 'masks') &&
          rawProcess.masks !== undefined &&
          rawProcess.masks !== null;
        const hasMaskManifestKey =
          Object.hasOwn(rawProcess, 'mask_manifest') &&
          rawProcess.mask_manifest !== undefined &&
          rawProcess.mask_manifest !== null;
        const hasManualMarkerText =
          modeText === '无脚本手修' || labelText === '无脚本手修' || kind === '无脚本手修';
        const hasExplicitManualDeclaration =
          manualFlag === true ||
          hasManualMarkerText ||
          kind === 'manual_no_script' ||
          modeText === 'manual_no_script';
        const hasManualMaterials = hasParamsField || hasMasksKey || hasMaskManifestKey;

        if (!processInvalidReason && (script || command)) {
          if (hasExplicitManualDeclaration) {
            processInvalidReason =
              '无脚本手修记录不得同时填写脚本或命令（不补写未留下的脚本或命令）';
          } else {
            processInfo = {
              script,
              script_sha256: rawScriptSha ? rawScriptSha.toLowerCase() : null,
              command,
              kind,
              manual_no_script: false,
              reproducible: true,
            };
          }
        } else if (
          !processInvalidReason &&
          (hasExplicitManualDeclaration || manualFlag !== undefined || hasManualMaterials)
        ) {
          if (hasMasksKey && hasMaskManifestKey) {
            processInvalidReason = '处理方式不能同时填写 masks 与 mask_manifest';
          } else {
            const isExplicitlyMarked =
              manualFlag === true || (manualFlag === undefined && hasManualMarkerText);
            if (!isExplicitlyMarked) {
              processInvalidReason =
                '无脚本手修记录缺少「无脚本手修」标记（须明标 manual_no_script: true）';
            } else {
              const paramsFile = hasParamsField
                ? normalizeFileRef(
                    rawProcess.params_file,
                    rawProcess.params_sha256 ?? rawProcess.params_file_sha256,
                  )
                : null;
              const rawMasks = hasMasksKey ? rawProcess.masks : rawProcess.mask_manifest;
              if (!hasParamsField) {
                processInvalidReason = '无脚本手修记录缺少参数文件（params_file）';
              } else if (!paramsFile || !paramsFile.path) {
                processInvalidReason = '无脚本手修参数文件（params_file）缺少有效路径';
              } else if (!rawMasks || typeof rawMasks !== 'object' || Array.isArray(rawMasks)) {
                processInvalidReason = '无脚本手修记录缺少有效的蒙版目录清单（masks）';
              } else if (typeof rawMasks.dir !== 'string' || !rawMasks.dir.trim()) {
                processInvalidReason = '蒙版目录清单缺少有效目录路径（masks.dir）';
              } else if (!Array.isArray(rawMasks.files) || rawMasks.files.length === 0) {
                processInvalidReason = '蒙版目录清单的 files 必须为非空数组';
              } else if (
                Object.hasOwn(rawMasks, 'count') &&
                rawMasks.count !== undefined &&
                rawMasks.count !== null &&
                (!Number.isInteger(rawMasks.count) || rawMasks.count <= 0)
              ) {
                processInvalidReason = '蒙版目录清单的 count 必须为正整数';
              } else if (
                Object.hasOwn(rawMasks, 'count') &&
                rawMasks.count !== undefined &&
                rawMasks.count !== null &&
                rawMasks.count !== rawMasks.files.length
              ) {
                processInvalidReason = `蒙版目录清单 count（${rawMasks.count}）与文件数（${rawMasks.files.length}）不符`;
              } else {
                const normalizedMaskFiles = [];
                for (let i = 0; i < rawMasks.files.length; i += 1) {
                  const mf = rawMasks.files[i];
                  if (!mf || typeof mf !== 'object' || Array.isArray(mf)) {
                    processInvalidReason = `蒙版清单第 ${i + 1} 项格式无效（须为含 path 与 sha256 的对象）`;
                    break;
                  }
                  const mref = normalizeFileRef(mf);
                  if (!mref || !mref.path) {
                    processInvalidReason = `蒙版清单第 ${i + 1} 项缺少有效路径（path）`;
                    break;
                  }
                  normalizedMaskFiles.push(mref);
                }
                if (!processInvalidReason) {
                  processInfo = {
                    script: null,
                    script_sha256: null,
                    command: null,
                    kind,
                    manual_no_script: true,
                    reproducible: false,
                    label: '无脚本手修',
                    params_file: paramsFile,
                    masks: {
                      dir: rawMasks.dir.trim(),
                      files: normalizedMaskFiles,
                      count: normalizedMaskFiles.length,
                    },
                  };
                }
              }
            }
          }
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
    auxiliary_sources: auxiliarySources,
    auxiliaryInvalidReason,
    sourceCount: rawSources.length + auxiliarySources.length,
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

function hasDotDotSegment(relPath) {
  return String(relPath || '')
    .split(/[\\/]/)
    .includes('..');
}

function verifyManualDeriveMaterials(dir, realDir, paramsFile, masksInfo, reservedReals) {
  if (!paramsFile || !paramsFile.path) {
    return { ok: false, reason: '无脚本手修记录缺少参数文件（params_file）' };
  }
  if (!paramsFile.sha256 || !SHA256_RE.test(paramsFile.sha256)) {
    return { ok: false, reason: '无脚本手修参数文件缺少合法的 64 位 sha256' };
  }
  const resolvedParams = resolveFilmFile(dir, realDir, paramsFile.path, { requireRelative: true });
  if (!resolvedParams.ok) {
    return { ok: false, reason: `参数文件校验失败：${resolvedParams.reason}` };
  }
  if (resolvedParams.sha256 !== paramsFile.sha256) {
    return {
      ok: false,
      reason: `参数文件哈希不符（记录 ${paramsFile.sha256}，实测 ${resolvedParams.sha256}）`,
    };
  }
  if (reservedReals.has(resolvedParams.real)) {
    return { ok: false, reason: `参数文件不能与源稿或输出文件相同：${paramsFile.path}` };
  }

  if (!masksInfo || typeof masksInfo.dir !== 'string' || !masksInfo.dir.trim()) {
    return { ok: false, reason: '无脚本手修记录缺少有效的蒙版目录（masks.dir）' };
  }
  const rawMasksDir = masksInfo.dir.trim();
  if (!isRelativeFilmPath(rawMasksDir) || hasDotDotSegment(rawMasksDir)) {
    return { ok: false, reason: `蒙版目录必须为片子目录内的相对路径：${rawMasksDir}` };
  }
  const masksDirAbs = resolve(dir, rawMasksDir);
  let masksDirStat;
  try {
    masksDirStat = lstatSync(masksDirAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, reason: `蒙版目录不存在：${rawMasksDir}` };
    }
    return { ok: false, reason: `无法读取蒙版目录：${rawMasksDir}（${err.message}）` };
  }
  let realMasksDir;
  try {
    realMasksDir = realpathSync(masksDirAbs);
  } catch {
    return { ok: false, reason: `蒙版目录指向无效或悬空软链：${rawMasksDir}` };
  }
  if (!isInsideDir(realDir, realMasksDir) || !statSync(realMasksDir).isDirectory()) {
    return { ok: false, reason: `蒙版目录不在片子目录内或不是目录：${rawMasksDir}` };
  }

  const diskFilesByReal = new Map();
  let walkErr = null;
  function walkMasks(curAbs) {
    if (walkErr) return;
    const dirEntries = readdirSync(curAbs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const ent of dirEntries) {
      if (ent.name === '.gitignore' || ent.name === '.DS_Store') continue;
      const full = join(curAbs, ent.name);
      if (ent.isSymbolicLink()) {
        let realTarget;
        try {
          realTarget = realpathSync(full);
        } catch {
          walkErr = `蒙版目录包含无效或悬空软链：${toPosixRel(dir, full)}`;
          return;
        }
        if (!isInsideDir(realMasksDir, realTarget) || !isInsideDir(realDir, realTarget)) {
          walkErr = `蒙版目录包含越界软链：${toPosixRel(dir, full)}`;
          return;
        }
        if (statSync(realTarget).isDirectory()) {
          walkErr = `蒙版目录不允许目录软链：${toPosixRel(dir, full)}`;
          return;
        }
        if (statSync(realTarget).isFile()) {
          if (diskFilesByReal.has(realTarget)) {
            walkErr = `蒙版目录包含重复软链：${toPosixRel(dir, full)}`;
            return;
          }
          diskFilesByReal.set(realTarget, toPosixRel(dir, full));
        }
      } else if (ent.isDirectory()) {
        walkMasks(full);
      } else if (ent.isFile()) {
        const realFile = realpathSync(full);
        if (!isInsideDir(realMasksDir, realFile) || !isInsideDir(realDir, realFile)) {
          walkErr = `蒙版文件越出蒙版目录：${toPosixRel(dir, full)}`;
          return;
        }
        if (diskFilesByReal.has(realFile)) {
          walkErr = `蒙版目录包含重复软链或重复实体：${toPosixRel(dir, full)}`;
          return;
        }
        diskFilesByReal.set(realFile, toPosixRel(dir, full));
      }
    }
  }
  walkMasks(masksDirAbs);
  if (walkErr) {
    return { ok: false, reason: walkErr };
  }
  if (diskFilesByReal.size === 0) {
    return { ok: false, reason: `蒙版目录为空：${rawMasksDir}` };
  }

  const normMasksDirRel = toPosixRel(dir, masksDirAbs).replace(/\/+$/, '');
  const seenManifestReals = new Set();
  const extraInManifest = [];
  const verifiedFiles = [];

  for (let i = 0; i < masksInfo.files.length; i += 1) {
    const item = masksInfo.files[i];
    const declaredSha = item.sha256 || '';
    if (!SHA256_RE.test(declaredSha)) {
      return { ok: false, reason: `蒙版清单第 ${i + 1} 项（${item.path}）缺少合法的 64 位 sha256` };
    }
    if (!isRelativeFilmPath(item.path) || hasDotDotSegment(item.path)) {
      return { ok: false, reason: `蒙版文件路径必须为片子目录内的相对路径：${item.path}` };
    }
    const cleanItem = item.path.replace(/\\/g, '/').replace(/^\.\//, '');
    const isFilmRelativeInsideMasks = cleanItem.startsWith(`${normMasksDirRel}/`);
    let candidateAbs;
    if (isFilmRelativeInsideMasks) {
      candidateAbs = resolve(dir, cleanItem);
    } else {
      const asFilmAbs = resolve(dir, cleanItem);
      const asMaskAbs = resolve(masksDirAbs, cleanItem);
      if (existsSync(asFilmAbs) && !existsSync(asMaskAbs)) {
        let realAsFilm = null;
        try {
          realAsFilm = realpathSync(asFilmAbs);
        } catch {
          realAsFilm = null;
        }
        if (!realAsFilm || !isInsideDir(realMasksDir, realAsFilm)) {
          return { ok: false, reason: `蒙版文件不在蒙版目录内：${item.path}` };
        }
        candidateAbs = asFilmAbs;
      } else {
        candidateAbs = asMaskAbs;
      }
    }

    let itemLstat;
    try {
      itemLstat = lstatSync(candidateAbs);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        extraInManifest.push(item.path);
        continue;
      }
      return { ok: false, reason: `无法读取蒙版文件（${item.path}）：${err.message}` };
    }
    let realItem;
    try {
      realItem = realpathSync(candidateAbs);
    } catch {
      return { ok: false, reason: `蒙版文件指向无效或悬空软链：${item.path}` };
    }
    if (!isInsideDir(realMasksDir, realItem) || !isInsideDir(realDir, realItem) || !statSync(realItem).isFile()) {
      return { ok: false, reason: `蒙版文件不在蒙版目录内或不是普通文件：${item.path}` };
    }
    if (reservedReals.has(realItem)) {
      return { ok: false, reason: `蒙版文件不能与源稿或输出文件相同：${item.path}` };
    }
    if (seenManifestReals.has(realItem)) {
      return { ok: false, reason: `蒙版清单包含重复文件：${item.path}` };
    }
    const actualSha = sha256File(candidateAbs);
    if (actualSha !== declaredSha) {
      return {
        ok: false,
        reason: `蒙版文件哈希不符（${item.path}：记录 ${declaredSha}，实测 ${actualSha}）`,
      };
    }
    seenManifestReals.add(realItem);
    verifiedFiles.push({
      path: toPosixRel(dir, candidateAbs),
      sha256: actualSha,
      isSymlink: itemLstat.isSymbolicLink(),
    });
  }

  if (extraInManifest.length > 0) {
    return {
      ok: false,
      reason: `蒙版清单多出文件（磁盘不存在）：${extraInManifest.join(', ')}`,
    };
  }

  const missingFromManifest = [];
  for (const [diskReal, diskRel] of diskFilesByReal.entries()) {
    if (!seenManifestReals.has(diskReal)) {
      missingFromManifest.push(diskRel);
    }
  }
  if (missingFromManifest.length > 0) {
    return {
      ok: false,
      reason: `蒙版清单缺少目录中的文件：${missingFromManifest.join(', ')}`,
    };
  }

  const materialReals = new Set([resolvedParams.real, ...seenManifestReals]);
  return {
    ok: true,
    params_file: {
      path: toPosixRel(dir, resolvedParams.abs),
      sha256: resolvedParams.sha256,
    },
    masks: {
      dir: normMasksDirRel,
      count: verifiedFiles.length,
      files: verifiedFiles.map(({ path: p, sha256 }) => ({ path: p, sha256 })),
    },
    materialReals,
    masksDirIsSymlink: masksDirStat.isSymbolicLink(),
  };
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
  const ledgerRows = Array.isArray(baseIndex?._orders)
    ? baseIndex._orders
    : existsSync(ordersFilePath(dir))
      ? readOrders(dir)
      : [];
  const shotOwnedOrderCache = new Map();
  const getShotOwnedOrderMap = (shot) => {
    if (!shot) return new Map();
    if (!shotOwnedOrderCache.has(shot)) {
      shotOwnedOrderCache.set(shot, collectShotOwnedOrderBySha(dir, ledgerRows, shot));
    }
    return shotOwnedOrderCache.get(shot);
  };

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

  // 扫描整片时只标记命中的输出，等待调用方选中该输出后再拒收。
  const isolated = new Set(quarantinedOrders(ledgerRows).flatMap(group => group.shas));
  records: for (const entry of entries) {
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
      if (srcFile.real === outFile.real) {
        fail('源稿路径不能与输出文件相同');
        continue;
      }
      if (isolated.has(srcFile.sha256)) {
        fail('源图已隔离：' + srcFile.sha256, { code: 'QUARANTINED_IMAGE', actual_output_sha256: outFile.sha256 });
        continue records;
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

      if (normalized.auxiliaryInvalidReason) {
        fail(normalized.auxiliaryInvalidReason);
        continue;
      }

      const verifiedAux = [];
      const seenSourceReals = new Set([srcFile.real]);
      const seenSourceShas = new Set([srcFile.sha256]);
      let auxErr = null;
      for (let i = 0; i < (normalized.auxiliary_sources || []).length; i += 1) {
        const aux = normalized.auxiliary_sources[i];
        const declaredAuxSha = aux.sha256 || '';
        if (!SHA256_RE.test(declaredAuxSha)) {
          auxErr = `辅助源稿 #${i + 1} 缺少合法的 64 位 sha256`;
          break;
        }
        const auxFile = resolveFilmFile(dir, realDir, aux.path, { requireRelative: true });
        if (!auxFile.ok) {
          auxErr = `辅助源稿 #${i + 1} 文件校验失败：${auxFile.reason}`;
          break;
        }
        if (auxFile.sha256 !== declaredAuxSha) {
          auxErr = `辅助源稿 #${i + 1} 哈希不符（记录 ${declaredAuxSha}，实测 ${auxFile.sha256}）`;
          break;
        }
        if (auxFile.real === outFile.real || auxFile.sha256 === outFile.sha256) {
          auxErr = `辅助源稿 #${i + 1} 不能与输出文件相同`;
          break;
        }
        if (seenSourceReals.has(auxFile.real) || seenSourceShas.has(auxFile.sha256)) {
          auxErr = `多源派生记录包含重复源稿（辅助源稿 #${i + 1}：${aux.path}）`;
          break;
        }
        if (isolated.has(auxFile.sha256)) {
          fail('源图已隔离：' + auxFile.sha256, { code: 'QUARANTINED_IMAGE', actual_output_sha256: outFile.sha256 });
          continue records;
        }
        if (!baseIndex.has(auxFile.sha256)) {
          auxErr = `辅助源稿 #${i + 1} 在 orders.jsonl 中没有合法来路：${auxFile.sha256}`;
          break;
        }
        const auxNode = baseIndex.get(auxFile.sha256);
        const auxDirectNode = baseIndex._directReceipts?.get(auxFile.sha256);
        const auxOrderShot = auxDirectNode?.order_id
          ? auxDirectNode.shot
          : auxNode.order_id
            ? auxNode.shot
            : null;
        const auxOrderId = auxDirectNode?.order_id || auxNode.order_id || null;
        const shotOwnedMap = getShotOwnedOrderMap(normalized.shot);
        const ownedSameShotOrder = shotOwnedMap.get(auxFile.sha256) || null;
        if (aux.shot && auxNode.shot && auxNode.shot !== aux.shot) {
          auxErr = `辅助源稿 #${i + 1} 声明镜头（${aux.shot}）与账本镜头（${auxNode.shot}）不符`;
          break;
        }
        if (aux.order_id && auxOrderId !== aux.order_id) {
          auxErr = `辅助源稿 #${i + 1} 声明单号（${aux.order_id}）与账本单号（${auxOrderId || '无'}）不符`;
          break;
        }
        const effectiveSameShotOrder =
          (auxOrderId && auxOrderShot === normalized.shot ? auxOrderId : null) || ownedSameShotOrder;
        if (effectiveSameShotOrder) {
          auxErr = `多源派生记录的辅助源稿 #${i + 1}（${effectiveSameShotOrder}）与主源稿都属于本镜（${normalized.shot}）单号，两份源稿都属于本镜单号时应走拼接记录，不能用多源派生记录顶替`;
          break;
        }
        seenSourceReals.add(auxFile.real);
        seenSourceShas.add(auxFile.sha256);
        verifiedAux.push({
          path: toPosixRel(dir, auxFile.abs),
          sha256: auxFile.sha256,
          shot: auxOrderShot || auxNode.shot || null,
          order_id: auxOrderId,
        });
      }
      if (auxErr) {
        fail(auxErr);
        continue;
      }

      if (normalized.processInvalidReason) {
        fail(normalized.processInvalidReason);
        continue;
      }
      if (!normalized.process) {
        fail('派生记录处理方式为空：须写脚本相对路径与 sha256、完整命令行原文，或标明「无脚本手修」的参数文件与蒙版清单');
        continue;
      }
      let scriptVerified = false;
      let manualMaterials = null;
      if (normalized.process.manual_no_script) {
        const reservedReals = new Set([outFile.real, ...seenSourceReals]);
        const manualRes = verifyManualDeriveMaterials(
          dir,
          realDir,
          normalized.process.params_file,
          normalized.process.masks,
          reservedReals,
        );
        if (!manualRes.ok) {
          fail(manualRes.reason);
          continue;
        }
        manualMaterials = manualRes;
      } else if (normalized.process.script) {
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

      const isMultiSource = verifiedAux.length > 0;
      const isManualNoScript = Boolean(normalized.process.manual_no_script);
      const auxiliaryInputShas = verifiedAux.map((a) => a.sha256);
      const allInputShas = [srcFile.sha256, ...auxiliaryInputShas];

      registerNodeOrConflict('derive', relRecord, normalized.shot, outFile, {
        sha256: outFile.sha256,
        source: 'derive',
        step: isManualNoScript ? 'derive_manual' : 'derive',
        input_sha: srcFile.sha256,
        ...(isMultiSource
          ? {
              multi_source: true,
              primary_input_sha: srcFile.sha256,
              auxiliary_input_shas: auxiliaryInputShas,
              input_shas: allInputShas,
              auxiliary_sources: verifiedAux,
            }
          : {}),
        manual_no_script: isManualNoScript,
        reproducible: !isManualNoScript,
        ...(isManualNoScript
          ? {
              category: '手修、不可复现',
              material_reals: [...manualMaterials.materialReals],
            }
          : {}),
        order_id: null,
        shot: normalized.shot,
        version: null,
        path: toPosixRel(dir, outFile.abs),
        credits: 0,
        derive_record: relRecord,
        process: isManualNoScript
          ? {
              ...(normalized.process.kind ? { kind: normalized.process.kind } : {}),
              manual_no_script: true,
              reproducible: false,
              label: '无脚本手修',
              params_file: manualMaterials.params_file,
              masks: manualMaterials.masks,
            }
          : {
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
      if (isolated.has(resolvedPart.sha256)) {
        fail('源图已隔离：' + resolvedPart.sha256, { code: 'QUARANTINED_IMAGE', actual_output_sha256: outFile.sha256 });
        continue records;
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

// 行号供人工复核，序号用于已经跳过空行的对账快照。两者都从 1 开始。
function voidedImports(rows) {
  const voids = new Map();
  for (const [i, row] of rows.entries()) {
    if (row?.type !== 'import_void') continue;
    const index = (row.import_index ?? row.import_line) - 1;
    const target = rows[index];
    if (index >= i || target?.type !== 'import' || target.shot !== row.shot) continue;
    if (target.files?.some(f => f.path === row.path && f.sha256 === row.sha256)) voids.set(index, row);
  }
  return voids;
}

export function effectiveOrders(rows) {
  const voids = voidedImports(rows);
  const active = [];
  const positions = new Map();
  for (const [i, row] of rows.entries()) {
    if (row?.type === 'import_void' || voids.has(i)) continue;
    if (row?.type === 'collect') positions.set(row.order_id, active.length);
    if (row?.type !== 'collect_correction') {
      active.push(row);
      continue;
    }
    const index = positions.get(row.order_id);
    const current = active[index];
    if (!current || !row.platform_order_id || !row.files?.length ||
        !['platform_order_id','shot','version','slot','step'].every(k => current[k] === row[k]) ||
        row.files.length !== current.files?.length ||
        JSON.stringify(row.replaced_files) !== JSON.stringify(current.files)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'INVALID_CORRECTION', '收图更正与原收取不一致');
    }
    active[index] = { ...current, files: row.files,
      voided_files: [...(current.voided_files ?? []), ...current.files] };
  }
  return active;
}

export function rejectVoidedImage(orders, sha) {
  rejectQuarantined(orders, sha);
  if (sha && orders.some(r => r.voided_files?.some(f => f.sha256 === sha))) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'VOIDED_IMAGE', '该图片已被收图更正作废：' + sha);
  }
}

export function readOrders(filmDir) {
  return effectiveOrders(readOrderHistory(filmDir));
}

export function voidImport(filmDir, { shot, sha256, reason }) {
  const sha = String(sha256 ?? '').trim().toLowerCase();
  if (!shot?.trim() || !SHA256_RE.test(sha) || !reason?.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_IMPORT_VOID', '需要镜头号、64 位 sha256 和作废原因');
  }
  const lines = [];
  const rows = readOrderHistory(filmDir, lines);
  const voids = voidedImports(rows);
  let prior;
  for (const [i, row] of rows.entries()) {
    if (row?.type !== 'import' || row.shot !== shot.trim()) continue;
    const file = row.files?.find(f => f.sha256 === sha);
    if (!file) continue;
    if (voids.has(i)) {
      prior = voids.get(i);
      continue;
    }
    const record = {
      type: 'import_void', import_line: lines[i], import_index: i + 1,
      shot: row.shot, path: file.path, sha256: sha,
      reason: reason.trim(), voided_at: new Date().toISOString(),
    };
    const path = ordersFilePath(filmDir);
    const separator = readFileSync(path, 'utf8').endsWith('\n') ? '' : '\n';
    appendFileSync(path, separator + JSON.stringify(record) + '\n', 'utf8');
    return { ok: true, already_voided: false, record };
  }
  if (prior) return { ok: true, already_voided: true, record: prior };
  throw new VsError(EXIT_CODES.RULE_REJECTED, 'IMPORT_NOT_FOUND', '该镜头没有此文件的 import 记录');
}

function findReviewCopy(root, size, digest) {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      const found = findReviewCopy(path, size, digest);
      if (found) return found;
    } else if (entry.isFile() && statSync(path).size === size && sha256File(path) === digest()) {
      return path;
    }
  }
}

// 只认开拍时已签的角色路径。后续增补可承接原签批，不能给新文件追加这个例外。
function openingCoversCharacter(payload, path) {
  const production = payload.production;
  if (!production || !/\.(png|jpe?g|webp|gif)$/i.test(path)) return false;
  const fingerprint = production.film_sha256 ?? payload.opening_film_sha256 ??
    payload.files?.find(f => f.path === 'film.json')?.sha256;
  return SHA256_RE.test(fingerprint) && hasExactMivoRule(production.egress, path);
}

const FINAL_DIR_RE = /^final-[A-Za-z0-9._-]+$/;
const PASS_DECISIONS = new Set(['pass', 'approve', 'approved']);
const PASS_STATUSES = new Set([
  'approved', 'confirmed', 'accepted', 'pass', 'passed', 'final', 'finalized', '已定稿', '已确认', '通过',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isRejectedRecord(record) {
  if (!isPlainObject(record)) return false;
  if (Object.hasOwn(record, 'approved') && record.approved !== true) return true;
  if (Object.hasOwn(record, 'confirmed') && record.confirmed !== true) return true;
  if (record.rejected === true || record.denied === true || record.revoked === true) return true;
  if (record.decision !== undefined && !PASS_DECISIONS.has(String(record.decision).trim().toLowerCase())) return true;
  if (record.status !== undefined && !PASS_STATUSES.has(String(record.status).trim().toLowerCase())) return true;
  return false;
}

function hasSymlinkSegment(dir, relPath) {
  const parts = String(relPath ?? '').split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..')) return true;
  let cur = resolve(dir);
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur, { throwIfNoEntry: false });
    } catch {
      return true;
    }
    if (!st || st.isSymbolicLink()) return true;
  }
  return false;
}

function hasCharacterRef(characters, path, sha) {
  if (!Array.isArray(characters)) return false;
  const expected = String(sha ?? '').toLowerCase();
  if (!SHA256_RE.test(expected)) return false;
  return characters.some(character =>
    Array.isArray(character?.refs) && character.refs.some(ref =>
      isPlainObject(ref) && ref.file === path &&
      typeof ref.sha256 === 'string' && ref.sha256.toLowerCase() === expected));
}

function isCastFinalManifest(dir, path, fileSha) {
  if (hasSymlinkSegment(dir, path)) return false;
  const abs = resolve(dir, path);
  let dirReal;
  let absReal;
  try {
    const absStat = lstatSync(abs, { throwIfNoEntry: false });
    if (!absStat || absStat.isSymbolicLink() || !absStat.isFile()) return false;
    dirReal = realpathSync(dir);
    absReal = realpathSync(abs);
  } catch {
    return false;
  }
  if (!isInsideDir(dirReal, absReal)) return false;
  const castDir = dirname(abs);
  const finalDirName = basename(castDir);
  const fileName = basename(abs);
  if (!FINAL_DIR_RE.test(finalDirName)) return false;
  const manifestPath = join(castDir, 'manifest.json');
  let manifestReal;
  let castDirReal;
  try {
    const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
    if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) return false;
    manifestReal = realpathSync(manifestPath);
    castDirReal = realpathSync(castDir);
  } catch {
    return false;
  }
  if (!isInsideDir(dirReal, manifestReal)) return false;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return false;
  }
  if (!isPlainObject(manifest) || isRejectedRecord(manifest)) return false;
  if (isRejectedRecord(manifest.confirmation) || isRejectedRecord(manifest.approval)) return false;
  if (manifest.kind !== '角色' || manifest.phase !== '已定稿' || manifest.final !== finalDirName) return false;
  if (!isPlainObject(manifest.acceptance) || isRejectedRecord(manifest.acceptance)) return false;
  const reply = manifest.acceptance.reply;
  if (typeof reply !== 'string' || !reply.trim()) return false;
  const acceptSha = manifest.acceptance.sha;
  if (typeof acceptSha !== 'string' || !SHA256_RE.test(acceptSha)) return false;
  if (manifest.preview !== undefined) {
    if (!isPlainObject(manifest.preview) || isRejectedRecord(manifest.preview)) return false;
    const previewFile = manifest.preview.file;
    const previewSha = manifest.preview.sha;
    if (
      typeof previewFile !== 'string' ||
      previewFile.trim() !== previewFile ||
      /[\x00-\x1f/\\]/.test(previewFile) ||
      basename(previewFile) !== previewFile ||
      previewFile === '.' ||
      previewFile === '..' ||
      typeof previewSha !== 'string' ||
      !SHA256_RE.test(previewSha) ||
      previewSha.toLowerCase() !== acceptSha.toLowerCase()
    ) return false;
    try {
      const previewPath = join(castDir, previewFile);
      const previewStat = lstatSync(previewPath, { throwIfNoEntry: false });
      if (!previewStat || previewStat.isSymbolicLink() || !previewStat.isFile()) return false;
      if (!isInsideDir(castDirReal, realpathSync(previewPath))) return false;
      if (sha256File(previewPath) !== previewSha.toLowerCase()) return false;
    } catch {
      return false;
    }
  } else if (acceptSha.toLowerCase() !== fileSha) {
    return false;
  }
  if (!Array.isArray(manifest.images)) return false;
  return manifest.images.some(img => {
    if (!isPlainObject(img) || isRejectedRecord(img) || img.file !== fileName) return false;
    if (img.sha !== undefined && img.sha256 !== undefined &&
        String(img.sha).toLowerCase() !== String(img.sha256).toLowerCase()) return false;
    const declared = typeof img.sha === 'string' ? img.sha : typeof img.sha256 === 'string' ? img.sha256 : null;
    return Boolean(declared && SHA256_RE.test(declared) && declared.toLowerCase() === fileSha);
  });
}

// 仅限 egress check：已登记为角色参考图的定角色 final 原件，须同时满足开拍覆盖、定稿 manifest 与逐字精确已签外传。
function isApprovedCastFinalRef(dir, path, sha, options) {
  if (options.exactEgressRule !== true) return false;
  const service = typeof options.service === 'string' ? options.service.trim().toLowerCase() : '';
  if (!service || /(^|\/)refs\/photos(\/|$)/i.test(path)) return false;
  const fileSha = String(sha ?? '').toLowerCase();
  if (!SHA256_RE.test(fileSha)) return false;
  let film;
  try {
    film = readFilm(dir);
  } catch (error) {
    if (!(error instanceof VsError)) throw error;
    return false;
  }
  if (!hasExactServiceRule(film, path, service)) return false;
  if (!hasCharacterRef(film.characters, path, fileSha)) return false;
  if (!isCastFinalManifest(dir, path, fileSha)) return false;
  try {
    const g0 = verifyGate(dir, 'g0', options);
    const g0CoversRef = g0.payload.production
      ? hasCharacterRef(g0.payload.production.characters, path, fileSha)
      : Boolean(g0.payload.files?.some(f => f?.path === 'film.json' && f.sha256 === sha256File(join(dir, 'film.json'))));
    if (!g0CoversRef) return false;
    const egress = verifyGate(dir, 'egress', options);
    const expectedEgress = sha256Json(egressRules(film));
    return egress.payload.egress_sha256 === expectedEgress ||
      (egress.payload.egress_sha256 === undefined && (
        Boolean(g0.payload.production && sha256Json(g0.payload.production.egress) === expectedEgress) ||
        Boolean(egress.payload.files?.some(f => f?.path === 'film.json' && f.sha256 === sha256File(join(dir, 'film.json'))))
      ));
  } catch (error) {
    if (!(error instanceof VsError)) throw error;
    return false;
  }
}

export function checkReviewCopy(dir, path, options = {}, sha) {
  const abs = resolve(dir, path);
  const stat = statSync(abs, { throwIfNoEntry: false });
  if (!stat?.isFile()) return;
  const rows = readOrders(dir);
  if (rows.some(row => row.quarantine || row.type === 'quarantine'))
    rejectQuarantined(rows, sha ??= sha256File(abs));
  const match = findReviewCopy(join(dir, 'review'), stat.size, () => sha ??= sha256File(abs));
  if (!match) return;
  const resolvedSha = sha ?? sha256File(abs);
  if (
    options.verifiedDerive &&
    isVerifiedDeriveProof(options.verifiedDerive, { dir, targetPath: path, targetSha: resolvedSha })
  ) {
    return;
  }
  const imageSteps = imageReceiptSteps(dir);
  const receipt = rows.some(row => {
    if (!row || row.source !== row.type || !Array.isArray(row.files)) return false;
    const image = row.type === 'collect' && row.order_id && imageSteps.has(row.step);
    return (image || row.type === 'render') && row.files.some(f => f?.sha256 === resolvedSha);
  });
  if (receipt) return;
  if (!/^review\//i.test(path)) {
    for (const gate of VALID_GATES) {
      try {
        const { payload } = verifyGate(dir, gate, options);
        if (payload.files?.some(f => f.path === path && f.sha256 === resolvedSha)) return;
        if (gate === 'g0' && options.exactMivoCharacter && openingCoversCharacter(payload, path)) return;
      } catch (error) {
        if (!(error instanceof VsError)) throw error;
        // 缺少批准或验签失败均不构成例外。
      }
    }
  }
  if (isApprovedCastFinalRef(dir, path, resolvedSha, options)) return;
  const matchRel = toPosixRel(dir, match);
  if (options.deriveFailure) {
    const err = options.deriveFailure;
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REVIEW_COPY_FORBIDDEN',
      `素材与审阅文件内容相同：${matchRel}；派生复现未通过：${err.message}`,
      {
        review_match: matchRel,
        derive_error_code: err instanceof VsError ? err.ruleCode : 'DERIVE_VERIFY_FAILED',
        derive_reason: err.message,
      },
    );
  }
  throw new VsError(EXIT_CODES.RULE_REJECTED, 'REVIEW_COPY_FORBIDDEN',
    '素材与审阅文件内容相同：' + matchRel);
}

export function readOrderHistory(filmDir, linesOut) {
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
      linesOut?.push(i + 1);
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
  if (record.type === 'preview' && record.images?.length) {
    const orders = readOrders(filmDir);
    for (const image of record.images) rejectVoidedImage(orders, image.sha256);
  }
  const filePath = ordersFilePath(filmDir);
  const separator = record.type === 'quarantine' && !readFileSync(filePath, 'utf8').endsWith('\n') ? '\n' : '';
  appendFileSync(filePath, `${separator}${JSON.stringify(record)}\n`, 'utf8');
}

function parseImportDeriveMeta(rec) {
  if (!rec || rec.source !== 'import' || !Object.hasOwn(rec, 'derive')) return null;
  const d = rec.derive;
  if (!isPlainObject(d)) return { valid: false, parentShas: [], derive: null };
  const reproOk = isPlainObject(d.reproduction) && d.reproduction.ok === true;
  const scriptOk =
    isPlainObject(d.script) &&
    typeof d.script.path === 'string' &&
    Boolean(d.script.path.trim()) &&
    typeof d.script.sha256 === 'string' &&
    SHA256_RE.test(d.script.sha256.trim());
  const rawParents = Array.isArray(d.parents) ? d.parents : [];
  const parentShas = [];
  let parentsOk = rawParents.length > 0;
  for (const p of rawParents) {
    if (
      !isPlainObject(p) ||
      typeof p.path !== 'string' ||
      !p.path.trim() ||
      typeof p.sha256 !== 'string' ||
      !SHA256_RE.test(p.sha256.trim())
    ) {
      parentsOk = false;
      break;
    }
    const sha = p.sha256.trim().toLowerCase();
    if (!parentShas.includes(sha)) parentShas.push(sha);
  }
  const declaredInputSha =
    typeof rec.input_sha === 'string' && SHA256_RE.test(rec.input_sha.trim())
      ? rec.input_sha.trim().toLowerCase()
      : null;
  const orderedShas =
    declaredInputSha && parentShas.includes(declaredInputSha)
      ? [declaredInputSha, ...parentShas.filter((s) => s !== declaredInputSha)]
      : parentShas;
  return {
    valid: reproOk && scriptOk && parentsOk && orderedShas.length > 0,
    parentShas: orderedShas,
    derive: d,
  };
}

export function buildLineageIndex(orders) {
  if (orders.some(r => r?.type === 'collect_correction' || r?.type === 'import_void')) {
    orders = effectiveOrders(orders);
  }
  const revoked = new Set(orders.flatMap(r => r?.voided_files ?? []).map(f => f.sha256));
  const orderById = new Map();
  for (const rec of orders) {
    if (rec && rec.type === 'order' && rec.order_id) {
      orderById.set(rec.order_id, rec);
    }
  }

  const bySha = new Map();
  const directReceipts = new Map();
  const priorNonDerive = new Map();
  const deriveCandidatesBySha = new Map();
  let hasAnyImportDerive = false;
  for (const rec of orders) {
    if (!rec || typeof rec !== 'object') continue;
    if (!VALID_LINEAGE_SOURCES.includes(rec.source)) continue;

    const orig = rec.order_id ? orderById.get(rec.order_id) : null;
    const step = rec.step || orig?.step || rec.source;
    const deriveMeta = parseImportDeriveMeta(rec);
    const inputSha =
      deriveMeta?.parentShas[0] ??
      rec.input_sha ??
      rec.parent_sha ??
      orig?.input_sha ??
      null;
    const files = Array.isArray(rec.files)
      ? rec.files
      : rec.sha256
        ? [{ path: rec.path || '', sha256: rec.sha256 }]
        : [];

    for (const f of files) {
      if (!f || typeof f.sha256 !== 'string' || !f.sha256.trim()) continue;
      const sha = f.sha256.trim().toLowerCase();
      if (revoked.has(sha)) continue;
      if (deriveMeta && !deriveMeta.valid && priorNonDerive.has(sha)) continue;
      const entry = {
        sha256: sha,
        source: rec.source,
        step,
        input_sha: typeof inputSha === 'string' && inputSha.trim() ? inputSha.trim().toLowerCase() : null,
        ...(deriveMeta
          ? {
              input_shas: deriveMeta.parentShas,
              derive: deriveMeta.derive,
              _hasImportDerive: true,
              _deriveValid: deriveMeta.valid,
            }
          : {}),
        order_id: rec.order_id || null,
        shot: rec.shot || orig?.shot || null,
        version: rec.version ?? orig?.version ?? null,
        path: f.path || '',
        credits: rec.credits ?? null,
        record: rec,
      };
      if (deriveMeta) {
        hasAnyImportDerive = true;
        if (!deriveCandidatesBySha.has(sha)) deriveCandidatesBySha.set(sha, []);
        deriveCandidatesBySha.get(sha).push(entry);
      } else {
        priorNonDerive.set(sha, entry);
      }
      bySha.set(sha, entry);
      if (rec.source !== 'import') {
        directReceipts.set(sha, entry);
      }
    }
  }
  if (hasAnyImportDerive) {
    const grounded = new Set();
    const groundedDeriveWinner = new Map();
    for (const [sha, entry] of bySha.entries()) {
      if (!entry._hasImportDerive) grounded.add(sha);
    }
    for (const sha of priorNonDerive.keys()) {
      grounded.add(sha);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const [sha, candidates] of deriveCandidatesBySha.entries()) {
        // 已有非派生来路或已定下派生来路的指纹不再改判。后来的派生只能依赖更早落地的父图，来路不会成环。
        if (priorNonDerive.has(sha) || groundedDeriveWinner.has(sha)) continue;
        let winner = null;
        for (const cand of candidates) {
          if (!cand._deriveValid) continue;
          const allParentsGrounded =
            Array.isArray(cand.input_shas) &&
            cand.input_shas.length > 0 &&
            cand.input_shas.every((pSha) => pSha !== sha && !revoked.has(pSha) && grounded.has(pSha));
          if (allParentsGrounded) winner = cand;
        }
        if (winner) {
          groundedDeriveWinner.set(sha, winner);
          grounded.add(sha);
          changed = true;
        }
      }
    }
    for (const [sha, entry] of [...bySha.entries()]) {
      if (!entry._hasImportDerive) continue;
      const winner = groundedDeriveWinner.get(sha);
      const prior = priorNonDerive.get(sha) || directReceipts.get(sha);
      if (prior) {
        bySha.set(sha, prior);
      } else if (winner) {
        bySha.set(sha, winner);
      } else {
        bySha.delete(sha);
      }
    }
  }
  bySha._directReceipts = directReceipts;
  bySha._orders = orders;
  return bySha;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function noteHasExactOrderToken(note, orderId) {
  if (typeof note !== 'string' || !orderId) return false;
  const re = new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(orderId)}(?![A-Za-z0-9_.-])`);
  return re.test(note);
}

// 统一单号产物归属判据（拼接流程、orders.mjs 与 audit.mjs 共用）：
// 包含直接收取/裁帧回执、edit/ 下旧式 source_video -> derived_video 派生记录、
// 以及同镜 import 记录（显式 order_id 或备注中完整无歧义的单号引用）。
export function collectOrderOwnedShas(filmDir, rows, orderId, shot) {
  const dir = resolve(filmDir);
  const owned = new Set();
  const otherOrderShas = new Set();
  const shotOrderIds = new Set();
  for (const r of rows || []) {
    if (!r || typeof r !== 'object') continue;
    if (r.type === 'order' && r.shot === shot && r.order_id) {
      shotOrderIds.add(r.order_id);
    }
    const isReceipt =
      r.type === 'collect' || r.type === 'trim' || r.source === 'collect' || r.source === 'trim';
    if (!isReceipt || !r.order_id) continue;
    const files = Array.isArray(r.files)
      ? r.files
      : typeof r.sha256 === 'string'
        ? [{ sha256: r.sha256 }]
        : [];
    for (const f of files) {
      const sha = typeof f?.sha256 === 'string' ? f.sha256.trim().toLowerCase() : '';
      if (!SHA256_RE.test(sha)) continue;
      if (r.order_id === orderId) owned.add(sha);
      else otherOrderShas.add(sha);
    }
  }

  // 检查 edit/ 下显式记录 source_video -> derived_video 的单镜派生文件（如裁切/衍生稿）
  const editDir = join(dir, 'edit');
  if (existsSync(editDir) && statSync(editDir).isDirectory()) {
    const realDir = realpathSync(dir);
    for (const entry of readdirSync(editDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      let doc;
      try {
        doc = JSON.parse(readFileSync(join(editDir, entry.name), 'utf8'));
      } catch {
        continue;
      }
      const sv = doc?.source_video;
      const dv = doc?.derived_video;
      if (!sv || typeof sv !== 'object' || !dv || typeof dv !== 'object') continue;
      if (sv.order_id && sv.order_id !== orderId) continue;
      const svSha = typeof sv.sha256 === 'string' ? sv.sha256.trim().toLowerCase() : '';
      const dvSha = typeof dv.sha256 === 'string' ? dv.sha256.trim().toLowerCase() : '';
      if (!owned.has(svSha) || !SHA256_RE.test(dvSha)) continue;
      try {
        const svAbs = resolve(dir, String(sv.path || ''));
        const dvAbs = resolve(dir, String(dv.path || ''));
        if (
          existsSync(svAbs) &&
          existsSync(dvAbs) &&
          isInsideDir(realDir, realpathSync(svAbs)) &&
          isInsideDir(realDir, realpathSync(dvAbs)) &&
          sha256File(svAbs) === svSha &&
          sha256File(dvAbs) === dvSha
        ) {
          owned.add(dvSha);
        }
      } catch {
        // ignore unverifiable derived record
      }
    }
  }

  // 检查同镜 import 记录：必须有完整无歧义的单号引用（完整 token 边界，且不得同时命中本镜其他单号）
  for (const r of rows || []) {
    if (!r || r.type !== 'import' || r.shot !== shot) continue;
    if (r.order_id) {
      if (r.order_id !== orderId) continue;
    } else {
      if (!noteHasExactOrderToken(r.note, orderId)) continue;
      let conflictsOtherOrder = false;
      for (const otherId of shotOrderIds) {
        if (otherId !== orderId && noteHasExactOrderToken(r.note, otherId)) {
          conflictsOtherOrder = true;
          break;
        }
      }
      if (conflictsOtherOrder) continue;
    }
    const files = Array.isArray(r.files) ? r.files : [];
    for (const f of files) {
      const sha = typeof f?.sha256 === 'string' ? f.sha256.trim().toLowerCase() : '';
      if (SHA256_RE.test(sha) && !otherOrderShas.has(sha)) owned.add(sha);
    }
  }

  return owned;
}

// 收集属于本镜任意单号的全部产物哈希（sha256 -> order_id），与拼接流程共用 collectOrderOwnedShas 判据，
// 并一并拦截备注引用了本镜多个单号或显式携带本镜 order_id 的导入稿。
export function collectShotOwnedOrderBySha(filmDir, rows, shot) {
  const ownedBySha = new Map();
  if (!shot || !Array.isArray(rows) || rows.length === 0) return ownedBySha;

  const shotOrderIds = new Set();
  const otherShotDirectShas = new Set();
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    if (r.type === 'order' && r.shot === shot && r.order_id) {
      shotOrderIds.add(r.order_id);
    }
    const isReceipt =
      r.type === 'collect' || r.type === 'trim' || r.source === 'collect' || r.source === 'trim';
    if (isReceipt && r.order_id && r.shot === shot) {
      shotOrderIds.add(r.order_id);
    }
  }
  if (shotOrderIds.size === 0) return ownedBySha;

  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const isReceipt =
      r.type === 'collect' || r.type === 'trim' || r.source === 'collect' || r.source === 'trim';
    if (!isReceipt || !r.order_id || shotOrderIds.has(r.order_id)) continue;
    const files = Array.isArray(r.files)
      ? r.files
      : typeof r.sha256 === 'string'
        ? [{ sha256: r.sha256 }]
        : [];
    for (const f of files) {
      const sha = typeof f?.sha256 === 'string' ? f.sha256.trim().toLowerCase() : '';
      if (SHA256_RE.test(sha)) otherShotDirectShas.add(sha);
    }
  }

  for (const orderId of shotOrderIds) {
    const owned = collectOrderOwnedShas(filmDir, rows, orderId, shot);
    for (const sha of owned) {
      if (!ownedBySha.has(sha)) ownedBySha.set(sha, orderId);
    }
  }

  // 补充：同镜 import 备注同时命中本镜多个单号，或 import 显式携带本镜 order_id 时同样计为本镜单号归属
  for (const r of rows) {
    if (!r || r.type !== 'import') continue;
    let matchedOrder = null;
    if (r.order_id && shotOrderIds.has(r.order_id)) {
      matchedOrder = r.order_id;
    } else if (r.shot === shot && !r.order_id) {
      const hits = [];
      for (const orderId of shotOrderIds) {
        if (noteHasExactOrderToken(r.note, orderId)) hits.push(orderId);
      }
      if (hits.length > 0) matchedOrder = hits.join('/');
    }
    if (!matchedOrder) continue;
    const files = Array.isArray(r.files) ? r.files : [];
    for (const f of files) {
      const sha = typeof f?.sha256 === 'string' ? f.sha256.trim().toLowerCase() : '';
      if (SHA256_RE.test(sha) && !otherShotDirectShas.has(sha) && !ownedBySha.has(sha)) {
        ownedBySha.set(sha, matchedOrder);
      }
    }
  }

  return ownedBySha;
}

export function traceLineage(orders, targetSha, { index: prebuiltIndex, ancestors, expanded = new Set(), shallow = false } = {}) {
  const sha = String(targetSha ?? '').trim().toLowerCase();
  const index = prebuiltIndex || buildLineageIndex(orders);
  // 多父图递归时带上当前路径，账本被手改出环也只会判成没有来路，不会无限递归。
  if (!index.has(sha) || ancestors?.has(sha)) {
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
    rejectQuarantined(orders, current.sha256);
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
  if (shallow) {
    // 重复引用只要这张图自己的链摘要，不展开任何多输入，也不拼完整结果。
    const manual = leaf?.source === 'derive' && Boolean(leaf.manual_no_script);
    return { found: true, sha256: sha, steps, chain_display: manual ? `${steps.join(' → ')}（手修、不可复现）` : steps.join(' → '), chain: [] };
  }
  const path = new Set([...(ancestors ?? []), sha]);
  const spliceInputs =
    leaf?.source === 'splice' && Array.isArray(leaf.input_shas)
      ? leaf.input_shas.map((inputSha) => traceLineage(orders, inputSha, { index, ancestors: path, expanded }))
      : undefined;
  const isMultiSourceDerive =
    leaf?.source === 'derive' &&
    Array.isArray(leaf.auxiliary_input_shas) &&
    leaf.auxiliary_input_shas.length > 0;
  const primaryInput = isMultiSourceDerive
    ? traceLineage(orders, leaf.input_sha, { index, ancestors: path, expanded })
    : undefined;
  const auxiliaryInputs = isMultiSourceDerive
    ? leaf.auxiliary_input_shas.map((inputSha) => traceLineage(orders, inputSha, { index, ancestors: path, expanded }))
    : undefined;
  const isManualDerive = leaf?.source === 'derive' && Boolean(leaf.manual_no_script);
  const isImportDerive =
    leaf?.source === 'import' &&
    Boolean(leaf.derive) &&
    Array.isArray(leaf.input_shas) &&
    leaf.input_shas.length > 0;
  // 多代派生反复引用同一组父图时，每个父图只完整展开一次；再次出现只给指纹、步骤和有无来路，标 repeated。
  const importDeriveInputs = isImportDerive
    ? leaf.input_shas.map((inputSha) => {
        if (index.has(inputSha) && !path.has(inputSha) && expanded.has(inputSha)) {
          const { found, steps: refSteps, chain_display } = traceLineage(orders, inputSha, { index, ancestors: path, shallow: true });
          return { found, sha256: inputSha, steps: refSteps, chain_display, chain: [], repeated: true };
        }
        if (index.has(inputSha) && !path.has(inputSha)) expanded.add(inputSha);
        return traceLineage(orders, inputSha, { index, ancestors: path, expanded });
      })
    : undefined;
  return {
    found: true,
    sha256: sha,
    steps,
    chain_display: isManualDerive ? `${steps.join(' → ')}（手修、不可复现）` : steps.join(' → '),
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
      ...(node.source === 'import' && node.derive
        ? {
            input_sha: node.input_sha,
            input_shas: node.input_shas,
            derive: node.derive,
          }
        : {}),
      ...(node.source === 'derive'
        ? {
            derive_record: node.derive_record,
            input_sha: node.input_sha,
            ...(Array.isArray(node.auxiliary_input_shas) && node.auxiliary_input_shas.length > 0
              ? {
                  multi_source: true,
                  auxiliary_input_shas: node.auxiliary_input_shas,
                  input_shas: node.input_shas,
                }
              : {}),
            ...(node.manual_no_script
              ? {
                  manual_no_script: true,
                  reproducible: false,
                  category: '手修、不可复现',
                }
              : {
                  manual_no_script: false,
                  reproducible: true,
                }),
            process: node.process,
          }
        : {}),
    })),
    ...(leaf?.source === 'splice'
      ? { splice_record: leaf.splice_record, splice_inputs: spliceInputs }
      : {}),
    ...(isImportDerive
      ? {
          derive: leaf.derive,
          input_shas: leaf.input_shas,
          derive_inputs: importDeriveInputs,
        }
      : {}),
    ...(leaf?.source === 'derive'
      ? {
          derive_record: leaf.derive_record,
          process: leaf.process,
          manual_no_script: isManualDerive,
          reproducible: !isManualDerive,
          ...(isManualDerive ? { category: '手修、不可复现' } : {}),
          ...(isMultiSourceDerive
            ? {
                multi_source: true,
                primary_input: primaryInput,
                auxiliary_inputs: auxiliaryInputs,
                derive_inputs: [primaryInput, ...auxiliaryInputs],
              }
            : {}),
        }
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
    rejectVoidedImage(orders, normalizedSha);
    const matchedError = splice.errors.find(
      (err) =>
        err.output_sha256 === normalizedSha ||
        err.actual_output_sha256 === normalizedSha ||
        (requestedRel && err.output_path === requestedRel),
    );
    if (matchedError) {
      rejectQuarantinedSource(matchedError);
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
    rejectQuarantinedSource(splice.errors.find(err => err.code === 'QUARANTINED_IMAGE'));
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

  const verifiedMaterialReals = new Set();
  for (const node of splice.nodes.values()) {
    if (node.manual_no_script && Array.isArray(node.material_reals)) {
      for (const realPath of node.material_reals) {
        verifiedMaterialReals.add(realPath);
      }
    }
  }

  const voided = orders.flatMap(r => (r.voided_files ?? []).map(f => ({ ...f, order_id:r.order_id })));
  const quarantined = quarantinedOrders(orders);
  const isolated = new Set(quarantined.flatMap(group => group.shas));
  const revoked = new Set(voided.map(f => f.sha256));
  const shotFiles = collectShotFiles(join(dir, 'shots'));
  const traced = [];
  const reproducibleDerives = [];
  const manualNonReproducible = [];
  const seenManualShas = new Set();
  const untraced = [];

  for (const absPath of shotFiles) {
    const fileSha = sha256File(absPath);
    const relPath = toPosixRel(dir, absPath);
    if (isolated.has(fileSha) || revoked.has(fileSha)) continue;
    if (index.has(fileSha)) {
      const node = index.get(fileSha);
      if (node.source === 'derive' && node.manual_no_script) {
        seenManualShas.add(fileSha);
        manualNonReproducible.push({
          shot: node.shot,
          path: relPath,
          sha256: fileSha,
          source: 'derive_manual',
          step: 'derive_manual',
          category: '手修、不可复现',
          reproducible: false,
          manual_no_script: true,
          derive_record: node.derive_record,
          input_sha: node.input_sha,
          ...(node.multi_source
            ? {
                multi_source: true,
                primary_input_sha: node.primary_input_sha,
                auxiliary_input_shas: node.auxiliary_input_shas,
                input_shas: node.input_shas,
              }
            : {}),
          process: node.process,
        });
      } else {
        const tracedEntry = {
          ...(node.order_id ? { order_id:node.order_id } : {}),
          path: relPath,
          sha256: fileSha,
          source: node.source,
          step: node.step,
          ...(node.splice_record ? { splice_record: node.splice_record } : {}),
          ...(node.derive_record ? { derive_record: node.derive_record } : {}),
          ...(node.source === 'import' && node.derive
            ? {
                input_sha: node.input_sha,
                input_shas: node.input_shas,
                derive: node.derive,
              }
            : {}),
          ...(node.multi_source
            ? {
                multi_source: true,
                primary_input_sha: node.primary_input_sha,
                auxiliary_input_shas: node.auxiliary_input_shas,
                input_shas: node.input_shas,
              }
            : {}),
        };
        traced.push(tracedEntry);
        if (node.source === 'derive') {
          reproducibleDerives.push({
            shot: node.shot,
            ...tracedEntry,
            reproducible: true,
            manual_no_script: false,
            process: node.process,
          });
        }
      }
    } else if (verifiedMaterialReals.has(realpathSync(absPath))) {
      continue;
    } else {
      untraced.push({ path: relPath, sha256: fileSha });
    }
  }

  for (const node of splice.nodes.values()) {
    if (node.source === 'derive' && node.manual_no_script && !seenManualShas.has(node.sha256)) {
      seenManualShas.add(node.sha256);
      manualNonReproducible.push({
        shot: node.shot,
        path: node.path,
        sha256: node.sha256,
        source: 'derive_manual',
        step: 'derive_manual',
        category: '手修、不可复现',
        reproducible: false,
        manual_no_script: true,
        derive_record: node.derive_record,
        input_sha: node.input_sha,
        ...(node.multi_source
          ? {
              multi_source: true,
              primary_input_sha: node.primary_input_sha,
              auxiliary_input_shas: node.auxiliary_input_shas,
              input_shas: node.input_shas,
            }
          : {}),
        process: node.process,
      });
    }
  }

  return {
    ok: untraced.length === 0,
    mode: 'scan',
    voided,
    quarantined,
    film_dir: dir,
    traced_count: traced.length,
    untraced_count: untraced.length,
    reproducible_derive_count: reproducibleDerives.length,
    manual_non_reproducible_count: manualNonReproducible.length,
    reproducible_derives: reproducibleDerives,
    manual_non_reproducible: manualNonReproducible,
    untraced,
    traced,
  };
}

export function importAsset(
  filmDir,
  { shot, file, source, note = '', step = 'import', version = 1, derive = undefined },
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
  const rawOrders = readOrderHistory(dir);
  const orders = effectiveOrders(rawOrders);
  rejectVoidedImage(orders, fileSha);

  let verifiedDerive = null;
  if (derive !== undefined && derive !== null) {
    if (typeof derive !== 'string' || !derive.trim()) {
      throw new VsError(EXIT_CODES.ERROR, 'BAD_DERIVE_SPEC', 'import 的 --derive 需要提供派生说明 JSON 文件路径');
    }
    try {
      const index = buildLineageIndex(orders);
      // 派生验证在复现脚本运行前查询父图及其祖先，隔离图不能参与复现。
      const checkedNode = sha => {
        rejectQuarantined(orders, sha);
        return index.get(sha);
      };
      verifiedDerive = verifyDerivedImport(dir, {
        deriveSpecPath: derive,
        targetPath: relPath,
        targetAbs: absFile,
        targetSha: fileSha,
        shot: String(shot).trim(),
        rawOrders,
        orders,
        baseIndex: { has: sha => Boolean(checkedNode(sha)), get: checkedNode },
        checkParentReviewCopy: (parentDir, parentRel, parentSha) =>
          checkReviewCopy(parentDir, parentRel, {}, parentSha),
      });
    } catch (deriveErr) {
      if (deriveErr instanceof VsError && ['VOIDED_IMAGE', 'QUARANTINED_IMAGE'].includes(deriveErr.ruleCode)) {
        throw deriveErr;
      }
      checkReviewCopy(dir, relPath, { deriveFailure: deriveErr }, fileSha);
      throw deriveErr;
    }
    checkReviewCopy(dir, relPath, { verifiedDerive }, fileSha);
  } else {
    checkReviewCopy(dir, relPath, {}, fileSha);
  }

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
    ...(verifiedDerive
      ? {
          input_sha: verifiedDerive.parents[0].sha256,
          input_shas: verifiedDerive.parents.map((p) => p.sha256),
          derive: {
            spec_path: verifiedDerive.spec_path,
            spec_sha256: verifiedDerive.spec_sha256,
            script: {
              path: verifiedDerive.script.path,
              sha256: verifiedDerive.script.sha256,
            },
            parents: verifiedDerive.parents.map((p) => ({
              path: p.path,
              sha256: p.sha256,
            })),
            target: verifiedDerive.target,
            output: verifiedDerive.output,
            reproduction: {
              ok: true,
              sandbox_isolated: true,
              byte_exact: true,
              output_sha256: verifiedDerive.output_sha256,
              verified_at: verifiedDerive.verified_at,
            },
          },
        }
      : {}),
  };
  appendOrderRecord(dir, record);
  return { ok: true, record };
}
