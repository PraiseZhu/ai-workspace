import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { run } from '../scripts/lib/flow.mjs'
function pixel(n) {
  function chunk(name, bytes) {
    const b = Buffer.concat([Buffer.from(name), bytes])
    const len = Buffer.alloc(4)
    len.writeUInt32BE(bytes.length)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(b))
    return Buffer.concat([len, b, crc])
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.from([0, n, 0, 0]))), chunk('IEND', Buffer.alloc(0))])
}
import { check } from '../../film-roll/scripts/roll.mjs'
import { hash } from '../scripts/lib/trace.mjs'

function setup(t) {
  const tmp = fileURLToPath(new URL('../../../_tmp/', import.meta.url))
  mkdirSync(tmp, { recursive: true })
  const root = mkdtempSync(join(tmp, 'old-cast-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const candidates = ['侧面', '局部', '背面'].map((label, i) => {
    const path = join(root, i + '.png')
    writeFileSync(path, pixel(i))
    return { path, label, prompt: i ? '示例' : '', model: i === 1 ? null : '测试',
      derivedFrom: i === 2 ? '原稿' : '旧稿' }
  })
  return { root, dir: join(root, '角色'), input: { kind: '角色', candidates } }
}

const yes = sha => ({ sha, approved: true, reply: '模拟同意' })
function cli(dir, action, data, code = 0) {
  const entry = fileURLToPath(new URL('../scripts/cast.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [entry, dir, ...action.split(' ')],
    { input: JSON.stringify(data), encoding: 'utf8' })
  assert.equal(result.status, code, result.stderr)
  if (!code) return JSON.parse(result.stdout)
  assert.match(result.stderr, /当前步骤|用户确认|用户回复|候选|校验|仅 import/)
  assert(!readdirSync(dir).some(name => name.startsWith('final-')))
}

test('只读检查列出候选与缺口，正式登记逐字节保留旧图及已知来源', t => {
  const { root, dir, input } = setup(t)
  const before = readdirSync(root)
  const preview = cli(dir, 'import --check', input)
  assert.deepEqual(readdirSync(root), before)
  assert.equal(preview.count, 3)
  assert.deepEqual(preview.missing, ['正面全身', '表情·正面', '表情·斜侧'])
  const state = cli(dir, 'import', input)
  assert.deepEqual(state.images, [])
  assert.deepEqual(state.candidates.map(c => c.sourceComplete), [false, false, true])
  assert.equal(state.candidates[0].model, '测试')
  assert.equal(state.candidates[1].derivedFrom, '旧稿')
  state.candidates.forEach((c, i) => {
    assert.equal(c.sha, hash(pixel(i)))
    assert.equal(c.sha, hash(readFileSync(input.candidates[i].path)))
    assert.equal(c.sha, hash(readFileSync(join(dir, c.file))))
  })
})

test('跳步、空回复、错版和篡改图片均不能定稿', t => {
  const { dir, input } = setup(t)
  const [a,b] = run(dir, 'import', input).candidates
  cli(dir, 'lock', yes(a.sha), 1)
  cli(dir, 'choose', { picks: [a.sha], reply: ' ' }, 1)
  cli(dir, 'choose', { picks: [a.sha, '其他组'], reply: '模拟' }, 1)
  const picked = cli(dir, 'choose', { picks: [b.sha], reply: '模拟选第二张' })
  assert(picked.missing.includes('侧面') && picked.missing.includes('背面'))
  cli(dir, 'sheet', {}, 1)
  cli(dir, 'lock', yes(a.sha), 1)
  cli(dir, 'lock', yes(b.sha))
  const { preview } = cli(dir, 'sheet', {})
  cli(dir, 'approve', yes(b.sha), 1)
  cli(dir, 'approve', { ...yes(preview.sha), reply: '' }, 1)
  writeFileSync(join(dir, b.file), pixel(42))
  cli(dir, 'approve', yes(preview.sha), 1)
  assert.equal(run(dir, 'status').phase, '看总图')
})

test('三组独立挑选、锁图、认可，实际开拍检查只剩非设定项', t => {
  const { root, input } = setup(t)
  const roll = { text: '开拍' }
  for (const [key, kind] of Object.entries({character:'角色', props:'道具', scene:'场景'})) {
    const dir = join(root, kind)
    const [a,b] = run(dir, 'import', { ...input, kind }).candidates
    run(dir, 'choose', { picks: [b.sha, a.sha], reply: '模拟挑选' })
    run(dir, 'lock', yes(b.sha))
    const { preview } = run(dir, 'sheet')
    assert(!readdirSync(dir).some(name => name.startsWith('final-')))
    const { final } = run(dir, 'approve', yes(preview.sha))
    roll[key] = join(dir, final)
    const manifest = JSON.parse(readFileSync(join(roll[key], 'manifest.json')))
    assert.deepEqual(manifest.images.map(i => i.sha), [b.sha, a.sha])
    assert.equal(manifest.confirmation.sha, b.sha)
    assert.equal(manifest.acceptance.sha, preview.sha)
  }
  assert.throws(() => check(roll), error => /故事脚本/.test(error.message) && !/角色图|道具和场景图/.test(error.message))
  assert.throws(() => check({ ...roll, character: roll.props }), /角色图/)
})
