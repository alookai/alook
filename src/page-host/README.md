# Alook Page Host

100% Alook-owned static HTML Page Worker (`alook-page-host`).

## Architecture

- Serves uploaded static HTML/CSS/JS bundles (`type: "page"`, requiring `index.html`) directly from Cloudflare R2 (`PAGES_BUCKET`, key prefix `pages/<artifactId>/...`) on isolated per-page origins (`https://art-<id>.alook.page/...`).
- Zero third-party upstream repository or editor build dependencies.
- Zero Durable Object wakeups: private and public viewers open HMAC-signed direct URLs backed by R2 and edge cache (`caches.default`, capped at 15s for fast revocation).
- Also serves public share links on `https://alook.page/<token>` using the lightweight `public-shell.mjs` HTML wrapper with the floating `Made with Alook` badge.

## Commands

```bash
pnpm --filter @alook/page-host lint
pnpm --filter @alook/page-host test
pnpm --filter @alook/page-host build
pnpm --filter @alook/page-host deploy
```
