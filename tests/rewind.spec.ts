/**
 * `_session/rewind` —— 编辑一条已发出的消息：退回到它之前，再发改过的那条。
 *
 * 走真实 agent loop 与真实 JSONL 持久化，只有模型是假的。要证明的三件事都只有
 * 端到端看得见：被退掉的回合**不再进模型请求**、**不再出现在重放里**、以及日志
 * 在重载时**仍然通过格式校验**（截断标记写错位置，活会话照跑，重载才炸）。
 */

import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, type InitializeResponse } from '@agentclientprotocol/sdk/unstable'
import { createHarness, type TestHarness } from './harness.js'
import { realTempDir } from './temp-dir.js'

const CWD = tmpdir()
const AIR_REWIND = { jetbrains: { air: { version: 1, capabilities: ['sessionRewind'] } } }

let harness: TestHarness | undefined

afterEach(() => {
  harness?.disposeBridge()
  harness = undefined
})

async function boot(
  options: { meta?: unknown; sessionsRoot?: string } = { meta: AIR_REWIND },
): Promise<{ h: TestHarness; init: InitializeResponse }> {
  const h = await createHarness(options.sessionsRoot === undefined ? {} : { sessionsRoot: options.sessionsRoot })
  harness = h
  const init = await h.acp.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: options.meta === undefined ? {} : { _meta: options.meta as Record<string, unknown> },
  })
  return { h, init }
}

async function newSession(h: TestHarness): Promise<string> {
  const res = await h.acp.request('session/new', { cwd: CWD, mcpServers: [] })
  return res.sessionId
}

const prompt = (h: TestHarness, sessionId: string, text: string) =>
  h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })

const rewind = (h: TestHarness, sessionId: string, cursorId: string) =>
  h.acp.request<{ rewound: boolean; reason?: string }>('_session/rewind', { sessionId, cursorId })

/** 会话里用户亲手输入的消息：文本 → id。 */
function userMessageIds(h: TestHarness, sessionId: string): Map<string, string> {
  const events = h.ctx.agents.get(sessionId as never)?.session.snapshotEvents() ?? []
  const ids = new Map<string, string>()
  for (const event of events) {
    if (event.type !== 'user/message' || event.data.source.kind !== 'user') continue
    const block = event.data.content[0]
    if (block?.type === 'text') ids.set(block.text, event.data.id)
  }
  return ids
}

const cursorFor = (h: TestHarness, sessionId: string, text: string): string => {
  const id = userMessageIds(h, sessionId).get(text)
  if (id === undefined) throw new Error(`no user message "${text}"`)
  return `before:${id}`
}

/** 最近一次模型请求里用户亲手说过的话（滤掉注入的 system-reminder）。 */
const lastUserTurns = (h: TestHarness): string[] =>
  (h.llm.historiesUsed.at(-1) ?? [])
    .filter((line) => line.startsWith('user:') && !line.includes('<system-reminder>'))
    .map((line) => line.slice('user:'.length))

describe('_session/rewind：能力协商', () => {
  it('声明了 sessionRewind 的客户端拿到回声', async () => {
    const { init } = await boot()
    expect(init._meta).toMatchObject({ jetbrains: { air: { version: 1, capabilities: ['sessionRewind'] } } })
  })

  it('不是 AIR 的客户端也能回退：握手带 _meta.rewind，没有 AIR 回声', async () => {
    const { h, init } = await boot({})
    expect(init._meta).toMatchObject({ rewind: { supported: true } })
    expect((init._meta as Record<string, unknown> | undefined)?.['jetbrains']).toBeUndefined()
    const s = await newSession(h)
    await prompt(h, s, 'first')
    await prompt(h, s, 'second')
    expect(await rewind(h, s, cursorFor(h, s, 'second'))).toEqual({ rewound: true })
    await prompt(h, s, 'second-edited')
    expect(lastUserTurns(h)).toEqual(['first', 'second-edited'])
  })
})

