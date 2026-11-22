#!/usr/bin/env node
// block-no-verify 的分段包装（2026-11-02 复盘第 5 条）。
// 原包对整行命令找 `-n`：同一行里只要有 `git commit`，`grep -n` 也会被当成 `git commit -n` 拦下。
// 这里按 shell 分隔符（引号内不切）把命令拆成段，`-n` 只在含 git 命令的那一段里判；
// `--no-verify` 与 core.hooksPath 覆盖仍按整行判，强度不降。
import { readFileSync } from 'node:fs'

const PKG = '/Users/praise/.npm-global/lib/node_modules/block-no-verify/dist/index.js'
const { detectGitCommand, hasHooksPathOverride, parseInput } = await import(PKG)

// helpers
export function splitSegments(cmd) {
  const out = []
  let cur = ''
  let quote = null
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (quote) {
      cur += c
      if (c === '\\' && quote === '"' && i + 1 < cmd.length) { cur += cmd[++i]; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '\\' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue }
    if (c === "'" || c === '"') { quote = c; cur += c; continue }
    if (c === ';' || c === '\n' || c === '|' || c === '&' || c === '(' || c === ')') {
      if (cur.trim()) out.push(cur)
      cur = ''
      continue
    }
    cur += c
  }
  if (cur.trim()) out.push(cur)
  return out
}

export function decide(command) {
  const whole = detectGitCommand(command)
  if (!whole) return { blocked: false }
  if (/--no-verify\b/.test(command)) {
    return { blocked: true, reason: `BLOCKED: --no-verify flag is not allowed with git ${whole}. Git hooks must not be bypassed.` }
  }
  if (hasHooksPathOverride(command)) {
    return { blocked: true, reason: `BLOCKED: Overriding core.hooksPath is not allowed with git ${whole}. Git hooks must not be bypassed.` }
  }
  // `-n` 只对 git commit 有「跳过钩子」的意思；引号里的内容（提交说明）不算参数。
  for (const seg of splitSegments(command)) {
    if (detectGitCommand(seg) !== 'commit') continue
    const bare = seg.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""')
    if (/(?:^|\s)-[a-zA-Z]*n[a-zA-Z]*(?=\s|$)/.test(bare)) {
      return { blocked: true, reason: 'BLOCKED: --no-verify flag is not allowed with git commit. Git hooks must not be bypassed.' }
    }
  }
  return { blocked: false }
}

if (process.argv[2] === '--self-test') {
  const cases = [
    ['git commit -n -m x', true],
    ['git commit -qn -m x', true],
    ['git commit --no-verify -m x', true],
    ['git push --no-verify', true],
    ['git -c core.hooksPath=/dev/null commit -m x', true],
    ['git commit -m "a;" -n', true],
    ["git commit -m 'x | y' -n", true],
    ['grep -n foo f; git add . && git commit -q -m "msg"', false],
    ['git commit -q -m "x" && git merge -q --no-edit origin/main', false],
    ['grep -n x f | head; git commit -m "has -n inside quotes"', false],
    ['git merge -n origin/main', false],
    ['ls -n', false],
    ['git commit --amend -m x', false],
    ['git commit -am "fix"', false],
  ]
  let bad = 0
  for (const [cmd, want] of cases) {
    const got = decide(cmd).blocked
    if (got !== want) { bad++; console.error(`FAIL want=${want} got=${got}: ${cmd}`) }
  }
  console.log(bad ? `${bad} failed` : `all ${cases.length} passed`)
  process.exit(bad ? 1 : 0)
}

const raw = readFileSync(0, 'utf8')
const parsed = parseInput(raw)
const command = typeof parsed === 'string' ? parsed : parsed?.command ?? parsed?.input ?? raw
const r = decide(String(command ?? ''))
if (r.blocked) {
  console.error(r.reason)
  process.exit(2)
}
process.exit(0)
