# UI Performance Structural & Engine Check

`scripts/ui-perf-check/` is a first-principles UI performance checker modeled on [`scripts/db-query-check/`](../db-query-check/README.md). Instead of fitting arbitrary post-hoc count or millisecond thresholds to the current branch, it enforces hardware-independent browser rendering engine complexity, CSSOM, and pipeline invariants with exact source or stack-frame attribution.

## Usage

```sh
# Static AST + CSS scan across 100% of src/web/src (runs in < 2s)
pnpm check:ui-perf

# Full static + live Chrome CDP Trace + scaling + leak probe against a local production build
pnpm check:ui-perf --runtime --web-url http://localhost:3160

# CI entry point (boots prebuilt production OpenNext stack via ALOOK_E2E_PREBUILT=1)
pnpm --filter @alook/web perf:ui:ci
```

The runner first executes its own synthetic self-tests (`*.test.mjs`) to prove every rule still catches injected defects, then runs static and optional runtime analysis and writes `.ci/ui-perf-check/report.json` and `.ci/ui-perf-check/report.md`.

## What it checks

### 1. Static CSS & TypeScript AST analysis (`100%` of production files under `src/web/src`, blocking errors)
- **`css-root-has-selector`**: `:has()` anchored on `html`, `body`, `:root`, `*`, `[data-community-shell]`, `[data-community-startup-frame]`, or bare top-level `:has(`.
- **`css-broad-group-has-selector`**: unscoped `.group:has(...)` selectors.
- **`css-multi-has-exclusion`**: chained `:not(:has(...), :has(...))` exclusion lists.
- **`css-hot-list-has-selector`**: descendant `:has()` inside hot virtualized message rows (`[data-message-list-content]`, `[data-index]`, `[data-community-message-body]`, `[data-streamdown=...]`).
- **`css-transition-all` / `ts-transition-all-class`**: `transition: all`, implicit-`all` CSS shorthands, and Tailwind `transition-all` utilities that animate every layout and paint property instead of explicit GPU-composited `transform`/`opacity`/`colors`.
- **`ts-global-subtree-mutation-observer` / `ts-root-style-mutation-observer` / `ts-sync-style-read-in-root-observer`**: global `MutationObserver` on `document`, `document.body`, or `document.documentElement` with `subtree: true` or `style` attribute watching, or synchronous `getComputedStyle()` directly inside a root observer callback (`ThemeColorSync` regression class). Uses the TypeScript AST so comments, tests, and raw iframe HTML string templates do not false-positive.
- **`ts-sync-layout-read-in-resize-callback` / `ts-root-css-var-in-resize-callback`**: synchronous `getBoundingClientRect()` / `getComputedStyle()` reads or inherited `--*` `style.setProperty(...)` writes on shell/document root containers inside JSX `onResize` handler chains.
- **`ts-uncovered-interactive-surface` / `ts-legacy-surface-backlog-growth` / `ts-primitive-wrapper-growth` / `ts-stale-surface-manifest-entry` / `ts-invalid-surface-probe-mapping`**: TypeScript AST auto-discovery across `src/web/src/components/community/**`, `src/web/src/app/**`, and `src/web/src/lib/community/navigation/community-route.ts` (`surface-inventory.mjs`) enumerates every `Dialog`/`AlertDialog`/`Drawer`/`Popover`/`Sheet`/`SwipePopup` surface and every `/c` route entry. Any new surface not mapped to an executed runtime CDP probe in `surface-coverage-manifest.json` immediately fails both `@alook/web#test:contracts` (`CI Gate`) and `perf:ui:ci` (`UI Performance Budget`).

