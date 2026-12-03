# Alook UI Performance Benchmark (`perf:ui`)

Deterministic, zero-network-wait **production build** UI interaction benchmark for `/c`, built on Playwright + Chrome DevTools Protocol (`Performance.getMetrics`, `LongAnimationFrame`, `Emulation.setCPUThrottlingRate`).

## What It Covers (12 Scenarios)

All runs execute against a real production Next.js server (`pnpm --filter @alook/web build:next` + `next start`, never `next dev`) with a seeded multi-author dataset (2 servers × 8 channels, 60 rich markdown/code messages per dense channel, 50 messages per DM, 15 messages per side thread, 3 alternating authors):

1. **CSSOM & DOM Health**: active `:has()` rules, `@container` rules, total CSS rules, live DOM node count.
2. **Warm Channel Switch** (`ch1 ↔ ch2`): post-paint latency (`toPaintMs` p50/p95), `TaskDuration`, `RecalcStyle`, `Layout`, `ScriptDuration`, `LoAF`.
3. **Warm Server Switch** (`Server A ↔ Server B`): latency + DOM growth delta (leak detector).
4. **Warm DM Switch** (`DM 1 ↔ DM 2`).
5. **Message Click**: real browser pointer clicks on message rows (`:hover` / `:focus-visible` / observer overhead).
6. **Message Hover Sweep**: rapid mouse traversal across 10 visible message rows.
7. **Composer Typing**: 30 keystrokes into `[data-testid="community-composer-input"]` on a dense channel.
8. **Message List Scroll**: 12 scroll steps up and down (`frame` p50, `Task/step`, `droppedFrames`).
9. **Thread Split Panel Open & Close**: opening/closing a 15-message side thread drawer.
10. **Inbox Popover Open & Close**: opening/closing the floating Inbox popover.
11. **Settings Modal Open & Close**: opening/closing User Settings over a dense channel.
12. **Window Width Resize Sweep** (`1400 → 1200 → 1000 → 1150 → 1400`): `Task/step`, `estFPS`, `RecalcStyle`, `Layout`, `sidebarBounceMaxPx`, `userBarDesyncMaxPx`, `shellTopDriftPx`.

## Quick Start

1. Build and start an isolated local production stack (with `ws-do`, `queue-worker`, and `next start` on `http://127.0.0.1:3150`; set `NODE_ENV=development` in `.dev.vars` so Better Auth allows local email/password seeding while `next start` serves the production client bundle).
2. Run a baseline capture with structural budget verification:

```bash
pnpm --filter @alook/web perf:ui \
  --url http://127.0.0.1:3150 \
  --label "main" \
  --runs 5 \
  --out /tmp/ui-perf-main.json \
  --check-budgets
```

3. Optional 4× CPU slowdown profile (DevTools / Lighthouse standard for exposing subtle regressions):

```bash
pnpm --filter @alook/web perf:ui \
  --url http://127.0.0.1:3150 \
  --label "main-4x" \
  --cpu-throttle 4 \
  --runs 3 \
  --out /tmp/ui-perf-main-4x.json
```

4. Compare `main` vs candidate PR (exits non-zero if any gated metric regresses more than `15%`):

```bash
pnpm --filter @alook/web perf:ui \
  --compare /tmp/ui-perf-main.json /tmp/ui-perf-pr.json \
  --max-regression-pct 15
```

## Two-Layer Regression Prevention

- **Layer 1 — Structural Ratchet (`ui-perf-budgets.json`, `--check-budgets`)**: Hardware-independent metrics (`errors`, `:has()` rule ceiling, `@container` rule ceiling, DOM node ceiling, server-switch DOM growth, sidebar resize bounce, shell top drift). Zero CPU-noise flake; tighten ceilings in `ui-perf-budgets.json` after each perf PR merges.
- **Layer 2 — Same-Machine A/B Diff (`--compare ... --max-regression-pct 15`)**: Compare `main` vs PR back-to-back on the same host and fail on regressions above 15%.