describe('_session/rewind：编辑并重发', () => {
  it('退回到第二轮之前，改过的消息接在第一轮后面，模型看不到被退掉的回合', async () => {
    const { h } = await boot()
    const s = await newSession(h)
    await prompt(h, s, 'first')
    await prompt(h, s, 'second')
    await prompt(h, s, 'third')

    expect(await rewind(h, s, cursorFor(h, s, 'second'))).toEqual({ rewound: true })
    await prompt(h, s, 'second-edited')
    expect(lastUserTurns(h)).toEqual(['first', 'second-edited'])

    // 下一轮仍然是截断后的历史——截断标记只写一次，此后靠 surface 维持。
    await prompt(h, s, 'fourth')
    expect(lastUserTurns(h)).toEqual(['first', 'second-edited', 'fourth'])
  })

  it('落盘后重新打开：重放里没有被退掉的回合，日志通过校验，模型历史也对', async () => {
    const root = realTempDir('dsacp-rewind-')
    const first = await boot({ meta: AIR_REWIND, sessionsRoot: root })
    const s = await newSession(first.h)
    await prompt(first.h, s, 'first')
    await prompt(first.h, s, 'second')
    await prompt(first.h, s, 'third')
    await rewind(first.h, s, cursorFor(first.h, s, 'second'))
    await prompt(first.h, s, 'second-edited')
    await first.h.retire()
    harness = undefined

    const { h } = await boot({ meta: AIR_REWIND, sessionsRoot: root })
    await h.acp.request('session/load', { sessionId: s, cwd: CWD, mcpServers: [] })
    const replayed = h.updates.filter((u) => u.sessionId === s && u.kind === 'user_message_chunk').map((u) => u.text)
    expect(replayed).toEqual(['first', 'second-edited'])

    await prompt(h, s, 'after-reload')
    expect(lastUserTurns(h)).toEqual(['first', 'second-edited', 'after-reload'])
  }, 30_000)

  it('连续回退：先退到第三轮、再退到第二轮，以更早的为准', async () => {
    const { h } = await boot()
    const s = await newSession(h)
    for (const text of ['first', 'second', 'third', 'fourth']) await prompt(h, s, text)

    const third = cursorFor(h, s, 'third')
    const second = cursorFor(h, s, 'second')
    expect(await rewind(h, s, third)).toEqual({ rewound: true })
    expect(await rewind(h, s, second)).toEqual({ rewound: true })
    // 已经被更早的回退撤掉的消息，不能再拿来当回退点。
    await expect(rewind(h, s, third)).rejects.toMatchObject({ code: -32602 })

    await prompt(h, s, 'edited')
    expect(lastUserTurns(h)).toEqual(['first', 'edited'])
    await expect(rewind(h, s, second)).rejects.toMatchObject({ code: -32602 })
  })

  it('回退后、重发前 fork：子会话不继承被退掉的回合', async () => {
    const { h } = await boot()
    const s = await newSession(h)
    for (const text of ['first', 'second', 'third']) await prompt(h, s, text)
    await rewind(h, s, cursorFor(h, s, 'second'))

    const child = await h.acp.request('session/fork', { sessionId: s, cwd: CWD, mcpServers: [] })
    await prompt(h, child.sessionId, 'in-child')
    // 子会话第一次请求就是 `in-child`：被撤回的那句没有作为待办消息被它先跑一遍。
    expect(h.llm.calls).toBe(4)
    expect(lastUserTurns(h)).toEqual(['first', 'in-child'])
  })
  it('第二次回退还没落盘时 fork：上一次回退遮住的回合也不能被子会话继承', async () => {
    const { h } = await boot()
    const s = await newSession(h)
    for (const text of ['first', 'second', 'third']) await prompt(h, s, text)
    // 第一次回退已经落盘：第二、三轮被第四轮里的截断标记遮住。
    await rewind(h, s, cursorFor(h, s, 'second'))
    await prompt(h, s, 'second-edited')
    // 第二次回退还挂着：截断点在第四轮开头，那个截断标记就在第四轮里。
    await rewind(h, s, cursorFor(h, s, 'second-edited'))

    const child = await h.acp.request('session/fork', { sessionId: s, cwd: CWD, mcpServers: [] })
    await prompt(h, child.sessionId, 'in-child')
    expect(lastUserTurns(h)).toEqual(['first', 'in-child'])
  })
})

