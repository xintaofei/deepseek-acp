/**
 * 预测下一条输入（prompt suggestions）。
 *
 * 走真实 agent loop，只有模型是假的：取样那次请求（`purpose: 'prompt-suggestion'`）由假适配器
 * 单独应答（`suggestionReply`），不记进对话请求的计数。要证明的是：什么时候预测、发成什么
 * 形状、排在应答之后、什么时候撤回、旧的预测不会盖掉新的。
 */

import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, type InitializeRequest } from '@agentclientprotocol/sdk/unstable'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { createHarness, waitFor, type TestHarness } from './harness.js'
import { FAKE_MODEL, FAKE_PROVIDER } from './fake-llm.js'
import { clientSupportsPromptSuggestions } from '../src/protocol/initialize.js'
import {
  MAX_SUGGESTION_LENGTH,
  SUGGESTION_INSTRUCTION,
  parseSuggestion,
  promptSuggestionsEnabled,
} from '../src/protocol/prompt-suggestions.js'
import { readEnv } from '../src/launcher/boot.js'

const CWD = tmpdir()
const AIR = { jetbrains: { air: { version: 1 } } }
const AIR_FAILURE = { jetbrains: { air: { version: 1, capabilities: ['sessionFailure'] } } }
const AIR_REWIND = { jetbrains: { air: { version: 1, capabilities: ['sessionRewind'] } } }

let harness: TestHarness | undefined

afterEach(() => {
  harness?.disposeBridge()
  harness = undefined
})

type Capabilities = InitializeRequest['clientCapabilities']

async function boot(
  capabilities: Capabilities,
  options: Parameters<typeof createHarness>[0] = {},
): Promise<TestHarness> {
  const h = await createHarness(options)
  harness = h
  await h.acp.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: capabilities })
  return h
}

const air = (meta: Record<string, unknown> = AIR): Capabilities => ({ _meta: meta })
const standard: Capabilities = { session: { promptSuggestions: {} } } as Capabilities

async function newSession(h: TestHarness): Promise<string> {
  return (await h.acp.request('session/new', { cwd: CWD, mcpServers: [] })).sessionId
}

const prompt = (h: TestHarness, sessionId: string, text: string) =>
  h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })

const suggestion = (text: string | null): string => JSON.stringify({ suggestion: text })

/** AIR 形状：`session_info_update._meta.promptSuggestions` 的值，按到达顺序。 */
function metaSuggestions(h: TestHarness): unknown[] {
  return h.wire.flatMap(({ update }) => {
    const meta = update['_meta'] as Record<string, unknown> | undefined
    return update['sessionUpdate'] === 'session_info_update' && meta?.['promptSuggestions'] !== undefined
      ? [meta['promptSuggestions']]
      : []
  })
}

/** 标准形状：`prompt_suggestions_update` 的 `suggestions`，按到达顺序。 */
function standardSuggestions(h: TestHarness): unknown[] {
  return h.wire.flatMap(({ update }) =>
    update['sessionUpdate'] === 'prompt_suggestions_update' ? [update['suggestions']] : [],
  )
}

/** 让已经排上的宏任务与假适配器的取样都跑完。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 5))
}

/** 取样请求里最后一条消息的文本。 */
function lastText(request: GenerateOptions): string {
  const content = request.messages.at(-1)?.content as { type: string; text?: string }[]
  return content.map((block) => block.text ?? '').join('')
}

