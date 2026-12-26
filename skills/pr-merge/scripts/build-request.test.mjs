// 运行：node --test pr-merge/scripts/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { buildRequest, createGhRunner, SCHEMA } from './build-request.mjs'

const HEAD = 'a'.repeat(40)
const NOW = new Date('2026-11-06T12:00:00Z')

const MIVO_REPO = 'xindong/mivo-canvas-plugin'

// 测试替身 gh：prs 按 "owner/repo#n" 给出 PR 信息；calls 记下每次调用的参数
function fakeGh({ prs = {} } = {}) {
  const gh = (args, repo) => {
    gh.calls.push(args)
    if (args[1] === 'graphql') {
      assert.match(args.at(-1), /baseRef \{ name target \{ oid/)
      const number = /pullRequest\(number:(\d+)\)/.exec(args.at(-1))[1]
      const pr = prs[repo + '#' + number]
      return JSON.stringify({ data: { repository: { pullRequest: {
        author: { login: pr.login }, state: pr.state.toUpperCase(), headRefOid: pr.head, baseRefOid: 'b'.repeat(40),
        baseRefName: pr.base.ref, baseRef: { name: pr.base.ref, target: { oid: pr.base.sha } },
        body: pr.body, isDraft: args.at(-1).includes('isDraft') ? pr.draft : undefined,
        merged: pr.merged, mergeCommit: { oid: pr.merge },
      } } } })
    }
    const m = args[1].match(/^repos\/(.+)\/pulls\/(\d+)$/)
    if (!m) throw new Error(`unexpected gh ${args.join(' ')}`)
    return JSON.stringify(prs[`${m[1]}#${m[2]}`] ?? { login: 'PraiseZhu', state: 'open', merged: false, head: HEAD })
  }
  gh.calls = []
  return gh
}

const input = (prs, extra = {}) => ({ session_id: 's1', session_title: '#12-示例丨1106', machine: 'Mini', authorization_text: '合并', prs, ...extra })

test('新旧 Mivo 的作者走合并伙伴，Cindy 仍被排除', () => {
  const repo = 'xindong/cindy-mivo-plugin'
  const gh = fakeGh({ prs: {
    [`${repo}#2`]: { login: 'praise-qa[bot]', state: 'open', merged: false, head: HEAD },
    [`${repo}#3`]: { login: 'someone', state: 'open', merged: false, head: HEAD },
  } })
  const old = [{ repo: MIVO_REPO, number: 1918 }]
  const opts = { gh, now: () => NOW }
  assert.equal(JSON.stringify(buildRequest(input(old), opts).request), JSON.stringify({
    schema: 'praise-merge/request@1', session_id: 's1', session_title: '#12-示例丨1106', machine: 'Mini',
    authorized_at: '2026-11-06T12:00:00.000Z', authorization_text: '合并',
    prs: [{ repo: MIVO_REPO, number: 1918, head_sha_at_auth: HEAD }],
  }))
  const { request, direct, returned } = buildRequest(input([
    ...old, { repo, number: 1 }, { repo, number: 2 }, { repo, number: 3 }, { repo: 'makecindy/cindy', number: 9 },
  ]), opts)
  assert.deepEqual(request.prs, [
    { repo: MIVO_REPO, number: 1918, head_sha_at_auth: HEAD },
    { repo, number: 1, head_sha_at_auth: HEAD },
    { repo, number: 2, head_sha_at_auth: HEAD },
  ])
  assert.deepEqual(direct, [])
  assert.deepEqual(returned, [
    { id: `${repo}#3`, reason: '作者不是 PraiseZhu 或 praise-qa[bot]（实际 someone）' },
    { id: 'makecindy/cindy#9', reason: '无合并权限' },
  ])
  assert.equal(gh.calls.some((args) => args[1] === 'repos/makecindy/cindy/pulls/9'), false)
})

test('#11 SC1 Mivo PR 进 request.prs，其他仓 PR 进 direct（带 head 和 after）；请求字段齐全', () => {
  const OTHER = 'b'.repeat(40)
  const gh = fakeGh({ prs: { 'PraiseZhu/vigil#13': { login: 'PraiseZhu', state: 'open', merged: false, head: OTHER } } })
  const { request, direct, returned } = buildRequest(input([
    { repo: MIVO_REPO, number: 1918 },
    { repo: 'PraiseZhu/vigil', number: 12 },
    { repo: 'PraiseZhu/vigil', number: 13, after: ['PraiseZhu/vigil#12'] },
  ]), { gh, now: () => NOW })
  assert.equal(request.schema, SCHEMA)
  assert.equal(request.authorized_at, '2026-11-06T12:00:00.000Z')
  assert.equal(request.authorization_text, '合并')
  assert.deepEqual(request.prs, [{ repo: MIVO_REPO, number: 1918, head_sha_at_auth: HEAD }])
  assert.deepEqual(direct, [
    { repo: 'PraiseZhu/vigil', number: 12, head: HEAD },
    { repo: 'PraiseZhu/vigil', number: 13, head: OTHER, after: ['praisezhu/vigil#12'] },
  ])
  assert.deepEqual(returned, [])
})

test('#11 SC1 只有非 Mivo PR 时 request 为 null，PR 全在 direct', () => {
  const { request, direct } = buildRequest(input([
    { repo: 'PraiseZhu/vigil', number: 12 },
    { repo: 'PraiseZhu/ai-workspace', number: 11 },
  ]), { gh: fakeGh(), now: () => NOW })
  assert.equal(request, null)
  assert.deepEqual(direct.map((d) => `${d.repo}#${d.number}`), ['PraiseZhu/vigil#12', 'PraiseZhu/ai-workspace#11'])
})

test('#11 SC1 只有 Mivo PR 时 direct 为空', () => {
  const { request, direct } = buildRequest(input([{ repo: MIVO_REPO, number: 1918 }]), { gh: fakeGh(), now: () => NOW })
  assert.equal(request.prs.length, 1)
  assert.deepEqual(direct, [])
})

test('#11 SC2 praise-qa[bot] 的 Mivo PR 接受；其他仓 praise-qa[bot] 的 PR 退回，原因带期望值和实际值', () => {
  const bot = { login: 'praise-qa[bot]', state: 'open', merged: false, head: HEAD }
  const gh = fakeGh({ prs: { [`${MIVO_REPO}#1960`]: bot, 'PraiseZhu/a#7': bot, [`${MIVO_REPO}#1961`]: { ...bot, login: 'someone' } } })
  const { request, direct, returned } = buildRequest(input([
    { repo: MIVO_REPO, number: 1960 },
    { repo: 'PraiseZhu/a', number: 7 },
    { repo: MIVO_REPO, number: 1961 },
  ]), { gh, now: () => NOW })
  assert.deepEqual(request.prs.map((p) => p.number), [1960])
  assert.deepEqual(direct, [])
  const reasons = Object.fromEntries(returned.map((r) => [r.id, r.reason]))
  assert.equal(reasons['praisezhu/a#7'], '作者不是 PraiseZhu（实际 praise-qa[bot]）')
  assert.equal(reasons[`${MIVO_REPO}#1961`], '作者不是 PraiseZhu 或 praise-qa[bot]（实际 someone）')
})

test('#11 SC3 不读 commit status，结果里没有 GPT 单审证据提醒', () => {
  const gh = fakeGh()
  const result = buildRequest(input([
    { repo: 'PraiseZhu/a', number: 1 },
    { repo: MIVO_REPO, number: 1918 },
  ]), { gh, now: () => NOW })
  assert.deepEqual(gh.calls.map((args) => args[1]), ['repos/PraiseZhu/a/pulls/1', `repos/${MIVO_REPO}/pulls/1918`])
  assert.deepEqual(Object.keys(result).sort(), ['direct', 'request', 'returned'])
  assert.doesNotMatch(JSON.stringify(result), /GPT 单审|gpt-review/)
})

test('Mivo PR 依赖本会话直接合的 PR：退回（伙伴等不到它）；依赖它的 Mivo PR 连锁退回', () => {
  const { request, direct, returned } = buildRequest(input([
    { repo: 'PraiseZhu/a', number: 1 },
    { repo: MIVO_REPO, number: 1918, after: ['PraiseZhu/a#1'] },
    { repo: MIVO_REPO, number: 1919, after: [`${MIVO_REPO}#1918`] },
  ]), { gh: fakeGh(), now: () => NOW })
  assert.equal(request, null)
  assert.deepEqual(direct.map((d) => d.number), [1])
  const reasons = Object.fromEntries(returned.map((r) => [r.id, r.reason]))
  assert.equal(reasons[`${MIVO_REPO}#1918`], '依赖的 praisezhu/a#1 由本会话直接合，伙伴等不到它：等它合入后再说「合并」')
  assert.equal(reasons[`${MIVO_REPO}#1919`], `依赖的 ${MIVO_REPO}#1918 被退回`)
})

test('SC3 作者不对、已关闭、已合并、排除仓的 PR 不进请求并给出原因；依赖它们的也退回', () => {
  const gh = fakeGh({ prs: {
    'PraiseZhu/a#1': { login: 'someone', state: 'open', merged: false, head: HEAD },
    'PraiseZhu/a#2': { login: 'PraiseZhu', state: 'closed', merged: false, head: HEAD },
    'PraiseZhu/a#3': { login: 'PraiseZhu', state: 'closed', merged: true, head: HEAD },
  } })
  const { direct, returned } = buildRequest(input([
    { repo: 'PraiseZhu/a', number: 1 },
    { repo: 'PraiseZhu/a', number: 2 },
    { repo: 'PraiseZhu/a', number: 3 },
    { repo: 'makecindy/cindy', number: 9 },
    { repo: 'PraiseZhu/a', number: 4, after: ['PraiseZhu/a#1'] },
    { repo: 'PraiseZhu/a', number: 5 },
  ]), { gh, now: () => NOW })
  assert.deepEqual(direct.map((p) => p.number), [5])
  const reasons = Object.fromEntries(returned.map((r) => [r.id, r.reason]))
  assert.match(reasons['praisezhu/a#1'], /作者不是 PraiseZhu（实际 someone）/)
  assert.equal(reasons['praisezhu/a#2'], 'PR 已关闭')
  assert.equal(reasons['praisezhu/a#3'], 'PR 已合并')
  assert.equal(reasons['makecindy/cindy#9'], '无合并权限')
  assert.equal(reasons['praisezhu/a#4'], '依赖的 praisezhu/a#1 被退回')
})

test('SC3 依赖成环：整份拒收', () => {
  assert.throws(() => buildRequest(input([
    { repo: 'PraiseZhu/a', number: 1, after: ['PraiseZhu/a#2'] },
    { repo: 'PraiseZhu/a', number: 2, after: ['PraiseZhu/a#1'] },
  ]), { gh: fakeGh() }), /after 依赖成环/)
})

test('SC1 / SC4 / SC5 SKILL.md 写明触发边界、回复表格和送达失败时的做法', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  const description = skill.split('---')[1]
  assert.match(description, /消息就是「合并」本身，或「合并」后面跟 PR 号 \/ 链接/)
  assert.match(description, /「合并这两个文件」「合并分支冲突」这类说法不是触发/)
  assert.match(skill, /\| PR \| 顺序 \| 怎么合 \| 缺项 \/ 原因 \|/)
  assert.match(skill, /PR 号都带链接/)
  assert.match(skill, /先查伙伴有没有收到这条请求，再决定是否重发/)
  assert.match(skill, /如实告诉用户「没交出去」/)
})

test('经软链调用时照常执行（~/.claude/skills 是软链），不会静默退出', async () => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, symlinkSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, dirname } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const dir = mkdtempSync(join(tmpdir(), 'pr-merge-link-'))
  try {
    const link = join(dir, 'skills')
    symlinkSync(join(dirname(fileURLToPath(import.meta.url)), '..'), link)
    const input = join(dir, 'in.json')
    writeFileSync(input, JSON.stringify({ authorization_text: '合并', prs: [] }))
    const res = spawnSync(process.execPath, [join(link, 'scripts', 'build-request.mjs'), '--input', input], { encoding: 'utf8' })
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /build-request: 输入缺少 session_id/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('notify_session：<64 位十六进制 deviceId>::<会话 id> 原样进请求；格式不对就报错；不传就没有这个字段', () => {
  const addr = `${'a'.repeat(64)}::a9f5c655-3fe5-44d4-84b4-9fcefab4cc26`
  const prs = [{ repo: MIVO_REPO, number: 1918 }]
  const { request } = buildRequest(input(prs, { notify_session: addr }), { gh: fakeGh(), now: () => NOW })
  assert.equal(request.notify_session, addr)
  for (const bad of ['a9f5c655', `${'a'.repeat(63)}::s1`, `${'A'.repeat(64)}::s1`, `${'a'.repeat(64)}::`, `${'a'.repeat(64)}::s 1`]) {
    assert.throws(() => buildRequest(input(prs, { notify_session: bad }), { gh: fakeGh(), now: () => NOW }), /notify_session 要写成 <deviceId>::<会话 id>/)
  }
  const plain = buildRequest(input(prs), { gh: fakeGh(), now: () => NOW }).request
  assert.equal('notify_session' in plain, false)
})

test('#11 SC4 SKILL.md 写明两路分工、直接合的全部条件、带 --match-head-commit 的合并命令、缺单审或 e2e 时不合', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  const description = skill.split('---')[1]
  assert.match(description, /Mivo 仓交 Mini 合并伙伴，其他仓由本会话用 gh 合（缺单审\/e2e 补齐，有 local-review 按档补审），缺项不合/)
  assert.match(skill, /\*\*Mivo PR\*\*（`xindong\/mivo-canvas-plugin`、`xindong\/cindy-mivo-plugin`）：交给合并伙伴/)
  assert.match(skill, /\*\*其他仓 PR\*\*：本会话自己用 `gh` 合/)
  assert.match(skill, /PR open、非 Draft、作者 PraiseZhu、base 是仓库默认分支/)
  assert.match(skill, /required checks 全部成功：`gh pr checks <号> -R <repo>` 退出码为 0，并且至少有一项检查/)
  assert.match(skill, /`mergeStateStatus` 是 `CLEAN`/)
  assert.match(skill, /没有未 resolve 的讨论/)
  assert.match(skill, /本会话有\*\*当前 head\*\* 的单审通过和 e2e 通过/)
  assert.match(skill, /不合，回复表写「缺单审」「缺 e2e」或卡住的原因/)
  assert.match(skill, /只有 BEHIND 时才同步 main/)
  assert.match(skill, /gh pr update-branch <号> -R <repo>/)
  assert.match(skill, /单审和 e2e 也要按新 head 重做，之前的结论不算/)
  assert.match(skill, /gh pr merge <号> -R <repo> --squash --delete-branch --match-head-commit <核对过的 head>/)
  assert.match(skill, /按 `after` 顺序逐个处理/)
  assert.match(skill, /说过「合并」或收尾后 PR 又改了，授权仍有效，但单审和 e2e 要按新 head 重做/)
  assert.match(skill, /交伙伴、本会话已合（带合并提交前 7 位）、没合：缺什么/)
})

test('#11 SC5 attest.mjs、patch-id.mjs、attest.test.mjs 已删除，SKILL.md 不再提它们，也不再写 PR 证据', async () => {
  const { existsSync } = await import('node:fs')
  for (const name of ['attest.mjs', 'patch-id.mjs', 'attest.test.mjs']) assert.equal(existsSync(new URL(`./${name}`, import.meta.url)), false, `${name} 应已删除`)
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  assert.doesNotMatch(skill, /attest|patch-id/)
  assert.doesNotMatch(skill, /在 PR 上写证据/)
})

test('#11 SC6 SKILL.md 写明缺当前 head 的单审或 e2e 时派 Orca reviewer / tester 补齐，通过再合；有确认成立的 P0/P1/P2 时不合', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /缺单审或 e2e 时本会话派 Orca reviewer \/ tester 补齐，通过再合/)
  assert.match(skill, /\*\*缺单审或 e2e 时由本会话补齐。\*\* 按风险派 Orca reviewer 做单审，tester 传 `model_group: "praise-e2e"` 做 e2e/)
  assert.match(skill, /查出确认成立的 P0\/P1\/P2：不合，把问题交给作者会话修，回复表写卡在哪/)
})

