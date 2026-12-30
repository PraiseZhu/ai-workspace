export function requireText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw Error('缺少' + label)
  return value.trim()
}

function list(values, label, min = 0) {
  if (!Array.isArray(values) || values.length < min) throw Error('缺少' + label)
  const names = values.map(v => requireText(v, label))
  if (new Set(names).size !== names.length) throw Error(label + '重复')
  return names.map(name => label + '·' + name)
}

const FULL_LABELS = {
  角色: ['正面全身', '侧面', '背面', '表情·正面', '表情·斜侧'],
  道具: ['主视图', '侧面', '背面', '结构'],
  场景: ['全景', '反打', '侧视', '空间关系'],
}
const ALL_FIXED_LABELS = new Set(Object.values(FULL_LABELS).flat())

export function plan({kind, outfits, details, purpose}) {
  if (typeof kind !== 'string' || !Object.hasOwn(FULL_LABELS, kind))
    throw Error('类型应为角色、道具或场景')
  if (purpose !== undefined) {
    const label = requireText(purpose, '用途标签')
    if (ALL_FIXED_LABELS.has(label) || /^(?:服装|特写)·/.test(label))
      throw Error('用途标签不能与全套标签重名：' + label)
    return [label]
  }
  const closeups = list(details, '特写')
  switch (kind) {
    case '角色':
      return [...FULL_LABELS.角色, ...list(outfits, '服装', 1), ...closeups]
    case '道具': return [...FULL_LABELS.道具, ...closeups]
    case '场景': return [...FULL_LABELS.场景, ...closeups]
  }
}

export function check(kind, checks) {
  const fields = {
    角色: ['脸', '发型', '服装', '配饰', '左右方向', '体型', '画风'],
    道具: ['形状', '结构', '左右方向', '比例', '画风'],
    场景: ['布局', '光向', '左右方向', '比例', '画风'],
  }[kind]
  const failed = fields.filter(key => checks?.[key] !== true)
  if (failed.length) throw Error('先重查或重出该张：' + failed.join('、'))
}

export function missing(state) {
  return state.labels.filter((_, i) => !state.images[i])
}
