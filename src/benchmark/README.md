# Browser and staging load benchmark

A manual tool in the pnpm workspace (`@alook/benchmark`) for measuring real user operations and staging load against an already running application. It reuses shared protocol constants from `@alook/shared/community-contract` and keeps its scenarios out of product CI jobs.

The first journey uses a 100-member top-level text channel and two real user pages in one Chromium instance. The sender types and presses Enter; both pages must show the same message in the viewport. API-only measurements are available as supporting protocol calibration, not as the user-operation result.

## Install and run

```sh
pnpm install --frozen-lockfile --filter @alook/benchmark...
pnpm --filter @alook/benchmark exec playwright install chromium
cp src/benchmark/example.config.json src/benchmark/run.local.json
pnpm --filter @alook/benchmark exec tsx src/cli.mjs run run.local.json
```

Record the exact product SHA and environment/build description in the config. The browser's WS endpoint comes from the real application's configuration; `wsUrl` is used only by protocol calibration. Disable the product's mock network when building the target. The target requires its ordinary migrations, local bindings and authentication configuration.

Supply a dedicated credential fixture, never commit or upload it:

```json
{
  "serverId": "dedicated-server-id",
  "channelId": "dedicated-channel-id",
  "accounts": [
    { "userId": "sender-id", "cookie": "AUTHENTICATION_COOKIES" },
    { "userId": "receiver-id", "cookie": "AUTHENTICATION_COOKIES" }
  ]
}
```

Use authenticated accounts with onboarding already handled. Export authentication cookies, not one-time signup markers that restart onboarding on every fresh context. The first account sends and the second receives. Membership APIs verify exactly `expectedMembers` visible members and access for both measured users; 100 members does not mean 100 online browser pages.

For fresh local fixtures, `accounts LOCAL_URL FIXTURE [COUNT]` calls the public signup API with `BENCHMARK_PASSWORD` from the environment. It saves credentials with mode 0600 and omits the one-time signup marker. `setup CONFIG` creates a server/channel and joins all accounts through public APIs. These preparations are outside timing and are not product performance measurements. Existing server/channel references are never overwritten; test data is not automatically deleted.

The browser driver navigates to the configured public route, waits for the actual page WS authentication and composer, and uses the visible scroll-to-present control until the page reaches the latest messages. It fills the composer before timing. It never calls product stores, mutation functions or internal UI helpers. Selectors, route templates and `submitAction: "enter" | "click"` can be supplied through `scenario`; defaults describe Alook's public DOM. Desktop Alook uses Enter by default.

## Add a case

`case` selects a factory in `src/cases/index.mjs`; the default is `channel-message-send`. Add one module and one registry entry. The common browser loop and report do not contain message selectors, WS event names, nonce decoding, participant-count assumptions or business success conditions. `http-counter-control` is a synthetic tool control, not additional Alook product coverage.

A factory receives the loaded config and returns this contract:

| Hook/field | Responsibility |
|---|---|
| `id`, `version`, `options`, `metrics` | Public case identity and configuration; each metric declares `label`, `unit`, `successOnly`. |
| `prepare({config})` | Validate case-specific settings; return sanitized public `fixture`, `participants: [{name,path,cookie?}]`, and `workloads: [{id,label,params}]`. Credentials belong only in participants, never the public fixture. |
| `setupPage({page,context,connection,participant,role,fixture,config})` | Prepare the visible page and install its observer before measurement. |
| `prepareSample({config,fixture,pages,workload,id})` | Prepare input outside timing; return private input passed to later hooks, not automatically written to artifacts. |
| `arm`, `perform`, `freeze` | Arm the probe, perform a real browser action and await the case's completion with bounded Playwright timeouts, then return frozen observations. Receive the same context plus `input`; perform/freeze also receive `operation`. |
| `finish({...context,input,snapshot,operation})` | Return `submit: {role,atMs,isTrusted,eventType}`, `metrics`, sanitized `diagnostics`, and `error` or null. `atMs` is the page's `performance.timeOrigin + performance.now()` from the actual event. Missing/nontrusted/out-of-window submit or nonfinite declared metrics makes the common runner reject success. |
| Optional `classifyRequest({request,role,fixture,operation,config})` | Return `direct`, `inject`, `observeDB`, sanitized `details`. Only selected requests receive delay. DB tagging also requires same origin and `observeDB: true` in config. |
| Optional `responseDetails({record,body,fixture,config})`, `frameDetails({payload,direction,role,fixture,config})` | Decode only public correlation metadata. A frame decoder may return `ready` for its own setup and `details` for artifacts. Omitted hooks make no WS/protocol assumptions. |

