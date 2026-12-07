/**
 * 一次 prompt 的花费：`PromptResponse.usage` 与 `_meta.quota`（JetBrains 共享键）。
 *
 * 假模型每一步报 input 100 / cacheRead 30 / cacheWrite 5 / output 20 / reasoning 8，
 * 没给 totalTokens，所以每步总量按不相交的四项相加 = 155。
 */

import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { createHarness } from './harness.js'
import { FAKE_MODEL, FAKE_MODEL_ALT } from './fake-llm.js'
import { MODEL_OPTION } from '../src/config/options.js'
import { realTempDir } from './temp-dir.js'

const ONE_STEP = {
  totalTokens: 155,
  inputTokens: 100,
  cachedInputTokens: 30,
  cacheWriteInputTokens: 5,
  outputTokens: 20,
  reasoningOutputTokens: 8,
}

describe('PromptResponse 的花费', () => {
  it('一步的回合：usage 与 quota 都是这一步的记账', async () => {
    const h = await createHarness()
    const { sessionId } = await h.acp.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    const res = await h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] })

    expect(res.usage).toEqual({
      totalTokens: 155,
      inputTokens: 100,
      outputTokens: 20,
      thoughtTokens: 8,
      cachedReadTokens: 30,
      cachedWriteTokens: 5,
    })
    expect(res._meta).toEqual({
      quota: { token_count: ONE_STEP, model_usage: [{ model: FAKE_MODEL, token_count: ONE_STEP }] },
    })
    h.disposeBridge()
  })

  it('多步的回合（中途 steer 出第二步）：各步相加，不是取最后一步', async () => {
    const h = await createHarness()
    const { sessionId } = await h.acp.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    h.llm.duringTurn = async () => {
      if (h.llm.calls !== 1) return
      await h.acp.request('_session/steering', { sessionId, prompt: [{ type: 'text', text: 'more' }] })
    }
    const res = await h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] })

    expect(h.llm.calls).toBe(2)
    expect(res.usage?.totalTokens).toBe(310)
    expect((res._meta as { quota: { token_count: { outputTokens: number } } }).quota.token_count.outputTokens).toBe(40)
    h.disposeBridge()
  })

  it('没发出模型请求的命令：没有 usage，quota 的 token_count 为 null', async () => {
    const h = await createHarness({ planMode: true })
    const { sessionId } = await h.acp.request('session/new', { cwd: realTempDir('dsacp-quota-'), mcpServers: [] })
    const res = await h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/plan' }] })

    expect(h.llm.calls).toBe(0)
    expect(res.usage).toBeUndefined()
    expect(res._meta).toEqual({ quota: { token_count: null, model_usage: [] } })
    h.disposeBridge()
  }, 30_000)

  it('请求跑着的时候换了模型：这一步仍记在实际产出它的模型名下', async () => {
    const h = await createHarness()
    const { sessionId } = await h.acp.request('session/new', { cwd: tmpdir(), mcpServers: [] })
    h.llm.duringTurn = async () => {
      await h.acp.request('session/set_config_option', {
        sessionId: sessionId as never,
        configId: MODEL_OPTION as never,
        value: FAKE_MODEL_ALT as never,
      })
    }
    const res = await h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] })

    expect(h.llm.modelsUsed).toEqual([FAKE_MODEL])
    const usage = (res._meta as { quota: { model_usage: { model: string }[] } }).quota.model_usage
    expect(usage.map((entry) => entry.model)).toEqual([FAKE_MODEL])
    h.disposeBridge()
  })
})
