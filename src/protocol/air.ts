/**
 * JetBrains AIR 扩展的能力协商。
 *
 * AIR 的扩展都挂在同一个 `_meta` 块下：客户端在
 * `initialize.clientCapabilities._meta.jetbrains.air = { version, capabilities }`
 * 里列出它认得的扩展，agent 在 `initialize` 应答顶层的同一位置**回声**自己也支持
 * 的那几项。claude-agent-acp 与 codex-acp 都是这个形状。
 *
 * 回声只取交集：客户端没声明的扩展，agent 说了支持也没有意义，而且它会把一个
 * 没准备好的客户端带到一条它不认识的路径上。
 * @module
 */

/** AIR 扩展块的版本号；本 agent 只说这一版。 */
export const AIR_VERSION = 1

/** 本 agent 实现、并在应答里回声的 AIR 扩展。 */
export const AIR_CAPABILITIES = ['sessionRewind', 'sessionFailure', 'recommendedValue'] as const

/**
 * 本 agent 认得、但**不回声**的 AIR 扩展：约定里它们只由客户端声明，agent 照做即可
 * （claude-agent-acp 对 `loadReplayEnd` 就是这样）。
 */
export const AIR_CLIENT_ONLY = ['loadReplayEnd'] as const

/** 本 agent 认得的某个 AIR 扩展名。 */
export type AirCapability = (typeof AIR_CAPABILITIES)[number] | (typeof AIR_CLIENT_ONLY)[number]

/** 握手应答里该回声哪些：只取本 agent 自己也宣称支持的那部分。 */
export function echoedAir(negotiated: ReadonlySet<AirCapability>): string[] {
  return AIR_CAPABILITIES.filter((name) => negotiated.has(name))
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** 客户端的 AIR 扩展块（`clientCapabilities._meta.jetbrains.air`）；不是对象时 undefined。 */
function airBlock(meta: unknown): Record<string, unknown> | undefined {
  return asRecord(asRecord(asRecord(meta)?.['jetbrains'])?.['air'])
}

/** 客户端声明的扩展名表；`version` 不是 ≥ 1 的整数或没有能力表时 undefined。 */
function declaredAir(meta: unknown): readonly unknown[] | undefined {
  const air = airBlock(meta)
  const version = air?.['version']
  const declared = air?.['capabilities']
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || !Array.isArray(declared)) {
    return undefined
  }
  return declared
}

/**
 * 客户端是不是 AIR 客户端：只看 AIR 扩展块**在不在**，不论版本、声明了哪些扩展
 * （claude-agent-acp 与 codex-acp 都这样认）。
 *
 * 有些 AIR 数据不挂能力名，只发给 AIR 客户端（例如模型项上的 `reasoningEfforts`
 * ——它只是多带数据，不改变任何已有字段的含义）。
 * @param meta - `clientCapabilities._meta`
 */
export function isAirClient(meta: unknown): boolean {
  return airBlock(meta) !== undefined
}

/**
 * 客户端声明了、本 agent 也实现了的 AIR 扩展。
 *
 * `version` 要求是 ≥ 1 的整数：那是这个扩展块的版本号，缺了它说明不是按这份约定写的。
 * @param meta - `clientCapabilities._meta`
 * @returns 交集；客户端不是 AIR 时为空
 */
export function negotiateAir(meta: unknown): ReadonlySet<AirCapability> {
  const declared = declaredAir(meta)
  if (declared === undefined) return new Set()
  return new Set([...AIR_CAPABILITIES, ...AIR_CLIENT_ONLY].filter((name) => declared.includes(name)))
}

/**
 * 包一层 AIR 的 `_meta` 外壳。
 * @param payload - 放进 `jetbrains.air` 里、与 `version` 并列的字段
 */
export function airMeta(payload: Record<string, unknown>): { jetbrains: { air: Record<string, unknown> } } {
  return { jetbrains: { air: { version: AIR_VERSION, ...payload } } }
}
