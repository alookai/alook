# `@alook/release-host`

Cloudflare Worker (`alook-release-host`) serving `releases.alook.ai` backed by the `alook-releases` R2 bucket.

## Responsibilities

- Serve signed daemon release channel manifests (`/daemon/manifest.json`, `/daemon/manifest.json.minisig`, `/daemon/manifest-prerelease.json`, `/daemon/manifest-prerelease.json.minisig`) directly from R2 channel pointers with zero `api.github.com` polling.
- Accept GitHub Actions OIDC-authenticated `POST /daemon/sync` calls from `publish-daemon.yml` on `main`, fetch verbatim signed manifest + `.minisig` pairs from GitHub Releases CDN (`github.com/alookai/alook/releases/download/<tag>/`), and persist immutable artifacts before swapping the channel R2 pointer.
- Read-through cache immutable daemon release artifacts (`/daemon/releases/<tag>/<asset>`) from `alookai/alook` GitHub Releases.
- Read-through cache immutable Node 22 LTS archives and checksums (`/node/<v22.x.y>/<file>`) from `nodejs.org/dist/v22.*`.

## Commands

```bash
pnpm --filter @alook/release-host typecheck
pnpm --filter @alook/release-host lint
pnpm --filter @alook/release-host knip
pnpm --filter @alook/release-host test
pnpm --filter @alook/release-host test:runtime
pnpm --filter @alook/release-host build
pnpm --filter @alook/release-host deploy
```
