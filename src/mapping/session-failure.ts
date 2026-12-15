/**
 * 警告与错误的结构化呈现：标准的 `notice` 与 AIR 的 `sessionFailure`。
 *
 * 之前重试提示、拒答说明都是写进助手消息正文的一行字，失败的 prompt 是一个
 * JSON-RPC 错误。认得下面两种通道的客户端，现在拿到的是它们自己的形状：
 *
 * - **`notice`**（ACP RFD，客户端声明 `clientCapabilities.session.notices`）：一条
 *   「发了就算」的提示，带严重级别。规范明说它是**实时事件、不是会话历史**，所以
 *   只在实时发，重放时不补。用于重试这类过眼即逝的事。
 * - **`sessionFailure`**（AIR 扩展）：转录里一条**持久**的记录，按 `id` 原地更新——
 *   同一个 `id`、更高的 `revision` 覆盖原来那条，不新增一行。附带客户端可以直接
 *   做的恢复动作（重试 / 登录 / 新会话）。它是日志的投影，重放时照样出现。
 *
 * 两者都不认得的客户端，行为与之前一字不差。
 *
 * ## 一次事故的身份
 *
 * 与 codex-acp 一致：同一步里的重试是**一次**事故，逐次升 `revision`；重试用尽、
 * 这一轮最终失败时，同一个 `id` 再升一次，从「警告：正在重试」原地变成「错误」。
 * 重试成功（那一步有了助手消息）之后事故就结束了，此后再失败是新的一次，换新 `id`
 * ——否则一条早已过去的「重试中」会被改写成后来那个错误，位置也不对。
 * @module
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-llm-retry'
import { airMeta } from '../protocol/air.js'
import { REFUSAL_ADVICE, refusalExplanation } from './refusal-notice.js'
import { retryNoticeParts } from './retry-notice.js'

/** AIR 定义的大类，供客户端选图标与配色。 */
export type FailureCategory = 'connection' | 'access' | 'limit' | 'request' | 'service' | 'unknown'

/** AIR 第 1 版的恢复动作。客户端会滤掉它做不了的，并且不从大类去推断动作。 */
export type FailureAction = 'retry' | 'login' | 'new_session'

/** 一条 `sessionFailure` 记录。 */
export interface SessionFailureRecord {
  readonly id: string
  readonly revision: number
  readonly category: FailureCategory
  readonly severity: 'warning' | 'error'
  readonly title: string
  readonly details?: string
  readonly actions: readonly FailureAction[]
}

/** 标题的上限；超出的部分挪到 `details`（与 codex-acp 同一个数）。 */
const MAX_TITLE_LENGTH = 240

/**
 * 上游失败码 → 大类与动作。
 *
 * 对照 codex-acp 的表：连不上的给「重试」与「新会话」，限流只给「重试」，额度用尽
 * 什么都不给（重试只会再失败一次，而且计费），上下文超窗给「新会话」，请求本身不对
 * 的什么都不给。凭据问题给「登录」：本 agent 有终端登录这条路。
 */
