/**
 * 警告与错误的结构化呈现：标准 `notice` 与 AIR `sessionFailure`。
 *
 * 两种都不认得的客户端，行为由 retry.spec / refusal.spec 钉住（正文一行字、失败是
 * JSON-RPC 错误）；这里只看声明了能力的客户端拿到的东西，以及实时与重放是否一致。
 */

import { describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, type ClientCapabilities, type InitializeResponse } from '@agentclientprotocol/sdk/unstable'
import { createHarness, waitFor, type TestHarness } from './harness.js'
import { realTempDir } from './temp-dir.js'

type RawUpdate = Record<string, unknown>

const FAST_RETRY = {
  mode: 'normal' as const,
  maxRetries: 2,
  backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
}

const air = (...capabilities: string[]) => ({ jetbrains: { air: { version: 1, capabilities } } })

async function boot(
  clientCapabilities: Record<string, unknown>,
  options: { sessionsRoot?: string } = {},
): Promise<{ h: TestHarness; init: InitializeResponse; seen: RawUpdate[] }> {
  const h = await createHarness({ retry: true, retryPolicy: FAST_RETRY, ...options })
  const seen: RawUpdate[] = []
  h.onUpdate((update) => seen.push(update as RawUpdate))
  const init = await h.acp.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: clientCapabilities as ClientCapabilities,
  })
  return { h, init, seen }
}

async function newSession(h: TestHarness, cwd: string): Promise<string> {
  const { sessionId } = await h.acp.request('session/new', { cwd, mcpServers: [] })
  return String(sessionId)
}

const prompt = (h: TestHarness, sessionId: string, text: string) =>
  h.acp.request('session/prompt', { sessionId: sessionId as never, prompt: [{ type: 'text', text }] })

/** 收到的全部 sessionFailure 记录，按到达顺序。 */
const failures = (seen: readonly RawUpdate[]): Record<string, unknown>[] =>
  seen
    .filter((u) => u['sessionUpdate'] === 'session_info_update')
    .map((u) => (u['_meta'] as { jetbrains?: { air?: { sessionFailure?: Record<string, unknown> } } } | undefined))
    .flatMap((meta) => (meta?.jetbrains?.air?.sessionFailure === undefined ? [] : [meta.jetbrains.air.sessionFailure]))

const messageText = (seen: readonly RawUpdate[]): string =>
  seen
    .filter((u) => u['sessionUpdate'] === 'agent_message_chunk')
    .map((u) => (u['content'] as { text?: string }).text ?? '')
    .join('')

describe('能力协商', () => {
  it('AIR 能力表只回声双方都支持的项', async () => {
    const { h, init } = await boot({ _meta: air('sessionFailure', 'somethingElse') })
    expect(init._meta).toMatchObject({ jetbrains: { air: { version: 1, capabilities: ['sessionFailure'] } } })
    h.disposeBridge()
  })

  it('两项都声明时都回声', async () => {
    const { h, init } = await boot({ _meta: air('sessionRewind', 'sessionFailure') })
    const capabilities = (init._meta as { jetbrains: { air: { capabilities: string[] } } }).jetbrains.air.capabilities
    expect([...capabilities].sort()).toEqual(['sessionFailure', 'sessionRewind'])
    h.disposeBridge()
  })
})

describe('notice：实时的重试提示', () => {
  it('重试提示改发 notice，不再写进回答正文；重放时不补', async () => {
    const root = realTempDir('dsacp-notice-')
    const cwd = realTempDir('dsacp-notice-ws-')
    const first = await boot({ session: { notices: {} } }, { sessionsRoot: root })
    const s = await newSession(first.h, cwd)
    first.h.llm.failNext = [{ code: 'TRANSPORT', status: 503, message: 'socket hang up' }]

    expect((await prompt(first.h, s, '你好')).stopReason).toBe('end_turn')
    const notices = first.seen.filter((u) => u['sessionUpdate'] === 'notice')
    expect(notices).toEqual([
      {
        sessionUpdate: 'notice',
        severity: 'warning',
        title: '模型请求失败：网络连接出错，HTTP 503',
        description: '0.0 秒后第 1/2 次重试',
      },
    ])
    expect(messageText(first.seen)).not.toContain('次重试')
    await first.h.retire()

    const second = await boot({ session: { notices: {} } }, { sessionsRoot: root })
    await second.h.acp.request('session/load', { sessionId: s as never, cwd, mcpServers: [] })
    // notice 是实时事件、不是会话历史：恢复出来的转录里既没有它，也没有正文那行。
    expect(second.seen.filter((u) => u['sessionUpdate'] === 'notice')).toEqual([])
    expect(messageText(second.seen)).not.toContain('次重试')
    second.h.disposeBridge()
  }, 30_000)
})

