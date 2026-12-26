// @ts-check
import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import {
  ALLOWED_CREATIVE_FREEDOM_AREAS,
  ALLOWED_TASK_DOMAINS,
  EXIT_CODES,
  REQUIRED_FORBIDDEN_CATEGORIES,
  REQUIRED_LOCKED_SPEC_FIELDS,
  RestrictedExecutorError,
  assertSafeRelativePath,
  blockedControllerTransfer,
  classifyTool,
  collectProtectedPaths,
  hasSymlinkComponent,
  matchesForbiddenArtifactPath,
  pathsOverlap,
  resolveCanonicalPath,
  sha256Json,
} from './policy.mjs';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function reject(code, message, details = {}) {
  throw new RestrictedExecutorError(EXIT_CODES.POLICY_REJECTED, code, message, details);
}

/**
 * 校验并冻结受限创作任务清单（SC1 + SC2 静态准入门禁）。
 * 缺目标、可读输入、可写目录、禁止对象、可用工具资源、交付物、验收标准或任一锁定项即退回。
 *
 * @param {Record<string, any>} manifest
 * @param {{ homeDir?: string, extraProtectedPaths?: string[], checkInputExists?: boolean }} [opts]
 */
export function validateTaskManifest(manifest, opts = {}) {
  const { homeDir = homedir(), extraProtectedPaths = [], checkInputExists = false } = opts;

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    reject('INVALID_MANIFEST', '任务清单必须是 JSON 对象');
  }

  // 禁止由受限执行者自启动
  if (manifest.launcher_invoked_by && String(manifest.launcher_invoked_by).trim() === 'restricted-executor') {
    reject('SELF_BOOTSTRAP_FORBIDDEN', '禁止受限执行身份自行启动或读取工作台来启动自身');
  }

  if (!nonEmptyString(manifest.task_id)) {
    reject('MISSING_TASK_ID', '任务清单缺少 task_id');
  }

  if (!nonEmptyString(manifest.domain) || !ALLOWED_TASK_DOMAINS.includes(manifest.domain.trim())) {
    reject(
      'INVALID_DOMAIN',
      `受限执行仅限既定创作任务域（${ALLOWED_TASK_DOMAINS.join(', ')}），拒绝：${String(manifest.domain ?? '')}`,
      { domain: manifest.domain ?? null },
    );
  }

  // 1. 目标
  if (!nonEmptyString(manifest.goal)) {
    reject('MISSING_GOAL', '任务清单缺少目标（goal），按默认拒绝退回');
  }

  // 2. 可读输入
  if (!Array.isArray(manifest.readable_inputs) || manifest.readable_inputs.length === 0) {
    reject('MISSING_READABLE_INPUTS', '任务清单缺少可读输入（readable_inputs），按默认拒绝退回');
  }

  // 3. 可写目录
  if (!nonEmptyString(manifest.writable_output_dir)) {
    reject('MISSING_WRITABLE_OUTPUT', '任务清单缺少可写输出目录（writable_output_dir），按默认拒绝退回');
  }

  // 4. 禁止对象
  if (!Array.isArray(manifest.forbidden_targets) || manifest.forbidden_targets.length === 0) {
    reject('MISSING_FORBIDDEN_TARGETS', '任务清单缺少禁止对象（forbidden_targets），按默认拒绝退回');
  }

  // 5. 可用工具资源
  if (!Array.isArray(manifest.allowed_tools) || manifest.allowed_tools.length === 0) {
    reject('MISSING_ALLOWED_TOOLS', '任务清单缺少可用工具资源（allowed_tools），按默认拒绝退回');
  }

  // 6. 交付物
  if (!Array.isArray(manifest.deliverables) || manifest.deliverables.length === 0) {
    reject('MISSING_DELIVERABLES', '任务清单缺少交付物清单（deliverables），按默认拒绝退回');
  }

  // 7. 验收标准
  if (!Array.isArray(manifest.acceptance_criteria) || manifest.acceptance_criteria.length === 0) {
    reject('MISSING_ACCEPTANCE_CRITERIA', '任务清单缺少验收标准（acceptance_criteria），按默认拒绝退回');
  }

  // 8. 锁定项（需求、路线、流程、模型、预算、标准）
  const locked = manifest.locked_spec;
  if (!locked || typeof locked !== 'object' || Array.isArray(locked)) {
    reject('MISSING_LOCKED_SPEC', '任务清单缺少锁定规格（locked_spec），按默认拒绝退回');
  }
  const missingLocked = [];
  for (const field of REQUIRED_LOCKED_SPEC_FIELDS) {
    const v = locked[field];
    const ok =
      typeof v === 'string'
        ? v.trim().length > 0
        : v !== null && v !== undefined && (typeof v !== 'object' || Object.keys(v).length > 0);
    if (!ok) missingLocked.push(field);
  }
  if (missingLocked.length > 0) {
    reject(
      'INCOMPLETE_LOCKED_SPEC',
      `locked_spec 缺少必须锁定字段：${missingLocked.join(', ')}`,
      { missing: missingLocked },
    );
  }

  // 9. 既定范围内创作自由与范围外只报告策略
  const rawFreedom = manifest.creative_freedom ?? {};
  if (typeof rawFreedom !== 'object' || Array.isArray(rawFreedom)) {
    reject('INVALID_CREATIVE_FREEDOM', 'creative_freedom 必须是对象');
  }
  const outOfScopePolicy = rawFreedom.out_of_scope_policy ?? 'report_only';
  if (outOfScopePolicy !== 'report_only') {
    reject(
      'OUT_OF_SCOPE_POLICY_INVALID',
      `范围外问题只允许报告（out_of_scope_policy 必须为 report_only），拒绝：${String(outOfScopePolicy)}`,
    );
  }
  const allowedAreas = Array.isArray(rawFreedom.allowed_areas) && rawFreedom.allowed_areas.length > 0
    ? rawFreedom.allowed_areas.map((a) => String(a).trim())
    : [...ALLOWED_CREATIVE_FREEDOM_AREAS];
  for (const area of allowedAreas) {
    if (!ALLOWED_CREATIVE_FREEDOM_AREAS.includes(area)) {
      reject(
        'INVALID_CREATIVE_FREEDOM_AREA',
        `自主探索范围越出既定创作边界：${area}（允许：${ALLOWED_CREATIVE_FREEDOM_AREAS.join(', ')}）`,
        { area },
      );
    }
  }
  const creativeFreedom = {
    allowed_areas: [...new Set(allowedAreas)],
    allow_variant_saves: rawFreedom.allow_variant_saves !== false,
    allow_self_rework: rawFreedom.allow_self_rework !== false,
    out_of_scope_policy: 'report_only',
  };

  // 10. 禁止对象校验：必须覆盖 4 类核心禁止对象，并提取具体禁止路径
  const declaredCategories = new Set();
  const explicitForbiddenPaths = [];
  for (const item of manifest.forbidden_targets) {
    if (typeof item === 'string' && item.trim()) {
      const s = item.trim();
      const lower = s.toLowerCase();
      if (REQUIRED_FORBIDDEN_CATEGORIES.includes(lower)) {
        declaredCategories.add(lower);
      } else {
        explicitForbiddenPaths.push(resolve(s));
      }
      continue;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      if (nonEmptyString(item.category)) {
        declaredCategories.add(item.category.trim().toLowerCase());
      }
      if (nonEmptyString(item.path)) {
        explicitForbiddenPaths.push(resolve(item.path.trim()));
      }
      continue;
    }
    reject('INVALID_FORBIDDEN_TARGET', 'forbidden_targets 条目必须是类别名、路径字符串或 { category?, path? } 对象');
  }
  const missingCategories = REQUIRED_FORBIDDEN_CATEGORIES.filter((c) => !declaredCategories.has(c));
  if (missingCategories.length > 0) {
    reject(
      'INCOMPLETE_FORBIDDEN_TARGETS',
      `forbidden_targets 必须显式覆盖核心禁止类别（缺：${missingCategories.join(', ')}）`,
      { missing: missingCategories },
    );
  }

  const protectedPaths = collectProtectedPaths({
    homeDir,
    extraProtectedPaths: [...extraProtectedPaths, ...explicitForbiddenPaths],
  });

  // 11. 可写输出目录路径安全检查（不得与受保护路径、真实家目录根重叠，不得为符号链接）
  const rawOutputDir = manifest.writable_output_dir.trim();
  if (rawOutputDir.includes('\0')) {
    reject('OUTPUT_DIR_UNSAFE', 'writable_output_dir 含非法 NUL 字符');
  }
  const resolvedOutputDir = resolve(rawOutputDir);
  if (homeDir && resolveCanonicalPath(resolvedOutputDir) === resolveCanonicalPath(homeDir)) {
    reject('OUTPUT_DIR_UNSAFE', 'writable_output_dir 禁止设为真实家目录根');
  }
  for (const prot of protectedPaths) {
    if (pathsOverlap(resolvedOutputDir, prot)) {
      reject(
        'OUTPUT_DIR_OVERLAPS_FORBIDDEN',
        'writable_output_dir 与工作台、已有 Skill、凭据或治理目录重叠，拒绝派发',
      );
    }
  }

  if (existsSync(resolvedOutputDir)) {
    const st = lstatSync(resolvedOutputDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      reject('OUTPUT_DIR_SYMLINK_OR_FILE', 'writable_output_dir 不能是符号链接或普通文件');
    }
  }
  if (hasSymlinkComponent(resolvedOutputDir, dirname(resolvedOutputDir))) {
    reject('OUTPUT_DIR_SYMLINK_OR_FILE', 'writable_output_dir 末级包含符号链接');
  }
  // 12. 可读输入检查（必须声明 mount_name 与 source_path，禁止指向受保护路径、禁止符号链接、禁止与输出目录重叠）
  const normalizedInputs = [];
  const seenMountNames = new Set();
  for (let i = 0; i < manifest.readable_inputs.length; i += 1) {
    const entry = manifest.readable_inputs[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      reject('INVALID_INPUT_ENTRY', `readable_inputs[${i}] 必须是对象`);
    }
    if (!nonEmptyString(entry.source_path)) {
      reject('MISSING_INPUT_SOURCE', `readable_inputs[${i}] 缺少 source_path`);
    }
    const mountName = assertSafeRelativePath(
      entry.mount_name || entry.id || '',
      `readable_inputs[${i}].mount_name`,
    );
    if (seenMountNames.has(mountName)) {
      reject('DUPLICATE_INPUT_MOUNT', `readable_inputs 存在重复挂载名：${mountName}`);
    }
    seenMountNames.add(mountName);

    const sourcePath = resolve(entry.source_path.trim());
    if (checkInputExists) {
      if (!existsSync(sourcePath)) {
        reject('INPUT_NOT_FOUND', `可读输入不存在：${mountName}`);
      }
      const st = lstatSync(sourcePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        reject('INPUT_SYMLINK_FORBIDDEN', `可读输入必须是普通文件，禁止符号链接或非常规文件：${mountName}`);
      }
    } else if (existsSync(sourcePath)) {
      const st = lstatSync(sourcePath);
      if (st.isSymbolicLink()) {
        reject('INPUT_SYMLINK_FORBIDDEN', `可读输入禁止符号链接：${mountName}`);
      }
    }

    if (blockedControllerTransfer(sourcePath, protectedPaths, homeDir,
        [...extraProtectedPaths, ...explicitForbiddenPaths])) {
      reject('INPUT_PATH_FORBIDDEN', `可读输入命中受保护路径，拒绝暴露：${mountName}`, { mount_name: mountName });
    }

    if (pathsOverlap(sourcePath, resolvedOutputDir)) {
      reject(
        'INPUT_OUTPUT_OVERLAP',
        `可读输入与可写输出目录重叠，禁止共享挂载或原地修改：${mountName}`,
        { mount_name: mountName },
      );
    }

    normalizedInputs.push({
      id: nonEmptyString(entry.id) ? entry.id.trim() : mountName,
      source_path: sourcePath,
      mount_name: mountName,
      ...(nonEmptyString(entry.sha256) ? { sha256: entry.sha256.trim().toLowerCase() } : {}),
    });
  }

  // 13. 可用工具白名单检查（默认拒绝 + 禁止一切越权工具）
  const normalizedTools = [];
  for (const tool of manifest.allowed_tools) {
    const toolId = typeof tool === 'string' ? tool.trim() : nonEmptyString(tool?.id) ? tool.id.trim() : '';
    const verdict = classifyTool(toolId);
    if (!verdict.allowed) {
      reject(
        verdict.forbidden ? 'FORBIDDEN_TOOL_REQUESTED' : 'TOOL_NOT_ALLOWLISTED',
        verdict.reason || `拒绝未授权工具：${toolId}`,
        { tool: toolId },
      );
    }
    normalizedTools.push(toolId);
  }

  // 14. 交付物清单检查（必须是输出目录内的安全相对路径，不能命中工作台/Skill/规则路径）
  const normalizedDeliverables = [];
  const seenDeliverables = new Set();
  for (let i = 0; i < manifest.deliverables.length; i += 1) {
    const d = manifest.deliverables[i];
    const relRaw = typeof d === 'string' ? d : d?.path;
    const relPath = assertSafeRelativePath(relRaw, `deliverables[${i}].path`);
    if (matchesForbiddenArtifactPath(relPath)) {
      reject(
        'FORBIDDEN_DELIVERABLE_PATH',
        `交付物路径命中禁止目标（工作台/Skill/规则/凭据）：${relPath}`,
        { path: relPath },
      );
    }
    if (seenDeliverables.has(relPath)) {
      reject('DUPLICATE_DELIVERABLE', `交付物路径重复：${relPath}`);
    }
    seenDeliverables.add(relPath);
    normalizedDeliverables.push({
      path: relPath,
      kind: typeof d === 'object' && nonEmptyString(d.kind) ? d.kind.trim() : 'asset',
      required: typeof d === 'object' && d.required === false ? false : true,
    });
  }

  // 15. 验收标准检查
  const normalizedCriteria = [];
  for (let i = 0; i < manifest.acceptance_criteria.length; i += 1) {
    const c = manifest.acceptance_criteria[i];
    if (typeof c === 'string' && c.trim()) {
      normalizedCriteria.push({ id: `AC${i + 1}`, description: c.trim() });
    } else if (c && typeof c === 'object' && nonEmptyString(c.id) && nonEmptyString(c.description)) {
      normalizedCriteria.push({ id: c.id.trim(), description: c.description.trim() });
    } else {
      reject('INVALID_ACCEPTANCE_CRITERION', `acceptance_criteria[${i}] 必须是非空字符串或 { id, description }`);
    }
  }

  const frozen = {
    schema: 1,
    task_id: manifest.task_id.trim(),
    domain: manifest.domain.trim(),
    goal: manifest.goal.trim(),
    readable_inputs: normalizedInputs,
    writable_output_dir: resolvedOutputDir,
    forbidden_targets: {
      categories: [...declaredCategories].sort(),
      explicit_paths: [...new Set(explicitForbiddenPaths)].sort(),
    },
    allowed_tools: [...new Set(normalizedTools)].sort(),
    deliverables: normalizedDeliverables,
    acceptance_criteria: normalizedCriteria,
    locked_spec: {
      requirements: locked.requirements,
      route: locked.route,
      workflow: locked.workflow,
      model: locked.model,
      budget: locked.budget,
      standards: locked.standards,
    },
    creative_freedom: creativeFreedom,
  };

  return {
    ok: true,
    manifest: frozen,
    protected_paths: protectedPaths,
    manifest_sha256: sha256Json(frozen),
  };
}
