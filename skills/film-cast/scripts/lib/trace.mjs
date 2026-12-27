import { VsError } from '../../../video-studio/scripts/lib/paths.mjs'
import { createHash } from 'node:crypto'
import { readFileSync, lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, inflateSync } from 'node:zlib'
import { requireText, check } from './checklist.mjs'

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
