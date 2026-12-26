import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reviewBinding, buildPackets, createGhRunner, main, readPr } from './review-packets.mjs'

const expectedDesktopRule = '操控 Cindy 时不退出、不重启 Cindy（含 Cmd+Q、关主窗口、用 kill 或 AppleScript 退出 Cindy），不在 Cindy 窗口按 Escape；被测程序在 Cindy 里时，超时只关插件页面或结束插件自己起的进程；要重启 Cindy 才能测的项停手报派单方，由派单方取得用户当次授权（写明次数上限）后再做。仅当验收需要且已获准操控桌面时，按 global-rules/testing-standard.md 第五节执行。无界面测试不操作桌面。先用 list_machines 确认 idleSeconds >= 1800 且不是用户所在电脑，同屏单发，限时 15 分钟。禁止代点系统授权、绕过拒绝或发起计费生成。目标会话查询 cindy_computer.list_tools，核对 status、check_permissions(prompt=false)，用 list_windows 和 get_window_state 锁定应用进程 pid 与窗口 window_id。仅同窗低风险固定步骤可选 run_steps（1–8 步，带 observe），不支持时安全单步，跨窗、分支或中途验收须拆分。ok、unknown、unverified_steps 均不能证明生效。先回读目标窗口，逐项核对预期结果，复用有效动作读回，截图或窗口变化使引用失效时取新树。必验项无法证实不得报成功或盲重试。'

const AGY = { harness: 'acp', model: 'gemini-4-neon' }
const AUTHOR = JSON.stringify({ ok: true, session_id: 'author', current_route: AGY })
const HEAD = 'a'.repeat(40)
const PREV = 'b'.repeat(40)
const fakeGh = (head = HEAD, pages = [[]]) => (args) => {
  if (args[0] === 'api' && args[1] === 'repos/PraiseZhu/panoptes/pulls/299') {
    return JSON.stringify({ head: { sha: head }, base: { ref: 'main' }, title: 't', body: '任务 issue：PraiseZhu/panoptes#292', html_url: 'https://github.com/PraiseZhu/panoptes/pull/299' })
  }
  if (args[0] === 'api' && String(args[1] ?? '').startsWith('repos/PraiseZhu/panoptes/commits/')) return JSON.stringify({ check_runs: [] })
  const match = args[0] === 'api' && /^repos\/PraiseZhu\/panoptes\/pulls\/299\/files\?per_page=100&page=(\d+)$/.exec(args[1] ?? '')
  if (match) return JSON.stringify(pages[Number(match[1]) - 1] ?? [])
  assert.fail(`unexpected gh args: ${JSON.stringify(args)}`)
}

test('取现 head 和任务 issue，两份包都带固定口径', () => {
  const out = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], { gh: fakeGh() })
  assert.equal(out.head, HEAD)
  assert.equal(out.issue, 'PraiseZhu/panoptes#292')
  for (const p of [out.review, out.e2e]) {
    assert.match(p, new RegExp(`head ${HEAD}`))
    assert.match(p, /timeout 300/)
    assert.match(p, /不在主检出跑 git clean/)
  }
  assert.match(out.review, /既有问题/)
  assert.match(out.review, /review-pr\/SKILL\.md/)
  assert.match(out.review, /不 Approve、不合并/)
  assert.doesNotMatch(out.review, /GPT 单审/)
  assert.match(out.e2e, /e2e-299-main/)
})

test('复审带上轮 head、上轮问题和已裁定不修', () => {
  const files = { f: '1. prretro 缺指纹', s: 'rollback 证据可手写' }
  const out = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299', '--prev-head', PREV, '--prev-findings', 'f', '--settled', 's'], { gh: fakeGh(), read: (k) => files[k] })
  assert.match(out.review, /取代你针对 bbbbbbbb/)
  assert.match(out.review, /prretro 缺指纹/)
  assert.match(out.e2e, /本轮不要再报：\nrollback 证据可手写/)
})

test('head 读不到或 prev-head 不是 40 位就拒绝', () => {
  assert.throws(() => main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], { gh: fakeGh('xyz') }), /读不到/)
  assert.throws(() => main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299', '--prev-head', 'abc'], { gh: fakeGh() }), /40 位/)
})

const fakeRepoGh = (repo, pr, { head = HEAD, base = 'main', title = 't', body = `任务 issue：${repo}#1`, pages = [[]], checkRuns = [] } = {}) => (args) => {
  if (args[0] === 'api' && args[1] === `repos/${repo}/pulls/${pr}`) {
    return JSON.stringify({ head: { sha: head }, base: { ref: base }, title, body, html_url: `https://github.com/${repo}/pull/${pr}` })
  }
  if (args[0] === 'api' && String(args[1] ?? '').startsWith(`repos/${repo}/commits/`)) return JSON.stringify({ check_runs: checkRuns })
  const prefix = `repos/${repo}/pulls/${pr}/files?per_page=100&page=`
  if (args[0] === 'api' && String(args[1] ?? '').startsWith(prefix)) {
    const page = Number(args[1].slice(prefix.length))
    return JSON.stringify(pages[page - 1] ?? [])
  }
  assert.fail(`unexpected gh args: ${JSON.stringify(args)}`)
}

