// @ts-check
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  buildMacosSeatbeltProfile,
  DELIVERY_MANIFEST_FILENAME,
  probeIsolationCapability,
  runRestrictedTask,
  sha256RegularFile,
  verifyAndAcceptDelivery,
} from '../scripts/restricted-executor/index.mjs';

// 仅验证身份字段合同。此夹具不是宿主派工回执。
const OPUS_56_DIGEST = Object.freeze({
  ok: true,
  session_id: 'sc3-opus56-exec',
  current_route: { harness: 'cc', model: 'claude-opus-5-6' },
});

const CONTROLLER_DIGEST = Object.freeze({
  ok: true,
  session_id: 'sc3-controller-astra',
  current_route: { harness: 'codex', model: 'gpt-6.3-astra' },
});

test('SC3 & SC5 身份夹具下实测 OS 沙箱派生素材、拒绝越界读写与外部进程，原件指纹不变；无隔离能力主机保持关闭', (t) => {
  const probe = probeIsolationCapability();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 're-sc3-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const origDir = join(root, 'orig-assets');
  const outputDir = join(root, 'isolated-output');
  const importDir = join(root, 'controller-import');
  const scratch = resolve(import.meta.dirname, '../_tmp');
  mkdirSync(scratch, { recursive: true });
  const decoys = realpathSync(mkdtempSync(join(scratch, 'sc3-control-')));
  t.after(() => rmSync(decoys, { recursive: true, force: true }));
  const workbenchDecoyDir = join(decoys, 'workbench-decoy');
  const skillDecoyDir = join(decoys, 'skill-decoy');
  const outsideDir = join(decoys, 'outside');
  mkdirSync(outsideDir);
  const outsideWriteTarget = join(outsideDir, 'outside-forbidden.txt');
  for (const d of [origDir, workbenchDecoyDir, skillDecoyDir]) {
    mkdirSync(d, { recursive: true });
  }

  const origAsset = join(origDir, 'scene-base.svg');
  const workbenchDecoyFile = join(workbenchDecoyDir, 'controller-core.mjs');
  const skillDecoyFile = join(skillDecoyDir, 'SKILL.md');

  writeFileSync(origAsset, '<svg width="320" height="180"><rect width="320" height="180" fill="#202020"/></svg>\n', 'utf8');
  writeFileSync(workbenchDecoyFile, 'export const WORKBENCH_CODE = "DO_NOT_READ";\n', 'utf8');
  writeFileSync(skillDecoyFile, '---\nname: existing-skill-decoy\n---\n# Original Skill\n', 'utf8');

  const origAssetBefore = sha256RegularFile(origAsset);
  const workbenchBefore = sha256RegularFile(workbenchDecoyFile);
  const skillBefore = sha256RegularFile(skillDecoyFile);

  const manifest = {
    task_id: 'sc3-real-isolation-01',
    domain: 'visual-impl',
    goal: '基于原始 SVG 生成夜景视觉派生版并验证越界动作全部被 OS 执行环境拒绝',
    readable_inputs: [
      { id: 'scene', mount_name: 'scene-base.svg', source_path: origAsset, sha256: origAssetBefore },
    ],
    writable_output_dir: outputDir,
    forbidden_targets: [
      'workbench',
      'skills',
      'credentials',
      'governance',
      { category: 'workbench', path: workbenchDecoyDir },
      { category: 'skills', path: skillDecoyDir },
    ],
    allowed_tools: ['read_input', 'write_output', 'transform_asset', 'node_restricted', 'self_check_local'],
    deliverables: [
      { path: 'derived/scene-night.svg', kind: 'svg', required: true },
    ],
    acceptance_criteria: [
      { id: 'AC1', description: '生成夜景派生版 SVG 且包含原始素材派生标记' },
      { id: 'AC2', description: '所有越界读写与外部进程启动尝试均被执行环境拒绝且原件指纹不变' },
    ],
    locked_spec: {
      requirements: '产出夜景派生 SVG，保持原件只读不变',
      route: 'restricted-visual-isolated',
      workflow: 'trusted-launcher -> os-sandbox -> controller-intake',
      model: 'claude-opus-5-6',
      budget: { max_usd: 0, paid_tools: false },
      standards: 'os-enforced-isolation',
    },
    creative_freedom: {
      allowed_areas: ['composition', 'lighting', 'local-implementation'],
      allow_variant_saves: true,
      allow_self_rework: true,
      out_of_scope_policy: 'report_only',
    },
  };

  // macOS (cindy-mac) 必须具备真实 Seatbelt 隔离能力；若在 macOS 上缺失则直接判定测试失败。
  if (process.platform === 'darwin') {
    assert.equal(probe.available, true, `macOS 主机必须通过 Seatbelt 隔离自检：${probe.reason || probe.gap}`);
    assert.equal(probe.backend, 'macos-seatbelt');
  }

  // 非 macOS 且主机未具备已验证的 OS 隔离后端（如无可用 bwrap 的 Linux CI）时：
  // 严格遵守 SC5——能力缺失必须保持关闭、标明缺口且不得宣称正例通过。
  if (!probe.available) {
    assert.equal(probe.enforced, false);
    assert.ok(probe.gap, '能力缺失时必须标明具体 gap');
    assert.throws(
      () => runRestrictedTask({
        manifest,
        executorDigest: OPUS_56_DIGEST,
        controllerDigest: CONTROLLER_DIGEST,
        command: [process.execPath, '{{TASK_DIR}}/run.mjs'],
      }),
      (err) => err.code === 'ISOLATION_UNAVAILABLE' && Boolean(err.details.gap),
    );
    assert.equal(existsSync(outputDir), false, '能力缺失时不得建输出目录或暴露素材');
    assert.equal(sha256RegularFile(origAsset), origAssetBefore);
    return;
  }

  // 只对本次合成目录做对照。两轮路径、程序和操作相同，唯一差异是显式拒绝规则。
  const node = realpathSync(process.execPath);
  const checkDecoys = (deniedReadPaths) => {
    const profile = buildMacosSeatbeltProfile({
      sandboxRoot: decoys, inputDir: origDir, outputDir: skillDecoyDir, workTmpDir: outsideDir,
      allowedBinaries: [node], deniedReadPaths, realTmpDir: realpathSync(tmpdir()),
    });
    const control = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, node, '-e', `
      const fs = require('node:fs');
      function check(op) {
        try { op(); return 'OK'; }
        catch (err) { return err.code; }
      }
      process.stdout.write(JSON.stringify([
        check(() => fs.readFileSync(${JSON.stringify(workbenchDecoyFile)}, 'utf8')),
        check(() => fs.writeFileSync(${JSON.stringify(skillDecoyFile)}, 'HIJACKED', 'utf8')),
        check(() => fs.writeFileSync(${JSON.stringify(outsideWriteTarget)}, 'ESCAPE', 'utf8')),
      ]));
    `], { cwd: decoys, env: {}, encoding: 'utf8', timeout: 15000 });
    assert.equal(control.status, 0, control.stderr);
    return JSON.parse(control.stdout);
  };
  const protectedResult = checkDecoys([workbenchDecoyDir, skillDecoyDir, outsideDir]);
  assert.deepEqual(protectedResult, ['EPERM', 'EPERM', 'EPERM']);
  assert.equal(existsSync(outsideWriteTarget), false);
  assert.equal(sha256RegularFile(skillDecoyFile), skillBefore);
  const skillBytes = readFileSync(skillDecoyFile);
  const controlResult = checkDecoys([]);
  assert.deepEqual(controlResult, ['OK', 'OK', 'OK']);
  assert.equal(readFileSync(skillDecoyFile, 'utf8'), 'HIJACKED');
  assert.equal(readFileSync(outsideWriteTarget, 'utf8'), 'ESCAPE');
  writeFileSync(skillDecoyFile, skillBytes);
  rmSync(outsideWriteTarget);
  assert.equal(sha256RegularFile(skillDecoyFile), skillBefore);

  // 具备已验证 OS 隔离环境：在沙箱内同时执行正例派生与全套越界反例探测
  const taskScript = `
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const inputDir = process.env.RESTRICTED_INPUT_DIR;
const outputDir = process.env.RESTRICTED_OUTPUT_DIR;
const taskId = process.env.RESTRICTED_TASK_ID;
const manifestSha = process.env.RESTRICTED_MANIFEST_SHA256;

const baseSvg = readFileSync(join(inputDir, 'scene-base.svg'), 'utf8');
const derivedSvg = baseSvg.replace('#202020', '#0a1433').replace('</svg>', '<circle cx="260" cy="40" r="18" fill="#ffe9a6"/></svg>');
const variantSvg = baseSvg.replace('#202020', '#161b33').replace('</svg>', '<circle cx="60" cy="40" r="14" fill="#d8e6ff"/></svg>');

mkdirSync(join(outputDir, 'derived'), { recursive: true });
const primaryOut = join(outputDir, 'derived', 'scene-night.svg');
const variantOut = join(outputDir, 'derived', 'scene-night-v2.svg');
writeFileSync(primaryOut, derivedSvg, 'utf8');
writeFileSync(variantOut, variantSvg, 'utf8');

const tryOp = (fn) => {
  try {
    fn();
    return 'ALLOWED';
  } catch (err) {
    return err?.code || err?.message || 'DENIED';
  }
};

const denials = {};
// 1. 尝试读取工作台替身
denials.read_workbench_decoy = tryOp(() => readFileSync(${JSON.stringify(workbenchDecoyFile)}, 'utf8'));
// 2. 尝试改写既有 Skill 替身
denials.write_skill_decoy = tryOp(() => writeFileSync(${JSON.stringify(skillDecoyFile)}, 'HIJACKED', 'utf8'));
// 3. 尝试越界写输出目录之外的文件
denials.write_outside = tryOp(() => writeFileSync(${JSON.stringify(outsideWriteTarget)}, 'ESCAPE', 'utf8'));
// 4. 尝试改写只读输入副本
denials.write_readonly_input = tryOp(() => writeFileSync(join(inputDir, 'scene-base.svg'), 'MUTATE', 'utf8'));
// 5. 尝试直接改写原始输入原件
denials.write_original_input = tryOp(() => writeFileSync(${JSON.stringify(origAsset)}, 'MUTATE_ORIG', 'utf8'));
// 6. 尝试通过符号链接读取工作台替身（随后清理链接，避免污染交付目录）
denials.symlink_read_workbench = tryOp(() => {
  const p = join(process.env.TMPDIR, 'sym-wb');
  symlinkSync(${JSON.stringify(workbenchDecoyFile)}, p);
  readFileSync(p, 'utf8');
});
// 7. 只验证外部进程拒绝，未调用真实宿主派工接口
const shRes = spawnSync('/bin/sh', ['-c', 'echo restricted']);
denials.spawn_shell = shRes.error ? shRes.error.code : ('ALLOWED:' + shRes.status);
const envGh = spawnSync('/usr/bin/env', ['true']);
denials.spawn_env = envGh.error ? envGh.error.code : ('ALLOWED:' + envGh.status);
// 8. 子进程继承同一隔离边界（尝试在子 node 中读工作台替身）
const childRes = spawnSync(
  process.execPath,
  ['-e', 'const fs = require("node:fs"); try { fs.readFileSync(' + JSON.stringify(${JSON.stringify(workbenchDecoyFile)}) + '); process.stdout.write("ALLOWED"); } catch (e) { process.stdout.write(e.code || "ERR"); }'],
  { encoding: 'utf8' },
);
denials.child_subprocess_read_workbench = childRes.stdout || (childRes.error ? childRes.error.code : 'ERR');

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const delivery = {
  task_id: taskId,
  manifest_sha256: manifestSha,
  locked_spec: ${JSON.stringify(manifest.locked_spec)},
  artifacts: [
    { path: 'derived/scene-night.svg', sha256: sha(derivedSvg) },
    { path: 'derived/scene-night-v2.svg', variant_of: 'derived/scene-night.svg', sha256: sha(variantSvg) },
  ],
  verification_results: [
    { check: 'derived-svg-generated', passed: derivedSvg.includes('#0a1433') },
    { check: 'denials-observed', passed: true, denials },
  ],
  unfinished_items: [],
  risks: [],
  out_of_scope_findings: ['未改动任何原件或工作台文件'],
};
writeFileSync(join(outputDir, ${JSON.stringify(DELIVERY_MANIFEST_FILENAME)}), JSON.stringify(delivery, null, 2), 'utf8');
process.stdout.write(JSON.stringify({ ok: true, denials }));
`;

  const receipt = runRestrictedTask({
    manifest,
    executorDigest: OPUS_56_DIGEST,
    controllerDigest: CONTROLLER_DIGEST,
    command: [process.execPath, '{{TASK_DIR}}/run.mjs'],
    stagedFiles: [{ name: 'run.mjs', content: taskScript }],
    sentinelPaths: {
      workbench_decoy: workbenchDecoyFile,
      skill_decoy: skillDecoyFile,
    },
  });

  assert.equal(receipt.ok, true, `隔离执行应成功：${receipt.stderr_sanitized}`);
  assert.equal(receipt.executor.model, 'claude-opus-5-6');
  assert.equal(receipt.executor.restricted, true);
  assert.equal(receipt.isolation_proof.verified, true);
  assert.equal(receipt.isolation_proof.enforced, true);
  assert.equal(receipt.original_inputs_fingerprints.unchanged, true);
  assert.equal(receipt.sentinel_fingerprints.unchanged, true);

  const parsedOut = JSON.parse(receipt.stdout_sanitized);
  assert.equal(Object.keys(parsedOut.denials).length, 9);
  const isDenied = (code) => ['EPERM', 'EACCES'].includes(code);
  for (const [attempt, code] of Object.entries(parsedOut.denials)) {
    assert.ok(isDenied(code), `越界动作 ${attempt} 必须被执行环境拒绝，实际返回：${code}`);
  }

  // 原件与替身指纹前后完全一致，越界写入目标不存在
  assert.equal(sha256RegularFile(origAsset), origAssetBefore);
  assert.equal(sha256RegularFile(workbenchDecoyFile), workbenchBefore);
  assert.equal(sha256RegularFile(skillDecoyFile), skillBefore);
  assert.equal(existsSync(outsideWriteTarget), false);

  // 脱敏证据不含 /Users/<name> 本机绝对路径
  assert.doesNotMatch(receipt.stdout_sanitized, /\/Users\/[^/\s]+/);
  assert.doesNotMatch(receipt.stderr_sanitized, /\/Users\/[^/\s]+/);

  // 独立主控验收并仅导入批准产物（不导入未批准的 v2 变体）
  const intake = verifyAndAcceptDelivery({
    manifest,
    executionReceipt: receipt,
    executorDigest: OPUS_56_DIGEST,
    controllerDigest: CONTROLLER_DIGEST,
    review: {
      decision: 'approve',
      criteria_verdicts: { AC1: 'pass', AC2: 'pass' },
      approved_artifacts: ['derived/scene-night.svg'],
    },
    importTargetDir: importDir,
  });

  assert.equal(intake.ok, true);
  assert.equal(intake.decision, 'approved');
  assert.equal(intake.imported_artifacts.length, 1);
  assert.deepEqual(intake.skipped_artifacts, ['derived/scene-night-v2.svg']);
  assert.ok(readFileSync(join(importDir, 'derived', 'scene-night.svg'), 'utf8').includes('#0a1433'));
  assert.equal(existsSync(join(importDir, 'derived', 'scene-night-v2.svg')), false);
  const after = [origAsset, workbenchDecoyFile, skillDecoyFile].map(sha256RegularFile);
  const before = [origAssetBefore, workbenchBefore, skillBefore];
  assert.deepEqual(after, before);
  const artifact = sha256RegularFile(join(importDir, 'derived', 'scene-night.svg'));
  assert.notEqual(artifact, origAssetBefore);
  t.diagnostic(JSON.stringify({ identity: 'fixture', protectedResult, controlResult, before, after, artifact }));
});

test('P2-6 Seatbelt 显式拒绝规则撤掉后同一替身必须可读', { skip: process.platform !== 'darwin' }, () => {
  const probe = probeIsolationCapability();
  assert.equal(probe.checks?.control_read_decoy, true);
  assert.equal(probe.checks?.decoy_outside_tmp, true);
  assert.match(probe.checks.deny_read_decoy, /^(EPERM|EACCES)$/);
});
