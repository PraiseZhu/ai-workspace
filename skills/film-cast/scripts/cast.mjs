import { readFileSync } from 'node:fs'
import { run } from './lib/flow.mjs'

try {
  const [dir, action, ...flags] = process.argv.slice(2)
  if (!dir || !action) throw Error('node cast.mjs 工作目录 动作 < 输入.json')
  if (flags.length && (action !== 'import' || flags.length !== 1 || flags[0] !== '--check'))
    throw Error('仅 import 支持 --check')
  const input = ['status', 'sheet'].includes(action) ? {} : JSON.parse(readFileSync(0, 'utf8'))
  console.log(JSON.stringify(run(dir, action, input, flags.length === 1), null, 2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
