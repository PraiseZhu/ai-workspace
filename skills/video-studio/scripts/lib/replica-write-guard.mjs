// 由 replica run 通过 NODE_OPTIONS 预加载。只记录根名称、相对路径和操作，不保存参数与环境值。
import childProcess from 'node:child_process';
import fs from 'node:fs';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';

const configKey = 'VIDEO_STUDIO_REPLICA_WRITE_GUARD_CONFIG';
const configPath = process.env[configKey];
if (configPath) install(JSON.parse(fs.readFileSync(configPath, 'utf8')));

function install({ roots, logPath, nonce, preload, offline }) {
  const open = fs.openSync;
  const close = fs.closeSync;
  const write = fs.writeSync;
  const fatal = process.exit.bind(process);
  function record(event) {
    try {
      const line = Buffer.from(JSON.stringify({ ...event, pid: process.pid, nonce }) + '\n');
      const fd = open(logPath, 'a');
      try {
        if (write(fd, line) !== line.length) throw new Error('写入记录不完整');
      } finally {
        close(fd);
      }
    } catch {
      // 不允许业务代码吞掉记录器自身的故障。
      fatal(125);
    }
  }
  const protectedPaths = roots.flatMap(({ root, raw, canonical }) =>
    [...new Set([raw, canonical].filter(Boolean))].map(path => ({ root, path })),
  ).sort((a, b) => b.path.length - a.path.length);
  const artifacts = new Set([configPath, logPath, fileURLToPath(import.meta.url)]);
  const pathsByFd = new Map();
  function pathString(value) {
    if (value instanceof URL) return fileURLToPath(value);
    if (Buffer.isBuffer(value)) return value.toString();
    if (typeof value === 'number') return pathsByFd.get(value);
    if (typeof value?.fd === 'number') return pathsByFd.get(value.fd);
    return typeof value === 'string' ? value : null;
  }
  // 目标可能尚不存在，解析最长已存在的父目录。
  function canonical(path) {
    const tail = [];
    while (true) {
      try {
        return join(fs.realpathSync.native(path), ...tail);
      } catch {
        const parent = dirname(path);
        if (parent === path) return join(path, ...tail);
        tail.unshift(basename(path));
        path = parent;
      }
    }
  }
  function match(value, cwd = process.cwd()) {
    const text = pathString(value);
    if (!text || text.includes('\0')) return null;
    const raw = resolve(cwd, text);
    for (const candidate of [raw, canonical(raw)]) {
      if (artifacts.has(candidate)) return { root: 'guard', path: basename(candidate) };
      for (const entry of protectedPaths) {
        if (candidate === entry.path || candidate.startsWith(entry.path + sep)) {
          return { root: entry.root, path: relative(entry.path, candidate) || '.' };
        }
      }
    }
    return null;
  }
  function reject(op, hits) {
    const unique = new Map();
    for (const hit of hits) if (hit) unique.set(JSON.stringify(hit), hit);
    if (!unique.size) return;
    for (const hit of unique.values()) record({ type: 'write', op, ...hit });
    return Object.assign(new Error('复制品步骤禁止访问写保护目标：' + op), { code: 'EACCES' });
  }
  const { O_WRONLY, O_RDWR, O_APPEND, O_TRUNC, O_CREAT } = fs.constants;
  function writable(flags) {
    return typeof flags === 'number'
      ? Boolean(flags & (O_WRONLY | O_RDWR | O_APPEND | O_TRUNC | O_CREAT))
      : typeof flags === 'string' && /[wa+]/.test(flags);
  }
  function remember(fd, path) {
    if (typeof fd === 'number' && path) pathsByFd.set(fd, resolve(path));
  }
  function wrapFs(api, name, style, targets) {
    const original = api[name];
    if (typeof original !== 'function') return;
    api[name] = function (...args) {
      const paths = targets(args);
      const error = reject(name, paths.map(value => match(value)));
      if (error) {
        if (style === 'promise') return Promise.reject(error);
        if (style === 'callback' && typeof args.at(-1) === 'function') return void queueMicrotask(() => args.at(-1)(error));
        throw error;
      }
      if (name === 'open' || name === 'openSync') {
        const path = pathString(args[0]);
        if (style === 'callback' && typeof args.at(-1) === 'function') {
          const callback = args.at(-1);
          args[args.length - 1] = (err, fd) => { if (!err) remember(fd, path); callback(err, fd); };
        }
        const result = original.apply(this, args);
        if (style === 'sync') remember(result, path);
        if (style === 'promise') return result.then(handle => {
          remember(handle.fd, path);
          const fd = handle.fd;
          for (const method of ['write', 'writev', 'writeFile', 'appendFile', 'chmod', 'chown', 'truncate', 'utimes', 'createWriteStream']) {
            const fn = handle[method];
            if (typeof fn !== 'function') continue;
            handle[method] = function (...values) {
              const denied = reject('FileHandle.' + method, [match(fd)]);
              if (!denied) return fn.apply(this, values);
              if (method === 'createWriteStream') throw denied;
              return Promise.reject(denied);
            };
          }
          handle.once('close', () => pathsByFd.delete(fd));
          return handle;
        });
        return result;
      }
      return original.apply(this, args);
    };
  }
  function patch(name, targets = args => [args[0]]) {
    wrapFs(fs, name + 'Sync', 'sync', targets);
    wrapFs(fs, name, 'callback', targets);
    wrapFs(promises, name, 'promise', targets);
  }
  for (const name of [
    'writeFile', 'appendFile', 'truncate', 'unlink', 'rm', 'rmdir', 'mkdir', 'mkdtemp', 'mkdtempDisposable',
    'chmod', 'chown', 'lchmod', 'lchown', 'utimes', 'lutimes', 'write', 'writev', 'ftruncate', 'fchmod', 'fchown', 'futimes',
  ]) patch(name);
  for (const name of ['rename', 'link']) patch(name, args => args.slice(0, 2));
  for (const name of ['copyFile', 'cp', 'symlink']) patch(name, args => [args[1]]);
  patch('open', args => writable(args[1]) ? [args[0]] : []);
  for (const name of ['close', 'closeSync']) {
    const original = fs[name];
    fs[name] = function (fd, ...rest) {
      pathsByFd.delete(fd);
      return original.call(this, fd, ...rest);
    };
  }
  const streamTargets = ([path, options]) => [options?.fd ?? path];
  wrapFs(fs, 'createWriteStream', 'sync', streamTargets);
  fs.WriteStream = new Proxy(fs.WriteStream, {
    construct(target, args, newTarget) {
      const error = reject('WriteStream', streamTargets(args).map(value => match(value)));
      if (error) throw error;
      return Reflect.construct(target, args, newTarget);
    },
  });
  fs.FileWriteStream = fs.WriteStream;

  // 非 Node 以启动时可见的路径为准，不解析各解释器的语言。每个字段可出现多个目标。
  function references(text, cwd) {
    if (typeof text !== 'string' || !text) return [];
    const hits = [];
    // 命令字符串中的带引号或转义路径。只检查参数本身，不执行命令替换。
    if (/\s/.test(text) && !protectedPaths.some(entry => text.startsWith(entry.path + sep))) {
      for (const part of text.matchAll(/"([^"]*)"|'([^']*)'|((?:\\.|[^\s"';|&])+)/g)) {
        const word = (part[1] ?? part[2] ?? part[3]).replace(/\\ /g, ' ').replace(/^(?:--?)?[\w.-]+=/, '');
        if (word.startsWith('/') || word.startsWith('../') || word.startsWith('./')) hits.push(match(word, cwd));
      }
    }
    // 单个 argv 或环境变量值可含空格。不要再把完整文件名按空格拆成另一条路径。
    const value = text.replace(/^(?:--?)?[\w.-]+=/, '');
    if (value.startsWith('file:')) {
      try { return [match(fileURLToPath(value), cwd)]; } catch { /* 继续检查嵌入路径 */ }
    }
    if (/^(?:\/|\.{1,2}\/)/.test(value) && !/[;"'|&]/.test(value)) {
      const exact = value.split(/:(?=\/)/).map(part => match(part, cwd));
      if (exact.some(Boolean)) return exact;
      if (hits.some(Boolean)) return hits;
    }
    if (/^[\w.-]+\//.test(value)) hits.push(match(value, cwd));
    for (const { path } of protectedPaths) {
      let offset = 0;
      for (;;) {
        const at = text.indexOf(path, offset);
        if (at < 0) break;
        offset = at + path.length;
        if (at && !/[\s"'=(:,]/.test(text[at - 1])) continue;
        const rest = text.slice(offset);
        if (rest && !/^[\/\s"'=:;,)]/.test(rest)) continue;
        const quote = text[at - 1];
        const end = quote === '"' || quote === "'" ? rest.indexOf(quote) : rest.search(/[\s"'|;:,)]/);
        hits.push(match(path + (rest.startsWith('/') ? rest.slice(0, end < 0 ? undefined : end) : ''), cwd));
      }
    }
    return hits;
  }
  function childOptions(command, argv, options, shell = false) {
    const env = { ...(options.env ?? process.env) };
    const cwd = resolve(pathString(options.cwd) || process.cwd());
    const executable = shell ? (typeof shell === 'string' ? shell : '/bin/sh') : String(command);
    const name = basename(executable);
    const node = !shell && (executable === process.execPath || /^(node|nodejs)(\.exe)?$/i.test(name));
    if (!node) {
      const hits = [match(cwd), executable.includes("/") ? match(executable, cwd) : null];
      for (const text of argv) hits.push(...references(text, cwd));
      for (const [key, value] of Object.entries(env)) {
        if (key === configKey && value === configPath) continue;
        const text = key === 'NODE_OPTIONS' ? String(value).replace('--import=' + preload, '') : value;
        hits.push(...references(text, cwd));
      }
      const error = reject('child_process.' + name, hits);
      if (error) return { error };
    }
    env[configKey] = configPath;
    const current = env.NODE_OPTIONS || '';
    env.NODE_OPTIONS = [preload, offline].filter(url => !current.split(/\s+/).includes('--import=' + url))
      .map(url => '--import=' + url).concat(current).join(' ').trim();
    return { env, name, node };
  }
  function launched(info, pid) {
    if (pid && !info.node) record({ type: 'child', command: info.name, child_pid: pid });
  }
  const proto = childProcess.ChildProcess.prototype;
  const spawn = proto.spawn;
  proto.spawn = function (options) {
    const env = Object.fromEntries((options.envPairs ?? []).map(pair => {
      const i = pair.indexOf('=');
      return [pair.slice(0, i), pair.slice(i + 1)];
    }));
    const info = childOptions(options.file, options.args, { cwd: options.cwd, env });
    if (info.error) throw info.error;
    const result = spawn.call(this, { ...options, envPairs: Object.entries(info.env).map(([k, v]) => k + '=' + v) });
    launched(info, this.pid);
    return result;
  };
  for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
    const original = childProcess[name];
    childProcess[name] = function (command, ...rest) {
      const hasArgs = Array.isArray(rest[0]);
      const index = hasArgs ? 1 : 0;
      const options = rest[index] || {};
      const shell = name === 'execSync' ? options.shell || true : options.shell;
      const info = childOptions(command, [command, ...(hasArgs ? rest[0] : [])], options, shell);
      if (info.error) {
        if (name === 'spawnSync') return { error: info.error, status: null, signal: null, pid: 0 };
        throw info.error;
      }
      rest[index] = { ...options, env: info.env };
      try {
        const result = original.call(this, command, ...rest);
        if (name === 'spawnSync') launched(info, result.pid);
        else if (!info.node) record({ type: 'child', command: info.name });
        return result;
      } catch (error) {
        launched(info, error.pid);
        throw error;
      }
    };
  }
  syncBuiltinESMExports();
  record({ type: 'ready', main: isMainThread });
}
