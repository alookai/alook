import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { app } from "../app"
import { resetApiClientErrorLogSamplingForTests } from "../services/client-errors"
import type { ApiEnv } from "../types"
import { createRouteRequester, makeApiEnv, makeSignedSessionCookie } from "./route-test-helpers"

const SECRET = "client-errors-test-secret-32chars!!"
const SAME_ORIGIN = { Origin: "https://alook.ai" }

function makeCompactSessionDataCookie(
  secret: string,
  token: string,
  user: { id: string; email: string },
  expiresAt = Date.now() + 60_000,
): string {
  const session = {
    version: "1",
    session: { token, expiresAt },
    user: { id: user.id, email: user.email, isBot: false, deletedAt: null },
  }
  const signingInput = JSON.stringify({ ...session, expiresAt })
  const sig = createHmac("sha256", secret).update(signingInput).digest("base64url")
  const encoded = Buffer.from(JSON.stringify({ session, expiresAt, signature: sig }), "utf8").toString("base64url")
  return `__Secure-better-auth.session_data=${encoded}`
}

function makeStrictZeroD1(): D1Database {
  const fail = () => { throw new Error("D1 must never be touched by client error ingestion") }
  return { prepare: vi.fn(fail), batch: vi.fn(fail), exec: vi.fn(fail), dump: vi.fn(fail), withSession: vi.fn(fail) } as unknown as D1Database
}

function makeStrictZeroR2(): R2Bucket {
  const fail = () => { throw new Error("BUG_REPORTS R2 must never be touched by Phase 1 client error ingestion") }
  return { get: vi.fn(fail), put: vi.fn(fail), head: vi.fn(fail), delete: vi.fn(fail), list: vi.fn(fail) } as unknown as R2Bucket
}

type WsFetchFn = NonNullable<NonNullable<Parameters<typeof makeApiEnv>[1]>["wsFetch"]>

