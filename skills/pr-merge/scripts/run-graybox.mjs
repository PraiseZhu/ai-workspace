// Run the checked-out script unchanged. Only claude doctor gets a private security command.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../../approve-exec/scripts/lib/common.mjs'

const profile = '(version 1)(allow default)(deny process-exec (literal "/usr/bin/security"))'
const security = `#!/bin/sh
case "$1" in
  find-generic-password) exit 44 ;;
  -i)
    IFS= read -r line
    case "$line" in
      'add-generic-password -U -a "'*'" -s "Claude Code-doctor-probe" -X "70726f6265"')
        : > "$0.probe" && exit 0 ;;
    esac ;;
  delete-generic-password)
    if [ "$5" = 'Claude Code-doctor-probe' ] && [ -f "$0.probe" ]; then exit 0; fi ;;
esac
: > "$0.blocked"
exit 1
`

function runDoctor(args) {
  const { GRAYBOX_BIN: bin, GRAYBOX_PATH: path } = process.env
  if (!bin || args.length !== 1 || args[0] !== 'doctor') return 2
  // Newer checkouts already apply a sandbox. macOS rejects a second sandbox.
  // Check actual denial of the harmless help command, never a flag supplied by the checkout.
  const denied = spawnSync('/usr/bin/security', ['help'], { stdio: 'ignore' }).error?.code === 'EPERM'
  const legacy = join(bin, 'legacy')
  const env = { ...process.env, PATH: denied ? process.env.PATH : legacy + ':' + path }
  const cmd = denied ? [process.env.GRAYBOX_CLAUDE] : ['/usr/bin/sandbox-exec', '-p', profile, process.env.GRAYBOX_CLAUDE]
  const result = spawnSync(cmd[0], [...cmd.slice(1), ...args], { env, stdio: 'inherit' })
  if (result.status !== 0 || (!denied && !existsSync(join(legacy, 'security.probe')))) {
    writeFileSync(join(bin, 'failed'), '')
    return result.status || 1
  }
  writeFileSync(join(bin, 'done'), '')
  return 0
}

function run(args) {
  if (args[0] === '--help') {
    console.log('Usage: node run-graybox.mjs scripts/e2e/workbench-graybox.mjs [options]')
    return 0
  }
  if (args[0] !== 'scripts/e2e/workbench-graybox.mjs') return 2
  const env = { ...process.env }
  if (process.platform !== 'darwin') return spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1
  const bin = mkdtempSync(resolve(tmpdir(), 'graybox-entry-'))
  try {
    mkdirSync(join(bin, 'legacy'))
    writeFileSync(join(bin, 'legacy/security'), security, { mode: 0o700 })
    writeFileSync(join(bin, 'claude'), `#!/bin/sh
exec "$GRAYBOX_NODE" "$GRAYBOX_ENTRY" --doctor "$@"
`, { mode: 0o700 })
    const claude = spawnSync('/bin/sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).stdout.trim()
    if (!claude.startsWith('/') || bin.includes(':')) {
      console.error('无法定位 Claude 或安全设置隔离路径')
      return 1
    }
    Object.assign(env, {
      GRAYBOX_CLAUDE: claude, GRAYBOX_BIN: bin, GRAYBOX_NODE: process.execPath,
      GRAYBOX_ENTRY: fileURLToPath(import.meta.url), GRAYBOX_PATH: env.PATH, PATH: bin + ':' + env.PATH,
    })
    const result = spawnSync(process.execPath, args, { stdio: 'inherit', env })
    if (result.status !== 0) return result.status ?? 1
    if (!existsSync(join(bin, 'done')) || existsSync(join(bin, 'failed')) || existsSync(join(bin, 'legacy/security.blocked'))) {
      console.error('灰盒验收未完成隔离自检，拒绝通过')
      return 1
    }
    return 0
  } finally {
    rmSync(bin, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = process.argv[2] === '--doctor' ? runDoctor(process.argv.slice(3)) : run(process.argv.slice(2))
}
