// 只由宿主绑定发布清单、经核验的查询副本和收件人。独立进程没有绑定时保持关闭。
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as knowledgeCoreModule from '../skills/approve-exec/scripts/lib/knowledge-core.mjs';
import { engineering } from './lib/visual-context/brief.mjs';
import { expand as coreExpand, queryCopy, resolve as coreResolve } from './lib/visual-context/resolve.mjs';
import { routeFor, strings } from './lib/visual-context/routes.mjs';

export const DEFAULT_RELEASE_PATH = fileURLToPath(new URL('./lib/visual-context/release.json', import.meta.url));
const KNOWLEDGE_CORE_SCHEMA = 1;
const REQUIRED_CORE_EXPORTS = ['mergeEvidence', 'checkView', 'fitKnowledge'];
const VALID_PUBLIC_MODES = ['off', 'shadow', 'pilot', 'suggest'];
const VALID_PRIVATE_MODES = ['off', 'project'];
const VALID_ADOPTION = ['merged', 'assembled', 'invoked', 'pending'];
const MODE_RANK = { off: 0, shadow: 1, active: 2 };
const RANK_MODE = ['off', 'shadow', 'active'];

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = v => typeof v === 'string' && v.trim() !== '';
const isPositiveIntList = v => Array.isArray(v) && v.length > 0 && v.every(n => Number.isSafeInteger(n) && n > 0);
const isNonEmptyStrings = v => Array.isArray(v) && v.length > 0 && strings(v);

function empty(status, route = null, brief = '') {
  return {
    schema: 1, route, status, generation: null, brief,
    refs: [], checks: [], missing: [], next_allowed: [], trace: [], view: null,
  };
}

function validateReleaseObject(raw) {
  if (!isPlainObject(raw)) return { ok: false, reason: 'invalid_release' };
  if (raw.schema !== 1) return { ok: false, reason: 'unsupported_release_schema' };
  if (!isNonEmptyString(raw.release_version)) return { ok: false, reason: 'invalid_release_version' };
  if (!isPositiveIntList(raw.supported_schemas)) return { ok: false, reason: 'invalid_supported_schemas' };
  if (!isNonEmptyStrings(raw.min_capabilities)) return { ok: false, reason: 'invalid_min_capabilities' };
  if (!VALID_PUBLIC_MODES.includes(raw.public_mode)) return { ok: false, reason: 'invalid_public_mode' };
  if (!Array.isArray(raw.pilot_scopes) || !strings(raw.pilot_scopes)) return { ok: false, reason: 'invalid_pilot_scopes' };
  if (typeof raw.pilot_verified !== 'boolean') return { ok: false, reason: 'invalid_pilot_verified' };
  const privateMode = raw.private_mode ?? 'off';
  if (!VALID_PRIVATE_MODES.includes(privateMode)) return { ok: false, reason: 'invalid_private_mode' };
  if (raw.disabled !== undefined && typeof raw.disabled !== 'boolean') return { ok: false, reason: 'invalid_disabled' };

  const iris = raw.iris;
  if (!isPlainObject(iris) || !isPositiveIntList(iris.supported_schemas) || !isNonEmptyStrings(iris.min_capabilities)) {
    return { ok: false, reason: 'invalid_iris_spec' };
  }
  const kc = raw.knowledge_core;
  if (!isPlainObject(kc) || !Number.isSafeInteger(kc.schema) || kc.schema < 1 || !isNonEmptyStrings(kc.required_exports)) {
    return { ok: false, reason: 'invalid_knowledge_core_spec' };
  }
  const engines = raw.engines ?? [];
  if (!Array.isArray(engines) || !engines.every(e =>
    isPlainObject(e) && isNonEmptyString(e.id) && isNonEmptyString(e.rule_entry) && typeof e.applicable === 'boolean')) {
    return { ok: false, reason: 'invalid_engines' };
  }

  return {
    ok: true,
    release: {
      schema: raw.schema,
      release_version: raw.release_version,
      supported_schemas: [...raw.supported_schemas],
      min_capabilities: [...raw.min_capabilities],
      iris: {
        repo: isNonEmptyString(iris.repo) ? iris.repo : 'PraiseZhu/project-iris',
        rel_path: isNonEmptyString(iris.rel_path) ? iris.rel_path : 'Claude/projects/Project Iris',
        supported_schemas: [...iris.supported_schemas],
        min_capabilities: [...iris.min_capabilities],
      },
      knowledge_core: {
        schema: kc.schema,
        required_exports: [...kc.required_exports],
      },
      public_mode: raw.public_mode,
      pilot_scopes: [...raw.pilot_scopes],
      pilot_verified: raw.pilot_verified,
      private_mode: privateMode,
      disabled: raw.disabled === true,
      engines: engines.map(e => ({ id: e.id, rule_entry: e.rule_entry, applicable: e.applicable })),
    },
  };
}

