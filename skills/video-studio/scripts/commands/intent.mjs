import { checkIntents, listIntents, recordIntent } from '../lib/intent.mjs';
import { parseCliArgs, VsError } from '../lib/paths.mjs';

export const summary = '意图清单 add|answer|list|check --film 片子目录 [--gate g0|g3]';

export function run(argv, { json }) {
  const { flags, positionals } = parseCliArgs(argv, { booleanFlags: ['json'] });
  const [action] = positionals;
  if (!flags.film || positionals.length !== 1 || !['add', 'answer', 'list', 'check'].includes(action)) {
    throw new VsError(1, 'BAD_INTENT_ARGS', summary);
  }
  if (action === 'check') {
    const result = checkIntents(flags.film, flags.gate);
    console.log(json ? JSON.stringify(result) : result.ok ? '意图核对通过' : result.issues.join('\n'));
    return result.ok ? 0 : 2;
  }
  const result = action === 'list'
    ? { ok: true, items: listIntents(flags.film) }
    : recordIntent(flags.film, action, flags);
  console.log(JSON.stringify(result, null, json ? 0 : 2));
  return 0;
}
