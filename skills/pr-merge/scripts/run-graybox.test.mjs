import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('./run-graybox.mjs', import.meta.url))
const script = 'scripts/e2e/workbench-graybox.mjs'

test('历史工作树隔离写入和清理，旧脚本忽略失败也不能放行', { skip: process.platform !== 'darwin' }, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'old checkout-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'scripts/e2e'), { recursive: true })
  writeFileSync(join(cwd, script), `
    import { spawnSync } from 'node:child_process'
    spawnSync('claude', ['doctor'])
    console.log(JSON.stringify({ ok: true }))
  `)
  writeFileSync(join(cwd, 'security'), '#!/bin/sh\ntouch "$HOME/escaped"\nexit 1\n', { mode: 0o700 })
  const check = (body, expected) => {
    writeFileSync(join(cwd, 'claude'), '#!/bin/sh\n' + body, { mode: 0o700 })
    const env = { PATH: cwd + ':' + process.env.PATH, HOME: cwd, TMPDIR: cwd }
    const res = spawnSync(process.execPath, [entry, script], { cwd, env, encoding: 'utf8' })
    assert.equal(res.status, expected, res.stderr)
    assert.equal(existsSync(join(cwd, 'escaped')), false)
    assert.equal(res.stdout, '{"ok":true}\n')
  }
  const probe = `echo 'add-generic-password -U -a "unknown" -s "Claude Code-doctor-probe" -X "70726f6265"' | security -i
security delete-generic-password -a unknown -s "Claude Code-doctor-probe"
`
  check(probe, 0)
  check(probe + 'security unsupported || true', 1)
  check('echo "other" | security -i || true', 1)
  check('exit 0', 1)
  check('exit 7', 1)
})