describe('sessionFailure：持久的结构化记录', () => {
  it('重试是一次事故：同一 id 逐次升 revision；重试成功后照常 end_turn、应答不带记录', async () => {
    const { h, seen } = await boot({ _meta: air('sessionFailure') })
    const s = await newSession(h, realTempDir('dsacp-failure-'))
    h.llm.failNext = [
      { code: 'TRANSPORT', message: 'socket hang up' },
      { code: 'TIMEOUT', message: 'timed out' },
    ]

    const result = await prompt(h, s, '你好')
    expect(result.stopReason).toBe('end_turn')
    expect((result._meta as Record<string, unknown>)['jetbrains']).toBeUndefined()
    const records = failures(seen)
    expect(records.map((r) => [r['id'], r['revision'], r['severity'], r['category']])).toEqual([
      ['1:1:error', 1, 'warning', 'connection'],
      ['1:1:error', 2, 'warning', 'connection'],
    ])
    // 服务端的原文放在 details，标题只说用户用得上的。
    expect(records[0]).toMatchObject({ title: '模型请求失败：网络连接出错。0.0 秒后第 1/2 次重试', details: 'socket hang up', actions: [] })
    expect(messageText(seen)).not.toContain('次重试')
    h.disposeBridge()
  }, 30_000)

  it('重试用尽：同一事故原地升级成错误，prompt 以 end_turn 加记录应答，不再是 JSON-RPC 错误', async () => {
    const { h, seen } = await boot({ _meta: air('sessionFailure') })
    const s = await newSession(h, realTempDir('dsacp-failure-'))
    h.llm.failNext = [1, 2, 3].map((n) => ({ code: 'TIMEOUT', message: `timeout #${n}` }))

    const result = await prompt(h, s, '你好')
    expect(result.stopReason).toBe('end_turn')
    expect((result._meta as Record<string, unknown>)['jetbrains']).toEqual({
        air: {
          version: 1,
          sessionFailure: {
            id: '1:1:error',
            revision: 3,
            category: 'connection',
            severity: 'error',
            title: '模型请求失败：timeout #3',
            actions: ['retry', 'new_session'],
          },
        },
    })
    // 最终那条也由映射流出来，与应答里的是同一条（客户端按 id 与 revision 去重）。
    expect(failures(seen).map((r) => r['revision'])).toEqual([1, 2, 3])
    expect(failures(seen).at(-1)).toEqual(
      (result._meta as { jetbrains: { air: { sessionFailure: unknown } } }).jetbrains.air.sessionFailure,
    )

    // 会话照常可用；下一轮的事故是新的一次。
    h.llm.failNext = [{ code: 'TIMEOUT', message: 'again' }]
    expect((await prompt(h, s, '再来')).stopReason).toBe('end_turn')
    expect(failures(seen).at(-1)).toMatchObject({ id: '2:1:error', revision: 1 })
    h.disposeBridge()
  }, 30_000)

  it('不重试的失败：一条新事故，动作按失败类型给', async () => {
    const { h } = await boot({ _meta: air('sessionFailure') })
    const s = await newSession(h, realTempDir('dsacp-failure-'))
    h.llm.failNext = [{ code: 'AUTH', status: 401, message: 'Authentication Fails' }]

    const result = await prompt(h, s, '你好')
    expect(result.stopReason).toBe('end_turn')
    expect((result._meta as { jetbrains: { air: { sessionFailure: unknown } } }).jetbrains.air.sessionFailure).toEqual({
      id: '1:error',
      revision: 1,
      category: 'access',
      severity: 'error',
      title: '模型请求失败：Authentication Fails',
      actions: ['login'],
    })
    h.disposeBridge()
  }, 30_000)

  it('拒答：一条 request 类记录，不再写进正文；这一轮照常 end_turn', async () => {
    const { h, seen } = await boot({ _meta: air('sessionFailure') })
    const s = await newSession(h, realTempDir('dsacp-failure-'))
    h.llm.deltas = ['半句']
    h.llm.errorFinishOnce = {
      code: 'CONTENT_REFUSED',
      message: 'DeepSeek refused to answer under its content safety review: image #1 was blocked',
    }

    const result = await prompt(h, s, '看看这张图')
    expect(result.stopReason).toBe('end_turn')
    expect(messageText(seen)).toBe('半句')
    expect(failures(seen)).toEqual([
      expect.objectContaining({
        id: '1:refusal',
        category: 'request',
        severity: 'error',
        title: '模型拒绝回答：未通过 DeepSeek 的内容安全审查',
        actions: ['new_session'],
      }),
    ])
    expect(String(failures(seen)[0]?.['details'])).toContain('原因：image #1 was blocked。')
    h.disposeBridge()
  }, 30_000)

  it('重放与实时一致：恢复出来的记录 id 与 revision 都与当时相同，包括最终那条错误', async () => {
    const root = realTempDir('dsacp-failure-load-')
    const cwd = realTempDir('dsacp-failure-ws-')
    const first = await boot({ _meta: air('sessionFailure') }, { sessionsRoot: root })
    const s = await newSession(first.h, cwd)
    first.h.llm.failNext = [1, 2, 3].map((n) => ({ code: 'TIMEOUT', message: `timeout #${n}` }))
    await prompt(first.h, s, '你好')
    const live = failures(first.seen)
    expect(live.map((r) => r['severity'])).toEqual(['warning', 'warning', 'error'])
    await first.h.retire()

    const second = await boot({ _meta: air('sessionFailure') }, { sessionsRoot: root })
    await second.h.acp.request('session/load', { sessionId: s as never, cwd, mcpServers: [] })
    expect(failures(second.seen)).toEqual(live)
    second.h.disposeBridge()
  }, 30_000)

  it('落盘失败时不能报 end_turn：失败的一轮同样要过落盘屏障', async () => {
    const { h } = await boot({ _meta: air('sessionFailure') }, { sessionsRoot: realTempDir('dsacp-failure-flush-') })
    const s = await newSession(h, realTempDir('dsacp-failure-ws-'))
    const sessions = h.ctx.get('sessions') as unknown as { flush: (...args: unknown[]) => Promise<void> }
    const flush = sessions.flush.bind(sessions)
    let failNext = true
    sessions.flush = async (...args: unknown[]) => {
      if (failNext) {
        failNext = false
        throw new Error('disk full')
      }
      return flush(...args)
    }
    h.llm.failNext = [{ code: 'AUTH', status: 401, message: 'Authentication Fails' }]

    // 早结算的实现会在 turn/end 就应答 end_turn，根本走不到落盘这一步。
    await expect(prompt(h, s, '你好')).rejects.toThrow(/disk full/)
    h.disposeBridge()
  }, 30_000)

  it('命令起的回合重试用尽：只有一条最终记录，接着那次重试事故，随命令的应答走', async () => {
    const h = await createHarness({
      planMode: true,
      retry: true,
      retryPolicy: FAST_RETRY,
      clientMeta: air('sessionFailure'),
    })
    const seen: RawUpdate[] = []
    h.onUpdate((update) => seen.push(update as RawUpdate))
    const s = await newSession(h, realTempDir('dsacp-failure-cmd-'))
    h.llm.failNext = [1, 2, 3].map((n) => ({ code: 'TIMEOUT', message: `timeout #${n}` }))

    const result = await prompt(h, s, '/plan 帮我设计登录流程')
    expect(result.stopReason).toBe('end_turn')
    const records = failures(seen)
    expect(records.map((r) => [r['id'], r['revision'], r['severity']])).toEqual([
      ['1:1:error', 1, 'warning'],
      ['1:1:error', 2, 'warning'],
      ['1:1:error', 3, 'error'],
    ])
    expect((result._meta as { jetbrains: { air: { sessionFailure: unknown } } }).jetbrains.air.sessionFailure).toEqual(
      records.at(-1),
    )
    h.disposeBridge()
  }, 30_000)

  it('空闲时 steer 起的回合失败：没有 prompt 收它的应答，记录照样发出来', async () => {
    const { h, seen } = await boot({ _meta: air('sessionFailure') })
    const s = await newSession(h, realTempDir('dsacp-failure-steer-'))
    h.llm.failNext = [1, 2, 3].map((n) => ({ code: 'TIMEOUT', message: `timeout #${n}` }))

    const steered = await h.acp.request<{ outcome: string }>('_session/steering', {
      sessionId: s,
      prompt: [{ type: 'text', text: '开始' }],
    })
    expect(steered.outcome).toBe('startedNewTurn')
    await waitFor(() => failures(seen).some((r) => r['severity'] === 'error'), 5_000, 'terminal record')
    expect(failures(seen).map((r) => [r['id'], r['revision'], r['severity']])).toEqual([
      ['1:1:error', 1, 'warning'],
      ['1:1:error', 2, 'warning'],
      ['1:1:error', 3, 'error'],
    ])
    h.disposeBridge()
  }, 30_000)

  it('落盘时被取消：应答是 cancelled，不带还没落盘的失败记录', async () => {
    const { h, seen } = await boot({ _meta: air('sessionFailure') }, { sessionsRoot: realTempDir('dsacp-failure-cancel-') })
    const s = await newSession(h, realTempDir('dsacp-failure-ws-'))
    const sessions = h.ctx.get('sessions') as unknown as { flush: (...args: unknown[]) => Promise<void> }
    const flush = sessions.flush.bind(sessions)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let flushing!: () => void
    const reachedFlush = new Promise<void>((resolve) => {
      flushing = resolve
    })
    sessions.flush = async (...args: unknown[]) => {
      flushing()
      await gate
      return flush(...args)
    }
    h.llm.failNext = [{ code: 'AUTH', status: 401, message: 'Authentication Fails' }]

    const pending = prompt(h, s, '你好')
    await reachedFlush
    await h.acp.notify('session/cancel', { sessionId: s as never })
    const result = await pending
    release()
    expect(result.stopReason).toBe('cancelled')
    expect((result._meta as Record<string, unknown> | undefined)?.['jetbrains']).toBeUndefined()
    // 记录本身已经实时发出去了。
    expect(failures(seen).map((r) => r['id'])).toEqual(['1:error'])
    h.disposeBridge()
  }, 30_000)
})