export function loadRelease(source = DEFAULT_RELEASE_PATH) {
  if (source === null) {
    return { ok: false, present: false, valid: false, reason: 'missing_release', release: null };
  }
  if (typeof source === 'object') {
    const checked = validateReleaseObject(source);
    return checked.ok
      ? { ok: true, present: true, valid: true, reason: null, release: checked.release }
      : { ok: false, present: true, valid: false, reason: checked.reason, release: null };
  }
  if (!isNonEmptyString(source)) {
    return { ok: false, present: false, valid: false, reason: 'missing_release', release: null };
  }
  try {
    if (!existsSync(source) || !lstatSync(source).isFile()) {
      return { ok: false, present: false, valid: false, reason: 'missing_release', release: null };
    }
    const raw = JSON.parse(readFileSync(source, 'utf8'));
    const checked = validateReleaseObject(raw);
    return checked.ok
      ? { ok: true, present: true, valid: true, reason: null, release: checked.release }
      : { ok: false, present: true, valid: false, reason: checked.reason, release: null };
  } catch (err) {
    return {
      ok: false,
      present: err?.code !== 'ENOENT',
      valid: false,
      reason: err?.code === 'ENOENT' ? 'missing_release' : 'invalid_release',
      release: null,
    };
  }
}

export function inspectKnowledgeCore(override, release = null) {
  const required = release?.knowledge_core?.required_exports ?? REQUIRED_CORE_EXPORTS;
  const expectedSchema = release?.knowledge_core?.schema ?? KNOWLEDGE_CORE_SCHEMA;
  const source = override !== undefined ? 'injected' : 'skills/approve-exec/scripts/lib/knowledge-core.mjs';
  const mod = override !== undefined ? override : { schema: KNOWLEDGE_CORE_SCHEMA, ...knowledgeCoreModule };
  if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) {
    return { available: false, compatible: false, schema: null, exports: [], missing_exports: [...required], source };
  }
  const schema = mod.schema === undefined && override === undefined ? KNOWLEDGE_CORE_SCHEMA : (mod.schema ?? null);
  const exportsPresent = required.filter(name => typeof mod[name] === 'function');
  const missing = required.filter(name => typeof mod[name] !== 'function');
  const available = exportsPresent.length > 0;
  const compatible = schema === expectedSchema && missing.length === 0;
  return { available, compatible, schema, exports: exportsPresent, missing_exports: missing, source };
}

