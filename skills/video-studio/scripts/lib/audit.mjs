import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { sha256File, toPosixRel } from './film.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';

// trim：视频单交回的片段按契约帧数裁出的派生片段（order trim），记在原视频单下，input_sha 指向原片段。
export const VALID_LINEAGE_SOURCES = Object.freeze(['collect', 'import', 'render', 'trim']);
export const VALID_IMPORT_SOURCES = Object.freeze(['flow', 'manual']);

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

export function traceLineage(orders, targetSha) {
  const sha = String(targetSha ?? '').trim().toLowerCase();
  const index = buildLineageIndex(orders);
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
    })),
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

  if (sha) {
    let resolvedSha = String(sha).trim();
    if (!/^[0-9a-f]{64}$/i.test(resolvedSha)) {
      const candidatePath = isAbsolute(resolvedSha) ? resolvedSha : resolve(dir, resolvedSha);
      const cwdPath = resolve(resolvedSha);
      if (existsSync(candidatePath)) {
        resolvedSha = sha256File(candidatePath);
      } else if (existsSync(cwdPath)) {
        resolvedSha = sha256File(cwdPath);
      }
    }
    const lineage = traceLineage(orders, resolvedSha);
    if (!lineage.found) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'NO_LINEAGE',
        `在 orders.jsonl 中查不到该文件的合法来路（仅认 collect/import/render/trim）：${resolvedSha}`,
        { sha256: resolvedSha },
      );
    }
    return {
      ok: true,
      mode: 'trace',
      ...lineage,
    };
  }

  const index = buildLineageIndex(orders);
  const shotFiles = collectShotFiles(join(dir, 'shots'));
  const traced = [];
  const untraced = [];

  for (const absPath of shotFiles) {
    const fileSha = sha256File(absPath);
    const relPath = toPosixRel(dir, absPath);
    if (index.has(fileSha)) {
      const node = index.get(fileSha);
      traced.push({ path: relPath, sha256: fileSha, source: node.source, step: node.step });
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
