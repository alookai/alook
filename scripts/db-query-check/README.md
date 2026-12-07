# Backend query scan check

Run `pnpm check:db-queries` after `pnpm install --frozen-lockfile`. This runs the checker’s own tests, then the existing Node backend test projects with SQL collection enabled. It uses one worker and no production connection. The CI job runs the same command and keeps its reports on failure. Full local runs remain subject to the owner's CPU constraint; pass the relevant test files for scoped local work and leave the broad run to CI.

```sh
pnpm check:db-queries community-bot.test.ts machine-plan-limits.integration.test.ts
pnpm check:db-queries --require-complete
pnpm check:db-queries --bench
```

`hot-path-budgets.test.ts` runs automatically inside `db-tool-integration` on every `pnpm check:db-queries` invocation, executing real production query functions against migrated SQLite (without `ANALYZE`/`STAT4`) and enforcing hardware-independent budgets (SQL count, zero-write no-op guards, dead-index absence, and `EXPLAIN QUERY PLAN` index selection). Pass `--bench` to run the same production hot paths at 50k-row scale and write `.ci/db-query-check/bench.json`.

Before a complete backend run, build existing prerequisites with `pnpm --filter @alook/agent-driver build`, as CI does. Normal test commands do not enable instrumentation.

Before running tests, the checker verifies declared internal workspace links against the current checkout using the existing workspace manifest. A link to another checkout fails with setup evidence in `failure.json`; install this worktree's dependencies before retrying. External pnpm package stores may be shared. Successful reports retain internal link receipts. This prevents an inventory from one checkout being presented alongside execution of another checkout's shared queries.

The command writes `.ci/db-query-check/report.json` and `report.md`. It exits nonzero for detected business table/index scans, SQL compilation errors, failed tests, or missing/empty capture. `--require-complete` also fails for uncovered query sites or unattributed observed SQL. Without that flag, a scan-free partial run says **observed-queries-passed-with-coverage-gaps**, not “all DB queries passed”. The JSON includes every discovered site, actual observed SQL shapes, bind types, query plans, source/migration/checker hashes, SQLite version, and uncovered sites.

## What it checks

The TypeScript checker enumerates DB method calls across shared, Web, Auth, WS, email/queue workers, daemon and app sources, excluding tests and generated files. DB declaration types distinguish ORM calls from Array/Map operations; unresolved supported-method receivers remain explicit candidates; receiver variable names do not determine inclusion. Retired code stays in this inventory. An unexecuted or unresolved source path is not certified safe.

Test-only Vite instrumentation attaches a construction-site identity to real Drizzle builders. Only that exact identity can mark a source site observed; stack file/line ranges are diagnostic and cannot certify a neighboring branch. It does not eagerly compile SQL or evaluate generated defaults twice. Native better-sqlite3 and node:sqlite statement methods capture actual bound SQL when tests execute it, including raw D1 adapters backed by these drivers. Queries seen only by mocks, remote Worker processes, untested branches and unmatched deferred execution remain gaps. Third-party generated SQL is analyzed when reached; source enumeration cannot list a library's unseen dynamic queries.

Raw and URL imports are data modules, so source offsets are not applied to their exported strings. Optional construction chains are left unchanged to preserve short-circuit behavior; their inventory entries stay explicitly unverified. Any native SQL they execute is still collected and analyzed, without inventing exact source coverage.

Test-built SQL injected into product calls has a separate provenance inventory. It requires a formally typed test construction and an exact match to literal prepared SQL or the actual ORM compiler output; no extra compilation or default evaluation is added. An adapter that receives a SQL variable proves no test origin. Product construction identity takes precedence through test adapters. Proven injections appear in `testStatements` and never count as product coverage. Unknown origins remain `unverified-origin`: scans and compilation failures still fail the gate, but the report does not claim a proved product defect. A run containing only test injections fails for lack of product capture. There is no per-query, table or test-file exception list.

The checker applies repository migrations to a separate in-memory SQLite and compiles the captured SQL with its real parameters. It does not execute product writes in that analysis database. Parameters stay in a private temporary directory during collection and are removed afterward; uploaded reports retain binding types and normalized SQL without literal values.

[Cloudflare recommends EXPLAIN QUERY PLAN to verify index use](https://developers.cloudflare.com/d1/best-practices/use-indexes/). The checker retains that plan, then resolves physical B-tree cursors to schema root pages using EXPLAIN bytecode. It detects full table and full index iteration, count shortcuts and unqualified Clear deletion without guessing table aliases. JSON virtual inputs and ephemeral/CTE cursors are different from persisted tables.

## Conditions and limits

- SEARCH is also checked: an index constrained only by broad flags such as isBot on user-owned data does not prove business scope. The ownership relation follows schema foreign keys to user. A positive row limit is accepted for such an index stream only when bytecode proves that every visited row reaches output and decrements that limit; a residual filter that can skip output prevents that proof. The checker still rejects physical full SCANs.
- A recognized constant guard that halts before any database access, including `WHERE 1=0`, is recorded as proof that the displayed SCAN is not executed.
- FK scans remain part of actual parent-write analysis. An immediate counter known to start at zero may skip its guarded block; a prior possible increment, a trigger that can increment counters, or pending deferred work prevents that assumption. Plain single-row INSERT parent checks can also use actual indexed fixture parent lookups; no value is written to reports. Read-only triggers do not invent a counter increment. Native transaction/defer context is retained for analysis. Parent DELETE and key UPDATE are not exempt.
- Additional schema-wide FK lookup probes are an audit of potential work, including retired tables. They are listed separately and do not claim that an actual parent operation executed them. They do not alone fail the observed-operation gate or justify adding structures to retired features.
- Unrecognized conditions remain conservative potential hazards. There is no SCAN allowlist, WHERE/LIMIT shortcut, source-query success baseline or automatic retry.
- Local plans are structural evidence, not production D1 latency or row counts. Captured bindings and branches are finite examples, not exhaustive input coverage.
- [SQLite documents that EXPLAIN internals can change](https://www.sqlite.org/opcode.html). The checker validates SQLite 3.53.2, the locked better-sqlite3 build. Another version fails explicitly until compatibility and the real before/after cases are validated.

The checker tests scan rules with synthetic schemas. Business SQL always comes from the checked-out production source. Historical regressions are replayed from the original production checkout with matching migrations. The tooling also invokes the real message, forum, channel and server deletion functions so a broad SEARCH guard is not hidden behind a mocked DB. The checker does not replace those permission, atomicity or race assertions.

## Source-generated plans

The inventory uses each backend package's TypeScript configuration. The checker can analyze fixed D1 reads with literal bindings and supported Drizzle read expressions directly from the current source. Drizzle uses the schema from `createDb` and its regular `.toSQL()` compiler. The compile-only adapter rejects database execution. The supported subset allows schema columns, inline object projections, simple predicates and bounded enumeration of finite parameter shapes. Source extraction leaves named object projections, unsupported calls, query chains returned for composition, writes and data-dependent or transaction-dependent branches to runtime evidence. Use the complete command or include `native-queries.test.ts` to run Drizzle source compilation with a filtered command. Uncompiled source candidates remain explicit.

The report lists total query positions, the deduplicated union of source and runtime coverage, coverage percentage and remaining positions. Source and runtime SQL forms are counted separately at positions with multiple forms. A covered position has a plan; it can still have a risk and may have additional dynamic forms. Child origins are recorded when Drizzle actually compiles their SQL fragments inside the final statement; constructing an unused child never covers it.
