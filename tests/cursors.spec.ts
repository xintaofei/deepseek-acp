/**
 * 会话游标（`cursor_update`，ACP unstable 的 session cursors RFD）。
 *
 * 一轮第一条用户消息之前一个游标，id 是 `before:<用户消息 id>`；第一轮与 steer 进去的
 * 没有。重放时锚在那条消息之前；实时锚在客户端手上最后一个实体之后（v1 不回显 prompt）。
 * `session/fork` 接受它的 `cursorId`，`_session/rewind` 对所有客户端也认它；游标能力表上的
 * `rewind` 只写给声明了 AIR `sessionRewind` 的客户端。
 */

import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { turnCursors } from '../src/session/cursors.js'
import { createHarness, type TestHarness } from './harness.js'
import { realTempDir } from './temp-dir.js'

const CWD = tmpdir()
const CURSORS = { session: { cursors: {} } }
const AIR_REWIND = { jetbrains: { air: { version: 1, capabilities: ['sessionRewind'] } } }

type Raw = Record<string, unknown> & { sessionUpdate: string }

let harness: TestHarness | undefined
afterEach(() => {
  harness?.disposeBridge()
  harness = undefined
})

async function boot(
  capabilities: Record<string, unknown>,
  sessionsRoot?: string,
): Promise<{ h: TestHarness; seen: Raw[] }> {
  const h = await createHarness(sessionsRoot === undefined ? {} : { sessionsRoot })
  harness = h
  const seen: Raw[] = []
  h.onUpdate((update) => seen.push(update as Raw))
  await h.acp.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: capabilities as never })
  return { h, seen }
}

async function newSession(h: TestHarness): Promise<string> {
  return (await h.acp.request('session/new', { cwd: CWD, mcpServers: [] })).sessionId
}

const prompt = (h: TestHarness, sessionId: string, text: string) =>
  h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })

/** 会话里用户亲手输入的消息：文本 → id。 */
function idOf(h: TestHarness, sessionId: string, text: string): string {
  for (const event of h.ctx.agents.get(sessionId as never)?.session.snapshotEvents() ?? []) {
    if (event.type !== 'user/message' || event.data.source.kind !== 'user') continue
    const block = event.data.content[0]
    if (block?.type === 'text' && block.text === text) return event.data.id
  }
  throw new Error(`no user message "${text}"`)
}

const cursorsIn = (seen: readonly Raw[]): Raw[] => seen.filter((u) => u.sessionUpdate === 'cursor_update')

/** 线上原样的 `cursor_update`（客户端 SDK 解析前）。 */
const wireCursors = (h: TestHarness): Record<string, unknown>[] =>
  h.wire.map((p) => p.update).filter((u) => u['sessionUpdate'] === 'cursor_update')

/** `seen` 里第 `index` 条之前最后一个助手消息分片的 id。 */
function lastAgentMessageBefore(seen: readonly Raw[], index: number): unknown {
  return seen.slice(0, index).findLast((u) => u.sessionUpdate === 'agent_message_chunk')?.['messageId']
}

/** 最近一次模型请求里用户亲手说过的话。 */
const lastUserTurns = (h: TestHarness): string[] =>
  (h.llm.historiesUsed.at(-1) ?? [])
    .filter((line) => line.startsWith('user:') && !line.includes('<system-reminder>'))
    .map((line) => line.slice('user:'.length))

describe('游标：能力协商', () => {
  it('没声明 session.cursors 的客户端一条都收不到', async () => {
    const { h, seen } = await boot({})
    const s = await newSession(h)
    await prompt(h, s, 'first')
    await prompt(h, s, 'second')
    expect(cursorsIn(seen)).toEqual([])
  })
})