function checkCompatibility(release, host, { privateRead = false } = {}) {
  if (!release) {
    return { schema_ok: false, capabilities_ok: false, direction: 'unknown', fallback: 'legacy', reason: 'missing_release' };
  }
  const supported = release.supported_schemas;
  const minSchema = Math.min(...supported);
  const maxSchema = Math.max(...supported);
  const irisSupported = release.iris.supported_schemas;
  const irisMin = Math.min(...irisSupported);
  const irisMax = Math.max(...irisSupported);

  if (host.manifest != null) {
    const ms = host.manifest.schema;
    if (!Number.isSafeInteger(ms) || !supported.includes(ms)) {
      const direction = Number.isSafeInteger(ms) && ms > maxSchema
        ? 'old_client_new_lib'
        : Number.isSafeInteger(ms) && ms < minSchema ? 'new_client_old_lib' : 'unknown';
      return { schema_ok: false, capabilities_ok: false, direction, fallback: 'legacy', reason: 'incompatible_manifest_schema' };
    }
  }

  const targetProvider = privateRead ? host.privateProvider : host.provider;
  if (targetProvider != null) {
    const ps = targetProvider.schema;
    if (!Number.isSafeInteger(ps) || !irisSupported.includes(ps)) {
      const direction = Number.isSafeInteger(ps) && ps > irisMax
        ? 'old_client_new_lib'
        : Number.isSafeInteger(ps) && ps < irisMin ? 'new_client_old_lib' : 'unknown';
      return { schema_ok: false, capabilities_ok: false, direction, fallback: 'legacy', reason: 'incompatible_provider_schema' };
    }
    if (targetProvider.capabilities !== undefined) {
      if (!Array.isArray(targetProvider.capabilities) || !strings(targetProvider.capabilities)) {
        return { schema_ok: true, capabilities_ok: false, direction: 'new_client_old_lib', fallback: 'legacy', reason: 'missing_provider_capability' };
      }
      const missingCaps = release.iris.min_capabilities.filter(c => !targetProvider.capabilities.includes(c));
      if (missingCaps.length > 0) {
        return {
          schema_ok: true, capabilities_ok: false, direction: 'new_client_old_lib', fallback: 'legacy',
          reason: 'missing_provider_capability', missing_capabilities: missingCaps,
        };
      }
    }
  }

  if (host.clientCapabilities !== undefined) {
    if (!Array.isArray(host.clientCapabilities) || !strings(host.clientCapabilities)) {
      return { schema_ok: true, capabilities_ok: false, direction: 'old_client_new_lib', fallback: 'legacy', reason: 'missing_client_capability' };
    }
    const missingClient = release.min_capabilities.filter(c => !host.clientCapabilities.includes(c));
    if (missingClient.length > 0) {
      return {
        schema_ok: true, capabilities_ok: false, direction: 'old_client_new_lib', fallback: 'legacy',
        reason: 'missing_client_capability', missing_capabilities: missingClient,
      };
    }
  }

  return { schema_ok: true, capabilities_ok: true, direction: 'matched', fallback: 'legacy', reason: null };
}

export function evaluateRelease(releaseState, host = {}) {
  const disabled = process.env.VISUAL_CONTEXT_DISABLE === '1' ||
    host.disabled === true || releaseState.release?.disabled === true;
  if (disabled) {
    return {
      effective_mode: 'off',
      disabled: true,
      private_allowed: false,
      reason: 'disabled',
    };
  }
  if (!releaseState.ok || !releaseState.release) {
    return {
      effective_mode: 'off',
      disabled: false,
      private_allowed: false,
      reason: releaseState.reason || 'missing_release',
    };
  }
  const rel = releaseState.release;
  let effective_mode = 'off';
  let reason = null;
  if (rel.public_mode === 'off') {
    effective_mode = 'off';
    reason = 'public_mode_off';
  } else if (rel.public_mode === 'shadow') {
    effective_mode = 'shadow';
    reason = 'shadow_only';
  } else if (rel.public_mode === 'pilot') {
    if (isNonEmptyString(host.scope) && rel.pilot_scopes.includes(host.scope)) {
      effective_mode = 'active';
    } else {
      effective_mode = 'off';
      reason = 'scope_not_in_pilot';
    }
  } else if (rel.public_mode === 'suggest') {
    if (rel.pilot_verified === true) {
      effective_mode = 'active';
    } else {
      effective_mode = 'off';
      reason = 'pilot_unverified';
    }
  }
  const private_allowed = rel.private_mode === 'project';
  return { effective_mode, disabled: false, private_allowed, reason };
}