describe('TC-SUGG-01 AIR 客户端', () => {
  it('一轮答完发一条预测；排在这一轮的应答之后', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('跑一下测试')
    const sessionId = await newSession(h)

    await prompt(h, sessionId, '修一下这个 bug')
    await waitFor(() => metaSuggestions(h).length === 1, 5_000, 'suggestion')

    expect(metaSuggestions(h)).toEqual([{ suggestions: [{ text: '跑一下测试' }] }])
    // 这一轮的应答先写出去：之前到的预测会被当成这一轮还在进行时的更新。
    const responseAt = h.wireLog.findIndex(
      (m) => 'result' in m && (m['result'] as { stopReason?: string } | undefined)?.stopReason === 'end_turn',
    )
    const suggestionAt = h.wireLog.findIndex((m) => {
      const update = (m['params'] as { update?: Record<string, unknown> } | undefined)?.update
      return update?.['sessionUpdate'] === 'session_info_update' && update['_meta'] !== undefined
    })
    expect(responseAt).toBeGreaterThanOrEqual(0)
    expect(suggestionAt).toBeGreaterThan(responseAt)
    // AIR 客户端没声明 `session.promptSuggestions`：标准形状一条都不发。
    expect(standardSuggestions(h)).toEqual([])
  }, 30_000)

  it('取样照抄主请求：同一路由、同一工具表，消息是整段对话再接一条指令', async () => {
    const h = await boot(air(), { fs: true })
    const sessionId = await newSession(h)

    await prompt(h, sessionId, '修一下这个 bug')
    await waitFor(() => h.llm.suggestionRequests.length === 1, 5_000, 'sample')

    const request = h.llm.suggestionRequests[0]!
    const session = h.ctx.agents.get(sessionId as never)!.session
    expect(request.purpose).toBe('prompt-suggestion')
    expect(request.provider).toBe(FAKE_PROVIDER)
    expect(request.model).toBe(FAKE_MODEL)
    expect(request.sessionId).toBe(sessionId)
    expect(request.tools?.length).toBeGreaterThan(0)
    expect(request.tools).toEqual(session.requestHeader()?.tools)
    // 前缀与会话推导出的历史逐字一致（缓存命中靠它），最后才是那条指令。
    expect(request.messages.slice(0, -1)).toEqual(session.deriveMessages())
    expect(request.messages.at(-1)?.role).toBe('user')
    expect(lastText(request)).toBe(SUGGESTION_INSTRUCTION)
    const history = h.llm.historiesUsed[0]!
    expect(history.some((line) => line.includes('修一下这个 bug'))).toBe(true)
    expect(request.messages.some((m) => m.role === 'assistant')).toBe(true)
    // 取样不算对话请求，也不进会话日志。
    expect(h.llm.calls).toBe(1)
    expect(
      session.snapshotEvents().some((e) => e.type === 'user/message' && JSON.stringify(e.data).includes('app-generated')),
    ).toBe(false)
  }, 30_000)

  it('下一个 prompt 先撤回，排在这一轮的任何更新之前；手上没有时不发撤回', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('跑一下测试')
    const sessionId = await newSession(h)

    await prompt(h, sessionId, '第一轮')
    await waitFor(() => metaSuggestions(h).length === 1, 5_000, 'first suggestion')
    // 第一轮之前客户端手上什么都没有：没有撤回。
    expect(metaSuggestions(h)).toEqual([{ suggestions: [{ text: '跑一下测试' }] }])

    h.llm.suggestionReply = suggestion(null)
    const before = h.wire.length
    await prompt(h, sessionId, '跑一下测试')
    await waitFor(() => h.llm.suggestionRequests.length === 2, 5_000, 'second sample')
    await settle()

    // 第二轮预测为 null：撤回过了，手上已经是空的，不再发。
    expect(metaSuggestions(h)).toEqual([{ suggestions: [{ text: '跑一下测试' }] }, { suggestions: [] }])
    const turn = h.wire.slice(before).map(({ update }) => update['sessionUpdate'])
    expect(turn[0]).toBe('session_info_update')
    expect(turn.indexOf('agent_message_chunk')).toBeGreaterThan(0)
  }, 30_000)
})

