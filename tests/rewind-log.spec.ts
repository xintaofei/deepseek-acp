/**
 * `src/session/rewind.ts` 的纯函数：截断标记的识别、隐藏区段、回退点解析与遮蔽区间。
 *
 * 端到端用例（`rewind.spec.ts`）覆盖正常路径；这里补的是在真实回合里很难凑出来
 * 的日志形状——压缩摘要的位置与 seq 错开、上游自己写的空 system 替换。
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import {
  isRewindTombstone,
  planTombstone,
  resolveRewindTarget,
  rewindCursorMessageId,
  rewoundRanges,
  visibleEvents,
  RewindPointUnresolved,
} from '../src/session/rewind.js'

type Spec = { type: string; data?: unknown; surfaceOp?: unknown; sourceEventSeqs?: number[] }

/** 按下标即 seq 造一条日志；没写到的位置填一条无关事件。 */
function log(length: number, specs: Record<number, Spec>): SessionEvent[] {
  return Array.from({ length }, (_, seq) => {
    const spec = specs[seq] ?? { type: 'agent/inbox/spliced', data: {} }
    return { seq, ...spec, data: spec.data ?? {} } as unknown as SessionEvent
  })
}

const user = (id: string, kind = 'user'): Spec => ({
  type: 'user/message',
  data: { id, role: 'user', content: [{ type: 'text', text: id }], source: { kind } },
  surfaceOp: 'append',
})
const turnStart = (turn: number): Spec => ({ type: 'turn/start', data: { turn } })
const turnEnd = (turn: number): Spec => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
const assistant = (): Spec => ({ type: 'assistant/message', data: { message: { content: [] } }, surfaceOp: 'append' })
const emptySystem = (startSeq: number, endSeq: number, sources: number[]): Spec => ({
  type: 'system/message',
  data: { turn: 9, step: 1, message: { role: 'system', content: [] } },
  surfaceOp: { op: 'replace', startSeq, endSeq },
  sourceEventSeqs: sources,
})

/** 三轮对话：a(1..3) b(4..7) c(8..11)。 */
const threeTurns = (): Record<number, Spec> => ({
  0: turnStart(1), 1: user('a'), 2: assistant(), 3: turnEnd(1),
  4: turnStart(2), 5: user('b'), 6: assistant(), 7: turnEnd(2),
  8: turnStart(3), 9: user('c'), 10: assistant(), 11: turnEnd(3),
})

describe('rewindCursorMessageId', () => {
  it('取出 before: 后面的 id，其余形状一律拒绝', () => {
    expect(rewindCursorMessageId('before:abc')).toBe('abc')
    expect(() => rewindCursorMessageId('abc')).toThrow(RewindPointUnresolved)
    expect(() => rewindCursorMessageId('before:')).toThrow(RewindPointUnresolved)
  })
})

describe('截断标记的识别', () => {
  it('遮住了非 system 节点的空 system 替换才是截断标记', () => {
    const events = log(16, {
      ...threeTurns(),
      12: turnStart(4),
      13: { type: 'system/message', data: { message: { content: [] } }, surfaceOp: 'append' },
      // 上游自己的归一化：只清空一个 system 节点。
      14: emptySystem(13, 13, [13]),
      // 回退：遮住第二、三轮。
      15: emptySystem(5, 10, [5, 6, 9, 10]),
    })
    expect(isRewindTombstone(events[14]!, events)).toBe(false)
    expect(isRewindTombstone(events[15]!, events)).toBe(true)
  })

  it('隐藏区段从被改那一轮的 turn/start 到标记所在那一轮的 turn/start', () => {
    const events = log(15, { ...threeTurns(), 12: turnStart(4), 13: user('b2'), 14: emptySystem(5, 10, [5, 6, 9, 10]) })
    expect(rewoundRanges(events)).toEqual([{ from: 4, to: 12 }])
    const kept = visibleEvents(events).map((event) => event.seq)
    expect(kept).toEqual([0, 1, 2, 3, 12, 13, 14])
  })

  it('还没落盘的截断点：它之后的一切都看不见', () => {
    const events = log(12, threeTurns())
    expect(visibleEvents(events, 8).map((event) => event.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })
})

describe('resolveRewindTarget', () => {
  const nodes = [1, 2, 5, 6, 9, 10]

  it('一轮的第一条用户输入：截断点是那一轮的 turn/start', () => {
    expect(resolveRewindTarget(log(12, threeTurns()), nodes, 'b')).toEqual({ kind: 'ok', cutSeq: 4, targetSeq: 5 })
  })

  it('不在 surface 上的消息：已被压缩进摘要', () => {
    expect(resolveRewindTarget(log(12, threeTurns()), [20, 9, 10], 'b')).toEqual({ kind: 'beforeCompaction' })
  })

  it('第一轮、回合中途的 steer、注入的上下文、已被回退掉的：都认不出', () => {
    const events = log(13, { ...threeTurns(), 10: user('steer'), 11: assistant(), 12: turnEnd(3) })
    expect(() => resolveRewindTarget(events, nodes, 'a')).toThrow(/opens the conversation/)
    expect(() => resolveRewindTarget(events, nodes, 'steer')).toThrow(/steered/)

    const injected = log(12, { ...threeTurns(), 9: user('reminder', 'runtime-context') })
    expect(() => resolveRewindTarget(injected, nodes, 'reminder')).toThrow(/not found/)

    expect(() => resolveRewindTarget(log(12, threeTurns()), nodes, 'c', 4)).toThrow(/earlier rewind/)
  })
})

describe('planTombstone', () => {
  it('按 surface 位置取区间：位置靠前、seq 很大的压缩摘要不会被一起遮掉', () => {
    const events = log(62, {
      30: turnStart(3),
      31: { type: 'developer/message', surfaceOp: 'append' },
      32: user('target'),
      35: assistant(),
      40: user('later'),
      45: assistant(),
      // 摘要：在第三轮之后写下，替换的是更早的历史，所以排在 surface 最前面。
      50: { type: 'user/message', surfaceOp: { op: 'replace', startSeq: 5, endSeq: 20 } },
      60: turnStart(6),
      61: user('new'),
    })
    const surface = [4, 50, 31, 32, 35, 40, 45, 61]
    expect(planTombstone(events, surface, 30, 32, 60)).toEqual({
      startSeq: 31,
      endSeq: 45,
      shadowed: [31, 32, 35, 40, 45],
    })
  })

  it('那条消息期间被压缩掉了：没有可遮的区间', () => {
    expect(planTombstone(log(10, {}), [50, 9], 3, 5, 8)).toBeUndefined()
  })
})
