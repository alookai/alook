# @alook/agent-driver

Repository-private logical-session drivers for Claude, Codex, Cursor, Grok,
OpenCode, Pi, Antigravity CLI (`agy`), Qoder, Copilot, Cursor SDK, and Pi
Durable.

The package's exported contract owns backend lifecycle, message admission,
buffering, queueing, interrupts, stop deadlines, and normalized events. The
daemon selects a backend and interacts with one `AgentSession`; process and SDK
implementation details are internal.

The package root exposes only the logical SDK/session/event/result contract.
`@alook/agent-driver/testing` contains black-box exported-session fixtures.
Repository adapters use the separately versioned
`@alook/agent-driver/adapter-author` extension boundary; process and vendor-SDK
declarations are intentionally absent from both the root and `/testing`
declarations. The daemon uses the narrow `@alook/agent-driver/host` boundary for
host resource preparation and the host-enabled built-in SDK factory.

```ts
import { createAgentDriverSdk } from "@alook/agent-driver";

const sdk = createAgentDriverSdk();
const opened = await sdk.open({
  backend: "codex-cli",
  launch: {
    workingDirectory: ".",
    instructions: { format: "markdown", content: "Be concise." },
    launchId: "launch-example",
  },
  config: {
    model: { kind: "default" },
    mode: "default",
  },
});
if (!opened.ok) throw new Error(opened.error.message);

const session = opened.session;
const observedText: string[] = [];
const eventsDone = (async () => {
  for await (const event of session.events) {
    if (event.type === "assistant_message_completed") observedText.push(event.text);
  }
})();

const receipt = await session.start({
  id: "command-example",
  kind: "user",
  text: "Explain this repository.",
});
if (receipt.status === "rejected") throw new Error(receipt.reason);

await session.stop({ reason: "owner_request", forceAfterMs: 5_000 });
const result = await session.closed;
await eventsDone;
void { result, observedText };
```

## Recent context discovery

The SDK can discover bounded global history for Onboard without opening or
resuming an agent session. The two Top-K values are independent, non-negative
safe integers. A zero value skips that collection.

```ts
const recent = await sdk.discoverRecentContext({
  backend: "codex-cli",
  recentSessionFilesTopK: 5,
  recentProjectsTopK: 3,
});

if (!recent.ok) throw new Error(recent.error.message);
// {
//   ok: true,
//   sessionFiles: {
//     capability: "supported",
//     items: [{ sessionFilePath, projectPath, modifiedAt }],
//   },
//   recentProjects: [{ projectPath, modifiedAt }],
// }
```

Discovery covers root sessions across the machine, not only the current
working directory or sessions created by Alook. Results are newest-first;
projects are deduplicated by normalized absolute path and retain the newest
root-session timestamp. No titles, previews, messages, session ids, or vendor
payloads cross the public boundary.

| Backend | Session files | Recent projects | Source |
|---|---|---|---|
| Claude | supported | supported | direct root JSONL scan |
| Codex | supported | supported | read-only rollout-header scan, child threads excluded |
| Cursor | unavailable | supported | ACP `session/list` |
| OpenCode | unavailable | supported | async, adaptively bounded `session list --format json` prefixes |
| Pi | supported | supported | JSONL metadata and first-line header only |

Cursor and OpenCode return `sessionFiles.capability: "unavailable"` with an
empty item list. This is distinct from a supported backend with no saved
sessions. Discovery is read-only: it does not export, materialize, migrate,
repair, resume, or create provider artifacts.

## Built-in execution matrix

All built-ins keep one physical lane for the lifetime of a logical session.
There is no per-turn built-in fallback.

