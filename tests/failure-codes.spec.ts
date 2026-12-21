/**
 * TC-FAILCODE-* —— 一轮失败时的 JSON-RPC 错误码（0.15.0 起按失败类别分）。
 *
 * 之前不认得 AIR `sessionFailure` 的客户端拿到的一律是 `-32603`，类别只在
 * `data.failure` 里。ACP 后来把其中三类定成了标准码，客户端不读 `data` 也能分：
 *
 * - 凭据（`AUTH` / `MISSING_CREDENTIAL` …）→ `-32000` Authentication required
 * - 额度用完（`QUOTA` / `ACCOUNT_QUOTA`）→ `-32003` Quota exceeded，知道何时恢复就带
 *   `data.resetsAt`
 * - 服务端满载（HTTP 503 / 529、流里的 `overloaded_error`）→ `-32004` Overloaded
 *
 * 其余照旧 `-32603`。每一种码的 `data.failure` 都在。限流（`RATE_LIMIT`）**不是**额度：
 * 报成 `-32003` 会让客户端以为额度用完、去换账号——这一条单独钉着。
 */

import { describe, expect, it } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { turnFailedError } from '../src/codec/errors.js'
import { failureError } from '../src/mapping/session-failure.js'
import { createHarness, type TestHarness } from './harness.js'
import { realTempDir } from './temp-dir.js'

/** 一个固定的「收到失败」时刻：`resetsAt` 从它算起。 */
const RECEIVED = Date.UTC(2026, 0, 2, 3, 4, 5)

describe('TC-FAILCODE-01 选码规则', () => {
  it.each([
    ['AUTH', 401, -32000],
    ['MISSING_CREDENTIAL', undefined, -32000],
    ['INVALID_CREDENTIAL', undefined, -32000],
    ['ACCOUNT_SIGN_IN_REQUIRED', undefined, -32000],
    ['ACCOUNT_TOKEN_INVALID', undefined, -32000],
    ['QUOTA', 402, -32003],
    ['ACCOUNT_QUOTA', 402, -32003],
    ['SERVER', 503, -32004],
    ['SERVER', 529, -32004],
    ['RATE_LIMIT', 429, -32603],
    ['SERVER', 500, -32603],
    ['CONTEXT_WINDOW_EXCEEDED', 400, -32603],
    ['INVALID_REQUEST', 400, -32603],
    ['TRANSPORT', undefined, -32603],
    ['UNKNOWN', undefined, -32603],
  ] as const)('%s（HTTP %s）→ %i', (code, status, expected) => {
    const failure = { code, message: 'x', ...(status === undefined ? {} : { status }) }
    expect(failureError(failure, RECEIVED).code).toBe(expected)
  })

  it('每一种码的 data 里都有 failure，与 sessionFailure 记录同一张表', () => {
    expect(failureError({ code: 'AUTH', message: 'x' }, RECEIVED).data).toEqual({
      failure: { code: 'AUTH', category: 'access', actions: ['login'] },
    })
    expect(failureError({ code: 'SERVER', status: 503, message: 'x' }, RECEIVED).data).toEqual({
      failure: { code: 'SERVER', category: 'service', actions: ['retry'] },
    })
    expect(failureError({ code: 'RATE_LIMIT', status: 429, message: 'x' }, RECEIVED).data).toEqual({
      failure: { code: 'RATE_LIMIT', category: 'limit', actions: ['retry'] },
    })
  })

  it('额度：provider 给了 Retry-After，resetsAt = 收到的时刻 + 那段延迟（ISO 8601）', () => {
    const { code, data } = failureError({ code: 'QUOTA', message: 'x', providerRetryAfterMs: 90_000 }, RECEIVED)
    expect(code).toBe(-32003)
    expect(data).toEqual({
      resetsAt: new Date(RECEIVED + 90_000).toISOString(),
      failure: { code: 'QUOTA', category: 'limit', actions: [] },
    })
  })

  it('额度：没给延迟就不带 resetsAt —— 编一个时刻出来，客户端会照着它去等', () => {
    const { data } = failureError({ code: 'ACCOUNT_QUOTA', status: 402, message: 'Insufficient Balance' }, RECEIVED)
    expect(data).not.toHaveProperty('resetsAt')
  })

  it('限流不是额度：带着 Retry-After 也还是 -32603，不带 resetsAt', () => {
    const result = failureError({ code: 'RATE_LIMIT', status: 429, message: 'x', providerRetryAfterMs: 5_000 }, RECEIVED)
    expect(result.code).toBe(-32603)
    expect(result.data).not.toHaveProperty('resetsAt')
  })

  it('流里的 overloaded_error：上游归进 SERVER、只留下文字，照样认成满载', () => {
    expect(failureError({ code: 'SERVER', message: 'Overloaded' }, RECEIVED).code).toBe(-32004)
    expect(failureError({ code: 'SERVER', message: 'Internal server error' }, RECEIVED).code).toBe(-32603)
    // 只认 SERVER 上的这句话：别的码的消息里提到 overloaded 不算。
    expect(failureError({ code: 'INVALID_REQUEST', message: 'overloaded tool list' }, RECEIVED).code).toBe(-32603)
  })

  it('agent/error 抛出的 LlmError：事实在 .failure 上，同样认得', () => {
    const error = LlmError.fromFailure({
      message: 'Insufficient Balance',
      code: 'ACCOUNT_QUOTA',
      status: 402,
      providerRetryAfterMs: 1_000,
    })
    const { code, data } = failureError(error, RECEIVED)
    expect(code).toBe(-32003)
    expect(data).toEqual({
      resetsAt: new Date(RECEIVED + 1_000).toISOString(),
      failure: { code: 'ACCOUNT_QUOTA', category: 'limit', actions: [] },
    })
    expect(failureError(LlmError.fromFailure({ message: 'busy', code: 'SERVER', status: 529 }), RECEIVED).code).toBe(-32004)
  })

  it('外来的怪值不当真：不是对象的失败、负的延迟、原型链上的键', () => {
    expect(failureError('boom', RECEIVED)).toEqual({
      code: -32603,
      data: { failure: { category: 'service', actions: ['retry'] } },
    })
    expect(failureError(undefined, RECEIVED).code).toBe(-32603)
    expect(failureError({ code: 'QUOTA', message: 'x', providerRetryAfterMs: -5 }, RECEIVED).data).not.toHaveProperty(
      'resetsAt',
    )
    expect(failureError({ code: 'constructor', message: 'x' }, RECEIVED).code).toBe(-32603)
  })
})

