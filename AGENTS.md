# Alook
Alook's main purpose is to make the cli agent always on, and give it an email address.

## Navigation
- `plans/`: dev plans (gitignored, local only)
- `src/shared`: shared types, Drizzle D1 schema (`src/shared/src/db/schema.ts`), queries (`src/shared/src/db/queries/`), validators
- `src/api`: Hono REST API Cloudflare Worker
- `src/web`: main Next.js app on Cloudflare Workers (D1 + R2); see `src/web/AGENTS.md` and `src/web/blog/AGENTS.md`
- `src/ws-do`: WebSocket & Durable Object worker
- `src/queue-worker`: background queue consumer Worker
- `src/email-worker`: inbound email Cloudflare Worker
- `src/page-host`: hosted Alook Page Worker
- `src/release-host`: daemon/app release manifest Worker
- `src/daemon`: agent runtime & daemon CLI; see `src/daemon/AGENTS.md`, `src/daemon/agent-driver/AGENTS.md`, `src/daemon/computer-driver/AGENTS.md`
- `src/app`: local app CLI (`@alook/app`)
- `src/desktop`: Tauri desktop/mobile app

## MUST
- Don't write comments unless they document specs or invariants: comments rot, code does not.
- Run `pnpm check` before delivery (`pnpm check:full` for the complete contract). Record actual selected and executed checks rather than claiming "all tests ran".
- Services must be STATELESS: persist durable state in D1/R2 or local disk, never in Worker memory.
- Scope queries before reading rows (user, owner, server, channel, resource key, or indexed time range) — never fetch unscoped data and filter ownership afterward.
- Full-site D1 scans are forbidden; verify index constraints on large tables and correlated subqueries (broad flags like `isBot` and trailing `LIMIT` do not bound scans). Use indexed cursors and bounded batches for maintenance. Enforced by `pnpm check:db-queries`.
- Never reset, revert, or stash others' git changes without explicit owner approval.

## Release — Unified Version Bump
Workspace packages in `pnpm-workspace.yaml` share one `YY.M.DDR` (UTC) version (e.g. `26.12.2501`, Jan 5 -> `26.1.501`; excluding `tests/utils` and standalone benchmark/video/release-host packages). Release via `pnpm bump`:
```bash
pnpm bump --notes-file release-notes.md           # auto-compute YY.M.DDR (UTC)
pnpm bump 26.12.2801 --notes-file release-notes.md # explicit version (v prefix optional)
pnpm bump --min-cli --notes-file release-notes.md # also bump MIN_CLI_VERSION in src/api/wrangler.toml
pnpm bump --desktop --notes-file release-notes.md # trigger desktop build
pnpm bump --mobile --notes-file release-notes.md  # trigger iOS TestFlight / Android build workflow
```
Review the `release: vYY.M.DDR` commit, then `git push origin main` (triggers full regression CI, auto-tag/GitHub Release, npm publish for `@alook/app` and `@alook/daemon`, and Cloudflare Git deployments).

## CI, Testing & QA
- `.github/workflows/ci.yml` and `scripts/ci/change-scope-manifest.json` own the canonical affected-check plan (see [CONTRIBUTING.md](CONTRIBUTING.md#ci-trigger-and-test-responsibilities)).
- Locally, run package scripts (`pnpm --filter @alook/web typecheck`, `pnpm --filter @alook/web build`, `pnpm --filter @alook/web build:blog`) instead of bare `pnpm --filter @alook/web exec tsc --noEmit` or bare `next build` so `withLocalCheckSlot` (`scripts/ci/runners/local-resource-guard.mjs`) is never bypassed.
- Browser E2E specs live in `src/web/src/test/e2e-ui/` (1 worker, 0 retries, zone-aware build-once). Do not add a new `.spec.ts` file per bugfix — prove logic/DOM regressions in fast Vitest suites, or fold genuine browser-boundary assertions into an existing domain spec.
- Hosted CI enforces a blocking `>=95%` changed-line patch-coverage gate via `report-changed-patch-coverage.mjs --min-pct 95` alongside test, instrumentation, report, and contract checks; Codecov (`codecov.yml`) statuses remain informational.
- Test at the lowest real boundary that proves the risk. Preserve distinct negative, concurrency, failure, auth, and cleanup cases. Never read source files as plain text to assert regex/substring matches in place of behavioral tests; static checks belong in AST contracts under `scripts/ci/contracts/`.
- When removing or merging tests, state the former risk, the remaining executable guard, and any coverage change.

## Plan-driven Development
Write a local markdown plan in `plans/` directly (do not use plan mode) before implementing requests, and check off completed items after coding. Include: `features`/`show case`, `designs overview`, `new deps`, `TODOS` (file list + `test cases` checklist), and `QA tests` (real routes/commands, confirming signals, assigned executor, and explicit unrun/out-of-scope evidence).

## Database — Cloudflare D1 (SQLite) + Drizzle ORM
- Schema lives in `src/shared/src/db/schema.ts` (and modular `*-schema.ts` files in `src/shared/src/db/`); shared queries live in `src/shared/src/db/queries/`.
- Prefer Drizzle ORM operators with schema column references (`eq`, `gt`, `isNull`, `count`, etc.) so table aliases stay safe.
- Use `sql` template literals with schema column refs only when SQLite/Drizzle has no ORM equivalent: atomic increments (``sql`${col} + 1` ``), upsert `excluded.*`, or literal constants required for SQLite partial-index matching (e.g., ``sql`${col} = 0` `` instead of a bound parameter).

## Enforced Architectural Guardrails
Core invariants are enforced statically in CI — keep code compliant rather than duplicating prose here:
- **Canonical Alook Refs**: Never emit raw DB IDs in refs/Markdown/URLs (`?msg=`) or drop `#seq`; format/parse via `@alook/shared` (`formatRef`, `parseFullMessageRef`). Enforced by `scripts/ci/contracts/canonical-ref-contract.test.ts` and `src/web/eslint.config.mjs`.
- **File Size & Formatting**: Production files `<= 1,000` lines and no same-line multi-statement packing. Enforced by `scripts/ci/contracts/file-line-limit-contract.test.ts`.
- **D1 Safety**: Bound dynamic `IN`/bind counts, use primary sessions for mutations, avoid deprecated columns, and keep soft-delete FKs safe. Enforced by `scripts/ci/contracts/d1-dynamic-bind-contract.test.ts`, `scripts/ci/contracts/d1-mutation-primary-session-contract.test.ts`, `scripts/ci/contracts/d1-deprecated-column-contract.test.ts`, and `scripts/ci/contracts/soft-delete-message-fk-contract.test.ts`.
- **Security & Privacy Boundaries**: `Hide My Bots` actor egress, local PII fail-closed proxy routes, scrubbed subprocess env, and safe `process.kill` guards. Enforced by `scripts/ci/contracts/actor-egress-contract.test.ts`, `scripts/ci/contracts/proxy-route-pii-contract.test.ts`, `scripts/ci/contracts/subprocess-env-hygiene-contract.test.ts`, and `scripts/ci/contracts/process-kill-safety-contract.test.ts`.
- **Exhaustive Enums**: Wire `assertNever` from `@alook/shared` in exhaustive status/outcome/routing switches so new union members fail `tsc` at compile time.
- **Doc Anti-Rot**: `AGENTS.md` size ratchets, path existence, and `pnpm` script names are enforced by `scripts/ci/contracts/agents-doc-contract.test.ts`.

## UI/UX
Read [DESIGN.md](DESIGN.md) and `src/web/AGENTS.md`.
