# Computer driver design contract

These rules add to `../AGENTS.md` for the standalone `@alook/computer-driver`
workspace package.

## Standalone library boundary

- Keep `@alook/computer-driver` completely decoupled from Alook application,
  daemon, CLI, and proxy internals. It must be usable as a standalone library
  with zero external runtime dependencies.
- Never import from `@alook/shared`, `@alook/daemon`, or `@alook/agent-driver`.
- Never hardcode Alook filesystem paths (such as `~/.alook`) or `ALOOK_*`
  environment variable names. Accept host configuration exclusively through
  generic options (`cacheDir`, `assetsDir`, `helperPaths`, `env`,
  `redactEnvPatterns`, `idleTimeoutMs`, `requestTimeoutMs`, `authorization`).
- Preserve strict package exports (`.`, `./testing`, `./provider-author`).
  Consumers import only declared root or testing exports; provider internals
  stay behind `./provider-author`.

## Explicit primitive families

The public `ComputerDriver` contract exposes four explicit primitive families
plus a serializable `ComputerCommand` / `execute(command)` dispatch entrypoint:

1. **Lifecycle & Readiness**: `capabilities()`, `permissions()`, `status()`,
   `dispose()`
2. **Discovery**: `listApps()`, `launchApp(params)`, `listWindows(params)`
3. **Observation**: `observe(params)`, `wait(params)`
4. **Actuation**: `click(params)`, `setValue(params)`, `typeText(params)`,
   `pressKey(params)`, `hotkey(params)`, `scroll(params)`

Keep transport, daemon proxy, and CLI flag parsing out of the core contract.

## Safety, privacy, and non-replay invariants

- Hard-block OS security and authorization prompts (`security_prompt_blocked`)
  and credential managers / system keychains (`app_blocked`) both before calling
  any provider and after resolving target application metadata.
- Strip Unicode `Cc`/`Cf` control and format characters and normalize modifier
  aliases before checking blocked system shortcuts; refuse blocked shortcuts
  unless `allowSystemShortcut: true` is explicitly passed.
- Redact password/secure field values (`[REDACTED]`) rather than surfacing
  secrets in accessibility snapshots.
- Never replay non-replayable mutation requests after a helper crash, timeout,
  or broken pipe.
- Enforce stale-snapshot (`snapshotId` / `elementToken` `<snapshotId>:<index>`,
  with legacy `s<id>:<index>` compatibility) and stale-capture (`captureId`) guards
  before invoking providers, attach recovery `details` (`latestSnapshotId` /
  `latestCaptureId`), emit truthful `effect` + `delivery` + optional `committed`
  receipts, strip reserved `_`-prefixed keys in `execute()`, and support
  host-injected policy checks via `ComputerAuthorizationHost`.

## Provider SPI and native helper resolution

- Native platform backends (`macos`, `windows`, `linux`) implement
  `ComputerProvider` and communicate with persistent native helpers through
  `NdjsonProcessHost`.
- Every spawned helper receives a scrubbed environment via `sanitizeChildEnv`
  (removing loader-injection and secret-shaped variables plus caller
  `redactEnvPatterns`), respects the 20 MiB NDJSON framing cap, uses an
  `.unref()` idle timer, and guards every `process.kill` call with an integer
  `pid > 1` check.
- Official OS accessibility APIs only (no private OS frameworks); declare
  capabilities and background vs. foreground delivery truthfully.
- **macOS helper resolution order** (zero `swiftc` requirement for end users):
  1. Explicit `helperPaths.macos` override
  2. Packaged prebuilt universal binary (`macos/alook-computer-macos`, resolved
     via `resolvePrebuiltHelperPath`)
  3. Local dev `swiftc` cache fallback ONLY when running from a source/dev
     checkout where source exists and no prebuilt binary is present.

## Contract and packaging standard

- `src/pack.test.ts` verifies that packing and installing the tarball in a
  clean consumer directory works with zero runtime dependencies, strict
  TypeScript declarations, enforced subpath encapsulation, and zero references
  to host-application internals.
