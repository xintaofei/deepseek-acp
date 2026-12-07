/**
 * `cursor_update` 的组装，与「客户端手上最后一个实体」的记账。
 *
 * 游标要锚在客户端**手上有**的实体上。重放时好办：锚在那条用户消息之前。实时就
 * 不行了：ACP v1 不把客户端刚发的 prompt 回显给它，那条用户消息客户端手上没有
 * id，于是游标锚在它**之前那个实体之后**——上一轮最后一条助手消息、思考、工具
 * 调用或压缩。claude-agent-acp 与 codex-acp 都是这么做的。
 *
 * 所以每条发给客户端的更新都要过 {@link CursorTracker.observe}（实时与重放都是），
 * 它记下客户端手上最后一个带 id 的实体。它还为每个宣告过的游标记下「游标之前是哪
 * 个实体」：回退到这个游标之后，客户端手上剩下的最后一个就是它。
 * @module
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { REWIND_CURSOR_PREFIX } from '../session/rewind.js'

/** 游标能锚的实体。 */
export type CursorEntity =
  | { readonly type: 'user_message' | 'agent_message' | 'agent_thought'; readonly messageId: string }
  | { readonly type: 'tool_call'; readonly toolCallId: string }
  | { readonly type: 'compaction'; readonly compactionId: string }

/** 游标在实体的哪一边。 */
export type CursorAnchor = CursorEntity & { readonly position: 'before' | 'after' }

/** 一条用户消息之前那个游标的 id。 */
export function cursorIdOf(messageId: string): string {
  return `${REWIND_CURSOR_PREFIX}${messageId}`
}

/**
 * 一条 `cursor_update`。
 * @param messageId - 游标之后那条用户消息的 id
 * @param anchor - 游标锚在哪
 * @param rewind - 是否同时宣告 `_session/rewind` 能在这里动手
 */
export function cursorUpdate(messageId: string, anchor: CursorAnchor, rewind: boolean): SessionUpdate {
  return {
    sessionUpdate: 'cursor_update',
    cursorId: cursorIdOf(messageId),
    capabilities: rewind ? { fork: {}, rewind: {} } : { fork: {} },
    anchor,
  } as SessionUpdate
}

/** 一条更新带出来的实体；不带 id 的不算——客户端没法拿它定位。 */
function entityOf(update: SessionUpdate): CursorEntity | undefined {
  switch (update.sessionUpdate) {
    case 'user_message_chunk':
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const messageId = update.messageId
      if (typeof messageId !== 'string' || messageId.length === 0) return undefined
      const type =
        update.sessionUpdate === 'user_message_chunk'
          ? 'user_message'
          : update.sessionUpdate === 'agent_message_chunk'
            ? 'agent_message'
            : 'agent_thought'
      return { type, messageId }
    }
    case 'tool_call':
      return { type: 'tool_call', toolCallId: update.toolCallId }
    case 'compaction_update':
      return { type: 'compaction', compactionId: (update as { compactionId: string }).compactionId }
    default:
      return undefined
  }
}

function sameEntity(a: CursorEntity | undefined, b: CursorEntity): boolean {
  if (a === undefined || a.type !== b.type) return false
  if (a.type === 'tool_call') return a.toolCallId === (b as { toolCallId: string }).toolCallId
  if (a.type === 'compaction') return a.compactionId === (b as { compactionId: string }).compactionId
  return a.messageId === (b as { messageId: string }).messageId
}

/** 一条会话、一条连接的游标记账。 */
export class CursorTracker {
  #last: CursorEntity | undefined
  /** 用户消息 id → 它之前客户端手上的最后一个实体 */
  readonly #beforeUser = new Map<string, CursorEntity | undefined>()
  /** 游标 id → 游标之前客户端手上的最后一个实体；按宣告顺序 */
  readonly #beforeCursor = new Map<string, CursorEntity | undefined>()

  /** 记一条发给客户端的更新。 */
  observe(update: SessionUpdate): void {
    if (update.sessionUpdate === 'cursor_update') {
      this.#recordCursor(update as { cursorId: string; anchor?: CursorAnchor | null })
      return
    }
    const entity = entityOf(update)
    if (entity === undefined || sameEntity(this.#last, entity)) return
    if (entity.type === 'user_message') this.#beforeUser.set(entity.messageId, this.#last)
    this.#last = entity
  }

  /** 实时游标的锚：客户端手上最后一个实体之后；手上什么都没有时 undefined（不宣告）。 */
  anchorAfter(): CursorAnchor | undefined {
    return this.#last === undefined ? undefined : { ...this.#last, position: 'after' }
  }

  /**
   * 会话退回到 `cursorId`：客户端丢掉了那里往后的实体，手上最后一个就是游标之前那个；
   * 没有记录（比如会话没重放就恢复了）就当手上什么都没有，下一个 prompt 不宣告游标。
   * 那里往后的游标也作废。
   */
  rewound(cursorId: string): void {
    this.#last = this.#beforeCursor.get(cursorId)
    if (!this.#beforeCursor.has(cursorId)) return
    let cut = false
    for (const id of [...this.#beforeCursor.keys()]) {
      cut ||= id === cursorId
      if (cut) this.#beforeCursor.delete(id)
    }
  }

  #recordCursor(update: { cursorId: string; anchor?: CursorAnchor | null }): void {
    const anchor = update.anchor
    // 锚只在第一次宣告时给，之后不变；补发的更新不动记录。
    if (anchor === undefined || anchor === null || this.#beforeCursor.has(update.cursorId)) return
    const { position, ...entity } = anchor
    // 锚在某实体之后：游标之前就是它。锚在一条用户消息之前：游标之前是那条消息之前的那个。
    const before =
      position === 'after'
        ? (entity as CursorEntity)
        : entity.type === 'user_message'
          ? this.#beforeUser.get(entity.messageId)
          : undefined
    this.#beforeCursor.set(update.cursorId, before)
  }
}
