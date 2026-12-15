/**
 * 会话游标（ACP unstable 的 session cursors RFD）：会话里某个方法能在那里动手的位置。
 *
 * 本 agent 只宣告一种：**某一轮第一条用户消息之前**。`session/fork` 带着它的
 * `cursorId` 复制那一轮之前的历史；`_session/rewind`（见 `./rewind.ts`）也认它，
 * 对所有客户端开放。只有声明了 AIR `sessionRewind` 的客户端，游标的能力表上才写出
 * `rewind`（那个键不在标准游标 schema 里）。
 *
 * `cursorId` 是 `before:<用户消息 id>`，id 是日志里那条 `user/message` 的持久 id
 * ——实时、每次重放、重启之后都一样，本 agent 不必另存游标。
 *
 * 这几种消息**没有**游标，与 claude-agent-acp / codex-acp 一致：
 * - 第一轮的：它之前什么都没有；
 * - 回合中途 steer 进去的：退到半轮中间，那一轮的前半段归谁说不清；
 * - 命令起的回合（`/plan` 之类）：那一轮没有用户消息；
 * - 已经被回退掉的回合里的。
 * @module
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** 一条用户消息之前的那个游标。 */
export interface TurnCursor {
  /** 那条用户消息的 id */
  readonly messageId: string
  /** 那条用户消息的 seq */
  readonly seq: number
  /** 它所在那一轮的 `turn/start` 的 seq：fork 与回退都截在这里之前 */
  readonly cutSeq: number
  /** 它还在模型看得见的 surface 上（没被压缩进摘要）——回退只能退到这样的位置 */
  readonly onSurface: boolean
  /** 它所在那一轮已经关上 */
  readonly closed: boolean
}

/**
 * 一段日志里全部的游标，按出现顺序。
 * @param visible - 客户端看得见的那些事件（已滤掉被回退掉的），按 seq 升序
 * @param surfaceNodes - 当前 surface 节点
 * @returns 用户消息 id → 游标
 */
export function turnCursors(
  visible: readonly SessionEvent[],
  surfaceNodes: readonly number[],
): ReadonlyMap<string, TurnCursor> {
  const surface = new Set(surfaceNodes)
  const cursors = new Map<string, TurnCursor>()
  // 这一轮之前有没有一个关上的回合：有才轮得到游标。
  let closedBefore = false
  let turnStart: number | undefined
  let turnEligible = false
  let userSeen = false
  let open: string | undefined
  for (const event of visible) {
    switch (event.type) {
      case 'turn/start':
        turnStart = event.seq
        turnEligible = closedBefore
        userSeen = false
        open = undefined
        break
      case 'turn/end':
        closedBefore = true
        turnStart = undefined
        if (open !== undefined) {
          const cursor = cursors.get(open)
          if (cursor !== undefined) cursors.set(open, { ...cursor, closed: true })
        }
        open = undefined
        break
      case 'user/message':
        if (event.data.source.kind !== 'user') break
        if (turnStart !== undefined && turnEligible && !userSeen) {
          cursors.set(event.data.id, {
            messageId: event.data.id,
            seq: event.seq,
            cutSeq: turnStart,
            onSurface: surface.has(event.seq),
            closed: false,
          })
          open = event.data.id
        }
        userSeen = true
        break
      default:
        break
    }
  }
  return cursors
}
