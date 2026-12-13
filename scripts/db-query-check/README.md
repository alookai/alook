# Backend query scan check

Architecture split:
- **`src/db-query-check/` (`@alook/db-query-check`)**: 100% generic SQLite / Cloudflare D1 + Drizzle VDBE query-safety engine, O(1) row-read / VM-step scaling probe, and Vitest capture / inventory / cache / runner harness with synthetic-schema self-tests (`pnpm --filter @alook/db-query-check test`).
- **`scripts/db-query-check/`**: thin Alook adapter (`config.mjs`, `run.mjs`, `vitest.config.mjs`), Alook's correlated-EXISTS ratchet (`correlated-exists-ratchet.json`), hot-path deterministic budgets (`budgets/`), and migrated-schema historical regression controls (`regressions/`).

Run `pnpm check:db-queries` after `pnpm install --frozen-lockfile`. This runs the library and Alook self-tests, then the existing Node backend test projects with SQL collection enabled. Full local runs remain subject to the owner's CPU constraint; pass the relevant test files for scoped local work and leave the broad run to CI.

```sh
pnpm --filter @alook/db-query-check test
pnpm check:db-queries community-bot.test.ts machine-plan-limits.integration.test.ts
pnpm check:db-queries --require-complete
pnpm check:db-queries --bench
```

`budgets/hot-path-budgets.test.ts` runs automatically inside `db-tool-integration` on every `pnpm check:db-queries` invocation, executing real production query functions against migrated SQLite (without `ANALYZE`/`STAT4`) and enforcing hardware-independent budgets (SQL count, zero-write no-op guards, dead-index absence, `EXPLAIN QUERY PLAN` index selection, and `N=20 vs N=200` O(1) row-read & VM-step scaling). Pass `--bench` to run the same production hot paths at 50k-row scale and write `.ci/db-query-check/bench.json`.

Before a complete backend run, build existing prerequisites with `pnpm --filter @alook/agent-driver build`, as CI does. Normal test commands do not enable instrumentation.

Before running tests, the checker verifies declared internal workspace links against the current checkout using `pnpm-workspace.yaml`. A link to another checkout fails with setup evidence in `failure.json`; install this worktree's dependencies before retrying. External pnpm package stores may be shared.

The command writes `.ci/db-query-check/report.json` and `report.md`. It exits nonzero for detected business table/index scans, unscoped searches, unratcheted correlated `EXISTS` in scans, SQL compilation errors, failed tests, or missing/empty capture. `--require-complete` also fails for uncovered query sites or unattributed observed SQL. Without that flag, a scan-free partial run says **observed-queries-passed-with-coverage-gaps**, not "all DB queries passed".

## What it checks

- **Source inventory & coverage**: TypeScript typechecker enumerates DB method calls across backend packages (`src/shared`, `src/web`, `src/web/auth`, `src/api`, `src/ws-do`, `src/email-worker`, `src/queue-worker`) while keeping raw/URL imports and optional chains safe.
- **VDBE bytecode & D1 parity**: Applies repository migrations to in-memory SQLite (`3.53.2`), inspects physical B-tree cursors, rejects full table/index scans, low-cardinality / literal-NULL prefix seeks, `OFFSET`, post-seek PK filters, Cartesian joins, STAT4 partial-index bind-peeking regressions, `IN (...) + IS NULL` planner traps, and correlated `EXISTS` inside unbounded scans.
- **Scaling probe**: Uses generic `TEMP VIEW` row-read counters with plan-parity verification plus `sqlite3 .stats` VM step counters to verify O(1) scaling independent of backlog size.
