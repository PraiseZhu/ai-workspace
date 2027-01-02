import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { SHOT_INTENT_ITEM, loadBible, resolveFilmCharacter } from './contract.mjs';
import { readFilm, readJsonFile, readShots, sha256File } from './film.mjs';
import { EXIT_CODES, VsError, resolveVideoLibraryDir } from './paths.mjs';
import {
  buildQuestions,
  collectMakerModels,
  filmKey,
  isInsidePath,
  questionChoices,
  safeSegment,
  shotKeyDir,
  validateVisionReport,
} from './qc-vision.mjs';

export const QC_REJUDGE_SCHEMA = 1;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const QID_NUM_RE = /^Q(\d+)$/;

export const QC_REJUDGE_SUMMARY =
  '只读离线重判历史验片答卷：按原 pack_id 重建编号选项，逐份用正式校验判卷，不写任何记录';

export const QC_REJUDGE_HELP = [
  '用法：',
  '  vs.mjs qc-rejudge --film <片子目录> --input <清单.json> [--json]',
  '',
  '用途：',
  '  判卷规则改动后，离线只读重判历史验片答卷，评估新规则对历史卷的影响，并核验反例是否仍被拒收。',
  '',
  '清单格式（--input <清单.json>）：',
  '  顶层 JSON 对象：{ "schema": 1, "items": [...], "counterexamples": [...] }（counterexamples 可选）。',
  '  items / counterexamples 逐项必填：',
  '    - shot: 镜头号（如 S06）',
  '    - attempt: 尝试号（正整数，如 1）',
  '    - pack_id: 原验片包 pack_id（须与判卷清单库 key.json 一致）',
  '    - vision_file: 答卷文件路径（相对片子目录、相对清单目录或绝对路径）',
  '    - vision_sha256: 答卷文件 64 位小写 SHA-256 指纹',
  '    - report: 待重判答卷正文（JSON 对象或 JSON 文件路径；可选 report_sha256）',
  '  可选字段：id、verifier_model、maker_models；counterexamples 另可选 label、expected_reason、expected_reasons。',
  '',
  '只读保证：',
  '  本命令全程只读：绝不写入、创建或修改片子目录、验片包、判卷清单库、vision-records.jsonl、report.json 或答卷文件。',
  '  旧验片包缺少 intent_scope.choices 时，只在内存中按原 pack_id 与出包同一套生成规则（questionChoices）重建编号选项。',
  '',
  '和 qc record 的区别：',
  '  - qc record 面向线上收卷：校验验片席位与回执、把答卷复制到片子目录、追加 vision-records.jsonl 并重算 report.json。',
  '  - qc-rejudge 面向离线回放：不校验席位、不落盘、不改任何记录；缺失包/pack_id 不符/SHA-256 不符/缺 report 时退出非零并逐项列出，不输出部分汇总。',
  '  - 两边复用同一正式校验 validateVisionReport，对照题规则照旧，漏检卷与反例一律拒收。',
].join('\n');

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function resolveExistingFile(rawPath, { filmDir, manifestDir }) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    return { path: null, reason: '路径为空或包含非法字符' };
  }
  const trimmed = rawPath.trim();
  const candidates = isAbsolute(trimmed)
    ? [resolve(trimmed)]
    : [resolve(filmDir, trimmed), resolve(manifestDir, trimmed)];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    let st;
    try {
      st = statSync(candidate);
    } catch {
      continue;
    }
    if (!st.isFile()) {
      return { path: candidate, reason: `不是普通文件：${trimmed}` };
    }
    return { path: candidate, reason: null };
  }
  return { path: null, reason: `找不到文件：${trimmed}` };
}

function resolveTargetCharactersForPack({ key, shot, filmDir, film, bible, env, configPath }) {
  if (Array.isArray(key.target_characters)) {
    return key.target_characters;
  }
  if (key.pure_black_transition || key.kind === 'transition') {
    return [];
  }
  const rawChars = Array.isArray(shot?.characters) ? shot.characters : [];
  if (rawChars.length === 0) return [];
  const resolved = [];
  const seen = new Set();
  for (const rawChar of rawChars) {
    try {
      const ch = resolveFilmCharacter(filmDir, rawChar, { film, bible, env, configPath });
      if (ch && !seen.has(ch.id)) {
        seen.add(ch.id);
        resolved.push(ch);
      }
    } catch {
      if (typeof rawChar === 'string' && rawChar.trim()) {
        resolved.push({ id: rawChar.trim(), name: rawChar.trim() });
      } else if (rawChar && typeof rawChar === 'object' && nonEmptyString(rawChar.name || rawChar.id)) {
        resolved.push(rawChar);
      }
    }
  }
  return resolved;
}

