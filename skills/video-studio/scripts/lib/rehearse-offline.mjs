// 仅在同步演练期间安装。子命令通过 NODE_OPTIONS 继承，同一复制品共用计数。
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import dns from 'node:dns';
import net from 'node:net';
import dgram from 'node:dgram';

export function blockRehearsalNetwork(counter) {
  const restore = [];
  function denied() {
    appendFileSync(counter, '1');
    throw Object.assign(new Error('离线演练禁止联网'), { code: 'ERR_REHEARSAL_OFFLINE' });
  }
  function block(object, key) {
    const original = object[key];
    if (typeof original !== 'function') return;
    restore.push(() => { object[key] = original; });
    object[key] = denied;
  }
  block(net.Socket.prototype, 'connect');
  block(dgram.Socket.prototype, 'send');
  block(dgram.Socket.prototype, 'connect');
  block(globalThis, 'fetch');
  for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const key of Object.getOwnPropertyNames(api)) {
      if (/^(lookup|resolve|reverse)/.test(key)) block(api, key);
    }
  }
  syncBuiltinESMExports();
  return () => {
    for (const undo of restore.reverse()) undo();
    syncBuiltinESMExports();
  };
}

if (new URL(import.meta.url).search === '?preload' && process.env.VIDEO_STUDIO_REHEARSE_OFFLINE === '1' && process.env.VIDEO_STUDIO_NETWORK_COUNTER) {
  blockRehearsalNetwork(process.env.VIDEO_STUDIO_NETWORK_COUNTER);
}
