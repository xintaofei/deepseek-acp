/**
 * AIR 的两项配置项附加数据：
 *
 * - `recommendedValue`（要客户端声明）：模型与推理档位两个下拉上的推荐值，独立于
 *   当前值。模型推荐部署的默认路由，档位推荐当前模型的适配器默认档。
 * - `reasoningEfforts`（发给所有 AIR 客户端）：模型下拉的每个条目带上「切到它之后
 *   档位下拉里有哪些值、推荐哪一个」。
 *
 * 假适配器：FAKE_MODEL 有 off/high/max 三档、默认 high；FAKE_MODEL_ALT 只有 off。
 */

import { describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, type SessionConfigOption } from '@agentclientprotocol/sdk/unstable'
import { MODEL_OPTION, REASONING_OPTION, configOptions, type RouteChoice } from '../src/config/options.js'
import type { SessionControls } from '../src/port/types.js'
import { createHarness, type TestHarness } from './harness.js'
import { FAKE_MODEL, FAKE_MODEL_ALT } from './fake-llm.js'
import { realTempDir } from './temp-dir.js'

type Air = Record<string, unknown>
type Entry = { value: string; _meta?: { jetbrains?: { air?: Air } } }

const AIR_ONLY = { jetbrains: { air: { version: 1, capabilities: [] } } }
const AIR_RECOMMEND = { jetbrains: { air: { version: 1, capabilities: ['recommendedValue'] } } }

function option(options: readonly SessionConfigOption[] | undefined, id: string): SessionConfigOption | undefined {
  return (options ?? []).find((o) => o.id === id)
}

/** 某个下拉上的 AIR 块。 */
function airOf(o: SessionConfigOption | undefined): Air | undefined {
  return (o?._meta as { jetbrains?: { air?: Air } } | undefined)?.jetbrains?.air
}

/** 模型下拉的条目（扁平或分组）。 */
function entries(o: SessionConfigOption | undefined): Entry[] {
  if (o?.type !== 'select') return []
  return o.options.flatMap((e) => ('group' in e ? (e.options as Entry[]) : [e as Entry]))
}

/** 某个模型条目上的 `reasoningEfforts`。 */
function effortsOf(o: SessionConfigOption | undefined, value: string): unknown {
  return entries(o).find((e) => e.value === value)?._meta?.jetbrains?.air?.['reasoningEfforts']
}

async function newSession(h: TestHarness): Promise<{ sessionId: string; options: SessionConfigOption[] }> {
  const created = await h.acp.request('session/new', { cwd: realTempDir('dsacp-airconf-'), mcpServers: [] })
  return { sessionId: String(created.sessionId), options: (created.configOptions ?? []) as SessionConfigOption[] }
}

async function setOption(h: TestHarness, sessionId: string, configId: string, value: string): Promise<SessionConfigOption[]> {
  const res = await h.acp.request('session/set_config_option', {
    sessionId: sessionId as never,
    configId: configId as never,
    value: value as never,
  })
  return res.configOptions as SessionConfigOption[]
}

