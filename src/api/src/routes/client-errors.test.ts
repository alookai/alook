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
const NATIVE_HEADERS = {
  "X-Alook-Client": "native",
  "Content-Type": "application/json; charset=utf-8",
  "User-Agent": "AlookNative/0.1.113 (macOS 15)",
}

function makeSessionCookie(secret: string, token: string, user: { id: string; email: string }): string {
  const expiresAt = Date.now() + 60_000
  const session = {
    version: "1",
    session: { token, expiresAt },
    user: { id: user.id, email: user.email, isBot: false, deletedAt: null },
  }
  const signingInput = JSON.stringify({ ...session, expiresAt })
  const sig = createHmac("sha256", secret).update(signingInput).digest("base64url")
  const encoded = Buffer.from(JSON.stringify({ session, expiresAt, signature: sig }), "utf8").toString("base64url")
  return `${makeSignedSessionCookie(secret, token)}; __Secure-better-auth.session_data=${encoded}`
}

function makeStrictZeroBinding<T>(methods: readonly string[], msg: string): T {
  const fail = () => {
    throw new Error(msg)
  }
  return Object.fromEntries(methods.map((m) => [m, vi.fn(fail)])) as unknown as T
}

function expectRedacted(text: string, forbidden: readonly string[]) {
  for (const snippet of forbidden) {
    expect(text).not.toContain(snippet)
  }
}

function parseLoggedJson(spy: { mock: { calls: unknown[][] } }, index = 0): Record<string, unknown> {
  return JSON.parse(String(spy.mock.calls[index]?.[0])) as Record<string, unknown>
}

type WsFetchFn = NonNullable<NonNullable<Parameters<typeof makeApiEnv>[1]>["wsFetch"]>

