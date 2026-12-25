# deepseek-acp

**English** | [简体中文](README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/deepseek-acp)](https://www.npmjs.com/package/deepseek-acp)
[![npm monthly downloads](https://img.shields.io/npm/dm/deepseek-acp)](https://www.npmjs.com/package/deepseek-acp)
[![CI status](https://github.com/xintaofei/deepseek-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/xintaofei/deepseek-acp/actions/workflows/ci.yml)

Turns [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) into a
**full-featured editor-facing coding agent** that communicates with clients over the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP).

**Supported clients**: any editor that implements ACP. Development testing is done with
**[codeg](https://github.com/xintaofei/codeg)**. **[Zed](https://zed.dev)** uses the same protocol
and can be configured as shown below, but has not yet been validated feature by feature.

---

## Why This Exists

DeepSeek Harness ships with an ACP server (`@deepseek-ai/dsh-acp`), but it is designed for
**automation only**, not for human interaction. The upstream description is explicit:

> This package is a transport adapter, not a UI integration or a capability seam.
> It does not expose editor navigation, transcript replay, commands, modes,
> configuration pickers, elicitation, reasoning, plans, titles, or tool presentation.

Its primary client is `dsh-subagent-acp`, a channel through which a parent harness spawns child
agents. That design is right for this use case: it emits only **committed** assistant messages,
omits uncommitted intermediate state, and returns a clean automation result.

The same design falls short inside an editor:

- **You cannot see what the model is doing.** Tool calls, command output, and file changes remain
  only in the session log; the UI shows nothing but the final text. If the model edits your files,
  you have to run `git diff` yourself to find out what changed.
- **There is no token-by-token streaming.** Updates arrive only after a complete message is
  committed, leaving the UI motionless during long responses.
- **Sessions are disposable.** Once closed, they are gone: there is no restore, list, or title.
- **There is no control surface.** You cannot switch models, change file permissions, enable plan
  mode, or run slash commands.
- **MCP is rejected.** Any non-empty `mcpServers` value fails immediately.

The upstream project actually built a complete editor-facing bridge, then deliberately removed it
on 2026-07-24 for product-positioning reasons, not because it was technically infeasible. **This
project fills that vacated niche**: the same harness core, with a protocol surface designed for
humans.

---

## Feature Comparison

| Feature | `@deepseek-ai/dsh-acp` (built in) | **deepseek-acp** (this project) |
|---|---|---|
| Purpose | Automation-only transport adapter | Full editor-facing agent |
| Response streaming | Only after a complete message is committed | Token by token |
| Reasoning | No; remains in the log | Yes; `agent_thought_chunk` |
| Tool calls | No presentation | Cards with status transitions |
| File diffs | No | Native editor diff view |
| Terminal output | No | Terminal cards using the Zed `_meta` convention |
| Task plans | No | `plan` updates and plan mode |
| Session restore / list | No; sessions disappear when closed | `load` / `list` / `resume` / `close`, with titles |
| Session forks | No | `session/fork`, with separate parent and child logs; forks at a chosen message when the client names one, or at a session cursor (a `cursorId` announced by `cursor_update`) |
| Mid-turn steering | No | `_session/steering`; a message sent during a turn is taken in at its next step |
| Session rename | No | `session/set_title`, including sessions that are not open; a renamed session is no longer auto-titled |
| Editing a sent message | No | `_session/rewind` rewinds to before that message so it can be resent (every client; advertised as `_meta.rewind` in `initialize`); the log stays append-only and files are not reverted |
| In-session model switching | No | Model, reasoning level, and file-permission selectors; `session/options` reports them before a session exists, and `session/new` / `load` / `resume` / `fork` accept initial values; AIR clients also get recommended values (`recommendedValue`) and the reasoning levels of each model |
| Slash commands | No | Command catalog; commands do not enter model context |
| Skills | No | Loaded by the model on demand; user-invocable skills appear in slash completion |
| Model-to-user questions | No | Form elicitation, with a button fallback for unsupported clients; each choice question has an optional "Other" box (`<id>_custom`) |
| MCP servers | No; rejects non-empty values | Per-session mounting, stdio and HTTP, isolated between sessions; a server that fails to start is reported as a failed card and retried in the background, and `/mcp` shows the live status |
| Predicted next prompt | No | After a turn completes, one extra model call predicts your next message and the client shows it in the empty input box; on by default, see below |
| Context usage | No | `usage_update` progress indicator |
| Unsaved buffers | No | Routes `fs/read_text_file` through the editor |
| Embedded context (`@` files) | No; `embeddedContext: false` | Fully inlined |
| Image input | No; `image: false` | Preserves interleaved order; bytes stored in a content-addressed store |
| Permission prompts | One-time allow / reject | Same, plus elevation for sandbox boundary crossings |
| Multiple sessions | Yes | Yes |

**Request retries.** Model requests that fail with a network error, a timeout, rate limiting (429),
or a server 5xx are retried automatically, up to 5 times, with exponential backoff starting at
0.5 s and capped at 10 s per wait; a server `Retry-After` is honored, and one longer than the cap ends the retries. While waiting,
the reply shows a line such as "模型请求失败：…，N 秒后第 k/5 次重试", and cancellation takes
effect immediately. Authentication failures, exhausted balance, and invalid requests are not
retried: every retry is a billed request, and these would fail again.

**Content refusals.** When DeepSeek's content safety review refuses to answer (for example, a
blocked image), the request is not retried. The turn ends normally, and the reply ends with a line
starting with "模型拒绝回答" that includes DeepSeek's explanation when one is provided. The line is
also restored by `session/load`. The refused reply is not added to the model context, but your
message stays, so if your message caused the refusal, later turns may be refused too. Rephrase it
or start a new session. The prompt ends with `end_turn` instead of ACP's `refusal`, because some
clients (Zed) remove the prompt from the transcript on `refusal` while the model would still see it.

**Structured warnings for clients that support them.** Clients that declare ACP `session.notices`
get retry messages as separate notices (live only; they are not replayed on load). Clients that
declare the JetBrains AIR `sessionFailure` extension get retries, failures, and refusals as
structured transcript records: one incident updates in place ("retrying" → "failed"), carries
retry / login / new-session actions, and is replayed on load. A failed turn then ends with
`end_turn` plus the record instead of a JSON-RPC error. For every other client a failed turn is a
JSON-RPC error with a standard ACP code:

| Failure | Code |
|---|---|
| Missing or rejected key (`AUTH`, `MISSING_CREDENTIAL`, …) | `-32000` Authentication required |
| Balance or quota used up (`QUOTA`, `ACCOUNT_QUOTA`) | `-32003` Quota exceeded; `data.resetsAt` (ISO 8601) when the provider says when it resets |
| Server overloaded (HTTP 503 / 529, `overloaded_error`) | `-32004` Overloaded |
| Anything else, including rate limiting (`RATE_LIMIT`) | `-32603` Internal error |

Every code carries `data.failure` with the upstream failure `code` (for example `ACCOUNT_QUOTA`,
`RATE_LIMIT`, `AUTH`) together with the same `category` and `actions`, so clients can classify it
without parsing the message. Rate limiting is not reported as `-32003`: it clears by itself and is
not an exhausted account.

**Options before a session exists.** `session/options` (advertised as
`sessionCapabilities.options`) returns the model, reasoning level, file-permission, and mode
selectors a new session would start with, with the deployment defaults as current values. With a
`sessionId` it returns what `session/load` / `session/resume` would restore for that session. It
never opens a session or sends an update. The values the user picks can be sent as `configOptions`
on `session/new`, `session/load`, `session/resume`, and `session/fork`: they are applied in order,
as if set with `session/set_config_option` right after setup; entries the session does not accept
at that point are ignored, and the response shows the values that took effect. Only a repeated
`configId` is rejected (`-32602`).

**Predicted next prompt.** After a turn completes normally, the agent asks the model once more for
the message you are most likely to send next, and the client offers it in the empty input box. You
can accept it, edit it, or ignore it; it is never sent on its own. It is sent as
`prompt_suggestions_update` to clients that declare `session.promptSuggestions`, and as
`session_info_update._meta.promptSuggestions` to JetBrains AIR clients; other clients get nothing
and no extra request is made. There is no prediction after a failed, cancelled, truncated, or
refused turn, after a slash command, or in plan mode, and your next message withdraws the previous
one. The extra request reuses the conversation's prefix, so it is mostly a prompt-cache hit, but it
is still one more billed request per turn: set `DEEPSEEK_ACP_PROMPT_SUGGESTIONS=false` to turn it off.

**Sandboxing.** Commands and file operations share the same boundary. The default mode is
`workspace-write`, with writable roots set to `{session cwd, system temporary directory}`. Shell
and file tools use the same policy definition. Boundary crossings are rejected, and the model can
request elevation for a single operation through `session/request_permission`.

Windows uses the system PowerShell, preferring PowerShell 7 and falling back to Windows PowerShell
5.1. The tool is named `pwsh`, and Git Bash is not required. Linux and macOS use `bash`. The Windows
ACL backend reports `enforcement: partial`: it restricts ordinary NTFS writes, but does not restrict
reads, network access, or process visibility, and does not promise coverage for WSL, FAT, Everyone
ACLs, or hard-link boundaries. If sandboxing is unavailable, execution is rejected instead of
silently falling back to unrestricted access.

**Built-in tools**: the platform shell (`pwsh` on Windows, `bash` on Linux and macOS), `read`,
`write`, `edit`, `glob`, `grep`, `todo_write`, `ask_user_question`, `exit_plan_mode`, and `lsp` when
supported by the current machine, as described below.

**Context compaction.** When a long session approaches the context-window limit, older messages
are automatically summarized into a replacement message instead of letting the next request fail
with a context-limit error. You can also run `/compact` manually. Clients that declare
`session.compaction` receive `compaction_update` and `compaction_summary_chunk` notifications that
show which segment was compacted and what summary replaced it. Other clients still get compaction,
but without progress updates.

**Repetition guard.** If the model repeatedly calls the same tool with identical arguments, the
agent injects an escalation prompt. It does not add anything to the tool catalog, reject the call,
or rewrite its arguments. The model retains control, so legitimate repeated calls continue to work.

**Instruction files and skills.** In every directory from the project root (the nearest `.git`)
down to the session cwd, `AGENTS.md`, `CLAUDE.md`, and their `.local.md` overlays are loaded into
the model context. Two user-wide files are added too: `$DSH_HOME/AGENTS.md` (`~/.dsh/AGENTS.md`)
and, **new in DSH 0.2**, `$DSH_AGENTS_HOME/AGENTS.md` (`~/.agents/AGENTS.md` by default). Project
files and user-wide files each have their own 40,000-byte cap, so one cannot crowd out the other. Skills are discovered under `<project>/.dsh/skills`,
`<project>/.agents/skills`, `$DSH_HOME/skills`, and `$DSH_AGENTS_HOME/skills`; adding or editing a
skill takes effect without reconnecting.

**`~/.agents` is shared with other agent tools.** Whatever another tool, or a script you ran, puts in
`~/.agents/AGENTS.md` or `~/.agents/skills` also reaches DeepSeek's context. Check what is there, or
set `DSH_AGENTS_HOME` in the client's environment configuration to a directory you control.

**Image input.** Paste or drag images into the editor. Text and images enter the model in their
original interleaved order, so `before [image] after [image]` does not become
`before after [image] [image]`. Image bytes are stored in a content-addressed store under
`$DSH_HOME/attachments/`, while session logs contain references only. Writing base64 directly into
the log could make a single entry tens of megabytes, and every restore would have to read the whole
file. The default model, `deepseek-flash`, accepts images. On a text-only route the message is
rejected with a prompt naming the current model, so you know to switch in the model selector. PNG,
JPEG, WebP, and GIF are supported, with up to 20 images per message.

**Code navigation (`lsp`).** Language servers are connected automatically when installed; if none
are found, the entire tool is omitted. At startup, the agent scans `PATH` once for built-in
candidates (`typescript-language-server`, `pyright-langserver`, `gopls`, and `rust-analyzer`). This
is deliberate: the upstream stdio host resolves every executable while loading the plugin, so one
missing executable prevents any provider from registering. A hard-coded default table would mean
that missing `gopls` could disable editor integration entirely. To use a different server, such as
`deno lsp`, a project-local `node_modules/.bin/...` executable, or an in-house implementation, set
`DEEPSEEK_ACP_LSP_SERVERS` to a servers JSON value. It **replaces the entire built-in table**. The
tool itself is read-only and exposes four operations: `goToDefinition`, `findReferences`,
`goToImplementation`, and `hover`.

**Intentionally omitted**: delegation through `fs/write_text_file`, which would bypass the sandbox
and make the file-permission selector meaningless; background jobs, because updates from
self-initiated turns have no corresponding `stopReason`; and the upstream `packages/extensions/`
system (`cordis_define` / `cordis_run`). That system lets the model rewrite its own runtime inside
`node:vm` with a live service facade, bypassing the sandbox above, and its startup controls live in
an unpublished browser-side package. **Blocked by upstream limitations**: `session/delete`, because
the persistence backend has no delete or purge API, and the MCP `sse` / `acp` transports.

---

## Editor Setup

The executable is `deepseek-acp` and speaks ACP over stdio. **Starting the server requires no
arguments**: editors can launch it directly. The `--setup`, `--version`, and `--help` switches run
their action and exit without entering server mode. Any other arguments still start the server
normally. Editors may pass extra arguments for their own reasons, and rejecting them would turn a
working integration into a generic "connection failed" message.

There are two ways to provide an API key; choose one:

- **`deepseek-acp --setup`**: paste the key once in an interactive prompt. It is stored in
  `$DSH_HOME/.credentials.yaml` with mode `0600`. See [Login](#login) below.
- **Client environment variables**: both configurations below show where to set one. If a key is
  already stored through `--setup`, the stored key is used instead.

**Do not rely on `export` in `.zshrc`.** GUI editors do not inherit the login shell environment,
and neither do the child processes they spawn. This is why `--setup` stores credentials in a file
independently of the launch environment.

### Login

During `initialize`, the server may advertise an ACP **Terminal Auth** method:

```json
{ "id": "terminal", "type": "terminal", "args": ["--setup"] }
```

It is sent **only to clients that declare support** through
`clientCapabilities.auth.terminal === true` or `_meta["terminal-auth"] === true`, a convention that
predates the capability flag. Without either signal, `authMethods` is an empty array, exactly as it
was before this feature existed. Terminal login is an opt-in method type, and advertising it to an
unprepared client would only cause problems. The top-level `clientCapabilities.terminal` flag does
**not** count: that flag indicates support for the `terminal/*` methods used by terminal cards, which
is a different feature.

Supporting clients launch the **same executable** with `--setup` in a separate interactive terminal
and wait for it to exit. **Exit code 0 means success**, after which they reconnect. You can run the
same command manually:

```sh
deepseek-acp --setup      # Paste the key and press Enter. Terminal input is hidden.
```

The stored credential key is `DEEPSEEK_API_KEY`, written to `$DSH_HOME/.credentials.yaml`.
**Since DSH 0.2 the stored key wins over the environment**, including a `DEEPSEEK_API_KEY` that the
editor passes to the agent (0.9.0 and earlier did the opposite). After running `--setup`, changing
the key in the editor configuration has no effect; run `--setup` again instead, or delete the
`DEEPSEEK_API_KEY` entry from that file to go back to the environment variable. When both are set
and differ, the agent writes one line to stderr at startup saying which one it uses; neither value
is printed. `.env` files are not read.

Advertising this method does **not** block session creation. Without a key, sessions still open
and the first turn fails with `-32000` (Authentication required, `data.failure.code` is
`MISSING_CREDENTIAL`). Terminal Auth simply gives clients a login entry point.

To find out beforehand, clients call **`auth/status`** (advertised as `agentCapabilities.auth.status`).
It only checks whether `DEEPSEEK_API_KEY` is configured, without reading the key or sending a
request: `authenticated` with one display-only account (label `DeepSeek API Key` and where the key
comes from, never any part of the key), or `unauthenticated`. When the deployment route is not the
official DeepSeek route (`DEEPSEEK_ACP_PROVIDER`), the answer is `unknown`. No `auth/status_update`
is sent: `--setup` runs in another process and the client reconnects afterwards, so the running
process never sees the login happen.

### Zed

Add an `agent_servers` entry to `settings.json`:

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

If installed globally with `npm i -g deepseek-acp`, set `command` to `deepseek-acp` and leave
`args` empty.

### codeg

codeg **already includes** this agent, so there is no need to add a custom entry. Open
**Settings > Agents**, find **DeepSeek Harness**, and select **Install**. Once installed, the same
control becomes **Upgrade** and follows the version in codeg's built-in registry. The installed
package uses the same npx distribution shown above, so a prior global npm installation is not
required.

Enter the key in the **DeepSeek Harness Configuration** panel on the same page:

| Field | Description |
|---|---|
| API endpoint | Leave empty to use the official endpoint |
| API key | Passed to the agent as `DEEPSEEK_API_KEY`; **ignored once you have used `--setup`**, because the credential file wins (since DSH 0.2) |

**Save DeepSeek Configuration** affects only **new** sessions. Reconnect any running session to
apply changes. The model and reasoning level are not configured in this panel; they are
session-level selectors available from the input box, and they are saved with the session: reopening
a session keeps its last model and reasoning level instead of reverting to the defaults.

Older codeg versions without the built-in entry can still use **Settings > Agents > Add Custom
Agent > Manual Configuration**. Set the registry ID to `deepseek-acp`, the distribution information
to `{"npx": {"package": "deepseek-acp@0.15.0", "cmd": "deepseek-acp"}}`, and the environment
variable to `DEEPSEEK_API_KEY=sk-...`; leave the version-query command empty. The **Version** field
must match the version in the distribution information. codeg checks them during preflight, and a
mismatch appears as a connection failure rather than a validation error.

When MCP is enabled, `codeg-mcp` is mounted as a server and the model sees tool names with a
**session prefix**, such as `mcp__a1_codeg-mcp__<tool>`. `serverName` is globally unique within a
process, while ACP's `mcpServers` is a per-session parameter. Without the prefix, a second session
could not mount the server.

### Session Logs

Logs are written to `$DSH_HOME/sessions` (`~/.dsh/sessions`) by default. Override the location with
`DEEPSEEK_ACP_SESSIONS_ROOT`. Session restore, listing, and titles all read from this directory.

### Third-party plugins

The composition is hard-coded, but it exposes one mount point: `DEEPSEEK_ACP_PLUGINS`
takes a JSON array of `{ "name": <specifier>, "config"?: <Config handed to ctx.plugin> }`.

```sh
export DEEPSEEK_ACP_PLUGINS='[{"name":"my-dsh-plugin"},{"name":"/abs/path/to/plugin.mjs","config":{}}]'
```

`name` goes to `import()` — a package name, an absolute path, or a `file:` URL. A package
name is resolved from this package's own install location, not from the working directory, so
install the plugin next to `deepseek-acp` (e.g. in the same global `node_modules`) or use a path.
Only list modules you trust: they run in-process with the agent's full permissions.

The mount point sits after `composeAgent` and before `acpBridge`, so a plugin declaring
`inject: ['systemPrompt', 'tools']` gets its services and affects every session in this process.

Two boundaries: bytes written to stdout *during* the mount window are redirected to stderr
(AC-G1) — writes that land outside it are not covered; a row that fails to load leaves one
line on stderr and never blocks startup.

---

## Acknowledgments

- **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)**: the core of this project.
  This adapter would not exist without it, and the former editor-facing bridge provided substantial
  guidance.
- **[LinuxDO](https://linux.do)**: the community where this project began.

---

## License

This project is licensed under MIT; see [`LICENSE`](LICENSE). **It is an unofficial community
adapter, is not affiliated with DeepSeek, and is not endorsed by DeepSeek.**

The repository contains no verbatim copies of third-party source code. However, substantial parts
of the **test suite and design** derive from the former DeepSeek Harness editor-facing ACP bridge
(`packages/ui/acp`, removed on 2026-07-24). **That snapshot is licensed under BSD-3-Clause, not the
MIT license used by the repository today**, because upstream changed its license only after the
deletion. Its original copyright notice and license text are included in [`LICENSE`](LICENSE) as
required by clause 1 of the BSD license.

See [`CONTRIBUTING.md`](CONTRIBUTING.md) to contribute.