describe('AIR 配置项附加数据', () => {
  it('不是 AIR 客户端：配置项保持原来的形状', async () => {
    const h = await createHarness()
    const { options } = await newSession(h)
    expect(JSON.stringify(options)).not.toContain('jetbrains')
    h.disposeBridge()
  }, 30_000)

  it('AIR 客户端没声明 recommendedValue：只有每个模型的档位表，没有推荐值', async () => {
    const h = await createHarness({ clientMeta: AIR_ONLY })
    const { options } = await newSession(h)
    const model = option(options, MODEL_OPTION)
    expect(effortsOf(model, FAKE_MODEL)).toEqual({ values: ['off', 'high', 'max'], recommended: 'high' })
    // 只有一档的模型切过去不出档位下拉，于是也不预告。
    expect(effortsOf(model, FAKE_MODEL_ALT)).toBeUndefined()
    expect(airOf(model)).toBeUndefined()
    expect(airOf(option(options, REASONING_OPTION))).toBeUndefined()
    h.disposeBridge()
  }, 30_000)

  it('只有 AIR 扩展块、没有版本和能力表：仍是 AIR 客户端，拿得到档位表', async () => {
    const h = await createHarness({ clientMeta: { jetbrains: { air: {} } } })
    const { options } = await newSession(h)
    expect(effortsOf(option(options, MODEL_OPTION), FAKE_MODEL)).toEqual({ values: ['off', 'high', 'max'], recommended: 'high' })
    expect(airOf(option(options, MODEL_OPTION))).toBeUndefined()
    h.disposeBridge()
  }, 30_000)

  it('握手应答回声 recommendedValue', async () => {
    const h = await createHarness()
    const init = await h.acp.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { _meta: AIR_RECOMMEND },
    })
    expect((init._meta as { jetbrains: { air: Air } }).jetbrains.air['capabilities']).toEqual(['recommendedValue'])
    h.disposeBridge()
  })

  it('声明了 recommendedValue：推荐值独立于当前值，切模型后档位推荐跟着新模型重算', async () => {
    const h = await createHarness({ clientMeta: AIR_RECOMMEND })
    // 没有 high：假适配器把默认档落到第一项 low，与 FAKE_MODEL 的默认档不同。
    h.llm.reasoningByModel[FAKE_MODEL_ALT] = ['low', 'max']
    const { sessionId, options } = await newSession(h)
    expect(airOf(option(options, MODEL_OPTION))).toEqual({ version: 1, recommendedValue: FAKE_MODEL })
    expect(airOf(option(options, REASONING_OPTION))).toEqual({ version: 1, recommendedValue: 'high' })

    // 用户显式选的档位留在当前值上，推荐值不变。
    const picked = await setOption(h, sessionId, REASONING_OPTION, 'max')
    expect(option(picked, REASONING_OPTION)).toMatchObject({ currentValue: 'max' })
    expect(airOf(option(picked, REASONING_OPTION))?.['recommendedValue']).toBe('high')

    // 换了模型：当前值是新模型，模型推荐仍是部署默认；档位推荐按新模型的默认档。
    const switched = await setOption(h, sessionId, MODEL_OPTION, FAKE_MODEL_ALT)
    expect(option(switched, MODEL_OPTION)).toMatchObject({ currentValue: FAKE_MODEL_ALT })
    expect(airOf(option(switched, MODEL_OPTION))?.['recommendedValue']).toBe(FAKE_MODEL)
    expect(airOf(option(switched, REASONING_OPTION))?.['recommendedValue']).toBe('low')
    // 当前模型条目上的 recommended 与档位下拉上的 recommendedValue 是同一个值。
    expect(effortsOf(option(switched, MODEL_OPTION), FAKE_MODEL_ALT)).toEqual({
      values: ['low', 'max'],
      recommended: 'low',
    })
    h.disposeBridge()
  }, 30_000)

  it('适配器没报默认档：档位表里带「由提供方决定」那一项，不推荐任何档', async () => {
    const h = await createHarness({ clientMeta: AIR_RECOMMEND })
    h.llm.defaultEffort = undefined
    const { options } = await newSession(h)
    const reasoning = option(options, REASONING_OPTION)
    const values = reasoning?.type === 'select' ? reasoning.options.map((e) => (e as Entry).value) : []
    expect(effortsOf(option(options, MODEL_OPTION), FAKE_MODEL)).toEqual({ values })
    expect(values).toHaveLength(4)
    expect(airOf(reasoning)).toBeUndefined()
    h.disposeBridge()
  }, 30_000)
})

describe('模型推荐值的取值', () => {
  const controls: SessionControls = {
    model: () => 'm',
    provider: () => 'a',
    setRoute: () => {},
    contextWindow: () => undefined,
    reasoningEffort: () => undefined,
    setReasoningEffort: () => {},
    sandboxMode: () => undefined,
    setSandboxMode: () => {},
  }
  const routes: RouteChoice[] = [
    { provider: 'a', providerName: 'A', model: 'm', modelName: 'M' },
    { provider: 'b', providerName: 'B', model: 'm', modelName: 'M' },
    { provider: 'b', providerName: 'B', model: 'n', modelName: 'N' },
  ]
  const recommended = (defaultRoute: { provider?: string; model?: string }): unknown =>
    airOf(
      option(
        configOptions({
          controls,
          routes,
          sandboxModes: [],
          air: { recommend: true, defaultRoute, routeReasoning: new Map() },
        }),
        MODEL_OPTION,
      ),
    )?.['recommendedValue']

  it('跨 provider 时推荐值带 provider 前缀，与条目的取值一致', () => {
    expect(recommended({ provider: 'b', model: 'm' })).toBe('b::m')
  })

  it('没配 provider 时只按模型 id 找，且必须唯一命中', () => {
    expect(recommended({ model: 'n' })).toBe('b::n')
    expect(recommended({ model: 'm' })).toBeUndefined()
  })

  it('默认路由不在候选里时不推荐', () => {
    expect(recommended({ provider: 'a', model: 'zzz' })).toBeUndefined()
    expect(recommended({})).toBeUndefined()
  })
})