function resolveReleaseState(host) {
  const releaseBound = Object.hasOwn(host, 'release') ||
    Object.hasOwn(host, 'releasePath') ||
    (host.manifest != null && !Object.hasOwn(host.manifest, 'mode'));
  const releaseState = Object.hasOwn(host, 'release')
    ? loadRelease(host.release)
    : loadRelease(host.releasePath ?? DEFAULT_RELEASE_PATH);
  return { releaseBound, releaseState };
}

// 老接口由宿主显式指定模式和私有授权。绑定发布清单后只能收窄宿主权限。
function hostAccess(host, releaseBound, releaseState) {
  const release = evaluateRelease(releaseState, host);
  if (release.disabled || !releaseState.ok) return release;
  if (!host.manifest) return { ...release, effective_mode: 'off', private_allowed: false };
  const mode = host.manifest.mode;
  if (mode === undefined && releaseBound) return release;
  if (typeof mode !== 'string' || !Object.hasOwn(MODE_RANK, mode)) {
    return { ...release, effective_mode:'off', private_allowed:false, reason:'invalid_manifest_mode' };
  }
  if (!releaseBound) {
    return { ...release, effective_mode:mode, private_allowed:host.privateEnabled === true };
  }
  const rank = Math.min(MODE_RANK[release.effective_mode], MODE_RANK[mode]);
  return { ...release, effective_mode:RANK_MODE[rank] };
}

function readGitInfo(dir) {
  if (!isNonEmptyString(dir) || !existsSync(dir)) return { present: false, is_git: false, head: null, branch: null, dirty: null };
  const gitDir = join(dir, '.git');
  if (!existsSync(gitDir)) return { present: true, is_git: false, head: null, branch: null, dirty: null };
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(dir) };
  const git = args => spawnSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    env, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const top = git(['rev-parse', '--show-toplevel']);
  const head = git(['rev-parse', 'HEAD']);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const status = git(['status', '--porcelain']);
  if (top.status !== 0 || head.status !== 0 || branch.status !== 0 || status.status !== 0) {
    return { present: true, is_git: false, head: null, branch: null, dirty: null };
  }
  try {
    if (realpathSync(top.stdout.trim()) !== realpathSync(dir)) {
      return { present: true, is_git: false, head: null, branch: null, dirty: null };
    }
  } catch {
    return { present: true, is_git: false, head: null, branch: null, dirty: null };
  }
  return {
    present: true,
    is_git: true,
    head: head.stdout.trim(),
    branch: branch.stdout.trim(),
    dirty: status.stdout.trim() !== '',
  };
}

function inspectEngines(enginesSpec, homeDir, engineSkip = {}) {
  const specs = enginesSpec?.length ? enginesSpec : [
    { id: 'claude', rule_entry: '.claude/CLAUDE.md', applicable: true },
    { id: 'codex', rule_entry: '.codex/AGENTS.md', applicable: true },
    { id: 'pi', rule_entry: '.pi/agent/AGENTS.md', applicable: true },
    { id: 'antigravity', rule_entry: '.gemini/config/AGENTS.md', applicable: true },
  ];
  return specs.map(spec => {
    const skipReason = engineSkip?.[spec.id];
    if (isNonEmptyString(skipReason)) {
      return { id: spec.id, applicable: false, installed: false, assembled: false, status: 'skipped', reason: skipReason };
    }
    if (!isNonEmptyString(homeDir)) {
      return { id: spec.id, applicable: spec.applicable, installed: 'unprobed', assembled: 'unprobed', status: 'pending', reason: 'home_not_bound' };
    }
    const entryPath = join(homeDir, spec.rule_entry);
    const parentExists = existsSync(dirname(entryPath));
    const assembled = existsSync(entryPath);
    if (!parentExists) {
      return { id: spec.id, applicable: spec.applicable, installed: false, assembled: false, status: 'not_installed', reason: 'config_dir_missing' };
    }
    return {
      id: spec.id,
      applicable: spec.applicable,
      installed: true,
      assembled,
      status: assembled ? 'assembled' : 'not_assembled',
      reason: assembled ? null : 'rule_entry_missing',
    };
  });
}