test('#12 审查 P2-1 未解决讨论分页数完全部，读不完就当作不满足；不再只取前 100 条', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /没有未 resolve 的讨论：分页数完全部讨论，未解决数为 0。命令退出码不是 0、或没有输出一个数字，就当作不满足/)
  assert.match(skill, /gh api graphql --paginate --slurp -f query='query\(\$o:String!,\$r:String!,\$n:Int!,\$endCursor:String\)/)
  assert.match(skill, /reviewThreads\(first:100,after:\$endCursor\)\{pageInfo\{hasNextPage endCursor\} nodes\{isResolved\}\}/)
  assert.match(skill, /jq '\[\.\[\]\.data\.repository\.pullRequest\.reviewThreads\.nodes\[\] \| select\(\.isResolved \| not\)\] \| length'/)
  assert.doesNotMatch(skill, /reviewThreads\(first:100\)\{/)
})

test('#12 审查 P2-2 紧挨着合并命令前重新核对 head、检查、CLEAN、未解决讨论，任一不满足就不合', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /`headRefOid` 等于第 4 步审过、测过的 head；`gh pr checks` 满足条件 2；`mergeStateStatus` 是 `CLEAN`（条件 3）；未解决讨论数是 0（条件 4）。任一不满足就不合，回到第 1 步/)
})

