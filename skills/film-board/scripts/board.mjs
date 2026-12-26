import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { run } from './lib/flow.mjs';

const COMMANDS = new Set(['start', 'pick', 'preview', 'approve', 'check', 'migrate']);
const USAGE = [
  '用法：node board.mjs <start|pick|preview|approve|check|migrate> <版本目录> [输入.json]',
  '  migrate <vN> <migrate.json>  从已有剧本、台词、关键分镜、分段表和带声粗片建迁入版本（需含用户点头记录）',
].join('\n');

try {
  const [command, dir, input] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
  } else {
    if (!COMMANDS.has(command)) throw new Error(`未知操作：${command}`);
    if (!dir) throw new Error('请指定版本目录');
    if (command !== 'check' && !input) throw new Error(`${command} 需要输入 JSON 文件`);
    console.log(JSON.stringify(run(command, resolve(dir), input && JSON.parse(readFileSync(input, 'utf8')))));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