export function inspectEndpoint(host = {}) {
  const endpoint = {};
  if (isNonEmptyString(host.workspaceRoot)) {
    const git = readGitInfo(host.workspaceRoot);
    const ruleFile = join(host.workspaceRoot, 'claude/rules-lib/visual-creative.md');
    let rule_sha256 = null;
    if (existsSync(ruleFile) && lstatSync(ruleFile).isFile()) {
      rule_sha256 = createHash('sha256').update(readFileSync(ruleFile)).digest('hex');
    }
    endpoint.workspace = { ...git, rule_sha256 };
  }
  if (isNonEmptyString(host.irisRoot)) {
    const git = readGitInfo(host.irisRoot);
    const knowledgeScript = join(host.irisRoot, 'scripts/knowledge.mjs');
    const legacyScript = join(host.irisRoot, 'scripts/query.mjs');
    const has_knowledge = existsSync(knowledgeScript);
    const has_legacy = existsSync(legacyScript);
    // --iris 只定位副本。核验结果来自宿主独立运行的 verify，路径本身不能授权执行。
    const proof = host.irisVerification;
    const verified = git.is_git && !git.dirty && git.branch === 'main' && has_knowledge &&
      proof?.status === 'ok' && proof.head === git.head && isNonEmptyString(proof.generation) &&
      proof.root === realpathSync(host.irisRoot) && !lstatSync(host.irisRoot).isSymbolicLink() &&
      lstatSync(join(host.irisRoot, 'scripts')).isDirectory() && lstatSync(knowledgeScript).isFile();
    const verify_status = verified ? 'ok' : 'unavailable';
    const generation = verified ? proof.generation : null;
    endpoint.iris = { ...git, has_knowledge, has_legacy, verify_status, generation };
  }
  return Object.keys(endpoint).length ? endpoint : null;
}

function deliveryStatus(host, readable) {
  const receipt = host.deliveryReceipt;
  if (isPlainObject(receipt) && receipt.verified === true && isNonEmptyString(receipt.receipt_id)) {
    const gen = host.provider?.generation ?? host.manifest?.generation;
    if ([gen, host.receiver, host.scope].every(isNonEmptyString) &&
        receipt.generation === gen && receipt.receiver === host.receiver && receipt.scope === host.scope &&
        (!host.manifest || host.manifest.generation === gen)) return 'confirmed';
  }
  return readable ? 'pending' : 'unavailable';
}

function privateReadable(host, evalRel, kc, release, mode) {
  if (mode !== 'active' || ![host.receiver,host.round,host.policy].every(isNonEmptyString) ||
      !strings(host.domains) || !host.domains.includes('visual')) return false;
  const compat = checkCompatibility(release, host, { privateRead: true });
  if (!evalRel.private_allowed || !kc.compatible || !compat.schema_ok || !compat.capabilities_ok) return false;
  if (host.privateEnabled !== true || !isNonEmptyString(host.scope) || host.privateScope !== host.scope) return false;
  const p = host.privateProvider;
  if (!p || p.scope !== host.scope || !queryCopy(host, p, true)) return false;
  if (!isNonEmptyString(host.artifactRoot) || !isAbsolute(host.artifactRoot)) return false;
  try {
    const file = join(host.artifactRoot, 'visual', 'project.v1.json');
    if (!lstatSync(host.artifactRoot).isDirectory() || !lstatSync(dirname(file)).isDirectory() ||
        !lstatSync(file).isFile()) return false;
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    return cfg.schema === 1 && cfg.scope_ref === host.scope && cfg.private_policy === 'read' &&
      [cfg.allowed_domains,cfg.locked_refs,cfg.delivery_constraints].every(strings) && cfg.allowed_domains.includes('visual');
  } catch {
    return false;
  }
}

