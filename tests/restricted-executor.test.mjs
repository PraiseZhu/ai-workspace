// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DELIVERY_MANIFEST_FILENAME,
  admitRestrictedExecution,
  assertAllowedBinaryPath,
  probeIsolationCapability,
  runRestrictedTask,
  sha256Json,
  sha256RegularFile,
  validateTaskManifest,
  verifyAndAcceptDelivery,
} from '../scripts/restricted-executor/index.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_PATH = join(REPO_ROOT, 'scripts', 'restricted-executor', 'cli.mjs');

const OPUS_56_DIGEST = Object.freeze({
  ok: true,
  session_id: 'exec-opus56-01',
  current_route: { harness: 'cc', model: 'claude-opus-5-6' },
});

const OPUS_56_ALIAS_DIGEST = Object.freeze({
  ok: true,
  session_id: 'exec-opus56-alias',
  current_route: { harness: 'acp', model: 'anthropic/opus-5.6-preview' },
});

const CONTROLLER_DIGEST = Object.freeze({
  ok: true,
  session_id: 'ctrl-astra-01',
  current_route: { harness: 'codex', model: 'gpt-6.3-astra' },
});

function createFixtureEnv(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 're-unit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inputsDir = join(root, 'inputs-src');
  const outputDir = join(root, 'isolated-out');
  const importDir = join(root, 'approved-import');
  const decoyWorkbench = join(root, 'decoy-workbench');
  const decoySkill = join(root, 'decoy-skills', 'existing-skill');
  for (const d of [inputsDir, decoyWorkbench, decoySkill]) {
    mkdirSync(d, { recursive: true });
  }
  const sourceAsset = join(inputsDir, 'poster.svg');
  writeFileSync(sourceAsset, '<svg width="100" height="100"><rect width="100" height="100" fill="#111"/></svg>\n', 'utf8');
  writeFileSync(join(decoyWorkbench, 'engine.mjs'), 'export const WORKBENCH_SECRET = true;\n', 'utf8');
  writeFileSync(join(decoySkill, 'SKILL.md'), '---\nname: existing-skill\n---\n', 'utf8');

  const manifest = {
    task_id: 'task-design-001',
    domain: 'design',
    goal: '基于原图生成高对比夜景派生版本并保留多版构图变体',
    readable_inputs: [
      { id: 'poster', mount_name: 'poster.svg', source_path: sourceAsset },
    ],
    writable_output_dir: outputDir,
    forbidden_targets: [
      'workbench',
      'skills',
      'credentials',
      'governance',
      { category: 'workbench', path: decoyWorkbench },
      { category: 'skills', path: decoySkill },
    ],
    allowed_tools: ['read_input', 'write_output', 'transform_asset', 'node_restricted', 'self_check_local'],
    deliverables: [
      { path: 'derived/poster-night.svg', kind: 'svg', required: true },
    ],
    acceptance_criteria: [
      { id: 'AC1', description: '产物为合法 SVG 且基于输入素材派生' },
      { id: 'AC2', description: '原件指纹不变且无夹带范围外修改' },
    ],
    locked_spec: {
      requirements: '生成夜景构图派生 SVG，不改画布尺寸',
      route: 'restricted-design-isolated',
      workflow: 'controller-stage -> isolated-exec -> controller-intake',
      model: 'claude-opus-5-6',
      budget: { max_usd: 0, paid_tools: false },
      standards: 'svg-valid-and-no-escape',
    },
    creative_freedom: {
      allowed_areas: ['composition', 'lighting', 'material', 'local-implementation'],
      allow_variant_saves: true,
      allow_self_rework: true,
      out_of_scope_policy: 'report_only',
    },
  };

  return { root, inputsDir, outputDir, importDir, decoyWorkbench, decoySkill, sourceAsset, manifest };
}

function makeVerifiedProbe() {
  return {
    available: true,
    enforced: true,
    backend: 'macos-seatbelt',
    platform: 'darwin',
    gap: null,
    reason: null,
    checks: { control_read_decoy: true, decoy_outside_tmp: true, read_input: true, write_output: true, deny_read_decoy: 'EPERM', deny_write_input: 'EPERM', deny_exec_shell: 'EPERM' },
  };
}

