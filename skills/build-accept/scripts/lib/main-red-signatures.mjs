// @ts-check
// Mivo main 变红偶发特征表与判定逻辑。
// 每条特征写明 id、说明和面向群回帖的人话原因（不含日志原文）。

export const AGGREGATOR_JOB_NAMES = Object.freeze(new Set(['mivo-verify']));

export const JOB_TIMEOUT_MESSAGE = /has exceeded the maximum execution time\b/i;

/** @typedef {{id: string, description: string, draftReason: string, pattern?: RegExp, matchJob?: (job: object) => boolean, matchRun?: (run: object) => boolean}} FlakySignature */
/** @type {readonly FlakySignature[]} */
export const FLAKY_SIGNATURES = Object.freeze([
  Object.freeze({
    id: 'startup_failure',
    description: 'GitHub Actions 工作流或运行机启动失败（未进入业务代码）',
    draftReason: 'GitHub Actions 运行机启动偶发失败',
    matchRun: (run) => run?.conclusion === 'startup_failure',
    matchJob: (job) => job?.conclusion === 'startup_failure',
    pattern: /\bstartup_failure\b|The runner has failed to start|Failed to create container/i,
  }),
  Object.freeze({
    id: 'ETXTBSY',
    description: '安装依赖或执行二进制时内核报 ETXTBSY（如 esbuild 偶发忙文件错误）',
    draftReason: '安装依赖时打包工具偶发启动失败',
    pattern: /\bETXTBSY\b|text file busy/i,
  }),
  Object.freeze({
    id: 'runner_lost',
    description: 'GitHub Actions 运行机失联或收到关机信号',
    draftReason: 'GitHub 运行机偶发失联中断',
    pattern: /The runner has received a shutdown signal|lost communication with the server|Runner listener exit with retryable error/i,
  }),
  Object.freeze({
    id: 'network_disconnect',
    description: '网络临时断开、连接重置或超时（ECONNRESET / ETIMEDOUT / EAI_AGAIN 等）',
    draftReason: '构建环境网络偶发断开或超时',
    pattern: /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENOTFOUND|EPIPE|ERR_SOCKET_TIMEOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)\b|socket hang up|TLS handshake timeout|Unexpected EOF|Failed to download action|Unable to connect to the remote server/i,
  }),
  Object.freeze({
    id: 'registry_transient',
    description: '上游包源或服务端临时返回 502/503/504/429 错误',
    draftReason: '上游依赖服务临时异常',
    pattern: /\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|429 Too Many Requests)\b|ERR_PNPM_FETCH_5\d\d/i,
  }),
  Object.freeze({
    id: 'job_timeout',
    description: 'GitHub Actions 作业跑满最大执行时限被平台强制中止',
    draftReason: 'GitHub 运行机作业偶发跑满时限中止',
    matchJob: (job) => {
      if (job?.conclusion !== 'timed_out' && job?.conclusion !== 'cancelled') return false;
      if (job.timeout_annotation) return true;
      const logText = typeof job?.log_text === 'string'
        ? job.log_text
        : (Array.isArray(job?.log_tail) ? job.log_tail.join('\n') : '');
      return JOB_TIMEOUT_MESSAGE.test(logText);
    },
    pattern: /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+)?(?:##\[error\]\s*)?The job running on runner [^\r\n]+ has exceeded the maximum execution time\b/im,
  }),
]);

export function findSignatureById(id) {
  if (!id) return null;
  return FLAKY_SIGNATURES.find((sig) => sig.id === id) ?? null;
}

export function draftReasonForSignature(id) {
  return findSignatureById(id)?.draftReason ?? 'CI 构建环境偶发异常';
}

export function matchFlakyInText(text) {
  const content = String(text ?? '');
  if (!content) return null;
  for (const sig of FLAKY_SIGNATURES) {
    if (sig.pattern && sig.pattern.test(content)) return sig;
  }
  return null;
}

function matchFlakyForJob(job) {
  for (const sig of FLAKY_SIGNATURES) {
    if (typeof sig.matchJob === 'function' && sig.matchJob(job)) return sig;
  }
  const logText = typeof job?.log_text === 'string'
    ? job.log_text
    : (Array.isArray(job?.log_tail) ? job.log_tail.join('\n') : '');
  return matchFlakyInText(logText);
}

/**
 * 综合工作流运行结论与失败作业日志，判断本次变红是否属于已知偶发。
 * 只要存在非汇总作业失败，就要求所有非汇总失败作业都命中已知偶发特征（含 startup_failure 等作业级结论）才判 flaky=true，
 * 避免「一个作业偶发 + 另一个作业真代码报错」被误判为纯偶发；仅当整轮无失败作业时按 run 级结论判断。
 */
export function classifyFlaky({ run = null, failedJobs = [] } = {}) {
  const jobs = Array.isArray(failedJobs) ? failedJobs : [];

  if (jobs.length === 0) {
    for (const sig of FLAKY_SIGNATURES) {
      if (typeof sig.matchRun === 'function' && sig.matchRun(run)) {
        return {
          flaky: true,
          signature: sig.id,
          signature_description: sig.description,
          matched_signatures: [{ id: sig.id, description: sig.description, job: null }],
        };
      }
    }
    return { flaky: false, signature: null, signature_description: null, matched_signatures: [] };
  }

  const nonAggregators = jobs.filter((job) => !AGGREGATOR_JOB_NAMES.has(String(job?.name ?? '')));
  const targets = nonAggregators.length > 0 ? nonAggregators : jobs;

  const matched = [];
  let allMatched = true;
  for (const job of targets) {
    const sig = matchFlakyForJob(job);
    if (sig) {
      matched.push({ id: sig.id, description: sig.description, job: job?.name ?? null });
    } else {
      allMatched = false;
    }
  }

  if (!allMatched || matched.length === 0) {
    return { flaky: false, signature: null, signature_description: null, matched_signatures: matched };
  }

  const primary = matched[0];
  return {
    flaky: true,
    signature: primary.id,
    signature_description: primary.description,
    matched_signatures: matched,
  };
}
