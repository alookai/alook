import { createHmac } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { app } from "../app"
import { recordAnalyticsEvent } from "../services/analytics"
import {
  API_SESSION_ACCOUNT_HEADER,
  SECURE_ANALYTICS_UID_COOKIE,
  createAnalyticsUidCookieValue,
  maybeBuildAnalyticsUidSetCookie,
} from "../services/session-auth"
import type { ApiEnv } from "../types"
import { createRouteRequester, makeApiEnv, makeSignedSessionCookie } from "./route-test-helpers"

const SECRET = "analytics-events-test-secret-32chars!!"
const SAME_ORIGIN = { Origin: "https://alook.ai" }

function makeCompactSessionDataCookie(
  secret: string,
  token: string,
  user: { id: string; email: string; isBot?: boolean; deletedAt?: string | null },
  expiresAt = Date.now() + 60_000,
): string {
  const session = {
    version: "1",
    session: { token, expiresAt },
    user: { id: user.id, email: user.email, isBot: user.isBot ?? false, deletedAt: user.deletedAt ?? null },
  }
  const signingInput = JSON.stringify({ ...session, expiresAt })
  const sig = createHmac("sha256", secret).update(signingInput).digest("base64url")
  const encoded = Buffer.from(JSON.stringify({ session, expiresAt, signature: sig }), "utf8").toString("base64url")
  return `__Secure-better-auth.session_data=${encoded}`
}

function makeStrictZeroD1(): D1Database {
  const fail = () => {
    throw new Error("D1 must never be touched by analytics ingestion")
  }
  return {
    prepare: vi.fn(fail),
    batch: vi.fn(fail),
    exec: vi.fn(fail),
    dump: vi.fn(fail),
    withSession: vi.fn(fail),
  } as unknown as D1Database
}

