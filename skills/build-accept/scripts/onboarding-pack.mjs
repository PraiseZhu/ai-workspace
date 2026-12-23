import { isIPv6 } from 'node:net';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { randomUUID } from 'node:crypto';

function source(name, file) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)).trim();
  } catch {
    throw new Error('缺少或读不到' + name);
  }
}

// 冒号可能是字段分隔符，也可能属于地址。按合法地址的最大长度检查各段。
function containsIPv6(token) {
  if (!token.includes(':')) return false;
  for (let start = 0; start < token.length; start++) {
    if (start && token[start - 1] !== ':') continue;
    for (let end = start + 2; end <= Math.min(start + 39, token.length); end++) {
      if (end !== token.length && token[end] !== ':') continue;
      const candidate = token.slice(start, end);
      if (/[a-f\d]/i.test(candidate) && isIPv6(candidate)) return true;
    }
  }
  return false;
}

function section(name, value) {
  if (!value) throw new Error('缺少' + name);
  // 上游只给脱敏副本。这里再拦截常见标识，报错不回显原文。
  const identifiers = /@(?=[\p{L}\p{N}_-])|(?:\d{1,3}\.){3}\d{1,3}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[a-f\d]{16,}|(?:会话号?|设备号?|账号|同事|姓名|session|device|account)(?:[_ -]?id|编号)?["'\s]*(?:[=：]|:(?!:))/iu;
  const normalized = value.normalize('NFKC');
  const addresses = normalized.match(/[a-z\d_:]+/gi) ?? [];
  if (identifiers.test(normalized) || addresses.some(containsIPv6)) throw new Error(name + '含疑似身份信息，请先脱敏');
  return '## ' + name + '\n\n' + value;
}

export function buildPack(devices, grant, tasks, output, guide = new URL('../references/onboarding.md', import.meta.url)) {
  const doc = source('专属规矩和先例表', guide);
  function extract(title) {
    return doc.split(/^## /m).find(s => s.trimEnd().split(/\r?\n/)[0] === title)
      ?.slice(title.length).trim();
  }
  const body = [
    section('设备红线', source('设备红线', devices)),
    section('授权原话', source('授权原话', grant)),
    section('先例表', extract('先例表')),
    section('专属规矩', extract('Opus 5.6 专属规矩')),
    section('当前任务总表', source('当前任务总表', tasks)),
  ].join('\n\n') + '\n';
  if (Buffer.byteLength(body) > 12_000) throw new Error('上岗包超过 12 KB，请精简来源');
  if (!output) throw new Error('缺少独立的输出文件路径');
  const target = statSync(output, { throwIfNoEntry: false });
  if (target && [devices, grant, tasks, guide].some(file => {
    const input = statSync(file);
    return input.dev === target.dev && input.ino === target.ino;
  })) throw new Error('输出不能覆盖输入文件');
  const temp = output + '.' + randomUUID();
  writeFileSync(temp, body, { mode: 0o600, flag: 'wx' });
  try { renameSync(temp, output); }
  catch (error) { rmSync(temp, { force: true }); throw error; }
}

if (isMain(import.meta.url)) {
  buildPack(...process.argv.slice(2, 6));
}