| Backend | Physical lifetime | Transport | Busy delivery | Terminal owner |
|---|---|---|---|---|
| Claude | session | `stdio_stream` / `claude.stream-json.v1` | `steer` | `vendor_message` |
| Codex | session | `stdio_rpc` / `codex.app-server.v1` | `steer` | `transport_request` |
| Cursor | session | `stdio_rpc` / `cursor.acp.v1` | `steer` | `transport_request` |
| OpenCode | session | `http_sse` / `opencode.v2.service` | `steer` | `transport_request` |
| Pi | session | `in_process_sdk` / `pi_sdk` | `steer` | `prompt_invocation` |
| Antigravity CLI (`agy`) | session | `stdio_rpc` / `agy.acp.v1` | `steer` | `transport_request` |
| Qoder | session | owned SDK worker / `qoder.sdk-worker.v1` | `steer` | `prompt_invocation` |
| Copilot | session | owned SDK worker / `copilot.sdk-worker.v1` | `steer` | `prompt_invocation` |
| Cursor SDK | session | owned SDK worker / `cursor-sdk.sdk-worker.v1` | `steer` | `prompt_invocation` |
| Pi Durable | session | owned SDK worker / `pi-durable.sdk-worker.v1` | `steer` | `prompt_invocation` |

## Optional native SDK entries

Install the SDK for the entry being used. A project-local installation or an npm
global installation is supported; explicit `npm_config_prefix`/`NPM_CONFIG_PREFIX`
is also honored. Resolution prefers the package/project installation, then the
running Node/npm installation and configured prefix. Missing SDKs make only
their corresponding entries unavailable.

| Backend ID | Optional npm package | Native state and authentication |
|---|---|---|
| `qoder` | `@qoder-ai/qoder-agent-sdk` | Native Qoder session; SDK CLI login, personal access token, or service account |
| `copilot` | `@github/copilot-sdk` | Native Copilot session and its normal SDK/CLI authentication |
| `cursor-sdk` | `@cursor/sdk` | Local SDK agent with a JSONL store under `.alook/cursor-sdk`; SDK credentials |
| `pi-durable` | `@earendil-works/pi-durable` | Native Harness/SQLite under `.alook/pi-durable`; selected provider key or ambient provider authentication |

For example, `npm install -g @cursor/sdk` enables SDK discovery without replacing
the existing `cursor` ACP entry. `pi` remains the Pi coding-agent entry. Pi
Durable does not import the coding-agent's private credential files.

The tested SDK versions are Qoder 1.0.58, Copilot 1.0.28, Cursor 1.2.0, and Pi
Durable 1.5.0. These are evidence versions, not accepted-version gates. Their
runtime API and required native capabilities are checked. Current Cursor SDK
requires Node >=22.13; Pi Durable requires Node >=22.19; Copilot SDK requires
Node ^20.19 or >=22.12. Other backends retain the package's existing Node floor.

Cursor SDK requires an explicit model for a fresh local agent. Pi Durable
requires an explicit `provider/model` selection for a fresh conversation; its
native catalog supplies these IDs. Both can restore a saved model on resume.
Reasoning effort is supplied at launch/resume; these entries do not claim a
live settings update. Missing history is rejected using the existing admission
contract, without creating a substitute context.

Each SDK runs in one persistent managed Node child. It retains native session
state across turns; tool and CLI descendants remain under the existing process
authority. Stop captures the owned tree before TERM invokes native shutdown.
Pi Durable shutdown closes the Harness; interrupt explicitly aborts its work.
Its SQLite ownership lock prevents concurrent drivers of the same store.

The public API and adapter-author version remain unchanged. Runtime-specific
native completion and input acknowledgement are mapped onto existing receipts
and events. A receipt is not proof of model consumption.

### Codex App executable discovery

