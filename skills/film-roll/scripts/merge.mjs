import assert from 'node:assert/strict';
import { readJson, isMain } from '../../approve-exec/scripts/lib/common.mjs';

export function mergeVideo({head, segment, card, local, qc, reply, maker}) {
  assert(/^[a-f0-9]{40}$/.test(head) && segment && card);
  assert(local?.head === head && local.context === 'video/local' && local.state === 'success', '本机检查未通过');
  assert(qc?.head === head && qc.segment === segment && qc.result === 'pass' &&
    qc.model && qc.harness && maker?.model && maker.harness &&
    qc.model !== maker.model && qc.harness !== maker.harness, '独立验片未通过');
  assert(reply?.type === 'reply' && reply.segment === segment && reply.card === card &&
    reply.message_id && reply.decision === '通过', '本段未确认');
  return true;
}
if (isMain(import.meta.url)) console.log(mergeVideo(readJson(process.argv[2])));