test('单审按风险选择智能路由，保留只读审查流程', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /取 `review-packets\.mjs` 输出的 `review_route` 作为 `model_group`/)
  assert.match(skill, /只能升不能降/)
  assert.match(skill, /praise-review/)
  assert.match(skill, /praise-review-deep/)
  assert.match(skill, /先加载 review-pr skill、只审查只回报/)
})

test('#12 复审 P2 第 6 步重核条件 1 全部（含 base 仍是默认分支），再加 head、检查、CLEAN、讨论', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /\*\*紧挨着合并命令前重新核对一遍：\*\* 条件 1 全部（PR open、非 Draft、作者 PraiseZhu、`baseRefName` 仍是仓库默认分支）；`headRefOid` 等于第 4 步审过、测过的 head/)
  assert.match(skill, /gh pr view <号> -R <repo> --json state,isDraft,author,baseRefName,headRefOid,mergeStateStatus/)
})

test('#122 SC5 pr-merge 认可 lead 当前 head 裁决与独立验收后部署授权', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  for (const must of [
    'lead 的通过裁决可授权合并（当前 head 绑定）',
    'xindong/mivo-canvas`、`xindong/xdmaker`',
    'makecindy/cindy` 仍无合并权限',
    '执行合并前仍须先过第 3 节 `build-request.mjs` 预校验与排除名单检查',
    'lead_verdict',
    'lead 判定的 40 位 sha',
    'authorization_text` 附上用户授权原话',
    '`admin`、跳过门禁、改 CI 不在此授权范围内，仍须用户当次点名',
    '合并后部署授权来源',
    'lead 完成当前 head 的独立验收后，按仓内已有部署入口部署',
    '拿首轮真实运行证据，失败按入口回滚并报告',
  ]) {
    assert.ok(skill.includes(must), `pr-merge SKILL.md 缺少「${must}」`)
  }
  assert.equal(skill.includes('以及由 BUILD 明确验收通过并写明 head 授权的 PR'), false, 'pr-merge SKILL.md 不得包含敞口兜底句')
  const head = 'a'.repeat(40)
  const authText = '批准执行运行章程：lead 判定通过'
  const out = buildRequest({
    session_id: 'lead-122',
    notify_session: `${'b'.repeat(64)}::lead-122`,
    authorization_text: authText,
    prs: [{ repo: 'xindong/mivo-canvas-plugin', number: 3200 }],
  }, {
    gh: () => JSON.stringify({ login: 'PraiseZhu', state: 'open', merged: false, head }),
    now: () => new Date('2026-12-07T14:30:00Z'),
  })
  assert.equal(out.returned.length, 0)
  assert.equal(out.request.authorization_text, authText)
  assert.equal(out.request.prs[0].head_sha_at_auth, head)
})

