/**
 * TC-OPTIONS-* —— `session/options` 与建会话时的初始配置值（`sessionCapabilities.options`）。
 *
 * 两半是一件事：客户端先用 `session/options` 拿到「会话开出来时的选项」画下拉框
 * （Codeg 的「推荐」标记看的就是这里的 `currentValue`），用户选好之后，选择随
 * `session/new` 的 `configOptions` 一起送来。所以钉的是：
 *
 * - `session/options` 报的与 `session/new` / `session/load` 真正给出的**一字不差**；
 * - 它不建会话、不恢复会话、不发 `session/update`；
 * - 初始值等于「建好之后逐条 `set_config_option`」，不收的一律忽略而不是拒绝，
 *   只有重复的 `configId` 是 `-32602`；结果随应答回去，不发 `config_option_update`。
 */

import { describe, expect, it } from 'vitest'
import type { SessionConfigOption } from '@agentclientprotocol/sdk/unstable'
import { DEFAULT_MODE, PLAN_MODE } from '../src/config/modes.js'
import { MODEL_OPTION, REASONING_OPTION } from '../src/config/options.js'
import { FAKE_MODEL, FAKE_MODEL_ALT } from './fake-llm.js'
import { createHarness, type TestHarness } from './harness.js'
import { realTempDir } from './temp-dir.js'

const UNKNOWN_SESSION = '00000000-0000-4000-8000-000000000000'

/** 某个配置项的当前值。 */
function currentOf(options: readonly SessionConfigOption[] | null | undefined, id: string): string | undefined {
  const option = (options ?? []).find((o) => o.id === id)
  return option?.type === 'select' ? option.currentValue : undefined
}

/** 让「应答之后」排队的更新先落地，再去数线上发过什么。 */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50))

/** agent 写出过的 `session/update` 条数。 */
const updateCount = (h: TestHarness): number => h.wireLog.filter((m) => m['method'] === 'session/update').length

async function prompt(h: TestHarness, sessionId: string, text = '你好'): Promise<void> {
  await h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
}

describe('TC-OPTIONS-01 新会话的选项', () => {
  it('与 session/new 给出的一字不差：当前值就是部署路由与适配器默认档', async () => {
    const h = await createHarness()
    const cwd = realTempDir('dsacp-options-')
    const options = await h.acp.request('session/options', { cwd })
    expect(currentOf(options.configOptions, MODEL_OPTION)).toBe(FAKE_MODEL)
    expect(currentOf(options.configOptions, REASONING_OPTION)).toBe('high')

    const created = await h.acp.request('session/new', { cwd, mcpServers: [] })
    expect(options.configOptions).toEqual(created.configOptions)
    h.disposeBridge()
  }, 30_000)

  it('跨 provider 时同样一致（分组形状、带前缀的取值）', async () => {
    const h = await createHarness({ altProvider: true })
    const cwd = realTempDir('dsacp-options-')
    const options = await h.acp.request('session/options', { cwd })
    const created = await h.acp.request('session/new', { cwd, mcpServers: [] })
    expect(options.configOptions).toEqual(created.configOptions)
    h.disposeBridge()
  }, 30_000)

  it('挂了 plan-mode：带模式状态，新会话停在常规', async () => {
    const h = await createHarness({ planMode: true })
    const options = await h.acp.request('session/options', { cwd: realTempDir('dsacp-options-') })
    expect(options.modes?.currentModeId).toBe(DEFAULT_MODE)
    expect(options.modes?.availableModes.map((m) => m.id)).toEqual([DEFAULT_MODE, PLAN_MODE])
    h.disposeBridge()
  }, 30_000)

  it('只读：不建会话、不发 session/update，也不调模型', async () => {
    const h = await createHarness({ sessionsRoot: realTempDir('dsacp-options-root-') })
    await h.acp.request('session/options', { cwd: realTempDir('dsacp-options-') })
    await settle()
    expect(updateCount(h)).toBe(0)
    expect(h.llm.calls).toBe(0)
    expect((await h.acp.request('session/list', {})).sessions).toEqual([])
    h.disposeBridge()
  }, 30_000)

  it('cwd 规则与建会话相同：相对路径与 additionalDirectories 都是 -32602', async () => {
    const h = await createHarness()
    await expect(h.acp.request('session/options', { cwd: 'relative/dir' })).rejects.toMatchObject({ code: -32602 })
    await expect(
      h.acp.request('session/options', { cwd: realTempDir('dsacp-options-'), additionalDirectories: [realTempDir('dsacp-extra-')] }),
    ).rejects.toMatchObject({ code: -32602 })
    h.disposeBridge()
  }, 30_000)
})

