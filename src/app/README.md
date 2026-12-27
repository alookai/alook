# @alook/app

Run Alook locally — one command, no clone needed.

## Quick Start

```bash
npx @alook/app onboard
```

This will:

1. Check your environment (Node.js >= 22.12, AI runtime)
2. Install Alook to `~/.alook/self-hosted/`
3. Generate secrets (`BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`)
4. Run database migrations (SQLite via Cloudflare D1 local)
5. Start all services (web, API, email worker, WebSocket, queue worker)
6. Create your local account
7. Pair this machine and start `@alook/daemon`
8. Open the dashboard in your browser

## Commands

| Command | Description |
| --- | --- |
| `npx @alook/app onboard` | Full setup: install, migrate, start, and pair |
| `npx @alook/app start` | Start services from an existing installation |
| `npx @alook/app stop` | Stop all services |
| `npx @alook/app@latest update` | Update services, restart daemons, and re-run migrations |

### Embedded daemon

`@alook/app` bundles the current `@alook/daemon` CLI. Pairing happens automatically during onboard; saved machine credentials remain private in the app-owned data directory.

```bash
npx @alook/app daemon list                   # List paired/running daemons
npx @alook/app daemon status [machine-id]    # Check agent status
npx @alook/app daemon stop <machine-id>      # Stop one daemon
npx @alook/app daemon start --id <machine-id> # Restart without exposing its credential
```

## Options

```
--port-web <port>    Web server port (default: 15210)
--port-api <port>    API worker port (default: 15214)
--port-email <port>  Email worker port (default: 15211)
--port-ws <port>     WebSocket worker port (default: 15212)
--port-wake <port>   Queue worker port (default: 15213)
--skip-register      Skip account creation (onboard only)
```

## Architecture

### Services

Alook runs five local services, each in its own Wrangler dev process:

| Service | Default Port | Description |
| --- | --- | --- |
| **Web** | 15210 | Main web app (Next.js static export + edge Worker) |
| **API** | 15214 | Hono API worker — auth, community routes, D1/R2 access |
| **Email Worker** | 15211 | Email processing worker |
| **WebSocket (WS-DO)** | 15212 | Real-time communication via Durable Objects |
| **Queue Worker** | 15213 | Dispatches unread-message wake events and push tasks |

All services share a single SQLite database (Cloudflare D1 local mode) with state persisted at `~/.alook/self-hosted/web/.wrangler/state/`.

### Directory Layout

```
~/.alook/self-hosted/
├── web/                  # Web app (wrangler.toml, out/, .dev.vars)
│   └── .wrangler/state/  # D1 database & KV persistence
├── api/                  # API worker (wrangler.toml, migrations/, .dev.vars)
├── email-worker/         # Email worker (wrangler.toml, .dev.vars)
├── ws-do/                # WebSocket Durable Object worker
├── queue-worker/         # Queue task consumer (agent wake + mobile push)
├── daemon/               # Private machine credentials, daemon state, and logs
├── logs/                 # Service logs (web, api, email, ws-do, queue-worker)
├── .wrangler-registry/   # Isolated local Wrangler service-binding registry
├── .ports.json           # Persisted service ports
├── .pids.json            # PID tracking for running services
└── .owner-password       # Generated local owner password (0600)
```

### Database Migrations

Migrations are SQL files applied via `wrangler d1 migrations apply --local`. They run automatically during:

- **`onboard`** — applies all migrations on fresh install
- **`update`** — replaces bundled assets (preserving local state), applies new migrations, and restarts running services and saved daemons

Wrangler tracks which migrations have been applied; only pending ones are executed.

### Secrets Management

On first `onboard`, secrets are auto-generated and written to `.dev.vars` files:

- **Web (`web/.dev.vars`)**: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `ENCRYPTION_KEY`, OAuth client ID/secret placeholders
- **API (`api/.dev.vars`)**: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `ENCRYPTION_KEY` (synced from web)
- **Email Worker (`email-worker/.dev.vars`)**: `ENCRYPTION_KEY` (synced from web)
- **Queue Worker (`queue-worker/.dev.vars`)**: `ENCRYPTION_KEY` (synced from web) and optional push notification credential placeholders

Existing secrets are preserved across updates — only missing keys or files are filled in, and `BETTER_AUTH_URL` stays in sync when local ports change.

## Dev Mode

When the `ALOOK_PROJECT_ROOT` environment variable is set, `@alook/app` runs in dev mode against the monorepo:

- Runs `pnpm predev` to set up environment files
- Runs `pnpm db:migrate` for migrations (instead of Wrangler CLI)
- Starts web via `next dev` (instead of Wrangler)
- Services run in foreground with prefixed log output (`[web]`, `[email-worker]`, `[ws-do]`)
- `Ctrl+C` cleanly stops all services

```bash
ALOOK_PROJECT_ROOT=/path/to/alook npx @alook/app onboard
```

## Requirements

- Node.js >= 22.12
- A supported agent runtime such as Claude Code, Codex, OpenCode, Pi, or Cursor
- On Windows, the [Microsoft Visual C++ Redistributable (x64)](https://aka.ms/vs/17/release/vc_redist.x64.exe) is required by local Cloudflare Workers (`workerd`)

## Limitations

- Email send/receive is not available in local mode
- Alook Pages (hosted pages, public share links, and isolated HTML preview origin) are not available in local mode
- OAuth login (GitHub, Google) is disabled; use email/password

## License

Apache-2.0 — see [LICENSE](../../LICENSE).