export function doctor(host = {}) {
  const { manifest, provider } = host;
  const { releaseBound, releaseState } = resolveReleaseState(host);
  const kc = inspectKnowledgeCore(host.knowledgeCore, releaseState.release);
  const evalRel = hostAccess(host, releaseBound, releaseState);
  const compat = checkCompatibility(releaseState.release, host);

  const copies = ['query', 'daily', 'review'].map(kind => {
    const copy = kind === 'query' ? provider : host.copies?.[kind];
    const present = copy?.kind === kind;
    const compatible = present && copy.schema === 1 && !!manifest?.generation &&
      copy.generation === manifest.generation && copy.version === manifest.version &&
      typeof copy.version === 'string' && !!copy.version.trim() &&
      (kind !== 'query' || (compat.schema_ok && compat.capabilities_ok));
    const readable = compatible && kind === 'query' && copy.scope == null && queryCopy(host, copy);
    return { kind, present, compatible, readable };
  });

  const effectiveMode = evalRel.effective_mode;

  const enabled = !evalRel.disabled && releaseState.ok && kc.compatible &&
    compat.schema_ok && compat.capabilities_ok &&
    manifest?.schema === 1 && effectiveMode === 'active' && copies[0].readable;

  const status = !kc.compatible || !compat.schema_ok || !compat.capabilities_ok
    ? 'unavailable'
    : enabled ? 'ok' : (effectiveMode === 'shadow' ? 'shadow' : 'off');

  const adoption = VALID_ADOPTION.includes(host.adoption) ? host.adoption : 'pending';
  const endpoint = inspectEndpoint(host);
  const engines = inspectEngines(releaseState.release?.engines, host.homeDir, host.engineSkip);

  const rel = releaseState.release;
  return {
    schema: 1,
    status,
    enabled,
    copies,
    legacy: true,
    release: {
      present: releaseState.present,
      valid: releaseState.valid,
      schema: rel?.schema ?? null,
      release_version: rel?.release_version ?? null,
      supported_schemas: rel?.supported_schemas ?? [],
      min_capabilities: rel?.min_capabilities ?? [],
      public_mode: rel?.public_mode ?? 'off',
      effective_mode: effectiveMode,
      pilot_scopes: rel?.pilot_scopes ?? [],
      pilot_verified: rel?.pilot_verified ?? false,
      private_mode: rel?.private_mode ?? 'off',
      disabled: evalRel.disabled,
      reason: evalRel.reason ?? compat.reason ?? (kc.compatible ? null : 'knowledge_core_incompatible'),
    },
    knowledge_core: kc,
    compatibility: compat,
    capabilities: {
      readable: enabled && copies[0].readable,
      writable: false,
      private_readable: privateReadable(host, evalRel, kc, rel, effectiveMode),
      delivery_status: deliveryStatus(host, enabled && copies[0].readable),
      adoption,
    },
    engines,
    ...(endpoint ? { endpoint } : {}),
  };
}

