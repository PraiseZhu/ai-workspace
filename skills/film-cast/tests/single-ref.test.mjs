import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { plan } from '../scripts/lib/checklist.mjs'
import { hash } from '../scripts/lib/trace.mjs'

const cliEntry = fileURLToPath(new URL('../scripts/cast.mjs', import.meta.url))
const kit = { id: 'iris-kit-v9', channels: ['mivo-9', 'mj-web-9'], model: 'midjourney', version: '9' }
const digest = data => createHash('sha256').update(data).digest('hex')
const recipeSha = n => digest('recipe-' + n)

function pixel(n) {
  function chunk(name, bytes) {
    const b = Buffer.concat([Buffer.from(name), bytes])
    const len = Buffer.alloc(4)
    len.writeUInt32BE(bytes.length)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(b))
    return Buffer.concat([len, b, crc])
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.from([0, n & 255, (n >> 8) & 255, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function setup(t) {
  const tmp = fileURLToPath(new URL('../../../_tmp/', import.meta.url))
  mkdirSync(tmp, { recursive: true })
  const base = mkdtempSync(join(tmp, 'single-ref-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  let seq = 1
  const makePng = (name, seed = seq++) => {
    const file = join(base, name)
    mkdirSync(join(file, '..'), { recursive: true })
    const bytes = pixel(seed)
    writeFileSync(file, bytes)
    return { path: file, bytes, sha: hash(bytes) }
  }
  const runCli = (dir, action, input, expectCode = 0) => {
    const res = spawnSync(process.execPath, [cliEntry, dir, action], {
      input: input === undefined ? '' : JSON.stringify(input),
      encoding: 'utf8',
    })
    assert.equal(res.status, expectCode, `action=${action} stderr=${res.stderr} stdout=${res.stdout}`)
    return expectCode === 0 ? JSON.parse(res.stdout) : res.stderr
  }
  return { base, makePng, runCli }
}

function makeFilmFixture(base, makePng) {
  const filmDir = join(base, 'film')
  mkdirSync(join(filmDir, 'refs', 'approved'), { recursive: true })
  mkdirSync(join(filmDir, 'refs', 'photos'), { recursive: true })
  const regRef = makePng('film/refs/approved/victor-front.png', 101)
  const altRef = makePng('film/refs/approved/other-front.png', 102)
  const unregRef = makePng('film/refs/approved/unregistered.png', 103)
  const photoRef = makePng('film/refs/photos/real-photo.png', 104)
  const missingRefSha = digest('missing-file-content')
  const filmDoc = {
    schema: 1,
    codename: 'demo-film',
    characters: [
      {
        id: 'victor',
        name: 'Victor',
        refs: [
          { file: 'refs/approved/victor-front.png', sha256: regRef.sha, label: '正面定稿' },
          { file: 'refs/approved/missing-on-disk.png', sha256: missingRefSha, label: '缺失图' },
          { file: 'refs/approved/link.png', sha256: regRef.sha, label: '已登记软链' },
        ],
      },
      {
        id: 'ally',
        name: 'Ally',
        approved_refs: [
          { file: 'refs/approved/other-front.png', sha256: altRef.sha, label: '同伴正面' },
        ],
      },
    ],
  }
  writeFileSync(join(filmDir, 'film.json'), JSON.stringify(filmDoc, null, 2) + '\n')
  return { filmDir, regRef, altRef, unregRef, photoRef, missingRefSha }
}

test('SC1 单一用途夹具：3 张候选按套装登记，一次本人确认生成仅含选中图与 manifest 的 final', t => {
  const { base, makePng, runCli } = setup(t)
  const dir = join(base, 'group-sc1')
  const purpose = '验片对照·睁眼近景'

  const started = runCli(dir, 'start', { kit, kind: '角色', purpose })
  assert.equal(started.mode, 'single-ref')
  assert.equal(started.purpose, purpose)
  assert.deepEqual(started.labels, [purpose])
  assert.equal(started.phase, '收候选')
  assert.equal(started.wait, false)
  assert.deepEqual(started.missing, [purpose])

  const inputs = [1, 2, 3].map(i => {
    const img = makePng(`cand-${i}.png`, 10 + i)
    return {
      path: img.path,
      bytes: img.bytes,
      sha: img.sha,
      model: 'midjourney',
      version: '9',
      channel: i === 2 ? 'mivo-9' : 'mj-web-9',
      prompt: `Victor 睁眼近景候选 ${i}`,
      job: `web-job-00${i}`,
      recipeSha: recipeSha(i),
    }
  })

  for (const [idx, item] of inputs.entries()) {
    const st = runCli(dir, 'add', {
      path: item.path,
      model: item.model,
      version: item.version,
      channel: item.channel,
      prompt: item.prompt,
      job: item.job,
      recipeSha: item.recipeSha,
    })
    assert.equal(st.candidates.length, idx + 1)
    assert.equal(st.wait, true)
    assert.deepEqual(st.modelChecks, Array(idx + 1).fill('符合'))
    assert.equal(readdirSync(dir).some(f => f.startsWith('final-')), false)
  }

  const chosen = inputs[1]
  const reply = '就选第 2 张，睁眼眼神和原设定对得上'
  const message = 'msg-20261230-sc1'
  const done = runCli(dir, 'confirm', { approved: true, sha: chosen.sha, reply, message })
  assert.equal(done.phase, '已定稿')
  assert.equal(done.wait, false)
  assert.deepEqual(done.missing, [])
  assert.ok(done.final?.startsWith('final-'))

  const finalDir = join(dir, done.final)
  const files = readdirSync(finalDir).sort()
  assert.equal(files.length, 2)
  assert.ok(files.includes('manifest.json'))
  const imageFile = files.find(f => f !== 'manifest.json')
  assert.equal(hash(readFileSync(join(finalDir, imageFile))), chosen.sha)
  assert.deepEqual(readFileSync(join(finalDir, imageFile)), chosen.bytes)

  const manifest = JSON.parse(readFileSync(join(finalDir, 'manifest.json'), 'utf8'))
  assert.deepEqual(manifest.kit, kit)
  assert.equal(manifest.purpose, purpose)
  assert.deepEqual(manifest.labels, [purpose])
  assert.equal(manifest.candidates.length, 3)
  for (const [idx, item] of inputs.entries()) {
    const rec = manifest.candidates[idx]
    assert.equal(rec.sha, item.sha)
    assert.equal(rec.model, item.model)
    assert.equal(rec.version, item.version)
    assert.equal(rec.channel, item.channel)
    assert.equal(rec.prompt, item.prompt)
    assert.equal(rec.job, item.job)
    assert.equal(rec.recipeSha, item.recipeSha)
    assert.equal(rec.label, purpose)
  }
  assert.equal(manifest.images.length, 1)
  assert.equal(manifest.images[0].sha, chosen.sha)
  assert.equal(manifest.images[0].file, imageFile)
  assert.equal(manifest.lock, chosen.sha)
  assert.deepEqual(manifest.confirmation, { sha: chosen.sha, reply, message })
  assert.deepEqual(manifest.acceptance, { sha: chosen.sha, reply, message })
})

test('SC2 负例夹具：非法用途标签、套装外通道或版本、无效或多项确认全部非零退出且不写 final', t => {
  const { base, makePng, runCli } = setup(t)

  // 1. 空用途标签或与全套标签重名
  const badPurposes = [
    '', '   ', null,
    '正面全身', '侧面', '背面', '表情·正面', '表情·斜侧',
    '主视图', '结构', '全景', '反打', '侧视', '空间关系',
    '服装·常服', '特写·左肩扣',
  ]
  for (const [i, bad] of badPurposes.entries()) {
    const badDir = join(base, `bad-purpose-${i}`)
    const stderr = runCli(badDir, 'start', { kit, kind: '角色', purpose: bad }, 1)
    assert.match(stderr, /用途标签|缺少/)
    assert.equal(existsSync(badDir), false)
  }
  assert.throws(() => plan({ kind: '角色', purpose: '正面全身' }), /重名/)
  assert.throws(() => plan({ kind: '角色', purpose: ' ' }), /缺少用途标签/)

  // 2. 禁止在单一用途分组混传全套参数
  const mixDir = join(base, 'bad-mix')
  runCli(mixDir, 'start', { kit, kind: '角色', purpose: '验片对照·近景', outfits: ['常服'] }, 1)
  assert.equal(existsSync(mixDir), false)

  // 3. 建一个只允许 mj-web-9 的单一用途分组，测试通道/版本/字段与确认负例
  const strictKit = { id: 'web-only', channels: ['mj-web-9'], model: 'midjourney', version: '9' }
  const dir = join(base, 'group-sc2')
  runCli(dir, 'start', { kit: strictKit, kind: '角色', purpose: '验片对照·睁眼近景' })

  // 空候选时不能确认
  runCli(dir, 'confirm', { approved: true, sha: digest('x'), reply: '选', message: 'm0' }, 1)

  const c1 = makePng('sc2-1.png', 21)
  const c2 = makePng('sc2-2.png', 22)
  const baseCand = {
    path: c1.path,
    model: 'midjourney',
    version: '9',
    channel: 'mj-web-9',
    prompt: '睁眼近景',
    job: 'job-1',
    recipeSha: recipeSha(21),
  }

  // 通道或版本不在套装内（含试图用 override 绕过）以及缺受理号/配方指纹
  const badAdds = [
    { ...baseCand, channel: 'mivo-9' },
    { ...baseCand, channel: 'mivo-edit', model: 'seedream', version: '5.5' },
    { ...baseCand, channel: 'unknown-ch' },
    { ...baseCand, version: '8.2' },
    { ...baseCand, version: '7' },
    { ...baseCand, model: 'seedream' },
    { ...baseCand, version: '8.2', override: { quote: '改口', message: 'm-ov' } },
    { ...baseCand, job: ' ' },
    { ...baseCand, recipeSha: 'not-a-sha' },
    { ...baseCand, prompt: '' },
  ]
  for (const bad of badAdds) {
    runCli(dir, 'add', bad, 1)
    assert.equal(runCli(dir, 'status').candidates.length, 0)
    assert.equal(readdirSync(dir).filter(f => f.endsWith('.png')).length, 0)
  }

  // 正常登记两张候选
  runCli(dir, 'add', baseCand)
  runCli(dir, 'add', { ...baseCand, path: c2.path, job: 'job-2', recipeSha: recipeSha(22) })
  // 重复图拒绝
  runCli(dir, 'add', { ...baseCand, job: 'job-dup', recipeSha: recipeSha(23) }, 1)

  // 禁止跳步调用全套动作或未知动作
  for (const wrongAction of ['lock', 'sheet', 'approve', 'choose', 'redo']) {
    runCli(dir, wrongAction, { approved: true, sha: c1.sha, reply: '跳步', message: 'm' }, 1)
  }
  runCli(dir, 'nonexistent', {}, 1)

  // 确认负例：缺原话、缺消息号、未 approved、指纹不在候选中、一条确认指向多张
  const badConfirms = [
    { approved: true, sha: c1.sha, reply: ' ', message: 'm1' },
    { approved: true, sha: c1.sha, message: 'm1' },
    { approved: true, sha: c1.sha, reply: '选第一张', message: ' ' },
    { approved: true, sha: c1.sha, reply: '选第一张' },
    { approved: false, sha: c1.sha, reply: '选第一张', message: 'm1' },
    { sha: c1.sha, reply: '选第一张', message: 'm1' },
    { approved: true, sha: digest('not-registered'), reply: '选不在候选的', message: 'm1' },
    { approved: true, sha: [c1.sha, c2.sha], reply: '两张都要', message: 'm1' },
    { approved: true, sha: c1.sha, shas: [c1.sha, c2.sha], reply: '两张都要', message: 'm1' },
    { approved: true, sha: c1.sha, picks: [c1.sha, c2.sha], reply: '两张都要', message: 'm1' },
    { approved: true, sha: `${c1.sha},${c2.sha}`, reply: '两张都要', message: 'm1' },
  ]
  for (const bad of badConfirms) {
    runCli(dir, 'confirm', bad, 1)
    assert.equal(readdirSync(dir).some(f => f.startsWith('final-')), false)
  }
  assert.equal(runCli(dir, 'status').phase, '收候选')

  // 篡改候选文件后不能定稿
  const st = runCli(dir, 'status')
  const origBytes = readFileSync(join(dir, st.candidates[0].file))
  writeFileSync(join(dir, st.candidates[0].file), pixel(250))
  runCli(dir, 'confirm', { approved: true, sha: c1.sha, reply: '篡改版', message: 'm-tamper' }, 1)
  assert.equal(readdirSync(dir).some(f => f.startsWith('final-')), false)
  writeFileSync(join(dir, st.candidates[0].file), origBytes)

  // 正常确认一次后不可重复确认或继续加候选
  runCli(dir, 'confirm', { approved: true, sha: c1.sha, reply: '就选第一张', message: 'm-ok' })
  runCli(dir, 'confirm', { approved: true, sha: c2.sha, reply: '再锁一张', message: 'm-2' }, 1)
  const c3 = makePng('sc2-3.png', 23)
  runCli(dir, 'add', { ...baseCand, path: c3.path, job: 'job-3', recipeSha: recipeSha(24) }, 1)
})

test('SC5 编辑通道夹具：已登记角色参考图作底图可登记并写入 manifest，缺项或不符全部拒绝且不写记录', t => {
  const { base, makePng, runCli } = setup(t)
  const { filmDir, regRef, altRef, unregRef, photoRef, missingRefSha } = makeFilmFixture(base, makePng)
  const dir = join(base, 'group-sc5')

  runCli(dir, 'start', {
    kit,
    kind: '角色',
    purpose: '验片对照·睁眼局改近景',
    film: filmDir,
    character: 'victor',
  })

  const e1 = makePng('edit-1.png', 51)
  const e2 = makePng('edit-2.png', 52)
  const validEdit = (img, n) => ({
    path: img.path,
    model: 'midjourney',
    version: '8.2',
    channel: 'mj-web-9-edit',
    prompt: `局部调整视线角度 ${n}`,
    job: `mj-edit-job-${n}`,
    recipeSha: recipeSha(50 + n),
    base: { path: 'refs/approved/victor-front.png', sha256: regRef.sha },
  })

  // 负例：底图缺失、摘要不符、非已登记参考图、跨角色参考图、真人照片、盘上缺文件、软链/穿越、缺实际版本或版本错
  const linkPath = join(filmDir, 'refs', 'approved', 'link.png')
  symlinkSync(regRef.path, linkPath)

  const badEdits = [
    // 底图缺失
    { ...validEdit(e1, 1), base: undefined },
    { ...validEdit(e1, 1), base: {} },
    { ...validEdit(e1, 1), base: { path: '', sha256: regRef.sha } },
    { ...validEdit(e1, 1), base: { path: 'refs/approved/victor-front.png' } },
    // 底图在 film.json 有登记但文件缺失
    { ...validEdit(e1, 1), base: { path: 'refs/approved/missing-on-disk.png', sha256: missingRefSha } },
    // 底图摘要与 film.json 登记不符
    { ...validEdit(e1, 1), base: { path: 'refs/approved/victor-front.png', sha256: digest('wrong-sha') } },
    { ...validEdit(e1, 1), base: { path: 'refs/approved/victor-front.png', sha256: 'bad-sha' } },
    // 底图不是 film.json 已登记参考图
    { ...validEdit(e1, 1), base: { path: 'refs/approved/unregistered.png', sha256: unregRef.sha } },
    // 底图登记在别的角色下（本组限定 character=victor）
    { ...validEdit(e1, 1), base: { path: 'refs/approved/other-front.png', sha256: altRef.sha } },
    // 真人照片目录与路径穿越
    { ...validEdit(e1, 1), base: { path: 'refs/photos/real-photo.png', sha256: photoRef.sha } },
    { ...validEdit(e1, 1), base: { path: '../film/refs/approved/victor-front.png', sha256: regRef.sha } },
    // 缺实际版本或实际版本与编辑引擎不符
    { ...validEdit(e1, 1), version: undefined },
    { ...validEdit(e1, 1), version: ' ' },
    { ...validEdit(e1, 1), version: '9' },
    { ...validEdit(e1, 1), actualVersion: '9' },
    // 普通通道不允许夹带底图
    { ...validEdit(e1, 1), channel: 'mj-web-9', version: '9' },
  ]
  for (const bad of badEdits) {
    runCli(dir, 'add', bad, 1)
    assert.equal(runCli(dir, 'status').candidates.length, 0)
    assert.equal(readdirSync(dir).filter(f => f.endsWith('.png')).length, 0)
  }

  // 已登记在 film.json 中的软链必须走到文件类型检查并被拒绝（不能靠未登记提前返回）
  const linkErr = runCli(dir, 'add', {
    ...validEdit(e1, 1),
    base: { path: 'refs/approved/link.png', sha256: regRef.sha },
  }, 1)
  assert.match(linkErr, /底图文件缺失或无效/)
  assert.equal(runCli(dir, 'status').candidates.length, 0)
  assert.equal(readdirSync(dir).filter(f => f.endsWith('.png')).length, 0)

  // 套装不含 mj-web-9 时拒绝 mj-web-9-edit
  const mivoOnlyDir = join(base, 'group-sc5-mivo-only')
  runCli(mivoOnlyDir, 'start', {
    kit: { id: 'mivo-only', channels: ['mivo-9'], model: 'midjourney', version: '9' },
    kind: '角色',
    purpose: '验片对照·近景',
    film: filmDir,
    character: 'victor',
  })
  runCli(mivoOnlyDir, 'add', validEdit(e1, 1), 1)
  assert.equal(runCli(mivoOnlyDir, 'status').candidates.length, 0)

  // 正例：登记 2 张编辑通道候选
  const s1 = runCli(dir, 'add', validEdit(e1, 1))
  const s2 = runCli(dir, 'add', validEdit(e2, 2))
  assert.equal(s1.candidates.length, 1)
  assert.equal(s2.candidates.length, 2)
  assert.deepEqual(s2.modelChecks, ['符合', '符合'])

  // 确认前篡改底图文件 -> 拒绝生成 final
  writeFileSync(regRef.path, pixel(244))
  runCli(dir, 'confirm', { approved: true, sha: e2.sha, reply: '选第二张', message: 'msg-tamper' }, 1)
  assert.equal(readdirSync(dir).some(f => f.startsWith('final-')), false)
  writeFileSync(regRef.path, regRef.bytes)

  // 本人选中第 2 张生成单图 final
  const done = runCli(dir, 'confirm', {
    approved: true,
    sha: e2.sha,
    reply: '第二张局改后视线对得上',
    message: 'msg-20261230-sc5',
  })
  const finalDir = join(dir, done.final)
  const files = readdirSync(finalDir).sort()
  assert.equal(files.length, 2)
  const manifest = JSON.parse(readFileSync(join(finalDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.candidates.length, 2)
  assert.equal(manifest.images.length, 1)
  const selected = manifest.images[0]
  assert.equal(selected.sha, e2.sha)
  assert.equal(selected.channel, 'mj-web-9-edit')
  assert.equal(selected.version, '8.2')
  assert.equal(selected.actualVersion, '8.2')
  assert.equal(selected.job, 'mj-edit-job-2')
  assert.equal(selected.recipeSha, recipeSha(52))
  assert.deepEqual(selected.base, {
    path: 'refs/approved/victor-front.png',
    sha256: regRef.sha,
    character: 'victor',
  })
  assert.deepEqual(manifest.confirmation, {
    sha: e2.sha,
    reply: '第二张局改后视线对得上',
    message: 'msg-20261230-sc5',
  })
})

test('SC5 补充：mivo-edit 通道与 approved_refs 底图（按 add 传入 film）同样受核验并写进 manifest', t => {
  const { base, makePng, runCli } = setup(t)
  const { filmDir, altRef } = makeFilmFixture(base, makePng)
  const editKit = { id: 'iris-edit', channels: ['mivo-9', 'mivo-edit'], model: 'midjourney', version: '9' }
  const dir = join(base, 'group-sc5-mivo-edit')

  runCli(dir, 'start', { kit: editKit, kind: '角色', purpose: '验片对照·侧颜局改' })
  const e1 = makePng('mivo-edit-1.png', 61)
  const cand = {
    path: e1.path,
    model: 'seedream',
    version: '5.5',
    channel: 'mivo-edit',
    prompt: '微调侧脸角度',
    job: 'mivo-edit-job-1',
    recipeSha: recipeSha(61),
    film: filmDir,
    base: { path: 'refs/approved/other-front.png', sha256: altRef.sha },
  }

  // 未传 film 或模型/版本不对拒绝
  runCli(dir, 'add', { ...cand, film: undefined }, 1)
  runCli(dir, 'add', { ...cand, model: 'midjourney' }, 1)
  runCli(dir, 'add', { ...cand, version: '5.0' }, 1)
  assert.equal(runCli(dir, 'status').candidates.length, 0)

  // 正例：approved_refs 底图登记并通过确认
  runCli(dir, 'add', cand)
  const done = runCli(dir, 'confirm', {
    approved: true,
    sha: e1.sha,
    reply: '这张侧颜局改可用',
    message: 'msg-mivo-edit-1',
  })
  const manifest = JSON.parse(readFileSync(join(dir, done.final, 'manifest.json'), 'utf8'))
  assert.equal(manifest.images[0].version, '5.5')
  assert.equal(manifest.images[0].actualVersion, '5.5')
  assert.deepEqual(manifest.images[0].base, {
    path: 'refs/approved/other-front.png',
    sha256: altRef.sha,
    character: 'ally',
  })
})

test('回归：全套 lock 混传 purpose 不缩成单图、首次 add 绑定角色持久化、非法类型不残留坏目录', t => {
  const { base, makePng, runCli } = setup(t)
  const { filmDir, regRef, altRef } = makeFilmFixture(base, makePng)

  // 1. 全套 lock 混传 purpose 仍保持完整全套标签，不能缩成单图通过 sheet
  const fullDir = join(base, 'full-lock-purpose')
  const front = makePng('full-front.png', 71)
  runCli(fullDir, 'start', {
    kit,
    kind: '角色',
    directions: ['纸', '布', '木'].map(name => ({ name, ref: name + '.png' })),
    outfits: ['常服'],
    details: [],
  })
  runCli(fullDir, 'choose', { picks: ['A'], reply: '选 A' })
  const added = runCli(fullDir, 'add', {
    index: 0,
    path: front.path,
    model: 'midjourney',
    version: '9',
    channel: 'mivo-9',
    prompt: '正面全身',
    checks: { 脸: true, 发型: true, 服装: true, 配饰: true, 左右方向: true, 体型: true, 画风: true },
  })
  const locked = runCli(fullDir, 'lock', {
    approved: true,
    sha: added.images[0].sha,
    reply: '锁定正面',
    outfits: ['常服'],
    details: [],
    purpose: '验片对照·近景',
  })
  assert.deepEqual(locked.labels, ['正面全身', '侧面', '背面', '表情·正面', '表情·斜侧', '服装·常服'])
  assert.equal(locked.missing.length, 5)
  runCli(fullDir, 'sheet', undefined, 1)

  // 2. 首次 add 显式传 character 后，组状态持久化 character，后续省略 character 不可混入别的角色底图
  const bindDir = join(base, 'first-add-bind-char')
  runCli(bindDir, 'start', { kit, kind: '角色', purpose: '验片对照·角色绑定' })
  const b1 = makePng('bind-1.png', 72)
  const b2 = makePng('bind-2.png', 73)
  const first = runCli(bindDir, 'add', {
    path: b1.path,
    model: 'midjourney',
    version: '8.2',
    channel: 'mj-web-9-edit',
    prompt: '局改 1',
    job: 'bind-job-1',
    recipeSha: recipeSha(72),
    film: filmDir,
    character: 'victor',
    base: { path: 'refs/approved/victor-front.png', sha256: regRef.sha },
  })
  assert.equal(first.character, 'victor')
  const crossErr = runCli(bindDir, 'add', {
    path: b2.path,
    model: 'midjourney',
    version: '8.2',
    channel: 'mj-web-9-edit',
    prompt: '混入别的角色',
    job: 'bind-job-2',
    recipeSha: recipeSha(73),
    base: { path: 'refs/approved/other-front.png', sha256: altRef.sha },
  }, 1)
  assert.match(crossErr, /不是 film\.json 已登记的角色参考图/)
  const switchErr = runCli(bindDir, 'add', {
    path: b2.path,
    model: 'midjourney',
    version: '8.2',
    channel: 'mj-web-9-edit',
    prompt: '切换角色',
    job: 'bind-job-3',
    recipeSha: recipeSha(74),
    character: 'ally',
    base: { path: 'refs/approved/other-front.png', sha256: altRef.sha },
  }, 1)
  assert.match(switchErr, /角色编号与分组不一致/)
  assert.equal(runCli(bindDir, 'status').candidates.length, 1)

  // 3. 非法非字符串/原型属性 kind 在建目录前拒绝，不残留坏目录且修正后可同目录重试
  const fullBadKindDir = join(base, 'bad-kind-full')
  const singleBadKindDir = join(base, 'bad-kind-single')
  for (const badKind of [['角色'], 'toString', '__proto__']) {
    runCli(fullBadKindDir, 'start', {
      kit,
      kind: badKind,
      directions: ['纸', '布', '木'].map(name => ({ name, ref: name + '.png' })),
      outfits: ['常服'],
      details: [],
    }, 1)
    assert.equal(existsSync(fullBadKindDir), false)
    runCli(singleBadKindDir, 'start', { kit, kind: badKind, purpose: '验片对照·近景' }, 1)
    assert.equal(existsSync(singleBadKindDir), false)
  }
  const retried = runCli(singleBadKindDir, 'start', { kit, kind: '角色', purpose: '验片对照·近景' })
  assert.equal(retried.phase, '收候选')

  // 4. 迟绑定回归：先无 character 登记 A 底图后，后补冲突角色或不存在角色均零写入拒绝，且原 A 仍可确认定稿
  const lateDir = join(base, 'late-char-bind')
  runCli(lateDir, 'start', { kit, kind: '角色', purpose: '验片对照·迟绑定', film: filmDir })
  const l1 = makePng('late-1.png', 75)
  const l2 = makePng('late-2.png', 76)
  const l3 = makePng('late-3.png', 77)
  runCli(lateDir, 'add', {
    path: l1.path,
    model: 'midjourney',
    version: '8.2',
    channel: 'mj-web-9-edit',
    prompt: '先登记 victor 底图',
    job: 'late-job-1',
    recipeSha: recipeSha(75),
    base: { path: 'refs/approved/victor-front.png', sha256: regRef.sha },
  })
  const conflictErr = runCli(lateDir, 'add', {
    path: l2.path,
    model: 'midjourney',
    version: '8.2',
    channel: 'mj-web-9-edit',
    prompt: '后补冲突角色 ally',
    job: 'late-job-2',
    recipeSha: recipeSha(76),
    character: 'ally',
    base: { path: 'refs/approved/other-front.png', sha256: altRef.sha },
  }, 1)
  assert.match(conflictErr, /角色编号与已登记编辑候选的角色不一致/)
  const ghostErr = runCli(lateDir, 'add', {
    path: l3.path,
    model: 'midjourney',
    version: '9',
    channel: 'mj-web-9',
    prompt: '普通通道带不存在角色',
    job: 'late-job-3',
    recipeSha: recipeSha(77),
    character: 'ghost',
  }, 1)
  assert.match(ghostErr, /未找到指定角色/)
  const stLate = runCli(lateDir, 'status')
  assert.equal(stLate.candidates.length, 1)
  assert.equal(stLate.character, undefined)
  const lateDone = runCli(lateDir, 'confirm', {
    approved: true,
    sha: l1.sha,
    reply: '确认原候选',
    message: 'msg-late-ok',
  })
  assert.equal(lateDone.phase, '已定稿')
  assert.equal(lateDone.images[0].sha, l1.sha)
})

test('回归：片子套装限制取交集（含首次绑 film 复核）且仅具名角色可确认、无归属条目被拒', t => {
  const { base, makePng, runCli } = setup(t)
  const filmDir = join(base, 'film-kit-and-name')
  mkdirSync(join(filmDir, 'refs', 'approved'), { recursive: true })
  const aliceRef = makePng('film-kit-and-name/refs/approved/alice.png', 81)
  const orphanRef = makePng('film-kit-and-name/refs/approved/orphan.png', 82)
  const filmDoc = {
    schema: 1,
    codename: 'kit-limit-film',
    style_kit: { id: kit.id, model: 'midjourney', version: '9', channels: ['mivo-9'] },
    characters: [
      { name: 'Alice', refs: [{ file: 'refs/approved/alice.png', sha256: aliceRef.sha, label: '正面' }] },
      { refs: [{ file: 'refs/approved/orphan.png', sha256: orphanRef.sha, label: '无归属' }] },
    ],
  }
  writeFileSync(join(filmDir, 'film.json'), JSON.stringify(filmDoc, null, 2) + '\n')

  // 1. 片子只允许 mivo-9，分组传入更宽的 [mivo-9, mj-web-9] 时，mj-web-9 与 mj-web-9-edit 均拒绝
  const narrowDir = join(base, 'group-narrow')
  runCli(narrowDir, 'start', { kit, kind: '角色', purpose: '验片对照·通道交集', film: filmDir })
  const c1 = makePng('narrow-1.png', 83)
  runCli(narrowDir, 'add', {
    path: c1.path,
    model: 'midjourney',
    version: '8.2',
    channel: 'mj-web-9-edit',
    prompt: '越过片子套装编辑',
    job: 'narrow-job-1',
    recipeSha: recipeSha(83),
    base: { path: 'refs/approved/alice.png', sha256: aliceRef.sha },
  }, 1)
  runCli(narrowDir, 'add', {
    path: c1.path,
    model: 'midjourney',
    version: '9',
    channel: 'mj-web-9',
    prompt: '越过片子套装出图',
    job: 'narrow-job-2',
    recipeSha: recipeSha(84),
  }, 1)
  assert.equal(runCli(narrowDir, 'status').candidates.length, 0)

  // 2. 首次不传 film 先用 mj-web-9 登记，后续 add 绑定只允许 mivo-9 的 film 时必须拒绝并零写入
  const lateFilmDir = join(base, 'group-late-film')
  runCli(lateFilmDir, 'start', { kit, kind: '角色', purpose: '验片对照·后绑片子' })
  runCli(lateFilmDir, 'add', {
    path: c1.path,
    model: 'midjourney',
    version: '9',
    channel: 'mj-web-9',
    prompt: '先按分组套装登记',
    job: 'late-film-1',
    recipeSha: recipeSha(85),
  })
  const c2 = makePng('narrow-2.png', 84)
  const lateFilmErr = runCli(lateFilmDir, 'add', {
    path: c2.path,
    model: 'midjourney',
    version: '9',
    channel: 'mivo-9',
    prompt: '后绑只允许 mivo-9 的片子',
    job: 'late-film-2',
    recipeSha: recipeSha(86),
    film: filmDir,
  }, 1)
  assert.match(lateFilmErr, /不在片子套装允许范围内/)
  assert.equal(runCli(lateFilmDir, 'status').candidates.length, 1)

  // 3. 放开片子 mj-web-9 后：仅具名角色 Alice 的底图可登记且可确认，无 id 无 name 的无归属条目被拒
  filmDoc.style_kit.channels = ['mivo-9', 'mj-web-9']
  writeFileSync(join(filmDir, 'film.json'), JSON.stringify(filmDoc, null, 2) + '\n')
  const nameDir = join(base, 'group-name-only')
  runCli(nameDir, 'start', { kit, kind: '角色', purpose: '验片对照·具名角色', film: filmDir })
  const c3 = makePng('name-only-1.png', 85)
  const orphanErr = runCli(nameDir, 'add', {
    path: c3.path,
    model: 'midjourney',
    version: '8.2',
    channel: 'mj-web-9-edit',
    prompt: '无归属条目作底图',
    job: 'orphan-job-1',
    recipeSha: recipeSha(87),
    base: { path: 'refs/approved/orphan.png', sha256: orphanRef.sha },
  }, 1)
  assert.match(orphanErr, /不是 film\.json 已登记的角色参考图/)
  runCli(nameDir, 'add', {
    path: c3.path,
    model: 'midjourney',
    version: '8.2',
    channel: 'mj-web-9-edit',
    prompt: 'Alice 底图局改',
    job: 'alice-job-1',
    recipeSha: recipeSha(88),
    base: { path: 'refs/approved/alice.png', sha256: aliceRef.sha },
  })
  const aliceDone = runCli(nameDir, 'confirm', {
    approved: true,
    sha: c3.sha,
    reply: '确认 Alice 局改图',
    message: 'msg-alice-ok',
  })
  assert.equal(aliceDone.phase, '已定稿')
  assert.equal(aliceDone.images[0].base.character, 'Alice')
})
