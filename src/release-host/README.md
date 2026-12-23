# `@alook/release-host`

Read-only Cloudflare Worker (`alook-release-host`) serving `releases.alook.ai` backed by the `alook-releases` R2 bucket.

## Responsibilities

- Serve signed daemon release channel manifests (`/daemon/manifest.json`, `/daemon/manifest.json.minisig`, `/daemon/manifest-prerelease.json`, `/daemon/manifest-prerelease.json.minisig`) refreshed atomically as manifest/signature pairs from `alookai/alook` GitHub Releases (`daemon-v*`) with stale-R2 fallback.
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
