/**
 * 在 agent 作用域挂载 MCP server（US-20，ADR-4 已由 Spike 2 实证）。
 * @module
 */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { McpConnectionStatus } from '@deepseek-ai/dsh-mcp-client'
import type { McpMountSpec } from './spec.js'

/** 挂上的一个 server：上游的 server 名，和随时可读的连接状态。 */
export interface MountedMcpServer {
  /** 上游的 server 名（带会话前缀，见 `./naming.ts`） */
  readonly serverName: string
  /** 当前连接状态；读不到（插件没登记状态格）时 undefined */
  status(): McpConnectionStatus | undefined
}

/** 按 Fiber 取连接状态；注入以便测试替身。 */
export type McpStatusOf = (fiber: Fiber) => { current(): McpConnectionStatus } | undefined

/**
 * 逐个挂载，全部走完第一次连接后返回。
 *
 * **必须在 `setup` 内 await**：工厂会 await 整个 setup，而 `agentCtx.plugin()`
 * 返回 thenable 的 Fiber，因此 `session/new` 返回时连上的那些工具必然已注册，客户端
 * 无需额外的就绪轮询（Spike 2 A6）。没连上的不让挂载失败（`failOnStartupError`
 * 为 false），状态由返回值带出去，上游在后台接着重连。
 *
 * 调用方要注意 setup 的返回值契约：`setup` 必须返回 `void`，直接
 * `setup: (c) => mountMcpServers(c, specs)` 会让工厂对 Promise 调 `.commit()`
 * 而崩溃（约束 C3，TC-CONTRACT-02 守护）。
 * @param agentCtx - agent 作用域 context
 * @param specs - 已翻译的挂载配置
 * @param plugin - MCP 客户端插件（注入以便测试替身）
 * @param statusOf - 按 Fiber 取连接状态
 * @returns 挂上的 server，与 `specs` 同序
 */
export async function mountMcpServers(
  agentCtx: Context,
  specs: readonly McpMountSpec[],
  plugin: unknown,
  statusOf: McpStatusOf,
): Promise<MountedMcpServer[]> {
  const mounted: MountedMcpServer[] = []
  // 串行而非并行：两个 spec 若算出同名（客户端送了两个同名 server），要的是
  // 一个确定的「第二个失败」，而不是取决于调度的竞态。
  for (const spec of specs) {
    const fiber = agentCtx.plugin(plugin as never, spec as never) as unknown as Fiber
    await fiber
    mounted.push({ serverName: spec.serverName, status: () => statusOf(fiber)?.current() })
  }
  return mounted
}