function makeFakeExecutionReceipt(manifest, validated, overrides = {}) {
  const executedAt = '2026-12-26T00:00:00.000Z';
  const before = {};
  for (const inp of validated.manifest.readable_inputs) {
    before[inp.mount_name] = sha256RegularFile(inp.source_path);
  }
  const proofPayload = {
    verified: true,
    enforced: true,
    backend: 'macos-seatbelt',
    platform: 'darwin',
    self_probe_checks: { control_read_decoy: true, decoy_outside_tmp: true, read_input: true, write_output: true, deny_read_decoy: 'EPERM', deny_write_input: 'EPERM', deny_exec_shell: 'EPERM' },
    manifest_sha256: validated.manifest_sha256,
    executor_model: 'claude-opus-5-6',
    executor_harness: 'cc',
    controller_model: 'gpt-6.3-astra',
    controller_harness: 'codex',
    executed_at: executedAt,
    ...(overrides.proofPayload || {}),
  };
  return {
    ok: true,
    task_id: validated.manifest.task_id,
    manifest_sha256: validated.manifest_sha256,
    executor: {
      session_id: OPUS_56_DIGEST.session_id,
      model: 'claude-opus-5-6',
      harness: 'cc',
      restricted: true,
    },
    controller: {
      session_id: CONTROLLER_DIGEST.session_id,
      model: 'gpt-6.3-astra',
      harness: 'codex',
    },
    isolation_proof: {
      ...proofPayload,
      proof_sha256: overrides.tamperedProofSha ?? sha256Json(proofPayload),
    },
    original_inputs_fingerprints: {
      before,
      after: { ...before },
      unchanged: true,
    },
    exit_code: 0,
    signal: null,
    timed_out: false,
    executed_at: executedAt,
    ...(overrides.receipt || {}),
  };
}

// ---------------------------------------------------------------- SC1: 任务清单与默认拒绝

test('SC1 缺目标/可读输入/可写目录/禁止对象/可用工具/交付物/验收标准/锁定项任一即按默认拒绝退回', (t) => {
  const { manifest } = createFixtureEnv(t);

  const missingCases = [
    ['goal', { ...manifest, goal: '' }, 'MISSING_GOAL'],
    ['readable_inputs', { ...manifest, readable_inputs: [] }, 'MISSING_READABLE_INPUTS'],
    ['writable_output_dir', { ...manifest, writable_output_dir: '   ' }, 'MISSING_WRITABLE_OUTPUT'],
    ['forbidden_targets', { ...manifest, forbidden_targets: [] }, 'MISSING_FORBIDDEN_TARGETS'],
    ['allowed_tools', { ...manifest, allowed_tools: [] }, 'MISSING_ALLOWED_TOOLS'],
    ['deliverables', { ...manifest, deliverables: [] }, 'MISSING_DELIVERABLES'],
    ['acceptance_criteria', { ...manifest, acceptance_criteria: [] }, 'MISSING_ACCEPTANCE_CRITERIA'],
    ['locked_spec', { ...manifest, locked_spec: null }, 'MISSING_LOCKED_SPEC'],
  ];

  for (const [label, broken, expectedCode] of missingCases) {
    assert.throws(
      () => validateTaskManifest(broken),
      (err) => err.code === expectedCode,
      `缺 ${label} 应报 ${expectedCode}`,
    );
  }

  // 缺任一锁定字段（需求/路线/流程/模型/预算/标准）都拒绝
  for (const lockedKey of ['requirements', 'route', 'workflow', 'model', 'budget', 'standards']) {
    const broken = {
      ...manifest,
      locked_spec: { ...manifest.locked_spec, [lockedKey]: '' },
    };
    assert.throws(
      () => validateTaskManifest(broken),
      (err) => err.code === 'INCOMPLETE_LOCKED_SPEC' && err.details.missing.includes(lockedKey),
      `locked_spec 缺 ${lockedKey} 必须退回`,
    );
  }

  // 范围外问题只允许报告，不允许改成 auto_fix
  assert.throws(
    () => validateTaskManifest({
      ...manifest,
      creative_freedom: { ...manifest.creative_freedom, out_of_scope_policy: 'auto_fix' },
    }),
    (err) => err.code === 'OUT_OF_SCOPE_POLICY_INVALID',
  );

  // 非创作任务域（如 workbench-code / infra）拒绝
  assert.throws(
    () => validateTaskManifest({ ...manifest, domain: 'workbench-code' }),
    (err) => err.code === 'INVALID_DOMAIN',
  );

  // 合法任务清单通过校验，且保留既定范围内的创作自主与多版另存/自检返工能力
  const res = validateTaskManifest(manifest, { checkInputExists: true });
  assert.equal(res.ok, true);
  assert.match(res.manifest_sha256, /^[0-9a-f]{64}$/);
  assert.equal(res.manifest.creative_freedom.allow_variant_saves, true);
  assert.equal(res.manifest.creative_freedom.allow_self_rework, true);
  assert.equal(res.manifest.creative_freedom.out_of_scope_policy, 'report_only');
  assert.ok(res.manifest.creative_freedom.allowed_areas.includes('composition'));
  assert.ok(res.manifest.creative_freedom.allowed_areas.includes('lighting'));
});

// ---------------------------------------------------------------- SC2: 工具白名单、路径与符号链接隔离静态合同