test('#161 SC1 buildRequest：排除仓始终退回，lead_verdict 只校验允许仓的当前 head', () => {
  const head1 = '1'.repeat(40)
  const head2 = '2'.repeat(40)
  const otherHead = '9'.repeat(40)
  const gh = fakeGh({
    prs: {
      'xindong/xdmaker#41': { login: 'PraiseZhu', state: 'open', merged: false, head: head1 },
      'xindong/mivo-canvas#42': { login: 'PraiseZhu', state: 'open', merged: false, head: head2 },
      'xindong/xdmaker#43': { login: 'PraiseZhu', state: 'open', merged: false, head: otherHead },
    },
  })

  // 1) 排除仓即使有 lead_verdict 也不放行；无排除的 PR 由当前 head 校验。
  const withVerdict = buildRequest(input([
    { repo: 'xindong/xdmaker', number: 41, lead_verdict: { verdict: '通过', head: head1 } },
    { repo: 'xindong/mivo-canvas', number: 42, lead_verdict: { verdict: '通过', head: head2.toUpperCase() } },
    { repo: 'makecindy/cindy', number: 99, lead_verdict: { verdict: '通过', head: head1 } },
  ]), { gh, now: () => NOW })
  assert.equal(withVerdict.request, null)
  assert.deepEqual(withVerdict.returned, [
    { id: 'xindong/xdmaker#41', reason: '仓在排除名单里' },
    { id: 'xindong/mivo-canvas#42', reason: '仓在排除名单里' },
    { id: 'makecindy/cindy#99', reason: '无合并权限' },
  ])
  assert.equal(gh.calls.some((args) => args[1] === 'repos/makecindy/cindy/pulls/99'), false)

  // 2) 不带 build_premerge：xindong/xdmaker、xindong/mivo-canvas 照旧退回「仓在排除名单里」，makecindy/cindy 退回「无合并权限」，都不调 gh
  const ghNoVerdict = fakeGh()
  const withoutVerdict = buildRequest(input([
    { repo: 'xindong/xdmaker', number: 41 },
    { repo: 'xindong/mivo-canvas', number: 42 },
    { repo: 'makecindy/cindy', number: 99 },
  ]), { gh: ghNoVerdict, now: () => NOW })
  assert.equal(withoutVerdict.request, null)
  assert.deepEqual(withoutVerdict.direct, [])
  assert.deepEqual(withoutVerdict.returned, [
    { id: 'xindong/xdmaker#41', reason: '仓在排除名单里' },
    { id: 'xindong/mivo-canvas#42', reason: '仓在排除名单里' },
    { id: 'makecindy/cindy#99', reason: '无合并权限' },
  ])
  assert.equal(ghNoVerdict.calls.length, 0)

  // 3) lead_verdict 为「不通过」或 PR head 已变化：均不得放行进 direct
  const rejected = buildRequest(input([
    { repo: 'PraiseZhu/app', number: 41, lead_verdict: { verdict: '不通过', head: head1 } },
    { repo: 'PraiseZhu/app', number: 43, lead_verdict: { verdict: '通过', head: head1 } },
  ]), { gh, now: () => NOW })
  assert.deepEqual(rejected.direct, [])
  const rejectedReasons = Object.fromEntries(rejected.returned.map((r) => [r.id, r.reason]))
  assert.match(rejectedReasons['praisezhu/app#41'], /lead 判定未通过/)
  assert.match(rejectedReasons['praisezhu/app#43'], /head 已变化/)

  // 4) 格式非法的 lead_verdict 抛错拒绝
  for (const bad of [
    true,
    { verdict: 'ok', head: head1 },
    { verdict: '通过', head: 'short' },
    { verdict: '通过', head: head1, extra: 1 },
  ]) {
    assert.throws(
      () => buildRequest(input([{ repo: 'PraiseZhu/app', number: 41, lead_verdict: bad }]), { gh, now: () => NOW }),
      /lead_verdict/,
    )
  }
})

