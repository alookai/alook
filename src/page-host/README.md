# Alook Page Host

100% Alook-owned static HTML Page Worker (`alook-page-host`).

## Architecture

- Serves uploaded static HTML/CSS/JS bundles (`type: "page"`, requiring `index.html`) directly from Cloudflare R2 (`PAGES_BUCKET`, key prefix `pages/<artifactId>/...`) on isolated per-page origins (`https://art-<id>.alook.page/...`).
- Zero third-party upstream repository or editor build dependencies.
- Zero Durable Object wakeups: private and public viewers open HMAC-signed direct URLs backed by R2 and edge cache (`caches.default`, capped at 15s for fast revocation).
- Also serves public share links on `https://alook.page/<token>` using the lightweight `public-shell.mjs` HTML wrapper with the floating `Made with Alook` badge.
- Serves Owner-only Live Preview Pages on `https://lp-<id>.alook.page/...` over `WS_DO_WORKER` (`alook-ws-do`), authenticating internal Worker HTTP calls with `Authorization: Bearer <ALOOK_INTERNAL_TOKEN>`.

## Production Secrets

Before deploying Live Preview Pages, provision `ALOOK_INTERNAL_TOKEN` on `alook-page-host` with the exact same secret value configured on `alook-ws-do` (for local dev, set `ALOOK_WS_DO_ORIGIN=http://localhost:8789` in `.dev.vars`):

```bash
wrangler secret put ALOOK_INTERNAL_TOKEN --name alook-page-host
```

## Commands

```bash
pnpm --filter @alook/page-host lint
pnpm --filter @alook/page-host test
pnpm --filter @alook/page-host build
pnpm --filter @alook/page-host deploy
```
