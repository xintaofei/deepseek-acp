/**
 * `HarnessPort` 的进程内实现：直接消费 dsh 的接口级服务。
 *
 * 只用接口级服务（`ctx.agents` 及事件），不依赖具体的 agent loop——这保持了
 * 上游对 UI/客户端驱动型插件的依赖方向约定。
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// `model-selection` 由包根 re-export（`export * from './model-selection.ts'`），
// 没有 `./model-selection` 子路径导出。投影定义是 `inspect` 折落盘日志用的：恢复时
// `agent.model` 读的就是这个投影，自己另写一套折法迟早与它分叉。
import { installModelSelection, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { SANDBOX_MODES, setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import {
  BlockAssembler,
  ReasoningEffortId,
  createSystemMessage,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
} from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
// 分叉时要给出继承前缀的长度，而那是个 branded number：裸 `seed.length` 编译不过。
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
// 这一行同时干两件事：把 `sessionPersistence` 合并到 Context 的服务表上（本 port
// 只 inject `agents`，持久化走 `ctx.get` 这条可选路径；没有它 `get` 的返回值是
// any，下面的 header 映射会静默失去类型检查），以及给 `readStored` 一个入参类型。
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
// 「会话不存在」现在是个**类型**而不是一句错误文案。`presence` 的分诊靠它，
// 见下面那段注释。
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
// 这个不是纯类型导入：`foldSessionTitle` 是个不依赖服务的纯函数，日志里没有
// 标题事件时它返回 undefined，因此组合没挂标题服务时照样安全。
import { SessionTitleInvalidError, foldSessionTitle } from '@deepseek-ai/dsh-session-title'
// 同样是侧效应类型导入：命令面与 plan mode 都是**可选**组合件，只经 `ctx.get`
// 取用；没有这两行，`get` 的返回值退化成 any，下面的窄化就静默失去类型检查。
// plan mode 那一行同时带进它的投影定义（纯数据，不依赖服务），`inspect` 折落盘
// 日志时与模型选择同理用它。
import type {} from '@deepseek-ai/dsh-commands'
import { planProjectionDefinition, type PlanUnitState } from '@deepseek-ai/dsh-plan-mode'
// 技能注册表同样是可选组合件。这一行**不是**纯类型导入：`isUserInvocable` 是个
// 读 `invocation.userInvocable` 的纯函数谓词，自己判等于把上游的策略规则抄一遍。
import { isUserInvocable } from '@deepseek-ai/dsh-skill'
// provider 配置面（`providers/*`）用得到的纯函数构造器：凭据引用。不引入服务依赖。
//
// 设置服务那边**不再需要一个构造器**：命名空间的校验从运行时的 `settingsNamespace()`
// 换成了模板字面量类型（`SettingsNamespaceInput`），字面量在编译期就校验，而
// `entry.settingsNs` 这种 `string` 原样收下——它来自适配器目录，不是我们拼的。
//
// 线协议词表**不在这里静态 import**：它归 `dsh-llm-pi-ai` 所有，而那个包 import
// 一次要 5 秒，静态引用会把这 5 秒加到每一次启动上。改走惰性加载器。
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { ensurePiAi, loadPiAi } from '../composition/pi-ai.js'
import { OFFICIAL_CREDENTIAL_REF, OFFICIAL_PROVIDER } from '../config/official-route.js'
import { admitEncodedImages } from '@deepseek-ai/dsh-attachment'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import * as FsTool from '@deepseek-ai/dsh-tool-fs'
import { mountSessionFs, type ClientTextReader } from '../composition/session-fs.js'
import { WORKSPACE_ORDER, WORKSPACE_SECTION, localDate, renderWorkspace } from '../composition/workspace.js'
import { mountMcpServers, type MountedMcpServer } from '../mcp/mount.js'
import type { McpMountSpec } from '../mcp/spec.js'
import { ForkPointUnresolved, forkPointBoundary, type ForkPoint } from '../session/fork-point.js'
import { turnCursors } from '../session/cursors.js'
import {
  REWIND_CURSOR_PREFIX,
  planTombstone,
  resolveRewindTarget,
  rewoundRanges,
  visibleEvents,
} from '../session/rewind.js'
import type {
  AgentHandle,
  AuthPlane,
  CommandPlane,
  ControlValues,
  EncodedImage,
  HarnessPort,
  ImagePlane,
  ModePlane,
  PromptPart,
  ProviderPlane,
  SessionCatalog,
  SessionControls,
  SessionPresence,
  SessionSettings,
  SessionSummary,
  SamplePlane,
  SkillPlane,
  TitlePlane,
} from './types.js'
import { TitleInvalid } from './types.js'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    /** 预测下一条输入的那次取样，见 `SamplePlane` */
    'prompt-suggestion': true
  }
}

/** 本插件需要注入的服务名。 */
export const REQUIRED_SERVICES = ['agents'] as const

/**
 * `session/list` 折标题时同时读取的日志条数上限。
 *
 * 不设上限会在会话多的机器上一次性打开成百上千个文件句柄；设成 1 又会让列表
 * 变成串行 IO。
 */
const LIST_READ_CONCURRENCY = 8

/**
 * 技能发现的等待上限（毫秒）。
 *
 * 本项目默认只挂本地提供方（读几个目录，毫秒级），这个上限对它形同不存在。它挡的
 * 是宿主自己 `registerProvider` 进来的远程源：注册表**会**把 `signal` 透传给提供方
 * 并在取消后停止等待，所以超时能把「会话永远打不开」降级成「这一次列表里没有技能」。
 *
 * 数值取 2 秒：斜杠补全的目录是打开会话时算的，用户此刻在等界面，再久就该先给他
 * 一个能用的会话。
 */
const SKILL_DISCOVERY_TIMEOUT_MS = 2_000

/**
 * 技能描述在**斜杠补全里**的长度上限。
 *
 * `SkillSummary.description` 本身没有上限——`dsh-tool-skill` 那个 500 字的上限只
 * 作用于模型侧目录渲染，管不到这里。frontmatter 里写一整段的技能是存在的（本机
 * `~/.agents/skills` 里就有），原样塞进下拉框会把列表撑坏。
 */
const SKILL_DESCRIPTION_MAX = 120

/**
 * 单行化并截断到 `max` 个**码位**。
 *
 * 按码位而非 `.length` 切：后者切的是 UTF-16 码元，正好落在代理对中间时会产出半个
 * 字符，客户端那边显示成替换符。中文全在 BMP 里察觉不到，emoji 一试就现形。
 *
 * 先把换行折成空格：frontmatter 的 `description` 允许多行，而这个值要进的是下拉框
 * 的一行。
 * @param text - 原文
 * @param max - 上限（含省略号）
 * @returns 单行、不超过 max 个码位的文本
 */
function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const points = [...flat]
  if (points.length <= max) return flat
  return `${points.slice(0, max - 1).join('')}…`
}

/**
 * 带并发上限的 map，保持输入顺序。
 * @param items - 输入
 * @param limit - 同时进行的任务数上限
 * @param fn - 每项的处理函数
 */
