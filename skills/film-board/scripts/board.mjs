import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { run } from './lib/flow.mjs';

const COMMANDS = new Set(['start', 'pick', 'preview', 'approve', 'check', 'migrate']);
const USAGE = [
  '用法：node board.mjs <start|pick|preview|approve|check|migrate> <版本目录> [输入.json]',
  '  migrate <vN> <migrate.json>            从已有剧本、台词、关键分镜、分段表和带声粗片建迁入版本（需含用户点头记录）',
  '  migrate --dry-run <vN> <migrate.json>  只校验并输出将要写入的 approved.json 摘要，不建临时目录、不写文件',
].join('\n');

try {
  const rawArgs = process.argv.slice(2);
  const command = rawArgs[0];
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
  } else {
    if (!COMMANDS.has(command)) throw new Error(`未知操作：${command}`);
    let dryRun = false;
    const positional = [];
    for (const arg of rawArgs.slice(1)) {
      if (arg === '--dry-run') {
        if (command !== 'migrate') throw new Error('--dry-run 仅支持 migrate');
        dryRun = true;
      } else if (arg.startsWith('-')) {
        throw new Error(`未知参数：${arg}`);
      } else {
        positional.push(arg);
      }
    }
    const [dir, input, ...extra] = positional;
    if (extra.length > 0) throw new Error(`多余参数：${extra.join(' ')}`);
    if (!dir) throw new Error('请指定版本目录');
    if (command !== 'check' && !input) throw new Error(`${command} 需要输入 JSON 文件`);
    const payload = input && JSON.parse(readFileSync(input, 'utf8'));
    const options = dryRun ? { dryRun: true } : undefined;
    console.log(JSON.stringify(run(command, resolve(dir), payload, options)));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
