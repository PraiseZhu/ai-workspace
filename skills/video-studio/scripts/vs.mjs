#!/usr/bin/env node
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { recordPause } from './lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from './lib/paths.mjs';
import { runRehearseCli } from './lib/rehearse.mjs';
import { runReplicaCli } from './lib/replica.mjs';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const COMMANDS_DIR = join(SCRIPTS_DIR, 'commands');

export function discoverCommands(commandsDir = COMMANDS_DIR) {
  if (!existsSync(commandsDir)) return new Map();
  const entries = readdirSync(commandsDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.mjs') && !d.name.startsWith('_'))
    .map((d) => d.name)
    .sort();
  const map = new Map();
  for (const filename of entries) {
    const cmdName = filename.slice(0, -4);
    map.set(cmdName, join(commandsDir, filename));
  }
  return map;
}

export async function runCli(argv = process.argv.slice(2), { commandsDir = COMMANDS_DIR } = {}) {
  const commands = discoverCommands(commandsDir);
  const wantJson = argv.includes('--json');

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    const list = [
      ...['pause', 'resume'].map(name => ({
        name, summary: (name === 'pause' ? '暂停' : '恢复') + ' --film 片子目录 --by 记录人 --quote 用户原话'
          + (name === 'resume' ? ' [--scope preproduction 只恢复开拍前静态出图]' : ''),
      })),
      { name: 'rehearse', summary: '开拍前制作段演练与核对：rehearse run|verify --film <片子目录> [--segment <段号>]' },
      { name: 'replica', summary: '隔离复制品自测与报告核验：replica run|verify --film <片子目录> [--plan <步骤文件>] [--test-key]' },
    ];
    for (const [name, filePath] of commands.entries()) {
      let summary = '';
      try {
        const mod = await import(pathToFileURL(filePath).href);
        summary = mod.summary || '';
      } catch {
        summary = '';
      }
      list.push({ name, summary });
    }
    if (wantJson) {
      process.stdout.write(`${JSON.stringify({ ok: true, commands: list }, null, 2)}\n`);
    } else {
      const lines = ['用法: node scripts/vs.mjs <命令> [参数]', '', '可用命令:'];
      for (const item of list) {
        lines.push(`  ${item.name.padEnd(14)} ${item.summary}`);
      }
      lines.push('', '退出码: 0 成功 | 1 程序错误 | 2 检查不通过 | 3 被规则拒绝');
      process.stdout.write(`${lines.join('\n')}\n`);
    }
    return EXIT_CODES.OK;
  }

  const [cmdName, ...rest] = argv;
  const cmdFile = commands.get(cmdName);
  const control = ['pause', 'resume'].includes(cmdName);
  const isRehearse = cmdName === 'rehearse';
  const isReplica = cmdName === 'replica';
  if (!cmdFile && !control && !isRehearse && !isReplica) {
    const msg = `未知子命令：${cmdName}（可用：${Array.from(commands.keys()).join(', ')}）`;
    if (wantJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, code: 'UNKNOWN_COMMAND', message: msg })}\n`);
    } else {
      process.stderr.write(`[UNKNOWN_COMMAND] ${msg}\n`);
    }
    return EXIT_CODES.ERROR;
  }

  try {
    if (isRehearse) {
      return runRehearseCli(rest, { json: wantJson, env: process.env });
    }
    if (isReplica) {
      return runReplicaCli(rest, { json: wantJson, env: process.env });
    }
    if (control) {
      const { flags } = parseCliArgs(rest, { booleanFlags: ['json'] });
      const result = recordPause(flags.film, cmdName, flags);
      console.log(JSON.stringify(result));
      return EXIT_CODES.OK;
    }
    const mod = await import(pathToFileURL(cmdFile).href);
    if (typeof mod.run !== 'function') {
      throw new VsError(EXIT_CODES.ERROR, 'BAD_COMMAND_MODULE', `子命令模块缺少 run 导出：${cmdName}`);
    }
    const result = await mod.run(rest, { json: wantJson, env: process.env });
    if (typeof result === 'number') {
      return result;
    }
    if (result && typeof result.exitCode === 'number') {
      return result.exitCode;
    }
    return EXIT_CODES.OK;
  } catch (error) {
    if (error instanceof VsError) {
      if (wantJson) {
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: false,
              code: error.ruleCode,
              message: error.message,
              ...error.details,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        process.stderr.write(`[${error.ruleCode}] ${error.message}\n`);
      }
      return error.exitCode;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (wantJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, code: 'INTERNAL_ERROR', message })}\n`);
    } else {
      process.stderr.write(`[INTERNAL_ERROR] ${message}\n`);
    }
    return EXIT_CODES.ERROR;
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectExecution()) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