async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++
      const item = items[index]
      if (item === undefined) return
      results[index] = await fn(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/**
 * 读一条已落盘会话的完整日志。
 *
 * 上游把「读一条日志」从服务级的 `inspect()` 换成了**逐会话句柄**：`open(id,
 * 'read')` 要一条只读通道，`read()` 取事件，用完 `close()`。三步收在这里，
 * 是因为四个调用点各写一遍 try/finally，迟早有一个漏掉 close ——读句柄不占
 * 写所有权，但仍持有后端资源。
 *
 * **`'read'` 而非 `'write'`**：只是要把历史念给客户端听，不该顺手取得写所有权
 * ——那会把同一条会话正开着的写句柄挤掉。这也是旧代码选 `inspect` 而非 `load`
 * 的同一条理由，只是现在由 access 参数直接表达。
 * @param persistence - 持久化后端
 * @param sessionId - 会话 id
 * @returns 存储元数据与按 seq 升序的完整事件
 */
async function readStored(
  persistence: SessionPersistence,
  sessionId: SessionId,
): Promise<{ readonly meta: SessionHeader; readonly events: readonly SessionEvent[] }> {
  const handle = await persistence.open(sessionId, 'read')
  try {
    const { events } = await handle.read()
    return { meta: handle.header, events }
  } finally {
    await handle.close()
  }
}

/**
 * 一组定值的 {@link ControlValues}：`inspect` 交出去的是读出来那一刻的设置，不是活的控制面。
 * @param selection - 模型选择；没有时 undefined（与 `agent.model.current()` 同义）
 * @param sandbox - 有效沙箱模式；没挂 sandboxPolicy 时 undefined
 */
function fixedControls(
  selection: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | undefined,
  sandbox: string | undefined,
): ControlValues {
  return {
    model: () => selection?.model,
    provider: () => selection?.provider,
    reasoningEffort: () => selection?.reasoningEffort,
    sandboxMode: () => sandbox,
  }
}

/**
 * 选出可以当 fork 种子的那一段历史。
 *
 * 有分叉点时截到指名那条助手消息所在回合结束为止（见
 * `src/session/fork-point.ts`）；没有时才是下面这条尾部规则。
 *
 * 规则只有一条：**种子不能停在一个没结束的回合里**。上游对种子的校验写得很死
 * （「no open turn/step or dangling tool call」），停在半截回合上会在建会话时
 * 被拒——而那条错误信息是从会话边界深处抛出来的，读起来与用户做的事毫无关系。
 *
 * 与上游 `SessionStore.fork` 的差别在**撞上开着的回合时怎么办**：那边报
 * `OPEN_TURN` 让调用方自己挑一个更早的 boundary，而 ACP 的 `session/fork` 根本
 * 没有 boundary 参数，把错误原样转出去等于告诉用户「这个会话不能 fork」，且没有
 * 任何补救办法。所以这里改成**往前退到最后一个完整回合**：
 *
 *  - 正常会话（最后一条是 `turn/end` 或其后的事件）→ 一条不丢，全量继承。
 *  - 进程崩在半截回合上的日志 → 继承到上一个完整回合为止。那半截回合永远不会
 *    补完，为它拒绝整次 fork 没有意义。
 *
 * 「回合正在跑」是另一回事，不在这里处理：那种情况下等一会儿就好，协议层会在
 * 更早的地方拦下来并说清楚（见 `src/protocol/session-fork.ts`）。
 * @param events - 父会话的完整事件日志，按 seq 升序
 * @param point - 客户端指名的分叉点；缺席时按上面的尾部规则取
 * @param pendingCut - 父会话已应答、还没落盘的回退截断点
 * @returns 可安全用作种子的前缀；父会话尚无事件时为空
 * @throws 给了分叉点却认不出来时抛 `ForkPointUnresolved`
 */
function forkSeed(
  events: readonly SessionEvent[],
  point: ForkPoint | undefined,
  pendingCut: number | undefined,
  cursor?: string,
): readonly SessionEvent[] {
  // 指名了分叉点就按它截。这条路径**不**再走下面的尾部退让：那是给「日志停在
  // 半截回合上」兜底的，而分叉点自己已经落在某个 `turn/end` 上。
  if (point !== undefined) return events.slice(0, forkPointBoundary(events, point, pendingCut) + 1)
  // 指名了游标：截到游标那一轮之前。认游标只看客户端看得见的回合；截法与下面的
  // 「已应答的回退」是同一件事——都是「这一轮及以后不要」。
  if (cursor !== undefined) {
    const found = turnCursors(visibleEvents(events, pendingCut), []).get(cursor)
    if (found === undefined) {
      throw new ForkPointUnresolved(
        `cursor ${REWIND_CURSOR_PREFIX}${cursor} is not a cursor of the parent session; use a cursorId from its cursor_update`,
      )
    }
    return events.slice(0, lastVisibleTurnEndBefore(events, found.cutSeq) + 1)
  }
  // 父会话有一个已应答、还没落盘的回退：客户端眼里截断点之后的回合已经没了，
  // 子会话不该把它们继承回来。
  //
  // 截法见 `lastVisibleTurnEndBefore`。
  if (pendingCut !== undefined) events = events.slice(0, lastVisibleTurnEndBefore(events, pendingCut) + 1)
  // 从后往前找第一个回合边界。找到 `turn/end` 说明最后一个回合是关上的，整段
  // 都能用；找到 `turn/start` 说明它之后的事件属于一个没结束的回合。
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = events[index]?.type
    if (type === 'turn/end') break
    if (type === 'turn/start') return events.slice(0, index)
  }
  return events
}

/**
 * `cut` 之前最后一个可见回合的 `turn/end` 的下标；没有时 -1。
 *
 * 种子截在这里而不是 `cut` 本身，有两处都不能少：
 *
 *  - 不截在 `cut`（那一轮的 `turn/start`）之前：两者之间躺着把那条消息放进收件箱的
 *    `agent/inbox/spliced`。子会话从种子里折出收件箱时会看到一条「进了、还没被认领」
 *    的消息，一开第一轮就把它当作待办跑掉——不要的那句话在子会话里又说了一遍。
 *  - 要跳过**更早的回退已经遮住**的回合：那些回合的截断标记写在它们之后的第一轮里，
 *    而那一轮可能正是这次不要的。停在被遮住的回合末尾，种子就带着那段历史却丢了遮住
 *    它的标记，子会话的模型会重新看见它。
 */
function lastVisibleTurnEndBefore(events: readonly SessionEvent[], cut: number): number {
  const hidden = rewoundRanges(events)
  for (let index = Math.min(cut, events.length) - 1; index >= 0; index -= 1) {
    if (events[index]?.type !== 'turn/end') continue
    if (hidden.some((range) => index >= range.from && index < range.to)) continue
    return index
  }
  return -1
}

/**
 * 从请求头里摘出授权密钥。
 *
 * ACP 的 `providers/set` 把密钥放在 `headers` 里（多半是 `Authorization:
 * Bearer <key>`），而上游 profile 要的是一个**凭据引用名**。两者之间必须有这一
 * 步转换，否则密钥会原样写进 `settings.yaml` —— 那个文件是明文的、会被配置界面
 * 整段读出来、也常常被用户贴进 issue 里。
 *
 * 头名大小写不敏感（HTTP 语义），`Bearer` 前缀去掉后再存：存进去的应该是密钥
 * 本身，让上游决定怎么拼头。
 * @param headers - 客户端给的完整头表
 * @returns 密钥；没有授权头时 undefined
 */
function authorizationSecret(headers: Readonly<Record<string, string>> | undefined): string | undefined {
  if (headers === undefined) return undefined
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (lower !== 'authorization' && lower !== 'x-api-key' && lower !== 'api-key') continue
    const trimmed = value.trim()
    if (trimmed.length === 0) continue
    return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, '') : trimmed
  }
  return undefined
}

