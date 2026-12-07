/**
 * 预测下一条输入（prompt suggestions）：一轮正常答完，再问模型一句「用户接下来最可能说什么」，
 * 把答案放进客户端空着的输入框里当灰字提示。用户可以接受、改、或者不理，不会自动发送。
 *
 * 两种形状，按客户端认得的发：
 * - `prompt_suggestions_update`（ACP unstable）：客户端声明了 `session.promptSuggestions`。
 *   `{ suggestions: [{ prompt: [{ type: "text", text }] }] }`，空列表撤回。
 * - `session_info_update._meta.promptSuggestions`：JetBrains AIR，在 ACP 有这条更新之前就从
 *   这里读。`{ suggestions: [{ text }] }`，空列表撤回。键不带厂商前缀、不在 `jetbrains.air`
 *   底下——claude-agent-acp 与 codex-acp 都是这么放的。
 *
 * 规则（与两个参考实现一致）：
 * - 只在一轮**正常结束**后预测：出错、取消、被截断、拒答、plan mode 都不预测，命令也不预测；
 * - 新的 prompt（包括命令）先撤回手上的预测；回退成功也撤回——预测的是被退掉的那几轮；
 * - 新的一次预测作废还在跑的旧的；没变的值不重发；
 * - 不进会话日志，重放时也不发（ACP：预测不是会话历史的一部分）。
 *
 * 每一轮多一次模型调用，所以可以关：`DEEPSEEK_ACP_PROMPT_SUGGESTIONS=false`。取样照抄主请求的
 * 前缀，缓存命中，多花的只是一句指令和一行回答（见 `SamplePlane`）。
 * @module
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { Bridge } from '../bridge.js'
import type { AgentHandle } from '../port/types.js'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** 关掉预测的环境变量：值是 `false`（不分大小写）时关。 */
export const PROMPT_SUGGESTIONS_ENV = 'DEEPSEEK_ACP_PROMPT_SUGGESTIONS'

/**
 * 读环境变量：默认开，只有明确写 `false` 才关。
 * @param env - 进程环境
 */
export function promptSuggestionsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env[PROMPT_SUGGESTIONS_ENV]?.trim().toLowerCase() !== 'false'
}

/** AIR 形状所在的 `_meta` 键。 */
export const PROMPT_SUGGESTIONS_META_KEY = 'promptSuggestions'

/** 预测最长多少个字符；更长的不像一条随手打的消息，不要。 */
export const MAX_SUGGESTION_LENGTH = 240

const SUGGESTION_SCHEMA = {
  type: 'object',
  properties: { suggestion: { type: ['string', 'null'] } },
  required: ['suggestion'],
  additionalProperties: false,
}

/** 接在对话后面的那条指令。措辞照 codex-acp，多一句「用用户的语言」。 */
export const SUGGESTION_INSTRUCTION =
  'This is an app-generated request for a suggested next user message. The user did not write this message.\n\n' +
  "Your suggestion will appear in the user's empty message composer. They can accept it, edit it, or ignore it; it will not be sent automatically.\n\n" +
  'Predict the single message this user is most likely to type next from the visible conversation. Use the whole conversation to understand their current intent and the latest exchange. Choose the action and specific object that best continue that intent, rather than a generally useful follow-up. Express its core naturally in the user\'s voice and in the language the user writes in, keeping the requirements needed to retain its meaning. Choose the strongest grounded move even if several continuations are possible; uncertainty about exact wording or incidental details is not a reason to return null. Use null only when the conversation offers no grounded next move at all.\n\n' +
  `Set suggestion to exactly one natural user message, one line, at most ${MAX_SUGGESTION_LENGTH} characters, or null. No alternatives or explanation. Do not call any tool.\n\n` +
  'Return only JSON matching this schema: ' +
  JSON.stringify(SUGGESTION_SCHEMA)

/**
 * 从模型的回答里取出预测。容忍外面包了一层 Markdown 代码块；取不出、是 null、空白、
 * 多行压成一行后仍超长，都当没有预测。
 * @param raw - 模型回答的正文
 */
export function parseSuggestion(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const text = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/u, '$1')
  let value: unknown
  try {
    value = (JSON.parse(text) as { suggestion?: unknown } | null)?.suggestion
  } catch {
    return null
  }
  if (typeof value !== 'string') return null
  const line = value.replace(/\s+/gu, ' ').trim()
  if (line.length === 0 || line.length > MAX_SUGGESTION_LENGTH) return null
  return line
}

/** `prompt_suggestions_update`；null 发空列表，撤回。 */
export function promptSuggestionsUpdate(text: string | null): SessionUpdate {
  return {
    sessionUpdate: 'prompt_suggestions_update',
    suggestions: text === null ? [] : [{ prompt: [{ type: 'text', text }] }],
  } as SessionUpdate
}