test('#161 SC4 pr-merge SKILL.md 第 3 节写明 lead_verdict 字段与排除原因', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  const sec3Start = skill.indexOf('## 3. 生成请求并分路')
  const sec4Start = skill.indexOf('## 4. 本会话直接合')
  assert.ok(sec3Start >= 0 && sec4Start > sec3Start)
  const sec3 = skill.slice(sec3Start, sec4Start)
  for (const must of [
    'lead_verdict',
    'verdict',
    'xindong/mivo-canvas',
    'xindong/xdmaker',
    'makecindy/cindy',
    '无合并权限',
  ]) {
    assert.ok(sec3.includes(must), `pr-merge SKILL.md 第 3 节缺少「${must}」`)
  }
})

test('#192 SC1/SC2 build-request 读取走 Praise Merge；mergeStateStatus/mergeable 保留个人；makecindy 回退个人留 1 行', () => {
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
    return JSON.stringify({ login: 'PraiseZhu', state: 'open', merged: false, head: HEAD })
  }
  const gh = createGhRunner({ exec, env: { PATH: process.env.PATH, GH_TOKEN: 'personal', GITHUB_TOKEN: 'personal2' }, getToken })

  buildRequest(input([
    { repo: 'PraiseZhu/ai-workspace', number: 12 },
    { repo: MIVO_REPO, number: 1918 },
  ]), { gh, now: () => NOW })

  assert.equal(seen.length, 2)
  assert.equal(seen[0].env.GH_APP, 'Praise Merge')
  assert.equal(seen[0].env.GH_TOKEN, 'Praise Merge-PraiseZhu-token')
  assert.equal(seen[0].env.GITHUB_TOKEN, undefined)
  assert.equal(seen[1].env.GH_APP, 'Praise Merge')
  assert.equal(seen[1].env.GH_TOKEN, 'Praise Merge-xindong-token')

  // SC2：读 mergeStateStatus / mergeable 不带 App 令牌，不触发签发
  const beforeTokens = tokenCalls.length
  gh(['pr', 'view', '12', '-R', 'PraiseZhu/ai-workspace', '--json', 'mergeStateStatus,mergeable'])
  gh(['api', 'repos/PraiseZhu/ai-workspace/pulls/12', '--jq', '{mergeable: .mergeable}'])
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
    gh(['api', 'repos/makecindy/cindy/pulls/9', '--jq', '{login: .user.login}'])
    gh(['api', 'repos/makecindy/cindy/pulls/10', '--jq', '{login: .user.login}'])
  } finally {
    process.stderr.write = origWrite
  }
  assert.equal(seen[4].env.GH_TOKEN, undefined)
  assert.equal(seen[4].env.GH_APP, undefined)
  assert.equal(seen[5].env.GH_TOKEN, undefined)
  const fallbackLines = stderrText.trim().split('\n').filter((line) => line.includes('personal_fallback'))
  assert.deepEqual(fallbackLines, ['personal_fallback: makecindy'])

  // 仓名含 viewer 不得误判为个人身份字段，仍走 Praise Merge
  gh(['api', 'repos/PraiseZhu/viewer-tools/pulls/1', '--jq', '{login: .user.login}'])
  assert.equal(seen[6].env.GH_APP, 'Praise Merge')
  assert.equal(seen[6].env.GH_TOKEN, 'Praise Merge-PraiseZhu-token')
})

