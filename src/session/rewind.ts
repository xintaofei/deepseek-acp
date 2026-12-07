/**
 * 「改一条已经发出去的消息」——`_session/rewind` 的日志模型。
 *
 * ## 为什么不是删日志
 *
 * DSH 的会话持久化是**只追加**的：事件从 seq 0 起连续、写下就不再改，后端也没有
 * 删除或覆盖一条会话的操作。所以「把第 3 轮及之后去掉」不能靠截文件，只能靠
 * **再追加一条事件**宣布它们作废。
 *
 * 上游现成的机制正好是这个：surface 的 `replace` 操作。压缩就是用它把一段历史
 * 换成一条摘要——日志里旧事件都还在，但模型可见的那一层（surface）里它们被遮住
 * 了。回退做的是同一件事，只是换上去的节点是一条**空内容的 `system/message`**：
 * 上游把空的后续 system 节点定义为「休眠、不投影成消息」，于是被遮住的那段在
 * 模型眼里就是凭空消失，不留一句「这里删过东西」。
 *
 * ## 为什么要等到下一步才写
 *
 * 持久化日志在重载时要过一道格式校验：`system/message` 必须落在一个**开着的
 * turn/step 里**。两轮之间追加，活会话照收不误，重载时却被判为日志损坏——那是
 * 整条会话打不开，比回退失败坏得多。所以 `_session/rewind` 本身只**记下截断点**，
 * 真正的替换事件在下一轮第一个 `step/start` 之后、同一步里写进去（见
 * `src/port/in-process.ts`）。这与 claude-agent-acp 的做法同构：rewind 记点，下一个
 * prompt 才把新分支落下来。
 *
 * ## 截断标记怎么认
 *
 * agent-loop 自己也会写空的 `system/message` 替换——系统提示词换了时把旧的后续
 * 节点清空。两者靠**被遮住的是什么**区分：上游那种只遮 system 节点，回退一定遮住
 * 了至少一个别的节点（被改的那条用户消息本身就是）。不另造事件类型、也不往消息里
 * 塞标记：前者会被持久化层的 fail-closed 词表拒掉，后者在上游的消息校验里没有
 * 位置。
 *
 * ## 线上的 cursor
 *
 * `before:<用户消息 id>`，与 claude-agent-acp / codex-acp 同形。id 是 `user/message`
 * 事件里那条消息自己的持久 id——`session/load` 重放时 `user_message_chunk.messageId`
 * 填的就是它，客户端原样送回来就能对上。
 * @module
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** cursor 的前缀：「在这条消息之前」。 */
export const REWIND_CURSOR_PREFIX = 'before:'

/**
 * 回退点落不到这条会话的某个可回退位置上。
 *
 * 对客户端来说几种情形是同一件事——这个 cursor 用不了——所以共用一个类型，
 * 协议层统一报 `-32602`。
 */
export class RewindPointUnresolved extends Error {
  override readonly name = 'RewindPointUnresolved'
}

/**
 * 从 cursor 里取出用户消息 id。
 * @param cursorId - 客户端送来的 cursor
 * @returns 消息 id
 * @throws 形状不对时抛 {@link RewindPointUnresolved}
 */
export function rewindCursorMessageId(cursorId: string): string {
  if (!cursorId.startsWith(REWIND_CURSOR_PREFIX)) {
    throw new RewindPointUnresolved(`not a rewind cursor: ${cursorId}`)
  }
  const id = cursorId.slice(REWIND_CURSOR_PREFIX.length)
  if (id.length === 0) throw new RewindPointUnresolved(`rewind cursor names no message: ${cursorId}`)
  return id
}

/** 一段被回退掉的日志：`[from, to)`，按 seq。 */
export interface RewoundRange {
  readonly from: number
  readonly to: number
}

/** 带 surface 替换的事件上那两个字段；类型上它们只挂在 surface 事件上。 */
interface ReplaceOp {
  readonly op: 'replace'
  readonly startSeq: number
  readonly endSeq: number
}

function replaceOpOf(event: SessionEvent): ReplaceOp | undefined {
  const op = (event as { surfaceOp?: unknown }).surfaceOp
  return typeof op === 'object' && op !== null && (op as { op?: unknown }).op === 'replace'
    ? (op as ReplaceOp)
    : undefined
}