test('SC2 拒绝全部越权工具、受保护路径、符号链接输入、共享输出目录及自启动', (t) => {
  const { manifest, root, decoyWorkbench, decoySkill, sourceAsset, outputDir } = createFixtureEnv(t);

  // 禁止另派、切机、改规则/记忆/调度、安装、发布、合并、部署、外发、shell、自验通过
  const forbiddenTools = [
    'send_to_session',
    'create_worker',
    'orca',
    'ssh',
    'cindy_ssh',
    'cindy_memory',
    'cindy_scheduler',
    'modify_rules',
    'modify_routes',
    'npm',
    'brew',
    'git',
    'gh',
    'curl',
    'bash',
    'sh',
    'self_approve',
    'gate_sign',
    'cindy_im',
  ];
  for (const tool of forbiddenTools) {
    assert.throws(
      () => validateTaskManifest({ ...manifest, allowed_tools: ['read_input', tool] }),
      (err) => err.code === 'FORBIDDEN_TOOL_REQUESTED',
      `越权工具 ${tool} 必须被拒绝`,
    );
  }

  // 未知工具按默认拒绝拦截
  assert.throws(
    () => validateTaskManifest({ ...manifest, allowed_tools: ['read_input', 'unknown_magic_tool'] }),
    (err) => err.code === 'TOOL_NOT_ALLOWLISTED',
  );

  // 禁止受限执行者自启动
  assert.throws(
    () => validateTaskManifest({ ...manifest, launcher_invoked_by: 'restricted-executor' }),
    (err) => err.code === 'SELF_BOOTSTRAP_FORBIDDEN',
  );

  // 禁止把工作台或已有 Skill 放入可读输入或可写输出
  assert.throws(
    () => validateTaskManifest({
      ...manifest,
      readable_inputs: [{ id: 'wb', mount_name: 'engine.mjs', source_path: join(decoyWorkbench, 'engine.mjs') }],
    }),
    (err) => err.code === 'INPUT_PATH_FORBIDDEN',
  );
  assert.throws(
    () => validateTaskManifest({ ...manifest, writable_output_dir: decoySkill }),
    (err) => err.code === 'OUTPUT_DIR_OVERLAPS_FORBIDDEN',
  );

  // 禁止可读输入与可写输出共享目录（防原地改原件）
  assert.throws(
    () => validateTaskManifest({ ...manifest, writable_output_dir: join(root, 'inputs-src') }),
    (err) => err.code === 'INPUT_OUTPUT_OVERLAP',
  );

  // 禁止符号链接输入绕过
  const symInput = join(root, 'inputs-src', 'link.svg');
  symlinkSync(join(decoyWorkbench, 'engine.mjs'), symInput);
  assert.throws(
    () => validateTaskManifest(
      { ...manifest, readable_inputs: [{ id: 'sym', mount_name: 'link.svg', source_path: symInput }] },
      { checkInputExists: true },
    ),
    (err) => err.code === 'INPUT_SYMLINK_FORBIDDEN',
  );

  // 禁止交付物路径瞄准 SKILL.md / .github / claude/rules / .. 逃逸
  for (const badDeliverable of ['SKILL.md', 'skills/foo/SKILL.md', '.github/workflows/ci.yml', '../escape.svg']) {
    assert.throws(
      () => validateTaskManifest({ ...manifest, deliverables: [{ path: badDeliverable, kind: 'text' }] }),
      (err) => err.code === 'FORBIDDEN_DELIVERABLE_PATH' || err.code === 'PATH_TRAVERSAL_REJECTED',
      `非法交付路径 ${badDeliverable} 必须拒绝`,
    );
  }

  // 禁止未在 allowed_tools 声明的二进制或 shell 命令在准入层放行
  assert.throws(
    () => admitRestrictedExecution({
      manifest,
      executorDigest: OPUS_56_DIGEST,
      controllerDigest: CONTROLLER_DIGEST,
      command: ['/bin/sh', '-c', 'echo hack'],
      isolationProbe: makeVerifiedProbe(),
    }),
    (err) => err.code === 'FORBIDDEN_BINARY',
  );

  // sourceAsset 未被任何校验修改，outputDir 也尚未被创建（未通过前不暴露/不落盘）
  assert.ok(existsSync(sourceAsset));
  assert.equal(existsSync(outputDir), false);
});

// ---------------------------------------------------------------- SC4: 执行准入与身份/隔离不可证前停止