test('#134 SC1：PraiseZhu/ai-workspace 的 e2e 派工包在 PR 工作树跑自身 workbench-graybox.mjs（--kind ai-workspace），原样贴 JSON 并保留 SC 演示', () => {
  const out = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/ai-workspace', '--pr', '149'], { gh: fakeRepoGh('PraiseZhu/ai-workspace', 149) })
  assert.match(out.e2e, /\(cd \.worktrees\/test\/e2e-149 && timeout 300 node "\$HOME\/.agents\/skills\/pr-merge\/scripts\/run-graybox\.mjs" scripts\/e2e\/workbench-graybox\.mjs --repo-dir \. --kind ai-workspace --json\)/)
  assert.match(out.e2e, /启动器缺失或隔离失败时停止并报告，禁止回退到直接运行灰盒脚本/)
  assert.match(out.e2e, /原样贴 JSON 和退出码，不做判断/)
  assert.match(out.e2e, /在真实入口上演示每条 SC 和上轮修复的场景/)
  assert.doesNotMatch(out.e2e, /Project ClaudeHome/)
  assert.doesNotMatch(out.review, /workbench-graybox\.mjs/)

  const nonMain = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/ai-workspace', '--pr', '149'], { gh: fakeRepoGh('PraiseZhu/ai-workspace', 149, { base: 'release/v1' }) })
  assert.match(nonMain.e2e, /--kind ai-workspace --base "origin\/release\/v1" --json/)
})

test('#242：技能并入工作台仓后，旧技能仓不再带灰盒命令（PR 已不再开到那里）', () => {
  const out = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/project-skills', '--pr', '134'], { gh: fakeRepoGh('PraiseZhu/project-skills', 134) })
  assert.doesNotMatch(out.e2e, /workbench-graybox\.mjs/)
})

test('#134 SC1：非工作台仓（xindong/cindy-mivo-plugin）的 e2e 派工包符合普通测试指令', () => {
  const out = main(['--author-digest', AUTHOR, '--repo', 'xindong/cindy-mivo-plugin', '--pr', '42'], {
    gh: fakeRepoGh('xindong/cindy-mivo-plugin', 42, { body: '任务 issue：xindong/cindy-mivo-plugin#40' }),
  })
  const expectedE2e = [
    `e2e PR #42（xindong/cindy-mivo-plugin），head ${HEAD}。首轮：完整审查 origin/main...${HEAD}。`,
    'Intent：合并前的独立检查。PR：https://github.com/xindong/cindy-mivo-plugin/pull/42；任务 issue：xindong/cindy-mivo-plugin#40（按它的范围、不做和验收标准 SC 对照）。PR 标题：t',
    '\nDecisions：同一套测试在 PR head 和 origin/main 上各跑一次，只有 PR 上失败、main 上通过的才算 PR 问题。只报本 PR 引入的 P0–P2（P2 含误导性测试、SC 没达成、声称的验证实际没做）。',
    '\nTask：git fetch origin pull/42/head；当前工作目录就是 xindong/cindy-mivo-plugin 主检出。在 .worktrees/test/e2e-42（PR head）和 .worktrees/test/e2e-42-main（origin/main）各建 detached 树，测完都移除。跑受影响的测试，并在真实入口上演示每条 SC 和上轮修复的场景。交付：每条 SC 的实测结论、演示结果、PR 独有失败清单、P0–P2。每条测试和脚本命令都加 timeout 300；超时就停掉自己启动的进程，把这一项记为「本机未跑成」并写原因，接着做下一项。验证命令只写一行 pass/fail（命令、结果、日志路径），失败附一行最相关错误；完整输出写进仓内 _tmp/ 的日志文件。日志放仓内 _tmp/e2e-42/。',
    '\nBoundaries：不在主检出跑 git clean / reset --hard / stash / checkout -- .，不切主检出分支；不删未入库文件；只写自己建的工作树和仓内 _tmp/；kill 只针对自己启动的进程；不改代码、不推送、不在 GitHub 发评论或 review、不改 PR 状态。最后确认自己建的工作树已移除、主检出干净。不跑会对外发消息或推送的入口。' + expectedDesktopRule,
    '\n派工路由：派单时只传 model_group="praise-e2e"（真机手测传 "praise-handtest"），禁止写死 model / agent / provider_id / effort。成功行前一行写 assert 后接单行 JSON，case、expected、actual 分别填实测用例、预期和实测结果（非空字符串），不符或未实测禁止报成功。',
    `\n完整报告中另起一行原样写入以下绑定值（在断言和成功行之前）：\nreview-binding ${reviewBinding('xindong/cindy-mivo-plugin', 42, HEAD, AUTHOR)}`,
    `\nWorker 回报要求：先写完整报告。仅在检查通过且没有 P0–P2 时，将下面一行单独放在最后，末行后不得追加文字。失败或未完成时写明原因，不写成功行。\nlocal-review tester ${HEAD} success P0=0 P1=0 P2=0`,
  ].join('')
  assert.equal(out.e2e, expectedE2e)
  assert.doesNotMatch(out.e2e, /workbench-graybox\.mjs/)
})

