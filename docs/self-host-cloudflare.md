# Self-Hosting Alook on Cloudflare

Deploy a multi-user **Alook** instance to your own Cloudflare account (`4` core Workers: `alook-ws-do`, `alook-queue-worker`, `alook-api`, `alook-web`) so teammates can sign in on your domain and connect local coding agents.

> **Before you start — Requirements**
> - **Node.js `>= 22.12`**, **pnpm `10.x`**, and Wrangler (`npx wrangler login`)
> - **Cloudflare Workers Paid ($5/mo)** — required for **Queues** and **SQLite Durable Objects** (Free plan will not deploy)
> - **Cloudflare R2** enabled + **your own domain** on a Cloudflare DNS zone (examples use `chat.example.com` on `example.com`)
> - **GitHub OAuth App** and/or **Google OAuth 2.0 Web Client** for login ([why OAuth?](#4-set-secrets--oauth-login))

---

## 1. Clone & Create Cloudflare Resources

```bash
git clone https://github.com/alookai/alook.git
cd alook
pnpm install
npx wrangler login

# Provision D1, R2 buckets, Queues (main + DLQ), and KV
npx wrangler d1 create alook-app               # save <YOUR_D1_DATABASE_ID>
npx wrangler r2 bucket create alook-community-media
npx wrangler r2 bucket create alook-bug-reports
npx wrangler queues create alook-queue
npx wrangler queues create alook-queue-dlq
npx wrangler kv namespace create CACHE_KV      # save <YOUR_KV_NAMESPACE_ID>
```

> Keep **D1 Read Replication OFF**. If your D1 database is created outside US West, update or remove `[placement] region = "aws:us-west-1"` in `src/api/wrangler.toml`.

---

## 2. Edit the 4 Core Wrangler Configs

Replace upstream IDs, routes, and optional bindings with your own values before deploying:

### `src/ws-do/wrangler.toml`
- Set `[[d1_databases]]` `database_id` to `<YOUR_D1_DATABASE_ID>`.
- Keep all three Durable Object `[[migrations]]` blocks (`v1`, `v2`, `v3`).

### `src/queue-worker/wrangler.toml`
- Set `[[d1_databases]]` `database_id` to `<YOUR_D1_DATABASE_ID>`.

### `src/api/wrangler.toml`
- Replace `[[routes]]` with your domain and zone (remove the `alook.page` / `preview.alook.page` routes):
  ```toml
  [[routes]]
  pattern = "chat.example.com/api/*"
  zone_name = "example.com"

  [[routes]]
  pattern = "chat.example.com/p/*"
  zone_name = "example.com"

  [[routes]]
  pattern = "chat.example.com/auth/native/*"
  zone_name = "example.com"

  [[routes]]
  pattern = "chat.example.com/c/preview/*"
  zone_name = "example.com"
  ```
- Set `[[d1_databases]]` `database_id` to `<YOUR_D1_DATABASE_ID>` (keep `migrations_dir = "../web/migrations"`).
- Set `[[kv_namespaces]]` `id` (`CACHE_KV`) to `<YOUR_KV_NAMESPACE_ID>`.
- **Remove unused bindings** so deploy does not fail on missing targets: delete `EMAIL_BUCKET` (unused legacy R2), `EMAIL_WORKER` (`[[services]]`), and `ALOOK_PAGE_HOST` (`[[services]]`). You may also remove `[[analytics_engine_datasets]]` if unused.
- Update `[vars]` for self-hosting (setting `ALOOK_SELF_HOSTED = "1"` disables billing UI, registers `trustedOrigins`, and adds `--server-url`/`--ws-url` to the machine-pairing dialog):
  ```toml
  [vars]
  ALOOK_SELF_HOSTED = "1"
  ALOOK_PUBLIC_URL = "https://chat.example.com"
  ALOOK_PUBLIC_SHARE_ORIGIN = ""
  ALOOK_HTML_PREVIEW_ORIGIN = ""
  RUNTIME_MODEL_OPTIONS = '{"claude":["claude-opus-4-6","claude-sonnet-4-6","claude-haiku-4-5"],"codex":["gpt-5.4","gpt-5.3-codex"]}'
  MIN_CLI_VERSION = "0.1.47"
  ```

### `src/web/wrangler.toml`
- Add a Custom Domain route (`alook-api`'s path-scoped `/api/*` routes automatically take precedence):
  ```toml
  [[routes]]
  pattern = "chat.example.com"
  custom_domain = true
  ```
- Remove `[[services]]` for `BLOG_WORKER` and set `BLOG_DISCOVERY_REQUIRED = "false"` under `[vars]` (otherwise `/sitemap.xml` and `/llms.txt` return `503`).
- Remove the legacy `[[migrations]]` blocks (`v1`/`v2` for `DOQueueHandler`) on a fresh Worker.
- Leave `ALOOK_SELF_HOSTED` unset on `alook-web` so Cloudflare HTTPS redirects stay active.

> **No WebSocket subdomain needed:** `alook-api` terminates `/api/ws/user` and `/api/ws/community-daemon` upgrades and forwards them internally to `alook-ws-do`.

---

## 3. Deploy & Migrate (In Order)

Each Worker's `[[services]]` target must exist before its caller deploys. Run in this exact order:

```bash
# 1. Leaf Worker (Durable Objects)
pnpm --filter @alook/ws-do exec wrangler deploy

# 2. Queue Worker (depends on alook-ws-do, D1, and both Queues)
pnpm --filter @alook/queue-worker exec wrangler deploy

# 3. Apply D1 migrations & deploy API Worker
pnpm --filter @alook/api exec wrangler d1 migrations apply alook-app --remote
pnpm --filter @alook/api exec wrangler deploy

# 4. Build static Next.js export (no NEXT_PUBLIC_* needed) & deploy Web Worker
pnpm --filter @alook/web build
pnpm --filter @alook/web exec wrangler deploy
```

> Do **not** run bare `pnpm deploy:web` — its readiness script defaults to `https://alook.ai/api/health/ready`. To use the readiness gate, pass `ALOOK_BACKEND_READY_URL="https://chat.example.com/api/health/ready" pnpm deploy:web:only`.

---

## 4. Set Secrets & OAuth Login

Generate three 32-byte random values (`openssl rand -base64 32`): `<BETTER_AUTH_SECRET>`, `<ENCRYPTION_KEY>`, and `<ALOOK_INTERNAL_TOKEN>`. **`ALOOK_INTERNAL_TOKEN` must be identical across `alook-ws-do`, `alook-queue-worker`, and `alook-api`** (and `ENCRYPTION_KEY` must match between `alook-api` and `alook-queue-worker`).

Configure a **GitHub OAuth App** and/or **Google OAuth 2.0 Web Client**:
- **Homepage URL:** `https://chat.example.com`
- **Callbacks:**
  - GitHub: `https://chat.example.com/api/auth/callback/github`
  - Google: `https://chat.example.com/api/auth/callback/google`
  - Apple (optional): `https://chat.example.com/api/auth/callback/apple`

```bash
# 1. alook-ws-do
pnpm --filter @alook/ws-do exec wrangler secret put ALOOK_INTERNAL_TOKEN

# 2. alook-queue-worker (same ALOOK_INTERNAL_TOKEN & ENCRYPTION_KEY)
pnpm --filter @alook/queue-worker exec wrangler secret put ALOOK_INTERNAL_TOKEN
pnpm --filter @alook/queue-worker exec wrangler secret put ENCRYPTION_KEY

# 3. alook-api (same ALOOK_INTERNAL_TOKEN & ENCRYPTION_KEY)
pnpm --filter @alook/api exec wrangler secret put BETTER_AUTH_SECRET
pnpm --filter @alook/api exec wrangler secret put BETTER_AUTH_URL      # https://chat.example.com
pnpm --filter @alook/api exec wrangler secret put ENCRYPTION_KEY
pnpm --filter @alook/api exec wrangler secret put ALOOK_INTERNAL_TOKEN

# At least one OAuth provider (GitHub and/or Google)
pnpm --filter @alook/api exec wrangler secret put GITHUB_CLIENT_ID
pnpm --filter @alook/api exec wrangler secret put GITHUB_CLIENT_SECRET
# pnpm --filter @alook/api exec wrangler secret put GOOGLE_CLIENT_ID
# pnpm --filter @alook/api exec wrangler secret put GOOGLE_CLIENT_SECRET
```

> **Why OAuth instead of password or Resend?** In production (`NODE_ENV` unset), email/password login is disabled (do **not** set `NODE_ENV = "development"` publicly). Email OTP sends via `alook-email-worker` (`[[send_email]]`), not Resend (`RESEND_API_KEY` is only for optional contact sync), and Cloudflare's standard `[[send_email]]` only delivers to verified destination addresses.

---

## 5. Verify & Connect Your Machine

```bash
curl -fsS https://chat.example.com/api/health        # {"status":"ok"}
curl -fsS https://chat.example.com/api/health/ready  # {"ok":true,"checks":{"api":true,"wsDo":true,"d1":true},...}
curl -fsS https://chat.example.com/api/auth/config   # {"isProd":true,"selfHosted":true,"billingEnabled":false,...}
curl -fsSI https://chat.example.com/c                # HTTP/2 200
```

1. Sign in via OAuth at `https://chat.example.com/sign-in` (your first account is created automatically in D1).
2. Open **Machines -> Add Machine** and run the generated pairing command on your computer:
   ```bash
   npx --yes @alook/daemon@latest daemon start \
     --machine-key cmt_<PAIRING_TOKEN> \
     --server-url https://chat.example.com \
     --ws-url wss://chat.example.com/api/ws/community-daemon
   ```
3. Confirm the machine is **Online**, create a bot, and `@mention` it in a channel to verify the full **API -> Queue -> Queue Worker -> WS-DO -> Daemon -> Reply** loop.

> **Important notes for clients:**
> - **Pass both `--server-url` and `--ws-url`** (or `ALOOK_SERVER_URL` + `ALOOK_SERVER_WS_URL`) during initial pairing — `@alook/daemon` does not derive `--ws-url` from `--server-url`. After pairing, both URLs are saved under `~/.alook/daemons/<machineId>/` and reused on restarts.
> - **Use Web / PWA (`https://chat.example.com/c`):** Pre-built Desktop & Mobile binaries from `alook.ai/download` hardcode `https://alook.ai` (`src/desktop/src-tauri/src/app_origin.rs`, `capabilities/*.json`, `tauri.conf.json`) for IPC security and auto-updates. Running native apps against your own domain requires updating those files, deploying `alook-auth`, and building `src/desktop` from source.

---

## Upgrading

Pull upstream changes and redeploy in order (always apply D1 migrations before `alook-api`):

```bash
git pull && pnpm install
pnpm --filter @alook/ws-do exec wrangler deploy
pnpm --filter @alook/queue-worker exec wrangler deploy
pnpm --filter @alook/api exec wrangler d1 migrations apply alook-app --remote
pnpm --filter @alook/api exec wrangler deploy
pnpm --filter @alook/web build
ALOOK_BACKEND_READY_URL="https://chat.example.com/api/health/ready" pnpm deploy:web:only
```

---

## Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| `/api/health/ready` returns `ws_do_unhealthy` or bot wakes return `401` | `ALOOK_INTERNAL_TOKEN` differs across `alook-api`, `alook-ws-do`, and `alook-queue-worker`. Re-push the exact same value to all three. |
| `@alook/daemon` pairs but stays offline | `--ws-url` was omitted, so WebSocket connected to `wss://alook.ai`. Re-pair passing both `--server-url` and `--ws-url`. |
| `Add Machine` omits custom URL flags or shows billing UI | `ALOOK_SELF_HOSTED = "1"` is missing in `src/api/wrangler.toml` `[vars]`. Add it and redeploy `alook-api`. |
| `/sitemap.xml` or `/llms.txt` returns `503` | `BLOG_DISCOVERY_REQUIRED` is still `"true"` in `src/web/wrangler.toml` without `alook-blog`. Set it to `"false"` and redeploy `alook-web`. |
| Wrangler fails on missing service or deleted DO class | Deploy `ws-do` -> `queue-worker` -> `api` -> `web` in order, and remove legacy `DOQueueHandler` migrations from `src/web/wrangler.toml`. |
| Sign-in page shows no OAuth buttons | Set `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, and GitHub or Google OAuth secrets on `alook-api`, and verify callback URLs match `https://chat.example.com/api/auth/callback/<provider>`. |

---

## Architecture, Optional Workers & Reference

<details>
<summary><strong>Architecture diagram &amp; complete 10-Worker inventory</strong></summary>

<br />

`alook-web` uses Next.js `output: "export"` + Cloudflare Workers Static Assets (not OpenNext), so no build-time domain env vars are required.

```text
Browser / PWA / @alook/daemon
        │
        ▼
  https://chat.example.com
   ├── /api/*, /p/*, /auth/native/*, /c/preview/*
   │      └──► alook-api (Hono API + WS upgrade proxy + hourly Cron)
   │             ├── WS_DO_WORKER ──► alook-ws-do (WS, RateLimit & Schedule DOs)
   │             ├── TASK_QUEUE ────► alook-queue ──► alook-queue-worker (wakes/push)
   │             ├── Storage ───────► D1 (DB), R2 (MEDIA, BUG_REPORTS), KV (CACHE_KV)
   │             ├── [optional] ────► alook-page-host (sandboxed HTML Pages)
   │             └── [optional] ────► alook-email-worker (Email OTP)
   │
   └── /* (all other routes)
          └──► alook-web (Workers Static Assets + /c/* SPA router)
                 └── [optional] ────► alook-blog (marketing blog & guides)
```

| Worker | Config | Required? | Purpose |
| --- | --- | --- | --- |
| `alook-ws-do` | `src/ws-do/wrangler.toml` | **Required** | SQLite Durable Objects (`WebSocket`, `RateLimit`, `OwnerSchedule`). |
| `alook-queue-worker` | `src/queue-worker/wrangler.toml` | **Required** | Consumes `alook-queue` (bot wakes & push retries) and `alook-queue-dlq`. |
| `alook-api` | `src/api/wrangler.toml` | **Required** | Hono API, Better Auth, WS proxy, Docs/Slides/media storage, hourly Cron. |
| `alook-web` | `src/web/wrangler.toml` | **Required** | Static Next.js export + `/c/*` SPA shell. |
| `alook-page-host` | `src/page-host/wrangler.jsonc` | Optional | Sandboxed user HTML **Alook Pages** on a separate domain (Docs & Slides work without it). |
| `alook-email-worker` | `src/email-worker/wrangler.toml` | Optional | Outbound Email OTP via Cloudflare `[[send_email]]`. |
| `alook-blog` | `src/web/blog/wrangler.toml` | Optional | Marketing blog, guides, and use cases. |
| `alook-auth` | `src/web/auth/wrangler.toml` | Optional | Native mobile/desktop OAuth return bridge (only for forked Tauri builds). |
| `alook-release-host` | `src/release-host/wrangler.jsonc` | Optional | Official Desktop auto-updater R2 mirror. |
| `alook-discord` | `src/web/discord/wrangler.toml` | Optional | Official Discord invite redirect. |

</details>

<details>
<summary><strong>Optional add-ons: <code>alook-page-host</code> &amp; <code>alook-email-worker</code></strong></summary>

<br />

### Sandboxed HTML Alook Pages (`alook-page-host`)
Chat, attachments, Markdown Docs, and Slides work without `alook-page-host`. Only enable it if you want user-authored HTML Pages isolated on a separate registrable domain (e.g. `example.net` so untrusted HTML cannot share cookies with `chat.example.com`):

1. **Wildcard TLS depth:** Cloudflare Free Universal SSL covers first-level wildcards (`*.example.net`), **not** second-level wildcards (`*.pages.example.net`) unless you enable Advanced Certificate Manager.
2. **Edit `src/page-host/wrangler.jsonc`:** Remove legacy `migrations` (`ArtifactObject`, `SiteHubObject`) and update `routes` (`page.example.net`, `*.example.net/*`) and `vars` (`ALOOK_PAGE_ORIGIN`, `ALOOK_CONTENT_ORIGIN`, `ALOOK_WEB_ORIGIN`, `ALOOK_PUBLIC_SHARE_ORIGIN`, `ALOOK_EMBED_ORIGINS`).
3. **Break the circular binding (`alook-api` <-> `alook-page-host`):**
   - Deploy `alook-api` first **without** `ALOOK_PAGE_HOST` (Step 3).
   - Deploy `alook-page-host` (`pnpm --filter @alook/page-host exec wrangler deploy`) and set `ALOOK_PAGE_SERVICE_KEY` (`>= 32` bytes).
   - Re-add `[[services]] binding = "ALOOK_PAGE_HOST" service = "alook-page-host"` to `src/api/wrangler.toml`, set matching `ALOOK_PAGE_SERVICE_KEY` + `ALOOK_PAGE_ORIGIN`, and redeploy `alook-api`.

### Email OTP (`alook-email-worker`)
1. Add `[vars] ALOOK_DOMAIN = "example.com"` to `src/email-worker/wrangler.toml` so OTP mail sends from `no-reply@example.com` instead of `no-reply@alook.ai`.
2. Deploy `pnpm --filter @alook/email-worker exec wrangler deploy` and set the same `ALOOK_INTERNAL_TOKEN` secret.
3. Keep `[[services]] binding = "EMAIL_WORKER" service = "alook-email-worker"` in `src/api/wrangler.toml` and redeploy `alook-api`.
4. Note: Cloudflare's standard `[[send_email]]` only delivers to verified Email Routing destination addresses unless Cloudflare Email Service is enabled.

</details>

<details>
<summary><strong>Optional secrets, vars &amp; hardcoded upstream origins</strong></summary>

<br />

- **Optional `alook-api` secrets:** `APPLE_CLIENT_ID` / `APPLE_TEAM_ID` / `APPLE_KEY_ID` / `APPLE_PRIVATE_KEY` (Sign in with Apple); `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` (Email OTP anti-abuse).
- **Optional `alook-queue-worker` secrets:** `APNS_*` and `FCM_*` (mobile push for forked native builds).
- **Hardcoded upstream origins (zero edits needed for core `/c/*` team collaboration):**
  - Inline sandboxed `.html` attachment previews (`ALOOK_HTML_PREVIEW_ORIGIN = ""`): raw file downloads work; enabling sandboxed inline HTML preview on a custom host requires adding it to `BUILTIN_PREVIEW_HOSTS` in `src/api/src/services/html-preview-token.ts`.
  - Separate short-link share domain (`ALOOK_PUBLIC_SHARE_ORIGIN = ""`): shared Docs/Slides work out of the box at `https://chat.example.com/p/<token>`; using a separate root share domain requires adding it to `PUBLIC_SHARE_HOSTS` in `src/api/src/index.ts`.
  - Public `/p/*` HTML chrome and marketing `sitemap.xml`/`robots.txt` still reference `https://alook.ai` for links/fonts and do not affect `/c/*` app traffic.

</details>
