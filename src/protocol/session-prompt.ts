/**
 * `session/prompt` —— 提交一轮并等待其结算。
 *
 * 结算规则是本文件的核心，也是最容易做错的地方：
 * **必须等 whole-agent idle，而不是 turn/end**。steering 与注入工作可能在
 * idle 之前继续贡献消息，只看 turn/end 会提前结算（详设 §6.2）。
 * @module
 */

import type { PromptRequest, PromptResponse, StopReason } from '@agentclientprotocol/sdk/unstable'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Bridge } from '../bridge.js'
import { invalidParams, internalError } from '../codec/errors.js'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  acpPromptToParts,
  acpPromptToText,
  promptHasUnsupportedContent,
  promptImages,
} from '../codec/prompt.js'
import { turnEndToStopReason } from '../codec/stop-reason.js'
import type { CommandOutcome, EncodedImage } from '../port/types.js'
import { mcpCommandReply, parseMcpCommand } from './mcp-status.js'
import { UsageTally } from '../mapping/quota.js'
import { sessionFailureMeta } from '../mapping/session-failure.js'
import type { InflightPrompt, SessionRecord } from '../session/table.js'

/**
 * 若这一行是已注册的 slash 命令就执行它，否则交还给模型（US-18）。
 *
 * 命令**不触发模型请求**是它的全部意义，但「执行完就结束」并不总是对：`/plan
 * 帮我设计 X` 会先开 plan mode，再把消息 steer 进去起一个真回合。所以两种情况
 * 都等整体静默——没起回合时 `whenIdle` 立即返回，起了就正常等它跑完。
 *
 * 命令的产出（成功文本或失败原因）不在这里发：它已经作为 `command/done` 写进
 * 会话日志，由事件映射统一呈现，实时与重放因此是同一份内容。
 * @param bridge - 运行时
 * @param record - 会话记录
 * @param line - 用户输入的整行
 * @param onArmed - 确认是命令、槽位仍由它占着时调用一次，见 {@link handlePrompt}
 * @returns 命令已处理时返回应答；**不是命令时返回 undefined**
 */
async function runCommand(
  bridge: Bridge,
  record: SessionRecord,
  line: string,
  onArmed: (() => void) | undefined,
): Promise<PromptResponse | undefined> {
  const commands = bridge.port.commands
  if (commands === undefined) return undefined

  // executor 是同步跑的，所以这两个引用在下一行就已就位。
  let settle!: (reason: StopReason) => void
  let fail!: (error: Error) => void
  const settled = new Promise<StopReason>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  const inflight: InflightPrompt = {
    messageId: undefined,
    anyTurn: true,
    usage: new UsageTally(),
    turn: undefined,
    endReason: undefined,
    resolve: settle,
    reject: fail,
  }
  // 先武装槽位再执行：命令可能同步起一个回合，晚装就错过了它的 turn/end；
  // 这也让 `session/cancel` 在命令跑着的时候有东西可结算。
  record.inflight = inflight

  let outcome: CommandOutcome | undefined
  try {
    outcome = await commands.run(record.handle.agent, line, new AbortController().signal)
  } catch (error: unknown) {
    // 槽位必须还回去，否则该会话此后每个 prompt 都被判为「已有在途」而永久拒绝。
    record.inflight = undefined
    const detail = error instanceof Error ? error.message : String(error)
    throw internalError(`command failed: ${detail}`)
  }
  // 语法不符或名字未注册：当作普通文本交给模型。用户打的 `/usr/bin/env 是什么`
  // 不该被命令面吞掉。
  if (outcome === undefined) {
    record.inflight = undefined
    return undefined
  }
  onArmed?.()

  void bridge.port.driver.whenIdle(record.handle.agent).then(() => {
    // 槽位可能已被取消或错误路径提前结算。
    if (record.inflight !== inflight) return
    record.inflight = undefined
    // 没有相关联的回合结束 —— 这条命令根本没起回合（`/plan off` 就是如此），
    // 按正常结束处理；prompt 路径下同样的情况意味着入队被丢弃，按取消处理。
    const end = inflight.endReason
    settle(end === undefined ? 'end_turn' : turnEndToStopReason(end))
  }, (error: unknown) => {
    if (record.inflight !== inflight) return
    record.inflight = undefined
    const detail = error instanceof Error ? error.message : String(error)
    // 也记一行：这条错误唯一的去处是客户端，而它可能只显示「命令失败」甚至
    // 直接吞掉。落盘失败是部署侧的事故（盘满、根目录不可写），运维要在
    // stderr 里看得见它。
    bridge.warn(`command completion failed: ${detail}`)
    fail(internalError(`command completion failed: ${detail}`))
  })
  const stopReason = await settled
  return finish(stopReason, inflight)
}

/**
 * 拼出应答：stop reason、这一轮的花费（`usage` 与 `_meta.quota`，见 mapping/quota.ts），
 * 以及失败时的 AIR `sessionFailure` 记录。
 *
 * 失败记录放进 `_meta` 是 codex-acp 在 ACP v1 上定下的位置：prompt 照常以 `end_turn`
 * 应答，不再是一个 JSON-RPC 错误，客户端在转录里那条记录旁边给出「重试 / 新会话」。
 */