test('#134 P2 修复：小写 --repo（praisezhu/ai-workspace）仍带灰盒命令', () => {
  const aiOut = main(['--author-digest', AUTHOR, '--repo', 'praisezhu/ai-workspace', '--pr', '149'], { gh: fakeRepoGh('praisezhu/ai-workspace', 149) })
  assert.match(aiOut.e2e, /\(cd \.worktrees\/test\/e2e-149 && timeout 300 node "\$HOME\/.agents\/skills\/pr-merge\/scripts\/run-graybox\.mjs" scripts\/e2e\/workbench-graybox\.mjs --repo-dir \. --kind ai-workspace --json\)/)
  assert.match(aiOut.e2e, /原样贴 JSON 和退出码，不做判断/)
  assert.doesNotMatch(aiOut.review, /workbench-graybox\.mjs/)
})

test('#192 SC1/SC2 review-packets 读取走 Praise Merge；mergeStateStatus/mergeable 保留个人；makecindy 回退个人留 1 行', () => {
  const seen = []
  const tokenCalls = []
  const getToken = (owner, opts) => {
    tokenCalls.push({ owner, app: opts.app, repository: opts.repository })
    if (owner === 'makecindy') {
      const err = new Error(`没有 owner ${owner} 的安装`)
      err.code = 'MISSING_INSTALLATION'
      throw err
    }
    return `${opts.app}-${owner}-token`
  }
  const exec = (bin, args, opts) => {
    seen.push({ bin, args, env: opts.env })
    return JSON.stringify({ head: { sha: HEAD }, base: { ref: 'main' }, title: 't', body: '任务 issue：PraiseZhu/ai-workspace#192', html_url: 'https://github.com/PraiseZhu/ai-workspace/pull/1' })
  }
  const gh = createGhRunner({ exec, env: { PATH: process.env.PATH, GH_TOKEN: 'personal', GITHUB_TOKEN: 'personal2' }, getToken })

  readPr({ repo: 'PraiseZhu/ai-workspace', pr: 12 }, { gh })
  readPr({ repo: 'xindong/mivo-canvas-plugin', pr: 34 }, { gh })
  assert.equal(seen[0].env.GH_APP, 'Praise Merge')
  assert.equal(seen[0].env.GH_TOKEN, 'Praise Merge-PraiseZhu-token')
  assert.equal(seen[0].env.GITHUB_TOKEN, undefined)
  assert.equal(seen[1].env.GH_APP, 'Praise Merge')
  assert.equal(seen[1].env.GH_TOKEN, 'Praise Merge-xindong-token')

  // SC2：读 mergeStateStatus / mergeable 不带 App 令牌
  const beforeTokens = tokenCalls.length
  gh(['pr', 'view', '12', '-R', 'PraiseZhu/ai-workspace', '--json', 'mergeStateStatus,mergeable'])
  gh(['api', 'repos/PraiseZhu/ai-workspace/pulls/12', '--jq', '{mergeStateStatus: .mergeable_state, mergeable: .mergeable}'])
  assert.equal(tokenCalls.length, beforeTokens)
  assert.equal(seen[2].env.GH_TOKEN, undefined)
  assert.equal(seen[2].env.GH_APP, undefined)
  assert.equal(seen[3].env.GH_TOKEN, undefined)
  assert.equal(seen[3].env.GH_APP, undefined)

  // SC1：makecindy/cindy 回退个人且留 1 行 personal_fallback
  let stderrText = ''
  const origWrite = process.stderr.write
  process.stderr.write = (chunk) => { stderrText += String(chunk); return true }
  try {
    readPr({ repo: 'makecindy/cindy', pr: 9 }, { gh })
    readPr({ repo: 'makecindy/cindy', pr: 10 }, { gh })
  } finally {
    process.stderr.write = origWrite
  }
  assert.equal(seen[4].env.GH_TOKEN, undefined)
  assert.equal(seen[4].env.GH_APP, undefined)
  assert.equal(seen[5].env.GH_TOKEN, undefined)
  const fallbackLines = stderrText.trim().split('\n').filter((line) => line.includes('personal_fallback'))
  assert.deepEqual(fallbackLines, ['personal_fallback: makecindy'])

  // 仓名含 viewer 不得误判为个人身份字段，仍走 Praise Merge
  readPr({ repo: 'PraiseZhu/viewer-tools', pr: 1 }, { gh })
  assert.equal(seen[6].env.GH_APP, 'Praise Merge')
  assert.equal(seen[6].env.GH_TOKEN, 'Praise Merge-PraiseZhu-token')
})

