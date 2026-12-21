/**
 * TC-AUTHSTATUS-* —— `auth/status`：不发请求、不改状态，告诉客户端要不要先登录。
 *
 * 本 agent 的「登录」就是配好 `DEEPSEEK_API_KEY`（`--setup` 写的凭据文件，或环境变量）。
 * 凭据服务**关进临时目录**（harness 的 `settings`），继承环境显式给空
 * （`launchEnvironment: {}`）：不这样的话，开发机上真实的 key 会让「没登录」那条用例
 * 在本地绿、在 CI 上红（或者反过来）。
 */

import { describe, expect, it } from 'vitest'
import { OFFICIAL_CREDENTIAL_REF, OFFICIAL_PROVIDER } from '../src/config/official-route.js'
import { createHarness, type TestHarness } from './harness.js'
import { realTempDir } from './temp-dir.js'

/** 部署路由是官方路由、凭据关进临时目录的 harness。 */
function officialHarness(environment: Readonly<Record<string, string>> = {}): Promise<TestHarness> {
  return createHarness({
    config: { provider: OFFICIAL_PROVIDER },
    settings: realTempDir('dsacp-authstatus-'),
    launchEnvironment: environment,
  })
}

async function capabilities(h: TestHarness): Promise<Record<string, unknown>> {
  const init = await h.acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
  return init.agentCapabilities as Record<string, unknown>
}

describe('TC-AUTHSTATUS-01 能力位跟着凭据服务走', () => {
  it('挂了凭据服务：声明 auth.status', async () => {
    const h = await officialHarness()
    expect((await capabilities(h))['auth']).toEqual({ status: {} })
    h.disposeBridge()
  }, 30_000)

  it('没挂：不声明，调了照「没有这个方法」答（而不是 -32000）', async () => {
    const h = await createHarness()
    expect((await capabilities(h))['auth']).toBeUndefined()
    await expect(h.acp.request('auth/status', {})).rejects.toMatchObject({ code: -32601 })
    h.disposeBridge()
  }, 30_000)
})

describe('TC-AUTHSTATUS-02 状态', () => {
  it('没有 key：unauthenticated，不报账号', async () => {
    const h = await officialHarness()
    expect(await h.acp.request('auth/status', {})).toEqual({ state: 'unauthenticated' })
    h.disposeBridge()
  }, 30_000)

  it('环境变量给了 key：authenticated，账号只有标签与来源，key 的任何片段都不上线', async () => {
    const secret = 'sk-authstatus-env-fixture-QzXwVb'
    const h = await officialHarness({ DEEPSEEK_API_KEY: secret })
    expect(await h.acp.request('auth/status', {})).toEqual({
      state: 'authenticated',
      accounts: [{ label: 'DeepSeek API Key', active: true, description: '环境变量 DEEPSEEK_API_KEY' }],
    })
    // 直接查线上：key 的头尾（掩码预览常用的那几位）都不能出现。
    const written = JSON.stringify(h.wireLog)
    expect(written).not.toContain(secret)
    expect(written).not.toContain(secret.slice(-4))
    h.disposeBridge()
  }, 30_000)

  it('凭据文件里的 key（--setup 写的那一层）：authenticated，来源说的是凭据文件', async () => {
    const h = await officialHarness()
    await h.ctx.credentials.set(OFFICIAL_CREDENTIAL_REF, 'sk-authstatus-file-fixture-9876543210')
    expect(await h.acp.request('auth/status', {})).toEqual({
      state: 'authenticated',
      accounts: [{ label: 'DeepSeek API Key', active: true, description: '凭据文件（deepseek-acp --setup 写入）' }],
    })
    // 不推 `auth/status_update`：这个进程看不到登录状态的变化（`--setup` 在另一个进程里），
    // 进程内这次写入也不是登录流程的一部分。
    expect(h.wireLog.some((m) => m['method'] === 'auth/status_update')).toBe(false)
    h.disposeBridge()
  }, 30_000)

  it('部署路由不是官方路由：unknown —— 别的路由的凭据不归本端认识', async () => {
    // 缺省 harness 的部署路由是假适配器那一条。
    const h = await createHarness({ settings: realTempDir('dsacp-authstatus-'), launchEnvironment: {} })
    expect((await capabilities(h))['auth']).toEqual({ status: {} })
    expect(await h.acp.request('auth/status', {})).toEqual({ state: 'unknown' })
    h.disposeBridge()
  }, 30_000)

  it('问多少次都一样：只读，不改任何状态', async () => {
    const h = await officialHarness()
    const first = await h.acp.request('auth/status', {})
    const second = await h.acp.request('auth/status', {})
    expect(second).toEqual(first)
    expect((await h.ctx.credentials.describe(OFFICIAL_CREDENTIAL_REF)).configured).toBe(false)
    h.disposeBridge()
  }, 30_000)
})