describe('TC-SUGG-02 标准形状与能力位', () => {
  it('声明了 session.promptSuggestions：发 prompt_suggestions_update，撤回是空列表', async () => {
    const h = await boot(standard)
    h.llm.suggestionReply = suggestion('Run the tests')
    const sessionId = await newSession(h)

    await prompt(h, sessionId, 'Fix the bug')
    await waitFor(() => standardSuggestions(h).length === 1, 5_000, 'suggestion')
    expect(standardSuggestions(h)).toEqual([[{ prompt: [{ type: 'text', text: 'Run the tests' }] }]])
    expect(metaSuggestions(h)).toEqual([])

    h.llm.suggestionReply = suggestion(null)
    await prompt(h, sessionId, 'Run the tests')
    expect(standardSuggestions(h)).toEqual([[{ prompt: [{ type: 'text', text: 'Run the tests' }] }], []])
  }, 30_000)

  it('两种都收的客户端两种都发', async () => {
    const h = await boot({ ...standard, _meta: AIR } as Capabilities)
    h.llm.suggestionReply = suggestion('Run the tests')
    const sessionId = await newSession(h)

    await prompt(h, sessionId, 'Fix the bug')
    await waitFor(() => standardSuggestions(h).length === 1 && metaSuggestions(h).length === 1, 5_000, 'both')
  }, 30_000)

  it('哪种都不收的客户端：不取样，一条都不发', async () => {
    const h = await boot({})
    h.llm.suggestionReply = suggestion('Run the tests')
    const sessionId = await newSession(h)

    await prompt(h, sessionId, 'Fix the bug')
    await settle()
    expect(h.llm.suggestionRequests).toEqual([])
    expect(standardSuggestions(h)).toEqual([])
    expect(metaSuggestions(h)).toEqual([])
  }, 30_000)

  it('配置关掉（DEEPSEEK_ACP_PROMPT_SUGGESTIONS=false）：不取样', async () => {
    const h = await boot(air(), { config: { promptSuggestions: false } })
    h.llm.suggestionReply = suggestion('Run the tests')
    const sessionId = await newSession(h)

    await prompt(h, sessionId, 'Fix the bug')
    await settle()
    expect(h.llm.suggestionRequests).toEqual([])
    expect(metaSuggestions(h)).toEqual([])
  }, 30_000)
})

describe('TC-SUGG-03 不预测的回合', () => {
  it('失败的回合（AIR sessionFailure：应答照常 end_turn）', async () => {
    const h = await boot(air(AIR_FAILURE))
    h.llm.suggestionReply = suggestion('Run the tests')
    const sessionId = await newSession(h)

    h.llm.failWith = new Error('boom')
    const response = await prompt(h, sessionId, 'Fix the bug')
    expect(response.stopReason).toBe('end_turn')
    await settle()
    expect(h.llm.suggestionRequests).toEqual([])
  }, 30_000)

  it('拒答的回合（应答照常 end_turn，回合以错误收尾）', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('Run the tests')
    h.llm.errorFinishOnce = { code: 'CONTENT_REFUSED', message: 'Content Exists Risk' }
    const sessionId = await newSession(h)

    const response = await prompt(h, sessionId, 'Fix the bug')
    expect(response.stopReason).toBe('end_turn')
    await settle()
    expect(h.llm.suggestionRequests).toEqual([])
  }, 30_000)

  it('被截断的回合', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('Run the tests')
    h.llm.finishWith = { kind: 'max-tokens' } as never
    const sessionId = await newSession(h)

    const response = await prompt(h, sessionId, 'Fix the bug')
    expect(response.stopReason).toBe('max_tokens')
    await settle()
    expect(h.llm.suggestionRequests).toEqual([])
  }, 30_000)

  it('取消的回合', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('Run the tests')
    h.llm.delayMs = 200
    const sessionId = await newSession(h)

    const pending = prompt(h, sessionId, 'Fix the bug')
    await waitFor(() => h.llm.calls === 1, 5_000, 'turn started')
    await h.acp.notify('session/cancel', { sessionId })
    expect((await pending).stopReason).toBe('cancelled')
    await settle()
    expect(h.llm.suggestionRequests).toEqual([])
  }, 30_000)

  it('plan mode 下的回合', async () => {
    const h = await createHarness({ planMode: true, clientMeta: AIR })
    harness = h
    h.llm.suggestionReply = suggestion('Run the tests')
    const sessionId = await newSession(h)
    await h.acp.request('session/set_mode', { sessionId, modeId: 'plan' })

    await prompt(h, sessionId, 'Plan the fix')
    await settle()
    expect(h.llm.suggestionRequests).toEqual([])
  }, 30_000)

  it('命令（/mcp 这类不进模型的）：不预测，但照样撤回手上的', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('Run the tests')
    const { sessionId } = await h.acp.request('session/new', {
      cwd: CWD,
      mcpServers: [{ name: 'broken', command: '/nonexistent/mcp-server', args: [], env: [] }],
    })

    await prompt(h, sessionId, 'Fix the bug')
    await waitFor(() => metaSuggestions(h).length === 1, 5_000, 'suggestion')

    await prompt(h, sessionId, '/mcp')
    await settle()
    expect(h.llm.suggestionRequests).toHaveLength(1)
    expect(metaSuggestions(h)).toEqual([{ suggestions: [{ text: 'Run the tests' }] }, { suggestions: [] }])
  }, 30_000)
})

