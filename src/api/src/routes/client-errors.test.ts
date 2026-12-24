import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ClientErrorPlatform } from "@alook/shared/client-errors"
import { app } from "../app"
import { parseApiClientUserAgent, resetApiClientErrorLogSamplingForTests } from "../services/client-errors"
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

  it("parses low-cardinality browser/os from UA + Client Hints with proper precedence, writes blob12/blob13, logs diagnostic fields, and rejects client-spoofed browser/os or bad assetPath", async () => {
    const cases: Array<[Record<string, string>, string, string, ClientErrorPlatform?]> = [
      [{ "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36" }, "chrome/134", "macos"],
      [{ "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0" }, "edge/134", "windows"],
      [{ "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0" }, "webview2/134", "windows", "desktop_windows"],
      [{ "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/134.0.0.0 Mobile/15E148 Safari/604.1" }, "chrome_ios/134", "ios/18"],
      [{ "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/136.0 Mobile/15E148 Safari/605.1.15" }, "firefox_ios/136", "ios/18"],
      [{ "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15" }, "safari/18", "macos"],
      [{ "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148" }, "wkwebview", "ios/17"],
      [{ "User-Agent": "Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.0.0 Mobile Safari/537.36" }, "android_webview/134", "android/15"],
      [{ "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0" }, "firefox/136", "linux"],
      [{ "Sec-CH-UA": '"Google Chrome";v="135", "Not:A-Brand";v="99"', "Sec-CH-UA-Platform": '"macOS"' }, "chrome/135", "macos"],
      [{ "User-Agent": "a".repeat(20_000) }, "other", "other"],
    ]
    for (const [hdrs, expectedBrowser, expectedOs, platform] of cases) {
      expect(parseApiClientUserAgent(new Headers(hdrs), platform)).toEqual({ browser: expectedBrowser, os: expectedOs })
    }

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const rawUa = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
    const okRes = await req.raw("POST", "/api/client-errors", {
      headers: { ...SAME_ORIGIN, "User-Agent": rawUa },
      body: {
        events: [
          {
            platform: "web",
            kind: "ui_load_failed",
            appVersion: "0.1.110",
            webBuildId: "b-1",
            schemaVersion: 3,
            surface: "/c/channel",
            boundary: "conversation_resolution_error:channel_metadata",
            name: "CommunityResourceError",
            code: "load_failed",
            message: "Couldn't load this content.",
            stack: [],
            componentStack: ["at ChannelRoute", "at CommunityShell"],
            state: {
              assetPath: "/_next/static/chunks/channel-abc.js",
              digest: "NEXT_DIGEST_77",
              cause: "ApiError(502): upstream gateway error",
              httpStatus: 502,
              endpoint: "/api/community/channels/:id/messages",
              probeReason: "http_error",
            },
          },
        ],
      },
    })
    expect(okRes.status).toBe(204)
    const waePoint = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[] }
    expect(waePoint.blobs).toHaveLength(13)
    expect(waePoint.blobs[11]).toBe("chrome/134")
    expect(waePoint.blobs[12]).toBe("macos")
    const waeText = JSON.stringify(waePoint)
    expect(waeText).not.toContain(rawUa)
    expect(waeText).not.toContain("channel-abc.js")
    expect(waeText).not.toContain("ChannelRoute")
    expect(waeText).not.toContain("NEXT_DIGEST_77")

    const logLine = String(warnSpy.mock.calls[0]?.[0])
    expect(logLine).not.toContain(rawUa)
    expect(JSON.parse(logLine)).toMatchObject({
      browser: "chrome/134",
      os: "macos",
      componentStack: ["at ChannelRoute", "at CommunityShell"],
      state: {
        assetPath: "/_next/static/chunks/channel-abc.js",
        digest: "NEXT_DIGEST_77",
        cause: "ApiError(502): upstream gateway error",
        httpStatus: 502,
        endpoint: "/api/community/channels/:id/messages",
        probeReason: "http_error",
      },
    })

    // Client-spoofed browser/os and invalid assetPath/endpoint/digest MUST be rejected with 400
    for (const badEvent of [
      { platform: "web", kind: "js_error", browser: "chrome/134" },
      { platform: "web", kind: "js_error", os: "macos" },
      { platform: "web", kind: "chunk_load", state: { assetPath: "https://evil.example/a.js" } },
      { platform: "web", kind: "chunk_load", state: { assetPath: "/_next/static/../secret.js" } },
      { platform: "web", kind: "ui_load_failed", state: { endpoint: "/not-api/foo" } },
      { platform: "web", kind: "react_boundary", state: { digest: "invalid digest!" } },
    ]) {
      const badRes = await req.raw("POST", "/api/client-errors", {
        headers: SAME_ORIGIN,
        body: { events: [badEvent] },
      })
      expect(badRes.status).toBe(400)
    }
  })

  it("enforces controlled native ingestion: blocks browser-header CSRF & Cookie, accepts application/json; charset=utf-8, validates native platform/kind/semver/stack, and parses AlookNative UA", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const nativeHeaders = {
      "X-Alook-Client": "native",
      "Content-Type": "application/json; charset=utf-8",
      "User-Agent": "AlookNative/0.1.113 (macOS 15)",
    }

    // Any browser fetch header forces browser path (never falls back to native)
    for (const browserBypassHeaders of [
      { ...nativeHeaders, Origin: "https://evil.example" },
      { ...nativeHeaders, Referer: "https://evil.example/page" },
      { ...nativeHeaders, "Sec-Fetch-Site": "cross-site" },
      { ...nativeHeaders, "Sec-Fetch-Mode": "cors" },
      { ...nativeHeaders, "Sec-Fetch-Dest": "empty" },
      { ...nativeHeaders, Cookie: "session=ambient" },
      { "X-Alook-Client": "native", "Content-Type": "text/plain" },
      { "X-Alook-Client": "web", "Content-Type": "application/json" },
    ] as Record<string, string>[]) {
      const res = await req.raw("POST", "/api/client-errors", {
        headers: browserBypassHeaders,
        rawBody: JSON.stringify({
          events: [{ platform: "desktop_macos", kind: "rust_panic", appVersion: "0.1.113", message: "boom" }],
        }),
      })
      expect(res.status, JSON.stringify(browserBypassHeaders)).toBe(403)
    }
    expect(writeDataPoint).not.toHaveBeenCalled()
    expect(wsFetch).not.toHaveBeenCalled()

    // Native path rejects web platform, browser-only kind, missing/non-semver appVersion, unknown keys, >8 stack frames, and >8 KiB body
    for (const badNativeEvent of [
      { platform: "web", kind: "rust_panic", appVersion: "0.1.113" },
      { platform: "desktop_macos", kind: "js_error", appVersion: "0.1.113" },
      { platform: "desktop_macos", kind: "rust_panic" },
      { platform: "desktop_macos", kind: "rust_panic", appVersion: "not-a-semver" },
      { platform: "desktop_macos", kind: "rust_panic", appVersion: "0.1.113", userId: "u1" },
      {
        platform: "desktop_macos",
        kind: "rust_panic",
        appVersion: "0.1.113",
        stack: Array.from({ length: 9 }, (_, i) => `frame_${i} (src/lib.rs:${i + 1})`),
      },
    ]) {
      const badRes = await req.raw("POST", "/api/client-errors", {
        headers: nativeHeaders,
        rawBody: JSON.stringify({ events: [badNativeEvent] }),
      })
      expect(badRes.status, JSON.stringify(badNativeEvent)).toBe(400)
    }

    const oversizedNative = await req.raw("POST", "/api/client-errors", {
      headers: nativeHeaders,
      rawBody: JSON.stringify({
        events: [{ platform: "desktop_macos", kind: "rust_panic", appVersion: "0.1.113", message: "x".repeat(9_000) }],
      }),
    })
    expect(oversizedNative.status).toBe(413)

    // Valid native batch with application/json; charset=utf-8 -> 204, IP rate limit only, blob12=native_shell, blob13=macos/15
    wsFetch.mockClear()
    const okNative = await req.raw("POST", "/api/client-errors", {
      headers: nativeHeaders,
      rawBody: JSON.stringify({
        events: [
          {
            platform: "desktop_macos",
            kind: "rust_panic",
            appVersion: "0.1.113",
            surface: "/other",
            boundary: "rust_panic",
            name: "RustPanic",
            code: "panic_hook",
            message: "Panic at /Users/alice/src/main.rs:10",
            stack: ["alook_desktop_lib::run (src/lib.rs:79)"],
          },
          {
            platform: "desktop_macos",
            kind: "native_boot_failed",
            appVersion: "0.1.113",
            surface: "/other",
            boundary: "cache_reset",
            name: "NativeBootError",
            code: "cache_reset_timeout",
            message: "Startup web cache clear timed out",
          },
          {
            platform: "desktop_macos",
            kind: "updater_failed",
            appVersion: "0.1.113",
            surface: "/other",
            boundary: "updater",
            name: "UpdaterError",
            code: "updater_install_failed",
            message: "Signature verification failed",
          },
        ],
      }),
    })
    expect(okNative.status).toBe(204)
    expect(wsFetch).toHaveBeenCalledTimes(1)
    expect(writeDataPoint).toHaveBeenCalledTimes(3)
    const firstPoint = writeDataPoint.mock.calls[0]?.[0] as { indexes: string[]; blobs: string[] }
    expect(firstPoint.indexes[0]).toBe("desktop_macos:0.1.113:rust_panic")
    expect(firstPoint.blobs[11]).toBe("native_shell")
    expect(firstPoint.blobs[12]).toBe("macos/15")
    expect(warnSpy).toHaveBeenCalledTimes(3)
    expect(String(warnSpy.mock.calls[0]?.[0])).not.toContain("/Users/alice")

    // Native UA parsing & platform fallbacks + browser anti-spoofing
    const uaCases: Array<[Record<string, string>, ClientErrorPlatform, boolean, { browser: string; os: string }]> = [
      [{ "User-Agent": "AlookNative/0.1.113 (macOS 15)" }, "desktop_macos", true, { browser: "native_shell", os: "macos/15" }],
      [{ "User-Agent": "AlookNative/0.1.113 (macOS)" }, "desktop_macos", true, { browser: "native_shell", os: "macos" }],
      [{ "User-Agent": "AlookNative/0.1.113 (Windows)" }, "desktop_windows", true, { browser: "native_shell", os: "windows" }],
      [{ "User-Agent": "AlookNative/0.1.113 (Linux)" }, "desktop_linux", true, { browser: "native_shell", os: "linux" }],
      [{ "User-Agent": "AlookNative/0.1.101 (iOS 18)" }, "ios", true, { browser: "native_shell", os: "ios/18" }],
      [{ "User-Agent": "AlookNative/0.1.101 (Android 15)" }, "android", true, { browser: "native_shell", os: "android/15" }],
      [{ "User-Agent": "custom-client/1.0" }, "desktop_windows", true, { browser: "native_shell", os: "windows" }],
      [{ "User-Agent": "AlookNative/0.1.113 (macOS 15)" }, "web", false, { browser: "other", os: "other" }],
    ]
    for (const [hdrs, platform, nativeOnly, expected] of uaCases) {
      expect(parseApiClientUserAgent(new Headers(hdrs), platform, { nativeOnly })).toEqual(expected)
    }

    // Native path IP rate limit -> 429 before body read
    const ipLimitedEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 19 })),
      overrides: { DB: strictDb, BUG_REPORTS: strictBugReports, CLIENT_ERRORS: { writeDataPoint } as unknown as AnalyticsEngineDataset },
    })
    const rlRes = await req.raw("POST", "/api/client-errors", {
      env: ipLimitedEnv,
      headers: nativeHeaders,
      rawBody: "{invalid-json-not-read",
    })
    expect(rlRes.status).toBe(429)
    expect(rlRes.headers.get("Retry-After")).toBe("19")
  })

  it("isolates low-severity telemetry kinds (agent_runtime_error, sync_online_reconciled) to WAE + console.info(client_error_info) and NEVER logs console.warn(client_error)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const longDetail = `Not logged in for alice@example.com Bearer sk_live_secret1234 at /Users/alice/project/file.ts ${"x".repeat(400)}`
    const res = await req.raw("POST", "/api/client-errors", {
      headers: SAME_ORIGIN,
      body: {
        events: [
          {
            platform: "web",
            kind: "agent_runtime_error",
            appVersion: "0.1.114",
            webBuildId: "build-718",
            schemaVersion: 4,
            surface: "/c/work/wt_secret",
            boundary: "work_thread_runtime",
            code: "claude",
            message: longDetail,
            stack: [],
            breadcrumbs: [],
          },
          {
            platform: "web",
            kind: "sync_online_reconciled",
            appVersion: "0.1.114",
            webBuildId: "build-718",
            schemaVersion: 4,
            surface: "/c/channels/srv_1/ch_1",
            boundary: "use_user_ws",
            code: "online_manager_reconciled",
            message: "Reconciled stuck offline QueryClient onlineManager",
            stack: [],
            breadcrumbs: [],
          },
        ],
      },
    })

    expect(res.status).toBe(204)
    expect(strictDb.prepare).not.toHaveBeenCalled()
    expect(strictBugReports.put).not.toHaveBeenCalled()
    expect(writeDataPoint).toHaveBeenCalledTimes(2)
    expect((writeDataPoint.mock.calls[0]?.[0] as { indexes: string[]; blobs: string[] }).indexes[0]).toBe("web:0.1.114:agent_runtime_error")
    expect((writeDataPoint.mock.calls[0]?.[0] as { blobs: string[] }).blobs[9]).toBe("claude")
    expect((writeDataPoint.mock.calls[1]?.[0] as { indexes: string[]; blobs: string[] }).indexes[0]).toBe("web:0.1.114:sync_online_reconciled")
    expect((writeDataPoint.mock.calls[1]?.[0] as { blobs: string[] }).blobs[9]).toBe("online_manager_reconciled")

    expect(warnSpy).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
    expect(infoSpy).toHaveBeenCalledTimes(2)

    const agentLog = JSON.parse(String(infoSpy.mock.calls[0]?.[0])) as Record<string, unknown>
    expect(agentLog.event).toBe("client_error_info")
    expect(agentLog.kind).toBe("agent_runtime_error")
    expect(agentLog.code).toBe("claude")
    expect(agentLog.surface).toBe("/c/work")
    expect(String(agentLog.message).length).toBeLessThanOrEqual(256)
    expect(String(agentLog.message)).not.toContain("alice@example.com")
    expect(String(agentLog.message)).not.toContain("sk_live_secret1234")
    expect(String(agentLog.message)).not.toContain("/Users/alice")

    const syncLog = JSON.parse(String(infoSpy.mock.calls[1]?.[0])) as Record<string, unknown>
    expect(syncLog.event).toBe("client_error_info")
    expect(syncLog.kind).toBe("sync_online_reconciled")
    expect(syncLog.code).toBe("online_manager_reconciled")
    expect(syncLog.surface).toBe("/c/channel")

    // Existing error kinds continue using console.warn + event: "client_error" unchanged
    const normalRes = await req.raw("POST", "/api/client-errors", {
      headers: SAME_ORIGIN,
      body: {
        events: [{ platform: "web", kind: "js_error", message: "regular boom" }],
      },
    })
    expect(normalRes.status).toBe(204)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect((JSON.parse(String(warnSpy.mock.calls[0]?.[0])) as Record<string, unknown>).event).toBe("client_error")
    expect(infoSpy).toHaveBeenCalledTimes(2)

    // Native-only path accepts low-severity daemon_lifecycle_event and routes to client_error_info
    const nativeLifecycle = await req.raw("POST", "/api/client-errors", {
      headers: {
        "X-Alook-Client": "native",
        "User-Agent": "AlookNative/0.1.114 (macOS 15)",
        "Content-Type": "application/json",
      },
      rawBody: JSON.stringify({
        events: [{
          platform: "desktop_macos",
          kind: "daemon_lifecycle_event",
          appVersion: "0.1.114",
          surface: "/c",
          boundary: "desktop_daemon_lifecycle",
          code: "cleanup_partial_fail",
          message: "event=cleanup_partial_fail source=managed",
        }],
      }),
    })
    expect(nativeLifecycle.status).toBe(204)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(infoSpy).toHaveBeenCalledTimes(3)
    const lifecycleLog = JSON.parse(String(infoSpy.mock.calls[2]?.[0])) as Record<string, unknown>
    expect(lifecycleLog.event).toBe("client_error_info")
    expect(lifecycleLog.kind).toBe("daemon_lifecycle_event")
    expect(lifecycleLog.code).toBe("cleanup_partial_fail")

    // Native-only path still rejects browser-only low-severity kinds
    const nativeReject = await req.raw("POST", "/api/client-errors", {
      headers: { "X-Alook-Client": "native", "Content-Type": "application/json" },
      rawBody: JSON.stringify({
        events: [{ platform: "desktop_macos", kind: "agent_runtime_error", appVersion: "0.1.114" }],
      }),
    })
    expect(nativeReject.status).toBe(400)
  })

  it("ingests unified Web boot_timing strictly as low-severity client_error_info, rejects native boot_timing, and rejects non-allowlisted timing fields", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    // Native header path rejects boot_timing (boot_timing is strictly emitted once by Web with receipt metrics).
    const nativeRes = await req.raw("POST", "/api/client-errors", {
      headers: {
        "X-Alook-Client": "native",
        "Content-Type": "application/json",
        "User-Agent": "AlookNative/0.1.114 (Windows)",
      },
      rawBody: JSON.stringify({
        events: [
          {
            platform: "desktop_windows",
            kind: "boot_timing",
            appVersion: "0.1.114",
            surface: "/other",
            boundary: "desktop_runtime_boot",
            code: "first_pair",
            message: "Desktop boot completed",
            stack: [],
            breadcrumbs: [],
            state: {
              bootKind: "first_pair",
              bootTotalMs: 3420,
            },
          },
        ],
      }),
    })
    expect(nativeRes.status).toBe(400)

    const webRes = await req.raw("POST", "/api/client-errors", {
      headers: SAME_ORIGIN,
      body: {
        events: [
          {
            platform: "desktop_windows",
            kind: "boot_timing",
            appVersion: "0.1.114",
            webBuildId: "build-1",
            schemaVersion: 4,
            surface: "/c",
            boundary: "desktop_runtime_boot",
            code: "first_pair",
            message: "Desktop boot completed",
            stack: [],
            breadcrumbs: [],
            state: {
              bootKind: "first_pair",
              bootTotalMs: 3420,
              pathRefreshMs: 38,
              pathSource: "reg",
              discoveryTotalMs: 520,
              healthyCount: 2,
              slowestProbeId: "claude",
              slowestProbeMs: 490,
            },
          },
        ],
      },
    })
    expect(webRes.status).toBe(204)

    expect(warnSpy).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)

    const webLog = JSON.parse(String(infoSpy.mock.calls[0]?.[0])) as Record<string, unknown>
    expect(webLog.event).toBe("client_error_info")
    expect(webLog.kind).toBe("boot_timing")
    expect(webLog.boundary).toBe("desktop_runtime_boot")
    expect(webLog.state).toEqual({
      bootKind: "first_pair",
      bootTotalMs: 3420,
      pathRefreshMs: 38,
      pathSource: "reg",
      discoveryTotalMs: 520,
      healthyCount: 2,
      slowestProbeId: "claude",
      slowestProbeMs: 490,
    })
    const waePoint = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[]; doubles: number[] }
    expect(waePoint.blobs[5]).toBe("boot_timing")
    expect(waePoint.blobs[6]).toBe("desktop_runtime_boot")
    expect(waePoint.doubles[1]).toBe(3420)

    // Non-allowlisted enum values (paths, usernames, tokens) MUST fail strict schema validation with 400.
    for (const badState of [
      { bootKind: "/Users/alice" },
      { pathSource: "C:\\Users\\bob" },
      { slowestProbeId: "cmk_secret_token" },
      { pathRefreshMs: -1 },
      { healthyCount: 1.5 },
    ]) {
      const badRes = await req.raw("POST", "/api/client-errors", {
        headers: SAME_ORIGIN,
        body: {
          events: [{ platform: "desktop_windows", kind: "boot_timing", state: badState }],
        },
      })
      expect(badRes.status, JSON.stringify(badState)).toBe(400)
    }
  })

  it("ingests Web-only low-severity daemon_update_outcome and external_bridge_reused with WAE tail-append and strict zero-PII validation", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    // Strictly Web/client-only: native-only header path MUST reject both kinds with 400.
    for (const kind of ["daemon_update_outcome", "external_bridge_reused"]) {
      const nativeRes = await req.raw("POST", "/api/client-errors", {
        headers: {
          "X-Alook-Client": "native",
          "Content-Type": "application/json",
          "User-Agent": "AlookNative/0.1.114 (macOS 15)",
        },
        rawBody: JSON.stringify({
          events: [{ platform: "desktop_macos", kind, appVersion: "0.1.114" }],
        }),
      })
      expect(nativeRes.status, kind).toBe(400)
    }

    const res = await req.raw("POST", "/api/client-errors", {
      headers: SAME_ORIGIN,
      body: {
        events: [
          {
            platform: "desktop_macos",
            kind: "external_bridge_reused",
            appVersion: "0.1.114",
            webBuildId: "build-1",
            schemaVersion: 4,
            surface: "/c",
            boundary: "desktop_runtime_boot",
            code: "external_bridge_reused",
            message: "Desktop reused running external daemon bridge",
            stack: [],
            breadcrumbs: [],
            state: {
              installSource: "external",
              durationMs: 42,
            },
          },
          {
            platform: "web",
            kind: "daemon_update_outcome",
            appVersion: "0.1.114",
            webBuildId: "build-1",
            schemaVersion: 4,
            surface: "/c",
            boundary: "machine_update",
            code: "updated",
            message: "Daemon update outcome",
            stack: [],
            breadcrumbs: [],
            state: {
              updateOutcome: "updated",
              installSource: "managed",
              fromVersion: "0.1.114",
              toVersion: "0.1.115",
              durationMs: 4200,
            },
          },
        ],
      },
    })
    expect(res.status).toBe(204)
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
    expect(infoSpy).toHaveBeenCalledTimes(2)
    expect(writeDataPoint).toHaveBeenCalledTimes(2)

    // Verify WAE tail-append ONLY: indices 0..12 and doubles 0..1 remain unshifted!
    const bridgeWae = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[]; doubles: number[] }
    expect(bridgeWae.blobs).toHaveLength(15)
    expect(bridgeWae.blobs[5]).toBe("external_bridge_reused")
    expect(bridgeWae.blobs[6]).toBe("desktop_runtime_boot")
    expect(bridgeWae.blobs[13]).toBe("")
    expect(bridgeWae.blobs[14]).toBe("external")
    expect(bridgeWae.doubles).toEqual([1, 0, 42])

    const updateWae = writeDataPoint.mock.calls[1]?.[0] as { blobs: string[]; doubles: number[] }
    expect(updateWae.blobs).toHaveLength(15)
    expect(updateWae.blobs[5]).toBe("daemon_update_outcome")
    expect(updateWae.blobs[6]).toBe("machine_update")
    expect(updateWae.blobs[13]).toBe("updated")
    expect(updateWae.blobs[14]).toBe("managed")
    expect(updateWae.doubles).toEqual([1, 0, 4200])

    const log0 = JSON.parse(String(infoSpy.mock.calls[0]?.[0])) as Record<string, unknown>
    expect(log0.event).toBe("client_error_info")
    expect(log0.kind).toBe("external_bridge_reused")
    const log1 = JSON.parse(String(infoSpy.mock.calls[1]?.[0])) as Record<string, unknown>
    expect(log1.event).toBe("client_error_info")
    expect(log1.kind).toBe("daemon_update_outcome")
    expect(log1.state).toEqual({
      updateOutcome: "updated",
      installSource: "managed",
      fromVersion: "0.1.114",
      toVersion: "0.1.115",
      durationMs: 4200,
    })

    // Reject non-allowlisted enums, raw paths, machine IDs, non-semver, or float/negative durationMs.
    for (const badState of [
      { updateOutcome: "cm_machine123" },
      { installSource: "/home/alice/.alook" },
      { fromVersion: "v0.1.114" },
      { toVersion: "not-semver" },
      { durationMs: -5 },
      { durationMs: 12.5 },
      { machineId: "cm_leak0001" },
    ]) {
      const badRes = await req.raw("POST", "/api/client-errors", {
        headers: SAME_ORIGIN,
        body: { events: [{ platform: "web", kind: "daemon_update_outcome", state: badState }] },
      })
      expect(badRes.status, JSON.stringify(badState)).toBe(400)
    }
  })

  it("accepts valid shellVersion and ipcFailureReason in state without shifting WAE indices and rejects malformed values with 400", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const res = await req.raw("POST", "/api/client-errors", {
      headers: SAME_ORIGIN,
      body: {
        events: [
          {
            platform: "desktop_macos",
            kind: "native_boot_failed",
            appVersion: "0.1.116",
            webBuildId: "build-1",
            schemaVersion: 4,
            surface: "/c",
            boundary: "desktop_runtime_boot",
            code: "ipc_timeout",
            message: "Desktop runtime boot IPC failed",
            stack: [],
            breadcrumbs: [],
            state: {
              shellVersion: "0.1.116",
              ipcFailureReason: "ipc_timeout",
            },
          },
        ],
      },
    })
    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    const waePoint = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[]; doubles: number[] }
    expect(waePoint.blobs).toHaveLength(13)
    expect(waePoint.blobs[5]).toBe("native_boot_failed")
    expect(waePoint.blobs[9]).toBe("ipc_timeout")
    expect(waePoint.doubles).toEqual([1, 0])
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const parsedLog = JSON.parse(String(warnSpy.mock.calls[0]?.[0])) as Record<string, unknown>
    expect(parsedLog.state).toEqual({
      shellVersion: "0.1.116",
      ipcFailureReason: "ipc_timeout",
    })

    for (const badState of [
      { shellVersion: "not-semver" },
      { shellVersion: "/Users/alice/app" },
      { shellVersion: "0.1.116".repeat(8) },
      { ipcFailureReason: "raw_error_message" },
      { ipcFailureReason: "" },
    ]) {
      const badRes = await req.raw("POST", "/api/client-errors", {
        headers: SAME_ORIGIN,
        body: { events: [{ platform: "desktop_macos", kind: "native_boot_failed", state: badState }] },
      })
      expect(badRes.status, JSON.stringify(badState)).toBe(400)
    }
  })
})
