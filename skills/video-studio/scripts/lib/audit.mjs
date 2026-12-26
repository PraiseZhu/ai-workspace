import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { sha256File, toPosixRel } from './film.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';

// trim：视频单交回的片段按契约帧数裁出的派生片段（order trim），记在原视频单下，input_sha 指向原片段。
export const VALID_LINEAGE_SOURCES = Object.freeze(['collect', 'import', 'render', 'trim']);
export const VALID_IMPORT_SOURCES = Object.freeze(['flow', 'manual']);

const SHA256_RE = /^[0-9a-f]{64}$/i;

function isInsideDir(parentReal, childReal) {
  const rel = relative(parentReal, childReal).replace(/\\/g, '/');
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
}

function isSpliceRecordCandidate(filename, doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  const lower = filename.toLowerCase();
  if (lower === 'edl.json') return false;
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

// 统一规范化拼接记录（audit.mjs 与 orders.mjs 共用）：
// 同时支持对象型 output: { path, sha256 } 与字符串型 output: "<path>" + output_sha256。
export function normalizeSpliceRecord(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const shot = typeof doc.shot === 'string' && doc.shot.trim() ? doc.shot.trim() : null;

  let output = null;
  if (typeof doc.output === 'string') {
    const outPath = doc.output.trim() || null;
    const outSha =
      typeof doc.output_sha256 === 'string' && doc.output_sha256.trim()
        ? doc.output_sha256.trim().toLowerCase()
        : null;
    output = { path: outPath, sha256: outSha };
  } else if (doc.output && typeof doc.output === 'object' && !Array.isArray(doc.output)) {
    const outPath = typeof doc.output.path === 'string' ? doc.output.path.trim() || null : null;
    const rawSha =
      typeof doc.output.sha256 === 'string'
        ? doc.output.sha256
        : typeof doc.output_sha256 === 'string'
          ? doc.output_sha256
          : '';
    output = { path: outPath, sha256: rawSha.trim().toLowerCase() || null };
  }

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

function resolveFilmFile(dir, realDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return { ok: false, reason: '缺少文件路径' };
  }
  const abs = resolve(dir, relPath.trim());
  if (!existsSync(abs)) {
    return { ok: false, reason: `文件不存在：${relPath}` };
  }
  const realFile = realpathSync(abs);
  if (!isInsideDir(realDir, realFile) || !statSync(realFile).isFile()) {
    return { ok: false, reason: `文件不在片子目录内或不是普通文件：${relPath}` };
  }
  return { ok: true, abs, sha256: sha256File(abs) };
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
  const entries = readdirSync(editDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const absRecord = join(editDir, entry.name);
    const relRecord = toPosixRel(dir, absRecord);
    let doc;
    try {
      doc = JSON.parse(readFileSync(absRecord, 'utf8'));
    } catch (error) {
      if (entry.name.toLowerCase().includes('splice')) {
        errors.push({
          record: relRecord,
          shot: null,
          output_path: null,
          output_sha256: null,
          actual_output_sha256: null,
          reason: `拼接记录不是合法 JSON：${error.message}`,
        });
      }
      continue;
    }

    if (!isSpliceRecordCandidate(entry.name, doc)) continue;

    const normalized = normalizeSpliceRecord(doc);
    const fail = (reason, extra = {}) => {
      errors.push({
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
      fail('拼接记录缺少合法的 output.sha256 / output_sha256', { actual_output_sha256: actualOutSha });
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
      fail(partErr, { actual_output_sha256: outFile.sha256 });
      continue;
    }

    nodes.set(outFile.sha256, {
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
      bySha.set(sha, {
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
      });
    }
  }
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
    })),
    ...(leaf?.source === 'splice'
      ? { splice_record: leaf.splice_record, splice_inputs: spliceInputs }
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
    if (!index.has(nodeSha)) index.set(nodeSha, node);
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
    const matchedSpliceError = splice.errors.find(
      (err) =>
        err.output_sha256 === normalizedSha ||
        err.actual_output_sha256 === normalizedSha ||
        (requestedRel && err.output_path === requestedRel),
    );
    if (matchedSpliceError) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'SPLICE_MISMATCH',
        `本机拼接稿校验失败（${matchedSpliceError.record}）：${matchedSpliceError.reason}`,
        { sha256: normalizedSha, splice_error: matchedSpliceError },
      );
    }
    const lineage = traceLineage(orders, normalizedSha, { index });
    if (!lineage.found) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_LINEAGE',
        `在 orders.jsonl 中查不到该文件的合法来路（仅认 collect/import/render/trim 及已校验拼接记录）：${resolvedSha}`,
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
