/**
 * `auth/status` —— 告诉客户端「现在能不能不登录就开会话」。
 *
 * 本 agent 的「登录」就是配一把 DeepSeek API Key（终端登录 `--setup` 写进
 * `$DSH_HOME/.credentials.yaml`，或者经环境变量 `DEEPSEEK_API_KEY` 给）。这里只问
 * 凭据服务「配没配、哪一层给的」，从不取值，也不发任何请求——规范要求处理它时不改
 * 任何状态、不以 `-32000` 拒绝（客户端正是来问要不要登录的）。
 *
 * - 部署路由是官方路由：key 配了是 `authenticated`（附一条只供显示的账号：标签与来源，
 *   没有 key 的任何片段），没配是 `unauthenticated`。
 * - 部署路由是别的（`DEEPSEEK_ACP_PROVIDER` 指向 pi-ai 配的路由）：那条路由的凭据不归
 *   本端认识，答 `unknown`——规范给的就是这个值，客户端按「不知道」处理。
 *
 * 不发 `auth/status_update`：凭据文件在进程里只读一次（`watch` 关着），`--setup` 在
 * 另一个进程里跑，跑完客户端重连——这个进程看不到登录状态的变化，也就无从推送。
 * 下一次问 `auth/status` 时答的就是新进程读到的。
 * @module
 */

import type { AuthAccount, AuthStatusRequest, AuthStatusResponse } from '@agentclientprotocol/sdk/unstable'
import type { Bridge } from '../bridge.js'
import { methodNotFound } from '../codec/errors.js'

/** 凭据来源层 → 给人看的说明。只说「在哪」，不说「是什么」。 */
const SOURCE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  file: '凭据文件（deepseek-acp --setup 写入）',
  env: '环境变量 DEEPSEEK_API_KEY',
  'project-env': '项目目录的 .env',
  'user-env': '用户目录的 .env',
}

/**
 * 已配好的那把 key，作为一条只供显示的账号。
 * @param source - 提供它的那一层；不认识的层名原样给出
 */
function apiKeyAccount(source: string | undefined): AuthAccount {
  const description =
    source === undefined ? undefined : Object.hasOwn(SOURCE_DESCRIPTIONS, source) ? SOURCE_DESCRIPTIONS[source] : source
  return { label: 'DeepSeek API Key', active: true, ...(description === undefined ? {} : { description }) }
}

/**
 * @param bridge - 运行时
 * @param _params - ACP 请求（只有 `_meta`）
 * @returns 登录状态
 */
export async function handleAuthStatus(bridge: Bridge, _params: AuthStatusRequest): Promise<AuthStatusResponse> {
  bridge.assertOpen()
  const auth = bridge.port.auth
  // 组合没挂凭据服务时不声明 `auth.status`，规范不许客户端调；调了就照「没有这个方法」答。
  if (auth === undefined) throw methodNotFound('auth/status requires a credential provider')
  const credential = await auth.credential(bridge.config.provider)
  if (credential === undefined) return { state: 'unknown' }
  if (!credential.configured) return { state: 'unauthenticated' }
  return { state: 'authenticated', accounts: [apiKeyAccount(credential.source)] }
}