function buildChoiceForSingleQuestion({
  packId,
  qid,
  source,
  original,
  kind,
  endpoint,
  nodes,
  current,
  momentRef,
  signed,
  shot,
  targetCharacters,
}) {
  const m = QID_NUM_RE.exec(qid);
  const idx = m ? Number(m[1]) : null;
  const effectiveShot = {
    id: shot?.id || 'SHOT',
    ...(Array.isArray(shot?.props) ? { props: shot.props } : {}),
    source_nodes: nodes,
    hands_visible: false,
  };
  if (idx && Number.isInteger(idx) && idx >= 1 && idx <= 500) {
    const items = [];
    for (let i = 1; i < idx; i += 1) {
      items.push({ id: `_rejudge_pad_${i}`, kind: 'must', detector: 'vision', text: '' });
    }
    const itemId = nonEmptyString(source) || `rejudge.${qid}`;
    items.push({
      id: itemId,
      kind: 'must',
      detector: 'vision',
      text: original,
      ...(signed ? {} : { [SHOT_INTENT_ITEM]: true }),
    });
    const doc = buildQuestions({
      packId,
      kind,
      endpoint,
      items: [],
      shot: effectiveShot,
      targetCharacters,
      momentReference: signed ? momentRef : null,
      contract: { items },
    });
    const matched = doc.questions.find((q) => q.id === qid);
    if (matched?.choices) return matched.choices;
  }

  // 非 Q<数字> 编号兜底：借 buildQuestions 沿用同一套对象词表提取候选，再直接调导出的 questionChoices。
  const probe = buildQuestions({
    packId: 'rejudge-probe',
    kind: 'video',
    endpoint: null,
    items: [],
    shot: effectiveShot,
    targetCharacters,
    contract: {
      items: [{ id: 'rejudge.probe', kind: 'must', detector: 'vision', text: original, [SHOT_INTENT_ITEM]: true }],
    },
  });
  const terms = [...new Set((probe.questions[0]?.choices?.objects || []).map((o) => o.text).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const vocabulary = terms.length > 0 ? new RegExp(terms.map(escapeRegExp).join('|'), 'gu') : /(?!)/gu;
  return questionChoices(
    `${packId}:${qid}:`,
    original,
    nodes,
    current,
    signed && momentRef ? [momentRef] : [],
    vocabulary,
    Boolean(signed && momentRef),
  );
}

/**
 * 在内存中为缺少 intent_scope.choices 的旧验片包重建编号选项。
 * 不修改传入的 key 对象，也不写任何磁盘文件。
 */
export function rebuildIntentScopeChoices(
  key,
  { shot = null, targetCharacters = [], questionsDoc = null } = {},
) {
  if (!isPlainObject(key)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_PACK_KEY', '验片包答案 key 必须是 JSON 对象');
  }
  const scope = key.intent_scope;
  if (!isPlainObject(scope) || !Array.isArray(scope.ids) || scope.ids.length === 0) {
    return { key, rebuilt: false, rebuilt_question_ids: [] };
  }
  const existingChoices = isPlainObject(scope.choices) ? scope.choices : {};
  const missingIds = scope.ids.filter(
    (qid) => typeof qid === 'string' && qid.trim() && !isPlainObject(existingChoices[qid]),
  );
  if (missingIds.length === 0) {
    return { key, rebuilt: false, rebuilt_question_ids: [] };
  }

  const packId = key.pack_id;
  const kind = key.kind;
  const endpoint = key.endpoint;
  const nodes = Array.isArray(scope.nodes)
    ? scope.nodes
    : Array.isArray(shot?.source_nodes)
      ? shot.source_nodes
      : [];
  const isScopedPack = kind === 'keyframe' && ['first', 'last'].includes(endpoint) && nodes.length >= 2;
  const current = isScopedPack ? nodes[endpoint === 'last' ? nodes.length - 1 : 0] : null;
  const contractIds = new Set(Array.isArray(scope.contract_ids) ? scope.contract_ids : []);
  const momentRef = nonEmptyString(key.reference?.pack_file);
  const questionsById = new Map(
    (Array.isArray(questionsDoc?.questions) ? questionsDoc.questions : [])
      .filter((q) => q && typeof q.id === 'string')
      .map((q) => [q.id, q]),
  );
  const effectiveTargetChars = Array.isArray(key.target_characters)
    ? key.target_characters
    : Array.isArray(targetCharacters)
      ? targetCharacters
      : [];

  const textFor = (qid) => {
    const t = scope.text?.[qid];
    if (typeof t === 'string' && t.trim()) return t;
    const fallback = questionsById.get(qid)?.question;
    return typeof fallback === 'string' ? fallback : '';
  };

  const rebuiltChoices = { ...existingChoices };

  // 快速路径：所有缺失题号均为 Q<数字> 且契约题序号全部小于意图题序号时，单次 buildQuestions 批量重建。
  let canBatch = true;
  const parsed = [];
  let maxContractIdx = 0;
  let minIntentIdx = Infinity;
  let maxIdx = 0;
  const seenIdx = new Set();
  for (const qid of missingIds) {
    const m = QID_NUM_RE.exec(qid);
    if (!m) {
      canBatch = false;
      break;
    }
    const idx = Number(m[1]);
    if (!Number.isInteger(idx) || idx < 1 || idx > 500 || seenIdx.has(idx)) {
      canBatch = false;
      break;
    }
    seenIdx.add(idx);
    const signed = Boolean(isScopedPack && contractIds.has(qid) && momentRef);
    if (signed) maxContractIdx = Math.max(maxContractIdx, idx);
    else minIntentIdx = Math.min(minIntentIdx, idx);
    maxIdx = Math.max(maxIdx, idx);
    parsed.push({ qid, idx, signed });
  }
  if (canBatch && maxContractIdx >= minIntentIdx) {
    canBatch = false;
  }

  if (canBatch && parsed.length > 0) {
    const byIdx = new Map(parsed.map((p) => [p.idx, p]));
    const items = [];
    const seenSources = new Set();
    const baseEnd = minIntentIdx === Infinity ? maxIdx : minIntentIdx - 1;
    for (let i = 1; i <= baseEnd; i += 1) {
      const entry = byIdx.get(i);
      if (entry && entry.signed) {
        let src = nonEmptyString(key.question_sources?.[entry.qid]) || `rejudge.${entry.qid}`;
        if (seenSources.has(src)) src = `${src}#${entry.qid}`;
        seenSources.add(src);
        items.push({ id: src, kind: 'must', detector: 'vision', text: textFor(entry.qid) });
      } else {
        items.push({ id: `_rejudge_pad_${i}`, kind: 'must', detector: 'vision', text: '' });
      }
    }
    for (let i = baseEnd + 1; i <= maxIdx; i += 1) {
      const entry = byIdx.get(i);
      if (entry) {
        let src = nonEmptyString(key.question_sources?.[entry.qid]) || `rejudge.${entry.qid}`;
        if (seenSources.has(src)) src = `${src}#${entry.qid}`;
        seenSources.add(src);
        items.push({
          id: src,
          kind: 'must',
          detector: 'vision',
          text: textFor(entry.qid),
          [SHOT_INTENT_ITEM]: true,
        });
      } else {
        items.push({
          id: `_rejudge_pad_${i}`,
          kind: 'must',
          detector: 'vision',
          text: '',
          [SHOT_INTENT_ITEM]: true,
        });
      }
    }
    const doc = buildQuestions({
      packId,
      kind,
      endpoint,
      items: [],
      shot: {
        id: shot?.id || key.shot || 'SHOT',
        ...(Array.isArray(shot?.props) ? { props: shot.props } : {}),
        source_nodes: nodes,
        hands_visible: false,
      },
      targetCharacters: effectiveTargetChars,
      momentReference: momentRef,
      contract: { items },
    });
    const generatedById = new Map(doc.questions.map((q) => [q.id, q.choices]));
    for (const entry of parsed) {
      const c = generatedById.get(entry.qid);
      if (c) {
        rebuiltChoices[entry.qid] = c;
      } else {
        rebuiltChoices[entry.qid] = buildChoiceForSingleQuestion({
          packId,
          qid: entry.qid,
          source: key.question_sources?.[entry.qid],
          original: textFor(entry.qid),
          kind,
          endpoint,
          nodes,
          current,
          momentRef,
          signed: entry.signed,
          shot: shot || { id: key.shot },
          targetCharacters: effectiveTargetChars,
        });
      }
    }
  } else {
    for (const qid of missingIds) {
      const signed = Boolean(isScopedPack && contractIds.has(qid) && momentRef);
      rebuiltChoices[qid] = buildChoiceForSingleQuestion({
        packId,
        qid,
        source: key.question_sources?.[qid],
        original: textFor(qid),
        kind,
        endpoint,
        nodes,
        current,
        momentRef,
        signed,
        shot: shot || { id: key.shot },
        targetCharacters: effectiveTargetChars,
      });
    }
  }

  const nextKey = {
    ...key,
    intent_scope: {
      ...scope,
      choices: rebuiltChoices,
    },
  };
  return { key: nextKey, rebuilt: true, rebuilt_question_ids: missingIds };
}

function hasMatchingCanary(key) {
  const canary = key.canary;
  if (!nonEmptyString(canary?.item_id) || !nonEmptyString(canary.defect) || !Array.isArray(key.items)) return false;
  const controls = key.items.filter(item => item?.source === 'canary');
  return controls.length === 1 && controls[0].id === canary.item_id &&
    controls[0].canary?.defect === canary.defect;
}

function validateManifestEntry(
  raw,
  { section, index, filmDir, manifestDir, libDir, packCache },
) {
  const errors = [];
  const label = `${section}[${index}]`;
  const entryId = isPlainObject(raw) && nonEmptyString(raw.id) ? raw.id.trim() : `${section}-${index + 1}`;

  const pushErr = (code, message, extra = {}) => {
    errors.push({
      section,
      index,
      id: entryId,
      shot: isPlainObject(raw) ? raw.shot ?? null : null,
      attempt: isPlainObject(raw) ? raw.attempt ?? null : null,
      pack_id: isPlainObject(raw) ? raw.pack_id ?? null : null,
      code,
      message,
      ...extra,
    });
  };

  if (!isPlainObject(raw)) {
    pushErr('INVALID_MANIFEST_ITEM', `${label} 必须是 JSON 对象`);
    return { ok: false, errors };
  }

  const shotId = nonEmptyString(raw.shot);
  let safeShotOk = false;
  if (!shotId) {
    pushErr('MISSING_SHOT', `${label} 缺少 shot`);
  } else {
    try {
      safeSegment(shotId, '镜头号');
      safeShotOk = true;
    } catch (error) {
      pushErr('INVALID_SHOT', `${label} 的 shot 无效：${error.message}`);
    }
  }

  const attempt = Number(raw.attempt);
  const attemptOk = Number.isInteger(attempt) && attempt >= 1;
  if (!attemptOk) {
    pushErr('INVALID_ATTEMPT', `${label} 的 attempt 必须是正整数（收到：${raw.attempt}）`);
  }

  const packId = nonEmptyString(raw.pack_id);
  if (!packId) {
    pushErr('MISSING_PACK_ID', `${label} 缺少 pack_id`);
  }

  // 1. 核对验片包与判卷清单库 key.json
  let packRecord = null;
  if (safeShotOk && attemptOk) {
    const cacheKey = `${shotId}::${attempt}`;
    if (!packCache.has(cacheKey)) {
      const keyFile = join(shotKeyDir(libDir, filmDir, shotId, attempt), 'key.json');
      let key = null;
      let keyError = null;
      if (!existsSync(keyFile)) {
        keyError = { code: 'PACK_KEY_NOT_FOUND', message: `判卷清单库缺少 ${shotId} v${attempt} 的 key.json` };
      } else {
        try {
          const parsedKey = readJsonFile(keyFile, '验片包答案 key.json');
          if (!isPlainObject(parsedKey)) {
            keyError = { code: 'INVALID_PACK_KEY', message: `${shotId} v${attempt} 的 key.json 不是对象` };
          } else {
            key = parsedKey;
            if (!hasMatchingCanary(key)) {
              keyError = { code: 'INVALID_PACK_KEY', message: `${shotId} v${attempt} 的对照题信息缺失或与条目不符` };
            }
          }
        } catch (error) {
          keyError = { code: 'INVALID_PACK_KEY', message: `读取 ${shotId} v${attempt} 的 key.json 失败：${error.message}` };
        }
      }

      let packDir = join(filmDir, 'qc', shotId, `v${attempt}`, 'pack');
      if (key && nonEmptyString(key.pack_dir)) {
        const candidatePackDir = resolve(filmDir, key.pack_dir.trim());
        if (isInsidePath(candidatePackDir, filmDir)) {
          packDir = candidatePackDir;
        } else {
          packDir = null;
        }
      }

      let questionsDoc = null;
      let packError = null;
      if (!packDir) {
        packError = { code: 'PACK_NOT_FOUND', message: `${shotId} v${attempt} 的 pack_dir 越出片子目录` };
      } else {
        const questionsPath = join(packDir, 'questions.json');
        if (!existsSync(packDir) || !existsSync(questionsPath)) {
          packError = { code: 'PACK_NOT_FOUND', message: `片子目录缺少 ${shotId} v${attempt} 的验片包或 questions.json` };
        } else {
          try {
            const parsedQuestions = readJsonFile(questionsPath, '验片包 questions.json');
            if (!isPlainObject(parsedQuestions)) {
              packError = { code: 'INVALID_PACK', message: `${shotId} v${attempt} 的 questions.json 不是对象` };
            } else {
              questionsDoc = parsedQuestions;
            }
          } catch (error) {
            packError = { code: 'INVALID_PACK', message: `读取 ${shotId} v${attempt} 的 questions.json 失败：${error.message}` };
          }
        }
      }

      packCache.set(cacheKey, { key, keyFile, keyError, packDir, questionsDoc, packError });
    }

    packRecord = packCache.get(cacheKey);
    if (packRecord.keyError) {
      pushErr(packRecord.keyError.code, `${label}：${packRecord.keyError.message}`);
    }
    if (packRecord.packError) {
      pushErr(packRecord.packError.code, `${label}：${packRecord.packError.message}`);
    }
    if (packRecord.key) {
      if (packRecord.key.shot !== shotId || Number(packRecord.key.attempt) !== attempt) {
        pushErr(
          'PACK_MISMATCH',
          `${label}：key.json 记录的是 ${packRecord.key.shot} v${packRecord.key.attempt}，与清单 ${shotId} v${attempt} 不符`,
        );
      }
      if (packId && packRecord.key.pack_id !== packId) {
        pushErr(
          'PACK_ID_MISMATCH',
          `${label}：pack_id 不符（清单为 ${packId}，key.json 为 ${packRecord.key.pack_id}）`,
          { expected_pack_id: packId, actual_pack_id: packRecord.key.pack_id },
        );
      }
    }
    if (packRecord.questionsDoc && packId && packRecord.questionsDoc.pack_id !== packId) {
      pushErr(
        'PACK_ID_MISMATCH',
        `${label}：questions.json 的 pack_id 不符（清单为 ${packId}，questions.json 为 ${packRecord.questionsDoc.pack_id}）`,
        { expected_pack_id: packId, actual_pack_id: packRecord.questionsDoc.pack_id },
      );
    }
  }

  // 2. 核对答卷文件与 SHA-256
  const visionFileRaw = nonEmptyString(raw.vision_file);
  const visionShaRaw = nonEmptyString(raw.vision_sha256);
  let resolvedVisionFile = null;
  let actualVisionSha = null;
  if (!visionFileRaw) {
    pushErr('MISSING_VISION_FILE', `${label} 缺少答卷文件 vision_file`);
  } else {
    const resolved = resolveExistingFile(visionFileRaw, { filmDir, manifestDir });
    if (!resolved.path) {
      pushErr('VISION_FILE_NOT_FOUND', `${label}：答卷文件不存在（${resolved.reason}）`, { vision_file: visionFileRaw });
    } else if (resolved.reason) {
      pushErr('INVALID_VISION_FILE', `${label}：答卷文件无效（${resolved.reason}）`, { vision_file: visionFileRaw });
    } else {
      resolvedVisionFile = resolved.path;
      try {
        const bytes = readFileSync(resolvedVisionFile);
        actualVisionSha = createHash('sha256').update(bytes).digest('hex');
        const original = JSON.parse(bytes.toString('utf8'));
        if (packId && original?.pack_id !== packId) {
          pushErr('PACK_ID_MISMATCH', `${label}：原答卷的 pack_id 与清单不符`);
        }
      } catch {
        pushErr('INVALID_VISION_FILE', `${label}：无法读取原答卷或解析其 JSON`);
      }
    }
  }

  if (!visionShaRaw || !SHA256_RE.test(visionShaRaw)) {
    pushErr('INVALID_VISION_SHA256', `${label} 缺少合法的 64 位 vision_sha256`);
  } else if (actualVisionSha && actualVisionSha !== visionShaRaw.toLowerCase()) {
    pushErr(
      'VISION_SHA256_MISMATCH',
      `${label}：答卷文件 SHA-256 对不上（预期 ${visionShaRaw.toLowerCase()}，实际 ${actualVisionSha}）`,
      {
        vision_file: visionFileRaw,
        expected_sha256: visionShaRaw.toLowerCase(),
        actual_sha256: actualVisionSha,
      },
    );
  }

  // 3. 核对 report（文件路径或内联 JSON 对象）
  let reportObj = null;
  let reportSource = null;
  if (raw.report === undefined || raw.report === null || (typeof raw.report === 'string' && !raw.report.trim())) {
    pushErr('REPORT_NOT_FOUND', `${label} 缺少 report`);
  } else if (typeof raw.report === 'string') {
    const reportRaw = raw.report.trim();
    const resolved = resolveExistingFile(reportRaw, { filmDir, manifestDir });
    if (!resolved.path) {
      pushErr('REPORT_NOT_FOUND', `${label}：report 不存在（${resolved.reason}）`, { report: reportRaw });
    } else if (resolved.reason) {
      pushErr('INVALID_REPORT', `${label}：report 文件无效（${resolved.reason}）`, { report: reportRaw });
    } else {
      reportSource = reportRaw;
      const reportShaRaw = nonEmptyString(raw.report_sha256);
      if (raw.report_sha256 !== undefined && (!reportShaRaw || !SHA256_RE.test(reportShaRaw))) {
        pushErr('INVALID_REPORT_SHA256', `${label} 的 report_sha256 格式无效`);
      } else if (reportShaRaw) {
        const actualReportSha = sha256File(resolved.path);
        if (actualReportSha !== reportShaRaw.toLowerCase()) {
          pushErr(
            'REPORT_SHA256_MISMATCH',
            `${label}：report 文件 SHA-256 对不上（预期 ${reportShaRaw.toLowerCase()}，实际 ${actualReportSha}）`,
            { expected_sha256: reportShaRaw.toLowerCase(), actual_sha256: actualReportSha },
          );
        }
      }
      try {
        const parsed = JSON.parse(readFileSync(resolved.path, 'utf8'));
        if (!isPlainObject(parsed)) {
          pushErr('INVALID_REPORT', `${label}：report 文件顶层必须是 JSON 对象`, { report: reportRaw });
        } else {
          reportObj = parsed;
        }
      } catch (error) {
        pushErr('REPORT_PARSE_ERROR', `${label}：report 文件不是合法 JSON：${error.message}`, { report: reportRaw });
      }
    }
  } else if (isPlainObject(raw.report)) {
    reportObj = raw.report;
    reportSource = 'inline';
  } else {
    pushErr('INVALID_REPORT', `${label} 的 report 必须是文件路径或 JSON 对象`);
  }

  if (reportObj && packId && reportObj.pack_id !== packId) {
    pushErr('PACK_ID_MISMATCH', `${label}：report 的 pack_id 与清单不符`);
  }

  let expectedReasons = [];
  if (section === 'counterexamples') {
    if (Array.isArray(raw.expected_reasons)) {
      expectedReasons = raw.expected_reasons.map((r) => String(r || '').trim()).filter(Boolean);
    } else if (nonEmptyString(raw.expected_reason)) {
      expectedReasons = [raw.expected_reason.trim()];
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    entry: {
      section,
      index,
      id: entryId,
      label: nonEmptyString(raw.label),
      shot: shotId,
      attempt,
      pack_id: packId,
      vision_file: visionFileRaw,
      vision_sha256: actualVisionSha,
      report_source: reportSource,
      report: reportObj,
      verifier_model: nonEmptyString(raw.verifier_model),
      maker_models: Array.isArray(raw.maker_models) ? raw.maker_models.map(String) : null,
      expected_reasons: expectedReasons,
      packRecord,
    },
  };
}

/**
 * 离线只读重判历史验片答卷清单。
 * 不写入片子目录、验片包、判卷清单库、vision-records.jsonl、report.json 或答卷文件。
 */
export function rejudgeVisionManifest({
  filmDir,
  inputPath,
  env = process.env,
  configPath,
} = {}) {
  if (!nonEmptyString(filmDir)) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'qc-rejudge 需要 --film <片子目录>');
  }
  if (!nonEmptyString(inputPath)) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_INPUT', 'qc-rejudge 需要 --input <清单.json>');
  }

  const dir = resolve(filmDir);
  const inputAbs = resolve(inputPath);
  if (!existsSync(inputAbs)) {
    throw new VsError(EXIT_CODES.ERROR, 'INPUT_NOT_FOUND', `找不到重判清单：${inputAbs}`);
  }
  if (!statSync(inputAbs).isFile()) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_INPUT', `重判清单必须是普通文件：${inputAbs}`);
  }

  const film = readFilm(dir);
  const fKey = filmKey(dir);
  const libDir = resolveVideoLibraryDir({ env, configPath });
  const shots = readShots(dir);
  const shotById = new Map(shots.map((s) => [s.id, s]));
  const bible = loadBible(dir, film, { env, configPath })?.data || null;

  const manifest = readJsonFile(inputAbs, '重判清单');
  if (!isPlainObject(manifest)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_MANIFEST', '重判清单顶层必须是 JSON 对象');
  }
  if (manifest.schema !== undefined && manifest.schema !== QC_REJUDGE_SCHEMA) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'UNSUPPORTED_MANIFEST_SCHEMA',
      `不支持的重判清单 schema：${manifest.schema}（仅支持 ${QC_REJUDGE_SCHEMA}）`,
    );
  }
  if (!Array.isArray(manifest.items) || manifest.items.length === 0) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_MANIFEST', '重判清单必须包含非空 items 数组');
  }
  if (manifest.counterexamples !== undefined && !Array.isArray(manifest.counterexamples)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_MANIFEST', '重判清单的 counterexamples 必须是数组');
  }

  const inputSha = sha256File(inputAbs);
  const manifestDir = dirname(inputAbs);
  const packCache = new Map();
  const preflightErrors = [];
  const validItems = [];
  const validCounterexamples = [];

  for (let i = 0; i < manifest.items.length; i += 1) {
    const res = validateManifestEntry(manifest.items[i], {
      section: 'items',
      index: i,
      filmDir: dir,
      manifestDir,
      libDir,
      packCache,
    });
    if (!res.ok) preflightErrors.push(...res.errors);
    else validItems.push(res.entry);
  }

  const rawCounterexamples = manifest.counterexamples || [];
  for (let i = 0; i < rawCounterexamples.length; i += 1) {
    const res = validateManifestEntry(rawCounterexamples[i], {
      section: 'counterexamples',
      index: i,
      filmDir: dir,
      manifestDir,
      libDir,
      packCache,
    });
    if (!res.ok) preflightErrors.push(...res.errors);
    else validCounterexamples.push(res.entry);
  }

  if (preflightErrors.length > 0) {
    return {
      ok: false,
      exitCode: EXIT_CODES.CHECK_FAILED,
      code: 'REJUDGE_INPUT_INVALID',
      mode: 'readonly',
      schema: QC_REJUDGE_SCHEMA,
      film: dir,
      film_key: fKey,
      input: inputAbs,
      input_sha256: inputSha,
      message: `重判清单校验未通过，共 ${preflightErrors.length} 项错误，未输出汇总`,
      error_count: preflightErrors.length,
      errors: preflightErrors,
    };
  }

  // 按唯一 (shot, attempt) 缓存内存中重建好的 key（含 intent_scope.choices）
  const rebuiltKeyCache = new Map();
  const getRebuiltPack = (entry) => {
    const cacheKey = `${entry.shot}::${entry.attempt}::${entry.pack_id}`;
    if (!rebuiltKeyCache.has(cacheKey)) {
      const shot = shotById.get(entry.shot) || { id: entry.shot };
      const targetCharacters = resolveTargetCharactersForPack({
        key: entry.packRecord.key,
        shot,
        filmDir: dir,
        film,
        bible,
        env,
        configPath,
      });
      const rebuilt = rebuildIntentScopeChoices(entry.packRecord.key, {
        shot,
        targetCharacters,
        questionsDoc: entry.packRecord.questionsDoc,
      });
      rebuiltKeyCache.set(cacheKey, rebuilt);
    }
    return rebuiltKeyCache.get(cacheKey);
  };

  const judgeEntry = (entry) => {
    const rebuilt = getRebuiltPack(entry);
    const key = rebuilt.key;
    const opts = { requireCanary: true };
    if (entry.verifier_model) {
      opts.verifierModel = entry.verifier_model;
      opts.makerModels = entry.maker_models
        ?? collectMakerModels(dir, entry.shot, (key.inputs || []).map((i) => i.sha256));
    }
    const verdict = validateVisionReport(entry.report, key, opts);
    return { rebuilt, verdict };
  };

  const results = [];
  const reasonCounts = {};
  const reasonComboCounts = {};
  let validCount = 0;
  let invalidCount = 0;
  let rebuiltChoicesCount = 0;
  let canaryCaught = 0;
  let canaryMissed = 0;
  let canaryNotChecked = 0;

  for (const entry of validItems) {
    const { rebuilt, verdict } = judgeEntry(entry);
    if (rebuilt.rebuilt) rebuiltChoicesCount += 1;
    if (verdict.valid) {
      validCount += 1;
    } else {
      invalidCount += 1;
      for (const r of verdict.reasons) {
        reasonCounts[r] = (reasonCounts[r] || 0) + 1;
      }
      const combo = verdict.reasons.join('+') || 'UNKNOWN';
      reasonComboCounts[combo] = (reasonComboCounts[combo] || 0) + 1;
    }
    if (verdict.canary === 'caught') canaryCaught += 1;
    else if (verdict.canary === 'missed') canaryMissed += 1;
    else canaryNotChecked += 1;

    results.push({
      index: entry.index,
      id: entry.id,
      shot: entry.shot,
      attempt: entry.attempt,
      pack_id: entry.pack_id,
      vision_file: entry.vision_file,
      vision_sha256: entry.vision_sha256,
      report_source: entry.report_source,
      choices_rebuilt: rebuilt.rebuilt,
      rebuilt_question_ids: rebuilt.rebuilt_question_ids,
      valid: verdict.valid,
      reason: verdict.reason,
      reasons: verdict.reasons,
      details: verdict.details,
      codes_ok: verdict.codes_ok,
      canary: verdict.canary,
      independence: verdict.independence,
    });
  }

  const counterexampleResults = [];
  let ceRejected = 0;
  let ceAccepted = 0;
  let ceReasonMismatched = 0;

  for (const entry of validCounterexamples) {
    const { rebuilt, verdict } = judgeEntry(entry);
    const rejected = !verdict.valid;
    const matchedExpected =
      rejected &&
      entry.expected_reasons.every((expectedReason) => verdict.reasons.includes(expectedReason));
    if (rejected) ceRejected += 1;
    else ceAccepted += 1;
    if (rejected && !matchedExpected) ceReasonMismatched += 1;

    counterexampleResults.push({
      index: entry.index,
      id: entry.id,
      ...(entry.label ? { label: entry.label } : {}),
      shot: entry.shot,
      attempt: entry.attempt,
      pack_id: entry.pack_id,
      vision_file: entry.vision_file,
      vision_sha256: entry.vision_sha256,
      report_source: entry.report_source,
      choices_rebuilt: rebuilt.rebuilt,
      expected_reasons: entry.expected_reasons,
      rejected,
      matched_expected: matchedExpected,
      valid: verdict.valid,
      reason: verdict.reason,
      reasons: verdict.reasons,
      details: verdict.details,
      codes_ok: verdict.codes_ok,
      canary: verdict.canary,
      independence: verdict.independence,
    });
  }

  const allCounterexamplesPassed = ceAccepted === 0 && ceReasonMismatched === 0;
  const summary = {
    total: results.length,
    valid: validCount,
    invalid: invalidCount,
    rebuilt_choices_count: rebuiltChoicesCount,
    canary_caught: canaryCaught,
    canary_missed: canaryMissed,
    ...(canaryNotChecked > 0 ? { canary_not_checked: canaryNotChecked } : {}),
    reasons: reasonCounts,
    reason_combinations: reasonComboCounts,
  };
  const counterexampleSummary = {
    total: counterexampleResults.length,
    rejected: ceRejected,
    accepted: ceAccepted,
    reason_mismatched: ceReasonMismatched,
    all_rejected: ceAccepted === 0 && ceReasonMismatched === 0,
  };

  const ceSummaryText =
    counterexampleResults.length > 0
      ? ` counterexamples=${ceRejected}/${counterexampleResults.length}_rejected`
      : '';
  const message = allCounterexamplesPassed
    ? `total=${summary.total} valid=${summary.valid} invalid=${summary.invalid}${ceSummaryText}`
    : `反例校验未通过：accepted=${ceAccepted} reason_mismatched=${ceReasonMismatched}（total=${summary.total} valid=${summary.valid} invalid=${summary.invalid}）`;

  return {
    ok: allCounterexamplesPassed,
    exitCode: allCounterexamplesPassed ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED,
    ...(allCounterexamplesPassed ? {} : { code: 'COUNTEREXAMPLE_NOT_REJECTED' }),
    mode: 'readonly',
    schema: QC_REJUDGE_SCHEMA,
    film: dir,
    film_key: fKey,
    input: inputAbs,
    input_sha256: inputSha,
    message,
    summary,
    results,
    counterexample_summary: counterexampleSummary,
    counterexamples: counterexampleResults,
  };
}
