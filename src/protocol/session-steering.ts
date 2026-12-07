/**
 * `_session/steering` —— 把一条消息引导进**正在跑的那一轮**。
 *
 * ACP 本身没有「回合进行中补一句」的方法：`session/prompt` 在本 bridge 里每会话
 * 至多一个在途（I1），第二个直接拒绝。生态里已经长出一个既成约定填这个洞，
 * **claude-agent-acp** 与 **codex-acp** 实现的是同一个形状，本模块照抄而不另立
 * 一套——多一种拼写只会让同一个客户端要为每个 agent 各写一遍。
 *
 * ```jsonc
 * // 请求
 * { "sessionId": "…", "prompt": [ContentBlock…],
 *   "_meta": { "steering": { "idleBehavior": "promptRequired" } } }  // _meta 选填
 * // 应答，三选一
 * { "outcome": "injected" }
 * { "outcome": "startedNewTurn" }
 * { "outcome": "promptRequired", "reason": "noRunningTurn" }
 * ```
 *
 * 能力位是 `initialize` 应答**顶层**的 `_meta.steering.supported = true`。
 *
 * ## 语义
 *
 * - **有在途 prompt**：消息交给上游 `agent.steer`，在跑的回合在下一个步骤边界
 *   吃进去，应答 `injected`。原来那个 `session/prompt` **不提前结算**——它本来就
 *   等 whole-agent idle（见 `session-prompt.ts`），被引导出来的那段工作跑完它才
 *   返回，stop reason 仍是它自己那一轮的。这正是客户端要的：工作还在继续时不能
 *   先收到一个 `end_turn`。
 * - **没有在途 prompt**，且客户端声明了 `idleBehavior: "promptRequired"`：什么都
 *   不做，应答 `promptRequired`，由客户端改发一个普通的 `session/prompt`。
 * - **没有在途 prompt**，客户端没声明：等同于发了一个 `session/prompt`，在它占住
 *   在途槽位之后应答 `startedNewTurn`。那一轮的 `PromptResponse` 没有人收——与
 *   另外两个适配器一致，客户端从会话更新里看它跑完。
 *
 * **取消**：`session/cancel` 走上游 `agent.cancel`，默认连同还没被吃进去的引导
 * 一起丢掉；被取消的那一轮照旧以 `cancelled` 结算。引导若还在准入图片时那一轮
 * 就没了（结束或被取消），一律应答 `promptRequired`——即使客户端没声明它——而
 * 不是替客户端另起一轮。
 *
 * **回显**：被引导的消息**不**以 `user_message_chunk` 实时回显——是客户端自己发
 * 来的，它已经画出来了（与 `session/prompt` 同一条理由）。它作为一条 `user` 来源
 * 的消息写进日志，`session/load` 重放时照常出现。
 * @module
 */

import type { ContentBlock } from '@agentclientprotocol/sdk/unstable'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Bridge } from '../bridge.js'
import { acpPromptToParts } from '../codec/prompt.js'
import { internalError, invalidParams } from '../codec/errors.js'
import type { SessionRecord } from '../session/table.js'
import { admitImages, handlePrompt, readPromptContent } from './session-prompt.js'

/** 线上的方法名，下划线前缀是 ACP 扩展方法的约定。 */
export const SESSION_STEERING_METHOD = '_session/steering'

/** 解析过的引导请求。 */
export interface SteeringRequest {
  readonly sessionId: string
  readonly prompt: ContentBlock[]
  /** 客户端声明了 `idleBehavior: "promptRequired"` */
  readonly promptRequiredWhenIdle: boolean
}

/** 引导请求的应答。 */
export type SteeringResponse =
  | { outcome: 'injected' }
  | { outcome: 'startedNewTurn' }
  | { outcome: 'promptRequired'; reason: 'noRunningTurn' }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * 校验原始入参的形状。内容块本身的校验留给 {@link readPromptContent}，与
 * `session/prompt` 同一套规则。
 *
 * `idleBehavior` **只认 `promptRequired`**，其余取值一律 `-32602`：客户端写了一个
 * 我们不认得的行为，悄悄按缺省处理会替它另起一轮，那正是它想用这个字段避免的。
 * @param params - JSON-RPC 原始参数
 * @returns 解析结果
 * @throws 形状不对时抛 `-32602`
 */
