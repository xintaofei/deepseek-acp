/**
 * `session/options` —— 不建会话，先回答「一条会话开出来会是什么设置」。
 *
 * 客户端拿它在用户发第一句话之前画出模型、推理档位、文件权限这几个下拉与模式选择器
 * （Codeg 的「推荐」标记就靠这里的 `currentValue`：新会话的当前值就是部署推荐的那一个），
 * 而不必为了看一眼选项先建一条会话。选好的值随 `session/new` 的 `configOptions`
 * 一起送来（见 `session-config.ts` 的 `applyInitialOptions`）。
 *
 * 规范的硬约束：不建会话、不恢复会话、不发 `session/update`、不进 `session/list`、
 * 不改动任何已有会话。所以这里只**算**：
 *
 * - 不带 `sessionId`：部署路由、适配器默认档、部署默认沙箱模式、plan 关着
 *   （{@link freshControls}），与 `session/new` 建出来的那条一致。
 * - 带 `sessionId`：`session/load` / `session/resume` 会恢复成什么样（fork 之前问的是
 *   源会话，子会话继承的也是它）。开着的读活状态，没开的从日志折，见
 *   `SessionLifecycle.inspect`。不认识的会话 `-32002`；cwd 规则与恢复相同。
 *
 * 配置项的组装与开着的会话走同一个函数（`optionsWith`），两边不会分叉。
 * @module
 */

import { isAbsolute } from 'node:path'
import type { SessionOptionsRequest, SessionOptionsResponse } from '@agentclientprotocol/sdk/unstable'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Bridge } from '../bridge.js'
import { invalidParams, resourceNotFound } from '../codec/errors.js'
import { modeState } from '../config/modes.js'
import { sameWorkspace } from '../session/workspace-path.js'
import { freshControls, optionsWith } from './session-config.js'

/**
 * @param bridge - 运行时
 * @param params - ACP 请求
 * @returns 模式与配置项（与 `session/new` 应答里那两项同构）
 */
export async function handleSessionOptions(
  bridge: Bridge,
  params: SessionOptionsRequest,
): Promise<SessionOptionsResponse> {
  bridge.assertOpen()
  // 与建会话、恢复会话同样的约束：问的是「这样建会怎样」，建不了的就该在这里说。
  if (!isAbsolute(params.cwd)) {
    throw invalidParams(`cwd must be an absolute path: ${params.cwd}`)
  }
  if (params.additionalDirectories !== undefined && params.additionalDirectories.length > 0) {
    throw invalidParams('additionalDirectories is not supported')
  }

  const sessionId = params.sessionId ?? undefined
  if (sessionId === undefined) {
    const configOptions = await optionsWith(bridge, freshControls(bridge))
    // 新会话的 plan 总是关着（上游投影的初值），模式选择器停在「常规」。
    const modes = bridge.port.modes === undefined ? undefined : modeState({ active: false, pending: undefined })
    return {
      ...(configOptions.length > 0 ? { configOptions } : {}),
      ...(modes === undefined ? {} : { modes }),
    }
  }

  const settings = await bridge.port.sessions.inspect({
    sessionId: sessionId as SessionId,
    ...(bridge.config.provider !== undefined ? { provider: bridge.config.provider } : {}),
    ...(bridge.config.model !== undefined ? { model: bridge.config.model } : {}),
  })
  if (settings === undefined) throw resourceNotFound(sessionId)
  // 与 `session/load` 同一条 cwd 规则：工作区是不可变会话元数据，比的是目录不是字符串。
  if (settings.cwd !== undefined && !(await sameWorkspace(settings.cwd, params.cwd))) {
    throw invalidParams(
      `cwd mismatch: session ${sessionId} was created in ${settings.cwd}, request asked for ${params.cwd}`,
    )
  }
  const configOptions = await optionsWith(bridge, settings.controls)
  const modes = settings.plan === undefined ? undefined : modeState(settings.plan)
  return {
    ...(configOptions.length > 0 ? { configOptions } : {}),
    ...(modes === undefined ? {} : { modes }),
  }
}
