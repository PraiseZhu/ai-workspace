import { mkdirSync, renameSync, lstatSync, unlinkSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { plan, missing, requireText } from './checklist.mjs'
import {
  hash, save, read, png, modelCheck, verify, collect, webEvidence, legacyImage,
  assertFilmCharacter, effectiveSingleRefKit, singleRefModelCheck, singleRefCandidate, verifySingleRef,
} from './trace.mjs'
import { inherit, question } from './inherit.mjs'
import { sheet } from './sheet.mjs'

function styleKit(kit) {
  if (!kit) throw Error('请先建或绑定画风套装')
  const id = requireText(kit.id, '画风套装编号')
  const { model, version, channels } = kit
  if (model !== 'midjourney' || version !== '9' || !Array.isArray(channels) ||
      !channels.some(c => c === 'mivo-9' || c === 'mj-web-9') ||
      !channels.every(c => ['mivo-9', 'mj-web-9', 'mivo-edit'].includes(c)))
    throw Error('画风套装需要 midjourney 版本 9 和对应通道')
  return { id, model, version, channels }
}

function receipt(input) {
  const model = requireText(input.model, '实际模型')
  const version = requireText(input.version, '实际版本')
  const channel = requireText(input.channel, '实际通道')
  const record = { model, version, channel }
  if (input.override != null) record.override = {
    quote: requireText(input.override.quote, '模型不符时的用户原话'),
    message: requireText(input.override.message, '模型不符时的消息号'),
  }
  return record
}

function startSingleRef(dir, input) {
  const kit = styleKit(input.kit)
  if (input.directions !== undefined || input.outfits !== undefined ||
      input.details !== undefined || input.inherit !== undefined)
    throw Error('单一用途分组不支持方向、服装、特写或沿用清单参数')
  const labels = plan({ kind: input.kind, purpose: input.purpose ?? '' })
  if (input.character !== undefined && input.film === undefined)
    throw Error('指定角色编号 character 时须同时提供片子目录 film')
  let filmDir = null
  let character = null
  if (input.film !== undefined) {
    filmDir = resolve(requireText(input.film, '片子目录 film'))
    effectiveSingleRefKit(kit, filmDir)
    if (input.character !== undefined) {
      const { entry } = assertFilmCharacter(filmDir, requireText(input.character, '角色编号'))
      character = entry.id
    }
  }
  mkdirSync(dir, { mode: 0o700 })
  return {
    mode: 'single-ref',
    kind: input.kind,
    purpose: labels[0],
    kit,
    ...(filmDir ? { film: filmDir } : {}),
    ...(character ? { character } : {}),
    labels,
    candidates: [],
    images: [],
    phase: '收候选',
  }
}

function addSingleRef(dir, state, input) {
  if (state.phase !== '收候选') throw Error('当前步骤：' + state.phase)
  const path = requireText(input.path, '图片路径')
  const bytes = png(path)
  const { candidate, filmDir, charId } = singleRefCandidate(state, input, bytes)
  if (state.candidates.some(c => c.sha === candidate.sha)) throw Error('候选图重复')
  const record = { ...candidate, file: randomUUID() + '.png', date: new Date().toISOString() }
  save(join(dir, record.file), bytes)
  if (filmDir && !state.film) state.film = filmDir
  if (charId && !state.character) state.character = charId
  state.candidates.push(record)
}

function confirmSingleRef(dir, state, input) {
  if (state.phase !== '收候选') throw Error('当前步骤：' + state.phase)
  if (!state.candidates.length) throw Error('尚无候选图可确认')
  if (Array.isArray(input.sha) || input.shas !== undefined || input.picks !== undefined)
    throw Error('单一用途确认一次只能锁定一张候选')
  if (input.approved !== true) throw Error('需要本人明确确认')
  const sha = requireText(input.sha, '选中候选指纹')
  if (!/^[a-f0-9]{64}$/.test(sha)) throw Error('选中候选指纹须为单个 64 位小写 SHA-256')
  const reply = requireText(input.reply, '本人确认原话')
  const message = requireText(input.message, '本人确认消息号')
  const selected = state.candidates.find(c => c.sha === sha)
  if (!selected) throw Error('选中图指纹不在本组候选中')
  const bytes = verifySingleRef(dir, state, selected)
  const confirmation = { sha: selected.sha, reply, message }
  state.confirmation = confirmation
  state.acceptance = { ...confirmation }
  state.lock = selected.sha
  state.images = [selected]
  state.phase = '已定稿'
  state.final = 'final-' + randomUUID()
  const staging = join(dir, '.' + state.final)
  mkdirSync(staging, { mode: 0o700 })
  try {
    save(join(staging, selected.file), bytes)
    save(join(staging, 'manifest.json'), JSON.stringify(state, null, 2))
    renameSync(staging, join(dir, state.final))
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

function start(dir, input) {
  if (input.purpose !== undefined || input.mode === 'single-ref') return startSingleRef(dir, input)
  const kit = styleKit(input.kit)
  const inherited = inherit(input.film, input.inherit)
  const { kind, directions = [] } = input
  const skip = inherited && !directions.length && Array.isArray(directions)
  if (!Array.isArray(directions) || (!skip && directions.length !== 3)) throw Error('需要三个方向')
  const refs = directions.map(d => ({
    ...(inherited && { item: question(inherited, d.item) }),
    name: requireText(d.name, '方向'), ref: requireText(d.ref, '参考图'),
  }))
  if (new Set(refs.map(d => d.name)).size !== refs.length) throw Error('方向重复')
  const labels = plan(input)
  mkdirSync(dir, { mode: 0o700 })
  return { kind, kit, ...inherited, directions: refs, labels, images: [], phase: skip ? '出正面' : '挑方向' }
}

function gaps(state, images) {
  const views = new Set(images.map(image => image.label))
  return state.expected.filter(label => !views.has(label))
}

function importGroup(dir, input, checkOnly) {
  const { kind, candidates, details = [], outfits } = input
  if (!Array.isArray(candidates) || !candidates.length) throw Error('需要候选图')
  const expected = plan({ kind, details, outfits: outfits ?? ['未指定'] })
    .filter(label => outfits != null || label !== '服装·未指定')
  const bytes = candidates.map(c => png(c.path))
  const records = candidates.map((c, i) => legacyImage(c, bytes[i]))
  if (new Set(records.map(c => c.sha)).size !== records.length) throw Error('候选图重复')
  const state = { kind, expected, count: records.length, candidates: records,
    labels: [], images: [], phase: '挑旧图' }
  if (checkOnly) return { ...state, missing: gaps(state, records) }
  mkdirSync(dir, { mode: 0o700 })
  records.forEach((record, i) => {
    record.file = randomUUID() + '.png'
    save(join(dir, record.file), bytes[i])
  })
  return state
}

function chooseLegacy(state, input) {
  const { picks } = input
  if (!Array.isArray(picks) || !picks.length || new Set(picks).size !== picks.length)
    throw Error('请按用户选择列出候选哈希，主图在前')
  state.images = picks.map(sha => {
    const image = state.candidates.find(c => c.sha === sha)
    if (!image) throw Error('不在本组候选中')
    return image
  })
  state.labels = state.images.map(image => image.label)
  state.choice = { picks, reply: requireText(input.reply, '用户回复') }
  state.phase = '锁定'
}

function confirm(input, expected) {
  if (input.approved !== true || input.sha !== expected) throw Error('需要用户确认当前版本')
  return { sha: expected, reply: requireText(input.reply, '用户回复') }
}

function add(dir, state, input) {
  const i = input.index
  if (!Number.isInteger(i) || !state.labels[i] || i < 0) throw Error('编号无效')
  if (i === 0 ? !['出正面', '锁定'].includes(state.phase) :
      state.phase !== '补图' || (state.redo !== undefined && state.redo !== i))
    throw Error('当前不能改这张')
  let questions
  if (state.settled) {
    if (!Array.isArray(input.questions)) throw Error('请列出卡片 questions，无问题填空数组')
    questions = input.questions.map(id => question(state, id))
  }
  const bytes = png(input.path)
  const sha = hash(bytes)
  if (state.images.some(img => img?.sha === sha)) throw Error('图片重复')
  const { prompt, checks } = input
  const image = { ...(questions && { questions }), prompt, ...receipt(input), checks, sha, anchor: i ? input.anchor : sha,
    file: randomUUID() + '.png', date: new Date().toISOString() }
  state.images[i] = image
  verify(state, image, i)
  save(join(dir, image.file), bytes)
  if (!i) state.phase = '锁定'
}

function render(dir, state) {
  const absent = missing(state)
  if (absent.length) throw Error('缺少：' + absent.join('、'))
  const bytes = collect(dir, state)
  return { bytes, svg: sheet(state.labels, bytes) }
}

function advance(dir, state, action, input) {
  if (state.mode === 'single-ref') {
    if (action === 'add') return addSingleRef(dir, state, input)
    if (action === 'confirm') return confirmSingleRef(dir, state, input)
    throw Error('当前步骤：' + state.phase)
  }
  const { phase, images } = state
  // import 是独立的旧素材挑选流程，不把来源不全的素材当成新生成图。
  if (!state.candidates && ['add', 'lock'].includes(action) && !state.kit)
    throw Error('请先绑定画风套装（bind）')
  if (!state.candidates && action === 'bind') {
    if (state.kit) throw Error('已绑定画风套装')
    if (input.web !== undefined) {
      if (input.kit || phase !== '锁定' || !images[0] || images[0].channel || images[0].version)
        throw Error('仅可绑定未补录的旧主图')
      const { recipe, receipt, paths, allowEdit } = input.web
      const web = webEvidence(dir, images[0], { recipe: resolve(recipe), receipt: resolve(receipt),
        paths: paths.map(path => resolve(path)) })
      state.kit = { id: web.recipeSha, model: web.model, version: '9', channels: [web.channel], web }
      if (allowEdit === true) state.kit.channels.push('mivo-edit')
    } else state.kit = styleKit(input.kit)
  } else if (!state.candidates && action === 'supplement' && state.kit) {
    const image = images.find(item => item && item.sha === input.sha)
    if (!image || image.channel || image.version) throw Error('只能补录旧图回执')
    const record = receipt(input)
    if (state.kit.web) {
      if (image !== images[0] || record.override) throw Error('图片配方只允许原主图回执')
      image.actualModel = record.model
      image.channel = record.channel
      image.version = record.version
    } else {
      if (record.model !== image.model.trim()) throw Error('不能改写原模型')
      Object.assign(image, record)
    }
    verify(state, image, images.indexOf(image))
  } else if (state.candidates && action === 'choose' && phase === '挑旧图') {
    chooseLegacy(state, input)
  } else if (state.candidates && action === 'lock' && phase === '锁定') {
    state.confirmation = confirm(input, images[0].sha)
    state.lock = images[0].sha
    collect(dir, state)
    state.phase = '待汇排'
  } else if (action === 'choose' && phase === '挑方向') {
    const { picks } = input
    if (!Array.isArray(picks) || !picks.length || new Set(picks).size !== picks.length ||
        !picks.every(p => ['A', 'B', 'C'].includes(p))) throw Error('请选择 A、B、C 中的方向')
    state.choice = { picks, reply: requireText(input.reply, '用户回复') }
    state.phase = '出正面'
  } else if (action === 'add' && !state.candidates) {
    if (state.kit.web && (!input.index || input.channel !== 'mivo-edit' ||
        !state.kit.channels.includes('mivo-edit') || input.override))
      throw Error('旧主图回执仅支持明确许可的锁定后改图')
    add(dir, state, input)
  } else if (action === 'lock' && phase === '锁定') {
    state.confirmation = confirm(input, images[0].sha)
    if (state.settled) {
      const message = requireText(input.message, '新稿确认消息号')
      if (state.oldMessages.includes(message)) throw Error('旧签字不能确认新稿')
      state.confirmation.message = message
    }
    collect(dir, { ...state, labels: state.labels.slice(0, 1) })
    if ('details' in input || 'outfits' in input)
      state.labels = plan({ kind: state.kind, outfits: input.outfits, details: input.details })
    state.lock = images[0].sha
    state.phase = '补图'
  } else if (action === 'sheet' && phase === (state.candidates ? '待汇排' : '补图')) {
    const { svg } = render(dir, state)
    state.preview = { file: randomUUID() + '.svg', sha: hash(svg) }
    save(join(dir, state.preview.file), svg)
    delete state.redo
    state.phase = '看总图'
  } else if (action === 'redo' && !state.candidates && ['看总图', '已定稿'].includes(phase)) {
    const i = input.index
    if (!Number.isInteger(i) || i < 1 || !images[i]) throw Error('请选择补图编号')
    state.redo = i
    images[i] = null
    delete state.preview
    delete state.acceptance
    delete state.final
    state.phase = '补图'
  } else if (action === 'approve' && phase === '看总图') {
    const { bytes, svg } = render(dir, state)
    const { file, sha } = state.preview
    if (hash(svg) !== sha || hash(read(join(dir, file))) !== sha) throw Error('总图校验失败')
    state.acceptance = confirm(input, sha)
    state.phase = '已定稿'
    state.final = 'final-' + randomUUID()
    const staging = join(dir, '.' + state.final)
    mkdirSync(staging, { mode: 0o700 })
    bytes.forEach((data, i) => save(join(staging, images[i].file), data))
    save(join(staging, file), svg)
    save(join(staging, 'manifest.json'), JSON.stringify(state, null, 2))
    renameSync(staging, join(dir, state.final))
  } else throw Error('当前步骤：' + phase)
}

// 单目录串行写。状态仅指向追加的快照，失败不覆盖原图或上一版记录。
export function run(dir, action, input = {}, checkOnly = false) {
  if (checkOnly && action === 'import') return importGroup(dir, input, true)
  const fresh = action === 'start' ? start(dir, input) :
    action === 'import' ? importGroup(dir, input, false) : null
  if (!lstatSync(dir).isDirectory()) throw Error('需要独立工作目录')
  const lock = join(dir, '.writing')
  const head = join(dir, 'current')
  save(lock, '')
  try {
    const previous = fresh ? null : read(head).toString()
    if (!fresh && !/^[a-f0-9]{64}$/.test(previous)) throw Error('快照编号无效')
    const raw = fresh ? null : read(join(dir, previous + '.json'))
    if (!fresh && hash(raw) !== previous) throw Error('快照校验失败')
    const state = fresh ?? JSON.parse(raw)
    if (state.kit?.web) {
      const original = state.kit.web
      const current = webEvidence(dir, state.images[0], original)
      if (current.recipeSha !== original.recipeSha || current.receiptSha !== original.receiptSha)
        throw Error('网页配方或受理回执已变更')
    }
    if (action !== 'status') {
      state.previous = previous
      state.date = new Date().toISOString()
      if (!fresh) advance(dir, state, action, input)
      const data = JSON.stringify(state, null, 2)
      const id = hash(data)
      save(join(dir, id + '.json'), data)
      const temp = join(dir, randomUUID())
      save(temp, id)
      renameSync(temp, head)
    }
    if (state.mode === 'single-ref') {
      let checkKit = state.kit
      if (state.film) {
        try { checkKit = effectiveSingleRefKit(state.kit, state.film) } catch { checkKit = null }
      }
      const modelChecks = state.candidates.map(candidate => singleRefModelCheck(checkKit, candidate))
      return { ...state, modelChecks, missing: state.phase === '已定稿' ? [] : [state.purpose],
        wait: state.phase === '收候选' && state.candidates.length > 0 }
    }
    const modelChecks = Array.from(state.candidates ?? state.images,
      (image, index) => modelCheck(state.kit, image, index))
    return { ...state, modelChecks, missing: state.candidates ?
      gaps(state, state.choice ? state.images : state.candidates) : missing(state),
      wait: ['挑旧图', '挑方向', '锁定', '看总图'].includes(state.phase) }
  } finally {
    unlinkSync(lock)
  }
}