describe('TC-SUGG-04 作废与撤回', () => {
  it('新的 prompt 作废还在跑的取样（取消即刻生效）', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('stale')
    h.llm.suggestionDelayMs = 300
    const sessionId = await newSession(h)

    await prompt(h, sessionId, '第一轮')
    await waitFor(() => h.llm.suggestionRequests.length === 1, 5_000, 'first sample')
    await prompt(h, sessionId, '第二轮')
    expect(h.llm.suggestionsAborted).toBe(1)
  }, 30_000)

  it('新的 prompt 作废还在跑的取样：取消没赶上，旧结果回来了也不发', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('stale')
    h.llm.suggestionDelayMs = 300
    h.llm.suggestionIgnoresAbort = true
    const sessionId = await newSession(h)

    await prompt(h, sessionId, '第一轮')
    await waitFor(() => h.llm.suggestionRequests.length === 1, 5_000, 'first sample')

    h.llm.suggestionDelayMs = 0
    h.llm.suggestionReply = suggestion('fresh')
    await prompt(h, sessionId, '第二轮')
    await waitFor(() => metaSuggestions(h).length === 1, 5_000, 'fresh suggestion')
    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(metaSuggestions(h)).toEqual([{ suggestions: [{ text: 'fresh' }] }])
  }, 30_000)

  it('关掉会话作废还在跑的取样，什么都不发', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('late')
    h.llm.suggestionDelayMs = 200
    const sessionId = await newSession(h)

    await prompt(h, sessionId, 'Fix the bug')
    await waitFor(() => h.llm.suggestionRequests.length === 1, 5_000, 'sample')
    await h.acp.request('session/close', { sessionId })
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(h.llm.suggestionsAborted).toBe(1)
    expect(metaSuggestions(h)).toEqual([])
  }, 30_000)

  it('连接断开（bridge 卸载）作废还在跑的取样', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('late')
    h.llm.suggestionDelayMs = 200
    const sessionId = await newSession(h)

    await prompt(h, sessionId, 'Fix the bug')
    await waitFor(() => h.llm.suggestionRequests.length === 1, 5_000, 'sample')
    h.disposeBridge()
    harness = undefined
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(h.llm.suggestionsAborted).toBe(1)
  }, 30_000)

  it('回退成功撤回预测', async () => {
    const h = await boot(air(AIR_REWIND))
    h.llm.suggestionReply = suggestion('Run the tests')
    const sessionId = await newSession(h)

    await prompt(h, sessionId, 'first')
    await waitFor(() => metaSuggestions(h).length === 1, 5_000, 'first suggestion')
    h.llm.suggestionReply = suggestion('Ship it')
    await prompt(h, sessionId, 'second')
    await waitFor(() => metaSuggestions(h).length === 3, 5_000, 'second suggestion')

    const events = h.ctx.agents.get(sessionId as never)!.session.snapshotEvents()
    const second = events.find(
      (e) => e.type === 'user/message' && e.data.source.kind === 'user' && JSON.stringify(e.data.content).includes('second'),
    )!
    const result = await h.acp.request<{ rewound: boolean }>('_session/rewind', {
      sessionId,
      cursorId: `before:${(second.data as { id: string }).id}`,
    })
    expect(result.rewound).toBe(true)
    expect(metaSuggestions(h).at(-1)).toEqual({ suggestions: [] })
  }, 30_000)

  it('取样没有正常答完（被截断）：不发', async () => {
    const h = await boot(air())
    h.llm.suggestionReply = suggestion('Run the tests')
    h.llm.suggestionFinish = { kind: 'max-tokens' } as never
    const sessionId = await newSession(h)

    await prompt(h, sessionId, 'Fix the bug')
    await waitFor(() => h.llm.suggestionRequests.length === 1, 5_000, 'sample')
    await settle()
    expect(metaSuggestions(h)).toEqual([])
  }, 30_000)

  it('取样失败：不发、记一行，下一轮照常', async () => {
    const h = await boot(air())
    h.llm.suggestionFailure = { message: 'rate limited', code: 'RATE_LIMIT' }
    const sessionId = await newSession(h)

    await prompt(h, sessionId, 'first')
    await waitFor(() => h.logs.some((l) => l.text.includes('prompt suggestion failed')), 5_000, 'warning')
    expect(metaSuggestions(h)).toEqual([])

    h.llm.suggestionFailure = undefined
    h.llm.suggestionReply = suggestion('Run the tests')
    await prompt(h, sessionId, 'second')
    await waitFor(() => metaSuggestions(h).length === 1, 5_000, 'suggestion')
  }, 30_000)
})

