/**
 * `_session/rewind` —— 把会话退回到某条用户消息之前，供「编辑这条消息再重发」。
 *
 * ACP 没有这个方法。生态里的既成约定来自 JetBrains AIR 扩展，**claude-agent-acp**
 * 与 **codex-acp** 实现的是同一个形状，本模块照抄：
 *
 * ```jsonc
 * // 请求
 * { "sessionId": "…", "cursorId": "before:<用户消息 id>" }
 * // 应答
 * { "rewound": true }
 * { "rewound": false, "reason": "busy" | "beforeCompaction" }
 * ```
 *
 * 客户端的用法是先 rewind、成功了再在**同一个会话**上发一个普通的
 * `session/prompt`，内容是改过的那条消息。
 *
 * **opt-in**：客户端在 `initialize` 的 `clientCapabilities._meta.jetbrains.air` 里
 * 声明 `capabilities` 含 `"sessionRewind"`，本 agent 在应答的同一位置回声它。没声明
 * 的客户端调这个方法得到 `-32601`——与另外两个适配器一致：一个没打算处理回退的
 * 客户端，不该凭一次误调就让会话历史变短。
 *
 * **错误与拒绝的分工**：
 * - `{ rewound: false, reason }` —— 请求没问题，只是此刻做不了，会话原样。
 *   `busy`：有回合在跑；`beforeCompaction`：那条消息已被压缩进摘要。
 * - `-32602` —— cursor 本身用不了：形状不对、认不出、已经被更早的回退撤掉、是回合
 *   中途 steer 进去的、或者是第一轮（它之前没有东西可留）。codeg 把这一类当作
 *   「不可用」的拒绝处理。
 *
 * 日志怎么截见 `src/session/rewind.ts`：只追加、不改写，被退掉的回合在模型那一侧
 * 由 surface 替换遮住，在 `session/load` 重放时被滤掉。**工作区里的文件不回退**，
 * 与另外两个适配器一致。
 * @module
 */

import { SessionId } from '@deepseek-ai/dsh-session'
import type { Bridge } from '../bridge.js'
import { internalError, invalidParams, methodNotFound } from '../codec/errors.js'
import { RewindPointUnresolved, rewindCursorMessageId } from '../session/rewind.js'

/** 线上的方法名，下划线前缀是 ACP 扩展方法的约定。 */
export const SESSION_REWIND_METHOD = '_session/rewind'

/** 客户端与本 agent 在 AIR 能力表里用的那个名字。 */
export const SESSION_REWIND_CAPABILITY = 'sessionRewind'

/** 解析过的回退请求。 */
export interface RewindRequest {
  readonly sessionId: string
  readonly cursorId: string
}

/** 拒绝的原因；本 agent 用得到的子集。 */
export type RewindRefusal = 'busy' | 'beforeCompaction'

/** 回退请求的应答。 */
export type RewindResponse = { rewound: true } | { rewound: false; reason: RewindRefusal }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * 客户端是否声明了 AIR 的 `sessionRewind`。
 *
 * 读的是 `clientCapabilities._meta.jetbrains.air = { version, capabilities }`。
 * `version` 要求是 ≥ 1 的数：那是这个扩展块的版本号，缺了它说明不是按这份约定写的。
 * @param meta - `clientCapabilities._meta`
 */
export function clientSupportsSessionRewind(meta: unknown): boolean {
  const air = asRecord(asRecord(asRecord(meta)?.['jetbrains'])?.['air'])
  if (air === undefined) return false
  const version = air['version']
  const capabilities = air['capabilities']
  return (
    typeof version === 'number' &&
    version >= 1 &&
    Array.isArray(capabilities) &&
    capabilities.includes(SESSION_REWIND_CAPABILITY)
  )
}

/**
 * @param params - JSON-RPC 原始参数
 * @returns 解析结果
 * @throws 形状不对时抛 `-32602`
 */
export function parseRewindRequest(params: unknown): RewindRequest {
  const record = asRecord(params)
  if (record === undefined) throw invalidParams('rewind params must be an object')
  const { sessionId, cursorId } = record
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw invalidParams('rewind params require a non-empty sessionId')
  }
  if (typeof cursorId !== 'string' || cursorId.length === 0) {
    throw invalidParams('rewind params require a non-empty cursorId')
  }
  return { sessionId, cursorId }
}

/**
 * @param bridge - 运行时
 * @param request - 解析过的回退请求
 * @returns 回退结果
 */
export function handleRewind(bridge: Bridge, request: RewindRequest): RewindResponse {
  bridge.assertOpen()
  if (!bridge.sessionRewind) {
    throw methodNotFound(
      `${SESSION_REWIND_METHOD} requires the client to declare "${SESSION_REWIND_CAPABILITY}" under clientCapabilities._meta.jetbrains.air`,
    )
  }

  const record = bridge.table.get(SessionId(request.sessionId))
  if (record === undefined) throw invalidParams(`unknown session: ${request.sessionId}`)

  // 先看忙不忙再认 cursor：回合跑着的时候日志还在长，此刻认出来的位置下一刻就可能
  // 不再是一轮的边界。命令与空闲时 steer 起的回合也占着这个槽位，同样算忙。
  if (record.inflight !== undefined) return { rewound: false, reason: 'busy' }

  if (!bridge.port.sessions.isLive(record.handle.agent)) {
    throw internalError('rewind failed: the agent was disposed outside the bridge')
  }

  try {
    const messageId = rewindCursorMessageId(request.cursorId)
    const outcome = bridge.port.sessions.rewind(record.handle.agent, messageId)
    return outcome === 'rewound' ? { rewound: true } : { rewound: false, reason: 'beforeCompaction' }
  } catch (error: unknown) {
    if (error instanceof RewindPointUnresolved) throw invalidParams(error.message)
    throw error
  }
}
