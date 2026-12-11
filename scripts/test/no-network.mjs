// scripts/test/no-network.mjs — loaded into every test process by scripts/test/run.mjs (NODE_OPTIONS=--import=...).
//
// 测试不连外网：net.Socket.prototype.connect、dns.lookup 与 dns.promises.lookup 只放行 127.0.0.1、::1、localhost 和 Unix 套接字，
// 其他目标同步抛出 code 为 ERR_TEST_NETWORK_BLOCKED 的错误。http、https、tls、fetch 都经这两处，一并拦住。
// 只管本 Node 进程及继承 NODE_OPTIONS 的 Node 子进程；git、curl 这类非 Node 子进程不在此列。

import dns from 'node:dns';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const LOCAL_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

export function isLocalHost(host) {
  if (host === undefined || host === null || host === '') return true; // net defaults to localhost
  return LOCAL_HOSTS.has(String(host).toLowerCase());
}

function blocked(target) {
  const err = new Error(`ERR_TEST_NETWORK_BLOCKED: 测试禁止连接外部网络（${target}），只允许 127.0.0.1、::1、localhost 和 Unix 套接字`);
  err.code = 'ERR_TEST_NETWORK_BLOCKED';
  return err;
}

/** Where a Socket#connect call is going: { local: true } for Unix sockets / loopback, else { local: false, target }. */
export function connectTarget(args) {
  let first = args[0];
  // net.connect() normalizes its arguments into [options, cb] before calling socket.connect().
  if (Array.isArray(first)) first = first[0];
  if (first && typeof first === 'object') {
    // net only treats a non-empty path as a Unix socket / pipe; `path: ''` still dials host:port.
    if (typeof first.path === 'string' && first.path.length > 0) return { local: true };
    const host = first.host ?? first.hostname;
    return { local: isLocalHost(host), target: `${host ?? 'localhost'}:${first.port}` };
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { local: true }; // socket.connect(path)
  const host = typeof args[1] === 'string' ? args[1] : undefined;
  return { local: isLocalHost(host), target: `${host ?? 'localhost'}:${first}` };
}

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const where = connectTarget(args);
  if (!where.local) throw blocked(where.target);
  return originalConnect.apply(this, args);
};

const originalLookup = dns.lookup;
dns.lookup = function guardedLookup(hostname, ...rest) {
  if (!isLocalHost(hostname)) throw blocked(String(hostname));
  return originalLookup.call(this, hostname, ...rest);
};

// dns.promises.lookup (also `node:dns/promises`) resolves through c-ares directly, not through dns.lookup.
const originalPromisesLookup = dns.promises.lookup;
dns.promises.lookup = async function guardedPromisesLookup(hostname, ...rest) {
  if (!isLocalHost(hostname)) throw blocked(String(hostname));
  return originalPromisesLookup.call(this, hostname, ...rest);
};

syncBuiltinESMExports();
