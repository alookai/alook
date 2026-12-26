# @alook/sdk

Official zero-dependency TypeScript/JavaScript SDK for [Alook](https://alook.ai) — REST control plane and real-time WebSocket event streams for Node.js, browsers, Bun, Deno, and Cloudflare Workers.

## Install

```bash
npm install @alook/sdk
```

## Authentication

Create an Access Code in **Alook Settings → Access codes** and enable the scopes you need:

- **`SDK read`** (`sdk.read`): Read servers, channels, messages, friends, pages, schedules, machines, bots, and live WebSocket updates (`300 req/min`).
- **`SDK write`** (`sdk.write`): Send messages and update profile, friends, pages, and memes (`60 req/min`).

> Keep your `aac_*` token secret. Do not embed Owner access codes in untrusted client-side bundles.

## Quickstart (REST)

```ts
import { createAlookClient } from "@alook/sdk"

const client = createAlookClient({
  baseUrl: "https://alook.ai",
  token: process.env.ALOOK_ACCESS_CODE!,
})

const me = await client.me.getProfile()
const servers = await client.servers.list()
const messages = await client.messages.list(channelId, { limit: 50 })

// Requires SDK write scope
await client.messages.send(channelId, { content: "Hello from @alook/sdk" })
```

## Live WebSocket Streams

`client.createStream()` (or standalone `createAlookStream`) handles short-lived WS ticket exchange, authentication, heartbeats, backoff reconnects, and typed event subscriptions.

```ts
import { createAlookClient } from "@alook/sdk"

const client = createAlookClient({
  baseUrl: "https://alook.ai",
  token: process.env.ALOOK_ACCESS_CODE!,
})

const stream = client.createStream({
  onPhaseChange: (phase) => console.log("stream:", phase),
  onError: (err, ctx) => console.error(ctx.phase, err),
})

const unsubscribe = stream.on("community:message.create", (event) => {
  console.log(event.message.channelId, event.message.content)
})

stream.start()

// Later:
unsubscribe()
stream.close()
```

### Node.js 20 compatibility

Node.js 22+ and modern browsers provide a global `WebSocket`. On Node.js 20 (or custom runtimes), pass a compatible constructor:

```ts
import WebSocket from "ws"
import type { AlookStreamWebSocketCtor } from "@alook/sdk"

const stream = client.createStream({ WebSocket: WebSocket as unknown as AlookStreamWebSocketCtor })
```

## Managed Owner State (`@alook/sdk/state`)

When you want a live, in-memory view of your Alook workspace (profile, servers, channels, DMs, friends, machines, bots, schedules, unread counts, and marks), `client.createState()` hydrates everything over REST, applies live WebSocket updates, and re-syncs automatically after reconnects.

```ts
import { createAlookClient } from "@alook/sdk"

const client = createAlookClient({
  baseUrl: "https://alook.ai",
  token: process.env.ALOOK_ACCESS_CODE!,
})

const state = client.createState({
  onError: (err, ctx) => console.error(ctx.phase, err),
})

const stop = state.subscribe((snapshot) => {
  console.log("servers:", Object.keys(snapshot.servers).length)
})

const initial = await state.start()
const firstChannelId = Object.keys(initial.channels)[0]
if (firstChannelId) await state.loadChannel(firstChannelId)

// Later:
stop()
state.close()
```

## Error Handling

```ts
import {
  AlookApiError,
  AlookCommunityError,
  AlookUnauthorizedError,
  AlookSchemaMismatchError,
  AlookResourceError,
} from "@alook/sdk/errors"
```

- `AlookApiError`: Non-2xx HTTP or network errors (`status === 0` for network failures, `.isRateLimit`, `.isUnauthorized`).
- `AlookCommunityError`: Structured Alook community API errors (`.code`, `.retryable`).
- `AlookUnauthorizedError`: `401` invalid/expired/revoked access code.
- `AlookSchemaMismatchError`: Server contract version is newer than this SDK (`expectedVersion`).
- `AlookResourceError`: Response decoding or contract validation error.

## Entrypoints

| Subpath | Purpose |
|---|---|
| `@alook/sdk` | Full public API (`createAlookClient`, `createAlookState`, `createAlookStream`, domains, errors, transport) |
| `@alook/sdk/client` | `createAlookClient` and domain bindings |
| `@alook/sdk/state` | `createAlookState` headless Owner workspace state store |
| `@alook/sdk/stream` | `createAlookStream` headless WebSocket stream |
| `@alook/sdk/transport` | `createAlookTransport`, `tokenAuth`, `cookieAuth`, request helpers |
| `@alook/sdk/errors` | Typed SDK error classes and guards |
| `@alook/sdk/read-target` | Community read-endpoint classifier |
| `@alook/sdk/read-response` | Community read-response contract decoder |

## License

Apache-2.0 — see [LICENSE](./LICENSE).
