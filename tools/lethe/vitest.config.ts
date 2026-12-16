import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// 本仓只有 test/ 下的节点级测试;排除 node_modules 与临时 fixture 残留。
export default defineConfig({
  test: {
    include: ['test/**/*.test.mjs'],
    exclude: ['**/node_modules/**', '**/_tmp/**'],
    // fixture 用例要建真实 git 仓 + 起子进程,给足超时
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // 真实设备编号与内部域名只在每台电脑的本机配置里;测试统一读假值夹具,不碰本机真实配置。
    env: {
      AI_WORKSPACE_LOCAL_VALUES: fileURLToPath(new URL('./test/helpers/local-values.fixture.json', import.meta.url)),
    },
  },
})
