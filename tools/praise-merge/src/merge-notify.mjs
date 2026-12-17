// 合入与暂停提醒的通知目标解析（PraiseZhu/ai-workspace#321）：
// 统一读取 <stateDir>/requests/*.json（按 mtime 降序、同 mtime 按文件名降序），
// 取最新一份包含该 (repo, number) 的请求或通知登记；最新一份无 notify_session 不回退旧文件。
// 若 notify_session 的 <deviceId> 等于本机 selfDeviceId，剥离本机前缀规范化为 { mode: 'local', target: bareSessionId }，
// 避免同机跨设备回环调用；异机目标保留 { mode: 'remote', target: 'deviceId::sessionId' }。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function readRequestFiles(stateDir) {
  if (!stateDir) return []
  const dir = join(stateDir, 'requests')
  if (!existsSync(dir)) return []
  const files = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const full = join(dir, name)
    try {
      files.push({ name, full, mtimeMs: statSync(full).mtimeMs })
    } catch {
      continue
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
  const parsed = []
  for (const file of files) {
    try {
      const data = JSON.parse(readFileSync(file.full, 'utf8'))
      if (data && typeof data === 'object') parsed.push(data)
    } catch {
      continue
    }
  }
  return parsed
}

export function normalizeNotifySession(raw, selfDeviceId = null) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const self = typeof selfDeviceId === 'string' && selfDeviceId.trim() ? selfDeviceId.trim() : null
  const sep = trimmed.indexOf('::')
  if (sep < 0) return { mode: 'local', target: trimmed }
  const deviceId = trimmed.slice(0, sep).trim()
  const sessionId = trimmed.slice(sep + 2).trim()
  if (!sessionId) return null
  if (!deviceId || (self && deviceId === self)) return { mode: 'local', target: sessionId }
  return { mode: 'remote', target: `${deviceId}::${sessionId}` }
}

export function lookupNotifyTarget({ stateDir, repo, number, fallbackSession = null, selfDeviceId = null, entries = null } = {}) {
  const list = Array.isArray(entries) ? entries : readRequestFiles(stateDir)
  const repoLower = String(repo ?? '').toLowerCase()
  const prNum = Number(number)
  const matched = list.find((q) => Array.isArray(q.prs) && q.prs.some((x) => String(x?.repo ?? '').toLowerCase() === repoLower && Number(x?.number) === prNum))
  const raw = matched ? matched.notify_session : fallbackSession
  return normalizeNotifySession(raw, selfDeviceId)
}

export const toMergeNotifyMessage = (repo, pr) => `praise-merge 已合并 ${repo}#${pr}`

export function toMergeDedupKey(ev) {
  const repo = String(ev?.repo ?? '').toLowerCase()
  const pr = ev?.pr ?? ''
  const sha = ev?.mergeSha || ev?.head || ''
  return `${repo}#${pr}@${sha}`
}