/** AIR 的 `session_info_update`；null 发空列表，撤回。 */
export function promptSuggestionsMetaUpdate(text: string | null): SessionUpdate {
  return {
    sessionUpdate: 'session_info_update',
    _meta: { [PROMPT_SUGGESTIONS_META_KEY]: { suggestions: text === null ? [] : [{ text }] } },
  }
}

/** 客户端收哪几种形状。 */
export interface SuggestionForms {
  /** `prompt_suggestions_update`：声明了 `session.promptSuggestions` */
  readonly update: boolean
  /** `session_info_update._meta.promptSuggestions`：AIR 客户端 */
  readonly meta: boolean
}

/** 一种形状在客户端手上的预测。 */
class Lane {
  /** 最后发出去的值；null 是撤回过；undefined 是还没发过（会话开始时客户端手上是空的） */
  #published: string | null | undefined
  readonly #form: (text: string | null) => SessionUpdate

  constructor(form: (text: string | null) => SessionUpdate) {
    this.#form = form
  }

  /** 要发的更新；值没变时 undefined。 */
  publish(text: string | null): SessionUpdate | undefined {
    if ((this.#published ?? null) === text) return undefined
    this.#published = text
    return this.#form(text)
  }
}

/** 一条会话的预测。 */
export class PromptSuggestions {
  readonly #lanes: Lane[]
  readonly #sample: (signal: AbortSignal) => Promise<string | undefined>
  readonly #send: (update: SessionUpdate) => void
  readonly #warn: (message: string) => void
  #generation = 0
  #controller: AbortController | undefined

  /**
   * @param forms - 客户端收的形状；至少一种
   * @param sample - 取一次样，返回模型回答的正文
   * @param send - 发一条更新给客户端
   * @param warn - 取样失败时记一行
   */
  constructor(
    forms: SuggestionForms,
    sample: (signal: AbortSignal) => Promise<string | undefined>,
    send: (update: SessionUpdate) => void,
    warn: (message: string) => void,
  ) {
    this.#lanes = [
      ...(forms.update ? [new Lane(promptSuggestionsUpdate)] : []),
      ...(forms.meta ? [new Lane(promptSuggestionsMetaUpdate)] : []),
    ]
    this.#sample = sample
    this.#send = send
    this.#warn = warn
  }

  /**
   * 一轮正常答完：预测下一条输入。不等结果。
   *
   * 取样推到下一个宏任务才开始：这一轮的 `session/prompt` 应答要先写出去，预测排在它后面
   * ——应答之前到的预测会被客户端当成这一轮还在进行时的更新。作废照样立即生效。
   */
  turnCompleted(): void {
    const generation = this.#invalidate()
    setTimeout(() => {
      if (generation !== this.#generation) return
      const controller = new AbortController()
      this.#controller = controller
      this.#sample(controller.signal).then(
        (raw) => {
          if (generation !== this.#generation) return
          this.#controller = undefined
          this.#publish(parseSuggestion(raw))
        },
        (error: unknown) => {
          if (generation !== this.#generation) return
          this.#controller = undefined
          const detail = error instanceof Error ? error.message : String(error)
          this.#warn(`prompt suggestion failed: ${detail}`)
        },
      )
    }, 0)
  }

  /** 撤回客户端手上的预测，并作废还在跑的那次。手上没有时什么都不发。 */
  clear(): void {
    this.#invalidate()
    this.#publish(null)
  }

  /** 会话关了：作废还在跑的那次，什么都不发。 */
  dispose(): void {
    this.#invalidate()
  }

  #invalidate(): number {
    this.#controller?.abort(new Error('prompt suggestion superseded'))
    this.#controller = undefined
    return ++this.#generation
  }

  #publish(text: string | null): void {
    for (const lane of this.#lanes) {
      const update = lane.publish(text)
      if (update !== undefined) this.#send(update)
    }
  }
}

/**
 * 给一条会话配预测；功能关着、客户端哪种形状都不收、或组合不能取样时 undefined。
 * @param bridge - 运行时
 * @param sessionId - 会话 id
 * @param handle - 会话的 agent 句柄
 */
export function promptSuggestionsFor(
  bridge: Bridge,
  sessionId: SessionId,
  handle: AgentHandle,
): PromptSuggestions | undefined {
  const sampler = bridge.port.sampler
  const forms: SuggestionForms = { update: bridge.promptSuggestions, meta: bridge.airClient }
  if (bridge.config.promptSuggestions === false || sampler === undefined || (!forms.update && !forms.meta)) {
    return undefined
  }
  return new PromptSuggestions(
    forms,
    (signal) => sampler.sample(handle.agent, SUGGESTION_INSTRUCTION, signal),
    (update) => {
      bridge.notify(sessionId, update)
    },
    bridge.warn,
  )
}