function finish(stopReason: StopReason, inflight: InflightPrompt): PromptResponse {
  const usage = inflight.usage.usage()
  // 被取消的应答不带失败记录：`session/cancel` 在带外结算，可能正赶在失败那一轮落盘的
  // 时候——那时这条记录还没进日志。它已经作为 `session_info_update` 实时发过了，不丢。
  const failure = inflight.failure === undefined || stopReason === 'cancelled' ? undefined : inflight.failure
  return {
    stopReason,
    ...(usage === undefined ? {} : { usage }),
    _meta: { ...inflight.usage.quota(), ...(failure === undefined ? {} : sessionFailureMeta(failure)) },
  }
}

/**
 * 校验并落盘这一轮的图片（US-23）。
 *
 * 三道关，每一道拒绝的理由都不一样，因此错误信息也不该一样：
 *
 *  1. **组合没挂附件服务** —— 这个部署根本处理不了图片。`promptCapabilities.image`
 *     此时报 false，规矩的客户端不会走到这里。
 *  2. **会话当前这条路由收不了图** —— 部署能处理，但用户选中的模型是纯文本的。
 *     这是唯一一个用户自己能解决的情况，所以信息里要说出怎么解决。**逐次检查**：
 *     阶段 1 之后模型可以中途换，建会话时的答案不作数。
 *  3. **准入被拒**（太大、张数超限、不是真的 PNG、base64 不规范）—— 上游的
 *     `AttachmentError` 已经把原因写清楚了，原样转出去。
 * @param bridge - 运行时
 * @param record - 会话记录
 * @param pending - 待准入的图片，按线序
 * @returns 与入参同序的附件引用；没有图片时空数组
 */
export async function admitImages(
  bridge: Bridge,
  record: SessionRecord,
  pending: readonly EncodedImage[],
): Promise<readonly ImageAttachmentRef[]> {
  if (pending.length === 0) return []
  const plane = bridge.port.images
  if (plane === undefined) {
    throw invalidParams('image prompts are unavailable: no attachment store is composed')
  }

  const provider = record.handle.controls.provider()
  const model = record.handle.controls.model()
  if (provider === undefined || model === undefined) {
    throw internalError('image prompts require a resolved provider/model route')
  }
  if (!(await plane.accepts(provider, model))) {
    // 说出模型名，因为下拉框里显示的就是它——只说「当前模型不支持」会让用户
    // 去翻是哪个。上游适配器对这种情况也会拒绝，但那是在请求路上抛的
    // `UNSUPPORTED_CONTENT`，表现为一个失败的回合而不是一次被拒的请求。
    throw invalidParams(
      `model "${model}" does not accept image input; switch to a vision-capable model in this session's model selector`,
    )
  }

  try {
    return await plane.admit(pending)
  } catch (error: unknown) {
    // 准入失败一律算调用方的输入问题：能走到这一步说明服务在、路由也对，剩下
    // 的只可能是这批字节本身不合格。
    throw invalidParams(error instanceof Error ? error.message : String(error))
  }
}

/**
 * 校验一组 prompt 内容块，拆出文本与待准入的图片。
 *
 * `session/prompt` 与 `_session/steering` 收的是同一种内容，拒绝规则也必须是
 * 同一套——各写一遍迟早会出现「prompt 拒的东西 steer 能塞进去」。
 * @param prompt - 客户端送来的内容块
 * @returns 拼好的文本与按线序的图片
 * @throws 有不支持的内容或内容为空时抛 `-32602`
 */
export function readPromptContent(prompt: PromptRequest['prompt']): {
  readonly text: string
  readonly pendingImages: readonly EncodedImage[]
} {
  // AC-G2：不支持的内容显式拒绝，不静默丢弃。
  if (promptHasUnsupportedContent(prompt)) {
    throw invalidParams('only text, image, resource_link and embedded resource prompt content is supported')
  }
  const pendingImages = promptImages(prompt)
  const text = acpPromptToText(prompt)
  // 有图片时文本可以是空的——「这张图里是什么」用户完全可能只贴一张图。
  if (pendingImages.length === 0 && text.trim().length === 0) throw invalidParams('empty prompt')
  return { text, pendingImages }
}

/**
 * @param bridge - 运行时
 * @param params - ACP 请求
 * @param onArmed - 这一轮**占住在途槽位**之后调用一次（命令路径则是确认为命令
 *   之后）。`_session/steering` 在空闲会话上起新回合时靠它决定何时应答：此后再来
 *   的 steer 能看到这一轮并注入，而在此之前失败的话错误还能原样交给 steer 请求。
 * @returns 该轮的 stop reason
 */