`codex-app` uses an explicit command first, then desktop app bundles without falling back to PATH: on macOS, executable `Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex` or `Contents/Resources/codex` inside system/user `Codex.app` and `ChatGPT.app`; on Linux, bundled `resources/codex`, `resources/bin/codex`, or `resources/codex-cli/codex` inside system (`/usr/lib`, `/opt`, `/usr/share`), user (`~/.local/share`, `~/.local/opt`, `~/Applications`), or Snap (`/snap/*/current`) Codex/ChatGPT app directories; on Windows, bounded 1-level lookup of `OpenAI.Codex_*` / `OpenAI.ChatGPT_*` / `OpenAI.ChatGPT-Desktop_*` MSIX packages under `%ProgramFiles%\WindowsApps` and `%LOCALAPPDATA%\Microsoft\WindowsApps` (newest version first, checking bundled CLI paths `app/resources/codex.exe`, `resources/codex.exe`, `resources/bin/codex.exe`, and `resources/codex-cli/codex.exe`) and non-MSIX `%LOCALAPPDATA%\Programs\{Codex,ChatGPT}` / `%ProgramFiles%\{Codex,ChatGPT}` app bundles (never selecting root GUI `Codex.exe`). Probe, model discovery and launch use the same selection. This starts a separate owned stdio app-server; it does not attach to an active desktop conversation.

### SDK validation

Source tests include real process cleanup, UTF-8 framing and SDK write callback
regressions. Optional native tests use installed official SDKs with local
protocol servers or Pi's scripted provider, without paid inference:

```sh
ALOOK_NATIVE_SDK_ROOT=/absolute/path/to/isolated/npm-prefix pnpm test
```

The prefix must contain the four optional packages. The same environment
variable enables all four SDK worker and daemon-manager journeys in the
daemon's installed-package test. Cursor's execution fixture verifies its SDK
mapping and packaged worker; real Cursor account inference and Windows runtime
verification remain separate checks. Native SDK fixtures do not establish
external service behavior or account entitlement.

Claude and Codex submit busy inputs immediately through their native persistent
protocols. Submission is not proof that the model has read the input: Claude may
echo it after an active tool returns; Codex reports the correlated `turn/steer`
RPC result. Grok retains `safe_boundary_queue`: a valid tool result opens its
boundary, while tool starts, compaction and review can close it. A native busy
refusal retains input responsibility in the existing next-turn queue.

OpenCode selects a private compatibility lane from the actual CLI version.
CLI v1 retains its `--pure` launch and durable event admission frontier; CLI v2
recovers native inbox/messages and requires a new idle record after every
accepted input. Both retain one authenticated service/session and the same
public contract. Recent-project discovery stays global: v1 uses session list,
while v2 queries its native session API without a project filter. Unknown CLI
majors and missing required capabilities fail explicitly.

Pi retains one `in_process_sdk` session and uses its native
prompt/steer/abort/dispose methods. Missing saved history now fails with
`reset_required`; it cannot create an empty context with the requested ID.

## Repository adapter contract v2 migration

Repository adapters must import `ADAPTER_AUTHOR_CONTRACT_VERSION` from
`@alook/agent-driver/adapter-author` and set every
`AgentBackendRegistration.contractVersion` to that value (currently the numeric
literal `2`). Missing, older, and unknown newer versions fail closed before host
preparation or adapter open.

For contract v2:

- declare `BackendAdapter.execution` with `lifetime`, an opaque
  `transport.kind`/`transport.protocol`, `wakeStart`, and `terminalOwnership`;
- make registration capabilities agree with it: `sessionLifetime` maps to
  `execution.lifetime`, and `midTurnDelivery` describes the lane's real busy
  delivery behavior;
- replace one-shot spawn or SDK entry points with `openLane()`, returning one
  `RuntimeLane` that implements `start`, `send`, `interrupt`, `stop`, and the
  typed `RuntimeLaneEventMap` listener surface;
- return a non-empty authoritative receipt from every successful lane
  admission and emit terminal events with the matching owner identity; do not
  derive completion from output text or a generic idle/exit signal;
- report an unavailable required protocol/capability as incompatible or
  unhealthy. Do not silently fall back to a one-shot runtime.
- optionally implement `discoverRecentContext()` for bounded, global,
  read-only history discovery. All built-in adapters implement it; extension
  adapters that omit it receive `recent_context_discovery_unsupported` from the
  SDK. This method remains optional.

- pass every merged `{ commandId, attemptId }` member into the lane; correlate
  native responses by native IDs, never text or timing;