test('#314 SC3：2 页改动文件、高风险文件只在第 2 页时返回 praise-review-deep，两种分页结果的派工内容一致', () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({ filename: `src/feature-${i}.mjs` }))
  const page2 = [{ filename: 'sync/apply-model-groups.mjs' }]
  const requestedPages = []
  const gh = (args) => {
    if (args[0] === 'api' && args[1] === 'repos/PraiseZhu/panoptes/pulls/299') {
      return JSON.stringify({ head: { sha: HEAD }, base: { ref: 'main' }, title: 't', body: '任务 issue：PraiseZhu/panoptes#292', html_url: 'https://github.com/PraiseZhu/panoptes/pull/299' })
    }
    const match = /^repos\/PraiseZhu\/panoptes\/pulls\/299\/files\?per_page=100&page=(\d+)$/.exec(args[1] ?? '')
    assert.ok(match, `unexpected args: ${JSON.stringify(args)}`)
    const page = Number(match[1])
    requestedPages.push(page)
    return JSON.stringify(page === 1 ? page1 : page === 2 ? page2 : [])
  }
  const plainOut = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], { gh: fakeGh(HEAD, [[{ filename: 'src/plain.mjs' }]]) })
  const pagedOut = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], { gh })

  assert.deepEqual(requestedPages, [1, 2])
  assert.equal(plainOut.review_route, 'praise-review')
  assert.equal(plainOut.review_tier, 'standard')
  assert.equal(plainOut.e2e_mode, 'required')
  assert.deepEqual(plainOut.review_risk, { classes: [], files: [] })
  assert.equal(pagedOut.review_route, 'praise-review-deep')
  assert.equal(pagedOut.review_tier, 'deep')
  assert.equal(pagedOut.e2e_mode, 'required')
  assert.deepEqual(pagedOut.review_risk, { classes: ['发布与合并流程'], files: ['sync/apply-model-groups.mjs'] })

  const expectedReviewFor = (reviewRoute) => [
    `单审 PR #299（PraiseZhu/panoptes），head ${HEAD}。首轮：完整审查 origin/main...${HEAD}。`,
    'Intent：合并前的独立检查。PR：https://github.com/PraiseZhu/panoptes/pull/299；任务 issue：PraiseZhu/panoptes#292（按它的范围、不做和验收标准 SC 对照）。PR 标题：t',
    '\nDecisions：开工先读 ~/AI-Agent/Claude/capabilities/source/skills/claude-active/review-pr/SKILL.md，按它的审查流程和分级审当前 head；只审查、只把结论回给 lead：不发评论、不 Approve、不合并、不代修、不 resolve 讨论（这个 skill 默认审过就合并，这里必须关掉）。只报本 PR 引入、或让行为比 base（origin/<默认分支>）更差的 P0–P2。每条发现都核对 base 版是否同样触发：同样触发的列为「既有问题」，不算 P 级，并附 base 对照结果。P3 不报。每个 P0–P2 写触发条件、错误行为、实际影响、证据（文件:行）；证实不了的单列「待核实」。',
    '\nTask：git fetch origin pull/299/head，确认 head 匹配；在 .worktrees/review-pr/pr-299 建 detached 审查树，审完移除。当前工作目录就是 PraiseZhu/panoptes 主检出。读 diff，对照任务 issue 和 PR 正文的验收对照，必要时跑定向测试或写最小复现；新测试撤掉修复是否会失败。交付：结论（通过 / 要改）、P0–P2、既有问题、待核实。每条测试和脚本命令都加 timeout 300；超时就停掉自己启动的进程，把这一项记为「本机未跑成」并写原因，接着做下一项。验证命令只写一行 pass/fail（命令、结果、日志路径），失败附一行最相关错误；完整输出写进仓内 _tmp/ 的日志文件。日志放仓内 _tmp/review-299/。',
    '\nBoundaries：不在主检出跑 git clean / reset --hard / stash / checkout -- .，不切主检出分支；不删未入库文件；只写自己建的工作树和仓内 _tmp/；kill 只针对自己启动的进程；不改代码、不推送、不在 GitHub 发评论或 review、不改 PR 状态。最后确认自己建的工作树已移除、主检出干净。',
    `\n派工路由：派单时只传 model_group="${reviewRoute}"，禁止写死 model / agent / provider_id / effort。`,
    `\nWorker 回报要求：先写完整报告。仅在检查通过且没有 P0–P2 时，将下面一行单独放在最后，末行后不得追加文字。失败或未完成时写明原因，不写成功行。\nlocal-review reviewer ${HEAD} success P0=0 P1=0 P2=0`,
  ].join('')
  const expectedE2e = [
    `e2e PR #299（PraiseZhu/panoptes），head ${HEAD}。首轮：完整审查 origin/main...${HEAD}。`,
    'Intent：合并前的独立检查。PR：https://github.com/PraiseZhu/panoptes/pull/299；任务 issue：PraiseZhu/panoptes#292（按它的范围、不做和验收标准 SC 对照）。PR 标题：t',
    '\nDecisions：同一套测试在 PR head 和 origin/main 上各跑一次，只有 PR 上失败、main 上通过的才算 PR 问题。只报本 PR 引入的 P0–P2（P2 含误导性测试、SC 没达成、声称的验证实际没做）。',
    '\nTask：git fetch origin pull/299/head；当前工作目录就是 PraiseZhu/panoptes 主检出。在 .worktrees/test/e2e-299（PR head）和 .worktrees/test/e2e-299-main（origin/main）各建 detached 树，测完都移除。跑受影响的测试，并在真实入口上演示每条 SC 和上轮修复的场景。交付：每条 SC 的实测结论、演示结果、PR 独有失败清单、P0–P2。每条测试和脚本命令都加 timeout 300；超时就停掉自己启动的进程，把这一项记为「本机未跑成」并写原因，接着做下一项。验证命令只写一行 pass/fail（命令、结果、日志路径），失败附一行最相关错误；完整输出写进仓内 _tmp/ 的日志文件。日志放仓内 _tmp/e2e-299/。',
    '\nBoundaries：不在主检出跑 git clean / reset --hard / stash / checkout -- .，不切主检出分支；不删未入库文件；只写自己建的工作树和仓内 _tmp/；kill 只针对自己启动的进程；不改代码、不推送、不在 GitHub 发评论或 review、不改 PR 状态。最后确认自己建的工作树已移除、主检出干净。不跑会对外发消息或推送的入口。' + expectedDesktopRule,
    '\n派工路由：派单时只传 model_group="praise-e2e"（真机手测传 "praise-handtest"），禁止写死 model / agent / provider_id / effort。成功行前一行写 assert 后接单行 JSON，case、expected、actual 分别填实测用例、预期和实测结果（非空字符串），不符或未实测禁止报成功。',
    `\nWorker 回报要求：先写完整报告。仅在检查通过且没有 P0–P2 时，将下面一行单独放在最后，末行后不得追加文字。失败或未完成时写明原因，不写成功行。\nlocal-review tester ${HEAD} success P0=0 P1=0 P2=0`,
  ].join('')

  for (const out of [plainOut, pagedOut]) {
    assert.equal(out.head, HEAD)
    assert.equal(out.issue, 'PraiseZhu/panoptes#292')
    const binding = reviewBinding('PraiseZhu/panoptes', 299, HEAD, AUTHOR)
    const instruction = '\n完整报告中另起一行原样写入以下绑定值（在断言和成功行之前）：\nreview-binding ' + binding
    assert.equal(out.review, expectedReviewFor(out.review_route).replace('\nWorker 回报要求', instruction + '\nWorker 回报要求'))
    assert.equal(out.e2e, expectedE2e.replace('\nWorker 回报要求', instruction + '\nWorker 回报要求'))
  }
})

