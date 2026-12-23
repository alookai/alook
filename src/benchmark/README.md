# Staging load, route-switch, and scroll benchmarks

A manual tool in the pnpm workspace (`@alook/benchmark`) for measuring real end-to-end user journeys and staging load against a running application. It reuses shared protocol constants from `@alook/shared/community-contract` and keeps its scenarios out of product CI jobs.

## Staging load testing

The self-contained load runner targets `https://staging.alook.ai` (or local loopback for control tests) and hard-refuses production `alook.ai`. It supports two authentication modes (`--auth-mode auto|static-session|email-password`):

- **`static-session` (staging, auto-selected when `LOADTEST_SESSION_SEED` and `STAGING_BETTER_AUTH_SECRET` are set)**: derives deterministic per-user session tokens, signs Better Auth cookies, and verifies `/api/auth/get-session`.
- **Local one-time D1 seed (`seed-loadtest --seed-d1`)**: executes idempotent SQL strictly against `alook-app-staging` via `wrangler d1 execute alook-app-staging --remote`, deletes the temp SQL file, and runs HTTP server/channel/member seeding.
- **`email-password` (local dev)**: uses `LOADTEST_PASSWORD` against `/api/auth/sign-in/email` and `/api/auth/sign-up/email`.

No cookies, passwords, session seeds, or auth secrets are ever written to disk.

```sh
pnpm install --frozen-lockfile --filter @alook/benchmark...
pnpm --filter @alook/benchmark exec playwright install chromium

# One-time local seed of staging D1 users/sessions + server/channel/members
LOADTEST_SESSION_SEED="..." STAGING_BETTER_AUTH_SECRET="..." \
  pnpm --filter @alook/benchmark exec tsx src/cli.mjs seed-loadtest --auth-mode static-session --seed-d1 \
  --wrangler-config ../web/wrangler.toml --base-url https://staging.alook.ai --users 300

# Run the default 300-user channel broadcast scenario (298 WS subscribers + 2 Playwright probes)
LOADTEST_SESSION_SEED="..." STAGING_BETTER_AUTH_SECRET="..." \
  pnpm --filter @alook/benchmark exec tsx src/cli.mjs load --auth-mode static-session --scenario channel-broadcast-300 \
  --base-url https://staging.alook.ai --users 300 --duration-sec 60 --rate-per-sec 1 --browser-probes 2 \
  --out-dir artifacts/staging-300
```

In GitHub Actions, run `.github/workflows/staging-loadtest.yml` via `workflow_dispatch`.

## High-cardinality frontend route-switch benchmark

Measures **Cold**, **Warm**, and **Warm Reload** (`page.reload()` with IDB + Service Worker) transitions across all 6 community surfaces (`server`, `text`, `forum`, `post`, `dm`, `thread`) under high cardinality with realistic unread offsets and rich message archetypes (code blocks, inline HTML snippets, embed cards, interactive decision cards).

- **Isolated identity & prefix**: uses strictly `lt_scale_*` IDs and a dedicated static-session HMAC domain.
- **Hard DB & host guards**: `--target staging` requires remote `alook-app-staging`, hard-refuses production `alook-app`, and tears down exclusively via SQLite `GLOB 'lt_scale_*'`.
- **Profiles & gates**: supports `--mobile` (`390x844`, `DPR=2`, touch, 4x CPU throttle, Fast-4G/Slow-4G network emulation), `--warm-reload-samples`, and `--enforce-budget` (non-zero exit when Click->Interactive, LoAF, or duplicate-request budgets fail).
- **Metrics (`report.json` + `summary.md`)**: P50/P95 **API/D1 TTFB**, **Click->Paint** (gated on non-busy, non-skeleton visible content), **INP**, **LoAF**, **Click->Interactive**, **API/RSC request & duplicate counts**, **sequential waterfall**, **D1 `rows_read`**, and **JS Heap & DOM Node Count**.

```sh
# 1. One-time local seed against staging D1 (never run in GitHub Actions)
LOADTEST_SESSION_SEED="..." STAGING_BETTER_AUTH_SECRET="..." \
  pnpm --filter @alook/benchmark exec tsx src/cli.mjs seed-route-bench --target staging --scale full

# 2. Run benchmark against staging (or via .github/workflows/staging-route-benchmark.yml)
LOADTEST_SESSION_SEED="..." STAGING_BETTER_AUTH_SECRET="..." \
  pnpm --filter @alook/benchmark exec tsx src/cli.mjs route-bench \
    --base-url https://staging.alook.ai --scale full --warm-reload-samples 2 --enforce-budget \
    --out-dir artifacts/route-bench-staging

# 3. Clean teardown of all lt_scale_* rows (with 0-row verification)
pnpm --filter @alook/benchmark exec tsx src/cli.mjs teardown-route-bench --target staging
```

## Staging history-scroll benchmark

Measures counterbalanced **Control vs Live Arrivals** scrolling across rich history (markdown, code, inline HTML snippets, embeds, reactions, interactive decision cards) with UX oracles for **frame cadence**, **LoAF**, **blanking frames (`blankFrameCount`)**, **iframe remounts (`iframeRemountCount`)**, and optional **pagination scroll-jump (`maxScrollJumpPx <= 8px`)**.

- Supports `--mobile` (`390x844`, `DPR=2`, touch swipe gestures, 4x CPU throttle), `--test-pagination`, `--require-ticker` (opt-in WAAPI hard-fail), and `--enforce-budget`.
- Run via `seed-scroll-bench` / `scroll-bench` / `teardown-scroll-bench` or `.github/workflows/staging-scroll-benchmark.yml`.