describe('游标：实时宣告', () => {
  it('第一轮没有；第二轮开头宣告一个，锚在上一轮最后那条回答之后', async () => {
    const { h, seen } = await boot(CURSORS)
    const s = await newSession(h)
    await prompt(h, s, 'first')
    expect(cursorsIn(seen)).toEqual([])
    await prompt(h, s, 'second')

    const index = seen.findIndex((u) => u.sessionUpdate === 'cursor_update')
    expect(seen[index]).toEqual({
      sessionUpdate: 'cursor_update',
      cursorId: `before:${idOf(h, s, 'second')}`,
      capabilities: { fork: {} },
      anchor: { type: 'agent_message', messageId: lastAgentMessageBefore(seen, index), position: 'after' },
    })
    // 没声明 sessionRewind：线上原样也只有 fork。
    expect(wireCursors(h)[0]?.['capabilities']).toEqual({ fork: {} })
    // 排在这一轮的回答之前：客户端拿到时还没有新的实体。
    expect(seen.slice(index).some((u) => u.sessionUpdate === 'agent_message_chunk')).toBe(true)
    expect(cursorsIn(seen)).toHaveLength(1)
  })

  it('声明了 AIR sessionRewind：游标同时带 rewind', async () => {
    const { h, seen } = await boot({ ...CURSORS, _meta: AIR_REWIND })
    const s = await newSession(h)
    await prompt(h, s, 'first')
    await prompt(h, s, 'second')
    // `rewind` 不在 ACP 的 schema 里，客户端 SDK 解析时会丢掉它：看线上的原样。
    expect(wireCursors(h)[0]?.['capabilities']).toEqual({ fork: {}, rewind: {} })
  })

  it('回合中途 steer 进去的消息没有游标', async () => {
    const { h, seen } = await boot(CURSORS)
    const s = await newSession(h)
    await prompt(h, s, 'first')
    h.llm.duringTurn = async () => {
      if (h.llm.calls !== 2) return
      await h.acp.request('_session/steering', { sessionId: s, prompt: [{ type: 'text', text: 'steer' }] })
    }
    await prompt(h, s, 'second')
    expect(cursorsIn(seen).map((u) => u['cursorId'])).toEqual([`before:${idOf(h, s, 'second')}`])
  })

  it('回退之后再发：新一轮的游标锚在被退掉那条之前的实体上', async () => {
    const { h, seen } = await boot({ ...CURSORS, _meta: AIR_REWIND })
    const s = await newSession(h)
    await prompt(h, s, 'first')
    await prompt(h, s, 'second')
    await prompt(h, s, 'third')
    const [second] = cursorsIn(seen)
    expect(await h.acp.request('_session/rewind', { sessionId: s, cursorId: second?.['cursorId'] })).toEqual({
      rewound: true,
    })
    await prompt(h, s, 'second-edited')

    const edited = cursorsIn(seen).at(-1)
    expect(edited?.['cursorId']).toBe(`before:${idOf(h, s, 'second-edited')}`)
    expect(edited?.['anchor']).toEqual(second?.['anchor'])
  })

  it('没重放就恢复的会话：客户端手上什么都没有，第一个 prompt 不宣告', async () => {
    const root = realTempDir('dsacp-cursor-')
    const first = await boot(CURSORS, root)
    const s = await newSession(first.h)
    await prompt(first.h, s, 'first')
    await first.h.retire()
    harness = undefined

    const { h, seen } = await boot(CURSORS, root)
    await h.acp.request('session/resume', { sessionId: s, cwd: CWD, mcpServers: [] })
    await prompt(h, s, 'second')
    expect(cursorsIn(seen)).toEqual([])
    await prompt(h, s, 'third')
    expect(cursorsIn(seen).map((u) => u['cursorId'])).toEqual([`before:${idOf(h, s, 'third')}`])
  }, 30_000)
})

describe('游标：重放', () => {
  async function recorded(texts: readonly string[], rewindTo?: string): Promise<{ root: string; s: string }> {
    const root = realTempDir('dsacp-cursor-')
    const first = await boot({ _meta: AIR_REWIND }, root)
    const s = await newSession(first.h)
    for (const text of texts) await prompt(first.h, s, text)
    if (rewindTo !== undefined) {
      await first.h.acp.request('_session/rewind', { sessionId: s, cursorId: `before:${idOf(first.h, s, rewindTo)}` })
      await prompt(first.h, s, `${rewindTo}-edited`)
    }
    await first.h.retire()
    harness = undefined
    return { root, s }
  }

  it('第一轮以外每一轮一个，紧跟在那条用户消息后面、锚在它之前', async () => {
    const { root, s } = await recorded(['first', 'second', 'third'])
    const { h, seen } = await boot({ ...CURSORS, _meta: AIR_REWIND }, root)
    await h.acp.request('session/load', { sessionId: s, cwd: CWD, mcpServers: [] })

    const cursors = cursorsIn(seen)
    expect(cursors.map((u) => u['cursorId'])).toEqual([
      `before:${idOf(h, s, 'second')}`,
      `before:${idOf(h, s, 'third')}`,
    ])
    for (const cursor of cursors) {
      const messageId = String(cursor['cursorId']).slice('before:'.length)
      expect(cursor['anchor']).toEqual({ type: 'user_message', messageId, position: 'before' })
      const at = seen.indexOf(cursor)
      expect(seen[at - 1]).toMatchObject({ sessionUpdate: 'user_message_chunk', messageId })
    }
    expect(wireCursors(h).map((u) => u['capabilities'])).toEqual([
      { fork: {}, rewind: {} },
      { fork: {}, rewind: {} },
    ])
  }, 30_000)

  it('被回退掉的回合没有游标，改过的那一轮有', async () => {
    const { root, s } = await recorded(['first', 'second', 'third'], 'second')
    const { h, seen } = await boot(CURSORS, root)
    await h.acp.request('session/load', { sessionId: s, cwd: CWD, mcpServers: [] })
    expect(cursorsIn(seen).map((u) => u['cursorId'])).toEqual([`before:${idOf(h, s, 'second-edited')}`])
    // 没声明 sessionRewind：只有 fork。
    expect(wireCursors(h)[0]?.['capabilities']).toEqual({ fork: {} })
  }, 30_000)

  it('重放之后回退：下一轮的游标锚在被退掉那条消息之前的实体之后', async () => {
    const { root, s } = await recorded(['first', 'second', 'third'])
    const { h, seen } = await boot({ ...CURSORS, _meta: AIR_REWIND }, root)
    await h.acp.request('session/load', { sessionId: s, cwd: CWD, mcpServers: [] })
    const third = cursorsIn(seen)[1]
    const before = seen.slice(0, seen.indexOf(third!) - 1).findLast((u) => u.sessionUpdate === 'agent_message_chunk')
    await h.acp.request('_session/rewind', { sessionId: s, cursorId: third?.['cursorId'] })
    await prompt(h, s, 'third-edited')
    expect(cursorsIn(seen).at(-1)?.['anchor']).toEqual({
      type: 'agent_message',
      messageId: before?.['messageId'],
      position: 'after',
    })
  }, 30_000)
})

