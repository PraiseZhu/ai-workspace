import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  CHECK_FAILED: 2,
  RULE_REJECTED: 3,
});

export const SKILL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export class VsError extends Error {
  constructor(exitCode, ruleCode, message, details = {}) {
    super(message);
    this.name = 'VsError';
    this.exitCode = exitCode;
    this.ruleCode = ruleCode;
    this.details = details;
  }
}

export function resolveHome(env = process.env) {
  return env.HOME || env.USERPROFILE || homedir();
}

export function expandHome(rawPath, env = process.env) {
  const value = String(rawPath ?? '').trim();
  if (!value) return value;
  const home = resolveHome(env);
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(home, value.slice(2));
  }
  return value;
}

export function localValuesPath(env = process.env) {
  if (env.AI_WORKSPACE_LOCAL_VALUES && env.AI_WORKSPACE_LOCAL_VALUES.trim()) {
    return resolve(expandHome(env.AI_WORKSPACE_LOCAL_VALUES.trim(), env));
  }
  return join(resolveHome(env), '.config', 'ai-workspace', 'local-values.json');
}

export function loadLocalValues({ env = process.env, configPath, required = false } = {}) {
  const target = configPath ? resolve(expandHome(configPath, env)) : localValuesPath(env);
  if (!existsSync(target)) {
    if (required) {
      throw new VsError(
        EXIT_CODES.ERROR,
        'MISSING_LOCAL_CONFIG',
        `本机配置文件不存在：${target}（可用环境变量 AI_WORKSPACE_LOCAL_VALUES 指定）`,
        { configPath: target },
      );
    }
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(target, 'utf8'));
  } catch (error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_LOCAL_CONFIG',
      `本机配置文件解析失败（${target}）：${error.message}`,
      { configPath: target },
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_LOCAL_CONFIG',
      `本机配置文件顶层必须是 JSON 对象：${target}`,
      { configPath: target },
    );
  }
  return parsed;
}

function formatKeyPath(keyPath) {
  if (typeof keyPath === 'string') return keyPath;
  return keyPath
    .map((part, idx) => {
      if (idx === 0) return part;
      return /^[A-Za-z0-9_]+$/.test(part) ? `.${part}` : `["${part}"]`;
    })
    .join('');
}

export function getRequiredLocalValue(keyPath, { env = process.env, configPath } = {}) {
  const parts = Array.isArray(keyPath) ? keyPath : String(keyPath).split('.');
  const label = formatKeyPath(parts);
  const target = configPath ? resolve(expandHome(configPath, env)) : localValuesPath(env);
  let values;
  try {
    values = loadLocalValues({ env, configPath: target, required: true });
  } catch (error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_LOCAL_KEY',
      `读取本机配置键 ${label} 失败：${error.message}`,
      { key: label, configPath: target },
    );
  }
  let current = values;
  for (const part of parts) {
    if (current && typeof current === 'object' && Object.prototype.hasOwnProperty.call(current, part)) {
      current = current[part];
    } else {
      current = undefined;
      break;
    }
  }
  if (typeof current !== 'string' || !current.trim()) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_LOCAL_KEY',
      `本机配置缺少必填键 ${label}（配置文件：${target}）`,
      { key: label, configPath: target },
    );
  }
  return current.trim();
}

export function resolveVideoLibraryDir({ env = process.env, configPath } = {}) {
  if (env.VIDEO_STUDIO_LIB_DIR && env.VIDEO_STUDIO_LIB_DIR.trim()) {
    return resolve(expandHome(env.VIDEO_STUDIO_LIB_DIR.trim(), env));
  }
  const raw = getRequiredLocalValue(['paths', 'video_library'], { env, configPath });
  return resolve(expandHome(raw, env));
}

export function resolveVideoApprovalsDir({ env = process.env, configPath } = {}) {
  if (env.VIDEO_STUDIO_APPROVALS_DIR && env.VIDEO_STUDIO_APPROVALS_DIR.trim()) {
    return resolve(expandHome(env.VIDEO_STUDIO_APPROVALS_DIR.trim(), env));
  }
  const raw = getRequiredLocalValue(['paths', 'video_approvals'], { env, configPath });
  return resolve(expandHome(raw, env));
}

export function resolveDirectorDeviceId({ env = process.env, configPath } = {}) {
  return getRequiredLocalValue(['device_ids', 'm4-pro'], { env, configPath });
}

export function resolveStateDir({ env = process.env } = {}) {
  if (env.VIDEO_STUDIO_STATE_DIR && env.VIDEO_STUDIO_STATE_DIR.trim()) {
    return resolve(expandHome(env.VIDEO_STUDIO_STATE_DIR.trim(), env));
  }
  return join(resolveHome(env), '.local', 'state', 'video-studio');
}

export function resolveSeriesBiblePath(series, { env = process.env, configPath } = {}) {
  if (!series || typeof series !== 'string' || !series.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_SERIES', '系列名不能为空');
  }
  const libDir = resolveVideoLibraryDir({ env, configPath });
  return join(libDir, 'data', 'series', series.trim(), 'bible.json');
}

export function parseCliArgs(argv, { booleanFlags = [], arrayFlags = [] } = {}) {
  const boolSet = new Set(booleanFlags);
  const arrSet = new Set(arrayFlags);
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      let key;
      let val;
      if (eqIdx !== -1) {
        key = token.slice(2, eqIdx);
        val = token.slice(eqIdx + 1);
      } else {
        key = token.slice(2);
        if (boolSet.has(key)) {
          val = true;
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          val = argv[++i];
        } else {
          val = '';
        }
      }
      if (arrSet.has(key)) {
        if (!Array.isArray(flags[key])) flags[key] = [];
        flags[key].push(val);
      } else if (Object.prototype.hasOwnProperty.call(flags, key)) {
        if (Array.isArray(flags[key])) {
          flags[key].push(val);
        } else {
          flags[key] = [flags[key], val];
        }
      } else {
        flags[key] = val;
      }
    } else if (token === '-h') {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }
  return { flags, positionals };
}

// 有 films 目录的仓库使用多片结构。旧版单片项目保持原路径。
export function newFilmPath(root, codename) {
  const films = join(root, 'films');
  if (!existsSync(films)) return root;
  if (!lstatSync(films).isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(codename || '')) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_FILM_PATH', '需要真实的 films 目录和安全的 --codename');
  }
  return join(films, codename);
}
