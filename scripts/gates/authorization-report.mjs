// 仅读取本仓及已安装的公开脚本，不输出目录、环境变量、命令正文或用户配置。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { checkException } from './authorization.mjs';

function installed(source, relative) {
  try {
    const candidate = readFileSync(new URL('../../' + source, import.meta.url));
    return candidate.equals(readFileSync(join(homedir(), '.claude', relative))) ? 'same' : 'different';
  } catch { return 'unknown'; }
}
const shell = 'shell/gh-body-guard.sh';
const hook = 'scripts/hooks/gh-body-guard.js';
const gate = 'skills/approve-exec/scripts/lib/authorization.mjs';
const execution = 'skills/approve-exec/scripts/lib/authorization-execution.mjs';
const result = {
  shell: installed(shell, shell),
  claudeHook: installed('claude/' + hook, hook),
  verifier: installed(gate, gate),
  execution: installed(execution, execution),
  // 字节一致也不代表宿主实际调用。
  invocation: 'unverified',
  cliWithoutReader: checkException({ action: 'admin-merge' }).reason,
};
console.log(JSON.stringify(result));
if (Object.values(result).some(value => value === 'unknown' || value === 'different') || result.cliWithoutReader !== 'source-unavailable') process.exitCode = 1;