const POLICIES: Readonly<Record<string, { category: FailureCategory; actions: readonly FailureAction[] }>> = {
  TRANSPORT: { category: 'connection', actions: ['retry', 'new_session'] },
  TIMEOUT: { category: 'connection', actions: ['retry', 'new_session'] },
  STREAM_CLOSED: { category: 'connection', actions: ['retry', 'new_session'] },
  RATE_LIMIT: { category: 'limit', actions: ['retry'] },
  QUOTA: { category: 'limit', actions: [] },
  ACCOUNT_QUOTA: { category: 'limit', actions: [] },
  CONTEXT_WINDOW_EXCEEDED: { category: 'limit', actions: ['new_session'] },
  AUTH: { category: 'access', actions: ['login'] },
  MISSING_CREDENTIAL: { category: 'access', actions: ['login'] },
  INVALID_CREDENTIAL: { category: 'access', actions: ['login'] },
  ACCOUNT_SIGN_IN_REQUIRED: { category: 'access', actions: ['login'] },
  ACCOUNT_TOKEN_INVALID: { category: 'access', actions: ['login'] },
  CONTENT_REFUSED: { category: 'request', actions: ['new_session'] },
  INVALID_REQUEST: { category: 'request', actions: [] },
  UNSUPPORTED_CONTENT: { category: 'request', actions: [] },
  UNSUPPORTED_OPTION: { category: 'request', actions: [] },
  UNSUPPORTED_REASONING_EFFORT: { category: 'request', actions: [] },
  MODEL_UNSUPPORTED: { category: 'request', actions: [] },
  UNKNOWN_MODEL: { category: 'request', actions: [] },
  SERVER: { category: 'service', actions: ['retry'] },
  EMPTY_RESPONSE: { category: 'service', actions: ['retry'] },
  MALFORMED_RESPONSE: { category: 'service', actions: ['retry'] },
  INVALID_RESPONSE: { category: 'service', actions: ['retry'] },
}

function policyOf(code: string | undefined): { category: FailureCategory; actions: readonly FailureAction[] } {
  // 只认表里自己的键：provider 的失败码是外来字符串，`constructor` 之类会从原型链上
  // 摸出一个函数来。
  const known = code !== undefined && Object.hasOwn(POLICIES, code) ? POLICIES[code] : undefined
  return known ?? { category: 'service', actions: ['retry'] }
}

/** 标题过长时挪进 `details`，保证标题本身能独立成句。 */
function titled(title: string, details: string | undefined): { title: string; details?: string } {
  const trimmed = title.trim()
  if (trimmed.length <= MAX_TITLE_LENGTH) return details === undefined ? { title: trimmed } : { title: trimmed, details }
  const head = `${trimmed.slice(0, MAX_TITLE_LENGTH - 1)}…`
  return { title: head, details: details === undefined ? trimmed : `${trimmed}\n\n${details}` }
}

/**
 * 失败的 `session/prompt` 应答所带的 JSON-RPC 错误 `data`（0.15.0 起）。
 *
 * 不认得 AIR `sessionFailure` 的客户端拿到的失败一直是一个 JSON-RPC 错误，之前只有
 * 一句 `turn failed: …`，客户端要分辨「额度用完」「要重新登录」「请求不对」只能去
 * 猜文字。这里把与 `sessionFailure` 记录同一张表算出的事实放进标准的 `data` 字段：
 *
 * ```jsonc
 * { "failure": { "code": "ACCOUNT_QUOTA", "category": "limit", "actions": [] } }
 * ```
 *
 * - `code`：上游失败码原样（`QUOTA` / `ACCOUNT_QUOTA` / `RATE_LIMIT` / `AUTH` /
 *   `CONTEXT_WINDOW_EXCEEDED` …）；上游没给时缺席。
 * - `category` 与 `actions`：与 {@link SessionFailureRecord} 同义。
 *
 * 错误码与 `message` 都不变，只多了 `data`：不读它的客户端行为一字不差。
 * @param error - 失败原因（`turn/end` 上的那个，或 `agent/error` 抛出的异常）
 * @returns 错误的 `data`
 */
export function failureErrorData(error: unknown): { failure: { code?: string; category: FailureCategory; actions: FailureAction[] } } {
  const raw = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  const code = typeof raw === 'string' && raw !== '' ? raw : undefined
  const policy = policyOf(code)
  return {
    failure: { ...(code === undefined ? {} : { code }), category: policy.category, actions: [...policy.actions] },
  }
}

/** 包成 `session_info_update`：AIR 把记录放在它的 `_meta` 里。 */
export function sessionFailureUpdate(record: SessionFailureRecord): SessionUpdate {
  return { sessionUpdate: 'session_info_update', _meta: airMeta({ sessionFailure: record }) }
}

