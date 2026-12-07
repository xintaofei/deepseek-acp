/**
 * TC-TITLE-* —— 会话标题（US-22）。
 *
 * 标题是**后来**才有的：它由第一条用户消息推导，因此不能在 `session/new` 的
 * 应答里给出，只能作为 `session_info_update` 推过去。列表那边则要从日志里折出
 * 来——header 里没有标题，也没有「最后活动时间」。
 */

import { describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { toSessionInfos } from '../src/protocol/session-list.js'
import type { SessionSummary } from '../src/port/types.js'
import { createHarness, waitFor, type TestHarness } from './harness.js'
import { realTempDir } from './temp-dir.js'

/** 客户端收到的标题更新，按到达顺序。 */
function titleUpdates(h: TestHarness): { title: string | null | undefined; updatedAt: string | null | undefined }[] {
  const seen: { title: string | null | undefined; updatedAt: string | null | undefined }[] = []
  h.onUpdate((update) => {
    const u = update as { sessionUpdate: string; title?: string | null; updatedAt?: string | null }
    if (u.sessionUpdate === 'session_info_update') seen.push({ title: u.title, updatedAt: u.updatedAt })
  })
  return seen
}

function summary(over: Partial<SessionSummary>): SessionSummary {
  return {
    sessionId: 's' as SessionId,
    cwd: '/w',
    createdAt: 0,
    title: undefined,
    updatedAt: undefined,
    ...over,
  }
}

describe('TC-TITLE-01 实时标题', () => {
  it('第一条用户消息之后推出标题，并带上事件自己的时间戳', async () => {
    const h = await createHarness({ title: true })
    const seen = titleUpdates(h)
    const { sessionId } = await h.acp.request('session/new', { cwd: realTempDir('dsacp-title-'), mcpServers: [] })

    // 建会话时还没有任何用户消息，也就没有标题可推。
    expect(seen).toEqual([])

    await h.acp.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '修复登录页的 CSRF 校验' }],
    })
    await waitFor(() => seen.length > 0, 5_000, 'session_info_update')

    expect(seen[0]?.title).toContain('修复登录页')
    // ISO 8601，且不是「现在」的近似 —— 取的是事件时间戳。
    expect(seen[0]?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    h.disposeBridge()
  }, 30_000)

  it('没挂标题服务时一条都不推 —— 不编一个标题出来', async () => {
    const h = await createHarness()
    const seen = titleUpdates(h)
    const { sessionId } = await h.acp.request('session/new', { cwd: realTempDir('dsacp-title-'), mcpServers: [] })
    await h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '你好' }] })

    expect(seen).toEqual([])
    h.disposeBridge()
  }, 30_000)
})

describe('TC-TITLE-02 恢复与列表', () => {
  it('session/load 重放同一条标题更新', async () => {
    const sessionsRoot = realTempDir('dsacp-title-root-')
    const cwd = realTempDir('dsacp-title-')
    const recorder = await createHarness({ sessionsRoot, title: true })
    const { sessionId } = await recorder.acp.request('session/new', { cwd, mcpServers: [] })
    await recorder.acp.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '修复登录页的 CSRF 校验' }],
    })
    recorder.disposeBridge()
    await recorder.retire()

    const loader = await createHarness({ sessionsRoot, title: true })
    const seen = titleUpdates(loader)
    await loader.acp.request('session/load', { sessionId, cwd, mcpServers: [] })

    // 恢复出来的会话同样要有名字，否则列表里有名字、打开之后变回一串 id。
    expect(seen).toHaveLength(1)
    expect(seen[0]?.title).toContain('修复登录页')
    loader.disposeBridge()
  }, 40_000)

  it('session/list 从日志折出标题与最后活动时间', async () => {
    const sessionsRoot = realTempDir('dsacp-title-root-')
    const cwd = realTempDir('dsacp-title-')
    const recorder = await createHarness({ sessionsRoot, title: true })
    const { sessionId } = await recorder.acp.request('session/new', { cwd, mcpServers: [] })
    await recorder.acp.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '把缓存换成 Redis' }],
    })
    recorder.disposeBridge()
    await recorder.retire()

    const reader = await createHarness({ sessionsRoot, title: true })
    const listed = await reader.acp.request('session/list', {})
    const entry = listed.sessions.find((s) => s.sessionId === sessionId)

    expect(entry?.title).toContain('把缓存换成')
    expect(entry?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    reader.disposeBridge()
  }, 40_000)
})