describe("POST /api/analytics/events and recordAnalyticsEvent", () => {
  let writeDataPoint: ReturnType<typeof vi.fn>
  let strictDb: D1Database
  let env: ApiEnv
  let req: ReturnType<typeof createRouteRequester>

  beforeEach(() => {
    writeDataPoint = vi.fn()
    strictDb = makeStrictZeroD1()
    env = makeApiEnv(SECRET, {
      overrides: {
        DB: strictDb,
        ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
      },
    })
    req = createRouteRequester(app, SECRET, { makeEnv: () => env })
  })

  it("writes exact WAE datapoints, returns 204, preserves empty client appVersion, and uses 0 D1 calls", async () => {
    const cookie = [
      makeSignedSessionCookie(SECRET, "tok_human"),
      makeCompactSessionDataCookie(SECRET, "tok_human", { id: "usr_real_42", email: "user@example.test" }),
    ].join("; ")

    const res = await req.raw("POST", "/api/analytics/events", {
      headers: { ...SAME_ORIGIN, Cookie: cookie },
      body: {
        events: [
          {
            kind: "interaction",
            name: "ui.click",
            actorId: "spoofed_other_user",
            clientType: "web",
            platform: "macos",
            appVersion: "0.1.109",
            surface: "home",
            target: "hero_download",
            outcome: "ok",
            entrySource: "web_landing",
            durationMs: 12,
            value: 1,
          },
          {
            kind: "operation",
            name: "op.boot",
            outcome: "ok",
            durationMs: 25,
          },
        ],
      },
    })

    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(2)
    expect(writeDataPoint).toHaveBeenNthCalledWith(1, {
      indexes: ["interaction:ui.click:web"],
      blobs: [
        "interaction",
        "ui.click",
        "usr_real_42",
        "web",
        "macos",
        "0.1.109",
        "home",
        "hero_download",
        "ok",
        "",
        "web_landing",
      ],
      doubles: [12, 1],
    })
    expect(writeDataPoint.mock.calls[1]?.[0].blobs[5]).toBe("")
    expect(strictDb.prepare).not.toHaveBeenCalled()
    expect(strictDb.withSession).not.toHaveBeenCalled()
  })

  it("resolves real userId via session-token-bound analytics cookie when session_data is expired or missing (0 D1)", async () => {
    const uidCookie = await createAnalyticsUidCookieValue({
      userId: "usr_long_session",
      sessionToken: "tok_long",
      secret: SECRET,
    })
    const expiredSessionData = makeCompactSessionDataCookie(
      SECRET,
      "tok_long",
      { id: "usr_long_session", email: "user@example.test" },
      Date.now() - 1_000,
    )

    const validRes = await req.raw("POST", "/api/analytics/events", {
      headers: {
        ...SAME_ORIGIN,
        Cookie: [
          makeSignedSessionCookie(SECRET, "tok_long"),
          expiredSessionData,
          `${SECURE_ANALYTICS_UID_COOKIE}=${uidCookie}`,
        ].join("; "),
      },
      body: { events: [{ kind: "activity", name: "session.active", actorId: "anon_fallback1" }] },
    })
    expect(validRes.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[2]).toBe("usr_long_session")

    const tamperedCookie = `${uidCookie.slice(0, -4)}${uidCookie.endsWith("AAAA") ? "BBBB" : "AAAA"}`
    const expiredUidCookie = await createAnalyticsUidCookieValue({
      userId: "usr_long_session",
      sessionToken: "tok_long",
      secret: SECRET,
      expiresAtMs: Date.now() - 5_000,
    })

    const rejectedCookies = [
      `${makeSignedSessionCookie(SECRET, "tok_rotated")}; ${SECURE_ANALYTICS_UID_COOKIE}=${uidCookie}`,
      `${makeSignedSessionCookie(SECRET, "tok_long")}; ${SECURE_ANALYTICS_UID_COOKIE}=${tamperedCookie}`,
      `${makeSignedSessionCookie(SECRET, "tok_long")}; ${SECURE_ANALYTICS_UID_COOKIE}=${expiredUidCookie}`,
    ]
    for (const cookieHeader of rejectedCookies) {
      const res = await req.raw("POST", "/api/analytics/events", {
        headers: { ...SAME_ORIGIN, Cookie: cookieHeader },
        body: { events: [{ kind: "activity", name: "session.active", actorId: "anon_safe1234" }] },
      })
      expect(res.status).toBe(204)
      expect(writeDataPoint.mock.calls.at(-1)?.[0].blobs[2]).toBe("anon_safe1234")
    }

    const mismatchRes = await req.raw("POST", "/api/analytics/events", {
      headers: {
        ...SAME_ORIGIN,
        [API_SESSION_ACCOUNT_HEADER]: "usr_other",
        Cookie: `${makeSignedSessionCookie(SECRET, "tok_long")}; ${SECURE_ANALYTICS_UID_COOKIE}=${uidCookie}`,
      },
      body: { events: [{ kind: "activity", name: "session.active", actorId: "anon_safe1234" }] },
    })
    expect(mismatchRes.status).toBe(204)
    expect(writeDataPoint.mock.calls.at(-1)?.[0].blobs[2]).toBe("anon_safe1234")

    const minted = await maybeBuildAnalyticsUidSetCookie(
      new Request("https://alook.ai/api/community/users/me/profile", {
        headers: { Cookie: makeSignedSessionCookie(SECRET, "tok_fresh") },
      }),
      { userId: "usr_fresh", secret: SECRET },
    )
    expect(minted).toContain(`${SECURE_ANALYTICS_UID_COOKIE}=v1.usr_fresh.`)
    expect(minted).toContain("HttpOnly")
    expect(minted).toContain("SameSite=Lax")
    expect(minted).toContain("Secure")

    const mintedValue = minted!.split(";")[0]!.split("=")[1]!
    const skipped = await maybeBuildAnalyticsUidSetCookie(
      new Request("https://alook.ai/api/community/users/me/profile", {
        headers: {
          Cookie: `${makeSignedSessionCookie(SECRET, "tok_fresh")}; ${SECURE_ANALYTICS_UID_COOKIE}=${mintedValue}`,
        },
      }),
      { userId: "usr_fresh", secret: SECRET },
    )
    expect(skipped).toBeNull()
    expect(strictDb.prepare).not.toHaveBeenCalled()
  })

  it("prevents unauthenticated user_id spoofing while preserving valid anon_ session IDs", async () => {
    const res = await req.raw("POST", "/api/analytics/events", {
      headers: SAME_ORIGIN,
      body: {
        events: [
          { kind: "activity", name: "session.active", actorId: "usr_victim_999" },
          { kind: "activity", name: "session.active", actorId: "anon_sess_123456" },
        ],
      },
    })

    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(2)
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[2]).toBe("")
    expect(writeDataPoint.mock.calls[1]?.[0].blobs[2]).toBe("anon_sess_123456")
  })

  it("rejects value poisoning, server/daemon client enums, and malformed items without 500", async () => {
    const res = await req.raw("POST", "/api/analytics/events", {
      headers: SAME_ORIGIN,
      body: {
        events: [
          { kind: "invalid_kind", name: "bad" },
          { kind: "operation", name: "op.boot", errorCode: "contains spaces and alice@example.com" },
          { kind: "interaction", name: "ui.click", value: 1e308 },
          { kind: "interaction", name: "ui.click", value: -1 },
          { kind: "interaction", name: "ui.click", value: 1001 },
          { kind: "interaction", name: "ui.click", value: 1.5 },
          { kind: "operation", name: "op.boot", clientType: "api" },
          { kind: "operation", name: "op.boot", clientType: "daemon" },
          { kind: "operation", name: "op.boot", clientType: "web", platform: "server" },
          { kind: "operation", name: "op.boot", outcome: "ok", durationMs: 85, value: 3 },
        ],
      },
    })

    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[1]).toBe("op.boot")
    expect(writeDataPoint.mock.calls[0]?.[0].doubles).toEqual([85, 3])
  })

  it("fails open when ANALYTICS binding is missing, writeDataPoint throws, or rate limiter throws", async () => {
    const noBindingEnv = makeApiEnv(SECRET, {
      overrides: { DB: strictDb, ANALYTICS: undefined },
    })
    const resMissing = await req.raw("POST", "/api/analytics/events", {
      env: noBindingEnv,
      headers: SAME_ORIGIN,
      body: { events: [{ kind: "operation", name: "op.boot", outcome: "ok" }] },
    })
    expect(resMissing.status).toBe(204)

    const throwingAnalytics = {
      writeDataPoint: vi.fn(() => {
        throw new Error("WAE exploded")
      }),
    } as unknown as AnalyticsEngineDataset
    const brokenRateLimitEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => {
        throw new Error("DO unreachable")
      }),
      overrides: { DB: strictDb, ANALYTICS: throwingAnalytics },
    })
    const resThrowing = await req.raw("POST", "/api/analytics/events", {
      env: brokenRateLimitEnv,
      headers: SAME_ORIGIN,
      body: { events: [{ kind: "operation", name: "op.boot", outcome: "ok" }] },
    })
    expect(resThrowing.status).toBe(204)
    expect(throwingAnalytics.writeDataPoint).toHaveBeenCalledTimes(1)
  })

  it("enforces same-origin Origin (403 on missing/cross-origin), 429 Retry-After, batch cap (25), byte cap (16 KiB), and 400 malformed JSON", async () => {
    const missingOrigin = await req.raw("POST", "/api/analytics/events", {
      body: { events: [{ kind: "operation", name: "op.boot" }] },
    })
    expect(missingOrigin.status).toBe(403)

    const crossOrigin = await req.raw("POST", "/api/analytics/events", {
      headers: { Origin: "https://evil.example" },
      body: { events: [{ kind: "operation", name: "op.boot" }] },
    })
    expect(crossOrigin.status).toBe(403)

    const crossSiteFetch = await req.raw("POST", "/api/analytics/events", {
      headers: { ...SAME_ORIGIN, "Sec-Fetch-Site": "cross-site" },
      body: { events: [{ kind: "operation", name: "op.boot" }] },
    })
    expect(crossSiteFetch.status).toBe(403)
    expect(writeDataPoint).not.toHaveBeenCalled()

    const rateLimitedEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 42 })),
      overrides: { DB: strictDb, ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset },
    })
    const rateLimited = await req.raw("POST", "/api/analytics/events", {
      env: rateLimitedEnv,
      headers: SAME_ORIGIN,
      body: { events: [{ kind: "operation", name: "op.boot" }] },
    })
    expect(rateLimited.status).toBe(429)
    expect(rateLimited.headers.get("Retry-After")).toBe("42")
    expect(writeDataPoint).not.toHaveBeenCalled()

    const malformed = await req.raw("POST", "/api/analytics/events", {
      headers: { ...SAME_ORIGIN, "Content-Type": "application/json" },
      rawBody: "{not-json",
    })
    expect(malformed.status).toBe(400)

    const oversized = await req.raw("POST", "/api/analytics/events", {
      headers: { ...SAME_ORIGIN, "Content-Type": "application/json" },
      rawBody: JSON.stringify({ events: [], pad: "x".repeat(17 * 1024) }),
    })
    expect(oversized.status).toBe(413)

    const thirtyEvents = Array.from({ length: 30 }, (_, i) => ({
      kind: "interaction" as const,
      name: "ui.click",
      target: `btn_${i}`,
    }))
    const capped = await req.raw("POST", "/api/analytics/events", {
      headers: SAME_ORIGIN,
      body: { events: thirtyEvents },
    })
    expect(capped.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(25)
  })

  it("enforces server-side privacy consent cookie for non-exempt kinds while keeping operation and lifecycle", async () => {
    const res = await req.raw("POST", "/api/analytics/events", {
      headers: { ...SAME_ORIGIN, Cookie: "alook_analytics_consent=v1.denied" },
      body: {
        events: [
          { kind: "activity", name: "session.active" },
          { kind: "interaction", name: "ui.click" },
          { kind: "feature", name: "feature.use" },
          { kind: "operation", name: "op.boot", outcome: "ok", durationMs: 50 },
          { kind: "lifecycle", name: "app.error", outcome: "error", errorCode: "chunk_load" },
        ],
      },
    })

    expect(res.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(2)
    expect(writeDataPoint.mock.calls.map((c) => c[0].blobs[0])).toEqual(["operation", "lifecycle"])
  })

  it("recordAnalyticsEvent helper writes synchronously with api/server defaults and never throws", () => {
    expect(recordAnalyticsEvent(undefined, { kind: "operation", name: "op.api_req" })).toBe(false)
    expect(recordAnalyticsEvent(env, { kind: "operation", name: "invalid name!" })).toBe(false)

    const ok = recordAnalyticsEvent(env, {
      kind: "operation",
      name: "op.api_req",
      actorId: "usr_1",
      outcome: "ok",
      durationMs: 14,
    })
    expect(ok).toBe(true)
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    expect(writeDataPoint.mock.calls[0]?.[0].indexes).toEqual(["operation:op.api_req:api"])
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[3]).toBe("api")
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[4]).toBe("server")
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[5]).toBeTruthy()
  })

  it("accepts native X-Alook-Client operation/lifecycle events with forced empty actorId and rejects forged browser headers", async () => {
    const validNative = await req.raw("POST", "/api/analytics/events", {
      headers: {
        "X-Alook-Client": "native",
        "Content-Type": "application/json; charset=utf-8",
      },
      body: {
        events: [
          { kind: "operation", name: "native.boot", actorId: "anon_spoofed", clientType: "desktop", platform: "macos", outcome: "ok", durationMs: 180 },
          { kind: "lifecycle", name: "native.update", actorId: "usr_spoofed", clientType: "mobile", platform: "ios", outcome: "error", errorCode: "dl_fail" },
          {
            kind: "lifecycle",
            name: "daemon.crash",
            actorId: "usr_spoofed",
            clientType: "daemon",
            platform: "linux",
            surface: "daemon_cli",
            target: "runtime",
            outcome: "error",
            errorCode: "uncaught_exception",
          },
          {
            kind: "operation",
            name: "daemon.boot",
            clientType: "daemon",
            platform: "windows",
            surface: "daemon_cli",
            target: "lock",
            outcome: "error",
            errorCode: "lock_busy",
          },
          { kind: "activity", name: "daemon.activity", clientType: "daemon", platform: "macos" },
          { kind: "operation", name: "daemon.server_plat", clientType: "daemon", platform: "server" },
          { kind: "feature", name: "feature.use", clientType: "desktop", platform: "macos" },
          { kind: "activity", name: "session.active", clientType: "mobile", platform: "android" },
          { kind: "operation", name: "op.web", clientType: "web", platform: "web" },
          { kind: "operation", name: "op.srv", clientType: "desktop", platform: "server" },
        ],
      },
    })
    expect(validNative.status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(4)
    expect(writeDataPoint.mock.calls.map((c) => c[0].blobs)).toEqual([
      ["operation", "native.boot", "", "desktop", "macos", "", "", "", "ok", "", ""],
      ["lifecycle", "native.update", "", "mobile", "ios", "", "", "", "error", "dl_fail", ""],
      [
        "lifecycle", "daemon.crash", "", "daemon", "linux", "", "daemon_cli",
        "runtime", "error", "uncaught_exception", "",
      ],
      ["operation", "daemon.boot", "", "daemon", "windows", "", "daemon_cli", "lock", "error", "lock_busy", ""],
    ])

    writeDataPoint.mockClear()
    const forgedCases: Array<Record<string, string>> = [
      { "X-Alook-Client": "native", "Content-Type": "application/json", Cookie: "alook_session=abc" },
      { "X-Alook-Client": "native", "Content-Type": "application/json", Origin: "https://alook.ai" },
      { "X-Alook-Client": "native", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
      { "X-Alook-Client": "native", "Content-Type": "application/json", Referer: "https://alook.ai/c" },
      { "X-Alook-Client": "native", "Content-Type": "text/plain" },
      { "X-Alook-Client": "native" },
    ]
    for (const headers of forgedCases) {
      const res = await req.raw("POST", "/api/analytics/events", {
        headers,
        rawBody: JSON.stringify({ events: [{ kind: "operation", name: "native.boot", clientType: "desktop", platform: "macos" }] }),
      })
      expect(res.status).toBe(403)
    }
    expect(writeDataPoint).not.toHaveBeenCalled()
  })
})
