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

export function plan({kind, outfits, details}) {
  const closeups = list(details, '特写')
  switch (kind) {
    case '角色':
      return ['正面全身', '侧面', '背面', '表情·正面', '表情·斜侧',
        ...list(outfits, '服装', 1), ...closeups]
    case '道具': return ['主视图', '侧面', '背面', '结构', ...closeups]
    case '场景': return ['全景', '反打', '侧视', '空间关系', ...closeups]
    default: throw Error('类型应为角色、道具或场景')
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
