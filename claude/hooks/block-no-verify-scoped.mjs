#!/usr/bin/env node
// block-no-verify 的零外部依赖分段实现（2026-11-02 复盘第 5 条；2026-12-08 内联消除 ~/.npm-global 硬编码）。
// 按 shell 分隔符（引号内不切）拆段，`-n` 只在含 git commit 的那一段判；
// `--no-verify` 与 `core.hooksPath` 覆盖按整行判，阻断时以 exit 2 拦截。
import { readFileSync } from 'node:fs'

const GIT_SUBCMDS = new Set(['commit', 'push', 'merge', 'cherry-pick', 'rebase', 'am'])

export function detectGitCommand(cmd) {
  if (!cmd || typeof cmd !== 'string') return null
  const bare = cmd.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""')
  // Match `git [global flags like -C dir, -c k=v, --git-dir=...] <subcommand>`
  const re = /(?:^|[;&|(\s])git\b([^;&|\n]*)/g
  let m
  while ((m = re.exec(bare)) !== null) {
    const tokens = m[1].trim().split(/\s+/).filter(Boolean)
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]
      if (t === '-C' || t === '-c' || t === '--git-dir' || t === '--work-tree' || t === '--namespace' || t === '--config-env') {
        i++
        continue
      }
      if (t.startsWith('-')) continue
      if (GIT_SUBCMDS.has(t)) return t
      break
    }
  }
  return null
}

export function hasHooksPathOverride(cmd) {
  if (!cmd || typeof cmd !== 'string') return false
  return /(?:^|\s)-c\s+["']?core\.hooksPath\s*=|GIT_CONFIG_PARAMETERS=[^\n]*core\.hooksPath/i.test(cmd)
}

export function parseInput(raw) {
  try {
    const obj = JSON.parse(raw)
    return (obj && obj.tool_input && typeof obj.tool_input.command === 'string') ? obj.tool_input.command : ''
  } catch {
    return ''
  }
}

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
    return { blocked: true, reason: `BLOCKED: --no-verify flag is not allowed with git ${whole}. Git hooks must not be bypassed.\n下一步：git ${whole} -h` }
  }
  if (hasHooksPathOverride(command)) {
    return { blocked: true, reason: `BLOCKED: Overriding core.hooksPath is not allowed with git ${whole}. Git hooks must not be bypassed.\n下一步：git config --show-origin --get-all core.hooksPath` }
  }
  for (const seg of splitSegments(command)) {
    if (detectGitCommand(seg) !== 'commit') continue
    const bare = seg.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""')
    if (/(?:^|\s)-[a-zA-Z]*n[a-zA-Z]*(?=\s|$)/.test(bare)) {
      return { blocked: true, reason: 'BLOCKED: --no-verify flag is not allowed with git commit. Git hooks must not be bypassed.\n下一步：git commit -h' }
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
    ['git -C /tmp/repo commit -n -m x', true],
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
    if (got !== want) { console.error('FAIL:', cmd, 'want=', want, 'got=', got); bad++ }
  }
  console.log(bad === 0 ? `ALL ${cases.length} PASSED` : `${bad} FAILED`)
  process.exit(bad === 0 ? 0 : 1)
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('block-no-verify-scoped.mjs')) {
  const raw = readFileSync(0, 'utf8')
  const command = parseInput(raw)
  const res = decide(command)
  if (res.blocked) {
    process.stderr.write(res.reason + '\n')
    process.exit(2)
  }
}