- preserve `success | failed | interrupted | unknown` terminal outcomes. An
  absent outcome becomes `unknown`, and a tool result never inherits root success.
  ACP normal completion, refusal, execution limits and cancellation remain distinct;
  `AgentTurnResult.stopReason` preserves their native cause;
- separate input/control errors from root failures and preserve off-root
  attribution. Child, session and unknown events become public `activity` and cannot mutate
  root text, tools, recovery or terminal ownership;
- report acquisition using native API/protocol guarantees. A matching session ID
  alone is `unverified`; missing history requires explicit reset;
- return `acknowledged` for a settings ACK without value evidence. `applied`
  requires `observed`; initial configuration without readback is `unverified`.

### Input responsibility and evidence

`AgentMessage.id` remains the logical identity; optional `attemptId` defaults to
that ID. Repeating the same pair reuses its admission receipt. Only an input whose
responsibility was returned can use a fresh attempt, with unchanged original
text, kind and sequence. Optional `delivery: "next_turn"` uses the existing queue.

A `queued` receipt retains provisional responsibility. `command_accepted` means
the driver owns delivery, not that the native runtime or model consumed it.
`input_observed` records a correlated native ACK, user echo or conversation fact;
it does not establish Alook's separate model-seen watermark.

`command_returned` includes the original input, attempt, ordinal, evidence and
retry eligibility. Daemon retries only proven unsent/rejected eligible inputs,
with the same command ID and a fresh attempt, ahead of still-unsent work. Already
admitted later inputs cannot be reordered. Unknown delivery and permanent refusal
are audited without blind replay; durable unread coverage remains wake-owned.
Immediate input refusal cannot stop an existing healthy root.

`session_acquired` and `configuration_observed` retain their latest evidence in
the snapshot. Configuration ACKs settle the daemon's existing revision without
restarting or repeating it; requested values do not become observed values.

Native correlation is currently available for Claude UUID echoes, Codex RPC IDs,
Qoder input lifecycle IDs and Copilot message IDs. Other lanes retain exact host
input references but do not invent native observations. Protocols that expose no
separate child stream cannot supply child details. Native tool output/outcomes
are retained when supplied; absent tool outcome is explicitly `unknown`.

Package semver and the numeric adapter-author contract version are independent.
Only an incompatible `/adapter-author` change increments the latter.

## Diagnostics

`session.snapshot().diagnostics` is the exported, read-only diagnostic surface.
`deliveryPhase` comes from the same logical-session facts that own admission and
FIFO delivery. Its fixed precedence is admission wait, in-flight steering,
next-turn queue, compaction, review, tool wait, generic work, then idle. This
keeps a queued or in-flight delivery from being hidden by a generic working
state.

The accompanying metrics are cumulative and contain no prompt, response, tool,
credential, path, or vendor payload:

- physical opens and logical turns;
- command-admission count and total admission latency in milliseconds;
- queue-dwell count and total dwell time in milliseconds;
- SSE reconnect count;
- resume outcome and terminal-owner kind.

Every numeric metric is finite and non-negative. A latency or dwell value is a
`*TotalMs` accumulator, not an instantaneous sample.

## Migration from daemon-owned runtimes

Daemon integrations should create one `AgentSession`, attach its event iterator
before `start`, and keep that session until `closed` settles. Do not spawn a
backend per turn or infer completion from text, idle notifications, process
exit, or SDK callbacks that do not own the current terminal receipt. Each
command settles exactly once through `command_accepted` or `command_failed`; a
queued receipt is not final.

Cursor moved from one-shot `--print` execution to one persistent ACP session,
and OpenCode moved from one-shot `run` execution to one authenticated loopback
v2 service. Pi remains the same persistent SDK session; only its contract shape
was formalized.

The old daemon trace field `apmPhase` has been removed. Trace consumers should
read `deliveryPhase` and the allowlisted cumulative metrics projected from the
session snapshot. The daemon's pending-delivery mode is used only during the
narrow interval before the driver has observed an admission; after that, the
snapshot is authoritative.

