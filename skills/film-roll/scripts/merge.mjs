import { VsError } from '../../video-studio/scripts/lib/paths.mjs';
import { assertIndependent } from '../../approve-exec/scripts/lib/seat-check.mjs';
import { readJson, isMain } from '../../approve-exec/scripts/lib/common.mjs';

function requireMerge(ok, message) {
  if (!ok) throw new VsError(2, 'INVALID_MERGE', message);
}

export function mergeVideo({head, segment, card, local, qc, reply, maker}) {
  requireMerge(/^[a-f0-9]{40}$/.test(head) && [segment, card].every(
    value => typeof value === 'string' && value.trim()), '提交、段号或确认卡无效');
  requireMerge(local?.head === head && local.context === 'video/local' && local.state === 'success', '本机检查未通过');
  requireMerge(qc?.head === head && qc.segment === segment && qc.result === 'pass', '独立验片未通过');
  assertIndependent(maker, qc);
  requireMerge(reply?.type === 'reply' && reply.segment === segment && reply.card === card &&
    typeof reply.message_id === 'string' && reply.message_id.trim() && reply.decision === '通过', '本段未确认');
  return true;
}
if (isMain(import.meta.url)) console.log(mergeVideo(readJson(process.argv[2])));

// 仅在新版流程中要求每段本机检查、独立验片和本人确认指向同一份入剪内容。
export function checkSegmentApproval(input, { segment, sha256, version, card }) {
  requireMerge(input?.segment === segment && input.card === card &&
    [input.local, input.qc, input.reply].every(row =>
      row?.version === version && row.sha256 === sha256 && row.segment === segment &&
      row.card === card), '分段检查与批准不属于同一版本');
  return mergeVideo(input);
}