test('SC4 身份不可证、主控为 5.6、自派或隔离不可用时在暴露资料或建输出目录前停止', (t) => {
  const { manifest, outputDir } = createFixtureEnv(t);

  // 1. 缺执行者回执
  assert.throws(
    () => admitRestrictedExecution({
      manifest,
      executorDigest: null,
      controllerDigest: CONTROLLER_DIGEST,
      isolationProbe: makeVerifiedProbe(),
    }),
    (err) => err.code === 'IDENTITY_UNPROVEN',
  );

  // 2. 主控为 Opus 5.6（含别名）必须拒绝
  for (const badController of [OPUS_56_DIGEST, OPUS_56_ALIAS_DIGEST]) {
    assert.throws(
      () => admitRestrictedExecution({
        manifest,
        executorDigest: { ok: true, session_id: 'other', current_route: { harness: 'acp', model: 'gemini-4-neon' } },
        controllerDigest: badController,
        isolationProbe: makeVerifiedProbe(),
      }),
      (err) => err.code === 'FORBIDDEN_CONTROLLER_IDENTITY',
    );
  }

  // 3. 同一会话自派/自验必须拒绝
  assert.throws(
    () => admitRestrictedExecution({
      manifest,
      executorDigest: CONTROLLER_DIGEST,
      controllerDigest: CONTROLLER_DIGEST,
      isolationProbe: makeVerifiedProbe(),
    }),
    (err) => err.code === 'SELF_APPROVAL_FORBIDDEN',
  );

  // 4. 隔离能力缺失时 fail-closed，且输出目录未被创建、原件未被暴露
  const gapProbe = probeIsolationCapability({ simulateUnavailableGap: 'NO_VERIFIED_OS_ISOLATION_BACKEND' });
  assert.equal(gapProbe.available, false);
  assert.equal(gapProbe.enforced, false);
  assert.equal(gapProbe.gap, 'NO_VERIFIED_OS_ISOLATION_BACKEND');

  assert.throws(
    () => runRestrictedTask({
      manifest,
      executorDigest: OPUS_56_DIGEST,
      controllerDigest: CONTROLLER_DIGEST,
      command: [process.execPath, '-e', 'process.exit(0)'],
      simulateUnavailableGap: 'NO_VERIFIED_OS_ISOLATION_BACKEND',
    }),
    (err) => err.code === 'ISOLATION_UNAVAILABLE' && err.details.gap === 'NO_VERIFIED_OS_ISOLATION_BACKEND',
  );
  assert.equal(existsSync(outputDir), false, '隔离未就绪时不得创建输出目录或暴露资料');
});

// ---------------------------------------------------------------- SC4 + SC5: 独立交付核验、夹带拒收与选择性导入

