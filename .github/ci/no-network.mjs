// Loaded through NODE_OPTIONS for every Node skill test.
// Keep local loopback and Unix sockets available for test fixtures while
// rejecting outbound DNS and socket connections with a stable error code.

import dns from 'node:dns';
import dgram from 'node:dgram';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const LOCAL_HOSTS = new Set(['localhost', '0.0.0.0', '::', '[::]']);

export function isLocalHost(host) {
  if (host === undefined || host === null || host === '') return true;
  const normalized = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (LOCAL_HOSTS.has(normalized)) return true;
  if (net.isIP(normalized) === 4) return normalized.startsWith('127.');
  if (net.isIP(normalized) === 6) return normalized === '::1' || normalized.startsWith('::ffff:127.');
  return false;
}

function blocked(target) {
  const error = new Error(
    `ERR_TEST_NETWORK_BLOCKED: 测试禁止连接外部网络（${target}），只允许 127.0.0.1、::1、localhost 和 Unix 套接字`,
  );
  error.code = 'ERR_TEST_NETWORK_BLOCKED';
  return error;
}

export function connectTarget(args) {
  let first = args[0];
  if (Array.isArray(first)) first = first[0];
  if (first && typeof first === 'object') {
    if (typeof first.path === 'string' && first.path.length > 0) return { local: true };
    const host = first.host ?? first.hostname;
    return { local: isLocalHost(host), target: `${host ?? 'localhost'}:${first.port}` };
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { local: true };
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

const originalPromisesLookup = dns.promises.lookup;
dns.promises.lookup = async function guardedPromisesLookup(hostname, ...rest) {
  if (!isLocalHost(hostname)) throw blocked(String(hostname));
  return originalPromisesLookup.call(this, hostname, ...rest);
};

for (const method of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse', 'resolveTlsa']) {
  const original = dns.promises[method];
  if (typeof original !== 'function') continue;
  dns.promises[method] = async function guardedResolve(hostname, ...rest) {
    if (!isLocalHost(hostname)) throw blocked(String(hostname));
    return original.call(this, hostname, ...rest);
  };
}

const RESOLVE_METHODS = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse', 'resolveTlsa'];

function guardResolve(original) {
  return function guardedResolve(hostname, ...rest) {
    if (!isLocalHost(hostname)) throw blocked(String(hostname));
    return original.call(this, hostname, ...rest);
  };
}

for (const method of RESOLVE_METHODS) {
  const original = dns[method];
  if (typeof original === 'function') dns[method] = guardResolve(original);
}

for (const method of RESOLVE_METHODS) {
  const original = dns.Resolver?.prototype?.[method];
  if (typeof original === 'function') dns.Resolver.prototype[method] = guardResolve(original);
}

const originalLookupService = dns.lookupService;
dns.lookupService = function guardedLookupService(address, ...rest) {
  if (!isLocalHost(address)) throw blocked(String(address));
  return originalLookupService.call(this, address, ...rest);
};

const promiseResolver = dns.promises.Resolver;
for (const method of RESOLVE_METHODS) {
  const original = promiseResolver?.prototype?.[method];
  if (typeof original === 'function') promiseResolver.prototype[method] = guardResolve(original);
}

const originalPromisesLookupService = dns.promises.lookupService;
if (typeof originalPromisesLookupService === 'function') {
  dns.promises.lookupService = async function guardedPromisesLookupService(address, ...rest) {
    if (!isLocalHost(address)) throw blocked(String(address));
    return originalPromisesLookupService.call(this, address, ...rest);
  };
}

function dgramTarget(args) {
  const first = args[0];
  const isMessage = typeof first === 'string' || Buffer.isBuffer(first)
    || first instanceof ArrayBuffer || ArrayBuffer.isView(first);
  if (first && typeof first === 'object' && !isMessage) {
    return { local: isLocalHost(first.address), target: `${first.address ?? 'localhost'}:${first.port}` };
  }
  const hasOffset = args.length >= 5 && typeof args[1] === 'number' && typeof args[2] === 'number';
  const candidate = hasOffset ? args[4] : args[2];
  const address = typeof candidate === 'string' ? candidate : undefined;
  const port = hasOffset ? args[3] : args[1];
  return { local: isLocalHost(address), target: `${address ?? 'localhost'}:${port}` };
}

const originalDgramSend = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function guardedSend(...args) {
  const where = dgramTarget(args);
  if (!where.local) throw blocked(where.target);
  return originalDgramSend.apply(this, args);
};

const originalDgramConnect = dgram.Socket.prototype.connect;
dgram.Socket.prototype.connect = function guardedDgramConnect(...args) {
  const [port, maybeAddress] = args;
  const address = typeof maybeAddress === 'string' ? maybeAddress : undefined;
  if (!isLocalHost(address)) throw blocked(`${address ?? 'localhost'}:${port}`);
  return originalDgramConnect.apply(this, args);
};

syncBuiltinESMExports();
