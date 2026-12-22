import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "../../../src/shared/src/business-schema-version"
import {
  DEFAULT_CONSECUTIVE_PASSES,
  DEFAULT_INTERVAL_MS,
  DEFAULT_PROD_READY_URL,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SETTLE_DELAY_MS,
  DEFAULT_STAGING_READY_URL,
  DEFAULT_TIMEOUT_MS,
  evaluateReadinessResponse,
  main,
  parseCliArgs,
  readDefaultExpectedSchema,
  resolveTargetUrl,
  runIfMain,
  validateTargetUrl,
  waitForBackendReady,
} from "../../deploy/wait-for-backend-ready.mjs"

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function healthyBody(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    apiVersionId: "api-ver-1",
    wsVersionId: "ws-ver-1",
    wsSchemaVersion: BUSINESS_SCHEMA_VERSION,
    checks: { api: true, wsDo: true, d1: true },
    ...overrides,
  }
}

function makeFakeClock(initial = 0) {
  let now = initial
  const sleeps: number[] = []
  return {
    nowImpl: () => now,
    sleepImpl: async (ms: number) => {
      sleeps.push(ms)
      now += ms
    },
    sleeps,
  }
}

describe("wait-for-backend-ready helpers", () => {
  it("reads BUSINESS_SCHEMA_VERSION from source and fails closed on missing or invalid values", () => {
    expect(readDefaultExpectedSchema()).toBe(BUSINESS_SCHEMA_VERSION)

    const dir = mkdtempSync(join(tmpdir(), "alook-ready-schema-"))
    temporaryDirectories.push(dir)

    const missingPath = join(dir, "missing.ts")
    expect(() => readDefaultExpectedSchema(missingPath)).toThrow(/Failed to read business schema version/)

    const badFormat = join(dir, "bad.ts")
    writeFileSync(badFormat, "export const OTHER = 1\n")
    expect(() => readDefaultExpectedSchema(badFormat)).toThrow(/Could not find BUSINESS_SCHEMA_VERSION/)

    const zeroVersion = join(dir, "zero.ts")
    writeFileSync(zeroVersion, "export const BUSINESS_SCHEMA_VERSION = 0 as const\n")
    expect(() => readDefaultExpectedSchema(zeroVersion)).toThrow(/Invalid BUSINESS_SCHEMA_VERSION/)
  })

  it("enforces strict URL allowlist and staging/prod/branch target precedence", () => {
    expect(validateTargetUrl("https://alook.ai/api/health/ready")).toBe("https://alook.ai/api/health/ready")
    expect(validateTargetUrl("http://localhost:8791/api/health/ready")).toBe("http://localhost:8791/api/health/ready")
    expect(validateTargetUrl("http://127.0.0.1:8791/api/health/ready")).toBe("http://127.0.0.1:8791/api/health/ready")
    expect(() => validateTargetUrl("http://alook.ai/api/health/ready")).toThrow(/Disallowed backend readiness URL/)
    expect(() => validateTargetUrl("file:///etc/passwd")).toThrow(/Disallowed backend readiness URL/)
    expect(() => validateTargetUrl("not-a-url")).toThrow(/Invalid backend readiness URL/)

    // 1. Explicit --url or ALOOK_BACKEND_READY_URL takes top precedence.
    expect(resolveTargetUrl({
      url: "https://custom.alook.ai/api/health/ready",
      env: "staging",
      processEnv: { WORKERS_CI_BRANCH: "staging" },
    })).toBe("https://custom.alook.ai/api/health/ready")
    expect(resolveTargetUrl({
      processEnv: {
        ALOOK_BACKEND_READY_URL: "http://127.0.0.1:8791/api/health/ready",
        ALOOK_DEPLOY_ENV: "staging",
      },
    })).toBe("http://127.0.0.1:8791/api/health/ready")

    // 2. --env or ALOOK_DEPLOY_ENV.
    expect(resolveTargetUrl({ env: "staging", processEnv: {} })).toBe(DEFAULT_STAGING_READY_URL)
    expect(resolveTargetUrl({ env: "production", processEnv: {} })).toBe(DEFAULT_PROD_READY_URL)
    expect(resolveTargetUrl({ processEnv: { ALOOK_DEPLOY_ENV: "staging" } })).toBe(DEFAULT_STAGING_READY_URL)
    expect(resolveTargetUrl({ processEnv: { ALOOK_DEPLOY_ENV: "production" } })).toBe(DEFAULT_PROD_READY_URL)
    expect(() => resolveTargetUrl({ env: "preview", processEnv: {} })).toThrow(/Unsupported deploy environment/)

    // 3. WORKERS_CI_BRANCH / CF_PAGES_BRANCH: staging, main, or fail closed on unknown branch.
    expect(resolveTargetUrl({ processEnv: { WORKERS_CI_BRANCH: "staging" } })).toBe(DEFAULT_STAGING_READY_URL)
    expect(resolveTargetUrl({ processEnv: { WORKERS_CI_BRANCH: "main" } })).toBe(DEFAULT_PROD_READY_URL)
    expect(resolveTargetUrl({ processEnv: { CF_PAGES_BRANCH: "staging" } })).toBe(DEFAULT_STAGING_READY_URL)
    expect(() => resolveTargetUrl({ processEnv: { WORKERS_CI_BRANCH: "feat/random" } }))
      .toThrow(/Unsupported CI branch "feat\/random"/)

    // 4. Local fallback when no CI branch env is set.
    expect(resolveTargetUrl({ processEnv: {} })).toBe(DEFAULT_PROD_READY_URL)
  })

  it("uses locked default timings (settleDelay > 1000ms API cache TTL) and rejects bad CLI flags", () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(300_000)
    expect(DEFAULT_INTERVAL_MS).toBe(3_000)
    expect(DEFAULT_SETTLE_DELAY_MS).toBe(3_000)
    expect(DEFAULT_SETTLE_DELAY_MS).toBeGreaterThan(1_000)
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(5_000)
    expect(DEFAULT_CONSECUTIVE_PASSES).toBe(2)

    const parsed = parseCliArgs(["--env", "staging", "--expected-schema", "27", "--timeout-ms", "15000"], {})
    expect(parsed).toEqual({
      url: DEFAULT_STAGING_READY_URL,
      expectedSchema: 27,
      timeoutMs: 15_000,
      intervalMs: 3_000,
      settleDelayMs: 3_000,
      requestTimeoutMs: 5_000,
      consecutive: 2,
    })

    expect(() => parseCliArgs(["--unknown"], {})).toThrow(/Unknown argument/)
    expect(() => parseCliArgs(["--timeout-ms", "0"], {})).toThrow(/Invalid positive integer/)
    expect(() => parseCliArgs(["--env"], {})).toThrow(/Missing value for --env/)
  })

  it("evaluates readiness payloads strictly fail-closed", () => {
    expect(evaluateReadinessResponse({ status: 200, body: healthyBody(), expectedSchema: BUSINESS_SCHEMA_VERSION }))
      .toEqual({ ready: true, reason: "ok" })
    expect(evaluateReadinessResponse({ status: 200, body: healthyBody({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, wsSchemaVersion: BUSINESS_SCHEMA_VERSION + 1 }), expectedSchema: BUSINESS_SCHEMA_VERSION }))
      .toEqual({ ready: true, reason: "ok" })

    expect(evaluateReadinessResponse({ status: 503, body: { ok: false, reason: "schema_mismatch" }, expectedSchema: BUSINESS_SCHEMA_VERSION }))
      .toEqual({ ready: false, reason: "HTTP 503 (schema_mismatch)" })
    expect(evaluateReadinessResponse({ status: 200, body: null, expectedSchema: BUSINESS_SCHEMA_VERSION }).ready).toBe(false)
    expect(evaluateReadinessResponse({ status: 200, body: healthyBody({ ok: false }), expectedSchema: BUSINESS_SCHEMA_VERSION }).ready).toBe(false)
    expect(evaluateReadinessResponse({ status: 200, body: healthyBody({ schemaVersion: BUSINESS_SCHEMA_VERSION - 1, wsSchemaVersion: BUSINESS_SCHEMA_VERSION - 1 }), expectedSchema: BUSINESS_SCHEMA_VERSION }).reason)
      .toContain(`< expected ${BUSINESS_SCHEMA_VERSION}`)
    expect(evaluateReadinessResponse({ status: 200, body: healthyBody({ wsSchemaVersion: BUSINESS_SCHEMA_VERSION - 1 }), expectedSchema: BUSINESS_SCHEMA_VERSION }).reason)
      .toContain("wsSchemaVersion")
    expect(evaluateReadinessResponse({ status: 200, body: healthyBody({ checks: { api: true, wsDo: false, d1: true } }), expectedSchema: BUSINESS_SCHEMA_VERSION }).ready).toBe(false)
    expect(evaluateReadinessResponse({ status: 200, body: healthyBody({ checks: { api: true, wsDo: true, d1: false } }), expectedSchema: BUSINESS_SCHEMA_VERSION }).ready).toBe(false)
  })
})