test('#314 复审 P1：createGhRunner 传递 64 MiB maxBuffer，避免大 PR /files 触发 ENOBUFS', () => {
  const seenOpts = []
  const gh = createGhRunner({
    exec: (_bin, _args, opts) => {
      seenOpts.push(opts)
      return '[]'
    },
    env: { PATH: process.env.PATH },
    getToken: () => 'fake-token',
  })
  gh(['api', 'repos/PraiseZhu/ai-workspace/pulls/255/files?per_page=100&page=1'])
  assert.equal(seenOpts.length, 1)
  assert.ok(seenOpts[0].maxBuffer >= 64 * 1024 * 1024, `maxBuffer 应 >= 64 MiB，实际：${seenOpts[0].maxBuffer}`)
})

test('#314 边界：重命名文件的 previous_filename 纳入风险判定；文件列表非数组时报错不降档', () => {
  const renamedOut = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeGh(HEAD, [[{ filename: 'docs/notes.md', previous_filename: 'sync/old-fleet.mjs', status: 'renamed' }]]),
  })
  assert.equal(renamedOut.review_route, 'praise-review-deep')
  assert.equal(renamedOut.review_tier, 'deep')
  assert.deepEqual(renamedOut.review_risk, { classes: ['发布与合并流程'], files: ['sync/old-fleet.mjs'] })

  const badGh = (args) => {
    if (args[1] === 'repos/PraiseZhu/panoptes/pulls/299') {
      return JSON.stringify({ head: { sha: HEAD }, base: { ref: 'main' }, title: 't', body: '', html_url: 'https://github.com/PraiseZhu/panoptes/pull/299' })
    }
    return JSON.stringify({ message: 'Not Found' })
  }
  assert.throws(() => main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], { gh: badGh }), /不是数组/)
})

test('SC2：轻档输出 review_tier/e2e_mode，并在路由未配置时显式回退', () => {
  const out = buildPackets({ author: AGY,
    repo: 'PraiseZhu/panoptes',
    number: 299,
    issue: 'PraiseZhu/panoptes#1',
    lightRouteConfigured: true,
    files: [{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }],
  }, {
    head: HEAD,
    base: 'main',
    title: 't',
    url: 'https://github.com/PraiseZhu/panoptes/pull/299',
  })
  assert.equal(out.review_tier, 'light')
  assert.equal(out.review_route, 'praise-review-light')
  assert.equal(out.review_route_note, undefined)
  assert.equal(out.e2e_mode, 'required')

  const withCi = buildPackets({ author: AGY,
    repo: 'PraiseZhu/panoptes',
    number: 299,
    issue: 'PraiseZhu/panoptes#1',
    hasCi: true,
    files: [{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }],
  }, {
    head: HEAD,
    base: 'main',
    title: 't',
    url: 'https://github.com/PraiseZhu/panoptes/pull/299',
  })
  assert.equal(withCi.e2e_mode, 'ci-sufficient')

  // standard/deep 可执行改动即使有绿 CI 也必须保留 required
  for (const [filename, expectedTier] of [
    ['src/plain.mjs', 'standard'],
    ['sync/apply-model-groups.mjs', 'deep'],
  ]) {
    const execWithCi = buildPackets({ author: AGY,
      repo: 'PraiseZhu/panoptes',
      number: 299,
      issue: 'PraiseZhu/panoptes#1',
      hasCi: true,
      files: [{ filename, additions: 4, deletions: 1, changes: 5 }],
    }, {
      head: HEAD,
      base: 'main',
      title: 't',
      url: 'https://github.com/PraiseZhu/panoptes/pull/299',
    })
    assert.equal(execWithCi.review_tier, expectedTier)
    assert.equal(execWithCi.e2e_mode, 'required')
  }

  const fallback = buildPackets({ author: AGY,
    repo: 'PraiseZhu/panoptes',
    number: 299,
    issue: 'PraiseZhu/panoptes#1',
    lightRouteConfigured: false,
    files: [{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }],
  }, {
    head: HEAD,
    base: 'main',
    title: 't',
    url: 'https://github.com/PraiseZhu/panoptes/pull/299',
  })
  assert.equal(fallback.review_route, 'praise-review')
  assert.match(fallback.review_route_note, /praise-review-light 未配置.*praise-review/)
})

