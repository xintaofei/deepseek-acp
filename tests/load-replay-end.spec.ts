/**
 * AIR `loadReplayEnd`：`session/load` 重放完、应答之前的结束标记。
 */

import { describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, type ClientCapabilities } from '@agentclientprotocol/sdk/unstable'
import { createHarness, type TestHarness } from './harness.js'
import { realTempDir } from './temp-dir.js'

type RawUpdate = Record<string, unknown>

const MARKER = { sessionUpdate: 'session_info_update', _meta: { jetbrains: { air: { version: 1, loadReplayEnd: true } } } }

async function recordSession(root: string, cwd: string, turns: readonly string[]): Promise<string> {
  const h = await createHarness({ sessionsRoot: root })
  const { sessionId } = await h.acp.request('session/new', { cwd, mcpServers: [] })
  for (const text of turns) await h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
  await h.retire()
  return sessionId
}

async function load(
  root: string,
  cwd: string,
  sessionId: string,
  capabilities: ClientCapabilities,
): Promise<{ h: TestHarness; seen: RawUpdate[]; echoed: unknown }> {
  const h = await createHarness({ sessionsRoot: root })
  const seen: RawUpdate[] = []
  h.onUpdate((update) => seen.push(update as RawUpdate))
  const init = await h.acp.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: capabilities })
  await h.acp.request('session/load', { sessionId, cwd, mcpServers: [] })
  return { h, seen, echoed: init._meta }
}

describe('AIR loadReplayEnd', () => {
  const air = { _meta: { jetbrains: { air: { version: 1, capabilities: ['loadReplayEnd'] } } } }

  it('声明了的客户端：标记排在全部重放之后；握手应答里不回声它', async () => {
    const root = realTempDir('dsacp-lre-')
    const cwd = realTempDir('dsacp-lre-ws-')
    const sessionId = await recordSession(root, cwd, ['first', 'second'])

    const { h, seen, echoed } = await load(root, cwd, sessionId, air)
    expect(seen.filter((u) => u['sessionUpdate'] === 'user_message_chunk')).toHaveLength(2)
    expect(seen.at(-1)).toEqual(MARKER)
    expect(seen.filter((u) => JSON.stringify(u).includes('loadReplayEnd'))).toHaveLength(1)
    expect((echoed as { jetbrains?: unknown } | undefined)?.jetbrains).toBeUndefined()
    h.disposeBridge()
  }, 30_000)

  it('没声明的客户端拿不到', async () => {
    const root = realTempDir('dsacp-lre-')
    const cwd = realTempDir('dsacp-lre-ws-')
    const sessionId = await recordSession(root, cwd, ['first'])
    const { h, seen } = await load(root, cwd, sessionId, {})
    expect(seen.filter((u) => JSON.stringify(u).includes('loadReplayEnd'))).toEqual([])
    h.disposeBridge()
  }, 30_000)
})