describe("POST /api/client-errors", () => {
  let writeDataPoint: ReturnType<typeof vi.fn>
  let strictDb: D1Database
  let strictBugReports: R2Bucket
  let wsFetch: ReturnType<typeof vi.fn<WsFetchFn>>
  let env: ApiEnv
  let req: ReturnType<typeof createRouteRequester>

  const makeStrictEnv = (customWsFetch: WsFetchFn = wsFetch, customWrite = writeDataPoint) =>
    makeApiEnv(SECRET, {
      wsFetch: customWsFetch,
      overrides: {
        DB: strictDb,
        BUG_REPORTS: strictBugReports,
        CLIENT_ERRORS: { writeDataPoint: customWrite } as unknown as AnalyticsEngineDataset,
      },
    })

  const postEvents = (
    events: unknown[],
    opts?: { headers?: Record<string, string>; env?: ApiEnv; extraBody?: Record<string, unknown> },
  ) =>
    req.raw("POST", "/api/client-errors", {
      env: opts?.env,
      headers: opts?.headers ?? SAME_ORIGIN,
      body: { events, ...opts?.extraBody },
    })

  const postNativeEvents = (
    events: unknown[],
    headers: Record<string, string> = NATIVE_HEADERS,
    envOverride?: ApiEnv,
  ) =>
    req.raw("POST", "/api/client-errors", {
      env: envOverride,
      headers,
      rawBody: JSON.stringify({ events }),
    })

  const spyLogs = () => ({
    warnSpy: vi.spyOn(console, "warn").mockImplementation(() => {}),
    infoSpy: vi.spyOn(console, "info").mockImplementation(() => {}),
    errSpy: vi.spyOn(console, "error").mockImplementation(() => {}),
  })

  beforeEach(() => {
    resetApiClientErrorLogSamplingForTests()
    writeDataPoint = vi.fn()
    strictDb = makeStrictZeroBinding<D1Database>(
      ["prepare", "batch", "exec", "dump", "withSession"],
      "D1 must never be touched by client error ingestion",
    )
    strictBugReports = makeStrictZeroBinding<R2Bucket>(
      ["get", "put", "head", "delete", "list"],
      "BUG_REPORTS R2 must never be touched by Phase 1 client error ingestion",
    )
    wsFetch = vi.fn<WsFetchFn>(async () => Response.json({ allowed: true }))
    env = makeStrictEnv()
    req = createRouteRequester(app, SECRET, { makeEnv: () => env })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("enforces Origin and Sec-Fetch-Site !== cross-site 403 BEFORE body read", async () => {
    const { warnSpy } = spyLogs()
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
    const { warnSpy, errSpy } = spyLogs()
    const jsonHeaders = { ...SAME_ORIGIN, "Content-Type": "application/json" }

    const rawCases: Array<[string, number]> = [
      [JSON.stringify({ events: [{ platform: "web", kind: "js_error", message: "SECRET_OVERSIZE_".repeat(600) }] }), 413],
      ["{SECRET_MALFORMED_BODY", 400],
    ]
    for (const [rawBody, status] of rawCases) {
      const res = await req.raw("POST", "/api/client-errors", { headers: jsonHeaders, rawBody })
      expect(res.status).toBe(status)
    }

    const badPayloads: Array<Record<string, unknown>> = [
      { events: [{ platform: "web", kind: "js_error" }], extraKey: "SECRET_EXTRA" },
      { events: [{ platform: "web", kind: "js_error", userId: "usr_leak" }] },
      { events: [{ platform: "web", kind: "js_error", state: { swState: "activated", extra: "bad" } }] },
      { events: Array.from({ length: 6 }, () => ({ platform: "web", kind: "js_error" })) },
      { events: [] },
    ]
    for (const body of badPayloads) {
      const res = await req.raw("POST", "/api/client-errors", { headers: SAME_ORIGIN, body })
      expect(res.status).toBe(400)
    }

    expect(writeDataPoint).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
  })

  it("double-redacts secrets, writes WAE CLIENT_ERRORS (<512B blobs, <=96B index, zero userId/actorId/anon_*), emits console.warn (not console.error), and uses 0 D1/R2", async () => {
    const { warnSpy, errSpy } = spyLogs()
    const cookie = makeSessionCookie(SECRET, "tok_human", { id: "usr_private_999", email: "private@example.com" })

    const res = await postEvents(
      [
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
          message:
            "Fail alice@example.com Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig12345 "
            + "alook_secret_key /Users/alice/app.ts #access_token=abc /c/invite/invTok99 /p/pageTok99",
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
      { headers: { ...SAME_ORIGIN, Cookie: cookie } },
    )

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

    expectRedacted(JSON.stringify(waePoint), ["usr_private_999", "private@example.com", "anon_", "srv_secret"])

    expect(errSpy).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const logLine = String(warnSpy.mock.calls[0]?.[0])
    expectRedacted(logLine, [
      "usr_private_999",
      "alice@example.com",
      "alook_secret_key",
      "/Users/alice",
      "/home/bob",
      "#access_token=",
      "#target=",
      "invTok99",
      "pageTok99",
      "srv_secret",
    ])
    const parsedLog = parseLoggedJson(warnSpy)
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
    const { warnSpy } = spyLogs()
    const ipLimitedEnv = makeStrictEnv(vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 17 })))
    const ipRes = await postEvents([{ platform: "web", kind: "js_error", message: "SECRET_RL_BODY" }], { env: ipLimitedEnv })
    expect(ipRes.status).toBe(429)
    expect(ipRes.headers.get("Retry-After")).toBe("17")
    expect(warnSpy).not.toHaveBeenCalled()

    let callNum = 0
    const userLimitedEnv = makeStrictEnv(
      vi.fn(async () => {
        callNum += 1
        return callNum === 1 ? Response.json({ allowed: true }) : Response.json({ allowed: false, retryAfterSec: 23 })
      }),
    )
    const cookie = makeSessionCookie(SECRET, "tok_u", { id: "usr_rl_1", email: "u@example.com" })
    const userRes = await postEvents([{ platform: "web", kind: "js_error" }], {
      env: userLimitedEnv,
      headers: { ...SAME_ORIGIN, Cookie: cookie },
    })
    expect(userRes.status).toBe(429)
    expect(userRes.headers.get("Retry-After")).toBe("23")

    const brokenEnv = makeStrictEnv(
      vi.fn(async () => {
        throw new Error("DO offline")
      }),
      vi.fn(() => {
        throw new Error("WAE unavailable")
      }),
    )
    const failOpenRes = await postEvents([{ platform: "web", kind: "js_error", message: "ok" }], { env: brokenEnv })
    expect(failOpenRes.status).toBe(204)
  })

  it("samples and deduplicates repeated structured console.warn logs", async () => {
    const { warnSpy } = spyLogs()
    for (let i = 0; i < 21; i += 1) {
      const res = await postEvents([{ platform: "web", kind: "js_error", fingerprint: "fp_same_0001", message: "boom" }])
      expect(res.status).toBe(204)
    }
    expect(writeDataPoint).toHaveBeenCalledTimes(21)
    expect(warnSpy).toHaveBeenCalledTimes(2)
    expect(parseLoggedJson(warnSpy, 1).suppressedCount).toBe(19)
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

    const { warnSpy } = spyLogs()
    const rawUa = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
    const okRes = await postEvents(
      [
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
      { headers: { ...SAME_ORIGIN, "User-Agent": rawUa } },
    )
    expect(okRes.status).toBe(204)
    const waePoint = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[] }
    expect(waePoint.blobs).toHaveLength(13)
    expect(waePoint.blobs[11]).toBe("chrome/134")
    expect(waePoint.blobs[12]).toBe("macos")
    expectRedacted(JSON.stringify(waePoint), [rawUa, "channel-abc.js", "ChannelRoute", "NEXT_DIGEST_77"])

    const logLine = String(warnSpy.mock.calls[0]?.[0])
    expect(logLine).not.toContain(rawUa)
    expect(parseLoggedJson(warnSpy)).toMatchObject({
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
      expect((await postEvents([badEvent])).status).toBe(400)
    }
  })

  it("enforces controlled native ingestion: blocks browser-header CSRF & Cookie, accepts application/json; charset=utf-8, validates native platform/kind/semver/stack, and parses AlookNative UA", async () => {
    const { warnSpy } = spyLogs()

    // Any browser fetch header forces browser path (never falls back to native)
    for (const browserBypassHeaders of [
      { ...NATIVE_HEADERS, Origin: "https://evil.example" },
      { ...NATIVE_HEADERS, Referer: "https://evil.example/page" },
      { ...NATIVE_HEADERS, "Sec-Fetch-Site": "cross-site" },
      { ...NATIVE_HEADERS, "Sec-Fetch-Mode": "cors" },
      { ...NATIVE_HEADERS, "Sec-Fetch-Dest": "empty" },
      { ...NATIVE_HEADERS, Cookie: "session=ambient" },
      { "X-Alook-Client": "native", "Content-Type": "text/plain" },
      { "X-Alook-Client": "web", "Content-Type": "application/json" },
    ] as Record<string, string>[]) {
      const res = await postNativeEvents(
        [{ platform: "desktop_macos", kind: "rust_panic", appVersion: "0.1.113", message: "boom" }],
        browserBypassHeaders,
      )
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
      const badRes = await postNativeEvents([badNativeEvent])
      expect(badRes.status, JSON.stringify(badNativeEvent)).toBe(400)
    }

    const oversizedNative = await postNativeEvents([
      { platform: "desktop_macos", kind: "rust_panic", appVersion: "0.1.113", message: "x".repeat(9_000) },
    ])
    expect(oversizedNative.status).toBe(413)

    // Valid native batch with application/json; charset=utf-8 -> 204, IP rate limit only, blob12=native_shell, blob13=macos/15
    wsFetch.mockClear()
    const okNative = await postNativeEvents([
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
    ])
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
      [{ "User-Agent": "AlookNative/26.12.2802 (iOS 18)" }, "ios", true, { browser: "native_shell", os: "ios/18" }],
      [
        { "User-Agent": "AlookNative/26.12.2804 (macOS 15)" },
        "desktop_macos",
        true,
        { browser: "native_shell", os: "macos/15" },
      ],
      [
        { "User-Agent": "AlookNative/26.12.2804-rc.1 (Android 16)" },
        "android",
        true,
        { browser: "native_shell", os: "android/16" },
      ],
      [{ "User-Agent": "AlookNative/0.1.101 (Android 15)" }, "android", true, { browser: "native_shell", os: "android/15" }],
      [{ "User-Agent": "custom-client/1.0" }, "desktop_windows", true, { browser: "native_shell", os: "windows" }],
      [{ "User-Agent": "AlookNative/0.1.113 (macOS 15)" }, "web", false, { browser: "other", os: "other" }],
    ]
    for (const [hdrs, platform, nativeOnly, expected] of uaCases) {
      expect(parseApiClientUserAgent(new Headers(hdrs), platform, { nativeOnly })).toEqual(expected)
    }

    // CalVer native ingestion preserves OS major version end-to-end in WAE blobs
    writeDataPoint.mockClear()
    const calverNativeRes = await postNativeEvents(
      [
        {
          platform: "ios",
          kind: "webview_terminated",
          appVersion: "26.12.2802",
          surface: "/c/me",
          boundary: "webview_recovery",
          name: "WebViewTerminated",
          code: "render_process_exited",
          message: "WebView content process terminated",
          state: { recoveryAttempt: 1 },
        },
      ],
      {
        "X-Alook-Client": "native",
        "Content-Type": "application/json",
        "User-Agent": "AlookNative/26.12.2802 (iOS 18)",
      },
    )
    expect(calverNativeRes.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    const calverPoint = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[] }
    expect(calverPoint.blobs[1]).toBe("26.12.2802")
    expect(calverPoint.blobs[11]).toBe("native_shell")
    expect(calverPoint.blobs[12]).toBe("ios/18")

    // Native path IP rate limit -> 429 before body read
    const ipLimitedEnv = makeStrictEnv(vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 19 })))
    const rlRes = await req.raw("POST", "/api/client-errors", {
      env: ipLimitedEnv,
      headers: NATIVE_HEADERS,
      rawBody: "{invalid-json-not-read",
    })
    expect(rlRes.status).toBe(429)
    expect(rlRes.headers.get("Retry-After")).toBe("19")
  })

  it("isolates low-severity telemetry kinds (agent_runtime_error, sync_online_reconciled) to WAE + console.info(client_error_info) and NEVER logs console.warn(client_error)", async () => {
    const { warnSpy, infoSpy, errSpy } = spyLogs()
    const longDetail = `Not logged in for alice@example.com Bearer sk_live_secret1234 at /Users/alice/project/file.ts ${"x".repeat(400)}`
    const res = await postEvents([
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
    ])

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

    const agentLog = parseLoggedJson(infoSpy, 0)
    expect(agentLog).toMatchObject({ event: "client_error_info", kind: "agent_runtime_error", code: "claude", surface: "/c/work" })
    expect(String(agentLog.message).length).toBeLessThanOrEqual(256)
    expectRedacted(String(agentLog.message), ["alice@example.com", "sk_live_secret1234", "/Users/alice"])

    expect(parseLoggedJson(infoSpy, 1)).toMatchObject({
      event: "client_error_info",
      kind: "sync_online_reconciled",
      code: "online_manager_reconciled",
      surface: "/c/channel",
    })

    // Existing error kinds continue using console.warn + event: "client_error" unchanged
    const normalRes = await postEvents([{ platform: "web", kind: "js_error", message: "regular boom" }])
    expect(normalRes.status).toBe(204)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(parseLoggedJson(warnSpy).event).toBe("client_error")
    expect(infoSpy).toHaveBeenCalledTimes(2)

    // Native-only path accepts low-severity daemon_lifecycle_event and routes to client_error_info
    const nativeLifecycle = await postNativeEvents(
      [
        {
          platform: "desktop_macos",
          kind: "daemon_lifecycle_event",
          appVersion: "0.1.114",
          surface: "/c",
          boundary: "desktop_daemon_lifecycle",
          code: "cleanup_partial_fail",
          message: "event=cleanup_partial_fail source=managed",
        },
      ],
      { "X-Alook-Client": "native", "User-Agent": "AlookNative/0.1.114 (macOS 15)", "Content-Type": "application/json" },
    )
    expect(nativeLifecycle.status).toBe(204)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(infoSpy).toHaveBeenCalledTimes(3)
    expect(parseLoggedJson(infoSpy, 2)).toMatchObject({
      event: "client_error_info",
      kind: "daemon_lifecycle_event",
      code: "cleanup_partial_fail",
    })

    // Native-only path still rejects browser-only low-severity kinds
    const nativeReject = await postNativeEvents(
      [{ platform: "desktop_macos", kind: "agent_runtime_error", appVersion: "0.1.114" }],
      { "X-Alook-Client": "native", "Content-Type": "application/json" },
    )
    expect(nativeReject.status).toBe(400)
  })

  it("ingests unified Web boot_timing strictly as low-severity client_error_info, rejects native boot_timing, and rejects non-allowlisted timing fields", async () => {
    const { warnSpy, infoSpy, errSpy } = spyLogs()
    const bootBase = {
      platform: "desktop_windows",
      kind: "boot_timing",
      appVersion: "0.1.114",
      boundary: "desktop_runtime_boot",
      code: "first_pair",
      message: "Desktop boot completed",
      stack: [],
      breadcrumbs: [],
    }

    // Native header path rejects boot_timing (boot_timing is strictly emitted once by Web with receipt metrics).
    const nativeRes = await postNativeEvents(
      [{ ...bootBase, surface: "/other", state: { bootKind: "first_pair", bootTotalMs: 3420 } }],
      { "X-Alook-Client": "native", "Content-Type": "application/json", "User-Agent": "AlookNative/0.1.114 (Windows)" },
    )
    expect(nativeRes.status).toBe(400)

    const bootState = {
      bootKind: "first_pair",
      bootTotalMs: 3420,
      pathRefreshMs: 38,
      pathSource: "reg",
      discoveryTotalMs: 520,
      healthyCount: 2,
      slowestProbeId: "claude",
      slowestProbeMs: 490,
    }
    const webRes = await postEvents([{ ...bootBase, webBuildId: "build-1", schemaVersion: 4, surface: "/c", state: bootState }])
    expect(webRes.status).toBe(204)

    expect(warnSpy).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)

    expect(parseLoggedJson(infoSpy)).toMatchObject({
      event: "client_error_info",
      kind: "boot_timing",
      boundary: "desktop_runtime_boot",
      state: bootState,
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
      const badRes = await postEvents([{ platform: "desktop_windows", kind: "boot_timing", state: badState }])
      expect(badRes.status, JSON.stringify(badState)).toBe(400)
    }
  })

  it("ingests Web-only low-severity daemon_update_outcome and external_bridge_reused with WAE tail-append and strict zero-PII validation", async () => {
    const { warnSpy, infoSpy, errSpy } = spyLogs()

    // Strictly Web/client-only: native-only header path MUST reject both kinds with 400.
    for (const kind of ["daemon_update_outcome", "external_bridge_reused"]) {
      const nativeRes = await postNativeEvents(
        [{ platform: "desktop_macos", kind, appVersion: "0.1.114" }],
        { "X-Alook-Client": "native", "Content-Type": "application/json", "User-Agent": "AlookNative/0.1.114 (macOS 15)" },
      )
      expect(nativeRes.status, kind).toBe(400)
    }

    const updateState = {
      updateOutcome: "updated",
      installSource: "managed",
      fromVersion: "0.1.114",
      toVersion: "0.1.115",
      durationMs: 4200,
    }
    const res = await postEvents([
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
        state: { installSource: "external", durationMs: 42 },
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
        state: updateState,
      },
    ])
    expect(res.status).toBe(204)
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
    expect(infoSpy).toHaveBeenCalledTimes(2)
    expect(writeDataPoint).toHaveBeenCalledTimes(2)

    // Verify WAE tail-append ONLY: indices 0..12 and doubles 0..1 remain unshifted!
    const bridgeWae = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[]; doubles: number[] }
    expect(bridgeWae.blobs).toHaveLength(15)
    expect([bridgeWae.blobs[5], bridgeWae.blobs[6], bridgeWae.blobs[13], bridgeWae.blobs[14]]).toEqual([
      "external_bridge_reused",
      "desktop_runtime_boot",
      "",
      "external",
    ])
    expect(bridgeWae.doubles).toEqual([1, 0, 42])

    const updateWae = writeDataPoint.mock.calls[1]?.[0] as { blobs: string[]; doubles: number[] }
    expect(updateWae.blobs).toHaveLength(15)
    expect([updateWae.blobs[5], updateWae.blobs[6], updateWae.blobs[13], updateWae.blobs[14]]).toEqual([
      "daemon_update_outcome",
      "machine_update",
      "updated",
      "managed",
    ])
    expect(updateWae.doubles).toEqual([1, 0, 4200])

    expect(parseLoggedJson(infoSpy, 0)).toMatchObject({ event: "client_error_info", kind: "external_bridge_reused" })
    expect(parseLoggedJson(infoSpy, 1)).toMatchObject({
      event: "client_error_info",
      kind: "daemon_update_outcome",
      state: updateState,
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
      const badRes = await postEvents([{ platform: "web", kind: "daemon_update_outcome", state: badState }])
      expect(badRes.status, JSON.stringify(badState)).toBe(400)
    }
  })

  it("accepts valid shellVersion and ipcFailureReason in state without shifting WAE indices and rejects malformed values with 400", async () => {
    const { warnSpy } = spyLogs()
    const state = { shellVersion: "0.1.116", ipcFailureReason: "ipc_timeout" }
    const res = await postEvents([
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
        state,
      },
    ])
    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    const waePoint = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[]; doubles: number[] }
    expect(waePoint.blobs).toHaveLength(20)
    expect(waePoint.blobs[5]).toBe("native_boot_failed")
    expect(waePoint.blobs[9]).toBe("ipc_timeout")
    expect(waePoint.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
    expect(waePoint.blobs[19]).toBe("ipc_timeout")
    expect(waePoint.doubles).toEqual([1, 0])
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(parseLoggedJson(warnSpy).state).toEqual(state)

    for (const badState of [
      { shellVersion: "not-semver" },
      { shellVersion: "/Users/alice/app" },
      { shellVersion: "0.1.116".repeat(8) },
      { ipcFailureReason: "raw_error_message" },
      { ipcFailureReason: "" },
    ]) {
      const badRes = await postEvents([{ platform: "desktop_macos", kind: "native_boot_failed", state: badState }])
      expect(badRes.status, JSON.stringify(badState)).toBe(400)
    }
  })

  it("populates WAE blob20 boot_detail for desktop boot events without shifting blobs[0..12]", async () => {
    spyLogs()
    const res = await postEvents([
      {
        platform: "desktop_macos",
        kind: "native_boot_failed",
        appVersion: "26.12.3002",
        webBuildId: "build-1",
        schemaVersion: 4,
        surface: "/c",
        boundary: "desktop_runtime_boot",
        code: "discovery_unknown",
        message: "Desktop local daemon discovery unknown (bridge_unavailable)",
        stack: [],
        breadcrumbs: [],
        state: { stallStage: "bridge_verify", probeReason: "bridge_unavailable" },
      },
      {
        platform: "desktop_windows",
        kind: "ui_retry",
        appVersion: "26.12.3002",
        webBuildId: "build-1",
        schemaVersion: 4,
        surface: "/c",
        boundary: "desktop_runtime_boot",
        code: "ui_retry",
        message: "Desktop runtime boot retry (bridge_unavailable)",
        stack: [],
        breadcrumbs: [],
        state: { stallStage: "bridge_verify", probeReason: "bridge_unavailable" },
      },
      {
        platform: "desktop_linux",
        kind: "boot_stall",
        appVersion: "26.12.3002",
        webBuildId: "build-1",
        schemaVersion: 4,
        surface: "/c",
        boundary: "desktop_runtime_boot",
        code: "boot_stall",
        message: "Desktop boot stalled",
        stack: [],
        breadcrumbs: [],
        state: { stallStage: "local_discovery" },
      },
      {
        platform: "desktop_macos",
        kind: "ui_retry",
        appVersion: "26.12.3002",
        webBuildId: "build-1",
        schemaVersion: 4,
        surface: "/c",
        boundary: "desktop_runtime_boot",
        code: "ui_retry",
        message: "Desktop runtime boot retry",
        stack: [],
        breadcrumbs: [],
      },
    ])
    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(4)

    const points = writeDataPoint.mock.calls.map(
      (call) => call[0] as { blobs: string[]; doubles: number[] },
    )
    expect(points[0]!.blobs).toHaveLength(20)
    expect(points[0]!.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
    expect(points[0]!.blobs[19]).toBe("bridge_verify:bridge_unavailable")
    expect(points[0]!.doubles).toEqual([1, 0])

    expect(points[1]!.blobs).toHaveLength(20)
    expect(points[1]!.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
    expect(points[1]!.blobs[19]).toBe("bridge_verify:bridge_unavailable")
    expect(points[1]!.doubles).toEqual([1, 0])

    expect(points[2]!.blobs).toHaveLength(20)
    expect(points[2]!.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
    expect(points[2]!.blobs[19]).toBe("local_discovery")
    expect(points[2]!.doubles).toEqual([1, 0])

    expect(points[3]!.blobs).toHaveLength(13)
    expect(points[3]!.doubles).toEqual([1, 0])
  })

  it("populates WAE blob20 with 0-PII native crash summary for MXCrashDiagnostic without leaking UUIDs or paths", async () => {
    spyLogs()
    const res = await postNativeEvents(
      [
        {
          platform: "ios",
          kind: "native_exception",
          appVersion: "26.12.3002",
          surface: "/other",
          boundary: "ios_metrickit",
          name: "MXCrashDiagnostic",
          code: "metrickit_crash",
          message: "signal=6 exc=6 code=0 Abort trap",
          stack: [
            "libsystem_kernel.dylib [550E8400-E29B-41D4-A716-446655440000] +0x10",
            "Alook [550E8400-E29B-41D4-A716-446655440000] +0x1a2b3c",
          ],
        },
      ],
      {
        "X-Alook-Client": "native",
        "Content-Type": "application/json",
        "User-Agent": "AlookNative/26.12.3002 (iOS 26)",
      },
    )
    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    const point = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[]; doubles: number[] }
    expect(point.blobs).toHaveLength(20)
    expect(point.blobs[0]).toBe("ios")
    expect(point.blobs[5]).toBe("native_exception")
    expect(point.blobs[11]).toBe("native_shell")
    expect(point.blobs[12]).toBe("ios/26")
    expect(point.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
    expect(point.blobs[19]).toBe("sig6:exc6:Alook+0x1a2b3c")
    expect(point.blobs[19]).not.toContain("550E8400")
  })

  it("ingests zero-PII low-severity mobile_push_wake with disjoint WAE tail and rejects invalid fields", async () => {
    const { warnSpy, infoSpy, errSpy } = spyLogs()

    const nativeRes = await postNativeEvents(
      [{ platform: "android", kind: "mobile_push_wake", appVersion: "26.12.2802" }],
      {
        "X-Alook-Client": "native",
        "Content-Type": "application/json",
        "User-Agent": "AlookNative/26.12.2802 (Android 16)",
      },
    )
    expect(nativeRes.status).toBe(400)

    const wakeState = {
      wakeSource: "resume",
      wakeOutcome: "navigated",
      durationMs: 28,
    }
    const res = await postEvents([
      {
        platform: "android",
        kind: "mobile_push_wake",
        appVersion: "26.12.2802",
        webBuildId: "build-1",
        schemaVersion: 4,
        surface: "/c/me",
        boundary: "mobile_push_wake",
        code: "navigated",
        message: "Mobile push activation wake",
        stack: [],
        breadcrumbs: [],
        state: wakeState,
      },
    ])
    expect(res.status).toBe(204)
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)

    const waePoint = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[]; doubles: number[] }
    expect(waePoint.blobs).toHaveLength(17)
    expect(waePoint.blobs[5]).toBe("mobile_push_wake")
    expect(waePoint.blobs[13]).toBe("")
    expect(waePoint.blobs[14]).toBe("")
    expect(waePoint.blobs[15]).toBe("resume")
    expect(waePoint.blobs[16]).toBe("navigated")
    expect(waePoint.doubles).toEqual([1, 0, 28])
    expect(parseLoggedJson(infoSpy, 0)).toMatchObject({
      event: "client_error_info",
      kind: "mobile_push_wake",
      state: wakeState,
    })

    for (const badState of [
      { wakeSource: "noop" },
      { wakeOutcome: "expired" },
      { wakeSource: "resume", channelId: "ch_leak" },
      { wakeSource: "resume", userId: "usr_leak" },
      { wakeSource: "resume", messageId: "msg_leak" },
      { wakeSource: "resume", durationMs: -1 },
    ]) {
      const badRes = await postEvents([
        { platform: "android", kind: "mobile_push_wake", state: badState },
      ])
      expect(badRes.status, JSON.stringify(badState)).toBe(400)
    }
  })

  it("accepts api_request_failed with boolean isJson and digest while keeping z.strictObject strictness", async () => {
    const { warnSpy } = spyLogs()
    const state = {
      httpStatus: 403,
      endpoint: "/api/community/machines/:id",
      isJson: false,
      digest: "8f1234-SJC",
    }
    const res = await postEvents([
      {
        platform: "web",
        kind: "api_request_failed",
        appVersion: "26.12.2802",
        webBuildId: "build-1",
        schemaVersion: 4,
        surface: "/c",
        boundary: "api_critical_funnel",
        name: "ApiError",
        code: "non_json_403",
        message: "Request was blocked by a network filter. Try again or switch networks.",
        stack: [],
        breadcrumbs: [],
        state,
      },
    ])
    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    const waePoint = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[]; doubles: number[] }
    expect(waePoint.blobs).toHaveLength(13)
    expect(waePoint.blobs[5]).toBe("api_request_failed")
    expect(waePoint.blobs[6]).toBe("api_critical_funnel")
    expect(waePoint.blobs[9]).toBe("non_json_403")
    expect(waePoint.doubles).toEqual([1, 0])
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(parseLoggedJson(warnSpy)).toMatchObject({
      kind: "api_request_failed",
      boundary: "api_critical_funnel",
      code: "non_json_403",
      state,
    })

    for (const badState of [
      { isJson: "false" },
      { isJson: 0 },
      { httpStatus: 403, isJson: false, extraUnknownKey: true },
      { endpoint: "/api/community/machines/pair", isJson: false },
    ]) {
      const badRes = await postEvents([{ platform: "web", kind: "api_request_failed", state: badState }])
      expect(badRes.status, JSON.stringify(badState)).toBe(400)
    }
  })

  it("ingests zero-PII low-severity notification_pipeline across native and web with tail WAE blobs[18..19]", async () => {
    const { warnSpy, infoSpy, errSpy } = spyLogs()
    const state = {
      notifStage: "present",
      notifOutcome: "ok",
      durationMs: 19,
    }
    const nativeRes = await postNativeEvents(
      [
        {
          platform: "desktop_macos",
          kind: "notification_pipeline",
          appVersion: "26.12.2901",
          surface: "/c",
          boundary: "notification_pipeline",
          name: "NotificationPipeline",
          code: "present_ok",
          message: "Notification present: ok",
          state,
        },
      ],
      {
        "X-Alook-Client": "native",
        "Content-Type": "application/json",
        "User-Agent": "AlookNative/26.12.2901 (macOS 15)",
      },
    )
    expect(nativeRes.status).toBe(204)
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)

    const waePoint = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[]; doubles: number[] }
    expect(waePoint.blobs).toHaveLength(19)
    expect(waePoint.blobs[5]).toBe("notification_pipeline")
    expect(waePoint.blobs.slice(13, 17)).toEqual(["", "", "", ""])
    expect(waePoint.blobs[17]).toBe("present")
    expect(waePoint.blobs[18]).toBe("ok")
    expect(waePoint.doubles).toEqual([1, 0, 19])
    expect(parseLoggedJson(infoSpy, 0)).toMatchObject({
      event: "client_error_info",
      kind: "notification_pipeline",
      state,
    })

    for (const badState of [
      { notifStage: "unknown_stage", notifOutcome: "ok" },
      { notifStage: "present", notifOutcome: "unknown_outcome" },
      { notifStage: "present", notifOutcome: "ok", channelId: "ch_leak" },
      { notifStage: "present", notifOutcome: "ok", userId: "usr_leak" },
      { notifStage: "present", notifOutcome: "ok", durationMs: -1 },
    ]) {
      const badRes = await postEvents([
        { platform: "web", kind: "notification_pipeline", state: badState },
      ])
      expect(badRes.status, JSON.stringify(badState)).toBe(400)
    }

    // Android headless DirectReplyReceiver native telemetry uses stage=direct_reply.
    writeDataPoint.mockClear()
    const directReplyRes = await postNativeEvents(
      [
        {
          platform: "android",
          kind: "notification_pipeline",
          appVersion: "27.1.102",
          surface: "/c",
          boundary: "notification_pipeline",
          name: "NotificationPipeline",
          code: "direct_reply_owner_auth_required",
          message: "Notification direct_reply: owner_auth_required",
          state: {
            notifStage: "direct_reply",
            notifOutcome: "denied",
            durationMs: 24,
          },
        },
      ],
      {
        "X-Alook-Client": "native",
        "Content-Type": "application/json",
        "User-Agent": "AlookNative/27.1.102 (Android 15)",
      },
    )
    expect(directReplyRes.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    const drPoint = writeDataPoint.mock.calls[0]?.[0] as { blobs: string[]; doubles: number[] }
    expect(drPoint.blobs[0]).toBe("android")
    expect(drPoint.blobs[5]).toBe("notification_pipeline")
    expect(drPoint.blobs[9]).toBe("direct_reply_owner_auth_required")
    expect(drPoint.blobs[17]).toBe("direct_reply")
    expect(drPoint.blobs[18]).toBe("denied")
    expect(drPoint.doubles).toEqual([1, 0, 24])
  })
})