/** 包成 `PromptResponse._meta`：这一轮以失败结束时记录随应答走（ACP v1）。 */
export function sessionFailureMeta(record: SessionFailureRecord): Record<string, unknown> {
  return airMeta({ sessionFailure: record })
}

/**
 * 一个会话的事故簿：给 `sessionFailure` 记录分配 `id` 与 `revision`。
 *
 * **按会话一份**，实时与重放各用各的：重放从头折一遍日志，得到的 `id` 与
 * `revision` 与当时实时发出去的相同——两者都只由日志内容决定。
 */
export class FailureTracker {
  /** 正在进行的那次重试事故；那一步有了助手消息就结束。 */
  #active: { turn: number; step: number; id: string; revision: number } | undefined
  /** 最近一次最终失败的记录，按回合；结算要把映射层发出去的那条原样放进应答。 */
  #terminal: { turn: number; record: SessionFailureRecord } | undefined

  /**
   * 映射层为这一轮发出的最终失败记录。
   * @param turn - 失败的回合
   * @returns 那条记录；这一轮没有失败过时 undefined
   */
  terminalOf(turn: number): SessionFailureRecord | undefined {
    return this.#terminal?.turn === turn ? this.#terminal.record : undefined
  }

  /**
   * 跟着日志走，维护事故的起止。映射层对每条事件都调一次。
   * @param event - 会话事件
   */
  observe(event: SessionEvent): void {
    if (event.type !== 'assistant/message') return
    const active = this.#active
    if (active !== undefined && active.turn === event.data.turn && active.step === event.data.step) {
      this.#active = undefined
    }
  }

  /** 一次重试：同一步里的重试共用一个事故，逐次升 revision。 */
  retry(event: Extract<SessionEvent, { type: 'llm/retry' }>): SessionFailureRecord {
    const { turn, step, failure } = event.data
    const active = this.#active
    const same = active !== undefined && active.turn === turn && active.step === step
    const id = same ? active.id : `${turn}:${step}:error`
    const revision = same ? active.revision + 1 : 1
    this.#active = { turn, step, id, revision }
    const parts = retryNoticeParts(event.data)
    // 服务端给的原始错误文本放在 details：标题只说用户用得上的，排查要看原文。
    const cause = failure.message.trim()
    return {
      id,
      revision,
      category: policyOf(failure.code).category,
      severity: 'warning',
      ...titled(`${parts.title}。${parts.description}`, cause === '' ? undefined : cause),
      actions: [],
    }
  }

  /**
   * 这一轮最终失败。正在进行的重试事故属于同一轮时，原地升级成错误。
   * @param turn - 失败的回合
   * @param error - 失败原因
   */
  terminal(turn: number, error: { readonly code?: string; readonly message: string }): SessionFailureRecord {
    const active = this.#active
    this.#active = undefined
    const continues = active !== undefined && active.turn === turn
    const policy = policyOf(error.code)
    const record: SessionFailureRecord = {
      id: continues ? active.id : `${turn}:error`,
      revision: continues ? active.revision + 1 : 1,
      category: policy.category,
      severity: 'error',
      ...titled(`模型请求失败：${error.message}`, undefined),
      actions: policy.actions,
    }
    this.#terminal = { turn, record }
    return record
  }

  /**
   * 内容安全拒答。这一轮照常结束（`end_turn`），记录只是把原因与建议留在转录里。
   * @param turn - 被拒的回合
   * @param failure - `turn/end` 上那条 `CONTENT_REFUSED`
   */
  refusal(turn: number, failure: { readonly message: string }): SessionFailureRecord {
    const explanation = refusalExplanation(failure)
    const policy = policyOf('CONTENT_REFUSED')
    return {
      id: `${turn}:refusal`,
      revision: 1,
      category: policy.category,
      severity: 'error',
      title: '模型拒绝回答：未通过 DeepSeek 的内容安全审查',
      details: explanation === '' ? REFUSAL_ADVICE : `原因：${explanation}。${REFUSAL_ADVICE}`,
      actions: policy.actions,
    }
  }
}