describe('TC-OPTIONS-02 已有会话的选项', () => {
  it('开着的会话：报它此刻的设置，与 set_config_option 的应答一致', async () => {
    const h = await createHarness()
    const cwd = realTempDir('dsacp-options-')
    const { sessionId } = await h.acp.request('session/new', { cwd, mcpServers: [] })
    const after = await h.acp.request('session/set_config_option', {
      sessionId: sessionId as never,
      configId: MODEL_OPTION as never,
      value: FAKE_MODEL_ALT as never,
    })
    await settle()
    const before = updateCount(h)

    const options = await h.acp.request('session/options', { cwd, sessionId })
    expect(currentOf(options.configOptions, MODEL_OPTION)).toBe(FAKE_MODEL_ALT)
    expect(options.configOptions).toEqual(after.configOptions)
    await settle()
    expect(updateCount(h)).toBe(before)
    h.disposeBridge()
  }, 30_000)

  it('开着的会话切过模式：模式状态跟着报', async () => {
    const h = await createHarness({ planMode: true })
    const cwd = realTempDir('dsacp-options-')
    const { sessionId } = await h.acp.request('session/new', { cwd, mcpServers: [] })
    await h.acp.request('session/set_mode', { sessionId, modeId: PLAN_MODE })
    const options = await h.acp.request('session/options', { cwd, sessionId })
    expect(options.modes?.currentModeId).toBe(PLAN_MODE)
    h.disposeBridge()
  }, 30_000)

  it('没开着的会话：从日志折出来，与 session/load 恢复出来的一致，且不把它恢复出来', async () => {
    const root = realTempDir('dsacp-options-root-')
    const cwd = realTempDir('dsacp-options-')
    const first = await createHarness({ sessionsRoot: root })
    const { sessionId } = await first.acp.request('session/new', { cwd, mcpServers: [] })
    await first.acp.request('session/set_config_option', {
      sessionId: sessionId as never,
      configId: REASONING_OPTION as never,
      value: 'max' as never,
    })
    await prompt(first, sessionId)
    await first.retire()

    const h = await createHarness({ sessionsRoot: root })
    const options = await h.acp.request('session/options', { cwd, sessionId })
    expect(currentOf(options.configOptions, REASONING_OPTION)).toBe('max')
    expect(h.hasAgent(sessionId)).toBe(false)
    await settle()
    expect(updateCount(h)).toBe(0)

    const loaded = await h.acp.request('session/load', { sessionId, cwd, mcpServers: [] })
    expect(options.configOptions).toEqual(loaded.configOptions)
    h.disposeBridge()
  }, 60_000)

  it('不认识的会话：-32002（挂没挂持久化都一样）', async () => {
    const cwd = realTempDir('dsacp-options-')
    const persistent = await createHarness({ sessionsRoot: realTempDir('dsacp-options-root-') })
    await expect(
      persistent.acp.request('session/options', { cwd, sessionId: UNKNOWN_SESSION }),
    ).rejects.toMatchObject({ code: -32002 })
    persistent.disposeBridge()

    const ephemeral = await createHarness()
    await expect(
      ephemeral.acp.request('session/options', { cwd, sessionId: UNKNOWN_SESSION }),
    ).rejects.toMatchObject({ code: -32002 })
    ephemeral.disposeBridge()
  }, 30_000)

  it('cwd 与会话的工作区不符：-32602，与 session/load 同一条规则', async () => {
    const h = await createHarness()
    const { sessionId } = await h.acp.request('session/new', { cwd: realTempDir('dsacp-options-a-'), mcpServers: [] })
    await expect(
      h.acp.request('session/options', { cwd: realTempDir('dsacp-options-b-'), sessionId }),
    ).rejects.toMatchObject({ code: -32602 })
    h.disposeBridge()
  }, 30_000)
})