describe('TC-TITLE-03 列表投影', () => {
  it('按最后活动时间倒序，缺失时退回创建时间', () => {
    const infos = toSessionInfos([
      summary({ sessionId: 'old-but-active' as SessionId, createdAt: 1, updatedAt: 900 }),
      summary({ sessionId: 'new-but-idle' as SessionId, createdAt: 500 }),
      summary({ sessionId: 'newest' as SessionId, createdAt: 2, updatedAt: 1000 }),
    ])
    // 按创建时间排会把今天一直在聊的老会话压到末尾 —— 那正好是用户最想找的那条。
    expect(infos.map((s) => s.sessionId)).toEqual(['newest', 'old-but-active', 'new-but-idle'])
  })

  it('没有标题时不给这个字段 —— 客户端会退回显示 id', () => {
    const [info] = toSessionInfos([summary({})])
    expect(info).not.toHaveProperty('title')
    expect(info).not.toHaveProperty('updatedAt')
  })
})

describe('TC-TITLE-04 客户端改名（session/set_title）', () => {
  const setTitle = (h: TestHarness, sessionId: string, title: string) =>
    h.acp.request('session/set_title', { sessionId, title })

  it('能力位跟着标题服务走', async () => {
    const withTitle = await createHarness({ title: true })
    const on = await withTitle.acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    expect(on.agentCapabilities?.sessionCapabilities?.title).toEqual({})
    withTitle.disposeBridge()

    const without = await createHarness()
    const off = await without.acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    expect(off.agentCapabilities?.sessionCapabilities?.title).toBeUndefined()
    without.disposeBridge()
  })

  it('开着的会话：存下规范化后的标题，推一条 session_info_update，之后不再被自动标题覆盖', async () => {
    const h = await createHarness({ title: true })
    const seen = titleUpdates(h)
    const { sessionId } = await h.acp.request('session/new', { cwd: realTempDir('dsacp-title-'), mcpServers: [] })

    expect(await setTitle(h, sessionId, '  我的会话  ')).toEqual({ title: '我的会话' })
    await waitFor(() => seen.some((u) => u.title === '我的会话'), 5_000, 'title update')

    // 第一条用户消息本来会推出一个回退标题；改过名之后不再有。
    await h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '修复登录页的 CSRF 校验' }] })
    expect(seen.map((u) => u.title)).toEqual(['我的会话'])
    h.disposeBridge()
  }, 30_000)

  it('空标题 -32602；不存在的会话 -32002', async () => {
    const h = await createHarness({ title: true, sessionsRoot: realTempDir('dsacp-title-root-') })
    const { sessionId } = await h.acp.request('session/new', { cwd: realTempDir('dsacp-title-'), mcpServers: [] })
    await expect(setTitle(h, sessionId, '   ')).rejects.toMatchObject({ code: -32602 })
    await expect(setTitle(h, '00000000-0000-4000-8000-000000000000', 'x')).rejects.toMatchObject({ code: -32002 })
    h.disposeBridge()
  }, 30_000)

  it('没开着的会话也能改：改名落盘，列表与重新打开都看得到', async () => {
    const root = realTempDir('dsacp-title-root-')
    const cwd = realTempDir('dsacp-title-')
    const first = await createHarness({ title: true, sessionsRoot: root })
    const { sessionId } = await first.acp.request('session/new', { cwd, mcpServers: [] })
    await first.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '原来的问题' }] })
    await first.retire()

    const second = await createHarness({ title: true, sessionsRoot: root })
    expect(await setTitle(second, sessionId, '改过的名字')).toEqual({ title: '改过的名字' })
    const listed = await second.acp.request('session/list', {})
    expect(listed.sessions.find((s) => s.sessionId === sessionId)?.title).toBe('改过的名字')
    await second.retire()

    const third = await createHarness({ title: true, sessionsRoot: root })
    const seen = titleUpdates(third)
    await third.acp.request('session/load', { sessionId, cwd, mcpServers: [] })
    expect(seen.at(-1)?.title).toBe('改过的名字')
    third.disposeBridge()
  }, 30_000)

  it('开着的会话改名后立刻列表：已经落盘，列出来的是新标题', async () => {
    const h = await createHarness({ title: true, sessionsRoot: realTempDir('dsacp-title-root-') })
    const { sessionId } = await h.acp.request('session/new', { cwd: realTempDir('dsacp-title-'), mcpServers: [] })
    await h.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '原来的问题' }] })
    await setTitle(h, sessionId, '马上就要看到')
    const listed = await h.acp.request('session/list', {})
    expect(listed.sessions.find((s) => s.sessionId === sessionId)?.title).toBe('马上就要看到')
    h.disposeBridge()
  }, 30_000)

  it('没开着的会话：改名与 session/load 同时来，两边都成功', async () => {
    const root = realTempDir('dsacp-title-root-')
    const cwd = realTempDir('dsacp-title-')
    const first = await createHarness({ title: true, sessionsRoot: root })
    const { sessionId } = await first.acp.request('session/new', { cwd, mcpServers: [] })
    await first.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '原来的问题' }] })
    await first.retire()

    const second = await createHarness({ title: true, sessionsRoot: root })
    const titles = titleUpdates(second)
    const [renamed] = await Promise.all([
      setTitle(second, sessionId, '并发改名'),
      second.acp.request('session/load', { sessionId, cwd, mcpServers: [] }),
    ])
    expect(renamed).toEqual({ title: '并发改名' })
    // 不论谁先拿到锁，客户端最后看到的都得是新标题：改名在前，重放的就是新历史；打开在前，
    // 改名走开着的那条路，实时推一条新标题。
    await waitFor(() => titles.at(-1)?.title === '并发改名', 5_000, 'latest title is the new one')
    // 先改名、后打开，再改一次也照样能改（走开着的那条路）。
    expect(await setTitle(second, sessionId, '再改一次')).toEqual({ title: '再改一次' })
    second.disposeBridge()
  }, 30_000)

  it('没开着的会话：改完名紧接着打开，不会撞上写所有权', async () => {
    const root = realTempDir('dsacp-title-root-')
    const cwd = realTempDir('dsacp-title-')
    const first = await createHarness({ title: true, sessionsRoot: root })
    const { sessionId } = await first.acp.request('session/new', { cwd, mcpServers: [] })
    await first.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '原来的问题' }] })
    await first.retire()

    const second = await createHarness({ title: true, sessionsRoot: root })
    await setTitle(second, sessionId, '改完就开')
    await second.acp.request('session/load', { sessionId, cwd, mcpServers: [] })
    second.disposeBridge()
  }, 30_000)

  it('跨连接：一条连接临时恢复改名，另一条同时打开同一条会话，两边都成功', async () => {
    const root = realTempDir('dsacp-title-root-')
    const cwd = realTempDir('dsacp-title-')
    const first = await createHarness({ title: true, sessionsRoot: root })
    const { sessionId } = await first.acp.request('session/new', { cwd, mcpServers: [] })
    await first.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '原来的问题' }] })
    await first.retire()

    const host = await createHarness({ title: true, sessionsRoot: root })
    const other = await host.connectAnother()
    const [renamed] = await Promise.all([
      setTitle(host, sessionId, '跨连接改名'),
      other.request('session/load', { sessionId, cwd, mcpServers: [] }),
    ])
    expect(renamed).toEqual({ title: '跨连接改名' })
    host.disposeBridge()
  }, 30_000)

  it('改名正好落在打开的「恢复之后、重放之前」：客户端最后看到的仍是新标题', async () => {
    const root = realTempDir('dsacp-title-root-')
    const cwd = realTempDir('dsacp-title-')
    const first = await createHarness({ title: true, sessionsRoot: root })
    const { sessionId } = await first.acp.request('session/new', { cwd, mcpServers: [] })
    await first.acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '原来的问题' }] })
    await first.retire()

    const h = await createHarness({ title: true, sessionsRoot: root })
    const titles = titleUpdates(h)
    // 卡在「会话已经活了、重放还没发」的那一刻发起改名，并给它充分的时间抢跑。
    const agents = h.ctx.agents as unknown as { resume: (...args: unknown[]) => Promise<unknown> }
    const resume = agents.resume.bind(agents)
    let renaming: Promise<unknown> | undefined
    agents.resume = async (...args: unknown[]) => {
      const handle = await resume(...args)
      renaming = setTitle(h, sessionId, '抢跑的新标题')
      await new Promise((settle) => setTimeout(settle, 50))
      return handle
    }

    await h.acp.request('session/load', { sessionId, cwd, mcpServers: [] })
    expect(await renaming).toEqual({ title: '抢跑的新标题' })
    await waitFor(() => titles.at(-1)?.title === '抢跑的新标题', 5_000, 'latest title is the new one')
    h.disposeBridge()
  }, 30_000)
})