describe("POST /api/client-errors", () => {
  let writeDataPoint: ReturnType<typeof vi.fn>
  let strictDb: D1Database
  let strictBugReports: R2Bucket
  let wsFetch: ReturnType<typeof vi.fn<WsFetchFn>>
  let env: ApiEnv
  let req: ReturnType<typeof createRouteRequester>

  beforeEach(() => {
    resetApiClientErrorLogSamplingForTests()
    writeDataPoint = vi.fn()
    strictDb = makeStrictZeroD1()
    strictBugReports = makeStrictZeroR2()
    wsFetch = vi.fn<WsFetchFn>(async () => Response.json({ allowed: true }))
    env = makeApiEnv(SECRET, {
      wsFetch,
      overrides: {
        DB: strictDb,
        BUG_REPORTS: strictBugReports,
        CLIENT_ERRORS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
      },
    })
    req = createRouteRequester(app, SECRET, { makeEnv: () => env })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("enforces Origin and Sec-Fetch-Site !== cross-site 403 BEFORE body read", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const oversized = JSON.stringify({ events: [{ platform: "web", kind: "js_error", message: "x".repeat(12_000) }] })

    for (const headers of [
      { "Content-Type": "application/json" },
      { Origin: "https://evil.example", "Content-Type": "application/json" },
      { ...SAME_ORIGIN, "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" },
    ] as Record<string, string>[]) {
      const res = await req.raw("POST", "/api/client-errors", { headers, rawBody: oversized })
      expect(res.status).toBe(403)
      expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0")
    }
    expect(writeDataPoint).not.toHaveBeenCalled()
    expect(wsFetch).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("rejects >8 KiB payloads with 413 and unknown keys / malformed / >5 events with 400 without logging rejected bodies", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const oversized = await req.raw("POST", "/api/client-errors", {
      headers: { ...SAME_ORIGIN, "Content-Type": "application/json" },
      rawBody: JSON.stringify({ events: [{ platform: "web", kind: "js_error", message: "SECRET_OVERSIZE_".repeat(600) }] }),
    })
    expect(oversized.status).toBe(413)

    const malformed = await req.raw("POST", "/api/client-errors", {
      headers: { ...SAME_ORIGIN, "Content-Type": "application/json" },
      rawBody: "{SECRET_MALFORMED_BODY",
    })
    expect(malformed.status).toBe(400)

    const unknownTopLevel = await req.raw("POST", "/api/client-errors", {
      headers: SAME_ORIGIN,
      body: { events: [{ platform: "web", kind: "js_error" }], extraKey: "SECRET_EXTRA" },
    })
    expect(unknownTopLevel.status).toBe(400)

    const unknownEventKey = await req.raw("POST", "/api/client-errors", {
      headers: SAME_ORIGIN,
      body: { events: [{ platform: "web", kind: "js_error", userId: "usr_leak" }] },
    })
    expect(unknownEventKey.status).toBe(400)

    const unknownStateKey = await req.raw("POST", "/api/client-errors", {
      headers: SAME_ORIGIN,
      body: { events: [{ platform: "web", kind: "js_error", state: { swState: "activated", extra: "bad" } }] },
    })
    expect(unknownStateKey.status).toBe(400)

    const tooMany = await req.raw("POST", "/api/client-errors", {
      headers: SAME_ORIGIN,
      body: { events: Array.from({ length: 6 }, () => ({ platform: "web", kind: "js_error" })) },
    })
    expect(tooMany.status).toBe(400)

    const emptyBatch = await req.raw("POST", "/api/client-errors", {
      headers: SAME_ORIGIN,
      body: { events: [] },
    })
    expect(emptyBatch.status).toBe(400)

    expect(writeDataPoint).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
  })

  it("double-redacts secrets, writes WAE CLIENT_ERRORS (<512B blobs, <=96B index, zero userId/actorId/anon_*), emits console.warn (not console.error), and uses 0 D1/R2", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const cookie = [
      makeSignedSessionCookie(SECRET, "tok_human"),
      makeCompactSessionDataCookie(SECRET, "tok_human", { id: "usr_private_999", email: "private@example.com" }),
    ].join("; ")

    const res = await req.raw("POST", "/api/client-errors", {
      headers: { ...SAME_ORIGIN, Cookie: cookie },
      body: {
        events: [
          {
            platform: "web",
            kind: "sw_update_failed",
            appVersion: "0.1.110",
            webBuildId: "build-123",
            schemaVersion: 3,
            surface: "/c/channels/srv_secret/ch_secret?x=1#target=https://alook.ai/c/channels/s1/c1",
            boundary: "business_schema_lifecycle",
            name: "Error",
            code: "navigation_stall",
            message: "Fail alice@example.com Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig12345 alook_secret_key /Users/alice/app.ts #access_token=abc /c/invite/invTok99 /p/pageTok99",
            stack: [
              "at boot (https://alook.ai/_next/static/chunks/app.js?token=sec#target=1:12:4)",
              "at /home/bob/project/file.ts:4:2",
            ],
            breadcrumbs: ["route:/c/channels/srv_secret/ch_secret", "sw:navigation_stall"],
            state: {
              swState: "activated",
              online: true,
              visibilityState: "visible",
              recoveryAttempt: 2,
              expectedSchemaVersion: 4,
              availableBuildId: "build-next",
              elapsedMs: 15_000,
            },
          },
        ],
      },
    })

    expect(res.status).toBe(204)
    expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0")
    expect(res.headers.get("X-Alook-Community-Contract")).toBeNull()
    expect(strictDb.prepare).not.toHaveBeenCalled()
    expect(strictDb.withSession).not.toHaveBeenCalled()
    expect(strictBugReports.put).not.toHaveBeenCalled()

    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    const waePoint = writeDataPoint.mock.calls[0]?.[0] as { indexes: string[]; blobs: string[]; doubles: number[] }
    expect(waePoint.indexes[0]).toBe("web:0.1.110:sw_update_failed")
    expect(Buffer.byteLength(waePoint.indexes[0]!, "utf8")).toBeLessThanOrEqual(96)
    expect(waePoint.blobs.reduce((acc, b) => acc + Buffer.byteLength(b, "utf8"), 0)).toBeLessThan(512)
    expect(waePoint.blobs[4]).toBe("/c/channel")
    expect(waePoint.doubles).toEqual([1, 2])

    const waeJson = JSON.stringify(waePoint)
    expect(waeJson).not.toContain("usr_private_999")
    expect(waeJson).not.toContain("private@example.com")
    expect(waeJson).not.toContain("anon_")
    expect(waeJson).not.toContain("srv_secret")

    expect(errSpy).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const logLine = String(warnSpy.mock.calls[0]?.[0])
    expect(logLine).not.toContain("usr_private_999")
    expect(logLine).not.toContain("alice@example.com")
    expect(logLine).not.toContain("alook_secret_key")
    expect(logLine).not.toContain("/Users/alice")
    expect(logLine).not.toContain("/home/bob")
    expect(logLine).not.toContain("#access_token=")
    expect(logLine).not.toContain("#target=")
    expect(logLine).not.toContain("invTok99")
    expect(logLine).not.toContain("pageTok99")
    expect(logLine).not.toContain("srv_secret")
    const parsedLog = JSON.parse(logLine) as Record<string, unknown>
    expect(parsedLog.event).toBe("client_error")
    expect(parsedLog.surface).toBe("/c/channel")
    expect(parsedLog.state).toMatchObject({
      swState: "activated",
      expectedSchemaVersion: 4,
      availableBuildId: "build-next",
      elapsedMs: 15_000,
    })

    // Dual rate-limit checks ran with hashed IP and hashed ephemeral user key (never raw userId)
    expect(wsFetch).toHaveBeenCalledTimes(2)
    const rlBodies = await Promise.all(
      wsFetch.mock.calls.map(async (call) => {
        const first = call[0] as Request | string | URL
        if (first instanceof Request) {
          return (await first.clone().json()) as { name?: string; key?: string }
        }
        const init = call[1] as { body?: string } | undefined
        return JSON.parse(init?.body ?? "{}") as { name?: string; key?: string }
      }),
    )
    expect(rlBodies.map((b) => b.name)).toEqual(["clientError:ingestIp", "clientError:ingestUser"])
    expect(rlBodies[1]?.key).not.toContain("usr_private_999")
    expect(rlBodies[1]?.key).toMatch(/^[0-9a-f]{64}$/)
  })

  it("enforces dual IP and per-user rate limits (429 Retry-After) and fails open (204) on WAE or DO outages", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const ipLimitedEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 17 })),
      overrides: { DB: strictDb, BUG_REPORTS: strictBugReports, CLIENT_ERRORS: { writeDataPoint } as unknown as AnalyticsEngineDataset },
    })
    const ipRes = await req.raw("POST", "/api/client-errors", {
      env: ipLimitedEnv,
      headers: SAME_ORIGIN,
      body: { events: [{ platform: "web", kind: "js_error", message: "SECRET_RL_BODY" }] },
    })
    expect(ipRes.status).toBe(429)
    expect(ipRes.headers.get("Retry-After")).toBe("17")
    expect(warnSpy).not.toHaveBeenCalled()

    let callNum = 0
    const userLimitedEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => {
        callNum += 1
        return callNum === 1 ? Response.json({ allowed: true }) : Response.json({ allowed: false, retryAfterSec: 23 })
      }),
      overrides: { DB: strictDb, BUG_REPORTS: strictBugReports, CLIENT_ERRORS: { writeDataPoint } as unknown as AnalyticsEngineDataset },
    })
    const cookie = [
      makeSignedSessionCookie(SECRET, "tok_u"),
      makeCompactSessionDataCookie(SECRET, "tok_u", { id: "usr_rl_1", email: "u@example.com" }),
    ].join("; ")
    const userRes = await req.raw("POST", "/api/client-errors", {
      env: userLimitedEnv,
      headers: { ...SAME_ORIGIN, Cookie: cookie },
      body: { events: [{ platform: "web", kind: "js_error" }] },
    })
    expect(userRes.status).toBe(429)
    expect(userRes.headers.get("Retry-After")).toBe("23")

    const brokenEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => { throw new Error("DO offline") }),
      overrides: {
        DB: strictDb,
        BUG_REPORTS: strictBugReports,
        CLIENT_ERRORS: {
          writeDataPoint: vi.fn(() => { throw new Error("WAE unavailable") }),
        } as unknown as AnalyticsEngineDataset,
      },
    })
    const failOpenRes = await req.raw("POST", "/api/client-errors", {
      env: brokenEnv,
      headers: SAME_ORIGIN,
      body: { events: [{ platform: "web", kind: "js_error", message: "ok" }] },
    })
    expect(failOpenRes.status).toBe(204)
  })

  it("samples and deduplicates repeated structured console.warn logs", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    for (let i = 0; i < 21; i += 1) {
      const res = await req.raw("POST", "/api/client-errors", {
        headers: SAME_ORIGIN,
        body: { events: [{ platform: "web", kind: "js_error", fingerprint: "fp_same_0001", message: "boom" }] },
      })
      expect(res.status).toBe(204)
    }
    expect(writeDataPoint).toHaveBeenCalledTimes(21)
    expect(warnSpy).toHaveBeenCalledTimes(2)
    const secondLog = JSON.parse(String(warnSpy.mock.calls[1]?.[0])) as { suppressedCount?: number }
    expect(secondLog.suppressedCount).toBe(19)
  })

  it("isolates prod and staging CLIENT_ERRORS WAE datasets in wrangler.toml (distinct from ANALYTICS)", () => {
    const toml = readFileSync(resolve(import.meta.dirname, "../../wrangler.toml"), "utf8")
    const [prodSection, stagingSection] = toml.split("[env.staging]")
    expect(prodSection).toBeTruthy()
    expect(stagingSection).toBeTruthy()

    expect(prodSection).toMatch(/\[\[analytics_engine_datasets\]\]\s+binding = "CLIENT_ERRORS"\s+dataset = "alook_client_errors"/m)
    expect(stagingSection).toMatch(/\[\[env\.staging\.analytics_engine_datasets\]\]\s+binding = "CLIENT_ERRORS"\s+dataset = "alook_client_errors_staging"/m)
    expect(prodSection).not.toContain('dataset = "alook_client_errors_staging"')
    expect(stagingSection).not.toContain('dataset = "alook_client_errors"\n')
  })
})
