// @ts-check
import { createRequire } from 'node:module';
import { EXIT_CODES, RestrictedExecutorError } from './policy.mjs';

const require = createRequire(import.meta.url);

function loadSeatCheck() {
  return require('../../skills/approve-exec/scripts/lib/seat-check.mjs');
}

function parseDigestObject(input, roleLabel) {
  let obj = input;
  if (typeof input === 'string') {
    try {
      obj = JSON.parse(input);
    } catch {
      throw new RestrictedExecutorError(
        EXIT_CODES.CHECK_FAILED,
        'IDENTITY_UNPROVEN',
        `无法解析${roleLabel}身份回执 JSON，在暴露资料或调用工具前停止`,
        { role: roleLabel },
      );
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new RestrictedExecutorError(
      EXIT_CODES.CHECK_FAILED,
      'IDENTITY_UNPROVEN',
      `缺少${roleLabel}真实会话回执，在暴露资料或调用工具前停止`,
      { role: roleLabel },
    );
  }
  if (obj.ok !== true || typeof obj.session_id !== 'string' || !obj.session_id.trim() || obj.session_id !== obj.session_id.trim()) {
    throw new RestrictedExecutorError(
      EXIT_CODES.CHECK_FAILED,
      'IDENTITY_UNPROVEN',
      `${roleLabel}回执缺少有效 ok=true 或 session_id，在暴露资料或调用工具前停止`,
      { role: roleLabel },
    );
  }
  if (!obj.current_route || typeof obj.current_route !== 'object') {
    throw new RestrictedExecutorError(
      EXIT_CODES.CHECK_FAILED,
      'IDENTITY_UNPROVEN',
      `${roleLabel}回执缺少 current_route，在暴露资料或调用工具前停止`,
      { role: roleLabel },
    );
  }
  return obj;
}

/**
 * 核验独立主控 / 独立接收方身份：
 * - 必须可证明真实模型与 harness；
 * - 禁止 Opus 5.6 担任主控、审查或独立接收方（allowController 必须为 true，restricted 为 false）。
 *
 * @param {unknown} controllerDigest
 * @param {string} [roleLabel]
 */
export function verifyIndependentController(controllerDigest, roleLabel = '主控') {
  const { checkSeatRole } = loadSeatCheck();
  const doc = parseDigestObject(controllerDigest, roleLabel);
  let verdict;
  try {
    verdict = checkSeatRole(doc, roleLabel);
  } catch (err) {
    throw new RestrictedExecutorError(
      EXIT_CODES.CHECK_FAILED,
      'IDENTITY_UNPROVEN',
      `${roleLabel}身份核验失败：${err.message}`,
      { role: roleLabel },
    );
  }
  if (!verdict.allowed || !verdict.allowController || verdict.restricted) {
    throw new RestrictedExecutorError(
      EXIT_CODES.POLICY_REJECTED,
      'FORBIDDEN_CONTROLLER_IDENTITY',
      verdict.reason || `${roleLabel}身份禁止担任独立主控或接收方`,
      { role: roleLabel, model: verdict.model, harness: verdict.harness, restricted: verdict.restricted },
    );
  }
  return {
    session_id: doc.session_id,
    model: verdict.model,
    harness: verdict.harness,
    restricted: false,
    allowController: true,
  };
}

/**
 * 核验受限执行身份：
 * - 必须可证明真实模型与 harness；
 * - 通过 #691 seat-check.mjs 的 checkSeatRole(..., 'restricted-exec') 核验；
 * - 返回是否属于受限模型（Opus 5.6）以及是否必须强制走 OS 隔离。
 *
 * @param {unknown} executorDigest
 */
export function verifyRestrictedExecutorIdentity(executorDigest) {
  const { checkSeatRole } = loadSeatCheck();
  const doc = parseDigestObject(executorDigest, '受限执行者');
  let verdict;
  try {
    verdict = checkSeatRole(doc, 'restricted-exec');
  } catch (err) {
    throw new RestrictedExecutorError(
      EXIT_CODES.CHECK_FAILED,
      'IDENTITY_UNPROVEN',
      `受限执行者身份核验失败：${err.message}`,
      { role: 'restricted-exec' },
    );
  }
  if (!verdict.allowed) {
    throw new RestrictedExecutorError(
      EXIT_CODES.POLICY_REJECTED,
      'EXECUTOR_ROLE_REJECTED',
      verdict.reason || '受限执行身份未获准入',
      { model: verdict.model, harness: verdict.harness },
    );
  }
  return {
    session_id: doc.session_id,
    model: verdict.model,
    harness: verdict.harness,
    restricted: Boolean(verdict.restricted),
    allowController: Boolean(verdict.allowController),
    allowRestrictedExec: Boolean(verdict.allowRestrictedExec),
  };
}

/**
 * 核验执行者与独立主控之间彼此独立（防止自派、自审、自验通过）。
 *
 * @param {{ session_id: string, model: string, harness: string }} executor
 * @param {{ session_id: string, model: string, harness: string }} controller
 */
export function assertExecutorControllerIndependent(executor, controller) {
  if (!executor?.session_id || !controller?.session_id) {
    throw new RestrictedExecutorError(
      EXIT_CODES.CHECK_FAILED,
      'IDENTITY_UNPROVEN',
      '缺少执行者或独立主控会话编号，无法证明独立性',
    );
  }
  if (executor.session_id === controller.session_id) {
    throw new RestrictedExecutorError(
      EXIT_CODES.POLICY_REJECTED,
      'SELF_APPROVAL_FORBIDDEN',
      '受限执行者与独立主控/接收方不能是同一会话，禁止自派或自验通过',
    );
  }
  if (executor.model === controller.model) {
    throw new RestrictedExecutorError(
      EXIT_CODES.POLICY_REJECTED,
      'NOT_INDEPENDENT_CONTROLLER',
      `受限执行者与独立主控模型相同（${executor.model}），违反独立复核红线`,
    );
  }
}
