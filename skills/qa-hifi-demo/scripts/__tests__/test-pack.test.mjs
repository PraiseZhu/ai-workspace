// test-pack.test.mjs — 测试包工具：插件构建目录改成独立测试身份，能和正式版并存。
//
// SC1：夹具 {id:"demo", name:"Demo", version:"0.1.0"} + --pr 248 --sha abcdef1234
//      → 编号 demo-test、显示名「Demo（测试 #248）」、版本 0.1.0-pr248.abcdef1；
//        其余文件逐字节相同；输入目录前后哈希不变；包内容与输出目录一致。
// SC2：输出编号和输入相同 / 缺 --pr / ghost.json 缺编号 → 退出码 2，不写任何文件。
// 「撤掉就失败」：去掉编号后缀或去掉同编号检查，SC1 / SC2 对应断言立刻失败。

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, lstatSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, isInside, planTestPack, runTestPack, testName, testVersion } from '../test-pack.mjs';

const SCRIPT = resolve(fileURLToPath(new URL('../test-pack.mjs', import.meta.url)));

function sha(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** 目录树快照：相对路径 → sha256 与权限（含隐藏文件）。 */
function treeHashes(root) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs, rel);
      else out[rel] = `${sha(readFileSync(abs))}:${(st.mode & 0o777).toString(8)}`;
    }
  };
  walk(root, '');
  return out;
}

function tmp() {
  return mkdtempSync(join(tmpdir(), 'test-pack-'));
}

function makeFixture(root, manifest = { id: 'demo', name: 'Demo', version: '0.1.0' }) {
  const dir = join(root, 'plugin');
  mkdirSync(join(dir, 'ui', 'assets'), { recursive: true });
  writeFileSync(join(dir, 'ghost.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(dir, 'main.js'), 'module.exports = { hello: "demo" };\n');
  writeFileSync(join(dir, 'ui', 'index.html'), '<!doctype html><title>Demo</title>\n');
  writeFileSync(join(dir, 'ui', 'assets', 'blob.bin'), Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]));
  writeFileSync(join(dir, 'ui', 'assets', 'big.txt'), 'repeat me '.repeat(5000));
  writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho hi\n');
  chmodSync(join(dir, 'run.sh'), 0o755);
  return dir;
}

function runCli(args) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(res.stdout.trim()); } catch {}
  return { status: res.status, json, stdout: res.stdout, stderr: res.stderr };
}

