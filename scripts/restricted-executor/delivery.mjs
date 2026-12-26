// @ts-check
import { consumeLaunchReceipt, passedSeatbeltChecks } from './isolation.mjs';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import {
  assertExecutorControllerIndependent,
  verifyIndependentController,
  verifyRestrictedExecutorIdentity,
} from './identity.mjs';
import { validateTaskManifest } from './manifest.mjs';
import {
  EXIT_CODES,
  RestrictedExecutorError,
  assertSafeRelativePath,
  blockedControllerTransfer,
  canonicalJson,
  hasSymlinkComponent,
  isWithinDir,
  matchesForbiddenArtifactPath,
  pathsOverlap,
  sha256Json,
  sha256RegularFile,
} from './policy.mjs';

export const DELIVERY_MANIFEST_FILENAME = 'delivery-manifest.json';

function reject(code, message, details = {}) {
  throw new RestrictedExecutorError(EXIT_CODES.POLICY_REJECTED, code, message, details);
}

/**
 * 递归扫描输出目录中的每一个条目（不跟随符号链接）。
 * 发现任何符号链接、硬链接（nlink > 1）、非常规文件（FIFO/socket/设备节点）或路径逃逸一律立即拒绝。
 *
 * @param {string} rootDir
 */
function scanOutputDirectoryStrict(rootDir) {
  if (!existsSync(rootDir)) {
    reject('OUTPUT_DIR_MISSING', '指定输出目录不存在，拒绝接收');
  }
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    reject('OUTPUT_DIR_SYMLINK_OR_FILE', '输出目录是符号链接或非目录，拒绝接收');
  }
  const realRoot = realpathSync(rootDir);
  const files = new Map();

  const walk = (currentDir) => {
    const entries = readdirSync(currentDir, { withFileTypes: false }).sort();
    for (const name of entries) {
      const fullPath = join(currentDir, name);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        reject('SYMLINK_IN_OUTPUT', `交付目录含禁止的符号链接：${relative(realRoot, fullPath)}`, {
          path: relative(realRoot, fullPath),
        });
      }
      if (st.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!st.isFile()) {
        reject('SPECIAL_FILE_IN_OUTPUT', `交付目录含非法非常规文件：${relative(realRoot, fullPath)}`, {
          path: relative(realRoot, fullPath),
        });
      }
      if (st.nlink > 1) {
        reject('HARDLINK_IN_OUTPUT', `交付目录含硬链接（nlink=${st.nlink}），疑似绕过隔离：${relative(realRoot, fullPath)}`, {
          path: relative(realRoot, fullPath),
          nlink: st.nlink,
        });
      }
      const realFile = realpathSync(fullPath);
      if (!isWithinDir(realFile, realRoot, false)) {
        reject('OUTPUT_PATH_ESCAPE', `交付文件真实路径越出输出目录：${name}`);
      }
      const rel = relative(realRoot, realFile).replace(/\\/g, '/');
      if (matchesForbiddenArtifactPath(rel)) {
        reject('FORBIDDEN_ARTIFACT_TARGET', `交付夹带工作台/已有 Skill/规则/凭据目标路径：${rel}`, { path: rel });
      }
      files.set(rel, {
        absPath: realFile,
        size: st.size,
        sha256: sha256RegularFile(realFile),
      });
    }
  };

  walk(realRoot);
  return { realRoot, files };
}

/**
 * 独立主控核验并选择性接收交付物（SC4 + SC5）：
 * 1) 核验独立接收方身份（禁 Opus 5.6）及与执行者独立性，拦截自验通过
 * 2) 核验执行回执里的真实 OS 隔离证明与任务清单指纹，隔离能力缺失或未证明即拒收
 * 3) 重算原件输入指纹，确认原件未被改写
 * 4) 核验交付清单与锁定规格未被篡改，核查实际目录文件差异（拦截夹带/未声明文件、符号链接、硬链接、越界目标、缺交付物）
 * 5) 核验交付报告包含验证结果、未完成事项、风险与范围外发现
 * 6) 按原验收标准核对独立主控评审结论，仅在批准时将批准子集选择性导入 importTargetDir
 *
 * @param {{
 *   manifest: Record<string, any>,
 *   executionReceipt: Record<string, any>,
 *   controllerDigest: unknown,
 *   executorDigest?: unknown,
 *   deliveryManifest?: Record<string, any>,
 *   review: {
 *     decision: 'approve' | 'reject',
 *     criteria_verdicts: Record<string, 'pass' | 'fail' | 'unverified'>,
 *     approved_artifacts?: string[],
 *     notes?: string,
 *   },
 *   importTargetDir?: string,
 *   homeDir?: string,
 *   extraProtectedPaths?: string[],
 * }} params
 */
