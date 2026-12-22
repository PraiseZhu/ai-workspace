import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function watch({ tokens, running }, file) {
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('读不到上下文用量');
  if (typeof running !== 'boolean') throw new Error('读不到主会话运行状态');
  if (!file) throw new Error('需要独立的换班状态文件');
  // 排他的临时文件同时充当锁，避免两个轮询同时发出提醒。
  const lock = file + '.pending';
  writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
  let next;
  try {
    let last = 'low';
    try {
      last = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!['low', 'waiting', 'sent'].includes(last)) throw new Error('换班状态损坏');
    next = tokens < 300_000 ? 'low' : last === 'sent' ? 'sent' : running ? 'waiting' : 'sent';
    writeFileSync(lock, next);
    renameSync(lock, file);
    if (last !== 'sent' && next === 'sent') return '主会话上下文已达 30 万，请先更新任务总表再压缩，准备换班。';
    return '';
  } catch (error) {
    unlinkSync(lock);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const message = watch(JSON.parse(readFileSync(0, 'utf8')), process.argv[2]);
  if (message) console.log(message);
}