test('SC2：ci-sufficient 只在轻档且 GitHub 当前 head 的全部自动化 check runs 已成功时输出', () => {
  const greenRuns = [
    { name: 'local-review', app: { id: 5356740 }, status: 'queued', conclusion: null },
    { name: 'project-checks', status: 'completed', conclusion: 'success' },
  ]
  const green = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeRepoGh('PraiseZhu/panoptes', 299, {
      pages: [[{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }]],
      checkRuns: greenRuns,
    }),
  })
  assert.equal(green.e2e_mode, 'ci-sufficient')

  // standard/deep 搭配绿 CI 经 main() 也必须返回 required
  for (const [filename, expectedTier] of [
    ['src/plain.mjs', 'standard'],
    ['sync/apply-model-groups.mjs', 'deep'],
  ]) {
    const execGreen = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
      gh: fakeRepoGh('PraiseZhu/panoptes', 299, {
        pages: [[{ filename, additions: 4, deletions: 1, changes: 5 }]],
        checkRuns: greenRuns,
      }),
    })
    assert.equal(execGreen.review_tier, expectedTier)
    assert.equal(execGreen.e2e_mode, 'required')
  }

  // 无 CI 仓或仅有 local-review（含 completed/success）必须返回 required
  const noCi = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeRepoGh('PraiseZhu/panoptes', 299, {
      pages: [[{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }]],
      checkRuns: [],
    }),
  })
  assert.equal(noCi.e2e_mode, 'required')

  const onlyLocalReview = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeRepoGh('PraiseZhu/panoptes', 299, {
      pages: [[{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }]],
      checkRuns: [{ name: 'local-review', app: { id: 5356740 }, status: 'completed', conclusion: 'success' }],
    }),
  })
  assert.equal(onlyLocalReview.e2e_mode, 'required')

  // 混合检查：1 条 success + 1 条 failure 或 in_progress 必须返回 required
  const mixedFailure = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeRepoGh('PraiseZhu/panoptes', 299, {
      pages: [[{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }]],
      checkRuns: [
        { name: 'project-checks', status: 'completed', conclusion: 'success' },
        { name: 'lint', status: 'completed', conclusion: 'failure' },
      ],
    }),
  })
  assert.equal(mixedFailure.e2e_mode, 'required')

  const mixedPending = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeRepoGh('PraiseZhu/panoptes', 299, {
      pages: [[{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }]],
      checkRuns: [
        { name: 'project-checks', status: 'completed', conclusion: 'success' },
        { name: 'lethe-checks', status: 'in_progress', conclusion: null },
      ],
    }),
  })
  assert.equal(mixedPending.e2e_mode, 'required')

  const pending = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeRepoGh('PraiseZhu/panoptes', 299, {
      pages: [[{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }]],
      checkRuns: [{ status: 'in_progress', conclusion: null }],
    }),
  })
  assert.equal(pending.e2e_mode, 'required')

  const skippedOnly = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeRepoGh('PraiseZhu/panoptes', 299, {
      pages: [[{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }]],
      checkRuns: [{ name: 'docs-only', status: 'completed', conclusion: 'skipped' }],
    }),
  })
  assert.equal(skippedOnly.e2e_mode, 'required')
})

test('边界：静态配置重命名保留 previous_filename 变更行数，防止丢行数或误降档', () => {
  const smallRename = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeRepoGh('PraiseZhu/panoptes', 299, {
      pages: [[{ filename: 'docs/notes.md', previous_filename: 'config-data/old.yml', status: 'renamed', additions: 3, deletions: 2, changes: 5 }]],
    }),
  })
  assert.equal(smallRename.review_tier, 'light')

  const largeRename = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeRepoGh('PraiseZhu/panoptes', 299, {
      pages: [[{ filename: 'docs/notes.md', previous_filename: 'config-data/old.yml', status: 'renamed', additions: 20, deletions: 15, changes: 35 }]],
    }),
  })
  assert.equal(largeRename.review_tier, 'standard')
})