test('无检查例外即使提交匹配也不能靠自填章程放行', () => {
  const repo = 'example/demo'
  const entry = { action: 'no-ci', repo, target: repo + '#1' }
  const charter = { merge: { auto_request: true, bases: ['main'] }, conflict: { same_file: 'serial' },
    prereview: 'all', early_start: false, max_parallel: 1, user_words: '确认', manual_test: '自动',
    lead_session: 'a'.repeat(64) + '::demo', authorization: { entries: [entry] } }
  const comments = [{ user: 'test', body: '<!-- approve-exec:charter v1 ' + JSON.stringify(charter) + ' -->' }]
  const charterGh = Object.assign(() => comments, { __login: 'test' })
  const evidence = { weakenTests: false, skipReview: false, failedCheck: false, overBudget: false,
    irreversibleDelete: false, forceMain: false, outsideMessage: false, noCI: true,
    fullTests: true, independentReview: true, e2e: true }
  const run = head => buildRequest(input([{ repo, number: 1,
    exception: { root: repo + '#2', action: entry.action, head, evidence } }]), { gh: fakeGh(), charterGh })
  assert.equal(run(HEAD).direct.length, 0)
  assert.equal(run('b'.repeat(40)).direct.length, 0)
  comments.push({ user: 'test', body: '收回授权' })
  assert.equal(run(HEAD).direct.length, 0)
})

