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

/** 本 agent 实现了的 AIR 扩展。 */
export const AIR_CAPABILITIES = ['sessionRewind', 'sessionFailure'] as const

/** 本 agent 实现了的某个 AIR 扩展名。 */
export type AirCapability = (typeof AIR_CAPABILITIES)[number]

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * 客户端声明了、本 agent 也实现了的 AIR 扩展。
 *
 * `version` 要求是 ≥ 1 的数：那是这个扩展块的版本号，缺了它说明不是按这份约定写的。
 * @param meta - `clientCapabilities._meta`
 * @returns 交集；客户端不是 AIR 时为空
 */
export function negotiateAir(meta: unknown): ReadonlySet<AirCapability> {
  const air = asRecord(asRecord(asRecord(meta)?.['jetbrains'])?.['air'])
  const version = air?.['version']
  const declared = air?.['capabilities']
  if (typeof version !== 'number' || version < 1 || !Array.isArray(declared)) return new Set()
  return new Set(AIR_CAPABILITIES.filter((name) => declared.includes(name)))
}

/**
 * 包一层 AIR 的 `_meta` 外壳。
 * @param payload - 放进 `jetbrains.air` 里、与 `version` 并列的字段
 */
export function airMeta(payload: Record<string, unknown>): { jetbrains: { air: Record<string, unknown> } } {
  return { jetbrains: { air: { version: AIR_VERSION, ...payload } } }
}