describe("waitForBackendReady polling loop", () => {
  it("passes on 2 consecutive live probes separated by settleDelayMs (web-only hot update pass-through)", async () => {
    const clock = makeFakeClock()
    const logs: string[] = []
    const fetchImpl = vi.fn(async () => Response.json(healthyBody()))

    const result = await waitForBackendReady({
      url: DEFAULT_PROD_READY_URL,
      expectedSchema: BUSINESS_SCHEMA_VERSION,
      fetchImpl,
      sleepImpl: clock.sleepImpl,
      nowImpl: clock.nowImpl,
      log: (msg) => logs.push(msg),
    })

    expect(result.ok).toBe(true)
    expect(result.attempts).toBe(2)
    expect(result.consecutivePasses).toBe(2)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(clock.sleeps).toEqual([3_000])
    expect(logs).toHaveLength(2)
  })

  it("retries across transient 404, 503, 502, non-JSON HTML, and network errors until 2 consecutive 200s", async () => {
    const clock = makeFakeClock()
    const responses: Array<() => Promise<Response>> = [
      async () => new Response("Not Found", { status: 404 }),
      async () => Response.json({ ok: false, reason: "ws_do_unhealthy" }, { status: 503 }),
      async () => new Response("<html><body>502 Bad Gateway</body></html>", { status: 502 }),
      async () => { throw new TypeError("fetch failed: ECONNRESET") },
      async () => new Response("<html>maintenance</html>", { status: 200 }),
      async () => Response.json(healthyBody()),
      async () => Response.json(healthyBody()),
    ]
    const fetchImpl = vi.fn(() => responses.shift()!())

    const result = await waitForBackendReady({
      url: DEFAULT_STAGING_READY_URL,
      expectedSchema: BUSINESS_SCHEMA_VERSION,
      fetchImpl,
      sleepImpl: clock.sleepImpl,
      nowImpl: clock.nowImpl,
      log: () => {},
    })

    expect(result.ok).toBe(true)
    expect(result.attempts).toBe(7)
    expect(result.consecutivePasses).toBe(2)
    expect(clock.sleeps).toEqual([3_000, 3_000, 3_000, 3_000, 3_000, 3_000])
  })

  it("resets consecutive pass counter on transient 503 between two 200s", async () => {
    const clock = makeFakeClock()
    const responses: Array<() => Promise<Response>> = [
      async () => Response.json(healthyBody()),
      async () => Response.json({ ok: false, reason: "schema_mismatch" }, { status: 503 }),
      async () => Response.json(healthyBody()),
      async () => Response.json(healthyBody()),
    ]
    const fetchImpl = vi.fn(() => responses.shift()!())

    const result = await waitForBackendReady({
      url: DEFAULT_PROD_READY_URL,
      expectedSchema: BUSINESS_SCHEMA_VERSION,
      fetchImpl,
      sleepImpl: clock.sleepImpl,
      nowImpl: clock.nowImpl,
      log: () => {},
    })

    expect(result.ok).toBe(true)
    expect(result.attempts).toBe(4)
    expect(result.consecutivePasses).toBe(2)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it("fails closed on timeout when schemaVersion stays below expected or wsSchemaVersion disagrees", async () => {
    const clock = makeFakeClock()
    const laggingFetch = vi.fn(async () =>
      Response.json(healthyBody({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        wsSchemaVersion: BUSINESS_SCHEMA_VERSION,
      })),
    )

    await expect(waitForBackendReady({
      url: DEFAULT_STAGING_READY_URL,
      expectedSchema: BUSINESS_SCHEMA_VERSION + 1,
      timeoutMs: 6_000,
      intervalMs: 3_000,
      fetchImpl: laggingFetch,
      sleepImpl: clock.sleepImpl,
      nowImpl: clock.nowImpl,
      log: () => {},
    })).rejects.toThrow(`schemaVersion ${BUSINESS_SCHEMA_VERSION} < expected ${BUSINESS_SCHEMA_VERSION + 1}`)

    const mismatchClock = makeFakeClock()
    const mismatchFetch = vi.fn(async () =>
      Response.json(healthyBody({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        wsSchemaVersion: BUSINESS_SCHEMA_VERSION - 1,
      })),
    )

    await expect(waitForBackendReady({
      url: DEFAULT_PROD_READY_URL,
      expectedSchema: BUSINESS_SCHEMA_VERSION,
      timeoutMs: 3_000,
      intervalMs: 3_000,
      fetchImpl: mismatchFetch,
      sleepImpl: mismatchClock.sleepImpl,
      nowImpl: mismatchClock.nowImpl,
      log: () => {},
    })).rejects.toThrow(/wsSchemaVersion/)
  })

  it("supports main() and fail-closed runIfMain() CLI entrypoints", async () => {
    const clock = makeFakeClock()
    const fetchImpl = vi.fn(async () => Response.json(healthyBody()))
    const result = await main(["--env", "staging"], {}, {
      fetchImpl,
      sleepImpl: clock.sleepImpl,
      nowImpl: clock.nowImpl,
      log: () => {},
    })
    expect(result.url).toBe(DEFAULT_STAGING_READY_URL)
    expect(result.consecutivePasses).toBe(2)

    const stderr: string[] = []
    const runtime = {
      stderr: { write: (chunk: string) => stderr.push(chunk) },
      exitCode: 0,
      processEnv: { WORKERS_CI_BRANCH: "feat/unapproved" },
    }
    const fakeEntry = "/tmp/fake-wait-for-backend-ready.mjs"
    await expect(runIfMain("file:///tmp/other.mjs", fakeEntry, [], runtime)).resolves.toBe(false)
    await expect(runIfMain(`file://${fakeEntry}`, fakeEntry, [], runtime)).resolves.toBe(true)
    expect(runtime.exitCode).toBe(1)
    expect(stderr.join("")).toContain('Unsupported CI branch "feat/unapproved"')
  })
})