`pages` contains each public Playwright page/context plus calibrated clock, CDP session and generic connection state. The shared loop owns phase/workload/sample iteration, browser lifetime, network and CPU/heap capture, cutoff copies and persistence. The case owns completion and must bound its action waits with `config.timeoutMs`. Hook failure remains a failed operation or an incomplete run, never successful zero latency.

`fixtureFile` is optional and may contain any case-specific data. Account identity and member-count validation belong to the message preparation helper; `accounts`, `setup` and `calibrate` remain explicit message-fixture/protocol utilities. Message defaults (`payloadBytes`, `receivers`, `expectedMembers`, `historyLimit`, `scenario`) are ignored by the HTTP control. New case options can be read from config and must be recorded in the case's public `options` or workloads for comparison.

Reports aggregate declared metrics and arbitrary participant counts without loading the case. Case ID/version/options, metric names/units, workloads, participants and the tool digest (including nested case modules) form the comparison contract. Browser artifacts use **schema 2**; experimental schema-1 artifacts require their original tool version for rebuilding, and are not silently converted.

## Native, diagnostic and delay runs

The example is a native observation run: `observeDB: false`, one baseline phase with zero delay. HTTP/WS are observed passively; no routing is installed, so the tool does not disable HTTP cache. Both modes block service workers to ensure the page network is observable; this browser setting is recorded and is a limitation for service-worker-dependent journeys.

For D1 diagnostics, set `observeDB: true` and use the optional adapter below. For delay calibration, specify:

```json
"phases": [
  { "name": "baseline", "delayMs": 0 },
  { "name": "request-delay", "delayMs": 1000 }
]
```

Only the sender's message POST is delayed, before forwarding it to the server. WS and other requests are not delayed. Actual waits are recorded. The local optimistic row can appear during that wait. There is one delay mode; phase entries contain only a name and delayMs, with no request/response selector.

Any DB-header or delay run uses Playwright routing, which disables HTTP cache for the context. Reports explicitly identify `intercepted-cache-disabled` versus `passive-native-cache`; the comparator refuses to mix these modes. Compare observer-on/off or delayed/undelayed runs as calibration evidence, not as product version improvement. The target's normal entry and bundle contain no benchmark instrumentation; the optional wrapper is selected only by a dedicated runtime command.

## Recorded observations

- **Submit:** trusted real keydown/click received by the control. Preparation and filling are outside this timestamp.
- **Sender/receiver DOM visible:** the uniquely marked message intersects the viewport, is not hidden/transparent or clipped away, and the document is visible. An optimistic local row is distinguished from its canonical replacement. Real ID reconciliation is a diagnostic, not a visible delivery receipt.
- **Next animation frame:** separate callback after DOM visibility; it does not prove physical display paint. Each page uses `performance.timeOrigin + performance.now()` in the same browser instance. Node/HTTP timestamps additionally carry min-RTT clock calibration and its uncertainty.
- **Network:** HTTP request bodies, decoded response bodies, and WS application frames. Direct message requests are separated from other operations observed in the window. IDs/nonces link API, WS and DOM; raw bodies, tokens and message text are not logged. A shared WS frame is counted once in window bytes. No TLS, headers or physical wire size is claimed.
- **Resources:** CDP `threadTicks` task/script/layout duration deltas for each page's main thread, plus JS heap before/after. CPU sampling brackets probe arm through DOM freeze and includes driver/probe and concurrent work. This is not total browser/process CPU or server CPU.

The observation window starts just before the real action. It lasts at least `observationWindowMs` and can extend while waiting for the visible endpoints, bounded by action/visibility timeouts. DOM observations freeze at cutoff. HTTP records at cutoff remain immutable; later body completions are retained separately in raw requests and do not backfill window totals. Unfinished requests, failures, duplicates, WS disconnections and missing observations remain explicit. A quiet/fixed window does not prove all background work completed.

Warmups are retained but excluded from summaries. Success percentiles exclude failed attempts; failed attempts remain in the denominator and failed HTTP timing has its own field. Nearest-rank p50/p95 use available observations; small-sample tails are exploratory. Serial closed-loop operations include the observation window and configured pacing, so injected runs may have lower offered load.

## Optional generic Worker/D1 adapter

The runner itself works without this adapter and reports DB as unknown. Generate an independent entry around a target's normal Worker entry:

```sh
node src/benchmark/src/cli.mjs adapter src/web/custom-worker.ts src/benchmark/.runtime/worker.mjs
pnpm exec wrangler dev src/benchmark/.runtime/worker.mjs \
  --config src/web/wrangler.toml --config src/ws-do/wrangler.toml \
  --config src/queue-worker/wrangler.toml --local --port 3000 \
  --inspector-port 9237 --persist-to src/web/.wrangler/state \
  > /tmp/benchmark-worker.log 2>&1
```

