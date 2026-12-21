/**
 * JSON-RPC 错误构造。集中在一处，保证协议层的错误码使用一致。
 * @module
 */

import { RequestError } from '@agentclientprotocol/sdk/unstable'

/** 调用方输入不合法 —— 参数校验失败、未知会话、重叠 prompt 等。 */
export function invalidParams(detail: string): RequestError {
  return RequestError.invalidParams(undefined, detail)
}

/** 服务端内部失败 —— 保留细节，便于客户端展示可读原因。 */
export function internalError(detail: string): RequestError {
  return RequestError.internalError(undefined, detail)
}

/** `-32000` Authentication required：要先登录（或配好凭据）才能继续。 */
export const AUTH_REQUIRED = -32000

/** `-32003` Quota exceeded：账号的用量额度用完了；`data.resetsAt` 是额度恢复的时刻。 */
export const QUOTA_EXCEEDED = -32003

/** `-32004` Overloaded：服务端满载，过一会儿再试。 */
export const OVERLOADED = -32004

/** `-32603` Internal error：其余失败。 */
export const INTERNAL_ERROR = -32603

/** 一轮失败时选用的错误码，见 `mapping/session-failure.ts` 的 `failureError`。 */
export type TurnFailureCode = typeof AUTH_REQUIRED | typeof QUOTA_EXCEEDED | typeof OVERLOADED | typeof INTERNAL_ERROR

/**
 * 一轮以模型失败结束 —— 按失败类别选 ACP 的标准错误码，`data` 里带结构化的
 * `failure`（见 `mapping/session-failure.ts` 的 `failureError`），客户端不用解析文字
 * 就能分类。
 *
 * 码与消息前缀都照 SDK：`-32000` 用它的 `authRequired`；`-32003` / `-32004` 是
 * 2.15.0 起 `ErrorCode` 里的标准码，SDK 没有给构造子，只好直接 `new`。
 * @param detail - 可读原因，进 `message`
 * @param failure - 错误码与 `data`
 */
export function turnFailedError(detail: string, failure: { code: TurnFailureCode; data: unknown }): RequestError {
  switch (failure.code) {
    case AUTH_REQUIRED:
      return RequestError.authRequired(failure.data, detail)
    case QUOTA_EXCEEDED:
      return new RequestError(QUOTA_EXCEEDED, `Quota exceeded: ${detail}`, failure.data)
    case OVERLOADED:
      return new RequestError(OVERLOADED, `Overloaded: ${detail}`, failure.data)
    default:
      return RequestError.internalError(failure.data, detail)
  }
}

/**
 * 指名的东西不存在 —— 会话 id 找不到对应的日志。
 *
 * 与另外两个的区别在于**客户端该做什么**，这正是错误码唯一的用处：
 *
 *  - `invalidParams`：请求本身拼错了，改一改重发有意义。一个格式正确、只是
 *    早就被删掉的会话 id 不属于这一类——重发多少次都一样。
 *  - `internalError`：agent 坏了，客户端唯一能做的是把错误摊给用户看。一条
 *    用户自己删掉的会话根本不是故障，报成故障会让编辑器弹一个吓人的红框。
 *  - 本项：那条会话没了。编辑器该做的是把它从会话列表里摘掉（工作区状态里
 *    存着陈旧 id 是最常见的来源），或者引导用户另开一条。
 *
 * 会话 id 同时进消息与 `data.uri`（SDK 的 `resourceNotFound` 就是这个形状，
 * 与文件类资源共用）：客户端据此定位要摘掉哪一条，不必去解析消息文本。
 * @param uri - 找不到的资源标识，这里是会话 id
 * @param detail - 补充原因；只在「为什么找不到」不是自明的时候给
 */
export function resourceNotFound(uri: string, detail?: string): RequestError {
  const base = RequestError.resourceNotFound(uri)
  // 码与 data 都从 SDK 的构造子里借，只扩消息：错误码是协议常量，抄一份到这里
  // 就多了一个会与 SDK 漂移的地方。
  return detail === undefined
    ? base
    : new RequestError(base.code, `${base.message} (${detail})`, base.data)
}

/**
 * 该方法在这个部署里不可用。
 *
 * 与 `invalidParams` 的区别是给客户端的信号不同：参数错了改参数重试有意义，
 * 能力缺失重试多少次都一样。会话恢复与列表就属于后者——组合里没挂持久化时
 * 它们根本不存在。
 *
 * SDK 的这个构造子只收方法名（没有 detail 形参），所以把原因拼进去。
 */
export function methodNotFound(detail: string): RequestError {
  return RequestError.methodNotFound(detail)
}
