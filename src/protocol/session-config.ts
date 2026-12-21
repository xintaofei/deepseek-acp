/**
 * `session/set_config_option` —— 会话内切模型与切权限（US-16 / US-17）。
 *
 * 建会话请求里的 `configOptions`（初始值，`sessionCapabilities.options`）走的也是这里：
 * 规范说它等于「建好之后按顺序逐条 `set_config_option`」，只是不认识的、类型不对的、
 * 值不收的一律忽略而不是拒绝（{@link applyInitialOptions}）。
 * @module
 */

import type {
  InitialSessionConfigOption,
  SessionConfigOption,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk/unstable'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Bridge } from '../bridge.js'
import { invalidParams } from '../codec/errors.js'
import type { AirConfigInputs, ConfigInputs, Reasoning, RouteChoice } from '../config/options.js'
import {
  MODEL_OPTION,
  REASONING_OPTION,
  SANDBOX_OPTION,
  configOptions,
  decodeRouteValue,
  providerDefaultValue,
} from '../config/options.js'
import type { ControlValues, SessionControls } from '../port/types.js'
import type { SessionRecord } from '../session/table.js'

/**
 * 读取某会话当前的全部配置项。
 *
 * `session/new`、`session/load`、`set_config_option` 三处共用：三处各算一遍
 * 迟早会出现「新建时有模型项、切换后应答里没有」这种客户端侧看着像 bug 的分叉。
 * @param bridge - 运行时
 * @param record - 会话记录
 * @returns 配置项数组
 */
export async function routesFor(bridge: Bridge): Promise<RouteChoice[]> {
  // 列的是**当前活着的**全部 provider，而不是建会话时那一个：模型下拉现在跨
  // provider，用户配了第二条路由就该在同一个框里看到它。
  //
  // 各 provider **并发**列模型：列目录可能是一次网络往返，串行会让 N 个 provider
  // 各等一遍。单个 provider 取不到目录时 `listModels` 自己回空数组（不抛），于是
  // 一条坏路由只会让它自己从下拉框里消失，不会带塌整份配置项。
  const providers = bridge.port.listProviders()
  const perProvider = await Promise.all(
    providers.map(async (provider) => {
      const models = await bridge.port.listModels(provider.id)
      return models.map((model) => ({
        provider: provider.id,
        providerName: provider.name,
        model: model.id,
        modelName: model.name,
      }))
    }),
  )
  return perProvider.flat()
}

export async function optionsFor(bridge: Bridge, record: SessionRecord): Promise<SessionConfigOption[]> {
  return await optionsWith(bridge, record.handle.controls)
}

/**
 * 按给定的当前值组装配置项。
 *
 * {@link optionsFor} 的底：`session/options` 手上没有活会话，只有算出来的当前值
 * （{@link freshControls}，或从日志折出来的），组装规则必须与开着的会话一字不差——
 * 规范要它报的就是「会话开出来时会给出的那份」。
 * @param bridge - 运行时
 * @param controls - 当前值
 * @returns 配置项数组
 */
export async function optionsWith(bridge: Bridge, controls: ControlValues): Promise<SessionConfigOption[]> {
  return configOptions(await optionInputs(bridge, controls))
}

/**
 * 新会话开出来时的当前值：部署路由（provider 与 model 都配了才算，与
 * `AgentModel.current()` 的回落一致）、没选过档位（适配器默认）、沙箱是部署默认。
 * @param bridge - 运行时
 */
export function freshControls(bridge: Bridge): ControlValues {
  const { provider, model } = bridge.config
  const route =
    provider !== undefined && provider !== '' && model !== undefined && model !== '' ? { provider, model } : undefined
  const sandbox = bridge.port.defaultSandboxMode()
  return {
    provider: () => route?.provider,
    model: () => route?.model,
    reasoningEffort: () => undefined,
    sandboxMode: () => sandbox,
  }
}

async function optionInputs(bridge: Bridge, controls: ControlValues): Promise<ConfigInputs> {
  // 档位词表按会话**当前**路由查，而不是部署的初始 provider —— 换过 provider 之后
  // 两者会分叉，用旧的会给出一份别人的词表。
  const provider = controls.provider() ?? bridge.config.provider
  const model = controls.model()
  // 切模型的应答走的也是这个函数，所以列表在同一次往返里就换成新模型的了
  // ——不需要另开一条 `config_option_update` 推送。
  const reasoning =
    provider === undefined || model === undefined
      ? undefined
      : await bridge.port.reasoningEfforts(provider, model)
  const routes = await routesFor(bridge)
  return {
    controls,
    routes,
    sandboxModes: bridge.port.sandboxModes,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(bridge.airClient ? { air: await airInputsFor(bridge, routes) } : {}),
  }
}

/**
 * AIR 客户端的附加数据。
 *
 * 每条路由的档位表**并发**查：解析结果在端口里按路由缓存、失败也记住，所以只有
 * 第一次组装会等；不是 AIR 客户端时根本不查。
 */
async function airInputsFor(bridge: Bridge, routes: readonly RouteChoice[]): Promise<AirConfigInputs> {
  const routeReasoning = new Map<RouteChoice, Reasoning>()
  await Promise.all(
    routes.map(async (route) => {
      routeReasoning.set(route, await bridge.port.reasoningEfforts(route.provider, route.model))
    }),
  )
  return {
    recommend: bridge.recommendedValue,
    defaultRoute: {
      ...(bridge.config.provider === undefined ? {} : { provider: bridge.config.provider }),
      ...(bridge.config.model === undefined ? {} : { model: bridge.config.model }),
    },
    routeReasoning,
  }
}

/**
 * @param bridge - 运行时
 * @param params - ACP 请求
 * @returns 变更后的**全部**配置项
 */
export async function handleSetConfigOption(
  bridge: Bridge,
  params: SetSessionConfigOptionRequest,
): Promise<SetSessionConfigOptionResponse> {
  bridge.assertOpen()
  const record = bridge.table.get(params.sessionId as SessionId)
  if (record === undefined) throw invalidParams(`unknown session: ${params.sessionId}`)

  const refused = await setOption(bridge, record.handle.controls, params)
  if (refused !== undefined) throw invalidParams(refused)

  // 回**全部**配置项而非只回改动的那个：协议要求应答带完整列表，客户端据此
  // 整体重绘；只回一项会让别的控件保持在旧值上。
  return { configOptions: await optionsFor(bridge, record) }
}

/**
 * 设一个配置项。`set_config_option` 与建会话时的初始值共用：两处各写一遍校验，迟早
 * 会出现「建会话时收、事后设却拒」这种分叉。
 * @param bridge - 运行时
 * @param controls - 会话的控制面
 * @param entry - 要设的那一项
 * @returns 收下时 undefined；不收时是原因（`set_config_option` 拿它报 `-32602`，初始值
 *   拿它当「忽略」）
 */
async function setOption(
  bridge: Bridge,
  controls: SessionControls,
  entry: InitialSessionConfigOption,
): Promise<string | undefined> {
  const inputs = await optionInputs(bridge, controls)
  const current = configOptions(inputs)
  const target = current.find((option) => option.id === entry.configId)
  // 未 advertise 的配置项一律拒绝。静默接受会让客户端以为设置生效了。
  if (target === undefined) return `unknown config option: ${entry.configId}`

  if ('type' in entry && entry.type === 'boolean') {
    return `config option "${entry.configId}" is a select, not a boolean`
  }
  const value = entry.value as string

  // 值必须在 advertise 过的候选里。不校验的话，一个拼错的模型 id 会一路带到
  // 下一步的请求里，表现为「换了模型之后就报 404」。
  if (target.type === 'select' && !selectValues(target).includes(value)) {
    return `config option "${entry.configId}" has no value "${value}"`
  }

  switch (entry.configId) {
    case MODEL_OPTION: {
      // 取值可能是裸模型 id（单 provider）也可能带 provider 前缀（多 provider），
      // 由 `decodeRouteValue` 按同一份路由表还原成一对。上面那道词表校验已经保证
      // 它在候选里，所以解不出来只可能是路由表在这两步之间变了（用户刚好在这一
      // 瞬间改了 settings）——那种情况拒绝掉，好过按半个路由发请求。
      const route = decodeRouteValue(value, await routesFor(bridge))
      if (route === undefined) return `config option "${entry.configId}" has no value "${value}"`
      controls.setRoute(route.provider, route.model)
      return undefined
    }
    case REASONING_OPTION:
      controls.setReasoningEffort(value === providerDefaultValue(inputs.reasoning) ? undefined : value)
      return undefined
    case SANDBOX_OPTION:
      controls.setSandboxMode(value)
      return undefined
    default:
      return `config option "${entry.configId}" is not settable`
  }
}

/**
 * 建会话请求（`session/new` / `load` / `resume` / `fork`）里的初始配置值，先查一遍。
 *
 * 畸形的条目 SDK 按 schema 校验时已经拒掉了；剩下要本端判的只有「同一个 `configId`
 * 出现两次」——规范要求 `-32602`。在建任何东西**之前**调，失败时不留半个会话。
 * @param entries - 请求里的 `configOptions`；缺席等于空
 * @returns 原样的条目
 */
export function initialOptions(
  entries: readonly InitialSessionConfigOption[] | undefined,
): readonly InitialSessionConfigOption[] {
  const list = entries ?? []
  const seen = new Set<string>()
  for (const entry of list) {
    if (seen.has(entry.configId)) throw invalidParams(`configOptions sets "${entry.configId}" more than once`)
    seen.add(entry.configId)
  }
  return list
}

/**
 * 按顺序套上初始配置值，等于建好之后逐条 `set_config_option`——所以后一条看到的是
 * 前一条之后的候选（先换模型、再设档位，档位按新模型的词表校验）。
 *
 * 与 `set_config_option` 的差别全在「不收」怎么办：不认识的 `configId`、类型不对、
 * 值此刻不在候选里，一律**忽略**而不是拒绝（规范如此）。没生效的那几项怎么告诉客户端？
 * 应答里的 `configOptions` 报的是套完之后的实际值，客户端拿它与自己送的比就知道了
 * ——规范规定的就是这种报法，不另开字段。
 *
 * 不发 `config_option_update`：结果随应答一起回去。设置途中抛出的意外（不是「不收」）
 * 同样只记一行告警、继续下一条：会话此时已经登记了，为一个初始值把整个建会话判失败，
 * 客户端拿到的是一个错误，手上却多了一条开着的会话。
 * @param bridge - 运行时
 * @param record - 刚登记的会话
 * @param entries - 已经过 {@link initialOptions} 的条目
 */
export async function applyInitialOptions(
  bridge: Bridge,
  record: SessionRecord,
  entries: readonly InitialSessionConfigOption[],
): Promise<void> {
  for (const entry of entries) {
    try {
      await setOption(bridge, record.handle.controls, entry)
    } catch (error: unknown) {
      bridge.warn(`initial config option "${entry.configId}" was not applied: ${String(error)}`)
    }
  }
}

/** 某个 select 配置项的合法值集合（options 可能是分组形式）。 */
function selectValues(option: Extract<SessionConfigOption, { type: 'select' }>): string[] {
  return option.options.flatMap((entry) => ('group' in entry ? entry.options.map((o) => o.value) : [entry.value]))
}