/**
 * 某条 provider 路由的凭据引用名。
 *
 * 引用名的字符集比路由 key 窄（POSIX 标识符那一档），所以非法字符一律换成下划线
 * 再大写——`acme-gateway` → `ACME_GATEWAY_API_KEY`，与用户手写配置时的习惯一致。
 * @param provider - 路由 key
 */
function credentialRefFor(provider: string): string {
  return `${provider.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_API_KEY`
}

/**
 * 把一个值包进嵌套路径里，供 `settings.update` 深合并。
 *
 * `update` 的语义是 deep-merge 到用户段，因此要改 `providers.acme` 就得交给它一个
 * `{providers: {acme: {...}}}` 形状的补丁，而不是那条 profile 本身。
 * @param path - 从段根到目标的路径；空数组表示整段就是目标
 * @param value - 放在路径末端的值
 */
function nest(path: readonly string[], value: unknown): unknown {
  return path.reduceRight<unknown>((inner, segment) => ({ [segment]: inner }), value)
}

/**
 * 基于 Cordis context 构造进程内 port。
 * @param ctx - 已注入 `agents` 的插件 context
 */
/**
 * 会话锁表，按**共享的持久化**分：同一进程里的每个 bridge 各建一个端口，但共用一份
 * 持久化，锁必须跟着共享的那一份走（见 SessionLifecycle.withLock）。
 *
 * 键用持久化服务的 `identity`：Cordis 经由不同插件上下文取到的服务可能是不同的代理
 * 对象，拿对象当键就分成了两张表；`identity` 是上游专门给的「穿过代理也不变」的身份。
 * 没挂持久化时恢复本来就做不了，锁只是走个过场，退回用注册表对象当键。
 *
 * 链尾跑完就从表里摘掉，表的大小只与此刻在排队的会话数有关。
 */
const SESSION_LOCKS = new Map<unknown, Map<SessionId, Promise<void>>>()