Run this from the target repository after building its ordinary OpenNext artifact. These are example local target-launch commands, not imports required by this package or deployment instructions. Match the target's migration and runtime persistence paths. Regenerate the adapter after moving its absolute paths. If services share ingress 3000, configure the target's local WS URL/port accordingly.

Only requests carrying valid benchmark IDs activate the wrapper. It preserves fetch responses, D1 return values, session/bookmarks, atomic batches and tracked `waitUntil` tasks. Join captured records after the run:

```sh
node src/cli.mjs report artifacts/trace-run /tmp/benchmark-worker.log
```

D1 execution calls and submitted statements are different: batch is one call with N submitted statements, including failed batches without assuming all succeeded. `exec` retains its runtime-reported count separately; submitted SQL statement count remains unknown because that count is not a portable statement parser. Prepare/bind/session construction are not executions.

Rows read/written, SQL duration and internal attempts come only from actual metadata. `raw()`/`first()` supply no metadata: the adapter never issues extra queries or substitutes `all()`. Reports show known partial totals and coverage. Trigger/batch rollback behavior is calibrated against real local D1. Auth/schema introspection is real observed cost; it must not be mislabeled as message writes.

SQL UTF-8, bound-value JSON and result JSON logical bytes are separate. Binary data uses `{"binaryBase64":"..."}`; unsupported JSON values yield unknown sizes. No SQL, values or results are emitted. These counts do not measure D1 physical page I/O or transport bytes. The wrapper itself has measurement overhead.

Coverage is **web env.DB only**. WS DO server resources, queue consumers, other bindings, server CPU/RSS and physical I/O remain unknown. A web completion closes only that invocation's tracked tasks. Background calls starting or crossing the response remain identified. Completion records include the actual D1 execution count: fully closed requests with an explicit zero count report zero cost; missing execution logs or older completion records without that count cannot prove zero. Known missing D1 events invalidate complete metadata coverage and block cost comparison; observed partial values remain available. Duplicate logs are deduplicated; conflicting observations fail report generation. Share filtered `db.jsonl`, never raw target logs or fixture credentials.

## Compare and verify

```sh
node src/cli.mjs compare artifacts/base artifacts/head
```

Use the same fixture scale, browser, environment, tool source digest, scenario, viewport, observation mode, payloads, samples, warmup and pacing. Change `targetVersion` to the actual target commit. The comparator refuses incompatible contracts; it emits absolute values, deltas and percentages, with null percentage for zero baseline. Partial DB costs retain coverage; differing coverage prevents a conclusion about total cost. A/A runs are repeatability controls, not optimization evidence.

Each browser run creates metadata, `operations.jsonl`, first/last and prepared-page screenshots, JSON and Markdown summaries. Report rebuilding adds `db.jsonl`; comparison adds JSON/Markdown to the head directory. Every run requires an empty output directory. Inspect screenshots and IDs to verify that the measured page content matches the operation. Interrupted runs lack `finishedAt` and are incomplete.

Dedicated tool checks (not product test/CI integration):

```sh
npm run check
node test/browser-probe.control.mjs
node test/case-extension.control.mjs
```

The extension control starts its own local HTTP server and uses the normal CLI/config/registry with no accounts: two one-page A/A runs, exact report rebuilding, custom metrics and generic HTTP/CPU fields. It also verifies that missing, nontrusted and invalid-page submit records fail. It leaves inspectable artifacts and closes its browser/server.

The probe control verifies trusted input, replacement of an optimistic node before the next frame, frozen observations, and hidden/offscreen exclusion. `test/d1-control-worker.mjs` is a manual actual-D1 control target for trigger, batch rollback, raw columns and first() behavior. `calibrate CONFIG` retains the API/WS/history runner and 0/1000ms proxy for supporting protocol calibration; its `samples.jsonl` report is never the primary user journey.

