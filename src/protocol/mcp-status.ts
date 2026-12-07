/**
 * MCP server 起没起来，让用户看得见：启动失败报成一张失败的工具卡片，`/mcp` 随时看现状。
 *
 * 一个 server 起不来不拖垮整个会话（`failOnStartupError` 为 false，见 `src/mcp/spec.ts`），
 * 上游在后台按退避重连。代价是失败变得安静——模型少了几个工具，用户不知道为什么。
 * 所以会话一建好（`session/new` / `fork` 应答之后，`resume` / `load` 应答之前），每个
 * 没连上的 server 报一条：
 *
 * ```jsonc
 * { "sessionUpdate": "tool_call", "toolCallId": "mcp_startup.<server>.<uuid>",
 *   "title": "mcp__<server>__startup", "kind": "other", "status": "failed",
 *   "content": [{ "type": "content", "content": { "type": "text", "text": "…" } }] }
 * ```
 *
 * 形状照 codex-acp：标题里是**客户端声明时用的名字**，不是带会话前缀的那个；id 每次
 * 都新铸，后一条报告不会顶掉前一条。连上了的不报。
 * @module
 */

import { randomUUID } from 'node:crypto'
import type { McpServer, SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { McpConnectionStatus } from '@deepseek-ai/dsh-mcp-client'
import type { MountedMcpServer } from '../mcp/mount.js'
import { publicServerName } from '../mcp/naming.js'

/** 会话里一个 MCP server：客户端给它起的名字，和它的连接状态。 */
export interface McpServerView {
  /** 客户端声明时用的名字 */
  readonly name: string
  status(): McpConnectionStatus | undefined
}

/**
 * 把挂上的 server 对回客户端声明时的名字。
 * @param declared - 请求里的 `mcpServers`
 * @param seq - 会话序号（挂载时算前缀用的那个）
 * @param mounted - 端口挂上的 server
 */
export function mcpViews(
  declared: readonly McpServer[],
  seq: number,
  mounted: readonly MountedMcpServer[],
): McpServerView[] {
  const byPublic = new Map(declared.map((server) => [publicServerName(seq, server.name), server.name]))
  return mounted.map((server) => ({
    name: byPublic.get(server.serverName) ?? server.serverName,
    status: () => server.status(),
  }))
}

/** 这个状态算不算「起来了」。 */
function healthy(status: McpConnectionStatus | undefined): boolean {
  return status?.state === 'connected'
}

/** 一个状态的中文说明。 */
export function describeStatus(status: McpConnectionStatus | undefined, now = Date.now()): string {
  if (status === undefined) return '状态未知'
  switch (status.state) {
    case 'connected':
      return `已连接，${status.toolCount} 个工具`
    case 'connecting':
      return '正在连接'
    case 'reconnecting': {
      const seconds = Math.max(0, Math.ceil((status.nextRetryAtMs - now) / 1000))
      return `连接失败，第 ${status.attempt}/${status.maxAttempts} 次重试在 ${seconds} 秒后。最近的错误：${status.lastError}`
    }
    case 'waiting-credentials':
      return `等待凭据：${status.lastError}`
    case 'failed': {
      const why =
        status.reason === 'gave-up'
          ? '重试次数用完，已放弃'
          : status.reason === 'reconnect-disabled'
            ? '连接失败，不再重试'
            : '上一次连接没清理干净，需要重启'
      return status.lastError === undefined ? why : `${why}。最近的错误：${status.lastError}`
    }
    case 'closed':
      return '已关闭'
  }
}

/** 启动报告里的那句话。 */
function startupText(name: string, status: McpConnectionStatus | undefined): string {
  const retrying = status?.state === 'reconnecting' || status?.state === 'connecting'
  return (
    `MCP server \`${name}\` 没有启动成功：${describeStatus(status)}。` +
    (retrying ? '后台会继续重试；发送 /mcp 查看最新状态。' : '发送 /mcp 查看最新状态。')
  )
}

/**
 * 每个没连上的 server 一条失败的工具卡片。
 * @param servers - 会话的 MCP server
 * @returns 要发的更新；全都连上了时为空
 */
export function mcpStartupReports(servers: readonly McpServerView[]): SessionUpdate[] {
  return servers.flatMap((server) => {
    const status = server.status()
    if (healthy(status)) return []
    return [
      {
        sessionUpdate: 'tool_call',
        toolCallId: `mcp_startup.${encodeURIComponent(server.name)}.${randomUUID()}`,
        title: `mcp__${server.name}__startup`,
        kind: 'other',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: startupText(server.name, status) } }],
      } satisfies SessionUpdate,
    ]
  })
}

/** `/mcp` 命令的名字（不含斜杠）。 */
export const MCP_COMMAND = 'mcp'

/** `/mcp` 在斜杠目录里的说明。 */
export const MCP_COMMAND_DESCRIPTION = '查看本会话 MCP server 的连接状态'

/**
 * 这一行是不是 `/mcp` 命令；是的话给出参数（可能为空串）。
 * @param line - 用户输入的整行
 */
export function parseMcpCommand(line: string): string | undefined {
  const match = /^\/mcp(?:\s+([\s\S]*))?$/.exec(line.trim())
  return match === null ? undefined : (match[1] ?? '').trim()
}

/**
 * `/mcp` 的回答（Markdown）。
 * @param servers - 会话的 MCP server
 * @param args - 命令参数
 */
export function mcpCommandReply(servers: readonly McpServerView[], args: string): string {
  if (args !== '') return '`/mcp` 不接受参数。'
  if (servers.length === 0) return '本会话没有挂 MCP server。'
  const now = Date.now()
  return ['**MCP server**', '', ...servers.map((server) => `- \`${server.name}\`：${describeStatus(server.status(), now)}`)].join('\n')
}