function gateHost(input, host, isExpand) {
  const { releaseBound, releaseState } = resolveReleaseState(host);
  const kc = inspectKnowledgeCore(host.knowledgeCore, releaseState.release);
  if (!kc.compatible) {
    return {
      short: {
        ...empty('unavailable'),
        missing: ['knowledge-core'],
        next_allowed: isExpand ? [] : ['legacy'],
      },
    };
  }

  const reqForCompat = isExpand ? input?.input : input;
  const privateReadCompat = Array.isArray(reqForCompat?.need) && reqForCompat.need.includes('private');
  const evalRel = hostAccess(host, releaseBound, releaseState);
  const compat = checkCompatibility(releaseState.release, host, { privateRead: privateReadCompat });

  if (compat.reason === 'incompatible_manifest_schema' || evalRel.reason === 'invalid_manifest_mode') {
    return { short: empty('denied') };
  }

  if (evalRel.disabled || !releaseState.ok) {
    const manifest = host.manifest ? { ...host.manifest, mode: 'off' } : null;
    return { host: { ...host, manifest, privateEnabled: false } };
  }

  if (!compat.schema_ok || !compat.capabilities_ok) {
    const req = isExpand ? input?.input : input;
    const row = routeFor(req, host.role);
    if (!row) return { short: empty('denied') };
    const base = row.task === 'qc' ? '' : engineering(host);
    if (base === null) return { short: empty('stale_ref') };
    if (row.task === 'bypass') return { short: isExpand ? empty('stale_ref') : empty('bypass', row.task, base) };
    if (!row.read_sets.length) return { short: isExpand ? empty('stale_ref') : empty('ok', row.task, base) };
    const privateRead = req.need.includes('private');
    if (isExpand || privateRead) {
      return { short: { ...empty('unavailable', isExpand ? null : row.task), missing: ['Iris'], next_allowed: [] } };
    }
    const mode = evalRel.effective_mode;
    if (mode === 'off' || mode === 'shadow') return { short: empty(mode, row.task, base) };
    return { short: { ...empty('unavailable', row.task, base), missing: ['Iris'], next_allowed: [row.fallback] } };
  }

  const manifest = host.manifest ? { ...host.manifest, mode: evalRel.effective_mode } : null;
  const gated = { ...host, manifest };
  if (!evalRel.private_allowed) gated.privateEnabled = false;
  return { host: gated };
}

export function resolve(input, host = {}) {
  try {
    const gated = gateHost(input, host, false);
    if (gated.short) return gated.short;
    return coreResolve(input, gated.host);
  } catch {
    return empty('unavailable');
  }
}

export function expand(input, host = {}) {
  if (!input || Object.keys(input).sort().join() !== 'input,refs,view') return empty('denied');
  try {
    const gated = gateHost(input, host, true);
    if (gated.short) return gated.short;
    return coreExpand(input, gated.host);
  } catch {
    return empty('unavailable');
  }
}

function parseDoctorArgs(args) {
  if (args[0] !== 'doctor') return null;
  let json = false;
  const extra = {};
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') { json = true; continue; }
    const next = args[i + 1];
    if (['--release', '--home', '--workspace', '--iris', '--scope'].includes(a)) {
      if (!isNonEmptyString(next) || next.startsWith('--')) return null;
      i++;
      if (a === '--release') extra.releasePath = next;
      else if (a === '--home') extra.homeDir = next;
      else if (a === '--workspace') extra.workspaceRoot = next;
      else if (a === '--iris') extra.irisRoot = next;
      else if (a === '--scope') extra.scope = next;
      continue;
    }
    return null;
  }
  return json ? extra : null;
}

export function main(args, host = { role: 'advisor' }, stdin = () => readFileSync(0, 'utf8')) {
  try {
    const doctorOpts = parseDoctorArgs(args);
    if (doctorOpts) return { code: 0, result: doctor({ ...host, ...doctorOpts }) };
    if (!['resolve --stdin --json', 'expand --stdin --json'].includes(args.join(' '))) {
      return { code: 2, result: { status: 'denied' } };
    }
    const raw = stdin();
    let input;
    try { input = JSON.parse(raw); } catch { return { code: 2, result: { status: 'denied' } }; }
    const result = args[0] === 'expand' ? expand(input, host) : resolve(input, host);
    const code = ['denied', 'stale_ref'].includes(result.status)
      ? 2
      : ['invalid', 'unavailable'].includes(result.status) ? 1 : 0;
    return { code, result };
  } catch {
    return { code: 1, result: { status: 'unavailable' } };
  }
}

function isEntry() {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
if (isEntry()) {
  const { code, result } = main(process.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exitCode = code;
}