describe('TC-SUGG-05 解析与开关', () => {
  it('parseSuggestion：只认 JSON 里的字符串，压成一行，超长或空白不要', () => {
    expect(parseSuggestion('{"suggestion":"Run the tests"}')).toBe('Run the tests')
    expect(parseSuggestion('```json\n{"suggestion":"Run the tests"}\n```')).toBe('Run the tests')
    expect(parseSuggestion(JSON.stringify({ suggestion: '  a\n  b  ' }))).toBe('a b')
    expect(parseSuggestion('{"suggestion":null}')).toBeNull()
    expect(parseSuggestion('{"suggestion":"   "}')).toBeNull()
    expect(parseSuggestion('{"suggestion":42}')).toBeNull()
    expect(parseSuggestion('Run the tests')).toBeNull()
    expect(parseSuggestion('null')).toBeNull()
    expect(parseSuggestion(undefined)).toBeNull()
    expect(parseSuggestion(JSON.stringify({ suggestion: 'x'.repeat(MAX_SUGGESTION_LENGTH) }))).toHaveLength(
      MAX_SUGGESTION_LENGTH,
    )
    expect(parseSuggestion(JSON.stringify({ suggestion: 'x'.repeat(MAX_SUGGESTION_LENGTH + 1) }))).toBeNull()
  })

  it('环境变量：默认开，只有 false 关', () => {
    expect(promptSuggestionsEnabled({})).toBe(true)
    expect(promptSuggestionsEnabled({ DEEPSEEK_ACP_PROMPT_SUGGESTIONS: 'true' })).toBe(true)
    expect(promptSuggestionsEnabled({ DEEPSEEK_ACP_PROMPT_SUGGESTIONS: ' False ' })).toBe(false)
    expect(readEnv({}).promptSuggestions).toBe(true)
    expect(readEnv({ DEEPSEEK_ACP_PROMPT_SUGGESTIONS: 'false' }).promptSuggestions).toBe(false)
  })

  it('能力位：对象才算声明', () => {
    const of = (promptSuggestions: unknown) =>
      clientSupportsPromptSuggestions({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { session: { promptSuggestions } } as NonNullable<Capabilities>,
      })
    expect(of({})).toBe(true)
    expect(of(null)).toBe(false)
    expect(of(undefined)).toBe(false)
    expect(of(true)).toBe(false)
  })
})
