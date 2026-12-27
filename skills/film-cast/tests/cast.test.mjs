import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { run } from '../scripts/lib/flow.mjs'

const kit = { id: 'sample', channels: ['mivo-9', 'mj-web-9'], model: 'midjourney', version: '9' }
const config = {
  kit,
  directions: ['纸', '布', '木'].map(name => ({ name, ref: name + '.png' })),
  kind: '角色', outfits: ['甲', '乙'], details: ['左扣', '右袖'],
}
const choice = { picks: ['A', 'C'], reply: '混合' }
const yes = sha => ({ approved: true, reply: '通过', sha })
const checks = { 脸: true, 发型: true, 服装: true, 配饰: true, 左右方向: true, 体型: true, 画风: true }
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')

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

function setup(t) {
  const tmp = fileURLToPath(new URL('../../../_tmp/', import.meta.url))
  mkdirSync(tmp, { recursive: true })
  const base = mkdtempSync(join(tmp, 'cast-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, 'work')
  const act = (action, input) => run(dir, action, input)
  let n = 0
  const add = (index, extra) => {
    const path = join(base, 'input.png')
    writeFileSync(path, pixel(++n))
    return act('add', { index, path, prompt: '图' + n, model: 'midjourney', version: '9', channel: 'mivo-9', checks,
      anchor: act('status').lock, ...extra })
  }
  function lock() {
    act('start', config)
    act('choose', choice)
    return act('lock', yes(add(0).images[0].sha))
  }
  function full() {
    const { labels } = lock()
    for (let i = 1; i < labels.length; i++) add(i)
    return act('sheet')
  }
  return { dir, act, add, lock, full }
}

test('SC2 三个带参考的方向，混选，锁定当前版本，只有三处等用户', t => {
  const { act, add } = setup(t)
  for (const directions of [config.directions.slice(1), [...config.directions.slice(1), { name: '金' }]])
    assert.throws(() => act('start', { ...config, directions }), /方向|参考/)
  const first = act('start', config)
  assert.equal(first.wait, true)
  assert.throws(() => add(0), /不能/)
  assert.throws(() => act('choose', { ...choice, picks: ['D'] }), /选择/)
  const picked = act('choose', choice)
  assert.deepEqual(picked.choice, choice)
  assert.equal(picked.wait, false)
  const old = add(0)
  const front = add(0)
  assert.equal(front.wait, true)
  assert.throws(() => act('lock', yes(old.images[0].sha)), /确认/)
  assert.throws(() => add(1), /不能/)
  const locked = act('lock', yes(front.images[0].sha))
  assert.equal(locked.wait, false)
  assert.throws(() => add(0), /不能/)
  for (let i = 1; i < locked.labels.length; i++) assert.equal(add(i).wait, false)
  const preview = act('sheet')
  assert.equal(preview.wait, true)
  assert.equal(act('approve', yes(preview.preview.sha)).wait, false)
})

test('SC3 按两套服装、两处单侧细节和角度报缺，乱序补齐', t => {
  const { act, add, lock } = setup(t)
  assert.deepEqual(lock().missing, ['侧面', '背面', '表情·正面', '表情·斜侧',
    '服装·甲', '服装·乙', '特写·左扣', '特写·右袖'])
  assert.equal(add(8).modelChecks[1], '缺图')
  for (const i of [3, 1, 2, 5]) add(i)
  assert.throws(() => act('sheet'), /表情·斜侧、服装·乙、特写·左扣/)
  for (const i of [4, 6, 7]) add(i)
  assert.deepEqual(act('sheet').missing, [])
})

test('SC4 来路、原图与当前用户确认缺一不可', t => {
  const { dir, add, act, lock } = setup(t)
  const state = lock()
  for (const extra of [{ model: ' ' }, { prompt: null }, { anchor: '其他图' }])
    assert.throws(() => add(1, extra), /模型|提示词|锁定图/)
  for (let i = 1; i < state.labels.length; i++) add(i)
  const { preview, images } = act('sheet')
  assert.throws(() => act('approve', { sha: preview.sha }), /确认/)
  writeFileSync(join(dir, images[3].file), pixel(200))
  assert.throws(() => act('approve', yes(preview.sha)), /校验/)
  assert.equal(readdirSync(dir).some(f => f.startsWith('final-')), false)
})

test('SC5 七项逐一漏填或失败都需重出该张', t => {
  const { add, act, lock } = setup(t)
  lock()
  for (const key of Object.keys(checks)) {
    for (const v of [undefined, false, 'true'])
      assert.throws(() => add(1, { checks: { ...checks, [key]: v } }), new RegExp(key))
  }
  assert.equal(act('status').wait, false)
  assert.equal(add(1).missing.includes('侧面'), false)
})

test('SC6 只重出指定编号，旧图保留，其余定稿文件逐一比对', t => {
  const { act, dir, add, full } = setup(t)
  const { preview, images } = full()
  const svg = readFileSync(join(dir, preview.file), 'utf8')
  assert.equal(svg.match(/data:image\/png;base64,/g).length, images.length)
  const old = act('approve', yes(preview.sha))
  act('redo', { index: 2 })
  assert.throws(() => add(1), /不能/)
  assert.throws(() => act('sheet'), /背面/)
  add(2)
  assert.throws(() => add(1), /不能/)
  const next = act('sheet')
  assert.throws(() => act('approve', yes(preview.sha)), /确认/)
  const final = act('approve', yes(next.preview.sha))
  const manifest = JSON.parse(readFileSync(join(dir, final.final, 'manifest.json')))
  for (const [i, img] of manifest.images.entries()) {
    assert.equal(img.anchor, images[0].sha)
    assert.ok(img.model && img.prompt)
    const before = digest(join(dir, old.final, images[i].file))
    assert.equal(before, images[i].sha)
    assert.equal(before === digest(join(dir, final.final, img.file)), i !== 2)
  }
})

test('命令行支持道具和场景，拒绝覆盖原目录', t => {
  for (const kind of ['道具', '场景']) {
    const { dir } = setup(t)
    const cli = () => spawnSync(process.execPath,
      [resolve(fileURLToPath(new URL('../scripts/cast.mjs', import.meta.url))), dir, 'start'],
      { input: JSON.stringify({ ...config, kind }), encoding: 'utf8' })
    const result = cli()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).labels[0], kind === '道具' ? '主视图' : '全景')
    assert.equal(cli().status, 1)
  }
})

