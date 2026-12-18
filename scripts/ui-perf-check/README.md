# UI Performance Structural & Engine Check

`scripts/ui-perf-check/` is the thin Alook adapter built on top of the reusable, zero-Alook-coupling `@alook/ui-perf-check` library in [`src/ui-perf-check/`](../../src/ui-perf-check/package.json) (mirroring [`scripts/db-query-check/`](../db-query-check/README.md) and `src/db-query-check/`). Instead of fitting arbitrary post-hoc count or millisecond thresholds to the current branch, it enforces hardware-independent browser rendering engine complexity, CSSOM, and pipeline invariants with exact source or stack-frame attribution.

## Architecture

- **`src/ui-perf-check/` (`@alook/ui-perf-check`)**: reusable engine with zero Alook coupling and zero Playwright dependency (`typescript` runtime dep only):
  - `src/config.mjs`: `defineUiPerfCheckConfig(config)`
  - `src/analyzers/{css,source,surface-inventory,trace,runtime-invariants}.mjs`: generic CSS, TS/TSX AST, interactive surface auto-discovery, CDP trace/LoAF, and scaling/leak/geometry/boot analyzers
  - `src/harness/{cdp,report,runner}.mjs`: zero-Playwright injected CDP helpers, `schemaVersion: 1` report builder/Markdown renderer, and self-test/CLI runner
  - `test/*.test.mjs`: standalone unit test suite (`pnpm --filter @alook/ui-perf-check test`)
- **`scripts/ui-perf-check/`**: thin Alook adapter & split runtime probes (every file `<= 1,000` lines):
  - `lib.mjs` / `config.mjs` / `run.mjs` / `surface-inventory.mjs`: Alook selectors, manifest rules, boot budgets, and CLI entrypoint
  - `runtime-probe.mjs` + `probes/{dataset-seeder,shell-and-channel-probes,overlay-and-route-probes,docs-sheet-probe,work-threads-probe,work-threads-stream-probe}.mjs`: Alook Playwright/CDP runtime probes across all **24** declared surfaces
  - `surface-coverage-manifest.json`: AST interactive surface coverage manifest (`runtimeMapped`, `primitiveWrappers`, shrinking `legacyBacklog` capped at `47`)
  - `regressions/{alook-static-and-budgets,folder-and-profile-probes,runtime-probe,seed-cache}.test.mjs`: Alook-specific config, budget, and runtime probe regression tests

## Usage

```sh
# Static AST + CSS scan across 100% of src/web/src (runs in < 2s)
pnpm check:ui-perf

# Standalone generic library tests and lint
pnpm --filter @alook/ui-perf-check test
pnpm --filter @alook/ui-perf-check lint

# Full static + live Chrome CDP Trace + scaling + leak probe against a local production build
pnpm check:ui-perf --runtime --web-url http://localhost:3160

# CI entry point (boots prebuilt production OpenNext stack via ALOOK_E2E_PREBUILT=1)
pnpm --filter @alook/web perf:ui:ci
```

The runner first executes all discovered self-tests (`src/ui-perf-check/test/*.test.mjs` and `scripts/ui-perf-check/regressions/*.test.mjs`), then runs static and optional runtime analysis and writes `.ci/ui-perf-check/report.json` and `.ci/ui-perf-check/report.md`.

## Declared Runtime Surfaces (24)

`community_shell_cssom`, `channel_message_list`, `channel_switch`, `message_click`, `message_hover`, `composer_typing`, `message_scroll`, `thread_split_panel`, `inbox_popover`, `settings_modal`, `quick_switcher`, `offline_machine_alert`, `server_rail_folder_toggle`, `server_switch`, `dm_switch`, `window_resize`, `sidebar_drag_resize`, `forum_channel`, `docs_sheet`, `member_sidebar`, `member_profile_card`, `home_module_routes`, `work_threads`, `mobile_viewport`.

## What it checks