export function parseSteeringRequest(params: unknown): SteeringRequest {
  const record = asRecord(params)
  if (record === undefined) throw invalidParams('steering params must be an object')
  const { sessionId, prompt } = record
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw invalidParams('steering params require a non-empty sessionId')
  }
  if (!Array.isArray(prompt) || prompt.some((block) => asRecord(block) === undefined)) {
    throw invalidParams('steering params require a prompt array of content blocks')
  }

  const steering = asRecord(asRecord(record['_meta'])?.['steering'])
  const idleBehavior = steering?.['idleBehavior']
  if (idleBehavior !== undefined && idleBehavior !== 'promptRequired') {
    throw invalidParams(`unsupported steering idleBehavior: ${JSON.stringify(idleBehavior)}`)
  }
  return {
    sessionId,
    prompt: prompt as ContentBlock[],
    promptRequiredWhenIdle: idleBehavior === 'promptRequired',
  }
}

/**
 * 会话上没有在途 prompt 时的处理。
 *
 * 起新回合的那条路**等到槽位占住才应答**：早应答的话，客户端紧接着发的下一个
 * steer 会看到一个空闲会话、再起一轮，然后撞上 I1；而在占住之前失败的（图片
 * 准入被拒、agent 已退休）错误也能原样交给这个请求，不至于落成一行没人看的日志。
 */
function onIdle(bridge: Bridge, request: SteeringRequest): Promise<SteeringResponse> {
  if (request.promptRequiredWhenIdle) {
    return Promise.resolve({ outcome: 'promptRequired', reason: 'noRunningTurn' })
  }
  return new Promise<SteeringResponse>((resolve, reject) => {
    let armed = false
    handlePrompt(bridge, { sessionId: request.sessionId, prompt: request.prompt }, () => {
      armed = true
      resolve({ outcome: 'startedNewTurn' })
    }).then(
      () => {},
      (error: unknown) => {
        if (!armed) {
          reject(error)
          return
        }
        // 应答早已发出，这一轮的失败没有请求可以挂了；至少在 stderr 留下痕迹。
        const detail = error instanceof Error ? error.message : String(error)
        bridge.warn(`steered turn failed: ${detail}`)
      },
    )
  })
}

/**
 * @param bridge - 运行时
 * @param request - 解析过的引导请求
 * @returns 这条引导的去向
 */
export async function handleSteering(bridge: Bridge, request: SteeringRequest): Promise<SteeringResponse> {
  bridge.assertOpen()

  const record: SessionRecord | undefined = bridge.table.get(SessionId(request.sessionId))
  if (record === undefined) throw invalidParams(`unknown session: ${request.sessionId}`)

  // 先校验内容再看状态：同一条坏内容不该因为会话恰好空闲就换一种失败方式。
  const { pendingImages } = readPromptContent(request.prompt)

  if (record.inflight === undefined) return onIdle(bridge, request)

  // 与 `session/prompt` 同一条理由：已释放的 agent 会静默接受入队，然后什么都不发生。
  if (!bridge.port.sessions.isLive(record.handle.agent)) {
    throw internalError('steering was not queued: the agent was disposed outside the bridge')
  }

  const inflight = record.inflight
  const admitted = await admitImages(bridge, record, pendingImages)
  // 准入是异步的，期间那一轮可能已经结束，也可能**被用户取消了**——这里分不出是
  // 哪一种。两种情况下都不能自己起回合：取消之后 agent 又跑起来，正是用户按下
  // 取消要阻止的事。所以不论客户端有没有声明 `promptRequired`，都把内容原样退回，
  // 要不要重发由客户端决定。
  if (record.inflight !== inflight) return { outcome: 'promptRequired', reason: 'noRunningTurn' }

  const pending = bridge.port.driver.prepare(acpPromptToParts(request.prompt, admitted))
  try {
    pending.steer(record.handle.agent)
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    throw internalError(`steering was not queued: ${detail}`)
  }
  return { outcome: 'injected' }
}