describe('session/fork 的 cursorId', () => {
  async function threeTurns(): Promise<{ h: TestHarness; s: string }> {
    const { h } = await boot(CURSORS)
    const s = await newSession(h)
    for (const text of ['first', 'second', 'third']) await prompt(h, s, text)
    return { h, s }
  }

  it('子会话只有游标那一轮之前的历史', async () => {
    const { h, s } = await threeTurns()
    const child = await h.acp.request('session/fork', {
      sessionId: s,
      cwd: CWD,
      mcpServers: [],
      cursorId: `before:${idOf(h, s, 'third')}`,
    })
    await prompt(h, child.sessionId, 'other')
    expect(lastUserTurns(h)).toEqual(['first', 'second', 'other'])
  })

  it('认不出的、第一轮的、与 AIR 分叉点一起给的，一律 -32602', async () => {
    const { h, s } = await threeTurns()
    const fork = (extra: Record<string, unknown>) =>
      h.acp.request('session/fork', { sessionId: s, cwd: CWD, mcpServers: [], ...extra })
    await expect(fork({ cursorId: 'before:nope' })).rejects.toMatchObject({ code: -32602 })
    await expect(fork({ cursorId: 'after:x' })).rejects.toMatchObject({ code: -32602 })
    await expect(fork({ cursorId: `before:${idOf(h, s, 'first')}` })).rejects.toMatchObject({ code: -32602 })
    await expect(
      fork({
        cursorId: `before:${idOf(h, s, 'third')}`,
        _meta: { jetbrains: { air: { fork: { version: 1, messageId: '1:1' } } } },
      }),
    ).rejects.toMatchObject({ code: -32602 })
  })

  it('游标那一轮被回退掉之后，它不再是游标', async () => {
    const { h } = await boot({ ...CURSORS, _meta: AIR_REWIND })
    const s = await newSession(h)
    for (const text of ['first', 'second', 'third']) await prompt(h, s, text)
    const third = `before:${idOf(h, s, 'third')}`
    await h.acp.request('_session/rewind', { sessionId: s, cursorId: `before:${idOf(h, s, 'second')}` })
    await expect(h.acp.request('session/fork', { sessionId: s, cwd: CWD, mcpServers: [], cursorId: third })).rejects.toMatchObject({
      code: -32602,
    })
  })
})

describe('turnCursors', () => {
  const ev = (seq: number, type: string, data: Record<string, unknown> = {}): SessionEvent =>
    ({ seq, type, data }) as unknown as SessionEvent
  const user = (seq: number, id: string, kind = 'user'): SessionEvent => ev(seq, 'user/message', { id, source: { kind } })

  it('只取一轮里第一条用户亲手输入的；被压缩掉的不在 surface 上，没关上的回合记成没关', () => {
    const events = [
      ev(0, 'turn/start'),
      user(1, 'a'),
      ev(2, 'turn/end'),
      ev(3, 'turn/start'),
      user(4, 'p', 'plugin'),
      user(5, 'b'),
      user(6, 'steer'),
      ev(7, 'turn/end'),
      ev(8, 'turn/start'),
      user(9, 'c'),
    ]
    const cursors = turnCursors(events, [5, 9])
    expect([...cursors.keys()]).toEqual(['b', 'c'])
    expect(cursors.get('b')).toEqual({ messageId: 'b', seq: 5, cutSeq: 3, onSurface: true, closed: true })
    expect(cursors.get('c')).toMatchObject({ cutSeq: 8, closed: false })
    expect(turnCursors(events, [9]).get('b')?.onSurface).toBe(false)
  })
})
