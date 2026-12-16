// PraiseZhu/ai-workspace#260 SC4：源码搬进 ai-workspace 的 tools/praise-merge/ 后，deploy.sh 在仓库子目录里照常工作，
// 并能一次性接管原来从旧仓 PraiseZhu/praise-merge 部署的运行目录（VERSION 是旧仓提交）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync, readFileSync, mkdirSync, copyFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTempDir } from './helpers/fake-github.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SUB = join('tools', 'praise-merge')
const REAL_CONFIG = { 'config/app.json': '{"app_id":1,"real":true}', 'config/policy.json': '{"repos":{},"real":true}' }

function git(dir, ...args) {
  const res = spawnSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout.trim()
}

function writeTree(dir, tree) {
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
}

// 把目录树拍成 { 相对路径: sha256 }，不含 VERSION
function fingerprint(dir) {
  const out = {}
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (relative(dir, p) !== 'VERSION') out[relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex')
    }
  }
  walk(dir)
  return out
}

const changedFiles = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]).sort()

// 内容改动都让长度不同：deploy.sh 用 rsync -a，同一秒写出、长度相同的文件按大小和修改时间会判成没变
// 旧仓（源码在仓库最外层）的两版：A 是运行目录可能停在的旧版本，B 是搬仓用的快照
const TREE_A = {
  'bin/praise-merge': 'bin v1',
  'src/tick.mjs': 'tick v1',
  'src/lanes/old-lane.mjs': 'old lane, B 里删掉了',
  'docs/operations.md': 'ops v1',
  'config/app.example.json': '{"example":true}',
  '.github/workflows/ci.yml': 'old ci',
}
const TREE_B = {
  'bin/praise-merge': 'bin v1',
  'src/tick.mjs': 'tick v2，长度和 v1 不同',
  'src/lanes/new-lane.mjs': 'new lane, B 里新加',
  'docs/operations.md': 'ops v1',
  'config/app.example.json': '{"example":true}',
  '.github/workflows/ci.yml': 'old ci',
}

function setup() {
  const sandbox = makeTempDir()
  const old = join(sandbox, 'old')
  const repo = join(sandbox, 'ai-workspace')
  const target = join(sandbox, 'runtime')
  const deployOld = (...args) => spawnSync('bash', [join(old, 'scripts', 'deploy.sh'), '--target', target, ...args], { encoding: 'utf8', env: { ...process.env, HOME: sandbox } })
  const deployNew = (...args) => spawnSync('bash', [join(repo, SUB, 'scripts', 'deploy.sh'), '--target', target, ...args], { encoding: 'utf8', env: { ...process.env, HOME: sandbox } })

  mkdirSync(join(old, 'scripts'), { recursive: true })
  copyFileSync(join(root, 'scripts', 'deploy.sh'), join(old, 'scripts', 'deploy.sh'))
  git(old, 'init', '--quiet')
  writeTree(old, TREE_A)
  git(old, 'add', '.')
  git(old, 'commit', '-qm', 'A')
  const shaA = git(old, 'rev-parse', 'HEAD')
  git(old, 'rm', '-q', '--', 'src/lanes/old-lane.mjs')
  writeTree(old, TREE_B)
  git(old, 'add', '.')
  git(old, 'commit', '-qm', 'B')
  const shaB = git(old, 'rev-parse', 'HEAD')

  // 本仓：快照 B 原样放进 tools/praise-merge/，加接管记录；仓库最外层还有别的文件
  mkdirSync(join(repo, SUB, 'scripts'), { recursive: true })
  copyFileSync(join(root, 'scripts', 'deploy.sh'), join(repo, SUB, 'scripts', 'deploy.sh'))
  writeTree(join(repo, SUB), TREE_B)
  const snapshotManaged = [...Object.keys(TREE_B), 'scripts/deploy.sh'].filter((p) => !p.startsWith('config/')).sort()
  writeFileSync(join(repo, SUB, 'scripts', 'deploy-takeover.txt'), ['# fixture', `commit ${shaB}`, ...snapshotManaged, ''].join('\n'))
  writeTree(repo, { 'README.md': 'workspace readme', 'config/app.json': 'workspace 自己的 config，不是合并伙伴的', 'skills/x/SKILL.md': 'skill' })
  git(repo, 'init', '--quiet')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'import snapshot')
  const head = git(repo, 'rev-parse', 'HEAD')
  return { sandbox, old, repo, target, shaA, shaB, head, deployOld, deployNew }
}

// 运行目录先按旧仓某一版部署，再放进真配置
function deployOldAt(f, sha) {
  git(f.old, 'checkout', '-q', sha)
  const res = f.deployOld('--apply')
  assert.equal(res.status, 0, res.stderr)
  writeTree(f.target, REAL_CONFIG)
  assert.equal(readFileSync(join(f.target, 'VERSION'), 'utf8').trim(), sha)
}

const configHashes = (target) => Object.fromEntries(Object.entries(fingerprint(target)).filter(([k]) => k.startsWith('config/')))