function sourcesOf(event: SessionEvent): readonly number[] {
  return ((event as { sourceEventSeqs?: readonly number[] }).sourceEventSeqs ?? []) as readonly number[]
}

/**
 * 这条事件是不是回退写下的截断标记。
 * @param event - 候选事件
 * @param events - 同一条日志，按 seq 升序（seq 即下标）
 */
export function isRewindTombstone(event: SessionEvent, events: readonly SessionEvent[]): boolean {
  if (event.type !== 'system/message') return false
  if (event.data.message.content.length > 0) return false
  if (replaceOpOf(event) === undefined) return false
  return sourcesOf(event).some((seq) => {
    const shadowed = events[seq]
    return shadowed !== undefined && shadowed.type !== 'system/message'
  })
}

/** 往前找离 `seq` 最近的 `turn/start`（含自身）。 */
function turnStartAtOrBefore(events: readonly SessionEvent[], seq: number): number | undefined {
  for (let index = Math.min(seq, events.length - 1); index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/start') return index
  }
  return undefined
}

/**
 * 日志里被回退掉的全部区段。
 *
 * 每个截断标记遮住的是**从被改那一轮的 `turn/start` 起、到标记所在那一轮的
 * `turn/start` 为止**的一整段——中间的回合、命令、工具调用对用户来说都已经被
 * 撤回了。区段可能互相包含（先退到第 4 轮、再退到第 2 轮），调用方按「落在任一
 * 区段里就隐藏」处理即可。
 * @param events - 完整日志，按 seq 升序
 */
export function rewoundRanges(events: readonly SessionEvent[]): RewoundRange[] {
  const ranges: RewoundRange[] = []
  for (const event of events) {
    if (!isRewindTombstone(event, events)) continue
    const op = replaceOpOf(event)
    if (op === undefined) continue
    const from = turnStartAtOrBefore(events, op.startSeq)
    const to = turnStartAtOrBefore(events, event.seq)
    if (from === undefined || to === undefined || from >= to) continue
    ranges.push({ from, to })
  }
  return ranges
}

/**
 * 去掉被回退掉的事件——给人看的那份转录（`session/load` 重放）与按消息认人的
 * 地方（fork 分叉点）都只该看见这些。
 *
 * 模型那一侧**不需要**它：surface 已经把那段遮住了。
 * @param events - 完整日志，按 seq 升序
 * @param pendingCut - 已应答但还没落盘的截断点（`turn/start` 的 seq）
 */
export function visibleEvents(events: readonly SessionEvent[], pendingCut?: number): readonly SessionEvent[] {
  const ranges = rewoundRanges(events)
  if (ranges.length === 0 && pendingCut === undefined) return events
  return events.filter(
    (event) =>
      (pendingCut === undefined || event.seq < pendingCut) &&
      !ranges.some((range) => event.seq >= range.from && event.seq < range.to),
  )
}

/** 回退点解析的结果。 */
export type RewindTarget =
  | { readonly kind: 'ok'; readonly cutSeq: number; readonly targetSeq: number }
  | { readonly kind: 'beforeCompaction' }

/**
 * 把一条用户消息解析成截断点。
 *
 * 只有**某一轮的第一条用户输入**能当回退点：回合中途被 steer 进去的消息不行
 * （与 codex-acp 一致——退到半轮中间，那一轮的前半段归谁说不清）。第一轮也不行：
 * 它之前什么都没有，「退到它之前」就是清空会话，那是新建会话的事。
 * @param events - 完整日志，按 seq 升序
 * @param surfaceNodes - 当前 surface 节点，按模型可见顺序
 * @param messageId - 要改的那条用户消息的 id
 * @param pendingCut - 已应答但还没落盘的截断点
 * @returns 截断点（被改那一轮 `turn/start` 的 seq）与那条消息的 seq，或该消息已被压缩进摘要
 * @throws 认不出、已被回退掉、不是一轮的开头、或在第一轮时抛 {@link RewindPointUnresolved}
 */