export function createInProcessPort(ctx: Context): HarnessPort {
  // ACP 处理器在本插件的注入作用域之外执行，故在 apply 期捕获服务，
  // 而不是在回调里惰性读取。
  const agents = ctx.agents
  // 工具注册表是可选的：本插件只 inject `agents`，读一个未注入的服务在 Cordis
  // 下会抛错，所以走 `get` 这条明确的可选路径。
  const tools = ctx.get('tools')
  const persistence = ctx.get('sessionPersistence')
  // 列表的标题索引是可选的：没挂就退回逐条读日志（会话少、或用例里都够用）。
  const listIndex = ctx.get('sessionListIndex')
  const sessions = ctx.get('sessions')
  const commandRuntime = ctx.get('commands')
  const planMode = ctx.get('planMode')
  const skillRegistry = ctx.get('skills')

  /** 会话工作区那一段；新建与恢复共用，两条路径的上下文必须一致。 */
  const workspaceSection = (agentCtx: Context, cwd: string | undefined): void => {
    // 宿主组合可能没挂 systemPrompt——本 port 只声明依赖 `agents`，
    // 缺席时安静跳过而不是让建会话失败。
    if (cwd === undefined) return
    agentCtx.systemPrompt?.section({
      name: WORKSPACE_SECTION,
      order: WORKSPACE_ORDER,
      text: renderWorkspace({ cwd, platform: process.platform, date: localDate(new Date()) }),
    })
  }

  /**
   * 会话作用域的完整装配。
   *
   * `async` 且返回 `void`：工厂会对 setup 的返回值调 `.commit()`，直接把
   * Promise 交回去会崩（约束 C3，TC-CONTRACT-02 守护）。
   *
   */
  const setupSession =
    (
      cwd: string | undefined,
      mcpServers: readonly McpMountSpec[] | undefined,
      readDelegate: ClientTextReader | undefined,
      mounted: MountedMcpServer[],
    ) =>
    async (agentCtx: Context): Promise<void> => {
      workspaceSection(agentCtx, cwd)
      // DSH 0.2.2 起模型选择归 agent 自己（`agent.model`），这里装的只剩「换了模型
      // 就给下一步补一句切换提示」那个 pre-step 监听：模型据此知道上面几轮是谁写的。
      // 必须装在 agent 作用域，与上游的要求一致。
      installModelSelection(agentCtx)
      // 文件工具也装在这里（US-25）：它是唯一读 `ctx.fs` 的插件，而它捕获
      // 自己的挂载 context，所以只有装在会话作用域，读改道才可能生效。
      await mountSessionFs(agentCtx, FsTool, readDelegate)
      if (mcpServers !== undefined && mcpServers.length > 0) {
        mounted.push(...(await mountMcpServers(agentCtx, mcpServers, McpClient, McpClient.connectionStatusOf)))
      }
    }

  /** 一次成功解析的模型元数据；`undefined` 表示解析过但拿不到。 */
  type ResolvedModel = LlmResolvedModelInfo | undefined

  /**
   * provider/model → 已解析的模型元数据。**键存在即「解析已完成」**，值为
   * `undefined` 表示解析失败或适配器没给——与「还没解析」（键不存在）是两回事：
   * 前者不该反复重试。
   *
   * 键的分隔符写成 U+0000 转义而非裸字节：NUL 拼不出歧义（provider/model 的 id
   * 里不可能有），但源码里躺一个不可见控制字符会让 grep 把整个文件当二进制跳过
   * ——那正是它被发现的方式。
   */
  const resolved = new Map<string, ResolvedModel>()
  /** 同一路由的在途解析，供需要**等**结果的调用方复用，避免并发重复请求。 */
  const resolving = new Map<string, Promise<ResolvedModel>>()

  const routeKey = (provider: string, model: string): string => `${provider}\u0000${model}`

  /** 起一次解析，或复用在途的那次。 */
  const resolveModel = (provider: string, model: string): Promise<ResolvedModel> => {
    const key = routeKey(provider, model)
    const inflight = resolving.get(key)
    if (inflight !== undefined) return inflight
    if (resolved.has(key)) return Promise.resolve(resolved.get(key))
    const llm = ctx.get('llm')
    if (llm === undefined) {
      resolved.set(key, undefined)
      return Promise.resolve(undefined)
    }
    const task = llm
      .resolveModelInfo(provider, model)
      .then(
        (info): ResolvedModel => info,
        // 失败也记住：适配器没有目录条目、或解析要走网络而网络不通时，
        // 每次都重试是纯粹的浪费，而结果不会变好。
        (): ResolvedModel => undefined,
      )
      .then((info) => {
        resolved.set(key, info)
        resolving.delete(key)
        return info
      })
    resolving.set(key, task)
    return task
  }

  /**
   * **同步**取上下文窗口，未命中时顺手起一次解析并先返回 undefined。
   *
   * 只有这一处非同步不可：用量上报走的是事件映射那条纯同步链。其余读元数据的
   * 地方（配置项组装）本来就是 async 的，直接 await {@link resolveModel} 更准，
   * 不必忍受「缓存没热就先不报」。
   */
  const contextWindowOf = (provider: string, model: string): number | undefined => {
    const key = routeKey(provider, model)
    if (resolved.has(key)) return resolved.get(key)?.context?.contextWindow
    void resolveModel(provider, model)
    return undefined
  }

  /**
   * 组装单会话控制面。
   *
   * 模型选择读写都经 `agent.model`（DSH 0.2.2）。它是**落盘**的：`select()` 往会话
   * 日志里追加一条 `model/selection`，`current()` 从日志折出来——先看还没被请求用掉的
   * 那次选择，再看最近一次请求实际用的模型，都没有才退回建 agent 时给的
   * `agentOptions`。所以恢复与 fork 出来的会话沿用的是日志里的模型，不是这次连接的
   * 默认值；默认值只管从没发过请求的会话。
   * @param agent - 该会话的 agent
   */
  const controlsFor = (agent: Agent): SessionControls => {
    /** 读当前选择的窗口；顺带把未命中的解析起起来。 */
    const windowNow = (): number | undefined => {
      // 读的是**当前**选择：会话内换了模型，窗口大小要跟着换，否则用量条的
      // 分母还停在旧模型上——那种错误看起来完全正常。
      const current = agent.model.current()
      return current === undefined ? undefined : contextWindowOf(current.provider, current.model)
    }
    // 建会话时先热一次：否则本会话第一条 `assistant/message` 必然读到空缓存，
    // 用量要等到第二轮才出现。
    windowNow()

    return {
      model: () => agent.model.current()?.model,
      provider: () => agent.model.current()?.provider,
      contextWindow: windowNow,
      reasoningEffort: () => agent.model.current()?.reasoningEffort,
      setRoute: (provider: string, model: string) => {
        // **不再保留原 provider**：模型下拉现在是跨 provider 的分组列表，一次
        // 选择同时定下走哪条路由与用哪个模型。上游的选择本来就是完整的
        // `{provider, model}` 对，换 provider 是合法的。
        //
        // 仍然要求会话已有选择（`current() !== undefined`）才写：没有初始路由的
        // 会话（建会话时缺 provider/model）连模型配置项都不 advertise，此时收到
        // 一次设置只可能来自伪造的请求，凭空造一个选择等于替用户做了决定。
        //
        // **推理档位一并清空**：词表随模型变（有的路由只剩 `off`）。留着旧模型
        // 的选择，`LlmRuntime` 会在下一次请求里抛 `UNSUPPORTED_REASONING_EFFORT`
        // ——它校验有效档位在新词表里。也就是说不清空的后果是一次响亮的失败，
        // 不是静默走偏；清空把它变成一次平滑的重置，回到新模型的默认档，这正是
        // 上游对「未选中档位」的定义。跨 provider 时这一条更要紧：两个适配器的
        // 档位词表可以毫无交集。`select()` 不带档位就是「回到适配器默认」，不继承
        // 上一次的档位，正好是这里要的语义。
        if (agent.model.current() === undefined) return
        agent.model.select({ provider, model })
        // 换模型同样要热：新模型的窗口没解析过，不热的话切换后第一轮的用量条
        // 会整条消失，看起来像功能坏了。
        windowNow()
      },
      setReasoningEffort: (effort: string | undefined) => {
        const current = agent.model.current()
        // 没有选择就无处安放（缺 provider 的会话，档位项也不会 advertise）。
        if (current === undefined) return
        agent.model.select({
          provider: current.provider,
          model: current.model,
          ...(effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) }),
        })
      },
      sandboxMode: () => {
        const policy = ctx.get('sandboxPolicy')
        if (policy === undefined) return undefined
        return policy.overrideOf(agent.session) ?? policy.defaultMode
      },
      setSandboxMode: (mode: string) => {
        // 组合没挂 sandboxPolicy 时不该走到这里——该配置项根本不会 advertise。
        if (ctx.get('sandboxPolicy') === undefined) return
        // 写进**会话日志**而非内存：模式因此随 `session/load` 一起恢复，
        // 而不是恢复出一个看起来一样、实际权限被悄悄放宽或收紧的会话。
        setSandboxMode(agent.session, mode as SandboxMode)
      },
    }
  }

  // ── 回退（`_session/rewind`）──────────────────────────────────────
  //
  // 已应答、还没落盘的截断点，按 agent 记。WeakMap：会话关掉、agent 被回收，这条
  // 记录跟着消失——那时回退等于没发生，日志原样，不会留下半截状态。
  //
  // **只在内存里**：进程在 rewind 与下一个 prompt 之间退出，这次回退就丢了，重新
  // 打开会话看到的是回退前的历史。客户端的做法是 rewind 之后立刻发 prompt，窗口
  // 只有一个往返；为它另写一份侧文件，换来的是一份要与日志保持一致的第二真相。
  //
  // `endSeq` 是回退那一刻日志的长度：截断点到它之间是被退掉的；之后的（下一轮）
  // 不是——标记写下之前，游标就靠它分清两者。
  const pendingRewinds = new WeakMap<
    Agent,
    { readonly cutSeq: number; readonly targetSeq: number; readonly endSeq: number }
  >()

  /**
   * 在这一步里写下截断标记。
   *
   * 由 `step/start` 触发但**不在它的发布回调里写**：上游禁止在一次 append 的发布
   * 过程中再 append。挪到微任务里，发布已经结束，而模型请求还远没发出去（中间隔着
   * 异步的组装），这一步一定还开着。保险起见仍然现场核对一次：万一这一步已经关了，
   * 截断点留着等下一步——写在步骤之外的 `system/message` 会让日志在重载时被判为
   * 损坏，整条会话打不开。
   */
  const materializeRewind = (agent: Agent, turn: number, step: number): void => {
    const pending = pendingRewinds.get(agent)
    if (pending === undefined || agents.get(agent.id) !== agent) return
    const events = agent.session.snapshotEvents()
    let currentTurnStart: number | undefined
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event === undefined) continue
      if (event.type === 'step/end' || event.type === 'turn/end') return
      if (event.type === 'step/start' && (event.data.turn !== turn || event.data.step !== step)) return
      if (event.type === 'turn/start') {
        currentTurnStart = index
        break
      }
    }
    if (currentTurnStart === undefined) return
    pendingRewinds.delete(agent)

    const plan = planTombstone(events, agent.session.surface.nodes, pending.cutSeq, pending.targetSeq, currentTurnStart)
    if (plan === undefined) {
      // 期间那条消息被压缩进了摘要（回合开头的自动压缩）。没有能安全遮住的区间，
      // 只能放弃这次回退——历史比客户端以为的多，但不会是错的。
      ctx.logger?.warn?.(`rewind of session ${agent.id} was dropped: its rewind point was compacted before it took effect`)
      return
    }
    try {
      agent.session.append([
        [
          'system/message',
          { turn, step, message: createSystemMessage('') },
          {
            surfaceOp: { op: 'replace', startSeq: SessionSeq(plan.startSeq), endSeq: SessionSeq(plan.endSeq) },
            sourceEventSeqs: plan.shadowed.map((seq) => SessionSeq(seq)),
          },
        ],
      ])
    } catch (error: unknown) {
      ctx.logger?.warn?.(`rewind of session ${agent.id} failed to take effect: ${String(error)}`)
    }
  }

  ctx.on('session/event', (session, event: SessionEvent) => {
    if (event.type !== 'step/start') return
    const agent = agents.get(session.header.id)
    if (agent === undefined || agent.session !== session || !pendingRewinds.has(agent)) return
    const { turn, step } = event.data
    queueMicrotask(() => materializeRewind(agent, turn, step))
  })

  const catalog: SessionCatalog | undefined =
    persistence === undefined
      ? undefined
      : {
          async list(): Promise<SessionSummary[]> {
            const snapshots = await persistence.list()
            // header 里没有标题，也没有「最后活动时间」，两者都只能从日志折出来。
            // 挂了索引就只读变过的那几条，而且读有时间预算（理由见
            // `src/session/list-index.ts`：DSH 0.2 上 v3 旧日志逐条读是 O(N²)）。
            if (listIndex !== undefined) {
              const facts = await listIndex.describe(snapshots, async ({ header }) => {
                const { events } = await readStored(persistence, header.id)
                return { title: foldSessionTitle(events)?.title, updatedAt: events.at(-1)?.time }
              })
              return snapshots.map(({ header }, i) => ({
                sessionId: header.id,
                cwd: header.cwd,
                createdAt: header.createdAt,
                title: facts[i]?.title,
                updatedAt: facts[i]?.updatedAt,
              }))
            }
            // 没有索引：把每条日志读一遍。这是有代价的，但会话选择器不给标题
            // 就只剩一串 id，那正是这个功能唯一要回答的问题。并发有上限，
            // 单条读失败不影响其余条目。
            return await mapWithLimit(snapshots, LIST_READ_CONCURRENCY, async ({ header }) => {
              const base = { sessionId: header.id, cwd: header.cwd, createdAt: header.createdAt }
              try {
                const { events } = await readStored(persistence, header.id)
                return {
                  ...base,
                  title: foldSessionTitle(events)?.title,
                  updatedAt: events.at(-1)?.time,
                }
              } catch {
                // 日志损坏或读不到：仍然列出这个会话（用户可能想去恢复它），
                // 只是没有标题。整份列表不该因为一条坏日志而失败。
                return { ...base, title: undefined, updatedAt: undefined }
              }
            })
          },
          async events(sessionId: SessionId): Promise<readonly SessionEvent[]> {
            // 只读句柄：把历史念给客户端听，不改动日志、也不取写所有权。
            return (await readStored(persistence, sessionId)).events
          },
          async presence(sessionId: SessionId): Promise<SessionPresence> {
            // 独立问一次，不去解读别处那个失败：恢复失败的来路太多（建 agent、
            // 挂 MCP、读日志），从中反推「会话在不在」只会把别人的故障算到会话头上。
            //
            // **不能拿 `list()` / `stat()` 当判据。** 两者都会静默跳过读不懂的
            // 物件：JSONL 后端列举时对空文件与解析不了的头部直接 `continue`，
            // 而 `stat` 同样按元数据挑选。于是一条**头部损坏**的会话在它们眼里
            // 与「不存在」一模一样——照那个判，就会把「日志坏了」说成「会话没了」，
            // 客户端据此把用户的历史从列表里摘掉。这正是这套分诊最该避免的误判，
            // 实测也确实复现过。
            //
            // `open(id, 'read')` 才把两者分开，而且是**类型**分开的：不存在抛
            // `SessionPersistenceNotFoundError`，头部损坏抛
            // `SessionPersistenceCorruptionError`。只有前者允许改判。
            //
            // `'read'` 而非 `'write'`：探测不该抢走一条正开着的会话的写所有权。
            try {
              const handle = await persistence.open(sessionId, 'read')
              await handle.close()
              return 'present'
            } catch (error: unknown) {
              if (error instanceof SessionPersistenceNotFoundError) return 'absent'
              // 别的失败一律不改判。这里**不**断言「物件一定在」——损坏、根目录
              // 编码不符、目录读不动都会走到这儿——但三种情形要的处理是同一个：
              // 保持原样，让原错误照常浮上去。
              return 'present'
            }
          },
        }

  const commands: CommandPlane | undefined =
    commandRuntime === undefined
      ? undefined
      : {
          list(agent: Agent) {
            return commandRuntime.list(agent).map((command) => ({
              name: command.name,
              description: command.description,
              hint: command.input?.hint,
            }))
          },
          async run(agent: Agent, line: string, signal: AbortSignal) {
            // 第三个参数是随这一行命令提交的图片。恒空：ACP 的 prompt 目前只走文本
            // （`promptCapabilities.image` 报 false），命令面自然也没有图片可带。
            // 上游对空批次有专门的常量（`NO_ATTACHMENTS`），不会因此进入附件准入路径。
            const execution = await commandRuntime.execute(agent, line, [], signal)
            // 语法不符或名字未注册 —— 上游此时什么都没记进日志，本就该当成普通文本。
            if (execution === undefined) return undefined
            return { ok: execution.result.kind === 'success', text: execution.result.text }
          },
          onChange(sink: () => void) {
            return ctx.on('commands/change', sink)
          },
        }

  const skills: SkillPlane | undefined =
    skillRegistry === undefined
      ? undefined
      : {
          async list(agent: Agent, cwd: string | undefined) {
            // 有界等待：见 SKILL_DISCOVERY_TIMEOUT_MS。`AbortSignal.timeout` 的定时器
            // 是 unref 的，不会把进程留住。
            const signal = AbortSignal.timeout(SKILL_DISCOVERY_TIMEOUT_MS)
            let summaries
            try {
              // `scope` 传 agent 而非省略：技能与工具一样分层，省略只读全局层，
              // 会漏掉挂在这个 agent 组合里的那些。传错 scope 不报错，只少东西。
              summaries = await skillRegistry.list({ scope: agent, signal, ...(cwd === undefined ? {} : { cwd }) })
            } catch (error: unknown) {
              // 超时、取消、提供方炸了——都退化成「这一次没有技能」。斜杠补全少几项
              // 是可以接受的，建会话失败不是。
              ctx.logger?.warn?.(`skill discovery failed: ${String(error)}`)
              return []
            }
            return summaries.filter(isUserInvocable).map((skill) => ({
              name: skill.name,
              description: truncate(skill.description, SKILL_DESCRIPTION_MAX),
            }))
          },
          onChange(sink: () => void) {
            return ctx.on('skills/change', sink)
          },
        }

  const modes: ModePlane | undefined =
    planMode === undefined
      ? undefined
      : {
          get: (agent: Agent) => {
            const state = planMode.get(agent)
            return { active: state.active, pending: state.pending }
          },
          // 上游返回 committed / queued / cancelled / noop 四种结果，这里一律丢弃：
          // ACP 的模式选择器没有「待生效」这个态，能表达的只有当前是哪个模式。
          set: (agent: Agent, active: boolean) => {
            planMode.set(agent, active)
          },
        }

  // ── 图片输入面（US-23）──────────────────────────────────────────────
  //
  // 组合没挂附件服务时整面缺席，`promptCapabilities.image` 随之报 false。图片的
  // 字节必须先落进内容寻址的附件库、消息里只留引用——把 base64 直接写进会话日志
  // 会让一条日志涨到几十 MB，而恢复要把它整份读回来。
  const attachments = ctx.get('attachments')
  const images: ImagePlane | undefined =
    attachments === undefined
      ? undefined
      : {
          mediaTypes: [...attachments.imageLimits.mediaTypes],
          async accepts(provider: string, model: string): Promise<boolean> {
            // 走的是与上下文窗口同一份解析缓存，因此逐次问几乎不花钱。
            return (await resolveModel(provider, model))?.inputModalities?.includes('image') === true
          },
          async admit(pending: readonly EncodedImage[]) {
            // `admitEncodedImages` 是上游给「收浏览器上传」的 RPC 端点准备的共用
            // 入口：它先对每一条强制规范 base64（URL-safe 别名、夹带空白都拒），
            // 再把批次限额、media type 校验与顺序提交交给 `saveImages`。自己拼这
            // 几步就是把一份已经写好的准入策略重抄一遍，而漏掉其中任何一步都不会
            // 立刻显形。
            return await admitEncodedImages(attachments, pending as never)
          },
        }

  // ── 会话改名（`session/set_title`）──────────────────────────────────
  //
  // 组合没挂标题服务时整面缺席，能力位随之不声明。
  const titleService = ctx.get('sessionTitle')
  const titles: TitlePlane | undefined =
    titleService === undefined
      ? undefined
      : {
          async renameLive(sessionId: SessionId, title: string): Promise<string | undefined> {
            const agent = agents.get(sessionId)
            if (agent === undefined) return undefined
            let stored: string
            try {
              stored = titleService.rename(agent.session, title).title
            } catch (error: unknown) {
              // 只有这一种失败怪得到输入上；会话不活、服务已卸载是我们这边的事。
              if (error instanceof SessionTitleInvalidError) throw new TitleInvalid(error.message)
              throw error
            }
            // 与 prompt 结算同一道屏障（见 `driver.whenIdle`）：落盘失败要抛出来，不能报成功。
            if (persistence !== undefined) {
              if (sessions === undefined) throw new Error('session store unavailable for persistence flush')
              await sessions.flush(agent.session)
            }
            return stored
          },
        }

  // ── provider 配置面（ACP `providers/*`）─────────────────────────────
  //
  // 组合没挂设置服务、或挂了个只读的，整面缺席：能力位随之不 advertise。写不了
  // 却声明可写，客户端会拿到一个点了报错的表单。
  const settings = ctx.get('acpSettings')
  const providers: ProviderPlane | undefined =
    settings === undefined || !settings.writable
      ? undefined
      : {
          async protocols() {
            // 首次调用把 pi-ai 拉起来（约 5 秒）。这只发生在用户真的打开 provider
            // 配置界面时，不在启动路径上。
            return (await loadPiAi()).supportedProtocols()
          },
          async list() {
            // 目录归 pi-ai 所有：没挂它，用户在配置界面里一个可选项都看不到，
            // 也就无从添加第一条路由。这是「首次打开配置界面付 5 秒」的那一次。
            await ensurePiAi(ctx)
            const llm = ctx.get('llm')
            if (llm === undefined) return []
            // 目录 = 「可以配的」，活跃路由 = 「现在真的能用的」。两者都要：只报
            // 目录会漏掉静态组合进来的 `deepseek-official`（它不在目录里），只报
            // 活跃路由则会让一个尚未配置的 provider 无从被配置。
            const directory = llm.listConfigurableProviders().filter(entry => entry.settingsNs === 'llm-pi-ai')
            const live = new Map(llm.listProviders().map((p) => [p.id, p.name]))
            // **必须 `redactSecrets`**：上游明写每个线上表面都得传，否则 API Key
            // 会随描述符原样发给客户端。
            const described = settings.describe({ redactSecrets: true })
            const sectionOf = (ns: string): Record<string, unknown> =>
              (described.find((d) => d.ns === ns)?.value ?? {}) as Record<string, unknown>

            const configured = directory.map((entry) => {
              // `settingsPath` 是从该 namespace 段根到这条 profile 的路径；空数组
              // 表示整段就是 profile。
              let node: unknown = sectionOf(entry.settingsNs)
              for (const segment of entry.settingsPath) {
                node = typeof node === 'object' && node !== null
                  ? (node as Record<string, unknown>)[segment]
                  : undefined
              }
              const profile = typeof node === 'object' && node !== null
                ? (node as Record<string, unknown>)
                : undefined
              return {
                id: entry.provider,
                displayName: entry.displayName,
                required: false,
                current: profile === undefined
                  ? undefined
                  : {
                      apiType: typeof profile['api'] === 'string' ? profile['api'] : '',
                      baseUrl: typeof profile['baseURL'] === 'string' ? profile['baseURL'] : '',
                    },
              }
            })

            // 活跃但不在目录里的路由 —— 静态组合的适配器就是这一类。它们的配置
            // 不在设置文档里，因此 `required`，也报不出 apiType/baseUrl。
            const known = new Set(configured.map((p) => p.id))
            const staticRoutes = [...live.entries()]
              .filter(([id]) => !known.has(id))
              .map(([id, name]) => ({ id, displayName: name, required: true, current: undefined }))

            return [...staticRoutes, ...configured]
          },
          async set(input) {
            await ensurePiAi(ctx)
            const llm = ctx.get('llm')
            const entry = llm?.listConfigurableProviders().find((e) => e.provider === input.id && e.settingsNs === 'llm-pi-ai')
            if (entry === undefined) {
              throw new Error(`provider "${input.id}" is not configurable`)
            }
            const path = [...entry.settingsPath]
            const profile: Record<string, unknown> = {
              api: input.apiType,
              baseURL: input.baseUrl,
            }
            // 密钥单独走凭据服务，设置文档里只留引用名。`apiKeyEnv` 在上游本就是
            // 一个**引用**而非明文，所以这不是我们发明的约定，是照它的语义用。
            const secret = authorizationSecret(input.headers)
            if (secret !== undefined) {
              const credentials = ctx.get('credentials')
              if (credentials === undefined) {
                throw new Error('cannot store a provider credential: no credential provider is composed')
              }
              const ref = credentialRefFor(input.id)
              await credentials.set(credentialRef(ref), secret)
              profile['apiKeyEnv'] = ref
            }
            // `update` 是**深合并**进用户段，因此不会碰同段里别的 provider，也不会
            // 碰这条 profile 上我们没提到的字段（models、retryPolicy…）。
            await settings.update(entry.settingsNs, nest(path, profile) as never)
          },
          async disable(id) {
            await ensurePiAi(ctx)
            const llm = ctx.get('llm')
            const entry = llm?.listConfigurableProviders().find((e) => e.provider === id && e.settingsNs === 'llm-pi-ai')
            if (entry === undefined) {
              throw new Error(`provider "${id}" is not configurable`)
            }
            // **`mutate` 的 unset 而不是 `replace`**：我们手上只有一份脱敏视图，
            // 用它重建整段再整体写回，会把线上从未返回过的每一个密钥一并删掉
            // ——包括同段里其它 provider 的。op 只点名它要删的那一条。
            await settings.mutate(entry.settingsNs, [{ op: 'unset', path: [...entry.settingsPath] }])
          },
        }

  // ── 凭据状态（`auth/status`）────────────────────────────────────────
  //
  // 组合没挂凭据服务时整面缺席，能力位随之不声明。只问 `describe`：它给的是「配没
  // 配、哪一层给的」，从不带值——`resolve` 会把 key 拿到手里，这里用不着。
  const credentialService = ctx.get('credentials')
  const auth: AuthPlane | undefined =
    credentialService === undefined
      ? undefined
      : {
          async credential(provider: string | undefined) {
            // 只认官方路由：别的路由（`providers/set` 配的 pi-ai 路由）各有各的引用名与
            // 登录方式，答不准就答「不知道」，不拿 DeepSeek 的 key 去冒充它们的。
            if (provider !== OFFICIAL_PROVIDER) return undefined
            const info = await credentialService.describe(OFFICIAL_CREDENTIAL_REF)
            return info.source === undefined
              ? { configured: info.configured }
              : { configured: info.configured, source: info.source }
          },
        }

  // ── 一次性取样（预测下一条输入）────────────────────────────────────
  const sampler: SamplePlane | undefined =
    ctx.get('llm') === undefined
      ? undefined
      : {
          async sample(agent, instruction, signal) {
            const llm = ctx.get('llm')
            const session = agent.session
            // 上一次主请求定下的路由、调用参数与工具表。照抄它们（而不是会话**此刻**选中的
            // 模型）是为了前缀缓存：换了模型或参数，缓存就不认这段前缀了。
            const header = session.requestHeader()
            if (llm === undefined || header === undefined) return undefined
            const options: GenerateOptions = {
              ...header.config,
              messages: [...session.deriveMessages(), { role: 'user', content: [{ type: 'text', text: instruction }] }],
              toolHistory: session.toolHistory(),
              ...(header.tools === undefined ? {} : { tools: [...header.tools] }),
              sessionId: session.id,
              purpose: 'prompt-suggestion',
              signal,
            }
            const assembler = new BlockAssembler()
            for await (const chunk of llm.stream(options)) assembler.push(chunk)
            const finish = assembler.finish
            if (finish.kind === 'error') throw new Error(finish.failure.message)
            if (finish.kind !== 'stop') return undefined
            return assembler
              .blocks()
              .flatMap((block) => (block.type === 'text' ? [block.text] : []))
              .join('')
          },
        }

  return {
    tools,
    catalog,
    commands,
    skills,
    providers,
    images,
    titles,
    sampler,
    auth,
    modes,
    sandboxModes: ctx.get('sandboxPolicy') === undefined ? [] : SANDBOX_MODES,
    defaultSandboxMode() {
      // 与 `controlsFor` 的 `sandboxMode` 同一个来源：新会话没有覆盖，有效模式就是部署默认。
      return ctx.get('sandboxPolicy')?.defaultMode
    },
    listProviders() {
      const llm = ctx.get('llm')
      if (llm === undefined) return []
      // **同步**，与 `listModels` 不同：路由表是注册表里的内存结构，`listProviders()`
      // 只是把它拷一份出来；而列模型要问适配器（可能是一次网络往返）。
      return llm.listProviders().map((p) => ({ id: p.id, name: p.name }))
    },
    async listModels(provider: string) {
      const llm = ctx.get('llm')
      if (llm === undefined) return []
      try {
        return (await llm.listModels(provider)).map((m) => ({ id: m.id, name: m.name ?? m.id }))
      } catch {
        // 目录取不到不该让建会话失败：模型配置项不 advertise 就是了，对话本身
        // 与「能不能列出别的模型」无关。
        return []
      }
    },

    async reasoningEfforts(provider: string, model: string) {
      // 这里**等**解析而不是读缓存：配置项组装本来就是 async 的，等一下换来的是
      // 「切模型之后档位列表立刻是新模型的」——读缓存则会在切换后的那一次应答里
      // 给出旧词表，而那正是用户马上要点的那个下拉框。
      const info = await resolveModel(provider, model)
      const reasoning = info?.reasoning
      if (reasoning === undefined) return { efforts: [] }
      return {
        efforts: reasoning.efforts.map((effort) => ({
          id: String(effort.id),
          name: effort.name,
          ...(effort.description === undefined ? {} : { description: effort.description }),
        })),
        ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: String(reasoning.defaultEffort) }),
      }
    },

    sessions: {
      async create({ sessionId, cwd, provider, model, mcpServers, readDelegate }): Promise<AgentHandle> {
        const mounted: MountedMcpServer[] = []
        const handle = await agents.create({
          sessionId,
          meta: { cwd },
          // 只带上确实存在的字段：agentOptions 的可选字段被显式赋 undefined
          // 与缺失并不等价。
          agentOptions: {
            ...(provider !== undefined ? { provider } : {}),
            ...(model !== undefined ? { model } : {}),
          },
          setup: setupSession(cwd, mcpServers, readDelegate, mounted),
        })
        return {
          agent: handle.agent,
          dispose: () => handle.dispose(),
          controls: controlsFor(handle.agent),
          mcpServers: mounted,
        }
      },
      async resume({ sessionId, provider, model, mcpServers, readDelegate }) {
        const mounted: MountedMcpServer[] = []
        const handle = await agents.resume({
          resumeSessionId: sessionId,
          agentOptions: {
            ...(provider !== undefined ? { provider } : {}),
            ...(model !== undefined ? { model } : {}),
          },
          // 工作区取自**日志里的 header**，不取请求参数：cwd 是不可变会话
          // 元数据，用请求里的那个会让恢复出来的会话在别的工作区跑历史。
          //
          // header 从 setup 的**第二个形参**读，不从 `agentCtx` 上摸：装配期
          // 的 agent 尚未发布，`ctx.agent` 那条服务路径此刻本就是空的（上游现在
          // 干脆不再提供它），而工厂把待发布的 agent 直接递进来了。
          setup: async (agentCtx: Context, agent: Agent) => {
            await setupSession(agent.session.header.cwd, mcpServers, readDelegate, mounted)(agentCtx)
          },
        })
        return {
          agent: handle.agent,
          dispose: () => handle.dispose(),
          controls: controlsFor(handle.agent),
          mcpServers: mounted,
          cwd: handle.agent.session.header.cwd,
        }
      },
      async fork({ parentSessionId, sessionId, provider, model, mcpServers, readDelegate, forkPoint, cursor }) {
        const mounted: MountedMcpServer[] = []
        // 父会话的历史有两个来路，取**活的**那份优先：持久化是按窗口批量写的
        // （`writeBatchMaxDelayMs`），刚说完的那句话可能还在缓冲里没落盘。从盘上
        // 读会静默丢掉最后几条——fork 出来的会话少了刚刚那轮对话，而且看不出来。
        const liveParent = agents.get(parentSessionId)?.session
        // 落盘那条路径**只开一次句柄**：一次 `readStored` 同时给出事件与 header，
        // 分开读就是把一个几百轮的会话解析两遍。
        const stored =
          liveParent !== undefined || persistence === undefined
            ? undefined
            : await readStored(persistence, parentSessionId)
        const parentCwd = liveParent?.header.cwd ?? stored?.meta.cwd
        // 分叉点也在这里解析，理由与上面同源：协议层看不到**活**会话的事件，
        // 让它自己再读一遍盘，读到的还会是少了最后几条的那份。
        const liveAgent = agents.get(parentSessionId)
        const pendingCut = liveAgent === undefined ? undefined : pendingRewinds.get(liveAgent)?.cutSeq
        const seed = forkSeed(liveParent?.snapshotEvents() ?? stored?.events ?? [], forkPoint, pendingCut, cursor)

        // **`agents.create` 而不是 `ctx.sessions.fork`。** 后者看起来更贴切，但它
        // 造的是一个**没有 agent 的裸会话**（内部也就是 `sessions.create(childId,
        // {seed, meta})`），而 ACP 侧的会话必须有 agent 才能收 prompt，且上游没有
        // 「给已存在的会话补一个 agent」这种操作。另外 `sessions.fork` 要求父会话
        // 在活注册表里（上游 README 明确把「fork 一个已落盘但没加载的会话」排除在
        // 外），而 ACP 的客户端完全可以从会话列表里挑一条没打开的去 fork。
        const handle = await agents.create({
          sessionId,
          meta: {
            ...(parentCwd === undefined ? {} : { cwd: parentCwd }),
            // 血缘写进 header，因此它随日志落盘、也随恢复回来。
            parentSession: parentSessionId,
            // `isSeeded` 是 header 上的**标记**，继承前缀的长度则搬到了 header
            // 之外的 `inheritedEventCount`（上游把「有没有 fork 血缘」与「继承了
            // 多少条」拆开了：前者是可重放的会话元数据，后者是存储侧的切点）。
            //
            // 两者要么都给、要么都不给：置了 `isSeeded` 却不给长度，会话边界直接
            // 拒（`seeded session requires an inherited event count`）；反过来给了
            // 非零长度却不置标记，同样拒。
            //
            // **种子为空时两个都不给。** fork 一条还没说过话的会话是合法的
            // （客户端从列表里挑一条刚建的），而那条子会话并没有继承任何前缀
            // ——标上 `isSeeded` 会让它在日志开头多一个 `session/end-seed`
            // `{inherited: true}` 标记，宣称一段并不存在的继承历史。
            ...(seed.length === 0 ? {} : { isSeeded: true }),
          },
          ...(seed.length === 0 ? {} : { inheritedEventCount: SessionLogOffset(seed.length) }),
          seed,
          agentOptions: {
            ...(provider !== undefined ? { provider } : {}),
            ...(model !== undefined ? { model } : {}),
          },
          setup: setupSession(parentCwd, mcpServers, readDelegate, mounted),
        })
        return {
          agent: handle.agent,
          dispose: () => handle.dispose(),
          controls: controlsFor(handle.agent),
          mcpServers: mounted,
          cwd: handle.agent.session.header.cwd,
        }
      },
      hasLive(sessionId: SessionId): boolean {
        return agents.get(sessionId) !== undefined
      },
      async inspect({ sessionId, provider, model }): Promise<SessionSettings | undefined> {
        const policy = ctx.get('sandboxPolicy')
        const live = agents.get(sessionId)
        if (live !== undefined) {
          // 开着的会话（哪条连接上都算）读活状态：与 `set_config_option` 的应答、
          // `modes.get` 同一个来源。
          const plan = planMode?.get(live)
          return {
            cwd: live.session.header.cwd,
            controls: fixedControls(
              live.model.current(),
              policy === undefined ? undefined : (policy.overrideOf(live.session) ?? policy.defaultMode),
            ),
            plan: plan === undefined ? undefined : { active: plan.active, pending: plan.pending },
          }
        }
        if (persistence === undefined) return undefined
        // 只读句柄：不取写所有权，也就不会把别的连接正要恢复它的那次挤掉。
        let stored: Awaited<ReturnType<typeof readStored>>
        try {
          stored = await readStored(persistence, sessionId)
        } catch (error: unknown) {
          // 只有「确实没有」才答不存在（`-32002`）；损坏之类的原样抛，理由见 `presence`。
          if (error instanceof SessionPersistenceNotFoundError) return undefined
          throw error
        }
        // 与恢复时上游的投影同一套折法：模型选择与 plan 直接用它们的投影定义，沙箱
        // 覆盖是最后一条 `sandbox/mode`（`overrideOf` 读的那个投影就是这么折的）。
        // 继承前缀长度传 0：两个投影都不看它，而 fork 的种子本来就在这份日志里。
        let selection = modelSelectionProjectionDefinition.init(stored.meta, SessionLogOffset(0))
        let plan: PlanUnitState = planProjectionDefinition.init()
        let override: string | undefined
        for (const event of stored.events) {
          selection = modelSelectionProjectionDefinition.apply(selection, event)
          plan = planProjectionDefinition.apply(plan, event)
          if (event.type === 'sandbox/mode') override = event.data.mode
        }
        // 日志里没有选择记录时，恢复出来的 `agent.model` 退回建 agent 时给的路由
        // （`AgentModel.current()` 的回落）：两样都给了才算。
        const fallback =
          provider !== undefined && provider !== '' && model !== undefined && model !== ''
            ? { provider, model }
            : undefined
        return {
          cwd: stored.meta.cwd,
          controls: fixedControls(
            selection.pending ?? selection.lastUsed ?? fallback,
            policy === undefined ? undefined : (override ?? policy.defaultMode),
          ),
          // 待生效的 plan 选择只在内存里（plan-mode 的 `pendingIntents`），恢复出来的
          // 会话没有它。
          plan: planMode === undefined ? undefined : { active: plan.active, pending: undefined },
        }
      },
      withLock<T>(sessionId: SessionId, task: () => Promise<T>): Promise<T> {
        const key: unknown = persistence?.identity ?? agents
        let locks = SESSION_LOCKS.get(key)
        if (locks === undefined) {
          locks = new Map()
          SESSION_LOCKS.set(key, locks)
        }
        const table = locks
        const previous = table.get(sessionId) ?? Promise.resolve()
        const run = previous.then(task, task)
        // 链尾只关心「跑完了」，不关心成败：一次失败不能把后面排队的都连带失败。
        const tail = run.then(
          () => {},
          () => {},
        )
        table.set(sessionId, tail)
        void tail.then(() => {
          if (table.get(sessionId) === tail) table.delete(sessionId)
          if (table.size === 0 && SESSION_LOCKS.get(key) === table) SESSION_LOCKS.delete(key)
        })
        return run
      },
      rewind(agent: Agent, messageId: string) {
        const pending = pendingRewinds.get(agent)
        const target = resolveRewindTarget(
          agent.session.snapshotEvents(),
          agent.session.surface.nodes,
          messageId,
          pending?.cutSeq,
        )
        if (target.kind === 'beforeCompaction') return 'beforeCompaction'
        // 覆盖而不是叠加：新的截断点一定在旧的之前（旧截断点之后的消息上面已经
        // 认不出来了），一个更早的截断包含了更晚的那个。
        pendingRewinds.set(agent, {
          cutSeq: target.cutSeq,
          targetSeq: target.targetSeq,
          endSeq: agent.session.snapshotEvents().length,
        })
        return 'rewound'
      },
      cursors(agent: Agent) {
        const events = agent.session.snapshotEvents()
        const pending = pendingRewinds.get(agent)
        // 回退已应答、标记还没写：截断点到回退那一刻之间的不算，之后的新一轮算。
        const visible =
          pending === undefined
            ? visibleEvents(events)
            : visibleEvents(events).filter((event) => event.seq < pending.cutSeq || event.seq >= pending.endSeq)
        return turnCursors(visible, agent.session.surface.nodes)
      },
      isLive(agent: Agent): boolean {
        // 身份比对而非仅比 id：agent-loop 单独重载会释放其 agent，
        // 而 bridge 的会话记录可能仍存活，此时驱动一个已退休的 agent
        // 会被静默接受。
        return agents.get(agent.id) === agent
      },
    },

    events: {
      onSessionEvent(sink) {
        return ctx.on('session/event', (session, event: SessionEvent) => {
          const agent = agents.get(session.header.id)
          if (agent === undefined || agent.session !== session) return
          sink(agent, event)
        })
      },
      onAssistantStream(sink) {
        return ctx.on('agent/assistant-stream', ({ agent, frame }) => {
          sink(agent, frame)
        })
      },
      onInboxClaimed(sink) {
        return ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
          sink(agent, message.id, turn)
        })
      },
      onAgentError(sink) {
        return ctx.on('agent/error', ({ agent, turn, error }) => {
          sink(agent, turn, error)
        })
      },
    },

    driver: {
      prepare(parts: readonly PromptPart[]) {
        const message = createUserMessage({
          // 按线序重建内容树。相邻的文本块在 codec 那层已经并好，这里只做映射。
          content: parts.map((part) =>
            part.kind === 'text'
              ? ({ type: 'text', text: part.text } as const)
              : ({ type: 'image', attachment: part.image } as const),
          ),
          source: { kind: 'user' },
        })
        return {
          messageId: message.id,
          submit: (agent: Agent): void => {
            agent.followup(message)
          },
          steer: (agent: Agent): void => {
            agent.steer(message)
          },
        }
      },
      cancel(agent: Agent): void {
        agent.cancel({ kind: 'user' })
      },
      async whenIdle(agent: Agent): Promise<void> {
        await agent.whenIdle()
        // Harness idle does not drain write-behind persistence. A client may
        // exit immediately after our prompt response, so settle only after
        // the public session checkpoint has saved the completed turn.
        if (persistence !== undefined) {
          if (sessions === undefined) throw new Error('session store unavailable for persistence flush')
          await sessions.flush(agent.session)
        }
      },
    },
  }
}
