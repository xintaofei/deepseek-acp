/**
 * `_session/steering` —— 回合进行中补一句。
 * 走真实 agent loop，只有模型是假的：要证明的是引导**真的进了下一次模型请求**，
 * 以及原 prompt 等它跑完才结算，这两件事在映射层单测里都看不见。
 */

import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, type ContentBlock } from '@agentclientprotocol/sdk/unstable'
import { MODEL_OPTION } from '../src/config/options.js'
import { FAKE_MODEL_VISION } from './fake-llm.js'
import { createHarness, waitFor, type TestHarness } from './harness.js'
import { realTempDir } from './temp-dir.js'

const CWD = tmpdir()
let harness: TestHarness | undefined

afterEach(() => {
  harness?.disposeBridge()
  harness = undefined
})

async function boot(): Promise<TestHarness> {
  const h = await createHarness()
  harness = h
  await h.acp.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
  return h
}

async function newSession(h: TestHarness): Promise<string> {
  const res = await h.acp.request('session/new', { cwd: CWD, mcpServers: [] })
  return res.sessionId
}

const prompt = (h: TestHarness, sessionId: string, text = 'hi') =>
  h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })

interface SteerParams {
  sessionId: string
  prompt: ContentBlock[]
  _meta?: unknown
}

const steer = (h: TestHarness, params: SteerParams) =>
  h.acp.request<{ outcome: string; reason?: string }>('_session/steering', params)

const text = (value: string): ContentBlock[] => [{ type: 'text', text: value }]

/** 一张真的 4×4 红色 PNG（与 images.spec 同一张）：准入会完整解码，假字节过不去。 */
const RED_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWP4z8AARwgWXg4ArpMP8bh5W0YAAAAASUVORK5CYII='

/** 哪些模型请求的历史里出现过这段用户文本。 */
const callsSeeing = (h: TestHarness, needle: string): number[] =>
  h.llm.historiesUsed.flatMap((history, index) =>
    history.some((line) => line.startsWith('user:') && line.includes(needle)) ? [index] : [],
  )