References: [Playwright routing/cache](https://playwright.dev/docs/api/class-browsercontext#browser-context-route), [High Resolution Time](https://www.w3.org/TR/hr-time-3/), [D1 metadata](https://developers.cloudflare.com/d1/worker-api/return-object/).

For message cases, set `communityContractVersion` to the current numeric `COMMUNITY_CONTRACT_VERSION` from `@alook/shared/community-contract`. The [example configuration](example.config.json) includes this value. A missing or different version fails before fixture preparation. Configuration and case identity record this value, and results from different protocols must not be merged. Control cases do not require the field. Fixture APIs use the current channel envelope and `relation=access`; real-page sends retain the page's own protocol requests. Historical results are not rewritten.

## Staging load testing

The self-contained load runner targets `https://staging.alook.ai` (or local loopback for control tests) and hard-refuses production `alook.ai`. It supports two authentication modes (`--auth-mode auto|static-session|email-password`):

- **`static-session` (staging, auto-selected when `LOADTEST_SESSION_SEED` and `STAGING_BETTER_AUTH_SECRET` are set)**: derives deterministic per-user session tokens (`createHmac("sha256", seed).update("alook-staging-loadtest-session:" + i).digest("hex")`), signs Better Auth cookies with HMAC-SHA256 base64 (`__Secure-better-auth.session_token` on HTTPS, `better-auth.session_token` on HTTP), and verifies `/api/auth/get-session`. Requires zero Cloudflare credentials in GitHub Actions and zero changes to product auth code.
- **Local one-time D1 seed (`seed-loadtest --seed-d1`)**: generates idempotent SQL for `lt_u_*` users (`@staging.alook.invalid`, `emailVerified=1`, unique 4-digit `discriminator`) and 10-year `lt_s_*` sessions (`2036-01-01T00:00:00.000Z`), executes it strictly against `alook-app-staging` via `wrangler d1 execute alook-app-staging --remote`, deletes the temp SQL file, and then runs HTTP server/channel/member seeding.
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

Pass `--seed-if-missing` to `load` to ensure the staging server/channel/memberships exist before running. Scenarios are registered in `src/loadtest/scenarios/index.mjs`; add new load scenarios by registering another module with `{ id, version, description, defaults, validate, run }`.

In GitHub Actions, run `.github/workflows/staging-loadtest.yml` via `workflow_dispatch` (gated by the `staging-loadtest` environment and a global concurrency lock; requires only `LOADTEST_SESSION_SEED` and `STAGING_BETTER_AUTH_SECRET`).

## High-cardinality frontend route-switch benchmark

Measures **Cold** and **Warm** route switches across all 6 community surfaces (`server`, `text`, `forum`, `post`, `dm`, `thread`) under high cardinality (`250` servers, `100` channels in 1 hot server + `3`/server across `249` servers, `250` posts in 1 hot forum + `4 x 25` posts in 4 other forums, `20` DMs, `10` side threads, and `1,000` messages per measured hot target in `--scale full`).

- **Isolated identity & prefix**: uses strictly `lt_scale_*` IDs and a dedicated static-session HMAC domain (`alook-staging-route-bench-session:${index}`), preventing any collision with `lt_u_*` load-test accounts.
- **Hard DB & host guards**: `--target staging` requires remote `alook-app-staging` (`e0740361-1859-494d-8b21-9e0279e549c2`), hard-refuses production `alook-app` (`1593b87c-d8a8-4cdf-b6c0-c80d94442654`), and hard-rejects `--persist-to`. `--target local` requires `--local --persist-to` and hard-rejects `--remote`. Teardown and 0-row verification exclusively use SQLite `GLOB 'lt_scale_*'`.
- **Metrics (`report.json` + `summary.md`)**: P50/P95 **API/D1 TTFB**, **Click->Paint**, **INP** (`event` entries filtered to `startTime >= clickTs`), **LoAF** (`long-animation-frame` filtered to `startTime >= clickTs`), **Click->Interactive**, and **JS Heap & DOM Node Count** (pre/post/delta/peak). Zero cookies, raw tokens, seeds, or auth secrets are allowed in any output file.

```sh
# 1. One-time local seed against staging D1 (never run in GitHub Actions)
LOADTEST_SESSION_SEED="..." STAGING_BETTER_AUTH_SECRET="..." \
  pnpm --filter @alook/benchmark exec tsx src/cli.mjs seed-route-bench \
    --target staging --scale full

# 2. Run benchmark against staging (or via .github/workflows/staging-route-benchmark.yml)
LOADTEST_SESSION_SEED="..." STAGING_BETTER_AUTH_SECRET="..." \
  pnpm --filter @alook/benchmark exec tsx src/cli.mjs route-bench \
    --base-url https://staging.alook.ai --scale full --out-dir artifacts/route-bench-staging

# 3. Clean teardown of all lt_scale_* rows (with 0-row verification)
pnpm --filter @alook/benchmark exec tsx src/cli.mjs teardown-route-bench --target staging

# Local mode (explicit local stack e.g. pnpm --filter @alook/web dev:zones:worker)
LOADTEST_SESSION_SEED="local-seed" BETTER_AUTH_SECRET="..." \
  pnpm --filter @alook/benchmark exec tsx src/cli.mjs seed-route-bench \
    --target local --scale small --persist-to src/web/.wrangler/state

LOADTEST_SESSION_SEED="local-seed" BETTER_AUTH_SECRET="..." \
  pnpm --filter @alook/benchmark exec tsx src/cli.mjs route-bench \
    --base-url http://localhost:3000 --scale small --out-dir artifacts/route-bench-local

pnpm --filter @alook/benchmark exec tsx src/cli.mjs teardown-route-bench \
  --target local --persist-to src/web/.wrangler/state
```
