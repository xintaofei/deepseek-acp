# deepseek-acp

[English](README.md) | **简体中文**

[![npm 版本](https://img.shields.io/npm/v/deepseek-acp)](https://www.npmjs.com/package/deepseek-acp)
[![npm 月下载量](https://img.shields.io/npm/dm/deepseek-acp)](https://www.npmjs.com/package/deepseek-acp)
[![CI 状态](https://github.com/xintaofei/deepseek-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/xintaofei/deepseek-acp/actions/workflows/ci.yml)

把 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 接成一个**面向编辑器的完整编码 Agent**，
通过 [Agent Client Protocol](https://agentclientprotocol.com)（ACP）与客户端通话。

**可用客户端**：任何实现 ACP 的编辑器。开发期在 **[codeg](https://github.com/xintaofei/codeg)** 里实测；
**[Zed](https://zed.dev)** 走同一套协议、配置方式见下，但尚未逐项验收过。

---

## 为什么存在

DeepSeek Harness 自带一个 ACP server（`@deepseek-ai/dsh-acp`），但它的定位是
**automation-only**——给程序用的，不是给人用的。上游自己的说明写得很直白：

> This package is a transport adapter, not a UI integration or a capability seam.
> It does not expose editor navigation, transcript replay, commands, modes,
> configuration pickers, elicitation, reasoning, plans, titles, or tool presentation.

它的主要客户端是 `dsh-subagent-acp`——一个父 harness 派生子 agent 的通道。对这个用途，
它的设计是对的：只发**已提交**的助手消息，不漏未提交的中间态，拿到的是干净的自动化结果。

但同一套设计放进编辑器就不成立了：

- **看不到模型在干什么。** 工具调用、命令输出、文件改动全部只留在会话日志里，界面上
  只有最后一段文字。模型改了你的文件，你得自己去 `git diff` 才知道。
- **没有逐字流式。** 只在整段消息提交后才推一次，长回答期间界面是静止的。
- **一次性会话。** 关掉就没了——没有恢复、没有列表、没有标题。
- **控制面全无。** 换模型、调文件权限、开计划模式、执行 slash 命令，都没有入口。
- **拒绝 MCP。** `mcpServers` 只要非空就直接报错。

官方其实实现过一版完整的编辑器向 bridge，又在 2026-07-24 主动删掉了——理由是产品定位，
不是技术不可行。**本项目填的就是这块被让出的生态位**：同一个 harness 内核，换一张
为人准备的协议面。

---

## 与内置 ACP 的能力对比

| | `@deepseek-ai/dsh-acp`（内置） | **deepseek-acp**（本项目） |
|---|---|---|
| 定位 | automation-only 传输适配器 | 面向编辑器的完整 Agent |
| 回复流式 | 仅整段提交后推送 | 逐 token |
| 思考过程 | ✗ 留在日志里 | ✅ `agent_thought_chunk` |
| 工具调用 | ✗ 不呈现 | ✅ 卡片 + 状态流转 |
| 文件 diff | ✗ | ✅ 编辑器原生 diff 视图 |
| 终端输出 | ✗ | ✅ 终端卡片（Zed `_meta` 约定） |
| 待办计划 | ✗ | ✅ `plan` + 计划模式 |
| 会话恢复 / 列表 | ✗ 关掉即消失 | ✅ `load` / `list` / `resume` / `close`，带标题 |
| 会话分叉 | ✗ | ✅ `session/fork`，父子各写各的日志；客户端指名时从那条消息分叉，也接受会话游标（`cursor_update` 宣告的 `cursorId`） |
| 回合中引导 | ✗ | ✅ `_session/steering`，回合进行中补一句，在下一步被吃进去 |
| 会话改名 | ✗ | ✅ `session/set_title`，没开着的会话也能改；改过之后不再自动生成标题 |
| 编辑已发消息 | ✗ | ✅ `_session/rewind`，退回到那条消息之前再重发（所有客户端可用，`initialize` 应答里以 `_meta.rewind` 声明）；日志只追加，文件不回退 |
| 会话内换模型 | ✗ | ✅ 模型、推理档位、文件权限三个选择器；建会话之前就能用 `session/options` 拿到，`session/new` / `load` / `resume` / `fork` 收初始值；AIR 客户端还能看到推荐值（`recommendedValue`）和每个模型的推理档位 |
| slash 命令 | ✗ | ✅ 命令目录，不进模型 |
| 技能（skills） | ✗ | ✅ 模型按需加载；用户可调用的进斜杠补全 |
| 模型向你提问 | ✗ | ✅ 表单征询；客户端不支持时降级成按钮；选项题旁边有一个可选的「其他」框（`<id>_custom`） |
| MCP server | ✗ 非空即拒绝 | ✅ 按会话挂载，stdio + HTTP，会话间隔离；起不来的报成一张失败卡片、后台重试，`/mcp` 看现状 |
| 预测下一条输入 | ✗ | ✅ 一轮答完多调一次模型，猜你下一句要说什么，客户端放进空输入框；默认开，见下 |
| 上下文用量 | ✗ | ✅ `usage_update` 进度条 |
| 读未保存的缓冲区 | ✗ | ✅ `fs/read_text_file` 改道到编辑器 |
| 内嵌上下文（@ 文件） | ✗ `embeddedContext: false` | ✅ 整段内联 |
| 图片输入 | ✗ `image: false` | ✅ 按线序进模型，字节落内容寻址库 |
| 授权提示 | ✅ 一次性 allow / reject | ✅ 同左，另含沙箱越界提权 |
| 多会话 | ✅ | ✅ |

**请求重试。** 模型请求遇到网络错误、超时、限流（429）或服务端 5xx 时自动重试，最多 5 次，
间隔从 0.5 秒起指数增长、单次至多 10 秒；服务端给了 `Retry-After` 就照它等，超过这个上限则不再重试。
等待期间回答里会出现一行「模型请求失败：…，N 秒后第 k/5 次重试」，取消随时生效。认证失败、
余额不足、请求本身有误不重试——重试也是计费请求，注定失败的不该再发。

**内容安全拒答。** DeepSeek 的内容安全审查拒绝回答时（例如图片被拦），不重试，这一轮照常结束，
回答末尾出现一行「模型拒绝回答：…」，带上 DeepSeek 给的原因（有的话）；`session/load` 恢复出来也有它。
被拒的回答不进上下文，但你的提问还在，所以如果是提问本身触发的，之后几轮可能继续被拒，换个说法或
新开会话。这一轮以 `end_turn` 结束，不报 ACP 的 `refusal`：有的客户端（Zed）收到 `refusal` 会把这条
提问从转录里删掉，而模型那边仍看得见它。

**客户端认得的话，提示不再写进回答。** 声明了 ACP `session.notices` 的客户端，重试提示是一条独立的
通知（只在当时出现，恢复会话时不补）。声明了 JetBrains AIR `sessionFailure` 的客户端，重试、失败与
拒答都是转录里一条结构化记录：同一次事故原地更新（「正在重试」→「失败」），附带重试 / 登录 / 新会话
等动作，恢复会话时照样出现；失败的一轮以 `end_turn` 加这条记录结束，不再报 JSON-RPC 错误。其余客户端
拿到的失败仍是 JSON-RPC 错误，错误码按 ACP 的标准码分：

| 失败 | 错误码 |
|---|---|
| 缺 Key 或 Key 被拒（`AUTH`、`MISSING_CREDENTIAL` 等） | `-32000` Authentication required |
| 余额或额度用完（`QUOTA`、`ACCOUNT_QUOTA`） | `-32003` Quota exceeded；provider 说了何时恢复时带 `data.resetsAt`（ISO 8601） |
| 服务端满载（HTTP 503 / 529、`overloaded_error`） | `-32004` Overloaded |
| 其余，包括限流（`RATE_LIMIT`） | `-32603` Internal error |

每一种码的 `data.failure` 里都带上游失败码 `code`（如 `ACCOUNT_QUOTA`、`RATE_LIMIT`、`AUTH`）以及同一套
`category` 与 `actions`，不用解析文字就能分类。限流不报 `-32003`：它过一会儿自己就好，不是账号额度用完了。

**建会话之前先拿选项。** `session/options`（以 `sessionCapabilities.options` 声明）返回一条新会话开出来时
的模型、推理档位、文件权限与模式选择器，当前值就是部署默认；带 `sessionId` 时返回 `session/load` /
`session/resume` 会把那条会话恢复成什么样。它不打开会话，也不发任何更新。用户选好的值可以放进
`session/new`、`session/load`、`session/resume`、`session/fork` 的 `configOptions`：按顺序套上，等于建好之后
逐条 `session/set_config_option`；那一刻不收的条目一律忽略，应答里就是实际生效的值。只有同一个 `configId`
出现两次会被拒（`-32602`）。

**沙箱。** 命令与文件操作同在一道围栏之下（默认 `workspace-write`，可写集是
`{会话 cwd, 系统临时目录}`），shell 与文件工具共用同一份定义。越界会被拒绝，
模型可以就该次操作发起提权，提示走 `session/request_permission`。

Windows 使用系统 PowerShell（优先 PowerShell 7，回退 Windows PowerShell 5.1），工具名为
`pwsh`，不需要 Git Bash；Linux 与 macOS 使用 `bash`。Windows ACL 后端报告
`enforcement: partial`：它限制常规 NTFS 写入，不限制读取、网络与进程可见性，也不承诺覆盖
WSL、FAT、Everyone ACL 或硬链接边界；沙箱不可用时会拒绝执行，不会静默转成完全访问。

**内置工具**：平台 shell（Windows 为 `pwsh`，Linux/macOS 为 `bash`）、`read`、`write`、`edit`、`glob`、`grep`、`todo_write`、
`ask_user_question`、`exit_plan_mode`，以及**按机器现有情况**决定的 `lsp`（见下）。

**预测下一条输入。** 一轮正常答完后，再问模型一次「你接下来最可能发什么」，客户端把它放进空着的
输入框。你可以接受、改、或者不理，它不会自己发出去。声明了 `session.promptSuggestions` 的客户端收到
`prompt_suggestions_update`，JetBrains AIR 客户端收到 `session_info_update._meta.promptSuggestions`；
别的客户端什么都收不到，也不会多发这次请求。出错、取消、被截断、拒答的回合之后不预测，slash 命令
之后和 plan mode 下也不预测；你发下一条消息时先撤回上一条预测。这次请求复用对话前缀，基本命中
前缀缓存，但每轮仍多一次计费请求：设 `DEEPSEEK_ACP_PROMPT_SUGGESTIONS=false` 关掉。

**上下文压缩。** 长会话撞到窗口上限时自动把较早的一段总结成一条替换消息，而不是让下一次
请求以「上下文超限」失败；也可以手动敲 `/compact`。声明了 `session.compaction` 的客户端会
收到 `compaction_update` / `compaction_summary_chunk`，能看到压了哪一段、摘要是什么；没声明的
客户端照常压缩，只是看不到进度。

**死循环护栏。** 模型连续用同样的参数调同一个工具时注入一条升级提示。不进工具表、不否决
调用、不改写入参——决定权仍在模型手里，合法的重复调用不受任何影响。

**指令文件与技能。** 从项目根（最近的 `.git`）到会话 cwd 的每一级目录里，`AGENTS.md`、
`CLAUDE.md` 及其 `.local.md` 覆盖层都会进模型上下文。另有两份用户级文件：`$DSH_HOME/AGENTS.md`
（即 `~/.dsh/AGENTS.md`），以及 **DSH 0.2 新增的** `$DSH_AGENTS_HOME/AGENTS.md`（默认
`~/.agents/AGENTS.md`）。项目文件与用户级文件各有 40,000 字节的上限，互不挤占。技能从 `<项目>/.dsh/skills`、`<项目>/.agents/skills`、
`$DSH_HOME/skills`、`$DSH_AGENTS_HOME/skills` 四处发现，新增或修改技能不用重连就生效。

**`~/.agents` 是与其它 agent 工具共用的目录。** 别的工具（或你跑过的脚本）放进
`~/.agents/AGENTS.md`、`~/.agents/skills` 的东西，同样会进 DeepSeek 的上下文。先看看里面有
什么，或者在客户端的环境变量配置里把 `DSH_AGENTS_HOME` 指到你自己管的目录。

**图片输入。** 贴图或拖图进来即可，文本与图片**按线序**进模型（「改之前 [图] 改之后 [图]」
不会被拍成「改之前改之后 [图][图]」）。字节落进 `$DSH_HOME/attachments/` 的内容寻址库，
会话日志里只留引用——base64 直接写进日志会让一条日志涨到几十 MB，而每次恢复都要整份读回来。
默认模型 `deepseek-flash` **收图片**；切到纯文本路由上发图会被拒绝，拒绝信息里带着当前模型名，
你据此去模型选择器里换。接受 PNG / JPEG / WebP / GIF，单条消息最多 20 张。

**代码导航（`lsp`）。** 装了语言服务器就自动接上，没装就当它不存在——启动时按 `PATH`
查一遍内置候选（`typescript-language-server`、`pyright-langserver`、`gopls`、
`rust-analyzer`），一个都找不到就整套不挂。这不是偷懒：上游的 stdio 宿主在**插件加载时**
解析每一项的可执行文件，任何一项找不到就没有 provider 注册得上，写死一张默认表等于
「少装一个 gopls 就连不上编辑器」。要用别的服务器（`deno lsp`、项目本地的
`node_modules/.bin/…`、自研的），设 `DEEPSEEK_ACP_LSP_SERVERS` 为一份 servers JSON，
它**整表替换**内置候选。工具本身是只读的四个操作：`goToDefinition`、`findReferences`、
`goToImplementation`、`hover`。

**刻意不做的**：`fs/write_text_file` 委托（会绕开沙箱围栏，让「文件权限」选择器形同虚设）、
后台任务（自发回合发出的更新没有对应的 `stopReason` 归属）、上游的 `packages/extensions/`
（`cordis_define` / `cordis_run` 那套「模型改写自身运行时」——它在 `node:vm` 里跑、拿到活的
服务门面，绕开上面那道围栏；且它的启动控件是浏览器半边，没发布到 npm）。**受阻于上游的**：
`session/delete`（持久化后端至今没有 delete/purge API）、MCP 的 `sse` / `acp` 传输。

---

## 注册到编辑器

可执行文件是 `deepseek-acp`，通过 stdio 说 ACP。**起服务不需要任何参数**——编辑器直接
拉起即可；`--setup` / `--version` / `--help` 三个开关都是「跑完就退」，不进服务模式，
其余参数一律照常起服务（编辑器可能出于自己的理由多传点什么，为此拒绝启动会把一个
能跑的集成变成一句「连接失败」）。

API Key 有两条路，二选一：

- **`deepseek-acp --setup`** —— 交互式粘一次，存进 `$DSH_HOME/.credentials.yaml`
  （`0600`）。见下面「登录」一节。
- **客户端的环境变量** —— 下面两份配置都有位置。已经用 `--setup` 存过 Key 的话，用的是存下
  的那个。

**别指望 `.zshrc` 里的 `export`**——编辑器是 GUI 应用，不继承登录 shell 的环境，
它派生的子进程同样拿不到。这也正是 `--setup` 存在的理由：凭据落在文件里，与启动
方式无关。

### 登录

`initialize` 里可能 advertise 一条 ACP 的 **Terminal Auth**：

```json
{ "id": "terminal", "type": "terminal", "args": ["--setup"] }
```

**只发给声明认得它的客户端**——`clientCapabilities.auth.terminal === true`，或
`_meta["terminal-auth"] === true`（先于能力位存在的约定）。两者都没有时 `authMethods`
是空数组，与这个功能存在之前一模一样：终端登录是 opt-in 的方法类型，塞给没准备好的
客户端只会添乱。顺带一提，顶层的 `clientCapabilities.terminal` **不算**——那一位说的
是「实现了 `terminal/*` 那组方法」（终端卡片），是另一件事。

支持这条的客户端会用**同一个二进制**加上 `--setup` 另起一个交互式终端进程，等它
退出——**退出码 0 即成功**——再重连。手动跑也是同一条：

```sh
deepseek-acp --setup      # 粘 Key，回车。终端下不回显
```

写入的引用名是 `DEEPSEEK_API_KEY`，落点 `$DSH_HOME/.credentials.yaml`。**DSH 0.2 起这里存的
Key 压过环境变量**，包括编辑器传给智能体的 `DEEPSEEK_API_KEY`（0.9.0 及以前正好相反）。跑过
`--setup` 之后，在编辑器配置里改 Key 不会生效：要换就再跑一次 `--setup`，或者把那个文件里的
`DEEPSEEK_API_KEY` 条目删掉，改回用环境变量。两处都有且不一致时，智能体启动时会在 stderr
提示一行用的是哪一处，不打印任何一边的值。`.env` 文件不读。

声明这条**不代表会拦住建会话**：缺 Key 时会话照样开得出来，失败发生在第一个回合——那一轮以
`-32000`（Authentication required，`data.failure.code` 是 `MISSING_CREDENTIAL`）失败。它只是给客户端一个
登录入口。

想事先知道，客户端可以问 **`auth/status`**（以 `agentCapabilities.auth.status` 声明）。它只查
`DEEPSEEK_API_KEY` 配没配，不读 Key、不发请求：配了是 `authenticated`，附一条只供显示的账号（标签
`DeepSeek API Key` 与 Key 从哪来，不含 Key 的任何片段）；没配是 `unauthenticated`。部署路由不是官方路由
（`DEEPSEEK_ACP_PROVIDER`）时答 `unknown`。不发 `auth/status_update`：`--setup` 在另一个进程里跑，跑完客户端
会重连，正在跑的进程看不到登录这件事。

### Zed

`settings.json` 里加一个 `agent_servers` 条目：

```json
{
  "agent_servers": {
    "DeepSeek Harness": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "deepseek-acp"],
      "env": { "DEEPSEEK_API_KEY": "sk-..." }
    }
  }
}
```

装到全局（`npm i -g deepseek-acp`）的话，`command` 填 `deepseek-acp`、`args` 留空即可。

### codeg

codeg **已经内置**这个智能体，不用再手动添加自定义条目：设置 → 智能体，在列表里
找到 **DeepSeek Harness**，点 **安装**；装过之后同一处变成 **升级**，跟着 codeg 内置
注册表里的版本走。装的就是上面那条 npx 分发，不需要先 `npm i -g`。

Key 填在同一页的 **DeepSeek Harness 配置** 面板：

| 字段 | 说明 |
|---|---|
| API 端点 | 留空即官方端点 |
| API 密钥 | 以 `DEEPSEEK_API_KEY` 传给智能体；**用过 `--setup` 的话这里填了也不生效**——DSH 0.2 起凭据文件压过环境变量 |

**保存 DeepSeek 配置** 只对**新建**的会话生效，正在跑的会话要重连才换得过来。模型与
推理档位不在这张表里——它们是会话级选择器，在输入框里切，而且随会话保存：重新打开一条
会话，用的还是它上次的模型与档位，不会回到默认值。

旧版 codeg 没有这个内置条目，仍可走 设置 → 智能体 → **添加自定义智能体** →
**手动填写**：注册表 ID `deepseek-acp`、分发信息
`{"npx": {"package": "deepseek-acp@0.14.0", "cmd": "deepseek-acp"}}`、环境变量
`DEEPSEEK_API_KEY=sk-...`，版本查询命令留空。「版本」一栏要与分发信息里的版本一致
——codeg 的 preflight 会对账，对不上的表现是连接阶段失败而不是报错。

MCP 开着时，`codeg-mcp` 会作为 server 挂进来，模型看到的工具名带**会话前缀**
（`mcp__a1_codeg-mcp__<tool>`）：`serverName` 在进程内全局唯一，而 ACP 的
`mcpServers` 是每会话参数，不加前缀时第二个会话会挂不上。

### 会话日志

默认写在 `$DSH_HOME/sessions`（即 `~/.dsh/sessions`），可用
`DEEPSEEK_ACP_SESSIONS_ROOT` 覆盖。会话恢复、列表与标题都从这里读。

### 第三方插件

组合本身是写死的，但留了一个挂载点：`DEEPSEEK_ACP_PLUGINS` 接受一个 JSON 数组，
每项形如 `{ "name": <说明符>, "config"?: <交给 ctx.plugin 的 Config> }`。

```sh
export DEEPSEEK_ACP_PLUGINS='[{"name":"my-dsh-plugin"},{"name":"/abs/path/to/plugin.mjs","config":{}}]'
```

`name` 交给 `import()`——包名、绝对路径或 `file:` URL。包名从**本包的安装位置**解析而不是
工作目录，所以插件要装在 `deepseek-acp` 旁边（例如同一个全局 `node_modules`），否则写路径。
只填你信任的模块：它们在 agent 进程内运行，权限与 agent 相同。

挂载点固定在 `acpBridge` 之前、`composeAgent` 之后，所以声明了
`inject: ['systemPrompt', 'tools']` 的插件能拿到服务，也能影响本进程内的每一次会话。

两条边界：挂载窗口内第三方代码写 stdout 会被改道到 stderr（AC-G1），窗口外才写的拦不住；
任何一项加载失败只在 stderr 留一行，不影响服务启动。

---

## 致谢

- **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** —— 本项目的内核。
  没有它就没有这层适配器；曾经存在过的那版编辑器向 bridge 也给了本项目大量参考。
- **[LinuxDO](https://linux.do)** —— 本项目的起源社区。

---

## 许可

本项目 MIT，见 [`LICENSE`](LICENSE)。**这是一个非官方的社区适配器，与 DeepSeek
无隶属关系，亦未获其背书。**

仓库不含任何第三方源码的逐字副本。但**测试套件与设计**有相当一部分派生自
DeepSeek Harness 曾经存在的编辑器向 ACP bridge（`packages/ui/acp`，2026-07-24 被删除）。
**该快照适用 BSD-3-Clause 而不是仓库今天的 MIT**——上游是在删除之后才换的许可。
其原始版权声明与许可正文按 BSD 第 1 条的要求随附在 [`LICENSE`](LICENSE) 里。

想参与开发见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。
