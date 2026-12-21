import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { isMain } from '../src/is-main.mjs'
import { isMain as workspaceMain } from '../../../skills/approve-exec/scripts/lib/common.mjs'

function isolatedDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'merge runtime-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('包内入口判断与工作台一致，包括软链、非入口和无效路径', (t) => {
  const dir = isolatedDir(t)
  const link = join(dir, 'entry link.mjs')
  symlinkSync(fileURLToPath(import.meta.url), link)
  const saved = process.argv
  t.after(() => { process.argv = saved })
  for (const [entry, expected, errors] of [
    [fileURLToPath(import.meta.url), true, 0],
    [link, true, 0],
    [process.execPath, false, 0],
    [undefined, false, 0],
    [join(dir, 'missing'), false, 1],
  ]) {
    process.argv = [process.execPath, entry]
    for (const check of [isMain, workspaceMain]) {
      let calls = 0
      assert.equal(check(import.meta.url, { onError: () => calls++ }), expected)
      assert.equal(calls, errors)
    }
  }
})

test('单独发布的两个脚本能静默导入，直接启动能进入配置读取', (t) => {
  const cwd = isolatedDir(t)
  for (const dir of ['src', 'scripts']) {
    cpSync(new URL('../' + dir, import.meta.url), join(cwd, dir), { recursive: true })
  }
  const options = { cwd, encoding: 'utf8', timeout: 10000 }
  for (const name of ['daily-check', 'shadow-report']) {
    const file = './scripts/' + name + '.mjs'
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
      `await import('${file}'); console.log('imported')`], options)
    assert.equal(imported.status, 0, imported.stderr)
    assert.equal(imported.stdout.trim(), 'imported')
    const direct = spawnSync(process.execPath, [file, '--config', join(cwd, 'empty-config')], options)
    assert.equal(direct.status, 1, direct.stderr)
    assert.match(direct.stderr, /ENOENT.*empty-config[/\\]app\.json/)
  }
})
