// 本机配置读取：设备编号、内部域名这类真实值不进仓，只放每台电脑的
// ~/.config/ai-workspace/local-values.json（环境变量 AI_WORKSPACE_LOCAL_VALUES 可覆盖路径）。
// 读不到文件、文件不是 JSON 对象或缺键时抛错，由入口报错退出；不在代码里内置真实值兜底。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const LOCAL_VALUES_ENV = 'AI_WORKSPACE_LOCAL_VALUES';
const DEVICE_PLACEHOLDER = /^<device-id:([\w-]+)>$/;

export function localValuesPath(env = process.env, home = homedir()) {
  return env[LOCAL_VALUES_ENV] || join(home, '.config', 'ai-workspace', 'local-values.json');
}

export function readLocalValues({ env = process.env, home } = {}) {
  const path = localValuesPath(env, home);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`缺本机配置 ${path}（${err.code || err.message}）：扫地僧需要 device_ids、internal_hosts 才能运行，按 tools/lethe/README.md「本机配置」补齐后再跑`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`本机配置 ${path} 不是合法 JSON（${err.message}）`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`本机配置 ${path} 顶层必须是 JSON 对象`);
  return { path, values: parsed };
}

/** 取 <顶层键>.<名字> 的非空字符串；缺文件或缺键都抛错。 */
export function requireLocalValue(section, name, opts) {
  const { path, values } = readLocalValues(opts);
  const value = values?.[section]?.[name];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`本机配置 ${path} 缺 ${section}.${name}`);
  return value.trim();
}

/** 公司 Git 域名（判 GitLab 远端用）；优先读显式参数或环境变量 LETHE_COMPANY_GIT_HOST，缺省再读本机配置。 */
export function companyGitHost(opts) {
  if (typeof opts?.companyGitHost === 'string' && opts.companyGitHost.trim()) {
    return opts.companyGitHost.trim();
  }
  const envHost = (opts?.env ?? process.env)?.LETHE_COMPANY_GIT_HOST;
  if (typeof envHost === 'string' && envHost.trim()) {
    return envHost.trim();
  }
  return requireLocalValue('internal_hosts', 'company_git_host', opts);
}

/** 把工作站配置里的 <device-id:设备别名> 占位换成本机配置 device_ids.<设备别名> 的真实编号。 */
export function resolveDeviceIds(workstations, opts) {
  return (workstations || []).map((dev) => {
    const match = DEVICE_PLACEHOLDER.exec(String(dev?.cindyDeviceId ?? ''));
    if (!match) return dev;
    return { ...dev, cindyDeviceId: requireLocalValue('device_ids', match[1], opts) };
  });
}

