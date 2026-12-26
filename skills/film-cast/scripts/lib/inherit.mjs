import { readFileSync } from 'node:fs'
import { checkedFile } from '../../../video-studio/scripts/lib/assets.mjs'
import { listIntents } from '../../../video-studio/scripts/lib/intent.mjs'
import { sha256File } from '../../../video-studio/scripts/lib/film.mjs'
import { requireText } from './checklist.mjs'

export function inherit(film, ids = []) {
  if (!Array.isArray(ids)) throw Error('inherit 需要意图编号数组')
  if (!ids.length) return null
  const selected = new Set(ids.map(id => requireText(id, '意图编号')))
  const wanted = new Set(selected)
  if (wanted.size !== ids.length) throw Error('沿用编号重复')
  requireText(film, '片子目录 film')
  let path
  let history
  try {
    path = checkedFile(film, 'intent/ledger.jsonl')
    history = readFileSync(path, 'utf8')
  } catch {
    throw Error('不能当已定事项：' + [...selected].join('、') + ' 意图清单缺失或不可读')
  }
  const items = listIntents(film)
  // listIntents 核对哈希链并折叠历史，旧答复的消息号仍不能用于新稿。
  if (history !== readFileSync(path, 'utf8')) throw Error('意图清单已变化，请重新开组')
  const settled = []
  const pending = []
  const errors = []
  for (const item of items) {
    const { id, answer } = item
    if (!wanted.has(id)) {
      if (answer?.status !== '用户不要了') pending.push(id)
      continue
    }
    wanted.delete(id)
    let reason
    if (!answer) reason = '未答复'
    else if (answer.status === '已做') {
      try {
        if (sha256File(checkedFile(film, answer.evidence)) !== answer.sha256) reason = '证据不符'
      } catch { reason = '证据不可读' }
    } else if (answer.status === '用户改了') {
      requireText(answer.quote, id + ' 改口原话')
      requireText(answer.message, id + ' 改口消息号')
    } else reason = answer.status === '用户不要了' ? answer.status : '无效答复'
    if (reason) errors.push(id + ' ' + reason)
    else settled.push(item)
  }
  for (const id of wanted) errors.push(id + ' 未登记')
  if (errors.length) throw Error('不能当已定事项：' + errors.join('、'))
  const oldMessages = new Set()
  for (const line of history.trimEnd().split('\n')) {
    const { id, message } = JSON.parse(line)
    if (selected.has(id) && message) oldMessages.add(message.trim())
  }
  return { settled, pending, oldMessages: [...oldMessages] }
}

export function question(state, id) {
  id = requireText(id, '问题的意图编号')
  const item = state.settled.find(entry => entry.id === id)
  if (item) {
    const source = item.answer.status === '用户改了' ? item.answer : item
    throw Error('不可重问已定事项 intent/ledger.jsonl ' + id + '（' + source.message + '）' + source.quote)
  }
  if (!state.pending.includes(id)) throw Error(id + ' 不在待定事项中')
  return id
}
