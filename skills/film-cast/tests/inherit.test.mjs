import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recordIntent } from '../../video-studio/scripts/lib/intent.mjs'

const cli = fileURLToPath(new URL('../scripts/cast.mjs', import.meta.url))
const kit = { id: 'demo', model: 'midjourney', version: '9', channels: ['mivo-9'] }
const directions = ['纸', '布', '木'].map(name => ({ name, ref: name + '.png', item: 'music' }))

function fixture(t) {
  const tmp = fileURLToPath(new URL('../../../_tmp/', import.meta.url))
  mkdirSync(tmp, { recursive: true })
  const film = mkdtempSync(join(tmp, 'inherit-'))
  t.after(() => rmSync(film, { recursive: true, force: true }))
  const dir = join(film, 'group')
  function act(action, input = {}, error) {
    const r = spawnSync(process.execPath, [cli, dir, action], { input: JSON.stringify(input), encoding: 'utf8' })
    assert.equal(r.status, error ? 1 : 0, r.stderr || r.stdout)
    if (error) return assert.match(r.stderr, error)
    return JSON.parse(r.stdout)
  }
  const path = join(film, 'front.png')
  writeFileSync(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', 'base64'))
  const answer = (id, status, fields) => recordIntent(film, 'answer', { id, status, ...fields })
  for (const [id, quote] of Object.entries({ look: '圆帽', style: '水彩', fps: '十二帧', music: '配乐待选' }))
    recordIntent(film, 'add', { id, quote, message: 'm-' + id })
  for (const id of ['look', 'style']) answer(id, '已做', { evidence: 'front.png' })
  answer('fps', '用户改了', { quote: '二十帧', message: 'm20' })
  answer('fps', '用户改了', { quote: '二十四帧', message: 'm24' })
  const start = { film, inherit: ['look', 'style', 'fps'], kit, kind: '道具', details: [] }
  const card = { index: 0, path, prompt: '圆帽', model: kit.model, version: kit.version,
    channel: 'mivo-9', checks: { 形状: true, 结构: true, 左右方向: true, 比例: true, 画风: true } }
  return { act, answer, start, card, dir }
}

test('SC1 只沿用指定决定，保留原始来源与最后改口', t => {
  const { act, start, dir } = fixture(t)
  act('start', { ...start, film: dir }, /look.*清单缺失/)
  act('start', { ...start, inherit: ['music', 'unknown'] }, /music 未答复.*unknown 未登记/)
  assert.equal(existsSync(dir), false)
  act('start', start)
  const state = act('status')
  assert.deepEqual(state.pending, ['music'])
  assert.deepEqual(state.settled.map(x => x.id), start.inherit)
  const [look, , fps] = state.settled
  assert.equal(look.answer.evidence, 'front.png')
  assert.deepEqual([fps.quote, fps.message, fps.answer.quote, fps.answer.message],
    ['十二帧', 'm-fps', '二十四帧', 'm24'])
  assert.equal(state.phase, '出正面')
})

test('SC1 后来取消、证据变化都不能沿用', t => {
  const { act, start, answer, card } = fixture(t)
  answer('fps', '用户不要了', { quote: '撤销帧率要求', message: 'm25' })
  act('start', start, /fps 用户不要了/)
  writeFileSync(card.path, '变更')
  act('start', start, /look 证据不符/)
})

test('SC2 方向和确认卡只能问待定事项，拒收不落图', t => {
  const { act, start, card } = fixture(t)
  act('start', { ...start, directions: directions.map(d => ({ ...d, item: 'style' })) }, /style.*m-style/)
  act('start', { ...start, directions })
  act('choose', { picks: ['A'], reply: '选第一种' })
  act('add', card, /questions/)
  act('add', { ...card, questions: ['music', 'style'] }, /ledger.jsonl.*style.*m-style.*水彩/)
  act('add', { ...card, questions: ['fps'] }, /fps.*m24.*二十四帧/)
  assert.deepEqual(act('status').images, [])
  act('add', { ...card, questions: ['music'] })
  assert.deepEqual(act('status').images[0].questions, ['music'])
})

test('SC3 原签字和历次改口均不能锁新图，保存新回复、消息与图哈希', t => {
  const { act, start, card } = fixture(t)
  act('start', { ...start, inherit: ['look', ' style ', 'fps'] })
  const sha = act('add', { ...card, questions: [] }).images[0].sha
  const lock = { approved: true, sha, reply: '确认这张新稿', message: 'new' }
  for (const message of [' m-style ', 'm20', 'm24']) act('lock', { ...lock, message }, /旧签字/)
  act('lock', { ...lock, message: '' }, /消息号/)
  act('lock', { ...lock, reply: ' ' }, /用户回复/)
  act('lock', { ...lock, sha: 'old' }, /当前版本/)
  assert.equal(act('status').phase, '锁定')
  act('lock', lock)
  assert.deepEqual(act('status').confirmation, { sha, reply: lock.reply, message: 'new' })
})

test('SC4 空列表无需清单，沿用旧卡和确认格式', t => {
  const { act, start, card } = fixture(t)
  act('start', { ...start, film: undefined, inherit: [], directions })
  act('choose', { picks: ['A'], reply: '第一种' })
  const sha = act('add', card).images[0].sha
  act('lock', { approved: true, sha, reply: '确认' })
  const state = act('status')
  assert.equal(state.phase, '补图')
  assert.equal('settled' in state, false)
  assert.deepEqual(state.confirmation, { sha, reply: '确认' })
})