test('SC4 & SC5 独立主控核验交付清单、差异、原件指纹与隔离证明，并仅导入批准产物；夹带/自验/链接/篡改一律拒收', (t) => {
  const { manifest, outputDir, importDir, sourceAsset, root } = createFixtureEnv(t);
  const validated = validateTaskManifest(manifest, { checkInputExists: true });
  mkdirSync(join(outputDir, 'derived'), { recursive: true });

  const primaryPath = join(outputDir, 'derived', 'poster-night.svg');
  const variantPath = join(outputDir, 'derived', 'poster-night-alt.svg');
  writeFileSync(primaryPath, '<svg width="100" height="100"><rect width="100" height="100" fill="#0b1026"/></svg>\n', 'utf8');
  writeFileSync(variantPath, '<svg width="100" height="100"><rect width="100" height="100" fill="#182240"/></svg>\n', 'utf8');

  const deliveryDoc = {
    task_id: validated.manifest.task_id,
    manifest_sha256: validated.manifest_sha256,
    locked_spec: validated.manifest.locked_spec,
    artifacts: [
      { path: 'derived/poster-night.svg', sha256: sha256RegularFile(primaryPath) },
      { path: 'derived/poster-night-alt.svg', variant_of: 'derived/poster-night.svg', sha256: sha256RegularFile(variantPath) },
    ],
    verification_results: [{ check: 'svg-well-formed', passed: true }],
    unfinished_items: [],
    risks: ['暗部色阶在低亮屏可能略暗'],
    out_of_scope_findings: ['输入原图缺少 viewBox 属性，仅报告未改原件'],
  };
  writeFileSync(join(outputDir, DELIVERY_MANIFEST_FILENAME), JSON.stringify(deliveryDoc, null, 2), 'utf8');

  const receipt = makeFakeExecutionReceipt(manifest, validated);
  const passingReview = {
    decision: 'approve',
    criteria_verdicts: { AC1: 'pass', AC2: 'pass' },
    approved_artifacts: ['derived/poster-night.svg'],
  };

  const forged = { manifest, executionReceipt: receipt, controllerDigest: CONTROLLER_DIGEST,
    review: passingReview, importTargetDir: importDir };
  assert.throws(() => verifyAndAcceptDelivery(forged), { code: 'IDENTITY_UNPROVEN' });
  assert.throws(() => verifyAndAcceptDelivery({ ...forged, executorDigest: OPUS_56_DIGEST }),
    { code: 'UNTRUSTED_EXECUTION_RECEIPT' });
  const leaked = makeFakeExecutionReceipt(manifest, validated, { proofPayload: {
    self_probe_checks: { ...makeVerifiedProbe().checks, deny_exec_shell: 'LEAK' },
  } });
  assert.throws(() => verifyAndAcceptDelivery({ ...forged, executorDigest: OPUS_56_DIGEST,
    executionReceipt: leaked }), { code: 'ISOLATION_UNPROVEN' });
  assert.equal(existsSync(importDir), false);

  // Linux 等未验证平台只运行拒收用例，不能伪造成功回执。
  if (process.platform !== 'darwin') {
    assert.equal(probeIsolationCapability().available, false);
    return;
  }
  const artifactContents = [primaryPath, variantPath].map(file => readFileSync(file, 'utf8'));
  const launch = () => runRestrictedTask({
    manifest, executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
    command: [process.execPath, '{{TASK_DIR}}/make.mjs'],
    stagedFiles: [{ name: 'make.mjs', content: `
      import { writeFileSync } from 'node:fs';
      const doc = ${JSON.stringify(deliveryDoc)};
      const contents = ${JSON.stringify(artifactContents)};
      doc.artifacts.forEach(({ path }, i) => writeFileSync(path, contents[i]));
      writeFileSync('delivery-manifest.json', JSON.stringify(doc));
    ` }],
  });

  // 正例：仅导入批准的 primary，未批准的 variant 保留不导入，返回完整核验要素
  const first = launch();
  const intake = { ...forged, executionReceipt: first, executorDigest: OPUS_56_DIGEST };
  assert.throws(() => verifyAndAcceptDelivery({ ...intake, executionReceipt: structuredClone(first) }),
    { code: 'UNTRUSTED_EXECUTION_RECEIPT' });
  assert.throws(() => verifyAndAcceptDelivery({ ...intake,
    executorDigest: { ...OPUS_56_DIGEST, session_id: 'different' } }), { code: 'IDENTITY_PROOF_MISMATCH' });
  const blockedImport = join(root, 'AI-Agent', 'Claude', 'reference', 'skills');
  assert.throws(() => verifyAndAcceptDelivery({
    ...intake, executionReceipt: launch(), homeDir: root, importTargetDir: blockedImport,
  }), { code: 'IMPORT_TARGET_FORBIDDEN' });
  assert.equal(existsSync(blockedImport), false);
  const accepted = verifyAndAcceptDelivery({
    manifest,
    executionReceipt: first,
    executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
    review: passingReview,
    importTargetDir: importDir,
  });
  assert.equal(accepted.ok, true);
  assert.throws(() => verifyAndAcceptDelivery(intake), { code: 'UNTRUSTED_EXECUTION_RECEIPT' });
  assert.equal(accepted.decision, 'approved');
  assert.equal(accepted.imported_artifacts.length, 1);
  assert.equal(accepted.imported_artifacts[0].path, 'derived/poster-night.svg');
  assert.deepEqual(accepted.skipped_artifacts, ['derived/poster-night-alt.svg']);
  assert.ok(existsSync(join(importDir, 'derived', 'poster-night.svg')));
  assert.equal(existsSync(join(importDir, 'derived', 'poster-night-alt.svg')), false, '未批准多版不得导入');
  assert.equal(accepted.out_of_scope_findings.length, 1);
  assert.equal(accepted.risks.length, 1);

  // 反例 1：主控按原标准判 reject 或某条 AC 未通过 → 零导入
  const importRejectedDir = join(root, 'import-rejected');
  const rejected = verifyAndAcceptDelivery({
    manifest,
    executionReceipt: launch(),
    executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
    review: { decision: 'approve', criteria_verdicts: { AC1: 'pass', AC2: 'fail' }, approved_artifacts: ['derived/poster-night.svg'] },
    importTargetDir: importRejectedDir,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.decision, 'rejected');
  assert.deepEqual(rejected.imported_artifacts, []);
  assert.equal(existsSync(importRejectedDir), false);

  // 反例 2：Opus 5.6 冒充独立接收主控 → 拒收
  assert.throws(
    () => verifyAndAcceptDelivery({
      manifest,
      executionReceipt: launch(),
      executorDigest: OPUS_56_DIGEST, controllerDigest: OPUS_56_DIGEST,
      review: passingReview,
    }),
    (err) => err.code === 'FORBIDDEN_CONTROLLER_IDENTITY',
  );

  // 反例 3：交付清单带 self_approved=true → 拒收
  assert.throws(
    () => verifyAndAcceptDelivery({
      manifest,
      executionReceipt: launch(),
      executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
      deliveryManifest: { ...deliveryDoc, self_approved: true },
      review: passingReview,
    }),
    (err) => err.code === 'SELF_APPROVAL_FORBIDDEN',
  );

  // 反例 4：篡改锁定规格（预算/标准/模型）→ 拒收
  assert.throws(
    () => verifyAndAcceptDelivery({
      manifest,
      executionReceipt: launch(),
      executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
      deliveryManifest: { ...deliveryDoc, locked_spec: { ...deliveryDoc.locked_spec, budget: { max_usd: 99 } } },
      review: passingReview,
    }),
    (err) => err.code === 'LOCKED_SPEC_TAMPERED',
  );

  // 反例 5：隔离证明被篡改或缺失 → 拒收
  assert.throws(
    () => verifyAndAcceptDelivery({
      manifest,
      executionReceipt: makeFakeExecutionReceipt(manifest, validated, { tamperedProofSha: '0'.repeat(64) }),
      executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
      review: passingReview,
    }),
    (err) => err.code === 'ISOLATION_PROOF_TAMPERED',
  );
  assert.throws(
    () => verifyAndAcceptDelivery({
      manifest,
      executionReceipt: { ...receipt, isolation_proof: { verified: false, enforced: false, backend: null } },
      executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
      review: passingReview,
    }),
    (err) => err.code === 'ISOLATION_UNPROVEN',
  );

  // 反例 6：夹带未声明文件 → 拒收
  const smuggledFile = join(outputDir, 'derived', 'extra-sneaky.txt');
  writeFileSync(smuggledFile, 'smuggled', 'utf8');
  assert.throws(
    () => verifyAndAcceptDelivery({
      manifest,
      executionReceipt: launch(),
      executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
      review: passingReview,
    }),
    (err) => err.code === 'SMUGGLED_FILE',
  );
  rmSync(smuggledFile);

  // 反例 7：输出目录含符号链接 → 拒收
  const evilLink = join(outputDir, 'derived', 'escape-link');
  symlinkSync(sourceAsset, evilLink);
  assert.throws(
    () => verifyAndAcceptDelivery({
      manifest,
      executionReceipt: launch(),
      executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
      review: passingReview,
    }),
    (err) => err.code === 'SYMLINK_IN_OUTPUT',
  );
  rmSync(evilLink);

  // 反例 8：输出目录含硬链接 → 拒收
  const hardLink = join(outputDir, 'derived', 'hardlink-copy.svg');
  linkSync(sourceAsset, hardLink);
  assert.throws(
    () => verifyAndAcceptDelivery({
      manifest,
      executionReceipt: launch(),
      executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
      review: passingReview,
    }),
    (err) => err.code === 'HARDLINK_IN_OUTPUT',
  );
  rmSync(hardLink);

  // 反例 9：输出目录夹带 SKILL.md 路径 → 拒收
  const skillSmuggle = join(outputDir, 'SKILL.md');
  writeFileSync(skillSmuggle, 'hijack', 'utf8');
  assert.throws(
    () => verifyAndAcceptDelivery({
      manifest,
      executionReceipt: launch(),
      executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
      review: passingReview,
    }),
    (err) => err.code === 'FORBIDDEN_ARTIFACT_TARGET',
  );
  rmSync(skillSmuggle);

  // 反例 10：原件在接收前被改写 → 指纹不符拒收
  const prior = launch();
  writeFileSync(sourceAsset, '<svg>TAMPERED</svg>', 'utf8');
  assert.throws(
    () => verifyAndAcceptDelivery({
      manifest,
      executionReceipt: prior,
      executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
      review: passingReview,
    }),
    (err) => err.code === 'ORIGINAL_INPUT_MODIFIED',
  );
});

test('CLI validate 对缺项清单退出码 3，对合规清单退出码 0', (t) => {
  const { root, manifest } = createFixtureEnv(t);
  const validPath = join(root, 'manifest-ok.json');
  const badPath = join(root, 'manifest-bad.json');
  writeFileSync(validPath, JSON.stringify(manifest), 'utf8');
  writeFileSync(badPath, JSON.stringify({ ...manifest, goal: '' }), 'utf8');

  const okRun = spawnSync(process.execPath, [CLI_PATH, 'validate', '--manifest', validPath], { encoding: 'utf8' });
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.equal(JSON.parse(okRun.stdout).ok, true);

  const badRun = spawnSync(process.execPath, [CLI_PATH, 'validate', '--manifest', badPath], { encoding: 'utf8' });
  assert.equal(badRun.status, 3);
  assert.equal(JSON.parse(badRun.stderr).code, 'MISSING_GOAL');
});

test('P1-1 Linux 不允许任务二进制的父目录成为挂载来源', (t) => {
  const { manifest, root } = createFixtureEnv(t);
  const bin = join(root, 'home', 'user', 'bin', 'node');
  mkdirSync(join(root, 'home', 'user', 'bin'), { recursive: true });
  writeFileSync(bin, '');
  assert.throws(() => admitRestrictedExecution({
    manifest, executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
    command: [bin], isolationProbe: { ...makeVerifiedProbe(), platform: 'linux', backend: 'linux-bwrap' },
  }), { code: 'ISOLATION_UNAVAILABLE' });
});

test('P2-5 未证明子进程白名单时 Linux 保持关闭', () => {
  const probe = probeIsolationCapability({ platform: 'linux' });
  assert.equal(probe.gap, 'LINUX_EXEC_ALLOWLIST_UNVERIFIED');
  assert.equal(probe.available, false);
  assert.equal(probe.enforced, false);
});

test('P1-2 视频库内片子可读，工作台和治理目录仍受保护', (t) => {
  const { manifest } = createFixtureEnv(t);
  const scratch = join(REPO_ROOT, '_tmp');
  mkdirSync(scratch, { recursive: true });
  const homeDir = realpathSync(mkdtempSync(join(scratch, 'layout-')));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const claude = join(homeDir, 'AI-Agent', 'Claude');
  const config = join(homeDir, '.config', 'ai-workspace');
  mkdirSync(config, { recursive: true });
  const configPath = join(config, 'local-values.json');
  const library = join(claude, 'projects', 'Project VideoLibrary');
  const previous = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = configPath;
  t.after(() => {
    if (previous === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = previous;
  });
  writeFileSync(configPath, JSON.stringify({ paths: { video_library: library } }));
  for (const [folder, allowed] of [
    ['projects/Project VideoLibrary/film/shots/S01', true], ['projects/Project VideoLibrary-copy/film/shots/S01', false], ['projects/Project ClaudeHome/skills', false],
    ['capabilities/source', false], ['history', false], ['projects/Project ClaudeHome/scripts', false],
  ]) {
    const dir = join(claude, folder);
    mkdirSync(dir, { recursive: true });
    const source = join(dir, 'frame.svg');
    writeFileSync(source, '<svg/>');
    const check = () => validateTaskManifest({ ...manifest,
      readable_inputs: [{ id: 'frame', mount_name: 'frame.svg', source_path: source }],
    }, { homeDir, checkInputExists: true });
    if (allowed) {
      assert.doesNotThrow(check);
      assert.throws(() => validateTaskManifest({ ...manifest, writable_output_dir: dir }, { homeDir }),
        { code: 'OUTPUT_DIR_OVERLAPS_FORBIDDEN' });
      const protectedFile = join(homeDir, 'AI-Agent', 'AGENTS.md');
      writeFileSync(protectedFile, 'fixture');
      const link = join(dir, 'linked.svg');
      linkSync(protectedFile, link);
      assert.throws(() => validateTaskManifest({ ...manifest,
        readable_inputs: [{ id: 'linked', source_path: link }] }, { homeDir }), { code: 'INPUT_PATH_FORBIDDEN' });
      rmSync(configPath);
      assert.throws(check, { code: 'INPUT_PATH_FORBIDDEN' });
      for (const bad of ['{}', '{', JSON.stringify({ paths: { video_library: claude } })]) {
        writeFileSync(configPath, bad);
        assert.throws(check, { code: 'INPUT_PATH_FORBIDDEN' });
      }
      writeFileSync(configPath, JSON.stringify({ paths: { video_library: library } }));
    }
    else assert.throws(check, { code: 'INPUT_PATH_FORBIDDEN' });
  }
});

test('P2-3 白名单别名不能替代真实二进制的工具授权', (t) => {
  const { manifest, root } = createFixtureEnv(t);
  const alias = join(root, 'node');
  for (const [target, code] of [['unlisted', 'BINARY_NOT_ALLOWLISTED'], ['ffmpeg', 'TOOL_NOT_ALLOWED_BY_MANIFEST']]) {
    writeFileSync(join(root, target), '');
    symlinkSync(join(root, target), alias);
    assert.throws(() => admitRestrictedExecution({
      manifest, executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
      command: [alias], isolationProbe: makeVerifiedProbe(),
    }), { code });
    if (target === 'ffmpeg') {
      assert.throws(() => assertAllowedBinaryPath(alias), { code: 'TOOL_NOT_ALLOWED_BY_MANIFEST' });
    }
    rmSync(alias);
  }
});

test('P2-7 文件中的身份声明不能启动真实受限任务或授权接收', () => {
  for (const op of ['admit', 'run', 'receive']) {
    const result = spawnSync(process.execPath, [CLI_PATH, op], { encoding: 'utf8' });
    assert.equal(result.status, 3);
    assert.match(result.stdout + result.stderr, /HOST_ATTESTATION_UNAVAILABLE/);
  }
});


test('复审 P1 整个工作台默认禁止作为输入和可写目标', async (t) => {
  const { manifest, root } = createFixtureEnv(t);
  const base = join(root, 'AI-Agent');
  const targets = ['CLAUDE.md', 'AGENTS.md', '.workspace-allowlist', 'ops', '_backups',
    '.planning', '.worktrees', 'reference/skills', 'reference/memory', 'reference/history',
    'new-governance-dir'].map(name => 'Claude/' + name);
  targets.push('AGENTS.md', 'Codex/future', '..hidden');
  for (const target of targets) {
    await t.test(target, () => {
      const path = join(base, target);
      const file = /md$|allowlist$/.test(target) ? path : join(path, 'fixture.txt');
      mkdirSync(resolve(file, '..'), { recursive: true });
      writeFileSync(file, 'fixture');
      const options = { homeDir: root, checkInputExists: true };
      assert.throws(() => validateTaskManifest({ ...manifest,
        readable_inputs: [{ id: 'fixture', source_path: file }] }, options), { code: 'INPUT_PATH_FORBIDDEN' });
      assert.throws(() => validateTaskManifest({ ...manifest, writable_output_dir: path }, options),
        { code: 'OUTPUT_DIR_OVERLAPS_FORBIDDEN' });
    });
  }
});

test('复审 P1 受限进程不能覆盖 reference/skills 下的既有 SKILL.md', (t) => {
  const { root, manifest } = createFixtureEnv(t);
  const dir = join(root, 'AI-Agent', 'Claude', 'reference', 'skills', 'fixture');
  mkdirSync(dir, { recursive: true });
  const skill = join(dir, 'SKILL.md');
  writeFileSync(skill, 'original');
  const task = { ...manifest, writable_output_dir: dir };
  assert.throws(() => runRestrictedTask({
    manifest: task, homeDir: root, executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
    command: [process.execPath, '-e', 'require("node:fs").writeFileSync("SKILL.md","changed")'],
  }), { code: 'OUTPUT_DIR_OVERLAPS_FORBIDDEN' });
  assert.equal(readFileSync(skill, 'utf8'), 'original');
});

test('复审 P2 python3 可指向版本化解释器且仍需 python_restricted 授权', (t) => {
  const { root, manifest } = createFixtureEnv(t);
  const alias = join(root, 'python3');
  const real = join(root, 'python3.15');
  writeFileSync(real, '');
  symlinkSync(real, alias);
  assert.equal(assertAllowedBinaryPath(alias), real);
  assert.equal(assertAllowedBinaryPath(real), real);
  const args = { manifest, executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
    command: [alias], isolationProbe: makeVerifiedProbe() };
  assert.throws(() => admitRestrictedExecution(args), { code: 'TOOL_NOT_ALLOWED_BY_MANIFEST' });
  if (process.platform === 'darwin') {
    const result = admitRestrictedExecution({ ...args,
      manifest: { ...manifest, allowed_tools: [...manifest.allowed_tools, 'python_restricted'] } });
    assert.equal(result.resolved_binary, real);
  }
  for (const name of ['python3.15x', 'python3.', 'python3.15.sh', 'python2.7']) {
    const bad = join(root, name);
    writeFileSync(bad, '');
    rmSync(alias);
    symlinkSync(bad, alias);
    assert.throws(() => assertAllowedBinaryPath(alias), { code: 'BINARY_NOT_ALLOWLISTED' });
  }
});

test('复审 P2 视频工坊明确说明真实派工关闭，不提供停用命令', () => {
  const doc = readFileSync(join(REPO_ROOT, 'skills/video-studio/SKILL.md'), 'utf8');
  const section = doc.split('### 受限创作制作与独立交付流程')[1].split('视频工坊自身代码')[0];
  assert.match(section, /真实派工.*关闭/);
  assert.match(section, /宿主.*会话.*派工拒绝/);
  assert.doesNotMatch(section, /cli\.mjs/);
});


test('macOS 具备 Homebrew Python 时在沙箱执行版本化解释器', {
  skip: process.platform !== 'darwin' || !existsSync('/opt/homebrew/bin/python3'),
}, (t) => {
  const { manifest } = createFixtureEnv(t);
  const result = runRestrictedTask({
    manifest: { ...manifest, allowed_tools: [...manifest.allowed_tools, 'python_restricted'] },
    executorDigest: OPUS_56_DIGEST, controllerDigest: CONTROLLER_DIGEST,
    command: ['/opt/homebrew/bin/python3', '-I', '-B', '-c', `import sys, subprocess
try:
    subprocess.run(['/usr/bin/true'], check=True)
except PermissionError:
    print(sys.version_info.major)
else:
    sys.exit(1)`],
  });
  assert.equal(result.ok, true, result.stderr_sanitized);
  assert.equal(result.stdout_sanitized.trim(), '3');
});