describe('TC-FAILCODE-02 错误本身', () => {
  it('码、消息前缀与 data 原样进 RequestError', () => {
    const data = { failure: { code: 'AUTH', category: 'access', actions: ['login'] } }
    const auth = turnFailedError('turn failed: nope', { code: -32000, data })
    expect(auth.code).toBe(-32000)
    expect(auth.message).toBe('Authentication required: turn failed: nope')
    expect(auth.data).toBe(data)

    const quota = turnFailedError('turn failed: nope', { code: -32003, data })
    expect(quota.code).toBe(-32003)
    expect(quota.message).toBe('Quota exceeded: turn failed: nope')

    const overloaded = turnFailedError('turn failed: nope', { code: -32004, data })
    expect(overloaded.code).toBe(-32004)
    expect(overloaded.message).toBe('Overloaded: turn failed: nope')

    const internal = turnFailedError('turn failed: nope', { code: -32603, data })
    expect(internal.code).toBe(-32603)
    expect(internal.message).toMatch(/turn failed: nope/)
    expect(internal.data).toBe(data)
  })
})

describe('TC-FAILCODE-03 端到端：失败的 prompt 带着标准码', () => {
  async function failedPrompt(h: TestHarness): Promise<{ code?: unknown; message?: unknown; data?: Record<string, unknown> }> {
    const { sessionId } = await h.acp.request('session/new', { cwd: realTempDir('dsacp-failcode-'), mcpServers: [] })
    return await h.acp
      .request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '你好' }] })
      .then(
        () => {
          throw new Error('expected the prompt to fail')
        },
        (error: unknown) => error as { code?: unknown; message?: unknown; data?: Record<string, unknown> },
      )
  }

  it('额度用完且 provider 给了延迟：-32003，resetsAt 落在「收到失败 + 延迟」的范围里', async () => {
    const h = await createHarness()
    h.llm.failNext = [{ code: 'QUOTA', status: 402, message: 'quota exceeded', providerRetryAfterMs: 60_000 }]
    const before = Date.now()
    const error = await failedPrompt(h)
    const after = Date.now()
    expect(error.code).toBe(-32003)
    expect(error.message).toMatch(/quota exceeded/)
    expect(error.data?.['failure']).toEqual({ code: 'QUOTA', category: 'limit', actions: [] })
    const resetsAt = Date.parse(String(error.data?.['resetsAt']))
    expect(resetsAt).toBeGreaterThanOrEqual(before + 60_000)
    expect(resetsAt).toBeLessThanOrEqual(after + 60_000)
    h.disposeBridge()
  }, 30_000)

  it('服务端满载（503，没挂重试插件）：-32004', async () => {
    const h = await createHarness()
    h.llm.failNext = [{ code: 'SERVER', status: 503, message: 'Server Overloaded' }]
    const error = await failedPrompt(h)
    expect(error.code).toBe(-32004)
    expect(error.data?.['failure']).toEqual({ code: 'SERVER', category: 'service', actions: ['retry'] })
    h.disposeBridge()
  }, 30_000)

  it('缺 key：-32000，客户端据此引导登录', async () => {
    const h = await createHarness()
    h.llm.failNext = [{ code: 'MISSING_CREDENTIAL', message: 'DEEPSEEK_API_KEY is not configured' }]
    const error = await failedPrompt(h)
    expect(error.code).toBe(-32000)
    expect(error.message).toMatch(/^Authentication required: /)
    expect(error.data?.['failure']).toEqual({ code: 'MISSING_CREDENTIAL', category: 'access', actions: ['login'] })
    h.disposeBridge()
  }, 30_000)

  it('限流（没挂重试插件）：仍是 -32603，类别在 data.failure 里', async () => {
    const h = await createHarness()
    h.llm.failNext = [{ code: 'RATE_LIMIT', status: 429, message: 'Rate Limit Reached', providerRetryAfterMs: 2_000 }]
    const error = await failedPrompt(h)
    expect(error.code).toBe(-32603)
    expect(error.data).toEqual({ failure: { code: 'RATE_LIMIT', category: 'limit', actions: ['retry'] } })
    h.disposeBridge()
  }, 30_000)
})