### 1. Static CSS & TypeScript AST analysis (`100%` of production files under `src/web/src`, blocking errors)
- **`css-root-has-selector`**: `:has()` anchored on `html`, `body`, `:root`, `*`, `[data-community-shell]`, `[data-community-startup-frame]`, or bare top-level `:has(`.
- **`css-broad-group-has-selector`**: unscoped `.group:has(...)` selectors.
- **`css-multi-has-exclusion`**: chained `:not(:has(...), :has(...))` exclusion lists.
- **`css-hot-list-has-selector`**: descendant `:has()` inside hot virtualized message rows (`[data-message-list-content]`, `[data-index]`, `[data-community-message-body]`, `[data-streamdown=...]`).
- **`css-transition-all` / `ts-transition-all-class`**: `transition: all`, implicit-`all` CSS shorthands, and Tailwind `transition-all` utilities that animate every layout and paint property instead of explicit GPU-composited `transform`/`opacity`/`colors`.
- **`css-non-composited-transition-property` / `ts-non-composited-transition-class` (+ stale-allowlist ratchets)**: explicit non-composited layout/paint CSS `transition` / `transition-property` declarations, Tailwind `transition-[...]` / `[transition:...]` utilities, and inline JSX `style={{ transition / transitionProperty }}` (e.g., `height`, `width`, `grid-template-rows`, `padding*`, `inset*`, `filter`, `backdrop-filter`, `box-shadow`), guarded by strict shrinking multiset allowlists in `scripts/ui-perf-check/config.mjs`.
- **`ts-global-subtree-mutation-observer` / `ts-root-style-mutation-observer` / `ts-sync-style-read-in-root-observer`**: global `MutationObserver` on `document`, `document.body`, or `document.documentElement` with `subtree: true` or `style` attribute watching, or synchronous `getComputedStyle()` directly inside a root observer callback (`ThemeColorSync` regression class).
- **`ts-sync-layout-read-in-resize-callback` / `ts-root-css-var-in-resize-callback`**: synchronous `getBoundingClientRect()` / `getComputedStyle()` reads or inherited `--*` `style.setProperty(...)` writes on shell/document root containers inside JSX `onResize` handler chains or high-frequency drag listeners.
- **`ts-uncovered-interactive-surface` / `ts-legacy-surface-backlog-growth` / `ts-primitive-wrapper-growth` / `ts-stale-surface-manifest-entry` / `ts-invalid-surface-probe-mapping`**: TypeScript AST auto-discovery across `src/web/src/components/community/**`, `src/web/src/app/**`, and `src/web/src/lib/community/navigation/community-route.ts` enumerates every `Dialog`/`AlertDialog`/`Drawer`/`Popover`/`Sheet`/`SwipePopup` surface and every `/c` route entry.

### 2. Runtime Chrome CDP Engine Proof (`--runtime`)
- **Blocking hardware-independent invariants (errors)**:
  - **`runtime-cssom-root-has` / `runtime-cssom-leaked-container-query`**: inspects live `document.styleSheets` on `/c` for compiled root `:has()` rules and unrelated-route `@container` queries.
  - **`runtime-community-initial-js-budget` / `runtime-community-boot-api-*`**: inspects live `/_next/static/chunks/*.js` and `/api/community/*` + `/api/work/*` requests on authenticated `/c` boot against chunk, size, fan-out, duplicate, and forbidden-fetch budgets.
  - **`runtime-mapped-surface-not-exercised`**: verifies every `runtimeMapped` AST surface's bound CDP probe actually executed (`perf:ui:ci` enforces `--require-complete` across all 24 declared surfaces).
  - **`runtime-unbounded-list-scaling`**: compares mounted DOM nodes and rows across small vs large lists to prove `O(1)` viewport-bounded virtualization vs `O(N)` linear DOM growth.
  - **`runtime-navigation-dom-leak` / `runtime-navigation-listener-leak` / `runtime-navigation-dom-ceiling` / `runtime-navigation-listener-ceiling`**: runs `K = 4` identical navigation/toggle cycles after warmup with `HeapProfiler.collectGarbage` + CDP `Performance.getMetrics` (`Nodes`, `JSEventListeners`) and flags strictly monotonic growth as well as steady-state DOM (`≤ 6,000` Nodes) and listener (`≤ 2,200` Listeners) ceiling breaches.
  - **`runtime-resize-sidebar-bounce` / `runtime-resize-shell-drift` / `runtime-resize-userbar-desync` / `runtime-layout-shift`**: enforces `≤ 1px` sidebar bounce, shell top drift, and `UserBar` alignment across desktop width resizes, plus `CLS ≤ 0.01`.
  - **`runtime-sidebar-drag-stuck` / `runtime-sidebar-drag-userbar-desync`**: verifies off-center `±3px` sidebar handle drags move `≥ 20px` and keep `UserBar` aligned within `≤ 1px` during drag and after channel switches.
  - **`runtime-docs-open-budget` / `runtime-docs-cover-fetch` / `runtime-docs-read-iframe` / `runtime-docs-read-tiptap-leak` / `runtime-docs-read-micromark-leak`**: enforces 50KB Doc open latency `≤ 260ms` and Read-mode isolation (`0 /cover`, `0 iframe`, `0` Tiptap, `0` micromark).
  - **`runtime-style-recalc-blast-radius` / `runtime-layout-blast-radius` / `runtime-forced-synchronous-layout` / `runtime-forced-reflow-loop` / `runtime-forced-layout-total-budget` / `runtime-timer-fire-storm`**: catches full-document style/layout storms (`< 25%` for O(1) interactions & overlay toggles; `< 50%` for split/mobile transitions), repeated forced synchronous reflow loops (`>= 6x` across 22 scenarios), cross-frame total forced layout duration (`> 42ms` warn, `> 46ms` error with 3-sample median confirmation), and timer storms.
  - **`runtime-loaf-forced-layout-stall` (`50–55ms` warning, `> 55ms` error)** and **`runtime-loaf-inp-breach` (`200–220ms` general; `136–150ms` for warm navigation switches)**: +10% shared-runner jitter buffer warning band with automatic 3-sample median confirmation above ceiling.

## Outcomes & Limits

- `failed`: one or more error hazards or runtime page errors were detected.
- `observed-surfaces-passed-with-coverage-gaps`: zero error hazards on observed files/surfaces, but some declared surfaces were not exercised (listed explicitly under `uncoveredSurfaces`).
- `passed`: zero error hazards and 100% of declared surfaces exercised.
- Runtime traces cover Chromium Blink; WebKit/Safari engine differences are not certified by this check.