export function verifyAndAcceptDelivery(params) {
  const {
    manifest,
    executionReceipt,
    controllerDigest,
    executorDigest,
    deliveryManifest: explicitDeliveryManifest,
    review,
    importTargetDir,
    homeDir = homedir(),
    extraProtectedPaths = [],
  } = params || {};

  // 1. 校验独立主控身份（禁止 5.6，禁止自验）
  const controller = verifyIndependentController(controllerDigest, '独立接收主控');

  if (!executionReceipt || typeof executionReceipt !== 'object' || Array.isArray(executionReceipt)) {
    reject('MISSING_EXECUTION_RECEIPT', '缺少可信启动器执行回执，无法证明隔离与身份，拒绝接收');
  }

  const executor = verifyRestrictedExecutorIdentity(executorDigest);
  assertExecutorControllerIndependent(executor, controller);

  // 2. 校验任务清单
  const validated = validateTaskManifest(manifest, {
    homeDir,
    extraProtectedPaths,
    checkInputExists: true,
  });
  const frozen = validated.manifest;

  // 3. 校验隔离证明与清单指纹（能力缺失或无法证明即拒收，不得宣称正例通过）
  const proof = executionReceipt.isolation_proof;
  if (
    !proof ||
    proof.verified !== true ||
    proof.enforced !== true ||
    typeof proof.backend !== 'string' ||
    proof.backend !== 'macos-seatbelt' || proof.platform !== 'darwin' ||
    !passedSeatbeltChecks(proof.self_probe_checks)
  ) {
    reject(
      'ISOLATION_UNPROVEN',
      '执行回执缺少经验证的操作系统级隔离证明（或主机能力缺失），拒绝接收且不得宣称通过',
      { backend: proof?.backend ?? null, enforced: proof?.enforced ?? false },
    );
  }
  if (executionReceipt.ok !== true || executionReceipt.exit_code !== 0 || executionReceipt.timed_out === true) {
    reject('EXECUTION_NOT_SUCCEEDED', '受限执行回执未成功完成（非 0 退出或超时），拒绝接收', {
      exit_code: executionReceipt.exit_code ?? null,
      timed_out: Boolean(executionReceipt.timed_out),
    });
  }
  if (executionReceipt.manifest_sha256 !== validated.manifest_sha256 || proof.manifest_sha256 !== validated.manifest_sha256) {
    reject('MANIFEST_HASH_MISMATCH', '执行回执与原锁定任务清单指纹不一致，拒绝接收');
  }
  if (
    executionReceipt.executor?.session_id !== executor.session_id ||
    executionReceipt.controller?.session_id !== controller.session_id ||
    proof.executor_model !== executor.model ||
    proof.executor_harness !== executor.harness ||
    proof.controller_model !== controller.model ||
    proof.controller_harness !== controller.harness
  ) {
    reject('IDENTITY_PROOF_MISMATCH', '隔离证明中的执行者或主控身份与当前核验身份不一致，拒绝接收');
  }

  // 公开摘要仅用于一致性检查，来源由进程内一次性凭证核验。
  const recomputedProofSha = sha256Json({
    verified: proof.verified,
    enforced: proof.enforced,
    backend: proof.backend,
    platform: proof.platform,
    self_probe_checks: proof.self_probe_checks,
    manifest_sha256: proof.manifest_sha256,
    executor_model: proof.executor_model,
    executor_harness: proof.executor_harness,
    controller_model: proof.controller_model,
    controller_harness: proof.controller_harness,
    executed_at: proof.executed_at,
  });
  if (proof.proof_sha256 !== recomputedProofSha) {
    reject('ISOLATION_PROOF_TAMPERED', '隔离证明摘要校验失败，疑似回执被篡改，拒绝接收');
  }

  consumeLaunchReceipt(executionReceipt);

  // 4. 实时复核原件输入指纹，确认原件丝毫未改
  const origBefore = executionReceipt.original_inputs_fingerprints?.before;
  if (!origBefore || typeof origBefore !== 'object' || executionReceipt.original_inputs_fingerprints?.unchanged !== true) {
    reject('MISSING_INPUT_FINGERPRINTS', '回执缺少原件前后指纹记录，拒绝接收');
  }
  const currentInputs = {};
  for (const inp of frozen.readable_inputs) {
    const currentHash = sha256RegularFile(inp.source_path);
    currentInputs[inp.mount_name] = currentHash;
    if (currentHash !== origBefore[inp.mount_name]) {
      reject('ORIGINAL_INPUT_MODIFIED', `原件 ${inp.mount_name} 当前指纹与执行前不符，拒绝接收`, {
        mount_name: inp.mount_name,
      });
    }
  }

  // 5. 严格扫描输出目录（拦截符号链接、硬链接、越界路径、工作台/Skill 夹带）
  const { realRoot: outputRealRoot, files: actualFiles } = scanOutputDirectoryStrict(frozen.writable_output_dir);

  // 读取或校验交付清单
  let deliveryManifest = explicitDeliveryManifest;
  if (!deliveryManifest) {
    const manifestEntry = actualFiles.get(DELIVERY_MANIFEST_FILENAME);
    if (!manifestEntry) {
      reject('MISSING_DELIVERY_MANIFEST', `输出目录缺少 ${DELIVERY_MANIFEST_FILENAME}，拒绝接收`);
    }
    try {
      deliveryManifest = JSON.parse(readFileSync(manifestEntry.absPath, 'utf8'));
    } catch (err) {
      reject('INVALID_DELIVERY_MANIFEST', `无法解析交付清单：${err.message}`);
    }
  }
  if (!deliveryManifest || typeof deliveryManifest !== 'object' || Array.isArray(deliveryManifest)) {
    reject('INVALID_DELIVERY_MANIFEST', '交付清单必须是 JSON 对象');
  }

  // 禁止受限执行者自验通过
  if (
    deliveryManifest.self_approved === true ||
    deliveryManifest.approved === true ||
    deliveryManifest.final_verdict === 'pass'
  ) {
    reject('SELF_APPROVAL_FORBIDDEN', '交付清单含受限执行者自验通过标记，违反独立核验红线，拒绝接收');
  }

  // 校验任务编号、清单指纹与锁定规格未被篡改
  if (deliveryManifest.task_id !== frozen.task_id || deliveryManifest.manifest_sha256 !== validated.manifest_sha256) {
    reject('DELIVERY_MANIFEST_MISMATCH', '交付清单 task_id 或 manifest_sha256 与原任务不符，拒绝接收');
  }
  if (!deliveryManifest.locked_spec || canonicalJson(deliveryManifest.locked_spec) !== canonicalJson(frozen.locked_spec)) {
    reject('LOCKED_SPEC_TAMPERED', '交付清单试图变更已锁定的需求/路线/流程/模型/预算/标准，拒绝接收');
  }

  // SC5：必须明确列出验证结果、未完成事项、风险与范围外发现
  for (const requiredList of ['artifacts', 'verification_results', 'unfinished_items', 'risks', 'out_of_scope_findings']) {
    if (!Array.isArray(deliveryManifest[requiredList])) {
      reject('INCOMPLETE_DELIVERY_REPORT', `交付报告缺少必需字段数组：${requiredList}`, { field: requiredList });
    }
  }

  // 核对声明产物与实际文件集合（严禁夹带未声明文件或非法变体）
  const declaredDeliverablesByPath = new Map(frozen.deliverables.map((d) => [d.path, d]));
  const declaredArtifactMap = new Map();
  for (let i = 0; i < deliveryManifest.artifacts.length; i += 1) {
    const item = deliveryManifest.artifacts[i];
    if (!item || typeof item !== 'object') {
      reject('INVALID_DELIVERY_ARTIFACT', `delivery.artifacts[${i}] 必须是对象`);
    }
    const rel = assertSafeRelativePath(item.path, `delivery.artifacts[${i}].path`);
    if (matchesForbiddenArtifactPath(rel)) {
      reject('FORBIDDEN_ARTIFACT_TARGET', `交付产物命中禁止路径：${rel}`, { path: rel });
    }
    if (declaredArtifactMap.has(rel)) {
      reject('DUPLICATE_DELIVERY_ARTIFACT', `交付产物路径重复：${rel}`, { path: rel });
    }
    const isPrimary = declaredDeliverablesByPath.has(rel);
    const isVariant = !isPrimary && typeof item.variant_of === 'string' && declaredDeliverablesByPath.has(item.variant_of);
    if (!isPrimary && !isVariant) {
      reject('UNDECLARED_DELIVERABLE', `产物 ${rel} 不属于原任务交付物，且不是已声明交付物的合法多版另存，拒绝接收`, {
        path: rel,
      });
    }
    if (isVariant && !frozen.creative_freedom.allow_variant_saves) {
      reject('VARIANTS_NOT_ALLOWED', `原任务未允许另存多版变体：${rel}`, { path: rel });
    }
    const actual = actualFiles.get(rel);
    if (!actual) {
      reject('ARTIFACT_FILE_MISSING', `交付清单声明了产物 ${rel}，但输出目录中不存在`, { path: rel });
    }
    if (typeof item.sha256 === 'string' && item.sha256.trim() && item.sha256.trim().toLowerCase() !== actual.sha256) {
      reject('ARTIFACT_HASH_MISMATCH', `产物 ${rel} 实际 SHA-256 与交付清单声明不符`, { path: rel });
    }
    declaredArtifactMap.set(rel, {
      path: rel,
      role: isPrimary ? 'deliverable' : 'variant',
      ...(isVariant ? { variant_of: item.variant_of } : {}),
      size: actual.size,
      sha256: actual.sha256,
      absPath: actual.absPath,
    });
  }

  // 检查输出目录里是否存在任何未声明的夹带文件
  const smuggled = [];
  for (const rel of actualFiles.keys()) {
    if (rel === DELIVERY_MANIFEST_FILENAME) continue;
    if (!declaredArtifactMap.has(rel)) smuggled.push(rel);
  }
  if (smuggled.length > 0) {
    reject('SMUGGLED_FILE', `输出目录存在未声明的夹带文件，拒绝接收：${smuggled.join(', ')}`, {
      smuggled_files: smuggled,
    });
  }

  // 检查全部必需交付物是否齐备
  const missingDeliverables = frozen.deliverables
    .filter((d) => d.required !== false && !declaredArtifactMap.has(d.path))
    .map((d) => d.path);
  if (missingDeliverables.length > 0) {
    reject('MISSING_DELIVERABLE', `缺少必需交付物：${missingDeliverables.join(', ')}`, {
      missing: missingDeliverables,
    });
  }

  // 6. 核对独立主控按原验收标准给出的评审结论
  if (!review || typeof review !== 'object' || Array.isArray(review)) {
    reject('MISSING_CONTROLLER_REVIEW', '缺少独立主控复核结论（review），拒绝接收');
  }
  if (review.decision !== 'approve' && review.decision !== 'reject') {
    reject('INVALID_REVIEW_DECISION', '独立主控评审 decision 必须为 approve 或 reject');
  }
  if (!review.criteria_verdicts || typeof review.criteria_verdicts !== 'object') {
    reject('MISSING_CRITERIA_VERDICTS', '独立主控评审缺少逐条验收标准核验结果（criteria_verdicts）');
  }
  const failedCriteria = [];
  for (const ac of frozen.acceptance_criteria) {
    const v = review.criteria_verdicts[ac.id];
    if (v !== 'pass') failedCriteria.push({ id: ac.id, verdict: v ?? 'missing' });
  }

  const actualDiff = [...declaredArtifactMap.values()].map(({ path, role, variant_of, size, sha256 }) => ({
    path,
    role,
    ...(variant_of ? { variant_of } : {}),
    size,
    sha256,
  }));

  if (review.decision === 'reject' || failedCriteria.length > 0) {
    return {
      ok: false,
      decision: 'rejected',
      reason:
        review.decision === 'reject'
          ? review.notes || '独立主控拒绝接收本次交付'
          : `存在未通过的验收标准：${failedCriteria.map((c) => `${c.id}=${c.verdict}`).join(', ')}`,
      failed_criteria: failedCriteria,
      task_id: frozen.task_id,
      manifest_sha256: validated.manifest_sha256,
      controller,
      executor,
      actual_diff: actualDiff,
      verification_results: deliveryManifest.verification_results,
      unfinished_items: deliveryManifest.unfinished_items,
      risks: deliveryManifest.risks,
      out_of_scope_findings: deliveryManifest.out_of_scope_findings,
      imported_artifacts: [],
      skipped_artifacts: actualDiff.map((a) => a.path),
    };
  }

  // 7. 选择性导入批准的产物（SC5：只导入批准的产物，未批准多版与杂项绝不导入）
  const approvedList = Array.isArray(review.approved_artifacts) ? review.approved_artifacts : [];
  if (approvedList.length === 0) {
    reject('NO_APPROVED_ARTIFACTS', '独立主控批准接收时必须显式列出 approved_artifacts 子集');
  }
  const approvedSet = new Set();
  for (const rawPath of approvedList) {
    const rel = assertSafeRelativePath(rawPath, 'review.approved_artifacts');
    if (!declaredArtifactMap.has(rel)) {
      reject('APPROVED_ARTIFACT_UNKNOWN', `批准导入的产物不在已核验交付集合内：${rel}`, { path: rel });
    }
    approvedSet.add(rel);
  }

  const importedArtifacts = [];
  if (importTargetDir) {
    const targetAbs = resolve(importTargetDir);
    if (existsSync(targetAbs)) {
      const st = lstatSync(targetAbs);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        reject('IMPORT_TARGET_UNSAFE', 'importTargetDir 不能是符号链接或普通文件');
      }
    }
    if (hasSymlinkComponent(targetAbs, dirname(targetAbs))) {
      reject('IMPORT_TARGET_UNSAFE', 'importTargetDir 末级含符号链接');
    }
    if (pathsOverlap(targetAbs, outputRealRoot)) {
      reject('IMPORT_TARGET_OVERLAP', 'importTargetDir 不能与隔离输出目录重叠');
    }
    const forbidden = [...extraProtectedPaths, ...frozen.forbidden_targets.explicit_paths];
    if (blockedControllerTransfer(targetAbs, validated.protected_paths, homeDir, forbidden)) {
      reject('IMPORT_TARGET_FORBIDDEN', '导入目标与受保护目录重叠');
    }
    for (const inp of frozen.readable_inputs) {
      if (pathsOverlap(targetAbs, inp.source_path)) {
        reject('IMPORT_TARGET_OVERLAPS_INPUT', 'importTargetDir 不能覆盖可读原件输入');
      }
    }
    mkdirSync(targetAbs, { recursive: true });
    const targetReal = realpathSync(targetAbs);

    for (const rel of [...approvedSet].sort()) {
      const artifact = declaredArtifactMap.get(rel);
      const dest = join(targetReal, rel);
      if (!isWithinDir(dest, targetReal, false)) {
        reject('IMPORT_PATH_ESCAPE', `导入目标越界：${rel}`);
      }
      if (blockedControllerTransfer(dest, validated.protected_paths, homeDir, forbidden)) {
        reject('IMPORT_TARGET_FORBIDDEN', '导入文件位于受保护目录');
      }
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(artifact.absPath, dest);
      const copiedHash = sha256RegularFile(dest);
      if (copiedHash !== artifact.sha256) {
        reject('IMPORT_HASH_MISMATCH', `导入后校验失败（SHA-256 不一致）：${rel}`);
      }
      importedArtifacts.push({
        path: rel,
        role: artifact.role,
        size: artifact.size,
        sha256: copiedHash,
      });
    }
  } else {
    for (const rel of [...approvedSet].sort()) {
      const artifact = declaredArtifactMap.get(rel);
      importedArtifacts.push({
        path: rel,
        role: artifact.role,
        size: artifact.size,
        sha256: artifact.sha256,
        staged_only: true,
      });
    }
  }

  const skippedArtifacts = actualDiff.filter((a) => !approvedSet.has(a.path)).map((a) => a.path);

  return {
    ok: true,
    decision: 'approved',
    task_id: frozen.task_id,
    manifest_sha256: validated.manifest_sha256,
    controller,
    executor,
    original_inputs_verified: currentInputs,
    isolation_backend: proof.backend,
    actual_diff: actualDiff,
    verification_results: deliveryManifest.verification_results,
    unfinished_items: deliveryManifest.unfinished_items,
    risks: deliveryManifest.risks,
    out_of_scope_findings: deliveryManifest.out_of_scope_findings,
    imported_artifacts: importedArtifacts,
    skipped_artifacts: skippedArtifacts,
  };
}