## Rollback

Cursor and OpenCode migrations are isolated backend commit stacks and can be
reverted independently without reverting the shared `RuntimeLane` contract:
revert Cursor's `94b864c8`, `9e9f1697`, then `3ca4ff65`, or OpenCode's
`c2d98fb4`, then `ba2b2121`, in newest-first order. A rollback must disable the
affected backend or leave it incompatible/unhealthy if ACP or v2 is unavailable;
it must not ship, retain, or automatically select the restored one-shot path.
Do not fall back to `cursor-agent --print` or `opencode run`. Verify the
unaffected backends and the capability probe before resuming rollout.


## Antigravity CLI (`agy`)

The `agy` backend supports Google's official Antigravity CLI (`>= 1.5.1`).
Install and sign in with the
[official CLI instructions](https://antigravity.google/docs/cli/install/).
Discovery and launch share the same executable lookup: an explicit `command`,
`agy` on PATH, then `~/.local/bin/agy` on macOS/Linux or
`%LOCALAPPDATA%/agy/bin/agy.exe` on Windows (the default user-local directory
is used only when `LOCALAPPDATA` is absent). Run the selected CLI executable in
a terminal and finish Google sign-in before starting a bot; the CLI ACP process
uses that native sign-in state. Every `agy` subprocess runs with
`AGY_CLI_DISABLE_AUTO_UPDATE=true` and identifies itself honestly via
`clientInfo`.

Opening the model list runs a short-lived, isolated pure ACP session
(`agy acp --stdio --gemini-dir <tempDir>`), sends `initialize` and
`session/new`, reads the advertised `configOptions` (`model` and
`thought_level`) plus `models.availableModels`, closes the temporary session,
and removes the temporary directory. Installation checks and Bot launch do not
open a model-discovery session.

The CLI must be `>= 1.5.1` and support `agy acp --process-per-session`.
Discovery checks `--version` and `acp --help` rather than the top-level menu.
Alook keeps one ACP process and session across turns, without passing
`--dangerously-skip-permissions` (active-prompt tool permissions are answered
via standard ACP `session/request_permission` selecting `allow_once`). A
concurrent `session/prompt` steers the active native loop. The root stays active
until every prompt response settles; an earlier response cannot close it. Only
native invalid-params rejection returns a steer as rejected; other prompt
failures remain loop failures. Native cancellation uses `session/cancel`; stop
and reset use native `session/close` when advertised, then complete cleanup
through the existing process authority. The close ACK is not a process-cleanup
receipt, and a missing ACK consumes only the original stop budget.

Native ACP can return `end_turn` after a provider failure, even with positive
usage. The adapter therefore verifies the exact conversation's persisted
`executor_metadata` terminal after all prompt responses settle. It checkpoints
before each new root and normally accepts only one new executor identity.
On CLI 1.5.16+ (`< 2.0.0`), an isolated prompt can span ordinary asynchronous
continuations: at most 32 contiguous executions with distinct identities and
increasing final step indices are verified together. Missing, repeated, gapped,
overflowing or child-owned records cannot prove success. A prompt admitted after
outside-turn work has begun has an unknown execution outcome unless its own RPC
reports an explicit failure or cancellation; session records cannot attribute an
old background failure to that new prompt. Missing,
malformed, ambiguous or unreadable state cannot report success. Unverified
subtrajectory ownership also fails explicitly. This uses Node's built-in
`node:sqlite` runtime (Node.js >= 22.12); startup reports an incompatible
configuration when native state cannot be read. The selected `GEMINI_HOME`, or
the native default `.gemini`, is shared with the launched CLI.

Session-wide `session_activity` observations are independent of root terminals.
On CLI 1.5.16+ (`< 2.0.0`), the exact conversation-summary row is polled once per
second using read-only indexed access with schema column probing. Known unfinished
tool calls override native idle and survive prompt boundaries. Native running keeps
the Bot active and prevents idle hibernation; unknown activity prevents hibernation
without claiming the Bot is running. Missing state, unsupported versions, missing
schema columns and read errors remain unknown, and a later verified idle observation
restarts the idle timer. While a root prompt is active, child conversations
(`parent_conversation_id = sessionId`) whose `step_count` or `last_modified_time`
advances emit `internal_progress` heartbeats so asynchronous subagents are not
falsely terminated as stalled; stalled children that stop advancing still hit the
normal stall deadline. Explicit stop/reset still owns complete cleanup.

Late tool results retain their call identity and appear once as session-scoped
`activity`. Once outside-turn work makes model-output ownership ambiguous, that
physical session keeps model text at session scope rather than assigning it to
a later root. Brief post-turn native summary flush lag (`running` -> `idle`
immediately after a clean prompt completion with no pending tools) still blocks
idle hibernation via `session_activity` without latching session-only output
ownership. While a later root prompt is active under session-scoped output,
live ACP stream progress (text/thought chunks, tool calls, non-terminal tool
updates, tool results and plan updates) emits throttled root `internal_progress`
heartbeats without mutating root text, tool counts or terminal ownership; silent
turns still expire at the normal stall deadline. Text is bounded and assembled
into activity records at prompt ends, observed idle and close, or within 500ms
of the first pending fragment when those boundaries do not arrive. Text delivery
does not change execution activity or create a terminal. Records use the
existing Bot text-audit path (Activity and Thoughts). Live tool storage tracks
only unfinished calls; a bounded 4,096-ID completion cache suppresses duplicates.

Standing instructions use the workspace `AGENTS.md` file (no `CLAUDE.md` alias
and no ACP `systemPrompt.append` metadata), updated before both new and resumed
sessions. Model family and thought level use separate native config selectors,
confirmed by both the response and a matching notification. Existing native
catalog slugs with effort suffixes are resolved against the advertised family
and options.

Resume checks any locally indexed session workspace directory in O(1) from
`conversation_summaries.db` (`workspace_uris`) before calling `session/resume`
directly, without issuing ACP `session/list` (which scans all historical
sessions on disk). Missing, substituted or mismatched sessions require an
explicit reset. Requested model and effort are applied again because native
resume does not retain all launch settings.

Token usage comes from settled native ACP prompt responses, once per shared
loop, including when only an earlier prompt reports it. CLI 1.5.1 through
`< 1.5.9` includes cache in input and excludes thought from output; CLI 1.5.9
through `< 2.0.0` (verified on 1.5.9 and 1.5.18) already reports normalized
counts. Unsupported or unparseable versions report usage unavailable until
verified. Unknown counts remain unknown. Machine quota reads delegate solely to
the installed CLI's non-interactive `agy usage --json` subcommand (never
`--print /usage`, which falls back to browser OAuth login when stored
credentials are missing or locked; zero model turns, returns non-retryable
`unavailable` with a separate source epoch when Enterprise Gateway is enabled
in `~/.gemini/config/config.json`, strips `GEMINI_API_KEY` /
`GOOGLE_GEMINI_BASE_URL`, keeps a stable source epoch across healthy and
transient-error reads while rotating on `unauthorized` or gateway mode, and
single-flight caches for 240s on success, 20s on transient failure, and
escalating 30m/60m/120m backoff on `unauthorized` until cooldown or a
successful turn); Alook never reads `agy` OAuth tokens or calls Google quota
endpoints directly.

