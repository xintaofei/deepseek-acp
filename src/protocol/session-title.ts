/**
 * `session/set_title` —— 客户端给会话改名（ACP unstable，`sessionCapabilities.title`）。
 *
 * 规范要点，逐条对应：
 *
 * - **会话不必开着**：`session/list` 能列出的任何一条都能改。开着的（本进程里任何一条
 *   连接开的）直接改；没开的临时恢复一个 agent（不挂 MCP、不改道读文件）改完就释放
 *   ——标题是日志里的一条事件，改名只能经由会话本身写进去。
 * - 不存在的会话 `-32002`；规范化（裁空白、按字节截断）之后为空的标题 `-32602`。
 * - **存下之后才应答**，应答里是实际存下的标题（可能被截断过）。
 * - 改过名之后**不再自动生成**：上游的 `rename` 以 `user` 来源写入，标题从此被钉住。
 *
 * 开着的会话同时会收到一条 `session_info_update`——那是 `session/title` 事件的
 * 实时映射（`src/mapping/updates.ts`），不是这里另发的。
 * @module
 */

import type { SetSessionTitleRequest, SetSessionTitleResponse } from '@agentclientprotocol/sdk/unstable'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Bridge } from '../bridge.js'
import { internalError, invalidParams, methodNotFound } from '../codec/errors.js'
import { TitleInvalid } from '../port/types.js'
import { rethrowMissingSession } from './session-missing.js'

/**
 * @param bridge - 运行时
 * @param params - ACP 请求
 * @returns 实际存下的标题
 */
export async function handleSetTitle(
  bridge: Bridge,
  params: SetSessionTitleRequest,
): Promise<SetSessionTitleResponse> {
  bridge.assertOpen()
  const titles = bridge.port.titles
  if (titles === undefined) throw methodNotFound('session/set_title requires the session-title service')
  if (typeof params.title !== 'string') throw invalidParams('title must be a string')

  const sessionId = SessionId(params.sessionId)
  const renameLive = async (): Promise<string | undefined> => {
    try {
      return await titles.renameLive(sessionId, params.title)
    } catch (error: unknown) {
      if (error instanceof TitleInvalid) throw invalidParams(`title is empty after normalization: ${error.message}`)
      throw error
    }
  }

  // 全程持会话锁，开着的那条路也不例外。同一个 id 的 `session/load` / `resume` 也拿它：
  //  - 没开着时要临时恢复，两边同时恢复会争同一条日志的写所有权，必有一方失败；
  //  - `session/load` 持锁直到重放发完，这里等它，改名的实时更新才排在重放之后——否则
  //    客户端最后显示的是重放里的旧标题。
  return await bridge.withSessionLock(sessionId, async () => {
    // 开着的（不论是哪条连接开的）直接改。
    const opened = await renameLive()
    if (opened !== undefined) return { title: opened }
    // 没开着：临时恢复一份来改。
    const handle = await bridge.port.sessions
      .resume({ sessionId })
      .catch(async (error: unknown) => await rethrowMissingSession(bridge, sessionId, error))
    try {
      const stored = await renameLive()
      if (stored === undefined) throw internalError(`session ${sessionId} was not live after resume`)
      return { title: stored }
    } finally {
      await handle.dispose()
    }
  })
}
