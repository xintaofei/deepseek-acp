/**
 * 内置组合的官方路由：provider 路由 key 与它读的凭据引用。
 *
 * 单独成一个模块，是因为用到它们的几处之间不能互相引用：启动器（`launcher/boot.ts`）
 * 挂这条路由，`--setup`（`launcher/setup.ts`）往这个引用里写 key，`auth/status`
 * （`port/in-process.ts`）查它配好了没有——而 bridge 不能反过来 import 启动器，
 * 启动器 import 了 bridge。
 * @module
 */

import { credentialRef } from '@deepseek-ai/dsh-credentials'

/** 官方路由的 provider key —— 由 `@deepseek-ai/dsh-llm-deepseek-api-key` 注册。 */
export const OFFICIAL_PROVIDER = 'deepseek-official'

/** 官方路由读的 API Key 引用：适配器 `apiKeyEnv` 的默认值，也是 `--setup` 写的那一条。 */
export const OFFICIAL_CREDENTIAL_REF = credentialRef('DEEPSEEK_API_KEY')
