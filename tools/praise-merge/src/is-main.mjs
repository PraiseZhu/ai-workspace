// deploy.sh 只发布本包，运行时不能依赖工作台的 skills 目录。
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export function isMain(metaUrl, { onError } = {}) {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(entry)
  } catch (error) {
    onError?.(error)
    return false
  }
}
