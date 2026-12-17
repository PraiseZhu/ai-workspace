// 车道暂停超时提醒（#64）：同一车道因同一提交暂停超过 30 分钟发一次 lane_pause_reminder，
// 换提交或恢复后重新计时。复用两条已有通知通道：
// 1. 飞书「Mivo」机器人私聊（与 main_ci_red 同一条）：由巡检脚本直接发给用户（feishu.to_email）；
// 2. 合并伙伴会话 + send_to_session（与 merged 通知 lead 同一条）：事件附上按 requests/*.json 解析去重后的 notifySessions，
//    伙伴按 docs/operations.md 通知用户并给队列里带 notify_session 的 lead 会话发提醒。
import { toPauseReminderText } from './feishu.mjs'
import { lookupNotifyTarget, readRequestFiles } from './merge-notify.mjs'
import { resolveSelfDeviceId } from './policy.mjs'

export const PAUSE_REMIND_MS = 30 * 60_000
export const PAUSE_REMINDER_TYPE = 'lane_pause_reminder'

// 按 docs/operations.md「合入后通知发起合并的会话」同一口径查每个等待 PR 的 notify_session：
// 读 <stateDir>/requests/*.json 按 mtime 降序（同 mtime 按文件名降序），取最新一份包含该 (repo, number) 的请求或通知登记；
// 最新一份不带 notify_session 就不回退旧文件；没有任何文件包含该 PR 时才兜底看队列条目里的 notifySession。
// 本机目标剥离本机 <deviceId>:: 前缀输出裸 sessionId，异机目标保留 <deviceId>::<sessionId>（PraiseZhu/ai-workspace#321）。
// 返回按规范化会话去重后的 [{ session, prs: [number, ...] }]，按最早出现的等待 PR 号排序。
export function lookupNotifySessions({ stateDir, repo, pending = [], selfDeviceId, env = process.env, configDir, homeDir, host } = {}) {
  const entries = readRequestFiles(stateDir)
  const effectiveSelf = selfDeviceId !== undefined ? selfDeviceId : resolveSelfDeviceId({ env, configDir, homeDir, host })
  const ordered = [...pending].sort((a, b) => a.number - b.number)
  const grouped = new Map()
  for (const item of ordered) {
    const resolved = lookupNotifyTarget({
      entries,
      repo,
      number: item.number,
      fallbackSession: item.notifySession,
      selfDeviceId: effectiveSelf,
    })
    if (!resolved) continue
    if (!grouped.has(resolved.target)) grouped.set(resolved.target, new Set())
    grouped.get(resolved.target).add(item.number)
  }
  return [...grouped.entries()].map(([session, nums]) => ({ session, prs: [...nums].sort((a, b) => a - b) }))
}

export const toPauseRoundFailure = (reminders, code) => reminders.map((ev) => ({ kind: 'pause_reminder', repo: ev.repo, to: null, status: 'failed', code }))

// onDelivered(ev)（可选）：这条提醒发出去时按事件对象回调
export async function sendPauseReminders({ reminders, sender, toEmail, footer, onDelivered }) {
  const results = []
  for (const ev of reminders) {
    const sent = await sender.send(toEmail, toPauseReminderText(ev, footer ? { footer } : undefined))
    results.push({ kind: 'pause_reminder', repo: ev.repo, to: null, ...sent })
    if (sent.status === 'sent') onDelivered?.(ev)
  }
  return results
}

export function toPauseFeishuNote(result) {
  if (result.status === 'sent') return `飞书（Mivo 机器人）已发给用户：${result.repo} 车道暂停超时。`
  return `飞书（Mivo 机器人）没发给用户：${result.repo} 车道暂停超时，原因码 ${result.code}。`
}