### Model discovery

`probe({ backend, includeModels: false })` checks installation and native protocol compatibility without discovering model catalogs. The daemon uses this mode at machine startup. `agy` verifies `--version >= 1.5.1` and `acp --help` without creating a catalog session; Grok also stops after its compatibility handshake.

Opening a model list requests the selected machine and backend through the owner-scoped API and machine control WebSocket. The default SDK probe retains each backend's native catalog discovery. The result is correlated by request ID and saved in the existing machine runtime report. Backends without a native catalog return no catalog; their custom model entry remains available. Discovery does not wake or reset a Bot, and catalog errors do not change installed runtime health. Native catalog discovery may require the user's existing vendor login.

## Codex installation sources

`codex-app` (Codex App) discovers the executable bundled in Codex/ChatGPT desktop apps on macOS (`Codex.app` / `ChatGPT.app`, nested `Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex` and flat `Contents/Resources/codex`), Linux (`/usr/lib`, `/opt`, `/usr/share`, `~/.local/share`, `~/.local/opt`, `~/Applications`, and `/snap/*/current` app resource paths), and Windows (bounded 1-level MSIX `%ProgramFiles%\WindowsApps` / `%LOCALAPPDATA%\Microsoft\WindowsApps` packages matching `OpenAI.Codex_*` / `OpenAI.ChatGPT*`, plus `%LOCALAPPDATA%\Programs\{Codex,ChatGPT}` and `%ProgramFiles%\{Codex,ChatGPT}`). `codex-cli` (Codex CLI) discovers `codex` on PATH (with `~/.local/bin/codex` fallback on POSIX). Neither source falls back to the other. The legacy ambiguous `codex` backend ID has been retired. Health, native model discovery and session launch use the selected source. Both reuse the native persistent app-server protocol and native account/history configuration. Native model discovery has a bounded 10-second deadline, including process startup, and releases its child on completion or timeout.