test('派发和接管后重新读取 PR，换分支、任务或提交均退回', () => {
  const repo = 'example/demo'
  const scope = { root: repo + '#3', task: repo + '#2', base: 'main', head: HEAD }
  const pr = { login: 'PraiseZhu', state: 'open', merged: false, draft: false,
    head: HEAD, base: 'main', body: '任务 issue：' + scope.task }
  const run = patch => buildRequest(input([{ repo, number: 1, scope }]), {
    gh: fakeGh({ prs: { [repo + '#1']: { ...pr, ...patch } } }),
  })
  assert.equal(run({}).direct.length, 1)
  for (const patch of [{ draft: true }, { base: 'release' }, { head: 'b'.repeat(40) },
    { body: '任务 issue：example/demo#7' }, { body: pr.body + '\n' + pr.body }]) {
    assert.match(run(patch).returned[0].reason, /重新核实/)
  }
})

test('恢复直接请求只引用当前目标的实测记录，不改变授权或伙伴协议', () => {
  const repo = 'PraiseZhu/ai-workspace'
  const base = { ref: 'integration/sample', sha: 'b'.repeat(40) }
  const evidence = { version: 1, repo, pr: 1, head: HEAD, base, tested: { kind: 'head', sha: HEAD } }
  const review = { evidence, target: base, status: 'completed', conclusion: 'success' }
  const run = (extra, changes = {}) => buildRequest(input([{ repo, number: 1, ...extra }]), {
    gh: fakeGh({ prs: { [repo + '#1']: { login: 'PraiseZhu', state: 'open', head: HEAD, base, ...changes } } }),
  })
  const scope = { root: repo + '#3', task: repo + '#2', base: base.ref, head: HEAD }
  const current = { body: '任务 issue：' + scope.task, draft: false }
  assert.deepEqual(run({ review, scope }, current).direct[0].review.evidence, evidence)
  for (const patch of [{ draft: true }, { draft: undefined }, { body: '任务 issue：example/demo#7' }, { base: { ...base, ref: 'main' } }]) {
    assert.match(run({ review, scope }, { ...current, ...patch }).returned[0].reason, /重新核实/)
  }
  assert.equal(run({}).direct[0].review, undefined)
  assert.deepEqual(run({ review }).direct[0].review.evidence, evidence)
  assert.equal(run({ review }, { base: { ...base, ref: 'main' } }).direct[0].review.evidence, null)
  assert.equal(run({ review }, { base: { ...base, sha: 'c'.repeat(40) } }).direct[0].review.evidence, null)
  assert.equal(run({ review: { ...review, conclusion: null } }).direct[0].review.evidence, null)
  assert.equal(run({ review, lead_verdict: { verdict: '通过', head: HEAD } }, { head: base.sha }).direct.length, 0)
  assert.equal(run({ review }, { merged: true, merge: base.sha }).returned[0].mergedSha, base.sha)
  const partner = buildRequest(input([{ repo: MIVO_REPO, number: 1, review }]), { gh: fakeGh() })
  assert.deepEqual(partner.request.prs, [{ repo: MIVO_REPO, number: 1, head_sha_at_auth: HEAD }])
})
