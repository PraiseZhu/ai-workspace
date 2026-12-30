import { VsError, checkedFile } from '../../../video-studio/scripts/lib/paths.mjs'
import { channelAllowedByKit, mjWebEditVersion } from '../../../video-studio/scripts/lib/standing.mjs'
import { createHash } from 'node:crypto'
import { readFileSync, lstatSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { crc32, inflateSync } from 'node:zlib'
import { requireText, check } from './checklist.mjs'

const SHA256_RE = /^[a-f0-9]{64}$/
const MJ_WEB_EDIT_ENGINES_URL = new URL('../../../video-studio/config/mj-web-edit-engines.json', import.meta.url)

function mjWebEditEngine(version) {
  const table = JSON.parse(readFileSync(MJ_WEB_EDIT_ENGINES_URL, 'utf8'))
  const engine = table?.engines?.[version]
  return typeof engine === 'string' && engine.trim() ? engine.trim() : null
}

function requireSha256(value, label) {
  const text = requireText(value, label)
  if (!SHA256_RE.test(text)) throw Error(label + '须为 64 位小写 SHA-256')
  return text
}

function normalizeFilmRelPath(raw, label = '底图路径') {
  const text = requireText(raw, label)
  if (isAbsolute(text) || text.includes('\\') || text.includes(':') || text.split('/').includes('..'))
    throw Error(label + '须为片内相对路径')
  const normalized = text.replace(/^(?:\.\/)+/, '').replace(/\/+/g, '/')
  if (!normalized || normalized === '.' || normalized.startsWith('/'))
    throw Error(label + '须为片内相对路径')
  return normalized
}

function iterRawFilmCharacters(rawChars) {
  if (Array.isArray(rawChars)) {
    return rawChars
      .filter(c => c && typeof c === 'object')
      .map(c => ({ mapKey: null, char: c }))
  }
  if (rawChars && typeof rawChars === 'object') {
    return Object.entries(rawChars)
      .filter(([, c]) => c && typeof c === 'object')
      .map(([mapKey, char]) => ({ mapKey, char }))
  }
  return []
}

// 与 video-studio/scripts/lib/contract.mjs 的 buildCharacterCatalog 保持同一角色身份口径：
// 无 id 且无 name 的无归属条目一律忽略；仅具名条目按唯一同名并入或以 name 作为规范标识。
function buildFilmCharacterCatalog(rawChars) {
  const entries = []
  const byId = new Map()
  const byName = new Map()
  const nameOnly = []

  const registerName = (name, entry) => {
    if (!name) return
    const list = byName.get(name) || []
    if (!list.includes(entry)) list.push(entry)
    byName.set(name, list)
  }

  for (const { mapKey, char } of iterRawFilmCharacters(rawChars)) {
    const rawId = typeof char.id === 'string' && char.id.trim()
      ? char.id.trim()
      : (typeof mapKey === 'string' && mapKey.trim() ? mapKey.trim() : '')
    const rawName = typeof char.name === 'string' && char.name.trim() ? char.name.trim() : ''
    if (!rawId && !rawName) continue
    if (!rawId) {
      nameOnly.push({ rawName, char })
      continue
    }
    let entry = byId.get(rawId)
    if (!entry) {
      entry = { id: rawId, name: rawName || rawId, explicitName: Boolean(rawName), chars: [] }
      entries.push(entry)
      byId.set(rawId, entry)
    } else if (rawName && !entry.explicitName) {
      entry.name = rawName
      entry.explicitName = true
    }
    if (rawName) registerName(rawName, entry)
    entry.chars.push(char)
  }

  for (const { rawName, char } of nameOnly) {
    const matches = byName.get(rawName) || []
    if (matches.length === 1) {
      matches[0].chars.push(char)
      continue
    }
    if (matches.length > 1) continue
    let entry = byId.get(rawName)
    if (!entry) {
      entry = { id: rawName, name: rawName, explicitName: true, chars: [] }
      entries.push(entry)
      byId.set(rawName, entry)
      registerName(rawName, entry)
    }
    entry.chars.push(char)
  }

  return { entries, byId, byName }
}

function resolveFilmCharacter(catalog, character) {
  const target = requireText(character, '角色编号')
  if (catalog.byId.has(target)) return catalog.byId.get(target)
  const byName = catalog.byName.get(target) || []
  if (byName.length === 1) return byName[0]
  if (byName.length > 1) throw Error('film.json 中角色名称不唯一：' + target)
  throw Error('film.json 中未找到指定角色：' + target)
}

export function readFilmDoc(filmDir) {
  const path = checkedFile(filmDir, 'film.json')
  let doc
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw Error('film.json 无法解析')
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    throw Error('film.json 格式无效')
  return doc
}

export function effectiveSingleRefKit(groupKit, filmDir) {
  if (!groupKit) throw Error('请先绑定画风套装')
  if (!filmDir) return groupKit
  const film = readFilmDoc(filmDir)
  const rawKit = film.style?.kit ?? film.style_kit ?? film.kit ?? null
  if (rawKit == null) return groupKit
  if (typeof rawKit !== 'object' || Array.isArray(rawKit))
    throw Error('film.json 中的画风套装格式无效')
  const filled = v => typeof v === 'string' && v.trim()
  if (!filled(rawKit.id) || !filled(rawKit.model) || !filled(rawKit.version) ||
      !Array.isArray(rawKit.channels) || !rawKit.channels.length || !rawKit.channels.every(filled))
    throw Error('film.json 中的画风套装格式无效')
  const filmKit = {
    id: rawKit.id.trim(),
    model: rawKit.model.trim(),
    version: rawKit.version.trim(),
    channels: [...new Set(rawKit.channels.map(c => c.trim()))],
  }
  if (filmKit.id !== groupKit.id || filmKit.model !== groupKit.model || filmKit.version !== groupKit.version)
    throw Error('分组套装与 film.json 画风套装不一致')
  const channels = groupKit.channels.filter(c => channelAllowedByKit(c, filmKit))
  if (!channels.length) throw Error('分组套装与 film.json 允许的通道无交集')
  return { ...groupKit, channels }
}

export function assertFilmCharacter(filmDir, character) {
  const doc = readFilmDoc(filmDir)
  if (character == null) return { doc, entry: null }
  const catalog = buildFilmCharacterCatalog(doc.characters)
  const entry = resolveFilmCharacter(catalog, character)
  return { doc, entry }
}

export function isEditChannel(channel) {
  return typeof channel === 'string' && (channel === 'mivo-edit' || Boolean(mjWebEditVersion(channel)))
}

export function singleRefModelCheck(kit, candidate) {
  if (!candidate) return '缺图'
  if (!kit) return '未绑定'
  if (candidate.override != null) return '模型不符'
  const text = value => typeof value === 'string' && value.trim()
  if (![candidate.model, candidate.version, candidate.channel].every(text)) return '模型不符'
  if (candidate.channel === 'mivo-edit') {
    return kit.channels.includes('mivo-edit') &&
      candidate.model === 'seedream' && candidate.version === '5.5' ? '符合' : '模型不符'
  }
  const editVer = mjWebEditVersion(candidate.channel)
  if (editVer) {
    const engine = mjWebEditEngine(editVer)
    return editVer === kit.version && kit.channels.includes('mj-web-' + editVer) &&
      engine && candidate.model === kit.model && candidate.version === engine ? '符合' : '模型不符'
  }
  return kit.channels.includes(candidate.channel) &&
    candidate.model === kit.model && candidate.version === kit.version ? '符合' : '模型不符'
}

export function verifyEditBase(filmDir, base, character = null) {
  requireText(filmDir, '片子目录 film')
  if (!base || typeof base !== 'object' || Array.isArray(base))
    throw Error('编辑通道候选缺少底图信息 base')
  const normPath = normalizeFilmRelPath(base.path, '底图路径')
  if (/^refs\/photos\//i.test(normPath))
    throw Error('真人照片目录不可作为编辑底图')
  const baseSha = requireSha256(base.sha256, '底图 sha256')
  const { doc: film, entry: targetEntry } = assertFilmCharacter(filmDir, character)
  const catalog = buildFilmCharacterCatalog(film.characters)
  const chars = targetEntry ? [targetEntry] : catalog.entries
  const registered = []
  for (const entry of chars) {
    for (const char of entry.chars) {
      for (const list of [char.refs, char.approved_refs]) {
        if (!Array.isArray(list)) continue
        for (const ref of list) {
          if (!ref || typeof ref !== 'object') continue
          const rawFile = ref.file ?? ref.path
          const rawSha = ref.sha256 ?? ref.ref_sha256 ?? ref.hash
          if (typeof rawFile !== 'string' || !rawFile.trim() || rawSha == null) continue
          let refPath
          try { refPath = normalizeFilmRelPath(rawFile, '已登记参考图路径') } catch { continue }
          const refSha = String(rawSha).trim().toLowerCase()
          if (!SHA256_RE.test(refSha)) continue
          registered.push({ path: refPath, sha256: refSha, character: entry.id })
        }
      }
    }
  }
  const byPath = registered.filter(r => r.path === normPath)
  if (!byPath.length)
    throw Error('底图不是 film.json 已登记的角色参考图：' + normPath)
  const matched = byPath.find(r => r.sha256 === baseSha)
  if (!matched)
    throw Error('底图摘要与 film.json 登记不符')
  let absPath
  try {
    absPath = checkedFile(filmDir, normPath)
  } catch {
    throw Error('底图文件缺失或无效：' + normPath)
  }
  if (hash(read(absPath)) !== baseSha)
    throw Error('底图文件实际摘要与登记不符')
  return {
    path: normPath,
    sha256: baseSha,
    ...(matched.character ? { character: matched.character } : {}),
  }
}

export function singleRefCandidate(state, input, bytes) {
  if (!state.kit) throw Error('请先绑定画风套装')
  if (input.override != null) throw Error('单一用途分组不允许用改口绕过套装通道或版本')
  const model = requireText(input.model, '实际模型')
  const version = requireText(input.version, '实际版本')
  const channel = requireText(input.channel, '实际通道')
  const prompt = requireText(input.prompt, '提示词')
  const job = requireText(input.job, '受理号')
  const recipeSha = requireSha256(input.recipeSha, '配方指纹')
  if (input.actualVersion !== undefined) {
    const actualVersion = requireText(input.actualVersion, '回执实际版本')
    if (actualVersion !== version) throw Error('实际版本与回执实际版本不一致')
  }
  const edit = isEditChannel(channel)
  let filmDir = state.film ?? null
  if (input.film !== undefined) {
    const nextFilm = resolve(requireText(input.film, '片子目录 film'))
    if (filmDir && nextFilm !== filmDir) throw Error('片子目录与分组不一致')
    readFilmDoc(nextFilm)
    filmDir = nextFilm
  }
  const effectiveKit = effectiveSingleRefKit(state.kit, filmDir)
  if (singleRefModelCheck(effectiveKit, { model, version, channel }) !== '符合')
    throw Error('模型不符：候选通道、实际模型或版本不在套装允许范围内')
  if (!state.film && filmDir && state.candidates.some(c => singleRefModelCheck(effectiveKit, c) !== '符合'))
    throw Error('已登记候选通道不在片子套装允许范围内')

  let charId = state.character ?? null
  if (input.character !== undefined) {
    const nextChar = requireText(input.character, '角色编号')
    if (!filmDir) throw Error('指定角色编号 character 时须同时提供片子目录 film')
    const { entry } = assertFilmCharacter(filmDir, nextChar)
    const canonical = entry.id
    if (charId && canonical !== charId) throw Error('角色编号与分组不一致')
    if (state.candidates.some(c => c.base && c.base.character !== canonical))
      throw Error('角色编号与已登记编辑候选的角色不一致')
    charId = canonical
  }

  let base
  if (edit) {
    if (!filmDir) throw Error('编辑通道候选需要片子目录 film')
    base = verifyEditBase(filmDir, input.base, charId)
  } else if (input.base !== undefined) {
    throw Error('带底图局改须使用编辑通道')
  }

  const candidate = {
    label: state.purpose,
    sha: hash(bytes),
    model,
    version,
    ...(edit ? { actualVersion: version } : {}),
    channel,
    prompt,
    job,
    recipeSha,
    ...(base ? { base } : {}),
  }
  return { candidate, filmDir, charId }
}

export function verifySingleRef(dir, state, candidate) {
  if (!state.kit) throw Error('请先绑定画风套装')
  const effectiveKit = effectiveSingleRefKit(state.kit, state.film)
  if (singleRefModelCheck(effectiveKit, candidate) !== '符合')
    throw Error('模型不符：候选通道、实际模型或版本不在套装允许范围内')
  requireText(candidate.prompt, '提示词')
  requireText(candidate.job, '受理号')
  requireSha256(candidate.recipeSha, '配方指纹')
  if (isEditChannel(candidate.channel)) {
    if (candidate.actualVersion !== candidate.version)
      throw Error('编辑通道候选缺少回执实际版本')
    verifyEditBase(state.film, candidate.base, state.character ?? candidate.base?.character ?? null)
  }
  const bytes = png(join(dir, candidate.file))
  if (hash(bytes) !== candidate.sha) throw Error('图片校验失败：' + candidate.file)
  return bytes
}

export const hash = data => createHash('sha256').update(data).digest('hex')
export const save = (path, data) => writeFileSync(path, data, {flag: 'wx', mode: 0o600})

export function read(path) {
  if (!lstatSync(path).isFile()) throw Error('需要本地普通文件')
  return readFileSync(path)
}

// 限定本地导出的静态 RGB/RGBA，拒绝伪装成图片的文本和截断文件。
export function png(path) {
  const data = read(path)
  const invalid = () => { throw new VsError(2, 'INVALID_PNG', '请提供完整的非交错 8 位 RGB/RGBA PNG') }
  if (data.length < 33 || data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') invalid()
  const width = data.readUInt32BE(16)
  const height = data.readUInt32BE(20)
  if (!width || !height || data[24] !== 8 || ![2, 6].includes(data[25]) ||
      data[26] || data[27] || data[28]) invalid()
  const stride = 1 + width * (data[25] === 2 ? 3 : 4)
  const chunks = []
  for (let pos = 8; pos < data.length;) {
    if (pos + 12 > data.length) invalid()
    const end = pos + 8 + data.readUInt32BE(pos)
    const type = data.toString('latin1', pos + 4, pos + 8)
    if (end + 4 > data.length || crc32(data.subarray(pos + 4, end)) !== data.readUInt32BE(end)) invalid()
    if (pos === 8 && (type !== 'IHDR' || end !== 29)) invalid()
    if (type === 'acTL' || (pos !== 8 && type === 'IHDR')) invalid()
    if (type === 'IDAT') chunks.push(data.subarray(pos + 8, end))
    if (type === 'IEND') {
      if (end + 4 !== data.length || end !== pos + 8) invalid()
      const raw = inflateSync(Buffer.concat(chunks), {maxOutputLength: stride * height})
      if (raw.length !== stride * height) invalid()
      for (let i = 0; i < raw.length; i += stride) if (raw[i] > 4) invalid()
      return data
    }
    pos = end + 4
  }
  invalid()
}

export function legacyImage(candidate, bytes) {
  const source = {}
  for (const key of ['prompt', 'model', 'derivedFrom']) {
    const value = candidate[key]
    if (value != null && typeof value !== 'string') throw Error('来源字段应为文字')
    source[key] = value?.trim() ? value : null
  }
  return { label: requireText(candidate.label, '视角'), sha: hash(bytes), ...source,
    sourceComplete: Object.values(source).every(Boolean) }
}

export function modelCheck(kit, image, index) {
  if (!image) return '缺图'
  if (!kit) return '未绑定'
  if (kit.web && index === 0) {
    const w = kit.web
    return !image.override && image.sha === w.sha && image.actualModel === w.model &&
      image.channel === w.channel && image.version === w.version ? '符合' : '模型不符'
  }
  const text = value => typeof value === 'string' && value.trim()
  if (![image.model, image.version, image.channel].every(text)) return '模型不符'
  // mivo-edit 对应 mivo/config/media-routes.json 的 edit，仅用于锁定后的补图。
  const matches = image.channel === 'mivo-edit'
    ? index > 0 && image.model === 'seedream' && image.version === '5.5'
    : image.model === kit.model && image.version === kit.version
  if (matches && kit.channels.includes(image.channel)) return '符合'
  return text(image.override?.quote) && text(image.override?.message) ? '用户改口' : '模型不符'
}

export function verify(state, image, index) {
  if (!state.kit) throw Error('请先绑定画风套装')
  if (modelCheck(state.kit, image, index) === '模型不符')
    throw Error('模型不符：核对套装通道、实际模型与版本，改口需用户原话和消息号')
  requireText(image.prompt, '提示词')
  check(state.kind, image.checks)
  if (image.anchor !== state.images[0].sha || (index && state.lock !== image.anchor))
    throw Error('锁定图不匹配')
}

export function collect(dir, state) {
  return state.labels.map((_, i) => {
    const image = state.images[i]
    if (state.candidates) {
      if (image.sha !== state.choice.picks[i] || state.lock !== state.images[0].sha ||
          state.confirmation.sha !== state.lock) throw Error('旧图选择或锁定记录不匹配')
      requireText(state.choice.reply, '挑选记录')
      requireText(state.confirmation.reply, '锁定记录')
    } else verify(state, image, i)
    const bytes = read(join(dir, image.file))
    if (hash(bytes) !== image.sha) throw Error('图片校验失败：' + image.file)
    return bytes
  })
}

// 原始网页配方内含预检。受理记录独立提供实际引擎、产物及逐图指纹。
export function webEvidence(dir, image, source) {
  const { recipe, receipt, paths } = source
  const raw = read(recipe)
  const web = JSON.parse(raw)
  const accepted = read(receipt)
  const job = JSON.parse(accepted)
  const pre = web.preflight
  if (web.schema_version !== 1 || web.channel !== 'mj-web' || web.target !== 'mj-web-9' ||
      web.version !== '9' || web.ok !== true || web.prompt !== image.prompt ||
      web.kit != null || web.card != null || web.sref != null || /--sref\b/i.test(web.prompt) ||
      pre?.ok !== true || pre.mode !== 'image' || pre.version !== 'V9' || pre.submit !== true ||
      !Array.isArray(pre.errors) || pre.errors.length)
    throw Error('网页配方或预检不匹配')
  requireText(image.model, '原模型说明')
  requireText(image.prompt, '原提示词')
  requireText(job.job, '受理任务号')
  if (job.engine != null && job.engine !== job.version) throw Error('回执引擎冲突')
  const recipeSha = hash(raw)
  if (job.accepted !== true || job.recipeSha !== recipeSha || job.sha !== image.sha ||
      hash(png(join(dir, image.file))) !== image.sha ||
      job.channel !== web.target || job.model !== 'midjourney')
    throw Error('受理回执与配方、原图或通道不匹配')

  const roles = new Set()
  const refs = web.references.flatMap(({ role, items }) => {
    if (!['style', 'edit', 'inspiration'].includes(role) || roles.has(role) ||
        !Array.isArray(items) || !items.length) throw Error('参考图用途无效')
    roles.add(role)
    const seen = new Set()
    return items.map(({ image, code }) => {
      if (code != null || !Number.isSafeInteger(image) || image < 1 || seen.has(image))
        throw Error('需要纯图片参考')
      seen.add(image)
      return { role, image }
    })
  })
  if (!roles.has('style') || !Array.isArray(paths) || paths.length !== refs.length ||
      !Array.isArray(job.references) || job.references.length !== refs.length)
    throw Error('缺少风格图或逐图受理记录')
  refs.forEach(({ role, image }, i) => {
    const ref = job.references[i]
    if (ref.role !== role || ref.image !== image || ref.sha !== hash(png(paths[i])))
      throw Error('参考图与受理记录不匹配')
  })
  const edit = roles.has('edit')
  if (web.settings?.edit_model !== (edit ? '8.2' : null) ||
      job.version !== (edit ? web.settings.edit_model : web.version))
    throw Error('实际引擎与网页配方不匹配')
  return { recipe, receipt, paths, recipeSha, receiptSha: hash(accepted), job: job.job,
    sha: image.sha, model: job.model, version: job.version, channel: job.channel }
}