### 2. Runtime Chrome CDP Engine Proof (`--runtime`)
- **Blocking hardware-independent invariants (errors)**:
  - **`runtime-cssom-root-has` / `runtime-cssom-leaked-container-query`**: inspects live `document.styleSheets` on `/c` for compiled root `:has()` rules and unrelated-route `@container` queries.
  - **`runtime-community-initial-js-budget`**: inspects live `/_next/static/chunks/*.js` resources loaded on authenticated `/c` boot against chunk-count, decoded-size, and single-chunk ceilings (complementing build-time `pnpm --filter @alook/web verify:community-budget` in `build-web.ts`).
  - **`runtime-mapped-surface-not-exercised`**: verifies every `runtimeMapped` AST surface's bound CDP probe actually executed (`perf:ui:ci` enforces `--require-complete` across all 18 declared surfaces, including `home_module_routes`).
  - **`runtime-unbounded-list-scaling`**: compares mounted DOM nodes and message rows between a viewport-filling channel (`N₁ = 25`) and a larger channel (`N₂ = 50`) to prove `O(1)` viewport-bounded virtualization vs `O(N)` linear DOM growth without any hardcoded DOM count limit.
  - **`runtime-navigation-dom-leak` / `runtime-navigation-listener-leak`**: runs `K = 4` identical navigation/toggle cycles after warmup with `HeapProfiler.collectGarbage` + CDP `Performance.getMetrics` (`Nodes`, `JSEventListeners`) and flags strictly monotonic unbounded growth.
  - **`runtime-resize-sidebar-bounce` / `runtime-resize-shell-drift` / `runtime-resize-userbar-desync` / `runtime-layout-shift`**: enforces `≤ 1px` sidebar bounce, shell top drift, and `UserBar` alignment across desktop width resizes, plus `CLS ≤ 0.01` with offending DOM node attribution.
  - **`runtime-sidebar-drag-stuck` / `runtime-sidebar-drag-userbar-desync`** (`sidebar_drag_resize` surface): toggles Inbox, drags the sidebar resize handle from off-center `±3px` hit-zone offsets, and switches channels post-drag to enforce real sidebar movement (`≥ 20px`) and `≤ 1px` `UserBar`/sidebar alignment during drag and after re-render.
  - **`runtime-docs-open-budget` / `runtime-docs-cover-fetch` / `runtime-docs-read-iframe` / `runtime-docs-read-tiptap-leak` / `runtime-docs-read-micromark-leak`** (`docs_sheet` surface): opens a seeded 50KB `type: "docs"` card in `design-review` and enforces `≤ 500ms` click-to-paint latency alongside Read-mode isolation (`0 /cover` requests, `0 iframe` mounts, `0` Tiptap/`ProseMirror` chunks, and `0` `micromark`/`remark-parse` chunks).
  - **`runtime-style-recalc-blast-radius` / `runtime-layout-blast-radius` / `runtime-forced-synchronous-layout`**: checks Blink `UpdateLayoutTree.args.elementCount` and `Layout.args.beginData.dirtyObjects` during `O(1)` local interactions (`message_hover_sweep`, `message_click`, `composer_typing`, `sidebar_drag_resize`) to catch full-document style/layout invalidation storms and JS-forced full-tree reflows (the UI equivalent of a SQL full-table `SCAN`).
  - **`runtime-forced-reflow-loop` / `runtime-timer-fire-storm`**: flags per-call-site forced synchronous layout loops (`≥ 6` hits in one switch trace) and `TimerFire` scheduling storms (`> 100` timers across a 2-switch window).
  - **`runtime-loaf-forced-layout-stall` (`50–55ms` warning, `> 55ms` error)** and **`runtime-loaf-inp-breach` (`200–220ms` warning, `> 220ms` error)**: pure wall-clock LoAF budgets carry a +10% shared-runner jitter buffer band above the W3C Long Task (`50ms`) and Google Web Vitals INP (`200ms`) baselines. Values inside the +10% band emit visible `[WARNING]` hazards with exact script `invoker`, `sourceFunctionName`, `sourceURL`, and `forcedStyleAndLayoutDuration` attribution without blocking unrelated PRs; values exceeding the +10% ceiling automatically re-run that single scenario twice more (median of 3) and hard-fail as errors if sustained. All deterministic count, geometry, leak, bundle, API, and Docs isolation gates keep zero tolerance.
- **Additional diagnostic telemetry**:
  - Deduplicated **Top Forced Synchronous Layout Call Sites** and `TimerFire` counts printed in `report.md`.

## Outcomes & Limits

- `failed`: one or more error hazards or runtime page errors were detected.
- `observed-surfaces-passed-with-coverage-gaps`: zero error hazards on observed files/surfaces, but some declared surfaces were not exercised (listed explicitly under `uncoveredSurfaces`).
- `passed`: zero error hazards and 100% of declared surfaces exercised.
- Runtime traces cover Chromium Blink; WebKit/Safari engine differences are not certified by this check.