Apply migration `0113_community_machine_backend_quota_codex_sources.sql` before the updated daemon reports source-specific quotas. It preserves existing observations and adds independent App/CLI keys.

## Machine account plans and quotas

Machine quota describes the backend's default machine login. A bot's environment overrides can select another account; these observations do not describe that bot's account.

Cursor CLI uses its selected native credential store: `AGENT_CLI_CREDENTIAL_STORE=file`, ephemeral `memory`, or the platform default (Keychain on macOS, DPAPI `auth.dpapi` / Windows Credential Manager / CLI `auth.json` on Windows, file on Linux). It never falls back across isolated store modes or into Cursor Desktop IDE `state.vscdb`. Cursor SDK separately reads `CURSOR_API_KEY` or its unexpired, backend-matched `~/.cursor/sdk/auth.json`. Its production authentication backend is `https://api2.cursor.sh`; custom backends are unavailable. Both query the official Dashboard plan/period endpoints. CLI and SDK credentials are not shared.

Copilot uses `account.getCurrentAuth()` and `account.getQuota()` through an owned SDK stdio connection. Qoder starts an independent SDK daemon and calls `getUsageInfo()`. Neither creates a model session. Qoder account totals include additive credit pools; session credits are never account quota. A plan with no usable limit, including unlimited entitlements, is reported without a percentage. An absent Qoder account ID gives each read a new source epoch.

The daemon queries healthy installed backends on connection and every five minutes. In-flight and recent reads share a 30-second cache (`agy` reuses successful `usage` reads for 240 seconds and transient failures for 20 seconds to avoid repeated CLI cold starts), and `unauthorized` observations pause background retries on an escalating 30m/60m/120m cooldown until a successful turn on that backend or cooldown expiry. Reconnects retain remaining freshness; each polling update carries only its own backend. Errors preserve the database's same-account observation age, while a changed source epoch replaces the old account data. Every short SDK or CLI query has a deadline and the existing process-tree cleanup boundary.

Apply `0117_community_machine_backend_quota_plans.sql` before deploying the updated server and daemon. It preserves old observations, admits Cursor, Cursor SDK, Copilot, Qoder and `agy`, and permits plan-only observations. OpenCode, Pi and Pi Durable do not poll vendor account quotas; upstream accounts are not inferred from model names.

Official Copilot SDK 1.0.34 and Qoder SDK 1.0.59 were tested against local protocol runtimes, including timeout isolation from a running Qoder bot. These contracts do not establish real supplier-account acceptance. Cursor authentication-store behavior is covered with controlled credentials.