describe('TC-OPTIONS-03 建会话时的初始配置值', () => {
  it('session/new 收下初始值：应答报的是套完之后的值，第一轮请求就带着它', async () => {
    const h = await createHarness()
    const created = await h.acp.request('session/new', {
      cwd: realTempDir('dsacp-options-'),
      mcpServers: [],
      configOptions: [{ configId: REASONING_OPTION, value: 'max' }],
    })
    expect(currentOf(created.configOptions, REASONING_OPTION)).toBe('max')
    await prompt(h, created.sessionId)
    expect(h.llm.effortsUsed.at(-1)).toBe('max')
    await settle()
    expect(h.wire.some((w) => w.update['sessionUpdate'] === 'config_option_update')).toBe(false)
    h.disposeBridge()
  }, 30_000)

  it('按顺序套：先换模型，后一条按新模型的候选校验', async () => {
    const h = await createHarness()
    const created = await h.acp.request('session/new', {
      cwd: realTempDir('dsacp-options-'),
      mcpServers: [],
      // 新模型只有 `off` 一档：档位那一条在这一刻不收，被忽略。
      configOptions: [
        { configId: MODEL_OPTION, value: FAKE_MODEL_ALT },
        { configId: REASONING_OPTION, value: 'max' },
      ],
    })
    expect(currentOf(created.configOptions, MODEL_OPTION)).toBe(FAKE_MODEL_ALT)
    expect(currentOf(created.configOptions, REASONING_OPTION)).toBeUndefined()
    await prompt(h, created.sessionId)
    expect(h.llm.modelsUsed.at(-1)).toBe(FAKE_MODEL_ALT)
    expect(h.llm.effortsUsed.at(-1)).toBe('off')
    h.disposeBridge()
  }, 30_000)

  it('不认识的 configId、类型不对、值不在候选里：忽略，不拒绝；应答就是没生效的证据', async () => {
    const h = await createHarness()
    const cwd = realTempDir('dsacp-options-')
    const defaults = await h.acp.request('session/options', { cwd })
    const created = await h.acp.request('session/new', {
      cwd,
      mcpServers: [],
      configOptions: [
        { configId: 'no-such-option', value: 'x' },
        { configId: REASONING_OPTION, value: 'turbo' },
        { type: 'boolean', configId: MODEL_OPTION, value: true },
      ],
    })
    expect(created.configOptions).toEqual(defaults.configOptions)
    h.disposeBridge()
  }, 30_000)

  it('同一个 configId 出现两次：-32602（规范里唯一要拒的一种）', async () => {
    const h = await createHarness()
    await expect(
      h.acp.request('session/new', {
        cwd: realTempDir('dsacp-options-'),
        mcpServers: [],
        configOptions: [
          { configId: REASONING_OPTION, value: 'max' },
          { configId: REASONING_OPTION, value: 'off' },
        ],
      }),
    ).rejects.toMatchObject({ code: -32602 })
    h.disposeBridge()
  }, 30_000)

  it('session/resume 与 session/load：套在恢复出来的状态之上', async () => {
    const root = realTempDir('dsacp-options-root-')
    const cwd = realTempDir('dsacp-options-')
    const first = await createHarness({ sessionsRoot: root })
    const { sessionId } = await first.acp.request('session/new', { cwd, mcpServers: [] })
    await prompt(first, sessionId)
    await first.retire()

    const resumed = await createHarness({ sessionsRoot: root })
    const r = await resumed.acp.request('session/resume', {
      sessionId,
      cwd,
      mcpServers: [],
      configOptions: [{ configId: REASONING_OPTION, value: 'max' }],
    })
    expect(currentOf(r.configOptions, REASONING_OPTION)).toBe('max')
    await prompt(resumed, sessionId)
    expect(resumed.llm.effortsUsed.at(-1)).toBe('max')
    await resumed.retire()

    const loaded = await createHarness({ sessionsRoot: root })
    const l = await loaded.acp.request('session/load', {
      sessionId,
      cwd,
      mcpServers: [],
      configOptions: [{ configId: REASONING_OPTION, value: 'off' }],
    })
    expect(currentOf(l.configOptions, REASONING_OPTION)).toBe('off')
    await settle()
    expect(loaded.wire.some((w) => w.update['sessionUpdate'] === 'config_option_update')).toBe(false)
    loaded.disposeBridge()
  }, 60_000)

  it('session/fork：子会话先继承父会话，再按初始值改；父会话不受影响', async () => {
    const h = await createHarness()
    const cwd = realTempDir('dsacp-options-')
    const { sessionId: parent } = await h.acp.request('session/new', { cwd, mcpServers: [] })
    await prompt(h, parent)

    const forked = await h.acp.request('session/fork', {
      sessionId: parent,
      cwd,
      mcpServers: [],
      configOptions: [{ configId: REASONING_OPTION, value: 'max' }],
    })
    expect(currentOf(forked.configOptions, REASONING_OPTION)).toBe('max')
    const parentOptions = await h.acp.request('session/options', { cwd, sessionId: parent })
    expect(currentOf(parentOptions.configOptions, REASONING_OPTION)).toBe('high')
    h.disposeBridge()
  }, 30_000)
})