describe('_session/steering', () => {
  it('initialize 顶层 _meta 声明 steering.supported', async () => {
    const h = await createHarness()
    harness = h
    const res = await h.acp.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    expect(res._meta).toMatchObject({ steering: { supported: true } })
  })

  it('回合进行中注入：下一次模型请求带上引导，原 prompt 等它跑完才结算', async () => {
    const h = await boot()
    const s = await newSession(h)

    // 助手消息的 `turn:step` id：同一回合的第二步 vs. 排队另起的第二回合，在这里
    // 才分得开——两种情况下原 prompt 都等 idle，单看 stop reason 与调用次数分不出。
    const messageIds = new Set<string>()
    h.onUpdate((raw) => {
      const update = raw as { sessionUpdate?: string; messageId?: string }
      if (update.sessionUpdate === 'agent_message_chunk' && update.messageId !== undefined) {
        messageIds.add(update.messageId)
      }
    })

    let outcome: string | undefined
    h.llm.duringTurn = async () => {
      // 只在第一步里引导一次；第二步是被引导出来的那一步，不能再补。
      if (h.llm.calls !== 1) return
      outcome = (await steer(h, { sessionId: s, prompt: text('also add tests') })).outcome
    }

    const res = await prompt(h, s, 'write a parser')

    expect(outcome).toBe('injected')
    expect(res.stopReason).toBe('end_turn')
    // 第一次请求还没有它，之后的请求里有——它是在步骤边界被吃进去的，而不是另起一轮
    // 排在后面（那样的话原 prompt 会在第一步之后就结算，下面的 calls 只会是 1）。
    expect(callsSeeing(h, 'also add tests')).not.toContain(0)
    expect(callsSeeing(h, 'also add tests').length).toBeGreaterThan(0)
    expect(h.llm.calls).toBeGreaterThanOrEqual(2)
    const turns = new Set([...messageIds].map((id) => id.split(':')[0]))
    expect(turns.size).toBe(1)
    expect(messageIds.size).toBeGreaterThanOrEqual(2)
  })

  it('空闲且声明 promptRequired：什么都不做，让客户端改发 prompt', async () => {
    const h = await boot()
    const s = await newSession(h)

    const res = await steer(h, {
      sessionId: s,
      prompt: text('hello'),
      _meta: { steering: { idleBehavior: 'promptRequired' } },
    })

    expect(res).toEqual({ outcome: 'promptRequired', reason: 'noRunningTurn' })
    expect(h.llm.calls).toBe(0)
  })

  it('空闲且未声明：起一个新回合，占住槽位之后才应答', async () => {
    const h = await boot()
    h.llm.delayMs = 80
    const s = await newSession(h)

    const res = await steer(h, { sessionId: s, prompt: text('start please') })

    expect(res).toEqual({ outcome: 'startedNewTurn' })
    // 应答时槽位已占住：此刻再来的 prompt 必须撞上 I1，而不是悄悄另起一轮。
    await expect(prompt(h, s, 'second')).rejects.toThrow(/already in flight/i)
    await waitFor(() => callsSeeing(h, 'start please').length > 0, 3_000, 'steered turn reached the model')
  })

  it('取消会丢掉还没被吃进去的引导，原 prompt 以 cancelled 结算', async () => {
    const h = await boot()
    // 让流慢下来：cancel 是通知，SDK 2 收到后异步分发，钩子返回时它未必已经生效。
    // 流要在那之后仍开着，取消才有东西可取消（与 turns.spec 的取消用例同一手法）。
    h.llm.delayMs = 200
    const s = await newSession(h)

    h.llm.duringTurn = async () => {
      if (h.llm.calls !== 1) return
      await steer(h, { sessionId: s, prompt: text('never mind that') })
      await h.acp.notify('session/cancel', { sessionId: s })
    }

    const res = await prompt(h, s, 'long task')
    expect(res.stopReason).toBe('cancelled')

    // 取消之后会话仍可用，且下一轮的历史里没有那条被丢弃的引导。
    h.llm.duringTurn = undefined
    h.llm.delayMs = 0
    expect((await prompt(h, s, 'next')).stopReason).toBe('end_turn')
    expect(callsSeeing(h, 'never mind that')).toEqual([])
  })

  it('图片准入期间那一轮被取消：退回 promptRequired，不替用户另起一轮', async () => {
    const h = await createHarness({ attachments: realTempDir('dsacp-att-') })
    harness = h
    await h.acp.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    h.llm.offerVisionModel = true
    const s = await newSession(h)
    await h.acp.request('session/set_config_option', {
      sessionId: s as never,
      configId: MODEL_OPTION as never,
      value: FAKE_MODEL_VISION as never,
    })

    // 把准入卡在落盘那一步：竞争窗口是确定的，不靠 sleep 去撞。
    const attachments = h.ctx.get('attachments') as { saveImages: (...args: unknown[]) => Promise<unknown> }
    const save = attachments.saveImages.bind(attachments)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let admitting!: () => void
    const reachedAdmission = new Promise<void>((resolve) => {
      admitting = resolve
    })
    attachments.saveImages = async (...args: unknown[]) => {
      admitting()
      await gate
      return save(...args)
    }

    // 理由同上一条用例：给异步分发的 cancel 留出生效的时间。
    h.llm.delayMs = 200
    let steered: Promise<{ outcome: string; reason?: string }> | undefined
    h.llm.duringTurn = async () => {
      if (h.llm.calls !== 1) return
      steered = steer(h, {
        sessionId: s,
        prompt: [{ type: 'text', text: 'look at this' }, { type: 'image', data: RED_PNG, mimeType: 'image/png' }],
      })
      await reachedAdmission
      await h.acp.notify('session/cancel', { sessionId: s })
    }

    const res = await prompt(h, s, 'long task')
    expect(res.stopReason).toBe('cancelled')

    release()
    expect(await steered).toEqual({ outcome: 'promptRequired', reason: 'noRunningTurn' })
    // 给「悄悄起了一轮」留出发生的机会，再断言它没有发生。
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(callsSeeing(h, 'look at this')).toEqual([])
    expect(h.llm.calls).toBe(1)
  }, 30_000)

  it('不认得的 idleBehavior 拒绝而不是按缺省另起一轮', async () => {
    const h = await boot()
    const s = await newSession(h)

    await expect(
      steer(h, { sessionId: s, prompt: text('x'), _meta: { steering: { idleBehavior: 'queue' } } }),
    ).rejects.toThrow(/idleBehavior/)
    expect(h.llm.calls).toBe(0)
  })

  it('内容规则与 session/prompt 一致：空内容拒绝', async () => {
    const h = await boot()
    const s = await newSession(h)

    await expect(steer(h, { sessionId: s, prompt: text('   ') })).rejects.toThrow(/empty prompt/)
  })

  it('未知会话拒绝', async () => {
    const h = await boot()

    await expect(steer(h, { sessionId: 'nope', prompt: text('x') })).rejects.toThrow(/unknown session/)
  })
})
