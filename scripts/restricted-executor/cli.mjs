#!/usr/bin/env node
// @ts-check
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT_CODES,
  RestrictedExecutorError,
  probeIsolationCapability,
  validateTaskManifest,
} from './index.mjs';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command, flags };
}

function readJsonArg(raw, label) {
  if (!raw || raw === true) {
    throw new RestrictedExecutorError(EXIT_CODES.ERROR, 'MISSING_ARG', `缺少必需参数 --${label}`);
  }
  const text = String(raw).trim();
  const body = text.startsWith('{') || text.startsWith('[') ? text : readFileSync(resolve(text), 'utf8');
  try {
    return JSON.parse(body);
  } catch (err) {
    throw new RestrictedExecutorError(EXIT_CODES.CHECK_FAILED, 'INVALID_JSON', `--${label} 不是合法 JSON：${err.message}`);
  }
}

const USAGE = `用法：node scripts/restricted-executor/cli.mjs <probe|validate|admit|run|receive> [选项]

子命令：
  probe [--json]
    探测当前主机经实测通过的 OS 级隔离能力；缺失时返回 available=false 并标明 gap。
  validate --manifest <文件或JSON> [--json]
    校验受限创作任务清单（SC1 + SC2 默认拒绝）。
  admit / run / receive 已关闭。文件不能证明真实宿主身份，也无法传递主控持有的一次性启动凭证。`;

export function runCli(argv = process.argv.slice(2)) {
  const { command, flags } = parseArgs(argv);
  if (!command || command === '--help' || command === '-h' || flags.help) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT_CODES.OK;
  }

  try {
    let result;
    if (command === 'probe') {
      result = probeIsolationCapability();
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.available ? EXIT_CODES.OK : EXIT_CODES.POLICY_REJECTED;
    }

    if (command === 'validate') {
      const manifest = readJsonArg(flags.manifest, 'manifest');
      result = validateTaskManifest(manifest);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return EXIT_CODES.OK;
    }

    if (command === 'admit' || command === 'run' || command === 'receive') {
      throw new RestrictedExecutorError(EXIT_CODES.POLICY_REJECTED, 'HOST_ATTESTATION_UNAVAILABLE',
        '未接入可信宿主身份与派工证明，禁止通过文件启动或接收');
    }

    throw new RestrictedExecutorError(EXIT_CODES.ERROR, 'UNKNOWN_COMMAND', `未知子命令：${command}`);
  } catch (err) {
    if (err instanceof RestrictedExecutorError) {
      process.stderr.write(`${JSON.stringify({ ok: false, code: err.code, message: err.message, details: err.details })}\n`);
      return err.exitCode;
    }
    process.stderr.write(`${JSON.stringify({ ok: false, code: 'INTERNAL_ERROR', message: err?.message || String(err) })}\n`);
    return EXIT_CODES.ERROR;
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
  }
}

if (isDirectRun()) {
  process.exitCode = runCli();
}