describe('_session/rewind：拒绝', () => {
  it('回合进行中：rewound=false, reason=busy，历史不变', async () => {
    const { h } = await boot()
    const s = await newSession(h)
    await prompt(h, s, 'first')
    await prompt(h, s, 'second')
    const cursor = cursorFor(h, s, 'second')

    let outcome: unknown
    h.llm.duringTurn = async () => {
      outcome = await rewind(h, s, cursor)
    }
    await prompt(h, s, 'third')
    h.llm.duringTurn = undefined
    expect(outcome).toEqual({ rewound: false, reason: 'busy' })

    await prompt(h, s, 'fourth')
    expect(lastUserTurns(h)).toEqual(['first', 'second', 'third', 'fourth'])
  })

  it('第一条消息不能回退：它之前没有东西可留', async () => {
    const { h } = await boot()
    const s = await newSession(h)
    await prompt(h, s, 'first')
    await prompt(h, s, 'second')
    await expect(rewind(h, s, cursorFor(h, s, 'first'))).rejects.toMatchObject({ code: -32602 })
  })

  it('回合中途 steer 进去的消息不能当回退点', async () => {
    const { h } = await boot()
    const s = await newSession(h)
    await prompt(h, s, 'first')
    h.llm.duringTurn = async () => {
      if (h.llm.calls !== 2) return
      await h.acp.request('_session/steering', { sessionId: s, prompt: [{ type: 'text', text: 'steered' }] })
    }
    await prompt(h, s, 'second')
    h.llm.duringTurn = undefined
    await expect(rewind(h, s, cursorFor(h, s, 'steered'))).rejects.toMatchObject({ code: -32602 })
    // 那一轮的开头仍然可以。
    expect(await rewind(h, s, cursorFor(h, s, 'second'))).toEqual({ rewound: true })
  })

  it('线上形状与 AIR 一字不差：请求 {sessionId, cursorId}，应答只有 rewound（拒绝时加 reason）', async () => {
    // 客户端 SDK 不按 schema 解析扩展方法，所以直接看 agent 写出去的字节：多一个键、
    // 换一个名，JetBrains 与 Codeg 都会读不到。
    const { h } = await boot({})
    const s = await newSession(h)
    await prompt(h, s, 'first')
    await prompt(h, s, 'second')
    const rewindResults = (): Record<string, unknown>[] =>
      h.wireLog.flatMap((m) => {
        const result = m['result']
        return typeof result === 'object' && result !== null && 'rewound' in result
          ? [result as Record<string, unknown>]
          : []
      })

    h.llm.duringTurn = async () => {
      await rewind(h, s, cursorFor(h, s, 'second'))
    }
    await prompt(h, s, 'third')
    h.llm.duringTurn = undefined
    expect(await rewind(h, s, cursorFor(h, s, 'second'))).toEqual({ rewound: true })
    expect(rewindResults()).toEqual([{ rewound: false, reason: 'busy' }, { rewound: true }])

    // 缺 cursorId 不是「退到某个默认位置」，是参数错误。
    await expect(h.acp.request('_session/rewind', { sessionId: s })).rejects.toMatchObject({ code: -32602 })
  })

  it('cursor 形状不对或认不出：-32602', async () => {
    const { h } = await boot()
    const s = await newSession(h)
    await prompt(h, s, 'first')
    await prompt(h, s, 'second')
    const id = userMessageIds(h, s).get('second') ?? ''
    await expect(rewind(h, s, id)).rejects.toMatchObject({ code: -32602 })
    await expect(rewind(h, s, 'before:nope')).rejects.toMatchObject({ code: -32602 })
  })
})