test('SC2：轻审路由读取运行时 model-groups.json，而不是仓内源模板', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-route-'))
  const file = join(dir, 'model-groups.json')
  writeFileSync(file, JSON.stringify({ routes: [{ id: 'praise-review-light' }] }))
  const previous = process.env.CINDY_MODEL_GROUPS_FILE
  process.env.CINDY_MODEL_GROUPS_FILE = file
  try {
    const out = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
      gh: fakeRepoGh('PraiseZhu/panoptes', 299, { pages: [[{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }]] }),
    })
    assert.equal(out.review_route, 'praise-review-light')
    assert.equal(out.review_route_note, undefined)

    writeFileSync(file, JSON.stringify({ routes: [{ id: 'praise-review' }] }))
    const fallback = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
      gh: fakeRepoGh('PraiseZhu/panoptes', 299, { pages: [[{ filename: 'docs/notes.md', additions: 4, deletions: 1, changes: 5 }]] }),
    })
    assert.equal(fallback.review_route, 'praise-review')
    assert.match(fallback.review_route_note, /praise-review-light 未配置.*praise-review/)
  } finally {
    if (previous === undefined) delete process.env.CINDY_MODEL_GROUPS_FILE
    else process.env.CINDY_MODEL_GROUPS_FILE = previous
  }
})

test('#368 SC1：灰盒与非灰盒两种 e2e 派工包都禁止退出或重启 Cindy、禁止在 Cindy 窗口按 Escape；单审包不带', () => {
  const graybox = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/ai-workspace', '--pr', '149'], { gh: fakeRepoGh('PraiseZhu/ai-workspace', 149) })
  const plain = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], { gh: fakeGh() })
  assert.match(graybox.e2e, /workbench-graybox\.mjs/)
  assert.doesNotMatch(plain.e2e, /workbench-graybox\.mjs/)
  for (const out of [graybox, plain]) {
    const boundaries = out.e2e.slice(out.e2e.indexOf('\nBoundaries：'))
    assert.match(boundaries, /不退出、不重启 Cindy/)
    assert.match(boundaries, /Cmd\+Q/)
    assert.match(boundaries, /不在 Cindy 窗口按 Escape/)
    assert.match(boundaries, /只关插件页面或结束插件自己起的进程/)
    assert.match(boundaries, /由派单方取得用户当次授权（写明次数上限）/)
    assert.doesNotMatch(out.review, /不重启 Cindy/)
  }
})

test('普通和灰盒测试包均按目标窗口验收，审查包不含桌面操作指令', () => {
  for (const [repo, pr] of [['PraiseZhu/panoptes', '299'], ['PraiseZhu/ai-workspace', '149']]) {
    const { review, e2e } = main(['--author-digest', AUTHOR, '--repo', repo, '--pr', pr], {
      gh: fakeRepoGh(repo, Number(pr)),
    })
    assert.ok(e2e.includes(expectedDesktopRule), repo)
    assert.doesNotMatch(review, /cindy_computer|check_permissions|get_window_state|run_steps|unverified_steps|操控桌面/)
  }
})

test('#420 工作台两份派活说明绑定当前 head 和角色，测试员收到完整灰盒命令与宿主保护', () => {
  const repo = 'PraiseZhu/ai-workspace'
  const out = main(['--author-digest', AUTHOR, '--repo', repo, '--pr', '149', '--prev-head', PREV], { gh: fakeRepoGh(repo, 149) })
  for (const [role, packet] of [['reviewer', out.review], ['tester', out.e2e]]) {
    assert.ok(packet.includes(`head ${HEAD}`))
    assert.equal(packet.split('\n').at(-1), `local-review ${role} ${HEAD} success P0=0 P1=0 P2=0`)
    assert.doesNotMatch(packet, /<head>/)
  }
  assert.ok(out.e2e.includes('(cd .worktrees/test/e2e-149 && timeout 300 node "$HOME/.agents/skills/pr-merge/scripts/run-graybox.mjs" scripts/e2e/workbench-graybox.mjs --repo-dir . --kind ai-workspace --json)'))
  assert.match(out.e2e, /不退出、不重启 Cindy/)
})

test('按实际作者换边，缺失、无法识别或型号不符时不派', () => {
  const args = ['--repo', 'PraiseZhu/panoptes', '--pr', '299']
  const run = current_route => main([...args, '--author-digest',
    JSON.stringify({ ok: true, session_id: 'author', current_route })], { gh: fakeGh(HEAD, [[{ filename: 'src/a.mjs' }]]) })
  assert.equal(run({ harness: 'codex', model: 'gpt-6.3-astra' }).review_route, 'praise-review-agy')
  assert.equal(run(AGY).review_route, 'praise-review')
  for (const harness of ['acp', 'cc', 'claude-code']) {
    assert.equal(run({ harness, model: 'claude-opus-5-5' }).review_route, 'praise-review')
  }
  assert.equal(run({ harness: 'pi', model: 'deepseek/deepseek-v4.1-flash' }).review_route, 'praise-review')
  assert.equal(run({ harness: 'pi', model: 'openai/gpt-6.3-astra' }).review_route, 'praise-review-agy')
  for (const route of [null, {}, { harness: 'acp' }, { ...AGY, harness: 'codex' }]) {
    assert.throws(() => run(route), /get_task_digest/)
  }
})

