/**
 * 会话游标的两处宣告：实时（一轮开头）与重放（`session/load`）。
 *
 * 哪些用户消息有游标见 `src/session/cursors.ts`；`cursor_update` 的形状与锚的记账
 * 见 `src/mapping/cursors.ts`。只对声明了 `session.cursors` 的客户端发，由调用方判断。
 *
 * 能力：`fork` 每个游标都有（`session/fork` 的 `cursorId`）。声明了 AIR
 * `sessionRewind` 的客户端，能回退的游标再加 `rewind`——那条消息被压缩进摘要的就不加，
 * 回退到那里只会得到 `beforeCompaction`。
 * @module
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Bridge } from '../bridge.js'
import { cursorUpdate } from '../mapping/cursors.js'
import type { TurnCursor } from '../session/cursors.js'
import type { SessionRecord } from '../session/table.js'

/**
 * 实时的那一条：一轮的第一条用户消息进了日志，宣告它之前的游标。
 *
 * ACP v1 不把客户端刚发的 prompt 回显给它，客户端手上没有这条消息的 id，所以游标锚
 * 在它之前那个实体**之后**。客户端手上什么都没有（会话没重放就恢复了、或刚 fork 出来）
 * 就不宣告。
 * @param bridge - 运行时
 * @param record - 该会话
 * @param event - 刚发布的会话事件
 * @returns 要发的更新；这条事件不开一个游标时 undefined
 */
export function liveCursorUpdate(bridge: Bridge, record: SessionRecord, event: SessionEvent): SessionUpdate | undefined {
  if (event.type !== 'user/message' || event.data.source.kind !== 'user') return undefined
  const cursor = bridge.port.sessions.cursors(record.handle.agent).get(event.data.id)
  if (cursor === undefined) return undefined
  const anchor = record.cursors.anchorAfter()
  if (anchor === undefined) return undefined
  // 这一轮还开着，但等它关上就能回退；此刻来的回退请求会得到 `busy`。
  return cursorUpdate(cursor.messageId, anchor, bridge.sessionRewind && cursor.onSurface)
}

/**
 * 重放里的那一条：紧跟在那条用户消息的分片后面，锚在它之前。
 * @param bridge - 运行时
 * @param cursors - 这条会话的全部游标
 * @param event - 正在重放的事件
 * @param mapped - 这条事件映射出来的更新
 * @returns 要追加的更新；这条事件不开一个游标、或客户端没收到那条消息时 undefined
 */
export function replayCursorUpdate(
  bridge: Bridge,
  cursors: ReadonlyMap<string, TurnCursor>,
  event: SessionEvent,
  mapped: readonly SessionUpdate[],
): SessionUpdate | undefined {
  if (event.type !== 'user/message') return undefined
  const cursor = cursors.get(event.data.id)
  if (cursor === undefined) return undefined
  // 锚必须是客户端手上的实体：这条消息一个分片都没发出去（内容映射不了）就没有锚。
  const sent = mapped.some(
    (update) => update.sessionUpdate === 'user_message_chunk' && update.messageId === cursor.messageId,
  )
  if (!sent) return undefined
  // 重放时那一轮没关上，只能是进程崩在里面了：回退到那里会被拒，就不宣告 `rewind`。
  const rewind = bridge.sessionRewind && cursor.onSurface && cursor.closed
  return cursorUpdate(cursor.messageId, { type: 'user_message', messageId: cursor.messageId, position: 'before' }, rewind)
}