/** 用 Python 标准库独立读 zip，校验包是普通 zip 且内容与输出目录一致。 */
function readZipWithPython(file) {
  const code = [
    'import json, sys, zipfile, hashlib',
    'z = zipfile.ZipFile(sys.argv[1])',
    'bad = z.testzip()',
    'out = {"bad": bad, "entries": {}}',
    'for i in z.infolist():',
    '    out["entries"][i.filename] = {"sha": hashlib.sha256(z.read(i)).hexdigest(), "mode": oct((i.external_attr >> 16) & 0o777)[2:], "dir": i.is_dir()}',
    'print(json.dumps(out))',
  ].join('\n');
  const res = spawnSync('python3', ['-I', '-c', code, file], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

test('SC1 夹具改成测试身份：编号/显示名/版本带 PR 号，其余文件逐字节相同，输入不变', () => {
  const root = tmp();
  try {
    const input = makeFixture(root);
    const before = treeHashes(input);
    const out = join(root, 'out');
    const res = runCli([input, '--pr', '248', '--sha', 'abcdef1234', '--out', out]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.id, 'demo-test');
    assert.equal(res.json.name, 'Demo（测试 #248）');
    assert.equal(res.json.version, '0.1.0-pr248.abcdef1');

    const outDir = res.json.dir;
    assert.equal(outDir, join(out, 'demo-test-0.1.0-pr248.abcdef1'));
    const manifest = JSON.parse(readFileSync(join(outDir, 'ghost.json'), 'utf8'));
    assert.deepEqual(manifest, { id: 'demo-test', name: 'Demo（测试 #248）', version: '0.1.0-pr248.abcdef1' });

    // 输入目录前后哈希（含权限）不变
    assert.deepEqual(treeHashes(input), before);

    // 除 ghost.json 外逐字节相同，权限一致，文件集合相同
    const after = treeHashes(outDir);
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
    for (const rel of Object.keys(before)) {
      if (rel === 'ghost.json') continue;
      assert.equal(after[rel], before[rel], `${rel} 应与输入逐字节相同`);
    }
    assert.equal(statSync(join(outDir, 'run.sh')).mode & 0o777, 0o755);

    // 包：存在、sha256 与打印值一致、内容与输出目录一致
    const pkg = res.json.package;
    assert.equal(pkg, join(out, 'demo-test-0.1.0-pr248.abcdef1.cindy'));
    assert.equal(sha(readFileSync(pkg)), res.json.sha256);
    const zip = readZipWithPython(pkg);
    assert.equal(zip.bad, null);
    assert.deepEqual(Object.keys(zip.entries).sort(), Object.keys(after).sort());
    for (const [rel, info] of Object.entries(zip.entries)) {
      assert.equal(info.dir, false);
      assert.equal(`${info.sha}:${info.mode}`, after[rel], `${rel} 包内内容/权限应与输出目录一致`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SC1 同样输入打出的包字节相同（sha256 可复算）', () => {
  const root = tmp();
  try {
    const input = makeFixture(root);
    const a = runTestPack({ input, pr: '248', sha: 'abcdef1234', out: join(root, 'a') });
    const b = runTestPack({ input, pr: '248', sha: 'abcdef1234', out: join(root, 'b') });
    assert.equal(a.sha256, b.sha256);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [label, manifest, args] of [
  ['输出编号和输入相同（输入已带 -test）', { id: 'demo-test', name: 'Demo', version: '0.1.0' }, ['--pr', '248', '--sha', 'abcdef1234']],
  ['缺 --pr', { id: 'demo', name: 'Demo', version: '0.1.0' }, ['--sha', 'abcdef1234']],
  ['ghost.json 缺编号', { name: 'Demo', version: '0.1.0' }, ['--pr', '248', '--sha', 'abcdef1234']],
  ['缺 --sha', { id: 'demo', name: 'Demo', version: '0.1.0' }, ['--pr', '248']],
  ['--pr 不是正整数', { id: 'demo', name: 'Demo', version: '0.1.0' }, ['--pr', 'abc', '--sha', 'abcdef1234']],
  ['测试编号超过 32 位', { id: 'a'.repeat(30), name: 'Demo', version: '0.1.0' }, ['--pr', '248', '--sha', 'abcdef1234']],
  ['输入 command 已带 -test', { id: 'demo', name: 'Demo', version: '0.1.0', command: 'demo-test' }, ['--pr', '248', '--sha', 'abcdef1234']],
]) {
  test(`SC2 ${label} → 退出码 2，不写任何文件`, () => {
    const root = tmp();
    try {
      const input = makeFixture(root, manifest);
      const before = treeHashes(root);
      const out = join(root, 'out');
      const res = runCli([input, ...args, '--out', out]);
      assert.equal(res.status, 2, res.stdout + res.stderr);
      assert.equal(res.json.ok, false);
      assert.ok(res.json.error);
      assert.equal(existsSync(out), false, '不应建输出目录');
      assert.deepEqual(treeHashes(root), before, '不应写任何文件');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('SC2 不给 --out 时同样不写任何文件（默认输出位置在输入目录旁边）', () => {
  const root = tmp();
  try {
    const input = makeFixture(root, { id: 'demo-test', name: 'Demo', version: '0.1.0' });
    const before = treeHashes(root);
    const res = runCli([input, '--pr', '248', '--sha', 'abcdef1234']);
    assert.equal(res.status, 2);
    assert.deepEqual(treeHashes(root), before);
    assert.deepEqual(readdirSync(root), ['plugin']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('输出目录放在输入目录里面 → 退出码 2，输入不变', () => {
  const root = tmp();
  try {
    const input = makeFixture(root);
    const before = treeHashes(input);
    const res = runCli([input, '--pr', '248', '--sha', 'abcdef1234', '--out', join(input, 'out')]);
    assert.equal(res.status, 2);
    assert.deepEqual(treeHashes(input), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('输出已存在不覆盖 → 退出码 2', () => {
  const root = tmp();
  try {
    const input = makeFixture(root);
    const out = join(root, 'out');
    assert.equal(runCli([input, '--pr', '248', '--sha', 'abcdef1234', '--out', out]).status, 0);
    const before = treeHashes(out);
    const again = runCli([input, '--pr', '248', '--sha', 'abcdef1234', '--out', out]);
    assert.equal(again.status, 2);
    assert.deepEqual(treeHashes(out), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('能和正式版并存：command 加 -test、去掉 githubRelease、locale 显示名也带后缀', () => {
  const root = tmp();
  try {
    const input = makeFixture(root, {
      id: 'demo', name: 'Demo', version: '1.2.0', command: 'demo', githubRelease: 'example/demo',
      locales: { en: 'locales/en.json', 'zh-CN': 'locales/zh-CN.json' },
    });
    mkdirSync(join(input, 'locales'));
    writeFileSync(join(input, 'locales', 'en.json'), JSON.stringify({ name: 'Demo', description: 'x' }));
    writeFileSync(join(input, 'locales', 'zh-CN.json'), JSON.stringify({ description: '只有描述' }));
    const res = runTestPack({ input, pr: '7', sha: 'ABCDEF0123', out: join(root, 'out') });
    const manifest = JSON.parse(readFileSync(join(res.dir, 'ghost.json'), 'utf8'));
    assert.equal(manifest.command, 'demo-test');
    assert.equal('githubRelease' in manifest, false);
    assert.deepEqual(res.removed, ['githubRelease']);
    assert.equal(JSON.parse(readFileSync(join(res.dir, 'locales', 'en.json'), 'utf8')).name, 'Demo (Test #7)');
    // 没有 name 的 locale 文件原样复制
    assert.equal(readFileSync(join(res.dir, 'locales', 'zh-CN.json'), 'utf8'), readFileSync(join(input, 'locales', 'zh-CN.json'), 'utf8'));
    assert.deepEqual(res.rewritten.sort(), ['ghost.json', 'locales/en.json']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('与 Cindy 打包一致：跳过 .git、node_modules、隐藏文件、旧 .cindy 包', () => {
  const root = tmp();
  try {
    const input = makeFixture(root);
    writeFileSync(join(input, 'demo-0.1.0.cindy'), 'old package');
    writeFileSync(join(input, '.DS_Store'), 'x');
    mkdirSync(join(input, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(input, 'node_modules', 'x', 'i.js'), '');
    mkdirSync(join(input, '.git'));
    writeFileSync(join(input, '.git', 'HEAD'), 'ref');
    const res = runTestPack({ input, pr: '248', sha: 'abcdef1234', out: join(root, 'out') });
    assert.deepEqual(res.skipped.sort(), ['.DS_Store', '.git', 'demo-0.1.0.cindy', 'node_modules']);
    const entries = Object.keys(readZipWithPython(res.package).entries);
    assert.ok(entries.every((e) => !e.endsWith('.cindy') && !e.startsWith('.') && !e.startsWith('node_modules')));
    assert.deepEqual(readdirSync(res.dir).sort(), ['ghost.json', 'main.js', 'run.sh', 'ui']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('插件目录里有软链 → 退出码 2', () => {
  const root = tmp();
  try {
    const input = makeFixture(root);
    symlinkSync('/etc/hosts', join(input, 'link'));
    const res = runCli([input, '--pr', '248', '--sha', 'abcdef1234', '--out', join(root, 'out')]);
    assert.equal(res.status, 2);
    assert.equal(existsSync(join(root, 'out')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('版本拼接：已有预发布段、构建元数据、纯数字短提交', () => {
  assert.equal(testVersion('0.1.0', 248, 'abcdef1234'), '0.1.0-pr248.abcdef1');
  assert.equal(testVersion('1.0.0-beta.1', 5, 'abcdef1234'), '1.0.0-beta.1.pr5.abcdef1');
  assert.equal(testVersion('1.0.0+build.7', 5, 'abcdef1234'), '1.0.0-pr5.abcdef1+build.7');
  assert.equal(testVersion('1.0.0', 5, '0123456789'), '1.0.0-pr5.g0123456');
  assert.equal(testVersion('1.0.0', 5, '1234567890'), '1.0.0-pr5.1234567');
  assert.equal(testName('Mivo', 12), 'Mivo（测试 #12）');
  assert.equal(testName('Mivo', 12, 'en'), 'Mivo (Test #12)');
});

test('planTestPack 只校验不写盘', () => {
  const root = tmp();
  try {
    const input = makeFixture(root);
    const before = treeHashes(root);
    const plan = planTestPack({ input, pr: '248', sha: 'abcdef1234', out: join(root, 'out') });
    assert.equal(plan.identity.id, 'demo-test');
    assert.deepEqual(treeHashes(root), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('crc32 与标准值一致', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

// ── 预审修复的回归（撤掉对应修复就失败）──

test('输出目录经软链指到输入目录里尚不存在的子目录 → 退出码 2，输入不变', () => {
  const root = tmp();
  try {
    const input = makeFixture(root);
    symlinkSync(input, join(root, 'link-to-plugin'));
    const before = treeHashes(input);
    const res = runCli([input, '--pr', '248', '--sha', 'abcdef1234', '--out', join(root, 'link-to-plugin', 'newsub')]);
    assert.equal(res.status, 2, res.stdout);
    assert.deepEqual(treeHashes(input), before);
    assert.equal(existsSync(join(input, 'newsub')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('输入目录走真实路径、输出用软链别名落进输入目录 → 退出码 2（同 macOS /tmp 与 /private/tmp 混用）', () => {
  const root = tmp();
  try {
    makeFixture(root);
    const alias = `${root}-alias`;
    symlinkSync(root, alias);
    try {
      const input = join(realpathSync.native(root), 'plugin');
      const before = treeHashes(input);
      const res = runCli([input, '--pr', '248', '--sha', 'abcdef1234', '--out', join(alias, 'plugin', 'a', 'b')]);
      assert.equal(res.status, 2, res.stdout);
      assert.deepEqual(treeHashes(input), before);
    } finally {
      unlinkSync(alias);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const version of ['0.1.0/../../pwn', '0.1.0/sub', '1.0.0-', 'v1.0.0']) {
  test(`版本不是 SemVer（${version}）→ 退出码 2，不写任何文件`, () => {
    const root = tmp();
    try {
      makeFixture(root, { id: 'demo', name: 'Demo', version });
      const before = treeHashes(root);
      const res = runCli([join(root, 'plugin'), '--pr', '1', '--sha', 'abcdef1234', '--out', join(root, 'out', 'nested')]);
      assert.equal(res.status, 2, res.stdout);
      assert.deepEqual(treeHashes(root), before);
      assert.deepEqual(readdirSync(root), ['plugin']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const target of ['ghost.json', './ghost.json']) {
  test(`locale 指向 ghost.json（${target}）→ 退出码 2，不会产出原编号的包`, () => {
    const root = tmp();
    try {
      makeFixture(root, { id: 'demo', name: 'Demo', version: '0.1.0', locales: { en: target } });
      const before = treeHashes(root);
      const res = runCli([join(root, 'plugin'), '--pr', '1', '--sha', 'abcdef1234', '--out', join(root, 'out')]);
      assert.equal(res.status, 2, res.stdout);
      assert.deepEqual(treeHashes(root), before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('面板/主视图/任务页标题也加测试后缀（「添加面板」里分得清），没写 title 的不动', () => {
  const root = tmp();
  try {
    const input = makeFixture(root, {
      id: 'demo', name: 'Demo', version: '0.1.0',
      panel: { title: 'Demo', html: 'ui/index.html' },
      mainView: { title: 'Demo', html: 'ui/index.html' },
      taskView: { html: 'ui/index.html' },
      locales: { en: 'locales/en.json' },
    });
    mkdirSync(join(input, 'locales'));
    writeFileSync(join(input, 'locales', 'en.json'), JSON.stringify({ panel: { title: 'Demo' } }));
    const res = runTestPack({ input, pr: '248', sha: 'abcdef1234', out: join(root, 'out') });
    const manifest = JSON.parse(readFileSync(join(res.dir, 'ghost.json'), 'utf8'));
    assert.equal(manifest.panel.title, 'Demo（测试 #248）');
    assert.equal(manifest.panel.html, 'ui/index.html');
    assert.equal(manifest.mainView.title, 'Demo（测试 #248）');
    assert.deepEqual(manifest.taskView, { html: 'ui/index.html' });
    assert.deepEqual(JSON.parse(readFileSync(join(res.dir, 'locales', 'en.json'), 'utf8')), { panel: { title: 'Demo (Test #248)' } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('带签名文件的构建：测试包不带 cindy-signatures.json（改了 ghost.json 签名必然对不上）', () => {
  const root = tmp();
  try {
    const input = makeFixture(root);
    writeFileSync(join(input, 'cindy-signatures.json'), '{}');
    const res = runTestPack({ input, pr: '248', sha: 'abcdef1234', out: join(root, 'out') });
    assert.ok(res.removed.includes('cindy-signatures.json'));
    assert.equal(existsSync(join(res.dir, 'cindy-signatures.json')), false);
    assert.equal('cindy-signatures.json' in readZipWithPython(res.package).entries, false);
    assert.equal(existsSync(join(input, 'cindy-signatures.json')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 合并前单审修复的回归（撤掉对应修复就失败）──

const SKILL_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

test('经软链路径运行 CLI（各机技能目录是软链装的）：合法参数照常产出，缺参退出码 2', () => {
  const root = tmp();
  try {
    const input = makeFixture(root);
    const link = join(root, 'skill-link');
    symlinkSync(SKILL_ROOT, link);
    const viaLink = join(link, 'scripts', 'test-pack.mjs');
    const ok = spawnSync(process.execPath, [viaLink, input, '--pr', '248', '--sha', 'abcdef1234', '--out', join(root, 'out')], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const json = JSON.parse(ok.stdout.trim());
    assert.equal(json.id, 'demo-test');
    assert.equal(existsSync(json.package), true);
    const bad = spawnSync(process.execPath, [viaLink, input, '--sha', 'abcdef1234', '--out', join(root, 'out2')], { encoding: 'utf8' });
    assert.equal(bad.status, 2, bad.stdout + bad.stderr);
    assert.equal(JSON.parse(bad.stdout.trim()).ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [label, outOf] of [
  ['<输入目录>/..out', (input) => join(input, '..out')],
  ['<输入目录>/...', (input) => join(input, '...')],
  ['<指向输入目录的软链>/..out', (input, root) => { const l = join(root, 'link-in'); symlinkSync(input, l); return join(l, '..out'); }],
]) {
  test(`输出放在 ${label}（名字以 .. 开头的子目录仍在输入目录里）→ 退出码 2，输入不变`, () => {
    const root = tmp();
    try {
      const input = makeFixture(root);
      const out = outOf(input, root);
      const before = treeHashes(input);
      const res = runCli([input, '--pr', '248', '--sha', 'abcdef1234', '--out', out]);
      assert.equal(res.status, 2, res.stdout);
      assert.deepEqual(treeHashes(input), before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('isInside：.. 开头的子目录名在里面，.. 和 ../x 在外面', () => {
  assert.equal(isInside('/a/b/..out', '/a/b'), true);
  assert.equal(isInside('/a/b/...', '/a/b'), true);
  assert.equal(isInside('/a/b', '/a/b'), true);
  assert.equal(isInside('/a', '/a/b'), false);
  assert.equal(isInside('/a/c', '/a/b'), false);
  assert.equal(isInside('/a/b-out', '/a/b'), false);
});