test('#260 SC4 接管：VERSION 等于快照时，从本仓第一次 --apply 成功，除 VERSION 外 0 个文件变化，真配置哈希不变', () => {
  const f = setup()
  deployOldAt(f, f.shaB)
  const before = fingerprint(f.target)

  const dry = f.deployNew()
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stderr, /接管：运行目录 VERSION [0-9a-f]{40} 是旧仓提交/)
  assert.deepEqual(fingerprint(f.target), before, '演练不改运行目录')

  const res = f.deployNew('--apply')
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(changedFiles(before, fingerprint(f.target)), [])
  assert.deepEqual(configHashes(f.target), Object.fromEntries(Object.entries(before).filter(([k]) => k.startsWith('config/'))))
  assert.equal(readFileSync(join(f.target, 'VERSION'), 'utf8').trim(), f.head, 'VERSION 改记本仓提交')
  assert.equal(existsSync(join(f.target, 'scripts', 'deploy-takeover.txt')), false, '接管记录不部署')
  assert.equal(existsSync(join(f.target, 'skills')), false, '仓库最外层别的文件不部署')
})

test('#260 SC4 接管：VERSION 是更早的旧仓提交时，要 --old-repo；变化的文件正好是旧版本到快照之间改过的文件', () => {
  const f = setup()
  deployOldAt(f, f.shaA)
  const before = fingerprint(f.target)

  for (const args of [[], ['--apply']]) {
    const refused = f.deployNew(...args)
    assert.equal(refused.status, 2, refused.stderr)
    assert.match(refused.stderr, /无法从 VERSION 找到上一版部署提交；VERSION 不等于接管快照 [0-9a-f]{40}，如果它是旧仓提交，加 --old-repo/)
    assert.deepEqual(fingerprint(f.target), before)
    assert.equal(readFileSync(join(f.target, 'VERSION'), 'utf8').trim(), f.shaA)
  }

  const dry = f.deployNew('--old-repo', f.old)
  assert.equal(dry.status, 0, dry.stderr)
  assert.deepEqual(dry.stdout.split('\n').filter((l) => l.startsWith('deleting ')), ['deleting src/lanes/old-lane.mjs'])

  const res = f.deployNew('--old-repo', f.old, '--apply')
  assert.equal(res.status, 0, res.stderr)
  const oldDiff = git(f.old, 'diff', '--name-only', f.shaA, f.shaB).split('\n').sort()
  assert.deepEqual(changedFiles(before, fingerprint(f.target)), oldDiff)
  assert.deepEqual(oldDiff, ['src/lanes/new-lane.mjs', 'src/lanes/old-lane.mjs', 'src/tick.mjs'])
  assert.equal(readFileSync(join(f.target, 'src', 'tick.mjs'), 'utf8'), 'tick v2，长度和 v1 不同')
  assert.equal(existsSync(join(f.target, 'src', 'lanes', 'old-lane.mjs')), false)
  for (const [path, text] of Object.entries(REAL_CONFIG)) assert.equal(readFileSync(join(f.target, path), 'utf8'), text)
  assert.equal(readFileSync(join(f.target, 'VERSION'), 'utf8').trim(), f.head)
})

test('#260 SC4 撤掉接管记录后，VERSION 是旧仓提交的运行目录部署失败，不改运行目录', () => {
  const f = setup()
  deployOldAt(f, f.shaB)
  git(f.repo, 'rm', '-q', '--', join(SUB, 'scripts', 'deploy-takeover.txt'))
  git(f.repo, 'commit', '-qm', 'drop takeover')
  const before = fingerprint(f.target)
  for (const args of [[], ['--apply']]) {
    const res = f.deployNew(...args)
    assert.equal(res.status, 2, res.stderr)
    assert.match(res.stderr, /无法从 VERSION 找到上一版部署提交；请取回确切的源提交后重试/)
    assert.deepEqual(fingerprint(f.target), before)
  }
})

test('#260 接管后从子目录照常部署：删掉的受管文件会清理，tools/praise-merge/config 的示例不拷进运行目录', () => {
  const f = setup()
  deployOldAt(f, f.shaB)
  assert.equal(f.deployNew('--apply').status, 0)
  git(f.repo, 'rm', '-q', '--', join(SUB, 'src', 'lanes', 'new-lane.mjs'))
  writeTree(join(f.repo, SUB), { 'src/tick.mjs': 'tick v3，长度又不同了' })
  git(f.repo, 'commit', '-qam', 'next release')
  const preview = f.deployNew()
  assert.equal(preview.status, 0, preview.stderr)
  assert.doesNotMatch(preview.stderr, /接管/)
  assert.deepEqual(preview.stdout.split('\n').filter((l) => l.startsWith('deleting ')), ['deleting src/lanes/new-lane.mjs'])
  assert.equal(f.deployNew('--apply').status, 0)
  assert.equal(existsSync(join(f.target, 'src', 'lanes', 'new-lane.mjs')), false)
  assert.equal(readFileSync(join(f.target, 'src', 'tick.mjs'), 'utf8'), 'tick v3，长度又不同了')
  assert.deepEqual(readdirSync(join(f.target, 'config')).sort(), ['app.json', 'policy.json'])
  for (const [path, text] of Object.entries(REAL_CONFIG)) assert.equal(readFileSync(join(f.target, path), 'utf8'), text)
  assert.equal(readFileSync(join(f.target, 'VERSION'), 'utf8').trim(), git(f.repo, 'rev-parse', 'HEAD'))
})
