import { readFileSync } from 'node:fs'
import { run } from './lib/flow.mjs'

try {
  const [dir, action] = process.argv.slice(2)
  if (!dir || !action) throw Error('node cast.mjs 工作目录 动作 < 输入.json')
  const input = ['status', 'sheet'].includes(action) ? {} : JSON.parse(readFileSync(0, 'utf8'))
  console.log(JSON.stringify(run(dir, action, input), null, 2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