export async function handlePrompt(
  bridge: Bridge,
  params: PromptRequest,
  onArmed?: () => void,
): Promise<PromptResponse> {
  bridge.assertOpen()

  const record = bridge.table.get(SessionId(params.sessionId))
  if (record === undefined) throw invalidParams(`unknown session: ${params.sessionId}`)

  // I1：每会话至多一个在途 prompt。
  if (record.inflight !== undefined) {
    throw invalidParams('a prompt is already in flight for this session')
  }
  const { text, pendingImages } = readPromptContent(params.prompt)

  // 不驱动已退休的 agent：agent-loop 单独重载会释放其 agent，而本表的记录
  // 仍在；已释放的机器会静默接受入队，prompt 将永不结算。
  if (!bridge.port.sessions.isLive(record.handle.agent)) {
    throw internalError('prompt was not queued: the agent was disposed outside the bridge')
  }

  // 新的输入用掉了输入框里的预测（命令也算：用户没接受它），而手上那条是为上一轮之后预测的。
  // 撤回排在这一轮的任何更新之前。
  record.suggestions?.clear()

  // 命令面优先：`/` 开头且解析得到的输入不进模型（US-18）。判定交给上游的
  // 注册表，本层不自己认斜杠——两处各判一次迟早会分叉。
  //
  // **带图片的输入不走命令面**：命令的入参是那一行文本，图片在那里没有落点，
  // 而把它默默丢掉正是 AC-G2 要禁止的事。
  if (pendingImages.length === 0) {
    // `/mcp` 是本层自己的命令：MCP server 是协议层挂的，上游的命令注册表不知道它们。
    // 只在会话挂了 server 时认——斜杠目录里也只在那时列出它，没挂的会话照旧交给模型。
    const mcpArgs = record.mcp.length > 0 ? parseMcpCommand(text) : undefined
    if (mcpArgs !== undefined) {
      onArmed?.()
      // 只发给客户端、不进日志：这是此刻的状态，不是对话的一部分，重放时不该再出现。
      bridge.notify(record.acpSessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: mcpCommandReply(record.mcp, mcpArgs) },
      })
      return { stopReason: 'end_turn', _meta: new UsageTally().quota() }
    }
    const asCommand = await runCommand(bridge, record, text, onArmed)
    if (asCommand !== undefined) return asCommand
  }

  const admitted = await admitImages(bridge, record, pendingImages)

  // 先构造消息以拿到 id，再武装槽位，最后才入队：监听器驱动的同步回合可能
  // 在入队调用返回前就跑完，槽位晚装或 id 未知都会错过相关性。
  const pending = bridge.port.driver.prepare(acpPromptToParts(params.prompt, admitted))

  let inflight!: InflightPrompt
  const stopReason = await new Promise<StopReason>((resolve, reject) => {
    inflight = {
      messageId: pending.messageId,
      anyTurn: false,
      usage: new UsageTally(),
      turn: undefined,
      endReason: undefined,
      resolve,
      reject,
    }
    record.inflight = inflight

    try {
      pending.submit(record.handle.agent)
    } catch (error: unknown) {
      // 入队同步失败必须释放槽位，否则该会话此后每个 prompt 都会被判为
      // 「已有在途」而永久拒绝。
      record.inflight = undefined
      const detail = error instanceof Error ? error.message : String(error)
      throw internalError(`prompt was not queued: ${detail}`)
    }
    onArmed?.()

    void bridge.port.driver.whenIdle(record.handle.agent).then(() => {
      // 槽位可能已被取消或错误路径提前结算。
      if (record.inflight !== inflight) return
      record.inflight = undefined
      const end = inflight.endReason
      if (end === undefined) {
        // 无相关联的回合结束——入队被丢弃，按取消处理。
        inflight.resolve('cancelled')
        return
      }
      inflight.resolve(turnEndToStopReason(end))
    }, (error: unknown) => {
      if (record.inflight !== inflight) return
      record.inflight = undefined
      const detail = error instanceof Error ? error.message : String(error)
      // 同 runCommand：错误只发给客户端的话，一次持久化事故在 agent 这侧不留
      // 任何痕迹。
      bridge.warn(`prompt completion failed: ${detail}`)
      inflight.reject(internalError(`prompt completion failed: ${detail}`))
    })
  })

  const response = finish(stopReason, inflight)
  if (shouldPredict(bridge, record, stopReason, inflight)) record.suggestions?.turnCompleted()
  return response
}

/**
 * 这一轮之后要不要预测下一条输入：只在正常答完时。出错、拒答、被截断、取消的回合都不预测；plan mode 下也不——那时用户下一步是批准或改计划，
 * 不是一条新的请求。会话在这一轮里被关掉的也不。
 */
function shouldPredict(bridge: Bridge, record: SessionRecord, stopReason: StopReason, inflight: InflightPrompt): boolean {
  // 只看 stop reason 不够：出错、拒答都映射成 `end_turn`。只看回合的结束原因也不够：
  // `session/cancel` 可能赶在 turn/end 之后、整体静默之前到，应答是 `cancelled`。
  if (stopReason !== 'end_turn' || inflight.endReason?.kind !== 'completed') return false
  if (bridge.table.get(record.acpSessionId) !== record) return false
  const mode = bridge.port.modes?.get(record.handle.agent)
  return !(mode?.pending ?? mode?.active ?? false)
}
