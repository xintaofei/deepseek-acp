/**
 * 一次 prompt 花了多少 token：`PromptResponse.usage` 与 `_meta.quota`。
 *
 * 两个字段说的是同一件事，形状不同：
 *
 * - `usage` 是 ACP 自己的（unstable）字段：这一轮的总量，客户端拿它做「这次花了多少」。
 * - `_meta.quota` 是 JetBrains 的共享键，codex-acp 与 claude-agent-acp 都对**所有**
 *   客户端发：`token_count` 是总量，`model_usage` 按模型拆开——会话中途换过模型时，
 *   两条路由的花费分开记。字段名照 codex-acp（容器 snake_case、计数 camelCase）。
 *
 * 与 `usage_update` 不是一回事：那条是**上下文窗口占用**（取最后一步），这里是**累计
 * 花费**（各步相加）。
 *
 * 输入侧三项不相交（上游：`inputTokens` 只算未命中缓存的部分），所以总量是三者加输出；
 * `reasoningTokens` 是输出的一部分，不再加。
 * @module
 */

import type { Usage } from '@agentclientprotocol/sdk/unstable'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'

interface Counts {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  reasoning: number
  total: number
}

function empty(): Counts {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 }
}

function addInto(into: Counts, usage: TokenUsage): void {
  const cacheRead = usage.cacheReadTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  into.input += usage.inputTokens
  into.cacheRead += cacheRead
  into.cacheWrite += cacheWrite
  into.output += usage.outputTokens
  into.reasoning += usage.reasoningTokens ?? 0
  // provider 给了精确总量就用它；没给才自己加。
  into.total += usage.totalTokens ?? usage.inputTokens + cacheRead + cacheWrite + usage.outputTokens
}

/** codex-acp 的 `token_count` 形状。 */
function tokenCount(counts: Counts): Record<string, number> {
  return {
    totalTokens: counts.total,
    inputTokens: counts.input,
    cachedInputTokens: counts.cacheRead,
    cacheWriteInputTokens: counts.cacheWrite,
    outputTokens: counts.output,
    reasoningOutputTokens: counts.reasoning,
  }
}

/** 一次 prompt 的账本：随助手消息逐步记，结算时出两个字段。 */
export class UsageTally {
  readonly #total = empty()
  readonly #byModel = new Map<string, Counts>()
  #any = false

  /**
   * 记一步。
   * @param model - 这一步用的模型 id；拿不到时记在 `unknown` 名下
   * @param usage - 这一步的记账
   */
  add(model: string | undefined, usage: TokenUsage): void {
    this.#any = true
    addInto(this.#total, usage)
    const key = model ?? 'unknown'
    let counts = this.#byModel.get(key)
    if (counts === undefined) {
      counts = empty()
      this.#byModel.set(key, counts)
    }
    addInto(counts, usage)
  }

  /** ACP 的 `usage`；这一轮一步记账都没有（命令没起回合、请求没发出去）时 undefined。 */
  usage(): Usage | undefined {
    if (!this.#any) return undefined
    const t = this.#total
    return {
      totalTokens: t.total,
      inputTokens: t.input,
      outputTokens: t.output,
      ...(t.reasoning > 0 ? { thoughtTokens: t.reasoning } : {}),
      ...(t.cacheRead > 0 ? { cachedReadTokens: t.cacheRead } : {}),
      ...(t.cacheWrite > 0 ? { cachedWriteTokens: t.cacheWrite } : {}),
    }
  }

  /** `_meta.quota`；没有记账时与 codex-acp 一样给 `token_count: null`、空的 `model_usage`。 */
  quota(): { quota: { token_count: Record<string, number> | null; model_usage: unknown[] } } {
    return {
      quota: {
        token_count: this.#any ? tokenCount(this.#total) : null,
        model_usage: [...this.#byModel].map(([model, counts]) => ({ model, token_count: tokenCount(counts) })),
      },
    }
  }
}