import { png } from '../scripts/lib/trace.mjs'

test('截断的 PNG 头报告格式错误', t => {
  const { dir } = setup(t)
  const file = dir + '.png'
  for (let length = 8; length <= 28; length++) {
    writeFileSync(file, pixel(1).subarray(0, length))
    assert.throws(() => png(file), { ruleCode: 'INVALID_PNG', exitCode: 2 })
  }
})

test('SC1 缺套装不建目录，绑定后可恢复', t => {
  const { dir, act } = setup(t)
  const result = spawnSync(process.execPath,
    [fileURLToPath(new URL('../scripts/cast.mjs', import.meta.url)), dir, 'start'],
    { input: JSON.stringify({ ...config, kit: undefined }), encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /先建或绑定画风套装/)
  for (const bad of [{ id: ' ' }, { channels: [] }, { channels: ['mivo-8.2'] }, { model: 'GPT' }])
    assert.throws(() => act('start', { ...config, kit: { ...kit, ...bad } }), /套装/)
  act('start', config)
  assert.deepEqual(act('status').kit, kit)
  assert.throws(() => act('bind', { kit }), /已绑定/)
})

test('SC2 核对实际模型、版本、通道，改口只对这一张有效', t => {
  const { act, add } = setup(t)
  act('start', config)
  act('choose', choice)
  const override = { quote: '这张用另一模型', message: 'm1' }
  for (const bad of [{ model: 'GPT' }, { version: '8.2' }, { channel: 'other' },
    { model: 'GPT', override: { ...override, quote: ' ' } },
    { model: 'GPT', override: { quote: override.quote } }])
    assert.throws(() => add(0, bad), /模型不符/)
  for (const field of ['model', 'version', 'channel'])
    assert.throws(() => add(0, { [field]: ' ', override }), /缺少/)
  assert.deepEqual(act('status').images, [])
  const front = add(0, { model: 'GPT', version: '1', channel: 'edit', override })
  assert.deepEqual(act('status').images[0].override, override)
  assert.equal(front.modelChecks[0], '用户改口')
  act('lock', yes(front.images[0].sha))
  assert.throws(() => add(1, { model: 'GPT' }), /模型不符/)
  assert.equal(add(1, { channel: 'mj-web-9' }).modelChecks[1], '符合')
})

test('SC3 旧生成组补绑后报告存量不符，换图后可锁定', t => {
  const { act, dir, add } = setup(t)
  act('start', config)
  act('choose', choice)
  const front = add(0)
  const head = join(dir, 'current')
  const snapshot = JSON.parse(readFileSync(join(dir, readFileSync(head, 'utf8') + '.json')))
  delete snapshot.kit
  snapshot.images[0].model = 'GPT'
  delete snapshot.images[0].channel
  delete snapshot.images[0].version
  const bytes = JSON.stringify(snapshot)
  const id = createHash('sha256').update(bytes).digest('hex')
  writeFileSync(join(dir, id + '.json'), bytes)
  writeFileSync(head, id)
  assert.throws(() => add(0), /套装/)
  const approval = yes(front.images[0].sha)
  assert.throws(() => act('lock', approval), /套装/)
  act('bind', { kit })
  assert.deepEqual(act('status').modelChecks, ['模型不符'])
  assert.throws(() => act('lock', approval), /模型不符/)
  const record = { sha: approval.sha, model: 'GPT', version: '1', channel: 'edit' }
  assert.throws(() => act('supplement', { ...record, model: 'midjourney' }), /原模型/)
  assert.throws(() => act('supplement', record), /模型不符/)
  const fixed = act('supplement', { ...record, override: { quote: '保留旧图', message: 'm2' } })
  assert.deepEqual(fixed.modelChecks, ['用户改口'])
  assert.throws(() => act('supplement', record), /只能补录/)
  assert.equal(act('lock', yes(add(0).images[0].sha)).phase, '补图')
})

test('仅显式允许 Mivo 改图的套装可在锁定后接收对应补图', t => {
  const edit = { channel: 'mivo-edit', model: 'seedream', version: '5.5' }
  const strict = setup(t)
  strict.lock()
  assert.throws(() => strict.add(1, edit), /模型不符/)
  const { act, add } = setup(t)
  act('start', { ...config, kit: { ...kit, channels: [...kit.channels, 'mivo-edit'] } })
  act('choose', choice)
  assert.throws(() => add(0, edit), /模型不符/)
  act('lock', yes(add(0).images[0].sha))
  assert.throws(() => add(2, { ...edit, model: 'GPT' }), /模型不符/)
  assert.throws(() => add(2, { ...edit, version: '5' }), /模型不符/)
  assert.deepEqual(add(2, edit).modelChecks, ['符合', '缺图', '符合'])
  assert.deepEqual(act('status').modelChecks, ['符合', '缺图', '符合'])
  for (const i of [1, 3, 4, 5, 6, 7, 8]) add(i, edit)
  assert.deepEqual(act('sheet').missing, [])
})

function oldWeb(t, edit = true) {
  const { dir, act, add } = setup(t)
  act('start', config)
  act('choose', choice)
  const { images: [front] } = add(0)
  const model = '网页 V9 入口，实测说明保留原文'
  const prompt = '纸鸟 --v 9'
  const head = join(dir, 'current')
  const old = JSON.parse(readFileSync(join(dir, readFileSync(head, 'utf8') + '.json')))
  delete old.kit
  Object.assign(old.images[0], { model, prompt, channel: undefined, version: undefined })
  const data = JSON.stringify(old)
  const id = createHash('sha256').update(data).digest('hex')
  const snapshot = join(dir, id + '.json')
  writeFileSync(snapshot, data)
  writeFileSync(head, id)
  const recipe = join(dir, 'recipe.json')
  const receipt = join(dir, 'accepted.json')
  const roles = edit ? ['style', 'edit'] : ['style']
  const paths = roles.map((role, i) => {
    const file = join(dir, role + '.png')
    writeFileSync(file, pixel(11 + i))
    return file
  })
  const web = { schema_version: 1, channel: 'mj-web', target: 'mj-web-9', version: '9',
    ok: true, prompt, preflight: { ok: true, version: 'V9', mode: 'image', submit: true, errors: [] },
    references: roles.map((role, i) => ({ role, items: [{ image: i + 1 }] })),
    settings: { edit_model: edit ? '8.2' : null } }
  const record = { sha: front.sha, channel: web.target, model: 'midjourney', version: edit ? '8.2' : '9' }
  function prepare(change = {}, patch = {}) {
    writeFileSync(recipe, JSON.stringify({ ...web, ...patch }))
    writeFileSync(receipt, JSON.stringify({ ...record, accepted: true, job: 'example',
      recipeSha: digest(recipe), references: paths.map((file, i) =>
        ({ image: i + 1, role: roles[i], sha: digest(file) })), ...change }))
    return { web: { recipe, receipt, paths } }
  }
  return { dir, act, add, prepare, record, snapshot, id, model, paths, front, receipt }
}

test('797 SC1 只读旧快照，网页入口与实际引擎分别核验', t => {
  for (const edit of [true, false]) {
    const { act, prepare, record, snapshot, id, model, add } = oldWeb(t, edit)
    assert.throws(() => act('lock', yes(record.sha)), /绑定/)
    act('bind', prepare())
    assert.throws(() => act('lock', yes(record.sha)), /模型/)
    assert.throws(() => add(0))
    const state = act('supplement', record)
    assert.equal(state.images[0].model, model)
    assert.equal(state.images[0].version, record.version)
    assert.deepEqual(state.modelChecks, ['符合'])
    assert.throws(() => act('lock', { sha: record.sha }), /确认/)
    assert.throws(() => act('lock', yes('另一版')), /确认/)
    assert.equal(act('lock', yes(record.sha)).lock, record.sha)
    assert.equal(digest(snapshot), id)
  }
})

test('797 SC2 拒绝缺证、混码、错图、错通道和推测版本，失败可重试', t => {
  const { act, prepare, record, paths, receipt } = oldWeb(t)
  for (const change of [{ accepted: false }, { job: '' }, { sha: '错图' }, { recipeSha: '错配方' },
    { references: [] }, { channel: 'mivo-9' }, { model: 'other' }, { version: '9' }, { version: null }])
    assert.throws(() => act('bind', prepare(change)))
  for (const change of [{ prompt: '其他' }, { preflight: { ok: false } }, { settings: { edit_model: null } },
    { references: [{ role: 'style', items: [{ code: '123' }] }] }])
    assert.throws(() => act('bind', prepare({}, change)))
  const input = prepare()
  assert.throws(() => act('bind', { web: { ...input.web, receipt: '' } }))
  act('bind', input)
  for (const change of [{ version: '9' }, { channel: 'mivo-9' }, { model: 'other' },
    { override: { quote: '改口', message: 'm' } }])
    assert.throws(() => act('supplement', { ...record, ...change }))
  act('supplement', record)
  for (const file of [...paths, receipt]) {
    const original = readFileSync(file)
    writeFileSync(file, pixel(33))
    assert.throws(() => act('lock', yes(record.sha)))
    writeFileSync(file, original)
  }
})

test('797 SC3 命令行复验与分镜遵守同一图片配方边界', t => {
  const { dir, prepare, record, add, front } = oldWeb(t)
  const cli = fileURLToPath(new URL('../scripts/cast.mjs', import.meta.url))
  function command(action, input) {
    const result = spawnSync(process.execPath, [cli, dir, action], { input: JSON.stringify(input), encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const input = prepare()
  input.web.allowEdit = true
  command('bind', input)
  command('supplement', record)
  command('lock', yes(record.sha))
  assert.equal(command('status').kit.web.version, '8.2')
  assert.equal(add(1, { model: 'seedream', version: '5.5', channel: 'mivo-edit' }).modelChecks[1], '符合')
  writeFileSync(join(dir, front.file), pixel(55))
  assert.throws(() => command('status'), /原图/)
  for (const file of ['../SKILL.md', '../../film-board/SKILL.md', '../README.md']) {
    const doc = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const term of ['bind', 'supplement', 'lock', 'status', 'edit_model', '未登记不得生成', '不能代填用户改口'])
      assert.ok(doc.includes(term), term)
  }
})
