import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { runProgramQc } from '../lib/qc-program.mjs';

export const summary = '逐帧程序检查与颗粒分数（输出 program.json，不跑母版和录屏）';
export const usage =
  'vs.mjs qc-program [--film <目录> --shot <镜头号>] [--video <原始片段>] [--endpoint first|last] [--image <关键帧>] [--attempt <N>] [--out <program.json>] [--cuts <帧号,…>] [--expected-events <JSON或文件>] [--expected-audio-onset <秒>] [--expected-frames <帧数>] [--thresholds <阈值.json>] [--json]';

function assertNoEmptyValueFlags(flags, valueFlags) {
  for (const name of valueFlags) {
    if (!Object.prototype.hasOwnProperty.call(flags, name)) continue;
    const raw = flags[name];
    const items = Array.isArray(raw) ? raw : [raw];
    if (items.some((v) => typeof v !== 'string' || !v.trim())) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', `参数 --${name} 缺少有效值`);
    }
  }
}

function parseKnownCuts(raw) {
  if (raw === undefined) return [];
  const values = Array.isArray(raw) ? raw.join(',') : String(raw);
  const parts = values
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_CUTS', '--cuts 不能为空');
  }
  return parts.map((s) => {
    const n = Number(s);
    if (!Number.isInteger(n) || n < 0) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_CUTS', `--cuts 包含无效帧号：${s}`);
    }
    return n;
  });
}

function parseExpectedEventsArg(raw) {
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  if (!text) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', '--expected-events 缺少值');
  }
  let source = text;
  if (!text.startsWith('[') && existsSync(resolve(text))) {
    source = readFileSync(resolve(text), 'utf8');
  }
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_EXPECTED_EVENTS',
      `--expected-events 解析失败：${error.message}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_EXPECTED_EVENTS', '--expected-events 必须是 JSON 数组');
  }
  return parsed;
}

function parseOptionalNumber(raw, flagName) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', `${flagName} 缺少数值`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_NUMBER', `${flagName} 必须是数字：${raw}`);
  }
  return n;
}

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }

  assertNoEmptyValueFlags(flags, [
    'film',
    'shot',
    'video',
    'image',
    'role',
    'attempt',
    'out',
    'cuts',
    'expected-events',
    'expected-audio-onset',
    'expected-frames',
    'thresholds',
  ]);

  const knownCuts = parseKnownCuts(flags.cuts);
  const expectedEvents = parseExpectedEventsArg(flags['expected-events']);
  const expectedAudioOnsetSec = parseOptionalNumber(
    flags['expected-audio-onset'],
    '--expected-audio-onset',
  );
  const expectedFrames = parseOptionalNumber(flags['expected-frames'], '--expected-frames');
  const attempt = parseOptionalNumber(flags.attempt, '--attempt');

  const { report, output_path: outputPath } = runProgramQc({
    filmDir: flags.film,
    shotId: flags.shot,
    videoPath: flags.video,
    imagePath: flags.image,
    endpoint: flags.endpoint,
    role: flags.role,
    attempt,
    outPath: flags.out,
    knownCuts,
    expectedEvents,
    expectedAudioOnsetSec,
    expectedFrames,
    thresholdsPath: flags.thresholds,
    env: ctx.env,
  });

  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify({ ok: report.pass, output_path: outputPath, ...report }, null, 2)}\n`);
  } else {
    const lines = [
      `qc-program pass=${report.pass} auto_pass=${report.auto_pass} calibration=${report.calibration} defects=${report.defects.length}`,
      `suspicious_frames=[${report.suspicious_frames.join(', ')}]`,
    ];
    if (report.checks?.grain?.score !== null && report.checks?.grain?.score !== undefined) {
      lines.push(`grain_score=${report.checks.grain.score} (${report.checks.grain.calibration})`);
    }
    if (outputPath) {
      lines.push(`output=${outputPath}`);
    }
    process.stdout.write(`${lines.join('\n')}\n`);
  }

  return report.pass ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
}
