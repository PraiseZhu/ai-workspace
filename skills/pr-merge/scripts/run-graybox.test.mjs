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

test('相对临时路径切换目录后仍隔离，绝对路径不能执行系统 security', { skip: process.platform !== 'darwin' }, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'doctor cwd-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'scripts/e2e'), { recursive: true })
  writeFileSync(join(cwd, script), `
    import { spawnSync } from 'node:child_process'
    const r = spawnSync('claude', ['doctor'], { cwd: 'scripts' })
    process.exitCode = r.status ?? 1
  `)
  writeFileSync(join(cwd, 'security'), '#!/bin/sh\ntouch "$HOME/escaped"\nexit 1\n', { mode: 0o700 })
  writeFileSync(join(cwd, 'claude'), `#!/bin/sh
echo 'add-generic-password -U -a "unknown" -s "Claude Code-doctor-probe" -X "70726f6265"' | security -i || exit 2
"$NODE" -e "process.exit(require('child_process').spawnSync('/usr/bin/security',['help']).error?.code === 'EPERM' ? 0 : 1)"
`, { mode: 0o700 })
  const env = { HOME: cwd, TMPDIR: '.', PATH: cwd + ':' + process.env.PATH, NODE: process.execPath }
  const result = spawnSync(process.execPath, [entry, script], { env, cwd })
  assert.equal(existsSync(join(cwd, 'escaped')), false)
  assert.equal(result.status, 0)
})

test('新版沿用已有沙盒和自带探针，入口或路径错误时不执行脚本', { skip: process.platform !== 'darwin' }, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'current-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'scripts/e2e'), { recursive: true })
  mkdirSync(join(cwd, 'bad:path'))
  writeFileSync(join(cwd, 'scripts/security'), '#!/bin/sh\ntouch "$HOME/inner"\n', { mode: 0o700 })
  writeFileSync(join(cwd, 'claude'), '#!/bin/sh\nsecurity find-generic-password\n', { mode: 0o700 })
  const fixture = `
    import { spawnSync } from 'node:child_process'
    import { writeFileSync } from 'node:fs'
    writeFileSync('started', '')
    const env = { ...process.env, PATH: process.cwd() + '/scripts:' + process.env.PATH }
    const profile = '(version 1)(allow default)(deny process-exec (literal "/usr/bin/security"))'
    process.exitCode = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, 'claude', 'doctor'], { env }).status ?? 1
  `
  writeFileSync(join(cwd, script), fixture)
  writeFileSync(join(cwd, 'wrong.mjs'), fixture)
  const run = (file, extra = {}) => spawnSync(process.execPath, [entry, file], {
    cwd, env: { HOME: cwd, TMPDIR: cwd, PATH: cwd + ':' + process.env.PATH, ...extra },
  }).status
  assert.equal(run('wrong.mjs'), 2)
  assert.equal(run(script, { TMPDIR: join(cwd, 'bad:path') }), 1)
  assert.equal(run(script, { PATH: join(cwd, 'missing') }), 1)
  assert.equal(existsSync(join(cwd, 'started')), false)
  assert.equal(run(script), 0)
  assert.equal(existsSync(join(cwd, 'inner')), true)
})
