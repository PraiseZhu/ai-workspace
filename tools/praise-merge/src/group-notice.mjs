// Cindy 群播报（2026-12-10 用户定：所有人都要看的信息发 Cindy 群，个人的事发个人飞书）。
// 发群的事件：main_ci_red 和车道因 main 检查没全绿暂停后的 lane_resumed。
// integration_ci_red 仍走飞书私聊（分支负责人加弄红它的人），不在这里。
// 脚本模式的 Cindy 任务自己发不了群消息：这里只生成群播报（正文、目标群、幂等键、要 @ 的人），
// 由 scripts/cindy-tick.mjs 写进给伙伴的消息，伙伴按 docs/operations.md 调 cindy_helper 的 send_group_message 发。
import { isBotLogin, toDistinctLogins } from './roster.mjs'

export const MAIN_RED_TYPE = 'main_ci_red'
export const RESUMED_TYPE = 'lane_resumed'
function causeText({ repo, cause }) {
  if (!cause) return '是哪个 PR 引起的还没查到。'
  const author = cause.author && !isBotLogin(cause.author) ? cause.author : null
  if (cause.pr == null) {
    const push = author ? ` ${author} 直接推送的一次提交` : '一次直接推送'
    const detail = cause.certain ? `是${push}之后红的` : `最早是在${push}之后发现的，不一定是它引起的`
    return `${detail}${author ? '，麻烦看一下' : ''}。`
  }
  const detail = cause.certain ? `是 #${cause.pr} 合进去之后红的` : `最早是在 #${cause.pr} 合进去之后发现的，不一定是它引起的`
  const ask = author ? `，麻烦 ${author} ${cause.certain ? '看一下' : '先看一眼'}` : ''
  return `${detail}${ask}：https://github.com/${repo}/pull/${cause.pr}`
}

const KEY_MAX = 160

// 恢复要发群的条件：之前的暂停原因是 main 的检查没全绿（main_ci_not_success / main_checks_not_green），
// 且这次暂停期间发过群告警（main_ci_red，见 src/lanes/mivo.mjs 的 alerted），避免正常合入跑绿 CI 刷屏
export const isMainResume = (ev) => ev?.type === RESUMED_TYPE && ev?.alerted === true && /^main_(ci_not_success|checks_not_green):/.test(String(ev.reason ?? ''))

// 要发群的事件（配了 cindy_group 时）
export const isGroupEvent = (ev) => ev?.type === MAIN_RED_TYPE || isMainResume(ev)

// 幂等键只允许 [a-zA-Z0-9_.:-]，长度 8 到 160：其余字符（含 /）换成 .，超长截断
export const toIdempotencyKey = (...parts) => `pm.${parts.join('.')}`.replace(/[^a-zA-Z0-9_.:-]/g, '.').slice(0, KEY_MAX)

// main 变红 @ 弄红它的 PR 作者（机器人账号跳过）；对得上 mentions 的进 actorIds，对不上的进 missed
function toMentions(ev, mentions) {
  const mentionActorIds = []
  const missed = []
  for (const login of toDistinctLogins([ev.cause?.author])) {
    if (isBotLogin(login)) continue
    const actorId = mentions[login.toLowerCase()]
    if (!actorId) missed.push(login)
    else if (!mentionActorIds.includes(actorId)) mentionActorIds.push(actorId)
  }
  return { mentionActorIds, missed }
}

/**
 * 事件 → 群播报 { kind, groupId, idempotencyKey, mentionActorIds, missed, text }。
 * cfg 是 toCindyGroupConfig 的返回值。同一事件每次生成的幂等键必须相同，伙伴重试时才不会发重。
 */
export function toGroupBroadcast(ev, cfg) {
  if (!isGroupEvent(ev)) return null
  const name = `Mivo 插件（${ev.repo.split('/').at(-1)}）`
  const base = { groupId: cfg.groupId, mentionActorIds: [], missed: [] }
  if (ev.type === MAIN_RED_TYPE) {
    return {
      ...base,
      ...toMentions(ev, cfg.mentions),
      kind: 'main_ci_red',
      idempotencyKey: toIdempotencyKey('main-red', ev.repo, String(ev.head ?? '').slice(0, 12)),
      text: [
        `🔴 ${name}的 main 红了，先别往里合 PR。`,
        causeText(ev),
        '这会儿从 main 拉代码，也可能碰到同样的问题。',
        `哪里没过：${ev.runUrl || `https://github.com/${ev.repo}/actions?query=branch%3Amain`}`,
        '原因查清后会在这条下面补充，恢复了再说一声。',
      ].join('\n'),
    }
  }
  // 缺少开始时间的旧事件也要保证重试时键不变。
  return {
    ...base,
    kind: 'lane_resumed',
    idempotencyKey: toIdempotencyKey('resumed', ev.repo, ev.since ?? 'legacy'),
    text: `🟢 ${name}的 main 恢复了，可以照常合 PR。`,
  }
}

// 给伙伴的格式固定段，方便 AI 照抄。正文放在 ~~~text 围栏里原样给出
export function toGroupSection(b, groupName = null) {
  return [
    `【群播报】发到 Cindy 群「${groupName || 'Mivo插件开发'}」`,
    `group_id: ${b.groupId}`,
    `idempotency_key: ${b.idempotencyKey}`,
    `mention_actor_ids: ${JSON.stringify(b.mentionActorIds)}`,
    ...(b.missed.length ? [`没 @ 到：${b.missed.map((login) => `@${login}`).join('、')}（群成员表里没有）`] : []),
    '正文：',
    '~~~text',
    b.text,
    '~~~',
  ].join('\n')
}