export function resolveRewindTarget(
  events: readonly SessionEvent[],
  surfaceNodes: readonly number[],
  messageId: string,
  pendingCut?: number,
): RewindTarget {
  const target = events.find(
    (event) => event.type === 'user/message' && event.data.id === messageId && event.data.source.kind === 'user',
  )
  if (target === undefined) throw new RewindPointUnresolved(`message ${messageId} was not found in this session`)

  const visible = visibleEvents(events, pendingCut)
  if (!visible.includes(target)) {
    throw new RewindPointUnresolved(`message ${messageId} was already removed by an earlier rewind`)
  }

  const cutSeq = turnStartAtOrBefore(events, target.seq)
  if (cutSeq === undefined) throw new RewindPointUnresolved(`message ${messageId} is not inside a turn`)
  const steered = events
    .slice(cutSeq, target.seq)
    .some((event) => event.type === 'user/message' && event.data.source.kind === 'user')
  if (steered) {
    throw new RewindPointUnresolved(`message ${messageId} was steered into a running turn; rewind to the turn's first message`)
  }
  const earlierTurn = visible.some((event) => event.type === 'turn/end' && event.seq < cutSeq)
  if (!earlierTurn) {
    throw new RewindPointUnresolved(`message ${messageId} opens the conversation; there is nothing before it to keep`)
  }
  const closed = events.some((event) => event.type === 'turn/end' && event.seq > target.seq)
  if (!closed) throw new RewindPointUnresolved(`message ${messageId} sits in a turn that never closed`)

  // 认得出、也没被回退掉，却不在 surface 上——只可能是被压缩进摘要了。摘要里混着
  // 它与它之前的内容，遮掉摘要会连带丢掉不该丢的，留着摘要又等于没退。
  if (!surfaceNodes.includes(target.seq)) return { kind: 'beforeCompaction' }
  return { kind: 'ok', cutSeq, targetSeq: target.seq }
}

/** 截断标记要遮住的 surface 区间。 */
export interface TombstonePlan {
  readonly startSeq: number
  readonly endSeq: number
  /** 被遮住的全部节点，按 surface 顺序；上游要求替换事件逐个引用它们 */
  readonly shadowed: readonly number[]
}

/**
 * 算出截断标记该遮住哪一段 surface。
 *
 * 按 **surface 位置**取，不按 seq 取：压缩写下的摘要节点 seq 很大，位置却在很前
 * 面；按「seq 大于截断点」去挑会把一条更早历史的摘要一起遮掉。所以以被改的那条
 * 用户消息在 surface 里的**位置**为锚：往前只吸收同一轮里、以追加方式进来的节点
 * （回合开头的注入），往后一直取到当前这一轮之前。
 * @param events - 完整日志，按 seq 升序（seq 即下标）
 * @param surfaceNodes - 当前 surface 节点，按模型可见顺序
 * @param cutSeq - 被改那一轮的 `turn/start`
 * @param targetSeq - 被改那条用户消息的 seq
 * @param currentTurnStart - 正在开的这一轮的 `turn/start`；它自己的节点不能遮
 * @returns 要遮的区间；那条消息已经不在 surface 上（期间被压缩了）时 undefined
 */
export function planTombstone(
  events: readonly SessionEvent[],
  surfaceNodes: readonly number[],
  cutSeq: number,
  targetSeq: number,
  currentTurnStart: number,
): TombstonePlan | undefined {
  let start = surfaceNodes.indexOf(targetSeq)
  if (start < 0) return undefined
  while (start > 0) {
    const previous = surfaceNodes[start - 1] ?? -1
    const appended = (events[previous] as { surfaceOp?: unknown } | undefined)?.surfaceOp === 'append'
    if (previous <= cutSeq || previous >= targetSeq || !appended) break
    start -= 1
  }
  let end = surfaceNodes.length
  while (end > start && (surfaceNodes[end - 1] ?? 0) > currentTurnStart) end -= 1
  const shadowed = surfaceNodes.slice(start, end)
  const first = shadowed[0]
  const last = shadowed.at(-1)
  if (first === undefined || last === undefined) return undefined
  return { startSeq: first, endSeq: last, shadowed }
}