test('#523 输出包含 test_route，且审查与测试派工包都写明只传 model_group', () => {
  const out = main(['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299'], {
    gh: fakeGh(HEAD, [[{ filename: 'src/a.mjs' }]]),
  })
  assert.equal(out.review_route, 'praise-review')
  assert.equal(out.test_route, 'praise-e2e')
  assert.match(out.review, /只传 model_group="praise-review"，禁止写死 model/)
  assert.match(out.e2e, /只传 model_group="praise-e2e"（真机手测传 "praise-handtest"），禁止写死 model/)
})

test('任务知识按审测角色和提交独立取用，不复用执行包或预置结论', () => {
  const repo = 'PraiseZhu/ai-workspace'
  const issue = repo + '#11'
  const scope = ['skills/approve-exec/scripts/batch.mjs']
  const roles = { reviewer: { specialty: true }, tester: { specialty: true } }
  const knowledge = { repo, ref: issue, head: HEAD, pr: 12, newTask: true, author: 'PraiseZhu', roles, scope }
  const run = k => buildPackets({ repo, number: 12, author: AGY, issue, files: [{ filename: scope[0] }],
    knowledge: k, specialty: 'workspace' }, { head: HEAD, base: 'main', login: 'PraiseZhu' })
  const old = run()
  const next = run(knowledge)
  assert.match(next.review, /任务知识 reviewer[^]*决定：子单由主控验收/)
  assert.doesNotMatch(next.review, /反例核对：/)
  assert.match(next.e2e, /任务知识 tester[^]*反例核对：对比首行/)
  assert.doesNotMatch(next.e2e, /决定：子单/)
  assert.equal(run({ ...knowledge, roles: { reviewer: roles.reviewer } }).e2e, old.e2e)
  assert.deepEqual(run({ ...knowledge, head: PREV }), old)
  assert.deepEqual({ ...next, review: old.review, e2e: old.e2e }, old)
})

test('按编号继承，重复意见合并，失效或冲突不能清空必修项', () => {
  const finding = { id: 'F1', head: PREV, trigger: '空输入', evidence: 'case-1', impact: '漏报', baseline: '旧版正常', status: '未结' }
  const fixed = { ...finding, head: HEAD, status: '已修', reason: '补判空', retest: 'case-1 通过', resolves: finding.evidence }
  function packet(previous, decisions, current = HEAD, prior = PREV) {
    const args = ['--author-digest', AUTHOR, '--repo', 'PraiseZhu/panoptes', '--pr', '299', '--prev-head', prior, '--prev-findings', 'f', '--settled', 's']
    return main(args, { gh: fakeGh(current), read: key => JSON.stringify(key === 'f' ? previous : decisions) })
  }
  const first = packet([finding, finding], [], PREV)
  assert.equal(first.findings.items.length, 1)
  assert.equal(first.findings.items[0].status, '未结')
  assert.equal(packet(first.findings, []).findings.items[0].status, '未结')
  const closed = packet(first.findings, [fixed])
  assert.equal(closed.findings.items[0].status, '已修')
  assert.match(closed.e2e, /case-1 通过/)
  assert.equal(packet(closed.findings, []).findings.items[0].status, '已修')
  const next = 'c'.repeat(40)
  const limited = packet([], [{ ...fixed, validThrough: HEAD }]).findings
  assert.equal(packet(limited, [], next, HEAD).findings.items[0].status, '待证')
  const renewed = packet(limited, [{ ...fixed, head: next, validThrough: next }], next, HEAD)
  assert.equal(renewed.findings.items[0].status, '已修')
  const invalid = packet([], [{ ...fixed, invalidated: true }]).findings
  assert.equal(invalid.items[0].status, '待证')
  assert.equal(packet(invalid, [{ ...fixed, head: next }], next, HEAD).findings.items[0].status, '已修')
  const inherited = packet(closed.findings, [], next, HEAD).findings
  assert.equal(inherited.items[0].status, '已修')
  assert.equal(inherited.items[0].decisionHead, HEAD)
  assert.equal(inherited.items[0].retest, fixed.retest)
  assert.equal(packet(inherited, [{ ...finding, head: next, evidence: '回归' }], next, HEAD).findings.items[0].status, '待证')
  assert.equal(packet(closed.findings, [{ ...fixed, head: next, invalidated: true }], next, HEAD).findings.items[0].status, '待证')
  for (const change of [{ invalidated: true }, { reason: '' }, { evidence: 'case-2' }, { retest: '' }]) {
    assert.equal(packet([finding], [{ ...fixed, ...change }]).findings.items[0].status, '待证')
  }
  const old = { ...fixed, status: '既有未加重', baseline: '旧版同样漏报' }
  assert.equal(packet([], [old]).findings.items[0].status, '既有未加重')
  const conflict = packet([{ ...old, status: '待证' }], [old])
  assert.equal(conflict.findings.items[0].status, '待证')
  assert.equal(conflict.review.match(/逐项裁决/g).length, 1)
  assert.throws(() => packet({ ...first.findings, number: 2 }, []), /来源/)
})
